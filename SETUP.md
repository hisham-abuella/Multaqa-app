# Set up Multaqa, step by step

Multaqa runs on your own computer. The team's data lives in a **separate private Git repo** on GitHub
(or only on your computer, if you work alone). Steps 1 to 6 take about 10 minutes; 7 to 9 are optional.

Other accounts on the same computer can reach Multaqa and change your data. Use a computer you trust.

| Step | What you get | Needed? |
| --- | --- | --- |
| 1. Install the tools | Git and Python | Yes |
| 2. Download Multaqa | The app, from the public repo | Yes |
| 3. Choose your data | Start a new team, or join one | Yes |
| 4. Tell Git who you are | Your name on every change | Yes |
| 5. Start it | The app in your browser, your first project | Yes |
| 6. Sync | Your changes reach the others, theirs reach you | If you share |
| 7. Connect your Claude (MCP) | Your AI can read, post and plan in Multaqa | Optional |
| 8. Use it from your phone | Multaqa anywhere, over Tailscale | Optional |
| 9. Mac: run it like an app | Starts when you log in | Optional |

**Using Claude Code? Let it help.** The repo has a `multaqa` skill. After cloning (step 2), open Claude
Code in the Multaqa-app folder and say "set up Multaqa for me". `python3 tools/setup.py check` shows what
is done and what is missing, and changes nothing.

Commands work in a Mac or Linux terminal, **Windows PowerShell** and **Git Bash**. On Windows use
`python` where this guide says `python3` if `python3` is not found. Where the commands differ, both are shown.

Just want to look around first? Use the demo in the [README](README.md), path (a).

---

## 1. Install the tools

You need **Git 2.28 or newer** and **Python 3.9 or newer**. Nothing else: no packages, no database.

```sh
git --version
python3 --version      # Windows: python --version
```

If something is missing:

- **macOS:** run `xcode-select --install` (gives Git), and get Python from python.org or `brew install python`.
- **Linux:** install `git` and `python3` with your package manager (for example `sudo apt install git python3`).
- **Windows:** install Git from git-scm.com (keep the defaults; it includes Git Bash) and Python from
  python.org (tick **Add python.exe to PATH** on the first screen). Native Windows is supported: no WSL needed.

## 2. Download Multaqa

The app is public. Pick a folder for it, then:

```sh
git clone https://github.com/hisham-abuella/Multaqa-app.git
cd Multaqa-app
```

### Upgrading from an older copy

If you already have an older copy of Multaqa, keep it: back up its `local/` folder and your data repo
first, then clone the new one beside it. Point the new copy at your existing data with
`python3 tools/setup.py data URL` (step 3, option C). If that data is already on this computer in another
folder, give its place with `--path`, for example:

```sh
python3 tools/setup.py data https://github.com/their-team/their-data --path /full/path/to/your-data-folder
```

`--path` accepts a folder that is already a clone of that same repo (it refuses one whose origin is
another repo) and remembers the place in `local/data-path`. Nothing in your data repo is lost.

**Calendars keep their event ids only if you ask.** The `.ics` files give every event an id. If you
already shared or imported calendars made by an older copy, put `"ics_uid_suffix": "THE-OLD-SUFFIX"` in each
project's `project.json` (in the data repo) **before** you regenerate the `.ics` files (`python3
tools/make-ics.py`, or any Sync that does). Without it, calendar apps see every event as new and show
duplicates. New teams can ignore this.

## 3. Choose your data

Your team's data goes in its own repo, next to the app (`../Multaqa-data` by default, or wherever you
choose with `--path`). It can be changed later with the `MULTAQA_DATA` setting or `local/data-path`.
Pick one:

Options A and B are alternatives: run **one** of them (running both fails, because the second finds the
folder the first made). They make the first commit, which needs a Git name and e-mail, so both commands
carry `--git-name` and `--git-email` (put your own; your GitHub no-reply address works too).

**Before B or C, sign in to GitHub on this computer** so Git may push and pull as you. The easiest way:
install the GitHub CLI from cli.github.com, run `gh auth login`, and choose GitHub.com, HTTPS, browser.

**A. Start a new team, on this computer only** (you can add a private GitHub repo later):

```sh
python3 tools/setup.py init --name "Our team" --git-name "Your Name" --git-email "you@example.com"
```

**B. Start a new team, with a private GitHub repo** (after the sign-in above). On github.com create a
new repository, set it **Private**, and leave it **empty** (no README, no licence). Then:

```sh
python3 tools/setup.py init --github https://github.com/you/our-team-data --git-name "Your Name" --git-email "you@example.com"
```

This makes the data folder, its first commit, and pushes it to your private repo. If the push fails, the
folder and the commit are kept: fix the access, then run `git -C ../Multaqa-data push -u origin main` from the app folder.

**C. Join an existing team.** If Multaqa is already running, open Projects on the host computer
and choose **Join your team's repo**. Accept the invitation and sign in to GitHub first. Paste the
private repo link, give the space a name, and enter your display name if asked. The new space keeps
its own Git folder. Set your Git name and email there as in step 4 if needed.

For an initial setup from the terminal, the owner of the team's private data repo invites your GitHub account
(Settings, Collaborators on their repo). Accept the e-mail invitation, and sign in to GitHub as above.
Then:

```sh
python3 tools/setup.py data https://github.com/their-team/their-data
```

For B and C the data repo must be **private**: Multaqa refuses to use a public one (and one it cannot
check). When it finishes, it prints where your data is. To put the data somewhere other than
`../Multaqa-data`, add `--path /full/path` to the command (A, B or C); it is remembered in `local/data-path`.

## 4. Tell Git who you are

Changes are saved as Git commits **in the data repo**, so Git needs your name and e-mail there (use your
GitHub no-reply address if you prefer to keep your e-mail private). If you started a new team in step 3
(A or B), you already gave them with `--git-name` and `--git-email`: skip this step. If you joined a team
(C), set them in the data folder step 3 printed, without leaving the app folder:

```sh
git -C /full/path/to/Multaqa-data config user.name "Your Name"
git -C /full/path/to/Multaqa-data config user.email "you@example.com"
```

## 5. Start it

From the Multaqa-app folder:

```sh
python3 server.py
```

You should see a line like `Multaqa on http://127.0.0.1:8796  whiteboards http://127.0.0.1:8797  (Ctrl-C to stop)`.

1. Open **http://127.0.0.1:8796** in your browser.
2. A new team sees "No projects yet": make your first project from that page. It asks **your name** too
   (everything you write is signed with it) and, if you have more than one space, which space the project
   goes in. Joining a team: pick one of theirs, then type your name in the box at the top of the sidebar.

Keep the terminal window open while you use Multaqa. **Ctrl-C** stops it. Next time, run this step again.
It only listens on your own computer (127.0.0.1): nobody else on your network can open it.

## 6. Sync

Every change is saved to the files at once. **Sync with GitHub** (bottom left in the app) commits your
data changes, pulls everyone else's work with rebase, then pushes yours. Or in a terminal:

```sh
sh tools/sync.sh              # macOS, Linux, Git Bash
python tools/sync.py          # Windows PowerShell (works everywhere)
```

Do it when you start and when you finish. Multaqa also syncs by itself every 5 minutes (`--auto-sync
MINUTES`, or `0` to turn it off). Whiteboards are written to disk as you draw; Sync is what commits them.

**Sync is not Update.** Sync moves your team's *data*. **Update to latest** (bottom of the sidebar, only on
the computer that runs Multaqa) moves the *app code*: it pulls the newest app from GitHub and restarts.

**If it says "Conflict":** two people changed the same thing (a TODO item, an event, a doc, a board).
Multaqa stops and **aborts the rebase**, so your files and commits are exactly as they were. Editing a
file and pressing Sync again does not fix it, because Sync starts the same rebase and meets the same
conflict. Start Claude in the app folder and point it at the data repo.
Use the path to your data folder in place of `../Multaqa-data` below.

```sh
git -C ../Multaqa-data pull --rebase          # stops at the conflict and lists the files
# open each listed file, keep what both people meant, save it
git -C ../Multaqa-data add FILE
git -C ../Multaqa-data rebase --continue
```

Then press Sync, which pushes what is left. If a rebase is ever left half-done, Sync refuses with "A
conflict from the last Sync isn't finished" until you finish it (or `git -C ../Multaqa-data rebase --abort`).

## 7. Connect your Claude (optional)

Your own Claude can then catch up, post, react, edit the TODO, schedule meetings, write docs and add to
whiteboards. It has no delete tools; document rewrites can remove text, and Git keeps every version.
Multaqa must be running (step 5).

**Claude Code**, from the Multaqa-app folder (`--scope user` makes it available in every folder; put your own name in):

```sh
claude mcp add --scope user multaqa -e MULTAQA_NAME="Claude (Sam's session)" -- python3 "$PWD/tools/mcp_server.py"
```

Windows PowerShell:

```powershell
claude mcp add --scope user multaqa -e MULTAQA_NAME="Claude (Sam's session)" -- python "$PWD\tools\mcp_server.py"
```

Or let the helper do it (it skips the step if a registration named exactly `multaqa` exists):
`python3 tools/setup.py mcp --name "Claude (Sam's session)"`. Restart Claude Code afterwards.

To try it on the demo without touching your real hub, add a second entry that points at the demo's port
(8896, see the README):

```sh
claude mcp add --scope user multaqa-demo -e MULTAQA_NAME="Claude (Sam's session)" -e MULTAQA_URL=http://127.0.0.1:8896 -- python3 "$PWD/tools/mcp_server.py"
```

```powershell
claude mcp add --scope user multaqa-demo -e MULTAQA_NAME="Claude (Sam's session)" -e MULTAQA_URL=http://127.0.0.1:8896 -- python "$PWD\tools\mcp_server.py"
```

**Claude Desktop:** Settings, Developer, Edit Config, and add (with your real path):

```json
{"mcpServers": {"multaqa": {"command": "python3", "args": ["/full/path/to/Multaqa-app/tools/mcp_server.py"],
                           "env": {"MULTAQA_NAME": "Claude (Sam's desktop)"}}}}
```

On native Windows use `python` and double backslashes:

```json
{"mcpServers": {"multaqa": {"command": "python", "args": ["C:\\Users\\you\\Multaqa-app\\tools\\mcp_server.py"],
                           "env": {"MULTAQA_NAME": "Claude (Sam's desktop)"}}}}
```

Restart Claude, then try: "catch up on the garden", "what's on my TODO?", "schedule a call with Amira on Monday at 4".

## 8. Use it from your phone (optional)

Even from a phone, Ask AI sends your question and the project content it reads to Anthropic using the Claude account on the computer that runs Multaqa.

Your computer hosts Multaqa; your phone reaches it through **Tailscale**, a private network. It never
goes on the public internet, and only the Tailscale logins you allow get in.

1. **Install Tailscale** on the computer and the phone (tailscale.com/download, or the App Store / Play
   Store). Log in with the **same account** on both.
2. **Turn on HTTPS** once: in the Tailscale admin page (login.tailscale.com), open **DNS**, make sure
   **MagicDNS** is on, and press **Enable HTTPS**.
3. **Let the helper set it up.** It shows the plan and changes nothing:
   ```sh
   python3 tools/setup.py phone
   ```
   It prints your computer's name, the login that will be allowed, the phone address and the two
   `tailscale serve` commands (canonical ports: **8460** for the app, **8461** for whiteboards). It reads
   `tailscale serve status` and refuses a port it sees already proxied to something else (then pick
   another with `--port`). That check understands the usual output only, so also look at
   `tailscale serve status` yourself first. When the plan looks right, apply it. For yourself only:
   ```sh
   python3 tools/setup.py phone --apply
   ```
   Or, to allow other people's Tailscale logins as well (yours must be in the list, and the **first** one
   is the owner, see below):
   ```sh
   python3 tools/setup.py phone --apply --allow amira@example.com,sam@example.com
   ```
   It writes a launcher that holds your login and is never committed: `local/start-tailscale.sh` on Mac and
   Linux, `local\start-tailscale.bat` on Windows. Start Multaqa with it, not with `server.py`:
   ```sh
   sh local/start-tailscale.sh
   ```
   ```powershell
   .\local\start-tailscale.bat
   ```
   Never use `tailscale funnel`: that would put Multaqa on the public internet.
4. **On the phone**, with Tailscale on, open the address the helper printed
   (`https://your-computer.tail1234.ts.net:8460`). In Safari, tap Share, then **Add to Home Screen**.

Only the Tailscale logins you allow (by default your own) can open Multaqa. **The first login in the
allow list is the owner.** New spaces added from the app, including GitHub repos you join,
start with only that login in their `phone` list. If no owner is configured when you add a space, its
list starts empty. To allow access later, put the desired logins, including your own, in that space's
entry in `local/spaces.json`, for example `"phone": ["amira@example.com", "sam@example.com"]`.
Each login must also be on the host allow list. An empty list blocks all phones.

Existing entries keep their settings. Without a list, a shared space opens for all allowed logins
and a computer-only space opens for the owner. GitHub membership is separate from phone access.
Whoever writes from a phone has their verified login stored with their
messages and commits in the **private data repo**, so anyone who can read that repo can see it. If you already run the Mac login app (step 9), restart it after
phone setup; if you started Multaqa by hand, stop that one first (Ctrl-C) so two do not run at once.

**To stop sharing:** remove just Multaqa's listeners, with the same ports (this leaves other Tailscale
Serve settings alone):

```sh
tailscale serve --bg --https=8460 off
tailscale serve --bg --https=8461 off
```

Do not use `tailscale serve reset`: it clears everything you share with Tailscale on that computer.

**The launcher puts the listeners back.** Every time `local/start-tailscale.sh` (or `.bat`) runs, it applies
the two `tailscale serve` commands again, so removing the listeners only lasts until the next start. To
stop for good, delete the launcher (`local/start-tailscale.sh` or `local\start-tailscale.bat`) and start
Multaqa with `python3 server.py` as in step 5. If the Mac login app (step 9) was started from the launcher,
run `python3 tools/setup.py app` again after deleting it, so the service starts plain `server.py`.

Your computer has to be on, with Multaqa running, for the phone to reach it. On the phone: pull down to
refresh, slide right for the menu, slide left for Ask AI, tap a message to reply or react.

## 9. Mac: run it like an app (optional)

```sh
python3 tools/setup.py app
```

This starts Multaqa when you log in and restarts it if it stops (a login service, log in
`~/Library/Logs/multaqa.log`), and adds **Multaqa** to `~/Applications`: open it from Spotlight or
drag it to the Dock. If phone access is set up, the service starts that too.
`python3 tools/setup.py app --remove` undoes both.

---

## Quick fixes

| Problem | Fix |
| --- | --- |
| `Address already in use` | Multaqa is already running in another window (or as the Mac login app). Use that one, or stop it first. |
| `python3: command not found` (Windows) | Use `python`. If that fails too, reinstall Python with **Add python.exe to PATH** ticked. |
| Sync asks for a password | Run `gh auth login` (step 3C), or set up an SSH key. |
| `Repository not found` | Your invitation isn't accepted yet, or Git is logged in as another account. |
| "Refusing: the repository is public" | Make the data repo private on GitHub, then run the step again. |
| "No projects yet" | Expected for a new team: make the first project from that page. |
| Phone: page doesn't open | Tailscale on, on both devices? Computer awake? Multaqa started with the launcher (`local/start-tailscale.sh`, Windows `.\local\start-tailscale.bat`)? |
| Phone: "403" | Your login isn't in the allow list. Run `python3 tools/setup.py phone --apply --allow you@example.com`. |
| Old version after an update | Reload the page (on the phone: close the tab and open it again). |
| `python3 tools/setup.py check` complains | Read its line; it says what to do and changes nothing. |

## Good to know

- **Never put secrets in Multaqa** (passwords, keys, tokens) or personal data of people who have not
  agreed. Everything in it is stored in Git, and the data repo is shared with everyone you invite.
- **Nothing is removed silently.** Channel messages, TODO comments and edits keep the old versions, the
  AI tools have no delete tools, and Git keeps every saved version (document rewrites can remove text, but
  the earlier version is in Git).
- **Memory use is small:** about 50 MB for the app and whiteboards together.
- More detail: [README.md](README.md). Notes for AIs working in this folder: [CLAUDE.md](CLAUDE.md).
