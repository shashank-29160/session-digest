#!/usr/bin/env node
/* Installs (or removes) the OS-level scheduler entry that runs the digest, with catch-up.
 *   node install.cjs --print            show exactly what would be installed (changes nothing)
 *   node install.cjs --apply [--folder <dir> | --here] [--no-open]
 *                                       copy the scripts to ~/.claude/session-digest/bin, register the job, create the digest
 *                                       folder (default: Documents\Session Digest; --here = a "Session Digest" folder inside the
 *                                       folder you run this from, e.g. your Claude workspace, so it shows in Claude's file panel
 *                                       and previews as formatted Markdown), write the first digest and open the folder
 *   node install.cjs --remove           unregister the job (keeps your digest + notes)
 * Windows: Task Scheduler, current user, no admin. Starts when missed (StartWhenAvailable), hourly, at logon,
 * and when a network connects. macOS: LaunchAgent, runs missed slots after wake, at login, hourly.
 * The job only runs `digest.cjs run --if-due --notify`, which exits in a second unless a digest is due. */
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const HOME = path.join(os.homedir(), ".claude", "session-digest");
const BIN = path.join(HOME, "bin");
const TASK = "ClaudeSessionDigest";
const LABEL = "com.amber.session-digest";
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** node.exe is a console app: started by Task Scheduler it would flash a window every hour.
 *  wscript.exe runs a tiny launcher with window style 0 (hidden), so nothing ever appears. */
function winLauncherVbs(node, script) {
  const q = (s) => String(s).replace(/"/g, '""');
  // if the Node path recorded at install time is gone (Node upgraded or moved), fall back to whatever `node` is on PATH
  return `Set fso = CreateObject("Scripting.FileSystemObject")\r\nnodeExe = "${q(node)}"\r\nIf Not fso.FileExists(nodeExe) Then nodeExe = "node"\r\nCreateObject("WScript.Shell").Run """" & nodeExe & """ ""${q(script)}"" run --if-due --notify", 0, False\r\n`;
}

const winUser = () => (process.env.USERDOMAIN ? process.env.USERDOMAIN + "\\" : "") + os.userInfo().username;
function winTaskXml(vbs, { events = true, time = "09:00" } = {}) {
  const [th, tm] = String(time).split(":").map((n) => String(n).padStart(2, "0"));
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Daily digest of what your Claude sessions left open (local, read-only, zero tokens)</Description></RegistrationInfo>
  <Triggers>
    <CalendarTrigger><Repetition><Interval>PT30M</Interval><StopAtDurationEnd>false</StopAtDurationEnd></Repetition><StartBoundary>2026-01-01T${th}:${tm}:00</StartBoundary><ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay></CalendarTrigger>
    <LogonTrigger><Enabled>true</Enabled><UserId>${esc(winUser())}</UserId></LogonTrigger>
${events ? `<EventTrigger><Enabled>true</Enabled><Subscription>&lt;QueryList&gt;&lt;Query Id="0" Path="Microsoft-Windows-NetworkProfile/Operational"&gt;&lt;Select Path="Microsoft-Windows-NetworkProfile/Operational"&gt;*[System[Provider[@Name='Microsoft-Windows-NetworkProfile'] and EventID=10000]]&lt;/Select&gt;&lt;/Query&gt;&lt;/QueryList&gt;</Subscription></EventTrigger>` : ""}
  </Triggers>
  <Principals><Principal id="Author"><UserId>${esc(winUser())}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT2M</ExecutionTimeLimit>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author"><Exec><Command>wscript.exe</Command><Arguments>//B //Nologo "${esc(vbs)}"</Arguments></Exec></Actions>
</Task>
`;
}

function macPlist(node, script, time = "09:00") {
  const [th, tm] = String(time).split(":").map((n) => parseInt(n, 10));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>N='${esc(node).replace(/'/g, "'\\''")}'; [ -x "$N" ] || N=node; exec "$N" '${esc(script).replace(/'/g, "'\\''")}' run --if-due --notify</string></array>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>${th}</integer><key>Minute</key><integer>${tm}</integer></dict>
  <key>StartInterval</key><integer>900</integer>
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string></dict>
  <key>RunAtLoad</key><true/>
  <key>StandardErrorPath</key><string>${esc(path.join(HOME, "launchd.err"))}</string>
</dict></plist>
`;
}

/** Documents can be redirected (OneDrive), so ask Windows where it really is. */
function defaultFolder() {
  if (process.platform === "win32") {
    const r = spawnSync("powershell", ["-NoProfile", "-Command", "[Environment]::GetFolderPath('MyDocuments')"], { encoding: "utf8", timeout: 10000, windowsHide: true });
    const d = (r.stdout || "").trim();
    if (r.status === 0 && d) return path.join(d, "Session Digest");
  }
  return path.join(os.homedir(), "Documents", "Session Digest");
}
function insideGitRepo(p) { let d = path.resolve(p); for (;;) { if (fs.existsSync(path.join(d, ".git"))) return d; const up = path.dirname(d); if (up === d) return null; d = up; } }
/** "HH:MM" given with --time, or null (default 09:00 is used). Exits with a clear message on a bad value. */
function parseTime(argv) {
  const i = argv.indexOf("--time");
  if (i < 0) return null;
  const m = String(argv[i + 1] || "").match(/^(\d{1,2}):(\d{2})$/);
  if (!m || +m[1] > 23 || +m[2] > 59) { console.error("--time needs a 24-hour time like 10:30"); process.exit(2); }
  return String(+m[1]).padStart(2, "0") + ":" + m[2];
}

/** A Claude session often runs in a git worktree (<project>/.claude/worktrees/<name>): the workspace is the project itself. */
function workspaceRoot(cwd) {
  const p = String(cwd || "");
  const m = p.match(/^(.*?)[\\/]\.claude[\\/]worktrees[\\/][^\\/]+(?:[\\/].*)?$/);
  return m ? m[1] : p;
}
/** The folder you most recently used Claude in (not Home, not a temp folder): the digest goes there, so it shows in Claude's file panel. */
function recentWorkspace() {
  try {
    const sd = require("./scan.cjs");
    const { out } = sd.scan({ days: 30, git: false, net: false });
    const skip = new Set([path.resolve(os.homedir()), path.resolve(os.tmpdir())]);
    for (const x of [...out].sort((a, b) => Date.parse(b.lastTs) - Date.parse(a.lastTs))) {
      const w = workspaceRoot(x.cwd);
      if (w && path.isAbsolute(w) && fs.existsSync(w) && !skip.has(path.resolve(w)) && !path.resolve(w).startsWith(path.resolve(os.tmpdir()))) return w;
    }
  } catch { /* fall through to Documents */ }
  return null;
}

// ---- optional: show a one-line digest summary at the start of every Claude session (a hook in your personal settings) ----
/** one short command that works in every terminal and every Claude session: `digest` opens the latest digest page; `digest status|stats|settings...` pass through */
function shimDir() { if (process.platform === "win32") return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Microsoft", "WindowsApps"); return path.join(os.homedir(), ".local", "bin"); }
function shimFile() { return path.join(shimDir(), process.platform === "win32" ? "digest.cmd" : "digest"); }
function shimShFile() { return path.join(shimDir(), "digest"); } // Windows only: the Git Bash twin of digest.cmd
function writeShim() {
  const tool = path.join(BIN, "digest.cjs"), f = shimFile();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  if (process.platform === "win32") {
    fs.writeFileSync(f, `@echo off\r\nif "%~1"=="" ("${process.execPath}" "${tool}" ui --detach) else ("${process.execPath}" "${tool}" %*)\r\n`);
    // Claude's own `!` command line on Windows is Git Bash, which does not run .cmd files by their short name: add a plain-text twin next to it
    const n = process.execPath.replace(/\\/g, "/"), t = tool.replace(/\\/g, "/");
    fs.writeFileSync(shimShFile(), `#!/bin/sh\nif [ $# -eq 0 ]; then exec "${n}" "${t}" ui --detach; else exec "${n}" "${t}" "$@"; fi\n`);
  } else { fs.writeFileSync(f, `#!/bin/sh\nif [ $# -eq 0 ]; then exec "${process.execPath}" "${tool}" ui --detach; else exec "${process.execPath}" "${tool}" "$@"; fi\n`); fs.chmodSync(f, 0o755); }
  const onPath = (process.env.PATH || "").split(path.delimiter).some((p) => path.resolve(p || ".").toLowerCase() === path.resolve(path.dirname(f)).toLowerCase());
  return { file: f, onPath };
}
const settingsPath = () => process.env.SESSION_DIGEST_SETTINGS || path.join(os.homedir(), ".claude", "settings.json");
const isOurHook = (h) => h && Array.isArray(h.hooks) && h.hooks.some((x) => x && /session-digest/.test(String(x.command || "")) && /\bbrief\b/.test(String(x.command || "")));
function addHook(file, command) {
  let cur = {};
  if (fs.existsSync(file)) {
    try { cur = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return { ok: false, msg: "settings.json is not plain JSON; left untouched" }; }
    if (!cur || typeof cur !== "object" || Array.isArray(cur)) return { ok: false, msg: "settings.json has an unexpected shape; left untouched" };
    const bak = file + ".session-digest.bak";
    if (!fs.existsSync(bak)) fs.copyFileSync(file, bak);
  }
  cur.hooks = cur.hooks && typeof cur.hooks === "object" ? cur.hooks : {};
  const list = Array.isArray(cur.hooks.SessionStart) ? cur.hooks.SessionStart : [];
  const kept = list.filter((h) => !isOurHook(h));
  kept.push({ hooks: [{ type: "command", command, timeout: 10 }] });
  cur.hooks.SessionStart = kept;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(cur, null, 2) + "\n");
  return { ok: true };
}
function removeHook(file) {
  if (!fs.existsSync(file)) return { ok: true, removed: 0 };
  let cur; try { cur = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return { ok: false, msg: "settings.json is not plain JSON; left untouched" }; }
  const list = cur && cur.hooks && Array.isArray(cur.hooks.SessionStart) ? cur.hooks.SessionStart : [];
  const kept = list.filter((h) => !isOurHook(h));
  if (kept.length === list.length) return { ok: true, removed: 0 };
  if (kept.length) cur.hooks.SessionStart = kept; else delete cur.hooks.SessionStart;
  if (cur.hooks && !Object.keys(cur.hooks).length) delete cur.hooks;
  fs.writeFileSync(file, JSON.stringify(cur, null, 2) + "\n");
  return { ok: true, removed: list.length - kept.length };
}

function chosenFolder(argv) {
  const i = argv.indexOf("--folder");
  if (i >= 0 && argv[i + 1]) return path.resolve(argv[i + 1]);
  if (argv.includes("--here")) return path.join(process.cwd(), "Session Digest");
  const ws = recentWorkspace(); // default: inside the workspace you use Claude in
  return ws ? path.join(ws, "Session Digest") : defaultFolder();
}
/** Inside a git project the digest (session titles, branches, PR numbers) must never be committed by accident:
 *  add the folder to the repo's LOCAL exclude file (.git/info/exclude), which is never committed or pushed. */
function excludeFromGit(folder) {
  const r = spawnSync("git", ["rev-parse", "--git-path", "info/exclude"], { cwd: folder, encoding: "utf8", windowsHide: true });
  if (r.status !== 0) return null;
  const file = path.resolve(folder, r.stdout.trim());
  const line = "/" + path.basename(folder) + "/";
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: folder, encoding: "utf8", windowsHide: true }).stdout.trim();
  const rel = top ? "/" + path.relative(top, folder).split(path.sep).join("/") + "/" : line;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const cur = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    if (!cur.split(/\r?\n/).includes(rel)) fs.appendFileSync(file, (cur && !cur.endsWith("\n") ? "\n" : "") + "# Session Digest output (private: session titles, branches, PRs)\n" + rel + "\n");
    return rel;
  } catch { return null; }
}

/** First digest right away + show the folder, so nobody has to wonder where it went. */
function firstRun(noOpen) {
  const dg = path.join(BIN, "digest.cjs");
  const r = spawnSync(process.execPath, [dg, "run"], { encoding: "utf8", timeout: 120000, windowsHide: true });
  console.log(((r.stdout || "") + (r.stderr || "")).trim());
  if (!noOpen) spawnSync(process.execPath, [dg, "open", "--folder"], { windowsHide: true });
}

/** One welcome notification, on the very first install only: it proves notifications reach this person's screen, and says when the next ones come. */
function welcome(send) {
  if (!send) return;
  const t = spawnSync(process.execPath, [path.join(BIN, "digest.cjs"), "settings", "--test"], { encoding: "utf8", timeout: 60000, windowsHide: true });
  console.log(t.status === 0 ? "Sent a test notification (you will get one at each of your chosen times, never more)." : "The test notification was NOT delivered: check that notifications are allowed for this user (Windows: Settings > System > Notifications; Mac: System Settings > Notifications). Digests are still written.");
}

function definition() {
  const node = process.execPath;
  const script = path.join(BIN, "digest.cjs");
  if (process.platform === "win32") { const vbs = path.join(BIN, "run-hidden.vbs"); return { kind: "Windows Task Scheduler (hidden launcher, no window)", name: TASK, body: winTaskXml(vbs) + "\n--- run-hidden.vbs ---\n" + winLauncherVbs(node, script), xml: winTaskXml(vbs), vbs: winLauncherVbs(node, script), vbsPath: vbs, node, script }; }
  if (process.platform === "darwin") return { kind: "macOS LaunchAgent", name: path.join(os.homedir(), "Library", "LaunchAgents", LABEL + ".plist"), body: macPlist(node, script), node, script };
  return { kind: "unsupported (Linux: add a cron line `0 * * * * node digest.cjs run --if-due --notify`)", name: "", body: "", node, script };
}

function main() {
  const argv = process.argv.slice(2);
  const d = definition();
  if (argv.includes("--print") || argv.length === 0) {
    console.log(`Digest folder: ${chosenFolder(argv)}  (change with --folder <dir>)\nWould install: ${d.kind}\nName: ${d.name}\nRuns: ${d.node} ${d.script} run --if-due --notify\nTimes: --times 09:00,19:00 (up to 4, default 09:00) · --notify always|needs|off · --weekdays on|off · optional --hook adds a one-line summary to every Claude session start\nCopies scan.cjs + digest.cjs + ui.cjs + review.cjs to: ${BIN}\n\n${d.body}`);
    return;
  }
  if (argv.includes("--remove")) {
    try { fs.unlinkSync(shimFile()); console.log("Removed the `digest` command."); } catch { /* none */ }
    if (process.platform === "win32") { try { fs.unlinkSync(shimShFile()); } catch { /* none */ } }
    const rh = removeHook(settingsPath()); if (rh.removed) console.log("Removed the Claude session-start summary hook.");
    if (process.platform === "win32") console.log(spawnSync("schtasks", ["/Delete", "/TN", TASK, "/F"], { encoding: "utf8" }).stdout);
    else if (process.platform === "darwin") { spawnSync("launchctl", ["bootout", `gui/${process.getuid()}/${LABEL}`]); try { fs.unlinkSync(d.name); } catch { /* none */ } console.log("removed"); }
    return;
  }
  if (argv.includes("--apply")) {
    fs.mkdirSync(BIN, { recursive: true });
    const folder = chosenFolder(argv);
    fs.mkdirSync(folder, { recursive: true });
    if (process.platform === "darwin" && /^(Documents|Desktop|Downloads)([\\/]|$)/.test(path.relative(os.homedir(), folder))) console.log("NOTE (Mac): macOS may refuse a background job access to Documents, Desktop and Downloads. If the daily digest does not appear, choose another folder: node install.cjs --apply --folder ~/SessionDigest. (If it cannot write, it saves the digest in ~/.claude/session-digest and says so.)");
    const time = parseTime(argv);
    let cfg0 = {}, firstInstall = true; try { cfg0 = JSON.parse(fs.readFileSync(path.join(HOME, "config.json"), "utf8")) || {}; firstInstall = false; } catch { /* first install */ }
    fs.writeFileSync(path.join(HOME, "config.json"), JSON.stringify(Object.assign(cfg0, { outDir: folder })));
    // the rules (times of day, what a notification is for, weekdays only): given with flags, otherwise what is already saved, otherwise 09:00 once a day
    const rules = {}, flagVal = (n) => { const i = argv.indexOf("--" + n); return i >= 0 ? argv[i + 1] : undefined; };
    if (flagVal("times") !== undefined) rules.times = flagVal("times"); else if (time) rules.times = time;
    if (flagVal("notify") !== undefined) rules.notify = flagVal("notify");
    if (flagVal("weekdays") !== undefined) rules.weekdays = flagVal("weekdays");
    const dgm = require("./digest.cjs");
    if (Object.keys(rules).length || firstInstall) { const sr = dgm.saveSettings(HOME, rules); if (!sr.ok) { console.error(sr.error); process.exit(2); } }
    const when = dgm.readSettings(HOME).times[0];
    console.log("Notification rules: " + dgm.describeSettings(dgm.readSettings(HOME)) + "\n  change any time: node digest.cjs settings --times 09:00,19:00 --notify needs --weekdays on   (or in the page: Notifications > Change)");
    if (argv.includes("--hook")) { const h = addHook(settingsPath(), `"${process.execPath}" "${path.join(BIN, "digest.cjs")}" brief`); console.log(h.ok ? "Added a one-line digest summary to the start of every Claude session (settings backup: settings.json.session-digest.bak)." : "Hook not added: " + h.msg); }
    console.log("Digest folder: " + folder);
    const repo = insideGitRepo(folder);
    if (repo) { const ex = excludeFromGit(folder); console.log(ex ? `That folder is inside the git project ${repo}: added ${ex} to its local exclude file (.git/info/exclude), so the digest can never be committed or pushed.` : `WARNING: that folder is inside the git project ${repo} and I could not hide it from git. It lists session titles and PR numbers: add it to .gitignore before committing.`); }
    for (const f of ["scan.cjs", "digest.cjs", "ui.cjs", "review.cjs"]) fs.copyFileSync(path.join(__dirname, f), path.join(BIN, f));
    fs.writeFileSync(path.join(BIN, "source.json"), JSON.stringify({ dir: __dirname })); // lets the installed copy notice when the source is newer
    try { fs.copyFileSync(path.join(__dirname, "HANDBOOK.md"), path.join(folder, "Session Digest - Handbook.md")); console.log('Put the handbook (all the rules and settings) next to your digests: "Session Digest - Handbook.md"'); } catch { /* handbook is optional */ }
    // chat helper: adds the /session-digest skill (read the digest, tick by number, restart old sessions) to your personal skills
    try {
      const sk = path.join(os.homedir(), ".claude", "skills", "session-digest");
      fs.mkdirSync(sk, { recursive: true });
      fs.copyFileSync(path.join(__dirname, "skill", "SKILL.md"), path.join(sk, "SKILL.md"));
      console.log("Added the /session-digest skill: " + sk);
    } catch { console.log("Could not add the /session-digest skill (the digest itself works without it)."); }
    try {
      const sh = writeShim();
      console.log("Added the `digest` command: type  digest  in any terminal, or  ! digest  inside any Claude session, to refresh and open the latest page. " + (sh.onPath ? "" : `(Add ${path.dirname(sh.file)} to your PATH to use it from a terminal.)`));
    } catch (e) { console.log("Could not add the `digest` command (" + e.message + "); use: node digest.cjs ui"); }
    if (process.platform === "win32") {
      const xml = path.join(HOME, "task.xml");
      // UTF-16LE with BOM: wscript reads non-ASCII paths (e.g. a user folder with accents) correctly this way, UTF-8 it garbles
      fs.writeFileSync(d.vbsPath, "﻿" + d.vbs, "utf16le");
      fs.writeFileSync(xml, "﻿" + winTaskXml(d.vbsPath, { time: when }), "utf16le");
      let r = spawnSync("schtasks", ["/Create", "/TN", TASK, "/XML", xml, "/F"], { encoding: "utf8" });
      if (r.status !== 0) {
        // the network-connect trigger reads a system event log, which some Windows setups only allow admins to do: retry without it
        // (the 30-minute timer and logon trigger still catch up after any gap, just up to 30 min after reconnecting)
        fs.writeFileSync(xml, "﻿" + winTaskXml(d.vbsPath, { events: false, time: when }), "utf16le");
        r = spawnSync("schtasks", ["/Create", "/TN", TASK, "/XML", xml, "/F"], { encoding: "utf8" });
        if (r.status === 0) console.log("Note: installed without the 'network connected' trigger (needs admin here); it catches up within 30 minutes of reconnecting instead.");
      }
      console.log((r.stdout || "") + (r.stderr || ""));
      // one-click entry: a "Session Digest" item in the Start menu (type its name in Start) that opens the page; the notification click uses the same launcher
      try {
        const openVbs = path.join(HOME, "open-ui.vbs");
        fs.writeFileSync(openVbs, "﻿" + require("./digest.cjs").openUiVbs(process.execPath, path.join(BIN, "digest.cjs")), "utf16le");
        const lnk = path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Microsoft", "Windows", "Start Menu", "Programs", "Session Digest.lnk");
        const ps = "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:SD_LNK); $s.TargetPath = 'wscript.exe'; $s.Arguments = $env:SD_ARGS; $s.Description = 'Open your Session Digest'; $s.Save()";
        const sc = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ps, "utf16le").toString("base64")], { env: { ...process.env, SD_LNK: lnk, SD_ARGS: `//B //Nologo "${openVbs}"` }, windowsHide: true, encoding: "utf8" });
        console.log(sc.status === 0 ? 'Added "Session Digest" to your Start menu: one click (or type its name in Start) opens the page.' : "Could not add the Start menu shortcut (the notification click still works).");
      } catch { console.log("Could not add the Start menu shortcut (the notification click still works)."); }
      if (r.status === 0) { firstRun(argv.includes("--no-open")); welcome(firstInstall && !argv.includes("--no-welcome")); }
      process.exit(r.status || 0);
    } else if (process.platform === "darwin") {
      fs.mkdirSync(path.dirname(d.name), { recursive: true });
      fs.writeFileSync(d.name, macPlist(d.node, d.script, when));
      spawnSync("launchctl", ["bootout", `gui/${process.getuid()}/${LABEL}`]);
      const r = spawnSync("launchctl", ["bootstrap", `gui/${process.getuid()}`, d.name], { encoding: "utf8" });
      console.log(r.status === 0 ? "installed" : r.stderr);
      // one-click entry on a Mac: a small "Session Digest" app in ~/Applications (type its name in Spotlight) that opens the page
      try {
        const esc = (x) => String(x).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        const app = path.join(os.homedir(), "Applications", "Session Digest.app");
        fs.mkdirSync(path.dirname(app), { recursive: true });
        const oc = spawnSync("osacompile", ["-o", app, "-e", `do shell script (quoted form of "${esc(d.node)}") & " " & (quoted form of "${esc(path.join(BIN, "digest.cjs"))}") & " ui > /dev/null 2>&1 &"`], { encoding: "utf8" });
        console.log(oc.status === 0 ? 'Added "Session Digest" to ~/Applications: type its name in Spotlight to open the page in one step.' : "Could not add the Spotlight launcher (the digest itself works; open the page with: node digest.cjs ui).");
      } catch { console.log("Could not add the Spotlight launcher (the digest itself works)."); }
      if (r.status === 0) { firstRun(argv.includes("--no-open")); welcome(firstInstall && !argv.includes("--no-welcome")); }
      process.exit(r.status || 0);
    } else console.log("Not supported on this OS; use cron.");
  }
}

if (require.main === module) main();
module.exports = { parseTime, workspaceRoot, addHook, removeHook, isOurHook, winTaskXml, winLauncherVbs, macPlist, definition, insideGitRepo, defaultFolder, excludeFromGit };
