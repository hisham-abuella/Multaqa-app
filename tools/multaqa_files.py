"""Durable writes and serialized byte limits shared by the hub, whiteboards and Sync."""
import os
import pathlib
import tempfile

MAX_SYNC_FILE, MAX_SYNC_BOARD, MAX_SYNC_TEXT = 25_000_000, 10_000_000, 3_000_000


def sync_limit(path):
    return MAX_SYNC_FILE if "/files/" in path else MAX_SYNC_BOARD if path.startswith("boards/") else MAX_SYNC_TEXT


class TooBig(ValueError):
    pass


def check_size(path, size, limit=MAX_SYNC_TEXT):
    if size > limit:
        raise TooBig(f"{pathlib.Path(path).name} is too big to sync. The limit is {limit:,} bytes. Nothing was saved.")


def atomic_write(path, data, limit=MAX_SYNC_TEXT, *, private=False):
    """Write the whole file at once: a temp file in the same folder, fsync, then rename over the old one,
    so a reader sees the old or the new content, never half of it."""
    path = pathlib.Path(path)
    if isinstance(data, str):
        data = data.encode("utf-8")
    check_size(path, len(data), limit)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix="." + path.name + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        if not private:
            os.chmod(tmp, 0o644)
        os.replace(tmp, str(path))
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    try:   # make the rename itself durable
        dfd = os.open(str(path.parent), os.O_RDONLY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    except OSError:
        pass
