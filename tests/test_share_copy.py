#!/usr/bin/env python3
"""The view-only copy of one project (tools/share-copy.py). python3 tests/test_share_copy.py

Only what is listed is copied, and the build stops when a protected name, key or personal detail is in it.
"""
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent


class ShareCopy(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="multaqa-share-test-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.p = self.tmp / "data" / "projects" / "garden"
        for d in ("docs", "sheets", "channels/general", "todo", "calendar"):
            (self.p / d).mkdir(parents=True)
        (self.tmp / "data" / "boards").mkdir()
        self.put("project.json", {"name": "Garden", "description": "Beds"})
        self.put("todo/todo.json", [{"id": "t1", "text": "TASKWORD", "done": False, "comments": []}])
        (self.p / "channels/general/README.md").write_text("# #general\n\nCHANNELWORD\n", encoding="utf-8")
        (self.p / "CLAUDE.md").write_text("GUIDEWORD", encoding="utf-8")
        self.doc("README.md", "# Start\n\nSee [people](#/garden/sheet/people) and [plan](#/garden/doc/plan.md).\n\n## Who\n\nLina Karam\n\n### More\n\nstill hers\n\n## Next\n\nDig.\n")
        self.doc("plan.md", "# Plan\n\nPlant.\n")
        self.doc("secret.md", "# Other\n\nSECRETWORD\n")
        self.put("sheets/people.json", {"title": "People", "layout": 0, "cells": {"1": {"A": "Name"}, "2": {"A": "Lina Karam"}}})
        self.put("sheets/costs.json", {"title": "Costs", "layout": 0, "cells": {"1": {"A": "Item"}, "2": {"A": "Tea"}}})
        (self.tmp / "data/boards/garden.json").write_text(json.dumps({"version": 1, "elements": [
            {"id": "a", "type": "sticky", "text": "Lina", "x": 1, "y": 1, "by": "BYWORD"}, {"id": "b", "type": "sticky", "text": "Beds", "x": 9, "y": 1, "by": "BYWORD"},
            {"id": "c", "type": "arrow", "from": "a", "to": "b"},
            {"id": "d", "type": "pen", "x": 5000, "y": -4000, "points": [0, 0, 1, 0]}]}), encoding="utf-8")
        self.cfg = {"project": "garden", "docs": ["README.md", "plan.md"], "sheets": ["costs"], "boards": ["garden"],
                    "drop_sections": {"README.md": ["Who"]}, "drop_board_text": ["Lina"], "never_from": [["people", "A"]]}
        self.site = self.tmp / "garden-site"

    def put(self, name, value):
        (self.p / name).write_text(json.dumps(value), encoding="utf-8")

    def doc(self, name, text):
        (self.p / "docs" / name).write_text(text, encoding="utf-8")

    def build(self):
        f = self.tmp / "garden.json"
        f.write_text(json.dumps(self.cfg), encoding="utf-8")
        env = {k: v for k, v in os.environ.items() if not k.startswith(("MULTAQA_", "GIT_"))}
        env.update(MULTAQA_DATA=str(self.tmp / "data"), MULTAQA_SPACES=os.devnull)
        return subprocess.run([sys.executable, str(ROOT / "tools" / "share-copy.py"), str(f)], capture_output=True, text=True, env=env, timeout=60)

    def test_only_listed_things(self):
        r = self.build()
        self.assertEqual(r.returncode, 0, r.stderr)
        everything = "".join(f.read_text(encoding="utf-8") for f in [self.site / "data.json", *(self.site / "boards").iterdir()])
        for word in ("TASKWORD", "CHANNELWORD", "GUIDEWORD", "SECRETWORD", "BYWORD", "Lina", "still hers"):
            self.assertNotIn(word, everything)
        d = json.loads((self.site / "data.json").read_text(encoding="utf-8"))["p"]["garden"]
        self.assertEqual(d["docs"]["README.md"]["text"], "# Start\n\nSee people and [plan](#/garden/doc/plan.md).\n\n## Next\n\nDig.\n")
        self.assertEqual(list(d["sheets"]), ["costs"])
        self.assertEqual([e["id"] for e in json.loads((self.site / "boards/garden.json").read_text(encoding="utf-8"))["elements"]], ["b"])
        self.assertIn('content="view-only copy"', (self.site / "index.html").read_text(encoding="utf-8"))

    def test_stops_on_private_data(self):
        home = str(pathlib.Path.home())
        for bad in ("Ask Lina Karam", "https://example.org/people/lina-karam/", "https://example.org/lina%20karam", "sk-" + "a1b2c3d4e5f6", "ghp_" + "a1b2c3d4e5f6a1b2",
                    "sam@" + "garden.test", home + "/notes", "password: hunter2hunter2", "call +20 100 123 4567", "/Users/" + "someone/x"):
            with self.subTest(bad=bad):
                self.doc("plan.md", "# Plan\n\n" + bad + "\n")
                r = self.build()
                self.assertNotEqual(r.returncode, 0, bad)
                self.assertIn("nothing written", r.stderr)
                self.assertFalse(self.site.exists())

    def test_mistakes_stop_the_build(self):
        for change in ({"docs": ["nope.md"]}, {"replace": [["Ask the blue gardener", "x"]]}, {"drop_sections": {"README.md": ["Nope"]}}, {"extra": 1}, {"never_from": [["people", "Z"]]}):
            with self.subTest(change=change):
                keep = dict(self.cfg)
                self.cfg.update(change)
                self.assertNotEqual(self.build().returncode, 0)
                self.cfg = keep
        self.site.mkdir()
        (self.site / "index.html").write_text("mine", encoding="utf-8")
        self.assertNotEqual(self.build().returncode, 0)
        self.assertEqual((self.site / "index.html").read_text(encoding="utf-8"), "mine")

    def test_upload(self):
        """The online text is sent as one value, only from a built copy, and the token is never printed."""
        import http.server
        import threading
        self.assertEqual(self.build().returncode, 0)
        got, answer = [], [200]

        class Fake(http.server.BaseHTTPRequestHandler):
            def do_PUT(self):
                got.append((self.path, self.headers["Authorization"], self.rfile.read(int(self.headers["Content-Length"]))))
                self.send_response(answer[0])
                self.send_header("Location", "/elsewhere")
                self.end_headers()
                self.wfile.write(b'{"success": true}')
            do_GET = do_PUT

            def log_message(self, *a):
                pass
        srv = http.server.HTTPServer(("127.0.0.1", 0), Fake)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        tool = self.tmp / "tools"
        tool.mkdir()
        for f in (ROOT / "tools").glob("*.py"):
            shutil.copy(f, tool)
        t = (tool / "share-upload.py").read_text(encoding="utf-8")
        (tool / "share-upload.py").write_text(t.replace("https://api.cloudflare.com", f"http://127.0.0.1:{srv.server_port}"), encoding="utf-8")
        env = {**os.environ, "CLOUDFLARE_API_TOKEN": "TOKENWORD", "CLOUDFLARE_ACCOUNT_ID": "a" * 32, "COPY_NAMESPACE_ID": "b" * 32}
        run = lambda **kw: subprocess.run([sys.executable, str(tool / "share-upload.py"), str(self.site)], capture_output=True, text=True, env={**env, **kw}, timeout=60)
        r = run()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(got[0][0].endswith("/namespaces/" + "b" * 32 + "/values/copy"))
        self.assertEqual(sorted(json.loads(got[0][2])), ["boards/garden.json", "data.json"])
        for code in (302, 403, 500):
            answer[0], before = code, len(got)
            r = run()
            self.assertNotEqual(r.returncode, 0)
            self.assertEqual(len(got), before + 1, "a redirect isn't followed")
            self.assertNotIn("TOKENWORD", r.stdout + r.stderr)
        before = len(got)
        self.assertNotEqual(run(COPY_NAMESPACE_ID="../x").returncode, 0)
        (self.site / "index.html").write_text("other", encoding="utf-8")
        self.assertNotEqual(run().returncode, 0)
        self.assertEqual(len(got), before)

    def test_automatic_updates_keep_the_checks(self):
        self.cfg["replace"] = [["Ask the blue gardener", "x"]]
        self.assertNotEqual(self.build().returncode, 0)
        self.cfg.update(missing_ok=True, keep_sections={"README.md": ["Start", "Next"]})
        r = self.build()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.doc("plan.md", "# Plan\n\nAsk Lina Karam.\n")
        self.assertNotEqual(self.build().returncode, 0)

    def test_names_written_differently(self):
        self.cfg["never"] = ["José García", "أحمد فاطمة", "Omar K. Nabil"]
        for bad in ("Lina\nKaram", "Lina\tKaram", "Karam, Lina", "**Lina** Karam", "Lin\u0430 K\u0430ram", "Jose Garcia", "احمد فاطمه", "L\u200bina Karam", "[Lina](https://example.org/x) Karam", "Li[na](https://example.org/x)Karam", "Omar Nabil"):
            self.doc("plan.md", f"# Plan\n\nAsk {bad}.\n")
            self.assertIn("Protected names", self.build().stderr, bad)
        self.doc("plan.md", "# Plan\n")
        self.put("sheets/costs.json", {"title": "Costs", "layout": 0, "cells": {"1": {"A": "Item"}, "2": {"A": "Lina", "B": "Karam"}}})
        self.assertIn("Protected names", self.build().stderr)

    def test_changes_nobody_looked_at(self):
        start = (self.p / "docs/README.md").read_text(encoding="utf-8")
        self.cfg.update(missing_ok=True, replace=[["Dig with the blue spade", "Dig"]])
        self.assertIn("keep_sections", self.build().stderr)
        self.cfg["keep_sections"] = {"README.md": ["Start", "Next"]}
        self.assertEqual(self.build().returncode, 0, self.build().stderr)
        for old, new in (("## Next", "## Phone list\n\nhers\n\n## Next"), ("Dig.", "Dig.\n\nPhone list\n---\n"), ("Dig.", "Dig with  the\nBlue spade."), ("Dig.", "```\n## Who\n"), ("Dig.", "Dig.\n\n## Start\n\nhers"), ("Dig.", "- a\n   ```\n## New\n   ```\n")):
            self.doc("README.md", start.replace(old, new))
            self.assertNotEqual(self.build().returncode, 0, new)
        self.doc("README.md", start)
        b = self.tmp / "data/boards/garden.json"
        b.write_text(b.read_text(encoding="utf-8").replace('"Lina"', '"Lina (lead)"'), encoding="utf-8")
        self.assertIn("Protected names", self.build().stderr)

    def test_short_words_are_refused_in_automatic_updates(self):
        self.cfg.update(missing_ok=True, keep_sections={"README.md": ["Start", "Next"]})
        for change in ({"drop_board_text": ["Lina", "Bo"]}, {"replace": [["Bo", "x"]]}):
            keep, self.cfg = self.cfg, {**self.cfg, **change}
            r = self.build()
            self.assertNotEqual(r.returncode, 0)
            self.assertRegex(r.stderr, "too short|not on the whiteboards: Bo")
            self.cfg = keep

    def test_shared_links_and_numbers(self):
        for bad in ("https://docs.google.com/document/d/abc/edit", "https://us02web.zoom.us/j/123?x=1", "0100 123 4567", "01001234567", "٠١٠٠١٢٣٤٥٦٧", "http://192.168.1.5:80/x", "https://forms.gle/abc", "(+20) 1001234567", "pwd=ab12", "token = `abcd1234efgh`"):
            self.doc("plan.md", f"# Plan\n\n{bad}\n")
            self.assertIn("private data", self.build().stderr, bad)
        self.cfg["links_ok"] = ["https://docs.google.com/document/d/abc/edit"]
        self.doc("plan.md", "# Plan\n\n[x](https://docs.google.com/document/d/abc/edit) and https://t.co/x and $10.8 billion in 2026\n")
        self.assertEqual(self.build().returncode, 0, self.build().stderr)


if __name__ == "__main__":
    unittest.main()
