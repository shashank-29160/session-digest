#!/usr/bin/env node
/* session-digest page: a small local web page for the digest, with real checkboxes.
 *   node digest.cjs ui [--no-open] [--port N]
 * Zero tokens, zero dependencies. It reads digest-data.json (written by every run), never the markdown.
 * Safety model:
 *   - listens on 127.0.0.1 only, on a random port;
 *   - every request needs a one-time random key (URL for the page, x-digest-key header for the API);
 *   - Host and Origin must be this server (blocks DNS-rebinding and cross-site requests);
 *   - POST needs Content-Type application/json + the custom header (a cross-site page cannot send that without a preflight we never answer);
 *   - the only actions are done / skip / wrong / undo / refresh / close, and an id must be a real item of the current digest;
 *   - closes itself after 30 minutes without a request.
 * Page text is escaped in the browser before it is placed in the page, so session titles can never inject markup. */
"use strict";
const http = require("http");
const crypto = require("crypto");
const fs = require("fs");

const IDLE_MS = 30 * 60 * 1000;
const ID_RE = /^[0-9a-f]{8}$/;
const ID8 = /^[0-9a-zA-Z-]{8}$/; // a chat id prefix (8 characters)

/** every id a person may tick in this digest */
function idsOf(d) {
  const s = new Set();
  if (!d) return s;
  for (const x of d.needs || []) for (const i of x.items || []) s.add(i.id);
  for (const x of d.maybe || []) s.add(x.id);
  for (const x of d.done || []) s.add(x.id);
  for (const x of d.unsaved || []) if (x.id) s.add(x.id);
  return s;
}

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Session Digest</title><link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 40 44'%3E%3Cdefs%3E%3ClinearGradient id='g' x1='0' y1='0' x2='1' y2='1'%3E%3Cstop offset='0' stop-color='%2314b8a6'/%3E%3Cstop offset='1' stop-color='%230b5f58'/%3E%3C/linearGradient%3E%3C/defs%3E%3Cpath d='M11 2h18a9 9 0 0 1 9 9v16a9 9 0 0 1-9 9H19l-8 6v-6.4A9 9 0 0 1 2 27V11a9 9 0 0 1 9-9z' fill='url(%23g)'/%3E%3Ccircle cx='12.5' cy='13' r='3.6' fill='%23fff'/%3E%3Cpath d='M10.7 13l1.4 1.4 2.5-2.7' fill='none' stroke='%230b5f58' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'/%3E%3Crect x='19' y='11.5' width='12' height='3' rx='1.5' fill='%23fff'/%3E%3Ccircle cx='12.5' cy='21' r='3.1' fill='none' stroke='%23fff' stroke-opacity='.75' stroke-width='1.5'/%3E%3Crect x='19' y='19.5' width='9' height='3' rx='1.5' fill='%23fff' fill-opacity='.8'/%3E%3Ccircle cx='12.5' cy='28' r='0' fill='none'/%3E%3Crect x='12' y='26.5' width='16' height='3' rx='1.5' fill='%23fff' fill-opacity='.5'/%3E%3C/svg%3E">
<style>
/* Layout: one calm column. Header with the count, then one card per chat that needs you (name first, plain reason chip, one quote), everything secondary folded away. */
:root{--bg:#f4f6f7;--card:#ffffff;--ink:#16222b;--mute:#5b6b76;--faint:#8a98a2;--line:#e1e6ea;--accent:#0c6b63;--accent-ink:#ffffff;--soft:#e8f2f1;
--urgent:#b3261e;--urgent-bg:#fbeceb;--work:#8a5300;--work-bg:#fbf1dd;--info:#41576a;--info-bg:#e9eef2;--ok:#1a7f4b;--shadow:0 1px 2px rgba(20,34,43,.06)}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){--bg:#0e1519;--card:#151e24;--ink:#e6edf1;--mute:#9db0bb;--faint:#70838f;--line:#243039;--accent:#4fc3b6;--accent-ink:#06201d;--soft:#16302d;
--urgent:#ff8a80;--urgent-bg:#35191a;--work:#f0b95a;--work-bg:#33270f;--info:#a9bccb;--info-bg:#1d2a34;--ok:#59d38f;--shadow:none;color-scheme:dark}}
:root[data-theme="dark"]{--bg:#0e1519;--card:#151e24;--ink:#e6edf1;--mute:#9db0bb;--faint:#70838f;--line:#243039;--accent:#4fc3b6;--accent-ink:#06201d;--soft:#16302d;
--urgent:#ff8a80;--urgent-bg:#35191a;--work:#f0b95a;--work-bg:#33270f;--info:#a9bccb;--info-bg:#1d2a34;--ok:#59d38f;--shadow:none;color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 "Segoe UI Variable Text","Segoe UI",system-ui,-apple-system,Roboto,sans-serif;-webkit-font-smoothing:antialiased}
.wrap{max-width:1140px;margin:0 auto;padding:22px max(16px,env(safe-area-inset-right,0px)) 72px max(16px,env(safe-area-inset-left,0px))}
header{display:flex;align-items:flex-start;gap:12px;flex-wrap:wrap}
header .t{flex:1;min-width:200px}
h1{font-size:22px;line-height:1.2;margin:0;letter-spacing:-.01em}
.when{color:var(--faint);font-size:13px;margin-top:2px}
.tools{display:flex;gap:8px}
button{font:inherit;font-size:13px;color:var(--ink);background:var(--card);border:1px solid var(--line);border-radius:8px;padding:6px 12px;cursor:pointer;min-height:32px}
button:hover{border-color:var(--accent)}
button:focus-visible,summary:focus-visible,input:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.hero{margin:18px 0 6px;display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
.hero .n{font-size:40px;line-height:1;font-weight:700;letter-spacing:-.03em;font-variant-numeric:tabular-nums}
.hero .w{font-size:17px;font-weight:600}
.sub{color:var(--mute);font-size:13.5px;margin:2px 0 10px}
.bar{height:6px;background:var(--line);border-radius:6px;overflow:hidden;margin:8px 0 4px}
.bar i{display:block;height:100%;background:var(--accent);width:0;transition:width .25s}
.alert{background:var(--work-bg);color:var(--work);border-radius:10px;padding:9px 12px;margin:12px 0;font-size:13.5px}
.err{background:var(--urgent-bg);color:var(--urgent);border-radius:10px;padding:9px 12px;margin:12px 0}
h2{font-size:12px;letter-spacing:.07em;text-transform:uppercase;color:var(--mute);margin:26px 0 8px;font-weight:700}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;box-shadow:var(--shadow);margin:0 0 12px;overflow:hidden}
.card .hd{display:flex;align-items:baseline;gap:10px;padding:12px 14px 4px}
.card .hd h3{margin:0;font-size:16px;line-height:1.3;flex:1;min-width:0;overflow-wrap:anywhere}
.card .hd .ago{color:var(--faint);font-size:12.5px;white-space:nowrap}
.row{display:flex;gap:10px;align-items:flex-start;padding:8px 14px}
.row+.row{border-top:1px solid var(--line)}
.row input{margin-top:4px;width:18px;height:18px;flex:none;accent-color:var(--accent);cursor:pointer}
.body{flex:1;min-width:0}
.chip{display:inline-block;font-size:11.5px;font-weight:700;letter-spacing:.01em;border-radius:6px;padding:1px 8px;margin-right:6px;vertical-align:1px}
.urgent{background:var(--urgent-bg);color:var(--urgent)}.work{background:var(--work-bg);color:var(--work)}.info{background:var(--info-bg);color:var(--info)}
.q{color:var(--ink);overflow-wrap:anywhere}
.row.ticked .q{text-decoration:line-through;color:var(--faint)}.row.ticked .chip{opacity:.5}
.num{color:var(--faint);font-size:12px;font-variant-numeric:tabular-nums;margin-left:6px}
.act{flex:none}
.act button{font-size:12.5px;padding:3px 10px;min-height:28px;color:var(--mute)}
details.more{border-top:1px solid var(--line);font-size:13px}
details.more>summary{cursor:pointer;color:var(--mute);padding:8px 14px;list-style:none}
details.more>summary::-webkit-details-marker{display:none}
details.more>summary::before{content:"\\25B8";display:inline-block;width:14px;transition:transform .15s}
details.more[open]>summary::before{transform:rotate(90deg)}
.kv{padding:0 14px 10px;color:var(--mute);display:grid;gap:4px}
.kv code{background:var(--info-bg);color:var(--ink);border-radius:5px;padding:1px 6px;font:12.5px Consolas,"Cascadia Mono",monospace;overflow-wrap:anywhere}
.kv .cp{margin-top:2px}
.fold{background:var(--card);border:1px solid var(--line);border-radius:12px;margin:0 0 10px;box-shadow:var(--shadow)}
.fold>summary{cursor:pointer;padding:11px 14px;font-weight:600;display:flex;gap:8px;align-items:center;list-style:none}
.fold>summary::-webkit-details-marker{display:none}
.fold>summary::before{content:"\\25B8";display:inline-block;width:14px;color:var(--faint);transition:transform .15s}
.fold[open]>summary::before{transform:rotate(90deg)}
.fold .cnt{background:var(--info-bg);color:var(--info);border-radius:20px;font-size:12px;padding:0 9px;font-weight:700}
.fold .hint{color:var(--faint);font-weight:400;font-size:12.5px;margin-left:auto;text-align:right}
.fold .in{border-top:1px solid var(--line)}
.li{padding:9px 14px;display:flex;gap:10px;align-items:flex-start}
.li+.li{border-top:1px solid var(--line)}
.li input{margin-top:4px;width:18px;height:18px;flex:none;accent-color:var(--accent)}
.li .nm{font-weight:600;overflow-wrap:anywhere}
.li .meta{color:var(--faint);font-size:12.5px;margin-left:6px;white-space:nowrap}
.li .sm{color:var(--mute);font-size:13.5px;display:block;overflow-wrap:anywhere}
.li.ticked .nm,.li.ticked .sm{text-decoration:line-through;color:var(--faint)}
.pill.info{background:var(--info-bg);color:var(--info)}
.pill{font-size:11.5px;font-weight:700;border-radius:6px;padding:1px 8px;flex:none;margin-top:2px}
.safe{background:var(--soft);color:var(--ok)}
.clear{text-align:center;padding:30px 10px;color:var(--mute)}
.clear b{display:block;font-size:20px;color:var(--ok);margin-bottom:4px}
.foot{color:var(--faint);font-size:12.5px;margin-top:22px}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-ink);font-weight:600}
button.primary:hover{filter:brightness(1.08)}
button[disabled]{opacity:.55;cursor:default}
.panel{background:var(--card);border:1px solid var(--accent);border-radius:12px;padding:14px;margin:14px 0;box-shadow:var(--shadow)}
.panel h2{margin:0 0 6px;color:var(--ink);text-transform:none;letter-spacing:0;font-size:16px}
.panel p{margin:4px 0 10px;color:var(--mute);font-size:13.5px}
.panel .btns{display:flex;gap:8px;flex-wrap:wrap;margin:8px 0}
.panel textarea{width:100%;min-height:84px;font:12.5px Consolas,"Cascadia Mono",monospace;background:var(--bg);color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:8px;resize:vertical}
.panel .st{font-size:13px;margin-top:6px;color:var(--mute)}.panel .st.bad{color:var(--urgent)}.panel .st.good{color:var(--ok)}
.panel summary{cursor:pointer;color:var(--mute);font-size:13px;margin-top:6px}
.take{padding:8px 14px 10px;border-top:1px dashed var(--line);font-size:13.5px;color:var(--mute)}
.take b{color:var(--ink)}
.take .nx{display:block;margin-top:2px}
.vc{display:inline-block;font-size:11.5px;font-weight:700;border-radius:6px;padding:1px 8px;margin-right:6px}
.v-needs-you{background:var(--urgent-bg);color:var(--urgent)}.v-probably-done{background:var(--soft);color:var(--ok)}.v-unclear{background:var(--info-bg);color:var(--info)}
button.danger{background:var(--urgent);border-color:var(--urgent);color:#fff;font-weight:600}
.wthead{display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap;padding:14px}
.wtbig{font-size:26px;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
.wtask{display:inline-flex;gap:6px;align-items:center;flex-wrap:wrap;font-size:13px}
.wtmsg{margin:0 14px 8px;padding:8px 12px;border-radius:8px;background:var(--soft);color:var(--ok);font-size:13.5px}.wtmsg.bad{background:var(--urgent-bg);color:var(--urgent)}
.wtr{border-top:1px solid var(--line)}.wtb{flex:1;min-width:0}
.szbar{display:block;height:5px;background:var(--line);border-radius:5px;margin-top:5px;overflow:hidden}.szbar i{display:block;height:100%;background:var(--work)}
.wtnote{color:var(--faint);font-size:12.5px;padding:10px 14px;border-top:1px solid var(--line)}
.ex{font-size:12px;padding:1px 8px;min-height:24px;color:var(--mute);margin-left:6px}
.imp{margin:6px 0 0;color:var(--mute);font-size:13px}.imp b{color:var(--ink)}
.setf{padding:0 14px 14px;border-top:1px solid var(--line)}
.setf .row2{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:10px 0}
.setf label{font-size:13.5px;color:var(--ink)}
.setf input[type=time],.setf select{font:inherit;background:var(--bg);color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:5px 8px;min-height:32px}
.setf .hint{color:var(--faint);font-size:12.5px;margin:4px 0}
.logo{display:inline-block;width:38px;height:42px;margin-right:12px;vertical-align:-10px;filter:drop-shadow(0 2px 4px rgba(11,95,88,.3))}
.tourov{position:fixed;inset:0;z-index:30}
.tourhl{position:fixed;z-index:31;border-radius:12px;box-shadow:0 0 0 9999px rgba(8,16,20,.62);outline:2px solid var(--accent);transition:all .25s;pointer-events:none}
.tourbox{position:fixed;z-index:32;left:50%;transform:translateX(-50%);bottom:22px;width:min(460px,calc(100vw - 24px));background:var(--card);color:var(--ink);border:1px solid var(--accent);border-radius:14px;padding:16px 18px;box-shadow:0 10px 40px rgba(0,0,0,.35)}
.tourbox.top{bottom:auto;top:18px}
.tourbox h3{margin:0 0 4px;font-size:17px}
.tourbox p{margin:0 0 12px;color:var(--mute);font-size:14px}
.tourbox .tb{display:flex;gap:8px;align-items:center}.tourbox .tb .sp{flex:1}
.dots{display:flex;gap:5px;flex:1}.dots i{width:7px;height:7px;border-radius:50%;background:var(--line)}.dots i.on{background:var(--accent)}
.intro{color:var(--mute);font-size:14px;margin:8px 0 0;max-width:62ch}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px;margin:18px 0 6px}
.tile{display:block;text-decoration:none;color:inherit;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 14px;box-shadow:var(--shadow);transition:border-color .15s,transform .15s}
.tile:hover{border-color:var(--accent);transform:translateY(-1px)}
.tile .tn{display:block;font-size:30px;line-height:1.1;font-weight:700;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
.tile .tl{display:block;font-size:13px;color:var(--mute);margin-top:2px}
.tile.good .tn{color:var(--ok)}.tile.warn .tn{color:var(--work)}
.jump{display:flex;gap:6px;flex-wrap:wrap;margin:14px 0 0;position:sticky;top:0;z-index:5;background:var(--bg);padding:8px 0;border-bottom:1px solid var(--line)}
.jump a{font-size:13px;color:var(--mute);text-decoration:none;border:1px solid var(--line);border-radius:20px;padding:3px 12px;background:var(--card)}
.jump a:hover{border-color:var(--accent);color:var(--ink)}
.secsub{color:var(--mute);font-size:13.5px;margin:-4px 0 10px;max-width:70ch}
h2[id]{scroll-margin-top:56px}
.wtr.gone{opacity:0;max-height:0;padding-top:0;padding-bottom:0;overflow:hidden;transition:all .3s}
.wtr.busy{opacity:.55}
.toast{position:fixed;left:50%;bottom:20px;transform:translateX(-50%) translateY(20px);opacity:0;pointer-events:none;background:var(--ink);color:var(--bg);padding:10px 16px;border-radius:10px;font-size:14px;max-width:min(560px,calc(100vw - 32px));box-shadow:0 6px 24px rgba(0,0,0,.25);transition:all .25s;z-index:20}
.toast.show{opacity:1;transform:translateX(-50%) translateY(0)}
.first{background:var(--soft);border-radius:12px;padding:12px 14px;margin:14px 0;font-size:13.5px;color:var(--ink)}
.first b{color:var(--accent)}
.first button{margin-top:6px}
.chat:empty{display:none}
.chat{padding:2px 14px 12px;display:grid;gap:8px}
.bub{border-radius:10px;padding:8px 12px;font-size:13.5px;overflow-wrap:anywhere;max-width:100%}
.bub.me{background:var(--info-bg);color:var(--ink);justify-self:end;max-width:90%}
.bub.cl{background:var(--soft);color:var(--ink)}
.bub .sum{margin:0;display:grid;grid-template-columns:max-content 1fr;gap:3px 10px}
.bub .sum dt{font-weight:700;color:var(--mute)}.bub .sum dd{margin:0}
.bub .tk{color:var(--faint);font-size:12px;margin-top:6px}
.compose textarea{width:100%;min-height:54px;font:13.5px/1.4 inherit;font-family:inherit;background:var(--bg);color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:8px;resize:vertical}
.compose .crow{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:6px}
.tokest{color:var(--mute);font-size:12.5px}
.cst{font-size:13px;color:var(--mute);margin-top:4px}.cst.bad{color:var(--urgent)}
.arch{background:var(--work-bg);color:var(--ink);border-radius:8px;margin:6px 14px;padding:8px 12px;font-size:13.5px}
.arch button{margin-left:6px}
.btnlink{display:inline-block;font-size:13px;color:var(--accent-ink);background:var(--accent);border-radius:8px;padding:6px 12px;text-decoration:none;font-weight:600}
.hdbtns{display:flex;gap:4px;flex:none}
.stats{display:grid;grid-template-columns:1fr;gap:10px;margin:0 0 8px}
#main{display:grid;grid-template-columns:minmax(0,1fr) 250px;column-gap:28px;align-items:start}
#main>*{grid-column:1;min-width:0}
#main>.topbar{grid-column:1/-1;grid-row:1}
#main>.colside{grid-column:2;grid-row:2/span 80;position:sticky;top:14px;align-self:start;max-height:calc(100vh - 28px);overflow:auto;padding-right:2px}
.colside h2{margin-top:0!important}
.colside .stat .spk{max-width:100%}
.colside .secsub{font-size:13px}
@media (max-width:980px){#main{display:block}#main>.colside{position:static;max-height:none;overflow:visible}}
.stat{display:flex;align-items:baseline;justify-content:space-between;gap:10px;width:100%;text-align:left;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:8px 12px;cursor:pointer;font:inherit;color:inherit;box-shadow:none}
.stat:hover,.stat:focus-visible{border-color:var(--accent)}
.stat .tn{font-size:19px;line-height:1.2;font-weight:700;letter-spacing:-.02em;font-variant-numeric:tabular-nums;color:var(--accent)}
.stat .tl{font-size:13px;color:var(--mute);flex:1}
.stat .go{color:var(--faint);font-size:13px}
.smodal{position:fixed;inset:0;z-index:60;display:none;align-items:center;justify-content:center;padding:16px;background:rgba(128,140,148,.28);-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px)}
.smodal.on{display:flex}
.smodal .pop{position:relative;width:min(720px,100%);max-height:calc(100vh - 32px);overflow:auto;overscroll-behavior:contain;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:22px 26px 20px;box-shadow:0 18px 50px rgba(0,0,0,.2)}
.pop .xbtn{position:absolute;top:10px;right:12px;font-size:22px;line-height:1;padding:2px 10px;min-height:0;color:var(--mute)}
body.lock{overflow:hidden}
.rangebar{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin:6px 0 2px}
.rangebar select{font:inherit;font-size:14px;padding:6px 30px 6px 10px;border:1.5px solid var(--accent);border-radius:9px;background:var(--card);color:var(--ink)}
.rangebar .rg{font-size:14px;color:var(--mute)}.rangebar .rg b{color:var(--accent);font-size:16px}
.pop .ph1{padding-right:34px;display:flex;align-items:baseline;justify-content:space-between;gap:14px;flex-wrap:wrap}
.pop .ph1 b{font-size:20px;letter-spacing:-.01em}
.pop .ph1 .pv{font-size:34px;font-weight:700;letter-spacing:-.03em;font-variant-numeric:tabular-nums;color:var(--accent)}
.pop .psub{color:var(--mute);font-size:14px;margin:4px 0 8px}
.pop svg{display:block;width:100%;height:auto;margin-top:6px}
.pop .ph{font-size:13.5px;color:var(--mute);margin-top:10px;border-top:1px solid var(--line);padding-top:10px}
.pop .empty{color:var(--mute);font-size:14px;text-align:center;padding:6px 0 0}
.spk-line{fill:none;stroke:var(--accent);stroke-width:2;stroke-linejoin:round;stroke-linecap:round;vector-effect:non-scaling-stroke}
.spk-area{fill:var(--accent);opacity:.14}.spk-dot{fill:var(--accent)}.spk-ax{fill:var(--mute);font-size:12px}.spk-grid{stroke:var(--line);stroke-width:1}
.statnote{color:var(--faint);font-size:12.5px;margin:6px 0 0}
@media (max-width:520px){.hero .n{font-size:34px}.card .hd{flex-wrap:wrap}.tile .tn{font-size:26px}}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
#pre{position:fixed;inset:0;z-index:100;background:var(--bg);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;transition:opacity .35s ease,visibility .35s}
#pre.gone{opacity:0;visibility:hidden}
#pre svg{width:84px;height:92px;filter:drop-shadow(0 8px 18px rgba(11,95,88,.25));animation:preBob 1.8s ease-in-out infinite}
#pre .l{transform-box:fill-box;transform-origin:left center;animation:preLine 1.8s ease-in-out infinite}
#pre .l2{animation-delay:.2s}#pre .l3{animation-delay:.4s}
#pre .c{transform-box:fill-box;transform-origin:center;animation:prePop 1.8s ease-in-out infinite}
#pre p{margin:0;color:var(--mute);font-size:14px;letter-spacing:.02em}
@keyframes preBob{0%,100%{transform:translateY(0)}50%{transform:translateY(-6px)}}
@keyframes preLine{0%{transform:scaleX(0);opacity:.2}35%,80%{transform:scaleX(1);opacity:1}100%{transform:scaleX(1);opacity:.2}}
@keyframes prePop{0%,10%{transform:scale(.4);opacity:.3}40%,85%{transform:scale(1);opacity:1}100%{opacity:.3}}
@media (prefers-reduced-motion:reduce){#pre svg,#pre .l,#pre .c{animation:none}}
</style></head><body><div id="pre" role="status" aria-live="polite"><svg viewBox="0 0 40 44" aria-hidden="true" focusable="false"><defs><linearGradient id='lgp' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='#14b8a6'/><stop offset='1' stop-color='#0b5f58'/></linearGradient></defs><path d='M11 2h18a9 9 0 0 1 9 9v16a9 9 0 0 1-9 9H19l-8 6v-6.4A9 9 0 0 1 2 27V11a9 9 0 0 1 9-9z' fill='url(#lgp)'/><circle class='c' cx='12.5' cy='13' r='3.6' fill='#fff'/><path d='M10.7 13l1.4 1.4 2.5-2.7' fill='none' stroke='#0b5f58' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'/><rect class='l' x='19' y='11.5' width='12' height='3' rx='1.5' fill='#fff'/><circle class='c' cx='12.5' cy='21' r='3.1' fill='none' stroke='#fff' stroke-opacity='.75' stroke-width='1.5'/><rect class='l l2' x='19' y='19.5' width='9' height='3' rx='1.5' fill='#fff' fill-opacity='.8'/><rect class='l l3' x='12' y='26.5' width='16' height='3' rx='1.5' fill='#fff' fill-opacity='.5'/></svg><p>Reading your chats...</p></div><div class="wrap">
<header><div class="t"><h1><svg class="logo" viewBox="0 0 40 44" width="38" height="42" aria-hidden="true" focusable="false"><defs><linearGradient id='lg' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='#14b8a6'/><stop offset='1' stop-color='#0b5f58'/></linearGradient></defs><path d='M11 2h18a9 9 0 0 1 9 9v16a9 9 0 0 1-9 9H19l-8 6v-6.4A9 9 0 0 1 2 27V11a9 9 0 0 1 9-9z' fill='url(#lg)'/><circle cx='12.5' cy='13' r='3.6' fill='#fff'/><path d='M10.7 13l1.4 1.4 2.5-2.7' fill='none' stroke='#0b5f58' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'/><rect x='19' y='11.5' width='12' height='3' rx='1.5' fill='#fff'/><circle cx='12.5' cy='21' r='3.1' fill='none' stroke='#fff' stroke-opacity='.75' stroke-width='1.5'/><rect x='19' y='19.5' width='9' height='3' rx='1.5' fill='#fff' fill-opacity='.8'/><circle cx='12.5' cy='28' r='0' fill='none'/><rect x='12' y='26.5' width='16' height='3' rx='1.5' fill='#fff' fill-opacity='.5'/></svg>Session Digest</h1><div class="when" id="when"></div></div>
<div class="tools"><button id="tourbtn" title="A one-minute walkthrough of this page">Take the tour</button><button id="refresh">Refresh</button><button id="close">Close</button></div></header>
<p class="intro">Your earlier Claude chats, checked for work you left unfinished, plus old project copies (worktrees) they left on this laptop. It only reads; nothing changes unless you press a button.</p>
<div id="err"></div><div id="main"><div class="sub">Loading...</div></div>
</div><div class="toast" id="toast" role="status" aria-live="polite"></div><script>
(function(){
var K=new URLSearchParams(location.search).get('k')||'', data=null, ticked={}, opened={}, reviews={}, review={state:'idle'}, panel=null, poll=null, wtBusy=null, tourStep=-1, tourDone=true, wtMsg=null, toastT=null, settings=null, setForm=null, chatOpen={}, chatDraft={}, chatInfo={}, chatThreads={}, chatJob={}, archiveAsk={}, analytics=null, chatTimer={}, chatPollT={};
var VL={'needs-you':'Claude: still needs you','probably-done':'Claude: probably done','unclear':'Claude: not sure'};
function takeHtml(sid){
  var r=reviews[sid]; if(!r)return '';
  return '<div class="take"><span class="vc v-'+esc(r.verdict)+'">'+esc(VL[r.verdict]||r.verdict)+'</span>'+esc(r.why)+(r.next?'<span class="nx"><b>Next:</b> '+esc(r.next)+'</span>':'')+'</div>';
}
function takeInline(sid){
  var r=reviews[sid]; if(!r)return '';
  return '<span class="sm"><span class="vc v-'+esc(r.verdict)+'">'+esc(VL[r.verdict]||r.verdict)+'</span>'+esc(r.why)+(r.next?' Next: '+esc(r.next):'')+'</span>';
}
function esc(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}
function api(p,body){return fetch(p,{method:body?'POST':'GET',headers:{'x-digest-key':K,'content-type':'application/json'},body:body?JSON.stringify(body):undefined}).then(function(r){if(!r.ok)throw new Error('HTTP '+r.status);return r.json();});}
function showErr(m){document.getElementById('err').innerHTML=m?'<div class="err">'+esc(m)+'</div>':'';}
function chip(i){return '<span class="chip '+esc(i.tone)+'">'+esc(i.label)+'</span>';}
function itemRow(i){
  var t=ticked[i.id];
  return '<div class="row'+(t?' ticked':'')+'"><input type="checkbox" aria-label="Mark done" data-act="done" data-id="'+esc(i.id)+'"'+(t?' checked':'')+'>'+
    '<div class="body">'+chip(i)+'<span class="q">'+esc(i.quote)+(t==='skip'?' (skipped)':t==='snooze'?' (snoozed until tomorrow 09:00)':'')+'</span><span class="num">#'+i.num+'</span></div>'+
    '<div class="act">'+(t?'<button data-act="undo" data-id="'+esc(i.id)+'">Undo</button>':'<button data-act="snooze" data-id="'+esc(i.id)+'" title="Hide it until 09:00 tomorrow, then show it again if it is still open">Snooze</button> <button data-act="skip" data-id="'+esc(i.id)+'" title="Not mine, or not needed: hide it for good">Skip</button>')+'</div></div>';
}
function details(x){
  var kv='';
  if(x.branch)kv+='<div>Branch <code>'+esc(x.branch)+'</code></div>';
  if(x.cwd)kv+='<div>Folder <code>'+esc(x.cwd)+'</code></div>';
  if(x.also&&x.also.length)kv+='<div>Also raised in: '+esc(x.also.join('; '))+'</div>';
  if(x.note)kv+='<div>This chat is old or large. <b>Start a new chat from a short note</b> (about '+esc(x.note.tokens)+' tokens) instead of resuming it.</div><div class="cp">'+(x.openUrl?'<a class="btnlink" href="'+esc(x.openUrl)+'" rel="noreferrer" title="Opens a NEW chat in the Claude desktop app with this text filled in. Nothing is sent until you press Enter.">Open in Claude app</a> ':'')+'<button data-copy="'+esc(x.restartPrompt||'')+'">Copy restart prompt</button></div>'+(x.openUrl?'<div class="sm">Open in Claude app starts a new chat with the text filled in (Claude may ask you to confirm the folder). Nothing is sent until you press Enter. No app, or it did not open? Use Copy restart prompt and paste it into a new chat.</div>':'');
  else if(x.resume)kv+='<div>Continue this chat: <code>'+esc(x.resume)+'</code> (re-reads about '+esc(x.ctx)+' tokens)</div><div class="cp"><button data-copy="'+esc(x.resume)+'">Copy command</button></div>';
  if(x.appUrl)kv='<div><a class="btnlink" href="'+esc(x.appUrl)+'" rel="noreferrer" title="Opens this exact chat in the Claude desktop app">Open this chat in Claude app</a></div>'+kv;
  var key='d'+x.sid;
  return '<details class="more" data-key="'+key+'"'+(opened[key]||chatOpen[x.sid]||(chatThreads[x.sid]||[]).length?' open':'')+'><summary>Details'+((chatThreads[x.sid]||[]).length?' (Claude explained this chat)':'')+'</summary>'+(kv?'<div class="kv">'+kv+'</div>':'')+chatBlock(x.sid)+'</details>';
}
function askBtn(sid){var has=(chatThreads[sid]||[]).length;return '<span class="hdbtns"><button class="ex" data-explain="'+esc(sid)+'" title="Ask Claude about this chat only. Nothing is sent until you press Send.">'+(chatOpen[sid]?'Close Claude':has?'Ask again':'Ask Claude')+'</button><button class="ex" data-arch="'+esc(sid)+'" title="Archive this chat (asks first)">Archive</button></span>';}
function ctxOf(sid){var d=data||{},n=0;['needs','maybe','continued','unclear','old'].forEach(function(k){(d[k]||[]).forEach(function(x){if(x.sid===sid&&!n)n=x.ctxTokens||0;});});return n;}
function archBar(sid){if(!archiveAsk[sid])return '';var n=ctxOf(sid);return '<div class="arch"><b>Archive this chat?</b> It leaves this list. Nothing is deleted and the Claude app is not changed: archive or delete it there yourself too.'+(n?' If you would not have resumed it, about <b>'+fmtTok(n)+' tokens</b> are counted in Analytics as <i>Resume avoided</i> (an estimate of what re-opening it would have re-read).':'')+' <button class="danger" data-arch-yes="'+esc(sid)+'">Yes, archive</button><button data-arch-del="'+esc(sid)+'" title="You already deleted it in the Claude app: hide it here and count it">I already deleted it</button><button data-arch-no="'+esc(sid)+'">Cancel</button></div>';}
function msgHtml(m){
  if(m.role==='user')return '<div class="bub me">'+esc(m.text)+'</div>';
  var h='<div class="bub cl">';
  if(m.lines&&m.lines.length){h+='<dl class="sum">'+m.lines.map(function(l){return '<dt>'+esc(l.k)+'</dt><dd>'+esc(l.v)+'</dd>';}).join('')+'</dl>';if(m.verdict)h+='<div style="margin-top:6px"><span class="vc v-'+esc(m.verdict)+'">'+esc(VL[m.verdict]||m.verdict)+'</span></div>';}
  else h+=esc(m.text);
  return h+'<div class="tk">about '+fmtTok(m.tokens||0)+' tokens '+(m.real?'(reported by Claude)':'(estimate)')+'</div></div>';
}
function composeHtml(sid){
  var i=chatInfo[sid], job=chatJob[sid]||{state:'idle'}, msgs=chatThreads[sid]||[], draft=chatDraft[sid]||'', run=job.state==='running';
  var h='<div class="compose"><textarea data-draft="'+esc(sid)+'" maxlength="1000" rows="2" placeholder="'+esc(msgs.length?'Ask a follow-up, for example: explain that more simply':'Optional: ask something specific. Leave it empty for a short 5-line explanation.')+'"'+(run?' disabled':'')+'>'+esc(draft)+'</textarea><div class="crow">';
  if(i&&!i.ok){
    h+='<span class="tokest">Could not check this chat ('+esc(i.error||'no answer')+'). Press Refresh at the top, then try again.</span><button data-chat-retry="'+esc(sid)+'">Try again</button>';
  }else if(i&&i.ok&&i.mode!=='claude'){
    h+='<span class="tokest">Cost: about '+fmtTok(i.tokens)+' tokens (estimate, worked out here). '+(i.mode==='login'?'The claude command is installed but not signed in (run claude auth login once).':'The claude command was not found here.')+' Copy the question and paste it into any Claude chat.</span><button class="primary" data-chat-copy="'+esc(sid)+'">Explain this chat: copy the question</button>';
  }else{
    h+='<button class="primary" id="send-'+esc(sid)+'" data-chat-send="'+esc(sid)+'"'+(run||!i?' disabled':'')+'>'+esc(run?'Asking Claude...':sendLabel(sid))+'</button><span class="tokest" id="tk-'+esc(sid)+'">'+tokText(sid)+'</span>';
  }
  h+='</div><div class="cst'+(job.state==='error'?' bad':'')+'" id="cst-'+esc(sid)+'">'+esc(job.state==='error'?job.error:run?'This can take a few seconds.':'')+'</div></div>';
  return h;
}
function sendLabel(sid){var m=chatThreads[sid]||[],d=(chatDraft[sid]||'').trim();return m.length?'Send follow-up':d?'Ask Claude':'Explain this chat';}
function tokText(sid){var i=chatInfo[sid];return i&&i.ok?'Costs about '+fmtTok(i.tokens)+' tokens (estimate), counted in Analytics.':'Checking the cost...';}
function chatInner(sid){var h='';(chatThreads[sid]||[]).forEach(function(m){h+=msgHtml(m);});if(chatOpen[sid])h+=composeHtml(sid);return h;}
function chatBlock(sid){return '<div class="chat" id="chat-'+esc(sid)+'">'+chatInner(sid)+'</div>';}
function drawChat(sid){var e=document.getElementById('chat-'+sid);if(!e)return;var ae=document.activeElement,keep=!!(ae&&ae.getAttribute&&ae.getAttribute('data-draft')===sid),pos=keep?ae.selectionStart:0;e.innerHTML=chatInner(sid);if(keep){var ta=e.querySelector('[data-draft]');if(ta){ta.focus({preventScroll:true});try{ta.setSelectionRange(pos,pos);}catch(x){}}}}
function fetchInfo(sid){var slow=setTimeout(function(){if(!chatInfo[sid]){chatInfo[sid]={ok:false,error:'it is taking too long'};drawChat(sid);}},20000);
  return api('/api/chat/info',{sid:sid,text:chatDraft[sid]||''}).then(function(r){clearTimeout(slow);if(!r||!r.ok){chatInfo[sid]={ok:false,error:(r&&r.error)||'no answer'};drawChat(sid);return;}chatInfo[sid]=r;drawChat(sid);}).catch(function(e){clearTimeout(slow);chatInfo[sid]={ok:false,error:'the page could not reach Session Digest ('+((e&&e.message)||'error')+')'};drawChat(sid);});}
function chatPoll(sid){
  clearInterval(chatPollT[sid]);
  chatPollT[sid]=setInterval(function(){api('/api/chat/view?sid='+encodeURIComponent(sid)).then(function(r){
    chatJob[sid]=r.job||{state:'idle'};
    if(chatJob[sid].state==='running')return;
    clearInterval(chatPollT[sid]);chatThreads[sid]=r.messages||[];
    if(chatJob[sid].state==='done'){chatDraft[sid]='';chatJob[sid]={state:'idle'};load().then(function(){fetchInfo(sid);});}
    else{drawChat(sid);}
  }).catch(function(){});},1500);
}
var STATLBL={tokensSaved:'tokens',bytesFreed:'bytes',askTokens:'tokens',avoidedTokens:'tokens'};
function fmtDate(t){try{return new Date(t).toLocaleString([],{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});}catch(e){return '';}}
function spark(series,key,big,fmt){
  var W=big?640:160,H=big?300:46,L=big?70:2,R=big?16:2,T=big?16:4,B=big?38:4,n=series.length;
  if(!n)return '<svg class="mini" viewBox="0 0 '+W+' '+H+'"></svg>';
  var vals=series.map(function(p){return p[key]||0;}),mn=Math.min.apply(null,vals),mx=Math.max.apply(null,vals); if(mx===mn){mn=Math.min(mn,0);if(mx===mn)mx=mn+1;}
  var t0=series[0].at,t1=series[n-1].at,span=t1-t0;
  function X(i,p){return L+(n===1||span<=0?(i/(Math.max(n-1,1))):((p.at-t0)/span))*(W-L-R);}
  function Y(v){return T+(1-(v-mn)/(mx-mn))*(H-T-B);}
  var pts=series.map(function(p,i){return [X(i,p),Y(p[key]||0)];});
  var line=pts.map(function(q,i){return (i?'L':'M')+q[0].toFixed(1)+' '+q[1].toFixed(1);}).join(' ');
  var area=line+' L'+pts[n-1][0].toFixed(1)+' '+(H-B)+' L'+pts[0][0].toFixed(1)+' '+(H-B)+' Z';
  var svg='<svg class="'+(big?'':'mini')+'" viewBox="0 0 '+W+' '+H+'"'+(big?'':' preserveAspectRatio="none"')+' aria-hidden="true">';
  if(big){for(var g=0;g<=3;g++){var gv=mn+(mx-mn)*g/3,gy=Y(gv);svg+='<line class="spk-grid" x1="'+L+'" y1="'+gy+'" x2="'+(W-R)+'" y2="'+gy+'"/><text class="spk-ax" x="'+(L-8)+'" y="'+(gy+4)+'" text-anchor="end">'+esc(fmt(Math.round(gv)))+'</text>';}
    svg+='<text class="spk-ax" x="'+L+'" y="'+(H-10)+'">'+esc(fmtDate(t0))+'</text><text class="spk-ax" x="'+(W-R)+'" y="'+(H-10)+'" text-anchor="end">'+esc(n>1?fmtDate(t1):'now')+'</text>';}
  svg+='<path class="spk-area" d="'+area+'"/><path class="spk-line" d="'+line+'"/>';
  if(big)pts.forEach(function(q,i){svg+='<circle class="spk-dot" cx="'+q[0].toFixed(1)+'" cy="'+q[1].toFixed(1)+'" r="'+(i===n-1?5:3)+'"><title>'+esc(fmtDate(series[i].at)+': '+fmt(series[i][key]||0))+'</title></circle>';});
  return svg+'</svg>';
}
var statPops={}, statRange=30, statKey=null;
function statWindow(series,key,days){
  var cutoff=Date.now()-days*86400000, before=[], inw=[];
  series.forEach(function(p){(p.at<cutoff?before:inw).push(p);});
  var pts=[], base=before.length?before[before.length-1]:null;
  if(base){var b0={at:cutoff};b0[key]=base[key]||0;pts.push(b0);}
  pts=pts.concat(inw);
  var first=base?(base[key]||0):(inw.length?(inw[0][key]||0):0), last=pts.length?(pts[pts.length-1][key]||0):0;
  return {series:pts,gain:Math.max(0,last-first)};
}
function statTile(title,value,sub,key,fmt,note,longSub){
  var s=(analytics&&analytics.series)||[];
  statPops[key]=function(range){
    var all=(analytics&&analytics.series)||[], w=statWindow(all,key,range), sr=w.series;
    var opts=[7,15,30,90].map(function(d){return '<option value="'+d+'"'+(d===range?' selected':'')+'>Last '+d+' days</option>';}).join('');
    var empty=!sr.some(function(p){return (p[key]||0)>0;});
    return '<button class="xbtn" data-xclose="1" aria-label="Close">&times;</button><div class="ph1"><b>'+esc(title)+'</b><span class="pv">'+esc(value)+'</span></div><div class="psub">'+esc(longSub||'')+'</div><div class="psub">'+sub+'</div>'+
      '<div class="rangebar"><label>Show <select id="statrange" aria-label="Time range">'+opts+'</select></label><span class="rg"><b>'+(w.gain>0?'+':'')+esc(fmt(w.gain))+'</b> in the last '+range+' days</span></div>'+
      spark(sr,key,true,fmt)+(empty?'<div class="empty">Nothing counted in this period yet. The graph fills in as you use Session Digest; each dot is one day.</div>':'<div class="empty">Each dot is one day. Hover a dot for its value.</div>')+
      '<div class="ph"><b>How this is counted:</b> '+esc(note)+'</div><div class="ph">The big number is the total so far and is never trimmed. The graph keeps the last '+((analytics&&analytics.historyDays)||90)+' days, one point per day; older points are dropped.'+((analytics&&analytics.since)?' Tracking started '+esc(fmtDate(analytics.since))+'.':'')+'</div>';
  };
  return '<button type="button" class="stat" data-stat="'+key+'" aria-haspopup="dialog"><span class="tn">'+esc(value)+'</span><span class="tl">'+esc(title)+'</span><span class="go" aria-hidden="true">&rsaquo;</span></button>';
}
function statsSection(){
  var a=analytics; if(!a)return ''; statPops={};
  var h='<h2 id="stats">Analytics</h2><div class="secsub">Click a number for its graph.</div><div class="stats">';
  h+=statTile('Tokens saved',fmtTok(a.tokensSaved),a.handoffsUsed+' of '+a.handoffsWritten+' short notes used to start a new chat instead of resuming an old one (estimate)','tokensSaved',fmtTok,a.notes.tokens,'Tokens you did not have to re-read, because a new chat started from a short note instead of resuming an old, large one.');
  h+=statTile('Disk space freed',fmtB0(a.bytesFreed),a.worktreesRemoved+' old worktree'+(a.worktreesRemoved===1?'':'s')+' removed'+(a.freeableBytes?' - '+esc(a.freeable)+' more can be freed now':''),'bytesFreed',fmtB0,a.notes.space,'Disk space freed by removing old worktrees (project copies) from this page. Branches and commits are kept.');
  h+=statTile('Ask Claude tokens used',fmtTok(a.askTokens),a.askCalls+' question'+(a.askCalls===1?'':'s')+' asked'+(a.askCalls?' - '+a.askReal+' with usage reported by Claude, '+(a.askCalls-a.askReal)+' estimated':'')+'. Costs you tokens, so it is shown against the savings.','askTokens',fmtTok,a.notes.ask,'Tokens Claude used to answer your questions about chats. Shown next to the savings so you can see the trade-off.');
  h+=statTile('Resume avoided',fmtTok(a.avoidedTokens||0),(a.archivedCount||0)+' archived, '+(a.deletedCount||0)+' marked deleted (estimate)','avoidedTokens',fmtTok,a.notes.avoided,'Tokens you did not have to re-read, because you archived or deleted old chats instead of resuming them. Counted from the size of each chat when you pressed Archive or I already deleted it.');
  return h+'</div>';
}
var statOpen=false;
function statRedraw(){var p=document.getElementById('statpop');if(!p||!statKey||!statPops[statKey])return;var y=p.scrollTop;p.innerHTML=statPops[statKey](statRange);p.scrollTop=y;var sel=document.getElementById('statrange');if(sel)sel.focus();}
function statClose(){var m=document.getElementById('statmodal');if(m)m.className='smodal';document.body.classList.remove('lock');statOpen=false;}
function statShow(key){if(!statPops[key])return;var m=document.getElementById('statmodal');if(!m){m=document.createElement('div');m.id='statmodal';m.setAttribute('role','dialog');m.setAttribute('aria-modal','true');m.innerHTML='<div class="pop" id="statpop"></div>';document.body.appendChild(m);}
  statKey=key;document.getElementById('statpop').innerHTML=statPops[key](statRange);m.className='smodal on';document.body.classList.add('lock');statOpen=true;document.getElementById('statpop').scrollTop=0;}
function fmtB0(b){return b>0?fmtB(b):'0 MB';}
function fold(key,title,n,hint,inner,openDefault){
  if(!n)return '';
  var open=opened[key]===undefined?openDefault:opened[key];
  return '<details class="fold" data-key="'+key+'"'+(open?' open':'')+'><summary>'+esc(title)+' <span class="cnt">'+n+'</span><span class="hint">'+esc(hint||'')+'</span></summary><div class="in">'+inner+'</div></details>';
}
var TOUR=[
 {t:'Welcome to Session Digest',x:'It reads your earlier Claude chats and tells you, in plain words, what you left unfinished. It only reads. Nothing is changed unless you press a button. This one-minute tour shows where everything is.'},
 {s:'.tiles',t:'Your day at a glance',x:'Three tiles: how many chats need you, how much disk space you can free, and when you are notified. Click a tile to jump to that part.'},
 {s:'#needs',t:'Needs you',x:'Each card is one chat with something still open. Read the short reason, tick the box when it is done, press Snooze to see it again tomorrow, or Skip if it is not yours. Ticks only change this list, never your chats.'},
 {s:'#wt',t:'Free up disk space',x:'Old copies of your projects (worktrees) pile up. The safe ones are finished and fully saved: one click on Remove deletes the folder right here, no need to go back to Claude. The branch and every commit are kept.'},
 {s:'#look',t:'Worth a look',x:'Lower-certainty finds, folded away so they do not nag you: chats that may be open, very large chats worth restarting from a short note, and chats that look finished.'},
 {s:'#notif',t:'Notifications',x:'Pick the times you want a reminder, for example 09:00 and 19:00, weekdays only, or only when something needs you. You get one per chosen time, never more.'},
 {s:'[data-explain]',t:'Ask Claude about one chat',x:'Every chat has its own Ask Claude button. It shows what it will cost first, gives a short 5-line explanation under Details, lets you type your own question, and you can send follow-ups. Costs tokens only when you press Send.'},
 {s:'#stats',t:'Analytics',x:'Tokens saved by starting new chats from short notes, disk space freed, and the tokens Ask Claude used. Click a number to open its graph.'},
 {t:'You are set',x:'Press Refresh any time. Press Take the tour to see this again. The Handbook next to your digests lists every rule.'}
];
function tourEnd(){tourStep=-1;var e=document.getElementById('tourroot');if(e)e.innerHTML='';window.removeEventListener('resize',tourDraw);window.removeEventListener('scroll',tourDraw,true);if(!tourDone){tourDone=true;api('/api/tour/done',{}).catch(function(){});}}
function tourSteps(){return TOUR.filter(function(s){return !s.s||document.querySelector(s.s);});}
function tourDraw(){
  var e=document.getElementById('tourroot'); if(!e||tourStep<0)return;
  var st=tourSteps(), s=st[tourStep]; if(!s){tourEnd();return;}
  var el=s.s?document.querySelector(s.s):null, hl='', top=false;
  if(el){var r=el.getBoundingClientRect(); if(el.tagName==='H2'){var n=el.nextElementSibling;if(n){var r2=n.getBoundingClientRect();r={top:r.top,left:r.left,width:Math.max(r.width,r2.width),height:Math.max(r2.bottom-r.top,r.height)};}}
    hl='<div class="tourhl" style="top:'+(r.top-6)+'px;left:'+(r.left-6)+'px;width:'+(r.width+12)+'px;height:'+(Math.min(r.height,window.innerHeight*0.7)+12)+'px"></div>'; top=r.top>window.innerHeight*0.45;}
  var dots=st.map(function(_,i){return '<i'+(i===tourStep?' class="on"':'')+'></i>';}).join('');
  var last=tourStep===st.length-1;
  e.innerHTML='<div class="tourov"></div>'+(el?hl:'<div class="tourhl" style="top:50%;left:50%;width:0;height:0"></div>')+'<div class="tourbox'+(top?' top':'')+'" role="dialog" aria-label="Tour"><h3>'+esc(s.t)+'</h3><p>'+esc(s.x)+'</p><div class="tb"><div class="dots">'+dots+'</div>'+(last?'':'<button data-tour="skip">Skip tour</button>')+(tourStep>0?'<button data-tour="back">Back</button>':'')+'<button class="primary" data-tour="next" autofocus>'+(last?'Done':'Next')+'</button></div></div>';
}
function tourGo(i){
  var st=tourSteps(); if(i<0)i=0; if(i>=st.length){tourEnd();return;}
  tourStep=i; var s=st[i], el=s.s?document.querySelector(s.s):null;
  if(el){var det=el.closest&&el.closest('details');if(det&&!det.open)det.open=true; el.scrollIntoView({block:'center'});}
  else window.scrollTo({top:0});
  setTimeout(tourDraw,120);
  window.addEventListener('resize',tourDraw);window.addEventListener('scroll',tourDraw,true);
}
function tourStart(){if(!document.getElementById('tourroot')){var d=document.createElement('div');d.id='tourroot';document.body.appendChild(d);}tourGo(0);}
function toast(t){var e=document.getElementById('toast');if(!e)return;e.textContent=t;e.className='toast show';clearTimeout(toastT);toastT=setTimeout(function(){e.className='toast';},7000);}
function fmtB(b){return b<=0?'0 MB':b>=1073741824?(b/1073741824).toFixed(1)+' GB':b>=1048576?Math.round(b/1048576)+' MB':Math.max(1,Math.round(b/1024))+' KB';}
function wtSection(d){
  var list=d.worktrees||[]; if(!list.length&&!wtMsg)return '';
  var safe=list.filter(function(w){return w.removable;}), max=Math.max.apply(null,[1].concat(list.map(function(w){return w.bytes;})));
  var h='<h2 id="wt">Free up disk space</h2><div class="secsub">A worktree is a separate copy of a project that a Claude chat made. When its chat is finished and everything is saved, the copy only wastes space. One click deletes it; the branch and every commit stay, so nothing is lost.</div><div class="card wtc"><div class="wthead"><div>'+(safe.length?'<b class="wtbig">'+fmtB(d.wtSafeBytes||0)+'</b> can be freed now':'<b class="wtbig">Nothing</b> is safe to remove right now')+
    '<div class="sub" style="margin:2px 0 0">'+(list.length?list.length+' unused worktree'+(list.length===1?' takes ':'s take ')+fmtB(d.wtBytes||0)+' on this laptop. '+safe.length+' '+(safe.length===1?'is':'are')+' safe to remove.':'No unused worktrees left.')+'</div></div>';
  if(safe.length){
    h+='<button class="primary" data-wt="go-all"'+(wtBusy?' disabled':'')+'>'+(wtBusy==='all'?'Removing...':'Remove '+safe.length+' safe, free '+fmtB(d.wtSafeBytes||0))+'</button>';
  }
  h+='</div>';
  if(wtMsg)h+='<div class="wtmsg'+(wtMsg.bad?' bad':'')+'">'+esc(wtMsg.text)+'</div>';
  h+=list.map(function(w){
    var act=w.removable?'<button data-wt="go" data-id="'+esc(w.id)+'"'+(wtBusy?' disabled':'')+'>'+(wtBusy===w.id?'Removing...':'Remove')+'</button>':(w.safe?'<span class="pill info" title="No Claude chat used this folder, so it is shown for information only">Not from a chat</span>':'<span class="pill work" title="It has changes or commits that exist only on this laptop">Save first</span>');
    return '<div class="li wtr'+(wtBusy===w.id||(wtBusy==='all'&&w.removable)?' busy':'')+'"><div class="wtb"><span class="nm">'+esc(w.name)+'</span><span class="meta">'+esc(w.branch)+'</span>'+
      '<span class="sm"><b>'+esc(w.size)+'</b> · idle '+esc(w.idle)+(w.safe?' · nothing unsaved, every commit is on a remote'+(w.known?'':'. No Claude chat used it, so remove it yourself if you want it gone'):' · '+esc(w.reasons))+'</span>'+
      '<span class="szbar"><i style="width:'+Math.max(2,Math.round(w.bytes/max*100))+'%"></i></span></div><div class="act">'+act+'</div></div>';
  }).join('');
  h+='<div class="wtnote">Removing runs <code>git worktree remove</code> (no force) on this laptop only. The safety check is repeated right before deleting, so a folder that changed since this page loaded is refused. To get one back later: <code>git worktree add &lt;folder&gt; &lt;branch&gt;</code>. Old chats may still be listed in the Claude app; that is harmless. You do not need to go back to Claude: the page does the cleanup itself.</div></div>';
  return h;
}
function syncForm(){
  if(!setForm)return;
  var ts=document.querySelectorAll('[data-st-time]'); if(ts.length){setForm.times=[];ts.forEach(function(t){setForm.times.push(t.value);});}
  var n=document.getElementById('stNotify'); if(n)setForm.notify=n.value;
  var w=document.getElementById('stWeek'); if(w)setForm.weekdays=w.checked;
}
function impactLine(d){
  var im=d.impact; if(!im)return '';
  var p=[]; if(im.worktreesRemoved)p.push('<b>'+im.worktreesRemoved+'</b> worktree'+(im.worktreesRemoved===1?'':'s')+' removed, <b>'+esc(im.freed)+'</b> freed');
  if(im.handoffsUsed)p.push('<b>'+im.handoffsUsed+'</b> chat'+(im.handoffsUsed===1?'':'s')+' restarted from a short note, about <b>'+fmtTok(im.tokensSavedEst)+' tokens</b> saved (estimate)');
  return p.length?'<div class="imp">Saved so far: '+p.join(' · ')+'</div>':'';
}
function setSection(){
  var s=settings; if(!s)return '';
  var h='<h2 id="notif">Notifications</h2><div class="card setc"><div class="wthead"><div><b>'+esc(s.text.charAt(0).toUpperCase()+s.text.slice(1))+'</b><div class="sub" style="margin:2px 0 0">Applies to the scheduled digest. A notification appears once per chosen time, never more.</div></div>'+(setForm?'':'<button data-st="edit">Change</button>')+'</div>';
  if(setForm){
    var f=setForm;
    h+='<div class="setf"><div class="hint">Times of day (24-hour, up to '+s.maxTimes+')</div>';
    f.times.forEach(function(t,i){h+='<div class="row2"><input type="time" data-st-time="'+i+'" value="'+esc(t)+'" aria-label="Time '+(i+1)+'">'+(f.times.length>1?'<button data-st="rm" data-i="'+i+'">Remove</button>':'')+'</div>';});
    if(f.times.length<s.maxTimes)h+='<div class="row2"><button data-st="add">Add a time</button></div>';
    h+='<div class="row2"><label for="stNotify">Notify me </label><select id="stNotify"><option value="always"'+(f.notify==='always'?' selected':'')+'>every time (also when nothing needs me)</option><option value="needs"'+(f.notify==='needs'?' selected':'')+'>only when something needs me</option><option value="off"'+(f.notify==='off'?' selected':'')+'>never (just write the digest)</option></select></div>';
    h+='<div class="row2"><label><input type="checkbox" id="stWeek"'+(f.weekdays?' checked':'')+'> Monday to Friday only</label></div>';
    h+='<div class="row2"><button class="primary" data-st="save">Save</button><button data-st="cancel">Cancel</button><button data-st="test">Send a test notification</button></div>';
    h+='<div class="st'+(f.tone?' '+f.tone:'')+'">'+esc(f.msg||'')+'</div></div>';
  }
  return h+'</div>';
}
function render(){
  var d=data, m=document.getElementById('main');
  if(!d){m.innerHTML='<div class="sub">No digest yet. Press Refresh.</div>';return;}
  document.getElementById('when').textContent=d.when||'';
  var total=0,left=0;
  (d.needs||[]).forEach(function(x){x.items.forEach(function(i){total++;if(!ticked[i.id])left++;});});
  var h='';
  (d.banners||[]).forEach(function(b){h+='<div class="alert">'+esc(b)+'</div>';});
  var sessionsLeft=(d.needs||[]).filter(function(x){return x.items.some(function(i){return !ticked[i.id];});}).length;
  var wl=d.worktrees||[], wsafe=wl.filter(function(w){return w.removable;}), st=settings;
  var statsHtml=statsSection();
  h+='<div class="topbar"><div class="tiles"><a class="tile '+(sessionsLeft?'warn':'good')+'" href="#needs"><span class="tn">'+sessionsLeft+'</span><span class="tl">'+(sessionsLeft===1?'chat needs you':'chats need you')+(sessionsLeft?' (see below)':' - all clear')+'</span></a>'+
    '<a class="tile '+(wsafe.length?'warn':'good')+'" href="#wt"><span class="tn">'+(wsafe.length?fmtB(d.wtSafeBytes||0):'0 MB')+'</span><span class="tl">'+(wsafe.length?'to free: '+wsafe.length+' old worktree'+(wsafe.length===1?'':'s')+' safe to remove':'nothing to clean up')+'</span></a>'+
    (st?'<a class="tile" href="#notif"><span class="tn">'+(st.notify==='off'?'Off':esc((st.times||[]).join(' / ')))+'</span><span class="tl">'+(st.notify==='off'?'notifications are off':'when you are notified')+'</span></a>':'')+'</div></div><aside class="colside">'+statsHtml+'</aside>';
  h+='<nav class="jump" aria-label="Jump to a section"><a href="#stats">Analytics</a><a href="#needs">Needs you</a>'+(wl.length?'<a href="#wt">Free up space</a>':'')+'<a href="#look">Worth a look</a>'+(st?'<a href="#notif">Notifications</a>':'')+'</nav>';
  h+='<div class="sub">'+esc(d.summary||'')+'</div>'+impactLine(d);
  if(total){h+='<div class="bar"><i style="width:'+Math.round((total-left)/total*100)+'%"></i></div><div class="sub">'+(total-left)+' of '+total+' items ticked</div>';}
  if(!(d.needs||[]).length||(total&&!left)){h+='<div class="card clear"><b>All clear</b>Nothing is waiting on you.</div>';}
  if((d.needs||[]).length){
    h+='<h2 id="needs">Needs you</h2><div class="secsub">Chats that seem to end with something still open. Tick an item when it is done, Snooze to look at it tomorrow, or Skip if it is not yours. Tick marks only change this list, never your chats.</div>';
    d.needs.forEach(function(x){
      h+='<div class="card"><div class="hd"><h3>'+esc(x.title)+'</h3><span class="ago">'+esc(x.ago)+'</span>'+askBtn(x.sid)+'</div>'+archBar(x.sid)+x.items.map(itemRow).join('')+takeHtml(x.sid)+details(x)+'</div>';
    });
  }
  var maybe=(d.maybe||[]).map(function(i){var t=ticked[i.id];return '<div class="li'+(t?' ticked':'')+'"><input type="checkbox" aria-label="Hide" data-act="done" data-id="'+esc(i.id)+'"'+(t?' checked':'')+'><div><span class="nm">'+esc(i.title)+'</span><span class="meta">'+esc(i.ago)+'</span> '+askBtn(i.sid)+'<span class="sm">'+esc(i.quote)+'</span>'+takeInline(i.sid)+archBar(i.sid)+(chatOpen[i.sid]||(chatThreads[i.sid]||[]).length?chatBlock(i.sid):'')+'</div></div>';}).join('');
  h+=wtSection(d);
  h+='<h2 id="look">Worth a look</h2><div class="secsub">Lower-certainty finds. Open a group to see them; none of these need action today.</div><div class="btns" style="margin:0 0 10px"><button id="ask" title="Ask Claude to look at every unclear chat at once. Nothing is sent until you confirm.">Ask Claude about all unclear chats</button></div><div id="panel">'+panelHtml()+'</div>';
  h+=fold('maybe','Maybe open',(d.maybe||[]).length,'guessed from wording only',maybe,false);
  var old=(d.old||[]).map(function(x){return '<div class="li"><div><span class="nm">'+esc(x.title)+'</span><span class="meta">'+esc(x.ago)+'</span> '+(x.sid?askBtn(x.sid):'')+'<span class="sm">'+esc(x.advice)+'</span>'+(x.sid?archBar(x.sid)+(chatOpen[x.sid]||(chatThreads[x.sid]||[]).length?chatBlock(x.sid):''):'')+'</div></div>';}).join('');
  h+=fold('old','Old or large chats',(d.old||[]).length,'restart fresh, do not resume',old,false);
  var uns=(d.unsaved||[]).map(function(x){var t=ticked[x.id];return '<div class="li'+(t?' ticked':'')+'">'+(x.id?'<input type="checkbox" aria-label="Hide this" data-act="done" data-id="'+esc(x.id)+'"'+(t?' checked':'')+'>':'')+'<div><span class="nm">'+esc(x.title)+'</span><span class="meta">'+esc(x.ago)+'</span><span class="sm">'+esc(x.text)+'</span></div></div>';}).join('');
  h+=fold('uns','Unsaved work in finished chats',(d.unsaved||[]).length,'',uns,false);
  var cont=(d.continued||[]).map(function(x){return '<div class="li"><div><span class="nm">'+esc(x.title)+'</span> '+askBtn(x.sid)+'<span class="sm">Carried on in: '+esc(x.into)+'</span>'+takeInline(x.sid)+archBar(x.sid)+(chatOpen[x.sid]||(chatThreads[x.sid]||[]).length?chatBlock(x.sid):'')+'</div></div>';}).join('');
  h+=fold('cont','Carried on in a newer chat',(d.continued||[]).length,'probably nothing to do',cont,false);
  var unc=(d.unclear||[]).map(function(x){return '<div class="li"><div><span class="nm">'+esc(x.title)+'</span><span class="meta">'+esc(x.ago)+'</span> '+askBtn(x.sid)+'<span class="sm">'+esc(x.quote)+'</span>'+takeInline(x.sid)+archBar(x.sid)+(chatOpen[x.sid]||(chatThreads[x.sid]||[]).length?chatBlock(x.sid):'')+'</div></div>';}).join('');
  h+=fold('unc','Could not tell',(d.unclear||[]).length,'no clear ending',unc,false);
  var dn=(d.done||[]).map(function(i){var t=ticked[i.id];return '<div class="li'+(t?' ticked':'')+'"><div><span class="nm">'+esc(i.title)+'</span><span class="meta">'+esc(i.ago)+'</span><span class="sm">'+esc(i.why)+(t==='wrong'?' (will reopen at the next refresh)':t?' (hidden)':'')+'</span><div class="act" style="margin-top:6px">'+(t?'<button data-act="undo" data-id="'+esc(i.id)+'">Undo</button>':'<button data-act="skip" data-id="'+esc(i.id)+'" title="This chat really is finished: hide it from this list for good">Finished, hide it</button> <button data-act="wrong" data-id="'+esc(i.id)+'" title="Not finished: move it back to the open list at the next refresh">Not finished</button>')+'</div></div></div>';}).join('');
  h+=fold('done','Looks finished',(d.done||[]).length,'hide the ones you are sure about',dn,false);
  var arch=(d.archived||[]).map(function(x){return '<div class="li"><div><span class="nm">'+esc(x.title)+'</span><span class="meta">'+esc(x.when)+' &middot; '+(x.how==='deleted'?'marked as deleted':'archived here')+'</span><span class="sm">Back to the lists if you press Unarchive.</span><div class="act" style="margin-top:6px"><button data-unarch="'+esc(x.sid)+'" title="Put this chat back in the lists">Unarchive</button></div></div></div>';}).join('');
  var pend=(d.archived||[]).filter(function(x){return x.how!=='deleted'&&!x.appDone;}).map(function(x){return x.sid;});
  var askApp=pend.length?'<div class="sm" style="margin:0 0 8px">The Claude app is not changed from this page. To archive these in the app too, copy the request below and paste it into a Claude desktop chat: <button data-copy="'+esc('Please archive these Claude desktop chats (they are already archived in Session Digest). Their ids start with: '+pend.join(', ')+'. Use list_sessions to find each one (match the session id or title), show me the titles, and archive them with archive_session only after I say yes.')+'">Copy archive request</button></div>':'';
  h+=fold('arch','Archived chats',(d.archived||[]).length,'undo a mistake here',askApp+(arch||'<div class="li"><div><span class="sm">Nothing archived yet.</span></div></div>'),false);
  h+=setSection();
  h+='<div class="foot">'+esc(d.footer||'')+'</div>';
  m.innerHTML=h;
}
function fmtTok(n){return n>=1000?(Math.round(n/100)/10)+'k':String(n);}
function panelHtml(){
  var p=panel; if(!p)return '';
  var h='<div class="panel"><h2>Ask Claude'+(p.scope!=='all'?' about one chat':'')+'</h2>';
  if(!p.info){return h+'<p>Checking what would be sent...</p></div>';}
  var i=p.info;
  if(!i.count){
    h+='<p>'+(i.total?'Every unclear chat was already reviewed ('+i.cached+'). Nothing new to send.':'There is nothing unclear to review.')+'</p><div class="btns"><button data-pn="close">Close</button></div></div>';
    return h;
  }
  h+='<p>Claude would read <b>'+i.count+' short excerpt'+(i.count===1?'':'s')+'</b> (about <b>'+fmtTok(i.tokens)+' tokens</b>)'+(i.cached?', '+i.cached+' already reviewed are skipped':'')+(i.capped?', capped at '+i.count+' per review':'')+'. Its answer is advice only: it never ticks, skips or deletes anything.</p>';
  if(i.mode==='claude'){
    h+='<div class="btns"><button class="primary" data-pn="run"'+(review.state==='running'?' disabled':'')+'>'+(review.state==='running'?'Asking Claude...':'Send to Claude (about '+fmtTok(i.tokens)+' tokens)')+'</button><button data-pn="close">Cancel</button></div>';
  }else{
    h+='<p>'+(i.mode==='login'?'The <code>claude</code> command is installed but not signed in. Run <code>claude auth login</code> in a terminal once and the Send button will appear. Until then, use copy and paste:':'The <code>claude</code> command was not found here, so use copy and paste:')+' copy the prompt, paste it into any Claude chat, then paste the answer back.</p><div class="btns"><button class="primary" data-pn="copy">Copy prompt</button><button data-pn="close">Cancel</button></div>';
  }
  h+='<details'+(i.mode==='claude'?'':' open')+'><summary>'+(i.mode==='claude'?'Or paste an answer yourself':'Paste Claude\\'s answer')+'</summary><textarea id="pasteBox" placeholder="Paste the JSON answer here">'+esc(p.text||'')+'</textarea><div class="btns"><button data-pn="save">Save answer</button></div></details>';
  h+='<div class="st'+(p.tone?' '+p.tone:'')+'" id="pnStatus">'+esc(p.msg||'')+'</div></div>';
  return h;
}
function drawPanel(){var e=document.getElementById('panel');if(e)e.innerHTML=panelHtml();}
function setMsg(m,tone){if(panel){panel.msg=m;panel.tone=tone||'';}var s=document.getElementById('pnStatus');if(s){s.textContent=m||'';s.className='st'+(tone?' '+tone:'');}}
function openPanel(scope){
  panel={scope:scope,info:null,text:'',msg:'',tone:''};drawPanel();
  api('/api/review/info?scope='+encodeURIComponent(scope)).then(function(i){if(panel&&panel.scope===scope){panel.info=i;drawPanel();}}).catch(function(e){panel=null;drawPanel();showErr('Could not prepare the review: '+e.message);});
}
function startPoll(){
  if(poll)return;
  poll=setInterval(function(){api('/api/data').then(function(r){
    var was=review.state;reviews=r.reviews||{};review=r.review||{state:'idle'};
    if(review.state!=='running'){clearInterval(poll);poll=null;
      if(review.state==='done'){setMsg('Done. '+(review.saved||0)+' verdict'+(review.saved===1?'':'s')+' added below.','good');render();if(panel)drawPanel();}
      else if(review.state==='error'){setMsg(review.error||'The review failed.','bad');drawPanel();}
    }
  }).catch(function(){});},2000);
}
var preT0=Date.now();function hidePre(){var p=document.getElementById('pre');if(!p||p.className==='gone')return;setTimeout(function(){p.className='gone';setTimeout(function(){if(p.parentNode)p.parentNode.removeChild(p);},450);},Math.max(0,1700-(Date.now()-preT0)));}
function apply(r){var firstLoad=!data;syncForm();data=r.data;if(r.tourDone===false)tourDone=false;settings=r.settings||settings;analytics=r.analytics||analytics;(function(t){Object.keys(t||{}).forEach(function(k){if(!(chatJob[k]&&chatJob[k].state==='running'))chatThreads[k]=t[k];});})(r.threads);ticked=r.ticked||{};reviews=r.reviews||{};review=r.review||{state:'idle'};render();hidePre();showErr('');if(review.state==='running')startPoll();if(firstLoad&&!tourDone&&tourStep<0){tourDone=true;api('/api/tour/done',{}).catch(function(){});setTimeout(tourStart,400);}}
function load(){return api('/api/data').then(apply).catch(function(e){hidePre();showErr('Could not load the digest: '+e.message);});}
document.addEventListener('change',function(e){if(e.target&&e.target.id==='statrange'){statRange=parseInt(e.target.value,10)||30;statRedraw();}});
document.addEventListener('keydown',function(e){if(statOpen&&e.key==='Escape'){statClose();return;}if(tourStep<0)return;if(e.key==='Escape')tourEnd();else if(e.key==='ArrowRight'||e.key==='Enter'){if(e.target&&e.target.tagName==='BUTTON'&&e.key==='Enter')return;tourGo(tourStep+1);}else if(e.key==='ArrowLeft')tourGo(tourStep-1);});
document.addEventListener('input',function(e){var t=e.target;if(!t||!t.getAttribute)return;var sid=t.getAttribute('data-draft');if(!sid)return;chatDraft[sid]=t.value;var b=document.getElementById('send-'+sid);if(b&&(chatJob[sid]||{}).state!=='running')b.textContent=sendLabel(sid);clearTimeout(chatTimer[sid]);chatTimer[sid]=setTimeout(function(){fetchInfo(sid);},450);});
document.addEventListener('toggle',function(e){var k=e.target&&e.target.getAttribute&&e.target.getAttribute('data-key');if(k)opened[k]=e.target.open;},true);
document.addEventListener('click',function(e){
  if(e.target&&(e.target.id==='statmodal'||(e.target.closest&&e.target.closest('[data-xclose]')))){statClose();return;}
  var stc=e.target&&e.target.closest?e.target.closest('.stat'):null; if(stc){statShow(stc.getAttribute('data-stat'));return;}
  var tr=e.target.closest('[data-tour],#tourbtn');
  if(tr){var ta=tr.getAttribute('data-tour');if(tr.id==='tourbtn'){tourStart();return;}if(ta==='skip'){tourEnd();return;}if(ta==='back'){tourGo(tourStep-1);return;}if(ta==='next'){tourGo(tourStep+1);return;}}
  var el=e.target.closest('[data-act],[data-copy],[data-pn],[data-explain],[data-arch],[data-arch-yes],[data-arch-del],[data-arch-no],[data-unarch],[data-chat-send],[data-chat-copy],[data-chat-retry],[data-wt],[data-st],#ask,#refresh,#close'); if(!el)return;
  syncForm(); // what was typed in the settings form survives any other click that redraws the page
  if(el.hasAttribute('data-st')){
    var sa=el.getAttribute('data-st');
    if(sa==='edit'){setForm={times:settings.times.slice(),notify:settings.notify,weekdays:settings.weekdays,msg:'',tone:''};render();return;}
    if(!setForm)return;
    if(sa==='cancel'){setForm=null;render();return;}
    if(sa==='add'){setForm.times.push('12:00');render();return;}
    if(sa==='rm'){setForm.times.splice(parseInt(el.getAttribute('data-i'),10),1);render();return;}
    if(sa==='save'){
      api('/api/settings/save',{times:setForm.times.filter(Boolean),notify:setForm.notify,weekdays:setForm.weekdays}).then(function(r){settings=r;setForm=null;render();}).catch(function(x){setForm.msg=/400/.test(x.message)?'Those times could not be used. Use 24-hour times like 09:00 and 19:00.':'Could not save: '+x.message;setForm.tone='bad';render();});
      return;
    }
    if(sa==='test'){
      setForm.msg='Sending...';setForm.tone='';render();
      api('/api/settings/test',{confirm:true}).then(function(r){setForm.msg=r.ok?'Sent. Look at the corner of your screen and the notification centre.':'Not delivered. Check that notifications are allowed for this user.';setForm.tone=r.ok?'good':'bad';render();}).catch(function(x){setForm.msg='Could not send: '+x.message;setForm.tone='bad';render();});
      return;
    }
    return;
  }
  if(el.hasAttribute('data-wt')){
    var wa=el.getAttribute('data-wt'), wid=el.getAttribute('data-id');
    if(wtBusy)return;
    var body=wa==='go-all'?{all:true,confirm:true}:{id:wid,confirm:true};
    wtBusy=wa==='go-all'?'all':wid;wtMsg=null;render();
    api('/api/worktree/remove',body).then(function(r){
      wtBusy=null;var bad=r.failed&&r.failed.length;
      var t='Removed '+r.count+' worktree'+(r.count===1?'':'s')+', freed about '+r.freed+'. Branches kept.'+(bad?' '+r.failed.length+' could not be removed: '+r.failed.map(function(f){return f.name+' ('+f.msg+')';}).join('; '):'');
      wtMsg=bad?{bad:true,text:t}:null;toast(t);return load();})
      .catch(function(x){wtBusy=null;wtMsg={bad:true,text:/409/.test(x.message)?'Nothing was removed. The worktree is no longer safe (something changed), or it is gone. Press Refresh.':'Could not remove: '+x.message};render();});
    return;
  }
  if(el.id==='ask'){openPanel('all');return;}
  if(el.hasAttribute('data-explain')){
    var cs=el.getAttribute('data-explain'); chatOpen[cs]=!chatOpen[cs]; if(chatOpen[cs])opened['d'+cs]=true;
    render();
    if(chatOpen[cs]){fetchInfo(cs).then(function(){var ta=document.querySelector('[data-draft="'+cs+'"]');if(ta){ta.focus({preventScroll:true});ta.scrollIntoView({block:'nearest'});}});}
    return;
  }
  if(el.hasAttribute('data-arch')){archiveAsk[el.getAttribute('data-arch')]=true;render();return;}
  if(el.hasAttribute('data-arch-no')){delete archiveAsk[el.getAttribute('data-arch-no')];render();return;}
  if(el.hasAttribute('data-unarch')){
    var us=el.getAttribute('data-unarch'); el.disabled=true; el.textContent='Working...';
    api('/api/archive',{sid:us,confirm:true,undo:true}).then(function(){return api('/api/refresh',{});}).then(function(r){apply(r);toast('Unarchived. The chat is back in the lists.');}).catch(function(x){el.disabled=false;el.textContent='Unarchive';showErr('Could not unarchive: '+x.message);});
    return;
  }
  if(el.hasAttribute('data-arch-yes')||el.hasAttribute('data-arch-del')){
    var del=el.hasAttribute('data-arch-del'), as=el.getAttribute(del?'data-arch-del':'data-arch-yes'); el.disabled=true; el.textContent='Working...';
    api('/api/archive',{sid:as,confirm:true,how:del?'deleted':'archived'}).then(function(r){
      delete archiveAsk[as];
      toast((del?'Marked as deleted. ':'Archived here. ')+(r.tokens?'About '+fmtTok(r.tokens)+' tokens counted as resume avoided (estimate). ':r.duplicate?'Its savings were already counted from the short note. ':'')+(del?'':'The Claude app is not changed from this page.'));
      return load();
    }).catch(function(x){delete archiveAsk[as];render();showErr('Could not archive: '+x.message);});
    return;
  }
  if(el.hasAttribute('data-chat-send')){
    var ss=el.getAttribute('data-chat-send'); if((chatJob[ss]||{}).state==='running')return;
    var ta2=document.querySelector('[data-draft="'+ss+'"]'); if(ta2)chatDraft[ss]=ta2.value;
    chatJob[ss]={state:'running'}; drawChat(ss);
    api('/api/chat/send',{sid:ss,text:chatDraft[ss]||'',confirm:true}).then(function(){chatPoll(ss);}).catch(function(x){chatJob[ss]={state:'error',error:/409/.test(x.message)?'Could not start. Claude may not be signed in, or a question is already running.':'Could not send: '+x.message};drawChat(ss);});
    return;
  }
  if(el.hasAttribute('data-chat-retry')){var rs=el.getAttribute('data-chat-retry');chatInfo[rs]=null;drawChat(rs);fetchInfo(rs);return;}
  if(el.hasAttribute('data-chat-copy')){
    var cc=el.getAttribute('data-chat-copy');
    api('/api/chat/info',{sid:cc,text:chatDraft[cc]||''}).then(function(r){var pt=r.prompt||'';(navigator.clipboard?navigator.clipboard.writeText(pt):Promise.reject()).then(function(){toast('Question copied. Paste it into any Claude chat.');},function(){window.prompt('Copy this:',pt);});});
    return;
  }
  if(el.hasAttribute('data-pn')){
    var pn=el.getAttribute('data-pn');
    if(pn==='close'){panel=null;drawPanel();return;}
    if(!panel||!panel.info)return;
    if(pn==='copy'){var pt=panel.info.prompt||'';(navigator.clipboard?navigator.clipboard.writeText(pt):Promise.reject()).then(function(){setMsg('Prompt copied. Paste it into a Claude chat, then paste the answer here.','good');},function(){window.prompt('Copy this prompt:',pt);});return;}
    if(pn==='run'){
      api('/api/review/run',{scope:panel.scope,confirm:true}).then(function(r){review={state:'running'};setMsg('Asking Claude... this can take a minute.','');drawPanel();startPoll();}).catch(function(x){setMsg('Could not start: '+x.message,'bad');});
      return;
    }
    if(pn==='save'){
      var box=document.getElementById('pasteBox');panel.text=box?box.value:'';
      api('/api/review/save',{text:panel.text}).then(function(r){panel.text='';return load().then(function(){setMsg('Saved '+r.saved+' verdict'+(r.saved===1?'':'s')+'.','good');});}).catch(function(x){setMsg(/422/.test(x.message)?'That answer could not be read. It must be the JSON list Claude was asked for.':'Could not save: '+x.message,'bad');});
      return;
    }
    return;
  }
  if(el.id==='close'){api('/api/close',{}).finally(function(){document.body.innerHTML='<div class="wrap"><h1>Closed</h1><p class="sub">You can close this tab. Run <code>node digest.cjs ui</code> to open it again.</p></div>';});return;}
  if(el.id==='refresh'){el.textContent='Refreshing...';api('/api/refresh',{}).then(apply).catch(function(x){showErr('Refresh failed: '+x.message);}).finally(function(){var b=document.getElementById('refresh');if(b)b.textContent='Refresh';});return;}
  if(el.hasAttribute('data-copy')){var t=el.getAttribute('data-copy');(navigator.clipboard?navigator.clipboard.writeText(t):Promise.reject()).then(function(){el.textContent='Copied';},function(){window.prompt('Copy this:',t);});return;}
  var act=el.getAttribute('data-act'),id=el.getAttribute('data-id'); if(!act||!id)return;
  var prev=ticked[id], undo=(act==='undo')||(el.type==='checkbox'&&!el.checked);
  if(undo)delete ticked[id]; else ticked[id]=act;
  render();
  api('/api/tick',{id:id,action:undo?'undo':act}).catch(function(x){if(prev)ticked[id]=prev;else delete ticked[id];render();showErr('Could not save that tick: '+x.message);});
});
load();
})();
</script></body></html>`;

/** deps: { dataFile, applyTick(action,id), readTicks(), refresh(), port?, onClose?() } */
function startServer(deps) {
  const key = crypto.randomBytes(16).toString("hex");
  const keyBuf = Buffer.from(key);
  let idleTimer = null, server = null, port = 0;
  const payload = () => { const d = readData(); if (d) { delete d.pack; delete d.wtPaths; } return { data: d, ticked: deps.readTicks(), reviews: deps.review ? deps.review.reviews() : {}, review: deps.review ? deps.review.status() : { state: "idle" }, settings: deps.settings ? deps.settings.get() : null, tourDone: deps.tour ? deps.tour.done() : true, analytics: deps.analytics ? deps.analytics() : null, threads: deps.chat ? deps.chat.threads() : {} }; };
  const readData = () => { try { return JSON.parse(fs.readFileSync(deps.dataFile, "utf8")); } catch { return null; } };
  const bump = () => { clearTimeout(idleTimer); idleTimer = setTimeout(() => close(), IDLE_MS); idleTimer.unref?.(); };
  const close = () => { clearTimeout(idleTimer); try { server.close(); } catch { /* already closed */ } try { server.closeAllConnections?.(); } catch { /* old node */ } if (deps.onClose) deps.onClose(); };
  const send = (res, code, body, type = "application/json; charset=utf-8") => {
    res.writeHead(code, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'", "referrer-policy": "no-referrer" });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };
  const goodKey = (k) => { const b = Buffer.from(String(k || "")); return b.length === keyBuf.length && crypto.timingSafeEqual(b, keyBuf); };
  const hostOk = (h) => h === `127.0.0.1:${port}` || h === `localhost:${port}`;
  const originOk = (o) => !o || o === `http://127.0.0.1:${port}` || o === `http://localhost:${port}`;

  server = http.createServer((req, res) => {
    bump();
    try {
      if (!hostOk(req.headers.host) || !originOk(req.headers.origin)) return send(res, 403, { error: "forbidden" });
      const url = new URL(req.url, `http://127.0.0.1:${port}`);
      if (req.method === "GET" && url.pathname === "/") {
        if (!goodKey(url.searchParams.get("k"))) return send(res, 403, { error: "forbidden" });
        return send(res, 200, PAGE, "text/html; charset=utf-8");
      }
      if (!url.pathname.startsWith("/api/") || !goodKey(req.headers["x-digest-key"])) return send(res, 403, { error: "forbidden" });
      if (req.method === "GET" && url.pathname === "/api/data") {
        return send(res, 200, payload()); // excerpts and folder paths stay on the server; the page never needs them
      }
      if (req.method === "GET" && url.pathname === "/api/chat/view" && deps.chat) {
        const sid = url.searchParams.get("sid") || "";
        if (!ID8.test(sid)) return send(res, 400, { error: "bad request" });
        return send(res, 200, deps.chat.view(sid));
      }
      if (req.method === "GET" && url.pathname === "/api/review/info" && deps.review) {
        const scope = url.searchParams.get("scope") || "all";
        if (scope !== "all" && !ID8.test(scope)) return send(res, 400, { error: "bad request" });
        return send(res, 200, deps.review.info(scope));
      }
      if (req.method !== "POST") return send(res, 405, { error: "method" });
      if (!/^application\/json/i.test(req.headers["content-type"] || "")) return send(res, 415, { error: "json only" });
      let size = 0; const chunks = [];
      req.on("data", (c) => { size += c.length; if (size > 24000) { req.destroy(); } else chunks.push(c); });
      req.on("end", () => {
        try {
          let body = {}; try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { return send(res, 400, { error: "bad json" }); }
          if (url.pathname === "/api/tick") {
            const { id, action } = body;
            if (!["done", "skip", "wrong", "undo", "snooze"].includes(action) || !ID_RE.test(String(id))) return send(res, 400, { error: "bad request" });
            if (action !== "undo" && !idsOf(readData()).has(id)) return send(res, 404, { error: "unknown item" });
            const r = deps.applyTick(action, id);
            return send(res, r && r.ok ? 200 : 400, { ok: !!(r && r.ok) });
          }
          if (url.pathname === "/api/review/run" && deps.review) {
            const scope = body.scope || "all";
            if (body.confirm !== true) return send(res, 400, { error: "confirmation needed" }); // nothing is sent to Claude without an explicit yes from the page
            if (scope !== "all" && !ID8.test(String(scope))) return send(res, 400, { error: "bad request" });
            const r = deps.review.run(scope);
            return send(res, r.ok ? 200 : 409, r);
          }
          if (url.pathname === "/api/chat/info" && deps.chat) {
            const sid = String(body.sid || ""), text = typeof body.text === "string" ? body.text.slice(0, 1000) : "";
            if (!ID8.test(sid)) return send(res, 400, { error: "bad request" });
            const r = deps.chat.info(sid, text); if (r.mode === "claude") delete r.prompt; // the excerpt only travels when the person must copy it
            return send(res, r.ok ? 200 : 404, r);
          }
          if (url.pathname === "/api/chat/send" && deps.chat) {
            const sid = String(body.sid || ""), text = typeof body.text === "string" ? body.text.slice(0, 1000) : "";
            if (body.confirm !== true || !ID8.test(sid)) return send(res, 400, { error: "confirmation needed" }); // nothing goes to Claude without the person pressing Send
            const r = deps.chat.send(sid, text);
            return send(res, r.ok ? 200 : 409, r);
          }
          if (url.pathname === "/api/archive" && deps.archive) {
            const sid = String(body.sid || "");
            if (body.confirm !== true || !ID8.test(sid)) return send(res, 400, { error: "confirmation needed" }); // archiving needs an explicit yes from the page
            const r = body.undo === true ? deps.archive.unarchive(sid) : deps.archive.archive(sid, body.how === "deleted" ? "deleted" : "archived");
            return send(res, r.ok ? 200 : 404, r);
          }
          if (url.pathname === "/api/review/save" && deps.review) {
            if (typeof body.text !== "string" || !body.text.trim()) return send(res, 400, { error: "bad request" });
            const r = deps.review.save(body.text);
            return send(res, r.ok ? 200 : 422, r);
          }
          if (url.pathname === "/api/worktree/remove" && deps.worktrees) {
            const scope = body.all === true ? "all-safe" : String(body.id || "");
            if (body.confirm !== true || (scope !== "all-safe" && !ID_RE.test(scope))) return send(res, 400, { error: "confirmation needed" }); // deleting needs an explicit yes from the page
            const r = deps.worktrees.remove(scope);
            return send(res, r.ok ? 200 : 409, r);
          }
          if (url.pathname === "/api/settings/save" && deps.settings) {
            const p = {};
            if (body.times !== undefined) { if (!Array.isArray(body.times) || body.times.length > 8 || body.times.some((t) => typeof t !== "string" || t.length > 8)) return send(res, 400, { error: "bad request" }); p.times = body.times; }
            if (body.notify !== undefined) { if (typeof body.notify !== "string") return send(res, 400, { error: "bad request" }); p.notify = body.notify; }
            if (body.weekdays !== undefined) { if (typeof body.weekdays !== "boolean") return send(res, 400, { error: "bad request" }); p.weekdays = body.weekdays; }
            const r = deps.settings.save(p);
            return send(res, r.ok ? 200 : 400, r);
          }
          if (url.pathname === "/api/tour/done" && deps.tour) { deps.tour.set(); return send(res, 200, { ok: true }); }
          if (url.pathname === "/api/settings/test" && deps.settings) {
            if (body.confirm !== true) return send(res, 400, { error: "confirmation needed" });
            return send(res, 200, deps.settings.test());
          }
          if (url.pathname === "/api/refresh") { deps.refresh(); return send(res, 200, payload()); }
          if (url.pathname === "/api/close") { send(res, 200, { ok: true }); setTimeout(close, 50); return; }
          return send(res, 404, { error: "not found" });
        } catch (e) { return send(res, 500, { error: "server error" }); }
      });
    } catch { send(res, 500, { error: "server error" }); }
  });
  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(deps.port || 0, "127.0.0.1", () => {
      port = server.address().port;
      bump();
      resolve({ port, key, url: `http://127.0.0.1:${port}/?k=${key}`, close });
    });
  });
}

module.exports = { startServer, PAGE, idsOf };
