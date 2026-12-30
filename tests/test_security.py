"""Offline regression tests for pushed ranges and the optional hook."""
import contextlib
import io
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
gate = runpy.run_path(str(ROOT / "tools/check-security.py"))
install = runpy.run_path(str(ROOT / "tools/install-hooks.py"))["install"]


class SecurityTests(unittest.TestCase):
    def test_range_catches_intermediate_additions_without_echoing_secrets(self):
        secret = "sk-ant-" + "a" * 40
        diff = "diff --git a/file b/file\n+++ b/file\n+" + secret + "\ndiff --git a/file b/file\n-" + secret
        calls = []

        def git(cmd, *args):
            calls.append((cmd, args))
            return {"ls-files": "", "log": diff, "rev-parse": args[-1].split("^")[0]}[cmd]

        main = gate["main"]
        with patch.dict(main.__globals__, git=git, REQUIRED=set(), probe=lambda: []), \
                patch.object(sys, "argv", ["check", "--diff-range", "old..new"]), \
                contextlib.redirect_stdout(io.StringIO()) as output:
            self.assertEqual(main(), 1)
        self.assertIn("FAIL file: secret pattern in push", output.getvalue())
        self.assertNotIn(secret, output.getvalue())
        self.assertEqual(calls[-1][0], "log")
        self.assertIn("old..new", calls[-1][1])
        self.assertFalse(list(gate["additions"]("-" + secret)))

    def test_private_files_and_public_traces(self):
        for name in ("local/a", "data/file", ".env.old", "keys/a.pem", "a.key", "chat.jsonl", "projects/a", "site/x"):
            self.assertIn("tracked private file", set(gate["rules"](name, "")), name)
        for text in ("person@" + "private.test", "/Users/" + "someone", "host.private." + "ts.net"):
            self.assertIn("private address or user path", set(gate["rules"]("website/data.json", text)))
        for prefix in ("ghp_", "github_pat_", "sk-ant-", "tskey-", "AKIA", "Bearer ", "xoxb-"):
            self.assertIn("secret pattern", set(gate["rules"]("notes", prefix + "A" * 40)))

    def test_install_uses_git_path_and_preserves_an_existing_hook(self):
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "common/hooks/pre-push"
            with patch.object(subprocess, "check_output", return_value=str(dest).encode()) as git, \
                    contextlib.redirect_stdout(io.StringIO()):
                install()
                git.assert_called_once_with(["git", "rev-parse", "--git-path", "hooks/pre-push"], cwd=ROOT)
                install()
                self.assertEqual(dest.read_bytes(), (ROOT / "tools/hooks/pre-push").read_bytes())
                dest.write_bytes(b"existing hook")
                with self.assertRaises(SystemExit):
                    install()
                self.assertEqual(dest.read_bytes(), b"existing hook")

    @unittest.skipUnless(shutil.which("sh"), "needs the Git shell")
    def test_hook_passes_each_range_and_skips_deleted_refs(self):
        with tempfile.TemporaryDirectory() as tmp:
            tools = Path(tmp) / "tools"
            tools.mkdir()
            (tools / "check-security.py").write_text("import sys\nprint(*sys.argv[1:])\nsys.exit(1)")
            zero = "0" * 40
            result = subprocess.run(["sh", str(ROOT / "tools/hooks/pre-push")], cwd=tmp, text=True,
                                    input=f"a 111 b 222\nc 333 d {zero}\ne {zero} f 444\n", capture_output=True)
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertEqual(result.stdout.strip(), f"--diff-range 222..111 --diff-range {zero}..333")


if __name__ == "__main__":
    unittest.main()
