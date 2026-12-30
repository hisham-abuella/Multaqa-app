"""Durable writes and serialized byte limits shared by the hub, whiteboards and Sync."""
import os
import pathlib
import tempfile
import unicodedata

MAX_SYNC_FILE, MAX_SYNC_BOARD, MAX_SYNC_TEXT = 25_000_000, 10_000_000, 3_000_000


def private_dir(path, *, exist_ok=True):
    """Like mkdir(parents=True), but give every new parent the same private mode."""
    path = pathlib.Path(path)
    try:
        path.mkdir(mode=0o700, exist_ok=exist_ok)
    except FileNotFoundError:
        if path == path.parent:
            raise
        private_dir(path.parent)
        path.mkdir(mode=0o700, exist_ok=exist_ok)


def reserved_name(part):
    """Names editors or coding agents can read automatically. Ignore invisible characters as for Git."""
    name = "".join(c for c in part if unicodedata.category(c) not in ("Cc", "Cf", "Mn")).casefold().rstrip(" .")
    return (part.startswith(".") or name.startswith(".") or name.endswith((".code-workspace", ".instructions.md"))
            or name in {"agents.md", "agents.override.md", "agents.local.md", "agent.md", "claude.md",
                        "claude.local.md", "gemini.md", "gemini.local.md", "copilot-instructions.md",
                        "skill.md", "cursor.md", "windsurf.md", "cline.md", "qwen.md", "opencode.json",
                        "opencode.jsonc", "opencode.md", "junie.md", "codex.md", "goose.md", "crush.md"})


def check_team_name(path):
    if any(reserved_name(part) for part in path.replace("\\", "/").split("/")):
        raise ValueError(f"{path} is reserved for editors or AI tools. Choose another name.")


def sync_limit(path):
    return MAX_SYNC_FILE if "/files/" in path else MAX_SYNC_BOARD if path.startswith("boards/") else MAX_SYNC_TEXT


class TooBig(ValueError):
    pass


def check_size(path, size, limit=MAX_SYNC_TEXT):
    if size > limit:
        raise TooBig(f"{pathlib.Path(path).name} is too big to sync. The limit is {limit:,} bytes. Nothing was saved.")


def atomic_write(path, data, limit=MAX_SYNC_TEXT):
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
