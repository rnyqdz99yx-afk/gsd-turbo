import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PHASE_DIR, finishPhase, laneProject } from './helpers/lane-merge.mjs';
import { IntegrateRefused, SHARED_PLANNING, codeAhead, droppedLine, holdFile, hunkEntries, integrateFile, integrateMain, missingHunks, phaseRequirementIds, readyRecord, requirementsLost, roadmapLost } from '../lib/integrate.mjs';
import { runPhaseCommand } from '../lib/cli-phase.mjs';
import { readJson, writeJsonAtomic } from '../lib/fsx.mjs';
import { phaseNotes } from '../lib/inbox.mjs';
import { oldGit } from './helpers/old-git.mjs';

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

test('codeAhead: the main branch\'s tip while it has code the lane lacks; planning files, a change taken back and a main already taken in are none; outside a slot null', () => {
  const p = laneProject();
  finishPhase(p);
  const ahead = () => codeAhead(p.slot, '3', { git: p.git });
  assert.equal(ahead(), null, 'the lane\'s own code counts for nothing');
  p.writeMain('.planning/notes.md', 'a note\n');
  p.commitMain('docs: a note');
  assert.equal(ahead(), null, 'planning files alone');
  p.writeMain('src/other.js', 'export const other = 2;\n');
  const tip = p.commitMain('feat: phase 2');
  assert.equal(ahead(), tip);
  assert.equal(p.inSlot('status', '--porcelain', '--untracked-files=no'), '', 'a look changes nothing in the slot');
  integrateMain(p.slot, '3', { git: p.git });
  assert.equal(ahead(), null, 'taken in');
  p.writeMain('src/other.js', 'export const other = 3;\n');
  p.commitMain('feat: three');
  p.inMain('revert', '--no-edit', 'HEAD');
  assert.equal(ahead(), null, 'a change taken back');
  assert.equal(codeAhead(p.root, '3', { git: p.git }), null, 'no slot');
  assert.throws(() => codeAhead(p.slot, '4', { git: p.git }), IntegrateRefused);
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

// (an old git writes MERGE_HEAD before it finds the index held, and merges nothing: the next call took that for a merge with no
// conflict, committed it, and the phase's branch said it held the main branch while every change of it was missing)
test('an old git whose merge a held lock stopped: refused as with a new git, no merge is left, and the next call takes the main branch in', () => {
  const p = laneProject();
  finishPhase(p);
  p.writeMain('src/other.js', 'export const other = 2;\n');
  p.commitMain('feat: phase 2');
  const was = p.inSlot('rev-parse', 'HEAD');
  const lock = path.join(p.slot, '.git', 'index.lock');
  // held from the merge on: what integrate writes before it found the index free
  const git = oldGit((dir, args, o) => p.git(dir, args, o));
  const held = (dir, args, o) => {
    if (args[0] === 'merge' && args.includes('--no-ff')) fs.writeFileSync(lock, '');
    return git(dir, args, o);
  };
  assert.throws(() => integrateMain(p.slot, '3', { git: held }), (e) => e instanceof IntegrateRefused && /did not start: .*Unable to write index/.test(e.message));
  assert.deepEqual([merging(p.slot), p.inSlot('rev-parse', 'HEAD'), fs.existsSync(lock)], [false, was, true]);
  fs.unlinkSync(lock);
  const r = integrateMain(p.slot, '3', { git: p.git });
  assert.deepEqual([r.state, read(p.slot, 'src/other.js')], ['merged', 'export const other = 2;\n']);
});

// (the same merge met by the NEXT call: a slot turbo 0.13.6 left so before the update, or a process that ended between git's refusal and
// the clean-up. It was committed as a merge without a conflict, and merging that phase took the main branch's file away)
test('a merge an old git never made, left behind by the call before: it is made anew; somebody else\'s merge is refused as ever', () => {
  // planning: the call before had taken a shared planning file from the main branch already
  for (const planning of [false, true]) {
    const p = laneProject();
    finishPhase(p);
    p.writeMain('src/other.js', 'export const other = 2;\n');
    p.writeMain('.planning/STATE.md', '# State\n\nStatus: Phase 2 complete\n');
    const tip = p.commitMain('feat: phase 2');
    const lock = path.join(p.slot, '.git', 'index.lock');
    const old = oldGit((dir, args, o) => p.git(dir, args, o));
    let ended = false;
    const cut = (dir, args, o) => {
      if (ended) throw new Error('the process was ended');
      if (args[0] !== 'merge' || !args.includes('--no-ff')) return old(dir, args, o);
      fs.writeFileSync(lock, '');
      ended = true;
      return old(dir, args, o);
    };
    assert.throws(() => integrateMain(p.slot, '3', { git: cut }), /the process was ended/);
    fs.unlinkSync(lock);
    assert.deepEqual([merging(p.slot), readJson(integrateFile(p.slot, '3')).state], [true, 'merging']);
    if (planning) p.inSlot('checkout', tip, '--', '.planning/STATE.md');
    const r = integrateMain(p.slot, '3', { git: p.git });
    assert.deepEqual([r.state, r.base, merging(p.slot)], ['merged', tip, false]);
    assert.equal(p.inSlot('diff', '--name-only', tip, 'HEAD', '--', 'src/other.js'), '', 'the main branch\'s file is in the lane as the main branch has it');
    assert.equal(p.inSlot('rev-parse', 'HEAD^2'), tip);
    assert.ok(readyRecord(p.slot, '3', { base: tip }).head);
  }
  // the record says merging, and the merge that stands there is of another commit
  const p = laneProject();
  finishPhase(p);
  p.writeMain('src/other.js', 'export const other = 2;\n');
  p.commitMain('feat: phase 2');
  integrateMain(p.slot, '3', { git: p.git });
  const rec = readJson(integrateFile(p.slot, '3'));
  writeJsonAtomic(integrateFile(p.slot, '3'), { ...rec, state: 'merging' });
  const theirs = p.inSlot('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'theirs');
  fs.writeFileSync(path.join(p.slot, '.git', 'MERGE_HEAD'), `${theirs}\n`);
  assert.throws(() => integrateMain(p.slot, '3', { git: p.git }), (e) => e instanceof IntegrateRefused && /is in progress that turbo-run integrate did not start/.test(e.message));
  assert.equal(merging(p.slot), true);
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
// GSD's shape: the phase list, the phase sections (Requirements, plan list), a backlog, the progress table
const ROADMAP_BASE = [
  '# Roadmap', '', '## Phases', '', '- [ ] **Phase 3: Demo** - the demo', '- [ ] **Phase 4: Next** - the next one', '',
  '### Phase 3: Demo', '**Goal**: demo', '**Requirements**: REQ-1', '**Plans**: 1 plans', '', 'Plans:', '- [ ] 03-01-PLAN.md — the plan', '',
  '### Phase 4: Next', '**Goal**: next', '**Requirements**: REQ-2', '',
  '## Backlog', '', `${ENTRY('999.1', 'Alpha')}\n${ENTRY('999.2', 'Beta')}\n${ENTRY('999.3', 'Gamma')}\n${ENTRY('999.4', 'Delta')}`,
  '## Progress', '', '| Phase | Plans | Status | Completed |', '|-------|-------|--------|-----------|', '| 3. Demo | 0/1 | Not started | - |', '| 4. Next | 0/0 | Not started | - |', '',
].join('\n');
const REQUIREMENTS_BASE = '# Requirements\n\n- [ ] **REQ-1**: one\n- [ ] **REQ-2**: two\n\n## Traceability\n\n| Requirement | Phase | Status |\n|-------------|-------|--------|\n| REQ-1 | Phase 3 | Pending |\n| REQ-2 | Phase 4 | Pending |\n';
// what GSD's own steps write in a lane: the phase's line, its plan count and plan, its progress row; its requirement rows
const ownRoadmap = (text) => text.replace('- [ ] **Phase 3: Demo**', '- [x] **Phase 3: Demo**').replace('**Plans**: 1 plans', '**Plans**: 1/1 plans complete')
  .replace('- [ ] 03-01-PLAN.md', '- [x] 03-01-PLAN.md').replace('| 3. Demo | 0/1 | Not started | - |', '| 3. Demo | 1/1 | Complete | 2026-12-08 |');
const ownRequirements = (text) => text.replace('- [ ] **REQ-1**', '- [x] **REQ-1**').replace('| REQ-1 | Phase 3 | Pending |', '| REQ-1 | Phase 3 | Complete |');
const laneEntry = (n, name) => `### ${n}: ${name} (done in phase 3)\nStatus: done\n`;
// #50's shape on top: the headings and status lines of three backlog entries rewritten, another phase's requirement row
const othersRoadmap = (text) => text.replace(ENTRY('999.1', 'Alpha'), laneEntry('999.1', 'Alpha')).replace(ENTRY('999.2', 'Beta'), laneEntry('999.2', 'Beta')).replace(ENTRY('999.3', 'Gamma'), laneEntry('999.3', 'Gamma'));
const roadmapProject = ({ others = true } = {}) => {
  const p = laneProject({ files: { '.planning/ROADMAP.md': ROADMAP_BASE, '.planning/REQUIREMENTS.md': REQUIREMENTS_BASE } });
  p.writeSlot('.planning/ROADMAP.md', others ? othersRoadmap(ownRoadmap(ROADMAP_BASE)) : ownRoadmap(ROADMAP_BASE));
  p.writeSlot('.planning/REQUIREMENTS.md', others ? ownRequirements(REQUIREMENTS_BASE).replace('| REQ-2 | Phase 4 | Pending |', '| REQ-2 | Phase 4 | Dropped |') : ownRequirements(REQUIREMENTS_BASE));
  finishPhase(p); // GSD's STATE.md edit too
  p.writeMain('.planning/ROADMAP.md', ROADMAP_BASE.replace(ENTRY('999.1', 'Alpha'), ENTRY('999.1', 'Alpha', 'Owner: main\n')).replace(ENTRY('999.2', 'Beta'), ENTRY('999.2', 'Beta', 'Owner: main\n')).replace(ENTRY('999.4', 'Delta'), ENTRY('999.4', 'Delta', 'Owner: main\n')));
  p.writeMain('src/other.js', 'export const other = 2;\n');
  p.commitMain('feat: backlog owners');
  return p;
};
const supLog = (p) => {
  try {
    return fs.readFileSync(path.join(p.root, '.planning', 'turbo', 'logs', 'supervisor.log'), 'utf8');
  } catch {
    return '';
  }
};

test('issue #50 (a): a normal lane (GSD\'s STATE.md, its own ROADMAP entry and requirement rows ticked) reports nothing', () => {
  const p = roadmapProject({ others: false });
  const r = integrateMain(p.slot, '3', { git: p.git });
  assert.equal(r.state, 'merged');
  assert.equal(read(p.slot, '.planning/ROADMAP.md'), read(p.root, '.planning/ROADMAP.md'), 'the rule is kept');
  assert.equal(read(p.slot, '.planning/STATE.md'), read(p.root, '.planning/STATE.md'));
  assert.equal(r.dropped, undefined);
  assert.doesNotMatch(supLog(p), /integrate: took/);
  assert.deepEqual(phaseNotes(p.slot, '3'), []);
  assert.equal(readJson(integrateFile(p.slot, '3'), null).dropped, undefined);
  assert.equal(droppedLine(p.root, '3'), null);
});

test('issue #50 (a): main\'s ROADMAP.md is kept by the rule, and what the lane lost beyond its own entry is said: the log, a note for its roles, the record, status', () => {
  const p = roadmapProject();
  const mainRoadmap = read(p.root, '.planning/ROADMAP.md');
  const r = integrateMain(p.slot, '3', { git: p.git, now: new Date('2026-12-08T09:00:00Z') });
  assert.equal(r.state, 'merged');
  assert.equal(read(p.slot, '.planning/ROADMAP.md'), mainRoadmap, 'the rule is kept: main\'s copy, the lane side dropped');
  // exactly the other entries, named as main's copy has them (two main never touched among them); the other phase's
  // requirement row; never STATE.md, the phase's own entry or its own requirement rows
  assert.deepEqual(r.dropped, [
    { file: '.planning/ROADMAP.md', hunks: 3, entries: ['999.1: Alpha', '999.2: Beta', '999.3: Gamma'] },
    { file: '.planning/REQUIREMENTS.md', hunks: 1 },
  ]);
  const log = supLog(p);
  assert.match(log, /^2026-12-08T09:00:00\.000Z phase 3 integrate: took main's ROADMAP\.md at [0-9a-f]{12} \(turbo's rule for the shared planning files\); the lane's edits of it since [0-9a-f]{12} are dropped: 3 entries «999\.1: Alpha», «999\.2: Beta», «999\.3: Gamma»$/m);
  assert.match(log, /phase 3 integrate: took main's REQUIREMENTS\.md at [0-9a-f]{12} .* are dropped: 1 hunk$/m);
  assert.doesNotMatch(log, /STATE\.md/);
  const notes = phaseNotes(p.slot, '3');
  assert.equal(notes.length, 1);
  assert.deepEqual([notes[0].by, notes[0].about], ['turbo', 'integrate']);
  assert.match(notes[0].text, /^turbo integrate took the main branch's copy of ROADMAP\.md, REQUIREMENTS\.md \(turbo's rule: .*\)\. This phase's edits of them since the merge base are gone from its branch: ROADMAP\.md: 3 entries «999\.1: Alpha», «999\.2: Beta», «999\.3: Gamma»; REQUIREMENTS\.md: 1 hunk\. Do not count on them in later steps: this phase's results live in its directory \.planning\/phases\/03-demo; .* Information only: no step runs again for it\.$/);
  assert.deepEqual(readJson(integrateFile(p.slot, '3'), null).dropped.map((d) => [d.file, d.hunks]), [['.planning/ROADMAP.md', 3], ['.planning/REQUIREMENTS.md', 1]]);
  assert.equal(droppedLine(p.root, '3'), "  integrate took main's copy of ROADMAP.md (3 entries «999.1: Alpha», «999.2: Beta», «999.3: Gamma»), REQUIREMENTS.md (1 hunk): the lane's own edits of them are dropped (turbo's rule); the phase's results stay in its directory");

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
  // added lines found in order, blank lines aside; removed lines found again
  assert.deepEqual(missingHunks([h(1, 1, [], ['a', '', 'b  ']), h(1, 1, [], ['b', 'a']), h(3, 2, ['x'], []), h(4, 3, [''], [''])], 'a\n\nb\nx\n', 'a\nb\n'), [h(1, 1, [], ['b', 'a']), h(3, 2, ['x'], [])]);
  assert.deepEqual(missingHunks([h(1, 1, [], ['a'])], null, 'a\n'), [h(1, 1, [], ['a'])], 'no file in the result holds nothing');
  // line by line (the 0.11.14 read's B1): the added lines need not stand together, each is compared trimmed at both
  // ends and without a trailing comma; their order still counts
  const res = 'import a;\nimport b;\nimport c;\nif (x) {\n    three();\n}\n  "b": "2",\n  "c": "3"\n';
  assert.deepEqual(missingHunks([h(1, 1, [], ['import a;', 'import c;'])], res, ''), [], 'scattered');
  assert.deepEqual(missingHunks([h(1, 1, [], ['  three();  '])], res, ''), [], 'reindented');
  assert.deepEqual(missingHunks([h(1, 1, ['  "a": "1"'], ['  "b": "2"', '  "c": "3",'])], res, ''), [], 'a trailing comma gained or lost');
  assert.deepEqual(missingHunks([h(1, 1, [], ['import c;', 'import a;'])], res, ''), [h(1, 1, [], ['import c;', 'import a;'])], 'out of order');
  // together (a's report): the added lines only together, as before
  assert.deepEqual(missingHunks([h(1, 1, [], ['import a;', 'import c;']), h(1, 1, [], ['import a;', 'import b;  '])], res, '', { together: true }), [h(1, 1, [], ['import a;', 'import c;'])], 'together');
  // v0.13.1 (live run 2026-12-23): one line both sides changed, joined in the result by its resolution
  const lost = (b, l, m, r) => missingHunks([h(1, 1, [b], [l])], `${r}\n`, `${l}\n`, { main: `${m}\n`, base: `${b}\n` }).length === 1;
  const B = "const { a, b } = require('./x');";
  assert.equal(lost(B, "const { a, b, c } = require('./x');", "const { a, d, b } = require('./x');", "const { a, d, b, c } = require('./x');"), false, 'both names');
  assert.equal(lost(B, "const { a, b, c } = require('./x');", "const { a, d, b } = require('./x');", "const { a, d, b } = require('./x');"), true, "main's alone");
  assert.equal(lost(B, "const { a, b, c } = require('./x');", "const { a, d, b } = require('./x');", "const { a, d, b, c, e } = require('./x');"), true, 'a name of neither side');
  assert.equal(lost('assert.equal(n, 40);', 'assert.equal(n, 42);', 'assert.equal(n, 41);', 'assert.equal(n, 43);'), false, 'a count each side raised');
  assert.equal(lost('assert.equal(n, 40);', 'assert.equal(n, 42);', 'assert.equal(n, 41);', 'assert.equal(n, 41);'), true, "main's count");
  assert.equal(lost('assert.equal(n, 40);', 'assert.equal(n, 42);', 'assert.equal(n, 41);', 'assert.equal(n, 44);'), true, 'another count');
  assert.equal(lost('f(1, 2);', 'f(1, 3);', 'f(5, 2);', 'f(5, 3);'), false, 'each its own number');
  assert.equal(lost('f(1, 2);', 'f(1, 3);', 'f(5, 2);', 'f(3, 5);'), true, 'the numbers at other places');
  // numbers alone, in a file of many such lines: some other line's sum is no proof
  assert.equal(lost('40', '42', '41', '43'), true, 'a bare number');
  assert.equal(lost('"line": 40', '"line": 42', '"line": 41\n"line": 7', '"line": 43\n"line": 7'), true, 'one of several of its kind');
  assert.equal(missingHunks([h(1, 1, [B], ["const { a, b, c } = require('./x');"])], "const { a, d, b, c } = require('./x');\n", '').length, 1, "without main's copy as before");
  // a heading rewritten (the base's words), a new entry (the lane's), a body line (the heading above it in the base)
  const base = '# R\n\n### 1: One\nbody\n### 2: Two\nbody\n';
  assert.deepEqual(hunkEntries([h(3, 3, ['### 1: One'], ['### 1: One ✓']), h(6, 7, [], ['### 3: Three']), h(6, 6, ['body'], ['body 2'])], base, ''), ['1: One', '3: Three', '2: Two']);
  assert.deepEqual(hunkEntries([h(0, 1, [], ['top'])], base, ''), ['(above the first heading)']);

  const p = roadmapProject();
  const lines = [];
  assert.equal(await runPhaseCommand('integrate', ['3'], { root: p.slot, out: (l) => lines.push(l), err: (l) => lines.push(`ERR ${l}`), deps: { slotGit: p.git } }), 0);
  assert.match(lines[0], /^integrated main at [0-9a-f]{12} \(merged into the phase branch\)$/);
  assert.deepEqual(lines.slice(3), [
    "dropped: .planning/ROADMAP.md: 3 entries «999.1: Alpha», «999.2: Beta», «999.3: Gamma» (this phase's edits since the merge base; main's copy is kept, by turbo's rule)",
    "dropped: .planning/REQUIREMENTS.md: 1 hunk (this phase's edits since the merge base; main's copy is kept, by turbo's rule)",
  ]);
});

// the independent read of 0.13.1: every line of a regenerated file was held against every pair of the base's and main's lines
// (400 rows took 46 s, in the process of the build itself)
test('v0.13.1: the check of joined lines stays quick on a regenerated file, and still finds what is joined and what is lost', () => {
  const rows = 400;
  const of = (fn) => Array.from({ length: rows }, (_, i) => fn(i));
  const check = (b, l, m, r) => {
    const hunk = { old: 1, at: 1, del: of(b), add: of(l) };
    const text = (fn) => `${of(fn).join('\n')}\n`;
    const from = Date.now();
    const lost = missingHunks([hunk], text(r), text(l), { main: text(m), base: text(b) }).length;
    return { lost, ms: Date.now() - from };
  };
  // each side gave every row a word of its own; the result has both, or drops the lane's from the last row
  const both = (i) => `row_${i}: { id: ${i}, lane, main }`;
  const base = (i) => `row_${i}: { id: ${i} }`;
  const lane = (i) => `row_${i}: { id: ${i}, lane }`;
  const main = (i) => `row_${i}: { id: ${i}, main }`;
  const held = check(base, lane, main, both);
  const dropped = check(base, lane, main, (i) => (i === rows - 1 ? `row_${i}: { id: ${i}, main, other }` : both(i)));
  // a table of numbers each side regenerated: nothing tells which row is which
  const table = check((i) => `{ "at": ${i}, "n": ${i * 7} },`, (i) => `{ "at": ${i}, "n": ${i * 7 + 1} },`, (i) => `{ "at": ${i}, "n": ${i * 7 + 2} },`, (i) => `{ "at": ${i}, "n": ${i * 7 + 5} },`);
  // the words of every row are the same, the lane added one
  const same = check((i) => `{ "at": ${i}, "n": ${i * 7} },`, (i) => `{ "at": ${i}, "n": ${i * 7}, "ok": true },`, (i) => `{ "at": ${i}, "n": ${i * 7 + 2} },`, (i) => `{ "at": ${i}, "n": ${i * 7 + 2}, "ok": true },`);
  // (same: the lane added a word where main changed a number: lost by design, below)
  assert.deepEqual([held.lost, dropped.lost, table.lost, same.lost], [0, 1, 1, 1]);
  for (const x of [held, dropped, table, same]) assert.ok(x.ms < 5000, `${x.ms} ms`);
});

// (the same read) the words of both sides in another order are another line
test('v0.13.1: a line with the words of both sides in another order holds neither', () => {
  const lost = (b, l, m, r) => missingHunks([{ old: 1, at: 1, del: [b], add: [l] }], `${r}\n`, `${l}\n`, { main: `${m}\n`, base: `${b}\n` }).length === 1;
  assert.equal(lost('if (ready) go();', 'if (!ready) go();', 'if (ready && ok) go();', 'if (ready && !ok) go();'), true, 'the lane negated the other word');
  assert.equal(lost('if (ready) go();', 'if (!ready) go();', 'if (ready && ok) go();', 'if (!ready && ok) go();'), false, 'joined');
  assert.equal(lost('f([a], [b]);', 'f([a, c], [b]);', 'f([a], [b, d]);', 'f([a], [b, d, c]);'), true, "the lane's word in the other list");
  assert.equal(lost('f([a], [b]);', 'f([a, c], [b]);', 'f([a], [b, d]);', 'f([a, c], [b, d]);'), false, 'each in its own list');
  assert.equal(lost('// keeps the notes in a backup', '// keeps the notes and the log in a backup', '// in a backup: keeps the notes here', '// in a backup: keeps the log and the notes here'), false, 'a comment main reworded');
  // the ruling on #50 (A and EXP4 by design, below): a word replaced or taken away, a word beside another's number
  assert.equal(lost('run(a, b, 1);', 'run(b, 1);', 'run(a, b, c, 1);', 'run(b, c, 1);'), true, 'the lane took a word away');
  assert.equal(lost('v = foo(a);', 'v = bar(a);', 'v = foo(a, b);', 'v = bar(a, b);'), true, 'the lane replaced a word');
  assert.equal(lost('app = 1;', 'app = 1; // note', 'app = 2;', 'app = 2; // note'), true, 'a note beside a value main changed');
});

// v0.13.2: what the read of the 0.13.1 round found in the joined lines (RR-6, RR-7, RR-9)
test('one joined line of the result holds one line of the lane, not every equal one', () => {
  const text = (...lines) => `${lines.join('\n')}\n`;
  const base = ['jobs a', 'needs: [lint]', 'jobs b', 'needs: [lint]'];
  const lane = ['jobs a', 'needs: [lint, unit]', 'jobs b', 'needs: [lint, unit]'];
  const main = ['jobs a', 'needs: [lint, e2e]', 'jobs b', 'needs: [lint, e2e]'];
  const hunks = [2, 4].map((n) => ({ old: n, at: n, del: [base[n - 1]], add: [lane[n - 1]] }));
  const lost = (...result) => missingHunks(hunks, text(...result), text(...lane), { main: text(...main), base: text(...base) }).map((h) => h.at);
  const both = 'needs: [lint, unit, e2e]';
  assert.deepEqual(lost('jobs a', both, 'jobs b', 'needs: [lint, e2e]'), [4], "main's line for the second: until v0.13.2 nobody was asked");
  assert.deepEqual(lost('jobs a', both, 'jobs b', both), []);
  assert.equal(lost('jobs a', 'needs: [lint, e2e]', 'jobs b', 'needs: [lint, e2e]').length, 2);
});

test('the check of a joined line is quick on a file kept on one line, and a sign stays with its word', () => {
  const lost = (b, l, m, r) => missingHunks([{ old: 1, at: 1, del: [b], add: [l] }], `${r}\n`, `${l}\n`, { main: `${m}\n`, base: `${b}\n` }).length === 1;
  const words = Array.from({ length: 20000 }, (_, i) => `k${i}`).join(',');
  const from = Date.now();
  assert.equal(lost(`{${words}}`, `{${words},lane}`, `{${words},main}`, `{${words},main,lane}`), false);
  assert.ok(Date.now() - from < 5000, `${Date.now() - from} ms (21 s until v0.13.2)`);
  assert.equal(lost('f(a);', 'f(a, b);', 'f(a, !c);', 'f(a, !b, c);'), true, "main's «not» went to the lane's word");
  assert.equal(lost('f(a);', 'f(a, b);', 'f(a, !c);', 'f(a, b, !c);'), false);
  assert.equal(lost('at(x);', 'at(x, y - 1);', 'at(x, z);', 'at(x, y - 1, z);'), false);
});

test('issue #50 (a): the phase\'s own lines of ROADMAP.md and REQUIREMENTS.md, as the merge marks them; an unreadable Requirements field counts every hunk', () => {
  const h = (old, at, del, add) => ({ old, at, del, add });
  const lane = ownRoadmap(ROADMAP_BASE);
  const at = (text, line) => text.split('\n').indexOf(line) + 1;
  // the phase-list line, a line of its section, its progress row: its own; another phase's row and a backlog line are not
  const own = [
    h(at(ROADMAP_BASE, '- [ ] **Phase 3: Demo** - the demo'), at(lane, '- [x] **Phase 3: Demo** - the demo'), ['- [ ] **Phase 3: Demo** - the demo'], ['- [x] **Phase 3: Demo** - the demo']),
    h(at(ROADMAP_BASE, '**Plans**: 1 plans'), at(lane, '**Plans**: 1/1 plans complete'), ['**Plans**: 1 plans'], ['**Plans**: 1/1 plans complete']),
    h(at(ROADMAP_BASE, '| 3. Demo | 0/1 | Not started | - |'), at(lane, '| 3. Demo | 1/1 | Complete | 2026-12-08 |'), ['| 3. Demo | 0/1 | Not started | - |'], ['| 3. Demo | 1/1 | Complete | 2026-12-08 |']),
  ];
  assert.equal(roadmapLost(own, ROADMAP_BASE, lane, '3'), null);
  const row4 = at(ROADMAP_BASE, '| 4. Next | 0/0 | Not started | - |');
  assert.deepEqual(roadmapLost([...own, h(row4, row4, ['| 4. Next | 0/0 | Not started | - |'], ['| 4. Next | 0/0 | Dropped | - |'])], ROADMAP_BASE, lane, '3'), { hunks: 1, entries: ['Progress'] });
  // phase 30 and phase 3.1 are not phase 3
  assert.deepEqual(roadmapLost([h(5, 5, ['- [ ] **Phase 30: X**'], ['- [x] **Phase 30: X**']), h(5, 5, ['| 3.1. Y | 0/1 |'], ['| 3.1. Y | 1/1 |'])], ROADMAP_BASE, lane, '3').hunks, 2);
  // the phase's requirement ids, from its own section only; a line naming none of them counts
  assert.deepEqual(phaseRequirementIds(ROADMAP_BASE, '3'), ['REQ-1']);
  assert.deepEqual(phaseRequirementIds('### Phase 3: X\n**Requirements:** AUTH-01, AB-LOGIN-02\n  and SEC-3\n**Plans**: 1\n', '3'), ['AUTH-01', 'AB-LOGIN-02', 'SEC-3']);
  assert.equal(phaseRequirementIds('### Phase 3: X\n**Goal**: g\n', '3'), null);
  assert.equal(phaseRequirementIds('# Roadmap\n', '3'), null);
  const reqHunks = [h(3, 3, ['- [ ] **REQ-1**: one'], ['- [x] **REQ-1**: one']), h(10, 10, ['| REQ-1 | Phase 3 | Pending |', '| REQ-10 | Phase 4 | Pending |'], ['| REQ-1 | Phase 3 | Complete |', '| REQ-10 | Phase 4 | Done |'])];
  assert.equal(requirementsLost(reqHunks, ['REQ-1']), 1, 'REQ-10 is not REQ-1');
  assert.equal(requirementsLost(reqHunks.slice(0, 1), ['req-1']), 0);
  assert.equal(requirementsLost(reqHunks, null), 2, 'no field read: every hunk');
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

// Issue #50 (b), the hole the first build left: a resolver that ran git commit itself leaves no MERGE_HEAD, and the next
// integrate took a fresh round with nothing to check. That merge (HEAD^2 the recorded base) is checked the same,
// against its first parent; the changes put back on top of it are staged, and integrate commits them.
test('issue #50 (b): a merge its resolver committed itself is checked the same: lost (exit 5), then what is put back is committed by integrate', async () => {
  const p = codeConflict();
  const base = p.inMain('rev-parse', 'HEAD');
  const laneTip = p.inSlot('rev-parse', 'HEAD');
  const mergeBase = p.inSlot('merge-base', 'HEAD', base);
  p.writeSlot('src/app.js', 'export const app = 2;\n');
  p.inSlot('add', 'src/app.js');
  // its commit also holds the lane's own STATE.md, not main's that integrate staged
  p.inSlot('checkout', 'HEAD', '--', '.planning/STATE.md');
  p.inSlot('commit', '-q', '--no-edit');
  const merge = p.inSlot('rev-parse', 'HEAD');
  assert.deepEqual([merging(p.slot), p.inSlot('rev-parse', 'HEAD^2'), p.inSlot('rev-parse', 'HEAD^1')], [false, base, laneTip]);
  const lines = [];
  assert.equal(await runPhaseCommand('integrate', ['3'], { root: p.slot, out: (l) => lines.push(l), err: (l) => lines.push(`ERR ${l}`), deps: { slotGit: p.git } }), 5);
  assert.equal(lines[0], 'lost: src/app.js: line 1: «export const app = 3;»');
  const rec = readJson(integrateFile(p.slot, '3'), null);
  assert.deepEqual([rec.state, rec.base, rec.committed, rec.laneTip], ['lost', base, merge, laneTip]);
  assert.throws(() => readyRecord(p.slot, '3', { base, git: p.git }), IntegrateRefused);
  // asked again: the same lost state (main's STATE.md it staged is its own, never «uncommitted changes»), and the range
  // that shows the lane's changes for the resolver's prompt
  const again = integrateMain(p.slot, '3', { git: p.git });
  assert.deepEqual([again.state, again.mergeBase, again.laneTip], ['lost', mergeBase, laneTip]);
  // the lane's change put back on top of main's, staged: integrate commits it with main's STATE.md and the round ends
  p.writeSlot('src/app.js', '// main had app = 2\nexport const app = 3;\nexport const laneOnly = true;\n');
  p.inSlot('add', 'src/app.js');
  const r = integrateMain(p.slot, '3', { git: p.git });
  assert.deepEqual([r.state, r.base, p.inSlot('rev-parse', 'HEAD^'), p.inSlot('log', '-1', '--format=%s')], ['merged', base, merge, 'chore(phase-3): finish the merge of main its resolver committed (turbo integrate)']);
  assert.equal(read(p.slot, '.planning/STATE.md'), read(p.root, '.planning/STATE.md'), 'main\'s copy, by the rule');
  assert.equal(p.inSlot('status', '--porcelain', '--untracked-files=no'), '');
  assert.equal(readyRecord(p.slot, '3', { base, git: p.git }).base, base);

  // the same resolution kept on the owner's word: no commit of turbo's; a committed merge that kept the hunks: at once
  const k = codeConflict();
  k.writeSlot('src/app.js', 'export const app = 2;\n');
  k.inSlot('add', 'src/app.js');
  k.inSlot('commit', '-q', '--no-edit');
  const kMerge = k.inSlot('rev-parse', 'HEAD');
  assert.equal(integrateMain(k.slot, '3', { git: k.git }).state, 'lost');
  assert.deepEqual([integrateMain(k.slot, '3', { git: k.git, keepResolution: true }).state, k.inSlot('rev-parse', 'HEAD')], ['merged', kMerge]);
  const ok = codeConflict();
  ok.writeSlot('src/app.js', '// main had app = 2\nexport const app = 3;\nexport const laneOnly = true;\n');
  ok.inSlot('add', 'src/app.js');
  ok.inSlot('commit', '-q', '--no-edit');
  const okMerge = ok.inSlot('rev-parse', 'HEAD');
  assert.deepEqual([integrateMain(ok.slot, '3', { git: ok.git }).state, ok.inSlot('rev-parse', 'HEAD')], ['merged', okMerge]);
  assert.equal(readJson(integrateFile(ok.slot, '3'), null).state, 'integrated');
});

// The 0.11.14 read's m2 (EXP6): after lost on a merge its resolver committed, the lane commits its put-back itself. HEAD
// is no longer that merge; the lost record's committed still names the round, so the put-back is checked the same.
test('issue #50 (b): after lost on a merge its resolver committed, a put-back the lane commits itself is checked against that round', () => {
  const p = codeConflict();
  const base = p.inMain('rev-parse', 'HEAD');
  const laneTip = p.inSlot('rev-parse', 'HEAD');
  p.writeSlot('src/app.js', 'export const app = 2;\n');
  p.inSlot('add', 'src/app.js');
  p.inSlot('commit', '-q', '--no-edit');
  const merge = p.inSlot('rev-parse', 'HEAD');
  assert.equal(integrateMain(p.slot, '3', { git: p.git }).state, 'lost');
  // a put-back that still drops the lane's app = 3, committed by the lane: one parent, on top of the merge
  p.writeSlot('src/app.js', 'export const app = 2;\nexport const laneOnly = true;\n');
  p.commitSlot('fix: put the lane\'s line back');
  const r = integrateMain(p.slot, '3', { git: p.git });
  assert.deepEqual([r.state, r.lost?.map((l) => l.entries), r.laneTip], ['lost', [['line 1: «export const app = 3;»']], laneTip]);
  const rec = readJson(integrateFile(p.slot, '3'), null);
  assert.deepEqual([rec.state, rec.base, rec.committed, rec.laneTip], ['lost', base, merge, laneTip]);
  assert.throws(() => readyRecord(p.slot, '3', { base, git: p.git }), IntegrateRefused);
  // the put-back done right, committed by the lane: kept, nothing for turbo to commit, the round ends
  p.writeSlot('src/app.js', '// main had app = 2\nexport const app = 3;\nexport const laneOnly = true;\n');
  const fixed = p.commitSlot('fix: the lane\'s change on top of main\'s');
  assert.deepEqual([integrateMain(p.slot, '3', { git: p.git }).state, p.inSlot('rev-parse', 'HEAD')], ['merged', fixed]);
  assert.equal(readyRecord(p.slot, '3', { base, git: p.git }).base, base);
});

// The 0.11.14 read's m1 (EXP1): the resolver committed the merge with main's side, then one more commit, then integrate.
// HEAD was no merge, so a fresh round found main merged already and recorded integrated, the lane's line gone.
test('issue #50 (b): a merge its resolver committed with one more commit on top is still that round\'s merge, and checked', () => {
  const p = codeConflict();
  const base = p.inMain('rev-parse', 'HEAD');
  const laneTip = p.inSlot('rev-parse', 'HEAD');
  p.writeSlot('src/app.js', 'export const app = 2;\n');
  p.inSlot('add', 'src/app.js');
  p.inSlot('commit', '-q', '--no-edit');
  const merge = p.inSlot('rev-parse', 'HEAD');
  p.writeSlot('src/extra.js', 'export const extra = 1;\n');
  p.commitSlot('feat: extra');
  const r = integrateMain(p.slot, '3', { git: p.git });
  assert.deepEqual([r.state, r.lost?.map((l) => l.entries), r.laneTip], ['lost', [['line 1: «export const app = 3;»']], laneTip]);
  const rec = readJson(integrateFile(p.slot, '3'), null);
  assert.deepEqual([rec.state, rec.base, rec.committed, rec.laneTip], ['lost', base, merge, laneTip]);
});

// The review of f05243c, X1: a git failure while integrate looks for the resolver's merge (a timeout, a locked file) was
// taken for a base gone from the clone: a fresh round, «already up to date», integrated with the lane's line lost. Only
// a merge or a base the clone no longer has is passed over; any other failure stops integrate.
test('issue #50 (b), X1: a git failure while looking for the resolver\'s merge stops integrate instead of integrating the loss', () => {
  const p = codeConflict();
  p.writeSlot('src/app.js', 'export const app = 2;\n');
  p.inSlot('add', 'src/app.js');
  p.inSlot('commit', '-q', '--no-edit');
  const failing = (pred) => (dir, args, opts) => {
    if (pred(args)) throw new Error(`git ${args[0]} in ${dir} failed: timed out after 120 s`);
    return p.git(dir, args, opts);
  };
  assert.throws(() => integrateMain(p.slot, '3', { git: failing((a) => a[0] === 'rev-list' && a.includes('--first-parent')) }), /^Error: git rev-list in .* timed out after 120 s$/);
  assert.equal(readJson(integrateFile(p.slot, '3'), null).state, 'conflicts', 'nothing recorded as integrated');
  assert.equal(integrateMain(p.slot, '3', { git: p.git }).state, 'lost', 'git working again: the same round');
  // the lost state recorded the merge: a failing ancestry check stops integrate the same way
  assert.throws(() => integrateMain(p.slot, '3', { git: failing((a) => a[0] === 'merge-base' && a[1] === '--is-ancestor') }), /^Error: git merge-base in .* timed out after 120 s$/);
  assert.equal(readJson(integrateFile(p.slot, '3'), null).state, 'lost');
});

// The re-review of e38b626, m3 (G2): git rev-parse -q --verify answers «no such commit» (exit 1) for an object it
// cannot read either (a locked pack), so 1e315d3's gone() could take the failure of the search for the base gone. The
// search runs again without the base: a merge of the base on HEAD's first parents means it is there, and integrate
// stops; a fresh round only when no such merge exists.
test('issue #50 (b), G2: a search that fails on a base git calls missing, while HEAD holds a merge of it, stops integrate', () => {
  const p = codeConflict();
  const base = p.inMain('rev-parse', 'HEAD');
  p.writeSlot('src/app.js', 'export const app = 2;\n');
  p.inSlot('add', 'src/app.js');
  p.inSlot('commit', '-q', '--no-edit');
  const head = p.inSlot('rev-parse', 'HEAD');
  const unreadable = (dir, args, opts) => {
    if (args[0] === 'rev-list' && args.includes(`^${base}`)) throw new Error(`git rev-list in ${dir} failed: fatal: bad object ${base}`);
    if (args[0] === 'rev-parse' && args[1] === '-q' && args[2] === '--verify' && String(args[3]).endsWith('^{commit}')) return null;
    return p.git(dir, args, opts);
  };
  assert.throws(() => integrateMain(p.slot, '3', { git: unreadable }), /^Error: git rev-list in .* failed: fatal: bad object [0-9a-f]{40}$/);
  assert.deepEqual([readJson(integrateFile(p.slot, '3'), null).state, p.inSlot('rev-parse', 'HEAD'), read(p.slot, 'src/app.js')], ['conflicts', head, 'export const app = 2;\n'], 'nothing changed');
  // a record whose base this clone really lacks, and no merge of it on HEAD's line: a fresh round, as before
  const q = laneProject();
  finishPhase(q);
  const file = integrateFile(q.slot, '3');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ phase: '3', main: 'main', branch: 'turbo/p3', base: '0123456789abcdef0123456789abcdef01234567', state: 'conflicts', conflicts: ['src/app.js'], conflicted: ['src/app.js'], at: '2026-12-01T00:00:00.000Z' }));
  assert.deepEqual([integrateMain(q.slot, '3', { git: q.git }).state, readJson(file, null).state], ['shared', 'integrated']);
});

// The review of f05243c, X3: integrate failed after git merge but before it recorded the conflicts (here main's
// STATE.md could not be written: a file another program holds), so the record stayed at merging with no conflicted
// list. The lane resolved with main's side, and the next integrate had no file to check: merged, the loss committed.
test('issue #50 (b), X3: a failure after git merge leaves the conflicted files recorded, so the resolution is still checked', () => {
  const p = laneProject();
  finishPhase(p, { code: { 'src/app.js': 'export const app = 3;\nexport const laneOnly = true;\n' } });
  p.writeMain('src/app.js', 'export const app = 2;\n');
  p.commitMain('feat: app 2');
  const busy = (dir, args, opts) => {
    if (args[0] === 'checkout' && args.includes('.planning/STATE.md')) throw new Error(`git checkout in ${dir} failed: error: unable to unlink '.planning/STATE.md': Device or resource busy`);
    return p.git(dir, args, opts);
  };
  assert.throws(() => integrateMain(p.slot, '3', { git: busy }), /Device or resource busy/);
  assert.equal(merging(p.slot), true, 'the merge is in progress');
  assert.deepEqual(readJson(integrateFile(p.slot, '3'), null).conflicted, ['src/app.js']);
  p.writeSlot('src/app.js', 'export const app = 2;\n');
  p.inSlot('add', 'src/app.js');
  const r = integrateMain(p.slot, '3', { git: p.git });
  assert.deepEqual([r.state, r.lost?.map((l) => l.file)], ['lost', ['src/app.js']]);
});

// The review of f05243c, m3: the first-parent search masked the prev.committed fallback. The one shape only the
// fallback holds: after lost on the resolver's merge, the lane started again from its own tip and merged that merge in
// (HEAD holds it as a second parent only, off its first-parent line), then committed a put-back that still drops.
test('issue #50 (b): the merge a lost state recorded, held by HEAD only off its first-parent line, is still the round (the prev.committed fallback)', () => {
  const p = codeConflict();
  const laneTip = p.inSlot('rev-parse', 'HEAD');
  p.writeSlot('src/app.js', 'export const app = 2;\n');
  p.inSlot('add', 'src/app.js');
  p.inSlot('commit', '-q', '--no-edit');
  const merge = p.inSlot('rev-parse', 'HEAD');
  assert.equal(integrateMain(p.slot, '3', { git: p.git }).state, 'lost');
  p.inSlot('checkout', '-q', '-B', 'turbo/p3', laneTip);
  p.inSlot('merge', '-q', '--no-ff', '--no-edit', merge);
  assert.deepEqual([p.inSlot('rev-parse', 'HEAD^1'), p.inSlot('rev-parse', 'HEAD^2')], [laneTip, merge]);
  p.writeSlot('src/app.js', 'export const app = 2;\nexport const laneOnly = true;\n');
  p.commitSlot('fix: put the lane\'s line back');
  const r = integrateMain(p.slot, '3', { git: p.git });
  assert.deepEqual([r.state, r.laneTip], ['lost', laneTip]);
  assert.equal(readJson(integrateFile(p.slot, '3'), null).committed, merge);
});

// The search above walks HEAD's first parents only: a record left in conflicts by an earlier job of the phase (the
// record is never removed) must not take another lane's merge of that base, which reached this branch through main's
// history, for its round.
test('issue #50 (b): a stale conflicts record never takes another lane\'s merge of its base, reached through main, for its round', () => {
  const p = laneProject();
  finishPhase(p);
  const fork = p.inMain('rev-parse', 'HEAD');
  p.inMain('checkout', '-q', '-b', 'px', fork);
  p.writeMain('src/side.js', 'export const side = 1;\n');
  p.commitMain('feat: side');
  p.inMain('checkout', '-q', 'main');
  p.writeMain('src/b.js', 'export const b = 1;\n');
  const staleBase = p.commitMain('feat: b');
  // the other lane integrates main at staleBase, then main merges that lane
  p.inMain('checkout', '-q', 'px');
  p.inMain('merge', '-q', '--no-ff', '--no-edit', 'main');
  p.inMain('checkout', '-q', 'main');
  p.inMain('merge', '-q', '--no-ff', '--no-edit', 'px');
  const mainHead = p.inMain('rev-parse', 'HEAD');
  p.inSlot('fetch', '-q', 'origin');
  p.inSlot('merge', '-q', '--no-ff', '--no-edit', 'origin/main');
  const file = integrateFile(p.slot, '3');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ phase: '3', main: 'main', branch: 'turbo/p3', base: staleBase, state: 'conflicts', conflicts: ['src/app.js'], conflicted: ['src/app.js'], at: '2026-12-01T00:00:00.000Z' }));
  const r = integrateMain(p.slot, '3', { git: p.git });
  assert.deepEqual([r.base, readJson(file, null).committed], [mainHead, undefined], 'a fresh round at main\'s tip');
});

// The read's m2 edge: a lost record whose committed merge is gone from the clone (git merge-base --is-ancestor exits
// 128 on it) is a record whose merge HEAD does not hold: the search goes on, here to a fresh round; never a plain Error.
test('issue #50 (b): a lost record whose committed merge is gone from the clone gives a fresh round, not a crash', async () => {
  const p = laneProject();
  finishPhase(p);
  const file = integrateFile(p.slot, '3');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const gone = '0123456789abcdef0123456789abcdef01234567';
  fs.writeFileSync(file, JSON.stringify({ phase: '3', main: 'main', branch: 'turbo/p3', base: p.inMain('rev-parse', 'HEAD'), state: 'lost', conflicted: ['src/app.js'], lost: [{ file: 'src/app.js', hunks: 1, entries: ['line 1: «x»'], blob: null }], committed: gone, laneTip: gone, at: '2026-12-01T00:00:00.000Z' }));
  const lines = [];
  assert.equal(await runPhaseCommand('integrate', ['3'], { root: p.slot, out: (l) => lines.push(l), err: (l) => lines.push(`ERR ${l}`), deps: { slotGit: p.git } }), 0, lines.join(' | '));
  assert.match(lines[0], /^integrated main at [0-9a-f]{12} \(main had not moved; took STATE\.md, ROADMAP\.md and REQUIREMENTS\.md from it\)$/);
  assert.equal(readJson(file, null).state, 'integrated');
});

// Issue #50 (b), the 0.11.14 read's B1: the check refused correct resolutions of the most common conflict shapes. Each
// round below is a real conflict (the check runs on conflicted files only), resolved as the resolver's prompt asks:
// main's change kept, the lane's redone on top of it. before: the lane's files before its edits (git mv first when
// renamed); lane, main: their edits; result: the resolution staged. -> the second integrate's answer
const resolvedRound = ({ before = {}, renamed = null, lane, main, result, conflicts = Object.keys(result) }) => {
  const p = laneProject({ files: before });
  if (renamed) p.inSlot('mv', ...renamed);
  finishPhase(p, { code: lane });
  for (const [rel, text] of Object.entries(main)) p.writeMain(rel, text);
  p.commitMain('main side');
  const r = integrateMain(p.slot, '3', { git: p.git });
  assert.deepEqual([r.state, r.conflicts], ['conflicts', conflicts], 'a real conflict');
  for (const [rel, text] of Object.entries(result)) {
    p.writeSlot(rel, text);
    p.inSlot('add', rel);
  }
  return integrateMain(p.slot, '3', { git: p.git });
};

test('issue #50 (b), B: both sides added imports at the same spot; the three sorted, main\'s between the lane\'s two: kept', () => {
  const IMPORTS = "import { x } from './x.js';\n\nexport const run = () => x();\n";
  const r = resolvedRound({
    before: { 'src/run.js': IMPORTS },
    lane: { 'src/run.js': `import { a } from './a.js';\nimport { c } from './c.js';\n${IMPORTS}` },
    main: { 'src/run.js': `import { b } from './b.js';\n${IMPORTS}` },
    result: { 'src/run.js': `import { a } from './a.js';\nimport { b } from './b.js';\nimport { c } from './c.js';\n${IMPORTS}` },
  });
  assert.equal(r.state, 'merged');
});

test('issue #50 (b), C: both sides appended a key to one JSON object; the lane\'s key gained a comma: kept', () => {
  const PKG = (deps) => `{\n  "name": "demo",\n  "dependencies": {\n${deps}\n  }\n}\n`;
  const r = resolvedRound({
    before: { 'package.json': PKG('    "a": "1"') },
    lane: { 'package.json': PKG('    "a": "1",\n    "b": "2"') },
    main: { 'package.json': PKG('    "a": "1",\n    "c": "3"') },
    result: { 'package.json': PKG('    "a": "1",\n    "b": "2",\n    "c": "3"') },
  });
  assert.equal(r.state, 'merged');
});

test('issue #50 (b), D: main wrapped a block in an if, the lane added a line in it; that line reindented: kept', () => {
  const r = resolvedRound({
    before: { 'src/run.js': 'export function run(x) {\n  one();\n  two();\n}\n' },
    lane: { 'src/run.js': 'export function run(x) {\n  one();\n  two();\n  three();\n}\n' },
    main: { 'src/run.js': 'export function run(x) {\n  if (x) {\n    one();\n    two();\n  }\n}\n' },
    result: { 'src/run.js': 'export function run(x) {\n  if (x) {\n    one();\n    two();\n    three();\n  }\n}\n' },
  });
  assert.equal(r.state, 'merged');
});

test('issue #50 (b), H: the lane renamed a file and edited it, main edited it at its old path; both edits: kept (the lane\'s one edit, not its whole new file)', () => {
  const OLD = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((n, k) => `export const ${n} = ${k + 1};\n`).join('');
  const round = (result) => resolvedRound({
    before: { 'src/old.js': OLD },
    renamed: ['src/old.js', 'src/new.js'],
    lane: { 'src/new.js': OLD.replace('const e = 5;', 'const e = 50;') },
    main: { 'src/old.js': OLD.replace('const d = 4;', 'const d = 40;') },
    result: { 'src/new.js': result },
  });
  assert.equal(round(OLD.replace('const d = 4;', 'const d = 40;').replace('const e = 5;', 'const e = 50;')).state, 'merged');
  // main's side of the renamed file: the lane's edit, at its line in the lane's file
  const lost = round(OLD.replace('const d = 4;', 'const d = 40;'));
  assert.deepEqual([lost.state, lost.lost.map((l) => [l.file, l.hunks, l.entries])], ['lost', [['src/new.js', 1, ['line 5: «export const e = 50;»']]]]);
});

// The review of f05243c, a silent regression of the rename pairing: the lane only moved a file; main created its own
// file at the new path (N1, N1b) or deleted the old one (N1d). The lane's side is its moved file, as at 4b99f0d: one
// hunk of its whole text. Paired with the old path it had no hunk at all, and main's file kept read as merged.
const UTIL = Array.from({ length: 12 }, (_, k) => `export function util${k}(x) { return x + ${k}; }\n`).join('');
const HELP = "export const helper = () => 'main';\nexport const other = 2;\n";
const movedRound = ({ main = {}, mainDrops = null, result }) => {
  const p = laneProject({ files: { 'src/util.js': UTIL } });
  p.inSlot('mv', 'src/util.js', 'src/helpers.js');
  finishPhase(p, { code: {} });
  for (const [rel, text] of Object.entries(main)) p.writeMain(rel, text);
  if (mainDrops) {
    p.inMain('rm', '-q', '--cached', mainDrops); // out of main's commit only; the file stays on disk
    p.inMain('commit', '-q', '-m', 'main side');
  } else p.commitMain('main side');
  const r = integrateMain(p.slot, '3', { git: p.git });
  assert.deepEqual([r.state, r.conflicts], ['conflicts', ['src/helpers.js']], 'a real conflict');
  if (result === null) p.inSlot('rm', '-q', '--cached', 'src/helpers.js'); // the resolution drops the file (index only)
  else {
    p.writeSlot('src/helpers.js', result);
    p.inSlot('add', 'src/helpers.js');
  }
  return integrateMain(p.slot, '3', { git: p.git });
};

test('issue #50 (b), N1: the lane moved a file, main created its own at that path; main\'s file kept: lost; both: kept', () => {
  const n1 = movedRound({ main: { 'src/helpers.js': HELP }, result: HELP });
  assert.deepEqual([n1.state, n1.lost?.map((l) => [l.file, l.hunks])], ['lost', [['src/helpers.js', 1]]]);
  assert.equal(movedRound({ main: { 'src/helpers.js': HELP }, result: UTIL + HELP }).state, 'merged', 'N1b');
});

test('issue #50 (b), N1d: the lane moved a file, main deleted it; the moved file dropped: lost', () => {
  const r = movedRound({ mainDrops: 'src/util.js', result: null });
  assert.deepEqual([r.state, r.lost?.map((l) => [l.file, l.hunks])], ['lost', [['src/helpers.js', 1]]]);
});

// The independent review of f05243c: the mirror forms of C and D. A line the lane only gave a comma or re-indented
// (equal, compared as the check compares, to a line its hunk removed) is not the lane's change: main's edit of that line
// must not make the hunk lost.
const PKG = (deps) => `{\n  "name": "demo",\n  "dependencies": {\n${deps}\n  }\n}\n`;
test('issue #50 (b), CM: the lane appended after the last key of a JSON object, main changed that key; main\'s value, the comma, the lane\'s key: kept; main\'s side: lost', () => {
  const round = (deps) => resolvedRound({
    before: { 'package.json': PKG('    "a": "1"') },
    lane: { 'package.json': PKG('    "a": "1",\n    "b": "2"') },
    main: { 'package.json': PKG('    "a": "1.5"') },
    result: { 'package.json': PKG(deps) },
  });
  assert.equal(round('    "a": "1.5",\n    "b": "2"').state, 'merged');
  const cm2 = round('    "a": "1.5"');
  // the label names the lane's own line the resolution lacks, not the hunk's first added line (its "a": "1",)
  assert.deepEqual([cm2.state, cm2.lost.map((l) => l.entries)], ['lost', [['line 5: «"b": "2"»']]], 'CM2');
});

const RUN = (body) => `export function run(x) {\n${body}\n}\n`;
test('issue #50 (b), DM: the lane wrapped a block in an if, main edited a line inside; the if around main\'s line: kept; main\'s side: lost', () => {
  const round = (body) => resolvedRound({
    before: { 'src/run.js': RUN('  one();\n  two();') },
    lane: { 'src/run.js': RUN('  if (x) {\n    one();\n    two();\n  }') },
    main: { 'src/run.js': RUN('  one();\n  two(2);') },
    result: { 'src/run.js': RUN(body) },
  });
  assert.equal(round('  if (x) {\n    one();\n    two(2);\n  }').state, 'merged');
  assert.equal(round('  one();\n  two(2);').state, 'lost', 'DM2');
});

test('issue #50 (b), DT: the lane wrapped a block in try, main edited a line inside; the try around main\'s line: kept', () => {
  const FETCH = (body) => `export async function run() {\n${body}\n}\n`;
  const r = resolvedRound({
    before: { 'src/run.js': FETCH('  const r = await fetchIt();\n  return r.json();') },
    lane: { 'src/run.js': FETCH('  try {\n    const r = await fetchIt();\n    return r.json();\n  } catch (err) {\n    log(err);\n  }') },
    main: { 'src/run.js': FETCH('  const r = await fetchIt({ timeout: 5 });\n  return r.json();') },
    result: { 'src/run.js': FETCH('  try {\n    const r = await fetchIt({ timeout: 5 });\n    return r.json();\n  } catch (err) {\n    log(err);\n  }') },
  });
  assert.equal(r.state, 'merged');
});

// The re-review of e38b626, M1: the reverse of DM and DT. The lane removed a wrapper (an if, a try) and main edited a
// line inside it. The lane's kept lines all equal removed ones, so no line of its own is left to require, yet the
// wrapper's lines it removed are its change: a resolution that keeps main's wrapper holds such a line more often than
// the lane's file does, and is lost.
test('issue #50 (b), U: the lane removed an if, main edited inside it; main\'s wrapper kept: lost; main\'s line unwrapped: kept', () => {
  const round = (body) => resolvedRound({
    before: { 'src/run.js': RUN('  if (x) {\n    one();\n    two();\n  }') },
    lane: { 'src/run.js': RUN('  one();\n  two();') },
    main: { 'src/run.js': RUN('  if (x) {\n    one();\n    two(2);\n  }') },
    result: { 'src/run.js': RUN(body) },
  });
  const u1 = round('  if (x) {\n    one();\n    two(2);\n  }');
  assert.deepEqual([u1.state, u1.lost?.map((l) => l.entries)], ['lost', [['line 2: removed «if (x) {»']]], 'U1');
  assert.equal(round('  one();\n  two(2);').state, 'merged', 'U2');
});

const TRIED = (call, other = '') => `export async function run() {\n  try {\n    const r = await ${call};\n    return r.json();\n  } catch (err) {\n    log(err);\n  }\n}\n${other}`;
const BARE = (call, other = '') => `export async function run() {\n  const r = await ${call};\n  return r.json();\n}\n${other}`;
const unwrapRound = (other, result, mainOf = TRIED) => resolvedRound({
  before: { 'src/run.js': TRIED('fetchIt()', other) },
  lane: { 'src/run.js': BARE('fetchIt()', other) },
  main: { 'src/run.js': mainOf('fetchIt({ timeout: 5 })', other) },
  result: { 'src/run.js': result('fetchIt({ timeout: 5 })', other) },
});
test('issue #50 (b), UT: the lane removed a try/catch, main edited inside it; main\'s try kept: lost; main\'s line unwrapped: kept', () => {
  assert.equal(unwrapRound('', TRIED).state, 'lost', 'UT1');
  assert.equal(unwrapRound('', BARE).state, 'merged', 'UT2');
});

test('issue #50 (b), UTd: the same with a second try/catch in the file that nobody touched: lost; kept', () => {
  const OTHER = '\nexport async function other() {\n  try {\n    return await load();\n  } catch (err) {\n    log(err);\n  }\n}\n';
  assert.equal(unwrapRound(OTHER, TRIED).state, 'lost', 'UTd1');
  assert.equal(unwrapRound(OTHER, BARE).state, 'merged', 'UTd2');
});

// The final re-review of d5c62cc, m1: main also added a block of its own to the file (a function, one with its own
// try). Its closing } (its try) lifted the count over the lane's, so the correct unwrap read as lost. The lines main
// added since the merge base count for the result too.
const NEWFN = '\nexport function three() {\n  return 3;\n}\n';
const NEWTRY = '\nexport async function four() {\n  try {\n    return await other();\n  } catch (err) {\n    log(err);\n  }\n}\n';
test('issue #50 (b), U2fn: the lane removed an if, main edited inside it and added a function; unwrapped: kept; main\'s wrapper kept: lost', () => {
  const round = (body) => resolvedRound({
    before: { 'src/run.js': RUN('  if (x) {\n    one();\n    two();\n  }') },
    lane: { 'src/run.js': RUN('  one();\n  two();') },
    main: { 'src/run.js': `${RUN('  if (x) {\n    one();\n    two(2);\n  }')}${NEWFN}` },
    result: { 'src/run.js': `${RUN(body)}${NEWFN}` },
  });
  assert.equal(round('  one();\n  two(2);').state, 'merged', 'U2fn');
  assert.equal(round('  if (x) {\n    one();\n    two(2);\n  }').state, 'lost', 'U1fn');
});

// The final re-review of d5c62cc, a nit: the wrapper hunk's label names the removed line the result holds too often,
// not just the hunk's first removed line. Here the resolution kept a wrapper under another condition: its if (x) is
// gone, its } is the lane's removed line kept.
test('issue #50 (b), U1y: the lane removed an if, the resolution kept a wrapper under another condition: lost, named by the } it kept', () => {
  const r = resolvedRound({
    before: { 'src/run.js': RUN('  if (x) {\n    one();\n    two();\n  }') },
    lane: { 'src/run.js': RUN('  one();\n  two();') },
    main: { 'src/run.js': RUN('  if (x) {\n    one();\n    two(2);\n  }') },
    result: { 'src/run.js': RUN('  if (y) {\n    one();\n    two(2);\n  }') },
  });
  assert.deepEqual([r.state, r.lost?.map((l) => l.entries)], ['lost', [['line 2: removed «}»']]]);
});

test('issue #50 (b), UT2fn: the lane removed a try/catch, main edited inside it and added a function: kept', () => {
  assert.equal(unwrapRound('', (call) => BARE(call, NEWFN), (call) => TRIED(call, NEWFN)).state, 'merged');
});

test('issue #50 (b), UT2try: the same, main\'s added function with a try of its own: kept', () => {
  assert.equal(unwrapRound('', (call) => BARE(call, NEWTRY), (call) => TRIED(call, NEWTRY)).state, 'merged');
});

test('issue #50 (b), P: both sides appended to package.json\'s scripts and dependencies; the scripts sorted: kept', () => {
  const SCRIPTS = (s, deps) => `{\n  "name": "demo",\n  "version": "1.0.0",\n  "scripts": {\n${s}\n  },\n  "dependencies": {\n${deps}\n  }\n}\n`;
  const r = resolvedRound({
    before: { 'package.json': SCRIPTS('    "test": "node --test"', '    "a": "1"') },
    lane: { 'package.json': SCRIPTS('    "test": "node --test",\n    "lint": "eslint ."', '    "a": "1",\n    "b": "2"') },
    main: { 'package.json': SCRIPTS('    "test": "node --test",\n    "build": "tsc"', '    "a": "1",\n    "c": "3"') },
    result: { 'package.json': SCRIPTS('    "build": "tsc",\n    "lint": "eslint .",\n    "test": "node --test"', '    "a": "1",\n    "b": "2",\n    "c": "3"') },
  });
  assert.equal(r.state, 'merged');
});

// The re-review of e38b626, m1: both sides renamed old.js to new.js and edited it. Main's tip has new.js and no
// old.js, so 1202778's pairing gave the lane's whole file as one hunk: the correct resolution read as lost, and its
// label (main's d = 4 that main itself changed) nudged the resolver to undo main's edit. Main's own rename of that
// old path to that new one pairs it too.
test('issue #50 (b), RR: both sides renamed a file to one new path and edited it; both edits: kept; main\'s side: lost', () => {
  const OLD = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((n, k) => `export const ${n} = ${k + 1};\n`).join('');
  const round = (result) => {
    const p = laneProject({ files: { 'src/old.js': OLD } });
    p.inSlot('mv', 'src/old.js', 'src/new.js');
    finishPhase(p, { code: { 'src/new.js': OLD.replace('const e = 5;', 'const e = 50;') } });
    p.inMain('mv', 'src/old.js', 'src/new.js');
    p.writeMain('src/new.js', OLD.replace('const d = 4;', 'const d = 40;'));
    p.commitMain('main side');
    assert.deepEqual(integrateMain(p.slot, '3', { git: p.git }).conflicts, ['src/new.js'], 'a real conflict');
    p.writeSlot('src/new.js', result);
    p.inSlot('add', 'src/new.js');
    return integrateMain(p.slot, '3', { git: p.git });
  };
  assert.equal(round(OLD.replace('const d = 4;', 'const d = 40;').replace('const e = 5;', 'const e = 50;')).state, 'merged');
  const rr2 = round(OLD.replace('const d = 4;', 'const d = 40;'));
  assert.deepEqual([rr2.state, rr2.lost?.map((l) => l.entries)], ['lost', [['line 5: «export const e = 50;»']]], 'RR2');
});

test('issue #50 (b), G (the control): both sides added lines at the same spot; both blocks verbatim: kept', () => {
  const round = (result) => resolvedRound({
    before: { 'src/run.js': 'one();\ntwo();\n' },
    lane: { 'src/run.js': 'one();\nlaneA();\nlaneB();\ntwo();\n' },
    main: { 'src/run.js': 'one();\nmainA();\ntwo();\n' },
    result: { 'src/run.js': result },
  });
  assert.equal(round('one();\nlaneA();\nlaneB();\nmainA();\ntwo();\n').state, 'merged');
  // laneB dropped: the label names it, the first line the check could not find, at its line in the lane's file
  const g2 = round('one();\nlaneA();\nmainA();\ntwo();\n');
  assert.deepEqual([g2.state, g2.lost.map((l) => l.entries)], ['lost', [['line 3: «laneB();»']]]);
});

test('issue #50 (b): a file both sides created (add/add) is kept when the resolution holds the lane\'s lines in its order, lost when it is main\'s file', () => {
  const both = (result) => resolvedRound({
    lane: { 'src/index.js': "export * from './a.js';\nexport * from './shared.js';\n" },
    main: { 'src/index.js': "export * from './b.js';\nexport * from './shared.js';\n" },
    result: { 'src/index.js': result },
  });
  assert.equal(both("export * from './a.js';\nexport * from './b.js';\nexport * from './shared.js';\n").state, 'merged');
  const lost = both("export * from './b.js';\nexport * from './shared.js';\n");
  assert.deepEqual([lost.state, lost.lost.map((l) => [l.file, l.hunks, l.entries])], ['lost', [['src/index.js', 1, ["line 1: «export * from './a.js';»"]]]]);
});

// The 0.11.14 read's item 3: a regenerated file loses hundreds of hunks; turbo-run integrate's lost line names the first
// 10 of a file, then how many more (the result and the record keep them all: --keep-resolution compares the record).
test('issue #50 (b): turbo-run integrate names at most 10 lost hunks of a file, then how many more', async () => {
  const before = Array.from({ length: 24 }, (_, k) => `export const v${k + 1} = 0;\n`).join('');
  // the lane changes every other line (12 hunks), main every line: main's side wholesale loses all 12
  const lane = before.split('\n').map((l, k) => (k % 2 === 0 && l ? l.replace('= 0;', '= 1;') : l)).join('\n');
  const main = before.replaceAll('= 0;', '= 2;');
  const p = laneProject({ files: { 'src/many.js': before } });
  finishPhase(p, { code: { 'src/many.js': lane } });
  p.writeMain('src/many.js', main);
  p.commitMain('main side');
  assert.equal(integrateMain(p.slot, '3', { git: p.git }).state, 'conflicts');
  p.writeSlot('src/many.js', main);
  p.inSlot('add', 'src/many.js');
  const lines = [];
  assert.equal(await runPhaseCommand('integrate', ['3'], { root: p.slot, out: (l) => lines.push(l), err: (l) => lines.push(`ERR ${l}`), deps: { slotGit: p.git } }), 5);
  const first10 = Array.from({ length: 10 }, (_, k) => `line ${2 * k + 1}: «export const v${2 * k + 1} = 1;»`).join('; ');
  assert.equal(lines[0], `lost: src/many.js: ${first10}; and 2 more`);
  assert.equal(readJson(integrateFile(p.slot, '3'), null).lost[0].entries.length, 12, 'the record keeps them all');
});

// The controller's ruling after the line-by-line fix: (a) is a report, not a refusal (a false alarm costs nothing, a miss
// repeats #50), so it keeps the contiguous comparison; (b) holds the lines in order. One round, the same shape in both:
// a multi-line lane hunk whose lines stand in order, but apart, in main's ROADMAP.md (another entry) and in the
// resolution of a code conflict.
test('issue #50: a lane hunk whose lines stand in order but apart is still reported by (a) and kept by (b)', () => {
  const roadmap = (alpha, beta) => `# Roadmap\n\n## Backlog\n\n### 999.1: Alpha\n${alpha}\n\n### 999.2: Beta\n${beta}\n`;
  const p = laneProject({ files: { '.planning/ROADMAP.md': roadmap('Status: open', 'Status: open'), 'src/run.js': 'one();\ntwo();\n' } });
  p.writeSlot('.planning/ROADMAP.md', roadmap('Status: done\nDone in: phase 3', 'Status: open'));
  finishPhase(p, { code: { 'src/run.js': 'one();\nlaneA();\nlaneB();\ntwo();\n' } });
  // main's Beta holds the lane's two Alpha lines in order, its own line between them
  p.writeMain('.planning/ROADMAP.md', roadmap('Status: open', 'Status: done\nOwner: main\nDone in: phase 3'));
  p.writeMain('src/run.js', 'one();\nmainA();\ntwo();\n');
  p.commitMain('main side');
  assert.deepEqual(integrateMain(p.slot, '3', { git: p.git }).conflicts, ['src/run.js']);
  p.writeSlot('src/run.js', 'one();\nlaneA();\nmainA();\nlaneB();\ntwo();\n');
  p.inSlot('add', 'src/run.js');
  const r = integrateMain(p.slot, '3', { git: p.git });
  assert.equal(r.state, 'merged', '(b): the lane\'s lines in order, main\'s between them');
  assert.deepEqual(r.dropped, [{ file: '.planning/ROADMAP.md', hunks: 1, entries: ['999.1: Alpha'] }], '(a): not together in main\'s copy');
});

// By design (the controller's ruling): one line both sides edited, combined, is no longer the lane's line; the owner's
// card says whether the change was redone in another form (Go on) or is gone (Try again).
test('issue #50 (b), A by design: lane bar(a), main foo(a, b), combined as bar(a, b): lost', () => {
  const r = resolvedRound({
    before: { 'src/run.js': 'export const v = foo(a);\n' },
    lane: { 'src/run.js': 'export const v = bar(a);\n' },
    main: { 'src/run.js': 'export const v = foo(a, b);\n' },
    result: { 'src/run.js': 'export const v = bar(a, b);\n' },
  });
  assert.deepEqual([r.state, r.lost.map((l) => l.entries)], ['lost', [['line 1: «export const v = bar(a);»']]]);
});

test('issue #50 (b), EXP4 by design: the lane\'s note on a line main changed, combined on main\'s line: lost', () => {
  const r = resolvedRound({
    lane: { 'src/app.js': 'export const app = 1; // lane note\n' },
    main: { 'src/app.js': 'export const app = 2;\n' },
    result: { 'src/app.js': 'export const app = 2; // lane note\n' },
  });
  assert.deepEqual([r.state, r.lost.map((l) => l.entries)], ['lost', [['line 1: «export const app = 1; // lane note»']]]);
});

// v0.13.2 (the hunt of 2026-12-24): git printed such a name quoted and in octal, so the check asked for a file that is not
// there and a resolution that dropped the phase's change went into main without a word (#50 again)
test('a conflicted file whose name is not plain ASCII is named as it is and its resolution checked like any other', () => {
  for (const name of ['docs/план.md', 'docs/two words.md', 'docs/café "x".md'.replaceAll('"', process.platform === 'win32' ? '' : '"')]) {
    const setup = (result) => resolvedRound({
      before: { [name]: '# Plan\n\none\n' },
      lane: { [name]: '# Plan\n\none, as the phase has it\n' },
      main: { [name]: '# Plan\n\none, as main has it\n' },
      result: { [name]: result },
    });
    const lost = setup('# Plan\n\none, as main has it\n');
    assert.deepEqual([lost.state, lost.lost?.map((l) => [l.file, l.entries])], ['lost', [[name, ['Plan']]]], name);
    assert.equal(setup('# Plan\n\none, as the phase has it\none, as main has it\n').state, 'merged', name);
  }
});

// v0.13.2: a deletion of the phase's conflicts only because main edited inside the deleted part, and a resolution that
// keeps main's edited part no longer holds the removed lines as they were: it passed, and the removed code was back
const FN = (name, n, from = 1) => `export function ${name}(x) {\n${Array.from({ length: n }, (_, k) => `  ${name}Step${k + from}(x);\n`).join('')}}\n`;
test('a deletion of the phase that a resolution takes back is lost also where main had edited inside it; the deletion kept is merged', () => {
  const KEEP = FN('kept', 2);
  const GONE = FN('gone', 6);
  const EDITED = GONE.replace('goneStep3(x);', 'goneStep3(x, 2);');
  const round = (result) => resolvedRound({
    before: { 'src/run.js': KEEP + GONE },
    lane: { 'src/run.js': KEEP },
    main: { 'src/run.js': KEEP + EDITED },
    result: { 'src/run.js': result },
  });
  const back = round(KEEP + EDITED);
  assert.deepEqual([back.state, back.lost?.map((l) => [l.file, l.hunks])], ['lost', [['src/run.js', 1]]]);
  assert.match(back.lost[0].entries[0], /^line \d+: removed «export function gone\(x\) \{»$/);
  assert.equal(round(KEEP).state, 'merged', 'main edited what the phase removed: the removal stands');
  // main used one of the removed lines in a new place of its own: that is main's line, not the removed one
  const OWN = FN('own', 3).replace('ownStep2(x);', 'goneStep2(x);');
  const reused = resolvedRound({
    before: { 'src/run.js': KEEP + GONE },
    lane: { 'src/run.js': KEEP },
    main: { 'src/run.js': KEEP + EDITED + OWN },
    result: { 'src/run.js': KEEP + OWN },
  });
  assert.equal(reused.state, 'merged');
});

test('a file the phase deleted and a resolution kept is lost, named so; the file deleted, or main\'s own new file, is merged', () => {
  const round = (keep) => {
    const p = laneProject({ files: { 'src/old.js': FN('old', 6) } });
    p.inSlot('rm', '-q', 'src/old.js');
    finishPhase(p, { code: {} });
    p.writeMain('src/old.js', FN('old', 6).replace('oldStep3(x);', 'oldStep3(x, 2);'));
    p.commitMain('main side');
    const r = integrateMain(p.slot, '3', { git: p.git });
    assert.deepEqual([r.state, r.conflicts], ['conflicts', ['src/old.js']]);
    p.inSlot(...(keep ? ['add', 'src/old.js'] : ['rm', '-q', 'src/old.js']));
    return { p, r: integrateMain(p.slot, '3', { git: p.git }) };
  };
  const { p, r } = round(true);
  assert.deepEqual([r.state, r.lost?.map((l) => [l.file, l.entries])], ['lost', [['src/old.js', ['the whole file, which the phase deleted']]]]);
  assert.equal(integrateMain(p.slot, '3', { git: p.git, keepResolution: true }).state, 'merged', 'the owner\'s word keeps it');
  assert.equal(round(false).r.state, 'merged');
});

// v0.13.2: the other side of #50. The resolver keeps the phase's line where main had changed it too: the merged work of
// another phase was undone in the lane, and the lane went into main
test('a resolution that keeps the phase\'s side as it is and drops main\'s edit of the same place is lost, named as the main branch\'s', async () => {
  const round = (o) => resolvedRound(o);
  const A = (v) => `one();\n${v}\nthree();\n`;
  const same = (result) => round({ before: { 'src/run.js': A('two();') }, lane: { 'src/run.js': A('two(lane);') }, main: { 'src/run.js': A('two(main);') }, result: { 'src/run.js': result } });
  const lost = same(A('two(lane);'));
  assert.deepEqual([lost.state, lost.lost?.map((l) => [l.file, l.side, l.entries])], ['lost', [['src/run.js', 'main', ['the main branch\'s line 2: «two(main);»']]]]);
  assert.equal(same(A('two(lane);\ntwo(main);')).state, 'merged', 'both kept');
  // both appended to one list, main's entry left out
  const L = (...x) => `# List\n\n- a\n${x.map((y) => `- ${y}\n`).join('')}`;
  const list = (result) => round({ before: { 'docs/list.md': L() }, lane: { 'docs/list.md': L('of the phase') }, main: { 'docs/list.md': L('of main') }, result: { 'docs/list.md': result } });
  assert.deepEqual(list(L('of the phase')).lost?.map((l) => [l.side, l.entries]), [['main', ['the main branch\'s: List']]]);
  assert.equal(list(L('of main', 'of the phase')).state, 'merged');
});

test('good resolutions main\'s side is not asked about: a rewritten form, the phase\'s removal, its larger rewrite, another number, a line taken along to another file', () => {
  const one = (before, lane, main, result, more = {}) => resolvedRound({ before: { 'src/run.js': before }, lane: { 'src/run.js': lane, ...more.lane }, main: { 'src/run.js': main }, result: { 'src/run.js': result, ...more.result }, conflicts: ['src/run.js'] });
  // the phase wrapped the lines main changed; main's edit redone inside (the phase's own lines are not as they were)
  const W = (body) => `start();\n${body}\nend();\n`;
  assert.equal(one(W('go(a);'), W('if (ready) {\n  go(a);\n}'), W('go(a, b);'), W('if (ready) {\n  go(a, b);\n}')).state, 'merged');
  // the phase removed what main edited
  assert.equal(one(FN('a', 2) + FN('b', 4), FN('a', 2), FN('a', 2) + FN('b', 4).replace('bStep2(x)', 'bStep2(x, 1)'), FN('a', 2)).state, 'merged');
  // the phase rewrote the whole function main touched in one line
  const NEW = FN('b', 14, 101);
  assert.equal(one(FN('b', 14), NEW, FN('b', 14).replace('bStep7(x)', 'bStep7(x, 1)'), NEW).state, 'merged');
  // a version both raised: one of the two is the choice to make
  const V = (v) => `{\n  "name": "app",\n  "version": "${v}"\n}\n`;
  assert.equal(one(V('1.2.0'), V('1.3.0'), V('1.2.1'), V('1.3.0')).state, 'merged');
  // the phase moved the line to a file of its own, and main's edit went along
  const moved = one(W('const limit = pick(small);'), W('import { limit } from \'./limit.js\';'), W('const limit = pick(large);'), W('import { limit } from \'./limit.js\';'), {
    lane: { 'src/limit.js': 'export const limit = pick(small);\n' }, result: { 'src/limit.js': 'export const limit = pick(large);\n' },
  });
  assert.equal(moved.state, 'merged');
});

// v0.13.2: two phases at once, each with STATE.md over its budget: both appended their trimmed rows to the archive, and
// the second one's integrate stopped in a conflict over a file nobody reads
test('STATE-ARCHIVE.md, to which both sides appended, is no conflict: both blocks are kept, also in a file new on both sides', () => {
  const ARCHIVE = '.planning/STATE-ARCHIVE.md';
  for (const had of [true, false]) {
    const head = '# STATE archive\n\n- row 1\n';
    const p = laneProject(had ? { files: { [ARCHIVE]: head } } : {});
    p.writeSlot(ARCHIVE, `${head}\n## 2026-12-24, phase 3\n\n- row of the lane\n`);
    finishPhase(p);
    p.writeMain(ARCHIVE, `${head}\n## 2026-12-24, phase 2\n\n- row of main\n`);
    p.commitMain('phase 2');
    const r = integrateMain(p.slot, '3', { git: p.git });
    assert.equal(r.state, 'merged', String(r.conflicts));
    const text = read(p.slot, ARCHIVE);
    assert.match(text, /- row of the lane/);
    assert.match(text, /- row of main/);
    assert.doesNotMatch(text, /<<<<|>>>>/);
    assert.equal(integrateMain(p.slot, '3', { git: p.git }).state, 'up-to-date');
  }
});

test('the branch a phase was started on is gone from the main folder: a refusal that names it, never git\'s error', () => {
  const p = laneProject();
  finishPhase(p);
  p.inMain('branch', '-m', 'main', 'trunk');
  assert.throws(() => integrateMain(p.slot, '3', { git: p.git }), (e) => e instanceof IntegrateRefused && /the branch main, on which this phase was started, is not in the main folder any more/.test(e.message));
  p.inMain('branch', 'main');
  assert.equal(integrateMain(p.slot, '3', { git: p.git }).state, 'shared');
});
