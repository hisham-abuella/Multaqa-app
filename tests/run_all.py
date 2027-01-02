#!/usr/bin/env python3
"""Run every Multaqa test suite, one after the other, and say PASS or FAIL for each.

    python3 tests/run_all.py            # everything (about 2 minutes)
    python3 tests/run_all.py backend ui # only the named suites

Suites: hub, security, local_only, lock, setup, demo, strip_private, mcp_encoding, spaces_file, sheets, spaces, backend, website, share_copy (Python unittest files), share_worker (tests/test_share_worker.mjs, needs Node), then website_tour (tests/test_website_tour.mjs), sheets_ui (tests/test_sheets.mjs) and ui (tests/test_ui.mjs), all three need Node and
Google Chrome; skipped, and said so, when either is missing).

Exit code 0 only when every suite that ran passed. Each suite uses its own temp folders and free 127.0.0.1
ports; none touches the real data, the real spaces or the running servers.
"""
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
CHROME = os.environ.get("CHROME") or "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

SUITES = [
    ("hub", [sys.executable, str(HERE / "test_hub.py")]),
    ("security", [sys.executable, str(HERE / "test_security.py")]),
    ("local_only", [sys.executable, str(HERE / "test_local_only.py")]),
    ("lock", [sys.executable, str(HERE / "test_lock.py")]),
    ("setup", [sys.executable, str(HERE / "test_setup.py")]),
    ("demo", [sys.executable, str(HERE / "test_demo.py")]),
    ("strip_private", [sys.executable, str(HERE / "test_strip_private.py")]),
    ("mcp_encoding", [sys.executable, str(HERE / "test_mcp_encoding.py")]),
    ("spaces_file", [sys.executable, str(HERE / "test_spaces_file.py")]),
    ("sheets", [sys.executable, str(HERE / "test_sheets.py")]),
    ("spaces", [sys.executable, str(HERE / "test_spaces.py")]),
    ("backend", [sys.executable, str(HERE / "test_backend.py")]),
    ("website", [sys.executable, str(HERE / "test_website.py")]),
    ("share_copy", [sys.executable, str(HERE / "test_share_copy.py")]),
    ("share_worker", ["node", str(HERE / "test_share_worker.mjs")]),
    ("website_tour", ["node", str(HERE / "test_website_tour.mjs")]),
    ("sheets_ui", ["node", str(HERE / "test_sheets.mjs")]),
    ("ui", ["node", str(HERE / "test_ui.mjs")]),
]


def main(argv):
    wanted = argv[1:]
    unknown = [w for w in wanted if w not in dict(SUITES)]
    if unknown:
        print("unknown suite: %s (choose from %s)" % (", ".join(unknown), ", ".join(n for n, _ in SUITES)))
        return 2
    results, started = [], time.time()
    for name, cmd in SUITES:
        if wanted and name not in wanted:
            continue
        if name in ("ui", "sheets_ui", "website_tour"):
            node = shutil.which("node")
            if not node:
                results.append((name, "SKIP", 0, "Node.js not found"))
                continue
            if not Path(CHROME).exists():
                results.append((name, "SKIP", 0, "Chrome not found (set CHROME)"))
                continue
            cmd = [node] + cmd[1:]
        if name == "share_worker" and not shutil.which("node"):
            results.append((name, "SKIP", 0, "Node.js not found"))
            continue
        print("\n" + "=" * 70 + "\n== %s\n" % name + "=" * 70, flush=True)
        t0 = time.time()
        # a clean copy of the environment, minus anything that could point a suite at real data
        env = {k: v for k, v in os.environ.items() if not k.startswith(("MULTAQA_", "GIT_"))}
        try:
            code = subprocess.run(cmd, cwd=ROOT, env=env, timeout=600).returncode
        except subprocess.TimeoutExpired:
            code = 124
        results.append((name, "PASS" if code == 0 else "FAIL", time.time() - t0, "" if code == 0 else "exit code %d" % code))
    print("\n" + "=" * 70)
    for name, status, secs, note in results:
        print("%-5s %-11s %5.1fs  %s" % (status, name, secs, note))
    print("total %.0fs" % (time.time() - started))
    return 1 if any(s == "FAIL" for _, s, _, _ in results) else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
