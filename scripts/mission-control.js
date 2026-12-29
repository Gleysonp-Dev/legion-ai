#!/usr/bin/env node
/**
 * Legion Mission Control — a live local dashboard of your AI team.
 *
 *   node mission-control.js [--port 4777] [--no-open] [--no-token]
 *
 * Sidebar app with five views: Overview (live workstations with maestro dispatch,
 * KPIs, activity/token chart),
 * Agents (the full 80-agent roster by team, with live status), Activity (filterable
 * timeline), Council (verdict history) and Memory (lessons, rules, scoreboard).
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
    roster: ROSTER,
    cost: cost(d),
    events: mem.readEvents(400)
  };
}

// The 80-agent roster (10 teams x 8), embedded so the installed dashboard is
// self-contained. Kept in sync with catalog.json by the Mission Control test.
const ROSTER = [{"id": "command", "name": "Command Center", "agents": ["conductor", "task-splitter", "integrator", "chief-reviewer", "memory-curator", "context-scout", "qa-gatekeeper", "risk-assessor"]}, {"id": "backend", "name": "Architecture & Backend", "agents": ["software-architect", "backend-engineer", "api-designer", "database-architect", "microservices-engineer", "integration-engineer", "realtime-engineer", "auth-specialist"]}, {"id": "frontend", "name": "Frontend, Mobile & Devices", "agents": ["frontend-architect", "ui-engineer", "react-specialist", "css-stylist", "mobile-engineer", "accessibility-expert", "web-performance-tuner", "iot-engineer"]}, {"id": "data-ai", "name": "Data & AI", "agents": ["data-engineer", "data-analyst", "ml-engineer", "llm-engineer", "prompt-engineer", "rag-specialist", "data-visualizer", "analytics-engineer"]}, {"id": "infra", "name": "Infrastructure & DevOps", "agents": ["devops-engineer", "cloud-architect", "ci-cd-engineer", "container-specialist", "sre-engineer", "observability-engineer", "cost-optimizer", "release-manager"]}, {"id": "quality", "name": "Quality Engineering", "agents": ["test-architect", "unit-tester", "e2e-tester", "debugger", "code-reviewer", "refactoring-expert", "performance-engineer", "legacy-modernizer"]}, {"id": "security", "name": "Security & Compliance", "agents": ["security-auditor", "appsec-engineer", "threat-modeler", "secrets-guardian", "dependency-auditor", "privacy-engineer", "compliance-analyst", "cloud-security-engineer"]}, {"id": "product", "name": "Product & Design", "agents": ["product-manager", "ux-researcher", "ux-designer", "ui-designer", "requirements-analyst", "design-system-builder", "growth-strategist", "roadmap-planner"]}, {"id": "content", "name": "Content, Docs & Marketing", "agents": ["technical-writer", "documentation-engineer", "copywriter", "seo-specialist", "content-strategist", "translator", "social-media-manager", "presentation-designer"]}, {"id": "business", "name": "Business, Research & Operations", "agents": ["business-analyst", "financial-analyst", "market-researcher", "research-analyst", "project-manager", "operations-automator", "legal-researcher", "customer-success-advisor"]}];

const HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Legion Mission Control</title>
<style>
:root{
 --bg:#080b18;--bg2:#0d1130;--panel:#121736;--panel2:#1a2050;--line:#252c60;--line2:#343d84;
 --text:#eef0ff;--muted:#9aa3d6;--faint:#6b74ad;--accent:#ffb547;--blue:#7c8cff;--cyan:#4fd8e8;
 --ok:#3ddc97;--bad:#ff6b81;--warn:#ffc24d;--violet:#b07cff;--radius:16px;
 --shadow:0 12px 32px rgba(2,4,20,.5);--side:238px;
}
*{box-sizing:border-box}
html{scrollbar-color:var(--line2) transparent}
body{margin:0;color:var(--text);font:14px/1.5 "Segoe UI",system-ui,-apple-system,Roboto,Helvetica,Arial,sans-serif;
 background:radial-gradient(1100px 520px at 88% -10%,rgba(124,140,255,.18),transparent 60%),
 radial-gradient(900px 480px at 30% 0%,rgba(255,181,71,.08),transparent 55%),
 linear-gradient(180deg,var(--bg2),var(--bg) 380px);min-height:100vh}
::-webkit-scrollbar{width:9px;height:9px}::-webkit-scrollbar-thumb{background:var(--line2);border-radius:6px}::-webkit-scrollbar-track{background:transparent}
button{font:inherit;color:inherit;background:none;border:none;cursor:pointer}
input,select{font:inherit;color:var(--text);background:rgba(10,13,32,.75);border:1px solid var(--line);border-radius:10px;padding:8px 12px;outline:none}
input:focus,select:focus{border-color:var(--blue);box-shadow:0 0 0 3px rgba(124,140,255,.18)}
/* ---------- sidebar ---------- */
aside{position:fixed;inset:0 auto 0 0;width:var(--side);z-index:20;display:flex;flex-direction:column;gap:6px;
 padding:20px 14px 16px;background:rgba(9,12,28,.92);backdrop-filter:blur(14px);border-right:1px solid var(--line)}
.brand{display:flex;gap:12px;align-items:center;padding:2px 8px 16px;border-bottom:1px solid var(--line);margin-bottom:12px}
.logo{width:44px;height:44px;flex:none;border-radius:13px;background:linear-gradient(145deg,#2b2370,#171238);
 border:1px solid var(--line2);display:grid;place-items:center;box-shadow:var(--shadow)}
.brand h1{font-size:17px;margin:0;line-height:1.15;letter-spacing:.01em}
.brand h1 .mc{display:block;color:var(--accent);font-size:12px;font-weight:700;letter-spacing:.16em;text-transform:uppercase}
nav{display:flex;flex-direction:column;gap:4px}
nav button{display:flex;align-items:center;gap:11px;text-align:left;padding:10px 12px;border-radius:11px;
 color:var(--muted);font-weight:600;font-size:13.5px;border:1px solid transparent;transition:all .15s}
nav button svg{flex:none;opacity:.85}
nav button:hover{color:var(--text);background:rgba(124,140,255,.08)}
nav button.on{color:var(--text);background:linear-gradient(90deg,rgba(255,181,71,.16),rgba(124,140,255,.12));border-color:var(--line2)}
nav button.on svg{color:var(--accent);opacity:1}
nav .badge{margin-left:auto;font-size:11px;font-weight:800;background:var(--accent);color:#241600;border-radius:999px;padding:0 7px;line-height:18px;display:none}
nav .badge.show{display:block}
.sidefoot{margin-top:auto;border-top:1px solid var(--line);padding:13px 8px 0;color:var(--faint);font-size:11.5px;word-break:break-all}
.live{display:flex;align-items:center;gap:8px;color:var(--muted);font-size:12.5px;font-weight:600;margin-bottom:7px}
.dot{width:9px;height:9px;border-radius:50%;background:var(--bad);flex:none}
.dot.on{background:var(--ok);box-shadow:0 0 0 0 rgba(61,220,151,.55);animation:pulse 1.8s infinite}
@keyframes pulse{70%{box-shadow:0 0 0 8px rgba(61,220,151,0)}100%{box-shadow:0 0 0 0 rgba(61,220,151,0)}}
/* ---------- main ---------- */
main{margin-left:var(--side);padding:24px 28px 34px;max-width:calc(1560px + var(--side))}
.view{display:none}.view.on{display:block;animation:fade .18s ease}
@keyframes fade{from{opacity:0;transform:translateY(4px)}to{opacity:1}}
.vhead{display:flex;align-items:baseline;gap:14px;flex-wrap:wrap;margin:2px 0 18px}
.vhead h2{font-size:23px;margin:0;letter-spacing:-.01em}
.vhead p{margin:0;color:var(--muted);font-size:13px}
.grid{display:grid;gap:18px;grid-template-columns:repeat(12,1fr)}
.card{background:linear-gradient(180deg,rgba(26,32,80,.5),rgba(18,23,54,.88));border:1px solid var(--line);
 border-radius:var(--radius);padding:18px 20px;min-width:0;box-shadow:var(--shadow)}
.card>h3{font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:var(--muted);margin:0 0 14px;
 font-weight:700;display:flex;align-items:center;gap:9px}
.card>h3::before{content:"";width:7px;height:7px;border-radius:2px;background:var(--accent);flex:none}
.card>h3 .count{margin-left:auto;letter-spacing:0;text-transform:none;color:var(--faint);font-weight:600;font-size:12px}
.c4{grid-column:span 4}.c5{grid-column:span 5}.c6{grid-column:span 6}.c7{grid-column:span 7}.c8{grid-column:span 8}.c12{grid-column:span 12}
.kpis{grid-column:span 12;display:grid;grid-template-columns:repeat(4,1fr);gap:18px}
.kpi{position:relative;overflow:hidden}
.kpi::before{content:"";position:absolute;inset:0 0 auto 0;height:3px;background:linear-gradient(90deg,var(--blue),var(--cyan))}
.kpi:nth-child(1)::before{background:linear-gradient(90deg,var(--accent),#ff8a5c)}
.kpi:nth-child(3)::before{background:linear-gradient(90deg,var(--ok),var(--cyan))}
.kpi:nth-child(4)::before{background:linear-gradient(90deg,var(--violet),var(--blue))}
.kpi .v{font-size:36px;font-weight:800;line-height:1.05;font-variant-numeric:tabular-nums;letter-spacing:-.02em}
.kpi .l{color:var(--muted);font-size:12.5px;margin-top:5px}
.kpi .s{color:var(--faint);font-size:11.5px;margin-top:2px}
@keyframes blink{to{opacity:.3}}
/* chart */
.chartwrap{width:100%}
.chartwrap svg{width:100%;height:auto;display:block}
.legend{display:flex;gap:18px;color:var(--muted);font-size:12px;margin-top:8px;flex-wrap:wrap}
.legend i{display:inline-block;width:14px;height:4px;border-radius:2px;vertical-align:middle;margin-right:6px}
.legend .sw{width:11px;height:11px;border-radius:3px}
/* feed */
.feed{list-style:none;margin:0;padding:0}
.feed li{display:grid;grid-template-columns:118px 12px 1fr;gap:11px;padding:8px 2px;border-bottom:1px solid rgba(37,44,96,.55);font-size:13px;align-items:baseline}
.feed li:last-child{border-bottom:none}
.feed time{color:var(--faint);font-variant-numeric:tabular-nums;font-size:12px;white-space:nowrap}
.feed .ic{width:8px;height:8px;border-radius:50%;background:var(--faint);justify-self:center;transform:translateY(-1px)}
.feed .ic.start{background:var(--accent)}.feed .ic.end{background:var(--ok)}.feed .ic.skill{background:var(--cyan)}
.feed .ic.prompt{background:var(--blue)}.feed .ic.feedback{background:var(--violet)}.feed .ic.lsn{background:var(--warn)}
.feed .ic.council{background:#ff8a5c}.feed .ic.session{background:var(--ok)}
.feed li.empty{display:block}
.scroll{max-height:560px;overflow:auto}
.chips{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px}
.chip{padding:6px 13px;border-radius:999px;border:1px solid var(--line);color:var(--muted);font-size:12.5px;font-weight:600;transition:all .15s}
.chip:hover{color:var(--text);border-color:var(--line2)}
.chip.on{background:linear-gradient(90deg,rgba(255,181,71,.2),rgba(124,140,255,.16));color:var(--text);border-color:var(--line2)}
/* tables */
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{text-align:left;padding:8px 6px;border-bottom:1px solid rgba(37,44,96,.55);vertical-align:middle}
tr:last-child td{border-bottom:none}
tbody tr:hover td{background:rgba(124,140,255,.06)}
th{color:var(--faint);font-weight:600;font-size:11px;letter-spacing:.1em;text-transform:uppercase}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
.bar{height:8px;background:rgba(37,44,96,.75);border-radius:5px;overflow:hidden;min-width:52px}
.bar i{display:block;height:100%;border-radius:5px;background:linear-gradient(90deg,var(--blue),var(--cyan));transition:width .5s ease}
.empty{color:var(--muted);font-style:italic;margin:4px 0}
.tag{font-size:11px;padding:1px 8px;border-radius:999px;border:1px solid var(--line2);color:var(--muted);white-space:nowrap}
.pill{display:inline-block;font-size:11.5px;font-weight:700;padding:2px 10px;border-radius:999px;border:1px solid;white-space:nowrap}
.pill.ok{color:var(--ok);border-color:rgba(61,220,151,.45);background:rgba(61,220,151,.1)}
.pill.warn{color:var(--warn);border-color:rgba(255,194,77,.45);background:rgba(255,194,77,.1)}
.pill.bad{color:var(--bad);border-color:rgba(255,107,129,.45);background:rgba(255,107,129,.1)}
.pill.info{color:var(--cyan);border-color:rgba(79,216,232,.4);background:rgba(79,216,232,.08)}
.pill.dim{color:var(--faint);border-color:var(--line);background:transparent}
.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}
.lesson{border-left:3px solid var(--warn);background:rgba(255,194,77,.05);border-radius:0 10px 10px 0;padding:10px 14px;margin-bottom:10px}
.lesson b{font-size:13.5px}
ul.plain{margin:6px 0 0;padding-left:17px}ul.plain li{margin:3px 0;color:#d8dcff}
.note{color:var(--muted);font-size:12.5px;margin:10px 0 0}
code{background:var(--panel2);border:1px solid var(--line);padding:1px 7px;border-radius:6px;font-size:12px}
/* agents */
.toolbar{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:16px}
.toolbar input[type=search]{flex:1;min-width:200px;max-width:360px}
.team{margin-bottom:22px}
.team>h3{display:flex;align-items:center;gap:10px;font-size:13px;letter-spacing:.1em;text-transform:uppercase;color:var(--muted);margin:0 0 11px}
.team>h3 .tdot{width:10px;height:10px;border-radius:3px;flex:none}
.team>h3 .count{letter-spacing:0;text-transform:none;color:var(--faint);font-weight:600;font-size:12px}
.agrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(256px,1fr));gap:11px}
.acard{background:linear-gradient(180deg,rgba(26,32,80,.45),rgba(18,23,54,.85));border:1px solid var(--line);
 border-radius:13px;padding:13px 14px;min-width:0;transition:border-color .15s,transform .15s}
.acard:hover{border-color:var(--line2);transform:translateY(-1px)}
.acard.live-now{border-color:rgba(255,181,71,.55);background:linear-gradient(135deg,rgba(255,181,71,.13),rgba(18,23,54,.9))}
.acard.never{opacity:.62}
.acard .top{display:flex;align-items:center;gap:8px;min-width:0}
.acard .nm{font-weight:700;font-size:13px;letter-spacing:-.01em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.acard .top .pill{margin-left:auto;font-size:10.5px;padding:1px 8px}
.acard .meta{color:var(--muted);font-size:11px;margin-top:7px;font-variant-numeric:tabular-nums;display:flex;gap:10px;flex-wrap:nowrap;white-space:nowrap}
.acard .meta b{color:var(--text);font-weight:700}
.statusdot{width:8px;height:8px;border-radius:50%;flex:none;background:var(--faint)}
.statusdot.now{background:var(--accent);box-shadow:0 0 9px rgba(255,181,71,.9);animation:blink 1s infinite alternate}
.statusdot.recent{background:var(--cyan)}
footer{color:var(--faint);font-size:12px;padding:6px 2px 0}
@media (max-width:1180px){.c8,.c7,.c5,.c4{grid-column:span 12}.c6{grid-column:span 12}}
@media (max-width:900px){
 aside{position:sticky;top:0;width:auto;flex-direction:row;align-items:center;padding:10px 14px;border-right:none;border-bottom:1px solid var(--line)}
 .brand{border-bottom:none;margin:0;padding:0 10px 0 0}.brand h1 .mc{display:none}
 nav{flex-direction:row;overflow-x:auto;flex:1}nav button{white-space:nowrap;padding:8px 11px}
 .sidefoot{display:none}
 main{margin-left:0;padding:18px 16px 28px}
 .kpis{grid-template-columns:repeat(2,1fr)}
 .feed li{grid-template-columns:64px 12px 1fr}
}
@media (max-width:520px){.kpis{grid-template-columns:1fr 1fr;gap:12px}.kpi .v{font-size:27px}}

/* ---------- living scene: workstations, maestro dispatch, packets ---------- */
.floor{position:relative;border-radius:13px;overflow:hidden;padding:16px;
 background:radial-gradient(720px 300px at 50% -60px,rgba(255,181,71,.12),transparent 65%),
 radial-gradient(900px 420px at 85% 110%,rgba(124,140,255,.14),transparent 60%),
 linear-gradient(rgba(124,140,255,.05) 1px,transparent 1px),
 linear-gradient(90deg,rgba(124,140,255,.05) 1px,transparent 1px),rgba(8,11,24,.55);
 background-size:auto,auto,34px 34px,34px 34px,auto;border:1px solid var(--line)}
.floor svg.wires{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:0}
.floor svg.wires path{fill:none;stroke-width:1.6;stroke-dasharray:4 7;opacity:.45;animation:dashmove 1.1s linear infinite}
@keyframes dashmove{to{stroke-dashoffset:-22}}
.maestro{position:relative;z-index:2;display:flex;align-items:center;gap:14px;flex-wrap:wrap;
 background:linear-gradient(90deg,rgba(255,181,71,.13),rgba(26,32,80,.55) 55%);border:1px solid rgba(255,181,71,.4);
 border-radius:14px;padding:11px 16px 11px 12px}
.core{position:relative;width:56px;height:56px;flex:none;border-radius:50%;display:grid;place-items:center;text-align:center;
 background:radial-gradient(circle at 38% 34%,#fff4d6,#ffb547 45%,#c96a12 82%);
 box-shadow:0 0 34px rgba(255,181,71,.55),0 0 80px rgba(255,181,71,.25);animation:breathe 3.6s ease-in-out infinite}
.core::after{content:"";position:absolute;inset:-8px;border-radius:50%;border:2px solid rgba(255,181,71,.3);
 border-top-color:rgba(255,181,71,.95);animation:spin 7s linear infinite}
.core .core-n{font-size:17px;font-weight:800;color:#3a1e00;line-height:1}
.core .core-l{font-size:7.5px;font-weight:800;letter-spacing:.13em;color:#5c3405;text-transform:uppercase}
@keyframes breathe{0%,100%{transform:scale(1)}50%{transform:scale(1.06)}}
@keyframes spin{to{transform:rotate(360deg)}}
.maestro .m-name{font-weight:800;font-size:15px}
.maestro .m-role{color:var(--accent);font-size:11px;font-weight:700;letter-spacing:.13em;text-transform:uppercase}
.maestro .dispatch{margin-left:auto;font:12px ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--muted);
 background:rgba(6,10,28,.65);border:1px solid var(--line);border-radius:9px;padding:7px 12px;max-width:100%;
 white-space:nowrap;overflow:hidden;text-overflow:ellipsis;transition:opacity .25s}
.maestro .dispatch b{color:var(--accent);font-weight:700}
.stations{position:relative;z-index:1;display:grid;gap:14px;margin-top:16px;grid-template-columns:repeat(auto-fit,minmax(430px,1fr))}
.stations.many{grid-template-columns:repeat(auto-fit,minmax(302px,1fr))}
.stations.one{grid-template-columns:minmax(0,800px);justify-content:center}
.station{position:relative;background:linear-gradient(180deg,rgba(26,32,80,.62),rgba(15,19,46,.92));
 border:1px solid var(--line);border-top:3px solid var(--tc,#7c8cff);border-radius:14px;padding:14px 16px 13px;
 box-shadow:0 10px 26px rgba(2,4,20,.45);animation:stationin .5s cubic-bezier(.2,.8,.25,1) both;min-width:0}
@keyframes stationin{from{opacity:0;transform:translateY(14px) scale(.985)}to{opacity:1;transform:none}}
.st-head{display:flex;align-items:center;gap:12px;min-width:0}
.avatarwrap{position:relative;width:52px;height:52px;flex:none}
.avatarwrap svg{position:absolute;inset:0;animation:spin 3.2s linear infinite}
.avatarwrap .avatar{position:absolute;inset:6px;border-radius:50%;display:grid;place-items:center;
 font-size:13px;font-weight:800;color:#0b0e22;border:2px solid rgba(255,255,255,.5)}
.st-id{min-width:0}
.st-name{font-weight:800;font-size:15px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.st-team{color:var(--muted);font-size:10.5px;font-weight:700;letter-spacing:.11em;text-transform:uppercase;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.st-meta{margin-left:auto;display:flex;gap:7px;align-items:center;flex:none}
.elapsed{font-variant-numeric:tabular-nums;font-weight:800;color:var(--accent);background:rgba(255,181,71,.1);
 border:1px solid rgba(255,181,71,.4);border-radius:999px;padding:2px 10px;font-size:12px}
.task{margin-top:11px;font-size:13px;color:#d8dcff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.task .task-l{color:var(--faint);font-size:10.5px;font-weight:700;letter-spacing:.11em;text-transform:uppercase;margin-right:8px}
.statusline{display:flex;align-items:center;gap:9px;margin-top:7px;font-size:13px;color:var(--text);min-height:20px}
.statusline .st-txt{transition:opacity .22s,transform .22s}
.statusline .st-txt.swap{opacity:0;transform:translateY(4px)}
.think{display:inline-flex;gap:3.5px;flex:none}
.think i{width:6px;height:6px;border-radius:50%;background:var(--tc,#7c8cff);animation:think 1.15s ease-in-out infinite}
.think i:nth-child(2){animation-delay:.16s}.think i:nth-child(3){animation-delay:.32s}
@keyframes think{0%,100%{opacity:.25;transform:translateY(0)}40%{opacity:1;transform:translateY(-3.5px)}}
.stream{margin-top:10px;background:#05081a;border:1px solid var(--line);border-radius:10px;padding:9px 12px;
 height:116px;overflow:hidden;font:11.5px/1.68 ui-monospace,SFMono-Regular,Consolas,monospace;color:#b9c4ff}
.stations.many .stream{height:98px}
.stream .ln{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.stream .ln.old{opacity:.48}.stream .ln.older{opacity:.3}
.stream .pfx{color:var(--accent);font-weight:700}
.stream .cursor{display:inline-block;width:7px;height:13px;background:var(--cyan);vertical-align:-2px;margin-left:2px;animation:cursorblink .85s steps(1) infinite}
@keyframes cursorblink{50%{opacity:0}}
.checks{display:grid;grid-template-columns:1fr 1fr;gap:6px 16px;margin-top:11px;font-size:12px;color:var(--faint)}
.stations.many .checks{grid-template-columns:1fr}
.check{display:flex;gap:8px;align-items:center;min-width:0;transition:color .3s}
.check span:last-child{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.check .box{width:16px;height:16px;flex:none;border:1.5px solid var(--line2);border-radius:5px;display:grid;place-items:center;font-size:11px;font-weight:800;color:#0b0e22}
.check.done{color:#c9d2ff}
.check.done .box{background:var(--ok);border-color:var(--ok);animation:pop .38s cubic-bezier(.2,1.6,.4,1)}
@keyframes pop{0%{transform:scale(.4)}100%{transform:scale(1)}}
.check.now{color:var(--text);font-weight:600}
.check.now .box{border-color:var(--accent)}
.mini-spin{width:9px;height:9px;border-radius:50%;border:2px solid rgba(255,181,71,.3);border-top-color:var(--accent);animation:spin .7s linear infinite}
.bubble{position:absolute;top:-15px;right:16px;z-index:3;background:#eef0ff;color:#171238;border-radius:12px;
 padding:6px 12px;font-size:12px;font-weight:700;box-shadow:0 8px 20px rgba(2,4,20,.5);white-space:nowrap;
 animation:bubblein .45s cubic-bezier(.2,1.4,.4,1) both,bob 3.2s ease-in-out 1s infinite}
.bubble::after{content:"";position:absolute;left:22px;bottom:-6px;border:7px solid transparent;border-top-color:#eef0ff;border-bottom:none}
@keyframes bubblein{from{opacity:0;transform:translateY(8px) scale(.85)}to{opacity:1;transform:none}}
@keyframes bob{0%,100%{transform:translateY(0)}50%{transform:translateY(-3px)}}
.station.empty-st{border-style:dashed;border-top-style:dashed;opacity:.75;box-shadow:none}
.station.empty-st .avatar{background:rgba(37,44,96,.7)!important;color:var(--faint);border-color:var(--line2)}
.station.empty-st .avatarwrap svg{animation:none;opacity:.35}
.empty-stream{margin-top:10px;border:1px dashed var(--line);border-radius:10px;padding:14px;color:var(--faint);
 font-size:12.5px;display:flex;align-items:center;gap:10px}
.floor-note{position:relative;z-index:1;color:var(--faint);font-size:11px;margin-top:13px}
@media (max-width:640px){.stations,.stations.many{grid-template-columns:1fr}.checks{grid-template-columns:1fr}.maestro .dispatch{margin-left:0}}
/* ---------- motion everywhere ---------- */
.card{transition:transform .18s ease,border-color .18s ease}
.card:hover{border-color:var(--line2)}
.kpi:hover{transform:translateY(-2px)}
.view.on{animation:viewin .32s cubic-bezier(.2,.8,.25,1)}
@keyframes viewin{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
.feed li.new{animation:feedin .45s cubic-bezier(.2,.8,.25,1)}
@keyframes feedin{from{opacity:0;transform:translateX(-14px);background:rgba(255,181,71,.14)}to{opacity:1;transform:none}}
.acard.live-now{animation:cardglow 2s ease-in-out infinite}
@keyframes cardglow{0%,100%{box-shadow:0 0 0 rgba(255,181,71,0)}50%{box-shadow:0 0 22px rgba(255,181,71,.35)}}
.chartwrap polyline.draw{stroke-dasharray:2400;stroke-dashoffset:2400;animation:drawline 1.5s ease forwards}
@keyframes drawline{to{stroke-dashoffset:0}}
.chartwrap rect{transform-origin:bottom;transform-box:fill-box;animation:growbar .7s cubic-bezier(.2,.8,.25,1) both}
@keyframes growbar{from{transform:scaleY(0)}to{transform:scaleY(1)}}
.bar i{transition:width .8s cubic-bezier(.2,.8,.25,1)}
@media (prefers-reduced-motion:reduce){
 *,*::before,*::after{animation-duration:.001s!important;animation-iteration-count:1!important;transition-duration:.001s!important}
}
</style></head><body>
<aside>
 <div class="brand">
  <div class="logo"><svg width="30" height="30" viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="11" fill="#ffb547"/><circle cx="50" cy="50" r="5" fill="#fff4d6"/><g fill="#8b9bff" id="ring"></g></svg></div>
  <h1>Legion<span class="mc">Mission Control</span></h1>
 </div>
 <nav id="nav">
  <button data-view="overview"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="3" width="8" height="8" rx="2"/><rect x="13" y="3" width="8" height="8" rx="2"/><rect x="3" y="13" width="8" height="8" rx="2"/><rect x="13" y="13" width="8" height="8" rx="2"/></svg>Overview<span class="badge" id="badge-running"></span></button>
  <button data-view="agents"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="9" cy="8" r="3.2"/><path d="M3.5 19c.6-3 2.8-4.5 5.5-4.5S13.9 16 14.5 19"/><circle cx="17.5" cy="9" r="2.6"/><path d="M16 14.6c2.3.2 4 1.6 4.5 4"/></svg>Agents<span class="badge" id="badge-agents"></span></button>
  <button data-view="activity"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h4l2.5-6 4 12L16 12h5"/></svg>Activity</button>
  <button data-view="council"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v5c0 4.6-3 8.4-7 10-4-1.6-7-5.4-7-10V6z"/><path d="M9 12l2 2 4-4.5"/></svg>Council</button>
  <button data-view="memory"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4a2 2 0 012-2h13v16H7a2 2 0 00-2 2z"/><path d="M5 18a2 2 0 012-2h13"/></svg>Memory</button>
 </nav>
 <div class="sidefoot">
  <div class="live"><span class="dot" id="dot"></span><span id="livetxt">connecting…</span></div>
  <div id="sub">your AI team, live</div>
 </div>
</aside>
<main>
 <!-- ================= OVERVIEW ================= -->
 <section class="view" id="view-overview">
  <div class="vhead"><h2>Overview</h2><p>What is running, what it cost, what Legion learned — at a glance.</p></div>
  <div class="grid">
   <section class="kpis">
    <div class="card kpi"><div class="v" id="k-running">0</div><div class="l">agents working now</div><div class="s" id="k-running-s">team standing by</div></div>
    <div class="card kpi"><div class="v" id="k-runs">0</div><div class="l">agent runs (recent)</div><div class="s" id="k-runs-s"></div></div>
    <div class="card kpi"><div class="v" id="k-approval">—</div><div class="l">approval rate</div><div class="s" id="k-approval-s"></div></div>
    <div class="card kpi"><div class="v" id="k-tokens">—</div><div class="l" id="k-tokens-l">tokens this session</div><div class="s" id="k-tokens-s"></div></div>
   </section>
   <section class="card c12"><h3>Agents at work — live<span class="count" id="running-count"></span></h3><div class="floor" id="floor"><svg class="wires" id="wires" aria-hidden="true"></svg><div id="scene"></div></div></section>
   <section class="card c8"><h3>Activity &amp; token cost over time<span class="count" id="chart-range"></span></h3><div class="chartwrap" id="chart"></div>
    <div class="legend"><span><i class="sw" style="background:linear-gradient(180deg,#7c8cff,#4a57c9)"></i>agent runs finished</span><span><i style="background:#ffb547"></i>tokens per bucket</span></div></section>
   <section class="card c4"><h3>Cost this session</h3><div id="cost"></div></section>
   <section class="card c4"><h3>Latest lessons</h3><div id="ov-lessons"></div></section>
   <section class="card c4"><h3>Recent council verdicts</h3><div id="ov-council"></div></section>
   <section class="card c4"><h3>Latest activity</h3><ul class="feed" id="ov-feed"></ul></section>
  </div>
 </section>
 <!-- ================= AGENTS ================= -->
 <section class="view" id="view-agents">
  <div class="vhead"><h2>Agents</h2><p id="agents-sub">The full roster — who is working, who worked recently, who never ran.</p></div>
  <div class="toolbar">
   <input type="search" id="agent-search" placeholder="Search agents… (e.g. security, tester, conductor)" aria-label="Search agents">
   <select id="agent-team" aria-label="Filter by team"><option value="">All teams</option></select>
   <div class="chips" id="agent-status" style="margin:0">
    <button class="chip on" data-status="">All</button>
    <button class="chip" data-status="now">Running now</button>
    <button class="chip" data-status="recent">Used recently</button>
    <button class="chip" data-status="never">Never used</button>
   </div>
  </div>
  <div id="agent-teams"></div>
 </section>
 <!-- ================= ACTIVITY ================= -->
 <section class="view" id="view-activity">
  <div class="vhead"><h2>Activity</h2><p>Everything Legion did, newest first. Filter by kind.</p></div>
  <div class="chips" id="feed-filters">
   <button class="chip on" data-filter="">All events</button>
   <button class="chip" data-filter="agents">Agents</button>
   <button class="chip" data-filter="council">Council</button>
   <button class="chip" data-filter="feedback">Feedback</button>
   <button class="chip" data-filter="lesson">Lessons</button>
   <button class="chip" data-filter="skill">Packs</button>
   <button class="chip" data-filter="you">You &amp; sessions</button>
  </div>
  <section class="card"><h3>Timeline<span class="count" id="feed-count"></span></h3><ul class="feed scroll" id="feed"></ul></section>
 </section>
 <!-- ================= COUNCIL ================= -->
 <section class="view" id="view-council">
  <div class="vhead"><h2>Council</h2><p>Cross-review verdicts — one AI checking another's work.</p></div>
  <div class="grid">
   <section class="kpis" id="council-kpis"></section>
   <section class="card c12"><h3>Verdict history</h3><div id="council"></div></section>
  </div>
 </section>
 <!-- ================= MEMORY ================= -->
 <section class="view" id="view-memory">
  <div class="vhead"><h2>Memory</h2><p>Lessons learned, rules remembered and the team scoreboard.</p></div>
  <div class="grid">
   <section class="card c6"><h3>Lessons learned</h3><div id="lessons"></div></section>
   <section class="card c6"><h3>What Legion knows about you</h3><div id="memory"></div></section>
   <section class="card c12"><h3>Team scoreboard</h3><div id="scores"></div></section>
  </div>
 </section>
 <footer id="foot"></footer>
</main>
<script>
const $=id=>document.getElementById(id);
const esc=s=>String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const fmt=n=>n==null?'—':n>=1e6?(n/1e6).toFixed(2)+'M':n>=1e3?(n/1e3).toFixed(1)+'k':String(Math.round(n));
const CLS={'agent-start':'start','agent-end':'end','skill':'skill','prompt':'prompt','feedback':'feedback','lesson':'lsn','council-start':'council','council-end':'council','council-skip':'council','session':'session','turn-end':''};
const TEAM_COLORS=['#ffb547','#7c8cff','#4fd8e8','#3ddc97','#b07cff','#ff6b81','#ffc24d','#5ce0b8','#ff8a5c','#8b9bff'];
(function ring(){const g=document.getElementById('ring');for(let i=0;i<10;i++){const a=-Math.PI/2+i*Math.PI/5,x=50+32*Math.cos(a),y=50+32*Math.sin(a);g.insertAdjacentHTML('beforeend','<circle cx="'+x.toFixed(1)+'" cy="'+y.toFixed(1)+'" r="5.5"/>');}})();
let events=[], running=new Map(), S=null, view='overview', feedFilter='', agentStatus='', lastArrived=null;

const REDUCED=window.matchMedia&&matchMedia('(prefers-reduced-motion: reduce)').matches;
function countUp(el,target,format){
  if(!el)return;
  if(REDUCED||!isFinite(target)){el.textContent=format(target);return;}
  const from=el._v||0,t0=performance.now(),dur=750;
  el._v=target;
  (function step(t){const p=Math.min(1,(t-t0)/dur),e=1-Math.pow(1-p,3);
    el.textContent=format(from+(target-from)*e);
    if(p<1&&el._v===target)requestAnimationFrame(step);})(t0);
}
function ago(ts){const s=Math.max(0,(Date.now()-Date.parse(ts))/1000);if(s<60)return Math.round(s)+'s ago';if(s<3600)return Math.round(s/60)+'m ago';if(s<86400)return (s/3600).toFixed(1).replace(/\.0$/,'')+'h ago';return Math.round(s/86400)+'d ago';}
function when(ts){const d=new Date(ts),t=new Date();const hm=d.toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});
 return d.toDateString()===t.toDateString()?hm:d.toLocaleDateString([],{month:'short',day:'numeric'})+' '+hm;}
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
/* ---------- navigation ---------- */
function show(v){
  if(!document.getElementById('view-'+v))v='overview';
  view=v;
  document.querySelectorAll('.view').forEach(el=>el.classList.toggle('on',el.id==='view-'+v));
  document.querySelectorAll('#nav button').forEach(b=>b.classList.toggle('on',b.dataset.view===v));
  if(location.hash!=='#'+v)history.replaceState(null,'','#'+v);
  window.scrollTo(0,0);
}
document.querySelectorAll('#nav button').forEach(b=>b.addEventListener('click',()=>show(b.dataset.view)));
window.addEventListener('hashchange',()=>show(location.hash.slice(1)||'overview'));
/* ---------- chart: runs (bars) + tokens (line) from real event timestamps ---------- */
function renderChart(){
  const ends=events.filter(e=>e.type==='agent-end'&&e.ts);
  const box=$('chart');
  if(ends.length<2){box.innerHTML='<p class="empty">The chart appears once a few agent runs finish — bars count finished runs, the line tracks their tokens.</p>';$('chart-range').textContent='';return;}
  const now=Date.now(), span=now-Math.min(...ends.map(e=>Date.parse(e.ts)));
  const daily=span>48*3600e3, N=daily?14:24, step=daily?86400e3:3600e3;
  const start=Math.floor(now/step)*step-(N-1)*step;
  const runs=new Array(N).fill(0), toks=new Array(N).fill(0);
  for(const e of ends){const i=Math.floor((Date.parse(e.ts)-start)/step);if(i>=0&&i<N){runs[i]++;toks[i]+=e.tokens||0;}}
  const W=760,H=230,PL=34,PR=44,PT=14,PB=30,iw=W-PL-PR,ih=H-PT-PB;
  const maxR=Math.max(1,...runs), maxT=Math.max(1,...toks), bw=iw/N;
  let g='';
  for(let f=0;f<=1.001;f+=.25){const y=PT+ih*(1-f);
    g+='<line x1="'+PL+'" y1="'+y+'" x2="'+(W-PR)+'" y2="'+y+'" stroke="rgba(124,140,255,.13)" stroke-width="1"/>'
      +'<text x="'+(PL-6)+'" y="'+(y+4)+'" fill="#6b74ad" font-size="10.5" text-anchor="end">'+Math.round(maxR*f)+'</text>'
      +'<text x="'+(W-PR+6)+'" y="'+(y+4)+'" fill="#a97b2f" font-size="10.5">'+fmt(maxT*f)+'</text>';}
  let bars='',pts=[];
  for(let i=0;i<N;i++){const x=PL+i*bw, h=runs[i]/maxR*ih, y=PT+ih-h;
    if(runs[i])bars+='<rect x="'+(x+bw*.18).toFixed(1)+'" y="'+y.toFixed(1)+'" width="'+(bw*.64).toFixed(1)+'" height="'+h.toFixed(1)+'" rx="3" fill="url(#bg1)"><title>'+runs[i]+' runs · '+fmt(toks[i])+' tokens</title></rect>';
    pts.push((x+bw/2).toFixed(1)+','+(PT+ih-(toks[i]/maxT)*ih).toFixed(1));
    const lbl=daily?new Date(start+i*step).toLocaleDateString([],{month:'short',day:'numeric'}):new Date(start+i*step).getHours()+'h';
    if(i%Math.ceil(N/8)===0||i===N-1)g+='<text x="'+(x+bw/2)+'" y="'+(H-9)+'" fill="#6b74ad" font-size="10.5" text-anchor="middle">'+lbl+'</text>';}
  const dots=pts.map((p,i)=>toks[i]?'<circle cx="'+p.split(',')[0]+'" cy="'+p.split(',')[1]+'" r="3" fill="#ffb547"><title>'+fmt(toks[i])+' tokens</title></circle>':'').join('');
  box.innerHTML='<svg viewBox="0 0 '+W+' '+H+'" role="img" aria-label="Agent runs and tokens over time"><defs><linearGradient id="bg1" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#7c8cff"/><stop offset="1" stop-color="#4a57c9"/></linearGradient></defs>'
    +g+bars+'<polyline class="draw" points="'+pts.join(' ')+'" fill="none" stroke="#ffb547" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>'+dots+'</svg>';
  $('chart-range').textContent=daily?'last 14 days':'last 24 hours';
}
/* ---------- overview pieces ---------- */

/* ---------- living scene: workstations + maestro dispatch ----------
   Ambient status/stream lines illustrate work in progress; tasks, timers,
   verdicts and every metric elsewhere are real event data. */
const WORK={
 command:{s:['splitting the task across teams','routing work to specialists','checking the shared context','reviewing partial results'],
  l:['reading the task brief…','splitting work across teams…','checking who is free…','merging partial results…','verifying against the brief…'],
  c:['Understand the task','Split & assign','Track progress','Integrate the result']},
 backend:{s:['analyzing the API contract','tracing the request flow','checking the data model','writing the handler'],
  l:['$ grep -rn "router" src/','reading api routes…','checking error paths…','drafting the handler…','validating payloads…'],
  c:['Map the endpoints','Design the contract','Implement','Verify error paths']},
 frontend:{s:['inspecting the component tree','checking the layout','wiring up state','polishing interactions'],
  l:['reading components/…','checking responsive breakpoints…','wiring up state…','reviewing accessibility labels…','tightening spacing…'],
  c:['Inspect components','Build the UI','Wire state','Check responsive']},
 'data-ai':{s:['exploring the dataset','checking embeddings','tuning the prompt','evaluating outputs'],
  l:['profiling the dataset…','checking embedding quality…','drafting the prompt…','scoring sample outputs…','inspecting failure cases…'],
  c:['Explore the data','Design the approach','Build & tune','Evaluate outputs']},
 infra:{s:['reviewing the pipeline','checking containers','tracing the deploy','hardening the config'],
  l:['reading pipeline config…','checking container health…','tracing the deploy path…','reviewing resource limits…','verifying rollback steps…'],
  c:['Audit the pipeline','Fix the config','Deploy safely','Verify & monitor']},
 quality:{s:['reproducing the failure','writing tests','hunting edge cases','verifying the fix'],
  l:['$ npm test','reading the failing output…','adding a regression test…','checking edge cases…','re-running the suite…'],
  c:['Reproduce','Write the test','Fix / verify','Re-run everything']},
 security:{s:['auditing the auth flow','scanning dependencies','checking for exposed secrets','threat-modeling the surface'],
  l:['tracing the auth flow…','checking token handling…','scanning for exposed secrets…','reviewing permissions…','mapping the attack surface…'],
  c:['Map the surface','Audit auth & secrets','Check dependencies','Report findings']},
 product:{s:['clarifying requirements','sketching the flow','prioritizing scope','checking usability'],
  l:['reading the requirements…','sketching user flows…','ranking scope by impact…','checking edge-case UX…','drafting acceptance criteria…'],
  c:['Clarify the problem','Sketch the flow','Prioritize','Define acceptance']},
 content:{s:['drafting the outline','tightening the copy','checking the tone','verifying the facts'],
  l:['outlining the piece…','drafting the opening…','tightening sentences…','checking claims & links…','polishing the ending…'],
  c:['Outline','Draft','Edit & tighten','Verify facts']},
 business:{s:['analyzing the numbers','researching options','drafting the summary','checking the risks'],
  l:['pulling the numbers…','comparing options…','drafting the summary…','stress-testing assumptions…','listing risks & mitigations…'],
  c:['Gather the facts','Analyze options','Draft the summary','Check the risks']}
};
const WORK_GENERIC={s:['analyzing the task','working through the details','checking the context','verifying the result'],
 l:['reading the task…','checking the context…','working through details…','verifying the result…'],
 c:['Understand','Plan','Execute','Verify']};
function teamOf(name){
  if(S&&S.roster)for(let i=0;i<S.roster.length;i++)if(S.roster[i].agents.includes(name))
    return {id:S.roster[i].id,name:S.roster[i].name,color:TEAM_COLORS[i%TEAM_COLORS.length]};
  return {id:'',name:'Legion team',color:'#7c8cff'};
}
let scene={sig:null,stations:[],timer:null,raf:null,paths:[],dispatchIdx:0,nextDispatch:0};
function realLines(e){
  const out=[];
  if(e.task)out.push('› task: '+e.task);
  const mine=events.filter(x=>x.agent===e.agent&&x.ts<e.ts);
  const prev=[...mine].reverse().find(x=>x.type==='agent-end');
  if(prev)out.push('✓ previous run finished'+(prev.tokens?' · '+fmt(prev.tokens)+' tokens':''));
  const fb=[...events].reverse().find(x=>x.type==='feedback'&&(x.targets||[]).includes(e.agent));
  if(fb)out.push(fb.verdict==='up'?'✓ your feedback: approved':'↺ your feedback: corrected — applying the lesson');
  return out;
}
function councilBubble(){
  const end=[...events].reverse().find(x=>x.type==='council-end'&&x.consensus&&x.consensus!=='no-verdict');
  const rep=S&&S.council&&S.council[0];
  const verdict=(end&&end.consensus)||(rep&&rep.consensus);
  const findings=end&&end.findings!=null?end.findings:(rep?rep.findings:null);
  if(verdict==='approve')return 'council: approved ✓'+(findings?' · '+findings+' findings':'');
  if(verdict==='changes')return 'council: changes requested'+(findings?' · '+findings+' findings':'');
  if(verdict==='reject')return 'council: rejected — rework needed';
  const start=[...events].reverse().find(x=>x.type==='council-start');
  if(start&&Date.now()-Date.parse(start.ts)<30*60e3)return 'council reviewing…';
  return null;
}
function stationHtml(e,i,bubble){
  const t=teamOf(e.agent),w=WORK[t.id]||WORK_GENERIC;
  const initials=e.agent.split('-').map(x=>x[0]).join('').slice(0,2).toUpperCase();
  const circ=2*Math.PI*23;
  return '<article class="station" data-key="'+esc(e.id||e.agent)+'" style="--tc:'+t.color+';animation-delay:'+(i*0.09)+'s">'
   +(bubble?'<div class="bubble">'+esc(bubble)+'</div>':'')
   +'<div class="st-head"><div class="avatarwrap"><svg viewBox="0 0 52 52"><circle cx="26" cy="26" r="23" fill="none" stroke="rgba(124,140,255,.18)" stroke-width="3"/>'
   +'<circle cx="26" cy="26" r="23" fill="none" stroke="'+t.color+'" stroke-width="3" stroke-linecap="round" stroke-dasharray="'+(circ*0.32).toFixed(1)+' '+(circ*0.68).toFixed(1)+'"/></svg>'
   +'<div class="avatar" style="background:'+t.color+'">'+esc(initials)+'</div></div>'
   +'<div class="st-id"><div class="st-name">'+esc(e.agent)+'</div><div class="st-team">'+esc(t.name)+'</div></div>'
   +'<div class="st-meta">'+(e.tool?'<span class="tag">'+esc(e.tool)+'</span>':'')
   +'<span class="elapsed" data-since="'+esc(e.ts)+'">'+Math.max(0,Math.round((Date.now()-Date.parse(e.ts))/1000))+'s</span></div></div>'
   +(e.task?'<div class="task" title="'+esc(e.task)+'"><span class="task-l">Task</span>'+esc(e.task)+'</div>':'')
   +'<div class="statusline"><span class="think"><i></i><i></i><i></i></span><span class="st-txt">'+esc(w.s[i%w.s.length])+'…</span></div>'
   +'<div class="stream" aria-hidden="true"></div>'
   +'<div class="checks">'+w.c.map(c=>'<div class="check"><span class="box"></span><span>'+esc(c)+'</span></div>').join('')+'</div>'
   +'</article>';
}
function buildScene(list){
  const bubble=list.length>1?councilBubble():null;
  const sig=list.map(e=>(e.id||e.agent)+'|'+(e.task||'')).join(';')+'#'+(bubble||'');
  if(sig===scene.sig)return; /* same crew: keep DOM, timers and typewriters alive */
  scene.sig=sig;
  if(scene.timer){clearInterval(scene.timer);scene.timer=null;}
  if(scene.raf){cancelAnimationFrame(scene.raf);scene.raf=null;}
  scene.stations=[];scene.paths=[];scene.dispatchIdx=0;scene.nextDispatch=0;
  const maestro='<div class="maestro"><div class="core"><div><div class="core-n">'+(list.length||80)+'</div>'
   +'<div class="core-l">'+(list.length?'working':'agents')+'</div></div></div>'
   +'<div><div class="m-name">conductor</div><div class="m-role">Maestro · dispatching</div></div>'
   +'<div class="dispatch" id="dispatch">'+(list.length?'conductor → '+esc(list[0].agent)+' · task dispatched':'team at rest — 80 agents in 10 teams, ready when you are')+'</div></div>';
  let body;
  if(list.length){
    const cls=list.length===1?' one':list.length>=5?' many':'';
    body='<div class="stations'+cls+'">'+list.map((e,i)=>stationHtml(e,i,i===Math.min(1,list.length-1)?bubble:null)).join('')+'</div>';
  }else{
    const desks=[0,1,2].map(i=>{const t=S&&S.roster?S.roster[i*3]:null;
      return '<article class="station empty-st" style="--tc:'+TEAM_COLORS[i*3]+';animation-delay:'+(i*0.09)+'s">'
      +'<div class="st-head"><div class="avatarwrap"><svg viewBox="0 0 52 52"><circle cx="26" cy="26" r="23" fill="none" stroke="rgba(124,140,255,.25)" stroke-width="3" stroke-dasharray="5 7"/></svg>'
      +'<div class="avatar">…</div></div><div class="st-id"><div class="st-name" style="color:var(--muted)">'+esc(t?t.name:'Legion team')+'</div>'
      +'<div class="st-team">workstation</div></div><div class="st-meta"><span class="tag">idle</span></div></div>'
      +'<div class="empty-stream"><span class="think"><i></i><i></i><i></i></span>awaiting task</div></article>';}).join('');
    body='<div class="stations">'+desks+'</div>';
  }
  $('scene').innerHTML=maestro+body
   +'<div class="floor-note">Tasks, timers and council verdicts are real event data. Status phrases and stream lines are ambient — they illustrate work in progress, not measured output.</div>';
  /* wire up station state */
  const els=document.querySelectorAll('#scene .station:not(.empty-st)');
  list.forEach((e,i)=>{
    const t=teamOf(e.agent),w=WORK[t.id]||WORK_GENERIC;
    const hash=[...e.agent].reduce((a,c)=>a+c.charCodeAt(0),0);
    const ambient=w.l.map((_,k)=>w.l[(k+hash)%w.l.length]);
    const st={e,el:els[i],work:w,queue:realLines(e).concat(ambient),qi:0,char:0,pauseUntil:0,
      statusIdx:i%w.s.length,nextStatus:performance.now()+2600+i*700,done:-1,
      streamEl:els[i].querySelector('.stream'),statusEl:els[i].querySelector('.st-txt'),
      checkEls:[...els[i].querySelectorAll('.check')]};
    scene.stations.push(st);
    if(REDUCED){for(let k=0;k<4;k++)pushLine(st,st.queue[k%st.queue.length],true);st.qi=4;}
    else{ambient.slice(-3).forEach(l=>pushLine(st,l,true));pushLine(st,st.queue[0],false);st.qi=1;}
  });
  updateChecks(true);
  buildPackets();
  if(!REDUCED&&list.length){
    scene.timer=setInterval(sceneTick,48);
    const loop=now=>{if(!document.hidden&&view==='overview')movePackets(now);scene.raf=requestAnimationFrame(loop);};
    scene.raf=requestAnimationFrame(loop);
  }
}
function pushLine(st,text,complete){
  const d=document.createElement('div');d.className='ln';
  const m=/^(\$|›|✓|↺)\s?/.exec(text);
  d.innerHTML=(m?'<span class="pfx">'+esc(m[1])+'</span> ':'')+'<span class="txt"></span>'+(complete?'':'<span class="cursor"></span>');
  d.querySelector('.txt').textContent=complete?(m?text.slice(m[0].length):text):'';
  st.streamEl.appendChild(d);
  const lines=[...st.streamEl.children];
  while(lines.length>5){lines[0].remove();lines.shift();}
  lines.forEach((l,i)=>{l.classList.toggle('older',i<lines.length-3);l.classList.toggle('old',i===lines.length-3);});
  st.lineEl=d;st.lineText=m?text.slice(m[0].length):text;st.char=complete?st.lineText.length:0;
}
function updateChecks(force){
  for(const st of scene.stations){
    const elapsed=Math.max(0,(Date.now()-Date.parse(st.e.ts))/1000);
    const done=Math.min(3,Math.floor(elapsed/18));
    if(!force&&done===st.done)continue;
    st.done=done;
    st.checkEls.forEach((c,i)=>{
      c.classList.toggle('done',i<done);
      c.classList.toggle('now',i===done);
      c.querySelector('.box').innerHTML=i<done?'✓':i===done?'<span class="mini-spin"></span>':'';
    });
  }
}
function sceneTick(){
  if(document.hidden||view!=='overview')return;
  const now=performance.now();
  for(const st of scene.stations){
    if(now>=st.nextStatus){
      st.nextStatus=now+2800+Math.random()*900;
      st.statusIdx=(st.statusIdx+1)%st.work.s.length;
      st.statusEl.classList.add('swap');
      const txt=st.work.s[st.statusIdx]+'…';
      setTimeout(()=>{st.statusEl.textContent=txt;st.statusEl.classList.remove('swap');},220);
    }
    if(now<st.pauseUntil)continue;
    if(st.char<st.lineText.length){
      st.char++;
      st.lineEl.querySelector('.txt').textContent=st.lineText.slice(0,st.char);
      if(/[.…]$/.test(st.lineText[st.char-1]||''))st.pauseUntil=now+130;
    }else{
      const cur=st.lineEl.querySelector('.cursor');if(cur)cur.remove();
      st.pauseUntil=now+850+Math.random()*500;
      pushLine(st,st.queue[st.qi%st.queue.length],false);st.qi++;
    }
  }
  updateChecks(false);
  const disp=$('dispatch');
  if(disp&&scene.stations.length&&now>=scene.nextDispatch){
    scene.nextDispatch=now+3400;
    const st=scene.stations[scene.dispatchIdx%scene.stations.length];
    const outbound=scene.dispatchIdx%2===0;
    scene.dispatchIdx++;
    disp.style.opacity='0';
    setTimeout(()=>{disp.innerHTML=outbound
      ?'conductor → <b>'+esc(st.e.agent)+'</b> · task dispatched'
      :'<b>'+esc(st.e.agent)+'</b> → conductor · working…';
      disp.style.opacity='1';},240);
  }
}
/* task packets: maestro -> station (amber), station -> maestro (team color) */
function buildPackets(){
  const wires=$('wires'),floor=$('floor');
  wires.innerHTML='';scene.paths=[];
  if(!scene.stations.length||!floor.clientWidth)return;
  const NS='http://www.w3.org/2000/svg';
  const fr=floor.getBoundingClientRect();
  const core=floor.querySelector('.core').getBoundingClientRect();
  const x0=core.left-fr.left+core.width/2,y0=core.top-fr.top+core.height/2;
  wires.setAttribute('viewBox','0 0 '+floor.clientWidth+' '+floor.clientHeight);
  scene.stations.forEach((st,i)=>{
    const av=st.el.querySelector('.avatarwrap').getBoundingClientRect();
    const x1=av.left-fr.left+av.width/2,y1=av.top-fr.top+av.height/2;
    const mx=(x0+x1)/2,my=Math.min(y0,y1)-34-Math.abs(x1-x0)*0.06;
    const path=document.createElementNS(NS,'path');
    path.setAttribute('d','M'+x0+' '+y0+' Q'+mx+' '+my+' '+x1+' '+y1);
    path.setAttribute('stroke',teamOf(st.e.agent).color);
    wires.appendChild(path);
    const halo=document.createElementNS(NS,'circle');halo.setAttribute('r','8');halo.setAttribute('opacity','.28');
    const dot=document.createElementNS(NS,'circle');dot.setAttribute('r','3.6');
    wires.appendChild(halo);wires.appendChild(dot);
    scene.paths.push({path,halo,dot,len:path.getTotalLength(),color:teamOf(st.e.agent).color,offset:i*0.85});
  });
}
function movePackets(now){
  const t=now/1000;
  for(const p of scene.paths){
    const cyc=((t+p.offset)%4.4)/4.4;
    let f=null,outbound=true;
    if(cyc<0.36){const q=cyc/0.36;f=q*q*(3-2*q);}
    else if(cyc<0.52){f=1;}
    else if(cyc<0.88){const q=(cyc-0.52)/0.36;f=1-q*q*(3-2*q);outbound=false;}
    if(f==null){p.dot.setAttribute('opacity','0');p.halo.setAttribute('opacity','0');continue;}
    const pt=p.path.getPointAtLength(f*p.len);
    const col=outbound?'#ffb547':p.color;
    p.dot.setAttribute('cx',pt.x);p.dot.setAttribute('cy',pt.y);
    p.dot.setAttribute('fill',col);p.dot.setAttribute('opacity','1');
    p.halo.setAttribute('cx',pt.x);p.halo.setAttribute('cy',pt.y);
    p.halo.setAttribute('fill',col);
    p.halo.setAttribute('opacity',String(0.2+0.14*Math.sin(t*7+p.offset)));
  }
}
let resizeT=null;
window.addEventListener('resize',()=>{clearTimeout(resizeT);resizeT=setTimeout(buildPackets,140);});
function renderRunning(){
  const list=[...running.values()];
  buildScene(list);
  $('running-count').textContent=list.length?list.length+' active':'';
  countUp($('k-running'),list.length,v=>String(Math.round(v)));
  $('k-running-s').textContent=list.length?list.map(e=>e.agent).slice(0,3).join(', ')+(list.length>3?' +'+(list.length-3):''):'team standing by';
  for(const id of ['badge-running','badge-agents']){const b=$(id);b.textContent=list.length;b.classList.toggle('show',list.length>0);}
}
function feedItem(e){return '<li'+(e===lastArrived?' class="new"':'')+'><time>'+when(e.ts)+'</time><span class="ic '+(CLS[e.type]||'')+'"></span><span>'+describe(e)+'</span></li>';}
const FILTERS={agents:['agent-start','agent-end'],council:['council-start','council-end','council-skip'],feedback:['feedback'],lesson:['lesson'],skill:['skill'],you:['prompt','session','turn-end']};
function renderFeed(){
  const list=feedFilter?events.filter(e=>(FILTERS[feedFilter]||[]).includes(e.type)):events;
  $('feed').innerHTML=list.slice(-200).reverse().map(feedItem).join('')||'<li class="empty">No activity yet. Start Claude Code, Codex, Gemini CLI or Cursor and use Legion.</li>';
  $('feed-count').textContent=list.length?list.length+' events':'';
  $('ov-feed').innerHTML=events.slice(-7).reverse().map(feedItem).join('')||'<li class="empty">Nothing yet.</li>';
}
document.querySelectorAll('#feed-filters .chip').forEach(c=>c.addEventListener('click',()=>{
  feedFilter=c.dataset.filter;
  document.querySelectorAll('#feed-filters .chip').forEach(x=>x.classList.toggle('on',x===c));
  renderFeed();
}));
/* ---------- agents ---------- */
function agentStats(){
  const st={};
  for(const e of events){
    if(!e.agent)continue;
    const a=st[e.agent]||(st[e.agent]={runs:0,tokens:0,last:null});
    if(e.type==='agent-end'){a.runs++;a.tokens+=e.tokens||0;}
    if(e.type==='agent-start'||e.type==='agent-end')a.last=e.ts;
  }
  return st;
}
function renderAgents(){
  if(!S||!S.roster)return;
  const st=agentStats(), runningNames=new Set([...running.values()].map(e=>e.agent));
  const q=($('agent-search').value||'').toLowerCase(), team=$('agent-team').value;
  const score={};(S.scores||[]).forEach(r=>score[r.name]=r);
  let shown=0, used=0, total=0;
  const html=S.roster.map((t,ti)=>{
    if(team&&t.id!==team)return '';
    const cards=t.agents.map(name=>{
      total++;
      const a=st[name], isNow=runningNames.has(name), isRecent=!isNow&&!!(a&&a.last);
      if(isNow||isRecent)used++;
      const status=isNow?'now':isRecent?'recent':'never';
      if(agentStatus&&status!==agentStatus)return '';
      if(q&&name.indexOf(q)<0&&t.name.toLowerCase().indexOf(q)<0)return '';
      shown++;
      const sc=score[name], rate=sc&&sc.up+sc.down?Math.round(sc.up*100/(sc.up+sc.down))+'% approved':null;
      const pill=isNow?'<span class="pill warn">running</span>':isRecent?'<span class="pill info">'+ago(a.last)+'</span>':'<span class="pill dim">never used</span>';
      return '<div class="acard'+(isNow?' live-now':status==='never'?' never':'')+'"><div class="top"><span class="statusdot '+status+'"></span><span class="nm" title="'+esc(name)+'">'+esc(name)+'</span>'+pill+'</div>'
        +'<div class="meta"><span><b>'+(a?a.runs:0)+'</b> runs</span><span><b>'+fmt(a?a.tokens:0)+'</b> tokens</span>'+(rate?'<span class="ok">'+rate+'</span>':'')+'</div></div>';
    }).join('');
    if(!cards)return '';
    const active=t.agents.filter(n=>runningNames.has(n)).length;
    return '<div class="team"><h3><span class="tdot" style="background:'+TEAM_COLORS[ti%TEAM_COLORS.length]+'"></span>'+esc(t.name)
      +'<span class="count">'+t.agents.length+' agents'+(active?' · '+active+' running now':'')+'</span></h3><div class="agrid">'+cards+'</div></div>';
  }).join('');
  $('agent-teams').innerHTML=html||'<p class="empty">No agent matches that search/filter.</p>';
  $('agents-sub').textContent=total+' agents in '+S.roster.length+' teams · '+used+' have worked · '+runningNames.size+' running now'+(shown!==total?' · showing '+shown:'');
}
$('agent-search').addEventListener('input',renderAgents);
$('agent-team').addEventListener('change',renderAgents);
document.querySelectorAll('#agent-status .chip').forEach(c=>c.addEventListener('click',()=>{
  agentStatus=c.dataset.status;
  document.querySelectorAll('#agent-status .chip').forEach(x=>x.classList.toggle('on',x===c));
  renderAgents();
}));
/* ---------- state-driven sections ---------- */
const VERDICT={approve:'<span class="pill ok">approve</span>',changes:'<span class="pill warn">changes</span>',reject:'<span class="pill bad">reject</span>'};
function councilRow(c){
  return '<tr><td>'+esc(c.at)+'</td><td>'+esc(c.mode)+'</td><td>'+esc(c.reviewers.join(', '))+'</td><td>'
   +(c.consensus&&c.consensus!=='no-verdict'?(VERDICT[c.consensus]||esc(c.consensus))+(c.failed.length?' <span class="warn" title="'+esc(c.failed.join('; '))+'">'+esc(c.failed.join('; ').slice(0,60))+'</span>':'')
   :c.failed.length&&!c.answered?'<span class="pill bad" title="'+esc(c.failed.join('; '))+'">failed</span>'
   :c.mode==='ask'?'<span class="pill info">'+c.answered+' opinion(s)</span>'+(c.failed.length?' <span class="warn">'+esc(c.failed.join('; ').slice(0,60))+'</span>':''):'—')
   +'</td><td class="num">'+c.findings+'</td></tr>';
}
function renderState(){
  if(!S)return;
  $('sub').textContent=(S.version?'v'+S.version+' · ':'')+S.home;
  const sc=S.scores||[]; const up=sc.reduce((a,r)=>a+r.up,0), dn=sc.reduce((a,r)=>a+r.down,0);
  if(up+dn)countUp($('k-approval'),Math.round(up*100/(up+dn)),v=>Math.round(v)+'%');else $('k-approval').textContent='—';
  $('k-approval-s').textContent=up+dn?up+' approved · '+dn+' corrected':'no feedback yet';
  const ends=events.filter(e=>e.type==='agent-end');
  countUp($('k-runs'),ends.length,v=>String(Math.round(v)));
  const tok=ends.reduce((a,e)=>a+(e.tokens||0),0);
  $('k-runs-s').textContent=tok?fmt(tok)+' tokens across those runs':'';
  if(S.cost){const m=S.cost.main;const ag=Object.values(S.cost.agents||{}).reduce((a,x)=>a+x.tokens,0);
    countUp($('k-tokens'),m.input+m.cacheWrite+m.output+ag,v=>fmt(v));
    $('k-tokens-l').textContent='tokens this '+S.cost.tool+(S.cost.tool==='Claude Code'?' session':' turn');
    $('k-tokens-s').textContent='+ '+fmt(m.cacheRead)+' re-read from cache';
    const rows=[['main conversation',m.input+m.cacheWrite+m.output]].concat(Object.entries(S.cost.agents||{}).map(([k,v])=>[k,v.tokens])).sort((a,b)=>b[1]-a[1]);
    const max=Math.max(1,...rows.map(r=>r[1]));
    $('cost').innerHTML='<table><tbody>'+rows.map(r=>'<tr><td>'+esc(r[0])+'</td><td style="width:42%"><div class="bar"><i style="width:'+(r[1]*100/max).toFixed(1)+'%"></i></div></td><td class="num">'+fmt(r[1])+'</td></tr>').join('')+'</tbody></table><p class="note">Cache re-reads are cheap and counted separately above.</p>';
  } else {$('k-tokens').textContent='—';$('cost').innerHTML='<p class="empty">Appears after your first Claude Code, Codex or Gemini CLI session with Legion installed.</p>';}
  $('scores').innerHTML=sc.length?'<table><thead><tr><th>agent / pack</th><th class="num">uses</th><th class="num">approved</th><th class="num">corrected</th><th style="width:32%">reliability</th></tr></thead><tbody>'+sc.slice(0,20).map(r=>{const n=r.up+r.down,p=n?r.up/n:null;return '<tr><td><b>'+esc(r.name)+'</b></td><td class="num">'+r.uses+'</td><td class="num ok">'+r.up+'</td><td class="num '+(r.down?'bad':'')+'">'+r.down+'</td><td>'+(p==null?'<span class="empty">no feedback</span>':'<div style="display:flex;gap:8px;align-items:center"><div class="bar" style="flex:1"><i style="width:'+Math.max(3,p*100).toFixed(0)+'%;background:'+(p>=.75?'linear-gradient(90deg,#2bb673,var(--ok))':p<.5?'linear-gradient(90deg,#e0526e,var(--bad))':'linear-gradient(90deg,#e09a2b,var(--warn))')+'"></i></div><span>'+Math.round(p*100)+'%</span></div>')+'</td></tr>'}).join('')+'</tbody></table>':'<p class="empty">No feedback yet. Say “perfeito” or “não era isso” after Legion works and the scoreboard fills in.</p>';
  const council=S.council||[];
  const counts={approve:0,changes:0,reject:0,other:0};
  council.forEach(c=>{if(counts[c.consensus]!=null)counts[c.consensus]++;else counts.other++;});
  $('council-kpis').innerHTML=
    '<div class="card kpi"><div class="v">'+council.length+'</div><div class="l">council runs (recent)</div></div>'
   +'<div class="card kpi"><div class="v ok">'+counts.approve+'</div><div class="l">approved</div></div>'
   +'<div class="card kpi"><div class="v warn">'+counts.changes+'</div><div class="l">changes requested</div></div>'
   +'<div class="card kpi"><div class="v bad">'+counts.reject+'</div><div class="l">rejected</div></div>';
  const councilTable=council.length?'<table><thead><tr><th>when</th><th>mode</th><th>reviewers</th><th>verdict</th><th class="num">findings</th></tr></thead><tbody>'+council.map(councilRow).join('')+'</tbody></table>'
    :'<p class="empty">No council runs yet. In a project run <code>node ~/.legion/bin/legion.js council review</code> (Windows: <code>$HOME\\.legion\\bin\\legion.js</code>).</p>';
  $('council').innerHTML=councilTable;
  $('ov-council').innerHTML=council.length?'<table><tbody>'+council.slice(0,5).map(c=>'<tr><td>'+esc(c.at.slice(5))+'</td><td>'+(c.consensus&&VERDICT[c.consensus]?VERDICT[c.consensus]:'<span class="pill info">'+esc(c.mode)+'</span>')+'</td><td class="num">'+c.findings+' findings</td></tr>').join('')+'</tbody></table>'
    :'<p class="empty">No council runs yet — one AI reviewing another starts here.</p>';
  const L=S.lessons||[];
  const lessonHtml=l=>'<div class="lesson"><b>'+esc(l.target)+'</b> <span class="tag">'+l.count+'</span><ul class="plain">'+l.items.slice(-4).map(i=>'<li>'+esc(i).replace(/_\((\d{4}-\d\d-\d\d)\)_/,'<span class="tag">$1</span>')+'</li>').join('')+'</ul></div>';
  $('lessons').innerHTML=(L.length?L.map(lessonHtml).join(''):'<p class="empty">No lessons yet — they are written when work needs rework.</p>')
    +((S.pending||[]).length?'<p class="warn">'+S.pending.length+' correction(s) waiting to become lessons.</p>':'');
  $('ov-lessons').innerHTML=L.length?L.slice(0,3).map(lessonHtml).join(''):'<p class="empty">No lessons yet — corrections become lessons here.</p>';
  const R=S.rules||[];
  $('memory').innerHTML=R.length?'<ul class="plain">'+R.slice(0,24).map(r=>'<li>'+esc(r.text)+' <span class="tag">'+esc(r.category)+'</span></li>').join('')+'</ul>':'<p class="empty">Nothing yet. Say “a partir de agora…” or “always…” and Legion remembers.</p>';
  const sel=$('agent-team');
  if(sel.options.length<=1&&(S.roster||[]).length)S.roster.forEach(t=>{const o=document.createElement('option');o.value=t.id;o.textContent=t.name;sel.appendChild(o);});
  $('foot').innerHTML='Local only — data lives in <code>'+esc(S.home)+'</code>. Nothing is sent anywhere.';
}
function renderAll(){renderState();renderRunning();renderFeed();renderChart();renderAgents();}
const Q=(()=>{const t=new URLSearchParams(location.search).get('t');return t?'?t='+encodeURIComponent(t):''})();
async function refresh(){try{S=await (await fetch('/api/state'+Q)).json();events=S.events||[];running.clear();events.forEach(track);renderAll();}catch(e){}}
function live(){
  const es=new EventSource('/api/events'+Q);
  es.onopen=()=>{$('dot').classList.add('on');$('livetxt').textContent='live';};
  es.onerror=()=>{$('dot').classList.remove('on');$('livetxt').textContent='reconnecting…';};
  es.onmessage=m=>{try{const e=JSON.parse(m.data);lastArrived=e;events.push(e);track(e);renderRunning();renderFeed();renderChart();renderAgents();
    if(/feedback|lesson|council-end|agent-end|session/.test(e.type))refresh();}catch(_){}};
}
show(location.hash.slice(1)||'overview');
refresh().then(live);
setInterval(()=>{document.querySelectorAll('[data-since]').forEach(el=>{el.textContent=Math.max(0,Math.round((Date.now()-Date.parse(el.dataset.since))/1000))+'s';});},1000);
setInterval(refresh,15000);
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
module.exports = { server, state, authorized, TOKEN, ROSTER };
