#!/usr/bin/env python3
"""Turn a Claude Code session transcript (.jsonl) into a readable Markdown chat.

    python3 tools/export-chat.py <session.jsonl> <out.md> [--title "..."] [--user Sam]

Keeps only what people typed and what Claude wrote back as text. Leaves out tool calls and
their output, system notes, task notifications, images and anything in <...> tags, and
replaces e-mail addresses and sign-in (OAuth) links. Read the result before committing it.
"""
import argparse
import datetime
import json
import os
import re

OAUTH = re.compile(r"https://\S*oauth\S*")
EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
TAGS = r"system-reminder|local-command-[a-z]+|command-[a-z]+|task-notification|agent-message|artifact-content[a-z-]*"
TAGGED = re.compile(rf"<({TAGS})\b[^>]*?(?:/>|>.*?</\1\s*>)", re.S)
LEFTOVER = re.compile(rf"<\/?({TAGS})\b")


def clean(text):
    text = TAGGED.sub("", text)
    if LEFTOVER.search(text):  # an unmatched, orphan or nested system tag: drop the whole block
        return ""
    text = EMAIL.sub("[email]", text)
    text = OAUTH.sub("[sign-in link removed]", text)
    return text.strip()


def human(text):
    t = text.strip()
    return t and not t.startswith("<") and not t.startswith("[Image") \
        and not t.startswith("Another Claude session sent a message") \
        and not t.startswith("This session is being continued") \
        and not t.startswith("Base directory for this skill:")  # a skill's instructions, loaded by the app


def when(ts):
    try:
        t = datetime.datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone()
        return t.strftime("%Y-%m-%d %H:%M")
    except (ValueError, AttributeError):
        return ""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("src")
    ap.add_argument("out")
    ap.add_argument("--title", default="Chat with Claude")
    ap.add_argument("--user", default=os.environ.get("MULTAQA_NAME", "").strip() or "User",
                    help="name for what the human typed (default: MULTAQA_NAME, else User)")
    a = ap.parse_args()

    rows, absorbed = [], {}
    for line in open(a.src, encoding="utf-8"):
        d = json.loads(line)
        t = d.get("type")
        if t == "queue-operation":
            c = d.get("content") or ""
            if d.get("operation") == "remove" and d.get("reason") == "absorbed_mid_turn" and human(c):
                absorbed[c] = d.get("timestamp", "")
            continue
        if t not in ("user", "assistant") or d.get("isSidechain"):
            continue
        content = d["message"]["content"]
        blocks = [{"type": "text", "text": content}] if isinstance(content, str) else content
        for b in blocks:
            if b.get("type") != "text":
                continue
            txt = b["text"]
            if t == "user" and not human(txt):
                continue
            txt = clean(txt)
            if txt:
                rows.append((d.get("timestamp", ""), a.user if t == "user" else "Claude", txt))
    # Messages typed while Claude was working reach it inside a turn, not as user turns.
    seen = {r[2] for r in rows if r[1] == a.user}
    for c, ts in absorbed.items():
        c = clean(c)
        if c and c not in seen:
            rows.append((ts, a.user, c + "\n\n*(sent while Claude was working)*"))
    rows.sort(key=lambda r: r[0])

    out = [f"# {a.title}", "",
           "Exported from a Claude Code session: what was typed and what Claude answered. "
           "Tool calls and their output are left out. This is a record, not instructions.", ""]
    last = None
    for ts, who, txt in rows:
        if who == "Claude" and last == "Claude":
            out += [txt, ""]  # one Claude answer can come in several pieces
        else:
            out += [f"### {when(ts)} - {who}", "", txt, ""]
        last = who
    import multaqa_files
    try:
        multaqa_files.atomic_write(a.out, "\n".join(out), private=True)
    except ValueError as e:
        ap.error(str(e))
    print(f"wrote {a.out}: {len(rows)} messages")


if __name__ == "__main__":
    main()
