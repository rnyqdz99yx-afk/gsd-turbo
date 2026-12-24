import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ISOLATED } from './helpers/slots.mjs';
import { laneProject } from './helpers/lane-merge.mjs';
import { fakeGsdCore } from './helpers/fake-gsd.mjs';
import { runPhaseCommand } from '../lib/cli-phase.mjs';
import { applyUatResults, parseUat, retestRows } from '../lib/uat.mjs';
import { writeLaneStatus } from '../lib/run-status.mjs';
import { runnerFile } from '../lib/build-lane.mjs';
import { buildStateFile } from '../lib/build-queue.mjs';
import { writeJsonAtomic } from '../lib/fsx.mjs';
import { runDir, slotRecordFile } from '../lib/paths.mjs';
import { STEPS, completeStep } from '../lib/phase-progress.mjs';
import { attestRow } from '../lib/uat-attest.mjs';
import { integrateMain } from '../lib/integrate.mjs';

// turbo-run uat attest: a UAT row whose work is an edit of a shared planning file (STATE.md, ROADMAP.md,
// REQUIREMENTS.md: main's copy wins when a lane takes in main, so no lane role can do it) is the controller's. Once the
// work is on the main branch, the controller states the check and turbo runs it: each pattern must CHANGE between the
// copy the lane started from (its job's base on main) and the attested commit. Nothing is guessed.
const REQS = '.planning/REQUIREMENTS.md';
const STALE = '# Requirements\n\n- [ ] REQ-1 the report lists every order\n- [ ] REQ-3 the export is a flat text dump\n';
const DONE = '# Requirements\n\n- [ ] REQ-1 the report lists every order by its date\n- [ ] REQ-9 the export writes a "CSV" file\n';
const DIR = '.planning/phases/03-demo';
const UAT_REL = `${DIR}/03-UAT.md`;
const ROW = 'Controller: add REQ-9 to .planning/REQUIREMENTS.md and drop REQ-3; the plan leaves this edit to the controller';
const ADDED = 'REQ-9 the export writes a "CSV" file';
const GONE = 'REQ-3 the export is a flat text dump';
const rows = [
  [1, ROW, 'REQ-9 is defined; REQ-3 is gone'],
  [2, 'The owner signs the release notes', 'the release notes are signed'],
  [3, 'The settings page shows the saved value', 'the value is shown'],
  [4, 'The production site lists REQUIREMENTS.md items to the visitors', 'the items are listed'],
  [5, 'The export page lists REQ-9 of .planning/REQUIREMENTS.md', 'the list shows it'],
  [6, 'The export writes a CSV file (REQ-9 in .planning/REQUIREMENTS.md)', 'a CSV file is written'],
];
const uatText = (list) => [
  '---', 'status: testing', 'phase: 03-demo', 'source: [03-VERIFICATION.md]', 'started: 2026-01-01T00:00:00Z', 'updated: 2026-01-01T00:00:00Z', '---', '',
  '## Tests', '',
  ...list.flatMap(([n, name, expected]) => [`### ${n}. ${name}`, `expected: ${expected}`, 'result: [pending]', '']),
  // a row turbo-uat put back to pending for a re-test, class A as it recorded it
  '### 7. Controller: reword REQ-1 in .planning/REQUIREMENTS.md', 'expected: REQ-1 names the date', 'result: [pending]', 'retest: "gap round 1: was an issue: REQ-1 in .planning/REQUIREMENTS.md has no date"', 'source: turbo-uat', 'class: A', '',
  // a lane-code issue put back to pending after a gap round, on a row that cites the file
  '### 8. The export writes a CSV file (REQ-9 in .planning/REQUIREMENTS.md)', 'expected: a CSV file is written', 'result: [pending]', 'retest: "gap round 1: was an issue: no writeCsv in src/"', 'source: turbo-uat', 'class: A', '',
  '## Summary', '', `total: ${list.length + 2}`, 'passed: 0', 'issues: 0', `pending: ${list.length + 2}`, 'skipped: 0', 'blocked: 0', '',
  '## Gaps', '',
].join('\n');

// The lane of phase 3 in its slot, stopped at its uat step as the live run stopped: the row recorded by turbo-uat as an
// issue against the lane's own copy of REQUIREMENTS.md (main's from when the lane started).
function lane(t) {
  const p = laneProject({ files: { [REQS]: STALE } });
  t.after(() => {
    for (const d of [p.root, path.dirname(path.dirname(p.slot))]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  fakeGsdCore(p.slot);
  // the controller's checkout finds the lane's slot where the project's config puts the slots
  p.writeMain('.planning/turbo/config.json', `${JSON.stringify({ max_lanes: 1, lanes: { dir: p.config.lanes.dir } })}\n`);
  p.commitMain('chore: the slots folder');
  const base = JSON.parse(fs.readFileSync(slotRecordFile(p.slot), 'utf8')).job.base.sha;
  const head = p.inSlot('rev-parse', 'HEAD');
  const ev = [{ file: '.planning/turbo/run/evidence/p3/t.txt', sha256: 'ab'.repeat(32) }];
  const recorded = applyUatResults(uatText(rows), [
    { test: 1, result: 'issue', class: 'A', harness: 'static', reported: 'REQ-9 is absent from .planning/REQUIREMENTS.md and REQ-3 is still there', severity: 'minor', checks: ['git grep REQ-9 in .planning/REQUIREMENTS.md at HEAD'] },
    { test: 2, result: 'owner', class: 'D' },
    { test: 3, result: 'pass', class: 'A', harness: 'playwright-script', evidence: ev },
    { test: 4, result: 'issue', class: 'C', reported: 'the production site lists no REQUIREMENTS.md items', severity: 'major' },
    { test: 6, result: 'issue', class: 'A', harness: 'static', reported: 'no writeCsv in src/', severity: 'major', checks: ['git grep -n writeCsv HEAD -- src/'] },
  ], { head, phase: '3' });
  p.writeSlot(UAT_REL, recorded);
  p.commitSlot('test(phase-3): UAT');
  // stopped at its uat step: the build's state and the lane's status
  writeJsonAtomic(buildStateFile(runDir(p.root), '3'), { phase: '3', step: 'uat', steps: { uat: { state: 'running' } } });
  writeLaneStatus(p.root, '3', 'failed', { reason: 'verification human_needed after UAT' });
  const lines = [];
  const run = async (root, ...a) => {
    const code = await runPhaseCommand('uat', a, { root, out: (l) => lines.push(l), err: (l) => lines.push(l), deps: { slotGit: p.git, env: ISOLATED } });
    return { code, last: lines.at(-1), all: lines.join('\n') };
  };
  const uat = () => fs.readFileSync(path.join(p.slot, ...UAT_REL.split('/')), 'utf8');
  const row = (n) => parseUat(uat()).tests.find((x) => x.number === n);
  const attest = (...a) => run(p.root, 'attest', '3', ...a);
  return { p, base, run, uat, row, attest };
}

test('attest: one call states the whole check of a row, the added text and the removed one, each changed since the lane\'s base; the row passes, source controller, committed in the lane through GSD', async (t) => {
  const l = lane(t);
  l.p.writeMain(REQS, DONE);
  const fix = l.p.commitMain('docs: define REQ-9, drop REQ-3');
  const before = l.p.inSlot('rev-parse', 'HEAD');
  const r = await l.attest('1', '--commit', fix, '--file', REQS, '--grep', ADDED, '--grep-absent', GONE);
  assert.equal(r.code, 0, r.all);
  assert.match(r.last, new RegExp(`then turbo-run resume 3 --start$`));
  const row = l.row(1);
  assert.deepEqual([row.result, row.fields.source, row.fields.class, row.fields.harness, row.fields.main], ['pass', 'controller', 'A', 'static', fix]);
  assert.equal(row.fields.head, before);
  assert.match(row.fields.attested, /^\d{4}-\d\d-\d\dT[\d:.]+Z by the controller \(turbo-run uat attest\)$/);
  // each pattern, at the commit and at the lane's base
  const grep = (p, at) => `git grep -n --text -F -e ${JSON.stringify(p)} ${at} -- ${REQS}`;
  assert.equal(row.fields.checks, [grep(ADDED, fix), grep(ADDED, l.base), grep(GONE, fix), grep(GONE, l.base)].join('; '));
  const m = /evidence:\n {2}- (\S+) \(sha256 ([0-9a-f]{64})\)/.exec(l.uat());
  const text = fs.readFileSync(path.join(l.p.root, ...m[1].split('/')), 'utf8');
  for (const s of [`commit: ${fix}`, `base: ${l.base} (the commit of main the lane's job was cut from)`, `file: ${REQS}`, `present: ${JSON.stringify(ADDED)}`, `absent: ${JSON.stringify(GONE)}`, `$ ${grep(ADDED, fix)}`, `${fix}:${REQS}:4:- [ ] ${ADDED}`, `$ ${grep(GONE, l.base)}`, `${l.base}:${REQS}:4:- [ ] ${GONE}`, 'output sha256: ']) assert.ok(text.includes(s), `${s}\n---\n${text}`);
  assert.match(l.uat(), /- gap_id: G-3-1\n(?: {2}.+\n)* {2}status: resolved\n(?: {2}.+\n)* {2}resolved_by: controller\n/);
  // committed in the lane through GSD's commit, that file alone; the lane's tree is clean
  assert.equal(l.p.inSlot('log', '-1', '--format=%s'), `test(phase-3): UAT row 1 attested by the controller: ${REQS} at ${fix.slice(0, 12)} (turbo-run uat attest)`);
  assert.deepEqual(l.p.inSlot('diff', '--name-only', 'HEAD~1', 'HEAD').split('\n'), [UAT_REL]);
  assert.equal(l.p.inSlot('status', '--porcelain', '--untracked-files=no'), '');
  // a row is attested once; nothing of turbo-uat's puts it back
  const again = await l.attest('1', '--commit', fix, '--file', REQS, '--grep', ADDED);
  assert.equal(again.code, 1);
  assert.match(again.last, /test 1 is pass, not an issue or pending: only those are attested/);
  assert.deepEqual(JSON.parse((await l.run(l.p.slot, 'plan', '3')).last).items.filter((i) => i.test === 1), []);
  assert.equal(parseUat(retestRows(l.uat(), { round: 2 }).text).tests[0].result, 'pass');
  // a pending row turbo-uat classified A (put back for a re-test) is attested too
  const r7 = await l.attest('7', '--commit', fix, '--file', REQS, '--grep', 'REQ-1 the report lists every order by its date');
  assert.equal(r7.code, 0, r7.all);
  assert.deepEqual([l.row(7).result, l.row(7).fields.source, l.row(7).fields.class], ['pass', 'controller', 'A']);
  // --regex
  const l2 = lane(t);
  l2.p.writeMain(REQS, DONE);
  const fix2 = l2.p.commitMain('docs: define REQ-9');
  const r2 = await l2.attest('1', '--commit', fix2, '--file', REQS, '--regex', '--grep', 'REQ-9 .* "CSV"');
  assert.equal(r2.code, 0, r2.all);
  assert.match(l2.row(1).fields.checks, /^git grep -n --text -E -e "REQ-9 \.\* \\"CSV\\"" /);
});

test('attest: a check must show the work; true but empty, broad or never-present patterns are refused, and so is the binary-file trap', async (t) => {
  const l = lane(t);
  l.p.writeMain(REQS, DONE);
  const fix = l.p.commitMain('docs: define REQ-9, drop REQ-3');
  const untouched = l.uat();
  const slotHead = l.p.inSlot('rev-parse', 'HEAD');
  const refused = async (args, re) => {
    const r = await l.attest('1', '--commit', fix, '--file', REQS, ...args);
    assert.equal(r.code, 1, r.all);
    assert.match(r.all, re);
    assert.equal(l.uat(), untouched);
    assert.equal(l.p.inSlot('rev-parse', 'HEAD'), slotHead);
  };
  await refused(['--regex', '--grep', '.*'], /--regex pattern "\.\*" matches an empty line: it says nothing of the file/);
  await refused(['--regex', '--grep', '^'], /--regex pattern "\^" matches an empty line/);
  await refused(['--grep', 'R'], new RegExp(`test 1 is not attested: R was already in \\.planning/REQUIREMENTS\\.md at the lane's base ${l.base.slice(0, 12)}: the check does not show the work; nothing was written`));
  await refused(['--grep', 'REQ-'], /REQ- was already in .* at the lane's base/);
  await refused(['--grep-absent', 'zz-never-written-zz'], new RegExp(`test 1 is not attested: zz-never-written-zz was not in \\.planning/REQUIREMENTS\\.md at the lane's base ${l.base.slice(0, 12)} either: the check does not show the work`));
  await refused(['--grep', ADDED, '--grep-absent', 'REQ-1 the report lists every order'], /test 1 is not attested: "REQ-1 the report lists every order" is still in \.planning\/REQUIREMENTS\.md at [0-9a-f]{12}/);
  await refused(['--grep', 'REQ-10 not written'], /test 1 is not attested: "REQ-10 not written" was not found in \.planning\/REQUIREMENTS\.md at [0-9a-f]{12}/);
  // the global --absent is gone: each pattern has its own polarity
  const old = await l.attest('1', '--commit', fix, '--file', REQS, '--absent', '--grep', GONE);
  assert.equal(old.code, 1);
  assert.match(old.last, /--absent is gone: give each pattern that must not be there as --grep-absent <pattern>, and each that must be there as --grep <pattern>/);
  // the commit must be after the lane's base: the base itself shows no work
  const atBase = await l.attest('1', '--commit', l.base, '--file', REQS, '--grep', ADDED);
  assert.equal(atBase.code, 1);
  assert.match(atBase.last, new RegExp(`--commit ${l.base.slice(0, 12)} is not after the commit of main the lane's job was cut from \\(${l.base.slice(0, 12)}\\)`));

  // a file git takes for binary is searched as text: the old wording still there is never read as gone
  for (const setup of [
    (x) => x.p.writeMain(REQS, `${DONE.replace('REQ-9', 'REQ-9 kept')}- [ ] ${GONE}\n\u0000\n`),
    (x) => { x.p.writeMain('.gitattributes', `${REQS} binary\n`); x.p.writeMain(REQS, `${DONE}- [ ] ${GONE}\n`); },
  ]) {
    const b = lane(t);
    setup(b);
    const c = b.p.commitMain('docs: a file git takes for binary');
    const r = await b.attest('1', '--commit', c, '--file', REQS, '--grep-absent', GONE);
    assert.equal(r.code, 1, r.all);
    assert.match(r.last, /is still in \.planning\/REQUIREMENTS\.md at/);
    assert.equal(b.row(1).result, 'issue');
  }
});

test('attest: only a row of main\'s file that turbo-uat classified, only a lane stopped at its uat step; every refusal changes nothing', async (t) => {
  const l = lane(t);
  l.p.writeMain(REQS, DONE);
  const fix = l.p.commitMain('docs: define REQ-9, drop REQ-3');
  const untouched = l.uat();
  const slotHead = l.p.inSlot('rev-parse', 'HEAD');
  const same = () => {
    assert.equal(l.uat(), untouched);
    assert.equal(l.p.inSlot('rev-parse', 'HEAD'), slotHead);
  };
  const refused = async (args, re, root = l.p.root) => {
    const r = await l.run(root, 'attest', '3', ...args);
    assert.notEqual(r.code, 0, r.all);
    assert.match(r.all, re);
    same();
  };
  const ok = ['--commit', fix, '--file', REQS, '--grep', ADDED];
  await refused(['1', ...ok], /run turbo-run uat attest from the main checkout, never in a lane's slot/, l.p.slot);
  await refused(['1', '--commit', fix, '--file', 'src/app.js', '--grep', 'x'], /--file must be one of \.planning\/STATE\.md, \.planning\/ROADMAP\.md, \.planning\/REQUIREMENTS\.md/);
  await refused(['1', '--commit', fix, '--file', REQS], /usage: turbo-run uat attest <phase> <row> --commit <sha> --file/);
  await refused(['1', '--commit', fix, '--file', REQS, '--grep', 'REQ-9\nREQ-1'], /--grep must be one line/);
  await refused(['1', '--commit', 'nope', '--file', REQS, '--grep', ADDED], /--commit nope is no commit of this checkout/);
  l.p.inMain('checkout', '-q', '-b', 'side');
  l.p.writeMain(REQS, `${DONE}- [ ] REQ-10 side\n`);
  const side = l.p.commitMain('docs: side');
  l.p.inMain('checkout', '-q', 'main');
  await refused(['1', '--commit', side, '--file', REQS, '--grep', 'REQ-10'], new RegExp(`--commit ${side.slice(0, 12)} is not on the main branch main \\(its head ${fix.slice(0, 12)}\\)`));
  // the rows
  await refused(['3', ...ok], /test 3 is pass, not an issue or pending: only those are attested/);
  await refused(['2', ...ok], /test 2 is a row for the owner \(class D\)/);
  await refused(['4', ...ok], /test 4 is a live check \(class C\)/);
  await refused(['5', ...ok], /test 5 was never classified by turbo-uat: attest only a row turbo-uat recorded, class A or B/);
  await refused(['6', ...ok], /test 6's issue is not about REQUIREMENTS\.md: what turbo-uat reported \(no writeCsv in src\/\) does not name it; attest is for an issue in that file/);
  // review of round 2 (G-5): a pending row with a retest line is judged by the issue it records
  await refused(['8', ...ok], /test 8's recorded issue is not about REQUIREMENTS\.md: its retest line \(gap round 1: was an issue: no writeCsv in src\/\) does not name it; attest is for an issue in that file/);
  await refused(['9', ...ok], /no test 9 in the UAT file/);
  // the lane: stopped at its uat step, nothing else
  // a lane waiting for the owner is no stop: an answer wakes its session
  for (const status of ['running', 'paused-context', 'ready', 'done', 'needs-owner']) {
    writeLaneStatus(l.p.root, '3', status, { reason: 'x' });
    await refused(['1', ...ok], new RegExp(`phase 3's lane is ${status}: attest only while it stands stopped at its uat step \\(turbo-run status\\)`));
  }
  fs.rmSync(path.join(runDir(l.p.root), 'p3.json'), { force: true });
  await refused(['1', ...ok], /phase 3's lane is without a recorded stop: attest only while it stands stopped at its uat step/);
  writeLaneStatus(l.p.root, '3', 'failed', { reason: 'the tests are red' });
  writeJsonAtomic(buildStateFile(runDir(l.p.root), '3'), { phase: '3', step: 'tests', steps: {} });
  await refused(['1', ...ok], /phase 3's lane stands stopped at its tests step, not at uat/);
  writeJsonAtomic(buildStateFile(runDir(l.p.root), '3'), { phase: '3', step: 'uat', steps: { uat: { state: 'running' } } });
  writeJsonAtomic(runnerFile(l.p.root, '3'), { pid: process.pid, token: 'x', startedAt: new Date().toISOString(), beat: new Date().toISOString() });
  await refused(['1', ...ok], /phase 3's build runs \(pid \d+\): attest once it has stopped/);
  fs.rmSync(runnerFile(l.p.root, '3'), { force: true });
  fs.appendFileSync(path.join(l.p.slot, ...UAT_REL.split('/')), '\n');
  const dirty = await l.attest('1', ...ok);
  assert.equal(dirty.code, 1);
  assert.match(dirty.last, /the UAT file .*03-UAT\.md has changes nobody committed in .*: commit or discard them first; nothing was written/);
  assert.equal(l.p.inSlot('rev-parse', 'HEAD'), slotHead);
});

// review of round 2 (G-10): main's copy now is the one the lane takes in at its close; a commit whose work main has since
// lost proves nothing about the phase that merges
test('attest: the attested text must still hold at main\'s head; a commit whose work main has since lost is refused', async (t) => {
  const l = lane(t);
  l.p.writeMain(REQS, DONE);
  const x = l.p.commitMain('docs: define REQ-9, drop REQ-3');
  // a later commit on main takes the work back: REQ-9 gone, the old REQ-3 back
  l.p.writeMain(REQS, STALE);
  const y = l.p.commitMain('docs: revert the requirements');
  const untouched = l.uat();
  const lost = await l.attest('1', '--commit', x, '--file', REQS, '--grep', ADDED);
  assert.equal(lost.code, 1, lost.all);
  assert.match(lost.last, new RegExp(`test 1 is not attested: ${JSON.stringify(ADDED).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is in \\.planning/REQUIREMENTS\\.md at ${x.slice(0, 12)} but no longer at main's head ${y.slice(0, 12)}: main has lost the work since; nothing was written`));
  const back = await l.attest('1', '--commit', x, '--file', REQS, '--grep-absent', GONE);
  assert.equal(back.code, 1, back.all);
  assert.match(back.last, new RegExp(`is gone from \\.planning/REQUIREMENTS\\.md at ${x.slice(0, 12)} but back at main's head ${y.slice(0, 12)}: main has lost the work since`));
  assert.equal(l.uat(), untouched);
  // main moved on, the work kept: the older commit is attested, and the evidence says what main's head holds
  l.p.writeMain(REQS, `${DONE}- [ ] REQ-11 a later requirement\n`);
  const z = l.p.commitMain('docs: the work again, and one more');
  l.p.writeMain('docs/notes.md', 'notes\n');
  l.p.commitMain('docs: notes');
  const ok = await l.attest('1', '--commit', z, '--file', REQS, '--grep', ADDED, '--grep-absent', GONE);
  assert.equal(ok.code, 0, ok.all);
  const ev = /evidence:\n {2}- (\S+) \(sha256 /.exec(l.uat())[1];
  const text = fs.readFileSync(path.join(l.p.root, ...ev.split('/')), 'utf8');
  const head = l.p.inMain('rev-parse', 'HEAD');
  assert.ok(text.includes(`main: main at ${head}`), text);
  assert.ok(text.includes(`$ git grep -n --text -F -e ${JSON.stringify(ADDED)} ${head} -- ${REQS}`), text);
  assert.ok(text.includes(`at main's head ${head.slice(0, 12)}: present`) && text.includes(`at main's head ${head.slice(0, 12)}: absent`), text);
});

// review of round 2 (G-1): a lane that took in main before its UAT ran held main's copy of that time; text it already had
// then is no work of the controller's
test('attest: the before side is the copy the lane last took in from main (its finished integrate), else the commit its job was cut from', async (t) => {
  const l = lane(t);
  l.p.writeMain(REQS, `${STALE}- [ ] REQ-7 an unrelated requirement\n`);
  const m1 = l.p.commitMain('docs: REQ-7 from another phase');
  const r = integrateMain(l.p.slot, '3', { git: l.p.git });
  assert.deepEqual([r.state, r.base], ['merged', m1]);
  l.p.writeMain(REQS, `${DONE}- [ ] REQ-7 an unrelated requirement\n`);
  const fix = l.p.commitMain('docs: define REQ-9, drop REQ-3');
  const untouched = l.uat();
  const old = await l.attest('1', '--commit', fix, '--file', REQS, '--grep', 'REQ-7 an unrelated requirement');
  assert.equal(old.code, 1, old.all);
  assert.match(old.last, new RegExp(`"REQ-7 an unrelated requirement" was already in \\.planning/REQUIREMENTS\\.md at the lane's base ${m1.slice(0, 12)}`));
  assert.equal(l.uat(), untouched);
  const ok = await l.attest('1', '--commit', fix, '--file', REQS, '--grep', ADDED, '--grep-absent', GONE);
  assert.equal(ok.code, 0, ok.all);
  const ev = /evidence:\n {2}- (\S+) \(sha256 /.exec(l.uat())[1];
  assert.ok(fs.readFileSync(path.join(l.p.root, ...ev.split('/')), 'utf8').includes(`base: ${m1} (the commit of main the lane last took in, turbo-run integrate)`));
});

// review of round 2 (G-3): git grep at a commit that lacks the file finds nothing, which read as «absent at the base»:
// every --grep counted as a change
test('attest: a file that did not exist when the lane started is refused: no check can show a change in it', async (t) => {
  const l = lane(t);
  // the lane's job cut from main's first commit, before the planning files existed
  const first = l.p.inMain('rev-list', '--max-parents=0', 'HEAD');
  const rec = slotRecordFile(l.p.slot);
  const r0 = JSON.parse(fs.readFileSync(rec, 'utf8'));
  fs.writeFileSync(rec, JSON.stringify({ ...r0, job: { ...r0.job, base: { ...r0.job.base, sha: first } } }));
  l.p.writeMain(REQS, DONE);
  const fix = l.p.commitMain('docs: define REQ-9');
  const untouched = l.uat();
  const r = await l.attest('1', '--commit', fix, '--file', REQS, '--grep', ADDED);
  assert.equal(r.code, 1, r.all);
  assert.match(r.last, new RegExp(`\\.planning/REQUIREMENTS\\.md did not exist when the lane started \\(${first.slice(0, 12)}, the commit of main the lane's job was cut from\\): attest cannot show a change`));
  assert.equal(l.uat(), untouched);
});

// review of round 2 (G-6): GSD's commit stages the file before git runs the hooks; a hook that refuses left the
// attested row staged though the working file was put back
test('attest: a commit a pre-commit hook refuses leaves nothing behind: the working file, the index and the evidence as they were', async (t) => {
  const l = lane(t);
  l.p.writeMain(REQS, DONE);
  const fix = l.p.commitMain('docs: define REQ-9, drop REQ-3');
  const hooks = path.join(path.dirname(path.dirname(l.p.slot)), 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, 'pre-commit'), '#!/bin/sh\necho "refused by the project\'s hook" >&2\nexit 1\n');
  fs.chmodSync(path.join(hooks, 'pre-commit'), 0o755);
  l.p.inSlot('config', 'core.hooksPath', hooks);
  const before = l.uat();
  const head = l.p.inSlot('rev-parse', 'HEAD');
  const evDir = path.join(runDir(l.p.root), 'evidence', 'p3');
  const r = await l.attest('1', '--commit', fix, '--file', REQS, '--grep', ADDED, '--grep-absent', GONE);
  assert.equal(r.code, 1, r.all);
  assert.equal(l.uat(), before);
  assert.equal(l.p.inSlot('rev-parse', 'HEAD'), head);
  assert.equal(l.p.inSlot('diff', '--cached', '--name-only'), '', 'the attested row is not left staged');
  assert.equal(l.p.inSlot('status', '--porcelain', '--untracked-files=no'), '');
  assert.deepEqual(fs.existsSync(evDir) ? fs.readdirSync(evDir).filter((f) => f.includes('attest')) : [], []);
});

test('attest: a lean lane that failed at its uat step is attested too; a commit GSD\'s policy skips leaves the row written, a commit that fails leaves nothing', async (t) => {
  // the lean path: no build state, the lane's next step uat
  const l = lane(t);
  fs.rmSync(buildStateFile(runDir(l.p.root), '3'), { force: true });
  for (const s of STEPS.slice(0, STEPS.indexOf('uat'))) completeStep(l.p.root, '3', s);
  l.p.writeMain(REQS, DONE);
  const fix = l.p.commitMain('docs: define REQ-9, drop REQ-3');
  const r = await l.attest('1', '--commit', fix, '--file', REQS, '--grep', ADDED, '--grep-absent', GONE);
  assert.equal(r.code, 0, r.all);
  assert.equal(l.row(1).fields.source, 'controller');
  // GSD's commit, its answer as gsd-tools gives it: skipped by its commit_docs policy, or failing
  const m = lane(t);
  m.p.writeMain(REQS, DONE);
  const fix2 = m.p.commitMain('docs: define REQ-9, drop REQ-3');
  const head = m.p.inSlot('rev-parse', 'HEAD');
  const args = { root: m.p.root, phase: '3', test: '1', commit: fix2, file: REQS, present: [ADDED], absent: [GONE], git: m.p.git };
  const skipped = attestRow({ ...args, gsd: () => ({ committed: false, skipped: true, reason: 'skipped_commit_docs_false' }) });
  assert.deepEqual([skipped.committed, skipped.skipped], [null, 'skipped_commit_docs_false']);
  assert.equal(m.row(1).result, 'pass');
  assert.equal(m.p.inSlot('rev-parse', 'HEAD'), head);
  const n = lane(t);
  n.p.writeMain(REQS, DONE);
  const fix3 = n.p.commitMain('docs: define REQ-9, drop REQ-3');
  const before = n.uat();
  const evDir = path.join(runDir(n.p.root), 'evidence', 'p3');
  const had = fs.existsSync(evDir) ? fs.readdirSync(evDir) : [];
  assert.throws(() => attestRow({ ...args, root: n.p.root, commit: fix3, git: n.p.git, gsd: () => { throw new Error('gsd-tools commit failed: a hook refused it'); } }), /a hook refused it/);
  assert.equal(n.uat(), before);
  assert.deepEqual(fs.existsSync(evDir) ? fs.readdirSync(evDir) : [], had);
});

// Hunt of 2026-12-24 (open since a live run on v0.3.2): the stop on untested rows names `uat defer`, which looked for the
// UAT file in the main checkout only
test('uat defer in the main checkout writes and commits the row in the lane\'s slot, only while the lane stands stopped', async (t) => {
  const l = lane(t);
  l.p.writeSlot(UAT_REL, l.uat().replace(/(### 5\. [^\n]+\nexpected: [^\n]+\n)result: \[pending\]/, '$1result: skipped\nreason: no visitor account yet'));
  // the lane's own edit, not committed: never swept into the command's commit
  let r = await l.run(l.p.root, 'defer', '3', '5');
  assert.equal(r.code, 1);
  assert.match(r.last, /has changes nobody committed in /);
  l.p.commitSlot('test(phase-3): row 5 skipped');
  const head = l.p.inSlot('rev-parse', 'HEAD');
  // a build that runs
  const lock = runnerFile(l.p.root, '3');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const now = new Date().toISOString();
  writeJsonAtomic(lock, { pid: process.pid, token: 'x', startedAt: now, beat: now });
  r = await l.run(l.p.root, 'defer', '3', '5');
  assert.equal(r.code, 1);
  assert.match(r.last, /phase 3's build runs \(pid \d+\): defer the rows once it has stopped/);
  fs.rmSync(lock);
  // a lane that works
  writeLaneStatus(l.p.root, '3', 'running', {});
  assert.match((await l.run(l.p.root, 'defer', '3', '5')).last, /phase 3's lane is running: rows are deferred only while it stands stopped/);
  writeLaneStatus(l.p.root, '3', 'failed', { reason: 'items 5 were not tested' });
  assert.equal(l.p.inSlot('rev-parse', 'HEAD'), head, 'every refusal changed nothing');
  r = await l.run(l.p.root, 'defer', '3', '5');
  assert.equal(r.code, 0, r.all);
  assert.match(r.last, /^deferred as follow-ups: 5 \(\.planning\/phases\/03-demo\/03-UAT\.md\) in .+, committed [0-9a-f]{12}; then turbo-run resume 3 --start$/);
  assert.match(String(l.row(5).fields.reason), /^["']?Deferred follow-up\b/i);
  assert.deepEqual(l.p.inSlot('diff', '--name-only', 'HEAD~1', 'HEAD').split('\n'), [UAT_REL]);
  assert.equal(l.p.inSlot('log', '-1', '--format=%s'), 'test(phase-3): UAT rows 5 deferred by the owner (turbo-run uat defer)');
  assert.equal(l.p.inSlot('status', '--porcelain', '--untracked-files=no'), '');
  // again: nothing to do, no commit
  r = await l.run(l.p.root, 'defer', '3', '5');
  assert.deepEqual([r.code, l.p.inSlot('log', '--format=%s', '-1')], [0, 'test(phase-3): UAT rows 5 deferred by the owner (turbo-run uat defer)']);
});

test('attest is for a phase a lane built: with no lane slot holding a job of the phase it refuses, never the main checkout\'s own branch', async (t) => {
  const l = lane(t);
  l.p.writeMain(UAT_REL, l.uat());
  l.p.writeMain(REQS, DONE);
  const fix = l.p.commitMain('docs: define REQ-9; the UAT file in the main checkout too');
  const rec = slotRecordFile(l.p.slot);
  fs.writeFileSync(rec, JSON.stringify({ ...JSON.parse(fs.readFileSync(rec, 'utf8')), job: null }));
  const r = await l.attest('1', '--commit', fix, '--file', REQS, '--grep', ADDED);
  assert.equal(r.code, 1);
  assert.match(r.last, /attest is for a phase a lane built: no lane slot holds a job of phase 3/);
  assert.equal(parseUat(fs.readFileSync(path.join(l.p.root, ...UAT_REL.split('/')), 'utf8')).tests[0].result, 'issue');
  assert.equal(l.p.inMain('log', '-1', '--format=%s'), 'docs: define REQ-9; the UAT file in the main checkout too');
});
