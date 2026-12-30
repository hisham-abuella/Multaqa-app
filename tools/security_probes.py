"""Exercise the real handlers with byte streams, disposable data and no listening sockets."""
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import threading
from types import ModuleType, SimpleNamespace
from unittest.mock import patch

APP, BOARD = "server.py", "whiteboard/server.py"
HUB, HTTP = "tools/hub.py", "tools/multaqa_http.py"
ROOT = Path(__file__).resolve().parents[1]
OWNER, USER = "owner@example.invalid", "guest@example.invalid"
STORED = "author@example.invalid"


def request(handler, srv, url, method="GET", **headers):
    h = object.__new__(handler)
    h.server, h.client_address = srv, ("127.0.0.1", 1)
    fields = {"Host": srv.host, "Content-Type": "application/json", "Tailscale-User-Login": USER, **headers}
    raw = method + " " + url + " HTTP/1.0\r\n" + "".join(f"{k}: {v}\r\n" for k, v in fields.items())
    h.rfile, h.wfile = io.BytesIO((raw + "\r\n").encode()), io.BytesIO()
    h.handle_one_request()
    head, body = h.wfile.getvalue().decode().split("\r\n\r\n", 1)
    return int(head.split()[1]), head, body


def http_checks(mod, board, pr):
    handler = mod.Handler
    if not (handler.timeout and 0 < handler.timeout <= 120 and handler.sys_version == ""):
        yield "handler timeout or version"
    for phone in (False, True):
        host = "test.example.ts.net" if phone else "127.0.0.1:12345"
        origin = ("https://" if phone else "http://") + host
        srv = SimpleNamespace(host=host, hosts={host}, origins={origin}, via_ts=phone, ts_allow={OWNER, USER},
                              ts_owner=OWNER, ts_name=host, no_board=True, no_ai=True, frame_from=[origin],
                              board_base="http://127.0.0.1:12346", board_base_ts="https://test.example.ts.net:12346",
                              default="garden", boards_lock=threading.Lock(), boards={})

        def send(url, method="GET", **headers):
            return request(handler, srv, url, method, **headers)

        path = "/api/batch" if board else "/api/todo?p=garden"
        code, head, _ = send("/")
        frame = srv.board_base_ts if phone else srv.board_base
        if (code != 200 or any(s not in head for s in (
                "Cross-Origin-Resource-Policy: same-site", "Referrer-Policy: no-referrer",
                "X-Content-Type-Options: nosniff", "Content-Security-Policy: default-src 'self';",
                "object-src 'none'", "base-uri 'none'",
                "frame-ancestors 'self' " + origin if board else "frame-src 'self' " + frame + ";"))
                or "unsafe-eval" in head or "*" in head or "Python/" in head
                or re.search(r"script-src|Access-Control-Allow-Origin", head, re.I)
                or not board and ("X-Frame-Options: DENY" not in head or "unsafe-inline" in head)):
            yield "response headers and CSP"
        if send(path, Host=host + ".invalid")[0] != 403 or send(path, "POST", Host="", Origin=origin)[0] != 403:
            yield "Host"
        if (send(path, **{"Sec-Fetch-Site": "cross-site"})[0] != 403
                or send("/", **{"Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate"})[0] != 200):
            yield "cross-site resource"
        client = {"X-Multaqa-Client": "test"}
        for method in (["POST", "PATCH", "DELETE"] if board else ["POST"]):
            route = path if method == "POST" else "/api/elements/missing"
            for headers in ({}, {"Origin": "null"}, {"Origin": origin + ".invalid", **client}):
                if send(route, method, **headers)[0] != 403:
                    yield "Origin and client header"
            if method != "DELETE" and send(route, method, Origin=origin, **{"Content-Type": "text/plain"})[0] != 415:
                yield "JSON writes"
        if send(path, "OPTIONS")[0] < 300:
            yield "preflight"
        if phone:
            for login in ("", "outsider@example.invalid"):
                if (send("/", **{"Tailscale-User-Login": login})[0] != 403 or
                        send(path, "POST", Origin=origin, **{"Tailscale-User-Login": login})[0] != 403):
                    yield "phone login"
            if board:
                if "no such board" not in send("/api/board?b=garden")[2]:
                    yield "phone board access"
            else:
                if (send("/api/projects")[2] != "[]" or send("/api/spaces")[2] != "[]"
                        or "no project" not in send(path)[2]):
                    yield "phone space access"
                for route in ("/api/update", "/api/spaces"):
                    if send(route, "POST", Origin=origin)[0] != 403 or send(route, "POST", **client)[0] != 403:
                        yield "computer only"
            continue

        for headers in (client, {"Origin": origin}):
            if send(path, "POST", **headers)[0] not in (400, 404):
                yield "Origin and client header"
        routes = ["/api/board?b="] if board else ["/api/file?p=garden&name=", "/api/doc?p=garden&path=", "/api/sheet?p=garden&name=",
                                                  "/api/history?p=garden&name=", "/api/channel/"]
        for route in routes:
            for value in ("../x", "..%2Fx", "x%00.md", "/x.md"):
                if send(route + value)[0] not in (400, 404):
                    yield "path containment"
        if not board:
            code, head, _ = send("/api/file?p=garden&name=test.html")
            if code != 200 or "Content-Security-Policy: sandbox; default-src 'none';" not in head:
                yield "sandbox HTML upload"
            for route in ("state", "todo", "calendar", "home", "channel/general", "search", "digest.md"):
                code, _, body = send("/api/" + route + "?p=garden&q=example")
                if code != 200 or STORED in body:
                    yield "stored login"
        damaged = [(pr.board, "/api/board", "[]")] if board else [
            (pr.todo, "/api/todo", "{}"), (pr.cal, "/api/calendar", "{}"), (pr.links_file, "/api/state", "{}")]
        for file, route, value in damaged:
            old = file.read_bytes()
            try:
                file.write_text(value, encoding="utf-8")
                code, _, body = send(route)
                if code != 400 or not json.loads(body).get("error") or not board and send("/api/home")[0] != 200:
                    yield "malformed team data"
            finally:
                file.write_bytes(old)


def sync_checks(app, hub):
    # Raw Git records also cover names and modes a Windows checkout cannot represent.
    for path, mode, size in ([("projects/x/" + name, "100644", 1) for name in (
            ".gitattributes", ".claude/settings.json", ".mcp.json", "AGENTS.md", "Gemini.md",
            "CLAUDE.local.md", "docs/CLAUDE.md", "note.md\n")] +
            [("boards/x.json", "120000", 1), ("boards/x.json", "160000", 1),
             ("projects/x/doc.md", "100644", 3000001), ("projects/x/CLAUDE.md", "100644", 1)]):
        def git(cmd, *args, **kwargs):
            raw = {"ls-tree": f"{mode} blob abc\t{path}\0", "diff": f":000000 {mode} 000 abc A\0{path}\0",
                   "cat-file": str(size)}[cmd]
            return subprocess.CompletedProcess(args, 0, raw, "")
        with patch.object(hub, "git", git):
            guides = []
            bad = app.data_change_problem("old..new", guides=guides)
            if path == "projects/x/CLAUDE.md":
                if bad or hub.data_tree_problem() or guides != [path]:
                    yield "project guide notice"
            elif not bad or size == 1 and not hub.data_tree_problem():
                yield "unsafe Sync entry"


def run(tmp, defect=None):
    def load(name, file):
        mod = ModuleType(name)
        mod.__file__ = str(ROOT / file)
        sys.modules[name] = mod
        text = Path(mod.__file__).read_text(encoding="utf-8")
        if defect and defect[0] == file:
            text = text.replace(defect[1], defect[2], 1)
        exec(compile(text, mod.__file__, "exec"), vars(mod))
        return mod

    load("multaqa_http", HTTP)
    load("multaqa_files", "tools/multaqa_files.py")
    hub = load("hub", HUB)
    app = load("gate_app", APP)
    board = load("gate_board", BOARD)
    board.BOARDS_DIRS = [str(tmp / "boards")]
    board.DIR_ALLOW = {str(tmp / "boards"): [OWNER]}
    for name, mod in [(HUB, hub), (BOARD, board), ("tools/multaqa_ics.py", hub.multaqa_ics)]:
        for key, val in vars(mod).items():
            if isinstance(val, re.Pattern) and val.pattern.startswith("^") and key != "REPLY_RE":
                if not val.pattern.endswith(r"\Z"):
                    yield name, "strict name endings"
    if {"svg", "js", "xml", "xhtml"} & set(hub.FILE_TYPES):
        yield HUB, "upload type"
    for rule in sync_checks(app, hub):
        yield HUB, rule
    with patch.object(hub, "git", return_value=subprocess.CompletedProcess([], 0, "", "")):
        pr = hub.create_project("Garden")
        pr.files_dir.mkdir()
        (pr.files_dir / "test.html").write_text("test")
        pr.post("general", "Sam", "example", login=STORED)
        pr.add_todo({"text": "example"}, "Sam", login=STORED)
        pr.add_event({"title": "example", "start": "2030-01-01"}, login=STORED)
        for name, mod in [(APP, app), (BOARD, board)]:
            for rule in http_checks(mod, mod is board, pr):
                yield name, rule


def probe(defect=None):
    with tempfile.TemporaryDirectory() as tmp, patch.dict(sys.modules), patch.dict(os.environ,
            MULTAQA_DATA=tmp, MULTAQA_SPACES=os.devnull, MULTAQA_SPACES_HOME=tmp), \
            patch.object(sys, "path", sys.path.copy()), patch.object(subprocess, "Popen", side_effect=RuntimeError):
        return set(run(Path(tmp).resolve(), defect))
