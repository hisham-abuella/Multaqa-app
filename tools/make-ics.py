#!/usr/bin/env python3
"""projects/<slug>/calendar/events.json -> calendar/<slug>.ics (all-day events and meetings).

    python3 tools/make-ics.py            # every project
    python3 tools/make-ics.py garden      # only these projects (the app passes the one it changed)

events.json: [{"id": "...", "start": "YYYY-MM-DD", "end": "YYYY-MM-DD" (last day, optional),
               "title": "...", "who": "...", "notes": "..."}]
"""
import datetime
import json
import os
import pathlib
import re
import sys
import tempfile

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import hub  # noqa: E402
ROOT = hub.DATA   # for messages; each project is built in its own space


def esc(s):
    return (s.replace("\\", "\\\\").replace(";", "\\;").replace(",", "\\,")
             .replace("\r", "").replace("\n", "\\n"))


def fold(line):
    # RFC 5545: lines over 75 octets continue on the next line after a space.
    b = line.encode("utf-8")
    parts = []
    while len(b) > 75:
        cut = 75
        while cut > 0 and (b[cut] & 0xC0) == 0x80:  # don't split a UTF-8 character
            cut -= 1
        parts.append(b[:cut].decode("utf-8"))
        b = b" " + b[cut:]
    parts.append(b.decode("utf-8"))
    return "\r\n".join(parts)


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
        top, d = pr.space.projects_dir, pr.dir
        src = plain(top, d / "calendar" / "events.json")
        if src.exists():
            meta = plain(top, d / "project.json")
            info = hub.loads(meta.read_text(encoding="utf-8")) if meta.exists() else {}
            info = info if isinstance(info, dict) else {}
            build(src, plain(top, d / "calendar" / f"{d.name}.ics"), info.get("name") or d.name, uid_suffix(info))


def when_lines(e, start, last):
    """All-day events as dates; a meeting with a time in the viewer's local time (floating), with its length."""
    if e.get("time"):
        h, m = map(int, e["time"].split(":"))
        t0 = datetime.datetime.combine(start, datetime.time(h, m))
        t1 = t0 + datetime.timedelta(minutes=int(e.get("duration", 60)))
        return [f"DTSTART:{t0:%Y%m%dT%H%M%S}", f"DTEND:{t1:%Y%m%dT%H%M%S}"]
    return [f"DTSTART;VALUE=DATE:{start:%Y%m%d}", f"DTEND;VALUE=DATE:{last + datetime.timedelta(days=1):%Y%m%d}"]


UID_SUFFIX_RE = re.compile(r"^[a-z0-9.-]{1,40}$")


def uid_suffix(meta):
    """The part after the @ in every event's UID. New calendars use "multaqa"; a project can keep the suffix its
    calendar subscribers already have by setting "ics_uid_suffix" in project.json (a-z, 0-9, dot, dash; 1-40)."""
    v = (meta or {}).get("ics_uid_suffix")
    return v if isinstance(v, str) and UID_SUFFIX_RE.match(v) else "multaqa"


def build(SRC, OUT, calname, suffix="multaqa"):
    events = json.loads(SRC.read_text(encoding="utf-8"))
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Multaqa//calendar//EN",
             "CALSCALE:GREGORIAN", f"X-WR-CALNAME:{esc(calname)}"]
    for e in events:
        start = datetime.date.fromisoformat(e["start"])
        last = datetime.date.fromisoformat(e.get("end", e["start"]))
        if last < start:
            raise SystemExit(f"{e['id']}: end before start")
        desc = "\n".join(x for x in [f"Who: {e['who']}" if e.get("who") else "", f"Where: {e['where']}" if e.get("where") else "",
                                      e.get("notes", "")] if x)
        lines += ["BEGIN:VEVENT",
                  f"UID:{e['id']}@{OUT.stem}.{suffix}",
                  f"DTSTAMP:{stamp}",
                  *(when_lines(e, start, last)),
                  f"SUMMARY:{esc(e['title'])}"]
        if e.get("where"):
            lines.append(f"LOCATION:{esc(e['where'])}")
        if desc:
            lines.append(f"DESCRIPTION:{esc(desc)}")
        lines.append("END:VEVENT")
    lines.append("END:VCALENDAR")
    # open(..., newline="") rather than Path.write_text(newline=...), which needs Python 3.10. Written to a temp
    # file and renamed over the old one, so a calendar app never reads half a file.
    fd, tmp = tempfile.mkstemp(dir=str(OUT.parent), prefix="." + OUT.name + ".", suffix=".tmp")
    try:
        with open(fd, "w", encoding="utf-8", newline="") as f:
            f.write("\r\n".join(fold(l) for l in lines) + "\r\n")
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, 0o644)
        os.replace(tmp, str(OUT))
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    print(f"wrote {OUT} ({len(events)} events)")


if __name__ == "__main__":
    main(sys.argv[1:])
