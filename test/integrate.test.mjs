import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PHASE_DIR, finishPhase, laneProject } from './helpers/lane-merge.mjs';
import { IntegrateRefused, SHARED_PLANNING, droppedLine, holdFile, hunkEntries, integrateFile, integrateMain, missingHunks, readyRecord } from '../lib/integrate.mjs';
import { runPhaseCommand } from '../lib/cli-phase.mjs';
import { readJson } from '../lib/fsx.mjs';
import { phaseNotes } from '../lib/inbox.mjs';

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

// Issue #50 (another project's run, 0.11.12): main added a status line to backlog entries of ROADMAP.md, the lane
// rewrote the heading and the status line of others (two of them main never touched). The rule took main's copy and
// nothing said so; the lane's later steps counted on its edits. The rule stays: what it took is said.
const ENTRY = (n, name, extra = '') => `### ${n}: ${name}\nStatus: open\n${extra}`;
const ROADMAP_BASE = `# Roadmap\n\n## Backlog\n\n${ENTRY('999.1', 'Alpha')}\n${ENTRY('999.2', 'Beta')}\n${ENTRY('999.3', 'Gamma')}\n${ENTRY('999.4', 'Delta')}`;
const laneEntry = (n, name) => `### ${n}: ${name} (done in phase 3)\nStatus: done\n`;
const roadmapProject = () => {
  const p = laneProject({ files: { '.planning/ROADMAP.md': ROADMAP_BASE } });
  p.writeSlot('.planning/ROADMAP.md', ROADMAP_BASE.replace(ENTRY('999.1', 'Alpha'), laneEntry('999.1', 'Alpha')).replace(ENTRY('999.2', 'Beta'), laneEntry('999.2', 'Beta')).replace(ENTRY('999.3', 'Gamma'), laneEntry('999.3', 'Gamma')));
  finishPhase(p);
  p.writeMain('.planning/ROADMAP.md', ROADMAP_BASE.replace(ENTRY('999.1', 'Alpha'), ENTRY('999.1', 'Alpha', 'Owner: main\n')).replace(ENTRY('999.2', 'Beta'), ENTRY('999.2', 'Beta', 'Owner: main\n')).replace(ENTRY('999.4', 'Delta'), ENTRY('999.4', 'Delta', 'Owner: main\n')));
  p.writeMain('src/other.js', 'export const other = 2;\n');
  p.commitMain('feat: backlog owners');
  return p;
};
const supLog = (p) => fs.readFileSync(path.join(p.root, '.planning', 'turbo', 'logs', 'supervisor.log'), 'utf8');

test('issue #50 (a): main\'s ROADMAP.md is kept by the rule, and what the lane lost is said: the log, a note for its roles, the record, status', () => {
  const p = roadmapProject();
  const mainRoadmap = read(p.root, '.planning/ROADMAP.md');
  const r = integrateMain(p.slot, '3', { git: p.git, now: new Date('2026-12-08T09:00:00Z') });
  assert.equal(r.state, 'merged');
  assert.equal(read(p.slot, '.planning/ROADMAP.md'), mainRoadmap, 'the rule is kept: main\'s copy, the lane side dropped');
  // entries named as main's copy has them, the two main never touched among them; STATE.md by its hunk count
  assert.deepEqual(r.dropped, [
    { file: '.planning/STATE.md', hunks: 1 },
    { file: '.planning/ROADMAP.md', hunks: 3, entries: ['999.1: Alpha', '999.2: Beta', '999.3: Gamma'] },
  ]);
  const log = supLog(p);
  assert.match(log, /^2026-12-08T09:00:00\.000Z phase 3 integrate: took main's ROADMAP\.md at [0-9a-f]{12} \(turbo's rule for the shared planning files\); the lane's edits of it since [0-9a-f]{12} are dropped: 3 entries «999\.1: Alpha», «999\.2: Beta», «999\.3: Gamma»$/m);
  assert.match(log, /phase 3 integrate: took main's STATE\.md at [0-9a-f]{12} .* are dropped: 1 hunk$/m);
  const notes = phaseNotes(p.slot, '3');
  assert.equal(notes.length, 1);
  assert.equal(notes[0].by, 'turbo');
  assert.match(notes[0].text, /^turbo integrate took the main branch's copy of STATE\.md, ROADMAP\.md \(turbo's rule: .*\)\. This phase's edits of them since the merge base are gone from its branch: STATE\.md: 1 hunk; ROADMAP\.md: 3 entries «999\.1: Alpha», «999\.2: Beta», «999\.3: Gamma»\. Do not count on them in later steps: this phase's results live in its directory \.planning\/phases\/03-demo; .* Information only: no step runs again for it\.$/);
  assert.deepEqual(readJson(integrateFile(p.slot, '3'), null).dropped.map((d) => [d.file, d.hunks]), [['.planning/STATE.md', 1], ['.planning/ROADMAP.md', 3]]);
  assert.equal(droppedLine(p.root, '3'), "  integrate took main's copy of STATE.md (1 hunk), ROADMAP.md (3 entries «999.1: Alpha», «999.2: Beta», «999.3: Gamma»): the lane's own edits of them are dropped (turbo's rule); the phase's results stay in its directory");

  // the next round: the lane edits ROADMAP.md again, main moves: the record keeps both rounds, one more note
  p.writeSlot('.planning/ROADMAP.md', mainRoadmap.replace('### 999.4: Delta\n', '### 999.4: Delta (started in phase 3)\n'));
  p.commitSlot('docs: delta');
  p.writeMain('src/other.js', 'export const other = 3;\n');
  p.commitMain('feat: other 3');
  const again = integrateMain(p.slot, '3', { git: p.git });
  assert.deepEqual(again.dropped, [{ file: '.planning/ROADMAP.md', hunks: 1, entries: ['999.4: Delta'] }]);
  const rec = readJson(integrateFile(p.slot, '3'), null);
  assert.deepEqual(rec.dropped.find((d) => d.file === '.planning/ROADMAP.md').entries, ['999.1: Alpha', '999.2: Beta', '999.3: Gamma', '999.4: Delta']);
  assert.equal(phaseNotes(p.slot, '3').length, 2);
  // nothing of the lane's own in the three files: nothing said
  p.writeMain('src/other.js', 'export const other = 4;\n');
  p.commitMain('feat: other 4');
  assert.equal(integrateMain(p.slot, '3', { git: p.git }).dropped, undefined);
  assert.equal(phaseNotes(p.slot, '3').length, 2);
});

test('issue #50: the hunk check, the entry names; turbo-run integrate prints what was dropped after its usual lines', async () => {
  const h = (old, at, del, add) => ({ old, at, del, add });
  // added lines found together and in order, blank lines and trailing spaces aside; removed lines found again
  assert.deepEqual(missingHunks([h(1, 1, [], ['a', '', 'b  ']), h(1, 1, [], ['b', 'a']), h(3, 2, ['x'], []), h(4, 3, [''], [''])], 'a\n\nb\nx\n', 'a\nb\n'), [h(1, 1, [], ['b', 'a']), h(3, 2, ['x'], [])]);
  assert.deepEqual(missingHunks([h(1, 1, [], ['a'])], null, 'a\n'), [h(1, 1, [], ['a'])], 'no file in the result holds nothing');
  // a heading rewritten (the base's words), a new entry (the lane's), a body line (the heading above it in the base)
  const base = '# R\n\n### 1: One\nbody\n### 2: Two\nbody\n';
  assert.deepEqual(hunkEntries([h(3, 3, ['### 1: One'], ['### 1: One ✓']), h(6, 7, [], ['### 3: Three']), h(6, 6, ['body'], ['body 2'])], base, ''), ['1: One', '3: Three', '2: Two']);
  assert.deepEqual(hunkEntries([h(0, 1, [], ['top'])], base, ''), ['(above the first heading)']);

  const p = roadmapProject();
  const lines = [];
  assert.equal(await runPhaseCommand('integrate', ['3'], { root: p.slot, out: (l) => lines.push(l), err: (l) => lines.push(`ERR ${l}`), deps: { slotGit: p.git } }), 0);
  assert.match(lines[0], /^integrated main at [0-9a-f]{12} \(merged into the phase branch\)$/);
  assert.deepEqual(lines.slice(3), [
    "dropped: .planning/STATE.md: 1 hunk (this phase's edits since the merge base; main's copy is kept, by turbo's rule)",
    "dropped: .planning/ROADMAP.md: 3 entries «999.1: Alpha», «999.2: Beta», «999.3: Gamma» (this phase's edits since the merge base; main's copy is kept, by turbo's rule)",
  ]);
});

// Issue #50 (b): a conflict outside the three files goes to a resolver (the integrate role or the lane itself), and the
// next integrate committed whatever it staged. A resolution that leaves out a hunk the lane changed is no merge.
const codeConflict = () => {
  const p = laneProject();
  finishPhase(p, { code: { 'src/app.js': 'export const app = 3;\nexport const laneOnly = true;\n' } });
  p.writeMain('src/app.js', 'export const app = 2;\n');
  p.commitMain('feat: app 2');
  assert.equal(integrateMain(p.slot, '3', { git: p.git }).state, 'conflicts');
  return p;
};

test('issue #50 (b): a resolution that drops the lane\'s hunk is not committed; the same resolution is committed only on keepResolution', () => {
  const p = codeConflict();
  const base = p.inMain('rev-parse', 'HEAD');
  // the resolver took main's side
  p.writeSlot('src/app.js', 'export const app = 2;\n');
  p.inSlot('add', 'src/app.js');
  const r = integrateMain(p.slot, '3', { git: p.git });
  assert.deepEqual([r.state, r.base, r.lost.map((l) => [l.file, l.hunks, l.entries])], ['lost', base, [['src/app.js', 1, ['line 1: «export const app = 3;»']]]]);
  assert.equal(merging(p.slot), true, 'nothing committed: the merge stays in progress');
  const rec = readJson(integrateFile(p.slot, '3'), null);
  assert.deepEqual([rec.state, rec.conflicted, rec.lost[0].blob], ['lost', ['src/app.js'], p.inSlot('rev-parse', ':src/app.js')]);
  assert.throws(() => readyRecord(p.slot, '3', { base, git: p.git }), IntegrateRefused);
  // asked again without the acceptance: the same answer
  assert.equal(integrateMain(p.slot, '3', { git: p.git }).state, 'lost');
  // another resolution after the lost state: the acceptance is for the resolution it named only
  p.writeSlot('src/app.js', 'export const app = 2;\nexport const laneOnly = true;\n');
  p.inSlot('add', 'src/app.js');
  assert.equal(integrateMain(p.slot, '3', { git: p.git, keepResolution: true }).state, 'lost');
  // that resolution, accepted
  const kept = integrateMain(p.slot, '3', { git: p.git, keepResolution: true });
  assert.deepEqual([kept.state, merging(p.slot), read(p.slot, 'src/app.js')], ['merged', false, 'export const app = 2;\nexport const laneOnly = true;\n']);
  assert.equal(readJson(integrateFile(p.slot, '3'), null).state, 'integrated');
});

test('issue #50 (b): a resolution that keeps the lane\'s hunks is committed; turbo-run integrate says lost with exit 5, and --keep-resolution', async () => {
  const ok = codeConflict();
  ok.writeSlot('src/app.js', '// main had app = 2\nexport const app = 3;\nexport const laneOnly = true;\n');
  ok.inSlot('add', 'src/app.js');
  assert.equal(integrateMain(ok.slot, '3', { git: ok.git }).state, 'merged');

  const p = codeConflict();
  p.writeSlot('src/app.js', 'export const app = 2;\n');
  p.inSlot('add', 'src/app.js');
  const lines = [];
  const run = (...a) => runPhaseCommand('integrate', a, { root: p.slot, out: (l) => lines.push(l), err: (l) => lines.push(`ERR ${l}`), deps: { slotGit: p.git } });
  assert.equal(await run('3'), 5);
  assert.deepEqual(lines, [
    'lost: src/app.js: line 1: «export const app = 3;»',
    "the resolution drops these changes of phase 3: put each back on top of the main branch's change, git add the file and run turbo-run integrate 3 again",
    "when one cannot be kept that way, stop for the owner (turbo-run ask 3); on the owner's word to keep the resolution as it is: turbo-run integrate 3 --keep-resolution",
  ]);
  assert.equal(await run('3', '--keep-resolution'), 0);
  assert.match(lines[3], /^integrated main at [0-9a-f]{12} \(merged into the phase branch\)$/);
  assert.equal(merging(p.slot), false);
});
