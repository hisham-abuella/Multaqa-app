#!/usr/bin/env python3
"""Multaqa backend regression suite (HTTP API, Git sync, spaces, whiteboard, Ask AI, MCP, CLI tools).

    python3 tests/test_backend.py          (add -v for test names)

Safe by construction: the app code is copied into a temporary folder, together with two temporary "spaces" (data
repos): "team" (with a bare repo standing in for GitHub; projects alpha and beta) and "mine" (local only; project
secret). Servers run on free loopback ports with --auto-sync 0. HOME, Git configuration and PATH are temporary;
"claude" is a fake executable. Nothing touches the real data, the real servers or the network; the GitHub
public-repo check is never reached (the space tests use local spaces only). Everything is removed at the end,
including the whiteboard child process.

Not covered here: real Tailscale identity and HTTPS (the listener rules are tested on loopback in
TailscaleTests), real Claude, launchd, real GitHub; the browser side is tests/test_ui.mjs.
Expected failures mark real app bugs found by these tests (see the comment above each one).
"""

import base64
import concurrent.futures
import datetime
import http.client
import importlib.util
import itertools
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import unittest
from unittest import mock
import urllib.error
import urllib.parse
import urllib.request


ROOT = Path(__file__).resolve().parents[1]
HOST = "127.0.0.1"
PYTHON = sys.executable

STALE_ITEM = (
    "Someone changed this item since you opened it. "
    "Reload it, then make your change again."
)
STALE_DOC = (
    "Someone changed this doc since you opened it. "
    "Reload it, then edit again."
)
BAD_DOC_PATH = (
    "doc path: folder/name.md, letters, digits, - and _ only, "
    "up to 3 folders"
)
ORIGIN_ERROR = "other origins may not write"
CONTENT_TYPE_ERROR = "send Content-Type: application/json"

PRIVATE_LOGIN = "private-author@example.invalid"
EDITOR_LOGIN = "private-editor@example.invalid"

FAKE_CLAUDE = r'''#!/usr/bin/env python3
import json
import os
import sys

args = sys.argv[1:]
request = json.loads(sys.stdin.readline())

def emit(obj):
    print(json.dumps(obj), flush=True)

def option(name):
    return args[args.index(name) + 1]

# Return the actual CLI options and input through Claude's normal text event.
report = {
    "model": option("--model"),
    "tools": option("--tools"),
    "permission": option("--permission-mode"),
    "settings": option("--setting-sources"),
    "strict": "--strict-mcp-config" in args,
    "allowed": option("--allowedTools").split(","),
    "mcp": json.loads(option("--mcp-config")),
    "content": request["message"]["content"],
    "inherited": sorted(k for k in os.environ if k.startswith("MULTAQA_")),
}

emit({
    "type": "stream_event",
    "event": {
        "type": "content_block_delta",
        "delta": {"type": "text_delta", "text": "Working"},
    },
})
emit({
    "type": "assistant",
    "message": {
        "content": [
            {"type": "text", "text": json.dumps(report)},
            {
                "type": "tool_use",
                "id": "fake-tool-1",
                "name": "mcp__multaqa__post_message",
                "input": {
                    "channel": "general",
                    "text": "Example",
                    "secret": "must not be forwarded",
                },
            },
        ],
    },
})
emit({
    "type": "user",
    "message": {
        "content": [{
            "type": "tool_result",
            "tool_use_id": "fake-tool-1",
            "is_error": False,
            "content": "ok",
        }],
    },
})
emit({"type": "result", "duration_ms": 1250, "is_error": False})
'''


def load_module(name, path):
    """Load a particular source file without relying on cached hub imports."""
    spec = importlib.util.spec_from_file_location(name, str(path))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def free_ports(count):
    """Reserve distinct loopback ports until all numbers have been chosen."""
    sockets = []
    try:
        for _ in range(count):
            sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            sockets.append(sock)
            sock.bind((HOST, 0))
        return [sock.getsockname()[1] for sock in sockets]
    finally:
        for sock in sockets:
            sock.close()


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(value, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )


def replace_json(path, value):
    """Simulate a Git checkout with a definitely different modification time."""
    old_ns = path.stat().st_mtime_ns
    tmp = path.with_name(path.name + ".replacement")
    write_json(tmp, value)
    stamp = max(time.time_ns(), old_ns + 2_000_000_000)
    os.utime(tmp, ns=(stamp, stamp))
    os.replace(tmp, path)
    if path.stat().st_mtime_ns == old_ns:
        raise AssertionError("Could not produce a different board mtime")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect must never turn a local test into an external request."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class OfflineTests(unittest.TestCase):
    """Exercise registration and revision guards without HTTP listeners or external remotes."""
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.registry = self.root / "spaces.json"
        self.repo = self.root / "old"
        self.home = self.root / "new"
        (self.repo / "projects").mkdir(parents=True)
        self.original = {"id": "old", "path": str(self.repo), "custom": 42}
        write_json(self.registry, [self.original])
        env = mock.patch.dict(os.environ, MULTAQA_DATA=str(self.repo), MULTAQA_SPACES=str(self.registry),
                              MULTAQA_SPACES_HOME=str(self.home), GIT_ALLOW_PROTOCOL="file",
                              GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1",
                              GIT_AUTHOR_NAME="Tester", GIT_COMMITTER_NAME="Tester",
                              GIT_AUTHOR_EMAIL="test@example.invalid", GIT_COMMITTER_EMAIL="test@example.invalid")
        env.start()
        self.addCleanup(env.stop)
        self.hub = load_module("offline_hub", ROOT / "tools/hub.py")
        self.hub._repo_is_public = mock.Mock(return_value=False)
        self.lock = threading.Lock()

    def test_registration_precedes_network_and_can_retry(self):
        hub = self.hub
        url = "github.com/team/notes"
        with mock.patch.dict(os.environ):
            del os.environ["MULTAQA_SPACES"]
            with self.assertRaisesRegex(ValueError, "Adding spaces is off"):
                hub.add_space("clone", "Notes", url)
        with self.assertRaisesRegex(ValueError, "already exists"):
            hub.add_space("clone", "Old", url)
        hub._repo_is_public.assert_not_called()
        hub._repo_is_public.return_value = True
        with self.assertRaisesRegex(ValueError, "private"):
            hub.add_space("clone", "Notes", url)
        hub._repo_is_public.return_value = False
        with mock.patch.object(subprocess, "run", side_effect=subprocess.TimeoutExpired("git", 300)) as run:
            with self.assertRaisesRegex(ValueError, "Timed out"):
                hub.add_space("clone", "Notes", url)
            self.assertEqual(run.call_args.kwargs["stdin"], subprocess.DEVNULL)
            self.assertEqual(run.call_args.kwargs["env"]["GIT_TERMINAL_PROMPT"], "0")
        self.assertFalse((self.home / "notes").exists())
        with mock.patch.object(hub, "write_json", side_effect=OSError("no room")):
            with self.assertRaisesRegex(ValueError, "no room"):
                hub.add_space("local", "Notes")
        self.assertEqual(hub.add_space("local", "Notes").phone, [])
        self.assertEqual(read_json(self.registry)[0], self.original)
        arabic = hub.add_space("local", "ملتقى", owner="owner")
        self.assertEqual(arabic.phone, ["owner"])
        self.assertEqual(hub.get_space(arabic.id).name, "ملتقى")

    def test_clone_validates_before_publication_and_rechecks_clashes(self):
        hub = self.hub
        run = subprocess.run
        def clone(args, **kwargs):
            if "clone" not in args:
                return run(args, **kwargs)
            self.assertFalse(self.lock.locked())
            self.assertFalse(any(getattr(hub._held, "repos", {}).values()))
            with self.assertRaisesRegex(ValueError, "Another space"):
                hub.add_space("local", "Other", lock=self.lock)
            stage = Path(args[-1])
            self.assertNotEqual(stage, self.home / "notes")
            write_json(stage / "projects/plan/project.json", {})
            if bad:
                (stage / "bad.py").touch()
            for cmd in (["init", "-q"], ["add", "-A"], ["commit", "-qm", "seed"]):
                run(["git", "-C", str(stage), *cmd], check=True)
            return subprocess.CompletedProcess(args, 0)
        with mock.patch.object(subprocess, "run", side_effect=clone):
            add = lambda: hub.add_space("clone", "Notes", "github.com/team/notes", owner="Owner", lock=self.lock)
            bad = True
            with self.assertRaisesRegex(ValueError, "bad.py"):
                add()
            bad = False
            (self.repo / "projects/plan").mkdir()
            with self.assertRaisesRegex(ValueError, "plan"):
                add()
            (self.repo / "projects/plan").rmdir()
            self.assertEqual(read_json(self.registry), [self.original])
            sp = add()
        self.assertEqual(sp.phone, ["owner"])
        self.assertEqual(hub.get_space("notes").phone, ["owner"])
        self.assertTrue((sp.projects_dir / "plan/project.json").is_file())

    def test_github_recovery_and_owner(self):
        hub = self.hub
        original = hub._space_command
        def command(args, timeout, help_text):
            if args[0] != "gh":
                return original(args, timeout, help_text)
            self.assertIn("--private", args)
            self.assertFalse(self.lock.locked())
            self.assertFalse(any(getattr(hub._held, "repos", {}).values()))
        with mock.patch.object(hub, "_space_command", command), mock.patch.object(shutil, "which", return_value="gh"):
            with mock.patch.object(hub, "write_json", side_effect=OSError("no room")):
                with self.assertRaisesRegex(ValueError, "Created Multaqa-notes on GitHub") as err:
                    hub.add_space("github", "Notes", lock=self.lock)
            kept, = self.home.iterdir()
            self.assertIn(str(kept), str(err.exception))
            self.assertTrue((kept / ".git").is_dir())
            self.assertEqual(hub.add_space("github", "Team", owner="owner", lock=self.lock).phone, ["owner"])

    def test_board_batch_rejects_stale_geometry_and_delete(self):
        wb = load_module("offline_board", ROOT / "whiteboard/server.py")
        (self.root / "boards").mkdir()
        board = wb.Board(str(self.root / "boards/test.json"))
        board.apply([{"op": "add", "type": "sticky", "id": i, "x": 0, "y": 0} for i in ("a", "b")])
        before = board.els["b"]
        board.apply([{"op": "update", "id": "b", "set": {"x": 10}}])
        with self.assertRaises(wb.Conflict):
            board.apply([{"op": "update", "id": i, "expect": {"x": 0}, "set": {"x": 50}} for i in ("a", "b")])
        with self.assertRaises(wb.Conflict):
            board.apply([{"op": "delete", "id": "b", "expect": before}])
        self.assertEqual([e["x"] for e in board.snapshot()["elements"]], [0, 10])

    def test_mcp_replacements_never_refresh_the_base_at_write_time(self):
        m = load_module("offline_mcp", ROOT / "tools/mcp_server.py")
        m.http = mock.Mock(return_value={"id": "a", "start": "2030-01-01", "title": "T", "text": "T"})
        for tool, reader, args in [
            ("rewrite_doc", "read_doc", {"path": "a.md", "text": "T"}),
            ("update_project_guide", "read_project_guide", {"text": "T"}),
            ("edit_todo", "list_todo", {"id": "a", "text": "T"}),
            ("edit_event", "list_events", {"id": "a", "title": "T"}),
        ]:
            write = m.TOOLS[tool]["fn"]
            m.http.reset_mock()
            with self.assertRaisesRegex(m.Fail, reader):
                write(args)
            write(dict(args, base="old"))
            self.assertEqual(m.http.call_count, 1)
            method, path, body = m.http.call_args.args
            self.assertEqual(method, "POST")
            self.assertEqual(body.get("base", body.get("base_mtime")), "old")

    def project(self):
        self.sp = self.hub.get_space("old")
        self.git = self.sp.git
        self.assertEqual(self.git("init", "-q", "-b", "main").returncode, 0)
        with mock.patch.dict(sys.modules, hub=self.hub):
            self.server = load_module("offline_server", ROOT / "server.py")
        self.pr = self.hub.create_project("Garden")
        (self.repo / "README.md").write_text("one\n")
        self.assertTrue(self.hub.commit([self.pr.dir, self.pr.board, self.repo / "README.md"], "Start"))
        return self.pr

    def shared(self):
        self.project()
        self.remote = self.root / "remote.git"
        self.assertEqual(self.git("init", "-q", "--bare", "-b", "main", str(self.remote)).returncode, 0)
        self.git("remote", "add", "origin", str(self.remote))
        self.assertEqual(self.git("push", "-qu", "origin", "main").returncode, 0)

    def test_reserved_paths_in_both_sync_checks_and_deletions(self):
        self.project()
        for path in ("projects/.gitkeep", "boards/.gitkeep", "projects/garden/docs/Agents.MD", "projects/garden/a/b/AGENTS.override.md",
                     "boards/more/gEMINI.md", "boards/.MCP.json", "projects/garden/.claude/settings.json",
                     "projects/garden/hidden/.editor/file", "boards/x/CLAUDE.local.md", "boards/CLAUDE.md",
                     "projects/garden/docs/CLAUDE.md", "projects/garden/claude.md", "projects/garden/x.md\n",
                     "boards/z/Copilot-Instructions.md", "projects/garden/notes/.gitkeep"):
            with self.subTest(path=path):
                # Raw Git records also cover paths that can't be checked out on Windows.
                def records(cmd, *args, **kwargs):
                    payload = {"ls-tree": "100644 blob abc\t" + path + "\0",
                               "diff": ":000000 100644 000 abc A\0" + path + "\0",
                               "cat-file": "2"}[cmd]
                    return subprocess.CompletedProcess(args, 0, payload, "")
                with mock.patch.object(self.hub, "git", records):
                    for bad in (self.hub.data_tree_problem(), self.server.data_change_problem("old..new")):
                        self.assertIn(path.rstrip(), bad)
                        self.assertIn("rename", bad.lower())
                deletion = ":100644 000000 abc 000 D\0" + path + "\0"
                with mock.patch.object(self.hub, "git", return_value=subprocess.CompletedProcess([], 0, deletion, "")):
                    self.assertEqual(self.server.data_change_problem("old..new"), "")

    def test_long_reply_and_unclosed_comments(self):
        pr = self.project()
        text = "Re: 2026-01-01 00:00 - Ada" + " " * 50000 + "x\n" + "<!--" * 50000
        f = pr.post("general", "Sam", "hello")
        f.write_text(f.read_text().replace("hello", text))
        started = time.monotonic()
        self.assertIn("Re:", self.hub.home_summary()[0]["latest"]["text"])
        self.assertLess(time.monotonic() - started, 1)

    def test_calendar_tool_leaves_export_alone_on_invalid_shape(self):
        pr = self.project()
        with mock.patch.dict(sys.modules, hub=self.hub):
            ics = load_module("test_ics", ROOT / "tools/make-ics.py")
        dest = pr.cal.with_name("garden.ics")
        dest.write_text("old")
        pr.cal.write_text("{}")
        with self.assertRaisesRegex(ValueError, "Couldn't read"):
            ics.build(pr.cal, dest, "garden")
        self.assertEqual(dest.read_text(), "old")

    def test_checkpoint_skips_clutter_and_ignored_files_in_old_repo(self):
        self.shared()
        (self.repo / ".git/info/exclude").write_text(".private/\n")
        hidden = self.pr.dir / ".private"
        hidden.mkdir()
        (hidden / "AGENTS.md").write_text("ignored")
        for name in (".DS_Store", "Thumbs.db", "._photo", "desktop.ini", "draft.tmp", ".a.swp", ".a.swo", ".a.swn"):
            (self.pr.dir / name).write_text("local")
        self.assertEqual(self.server.local_warning(self.sp), "")
        note = self.pr.dir / "note.md"
        note.write_text("keep")
        result = self.server.sync_space(self.sp)
        self.assertTrue(result["ok"], result)
        self.assertNotIn("Not synced", result["message"])
        self.assertEqual(self.git("diff", "--name-only", "HEAD~", "HEAD").stdout.splitlines(),
                         ["projects/garden/note.md"])
        self.assertEqual(self.server.local_warning(self.sp), "")
        agent = self.pr.dir / "AGENTS.md"
        agent.write_text("new")
        self.assertIn(agent.name, self.server.local_warning(self.sp))
        agent.unlink()
        self.git("add", "-f", "projects/garden/.private/AGENTS.md")
        self.assertIn(".private", self.server.local_warning(self.sp))

    def test_refused_sync_paths_only_on_computer(self):
        self.shared()
        bad = "projects/garden/.claude/settings.json"
        with mock.patch.object(self.server, "data_change_problem", return_value=bad):
            result = self.server.sync_space(self.sp)
            self.assertIn(bad, result["message"])
            self.assertTrue(result.get("private"))
            # Even a concurrent local warning must stay off the phone.
            with mock.patch.object(self.server, "local_warning", return_value="boards/.private"):
                phone = self.server.sync([self.sp], plain=True)
            self.assertEqual(phone, {"ok": False, "message": "Not synced: this space needs a look on the computer that runs Multaqa."})
            self.assertNotIn("boards/", str(self.server.sync_summary([self.sp], self.server._last_sync, True)))
            self.assertIn(bad, str(self.server.sync_summary([self.sp], self.server._last_sync, False)))

    def test_existing_control_file_warns_and_its_removal_can_sync(self):
        self.shared()
        bad = self.pr.dir / "AGENTS.md"
        bad.write_text("legacy")
        self.hub.commit([bad], "legacy")
        self.git("push", "-q")
        with mock.patch("builtins.print") as log:
            self.assertEqual(self.server.check_space(self.sp), "")
            self.assertIn("Warning", str(log.call_args))
            self.assertIn(bad.name, str(log.call_args))
        self.assertIn(bad.name, self.server.sync_space(self.sp)["message"])
        self.pr.add_todo({"text": "still open"}, "Sam")
        bad.unlink()
        result = self.server.sync_space(self.sp)
        self.assertTrue(result["ok"], result)
        self.assertNotIn(bad.name, self.git("ls-tree", "-r", "--name-only", "@{u}").stdout)

    def test_legacy_empty_placeholders_and_local_snapshots_do_not_block_sync(self):
        self.shared()
        for folder in ("projects", "boards"):
            (self.repo / folder / ".gitkeep").touch()
        self.git("add", "-A")
        self.git("commit", "-qm", "old setup")
        self.git("push", "-q")
        snap = self.repo / "boards/.history/garden-20260101-120000.json"
        snap.parent.mkdir()
        snap.write_text("{}")
        self.pr.add_todo({"text": "keep working"}, "Sam")
        result = self.server.sync_space(self.sp)
        self.assertTrue(result["ok"], result)
        self.assertNotIn("Warning", result["message"])
        self.assertNotIn(".history", self.git("ls-tree", "-r", "--name-only", "@{u}").stdout)

    def test_sync_with_the_standard_ignore_file_after_a_board_edit(self):
        self.shared()
        (self.repo / ".gitignore").write_text(self.hub.DATA_GITIGNORE, encoding="utf-8")
        self.git("add", "-A")
        self.git("commit", "-qm", "ignore file")
        self.git("push", "-q")
        snap = self.repo / "boards/.history/garden-20260101-120000.json"
        snap.parent.mkdir(parents=True)
        snap.write_text("{}")
        (self.repo / "boards/garden.json").write_text('{"elements": [], "version": 7}')
        result = self.server.sync_space(self.sp)
        self.assertTrue(result["ok"], result)
        self.assertNotIn("Warning", result["message"])
        self.assertIn('"version": 7', self.git("show", "@{u}:boards/garden.json").stdout)
        self.assertNotIn(".history", self.git("ls-tree", "-r", "--name-only", "@{u}").stdout)

    def test_strict_names_and_colors(self):
        self.project()
        wb = load_module("strict_board", ROOT / "whiteboard/server.py")
        for regex, name in ((self.hub.SPACE_ID_RE, "team"), (self.hub.SLUG_RE, "garden"),
                            (self.hub.BOARD_RE, "garden"), (self.hub.DOC_RE, "a.md"),
                            (self.hub.DATE_RE, "2000-01-01"), (self.hub.FILE_RE, "n.txt"),
                            (wb.ID_RE, "id"), (wb.HEX_RE, "#abcdef"),
                            (self.hub.multaqa_ics.UID_SUFFIX_RE, "name")):
            with self.subTest(pattern=regex):
                self.assertTrue(regex.match(name))
                self.assertFalse(regex.match(name + "\n"))
        with self.assertRaises(ValueError):
            self.pr.save_doc("a.md\n", "no")

    def test_both_handlers_limit_idle_time_and_hide_unexpected_failures(self):
        self.project()
        wb = load_module("error_board", ROOT / "whiteboard/server.py")
        for handler in (self.server.Handler, wb.Handler):
            self.assertTrue(0 < handler.timeout <= 120)
            for method in ("do_GET", "do_POST"):
                request = object.__new__(handler)
                request.send = mock.Mock()
                request.rfile = mock.Mock()
                request.rfile.readline.return_value = b"GET / HTTP/1.0\r\n"
                request.parse_request = mock.Mock(return_value=True)
                request.command = method[3:]
                request.guard = mock.Mock(side_effect=RuntimeError("private details"))
                request.server = mock.Mock(no_board=True)
                request.path = "/api/batch"
                request.handle_one_request()
                code, body = request.send.call_args.args
                self.assertEqual(code, 500)
                self.assertIn("error", body)
                self.assertNotIn("private", str(body))

    @unittest.skipUnless(os.name == "posix", "Unix permissions")
    def test_private_creation_preserves_existing_directories(self):
        before = self.repo.stat().st_mode
        mask = os.umask(0o022)
        try:
            pr = self.project()
            pr.save_doc("a/b/n.md", "notes")
            pr.save_file("file.txt", b"text")
            self.hub.write_data_skeleton(self.root / "new" / "space", "Team")
        finally:
            os.umask(mask)
        self.assertEqual(self.repo.stat().st_mode, before)
        for top in (pr.dir, pr.board.parent, self.root / "new"):
            for path in [top, *top.rglob("*")]:
                self.assertEqual(path.stat().st_mode & 0o077, 0, path)

    def test_export_skips_linked_calendars(self):
        pr = self.project()
        with mock.patch.dict(sys.modules, hub=self.hub):
            build = load_module("test_site", ROOT / "tools/build-site.py")
        out = self.root / "site"
        outside = self.root / "other"
        outside.mkdir()
        (outside / "garden.ics").write_text("private")
        ics = pr.cal.with_name("garden.ics")
        ics.symlink_to(outside / ics.name)
        build.export([pr.info()], out)
        self.assertFalse((out / ics.name).exists())
        ics.unlink()
        pr.cal.parent.rename(pr.dir / "old-calendar")
        pr.cal.parent.symlink_to(outside, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "calendar is a link"):
            build.export([pr.info()], out)
        self.assertFalse((out / ics.name).exists())
        self.assertNotIn("workflow runs", build.__doc__)

    def test_post_reads_stdin_before_lock_and_keeps_it_through_commit(self):
        pr = self.project()
        held = lambda: getattr(self.hub._held, "repos", {}).get(pr.data, 0)
        with mock.patch.dict(sys.modules, hub=self.hub):
            cli = load_module("post_cli", ROOT / "tools/post.py")
        observed = []
        def check(*args, **kwargs):
            observed.append(held())
        stdin = mock.Mock()
        stdin.read.side_effect = lambda: observed.append(held()) or "test"
        post = pr.post
        def append(*args):
            check()
            return post(*args)
        with mock.patch.object(self.hub, "Project", return_value=pr), mock.patch.object(pr, "post", append), \
                mock.patch.object(self.hub, "commit", check), mock.patch.object(sys, "stdin", stdin), \
                mock.patch.object(sys, "argv", ["post", "--project", "garden", "--by", "A", "--commit", "general"]):
            cli.main()
        self.assertEqual(observed, [0, 1, 1])

    def test_aggregate_bytes_and_early_warning(self):
        pr = self.project()
        month = pr.post("general", "A", "test")
        old = month.read_bytes().ljust(self.hub.files.MAX_SYNC_TEXT - 100)
        month.write_bytes(old)
        self.assertIn("warning", next(c for c in pr.channels() if c["name"] == "general"))
        with self.assertRaisesRegex(ValueError, "another channel"):
            pr.post("general", "A", "س" * 50)
        self.assertEqual(month.read_bytes(), old)
        old = json.dumps([{"id": "t1", "text": "س" * 1_500_000}], ensure_ascii=False).encode()
        pr.todo.write_bytes(old)
        with self.assertRaisesRegex(ValueError, "3,000,000"):
            pr.tick_todo("t1", True, "A")
        self.assertEqual(pr.todo.read_bytes(), old)

    def test_text_limits_and_arabic_names(self):
        pr = self.project()
        ar = self.hub.create_project("ملتقى")
        self.assertRegex(ar.slug, r"^project-[0-9a-f]{10}$")
        self.assertEqual(ar.info()["name"], "ملتقى")
        space = self.hub.add_space("local", "عائلة")
        self.assertRegex(space.id, r"^space-[0-9a-f]{10}$")
        self.assertEqual(space.name, "عائلة")
        upload = ar.save_file("الخطة.pdf", b"pdf")
        self.assertTrue(upload["name"].endswith(".pdf"))
        self.assertEqual(ar.file_path(upload["name"])[0].read_bytes(), b"pdf")
        t = pr.add_todo({"text": "😀" * 300}, "A")
        event = pr.add_event({"title": "Title", "start": "2030-03-15"})
        before = pr.todo.read_bytes(), pr.cal.read_bytes()
        for call in (lambda: pr.add_todo({"text": "س" * 301}, "A"),
                     lambda: pr.update_todo(t["id"], {"who": "x" * 121}, "A"),
                     lambda: pr.comment_todo(t["id"], "A", "x" * 5001),
                     lambda: pr.add_event({"title": "x" * 201, "start": "2030-03-15"}),
                     lambda: pr.update_event(event["id"], {"notes": "x" * 2001}, "A")):
            with self.assertRaisesRegex(ValueError, "characters"):
                call()
        self.assertEqual((pr.todo.read_bytes(), pr.cal.read_bytes()), before)

    def test_calendar_build_errors_and_oversize_leave_both_files(self):
        pr = self.project()
        event = pr.add_event({"title": "Old", "start": "2030-03-15"})
        dest = pr.cal.with_name("garden.ics")
        before = pr.cal.read_bytes(), dest.read_bytes()
        for output in (OverflowError("date"), b"x" * 3_000_001):
            with mock.patch.object(self.hub.multaqa_ics, "render", side_effect=[output]):
                with self.assertRaisesRegex(ValueError, "Nothing was saved"):
                    pr.update_event(event["id"], {"title": "New"}, "A")
            self.assertEqual((pr.cal.read_bytes(), dest.read_bytes()), before)
        write = self.hub.atomic_write
        def fail_json(path, data):
            if path == pr.cal:
                raise OSError("disk full")
            write(path, data)
        with mock.patch.object(self.hub, "atomic_write", fail_json), self.assertRaises(OSError):
            pr.update_event(event["id"], {"title": "New"}, "A")
        self.assertEqual((pr.cal.read_bytes(), dest.read_bytes()), before)

    def test_board_durability_snapshot_retry_and_limits(self):
        wb = load_module("offline_board", ROOT / "whiteboard/server.py")
        pr = self.project()
        board = wb.Board(str(pr.board))
        op = {"op": "add", "type": "sticky", "id": "x", "text": "س" * 4000}
        with mock.patch.object(os, "fsync", wraps=os.fsync) as flush, \
                mock.patch.object(board, "snap_history", side_effect=OSError("disk")), mock.patch("sys.stderr") as log:
            board.apply([op])
            self.assertTrue(flush.called)
            self.assertTrue(log.write.called)
            self.assertEqual(board.last_snap, 0)
        board.apply([{"op": "update", "id": "x", "set": {"x": 10}}])
        self.assertGreater(board.last_snap, 0)
        before = pr.board.read_bytes()
        self.assertEqual(next((pr.board.parent / ".history").glob("garden-*.json")).read_bytes(), before)
        for k, n in (("label", 301), ("text", 4001)):
            with self.assertRaisesRegex(ValueError, "characters"):
                board.apply([{"op": "update", "id": "x", "set": {k: "ع" * n}}])
        with mock.patch.object(wb.files, "MAX_SYNC_BOARD", 6000), self.assertRaisesRegex(ValueError, "too big"):
            board.apply([{"op": "update", "id": "x", "set": {"x": 50}}])
        self.assertEqual(board.version, 2)
        self.assertEqual(pr.board.read_bytes(), before)

    def test_poll_cache_and_single_pass_ranked_search(self):
        pr = self.project()
        with mock.patch.object(Path, "rglob", autospec=True, side_effect=Path.rglob) as scan:
            first = self.hub.version()
            self.assertEqual(self.hub.version(), first)
            self.assertEqual(scan.call_count, 1)
            pr.post("general", "A", "needle")
            self.assertNotEqual(self.hub.version(), first)
        pr.save_doc("needle.md", "# needle")
        with mock.patch.object(pr, "_read_with_rev", wraps=pr._read_with_rev) as read, \
                mock.patch.object(pr, "messages", wraps=pr.messages) as messages:
            self.assertEqual(len(pr.search("needle")), 2)
            self.assertEqual(read.call_count, 2)   # README and needle
            self.assertEqual(messages.call_count, 2)   # general and claude-log
        for i in range(2):
            pr.add_event({"title": "needle", "start": "2099-12-01"})
        self.assertEqual(pr.search("needle", 1)[0]["where"], "2099-12-01-needle")
        self.assertEqual(self.server.search_limit({"n": "999999999"}), self.hub.MAX_SEARCH)

    def test_auto_checkpoint_local_and_offline_and_no_foreign_abort(self):
        pr = self.project()
        def once():
            with mock.patch.object(time, "sleep", side_effect=[None, StopIteration]), self.assertRaises(StopIteration):
                self.server.auto_sync(1)
        pr.board.write_text('{"version":1}')
        once()
        self.assertIn('"version":1', self.git("show", "HEAD:boards/garden.json").stdout)
        self.git("remote", "add", "origin", str(self.root / "missing"))
        pr.board.write_text('{"version":2}')
        once()
        self.assertIn('"version":2', self.git("show", "HEAD:boards/garden.json").stdout)
        self.assertFalse(self.server._last_sync[self.sp.id, self.sp.path]["ok"])
        summary = self.server.sync_summary([self.sp], self.server._last_auto, False)
        self.assertTrue(summary["spaces"][0]["checkpoint"])
        self.assertIsNone(summary["spaces"][0]["push"])
        calls = []
        def run(*args):
            calls.append(args)
            if args[0] == "fetch":
                (self.repo / ".git/rebase-merge").mkdir()
                return subprocess.CompletedProcess(args, 0, "", "")
            return self.git(*args)
        with mock.patch.object(self.sp, "git", run):
            once()
        self.assertIn(("fetch", "-q"), calls)
        self.assertNotIn(("rebase", "--abort"), calls)

    def test_push_and_tracking_ref_use_one_commit(self):
        self.shared()
        self.pr.post("general", "A", "first")
        sent = []
        def run(*args):
            if args[0] == "push":
                sent.append(self.git("rev-parse", "HEAD").stdout.strip())
                self.pr.post("general", "A", "second")
                self.hub.commit([self.pr.dir], "Second")
            return self.git(*args)
        with mock.patch.object(self.sp, "git", run):
            result = self.server.sync_space(self.sp)
        self.assertTrue(result["ok"], result)
        self.assertEqual(self.hub.git("rev-parse", "main", data=self.remote).stdout.strip(), sent[0])
        self.assertEqual(self.git("rev-parse", "@{u}").stdout.strip(), sent[0])
        self.assertNotEqual(self.git("rev-parse", "HEAD").stdout.strip(), sent[0])

    def test_autostash_conflict_stops_push(self):
        self.shared()
        peer = self.root / "peer"
        self.git("clone", "-q", str(self.remote), str(peer))
        (peer / "README.md").write_text("upstream\n")
        git = lambda *args: self.hub.git(*args, data=peer)
        git("commit", "-qam", "upstream")
        git("push", "-q")
        (self.repo / "README.md").write_text("local\n")
        self.pr.post("general", "A", "pending")
        result = self.server.sync_space(self.sp)
        self.assertFalse(result["ok"], result)
        self.assertIn("stash list", result["message"])
        self.assertTrue(self.git("ls-files", "--unmerged").stdout)
        self.assertEqual(git("rev-parse", "HEAD").stdout, self.hub.git("rev-parse", "main", data=self.remote).stdout)

    def test_timed_out_rebase_cleans_own_state_for_data_and_app(self):
        self.shared()
        peer = self.root / "peer"
        self.git("clone", "-q", str(self.remote), str(peer))
        rel = "projects/garden/docs/README.md"
        (peer / rel).write_text("upstream\n")
        self.hub.git("commit", "-qam", "Upstream", data=peer)
        self.hub.git("push", "-q", data=peer)
        (self.repo / rel).write_text("mine\n")
        self.git("commit", "-qam", "Local")
        before = self.git("rev-parse", "HEAD").stdout
        def timeout(*args):
            r = self.git(*args)
            if args[0] == "rebase" and "--abort" not in args:
                self.assertNotEqual(r.returncode, 0)
                raise self.hub.GitError("git rebase timed out")
            return r
        with mock.patch.object(self.sp, "git", timeout), mock.patch.object(self.hub, "app_git", timeout):
            for sync in (lambda: self.server.sync_space(self.sp), self.server.update_app):
                result = sync()
                self.assertFalse(result["ok"])
                self.assertIn("timed out", result["message"])
                self.assertEqual(self.git("rev-parse", "HEAD").stdout, before)
                self.assertFalse(self.server.unfinished(self.git, self.repo / ".git"))
                self.assertEqual(self.git("status", "--porcelain").stdout, "")
                self.assertEqual((self.repo / rel).read_text(), "mine\n")

    def test_push_does_not_overwrite_newer_tracking_ref(self):
        self.shared()
        self.pr.post("general", "A", "first")
        changed = []
        def run(*args):
            r = self.git(*args)
            if args[0] == "push":
                self.pr.post("general", "A", "second")
                self.hub.commit([self.pr.dir], "Second")
                changed.append(self.git("rev-parse", "HEAD").stdout)
                self.git("update-ref", "refs/remotes/origin/main", "HEAD")
            return r
        with mock.patch.object(self.sp, "git", run):
            result = self.server.sync_space(self.sp)
        self.assertFalse(result["ok"])
        self.assertIn("tracking branch", result["message"])
        self.assertEqual(self.git("rev-parse", "@{u}").stdout, changed[0])

    @unittest.skipUnless(os.name == "posix", "POSIX process groups")
    def test_git_timeout_releases_commit_locks(self):
        pr = self.project()
        pending = pr.post("general", "A", "pending")
        self.git("add", "--", str(pending))
        hook = self.repo / ".git/hooks/pre-commit"
        hook.parent.mkdir(exist_ok=True)
        hook.write_text("#!/bin/sh\necho started > hook-started\nsleep 30\n")
        hook.chmod(0o755)
        communicate = subprocess.Popen.communicate
        def short_timeout(proc, timeout):
            return communicate(proc, timeout=0.5 if timeout == 60 else timeout)
        before = self.git("rev-parse", "HEAD").stdout
        locks = set((self.repo / ".git").rglob("*.lock"))   # Multaqa's own advisory lock file stays
        with mock.patch.object(subprocess.Popen, "communicate", short_timeout):
            with self.assertRaisesRegex(self.hub.GitError, "timed out"):
                self.git("commit", "-qm", "Interrupted", "--", str(pending))
        self.assertTrue((self.repo / "hook-started").exists())
        self.assertEqual(self.git("rev-parse", "HEAD").stdout, before)
        self.assertEqual(set((self.repo / ".git").rglob("*.lock")), locks)
        hook.unlink()
        self.assertTrue(self.hub.commit([pending], "Retry"))
        self.assertEqual(len(pr.messages("general")), 1)

    def test_git_timeout_and_partial_save(self):
        pr = self.project()
        for run in (self.git, self.hub.app_git):
            with mock.patch.object(subprocess, "Popen", side_effect=subprocess.TimeoutExpired("git", 60)) as popen:
                with self.assertRaisesRegex(self.hub.GitError, "timed out"):
                    run("fetch")
                self.assertEqual(popen.call_args.kwargs["env"]["GIT_TERMINAL_PROMPT"], "0")
        handler = object.__new__(self.server.Handler)
        handler.server = mock.Mock(via_ts=False, no_board=True)
        handler.headers, handler.path = {}, "/api/channel/general?p=garden"
        handler.guard = mock.Mock(return_value=True)
        handler.body = mock.Mock(return_value={"by": "A", "text": "once"})
        handler.send = mock.Mock()
        with mock.patch.object(self.hub, "commit", side_effect=self.hub.GitError("timed out")):
            handler.do_POST()
        status, result = handler.send.call_args.args
        self.assertEqual(status, 500)
        self.assertTrue(result["saved"])
        self.assertFalse(result["committed"])
        self.assertEqual(result["result"]["text"], "once")
        self.assertEqual(len(pr.messages("general")), 1)

        with mock.patch.object(self.sp, "remote", side_effect=self.hub.GitError("git remote timed out")):
            handler.path = "/api/state?p=garden"
            handler.do_GET()
            handler.send.assert_called_with(503, {"error": "git remote timed out"})
            handler.send.reset_mock()
            handler.path = "/api/projects"
            handler.body.return_value = {"by": "A", "name": "Another"}
            handler.do_POST()
            handler.send.assert_called_once_with(503, {"error": "git remote timed out"})
            self.assertFalse((self.repo / "projects/another").exists())


class BackendTests(unittest.TestCase):
    maxDiff = None
    board_serial = itertools.count(1)

    @classmethod
    def command(cls, *args, cwd=None, env=None, stdin=None,
                check=True, timeout=15):
        child_env = dict(cls.env)
        if env:
            child_env.update({k: str(v) for k, v in env.items()})

        result = subprocess.run(
            [str(a) for a in args],
            cwd=str(cwd or cls.app),
            env=child_env,
            input=stdin,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
        if check and result.returncode:
            raise AssertionError(
                "Command failed (%s): %r\nstdout:\n%s\nstderr:\n%s"
                % (result.returncode, args, result.stdout, result.stderr)
            )
        return result

    @classmethod
    def git(cls, repo, *args, check=True):
        return cls.command(
            "git", "-C", repo, *args, check=check
        ).stdout.strip()

    @classmethod
    def python(cls, source, *args, **kwargs):
        return cls.command(
            PYTHON, "-B", "-c", textwrap.dedent(source), *args, **kwargs
        )

    @classmethod
    def init_repo(cls, path, bare=False):
        path.mkdir(parents=True, exist_ok=True)
        args = ["init", "-q"]
        if bare:
            args.append("--bare")
        cls.git(path, *args)
        cls.git(path, "symbolic-ref", "HEAD", "refs/heads/main")
        if not bare:
            cls.git(path, "config", "user.name", "Multaqa Test")
            cls.git(path, "config", "user.email", "test@example.invalid")
            cls.git(path, "config", "commit.gpgSign", "false")

    @classmethod
    def start_server(cls, script, port, *flags, wait_ports=()):
        log_path = cls.temp / ("server-%s.log" % port)
        with log_path.open("wb") as log:
            proc = subprocess.Popen(
                [PYTHON, "-B", str(script), "--port", str(port),
                 *map(str, flags)],
                cwd=str(cls.app),
                env=cls.env,
                stdin=subprocess.DEVNULL,
                stdout=log,
                stderr=subprocess.STDOUT,
            )
        cls.processes.append(proc)
        cls.wait_ready(proc, [port, *wait_ports], log_path)
        return proc

    @staticmethod
    def wait_ready(proc, ports, log_path=None):
        deadline = time.monotonic() + 15
        pending = list(ports)
        while pending and time.monotonic() < deadline:
            if proc.poll() is not None:
                break
            try:
                with socket.create_connection((HOST, pending[0]), timeout=0.2):
                    pending.pop(0)
            except OSError:
                time.sleep(0.04)
        if pending:
            log = ""
            if log_path:
                log = Path(log_path).read_text(encoding="utf-8", errors="replace")
            raise AssertionError("Server failed to start (ports %s):\n%s" % (pending, log))

    @classmethod
    def stop_servers(cls):
        for proc in reversed(cls.processes):
            if proc.poll() is None:
                proc.terminate()
        for proc in reversed(cls.processes):
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=3)
        cls.processes.clear()
        # SIGTERM does not run server.py's cleanup: stop the whiteboard children it started. The pattern is
        # this run's own temporary app folder, so nothing else can match.
        subprocess.run(["pkill", "-f", str(cls.app / "whiteboard" / "server.py")], capture_output=True)

    @classmethod
    def make_space(cls, path, remote=None):
        path.mkdir(parents=True, exist_ok=True)
        (path / "projects").mkdir(exist_ok=True)
        (path / "boards").mkdir(exist_ok=True)
        cls.init_repo(path)
        cls.git(path, "config", "core.symlinks", "false")
        if remote:
            cls.init_repo(remote, bare=True)

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.tmp = tempfile.TemporaryDirectory(prefix="multaqa-backend-")
        cls.addClassCleanup(cls.tmp.cleanup)
        cls.temp = Path(cls.tmp.name).resolve()
        cls.processes = []
        cls.addClassCleanup(cls.stop_servers)

        cls.app = cls.temp / "app"
        cls.data = cls.temp / "team"       # space "team": has a bare repo standing in for GitHub
        cls.remote = cls.temp / "github.git"
        cls.mine = cls.temp / "mine"       # space "mine": stays on this computer
        cls.spaces_file = cls.temp / "spaces.json"
        cls.spaces_home = cls.temp / "new-spaces"
        cls.seeds = cls.temp / "seeds"
        cls.home = cls.temp / "home"
        cls.bin = cls.temp / "bin"

        for folder in (cls.app / "tools", cls.app / "whiteboard", cls.home, cls.bin, cls.seeds):
            folder.mkdir(parents=True, exist_ok=True)

        # Copy only app code. Never copy local/, .git or any actual projects.
        for rel in ["server.py", "whiteboard/server.py"] + [
                "tools/" + f.name for f in (ROOT / "tools").iterdir() if f.suffix in (".py", ".sh")]:
            shutil.copy2(ROOT / rel, cls.app / rel)
        for rel in ("web", "whiteboard/web"):
            shutil.copytree(ROOT / rel, cls.app / rel, ignore=shutil.ignore_patterns("__pycache__"))

        git_exe = shutil.which("git")
        if not git_exe:
            raise unittest.SkipTest("Git is required")

        # The fake executable takes precedence over every installed Claude.
        fake = cls.bin / "claude"
        fake.write_text(FAKE_CLAUDE, encoding="utf-8")
        fake.chmod(0o755)
        (cls.bin / "python3").symlink_to(PYTHON)

        path = os.pathsep.join([str(cls.bin), str(Path(git_exe).parent), "/usr/bin", "/bin"])

        # A fresh environment prevents inherited Git directories, credential
        # helpers, proxies, app settings and user data paths from interfering.
        cls.env = {
            "PATH": path,
            "HOME": str(cls.home),
            "TMPDIR": str(cls.temp),
            "MULTAQA_DATA": str(cls.data),
            "MULTAQA_SPACES": str(cls.spaces_file),
            "MULTAQA_SPACES_HOME": str(cls.spaces_home),
            "PYTHONDONTWRITEBYTECODE": "1",
            "PYTHONUTF8": "1",
            "PYTHONNOUSERSITE": "1",
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_ALLOW_PROTOCOL": "file",
            "GIT_AUTHOR_NAME": "Multaqa Test",
            "GIT_AUTHOR_EMAIL": "test@example.invalid",
            "GIT_COMMITTER_NAME": "Multaqa Test",
            "GIT_COMMITTER_EMAIL": "test@example.invalid",
            "GIT_EDITOR": "true",
            "GIT_SEQUENCE_EDITOR": "true",
            "NO_PROXY": "*",
            "no_proxy": "*",
            "LC_ALL": "C",
        }

        if shutil.which("claude", path=path) != str(fake):
            raise AssertionError("The fake Claude executable is unavailable")

        # Even /api/about and /api/update can only see this disposable app Git (it has no remote).
        cls.init_repo(cls.app)
        cls.git(cls.app, "add", "-A")
        cls.git(cls.app, "commit", "-qm", "Temporary app source")

        cls.make_space(cls.data, cls.remote)
        cls.make_space(cls.mine)
        cls.spaces_file.write_text(json.dumps([
            {"id": "team", "path": str(cls.data), "name": "Team"},
            {"id": "mine", "path": str(cls.mine), "name": "Just me"},
        ]), encoding="utf-8")

        with mock.patch.dict(os.environ, cls.env, clear=True):
            cls.hub = load_module("multaqa_test_hub", cls.app / "tools" / "hub.py")
            cls.ai = load_module("multaqa_test_ai", cls.app / "tools" / "ai.py")

        if cls.hub.DATA != cls.data:
            raise AssertionError("hub selected an unexpected data repository")
        with mock.patch.dict(os.environ, cls.env, clear=True):
            cls.hub.create_project("Alpha", "alpha", "First project", "team")
            cls.hub.create_project("Beta", "beta", "Second project", "team")
            cls.hub.create_project("Secret", "secret", "Only on this computer", "mine")

        (cls.data / "README.md").write_text("# Temporary team data\n", encoding="utf-8")
        (cls.data / ".gitignore").write_text("boards/.history/\n", encoding="utf-8")
        (cls.mine / ".gitignore").write_text("boards/.history/\n", encoding="utf-8")
        for repo in (cls.data, cls.mine):
            cls.git(repo, "add", "-A")
            cls.git(repo, "commit", "-qm", "Initial data")
        cls.git(cls.data, "remote", "add", "origin", cls.remote)
        cls.git(cls.data, "push", "-qu", "origin", "main")
        cls.initial_head = cls.git(cls.data, "rev-parse", "HEAD")
        cls.mine_head = cls.git(cls.mine, "rev-parse", "HEAD")

        # Restore these snapshots before every test. The configured paths never change.
        cls.live = {"data": cls.data, "remote": cls.remote, "mine": cls.mine, "spaces_home": cls.spaces_home}
        cls.spaces_home.mkdir()
        for name, live in cls.live.items():
            shutil.copytree(live, cls.seeds / name, symlinks=True)
        shutil.copy2(cls.spaces_file, cls.seeds / "spaces.json")

        cls.app_port, cls.board_port = free_ports(2)
        cls.app_url = "http://%s:%s" % (HOST, cls.app_port)
        cls.board_url = "http://%s:%s" % (HOST, cls.board_port)
        cls.env["MULTAQA_URL"] = cls.app_url

        # The real thing: the app starts its whiteboard child with one --boards-dir per space.
        cls.start_server(cls.app / "server.py", cls.app_port, "--board-port", cls.board_port,
                         "--auto-sync", "0", wait_ports=[cls.board_port])

    @classmethod
    def tearDownClass(cls):
        try:
            cls.stop_servers()
        finally:
            super().tearDownClass()

    def setUp(self):
        super().setUp()

        # Neither server has a background sync worker. No test can inherit
        # another test's commits, remote changes, conflicts or linked files.
        for name, live in self.live.items():
            self.assertEqual(live.parent, self.temp)
            shutil.rmtree(live)
            shutil.copytree(self.seeds / name, live, symlinks=True)
        shutil.copy2(self.seeds / "spaces.json", self.spaces_file)

        scratch = tempfile.TemporaryDirectory(dir=self.temp, prefix="case-")
        self.addCleanup(scratch.cleanup)
        self.scratch = Path(scratch.name)
        self.project = self.data / "projects" / "alpha"

        # The whiteboard server caches Board objects. Each test that uses a
        # board creates a distinct secondary board to isolate that cache too.
        self.board_title = "Case %d" % next(self.board_serial)
        self.board_name = "alpha--" + self.board_title.lower().replace(" ", "-")
        self.board_file = self.data / "boards" / (self.board_name + ".json")

        self.opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            NoRedirect(),
        )
        for proc in self.processes:
            self.assertIsNone(proc.poll(), "A backend process exited")

    def api(self, route, body=None, *, board=False, method=None,
            status=200, headers=None, raw=False, timeout=12, **query):
        """Send one request, checking its status before decoding its body."""
        base = self.board_url if board else self.app_url
        if board:
            query.setdefault("b", self.board_name)
        elif route not in ("projects", "home", "version", "sync", "update"):
            query.setdefault("p", "alpha")

        url = base + "/api/" + route
        if query:
            url += "?" + urllib.parse.urlencode(query)

        method = method or ("POST" if body is not None else "GET")
        request_headers = {"X-By": "Ada"}

        if method in ("POST", "PATCH", "DELETE"):
            request_headers["Origin"] = base
        if body is not None:
            request_headers["Content-Type"] = "application/json"

        for key, value in (headers or {}).items():
            if value is None:
                request_headers.pop(key, None)
            else:
                request_headers[key] = value

        data = None
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")

        request = urllib.request.Request(
            url, data=data, method=method, headers=request_headers
        )
        try:
            response = self.opener.open(request, timeout=timeout)
        except urllib.error.HTTPError as exc:
            response = exc

        with response:
            payload = response.read()
            self.assertEqual(
                response.status, status,
                "%s %s returned %s: %r"
                % (method, url, response.status, payload[:1500]),
            )
            if raw:
                return response.headers, payload

            self.assertEqual(
                response.headers.get_content_type(), "application/json"
            )
            return json.loads(payload)

    def refused(self, route, body, message, *, status=400, **kwargs):
        result = self.api(route, body, status=status, **kwargs)
        self.assertEqual(result, {"error": message})

    def state(self, slug="alpha"):
        return self.api("state", p=slug)

    def home_card(self, slug="alpha"):
        return next(
            card for card in self.api("home") if card["slug"] == slug
        )

    def add_todo(self, text="Write notes", **fields):
        return self.api("todo", {"text": text, **fields})

    def add_event(self, title="Review", start="2035-05-10", **fields):
        return self.api(
            "calendar", {"title": title, "start": start, **fields}
        )

    def upload(self, name, data):
        return self.api("upload", {
            "name": name,
            "data": base64.b64encode(data).decode("ascii"),
        })

    def new_board(self):
        result = self.api("boards", {"title": self.board_title})
        self.assertEqual(result, {
            "name": self.board_name,
            "title": self.board_title,
        })
        self.assertTrue(self.board_file.is_file())
        return result

    def batch(self, *ops, status=200, **kwargs):
        return self.api(
            "batch", {"ops": list(ops)}, board=True,
            status=status, **kwargs
        )

    def board(self):
        return self.api("board", board=True)

    def clone(self, name="peer"):
        path = self.scratch / name
        self.git(self.scratch, "clone", "-q", self.remote, path)
        self.git(path, "config", "user.name", "Teammate")
        self.git(path, "config", "user.email", "peer@example.invalid")
        self.git(path, "config", "core.symlinks", "true")
        return path

    def push_peer(self, peer, message="Teammate change"):
        self.git(peer, "add", "-A")
        self.git(peer, "commit", "-qm", message)
        self.git(peer, "push", "-q", "origin", "main")
        return self.git(peer, "rev-parse", "HEAD")

    def sync(self):
        return self.api("sync", {}, timeout=20)

    def assert_clean_git(self):
        self.assertEqual(self.git(self.data, "status", "--porcelain"), "")
        self.assertEqual(
            self.git(self.data, "diff", "--name-only", "--diff-filter=U"),
            "",
        )
        for marker in ("rebase-merge", "rebase-apply", "MERGE_HEAD"):
            self.assertFalse(
                (self.data / ".git" / marker).exists(),
                "Git operation left behind: " + marker,
            )

    def assert_private(self, value):
        """Check nested API objects and text for both metadata and values."""
        if isinstance(value, bytes):
            value = value.decode("utf-8")
        if isinstance(value, dict):
            self.assertNotIn("login", value)
            self.assertNotIn("changed_login", value)
            for item in value.values():
                self.assert_private(item)
        elif isinstance(value, list):
            for item in value:
                self.assert_private(item)
        elif isinstance(value, str):
            self.assertNotIn(PRIVATE_LOGIN, value.lower())
            self.assertNotIn(EDITOR_LOGIN, value.lower())

    # ---- Projects, state and home ----

    def test_projects_state_version_and_initial_defaults(self):
        # A fresh project must expose its folders, channels and main board.
        projects = self.api("projects")
        self.assertEqual([p["slug"] for p in projects], ["alpha", "beta", "secret"])
        self.assertEqual({p["slug"]: (p["space"], p["space_name"], p["local_only"]) for p in projects}, {
            "alpha": ("team", "Team", False), "beta": ("team", "Team", False),
            "secret": ("mine", "Just me", True)})

        state = self.state()
        self.assertEqual(state["project"], projects[0])
        self.assertEqual(state["projects"], projects)
        self.assertEqual(state["project"]["description"], "First project")
        self.assertEqual(
            {c["name"]: c["count"] for c in state["channels"]},
            {"general": 0, "claude-log": 0},
        )
        self.assertEqual(state["boards"], [
            {"name": "alpha", "title": "Main board"}
        ])
        self.assertEqual(state["files"], [])
        self.assertEqual(state["history"], [])
        self.assertEqual(state["links"], [])
        self.assertIn("README.md", [d["path"] for d in state["docs"]])
        self.assertTrue(state["git"]["remote"])
        self.assertFalse(self.api("state", p="secret")["git"]["remote"])
        self.assertIn("main", state["git"]["branch"])
        self.assertEqual(state["tailscale"], "")
        self.assertEqual(state["board_base"], self.board_url)
        self.assertTrue(state["ai"])

        initial = self.api("version")["version"]
        self.assertEqual(state["version"], initial)
        self.add_todo()
        self.assertNotEqual(self.api("version")["version"], initial)

        self.refused("state", None, "no project 'missing'", p="missing")

    def test_create_project_reserves_secondary_board_namespace(self):
        # Project slugs must never collide with another project's boards.
        created = self.api("projects", {
            "name": "Gamma Team",
            "description": "A new team",
        })
        self.assertEqual(created["slug"], "gamma-team")
        self.assertTrue(
            (self.data / "boards" / "gamma-team.json").is_file()
        )
        self.assertEqual(
            self.state("gamma-team")["project"]["description"], "A new team"
        )
        self.assertEqual(self.api("todo", p="gamma-team"), [])

        self.refused(
            "projects", {"name": "Again", "slug": "gamma-team"},
            "project gamma-team already exists",
        )
        for slug in ("alpha--ideas", "alpha-"):
            with self.subTest(slug=slug):
                self.refused(
                    "projects", {"name": "Bad", "slug": slug},
                    "project id: no double dash (--) and no dash at the end",
                )

        self.refused(
            "projects", {"name": "Bad", "slug": "../bad"},
            "project needs a name (and a short id: a-z, 0-9, -)",
        )
        self.assert_clean_git()

    def test_bad_json_is_isolated_and_never_rewritten(self):
        self.api("todo", {"text": "needle"}, p="beta")
        for rel, bad, route, edit in (
            ("todo/todo.json", {"a": 1}, "todo", {"text": "more"}),
            ("todo/todo.json", [{"id": "t1", "text": "fine"}, None], "todo", {"text": "more"}),
            ("todo/todo.json", [{"id": "t1", "text": "ok", "comments": [0]}], "todo", {"text": "more"}),
            ("calendar/events.json", [{"id": "a", "start": [], "title": "a"}], "calendar",
             {"title": "more", "start": "2030-01-01"}),
            ("boards.json", {"alpha": []}, "state", {"title": "more"}),
            ("links.json", [{"url": {}}], "state", None),
        ):
            with self.subTest(rel=rel, data=bad):
                f = self.project / rel
                old = f.read_bytes() if f.exists() else None
                write_json(f, bad)
                before = f.read_bytes()
                self.assertIn("Couldn't read", self.api(route, status=400)["error"])
                if edit:
                    self.api("boards" if route == "state" else route, edit, status=400)
                self.assertIn("Couldn't read", self.home_card()["error"])
                self.assertEqual(self.home_card("beta")["open_todo"], 1)
                if route != "state":
                    result = self.api("search", p="*", details="1", q="needle")
                    self.assertTrue(result["partial"])
                    self.assertEqual(result["hits"][0]["project"], "beta")
                    self.assertTrue(self.sync()["ok"])
                self.assertEqual(f.read_bytes(), before)
                if old is None:
                    f.unlink()
                else:
                    f.write_bytes(old)

    def test_unreadable_board_cannot_be_overwritten(self):
        self.new_board()
        for data in (b"[]", b'{"elements":{}}', b'{"elements":[null]}',
                     b'{"elements":[{"type":"sticky","id":"x"},{"type":"wrong"}]}',
                     b'{"version":[],"elements":[]}', b"[" * 5000 + b"]" * 5000):
            with self.subTest(data=data[:50]):
                self.board_file.write_bytes(data)
                self.assertIn("Couldn't read", self.api("board", board=True, status=400)["error"])
                self.batch({"op": "add", "type": "rect"}, status=400)
                self.assertEqual(self.board_file.read_bytes(), data)
                self.api("board", board=True, b="beta")
        self.board_file.write_text('{"elements":[]}')
        for fields in ({"id": "x\n"}, {"color": "#ffffff\n"}, {"type": "pen", "points": [0, float("inf")]}):
            self.batch({"op": "add", "type": "sticky", **fields}, status=400)
        self.assertEqual(self.board()["elements"], [])

    def test_reserved_names_cannot_be_created(self):
        for name in ("AGENTS.md", "CLAUDE.md", "gemini.md", "AgEnTs.Override.md", ".private.md"):
            with self.subTest(name=name):
                self.api("doc", {"path": "sub/" + name, "text": "a"}, status=400)
                self.api("doc/move", {"from": "README.md", "to": name}, status=400)
                self.api("upload", {"name": name, "data": "YQ=="}, status=400)
                self.api("boards", {"title": name}, status=400)
        self.assert_clean_git()

    def test_incoming_guide_names_author_once(self):
        peer = self.clone()
        (peer / "projects/alpha/CLAUDE.md").write_text("updated")
        self.push_peer(peer)
        author = self.git(peer, "log", "-1", "--format=%an")
        self.add_todo("local")
        result = self.sync()
        self.assertTrue(result["ok"], result)
        self.assertIn("AI guide changed by " + author, result["message"])
        self.assertIn("projects/alpha/CLAUDE.md", result["message"])
        self.assertNotIn("AI guide changed", self.sync()["message"])

    def test_fetch_metadata_and_response_headers(self):
        self.new_board()
        for board, route in ((False, "state"), (True, "board")):
            for site, mode, code in (("cross-site", "no-cors", 403), ("cross-site", "navigate", 200),
                                     ("same-site", "cors", 200), (None, None, 200)):
                headers, _ = self.api(route, board=board, status=code, raw=True,
                                      headers={"Sec-Fetch-Site": site, "Sec-Fetch-Mode": mode})
                self.assertEqual(headers["Cross-Origin-Resource-Policy"], "same-site")
                self.assertEqual(headers["Referrer-Policy"], "no-referrer")
                self.assertNotIn("Python", headers["Server"])
                if not board:
                    self.assertIn(self.board_url, headers["Content-Security-Policy"])
                    self.assertNotIn("*", headers["Content-Security-Policy"])

    def test_home_counts_unread_inputs_open_todos_next_event_and_site(self):
        # Home must aggregate only this project's live, relevant content.
        empty = self.home_card()
        self.assertEqual(empty["open_todo"], 0)
        self.assertIsNone(empty["latest"])
        self.assertIsNone(empty["next_event"])
        self.assertIsNone(empty["site"])

        links = [
            {"title": "Repo", "url": "https://repo.invalid"},
            {"title": "Unsafe", "site": True, "url": "javascript:alert(1)"},
            {"title": "Live", "site": True, "url": "https://live.invalid"},
        ]
        write_json(self.project / "links.json", links)
        self.assertEqual(self.state()["links"], links)

        self.api("channel/general", {"text": "First"})
        last = self.api(
            "channel/general", {"text": "**Second**\nmessage", "by": "Bob"}
        )
        done = self.add_todo("Already finished")
        self.add_todo("Still open")
        self.api("todo/%s/done" % done["id"], {"done": True})

        today = datetime.date.today()
        past = (today - datetime.timedelta(days=10)).isoformat()
        soon = (today + datetime.timedelta(days=2)).isoformat()
        later = (today + datetime.timedelta(days=8)).isoformat()
        self.add_event("Past", past)
        self.add_event("Later", later)
        self.add_event("Soon", soon)

        card = self.home_card()
        channels = {c["name"]: c for c in card["channels"]}
        self.assertEqual(channels["general"]["count"], 2)
        self.assertEqual(channels["general"]["last"], last["at"])
        self.assertEqual(channels["claude-log"]["count"], 0)

        # Mirrors the browser's per-project, per-channel seen-count formula.
        seen = {"alpha/general": 1}
        unread = sum(
            max(0, c["count"] - seen.get("alpha/" + c["name"], 0))
            for c in card["channels"]
        )
        self.assertEqual(unread, 1)
        self.assertEqual(card["open_todo"], 1)
        self.assertEqual(card["next_event"], {
            "start": soon, "title": "Soon"
        })
        self.assertEqual(card["site"], {
            "title": "Live", "url": "https://live.invalid"
        })
        self.assertEqual(card["latest"], {
            "channel": "general",
            "at": last["at"],
            "by": "Bob",
            "text": "Second message",
        })

        beta = self.home_card("beta")
        self.assertEqual(beta["open_todo"], 0)
        self.assertIsNone(beta["latest"])
        self.assertIsNone(beta["next_event"])
        self.assertIsNone(beta["site"])

    def test_home_includes_ongoing_event_and_ignores_unmarked_site(self):
        # A multiday event remains relevant until its inclusive final day.
        today = datetime.date.today()
        start = (today - datetime.timedelta(days=1)).isoformat()
        end = (today + datetime.timedelta(days=2)).isoformat()
        self.add_event("Ongoing", start, end=end)
        write_json(self.project / "links.json", [
            {"title": "Ordinary", "url": "https://example.invalid"},
            {"site": True, "url": "file:///private"},
        ])
        card = self.home_card()
        self.assertEqual(card["next_event"], {
            "start": start, "title": "Ongoing"
        })
        self.assertIsNone(card["site"])

    def test_logo_validation_and_response_headers(self):
        # Arbitrary files and symbolic links cannot impersonate a logo.
        logo = self.project / "logo.png"
        self.refused("logo", None, "no logo")
        logo.write_bytes(b"not a PNG")
        self.refused("logo", None, "no logo")

        png = b"\x89PNG\r\n\x1a\nfixture"
        logo.write_bytes(png)
        self.assertTrue(self.state()["project"]["logo"])
        headers, data = self.api("logo", raw=True)
        self.assertEqual(data, png)
        self.assertEqual(headers.get_content_type(), "image/png")
        self.assertEqual(headers["X-Content-Type-Options"], "nosniff")

        target = self.scratch / "outside.png"
        target.write_bytes(png)
        logo.unlink()
        logo.symlink_to(target)
        self.refused("logo", None, "no logo")

    # ---- Channels and history ----

    def test_reply_to_a_reply_goes_under_the_top_message(self):
        top = self.api("channel/general", {"text": "Top message for threads", "by": "Amira"})
        r1 = self.api("channel/general", {"text": "First answer", "by": "Sam", "reply_to": top["key"]})
        r2 = self.api("channel/general", {"text": "Answer to the answer", "by": "Amira", "reply_to": r1["key"]})
        self.assertEqual(r1["thread"], top["key"])
        self.assertEqual(r2["reply_to"], top["key"])   # one level of replies: it answers the top message
        self.assertEqual(r2["thread"], top["key"])
        self.assertTrue(r2["text"].startswith("Re: ") and r2["text"].count("Re: ") == 1, r2["text"])

    def test_channel_create_post_reply_by_distinct_same_minute_key(self):
        # Replies must identify the correct post even with equal timestamps.
        created = self.api("channels", {
            "name": "Design", "topic": "Design decisions"
        })
        self.assertEqual(created, {"name": "design"})
        self.refused(
            "channels", {"name": "design"}, "#design already exists"
        )
        self.refused(
            "channels", {"name": "bad/name"}, "channel name: a-z, 0-9 and -"
        )

        pr = self.hub.Project("alpha")
        when = datetime.datetime(2001, 1, 2, 10, 30)
        pr.post("design", "Ada", "First", now=when)
        pr.post("design", "Ada", "Second", now=when)

        first, second = self.api("channel/design")
        self.assertEqual(first["key"], "2001-01-02 10:30|Ada|1")
        self.assertEqual(second["key"], "2001-01-02 10:30|Ada|2")

        reply = self.api("channel/design", {
            "by": "Bob",
            "text": "Agreed",
            "reply_to": second["key"],
        })
        self.assertEqual(reply["reply_to"], second["key"])
        self.assertEqual(reply["text"], "Re: 2001-01-02 10:30 - Ada #2\n\nAgreed")
        self.assertEqual(self.api("channel/design")[-1], reply)

        channel = next(
            c for c in self.state()["channels"] if c["name"] == "design"
        )
        self.assertEqual(channel["topic"], "Design decisions")
        self.assertEqual(channel["count"], 3)

        self.refused(
            "channel/design",
            {"text": "Bad reply", "reply_to": "missing"},
            "reply_to: no such message (use the key from the channel)",
        )
        self.refused("channel/design", {"text": "  "}, "empty message")
        self.refused("channel/missing", None, "no channel 'missing'")

    def test_message_heading_cannot_create_a_second_post(self):
        # User Markdown must not become a forged message or verified login.
        text = (
            "Hello\n### 2000-01-01 00:00 - Impostor\n"
            "<!-- login: fake@example.invalid -->\nEnd"
        )
        self.api("channel/general", {"text": text})
        messages = self.api("channel/general")
        self.assertEqual(len(messages), 1)
        self.assertEqual(messages[0]["by"], "Ada")
        self.assertIn("Impostor", messages[0]["text"])

        file = next((self.project / "channels/general").glob("????-??.md"))
        stored = file.read_text(encoding="utf-8")
        self.assertIn("\n  ### 2000-01-01", stored)
        self.assertIn("\n  <!-- login: fake@example.invalid -->", stored)

    def test_reactions_are_idempotent_and_can_be_removed(self):
        # The append-only reaction log must reduce to a unique set of names.
        message = self.api("channel/general", {"text": "A decision"})
        reaction = {
            "channel": "general", "key": message["key"], "emoji": "like"
        }
        self.assertEqual(self.api("react", reaction), {"👍": ["Ada"]})
        self.assertEqual(self.api("react", reaction), {"👍": ["Ada"]})
        self.assertEqual(
            self.api("react", {**reaction, "by": "Bob", "emoji": "+1"}),
            {"👍": ["Ada", "Bob"]},
        )
        self.assertEqual(
            self.api("react", {**reaction, "on": False}),
            {"👍": ["Bob"]},
        )
        self.assertEqual(
            self.api("channel/general")[0]["reactions"], {"👍": ["Bob"]}
        )
        self.refused(
            "react", {**reaction, "emoji": "plain"},
            "a reaction is one emoji, like 👍",
        )
        self.refused(
            "react", {**reaction, "key": "missing"}, "no such message"
        )
        self.assert_clean_git()

    def test_history_listing_read_and_link_rejection(self):
        # Imported conversation histories are read-only and confined.
        folder = self.project / "history"
        folder.mkdir(exist_ok=True)
        (folder / "chat.md").write_text("# Saved chat\n", encoding="utf-8")
        (folder / "ignore.txt").write_text("ignored", encoding="utf-8")
        outside = self.scratch / "private.md"
        outside.write_text("private", encoding="utf-8")
        (folder / "linked.md").symlink_to(outside)

        self.assertEqual(self.state()["history"], ["chat.md"])
        self.assertEqual(self.api("history", name="chat.md"), {
            "name": "chat.md", "text": "# Saved chat\n"
        })
        for name in ("linked.md", "../CLAUDE.md", str(outside), "missing.md"):
            with self.subTest(name=name):
                self.refused(
                    "history", None, "no such history file", name=name
                )

    # ---- TODO ----

    def test_todo_add_partial_edit_and_stale_revision(self):
        # Old forms must not overwrite newer editable fields.
        item = self.add_todo(
            "Write notes", who="Ada", group="Work", day="Monday",
            ref="GARDEN-7", comment="First note",
        )
        self.assertEqual(item["id"], "t1")
        self.assertFalse(item["done"])
        self.assertEqual(item["comments"][0]["text"], "First note")

        original = self.api("todo")[0]
        self.assertRegex(original["rev"], r"^[0-9a-f]{12}$")

        edited = self.api("todo/t1/edit", {
            "by": "Bob",
            "base": original["rev"],
            "who": "Bob",
            "group": "",
        })
        self.assertNotEqual(edited["rev"], original["rev"])
        self.assertEqual(edited["text"], "Write notes")
        self.assertEqual(edited["who"], "Bob")
        self.assertEqual(edited["ref"], "GARDEN-7")
        self.assertEqual(edited["day"], "Monday")
        self.assertNotIn("group", edited)
        self.assertIn("who was 'Ada'", edited["comments"][-1]["text"])
        self.assertIn("group was 'Work'", edited["comments"][-1]["text"])

        self.refused(
            "todo/t1/edit",
            {"base": original["rev"], "text": "Stale overwrite"},
            STALE_ITEM,
        )
        self.assertEqual(self.api("todo"), [edited])
        self.assert_clean_git()

    def test_todo_comments_tick_reopen_and_revision_stability(self):
        # Comments and completion should not invalidate an open text editor.
        self.add_todo()
        revision = self.api("todo")[0]["rev"]

        comment = self.api("todo/t1/comment", {
            "by": "Bob", "text": "Please review"
        })
        self.assertEqual(comment["comments"][-1]["by"], "Bob")
        self.assertEqual(comment["comments"][-1]["text"], "Please review")

        finished = self.api("todo/t1/done", {})
        self.assertTrue(finished["done"])
        self.assertEqual(finished["comments"][-1]["text"], "Ticked done.")
        self.assertEqual(self.api("todo")[0]["rev"], revision)
        self.assertEqual(self.home_card()["open_todo"], 0)

        reopened = self.api("todo/t1/done", {"done": False})
        self.assertFalse(reopened["done"])
        self.assertEqual(reopened["comments"][-1]["text"], "Reopened.")
        self.assertEqual(self.home_card()["open_todo"], 1)

        revised = self.api("todo/t1/edit", {
            "base": revision, "text": "Revised notes"
        })
        self.assertEqual(revised["text"], "Revised notes")
        self.assertEqual(len(revised["comments"]), 4)
        self.assertEqual(self.add_todo("Next")["id"], "t2")

    def test_todo_validation_does_not_mutate_existing_items(self):
        # Invalid edits and comments must leave the saved item untouched.
        self.refused("todo", {"text": " "}, "A TODO item needs text.")
        self.add_todo()
        before = self.api("todo")
        self.refused(
            "todo/t1/edit", {"text": ""}, "A TODO item needs text."
        )
        self.refused("todo/t1/comment", {"text": "  "}, "empty comment")
        self.refused("todo/t99/done", {}, "no todo t99")
        self.assertEqual(self.api("todo"), before)

    # ---- Calendar and iCalendar ----

    def test_calendar_add_edit_stale_base_and_inclusive_end(self):
        # Event IDs survive edits and all-day ICS end dates are exclusive.
        event = self.add_event(
            "Planning", "2035-05-10", end="2035-05-12", who="Everyone"
        )
        self.assertEqual(event["id"], "2035-05-10-planning")
        original = self.api("calendar")[0]
        route = "calendar/%s/edit" % event["id"]

        edited = self.api(route, {
            "base": original["rev"],
            "title": "Team planning",
            "where": "Room 1",
            "by": "Bob",
        })
        self.assertEqual(edited["id"], event["id"])
        self.assertEqual(edited["who"], "Everyone")
        self.assertEqual(edited["end"], "2035-05-12")
        self.assertIn("by Bob", edited["changed"])
        self.assertNotEqual(edited["rev"], original["rev"])

        self.refused(
            route, {"base": original["rev"], "title": "Old edit"},
            STALE_ITEM,
        )
        self.assertEqual(self.api("calendar"), [edited])

        headers, ics = self.api("calendar.ics", raw=True)
        self.assertEqual(headers.get_content_type(), "text/calendar")
        self.assertTrue(ics.startswith(b"BEGIN:VCALENDAR\r\n"))
        self.assertTrue(ics.endswith(b"END:VCALENDAR\r\n"))
        self.assertIn(b"DTSTART;VALUE=DATE:20350510\r\n", ics)
        self.assertIn(b"DTEND;VALUE=DATE:20350513\r\n", ics)
        self.assertIn(b"SUMMARY:Team planning\r\n", ics)
        self.assertIn(b"LOCATION:Room 1\r\n", ics)
        self.assertNotIn(b"SUMMARY:Planning\r\n", ics)
        self.assertEqual(
            ics, (self.project / "calendar/alpha.ics").read_bytes()
        )
        self.assert_clean_git()

    def test_calendar_meeting_duration_midnight_escape_and_default(self):
        # Meetings use floating local times and may end after midnight.
        event = self.add_event(
            "Review, phase; two",
            "2035-05-10",
            time="23:30",
            duration="90",
            where="Room, A",
            notes="ملاحظات " * 18,
        )
        self.assertEqual(event["duration"], 90)
        self.assertNotIn("end", event)

        other = self.add_event("Morning", "2035-05-10", time="09:15")
        self.assertEqual(other["duration"], 60)
        events = self.api("calendar")
        self.assertEqual([e["time"] for e in events], ["09:15", "23:30"])

        _, raw = self.api("calendar.ics", raw=True)
        self.assertIn(b"DTSTART:20350510T233000\r\n", raw)
        self.assertIn(b"DTEND:20350511T010000\r\n", raw)
        self.assertIn(b"DTEND:20350510T101500\r\n", raw)
        self.assertIn(b"SUMMARY:Review\\, phase\\; two\r\n", raw)
        self.assertIn(b"LOCATION:Room\\, A\r\n", raw)
        self.assertIn(b"\r\n ", raw)
        for line in raw.split(b"\r\n"):
            self.assertLessEqual(len(line), 75)
            line.decode("utf-8")

        changed = self.api("calendar/%s/edit" % event["id"], {
            "base": events[1]["rev"],
            "start": "2035-05-11",
            "time": "10:00",
            "duration": 45,
        })
        self.assertEqual(changed["id"], event["id"])
        self.assertEqual(changed["duration"], 45)
        _, rebuilt = self.api("calendar.ics", raw=True)
        self.assertIn(b"DTEND:20350511T104500\r\n", rebuilt)
        self.assertNotIn(b"DTSTART:20350510T233000", rebuilt)

    def test_calendar_validation_and_empty_ics(self):
        # Reject malformed dates, backward ranges and invalid meetings.
        _, initial = self.api("calendar.ics", raw=True)
        self.assertEqual(
            initial, b"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n"
        )

        valid = {"title": "Review", "start": "2035-05-10"}
        cases = [
            ({"title": ""}, "An event needs a title and dates as YYYY-MM-DD."),
            ({"start": "10/05/2035"},
             "An event needs a title and dates as YYYY-MM-DD."),
            ({"end": "2035-05-09"}, "The last day is before the first day."),
            ({"time": "24:00"}, "time: HH:MM, 24-hour, like 15:30"),
            ({"time": "9:00"}, "time: HH:MM, 24-hour, like 15:30"),
            ({"time": "10:00", "end": "2035-05-11"},
             "A meeting with a time is on one day."),
        ]
        for duration in (4, 601, -5, True, "ten"):
            cases.append((
                {"time": "10:00", "duration": duration},
                "duration: minutes, 5 to 600",
            ))

        for changes, error in cases:
            with self.subTest(changes=changes):
                self.refused("calendar", {**valid, **changes}, error)

        invalid_date = self.api(
            "calendar", {**valid, "start": "2035-02-30"}, status=400
        )
        self.assertIn("day", invalid_date["error"].lower())
        self.assertEqual(self.api("calendar"), [])
        self.assertFalse((self.project / "calendar/alpha.ics").exists())

        self.refused(
            "calendar/missing/edit", {"title": "X"}, "no such event"
        )
        self.assert_clean_git()

    def test_calendar_duplicate_titles_and_invalid_edit(self):
        # Repeated event titles need unique IDs and validation on edits.
        first = self.add_event()
        second = self.add_event()
        self.assertEqual(second["id"], first["id"] + "-2")

        before = self.api("calendar")
        self.refused(
            "calendar/%s/edit" % first["id"],
            {"time": "99:99"},
            "time: HH:MM, 24-hour, like 15:30",
        )
        self.assertEqual(self.api("calendar"), before)

    # ---- Docs, guides, uploads and path safety ----

    def test_doc_create_save_conflict_and_move(self):
        # Preserve exact nanosecond revisions and reject stale editor saves.
        old = "drafts/plan.md"
        new = "published/plan.md"
        created = self.api("doc", {
            "path": old, "text": "# Draft\r\nFirst"
        })
        self.assertEqual(created["text"], "# Draft\nFirst\n")
        self.assertIsInstance(created["mtime"], str)
        self.assertEqual(
            created["mtime"],
            str((self.project / "docs" / old).stat().st_mtime_ns),
        )
        self.assertEqual(self.api("doc", path=old), created)
        self.refused(
            "doc", {"path": old, "text": "Overwrite"},
            old + " already exists",
        )

        # Make the old revision unambiguous even on coarse filesystems.
        file = self.project / "docs" / old
        old_time = file.stat().st_mtime_ns - 5_000_000_000
        os.utime(file, ns=(old_time, old_time))
        original = self.api("doc", path=old)

        saved = self.api("doc", {
            "path": old, "text": "# Published\nSecond",
            "base_mtime": original["mtime"],
        })
        self.assertNotEqual(saved["mtime"], original["mtime"])
        self.refused(
            "doc",
            {"path": old, "text": "Stale", "base_mtime": original["mtime"]},
            STALE_DOC,
        )
        self.assertEqual(self.api("doc", path=old), saved)

        self.refused(
            "doc/move", {"from": old, "to": "README.md"},
            "README.md already exists",
        )
        moved = self.api("doc/move", {"from": old, "to": new})
        self.assertEqual(moved, {"path": new})
        self.assertEqual(self.api("doc", path=new)["text"], saved["text"])
        self.refused("doc", None, "no doc " + old, path=old)
        self.refused(
            "doc",
            {"path": old, "text": "Lost", "base_mtime": saved["mtime"]},
            old + " isn't there any more (moved or renamed). "
            "Copy your text, then make a new doc.",
        )
        self.assertFalse((self.project / "docs/drafts").exists())
        tree = {d["path"]: d["title"] for d in self.state()["docs"]}
        self.assertEqual(tree[new], "Published")
        self.assertNotIn(old, tree)
        self.assert_clean_git()

    def test_doc_paths_reject_traversal_absolute_and_links(self):
        # Validate both ends of moves as well as reads and writes.
        outside = self.scratch / "outside"
        outside.mkdir()
        secret = outside / "secret.md"
        secret.write_text("do not overwrite", encoding="utf-8")

        for path in (
            "../CLAUDE.md", str(secret), "/absolute.md",
            "a/../../escape.md", "a/b/c/d/too-deep.md", "bad.txt",
        ):
            with self.subTest(path=path):
                self.refused("doc", None, BAD_DOC_PATH, path=path)
                self.refused(
                    "doc", {"path": path, "text": "changed"}, BAD_DOC_PATH
                )
                self.refused(
                    "doc/move", {"from": "README.md", "to": path},
                    BAD_DOC_PATH,
                )

        docs = self.project / "docs"
        (docs / "linked").symlink_to(outside, target_is_directory=True)
        (docs / "alias.md").symlink_to(secret)

        for path, part in (
            ("linked/secret.md", "linked"),
            ("alias.md", "alias.md"),
        ):
            with self.subTest(path=path):
                error = part + " is a link; refusing it"
                self.refused("doc", None, error, path=path)
                self.refused("doc", {"path": path, "text": "x"}, error)

        self.refused(
            "doc/move", {"from": "README.md", "to": "linked/new.md"},
            "linked is a link; refusing it",
        )
        self.assertEqual(secret.read_text(encoding="utf-8"), "do not overwrite")
        self.assertFalse((outside / "new.md").exists())
        self.assertEqual(
            [d["path"] for d in self.state()["docs"]], ["README.md"]
        )

    def test_project_guide_uses_revision_and_rejects_links(self):
        # The AI guide needs the same lost-update protections as docs.
        old = self.api("guide")
        self.assertEqual(old["path"], "CLAUDE.md")
        self.assertIn("Alpha", old["text"])

        saved = self.api("guide", {
            "text": "# Team guide", "base_mtime": old["mtime"]
        })
        self.assertEqual(saved["text"], "# Team guide\n")
        self.assertEqual(self.api("guide"), saved)
        self.refused(
            "guide", {"text": "Stale", "base_mtime": "1"}, STALE_DOC
        )
        self.refused(
            "guide", {"text": "", "base_mtime": saved["mtime"]},
            "The guide needs text (at most 40,000 characters).",
        )

        outside = self.scratch / "guide.md"
        outside.write_text("private", encoding="utf-8")
        guide = self.project / "CLAUDE.md"
        guide.unlink()
        guide.symlink_to(outside)
        self.assertEqual(self.api("guide")["text"], "")
        self.refused(
            "guide", {"text": "Change"}, "CLAUDE.md is a link; not changed"
        )
        self.assertEqual(outside.read_text(encoding="utf-8"), "private")

    def test_upload_serve_unique_names_and_sandboxed_html(self):
        # Uploaded bytes must round-trip without permitting active HTML.
        body = "Hello, مرحبا\n".encode("utf-8")
        first = self.upload("../folder/My notes.TXT", body)
        second = self.upload("../folder/My notes.TXT", b"Second")

        self.assertRegex(
            first["name"], r"^\d{8}-\d{4}-folder-My-notes\.txt$"
        )
        self.assertNotEqual(first["name"], second["name"])
        self.assertEqual(first["size"], len(body))
        self.assertEqual(first["kind"], "text")
        self.assertIn(first, self.state()["files"])

        headers, served = self.api("file", name=first["name"], raw=True)
        self.assertEqual(served, body)
        self.assertEqual(headers.get_content_type(), "text/plain")
        self.assertEqual(headers["X-Content-Type-Options"], "nosniff")
        self.assertEqual(headers["X-Frame-Options"], "SAMEORIGIN")

        html = b"<script>alert(1)</script><p>Preview</p>"
        uploaded = self.upload("preview.html", html)
        headers, served = self.api("file", name=uploaded["name"], raw=True)
        self.assertEqual(served, html)
        self.assertEqual(headers.get_content_type(), "text/html")
        csp = headers["Content-Security-Policy"]
        self.assertIn("sandbox", csp)
        self.assertIn("default-src 'none'", csp)
        self.assertNotIn("allow-scripts", csp)

        for name, content, mime, kind in (
            ("photo.png", b"\x89PNG\r\n\x1a\n", "image/png", "image"),
            ("paper.pdf", b"%PDF-1.4\n", "application/pdf", "pdf"),
        ):
            with self.subTest(name=name):
                item = self.upload(name, content)
                self.assertEqual(item["kind"], kind)
                headers, served = self.api(
                    "file", name=item["name"], raw=True
                )
                self.assertEqual(headers.get_content_type(), mime)
                self.assertEqual(served, content)

        self.assert_clean_git()

    def test_file_validation_traversal_and_linked_files_folder(self):
        # Unsafe reads and writes must remain inside the attachment folder.
        self.refused(
            "upload", {"name": "a.txt", "data": "!not-base64!"},
            "The file didn't arrive intact; try again.",
        )
        self.refused(
            "upload", {"name": "a.txt", "data": ""}, "The file is empty."
        )
        self.refused(
            "upload", {"name": "active.svg", "data": "YQ=="},
            "Attach images (png, jpg, gif, webp), PDF, Markdown, HTML or text files.",
        )

        outside = self.scratch / "outside"
        outside.mkdir()
        secret = outside / "secret.txt"
        secret.write_bytes(b"private")

        for name in (
            "../secret.txt", str(secret), "/absolute.txt",
            "a..b.txt", "sub/path.txt", "unknown.exe", "missing.txt",
        ):
            with self.subTest(name=name):
                self.refused("file", None, "no such file", name=name)

        files = self.project / "files"
        files.mkdir()
        (files / "secret.txt").symlink_to(secret)
        (files / "broken.txt").symlink_to(outside / "missing.txt")
        for name in ("secret.txt", "broken.txt"):
            self.refused("file", None, "no such file", name=name)
        self.assertEqual(self.state()["files"], [])

        (files / "secret.txt").unlink()
        (files / "broken.txt").unlink()
        files.rmdir()
        files.symlink_to(outside, target_is_directory=True)

        error = "files folder is a link; refusing it"
        self.refused("file", None, error, name="secret.txt")
        self.refused(
            "upload", {"name": "new.txt", "data": "YQ=="}, error
        )
        self.assertEqual(self.state()["files"], [])
        self.assertEqual(list(outside.iterdir()), [secret])
        self.assertEqual(secret.read_bytes(), b"private")

    def test_linked_todo_and_calendar_are_never_followed(self):
        # A substituted storage file cannot expose or replace outside data.
        for route, rel in (
            ("todo", "todo/todo.json"),
            ("calendar", "calendar/events.json"),
        ):
            with self.subTest(route=route):
                path = self.project / rel
                outside = self.scratch / path.name
                outside.write_text("[]\n", encoding="utf-8")
                path.unlink()
                path.symlink_to(outside)
                error = path.name + " is a link; refusing it"
                self.refused(route, None, error)
                body = (
                    {"text": "Unsafe"} if route == "todo"
                    else {"title": "Unsafe", "start": "2035-05-10"}
                )
                self.refused(route, body, error)
                self.assertEqual(outside.read_text(encoding="utf-8"), "[]\n")

    # ---- Boards, search and digest ----

    def test_board_creation_listing_duplicates_and_project_isolation(self):
        # Secondary boards belong to the correct project and retain titles.
        first = self.api("boards", {"title": "Design Ideas"})
        second = self.api("boards", {"title": "Design Ideas"})
        self.assertEqual(first, {
            "name": "alpha--design-ideas", "title": "Design Ideas"
        })
        self.assertEqual(second["name"], "alpha--design-ideas-2")
        # listed in file-name order ("-2.json" sorts before ".json")
        self.assertEqual(self.state()["boards"], [
            {"name": "alpha", "title": "Main board"}, second, first
        ])
        self.assertEqual(self.state("beta")["boards"], [
            {"name": "beta", "title": "Main board"}
        ])
        self.assertEqual(
            read_json(self.data / "boards/alpha--design-ideas.json"),
            {"version": 0, "elements": []},
        )
        write_json(self.data / "boards/alpha---foreign.json", {})
        self.assertNotIn(
            "alpha---foreign", [b["name"] for b in self.state()["boards"]]
        )
        self.refused("boards", {"title": " "}, "Give the board a name.")

    def test_search_one_and_all_projects_all_content_kinds(self):
        # Search must cover messages, comments, docs, events and board text.
        self.api("channel/general", {"text": "Orchid launch"})
        self.add_todo("Prepare", comment="Orchid launch")
        self.api("doc", {"path": "plan.md", "text": "# ORCHID launch"})
        self.add_event("Orchid launch")
        self.new_board()
        self.batch({
            "op": "add", "type": "sticky", "id": "n1",
            "text": "Orchid launch",
        })
        self.api("channel/general", {"text": "Orchid launch Beta"}, p="beta")
        self.api("channel/general", {"text": "Orchid only"}, p="beta")

        hits = self.api("search", q="orchid LAUNCH")
        self.assertCountEqual(
            [h["kind"] for h in hits],
            ["message", "todo", "doc", "event", "whiteboard"],
        )
        self.assertTrue(all("project" not in h for h in hits))
        targets = {h["kind"]: h for h in hits}
        msg = targets["message"]
        self.assertEqual(msg["channel"], "general")
        self.assertEqual(self.api("channel/general")[msg["id"]]["key"], msg["key"])
        for kind in ("todo", "event"):
            self.assertEqual(targets[kind]["id"], targets[kind]["where"])
        self.assertEqual(targets["doc"]["path"], "plan.md")
        self.assertEqual(targets["whiteboard"]["id"], "n1")
        self.assertTrue(targets["whiteboard"]["board"])
        self.assertTrue(all("orchid" in h["snippet"].lower() for h in hits))
        self.assertEqual(
            [h["at"] for h in hits],
            sorted((h["at"] for h in hits), reverse=True),
        )

        all_hits = self.api("search", p="*", q="orchid launch")
        self.assertEqual(len(all_hits), 6)
        self.assertEqual(self.api("search", p="*", q="orchid launch", details="1"),
                         {"hits": all_hits, "partial": False})
        self.assertEqual(
            [h["project"] for h in all_hits].count("beta"), 1
        )
        self.assertEqual(
            self.api("search", p="*", q="orchid launch", n=2),
            all_hits[:2],
        )
        self.assertEqual(self.api("search", q=""), [])
        self.assertEqual(self.api("search", q="orchid missing"), [])

    def test_search_arabic_normalization_and_digest_channel_limit(self):
        # Arabic vowel marks should not prevent matches or damage originals.
        self.api("channel/general", {"text": "Earlier unique message"})
        self.api("channel/general", {"text": "إِدَارَة المشروع"})
        hits = self.api("search", q="اداره")
        self.assertEqual(len(hits), 1)
        self.assertIn("إِدَارَة", hits[0]["snippet"])
        start, end = hits[0]["ranges"][0]
        self.assertEqual(hits[0]["snippet"][start:end], "إِدَارَة")

        headers, body = self.api("digest.md", n=1, raw=True)
        self.assertEqual(headers.get_content_type(), "text/markdown")
        digest = body.decode("utf-8")
        self.assertIn("# Multaqa digest", digest)
        self.assertIn("إِدَارَة المشروع", digest)
        self.assertNotIn("Earlier unique message", digest)
        self.assertIn("projects/alpha/docs/README.md", digest)

    # ---- Sync and Git ----

    def test_sync_pushes_api_commits_and_external_managed_changes(self):
        # Sync must commit unsaved-on-Git team files and push API commits.
        self.add_todo("Push this")
        extra = self.project / "docs/manual.md"
        extra.write_text("# External edit\n", encoding="utf-8")
        unmanaged = self.data / "personal.txt"
        unmanaged.write_text("Leave local\n", encoding="utf-8")

        result = self.sync()
        self.assertTrue(result["ok"], result)
        self.assertIn("Up to date with GitHub.", result["message"])
        self.assertIn("personal.txt", result["message"])

        head = self.git(self.data, "rev-parse", "HEAD")
        self.assertNotEqual(head, self.initial_head)
        self.assertEqual(
            self.git(self.remote, "rev-parse", "refs/heads/main"), head
        )
        self.assertEqual(
            self.git(self.remote, "show", "main:projects/alpha/docs/manual.md"),
            "# External edit",
        )
        todos = json.loads(self.git(
            self.remote, "show", "main:projects/alpha/todo/todo.json"
        ))
        self.assertEqual(todos[0]["text"], "Push this")
        self.assertNotIn(
            "personal.txt",
            self.git(self.remote, "ls-tree", "-r", "--name-only", "main"),
        )
        self.assertTrue(unmanaged.exists())

    def test_sync_rebases_local_work_onto_second_clone_change(self):
        # Nonoverlapping local and remote commits must both survive Sync.
        peer = self.clone()
        remote_doc = peer / "projects/alpha/docs/teammate.md"
        remote_doc.write_text("# From teammate\n", encoding="utf-8")
        peer_head = self.push_peer(peer)

        self.add_todo("Local task")
        result = self.sync()
        self.assertTrue(result["ok"], result)
        self.assertEqual(
            self.api("doc", path="teammate.md")["text"], "# From teammate\n"
        )
        self.assertEqual(self.api("todo")[0]["text"], "Local task")

        self.git(self.data, "merge-base", "--is-ancestor", peer_head, "HEAD")
        self.assertEqual(
            self.git(self.remote, "rev-parse", "main"),
            self.git(self.data, "rev-parse", "HEAD"),
        )
        self.assert_clean_git()

    def check_unsafe_remote(self, rel, symlink):
        peer = self.clone()
        bad = peer / rel
        bad.parent.mkdir(parents=True, exist_ok=True)
        if symlink:
            bad.symlink_to("../../../outside.txt")
        else:
            bad.write_text("Unexpected content\n", encoding="utf-8")

        sha = self.push_peer(peer, "Unsafe remote entry")
        self.git(self.data, "fetch", "-q", "origin")
        expected = rel + (" is a link or submodule" if symlink else "")

        # Exercise the complete tree validator independently of diff checks.
        with mock.patch.dict(os.environ, self.env, clear=True):
            self.assertEqual(self.hub.data_tree_problem("HEAD"), "")
            self.assertEqual(self.hub.data_tree_problem(sha), expected)

        before = self.git(self.data, "rev-parse", "HEAD")
        result = self.sync()
        self.assertFalse(result["ok"])
        self.assertEqual(
            result["message"].splitlines()[0],
            "Team: Not synced. Check the data repo (%s). Start Claude in the app folder and point it at the data repo "
            "with git -C <data folder>." % expected,
        )
        self.assertEqual(
            result["message"].splitlines()[1],
            "Just me: Saved on this computer (this space isn't on GitHub).",
        )
        self.assertEqual(self.git(self.data, "rev-parse", "HEAD"), before)
        self.assertFalse((self.data / rel).exists())
        self.assertFalse((self.data / rel).is_symlink())
        self.assertEqual(self.git(self.remote, "rev-parse", "main"), sha)
        self.assert_clean_git()

    def test_sync_refuses_pushed_symlink(self):
        # Git's core.symlinks=false must not hide a mode-120000 tree entry.
        self.check_unsafe_remote(
            "projects/alpha/docs/linked.md", symlink=True
        )

    def test_sync_refuses_pushed_file_outside_managed_directories(self):
        # A teammate cannot distribute arbitrary code through the data repo.
        self.check_unsafe_remote("tools/unexpected.py", symlink=False)

    def test_sync_refuses_locally_committed_unmanaged_file(self):
        # Both sides of a divergent history must pass the path checks.
        (self.data / "outside.py").write_text("unexpected\n", encoding="utf-8")
        self.git(self.data, "add", "outside.py")
        self.git(self.data, "commit", "-qm", "Unexpected local file")

        result = self.sync()
        self.assertFalse(result["ok"])
        self.assertIn("(outside.py)", result["message"])
        self.assertEqual(
            self.git(self.remote, "rev-parse", "main"), self.initial_head
        )

    def test_sync_conflict_aborts_rebase_and_preserves_both_versions(self):
        # A failed rebase must not strand the next web save in a conflict.
        peer = self.clone()
        rel = "projects/alpha/docs/README.md"
        (peer / rel).write_text("# Remote version\n", encoding="utf-8")
        peer_head = self.push_peer(peer, "Remote edit")

        original = self.api("doc", path="README.md")
        self.api("doc", {
            "path": "README.md", "text": "# Local version",
            "base_mtime": original["mtime"],
        })
        local_head = self.git(self.data, "rev-parse", "HEAD")
        result = self.sync()

        self.assertFalse(result["ok"])
        self.assertTrue(
            result["message"].startswith("Team: Pull stopped on a conflict."),
            result,
        )
        self.assertEqual(self.git(self.data, "rev-parse", "HEAD"), local_head)
        self.assertEqual(self.git(self.remote, "rev-parse", "main"), peer_head)
        self.assertEqual(
            self.api("doc", path="README.md")["text"], "# Local version\n"
        )
        self.assertEqual(
            self.git(self.remote, "show", "main:" + rel), "# Remote version"
        )
        self.assert_clean_git()

        # A subsequent ordinary write must still commit successfully.
        self.add_todo("After conflict")
        self.assert_clean_git()

    def test_sync_respects_existing_operation_and_missing_remote(self):
        # A user-owned rebase must not be aborted by a new Sync request.
        marker = self.data / ".git/rebase-merge"
        marker.mkdir()
        try:
            result = self.sync()
            self.assertFalse(result["ok"])
            self.assertIn(
                "A conflict from the last Sync isn't finished.",
                result["message"],
            )
            self.assertTrue(marker.is_dir())
        finally:
            marker.rmdir()

        self.git(self.data, "remote", "remove", "origin")
        doc = self.project / "docs/local.md"
        doc.write_text("Local only\n", encoding="utf-8")
        result = self.sync()
        # Without a remote a space is a local one: everything is committed, nothing to push.
        self.assertTrue(result["ok"], result)
        self.assertIn("Team: Saved on this computer", result["message"])
        self.assertEqual(
            self.git(self.data, "show", "HEAD:projects/alpha/docs/local.md"),
            "Local only",
        )
        self.assert_clean_git()

    def test_sync_shell_wrapper_uses_the_same_temporary_repository(self):
        # The command-line Sync entry point must share the HTTP safeguards.
        doc = self.project / "docs/from-shell.md"
        doc.write_text("# Shell sync\n", encoding="utf-8")
        result = self.command("/bin/sh", self.app / "tools/sync.sh")
        self.assertIn("Up to date with GitHub.", result.stdout)
        self.assertEqual(
            self.git(
                self.remote, "show", "main:projects/alpha/docs/from-shell.md"
            ),
            "# Shell sync",
        )

        self.git(self.data, "remote", "remove", "origin")
        result = self.command(
            "/bin/sh", self.app / "tools/sync.sh", check=False
        )
        self.assertEqual(result.returncode, 0)
        self.assertIn("Team: Saved on this computer", result.stdout)
        self.assertIn("Just me: Saved on this computer", result.stdout)

    def test_commit_failure_reports_saved_but_uncommitted_content(self):
        # A Git failure must not be reported to the caller as a full save.
        lock = self.data / ".git/index.lock"
        lock.write_bytes(b"")
        try:
            result = self.api("todo", {"text": "Recoverable"}, status=500)
            self.assertIn(
                "Saved to the files, but not committed to Git",
                result["error"],
            )
            self.assertIn("git add failed:", result["error"])
        finally:
            lock.unlink()

        self.assertEqual(self.api("todo")[0]["text"], "Recoverable")
        self.assertEqual(
            self.git(self.data, "rev-parse", "HEAD"), self.initial_head
        )
        self.assertTrue(self.sync()["ok"])
        self.assert_clean_git()

    def test_about_and_update_do_not_mix_app_and_data_repositories(self):
        # The isolated app has no remote, even though its data repo does.
        about = self.api("about")
        self.assertTrue(about["can_update"])
        self.assertTrue(about["commit"])
        self.assertEqual(about["app_updates"], 0)
        self.assertIsNone(about["sync"])

        result = self.api("update", {})
        self.assertFalse(result["ok"])
        self.assertFalse(result["restarting"])
        self.assertEqual(
            result["message"], "The app folder isn't connected to GitHub."
        )
        self.assertEqual(
            self.git(self.data, "rev-parse", "HEAD"), self.initial_head
        )

    # ---- Cross-process locking ----

    def test_data_lock_is_reentrant_and_excludes_another_process(self):
        # Nested hub commits must retain the outer process's flock.
        attempt = """
            import sys
            sys.path.insert(0, "tools")
            import hub
            try:
                with hub.data_lock(timeout=0.15):
                    print("acquired")
            except hub.CommitError as exc:
                print(str(exc))
                sys.exit(7)
        """
        with self.hub.data_lock(timeout=1):
            with self.hub.data_lock(timeout=0.1):
                self.assertTrue(
                    (self.data / ".git/multaqa-write.lock").exists()
                )

            blocked = self.python(attempt, check=False, timeout=4)
            self.assertEqual(blocked.returncode, 7)
            self.assertEqual(
                blocked.stdout.strip(),
                "another save or Sync is still running; try again",
            )

        released = self.python(attempt, timeout=4)
        self.assertEqual(released.stdout.strip(), "acquired")

    def test_whiteboard_save_waits_for_shared_lock_and_reloads_new_disk_data(self):
        # A board save queued behind Sync must preserve the synced elements.
        self.new_board()
        self.assertEqual(self.board()["version"], 0)
        sent = threading.Event()
        original = self.board_file.read_bytes()

        def save():
            conn = http.client.HTTPConnection(HOST, self.board_port, timeout=6)
            try:
                body = json.dumps({"ops": [{
                    "op": "add", "type": "sticky",
                    "id": "local", "text": "Local edit",
                }]}).encode("utf-8")
                conn.request(
                    "POST", "/api/batch?b=" + self.board_name,
                    body=body,
                    headers={
                        "Content-Type": "application/json",
                        "Origin": self.board_url,
                        "X-By": "Ada",
                    },
                )
                sent.set()
                response = conn.getresponse()
                return response.status, json.loads(response.read())
            finally:
                conn.close()

        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
            with self.hub.data_lock(timeout=1):
                future = pool.submit(save)
                self.assertTrue(sent.wait(2), "Board request was not sent")
                with self.assertRaises(concurrent.futures.TimeoutError):
                    future.result(timeout=0.3)
                self.assertEqual(self.board_file.read_bytes(), original)

                # A checkout completes while the whiteboard is waiting.
                replace_json(self.board_file, {
                    "version": 12,
                    "elements": [{
                        "id": "remote", "type": "sticky",
                        "text": "From Git", "x": 20, "y": 30,
                    }],
                })

            status, result = future.result(timeout=5)

        self.assertEqual(status, 200, result)
        self.assertEqual(result["version"], 13)
        self.assertEqual(
            {e["id"] for e in self.board()["elements"]}, {"local", "remote"}
        )
        self.assertEqual(read_json(self.board_file)["version"], 13)

    # ---- Request guards and login privacy ----

    def test_both_servers_reject_wrong_host_foreign_origin_and_non_json(self):
        # Browser requests from unrelated sites must not mutate either API.
        self.new_board()
        cases = (
            (False, "state", "todo", {"text": "Should not save"}),
            (True, "board", "batch", {
                "ops": [{"op": "add", "type": "sticky"}]
            }),
        )
        for board, read_route, write_route, body in cases:
            with self.subTest(board=board):
                self.refused(
                    read_route, None, "wrong host", status=403, board=board,
                    headers={"Host": "wrong.invalid"},
                )
                self.refused(
                    write_route, body, "wrong host", status=403, board=board,
                    headers={"Host": "wrong.invalid"},
                )
                for origin in ("https://wrong.invalid", "null"):
                    with self.subTest(origin=origin):
                        self.refused(
                            write_route, body, ORIGIN_ERROR,
                            status=403, board=board, headers={"Origin": origin},
                        )
                self.refused(
                    write_route, body, CONTENT_TYPE_ERROR,
                    status=415, board=board,
                    headers={"Content-Type": "text/plain"},
                )
                self.refused(
                    write_route, body, "chunked bodies are not accepted",
                    status=400, board=board,
                    headers={"Transfer-Encoding": "chunked"},
                )

        self.assertEqual(self.api("todo"), [])
        self.assertEqual(self.board()["version"], 0)

    def test_app_refuses_write_with_missing_origin(self):
        # a write with no Origin and no X-Multaqa-Client header is refused
        self.refused(
            "todo", {"text": "No origin"}, ORIGIN_ERROR,
            status=403, headers={"Origin": None},
        )
        self.assertEqual(self.api("todo"), [])

    def test_whiteboard_refuses_write_with_missing_origin(self):
        # a write with no Origin and no X-Multaqa-Client header is refused
        self.new_board()
        self.refused(
            "batch", {"ops": [{"op": "add", "type": "sticky"}]},
            ORIGIN_ERROR, status=403, board=True, headers={"Origin": None},
        )
        self.assertEqual(self.board()["version"], 0)

    def test_request_body_and_author_validation(self):
        # Invalid JSON shapes, missing authors and large bodies are rejected.
        self.refused("todo", [], "send a JSON object")
        self.refused(
            "todo", {"text": "Anonymous"}, "say who is posting",
            headers={"X-By": None},
        )
        self.refused(
            "todo", {"text": "x" * 400_001},
            "bad or too large Content-Length",
        )
        self.refused(
            "channel/general", {"text": "x" * 20_001}, "message too long"
        )
        self.refused("unknown", None, "not found", status=404)
        self.assertEqual(self.api("todo"), [])

    def test_tailscale_listener_allowlist_and_local_login_spoofing(self):
        # Exercise the genuine guard methods without opening a tailnet port.
        result = self.python("""
            import json
            import runpy
            from types import SimpleNamespace

            outputs = []
            for path in ("server.py", "whiteboard/server.py"):
                Handler = runpy.run_path(path)["Handler"]
                host = "test.example.ts.net"
                origin = "https://" + host
                for via_ts, login in (
                    (True, ""),
                    (True, "stranger@example.invalid"),
                    (True, "ALLOWED@EXAMPLE.INVALID"),
                    (False, "stranger@example.invalid"),
                ):
                    handler = object.__new__(Handler)
                    handler.server = SimpleNamespace(
                        via_ts=via_ts,
                        ts_allow={"allowed@example.invalid"},
                        hosts={host},
                        origins={origin},
                    )
                    handler.headers = {
                        "Host": host,
                        "Origin": origin,
                        "Content-Type": "application/json",
                    }
                    if login:
                        handler.headers["Tailscale-User-Login"] = login
                    handler.command = "POST"
                    sent = []
                    handler.send = lambda status, body: sent.append(
                        [status, body]
                    )
                    accepted = handler.guard(True)
                    verified = (
                        handler.login() if accepted and hasattr(handler, "login")
                        else ""
                    )
                    outputs.append([path, via_ts, login, accepted, sent, verified])
            print(json.dumps(outputs))
        """)
        rows = json.loads(result.stdout)
        self.assertEqual(len(rows), 8)

        for path, via_ts, login, accepted, sent, verified in rows:
            with self.subTest(path=path, via_ts=via_ts, login=login):
                allowed = not via_ts or login.lower() == "allowed@example.invalid"
                self.assertEqual(accepted, allowed)
                if not allowed:
                    message = "this Tailscale account isn't on the list"
                    if path == "server.py":
                        message += " (--tailscale-allow)"
                    self.assertEqual(sent, [[403, {"error": message}]])
                else:
                    self.assertEqual(sent, [])
                expected_login = (
                    "allowed@example.invalid"
                    if path == "server.py" and via_ts and allowed else ""
                )
                self.assertEqual(verified, expected_login)

        # A forged Tailscale header on the ordinary listener has no authority.
        self.api(
            "todo", {"text": "Local"},
            headers={"Tailscale-User-Login": PRIVATE_LOGIN},
        )
        stored = read_json(self.project / "todo/todo.json")
        self.assertNotIn("login", stored[0])
        self.assertNotIn(
            "Tailscale-Login:",
            self.git(self.data, "log", "-1", "--format=%B"),
        )

    def test_stored_logins_are_removed_from_all_relevant_api_responses(self):
        # Verify redaction against real stored metadata, including comments.
        pr = self.hub.Project("alpha")
        channel_file = pr.post(
            "general", "Ada", "Private metadata example", login=PRIVATE_LOGIN
        )
        todo = pr.add_todo({
            "text": "Private metadata task", "comment": "Initial comment"
        }, "Ada", login=PRIVATE_LOGIN)
        pr.comment_todo(
            todo["id"], "Bob", "Another comment", login=EDITOR_LOGIN
        )
        event = pr.add_event({
            "title": "Private metadata event", "start": "2035-05-10"
        }, login=PRIVATE_LOGIN)
        pr.update_event(
            event["id"], {"where": "Room"}, "Bob", login=EDITOR_LOGIN
        )

        self.assertIn(
            "<!-- login: %s -->" % PRIVATE_LOGIN,
            channel_file.read_text(encoding="utf-8"),
        )
        self.assertEqual(pr.todos()[0]["login"], PRIVATE_LOGIN)
        self.assertEqual(pr.todos()[0]["comments"][1]["login"], EDITOR_LOGIN)
        self.assertEqual(pr.events()[0]["login"], PRIVATE_LOGIN)
        self.assertEqual(pr.events()[0]["changed_login"], EDITOR_LOGIN)

        for route in ("state", "home", "channel/general", "todo", "calendar"):
            with self.subTest(route=route):
                self.assert_private(self.api(route))

        self.assert_private(self.api("search", q="Private metadata"))
        self.assert_private(self.api("search", p="*", q="Private metadata"))
        self.assertEqual(self.api("search", q=PRIVATE_LOGIN), [])
        self.assertEqual(self.api("search", p="*", q=EDITOR_LOGIN), [])

        _, digest = self.api("digest.md", raw=True)
        self.assert_private(digest)

        item = self.api("todo")[0]
        self.assert_private(self.api("todo/t1/edit", {
            "base": item["rev"], "who": "Bob"
        }))
        self.assert_private(self.api("todo/t1/comment", {"text": "Local"}))
        self.assert_private(self.api("todo/t1/done", {"done": True}))

        current = self.api("calendar")[0]
        self.assert_private(self.api(
            "calendar/%s/edit" % current["id"],
            {"base": current["rev"], "title": "Updated event"},
        ))
        _, ics = self.api("calendar.ics", raw=True)
        self.assert_private(ics)

        # Redaction is a response transformation, not storage destruction.
        self.assertEqual(pr.todos()[0]["login"], PRIVATE_LOGIN)
        self.assertEqual(pr.events()[0]["login"], PRIVATE_LOGIN)

    # ---- Whiteboard ----

    def test_whiteboard_batch_add_update_delete_and_arrow_cleanup(self):
        # One batch advances one version and removes dependent arrows.
        self.new_board()
        self.assertEqual(self.board(), {
            "board": self.board_name, "version": 0, "elements": []
        })

        added = self.batch(
            {"op": "add", "element": {
                "id": "frame", "type": "frame", "text": "Ideas",
                "x": 10, "y": 10,
            }},
            {"op": "add", "id": "a", "type": "sticky",
             "text": "First", "in": "frame"},
            {"op": "add", "id": "b", "type": "rect",
             "text": "Second", "x": 700, "y": 20},
            {"op": "add", "id": "arrow", "type": "arrow",
             "from": "a", "to": "b", "label": "next"},
        )
        self.assertEqual(added, {
            "ok": True, "version": 1,
            "ids": ["frame", "a", "b", "arrow"],
        })

        first = self.api("elements/a", board=True)
        self.assertEqual(first["by"], "Ada")
        self.assertEqual((first["w"], first["h"]), (180, 180))
        self.assertGreater(first["x"], 10)
        self.assertGreater(first["y"], 10)

        _, markdown = self.api("board.md", board=True, raw=True)
        self.assertIn(b"## Frame frame", markdown)
        self.assertIn(b"a -> b", markdown)
        self.assertIn(b'"First"', markdown)

        updated = self.batch(
            {"op": "update", "id": "a",
             "set": {"text": "Changed", "color": "green"}},
            {"op": "front", "id": "a"},
            {"op": "delete", "id": "b"},
        )
        self.assertEqual(updated["version"], 2)
        self.assertEqual(updated["ids"], ["a", "b"])

        snapshot = self.board()
        self.assertEqual(
            [e["id"] for e in snapshot["elements"]], ["frame", "a"]
        )
        self.assertEqual(snapshot["elements"][-1]["text"], "Changed")
        self.assertEqual(snapshot["elements"][-1]["color"], "green")
        self.assertEqual(read_json(self.board_file), snapshot)
        self.refused(
            "elements/arrow", None, "no element arrow",
            status=404, board=True,
        )
        self.assertTrue(list(
            (self.data / "boards/.history").glob(self.board_name + "-*.json")
        ))

    def test_whiteboard_batch_validation_is_atomic(self):
        # A rejected operation must roll back all earlier ops in its batch.
        self.new_board()
        self.batch({"op": "add", "type": "sticky", "id": "a", "text": "Old"})
        before = self.board()
        disk = self.board_file.read_bytes()

        result = self.batch(
            {"op": "update", "id": "a", "set": {"text": "Lost"}},
            {"op": "add", "id": "a", "type": "rect"},
            status=400,
        )
        self.assertEqual(result, {"error": "op 1: id a already exists"})
        self.assertEqual(self.board(), before)
        self.assertEqual(self.board_file.read_bytes(), disk)

        cases = [
            ([], "ops must be a non-empty list"),
            ([{"op": "update", "id": "missing", "set": {"x": 1}}],
             "op 0: no element missing"),
            ([{"op": "add", "type": "sticky", "x": True}],
             "op 0: x must be a number"),
            ([{"op": "add", "type": "pen"}],
             "op 0: pen needs points"),
            ([{"op": "add", "type": "sticky", "extra": 1}],
             "op 0: unknown field 'extra'"),
            ([{"op": "update", "id": "a", "set": {"type": "rect"}}],
             "op 0: id and type cannot change"),
        ]
        for ops, message in cases:
            with self.subTest(ops=ops):
                self.refused(
                    "batch", {"ops": ops}, message, board=True
                )
        self.assertEqual(self.board(), before)

    def test_guarded_board_delete_refuses_changed_elements_and_new_arrows(self):
        self.new_board()
        self.batch({"op": "add", "type": "sticky", "id": "a", "x": 0, "y": 1})
        note = self.board()["elements"][0]
        delete = {"op": "delete", "id": "a", "expect": note}
        self.batch({"op": "update", "id": "a", "set": {"x": 2}})
        self.batch(delete, status=409)
        self.batch({"op": "update", "id": "a", "set": {"x": 0}},
                   {"op": "add", "type": "arrow", "from": "a", "x2": 30, "y2": 32})
        self.batch(delete, status=409)
        self.assertEqual(len(self.board()["elements"]), 2)

    def test_whiteboard_expect_conflict_returns_current_or_deleted_element(self):
        # Stale edits must not overwrite another person's text or resurrect it.
        self.new_board()
        self.batch({"op": "add", "type": "sticky", "id": "a", "text": "Old"})

        self.batch({
            "op": "update", "id": "a",
            "expect": {"text": "Old"}, "set": {"text": "New"},
        })
        current = self.api("elements/a", board=True)
        version = self.board()["version"]

        stale = self.batch(
            {"op": "add", "type": "rect", "id": "rollback"},
            {"op": "update", "id": "a",
             "expect": {"text": "Old"}, "set": {"text": "Stale"}},
            status=409,
        )
        self.assertEqual(stale, {
            "error": "someone changed this text while you were editing it",
            "conflict": True,
            "element": current,
        })
        self.assertEqual(self.board()["version"], version)
        self.assertEqual(self.board()["elements"], [current])

        self.batch({"op": "delete", "id": "a"})
        before = self.board()
        deleted = self.batch({
            "op": "update", "id": "a",
            "expect": {"text": "New"}, "set": {"text": "Bring back"},
        }, status=409)
        self.assertEqual(deleted, {
            "error": "someone deleted this while you were editing it",
            "conflict": True,
            "element": None,
        })
        self.assertEqual(self.board(), before)
        self.assertEqual(self.board()["elements"], [])

    def test_whiteboard_element_routes_patch_delete_and_order(self):
        # Individual element routes must use the same persistence logic.
        self.new_board()
        result = self.api("elements", {
            "elements": [
                {"type": "text", "text": "One", "color": "blue"},
                {"type": "ellipse", "text": "Two"},
            ]
        }, board=True)
        self.assertEqual(result["ids"], ["e1", "e2"])

        self.api(
            "elements/e1", {"text": "Edited", "color": None},
            method="PATCH", board=True,
        )
        item = self.api("elements/e1", board=True)
        self.assertEqual(item["text"], "Edited")
        self.assertNotIn("color", item)

        self.batch({"op": "back", "id": "e2"})
        self.assertEqual(
            [e["id"] for e in self.board()["elements"]], ["e2", "e1"]
        )
        self.api("elements/e1", method="DELETE", board=True)
        self.refused(
            "elements/e1", None, "no element e1", status=404, board=True
        )
        self.assertEqual(len(self.board()["elements"]), 1)

    def test_whiteboard_refuses_unknown_invalid_and_linked_board_files(self):
        # GET and save must both refuse links to files outside boards/.
        self.refused(
            "board", None, "no project owns this board (make one in Multaqa first)",
            board=True, b="missing-board",
        )
        self.refused(
            "board", None, "no such board (make one in Multaqa first)",
            board=True, b="alpha--missing",
        )
        self.refused(
            "board", None, "board name: letters, digits, _ . : -",
            board=True, b="../outside",
        )

        outside = self.scratch / "outside.json"
        write_json(outside, {
            "version": 15,
            "elements": [{"id": "private", "type": "sticky", "text": "Secret"}],
        })
        before = outside.read_bytes()
        self.board_file.symlink_to(outside)
        error = "this board's file is a link; refusing it"
        self.refused("board", None, error, board=True)
        self.refused(
            "batch", {"ops": [{"op": "add", "type": "sticky"}]},
            error, board=True,
        )
        self.assertEqual(outside.read_bytes(), before)
        self.assertNotIn(
            self.board_name, [b["name"] for b in self.state()["boards"]]
        )

    def test_whiteboard_reloads_external_file_on_next_read(self):
        # A Sync checkout with a lower version must still replace cached data.
        self.new_board()
        self.batch({"op": "add", "id": "old", "type": "sticky"})
        self.assertEqual(self.board()["version"], 1)

        replace_json(self.board_file, {
            "version": 0,
            "elements": [{
                "id": "fromgit", "type": "sticky", "text": "Reloaded"
            }],
        })
        reloaded = self.board()
        self.assertEqual(reloaded["version"], 0)
        self.assertEqual(
            [e["id"] for e in reloaded["elements"]], ["fromgit"]
        )
        self.assertEqual(reloaded["elements"][0]["text"], "Reloaded")

        self.batch({"op": "add", "id": "after", "type": "text"})
        self.assertEqual(
            [e["id"] for e in read_json(self.board_file)["elements"]],
            ["fromgit", "after"],
        )

    def open_events(self):
        url = self.board_url + "/api/events?" + urllib.parse.urlencode({
            "b": self.board_name
        })
        stream = self.opener.open(url, timeout=8)
        self.assertEqual(stream.status, 200)
        self.assertEqual(
            stream.headers.get_content_type(), "text/event-stream"
        )
        return stream

    def next_event(self, stream, timeout=8):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            line = stream.readline()
            if not line:
                self.fail("SSE connection ended before the expected event")
            if line.startswith(b"data: "):
                return json.loads(line[6:])
        self.fail("Timed out waiting for a whiteboard SSE event")

    def test_whiteboard_subscribers_receive_edits_and_passive_disk_sync(self):
        # Existing SSE subscribers must survive the cached Board replacement.
        self.new_board()
        with self.open_events() as first, self.open_events() as second:
            for stream in (first, second):
                self.assertEqual(
                    self.next_event(stream), {"hello": True, "version": 0}
                )

            self.batch(
                {"op": "add", "id": "local", "type": "sticky"},
                headers={"X-Client": "browser-1", "X-By": "Bob"},
            )
            for stream in (first, second):
                self.assertEqual(self.next_event(stream), {
                    "version": 1, "client": "browser-1",
                    "by": "Bob", "ids": ["local"],
                })

            replace_json(self.board_file, {
                "version": 42,
                "elements": [{
                    "type": "text", "id": "remote", "text": "From sync"
                }],
            })

            # Deliberately issue no GET here. The server's five-second SSE
            # heartbeat must discover the checkout and notify both clients.
            for stream in (first, second):
                self.assertEqual(self.next_event(stream), {
                    "version": 42, "client": "sync", "by": "sync", "ids": []
                })

            self.assertEqual(self.board()["elements"][0]["text"], "From sync")

            self.batch({
                "op": "update", "id": "remote", "set": {"text": "After sync"}
            })
            for stream in (first, second):
                event = self.next_event(stream)
                self.assertEqual(event["version"], 43)
                self.assertEqual(event["ids"], ["remote"])

    # ---- Ask AI ----

    def ask(self, project="alpha", **fields):
        headers, body = self.api(
            "ask", {"message": "What is open?", **fields}, raw=True, p=project
        )
        self.assertEqual(headers.get_content_type(), "application/x-ndjson")
        return [json.loads(line) for line in body.splitlines() if line]

    def test_chat_resume_is_bound_to_verified_login_or_local_computer(self):
        import re
        def turn(login, session=None):
            events = []
            self.ai.run("hello", "Sam", "Alpha", "alpha", "", "", session, self.app_url, events.append, login=login)
            return events[0]

        with mock.patch.dict(os.environ, self.env, clear=True), mock.patch.dict(sys.modules, hub=self.hub):
            folder = self.home / ".claude/projects" / re.sub(r"[^A-Za-z0-9]", "-", str(self.ai.WORK))
            folder.mkdir(parents=True, exist_ok=True)
            for owner in ("", PRIVATE_LOGIN):
                sid = turn(owner)["session"]
                (folder / (sid + ".jsonl")).touch()
                self.assertEqual(turn(owner, sid)["session"], sid)
                for other in {"", PRIVATE_LOGIN, EDITOR_LOGIN} - {owner}:
                    self.assertEqual(turn(other, sid)["t"], "error")
                self.assertNotIn(PRIVATE_LOGIN, json.dumps(turn(EDITOR_LOGIN, sid)))

    def test_ai_model_picker_default_and_invalid_model_fallback(self):
        # The model picker must never turn arbitrary input into CLI options.
        self.assertEqual(self.ai.MODELS, {
            "sonnet": "Sonnet", "opus": "Opus"
        })

        for supplied, expected in (
            ("sonnet", "sonnet"),
            ("opus", "opus"),
            ("invalid-model", "sonnet"),
            ("--dangerous-option", "sonnet"),
            (None, "sonnet"),
        ):
            with self.subTest(model=supplied):
                events = self.ask(model=supplied)
                self.assertEqual(
                    [e["t"] for e in events],
                    ["start", "delta", "text", "tool", "tool_done", "done"],
                )
                report = json.loads(events[2]["text"])
                self.assertEqual(report["model"], expected)
                self.assertEqual(events[0]["session"], events[-1]["session"])
                self.assertFalse(events[-1]["error"])

    def test_ai_configured_default_is_used_for_unknown_model(self):
        # An invalid UI selection must fall back to MULTAQA_AI_MODEL.
        with mock.patch.dict(os.environ, {
            **self.env, "MULTAQA_AI_MODEL": "opus"
        }, clear=True):
            self.assertEqual(self.ai.claude_path(), str(self.bin / "claude"))
            events = []
            self.ai.run(
                "Question", "Ada", "Alpha", "alpha", "", "",
                None, self.app_url, events.append, model="unknown",
            )

        report = json.loads(next(e["text"] for e in events if e["t"] == "text"))
        self.assertEqual(report["model"], "opus")

    def test_ask_ai_context_images_stream_and_tool_restrictions(self):
        # Verify the real subprocess boundary, context and streamed events.
        self.add_todo("Review release")
        self.api("doc", {"path": "notes.md", "text": "# Open document"})
        picture = b"\x89PNG\r\n\x1a\nfixture"
        image = self.upload("picture.png", picture)
        attachment = self.upload("other.txt", b"Ignore this attachment")

        events = self.ask(
            page="Docs", page_path="notes.md", model="opus",
            images=[image["name"], attachment["name"], "../secret.png"],
            session="not-a-uuid",
        )
        by_type = {e["t"]: e for e in events}
        report = json.loads(by_type["text"]["text"])

        self.assertEqual(report["model"], "opus")
        self.assertEqual(report["tools"], "")
        self.assertEqual(report["permission"], "dontAsk")
        self.assertEqual(report["settings"], "")
        self.assertTrue(report["strict"])
        self.assertEqual(report["inherited"], [])

        config = report["mcp"]["mcpServers"]["multaqa"]
        self.assertEqual(config["env"]["MULTAQA_URL"], self.app_url)
        self.assertEqual(config["env"]["MULTAQA_PROJECT"], "alpha")
        self.assertEqual(config["env"]["MULTAQA_NAME"], "Claude (for Ada)")
        allowed = set(config["env"]["MULTAQA_TOOLS"].split(","))
        self.assertEqual(allowed, set(self.ai.ALLOWED))
        self.assertFalse(
            {"sync", "create_project", "update_project_guide"} & allowed
        )
        self.assertEqual(
            set(report["allowed"]),
            {"mcp__multaqa__" + name for name in allowed},
        )

        content = report["content"]
        self.assertEqual(len(content), 2)
        self.assertIn("Review release", content[0]["text"])
        self.assertIn("# Open document", content[0]["text"])
        self.assertIn("rev: " + self.api("doc", path="notes.md")["mtime"], content[0]["text"])
        self.assertIn("Ada asks:\nWhat is open?", content[0]["text"])
        self.assertIn("<multaqa-data-", content[0]["text"])
        self.assertEqual(content[1]["type"], "image")
        self.assertEqual(content[1]["source"]["media_type"], "image/png")
        self.assertEqual(
            base64.b64decode(content[1]["source"]["data"]), picture
        )

        self.assertEqual(by_type["delta"]["text"], "Working")
        self.assertEqual(by_type["tool"]["name"], "post_message")
        self.assertNotIn("secret", by_type["tool"]["input"])
        self.assertTrue(by_type["tool_done"]["ok"])
        self.assertTrue(by_type["done"]["changed"])
        self.assertFalse(by_type["done"]["error"])

    def test_ask_ai_empty_disabled_and_busy_errors(self):
        # Rejected AI runs must not launch a real external process.
        self.assertEqual(self.ask(message="  "), [
            {"t": "error", "text": "Type a message first."}
        ])

        with mock.patch.dict(os.environ, {
            **self.env, "MULTAQA_NO_AI": "1"
        }, clear=True):
            events = []
            self.ai.run(
                "Question", "Ada", "Alpha", "alpha", "", "",
                None, self.app_url, events.append,
            )
            self.assertEqual(events, [{
                "t": "error",
                "text": "Claude Code isn't installed on the computer running Multaqa.",
            }])

        with mock.patch.dict(os.environ, self.env, clear=True):
            events = []
            with self.ai.RUN_LOCK:
                self.ai.run(
                    "Question", "Ada", "Alpha", "alpha", "", "",
                    None, self.app_url, events.append,
                )
            self.assertEqual(events, [{
                "t": "error",
                "text": (
                    "The AI is busy with another request on this computer. "
                    "Try again in a moment."
                ),
            }])

    # ---- MCP over stdio ----

    def mcp(self, requests, allowed=None, extra_env=None):
        env = {
            "MULTAQA_URL": self.app_url,
            "MULTAQA_NAME": "Test assistant",
            "MULTAQA_PROJECT": "alpha",
        }
        if allowed is not None:
            env["MULTAQA_TOOLS"] = allowed
        env.update(extra_env or {})

        lines = "".join(json.dumps(r) + "\n" for r in requests)
        result = self.command(
            PYTHON, "-B", self.app / "tools/mcp_server.py",
            env=env, stdin=lines,
        )
        replies = [
            json.loads(line) for line in result.stdout.splitlines() if line
        ]
        self.assertEqual(
            len(replies), sum("id" in request for request in requests)
        )
        for reply in replies:
            self.assertEqual(reply["jsonrpc"], "2.0")
        return {reply["id"]: reply for reply in replies}

    @staticmethod
    def rpc(mid, method, **params):
        return {
            "jsonrpc": "2.0", "id": mid, "method": method, "params": params
        }

    def test_mcp_handshake_tool_inventory_and_no_delete_tools(self):
        # The public MCP inventory must contain only the intended operations.
        replies = self.mcp([
            self.rpc(1, "initialize"),
            {"jsonrpc": "2.0", "method": "notifications/initialized"},
            self.rpc(2, "ping"),
            self.rpc(3, "tools/list"),
        ])
        self.assertEqual(
            replies[1]["result"]["serverInfo"]["name"], "multaqa"
        )
        self.assertEqual(
            replies[1]["result"]["protocolVersion"], "2025-06-18"
        )
        self.assertEqual(replies[2]["result"], {})

        specs = replies[3]["result"]["tools"]
        names = {tool["name"] for tool in specs}
        expected = set("""
            list_projects catch_up search read_project_guide
            update_project_guide list_channels read_channel post_message
            react create_channel list_todo add_todo edit_todo comment_todo
            set_todo_done list_events schedule_meeting add_event edit_event
            list_docs read_doc create_doc append_to_doc edit_doc rewrite_doc
            list_sheets read_sheet create_sheet edit_sheet
            list_whiteboards read_whiteboard create_whiteboard
            add_to_whiteboard edit_whiteboard_item create_project list_spaces sync
        """.split())
        self.assertEqual(names, expected)
        self.assertEqual(len(names), len(specs))
        self.assertFalse(any(
            word in name for name in names
            for word in ("delete", "remove", "erase", "destroy")
        ))
        for spec in specs:
            self.assertEqual(spec["inputSchema"]["type"], "object")
            self.assertFalse(spec["inputSchema"]["additionalProperties"])

    def test_mcp_allowlist_restricts_both_listing_and_execution(self):
        # Hiding a tool from discovery must also prevent direct invocation.
        replies = self.mcp([
            self.rpc(1, "tools/list"),
            self.rpc(2, "tools/call", name="add_todo",
                     arguments={"text": "Forbidden"}),
            self.rpc(3, "tools/call", name="list_projects", arguments={}),
            self.rpc(4, "tools/call", name="delete_doc",
                     arguments={"path": "README.md"}),
        ], allowed=" list_projects, search, nonexistent, search ")

        self.assertEqual(
            {t["name"] for t in replies[1]["result"]["tools"]},
            {"list_projects", "search"},
        )
        self.assertEqual(replies[2]["error"], {
            "code": -32602, "message": "no tool add_todo"
        })
        self.assertEqual(replies[4]["error"], {
            "code": -32602, "message": "no tool delete_doc"
        })
        projects = json.loads(replies[3]["result"]["content"][0]["text"])
        self.assertEqual([p["slug"] for p in projects], ["alpha", "beta", "secret"])
        self.assertEqual(self.api("todo"), [])

    def test_mcp_allowed_writes_and_atomic_document_edits(self):
        # MCP must preserve author identity and reject partially valid edits.
        self.api("doc", {"path": "notes.md", "text": "One Two Two"})
        replies = self.mcp([
            self.rpc(1, "tools/call", name="post_message",
                     arguments={"channel": "general", "text": "From MCP"}),
            self.rpc(2, "tools/call", name="edit_doc", arguments={
                "path": "notes.md",
                "edits": [
                    {"find": "One", "replace": "Changed"},
                    {"find": "Two", "replace": "Ambiguous"},
                ],
            }),
            self.rpc(3, "tools/call", name="read_doc",
                     arguments={"path": "notes.md"}),
            self.rpc(4, "tools/call", name="edit_doc", arguments={
                "path": "notes.md",
                "edits": [{"find": "One", "replace": "First"}],
            }),
        ], allowed="post_message,edit_doc,read_doc")

        self.assertIn(
            "Posted in #general", replies[1]["result"]["content"][0]["text"]
        )
        message = self.api("channel/general")[0]
        self.assertEqual(message["by"], "Test assistant")
        self.assertEqual(message["text"], "From MCP")

        self.assertTrue(replies[2]["result"]["isError"])
        self.assertIn(
            "appears 2 times", replies[2]["result"]["content"][0]["text"]
        )
        self.assertIn(
            "One Two Two", replies[3]["result"]["content"][0]["text"]
        )
        self.assertNotIn("isError", replies[4]["result"])
        self.assertEqual(
            self.api("doc", path="notes.md")["text"], "First Two Two\n"
        )

    def test_mcp_requires_the_revision_from_the_read(self):
        def call(tool, **args):
            return self.mcp([self.rpc(1, "tools/call", name=tool, arguments=args)])[1]["result"]

        doc = self.api("doc", {"path": "notes.md", "text": "Original"})
        self.add_todo()
        self.add_event()
        todo, event = self.api("todo")[0], self.api("calendar")[0]
        for reader, writer, params, edit, rev in [
            ("read_doc", "rewrite_doc", {"path": "notes.md"}, {"text": "New"}, doc["mtime"]),
            ("read_project_guide", "update_project_guide", {}, {"text": "New guide"}, self.api("guide")["mtime"]),
            ("list_todo", "edit_todo", {}, {"id": todo["id"], "text": "New"}, todo["rev"]),
            ("list_events", "edit_event", {}, {"id": event["id"], "title": "New"}, event["rev"]),
        ]:
            with self.subTest(tool=writer):
                self.assertIn("rev: " + rev, call(reader, **params)["content"][0]["text"])
                self.assertIn(reader, call(writer, **params, **edit)["content"][0]["text"])
                self.assertNotIn("isError", call(writer, **params, **edit, base=rev))
                refused = call(writer, **params, **edit, base=rev)
                self.assertTrue(refused["isError"])
                self.assertIn(reader, refused["content"][0]["text"])

        self.new_board()
        self.batch({"op": "add", "type": "sticky", "id": "a", "text": "Old", "x": 0, "y": 0})
        data = call("read_whiteboard", board=self.board_name)["content"][0]["text"]
        expected = json.loads(data[data.index("{"):])["elements"][0]["expect"]
        edit = dict(board=self.board_name, id="a", changes={"text": "Mine", "x": 3})
        self.assertTrue(call("edit_whiteboard_item", **edit, expect={"text": "Old"})["isError"])
        self.assertNotIn("isError", call("edit_whiteboard_item", **edit, expect=expected))
        edit["changes"] = {"x": 9}
        self.assertTrue(call("edit_whiteboard_item", **edit, expect=expected)["isError"])
        self.assertEqual(self.board()["elements"][0]["x"], 3)

    # ---- Standalone setup and posting tools ----

    def test_setup_data_clones_only_into_explicit_temporary_location(self):
        # Custom setup paths must resolve independently of the app checkout.
        isolated = self.scratch / "setup-app"
        tools = isolated / "tools"
        tools.mkdir(parents=True)
        shutil.copy2(self.app / "tools/setup.py", tools / "setup.py")
        destination = self.scratch / "configured-data"

        args = (
            PYTHON, "-B", tools / "setup.py", "data",
            self.remote, "--path", destination,
        )
        result = self.command(*args, cwd=isolated)
        self.assertIn("Cloned the data into", result.stdout)
        self.assertEqual(
            (isolated / "local/data-path").read_text(encoding="utf-8").strip(),
            str(destination.resolve()),
        )
        self.assertEqual(
            self.git(destination, "config", "core.symlinks"), "false"
        )
        self.assertTrue((destination / "projects/alpha/project.json").is_file())

        again = self.command(*args, cwd=isolated)
        self.assertIn("Already there:", again.stdout)

        occupied = self.scratch / "occupied"
        occupied.mkdir()
        (occupied / "keep.txt").write_text("keep", encoding="utf-8")
        refused = self.command(
            PYTHON, "-B", tools / "setup.py", "data", self.remote,
            "--path", occupied, cwd=isolated, check=False,
        )
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("exists and isn't empty", refused.stderr)
        self.assertEqual(
            (occupied / "keep.txt").read_text(encoding="utf-8"), "keep"
        )

    def test_setup_phone_plan_and_port_collision_without_tailscale(self):
        # Planning must not invoke Tailscale or overwrite another service.
        setup = load_module(
            "multaqa_test_setup", self.app / "tools/setup.py"
        )
        info = {
            "name": "fixture.example.ts.net",
            "login": "User@example.invalid",
            "https": True,
            "serve": "",
        }

        from types import SimpleNamespace
        import contextlib
        import io

        args = SimpleNamespace(allow="", port=8460, apply=False)
        output = io.StringIO()
        with mock.patch.object(
            setup, "ts_info", return_value=("fake-tailscale", info)
        ), mock.patch.object(
            setup, "run", side_effect=AssertionError("Unexpected command")
        ), contextlib.redirect_stdout(output):
            setup.phone(args)

        plan = output.getvalue()
        self.assertIn("user@example.invalid", plan)
        self.assertIn("--https=8460", plan)
        self.assertIn("--https=8461", plan)
        self.assertIn("http://127.0.0.1:8786", plan)
        self.assertIn("http://127.0.0.1:8787", plan)
        self.assertIn("Nothing changed.", plan)

        info["serve"] = (
            "https://fixture.example.ts.net:8460\n"
            "|-- / proxy http://127.0.0.1:9999\n"
        )
        with mock.patch.object(
            setup, "ts_info", return_value=("fake-tailscale", info)
        ), mock.patch.object(
            setup, "run", side_effect=AssertionError("Unexpected command")
        ):
            with self.assertRaisesRegex(SystemExit, "port 8460 is already used"):
                setup.phone(args)

    def test_post_cli_writes_and_commits_only_to_separate_data_repo(self):
        # Check actual side effects independently of the known print failure.
        separate = self.clone("separate-data")
        before = self.git(separate, "rev-parse", "HEAD")
        result = self.command(
            PYTHON, "-B", self.app / "tools/post.py",
            "general", "--project", "alpha", "--by", "CLI author", "--commit",
            stdin="Message from stdin\n",
            env={"MULTAQA_DATA": separate, "MULTAQA_SPACES": ""},
            check=False,
        )

        files = list(
            (separate / "projects/alpha/channels/general").glob("????-??.md")
        )
        self.assertEqual(len(files), 1, result.stderr)
        saved = files[0].read_text(encoding="utf-8")
        self.assertIn(" - CLI author\n", saved)
        self.assertIn("Message from stdin\n", saved)
        self.assertNotEqual(self.git(separate, "rev-parse", "HEAD"), before)
        self.assertEqual(
            self.git(separate, "log", "-1", "--format=%s"),
            "alpha/general: message from CLI author",
        )
        self.assertEqual(self.git(separate, "status", "--porcelain"), "")
        self.assertEqual(self.api("channel/general"), [])
        self.assertEqual(
            self.git(self.data, "rev-parse", "HEAD"), self.initial_head
        )

        self.assertEqual(result.returncode, 0, result.stderr)

    def test_post_cli_reports_success_for_external_data_folder(self):
        # Regression: the path is shown relative to the data folder, not the app folder.
        separate = self.clone("external-data")
        result = self.command(
            PYTHON, "-B", self.app / "tools/post.py",
            "general", "A positional message",
            "--project", "alpha", "--by", "CLI author",
            env={"MULTAQA_DATA": separate, "MULTAQA_SPACES": ""},
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("posted to", result.stdout)
        self.assertIn("projects/alpha/channels/general/", result.stdout)

    def test_post_cli_rejects_unknown_project_and_channel(self):
        # A bad CLI invocation must not create an unintended destination.
        separate = self.clone("cli-errors")
        for project, channel, error in (
            ("missing", "general", "no project 'missing'"),
            ("alpha", "missing", "no channel 'missing'"),
        ):
            with self.subTest(project=project, channel=channel):
                result = self.command(
                    PYTHON, "-B", self.app / "tools/post.py",
                    channel, "--project", project, "--by", "Ada",
                    stdin="Do not save",
                    env={"MULTAQA_DATA": separate, "MULTAQA_SPACES": ""},
                    check=False,
                )
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(error, result.stderr)

        self.assertEqual(self.git(separate, "status", "--porcelain"), "")

    # ---- Spaces (several data repos on one computer) ----

    def test_spaces_api_lists_both_spaces_with_projects_and_visibility(self):
        spaces = self.api("spaces")
        self.assertEqual([s["id"] for s in spaces[:2]], ["team", "mine"])
        team, mine = spaces[0], spaces[1]
        self.assertEqual(team["projects"], ["alpha", "beta"])
        self.assertEqual(mine["projects"], ["secret"])
        self.assertFalse(team["local_only"])
        self.assertTrue(mine["local_only"])
        # A remote that is not on GitHub: nobody can be named (never "only you"); a local space: nobody else.
        self.assertIsNone(team["members"])
        self.assertEqual(mine["members"], [])
        self.assertEqual(team["github"], "")

    def test_project_goes_to_the_chosen_space_and_commits_there_only(self):
        made = self.api("projects", {"name": "Diary", "slug": "diary", "space": "mine"})
        self.assertEqual((made["space"], made["local_only"]), ("mine", True))
        self.assertTrue((self.mine / "projects/diary/project.json").is_file())
        self.assertTrue((self.mine / "boards/diary.json").is_file())
        self.assertFalse((self.data / "projects/diary").exists())
        self.assertIn("projects: add diary", self.git(self.mine, "log", "-1", "--format=%s"))
        self.assertEqual(self.git(self.data, "rev-parse", "HEAD"), self.initial_head)

        default = self.api("projects", {"name": "Plans", "slug": "plans"})
        self.assertEqual(default["space"], "team")   # the first space is the default
        self.refused("projects", {"name": "X", "slug": "diary", "space": "team"},
                     "project diary already exists")
        self.refused("projects", {"name": "X", "slug": "nospace", "space": "nope"}, "no space 'nope'")

    def test_every_project_api_works_in_the_local_space(self):
        # Same API, other repo: the project's own space receives each commit.
        todo = self.api("todo", {"text": "Private task"}, p="secret")
        self.api("channel/general", {"text": "Private words"}, p="secret")
        self.api("doc", {"path": "notes.md", "text": "# Mine"}, p="secret")
        self.api("calendar", {"title": "Dentist", "start": "2035-05-10"}, p="secret")
        self.upload_to("secret", "a.txt", b"hi")
        self.assertEqual(self.api("todo", p="secret")[0]["id"], todo["id"])
        log = self.git(self.mine, "log", "--format=%s")
        for part in ("secret/todo", "secret/general", "secret/docs", "secret/calendar", "secret/files"):
            self.assertIn(part, log)
        self.assertEqual(self.git(self.mine, "status", "--porcelain"), "")
        self.assertEqual(self.git(self.data, "rev-parse", "HEAD"), self.initial_head)
        self.assertEqual(self.git(self.data, "status", "--porcelain"), "")
        self.assertTrue((self.mine / "projects/secret/calendar/secret.ics").is_file())

    def upload_to(self, slug, name, data):
        return self.api("upload", {"name": name, "data": base64.b64encode(data).decode("ascii")}, p=slug)

    def test_home_has_a_card_per_project_across_spaces(self):
        cards = {c["slug"]: c for c in self.api("home")}
        self.assertEqual(set(cards), {"alpha", "beta", "secret"})
        self.assertEqual(cards["secret"]["space"], "mine")
        self.assertTrue(cards["secret"]["local_only"])
        self.assertEqual(cards["alpha"]["space_name"], "Team")

    def test_sync_reports_each_space_and_keeps_private_data_out_of_the_remote(self):
        self.api("todo", {"text": "Shared task"}, p="alpha")
        self.api("todo", {"text": "Private task"}, p="secret")
        result = self.sync()
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["message"].splitlines(), [
            "Team: Up to date with GitHub.",
            "Just me: Saved on this computer (this space isn't on GitHub).",
        ])
        tree = self.git(self.remote, "ls-tree", "-r", "--name-only", "main")
        self.assertIn("projects/alpha/todo/todo.json", tree)
        self.assertNotIn("secret", tree)
        self.assertEqual(self.git(self.remote, "rev-parse", "main"), self.git(self.data, "rev-parse", "HEAD"))

    def test_a_failing_space_fails_the_whole_sync_but_not_the_other_space(self):
        (self.data / ".git/rebase-merge").mkdir()
        self.api("todo", {"text": "Private task"}, p="secret")
        result = self.sync()
        self.assertFalse(result["ok"])
        self.assertIn("Team: A conflict from the last Sync isn't finished.", result["message"])
        last = self.api("about")["last_sync"]
        self.assertFalse(last["ok"])
        self.assertEqual(last["message"], result["message"])
        self.assertIn("Just me: Saved on this computer", result["message"])

    def test_whiteboard_of_a_local_project_is_saved_in_its_space(self):
        done = self.api("batch", {"ops": [{"op": "add", "type": "sticky", "id": "n1", "text": "hi"}]},
                        board=True, b="secret")
        self.assertEqual(done["version"], 1)
        self.assertIn('"n1"', (self.mine / "boards/secret.json").read_text())
        self.assertFalse((self.data / "boards/secret.json").exists())
        self.assertEqual(self.api("board", board=True, b="secret")["elements"][0]["id"], "n1")
        self.assertEqual(self.api("board", board=True, b="alpha")["elements"], [])
        both = self.api("boards", {"title": "Plan"}, p="secret")
        self.assertEqual(both["name"], "secret--plan")
        self.assertTrue((self.mine / "boards/secret--plan.json").is_file())
        self.assertEqual(self.api("board", board=True, b="secret--plan")["version"], 0)

    def test_digest_of_one_project_names_only_its_own_space(self):
        _, body = self.api("digest.md", raw=True, p="secret")
        text = body.decode("utf-8")
        self.assertIn("(secret)", text)
        self.assertNotIn("alpha", text)
        _, body = self.api("digest.md", raw=True, p="alpha")
        self.assertNotIn("secret", body.decode("utf-8"))

    def test_search_all_projects_covers_every_space(self):
        self.api("channel/general", {"text": "pineapple plan"}, p="secret")
        self.api("channel/general", {"text": "pineapple pizza"}, p="alpha")
        hits = self.api("search", p="*", q="pineapple")
        self.assertEqual(sorted(h["project"] for h in hits), ["alpha", "secret"])

    def test_ask_ai_is_pinned_to_the_space_of_its_project(self):
        for slug, only in (("alpha", {"alpha", "beta"}), ("secret", {"secret"})):
            events = self.ask(project=slug)
            report = json.loads(next(e for e in events if e["t"] == "text")["text"])
            env = report["mcp"]["mcpServers"]["multaqa"]["env"]
            self.assertEqual(env["MULTAQA_PROJECT"], slug)
            self.assertEqual(set(env["MULTAQA_ONLY_PROJECTS"].split(",")), only)

    def test_mcp_cannot_leave_its_space_when_pinned(self):
        replies = self.mcp([
            self.rpc(1, "tools/call", name="search", arguments={"project": "*", "query": "x"}),
            self.rpc(2, "tools/call", name="read_channel", arguments={"project": "secret", "channel": "general"}),
            self.rpc(3, "tools/call", name="list_projects", arguments={}),
            self.rpc(4, "tools/call", name="read_whiteboard", arguments={"board": "secret"}),
            self.rpc(5, "tools/call", name="read_channel", arguments={"project": "alpha", "channel": "general"}),
        ], extra_env={"MULTAQA_ONLY_PROJECTS": "alpha,beta"})
        for i in (1, 2, 4):
            self.assertTrue(replies[i]["result"]["isError"], replies[i])
        self.assertEqual([p["slug"] for p in json.loads(replies[3]["result"]["content"][0]["text"])], ["alpha", "beta"])
        self.assertNotIn("isError", replies[5]["result"])

    def test_mcp_only_projects_is_a_real_restriction(self):
        only = {"MULTAQA_ONLY_PROJECTS": "alpha"}
        text = lambda r: r["result"]["content"][0]["text"]
        replies = self.mcp([
            self.rpc(1, "tools/call", name="list_spaces", arguments={}),
            self.rpc(2, "tools/call", name="create_project", arguments={"name": "Nope", "slug": "nope"}),
            self.rpc(3, "tools/call", name="sync", arguments={}),
            self.rpc(4, "tools/call", name="read_channel", arguments={"channel": "general"}),
        ], extra_env=only)
        # only the space that holds an allowed project, naming only the allowed project
        self.assertEqual(text(replies[1]).splitlines(), ["team (Team): members unknown (open GitHub); projects: alpha"])
        for i in (2, 3):
            self.assertTrue(replies[i]["result"]["isError"], replies[i])
        self.assertIn("off here", text(replies[2]))
        self.assertIn("off here", text(replies[3]))
        self.assertNotIn("isError", replies[4]["result"])   # the default project alpha is allowed
        self.assertFalse(any(p["slug"] == "nope" for p in self.api("projects")))
        # a default project outside the limit is refused, and so is no project at all when several are allowed
        replies = self.mcp([self.rpc(1, "tools/call", name="read_channel", arguments={"channel": "general"})],
                           extra_env={"MULTAQA_ONLY_PROJECTS": "beta", "MULTAQA_PROJECT": "alpha"})
        self.assertTrue(replies[1]["result"]["isError"], replies[1])
        replies = self.mcp([self.rpc(1, "tools/call", name="catch_up", arguments={})],
                           extra_env={"MULTAQA_ONLY_PROJECTS": "alpha,beta", "MULTAQA_PROJECT": ""})
        self.assertTrue(replies[1]["result"]["isError"], replies[1])
        self.assertIn("Name the project", text(replies[1]))

    def test_mcp_list_spaces_and_create_project_in_a_space(self):
        replies = self.mcp([
            self.rpc(1, "tools/call", name="list_spaces", arguments={}),
            self.rpc(2, "tools/call", name="create_project",
                     arguments={"name": "Notes", "slug": "notes", "space": "mine"}),
            self.rpc(3, "tools/call", name="list_spaces", arguments={}),
        ])
        first = replies[1]["result"]["content"][0]["text"].splitlines()
        self.assertEqual(first[0], "team (Team): members unknown (open GitHub); projects: alpha, beta")
        self.assertEqual(first[1], "mine (Just me): only on this computer; projects: secret")
        self.assertIn("in space Just me", replies[2]["result"]["content"][0]["text"])
        self.assertIn("notes", replies[3]["result"]["content"][0]["text"].splitlines()[1])

    def test_add_local_space_over_the_api_and_use_it(self):
        made = self.api("spaces", {"kind": "local", "name": "Family"})
        self.assertEqual((made["id"], made["local_only"]), ("family", True))
        self.assertTrue((self.spaces_home / "family/.git").is_dir())
        self.assertEqual([s["id"] for s in self.api("spaces")], ["team", "mine", "family"])
        self.refused("spaces", {"kind": "local", "name": "Family"}, "a space called family already exists")
        self.refused("spaces", {"kind": "local", "name": "  "}, "Give the space a name (letters or digits).")
        self.refused("spaces", {"kind": "bogus", "name": "Other"}, "kind: local, github or clone")
        self.refused("spaces", {"kind": "clone", "name": "Bad", "url": "file:///etc"},
                     "Paste the GitHub repo address, like https://github.com/you/repo")
        trip = self.api("projects", {"name": "Trip", "slug": "trip", "space": "family"})
        self.assertEqual(trip["space"], "family")
        self.assertTrue((self.spaces_home / "family/projects/trip").is_dir())
        # The whiteboard child restarts with the new space's boards folder.
        for _ in range(60):
            try:
                self.api("board", board=True, b="trip")
                break
            except AssertionError:
                time.sleep(0.25)
        else:
            self.fail("the whiteboard did not serve the new space's board")
        self.assertEqual(self.api("board", board=True, b="trip")["version"], 0)


class TailscaleTests(unittest.TestCase):
    """The Tailscale listeners (app and whiteboard) on loopback: the rules depend on the port a request arrived on,
    so they can be tested without Tailscale. One login is allowed; the computer-only actions stay closed."""

    NAME = "test-host.example.ts.net"
    LOGIN = "Allowed@Example.invalid"

    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory(prefix="multaqa-backend-ts-")
        cls.addClassCleanup(tmp.cleanup)
        cls.temp = Path(tmp.name).resolve()
        cls.app, cls.data, cls.home = cls.temp / "app", cls.temp / "data", cls.temp / "home"
        for rel in ["server.py", "whiteboard/server.py"] + [
                "tools/" + f.name for f in (ROOT / "tools").iterdir() if f.suffix in (".py", ".sh")]:
            (cls.app / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(ROOT / rel, cls.app / rel)
        for rel in ("web", "whiteboard/web"):
            shutil.copytree(ROOT / rel, cls.app / rel, ignore=shutil.ignore_patterns("__pycache__"))
        cls.home.mkdir()
        cls.env = {
            "PATH": os.pathsep.join([str(Path(shutil.which("git")).parent), "/usr/bin", "/bin"]),
            "HOME": str(cls.home), "TMPDIR": str(cls.temp), "MULTAQA_DATA": str(cls.data),
            "MULTAQA_SPACES": "NUL", "MULTAQA_SPACES_HOME": str(cls.temp / "new"),
            "PYTHONDONTWRITEBYTECODE": "1", "PYTHONUTF8": "1", "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull, "GIT_TERMINAL_PROMPT": "0",
            "GIT_AUTHOR_NAME": "T", "GIT_AUTHOR_EMAIL": "t@example.invalid",
            "GIT_COMMITTER_NAME": "T", "GIT_COMMITTER_EMAIL": "t@example.invalid", "NO_PROXY": "*", "no_proxy": "*",
        }
        for repo in (cls.app, cls.data):
            repo.mkdir(exist_ok=True)
            (repo / "projects").mkdir(exist_ok=True)
        for repo in (cls.app, cls.data):
            for args in (["init", "-q", "-b", "main"], ["config", "core.symlinks", "false"]):
                subprocess.run(["git", "-C", str(repo), *args], check=True, env=cls.env, capture_output=True)
        with mock.patch.dict(os.environ, cls.env, clear=True):
            hub = load_module("multaqa_ts_hub", cls.app / "tools" / "hub.py")
            hub.create_project("Alpha", "alpha", "x")
        for repo in (cls.app, cls.data):
            subprocess.run(["git", "-C", str(repo), "add", "-A"], check=True, env=cls.env, capture_output=True)
            subprocess.run(["git", "-C", str(repo), "commit", "-qm", "start"], check=True, env=cls.env, capture_output=True)
        cls.app_port, cls.board_port, cls.ts_port, cls.ts_board = free_ports(4)
        cls.log = (cls.temp / "server.log").open("wb")
        cls.proc = subprocess.Popen(
            [PYTHON, "-B", str(cls.app / "server.py"), "--port", str(cls.app_port), "--board-port", str(cls.board_port),
             "--auto-sync", "0", "--no-ai", "--tailscale", cls.NAME, "--tailscale-allow", cls.LOGIN,
             "--tailscale-port", str(cls.ts_port), "--tailscale-board-listen", str(cls.ts_board),
             "--tailscale-board-port", "8461"],
            cwd=str(cls.app), env=cls.env, stdin=subprocess.DEVNULL, stdout=cls.log, stderr=subprocess.STDOUT)
        cls.addClassCleanup(cls.stop)
        BackendTests.wait_ready(cls.proc, [cls.app_port, cls.ts_port, cls.board_port, cls.ts_board],
                                cls.temp / "server.log")

    @classmethod
    def stop(cls):
        if cls.proc.poll() is None:
            cls.proc.terminate()
        try:
            cls.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            cls.proc.kill()
        subprocess.run(["pkill", "-f", str(cls.app / "whiteboard" / "server.py")], capture_output=True)
        cls.log.close()

    def setUp(self):
        (self.data / "projects/alpha/todo/todo.json").write_text("[]\n")   # every test starts with an empty TODO
        self.sticky = "p%d" % time.monotonic_ns()

    def call(self, port, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection(HOST, port, timeout=10)
        try:
            hdrs = dict(headers or {})
            data = None
            if body is not None:
                data = json.dumps(body).encode()
                hdrs.setdefault("Content-Type", "application/json")
            conn.request(method, path, body=data, headers=hdrs)
            r = conn.getresponse()
            raw = r.read()
            try:
                return r.status, json.loads(raw)
            except ValueError:
                return r.status, raw
        finally:
            conn.close()

    def ts(self, method, path, body=None, login=LOGIN, origin="https://" + NAME, **extra):
        h = {"X-By": "Phone"}
        if login is not None:
            h["Tailscale-User-Login"] = login
        if origin and method != "GET":
            h["Origin"] = origin
        h.update(extra)
        return self.call(self.ts_port, method, path, body, h)

    ALLOW_MSG = "this Tailscale account isn't on the list (--tailscale-allow)"

    def test_app_listener_needs_a_listed_login_for_everything(self):
        for login in (None, "", "stranger@example.invalid", "allowed@example.invalid.evil"):
            with self.subTest(login=login):
                self.assertEqual(self.ts("GET", "/api/projects", login=login), (403, {"error": self.ALLOW_MSG}))
                self.assertEqual(self.ts("GET", "/", login=login), (403, {"error": self.ALLOW_MSG}))
                self.assertEqual(self.ts("POST", "/api/todo?p=alpha", {"text": "x"}, login=login),
                                 (403, {"error": self.ALLOW_MSG}))
        status, projects = self.ts("GET", "/api/projects", login="ALLOWED@example.INVALID")
        self.assertEqual(status, 200)
        self.assertEqual([p["slug"] for p in projects], ["alpha"])
        self.assertEqual(self.call(self.ts_port, "GET", "/", headers={
            "Tailscale-User-Login": self.LOGIN})[0], 200)

    def test_app_listener_still_checks_host_and_origin(self):
        self.assertEqual(self.ts("GET", "/api/projects", Host="evil.invalid"), (403, {"error": "wrong host"}))
        self.assertEqual(self.ts("POST", "/api/todo?p=alpha", {"text": "x"}, origin="https://evil.invalid"),
                         (403, {"error": "other origins may not write"}))
        # The local page's origin is not the phone's origin.
        self.assertEqual(self.ts("POST", "/api/todo?p=alpha", {"text": "x"}, origin="http://127.0.0.1:%d" % self.app_port),
                         (403, {"error": "other origins may not write"}))
        self.assertEqual(self.ts("GET", "/api/todo?p=alpha")[1], [])

    def test_tailscale_frame_policy_uses_the_configured_address(self):
        conn = http.client.HTTPConnection(HOST, self.ts_port, timeout=5)
        try:
            conn.request("GET", "/", headers={"Host": self.NAME, "Tailscale-User-Login": self.LOGIN,
                                               "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate"})
            response = conn.getresponse()
            self.assertEqual(response.status, 200)
            policy = response.getheader("Content-Security-Policy")
            self.assertIn("https://" + self.NAME + ":8461", policy)
            self.assertNotIn("*", policy)
        finally:
            conn.close()

    def test_phone_message_has_only_a_neutral_mark(self):
        status, message = self.ts("POST", "/api/channel/general?p=alpha", {"text": "Hi", "by": "Ada"})
        self.assertEqual(status, 200)
        self.assertTrue(message["via_phone"])
        self.assertNotIn(self.LOGIN.lower(), json.dumps(message).lower())
        _, local = self.call(self.app_port, "POST", "/api/channel/general?p=alpha",
                             {"by": "Ada", "text": "<!-- login: pretend -->\nHi", "via_phone": True},
                             {"Origin": "http://127.0.0.1:%d" % self.app_port})
        self.assertFalse(local.get("via_phone"))

    def test_phone_writes_store_the_verified_login_but_never_return_it(self):
        status, item = self.ts("POST", "/api/todo?p=alpha", {"text": "From the phone"})
        self.assertEqual(status, 200, item)
        self.assertNotIn("login", item)
        stored = json.loads((self.data / "projects/alpha/todo/todo.json").read_text())
        self.assertEqual(stored[-1]["login"], "allowed@example.invalid")
        log = subprocess.run(["git", "-C", str(self.data), "log", "-1", "--format=%B"], capture_output=True,
                             text=True, env=self.env).stdout
        self.assertIn("Tailscale-Login: allowed@example.invalid", log)
        self.assertNotIn("login", json.dumps(self.ts("GET", "/api/todo?p=alpha")[1]))

    def test_computer_only_actions_are_refused_over_tailscale(self):
        status, about = self.ts("GET", "/api/about")
        self.assertEqual(status, 200)
        self.assertFalse(about["can_update"])
        self.assertEqual(self.call(self.app_port, "GET", "/api/about")[1]["can_update"], True)
        self.assertEqual(self.ts("POST", "/api/update", {}),
                         (403, {"error": "Update from the computer that runs Multaqa."}))
        self.assertEqual(self.ts("POST", "/api/spaces", {"kind": "local", "name": "Phone made"}),
                         (403, {"error": "Add spaces from the computer that runs Multaqa."}))
        self.assertFalse((self.temp / "new").exists())
        # Without a login the list answers first.
        self.assertEqual(self.ts("POST", "/api/update", {}, login=None), (403, {"error": self.ALLOW_MSG}))
        # A phone may sync (data only).
        status, sync = self.ts("POST", "/api/sync", {})
        self.assertEqual(status, 200)
        self.assertTrue(sync["ok"], sync)

    def test_a_forged_login_header_on_the_local_listener_has_no_authority(self):
        status, item = self.call(self.app_port, "POST", "/api/todo?p=alpha", {"text": "Local"}, {
            "Tailscale-User-Login": "forged@example.invalid", "X-By": "Me", "Origin": "http://127.0.0.1:%d" % self.app_port})
        self.assertEqual(status, 200)
        stored = json.loads((self.data / "projects/alpha/todo/todo.json").read_text())
        self.assertNotIn("login", next(t for t in stored if t["id"] == item["id"]))

    def test_whiteboard_listener_needs_a_listed_login(self):
        msg = {"error": "this Tailscale account isn't on the list"}
        for login in (None, "stranger@example.invalid"):
            h = {"Tailscale-User-Login": login} if login else {}
            self.assertEqual(self.call(self.ts_board, "GET", "/api/board?b=alpha", headers=h), (403, msg))
            self.assertEqual(self.call(self.ts_board, "POST", "/api/batch?b=alpha", {"ops": [
                {"op": "add", "type": "sticky"}]}, dict(h, Origin="https://%s:8461" % self.NAME)), (403, msg))
        ok = {"Tailscale-User-Login": self.LOGIN.upper()}
        status, board = self.call(self.ts_board, "GET", "/api/board?b=alpha", headers=ok)
        self.assertEqual((status, board["board"]), (200, "alpha"))
        status, result = self.call(self.ts_board, "POST", "/api/batch?b=alpha", {"ops": [
            {"op": "add", "type": "sticky", "id": self.sticky}]}, dict(ok, Origin="https://%s:8461" % self.NAME))
        self.assertEqual(status, 200, result)
        self.assertEqual(self.call(self.ts_board, "POST", "/api/batch?b=alpha", {"ops": [
            {"op": "add", "type": "sticky"}]}, dict(ok, Origin="https://evil.invalid"))[0], 403)
        self.assertEqual(self.call(self.ts_board, "GET", "/api/board?b=alpha", headers=dict(ok, Host="evil.invalid"))[0], 403)


if __name__ == "__main__":
    unittest.main(verbosity=2)
