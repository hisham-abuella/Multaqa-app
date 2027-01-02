#!/usr/bin/env python3
"""The website (website/) and its embedded demo (tools/build-website.py). python3 tests/test_website.py

- build-website.py builds a read-only copy of web/ on made-up demo data, marked static, and reads nothing else
  (not the configured data folder, not the spaces file);
- static mode in web/app.js: an export marked <meta name="multaqa-static"> is read-only even on 127.0.0.1, no query
  string changes the mode, every write is refused with a "read-only demo" notice, search works locally, and the
  demo's dates move forward from the build date;
- the website loads nothing from other sites, and its commands are the README's.
"""
import html
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import unittest


def private_words():
    """Real names and user names that must never reach the website. They live outside Git, one per line, in
    local/private-words.txt (local/ is ignored), or in MULTAQA_PRIVATE_WORDS (comma-separated), so this public
    test names no one. The computer's own user name is always included."""
    words = {w.strip() for w in os.environ.get("MULTAQA_PRIVATE_WORDS", "").split(",") if w.strip()}
    f = pathlib.Path(__file__).resolve().parent.parent / "local" / "private-words.txt"
    if f.exists():
        words |= {w.strip() for w in f.read_text(encoding="utf-8").splitlines() if w.strip() and not w.startswith("#")}
    user = pathlib.Path.home().name
    if len(user) > 3:
        words.add(user)
    return sorted(words)

ROOT = pathlib.Path(__file__).resolve().parent.parent
SITE = ROOT / "website"


def clean_env(**extra):
    env = {k: v for k, v in os.environ.items() if not k.startswith(("MULTAQA_", "GIT_"))}
    env.update(extra)
    return env


class BuildWebsite(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = pathlib.Path(tempfile.mkdtemp(prefix="multaqa-website-test-"))
        # a decoy data folder: build-website.py must never read it
        decoy = cls.tmp / "decoy" / "projects" / "secret-plans"
        decoy.mkdir(parents=True)
        (decoy / "project.json").write_text('{"name": "Secret plans"}', encoding="utf-8")
        (cls.tmp / "home").mkdir()
        cls.out = cls.tmp / "website" / "demo"
        cls.result = subprocess.run([sys.executable, str(ROOT / "tools" / "build-website.py"), "--test-output", str(cls.out)], capture_output=True, text=True,
                                 env=clean_env(HOME=str(cls.tmp / "home"), MULTAQA_DATA=str(cls.tmp / "decoy"), MULTAQA_SPACES=str(cls.tmp / "nope.json")),
                                 timeout=180)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def test_builds(self):
        self.assertEqual(self.result.returncode, 0, self.result.stderr)

    def test_cache_version_on_app_files(self):
        """Each deploy loads fresh files: app.css and app.js carry ?v=<short hash of the file> in the demo's index.html."""
        import hashlib
        page = (self.out / "index.html").read_text(encoding="utf-8")
        for name, attr in (("app.css", "href"), ("app.js", "src")):
            want = hashlib.sha256((self.out / name).read_bytes()).hexdigest()[:10]
            self.assertIn(f'{attr}="{name}?v={want}"', page)
            self.assertEqual(page.count(name), 1)
        # the committed demo matches too
        committed = (SITE / "demo" / "index.html").read_text(encoding="utf-8")
        for name in ("app.css", "app.js"):
            ver = hashlib.sha256((SITE / "demo" / name).read_bytes()).hexdigest()[:10]
            self.assertIn(f"{name}?v={ver}", committed, "run: python3 tools/build-website.py")

    def test_setup_guide_copied_byte_for_byte(self):
        self.assertEqual((self.out.parent / "SETUP.md").read_bytes(), (ROOT / "SETUP.md").read_bytes())

    def test_demo_needs_no_remote_whiteboard_frames(self):
        page = (self.out / "index.html").read_text(encoding="utf-8")
        policy = re.search(r'Content-Security-Policy" content="([^"]+)"', page).group(1)
        self.assertIn("frame-src 'self';", policy)
        self.assertNotRegex(policy, r"\*|https?:")

    def test_marked_read_only(self):
        page = (self.out / "index.html").read_text(encoding="utf-8")
        self.assertIn('<meta name="multaqa-static"', page)
        self.assertNotIn("manifest.webmanifest", page)

    def test_only_the_demo_projects(self):
        data = json.loads((self.out / "data.json").read_text(encoding="utf-8"))
        self.assertEqual(sorted(p["slug"] for p in data["projects"]), ["books", "garden"])
        self.assertEqual(sorted(c["slug"] for c in data["home"]), ["books", "garden"])
        text = json.dumps(data, ensure_ascii=False)
        self.assertNotIn("Secret plans", text)
        self.assertNotIn('"login"', text)
        people = {m["by"] for d in data["p"].values() for msgs in d["messages"].values() for m in msgs}
        self.assertEqual(people, {"Amira", "Sam", "Claude (Amira's session)"})

    def test_build_date_recorded(self):
        import datetime
        data = json.loads((self.out / "data.json").read_text(encoding="utf-8"))
        self.assertEqual(data["built"], datetime.date.today().isoformat())

    def test_boards_for_the_tour(self):
        board = json.loads((self.out / "boards" / "garden.json").read_text(encoding="utf-8"))
        self.assertTrue(any(e["type"] == "sticky" for e in board["elements"]))
        self.assertTrue(any(b["name"] == "garden" for b in json.loads((self.out / "data.json").read_text(encoding="utf-8"))["p"]["garden"]["state"]["boards"]))

    def test_refuses_another_folder(self):
        for args in (["--test-output", str(self.tmp / "elsewhere")], [str(self.tmp / "elsewhere")]):
            r = subprocess.run([sys.executable, str(ROOT / "tools" / "build-website.py"), *args], capture_output=True, text=True,
                               env=clean_env(HOME=str(self.tmp / "home")), timeout=60)
            self.assertNotEqual(r.returncode, 0)
            self.assertFalse((self.tmp / "elsewhere").exists())
        # a test output outside the system temp folder is refused too
        r = subprocess.run([sys.executable, str(ROOT / "tools" / "build-website.py"), "--test-output", str(ROOT / "website" / "demo")],
                           capture_output=True, text=True, env=clean_env(), timeout=60)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("refusing", r.stderr)

    def test_preimported_hub_and_decoy_spaces_file(self):
        """A process that already imported hub, with a spaces file naming a decoy space, must still export only the demo."""
        decoy = self.tmp / "decoy-space"
        (decoy / "projects" / "secret-plans").mkdir(parents=True)
        (decoy / "projects" / "secret-plans" / "project.json").write_text('{"name": "Secret plans"}', encoding="utf-8")
        subprocess.run(["git", "init", "-q", str(decoy)], check=True, env=clean_env())
        spaces = self.tmp / "decoy-spaces.json"
        spaces.write_text(json.dumps({"spaces": [{"id": "decoy", "name": "Decoy", "path": str(decoy)}]}), encoding="utf-8")
        out = self.tmp / "pre" / "website" / "demo"
        code = ("import sys, importlib.util; sys.path.insert(0, %r); import hub; "
                "spec = importlib.util.spec_from_file_location('bw', %r); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); "
                "m.main(%r, test_output=True)") % (str(ROOT / "tools"), str(ROOT / "tools" / "build-website.py"), str(out))
        r = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=180,
                           env=clean_env(HOME=str(self.tmp / "home"), MULTAQA_SPACES=str(spaces), MULTAQA_DATA=str(decoy)))
        self.assertEqual(r.returncode, 0, r.stderr)
        text = (out / "data.json").read_text(encoding="utf-8")
        self.assertNotIn("Secret plans", text)
        self.assertNotIn("secret-plans", text)

    def test_child_aborts_when_the_space_is_not_the_demo(self):
        decoy = self.tmp / "decoy-space2"
        (decoy / "projects").mkdir(parents=True)
        out = self.tmp / "abort" / "website" / "demo"
        r = subprocess.run([sys.executable, str(ROOT / "tools" / "build-website.py"), "--export-child", str(self.tmp / "not-this"), str(out)],
                           capture_output=True, text=True, timeout=60,
                           env=clean_env(MULTAQA_DATA=str(decoy), MULTAQA_SPACES=os.devnull))
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("refusing to export", r.stderr)
        self.assertFalse(out.exists())


def node_run(script, *args):
    r = subprocess.run(["node", "-e", script, *args], capture_output=True, text=True, timeout=30)
    assert r.returncode == 0, r.stderr
    return json.loads(r.stdout)


def block(src, start, end):
    i = src.index(start)
    return src[i:src.index(end, i) + len(end)]


@unittest.skipUnless(shutil.which("node"), "Node.js not found")
class StaticMode(unittest.TestCase):
    APP = (ROOT / "web" / "app.js").read_text(encoding="utf-8")

    def test_long_team_text_renders_quickly_and_stays_escaped(self):
        js = "\n".join([block(self.APP, "function esc(s)", "\n}\n"),
                        block(self.APP, "// <search>", "// </search>"),
                        block(self.APP, "function fmt(s)", "\n}\nfunction md(src) {")
                        .split("function md(src)")[0],
                        block(self.APP, "function md(src)", "\n}\n"),
                        block(self.APP, "function hl(text", "\n}\n")])
        times = node_run(js + r"""
const times = [];
for (const s of ["[".repeat(200000), "[x](".repeat(50000), "a" + " ".repeat(200000) + "x",
                 "![x](file:a.png)".repeat(15000), "<img>".repeat(40000)]) {
  const start = performance.now();
  const html = md(s);
  if (html.includes("<img") || !html.includes(esc(s))) throw Error("expected escaped plain text");
  hl(plainPreview(s), "x");
  times.push(performance.now() - start);
}
if (md("<img src=x onerror=1>").includes("<img")) throw Error("raw tag");
if (!md("[safe](https://example.org)").includes("href=") ||
    md("[bad](javascript:1) [bad](//evil)").includes("href=")) throw Error("link policy");
console.log(JSON.stringify(times));
""")
        self.assertLess(max(times), 300, times)

    def test_board_text_fallback_and_trailing_newlines(self):
        board = (ROOT / "whiteboard/web/board.js").read_text(encoding="utf-8")
        js = board[board.index("const esc ="):board.index("const newId =")]
        js += block(board, "function trimNewlines", "\n}\n")
        self.assertTrue(node_run(js + r"""
const text = "**word**<".repeat(25000);
const lines = "x" + "\n".repeat(200000) + "x";
console.log(JSON.stringify(rich(text) === esc(text) && trimNewlines(lines + "\n\n") === lines));
"""))

    def test_live_page_is_not_marked(self):
        self.assertNotIn("multaqa-static", (ROOT / "web" / "index.html").read_text(encoding="utf-8"))

    def test_rail_never_draws_null(self):
        """drawRail() once passed null to replaceChildren() in the read-only demo, which drew the word "null" under the projects."""
        rail = block(self.APP, "function drawRail() {", "\n}\n")
        self.assertNotIn(": null);", rail)
        self.assertIn("...(LIVE ? [", rail)
        css = (ROOT / "web" / "app.css").read_text(encoding="utf-8")
        self.assertRegex(css, r"\.mark-in \{[^}]*z-index: 1")   # the rotated square must not cover the initials

    def test_live_mode_keeps_the_embedded_board(self):
        """Only the read-only copy draws the board from boards/<name>.json; live mode still embeds the whiteboard server."""
        vb = block(self.APP, "function viewBoard(name) {", "\n}\n")
        self.assertIn("const url = LIVE ? boardUrl(name) : \"\";", vb)
        self.assertIn('h("iframe", { class: "boardframe", src: url', vb)
        self.assertIn("} else if (!LIVE && STATIC) {", vb)
        self.assertLess(vb.index("if (url) {"), vb.index("} else if (!LIVE && STATIC) {"))   # the embedded board is tried first
        self.assertIn("The whiteboard isn't running. Start the app without --no-board.", vb)   # live fallback unchanged
        self.assertNotIn("staticBoard", block(self.APP, "function boardUrl(name) {", "\n}\n"))
        # the drawing code never writes: no fetch method other than GET, no api() call
        draw = block(self.APP, "function staticBoard(b) {", "\n}\nfunction viewNewBoard")
        self.assertNotIn("api(", draw)
        self.assertNotIn("method:", draw)
        self.assertNotIn(".innerHTML = ", draw.replace("lines.innerHTML", ""))   # board text goes in as text nodes

    def test_mock_ask_ai_is_static_only(self):
        """The prepared-answer Ask AI exists only in a marked static export; live mode keeps the real /api/ask path."""
        self.assertIn("const DEMO_AI = FORCED_STATIC && !COPY;", self.APP)   # a view-only copy for other people has no Ask AI at all
        self.assertIn("const aiOn = () => DEMO_AI || !!(S && S.ai && LIVE);", self.APP)
        send = block(self.APP, "async function aiSend(text, again, proj = P) {", "\n  text = String")
        self.assertIn("if (!LIVE) { toast(READ_ONLY); return; }", send)   # the mock never goes through aiSend
        self.assertIn("fetch(`/api/ask?p=${encodeURIComponent(proj)}`", self.APP)
        self.assertEqual(self.APP.count("/api/ask"), 1)
        self.assertIn("if (DEMO_AI) return drawDemoAI();", block(self.APP, "function drawAI() {", "const el = aiPanel()"))
        self.assertIn("if (!LIVE && !DEMO_AI) { toast(READ_ONLY); return; }", block(self.APP, "function openAI(prefill) {", "atHome()"))
        mock = block(self.APP, "// ---------- Ask AI in the website demo: prepared answers, no AI ----------", "// ---------- version and")
        for bad in ("fetch(", "/api/", "XMLHttpRequest", "sendBeacon", "localStorage", "innerHTML = it.", "eval("):
            self.assertNotIn(bad, mock)
        self.assertNotIn('h("textarea"', mock)
        self.assertNotIn("daiFree", mock)
        self.assertIn("Sample answers · No AI service is connected", mock)
        self.assertIn('id: "ai-in"', block(self.APP, "function drawAI() {", "async function aiAttach"))
        # answers are computed from the exported data, not written out
        for word in ("D.todo", "D.calendar", "D.messages", "D.board", "D.docs"):
            self.assertIn(word, mock)
        self.assertNotIn("Elm Street", mock)
        self.assertNotIn("Amira", mock)
        # mouse drag gestures: static only; the touch handlers stay
        g = block(self.APP, "function phoneGestures() {", "\n}\n")
        self.assertIn("if (DEMO_AI) {", g)
        for ev in ("touchstart", "touchmove", "touchend", "touchcancel"):
            self.assertIn(f'document.addEventListener("{ev}"', g)
        self.assertIn("(coarse.matches || DEMO_AI)", g)
        self.assertIn("if (LIVE || DEMO_AI) phoneGestures();", self.APP)

    def test_full_demo_links(self):
        page = (SITE / "index.html").read_text(encoding="utf-8")
        links = re.findall(r'<a [^>]*href="demo/"[^>]*>', page)
        self.assertEqual(len(links), 2, links)   # window title bar, Other paths
        app = block(page, '<section class="app-sec"', '</section>')
        self.assertEqual(app.count('href="demo/"'), 1)
        self.assertEqual(app.count('Open the full demo'), 1)
        for a in links:
            self.assertIn('target="_blank"', a)
            self.assertIn('rel="noopener"', a)

    def test_no_query_override(self):
        self.assertNotIn("URLSearchParams(location.search).has", self.APP)
        line = next(l for l in self.APP.splitlines() if l.startswith("const LIVE"))
        self.assertTrue(line.startswith("const LIVE = !FORCED_STATIC && ("), line)

    def test_mode_by_host_and_mark_only(self):
        lines = [l for l in self.APP.splitlines() if l.startswith(("const FORCED_STATIC", "const LIVE"))]
        self.assertEqual(len(lines), 2)
        script = """
const cases = JSON.parse(process.argv[1]), code = process.argv[2], out = [];
for (const [host, search, meta] of cases) {
  const location = { hostname: host, search };
  const document = { querySelector: s => (meta && s === 'meta[name="multaqa-static"]') ? {} : null };
  out.push(new Function("location", "document", code + "\\n; return LIVE;")(location, document));
}
console.log(JSON.stringify(out));
"""
        cases = [["127.0.0.1", "", False], ["localhost", "", False], ["box.tail1.ts.net", "", False],   # live
                 ["127.0.0.1", "", True],                                                                 # marked: read-only
                 ["127.0.0.1", "?static", False], ["127.0.0.1", "?static=false", False], ["localhost", "?a=1&static", False],   # a query never changes it
                 ["example.github.io", "", False]]   # anywhere else: read-only as before
        out = node_run(script, json.dumps(cases), "\n".join(lines))
        self.assertEqual(out, [True, True, True, False, True, True, True, False])

    def test_writes_refused_in_static_mode(self):
        script = """
let toasts = [];
const LIVE = false, STATIC = {}; function toast(m) { toasts.push(m); }
const code = process.argv[1];
const api = new Function("COPY", "LIVE", "STATIC", "toast", "staticApi", "me", "P", "GLOBAL", code + "\\n; return api;")(false, LIVE, STATIC, toast, p => ({ read: p }), () => "", "garden", []);
(async () => {
  const out = [];
  out.push(await api("/api/todo"));
  for (const [path, body] of [["/api/channel/general", { text: "hi" }], ["/api/todo/t1/done", { done: true }], ["/api/doc", { path: "a.md", text: "x" }], ["/api/sync", {}], ["/api/todo/t1/edit", {}]]) {
    try { await api(path, body); out.push("accepted " + path); } catch (e) { out.push("refused"); }
  }
  console.log(JSON.stringify({ out, toasts: toasts.length }));
})();
"""
        code = block(self.APP, 'const READ_ONLY =', "\n}\n")
        res = node_run(script, code)
        self.assertEqual(res["out"], [{"read": "/api/todo"}] + ["refused"] * 5)
        self.assertEqual(res["toasts"], 5)
        self.assertIn("read-only demo", self.APP)

    def test_demo_dates_age(self):
        script = """
const code = process.argv[1];
const f = new Function(code + "\\n; return { shiftDates, daysSince };")();
const d = { at: "2026-12-24 10:16", start: "2026-12-30", key: "2026-12-24 10:16|Sam|1", id: "2026-12-28-work-day", text: "Plan for 2026-12-24 onwards", n: 3, list: [{ end: "2027-01-01" }] };
const days = f.daysSince("2026-12-26", "2027-01-05");
console.log(JSON.stringify({ days, same: f.shiftDates(d, 0) === d, back: f.shiftDates(d, -1).at, r: f.shiftDates(d, days) }));
"""
        res = node_run(script, block(self.APP, "// <aging>", "// </aging>"))
        self.assertEqual(res["days"], 10)
        self.assertTrue(res["same"])
        self.assertEqual(res["back"], "2026-12-23 10:16")
        r = res["r"]
        self.assertEqual((r["at"], r["start"], r["key"]), ("2027-01-03 10:16", "2027-01-09", "2027-01-03 10:16|Sam|1"))
        self.assertEqual(r["list"][0]["end"], "2027-01-11")
        self.assertEqual((r["id"], r["text"], r["n"]), ("2026-12-28-work-day", "Plan for 2026-12-24 onwards", 3))   # ids and prose stay

    def test_local_search(self):
        data = json.loads((SITE / "demo" / "data.json").read_text(encoding="utf-8"))
        script = """
const fs = require("fs");
const STATIC = JSON.parse(fs.readFileSync(process.argv[2], "utf8")); let P = "garden";
const code = process.argv[1];
const f = new Function("STATIC", "P", code + "\\n; return staticSearch;");
const here = f(STATIC, "garden"), res = here("seeds", 30, false), all = here("book", 30, true), none = here("zzzqqq", 30, false);
STATIC.p.garden.board = "# Board 'garden--plans' (version 1, 1 elements)\\n- n1 sticky yellow at (1,1 50x50): إِدَارَة";
const note = here("اداره", 30, false).find(x => x.kind === "whiteboard");
console.log(JSON.stringify({ note, kinds: [...new Set(res.map(x => x.kind))], projects: [...new Set(all.map(x => x.project))], none: none.length, first: res[0] }));
"""
        res = node_run(script, block(self.APP, "// <search>", "// </search>"), str(SITE / "demo" / "data.json"))
        self.assertEqual((res["note"]["board"], res["note"]["id"]), ("garden--plans", "n1"))
        self.assertTrue(res["kinds"], "searching seeds found nothing")
        self.assertIn("books", res["projects"])
        self.assertEqual(res["none"], 0)
        self.assertTrue({"kind", "where", "snippet", "project"} <= set(res["first"]))


class WebsitePage(unittest.TestCase):
    PAGE = (SITE / "index.html").read_text(encoding="utf-8")

    def test_nothing_loaded_from_outside(self):
        bad = []
        for tag in re.findall(r"<(?:link|script|img|iframe|source|video|audio)\b[^>]*>", self.PAGE):
            for url in re.findall(r'\b(?:src|href)="([^"]+)"', tag):
                if re.match(r"^(https?:)?//", url):
                    bad.append(url)
                elif not (SITE / (url.split("#")[0].split("?")[0].rstrip("/") + ("/index.html" if url.split("#")[0].endswith("/") else ""))).is_file():
                    bad.append(url + " (missing)")
        for f in [*SITE.glob("*.css"), *SITE.glob("*.js")]:
            text = f.read_text(encoding="utf-8")
            bad += [f"{f.name}: {u}" for u in re.findall(r"https?://[^\s\"'`)]+", text) if not u.startswith("http://www.w3.org/2000/svg")]
            for src in re.findall(r"url\(([^)]+)\)", text):
                src = src.strip("'\" ")
                if not src.startswith(("data:", "#")) and not (f.parent / src).is_file():
                    bad.append(f"{f.name}: url({src})")
        self.assertEqual(bad, [])

    def test_no_style_attributes(self):   # the page's CSP allows none
        self.assertNotIn(' style="', self.PAGE)
        self.assertNotRegex(self.PAGE, r"(?i)<style\b")
        self.assertIn("default-src 'self'", self.PAGE)

    def test_privacy_notes(self):
        setup = (ROOT / "SETUP.md").read_text(encoding="utf-8")
        self.assertIn("Other accounts on the same computer can reach Multaqa", setup)
        for page in (setup, (ROOT / "README.md").read_text(encoding="utf-8"), block(self.PAGE, 'id="faq"', '</section>')):
            self.assertRegex(page, r"phone[^.]*Ask AI sends your question and the project content it reads to Anthropic"
                                   r"[^.]*Claude account on the computer that runs Multaqa")
        for name in ("CLAUDE.md", "SETUP.md", "README.md"):
            page = (ROOT / name).read_text(encoding="utf-8")
            self.assertIn("Start Claude in the app folder", page)
            self.assertIn("git -C ../Multaqa-data pull --rebase", page)

    def test_ai_disclosure_keeps_flag_together(self):
        self.assertIn('<code class="nw">--no-ai</code>', block(self.PAGE, 'class="ai-sent"', '</p>'))

    def test_commands_are_the_readmes(self):
        readme = (ROOT / "README.md").read_text(encoding="utf-8")
        blocks = re.findall(r"<pre><code>(.*?)</code></pre>", self.PAGE, re.S)
        self.assertGreaterEqual(len(blocks), 6)
        for block in blocks:
            for line in html.unescape(re.sub(r"<[^>]+>", "", block)).splitlines():
                # README writes the Windows variants of these as "use python for python3"
                ok = line in readme or re.sub(r"^python ", "python3 ", line) in readme
                self.assertTrue(ok, f"not in README.md: {line}")
        typed = html.unescape(re.search(r'<code class="mcp-cmd">(.*?)</code>', self.PAGE, re.S).group(1))
        self.assertIn(typed, readme)

    def test_only_demo_people(self):
        text = re.sub(r"<[^>]+>", " ", self.PAGE)
        for word in private_words():   # real names kept on this computer only (see private_words)
            self.assertNotIn(word.lower(), text.lower(), "a private word is on the page")

    def test_anchors_exist(self):
        ids = set(re.findall(r'\bid="([^"]+)"', self.PAGE))
        for target in re.findall(r'href="#([^"]+)"', self.PAGE):
            self.assertIn(target, ids, f"href=#{target} has no target")

    def test_hero(self):
        hero = block(self.PAGE, '<header class="hero"', '</header>')
        self.assertIn("<h1>Your team's workspace. On your own computer.</h1>", hero)
        self.assertRegex(hero, r'<p class="lede">[^.]*chat, tasks, calendar, docs, sheets and whiteboards[^.]*files stay in a Git repo you control[.]</p>')
        self.assertEqual(re.findall(r'<a [^>]*>([^<]+)</a>', hero), ["Try the demo", "Set it up"])
        self.assertIn('class="btn btn-gold" href="#app">Try the demo', hero)
        self.assertIn('class="btn btn-ghost" href="#how">Set it up', hero)
        self.assertNotIn('id="pill"', hero)
        self.assertLess(hero.index('class="cta-row"'), hero.index('id="stage"'))
        self.assertEqual(re.findall(r"<li>(.*?)</li>", hero), ["Plain files", "No database", "No Multaqa account"])

    def test_read_only_chapters(self):
        self.assertNotIn("TODO", self.PAGE)
        chapters = re.findall(r'class="ch-t">([^<]+)', self.PAGE)
        self.assertEqual(chapters, ["Overview", "Chat", "Tasks", "Calendar", "Docs", "Board", "Projects"])
        self.assertIn("See assigned tasks, comments and completion progress.", self.PAGE)
        self.assertNotRegex(block(self.PAGE, 'id="chapters"', '</ul>'), r"(?i)tick |drag |edit |post |add ")

    def test_claims(self):
        text = html.unescape(re.sub(r"<[^>]+>", " ", self.PAGE))
        text = " ".join(text.split())
        self.assertIn("Free for personal and non-commercial use: clubs, schools, charities and other non-profit groups.", text)
        for bad in ("no accounts, no cloud", "Free for personal use, teams", "Every save is a commit", "Git keeps every version", "nothing is lost",
                    "See it live", "Up and running in three steps", "the code is open", "no files, no other servers", "Works offline on your computer"):
            self.assertNotIn(bad.lower(), text.lower(), bad)
        for good in ("Try the demo", "Run the demo locally", "no Multaqa account", "no delete tool", "Git keeps the versions you have committed",
                     "board changes are committed when you Sync", "Skip to tour controls"):
            self.assertIn(good.lower(), text.lower(), good)
        # the two claims the owner may change later are marked in the page
        self.assertGreaterEqual(self.PAGE.count("<!-- CLAIM data-location"), 2)
        self.assertGreaterEqual(self.PAGE.count("<!-- CLAIM ai-clients"), 2)

    def test_hosting_steps(self):
        host = block(self.PAGE, 'id="host"', '</section>')
        self.assertNotIn("host-nav", host)
        self.assertIn('<span class="g-sync-a">Sync spaces</span>', host)
        self.assertNotIn("Sync with GitHub", host)
        self.assertEqual(re.findall(r'<h3 [^>]*>([^<]+)', host),
                         ["Run on your computer", "Choose where files live", "Connect your phone"])
        for fact in ("Git 2.28+", "Python 3.9+", "local", "private GitHub repo", "optional", "Tailscale"):
            self.assertIn(fact, host)

    def test_setup_guide_offered(self):
        self.assertIn('id="copy-guide"', self.PAGE)
        self.assertIn("Copy AI setup guide", self.PAGE)
        self.assertIn("Preview exactly what gets copied", self.PAGE)
        self.assertIn("Copying runs nothing and sends nothing to an AI.", self.PAGE)
        self.assertIn("Copy the installation guide and a request to follow it step by step. Paste them into Claude Code or Codex.", self.PAGE)
        self.assertIn("Replace the team name, your name and email before running these commands.", self.PAGE)
        setup = block(self.PAGE, 'id="how"', '</section>')
        choices = block(setup, 'class="setup-choice"', 'id="manual-setup"')
        self.assertLess(setup.index("Git 2.28+ and Python 3.9+"), setup.index(choices))
        self.assertIn('/blob/main/LICENSE">Free for non-commercial use</a>', choices)
        self.assertEqual(re.findall(r'role="tab" [^>]*>([^<]+)', choices), ["Manual setup", "Coding agent setup"])
        for name in ("manual-setup", "ai-setup"):
            self.assertIn(f'aria-controls="{name}"', choices)
            self.assertIn(f'id="{name}" role="tabpanel"', setup)
        self.assertLess(setup.index(choices), setup.index('id="steps"'))
        self.assertIn('href="#how">Set it up', self.PAGE)
        self.assertNotIn('id="get"', self.PAGE)
        # the page order: hero, app, make it yours, host, AI (optional), set up, FAQ
        order = [self.PAGE.index(f'id="{i}"') for i in ("app", "yours", "host", "ai", "how", "faq")]
        self.assertEqual(order, sorted(order))

    def test_setup_guide_in_sync_with_the_repo(self):
        self.assertEqual((SITE / "SETUP.md").read_bytes(), (ROOT / "SETUP.md").read_bytes(), "run: python3 tools/build-website.py --setup-only")

    def test_phone_viewport(self):
        self.assertIn("viewport-fit=cover", self.PAGE)

    def test_tour_files_keep_no_query_override(self):
        for f in ("tour.js", "site.js"):
            self.assertNotIn("?static", (SITE / f).read_text(encoding="utf-8"))


class PublishedTree(unittest.TestCase):
    """Everything committed under website/ (the folder that gets published), nested files included."""
    ALLOWED_PEOPLE = {"Amira", "Sam", "Claude (Amira's session)", "Claude (Sam's session)"}

    def files(self):
        return [f for f in SITE.rglob("*") if f.is_file() and f.suffix not in (".woff2", ".png", ".ico")]

    def test_no_private_traces(self):
        bad = []
        for f in self.files():
            text = f.read_text(encoding="utf-8", errors="replace")
            if f.name == "SETUP.md":   # the guide's own placeholders: the default data folder name and an example tailnet name
                text = text.replace("../Multaqa-data", "").replace("/full/path/to/Multaqa-data", "").replace("your-computer.tail1234.ts.net", "")
            code = f.suffix in (".js", ".html", ".css")   # the app's own code names .ts.net as a live-mode host; data must not
            for pat in (r"/Users/", r"/home/\w+/", r"C:\\Users", r"\.ts\.net", r"Multaqa-data", r"\"login\"\s*:"):
                if code and pat == r"\.ts\.net":
                    continue
                if re.search(pat, text):
                    bad.append(f"{f.relative_to(SITE)}: {pat}")
            for word in private_words():
                if word.lower() in text.lower():
                    bad.append(f"{f.relative_to(SITE)}: a private word")
            for mail in re.findall(r"[\w.+-]+@[\w-]+\.[\w.-]+", text):
                if not mail.lower().endswith(("@example.org", "@example.com")) and not (f.suffix == ".ics" and mail.endswith(".multaqa")):   # .ics UIDs
                    bad.append(f"{f.relative_to(SITE)}: {mail}")
        self.assertEqual(bad, [])

    def test_calendar_files_are_invented(self):
        ics = list((SITE / "demo").glob("*.ics"))
        self.assertEqual(sorted(f.stem for f in ics), ["books", "garden"])
        for f in ics:
            raw = f.read_bytes()
            self.assertIn(b"\r\n", raw)          # iCalendar wants CRLF, kept byte for byte
            text = raw.decode("utf-8")
            for line in re.findall(r"^(?:ORGANIZER|ATTENDEE)[^\r\n]*", text, re.M):
                self.assertRegex(line, r"example\.(org|com)", line)

    def test_boards_and_data_have_only_demo_people(self):
        for f in (SITE / "demo" / "boards").glob("*.json"):
            for e in json.loads(f.read_text(encoding="utf-8"))["elements"]:
                self.assertIn(e.get("by"), self.ALLOWED_PEOPLE | {None}, f"{f.name}: {e.get('by')}")
        data = json.loads((SITE / "demo" / "data.json").read_text(encoding="utf-8"))
        self.assertEqual(sorted(data["p"]), ["books", "garden"])
        seen = set()
        for d in data["p"].values():
            seen |= {t.get("who") for t in d["todo"] if t.get("who")}
            seen |= {c.get("by") for t in d["todo"] for c in t.get("comments", [])}
            seen |= {m["by"] for ms in d["messages"].values() for m in ms}
        for who in seen:
            for name in re.split(r",\s*", who):
                self.assertIn(name, self.ALLOWED_PEOPLE | {"Amira", "Sam"}, name)

    def test_no_uploads_or_logos_published(self):
        self.assertFalse((SITE / "demo" / "files").exists())
        self.assertFalse((SITE / "demo" / "logos").exists())



if __name__ == "__main__":
    unittest.main(verbosity=1)
