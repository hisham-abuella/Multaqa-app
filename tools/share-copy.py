#!/usr/bin/env python3
"""Build a view-only copy of one project from a list of what may be in it.

    python3 tools/share-copy.py local/share/garden.json      # writes local/share/garden-site/

Nothing goes online: the result is a folder to check first. Only the docs, sheets and whiteboards named in the
file are copied. Channels, tasks, the calendar, files, saved chats and the AI guide are never copied. Links to
anything left out become plain text. The build stops, and writes nothing, when a name in "never" (or in a column
named in "never_from") is anywhere in the copy, also inside a web address. It also stops for anything that looks like
a key, password, email address or phone number with a country code, a folder path of a computer, this computer's name or
user name, its Git name and email, a word in local/private-words.txt, or an image that carries text or location data.

The file (keep it in local/, which Git ignores):
  {"project": "garden", "docs": ["README.md"], "sheets": ["costs"], "boards": ["garden"],
   "drop_sections": {"README.md": ["Who is who"]},      headings to leave out, with their text
   "replace": [["old words", "new words"]],              in docs and sheets; each must be found (see missing_ok)
   "drop_board_text": ["Sam"],                           board items with exactly this text
   "never": ["Sam Example"], "never_from": [["people", "A"]],      names; or a sheet and its column of names
   "missing_ok": true,                                   for automatic updates: a "replace" that isn't found is only reported
   "keep_sections": {"README.md": ["Start", "Next"]},    all headings of a doc, in order, after drop_sections; any change stops the build
                                                         (with missing_ok, needed for each doc in drop_sections)
   "links_ok": ["https://docs.google.com/..."]}          links to shared files or meetings that may stay
Names are found whole, in either order, also across lines and cells; a first name alone is not. The old words of each
"replace" and each "drop_board_text" are protected like names, so a small change to them stops the build too.
"{today}" in the new words becomes the date.
"""
import importlib.util
import datetime
import json
import os
import pathlib
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import unicodedata
import urllib.parse

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import hub  # noqa: E402

MARK = '<meta name="multaqa-static" content="view-only copy">'
KEYS = {"project", "docs", "sheets", "boards", "drop_sections", "replace", "drop_board_text", "never", "never_from", "missing_ok", "keep_sections", "links_ok"}
BOARD_KEYS = ("id", "type", "text", "x", "y", "w", "h", "color", "background", "align", "fontSize", "from", "to", "points", "x1", "y1", "x2", "y2", "label")
LINK = re.compile(r"!?\[([^\]]*)\]\((#/[^)\s]*|file:[^)\s]*)\)")


# Arabic letters people swap, and Cyrillic and Greek letters that look like Latin ones
ALIKE = str.maketrans("ٱىةаеорсухіјѕԁαορνικмнткв", "ايهaeopcyxijsdaopvikmhtkb", "\u0640")
SHARED = re.compile(r"https?://(?:[\w-]+\.)*(?:docs\.google|drive\.google|meet\.google|zoom|notion|dropbox|1drv|sharepoint|onedrive\.live|"
                    r"teams\.microsoft|teams\.live|chat\.whatsapp|wa|t|discord|figma|icloud|wetransfer|sites\.google|calendar\.google|photos\.app\.goo|forms|bit|"
                    r"calendly|slack|miro|trello|airtable|canva|chatgpt|claude|telegram)\.(?:com|us|so|site|ms|me|gg|gl|gle|ly|ai)/[^\s)\]>\"']*"
                    r"|https?://(?:10|127|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.[\d.]+[^\s)\]>\"']*", re.I)


SHOWN = re.compile(r"!?\[([^\[\]]*)\]\([^()\s]*\)")


class Stop(Exception):
    pass


def squash(text):
    """Letters and digits only, so "Sam Example", "sam-example" and "sam%20example" all match."""
    text = unicodedata.normalize("NFKD", urllib.parse.unquote(text)).casefold()
    text = "".join(c for c in text if not unicodedata.combining(c)).translate(ALIKE)
    return re.sub(r"[\W_]+", "", text)


def drop_section(text, title):
    lines, out, level, found, fence = text.split("\n"), [], 0, False, False
    for line in lines:
        fence ^= line.startswith("```")      # as the page does
        m = None if fence else re.match(r"(#+)\s+(.*?)\s*$", line)
        if m and level and len(m[1]) <= level:
            level = 0
        if m and not level and m[2] == title:
            level, found = len(m[1]), True
        if not level:
            out.append(line)
    if not found:
        raise Stop(f"heading not found: {title}")
    if fence:
        raise Stop("a ``` block isn't closed, so headings can't be told apart")
    return "\n".join(out)


def headings(text):
    """Every heading as people see it, also the underlined kind."""
    out, fence, before = [], False, ""
    for line in text.split("\n"):
        fence ^= line.startswith("```")      # as the page does
        m = None if fence else re.match(r" {0,3}#+\s+(.*?)[\s#]*$", line)
        if m:
            out.append(m[1])
        elif not fence and before.strip() and "|" not in before and re.match(r" {0,3}(=+|-+)\s*$", line):
            out.append(before.strip())
        before = line
    return out


def collect(cfg):
    unknown = set(cfg) - KEYS
    if unknown:
        raise Stop("unknown setting: " + ", ".join(sorted(unknown)))
    info = next((i for i in hub.projects() if i["slug"] == cfg["project"]), None)
    if not info:
        raise Stop(f"no project {cfg['project']}")
    p, slug = hub.Project(cfg["project"]), cfg["project"]
    tree, sheets, boards = ({x[k]: x for x in xs} for k, xs in (("path", p.doc_tree()), ("name", p.sheets()), ("name", p.boards())))
    for kind, have in (("docs", tree), ("sheets", sheets), ("boards", boards)):
        for name in cfg.get(kind, []):
            if name not in have:
                raise Stop(f"{kind}: no {name}")
    docs = {d: p.read_doc(d)["text"] for d in cfg.get("docs", [])}
    cells = {}
    for s in cfg.get("sheets", []):
        full = p.read_sheet(s)
        cells[s] = {k: full[k] for k in ("name", "title", "layout", "freeze", "widths", "cells", "styles") if k in full}
        cells[s]["rev"] = "copy"
    for path, titles in cfg.get("drop_sections", {}).items():
        if path not in docs:
            raise Stop(f"drop_sections: {path} isn't copied")
        for t in titles:
            docs[path] = drop_section(docs[path], t)
        if cfg.get("missing_ok") and path not in cfg.get("keep_sections", {}):
            raise Stop(f"keep_sections: list the headings {path} may have")
    for path, keep in cfg.get("keep_sections", {}).items():
        if path not in docs:
            raise Stop(f"keep_sections: {path} isn't copied")
        now = headings(docs[path])
        if now != keep:      # the same ones in the same order, so an approved heading can't be used twice
            raise Stop(f"the headings of {path} changed. Check the doc, then update keep_sections. Now: " + "; ".join(now))
    for old, new in cfg.get("replace", []):
        n, new = 0, new.replace("{today}", datetime.date.today().isoformat())
        for d in docs:
            n += docs[d].count(old)
            docs[d] = docs[d].replace(old, new)
        for s in cells.values():
            for row in s["cells"].values():
                for c, v in row.items():
                    if isinstance(v, str) and old in v:
                        n, row[c] = n + 1, v.replace(old, new)
        if not n and not cfg.get("missing_ok"):
            raise Stop(f"replace: not found: {old[:60]}")
        if not n:
            print(f"note: nothing to replace: {old[:60]}")
    allowed = {f"#/{slug}/doc/{d}" for d in docs} | {f"#/{slug}/sheet/{s}" for s in cells}
    allowed |= {f"#/{slug}/board" + ("" if b == slug else "/" + b) for b in cfg.get("boards", [])}
    cut = []

    def unlink(m):
        if urllib.parse.unquote(m[2]) in allowed:
            return m[0]
        cut.append(m[1] or m[2])
        return "" if m[0].startswith("!") else m[1]
    docs = {d: LINK.sub(unlink, t) for d, t in docs.items()}
    drop, drawn = set(cfg.get("drop_board_text", [])), {}
    drop_seen = set()
    for b in cfg.get("boards", []):
        els = json.loads(hub.board_file(b).read_text(encoding="utf-8")).get("elements", [])
        gone = {e["id"] for e in els if (e.get("text") or "").strip() in drop}
        drop_seen |= {(e.get("text") or "").strip() for e in els} & drop
        # a dot left by a slip of the pen, often far away, would make the whole board tiny
        gone |= {e["id"] for e in els if e.get("type") == "pen" and all(abs(v) < 4 for v in e.get("points") or [])}
        ends = lambda e: {x.get("id") if isinstance(x, dict) else x for x in (e.get("from"), e.get("to")) if isinstance(x, (dict, str))}
        drawn[b] = {"title": boards[b]["title"], "elements": [{k: e[k] for k in BOARD_KEYS if k in e} for e in els
                                                              if e["id"] not in gone and not ends(e) & gone]}
    title = lambda d: next((m[1] for m in [re.search(r"(?m)^#\s+(.+?)\s*$", docs[d])] if m), d)
    public = {k: info[k] for k in ("slug", "initial", "name", "description", "logo") if k in info}
    state = {"project": public, "channels": [], "docs": [{"path": d, "title": title(d)} for d in tree if d in docs],
             "sheets": [{"name": s, "title": cells[s]["title"]} for s in sheets if s in cells], "links": [], "history": [],
             "boards": [{"name": b, "title": drawn[b]["title"]} for b in boards if b in drawn], "board": "", "version": "", "git": {}, "files": []}
    data = {"projects": [public], "home": [], "p": {slug: {"state": state, "messages": {}, "docs": {d: {"path": d, "text": t} for d, t in docs.items()},
            "sheets": cells, "history": {}, "todo": [], "calendar": [], "board": ""}}}
    lost = [t for t in drop - drop_seen if not cfg.get("missing_ok") or len(squash(t)) < 4]
    if lost:
        raise Stop("drop_board_text: not on the whiteboards: " + "; ".join(sorted(lost)))
    tiny = [t for t in [*sorted(drop), *(old for old, _ in cfg.get("replace", []))] if len(squash(t)) < 4]
    if tiny and cfg.get("missing_ok"):      # nobody looks at an automatic copy, and words this short can't be protected
        raise Stop("too short to protect in automatic updates, use longer words: " + "; ".join(tiny))
    never = list(cfg.get("never", []))
    never += [t for t in sorted(drop) if len(squash(t)) > 3]
    never += [old for old, new in cfg.get("replace", []) if len(squash(old)) > 3 and squash(old) not in squash(new)]
    for sheet, col in cfg.get("never_from", []):
        rows = p.read_sheet(sheet)["cells"]
        names = [r[col] for n, r in rows.items() if int(n) > 1 and r.get(col)]
        if not names:
            raise Stop(f"never_from: no names in {sheet} column {col}")
        never += names
    if any(len(squash(n)) < 4 for n in never):
        raise Stop("a name in \"never\" is too short to check")
    return p, data, drawn, never, cut


def leaks(out, never):
    """(name, file) for every protected name found in the text files of the copy, or in a file's own name."""
    found = []
    for f in sorted(x for x in out.rglob("*") if x.is_file()):
        text = f.name + ("\n" + f.read_text(encoding="utf-8") if f.suffix in (".json", ".html", ".js", ".css", ".svg", ".txt", ".webmanifest") else "")
        flat = [squash(text)]
        if f.suffix == ".json":      # as people read it: across line breaks, and from one cell to the next
            value = json.loads(f.read_text(encoding="utf-8"))
            for seen in (words_in(value), words_in(value, names=False)):
                flat += [squash(seen), squash(SHOWN.sub(r"\1", seen))]      # with addresses, and as the page shows links
        for n in never:
            words = [w for w in re.split(r"[\s,]+", n) if w]
            short = [w for w in words if len(squash(w)) > 1]      # also without a middle initial
            forms = {squash(n)} | ({squash("".join(short))} if len(short) > 1 else set()) | ({squash("".join(words[::-1])), squash(words[-1] + "".join(words[:-1]))} if 1 < len(words) < 6 else set())
            if any(x in t for x in forms for t in flat):
                found.append((n, str(f.relative_to(out))))
    return found


def own_words():
    """What identifies this computer and its owner."""
    words = {pathlib.Path.home().name, socket.gethostname().split(".")[0]}
    if os.environ.get("GITHUB_ACTIONS") == "true":      # a rented computer whose user is "runner": put your own names in "never"
        words = set()
    for key in ("user.name", "user.email"):
        words.add(subprocess.run(["git", "config", "--get", key], capture_output=True, text=True, cwd=hub.ROOT).stdout.strip())
    f = hub.ROOT / "local" / "private-words.txt"
    if f.exists():
        words |= {w.strip() for w in f.read_text(encoding="utf-8").splitlines() if not w.startswith("#")}
    return sorted(w for w in words if len(squash(w)) > 3)


def security_rules():
    spec = importlib.util.spec_from_file_location("multaqa_check_security", hub.ROOT / "tools" / "check-security.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod.SECRET, mod.PERSONAL


PHONE = re.compile(r"(?<![\w/.=%-])(?:\+|00)\d{1,3}[ -]?\(?\d{2,4}\)?[ -]?\d{3,4}[ -]?\d{3,4}\b"
                   r"|\(\+\d{1,3}\)[ -]?\d{2,4}[ -]?\d{3,4}[ -]?\d{3,4}\b|(?<![\w/.=%+-])01[0125]\d?[ -]?\d{3,4}[ -]?\d{4}\b")
ASSIGNED = re.compile(r"(?i)\b(?:api[_ -]?key|secret|token|passw(?:or)?d)\b[\"'*`]*\s*[:=]\s*[\"'*`]*[\w+/-]{8,}"
                      r"|\b(?:pwd|passcode|pin code)\b[\"'*`]*\s*[:=]\s*[\"'*`]*[\w+/-]{4,}")
DIGITS = str.maketrans("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹", "01234567890123456789")
IMAGE_DATA = (b"Exif\0", b"http://ns.adobe.com/xap", b"tEXt", b"iTXt", b"zTXt", b"eXIf")


def words_in(value, names=True):
    """Every text in a JSON value, as people see it (in the file itself a line break is the two characters \\n)."""
    if isinstance(value, dict):
        return "\n".join((f"{k}: " if names else "") + words_in(v, names) for k, v in value.items())
    if isinstance(value, list):
        return "\n".join(words_in(v, names) for v in value)
    return str(value)


def private_data(out, web, links_ok=()):
    """(what, file) for keys and personal data. The app's own files only need checking where they differ from web/."""
    secret, personal = security_rules()
    found, own = [], own_words()
    for f in sorted(x for x in out.rglob("*") if x.is_file()):
        rel, raw = f.relative_to(out), f.read_bytes()
        text = raw.decode("utf-8", "ignore")
        if f.suffix == ".json":
            text = words_in(json.loads(text)).translate(DIGITS)
        flat = text.lower()
        text = re.sub(r"(https?://[\w.-]+/(?:[\w-]+/)*)home/(?=\d{8})", r"\1", text)   # a news address whose folder is called home, then a date
        found += [(f"this computer's details ({w[:2]}…)", str(rel)) for w in own if w.lower() in flat]
        for what, rx in (("something like a key", secret), ("an email address or folder path", personal)):
            if f.suffix not in (".png", ".woff2", ".ico") and rx.search(text):
                if (web / rel).is_file() and (web / rel).read_bytes() == raw and what != "something like a key":
                    continue
                found.append((what, str(rel)))
        if f.name == "data.json" or rel.parts[0] == "boards":
            found += [("a link to a shared file or meeting: " + u, str(rel)) for u in sorted(set(SHARED.findall(text))) if u not in links_ok]
            found += [(what, str(rel)) for what, rx in (("a phone number", PHONE), ("a password or token", ASSIGNED)) if rx.search(text)]
        if f.suffix in (".png", ".jpg", ".jpeg", ".webp") and rel.parts[0] == "logos" and any(x in raw for x in IMAGE_DATA):
            found.append(("text or location data inside an image", str(rel)))
    return found


def plain_png(raw):
    """The same picture without the extra data (camera, place, software, comments)."""
    if raw[:8] != b"\x89PNG\r\n\x1a\n":
        raise Stop("the project's logo isn't a PNG")
    out, i = raw[:8], 8
    while i + 12 <= len(raw):
        end = i + 12 + int.from_bytes(raw[i:i + 4], "big")
        kind = raw[i + 4:i + 8]
        if kind in (b"IHDR", b"PLTE", b"IDAT", b"IEND", b"tRNS", b"gAMA", b"cHRM", b"sRGB"):
            out += raw[i:end]
        if kind == b"IEND":
            break
        i = end
    return out


def write(p, data, drawn, out):
    shutil.copytree(hub.ROOT / "web", out)
    (out / "icons" / "icon-mac.png").unlink(missing_ok=True)
    page = (out / "index.html").read_text(encoding="utf-8")
    for old, new in (('<meta charset="utf-8">', '<meta charset="utf-8">\n' + MARK + '\n<meta name="robots" content="noindex, nofollow">'),
                     ('  <link rel="manifest" href="manifest.webmanifest">\n', ""),
                     ("frame-src 'self' http://127.0.0.1:* https://*.ts.net:*;", "frame-src 'none';")):
        if page.count(old) != 1:
            raise Stop("web/index.html changed; share-copy.py needs an update")
        page = page.replace(old, new)
    (out / "index.html").write_text(page, encoding="utf-8")
    (out / ".assetsignore").write_text("/data.json\n/boards\n", encoding="utf-8")      # online, the text is kept apart: see share/worker.js
    (out / "boards").mkdir()
    for name, b in drawn.items():
        (out / "boards" / f"{name}.json").write_text(json.dumps(b, ensure_ascii=False), encoding="utf-8")
    if p.logo():
        (out / "logos").mkdir()
        (out / "logos" / f"{p.slug}.png").write_bytes(plain_png(p.logo().read_bytes()))
    (out / "data.json").write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


def main(path):
    path = pathlib.Path(path).resolve()
    cfg = json.loads(path.read_text(encoding="utf-8"))
    p, data, drawn, never, cut = collect(cfg)
    out = path.with_name(path.stem + "-site")
    if out.exists() and MARK not in (out / "index.html").read_text(encoding="utf-8"):
        raise Stop(f"{out.name} isn't a copy made by this tool")
    with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
        new = pathlib.Path(tmp) / "site"
        write(p, data, drawn, new)
        found = leaks(new, never)
        if found:
            raise Stop("stopped, nothing written. Protected names found:\n" + "\n".join(f"  {n} in {f}" for n, f in found))
        found = private_data(new, hub.ROOT / "web", cfg.get("links_ok", []))
        if found:
            raise Stop("stopped, nothing written. Possible private data:\n" + "\n".join(f"  {n} in {f}" for n, f in found))
        if out.exists():
            shutil.rmtree(out)
        new.rename(out)
    st = data["p"][p.slug]["state"]
    print(f"built {out}\n{len(st['docs'])} docs, {len(st['sheets'])} sheets, {len(st['boards'])} whiteboards; {len(never)} protected names checked, none found; no keys or personal data found")
    if cut:
        print("links turned into plain text: " + "; ".join(cut))


if __name__ == "__main__":
    if len(sys.argv) != 2 or sys.argv[1].startswith("-"):
        sys.exit(__doc__)
    try:
        main(sys.argv[1])
    except (Stop, hub.GitError, OSError, ValueError) as e:
        sys.exit(str(e))
