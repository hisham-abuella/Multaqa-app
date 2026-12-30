#!/usr/bin/env python3
"""tools/setup.py init and data, an empty data repo, and the new-project defaults. python3 tests/test_setup.py

Everything runs in temp folders on a copy of the app's tools; GitHub is stood in for by a local bare repo (Git's
url.<bare>.insteadOf) and the privacy check is patched, so nothing leaves this computer.
"""
import argparse
import contextlib
import importlib
import io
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
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parent.parent
GITHUB = "https://github.com/amira/garden-data.git"


def git(cwd, *args, check=True):
    r = subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True)
    if check and r.returncode:
        raise AssertionError(f"git {args}: {r.stderr}")
    return r.stdout.strip()


class SetupTests(unittest.TestCase):
    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="multaqa-setup-"))
        self.app = self.tmp / "app"
        shutil.copytree(ROOT / "tools", self.app / "tools", ignore=shutil.ignore_patterns("__pycache__"))
        self.saved = dict(os.environ)
        env = {k: v for k, v in os.environ.items() if not k.startswith(("MULTAQA_", "GIT_"))}
        env["HOME"] = str(self.tmp / "home")   # no global Git identity or config from the real user
        env["GIT_CONFIG_NOSYSTEM"] = "1"
        env["GIT_ALLOW_PROTOCOL"] = "file"   # git can never reach the network from this suite
        # any GitHub address that is not stood in for by a local bare repo points at a folder that does not exist
        self.nowhere = self.tmp / "no-such-github"
        env.update(GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0=f"url.{self.nowhere}/.insteadOf", GIT_CONFIG_VALUE_0="https://github.com/")
        (self.tmp / "home").mkdir()
        os.environ.clear(); os.environ.update(env)
        os.environ["MULTAQA_DATA"] = str(self.tmp / "unused")
        os.environ["MULTAQA_SPACES"] = ""
        net = mock.patch.object(urllib.request, "urlopen", side_effect=AssertionError("this suite must not reach the network"))
        net.start()
        self.addCleanup(net.stop)
        sys.path.insert(0, str(self.app / "tools"))
        for m in ("hub", "setup", "multaqa_lock"):
            sys.modules.pop(m, None)
        self.setup = importlib.import_module("setup")
        self.hub = importlib.import_module("hub")

    def tearDown(self):
        sys.path.remove(str(self.app / "tools"))
        for m in ("hub", "setup", "multaqa_lock"):
            sys.modules.pop(m, None)
        os.environ.clear(); os.environ.update(self.saved)
        shutil.rmtree(self.tmp, ignore_errors=True)

    def args(self, **kw):
        d = dict(path=str(self.tmp / "data"), github="", name="Garden Team", git_name="Amira", git_email="amira@example.invalid")
        d.update(kw)
        return argparse.Namespace(**d)

    def run_init(self, **kw):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.setup.init(self.args(**kw))
        return out.getvalue()

    # ---- init, local ----
    def test_init_local_makes_a_clean_repo_with_one_commit(self):
        out = self.run_init()
        d = self.tmp / "data"
        self.assertEqual(git(d, "rev-list", "--count", "HEAD"), "1")
        self.assertEqual(git(d, "status", "--porcelain"), "")
        for f in ("README.md", ".gitignore", ".gitattributes", "projects/README.md", "boards/README.md"):
            self.assertTrue((d / f).is_file(), f)
        self.assertIn("Garden Team", (d / "README.md").read_text())
        self.assertIn("boards/.history/", (d / ".gitignore").read_text())
        self.assertIn("merge=union", (d / ".gitattributes").read_text())
        self.assertEqual(git(d, "check-attr", "merge", "--", "projects/garden/channels/general/2026-12.md"),
                         "projects/garden/channels/general/2026-12.md: merge: union")
        self.assertEqual(self.hub.data_tree_problem("HEAD", d), "")   # Sync would accept it
        self.assertEqual(git(d, "config", "core.symlinks"), "false")
        self.assertEqual(git(d, "remote"), "")
        self.assertIn(f"Data folder: {d.resolve()}", out)
        self.assertEqual((self.app / "local" / "data-path").read_text().strip(), str(d.resolve()))

    def test_init_refuses_a_folder_that_is_not_empty(self):
        d = self.tmp / "data"; d.mkdir(); (d / "keep.txt").write_text("keep")
        with self.assertRaises(SystemExit) as cm:
            self.run_init()
        self.assertIn("isn't empty", str(cm.exception))
        self.assertEqual((d / "keep.txt").read_text(), "keep")
        self.assertFalse((d / ".git").exists())

    def test_init_into_an_empty_existing_folder_is_fine(self):
        (self.tmp / "data").mkdir()
        self.run_init()
        self.assertTrue((self.tmp / "data" / ".git").is_dir())

    def test_init_without_a_git_identity_stops_and_leaves_nothing(self):
        with self.assertRaises(SystemExit) as cm:
            self.run_init(git_name="", git_email="")
        self.assertIn("user.name", str(cm.exception))
        self.assertFalse((self.tmp / "data").exists())

    def test_a_first_project_can_be_made_in_the_new_folder(self):
        self.run_init()
        d = self.tmp / "data"
        os.environ["MULTAQA_DATA"] = str(d)
        sys.modules.pop("hub", None)
        hub = importlib.import_module("hub")
        pr = hub.create_project("Community Garden", "garden", "")
        self.assertTrue(hub.commit([pr.dir, pr.board], "projects: add garden"))
        self.assertEqual(hub.data_tree_problem("HEAD", d), "")

    # ---- init, to a private GitHub repo (a local bare repo stands in) ----
    def bare(self):
        bare = self.tmp / "github" / "garden-data.git"
        bare.parent.mkdir()
        git(bare.parent, "init", "-q", "--bare", "-b", "main", str(bare))
        os.environ.update(GIT_CONFIG_COUNT="2", GIT_CONFIG_KEY_1=f"url.{bare}.insteadOf", GIT_CONFIG_VALUE_1=GITHUB)   # the longer prefix wins
        return bare

    def test_init_github_pushes_the_first_commit_and_sets_upstream(self):
        bare = self.bare()
        with mock.patch.object(self.hub, "_repo_is_public", return_value=False) as chk:
            out = self.run_init(github="https://SECRET@github.com/amira/garden-data")
        chk.assert_called_once_with("amira", "garden-data")
        d = self.tmp / "data"
        self.assertEqual(git(d, "config", "--get", "remote.origin.url"), GITHUB)   # the token was not kept
        self.assertEqual(git(d, "rev-parse", "--abbrev-ref", "@{u}"), "origin/main")
        self.assertEqual(git(bare, "rev-parse", "main"), git(d, "rev-parse", "HEAD"))
        self.assertNotIn("SECRET", out)
        self.assertIn("Pushed the first commit", out)
        self.assertEqual(git(d, "rev-list", "--count", "@{u}..HEAD"), "0")

    def test_init_github_refuses_a_public_repo_and_makes_nothing(self):
        self.bare()
        with mock.patch.object(self.hub, "_repo_is_public", return_value=True):
            with self.assertRaises(SystemExit) as cm:
                self.run_init(github=GITHUB)
        self.assertIn("the repository is public", str(cm.exception))
        self.assertFalse((self.tmp / "data").exists())

    def test_init_github_refuses_when_privacy_cannot_be_checked(self):
        self.bare()
        with mock.patch.object(self.hub, "_repo_is_public", side_effect=ValueError("Couldn't check on GitHub")):
            with self.assertRaises(SystemExit) as cm:
                self.run_init(github=GITHUB)
        self.assertIn("private", str(cm.exception))
        self.assertFalse((self.tmp / "data").exists())

    def test_init_github_push_failure_keeps_the_local_commit_and_says_so(self):
        with mock.patch.object(self.hub, "_repo_is_public", return_value=False):
            with self.assertRaises(SystemExit) as cm:   # the address points at a folder that does not exist: the push fails locally
                self.run_init(github="https://github.com/amira/not-there-xyz.git")
        self.assertIn("push", str(cm.exception))
        self.assertEqual(git(self.tmp / "data", "rev-list", "--count", "HEAD"), "1")

    def test_init_remembers_a_custom_path_before_the_push(self):
        with mock.patch.object(self.hub, "_repo_is_public", return_value=False):
            with self.assertRaises(SystemExit):   # the address points nowhere: the push fails
                self.run_init(github="https://github.com/amira/not-there-xyz.git")
        saved = self.app / "local" / "data-path"
        self.assertEqual(saved.read_text().strip(), str((self.tmp / "data").resolve()))

    def test_choosing_the_default_folder_clears_an_old_saved_place(self):
        saved = self.app / "local" / "data-path"
        saved.parent.mkdir(exist_ok=True)
        saved.write_text("/somewhere/else\n")
        default = (self.app.parent / "Multaqa-data").resolve()
        self.run_init(path=str(default))
        self.assertFalse(saved.exists())

    def test_a_failed_init_keeps_a_folder_that_was_already_there(self):
        d = self.tmp / "data"
        d.mkdir()
        with self.assertRaises(SystemExit):
            self.run_init(git_name="", git_email="")
        self.assertTrue(d.is_dir())
        self.assertEqual(list(d.iterdir()), [])

    def test_data_refuses_an_existing_folder_with_another_origin(self):
        d = self.tmp / "cloned"
        git(self.tmp, "init", "-q", "-b", "main", str(d))
        git(d, "remote", "add", "origin", "https://github.com/someone/else.git")
        with self.assertRaises(SystemExit) as cm:
            self.setup.data(argparse.Namespace(url=GITHUB, path=str(d)))
        self.assertIn("not " + GITHUB, str(cm.exception))
        self.assertFalse((self.app / "local" / "data-path").exists())
        git(d, "remote", "set-url", "origin", "https://TOKEN@github.com/Amira/Garden-Data")   # same repo, other spelling
        checked = []
        with contextlib.redirect_stdout(io.StringIO()), mock.patch.object(self.setup, "check_private", checked.append):
            self.setup.data(argparse.Namespace(url=GITHUB, path=str(d)))
        self.assertEqual(checked, [GITHUB])   # an existing checkout is checked for privacy too
        self.assertEqual((self.app / "local" / "data-path").read_text().strip(), str(d.resolve()))

    def test_mcp_checks_the_exact_registration_name(self):
        listing = "multaqa-demo: python3 x.py - Connected\n"
        calls = []

        def fake_run(cmd, timeout=20):
            calls.append(cmd)
            return (0, listing) if cmd[1:3] == ["mcp", "list"] else (0, "added")
        with mock.patch.object(self.setup, "run", fake_run), mock.patch.object(self.setup.shutil, "which", lambda n: "/bin/claude"):
            self.assertEqual(self.setup.mcp_registered("/bin/claude"), (False, True))
            with contextlib.redirect_stdout(io.StringIO()):
                self.setup.mcp(argparse.Namespace(name="Claude"))
            self.assertTrue(any(c[1:3] == ["mcp", "add"] for c in calls))
            listing = "multaqa: python3 x.py - Connected\n"
            self.assertEqual(self.setup.mcp_registered("/bin/claude"), (True, True))
        with mock.patch.object(self.setup, "run", lambda cmd, timeout=20: (1, "boom")):
            self.assertEqual(self.setup.mcp_registered("/bin/claude"), (False, False))

    # ---- data (clone) ----
    def test_data_refuses_public_repos_and_redacts_credentials(self):
        a = argparse.Namespace(url=GITHUB, path=str(self.tmp / "cloned"))
        with mock.patch.object(self.hub, "_repo_is_public", return_value=True):
            with self.assertRaises(SystemExit) as cm:
                self.setup.data(a)
        self.assertIn("the repository is public", str(cm.exception))
        self.assertFalse((self.tmp / "cloned").exists())
        self.assertEqual(self.setup.redact("https://user:tok3n@github.com/a/b.git"), "https://***@github.com/a/b.git")
        self.assertEqual(self.setup.redact("https://tok3n@github.com/a/b.git"), "https://***@github.com/a/b.git")
        self.assertEqual(self.setup.redact("ssh://git@github.com/a/b.git"), "ssh://git@github.com/a/b.git")
        self.assertEqual(self.setup.redact("git@github.com:a/b.git"), "git@github.com:a/b.git")

    def test_data_clone_prints_the_data_folder(self):
        self.bare()
        with mock.patch.object(self.hub, "_repo_is_public", return_value=False):
            self.run_init(github=GITHUB)
        out = io.StringIO()
        with mock.patch.object(self.hub, "_repo_is_public", return_value=False), contextlib.redirect_stdout(out):
            self.setup.data(argparse.Namespace(url=GITHUB, path=str(self.tmp / "second")))
        self.assertIn(f"Data folder: {(self.tmp / 'second').resolve()}", out.getvalue())
        self.assertTrue((self.tmp / "second" / "projects").is_dir())


def server_env(tmp, **extra):
    env = {k: v for k, v in os.environ.items() if not k.startswith(("MULTAQA_", "GIT_"))}
    env.update(HOME=str(tmp / "home"), **extra)
    (tmp / "home").mkdir(exist_ok=True)
    return env


def copy_app(tmp):
    app = tmp / "app"
    shutil.copytree(ROOT / "tools", app / "tools", ignore=shutil.ignore_patterns("__pycache__"))
    shutil.copytree(ROOT / "web", app / "web")
    shutil.copytree(ROOT / "whiteboard", app / "whiteboard", ignore=shutil.ignore_patterns("__pycache__"))
    shutil.copy2(ROOT / "server.py", app / "server.py")
    return app


class EmptyServerTests(unittest.TestCase):
    """The server starts on a data repo with no projects, and says so through the API."""

    def test_server_starts_on_an_empty_data_repo(self):
        tmp = pathlib.Path(tempfile.mkdtemp(prefix="multaqa-empty-"))
        proc = None
        try:
            app = copy_app(tmp)
            env = server_env(tmp, MULTAQA_DATA=str(tmp / "data"), MULTAQA_SPACES="NUL")
            d = tmp / "data"; d.mkdir()   # a repo with no projects/ folder, like a fresh clone of an empty GitHub repo
            git(d, "init", "-q", "-b", "main")
            with socket.socket() as s:
                s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
            log = open(tmp / "server.log", "w")
            proc = subprocess.Popen([sys.executable, str(app / "server.py"), "--port", str(port), "--no-board", "--no-ai",
                                     "--auto-sync", "0"], cwd=app, env=env, stdout=log, stderr=log)
            got = None
            for _ in range(80):
                try:
                    with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/projects", timeout=2) as r:
                        got = json.load(r); break
                except OSError:
                    if proc.poll() is not None:
                        break
                    time.sleep(0.15)
            log.close()
            self.assertEqual(got, [], (tmp / "server.log").read_text())
            self.assertTrue((d / "projects").is_dir())
            with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/home", timeout=2) as r:
                self.assertEqual(json.load(r), [])
        finally:
            if proc and proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(5)
                except subprocess.TimeoutExpired:
                    proc.kill()
            shutil.rmtree(tmp, ignore_errors=True)

    def test_a_folder_that_is_not_a_repo_gets_a_clear_message(self):
        tmp = pathlib.Path(tempfile.mkdtemp(prefix="multaqa-nodata-"))
        try:
            env = server_env(tmp, MULTAQA_DATA=str(tmp / "nothing"), MULTAQA_SPACES="")
            r = subprocess.run([sys.executable, str(ROOT / "server.py"), "--port", "0", "--no-board"], cwd=ROOT, env=env,
                               capture_output=True, text=True, timeout=30)
            self.assertNotEqual(r.returncode, 0)
            self.assertIn("setup.py init", r.stderr)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


class ServerSafetyTests(unittest.TestCase):
    def py(self, tmp, code, **env):
        r = subprocess.run([sys.executable, "-c", "import sys; sys.path.insert(0, %r); sys.path.insert(0, %r)\n" % (str(ROOT), str(ROOT / "tools")) + code],
                           capture_output=True, text=True, cwd=ROOT, env=server_env(tmp, **env))
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout.strip()

    def test_push_target_takes_a_drive_letter_only_on_windows_and_only_for_a_real_folder(self):
        tmp = pathlib.Path(tempfile.mkdtemp(prefix="multaqa-push-"))
        try:
            bare = tmp / "remote.git"; bare.mkdir()
            code = ("import os, server\n"
                    "class R: returncode = 0\n"
                    "class Sp:\n"
                    "    def __init__(s, url): s.url = url\n"
                    "    def git(s, *a):\n"
                    "        r = R(); r.stdout = s.url; return r\n"
                    "def t(url, nt):\n"
                    "    server.os.name = 'nt' if nt else 'posix'\n"
                    "    return bool(server.push_target(Sp(url))[0])\n"
                    "real = %r\n"
                    "print(t(real, False), t('/no/such/folder', False), t('C:\\\\repo', False), t('C:/repo', False),\n"
                    "      t('C:\\\\repo', True), t('C:/repo', True), t('relative/dir', False))" % str(bare))
            out = self.py(tmp, code, MULTAQA_DATA=str(tmp / "d"), MULTAQA_SPACES="")
            # an existing folder is fine; a missing one, a drive-letter path off Windows, and a drive-letter path
            # on Windows that doesn't exist here are all refused
            self.assertEqual(out, "True False False False False False False")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_a_configured_space_without_projects_keeps_its_phone_rules(self):
        tmp = pathlib.Path(tempfile.mkdtemp(prefix="multaqa-phone-"))
        try:
            d = tmp / "space"; d.mkdir(); git(d, "init", "-q", "-b", "main")   # a Git repo with no projects/ yet
            (tmp / "spaces.json").write_text(json.dumps([{"id": "team", "path": str(d), "name": "Team", "phone": ["Sam@example.com"]}]))
            out = self.py(tmp, "import hub\nsp = hub.spaces()\nprint(len(sp), sp[0].id, sp[0].phone, repr(hub.spaces_file_problem()))",
                          MULTAQA_DATA="", MULTAQA_SPACES=str(tmp / "spaces.json"))
            self.assertEqual(out, "1 team ['sam@example.com'] ''")
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def gate(self, tmp, content=None, env_spaces=None):
        """hub.spaces_file_problem() with MULTAQA_SPACES pointing at a file with this content (None: no file)."""
        f = tmp / "spaces.json"
        if content is not None:
            f.write_text(content if isinstance(content, str) else json.dumps(content))
        spaces = str(f) if env_spaces is None else env_spaces
        return self.py(tmp, "import hub\nprint(hub.spaces_file_problem())", MULTAQA_SPACES=spaces)

    def test_spaces_file_gate_and_loader_agree(self):
        tmp = pathlib.Path(tempfile.mkdtemp(prefix="multaqa-gate-"))
        try:
            ok = tmp / "ok"; (ok / "projects").mkdir(parents=True)
            good = {"id": "team", "path": str(ok), "name": "Team"}
            self.assertEqual(self.gate(tmp, [good]), "")
            self.assertEqual(self.gate(tmp, [good, dict(good, id="other")]), "")
            for bad, word in (
                ({"id": "team"}, "must hold a JSON list"),
                ("not json", "can't be read"),
                ([{"id": "team", "path": str(ok)}, {"id": "team", "path": str(ok)}], "used twice"),
                ([good, {"id": "Bad Id", "path": str(ok)}], "invalid id"),
                ([good, {"path": str(ok)}], "invalid id"),
                ([good, {"id": "x"}], "no path"),
                ([good, {"id": "y", "path": ""}], "no path"),
                ([good, "text"], "not an object"),
                ([], "lists no spaces"),
                ([{"id": "team", "path": str(tmp / "moved")}], "none of their folders"),
            ):
                with self.subTest(bad=bad):
                    self.assertIn(word, self.gate(tmp, bad))
            # an explicit file that doesn't exist is refused, but the "no spaces file" values are not
            gone = tmp / "gone.json"
            self.assertIn("doesn't exist", self.py(tmp, "import hub\nprint(hub.spaces_file_problem())", MULTAQA_SPACES=str(gone)))
            for off in ("", "NUL", "/dev/null"):
                self.assertEqual(self.py(tmp, "import hub\nprint(hub.spaces_file_problem())", MULTAQA_SPACES=off, MULTAQA_DATA=str(ok)), "")
            # nothing set at all: the default local/spaces.json may be missing (a one-space install)
            env = server_env(tmp)
            env.pop("MULTAQA_SPACES", None)
            r = subprocess.run([sys.executable, "-c", "import sys; sys.path.insert(0, %r)\nimport hub\nprint(repr(hub.spaces_file_problem()))" % str(ROOT / "tools")],
                               capture_output=True, text=True, env=env, cwd=ROOT)
            self.assertEqual(r.stdout.strip(), "''", r.stderr)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_server_refuses_a_damaged_spaces_file_at_start(self):
        tmp = pathlib.Path(tempfile.mkdtemp(prefix="multaqa-dmg-"))
        try:
            ok = tmp / "ok"; (ok / "projects").mkdir(parents=True)
            (tmp / "spaces.json").write_text(json.dumps([{"id": "team", "path": str(ok)}, {"id": "team", "path": str(ok)}]))
            env = server_env(tmp, MULTAQA_SPACES=str(tmp / "spaces.json"))
            r = subprocess.run([sys.executable, str(ROOT / "server.py"), "--port", "0", "--no-board"], cwd=ROOT, env=env,
                               capture_output=True, text=True, timeout=30)
            self.assertNotEqual(r.returncode, 0)
            self.assertIn("used twice", r.stderr)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_server_refuses_to_start_when_no_listed_space_can_be_opened(self):
        tmp = pathlib.Path(tempfile.mkdtemp(prefix="multaqa-gone-"))
        try:
            (tmp / "spaces.json").write_text(json.dumps([{"id": "team", "path": str(tmp / "moved"), "name": "Team", "phone": ["sam@example.com"]}]))
            env = server_env(tmp, MULTAQA_SPACES=str(tmp / "spaces.json"), MULTAQA_DATA="")
            env.pop("MULTAQA_DATA")
            (tmp / "dflt").mkdir()
            r = subprocess.run([sys.executable, str(ROOT / "server.py"), "--port", "0", "--no-board"], cwd=ROOT, env=env,
                               capture_output=True, text=True, timeout=30)
            self.assertNotEqual(r.returncode, 0)
            self.assertIn("none of their folders exists", r.stderr)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)


class HelperTests(unittest.TestCase):
    def test_no_spaces_file_spellings(self):
        sys.path.insert(0, str(ROOT / "tools"))
        import hub
        for v in ("", "NUL", "nul", "/dev/null", " /DEV/NULL "):
            with mock.patch.dict(os.environ, {"MULTAQA_SPACES": v}):
                self.assertTrue(hub._spaces_path()[1], v)
        with mock.patch.dict(os.environ, {"MULTAQA_SPACES": "/tmp/x.json"}):
            self.assertEqual(hub._spaces_path(), (pathlib.Path("/tmp/x.json"), False))

    def test_project_initial_is_validated(self):
        tmp = pathlib.Path(tempfile.mkdtemp(prefix="multaqa-ini-"))
        try:
            code = ("import json,sys; sys.path.insert(0,%r); import hub\n"
                    "pr = hub.create_project('Book Club','books','')\n"
                    "out=[pr.info()['initial']]\n"
                    "for v in ('B','Bk','Bkk',' ','',5,['x'],'\\u0631'):\n"
                    "    f = pr.dir/'project.json'; m = json.loads(f.read_text()); m['initial']=v; f.write_text(json.dumps(m))\n"
                    "    out.append(pr.info()['initial'])\n"
                    "print(json.dumps(out))" % str(ROOT / "tools"))
            (tmp / "d" / "projects").mkdir(parents=True)
            r = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True,
                               env=server_env(tmp, MULTAQA_DATA=str(tmp / "d"), MULTAQA_SPACES=""))
            self.assertEqual(json.loads(r.stdout), ["", "B", "Bk", "", "", "", "", "", "\u0631"], r.stderr)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_ics_uid_suffix(self):
        sys.path.insert(0, str(ROOT / "tools"))
        spec = importlib.util.spec_from_file_location("mk_ics", ROOT / "tools" / "make-ics.py")
        # make-ics imports hub at load: fine, hub is already importable
        ics = importlib.util.module_from_spec(spec); spec.loader.exec_module(ics)
        for meta, want in (({}, "multaqa"), ({"ics_uid_suffix": "old.name-1"}, "old.name-1"), ({"ics_uid_suffix": "Bad Name"}, "multaqa"),
                           ({"ics_uid_suffix": "x" * 41}, "multaqa"), ({"ics_uid_suffix": ""}, "multaqa"), ({"ics_uid_suffix": 5}, "multaqa")):
            self.assertEqual(ics.uid_suffix(meta), want, meta)


class ToolDefaultsTests(unittest.TestCase):
    """tools/post.py picks its project without a built-in default; export-chat names the human neutrally."""

    def setUp(self):
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="multaqa-post-"))
        self.d = self.tmp / "data"
        (self.d / "projects").mkdir(parents=True)
        self.code = ("import sys; sys.path.insert(0,%r); import hub\n"
                     "for s in %%r: hub.create_project(s.title(), s, '')\n" % str(ROOT / "tools"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def make(self, *slugs):
        subprocess.run([sys.executable, "-c", self.code % (list(slugs),)], check=True,
                       env=server_env(self.tmp, MULTAQA_DATA=str(self.d), MULTAQA_SPACES=""))

    def post(self, *args, **env):
        return subprocess.run([sys.executable, str(ROOT / "tools" / "post.py"), "general", "Seeds have arrived", "--by", "Sam", *args],
                              capture_output=True, text=True, env=server_env(self.tmp, MULTAQA_DATA=str(self.d), MULTAQA_SPACES="", **env))

    def test_only_project_is_used_and_path_is_relative_to_the_data_folder(self):
        self.make("garden")
        r = self.post()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("posted to projects/garden/channels/general/", r.stdout)

    def test_several_projects_need_a_choice(self):
        self.make("garden", "books")
        r = self.post()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("--project", r.stderr); self.assertIn("books, garden", r.stderr)
        self.assertEqual(self.post("--project", "books").returncode, 0)
        self.assertEqual(self.post(MULTAQA_PROJECT="garden").returncode, 0)
        self.assertTrue(list((self.d / "projects/garden/channels/general").glob("????-??.md")))

    def test_no_projects_is_a_clear_error(self):
        r = self.post()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("No projects yet", r.stderr)

    def test_export_chat_redacts_tokens_and_warns(self):
        src, out = self.tmp / "s.jsonl", self.tmp / "o.md"
        keys = [prefix + "example1234567890" for prefix in
                ("sk-ant-", "sk-", "ghp_", "github_pat_", "tskey-", "Bearer ")]
        keys += ["AKIA" + "X" * 16, "-----BEGIN RSA PRIVATE KEY-----\nvery private\n-----END RSA PRIVATE KEY-----"]
        src.write_text(json.dumps({"type": "user", "message": {"content": "Keep this\n" + "\n".join(keys)}}))
        run = subprocess.run([sys.executable, str(ROOT / "tools/export-chat.py"), str(src), str(out)],
                             check=True, capture_output=True, text=True, env=server_env(self.tmp))
        text = out.read_text()
        self.assertIn("Keep this", text)
        self.assertNotIn("very private", text)
        self.assertNotIn("example1234567890", text)
        self.assertEqual(text.count("[secret removed]"), len(keys))
        self.assertIn("8 redactions", run.stdout)
        self.assertIn("read it before sharing", run.stdout.lower())

    def test_export_chat_default_author(self):
        src = self.tmp / "s.jsonl"
        src.write_text(json.dumps({"type": "user", "timestamp": "2026-12-01T10:00:00Z", "message": {"content": "hello"}}) + "\n")
        for args, env, who in (([], {}, "User"), ([], {"MULTAQA_NAME": "Amira"}, "Amira"), (["--user", "Sam"], {"MULTAQA_NAME": "Amira"}, "Sam")):
            out = self.tmp / "o.md"
            e = server_env(self.tmp, **env)
            subprocess.run([sys.executable, str(ROOT / "tools" / "export-chat.py"), str(src), str(out), *args], check=True,
                           capture_output=True, env=e)
            self.assertIn(f" - {who}\n", out.read_text())


if __name__ == "__main__":
    unittest.main(verbosity=1)
