"""A small cross-platform file lock: fcntl.flock on macOS and Linux, msvcrt.locking on Windows.

    with locked(path, timeout=60):        # raises LockTimeout (a TimeoutError) when someone else holds it too long
        ...

Both Multaqa servers (the app and the whiteboard) lock the same file in a data repo, so a board save never
lands in the middle of a commit or a Sync. The lock is advisory and released when the file closes (or the
process ends), so a crash never leaves it stuck. Standard library only.
"""
import contextlib
import errno
import os
import pathlib
import time

try:
    import fcntl
except ImportError:   # Windows
    fcntl = None
try:
    import msvcrt
except ImportError:   # macOS, Linux
    msvcrt = None

class LockTimeout(TimeoutError):
    pass


CONTENTION = (errno.EACCES, errno.EDEADLK, 36)   # (36 is EDEADLK on Windows, whatever this platform calls it) what msvcrt.locking raises when another handle holds the byte
_FORCE_WINDOWS = False   # tests: use the msvcrt branch with a fake msvcrt


def lock_path(data):
    """The lock file of the data repo at data: inside .git when that is a folder, else (a worktree, where .git is a
    file, or no Git yet) in the data folder itself. Both servers use this one function."""
    data = pathlib.Path(data)
    git_dir = data / ".git"
    return (git_dir if git_dir.is_dir() else data) / "multaqa-write.lock"


def _windows():
    return _FORCE_WINDOWS or fcntl is None


def try_lock(f):
    """Take the lock on the open file f without waiting. True if taken, False if someone else holds it."""
    if _windows():
        f.seek(0)
        try:
            msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)   # one byte at offset 0 stands for the whole file
        except OSError as e:
            if e.errno in CONTENTION:
                return False
            raise   # a real file or handle failure is not "someone else holds it"
        return True
    try:
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except (BlockingIOError, PermissionError):
        return False
    return True


def unlock(f):
    if _windows():
        f.seek(0)
        try:
            msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)
        except OSError:
            pass
    else:
        fcntl.flock(f, fcntl.LOCK_UN)


@contextlib.contextmanager
def locked(path, timeout=60, poll=0.05):
    """Hold an exclusive lock on the file at path (created if missing) for the with block."""
    with open(path, "a+b", opener=lambda p, flags: os.open(p, flags, 0o600)) as f:   # a+: created, never truncated; binary so byte 0 is exact
        end = time.monotonic() + timeout
        while not try_lock(f):
            if time.monotonic() > end:
                raise LockTimeout(f"lock {os.fspath(path)} is held by another process")
            time.sleep(poll)
        try:
            yield
        finally:
            unlock(f)
