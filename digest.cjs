#!/usr/bin/env node
/* session-digest writer. Zero tokens, zero dependencies.
 *   node digest.cjs run [--if-due] [--notify] [--no-net] [--no-git] [--days 30] [--inactive-days 7] [--home <dir>]
 *   node digest.cjs done 1 3 | skip 2 | wrong 5      tick items by their #number (no file editing), then refresh the digest
 *   node digest.cjs open [--folder]                  open LATEST.md (or the folder)
 *   node digest.cjs ui [--no-open] [--port N]        clickable checklist page on 127.0.0.1 (tick = strike out; Skip/Undo/Refresh)
 *   node digest.cjs handoff <sessionId-prefix>
 *   node digest.cjs worktrees [--inactive-days 7] [--remove --yes]   list / remove inactive, provably-safe worktrees
 *   node digest.cjs status | stats
 * Writes into a visible folder (default ~/Documents/Session Digest, or --out / config.json): LATEST.md (tick items here),
 * one dated copy per day ("Session digest 2026-12-02 0903 - 4 need you.md", kept 7 days), and handoff notes.
 * Checklist marks: [x] done, [-] not mine, [!] on a "done" line = it was wrong. State lives in ~/.claude/session-digest. The only thing it ever deletes is a worktree you ask it to (--remove --yes). */
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { spawnSync, spawn } = require("child_process");
const sd = require("./scan.cjs");

// Windows/macOS triggers: hourly + at logon + on network connect; each only runs this when a digest is due
const kfmt = (n) => (n >= 1000 ? Math.round(n / 1000) + "k" : String(n));
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
const sha = (s) => crypto.createHash("sha1").update(s).digest("hex").slice(0, 8);
// ids survive count changes only for git lines ("2 uncommitted" -> "3 uncommitted"); every other item keeps its exact text
// unanswered/interrupted ids include the session's last activity time: a tick on "answer this" must not hide the next, different one
const itemId = (sid, i, lastTs) => sha(sid + "|" + i.kind + "|" + i.text.toLowerCase() + (["unanswered", "interrupted"].includes(i.kind) ? "|" + (lastTs || "") : ""));
// only these kinds are repeated content that may appear in several sessions; state-based kinds always show per session
const DEDUPE_KINDS = new Set(["owed", "ask", "step", "pr-open", "pr-hot", "pr-merged", "pr-note"]);

const MAX_NET_RETRIES = 2; // a run cut short by a network drop is repeated at most this many times per slot, and never announces itself again
const MAX_TIMES = 4;

/** The most recent slot (ms) at or before `now`. slots = [[h,m], ...]; weekdays skips Saturday and Sunday. Looks back up to 9 days. */
function latestSlot(now, slots, weekdays) {
  let best = 0;
  for (let back = 0; back < 9 && !best; back++) {
    const day = new Date(now); day.setDate(day.getDate() - back);
    if (weekdays && [0, 6].includes(day.getDay())) continue;
    for (const [h, m] of slots) { const s = new Date(day); s.setHours(h, m, 0, 0); if (s.getTime() <= now && s.getTime() > best) best = s.getTime(); }
  }
  return best;
}

/** Due when a slot has passed since the last digest (catches up after any gap).
 *  Called as isDue(state, now, hour, minute) for one daily time, or isDue(state, now, [[h,m],...], weekdaysOnly). */
function isDue(state, now = Date.now(), hourOrSlots = 9, minute = 0) {
  const multi = Array.isArray(hourOrSlots);
  const slot = latestSlot(now, multi ? hourOrSlots : [[hourOrSlots, minute]], multi && minute === true);
  if (!state.lastRunAt || state.lastRunAt < slot) return true;
  // the last run could not reach the network (wifi dropped): retry a couple of times after a few minutes, then give up until the next slot.
  // (a check that can never succeed here must not turn the schedule into "every 15 minutes")
  return !!state.needsNet && (state.netSlot !== slot || (state.netRetries || 0) < MAX_NET_RETRIES) && now - state.lastRunAt > 3 * 60000;
}

/** A slot has passed and nobody was told yet. Needed because opening the page or pressing Refresh rewrites the digest (lastRunAt = now),
 *  which used to make the scheduled run think "already done" and drop the notification of a time the person had just set. */
function notifyDue(state, now, settings, changedAt) {
  if (!settings || settings.notify === "off") return false;
  const slot = latestSlot(now, slotsOf(settings), settings.weekdays);
  if (!slot || (state.notifiedSlot || 0) >= slot) return false;
  return slot >= (changedAt || 0); // a time added AFTER it had already passed today waits for its next turn, no surprise popup at the moment of saving
}

/** What the tool has achieved so far. Tokens saved is an ESTIMATE: for each handoff note a new chat actually started from, the old chat's context size minus the note's size. */
function impactOf(s) {
  const m = s.metrics || {}, hs = Object.values(s.handoffs || {}), used = hs.filter((h) => h.usedAt);
  const tokensSavedEst = used.reduce((a, h) => a + Math.max(0, (h.ctx || 0) - (h.note || 0)), 0);
  const ar = Object.values(s.archived || {}).filter((v) => v && typeof v === "object");
  const avoidedTokens = ar.reduce((a, v) => a + (v.ctx || 0), 0), archivedCount = ar.filter((v) => v.how !== "deleted").length, deletedCount = ar.filter((v) => v.how === "deleted").length;
  return { avoidedTokens, archivedCount, deletedCount, worktreesRemoved: m.worktreesRemoved || 0, bytesFreed: m.bytesFreed || 0, freed: fmtBytes(m.bytesFreed || 0), handoffsWritten: hs.length, handoffsUsed: used.length, tokensSavedEst, ticked: (m.done || 0) + (m.dismissed || 0), runs: m.runs || 0 };
}
/** Count removed worktrees and freed space (the page and the command both call this), and refresh the numbers shown on the page. */
function recordRemoved(home, count, bytes) {
  const s = loadState(home);
  s.metrics.worktreesRemoved = (s.metrics.worktreesRemoved || 0) + count; s.metrics.bytesFreed = (s.metrics.bytesFreed || 0) + Math.max(0, bytes || 0);
  addSample(s, Date.now());
  sd.writeAtomic(path.join(home, "state.json"), JSON.stringify(s));
  return impactOf(s);
}

// ---- analytics: only measured numbers. Totals are READ from the counters (never re-added), the history is just a log of those totals over time ----
const HISTORY_DAYS = 90; // the graph keeps the last 90 days; the running totals are never trimmed (they live in state.metrics / state.handoffs)
const dayKey = (t) => { const d = new Date(t); return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate(); };
/** One point per local day (the last one of that day), nothing older than HISTORY_DAYS. Also folds older files that stored many points a day. */
function compactHistory(list, now = Date.now()) {
  const by = new Map();
  for (const p of (Array.isArray(list) ? list : []).filter((x) => x && Number.isFinite(x.at)).sort((x, y) => x.at - y.at)) by.set(dayKey(p.at), p);
  const cutoff = now - HISTORY_DAYS * 86400000;
  const out = [...by.values()].filter((p) => p.at >= cutoff);
  return out.length || !by.size ? out : [[...by.values()].pop()]; // never end up empty just because everything is old
}
/** One point of the history = the three running totals at that moment; the day's earlier point is replaced. */
function addSample(s, now) {
  const im = impactOf(s), m = s.metrics || {};
  const pt = { at: now, tokensSaved: im.tokensSavedEst, bytesFreed: im.bytesFreed, askTokens: m.askTokens || 0, avoidedTokens: im.avoidedTokens };
  s.history = compactHistory((Array.isArray(s.history) ? s.history : []).concat([pt]), now);
  return pt;
}
/** Union of two histories (a page action and a run can both write); one point per day, the later wins. */
function mergeHistory(a, b) { return compactHistory([].concat(a || [], b || [])); }
/** What the Analytics section shows. Every number says where it comes from. */
function analyticsOf(s, d) {
  const im = impactOf(s), m = s.metrics || {};
  const live = { at: Date.now(), tokensSaved: im.tokensSavedEst, bytesFreed: im.bytesFreed, askTokens: m.askTokens || 0, avoidedTokens: im.avoidedTokens };
  const series = compactHistory((Array.isArray(s.history) ? s.history : []).concat([live])); // today's point is always today's real total
  return {
    tokensSaved: im.tokensSavedEst, handoffsUsed: im.handoffsUsed, handoffsWritten: im.handoffsWritten,
    bytesFreed: im.bytesFreed, freed: im.freed, worktreesRemoved: im.worktreesRemoved,
    freeableBytes: (d && d.wtSafeBytes) || 0, freeable: fmtBytes((d && d.wtSafeBytes) || 0),
    avoidedTokens: im.avoidedTokens, archivedCount: im.archivedCount, deletedCount: im.deletedCount, askTokens: m.askTokens || 0, askCalls: m.askCalls || 0, askReal: m.askRealCalls || 0, // askReal = calls where Claude reported the real usage (the rest are estimates)
    since: s.history && s.history[0] ? compactHistory(s.history)[0].at : null, historyDays: HISTORY_DAYS,
    series: series.map((p) => ({ at: p.at, tokensSaved: p.tokensSaved, bytesFreed: p.bytesFreed, askTokens: p.askTokens, avoidedTokens: p.avoidedTokens || 0 })),
    notes: { tokens: "Estimate: for each note a new chat was started from, the old chat's context minus the note's size. Nothing is counted until a new chat really starts from a note.", space: "Measured: size of each worktree folder right before it was deleted.", avoided: "Estimate: the size of each chat you archived or marked as deleted, i.e. what resuming it would have re-read. It only saved tokens if you would otherwise have resumed that chat. A chat already counted under Tokens saved (you started a new chat from its note) is not counted again.", ask: "Real usage when Claude reports it, otherwise an estimate (characters divided by 4)." },
  };
}

const NOTIFY_MODES = ["always", "needs", "off"];
/** What the user chose (config.json): times of day, what a notification is for, weekdays only. Defaults: one at 09:00, always, every day. */
function readSettings(home) {
  const cfg = readJson(path.join(home, "config.json"), {}) || {};
  const ok = (t) => { const m = String(t).match(/^(\d{1,2}):(\d{2})$/); return m && +m[1] < 24 && +m[2] < 60 ? `${p2(+m[1])}:${m[2]}` : null; };
  let times = (Array.isArray(cfg.times) ? cfg.times : cfg.time ? [cfg.time] : []).map(ok).filter(Boolean);
  times = [...new Set(times)].sort().slice(0, MAX_TIMES);
  if (!times.length) times = ["09:00"];
  return { times, notify: NOTIFY_MODES.includes(cfg.notify) ? cfg.notify : "always", weekdays: cfg.weekdays === true };
}
const slotsOf = (s) => s.times.map((t) => t.split(":").map(Number));

/** Validate and save a change: { times: "09:00,19:00" | [..], notify, weekdays }. Only the given keys change; other config (folder, model) is kept. */
function saveSettings(home, patch) {
  const cur = readSettings(home), next = { ...cur };
  if (patch.times !== undefined) {
    const raw = Array.isArray(patch.times) ? patch.times : String(patch.times).split(/[,\s;]+/).filter(Boolean);
    if (!raw.length || raw.length > MAX_TIMES) return { ok: false, error: `give 1 to ${MAX_TIMES} times like 09:00,19:00` };
    const t = [];
    for (const r of raw) { const m = String(r).match(/^(\d{1,2}):(\d{2})$/); if (!m || +m[1] > 23 || +m[2] > 59) return { ok: false, error: `"${String(r).slice(0, 12)}" is not a 24-hour time like 09:00 or 19:30` }; t.push(`${p2(+m[1])}:${m[2]}`); }
    next.times = [...new Set(t)].sort();
  }
  if (patch.notify !== undefined) { if (!NOTIFY_MODES.includes(patch.notify)) return { ok: false, error: "notify must be always, needs or off" }; next.notify = patch.notify; }
  if (patch.weekdays !== undefined) next.weekdays = patch.weekdays === true || patch.weekdays === "on" || patch.weekdays === "true";
  fs.mkdirSync(home, { recursive: true });
  const cfg = readJson(path.join(home, "config.json"), {}) || {};
  delete cfg.time; // replaced by times
  sd.writeAtomic(path.join(home, "config.json"), JSON.stringify(Object.assign(cfg, { times: next.times, notify: next.notify, weekdays: next.weekdays, changedAt: Date.now() })));
  return { ok: true, settings: next };
}

/** The user's slots for isDue/latestSlot. */
function slotOf(home) { const s = readSettings(home); return [slotsOf(s), s.weekdays]; }

/** Plain-language summary of the rules, used by the page, `settings` and the handbook. */
function describeSettings(s) {
  return `${s.times.length === 1 ? "once a day" : s.times.length + " times a day"} at ${s.times.join(" and ")}${s.weekdays ? ", Monday to Friday only" : ", every day"} · ${s.notify === "always" ? "a notification every time (also when nothing needs you)" : s.notify === "needs" ? "a notification only when something needs you" : "no notifications (the digest is still written)"}`;
}

function handoffNote(x, home) {
  const goal = x.first && x.first.length > 12 ? x.first : x.title;
  const lines = [
    `# Handoff: ${x.title}`,
    `Written ${new Date().toISOString().slice(0, 10)} from a session last active ${x.ageDays} days ago. That session held about ${kfmt(x.ctxTokens)} tokens of context; this note is a few hundred.`,
    "", "## Goal", goal,
    // handoff notes get shared and pasted: show the home folder as ~ so a user name does not travel with them
    "", "## Where", `folder: ${tilde(x.cwd) || "?"} · branch: ${sd.redact(x.branch || "?")}`,
    "", "## Last status", x.recap || x.lastText || "(none recorded)",
    "", "## Still open", ...(x.items.length ? x.items.map((i) => `- [ ] ${i.icon} ${i.text}`) : ["- nothing found"]),
    ...(x.prs.length ? ["", "## PRs", ...x.prs.map((p) => `- ${p.k}: ${p.state || "state not checked"}${p.mergedAt ? " " + p.mergedAt.slice(0, 10) : ""}`)] : []),
  ];
  const file = path.join(home, "handoffs", x.id.slice(0, 8) + ".md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = lines.concat(["", "## To continue",
    `Start a new session in \`${tilde(x.cwd) || "the project folder"}\` and say: "Read ${file}, check the current state of the items above first (this note may be out of date), then continue with the open ones."`]).join("\n");
  sd.writeAtomic(file, body + "\n");
  return { file, tokens: Math.round(body.length / 4) };
}

// ---- notifications: a result is only "sent" when the system confirms it; otherwise it is retried at every later trigger ----
// Windows toast (stays in the Action Center even if Focus Assist hides the pop-up; we read the Action Center back to confirm),
// falling back to a balloon tip. macOS: Notification Center. Every attempt is written to notify-log.json.
const winToastScript = [
  "$ErrorActionPreference = 'Stop'",
  "[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]",
  "[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]",
  // own app identity (current user only, no admin): the notification says "Session Digest", and Windows lets the user mute or allow it by that name
  "$app = 'Amber.SessionDigest'; $k = 'HKCU:\\Software\\Classes\\AppUserModelId\\' + $app",
  "if (-not (Test-Path $k)) { New-Item -Path $k -Force | Out-Null }",
  "if ((Get-ItemProperty -Path $k -Name DisplayName -ErrorAction SilentlyContinue).DisplayName -ne 'Session Digest') { New-ItemProperty -Path $k -Name DisplayName -Value 'Session Digest' -PropertyType String -Force | Out-Null }",
  // one-click open: a sessiondigest:// link (registered for this user only, no admin) starts the page; clicking the toast or its button follows it
  "$open = ''; $head = \"<toast scenario='reminder'>\"; $btn = ''; $hint = ''",
  "if ($env:SD_OPEN_CMD) {",
  "  $p = 'HKCU:\\Software\\Classes\\sessiondigest'",
  "  New-Item -Path ($p + '\\shell\\open\\command') -Force | Out-Null",
  "  Set-ItemProperty -Path $p -Name '(default)' -Value 'URL:Session Digest'",
  "  New-ItemProperty -Path $p -Name 'URL Protocol' -Value '' -Force | Out-Null",
  "  Set-ItemProperty -Path ($p + '\\shell\\open\\command') -Name '(default)' -Value $env:SD_OPEN_CMD",
  "  $head = \"<toast scenario='reminder' activationType='protocol' launch='sessiondigest://open'>\"",
  "  $btn = \"<action content='Open digest' activationType='protocol' arguments='sessiondigest://open'/>\"",
  "  $hint = '<text>Click to open your digest</text>'",
  "}",
  "$t = [Security.SecurityElement]::Escape($env:SD_TITLE); $m = [Security.SecurityElement]::Escape($env:SD_MSG)",
  "$x = New-Object Windows.Data.Xml.Dom.XmlDocument",
  "$x.LoadXml($head + \"<visual><binding template='ToastGeneric'><text>$t</text><text>$m</text>$hint</binding></visual><actions>$btn<action content='Dismiss' arguments='dismiss' activationType='system'/></actions></toast>\")",
  "$n = New-Object Windows.UI.Notifications.ToastNotification $x",
  "$n.Tag = $env:SD_TAG; $n.Group = 'session-digest'",
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show($n)",
  "Start-Sleep -Milliseconds 900",
  "$h = [Windows.UI.Notifications.ToastNotificationManager]::History.GetHistory($app)",
  "if (@($h | Where-Object { $_.Tag -eq $env:SD_TAG }).Count -gt 0) { exit 0 } else { exit 3 }",
].join("\n");
const winBalloonScript = "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon = [System.Drawing.SystemIcons]::Information; $n.Visible = $true; $n.ShowBalloonTip(10000, $env:SD_TITLE, $env:SD_MSG, 'Info'); Start-Sleep -Seconds 11; $n.Dispose()";
const psEncoded = (s) => Buffer.from(s, "utf16le").toString("base64"); // no quoting problems, whatever the text

/** Hidden launcher for the page (same trick as the scheduled task): no console window flashes when a notification is clicked. */
function openUiVbs(node, script) {
  const q = (s) => String(s).replace(/"/g, '""');
  return `Set fso = CreateObject("Scripting.FileSystemObject")\r\nnodeExe = "${q(node)}"\r\nIf Not fso.FileExists(nodeExe) Then nodeExe = "node"\r\nCreateObject("WScript.Shell").Run """" & nodeExe & """ ""${q(script)}"" ui", 0, False\r\n`;
}
/** Writes open-ui.vbs next to the digest data and returns the command the sessiondigest:// link should run ('' if it cannot be prepared). */
function prepareOpenHandler() {
  try {
    const installed = path.join(sd.SD_HOME, "bin", "digest.cjs");
    const script = fs.existsSync(installed) ? installed : __filename;
    const vbs = path.join(sd.SD_HOME, "open-ui.vbs");
    fs.mkdirSync(sd.SD_HOME, { recursive: true });
    fs.writeFileSync(vbs, "﻿" + openUiVbs(process.execPath, script), "utf16le"); // UTF-16 with BOM so non-ASCII user folders survive
    return `wscript.exe //B //Nologo "${vbs}"`;
  } catch { return ""; }
}

/** Sends one notification and says how it went: { ok, channel }. Never throws. */
function notify(title, msg) {
  const clean = String(msg).slice(0, 240).replace(/[\r\n]+/g, " ");
  const tag = "sd" + Date.now();
  try {
    if (process.platform === "darwin") {
      // a plain osascript notification cannot be clicked to open anything; terminal-notifier (if installed) can run the page command
      const tn = spawnSync("which", ["terminal-notifier"], { encoding: "utf8" });
      if (tn.status === 0 && tn.stdout.trim()) {
        const installed = path.join(sd.SD_HOME, "bin", "digest.cjs");
        const r2 = spawnSync(tn.stdout.trim(), ["-title", String(title), "-message", clean, "-execute", `"${process.execPath}" "${fs.existsSync(installed) ? installed : __filename}" ui`], { timeout: 8000 });
        if (r2.status === 0) return { ok: true, channel: "macOS Notification Center (click opens the page)" };
      }
      // No terminal-notifier: a notification posted by osascript belongs to Script Editor and a click on it cannot open our page (clicking "Show" only opens Script Editor).
      // So show a small dialog with an "Open page" button instead: it needs nothing installed, and the button runs the page command here.
      const esc = (t) => String(t).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const r = spawnSync("osascript", ["-e", `display dialog "${esc(clean)}" with title "${esc(title)}" buttons {"Later", "Open page"} default button "Open page" cancel button "Later" with icon note giving up after 120`], { timeout: 130000, encoding: "utf8" });
      if (r.status === 0 && /button returned:Open page/.test(String(r.stdout))) {
        const installed = path.join(sd.SD_HOME, "bin", "digest.cjs");
        spawnSync(process.execPath, [fs.existsSync(installed) ? installed : __filename, "ui", "--detach"], { timeout: 20000, stdio: "ignore" });
      }
      // "Later" (the cancel button) makes osascript exit 1 with "User canceled": that is a shown notification, not a failure
      const shown = r.status === 0 || /User canceled|-128/.test(String(r.stderr || ""));
      return { ok: shown, channel: "macOS dialog (the Open page button opens the page)" };
    }
    if (process.platform === "win32") {
      const env = { ...process.env, SD_TITLE: String(title), SD_MSG: clean, SD_TAG: tag, SD_OPEN_CMD: prepareOpenHandler() }; // text via env vars: no quoting, paths survive
      const run = (script, timeout) => spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", psEncoded(script)], { timeout, windowsHide: true, env });
      const t = run(winToastScript, 20000);
      if (t.status === 0) return { ok: true, channel: "Windows notification (Action Center)" };
      const b = run(winBalloonScript, 25000);
      return { ok: b.status === 0, channel: "Windows balloon (toast unavailable)" };
    }
    const r = spawnSync("notify-send", [String(title), clean], { timeout: 8000 });
    return { ok: r.status === 0, channel: "notify-send" };
  } catch { return { ok: false, channel: "none available" }; }
}

/** Notify, write the receipt, and remember a failed one so the next trigger retries it (for up to 24 h). */
function deliver(home, state, title, msg, now, notifier) {
  const r = (notifier || notify)(title, msg);
  const logFile = path.join(home, "notify-log.json");
  const log = readJson(logFile, []) || [];
  log.push({ at: new Date(now).toISOString(), ok: r.ok, channel: r.channel, message: msg });
  try { sd.writeAtomic(logFile, JSON.stringify(log.slice(-30))); } catch { /* receipt is best effort */ }
  if (r.ok) delete state.notifyPending;
  else state.notifyPending = { title, msg, since: (state.notifyPending && state.notifyPending.since) || now };
  return r;
}

const normKey = (i) => i.text.toLowerCase();
const p2 = (n) => String(n).padStart(2, "0");
const localStamp = (t) => { const d = new Date(t); return { day: `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`, hm: `${p2(d.getHours())}${p2(d.getMinutes())}`, clock: `${p2(d.getHours())}:${p2(d.getMinutes())}` }; };
const DATED = /^Session digest \d{4}-\d{2}-\d{2} .*\.md$/; // the only file names the tool ever creates, or deletes, in your folder

/** Where the digest goes: --out > env > config.json (written by the installer) > ~/Documents/Session Digest.
 *  A custom state folder (tests, scratch runs) keeps everything together instead, so it can never touch your Documents. */
function resolveOutDir(home, opt = {}) {
  const cfg = readJson(path.join(home, "config.json"), {}) || {};
  const given = opt.outDir || process.env.SESSION_DIGEST_OUT || cfg.outDir;
  if (given) return path.resolve(given);
  if (home === sd.SD_HOME && !process.env.SESSION_DIGEST_HOME) return path.join(os.homedir(), "Documents", "Session Digest");
  return home;
}
function newestDated(outDir) {
  try { return fs.readdirSync(outDir).filter((f) => DATED.test(f)).map((f) => ({ f, t: fs.statSync(path.join(outDir, f)).mtimeMs })).sort((a, b) => b.t - a.t)[0]?.f || null; } catch { return null; }
}
const wtId = (p) => crypto.createHash("sha1").update(String(p)).digest("hex").slice(0, 8);
const fmtBytes = (b) => (b <= 0 ? "0 KB" : b >= 1073741824 ? (b / 1073741824).toFixed(1) + " GB" : b >= 1048576 ? Math.round(b / 1048576) + " MB" : Math.max(1, Math.round(b / 1024)) + " KB");
const tilde = (p) => (p ? String(p).replace(os.homedir(), "~") : p);

/** The installed copy under ~/.claude/session-digest/bin goes stale after the source is updated: say so in the digest. */
function staleCopyWarning() {
  try {
    const src = JSON.parse(fs.readFileSync(path.join(__dirname, "source.json"), "utf8")).dir;
    for (const f of ["scan.cjs", "digest.cjs", "ui.cjs", "review.cjs"]) if (fs.readFileSync(path.join(src, f), "utf8") !== fs.readFileSync(path.join(__dirname, f), "utf8"))
      return "A newer version of Session Digest is available. To update, copy and run this in any terminal: node \"" + path.join(src, "install.cjs") + "\" --apply";
  } catch { /* not an installed copy, or the source is gone */ }
  return "";
}

function run(opt) {
  const home = opt.home || sd.SD_HOME;
  fs.mkdirSync(home, { recursive: true });
  let outDir = resolveOutDir(home, opt), stateWarn = "";
  // a background job can be refused write access to the chosen folder (macOS protects Documents/Desktop/Downloads from background jobs;
  // a folder can also be gone, e.g. an unplugged drive): never lose the digest, save it next to the state instead and say so
  try { fs.mkdirSync(outDir, { recursive: true }); fs.accessSync(outDir, fs.constants.W_OK); }
  catch (e) { stateWarn = `Could not write to ${tilde(outDir)} (${(e && e.code) || "no permission"}), so this digest was saved in ${tilde(home)} instead. On a Mac: pick a folder outside Documents/Desktop/Downloads with \`node install.cjs --apply --folder ~/Session\\ Digest\`.`; outDir = home; }
  const stateFile = path.join(home, "state.json");
  let loaded = readJson(stateFile, null);
  if (loaded === null && fs.existsSync(stateFile) || (loaded !== null && (typeof loaded !== "object" || Array.isArray(loaded)))) {
    const bak = stateFile + ".corrupt-" + Date.now();
    try { fs.copyFileSync(stateFile, bak); } catch { /* best effort */ }
    stateWarn = (stateWarn ? stateWarn + " " : "") + `state.json was unreadable (copy kept as ${path.basename(bak)}); your earlier ticks were lost, so ticked items may reappear once.`;
    loaded = {};
  }
  if (loaded === null) loaded = {};
  const state = Object.assign({ lastRunAt: 0, firstSeen: {}, done: {}, dismissed: {}, flagged: {}, snoozed: {}, metrics: { runs: 0, shown: 0, done: 0, dismissed: 0, flagged: 0, snoozed: 0 } }, loaded);
  for (const k of ["firstSeen", "done", "dismissed", "flagged"]) if (!state[k] || typeof state[k] !== "object") state[k] = {};
  if (!state.metrics || typeof state.metrics !== "object") state.metrics = { runs: 0, shown: 0, done: 0, dismissed: 0, flagged: 0 };
  const now = Date.now();
  const owed = () => !!opt.notify && notifyDue(state, now, readSettings(home), (readJson(path.join(home, "config.json"), {}) || {}).changedAt);
  // a notification that could not be shown earlier is retried at every trigger (every 5 min) for up to 24 h, due or not
  // (at most 4 attempts: a notification the system reports as failed but did show must not repeat all day)
  if (opt.notify && state.notifyPending) {
    if (now - state.notifyPending.since > 24 * 3600000 || (state.notifyPending.tries || 0) >= 4) { delete state.notifyPending; try { sd.writeAtomic(stateFile, JSON.stringify(state)); } catch { /* dropped again next time */ } }
    else {
      const tries = (state.notifyPending.tries || 0) + 1;
      const r = deliver(home, state, state.notifyPending.title, state.notifyPending.msg, now, opt.notifier);
      if (state.notifyPending) state.notifyPending.tries = tries;
      try { sd.writeAtomic(stateFile, JSON.stringify(state)); } catch { /* retried next time */ }
      if (r.ok && opt.ifDue && !isDue(state, now, ...slotOf(home)) && !owed()) return { skipped: true, retried: true };
    }
  }
  if (opt.ifDue && !isDue(state, now, ...slotOf(home)) && !owed()) return { skipped: true };
  // remember the attempt even if the run later fails, so `status` can tell "never ran" from "ran and broke"
  try { sd.writeAtomic(path.join(home, "last-attempt.json"), JSON.stringify({ at: now })); } catch { /* ignore */ }

  // ---- read your ticks from the previous checklist ----
  const digestFile = path.join(outDir, "LATEST.md");
  const nd = newestDated(outDir);
  // ticks may be made in LATEST.md or in today's dated copy; the old DIGEST.md name is read once for people upgrading
  const tickFiles = [digestFile, nd && path.join(outDir, nd), path.join(home, "DIGEST.md"), path.join(outDir, "DIGEST.md")].filter((f) => f && fs.existsSync(f));
  for (const tf of tickFiles) for (const line of fs.readFileSync(tf, "utf8").split("\n")) {
    const m = line.match(/^- \[([xX!-])\] .*<!--(id|done):([0-9a-f]{8})-->/);
    if (!m) continue;
    const [, mark, kind, id] = m;
    if (kind === "done") { if (mark === "!" && !state.flagged[id]) { state.flagged[id] = now; state.metrics.flagged++; } continue; }
    if (mark === "-" && !state.dismissed[id]) { state.dismissed[id] = now; state.metrics.dismissed++; }
    else if ((mark === "x" || mark === "X") && !state.done[id]) { state.done[id] = now; state.metrics.done++; }
  }

  const scanned = sd.scan({ days: opt.days ?? 30, root: opt.root, git: opt.git, net: opt.net, cleanupDays: opt.cleanupDays });
  const { cleanupD, health } = scanned;
  state.archived = state.archived && typeof state.archived === "object" ? state.archived : {};
  const out = scanned.out.filter((x) => !state.archived[x.id.slice(0, 8)]); // a chat archived from the page is gone from every list
  const hidden = new Set([...Object.keys(state.done), ...Object.keys(state.dismissed), ...Object.entries(state.snoozed || {}).filter(([, until]) => until > now).map(([k]) => k)]); // a snoozed item comes back by itself once its time has passed

  // ---- items per session; same leftover in several sessions is shown once ----
  const holder = new Map(); // normalized item -> session entry that shows it
  const open = [], cleared = [];
  for (const x of out) {
    let items = x.items.map((i) => ({ ...i, id: itemId(x.id, i, x.lastTs) }));
    if (state.flagged[sha(x.id)]) items.unshift({ kind: "flagged", icon: "🚩", text: "You flagged this as not finished", id: itemId(x.id, { kind: "flagged", text: "flagged" }) });
    const hadItems = items.length > 0;
    items = items.filter((i) => !hidden.has(i.id));
    const entry = { ...x, items: [], also: [] };
    let dedupedAway = false;
    for (const i of items) {
      if (DEDUPE_KINDS.has(i.kind)) {
        const key = normKey(i);
        if (holder.has(key) && holder.get(key) !== entry) { holder.get(key).also.push(x.title); dedupedAway = true; continue; }
        holder.set(key, entry);
      }
      entry.items.push(i);
      if (!state.firstSeen[i.id]) { state.firstSeen[i.id] = now; state.metrics.shown++; }
    }
    entry.items = entry.items.slice(0, 4); // cap the noise per session
    if ((x.state === "open" || state.flagged[sha(x.id)]) && entry.items.length) open.push(entry);
    else if (x.state === "open" && hadItems && !dedupedAway) cleared.push(x); // only sessions the user ticked clear; shown elsewhere is not "cleared"
  }
  // firm = a structural signal (question asked, no reply, unfinished step, unsaved work, PR needing action); guessed = word match only
  const FIRM = new Set(["ask", "unanswered", "interrupted", "step", "git", "flagged", "pr-hot", "pr-merged"]);
  const isFirm = (e) => e.items.some((i) => FIRM.has(i.kind));
  // 3. probably continued: a newer FINISHED session on the same folder + branch
  const GENERIC_BRANCH = /^(?:HEAD|main|master|develop|staging|production|main-skill-backup)$/;
  const contBy = new Map();
  for (const e of open) {
    if (!e.branch || !e.cwd || GENERIC_BRANCH.test(e.branch)) continue; // on a shared branch (HEAD, main...) unrelated chats match, so nothing is hidden as 'continued'
    const newer = out.find((y) => y.id !== e.id && y.state === "done" && y.cwd === e.cwd && y.branch === e.branch && Date.parse(y.lastTs) > Date.parse(e.lastTs));
    if (newer && !isFirm(e)) contBy.set(e.id, newer);
  }
  const firm = open.filter((e) => isFirm(e));
  const maybe = open.filter((e) => !isFirm(e) && !contBy.has(e.id));
  const continued = open.filter((e) => contBy.has(e.id));
  const done = out.filter((x) => x.state === "done" && !state.flagged[sha(x.id)] && !state.dismissed[sha(x.id)]);
  const unclear = out.filter((x) => x.state === "unclear");

  // ---- worktrees of inactive sessions (requested feature) ----
  const wts = opt.worktrees === false ? [] : sd.worktreeReport(scanned.out, { inactiveDays: opt.inactiveDays ?? 7, includeUnknown: true }); // (all chats, also archived ones: their folders are still removable) worktrees no chat used are listed for information; only ones a chat used can be removed from the page
  // unsaved work in folders of sessions that are NOT open: the git warning must not vanish with the session's state
  const openIds = new Set(open.map((x) => x.id));
  const unsaved = out.filter((x) => !openIds.has(x.id)).flatMap((x) => x.items.filter((i) => i.kind === "git").map((i) => ({ x, i: { ...i, id: itemId(x.id, i, x.lastTs) } }))).filter(({ i }) => !hidden.has(i.id));

  // ---- handoff notes: open sessions that are stale, huge, or about to be deleted by Claude Code ----
  const notes = new Map();
  for (const x of open) if (x.stale === "stale" || x.vanishing || x.ctxTokens >= 400000) notes.set(x.id, handoffNote(x, outDir));
  // ---- impact counters: a note is "used" when a NEW chat's first message points at it (then the old chat's context was not re-read) ----
  state.handoffs = state.handoffs && typeof state.handoffs === "object" ? state.handoffs : {};
  for (const [sid, n] of notes) { const k = sid.slice(0, 8); if (!state.handoffs[k]) state.handoffs[k] = { ctx: (out.find((y) => y.id === sid) || {}).ctxTokens || 0, note: n.tokens, at: now }; }
  for (const y of out) {
    const m = String(y.first || "").match(/handoffs[\\/]([A-Za-z0-9-]{8})\.md/);
    if (m && state.handoffs[m[1]] && !state.handoffs[m[1]].usedAt && y.id.slice(0, 8) !== m[1]) state.handoffs[m[1]].usedAt = now;
  }

  // ---- plain-language presentation: every item = a short reason chip + one quote; the chat name always comes first ----
  const ago = (d, exact) => ((d = exact !== undefined ? exact : d), d < 1 / 24 ? "just now" : d < 1 ? `${Math.max(1, Math.round(d * 24))} h ago` : d < 2 ? "yesterday" : `${Math.floor(d)} days ago`);
  const LABEL = { ask: ["Waiting on you", "urgent"], unanswered: ["No reply yet", "urgent"], interrupted: ["Stopped mid-work", "work"], step: ["Unfinished step", "work"], owed: ["Left to do", "work"], "pr-hot": ["PR needs action", "urgent"], "pr-open": ["PR open", "info"], "pr-merged": ["PR merged, follow-up due", "urgent"], "pr-note": ["PR mentioned", "info"], git: ["Unsaved work", "work"], flagged: ["You flagged this", "urgent"] };
  const present = (i) => {
    const [label, tone] = LABEL[i.kind] || ["Open", "work"];
    let q = String(i.text).replace(/^(Waiting on you|Last reply ends with a question|Unfinished step): /, "").replace(/\*\*|`/g, "").replace(/^\s*[-*•]\s*/, "").trim();
    if (i.kind === "unanswered") q = "Your last message never got a finished reply.";
    if (i.kind === "interrupted") q = "The chat stopped before it finished.";
    return { id: i.id, label, tone, quote: q };
  };
  const urgency = (e) => (e.items.some((i) => (LABEL[i.kind] || [])[1] === "urgent") ? 0 : 1);
  const firmSorted = [...firm].sort((a, b) => urgency(a) - urgency(b) || a.ageDays - b.ageDays);
  const resume = out.filter((x) => x.stale === "stale" || x.vanishing || x.stale === "costly");
  const L = [];
  const ls = localStamp(now);
  L.push(`# Session digest — ${ls.day} ${ls.clock}`);
  const banners = [];
  if (!health.ok || (health.files > 0 && out.length === 0)) {
    L.push(`> ⚠️ **I could read only ${health.parsed} of ${health.files} transcript files.** Claude's transcript format may have changed, so this digest may be incomplete. Do not trust "nothing open" until this is checked.\n`);
    banners.push(`I could read only ${health.parsed} of ${health.files} transcript files. Claude's transcript format may have changed, so this digest may be incomplete.`);
  }
  const canRm = (w) => !!w.safe && !!w.known;
  const wtSafe = wts.filter(canRm).length;
  const summary = [`${out.length} chats checked`, maybe.length && `${maybe.length} maybe`, `${done.length} look finished`, resume.length && `${resume.length} old or large`, wtSafe && `${wtSafe} unused worktree${wtSafe === 1 ? "" : "s"} safe to remove`].filter(Boolean).join(" · ");
  L.push(`**${firm.length} ${firm.length === 1 ? "chat needs" : "chats need"} you.** ${summary}.`);
  L.push("Tick `[x]` when done, `[-]` if it is not yours (it disappears at the next run). Prefer clicking? Run `node digest.cjs ui`. If a chat under \"Looks finished\" is not finished, tick `[!]`.\n");
  const appLinks = firmSorted.length ? appChatLinks() : new Map();
  const needs = [];
  if (firmSorted.length) {
    L.push(`## Needs you (${firm.length})`);
    for (const x of firmSorted) {
      L.push(`\n### ${x.title} · ${ago(x.ageDays, x.ageExact)}`);
      const its = [];
      for (const i of x.items) { const p = present(i); L.push(`- [ ] **${p.label}** — ${p.quote} <!--id:${i.id}-->`); its.push(p); }
      if (x.also.length) L.push(`  _Also raised in: ${[...new Set(x.also)].slice(0, 3).join("; ")}_`);
      const n = notes.get(x.id);
      const entry = { sid: x.id.slice(0, 8), title: x.title, ago: ago(x.ageDays, x.ageExact), appUrl: appLinks.get(x.id.slice(0, 8)) || "", branch: x.branch || "", cwd: x.cwd || "", also: [...new Set(x.also)].slice(0, 3), ctx: kfmt(x.ctxTokens), ctxTokens: x.ctxTokens || 0, items: its };
      if (n) { L.push(`- Old or large chat. Start a new chat from this note (about ${n.tokens} tokens): \`${n.file}\``); entry.note = { file: n.file, tokens: n.tokens }; entry.restartPrompt = `Read ${n.file}, check the current state of the open items first (the note may be out of date), then continue with the open ones.`; entry.openUrl = appLink(entry.restartPrompt, x.cwd); }
      else { entry.resume = `cd "${x.cwd}" && claude --resume ${x.id}`; L.push(`- Continue it: \`${entry.resume}\` (re-reads about ${entry.ctx} tokens)`); }
      needs.push(entry);
    }
  }
  const maybeList = [];
  if (maybe.length) {
    L.push("\n## Maybe open (guessed from wording only; tick to hide)");
    for (const x of maybe) { L.push(`- [ ] **${x.title}** · ${ago(x.ageDays, x.ageExact)} — ${x.items[0].text}${x.also.length ? ` _(also raised in: ${[...new Set(x.also)].slice(0, 2).join("; ")})_` : ""} <!--id:${x.items[0].id}-->`); maybeList.push({ id: x.items[0].id, sid: x.id.slice(0, 8), title: x.title, ago: ago(x.ageDays, x.ageExact), quote: x.items[0].text, ctxTokens: x.ctxTokens || 0 }); }
  }
  const contList = continued.map((x) => ({ sid: x.id.slice(0, 8), title: x.title, into: contBy.get(x.id).title, ctxTokens: x.ctxTokens || 0 }));
  if (continued.length) {
    L.push("\n## Carried on in a newer chat (probably nothing to do)");
    for (const c of contList) L.push(`- ${c.title} → ${c.into}`);
  }
  const oldList = [];
  if (resume.length) {
    L.push(`\n## Old or large chats (Claude Code deletes transcripts after ${cleanupD} days)`);
    for (const x of resume.slice(0, 15)) {
      const n = notes.get(x.id);
      const adv = x.state === "done" ? "Finished. Safe to archive." : n ? `Start a new chat from the short note (about ${n.tokens} tokens).` : "Start a new chat instead of resuming (resuming re-reads about " + kfmt(x.ctxTokens) + " tokens).";
      const warn = x.vanishing ? " The transcript will be deleted soon." : "";
      L.push(`- **${x.title}** · ${ago(x.ageDays, x.ageExact)} — ${adv}${warn}`);
      oldList.push({ sid: x.id.slice(0, 8), title: x.title, ago: ago(x.ageDays, x.ageExact), advice: adv + warn, ctxTokens: x.ctxTokens || 0 });
    }
  }
  const wtSorted = [...wts].sort((a, b) => (canRm(b) - canRm(a)) || (b.safe - a.safe) || ((b.bytes || 0) - (a.bytes || 0)));
  const wtList = wtSorted.map((w) => ({ id: wtId(w.path), name: path.basename(w.path), branch: w.branch || "?", idleDays: Math.floor(w.idleDays), idle: `${Math.floor(w.idleDays)} days`, bytes: w.bytes || 0, size: fmtBytes(w.bytes || 0) + (w.sizeApprox ? "+" : ""), safe: !!w.safe, known: !!w.known, removable: canRm(w), reasons: (w.reasons || []).join("; ") }));
  const wtPaths = wtSorted.map((w) => ({ id: wtId(w.path), path: w.path, main: w.main }));
  const wtSafeBytes = wtSorted.filter(canRm).reduce((a, w) => a + (w.bytes || 0), 0), wtAllBytes = wtSorted.reduce((a, w) => a + (w.bytes || 0), 0);
  if (wts.length) {
    L.push(`\n## Unused worktrees (quiet for ${opt.inactiveDays ?? 7}+ days) · ${fmtBytes(wtAllBytes)} on disk, ${fmtBytes(wtSafeBytes)} safe to free`);
    L.push("✅ = nothing uncommitted, every commit already on a remote, no local-only files. Remove them from the page (`node digest.cjs ui`) or with `node digest.cjs worktrees --remove --yes` (only the ✅ ones a chat used; branches are kept). ℹ️ = no Claude chat used it, so it is listed for information only.");
    for (const w of wtSorted) L.push(`- ${canRm(w) ? "✅" : w.safe ? "ℹ️" : "⚠️"} \`${path.basename(w.path)}\` (${w.branch || "?"}) · ${fmtBytes(w.bytes || 0)}${w.sizeApprox ? "+" : ""} · idle ${Math.floor(w.idleDays)} days${w.safe ? "" : " — save first: " + w.reasons.join("; ")}`);
  }
  const unsavedList = unsaved.slice(0, 10).map(({ x, i }) => ({ id: i.id, title: x.title, ago: ago(x.ageDays, x.ageExact), text: i.text }));
  if (unsaved.length) {
    L.push("\n## Unsaved work in finished or unclear chats");
    for (const u of unsavedList) L.push(`- **${u.title}** · ${u.ago} — ${u.text}`);
    if (unsaved.length > 10) L.push(`- +${unsaved.length - 10} more`);
  }
  const unclearList = unclear.slice(0, 15).map((x) => ({ sid: x.id.slice(0, 8), title: x.title, ago: ago(x.ageDays, x.ageExact), quote: sd.clip(x.recap || x.lastText || "", 110) || "no last message", ctxTokens: x.ctxTokens || 0 }));
  if (unclear.length) {
    L.push("\n## Could not tell (no clear ending; shown, not hidden)");
    for (const u of unclearList) L.push(`- **${u.title}** · ${u.ago} — ${u.quote}`);
    if (unclear.length > 15) L.push(`- +${unclear.length - 15} more`);
  }
  const doneList = done.slice(0, 20).map((x) => ({ id: sha(x.id), title: x.title, ago: ago(x.ageDays, x.ageExact), why: x.why || "no leftovers found" }));
  L.push("\n## Looks finished (wrong? tick [!])");
  for (const x of done.slice(0, 20)) L.push(`- [ ] **${x.title}** · ${ago(x.ageDays, x.ageExact)} — ${x.why || "no leftovers found"} <!--done:${sha(x.id)}-->`);
  if (cleared.length) L.push(`\n_${cleared.length} chat(s) fully cleared by your ticks._`);
  const footer = `Last run OK · read ${health.parsed} of ${health.files} transcript files · tokens used: 0.`;
  L.push(`\n---\n${footer}`);
  const stale = staleCopyWarning();
  if (stale) { L.splice(1, 0, `> ℹ️ ${stale}\n`); banners.push(stale.replace(/`/g, "")); }
  if (stateWarn) { L.splice(1, 0, `> ⚠️ ${stateWarn}\n`); banners.push(stateWarn); }
  // number every tickable line so it can be ticked by number (`node digest.cjs done 1 3`)
  const nums = new Map(); let nn = 0;
  for (let k = 0; k < L.length; k++) {
    const m = L[k].match(/^- \[ \] (.*<!--(?:id|done):([0-9a-f]{8})-->.*)$/);
    if (!m) continue;
    const key = m[2] + (L[k].includes("<!--done:") ? "d" : "i");
    if (!nums.has(key)) nums.set(key, ++nn);
    L[k] = `- [ ] **#${nums.get(key)}** ${m[1]}`;
  }
  for (const e of needs) for (const p of e.items) p.num = nums.get(p.id + "i");
  const packOf = (x, group, extra) => ({ sid: x.id.slice(0, 8), group, title: x.title, ago: ago(x.ageDays, x.ageExact), first: x.first || "", recap: x.recap || "", lastText: x.lastText || "", items: (x.items || []).map((i) => i.text), ...extra });
  const pack = [
    ...firm.map((x) => packOf(x, "needs")),
    ...maybe.map((x) => packOf(x, "maybe")),
    ...unclear.slice(0, 15).map((x) => packOf(x, "unclear")),
    ...continued.map((x) => packOf(x, "continued", { into: contBy.get(x.id).title })),
    ...resume.slice(0, 15).map((x) => packOf(x, "old")), // only for the per-chat button; the "ask about all" review never includes them
  ].filter((c, i, a) => a.findIndex((y) => y.sid === c.sid) === i);
  // chats archived here (newest first): kept in their own list so a mistake can be undone
  const archivedList = Object.entries(state.archived).filter(([, v]) => v && typeof v === "object").sort((a, b) => (b[1].at || 0) - (a[1].at || 0)).slice(0, 100).map(([sid, v]) => { const c = scanned.out.find((y) => y.id.slice(0, 8) === sid); return { sid, title: c ? c.title : "Chat " + sid, when: v.at ? localStamp(v.at).day : "", how: v.how === "deleted" ? "deleted" : "archived", appDone: v.app === "done" }; });
  const digestData = { archived: archivedList, impact: impactOf(state), wtPaths, wtBytes: wtAllBytes, wtSafeBytes, pack, when: `${ls.day} ${ls.clock}`, summary, banners, needs, maybe: maybeList, continued: contList, old: oldList, worktrees: wtList, worktreesSafe: wtSafe, unsaved: unsavedList, unclear: unclearList, done: doneList, footer };
  const text = L.join("\n") + "\n";
  // one dated copy per day: replace today's earlier copy (a retry after a network drop must not leave two)
  const datedName = `Session digest ${ls.day} ${ls.hm} - ${firm.length} need you.md`;
  try { for (const f of fs.readdirSync(outDir)) if (DATED.test(f) && f.startsWith("Session digest " + ls.day + " ")) fs.unlinkSync(path.join(outDir, f)); } catch { /* none yet */ }
  sd.writeAtomic(path.join(outDir, datedName), text);
  sd.writeAtomic(digestFile, text);
  sd.writeAtomic(path.join(home, "digest-data.json"), JSON.stringify(digestData));
  if (outDir !== home) { try { fs.unlinkSync(path.join(home, "DIGEST.md")); } catch { /* none */ } } // migrated: ticks were read above

  // housekeeping: nothing piles up. Handoff notes of sessions that no longer need one are rewritten each run while needed,
  // so any note untouched for 7 days is abandoned; same for corrupt-state backups. PR cache entries expire after 30 days.
  const keepDays = opt.keepDays ?? 7;
  const sweep = (dir, test) => { try { for (const f of fs.readdirSync(dir)) { const p = path.join(dir, f); if (test(f) && now - fs.statSync(p).mtimeMs > keepDays * 86400000) fs.unlinkSync(p); } } catch { /* nothing to sweep */ } };
  sweep(path.join(outDir, "handoffs"), (f) => /^[A-Za-z0-9-]{8}\.md$/.test(f)); // handoff notes are named by session id
  sweep(outDir, (f) => DATED.test(f));
  sweep(home, (f) => /^state\.json\.corrupt-|\.tmp$/.test(f));
  try {
    const pcf = path.join(home, "pr-cache.json"), pc = readJson(pcf, null);
    if (pc) { let n = 0; for (const k of Object.keys(pc)) if (now - (pc[k].ts || 0) > 30 * 86400000) { delete pc[k]; n++; } if (n) sd.writeAtomic(pcf, JSON.stringify(pc)); }
  } catch { /* cache is optional */ }

  const settings = readSettings(home), slotNow = latestSlot(now, slotsOf(settings), settings.weekdays);
  state.netRetries = state.netSlot === slotNow ? (state.netRetries || 0) + 1 : 0; // runs for the same slot after the first = network retries
  state.netSlot = slotNow;
  state.lastRunAt = now;
  state.metrics.runs++;
  state.lastHealth = health;
  state.needsNet = !!health.netFailed; // PR states were not checked because the network dropped: run again a couple of times, quietly
  // ticks made in the clickable page while this run was working are in state.json but not in memory: keep them
  const fresh = readJson(stateFile, null);
  if (fresh && typeof fresh === "object") {
    for (const k of ["done", "dismissed", "flagged"]) for (const [id, ts] of Object.entries(fresh[k] || {})) if (ts >= now && !state[k][id]) { state[k][id] = ts; state.metrics[k] = (state.metrics[k] || 0) + 1; }
    for (const [id, ts] of Object.entries(fresh.undone || {})) if (ts >= now) for (const k of ["done", "dismissed", "flagged"]) delete state[k][id];
    state.snoozed = state.snoozed || {};
    for (const [id, until] of Object.entries(fresh.snoozed || {})) if (until > (state.snoozed[id] || 0)) state.snoozed[id] = until; // snoozes made in the page during this run
    for (const [id, ts] of Object.entries(fresh.undone || {})) if (ts >= now) delete state.snoozed[id];
    state.metrics.snoozed = Math.max(state.metrics.snoozed || 0, (fresh.metrics || {}).snoozed || 0);
    for (const k of ["worktreesRemoved", "bytesFreed", "askTokens", "askCalls", "askRealCalls"]) state.metrics[k] = Math.max(state.metrics[k] || 0, (fresh.metrics || {})[k] || 0); // removals and Ask Claude calls made in the page during this run
    state.history = mergeHistory(state.history, fresh.history);
    state.archived = Object.assign({}, fresh.archived || {}, state.archived || {});
  }
  addSample(state, now);
  for (const m of [state.firstSeen, state.done, state.dismissed, state.flagged, state.snoozed || {}]) for (const id of Object.keys(m)) if (now - m[id] > 60 * 86400000) delete m[id];
  sd.writeAtomic(stateFile, JSON.stringify(state));

  const newItems = open.reduce((a, x) => a + x.items.filter((i) => now - (state.firstSeen[i.id] || 0) < 1000).length, 0);
  const newFirm = firm.reduce((a, x) => a + x.items.filter((i) => now - (state.firstSeen[i.id] || 0) < 1000).length, 0);
  // every scheduled digest ends with a notification (also "all clear", so silence never means "it did not run")
  // RULE: at most ONE notification per slot (per chosen time of day). A run for a slot that was already announced
  // (a network retry, a second trigger, a manual refresh by the scheduler) updates the digest quietly. Mode "needs" skips "all clear"; "off" never notifies.
  let notified = null;
  const alreadyToday = !!opt.ifDue && (state.notifiedSlot || 0) >= slotNow && slotNow > 0;
  const mode = opt.notifyMode || settings.notify;
  if (opt.notify && !alreadyToday && mode !== "off") {
    state.notifiedSlot = slotNow; // set first: even if delivery fails, the pending-retry path (max 4 tries) owns it, never a second fresh notification
    if (mode === "needs" && !firm.length) { sd.writeAtomic(stateFile, JSON.stringify(state)); }
    else {
    const where = path.basename(path.dirname(outDir)) + " > " + path.basename(outDir);
    const msg = firm.length
      ? `${firm.length} ${firm.length === 1 ? "chat needs" : "chats need"} you${newFirm ? ` (${newFirm} new)` : ""}. Open ${where} > LATEST.md`
      : `All clear: nothing is waiting on you. (${where})`;
    notified = deliver(home, state, "Session Digest ready", msg, Date.now(), opt.notifier);
    sd.writeAtomic(stateFile, JSON.stringify(state)); // remember a failed notification so the next trigger retries it
    }
  }
  return { notified, file: digestFile, dated: path.join(outDir, datedName), outDir, firm: firm.length, sessions: out.length, open: open.length, newItems, notes: notes.size, worktrees: wts, health };
}

/** Tick items by number straight in LATEST.md (no hand-editing), then refresh so they vanish immediately. */
function tick(home, outDir, cmd, numbers, opt = {}) {
  const file = path.join(outDir, "LATEST.md");
  if (!fs.existsSync(file)) return { ok: false, msg: "no digest yet: run `node digest.cjs run` first" };
  const mark = cmd === "done" ? "x" : cmd === "skip" ? "-" : "!";
  const want = new Set(numbers);
  const found = new Set();
  const lines = fs.readFileSync(file, "utf8").split("\n").map((l) => {
    const m = l.match(/^- \[ \] \*\*#(\d+)\*\* /);
    if (!m || !want.has(+m[1])) return l;
    const isDoneLine = l.includes("<!--done:");
    if ((cmd === "wrong") !== isDoneLine) return l; // "wrong" only applies to the "Marked done" list; done/skip only to open items
    found.add(+m[1]);
    return l.replace("- [ ]", "- [" + mark + "]");
  });
  const missing = numbers.filter((n) => !found.has(n));
  if (!found.size) return { ok: false, msg: "no matching item for " + numbers.map((n) => "#" + n).join(", ") + (cmd === "wrong" ? " (wrong only applies to items under 'Marked done')" : "") };
  sd.writeAtomic(file, lines.join("\n"));
  const r = run({ home, outDir, net: opt.net !== false, git: opt.git, worktrees: false });
  return { ok: true, ticked: [...found], missing, firm: r.firm };
}

const loadState = (home) => {
  const s = Object.assign({ lastRunAt: 0, firstSeen: {}, done: {}, dismissed: {}, flagged: {}, snoozed: {}, metrics: { runs: 0, shown: 0, done: 0, dismissed: 0, flagged: 0, snoozed: 0 } }, readJson(path.join(home, "state.json"), {}) || {});
  for (const k of ["firstSeen", "done", "dismissed", "flagged"]) if (!s[k] || typeof s[k] !== "object") s[k] = {};
  if (!s.metrics || typeof s.metrics !== "object") s.metrics = { runs: 0, shown: 0, done: 0, dismissed: 0, flagged: 0 };
  return s;
};

/** One click in the page = one write to state.json (same places the checklist marks end up). action: done | skip | wrong | undo */
function applyTick(home, action, id) {
  if (!["done", "skip", "wrong", "undo", "snooze"].includes(action) || !/^[0-9a-f]{8}$/.test(String(id))) return { ok: false };
  fs.mkdirSync(home, { recursive: true });
  const s = loadState(home), now = Date.now();
  const maps = { done: "done", skip: "dismissed", wrong: "flagged" };
  if (action === "undo") {
    for (const [a, k] of Object.entries(maps)) if (s[k][id]) { delete s[k][id]; s.metrics[k] = Math.max(0, (s.metrics[k] || 0) - 1); }
    if (s.snoozed && s.snoozed[id]) delete s.snoozed[id];
    s.undone = Object.assign(s.undone || {}, { [id]: now });
  } else if (action === "snooze") {
    // hidden until 09:00 tomorrow (local time), then it is listed again if it is still open
    const d = new Date(now); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0);
    s.snoozed = Object.assign(s.snoozed || {}, { [id]: d.getTime() });
    s.metrics.snoozed = (s.metrics.snoozed || 0) + 1;
  } else {
    const k = maps[action];
    if (!s[k][id]) { s[k][id] = now; s.metrics[k] = (s.metrics[k] || 0) + 1; }
  }
  sd.writeAtomic(path.join(home, "state.json"), JSON.stringify(s));
  return { ok: true };
}

/** id -> "done" | "skip" | "wrong" for everything ticked so far (the page shows these struck out). */
function readTicks(home) {
  const s = loadState(home), t = {};
  for (const [a, k] of [["done", "done"], ["skip", "dismissed"], ["wrong", "flagged"]]) for (const id of Object.keys(s[k])) t[id] = a;
  for (const [id, until] of Object.entries(s.snoozed || {})) if (until > Date.now() && !t[id]) t[id] = "snooze";
  return t;
}

/** Calls cb(url) if a page started earlier is still answering, else cb(null). Never throws, never waits more than 1.5 s. */
function probeUi(home, cb) {
  let done = false; const fin = (v) => { if (!done) { done = true; cb(v); } };
  const j = readJson(path.join(home, "ui-url.json"), null);
  if (!j || typeof j.url !== "string") return fin(null);
  try {
    const u = new URL(j.url);
    if (u.hostname !== "127.0.0.1") return fin(null);
    const req = require("http").get({ host: u.hostname, port: u.port, path: u.pathname + u.search, timeout: 1500 }, (res) => { res.resume(); fin(res.statusCode === 200 ? j.url : null); });
    req.on("error", () => fin(null)); req.on("timeout", () => { req.destroy(); fin(null); });
  } catch { fin(null); }
}

function openTarget(t) {
  if (process.platform === "win32") spawnSync("cmd", ["/c", "start", "", t], { windowsHide: true });
  else spawnSync(process.platform === "darwin" ? "open" : "xdg-open", [t]);
}

function worktreesCmd(opt) {
  const { out } = sd.scan({ days: 40, git: false, net: false });
  const list = sd.worktreeReport(out, { inactiveDays: opt.inactiveDays ?? 7, includeUnknown: !!opt.includeUnknown });
  if (!list.length) { console.log("no inactive worktrees found"); return; }
  for (const w of list) console.log(`${w.safe ? "SAFE " : "KEEP "} ${w.path}  (${w.branch}, ${fmtBytes(w.bytes || 0)}${w.sizeApprox ? "+" : ""}, idle ${Math.floor(w.idleDays)} days)${w.safe ? "" : "  -> " + w.reasons.join("; ")}`);
  console.log(`total ${fmtBytes(list.reduce((a, w) => a + (w.bytes || 0), 0))} · safe to free ${fmtBytes(list.filter((w) => w.safe).reduce((a, w) => a + (w.bytes || 0), 0))}`);
  if (!opt.remove) { console.log("\n(list only; add --remove --yes to delete the SAFE ones; branches are kept)"); return; }
  if (!opt.yes) { console.log("\nrefusing to delete without --yes"); return; }
  let n = 0, bytes = 0;
  for (const w of list.filter((x) => x.safe && (x.known || opt.includeUnknown))) { const r = sd.removeWorktree(w); console.log(`${r.ok ? "removed" : "FAILED "} ${w.path} ${r.ok ? "" : "— " + r.msg}`); if (r.ok) { n++; bytes += w.bytes || 0; } }
  if (n) { try { recordRemoved(opt.home || sd.SD_HOME, n, bytes); } catch { /* counters are best effort */ } console.log(`freed about ${fmtBytes(bytes)}`); }
}

/** Notification settings for the page and the command: read, change, send a test. */
function settingsApi(home, opt = {}) {
  return {
    get: () => { const s = readSettings(home); return { ...s, text: describeSettings(s), maxTimes: MAX_TIMES }; },
    save(patch) { const r = saveSettings(home, patch || {}); return r.ok ? { ok: true, ...this.get() } : r; },
    test() { const st = loadState(home); const r = deliver(home, st, "Session Digest test", "If you can read this, notifications work. You will get one at each of your chosen times.", Date.now(), opt.notifier); sd.writeAtomic(path.join(home, "state.json"), JSON.stringify(st)); return { ok: r.ok, channel: r.channel }; },
  };
}

/** Remove unused worktrees from the page. Only ones the digest marked safe, re-checked live right before deleting; `git worktree remove` without --force, branch kept. */
function worktreeApi(home, opt = {}) {
  const file = path.join(home, "digest-data.json");
  const remover = opt.remover || sd.removeWorktree;
  const drop = (ids) => {
    const d = readJson(file, null); if (!d) return;
    d.worktrees = (d.worktrees || []).filter((w) => !ids.has(w.id)); d.wtPaths = (d.wtPaths || []).filter((w) => !ids.has(w.id));
    d.worktreesSafe = d.worktrees.filter((w) => w.removable).length;
    d.wtBytes = d.worktrees.reduce((a, w) => a + w.bytes, 0); d.wtSafeBytes = d.worktrees.filter((w) => w.removable).reduce((a, w) => a + w.bytes, 0);
    sd.writeAtomic(file, JSON.stringify(d));
  };
  return {
    remove(scope) { // scope: a worktree id, or "all-safe"
      const d = readJson(file, null); if (!d) return { ok: false, error: "no digest yet" };
      const rows = scope === "all-safe" ? (d.worktrees || []).filter((w) => w.removable) : (d.worktrees || []).filter((w) => w.id === scope);
      if (!rows.length) return { ok: false, error: scope === "all-safe" ? "nothing safe to remove" : "unknown worktree" };
      const removed = [], failed = []; let freed = 0;
      for (const w of rows) {
        const p = (d.wtPaths || []).find((x) => x.id === w.id);
        if (!w.removable || !p) { failed.push({ id: w.id, name: w.name, msg: w.safe ? "no Claude chat used it, so it is not removed from here" : "not marked safe: save its work first" }); continue; }
        const r = remover({ path: p.path, main: p.main });
        if (r.ok) { removed.push(w.id); freed += w.bytes; } else failed.push({ id: w.id, name: w.name, msg: r.msg });
      }
      let impact = null;
      if (removed.length) { drop(new Set(removed)); try { impact = recordRemoved(home, removed.length, freed); const d2 = readJson(file, null); if (d2) { d2.impact = impact; sd.writeAtomic(file, JSON.stringify(d2)); } } catch { /* counters are best effort */ } }
      return { ok: removed.length > 0, removed, failed, freed: fmtBytes(freed), count: removed.length, impact };
    },
  };
}

/** Ask Claude (opt-in). The page and the CLI both go through this; nothing is sent anywhere unless run() is called with a yes. */
function reviewApi(home, opt = {}) {
  const rv = require("./review.cjs");
  let job = { state: "idle" };
  const data = () => readJson(path.join(home, "digest-data.json"), null);
  const cfg = () => readJson(path.join(home, "config.json"), {}) || {};
  const model = () => opt.model || cfg().reviewModel || "haiku";
  const bin = () => (opt.bin !== undefined ? opt.bin : rv.findClaude());
  const api = {
    reviews: () => rv.loadReviews(home),
    status: () => ({ ...job }),
    info(scope) {
      const p = rv.buildPack(data(), rv.loadReviews(home), { scope });
      const b = bin(), signed = b ? (opt.signedIn ? opt.signedIn(b) : rv.signedIn(b)) : null;
      // claude = ready to send · login = installed but not signed in (copy and paste works) · paste = no claude command
      return { count: p.count, cached: p.cached, total: p.total, tokens: p.tokens, capped: p.capped, prompt: p.prompt, mode: !b ? "paste" : signed === false ? "login" : "claude", model: model() };
    },
    run(scope) {
      if (job.state === "running") return { ok: false, error: "a review is already running" };
      const p = rv.buildPack(data(), rv.loadReviews(home), { scope });
      if (!p.count) return { ok: false, error: "nothing to review" };
      const b = bin(); if (!b) return { ok: false, error: "the claude command was not found; use copy and paste" };
      if ((opt.signedIn ? opt.signedIn(b) : rv.signedIn(b)) === false) return { ok: false, error: "Claude is not signed in on this computer. Run `claude auth login` in a terminal once, or use copy and paste instead." };
      job = { state: "running", since: Date.now() };
      (opt.runner || rv.runClaude)(p.prompt, { bin: b, model: model(), timeoutMs: opt.timeoutMs }).then((r) => {
        if (!r.ok) { job = { state: "error", error: r.error }; return; }
        const v = rv.parseVerdicts(r.text, p.chats.map((c) => c.sid));
        if (!v.length) { job = { state: "error", error: "Claude answered, but the answer could not be read. Nothing was saved." }; return; }
        job = { state: "done", saved: rv.saveReviews(home, v, p.chats, sd.writeAtomic) };
      }).catch((e) => { job = { state: "error", error: String(e && e.message || e) }; });
      return { ok: true };
    },
    save(text) {
      const keys = rv.keysFor(data());
      const v = rv.parseVerdicts(text, keys.map((k) => k.sid));
      if (!v.length) return { ok: false, error: "no readable verdicts" };
      return { ok: true, saved: rv.saveReviews(home, v, keys, sd.writeAtomic) };
    },
  };
  return api;
}

/** Link that opens a NEW chat in the Claude desktop app with the text pre-filled (never sent by itself). Documented form: claude://code/new?q=..&folder=.. */
function appLink(prompt, cwd) {
  const q = encodeURIComponent(String(prompt || ""));
  if (!q || q.length > 14000) return null;
  let u = "claude://code/new?q=" + q;
  try { if (cwd && path.isAbsolute(cwd) && fs.statSync(cwd).isDirectory()) u += "&folder=" + encodeURIComponent(cwd); } catch { /* folder is gone: open without it */ }
  return u;
}

/** Ask Claude about ONE chat: an organised 5-line explanation, an own question, follow-ups. Every call that succeeds is counted in the metrics (real usage when Claude reports it). */
function chatApi(home, opt = {}) {
  const rv = require("./review.cjs");
  const jobs = {}; // sid -> { state, error }
  const data = () => readJson(path.join(home, "digest-data.json"), null);
  const cfg = () => readJson(path.join(home, "config.json"), {}) || {};
  const model = () => opt.model || cfg().reviewModel || "haiku";
  const bin = () => (opt.bin !== undefined ? opt.bin : rv.findClaude());
  const card = (sid) => {
    const d = data() || {}, c = (d.pack || []).find((x) => x.sid === sid); if (c) return c;
    for (const k of ["needs", "maybe", "continued", "unclear", "old"]) { const x = (d[k] || []).find((y) => y.sid === sid); if (x) return { sid, group: k, title: x.title || "", ago: x.ago || "", first: x.quote || x.advice || x.first || "", recap: x.recap || "", lastText: x.lastText || "", items: (x.items || []).map((i) => (typeof i === "string" ? i : i.text || i.title || "")).filter(Boolean) }; }
    return null;
  };
  const mode = () => { const b = bin(); if (!b) return "paste"; const s = opt.signedIn ? opt.signedIn(b) : rv.signedIn(b); return s === false ? "login" : "claude"; };
  const view = (sid) => { const t = rv.loadThreads(home)[sid]; return { messages: t ? t.messages : [], job: jobs[sid] || { state: "idle" } }; };
  return {
    view,
    threads() { const t = rv.loadThreads(home), o = {}; for (const k of Object.keys(t)) o[k] = t[k].messages; return o; },
    info(sid, text) {
      const c = card(sid); if (!c) return { ok: false, error: "unknown chat" };
      const th = rv.loadThreads(home)[sid], p = rv.buildChatPrompt(c, th, text);
      return { ok: true, kind: p.kind, tokens: p.tokens + p.replyTokens, promptTokens: p.tokens, mode: mode(), model: model(), prompt: p.prompt, ...view(sid) };
    },
    send(sid, text) {
      if (jobs[sid] && jobs[sid].state === "running") return { ok: false, error: "already asking about this chat" };
      const c = card(sid); if (!c) return { ok: false, error: "unknown chat" };
      const b = bin(); if (!b) return { ok: false, error: "the claude command was not found" };
      if ((opt.signedIn ? opt.signedIn(b) : rv.signedIn(b)) === false) return { ok: false, error: "Claude is not signed in on this computer. Run `claude auth login` in a terminal once." };
      const threads = rv.loadThreads(home), th = threads[sid] || { messages: [], at: 0 };
      const ask = rv.clean(text, rv.ASK_MAX), p = rv.buildChatPrompt(c, th, ask);
      jobs[sid] = { state: "running", since: Date.now() };
      (opt.runner || rv.runClaude)(p.prompt, { bin: b, model: model(), timeoutMs: opt.timeoutMs, json: true }).then((r) => {
        if (!r.ok) { jobs[sid] = { state: "error", error: r.error }; return; }
        const reply = rv.clean(r.text, 1600);
        if (!reply) { jobs[sid] = { state: "error", error: "Claude sent an empty answer. Nothing was saved or counted." }; return; }
        const t = rv.tokensOf(r.usage, p.prompt, r.text), now = Date.now();
        const cur = rv.loadThreads(home), thr = cur[sid] || { messages: [], at: 0 };
        if (ask) thr.messages.push({ role: "user", text: ask, at: now });
        const msg = { role: "claude", text: reply, at: now, tokens: t.tokens, real: t.real, kind: p.kind };
        if (p.kind === "summary") { const ps = rv.parseSummary(r.text); if (ps.lines.length >= 2) msg.lines = ps.lines; if (ps.verdict) msg.verdict = ps.verdict; }
        thr.messages.push(msg); thr.at = now; cur[sid] = thr;
        rv.saveThreads(home, cur, sd.writeAtomic, now);
        if (msg.verdict && msg.lines) { // the first explanation also becomes the "Claude says" line on the card
          const why = (msg.lines.find((l) => l.k === "Status") || msg.lines[0]).v, next = (msg.lines.find((l) => l.k === "Next step") || {}).v || "";
          rv.saveReviews(home, [{ sid, verdict: msg.verdict, why, next }], [{ sid, key: "chat" }], sd.writeAtomic, now);
        }
        const st = loadState(home); // counters: the ONLY place Ask Claude usage is added
        st.metrics.askTokens = (st.metrics.askTokens || 0) + t.tokens; st.metrics.askCalls = (st.metrics.askCalls || 0) + 1; if (t.real) st.metrics.askRealCalls = (st.metrics.askRealCalls || 0) + 1;
        addSample(st, now); sd.writeAtomic(path.join(home, "state.json"), JSON.stringify(st));
        jobs[sid] = { state: "done" };
      }).catch((e) => { jobs[sid] = { state: "error", error: String((e && e.message) || e) }; });
      return { ok: true };
    },
  };
}

/** Where Claude's desktop app keeps its data (read-only use: open-in-app links). Archive from the page only hides the chat in the digest (reversible, state.json). */
function appSessionRoots() {
  const env = process.env.SESSION_DIGEST_CLAUDE_DATA; if (env) return [env];
  const h = os.homedir(), r = [];
  if (process.platform === "win32") {
    for (const base of [process.env.LOCALAPPDATA, process.env.APPDATA]) if (base) { r.push(path.join(base, "Claude")); try { for (const n of fs.readdirSync(path.join(base, "Claude-Data"))) r.push(path.join(base, "Claude-Data", n)); } catch { /* none */ } try { for (const n of fs.readdirSync(path.join(base, "Packages"))) if (/^Claude_/.test(n)) r.push(path.join(base, "Packages", n, "LocalCache", "Roaming", "Claude")); } catch { /* none */ } }
  } else if (process.platform === "darwin") r.push(path.join(h, "Library", "Application Support", "Claude"));
  else r.push(path.join(h, ".config", "Claude"));
  return r;
}
function findAppSession(sid, roots) {
  const found = [];
  const walk = (d, depth) => {
    if (depth > 4) return;
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (/^local_[\w-]+\.json$/.test(e.name)) { const j = readJson(p, null); if (j && typeof j.cliSessionId === "string" && j.cliSessionId.startsWith(sid) && typeof j.isArchived === "boolean") found.push({ file: p, json: j }); }
    }
  };
  for (const root of roots || appSessionRoots()) walk(path.join(root, "claude-code-sessions"), 0);
  return found;
}
/** 8-char chat id -> link that opens that exact chat in the Claude desktop app (claude://claude.ai/epitaxy/local_..., the form the app itself gives for its chats). One quick read of the app's session files per run. */
function appChatLinks(roots) {
  const m = new Map();
  const walk = (d, depth) => {
    if (depth > 4) return;
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (/^local_[\w-]+\.json$/.test(e.name)) { const j = readJson(p, null); if (j && typeof j.cliSessionId === "string" && /^local_[\w-]+$/.test(String(j.sessionId || "")) && j.isArchived !== true) m.set(j.cliSessionId.slice(0, 8), "claude://claude.ai/epitaxy/" + j.sessionId); }
    }
  };
  try { for (const root of roots || appSessionRoots()) walk(path.join(root, "claude-code-sessions"), 0); } catch { /* the app may not be installed */ }
  return m;
}
function claudeAppRunning() {
  try {
    if (process.platform === "win32") return /claude\.exe/i.test(spawnSync("tasklist", ["/FI", "IMAGENAME eq claude.exe", "/NH"], { encoding: "utf8", windowsHide: true, timeout: 5000 }).stdout || "");
    return spawnSync("pgrep", ["-x", "Claude"], { timeout: 5000 }).status === 0;
  } catch { return null; }
}
function archiveApi(home, opt = {}) {
  const dataFile = path.join(home, "digest-data.json");
  return {
    archive(sid, how) {
      if (!/^[0-9a-zA-Z-]{8}$/.test(sid)) return { ok: false, error: "bad id" };
      how = how === "deleted" ? "deleted" : "archived";
      const d = readJson(dataFile, null) || {}, entry = [...(d.needs || []), ...(d.maybe || []), ...(d.continued || []), ...(d.unclear || []), ...(d.old || [])].find((x) => x.sid === sid);
      if (!entry) return { ok: false, error: "unknown chat" };
      const s = loadState(home); s.archived = s.archived || {};
      const dup = !!(s.handoffs && s.handoffs[sid] && s.handoffs[sid].usedAt); // already counted under Tokens saved
      const ctx = dup ? 0 : Math.max(0, Math.round(Number(entry.ctxTokens) || 0));
      s.archived[sid] = { at: Date.now(), ctx, how, dup }; // one entry per chat, so it can never be counted twice
      addSample(s, Date.now());
      sd.writeAtomic(path.join(home, "state.json"), JSON.stringify(s));
      const d2 = readJson(dataFile, null); // the page must not show it a moment longer
      if (d2) { for (const k of ["needs", "maybe", "continued", "unclear", "old", "pack"]) if (Array.isArray(d2[k])) d2[k] = d2[k].filter((x) => x.sid !== sid); d2.archived = [{ sid, title: entry.title || "Chat " + sid, when: localStamp(Date.now()).day, how, appDone: false }, ...(d2.archived || []).filter((x) => x.sid !== sid)]; sd.writeAtomic(dataFile, JSON.stringify(d2)); }
      // Tested on the real Claude app (2026-12-07): editing its session file is not picked up (the app keeps its own copy and overwrites it),
      // so the app is never touched. The person archives it in the app themselves; the page says so.
      return { ok: true, app: "manual", how, tokens: ctx, duplicate: dup };
    },
    unarchive(sid) {
      if (!/^[0-9a-zA-Z-]{8}$/.test(sid)) return { ok: false, error: "bad id" };
      const s = loadState(home); if (s.archived) delete s.archived[sid]; addSample(s, Date.now()); sd.writeAtomic(path.join(home, "state.json"), JSON.stringify(s));
      const d3 = readJson(dataFile, null); if (d3 && Array.isArray(d3.archived)) { d3.archived = d3.archived.filter((x) => x.sid !== sid); sd.writeAtomic(dataFile, JSON.stringify(d3)); }
      return { ok: true };
    },
  };
}

function main() {
  const argv = process.argv.slice(2);
  const opt = (n, d) => { const i = argv.indexOf("--" + n); return i >= 0 ? argv[i + 1] : d; };
  const flag = (n) => argv.includes("--" + n);
  const cmd = argv[0];
  const home = opt("home") || sd.SD_HOME;
  if (cmd === "run") {
    const r = run({ ifDue: flag("if-due"), notify: flag("notify"), net: !flag("no-net"), git: !flag("no-git"), days: parseFloat(opt("days", "30")), inactiveDays: parseFloat(opt("inactive-days", "7")), home: opt("home"), outDir: opt("out"), includeUnknown: flag("include-unknown") });
    console.log(r.skipped ? "not due yet" : `digest written: ${r.file} · ${r.sessions} sessions, ${r.firm} need you, ${r.newItems} new items, ${r.notes} handoff notes, ${r.worktrees.length} inactive worktrees`);
  } else if (cmd === "handoff" && argv[1]) {
    const { out } = sd.scan({ days: 40, git: false, net: false });
    const x = out.find((y) => y.id.startsWith(argv[1]));
    if (!x) { console.error("no session starts with " + argv[1]); process.exit(1); }
    const n = handoffNote(x, home);
    console.log(`handoff note: ${n.file} (about ${n.tokens} tokens)`);
  } else if (cmd === "worktrees") {
    worktreesCmd({ inactiveDays: parseFloat(opt("inactive-days", "7")), remove: flag("remove"), yes: flag("yes"), includeUnknown: flag("include-unknown"), home });
  } else if (cmd === "settings") {
    // digest.cjs settings [--times 09:00,19:00] [--notify always|needs|off] [--weekdays on|off] [--test]
    const api = settingsApi(home), patch = {};
    if (opt("times") !== undefined) patch.times = opt("times");
    if (opt("notify") !== undefined) patch.notify = opt("notify");
    if (opt("weekdays") !== undefined) patch.weekdays = opt("weekdays");
    if (Object.keys(patch).length) { const r = api.save(patch); if (!r.ok) { console.error(r.error); process.exit(2); } console.log("Saved. No restart needed: the schedule reads this at its next check."); }
    const g = api.get();
    console.log(`Notification rules: ${g.text}\n  change:  node digest.cjs settings --times 09:00,19:00 --notify needs --weekdays on\n  options: up to ${g.maxTimes} times (24-hour) · notify always | needs | off · weekdays on | off`);
    if (flag("test")) { const t = api.test(); console.log(t.ok ? "Test notification sent via " + t.channel : "Test notification NOT delivered (" + t.channel + ")"); process.exit(t.ok ? 0 : 1); }
  } else if (cmd === "done" || cmd === "skip" || cmd === "wrong") {
    const numbers = argv.slice(1).filter((a) => !a.startsWith("--")).flatMap((a) => a.split(",")).map((a) => parseInt(a.replace("#", ""), 10)).filter((n) => n > 0);
    if (!numbers.length) { console.error("usage: digest.cjs done|skip|wrong <numbers>, e.g. done 1 3"); process.exit(2); }
    const r = tick(home, resolveOutDir(home, { outDir: opt("out") }), cmd, numbers);
    if (!r.ok) { console.error(r.msg); process.exit(1); }
    console.log(`ticked ${r.ticked.map((n) => "#" + n).join(", ")} as ${cmd}${r.missing.length ? "; not found: " + r.missing.map((n) => "#" + n).join(", ") : ""}. ${r.firm} session(s) still need you. Numbers are renumbered after the refresh.`);
  } else if (cmd === "open") {
    const dir = resolveOutDir(home, { outDir: opt("out") });
    const target = flag("folder") ? dir : path.join(dir, "LATEST.md");
    if (!fs.existsSync(target)) { console.error("nothing to open yet: run `node digest.cjs run` first (looked in " + dir + ")"); process.exit(1); }
    console.log("opening " + target);
    if (process.platform === "win32") spawnSync(flag("folder") ? "explorer.exe" : "cmd", flag("folder") ? [target] : ["/c", "start", "", target], { windowsHide: true });
    else spawnSync(process.platform === "darwin" ? "open" : "xdg-open", [target]);
  } else if (cmd === "ui" && flag("detach")) {
    // what the `digest` command does: no output at all. The page server is started in the background, the browser is opened, this command ends.
    // (a foreground server made chat shells print "still running" and made Claude comment on it)
    const urlFile = path.join(home, "ui-url.json"), began = Date.now();
    const finish = (url) => { if (url && !flag("no-open")) openTarget(url); process.exit(0); };
    try { const age = Date.now() - fs.statSync(path.join(home, "digest-data.json")).mtimeMs; if (!flag("no-refresh") && age > 2 * 60000) run({ home: opt("home"), outDir: opt("out") }); } catch { /* no digest yet: the page builds it */ }
    probeUi(home, (live) => {
      if (live && !flag("new")) return finish(live);
      const args = [__filename, "ui", "--no-open", "--no-refresh"];
      for (const k of ["home", "out", "port"]) if (opt(k)) args.push("--" + k, opt(k));
      try { spawn(process.execPath, args, { detached: true, stdio: "ignore", windowsHide: true }).unref(); } catch (e) { console.error("could not start the page: " + e.message); process.exit(1); }
      const t = setInterval(() => {
        const j = readJson(urlFile, null);
        if (j && typeof j.url === "string" && j.at >= began) { clearInterval(t); finish(j.url); }
        else if (Date.now() - began > 25000) { clearInterval(t); console.error("The Session Digest page did not start. Try: node digest.cjs ui"); process.exit(1); }
      }, 200);
    });
  } else if (cmd === "ui") {
    const outDir = resolveOutDir(home, { outDir: opt("out") });
    const urlFile = path.join(home, "ui-url.json");
    const start = () => {
      if (!fs.existsSync(path.join(home, "digest-data.json"))) run({ home: opt("home"), outDir: opt("out") });
      require("./ui.cjs").startServer({ dataFile: path.join(home, "digest-data.json"), port: parseInt(opt("port", "0"), 10) || 0,
        applyTick: (a, id) => applyTick(home, a, id), readTicks: () => readTicks(home),
        review: reviewApi(home), chat: chatApi(home), archive: archiveApi(home), analytics: () => analyticsOf(loadState(home), readJson(path.join(home, "digest-data.json"), null)), worktrees: worktreeApi(home), settings: settingsApi(home),
        tour: { done: () => fs.existsSync(path.join(home, "tour-done.json")), set: () => { try { sd.writeAtomic(path.join(home, "tour-done.json"), JSON.stringify({ at: Date.now() })); } catch { /* the tour just shows again */ } } },
        refresh: () => run({ home: opt("home"), outDir: opt("out") }), onClose: () => { try { fs.unlinkSync(urlFile); } catch { /* already gone */ } process.exit(0); } })
        .then(({ url }) => { try { sd.writeAtomic(urlFile, JSON.stringify({ url, at: Date.now() })); } catch { /* reuse is optional */ } console.log("Session Digest page: " + url + "\n(closes itself after 30 idle minutes, or press Close in the page)"); if (!flag("no-open")) openTarget(url); })
        .catch((e) => { console.error("could not start the page: " + e.message); process.exit(1); });
    };
    // always show the latest: rebuild the digest first (unless it was written in the last 2 minutes, or --no-refresh)
    try { const age = Date.now() - fs.statSync(path.join(home, "digest-data.json")).mtimeMs; if (!flag("no-refresh") && (flag("refresh") || age > 2 * 60000)) { console.log("Refreshing the digest..."); run({ home: opt("home"), outDir: opt("out") }); } } catch { /* no digest yet: start() builds it */ }
    // already open? (a notification click, the Start-menu shortcut and the command all land here): reuse that page instead of starting another
    probeUi(home, (live) => { if (live && !flag("new") && !opt("port")) { console.log("Session Digest page is already running: " + live); if (!flag("no-open")) openTarget(live); setTimeout(() => process.exit(0), 300); } else start(); });
  } else if (cmd === "review") {
    // digest.cjs review [--chat <id8>] [--print | --run | --save <file|->]   (default: show the cost, send nothing)
    if (!fs.existsSync(path.join(home, "digest-data.json"))) { console.error("no digest yet: run `node digest.cjs run` first"); process.exit(1); }
    const api = reviewApi(home), scope = opt("chat", "all"), info = api.info(scope);
    if (flag("save")) {
      const src = opt("save"), text = !src || src === "-" || src.startsWith("--") ? fs.readFileSync(0, "utf8") : fs.readFileSync(src, "utf8");
      const r = api.save(text);
      console.log(r.ok ? `saved ${r.saved} verdict(s); they show next to the chats in the page and the next digest` : "could not read that answer (expected the JSON list from the prompt)");
      process.exit(r.ok ? 0 : 1);
    } else if (flag("print")) {
      if (!info.count) { console.error("nothing to review"); process.exit(1); }
      console.log(info.prompt);
    } else if (flag("run")) {
      if (!info.count) { console.log("nothing new to review (" + info.cached + " already reviewed)"); return; }
      if (info.mode !== "claude") { console.error((info.mode === "login" ? "the claude command is installed but not signed in (run: claude auth login once)." : "the claude command was not found.") + " Or use: digest.cjs review --print, paste it into Claude, then digest.cjs review --save -"); process.exit(1); }
      console.log(`asking Claude (${info.model}) about ${info.count} chat(s), about ${info.tokens} tokens of input...`);
      const r = api.run(scope); if (!r.ok) { console.error(r.error); process.exit(1); }
      const t = setInterval(() => { const s = api.status(); if (s.state === "running") return; clearInterval(t); console.log(s.state === "done" ? `done: ${s.saved} verdict(s) saved` : "failed: " + s.error); process.exit(s.state === "done" ? 0 : 1); }, 500);
    } else {
      console.log(info.count ? `Ask Claude would send ${info.count} short excerpt(s), about ${info.tokens} tokens (${info.cached} already reviewed, ${info.total} unclear in all)${info.capped ? ", capped" : ""}. Mode: ${info.mode === "claude" ? "claude command found (" + info.model + ")" : info.mode === "login" ? "copy and paste (the claude command is installed but not signed in: run `claude auth login` once)" : "copy and paste (claude command not found)"}.\nNothing was sent. Add --run to send it, or --print to copy the prompt yourself.` : `Nothing new to review (${info.cached} already reviewed, ${info.total} unclear in all).`);
    }
  } else if (cmd === "brief") {
    const d = readJson(path.join(home, "digest-data.json"), null);
    const dir = resolveOutDir(home, { outDir: opt("out") });
    console.log(!d ? "Session Digest: no digest yet (run: node digest.cjs run)" : `Session Digest (${d.when}): ${d.needs.length ? d.needs.length + (d.needs.length === 1 ? " chat needs you" : " chats need you") : "all clear"}. Open ${path.join(dir, "LATEST.md")} or run: node digest.cjs ui`);
  } else if (cmd === "notify-test") {
    const st = loadState(home);
    const r = deliver(home, st, "Session Digest test", "If you can read this, notifications work. You will get one each time your digest is ready.", Date.now());
    sd.writeAtomic(path.join(home, "state.json"), JSON.stringify(st));
    console.log(r.ok ? "Sent via " + r.channel + ". Check the corner of your screen and the notification centre." : "NOT delivered (" + r.channel + "). It will be retried at the next scheduled run. Check that notifications are allowed for this user.");
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === "status") {
    const st = readJson(path.join(home, "state.json"), null);
    if (!st) { console.log("never run"); return; }
    const h = st.lastHealth || {};
    const la = readJson(path.join(home, "last-attempt.json"), null);
    if (la && la.at > st.lastRunAt + 60000) console.log(`⚠ last attempt ${new Date(la.at).toISOString()} did not finish (a run started but no digest was written)`);
    console.log(`digest folder: ${resolveOutDir(home, {})}`);
    const nl = readJson(path.join(home, "notify-log.json"), []) || [], ln = nl[nl.length - 1];
    console.log(ln ? `last notification: ${ln.at} · ${ln.ok ? "delivered" : "FAILED"} via ${ln.channel}${st.notifyPending ? " · retry pending" : ""}` : "last notification: none yet (run: node digest.cjs notify-test)");
    console.log(`last run: ${new Date(st.lastRunAt).toISOString()} · read ${h.parsed}/${h.files} files · parser ${h.ok === false ? "LOOKS BROKEN" : "ok"} · due now: ${isDue(st, Date.now(), ...slotOf(home))}`);
    console.log(`rules: ${describeSettings(readSettings(home))}`);
    if (st.needsNet) console.log(`note: the last run could not check some PRs${st.lastHealth && st.lastHealth.netReason ? " (" + st.lastHealth.netReason + ")" : ""}; it retries at most ${MAX_NET_RETRIES} times per slot and never notifies again for it`);
  } else if (cmd === "stats") {
    const st = readJson(path.join(home, "state.json"), null);
    if (!st) { console.log("never run"); return; }
    const m = st.metrics || {};
    const acted = (m.done || 0) + (m.dismissed || 0);
    console.log(`runs ${m.runs} · items shown ${m.shown} · ticked done ${m.done} · dismissed ${m.dismissed} · "done" flagged wrong ${m.flagged} · acted on ${m.shown ? Math.round((acted / m.shown) * 100) : 0}%`);
    const im = impactOf(st);
    console.log(`impact: ${im.worktreesRemoved} worktree(s) removed, ${im.freed} freed · ${im.handoffsUsed} of ${im.handoffsWritten} handoff note(s) used · about ${kfmt(im.tokensSavedEst)} tokens saved (estimate: old chat context minus note size, counted only when a new chat started from the note)`);
  } else { console.error("usage: digest.cjs run|done N..|skip N..|wrong N..|open [--folder]|ui [--no-open]|review [--chat id] [--print|--run|--save file]|brief|notify-test|settings [--times 09:00,19:00 --notify always|needs|off --weekdays on|off --test]|handoff <id>|worktrees [--remove --yes]|status|stats"); process.exit(2); }
}

if (require.main === module) main();
module.exports = { appChatLinks, appLink, chatApi, archiveApi, findAppSession, analyticsOf, addSample, mergeHistory, compactHistory, notifyDue, applyTick, readTicks, latestSlot, readSettings, saveSettings, settingsApi, describeSettings, impactOf, recordRemoved, MAX_NET_RETRIES, openUiVbs, probeUi, winToastScript, worktreeApi, fmtBytes, reviewApi, slotOf, deliver, notify, isDue, itemId, run, handoffNote, resolveOutDir, tick, applyTick, readTicks };
