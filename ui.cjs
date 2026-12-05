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
  return s;
}

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Session Digest</title>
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
.wrap{max-width:780px;margin:0 auto;padding:22px max(16px,env(safe-area-inset-right,0px)) 72px max(16px,env(safe-area-inset-left,0px))}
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
.logo{display:inline-grid;place-items:center;width:30px;height:30px;border-radius:9px;background:var(--accent);color:var(--accent-ink);font-weight:800;font-size:13px;margin-right:10px;vertical-align:3px;letter-spacing:-.02em}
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
@media (max-width:520px){.hero .n{font-size:34px}.card .hd{flex-wrap:wrap}.tile .tn{font-size:26px}}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
</style></head><body><div class="wrap">
<header><div class="t"><h1><span class="logo" aria-hidden="true">SD</span>Session Digest</h1><div class="when" id="when"></div></div>
<div class="tools"><button id="ask" class="primary" title="Ask Claude to look at the unclear chats. Opt-in: nothing is sent until you confirm.">Ask Claude</button><button id="tourbtn" title="A one-minute walkthrough of this page">Take the tour</button><button id="refresh">Refresh</button><button id="close">Close</button></div></header>
<p class="intro">Your earlier Claude chats, checked for work you left unfinished, plus old project copies (worktrees) they left on this laptop. It only reads; nothing changes unless you press a button.</p>
<div id="err"></div><div id="panel"></div><div id="main"><div class="sub">Loading...</div></div>
</div><div class="toast" id="toast" role="status" aria-live="polite"></div><script>
(function(){
var K=new URLSearchParams(location.search).get('k')||'', data=null, ticked={}, opened={}, reviews={}, review={state:'idle'}, panel=null, poll=null, wtBusy=null, tourStep=-1, tourDone=true, wtMsg=null, toastT=null, settings=null, setForm=null;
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
  if(x.note)kv+='<div>This chat is old or large. <b>Start a new chat from a short note</b> (about '+esc(x.note.tokens)+' tokens) instead of resuming it.</div><div class="cp"><button data-copy="'+esc(x.restartPrompt||'')+'">Copy restart prompt</button></div>';
  else if(x.resume)kv+='<div>Continue this chat: <code>'+esc(x.resume)+'</code> (re-reads about '+esc(x.ctx)+' tokens)</div><div class="cp"><button data-copy="'+esc(x.resume)+'">Copy command</button></div>';
  var key='d'+x.sid;
  return kv?'<details class="more" data-key="'+key+'"'+(opened[key]?' open':'')+'><summary>Details</summary><div class="kv">'+kv+'</div></details>':'';
}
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
 {s:'#ask',t:'Ask Claude (optional)',x:'For chats the tool cannot judge by wording alone, Claude can take a quick look. It tells you what it would send first and costs tokens only if you confirm.'},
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
function fmtB(b){return b>=1073741824?(b/1073741824).toFixed(1)+' GB':b>=1048576?Math.round(b/1048576)+' MB':Math.max(1,Math.round(b/1024))+' KB';}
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
  h+='<div class="tiles"><a class="tile '+(sessionsLeft?'warn':'good')+'" href="#needs"><span class="tn">'+sessionsLeft+'</span><span class="tl">'+(sessionsLeft===1?'chat needs you':'chats need you')+(sessionsLeft?' (see below)':' - all clear')+'</span></a>'+
    '<a class="tile '+(wsafe.length?'warn':'good')+'" href="#wt"><span class="tn">'+(wsafe.length?fmtB(d.wtSafeBytes||0):'0 MB')+'</span><span class="tl">'+(wsafe.length?'to free: '+wsafe.length+' old worktree'+(wsafe.length===1?'':'s')+' safe to remove':'nothing to clean up')+'</span></a>'+
    (st?'<a class="tile" href="#notif"><span class="tn">'+(st.notify==='off'?'Off':esc((st.times||[]).join(' / ')))+'</span><span class="tl">'+(st.notify==='off'?'notifications are off':'when you are notified')+'</span></a>':'')+'</div>';
  h+='<nav class="jump" aria-label="Jump to a section"><a href="#needs">Needs you</a>'+(wl.length?'<a href="#wt">Free up space</a>':'')+'<a href="#look">Worth a look</a>'+(st?'<a href="#notif">Notifications</a>':'')+'</nav>';
  h+='<div class="sub">'+esc(d.summary||'')+'</div>'+impactLine(d);
  if(total){h+='<div class="bar"><i style="width:'+Math.round((total-left)/total*100)+'%"></i></div><div class="sub">'+(total-left)+' of '+total+' items ticked</div>';}
  if(!(d.needs||[]).length||(total&&!left)){h+='<div class="card clear"><b>All clear</b>Nothing is waiting on you.</div>';}
  if((d.needs||[]).length){
    h+='<h2 id="needs">Needs you</h2><div class="secsub">Chats that seem to end with something still open. Tick an item when it is done, Snooze to look at it tomorrow, or Skip if it is not yours. Tick marks only change this list, never your chats.</div>';
    d.needs.forEach(function(x){
      h+='<div class="card"><div class="hd"><h3>'+esc(x.title)+'</h3><span class="ago">'+esc(x.ago)+'</span><button class="ex" data-explain="'+esc(x.sid)+'" title="Ask Claude about this chat only">'+(reviews[x.sid]?'Ask again':'Explain')+'</button></div>'+x.items.map(itemRow).join('')+takeHtml(x.sid)+details(x)+'</div>';
    });
  }
  var maybe=(d.maybe||[]).map(function(i){var t=ticked[i.id];return '<div class="li'+(t?' ticked':'')+'"><input type="checkbox" aria-label="Hide" data-act="done" data-id="'+esc(i.id)+'"'+(t?' checked':'')+'><div><span class="nm">'+esc(i.title)+'</span><span class="meta">'+esc(i.ago)+'</span><span class="sm">'+esc(i.quote)+'</span>'+takeInline(i.sid)+'</div></div>';}).join('');
  h+=wtSection(d);
  h+='<h2 id="look">Worth a look</h2><div class="secsub">Lower-certainty finds. Open a group to see them; none of these need action today.</div>';
  h+=fold('maybe','Maybe open',(d.maybe||[]).length,'guessed from wording only',maybe,false);
  var old=(d.old||[]).map(function(x){return '<div class="li"><div><span class="nm">'+esc(x.title)+'</span><span class="meta">'+esc(x.ago)+'</span><span class="sm">'+esc(x.advice)+'</span></div></div>';}).join('');
  h+=fold('old','Old or large chats',(d.old||[]).length,'restart fresh, do not resume',old,false);
  var uns=(d.unsaved||[]).map(function(x){return '<div class="li"><div><span class="nm">'+esc(x.title)+'</span><span class="meta">'+esc(x.ago)+'</span><span class="sm">'+esc(x.text)+'</span></div></div>';}).join('');
  h+=fold('uns','Unsaved work in finished chats',(d.unsaved||[]).length,'',uns,false);
  var cont=(d.continued||[]).map(function(x){return '<div class="li"><div><span class="nm">'+esc(x.title)+'</span><span class="sm">Carried on in: '+esc(x.into)+'</span>'+takeInline(x.sid)+'</div></div>';}).join('');
  h+=fold('cont','Carried on in a newer chat',(d.continued||[]).length,'probably nothing to do',cont,false);
  var unc=(d.unclear||[]).map(function(x){return '<div class="li"><div><span class="nm">'+esc(x.title)+'</span><span class="meta">'+esc(x.ago)+'</span><span class="sm">'+esc(x.quote)+'</span>'+takeInline(x.sid)+'</div></div>';}).join('');
  h+=fold('unc','Could not tell',(d.unclear||[]).length,'no clear ending',unc,false);
  var dn=(d.done||[]).map(function(i){var t=ticked[i.id];return '<div class="li'+(t?' ticked':'')+'"><input type="checkbox" aria-label="Not actually done" data-act="wrong" data-id="'+esc(i.id)+'"'+(t?' checked':'')+'><div><span class="nm">'+esc(i.title)+'</span><span class="meta">'+esc(i.ago)+'</span><span class="sm">'+esc(i.why)+(t?' (will reopen at the next refresh)':'')+'</span></div></div>';}).join('');
  h+=fold('done','Looks finished',(d.done||[]).length,'tick one that is not',dn,false);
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
function drawPanel(){document.getElementById('panel').innerHTML=panelHtml();}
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
function apply(r){var firstLoad=!data;syncForm();data=r.data;if(r.tourDone===false)tourDone=false;settings=r.settings||settings;ticked=r.ticked||{};reviews=r.reviews||{};review=r.review||{state:'idle'};render();showErr('');if(review.state==='running')startPoll();if(firstLoad&&!tourDone&&tourStep<0){tourDone=true;api('/api/tour/done',{}).catch(function(){});setTimeout(tourStart,400);}}
function load(){return api('/api/data').then(apply).catch(function(e){showErr('Could not load the digest: '+e.message);});}
document.addEventListener('keydown',function(e){if(tourStep<0)return;if(e.key==='Escape')tourEnd();else if(e.key==='ArrowRight'||e.key==='Enter'){if(e.target&&e.target.tagName==='BUTTON'&&e.key==='Enter')return;tourGo(tourStep+1);}else if(e.key==='ArrowLeft')tourGo(tourStep-1);});
document.addEventListener('toggle',function(e){var k=e.target&&e.target.getAttribute&&e.target.getAttribute('data-key');if(k)opened[k]=e.target.open;},true);
document.addEventListener('click',function(e){
  var tr=e.target.closest('[data-tour],#tourbtn');
  if(tr){var ta=tr.getAttribute('data-tour');if(tr.id==='tourbtn'){tourStart();return;}if(ta==='skip'){tourEnd();return;}if(ta==='back'){tourGo(tourStep-1);return;}if(ta==='next'){tourGo(tourStep+1);return;}}
  var el=e.target.closest('[data-act],[data-copy],[data-pn],[data-explain],[data-wt],[data-st],#ask,#refresh,#close'); if(!el)return;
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
  if(el.hasAttribute('data-explain')){openPanel(el.getAttribute('data-explain'));window.scrollTo({top:0,behavior:'smooth'});return;}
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
        const d = readData(); if (d) { delete d.pack; delete d.wtPaths; } // excerpts and folder paths stay on the server; the page never needs them
        return send(res, 200, { data: d, ticked: deps.readTicks(), reviews: deps.review ? deps.review.reviews() : {}, review: deps.review ? deps.review.status() : { state: "idle" }, settings: deps.settings ? deps.settings.get() : null, tourDone: deps.tour ? deps.tour.done() : true });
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
          if (url.pathname === "/api/refresh") { deps.refresh(); const d = readData(); if (d) { delete d.pack; delete d.wtPaths; } return send(res, 200, { data: d, ticked: deps.readTicks(), reviews: deps.review ? deps.review.reviews() : {}, review: deps.review ? deps.review.status() : { state: "idle" }, settings: deps.settings ? deps.settings.get() : null, tourDone: deps.tour ? deps.tour.done() : true }); }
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
