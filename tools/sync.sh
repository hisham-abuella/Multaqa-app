#!/bin/sh
# The team data (the Multaqa-data repo): commit what's left, take everyone else's latest, then push.
# Uses the same checked sync as the app (fixed SHA; only plain team data comes in). On a conflict it stops
# and says so: ask Claude to resolve it (see CLAUDE.md), then run this again.
cd "$(dirname "$0")/.." || exit 1
exec python3 -c 'import sys; sys.argv = ["server.py"]; import server; r = server.sync(); print(r["message"]); sys.exit(0 if r.get("ok") else 1)'
