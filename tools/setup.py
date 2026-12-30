#!/usr/bin/env python3
"""Multaqa setup helper: checks, MCP for Claude, and phone access over Tailscale.

    python3 tools/setup.py check                  what's installed, running and missing
    python3 tools/setup.py init [--path DIR] [--github URL] [--name "Team"]
                                                  make a new data folder (a Git repo) for your team; with
                                                  --github, push it to that PRIVATE GitHub repo
    python3 tools/setup.py data URL [--path DIR]  get your team's existing data repo (must be private)
    python3 tools/setup.py mcp --name "Claude (Sam's session)"   add the MCP server to Claude Code
    python3 tools/setup.py phone                  show the Tailscale plan (changes nothing)
    python3 tools/setup.py phone --apply [--allow amira@example.com,sam@example.com] [--port 8460]
                                                  share on your tailnet and write local/start-tailscale.sh
    python3 tools/setup.py app                    Mac: start Multaqa at login and keep it running, and add
                                                  ~/Applications/Multaqa.app (opens it); --remove undoes both
Standard library only. Never uses tailscale funnel (public internet).
"""
import argparse, json, os, pathlib, platform, re, shlex, shutil, subprocess, sys, urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
PY = "python" if platform.system() == "Windows" else "python3"


def redact(url):
    """A remote URL without any password or token in it (user:pass@, token@); git@ stays."""
    return re.sub(r"(://)([^/@\s]+)@", lambda m: m.group(1) + ("git@" if m.group(2) == "git" else "***@"), str(url))


def run(cmd, timeout=20):
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout,
                           env=dict(os.environ, GIT_TERMINAL_PROMPT="0"),
                           umask=0o077 if os.name == "posix" else -1)
        return r.returncode, (r.stdout or "") + (r.stderr or "")
    except (OSError, subprocess.TimeoutExpired) as e:
        return 1, str(e)


def up(url):
    try:
        with urllib.request.urlopen(url, timeout=3) as r:
            return r.status == 200
    except OSError:
        return False


def ts_info():
    """(dns_name, login, https_ok, serve_status) or None if Tailscale isn't running."""
    exe = shutil.which("tailscale") or ("/Applications/Tailscale.app/Contents/MacOS/Tailscale"
                                        if os.path.exists("/Applications/Tailscale.app/Contents/MacOS/Tailscale") else None)
    if not exe:
        return None, None
    code, out = run([exe, "status", "--json"])
    if code:
        return exe, None
    try:
        d = json.loads(out)
    except ValueError:
        return exe, None
    if d.get("BackendState") != "Running":
        return exe, None
    s = d.get("Self", {})
    login = d.get("User", {}).get(str(s.get("UserID")), {}).get("LoginName", "")
    name = (s.get("DNSName") or "").rstrip(".")
    _, serve = run([exe, "serve", "status"])
    return exe, {"name": name, "login": login, "https": bool(d.get("CertDomains")), "serve": serve}


def served(status):
    """{https port: proxy target} from `tailscale serve status`."""
    out, port = {}, None
    for line in status.splitlines():
        m = re.match(r"https://[^\s:]+(?::(\d+))?\s", line.strip() + " ")
        if m:
            port = int(m.group(1) or 443)
        m2 = re.search(r"\|-- / proxy (\S+)", line)
        if m2 and port:
            out[port] = m2.group(1)
    return out


def mcp_registered(claude):
    """(registered, ok): is there a registration named exactly "multaqa" (not multaqa-demo), and did the listing work?"""
    code, out = run([claude, "mcp", "list"], timeout=60)
    if code:
        return False, False
    return bool(re.search(r"^\s*multaqa:", out, re.M)), True


def check(_):
    ok = lambda b: "ok  " if b else "--  "
    git = run(["git", "--version"])[0] == 0
    print(ok(git), "git", "" if git else "(install Git: see SETUP.md step 1)")
    print(ok(sys.version_info >= (3, 9)), f"python {platform.python_version()}", "" if sys.version_info >= (3, 9) else "(need 3.9+)")
    code, remote = run(["git", "-C", str(ROOT), "remote", "get-url", "origin"])
    print(ok(code == 0), "repo", redact(remote.strip()))
    code, st = run(["git", "-C", str(ROOT), "status", "-sb"])
    print(ok(code == 0), "git status", st.splitlines()[0] if st else "")
    sys.path.insert(0, str(ROOT / "tools"))
    import hub
    code, dremote = run(["git", "-C", str(hub.DATA), "remote", "get-url", "origin"])
    have = (hub.DATA / "projects").is_dir()
    print(ok(have), "data folder", str(hub.DATA) if have else f"(missing: make one with {PY} tools/setup.py init, or get your team's with {PY} tools/setup.py data <repo URL>)")
    if have:
        print(ok(code == 0), "data repo", redact(dremote.strip()) or "(no GitHub remote: stays on this computer)")
    # Commits are made in the data repo, so its Git identity is what counts (a global setting works too)
    where = hub.DATA if (hub.DATA / ".git").exists() else ROOT
    for key in ("name", "email"):
        val = run(["git", "-C", str(where), "config", f"user.{key}"])[1].strip()
        print(ok(bool(val)), f"git user.{key}", val or f'(set it: git config --global user.{key} "..." )')
    app, board = up("http://127.0.0.1:8796/api/version"), up("http://127.0.0.1:8797/api/board")
    print(ok(app), "app on http://127.0.0.1:8796", "" if app else f"(start: {PY} server.py)")
    print(ok(board), "whiteboards on http://127.0.0.1:8797")
    claude = shutil.which("claude")
    mcp = claude and mcp_registered(claude)[0]
    print(ok(bool(claude)), "Claude Code CLI", "" if claude else "(not found; Claude Desktop can still use the MCP: SETUP.md step 7)")
    if claude:
        print(ok(bool(mcp)), "MCP server 'multaqa' in Claude Code", "" if mcp else "(add: python3 tools/setup.py mcp --name ...)")
    exe, ts = ts_info()
    if not exe:
        print("--  ", "Tailscale not installed (only needed for phone access)")
    elif not ts:
        print("--  ", "Tailscale installed but not running or not logged in")
    else:
        print(ok(True), "Tailscale", ts["name"])
        print(ok(ts["https"]), "Tailscale HTTPS", "" if ts["https"] else "(admin page, DNS: MagicDNS on, Enable HTTPS)")
        shared = "127.0.0.1:8786" in ts["serve"]
        print(ok(shared), "Multaqa shared on the tailnet", "" if shared else "(python3 tools/setup.py phone)")
        print(ok(any((ROOT / "local" / n).exists() for n in ("start-tailscale.sh", "start-tailscale.bat"))), "local/start-tailscale script")


def mcp(a):
    claude = shutil.which("claude")
    if not claude:
        sys.exit("Claude Code CLI not found. For Claude Desktop, add the JSON block from SETUP.md step 7.")
    name = " ".join(a.name.split())[:60]
    if not name or any(c in name for c in '"`$\\\n'):
        sys.exit("--name: a plain name like: Claude (Sam's session)  (no double quotes, backticks or $)")
    registered, listed = mcp_registered(claude)
    if not listed:
        sys.exit("`claude mcp list` didn't work, so nothing was added. Run it by hand to see why, then try again.")
    if registered:
        print("Already added. To change the name: claude mcp remove multaqa, then run this again.")
        return
    cmd = [claude, "mcp", "add", "--scope", "user", "multaqa", "-e", f"MULTAQA_NAME={name}", "--",
           sys.executable, str(ROOT / "tools" / "mcp_server.py")]
    code, out = run(cmd, timeout=60)
    print(out.strip())
    if code:
        sys.exit(code)
    print("Added. Restart Claude Code, then ask: \"List my Multaqa projects\". The app must be running.")


def phone(a):
    exe, ts = ts_info()
    if not exe:
        sys.exit("Tailscale isn't installed. Install it on this computer and the phone (tailscale.com/download), "
                 "log in with the same account on both, then run this again.")
    if not ts:
        sys.exit("Tailscale isn't running or logged in. Open it, log in, then run this again.")
    if not ts["https"]:
        sys.exit("Tailscale HTTPS is off. In the admin page (login.tailscale.com), DNS: turn on MagicDNS and press "
                 "Enable HTTPS. Then run this again.")
    allow = [x.strip().lower() for x in (a.allow or ts["login"]).split(",") if x.strip()]
    if not allow:
        sys.exit("No login found; give --allow you@example.com")
    port, bport = a.port, a.port + 1
    used = served(ts["serve"])
    for p, target in ((port, "http://127.0.0.1:8786"), (bport, "http://127.0.0.1:8787")):
        if p in used and used[p] != target:   # don't take a port another service already uses
            sys.exit(f"Tailscale HTTPS port {p} is already used by {used[p]}. Pick another: --port {p + 2}")
    serve = [[exe, "serve", "--bg", f"--https={port}", "http://127.0.0.1:8786"],
             [exe, "serve", "--bg", f"--https={bport}", "http://127.0.0.1:8787"]]
    url = f"https://{ts['name']}:{port}"
    print(f"Computer: {ts['name']}\nAllowed logins: {', '.join(allow)}\nPhone address: {url}\n")
    print("This shares Multaqa on your Tailscale network only (never the public internet):")
    for c in serve:
        print("  " + " ".join(shlex.quote(x) for x in c))
    if not a.apply:
        print("\nNothing changed. Run again with --apply to do it.")
        return
    for c in serve:
        code, out = run(c)
        if code:
            sys.exit(out.strip())
    (ROOT / "local").mkdir(exist_ok=True)
    windows = platform.system() == "Windows"
    script = ROOT / "local" / ("start-tailscale.bat" if windows else "start-tailscale.sh")
    server_args = (f"server.py --tailscale {ts['name']} --tailscale-allow {','.join(allow)} "
                   f"--tailscale-https-port {port} --tailscale-board-port {bport}")
    if windows:   # the same start-up for cmd.exe
        bat = ("@echo off\r\nrem Multaqa with phone access over Tailscale. Personal: local/ is never committed.\r\n"
               'cd /d "%~dp0.."\r\n'
               + "".join(subprocess.list2cmdline(c) + " >nul\r\n" for c in serve)
               + f"echo On your phone (Tailscale on): {url}\r\n"
               + subprocess.list2cmdline([sys.executable] + server_args.split()) + "\r\n")
        with open(script, "w", encoding="utf-8", newline="") as f:   # not Path.write_text(newline=...): that needs Python 3.10
            f.write(bat)
        print(f"\nDone. Start Multaqa with:  local\\start-tailscale.bat\nThen on the phone open {url}"
              " (Safari: Share, Add to Home Screen).")
        return
    script.write_text(
        "#!/bin/sh\n# Multaqa with phone access over Tailscale. Personal (holds your login): local/ is never committed.\n"
        f"NAME={shlex.quote(ts['name'])}\nALLOW={shlex.quote(','.join(allow))}\n"
        'cd "$(dirname "$0")/.."\n'
        + "".join(" ".join(shlex.quote(x) for x in c) + " >/dev/null\n" for c in serve)
        + f'echo "On your phone (Tailscale on): {url}"\n'
        f'exec {shlex.quote(sys.executable)} server.py --tailscale "$NAME" --tailscale-allow "$ALLOW" '
        f"--tailscale-https-port {port} --tailscale-board-port {bport}\n", encoding="utf-8")
    script.chmod(0o755)
    print(f"\nDone. Start Multaqa with:  sh local/start-tailscale.sh\nThen on the phone open {url}"
          " (Safari: Share, Add to Home Screen).")


LABEL = "com.multaqa.server"


def app(a):
    """Mac only: a login service (launchd) and an app with Multaqa's icon."""
    if platform.system() != "Darwin":
        sys.exit("The app and login service are for macOS. On Windows, start Multaqa with: python server.py "
                 "(after phone setup: local\\start-tailscale.bat); a shortcut to that works too.")
    agent = pathlib.Path.home() / "Library" / "LaunchAgents" / f"{LABEL}.plist"
    bundle = pathlib.Path.home() / "Applications" / "Multaqa.app"
    uid = os.getuid()
    run(["launchctl", "bootout", f"gui/{uid}/{LABEL}"])
    if a.remove:
        agent.unlink(missing_ok=True)
        if bundle.is_dir():
            shutil.rmtree(bundle)
        print("Removed the login service and Multaqa.app. Start Multaqa by hand with: python3 server.py")
        return
    if up("http://127.0.0.1:8796/api/about"):
        sys.exit("Multaqa is already running (port 8796). Stop it first (Ctrl+C in its Terminal), then run this again.")
    start = ROOT / "local" / "start-tailscale.sh"
    args = ["/bin/sh", str(start)] if start.is_file() else [sys.executable, str(ROOT / "server.py")]
    path = []
    for tool in ("python3", "git", "claude", "tailscale"):
        w = shutil.which(tool)
        if w and str(pathlib.Path(w).parent) not in path:
            path.append(str(pathlib.Path(w).parent))
    path += [d for d in ("/usr/bin", "/bin", "/usr/sbin", "/sbin") if d not in path]
    log = pathlib.Path.home() / "Library" / "Logs" / "multaqa.log"
    import plistlib
    agent.parent.mkdir(parents=True, exist_ok=True)
    agent.write_bytes(plistlib.dumps({
        "Label": LABEL, "ProgramArguments": args, "WorkingDirectory": str(ROOT),
        "EnvironmentVariables": {"PATH": ":".join(path), "PYTHONUNBUFFERED": "1"},
        "RunAtLoad": True, "KeepAlive": {"SuccessfulExit": False}, "ThrottleInterval": 30,
        "ProcessType": "Standard", "Umask": 0o077,
        "StandardOutPath": str(log), "StandardErrorPath": str(log)}))
    rc, out = run(["launchctl", "bootstrap", f"gui/{uid}", str(agent)])
    if rc:
        sys.exit("launchctl couldn't load it: " + out.strip())
    # The app: starts the service if it stopped, waits for it, opens the page.
    script = f'''do shell script "launchctl kickstart gui/$(id -u)/{LABEL} >/dev/null 2>&1; for i in 1 2 3 4 5 6 7 8 9 10; do curl -s -o /dev/null http://127.0.0.1:8796/api/about && exit 0; sleep 1; done; exit 0"
open location "http://127.0.0.1:8796/"'''
    if bundle.exists():
        shutil.rmtree(bundle)
    bundle.parent.mkdir(exist_ok=True)
    rc, out = run(["osacompile", "-o", str(bundle), "-e", script])
    if rc:
        sys.exit("osacompile failed: " + out)
    res = bundle / "Contents" / "Resources"
    tmp = pathlib.Path(__import__("tempfile").mkdtemp())
    iconset = tmp / "Multaqa.iconset"
    iconset.mkdir()
    src = ROOT / "web" / "icons" / "icon-mac.png"
    for n in (16, 32, 128, 256, 512):
        for k, suffix in ((1, ""), (2, "@2x")):
            run(["sips", "-z", str(n * k), str(n * k), str(src), "--out", str(iconset / f"icon_{n}x{n}{suffix}.png")])
    run(["iconutil", "-c", "icns", str(iconset), "-o", str(res / "applet.icns")])
    shutil.rmtree(tmp)
    (res / "Assets.car").unlink(missing_ok=True)   # would show the default script icon instead
    run(["codesign", "--force", "--deep", "-s", "-", str(bundle)])
    run(["touch", str(bundle)])
    for _ in range(15):
        if up("http://127.0.0.1:8796/api/about"):
            break
        __import__("time").sleep(1)
    print(f"Login service: {agent} (starts at login, restarts if it stops; log {log})")
    print(f"App: {bundle} (open it from Launchpad or Spotlight; drag it to the Dock)")
    print("Running: " + ("yes, http://127.0.0.1:8796" if up("http://127.0.0.1:8796/api/about") else f"not yet; see {log}"))


def check_private(url):
    """Refuse a GitHub repo that is public (or can't be checked): a data repo holds a team's private work.
    Returns the (owner, repo) when it is a GitHub address, else None (a folder or another host is not checked)."""
    if "github.com" not in url.lower():
        return None
    sys.path.insert(0, str(ROOT / "tools"))
    import hub
    m = hub.GITHUB_RE.match(url.strip())
    if not m:
        sys.exit("That doesn't look like a GitHub repo address (https://github.com/OWNER/REPO or git@github.com:OWNER/REPO.git).")
    try:
        public = hub._repo_is_public(m.group(1), m.group(2))
    except ValueError as e:
        sys.exit(f"Not going on: {e} Multaqa only uses a repo it can confirm is private.")
    if public:
        sys.exit("Refused: the repository is public, so anyone could read what Multaqa saves there. "
                 "Make it private on GitHub (Settings, Danger Zone), then run this again.")
    return m.group(1), m.group(2)


def data(a):
    """Get the team's data repo (projects, channels, TODO, docs, whiteboards), kept apart from the app code."""
    target = pathlib.Path(a.path).expanduser().resolve() if a.path else (ROOT.parent / "Multaqa-data").resolve()
    if (target / ".git").is_dir():
        same, have = same_repo(target, a.url)
        if not same:   # an unrelated checkout at that place: say so before anything is changed
            sys.exit(f"{target} is a Git repo, but its origin is {have or '(none)'}, not {redact(a.url)}. "
                     "Pick another place with --path, or point it at the right repo yourself.")
        check_private(a.url)   # an existing checkout gets the same check as a fresh clone
        print(f"Already there: {target}")
    else:
        if target.exists() and any(target.iterdir()):
            sys.exit(f"{target} exists and isn't empty; pick another place with --path")
        check_private(a.url)
        code, out = run(["git", "clone", "-c", "core.symlinks=false", "--", a.url, str(target)], timeout=300)
        if code:
            sys.exit("Clone failed:\n" + redact(out))
        print(f"Cloned the data into {target}")
    run(["git", "-C", str(target), "config", "core.symlinks", "false"])   # links never become real links here
    remember_path(target, explicit=bool(a.path))
    git_identity_note(target)
    print(f"Data folder: {target}")
    print("Restart Multaqa to use it (the Mac app: python3 tools/setup.py app; or start server.py again).")


def repo_key(url):
    """A comparable form of a repo address: owner/repo (lower case) for GitHub, else the text without a trailing .git or slash."""
    url = str(url).strip()
    if "github.com" in url.lower():
        sys.path.insert(0, str(ROOT / "tools"))
        import hub
        m = hub.GITHUB_RE.match(url)
        if m:
            return ("github", m.group(1).lower(), m.group(2).lower())
    return ("other", re.sub(r"(\.git)?/*$", "", url.replace("\\", "/")))


def same_repo(target, url):
    """(does the origin of the Git folder at target match url, the origin with any token hidden)"""
    code, out = run(["git", "-C", str(target), "remote", "get-url", "origin"])
    have = out.strip() if code == 0 else ""
    return bool(have) and repo_key(have) == repo_key(url), redact(have)


def remember_path(target, explicit=True):
    """local/data-path tells the app where the data is. A non-default folder is saved there; choosing the default
    folder clears an older saved place, so the app and this helper never disagree."""
    f = ROOT / "local" / "data-path"
    if target != (ROOT.parent / "Multaqa-data").resolve():
        if explicit:
            (ROOT / "local").mkdir(exist_ok=True)
            f.write_text(str(target) + "\n", encoding="utf-8")
            print("Saved the place in local/data-path")
    elif f.is_file():
        f.unlink()
        print("Cleared the old place in local/data-path: the default folder is used again")


def git_identity_note(target):
    missing = [k for k in ("name", "email") if not run(["git", "-C", str(target), "config", f"user.{k}"])[1].strip()]
    if missing:
        print("Note: Git has no user." + " or user.".join(missing) + ", and Multaqa saves with Git. Set it once with:\n"
              '  git config --global user.name "Your Name"\n  git config --global user.email "you@example.com"')


def git(target, *args, timeout=60):
    return run(["git", "-C", str(target), *args], timeout=timeout)


def init(a):
    """Make a new data folder: projects/ boards/ README .gitignore .gitattributes, a first commit, and with
    --github a push of that commit to a private repo."""
    sys.path.insert(0, str(ROOT / "tools"))
    import hub
    target = pathlib.Path(a.path).expanduser().resolve() if a.path else (ROOT.parent / "Multaqa-data").resolve()
    name = " ".join((a.name or "Team").split())[:60] or "Team"
    if target.exists() and (not target.is_dir() or any(target.iterdir())):
        sys.exit(f"{target} already exists and isn't empty; pick another place with --path "
                 f"(to use a folder you already have, just start Multaqa with MULTAQA_DATA set to it)")
    github = None
    if a.github:   # before anything is made: a public or unreadable repo stops here
        github = check_private(a.github)
        if not github:
            sys.exit("--github: give the repo address, like https://github.com/OWNER/REPO")
    if run(["git", "--version"])[0]:
        sys.exit("Git isn't installed (see SETUP.md).")
    created = not target.exists()   # rollback removes only what this run made
    hub.files.private_dir(target)
    try:
        for args in (["init", "-q", "-b", "main"], ["config", "core.symlinks", "false"]):
            code, out = git(target, *args)
            if code:
                raise RuntimeError("git " + args[0] + " failed: " + out.strip())
        for key, val in (("name", a.git_name), ("email", a.git_email)):
            if val:
                git(target, "config", f"user.{key}", val)
        missing = [k for k in ("name", "email") if not git(target, "config", f"user.{k}")[1].strip()]
        if missing:
            raise RuntimeError("Git doesn't know your " + " or ".join(missing) + ", so it can't make the first commit. Run:\n"
                               '  git config --global user.name "Your Name"\n  git config --global user.email "you@example.com"\n'
                               "then run this again (or give --git-name and --git-email).")
        hub.write_data_skeleton(target, name)
        for args in (["add", "-A"], ["commit", "-q", "-m", f"New Multaqa data: {name}"]):
            code, out = git(target, *args)
            if code:
                raise RuntimeError("git " + args[0] + " failed: " + out.strip()[-300:])
    except RuntimeError as e:
        if created:   # nothing useful yet: leave no half-made folder
            shutil.rmtree(target, ignore_errors=True)
        else:         # a folder that was there before stays; only what this run put into it goes
            for child in target.iterdir():
                shutil.rmtree(child, ignore_errors=True) if child.is_dir() and not child.is_symlink() else child.unlink()
        sys.exit(str(e))
    print(f"Made the data folder: {target} (a Git repo with one commit)")
    remember_path(target, explicit=bool(a.path))   # before the push: if the push fails, the app still looks in the right place
    if github:
        owner, repo = github
        url = f"https://github.com/{owner}/{repo}.git" if not a.github.strip().startswith(("git@", "ssh://")) else a.github.strip()
        for args in (["remote", "add", "origin", url], ["push", "-u", "origin", "main"]):
            code, out = git(target, *args, timeout=300)
            if code:
                sys.exit(f"The data folder is made ({target}), but the push to {redact(url)} failed:\n{redact(out).strip()[-600:]}\n"
                         f"Fix that (does the repo exist, and do you have access?), then run in that folder: git push -u origin main")
        print(f"Pushed the first commit to {redact(url)} (private) and set it as the upstream.")
    git_identity_note(target)
    print(f"Data folder: {target}")
    print("Now start Multaqa (python3 server.py) and create your first project in the page.")


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("check").set_defaults(f=check)
    m = sub.add_parser("mcp"); m.add_argument("--name", required=True); m.set_defaults(f=mcp)
    p = sub.add_parser("phone"); p.add_argument("--apply", action="store_true"); p.add_argument("--allow", default="")
    p.add_argument("--port", type=int, default=8460); p.set_defaults(f=phone)
    x = sub.add_parser("app"); x.add_argument("--remove", action="store_true"); x.set_defaults(f=app)
    i = sub.add_parser("init", help="make a new data folder for a team")
    i.add_argument("--path", default="", help="where to make it (default: Multaqa-data next to this folder)")
    i.add_argument("--github", default="", metavar="URL", help="a PRIVATE GitHub repo to push the first commit to")
    i.add_argument("--name", default="Team", help="the team's name (README and first commit)")
    i.add_argument("--git-name", default="", help="set Git's user.name in the data folder (when Git has none)")
    i.add_argument("--git-email", default="", help="set Git's user.email in the data folder (when Git has none)")
    i.set_defaults(f=init)
    d = sub.add_parser("data"); d.add_argument("url", help="your team's data repo, e.g. https://github.com/OWNER/REPO")
    d.add_argument("--path", default="", help="where to put it (default: Multaqa-data next to this folder)"); d.set_defaults(f=data)
    a = ap.parse_args()
    a.f(a)


if __name__ == "__main__":
    main()
