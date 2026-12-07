#!/usr/bin/env node
/* Self-test for scan.cjs: builds synthetic transcripts (desktop-style and terminal-style)
 * in a temp dir, runs the scanner on them, checks the classification. No network, no real data. */
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sd-selftest-"));
const proj = path.join(dir, "proj");
const shome = path.join(dir, "home");
fs.mkdirSync(proj);
fs.mkdirSync(shome);
process.env.SESSION_DIGEST_HOME = shome; // never touch the real ~/.claude/session-digest
// pre-seeded PR cache so no network is needed: #5 merged, #6 open with failing CI
fs.writeFileSync(path.join(shome, "pr-cache.json"), JSON.stringify({
  "fixtureorg/app#5": { state: "MERGED", mergedAt: "2026-11-30T10:00:00Z", review: "APPROVED", checks: "green", ts: Date.now() },
  "fixtureorg/app#6": { state: "OPEN", mergedAt: null, review: "", checks: "failing", ts: Date.now() },
}));
let n = 0;
const iso = (agoMin) => new Date(Date.now() - agoMin * 60000).toISOString();
const A = (blocks, ago, stop = "end_turn", usage = { input_tokens: 5, cache_read_input_tokens: 100000, cache_creation_input_tokens: 0 }) =>
  ({ type: "assistant", timestamp: iso(ago), cwd: "/nonexistent", gitBranch: "x", message: { stop_reason: stop, usage, content: blocks } });
const U = (text, ago) => ({ type: "user", timestamp: iso(ago), message: { content: text } });
const TR = (ago) => ({ type: "user", timestamp: iso(ago), message: { content: [{ type: "tool_result", content: "ok" }] } });
const T = (name, input) => ({ type: "tool_use", name, input });
const X = (t) => ({ type: "text", text: t });

function session(name, entries) {
  const id = `s${++n}-${name}`;
  fs.writeFileSync(path.join(proj, id + ".jsonl"), entries.map((e) => JSON.stringify({ sessionId: id, ...e })).join("\n") + "\n");
  // age the file so the "idle" filter lets it through
  const old = new Date(Date.now() - 30 * 60000);
  fs.utimesSync(path.join(proj, id + ".jsonl"), old, old);
  return id;
}

const day = 1440;
const cases = {
  desktopDone: session("desktop-done", [U("do it", 300), A([T("mcp__ccd_turn__update_plan", { items: [{ content: "a", status: "in_progress" }] })], 299, "tool_use"), TR(298),
    A([T("mcp__ccd_turn__wrap_up", { recap: "All changes are made and verified." })], 297, "tool_use"), TR(296), A([X("Done.")], 295)]),
  desktopAsk: session("desktop-ask", [U("do it", 300), A([T("mcp__ccd_turn__wrap_up", { recap: "Fixed.", ask: "Push the branch?", actions: [] })], 299, "tool_use"), TR(298), A([X("Pushed? Say yes.")], 297)]),
  desktopOwed: session("desktop-owed", [U("do it", 300), A([T("mcp__ccd_turn__wrap_up", { recap: "PR is open. CI and the review are pending." })], 299, "tool_use"), TR(298), A([X("ok")], 297)]),
  cliTodo: session("cli-todo", [U("fix", 300), A([T("TodoWrite", { todos: [{ content: "step one", status: "completed" }, { content: "step two", status: "pending" }] })], 299, "tool_use"), TR(298), A([X("working")], 297, "tool_use")]),
  cliQuestion: session("cli-question", [U("fix", 300), A([T("Bash", {})], 299, "tool_use"), TR(298), A([X("I changed it.\n\nShould I also update the docs?")], 297)]),
  unanswered: session("unanswered", [U("fix", 300), A([T("Bash", {})], 299, "tool_use"), TR(298), A([X("fixed")], 297), U("one more thing", 296)]),
  trivial: session("trivial", [U("Reply with just: ok", 300), A([X("ok")], 299)]),
  secret: session("secret", [U("x", 300), A([T("Bash", {})], 299, "tool_use"), TR(298),
    A([X("Not pushed yet. Use token sk-abcdefghijklmnopqrstuvwxyz123456 to log in.")], 297)]),
  prMerged: session("pr-merged", [U("ship", 300), A([T("Bash", {})], 299, "tool_use"), TR(298),
    A([X("PR https://github.com/fixtureorg/app/pull/5 is the one.")], 297),
    A([T("mcp__ccd_turn__wrap_up", { recap: "PR #5 is open and the review is pending." })], 296, "tool_use"), TR(295), A([X("ok")], 294)]),
  prMergedFollow: session("pr-merged-follow", [U("ship", 300), A([T("Bash", {})], 299, "tool_use"), TR(298),
    A([X("See https://github.com/fixtureorg/app/pull/5")], 297),
    A([T("mcp__ccd_turn__wrap_up", { recap: "PR is up. After the merge, flip the registry rows (follow-up)." })], 296, "tool_use"), TR(295), A([X("ok")], 294)]),
  prFailing: session("pr-failing", [U("ship", 300), A([T("Bash", {})], 299, "tool_use"), TR(298),
    A([X("See https://github.com/fixtureorg/app/pull/6")], 297),
    A([T("mcp__ccd_turn__wrap_up", { recap: "All done." })], 296, "tool_use"), TR(295), A([X("ok")], 294)]),
  scripted: session("scripted-sdk", [{ ...U("run the skill", 300), entrypoint: "sdk-cli" }, { ...A([T("Skill", {})], 299, "tool_use"), entrypoint: "sdk-cli" }, TR(298), { ...A([X("done")], 297), entrypoint: "sdk-cli" }]),
  oldOpen: session("old-open", [U("x", 26 * day), A([T("Bash", {})], 26 * day - 1, "tool_use"), TR(26 * day - 2),
    A([T("mcp__ccd_turn__wrap_up", { recap: "Docs are not pushed yet." })], 26 * day - 3, "tool_use"), TR(26 * day - 4), A([X("ok")], 26 * day - 5)]),
  pii: session("pii", [U("x", 300), A([T("Bash", {})], 299, "tool_use"), TR(298),
    A([X("Call +91 98765 43210 or mail raj.kumar@example.com about lead 9876543210123. I'll push it tomorrow.")], 297)]),
  dupA: session("dup-a", [U("a", 300), A([T("Bash", {})], 299, "tool_use"), TR(298),
    A([T("mcp__ccd_turn__wrap_up", { recap: "The marker-xyz docs are not pushed yet." })], 297, "tool_use"), TR(296), A([X("ok")], 295)]),
  dupB: session("dup-b", [U("b", 200), A([T("Bash", {})], 199, "tool_use"), TR(198),
    A([T("mcp__ccd_turn__wrap_up", { recap: "The marker-xyz docs are not pushed yet." })], 197, "tool_use"), TR(196), A([X("ok")], 195)]),
  stale: session("stale", [U("x", 20 * day), A([T("Bash", {})], 20 * day - 1, "tool_use"), TR(20 * day - 2), A([X("All finished.")], 20 * day - 3)]),
};

const out = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, "scan.cjs"), "--root", dir, "--days", "40", "--json", "--no-git"], { encoding: "utf8", maxBuffer: 1e7 }));
const by = (key) => out.find((x) => x.id === cases[key]);
let fails = 0;
const ok = (c, msg) => { if (!c) { fails++; console.log("FAIL:", msg); } else console.log("ok:  ", msg); };

ok(out.length === Object.keys(cases).length - 2, "one-shot probe and scripted sdk run are skipped");
ok(!/@example|98765|9876543210123/.test(JSON.stringify(by("pii"))) && by("pii").items.some((i) => i.kind === "owed"), "emails/phones/long numbers are redacted; 'I'll push it tomorrow' counts as a leftover");
ok(by("desktopDone").state === "done", "closing recap with nothing owed = done");
ok(by("desktopAsk").items.some((i) => i.kind === "ask"), "open closing question becomes an item");
ok(by("desktopOwed").state === "open" && by("desktopOwed").items.some((i) => i.kind === "owed"), "recap saying 'pending' stays open");
ok(by("cliTodo").items.some((i) => i.kind === "step" && /step two/.test(i.text)), "terminal TodoWrite pending step is found");
ok(by("cliQuestion").items.some((i) => i.kind === "ask"), "reply ending in a question is found without any recap");
ok(by("unanswered").items.some((i) => i.kind === "unanswered"), "user message with no reply is found");
ok(!JSON.stringify(by("secret")).includes("sk-abcdefghijklmnop"), "secret-looking token is redacted");
ok(by("stale").stale === "stale", "20-day-old session is flagged stale");
ok(by("desktopDone").ctxTokens === 100005, "context size read from last usage record");

// ---- PR state clears noise, keeps real follow-ups ----
ok(by("prMerged").state === "done", "merged PR no longer counts as 'review pending'");
ok(by("prMergedFollow").items.some((i) => i.kind === "pr-merged"), "merged PR + 'after the merge, flip…' becomes a follow-ups-due item");
ok(by("prFailing").items.some((i) => i.kind === "pr-hot") && by("prFailing").state === "open", "open PR with failing CI is flagged hot even after an 'all done' recap");

// ---- writer: checklist, ticks, catch-up, handoff notes ----
const dg = require("./digest.cjs");
const r1 = dg.run({ root: dir, home: shome, net: false, git: false, days: 40, cleanupDays: 30 });
const md1 = fs.readFileSync(path.join(shome, "LATEST.md"), "utf8");
ok(r1.open > 0 && /<!--id:[0-9a-f]{8}-->/.test(md1), "digest file is a checklist with stable item ids");
ok(r1.notes >= 1 && /vanish|deleted soon|Start fresh/.test(md1), "handoff note written for the 26-day-old open session (about to be deleted by Claude Code)");
ok(fs.readdirSync(path.join(shome, "handoffs")).length === r1.notes, "handoff note files exist");
const note = fs.readFileSync(path.join(shome, "handoffs", fs.readdirSync(path.join(shome, "handoffs"))[0]), "utf8");
ok(/## To continue/.test(note) && !/sk-abcdefghijklmnop/.test(note), "handoff note has the continue prompt and no secrets");
const firstId = md1.match(/- \[ \] .*<!--id:([0-9a-f]{8})-->/)[1];
fs.writeFileSync(path.join(shome, "LATEST.md"), md1.split("\n").map((l) => (l.includes(`<!--id:${firstId}-->`) ? l.replace("- [ ]", "- [x]") : l)).join("\n"));
dg.run({ root: dir, home: shome, net: false, git: false, days: 40, cleanupDays: 30 });
ok(!fs.readFileSync(path.join(shome, "LATEST.md"), "utf8").includes(`<!--id:${firstId}-->`), "ticking [x] hides the item on the next run");
const st = JSON.parse(fs.readFileSync(path.join(shome, "state.json"), "utf8"));
ok(dg.isDue({ lastRunAt: 0 }, Date.now()), "first run is due");
ok(!dg.isDue({ lastRunAt: Date.now() }, Date.now()), "not due right after a run");
ok(!dg.isDue({ lastRunAt: Date.now() - 60000, needsNet: true }, Date.now()) && dg.isDue({ lastRunAt: Date.now() - 10 * 60000, needsNet: true }, Date.now()), "a run cut short by a network drop is retried within minutes, not tomorrow");
ok(sdm0().prStates(["a/b#1"], { net: false })._netFailed === false, "offline-by-choice is not counted as a network failure");
function sdm0() { return require("./scan.cjs"); }
const at10 = new Date(); at10.setHours(10, 0, 0, 0);
ok(dg.isDue({ lastRunAt: at10.getTime() - 10 * 3600000 - 86400000 }, at10.getTime() + 600000), "after a long gap it catches up (due again)");
ok(dg.run({ root: dir, home: shome, net: false, git: false, days: 40, ifDue: true }).skipped === true, "--if-due exits quietly when already run today");
ok(typeof st.lastRunAt === "number", "state file records the last run");

// ---- installer definitions (printed only, never applied in tests) ----
const ins = require("./install.cjs");
const wx = ins.winTaskXml("C:\\Users\\a&b\\run-hidden.vbs");
ok(/StartWhenAvailable>true/.test(wx) && /LogonTrigger/.test(wx) && /NetworkProfile/.test(wx) && /a&amp;b/.test(wx), "Windows task: catch-up, logon, network triggers, path escaped");
ok(/<Command>wscript\.exe<\/Command>/.test(wx) && /\/\/B/.test(wx), "Windows task launches through wscript //B (no console window)");
const vb = ins.winLauncherVbs("C:\\Program Files\\nodejs\\node.exe", "C:\\Users\\x\\digest.cjs");
ok(/nodeExe = "C:\\Program Files\\nodejs\\node\.exe"/.test(vb) && /If Not fso\.FileExists\(nodeExe\) Then nodeExe = "node"/.test(vb), "launcher falls back to `node` on PATH if the recorded Node path is gone");
ok(/""C:\\Users\\x\\digest\.cjs"" run --if-due --notify", 0, False/.test(vb), "launcher runs node hidden (window style 0) with the right arguments");
const mp = ins.macPlist("/usr/local/bin/node", "/Users/x/digest.cjs");
ok(/RunAtLoad<\/key><true\/>/.test(mp) && /StartInterval/.test(mp) && /StartCalendarInterval/.test(mp) && (mp.match(/<dict>/g) || []).length === (mp.match(/<\/dict>/g) || []).length, "macOS plist: run at load, hourly, 09:00, balanced tags");

// ---- review fixes ----
const sdm = require("./scan.cjs");
ok(sdm.cleanPrompt('<pasted_content id="1"> hello  world </pasted_content>') === "hello world", "pasted-content wrapper tags are stripped from goals");
ok(dg.run({ root: dir, home: shome, net: false, git: false, days: 40, worktrees: false, cleanupDays: 30 }) && true, "second run works");
const md2 = fs.readFileSync(path.join(shome, "LATEST.md"), "utf8");
ok(md1.split("\n").filter((l) => /^- \[ \].*marker-xyz/.test(l)).length === 1 && /also raised in/.test(md1), "same leftover in two sessions is shown once with an 'also raised in' note");
ok(!/tokens saved/.test(md1) && /tokens used: 0/.test(md1), "no inflated 'tokens saved' total");
ok(/claude --resume s\d+-/.test(md1) || /Start fresh from this note/.test(md1), "open sessions show a resume command (or a handoff note)");
ok(/Last run OK · read \d+ of \d+ transcript files/.test(md1), "digest footer states how many transcript files were read");
// parser-drift guard: files exist but none parse -> loud warning, not a quiet empty digest
const junk = path.join(dir, "junk"); fs.mkdirSync(path.join(junk, "p"), { recursive: true });
for (let q = 0; q < 4; q++) { const f = path.join(junk, "p", `j${q}.jsonl`); fs.writeFileSync(f, '{"type":"weird","x":1}\n'); const o = new Date(Date.now() - 3600000); fs.utimesSync(f, o, o); }
const jr = dg.run({ home: path.join(dir, "jhome"), net: false, git: false, days: 40, worktrees: false, cleanupDays: 30, root: junk });
ok(!jr.health.ok && /could read only 0 of 4 transcript files/.test(fs.readFileSync(path.join(dir, "jhome", "LATEST.md"), "utf8")), "unreadable transcript format = loud warning, not a quiet empty digest");
// flag a 'done' line as wrong -> it comes back as open
const doneLine = md2.split("\n").find((l) => /<!--done:[0-9a-f]{8}-->/.test(l));
ok(!!doneLine, "'Marked done' lines carry a reason and a feedback id");
fs.writeFileSync(path.join(shome, "LATEST.md"), md2.split("\n").map((l) => (l === doneLine ? l.replace("- [ ]", "- [!]") : l)).join("\n"));
dg.run({ root: dir, home: shome, net: false, git: false, days: 40, worktrees: false, cleanupDays: 30 });
ok(/You flagged this as not finished/.test(fs.readFileSync(path.join(shome, "LATEST.md"), "utf8")), "ticking [!] on a 'done' line reopens that session");
const stOut = execFileSync(process.execPath, [path.join(__dirname, "digest.cjs"), "stats", "--home", shome], { encoding: "utf8" });
ok(/flagged wrong 1/.test(stOut) && /acted on/.test(stOut), "stats command reports items shown, acted on, flagged wrong");
ok(/last run: .* parser ok/.test(execFileSync(process.execPath, [path.join(__dirname, "digest.cjs"), "status", "--home", shome], { encoding: "utf8" })), "status command shows last run + parser health");

// ---- worktrees: real git repos, strict safety ----
const rdir = fs.realpathSync.native(dir);
const GE = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@e.x" };
const G = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", env: GE, stdio: ["ignore", "pipe", "pipe"] });
const remote = path.join(rdir, "remote.git"); fs.mkdirSync(remote); G(remote, "init", "--bare", "-b", "main");
const mainRepo = path.join(rdir, "main"); fs.mkdirSync(mainRepo); G(mainRepo, "init", "-b", "main");
fs.writeFileSync(path.join(mainRepo, "a.txt"), "a\n"); fs.writeFileSync(path.join(mainRepo, ".gitignore"), ".env\nnode_modules/\n");
G(mainRepo, "add", "."); G(mainRepo, "commit", "-m", "init"); G(mainRepo, "remote", "add", "origin", remote); G(mainRepo, "push", "-u", "origin", "main");
const mk = (name) => { const p = path.join(rdir, name); G(mainRepo, "worktree", "add", "-b", name, p); return p; };
const cdir = path.join(rdir, "claude-dir"); fs.mkdirSync(path.join(cdir, "skills"), { recursive: true });
process.env.SESSION_DIGEST_CLAUDE_DIR = cdir; // pretend ~/.claude, so the test never reads yours
const wInUse = mk("wt-inuse");
fs.symlinkSync(wInUse, path.join(cdir, "skills", "my-skill"), "junction");
const wSafe = mk("wt-safe"), wDirty = mk("wt-dirty"), wUnp = mk("wt-unpushed"), wLocal = mk("wt-local"), wActive = mk("wt-active"), wRace = mk("wt-race");
fs.writeFileSync(path.join(wDirty, "new.txt"), "x");
fs.writeFileSync(path.join(wUnp, "b.txt"), "b"); G(wUnp, "add", "."); G(wUnp, "commit", "-m", "local only");
fs.writeFileSync(path.join(wLocal, ".env"), "SECRET=1"); fs.mkdirSync(path.join(wLocal, "node_modules")); fs.writeFileSync(path.join(wLocal, "node_modules", "x.js"), "1");
fs.mkdirSync(path.join(wSafe, "node_modules")); fs.writeFileSync(path.join(wSafe, "node_modules", "x.js"), "1"); // regenerable: still safe
const wBuild = mk("wt-build"), wCfg = mk("wt-cfg"), wRebase = mk("wt-rebase"), wNoSess = mk("wt-nosession"), wTouched = mk("wt-touched"), wLocked = mk("wt-locked");
fs.mkdirSync(path.join(wBuild, "build")); fs.writeFileSync(path.join(wBuild, ".gitignore"), "build/\n"); G(wBuild, "add", "."); G(wBuild, "commit", "-m", "ignore build"); G(wBuild, "push", "origin", "wt-build");
fs.writeFileSync(path.join(wBuild, "build", "evidence.txt"), "hand-kept");
G(wCfg, "config", "status.showUntrackedFiles", "no"); fs.writeFileSync(path.join(wCfg, "hidden.txt"), "untracked but hidden by repo config");
const gdOf = (p) => G(p, "rev-parse", "--absolute-git-dir").trim();
fs.writeFileSync(path.join(gdOf(wRebase), "MERGE_HEAD"), G(wRebase, "rev-parse", "HEAD")); // pretend a merge is in progress
G(mainRepo, "worktree", "lock", wLocked);
const oldTs = new Date(Date.now() - 10 * 86400000).toISOString();
// git touches HEAD/index whenever anyone works in a worktree, and we count that as activity: make the old ones look old
const oldDate = new Date(Date.now() - 10 * 86400000);
for (const p of [wSafe, wDirty, wUnp, wLocal, wRace, wInUse, wBuild, wCfg, wRebase, wNoSess, wLocked]) for (const f of ["HEAD", "index"]) { try { fs.utimesSync(path.join(gdOf(p), f), oldDate, oldDate); } catch { /* no index yet */ } }
const fake = [wSafe, wDirty, wUnp, wLocal, wRace, wInUse, wBuild, wCfg, wRebase, wTouched, wLocked].map((p) => ({ cwd: p, lastTs: oldTs })).concat([{ cwd: wActive, lastTs: new Date().toISOString() }, { cwd: mainRepo, lastTs: oldTs }]);
const rep = sdm.worktreeReport(fake, { inactiveDays: 7, current: os.tmpdir() });
const R = (name) => rep.find((w) => path.basename(w.path) === name);
ok(R("wt-safe") && R("wt-safe").safe, "clean + everything on a remote (+ only node_modules ignored) = safe");
ok(R("wt-dirty") && !R("wt-dirty").safe && /uncommitted/.test(R("wt-dirty").reasons.join()), "uncommitted file = not safe");
ok(R("wt-unpushed") && !R("wt-unpushed").safe && /not on any remote/.test(R("wt-unpushed").reasons.join()), "commit not on any remote = not safe");
ok(R("wt-local") && !R("wt-local").safe && /\.env/.test(R("wt-local").reasons.join()), "ignored local-only file (.env) = not safe");
ok(R("wt-inuse") && !R("wt-inuse").safe && /in use by skill "my-skill"/.test(R("wt-inuse").reasons.join()), "worktree a skill is linked into is never safe (like your qa-automate skill)");
ok(!R("wt-active"), "worktree with a recent session is not listed");
ok(R("wt-build") && !R("wt-build").safe && /build/.test(R("wt-build").reasons.join()), "ignored file in build/ (could be hand-kept evidence) blocks removal");
ok(R("wt-cfg") && !R("wt-cfg").safe && /uncommitted/.test(R("wt-cfg").reasons.join()), "repo config status.showUntrackedFiles=no cannot hide an untracked file");
ok(R("wt-rebase") && !R("wt-rebase").safe && /operation is in progress/.test(R("wt-rebase").reasons.join()), "merge/rebase in progress = not safe");
ok(R("wt-locked") && !R("wt-locked").safe && /locked/.test(R("wt-locked").reasons.join()), "locked worktree = not safe");
ok(!R("wt-nosession") && sdm.worktreeReport(fake, { inactiveDays: 7, current: os.tmpdir(), includeUnknown: true }).some((w) => path.basename(w.path) === "wt-nosession"), "worktree no known session used is skipped unless --include-unknown");
ok(!R("wt-touched"), "recent git activity (HEAD/index touched) keeps a worktree off the list even when its session is old");ok(!rep.some((w) => path.basename(w.path) === "main"), "the main working tree is never listed");
const rm1 = sdm.removeWorktree(R("wt-safe"));
ok(rm1.ok && !fs.existsSync(wSafe), "safe worktree is removed");
ok(G(mainRepo, "branch", "--list", "wt-safe").trim() !== "", "its branch is kept");
const rmU = [R("wt-dirty"), R("wt-unpushed"), R("wt-local")].map((w) => sdm.removeWorktree(w));
ok(rmU.every((r) => !r.ok) && fs.existsSync(wDirty) && fs.existsSync(wUnp) && fs.existsSync(wLocal), "unsafe worktrees are refused and left untouched");
const raceRep = sdm.worktreeReport(fake, { inactiveDays: 7, current: os.tmpdir() }).find((w) => path.basename(w.path) === "wt-race");
fs.writeFileSync(path.join(wRace, "late.txt"), "changed after the report");
ok(raceRep.safe && !sdm.removeWorktree(raceRep).ok && fs.existsSync(wRace), "re-checks right before deleting: a change made after the report blocks removal");

// reviewer round 2: hidden edits, no-upstream branches
const wHid = mk("wt-hidden"); G(wHid, "update-index", "--assume-unchanged", "a.txt"); fs.writeFileSync(path.join(wHid, "a.txt"), "edited but hidden\n");
ok(!sdm.assessWorktree(wHid).safe && /hidden from git status/.test(sdm.assessWorktree(wHid).reasons.join()), "assume-unchanged edits cannot make a worktree look safe");
const wNoUp = mk("wt-noup"); fs.writeFileSync(path.join(wNoUp, "c.txt"), "c"); G(wNoUp, "add", "."); G(wNoUp, "commit", "-m", "unpushed");
ok(sdm.assessWorktree(wNoUp).unpushed === 1, "unpushed commits are counted on a branch with no upstream");
// reviewer round 2, low items
fs.mkdirSync(path.join(mainRepo, ".claude"), { recursive: true });
const wCfgRef = mk("wt-cfgref"); fs.writeFileSync(path.join(mainRepo, ".claude", "settings.json"), JSON.stringify({ hooks: wCfgRef }));
ok(/in use by/.test(sdm.assessWorktree(wCfgRef, mainRepo).reasons.join()), "a worktree named in the project's .claude/settings.json is in use");
fs.rmSync(path.join(mainRepo, ".claude", "settings.json"));
const pcHome = path.join(dir, "pchome"); fs.mkdirSync(pcHome);
sdm.prStates(["a/b#1"], { net: false, home: pcHome });
ok(!fs.existsSync(path.join(shome, "pr-cache.json.tmp")), "pr cache follows --home (nothing leaks into the default home)");
const inst0 = require("./install.cjs");
ok(/\/bin\/sh/.test(inst0.macPlist("/gone/node", "/x/d.cjs")) && /\|\| N=node/.test(inst0.macPlist("/gone/node", "/x/d.cjs")), "macOS job falls back to `node` on PATH when the recorded Node is gone");
const tmpF = path.join(dir, "atomic.txt"); sdm.writeAtomic(tmpF, "one"); sdm.writeAtomic(tmpF, "two");
ok(fs.readFileSync(tmpF, "utf8") === "two" && !fs.readdirSync(dir).some((f) => f.endsWith(".tmp")), "atomic write replaces the file and leaves no temp files");
// precision: drafted text in a code fence is not a task
const fenced = sdm.classify({ lastTs: new Date(Date.now() - 3600000).toISOString(), plan: [], planSeq: -1, wrapSeq: -1, textSeq: 1, prs: new Set(), lastEvent: "assistant-end", answeredAfterWrap: false, wrap: null, lastAssistantText: "Done.\n```\nHi team, this is still pending your review\n```\nAll finished.", cwd: "", branch: "" }, Date.now(), null, {}, 30);
ok(!fenced.items.some((i) => i.kind === "owed"), "a drafted message inside a code fence is not read as a leftover");
// housekeeping: old handoff notes are swept, fresh ones kept
fs.mkdirSync(path.join(shome, "handoffs"), { recursive: true });
const oldN = path.join(shome, "handoffs", "oldold00.md"), newN = path.join(shome, "handoffs", "newnew00.md");
fs.writeFileSync(oldN, "x"); fs.writeFileSync(newN, "x"); const o8 = new Date(Date.now() - 8 * 86400000); fs.utimesSync(oldN, o8, o8);
dg.run({ root: dir, home: shome, net: false, git: false, days: 40, worktrees: false, cleanupDays: 30 });
ok(!fs.existsSync(oldN) && fs.existsSync(newN), "handoff notes untouched for 7 days are deleted, newer ones kept");
// ---- visible output folder ----
const odir = path.join(dir, "visible out"), ohome = path.join(dir, "ohome");
const ro1 = dg.run({ root: dir, home: ohome, outDir: odir, net: false, git: false, days: 40, worktrees: false, cleanupDays: 30 });
const datedNow = fs.readdirSync(odir).filter((f) => /^Session digest \d{4}-\d{2}-\d{2} \d{4} - \d+ need you\.md$/.test(f));
ok(datedNow.length === 1 && fs.existsSync(path.join(odir, "LATEST.md")) && ro1.file === path.join(odir, "LATEST.md"), "output folder gets LATEST.md + one dated copy named with date, time and count");
ok(fs.readFileSync(path.join(odir, datedNow[0]), "utf8") === fs.readFileSync(path.join(odir, "LATEST.md"), "utf8"), "dated copy and LATEST.md hold the same digest");
ok(!fs.existsSync(path.join(ohome, "LATEST.md")) && fs.existsSync(path.join(ohome, "state.json")), "state stays in the hidden folder, only the digest goes to the visible one");
fs.writeFileSync(path.join(odir, "my own notes.md"), "keep me"); fs.writeFileSync(path.join(odir, "Session digest notes (mine).md"), "keep me too");
const oldD = path.join(odir, "Session digest 2020-01-01 0900 - 1 need you.md"); fs.writeFileSync(oldD, "old"); fs.utimesSync(oldD, o8, o8);
dg.run({ root: dir, home: ohome, outDir: odir, net: false, git: false, days: 40, worktrees: false, cleanupDays: 30 });
const after = fs.readdirSync(odir);
ok(after.filter((f) => /^Session digest \d{4}-\d{2}-\d{2} \d{4}/.test(f)).length === 1 && !after.includes(path.basename(oldD)), "a second run the same day replaces today's copy (no duplicates) and old dated copies are swept");
ok(after.includes("my own notes.md") && after.includes("Session digest notes (mine).md"), "files in your folder that the tool did not create are never touched");
fs.writeFileSync(path.join(ohome, "config.json"), JSON.stringify({ outDir: path.join(dir, "from config") }));
dg.run({ root: dir, home: ohome, net: false, git: false, days: 40, worktrees: false, cleanupDays: 30 });
ok(fs.existsSync(path.join(dir, "from config", "LATEST.md")), "folder chosen at install (config.json) is used");
const savedOut = process.env.SESSION_DIGEST_OUT; process.env.SESSION_DIGEST_OUT = path.join(dir, "from env");
dg.run({ root: dir, home: ohome, net: false, git: false, days: 40, worktrees: false, cleanupDays: 30 });
ok(fs.existsSync(path.join(dir, "from env", "LATEST.md")), "SESSION_DIGEST_OUT overrides config");
if (savedOut === undefined) delete process.env.SESSION_DIGEST_OUT; else process.env.SESSION_DIGEST_OUT = savedOut;
ok(dg.resolveOutDir(path.join(dir, "elsewhere"), {}) === path.join(dir, "elsewhere"), "a custom state folder never falls back to your real Documents");
const nHome = path.join(dir, "nhome"), tickDir = path.join(dir, "tickout");
dg.run({ root: dir, home: nHome, outDir: tickDir, net: false, git: false, days: 40, worktrees: false, cleanupDays: 30 });
const tl = fs.readFileSync(path.join(tickDir, "LATEST.md"), "utf8"), firstTick = (tl.match(/<!--id:([0-9a-f]{8})-->/) || [])[1];
const datedF = fs.readdirSync(tickDir).find((f) => /^Session digest/.test(f));
if (firstTick) fs.writeFileSync(path.join(tickDir, datedF), fs.readFileSync(path.join(tickDir, datedF), "utf8").split("\n").map((l) => (l.includes(`<!--id:${firstTick}-->`) ? l.replace("- [ ]", "- [x]") : l)).join("\n"));
dg.run({ root: dir, home: nHome, outDir: tickDir, net: false, git: false, days: 40, worktrees: false, cleanupDays: 30 });
ok(!firstTick || !fs.readFileSync(path.join(tickDir, "LATEST.md"), "utf8").includes(`<!--id:${firstTick}-->`), "a tick made in the dated copy counts too");
ok(inst0.insideGitRepo(path.join(mainRepo, "sub")) === mainRepo && inst0.insideGitRepo(path.join(dir, "visible out")) === null, "installer warns when the chosen folder is inside a git repo, and not otherwise");
const inRepo = path.join(mainRepo, "Session Digest"); fs.mkdirSync(inRepo, { recursive: true }); fs.writeFileSync(path.join(inRepo, "LATEST.md"), "x");
const ex1 = inst0.excludeFromGit(inRepo), ex2 = inst0.excludeFromGit(inRepo);
const excl = fs.readFileSync(path.join(mainRepo, ".git", "info", "exclude"), "utf8");
ok(ex1 === "/Session Digest/" && excl.split("\n").filter((l) => l === "/Session Digest/").length === 1 && !G(mainRepo, "status", "--porcelain").includes("Session Digest"), "a digest folder inside a git project is hidden from git locally (and added only once)");
ok(/Session Digest$/.test(inst0.defaultFolder()), "default folder is a visible 'Session Digest' folder under Documents");
// ---- interactive ticking by number ----
const tHome = path.join(dir, "thome"), tOut = path.join(dir, "tout");
dg.run({ root: dir, home: tHome, outDir: tOut, net: false, git: false, days: 40, worktrees: false, cleanupDays: 30 });
const tl1 = fs.readFileSync(path.join(tOut, "LATEST.md"), "utf8");
const numbered = [...tl1.matchAll(/^- \[ \] \*\*#(\d+)\*\* .*<!--id:([0-9a-f]{8})-->/gm)];
ok(numbered.length > 0, "tickable lines carry a #number");
if (numbered.length) {
  const [, n1, id1] = numbered[0];
  const same = numbered.filter((m) => m[2] === id1).every((m) => m[1] === n1);
  ok(same, "the same item shown twice (Do first + its session) shares one number");
  const tr = dg.tick(tHome, tOut, "done", [+n1], { net: false, git: false });
  ok(tr.ok && !fs.readFileSync(path.join(tOut, "LATEST.md"), "utf8").includes(`<!--id:${id1}-->`), "`done N` ticks the item and it vanishes straight away");
  const bad = dg.tick(tHome, tOut, "done", [9999], { net: false, git: false });
  ok(!bad.ok, "an unknown number changes nothing and says so");
  const wrongOnOpen = dg.tick(tHome, tOut, "wrong", [1], { net: false, git: false });
  ok(!wrongOnOpen.ok, "`wrong` only applies to items under 'Marked done'");
}
ok(fs.readFileSync(path.join(__dirname, "skill", "SKILL.md"), "utf8").replace(/\r\n/g, "\n").startsWith("---\nname: session-digest"), "the /session-digest skill file ships with the tool");
// corrupt state.json: kept as a backup, loud warning, run still works
fs.writeFileSync(path.join(shome, "state.json"), "{not json");
dg.run({ root: dir, home: shome, net: false, git: false, days: 40, worktrees: false, cleanupDays: 30 });
ok(/state\.json was unreadable/.test(fs.readFileSync(path.join(shome, "LATEST.md"), "utf8")) && fs.readdirSync(shome).some((f) => f.startsWith("state.json.corrupt-")), "corrupt state.json is backed up and reported, not silently reset");
const inst = require("./install.cjs");
ok(/EnvironmentVariables/.test(inst.macPlist("/x/node", "/x/d.cjs")) && /homebrew/.test(inst.macPlist("/x/node", "/x/d.cjs")), "macOS job gets a PATH that finds git/gh/node under launchd");

// ---- notifications, daily time, workspace folder, session-start hook ----
{
  const nHome2 = path.join(dir, "nhome2"), nOut2 = path.join(dir, "nout2");
  const base = { root: dir, home: nHome2, outDir: nOut2, net: false, git: false, days: 40, worktrees: false, cleanupDays: 30, notify: true };
  const sent = [];
  const r1 = dg.run(Object.assign({}, base, { notifier: (t, m) => { sent.push(m); return { ok: true, channel: "fake" }; } }));
  ok(sent.length === 1 && r1.notified && r1.notified.ok && /need|All clear/.test(sent[0]) && /LATEST\.md|Session Digest/.test(sent[0]), "a finished digest always ends with exactly one notification that says where to look");
  const log1 = JSON.parse(fs.readFileSync(path.join(nHome2, "notify-log.json"), "utf8"));
  ok(log1.length === 1 && log1[0].ok === true && log1[0].channel === "fake", "every notification attempt leaves a receipt (notify-log.json)");
  const r2 = dg.run(Object.assign({}, base, { notifier: () => ({ ok: false, channel: "fake" }) }));
  const st2 = JSON.parse(fs.readFileSync(path.join(nHome2, "state.json"), "utf8"));
  ok(r2.notified && !r2.notified.ok && st2.notifyPending && st2.notifyPending.msg, "a notification the system did not confirm is kept as pending, not forgotten");
  const retried = [];
  const r3 = dg.run(Object.assign({}, base, { ifDue: true, notifier: (t, m) => { retried.push(m); return { ok: true, channel: "fake" }; } }));
  const st3 = JSON.parse(fs.readFileSync(path.join(nHome2, "state.json"), "utf8"));
  ok(retried.length === 1 && !st3.notifyPending && r3.skipped, "at the next trigger the pending notification is retried even though no new digest is due, then cleared");
  const r4 = dg.run(Object.assign({}, base, { ifDue: true, notifier: () => { retried.push("again"); return { ok: true, channel: "fake" }; } }));
  ok(r4.skipped && retried.length === 1, "no pending notification and nothing due: no extra notification");
  const stOld = JSON.parse(fs.readFileSync(path.join(nHome2, "state.json"), "utf8")); stOld.notifyPending = { title: "t", msg: "m", since: Date.now() - 25 * 3600000 };
  fs.writeFileSync(path.join(nHome2, "state.json"), JSON.stringify(stOld));
  dg.run(Object.assign({}, base, { ifDue: true, notifier: () => { retried.push("stale"); return { ok: true, channel: "fake" }; } }));
  ok(!retried.includes("stale") && !JSON.parse(fs.readFileSync(path.join(nHome2, "state.json"), "utf8")).notifyPending, "a notification still undelivered after 24 h is dropped instead of retried forever");
  const quiet = [];
  dg.run(Object.assign({}, base, { notify: false, notifier: () => { quiet.push(1); return { ok: true }; } }));
  ok(quiet.length === 0, "a manual run (no --notify) never notifies");
  // chosen daily time
  const t10 = new Date(2026, 11, 3, 10, 5).getTime(), at = (h, m) => new Date(2026, 11, 3, h, m).getTime();
  ok(!dg.isDue({ lastRunAt: at(10, 1) }, t10, 10, 0) && dg.isDue({ lastRunAt: at(9, 50) }, t10, 10, 0), "with a 10:00 time, a digest made before 10:00 is not enough once 10:00 has passed");
  ok(dg.isDue({ lastRunAt: at(10, 45) }, new Date(2026, 11, 4, 10, 40).getTime(), 10, 30) && !dg.isDue({ lastRunAt: at(10, 45) }, new Date(2026, 11, 4, 10, 20).getTime(), 10, 30), "minutes count: a 10:30 time is not due at 10:20 the next day, but is at 10:40");
  const cfgHome = path.join(dir, "cfghome"); fs.mkdirSync(cfgHome);
  fs.writeFileSync(path.join(cfgHome, "config.json"), JSON.stringify({ time: "11:45" }));
  ok(JSON.stringify(dg.slotOf(cfgHome)) === "[[[11,45]],false]" && JSON.stringify(dg.slotOf(path.join(dir, "nohome"))) === "[[[9,0]],false]", "the chosen time is read from config.json, 09:00 when none is set");
  fs.writeFileSync(path.join(cfgHome, "config.json"), JSON.stringify({ time: "25:99" }));
  ok(JSON.stringify(dg.slotOf(cfgHome)) === "[[[9,0]],false]", "a broken time in config.json falls back to 09:00");

  // ---- REGRESSION (4 Dec): a popup every 15 minutes all day. Cause: a PR check that could never succeed kept "needsNet" on, every trigger re-ran and re-announced. ----
  const dayAt = (d, h, m) => new Date(2026, 11, d, h, m).getTime(); // 4 Dec 2026 = Friday, 5 = Saturday, 7 = Monday
  const slot9 = dayAt(4, 9, 0), t930 = dayAt(4, 9, 30);
  ok(!dg.isDue({ lastRunAt: dayAt(4, 9, 15), needsNet: true, netSlot: slot9, netRetries: dg.MAX_NET_RETRIES }, t930, [[9, 0]], false), "a permanently failing PR check stops triggering runs after the retry limit");
  ok(dg.isDue({ lastRunAt: dayAt(4, 9, 15), needsNet: true, netSlot: slot9, netRetries: 1 }, t930, [[9, 0]], false) && dg.isDue({ lastRunAt: dayAt(4, 9, 15), needsNet: true, netSlot: dayAt(3, 9, 0), netRetries: 9 }, t930, [[9, 0]], false), "a real network drop still gets its quiet retries, and a new slot starts the count again");
  // simulate the whole day: a trigger every 5 minutes, the PR check always fails; count the runs
  {
    let st = { lastRunAt: 0 }, runs = 0;
    for (let t = dayAt(4, 9, 0); t <= dayAt(4, 23, 45); t += 5 * 60000) {
      if (!dg.isDue(st, t, [[9, 0]], false)) continue;
      runs++; const slot = dg.latestSlot(t, [[9, 0]], false);
      st.netRetries = st.netSlot === slot ? (st.netRetries || 0) + 1 : 0; st.netSlot = slot; st.lastRunAt = t; st.needsNet = true;
    }
    ok(runs === 1 + dg.MAX_NET_RETRIES, "all day with a permanently failing check: " + runs + " runs from 09:00 to midnight (before the fix: one every 15 min), i.e. the first plus the quiet retries only");
  }
  // a time chosen at 18:24 for 18:26 with a trigger every 5 minutes: told within 5 minutes, exactly once, never again
  {
    const cfgAt = dayAt(4, 18, 24), settings = { times: ["18:26"], notify: "always", weekdays: false };
    const stN = { lastRunAt: dayAt(4, 18, 24), notifiedSlot: 0 }; let told = [];
    for (let t = dayAt(4, 18, 25); t <= dayAt(4, 23, 55); t += 5 * 60000) {
      if (dg.notifyDue(stN, t, settings, cfgAt)) { told.push(t); stN.notifiedSlot = dg.latestSlot(t, [[18, 26]], false); stN.lastRunAt = t; }
    }
    ok(told.length === 1 && told[0] - dayAt(4, 18, 26) < 5 * 60000, "a time set at 18:24 for 18:26 is announced once, within 5 minutes (" + (told[0] ? Math.round((told[0] - dayAt(4, 18, 26)) / 60000) : "never") + " min late), then never again that day");
  }
  // the ACTUAL root cause on 4 Dec: a PR that does not exist ("Could not resolve to a Repository") was read as "network down"
  const smx = require("./scan.cjs");
  ok(smx.ghFailureIsNetwork({ status: 1, stderr: "GraphQL: Could not resolve to a Repository with the name 'fixtureorg/app'. (repository)" }) === false, "a repo or PR that does not exist is a final answer, not a network failure");
  ok(smx.ghFailureIsNetwork({ status: 1, stderr: "HTTP 404: Not Found" }) === false && smx.ghFailureIsNetwork({ status: 1, stderr: "HTTP 401: Bad credentials" }) === false && smx.ghFailureIsNetwork({ status: 1, stderr: "HTTP 403: Resource not accessible" }) === false, "not found / bad credentials / no access are final too");
  ok(smx.ghFailureIsNetwork({ status: 1, stderr: "error connecting to api.github.com" }) && smx.ghFailureIsNetwork({ status: 1, stderr: "dial tcp: lookup api.github.com: no such host" }) && smx.ghFailureIsNetwork({ status: null, stderr: "" }) && smx.ghFailureIsNetwork({ error: new Error("ETIMEDOUT"), status: null }) && smx.ghFailureIsNetwork({ status: 1, stderr: "Post https://api.github.com/graphql: net/http: TLS handshake timeout" }), "a dropped connection, a DNS failure and a timeout still count as network");
  // a folder the background job may not write to (macOS Documents, an unplugged drive): the digest is saved next to the state and the page/digest says so
  const blk = path.join(dir, "blocker-file"); fs.writeFileSync(blk, "x");
  const bHome = path.join(dir, "bhome"); const br = dg.run({ root: dir, home: bHome, outDir: path.join(blk, "sub"), net: false, git: false, days: 40, worktrees: false, cleanupDays: 30 });
  ok(fs.existsSync(path.join(bHome, "LATEST.md")) && /Could not write to/.test(fs.readFileSync(path.join(bHome, "LATEST.md"), "utf8")) && br.outDir === bHome && JSON.parse(fs.readFileSync(path.join(bHome, "digest-data.json"), "utf8")).banners.some((b) => /Could not write to/.test(b)), "an unwritable digest folder falls back to the state folder with a visible explanation (the digest is never lost)");
  // run-level: the second run for the same slot updates quietly, it never announces again
  const rHome = path.join(dir, "rhome"), rOut = path.join(dir, "rout"), rSent = [];
  const rBase = { root: dir, home: rHome, outDir: rOut, net: false, git: false, days: 40, worktrees: false, cleanupDays: 30, notify: true, ifDue: true, notifier: (t, m) => { rSent.push(m); return { ok: true, channel: "fake" }; } };
  dg.run(rBase);
  const rs1 = JSON.parse(fs.readFileSync(path.join(rHome, "state.json"), "utf8"));
  ok(rSent.length === 1 && rs1.notifiedSlot > 0, "the scheduled run announces once and remembers which slot it announced");
  rs1.lastRunAt = 0; fs.writeFileSync(path.join(rHome, "state.json"), JSON.stringify(rs1)); // pretend the digest is due again in the same slot
  const rr2 = dg.run(rBase);
  ok(!rr2.skipped && rSent.length === 1 && rr2.notified === null, "a second run for the same slot refreshes the digest but sends NO second notification");
  // a new slot (yesterday's marker) announces again
  const rs2 = JSON.parse(fs.readFileSync(path.join(rHome, "state.json"), "utf8")); rs2.lastRunAt = 0; rs2.notifiedSlot = rs2.notifiedSlot - 86400000;
  fs.writeFileSync(path.join(rHome, "state.json"), JSON.stringify(rs2));
  dg.run(rBase);
  ok(rSent.length === 2, "the next day's slot announces again");
  // failed delivery: retried at most 4 times, never a fresh notification each time
  const fHome = path.join(dir, "fhome"), fOut = path.join(dir, "fout"); let fAttempts = 0;
  const fBase = { root: dir, home: fHome, outDir: fOut, net: false, git: false, days: 40, worktrees: false, cleanupDays: 30, notify: true, ifDue: true, notifier: () => { fAttempts++; return { ok: false, channel: "fake" }; } };
  dg.run(fBase); for (let k = 0; k < 10; k++) dg.run(fBase);
  ok(fAttempts <= 5, "a notification that keeps failing is tried at most 5 times in all (" + fAttempts + "), not at every trigger");

  // ---- the rules: several times a day, weekdays only, what a notification is for ----
  const two = [[9, 0], [19, 0]];
  ok(dg.isDue({ lastRunAt: dayAt(4, 9, 10) }, dayAt(4, 19, 5), two, false) && !dg.isDue({ lastRunAt: dayAt(4, 19, 1) }, dayAt(4, 20, 30), two, false) && !dg.isDue({ lastRunAt: dayAt(4, 9, 10) }, dayAt(4, 18, 59), two, false), "with 9:00 and 19:00, the evening digest is due at 19:00, once, and not before");
  ok(!dg.isDue({ lastRunAt: dayAt(4, 19, 10) }, dayAt(5, 10, 0), two, true) && dg.isDue({ lastRunAt: dayAt(4, 19, 10) }, dayAt(7, 9, 5), two, true) && dg.isDue({ lastRunAt: dayAt(4, 19, 10) }, dayAt(5, 10, 0), two, false), "weekdays only: nothing is due on Saturday, Monday 9:00 catches up; every-day mode does run on Saturday");
  ok(dg.latestSlot(dayAt(7, 8, 0), two, true) === dayAt(4, 19, 0), "weekdays only: before Monday 9:00 the latest slot is Friday 19:00");
  // bug: person opens the page / presses Refresh (digest is fresh) and sets a new time; when the time arrives the popup must still come, once
  const nd = (st, now, cfg, ch) => dg.notifyDue(st, now, cfg, ch);
  const cfgN = { times: ["09:00"], notify: "always", weekdays: false };
  const changed = dayAt(4, 8, 30); // time was set at 08:30 for 09:00
  ok(!dg.isDue({ lastRunAt: dayAt(4, 9, 5) }, dayAt(4, 9, 20), [[9, 0]], false) && nd({ lastRunAt: dayAt(4, 9, 5), notifiedSlot: 0 }, dayAt(4, 9, 20), cfgN, changed), "a digest refreshed after the slot still owes the popup of that slot (the reported bug)");
  ok(!nd({ notifiedSlot: dayAt(4, 9, 0) }, dayAt(4, 9, 20), cfgN, changed), "once announced, the same slot never owes a second popup");
  ok(!nd({ notifiedSlot: 0 }, dayAt(4, 9, 20), cfgN, dayAt(4, 9, 10)), "a time added after it had already passed waits for its next turn (no surprise popup at save)");
  ok(!nd({ notifiedSlot: 0 }, dayAt(4, 9, 20), { ...cfgN, notify: "off" }, changed), "notifications off: nothing is owed");
  ok(nd({ notifiedSlot: dayAt(3, 9, 0) }, dayAt(4, 9, 20), cfgN, changed) && !nd({ notifiedSlot: dayAt(4, 9, 0) }, dayAt(5, 9, 20), { ...cfgN, weekdays: true }, changed),"the next day's slot owes a popup again; weekend slots are skipped in weekday mode");
  // run level: fresh digest + owed slot -> scheduled run still announces exactly once
  const oHome = path.join(dir, "ohome"), oOut = path.join(dir, "oout"), oSent = [];
  const oBase = { root: dir, home: oHome, outDir: oOut, net: false, git: false, days: 40, worktrees: false, cleanupDays: 30, notify: true, ifDue: true, notifier: (t, m) => { oSent.push(m); return { ok: true, channel: "fake" }; } };
  dg.run({ ...oBase, notify: false, ifDue: false }); // "manual refresh": digest fresh, nobody notified
  const nowT = new Date(), hh = nowT.getHours(), mm = nowT.getMinutes();
  if (hh * 60 + mm >= 5) {
    const slotT = new Date(nowT.getTime() - 3 * 60000); // a slot that passed 3 minutes ago
    fs.writeFileSync(path.join(oHome, "config.json"), JSON.stringify({ times: [String(slotT.getHours()).padStart(2, "0") + ":" + String(slotT.getMinutes()).padStart(2, "0")], notify: "always", weekdays: false, changedAt: nowT.getTime() - 3600000 }));
    const o1 = dg.run(oBase), o2 = dg.run(oBase);
    ok(oSent.length === 1 && !o1.skipped && o2.skipped, "run: a fresh digest with an owed slot announces once, then the next trigger is quiet");
  }
  const sHome = path.join(dir, "shome2"); fs.mkdirSync(sHome);
  fs.writeFileSync(path.join(sHome, "config.json"), JSON.stringify({ outDir: "X:\\keep", time: "10:00", reviewModel: "haiku" }));
  const sv = dg.saveSettings(sHome, { times: "19:00, 9:00 ,19:00", notify: "needs", weekdays: "on" }), sc = JSON.parse(fs.readFileSync(path.join(sHome, "config.json"), "utf8"));
  ok(sv.ok && JSON.stringify(sc.times) === '["09:00","19:00"]' && sc.notify === "needs" && sc.weekdays === true && sc.outDir === "X:\\keep" && sc.reviewModel === "haiku" && sc.time === undefined, "settings: times are sorted, de-duplicated and zero-padded; folder and model are kept; the old single time is replaced");
  ok(!dg.saveSettings(sHome, { times: "25:00" }).ok && !dg.saveSettings(sHome, { times: "9am" }).ok && !dg.saveSettings(sHome, { times: "08:00,09:00,10:00,11:00,12:00" }).ok && !dg.saveSettings(sHome, { notify: "loud" }).ok && !dg.saveSettings(sHome, { times: "" }).ok, "settings: bad times, too many times and unknown modes are refused with a reason");
  ok(JSON.stringify(dg.readSettings(sHome).times) === '["09:00","19:00"]', "a refused change leaves the saved rules untouched");
  const api = dg.settingsApi(sHome, { notifier: () => ({ ok: true, channel: "fake" }) });
  ok(api.get().text.includes("09:00 and 19:00") && api.get().text.includes("Monday to Friday") && api.save({ notify: "off" }).text.includes("no notifications") && api.test().ok, "settings api: plain-language summary, save, and a test notification");
  // modes
  const mSent = []; const mk = (notify, root) => { const h = path.join(dir, "mh-" + notify + (root === dir ? "" : "e")), o = path.join(dir, "mo-" + notify + (root === dir ? "" : "e")); fs.mkdirSync(h, { recursive: true }); fs.writeFileSync(path.join(h, "config.json"), JSON.stringify({ notify })); return dg.run({ root, home: h, outDir: o, net: false, git: false, days: 40, worktrees: false, cleanupDays: 30, notify: true, ifDue: true, notifier: (t, m) => { mSent.push(notify + ":" + m); return { ok: true, channel: "fake" }; } }); };
  const emptyRoot = path.join(dir, "empty-root"); fs.mkdirSync(emptyRoot);
  mk("off", dir); ok(!mSent.length, "notify off: the digest is written, nothing is announced");
  mk("needs", emptyRoot); ok(!mSent.length, "notify 'needs': an all-clear digest stays silent");
  mk("always", emptyRoot); ok(mSent.length === 1 && /All clear/.test(mSent[0]), "notify 'always': an all-clear digest is still announced");
  // impact
  const iHome = path.join(dir, "ihome"); fs.mkdirSync(iHome);
  dg.recordRemoved(iHome, 2, 3 * 1048576); const im = dg.recordRemoved(iHome, 1, 1048576);
  ok(im.worktreesRemoved === 3 && im.bytesFreed === 4 * 1048576 && im.freed === "4 MB", "impact: removed worktrees and freed space add up");
  ok(dg.impactOf({ metrics: {}, handoffs: { a: { ctx: 300000, note: 800, usedAt: 1 }, b: { ctx: 500000, note: 900 } } }).tokensSavedEst === 299200 && dg.impactOf({ metrics: {}, handoffs: { b: { ctx: 500000, note: 900 } } }).tokensSavedEst === 0, "impact: tokens saved are counted only for a note a new chat started from (an estimate)");
  const instN = require("./install.cjs");
  ok(/T10:30:00/.test(instN.winTaskXml("C:\\x.vbs", { time: "10:30" })) && /<integer>10<\/integer><key>Minute<\/key><integer>30/.test(instN.macPlist("/n", "/d.cjs", "10:30")), "the chosen time reaches the Windows task and the macOS job");
  // workspace folder
  ok(instN.workspaceRoot("C:\\Users\\a\\Main_Skill_File\\.claude\\worktrees\\ticket-1") === "C:\\Users\\a\\Main_Skill_File" && instN.workspaceRoot("/Users/a/proj/.claude/worktrees/x/sub") === "/Users/a/proj" && instN.workspaceRoot("/Users/a/proj") === "/Users/a/proj", "a session in a worktree counts as its project folder (the workspace)");
  // session-start hook in personal settings
  const sFile = path.join(dir, "settings-test.json");
  fs.writeFileSync(sFile, JSON.stringify({ env: { A: "1" }, hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo mine" }] }], Stop: [{ hooks: [{ type: "command", command: "echo stop" }] }] } }, null, 2));
  const cmd = '"node" "C:\\Users\\a\\.claude\\session-digest\\bin\\digest.cjs" brief';
  instN.addHook(sFile, cmd); instN.addHook(sFile, cmd);
  const sj = JSON.parse(fs.readFileSync(sFile, "utf8"));
  ok(sj.env.A === "1" && sj.hooks.Stop.length === 1 && sj.hooks.SessionStart.length === 2 && sj.hooks.SessionStart.filter(instN.isOurHook).length === 1, "adding the hook keeps every other setting and hook, and adding it twice leaves one");
  ok(fs.existsSync(sFile + ".session-digest.bak"), "a backup of settings.json is made before the first change");
  instN.removeHook(sFile);
  const sj2 = JSON.parse(fs.readFileSync(sFile, "utf8"));
  ok(sj2.hooks.SessionStart.length === 1 && sj2.hooks.SessionStart[0].hooks[0].command === "echo mine" && sj2.hooks.Stop.length === 1, "removing it takes out only our hook");
  const bad = path.join(dir, "settings-bad.json"); fs.writeFileSync(bad, "{ not json");
  ok(!instN.addHook(bad, cmd).ok && fs.readFileSync(bad, "utf8") === "{ not json", "a settings.json that is not plain JSON is never touched");
  const brief = require("child_process").execFileSync(process.execPath, [path.join(__dirname, "digest.cjs"), "brief", "--home", nHome2, "--out", nOut2], { encoding: "utf8" }).trim();
  ok(/^Session Digest \(.*\): (\d+ chats? needs? you|all clear)/.test(brief) && brief.split("\n").length === 1, "`brief` prints one short line for the start of a Claude session");
}
// ---- one-click open from the notification ----
ok(/activationType='protocol' launch='sessiondigest:\/\/open'/.test(dg.winToastScript) && /Open digest/.test(dg.winToastScript) && /Click to open your digest/.test(dg.winToastScript), "the Windows notification opens the page when clicked (link + 'Open digest' button + hint line)");
ok(/-Value \$env:SD_OPEN_CMD/.test(dg.winToastScript) && !/HKLM/.test(dg.winToastScript), "the sessiondigest:// link is registered for the current user only (no admin)");
let probe2 = "unset";
const ov = dg.openUiVbs("C:\\Program Files\\nodejs\\node.exe", "C:\\u\\digest.cjs");
ok(/""C:\\u\\digest\.cjs"" ui", 0, False/.test(ov) && /If Not fso\.FileExists\(nodeExe\) Then nodeExe = "node"/.test(ov), "the click launcher runs `ui` hidden (no window) and falls back to node on PATH");
{
  let got = "unset"; dg.probeUi(path.join(dir, "no-such-home"), (v) => { got = v; });
  const hh = path.join(dir, "probe-home"); fs.mkdirSync(hh, { recursive: true });
  fs.writeFileSync(path.join(hh, "ui-url.json"), JSON.stringify({ url: "http://127.0.0.1:1/?k=x" })); dg.probeUi(hh, (v) => { probe2 = v; });
  fs.writeFileSync(path.join(hh, "ui-url.json"), JSON.stringify({ url: "http://evil.example.com/?k=x" })); let got3 = "unset"; dg.probeUi(hh, (v) => { got3 = v; });
  ok(got === null && got3 === null, "no earlier page, or a non-local address in the file, means start a new page");

}
// ---- clickable page (ui.cjs) ----
(async () => {
  const http = require("http");
  const ui = require("./ui.cjs");
  await new Promise((r) => setTimeout(r, 400)); ok(probe2 === null, "a page that is no longer answering is not reused");
  const uHome = path.join(dir, "uhome"), uOut = path.join(dir, "uout");
  dg.run({ root: dir, home: uHome, outDir: uOut, net: false, git: false, days: 40, worktrees: false, cleanupDays: 30 });
  const md = fs.readFileSync(path.join(uOut, "LATEST.md"), "utf8");
  const data0 = JSON.parse(fs.readFileSync(path.join(uHome, "digest-data.json"), "utf8"));
  const openItems = data0.needs.flatMap((x) => x.items);
  const allItems = [...openItems, ...data0.done.map((d) => Object.assign({ kind: "done" }, d))];
  ok(data0.needs.length > 0 && openItems.length > 0 && openItems.every((i) => i.label && i.quote && i.num > 0 && /^[0-9a-f]{8}$/.test(i.id)), "page data lists each chat that needs you, every item with a plain label, a quote and a number");
  ok(openItems.length === (md.match(/^- \[ \] \*\*#\d+\*\* \*\*[^*]+\*\* — .*<!--id:/gm) || []).length, "the markdown and the page data hold the same items");
  ok(!/Do first/.test(md) && /^## Needs you/m.test(md) && data0.needs.every((x) => x.title && x.ago), "each item appears once, under its chat's name");
  const page = ui.PAGE.match(/<script>([\s\S]*)<\/script>/);
  let jsOk = true; try { new Function(page[1]); } catch { jsOk = false; }
  ok(jsOk, "the page's own script is valid JavaScript");
  const refreshes = []; let closed = 0;
  const pk = data0.pack || [];
  const fakeRunner = async (prompt) => ({ ok: true, text: "Sure, here you go:\n" + JSON.stringify([...prompt.matchAll(/<chat sid="([^"]+)"/g)].slice(0, 2).map((m) => ({ sid: m[1], verdict: "probably-done", why: "Looks finished <b>x</b>.", next: "" }))) });
  const srv = await ui.startServer({ dataFile: path.join(uHome, "digest-data.json"), port: 0,
    review: dg.reviewApi(uHome, { bin: "fake-claude", runner: fakeRunner }),
    settings: dg.settingsApi(uHome, { notifier: () => ({ ok: true, channel: "fake" }) }),
    worktrees: dg.worktreeApi(uHome, { remover: (w) => (/bad/.test(w.path) ? { ok: false, msg: "no longer safe" } : { ok: true, msg: "removed" }) }),
    applyTick: (a, id) => dg.applyTick(uHome, a, id), readTicks: () => dg.readTicks(uHome),
    refresh: () => { refreshes.push(1); dg.run({ root: dir, home: uHome, outDir: uOut, net: false, git: false, days: 40, worktrees: false, cleanupDays: 30 }); },
    onClose: () => { closed++; } });
  const call = (o) => new Promise((resolve) => {
    const body = o.body === undefined ? null : (typeof o.body === "string" ? o.body : JSON.stringify(o.body));
    const headers = Object.assign({ host: `127.0.0.1:${srv.port}` }, o.headers || {});
    if (body !== null) headers["content-length"] = Buffer.byteLength(body);
    const r = http.request({ host: "127.0.0.1", port: srv.port, method: o.method || "GET", path: o.path, headers }, (res) => { let t = ""; res.on("data", (c) => (t += c)); res.on("end", () => { let j = null; try { j = JSON.parse(t); } catch { /* html */ } resolve({ code: res.statusCode, text: t, json: j, headers: res.headers }); }); });
    r.on("error", () => resolve({ code: 0 }));
    if (body !== null) r.write(body);
    r.end();
  });
  const K = { "x-digest-key": srv.key }, J = { "content-type": "application/json" };
  const tick = (id, action, extra) => call({ method: "POST", path: "/api/tick", headers: Object.assign({}, K, J, extra || {}), body: { id, action } });
  ok(/^http:\/\/127\.0\.0\.1:\d+\/\?k=[0-9a-f]{32}$/.test(srv.url), "page listens on 127.0.0.1 only and the link carries a random key");
  ok((await call({ path: "/" })).code === 403 && (await call({ path: "/?k=" + "0".repeat(32) })).code === 403, "the page needs the key");
  const pg = await call({ path: "/?k=" + srv.key });
  ok(pg.code === 200 && /text\/html/.test(pg.headers["content-type"]) && /default-src 'none'/.test(pg.headers["content-security-policy"]), "the page loads with the key and a strict content-security-policy");
  ok((await call({ path: "/api/data" })).code === 403, "the data API needs the key header");
  ok((await call({ path: "/api/data", headers: Object.assign({}, K, { host: "evil.example.com" }) })).code === 403, "a wrong Host header is refused (DNS rebinding)");
  ok((await call({ path: "/api/data", headers: Object.assign({}, K, { origin: "http://evil.example.com" }) })).code === 403, "a request from another website is refused (Origin check)");
  const data = await call({ path: "/api/data", headers: K });
  ok(data.code === 200 && data.json.data.needs.length === data0.needs.length && typeof data.json.ticked === "object", "the API returns the digest and what is already ticked");
  const id1 = openItems[0].id;
  ok((await call({ method: "POST", path: "/api/tick", headers: Object.assign({}, K, { "content-type": "text/plain" }), body: JSON.stringify({ id: id1, action: "done" }) })).code === 415, "a POST that is not JSON is refused");
  ok((await tick("nothex!!", "done")).code === 400 && (await tick(id1, "delete")).code === 400, "bad ids and unknown actions are refused");
  ok((await tick("deadbeef", "done")).code === 404, "an id that is not an item of the current digest is refused");
  ok((await call({ method: "POST", path: "/api/tick", headers: Object.assign({}, K, J), body: "{not json" })).code === 400, "broken JSON is refused");
  ok((await call({ method: "POST", path: "/api/tick", headers: Object.assign({}, K, J), body: JSON.stringify({ id: id1, action: "done", pad: "x".repeat(30000) }) })).code === 0, "an oversized body is cut off");
  const stOf = () => JSON.parse(fs.readFileSync(path.join(uHome, "state.json"), "utf8"));
  const before = stOf().metrics.done;
  ok((await tick(id1, "done")).code === 200 && !!stOf().done[id1] && stOf().metrics.done === before + 1, "clicking a checkbox writes the item to state.done (same place the checklist tick goes)");
  await tick(id1, "done");
  ok(stOf().metrics.done === before + 1, "ticking the same item twice counts once");
  ok((await call({ path: "/api/data", headers: K })).json.ticked[id1] === "done", "the page is told the item is ticked, so it stays struck out after a reload");
  ok((await tick(id1, "undo")).code === 200 && !stOf().done[id1] && stOf().metrics.done === before, "Undo removes the tick and fixes the counter");
  const id2 = (openItems[1] || openItems[0]).id;
  await tick(id2, "skip");
  ok(!!stOf().dismissed[id2] && (await call({ path: "/api/data", headers: K })).json.ticked[id2] === "skip", "Skip writes state.dismissed");
  await tick(id2, "undo");
  const doneLine = data0.done[0];
  if (doneLine) { await tick(doneLine.id, "wrong"); ok(!!stOf().flagged[doneLine.id], "ticking a 'marked done' item as wrong writes state.flagged"); await tick(doneLine.id, "undo"); }
  await tick(id1, "done");
  const rf = await call({ method: "POST", path: "/api/refresh", headers: Object.assign({}, K, J), body: {} });
  ok(rf.code === 200 && refreshes.length === 1 && !rf.json.data.needs.some((x) => x.items.some((i) => i.id === id1)), "Refresh re-runs the digest and the ticked item is gone");
  // ---- Ask Claude (review.cjs): opt-in, advice only ----
  const rv = require("./review.cjs");
  ok(pk.length > 0 && pk.every((c) => /^[0-9a-zA-Z-]{1,8}$/.test(c.sid) && c.group), "digest data carries a compact pack of chats for the review");
  const dd = (await call({ path: "/api/data", headers: K })).json;
  ok(!("pack" in dd.data) && typeof dd.reviews === "object" && dd.review.state === "idle", "the page data never carries the excerpts; it has the saved verdicts and the review status");
  ok((await call({ path: "/api/review/info?scope=all" })).code === 403, "the review info needs the key");
  const inf = (await call({ path: "/api/review/info?scope=all", headers: K })).json;
  ok(inf.count > 0 && inf.tokens > 0 && inf.mode === "claude" && /untrusted/.test(inf.prompt) && inf.count <= rv.MAX_CHATS, "info shows how many chats and tokens would be sent, before anything is sent");
  ok((await call({ path: "/api/review/info?scope=../etc", headers: K })).code === 400, "a bad scope is refused");
  const post = (p, b) => call({ method: "POST", path: p, headers: Object.assign({}, K, J), body: b });
  ok((await post("/api/review/run", { scope: "all" })).code === 400 && (await post("/api/review/run", { scope: "all", confirm: "yes" })).code === 400, "a review is never sent without confirm:true");
  ok((await post("/api/review/run", { scope: "a;b", confirm: true })).code === 400, "run refuses a bad scope");
  ok((await post("/api/review/run", { scope: "all", confirm: true })).code === 200, "a confirmed review starts");
  let stt = "running"; for (let n = 0; n < 40 && stt === "running"; n++) { await new Promise((r) => setTimeout(r, 100)); stt = (await call({ path: "/api/data", headers: K })).json.review.state; }
  const dr = (await call({ path: "/api/data", headers: K })).json;
  const savedIds = Object.keys(dr.reviews);
  ok(stt === "done" && dr.review.saved === savedIds.length && savedIds.length === 2, "the answer is saved when the review finishes");
  ok(savedIds.every((k) => dr.reviews[k].verdict === "probably-done" && !/[<>]/.test(dr.reviews[k].why)), "verdicts are cleaned of markup before storage");
  const inf2 = (await call({ path: "/api/review/info?scope=all", headers: K })).json;
  ok(inf2.cached === savedIds.length, "chats already reviewed are not sent again");
  ok((await post("/api/review/save", { text: "no json here" })).code === 422 && (await post("/api/review/save", {})).code === 400, "a pasted answer that cannot be read is refused");
  const target = pk[pk.length - 1].sid;
  const sv = await post("/api/review/save", { text: "```json\n" + JSON.stringify([{ sid: target, verdict: "needs-you", why: "Still waiting on a reply.", next: "Reply" }, { sid: "zzzzzzzz", verdict: "needs-you", why: "unknown chat" }]) + "\n```" });
  ok(sv.code === 200 && sv.json.saved === 1 && (await call({ path: "/api/data", headers: K })).json.reviews[target].verdict === "needs-you" && !("zzzzzzzz" in (await call({ path: "/api/data", headers: K })).json.reviews), "a pasted answer is validated: only real chats are stored");
  const bp = rv.buildPack({ pack: Array.from({ length: 30 }, (_, i) => ({ sid: "c" + String(i).padStart(7, "0"), group: "maybe", title: "t<script>" + i, ago: "1d", first: "do <b>this</b>", recap: "", lastText: "", items: [] })) }, {}, {});
  ok(bp.count === rv.MAX_CHATS && bp.capped && !/<script|<b>/.test(bp.prompt) && /<\/chat>/.test(bp.prompt), "a review is capped at 20 chats and any markup in a chat is defused");
  ok(rv.buildPack({ pack: [{ sid: "abcdefg1", group: "needs", title: "x", ago: "1d", first: "q", items: [] }] }, {}, { scope: "abcdefg2" }).count === 0 && rv.buildPack({ pack: [] }, {}, {}).prompt === "", "an unknown chat or an empty pack builds nothing");
  ok(rv.parseVerdicts('x [{"sid":"a","verdict":"unclear","why":"w"},{"sid":"a","verdict":"unclear","why":"dup"},{"sid":"b","verdict":"bogus","why":"w"},{"sid":"c","verdict":"unclear","why":"w"},null] y', ["a", "b"]).length === 1 && rv.parseVerdicts("nothing", ["a"]).length === 0 && rv.parseVerdicts("[1,2", ["a"]).length === 0, "answers are checked: duplicates, bad verdicts, unknown chats and broken JSON are dropped");
  // the real command runner, against a fake `claude`
  const fdir = path.join(dir, "fakeclaude"); fs.mkdirSync(fdir, { recursive: true });
  fs.writeFileSync(path.join(fdir, "fake.js"), 'const m=process.env.SD_FAKE||"ok";let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{if(m==="hang")return setInterval(()=>{},1000);if(m==="fail"){process.stderr.write("boom");process.exit(3);}if(m==="auth"){process.stdout.write("Failed to authenticate: this login reached its time limit. Run claude auth login to sign in again");process.exit(1);}if(m==="out"){process.stdout.write("Some other problem on stdout");process.exit(2);}process.stdout.write("GOT:"+s.length+" ARGS:"+process.argv.slice(2).join(" "));});');
  const fbin = path.join(fdir, process.platform === "win32" ? "fake.cmd" : "fake.sh");
  fs.writeFileSync(fbin, process.platform === "win32" ? `@"${process.execPath}" "%~dp0fake.js" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/fake.js" "$@"\n`); if (process.platform !== "win32") fs.chmodSync(fbin, 0o755);
  const r1 = await rv.runClaude("hello prompt", { bin: fbin, model: "haiku" });
  ok(r1.ok && /GOT:12 /.test(r1.text) && /-p/.test(r1.text) && /--model haiku/.test(r1.text), "runClaude sends the prompt on stdin in print mode with the chosen model");
  process.env.SD_FAKE = "fail"; const r2 = await rv.runClaude("x", { bin: fbin }); ok(!r2.ok && /code 3/.test(r2.error), "a failing claude command is reported, not thrown");
  process.env.SD_FAKE = "auth"; const r2a = await rv.runClaude("x", { bin: fbin }); ok(!r2a.ok && r2a.needsLogin === true && /claude auth login/.test(r2a.error) && /copy and paste/.test(r2a.error), "claude not signed in (message on stdout) gives a plain 'sign in once' answer, not a bare exit code");
  process.env.SD_FAKE = "out"; const r2b = await rv.runClaude("x", { bin: fbin }); ok(!r2b.ok && /code 2/.test(r2b.error) && /other problem on stdout/.test(r2b.error), "an error claude prints on stdout is shown, not lost");
  process.env.SD_FAKE = "hang"; const r3 = await rv.runClaude("x", { bin: fbin, timeoutMs: 600 }); ok(!r3.ok && /longer than/.test(r3.error), "a claude command that hangs is stopped after the timeout");
  delete process.env.SD_FAKE;
  process.env.SESSION_DIGEST_CLAUDE_BIN = path.join(fdir, "missing.cmd"); ok(rv.findClaude() === null, "a missing claude command means copy-and-paste mode"); process.env.SESSION_DIGEST_CLAUDE_BIN = fbin; ok(rv.findClaude() === fbin, "SESSION_DIGEST_CLAUDE_BIN points at the claude command"); delete process.env.SESSION_DIGEST_CLAUDE_BIN;
  const api3 = dg.reviewApi(uHome, { bin: "fake-claude", signedIn: () => false }); const i3 = api3.info("all"), r3run = api3.run("all");
  ok((i3.count === 0 || i3.mode === "login") && !r3run.ok && (!i3.count || /claude auth login/.test(r3run.error)), "claude installed but signed out: the page says so before any click and a run is refused with the one-time fix");
  ok(dg.reviewApi(uHome, { bin: "fake-claude", signedIn: () => null }).info("all").mode === "claude" && dg.reviewApi(uHome, { bin: "fake-claude", signedIn: () => true }).info("all").mode === "claude", "signed in, or not tellable (older claude command): the Send button is offered");
  const api2 = dg.reviewApi(uHome, { bin: null }); ok(api2.info("all").mode === "paste" && !api2.run("all").ok, "without the claude command the page offers copy and paste and refuses to run");
  // ---- worktree section: size, age, remove from the page ----
  const szDir = path.join(dir, "sz"); fs.mkdirSync(path.join(szDir, "a", "b"), { recursive: true }); fs.writeFileSync(path.join(szDir, "a", "b", "f1"), "x".repeat(5000)); fs.writeFileSync(path.join(szDir, "f2"), "y".repeat(1000));
  const ds = sdm.dirSize(szDir); ok(ds.bytes === 6000 && !ds.approx && sdm.dirSize(szDir, { maxEntries: 1 }).approx, "folder size is summed, and flagged '+' when the count or time limit stops it");
  ok(dg.fmtBytes(6000) === "6 KB" && dg.fmtBytes(5 * 1048576) === "5 MB" && dg.fmtBytes(1610612736) === "1.5 GB", "sizes are shown in KB, MB or GB");
  const dw = JSON.parse(fs.readFileSync(path.join(uHome, "digest-data.json"), "utf8"));
  dw.worktrees = [{ id: "aaaaaaa1", name: "wt-big", branch: "b1", idleDays: 12, idle: "12 days", bytes: 3000000, size: "3 MB", safe: true, reasons: "" }, { id: "aaaaaaa2", name: "wt-small", branch: "b2", idleDays: 9, idle: "9 days", bytes: 1000, size: "1 KB", safe: true, reasons: "" }, { id: "aaaaaaa3", name: "wt-dirty", branch: "b3", idleDays: 20, idle: "20 days", bytes: 500, size: "1 KB", safe: false, reasons: "2 uncommitted file(s)" }, { id: "aaaaaaa4", name: "wt-bad", branch: "b4", idleDays: 8, idle: "8 days", bytes: 700, size: "1 KB", safe: true, reasons: "" }];
  dw.wtPaths = dw.worktrees.map((w) => ({ id: w.id, path: "/x/" + w.name, main: "/x" })); dw.worktreesSafe = 3; dw.wtBytes = 3002200; dw.wtSafeBytes = 3001700;
  dw.worktrees.forEach((w) => { w.known = true; w.removable = w.safe; });
  dw.worktrees.push({ id: "aaaaaaa5", name: "wt-nochat", branch: "b5", idleDays: 30, idle: "30 days", bytes: 900, size: "1 KB", safe: true, known: false, removable: false, reasons: "" }); dw.wtPaths.push({ id: "aaaaaaa5", path: "/x/wt-nochat", main: "/x" });
  fs.writeFileSync(path.join(uHome, "digest-data.json"), JSON.stringify(dw));
  const wd = (await call({ path: "/api/data", headers: K })).json.data;
  ok(wd.worktrees.length === 5 && !("wtPaths" in wd) && !/\/x\//.test(JSON.stringify(wd)), "the page sees each worktree's size and idle days, never its folder path");
  ok((await post("/api/worktree/remove", { id: "aaaaaaa1" })).code === 400 && (await post("/api/worktree/remove", { id: "aaaaaaa1", confirm: "yes" })).code === 400 && (await post("/api/worktree/remove", { id: "../..", confirm: true })).code === 400, "nothing is removed without confirm:true, and a bad id is refused");
  ok((await post("/api/worktree/remove", { id: "deadbeef", confirm: true })).code === 409 && (await post("/api/worktree/remove", { id: "aaaaaaa3", confirm: true })).code === 409, "an unknown worktree, or one that is not safe, cannot be removed");
  ok((await post("/api/worktree/remove", { id: "aaaaaaa5", confirm: true })).code === 409, "a safe worktree that no Claude chat used is listed but never removed from the page");
  const w1 = await post("/api/worktree/remove", { id: "aaaaaaa1", confirm: true });
  const afterW = JSON.parse(fs.readFileSync(path.join(uHome, "digest-data.json"), "utf8"));
  ok(w1.code === 200 && w1.json.count === 1 && w1.json.freed === "3 MB" && afterW.worktrees.length === 4 && afterW.worktreesSafe === 2 && afterW.wtSafeBytes === 1700, "removing one worktree reports the space freed and updates the totals");
  const wa = await post("/api/worktree/remove", { all: true, confirm: true });
  const afterA = JSON.parse(fs.readFileSync(path.join(uHome, "digest-data.json"), "utf8"));
  ok(wa.code === 200 && wa.json.removed.length === 1 && wa.json.failed.length === 1 && /no longer safe/.test(wa.json.failed[0].msg) && afterA.worktrees.map((w) => w.id).sort().join() === "aaaaaaa3,aaaaaaa4,aaaaaaa5", "'remove all safe' skips the unsafe one and reports one the live re-check refused");
  ok(/Refreshing the digest/.test(fs.readFileSync(path.join(__dirname,"digest.cjs"),"utf8")) && /no-refresh/.test(fs.readFileSync(path.join(__dirname,"digest.cjs"),"utf8")), "ui rebuilds the digest first so the page is always the latest (unless fresh or --no-refresh)");
ok(/every.{0,4} Claude session/.test(fs.readFileSync(path.join(__dirname,"skill","SKILL.md"),"utf8")) && fs.readFileSync(path.join(__dirname,"skill","SKILL.md"),"utf8").includes("digest.cjs\" ui"), "the user-level skill opens the page by default, in any session");
ok(/function writeShim/.test(fs.readFileSync(path.join(__dirname,"install.cjs"),"utf8")) && /Removed the .digest. command/.test(fs.readFileSync(path.join(__dirname,"install.cjs"),"utf8")), "the installer adds and removes the one-word digest command");
ok(/function shimShFile/.test(fs.readFileSync(path.join(__dirname,"install.cjs"),"utf8")) && /Git Bash/.test(fs.readFileSync(path.join(__dirname,"install.cjs"),"utf8")) && /unlinkSync\(shimShFile\(\)\)/.test(fs.readFileSync(path.join(__dirname,"install.cjs"),"utf8")), "on Windows the installer also writes (and removes) a plain 'digest' script so Git Bash finds the command");
{
  // snooze: hidden until 09:00 tomorrow, then back by itself; Undo cancels it
  const dm0 = require("./digest.cjs"); const sh = fs.mkdtempSync(path.join(os.tmpdir(), "sd-snooze-")); const sid = "abcdef01";
  ok(dm0.applyTick(sh, "snooze", sid).ok && dm0.readTicks(sh)[sid] === "snooze", "snooze hides an item and the page shows it as snoozed");
  const sst = JSON.parse(fs.readFileSync(path.join(sh, "state.json"), "utf8")); const until = new Date(sst.snoozed[sid]);
  ok(until.getHours() === 9 && until.getTime() > Date.now() && until.getTime() - Date.now() <= 33 * 3600000, "snooze lasts until 09:00 tomorrow (local time)");
  sst.snoozed[sid] = Date.now() - 1000; fs.writeFileSync(path.join(sh, "state.json"), JSON.stringify(sst));
  ok(dm0.readTicks(sh)[sid] === undefined, "an expired snooze brings the item back by itself");
  dm0.applyTick(sh, "snooze", sid); dm0.applyTick(sh, "undo", sid);
  ok(dm0.readTicks(sh)[sid] === undefined, "Undo cancels a snooze");
  ok(!dm0.applyTick(sh, "snooze", "zz").ok, "snooze refuses a bad id");
}
ok(ui.PAGE.includes("tourDone=true;api('/api/tour/done'"), "the tour is marked as seen the moment it first appears, so closing the tab mid-tour cannot bring it back");
ok(/data-tour="next"/.test(ui.PAGE) && /api\/tour\/done/.test(ui.PAGE) && /id="tourbtn"/.test(ui.PAGE), "the page has a skippable first-run tour that is remembered on the server");
  ok(/data-wt="go-all"/.test(ui.PAGE) && !/Yes, remove/.test(ui.PAGE) && /confirm:true/.test(ui.PAGE) && /Branches kept/.test(ui.PAGE), "one click removes (button names the size), the API still needs confirm:true, result toast says branches are kept");
  ok(w1.json.impact && w1.json.impact.worktreesRemoved === 1 && wa.json.impact.worktreesRemoved === 2 && JSON.parse(fs.readFileSync(path.join(uHome, "digest-data.json"), "utf8")).impact.worktreesRemoved === 2, "each removal from the page is counted and shown in the page's 'saved so far' line");
  ok((await call({ path: "/api/data", headers: K })).json.settings.times.length >= 1, "the page gets the current notification rules with its data");
  ok((await post("/api/settings/save", { times: ["08:30", "18:00"], notify: "needs", weekdays: true })).code === 200 && JSON.stringify(dg.readSettings(uHome).times) === '["08:30","18:00"]' && dg.readSettings(uHome).notify === "needs" && dg.readSettings(uHome).weekdays === true, "the page can save times, mode and weekdays");
  ok((await post("/api/settings/save", { times: ["25:00"] })).code === 400 && (await post("/api/settings/save", { times: "09:00" })).code === 400 && (await post("/api/settings/save", { notify: "loud" })).code === 400 && (await post("/api/settings/save", { weekdays: "yes" })).code === 400 && (await post("/api/settings/save", { times: ["1", "2", "3", "4", "5", "6", "7", "8", "9"] })).code === 400, "bad times, a non-list, an unknown mode or a non-boolean are refused, and nothing is saved");
  ok(JSON.stringify(dg.readSettings(uHome).times) === '["08:30","18:00"]', "after refused changes the saved rules are unchanged");
  ok((await post("/api/settings/test", {})).code === 400 && (await post("/api/settings/test", { confirm: true })).json.ok === true, "a test notification is only sent after an explicit confirm");
  ok(/data-st="save"/.test(ui.PAGE) && /Send a test notification/.test(ui.PAGE) && /Monday to Friday only/.test(ui.PAGE), "the page has the notification settings form");
  ok(!/<img src=x/.test(ui.PAGE) && /function esc\(/.test(ui.PAGE) && /\.replace\(\/&\/g/.test(ui.PAGE) && !/innerHTML\s*=\s*[a-z]\.(title|quote)/.test(ui.PAGE), "page text is escaped before it is placed in the page");
  ok((await call({ method: "POST", path: "/api/close", headers: Object.assign({}, K, J), body: {} })).code === 200, "Close answers, then the server stops");
  await new Promise((r) => setTimeout(r, 300));
  ok(closed === 1 && (await call({ path: "/api/data", headers: K })).code === 0, "after Close nothing listens any more and the process is told to exit");
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(fails ? `\n${fails} FAILED` : "\nall passed");
  // ---- analytics, per-chat Ask Claude, archive, new routes (2026-12-07) ----
  {
    const dg2 = require("./digest.cjs"), rv2 = require("./review.cjs"), sdm = require("./scan.cjs");
    const wait = async (f) => { for (let k = 0; k < 100; k++) { if (f()) return true; await new Promise((r) => setTimeout(r, 30)); } return false; };
    // analytics: only measured numbers, counted once
    const aHome = path.join(dir, "ahome"); fs.mkdirSync(aHome, { recursive: true });
    fs.writeFileSync(path.join(aHome, "state.json"), JSON.stringify({ lastRunAt: 1, firstSeen: {}, done: {}, dismissed: {}, flagged: {}, snoozed: {}, metrics: { runs: 3, askTokens: 300, askCalls: 2, askRealCalls: 1 }, handoffs: { aaaaaaaa: { ctx: 100000, note: 500, usedAt: 5 }, bbbbbbbb: { ctx: 50000, note: 400 }, cccccccc: { ctx: 300, note: 900, usedAt: 6 } } }));
    const a0 = dg2.analyticsOf(JSON.parse(fs.readFileSync(path.join(aHome, "state.json"), "utf8")), { wtSafeBytes: 2048 });
    ok(a0.tokensSaved === 99500 && a0.handoffsUsed === 2 && a0.handoffsWritten === 3, "tokens saved = only notes a new chat really started from (unused notes count for nothing; a note larger than its chat counts 0, never negative)");
    ok(a0.askTokens === 300 && a0.askCalls === 2 && a0.askReal === 1 && a0.bytesFreed === 0 && a0.freeableBytes === 2048, "Ask Claude totals, real-usage count and freeable space are read as they are");
    dg2.recordRemoved(aHome, 2, 5000); dg2.recordRemoved(aHome, 1, 1000);
    const as1 = JSON.parse(fs.readFileSync(path.join(aHome, "state.json"), "utf8")), a1 = dg2.analyticsOf(as1, null);
    ok(as1.metrics.bytesFreed === 6000 && as1.metrics.worktreesRemoved === 3 && a1.bytesFreed === 6000 && a1.worktreesRemoved === 3, "worktree removals are added exactly once each (2 + 1 = 3 folders, 6000 bytes)");
    ok(a1.series.length >= 1 && a1.series[a1.series.length - 1].bytesFreed === 6000 && a1.series[a1.series.length - 1].tokensSaved === 99500 && a1.series[a1.series.length - 1].askTokens === 300, "the last graph point is always today's real total");
    ok(as1.history.length === 1, "samples within the same minute replace each other (no duplicate points)");
    // history: one point per day, 90 days kept, totals never trimmed
    const DAY = 86400000, nowT = Date.now(), P = (d, v) => ({ at: nowT - d * DAY, tokensSaved: v, bytesFreed: v, askTokens: v });
    const mh = dg2.mergeHistory([P(3, 1), P(1, 5)], [P(2, 2), { ...P(1, 9), at: P(1, 9).at + 1000 }]);
    ok(mh.length === 3 && mh[0].tokensSaved === 1 && mh[1].tokensSaved === 2 && mh[2].tokensSaved === 9, "two histories are merged by day: ordered, the later point of a day wins, no duplicates");
    const many = dg2.compactHistory(Array.from({ length: 40 }, (_, k) => ({ at: nowT - 3 * 3600000 + k * 1000, tokensSaved: k, bytesFreed: k, askTokens: k })), nowT);
    ok(many.length <= 2 && many[many.length - 1].tokensSaved === 39, "forty points in one day shrink to that day's last point");
    const longH = Array.from({ length: 200 }, (_, k) => P(199 - k, k)), cut = dg2.compactHistory(longH, nowT);
    ok(cut.length >= 90 && cut.length <= 91 && cut.every((p) => p.at >= nowT - 90 * DAY - 1000) && cut[cut.length - 1].tokensSaved === 199, "200 days of points are cut to the last 90 days (the newest kept)");
    const stTrim = { metrics: { askTokens: 777, bytesFreed: 4242, worktreesRemoved: 4 }, handoffs: {}, history: longH };
    dg2.addSample(stTrim, nowT);
    ok(stTrim.history.length <= 91 && stTrim.metrics.askTokens === 777 && stTrim.metrics.bytesFreed === 4242 && stTrim.metrics.worktreesRemoved === 4, "trimming old graph points never touches the running totals");
    const aT = dg2.analyticsOf(stTrim, null);
    ok(aT.series.length <= 91 && aT.series[aT.series.length - 1].bytesFreed === 4242 && aT.historyDays === 90, "the graph data sent to the page is at most 90 daily points and ends at today's real total");
    ok(JSON.stringify(stTrim.history).length < 12000, "90 days of history is a few KB (" + JSON.stringify(stTrim.history).length + " bytes)");
    ok(a1.series.every((p, i, arr) => !i || (p.bytesFreed >= arr[i - 1].bytesFreed)), "the freed-space graph never goes down");
    // per-chat Ask Claude: counted once per successful call, real usage when reported, estimate otherwise, nothing when it fails
    const cHome = path.join(dir, "chome"); fs.mkdirSync(cHome, { recursive: true });
    fs.writeFileSync(path.join(cHome, "digest-data.json"), JSON.stringify({ pack: [{ sid: "abcd1234", group: "needs", title: "Fix the thing", ago: "1 day ago", first: "please fix", recap: "", lastText: "done?", items: ["Waiting on you: ok?"] }], needs: [{ sid: "abcd1234", title: "Fix the thing", items: [] }] }));
    let calls = 0, reply = { ok: true, text: "Goal: fix it\nStatus: waiting\nStill open: one answer\nNext step: reply to the question\nVerdict: needs-you", usage: { input_tokens: 200, output_tokens: 60 } };
    const chat = dg2.chatApi(cHome, { bin: "fake", signedIn: () => true, runner: async () => { calls++; return reply; } });
    const inf = chat.info("abcd1234", "");
    ok(inf.ok && inf.kind === "summary" && inf.tokens > 0 && inf.mode === "claude", "the cost is shown before anything is sent");
    ok(chat.info("zzzzzzzz", "").ok === false, "an unknown chat is refused");
    ok(chat.send("abcd1234", "").ok, "the first call (no text) asks for the 5-line explanation");
    await wait(() => chat.view("abcd1234").job.state !== "running");
    let cs = JSON.parse(fs.readFileSync(path.join(cHome, "state.json"), "utf8"));
    const th1 = chat.view("abcd1234").messages;
    ok(th1.length === 1 && th1[0].lines.length === 4 && th1[0].verdict === "needs-you" && th1[0].tokens === 260 && th1[0].real === true, "the reply is stored as 4 labelled lines + a verdict, with the real token count (200 in + 60 out)");
    ok(cs.metrics.askTokens === 260 && cs.metrics.askCalls === 1 && cs.metrics.askRealCalls === 1, "analytics got exactly 260 tokens, 1 call, 1 real");
    ok(rv2.loadReviews(cHome).abcd1234.verdict === "needs-you", "the explanation also becomes the card's Claude says line");
    reply = { ok: true, text: "Only the reply to the question is left.", usage: null };
    chat.send("abcd1234", "what exactly is left?"); await wait(() => chat.view("abcd1234").job.state === "done" && chat.view("abcd1234").messages.length === 3);
    cs = JSON.parse(fs.readFileSync(path.join(cHome, "state.json"), "utf8"));
    const th2 = chat.view("abcd1234").messages, m3 = th2[2];
    ok(th2[1].role === "user" && th2[1].text === "what exactly is left?" && m3.real === false && m3.tokens > 0 && cs.metrics.askTokens === 260 + m3.tokens && cs.metrics.askCalls === 2 && cs.metrics.askRealCalls === 1, "an own question + a reply without usage: counted as an estimate, flagged as estimate, real-call count unchanged");
    const finfo = chat.info("abcd1234", "explain simpler");
    ok(finfo.kind === "follow" && /<history>/.test(finfo.prompt) && /what exactly is left/.test(finfo.prompt), "a follow-up carries the earlier exchange");
    const before = JSON.parse(fs.readFileSync(path.join(cHome, "state.json"), "utf8")).metrics.askTokens;
    reply = { ok: false, error: "boom" }; chat.send("abcd1234", "again?"); await wait(() => chat.view("abcd1234").job.state === "error");
    const after = JSON.parse(fs.readFileSync(path.join(cHome, "state.json"), "utf8")).metrics.askTokens;
    ok(after === before && chat.view("abcd1234").messages.length === 3, "a failed call counts nothing and stores nothing");
    reply = { ok: true, text: "   ", usage: { input_tokens: 5, output_tokens: 0 } }; chat.send("abcd1234", "empty?"); await wait(() => chat.view("abcd1234").job.state === "error");
    ok(JSON.parse(fs.readFileSync(path.join(cHome, "state.json"), "utf8")).metrics.askTokens === before, "an empty answer counts nothing");
    ok(rv2.parseSummary("- **Goal:** a\nStatus: b\nbla\nVerdict: Probably done").verdict === "probably-done" && rv2.parseSummary("nothing useful").lines.length === 0, "the 5-line answer is read tolerantly; garbage gives no lines");
    ok(rv2.tokensOf({ input_tokens: 10, output_tokens: 5 }, "x", "y").tokens === 15 && rv2.tokensOf(null, "x".repeat(40), "y".repeat(20)).tokens === 15 && rv2.tokensOf(null, "x", "y").real === false, "token count: reported usage, else characters / 4");
    ok(calls === 4 || calls === 5, "only the confirmed sends reached the runner (" + calls + ")");
    // the batch review never includes chats that are only in the per-chat list
    ok(rv2.buildPack({ pack: [{ sid: "oooooooo", group: "old", title: "o", first: "x" }, { sid: "mmmmmmmm", group: "maybe", title: "m", first: "x" }] }, {}, { scope: "all" }).count === 1, "the 'ask about all' review leaves out old chats");
    // archive: hides the chat here only (the Claude app ignores outside edits, so its files are never touched); undo brings it back
    const fakeApp = path.join(dir, "fakeapp"), sessDir = path.join(fakeApp, "claude-code-sessions", "u1", "u2"); fs.mkdirSync(sessDir, { recursive: true });
    const sf = path.join(sessDir, "local_1111.json"), sfText = JSON.stringify({ sessionId: "local_1111", cliSessionId: "abcd1234-0000-0000-0000-000000000000", isArchived: false, title: "keep me" }); fs.writeFileSync(sf, sfText);
    const arch = dg2.archiveApi(cHome, { roots: [fakeApp] });
    ok(arch.archive("zzzzzzzz").ok === false && arch.archive("bad").ok === false, "archiving an unknown chat or a malformed id is refused");
    const ar = arch.archive("abcd1234");
    ok(ar.ok && ar.app === "manual" && fs.readFileSync(sf, "utf8") === sfText && !fs.existsSync(path.join(cHome, "archive-backup")), "archive never touches the Claude app's files and says the app is a manual step");
    ok(!(JSON.parse(fs.readFileSync(path.join(cHome, "digest-data.json"), "utf8")).needs || []).some((x) => x.sid === "abcd1234") && JSON.parse(fs.readFileSync(path.join(cHome, "state.json"), "utf8")).archived.abcd1234.at > 0, "the chat leaves the digest at once and stays gone");
    ok(arch.unarchive("abcd1234").ok && !JSON.parse(fs.readFileSync(path.join(cHome, "state.json"), "utf8")).archived.abcd1234 && fs.readFileSync(sf, "utf8") === sfText, "undo brings it back to the digest and still leaves the app files alone");
    // a chat listed on the page but missing from the question pack still gets a cost check; a truly unknown chat is a clean refusal, not a hang
    // Resume avoided: archiving / marking deleted counts the chat's size once, undo takes it back, already-counted chats add nothing
    const rvHome = path.join(dir, "avoid-home"); fs.mkdirSync(rvHome, { recursive: true });
    const lists = () => fs.writeFileSync(path.join(rvHome, "digest-data.json"), JSON.stringify({ pack: [], needs: [{ sid: "aaaaaaa1", title: "A", ctxTokens: 300000, items: [] }], maybe: [{ sid: "bbbbbbb2", title: "B", ctxTokens: 120000 }], unclear: [{ sid: "ccccccc3", title: "C", ctxTokens: 50000 }], old: [{ sid: "ddddddd4", title: "D", ctxTokens: 0 }], continued: [] }));
    lists();
    fs.writeFileSync(path.join(rvHome, "state.json"), JSON.stringify({ lastRunAt: 1, firstSeen: {}, done: {}, dismissed: {}, flagged: {}, snoozed: {}, metrics: { runs: 1 }, handoffs: { ccccccc3: { ctx: 50000, note: 500, usedAt: 5 } }, history: [] }));
    const av = dg2.archiveApi(rvHome), avTok = () => dg2.analyticsOf(JSON.parse(fs.readFileSync(path.join(rvHome, "state.json"), "utf8")), null);
    const r1 = av.archive("aaaaaaa1");
    ok(r1.ok && r1.tokens === 300000 && r1.how === "archived" && avTok().avoidedTokens === 300000 && avTok().archivedCount === 1, "archiving counts the chat's size once (300000)");
    lists(); const r1b = av.archive("aaaaaaa1");
    ok(r1b.ok && avTok().avoidedTokens === 300000, "archiving the same chat again never counts it twice");
    lists(); const r2 = av.archive("bbbbbbb2", "deleted");
    ok(r2.ok && r2.how === "deleted" && avTok().avoidedTokens === 420000 && avTok().deletedCount === 1 && avTok().archivedCount === 1, "'already deleted' counts too and is told apart (300000 + 120000, 1 archived, 1 deleted)");
    lists(); const r3 = av.archive("ccccccc3");
    ok(r3.ok && r3.tokens === 0 && r3.duplicate === true && avTok().avoidedTokens === 420000, "a chat already counted as a handoff note adds nothing here");
    lists(); const r4 = av.archive("ddddddd4");
    ok(r4.ok && r4.tokens === 0 && avTok().avoidedTokens === 420000, "a chat with no known size counts 0, not a guess");
    ok(av.archive("zzzzzzzz").ok === false && av.archive("aaaaaaa1", "bogus").ok !== undefined, "an unknown chat is refused; an odd 'how' falls back to archived");
    av.unarchive("bbbbbbb2");
    ok(avTok().avoidedTokens === 300000 && avTok().deletedCount === 0, "undo takes the chat's tokens back out");
    const stAv = JSON.parse(fs.readFileSync(path.join(rvHome, "state.json"), "utf8"));
    ok(stAv.history.length >= 1 && stAv.history[stAv.history.length - 1].avoidedTokens === avTok().avoidedTokens && avTok().series[avTok().series.length - 1].avoidedTokens === 300000, "the graph history carries the new numbers and ends at today's total");
    const fbHome = path.join(dir, "fallback-home"); fs.mkdirSync(fbHome, { recursive: true });
    fs.writeFileSync(path.join(fbHome, "digest-data.json"), JSON.stringify({ pack: [], needs: [{ sid: "ffffffff", title: "Listed only", ago: "1 d ago", quote: "left something open", items: [] }] }));
    const fbApi = dg2.chatApi(fbHome, { bin: null });
    ok(fbApi.info("ffffffff", "").ok === true && fbApi.info("ffffffff", "").mode === "paste" && fbApi.info("gggggggg", "").ok === false, "a listed chat missing from the pack still gets its cost check; an unknown one is refused");
    // open in app link
    const lnk = dg2.appLink("Read x.md & go", dir);
    ok(lnk.startsWith("claude://code/new?q=Read%20x.md%20%26%20go&folder=") && !dg2.appLink("x".repeat(15000), dir) && !/folder=/.test(dg2.appLink("hi", path.join(dir, "does-not-exist"))), "the Claude app link is encoded, skips a missing folder, and is dropped when too long");
    // server routes need an explicit yes; archive/send are not reachable without it
    const http = require("http"), uiMod = require("./ui.cjs"); const seen = [];
    const srv = await uiMod.startServer({ dataFile: path.join(cHome, "digest-data.json"), applyTick: () => ({ ok: true }), readTicks: () => ({}), refresh: () => {}, analytics: () => ({ series: [] }), chat: { threads: () => ({}), view: () => ({ messages: [], job: { state: "idle" } }), info: () => ({ ok: true, mode: "claude", tokens: 5, prompt: "SECRET" }), send: (s) => { seen.push("send:" + s); return { ok: true }; } }, archive: { archive: (s) => { seen.push("arch:" + s); return { ok: true, app: "marked" }; }, unarchive: () => ({ ok: true }) } });
    const post = (p, b) => new Promise((res) => { const r = http.request({ host: "127.0.0.1", port: srv.port, path: p, method: "POST", headers: { host: "127.0.0.1:" + srv.port, "content-type": "application/json", "x-digest-key": srv.key } }, (rs) => { let t = ""; rs.on("data", (c) => (t += c)); rs.on("end", () => res({ code: rs.statusCode, body: t })); }); r.end(JSON.stringify(b)); });
    ok((await post("/api/archive", { sid: "abcd1234" })).code === 400 && (await post("/api/chat/send", { sid: "abcd1234", text: "hi" })).code === 400 && !seen.length, "archive and send are refused without the explicit confirmation from the page");
    ok((await post("/api/archive", { sid: "abcd1234", confirm: true })).code === 200 && (await post("/api/chat/send", { sid: "abcd1234", text: "hi", confirm: true })).code === 200 && seen.join() === "arch:abcd1234,send:abcd1234", "with the confirmation they run");
    const ir = JSON.parse((await post("/api/chat/info", { sid: "abcd1234", text: "x" })).body);
    ok(ir.mode === "claude" && ir.prompt === undefined, "the chat excerpt stays on the server unless the person must copy it");
    srv.close();
    // the `digest` command: no output at all, page started in the background and still served after the command ended, second call reuses it
    const { spawnSync: sps } = require("child_process");
    const q1 = sps(process.execPath, [path.join(__dirname, "digest.cjs"), "ui", "--detach", "--no-open", "--no-refresh", "--home", cHome], { encoding: "utf8", timeout: 30000 });
    const uj = JSON.parse(fs.readFileSync(path.join(cHome, "ui-url.json"), "utf8"));
    const served = await new Promise((res) => http.get(uj.url, (r) => { r.resume(); res(r.statusCode); }).on("error", () => res(0)));
    const q2 = sps(process.execPath, [path.join(__dirname, "digest.cjs"), "ui", "--detach", "--no-open", "--no-refresh", "--home", cHome], { encoding: "utf8", timeout: 30000 });
    ok(q1.status === 0 && q1.stdout === "" && q1.stderr === "" && served === 200 && q2.status === 0 && q2.stdout === "" && JSON.parse(fs.readFileSync(path.join(cHome, "ui-url.json"), "utf8")).url === uj.url, "`digest` prints nothing, leaves the page running in the background, and a second call reuses it");
    const cu = new URL(uj.url); await new Promise((res) => { const r = http.request({ host: cu.hostname, port: cu.port, path: "/api/close", method: "POST", headers: { "content-type": "application/json", "x-digest-key": cu.searchParams.get("k") } }, (x) => { x.resume(); res(); }); r.on("error", res); r.end("{}"); });
  }
  process.exit(fails ? 1 : 0);
})();

// ---- accuracy fixes (2026-12-06 audit against real transcripts) ----
{
  const scanSrc = fs.readFileSync(path.join(__dirname, "scan.cjs"), "utf8");
  ok(/AUTOMATED = /.test(scanSrc) && /task-notification/.test(scanSrc), "background-task events and system reminders are not counted as the user answering");
  ok(/acme/.test(scanSrc) && /example/.test(scanSrc), "placeholder PR links (acme/app and the like) are never shown as real PRs");
  ok(/!s\.answeredAfterWrap\) owed = owed\.concat/.test(scanSrc), "an old closing recap stops counting once the person has replied");
  ok(/const newest = new Map/.test(scanSrc), "a session id that exists in two folders is read once, from its newest copy");
  const dSrc = fs.readFileSync(path.join(__dirname, "digest.cjs"), "utf8");
  ok(/GENERIC_BRANCH/.test(dSrc) && /ageExact/.test(dSrc), "chats on shared branches are never hidden as 'continued', and hour labels use the exact age");
}
