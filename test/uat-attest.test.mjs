import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ISOLATED, gitIn } from './helpers/slots.mjs';
import { laneProject } from './helpers/lane-merge.mjs';
import { runPhaseCommand } from '../lib/cli-phase.mjs';
import { applyUatResults, parseUat, retestRows } from '../lib/uat.mjs';
import { writeLaneStatus } from '../lib/run-status.mjs';
import { runnerFile } from '../lib/build-lane.mjs';
import { writeJsonAtomic } from '../lib/fsx.mjs';
import { slotRecordFile } from '../lib/paths.mjs';

// turbo-run uat attest: a UAT row whose work is an edit of a shared planning file (STATE.md, ROADMAP.md,
// REQUIREMENTS.md: main's copy wins when a lane takes in main, so no lane role can do it) is the controller's. Once the
// work is on the main branch, the controller states a check and turbo runs it, git grep at a commit main holds, and
// records the row passed, source controller, with the check as evidence. Nothing is guessed.
const REQS = '.planning/REQUIREMENTS.md';
const STALE = '# Requirements\n\n- [ ] REQ-1 the report lists every order\n';
const DONE = '# Requirements\n\n- [ ] REQ-1 the report lists every order by its date\n- [ ] REQ-9 the export writes a "CSV" file\n';
const DIR = '.planning/phases/03-demo';
const UAT_REL = `${DIR}/03-UAT.md`;
const ROW = 'Controller: add REQ-9 to .planning/REQUIREMENTS.md and reword REQ-1; the plan leaves this edit to the controller';
const rows = [
  [1, ROW, 'REQ-9 is defined; REQ-1 no longer contradicts the shipped behaviour'],
  [2, 'The owner signs the release notes', 'the release notes are signed'],
  [3, 'The settings page shows the saved value', 'the value is shown'],
  [4, 'The production site lists REQUIREMENTS.md items to the visitors', 'the items are listed'],
  [5, 'The export page lists REQ-9', 'the list shows it'],
];
const uatText = (list) => [
  '---', 'status: testing', 'phase: 03-demo', 'source: [03-VERIFICATION.md]', 'started: 2026-01-01T00:00:00Z', 'updated: 2026-01-01T00:00:00Z', '---', '',
  '## Tests', '',
  ...list.flatMap(([n, name, expected]) => [`### ${n}. ${name}`, `expected: ${expected}`, 'result: [pending]', '']),
  '## Summary', '', `total: ${list.length}`, 'passed: 0', 'issues: 0', `pending: ${list.length}`, 'skipped: 0', 'blocked: 0', '',
  '## Gaps', '',
].join('\n');

// The lane of phase 3 in its slot, with the UAT row recorded as the uat step records it today: turbo-uat searched the
// lane's own copy of REQUIREMENTS.md, the one main had when the lane started, and found an issue. Row 3 passed.
function lane(t) {
  const p = laneProject({ files: { [REQS]: STALE } });
  t.after(() => {
    for (const d of [p.root, path.dirname(path.dirname(p.slot))]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  // the controller's checkout finds the lane's slot where the project's config puts the slots
  p.writeMain('.planning/turbo/config.json', `${JSON.stringify({ max_lanes: 1, lanes: { dir: p.config.lanes.dir } })}\n`);
  p.commitMain('chore: the slots folder');
  const head = p.inSlot('rev-parse', 'HEAD');
  const ev = [{ file: '.planning/turbo/run/evidence/p3/t.txt', sha256: 'ab'.repeat(32) }];
  const recorded = applyUatResults(uatText(rows), [
    { test: 1, result: 'issue', class: 'A', harness: 'static', reported: 'REQ-9 is absent from .planning/REQUIREMENTS.md', severity: 'minor', checks: ['git grep REQ-9 in .planning/REQUIREMENTS.md at HEAD'] },
    { test: 2, result: 'owner', class: 'D' },
    { test: 3, result: 'pass', class: 'A', harness: 'playwright-script', evidence: ev },
  ], { head, phase: '3' });
  p.writeSlot(UAT_REL, recorded);
  p.commitSlot('test(phase-3): UAT');
  const lines = [];
  const run = async (root, ...a) => {
    const code = await runPhaseCommand('uat', a, { root, out: (l) => lines.push(l), err: (l) => lines.push(l), deps: { slotGit: p.git, env: ISOLATED } });
    return { code, last: lines.at(-1), all: lines.join('\n') };
  };
  const uat = () => fs.readFileSync(path.join(p.slot, ...UAT_REL.split('/')), 'utf8');
  const row = (n) => parseUat(uat()).tests.find((x) => x.number === n);
  const attest = (...a) => run(p.root, 'attest', '3', ...a);
  return { p, run, uat, row, attest };
}

test('attest: the controller\'s check of main\'s copy passes the row, source controller, with the check as evidence, committed in the lane', async (t) => {
  const l = lane(t);
  l.p.writeMain(REQS, DONE);
  const fix = l.p.commitMain('docs: define REQ-9 and reword REQ-1');
  const before = l.p.inSlot('rev-parse', 'HEAD');
  const r = await l.attest('1', '--commit', fix, '--file', REQS, '--grep', 'REQ-9 the export writes a "CSV" file', '--grep', 'REQ-1 the report lists every order by its date');
  assert.equal(r.code, 0, r.all);
  const row = l.row(1);
  assert.deepEqual([row.result, row.fields.source, row.fields.class, row.fields.harness, row.fields.main], ['pass', 'controller', 'A', 'static', fix]);
  assert.equal(row.fields.head, before);
  assert.match(row.fields.checks, new RegExp(`^git grep -n -I -F -e "REQ-9 the export writes a \\\\"CSV\\\\" file" ${fix} -- \\.planning/REQUIREMENTS\\.md; git grep -n -I -F -e "REQ-1 the report lists every order by its date" ${fix} -- \\.planning/REQUIREMENTS\\.md$`));
  assert.match(row.fields.attested, /^\d{4}-\d\d-\d\dT[\d:.]+Z by the controller \(turbo-run uat attest\)$/);
  // the evidence: the commit, the file, the patterns, each command and its output with its sha256, when
  const m = /evidence:\n {2}- (\S+) sha256:([0-9a-f]{64})/.exec(l.uat());
  assert.ok(m, l.uat());
  const text = fs.readFileSync(path.join(l.p.root, ...m[1].split('/')), 'utf8');
  for (const s of [`commit: ${fix}`, `file: ${REQS}`, 'expect: present (fixed strings)', `$ git grep -n -I -F -e "REQ-9 the export writes a \\"CSV\\" file" ${fix} -- ${REQS}`, `${fix}:${REQS}:4:- [ ] REQ-9 the export writes a "CSV" file`, 'output sha256: ']) assert.ok(text.includes(s), `${s}\n---\n${text}`);
  // its gap is resolved by the controller; nothing else of the file changed
  assert.match(l.uat(), /- gap_id: G-3-1\n(?: {2}.+\n)* {2}status: resolved\n(?: {2}.+\n)* {2}resolved_by: controller\n/);
  assert.deepEqual(parseUat(l.uat()).tests.map((x) => x.result), ['pass', 'pending', 'pass', 'pending', 'pending']);
  // committed in the lane, that file alone; the lane's tree is clean
  assert.equal(l.p.inSlot('log', '-1', '--format=%s'), `test(phase-3): UAT row 1 attested by the controller: ${REQS} at ${fix.slice(0, 12)} (turbo-run uat attest)`);
  assert.deepEqual(l.p.inSlot('diff', '--name-only', 'HEAD~1', 'HEAD').split('\n'), [UAT_REL]);
  assert.equal(l.p.inSlot('status', '--porcelain', '--untracked-files=no'), '');
  // nothing of turbo-uat's puts it back: the plan has no item for it, a gap round's re-test leaves it, a record is refused
  const plan = JSON.parse((await l.run(l.p.slot, 'plan', '3')).last);
  assert.deepEqual(plan.items.map((i) => i.test).filter((n) => n === 1), []);
  assert.equal(parseUat(retestRows(l.uat(), { round: 2 }).text).tests[0].result, 'pass');
  const res = path.join(l.p.slot, '.planning', 'turbo', 'run', 'r.json');
  fs.mkdirSync(path.dirname(res), { recursive: true });
  fs.writeFileSync(res, JSON.stringify([{ test: 1, result: 'issue', class: 'A', reported: 'x' }]));
  const rec = await l.run(l.p.slot, 'record', '3', '--results', res);
  assert.equal(rec.code, 1);
  assert.match(rec.last, /test 1 already has a result that turbo-uat did not write \(pass\)/);
  // --regex and --absent
  const l2 = lane(t);
  l2.p.writeMain(REQS, DONE);
  const fix2 = l2.p.commitMain('docs: define REQ-9');
  // --absent holds for every pattern: one that is there fails it
  const r2 = await l2.attest('1', '--commit', fix2, '--file', REQS, '--absent', '--grep', 'never moves', '--grep', 'REQ-9');
  assert.equal(r2.code, 1, r2.all);
  const r3 = await l2.attest('1', '--commit', fix2, '--file', REQS, '--absent', '--grep', 'never moves', '--grep', 'a tip');
  assert.equal(r3.code, 0, r3.all);
  assert.match(l2.row(1).fields.checks, /^git grep -n -I -F -e "never moves" [0-9a-f]{40} -- \.planning\/REQUIREMENTS\.md; git grep/);
  const l3 = lane(t);
  l3.p.writeMain(REQS, DONE);
  const fix3 = l3.p.commitMain('docs: define REQ-9');
  const r4 = await l3.attest('1', '--commit', fix3, '--file', REQS, '--regex', '--grep', 'REQ-9 .* "CSV"');
  assert.equal(r4.code, 0, r4.all);
  assert.match(l3.row(1).fields.checks, /^git grep -n -I -E -e "REQ-9 \.\* \\"CSV\\"" /);
});

test('attest: a failing check writes nothing and shows the command; every refusal changes nothing', async (t) => {
  const l = lane(t);
  const stale = l.p.inMain('rev-parse', 'HEAD');
  const untouched = l.uat();
  const slotHead = l.p.inSlot('rev-parse', 'HEAD');
  const same = () => {
    assert.equal(l.uat(), untouched);
    assert.equal(l.p.inSlot('rev-parse', 'HEAD'), slotHead);
  };
  // the work is not on main yet: the check fails, the command is shown
  const miss = await l.attest('1', '--commit', stale, '--file', REQS, '--grep', 'REQ-9');
  assert.equal(miss.code, 1);
  assert.match(miss.all, new RegExp(`\\$ git grep -n -I -F -e REQ-9 ${stale} -- \\.planning/REQUIREMENTS\\.md\\n`));
  assert.match(miss.last, /test 1 is not attested: REQ-9 was not found in \.planning\/REQUIREMENTS\.md at [0-9a-f]{12}; nothing was written/);
  same();
  const found = await l.attest('1', '--commit', stale, '--file', REQS, '--absent', '--grep', 'REQ-1');
  assert.equal(found.code, 1);
  assert.match(found.last, /test 1 is not attested: REQ-1 was found in \.planning\/REQUIREMENTS\.md at [0-9a-f]{12} \(--absent\); nothing was written/);
  same();
  l.p.writeMain(REQS, DONE);
  const fix = l.p.commitMain('docs: define REQ-9');
  const refused = async (args, re, root = l.p.root) => {
    const r = await l.run(root, 'attest', '3', ...args);
    assert.notEqual(r.code, 0, r.all);
    assert.match(r.all, re);
    same();
  };
  const ok = ['--commit', fix, '--file', REQS, '--grep', 'REQ-9'];
  await refused(['1', ...ok], /run turbo-run uat attest from the main checkout, never in a lane's slot/, l.p.slot);
  await refused(['1', '--commit', fix, '--file', 'src/app.js', '--grep', 'x'], /--file must be one of \.planning\/STATE\.md, \.planning\/ROADMAP\.md, \.planning\/REQUIREMENTS\.md/);
  await refused(['1', '--commit', fix, '--file', REQS], /usage: turbo-run uat attest <phase> <row> --commit <sha> --file/);
  await refused(['1', '--commit', 'nope', '--file', REQS, '--grep', 'REQ-9'], /--commit nope is no commit of this checkout/);
  // a commit main does not hold: a side branch of the main checkout
  l.p.inMain('checkout', '-q', '-b', 'side');
  l.p.writeMain(REQS, `${DONE}- [ ] REQ-10 side\n`);
  const side = l.p.commitMain('docs: side');
  l.p.inMain('checkout', '-q', 'main');
  await refused(['1', '--commit', side, '--file', REQS, '--grep', 'REQ-10'], new RegExp(`--commit ${side.slice(0, 12)} is not on the main branch main \\(its head ${fix.slice(0, 12)}\\)`));
  await refused(['3', ...ok], /test 3 is pass, not an issue or pending: only those are attested/);
  await refused(['2', '--commit', fix, '--file', REQS, '--grep', 'REQ-9'], /test 2 is a row for the owner \(class D\)/);
  await refused(['4', ...ok], /test 4 is a live check \(class C\)/);
  await refused(['5', ...ok], /test 5 does not name REQUIREMENTS\.md: attest is for a row whose work is in that file/);
  await refused(['9', ...ok], /no test 9 in the UAT file/);
  // git grep -e takes each line of a pattern as one more alternative: «all must hold» would not hold
  await refused(['1', '--commit', fix, '--file', REQS, '--grep', 'REQ-9\nREQ-1'], /--grep must be one line: git grep reads each line of a pattern as one more alternative/);
  // no lane slot holds the phase: the main checkout is searched, and the refusal says so
  const none = await l.run(l.p.root, 'attest', '7', '1', ...ok);
  assert.equal(none.code, 1);
  assert.match(none.last, /no directory of phase 7 in .+ \(no lane slot holds an active job of phase 7, so the main checkout was searched\)/);
  // the lane works, or its build runs: never under it
  writeLaneStatus(l.p.root, '3', 'running', { reason: 'step uat' });
  await refused(['1', ...ok], /phase 3's lane is running: attest once it has stopped \(turbo-run status\)/);
  writeLaneStatus(l.p.root, '3', 'failed', { reason: 'verification human_needed after UAT' });
  writeJsonAtomic(runnerFile(l.p.root, '3'), { pid: process.pid, token: 'x', startedAt: new Date().toISOString(), beat: new Date().toISOString() });
  await refused(['1', ...ok], /phase 3's build runs \(pid \d+\): attest once it has stopped/);
  fs.rmSync(runnerFile(l.p.root, '3'), { force: true });
  // the lane's UAT file has edits nobody committed: they are never swept into the controller's commit
  fs.appendFileSync(path.join(l.p.slot, ...UAT_REL.split('/')), '\n');
  const dirty = await l.attest('1', ...ok);
  assert.equal(dirty.code, 1);
  assert.match(dirty.last, /the UAT file .*03-UAT\.md has changes nobody committed in .*: commit or discard them first; nothing was written/);
  assert.equal(l.p.inSlot('rev-parse', 'HEAD'), slotHead);
});

test('attest in checkout mode: no lane slot, the phase\'s UAT file in the main checkout itself', async (t) => {
  const l = lane(t);
  l.p.writeMain(UAT_REL, fs.readFileSync(path.join(l.p.slot, ...UAT_REL.split('/')), 'utf8'));
  l.p.writeMain(REQS, DONE);
  const fix = l.p.commitMain('docs: define REQ-9; the phase in this checkout');
  // the slot's job ends: the phase runs in the checkout
  const rec = slotRecordFile(l.p.slot);
  fs.writeFileSync(rec, JSON.stringify({ ...JSON.parse(fs.readFileSync(rec, 'utf8')), job: null }));
  const r = await l.attest('1', '--commit', fix, '--file', REQS, '--grep', 'REQ-9');
  assert.equal(r.code, 0, r.all);
  const row = parseUat(fs.readFileSync(path.join(l.p.root, ...UAT_REL.split('/')), 'utf8')).tests[0];
  assert.deepEqual([row.result, row.fields.source, row.fields.main], ['pass', 'controller', fix]);
  assert.match(l.p.inMain('log', '-1', '--format=%s'), /^test\(phase-3\): UAT row 1 attested by the controller/);
  assert.equal(l.p.inMain('status', '--porcelain', '--untracked-files=no'), '');
  assert.equal(gitIn(l.p.root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
});
