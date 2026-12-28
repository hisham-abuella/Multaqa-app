#!/usr/bin/env python3
"""projects/<slug>/calendar/events.json -> calendar/<slug>.ics (all-day events and meetings).

    python3 tools/make-ics.py            # every project
    python3 tools/make-ics.py garden      # only these projects

events.json: [{"id": "...", "start": "YYYY-MM-DD", "end": "YYYY-MM-DD" (last day, optional),
               "title": "...", "who": "...", "notes": "..."}]
"""
import json
import pathlib
import re
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import hub  # noqa: E402
from multaqa_ics import render, uid_suffix  # noqa: E402


SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")


def plain(root, p):
    """p, if nothing from root down to it is a link and it stays inside root (links pulled from Git could point anywhere)."""
    cur = root
    for part in p.relative_to(root).parts:
        cur = cur / part
        if cur.is_symlink():
            raise SystemExit(f"{cur} is a link; refusing it")
    if root.resolve() not in p.resolve().parents:
        raise SystemExit(f"{p} is outside {root}")
    return p


def main(slugs=None):
    if slugs:
        bad = [s for s in slugs if not SLUG_RE.match(s)]
        found = []
        for s in slugs:
            try:
                found.append(hub.Project(s))
            except ValueError:
                bad.append(s)
        if bad:
            raise SystemExit("no such project: " + ", ".join(bad))
    else:
        found = [hub.Project(p["slug"]) for p in hub.projects()]
    for pr in found:
        with hub.data_lock(data=pr.data):
            top, d = pr.space.projects_dir, pr.dir
            src = plain(top, d / "calendar" / "events.json")
            if src.exists():
                meta = plain(top, d / "project.json")
                info = hub.loads(meta.read_text(encoding="utf-8")) if meta.exists() else {}
                info = info if isinstance(info, dict) else {}
                build(src, plain(top, d / "calendar" / f"{d.name}.ics"), info.get("name") or d.name, uid_suffix(info))


def build(SRC, OUT, calname, suffix="multaqa"):
    events = json.loads(SRC.read_text(encoding="utf-8"))
    hub.atomic_write(OUT, render(events, OUT.stem, calname, suffix))
    print(f"wrote {OUT} ({len(events)} events)")


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except (ValueError, OSError, hub.GitError, hub.CommitError) as e:
        sys.exit(str(e))
