#!/usr/bin/env python3
"""Multaqa web app: projects, each with channels, docs, TODO, calendar, links, chats and a whiteboard.

    python3 server.py              # http://127.0.0.1:8796; whiteboards from :8797, one per project
    python3 server.py --no-board   # without starting the whiteboard

Standard library only. Listens on 127.0.0.1 only. Every change is written to the files and
committed to Git at once; "Sync" in the page (or tools/sync.sh) pulls with rebase, then pushes.
"""
import argparse
import base64
import contextlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import time
from http.server import ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "tools"))
from multaqa_http import LocalHandler
import hub  # noqa: E402
import ai  # noqa: E402

WEB = hub.ROOT / "web"
ICONS = {"icon.svg": "image/svg+xml", "icon-32.png": "image/png", "icon-180.png": "image/png",
         "icon-192.png": "image/png", "icon-512.png": "image/png",
         "ai-welcome.jpg": "image/jpeg", "empty-channel.jpg": "image/jpeg", "empty-todo.jpg": "image/jpeg"}
MANIFEST = json.dumps({"name": "Multaqa", "short_name": "Multaqa", "start_url": "/", "display": "standalone",
                       "background_color": "#0f3d2c", "theme_color": "#0f3d2c",
                       "icons": [{"src": "/icons/icon-192.png", "sizes": "192x192", "type": "image/png"},
                                 {"src": "/icons/icon-512.png", "sizes": "512x512", "type": "image/png"},
                                 {"src": "/icons/icon.svg", "sizes": "any", "type": "image/svg+xml"}]}).encode()
STATIC = {"/": ("index.html", "text/html"), "/app.js": ("app.js", "text/javascript"),
          "/sheet.js": ("sheet.js", "text/javascript"),
          "/app.css": ("app.css", "text/css")}
MAX_BODY = 400_000
MAX_SHEET_BODY = 4_000_000   # a big paste or an imported table
MANAGED = ["projects", "boards"]   # inside the data repo
LOCK = threading.Lock()  # one writer at a time: files and Git stay consistent


class Handler(LocalHandler):
    server_version = "multaqa"

    def send(self, code, body, ctype="application/json; charset=utf-8", csp=None, frame="DENY"):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False).encode("utf-8", "replace")
        elif isinstance(body, str):
            body = body.encode("utf-8", "replace")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", frame)
        board = self.server.board_base_ts if self.server.via_ts else self.server.board_base
        self.send_header("Content-Security-Policy", csp or
                         f"default-src 'self'; frame-src 'self' {board}; "
                         "img-src 'self' data:; object-src 'none'; base-uri 'none'")
        self.end_headers()
        self.wfile.write(body)

    def guard(self, write):
        """Block other websites: right Host (no DNS rebinding); writes need same Origin and JSON."""
        self.close_connection = True
        if self.cross_site_resource():
            self.send(403, {"error": "Cross-site requests are not allowed."})
            return False
        if self.headers.get("Transfer-Encoding"):
            self.send(400, {"error": "chunked bodies are not accepted"})
            return False
        if self.server.via_ts and self.login() not in self.server.ts_allow:
            # The Tailscale port: every request needs a listed login, which tailscale serve adds (Funnel doesn't).
            # This depends on the port it arrived on, never on headers the sender chose.
            self.close_connection = True
            self.send(403, {"error": "this Tailscale account isn't on the list (--tailscale-allow)"})
            return False
        if self.headers.get("Host", "") not in self.server.hosts:
            self.send(403, {"error": "wrong host"})
            return False
        if write:
            origin = self.headers.get("Origin")
            if origin and origin not in self.server.origins:
                self.send(403, {"error": "other origins may not write"})
                return False
            # A browser always sends Origin with a write; a tool without one (the MCP server, curl) must say what it is
            # with X-Multaqa-Client, a header a web page elsewhere can't add without a CORS check this server never passes.
            if not origin and not self.headers.get("X-Multaqa-Client"):
                self.send(403, {"error": "other origins may not write"})
                return False
            if not self.headers.get("Content-Type", "").startswith("application/json"):
                self.send(415, {"error": "send Content-Type: application/json"})
                return False
        return True

    def body(self, limit=None):
        raw = self.headers.get("Content-Length") or "0"
        if not raw.isdigit() or int(raw) > (limit or MAX_BODY):
            raise ValueError("bad or too large Content-Length")
        data = self.rfile.read(int(raw)) if int(raw) else b"{}"
        try:
            b = hub.loads(data or b"{}")
        except json.JSONDecodeError as e:
            raise ValueError(f"not JSON: {e}")
        if not isinstance(b, dict):
            raise ValueError("send a JSON object")
        return b

    def by(self, b):
        return b.get("by") or self.headers.get("X-By") or ""

    def login(self):
        """The verified Tailscale login (the Tailscale listener only: tailscale serve sets the header and guard()
        checked it against the list). Local requests have none."""
        return hub.clean_login(self.headers.get("Tailscale-User-Login", "")) if self.server.via_ts else ""

    def visible(self, sp):
        """Over Tailscale, may this login open the space? A space can list its "phone" logins in local/spaces.json;
        without a list, a shared space is open to every allowed login and a space that lives only on this
        computer to the owner only (the first --tailscale-allow login). Local requests see everything."""
        if not self.server.via_ts:
            return True
        login = self.headers.get("Tailscale-User-Login", "").strip().lower()
        if sp.phone is not None:
            return login in sp.phone
        if not sp.remote():
            return login == self.server.ts_owner
        return True

    def space_info(self, sp):
        info = sp.info(people=True)
        if sp.phone is None:
            rule = "Owner only" if info["local_only"] else "All allowed phone users"
        elif not sp.phone:
            rule = "No phone access"
        elif sp.phone == [self.server.ts_owner]:
            rule = "Owner only"
        else:
            rule = "Selected phone users" if self.server.via_ts else "Allowed logins on this list — " + ", ".join(sp.phone)
        return dict(info, phone_access=rule)

    def projects(self):
        return [x for x in hub.projects() if self.visible(hub.get_space(x["space"]))]

    def sync_or_update(self, p):
        if p == "/api/sync":   # a phone may sync too, only the spaces its login may open (and sees only their lines)
            self.send(200, sync([sp for sp in hub.spaces() if self.visible(sp)], plain=self.server.via_ts))
            return
        if self.server.via_ts:   # new code is applied only from the computer itself
            self.send(403, {"error": "Update from the computer that runs Multaqa."})
            return
        out = update_app()
        if out["ok"]:
            d = sync()
            if not d.get("ok"):
                out["message"] += "\nData: " + d.get("message", "")
        out["restarting"] = out.get("ok", False) and app_commit() != RUNNING   # also code a plain Sync brought in
        self.send(200, out)
        if out["restarting"]:
            threading.Timer(0.8, restart, args=(self.server,)).start()

    # ---- reads ----
    def do_GET(self):
        refresh_boards_rules(self.server)
        if not self.guard(False):
            return
        u = urlparse(self.path)
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        p = u.path
        try:
            if p in STATIC:
                name, ctype = STATIC[p]
                self.send(200, (WEB / name).read_bytes(), ctype + "; charset=utf-8")
            elif p == "/favicon.ico":
                self.send(200, (WEB / "icons" / "icon-32.png").read_bytes(), "image/png")
            elif p.startswith("/icons/") and p[7:] in ICONS:
                self.send(200, (WEB / "icons" / p[7:]).read_bytes(), ICONS[p[7:]])
            elif p == "/manifest.webmanifest":
                self.send(200, MANIFEST, "application/manifest+json")
            elif p.startswith("/fonts/") and p[7:] in {f.name for f in (WEB / "fonts").glob("*.woff2")}:
                self.send(200, (WEB / "fonts" / p[7:]).read_bytes(), "font/woff2")
            elif p == "/api/projects":
                self.send(200, self.projects())
            elif p == "/api/spaces":   # spaces with their projects and who can see them (GitHub access)
                self.send(200, [self.space_info(sp) for sp in hub.spaces() if self.visible(sp)])
            elif p == "/api/home":   # the home page: a card per project
                seen = {x["slug"] for x in self.projects()}
                self.send(200, [c for c in hub.home_summary() if c["slug"] in seen])
            elif p == "/api/search" and q.get("p") == "*":
                lim = search_limit(q)
                out, partial = [], False
                for x in self.projects():   # one unreadable project is skipped, the rest are still searched
                    try:
                        out += [dict(h, project=x["slug"]) for h in hub.Project(x["slug"]).search(q.get("q", ""), lim)]
                        out.sort(key=lambda h: h["at"], reverse=True)
                        del out[lim:]
                    except Exception:
                        partial = True
                self.send(200, {"hits": out, "partial": partial} if q.get("details") == "1" else out)
            elif p == "/api/version":
                self.send(200, {"version": hub.version()})
            elif p == "/api/digest.md":
                n = int(q["n"]) if q.get("n", "").isdigit() else 5
                slug = q.get("p") or None
                if slug or self.server.via_ts:   # over Tailscale: one project the login may open
                    slug = self.project(q).slug
                self.send(200, hub.digest(slug, n), "text/markdown; charset=utf-8")
            elif p == "/api/about":
                out = dict(about(), can_update=not self.server.via_ts)
                # Keep "sync" as the automatic result for older clients. Also expose manual attempts.
                visible = [sp for sp in hub.spaces() if self.visible(sp)]
                out["sync"] = sync_summary(visible, _last_auto, self.server.via_ts) or out["sync"]
                out["last_sync"] = sync_summary(visible, _last_sync, self.server.via_ts)
                self.send(200, out)
            else:
                pr = self.project(q)
                if p == "/api/state":
                    self.send(200, {"project": pr.info(), "projects": self.projects(), "channels": pr.channels(),
                                    "files": pr.files(),
                                    "docs": pr.doc_tree(), "sheets": pr.sheets(), "links": pr.links(), "history": pr.history(),
                                    "boards": pr.boards(), "board_base": self.server.board_base,
                                    "board_base_ts": self.server.board_base_ts, "tailscale": self.server.ts_name,
                                    "ai": not self.server.no_ai and bool(ai.claude_path()),
                                    "version": hub.version(),
                                    "git": git_status(pr.space)})
                elif p.startswith("/api/channel/"):
                    self.send(200, pr.messages(p.rsplit("/", 1)[1]))
                elif p == "/api/doc":
                    self.send(200, pr.read_doc(q.get("path", "")))
                elif p == "/api/sheet":
                    self.send(200, pr.read_sheet(q.get("name", "")))
                elif p == "/api/history":
                    self.send(200, {"name": q.get("name", ""), "text": pr.read_history(q.get("name", ""))})
                elif p == "/api/todo":   # "rev": send it back as "base" with an edit
                    self.send(200, [dict(hub.without_logins(t), rev=hub.todo_rev(t)) for t in pr.todos()])
                elif p == "/api/calendar":
                    self.send(200, [dict(hub.without_logins(e), rev=hub.event_rev(e)) for e in pr.events()])
                elif p == "/api/calendar.ics":   # the file Google or Apple Calendar imports
                    f = pr._try(pr.dir / "calendar" / f"{pr.slug}.ics")
                    self.send(200, f.read_bytes() if f and f.is_file() else b"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n",
                              "text/calendar; charset=utf-8")
                elif p == "/api/search":
                    lim = search_limit(q)
                    self.send(200, pr.search(q.get("q", ""), lim))
                elif p == "/api/guide":
                    self.send(200, pr.guide_doc())
                elif p == "/api/logo":
                    f = pr.logo()
                    if not f:
                        raise ValueError("no logo")
                    self.send(200, f.read_bytes(), "image/png", csp="default-src 'none'; frame-ancestors 'self'", frame="SAMEORIGIN")
                elif p == "/api/file":
                    f, (ctype, kind) = pr.file_path(q.get("name", ""))
                    if not f.is_file():
                        raise ValueError("no such file")
                    # HTML runs in a sandbox: its own origin, no scripts, no forms. Others may only be framed by us.
                    csp = ("sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; font-src 'self' data:"
                           if kind == "html" else "default-src 'none'; img-src 'self'; frame-ancestors 'self'"
                           if kind != "pdf" else None)
                    self.send(200, f.read_bytes(), ctype, csp=csp or "frame-ancestors 'self'", frame="SAMEORIGIN")
                else:
                    self.send(404, {"error": "not found"})
        except hub.GitError as e:
            self.send(503, {"error": str(e)})
        except ValueError as e:
            self.send(400, {"error": str(e)})

    def ask(self, b, q):
        """Stream an "Ask AI" run as JSON lines (no lock held: its tools call back into this server)."""
        who = hub.clean_name(self.by(b))
        pr = self.project(q)
        if self.server.no_ai:
            return self.send(400, {"error": "The AI panel is switched off on this computer."})
        context = ai_context(pr, b.get("page_path"))
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'none'")
        self.end_headers()

        def write(d):
            self.wfile.write((json.dumps(d, ensure_ascii=False) + "\n").encode())
            self.wfile.flush()
        page = str(b.get("page") or "")[:200]
        images = []
        for name in (b.get("images") or [])[:4]:   # pictures already uploaded to this project's files
            try:
                f, (ctype, kind) = pr.file_path(str(name))
            except ValueError:
                continue
            if kind == "image" and f.is_file() and f.stat().st_size <= 5_000_000:
                images.append((ctype, f.read_bytes()))
        try:
            ai.run(b.get("message"), who, f"{pr.info()['name']} (id {pr.slug})", pr.slug, page, context,
                   b.get("session"),
                   f"http://127.0.0.1:{self.server.app_port}", write, images, model=b.get("model"), login=self.login())
        except hub.GitError as e:
            write({"t": "error", "text": str(e)})
        except (BrokenPipeError, ConnectionResetError):
            pass

    def project(self, q):
        """The project named by ?p=<slug>; the first project when none is given."""
        slug = q.get("p") or (self.projects() or [{"slug": ""}])[0]["slug"]
        if self.server.via_ts and slug not in {x["slug"] for x in self.projects()}:
            raise ValueError(f"no project {str(slug)[:60]!r}")   # hidden, clashing or missing: one answer
        return hub.Project(slug)

    # ---- writes: each one changes files, then commits them ----
    def do_POST(self):
        refresh_boards_rules(self.server)
        if not self.guard(True):
            return
        u = urlparse(self.path)
        p = u.path
        q = {k: v[0] for k, v in parse_qs(u.query).items()}
        try:
            b = self.body(22 * 1024 * 1024 if p == "/api/upload" else MAX_SHEET_BODY if p in ("/api/sheet", "/api/sheets") else None)
            if p == "/api/ask":
                return self.ask(b, q)
            if p in ("/api/sync", "/api/update"):   # one at a time, but no file lock held during network work:
                with LOCK:                           # sync_space takes each space's lock only for its local steps
                    return self.sync_or_update(p)
            if p == "/api/spaces":
                if self.server.via_ts:
                    self.send(403, {"error": "Add spaces from the computer that runs Multaqa."})
                    return
                hub.clean_name(self.by(b))
                sp = hub.add_space(str(b.get("kind", "")), b.get("name", ""), b.get("url", ""),
                                   owner=self.server.ts_owner, lock=LOCK)
                try:
                    if self.server.ts_name:
                        refresh_boards_rules(self.server)
                    else:
                        with _boards_rules["lock"]:
                            restart_boards(self.server)
                    info = self.space_info(sp)
                except (OSError, subprocess.SubprocessError, hub.GitError) as e:
                    made = " Created the private GitHub repo." if b.get("kind") == "github" else ""
                    self.send(500, {"error": f"Added {sp.name}.{made} Reload Spaces and check the whiteboard. {e}"})
                    return
                self.send(200, info)
                return
            with LOCK, hub.all_data_locks():   # the whole read-change-save: no Sync from another process slips in
                who, login = hub.clean_name(self.by(b)), self.login()
                failure = None

                def commit(paths, msg):
                    nonlocal failure
                    try:
                        hub.commit(paths, msg, login)
                    except (hub.CommitError, hub.GitError, OSError) as e:
                        failure = str(e)

                def saved(result):
                    if failure is None:
                        self.send(200, result)
                    else:
                        self.send(500, {"saved": True, "committed": False, "result": result,
                                        "error": f"Saved to the files, but not committed to Git ({failure}). "
                                                 "Don't submit again. Check Git on the computer, then Sync."})

                if p == "/api/projects":
                    sid = b.get("space") or None
                    if self.server.via_ts:   # from a phone: only into a space this login may open, named explicitly
                        ok = [sp for sp in hub.spaces() if self.visible(sp)]
                        if sid is None and ok:
                            sid = ok[0].id
                        if not any(sp.id == sid for sp in ok):
                            raise ValueError("pick a space you can open")
                    slug = b.get("slug") or None
                    if self.server.via_ts:   # from a phone: always a random ending, so the answer never depends on
                        import secrets       # which ids exist in spaces this login can't see
                        base = (slug or hub.re.sub(r"[^a-z0-9]+", "-", hub.one_line(b.get("name"), 60).lower()).strip("-"))[:33].strip("-")
                        slug = f"{base or 'project'}-{secrets.token_hex(3)}"
                    # Resolve Git status before writing. A timeout here must not invite a duplicate creation.
                    space = hub.get_space(sid) if sid else hub.spaces()[0]
                    local_only = not space.remote()
                    pr = hub.create_project(b.get("name"), slug, b.get("description", ""), space.id)
                    commit([pr.dir, pr.board], f"projects: add {pr.slug} ({who})")
                    saved(pr.info(local_only=local_only))
                    return
                pr = self.project(q)
                tag = pr.slug
                if p.startswith("/api/todo/") and p.endswith("/edit"):
                    tid = p.split("/")[3]
                    out = pr.update_todo(tid, b, who, login)   # only the fields sent change; "base" guards stale forms
                    commit([pr.todo], f"{tag}/todo: {tid} edited ({who})")
                    saved(dict(hub.without_logins(out), rev=hub.todo_rev(out)))
                    return
                if p.startswith("/api/calendar/") and p.endswith("/edit"):
                    eid = p.split("/")[3]
                    out = pr.update_event(eid, b, who, login)
                    commit([pr.cal.parent], f"{tag}/calendar: {eid} changed ({who})")
                    saved(dict(hub.without_logins(out), rev=hub.event_rev(out)))
                    return
                if p == "/api/react":
                    name = str(b.get("channel", ""))
                    f, out = pr.react(name, str(b.get("key", "")), b.get("emoji", ""), who, b.get("on", True) is not False)
                    commit([f], f"{tag}/{name}: reaction from {who}")
                    saved(out)
                    return
                if p == "/api/boards":
                    out = pr.add_board(b.get("title"))
                    commit(out.pop("paths"), f"{tag}: new whiteboard {out['name']} ({who})")
                    saved(out)
                    return
                if p == "/api/sheets":
                    out = pr.add_sheet(b.get("title"), b.get("rows"))
                    commit([pr.sheet_path(out["name"])], f"{tag}/sheets: new sheet {out['name']} ({who})")
                elif p in ("/api/sheet", "/api/sheet/shape", "/api/sheet/setup"):
                    name = b.get("name")
                    if p == "/api/sheet":
                        out = pr.edit_sheet(name, b.get("changes"), b.get("layout"), b.get("base"), b.get("whole") is True)
                    elif p == "/api/sheet/shape":
                        out = pr.shape_sheet(name, b.get("op"), b.get("axis"), b.get("at"), b.get("count"), b.get("layout"))
                    else:
                        out = pr.setup_sheet(name, b.get("title"), b.get("widths"), b.get("freeze"))
                    if out.pop("changed", True):
                        commit([pr.sheet_path(name)], f"{tag}/sheets: {name} edited ({who})")
                elif p.startswith("/api/channel/"):
                    name = p.rsplit("/", 1)[1]
                    f = pr.post(name, who, b.get("text"), login=login, reply_to=b.get("reply_to") or None)
                    commit([f], f"{tag}/{name}: message from {who}")
                    at, by = pr.last_post   # the message just written (not simply the last one in the files)
                    out = [m for m in pr.messages(name) if m["at"] == at and m["by"] == by][-1]
                elif p == "/api/upload":
                    try:
                        data = base64.b64decode(str(b.get("data", "")), validate=True)
                    except ValueError:
                        raise ValueError("The file didn't arrive intact; try again.")
                    out = pr.save_file(b.get("name"), data)
                    commit([pr.files_dir / out["name"]], f"{tag}/files: {out['name']} ({who})")
                elif p == "/api/channels":
                    d = pr.add_channel(b.get("name"), b.get("topic"))
                    commit([d], f"{tag}: new channel #{d.name} ({who})")
                    out = {"name": d.name}
                elif p == "/api/doc":
                    out = pr.save_doc(b.get("path"), b.get("text"), b.get("base_mtime"))
                    commit([pr.doc_path(b["path"])], f"{tag}/docs: {b['path']} ({who})")
                elif p == "/api/guide":
                    out = pr.save_guide(b.get("text"), b.get("base_mtime"))
                    commit([pr.dir / "CLAUDE.md"], f"{tag}: AI guide (CLAUDE.md) updated ({who})")
                elif p == "/api/doc/move":
                    out = pr.move_doc(b["from"], b["to"])
                    commit([pr.docs_dir], f"{tag}/docs: move {b['from']} to {b['to']} ({who})")
                elif p == "/api/todo":
                    out = pr.add_todo(b, who, login)
                    commit([pr.todo], f"{tag}/todo: add {out['id']} ({who})")
                elif p.startswith("/api/todo/") and p.endswith("/comment"):
                    tid = p.split("/")[3]
                    out = pr.comment_todo(tid, who, b.get("text"), login)
                    commit([pr.todo], f"{tag}/todo: comment on {tid} ({who})")
                elif p.startswith("/api/todo/") and p.endswith("/done"):
                    tid = p.split("/")[3]
                    out = pr.tick_todo(tid, b.get("done", True), who, login)
                    commit([pr.todo], f"{tag}/todo: {'done' if b.get('done', True) else 'reopen'} {tid} ({who})")
                elif p == "/api/calendar":
                    out = pr.add_event(b, login)
                    commit([pr.cal.parent], f"{tag}/calendar: add {out['id']} ({who})")
                else:
                    self.send(404, {"error": "not found"})
                    return
            saved(hub.without_logins(out))
        except hub.LockBusy as e:
            self.send(503, {"error": f"Nothing was saved: {e}"})
        except (hub.GitError, OSError) as e:
            self.send(503, {"error": str(e)})
        except (ValueError, KeyError) as e:
            self.send(400, {"error": str(e)})


def ai_context(pr, open_doc=None):
    """What the Ask AI panel knows at the start of a run, so it can skip the looking-around calls."""
    info, todos = pr.info(), pr.todos()
    out = [f"{info['name']}: {info['description']}"]
    g = pr.guide().strip()
    if g:
        out += ["", "Project guide (CLAUDE.md):", g[:6000]]
    out += ["", "Channels: " + ", ".join(f"#{c['name']} ({c.get('count', 0)} messages)" for c in pr.channels())]
    out += ["Docs: " + ", ".join(d["path"] for d in pr.doc_tree())]
    out += ["Sheets: " + (", ".join(f"{s['name']} ({s['title']})" for s in pr.sheets()) or "none")]
    out += ["Whiteboards: " + ", ".join(f"{b['name']} ({b['title']})" for b in pr.boards())]
    open_items = [t for t in todos if not t.get("done")]
    out += [f"TODO: {len(open_items)} open of {len(todos)}. Open items:"]
    out += [f"- {t['id']}: {t['text'][:140]}" + (f" ({t.get('who')})" if t.get("who") else "") for t in open_items[:40]]
    import datetime as _dt
    today = _dt.date.today().isoformat()
    soon = [e for e in pr.events() if e.get("end", e["start"]) >= today][:12]
    out += ["Coming up: " + ("; ".join(f"{e['start']} {e.get('time', '')} {e['title'][:80]}".replace("  ", " ") for e in soon) or "nothing")]
    if open_doc:
        try:
            d = pr.read_doc(str(open_doc))
            cut = len(d["text"]) > 16000
            out += ["", f'The open doc, path "{d["path"]}", as saved (rev: {d["mtime"]})' + (" (only its first 16,000 characters: read_doc "
                    "before changing it, and never rewrite_doc from this copy)" if cut else "") + ":",
                    "<<<", d["text"][:16000], ">>>"]
        except ValueError:
            pass
    return "\n".join(out)


APP_PATHS = ["server.py", "web", "tools", "whiteboard/server.py", "whiteboard/web"]
_about = {"behind": 0, "checked": 0.0}
STARTED = __import__("time").strftime("%Y-%m-%d %H:%M")
RUNNING = ""   # the app version this process started with; set in main()


def app_commit():
    """The newest commit that changed the app itself (not the content)."""
    r = hub.app_git("log", "-1", "--format=%h %cs", "--", *APP_PATHS)
    return r.stdout.strip()


def _check_remote():
    try:
        _fetch_app_status()
    except hub.GitError as e:
        print(e, file=sys.stderr, flush=True)


def _fetch_app_status():
    import time
    _about["checked"] = time.time()
    if hub.app_git("remote").stdout.strip() and hub.app_git("fetch", "-q").returncode == 0:
        r = hub.app_git("rev-list", "--count", "HEAD..@{u}", "--", *APP_PATHS)
        _about["behind"] = int(r.stdout.strip() or 0) if r.returncode == 0 else 0


_last_sync = {}   # only looked up for current, visible (space id, folder) pairs


_last_auto = {}
_last_checkpoint = {}
_last_push = {}


def sync_summary(visible, results, plain):
    parts = []
    for sp in visible:
        last = results.get((sp.id, sp.path))
        if last:
            parts.append((sp, last))
    if parts:
        latest = max(r["time"] for _, r in parts)
        return {"at": time.strftime("%H:%M", time.localtime(latest)), "ok": all(r["ok"] for _, r in parts),
                "message": "\n".join(f"{sp.name}: {_say(r, plain)}" for sp, r in parts),
                "spaces": [{"name": sp.name, "ok": r["ok"], "message": _say(r, plain),
                            "checkpoint": _last_checkpoint.get((sp.id, sp.path)), "push": _last_push.get((sp.id, sp.path))}
                           for sp, r in parts]}


def about():
    import time
    if time.time() - _about["checked"] > 600:   # look at GitHub at most every 10 minutes, in the background
        _about["checked"] = time.time()
        threading.Thread(target=_check_remote, daemon=True).start()
    commit, _, date = (RUNNING or app_commit()).partition(" ")
    waiting = _about["behind"] + (1 if RUNNING and app_commit() != RUNNING else 0)   # pulled but not restarted counts too
    return {"commit": commit, "date": date, "started": STARTED, "app_updates": waiting, "sync": _about.get("sync")}


def restart(srv):
    """Start this same command again, so new app code takes effect (whiteboards too). First waits (up to about
    20 s) for an Ask AI run to finish and then for the write lock, so no save or AI run is cut off. The AI run
    comes first: its tools write through this server, so they need the write lock while it runs. Both stay held
    until exec, so nothing new starts."""
    import time
    deadline = time.monotonic() + 60
    got_ai = ai.RUN_LOCK.acquire(timeout=max(0.1, deadline - time.monotonic()))
    got_lock = got_ai and LOCK.acquire(timeout=max(0.1, deadline - time.monotonic()))
    held, got_data = contextlib.ExitStack(), False
    if got_lock:
        try:
            held.enter_context(hub.all_data_locks(timeout=max(1, int(deadline - time.monotonic()))))   # no board save mid-way
            got_data = True
        except hub.CommitError:
            pass
    if not got_data:   # something is still running: don't cut it off; the new code waits for the next restart
        held.close()
        if got_lock:
            LOCK.release()
        if got_ai:
            ai.RUN_LOCK.release()
        _about["sync"] = {"at": time.strftime("%H:%M"), "ok": False,
                          "message": "Restart postponed: a save, Sync or AI run was still going. Press Update again in a minute."}
        return
    procs = list(getattr(srv, "board_procs", []))
    for p in procs:
        if p.poll() is None:
            p.terminate()
    for p in procs:
        try:
            p.wait(timeout=5)
        except subprocess.TimeoutExpired:
            p.kill()
            try:
                p.wait(timeout=5)   # reap it, so no zombie is left
            except subprocess.TimeoutExpired:
                pass
    restart_process()


def restart_process():
    """Start this server again in place. Windows has no real exec (os.execv would leave two processes
    fighting for the port), so there a new process starts after a short wait and this one exits."""
    argv = [sys.executable] + sys.argv
    if os.name == "nt":
        subprocess.Popen([sys.executable, "-c", "import subprocess, sys, time; time.sleep(2); "
                          "sys.exit(subprocess.call(sys.argv[1:]))"] + argv)
        os._exit(0)
    os.execv(sys.executable, argv)


def search_limit(q):
    n = q.get("n", "")
    return min(int(n.lstrip("0")[:6] or 0), hub.MAX_SEARCH) if n.isdecimal() else 30


def git_status(sp):
    r = sp.git("status", "-sb")
    lines = r.stdout.splitlines()
    remote = sp.git("remote")
    return {"branch": (lines or [""])[0].replace("## ", ""), "remote": bool(remote.stdout.strip()),
            "dirty": len(lines) > 1, "unavailable": bool(r.returncode or remote.returncode)}


def _say(r, plain):
    return r.get("plain", r.get("message", "")) if plain and r.get("private") else r.get("message", "")


def sync(sps=None, plain=False):
    """Sync the given spaces (all by default); one line per space when there is more than one. plain: leave out
    details that name projects in other spaces (for a phone)."""
    sps = hub.spaces() if sps is None else sps
    if not sps:
        return {"ok": True, "message": "Nothing to sync."}
    res = [(sp, sync_space(sp)) for sp in sps]
    res = [(sp, dict(r, message=_say(r, plain))) for sp, r in res]
    for _, r in res:
        r.pop("plain", None); r.pop("private", None)
    if len(res) == 1:
        return res[0][1]
    return {"ok": all(r.get("ok") for _, r in res),
            "message": "\n".join(f"{sp.name}: {r.get('message', '')}" for sp, r in res)}


def push_target(sp):
    """(url, "") when the space may push to url: origin has exactly one push address, and it is a folder on this
    computer or a GitHub repo that GitHub says is private right now. Otherwise ("", what's wrong): another host,
    several addresses, a URL that can't be read or GitHub not answering are all refused, so a space never ends
    up somewhere public. The push then goes to this url only."""
    r = sp.git("remote", "get-url", "--push", "--all", "origin")
    urls = [u.strip() for u in r.stdout.splitlines() if u.strip()] if r.returncode == 0 else []
    if len(urls) != 1:
        return "", "this space needs exactly one push address for origin."
    url = urls[0]
    if "://" not in url and "@" not in url and os.path.isabs(url) and os.path.isdir(url) \
            and (url.startswith("/") or (os.name == "nt" and re.match(r"^[A-Za-z]:[\\/]", url))):
        return url, ""   # a plain folder that exists on this computer (a bare repo); a drive letter only counts on Windows
    m = hub.GITHUB_RE.match(url)
    if not m:
        return "", "its push address isn't a GitHub repo Multaqa can check is private. Fix the remote, then Sync again."
    try:
        if hub._repo_is_public(m.group(1), m.group(2)):
            return "", "this space's GitHub repo is public now. Make it private on GitHub, then Sync again."
    except ValueError as e:
        return "", f"couldn't check that the GitHub repo is still private ({e}). Try again later."
    return url, ""


def push_problem(sp):
    return push_target(sp)[1]


def git_dir(run):
    r = run("rev-parse", "--absolute-git-dir")   # also works when .git is a worktree pointer
    if r.returncode or not r.stdout.strip():
        raise hub.GitError("Cannot find the Git folder. Check the repo on this computer.")
    return Path(r.stdout.strip())


def unfinished(run, folder):
    if any((folder / n).exists() for n in ("rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD",
                                           "REVERT_HEAD", "sequencer")):
        return True
    r = run("ls-files", "--unmerged")
    if r.returncode:
        raise hub.GitError("Could not check for Git conflicts. Check git status on this computer.")
    return bool(r.stdout)


CLAUDE_HELP = "Start Claude in the app folder and point it at the data repo with git -C <data folder>."


def rebase(run, folder, sha, data=True):
    """Only clean up a rebase started here. An operation begun during fetch belongs to somebody else."""
    head = run("rev-parse", "--verify", "HEAD")
    stash = run("rev-parse", "--verify", "-q", "refs/stash")
    if head.returncode or stash.returncode not in (0, 1) or unfinished(run, folder):
        return "A Git operation is in progress. Check git status on this computer."
    try:
        r = run("rebase", *(["--autostash"] if data else []), sha)
        failure = (r.stdout + r.stderr)[-1500:] if r.returncode else ""
    except hub.GitError as e:
        failure = str(e)
        r = None
    aborted = False
    if r is None or r.returncode:
        # Git may refuse because another rebase already owns the directory. Never abort it.
        for name in ("rebase-merge", "rebase-apply"):
            state = folder / name
            if not state.exists():
                continue
            ours = ("already a rebase-" not in failure and (state / "onto").is_file()
                    and (state / "orig-head").is_file() and (state / "onto").read_text().strip() == sha
                    and (state / "orig-head").read_text().strip() == head.stdout.strip())
            if not ours or run("rebase", "--abort").returncode:
                return "A rebase needs attention. Check git status on this computer.\n" + failure
            aborted = True
            break
    after = run("rev-parse", "--verify", "-q", "refs/stash")
    if unfinished(run, folder) or after.returncode not in (0, 1) or after.stdout != stash.stdout:
        return ("Git could not restore all local edits. Check git status and git stash list on the computer. "
                "Resolve conflicts and keep the stash until your edits are safe.")
    if r is None or r.returncode:
        if not data or r is None or not aborted:
            return "Rebase failed. Check git status on this computer.\n" + failure
        return ("Pull stopped on a conflict. Sync canceled its rebase. " + CLAUDE_HELP +
                " Run git -C <data folder> pull --rebase, resolve each conflict and finish the rebase. Then Sync again.\n" + failure)
    return ""


# Use the same exclusions for old spaces, even without a .gitignore.
# [y]: when an exclusion spells out a folder that .gitignore also names, "git add" refuses to save anything.
LOCAL_FILES = [":(exclude,glob)boards/.histor[y]/**"] + [
    ":(exclude,glob,icase)**/" + name
    for name in (".DS_Store", "Thumbs.db", "._*", "desktop.ini", "*.tmp", "*.sw[a-p]", "*.swap")
]


def checkpoint(sp, folder):
    if unfinished(sp.git, folder):
        raise hub.GitError("A conflict from the last Sync isn't finished. Check git status in the data folder. "
                           "Finish the Git operation before trying Sync again.")
    present = [m for m in MANAGED if (sp.path / m).exists()]
    if present:
        hub.commit_rels(present + LOCAL_FILES, "sync: changes made outside the web app", sp.path)
    _last_checkpoint[sp.id, sp.path] = time.strftime("%Y-%m-%d %H:%M")


def local_warning(sp):
    # Ignore rules never hide a tracked file. For new files ask Git what the checkpoint would see.
    for mode, exclude in (("--cached", []), ("--others", LOCAL_FILES)):
        paths = sp.git("ls-files", "-z", mode, "--exclude-standard", "--", *MANAGED, *exclude)
        if paths.returncode:
            return "Could not check local files. Check Git on this computer."
        for rel in paths.stdout.split("\0"):
            path = sp.path / rel
            if not rel or not path.is_file():
                continue
            if rel in hub.PLACEHOLDERS and path.stat().st_size == 0:
                continue
            problem = hub.team_path_problem(rel)
            if problem:
                return problem
    return ""


def sync_space(sp):
    """Checkpoint even offline. Fetch and push outside the file lock, with fixed push inputs."""
    try:
        result = _sync_space(sp)
    except (hub.CommitError, hub.GitError, OSError) as e:
        result = {"ok": False, "message": str(e)}
    warning = local_warning(sp)
    if warning and warning not in result["message"]:
        result["message"] += "\nWarning: " + warning
    _last_sync[sp.id, sp.path] = dict(result, time=time.time())
    return result


def _sync_space(sp):
    with hub.data_lock(data=sp.path):
        folder = git_dir(sp.git)
        checkpoint(sp, folder)
    remote = sp.git("remote")
    if remote.returncode:
        return {"ok": False, "message": "Could not check the Git remote. Check Git on this computer."}
    if not remote.stdout.strip():
        return {"ok": True, "message": "Saved on this computer (this space isn't on GitHub)."}
    if sp.git("fetch", "-q").returncode:
        return {"ok": False, "message": "Couldn't reach GitHub. Check the connection and sign-in, then Sync again."}
    with hub.data_lock(data=sp.path):
        checkpoint(sp, folder)   # a board save or a manual Git operation may have landed during fetch
        r = _sync(sp, folder)
    if not r.get("push"):
        return r
    tracking, sha, head = r.pop("push")
    try:
        failure = push_space(sp, tracking, sha, head)
    except (hub.GitError, OSError) as e:
        failure = str(e)
    note = r.pop("guide_note")
    return {"ok": False, "message": failure + note} if failure else r


def push_space(sp, up, sha, head):
    url, problem = push_target(sp)   # checked every time, right before the push
    if problem or not up.startswith("origin/"):
        return "Pulled, but NOT pushed: " + (problem or "this space doesn't track origin.")
    branch = up.split("/", 1)[1]
    p = sp.git("push", "--", url, f"{head}:refs/heads/{branch}")
    if p.returncode:
        return "Push failed. Check access and Sync again.\n" + (p.stdout + p.stderr)[-1500:]
    _last_push[sp.id, sp.path] = time.strftime("%Y-%m-%d %H:%M")
    if sp.git("update-ref", f"refs/remotes/{up}", head, sha).returncode:
        return "Pushed, but the tracking branch changed. Sync again to check it."
    return ""


def _sync(sp, folder):
    status = sp.git("status", "--porcelain", "--", *LOCAL_FILES)
    if status.returncode:
        return {"ok": False, "message": "Could not check the working folder. Check git status on this computer."}
    other = [l[3:] for l in status.stdout.splitlines()]
    upstream = sp.git("rev-parse", "--abbrev-ref", "@{u}")
    # Fail closed on what GitHub brings: one fetch, a fixed SHA, and every changed entry must be a plain file
    # under projects/ or boards/ (or the repo's own README/.gitignore/.gitattributes). A link or submodule
    # pushed by anyone could otherwise make a later save write outside the data folder.
    tracking = upstream.stdout.strip()
    if upstream.returncode or not tracking:
        return {"ok": False, "message": "No tracking branch. Check the Git remote on this computer."}
    up = sp.git("rev-parse", "--verify", f"refs/remotes/{tracking}^{{commit}}")
    sha = up.stdout.strip()
    if up.returncode or not re.fullmatch(r"[0-9a-f]{40,64}", sha) or sp.git("merge-base", "HEAD", sha).returncode:
        return {"ok": False, "message": "Couldn't compare with GitHub. " + CLAUDE_HELP}
    guides, deleting = [], set()
    bad = (data_change_problem(f"HEAD...{sha}", sp, guides=guides)
           or data_change_problem(f"{sha}...HEAD", sp, deleting=deleting)
           or hub.data_tree_problem(sha, sp.path, deleting=deleting, legacy=True))
    plain = "Not synced: this space needs a look on the computer that runs Multaqa."
    if bad:
        return {"ok": False, "private": True, "plain": plain,
                "message": f"Not synced. Check the data repo ({bad}). " + CLAUDE_HELP}
    clash = hub.slug_clash(sha, sp)
    if clash:
        return {"ok": False, "private": True, "plain": plain,
                "message": f"Not synced: GitHub has a project called {clash}, and another space on this computer "
                "has one with that name too. Rename one of them first, so nothing is saved to the wrong place."}
    guide_note = ""
    for path in guides:
        author = sp.git("log", "-1", "--format=%an", f"HEAD..{sha}", "--", path)
        who = " ".join(author.stdout.split())[:120] or "an unknown author"
        guide_note += f"\n{path}: AI guide changed by {who}. Every AI reads it."
    try:
        error = rebase(sp.git, folder, sha)
    finally:
        hub.invalidate_version()
    if error:
        return {"ok": False, "message": error}
    current = sp.git("rev-parse", "--verify", "HEAD")
    head = current.stdout.strip()
    if current.returncode or not re.fullmatch(r"[0-9a-f]{40,64}", head):
        return {"ok": False, "message": "Could not check the commit to push." + guide_note}
    note = ("\nNot synced (commit these yourself if they belong): " + ", ".join(other[:10])) if other else ""
    result = {"ok": True, "message": "Up to date with GitHub." + guide_note + note}
    if head != sha:
        # Two legal append-only files can merge into one oversized file.
        bad = data_change_problem(f"{sha}..{head}", sp)
        if bad:
            return {"ok": False, "message": f"Not pushed. Check the merged file on this computer ({bad})." + guide_note}
        result["guide_note"] = guide_note
        result["push"] = (tracking, sha, head)
    return result


DATA_TOP = hub.DATA_TOP


def data_change_problem(rng, sp=None, *, guides=None, deleting=None):
    """"" if every change in the range is a regular file under projects/ or boards/ (or a top file above),
    else what's wrong."""
    d = hub.git("diff", "--no-renames", "--raw", "-z", rng, data=sp.path if sp else None)
    if d.returncode:
        return "git diff failed"
    parts = d.stdout.split("\0")
    i = 0
    while i < len(parts) - 1:
        meta, path = parts[i], parts[i + 1]
        i += 2
        if not meta:
            continue
        fields = meta.lstrip(":").split()
        if len(fields) < 5:
            return "unreadable change"
        new_mode, new_blob, status = fields[1], fields[3], fields[4]
        if ".." in path.split("/") or not (path.startswith(("projects/", "boards/")) or path in DATA_TOP):
            return path
        if status != "D" and new_mode not in ("100644", "100755"):
            return path + " is a link or submodule"
        # Git's own rule files change what is committed and how files merge: never taken from a push
        if hub.git_rule_name(path) and (status != "D" or "/" not in path):
            return path + " (Git rule files are not synced; change them by hand if really needed)"
        if status == "D" and deleting is not None:
            deleting.add(path)
        if guides is not None and hub.project_guide(path):
            guides.append(path)
        if status != "D" and "/" in path:
            problem = hub.team_path_problem(path)
            if problem:
                return problem
        if status != "D":   # sizes are checked before anything is checked out or read
            size = hub.git("cat-file", "-s", new_blob, data=sp.path if sp else None).stdout.strip()
            limit = hub.files.sync_limit(path)
            if not size.isdigit() or int(size) > limit:
                return f"{path} is too big ({int(size) // 1_000_000 if size.isdigit() else '?'} MB; the limit is {limit // 1_000_000} MB)"
    return ""


def update_app():
    """Get the newest app code (the app repo only; it holds no data)."""
    try:
        run = hub.app_git
        if not run("remote").stdout.strip():
            return {"ok": False, "message": "The app folder isn't connected to GitHub."}
        folder = git_dir(run)
        status = run("status", "--porcelain", "--untracked-files=no")
        if status.returncode or status.stdout.strip() or unfinished(run, folder):
            return {"ok": False, "message": "The app folder has local code changes; commit or undo them first."}
        # Separate the network operation so a fetch timeout can never abort an unrelated rebase.
        if run("fetch", "-q").returncode:
            return {"ok": False, "message": "Couldn't fetch the app. Check the connection and sign-in."}
        up = run("rev-parse", "--verify", "@{u}^{commit}")
        if up.returncode or not re.fullmatch(r"[0-9a-f]{40,64}", up.stdout.strip()):
            return {"ok": False, "message": "Check the app's Git tracking branch on this computer."}
        error = rebase(run, folder, up.stdout.strip(), data=False)
        if error:
            return {"ok": False, "message": error}
    except (hub.GitError, OSError) as e:
        return {"ok": False, "message": str(e)}
    return {"ok": True, "message": "The app is up to date."}


def auto_sync(minutes):
    """Use the same checkpoint, checks and results as manual Sync, including local-only spaces."""
    while True:
        time.sleep(minutes * 60)
        for sp in hub.spaces():
            with LOCK:
                try:
                    sync_space(sp)
                except Exception as e:   # keep the loop alive whatever happens
                    _last_sync[sp.id, sp.path] = {"time": time.time(), "ok": False, "message": str(e)}
                _last_auto[sp.id, sp.path] = _last_sync[sp.id, sp.path]


def start_boards(srv, default, closed=False):
    """One whiteboard server for every board of every project (each picked with ?b=NAME)."""
    if srv.no_board:
        return
    cmd = [sys.executable, str(hub.ROOT / "whiteboard" / "server.py"), "--board", default,
           "--port", str(srv.board_port), "--frame-from", srv.frame_from]
    for sp in _boards_spaces(closed):
        hub.files.private_dir(sp.boards_dir)
        cmd += ["--boards-dir", str(sp.boards_dir)]
        if srv.ts_name:   # who may open this space's boards from a phone (same rule as Handler.visible), for every space
            allowed = [] if closed else (sp.phone if sp.phone is not None else ([srv.ts_owner] if not sp.remote() else sorted(srv.ts_allow)))
            cmd += ["--dir-allow", f"{sp.boards_dir}|{','.join(allowed)}"]
    if srv.ts_name:
        cmd += ["--tailscale", f"{srv.ts_name}:{srv.ts_board_port}", "--tailscale-allow", ",".join(sorted(srv.ts_allow)),
                "--tailscale-listen", str(srv.ts_board_listen)]
    srv.board_default = default
    srv.board_procs.append(subprocess.Popen(cmd))
    srv.board_base = f"http://127.0.0.1:{srv.board_port}"
    srv.board_base_ts = f"https://{srv.ts_name}:{srv.ts_board_port}" if srv.ts_name else ""


def phone_rules(srv):
    """Who may open each space's boards from a phone, as start_boards would pass it to the whiteboard server."""
    sps = hub.spaces()
    rules = [(sp.id, str(sp.boards_dir),
              tuple(sp.phone if sp.phone is not None else ([srv.ts_owner] if not sp.remote() else sorted(srv.ts_allow))))
             for sp in sps]
    return (tuple(rules), bool(hub._spaces_cache.get("broken")))


_boards_rules = {"sig": None, "lock": threading.Lock()}


def refresh_boards_rules(srv):
    """The whiteboard server only learns its phone rules when it starts. When the rules change (a space's phone list
    edited, or the spaces file broken or gone so phones are shut out) it is restarted with the new ones; while it
    restarts nothing answers on its ports, so a phone is refused rather than served with the old rules.
    If the rules cannot be worked out, it is restarted with an empty allow-list for every space (no phone gets in)
    and the next good read restarts it again with the real rules."""
    if srv.no_board or not srv.ts_name:
        return
    with _boards_rules["lock"]:
        try:
            sig = phone_rules(srv)
            closed = False
        except Exception as e:
            print(f"could not work out the phone rules, phones shut out of the whiteboards: {e}", file=sys.stderr, flush=True)
            sig, closed = "error", True
        if _boards_rules["sig"] is None and not closed:   # the rules the whiteboard started with, read fine
            _boards_rules["sig"] = sig
        elif sig != _boards_rules["sig"]:   # (an unreadable first check is not a baseline: shut the phones out now)
            _boards_rules["sig"] = sig
            try:
                restart_boards(srv, closed=closed)
            except Exception as e:   # could not start with the real rules: shut phones out and try again next time
                print(f"could not restart the whiteboards with the new phone rules: {e}", file=sys.stderr, flush=True)
                _boards_rules["sig"] = "error"
                if not closed:
                    restart_boards(srv, closed=True)


def watch_boards_rules(srv, seconds=2.0):
    while True:
        time.sleep(seconds)
        try:
            refresh_boards_rules(srv)
        except Exception as e:
            print(f"could not refresh the whiteboard rules: {e}", file=sys.stderr, flush=True)


def _boards_spaces(closed):
    try:
        return hub.spaces()
    except Exception:
        if not closed:
            raise
        return list(getattr(hub, "_spaces_cache", {}).get("list") or [])   # the last good folders, every phone shut out


def restart_boards(srv, closed=False):
    """After a space is added: the whiteboard server starts again with every space's boards folder."""
    if srv.no_board:
        return
    for b in list(srv.board_procs):
        b.terminate()
        try:
            b.wait(5)
        except subprocess.TimeoutExpired:
            b.kill()
        srv.board_procs.remove(b)
    start_boards(srv, getattr(srv, "board_default", "main"), closed)


def check_space(sp):
    """"" if the space is plain Multaqa data, else what's wrong (startup)."""
    sp.git("config", "core.symlinks", "false")   # a link pushed to the data repo checks out as a plain file
    if not sp.projects_dir.is_dir():
        if not (sp.path / ".git").exists():
            return (f"no data folder at {sp.path}. Make one with: python3 tools/setup.py init   "
                    "(or get your team's with: python3 tools/setup.py data <repo URL>)")
        # a Git repo with no projects yet (git does not keep empty folders): make the two folders
        hub.files.private_dir(sp.projects_dir)
        hub.files.private_dir(sp.boards_dir)
    if sp.git("rev-parse", "HEAD").returncode == 0:
        bad = hub.data_tree_problem("HEAD", sp.path, startup=True)
        if bad:
            return f"the data repo at {sp.path} holds something that isn't plain team data ({bad}); fix it there (git rm it)"
    warning = local_warning(sp)
    if warning:
        print(f"{sp.name}: Warning: {warning}", flush=True)
    links = [str(p) for p in sp.path.rglob("*") if p.is_symlink() and ".git" not in p.parts]
    if links:
        return "the data folder has links in it, which Multaqa refuses: " + ", ".join(links[:5])
    if sp.git("rev-parse", "HEAD").returncode == 0:
        clash = hub.slug_clash("HEAD", sp)
        if clash:   # not fatal: hub.Project already refuses a clashing id; say so in the log
            print(f"warning: space {sp.name}: project {clash} clashes with another space; it stays closed until renamed", flush=True)
    return ""


def main():
    global RUNNING
    RUNNING = app_commit()
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--port", type=int, default=8796)
    ap.add_argument("--board-port", type=int, default=8797, help="port of the whiteboard server (one server serves every project's boards)")
    ap.add_argument("--no-board", action="store_true")
    ap.add_argument("--no-ai", action="store_true", help="switch off the Ask AI panel")
    ap.add_argument("--tailscale", default="", metavar="NAME.ts.net",
                    help="also answer at this Tailscale address (after `tailscale serve`), e.g. my-mac.tail1234.ts.net")
    ap.add_argument("--tailscale-allow", default="", metavar="LOGINS",
                    help="comma-separated Tailscale logins allowed in over Tailscale (required with --tailscale)")
    ap.add_argument("--tailscale-board-port", type=int, default=8443, help="HTTPS port tailscale serves the whiteboard on")
    ap.add_argument("--tailscale-https-port", type=int, default=443, help="HTTPS port tailscale serves the app on")
    ap.add_argument("--tailscale-port", type=int, default=8786, help="local port only tailscale serve talks to (the app)")
    ap.add_argument("--tailscale-board-listen", type=int, default=8787, help="local port only tailscale serve talks to (whiteboards)")
    ap.add_argument("--auto-sync", type=float, default=5, metavar="MINUTES",
                    help="get the team's latest content from GitHub this often (0 = off; default 5)")
    a = ap.parse_args()
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), Handler)
    srv.daemon_threads, srv.via_ts = True, False
    srv.hosts = {f"127.0.0.1:{a.port}", f"localhost:{a.port}"}
    srv.origins = {f"http://{h}" for h in srv.hosts}
    srv.no_board, srv.board_port, srv.board_procs = a.no_board, a.board_port, []
    srv.no_ai, srv.app_port = a.no_ai, a.port
    srv.board_base = srv.board_base_ts = ""
    srv.frame_from = f"http://127.0.0.1:{a.port} http://localhost:{a.port}"
    srv.ts_name, srv.ts_board_port = a.tailscale.lower().strip(), a.tailscale_board_port
    srv.ts_allow = {x.strip().lower() for x in a.tailscale_allow.split(",") if x.strip()}
    srv.ts_owner = next((x.strip().lower() for x in a.tailscale_allow.split(",") if x.strip()), "")
    if srv.ts_name and not srv.ts_allow:
        ap.error("--tailscale needs --tailscale-allow with the Tailscale logins (e-mails) that may use it")
    if srv.ts_name:
        if not re.match(r"^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net\Z", srv.ts_name):
            ap.error("--tailscale: your Mac's full Tailscale name, ending in .ts.net")
        ts_origin = f"https://{srv.ts_name}" + ("" if a.tailscale_https_port == 443 else f":{a.tailscale_https_port}")
        srv.frame_from += " " + ts_origin   # the whiteboard may be framed by the phone's page
    srv.ts_board_listen = a.tailscale_board_listen
    bad = hub.spaces_file_problem()
    if bad:
        ap.error(bad)
    for sp in hub.spaces():
        bad = check_space(sp)
        if bad:
            ap.error(f"space {sp.name}: {bad}")
    hub._spaces_cache["key"] = None   # the folders check_space made are now in place: read the spaces again
    projects = hub.projects()
    start_boards(srv, projects[0]["slug"] if projects else "main")
    refresh_boards_rules(srv)   # remembers the rules the whiteboard server started with
    if srv.ts_name and not srv.no_board:
        threading.Thread(target=watch_boards_rules, args=(srv,), daemon=True).start()
    if a.auto_sync > 0:
        threading.Thread(target=auto_sync, args=(max(1.0, a.auto_sync),), daemon=True).start()
    if srv.ts_name:
        # A second listener, only for tailscale serve: same app, but every request must carry a listed login.
        ts = ThreadingHTTPServer(("127.0.0.1", a.tailscale_port), Handler)
        ts.daemon_threads, ts.via_ts = True, True
        for k in ("no_ai", "app_port", "no_board", "board_port", "board_procs", "board_base", "board_base_ts", "frame_from", "ts_name",
                  "ts_board_port", "ts_board_listen", "ts_allow", "ts_owner"):
            setattr(ts, k, getattr(srv, k))
        ts.hosts = {f"{srv.ts_name}:{a.tailscale_https_port}", f"127.0.0.1:{a.tailscale_port}", f"localhost:{a.tailscale_port}"}
        if a.tailscale_https_port == 443:
            ts.hosts.add(srv.ts_name)
        ts.origins = {ts_origin}
        threading.Thread(target=ts.serve_forever, daemon=True).start()
    print(f"Multaqa on http://127.0.0.1:{a.port}" +
          (f" and {ts_origin} (tailscale serve -> 127.0.0.1:{a.tailscale_port})" if srv.ts_name else "") +
          (f"  whiteboards {srv.board_base}" if srv.board_base else "") + "  (Ctrl-C to stop)", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        for b in srv.board_procs:
            b.terminate()


if __name__ == "__main__":
    try:
        main()
    except hub.GitError as e:
        sys.exit(str(e))
