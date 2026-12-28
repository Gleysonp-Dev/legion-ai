#!/usr/bin/env node
/**
 * Legion Council — cross-AI review. One AI did the work; the others review it, read-only.
 *
 *   node council.js status                       which reviewers are available
 *   node council.js review [--base <ref>] [--focus "<what matters>"]
 *   node council.js plan <file> [--focus "..."]  critique a plan/spec before building
 *   node council.js ask "<question>"             independent second opinions
 *
 * Options: --with codex,claude,gemini   choose reviewers (default: all installed except --host)
 *          --host claude|codex|gemini|cursor   the tool running Legion right now (auto-detected when possible)
 *          --timeout <seconds>  per reviewer (default 600)   --json   machine-readable output
 *
 * Reviewers run in read-only mode: codex `--sandbox read-only`, claude with only Read/Grep/Glob,
 * gemini headless (tools needing approval are refused). Zero dependencies, Node 18+.
 * Privacy: known secret formats are redacted from the diff/plan/question before
 * sending, and sensitive files (.env, keys, credentials) are withheld entirely.
 * Redaction is best-effort — the diff still goes to the reviewer's provider.
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

let mem = null;
try { mem = require('./memory.js'); } catch { /* optional */ }
const LEGION_HOME = process.env.LEGION_HOME || path.join(os.homedir(), '.legion');
const IS_WIN = process.platform === 'win32';
const MAX_DIFF = 80000;
const SEV = { blocker: 0, major: 1, minor: 2, nit: 3 };

/* ---------- reviewers ---------- */

const REVIEWERS = {
  codex: {
    bin: 'codex',
    label: 'Codex (OpenAI)',
    args: out => ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '-o', out, '-'],
    readsOutFile: true
  },
  claude: {
    bin: 'claude',
    label: 'Claude (Anthropic)',
    args: () => ['-p', '--output-format', 'text', '--allowedTools', 'Read,Grep,Glob', '--disallowedTools', 'Bash,Edit,Write,NotebookEdit']
  },
  gemini: {
    bin: 'gemini',
    label: 'Gemini (Google)',
    // LEGION_GEMINI_MODEL picks a lighter model (e.g. a Flash one) when the default is overloaded.
    args: () => [...(process.env.LEGION_GEMINI_MODEL ? ['-m', process.env.LEGION_GEMINI_MODEL] : []), '-p', 'You are a reviewer. Follow the instructions given on standard input exactly.']
  }
};

// Where the AI CLIs usually land when their installer could not add itself to PATH (common on Windows).
function knownLocations(cmd) {
  const h = os.homedir();
  const list = [path.join(h, '.local', 'bin', cmd), path.join(h, '.npm-global', 'bin', cmd), path.join(h, '.bun', 'bin', cmd)];
  if (IS_WIN) {
    const appdata = process.env.APPDATA || path.join(h, 'AppData', 'Roaming');
    list.unshift(path.join(h, '.local', 'bin', cmd + '.exe'));
    list.push(path.join(appdata, 'npm', cmd + '.cmd'));
  } else list.push('/opt/homebrew/bin/' + cmd, '/usr/local/bin/' + cmd);
  return list;
}

const whichCache = {};
function which(cmd) {
  if (cmd in whichCache) return whichCache[cmd];
  const r = spawnSync(IS_WIN ? 'where' : 'which', [cmd], { encoding: 'utf8' });
  const lines = r.status === 0 ? r.stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean) : [];
  // Windows `where` can list an extensionless npm shim first; prefer something Windows can run.
  let found = (IS_WIN && lines.find(l => /\.(exe|cmd|bat)$/i.test(l))) || lines[0] || null;
  if (!found) found = knownLocations(cmd).find(f => { try { return fs.statSync(f).isFile(); } catch { return false; } }) || null;
  return (whichCache[cmd] = found);
}

// Turn a CLI's raw failure into something the user can act on.
const LOGIN_HINT = { codex: 'run `codex login`', claude: 'run `claude` once and sign in (/login)', gemini: 'run `gemini` once and sign in' };
function explainError(key, text) {
  if (/IneligibleOrProjectId|not eligible|GOOGLE_CLOUD_PROJECT/i.test(text || '')) return 'this Google account cannot use the free Gemini login — create a key at aistudio.google.com/apikey, set GEMINI_API_KEY and pick "Use Gemini API Key" in `gemini` → /auth';
  if (/\b503\b|UNAVAILABLE|high demand|overloaded/i.test(text || '')) return key === 'gemini' ? 'Gemini model overloaded (503) — try again later, or use a Flash model: setx LEGION_GEMINI_MODEL "<flash model name from gemini /model>"' : 'service overloaded (503) — try again later';
  if (/\b429\b|RESOURCE_EXHAUSTED|quota/i.test(text || '')) return 'quota or rate limit reached (429) — wait a bit or check your plan/API key limits';
  if (/Opening authentication page|Do you want to continue\? \[Y\/n\]/i.test(text || '')) return `not logged in — ${LOGIN_HINT[key] || 'sign in to this CLI'}`;
  if (/not logged in|please run \/login|login required|unauthori[sz]ed|authenticat|invalid api key|api key not/i.test(text || '')) return `not logged in — ${LOGIN_HINT[key] || 'sign in to this CLI'}`;
  return text;
}

function detectHost() {
  if (process.env.CLAUDECODE || process.env.CLAUDE_CODE_ENTRYPOINT) return 'claude';
  if (process.env.CODEX_SANDBOX || process.env.CODEX_HOME_ACTIVE || process.env.CODEX_THREAD_ID) return 'codex';
  if (process.env.GEMINI_CLI) return 'gemini';
  if (process.env.CURSOR_AGENT || process.env.CURSOR_TRACE_ID) return 'cursor';
  return null;
}

function available() {
  return Object.keys(REVIEWERS).filter(k => which(REVIEWERS[k].bin));
}

function pickReviewers(opts) {
  const host = opts.host || detectHost();
  let list = opts.with ? opts.with.split(',').map(s => s.trim()).filter(Boolean) : available().filter(k => k !== host);
  list = list.filter(k => REVIEWERS[k]);
  return { host, list };
}

/* Quote one argument for cmd.exe. Returns null for values cmd.exe cannot
 * carry safely (%VAR% expands even inside quotes; newlines end the command).
 * Keep in sync with the copy in install.js. */
function quoteWinArg(arg) {
  const s = String(arg);
  if (/[%\r\n]/.test(s)) return null;
  if (s === '') return '""';
  if (!/[\s"&|<>^()]/.test(s)) return s;
  const escaped = s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}
function quoteWinCommand(parts) {
  const quoted = parts.map(quoteWinArg);
  return quoted.includes(null) ? null : quoted.join(' ');
}

function runReviewer(key, prompt, { cwd, timeout }) {
  const r = REVIEWERS[key];
  const outFile = path.join(os.tmpdir(), `legion-council-${key}-${process.pid}-${Date.now()}.txt`);
  return new Promise(resolve => {
    const started = Date.now();
    let stdout = '', stderr = '', done = false;
    const bin = which(r.bin) || r.bin;
    const env = { ...process.env, LEGION_COUNCIL: '1' };
    let child;
    if (IS_WIN && !/\.exe$/i.test(bin)) {
      // .cmd shims need cmd.exe: build one quoted command line ourselves.
      const line = quoteWinCommand([bin, ...r.args(outFile)]);
      if (!line) {
        return resolve({ key, label: r.label, ok: false, error: 'refusing to run reviewer: a path or model name contains % or a newline, which cmd.exe cannot quote safely', text: '', ms: Date.now() - started });
      }
      child = spawn(line, { cwd, shell: true, env });
    } else child = spawn(bin, r.args(outFile), { cwd, env });
    const finish = (status, error) => {
      if (done) return; done = true;
      clearTimeout(timer);
      let text = stdout;
      if (r.readsOutFile) { try { text = fs.readFileSync(outFile, 'utf8') || stdout; fs.rmSync(outFile, { force: true }); } catch { /* use stdout */ } }
      const failed = status !== 0 || !!error;
      // Keep the message, drop stack-trace lines ("at foo (file:…)").
      const msg = stderr.split(/\r?\n/).map(l => l.trim()).filter(l => l && !/^at /.test(l)).slice(-3).join(' ');
      const raw = error || (status !== 0 ? (msg || stderr.trim().slice(-300) || text.trim().slice(0, 300) || `exit ${status}`) : null);
      // Some CLIs exit 0 but only print a login prompt: treat that as a failure, not as a review.
      const loginOnly = !failed && ((text.trim().length < 300 && /not logged in|please run \/login/i.test(text)) || /^\s*Opening authentication page/i.test(text));
      let err = null;
      if (loginOnly || raw) { const why = explainError(key, `${raw || ''} ${stderr.slice(-2000)} ${text.slice(0, 500)}`); err = why !== `${raw || ''} ${stderr.slice(-2000)} ${text.slice(0, 500)}` ? why : raw; }
      resolve({ key, label: r.label, ok: !failed && !loginOnly, error: err, text: text.trim(), ms: Date.now() - started });
    };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } finish(null, `timed out after ${Math.round(timeout / 1000)}s`); }, timeout);
    child.stdout.on('data', c => (stdout += c));
    child.stderr.on('data', c => (stderr += c));
    child.on('error', e => finish(null, e.message));
    child.on('close', code => finish(code));
    child.stdin.on('error', () => { /* reviewer may close stdin early */ });
    child.stdin.end(prompt);
  });
}

/* ---------- prompts ---------- */

const JSON_SPEC = `Respond with ONLY one JSON object, no prose before or after:
{"verdict":"approve" | "changes" | "reject",
 "summary":"one or two sentences",
 "findings":[{"severity":"blocker"|"major"|"minor"|"nit","file":"path or empty","line":0,"issue":"what is wrong and why it matters","fix":"concrete fix"}]}
Use "approve" only if you found no blocker or major issue. Be specific; cite files and lines. Do not pad with praise. Do not modify any file.`;

function git(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : '';
}

/* ---------- secret redaction ----------
 * The diff/plan/question is sent to another vendor's AI. Redact known secret
 * formats before anything leaves this machine. Best-effort, deliberately
 * narrow: commit hashes and UUIDs must survive untouched. */

const PLACEHOLDER = /^(?:\[?redacted\]?|x{3,}|\*{3,}|<[^>]*>|\$\{[^}]*\}|process\.env\b|os\.environ\b|your[-_ ]|example|placeholder|changeme|null|undefined|true|false)/i;

const SECRET_PATTERNS = [
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, () => '[REDACTED:private-key]'],
  ['bearer-token', /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{10,}/g, (m, p1) => p1 + '[REDACTED:bearer-token]'],
  ['url-credentials', /(\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi, (m, p1, p2, p3) => PLACEHOLDER.test(p2) ? m : p1 + '[REDACTED:url-credentials]' + p3],
  ['api-key', /\b(?:sk-(?:proj-|ant-|live-)?[A-Za-z0-9_-]{16,}|sk_live_[A-Za-z0-9]{16,}|rk_live_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{30,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{30,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})/g, () => '[REDACTED:api-key]'],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, () => '[REDACTED:github-token]'],
  ['aws-access-key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, () => '[REDACTED:aws-access-key]'],
  ['slack-token', /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, () => '[REDACTED:slack-token]'],
  ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, () => '[REDACTED:jwt]'],
  // key = value / "key": "value" for secret-looking names; keep the name, hide the value.
  ['secret-assignment', /(\b(?:api[_-]?key|apikey|secret|client[_-]?secret|access[_-]?token|auth[_-]?token|refresh[_-]?token|password|passwd|pwd|private[_-]?key)\b["']?\s*[:=]\s*["']?)([^\s"',;}\]]+)/gi,
    (m, p1, p2) => PLACEHOLDER.test(p2) ? m : p1 + '[REDACTED:secret-assignment]']
];

function redactSecrets(text) {
  let out = String(text == null ? '' : text);
  const byType = {};
  let total = 0;
  for (const [type, re, fn] of SECRET_PATTERNS) {
    out = out.replace(re, (...a) => {
      const r = fn(...a);
      if (r !== a[0]) { byType[type] = (byType[type] || 0) + 1; total++; }
      return r;
    });
  }
  return { text: out, total, byType };
}

// Files that must never be shown to a reviewer, by name.
function isSensitivePath(p) {
  const norm = String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const base = norm.split('/').pop() || '';
  if (/(^|\/)\.aws\//.test(norm)) return true;
  return /^\.env(\..*)?$/i.test(base)
    || /\.(pem|key|p12|pfx|keystore|jks)$/i.test(base)
    || /^id_(rsa|dsa|ecdsa|ed25519)(\..*)?$/i.test(base)
    || /^credentials(\..*)?$/i.test(base)
    || /^\.(npmrc|netrc|pgpass)$/i.test(base)
    || /^service[-_]?account.*\.json$/i.test(base);
}

// Redact a whole diff: sensitive files lose their body entirely, the rest
// goes through the pattern redaction.
function redactDiff(diff) {
  const sections = String(diff || '').split(/(?=^diff --git )/m);
  let total = 0;
  const byType = {};
  const out = sections.map(sec => {
    const head = sec.match(/^diff --git a\/(.+?) b\/(.+)$/m);
    const file = head ? head[2].trim() : null;
    if (file && isSensitivePath(file)) {
      total++; byType['sensitive-file'] = (byType['sensitive-file'] || 0) + 1;
      const header = sec.split('\n').filter(l => /^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename )/.test(l)).join('\n');
      return header + '\n[REDACTED:sensitive-file — body withheld from reviewers]\n';
    }
    const r = redactSecrets(sec);
    total += r.total;
    for (const [k, v] of Object.entries(r.byType)) byType[k] = (byType[k] || 0) + v;
    return r.text;
  });
  return { text: out.join(''), total, byType };
}

// Redactions from the most recent prompt build, for the user-facing report.
let lastRedactions = { total: 0, byType: {}, withheldFiles: 0 };
function noteRedactions(r, withheldFiles) {
  lastRedactions.total += r.total;
  for (const [k, v] of Object.entries(r.byType)) lastRedactions.byType[k] = (lastRedactions.byType[k] || 0) + v;
  if (withheldFiles) lastRedactions.withheldFiles += withheldFiles;
}
function redactionNote() {
  const parts = [];
  if (lastRedactions.total) parts.push(`${lastRedactions.total} secret(s) redacted before sending (${Object.entries(lastRedactions.byType).map(([k, v]) => `${k}×${v}`).join(', ')})`);
  if (lastRedactions.withheldFiles) parts.push(`${lastRedactions.withheldFiles} sensitive untracked file(s) withheld`);
  return parts.join('; ');
}

function buildReviewPrompt({ cwd, base, focus, host }) {
  lastRedactions = { total: 0, byType: {}, withheldFiles: 0 };
  const inRepo = git(['rev-parse', '--is-inside-work-tree'], cwd).trim() === 'true';
  if (!inRepo) throw new Error('council review needs a git repository (run it inside your project).');
  const rawStatus = git(['status', '--short'], cwd);
  const status = rawStatus.split('\n').filter(Boolean).map(line => {
    const p = line.slice(3).split(' -> ').pop().replace(/^"|"$/g, '');
    return isSensitivePath(p) ? line.slice(0, 3) + '[sensitive file withheld]' : line;
  }).join('\n');
  let diff = base ? git(['diff', base], cwd) : git(['diff', 'HEAD'], cwd);
  if (!diff.trim() && !base) diff = git(['show', '--stat', '--patch', 'HEAD'], cwd); // nothing uncommitted: review the last commit
  const allUntracked = git(['ls-files', '--others', '--exclude-standard'], cwd).split('\n').filter(Boolean);
  const untracked = allUntracked.filter(f => !isSensitivePath(f)).slice(0, 50);
  const withheld = allUntracked.length - allUntracked.filter(f => !isSensitivePath(f)).length;
  if (!diff.trim() && !untracked.length) throw new Error('nothing to review: no changes found.');
  let truncated = false;
  if (diff.length > MAX_DIFF) { diff = diff.slice(0, MAX_DIFF); truncated = true; }
  const red = redactDiff(diff);
  diff = red.text;
  noteRedactions(red, withheld);
  const safeFocus = focus ? redactSecrets(focus) : null;
  if (safeFocus) noteRedactions(safeFocus);
  const note = redactionNote();
  return `You are an independent senior reviewer on the Legion council.
Another AI${host ? ` (${host})` : ''} produced the changes below in this repository. Review them critically for correctness, security, missing or weak tests, unmet requirements, and maintainability.
You may read files in the repository to understand context (read-only) — except sensitive files (.env, keys, credentials), which are withheld on purpose. Never edit files or run commands that change anything.
${safeFocus ? `\nWhat matters most for this change: ${safeFocus.text}\n` : ''}${note ? `\nPrivacy: ${note}. [REDACTED:...] markers are not code defects.\n` : ''}
${JSON_SPEC}

## git status
${status || '(clean)'}
${untracked.length ? `\n## New untracked files (read them from disk)\n${untracked.join('\n')}\n` : ''}
## Diff${base ? ` against ${base}` : ''}${truncated ? ' (truncated — read the files for the rest)' : ''}
\`\`\`diff
${diff}
\`\`\`
`;
}

function buildPlanPrompt({ file, focus, host }) {
  lastRedactions = { total: 0, byType: {}, withheldFiles: 0 };
  const raw = fs.readFileSync(file, 'utf8').slice(0, MAX_DIFF);
  const red = redactSecrets(raw);
  noteRedactions(red);
  const safeFocus = focus ? redactSecrets(focus) : null;
  if (safeFocus) noteRedactions(safeFocus);
  const note = redactionNote();
  return `You are an independent senior reviewer on the Legion council.
Another AI${host ? ` (${host})` : ''} wrote the plan below. Challenge it before anyone builds it: wrong assumptions, missing requirements, risks, simpler alternatives, wrong order of work.
You may read repository files for context (read-only) — except sensitive files (.env, keys, credentials), which are withheld on purpose. Never edit anything.
${safeFocus ? `\nWhat matters most: ${safeFocus.text}\n` : ''}${note ? `\nPrivacy: ${note}. [REDACTED:...] markers are not plan defects.\n` : ''}
${JSON_SPEC}

## Plan (${path.basename(file)})
${red.text}
`;
}

function buildAskPrompt({ question }) {
  lastRedactions = { total: 0, byType: {}, withheldFiles: 0 };
  const red = redactSecrets(question);
  noteRedactions(red);
  return `You are one of several independent experts on the Legion council giving a second opinion.
Answer the question below on your own, with your reasoning and the main risks. You may read files in the current directory for context (read-only) — except sensitive files (.env, keys, credentials), which are withheld on purpose. Never edit anything.
Reply in under 300 words. End with one line: "Confidence: high|medium|low".

Question: ${red.text}
`;
}

/* ---------- parsing & merging ---------- */

function parseVerdict(text) {
  if (!text) return null;
  const cands = [];
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) cands.push(fence[1]);
  const i = text.indexOf('{'), j = text.lastIndexOf('}');
  if (i >= 0 && j > i) cands.push(text.slice(i, j + 1));
  for (const c of cands) {
    try {
      const o = JSON.parse(c);
      if (o && typeof o === 'object' && o.verdict) {
        o.verdict = String(o.verdict).toLowerCase();
        o.findings = Array.isArray(o.findings) ? o.findings.map(f => ({
          severity: SEV[String(f.severity || '').toLowerCase()] != null ? String(f.severity).toLowerCase() : 'minor',
          file: f.file || '', line: Number(f.line) || 0, issue: String(f.issue || '').trim(), fix: String(f.fix || '').trim()
        })).filter(f => f.issue) : [];
        return o;
      }
    } catch { /* try next */ }
  }
  return null;
}

function merge(results) {
  const reviews = results.map(r => ({ ...r, parsed: r.ok ? parseVerdict(r.text) : null }));
  const verdicts = reviews.filter(r => r.parsed).map(r => r.parsed.verdict);
  const consensus = !verdicts.length ? 'no-verdict' : verdicts.includes('reject') ? 'reject' : verdicts.includes('changes') ? 'changes' : 'approve';
  const findings = [];
  for (const r of reviews) for (const f of (r.parsed ? r.parsed.findings : [])) {
    const dup = findings.find(x => x.file === f.file && f.file && Math.abs(x.line - f.line) <= 2 && x.severity === f.severity);
    if (dup) { if (!dup.by.includes(r.key)) dup.by.push(r.key); continue; }
    findings.push({ ...f, by: [r.key] });
  }
  findings.sort((a, b) => SEV[a.severity] - SEV[b.severity] || b.by.length - a.by.length);
  findings.forEach((f, i) => (f.id = `F${i + 1}`));
  return { consensus, reviews, findings };
}

/* ---------- output ---------- */

const ICON = { approve: '✅', changes: '🟡', reject: '⛔', 'no-verdict': '❔' };

function renderReview(mode, merged, meta) {
  const out = [`# Legion Council — ${mode}`, '', `**Consensus: ${ICON[merged.consensus]} ${merged.consensus}** · reviewers: ${merged.reviews.map(r => r.label).join(', ') || 'none'}${meta.host ? ` · author: ${meta.host}` : ''}`, ''];
  if (meta.redactions) out.push(`_Privacy: ${meta.redactions}._`, '');
  out.push('| Reviewer | Verdict | Summary | Time |', '|---|---|---|---|');
  for (const r of merged.reviews) {
    const v = r.parsed ? `${ICON[r.parsed.verdict] || ''} ${r.parsed.verdict}` : r.ok ? '❔ unparsed' : '⚠️ failed';
    const sum = r.parsed ? (r.parsed.summary || '').replace(/\|/g, '/') : (r.error || 'reply was not JSON — see raw output').replace(/\|/g, '/');
    out.push(`| ${r.label} | ${v} | ${sum.slice(0, 220)} | ${Math.round(r.ms / 1000)}s |`);
  }
  out.push('');
  if (merged.findings.length) {
    out.push('## Findings', '', '| id | severity | where | issue | suggested fix | raised by |', '|---|---|---|---|---|---|');
    for (const f of merged.findings) out.push(`| ${f.id} | ${f.severity} | ${f.file ? `${f.file}${f.line ? ':' + f.line : ''}` : '—'} | ${f.issue.replace(/\|/g, '/')} | ${f.fix.replace(/\|/g, '/')} | ${f.by.join(', ')} |`);
    out.push('', '**Next:** for each finding, either fix it or reject it with a reason (the author has the final word — reviewers can be wrong). Re-run `council review` after fixing blockers/majors.');
  } else out.push('No findings.');
  for (const r of merged.reviews.filter(x => !x.parsed && x.text)) out.push('', `<details><summary>Raw reply from ${r.label}</summary>\n\n${r.text.slice(0, 4000)}\n\n</details>`);
  return out.join('\n');
}

function renderAsk(question, results) {
  const out = [`# Legion Council — second opinions`, '', `**Question:** ${question}`, ''];
  for (const r of results) out.push(`## ${r.label}${r.ok ? '' : ' — ⚠️ failed'}`, '', r.ok ? r.text : r.error, '');
  out.push('**Next:** compare the opinions with your own; where they disagree, say why you side with one.');
  return out.join('\n');
}

function saveReport(mode, markdown, data) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  // Sandboxed hosts (e.g. Codex) may not let us write to ~/.legion: fall back to the temp folder.
  // Mission Control's Codex watcher picks the report up from the "Saved:" line either way.
  for (const dir of [path.join(LEGION_HOME, 'council'), path.join(os.tmpdir(), 'legion-council')]) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${stamp}-${mode}.md`);
      fs.writeFileSync(file, markdown + '\n');
      fs.writeFileSync(file.replace(/\.md$/, '.json'), JSON.stringify(data, null, 2));
      return file;
    } catch { /* try next */ }
  }
  return null;
}

/* ---------- CLI ---------- */

function opt(args, flag) { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; }
function positional(args) { const out = []; for (let i = 0; i < args.length; i++) { if (args[i].startsWith('--')) { if (!['--json'].includes(args[i])) i++; continue; } out.push(args[i]); } return out; }

async function main(argv) {
  const [cmd, ...args] = argv;
  const opts = { with: opt(args, '--with'), host: opt(args, '--host'), base: opt(args, '--base'), focus: opt(args, '--focus'), timeout: Math.max(Number(opt(args, '--timeout')) || 600, 240) * 1000 /* reviewers read files: never less than 4 min */, cwd: process.cwd(), json: args.includes('--json') };
  if (!cmd || cmd === 'help' || cmd === '--help') {
    console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 15).map(l => l.replace(/^ \* ?/, '')).join('\n'));
    return;
  }
  if (cmd === 'status') {
    const { host, list } = pickReviewers(opts);
    console.log(`Host (author): ${host || 'unknown (pass --host)'}`);
    for (const k of Object.keys(REVIEWERS)) console.log(`  ${available().includes(k) ? '✔' : '✗'} ${REVIEWERS[k].label}${k === host ? ' — host, will not review its own work' : ''}`);
    console.log(list.length ? `Council for this run: ${list.join(', ')}` : 'No other AI CLI found. Install Codex, Claude Code or Gemini CLI to enable the council.');
    return;
  }
  const { host, list } = pickReviewers(opts);
  if (!list.length) {
    console.log('Legion Council: no independent reviewer available (install another AI CLI: codex, claude or gemini, and log in). Fall back to the chief-reviewer agent.');
    if (mem) mem.logEvent('council-skip', { mode: cmd, host, reason: 'no other AI CLI found' });
    process.exitCode = 2; return;
  }
  let prompt, mode, question;
  if (cmd === 'review') { prompt = buildReviewPrompt({ ...opts, host }); mode = 'review'; }
  else if (cmd === 'plan') {
    const file = positional(args)[0];
    if (!file || !fs.existsSync(file)) throw new Error('usage: council plan <file>');
    prompt = buildPlanPrompt({ file, focus: opts.focus, host }); mode = 'plan';
  } else if (cmd === 'ask') {
    question = positional(args).join(' ');
    if (!question) throw new Error('usage: council ask "<question>"');
    prompt = buildAskPrompt({ question }); mode = 'ask';
  } else throw new Error(`unknown command: ${cmd}`);

  const redactions = redactionNote();
  if (redactions) process.stderr.write(`Legion Council: ${redactions}.\n`);
  if (mem) mem.logEvent('council-start', { mode, reviewers: list, host });
  process.stderr.write(`Legion Council: asking ${list.join(', ')} (read-only)…\n`);
  const results = await Promise.all(list.map(k => runReviewer(k, prompt, opts)));

  let markdown, data;
  if (mode === 'ask') { markdown = renderAsk(redactSecrets(question).text, results); data = { mode, host, question: redactSecrets(question).text, redactions: lastRedactions, results }; }
  else { const merged = merge(results); markdown = renderReview(mode, merged, { host, redactions }); data = { mode, host, consensus: merged.consensus, findings: merged.findings, redactions: lastRedactions, reviews: merged.reviews.map(r => ({ key: r.key, ok: r.ok, error: r.error, ms: r.ms, parsed: r.parsed })) }; }
  const file = saveReport(mode, markdown, data);
  const failed = (data.reviews || data.results || []).filter(r => !r.ok).map(r => `${r.key}: ${r.error || 'failed'}`);
  if (mem) mem.logEvent('council-end', { mode, reviewers: list, consensus: data.consensus || null, findings: (data.findings || []).length, failed, file });
  if (opts.json) console.log(JSON.stringify({ ...data, report: file }, null, 2));
  else console.log(markdown + (file ? `\n\n_Saved: ${file}_` : '\n\n_(report could not be saved)_'));
}

if (require.main === module) main(process.argv.slice(2)).catch(e => { console.error('Legion Council: ' + e.message); process.exitCode = 1; });
module.exports = { parseVerdict, merge, buildReviewPrompt, buildPlanPrompt, buildAskPrompt, renderReview, pickReviewers, REVIEWERS, redactSecrets, redactDiff, isSensitivePath, redactionNote, quoteWinArg, quoteWinCommand, get lastRedactions() { return lastRedactions; } };
