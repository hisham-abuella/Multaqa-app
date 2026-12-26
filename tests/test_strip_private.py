#!/usr/bin/env python3
"""tools/strip-private.py: removes the legacy block, refuses bad markers, and the stripped app.js still parses."""
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "tools" / "strip-private.py"


def run(path):
    return subprocess.run([sys.executable, str(SCRIPT), str(path)], capture_output=True, text=True)


class StripPrivate(unittest.TestCase):
    def setUp(self):
        self.d = Path(tempfile.mkdtemp(prefix="multaqa-strip-"))
        self.addCleanup(shutil.rmtree, self.d, True)

    def test_strips_and_still_loads(self):
        if "// legacy-migration:begin" not in (ROOT / "web" / "app.js").read_text(encoding="utf-8"):
            self.skipTest("already stripped (the public copy)")
        f = self.d / "app.js"
        shutil.copy(ROOT / "web" / "app.js", f)
        r = run(f)
        self.assertEqual(r.returncode, 0, r.stderr)
        out = f.read_text(encoding="utf-8")
        self.assertIn("const LEGACY = null;", out)
        self.assertNotIn("legacy-migration", out)
        self.assertEqual(out.count("LEGACY = "), 1)
        node = shutil.which("node")
        if node:
            c = subprocess.run([node, "--check", str(f)], capture_output=True, text=True)
            self.assertEqual(c.returncode, 0, c.stderr)

    def test_bad_markers_fail_and_change_nothing(self):
        good = "a\n// legacy-migration:begin\nconst LEGACY = {};\n// legacy-migration:end\nb\n"
        cases = {
            "none": "const x = 1;\n",
            "no end": "// legacy-migration:begin\nx\n",
            "twice": good + good,
            "reversed": "// legacy-migration:end\nx\n// legacy-migration:begin\n",
        }
        for name, text in cases.items():
            f = self.d / (name.replace(" ", "_") + ".js")
            f.write_text(text, encoding="utf-8")
            r = run(f)
            self.assertNotEqual(r.returncode, 0, name)
            self.assertEqual(f.read_text(encoding="utf-8"), text, name)

    def test_replacement(self):
        f = self.d / "ok.js"
        f.write_text("a\n// legacy-migration:begin\nconst LEGACY = {};\n// legacy-migration:end\nb\n", encoding="utf-8")
        self.assertEqual(run(f).returncode, 0)
        self.assertEqual(f.read_text(encoding="utf-8"), "a\nconst LEGACY = null;\nb\n")


if __name__ == "__main__":
    unittest.main()
