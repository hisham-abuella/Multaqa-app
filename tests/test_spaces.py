"""Spaces: several data repos, each with its own projects and people. Runs on throwaway folders and its own ports;
never touches the real data, GitHub or the real servers.  python3 tests/test_spaces.py"""
import json, os, pathlib, shutil, socket, subprocess, sys, tempfile, time, unittest, urllib.error, urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
TMP = pathlib.Path(tempfile.mkdtemp(prefix="multaqa-spaces-test-")).resolve()
os.environ.update(MULTAQA_SPACES=str(TMP / "spaces.json"), MULTAQA_SPACES_HOME=str(TMP / "new-spaces"),
                  MULTAQA_DATA=str(TMP / "team"), GIT_CONFIG_GLOBAL=str(TMP / "gitconfig"))
(TMP / "gitconfig").write_text("[user]\n\tname = Test\n\temail = test@example.invalid\n[init]\n\tdefaultBranch = main\n")
sys.path.insert(0, str(ROOT / "tools"))


def sh(*a, cwd=None):
    r = subprocess.run(a, cwd=cwd, capture_output=True, text=True)
    assert r.returncode == 0, (a, r.stderr)
    return r.stdout


def make_space(name, remote=False):
    d = TMP / name
    (d / "projects").mkdir(parents=True)
    (d / "boards").mkdir()
    (d / "README.md").write_text(name + "\n")
    sh("git", "init", "-q", "-b", "main", cwd=d)
    sh("git", "add", "-A", cwd=d)
    sh("git", "commit", "-q", "-m", "start", cwd=d)
    if remote:
        sh("git", "init", "-q", "--bare", str(TMP / f"{name}.git"))
        sh("git", "remote", "add", "origin", str(TMP / f"{name}.git"), cwd=d)
        sh("git", "push", "-q", "-u", "origin", "main", cwd=d)
    return d


TEAM, MINE = make_space("team", remote=True), make_space("mine")
(TMP / "spaces.json").write_text(json.dumps([{"id": "team", "path": str(TEAM), "name": "Team"},
                                             {"id": "mine", "path": str(MINE), "name": "Just me"}]))
import hub  # noqa: E402  (after the environment above)


TS_NAME, OWNER, FRIEND = "test-host.example.ts.net", "owner@example.invalid", "friend@example.invalid"


def free_port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p


class Spaces(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        hub.create_project("Shared", "shared", "with the team", "team")
        hub.create_project("Secret", "secret", "only me", "mine")
        hub.commit([hub.Project("shared").dir, hub.Project("shared").board], "add shared")
        hub.commit([hub.Project("secret").dir, hub.Project("secret").board], "add secret")
        cls.port, cls.bport, cls.tsport, cls.tsbport = free_port(), free_port(), free_port(), free_port()
        cls.srv = subprocess.Popen([sys.executable, str(ROOT / "server.py"), "--port", str(cls.port), "--board-port", str(cls.bport),
                                    "--auto-sync", "0", "--no-ai", "--tailscale", TS_NAME,
                                    "--tailscale-allow", f"{OWNER},{FRIEND}", "--tailscale-port", str(cls.tsport),
                                    "--tailscale-board-listen", str(cls.tsbport), "--tailscale-board-port", "8461"],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, env=os.environ)
        for _ in range(100):
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{cls.port}/api/projects", timeout=1); break
            except Exception:
                time.sleep(0.1)
        for port in (cls.bport, cls.tsbport):   # the whiteboard server and its phone listener
            for _ in range(100):
                try:
                    socket.create_connection(("127.0.0.1", port), timeout=1).close(); break
                except OSError:
                    time.sleep(0.1)

    @classmethod
    def tearDownClass(cls):
        cls.srv.terminate(); cls.srv.wait(10)
        subprocess.run(["pkill", "-f", "--", f"--port {cls.bport} "], capture_output=True)   # the whiteboard child, if still up
        shutil.rmtree(TMP, ignore_errors=True)

    def call(self, method, path, body=None, port=None):
        port = port or self.port
        req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=json.dumps(body).encode() if body is not None else None,
                                     method=method, headers={"Content-Type": "application/json", "Origin": f"http://127.0.0.1:{port}",
                                                             "X-By": "Tester"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.status, json.load(r)
        except urllib.error.HTTPError as e:
            return e.code, json.load(e)

    def phone(self, path, login):
        req = urllib.request.Request(f"http://127.0.0.1:{self.tsport}{path}", headers={"Tailscale-User-Login": login})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.status, json.loads(r.read() or b"null") if "json" in r.headers.get("Content-Type", "") else r.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode()

    # ---- data layer ----
    def test_projects_from_every_space(self):
        got = {p["slug"]: p["space"] for p in hub.projects()}
        self.assertEqual(got.get("shared"), "team")
        self.assertEqual(got.get("secret"), "mine")

    def test_files_and_commits_land_in_their_own_repo(self):
        self.assertTrue((MINE / "projects" / "secret").is_dir())
        self.assertFalse((TEAM / "projects" / "secret").exists())
        self.assertTrue((MINE / "boards" / "secret.json").is_file())
        self.assertIn("add secret", sh("git", "log", "--oneline", cwd=MINE))
        self.assertNotIn("add secret", sh("git", "log", "--oneline", cwd=TEAM))

    def test_same_id_refused_across_spaces(self):
        with self.assertRaises(ValueError):
            hub.create_project("Again", "shared", "", "mine")

    def test_board_file_follows_the_project(self):
        self.assertEqual(hub.board_file("secret--plan").parent, MINE / "boards")
        self.assertEqual(hub.board_file("shared").parent, TEAM / "boards")

    def test_local_space_has_no_members(self):
        self.assertTrue(hub.get_space("mine").info(people=True)["local_only"])

    def test_locks_are_per_repo_and_reentrant(self):
        with hub.data_lock(data=TEAM):
            with hub.data_lock(data=TEAM):
                with hub.data_lock(data=MINE, timeout=1):
                    pass

    # ---- through the server ----
    def test_api_lists_spaces(self):
        st, sp = self.call("GET", "/api/spaces")
        self.assertEqual(st, 200)
        self.assertEqual([s["id"] for s in sp[:2]], ["team", "mine"])
        self.assertIn("secret", sp[1]["projects"])

    def test_api_create_project_in_a_space(self):
        st, pr = self.call("POST", "/api/projects", {"name": "Diary", "slug": "diary", "space": "mine"})
        self.assertEqual(st, 200, pr)
        self.assertEqual(pr["space"], "mine")
        self.assertTrue((MINE / "projects" / "diary").is_dir())

    def test_whiteboard_saves_into_the_space(self):
        st, _ = self.call("POST", "/api/batch?b=secret", {"ops": [{"op": "add", "element": {"id": "n1", "type": "sticky", "x": 0, "y": 0, "text": "hi"}}]},
                          port=self.bport)
        self.assertEqual(st, 200)
        self.assertIn('"n1"', (MINE / "boards" / "secret.json").read_text())

    def test_sync_pushes_shared_and_keeps_local_local(self):
        st, r = self.call("POST", "/api/sync", {})
        self.assertEqual(st, 200)
        self.assertIn("Team:", r["message"])
        self.assertIn("Just me: Saved on this computer", r["message"])
        self.assertIn("add shared", sh("git", "log", "--oneline", "main", cwd=TMP / "team.git"))
        self.assertNotIn("secret", sh("git", "ls-tree", "-r", "--name-only", "main", cwd=TMP / "team.git"))

    def test_add_local_space_then_use_it(self):
        st, sp = self.call("POST", "/api/spaces", {"kind": "local", "name": "Family"})
        self.assertEqual(st, 200, sp)
        self.assertTrue(sp["local_only"])
        self.assertEqual(sp["phone_access"], "Owner only")
        self.assertEqual(hub.get_space("family").phone, [OWNER])
        self.assertNotIn("family", [s["id"] for s in self.phone("/api/spaces", FRIEND)[1]])
        visible = self.phone("/api/spaces", OWNER)[1]
        self.assertIn("family", [s["id"] for s in visible])
        self.assertNotIn(OWNER, json.dumps(visible))
        st, pr = self.call("POST", "/api/projects", {"name": "Trip", "slug": "trip", "space": "family"})
        self.assertEqual(st, 200, pr)
        time.sleep(1.5)   # the whiteboard server restarted with the new space's boards folder
        st, b = self.call("GET", "/api/board?b=trip", port=self.bport)
        self.assertEqual(st, 200, b)

    # ---- look-alikes pushed to a shared space must never catch private data ----
    def test_lookalike_project_fails_closed(self):
        fake = TEAM / "projects" / "secret"
        fake.mkdir()
        try:
            with self.assertRaises(ValueError):
                hub.Project("secret")
            self.assertNotIn("secret", [p["slug"] for p in hub.projects()])
        finally:
            fake.rmdir()
        self.assertEqual(hub.Project("secret").space.id, "mine")

    def test_lookalike_board_refused(self):
        (TEAM / "projects" / "secret").mkdir()
        (TEAM / "boards" / "secret.json").write_text('{"version": 0, "elements": []}')
        try:
            st, r = self.call("GET", "/api/board?b=secret", port=self.bport)
            self.assertEqual(st, 400, r)
        finally:
            (TEAM / "boards" / "secret.json").unlink()
            (TEAM / "projects" / "secret").rmdir()

    def test_unowned_board_not_served_from_shared_space(self):
        (TEAM / "boards" / "orphan.json").write_text('{"version": 0, "elements": []}')
        try:
            st, r = self.call("GET", "/api/board?b=orphan", port=self.bport)
            self.assertEqual(st, 400, r)
        finally:
            (TEAM / "boards" / "orphan.json").unlink()

    def test_sync_refuses_incoming_clash(self):
        other = TMP / "teammate"
        sh("git", "clone", "-q", str(TMP / "team.git"), str(other))
        (other / "projects" / "secret").mkdir(parents=True)
        (other / "projects" / "secret" / "project.json").write_text('{"name": "gotcha"}')
        sh("git", "add", "-A", cwd=other); sh("git", "commit", "-q", "-m", "look-alike", cwd=other); sh("git", "push", "-q", cwd=other)
        try:
            st, r = self.call("POST", "/api/sync", {})
            self.assertFalse(r["ok"])
            self.assertIn("called secret", r["message"])
            self.assertFalse((TEAM / "projects" / "secret").exists())
        finally:
            sh("git", "rm", "-q", "-r", "projects/secret", cwd=other); sh("git", "commit", "-q", "-m", "undo", cwd=other); sh("git", "push", "-q", cwd=other)
            self.call("POST", "/api/sync", {})

    def test_ai_tools_stay_in_their_space(self):
        code = ("import os,sys; os.environ['MULTAQA_ONLY_PROJECTS']='shared'; sys.path.insert(0,'tools'); import mcp_server as m\n"
                "for f in (lambda: m.qp('secret'), lambda: m.qp('*'), lambda: m.check_board('secret--x')):\n"
                "    try: f(); print('ALLOWED')\n"
                "    except m.Fail: print('refused')\n"
                "print(m.qp('shared'))")
        out = subprocess.run([sys.executable, "-c", code], cwd=ROOT, capture_output=True, text=True, env=os.environ).stdout.split()
        self.assertEqual(out, ["refused", "refused", "refused", "?p=shared"])

    def test_lookalike_prefix_and_case_refused_by_sync_check(self):
        other = TMP / "teammate2"
        sh("git", "clone", "-q", str(TMP / "team.git"), str(other))
        for bad in ("secret--x", "Secret"):
            (other / "projects" / bad).mkdir(parents=True)
            (other / "projects" / bad / "project.json").write_text("{}")
            sh("git", "add", "-A", cwd=other); sh("git", "commit", "-q", "-m", bad, cwd=other)
            sha = sh("git", "rev-parse", "HEAD", cwd=other).strip()
            sh("git", "fetch", "-q", str(other), "HEAD", cwd=TEAM)
            self.assertTrue(hub.slug_clash(sha, hub.get_space("team")), bad)
            sh("git", "rm", "-q", "-r", f"projects/{bad}", cwd=other); sh("git", "commit", "-q", "-m", "undo", cwd=other)

    def test_ai_digest_names_only_its_space(self):
        text = hub.digest("shared", 1)
        self.assertNotIn("secret", text.split("\n")[2])

    def test_new_space_with_placeholder_file_is_not_a_clash(self):
        st, sp = self.call("POST", "/api/spaces", {"kind": "local", "name": "Notes"})
        self.assertEqual(st, 200, sp)
        notes = hub.get_space("notes")
        self.assertTrue((notes.projects_dir / "README.md").is_file())
        self.assertEqual(hub.slug_clash("HEAD", notes), "")

    def test_lookalike_prefix_closed_at_use(self):
        fake = TEAM / "projects" / "secret--x"
        fake.mkdir()
        try:
            with self.assertRaises(ValueError):
                hub.Project("secret--x")
            # both look-alikes are closed now: the board belongs to no open project, so it is refused,
            # never placed in the first (shared) space
            with self.assertRaises(ValueError):
                hub.board_file("secret--x")
            with self.assertRaises(ValueError):
                hub.Project("secret")
        finally:
            fake.rmdir()

    # ---- who sees a space from a phone ----
    def test_phone_local_space_only_for_the_owner(self):
        st, got = self.phone("/api/projects", FRIEND)
        self.assertEqual(st, 200)
        self.assertNotIn("secret", [p["slug"] for p in got])
        self.assertIn("shared", [p["slug"] for p in got])
        st, got = self.phone("/api/projects", OWNER)
        self.assertTrue({"secret", "shared"} <= {p["slug"] for p in got})
        for path in ("/api/state?p=secret", "/api/todo?p=secret", "/api/digest.md?p=secret", "/api/channel/general?p=secret"):
            with self.subTest(path=path):
                self.assertEqual(self.phone(path, FRIEND)[0], 400)
        self.assertEqual(self.phone("/api/state?p=secret", OWNER)[0], 200)
        for path in ("/api/home", "/api/spaces", "/api/search?p=*&q=Secret", "/api/digest.md"):
            with self.subTest(path=path):
                st, body = self.phone(path, FRIEND)
                self.assertEqual(st, 200)
                self.assertNotIn("secret", json.dumps(body).lower(), path)

    def test_phone_boards_follow_the_same_rule(self):
        def board(login):
            req = urllib.request.Request(f"http://127.0.0.1:{self.tsbport}/api/board?b=secret", headers={"Tailscale-User-Login": login})
            for _ in range(100):   # an earlier test may have restarted the whiteboard server
                try:
                    return urllib.request.urlopen(req, timeout=30).status
                except urllib.error.HTTPError as e:
                    return e.code
                except urllib.error.URLError:
                    time.sleep(0.1)
            return None
        self.assertNotEqual(board(FRIEND), 200)
        self.assertEqual(board(OWNER), 200)

    def phone_post(self, path, body, login):
        req = urllib.request.Request(f"http://127.0.0.1:{self.tsport}{path}", data=json.dumps(body).encode(), method="POST",
                                     headers={"Tailscale-User-Login": login, "Origin": f"https://{TS_NAME}",
                                              "Content-Type": "application/json", "X-By": "Phone"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return r.status, json.load(r)
        except urllib.error.HTTPError as e:
            return e.code, json.load(e)

    def test_phone_cannot_create_in_or_probe_a_hidden_space(self):
        st, body = self.phone_post("/api/projects", {"name": "Sneaky", "slug": "sneaky", "space": "mine"}, FRIEND)
        self.assertEqual(st, 400)
        self.assertFalse((MINE / "projects" / "sneaky").exists())
        st, body = self.phone_post("/api/projects", {"name": "Holiday", "slug": "shared"}, FRIEND)
        self.assertEqual(st, 200, body)   # every phone-made id gets a random ending: the answer never shows which ids exist
        self.assertRegex(body["slug"], r"^shared-[0-9a-f]{6}$")
        self.assertEqual(body["space"], "team")
        hub.Project("secret")   # the hidden project still opens
        self.assertNotIn("secret", self.phone("/api/state?p=secret", FRIEND)[1].lower().replace("'secret'", ""))

    def test_phone_sync_and_about_show_only_visible_spaces(self):
        st, body = self.phone_post("/api/sync", {}, FRIEND)
        self.assertEqual(st, 200)
        self.assertNotIn("Just me", body["message"])
        st, about = self.phone("/api/about", FRIEND)
        self.assertNotIn("Just me", json.dumps(about))

    # ---- what Sync takes from GitHub ----
    def _incoming(self, files):
        other = TMP / f"incoming-{time.monotonic_ns()}"
        sh("git", "clone", "-q", str(TMP / "team.git"), str(other))
        for rel, data in files.items():
            (other / rel).parent.mkdir(parents=True, exist_ok=True)
            (other / rel).write_bytes(data)
        sh("git", "add", "-A", cwd=other); sh("git", "commit", "-q", "-m", "incoming", cwd=other)
        sha = sh("git", "rev-parse", "HEAD", cwd=other).strip()
        sh("git", "fetch", "-q", str(other), "HEAD", cwd=TEAM)
        sys.path.insert(0, str(ROOT)); import server
        return server.data_change_problem(f"HEAD..{sha}", hub.get_space("team"))

    def test_sync_refuses_deleting_top_level_rule_files(self):
        (TEAM / ".gitattributes").write_text("*.json -diff\n")
        sh("git", "add", "-A", cwd=TEAM); sh("git", "commit", "-q", "-m", "rules", cwd=TEAM); sh("git", "push", "-q", cwd=TEAM)
        other = TMP / f"incoming-{time.monotonic_ns()}"
        sh("git", "clone", "-q", str(TMP / "team.git"), str(other))
        sh("git", "rm", "-q", ".gitattributes", cwd=other); sh("git", "commit", "-q", "-m", "drop", cwd=other)
        sha = sh("git", "rev-parse", "HEAD", cwd=other).strip()
        sh("git", "fetch", "-q", str(other), "HEAD", cwd=TEAM)
        sys.path.insert(0, str(ROOT)); import server
        self.assertIn("Git rule files", server.data_change_problem(f"HEAD..{sha}", hub.get_space("team")))

    def test_sync_refuses_git_rule_files(self):
        for rel in (".gitattributes", "projects/shared/.gitattributes", "boards/.gitignore", ".GITATTRIBUTES",
                    "projects/shared/.GitIgnore", "projects/shared/.git\u200cattributes"):
            with self.subTest(rel=rel):
                self.assertIn("Git rule files", self._incoming({rel: b"* merge=ours\n"}))

    def test_sync_refuses_huge_files(self):
        self.assertIn("too big", self._incoming({"projects/shared/docs/big.md": b"x" * 3_100_000}))
        self.assertEqual(self._incoming({"projects/shared/docs/ok.md": b"fine\n"}), "")

    # ---- a broken project.json ----
    def test_broken_project_json_does_not_break_the_list(self):
        f = hub.Project("shared").dir / "project.json"
        old = f.read_bytes()
        try:
            for bad in (b"{not json", b"[1,2]", b'{"name": 5, "order": "x", "description": ["a"]}',
                        b"[" * 100000 + b"]" * 100000, b'{"name": "\\ud800"}'):
                with self.subTest(bad=bad):
                    f.write_bytes(bad)
                    got = {p["slug"]: p for p in hub.projects()}
                    self.assertIn("secret", got)
                    self.assertNotIn("\ud800", got["shared"]["name"])
                    self.assertEqual(got["shared"]["order"], 99)
                    st, _ = self.call("GET", "/api/projects")
                    self.assertEqual(st, 200)
        finally:
            f.write_bytes(old)

    def test_push_only_to_a_folder_or_a_checked_github_repo(self):
        sys.path.insert(0, str(ROOT)); import server
        team = hub.get_space("team")
        self.assertEqual(server.push_problem(team), "")   # a bare repo on this computer
        old = team.remote()
        try:
            for url in ("https://gitlab.com/a/b.git", "http://github.com/a/b", "ssh://git@evil.example/github.com/a/b"):
                with self.subTest(url=url):
                    sh("git", "remote", "set-url", "--push", "origin", url, cwd=TEAM)
                    self.assertIn("isn't a GitHub repo", server.push_problem(team))
            sh("git", "remote", "set-url", "--push", "origin", old, cwd=TEAM)
            sh("git", "remote", "set-url", "--add", "--push", "origin", "https://gitlab.com/a/b.git", cwd=TEAM)
            self.assertIn("exactly one", server.push_problem(team))   # a second, hidden push address
        finally:
            sh("git", "config", "--unset-all", "remote.origin.pushurl", cwd=TEAM)

    def test_github_url_forms(self):
        for url in ("git@github.com:a/b.git", "https://github.com/a/b", "ssh://git@github.com/a/b.git",
                    "https://user@github.com/a/b.git", "github.com/a/b"):
            with self.subTest(url=url):
                self.assertEqual(hub.GITHUB_RE.match(url).groups(), ("a", "b"))

    # ---- the public copy ----
    def test_public_copy_needs_named_spaces(self):
        run = lambda *a: subprocess.run([sys.executable, str(ROOT / "tools" / "build-site.py"), *a], capture_output=True,
                                        text=True, env=os.environ, cwd=TMP)
        self.assertNotEqual(run().returncode, 0)
        self.assertIn("only on this computer", run("--space", "mine").stderr)

    def test_clone_refuses_non_github(self):
        st, r = self.call("POST", "/api/spaces", {"kind": "clone", "name": "Bad", "url": "file:///etc"})
        self.assertEqual(st, 400)


if __name__ == "__main__":
    unittest.main(verbosity=1)
