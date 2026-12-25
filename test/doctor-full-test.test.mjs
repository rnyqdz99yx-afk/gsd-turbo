import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers/tmp.mjs';
import { DOCTOR_LOG_DIR, DOCTOR_WORKTREE, fullTestCheck } from '../lib/doctor-full-test.mjs';
import { doctorRunFile } from '../lib/build-lane.mjs';
import { locksDir, logsDir } from '../lib/paths.mjs';

// #42 (point 3): turbo-run doctor --full-test runs the build path's phase-base run once at HEAD, before any run starts.
// Every run here is a stand-in for lib/build-queue.mjs runBaseTests (deps.baseTests): no test of anything runs. The real
// run through the bin: test/cli.test.mjs.
const SHA = 'abc1234def5678abc1234def5678abc1234def56';
const DEAD = 2147483644;
const WAYS = (config, one = false) => `give ${one ? 'the test what it needs' : 'the tests what they need'} on this machine (lanes.preflight, lanes.env, lanes.copy) or set a test.full that can be green (${config})`;

function project(config = { test: { full: 'npm test' } }) {
  const root = tmpDir('doctor-full');
  fs.mkdirSync(path.join(root, '.planning', 'turbo'), { recursive: true });
  if (config) fs.writeFileSync(path.join(root, '.planning', 'turbo', 'config.json'), JSON.stringify(config));
  return { root, config: path.join(root, '.planning', 'turbo', 'config.json') };
}

// result: what runBaseTests answers (or an Error it throws); during(opts, rig): what happens while it runs (a child
// spawned, a signal). alive, builds: a value (an Error is thrown), or a function of the rig, asked at each check.
// platform: linux unless a test says otherwise (SIGQUIT there, SIGBREAK on Windows)
function rig(result, { alive = false, builds = [], busy = null, head = SHA, during = null, claimThrows = null, rm = { removed: true, leftover: null, why: null }, platform = 'linux', claimed = null } = {}) {
  const r = { calls: [], said: [], killed: [], removed: 0, released: 0, interrupts: [], handlers: new Map(), registered: [] };
  const value = (v) => {
    const x = typeof v === 'function' ? v(r) : v;
    if (x instanceof Error) throw x;
    return x;
  };
  let clock = 1_000_000;
  r.deps = {
    baseTests: async (root, runDir, phase, opts) => {
      r.calls.push({ root, runDir, phase, opts: { ...opts, onChild: typeof opts.onChild } });
      r.registered.push([...r.handlers.keys()].sort());
      if (during) await during(opts, r);
      clock += 192_000; // the run took 3 min 12 s
      if (result instanceof Error) throw result;
      return { green: false, code: 1, log: null, tests: [], whole: null, leftover: null, signs: {}, line: '', timedOut: null, ...result };
    },
    supervisorAlive: () => value(alive),
    runningBuilds: () => value(builds),
    // claimRunner's release frees once, however often it is called; claimed(rig): what happens as it is taken
    claim: () => {
      if (claimThrows) throw claimThrows;
      claimed?.(r);
      let held = true;
      return busy ? { busy } : { record: { pid: process.pid }, release: () => { if (held) r.released++; held = false; } };
    },
    head: () => (head instanceof Error ? (() => { throw head; })() : head),
    now: () => clock,
    say: (l) => r.said.push(l),
    platform,
    signals: { on: (s, f) => r.handlers.set(s, f), off: (s, f) => { if (r.handlers.get(s) === f) r.handlers.delete(s); } },
    kill: (pid) => r.killed.push(pid),
    removeWorktree: () => { r.removed++; return rm; },
    onInterrupt: (res, code) => r.interrupts.push([res.fullTest.result, code]),
  };
  return r;
}
const LOG = '/w/app/.planning/turbo/logs/doctor/tests-base-abc1234.log';

test('green: runBaseTests as the build calls it for its phase base (alone by build.flake_rerun, build.timeout_min), in the doctor\'s worktree and log folder; the record taken and freed, the signal handlers only during the run', async () => {
  const p = project();
  const r = rig({ green: true, code: 0, log: LOG });
  const out = await fullTestCheck({ root: p.root, deps: r.deps });
  assert.deepEqual(r.calls, [{ root: p.root, runDir: logsDir(p.root), phase: null, opts: { sha: SHA, timeoutMin: 120, alone: true, worktree: DOCTOR_WORKTREE, logDir: DOCTOR_LOG_DIR, onChild: 'function' } }]);
  assert.deepEqual([DOCTOR_WORKTREE, DOCTOR_LOG_DIR], ['base-doctor', 'doctor']);
  assert.equal(out.ok, true);
  assert.deepEqual(out.lines, [{ name: 'full-test', ok: true, detail: 'green at abc1234: 1 test.full entry ran full in 3 min 12 s' }]);
  assert.deepEqual(out.fullTest, { ran: true, result: 'green', ok: true, detail: out.lines[0].detail, sha: SHA, entries: 1, timeoutMin: 120, seconds: 192, log: LOG, code: 0 });
  assert.deepEqual(r.said, ["full-test: every test.full entry (1) runs full at abc1234, the commit HEAD names, in a fresh worktree made as the build path makes its phase-base worktree (node_modules as hard links, lanes.copy copied, the turbo config taken from this checkout as it is now); uncommitted code is not in it; each run may take up to 120 min (build.timeout_min), and red test files run again alone (build.flake_rerun)"]);
  assert.deepEqual(r.registered, [['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGTERM']], 'handlers while the run goes');
  assert.equal(r.handlers.size, 0, 'and none after it');
  assert.equal(r.released, 1);
  // the project's build.timeout_min and build.flake_rerun; each entry of a list counted
  fs.mkdirSync(path.join(p.root, 'web'));
  fs.writeFileSync(p.config, JSON.stringify({ test: { full: ['npm test', { dir: 'web', command: 'npm test' }] }, build: { timeout_min: 45, flake_rerun: false } }));
  const r2 = rig({ green: true, code: 0, log: LOG });
  const two = await fullTestCheck({ root: p.root, deps: r2.deps });
  assert.deepEqual([r2.calls[0].opts.timeoutMin, r2.calls[0].opts.alone], [45, false]);
  assert.equal(two.lines[0].detail, 'green at abc1234: 2 test.full entries ran full in 3 min 12 s');
  assert.ok(!r2.said[0].includes('alone'), r2.said[0]);
});

test('red in tests that stay red: on this commit, before a phase adds anything; what a build and the phase\'s full run make of them, conditionally; the ways out; those green alone counted apart, with no word of a flake', async () => {
  const p = project();
  const r = rig({ code: 1, log: LOG, tests: ['parses', 'test/a.test.js > parses', 'test/b.test.js > reads', 'reads', 'tests/test_c.py::test_c', 'tests/test_d.py::test_d'], alone: { log: '/w/app/alone.log', passed: ['flips', 'test/e.test.js > flips'], why: null } });
  const out = await fullTestCheck({ root: p.root, deps: r.deps });
  assert.equal(out.ok, false);
  assert.deepEqual(out.lines.map((l) => [l.ok, l.warn]), [[false, undefined]]);
  assert.equal(out.lines[0].detail, `red on this commit (abc1234), before a phase adds anything: 4 red tests (test/a.test.js > parses; test/b.test.js > reads; tests/test_c.py::test_c; and 1 more); log: ${LOG}. Besides, 1 test was red in the full run and green when its file ran alone; the run alone: /w/app/alone.log. A build's merges excuse them while they fail the same way, but the phase's full test run at its end excuses none of them: if they are red there too, the phase stops at its tests step; the ways out: ${WAYS(p.config)}`);
  assert.ok(!/cannot be green|before any phase started|flake/.test(out.lines[0].detail));
  assert.deepEqual([out.fullTest.result, out.fullTest.ran, out.fullTest.count, out.fullTest.tests, out.fullTest.greenAlone], ['red', true, 4, ['test/a.test.js > parses', 'test/b.test.js > reads', 'tests/test_c.py::test_c', 'tests/test_d.py::test_d'], ['test/e.test.js > flips']]);
  // one test, in the words for one; files that could not run alone keep every red test
  const one = await fullTestCheck({ root: p.root, deps: rig({ code: 1, log: LOG, tests: ['test/a.test.js > parses', 'parses'], alone: { log: null, passed: [], why: 'the output names no test file' } }).deps });
  assert.equal(one.lines[0].detail, `red on this commit (abc1234), before a phase adds anything: 1 red test (test/a.test.js > parses); log: ${LOG}. The red test files could not run again alone (the output names no test file), so every red test is kept. A build's merges excuse it while it fails the same way, but the phase's full test run at its end does not: if it is red there too, the phase stops at its tests step; the ways out: ${WAYS(p.config, true)}`);
});

test('flaky: red only in tests green when their files ran alone is ok with a warning: the facts, the build\'s rule as it is (pytest only after one more full run), and that no second full run was made', async () => {
  const p = project();
  // runBaseTests drops the tests that passed alone from tests
  const r = rig({ code: 1, log: LOG, tests: [], alone: { log: '/w/app/alone.log', passed: ['flips', 'test/e.test.js > flips', 'test/f.test.js > flops'], why: null } });
  const out = await fullTestCheck({ root: p.root, deps: r.deps });
  assert.equal(out.ok, true);
  assert.deepEqual(out.lines, [{ name: 'full-test', ok: true, warn: true, detail: `red on this commit (abc1234) only in tests green alone: 2 tests were red in the full run and green when their files ran alone (test/e.test.js > flips; test/f.test.js > flops); a build also runs the files of red tests alone, and counts the red as a flake only when every red test passes there and, when one of them is a pytest test, one more full run is green; this check made no second full run; log: ${LOG}; the run alone: /w/app/alone.log` }]);
  assert.deepEqual([out.fullTest.result, out.fullTest.ran, out.fullTest.ok, out.fullTest.greenAlone], ['flaky', true, true, ['test/e.test.js > flips', 'test/f.test.js > flops']]);
});

test('red as a whole: why (wholeRed), no test named, the consequence said conditionally, its line in the JSON facts', async () => {
  const p = project();
  const out = await fullTestCheck({ root: p.root, deps: rig({ code: 2, log: LOG, whole: 'the run ended with exit code 2', line: 'Error: boom' }).deps });
  assert.equal(out.ok, false);
  assert.equal(out.lines[0].detail, `red as a whole on this commit (abc1234): the run ended with exit code 2; no single red test is named; log: ${LOG}. If the phase's full test run at its end is red the same way, the phase stops at its tests step: read the log, then ${WAYS(p.config)}`);
  assert.deepEqual([out.fullTest.result, out.fullTest.ran, out.fullTest.whole, out.fullTest.line, out.fullTest.tests], ['whole', true, 'the run ended with exit code 2', 'Error: boom', undefined]);
});

test('timed out: the build path\'s limit and its key, the test running then, and the tests red until then when the log named some', async () => {
  const p = project({ test: { full: 'pytest -v' }, build: { timeout_min: 45 } });
  const out = await fullTestCheck({ root: p.root, deps: rig({ code: 124, log: LOG, whole: 'the run ended with exit code 124', timedOut: { started: 'tests/test_slow.py::test_wait', min: 45 } }).deps });
  assert.equal(out.ok, false);
  assert.equal(out.lines[0].detail, `ran out of time on this commit (abc1234): the run was ended at the limit of the build path's test runs, 45 min (build.timeout_min); it names no red test; the test running then: tests/test_slow.py::test_wait; log: ${LOG}. Make the run shorter or raise build.timeout_min (${p.config})`);
  assert.deepEqual([out.fullTest.result, out.fullTest.ran, out.fullTest.started, out.fullTest.timeoutMin], ['timeout', true, 'tests/test_slow.py::test_wait', 45]);
  const some = await fullTestCheck({ root: p.root, deps: rig({ code: 124, log: LOG, whole: 'x', tests: ['tests/test_a.py::test_a', 'tests/test_b.py::test_b'], timedOut: { started: null, min: 45 } }).deps });
  assert.match(some.lines[0].detail, /45 min \(build\.timeout_min\); 2 tests were red until then \(tests\/test_a\.py::test_a; tests\/test_b\.py::test_b\); log: /);
  assert.deepEqual([some.fullTest.count, some.fullTest.tests], [2, ['tests/test_a.py::test_a', 'tests/test_b.py::test_b']]);
  // #39: a guard of the run ended it, not the time limit
  const full = await fullTestCheck({ root: p.root, deps: rig({ code: 124, log: LOG, whole: 'x', timedOut: { started: null, min: 45, by: 'memory', asked: '33.1', total: '31.8', free: '0.9' } }).deps });
  assert.equal(full.lines[0].detail, `ran out of memory: the run on this commit (abc1234) was ended, it had asked for 33.1 GB on a machine of 31.8 GB with 0.9 GB free (build.test_memory_pct); it names no red test; log: ${LOG}. That limit is the setting in brackets (${p.config})`);
  assert.deepEqual([full.ok, full.fullTest.result, full.fullTest.ran, full.fullTest.endedBy], [false, 'timeout', true, 'memory']);
  // v0.13.4: no limit ended it, so no setting is named
  const lost = await fullTestCheck({ root: p.root, deps: rig({ code: 124, log: LOG, whole: 'x', timedOut: { started: null, min: 45, by: 'lost' } }).deps });
  assert.equal(lost.lines[0].detail, `lost its processes: Windows ended the run on this commit (abc1234) with what held it together; it names no red test; log: ${LOG}. Nothing in the project does this: run it again`);
});

test('exit 127: a command of the run was not found, the log shows which; no line of the output taken for the cause, nothing said of the tests, ran false', async () => {
  const p = project({ test: { full: ['npm test', { dir: 'web', command: 'vitest run' }] } });
  fs.mkdirSync(path.join(p.root, 'web'));
  const out = await fullTestCheck({ root: p.root, deps: rig({ code: 127, log: LOG, whole: 'the run ended with exit code 127', line: 'not ok 1 - another entry' }).deps });
  assert.equal(out.ok, false);
  assert.equal(out.lines[0].detail, `exit 127 on this commit (abc1234): a command of the run was not found, and the log shows which: ${LOG}; nothing is said about the tests. Check that each test.full command runs on this machine as written (through bash -c, with this PATH)`);
  assert.deepEqual([out.fullTest.result, out.fullTest.ran, out.fullTest.line], ['cannot-start', false, undefined]);
});

test('a run lanes.preflight stopped names the machine, not tests (its words from the log), ran false; exit 75 without its line is red as a whole', async () => {
  const p = project();
  const log = path.join(tmpDir('doctor-full-log'), 'tests-base-abc1234.log');
  fs.writeFileSync(log, '[turbo-test] full: TURBO_FULL\n[turbo-test] preflight failed: this machine is not ready for tests: the services they need are not running (the readiness check ended with exit code 1). No test ran.\n');
  const out = await fullTestCheck({ root: p.root, deps: rig({ code: 75, log, whole: 'the run ended with exit code 75' }).deps });
  assert.equal(out.ok, false);
  assert.equal(out.lines[0].detail, `stopped by lanes.preflight on this commit (abc1234): this machine is not ready for tests: the services they need are not running (the readiness check ended with exit code 1). No test ran.; no test result; log: ${log}`);
  assert.deepEqual([out.fullTest.result, out.fullTest.ran], ['preflight', false]);
  fs.writeFileSync(log, 'something else\n');
  assert.equal((await fullTestCheck({ root: p.root, deps: rig({ code: 75, log, whole: 'the run ended with exit code 75' }).deps })).fullTest.result, 'whole');
});

test('nothing to run: mode unsupported, no project, no turbo config, no test.full or an empty one: one warn line, ok; nothing asked, taken or run', async () => {
  const cases = [
    [project().root, 'unsupported', /^not run: mode unsupported$/],
    [null, 'full', /^not run: no project \(\.planning directory\) found; run it inside a project whose turbo config sets test\.full$/],
    [project(null).root, 'full', /^not run: no turbo config \(.*config\.json\); turbo-run init writes one: set test\.full there to the command that runs every test, then run doctor --full-test again$/],
    [project({ lanes: { mode: 'checkout' } }).root, 'safe', /^not run: .*config\.json sets no test\.full \(a phase's full run would be the default npm test\); set test\.full to the command that runs every test, then run doctor --full-test again$/],
    [project({ test: { full: null } }).root, 'full', /sets no test\.full/],
    [project({ test: { full: '  ' } }).root, 'full', /^not run: .*config\.json sets an empty test\.full \(a phase's full run cannot run with it\); set test\.full/],
  ];
  for (const [root, mode, re] of cases) {
    // a supervisor or a build that runs changes nothing here: there is nothing to run anyway
    const r = rig(new Error('no run expected'), { alive: true, builds: [{ phase: '5', pid: 1 }], head: new Error('no HEAD expected') });
    const out = await fullTestCheck({ root, mode, deps: r.deps });
    assert.equal(out.ok, true, String(root));
    assert.deepEqual(out.lines.map((l) => [l.ok, l.warn]), [[true, true]]);
    assert.match(out.lines[0].detail, re);
    assert.deepEqual([out.fullTest.ran, out.fullTest.result, out.fullTest.ok], [false, 'skipped', true]);
    assert.deepEqual([r.calls, r.said, r.released], [[], [], 0]);
  }
});

test('refused: a live supervisor, a build runner of the project (named by phase), another doctor --full-test holding the record; HEAD not even read', async () => {
  const p = project();
  const refusals = [
    [{ alive: true }, "not run: this project's supervisor is running, and its lanes run their tests now, so a run here would tell nothing; run it again after turbo-run stop, or once the run is over"],
    [{ builds: [{ phase: '5', pid: 4100 }] }, 'not run: the build of phase 5 (pid 4100) runs now and runs its tests, so a run here would tell nothing; run it again once it is over'],
    [{ builds: [{ phase: '5', pid: 4100 }, { phase: '6.1', pid: 4104 }] }, 'not run: the builds of phases 5, 6.1 (pid 4100, 4104) run now and run their tests, so a run here would tell nothing; run it again once they are over'],
    [{ busy: { pid: 4200, startedAt: '2026-12-20T10:00:00.000Z' } }, 'not run: another doctor --full-test of this project runs (pid 4200, since 2026-12-20T10:00:00.000Z); two would share one worktree and one log; run it again once it is over'],
  ];
  for (const [opts, detail] of refusals) {
    const r = rig({ green: true, code: 0 }, { ...opts, head: new Error('no HEAD expected') });
    const out = await fullTestCheck({ root: p.root, deps: r.deps });
    assert.equal(out.ok, false);
    assert.deepEqual(out.lines, [{ name: 'full-test', ok: false, detail }]);
    assert.deepEqual([out.fullTest.ran, out.fullTest.result], [false, 'refused']);
    assert.deepEqual([r.calls, r.released], [[], 0]);
  }
});

test('the record is lib/build-lane.mjs claimRunner\'s rule on locks/doctor-run.json: a live holder refuses, a dead one is taken over, and the run frees it', async () => {
  const p = project();
  const file = doctorRunFile(p.root);
  assert.equal(file, path.join(locksDir(p.root), 'doctor-run.json'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const { claim, ...deps } = rig({ green: true, code: 0, log: LOG }).deps;
  assert.equal(typeof claim, 'function');
  // this process holds it, with a fresh beat
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, token: 'x', startedAt: '2026-12-20T10:00:00.000Z', beat: new Date().toISOString() }));
  const held = await fullTestCheck({ root: p.root, deps });
  assert.deepEqual([held.fullTest.result, held.fullTest.busy.pid], ['refused', process.pid]);
  assert.ok(fs.existsSync(file), 'another holder\'s record stays');
  // a holder whose process is gone does not block
  fs.writeFileSync(file, JSON.stringify({ pid: DEAD, token: 'x', startedAt: '2026-12-20T10:00:00.000Z', beat: new Date().toISOString() }));
  const over = await fullTestCheck({ root: p.root, deps });
  assert.equal(over.fullTest.result, 'green');
  assert.equal(fs.existsSync(file), false, 'freed after the run');
});

test('errors are answers, never throws: the alive checks, the record, HEAD (a git failure in its own words; no commit in the words for it), the run, the config', async () => {
  const p = project();
  const cases = [
    [{ alive: new Error('no control root for this slot\nstack') }, "could not run: whether this project's supervisor runs cannot be told: no control root for this slot"],
    [{ builds: new Error('EACCES: locks') }, 'could not run: whether a build of this project runs cannot be told: EACCES: locks'],
    [{ claimThrows: new Error('the runner record doctor-run.json stayed locked') }, `could not run: its record ${doctorRunFile(p.root)} cannot be taken: the runner record doctor-run.json stayed locked`],
    [{ head: new Error('git rev-parse in /w/app failed: fatal: not a git repository') }, 'could not run: HEAD cannot be read: git rev-parse in /w/app failed: fatal: not a git repository'],
    [{ head: null }, 'could not run: HEAD names no commit, so there is nothing to check out'],
  ];
  for (const [opts, detail] of cases) {
    const r = rig({ green: true, code: 0 }, opts);
    const out = await fullTestCheck({ root: p.root, deps: r.deps });
    assert.deepEqual([out.ok, out.lines[0].detail, out.fullTest.result, out.fullTest.ran], [false, detail, 'error', false]);
    assert.deepEqual(r.calls, []);
  }
  const left = rig(new Error('the base worktree /w/app.turbo/b/base-doctor is left from before and cannot be removed: EBUSY'));
  const thrown = await fullTestCheck({ root: p.root, deps: left.deps });
  assert.deepEqual([thrown.fullTest.result, thrown.lines[0].detail, left.released], ['error', 'could not run at abc1234: the base worktree /w/app.turbo/b/base-doctor is left from before and cannot be removed: EBUSY', 1]);
  const bad = project({ test: { full: [] } });
  const e = await fullTestCheck({ root: bad.root, deps: rig({ green: true }).deps });
  assert.match(e.lines[0].detail, /^could not run: invalid turbo config .*test\.full is an empty list$/);
  assert.equal(e.fullTest.result, 'error');
});

test('a leftover worktree after the run is a warn line of its own; the result stands', async () => {
  const p = project();
  const after = await fullTestCheck({ root: p.root, deps: rig({ green: true, code: 0, log: LOG, leftover: '/w/app.turbo/b/base-doctor' }).deps });
  assert.equal(after.ok, true);
  assert.deepEqual(after.lines.map((l) => [l.ok, l.warn ?? false]), [[true, false], [true, true]]);
  assert.equal(after.lines[1].detail, 'its worktree /w/app.turbo/b/base-doctor could not be removed yet; the next doctor --full-test removes it first');
  assert.equal(after.fullTest.leftover, '/w/app.turbo/b/base-doctor');
});

test('an interruption during the run: one line first, the live test process tree ended, the worktree removed, the record freed, onInterrupt with 130, 143 or 129', async () => {
  const p = project();
  const fire = (signal, children = [{ pid: 4242, exitCode: null, signalCode: null }]) => (opts, r) => {
    // the run alone after it is ended: never killed (pids are reused)
    for (const c of [{ pid: 4243, exitCode: 0, signalCode: null }, ...children]) opts.onChild(c);
    r.handlers.get(signal)();
  };
  const r = rig({ green: true, code: 0, log: LOG }, { during: fire('SIGINT') });
  const out = await fullTestCheck({ root: p.root, deps: r.deps });
  assert.deepEqual(r.killed, [4242]);
  assert.deepEqual([r.removed, r.released], [1, 1]);
  assert.deepEqual(r.interrupts, [['interrupted', 130]]);
  assert.deepEqual([out.ok, out.fullTest.result, out.fullTest.ran], [false, 'interrupted', false]);
  assert.equal(out.lines[0].detail, 'interrupted at abc1234 (SIGINT): the test run was ended; its worktree was removed');
  assert.equal(r.said.at(-1), 'interrupted (SIGINT): ending the test run and removing its worktree…', 'said before the clean-up');
  assert.equal(r.handlers.size, 0);
  // the worktree cannot go: its path, and that the next run removes it
  const t = rig({ green: true, code: 0 }, { during: fire('SIGTERM'), rm: { removed: false, leftover: '/w/app.turbo/b/base-doctor', why: 'EBUSY, 7 tries over 16 s: a process still holds a file in it' } });
  const term = await fullTestCheck({ root: p.root, deps: t.deps });
  assert.deepEqual(t.interrupts, [['interrupted', 143]]);
  assert.equal(term.lines[0].detail, 'interrupted at abc1234 (SIGTERM): the test run was ended; its worktree /w/app.turbo/b/base-doctor could not be removed (EBUSY, 7 tries over 16 s: a process still holds a file in it): the next doctor --full-test removes it first');
  assert.equal(term.fullTest.leftover, '/w/app.turbo/b/base-doctor');
  // a hang-up, when the test run had already gone (its wrapper may have ended its own tree on the same signal): nothing
  // is killed here, so the line says only that it had ended, not that this check ended it
  const h = rig({ green: true, code: 0 }, { during: fire('SIGHUP', []) });
  const hup = await fullTestCheck({ root: p.root, deps: h.deps });
  assert.deepEqual([h.killed, h.interrupts], [[], [['interrupted', 129]]]);
  assert.equal(hup.lines[0].detail, 'interrupted at abc1234 (SIGHUP): the test run had already ended when this check came to end it; its worktree was removed');
});

test('Windows: SIGBREAK too, with 130; the handlers are there from before the record is taken, so a signal then frees it without a worktree to remove', async () => {
  const p = project();
  const w = rig({ green: true, code: 0 }, { platform: 'win32', during: (opts, r) => { opts.onChild({ pid: 4242, exitCode: null, signalCode: null }); r.handlers.get('SIGBREAK')(); } });
  await fullTestCheck({ root: p.root, deps: w.deps });
  assert.deepEqual(w.registered, [['SIGBREAK', 'SIGHUP', 'SIGINT', 'SIGTERM']]);
  assert.deepEqual([w.killed, w.interrupts], [[4242], [['interrupted', 130]]]);
  // a signal as the record is taken: before any test ran, no worktree touched, the record freed, nothing run
  const early = rig({ green: true, code: 0 }, { claimed: (r) => r.handlers.get('SIGINT')() });
  const out = await fullTestCheck({ root: p.root, deps: early.deps });
  assert.deepEqual([out.fullTest.result, out.lines[0].detail], ['interrupted', 'interrupted (SIGINT): before any test ran']);
  assert.deepEqual([early.said, early.removed, early.calls, early.released, early.interrupts], [['interrupted (SIGINT): freeing what this check took…'], 0, [], 1, [['interrupted', 130]]]);
  assert.equal(early.handlers.size, 0);
});

test('a supervisor or a build that started while the run went: a warn line after the result and a meanwhile field; the result and its exit stand', async () => {
  const p = project();
  // nothing runs at the start; once the tests have run, a supervisor and a build do
  const later = (v, none) => (r) => (r.calls.length ? v : none);
  const r = rig({ green: true, code: 0, log: LOG }, { alive: later(true, false), builds: later([{ phase: '5', pid: 4100 }], []) });
  const out = await fullTestCheck({ root: p.root, deps: r.deps });
  assert.equal(out.ok, true);
  assert.deepEqual(out.lines.map((l) => [l.ok, l.warn ?? false]), [[true, false], [true, true]]);
  assert.equal(out.lines[1].detail, "a run started while this check ran (this project's supervisor and the build of phase 5 (pid 4100)): its lanes ran tests at the same time, so run doctor --full-test again when nothing runs");
  assert.deepEqual(out.fullTest.meanwhile, { supervisor: true, builds: [{ phase: '5', pid: 4100 }] });
  // a red run keeps its exit; a check that fails after the run says so in the same place
  const red = await fullTestCheck({ root: p.root, deps: rig({ code: 2, log: LOG, whole: 'the run ended with exit code 2' }, { alive: later(new Error('no control root'), false) }).deps });
  assert.deepEqual([red.ok, red.fullTest.result, red.fullTest.meanwhile], [false, 'whole', { unknown: "whether this project's supervisor runs cannot be told: no control root" }]);
  assert.equal(red.lines[1].detail, "whether this project's supervisor runs cannot be told: no control root; if a run started while this check ran, run doctor --full-test again when nothing runs");
  // nothing started: no line, no field
  const calm = await fullTestCheck({ root: p.root, deps: rig({ green: true, code: 0, log: LOG }).deps });
  assert.deepEqual([calm.lines.length, calm.fullTest.meanwhile], [1, undefined]);
});

// Hard rule of #42: doctor() runs inside turbo-run start and stays fast. Across bin/ and lib/ the module's name appears in
// code (comments aside) only once: in the dynamic import inside the bin's doctor command, whatever its quotes or line
// breaks. The module itself is left out of the scan. Comments: // to the end of a line, and /* … */ within one line (bin
// and lib have no other kind; a glob like 'src/*' in a string must not open one that eats the code after it).
const stripComments = (src) => src.replace(/\/\*[^\n]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
test('start never loads the full run: the module is named in code only by the one dynamic import inside the bin\'s doctor command', () => {
  const files = ['bin', 'lib'].flatMap((d) => fs.readdirSync(path.resolve(d)).filter((f) => f.endsWith('.mjs')).map((f) => path.join(d, f))).filter((f) => !f.endsWith('doctor-full-test.mjs'));
  const hits = [];
  for (const f of files) {
    const code = stripComments(fs.readFileSync(path.resolve(f), 'utf8'));
    for (const m of code.matchAll(/doctor-full-test/g)) hits.push({ f: f.split(path.sep).join('/'), at: m.index, code });
  }
  assert.deepEqual(hits.map((h) => h.f), ['bin/turbo-run.mjs'], 'one place in code');
  const { code, at } = hits[0];
  const imp = /import\s*\(\s*(['"`])\.\.\/lib\/doctor-full-test\.mjs\1\s*\)/.exec(code);
  assert.ok(imp && at > imp.index && at < imp.index + imp[0].length, 'that place is a dynamic import');
  assert.ok(!/^\s*import\s[^(]/m.test(code.slice(Math.max(0, code.lastIndexOf('\n', imp.index)), imp.index)), 'not a static import');
  const caseAt = code.search(/case\s+(['"])doctor\1\s*:/);
  const nextCase = code.slice(caseAt + 1).search(/\n\s*case\s+['"]/) + caseAt + 1;
  assert.ok(caseAt > 0 && imp.index > caseAt && imp.index < nextCase, 'inside the doctor case');
});
