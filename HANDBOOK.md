# Session Digest: handbook

Session Digest reads your old Claude chats on **your own computer** and tells you which ones left something unfinished. It uses **zero tokens**. Nothing is sent anywhere unless you press "Ask Claude" yourself.

## The one-minute version

1. You get **one notification at each time you chose** (default: 9:00 once a day).
2. Click it. The page opens in one step. Tick what you finished, skip what is not yours.
3. Old or huge chats get a short **handoff note**: start a new chat from it instead of resuming (saves tokens).
4. The page also shows unused **worktrees** with their size and idle days; remove the safe ones with one click.

## The notification rules (the rulebook)

| Rule | What it means |
| --- | --- |
| One per time | You get **at most one notification per chosen time of day**. A digest that refreshes again in the same slot (a retry, a second trigger, a Refresh) is quiet. |
| You choose the times | 1 to 4 times, 24-hour clock, for example `09:00` and `19:00`. |
| You choose what a notification is for | `always` (also "all clear"), `needs` (only when something needs you), `off` (digest is written, no popup). |
| Weekdays only (optional) | Nothing on Saturday and Sunday. Monday morning catches up once. |
| Laptop was asleep | At the next check you get **one** catch-up digest and **one** notification for the latest slot you missed, not one per missed slot. |
| Notification could not be shown | It is retried at most 4 times (about 2 hours), never all day. |
| First install | You get **one** welcome notification, so you know notifications reach your screen. It is never repeated on updates. |

### Change the rules

In the page: **Notifications > Change**. Or in a terminal:

```
node digest.cjs settings                                          show the current rules
node digest.cjs settings --times 09:00,19:00                      morning and evening
node digest.cjs settings --notify needs                           only ping me when something needs me
node digest.cjs settings --weekdays on                            Monday to Friday only
node digest.cjs settings --times 09:00,19:00 --notify needs --weekdays on --test
```

No restart is needed; the schedule reads the new rules at its next check. At install time the same options exist: `node install.cjs --apply --times 09:00,19:00 --notify needs --weekdays on`.

**Good setups**

| You are | Use |
| --- | --- |
| Most people | `--times 09:00` (default) |
| Want a morning check and an end-of-day check | `--times 09:00,18:30 --notify needs` (the evening one only appears if something needs you) |
| Do not want popups at all | `--notify off` and open the page from the Start menu / Spotlight when you like |
| Office hours only | `--weekdays on` |

## Everyday use

| I want to | Do this |
| --- | --- |
| Open the latest page, from anywhere | Type **`digest`** in any terminal, or **`/session-digest`** in any session (or **`! digest`** in the chat). It rebuilds the digest first, then opens the page in your browser, so it works whichever folder a session has open |
| Open the page (other ways) | Click the notification, or Start menu > **Session Digest** (Mac: Spotlight > **Session Digest**), or `node digest.cjs ui` |
| Look at an item tomorrow instead | Page > **Snooze** on the item: hidden until 09:00 tomorrow, then listed again if it is still open. **Undo** cancels it |
| Tick things | Tick the box in the page. Or `node digest.cjs done 1 3` / `skip 2` / `wrong 5` |
| Ask Claude about one chat | Page > **Ask Claude** on that chat: 5-line explanation under Details, your own question, follow-ups. Shows the token cost before Send; every call is counted in Analytics. Advice only: it never ticks or deletes anything |
| Ask Claude about all unclear chats | Page > Worth a look > **Ask Claude about all unclear chats** (cost first, needs a confirm) |
| Archive a chat | Page > **Archive** on that chat (asks first): hides it here and lists it under **Archived chats**, where **Unarchive** brings it back (also counts the chat size as *Resume avoided* in Analytics). The Claude app is not changed (outside edits are ignored by the app), so archive it there too if wanted. Never deletes |
| Open a chat or a restart note in the Claude app | Details > **Open this chat in Claude app** / **Open in Claude app** (new chat, text pre-filled, never sent for you) |
| See what the tool saved you | Page > **Analytics** (tokens saved = estimate, counted only when a new chat started from a note; space freed = measured; Ask Claude tokens = reported usage or labelled estimate) |
| Restart an old chat cheaply | Copy the restart prompt from its Details, paste it in a **new** chat |
| Free disk space | Page > **Free up disk space** > **Remove** (one click per worktree, or one button for all safe ones; no need to go back to Claude). Only worktrees with nothing unsaved are offered, the check is repeated right before deleting, and the branch is kept. Get one back with `git worktree add <folder> <branch>` |
| Learn the page | A short walkthrough opens the first time (skip any time); page header > **Take the tour** shows it again |
| See what it has saved | Page header line "Saved so far" or `node digest.cjs stats` |
| Check it is healthy | `node digest.cjs status` |

## Where things live

| What | Where |
| --- | --- |
| Your digests | The folder chosen at install (default `Documents/Session Digest`): `LATEST.md`, one dated copy per day (kept 7 days), `handoffs/` |
| Settings and state | `~/.claude/session-digest/` (`config.json` = your rules, `state.json` = your ticks, `notify-log.json` = receipts) |
| The program | `~/.claude/session-digest/bin/` (plain Node scripts, no dependencies) |

## Privacy and safety

- It only **reads** your local Claude transcripts. Nothing leaves your computer. Page address is `127.0.0.1` only, protected by a one-time key, closes by itself after 30 idle minutes.
- The only things it ever deletes: dated digest copies older than 7 days, its own old notes, and a worktree **you** confirm removing (checked again right before, no force, branch kept).
- "Ask Claude" is the only thing that can use tokens. It sends short excerpts (max 20 chats, each once), and only after you confirm. It needs the `claude` command (see below) or you can copy and paste.
- Do not share your digest folder: it lists your chat titles and branch names.

## If something is off

| Problem | Fix |
| --- | --- |
| Too many popups | `node digest.cjs status` shows the rules and the last receipts. Set `--notify needs` or `--notify off`. (A bug that fired a popup every 15 minutes was fixed on 4 Dec 2026: one per chosen time, always.) |
| No popup at all | `node digest.cjs settings --test`. Windows: Settings > System > Notifications, and turn off Focus assist; Mac: System Settings > Notifications. Your digest is still written either way |
| Mac: no popup | The popup is a small dialog with an **Open page** button. If you see nothing, allow **Script Editor** in System Settings > Notifications and check Focus is off. Then `node digest.cjs settings --test` |
| Mac: clicking the popup did not open the page | Older versions sent a plain notification that Mac ties to Script Editor, so a click could not open the page. Update, run `node install.cjs --apply`, then `node digest.cjs settings --test`: you should get a dialog, and **Open page** opens the page. Or type `digest` in a terminal / open the "Session Digest" app from Spotlight |
| Mac: the daily digest never appears in the folder | macOS can refuse a background job access to Documents, Desktop and Downloads. The digest is then saved in `~/.claude/session-digest` and the page says so. Pick a folder outside those three: `node install.cjs --apply --folder ~/SessionDigest` |
| Click opens nothing | Use Start menu / Spotlight > Session Digest, or `node digest.cjs ui`. Mac: a plain notification cannot be clicked unless `terminal-notifier` is installed (`brew install terminal-notifier`) |
| "A newer version is available" | Run `node install.cjs --apply` from the source folder again. Your rules and ticks are kept |
| Ask Claude says "claude command not found" | Install the Claude Code command line (Windows `irm https://claude.ai/install.ps1 \| iex`, Mac `curl -fsSL https://claude.ai/install.sh \| bash`), or use copy and paste. The installer may leave it off your PATH; the digest also looks in `~/.local/bin` |
| Ask Claude says "not signed in" | Run `claude auth login` in a terminal once (the page tells you before you click). Or use copy and paste |
| Remove everything | `node install.cjs --remove` and delete `~/.claude/session-digest` |

## What it needs

Node.js 18 or newer, Windows 10/11 or macOS. Git (for worktree checks). The GitHub CLI `gh` is optional (it lets the digest see whether a PR was merged).
