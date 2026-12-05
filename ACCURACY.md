# How accurate is Session Digest?

Session Digest reads your chat records with plain rules (no AI), so it can be wrong. This page says what was checked, what was found, what was fixed and what is still imperfect.

## How it was checked (6 Dec 2026)

An independent reviewer compared every item in a real digest (44 chats) with the raw chat records, and checked pull-request state with the GitHub CLI.

## What was found and fixed

| Problem found | Fix |
| --- | --- |
| A chat resumed from another folder was read twice; the stale copy was shown instead of the live one | Each session is read once, from its newest copy; a chat still being written is skipped |
| Test links in the tool's own self-test showed up as real pull requests | Placeholder owners (`acme`, `example`, `owner`...) are ignored |
| Background-task messages counted as "you answered", hiding real questions | Automated messages are no longer treated as the person talking |
| Chats that went on after a closing note or finished task list were called "done" | "Done" now means the chat ended closed; otherwise it goes to "Worth a look" |
| Unrelated chats on a shared branch were hidden as "continued" | Nothing is hidden as "continued" on shared branches (HEAD, main...) |
| An old closing recap kept producing "Left to do" lines after you replied | A recap only counts while nobody has replied since |
| A stale task list showed "Unfinished step" for work that was finished | A list not touched for 5 or more replies is ignored |
| Pleasantries ("glad that helped", "good luck tomorrow") counted as leftovers | Ignored |
| One repo's unsaved work shown twice (once for a subfolder) | One line per repo, under the repo's name |
| "22 h ago" for 21.3 hours | Hour labels use the exact age |

## Still imperfect (known)

- It works from wording. A chat title can be out of date if the chat changed topic.
- A sentence that closes a drafted message ("Okay to go ahead?") can be shown as "Waiting on you".
- A few quotes are weak (a nearby sentence instead of the exact leftover).
- When unsure it shows a chat under "Worth a look" rather than hiding it, so that list can be long.
- The summary line "N old or large" counts all such chats, but only the first 15 are listed.

Use **Skip**, **Snooze** and `digest wrong <number>` to correct it; they only change your list, never your chats.

## Mac and other systems

A GitHub Actions workflow (`.github/workflows/platform-check.yml`) runs the self-check, a real install, the commands, the page and the uninstall on macOS, Linux and Windows on every push. It cannot test the notification pop-up, a click on it, or the real daily schedule, because those need a logged-in screen.
