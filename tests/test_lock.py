#!/usr/bin/env python3
"""The cross-platform file lock (tools/multaqa_lock.py). python3 tests/test_lock.py

The real lock runs here (fcntl on macOS and Linux); the Windows branch runs against a fake msvcrt that behaves
like the real one for one byte at offset 0 (a second lock attempt fails with OSError while it is held).
"""
import os
import pathlib
import subprocess
import sys
import tempfile
import threading
import time
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
import multaqa_lock as L  # noqa: E402


class FakeMsvcrt:
    """Just enough of msvcrt.locking: LK_NBLCK fails while another handle holds the byte."""
    LK_NBLCK, LK_UNLCK = 2, 0
    held = set()
    calls = []

    @classmethod
    def locking(cls, fd, mode, nbytes):
        key = os.fstat(fd).st_ino
        cls.calls.append((mode, nbytes))
        if mode == cls.LK_NBLCK:
            if key in cls.held:
                raise OSError(36, "Resource deadlock avoided")
            cls.held.add(key)
        else:
            cls.held.discard(key)


class LockTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.path = pathlib.Path(self.dir.name) / "write.lock"

    def tearDown(self):
        self.dir.cleanup()

    def test_second_holder_waits_then_times_out(self):
        with L.locked(self.path, timeout=1):
            t0 = time.time()
            with self.assertRaises(L.LockTimeout):
                with L.locked(self.path, timeout=0.3):
                    pass
            self.assertGreaterEqual(time.time() - t0, 0.25)
        with L.locked(self.path, timeout=1):   # free again after release
            pass

    def test_waiter_gets_the_lock_when_it_is_released(self):
        got = []
        def other():
            with L.locked(self.path, timeout=5):
                got.append(time.time())
        with L.locked(self.path, timeout=1):
            t = threading.Thread(target=other); t.start()
            time.sleep(0.3)
            self.assertEqual(got, [])
        t.join(5)
        self.assertEqual(len(got), 1)

    def test_another_process_is_kept_out(self):
        code = ("import sys; sys.path.insert(0, %r); import multaqa_lock as L\n"
                "try:\n    with L.locked(%r, timeout=0.3): print('GOT')\n"
                "except L.LockTimeout: print('BUSY')" % (str(ROOT / "tools"), str(self.path)))
        with L.locked(self.path, timeout=1):
            out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True).stdout.strip()
        self.assertEqual(out, "BUSY")
        self.assertEqual(subprocess.run([sys.executable, "-c", code], capture_output=True, text=True).stdout.strip(), "GOT")

    def test_lock_file_is_kept_and_not_truncated(self):
        self.path.write_text("keep")
        with L.locked(self.path):
            pass
        self.assertEqual(self.path.read_text(), "keep")

    def test_windows_branch_with_a_fake_msvcrt(self):
        FakeMsvcrt.held.clear(); FakeMsvcrt.calls.clear()
        old = (L._FORCE_WINDOWS, L.msvcrt)
        L._FORCE_WINDOWS, L.msvcrt = True, FakeMsvcrt
        try:
            with L.locked(self.path, timeout=1):
                self.assertEqual(len(FakeMsvcrt.held), 1)
                with self.assertRaises(L.LockTimeout):   # same blocking-with-timeout behaviour
                    with L.locked(self.path, timeout=0.2, poll=0.02):
                        pass
            self.assertEqual(FakeMsvcrt.held, set())   # released
            with L.locked(self.path, timeout=1):
                pass
        finally:
            L._FORCE_WINDOWS, L.msvcrt = old
        modes = {m for m, _ in FakeMsvcrt.calls}
        self.assertEqual(modes, {FakeMsvcrt.LK_NBLCK, FakeMsvcrt.LK_UNLCK})
        self.assertEqual({n for _, n in FakeMsvcrt.calls}, {1})

    def test_windows_other_errors_are_not_contention(self):
        class Broken:
            LK_NBLCK, LK_UNLCK = 2, 0
            @staticmethod
            def locking(fd, mode, n):
                raise OSError(5, "Input/output error")
        old = (L._FORCE_WINDOWS, L.msvcrt)
        L._FORCE_WINDOWS, L.msvcrt = True, Broken
        try:
            with self.assertRaises(OSError) as cm:
                with L.locked(self.path, timeout=0.2, poll=0.02):
                    pass
            self.assertNotIsInstance(cm.exception, L.LockTimeout)
        finally:
            L._FORCE_WINDOWS, L.msvcrt = old

    def test_lock_path_for_a_clone_a_worktree_and_no_git(self):
        d = pathlib.Path(self.dir.name)
        (d / "clone" / ".git").mkdir(parents=True)
        self.assertEqual(L.lock_path(d / "clone"), d / "clone" / ".git" / "multaqa-write.lock")
        (d / "wt").mkdir()
        (d / "wt" / ".git").write_text("gitdir: /elsewhere\n")   # a linked worktree: .git is a file
        self.assertEqual(L.lock_path(d / "wt"), d / "wt" / "multaqa-write.lock")
        (d / "plain").mkdir()
        self.assertEqual(L.lock_path(d / "plain"), d / "plain" / "multaqa-write.lock")

    def test_both_servers_lock_the_same_file_in_a_worktree(self):
        sys.path.insert(0, str(ROOT / "whiteboard"))
        import server as wb   # the whiteboard server
        sys.path.remove(str(ROOT / "whiteboard"))
        import hub
        d = pathlib.Path(self.dir.name) / "wt"
        (d / "boards").mkdir(parents=True)
        (d / ".git").write_text("gitdir: /elsewhere\n")
        seen = []
        real = L.locked
        L.locked = lambda path, timeout=60, poll=0.05: seen.append(pathlib.Path(path)) or real(path, timeout, poll)
        try:
            with wb.data_lock(str(d / "boards" / "x.json")):
                pass
            with hub.data_lock(data=d):
                pass
        finally:
            L.locked = real
        self.assertEqual(seen, [d / "multaqa-write.lock"] * 2)

    def test_without_fcntl_the_windows_branch_is_chosen(self):
        old = L.fcntl
        L.fcntl = None
        try:
            self.assertTrue(L._windows())
        finally:
            L.fcntl = old


if __name__ == "__main__":
    unittest.main(verbosity=1)
