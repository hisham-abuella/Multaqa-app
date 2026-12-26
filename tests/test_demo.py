#!/usr/bin/env python3
"""tools/make-demo.py: builds the demo folder, with the made-up Git identity and UTF-8 files (the Book Club board holds an emoji)."""
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import unittest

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


if __name__ == "__main__":
    unittest.main()
