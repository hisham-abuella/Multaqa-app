#!/usr/bin/env python3
"""The team's data: commit what's left, take everyone else's latest, then push (the same checked Sync as the page).

    python3 tools/sync.py

Works on macOS, Linux and Windows (tools/sync.sh does the same for a Unix shell). On a conflict it stops and
says so: ask Claude to resolve it (see CLAUDE.md), then run this again.
"""
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(ROOT)
sys.path.insert(0, ROOT)
sys.argv = ["server.py"]
import server  # noqa: E402

r = server.sync()
print(r["message"])
sys.exit(0 if r.get("ok") else 1)
