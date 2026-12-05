#!/usr/bin/env node
/* session-digest scan — read-only. Zero dependencies, zero tokens.
 * Reads Claude Code session transcripts (~/.claude/projects/<proj>/<id>.jsonl, same layout on
 * Windows/macOS/Linux) and lists what each session left open.
 *   node scan.cjs [--days 30] [--project <substr>] [--json] [--no-git] [--no-net] [--idle-min 2] [--root <dir>]
 * Only network use: `gh pr view` for PRs a session mentioned (cached; skipped with --no-net).
 * Snippets are short and redacted. */
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const SD_HOME = process.env.SESSION_DIGEST_HOME || path.join(os.homedir(), ".claude", "session-digest");
const TAIL_BYTES = 3 * 1024 * 1024;
const HEAD_BYTES = 96 * 1024;
const STALE_DAYS = 10;
const BIG_CONTEXT = 150000;

// ---------- helpers ----------
const REDACT_CREDS = /(?:[a-z][a-z0-9+.-]*:\/\/)?[^\s/:@"']+:[^\s/@"']+@(?=[\w.-]+)/gi; // user:pass@host in URLs and connection strings
const REDACT = /(-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_\w{20,}|xox[abprs]-[\w-]+|Bearer\s+[\w.~+/=-]{16,}|Basic\s+[A-Za-z0-9+/=]{8,}|eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}|\b[A-Fa-f0-9]{32,}\b|"?[\w-]*(?:password|passwd|secret|token|api[_-]?key|private[_-]?key)[\w-]*"?\s*[:=]\s*"?[^\s",}]+)/gi;
const REDACT_PII = /([\w.+-]+@[\w-]+(?:\.[\w-]+)+|\+\d[\d\s-]{8,}\d|\b\d{10,}\b)/g; // emails, +phone numbers, 10+ digit numbers
const redact = (s) => String(s || "").replace(REDACT_CREDS, "[redacted]@").replace(REDACT, "[redacted]").replace(REDACT_PII, "[pii]");
/** A first prompt is often a pasted blob: drop the wrapper tags so goals and titles read cleanly. */
const cleanPrompt = (t) => String(t || "").replace(/<\/?(?:pasted_content|system-reminder|command-[\w-]+)[^>]*>/gi, " ").replace(/\s+/g, " ").trim();
const clip = (s, n) => {
  s = redact(s).replace(/\s+/g, " ").trim();
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
};
const safeParse = (l) => { try { return JSON.parse(l); } catch { return null; } };
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return d; } };
/** Write via temp file + rename so a crash or a racing run can never leave a truncated file. Owner-only permissions. */
function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  // Windows: rename fails with EPERM/EBUSY while an editor or antivirus holds the target; retry briefly, then clean up and give up
  for (let a = 0; ; a++) {
    try { fs.renameSync(tmp, file); return; }
    catch (e) {
      if (a >= 5 || !["EPERM", "EBUSY", "EACCES"].includes(e.code)) { try { fs.unlinkSync(tmp); } catch { /* gone */ } throw e; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
}

/** Claude Code deletes transcripts older than cleanupPeriodDays (default 30) at startup. */
function cleanupDays() {
  const s = readJson(path.join(os.homedir(), ".claude", "settings.json"), {});
  return Number.isFinite(s.cleanupPeriodDays) && s.cleanupPeriodDays >= 1 ? s.cleanupPeriodDays : 30;
}

const bytesPartial = (size) => size > TAIL_BYTES + HEAD_BYTES; // only head + tail of such a file is read
function readParts(file, size) {
  const fd = fs.openSync(file, "r");
  try {
    if (size <= TAIL_BYTES + HEAD_BYTES) {
      const b = Buffer.alloc(size);
      fs.readSync(fd, b, 0, size, 0);
      return { head: b.toString("utf8"), tail: "", whole: true };
    }
    const hb = Buffer.alloc(HEAD_BYTES);
    fs.readSync(fd, hb, 0, HEAD_BYTES, 0);
    const tb = Buffer.alloc(TAIL_BYTES);
    fs.readSync(fd, tb, 0, TAIL_BYTES, size - TAIL_BYTES);
    let tail = tb.toString("utf8");
    tail = tail.slice(tail.indexOf("\n") + 1); // drop the partial first line
    let head = hb.toString("utf8");
    head = head.slice(0, head.lastIndexOf("\n"));
    return { head, tail, whole: false };
  } finally { fs.closeSync(fd); }
}

const textOf = (c) => {
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c.map((b) => (b.type === "text" ? b.text : b.type === "tool_result" ? (typeof b.content === "string" ? b.content : Array.isArray(b.content) ? b.content.map((x) => x.text || "").join(" ") : "") : "")).join(" ");
};
// text the harness injects as a "user" turn (background-task events, system reminders, slash-command wrappers) is not the person answering
const AUTOMATED = /^\s*(?:<task-notification|<system-reminder|<command-(?:name|message|args)|<local-command|\[SYSTEM NOTIFICATION|Caveat: The messages below)/;
const isUserText = (e) => {
  if (e.type !== "user" || !e.message) return false;
  const c = e.message.content;
  if (typeof c === "string") return c.trim().length > 0 && !AUTOMATED.test(c);
  return Array.isArray(c) && c.some((b) => b.type === "text" && b.text && b.text.trim() && !AUTOMATED.test(b.text));
};
const PR_RE = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g;
const addPrs = (set, text) => { for (const m of String(text).matchAll(PR_RE)) if (!/^(?:owner|acme|example|your-?org|my-?org|org|user)\//i.test(m[1])) set.add(m[1] + "#" + m[2]); };

// ---------- task-list simulation (update_plan / TodoWrite) ----------
function applyPlan(state, name, input) {
  if (/update_plan$/.test(name)) {
    if (Array.isArray(input.items)) state = input.items.map((i) => ({ content: i.content, status: i.status }));
    if (input.advance) {
      const k = state.findIndex((i) => i.status === "in_progress");
      if (k >= 0) state[k].status = "completed";
      const n = state.findIndex((i) => i.status === "pending");
      if (n >= 0) state[n].status = "in_progress";
    }
    for (const d of input.done || []) if (state[d - 1]) state[d - 1].status = "completed";
    if (input.start && state[input.start - 1]) state[input.start - 1].status = "in_progress";
  } else if (name === "TodoWrite" && Array.isArray(input.todos)) {
    state = input.todos.map((t) => ({ content: t.content, status: t.status }));
  }
  return state;
}

// ---------- parse one session ----------
function parseSession(file, stat) {
  const { head, tail, whole } = readParts(file, stat.size);
  const lines = (whole ? head : head + "\n" + tail).split("\n").filter(Boolean).map(safeParse).filter(Boolean);
  const s = {
    id: path.basename(file, ".jsonl"), file, bytes: stat.size,
    title: "", firstPrompt: "", cwd: "", branch: "", entry: "",
    firstTs: null, lastTs: null, nAssistant: 0, nTool: 0, nUser: 0,
    ctxTokens: 0, lastAssistantText: "", lastEvent: "", wrap: null, plan: [], prs: new Set(),
    answeredAfterWrap: false, textsSincePlan: 0, seq: 0, wrapSeq: -1, planSeq: -1, textSeq: -1, partial: bytesPartial(stat.size),
  };
  let lastKind = null; // "assistant-end" | "assistant-tool" | "user-text" | "tool-result"
  for (const e of lines) {
    if (e.isSidechain) continue;
    if (e.type === "custom-title" && e.customTitle) s.title = e.customTitle;
    if (e.timestamp) { s.firstTs = s.firstTs || e.timestamp; s.lastTs = e.timestamp; }
    if (e.cwd) s.cwd = e.cwd;
    if (e.gitBranch) s.branch = e.gitBranch;
    if (e.entrypoint) s.entry = e.entrypoint;
    if (e.type === "user" && isUserText(e)) { s.nUser++; if (!s.firstPrompt) s.firstPrompt = cleanPrompt(textOf(e.message.content)); }
    if (e.type === "assistant" && e.message) {
      const m = e.message;
      if (m.usage) {
        const u = m.usage;
        s.ctxTokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      }
      s.nAssistant++;
      const blocks = Array.isArray(m.content) ? m.content : [];
      for (const b of blocks) {
        if (b.type === "text" && b.text && b.text.trim()) { s.lastAssistantText = b.text; s.textSeq = ++s.seq; s.textsSincePlan++; addPrs(s.prs, b.text); }
        if (b.type === "tool_use") {
          s.nTool++;
          if (/wrap_up$/.test(b.name)) { s.wrap = b.input || {}; s.answeredAfterWrap = false; s.wrapSeq = ++s.seq; }
          else if (/update_plan$|^TodoWrite$/.test(b.name)) { s.plan = applyPlan(s.plan, b.name, b.input || {}); s.planSeq = ++s.seq; s.textsSincePlan = 0; }
        }
      }
      lastKind = m.stop_reason === "tool_use" ? "assistant-tool" : "assistant-end";
    } else if (e.type === "user" && e.message) {
      if (isUserText(e)) { lastKind = "user-text"; if (s.wrap) s.answeredAfterWrap = true; }
      else { lastKind = "tool-result"; addPrs(s.prs, textOf(e.message.content)); }
    }
  }
  s.lastEvent = lastKind;
  if (!s.title) { const lp = lines.find((e) => e.type === "last-prompt"); s.title = clip((lp && lp.lastPrompt) || s.firstPrompt || s.id.slice(0, 8), 70); }
  return s;
}

// ---------- git (once per folder, attached to the newest session of that folder) ----------
const gitCache = new Map();
const topCache = new Map();
function repoTop(cwd) { // the git repo folder a path belongs to (a subfolder and its repo are the same repo)
  if (topCache.has(cwd)) return topCache.get(cwd);
  let top = null;
  try { const r = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8", timeout: 8000, windowsHide: true }); if (r.status === 0) top = String(r.stdout).trim().replace(/\//g, path.sep) || null; } catch { /* not a repo */ }
  topCache.set(cwd, top); return top;
}
function gitState(cwd) {
  if (gitCache.has(cwd)) return gitCache.get(cwd);
  let r = null;
  try {
    if (cwd && fs.existsSync(cwd)) {
      // --no-optional-locks: never take .git/index.lock just to refresh, so a running git/IDE is never blocked
      const run = (args) => spawnSync("git", ["--no-optional-locks", "-c", "status.showUntrackedFiles=all", "-c", "status.ignoreSubmodules=none", ...args], { cwd, encoding: "utf8", timeout: 6000, windowsHide: true });
      const st = run(["status", "--porcelain"]);
      if (st.status === 0) {
        const dirty = st.stdout.split("\n").filter(Boolean).length;
        // commits on no remote at all (works without an upstream, which is common after --unset-upstream)
        const up = run(["rev-list", "--count", "HEAD", "--not", "--remotes"]);
        r = { dirty, unpushed: up.status === 0 ? parseInt(up.stdout, 10) || 0 : null };
      }
    }
  } catch { /* no git */ }
  gitCache.set(cwd, r);
  return r;
}

// ---------- PR state (cached; merged/closed never change) ----------
function findGh() {
  const names = process.platform === "win32" ? ["gh.exe", "gh"] : ["gh"];
  for (const n of names) { const r = spawnSync(n, ["--version"], { encoding: "utf8", timeout: 5000, windowsHide: true }); if (r.status === 0) return n; }
  // scheduler jobs (launchd/Task Scheduler) get a bare PATH: look in the usual install spots too
  const spots = [path.join(os.homedir(), "tools", "gh", "bin", process.platform === "win32" ? "gh.exe" : "gh"), "/opt/homebrew/bin/gh", "/usr/local/bin/gh", "/usr/bin/gh"];
  return spots.find((p) => fs.existsSync(p)) || null;
}
/** true = the gh call failed because of the network (retry later); false = GitHub gave a final answer (no such repo or PR, no access). */
function ghFailureIsNetwork(r) {
  const err = String(r.stderr || "");
  if (r.error || r.status === null) return true;
  if (/Could not resolve to|not found|HTTP 40[134]/i.test(err)) return false;
  return /could not resolve host|no such host|dial tcp|network is unreachable|timed? ?out|unreachable|EOF|TLS handshake|temporary failure|connection (refused|reset)|error connecting/i.test(err);
}
function prStates(keys, { net = true, maxCalls = 15, ttlMs = 2 * 3600 * 1000, home = SD_HOME } = {}) {
  const cacheFile = path.join(home, "pr-cache.json");
  const cache = readJson(cacheFile, {});
  const out = {};
  let gh, calls = 0, dirty = false, netFailed = false, netReason = "";
  Object.defineProperty(out, "_netFailed", { get: () => netFailed, enumerable: false });
  Object.defineProperty(out, "_netReason", { get: () => netReason, enumerable: false });
  for (const k of keys) {
    const c = cache[k];
    // a PR that GitHub answered "not found / no access" for is remembered for 6 h, so it is not asked about at every run
    if (c && c.notfound) { if (Date.now() - c.ts < 6 * 3600 * 1000 || !net) continue; }
    else if (c && (c.state !== "OPEN" || Date.now() - c.ts < ttlMs || !net)) { out[k] = c; continue; }
    if (!net || calls >= maxCalls || netFailed) { if (c) out[k] = c; continue; } // after one network failure stop asking: the run must finish fast, then retry when back online
    if (gh === undefined) gh = findGh();
    if (!gh) { if (c) out[k] = c; continue; }
    const [repo, num] = k.split("#");
    calls++;
    const r = spawnSync(gh, ["pr", "view", num, "-R", repo, "--json", "state,mergedAt,reviewDecision,statusCheckRollup"], { encoding: "utf8", timeout: 8000, windowsHide: true });
    if (r.status !== 0) {
      // offline, DNS down, wifi dropped mid-call or timeout = retry later; other errors (PR not found, no access) are final.
      // NOTE: GitHub's "Could not resolve to a Repository" means "no such repo/PR" (a name mentioned in a chat), NOT a network problem:
      // the word "resolve" alone must never count (it kept the digest in "retry" mode all day, 4 Dec 2026).
      const err = r.stderr || "";
      if (ghFailureIsNetwork(r)) {
        netFailed = true; netReason = String((r.error && (r.error.code || r.error.message)) || (r.status === null ? "timed out" : "") || err.split("\n")[0]).replace(/\s+/g, " ").slice(0, 100);
        if (c) out[k] = c;
      } else if (c && !c.notfound) out[k] = c; // keep what we knew (e.g. gh was signed out for a moment)
      else { cache[k] = { state: "UNKNOWN", notfound: true, ts: Date.now() }; dirty = true; } // final answer: remember it, keep the PR "unknown" in the digest
      continue;
    }
    const j = safeParse(r.stdout) || {};
    const roll = Array.isArray(j.statusCheckRollup) ? j.statusCheckRollup : [];
    const bad = roll.some((x) => /FAIL|ERROR|TIMED_OUT|CANCEL/i.test(x.conclusion || x.state || ""));
    const running = roll.some((x) => (x.status && x.status !== "COMPLETED") || /PENDING|IN_PROGRESS/i.test(x.state || ""));
    const info = { state: j.state || "OPEN", mergedAt: j.mergedAt || null, review: j.reviewDecision || "", checks: !roll.length ? "none" : bad ? "failing" : running ? "running" : "green", ts: Date.now() };
    cache[k] = info; out[k] = info; dirty = true;
  }
  if (dirty) { try { writeAtomic(cacheFile, JSON.stringify(cache)); } catch { /* read-only home */ } }
  return out;
}

// ---------- classify ----------
// Bias: when unsure, show the line (hiding a real leftover is the worst failure).
const REASSURE = /\b(?:nothing was written|no writes|reads? only|read-only|not posted anywhere|changed no files|no files (?:were )?changed|glad (?:that|it)|good luck|nice work|well done|thanks|thank you)\b/i;
const OWED = /\b(?:not|never) (?:yet )?(?:done|verified|checked|committed|pushed|updated|tested|run|merged|posted|approved|reviewed)\b|\bnothing (?:is |has been )?(?:committed|pushed|retired|merged)\b|\bpending\b|\bawaiting\b|\bwaiting (?:on|for)\b|\bblocked\b|\bstill (?:needs?|waiting|open|pending)\b|\bready for review\b|\bneeds? (?:review|approval)\b|\bfollow-?up\b|\bleft to\b|\bnot tested yet\b|\b(?:next step|to ?do|remaining|tomorrow|next session|will need to)\b|\b(?:hasn'?t been|haven'?t been|wasn'?t (?:run|tested|deployed)|untested|unverified|please (?:run|check|review|confirm)|TBD|not yet \w+)\b/i;
const PR_TOPIC = /\b(?:review|CI|merge[d]?|pending|ready for review)\b/i;
const FOLLOW = /follow-?up|after (?:the )?merge|flip|remove|re-?close|registry|retire/i;
const AFTER_MERGE = /after (?:the |it'?s |this )?merge|once (?:it'?s |the PR is )?merged|post-merge|after merging|flip (?:the )?(?:registry|rows)|re-?close|retire (?:the )?(?:test|rows)/i;
const prUrl =(k) => { const [r, n] = k.split("#"); return `${r}#${n}`; };

function classify(s, now, gitOwner, prInfo, cleanupD) {
  const items = [];
  prInfo = prInfo || {};
  const idleMin = (now - Date.parse(s.lastTs)) / 60000;
  const ageDays = (now - Date.parse(s.lastTs)) / 86400000;
  const w = s.wrap && !s.answeredAfterWrap ? s.wrap : null;
  const planLive = s.plan.length > 0 && s.planSeq > s.wrapSeq && s.textsSincePlan < 5; // 5+ replies since the list was last touched: it no longer describes the work // plan touched after the last closing recap = turn not closed

  if (w && w.ask) items.push({ kind: "ask", icon: "❓", text: "Waiting on you: " + clip(w.ask, 140) });
  if (s.lastEvent === "user-text") items.push({ kind: "unanswered", icon: "❓", text: "Your last message got no finished reply" });
  if ((s.lastEvent === "assistant-tool" || s.lastEvent === "tool-result") && idleMin > 10)
    items.push({ kind: "interrupted", icon: "☐", text: "Stopped mid-work (no closing reply)" });
  if (planLive) for (const p of s.plan.filter((x) => x.status !== "completed").slice(0, 4)) items.push({ kind: "step", icon: "☐", text: "Unfinished step: " + clip(p.content, 100) });

  // leftover sentences: the closing recap AND the last reply (when the assistant spoke after the recap, or there is no recap).
  // Whole last reply is read, not just its tail: "Not done: …" is often near the top of a long message.
  const unquote = (t) => String(t).replace(/```[\s\S]*?(```|$)/g, " ").replace(/^\s*>.*$/gm, " "); // fenced drafts (Slack texts, code) and > quotes are not tasks
  const sents = (t) => unquote(t).split(/(?<=[.!?])\s+|\n+(?=[-*•]\s)/);
  let owed = [];
  if (s.wrap && s.wrap.recap && !s.answeredAfterWrap) owed = owed.concat(sents(s.wrap.recap)); // after a reply the recap is history
  if (s.lastEvent === "assistant-end" && s.lastAssistantText && (!s.wrap || s.textSeq > s.wrapSeq)) {
    const t = s.lastAssistantText.trim();
    const lastPara = t.split(/\n\s*\n/).pop();
    if (!(w && w.ask) && /\?\s*$/.test(lastPara)) items.push({ kind: "ask", icon: "❓", text: "Last reply ends with a question: " + clip(lastPara, 120) });
    owed = owed.concat(sents(t.slice(-2000))); // the tail: where a closing reply lists what is left
  }
  owed = [...new Set(owed.map((x) => x.replace(/^[-*•]\s*/, "").trim()))].filter((x) => x.length > 8 && OWED.test(x) && !REASSURE.test(x));

  // PR state clears noise: a merged/closed PR no longer "awaits review/CI/merge"
  const keys = [...s.prs].slice(0, 4);
  const known = keys.filter((k) => prInfo[k]);
  const allDone = known.length > 0 && known.length === keys.length && known.every((k) => prInfo[k].state !== "OPEN");
  if (allDone) owed = owed.filter((x) => !(PR_TOPIC.test(x) && !FOLLOW.test(x)));
  for (const x of owed.slice(0, 2)) items.push({ kind: "owed", icon: "🧪", text: clip(x, 140) });
  for (const k of known) {
    const i = prInfo[k];
    if (i.state === "OPEN") {
      const hot = i.checks === "failing" || i.review === "CHANGES_REQUESTED";
      const bits = [`CI ${i.checks}`, i.review ? i.review.toLowerCase().replace(/_/g, " ") : "no review yet"];
      items.push({ kind: hot ? "pr-hot" : "pr-open", icon: "🔀", text: `${prUrl(k)} open · ${bits.join(" · ")}` });
    }
  }
  // merged PRs: one line, and only when the leftover text really talks about doing something after the merge
  const merged = known.filter((k) => prInfo[k].state === "MERGED");
  if (merged.length && owed.some((x) => AFTER_MERGE.test(x)))
    items.push({ kind: "pr-merged", icon: "🔀", text: `${merged.map((m) => prUrl(m).split("/").pop()).join(", ")} merged: the follow-ups you noted for after the merge are now due` });
  const unknown = keys.filter((k) => !prInfo[k]);
  if (unknown.length && items.length) items.push({ kind: "pr-note", icon: "🔀", text: "PRs mentioned: " + unknown.map(prUrl).join(", ") + " (state not checked)" });

  if (gitOwner) {
    const bits = [];
    if (gitOwner.dirty) bits.push(gitOwner.dirty + " uncommitted file(s)");
    if (gitOwner.unpushed) bits.push(gitOwner.unpushed + " unpushed commit(s)");
    if (bits.length) items.push({ kind: "git", icon: "📤", text: bits.join(", ") + " in " + path.basename(gitOwner.top || s.cwd) });
  }

  // "finished" must describe how the chat ENDED. A closing recap or a task list that came before a later reply of the person is history:
  // the chat went on (new questions, drafts, 'tell me and I'll re-run'), so it is only "worth a look", never "done"
  const closed = (s.wrap && !s.wrap.ask && !s.answeredAfterWrap) || (s.plan.length > 0 && !planLive && !s.answeredAfterWrap) || (s.plan.length > 0 && s.plan.every((p) => p.status === "completed") && !s.answeredAfterWrap);
  const hard = items.filter((i) => !["pr-note", "git", "pr-merged"].includes(i.kind) || i.kind === "pr-merged");
  let state;
  if (hard.length) state = "open";
  else if (closed) state = "done";
  else if (s.lastEvent === "assistant-end") state = "unclear";
  else state = "open";

  const stale = ageDays >= STALE_DAYS ? "stale" : s.ctxTokens >= BIG_CONTEXT && ageDays >= 0.05 ? "costly" : "";
  const vanishing = ageDays >= cleanupD - 7; // Claude Code will delete this transcript soon
  const why = state !== "done" ? "" : s.wrap && !s.wrap.ask ? "closing note lists nothing owed" : "its task list was completed";
  return { state, items, ageDays, idleMin, stale, vanishing, why };
}

// ---------- scan ----------
function scan(opt = {}) {
  const days = opt.days ?? 30;
  const root = opt.root || path.join(os.homedir(), ".claude", "projects");
  const idleMin = opt.idleMin ?? 2;
  const now = Date.now();
  const cleanupD = opt.cleanupDays || cleanupDays();

  const all = [];
  if (fs.existsSync(root)) for (const d of fs.readdirSync(root)) {
    if (opt.project && !d.includes(opt.project)) continue;
    const dir = path.join(root, d);
    let ents; try { ents = fs.readdirSync(dir); } catch { continue; }
    for (const f of ents) if (f.endsWith(".jsonl")) {
      const fp = path.join(dir, f);
      try { const st = fs.statSync(fp); if (now - st.mtimeMs <= days * 86400000) all.push({ fp, st, id: f }); } catch { /* gone */ }
    }
  }
  // the same session id can exist in two project folders (a chat resumed from another folder): only the newest copy counts,
  // and when that copy is still being written (live chat) the session is skipped altogether instead of showing a stale copy
  const newest = new Map();
  for (const x of all) { const k = newest.get(x.id); if (!k || x.st.mtimeMs > k.st.mtimeMs) newest.set(x.id, x); }
  const files = [...newest.values()].filter((x) => now - x.st.mtimeMs >= idleMin * 60000);
  const sessions = [];
  let parsedOk = 0; // files that yielded at least one assistant turn: if this collapses, the transcript format probably changed
  for (const { fp, st } of files) {
    let s; try { s = parseSession(fp, st); } catch { continue; }
    if (!s.nAssistant || !s.lastTs) continue;
    parsedOk++;
    if (s.nTool === 0 && s.nAssistant <= 2) continue;          // trivial one-shot probe
    if (s.entry === "sdk-cli" && s.nUser <= 1) continue;        // scripted one-shot (tests, headless calls)
    sessions.push(s);
  }
  sessions.sort((a, b) => Date.parse(b.lastTs) - Date.parse(a.lastTs));

  const allPrs = [...new Set(sessions.flatMap((s) => [...s.prs]))];
  const prInfo = prStates(allPrs.slice(0, 40), { net: opt.net !== false, home: opt.home || SD_HOME });

  const gitDone = new Set();
  const out = sessions.map((s) => {
    let g = null;
    if (opt.git !== false && s.cwd) {
      const top = repoTop(s.cwd) || s.cwd;
      if (!gitDone.has(top)) { gitDone.add(top); g = gitState(s.cwd); if (g) g = Object.assign({}, g, { top }); }
    }
    const c = classify(s, now, g, prInfo, cleanupD);
    return { id: s.id, title: clip(s.title, 80), first: clip(s.firstPrompt, 300), recap: clip(s.wrap && s.wrap.recap, 500), lastText: clip(s.lastAssistantText, 300),
      cwd: s.cwd, branch: s.branch, entry: s.entry || "cli/ide", lastTs: s.lastTs, ageDays: +c.ageDays.toFixed(1), ageExact: c.ageDays, ctxTokens: s.ctxTokens, bytes: s.bytes,
      state: c.state, why: c.why, stale: c.stale, vanishing: c.vanishing, items: c.items, prs: [...s.prs].slice(0, 4).map((k) => ({ k, ...(prInfo[k] || {}) })) };
  });
  const health = { netFailed: !!prInfo._netFailed, netReason: prInfo._netReason || "", files: files.length, parsed: parsedOk, ok: files.length < 3 || parsedOk / files.length >= 0.5 };
  return { out, cleanupD, health };
}

// ---------- inactive worktrees (remove worktrees of inactive sessions) ----------
// Removal is destructive, so "safe" is strict: nothing uncommitted, every commit already on a remote,
// no ignored local-only files (.env, saved logins...), not locked. Branches are never deleted.
// Only caches that are always rebuilt count as disposable. build/, out/, test-results/, playwright-report/, coverage/ ...
// can hold hand-kept evidence, so an ignored file there blocks removal.
const REGENERABLE = /(^|\/)(node_modules|\.pnpm-store|__pycache__)(\/|$)/;
// -c overrides: a repo config like status.showUntrackedFiles=no must never hide files from our check
const git = (cwd, args, t = 15000) => spawnSync("git", ["--no-optional-locks", "-c", "status.showUntrackedFiles=all", "-c", "status.ignoreSubmodules=none", ...args], { cwd, encoding: "utf8", timeout: t, windowsHide: true });
const realp = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } }; // expands 8.3 short names, junctions, symlinks
const isInside = (parent, child) => { const r = path.relative(realp(parent), realp(child)); return r === "" || (!r.startsWith("..") && !path.isAbsolute(r)); };
const OPERATION_MARKERS = ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG"];
function gitDirOf(wtPath) { const r = git(wtPath, ["rev-parse", "--absolute-git-dir"]); return r.status === 0 ? r.stdout.trim() : null; }

function listWorktrees(cwd) {
  const r = git(cwd, ["worktree", "list", "--porcelain"]);
  if (r.status !== 0) return null;
  const wts = []; let cur = null;
  for (const line of r.stdout.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) { cur = { path: path.normalize(line.slice(9)), branch: "", locked: false, prunable: false }; wts.push(cur); }
    else if (cur && line.startsWith("branch ")) cur.branch = line.slice(7).replace("refs/heads/", "");
    else if (cur && line.startsWith("detached")) cur.branch = "(detached)";
    else if (cur && line.startsWith("locked")) cur.locked = true;
    else if (cur && line.startsWith("prunable")) cur.prunable = true;
  }
  return wts; // wts[0] is the main working tree
}

/** A worktree can be load-bearing: a skill symlinked into it, or a path written in settings/hooks. */
function inUseBy(wtPath, main) {
  const claudeDir = process.env.SESSION_DIGEST_CLAUDE_DIR || path.join(os.homedir(), ".claude");
  try {
    for (const d of fs.readdirSync(path.join(claudeDir, "skills"))) {
      let real; try { real = fs.realpathSync.native(path.join(claudeDir, "skills", d)); } catch { continue; }
      if (isInside(wtPath, real)) return `skill "${d}"`;
    }
  } catch { /* no skills dir */ }
  const norm = (t) => t.replace(/\\\\/g, "\\").replace(/\//g, "\\").toLowerCase();
  const want = norm(wtPath);
  const wants = [want, norm(realp(wtPath))];
  const files = [path.join(claudeDir, "settings.json"), path.join(claudeDir, "settings.local.json"), path.join(claudeDir, "..", ".claude.json")];
  for (const base of [main, wtPath].filter(Boolean)) for (const n of ["settings.json", "settings.local.json"]) files.push(path.join(base, ".claude", n)); // project-level config
  if (main) files.push(path.join(main, ".mcp.json"));
  for (const f of files) {
    try { const t = norm(fs.readFileSync(f, "utf8")); if (wants.some((w) => t.includes(w))) return `${path.basename(f)} (settings, hooks or MCP config)`; } catch { /* file absent */ }
  }
  return null;
}

function assessWorktree(wtPath, main) {
  const reasons = [];
  const used = inUseBy(wtPath, main);
  if (used) reasons.push(`in use by ${used}`);
  // tracked changes from status; untracked and ignored files from ls-files, which ignores status.* config entirely
  const st = git(wtPath, ["status", "--porcelain"]);
  const ut = git(wtPath, ["ls-files", "-o", "--exclude-standard"]);
  const ig = git(wtPath, ["ls-files", "-o", "-i", "--exclude-standard", "--directory"]);
  let dirty = null, local = [];
  if (st.status === 0 && ut.status === 0 && ig.status === 0) {
    const tracked = st.stdout.split(/\r?\n/).filter((l) => l && !l.startsWith("??") && !l.startsWith("!!")).length;
    dirty = tracked + ut.stdout.split(/\r?\n/).filter(Boolean).length;
    local = ig.stdout.split(/\r?\n/).filter(Boolean).filter((p) => !REGENERABLE.test(p));
  }
  // tracked files marked assume-unchanged / skip-worktree are invisible to status but may hold edits
  const lv = git(wtPath, ["ls-files", "-v"]);
  if (lv.status === 0 && lv.stdout.split(/\r?\n/).some((l) => /^[a-zS] /.test(l))) reasons.push("files hidden from git status (assume-unchanged / skip-worktree)");
  // junctions/symlinks inside node_modules may point outside the worktree (npm link): never delete through them
  try {
    const nm = path.join(wtPath, "node_modules");
    if (fs.existsSync(nm)) {
      const stack = [nm]; let seen = 0;
      while (stack.length && seen < 20000) {
        const d = stack.pop();
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          seen++;
          const p = path.join(d, e.name);
          if (e.isSymbolicLink()) { if (!isInside(wtPath, p)) { reasons.push(`node_modules link points outside the worktree (${e.name})`); stack.length = 0; break; } }
          else if (e.isDirectory() && (d === nm || path.basename(d).startsWith("@"))) stack.push(p);
        }
      }
    }
  } catch { reasons.push("could not inspect node_modules"); }
  const gd = gitDirOf(wtPath);
  if (gd) for (const m of OPERATION_MARKERS) if (fs.existsSync(path.join(gd, m))) { reasons.push(`a git operation is in progress (${m})`); break; }
  const nr = git(wtPath, ["rev-list", "--count", "HEAD", "--not", "--remotes"]);
  const unpushed = nr.status === 0 ? parseInt(nr.stdout, 10) || 0 : null;
  if (dirty === null || unpushed === null) reasons.push("could not read its git state");
  if (dirty) reasons.push(`${dirty} uncommitted file(s)`);
  if (unpushed) reasons.push(`${unpushed} commit(s) not on any remote`);
  if (local.length) reasons.push(`local-only files: ${local.slice(0, 3).join(", ")}${local.length > 3 ? "…" : ""}`);
  return { dirty, unpushed, local, safe: reasons.length === 0, reasons };
}

/** Disk space a folder takes (bytes). Does not follow links; stops after `ms` or `maxEntries` and then says so (approx = "at least"). */
function dirSize(root, { ms = 4000, maxEntries = 400000 } = {}) {
  const t0 = Date.now(); let bytes = 0, n = 0, approx = false; const stack = [root];
  while (stack.length) {
    if (n > maxEntries || Date.now() - t0 > ms) { approx = true; break; }
    const d = stack.pop(); let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      n++; const p = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) stack.push(p);
      else { try { bytes += fs.lstatSync(p).size; } catch { /* vanished */ } }
    }
  }
  return { bytes, approx };
}

/** Linked worktrees whose sessions have been quiet for `inactiveDays`. Never lists the one we are running in. */
function worktreeReport(sessions, { inactiveDays = 7, current = process.cwd(), now = Date.now(), includeUnknown = false, sizeBudgetMs = 20000 } = {}) {
  const res = [], seen = new Set(), t0 = Date.now();
  for (const c of [...new Set(sessions.map((x) => x.cwd).filter((x) => x && fs.existsSync(x)))]) {
    const wts = listWorktrees(c);
    if (!wts || wts.length < 2) continue;
    const main = wts[0].path;
    if (seen.has(main)) continue;
    seen.add(main);
    for (const w of wts.slice(1)) {
      if (isInside(w.path, current)) continue;
      const times = sessions.filter((x) => x.cwd && isInside(w.path, x.cwd)).map((x) => Date.parse(x.lastTs));
      if (!times.length && !includeUnknown) continue; // never touch a worktree no Claude session is known to have used
      // last activity = newest of: its sessions, and the HEAD/index files git touches whenever someone works in it
      const gd = gitDirOf(w.path);
      const gitTimes = gd ? ["HEAD", "index"].map((f) => { try { return fs.statSync(path.join(gd, f)).mtimeMs; } catch { return 0; } }) : [];
      const last = Math.max(0, ...times, ...gitTimes);
      const source = times.length ? "session" : "git activity (no session found)";
      const idle = last ? (now - last) / 86400000 : null;
      if (idle === null || idle < inactiveDays) continue;
      const a = w.prunable ? { safe: false, reasons: ["folder is missing: run `git worktree prune`"], dirty: 0, unpushed: 0, local: [] } : assessWorktree(w.path, main);
      if (w.locked) { a.safe = false; a.reasons.push("locked"); }
      const sz = w.prunable ? { bytes: 0, approx: false } : (Date.now() - t0 > sizeBudgetMs ? { bytes: 0, approx: true } : dirSize(w.path, { ms: 2500 })); // total sizing time is capped so a run never drags
      res.push({ path: w.path, main, branch: w.branch, idleDays: +idle.toFixed(1), source, known: times.length > 0, bytes: sz.bytes, sizeApprox: sz.approx, ...a });
    }
  }
  return res;
}

/** Removes ONE worktree after re-checking it is still safe. No --force, branch kept. */
function removeWorktree(w) {
  const cur = (listWorktrees(w.main) || []).find((x) => realp(x.path) === realp(w.path));
  if (!cur) return { ok: false, msg: "no longer a worktree of that repo" };
  if (cur.locked || cur.prunable) return { ok: false, msg: cur.locked ? "locked" : "folder missing" };
  const fresh = assessWorktree(w.path, w.main);
  if (!fresh.safe) return { ok: false, msg: "no longer safe: " + fresh.reasons.join("; ") };
  const r = git(w.main, ["worktree", "remove", w.path], 60000);
  return { ok: r.status === 0, msg: r.status === 0 ? "removed" : (r.stderr || "git refused").trim().split("\n")[0] };
}

// ---------- CLI preview ----------
const k = (n) => (n >= 1000 ? Math.round(n / 1000) + "k" : String(n));
function renderPreview(out, days) {
  const by = (st) => out.filter((x) => x.state === st);
  const open = by("open"), done = by("done"), unclear = by("unclear");
  const L = [`# Session digest (preview) — last ${days} days`,
    `${out.length} sessions · ${open.length} open (${open.reduce((a, x) => a + x.items.length, 0)} items) · ${unclear.length} unclear · ${done.length} done · tokens used: 0\n`, "## Open, by session"];
  for (const x of open) {
    L.push(`\n### ${x.title}  _(${x.ageDays}d ago · ctx ${k(x.ctxTokens)})_`);
    for (const i of x.items) L.push(`- [ ] ${i.icon} ${i.text}`);
  }
  L.push(`\n---\nunclear rate: ${out.length ? Math.round((unclear.length / out.length) * 100) : 0}% · stale(≥${STALE_DAYS}d): ${out.filter((x) => x.stale === "stale").length} · vanishing soon: ${out.filter((x) => x.vanishing).length}`);
  return L.join("\n") + "\n";
}

function main() {
  const argv = process.argv.slice(2);
  const opt = (n, d) => { const i = argv.indexOf("--" + n); return i >= 0 ? argv[i + 1] : d; };
  const flag = (n) => argv.includes("--" + n);
  const days = parseFloat(opt("days", "30"));
  const { out } = scan({ days, root: opt("root"), project: opt("project", ""), idleMin: parseFloat(opt("idle-min", "2")), git: !flag("no-git"), net: !flag("no-net") });
  process.stdout.write(flag("json") ? JSON.stringify(out, null, 2) + "\n" : renderPreview(out, days));
}

if (require.main === module) main();
module.exports = { ghFailureIsNetwork, writeAtomic, SD_HOME, scan, parseSession, classify, applyPlan, redact, clip, cleanupDays, prStates, STALE_DAYS, worktreeReport, removeWorktree, assessWorktree, dirSize, cleanPrompt };
