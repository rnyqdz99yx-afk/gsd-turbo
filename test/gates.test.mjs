import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpDir, tmpGitRepo } from './helpers/tmp.mjs';
import { ABSENT, GATE_KEYS, gatesRel, createGsdConfig, gsdText, gatesOff, gatesRestore, gatesActive, docsCommitsOff, docsCommitsRestore, ensureChunkedParallel, sameConfig } from '../lib/gates.mjs';
import { runPhaseCommand } from '../lib/cli-phase.mjs';

const git = (root, ...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
const cfgPath = (root) => path.join(root, '.planning', 'config.json');

// Behaves like gsd-tools config-get/config-set on .planning/config.json (G7), including the rewrite format.
function fakeCfg(root, active = ['nyquist', 'security', 'ui', 'code-review']) {
  const load = () => JSON.parse(fs.readFileSync(cfgPath(root), 'utf8'));
  const at = (o, k) => k.split('.').reduce((x, s) => (x && typeof x === 'object' && Object.hasOwn(x, s) ? x[s] : undefined), o);
  return {
    get(k) {
      const v = at(load(), k);
      return v === undefined ? ABSENT : typeof v === 'string' ? v : JSON.stringify(v);
    },
    set(k, raw) {
      const c = load();
      const parts = k.split('.');
      let cur = c;
      for (const s of parts.slice(0, -1)) cur = cur[s] && typeof cur[s] === 'object' ? cur[s] : (cur[s] = {});
      if (raw === 'null') delete cur[parts.at(-1)];
      else cur[parts.at(-1)] = raw === 'true' ? true : raw === 'false' ? false : raw;
      fs.writeFileSync(cfgPath(root), JSON.stringify(c, null, 2));
    },
    activeCaps: () => active,
  };
}

// Byte-exact assertions: a global core.autocrlf=true (common on Windows) must not rewrite line ends.
function repo() {
  const root = tmpGitRepo();
  git(root, 'config', 'core.autocrlf', 'false');
  return root;
}

function project(text) {
  const root = repo();
  fs.mkdirSync(path.join(root, '.planning', 'turbo'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'turbo', '.gitignore'), 'run/\nlogs/\nlocks/\n'); // as turbo-run init writes it
  fs.writeFileSync(cfgPath(root), text);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'config');
  return root;
}

// .planning/ is git-ignored, but its config.json was committed before that and stays tracked.
function ignoredPlanning(text) {
  const root = repo();
  fs.mkdirSync(path.join(root, '.planning'));
  fs.writeFileSync(cfgPath(root), text);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'config');
  fs.writeFileSync(path.join(root, '.gitignore'), '.planning/\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'ignore planning');
  return root;
}

// A pre-commit hook that rejects every commit until the returned function removes it (tmpGitRepo points core.hooksPath here).
function rejectCommits(root) {
  const hook = path.join(root, '.git', 'hooks', 'pre-commit');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\necho "hook says no" >&2\nexit 1\n', { mode: 0o755 });
  return () => fs.rmSync(hook);
}

const GATES_ON = '{\n  "workflow": {\n    "security_enforcement": true\n  }\n}\n';

test('gates off commits config + state; restore brings back the exact bytes, removes the state, keeps the active list', () => {
  const original = '{\n  "workflow": {\n    "code_review": true,\n    "ui_review": false\n  }\n}\n';
  const root = project(original);
  const cfg = fakeCfg(root, ['security', 'code-review']);
  assert.equal(gatesActive(root, '3'), null);
  const off = gatesOff({ root, phase: '3', cfg });
  assert.equal(off.changed, true);
  assert.equal(off.commit.committed, true);
  assert.deepEqual(off.state.active, ['security', 'code-review']);
  assert.equal(off.state.original[GATE_KEYS.nyquist], ABSENT);
  assert.equal(off.state.original[GATE_KEYS.ui], 'false');
  assert.deepEqual(JSON.parse(fs.readFileSync(cfgPath(root), 'utf8')).workflow, { code_review: false, ui_review: false, nyquist_validation: false, security_enforcement: false });
  assert.equal(git(root, 'status', '--porcelain'), '');
  assert.deepEqual(gatesActive(root, '3'), ['security', 'code-review']);
  assert.equal(gatesOff({ root, phase: '3', cfg }).changed, false, 'idempotent');
  cfg.set('workflow._auto_chain_active', 'false'); // GSD's execute-phase writes this key itself
  const back = gatesRestore({ root, phase: '3', cfg });
  assert.equal(back.changed, true);
  assert.equal(fs.readFileSync(cfgPath(root), 'utf8'), original);
  assert.ok(!fs.existsSync(path.join(root, gatesRel('3'))));
  assert.deepEqual(gatesActive(root, '3'), ['security', 'code-review'], 'the fan-out after the restore still knows the active gates');
  assert.equal(git(root, 'status', '--porcelain'), '');
  assert.deepEqual(git(root, 'log', '-2', '--format=%s').split('\n'), ['chore(turbo): phase 3 built-in gates restored', 'chore(turbo): phase 3 built-in gates off while GSD executes']);
  assert.equal(gatesRestore({ root, phase: '3', cfg }).changed, false, 'idempotent');
});

// A stop inside step execute restores the gates (Stopping early); the resumed step execute turns them off again.
test('off, restore, off, restore: the second off records the restored values as the originals, nothing is lost', () => {
  const original = '{\n  "workflow": {\n    "code_review": true,\n    "ui_review": false\n  }\n}\n';
  const root = project(original);
  const cfg = fakeCfg(root, ['security', 'code-review']);
  const first = gatesOff({ root, phase: '3', cfg });
  gatesRestore({ root, phase: '3', cfg });
  const second = gatesOff({ root, phase: '3', cfg });
  assert.equal(second.changed, true, 'after a restore, gates off starts over instead of reusing a state');
  assert.deepEqual(second.state.original, first.state.original);
  assert.deepEqual(second.state.active, ['security', 'code-review']);
  assert.deepEqual(JSON.parse(fs.readFileSync(cfgPath(root), 'utf8')).workflow, { code_review: false, ui_review: false, nyquist_validation: false, security_enforcement: false });
  assert.equal(gatesRestore({ root, phase: '3', cfg }).changed, true);
  assert.equal(fs.readFileSync(cfgPath(root), 'utf8'), original);
  assert.deepEqual(gatesActive(root, '3'), ['security', 'code-review'], 'the fan-out still knows the active gates');
  assert.equal(git(root, 'status', '--porcelain'), '');
});

test('gates off again retries the commit an interrupted run left undone', () => {
  const root = project('{}\n');
  const cfg = fakeCfg(root);
  fs.mkdirSync(path.join(root, '.planning', 'turbo', 'gates'), { recursive: true });
  fs.writeFileSync(path.join(root, gatesRel('3')), JSON.stringify({ phase: '3', active: ['security'] }));
  cfg.set(GATE_KEYS.security, 'false');
  const again = gatesOff({ root, phase: '3', cfg });
  assert.deepEqual([again.changed, again.commit.committed], [false, true]);
  assert.equal(git(root, 'status', '--porcelain'), '');
});

test('a git-ignored or untracked .planning/config.json: toggles work, nothing is committed, nothing fails', () => {
  const root = repo();
  fs.writeFileSync(path.join(root, '.gitignore'), '.planning/\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'ignore planning');
  fs.mkdirSync(path.join(root, '.planning'));
  fs.writeFileSync(cfgPath(root), '{}');
  const cfg = fakeCfg(root);
  const off = gatesOff({ root, phase: '3', cfg });
  assert.equal(off.commit.committed, false);
  assert.equal(gatesRestore({ root, phase: '3', cfg }).changed, true);
  assert.ok(sameConfig(JSON.parse(fs.readFileSync(cfgPath(root), 'utf8')), {}));
  assert.equal(git(root, 'status', '--porcelain'), '');

  const loose = repo(); // .planning/config.json exists, is not ignored, and git does not track it
  fs.mkdirSync(path.join(loose, '.planning'));
  fs.writeFileSync(cfgPath(loose), '{}');
  const looseCfg = fakeCfg(loose);
  const head = git(loose, 'rev-parse', 'HEAD');
  assert.deepEqual(gatesOff({ root: loose, phase: '3', cfg: looseCfg }).commit, { committed: false, reason: 'config not tracked' });
  assert.equal(gatesRestore({ root: loose, phase: '3', cfg: looseCfg }).commit.committed, false);
  assert.equal(ensureChunkedParallel({ root: loose, cfg: looseCfg }).commit.committed, false);
  assert.equal(git(loose, 'rev-parse', 'HEAD'), head);
  assert.equal(git(loose, 'ls-files', '--', '.planning'), '');
});

test('a tracked config inside a git-ignored .planning/ is committed alone; the ignored state file never is', () => {
  const root = ignoredPlanning(GATES_ON);
  const cfg = fakeCfg(root);
  assert.equal(gatesOff({ root, phase: '3', cfg }).commit.committed, true);
  assert.equal(JSON.parse(git(root, 'show', 'HEAD:.planning/config.json')).workflow.security_enforcement, false);
  assert.deepEqual(gatesOff({ root, phase: '3', cfg }).commit, { committed: false, reason: 'no changes' }, 'a re-run does not trip over the ignored state file');
  assert.equal(gatesRestore({ root, phase: '3', cfg }).commit.committed, true);
  assert.equal(fs.readFileSync(cfgPath(root), 'utf8'), GATES_ON);
  assert.equal(git(root, 'show', 'HEAD:.planning/config.json'), GATES_ON.trim());
  assert.equal(git(root, 'ls-files', '--', '.planning'), '.planning/config.json');
  assert.equal(git(root, 'status', '--porcelain'), '');
});

test('a restore commit a hook rejected keeps the state, so gates restore again commits (state tracked, or ignored with the config tracked)', () => {
  for (const make of [project, ignoredPlanning]) {
    const root = make(GATES_ON);
    const cfg = fakeCfg(root, ['security']);
    gatesOff({ root, phase: '3', cfg });
    const allow = rejectCommits(root);
    assert.throws(() => gatesRestore({ root, phase: '3', cfg }), /git commit failed/);
    assert.ok(fs.existsSync(path.join(root, gatesRel('3'))), `${make.name}: the state is kept for the retry`);
    allow();
    const again = gatesRestore({ root, phase: '3', cfg });
    assert.deepEqual([again.changed, again.commit], [true, { committed: true }]);
    assert.ok(!fs.existsSync(path.join(root, gatesRel('3'))));
    assert.equal(fs.readFileSync(cfgPath(root), 'utf8'), GATES_ON);
    assert.equal(git(root, 'show', 'HEAD:.planning/config.json'), GATES_ON.trim());
    assert.equal(git(root, 'ls-tree', '-r', '--name-only', 'HEAD', '--', '.planning/turbo/gates'), '');
    assert.equal(git(root, 'status', '--porcelain'), '');
    assert.deepEqual(gatesRestore({ root, phase: '3', cfg }), { changed: false });
  }
});

test('a restore that stopped before its commit is committed by the next restore (HEAD still has the state)', () => {
  const root = project(GATES_ON);
  const cfg = fakeCfg(root, ['security']);
  gatesOff({ root, phase: '3', cfg });
  fs.writeFileSync(cfgPath(root), GATES_ON); // what the stopped restore left: values back, state removed, no commit
  fs.rmSync(path.join(root, gatesRel('3')));
  assert.deepEqual(gatesRestore({ root, phase: '3', cfg }), { changed: false, commit: { committed: true } });
  assert.equal(git(root, 'show', 'HEAD:.planning/config.json'), GATES_ON.trim());
  assert.equal(git(root, 'ls-tree', '-r', '--name-only', 'HEAD', '--', '.planning/turbo/gates'), '');
  assert.equal(git(root, 'status', '--porcelain'), '');
});

test('a restore after a gates-off commit that never landed is complete: "no changes" keeps no state', () => {
  const root = project(GATES_ON);
  const cfg = fakeCfg(root);
  const allow = rejectCommits(root);
  assert.throws(() => gatesOff({ root, phase: '3', cfg }), /git commit failed/);
  allow();
  assert.deepEqual(gatesRestore({ root, phase: '3', cfg }).commit, { committed: false, reason: 'no changes' });
  assert.ok(!fs.existsSync(path.join(root, gatesRel('3'))));
  assert.equal(fs.readFileSync(cfgPath(root), 'utf8'), GATES_ON);
  assert.equal(git(root, 'status', '--porcelain'), '');
  assert.equal(gatesOff({ root, phase: '4', cfg }).changed, true, 'another phase is not blocked by a kept state');
});

test('a repository without a commit: gates and docs toggles work, nothing is committed', () => {
  const root = tmpDir('git');
  git(root, 'init', '-q');
  git(root, 'config', 'core.autocrlf', 'false');
  fs.mkdirSync(path.join(root, '.planning'));
  fs.writeFileSync(cfgPath(root), '{}');
  const cfg = fakeCfg(root);
  const off = gatesOff({ root, phase: '3', cfg });
  assert.equal(off.state.base, null);
  assert.deepEqual(off.commit, { committed: false, reason: 'config not tracked' });
  assert.equal(gatesRestore({ root, phase: '3', cfg }).changed, true);
  assert.ok(sameConfig(JSON.parse(fs.readFileSync(cfgPath(root), 'utf8')), {}));
  assert.equal(docsCommitsOff({ root, phase: '3', cfg }).changed, true);
  assert.equal(docsCommitsRestore({ root, phase: '3', cfg }).changed, true);
  assert.ok(sameConfig(JSON.parse(fs.readFileSync(cfgPath(root), 'utf8')), {}));
});

test('docs-off refuses a decimal phase: GSD cannot key phase_commit_docs for it', () => {
  const original = '{\n  "commit_docs": true\n}\n';
  const root = project(original);
  const cfg = fakeCfg(root);
  const r = docsCommitsOff({ root, phase: '3.1', cfg });
  assert.equal(r.changed, false);
  assert.match(r.reason, /decimal phase 3\.1.*one at a time/);
  assert.equal(fs.readFileSync(cfgPath(root), 'utf8'), original);
  assert.deepEqual(docsCommitsRestore({ root, phase: '3.1', cfg }), { changed: false });
});

test('gates off refuses while another phase still has its gates off', () => {
  const root = project('{}\n');
  const cfg = fakeCfg(root);
  gatesOff({ root, phase: '2', cfg });
  const head = git(root, 'rev-parse', 'HEAD');
  assert.throws(() => gatesOff({ root, phase: '3', cfg }), /phase 2 .*turbo-run gates restore 2/);
  assert.ok(!fs.existsSync(path.join(root, gatesRel('3'))));
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  gatesRestore({ root, phase: '2', cfg });
  assert.equal(gatesOff({ root, phase: '3', cfg }).changed, true);
});

test('gates off and chunked put a leftover docs-off value back before they commit the config', () => {
  for (const run of [(root, cfg) => gatesOff({ root, phase: '4', cfg }), (root, cfg) => ensureChunkedParallel({ root, cfg })]) {
    const root = project('{}\n');
    const cfg = fakeCfg(root);
    docsCommitsOff({ root, phase: '3', cfg }); // a prologue stopped before docs-restore
    assert.equal(run(root, cfg).commit.committed, true);
    assert.equal(JSON.parse(git(root, 'show', 'HEAD:.planning/config.json')).phase_commit_docs, undefined);
    assert.ok(!fs.existsSync(path.join(root, '.planning', 'turbo', 'run', 'docs-p3.json')));
    assert.equal(git(root, 'status', '--porcelain'), '');
  }
});

test('turbo-run gates: phase checked before gsd-core, real commit outcomes, refusals', async () => {
  const root = project('{}\n');
  const cfg = fakeCfg(root);
  const lines = [];
  const io = { out: (l) => lines.push(l), err: (l) => lines.push(l) };
  const run = (r, c, ...args) => runPhaseCommand('gates', args, { root: r, ...io, deps: { gsdConfig: c } });
  assert.equal(await runPhaseCommand('gates', ['off'], { root, ...io }), 2);
  assert.equal(lines.pop(), 'usage: turbo-run gates off <phase>');
  assert.equal(await run(root, cfg, 'off', '3'), 0);
  assert.equal(lines.pop(), 'gates off 3: done; committed');
  assert.equal(await run(root, cfg, 'off', '4'), 1);
  assert.match(lines.pop(), /^turbo-run gates: phase 3 .*turbo-run gates restore 3/);
  assert.equal(await run(root, cfg, 'docs-off', '3.1'), 0);
  assert.match(lines.pop(), /^gates docs-off 3\.1: not done: GSD cannot key phase_commit_docs/);
  assert.equal(await run(root, cfg, 'restore', '03'), 0);
  assert.equal(lines.pop(), 'gates restore 3: done; committed');
  assert.equal(await run(root, cfg, 'chunked'), 0);
  assert.equal(lines.pop(), 'planning.chunked_parallel: true (set; committed)');

  const loose = repo(); // untracked config: the output says so instead of "committed"
  fs.mkdirSync(path.join(loose, '.planning'));
  fs.writeFileSync(cfgPath(loose), '{}');
  assert.equal(await run(loose, fakeCfg(loose), 'chunked'), 0);
  assert.equal(lines.pop(), 'planning.chunked_parallel: true (set; config not tracked)');
});

test('sameConfig: empty objects and GSD\'s own workflow._auto_chain_active false mean the same configuration', () => {
  assert.ok(sameConfig({ workflow: {} }, {}));
  assert.ok(sameConfig({ workflow: { _auto_chain_active: false, code_review: true } }, { workflow: { code_review: true } }));
  assert.ok(sameConfig({ workflow: { _auto_chain_active: false } }, {}));
  assert.ok(!sameConfig({ workflow: { _auto_chain_active: true } }, {}));
  assert.ok(!sameConfig({ workflow: { code_review: false } }, { workflow: { code_review: true } }));
});

test('docs commits off/restore for one phase leaves the committed config untouched', () => {
  const original = '{\n  "commit_docs": true\n}\n';
  const root = project(original);
  const cfg = fakeCfg(root);
  assert.equal(docsCommitsOff({ root, phase: '3', cfg }).changed, true);
  assert.equal(JSON.parse(fs.readFileSync(cfgPath(root), 'utf8')).phase_commit_docs['3'], false);
  assert.equal(docsCommitsOff({ root, phase: '3', cfg }).changed, false);
  assert.equal(docsCommitsRestore({ root, phase: '3', cfg }).changed, true);
  assert.equal(fs.readFileSync(cfgPath(root), 'utf8'), original);
  assert.equal(git(root, 'status', '--porcelain'), '');
});

test('ensureChunkedParallel sets the key only when absent and respects an explicit false', () => {
  const root = project('{}\n');
  const cfg = fakeCfg(root);
  const first = ensureChunkedParallel({ root, cfg });
  assert.deepEqual([first.changed, first.value, first.commit.committed], [true, true, true]);
  assert.equal(ensureChunkedParallel({ root, cfg }).changed, false);
  cfg.set('planning.chunked_parallel', 'false');
  const off = ensureChunkedParallel({ root, cfg });
  assert.deepEqual([off.changed, off.value], [false, false]);
  assert.match(off.note, /set to false/);
});

test('createGsdConfig calls gsd-tools with argument arrays, a sentinel default and a timeout', () => {
  const calls = [];
  const exec = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return args.includes('render-hooks') ? JSON.stringify({ activeHooks: [{ kind: 'step', capId: 'security' }, { kind: 'gate', capId: 'nyquist' }] }) : 'true\n';
  };
  const cfg = createGsdConfig({ root: '/p', core: '/core', exec });
  assert.equal(cfg.get('workflow.code_review'), 'true');
  cfg.set('workflow.code_review', 'false');
  assert.deepEqual(cfg.activeCaps(), ['security']);
  assert.deepEqual(calls[0].args.slice(1), ['config-get', 'workflow.code_review', '--default', ABSENT, '--raw', '--cwd', '/p']);
  assert.deepEqual(calls[1].args.slice(1), ['config-set', 'workflow.code_review', 'false', '--cwd', '/p']);
  assert.equal(calls[0].opts.timeout, 30000);
  assert.ok(calls.every((c) => c.cmd === process.execPath && c.args[0] === path.join('/core', 'bin', 'gsd-tools.cjs')));
  const broken = createGsdConfig({ root: '/p', core: '/core', exec: () => { throw new Error('boom'); } });
  assert.deepEqual(broken.activeCaps(), ['nyquist', 'security', 'ui', 'code-review']);
});

test('v0.9.2: a failed gsd-tools call names its error, never the warning GSD prints first', () => {
  // seen in a live run (2026-11-13 to 2026-11-20): «phase.complete failed … gsd-tools: warning: …defaults.json sets
  // model_profile …» in the merge record and the brief, while the real line was «Error: verification is incomplete»
  const fail = (stderr) => () => { throw Object.assign(new Error('Command failed'), { stderr }); };
  const lines = ['gsd-tools: warning: /home/u/.gsd/defaults.json sets model_profile but a project config takes precedence here', 'Error: verification is incomplete: Gaps found', 'at x'];
  assert.throws(() => gsdText('/core', '/p', ['query', 'phase.complete', '37'], fail(lines.join('\r\n'))), { message: 'gsd-tools query phase.complete failed: Error: verification is incomplete: Gaps found' });
  // no Error line: the first line that is no warning
  assert.throws(() => gsdText('/core', '/p', ['query', 'x'], fail(['gsd-tools: warning: w', 'something broke', ''].join('\n'))), { message: 'gsd-tools query x failed: something broke' });
  // only warnings: the first one, as before
  assert.throws(() => gsdText('/core', '/p', ['query', 'x'], fail(['gsd-tools: warning: w1', 'gsd-tools: warning: w2'].join('\n'))), { message: 'gsd-tools query x failed: gsd-tools: warning: w1' });
});
