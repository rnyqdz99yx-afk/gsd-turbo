import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PHASE_DIR, finishPhase, laneProject } from './helpers/lane-merge.mjs';
import { IntegrateRefused, SHARED_PLANNING, holdFile, integrateFile, integrateMain, readyRecord } from '../lib/integrate.mjs';
import { runPhaseCommand } from '../lib/cli-phase.mjs';
import { readJson } from '../lib/fsx.mjs';

const read = (dir, rel) => fs.readFileSync(path.join(dir, ...rel.split('/')), 'utf8');
const merging = (dir) => fs.existsSync(path.join(dir, '.git', 'MERGE_HEAD'));

test('main has not moved: nothing to merge, but STATE.md, ROADMAP.md and REQUIREMENTS.md come back from main in one commit', () => {
  const p = laneProject();
  finishPhase(p);
  const mainHead = p.inMain('rev-parse', 'HEAD');
  const r = integrateMain(p.slot, '3', { git: p.git });
  assert.deepEqual([r.state, r.base, r.main, r.head], ['shared', mainHead, 'main', p.inSlot('rev-parse', 'HEAD')]);
  for (const f of SHARED_PLANNING) if (fs.existsSync(path.join(p.root, f))) assert.equal(read(p.slot, f), read(p.root, f), f);
  assert.equal(p.inSlot('log', '-1', '--format=%s'), 'chore(phase-3): take STATE.md, ROADMAP.md, REQUIREMENTS.md from main (turbo integrate)');
  assert.equal(p.inSlot('status', '--porcelain', '--untracked-files=no'), '');
  const rec = readJson(integrateFile(p.slot, '3'), null);
  assert.deepEqual([rec.phase, rec.main, rec.branch, rec.base, rec.state, rec.head], ['3', 'main', 'turbo/p3', mainHead, 'integrated', r.head]);
  assert.ok(fs.existsSync(path.join(p.root, '.planning', 'turbo', 'run', 'p3-integrate.json')), 'the record lives in the control root');
  // run again: already up to date, nothing new
  assert.equal(integrateMain(p.slot, '3', { git: p.git }).state, 'up-to-date');
});

test('main moved: merged into the phase branch; a STATE.md both sides changed takes main\'s version without a conflict', () => {
  const p = laneProject();
  finishPhase(p);
  p.writeMain('src/other.js', 'export const other = 2;\n');
  p.writeMain('.planning/STATE.md', '# State\n\nStatus: Phase 2 complete\n');
  const mainHead = p.commitMain('feat: phase 2');
  const r = integrateMain(p.slot, '3', { git: p.git });
  assert.deepEqual([r.state, r.base], ['merged', mainHead]);
  assert.equal(p.inSlot('rev-parse', 'HEAD^2'), mainHead);
  assert.equal(p.inSlot('log', '-1', '--format=%s'), 'Merge main into turbo/p3 (turbo integrate)');
  assert.equal(read(p.slot, '.planning/STATE.md'), '# State\n\nStatus: Phase 2 complete\n');
  assert.equal(read(p.slot, 'src/other.js'), 'export const other = 2;\n');
  assert.equal(read(p.slot, 'src/feature.js'), 'export const feature = 1;\n');
  assert.equal(merging(p.slot), false);
});

test('a conflict in code stays for the lane; after it resolves and stages the file, a second run commits the merge', () => {
  const p = laneProject();
  finishPhase(p, { code: { 'src/app.js': 'export const app = 3;\n' } });
  p.writeMain('src/app.js', 'export const app = 2;\n');
  p.commitMain('feat: app 2');
  const r = integrateMain(p.slot, '3', { git: p.git });
  assert.deepEqual([r.state, r.conflicts], ['conflicts', ['src/app.js']]);
  assert.equal(merging(p.slot), true);
  assert.equal(readJson(integrateFile(p.slot, '3'), null).state, 'conflicts');
  p.writeSlot('src/app.js', 'export const app = 3;\n');
  p.inSlot('add', 'src/app.js');
  const again = integrateMain(p.slot, '3', { git: p.git });
  assert.deepEqual([again.state, again.base], ['merged', r.base]);
  assert.equal(merging(p.slot), false);
  assert.equal(readJson(integrateFile(p.slot, '3'), null).state, 'integrated');
});

test('refusals change nothing: not this phase, uncommitted changes, a merge turbo did not start; outside a slot nothing to do', () => {
  const p = laneProject();
  finishPhase(p);
  assert.deepEqual(integrateMain(p.root, '3', { git: p.git }), { state: 'not-slot' });
  const refused = (phase, re) => assert.throws(() => integrateMain(p.slot, phase, { git: p.git }), (e) => e instanceof IntegrateRefused && re.test(e.message));
  refused('4', /this slot holds no active job of phase 4/);
  p.writeSlot('src/feature.js', 'dirty\n');
  refused('3', /uncommitted changes: src\/feature\.js; commit or discard them first/);
  p.inSlot('checkout', '--', 'src/feature.js');
  p.writeMain('src/feature.js', 'export const feature = 0;\n');
  p.commitMain('main side');
  p.inSlot('fetch', '-q', 'origin');
  try { p.inSlot('merge', '--no-ff', '--no-commit', 'origin/main'); } catch { /* a conflict: the merge stays in progress */ }
  refused('3', /a merge of [0-9a-f]{12} is in progress that turbo-run integrate did not start: finish it or abort it \(git merge --abort\) first/);
  assert.equal(read(p.slot, `${PHASE_DIR}/03-01-PLAN.md`).startsWith('---'), true);
});

// Issue #6 (Windows, core.autocrlf=true, a build lane at close): the slot held the phase's UAT file rewritten in line
// endings only and GSD's state.json with the build's begin step still in it. Nobody's work, yet integrate refused at
// every relaunch. The test repositories have no core.autocrlf: the CRLF bytes are written by hand.
const UAT = `${PHASE_DIR}/03-UAT.md`;
const STATE_JSON = '.planning/state.json';
const STATE_COMMITTED = '{\n  "phase": "3"\n}\n';
const STATE_REWRITTEN = '{\n  "phase": "3",\n  "next_command": "/gsd-verify-work 3"\n}\n';
const bookkeepingProject = () => {
  const p = laneProject({ files: { [STATE_JSON]: STATE_COMMITTED, [UAT]: '# UAT\n\nresult: pass\n' } });
  finishPhase(p);
  assert.equal(p.inSlot('ls-files', '--', STATE_JSON), STATE_JSON, 'the project tracks state.json');
  return p;
};

test('issue #6: GSD\'s state.json and a file that differs only in line endings are put back; integrate and ready go on', () => {
  const p = bookkeepingProject();
  const rewrite = () => {
    p.writeSlot(STATE_JSON, STATE_REWRITTEN);
    p.writeSlot(UAT, '# UAT\r\n\r\nresult: pass\r\n');
  };
  rewrite();
  assert.equal(p.inSlot('status', '--porcelain', '--untracked-files=no'), ` M ${UAT}\n M ${STATE_JSON}`);
  const r = integrateMain(p.slot, '3', { git: p.git });
  assert.equal(r.state, 'shared');
  assert.equal(p.inSlot('status', '--porcelain', '--untracked-files=no'), '');
  assert.deepEqual([read(p.slot, UAT), read(p.slot, STATE_JSON)], ['# UAT\n\nresult: pass\n', STATE_COMMITTED]);
  // the verifier runs GSD again after the merge: ready puts the same two back
  rewrite();
  assert.equal(readyRecord(p.slot, '3', { base: r.base, git: p.git }).base, r.base);
  assert.equal(p.inSlot('status', '--porcelain', '--untracked-files=no'), '');
});

test('issue #6: a real change still refuses and the refusal puts nothing back: line endings plus one changed word, a staged state.json, code', () => {
  const p = bookkeepingProject();
  const refused = (text) => assert.throws(() => integrateMain(p.slot, '3', { git: p.git }), (e) => e instanceof IntegrateRefused && e.message === text);
  p.writeSlot(STATE_JSON, STATE_REWRITTEN);
  p.writeSlot(UAT, '# UAT\r\n\r\nresult: fail\r\n');
  refused(`uncommitted changes: ${UAT}; commit or discard them first`);
  assert.equal(read(p.slot, UAT), '# UAT\r\n\r\nresult: fail\r\n', 'the real change is left as it is');
  assert.equal(read(p.slot, STATE_JSON), STATE_REWRITTEN, 'a refusal puts nothing back');
  p.inSlot('checkout', '--', UAT);
  p.inSlot('add', '--', STATE_JSON);
  refused(`uncommitted changes: ${STATE_JSON}; commit or discard them first`);
  p.inSlot('reset', '-q', '--', STATE_JSON);
  p.writeSlot('src/feature.js', 'export const feature = 2;\n');
  refused('uncommitted changes: src/feature.js; commit or discard them first');
  assert.equal(read(p.slot, STATE_JSON), STATE_REWRITTEN);
  assert.equal(merging(p.slot), false);
  // ready refuses the same way
  p.inSlot('checkout', '--', 'src/feature.js');
  const r = integrateMain(p.slot, '3', { git: p.git });
  p.writeSlot(UAT, '# UAT\r\n\r\nresult: fail\r\n');
  assert.throws(() => readyRecord(p.slot, '3', { base: r.base, git: p.git }), (e) => e instanceof IntegrateRefused && e.message === `uncommitted changes: ${UAT}; commit them first`);
});

test('turbo-run integrate N prints the base and the fix rounds; exit 4 on conflicts; --hold writes the hold in the control root', async () => {
  const p = laneProject();
  finishPhase(p);
  const lines = [];
  const run = (root, ...a) => runPhaseCommand('integrate', a, { root, out: (l) => lines.push(l), err: (l) => lines.push(`ERR ${l}`), deps: { slotGit: p.git } });
  assert.equal(await run(p.slot, '3'), 0);
  assert.match(lines[0], /^integrated main at [0-9a-f]{12} \(main had not moved; took STATE\.md, ROADMAP\.md and REQUIREMENTS\.md from it\)$/);
  assert.equal(lines[1], `base ${p.inMain('rev-parse', 'HEAD')}`);
  assert.equal(lines[2], 'full test rounds allowed: 2');
  assert.equal(await run(p.slot, '3', '--hold'), 0);
  assert.equal(lines.at(-1), 'phase 3: merge hold set; turbo starts no new phase until this one is merged');
  assert.deepEqual(Object.keys(readJson(holdFile(p.slot, '3'), null)).sort(), ['at', 'phase']);
  assert.ok(fs.existsSync(path.join(p.root, '.planning', 'turbo', 'run', 'p3-merge-hold.json')));
  p.writeMain('src/feature.js', 'export const feature = 0;\n');
  p.commitMain('main side');
  p.writeSlot('src/feature.js', 'export const feature = 9;\n');
  p.commitSlot('slot side');
  assert.equal(await run(p.slot, '3'), 4);
  assert.deepEqual(lines.slice(-2), ['conflicts: src/feature.js', 'resolve them within phase 3, git add each, then run turbo-run integrate 3 again (it commits the merge)']);
  assert.equal(await run(p.root, '3'), 0);
  assert.equal(lines.at(-1), 'integrate 3: not a slot (lanes.mode checkout or a hand run): nothing to integrate');
  assert.equal(await run(p.root, '3', '--hold'), 1);
  assert.match(lines.at(-1), /^ERR turbo-run integrate: --hold is for a lane in a slot/);
});
