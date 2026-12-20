import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers/tmp.mjs';
import { DOCTOR_LOG_DIR, DOCTOR_WORKTREE, fullTestCheck } from '../lib/doctor-full-test.mjs';
import { logsDir } from '../lib/paths.mjs';

// #42 (point 3): turbo-run doctor --full-test runs test.full once, as a phase's full run gets it, before any run starts.
// Every run here is a stand-in for lib/build-queue.mjs runBaseTests (deps.baseTests): no test of anything runs.
const SHA = 'abc1234def5678abc1234def5678abc1234def56';

function project(config = { test: { full: 'npm test' } }) {
  const root = tmpDir('doctor-full');
  fs.mkdirSync(path.join(root, '.planning', 'turbo'), { recursive: true });
  if (config) fs.writeFileSync(path.join(root, '.planning', 'turbo', 'config.json'), JSON.stringify(config));
  return { root, config: path.join(root, '.planning', 'turbo', 'config.json') };
}

// A run's result as runBaseTests gives it; calls: what each call was given
function rig(result, { alive = false, head = SHA } = {}) {
  const calls = [];
  const said = [];
  let clock = 1_000_000;
  const deps = {
    baseTests: async (root, runDir, phase, opts) => {
      calls.push({ root, runDir, phase, opts });
      clock += 192_000; // the run took 3 min 12 s
      if (result instanceof Error) throw result;
      return { green: false, code: 1, log: null, tests: [], whole: null, leftover: null, signs: {}, line: '', timedOut: null, ...result };
    },
    supervisorAlive: () => alive,
    head: () => head,
    now: () => clock,
    say: (l) => said.push(l),
  };
  return { deps, calls, said };
}

test('green: the run is runBaseTests\' at HEAD in the doctor\'s own worktree, its log under logs/doctor, under build.timeout_min; one ok line', async () => {
  const p = project();
  const log = path.join(logsDir(p.root), 'doctor', 'tests-base-abc1234.log');
  const r = rig({ green: true, code: 0, log });
  const out = await fullTestCheck({ root: p.root, deps: r.deps });
  assert.deepEqual(r.calls, [{ root: p.root, runDir: logsDir(p.root), phase: null, opts: { sha: SHA, timeoutMin: 120, worktree: DOCTOR_WORKTREE, logDir: DOCTOR_LOG_DIR } }]);
  assert.equal(DOCTOR_WORKTREE, 'base-doctor');
  assert.equal(out.ok, true);
  assert.deepEqual(out.lines, [{ name: 'full-test', ok: true, detail: 'green at abc1234: 1 test.full entry ran full in 3 min 12 s' }]);
  assert.deepEqual(out.fullTest, { ran: true, result: 'green', ok: true, detail: out.lines[0].detail, sha: SHA, entries: 1, timeoutMin: 120, seconds: 192, log, code: 0 });
  // said before the run: what runs where, and how long it may take
  assert.deepEqual(r.said, ["full-test: every test.full entry (1) runs full at abc1234, the commit HEAD names (uncommitted changes are not in it), in a worktree as a lane's tests get it; it may take up to 120 min (build.timeout_min)"]);
  // the phase's full run's limit: build.timeout_min as the project sets it; each entry of a list counted
  fs.mkdirSync(path.join(p.root, 'web'));
  fs.writeFileSync(p.config, JSON.stringify({ test: { full: ['npm test', { dir: 'web', command: 'npm test' }] }, build: { timeout_min: 45 } }));
  const r2 = rig({ green: true, code: 0, log });
  const two = await fullTestCheck({ root: p.root, deps: r2.deps });
  assert.equal(r2.calls[0].opts.timeoutMin, 45);
  assert.equal(two.lines[0].detail, 'green at abc1234: 2 test.full entries ran full in 3 min 12 s');
});

test('red in named tests: the count, the first three (each test once), the log, and that a phase\'s full run excuses none of them, with the ways out', async () => {
  const p = project();
  const log = path.join(logsDir(p.root), 'doctor', 'tests-base-abc1234.log');
  const r = rig({ code: 1, log, tests: ['parses', 'test/a.test.js > parses', 'test/b.test.js > reads', 'reads', 'tests/test_c.py::test_c', 'tests/test_d.py::test_d'] });
  const out = await fullTestCheck({ root: p.root, deps: r.deps });
  assert.equal(out.ok, false);
  assert.equal(out.lines.length, 1);
  assert.equal(out.lines[0].ok, false);
  assert.equal(out.lines[0].detail, `red at abc1234 before any phase started: 4 red tests (test/a.test.js > parses; test/b.test.js > reads; tests/test_c.py::test_c; and 1 more); log: ${log}. A phase's full test run at its end (the tests and close steps) excuses none of them: as the tests stand it cannot be green; the ways out: give the tests what they need on this machine (lanes.preflight, lanes.env, lanes.copy) or set a test.full that can be green (${p.config})`);
  assert.deepEqual([out.fullTest.result, out.fullTest.ran, out.fullTest.count, out.fullTest.tests], ['red', true, 4, ['test/a.test.js > parses', 'test/b.test.js > reads', 'tests/test_c.py::test_c', 'tests/test_d.py::test_d']]);
  // one red test is one, in the words for one
  const one = await fullTestCheck({ root: p.root, deps: rig({ code: 1, log, tests: ['test/a.test.js > parses', 'parses'] }).deps });
  assert.equal(one.lines[0].detail, `red at abc1234 before any phase started: 1 red test (test/a.test.js > parses); log: ${log}. A phase's full test run at its end (the tests and close steps) does not excuse it: as the test stands that run cannot be green; the ways out: give the test what it needs on this machine (lanes.preflight, lanes.env, lanes.copy) or set a test.full that can be green (${p.config})`);
});

test('red as a whole: why (wholeRed), no test named, and the same consequence', async () => {
  const p = project();
  const r = rig({ code: 2, log: '/w/app/log', whole: 'the run ended with exit code 2' });
  const out = await fullTestCheck({ root: p.root, deps: r.deps });
  assert.equal(out.ok, false);
  assert.equal(out.lines[0].detail, `red as a whole at abc1234 (the run ended with exit code 2), so no single red test is named; log: /w/app/log. A phase's full test run red like this cannot be green either: read the log, then give the tests what they need on this machine (lanes.preflight, lanes.env, lanes.copy) or set a test.full that can be green (${p.config})`);
  assert.deepEqual([out.fullTest.result, out.fullTest.whole, out.fullTest.tests], ['whole', 'the run ended with exit code 2', undefined]);
});

test('timed out: the limit and its key, the test running then, never red tests or the red-test words', async () => {
  const p = project({ test: { full: 'pytest -v' }, build: { timeout_min: 45 } });
  const r = rig({ code: 124, log: '/w/app/log', whole: 'the run ended with exit code 124', tests: ['tests/test_a.py::test_a'], timedOut: { started: 'tests/test_slow.py::test_wait', min: 45 } });
  const out = await fullTestCheck({ root: p.root, deps: r.deps });
  assert.equal(out.ok, false);
  assert.equal(out.lines[0].detail, `ran out of time at abc1234: the run was ended at its limit of 45 min (build.timeout_min), the limit a phase's full run has; it names no red test; the test running then: tests/test_slow.py::test_wait; log: /w/app/log. Make the run shorter or raise build.timeout_min (${p.config})`);
  assert.deepEqual([out.fullTest.result, out.fullTest.started, out.fullTest.timeoutMin], ['timeout', 'tests/test_slow.py::test_wait', 45]);
  const none = await fullTestCheck({ root: p.root, deps: rig({ code: 124, log: '/w/app/log', whole: 'x', timedOut: { started: null, min: 45 } }).deps });
  assert.match(none.lines[0].detail, /^ran out of time at abc1234: the run was ended at its limit of 45 min \(build\.timeout_min\), the limit a phase's full run has; it names no red test; log: /);
});

test('could not start (exit 127): its line, and nothing said of the tests (an entry before it may have run); not counted as red tests', async () => {
  const p = project({ test: { full: 'vitest run' } });
  const r = rig({ code: 127, log: '/w/app/log', whole: 'the run ended with exit code 127', line: 'bash: line 1: vitest: command not found' });
  const out = await fullTestCheck({ root: p.root, deps: r.deps });
  assert.equal(out.ok, false);
  assert.equal(out.lines[0].detail, 'a command of the run could not start at abc1234 (exit 127: not found; bash: line 1: vitest: command not found); log: /w/app/log. Check that each test.full command runs on this machine as written (through bash -c, with this PATH)');
  assert.equal(out.fullTest.result, 'cannot-start');
  // the run itself could not be spawned: nothing written
  const bare = await fullTestCheck({ root: p.root, deps: rig({ code: 127, log: '/w/app/log', whole: 'x', line: '' }).deps });
  assert.match(bare.lines[0].detail, /^a command of the run could not start at abc1234 \(exit 127: not found\); log: /);
});

test('a run lanes.preflight stopped names the machine, not tests: its words from the log', async () => {
  const p = project();
  const log = path.join(tmpDir('doctor-full-log'), 'tests-base-abc1234.log');
  fs.writeFileSync(log, '[turbo-test] full: TURBO_FULL\n[turbo-test] preflight failed: this machine is not ready for tests: the services they need are not running (the readiness check ended with exit code 1). No test ran.\n');
  const out = await fullTestCheck({ root: p.root, deps: rig({ code: 75, log, whole: 'the run ended with exit code 75' }).deps });
  assert.equal(out.ok, false);
  assert.equal(out.lines[0].detail, `stopped by lanes.preflight at abc1234: this machine is not ready for tests: the services they need are not running (the readiness check ended with exit code 1). No test ran.; no test result; log: ${log}`);
  assert.equal(out.fullTest.result, 'preflight');
  // exit 75 without the line is no stop of the preflight: red as a whole
  fs.writeFileSync(log, 'something else\n');
  assert.equal((await fullTestCheck({ root: p.root, deps: rig({ code: 75, log, whole: 'the run ended with exit code 75' }).deps })).fullTest.result, 'whole');
});

test('nothing to run: no project, no turbo config, no test.full or an empty one: one warn line saying what to set, ok; nothing asked or run', async () => {
  const cases = [
    [null, /^not run: no project \(\.planning directory\) found; run it inside a project whose turbo config sets test\.full$/],
    [project(null).root, /^not run: no turbo config \(.*config\.json\); turbo-run init writes one: set test\.full there to the command that runs every test, then run doctor --full-test again$/],
    [project({ lanes: { mode: 'checkout' } }).root, /^not run: .*config\.json sets no test\.full \(a phase's full run would be the default npm test\); set test\.full to the command that runs every test, then run doctor --full-test again$/],
    [project({ test: { full: null } }).root, /sets no test\.full/],
    [project({ test: { full: '  ' } }).root, /^not run: .*config\.json sets an empty test\.full \(a phase's full run cannot run with it\); set test\.full/],
  ];
  for (const [root, re] of cases) {
    // a supervisor that runs changes nothing here: there is nothing to run anyway
    const r = rig(new Error('no run expected'), { alive: true });
    const out = await fullTestCheck({ root, deps: { ...r.deps, head: () => { throw new Error('no HEAD expected'); } } });
    assert.equal(out.ok, true, String(root));
    assert.equal(out.lines.length, 1);
    assert.deepEqual([out.lines[0].ok, out.lines[0].warn], [true, true]);
    assert.match(out.lines[0].detail, re);
    assert.deepEqual([out.fullTest.ran, out.fullTest.result, out.fullTest.ok], [false, 'skipped', true]);
    assert.deepEqual([r.calls, r.said], [[], []]);
  }
});

test('a live supervisor of this project: not run, one FAIL line that says why; HEAD not even read', async () => {
  const p = project();
  const r = rig({ green: true, code: 0 }, { alive: true });
  const out = await fullTestCheck({ root: p.root, deps: { ...r.deps, head: () => { throw new Error('no HEAD expected'); } } });
  assert.equal(out.ok, false);
  assert.deepEqual(out.lines, [{ name: 'full-test', ok: false, detail: "not run: this project's supervisor is running, and its lanes run their tests now, so a run here would tell nothing; run it again after turbo-run stop, or once the run is over" }]);
  assert.deepEqual([out.fullTest.ran, out.fullTest.result], [false, 'refused']);
  assert.deepEqual(r.calls, []);
});

test('a run that cannot be made: a config error, no commit, a worktree left from before; a leftover after the run is a warn line of its own', async () => {
  const bad = project({ test: { full: [] } });
  const e = await fullTestCheck({ root: bad.root, deps: rig({ green: true }).deps });
  assert.equal(e.ok, false);
  assert.match(e.lines[0].detail, /^could not run: invalid turbo config .*test\.full is an empty list$/);
  assert.equal(e.fullTest.result, 'error');
  const p = project();
  const none = await fullTestCheck({ root: p.root, deps: rig({ green: true }, { head: '' }).deps });
  assert.deepEqual([none.ok, none.lines[0].detail], [false, 'could not run: HEAD names no commit, so there is nothing to check out']);
  const left = await fullTestCheck({ root: p.root, deps: rig(new Error('the base worktree /w/app.turbo/b/base-doctor is left from before and cannot be removed: a link in it cannot be removed: EBUSY')).deps });
  assert.deepEqual([left.ok, left.fullTest.result, left.fullTest.ran], [false, 'error', false]);
  assert.equal(left.lines[0].detail, 'could not run at abc1234: the base worktree /w/app.turbo/b/base-doctor is left from before and cannot be removed: a link in it cannot be removed: EBUSY');
  const after = await fullTestCheck({ root: p.root, deps: rig({ green: true, code: 0, log: '/w/app/log', leftover: '/w/app.turbo/b/base-doctor' }).deps });
  assert.equal(after.ok, true, 'the result stands');
  assert.deepEqual(after.lines.map((l) => [l.ok, l.warn ?? false]), [[true, false], [true, true]]);
  assert.equal(after.lines[1].detail, 'its worktree /w/app.turbo/b/base-doctor could not be removed yet; the next doctor --full-test removes it first');
  assert.equal(after.fullTest.leftover, '/w/app.turbo/b/base-doctor');
});

// Hard rule of #42: doctor() runs inside turbo-run start and stays fast. The run lives in its own file, which neither
// lib/doctor.mjs nor any static import of the bin loads; the bin imports it in its doctor command alone.
test('start never loads the full run: lib/doctor.mjs does not import it, the bin imports it only inside its doctor command', () => {
  const doctorSrc = fs.readFileSync(path.resolve('lib/doctor.mjs'), 'utf8');
  assert.ok(!doctorSrc.includes('doctor-full-test'), 'lib/doctor.mjs never names it');
  const bin = fs.readFileSync(path.resolve('bin/turbo-run.mjs'), 'utf8');
  assert.ok(!/^import .*doctor-full-test/m.test(bin), 'no static import');
  const uses = [...bin.matchAll(/import\('\.\.\/lib\/doctor-full-test\.mjs'\)/g)].map((m) => m.index);
  assert.equal(uses.length, 1, 'one dynamic import');
  const caseAt = bin.indexOf("case 'doctor': {");
  const nextCase = bin.indexOf("case '", caseAt + 1);
  assert.ok(caseAt > 0 && uses[0] > caseAt && uses[0] < nextCase, 'inside case doctor');
});
