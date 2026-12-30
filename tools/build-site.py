#!/usr/bin/env python3
"""Build the read-only copy for GitHub Pages: site/ = web/ + data.json (+ <slug>.ics).

    python3 tools/build-site.py --space SPACE_ID [--space ANOTHER]

Only the spaces you name are exported (never every space by default, and never a space that lives only on this
computer unless --allow-local is given), and stored logins are left out.

GitHub Pages sites are PUBLIC, even from a private repo: everything in data.json can be read
by anyone with the address. Run this tool by hand and review the output before publishing.
"""
import argparse
import json
import pathlib
import shutil
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import hub  # noqa: E402

OUT = hub.ROOT / "site"


def _board_class():
    """whiteboard/server.py's Board (it writes the same text the whiteboard server's /api/board.md answers)."""
    import importlib.util
    spec = importlib.util.spec_from_file_location("multaqa_whiteboard", hub.ROOT / "whiteboard" / "server.py")
    mod = importlib.util.module_from_spec(spec)
    sys.path.insert(0, str(hub.ROOT / "tools"))
    spec.loader.exec_module(mod)
    return mod.Board


def board_text(p):
    """A project's whiteboards as text, read from the boards files of the project's own space (no server needed)."""
    Board = _board_class()
    parts = []
    for b in p.boards():
        try:
            f = hub.board_file(b["name"])
            if f.is_file():
                parts.append(f"# {b['title']}\n\n" + Board(str(f)).markdown())
        except (OSError, ValueError):
            pass
    return "\n\n".join(parts) or "No whiteboards in this project yet."


def export(projects, out):
    """Write web/ + data.json (+ logos, files, <slug>.ics) for these projects into the folder out (replaced)."""
    if out.exists():
        shutil.rmtree(out)
    shutil.copytree(hub.ROOT / "web", out)
    data = {"projects": projects, "p": {}}
    for info in projects:
        p = hub.Project(info["slug"])
        hist = {n: p.read_history(n) for n in p.history()}
        data["p"][p.slug] = {
            "state": {"project": info, "channels": p.channels(), "docs": p.doc_tree(), "sheets": p.sheets(), "links": p.links(),
                      "history": sorted(hist), "boards": p.boards(), "board": "", "version": hub.version(), "git": {}},
            "messages": {c["name"]: p.messages(c["name"]) for c in p.channels()},
            "docs": {d["path"]: p.read_doc(d["path"]) for d in p.doc_tree()},
            "sheets": {s["name"]: p.read_sheet(s["name"]) for s in p.sheets()},
            "history": hist, "todo": hub.without_logins(p.todos()), "calendar": hub.without_logins(p.events()),
            "board": board_text(p),
        }
        data["p"][p.slug]["state"]["files"] = p.files()
        if p.logo():
            (out / "logos").mkdir(parents=True, exist_ok=True)
            (out / "logos" / f"{p.slug}.png").write_bytes(p.logo().read_bytes())
        # Uploads: only regular files the app accepts. HTML is published as plain text (name + ".txt"):
        # a static host would serve it as a live page; the read-only viewer shows it in a sandboxed frame.
        dest = out / "files" / p.slug
        for f in p.files():
            src, (_, kind) = p.file_path(f["name"])
            dest.mkdir(parents=True, exist_ok=True)
            (dest / (f["name"] + (".txt" if kind == "html" else ""))).write_bytes(src.read_bytes())
        ics = p._try(p.dir / "calendar" / f"{p.slug}.ics")
        if ics and ics.is_file():
            shutil.copy(ics, out / f"{p.slug}.ics")
    slugs = {info["slug"] for info in projects}   # the home page's cards: only the exported projects
    data["home"] = hub.without_logins([c for c in hub.home_summary() if c["slug"] in slugs])
    (out / "data.json").write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    (out / ".nojekyll").write_text("")
    return data


def main():
    ap = argparse.ArgumentParser(description="Read-only public copy of the chosen spaces")
    ap.add_argument("--space", action="append", required=True, help="space id to export (repeat for more)")
    ap.add_argument("--allow-local", action="store_true", help="also allow spaces that live only on this computer")
    a = ap.parse_args()
    chosen = {}
    for sid in a.space:
        sp = hub.get_space(sid)   # unknown id: error
        if not sp.remote() and not a.allow_local:
            ap.error(f"space {sid} lives only on this computer; add --allow-local if you really mean to publish it")
        chosen[sid] = sp
    projects = [p for p in hub.projects() if p["space"] in chosen]
    export(projects, OUT)
    print(f"built {OUT.relative_to(hub.ROOT)}/ ({(OUT / 'data.json').stat().st_size // 1024} KB of data)")


if __name__ == "__main__":
    try:
        main()
    except hub.GitError as e:
        sys.exit(str(e))
