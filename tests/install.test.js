'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const run = (...a) => spawnSync(process.execPath, [path.join(ROOT, 'install.js'), ...a], { encoding: 'utf8', env: { ...process.env, PATH: '' } });

test('installs and uninstalls cleanly into a sandbox home', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'legion-'));
  // a pre-existing user file must survive
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'AGENTS.md'), '# My rules\n- be nice\n');
  fs.mkdirSync(path.join(home, '.agents', 'skills', 'code-review'), { recursive: true });
  fs.writeFileSync(path.join(home, '.agents', 'skills', 'code-review', 'SKILL.md'), 'mine');

  // simulate a skill left by a previous Legion version
  fs.mkdirSync(path.join(home, '.legion'), { recursive: true });
  const old = path.join(home, '.agents', 'skills', 'old-legion-skill');
  fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(path.join(old, '.legion-managed'), 'legion');
  fs.writeFileSync(path.join(home, '.legion', 'install-manifest.json'), JSON.stringify({ version: 1, claude: {}, codex: { files: [old] } }));

  let r = run('--home', home, '--codex');
  assert.strictEqual(r.status, 0, r.stderr + r.stdout);
  assert.ok(!fs.existsSync(old), 'stale skill from previous version should be removed');
  r = run('--home', home, '--claude', '--files');
  assert.strictEqual(r.status, 0, r.stderr + r.stdout);

  assert.ok(fs.existsSync(path.join(home, '.legion', 'bin', 'memory.js')));
  assert.strictEqual(fs.readdirSync(path.join(home, '.codex', 'agents')).length, 80);
  assert.strictEqual(fs.readFileSync(path.join(home, '.agents', 'skills', 'code-review', 'SKILL.md'), 'utf8'), 'mine');
  const agentsMd = fs.readFileSync(path.join(home, '.codex', 'AGENTS.md'), 'utf8');
  assert.match(agentsMd, /# My rules/);
  assert.match(agentsMd, /LEGION:BEGIN/);
  const settings = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert.ok(settings.hooks.UserPromptSubmit.length === 1);

  // idempotent
  r = run('--home', home, '--codex');
  assert.strictEqual(r.status, 0);
  assert.strictEqual(fs.readFileSync(path.join(home, '.codex', 'AGENTS.md'), 'utf8').split('LEGION:BEGIN').length, 2);

  r = run('--home', home, '--uninstall', '--purge');
  assert.strictEqual(r.status, 0, r.stderr + r.stdout);
  assert.strictEqual(fs.readFileSync(path.join(home, '.codex', 'AGENTS.md'), 'utf8').trim(), '# My rules\n- be nice');
  assert.strictEqual(fs.readFileSync(path.join(home, '.agents', 'skills', 'code-review', 'SKILL.md'), 'utf8'), 'mine');
  assert.ok(!fs.existsSync(path.join(home, '.legion')));
  assert.strictEqual(fs.readdirSync(path.join(home, '.claude', 'agents')).length, 0);
  fs.rmSync(home, { recursive: true, force: true });
});

test('tampered manifest cannot delete files outside Legion folders', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'legion-home-'));
  const victim = fs.mkdtempSync(path.join(os.tmpdir(), 'legion-victim-'));
  const precious = path.join(victim, 'precious.txt');
  fs.writeFileSync(precious, 'do not delete');
  const inside = path.join(home, '.codex', 'agents', 'stale.md');
  fs.mkdirSync(path.dirname(inside), { recursive: true });
  fs.writeFileSync(inside, 'stale');
  fs.mkdirSync(path.join(home, '.legion'), { recursive: true });
  fs.writeFileSync(path.join(home, '.legion', 'install-manifest.json'), JSON.stringify({
    version: 2,
    codex: { files: [precious, victim, inside, path.join(home, '..', 'escape.txt')] },
    claude: {}, gemini: {}, cursor: {}, shared: {}
  }));
  const r = run('--home', home, '--uninstall', '--codex');
  assert.strictEqual(r.status, 0, r.stderr + r.stdout);
  assert.strictEqual(fs.readFileSync(precious, 'utf8'), 'do not delete', 'file outside Legion folders must survive');
  assert.ok(fs.existsSync(victim));
  assert.ok(!fs.existsSync(inside), 'legit stale file inside a managed folder is still removed');
  assert.match(r.stdout, /skipped deletion outside Legion folders/);
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(victim, { recursive: true, force: true });
});

test('windows quoting neutralises shell metacharacters and refuses %', () => {
  const { quoteWinArg, quoteWinCommand, isInside, isPurgeable } = require('../install.js');
  assert.strictEqual(quoteWinArg('plain'), 'plain');
  assert.strictEqual(quoteWinArg(''), '""');
  assert.strictEqual(quoteWinArg('C:\\My Tools\\claude.cmd'), '"C:\\My Tools\\claude.cmd"');
  assert.strictEqual(quoteWinArg('a & del b'), '"a & del b"');
  assert.strictEqual(quoteWinArg('say "hi"'), '"say \\"hi\\""');
  assert.strictEqual(quoteWinArg('C:\\trailing\\'), 'C:\\trailing\\');
  assert.strictEqual(quoteWinArg('C:\\trailing space\\'), '"C:\\trailing space\\\\"');
  assert.strictEqual(quoteWinArg('%PATH%'), null);
  assert.strictEqual(quoteWinArg('a\nb'), null);
  assert.strictEqual(quoteWinCommand(['claude.cmd', 'plugin', 'install', 'legion@legion-ai']), 'claude.cmd plugin install legion@legion-ai');
  assert.strictEqual(quoteWinCommand(['claude.cmd', '%USERPROFILE%']), null);
  assert.strictEqual(isInside('/a/b', '/a/b/c'), true);
  assert.strictEqual(isInside('/a/b', '/a/bc'), false);
  assert.strictEqual(isInside('/a/b', '/a/b/../c'), false);
  assert.strictEqual(isPurgeable(os.homedir()), false);
  assert.strictEqual(isPurgeable(path.join(os.tmpdir(), 'whatever', '.legion')), true);
});
