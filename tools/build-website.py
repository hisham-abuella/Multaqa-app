#!/usr/bin/env python3
"""Build the website's embedded demo: website/demo/ = a read-only copy of web/ running on made-up demo data.

    python3 tools/build-website.py            # then: python3 -m http.server 8900 --bind 127.0.0.1 -d website
    python3 tools/build-website.py --test-output DIR/website/demo   # tests only: a folder under the system temp folder
    python3 tools/build-website.py --setup-only                     # only copy SETUP.md to website/SETUP.md

It runs tools/make-demo.py into a temporary folder (two invented projects, Community Garden and Book Club),
exports that folder with tools/build-site.py's export (web/ + data.json), and marks the copied index.html with
<meta name="multaqa-static"> so the app stays read-only even when previewed on 127.0.0.1. The whiteboards are
also written as plain JSON (demo/boards/<name>.json) for the website's own drawing of them.

Only the demo data is ever read: the real data folder, the spaces file and any running server are not touched.
The export runs in a fresh Python process with a clean environment (no MULTAQA_* or GIT_* variable except the two it
sets), and before it exports it checks that the only space is the temporary demo folder; any mismatch stops the
build. The output goes only to the repository's own website/demo (tests use --test-output).
It also copies the repository's SETUP.md, byte for byte, to website/SETUP.md (next to demo/): the page's "Copy setup guide
for your AI" button fetches it, so it stays in sync with the real guide. The temporary folder is
removed afterwards. data.json records the build date: the page moves the demo's dates forward from it.
"""
import argparse
import datetime
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile

APP = pathlib.Path(__file__).resolve().parent.parent
OUT = APP / "website" / "demo"
META = '<meta name="multaqa-static" content="read-only demo">'


def clean_env(**extra):
    """The environment without any MULTAQA_* or GIT_* variable, plus exactly what is given."""
    env = {k: v for k, v in os.environ.items() if not k.startswith(("MULTAQA_", "GIT_"))}
    env.update(extra)
    return env


def make_demo(dest):
    subprocess.run([sys.executable, str(APP / "tools" / "make-demo.py"), str(dest)], check=True, env=clean_env(),
                   stdout=subprocess.DEVNULL)


def mark_static(index):
    html = index.read_text(encoding="utf-8")
    html = html.replace('<meta charset="utf-8">', '<meta charset="utf-8">\n' + META, 1)
    html = html.replace('  <link rel="manifest" href="manifest.webmanifest">\n', "")   # the live server answers it; a static copy has none
    # Demo boards are local JSON. Only the live app needs a separate board server.
    html = html.replace("frame-src 'self' http://127.0.0.1:* https://*.ts.net:*;", "frame-src 'self';")
    if META not in html:
        raise SystemExit("web/index.html has no <meta charset=\"utf-8\"> line to mark; the demo would not be read-only")
    index.write_text(html, encoding="utf-8")


def add_cache_versions(out):
    """Each deploy loads fresh files: app.css and app.js get ?v=<short hash of the file> in the demo's index.html."""
    import hashlib
    index = out / "index.html"
    html = index.read_text(encoding="utf-8")
    for name, attr in (("app.css", "href"), ("sheet.js", "src"), ("app.js", "src")):
        ver = hashlib.sha256((out / name).read_bytes()).hexdigest()[:10]
        old = f'{attr}="{name}"'
        if html.count(old) != 1:
            raise SystemExit(f"web/index.html must link {name} exactly once as {old}; cannot add the cache version")
        html = html.replace(old, f'{attr}="{name}?v={ver}"')
    index.write_text(html, encoding="utf-8")


def export_child(demo, out):
    """Runs in the fresh process: MULTAQA_DATA is the demo folder and MULTAQA_SPACES is off."""
    import importlib.util
    sys.path.insert(0, str(APP / "tools"))
    import hub  # noqa: E402
    demo = pathlib.Path(demo).resolve()
    found = [sp.path for sp in hub.spaces()]
    if found != [demo]:   # exactly one space, and it is the temporary demo folder
        raise SystemExit(f"refusing to export: the spaces are {[str(x) for x in found]}, expected only {demo}")
    spec = importlib.util.spec_from_file_location("multaqa_build_site", APP / "tools" / "build-site.py")
    site = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(site)
    out = pathlib.Path(out)
    projects = hub.projects()
    site.export(projects, out)
    (out / ".nojekyll").unlink(missing_ok=True)
    (out / "icons" / "icon-mac.png").unlink(missing_ok=True)   # the Mac app icon: not used by the page
    mark_static(out / "index.html")
    add_cache_versions(out)
    boards = out / "boards"
    boards.mkdir()
    for info in projects:
        for b in hub.Project(info["slug"]).boards():
            f = hub.board_file(b["name"])
            if f.is_file():
                els = json.loads(f.read_text(encoding="utf-8")).get("elements", [])
                (boards / f"{b['name']}.json").write_text(
                    json.dumps({"title": b["title"], "elements": els}, ensure_ascii=False, indent=1), encoding="utf-8")
    # the demo's dates are relative to today: the page shifts them by the days since this date
    data_file = out / "data.json"
    data = json.loads(data_file.read_text(encoding="utf-8"))
    data["built"] = datetime.date.today().isoformat()
    data_file.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")


def copy_setup(site_dir):
    """website/SETUP.md = the repository's SETUP.md, byte for byte."""
    shutil.copyfile(APP / "SETUP.md", pathlib.Path(site_dir) / "SETUP.md")


def main(out=OUT, test_output=False):
    out = pathlib.Path(out).resolve()
    if test_output:
        tmp_root = pathlib.Path(tempfile.gettempdir()).resolve()
        if tmp_root not in out.parents or out.name != "demo" or out.parent.name != "website":
            raise SystemExit(f"refusing to write {out}: --test-output wants a website/demo folder under {tmp_root}")
    elif out != OUT.resolve():
        raise SystemExit(f"refusing to write {out}: the demo goes only in {OUT} (tests use --test-output)")
    tmp = pathlib.Path(tempfile.mkdtemp(prefix="multaqa-website-"))
    try:
        demo = tmp / "demo"
        make_demo(demo)
        # a fresh process: nothing hub imported earlier, nothing inherited from this one
        env = clean_env(MULTAQA_DATA=str(demo), MULTAQA_SPACES=os.devnull)
        subprocess.run([sys.executable, str(pathlib.Path(__file__).resolve()), "--export-child", str(demo), str(out)],
                       check=True, env=env)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    copy_setup(out.parent)
    size = sum(f.stat().st_size for f in out.rglob("*") if f.is_file()) // 1024
    print(f"built {out.relative_to(APP) if out.is_relative_to(APP) else out}/ ({size} KB)")
    return out


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--test-output", metavar="DIR", help="tests only: write here instead of website/demo (must be website/demo under the temp folder)")
    ap.add_argument("--setup-only", action="store_true", help="only copy SETUP.md to website/SETUP.md")
    ap.add_argument("--export-child", nargs=2, metavar=("DEMO", "OUT"), help=argparse.SUPPRESS)
    a = ap.parse_args()
    if a.setup_only:
        copy_setup(APP / "website")
        print("copied SETUP.md to website/SETUP.md")
    elif a.export_child:
        import hub
        try:
            export_child(*a.export_child)
        except hub.GitError as e:
            sys.exit(str(e))
    elif a.test_output:
        main(a.test_output, test_output=True)
    else:
        main()
