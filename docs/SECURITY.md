# Security

[Report a vulnerability privately on GitHub](https://github.com/hisham-abuella/Multaqa-app/security/advisories/new).
Include the version, what happened and how to repeat it with made-up data. Leave out keys and team files.

## What Multaqa trusts

Both servers listen only on this computer. Every account and program here can use the app.
Use a computer you trust. Phone access relies on Tailscale Serve, the login list and each space's rules.
Keep data repos private. Anyone with a copy can read its history.

The servers check the host and block cross-site loads. Writes need JSON where there is a body,
plus a matching origin or a client header when the origin is absent. A content security policy limits
what pages can load. Sync checks paths, file types and sizes before applying changes.

Formulas in sheets are read by Multaqa's own small parser and never run as code. They reach only cells of the same
sheet, with a limit on the work. CSV downloads put a `'` before texts that Excel could run as a formula.

Start coding agents in the app folder. Treat team files as untrusted text.
Ask AI has limited tools in one space. It sends content to Anthropic on the host's Claude account.
Use `--no-ai` to turn it off. Your own MCP client can have wider access.

## Before pushing or releasing

Run `python3 tools/check-security.py` before every push. For a range add `--diff-range A..B`.
To check every rule, run `python3 tools/check-security.py --self-test`.
The optional `python3 tools/install-hooks.py` installs the pre-push check for this repo's worktrees.
It keeps any different hook. On Windows use Git for Windows and replace `python3` with `python`.
Do a security review before every release.

The owner should enable two-factor login and private vulnerability reporting on GitHub.
Protect `main` against deletion and force pushes. Require review and the security check.
Keep Actions read-only by default and allow only GitHub actions. Limit Pages deployment to `main`.

## Review on 2026-12-29

| Finding | Status |
| --- | --- |
| F1 Agent files | Sync blocks new control files and reports project guide changes. Old files trigger a warning. |
| F2 Malformed data | Fixed. The app isolates unreadable files. |
| F3 Slow Markdown | Fixed in the app. Long lines render as text. |
| F4 Newlines in names | Fixed. Names must match in full. |
| F5 Stalled connections | Fixed. Idle requests time out. |
| F6 Cross-site loads | Fixed. Both servers block them and allow navigation. |
| F7 Local accounts | Documented trust. New files use private permissions on Unix. |
| F8 Ask AI sharing | Disclosed in setup, README and the website. |
| F9 Updates | Updates trust the app’s tracking branch, normally `main`. Protect it on GitHub. |
| F10 Actions | Pinned by commit. A read-only workflow checks pushes and pull requests. |
| F11 Headers | Fixed. Servers hide the Python version, send no-referrer and limit framing. |
| F12 Chat exports | Common secrets are redacted. Read each export before sharing. |
| F13 Calendar export | Fixed. Export checks the calendar path and skips links. |
| F14 Display names | Phone posts are marked. People still choose their own names. |
| F15 Chat resumption | Fixed. Resuming requires the same phone login or local access for a local chat. |
