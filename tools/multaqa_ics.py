"""Render calendar exports for both web saves and tools/make-ics.py."""
import datetime
import re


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


def when_lines(e, start, last):
    """All-day events as dates; a meeting with a time in the viewer's local time (floating), with its length."""
    if e.get("time"):
        h, m = map(int, e["time"].split(":"))
        t0 = datetime.datetime.combine(start, datetime.time(h, m))
        t1 = t0 + datetime.timedelta(minutes=int(e.get("duration", 60)))
        return [f"DTSTART:{t0:%Y%m%dT%H%M%S}", f"DTEND:{t1:%Y%m%dT%H%M%S}"]
    return [f"DTSTART;VALUE=DATE:{start:%Y%m%d}", f"DTEND;VALUE=DATE:{last + datetime.timedelta(days=1):%Y%m%d}"]


UID_SUFFIX_RE = re.compile(r"^[a-z0-9.-]{1,40}\Z")


def uid_suffix(meta):
    """The part after the @ in every event's UID. New calendars use "multaqa"; a project can keep the suffix its
    calendar subscribers already have by setting "ics_uid_suffix" in project.json (a-z, 0-9, dot, dash; 1-40)."""
    v = (meta or {}).get("ics_uid_suffix")
    return v if isinstance(v, str) and UID_SUFFIX_RE.match(v) else "multaqa"


def render(events, slug, calname, suffix="multaqa"):
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Multaqa//calendar//EN",
             "CALSCALE:GREGORIAN", f"X-WR-CALNAME:{esc(calname)}"]
    for e in events:
        start = datetime.date.fromisoformat(e["start"])
        last = datetime.date.fromisoformat(e.get("end", e["start"]))
        if last < start:
            raise ValueError(f"{e['id']}: end before start")
        desc = "\n".join(x for x in [f"Who: {e['who']}" if e.get("who") else "", f"Where: {e['where']}" if e.get("where") else "",
                                      e.get("notes", "")] if x)
        lines += ["BEGIN:VEVENT",
                  f"UID:{e['id']}@{slug}.{suffix}",
                  f"DTSTAMP:{stamp}",
                  *(when_lines(e, start, last)),
                  f"SUMMARY:{esc(e['title'])}"]
        if e.get("where"):
            lines.append(f"LOCATION:{esc(e['where'])}")
        if desc:
            lines.append(f"DESCRIPTION:{esc(desc)}")
        lines.append("END:VEVENT")
    lines.append("END:VCALENDAR")
    return ("\r\n".join(fold(l) for l in lines) + "\r\n").encode("utf-8")
