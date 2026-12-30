#!/usr/bin/env python3
"""Make a demo data folder: two made-up projects with messages, TODO, calendar, docs, links and a whiteboard,
so Multaqa can be tried (or shown) without real data. Every name and word in it is invented.

    python3 tools/make-demo.py [FOLDER]          # default: Multaqa-demo next to the app folder (refused if it exists)
    MULTAQA_DATA=FOLDER MULTAQA_SPACES=/dev/null python3 server.py --port 8896 --board-port 8897 --auto-sync 0 --no-ai
    (Windows PowerShell: $env:MULTAQA_DATA="FOLDER"; $env:MULTAQA_SPACES="NUL"; python server.py --port 8896 ...)

The folder is a Git repo with no remote: it never leaves the computer unless you push it somewhere yourself.
Dates are relative to today, so the calendar always has something coming up.
"""
import datetime
import json
import os
import pathlib
import subprocess
import sys

APP = pathlib.Path(__file__).resolve().parent.parent
dest = pathlib.Path(sys.argv[1]).expanduser().resolve() if len(sys.argv) > 1 else (APP.parent / "Multaqa-demo")
if dest.exists():
    sys.exit(f"{dest} exists already; pick a new folder (nothing was changed)")
dest.mkdir(mode=0o700, parents=True)
os.environ.update(MULTAQA_DATA=str(dest), MULTAQA_SPACES=os.devnull)   # spaces file switched off: the demo folder is the only space
sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import hub  # noqa: E402  (after the environment above)

hub.write_data_skeleton(dest, "Multaqa demo data")   # projects/, boards/, README, .gitignore, .gitattributes

now = datetime.datetime.now().replace(second=0, microsecond=0)
day = lambda n: (now.date() + datetime.timedelta(days=n)).isoformat()
at = lambda days_ago, hh, mm=0: (now - datetime.timedelta(days=days_ago)).replace(hour=hh, minute=mm)
AI = "Claude (Amira's session)"


def chat(pr, channel, lines):
    """lines: (days_ago, hour, minute, who, text, reply_to_index or None, [emoji by who, ...])"""
    keys = []
    for d, h, m, who, text, reply, reacts in lines:
        before = {x["key"] for x in pr.messages(channel)}
        pr.post(channel, who, text, now=at(d, h, m), reply_to=keys[reply] if reply is not None else None)
        key = next(x["key"] for x in pr.messages(channel) if x["key"] not in before)
        keys.append(key)
        for emoji, by in reacts:
            pr.react(channel, key, emoji, by)


def board(pr, elements):
    f = hub.board_file(pr.slug, pr.space)
    f.write_text(json.dumps({"board": pr.slug, "version": 1, "elements": elements}, ensure_ascii=False, indent=1), encoding="utf-8")


def sticky(i, x, y, color, text, by="Amira"):
    return {"id": i, "type": "sticky", "x": x, "y": y, "w": 190, "h": 170, "color": color, "text": text, "by": by}


# ---- Community Garden ----
g = hub.create_project("Community Garden", "garden", "Planning the shared garden on Elm Street: beds, tools, volunteers")
g.add_channel("planting", "What goes in which bed, and when")
chat(g, "general", [
    (6, 9, 12, "Amira", "Welcome! This is where we plan the Elm Street garden. Decisions go here, everything else in #planting.", None, [("👍", "Sam")]),
    (6, 9, 40, "Sam", "Great. I measured the plot: 12 by 8 metres, sun from the south all afternoon.", None, []),
    (5, 18, 5, "Amira", "Can we aim to open on the first Saturday of next month? That gives us four weekends.", None, []),
    (5, 18, 30, "Sam", "Works for me. I'll ask the hardware shop about lending us tools.", 2, [("❤️", "Amira")]),
    (2, 10, 15, AI, "Catch-up: the plot is measured, opening day is pencilled in, and the tool loan is still open. "
                    "I added the open items to TODO and put the next two work days in the calendar.", None, [("👍", "Amira")]),
])
chat(g, "planting", [
    (4, 20, 0, "Amira", "Bed 1: tomatoes and basil. Bed 2: beans. Bed 3: herbs for anyone to pick.", None, []),
    (4, 20, 22, "Sam", "Beans like the fence side, they can climb it. Swap beds 1 and 2?", 0, [("👍", "Amira")]),
    (1, 8, 45, "Amira", "Swapped on the board. Seeds are ordered and arrive Thursday.", None, []),
])
chat(g, "claude-log", [
    (2, 10, 16, AI, "Read #general and #planting, added 4 TODO items and 2 events, updated the board. Nothing pushed.", None, []),
])
for t in [
    {"text": "Ask the hardware shop to lend spades and two wheelbarrows", "who": "Sam", "group": "Tools", "day": day(3)},
    {"text": "Order seeds: tomatoes, basil, climbing beans, mint, parsley", "who": "Amira", "group": "Planting"},
    {"text": "Put up a sign with the volunteer days", "who": "Sam", "group": "Volunteers", "day": day(8)},
    {"text": "Find a rain barrel (second-hand is fine)", "group": "Tools", "comment": "The library noticeboard had one last month."},
    {"text": "Measure the plot", "who": "Sam", "group": "Planning"},
    {"text": "Watering in August: a rota, or ask the café next door?", "group": "Decide"},
]:
    g.add_todo(t, "Amira")
g.tick_todo("t2", True, "Amira")
g.tick_todo("t5", True, "Sam")
for e in [
    {"title": "Work day: dig the beds", "start": day(2), "time": "10:00", "who": "Amira, Sam", "where": "Elm Street plot"},
    {"title": "Seeds arrive", "start": day(4), "notes": "Amira picks them up"},
    {"title": "Work day: planting", "start": day(9), "time": "10:00", "who": "Everyone", "where": "Elm Street plot"},
    {"title": "Opening day", "start": day(23), "time": "14:00", "where": "Elm Street plot", "notes": "Bring something to share"},
]:
    g.add_event(e)
g.save_doc("plan.md", "# Garden plan\n\nThree beds and a herb corner.\n\n| Bed | What | Why there |\n| --- | --- | --- |\n"
                      "| 1 | Climbing beans | Next to the fence, they can climb it |\n| 2 | Tomatoes and basil | Most sun |\n"
                      "| 3 | Herbs | By the gate, for anyone to pick |\n\n## Open questions\n\n- Who waters in August?\n"
                      "- A rain barrel, or a tap from the hall?\n")
budget = g.add_sheet("Garden budget", [
    ["Item", "Who", "Date", "How many", "Price each", "Total"],
    ["Bean seeds", "Amira", day(-9), 6, 2.5, "=D2*E2"], ["Tomato seedlings", "Amira", day(-6), 12, 1.8, "=D3*E3"],
    ["Compost bags", "Sam", day(-4), 8, 6.75, "=D4*E4"], ["Timber for the beds", "Sam", day(2), 9, 14, "=D5*E5"],
    ["Watering cans", "Sam", day(5), 2, 11, "=D6*E6"], [], ["Spent and planned", "", "", "", "", "=SUM(F2:F6)"],
    ["Money we have", "", "", "", "", 300], ["Left", "", "", "", "", "=F9-F8"], [],
    ["Sam's part", "", "", "", "", '=SUMIF(B2:B6,"Sam",F2:F6)']])
g.edit_sheet(budget["name"], [{"cell": c + "1", "s": {"b": 1, "bg": "green"}} for c in "ABCDEF"]
             + [{"cell": f"{c}{r}", "s": {"nf": "usd", **({"b": 1} if r in (8, 10) else {}), **({"bg": "yellow"} if (c, r) == ("F", 10) else {})}}
                for r in (2, 3, 4, 5, 6, 8, 9, 10, 12) for c in "EF"]
             + [{"cell": f"A{r}", "s": {"b": 1}} for r in (8, 10)], base=budget["rev"])
g.setup_sheet(budget["name"], widths={"A": 170, "D": 95})
(g.dir / "links.json").write_text(json.dumps([
    {"title": "Planting calendar", "url": "https://example.org/planting-calendar", "note": "When to sow what"},
    {"title": "Volunteer sign-up sheet", "url": "https://example.org/garden-volunteers"}], indent=1), encoding="utf-8")
board(g, [
    {"id": "title", "type": "text", "x": 0, "y": -200, "w": 900, "h": 60, "fontSize": 44, "text": "Elm Street garden", "by": "Amira"},
    {"id": "f-beds", "type": "frame", "x": 0, "y": -100, "w": 680, "h": 260, "text": "Beds", "by": "Amira"},
    sticky("b1", 20, -60, "green", "**Bed 1:** climbing beans, along the fence"),
    sticky("b2", 240, -60, "green", "**Bed 2:** tomatoes and basil"),
    sticky("b3", 460, -60, "green", "**Bed 3:** herbs, by the gate"),
    sticky("q1", 760, -60, "yellow", "Who waters in August? A rota?", "Sam"),
    sticky("q2", 760, 140, "yellow", "Rain barrel or a tap from the hall?", AI),
    {"id": "a1", "type": "arrow", "x": 700, "y": 30, "x2": 755, "y2": 30, "color": "gray", "by": "Amira"},
])

# ---- Book Club ----
b = hub.create_project("Book Club", "books", "A small monthly book club: what we read, where we meet")
chat(b, "general", [
    (9, 19, 0, "Sam", "Next book ideas? Something under 300 pages, please.", None, []),
    (9, 19, 20, "Amira", "A short novel set by the sea? I have three in mind; I'll put them on the board.", 0, [("👍", "Sam")]),
    (3, 21, 10, "Sam", "Voting is open on the board until Friday.", None, []),
])
for t in [{"text": "Book the back room at the café", "who": "Sam", "day": day(5)},
          {"text": "Write three questions for the discussion", "who": "Amira"}]:
    b.add_todo(t, "Sam")
b.add_event({"title": "Book club", "start": day(12), "time": "19:30", "where": "Café on the corner", "who": "Everyone"})
b.save_doc("reading-list.md", "# Reading list\n\n- Read: a novel about a lighthouse keeper\n- Next: vote on the board\n")
board(b, [
    {"id": "title", "type": "text", "x": 0, "y": -160, "w": 700, "h": 60, "fontSize": 40, "text": "Next book: vote with a 👍", "by": "Sam"},
    sticky("k1", 0, -60, "yellow", "A summer on a small island (220 pages)", "Amira"),
    sticky("k2", 220, -60, "yellow", "Letters from a harbour town (180 pages)", "Amira"),
    sticky("k3", 440, -60, "yellow", "The ferryman's daughter (260 pages)", "Amira"),
])

# first, so the write lock make-ics.py takes sits inside .git and is not committed with the data
subprocess.run(["git", "init", "-q", "-b", "main", str(dest)], check=True)

# the calendar files (.ics) the page offers for download
subprocess.run([sys.executable, str(pathlib.Path(__file__).resolve().parent / "make-ics.py")], check=True, stdout=subprocess.DEVNULL)

git = lambda *a: subprocess.run(["git", "-C", str(dest), *a], check=True)
git("config", "core.symlinks", "false")
for key, val in (("user.name", "Multaqa demo"), ("user.email", "demo@example.invalid")):   # always the made-up identity: the demo holds nobody's real name
    git("config", key, val)
git("add", "-A")
git("commit", "-q", "-m", "Demo data (made up by tools/make-demo.py)")
q = lambda x: '"%s"' % x
print(f"Demo data in {dest}\n")
print("Start it from the Multaqa folder.")
print("macOS, Linux, Git Bash:")
print(f"  MULTAQA_DATA={q(dest)} MULTAQA_SPACES=/dev/null python3 server.py --port 8896 --board-port 8897 --auto-sync 0 --no-ai")
print("Windows PowerShell:")
print(f"  $env:MULTAQA_DATA={q(dest)}; $env:MULTAQA_SPACES=\"NUL\"; python server.py --port 8896 --board-port 8897 --auto-sync 0 --no-ai")
print("\nThen open http://127.0.0.1:8896")
