#!/usr/bin/env python3
"""Everything the pages load is in this repo: no CDN, no outside fonts or scripts. python3 tests/test_local_only.py

Fails if any web file (HTML, JS, CSS) mentions an outside http(s) address other than the few allowed below,
or if a font the CSS names isn't a file in the repo.
"""
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
FILES = [*ROOT.glob("web/*.html"), *ROOT.glob("web/*.js"), *ROOT.glob("web/*.css"),
         *ROOT.glob("whiteboard/web/*.html"), *ROOT.glob("whiteboard/web/*.js"), *ROOT.glob("whiteboard/web/*.css")]
ALLOWED = re.compile(r"^https?://(127\.0\.0\.1|localhost)([:/]|$)|^https://\*\.ts\.net(:\*)?$|^http://www\.w3\.org/(2000/svg|1999/xlink|1999/xhtml)$")
bad = []
for f in FILES:
    for n, line in enumerate(f.read_text(encoding="utf-8").splitlines(), 1):
        for url in re.findall(r"https?://[^\s\"'`)<>]+", line):
            if not ALLOWED.match(url.rstrip(";,")):
                bad.append(f"{f.relative_to(ROOT)}:{n}: {url}")
        for src in re.findall(r"url\(([^)]+)\)", line):
            src = src.strip("'\" ")
            if src.startswith(("data:", "#")):
                continue
            if "//" in src or not (f.parent / src).is_file():
                bad.append(f"{f.relative_to(ROOT)}:{n}: url({src}) is not a file in the repo")
if bad:
    sys.exit("Outside addresses or missing files in the web pages:\n  " + "\n  ".join(bad))
print(f"local only: {len(FILES)} web files checked, nothing loaded from outside")
