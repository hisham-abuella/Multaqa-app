"""The spaces file fails closed: bad phone values, and a file broken while Multaqa runs."""
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import textwrap
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent


def run(code, spaces_file):
    env = {k: v for k, v in os.environ.items() if not k.startswith("MULTAQA_")}
    env["MULTAQA_SPACES"] = str(spaces_file)
    r = subprocess.run([sys.executable, "-c", f"import sys; sys.path.insert(0, {str(ROOT / 'tools')!r})\n" + textwrap.dedent(code)],
                       capture_output=True, text=True, env=env, timeout=60)
    return r


class SpacesFile(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="multaqa-sf-"))
        self.repo = self.tmp / "data"
        (self.repo / "projects").mkdir(parents=True)
        subprocess.run(["git", "init", "-q", str(self.repo)], check=True)
        self.file = self.tmp / "spaces.json"

    def tearDown(self):
        import shutil
        shutil.rmtree(self.tmp, ignore_errors=True)

    def write(self, data):
        self.file.write_text(json.dumps(data))

    def test_phone_not_a_list_is_a_problem(self):
        for bad in ["owner@example.com", {"a": 1}, [1, 2], True]:
            self.write([{"id": "main", "path": str(self.repo), "phone": bad}])
            r = run("import hub; print(repr(hub.spaces_file_problem()))", self.file)
            self.assertIn("phone must be a list", r.stdout, (bad, r.stdout, r.stderr))

    def test_space_with_odd_phone_denies(self):
        r = run("import hub; print(hub.Space('x', '.', phone='user@example.invalid').phone, hub.Space('x', '.', phone=[3, ' USER@Example.invalid ']).phone,"
                " hub.Space('x', '.').phone)", self.file)
        self.assertEqual(r.stdout.split(), ["[]", "['user@example.invalid']", "None"], r.stderr)

    def test_broken_at_start_raises_not_default(self):
        self.write([{"id": "main", "path": str(self.repo), "phone": "x"}])
        r = run("import hub\ntry:\n    hub.spaces(); print('loaded')\nexcept hub.SpacesFileError: print('refused')", self.file)
        self.assertEqual(r.stdout.strip(), "refused", r.stderr)

    def _runtime(self, change):
        self.write([{"id": "main", "path": str(self.repo), "phone": ["owner@example.com"]}])
        code = f"""
            import hub, json, os, pathlib, time
            print([(s.id, s.phone) for s in hub.spaces()])
            f = pathlib.Path({str(self.file)!r})
            {change}
            print([(s.id, s.phone) for s in hub.spaces()])
            try:
                hub._register_space("two", {str(self.tmp)!r}, "Two"); print("added")
            except ValueError as e: print("refused")
        """
        r = run(code, self.file)
        return r.stdout.strip().splitlines(), r.stderr

    def test_broken_while_running_shuts_phones_out(self):
        lines, err = self._runtime("f.write_text(json.dumps([{'id': 'main', 'path': '.', 'phone': 'everyone'}])); "
                                   "os.utime(f, ns=(time.time_ns() + 10**9,) * 2)")
        self.assertEqual(lines, ["[('main', ['owner@example.com'])]", "[('main', [])]", "refused"], err)
        self.assertIn("phones shut out", err)

    def test_removed_while_running_shuts_phones_out(self):
        lines, err = self._runtime("f.unlink()")
        self.assertEqual(lines, ["[('main', ['owner@example.com'])]", "[('main', [])]", "refused"], err)

    def test_unexpected_read_error_while_running_shuts_phones_out(self):
        lines, err = self._runtime("hub._read_spaces = lambda: (_ for _ in ()).throw(OSError('disk gone')); "
                                   "os.utime(f, ns=(time.time_ns() + 10**9,) * 2)")
        self.assertEqual(lines[:2], ["[('main', ['owner@example.com'])]", "[('main', [])]"], err)
        self.assertIn("phones shut out", err)

    def test_phone_rules_that_cannot_be_read_shut_the_whiteboards_to_phones(self):
        self.write([{"id": "main", "path": str(self.repo), "phone": ["owner@example.com"]}])
        code = f"""
            import sys, types
            sys.path.insert(0, {str(ROOT)!r})
            import server, hub
            started = []
            class P:
                def terminate(self): pass
                def wait(self, t=None): pass
                def kill(self): pass
            server.subprocess.Popen = lambda cmd: started.append([c for c in cmd if '|' in c]) or P()
            srv = types.SimpleNamespace(no_board=False, ts_name='h.example.ts.net', ts_owner='owner@example.com',
                ts_allow={{'owner@example.com'}}, board_port=1, frame_from='x', ts_board_port=2, ts_board_listen=3, board_procs=[])
            server.start_boards(srv, 'main')
            server.refresh_boards_rules(srv)
            good = server.phone_rules
            server.phone_rules = lambda s: (_ for _ in ()).throw(RuntimeError('boom'))
            server.refresh_boards_rules(srv)
            server.phone_rules = good
            server.refresh_boards_rules(srv)
            print(started)
        """
        r = run(code, self.file)
        started = eval(r.stdout.strip().splitlines()[-1], {}) if r.stdout.strip() else None
        self.assertIsNotNone(started, r.stderr)
        self.assertEqual(len(started), 3, started)
        self.assertTrue(started[0][0].endswith("|owner@example.com"), started[0])
        self.assertTrue(started[1][0].endswith("|"), started[1])   # no phone allowed while the rules are unknown
        self.assertTrue(started[2][0].endswith("|owner@example.com"), started[2])   # the next good read restores them

    def test_unreadable_phone_rules_on_the_very_first_check_still_shut_phones_out(self):
        self.write([{"id": "main", "path": str(self.repo), "phone": ["owner@example.com"]}])
        code = f"""
            import sys, types
            sys.path.insert(0, {str(ROOT)!r})
            import server
            started = []
            class P:
                def terminate(self): pass
                def wait(self, t=None): pass
                def kill(self): pass
            server.subprocess.Popen = lambda cmd: started.append([c for c in cmd if '|' in c]) or P()
            srv = types.SimpleNamespace(no_board=False, ts_name='h.example.ts.net', ts_owner='owner@example.com',
                ts_allow={{'owner@example.com'}}, board_port=1, frame_from='x', ts_board_port=2, ts_board_listen=3, board_procs=[])
            server.start_boards(srv, 'main')
            server.phone_rules = lambda s: (_ for _ in ()).throw(RuntimeError('boom'))
            server.refresh_boards_rules(srv)
            print(started)
        """
        r = run(code, self.file)
        started = eval(r.stdout.strip().splitlines()[-1], {}) if r.stdout.strip() else None
        self.assertIsNotNone(started, r.stderr)
        self.assertEqual(len(started), 2, started)   # started with the real rules, then restarted closed
        self.assertTrue(started[1][0].endswith("|"), started[1])

    def test_named_file_missing_refuses(self):
        r = run("import hub\ntry:\n    hub.spaces(); print('loaded')\nexcept hub.SpacesFileError: print('refused')",
                self.tmp / "nope.json")
        self.assertEqual(r.stdout.strip(), "refused", r.stderr)

    def test_phone_summary_does_not_publish_other_logins(self):
        self.write([{"id": "main", "path": str(self.repo), "phone": ["one@example.com", "two@example.com"]}])
        r = run(f"""
            import sys, types
            sys.path.insert(0, {str(ROOT)!r})
            import server, hub
            handler = object.__new__(server.Handler)
            handler.server = types.SimpleNamespace(via_ts=True, ts_owner="one@example.com")
            handler.headers = {{"Tailscale-User-Login": "two@example.com"}}
            sp = hub.get_space("main")
            print(handler.visible(sp), handler.space_info(sp)["phone_access"])
            handler.server.via_ts = False
            print(handler.space_info(sp)["phone_access"])
        """, self.file)
        self.assertEqual(r.returncode, 0, r.stderr)
        phone, desktop = r.stdout.splitlines()
        self.assertEqual(phone, "True Selected phone users")
        self.assertIn("one@example.com", desktop)
        self.assertIn("two@example.com", desktop)

    def test_register_keeps_entries_with_missing_folders(self):
        gone = self.tmp / "gone"
        self.write([{"id": "main", "path": str(self.repo)}, {"id": "old", "path": str(gone), "phone": ["a@example.com"]}])
        r = run(f"import hub; hub._register_space('two', {str(self.tmp)!r}, 'Two')", self.file)
        ids = [(e["id"], e.get("phone")) for e in json.loads(self.file.read_text())]
        self.assertEqual(ids, [("main", None), ("old", ["a@example.com"]), ("two", [])], r.stderr)

if __name__ == "__main__":
    unittest.main(verbosity=1)
