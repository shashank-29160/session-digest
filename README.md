# Session Digest

Session Digest looks through your earlier Claude chats and tells you, in plain words, **what you left unfinished**. It also lists the old project copies (git worktrees) those chats left on your disk, and lets you delete the safe ones with one click.

- **Costs no tokens.** It reads the chat transcripts already on your computer with plain rules. Nothing is sent anywhere. (The optional "Ask Claude" button is the only part that can use tokens, and only after you confirm.)
- **Works on Windows and macOS.** Windows is tested end to end. macOS is written but **not yet tested on a real Mac** (see [Mac notes](#mac-notes)).
- **No admin rights, no dependencies.** Plain Node.js scripts, nothing to `npm install`.

## Open the page any time

Type **`digest`** in a terminal. In any Claude chat type **`/session-digest`** (works in every chat). Or run the command from inside the chat with the exclamation mark: **`! digest`**. (If you installed an older version, run `node install.cjs --apply` again so the chat can find the command.) It refreshes the digest and opens the page in your browser, from any folder. On Windows you can also use the **Session Digest** item in the Start menu; on a Mac, Spotlight → **Session Digest**. If `digest` is not found, open a **new** terminal window (details in [Everyday use](#3-everyday-use)).

How accurate it is, what was checked and what is still imperfect: [`ACCURACY.md`](ACCURACY.md).

A longer illustrated guide is in [`docs/Session-Digest-Guide.pdf`](docs/Session-Digest-Guide.pdf).


---

## 1. What you need

| Need | Details |
| --- | --- |
| Node.js | Version 18 or newer (tested on Node 26). Check with `node --version`. Get it from <https://nodejs.org>. |
| git | Used to check worktrees and PRs. Check with `git --version`. |
| Claude Code or the Claude desktop app | Session Digest reads the chats they save in `~/.claude/projects`. |
| Optional: GitHub CLI `gh` | Lets it show whether a PR from a chat is merged or still open. Without it, PR status says "not checked". |
| Optional: `claude` command, signed in | Only for the "Ask Claude" button. See [Ask Claude](#5-ask-claude-optional). |

---

## 2. Install (about 2 minutes)

1. **Download the code.** On the GitHub page click **Code → Download ZIP**, then unzip it anywhere (for example your Downloads folder).
2. **Open a terminal in the unzipped folder** (the one that contains `install.cjs`).
   - Windows: open the folder in File Explorer, click the address bar, type `powershell` and press Enter.
   - Mac: open Terminal, type `cd ` (with a space), drag the folder into the window, press Enter.
3. **Preview what it will do** (changes nothing):

   ```
   node install.cjs --print
   ```

4. **Install it:**

   ```
   node install.cjs --apply
   ```

   That is all most people need. You get one welcome notification, a first digest, and the page opens.

**Choose when you are notified** (optional, same command):

```
node install.cjs --apply --times 09:00,19:00 --notify needs --weekdays on
```

### Install options

| Option | What it does |
| --- | --- |
| `--times 09:00,19:00` | Times of day to be notified, 24-hour clock, 1 to 4 times. Default: `09:00` once a day. |
| `--notify always` / `needs` / `off` | `always`: every time. `needs`: only when something needs you (silent when all clear). `off`: write the digest but never notify. Default: `always`. |
| `--weekdays on` / `off` | `on`: Monday to Friday only. Default: `off`. |
| `--folder <dir>` | Put the digest files in this folder. |
| `--here` | Put them in a `Session Digest` folder inside the folder you run the command from. |
| `--hook` | Also show a one-line summary at the start of every Claude session (adds a hook to `~/.claude/settings.json`, with a backup). Off by default. |
| `--no-open` | Do not open the page at the end. |
| `--no-welcome` | Skip the welcome notification. |

Default digest folder: a `Session Digest` folder inside the workspace you last used in Claude (so it shows in Claude's file panel), otherwise `Documents/Session Digest`. If that folder is inside a git project, it is added to that project's local exclude file so it can never be committed.

### What the installer sets up

| Item | Windows | macOS |
| --- | --- | --- |
| Program copy | `%USERPROFILE%\.claude\session-digest\bin` | `~/.claude/session-digest/bin` |
| Scheduled job | Task Scheduler task `ClaudeSessionDigest`, current user, runs hidden: every 5 minutes, at logon and when a network connects | LaunchAgent `com.amber.session-digest`: every 5 minutes and at login |
| Chat command | `/session-digest` skill in `~/.claude/skills/session-digest` (works in every Claude session) | same |
| One-word command | `digest` (a small file in `%LOCALAPPDATA%\Microsoft\WindowsApps`, already on your PATH) | `digest` in `~/.local/bin` (add that folder to your PATH if it is not there) |
| One-click entry | "Session Digest" in the Start menu, and clicking the notification opens the page | "Session Digest" app in `~/Applications` (type its name in Spotlight) |
| Handbook | `Session Digest - Handbook.md` next to your digests | same |

The scheduled job only runs `digest.cjs run --if-due --notify`. It exits within a second unless a notification time has passed, so it is not busy in the background.

---

## 3. Everyday use

| I want to | Do this |
| --- | --- |
| **Open the latest digest page** (from anywhere) | Type `digest` in a terminal, or `/session-digest` in any Claude session (or `! digest` in the chat). It refreshes the digest first, then opens the page in your browser. |
| Open it from Windows | Start menu → **Session Digest**, or click the notification. |
| Open it from a Mac | Spotlight → **Session Digest**. |
| Tick items | Tick the box in the page. Ticking only changes the list, never your chats. Or `digest done 1 3`, `digest skip 2`, `digest wrong 5`. |
| See the counts without the page | `digest brief` |
| Check it is healthy | `digest status` |
| See what it has saved you | `digest stats` |
| Change notification rules | `digest settings --times 09:00,19:00 --notify needs --weekdays on` (or in the page: **Notifications → Change**). `digest settings` shows the current rules. |
| Send a test notification | `digest settings --test` or `digest notify-test` |
| Rebuild the digest now, no page | `digest run` |
| Open the digest file or folder | `digest open` or `digest open --folder` |

If `digest` is not found, use the long form: `node ~/.claude/session-digest/bin/digest.cjs <command>` (Windows PowerShell: `node "$env:USERPROFILE\.claude\session-digest\bin\digest.cjs" <command>`).

### The page

- **Summary tiles and a jump bar** at the top: chats that need you, disk space you can free, when you are notified.
- **Needs you:** one card per chat with something still open. **Tick** when done, **Snooze** to hide it until 09:00 tomorrow (it comes back by itself if it is still open), **Skip** to hide it for good, **Undo** to reverse any of these.
- **On every chat:** **Ask Claude** (a short 5-line explanation under *Details*, your own question, follow-ups; see [section 5](#5-ask-claude-optional)) and **Archive** (asks first, then hides the chat here and lists it under *Archived chats* with an Unarchive button; the Claude app itself is not changed).
- **Details** of a chat: **Open this chat in Claude app** (opens that exact chat), and for old or large chats **Open in Claude app** (starts a NEW chat in the app with the restart note already typed in; nothing is sent until you press Enter, and the app asks you to confirm the folder) next to **Copy restart prompt**. Windows and Mac: the Claude desktop app must be installed.
- **Hiding things for good:** under *Looks finished* press **Finished, hide it** (it stays hidden) or **Not finished** (it moves back to the open list). Under *Unsaved work in finished chats* and *Maybe open*, tick the box to hide the item; an unsaved-work item comes back only if its number of uncommitted files changes, and it disappears by itself once the folder is clean. Archiving or **I already deleted it** also adds the chat size to Analytics as *Resume avoided* (an estimate).
- **Archived chats:** every chat you archive here is listed in its own *Archived chats* group with an **Unarchive** button, so a mistake is one click to undo. To also archive them inside the Claude desktop app, the group has a **Copy archive request** button: paste it into a Claude desktop chat and Claude finds the chats and archives them after you say yes (this page cannot change the app by itself).
- **Analytics:** tokens saved by starting new chats from short notes, disk space freed by removing old worktrees, the tokens Ask Claude used, and **Resume avoided** (the size of old chats you archived or marked deleted instead of resuming; an estimate, counted once per chat, Unarchive takes it back), shown as four small numbers in a column on the right; click one to open its detailed graph in a pop-up with a Last 7 / 15 / 30 / 90 days filter (close it with the x, Esc or a click outside). The graph keeps one point per day for the last 90 days; the big totals are never trimmed. It updates after every digest run and when you press **Refresh**. Tokens saved is an estimate and is counted only when a new chat really started from a note; disk space is measured right before a folder is deleted; Ask Claude tokens are the usage Claude reports (otherwise an estimate, labelled as such).
- **Worth a look:** lower-certainty finds, folded away. The button **Ask Claude about all unclear chats** lives here.
- **Free up disk space:** see [below](#4-free-up-disk-space-worktrees).
- **Notifications:** choose your times, weekdays only, and what a notification is for.
- **First-time tour:** a short walkthrough opens **only the first time** you open the page. Press **Take the tour** in the header to see it again.
- The page runs only on your own computer (127.0.0.1) and closes itself after 30 idle minutes.

### Notification rules

- At most **one notification per chosen time**. A refresh or retry in the same slot is silent.
- If the laptop was asleep or off, you get **one** catch-up notification for the latest missed time, not one per missed time.
- A notification the system could not show is retried at most 4 times.
- `--notify needs` stays silent when nothing needs you.

---

## 4. Free up disk space (worktrees)

A worktree is a separate copy of a project that a Claude chat made. When its chat is finished and everything is saved, the copy only wastes space.

- The page lists each unused worktree with its size and idle days.
- **Remove** deletes one safe worktree with one click. **Remove N safe, free X** deletes all safe ones. No extra confirmation step, and no need to go back to Claude.
- Only worktrees with **nothing unsaved** are offered: no uncommitted files, every commit already on a remote, no local-only files, not locked, no merge in progress, not linked into a skill. This check is repeated right before deleting.
- It uses `git worktree remove` (no force) and **keeps the branch**. To get a worktree back: `git worktree add <folder> <branch>`.
- A worktree marked **Save first** is never removed. Folders no Claude chat ever used are listed but never removed by the page.

From the terminal: `digest worktrees` lists them with sizes; `digest worktrees --remove --yes` removes the safe ones.

---

## 5. Ask Claude (optional)

For chats the rules cannot judge, the **Ask Claude** button on each chat (or **Ask Claude about all unclear chats** in *Worth a look*) asks Claude for a short opinion. Everything else in Session Digest works without it, so you can skip this section.

### What you need (one-time, about 5 minutes)

| Need | Why |
| --- | --- |
| A Claude account (the one you already use for Claude Code or the Claude app) | The answer is produced under your account, so it counts towards **your** usage. |
| The `claude` command (Claude Code) installed on this computer | The page runs it for you; there is no key to paste anywhere. |
| Signed in once with `claude auth login` | Without a sign-in the page cannot send, and says so. |

1. **Install Claude Code** if you do not have it. Windows PowerShell: `irm https://claude.ai/install.ps1 | iex`. Mac: `curl -fsSL https://claude.ai/install.sh | bash`. Open a **new** terminal afterwards.
2. **Sign in once:** `claude auth login` (a browser window opens; approve it). On Windows the installer puts `claude.exe` in `%USERPROFILE%\.local\bin`; Session Digest finds it there even if it is not on your PATH, so if `claude` is not found run `& "$env:USERPROFILE\.local\bin\claude.exe" auth login`.
3. **Check:** `claude auth status` should show `"loggedIn": true`, and `digest review` should say mode `claude command`. If so, you are ready.

You do not need to restart Session Digest or change any setting: the page looks again every time you press the button.

### How to use it

1. Open the page (`digest`) and press **Ask Claude** on the chat you want explained. A box opens under that chat's *Details* (the page does not jump). Leave it empty and press **Explain this chat** for a 5-line summary (Goal, Status, Still open, Next step, Verdict), or type your own question first. After the answer you can send **follow-ups** in the same box. Every question shows its cost (about 500 tokens) before you press Send, and every answer shows what it used; all of it is added to **Analytics**. To judge every unclear chat at once, use **Ask Claude about all unclear chats** in *Worth a look*.
2. The panel tells you **how many short excerpts** it would send and **about how many tokens** that costs. **Nothing is sent yet.**
3. Press **Send to Claude**. It takes a short while; the button says "Asking Claude...".
4. The verdict appears beside each chat as advice (for example, probably finished or still open). It **never ticks, skips or deletes anything**: you still decide.

What is sent: short excerpts of at most 20 chats, each chat judged once (a chat already judged is skipped next time). Nothing is sent without your press of the button, and never by the scheduled job.

### If something is missing

| The panel says | Do this |
| --- | --- |
| "The claude command was not found here" | Do step 1 above, then press **Ask Claude** again. |
| "installed but not signed in" | Do step 2 above (`claude auth login`), then press **Ask Claude** again. |
| Neither works for you (for example no Claude Code allowed on this computer) | Use **copy and paste**: press **Copy prompt**, paste it into any Claude chat, paste the answer into the box, press **Save answer**. Same result, no command needed. |

From the terminal: `digest review` (shows the cost, sends nothing), `digest review --run` (sends), `digest review --print` (prompt to paste elsewhere), `digest review --save -` (read a pasted answer from stdin).

---

## 6. Update, check, uninstall

| Task | Command |
| --- | --- |
| **Update** | Download the new zip, unzip, run `node install.cjs --apply` again. Your settings, ticks and notes are kept, and you get no second welcome notification or tour. |
| **Self-check** | `node selftest.cjs` (under a minute). It prints `all passed` when everything works. It works in temporary folders and leaves your own chats, digests and settings alone. |
| **Uninstall the schedule** | `node install.cjs --remove`. Removes the scheduled job, the session-start hook and the `digest` command. Keeps your digests and notes. |
| **Remove everything else** (optional) | Delete `~/.claude/session-digest` and `~/.claude/skills/session-digest`, and on Windows the "Session Digest" Start-menu item (`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Session Digest.lnk`) and the registry key `HKCU\Software\Classes\sessiondigest` (the link the notification click uses). |

### Where things live

| What | Where |
| --- | --- |
| Digest files (`LATEST.md`, one dated file per day, handoff notes) | The digest folder chosen at install. |
| Program, settings, ticks, counters | `~/.claude/session-digest` (`config.json`, `state.json`, `digest-data.json`). |
| Notification receipts | `~/.claude/session-digest/notify-log.json` |

---

## First-time questions

**What does it actually read?** The chat records Claude already keeps on your own computer (under `~/.claude`). For worktrees it also asks git whether anything is unsaved. It does not read the contents of your project files, and it changes none of your chats.

**Does it cost anything?** No tokens. The scan uses plain rules on your computer. Only the optional **Ask Claude** button can use tokens, and only after you confirm the estimate.

**Do I need to keep Claude open?** No. A small background job runs at the times you choose. If the computer was asleep or off, it catches up once when it is back (one notification, not a pile).

**What does Archive do, exactly?** After you confirm, the chat disappears from Session Digest and stays gone (Undo brings it back). It does **not** change the Claude desktop app: we tested editing the app's own session file and the app ignores it, so Session Digest no longer tries. If you also want the chat gone from the app, archive it there (the chat's *Open in Claude* link takes you to it). No chat is ever deleted.

**What do Done, Snooze and Skip mean?** **Done**: finished, it leaves the list. **Snooze**: hide until 09:00 tomorrow, then it returns if still open. **Skip**: not yours or not needed, hidden for good. **Undo** brings any of them back. These only change this list, never your chats.

**Is it safe to press Remove on a worktree?** Only worktrees with nothing unsaved get a Remove button, and the check is repeated right before deleting. The branch is kept, so the work can be brought back with `git worktree add`.

**How often will it notify me?** Once per time you chose, never more (up to 4 times a day). You can change the times, weekdays and what a notification is for in the page under Notifications, or turn them off.

**Is it shared with my team?** No. Everything stays on your computer. Each person installs their own copy, and nobody can see anyone else's chats or ticks.

**Which Claude apps does it cover?** Chats from Claude Code and the Claude desktop app's Code tab, because they save to the same place. Chats in the plain Claude web chat are not on your computer, so they are not included.

**Does it work offline?** Yes. The only parts that need the internet are the optional Ask Claude button and the optional GitHub pull-request lookup.

**What if the verdict is wrong?** Use **Skip** on a chat that is not really open, or **wrong** (`digest wrong <number>`) on one listed as done that is not. It is a helper that errs on the side of showing you more, not a judge.

**Can I stop it?** Yes: `node install.cjs --remove` removes the schedule, the session-start hook and the `digest` command. Your digests and notes stay until you delete them.

**See the tour again?** Press **Take the tour** at the top of the page. It opens by itself only the first time.

---

## 7. Privacy and safety

- It reads transcripts on your own computer only. The digest lists chat titles and short quotes, so keep the digest folder out of shared places (it is hidden from git automatically).
- Secrets that look like keys or tokens are masked in the output.
- Text copied from chats is treated as **data, never as instructions**.
- Nothing is uploaded. The only network use is the optional `gh` PR lookup and the optional Ask Claude button.
- The page listens on `127.0.0.1` only, behind a one-time key, and only accepts requests from itself.
- Counters (worktrees removed, space freed, notes used, tokens saved) stay on your own computer. "Tokens saved" is an **estimate**.

---

## 8. Troubleshooting

| Problem | Fix |
| --- | --- |
| No notification appears | Run `digest settings --test`. Windows: check Settings → System → Notifications allows "Session Digest" and Focus assist is off. Mac: see [Mac notes](#mac-notes). |
| Mac: clicking the popup did not open the page | Older versions could not do this (a plain Mac notification belongs to Script Editor). Update, run `node install.cjs --apply`, then `node digest.cjs settings --test`: the popup is now a dialog and its **Open page** button opens the page. Until then, type `digest` in a terminal or open the "Session Digest" app from Spotlight. |
| Same popup keeps coming back | Fixed in this version (one per chosen time). Update and run `node install.cjs --apply`. |
| `digest` is not recognised | Open a **new** terminal window. Or use the long form in [Everyday use](#3-everyday-use). On a Mac add `~/.local/bin` to your PATH. |
| "claude is installed but not signed in" | Run `claude auth login` once. |
| "claude command was not found" | Install Claude Code ([Ask Claude](#5-ask-claude-optional)), or use copy and paste. |
| PR status says "not checked" | Install and sign in to the GitHub CLI (`gh auth login`), optional. |
| A worktree is not offered for removal | The page says why (uncommitted files, commits not pushed, a lock, and so on). Save the work, then press Refresh. |
| Want a different folder | `node install.cjs --apply --folder <dir>`. |
| Something else | `digest status` shows the last run, the last notification and whether the chat-file reader is healthy. More detail: `Session Digest - Handbook.md`. |

### Mac notes

The macOS part is written to the platform's rules but has **not been run on a real Mac yet**. Please report what you see.

- **Popups on a Mac** are a small dialog with an **Open page** button (it needs nothing installed; it disappears by itself after 2 minutes, press **Later** to dismiss it). If you install `terminal-notifier` (`brew install terminal-notifier`) you get a normal notification instead, and clicking it opens the page.
- **Folders:** macOS can block background jobs from writing to Documents, Desktop and Downloads. If the daily digest does not appear, install with `node install.cjs --apply --folder ~/SessionDigest`. If it cannot write, it saves the digest in `~/.claude/session-digest` and says so in the page.
- The schedule is a LaunchAgent (`~/Library/LaunchAgents/com.amber.session-digest.plist`).

---

## 9. Files in this folder

| File | Purpose |
| --- | --- |
| `install.cjs` | Installer and uninstaller. |
| `digest.cjs` | Main program: scan results to digest, notifications, settings, commands. |
| `scan.cjs` | Reads chat transcripts and worktrees. |
| `ui.cjs` | The local page. |
| `review.cjs` | The optional Ask Claude helper. |
| `selftest.cjs` | Automatic self-check. |
| `skill/SKILL.md` | The `/session-digest` chat skill. |
| `HANDBOOK.md` | The full rulebook, copied next to your digests at install. |
| `docs/Session-Digest-Guide.pdf` | Illustrated guide. |
