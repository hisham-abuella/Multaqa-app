#!/usr/bin/env python3
"""Offline pre-push checks. Run with --self-test or --diff-range A..B (repeat for several refs)."""
import argparse
import ast
from html.parser import HTMLParser
import os
from pathlib import Path
import re
import subprocess
import sys

sys.dont_write_bytecode = True
from security_probes import probe

ROOT = Path(__file__).resolve().parents[1]
PAGES = ".github/workflows/pages.yml"
SECURITY = ".github/workflows/security.yml"
APP, BOARD = "server.py", "whiteboard/server.py"
HUB, AI = "tools/hub.py", "tools/ai.py"
SITE, DEMO = "website/index.html", "website/demo/index.html"
JS, BOARD_JS, SHEET_JS = "web/app.js", "whiteboard/web/board.js", "web/sheet.js"
REQUIRED = {APP, BOARD, HUB, AI, SITE, DEMO, JS, BOARD_JS, SHEET_JS, PAGES, SECURITY, ".gitignore",
            "tools/multaqa_http.py", "tools/multaqa_files.py", "tools/multaqa_ics.py",
            "web/index.html", "whiteboard/web/index.html"}
IGNORES = {"/boards/", "local/", "projects/", "data/", "Multaqa-data/", "site/", "whiteboard/boards/",
           ".env*", "*.jsonl", "*.key", "*.pem"}
PRIVATE = re.compile(r"^boards/|(?:^|/)(?:(?:local|projects|site|data|Multaqa-data|whiteboard/boards)/"
                     r"|\.env[^/]*|[^/]*\.(?:pem|key|jsonl|p12|pfx)|id_(?:rsa|ed25519|ecdsa|dsa)$)", re.I)
SECRET = re.compile(
    r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|\bBearer[ \t]+[\w.~+/-]{6,}"
    r"|(?:\bsk-|gh[pousr]_|github_pat_|tskey-|xox[baprs]-|AIza)[A-Za-z0-9_-]{6,}"
    r"|(?:AKIA|ASIA)[A-Z0-9]{16}|\beyJ[\w-]+\.[\w-]+\.[\w-]+"
    r"|[a-z]{2,12}://[\w.%+-]+:[^/\s@]+@", re.I)
PERSONAL = re.compile(r"/(?:Users|home)/[\w.-]+|[A-Z]:[\\/]+Users[\\/]+[\w.-]+"
                      r"|\b[\w.-]+\.ts\.net\b|[\w.+-]{1,80}@[\w-]+\.[\w.-]+", re.I)


def sensitive(name, text):
    # Exact dummy credentials used by the redaction tests.
    if name == "tests/test_setup.py":
        text = text.replace("https://" + "user:tok3n@" + "github.com", "").replace(
            '"-----BEGIN RSA ' + 'PRIVATE KEY-----\\nvery private', "")
    if SECRET.search(text):
        yield "secret pattern"
    for match in PERSONAL.finditer(text):
        value = match[0].lower().rstrip(".")
        if value.endswith(("@example.org", "@example.com", "@example.invalid", "@example.net")):
            continue
        if value.endswith(".multaqa") and name.endswith(".ics"):
            continue
        if value == r"c:\\users\\you" and (name.endswith(".md") or name == "tools/check-security.py"):
            continue
        if value == "your-computer.tail1234.ts.net" and name.endswith("SETUP.md"):
            continue
        fixture = name.startswith("tests/") or name in {"tools/security_probes.py", "tools/check-security.py"}
        if not name.startswith("website/") and (
                value in {"git@github.com", "name.ts.net", "my-mac.tail1234.ts.net"} or
                fixture and (value.endswith((".example." + "ts.net", "@evil.example")) or
                value in {"token@github.com", "secret@github.com", "user@github.com", "tok3n@github.com",
                          "your-computer.tail1234.ts.net", "box.tail1.ts.net", "allowed@example.invalid.evil"})):
            continue
        yield "private address or user path"
        break


def git(*args):
    env = dict(os.environ, GIT_OPTIONAL_LOCKS="0", GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1")
    return subprocess.check_output(["git", *args], cwd=ROOT, stderr=subprocess.DEVNULL, env=env).decode("utf-8", "replace")


def additions(patch):
    name = "pushed range"
    for line in patch.split("\n"):
        if line.startswith("diff --git "):
            name = line.rsplit(" b/", 1)[-1].rstrip()
        elif line.startswith("+++ b/") and PRIVATE.search(name):
            yield name, "private file in push"
        elif line.startswith("+"):
            for rule in sensitive(name, line[1:]):
                yield name, rule + " in push"


def pushed(spec):
    # Resolve both ends locally. A new ref has a zero old oid and needs its whole history checked.
    if not re.fullmatch(r"[^.\s-]\S*?\.\.[^.\s-]\S*", spec) or spec.count("..") != 1 or "..." in spec:
        raise ValueError("range")
    base, tip = spec.split("..")

    def commit(ref):
        return git("rev-parse", "--verify", ref + "^{commit}").strip()

    rev = commit(tip)
    if not re.fullmatch("0{40}|0{64}", base):
        rev = commit(base) + ".." + rev
    # A final-tree diff misses secrets added and removed in the same push.
    return additions(git("log", "--format=", "-p", "-m", "--root", "-U0", "--no-color", "--no-renames",
                         "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", rev, "--"))


def strict(policy):
    directives = [d.split() for d in policy.split(";") if d.strip()]
    required = ["default-src 'self'", "object-src 'none'", "base-uri 'none'", "form-action 'none'"]
    return (len({d[0] for d in directives}) == len(directives)
            and all(item.split() in directives for item in required)
            and all(v in {"'self'", "'none'", "data:"} for d in directives for v in d[1:])
            and all(d[0] == "img-src" or "data:" not in d for d in directives))


class Page(HTMLParser):
    def __init__(self):
        super().__init__()
        self.policy = ""
        self.errors = set()

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag == "meta" and (a.get("http-equiv") or "").lower() == "content-security-policy":
            self.policy = a.get("content") or ""
        if tag == "style" or any(k == "style" or k.startswith("on") for k in a):
            self.errors.add("inline style or handler")
        if tag == "script" and not a.get("src"):
            self.errors.add("inline script")
        for k, v in attrs:
            if k in ("src", "srcset", "poster", "action", "href", "xlink:href") and v:
                if re.search(r"javascript:", v, re.I):
                    self.errors.add("inline script")
                if tag != "a" and re.search(r"//", v):
                    self.errors.add("external request")

    def handle_data(self, data):
        if self.lasttag == "script" and data.strip() and self.cdata_elem:
            self.errors.add("inline script")


def web(name, text):
    if name.endswith((".html", ".svg")):
        page = Page()
        page.feed(text)
        page.close()
        yield from page.errors
        # Only the live app needs a separate board. Its HTTP header limits this to one origin.
        frames = "frame-src 'self' http://127.0.0.1:* https://*.ts.net:*;"
        policy = page.policy.replace(frames, "") if name == "web/index.html" else page.policy
        if name in (SITE, DEMO, "web/index.html") and not strict(policy):
            yield "static CSP"
        if name in (SITE, DEMO, "web/index.html") and page.policy:
            text = text.replace(page.policy, "", 1)
    allowed = r"(?:https?://(?:127\.0\.0\.1|example\.(?:com|org|net|invalid))(?::\d+)?|https://github\.com/hisham-abuella/Multaqa-app(?:\.git)?)(?:[/#].*)?|http://www\.w3\.org/2000/svg"
    if (any(not re.fullmatch(allowed, url.rstrip(",;")) for url in re.findall(r"""(?:https?|wss?)://[^\s"'`<>)]+""", text, re.I))
            or re.search(r"""(?:\b(?:fetch|WebSocket|EventSource|sendBeacon|import|url)\s*\(|@import\s+|\.src\s*=)\s*["'`]?\s*(?:[a-z]+:)?//""", text, re.I)):
        yield "external request"
    if name.endswith((".js", ".mjs")) and re.search(r"\beval\s*\(|\bFunction\s*\(|\bset(?:Timeout|Interval)\s*\(\s*[\"'`]", text):
        yield "text run as code"
    if name in (JS, BOARD_JS, SHEET_JS):
        for m in re.finditer(r"""(?:\bhtml\b["']?\s*:|\.innerHTML\s*\+?=(?!=))\s*""", text):
            if text[:m.start()].endswith('else if (k === "html") el') and text.startswith("v;", m.end()):
                continue
            if name == BOARD_JS and (text.startswith("s;", m.end()) and text[:m.start()].endswith(("svg", "overlay"))
                                     or text.startswith("`<svg ", m.end()) and text[:m.start()].endswith("d")):
                continue
            if not re.match(r"""(?:(?:md|hl|inline|rich)\(|ICON[.\[]|"(?:[^"\\]|\\.)*"\s*[,};]|'(?:[^'\\]|\\.)*'\s*[,};])""", text[m.end():]):
                yield "unreviewed HTML insertion"
    if name == JS:
        for part in ("src.length > 20000) return esc(src)", "lines[i].length <= 20000", "{1,500}", "{1,2000}",
                     'url.startsWith("//")', r"/^(https?:\/\/|#|[\w./-]+$)/", "fmt(esc(m[4]))", "esc(l)"):
            if part not in text:
                yield "bounded escaped Markdown"


def workflow(name, text):
    # Accept the simple block format used here. Reject job overrides and unfamiliar forms.
    lines = [s.split("#", 1)[0].rstrip() for s in text.splitlines() if s.split("#", 1)[0].strip()]
    perms = ["  contents: read"]
    if name == PAGES:
        perms += ["  pages: write", "  id-token: write"]
    if ("permissions:" not in lines or
            any("pull_request_target" in s for s in lines) or
            sum(bool(re.search(r"""\bpermissions["']?\s*:""", s)) for s in lines) != 1):
        yield "workflow permissions or trigger"
    else:
        i = lines.index("permissions:") + 1
        if lines[i:i+len(perms)] != perms or any(s.startswith(" ") for s in lines[i+len(perms):i+len(perms)+1]):
            yield "workflow permissions or trigger"
    if name == PAGES and [s.strip() for s in lines if s.strip().startswith("path:")] != ["path: website"]:
        yield "Pages upload path"
    for i, line in enumerate(lines):
        if not re.search(r"""\buses["']?\s*:""", line):
            continue
        m = re.fullmatch(r"\s*(?:- )?uses: actions/(checkout|configure-pages|deploy-pages|upload-pages-artifact)@[a-f0-9]{40}", line)
        if not m or (m[1] != "checkout" and name != PAGES):
            yield "action must be approved and pinned to a full SHA"
        elif m[1] == "checkout" and lines[i+1:i+3] != ["        with:", "          persist-credentials: false"]:
            yield "checkout credentials"
        elif m[1] == "upload-pages-artifact" and lines[i+1:i+3] != ["        with:", "          path: website"]:
            yield "Pages upload path"


def python_rules(name, text):
    tree = ast.parse(text)
    if name in (APP, BOARD):
        binds = [n for n in ast.walk(tree) if isinstance(n, ast.Call) and ast.unparse(n.func).endswith("HTTPServer")]
        if len(binds) != 2 or any(not n.args or not isinstance(n.args[0], ast.Tuple)
                                 or ast.unparse(n.args[0].elts[0]) != "'127.0.0.1'" for n in binds):
            yield "loopback bind"
    if name == AI:
        values = {ast.unparse(n.targets[0]): n.value for n in ast.walk(tree) if isinstance(n, ast.Assign)}
        args = [getattr(n, "value", None) for n in values["cmd"].elts]
        for k, v in (("--tools", ""), ("--setting-sources", ""), ("--permission-mode", "dontAsk")):
            if args.count(k) != 1 or args[args.index(k)+1:args.index(k)+2] != [v] or "--strict-mcp-config" not in args:
                yield "Ask AI command"
        tools = ast.literal_eval(values["ALLOWED"].func.value).split()
        if set(tools) & {"update_project_guide", "sync", "create_project", "list_spaces"}:
            yield "Ask AI tool list"
        if "'MULTAQA_ONLY_PROJECTS': only" not in ast.unparse(values["mcp"]):
            yield "Ask AI project scope"


def rules(name, text):
    if PRIVATE.search(name):
        yield "tracked private file"
    yield from sensitive(name, text)
    if name == ".gitignore" and not IGNORES <= set(text.splitlines()):
        yield "missing private file ignore"
    if name.startswith("website/") and re.search(r'"login"\s*:', text):
        yield "published login"
    if name.startswith(("website/", "web/", "whiteboard/web/")) and name.endswith((".html", ".css", ".js", ".svg", ".mjs")):
        yield from web(name, text)
    if name.startswith(".github/workflows/") and name.endswith((".yml", ".yaml")):
        yield from workflow(name, text)
    if name in (APP, BOARD, AI):
        yield from python_rules(name, text)


def self_test():
    token = "ghp_" + "x" * 36
    patch = "diff --git a/test b/test\n+" + token
    if ("test", "secret pattern in push") not in set(additions(patch)):
        yield "test", "missed secret in push"
    if not list(additions("diff --git a/.env b/.env\n+++ b/.env")):
        yield ".env", "missed private file in push"
    for name, before, after, rule in [
        ("test", "", token, "secret pattern"),
        ("local/test", "", "", "tracked private file"),
        ("website/data.json", "", '{"login":"test"}', "published login"),
        ("website/page", "", "a@" + "private.test", "private address or user path"),
        (".gitignore", "*.key", "", "missing private file ignore"),
        (SITE, "<body>", '<body onload="test()">', "inline style or handler"),
        (SITE, "<body>", "<body><script>test()</script>", "inline script"),
        (SITE, "default-src 'self'", "default-src *", "static CSP"),
        (JS, "", 'fetch("//outside.test")', "external request"),
        (JS, "", "node.innerHTML = user;", "unreviewed HTML insertion"),
        (BOARD_JS, "", "h('p', {html: user});", "unreviewed HTML insertion"),
        (SHEET_JS, "", "node.innerHTML = cell;", "unreviewed HTML insertion"),
        (SHEET_JS, "", "new Function(formula)", "text run as code"),
        (JS, "{1,500}", "+", "bounded escaped Markdown"),
        (SECURITY, "contents: read", "contents: write", "workflow permissions or trigger"),
        (SECURITY, "pull_request", "pull_request_target", "workflow permissions or trigger"),
        (SECURITY, "actions/checkout@", "actions/checkout@v4 #", "action must be approved and pinned to a full SHA"),
        (PAGES, "path: website", "path: .", "Pages upload path"),
        (PAGES, "persist-credentials: false", "persist-credentials: true", "checkout credentials"),
        (APP, 'HTTPServer(("127.0.0.1"', 'HTTPServer(("0.0.0.0"', "loopback bind"),
        (AI, '"--tools", ""', '"--tools", "all"', "Ask AI command"),
        (AI, "list_projects catch_up", "sync catch_up", "Ask AI tool list"),
        (AI, "MULTAQA_ONLY_PROJECTS", "MISSING", "Ask AI project scope"),
    ]:
        text = (ROOT / name).read_text(encoding="utf-8") if name in REQUIRED else ""
        if (before and rule in set(rules(name, text))) or rule not in set(rules(name, text.replace(before, after, 1))):
            yield name, "self-test failed for " + rule

    baseline = probe()
    for name, before, after, rule in [
        (HUB, r"\Z", "$", "strict name endings"),
        (HUB, "FILE_TYPES = {", 'FILE_TYPES = {"svg": None,', "upload type"),
        (HUB, "if any(files.reserved_name", "if False and any(files.reserved_name", "unsafe Sync entry"),
        (APP, "guides.append(path)", "pass", "project guide notice"),
        (APP, "sandbox;", "sandbox allow-scripts;", "sandbox HTML upload"),
        ("tools/multaqa_http.py", "timeout = 60", "timeout = None", "handler timeout or version"),
        ("tools/multaqa_http.py", "same-site", "cross-origin", "response headers and CSP"),
        (APP, "if self.cross_site_resource()", "if False", "cross-site resource"),
        (BOARD, 'if self.headers.get("Host", "")', 'if False and self.headers.get("Host", "")', "Host"),
        (APP, "if not origin and", "if False and", "Origin and client header"),
        (APP, 'if not self.headers.get("Content-Type"', 'if False and not self.headers.get("Content-Type"', "JSON writes"),
        (BOARD, "def do_GET(self):", "def do_OPTIONS(self): self.send(200, {})\n\n    def do_GET(self):", "preflight"),
        (APP, "and self.login() not in", "and False and self.login() not in", "phone login"),
        (BOARD, "and DIR_ALLOW and", "and False and", "phone board access"),
        (APP, "return login == self.server.ts_owner", "return True", "phone space access"),
        (APP, 'self.send(403, {"error": "Update', 'self.send(200, {"error": "Update', "computer only"),
        (APP, 'pr.file_path(q.get("name", ""))', 'pr.file_path("test.html")', "path containment"),
        (APP, "hub.without_logins(t)", "t", "stored login"),
        (HUB, "def todos(self):", "def todos(self):\n        return []", "malformed team data"),
    ]:
        found = probe((name, before, after)) - baseline
        if rule not in {r for _, r in found}:
            yield name, "self-test failed for " + rule


def check(ranges):
    names = set(git("ls-files", "-z").split("\0")) - {""}
    names.update(p.relative_to(ROOT).as_posix() for p in (ROOT / ".github/workflows").glob("*.y*ml"))
    for name in sorted(names | REQUIRED):
        f = ROOT / name
        if PRIVATE.search(name):
            yield name, "tracked private file"
            continue
        if f.is_symlink() or not f.is_file() or ROOT not in f.resolve().parents:
            yield name, "missing or linked file"
            continue
        try:
            raw = f.read_bytes()
            if b"\0" in raw and name not in REQUIRED:
                if SECRET.search(raw.decode("ascii", "replace")):
                    yield name, "secret pattern"
                continue
            for rule in set(rules(name, raw.decode("utf-8", "replace"))):
                yield name, rule
        except (OSError, SyntaxError, ValueError, AttributeError, IndexError, KeyError):
            yield name, "cannot check file"
    for spec in ranges:
        try:
            yield from pushed(spec)
        except (ValueError, subprocess.CalledProcessError):
            yield "Git", "cannot read diff range A..B"
    yield from probe()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--diff-range", action="append", default=[])
    args = parser.parse_args()
    failed = set()
    try:
        for name, rule in self_test() if args.self_test else check(args.diff_range):
            if (name, rule) not in failed:
                failed.add((name, rule))
                label = "[redacted path]" if SECRET.search(name) or PERSONAL.search(name) else ascii(name)[1:-1]
                print(f"FAIL {label}: {rule}")
    except Exception as e:
        # Neither file contents, Git errors nor exception messages are safe to echo.
        print(f"FAIL tools/check-security.py: incomplete check ({type(e).__name__})")
        return 1
    if failed:
        return 1
    print("PASS security self-test" if args.self_test else "PASS security check")
    return 0


if __name__ == "__main__":
    sys.exit(main())
