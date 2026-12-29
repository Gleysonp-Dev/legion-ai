#!/usr/bin/env node
/**
 * Legion Mission Control — a live local dashboard of your AI team.
 *
 *   node mission-control.js [--port 4777] [--no-open] [--no-token]
 *
 * Shows agents working right now, the activity feed, token cost per agent, the team
 * scoreboard (approvals vs corrections), lessons learned, memory and council verdicts.
 * Listens on 127.0.0.1 only, behind a per-run random token in the URL
 * (--no-token disables it). Zero dependencies, Node 18+.
 */
'use strict';
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const mem = require('./memory.js');
let codexWatch = null;
try { codexWatch = require('./codex-watch.js'); } catch { /* optional */ }
let geminiWatch = null;
try { geminiWatch = require('./gemini-watch.js'); } catch { /* optional */ }

const args = process.argv.slice(2);
const opt = (f, d) => { const i = args.indexOf(f); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const PORT = Number(opt('--port', process.env.LEGION_PORT || 4777));
// Per-run token: state includes memory, lessons and prompt snippets, so even
// local processes must present it. The printed/opened URL carries it.
const TOKEN = args.includes('--no-token') ? null : crypto.randomBytes(24).toString('hex');
function authorized(req, url) {
  if (!TOKEN) return true;
  const given = String(req.headers['x-legion-token'] || url.searchParams.get('t') || '');
  const a = Buffer.from(given), b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const dashboardUrl = () => `http://127.0.0.1:${PORT}` + (TOKEN ? `/?t=${TOKEN}` : '');
const EVENTS = path.join(mem.LEGION_HOME, 'events.jsonl');
let VERSION = '';
for (const f of [path.join(__dirname, '..', 'package.json'), path.join(mem.LEGION_HOME, 'version.json')]) {
  try { VERSION = JSON.parse(fs.readFileSync(f, 'utf8')).version; if (VERSION) break; } catch { /* try next */ }
}

function councilReports(limit = 8) {
  const dir = path.join(mem.LEGION_HOME, 'council');
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort().reverse().slice(0, limit); } catch { return []; }
  return files.map(f => {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      const list = d.reviews || d.results || [];
      return { file: f.replace(/\.json$/, '.md'), mode: d.mode, consensus: d.consensus || null, findings: (d.findings || []).length, reviewers: list.map(r => r.key), failed: list.filter(r => !r.ok).map(r => `${r.key}: ${r.error || 'failed'}`), answered: list.filter(r => r.ok).length, at: f.slice(0, 19).replace(/T(\d\d)-(\d\d)-(\d\d)/, ' $1:$2:$3') };
    } catch { return null; }
  }).filter(Boolean);
}

// Most recent session of any tool: Claude Code transcript (via hooks), Codex session log or Gemini CLI chat log.
function cost(d) {
  const cands = [];
  try {
    if (d.session && d.session.transcript && fs.existsSync(d.session.transcript)) cands.push({ t: fs.statSync(d.session.transcript).mtimeMs, get: () => mem.claudeUsage(d.session.transcript) });
  } catch { /* ignore */ }
  try {
    const f = mem.newestFile(path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions'), /\.jsonl$/);
    if (f) cands.push({ t: fs.statSync(f).mtimeMs, get: () => mem.codexUsage(f) });
  } catch { /* ignore */ }
  try {
    const g = mem.newestGeminiUsage();
    if (g) cands.push({ t: g.mtime, get: () => g });
  } catch { /* ignore */ }
  cands.sort((a, b) => b.t - a.t);
  for (const c of cands) {
    try {
      const u = c.get();
      if (!u) continue;
      if (u.tool === 'Codex' || u.tool === 'Gemini') {
        // Subagents run outside the main log: add the ones that finished during this turn.
        const since = u.turnStart ? Date.parse(u.turnStart) : 0;
        const tool = u.tool.toLowerCase();
        for (const e of mem.readEvents(400)) {
          if (e.type !== 'agent-end' || e.tool !== tool || Date.parse(e.ts) < since) continue;
          const a = u.agents[e.agent] || (u.agents[e.agent] = { calls: 0, tokens: 0, ms: 0, tools: 0 });
          a.calls++; a.tokens += e.tokens || 0;
        }
      }
      return u;
    } catch { /* next */ }
  }
  return null;
}

function state() {
  const d = mem.load();
  return {
    version: VERSION,
    home: mem.LEGION_HOME.replace(os.homedir(), '~'),
    rules: d.rules,
    lang: d.lang,
    scores: mem.teamRecord(d).all,
    lessons: mem.listLessons().map(l => ({ target: l.target, count: l.count, items: l.body.split('\n').filter(x => x.startsWith('- ')).map(x => x.slice(2)) })),
    pending: d.pendingLessons || [],
    usage: d.usage,
    council: councilReports(),
    cost: cost(d),
    events: mem.readEvents(400)
  };
}

const HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Legion Mission Control</title>
<style>
:root{
 --bg:#0a0d1c;--bg2:#0e1230;--panel:#141936;--panel2:#1a2050;--line:#262d63;--line2:#333c80;
 --text:#eef0ff;--muted:#9aa3d6;--faint:#6b74ad;--accent:#ffb547;--blue:#7c8cff;--cyan:#4fd8e8;
 --ok:#3ddc97;--bad:#ff6b81;--warn:#ffc24d;--radius:16px;
 --shadow:0 10px 30px rgba(2,4,20,.45);
}
*{box-sizing:border-box}
html{scrollbar-color:var(--line2) transparent}
body{margin:0;color:var(--text);font:14px/1.5 "Segoe UI",system-ui,-apple-system,Roboto,Helvetica,Arial,sans-serif;
 background:radial-gradient(1100px 520px at 85% -10%,rgba(124,140,255,.20),transparent 60%),
 radial-gradient(900px 480px at -10% 0%,rgba(255,181,71,.10),transparent 55%),
 linear-gradient(180deg,var(--bg2),var(--bg) 340px);min-height:100vh}
::-webkit-scrollbar{width:9px;height:9px}::-webkit-scrollbar-thumb{background:var(--line2);border-radius:6px}::-webkit-scrollbar-track{background:transparent}
header{position:sticky;top:0;z-index:5;display:flex;align-items:center;gap:14px;padding:14px 26px;
 background:rgba(10,13,28,.82);backdrop-filter:blur(12px);border-bottom:1px solid var(--line)}
.logo{width:42px;height:42px;flex:none;border-radius:12px;background:linear-gradient(145deg,#2b2370,#171238);
 border:1px solid var(--line2);display:grid;place-items:center;box-shadow:var(--shadow)}
header h1{font-size:18px;margin:0;font-weight:700;letter-spacing:.01em}
header h1 .mc{color:var(--accent);font-weight:600}
.sub{color:var(--muted);font-size:12px;word-break:break-all}
.live{margin-left:auto;display:flex;align-items:center;gap:9px;color:var(--muted);font-size:12.5px;
 border:1px solid var(--line);background:rgba(20,25,54,.7);padding:7px 13px;border-radius:999px;white-space:nowrap}
.dot{width:9px;height:9px;border-radius:50%;background:var(--bad);flex:none}
.dot.on{background:var(--ok);box-shadow:0 0 0 0 rgba(61,220,151,.55);animation:pulse 1.8s infinite}
@keyframes pulse{70%{box-shadow:0 0 0 8px rgba(61,220,151,0)}100%{box-shadow:0 0 0 0 rgba(61,220,151,0)}}
main{display:grid;gap:18px;padding:22px 26px 8px;grid-template-columns:repeat(12,1fr);max-width:1560px;margin:0 auto}
.card{background:linear-gradient(180deg,rgba(26,32,80,.55),rgba(20,25,54,.85));border:1px solid var(--line);
 border-radius:var(--radius);padding:18px 20px;min-width:0;box-shadow:var(--shadow)}
.card h2{font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:var(--muted);margin:0 0 14px;
 font-weight:700;display:flex;align-items:center;gap:9px}
.card h2::before{content:"";width:7px;height:7px;border-radius:2px;background:var(--accent);flex:none}
.card h2 .count{margin-left:auto;letter-spacing:0;text-transform:none;color:var(--faint);font-weight:600;font-size:12px}
.kpis{grid-column:span 12;display:grid;grid-template-columns:repeat(4,1fr);gap:18px}
.kpi{position:relative;overflow:hidden;padding:18px 20px 16px}
.kpi::before{content:"";position:absolute;inset:0 0 auto 0;height:3px;background:linear-gradient(90deg,var(--blue),var(--cyan))}
.kpi:nth-child(1)::before{background:linear-gradient(90deg,var(--accent),#ff8a5c)}
.kpi:nth-child(3)::before{background:linear-gradient(90deg,var(--ok),var(--cyan))}
.kpi:nth-child(4)::before{background:linear-gradient(90deg,#b07cff,var(--blue))}
.kpi .v{font-size:34px;font-weight:800;line-height:1.1;font-variant-numeric:tabular-nums;letter-spacing:-.01em}
.kpi .l{color:var(--muted);font-size:12.5px;margin-top:4px}
.c6{grid-column:span 6}.c4{grid-column:span 4}.c8{grid-column:span 8}.c12{grid-column:span 12}
@media (max-width:1100px){.c8,.c4{grid-column:span 12}}
@media (max-width:860px){.c6{grid-column:span 12}.kpis{grid-template-columns:repeat(2,1fr)}main{padding:16px 14px 4px}header{padding:12px 16px}}
@media (max-width:480px){.kpis{grid-template-columns:1fr 1fr;gap:12px}.kpi .v{font-size:26px}}
.running{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:10px;margin-bottom:14px}
.running:empty{display:none}
.agent{background:var(--panel2);border:1px solid var(--line2);border-radius:12px;padding:11px 13px;display:flex;gap:10px;align-items:center;min-width:0}
.agent .spin{width:10px;height:10px;flex:none;border-radius:50%;background:var(--accent);box-shadow:0 0 10px rgba(255,181,71,.8);animation:blink 1s infinite alternate}
@keyframes blink{to{opacity:.35}}
.agent .nm{font-weight:700;font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.agent .mt{color:var(--muted);font-size:11.5px;font-variant-numeric:tabular-nums}
.feed{list-style:none;margin:0;padding:0;max-height:392px;overflow:auto}
.feed li{display:grid;grid-template-columns:58px 12px 1fr;gap:10px;padding:8px 2px;border-bottom:1px solid rgba(38,45,99,.55);font-size:13px;align-items:baseline}
.feed li:last-child{border-bottom:none}
.feed time{color:var(--faint);font-variant-numeric:tabular-nums;font-size:12px}
.feed .ic{width:8px;height:8px;border-radius:50%;background:var(--faint);justify-self:center;transform:translateY(-1px)}
.feed .ic.start{background:var(--accent)}.feed .ic.end{background:var(--ok)}.feed .ic.skill{background:var(--cyan)}
.feed .ic.prompt{background:var(--blue)}.feed .ic.feedback{background:#b07cff}.feed .ic.lsn{background:var(--warn)}
.feed .ic.council{background:#ff8a5c}.feed .ic.session{background:var(--ok)}
.feed li.empty{display:block}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{text-align:left;padding:8px 6px;border-bottom:1px solid rgba(38,45,99,.55);vertical-align:middle}
tr:last-child td{border-bottom:none}
tbody tr:hover td{background:rgba(124,140,255,.06)}
th{color:var(--faint);font-weight:600;font-size:11px;letter-spacing:.1em;text-transform:uppercase}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
.bar{height:8px;background:rgba(38,45,99,.7);border-radius:5px;overflow:hidden;min-width:56px}
.bar i{display:block;height:100%;border-radius:5px;background:linear-gradient(90deg,var(--blue),var(--cyan));transition:width .5s ease}
.empty{color:var(--muted);font-style:italic;margin:4px 0}
.tag{font-size:11px;padding:1px 8px;border-radius:999px;border:1px solid var(--line2);color:var(--muted);white-space:nowrap}
.pill{display:inline-block;font-size:11.5px;font-weight:700;padding:2px 10px;border-radius:999px;border:1px solid}
.pill.ok{color:var(--ok);border-color:rgba(61,220,151,.45);background:rgba(61,220,151,.1)}
.pill.warn{color:var(--warn);border-color:rgba(255,194,77,.45);background:rgba(255,194,77,.1)}
.pill.bad{color:var(--bad);border-color:rgba(255,107,129,.45);background:rgba(255,107,129,.1)}
.pill.info{color:var(--cyan);border-color:rgba(79,216,232,.4);background:rgba(79,216,232,.08)}
.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}
.lesson{border-left:3px solid var(--warn);background:rgba(255,194,77,.05);border-radius:0 10px 10px 0;padding:9px 13px;margin-bottom:10px}
.lesson b{font-size:13.5px}
ul.plain{margin:6px 0 0;padding-left:17px}ul.plain li{margin:3px 0;color:#d8dcff}
.memory li{margin:5px 0}
footer{color:var(--faint);font-size:12px;padding:14px 26px 28px;max-width:1560px;margin:0 auto}
code{background:var(--panel2);border:1px solid var(--line);padding:1px 7px;border-radius:6px;font-size:12px}
.note{color:var(--muted);font-size:12.5px;margin:10px 0 0}
</style></head><body>
<header>
<div class="logo"><svg width="30" height="30" viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="11" fill="#ffb547"/><circle cx="50" cy="50" r="5" fill="#fff4d6"/><g fill="#8b9bff" id="ring"></g></svg></div>
<div><h1>Legion <span class="mc">Mission Control</span></h1><div class="sub" id="sub">your AI team, live</div></div>
<div class="live"><span class="dot" id="dot"></span><span id="livetxt">connecting…</span></div>
</header>
<main>
<section class="kpis">
 <div class="card kpi"><div class="v" id="k-running">0</div><div class="l">agents working now</div></div>
 <div class="card kpi"><div class="v" id="k-runs">0</div><div class="l">agent runs (recent)</div></div>
 <div class="card kpi"><div class="v" id="k-approval">—</div><div class="l">approval rate</div></div>
 <div class="card kpi"><div class="v" id="k-tokens">—</div><div class="l" id="k-tokens-l">tokens this session</div></div>
</section>
<section class="card c8"><h2>Live activity<span class="count" id="feed-count"></span></h2><div class="running" id="running"></div><ul class="feed" id="feed"></ul></section>
<section class="card c4"><h2>Cost this session</h2><div id="cost"></div></section>
<section class="card c6"><h2>Team scoreboard</h2><div id="scores"></div></section>
<section class="card c6"><h2>Council verdicts</h2><div id="council"></div></section>
<section class="card c6"><h2>Lessons learned</h2><div id="lessons"></div></section>
<section class="card c6"><h2>What Legion knows about you</h2><div id="memory"></div></section>
</main>
<footer id="foot"></footer>
<script>
const $=id=>document.getElementById(id);
const esc=s=>String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const fmt=n=>n==null?'—':n>=1e6?(n/1e6).toFixed(2)+'M':n>=1e3?(n/1e3).toFixed(1)+'k':String(n);
const CLS={'agent-start':'start','agent-end':'end','skill':'skill','prompt':'prompt','feedback':'feedback','lesson':'lsn','council-start':'council','council-end':'council','council-skip':'council','session':'session','turn-end':''};
(function ring(){const g=document.getElementById('ring');for(let i=0;i<10;i++){const a=-Math.PI/2+i*Math.PI/5,x=50+32*Math.cos(a),y=50+32*Math.sin(a);g.insertAdjacentHTML('beforeend','<circle cx="'+x.toFixed(1)+'" cy="'+y.toFixed(1)+'" r="5.5"/>');}})();
let events=[], running=new Map(), S=null;
function describe(e){
  switch(e.type){
    case 'agent-start':return '<b>'+esc(e.agent||'agent')+'</b> started'+(e.task?' — '+esc(e.task):'')+' <span class="tag">'+esc(e.tool||'')+'</span>';
    case 'agent-end':return '<b>'+esc(e.agent||'agent')+'</b> finished'+(e.tokens?' · '+fmt(e.tokens)+' tokens':'')+(e.ms?' · '+Math.round(e.ms/1000)+'s':'')+(e.status&&e.status!=='completed'?' <span class="bad">'+esc(e.status)+'</span>':'');
    case 'skill':return 'used pack <b>'+esc(e.skill)+'</b>';
    case 'prompt':return '<span style="color:var(--muted)">you:</span> '+esc(e.text);
    case 'feedback':return (e.verdict==='up'?'<span class="ok">approved</span>':'<span class="bad">corrected</span>')+' work by '+esc((e.targets||[]).join(', '));
    case 'lesson':return 'lesson for <b>'+esc(e.target)+'</b>: '+esc(e.text);
    case 'council-start':return 'council asked '+esc((e.reviewers||[]).join(', '))+' to '+esc(e.mode);
    case 'council-end':return 'council '+(e.consensus&&e.consensus!=='no-verdict'?'verdict: <b>'+esc(e.consensus)+'</b>'+(e.findings!=null?' · '+e.findings+' findings':''):(e.failed||[]).length&&(e.failed.length>=(e.reviewers||[]).length)?'<b>failed</b> — '+esc(e.failed.join('; ')):'answered ('+esc(e.mode||'ask')+')')+((e.failed||[]).length&&e.consensus&&e.consensus!=='no-verdict'?' · <span class="warn">'+esc(e.failed.join('; '))+'</span>':'');
    case 'council-skip':return 'council skipped — '+esc(e.reason||'no reviewer available');
    case 'session':return 'session started in '+esc(e.tool);
    case 'turn-end':return '<span style="color:var(--muted)">turn finished</span>';
    default:return esc(e.type);
  }
}
function track(e){
  const key=e.id||e.agent;
  if(e.type==='agent-start')running.set(key,e);
  if(e.type==='agent-end'){ if(running.has(key))running.delete(key); else { for(const [k,v] of running) if(v.agent===e.agent){running.delete(k);break;} } }
  if(e.type==='turn-end'||e.type==='session'){ for(const [k,v] of running) if(Date.now()-Date.parse(v.ts)>30*60e3) running.delete(k); }
}
function renderFeed(){
  $('feed').innerHTML=events.slice(-120).reverse().map(e=>'<li><time>'+new Date(e.ts).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})+'</time><span class="ic '+(CLS[e.type]||'')+'"></span><span>'+describe(e)+'</span></li>').join('')||'<li class="empty">No activity yet. Start Claude Code, Codex, Gemini CLI or Cursor and use Legion.</li>';
  $('feed-count').textContent=events.length?events.length+' events':'';
  const now=Date.now();
  $('running').innerHTML=[...running.values()].map(e=>'<div class="agent"><span class="spin"></span><div style="min-width:0"><div class="nm">'+esc(e.agent)+'</div><div class="mt">'+esc(e.tool||'')+' · '+Math.max(0,Math.round((now-Date.parse(e.ts))/1000))+'s</div></div></div>').join('');
  $('k-running').textContent=running.size;
  $('k-runs').textContent=events.filter(e=>e.type==='agent-end').length;
}
function renderState(){
  if(!S)return;
  $('sub').textContent=(S.version?'v'+S.version+' · ':'')+S.home;
  const sc=S.scores||[]; const up=sc.reduce((a,r)=>a+r.up,0), dn=sc.reduce((a,r)=>a+r.down,0);
  $('k-approval').textContent=up+dn?Math.round(up*100/(up+dn))+'%':'—';
  if(S.cost){const m=S.cost.main;const ag=Object.values(S.cost.agents||{}).reduce((a,x)=>a+x.tokens,0);$('k-tokens').textContent=fmt(m.input+m.cacheWrite+m.output+ag);$('k-tokens-l').textContent='tokens this '+S.cost.tool+(S.cost.tool==='Claude Code'?' session':' turn');
    const rows=[['main conversation',m.input+m.cacheWrite+m.output]].concat(Object.entries(S.cost.agents||{}).map(([k,v])=>[k,v.tokens])).sort((a,b)=>b[1]-a[1]);
    const max=Math.max(1,...rows.map(r=>r[1]));
    $('cost').innerHTML='<table><tbody>'+rows.map(r=>'<tr><td>'+esc(r[0])+'</td><td style="width:42%"><div class="bar"><i style="width:'+(r[1]*100/max).toFixed(1)+'%"></i></div></td><td class="num">'+fmt(r[1])+'</td></tr>').join('')+'</tbody></table><p class="note">+ '+fmt(m.cacheRead)+' tokens re-read from cache (cheap)</p>';
  } else $('cost').innerHTML='<p class="empty">Appears after your first Claude Code, Codex or Gemini CLI session with Legion installed.</p>';
  $('scores').innerHTML=sc.length?'<table><thead><tr><th>agent / pack</th><th class="num">uses</th><th class="num">approved</th><th class="num">corrected</th><th style="width:32%">reliability</th></tr></thead><tbody>'+sc.slice(0,15).map(r=>{const n=r.up+r.down,p=n?r.up/n:null;return '<tr><td><b>'+esc(r.name)+'</b></td><td class="num">'+r.uses+'</td><td class="num ok">'+r.up+'</td><td class="num '+(r.down?'bad':'')+'">'+r.down+'</td><td>'+(p==null?'<span class="empty">no feedback</span>':'<div style="display:flex;gap:8px;align-items:center"><div class="bar" style="flex:1"><i style="width:'+Math.max(3,p*100).toFixed(0)+'%;background:'+(p>=.75?'linear-gradient(90deg,#2bb673,var(--ok))':p<.5?'linear-gradient(90deg,#e0526e,var(--bad))':'linear-gradient(90deg,#e09a2b,var(--warn))')+'"></i></div><span>'+Math.round(p*100)+'%</span></div>')+'</td></tr>'}).join('')+'</tbody></table>':'<p class="empty">No feedback yet. Say “perfeito” or “não era isso” after Legion works and the scoreboard fills in.</p>';
  const C={approve:'<span class="pill ok">approve</span>',changes:'<span class="pill warn">changes</span>',reject:'<span class="pill bad">reject</span>'};
  $('council').innerHTML=(S.council||[]).length?'<table><thead><tr><th>when</th><th>mode</th><th>reviewers</th><th>verdict</th><th class="num">findings</th></tr></thead><tbody>'+S.council.map(c=>'<tr><td>'+esc(c.at)+'</td><td>'+esc(c.mode)+'</td><td>'+esc(c.reviewers.join(', '))+'</td><td>'+(c.consensus&&c.consensus!=='no-verdict'?(C[c.consensus]||esc(c.consensus))+(c.failed.length?' <span class="warn" title="'+esc(c.failed.join('; '))+'">'+esc(c.failed.join('; ').slice(0,60))+'</span>':''):c.failed.length&&!c.answered?'<span class="pill bad" title="'+esc(c.failed.join('; '))+'">failed</span>':c.mode==='ask'?'<span class="pill info">'+c.answered+' opinion(s)</span>'+(c.failed.length?' <span class="warn">'+esc(c.failed.join('; ').slice(0,60))+'</span>':''):'—')+'</td><td class="num">'+c.findings+'</td></tr>').join('')+'</tbody></table>':'<p class="empty">No council runs yet. In a project run <code>node ~/.legion/bin/legion.js council review</code> (Windows: <code>$HOME\\.legion\\bin\\legion.js</code>).</p>';
  const L=S.lessons||[];
  $('lessons').innerHTML=(L.length?L.map(l=>'<div class="lesson"><b>'+esc(l.target)+'</b> <span class="tag">'+l.count+'</span><ul class="plain">'+l.items.slice(-4).map(i=>'<li>'+esc(i).replace(/_\((\d{4}-\d\d-\d\d)\)_/,'<span class="tag">$1</span>')+'</li>').join('')+'</ul></div>').join(''):'<p class="empty">No lessons yet — they are written when work needs rework.</p>')+((S.pending||[]).length?'<p class="warn">'+S.pending.length+' correction(s) waiting to become lessons.</p>':'');
  const R=S.rules||[];
  $('memory').innerHTML=R.length?'<ul class="plain memory">'+R.slice(0,20).map(r=>'<li>'+esc(r.text)+' <span class="tag">'+esc(r.category)+'</span></li>').join('')+'</ul>':'<p class="empty">Nothing yet. Say “a partir de agora…” or “always…” and Legion remembers.</p>';
  $('foot').innerHTML='Local only — data lives in <code>'+esc(S.home)+'</code>. Nothing is sent anywhere.';
}
const Q=(()=>{const t=new URLSearchParams(location.search).get('t');return t?'?t='+encodeURIComponent(t):''})();
async function refresh(){try{S=await (await fetch('/api/state'+Q)).json();events=S.events||[];running.clear();events.forEach(track);renderState();renderFeed();}catch(e){}}
function live(){
  const es=new EventSource('/api/events'+Q);
  es.onopen=()=>{$('dot').classList.add('on');$('livetxt').textContent='live';};
  es.onerror=()=>{$('dot').classList.remove('on');$('livetxt').textContent='reconnecting…';};
  es.onmessage=m=>{try{const e=JSON.parse(m.data);events.push(e);track(e);renderFeed();if(/feedback|lesson|council-end|agent-end|session/.test(e.type))refresh();}catch(_){}};
}
refresh().then(live);setInterval(renderFeed,1000);setInterval(refresh,15000);
</script></body></html>`;

function sendJSON(res, obj) { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); }

const server = http.createServer((req, res) => {
  const host = String(req.headers.host || '').split(':')[0];
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) { res.writeHead(403); return res.end('forbidden'); } // DNS-rebinding guard
  const parsed = new URL(req.url, 'http://127.0.0.1');
  if (!authorized(req, parsed)) { res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('unauthorized — open the dashboard URL printed in the terminal (it carries the access token)'); }
  const url = parsed.pathname;
  if (url === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(HTML); }
  if (url === '/api/state') return sendJSON(res, state());
  if (url === '/api/events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(': connected\n\n');
    let pos = 0; try { pos = fs.statSync(EVENTS).size; } catch { pos = 0; }
    let buf = '';
    const tick = () => {
      let size = 0; try { size = fs.statSync(EVENTS).size; } catch { return; }
      if (size < pos) pos = 0; // rotated
      if (size === pos) return;
      const fd = fs.openSync(EVENTS, 'r'); const chunk = Buffer.alloc(size - pos);
      fs.readSync(fd, chunk, 0, chunk.length, pos); fs.closeSync(fd); pos = size;
      buf += chunk.toString('utf8');
      const lines = buf.split('\n'); buf = lines.pop();
      for (const l of lines) if (l.trim()) res.write(`data: ${l}\n\n`);
    };
    const t = setInterval(tick, 800); const ka = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => { clearInterval(t); clearInterval(ka); });
    return;
  }
  res.writeHead(404); res.end('not found');
});

function openBrowser(url) {
  try {
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
  } catch { /* print URL only */ }
}

if (require.main === module) {
  server.on('error', e => {
    if (e.code === 'EADDRINUSE') { console.log(`Mission Control is already running on port ${PORT} — use the URL printed by that process (it carries its access token), or stop it and start again.`); }
    else console.error(e.message);
  });
  // Codex and Gemini CLI have no hooks: follow their session logs while the dashboard is open.
  const watchers = [codexWatch, geminiWatch].filter(Boolean);
  if (watchers.length) { const w = () => { for (const x of watchers) { try { x.scan(); } catch { /* keep serving */ } } }; w(); setInterval(w, 2000).unref(); }
  server.listen(PORT, '127.0.0.1', () => {
    const url = dashboardUrl();
    console.log(`⚔  Legion Mission Control → ${url}   (Ctrl+C to stop)`);
    if (!args.includes('--no-open')) openBrowser(url);
  });
}
module.exports = { server, state, authorized, TOKEN };
