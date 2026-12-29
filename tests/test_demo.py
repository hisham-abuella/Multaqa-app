#!/usr/bin/env python3
"""tools/make-demo.py: builds the demo folder, with the made-up Git identity and UTF-8 files (the Book Club board holds an emoji)."""
import json
import os
import pathlib
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent


class Demo(unittest.TestCase):
    def test_demo_is_made_with_the_demo_identity_and_utf8(self):
        tmp = pathlib.Path(tempfile.mkdtemp(prefix="multaqa-demo-test-"))
        self.addCleanup(shutil.rmtree, tmp, True)
        (tmp / "home").mkdir()
        env = {k: v for k, v in os.environ.items() if not k.startswith(("MULTAQA_", "GIT_"))}
        env.update(HOME=str(tmp / "home"), GIT_CONFIG_NOSYSTEM="1", PYTHONUTF8="0", PYTHONIOENCODING="cp1252")
        dest = tmp / "demo"
        r = subprocess.run([sys.executable, str(ROOT / "tools" / "make-demo.py"), str(dest)], capture_output=True, env=env, timeout=120)
        self.assertEqual(r.returncode, 0, r.stderr.decode("utf-8", "replace"))
        who = subprocess.run(["git", "-C", str(dest), "log", "--format=%an <%ae>"], capture_output=True, text=True).stdout.strip()
        self.assertEqual(who, "Multaqa demo <demo@example.invalid>")
        board = json.loads((dest / "boards" / "books.json").read_text(encoding="utf-8"))
        self.assertIn("\U0001F44D", json.dumps(board, ensure_ascii=False))
        self.assertIn("--no-ai", r.stdout.decode("utf-8", "replace"))

        # the README's next step: the server must accept the folder and show both projects
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        env.update(MULTAQA_DATA=str(dest), MULTAQA_SPACES=os.devnull)
        log = tmp / "server.log"
        with log.open("wb") as out:
            srv = subprocess.Popen([sys.executable, str(ROOT / "server.py"), "--port", str(port), "--no-board", "--auto-sync", "0", "--no-ai"],
                                   stdout=out, stderr=out, env=env)
        try:
            for _ in range(100):
                try:
                    with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/projects", timeout=5) as res:
                        projects = json.load(res)
                    break
                except OSError:
                    self.assertIsNone(srv.poll(), log.read_text(encoding="utf-8", errors="replace"))
                    time.sleep(0.1)
            else:
                self.fail("the server did not answer")
        finally:
            srv.terminate()
            srv.wait(10)
        self.assertEqual({p["slug"] for p in projects}, {"garden", "books"})


if __name__ == "__main__":
    unittest.main()
