"""Sheets: storage, conflicts, damaged files, the API, phone access and the AI tools. Throwaway folders and free ports.
python3 tests/test_sheets.py"""
import json, os, pathlib, shutil, signal, socket, subprocess, sys, tempfile, time, unittest, urllib.error, urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
TMP = pathlib.Path(tempfile.mkdtemp(prefix="multaqa-sheets-test-")).resolve()
OWNER, FRIEND, TS_NAME = "owner@example.invalid", "friend@example.invalid", "test-host.example.ts.net"
os.environ.update(MULTAQA_SPACES=str(TMP / "spaces.json"), MULTAQA_SPACES_HOME=str(TMP / "new"), MULTAQA_DATA=str(TMP / "team"),
                  GIT_CONFIG_GLOBAL=str(TMP / "gitconfig"), GIT_CONFIG_NOSYSTEM="1")
(TMP / "gitconfig").write_text("[user]\n\tname = Test\n\temail = test@example.invalid\n[init]\n\tdefaultBranch = main\n")
sys.path.insert(0, str(ROOT / "tools"))


def git(d, *a):
    return subprocess.run(["git", "-C", str(d), *a], capture_output=True, text=True, check=True).stdout


for name in ("team", "mine"):
    (TMP / name / "projects").mkdir(parents=True); (TMP / name / "boards").mkdir()
    (TMP / name / "README.md").write_text(name + "\n")
    git(TMP, "init", "-q", str(TMP / name)); git(TMP / name, "add", "-A"); git(TMP / name, "commit", "-q", "-m", "start")
(TMP / "spaces.json").write_text(json.dumps([{"id": "team", "path": str(TMP / "team"), "name": "Team", "phone": [OWNER, FRIEND]},
                                             {"id": "mine", "path": str(TMP / "mine"), "name": "Mine", "phone": [OWNER]}]))
import hub  # noqa: E402  (after the environment above)

A = hub.create_project("Alpha", "alpha", "", "team")
B = hub.create_project("Secret", "secret", "", "mine")
for pr in (A, B):
    hub.commit([pr.dir, pr.board], "add")


def tearDownModule():
    shutil.rmtree(TMP, ignore_errors=True)


def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p


class Storage(unittest.TestCase):
    def new(self, rows=None, title="Budget"):
        d = A.add_sheet(title, rows)
        return d["name"], d

    def test_create_names_and_values(self):
        n, d = self.new([["Item", "Price"], ["Tea", 2.5], [None, True], ["شاي", "=B2*2"]], "Names")
        self.assertEqual((n, d["cells"]), ("names", {"1": {"A": "Item", "B": "Price"}, "2": {"A": "Tea", "B": "2.5"}, "3": {"B": "TRUE"}, "4": {"A": "شاي", "B": "=B2*2"}}))
        self.assertEqual([self.new(title=t)[0] for t in ("Names", "ميزانية", "ميزانية", "../../x")], ["names-2", "sheet", "sheet-2", "x"])
        self.assertIn({"name": "sheet", "title": "ميزانية"}, A.sheets())
        for title in ("", "  ", "x" * 61, "CLAUDE.md"[:0]):
            with self.assertRaises(ValueError):
                A.add_sheet(title)
        for rows in ("x", ["x"], [[{}]], [[1]] * 2001, [[1] * 53], [["x" * 5001]]):
            with self.assertRaises(ValueError):
                A.add_sheet("Bad", rows)
        self.assertFalse((A.sheets_dir / "bad.json").exists())

    def test_cells_conflicts(self):
        n, _ = self.new([["a", "b"]], "Conflicts")
        out = A.edit_sheet(n, [{"cell": "A1", "v": "x", "was": {"v": "a"}}, {"cell": "B1", "v": "y", "was": {"v": "old"}}, {"cell": "C9", "v": "new", "was": {"v": ""}}])
        self.assertEqual((out["conflicts"], out["cells"]), (["B1"], {"1": {"A": "x", "B": "b"}, "9": {"C": "new"}}))
        self.assertEqual(A.edit_sheet(n, [{"cell": "A1", "v": "x", "was": {"v": "a"}}])["conflicts"], [])   # both typed the same
        out = A.edit_sheet(n, [{"cell": "A1", "v": "", "was": {"v": "x"}}, {"cell": "B1", "s": {"b": 1, "bg": "blue"}, "was": {"s": {}}}])
        self.assertEqual((out["cells"]["1"], out["styles"]), ({"B": "b"}, {"1": {"B": {"b": 1, "bg": "blue"}}}))
        rev = out["rev"]
        A.edit_sheet(n, [{"cell": "D1", "v": 5}], base=rev)
        with self.assertRaisesRegex(ValueError, "changed this sheet"):
            A.edit_sheet(n, [{"cell": "D1", "v": 6}], base=rev)
        with self.assertRaisesRegex(ValueError, "Send base"):
            A.edit_sheet(n, [{"cell": "D1", "v": 6}])
        before = A.sheet_path(n).read_bytes()
        for ch in ([], "x", [{"cell": "A0"}], [{"cell": "BA1", "v": "1", "was": {}}], [{"cell": "A2001", "v": "", "was": {}}], [{"cell": "a1", "v": "", "was": {}}], ["A1"],
                   [{"cell": "A1", "v": "ok", "was": {"v": ""}}, {"cell": "A1", "v": [], "was": {"v": ""}}],
                   *([{"cell": "A1", "s": s, "was": {"s": {}}}] for s in ("x", {"bg": "red;x"}, {"b": 2}, {"url": 1}, {"bg": []}, {"b": True, "x": 1}))):
            with self.assertRaises(ValueError, msg=ch):
                A.edit_sheet(n, ch)
        self.assertEqual(A.sheet_path(n).read_bytes(), before)

    def test_rows_and_columns(self):
        n, d = self.new([["n", "x"], [1, "=A2"], [2, "=SUM(A2:A3)"], [3, '=$A$4&"A4"'], ["t", "=SUM(A2:A4)"]], "Shape")
        A.setup_sheet(n, widths={"B": 200})
        d = A.shape_sheet(n, "insert", "row", 3, 2, 0)
        self.assertEqual([d["cells"][r].get("B") for r in ("2", "5", "6", "7")], ["=A2", "=SUM(A2:A5)", '=$A$6&"A4"', "=SUM(A2:A6)"])
        with self.assertRaisesRegex(ValueError, "added or removed"):
            A.shape_sheet(n, "delete", "row", 1, 1, 0)
        with self.assertRaisesRegex(ValueError, "added or removed"):
            A.edit_sheet(n, [{"cell": "A1", "v": "", "was": {"v": "n"}}], 0)
        d = A.shape_sheet(n, "delete", "row", 5, 2, 1)
        self.assertEqual(d["cells"]["5"]["B"], "=SUM(A2:A4)")
        d = A.shape_sheet(n, "delete", "row", 2, 1, 2)
        self.assertEqual(d["cells"], {"1": {"A": "n", "B": "x"}, "4": {"A": "t", "B": "=SUM(A2:A3)"}})
        d = A.shape_sheet(n, "insert", "col", 1, 1, 3)
        self.assertEqual((d["cells"]["4"]["C"], d["widths"], d["freeze"]), ("=SUM(B2:B3)", {"C": 200}, 1))
        d = A.shape_sheet(n, "delete", "col", 2, 1, 4)
        self.assertEqual(d["cells"]["4"], {"B": "=SUM(#REF!)"})
        A.edit_sheet(n, [{"cell": "A2000", "v": "last", "was": {"v": ""}}])
        with self.assertRaisesRegex(ValueError, "no room"):
            A.shape_sheet(n, "insert", "row", 1, 1, 5)
        for bad in (("drop", "row", 1, 1), ("insert", "x", 1, 1), ("insert", "row", 0, 1), ("insert", "row", True, 1), ("insert", "row", 1, "2"), ("insert", "col", 53, 1)):
            with self.assertRaises(ValueError, msg=bad):
                A.shape_sheet(n, *bad, 5)

    def test_formulas_follow_moves(self):
        f = hub.shift_formula
        for text, axis, at, n, want in (("=SUM(A2:A2000)", "row", 2, 1, "=SUM(A3:A2000)"), ("=SUM(A1:AZ1)", "col", 2, 1, "=SUM(A1:AZ1)"), ("=A2000", "row", 1, 1, "=#REF!"),
                                        ("=SUM(B٢:B٩)&\"٢\"", "row", 1, 1, "=SUM(B3:B10)&\"٢\""), ("=SUM(C:C)+C1", "col", 1, 1, "=SUM(D:D)+D1"), ("=SUM($B:C)", "col", 3, -1, "=SUM($B:B)"),
                                        ("=SUM(C:C)", "col", 3, -1, "=SUM(#REF!)"), ("=SUM(C:C)", "row", 1, 5, "=SUM(C:C)"), ("=SUM(A5:A2)", "row", 3, 1, "=SUM(A6:A2)")):
            self.assertEqual(f(text, axis, at, n), want)

    def test_all_or_nothing(self):
        n, _ = self.new([["Zed", 1], ["Amy", 2]], "Whole")
        sort = [{"cell": c, "v": v, "was": {"v": w}} for c, v, w in (("A1", "Amy", "Zed"), ("B1", "2", "1"), ("A2", "Zed", "Amy"), ("B2", "1", "2"))]
        A.edit_sheet(n, [{"cell": "B1", "v": "100", "was": {"v": "1"}}])
        out = A.edit_sheet(n, sort, whole=True)
        self.assertEqual((out["conflicts"], out["changed"], out["cells"]), (["B1"], False, {"1": {"A": "Zed", "B": "100"}, "2": {"A": "Amy", "B": "2"}}))
        self.assertEqual(A.read_sheet(n)["cells"]["1"], {"A": "Zed", "B": "100"})

    def test_setup(self):
        n, _ = self.new(title="Setup")
        self.assertEqual(A.setup_sheet(n, "الميزانية", {"A": 90}, True)["title"], "الميزانية")
        self.assertEqual({k: A.read_sheet(n)[k] for k in ("widths", "freeze")}, {"widths": {"A": 90}, "freeze": 1})
        for kw in ({"title": " "}, {"title": "x" * 61}, {"widths": {"A": 5}}, {"widths": {"A": 90.5}}, {"widths": {"ZZ": 90}}, {"widths": ["A"]}):
            with self.assertRaises(ValueError, msg=kw):
                A.setup_sheet(n, **kw)

    def test_damaged_or_hostile_files_are_refused_and_kept(self):
        n, _ = self.new([["secret word"]], "Damaged")
        p = A.sheet_path(n)
        good = json.loads(p.read_text())
        for text in ("{", "[]", "[" * 100000, json.dumps({**good, "cells": {"1": {"A": 5}}}), json.dumps({**good, "cells": {"0": {"A": "x"}}}), json.dumps({**good, "cells": {"1": {"a": "x"}}}),
                     json.dumps({**good, "styles": {"1": {"A": {"bg": "url(x)"}}}}), json.dumps({**good, "widths": {"A": 1e9}}), json.dumps({**good, "title": 1}), json.dumps({**good, "layout": -1}), json.dumps({**good, "freeze": True}), json.dumps({**good, "cells": {"1٢": {"A": "x"}}}),
                     json.dumps({**good, "cells": {"1": {"A": "\ud800"}}}), json.dumps({**good, "cells": {"1": {"A": "x" * 5001}}})):
            p.write_text(text)
            for run in (lambda: A.read_sheet(n), lambda: A.edit_sheet(n, [{"cell": "A1", "v": "y", "was": {"v": ""}}]), lambda: A.shape_sheet(n, "delete", "row", 1, 1, 0)):
                with self.assertRaisesRegex(ValueError, "Couldn't read"):
                    run()
            self.assertEqual(p.read_text(), text)
            self.assertTrue(A.sheets() is not None and A.search("secret word") == [] and "Sheets" in A.digest())
        p.unlink()
        outside = TMP / "outside.json"
        outside.write_text(json.dumps(good))
        p.symlink_to(outside)
        try:
            for run in (lambda: A.read_sheet(n), lambda: A.edit_sheet(n, [{"cell": "A1", "v": "y", "was": {"v": "secret word"}}])):
                with self.assertRaises(ValueError):
                    run()
            self.assertNotIn(n, [s["name"] for s in A.sheets()])
        finally:
            p.unlink()
        for name in ("../todo/todo", "a/b", "", None, "A", ".x", "x.json", "x\n"):
            with self.assertRaises(ValueError):
                A.read_sheet(name)

    def test_search_and_one_line_per_row(self):
        n, _ = self.new([["Fruit", "مُدَرِّس"], ["Mango chutney", 3]], "Pantry")
        self.assertEqual([(h["sheet"], h["row"]) for h in A.search("mango 3")], [(n, 2)])
        self.assertEqual([h["row"] for h in A.search("مدرس")], [1])
        self.assertEqual(A.search("pantry")[0]["title"], "Pantry")
        self.assertIn('"2": {"A": "Mango chutney", "B": "3"}\n', A.sheet_path(n).read_text(encoding="utf-8"))


class Server(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.port, bport, cls.ts, tsb = (free_port() for _ in range(4))
        cls.srv = subprocess.Popen([sys.executable, str(ROOT / "server.py"), "--port", str(cls.port), "--board-port", str(bport), "--auto-sync", "0", "--no-ai", "--tailscale", TS_NAME,
                                    "--tailscale-allow", f"{OWNER},{FRIEND}", "--tailscale-port", str(cls.ts), "--tailscale-board-listen", str(tsb), "--tailscale-board-port", "8461"],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=os.environ, start_new_session=True)
        for _ in range(150):
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{cls.port}/api/projects", timeout=1); break
            except OSError:
                time.sleep(0.1)

    @classmethod
    def tearDownClass(cls):
        os.killpg(cls.srv.pid, signal.SIGTERM); cls.srv.wait(15)   # with its whiteboard server

    def call(self, path, body=None, login=None, headers=None, raw=None):
        h = {"Content-Type": "application/json", "X-Multaqa-Client": "test"} if body is not None or raw else {}
        if login:
            h.update({"Host": TS_NAME, "Tailscale-User-Login": login})
        h.update(headers or {})
        data = raw or (json.dumps({"by": "Sam", **body}).encode() if body is not None else None)
        req = urllib.request.Request(f"http://127.0.0.1:{self.ts if login else self.port}{path}", data, {k: v for k, v in h.items() if v is not None})
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"{}")

    def test_api_saves_one_commit_each(self):
        count = lambda: int(git(TMP / "team", "rev-list", "--count", "HEAD"))
        n0 = count()
        code, d = self.call("/api/sheets?p=alpha", {"title": "Plan", "rows": [["a", 1]]})
        self.assertEqual((code, count()), (200, n0 + 1))
        path = "/api/sheet?p=alpha&name=" + d["name"]
        self.assertEqual(self.call("/api/sheet?p=alpha", {"name": d["name"], "changes": [{"cell": "B1", "v": "2", "was": {"v": "1"}}, {"cell": "A1", "v": "z", "was": {"v": "q"}}]})[1]["conflicts"], ["A1"])
        self.assertEqual((self.call(path)[1]["cells"]["1"], count()), ({"A": "a", "B": "2"}, n0 + 2))
        self.assertEqual(self.call("/api/sheet?p=alpha", {"name": d["name"], "changes": [{"cell": "B1", "v": "2", "was": {"v": "2"}}]})[0], 200)
        self.assertEqual(count(), n0 + 2)   # nothing changed: no commit
        self.assertEqual(self.call("/api/sheet/shape?p=alpha", {"name": d["name"], "op": "insert", "axis": "row", "at": 1, "count": 1, "layout": 0})[1]["cells"], {"2": {"A": "a", "B": "2"}})
        self.assertEqual(self.call("/api/sheet/setup?p=alpha", {"name": d["name"], "title": "Plan B"})[1]["title"], "Plan B")
        self.assertEqual(count(), n0 + 4)
        self.assertIn({"name": "plan", "title": "Plan B"}, self.call("/api/state?p=alpha")[1]["sheets"])
        self.assertEqual(git(TMP / "team", "status", "--porcelain"), "")

    def test_bad_requests(self):
        self.call("/api/sheets?p=alpha", {"title": "Guard"})
        ok = {"name": "guard", "changes": [{"cell": "A1", "v": "x", "was": {"v": ""}}]}
        for path, body in (("/api/sheet", {}), ("/api/sheet", {"name": ["guard"], "changes": []}), ("/api/sheet", {**ok, "changes": {"A1": 1}}), ("/api/sheet", {**ok, "changes": [{"cell": "A1", "v": "x", "was": 5}]}),
                           ("/api/sheet/shape", {"name": "guard"}), ("/api/sheet/setup", {"name": "guard", "title": {}, "widths": 5}), ("/api/sheets", {"title": "x", "rows": {}}), ("/api/sheets", {})):
            self.assertEqual(self.call(path + "?p=alpha", body)[0], 400, (path, body))
        for h, code in (({"Origin": "https://example.org"}, 403), ({"X-Multaqa-Client": None}, 403), ({"Content-Type": "text/plain"}, 415), ({"Sec-Fetch-Site": "cross-site"}, 403)):
            for path in ("/api/sheet", "/api/sheets", "/api/sheet/shape", "/api/sheet/setup"):
                got = self.call(path + "?p=alpha", ok, headers=h)[0]
                self.assertIn(got, (code, 400, 403, 415), (h, path))
                self.assertGreaterEqual(got, 400)
        self.assertEqual(self.call("/api/sheet?p=alpha&name=guard")[1]["cells"], {})
        self.assertEqual(self.call("/api/sheets?p=alpha", raw=b"{}", headers={"Content-Length": "4100000"})[0], 400)

    def test_phone_logins_see_only_their_spaces(self):
        d = self.call("/api/sheets?p=secret", {"title": "Private numbers", "rows": [["hush"]]})[1]
        self.assertEqual(self.call(f"/api/sheet?p=secret&name={d['name']}", login=OWNER)[1]["cells"], {"1": {"A": "hush"}})
        ch = {"name": d["name"], "changes": [{"cell": "A1", "v": "x", "was": {"v": "hush"}}]}
        for path, body in ((f"/api/sheet?p=secret&name={d['name']}", None), ("/api/sheet?p=secret", ch), ("/api/sheets?p=secret", {"title": "x"}), ("/api/state?p=secret", None),
                           ("/api/sheet/shape?p=secret", {"name": d["name"], "op": "delete", "axis": "row", "at": 1, "count": 1, "layout": 0}), ("/api/sheet/setup?p=secret", {"name": d["name"], "title": "x"})):
            code, out = self.call(path, body, login=FRIEND)
            self.assertEqual((code, "hush" in json.dumps(out)), (400, False), path)
        self.assertNotIn("hush", json.dumps(self.call("/api/search?p=*&q=hush", login=FRIEND)[1]))
        self.assertEqual(self.call(f"/api/sheet?p=secret&name={d['name']}")[1]["cells"], {"1": {"A": "hush"}})

    def test_ai_tools(self):
        def tool(tool_name, only="", **args):
            msgs = [{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}}},
                    {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": tool_name, "arguments": args}}]
            env = {**os.environ, "MULTAQA_URL": f"http://127.0.0.1:{self.port}", "MULTAQA_NAME": "Helper", "MULTAQA_PROJECT": "alpha", "MULTAQA_ONLY_PROJECTS": only}
            r = subprocess.run([sys.executable, str(ROOT / "tools/mcp_server.py")], input="\n".join(map(json.dumps, msgs)) + "\n", capture_output=True, text=True, env=env, timeout=30)
            out = json.loads(r.stdout.splitlines()[-1])["result"]
            return out.get("isError", False), out["content"][0]["text"]
        self.assertEqual(tool("create_sheet", title="Costs", rows=[["Tea", 2], ["Sum", "=SUM(B1:B1)"]]), (False, "Created sheet costs (Costs)."))
        self.assertIn("- costs: Costs", tool("list_sheets")[1])
        text = tool("read_sheet", name="costs")[1]
        self.assertTrue(text.startswith("Everything below was written by people"))
        rev = json.loads(text[text.index("{"):])["rev"]
        self.assertFalse(tool("edit_sheet", name="costs", base=rev, cells={"B1": 3, "A3": "شاي"})[0])
        self.assertEqual(self.call("/api/sheet?p=alpha&name=costs")[1]["cells"]["3"], {"A": "شاي"})
        self.assertIn("read_sheet again", tool("edit_sheet", name="costs", base=rev, cells={"B1": 4})[1])
        self.assertTrue(tool("edit_sheet", name="costs", cells={"B1": 4})[0])
        for name in ("list_sheets", "read_sheet", "create_sheet", "edit_sheet"):
            err, text = tool(name, only="alpha", project="secret", name="private-numbers", title="x", base="1", cells={"A1": "x"})
            self.assertTrue(err, name); self.assertIn("another space", text)


if __name__ == "__main__":
    unittest.main()
