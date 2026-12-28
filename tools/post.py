#!/usr/bin/env python3
"""Append a message to a channel: python3 tools/post.py <channel> "text" --by NAME [--project garden]

Writes to projects/<project>/channels/<channel>/YYYY-MM.md under a '### YYYY-MM-DD HH:MM - NAME' heading.
The text can come from stdin instead. Add --commit to commit it right away.

Which project: --project, else the MULTAQA_PROJECT environment variable, else the only project there is.
"""
import argparse
import os
import sys

import hub


def pick_project(given):
    """The project id to post to: given, else MULTAQA_PROJECT, else the only project; else an error message."""
    slug = (given or os.environ.get("MULTAQA_PROJECT", "")).strip()
    if slug:
        return slug
    slugs = [p["slug"] for p in hub.projects()]
    if len(slugs) == 1:
        return slugs[0]
    if not slugs:
        sys.exit("No projects yet. Create one in the Multaqa page first.")
    sys.exit("Which project? Use --project or set MULTAQA_PROJECT. Choose from: " + ", ".join(slugs))


def main():
    ap = argparse.ArgumentParser(description="Post a message to a channel")
    ap.add_argument("channel")
    ap.add_argument("--project", default="", help="project id (folder under projects/); default: MULTAQA_PROJECT, "
                    "or the only project")
    ap.add_argument("--by", required=True, help='who is posting, e.g. "Sam" or "Claude (Sam\'s session)"')
    ap.add_argument("--commit", action="store_true", help="commit the message to Git")
    ap.add_argument("text", nargs="?", help="message; read from stdin when left out")
    a = ap.parse_intermixed_args()   # options may come before, between or after the channel and the text
    text = a.text if a.text is not None else sys.stdin.read()
    saved = False
    try:
        project = pick_project(a.project)
        pr = hub.Project(project)
        with hub.data_lock(data=pr.data):
            f = pr.post(a.channel, a.by, text)
            saved = True
            warning = pr.channel_warning(f)
            if a.commit:
                hub.commit([f], f"{project}/{a.channel}: message from {hub.clean_name(a.by)}")
    except (ValueError, hub.GitError, hub.CommitError, OSError) as e:
        sys.exit(("Posted, but Git failed. Don't post again. " if saved else "") + str(e))
    print(f"posted to {f.relative_to(pr.data).as_posix()}")
    if warning:
        print(warning, file=sys.stderr)


if __name__ == "__main__":
    main()
