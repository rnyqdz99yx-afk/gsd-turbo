import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildRig } from './helpers/build-fake.mjs';
import { compactPlan } from './helpers/slices.mjs';
import { sandboxTmp } from './helpers/tmp.mjs';
import { adoptRound, openBuild, runStep } from '../lib/build.mjs';
import { readQuestions } from '../lib/questions.mjs';
import { answerQuestion } from '../lib/answers.mjs';
import { writeOwnerStop } from '../lib/autostart.mjs';
import { PYTEST8_SUB_UNIT_QQ, PYTEST_NOSUB_TABLE_Q, PYTEST_SPACE_QQ_CI, PYTEST_STOP_QQ_CI, PYTEST_TEARDOWN_Q, PYTEST_UNIT_Q, PYTEST_UNIT_QQ } from './fixtures/red-runs.mjs';
import { failureSigns } from '../lib/build-queue.mjs';

// Round 3 of #38 (the read of round 2, F1 to F3). A full pytest run is one Python process for every file: the files
// share sys.modules, module globals, the environment and session fixtures, so a test red there only because another
// file ran first passes every time its file runs alone, and that red is the code's. A pytest red that passes alone is
// a flake only when the entry's own full command, run once more (TURBO_FULL=1 turbo-run test-changed), is green and
// did not stop early; red there (the same test or any other), the red goes to its fixer as before. Each test has a
// temp root of its own (sandboxTmp), removed after it.

const REL = '.planning/phases/05-demo';
const LIMIT = { timeout: 5 * 60 * 1000 };
const fixers = (r) => r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer'));

// pytest -q's lines (recorded on pytest 9.2.0 on the read's project: app/state.py holds MODE = "default", tests/test_a.py
// sets it to "strict", tests/test_b.py asserts "default"; the full run is red in test_b, test_b's file alone is green)
const B = 'tests/test_b.py::test_reads_default';
const C = 'tests/test_c.py::test_other';
const SUMMARY = '=========================== short test summary info ===========================';
const STOP = '!!!!!!!!!!!!!!!!!!!!!!!!!! stopping after 1 failures !!!!!!!!!!!!!!!!!!!!!!!!!!';
// a red pytest -q run: each id's short summary line, -x's stop line, pytest's own count of the red ones
const pyRed = (ids, { passed = 1, stop = false, counted = ids.length } = {}) => ({
  code: 1,
  out: [`.${'F'.repeat(ids.length)}`, SUMMARY, ...ids.map((id) => `FAILED ${id} - AssertionError: assert 'strict' ...`), ...(stop ? [STOP] : []), `${counted} failed, ${passed} passed in 0.06s`, ''].join('\n'),
});
const pyGreen = (passed = 2) => ({ code: 0, out: `${'.'.repeat(passed)}\n${passed} passed in 0.01s\n` });
const PY_FILES = {
  'pytest.ini': '[pytest]\n',
  'app/__init__.py': '',
  'app/state.py': 'MODE = "default"\n',
  'tests/test_a.py': 'from app import state\n\n\ndef test_sets_strict():\n    state.MODE = "strict"\n    assert state.MODE == "strict"\n',
  'tests/test_b.py': 'from app import state\n\n\ndef test_reads_default():\n    assert state.MODE == "default"\n',
  'tests/test_c.py': 'def test_other():\n    pass\n',
};

// The pytest first on PATH (<root>/pybin/pytest): a run whose arguments hold `--` is a run alone (turbo-run test-changed
// --only), any other a full run. The n-th run of each kind prints <kind>.<n>.out and exits <kind>.<n>.code, past the
// list <kind>.out and <kind>.code (green); it writes its arguments to <kind>.<n>.args and its count to <kind>.n.
const FAKE_PYTEST = [
  '#!/bin/sh',
  'd=$(dirname "$0")',
  'k=full',
  'for a in "$@"; do [ "$a" = "--" ] && k=alone; done',
  'n=$(( $(cat "$d/$k.n" 2>/dev/null || echo 0) + 1 ))',
  'echo "$n" > "$d/$k.n"',
  'printf \'%s\\n\' "$@" > "$d/$k.$n.args"',
  'f="$d/$k.$n"',
  '[ -f "$f.code" ] || f="$d/$k"',
  'cat "$f.out"',
  'exit "$(cat "$f.code")"',
  '',
].join('\n');
function fakePytest(root, { full = [], alone = [] }) {
  const bin = path.join(root, 'pybin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'pytest'), FAKE_PYTEST);
  fs.chmodSync(path.join(bin, 'pytest'), 0o755);
  for (const [kind, runs] of [['full', full], ['alone', alone]]) {
    runs.forEach((r, i) => {
      fs.writeFileSync(path.join(bin, `${kind}.${i + 1}.out`), r.out);
      fs.writeFileSync(path.join(bin, `${kind}.${i + 1}.code`), String(r.code));
    });
    fs.writeFileSync(path.join(bin, `${kind}.out`), pyGreen().out);
    fs.writeFileSync(path.join(bin, `${kind}.code`), '0');
  }
  const count = (kind) => {
    try {
      return Number(fs.readFileSync(path.join(bin, `${kind}.n`), 'utf8'));
    } catch {
      return 0;
    }
  };
  return { bin, count, args: (kind, n) => fs.readFileSync(path.join(bin, `${kind}.${n}.args`), 'utf8').split('\n').filter(Boolean) };
}

// deps.turbo as a recorder (as test/build-close.test.mjs has it): answers[<first two args>] is { code, out } or a list
// taken in order (then code 0)
function turboRec(answers = {}) {
  const calls = [];
  const fn = async (args, o = {}) => {
    calls.push({ args, o });
    const a = answers[args.slice(0, 2).join(' ')];
    const pick = Array.isArray(a) ? a.shift() : a;
    return pick ?? { code: 0, out: '' };
  };
  return { fn, calls };
}

// Answers every open card of phase 5 with option (2: Stop here) and keeps them in seen.
function answerAll(t, root, option, seen = []) {
  const timer = setInterval(() => {
    try {
      const q = readQuestions(root, '5').find((x) => x.state === 'open' && !seen.some((y) => y.id === x.id));
      if (!q) return;
      answerQuestion({ root, phase: '5', id: q.id, option, by: 'pane', laneRunning: true });
      seen.push(q);
    } catch { /* again */ }
  }, 15);
  t.after(() => clearInterval(timer));
  return seen;
}

// A build of phase 5 in a temp root of its own: one slice 05-01 (src/a.js), test.full `full` (by default the fake
// pytest's `pytest -q`), the project's pytest files committed, the phase base recorded (green unless baseRed says
// otherwise; false: nothing is recorded). turbo: deps.turbo recorded (the tests step's own full run) instead of turbo-run itself. fixes: the
// fixers' work (by default the slice's file changed). -> { r, ctx, py, dir: the build's run directory, sandbox }
async function pyRig(t, { full = [], alone = [], command = 'pytest -q', files = PY_FILES, turbo = null, fixes = [{ files: { 'src/a.js': 'module.exports = () => 2;\n' }, message: 'fix(05): the red test', result: 'fixed' }], baseRed = null } = {}) {
  const sb = sandboxTmp();
  const PATH = process.env.PATH;
  let ctx = null;
  t.after(() => {
    if (ctx) {
      writeOwnerStop(ctx.control);
      ctx.release();
    }
    process.env.PATH = PATH;
    sb.restore();
  });
  const py = fakePytest(sb.dir, { full, alone });
  process.env.PATH = `${py.bin}${path.delimiter}${PATH}`;
  const rec = turbo ? turboRec({ 'test-changed': turbo }) : null;
  const r = await buildRig({
    project: { config: { test: { full: command } } },
    script: { slices: { '05-01': { files: { 'src/a.js': 'module.exports = () => 1;\n' } } }, fixes },
    ...(rec ? { deps: { turbo: rec.fn } } : {}),
  });
  r.write('.gitignore', 'node_modules/\n.claude/\n__pycache__/\n.pytest_cache/\n');
  for (const [f, s] of Object.entries(files)) r.write(f, s);
  r.write(`${REL}/05-01-PLAN.md`, compactPlan({ id: '05-01', files: ['src/a.js'] }));
  r.commit('docs: plans and the pytest project');
  ctx = await openBuild(r.root, '5', { deps: r.deps });
  ctx.state.base = r.git('rev-parse', 'HEAD');
  if (baseRed !== false) ctx.state.baseRed = { sha: ctx.state.base, green: true, tests: [], known: true, why: null, log: null, at: '2026-12-01T00:00:00.000Z', ...baseRed };
  adoptRound(ctx, { round: 0 });
  ctx.save();
  return { r, ctx, py, dir: path.join(ctx.runDir, 'build-p5'), turbo: rec, sandbox: sb.dir };
}
const logs = (dir, re) => fs.readdirSync(dir).filter((f) => re.test(f));
const text = (r) => r.lines.join('\n');

// --- the merge path (aloneGreen) ---------------------------------------------------------------------------------

test('#38 round 3 (F1): a merge\'s pytest red that passes alone and is red again in the full run again is the code\'s: its fixer, no flake', LIMIT, async (t) => {
  const { r, ctx, py, dir } = await pyRig(t, { full: [pyRed([B]), pyRed([B])] });
  assert.equal(await runStep(ctx, 'build'), 'done', text(r));
  assert.deepEqual([py.count('full'), py.count('alone')], [3, 1], 'the merge\'s run, its red file alone, the full run again, the retest after the fixer');
  assert.deepEqual(py.args('alone', 1), ['-q', '--', 'tests/test_b.py']);
  assert.deepEqual(py.args('full', 2), ['-q'], 'the entry\'s own command, whole');
  assert.equal(fixers(r).length, 1);
  assert.equal(ctx.state.flakes, undefined);
  assert.match(text(r), /: the 1 red test after 05-01 passes when run again alone, but not in the full run again \(red: tests\/test_b\.py::test_reads_default\): a full pytest run runs all its files in one process, where one file can turn another's test red, so that red is the code's; the fixer goes on$/m);
  const again = logs(dir, /^tests-full-\d+\.log$/);
  assert.equal(again.length, 1);
  assert.match(fs.readFileSync(path.join(dir, again[0]), 'utf8'), /^\[turbo-test\] full: TURBO_FULL=1$/m);
});

test('#38 round 3 (F1): a full run again red in another test than the one that passed alone: its fixer, no flake', LIMIT, async (t) => {
  const { r, ctx, py } = await pyRig(t, { full: [pyRed([B]), pyRed([C])] });
  assert.equal(await runStep(ctx, 'build'), 'done', text(r));
  assert.deepEqual([py.count('full'), py.count('alone')], [3, 1]);
  assert.equal(fixers(r).length, 1);
  assert.equal(ctx.state.flakes, undefined);
  assert.match(text(r), /: the 1 red test after 05-01 passes when run again alone, but not in the full run again \(red: tests\/test_c\.py::test_other\): /m);
});

test('#38 round 3 (F1): a pytest red that passes alone and in the full run again is a flake: no fixer, the merge green, both runs recorded', LIMIT, async (t) => {
  const { r, ctx, py } = await pyRig(t, { full: [pyRed([B]), pyGreen()] });
  assert.equal(await runStep(ctx, 'build'), 'done', text(r));
  assert.deepEqual([py.count('full'), py.count('alone')], [2, 1]);
  assert.equal(fixers(r).length, 0);
  assert.deepEqual([ctx.state.slices['05-01'].state, ctx.state.slices['05-01'].tests, ctx.state.red], ['merged', 'green', null]);
  const [f] = ctx.state.flakes;
  assert.deepEqual([f.after, f.run, f.tests], ['05-01', 'merge', [B]]);
  assert.match(f.rerun, /tests-rerun-\d+\.log$/);
  assert.match(f.full ?? '', /tests-full-\d+\.log$/);
  assert.match(text(r), /: flake: 1 red test passes when run again alone, and the full run again is green \(tests\/test_b\.py::test_reads_default\): that red was not the code's, no fixer$/m);
});

// pytest.exit(returncode=0) in the full run again (recorded, test/fixtures/red-runs.mjs PYTEST_EXIT_Q): exit 0, but the
// tests after it never ran
test('#38 round 3 (F2): a full run again that exits 0 but stopped early counts nothing: its fixer, no flake', LIMIT, async (t) => {
  const exit0 = { code: 0, out: '.\n1 passed in 0.36s\n!!!!!!!!!!!!!!!!! _pytest.outcomes.Exit: the database is down !!!!!!!!!!!!!!!!!\n' };
  const { r, ctx, py } = await pyRig(t, { full: [pyRed([B]), exit0] });
  assert.equal(await runStep(ctx, 'build'), 'done', text(r));
  assert.deepEqual([py.count('full'), py.count('alone')], [3, 1]);
  assert.equal(fixers(r).length, 1);
  assert.equal(ctx.state.flakes, undefined);
  assert.match(text(r), /: the 1 red test after 05-01 passes when run again alone, but not in the full run again \(it stopped early: _pytest\.outcomes\.Exit: the database is down\): /m);
});

// -x (or --maxfail) from the command or, unseen there, from the configuration's addopts or PYTEST_ADDOPTS: the run
// stopped at its first red, the rest of the suite never ran
test('#38 round 3 (F2): a merge\'s pytest run that stopped early is red as a whole: nothing runs alone, its fixer', LIMIT, async (t) => {
  const { r, ctx, py, dir } = await pyRig(t, { full: [pyRed([B], { stop: true })] });
  assert.equal(await runStep(ctx, 'build'), 'done', text(r));
  assert.deepEqual([py.count('full'), py.count('alone')], [2, 0], 'the merge\'s run and the retest after the fixer');
  assert.deepEqual(logs(dir, /^tests-rerun-/), []);
  assert.equal(fixers(r).length, 1);
  assert.equal(ctx.state.flakes, undefined);
  // round 4 (the read of round 3, findings 7 and 4): the log says why nothing ran alone, and the fixer is told the run is
  // red as a whole and why, not that its named test is the slice's and the rest was red before the phase
  const why = 'pytest stopped early (stopping after 1 failures): the tests after the stop did not run';
  assert.match(text(r), new RegExp(`: the red after 05-01 is not run again alone: its run is red as a whole \\(${why.replace(/[()]/g, '\\$&')}\\)$`, 'm'));
  const [fixer] = fixers(r);
  assert.ok(fixer.stdin.includes(`The test run after the merge of slice 05-01 is red as a whole (${why})`), fixer.stdin);
  assert.ok(!fixer.stdin.includes('were red before this phase: leave them alone'), fixer.stdin);
});

// pytest counts two red tests; the line of the one under «my tests/» names no node id the readers take
test('#38 round 3 (F3): a merge\'s pytest run that counts more red tests than its lines name is red as a whole: nothing runs alone, its fixer', LIMIT, async (t) => {
  const { r, ctx, py, dir } = await pyRig(t, { full: [pyRed(['my tests/test_sp.py::test_space', B])] });
  assert.equal(await runStep(ctx, 'build'), 'done', text(r));
  assert.deepEqual([py.count('full'), py.count('alone')], [2, 0]);
  assert.deepEqual(logs(dir, /^tests-rerun-/), []);
  assert.equal(fixers(r).length, 1);
  assert.equal(ctx.state.flakes, undefined);
});

// #74: the phase base is asked for a red test's file alone. A pytest test red alone there may be green among the others, so the entry's
// own command decides, once; green alone it is not kept as red before the phase, as before (build.flake_rerun), and nothing runs whole.
test('#74: a pytest red whose file is green alone at the phase base has no whole run there', LIMIT, async (t) => {
  const { r, ctx, py, dir } = await pyRig(t, { full: [pyRed([B]), pyRed([B])], baseRed: false });
  assert.equal(await runStep(ctx, 'build'), 'done', text(r));
  assert.deepEqual([py.count('full'), py.count('alone')], [3, 2], 'the merge, the full run again, the retest; the base and the red file, alone each');
  assert.deepEqual([fixers(r).length, ctx.state.baseRed.green, Object.keys(ctx.state.baseRed.files), ctx.state.baseRed.entries], [1, true, ['tests/test_b.py'], {}]);
  assert.deepEqual(logs(dir, /^tests-base-/).map((f) => /^tests-base-[0-9a-f]{7}-\d+\.log$/.test(f)), [true]);
});

test('#74: a pytest red that is red alone at the phase base: its whole run decides; green there it is the phase\'s, red there it is excused', LIMIT, async (t) => {
  const red = pyRed([B], { passed: 0 });
  const own = await pyRig(t, { full: [pyRed([B]), pyGreen()], alone: [red, red, red], baseRed: false });
  assert.equal(await runStep(own.ctx, 'build'), 'done', text(own.r));
  assert.deepEqual([own.py.count('full'), own.py.count('alone'), fixers(own.r).length], [3, 3, 1], text(own.r));
  assert.deepEqual([own.ctx.state.baseRed.tests, own.ctx.state.baseRed.files, Object.keys(own.ctx.state.baseRed.entries)], [[], {}, ['']]);
  assert.match(text(own.r), /run once, to tell what was red before this phase: every test, since pytest runs all its files in one process, where tests\/test_b\.py::test_reads_default may go another way than alone$/m);

  const old = await pyRig(t, { full: [pyRed([B]), pyRed([B])], alone: [red, red, red], baseRed: false });
  assert.equal(await runStep(old.ctx, 'build'), 'done', text(old.r));
  assert.deepEqual([old.py.count('full'), old.py.count('alone'), fixers(old.r).length, old.ctx.state.slices['05-01'].tests], [2, 3, 0, 'green'], text(old.r));
  assert.deepEqual(old.ctx.state.baseRed.tests, [B]);
});

test('#74: with build.flake_rerun off no run alone tells of a pytest red: the whole run at the phase base, at once', LIMIT, async (t) => {
  const { r, ctx, py } = await pyRig(t, { full: [pyRed([B]), pyRed([B])], baseRed: false });
  ctx.settings.flakeRerun = false;
  assert.equal(await runStep(ctx, 'build'), 'done', text(r));
  assert.deepEqual([py.count('full'), py.count('alone'), fixers(r).length, ctx.state.slices['05-01'].tests], [2, 0, 0, 'green'], text(r));
});

test('#38 round 3: a pytest red that stays red alone goes to its fixer as before, with no full run again', LIMIT, async (t) => {
  const { r, ctx, py } = await pyRig(t, { full: [pyRed([B])], alone: [pyRed([B], { passed: 0 })] });
  assert.equal(await runStep(ctx, 'build'), 'done', text(r));
  assert.deepEqual([py.count('full'), py.count('alone')], [2, 1], 'the merge\'s run, its file alone, the retest after the fixer');
  assert.equal(fixers(r).length, 1);
  assert.match(text(r), /: the 1 red test after 05-01 stays red when run again alone$/m);
});

// a part of the red tests green alone: for a test pytest named that says nothing (one process runs all its files), so it
// stays with the red ones
test('a pytest red that passes alone beside one that stays red stays with it: the fixer gets both, no flake', LIMIT, async (t) => {
  const alone = pyRed([B], { passed: 1 });
  const { r, ctx } = await pyRig(t, { full: [pyRed([B, C])], alone: [{ ...alone, out: `${C} PASSED\n${alone.out}` }] });
  assert.equal(await runStep(ctx, 'build'), 'done', text(r));
  assert.equal(fixers(r).length, 1);
  for (const id of [B, C]) assert.ok(fixers(r)[0].stdin.includes(id), id);
  assert.equal(ctx.state.flakes, undefined);
  assert.ok(text(r).includes(`the 2 red tests after 05-01 stay red when run again alone (${C} passed alone, which tells nothing of a test in a full pytest run)`), text(r));
});

// --- the tests and close steps' full run (fullTests, redAlone) -----------------------------------------------------

test('#38 round 3 (F1): the full run\'s pytest red that passes alone and is red again in the full run again: its fixer, no flake', LIMIT, async (t) => {
  const { r, ctx, py, turbo } = await pyRig(t, { turbo: [pyRed([B])], full: [pyRed([B])] });
  assert.equal(await runStep(ctx, 'tests'), 'done', text(r));
  assert.deepEqual([py.count('full'), py.count('alone')], [1, 1], 'its file alone, the full run again');
  assert.equal(turbo.calls.filter((c) => c.args[0] === 'test-changed').length, 2, 'the full run, and the full run after the fixer');
  assert.equal(fixers(r).length, 1);
  assert.equal(ctx.state.flakes, undefined);
  assert.match(text(r), /: the 1 red test of the full run passes when run again alone, but not in the full run again \(red: tests\/test_b\.py::test_reads_default\): .*; the fixer goes on$/m);
});

test('#38 round 3 (F1): the full run\'s pytest red that passes alone and in the full run again: a flake, the full run counts green', LIMIT, async (t) => {
  const { r, ctx, py, turbo } = await pyRig(t, { turbo: [pyRed([B])] });
  assert.equal(await runStep(ctx, 'tests'), 'done', text(r));
  assert.deepEqual([py.count('full'), py.count('alone')], [1, 1]);
  assert.equal(turbo.calls.filter((c) => c.args[0] === 'test-changed').length, 1);
  assert.equal(fixers(r).length, 0);
  const [f] = ctx.state.flakes;
  assert.deepEqual([f.after, f.run, f.step, f.tests], [null, 'full', 'tests', [B]]);
  assert.match(f.full ?? '', /tests-full-\d+\.log$/);
  assert.match(text(r), /: flake: 1 red test passes when run again alone, and the full run again is green \(tests\/test_b\.py::test_reads_default\): that red was not the code's, the full run counts green$/m);
});

// (0.13.11) pytest without -v names no test that passed, so two full runs red in different tests cleared nothing, whatever the suite: a
// fixer with nothing to fix, then the card. Its line for a file does tell: a file red in one run and all dots in the other, with as many of
// them. Anything short of that proves nothing, as before. marks: each file's line as pytest prints it.
const pyPlain = (marks, ids) => ({
  code: 1,
  out: ['============================= test session starts =============================', 'collected 4 items', '', ...Object.entries(marks).map(([f, m]) => `tests\\${f}.py ${m}                                                        [ 50%]`), '', SUMMARY, ...ids.map((id) => `FAILED ${id} - AssertionError: assert 1 == 2`), `========================= ${ids.length} failed, 3 passed in 0.06s =========================`, ''].join('\n'),
});
test('pytest without -v: two full runs red in different tests are flakes when each one\'s file is green as a whole in the other run (0.13.11)', LIMIT, async (t) => {
  const { r, ctx, py } = await pyRig(t, { command: 'pytest', full: [pyPlain({ test_a: '.', test_b: '.F', test_c: '.' }, [B]), pyPlain({ test_a: '.', test_b: '..', test_c: 'F' }, [C])] });
  answerAll(t, r.root, 2);
  assert.equal(await runStep(ctx, 'tests'), 'done', text(r));
  assert.deepEqual([py.count('full'), py.count('alone'), fixers(r).length], [2, 2, 0], 'two full runs; the first one\'s red file alone, then the red files of both together');
  assert.deepEqual(py.args('alone', 2), ['--', 'tests/test_b.py', 'tests/test_c.py']);
  assert.deepEqual(ctx.state.flakes.map((f) => f.tests), [[B], [C]]);
  assert.match(text(r), /: flake: no test is red in both full runs: tests\/test_b\.py::test_reads_default in the first one only, tests\/test_c\.py::test_other in the second one only, each green in the other run, /);
});
test('pytest without -v: a file with a test skipped, with another number of tests or not shown proves nothing: the red stands (0.13.11)', LIMIT, async (t) => {
  const first = pyPlain({ test_a: '.', test_b: '.F', test_c: '.' }, [B]);
  for (const [what, one, two] of [
    ['skipped in the second run', first, pyPlain({ test_a: '.', test_b: '.s', test_c: 'F' }, [C])],
    ['one test fewer in the second run', first, pyPlain({ test_a: '.', test_b: '.', test_c: 'F' }, [C])],
    ['skipped in the first run', pyPlain({ test_a: '.', test_b: '.F', test_c: 's' }, [B]), pyPlain({ test_a: '.', test_b: '..', test_c: 'F' }, [C])],
    ['-q names no file', pyRed([B]), pyRed([C])],
  ]) {
    const { r, ctx, py } = await pyRig(t, { command: 'pytest', full: [one, two], fixes: IDLE });
    const seen = answerAll(t, r.root, 2);
    assert.equal(await runStep(ctx, 'tests'), 'stopped', `${what}\n${text(r)}`);
    assert.deepEqual([py.count('full'), py.count('alone'), fixers(r).length, seen.length, ctx.state.flakes], [2, 1, 1, 1, undefined], what);
    assert.match(text(r), /: one of the two runs shows neither every one of them as passed nor its whole file, with as many tests and none skipped; the fixer goes on$/m, what);
  }
});

// --- round 4 (the read of round 3): healthy runs read as they are; the full run again's limit and judge --------------

const SUB = 'tests/test_sub.py::test_sub';
const BANNER = 'tests/test_banner.py::test_banner';
// finding 1 (the read's r9): pytest 9's subtests, one red subtest in a test red at the phase base; pytest counts both
const subRed = { code: 1, out: ['uuuF.', SUMMARY, `SUBFAILED(i=1) ${SUB} - assert 1 != 1`, `FAILED ${SUB} - contains 1 failed subtest`, '2 failed, 1 passed, 2 subtests passed in 0.06s', ''].join('\n') };
// finding 2 (the read's r8): a test red at the phase base that prints a line between rows of «!» (its captured stdout)
const bannerRed = { code: 1, out: ['F.', '================================== FAILURES ===================================', '---------------------------- Captured stdout call -----------------------------', '!!!!!!!!!! legacy cache is cold !!!!!!!!!!', SUMMARY, `FAILED ${BANNER} - AssertionError: known red`, '1 failed, 1 passed in 0.04s', ''].join('\n') };
const TIMED = { code: 124, out: '..\nturbo: timed out, process tree ended\n' };

// Round 6 (the read of round 5, finding 1; turbo's developer's ruling for 0.11.12), on purpose: round 4 excused this run
// with its test red at the phase base; a run with a red subtest is red as a whole again, since a new red subtest of a
// test already red at the base read the same as the old one
test('#38 round 4 (finding 1), round 6: a merge\'s run red only in a red subtest of a test red at the phase base is red as a whole: its fixer', LIMIT, async (t) => {
  const { r, ctx, py } = await pyRig(t, { full: [subRed], baseRed: { green: false, tests: [SUB], signs: null } });
  assert.equal(await runStep(ctx, 'build'), 'done', text(r));
  assert.deepEqual([py.count('full'), py.count('alone')], [2, 0], 'the merge\'s run, the retest after the fixer');
  assert.equal(fixers(r).length, 1);
  assert.doesNotMatch(text(r), /only tests red at the phase base already failed/);
  assert.match(text(r), /: the red after 05-01 is not run again alone: its run is red as a whole \(pytest counted 2 failed tests and errors, and its output names 1 of them\)$/m);
});

test('#38 round 4 (finding 2): a test red at the phase base that prints a «!!! … !!!» line is no early stop: excused as before, no fixer', LIMIT, async (t) => {
  const { r, ctx, py } = await pyRig(t, { full: [bannerRed], baseRed: { green: false, tests: [BANNER], signs: null } });
  assert.equal(await runStep(ctx, 'build'), 'done', text(r));
  assert.deepEqual([py.count('full'), py.count('alone')], [1, 0]);
  assert.equal(fixers(r).length, 0);
  assert.equal(ctx.state.slices['05-01'].tests, 'green');
});

// finding 3 (the read's Q1x): -qq prints no count; a red under «my tests/» no reader takes, and the named red red at the
// phase base: the merge counted green
test('#38 round 4 (finding 3): under -qq, a red line no reader takes makes the merge\'s run red as a whole: its fixer', LIMIT, async (t) => {
  const qq = { code: 1, out: ['FF.', SUMMARY, 'FAILED my tests/test_sp.py::test_space - assert 0', `FAILED ${C} - AssertionError: red at the base`, ''].join('\n') };
  const { r, ctx, py } = await pyRig(t, { full: [qq], baseRed: { green: false, tests: [C], signs: null } });
  assert.equal(await runStep(ctx, 'build'), 'done', text(r));
  assert.deepEqual([py.count('full'), py.count('alone')], [2, 0], 'the merge\'s run, the retest after the fixer');
  assert.equal(fixers(r).length, 1);
  assert.match(text(r), /: the red after 05-01 is not run again alone: its run is red as a whole \(pytest's short summary names a red test turbo cannot read \(FAILED my tests\/test_sp\.py::test_space - assert 0\)\)$/m);
});

// finding 4: the fixer after the owner's Try again works on the red of the retest, red as a whole for its own reason
test('#38 round 4 (finding 4): after Try again the fixer is told why the retest is red as a whole, not why the run before it was', LIMIT, async (t) => {
  const fix = (n) => ({ files: { 'src/a.js': `module.exports = () => ${n};\n` }, message: `fix(05): try ${n}`, result: 'fixed' });
  const { r, ctx, py } = await pyRig(t, { full: [pyRed([B], { stop: true }), pyRed(['my tests/test_sp.py::test_space', B])], fixes: [fix(2), fix(3)] });
  const seen = answerAll(t, r.root, 1);
  assert.equal(await runStep(ctx, 'build'), 'done', text(r));
  assert.equal(seen.length, 1, 'the card of the retest, answered Try again');
  assert.equal(py.count('full'), 3, 'the merge\'s run, the retest, the retest after the second fixer');
  const [first, second] = fixers(r);
  assert.ok(first.stdin.includes('is red as a whole (pytest stopped early (stopping after 1 failures)'), first.stdin);
  assert.ok(second?.stdin.includes('is red as a whole (pytest counted 2 failed tests and errors, and its output names 1 of them)'), second?.stdin);
});

// (the read's M8 survived) the merge path judges the full run again as it judges its own runs: a red there only in a
// test red at the phase base is set aside, and the flake stands
test('#38 round 4: the merge path\'s full run again sets aside a test red at the phase base: the flake stands', LIMIT, async (t) => {
  const { r, ctx, py } = await pyRig(t, { full: [pyRed([B, C]), pyRed([C])], baseRed: { green: false, tests: [C], signs: null } });
  assert.equal(await runStep(ctx, 'build'), 'done', text(r));
  assert.deepEqual([py.count('full'), py.count('alone')], [2, 1]);
  assert.equal(fixers(r).length, 0);
  assert.deepEqual(ctx.state.flakes?.[0]?.tests, [B]);
});

// (the read's M6 survived) the tests step's full run again runs under the full run's own limit (build.timeout_min,
// 120 by default), not the merge path's 30 minutes; a run the limit ended names it
test('#38 round 4: the tests step\'s full run again runs under build.timeout_min; ended by it, no flake, the limit named', LIMIT, async (t) => {
  const { r, ctx, py } = await pyRig(t, { turbo: [pyRed([B])], full: [TIMED] });
  assert.equal(await runStep(ctx, 'tests'), 'done', text(r));
  assert.deepEqual([py.count('full'), py.count('alone')], [1, 1]);
  assert.equal(fixers(r).length, 1);
  assert.equal(ctx.state.flakes, undefined);
  assert.match(text(r), /: the 1 red test of the full run passes when run again alone, but not in the full run again \(it ran out of time: the limit of 120 min\): /m);
});

// --- round 5 (the read of round 4): a red no line names is never excused ----------------------------------------------

// finding 1: a slice turns a unittest self.subTest red; pytest 9 prints only its SUBFAILED line (recorded,
// test/fixtures/red-runs.mjs PYTEST_UNIT_Q), and the other red, tests/test_c.py::test_other, is red at the phase base.
// Before round 5 the merge counted green: no fixer, the slice green
test('#38 round 5 (finding 1): a merge\'s run red in a unittest subTest beside a test red at the phase base is red as a whole: its fixer, nothing excused', LIMIT, async (t) => {
  const { r, ctx, py } = await pyRig(t, { full: [{ code: 1, out: PYTEST_UNIT_Q }], baseRed: { green: false, tests: [C], signs: null } });
  assert.equal(await runStep(ctx, 'build'), 'done', text(r));
  assert.deepEqual([py.count('full'), py.count('alone')], [2, 0], 'the merge\'s run, the retest after the fixer');
  assert.equal(fixers(r).length, 1);
  assert.doesNotMatch(text(r), /only tests red at the phase base already failed/);
  assert.match(text(r), /: the red after 05-01 is not run again alone: its run is red as a whole \(pytest counted 2 failed tests and errors, and its output names 1 of them\)$/m);
});

// findings 2 and 3: pytest run with CI set (it writes each summary entry's whole message, on lines of its own) and -qq
// (no count): -x stopped the run at a test red at the phase base, so a red after it never ran (recorded,
// PYTEST_STOP_QQ_CI); or a red under «b my tests/» no reader takes stands after a message of two lines, beside two tests
// red at the phase base (PYTEST_SPACE_QQ_CI). Before round 5 either merge counted green
for (const [what, out, base, why] of [
  ['finding 2: -x -qq stopped at a test red at the phase base', PYTEST_STOP_QQ_CI, ['tests/test_a.py::test_a1'], 'pytest stopped early (stopping after 1 failures): the tests after the stop did not run'],
  ['finding 3: -qq names a red no reader takes after a message of two lines', PYTEST_SPACE_QQ_CI, ['a_tests/test_m.py::test_multi', 'c_tests/test_c.py::test_other'], "pytest's short summary names a red test turbo cannot read (FAILED b my tests/test_sp.py::test_space - assert 0)"],
]) {
  test(`#38 round 5 (${what}, CI set): the merge's run is red as a whole: its fixer, nothing excused`, LIMIT, async (t) => {
    const { r, ctx, py } = await pyRig(t, { full: [{ code: 1, out }], baseRed: { green: false, tests: base, signs: null } });
    assert.equal(await runStep(ctx, 'build'), 'done', text(r));
    assert.deepEqual([py.count('full'), py.count('alone')], [2, 0], 'the merge\'s run, the retest after the fixer');
    assert.equal(fixers(r).length, 1);
    assert.doesNotMatch(text(r), /only tests red at the phase base already failed/);
    assert.ok(text(r).includes(`: the red after 05-01 is not run again alone: its run is red as a whole (${why})`), text(r));
  });
}

// --- round 7 (the read of round 6): a red in the old plugin's word, or a second red line of one test, is never excused --

// finding 1 (the read's A1): pytest 8 with pytest-subtests, -qq: a slice turns a unittest self.subTest red beside a test
// red at the phase base; the plugin writes «(i=1) SUBFAIL <id>», no SUBFAILED line and no count (recorded,
// PYTEST8_SUB_UNIT_QQ). Finding 2 (the read's B1 and C1): pytest 9 with -p no:subtests writes one more FAILED line of a
// table test red at the base for the case the slice breaks (PYTEST_NOSUB_TABLE_Q); plain pytest 9 writes an ERROR line
// after the FAILED line of a test red at the base whose fixture's teardown the slice breaks (PYTEST_TEARDOWN_Q). Before
// round 7 each merge counted green: no fixer, the slice green
for (const [what, out, base, line] of [
  ['finding 1: pytest-subtests\' SUBFAIL line under -qq', PYTEST8_SUB_UNIT_QQ, [C], '(i=1) SUBFAIL tests/test_w.py::TestW::test_w - AssertionError: True is not fa...'],
  ['finding 2a: a second FAILED line of a test red at the phase base, -p no:subtests', PYTEST_NOSUB_TABLE_Q, ['tests/test_ut.py::TestTable::test_cases'], 'FAILED tests/test_ut.py::TestTable::test_cases - AssertionError: True is not ...'],
  ['finding 2b: a teardown ERROR line of a test red at the phase base', PYTEST_TEARDOWN_Q, ['tests/test_t.py::test_x'], 'ERROR tests/test_t.py::test_x - RuntimeError: the slice broke the teardown'],
]) {
  test(`#38 round 7 (${what}): the merge's run is red as a whole: its fixer, nothing excused`, LIMIT, async (t) => {
    const { r, ctx, py } = await pyRig(t, { full: [{ code: 1, out }], baseRed: { green: false, tests: base, signs: null } });
    assert.equal(await runStep(ctx, 'build'), 'done', text(r));
    assert.doesNotMatch(text(r), /only tests red at the phase base already failed/);
    assert.deepEqual([py.count('full'), py.count('alone')], [2, 0], 'the merge\'s run, the retest after the fixer');
    assert.equal(fixers(r).length, 1);
    assert.ok(text(r).includes(`: the red after 05-01 is not run again alone: its run is red as a whole (pytest's short summary names a red test turbo cannot read (${line}))`), text(r));
  });
}

// The read of round 6, item 4: round 6's own rule, every SUBFAILED line one turbo cannot read, was pinned only by the
// reader's tests; here under -qq (no count, so nothing else catches it) end to end: the run of round 5's finding 1
// (recorded, PYTEST_UNIT_QQ), a slice that turns a unittest self.subTest red beside a test red at the phase base
test('#38 round 7 (round 6\'s SUBFAILED rule under -qq): a merge\'s run red in a unittest subTest beside a test red at the phase base, no count: red as a whole, its fixer', LIMIT, async (t) => {
  const { r, ctx, py } = await pyRig(t, { full: [{ code: 1, out: PYTEST_UNIT_QQ }], baseRed: { green: false, tests: [C], signs: null } });
  assert.equal(await runStep(ctx, 'build'), 'done', text(r));
  assert.doesNotMatch(text(r), /only tests red at the phase base already failed/);
  assert.deepEqual([py.count('full'), py.count('alone')], [2, 0], 'the merge\'s run, the retest after the fixer');
  assert.equal(fixers(r).length, 1);
  assert.match(text(r), /: the red after 05-01 is not run again alone: its run is red as a whole \(pytest's short summary names a red test turbo cannot read \(SUBFAILED\(i=1\) tests\/test_u\.py::TestUnit::test_unit_sub - AssertionError: 1 =\.\.\.\)\)$/m);
});

// --- a real pytest (skipped where python or pytest is missing) -----------------------------------------------------

// -> { cmd, major } of the first python whose pytest runs, or null
const PY = (() => {
  for (const cmd of process.platform === 'win32' ? ['python'] : ['python3', 'python']) {
    const r = spawnSync(cmd, ['-m', 'pytest', '--version'], { encoding: 'utf8', windowsHide: true });
    if (r.status === 0) return { cmd, major: Number(/pytest (\d+)\./.exec(`${r.stdout}${r.stderr}`)?.[1] ?? 0) };
  }
  return null;
})();
const PYTHON = PY?.cmd ?? null;
const REAL = { ...LIMIT, skip: PYTHON ? false : 'python or pytest is missing' };
// pytest 9 has the subtests fixture built in
const REAL9 = { ...LIMIT, skip: !PYTHON ? 'python or pytest is missing' : PY.major < 9 ? `pytest ${PY.major} has no subtests fixture of its own` : false };
const IDLE = [{ files: {}, result: 'nothing to change' }];
const realFiles = (more = {}) => ({ ...PY_FILES, 'pytest.ini': '[pytest]\npythonpath = .\n', ...more });

test('#38 round 3, real pytest (F1): a red that one file\'s state causes in another passes alone, is red in the full run again, and is no flake', REAL, async (t) => {
  const { r, ctx, dir } = await pyRig(t, { command: `${PYTHON} -m pytest -q`, files: realFiles(), turbo: null, fixes: IDLE });
  // the tests step runs turbo itself here (deps.turbo not faked)
  const seen = answerAll(t, r.root, 2);
  assert.equal(await runStep(ctx, 'tests'), 'stopped', text(r));
  assert.equal(seen.length, 1);
  assert.equal(fixers(r).length, 1);
  assert.equal(ctx.state.flakes, undefined);
  assert.equal(logs(dir, /^tests-rerun-/).length, 1, 'its file ran alone');
  assert.match(fs.readFileSync(path.join(dir, logs(dir, /^tests-rerun-/)[0]), 'utf8'), /^1 passed in /m, 'and passed there');
  assert.match(text(r), /: the 1 red test of the full run passes when run again alone, but not in the full run again \(red: tests\/test_b\.py::test_reads_default\): /m);
});

test('#38 round 3, real pytest (F1): a red of the first run only passes alone and in the full run again: a flake', REAL, async (t) => {
  const { r, ctx } = await pyRig(t, { command: `${PYTHON} -m pytest -q`, files: realFiles(), fixes: IDLE });
  const mark = path.join(path.dirname(r.root), 'ran-once').replace(/\\/g, '/');
  r.write('tests/test_b.py', `import os\n\n\ndef test_reads_default():\n    if not os.path.exists(${JSON.stringify(mark)}):\n        open(${JSON.stringify(mark)}, "w").close()\n        assert False, "red in the first run only"\n`);
  r.commit('test: red once');
  assert.equal(await runStep(ctx, 'tests'), 'done', text(r));
  assert.equal(fixers(r).length, 0);
  const [f] = ctx.state.flakes;
  assert.deepEqual([f.run, f.tests], ['full', [B]]);
  assert.match(f.full ?? '', /tests-full-\d+\.log$/);
});

test('real pytest without -v: two full runs red in different tests are flakes (0.13.11)', REAL, async (t) => {
  const { r, ctx, dir } = await pyRig(t, { command: `${PYTHON} -m pytest`, files: realFiles(), fixes: IDLE });
  const at = path.dirname(r.root).replace(/\\/g, '/');
  // «test_b» is red in its first run (the first full one), «test_c» in its second (the second full one); 90 more tests, so that the
  // line of a file goes on in the next
  const redIn = (name, n) => `import pytest\n\n\ndef test_${name}():\n    f = ${JSON.stringify(`${at}/${name}`)}\n    open(f, "a").write("x")\n    assert len(open(f).read()) != ${n}\n\n\n@pytest.mark.parametrize("n", range(90))\ndef test_more(n):\n    pass\n`;
  r.write('tests/test_b.py', redIn('b', 1));
  r.write('tests/test_c.py', redIn('c', 2));
  r.commit('test: two flaky tests');
  answerAll(t, r.root, 2);
  assert.equal(await runStep(ctx, 'tests'), 'done', text(r));
  assert.deepEqual([fixers(r).length, readQuestions(r.root, '5').length], [0, 0], text(r));
  assert.deepEqual(ctx.state.flakes.map((f) => f.tests), [['tests/test_b.py::test_b'], ['tests/test_c.py::test_c']]);
  assert.match(fs.readFileSync(ctx.state.flakes[0].full, 'utf8'), /^tests[\\/]test_b\.py \.{20,}[^\n]*\n\.{10,}/m, 'a file over two lines');
  assert.equal(logs(dir, /^tests-rerun-/).length, 2);
});

// the read's chain7: -x in the configuration's addopts, unseen in test.full; the first red stops the run, a red after it
// never runs
test('#38 round 3, real pytest (F2): -x from the configuration stops the full run at its first red: red as a whole, nothing runs alone, its fixer', REAL, async (t) => {
  const { r, ctx, dir } = await pyRig(t, { command: `${PYTHON} -m pytest -q`, files: realFiles({ 'pytest.ini': '[pytest]\npythonpath = .\naddopts = -x\n' }), fixes: IDLE });
  const mark = path.join(path.dirname(r.root), 'ran-once').replace(/\\/g, '/');
  r.write('tests/test_a.py', `import os\n\n\ndef test_flaky():\n    if not os.path.exists(${JSON.stringify(mark)}):\n        open(${JSON.stringify(mark)}, "w").close()\n        assert False, "red in the first run only"\n`);
  r.write('tests/test_z.py', 'def test_real():\n    assert 0, "always red"\n');
  r.commit('test: a flaky test, then a red one');
  const seen = answerAll(t, r.root, 2);
  assert.equal(await runStep(ctx, 'tests'), 'stopped', text(r));
  assert.equal(seen.length, 1);
  assert.deepEqual(logs(dir, /^tests-rerun-/), []);
  assert.equal(fixers(r).length, 1);
  assert.equal(ctx.state.flakes, undefined);
});

// the read of round 3, r8: a project whose phase base has a red test that prints a line between rows of «!», a slice
// that does not touch it: the merge's run is red only in it, so it is excused and the merge counts green (before round
// 4 the run read as red as a whole and stopped at a card). Round 6, on purpose: round 4 had a red subtest (the read's
// r9) in this project's base too; a run with a red subtest is red as a whole again (the round-6 tests below), so this
// test keeps only the «!!! … !!!» line
test('#38 round 4, real pytest 9 (finding 2): a base red in a test that prints «!!! … !!!» is excused: the merge counts green', REAL9, async (t) => {
  const files = {
    'pytest.ini': '[pytest]\n',
    'tests/test_banner.py': 'def test_banner():\n    print("!!!!!!!!!! legacy cache is cold !!!!!!!!!!")\n    assert 0, "known red"\n',
    'tests/test_ok.py': 'def test_ok():\n    pass\n',
  };
  const { r, ctx, dir } = await pyRig(t, { command: `${PYTHON} -m pytest -q`, files, fixes: IDLE, baseRed: { green: false, tests: [BANNER], signs: null } });
  const seen = answerAll(t, r.root, 2);
  assert.equal(await runStep(ctx, 'build'), 'done', text(r));
  assert.deepEqual(seen, []);
  assert.equal(fixers(r).length, 0);
  assert.equal(ctx.state.slices['05-01'].tests, 'green');
  const run = fs.readFileSync(path.join(dir, logs(dir, /^tests-[0-9a-f]{7}\.log$/)[0]), 'utf8');
  assert.match(run, /^!+ legacy cache is cold !+\r?$/m, 'the test\'s own line between rows of «!»');
});

// the read of round 4, finding 1 (its end-to-end proof): a slice turns a unittest self.subTest red; the only other red,
// tests/test_c.py::test_other, is red at the phase base. pytest prints the subtest's SUBFAILED line and no FAILED line of
// its test, so the run is red as a whole: the fixer (which changes nothing here), the card, never a green merge
test('#38 round 5, real pytest 9 (finding 1): a unittest subTest the slice turns red beside a test red at the phase base: red as a whole, never a green merge', REAL9, async (t) => {
  const files = {
    'pytest.ini': '[pytest]\n',
    'tests/test_c.py': 'def test_other():\n    assert 0, "red at the base"\n',
    'tests/test_u.py': [
      'import pathlib',
      'import unittest',
      '',
      '',
      'class TestUnit(unittest.TestCase):',
      '    def test_unit_sub(self):',
      '        p = pathlib.Path("src/a.js")',
      '        for i in range(3):',
      '            with self.subTest(i=i):',
      '                # the slice writes «=> 1» into src/a.js: the subtest i=1 goes red',
      '                self.assertFalse(i == 1 and p.exists() and "=> 1" in p.read_text(), "the slice broke this")',
      '',
    ].join('\n'),
    'tests/test_ok.py': 'def test_ok():\n    pass\n',
  };
  const { r, ctx, dir } = await pyRig(t, { command: `${PYTHON} -m pytest -q`, files, fixes: IDLE, baseRed: { green: false, tests: [C], signs: null } });
  const seen = answerAll(t, r.root, 2);
  assert.equal(await runStep(ctx, 'build'), 'stopped', text(r));
  assert.equal(seen.length, 1, 'the card after the fixer, answered Stop here');
  assert.equal(fixers(r).length, 1);
  assert.notEqual(ctx.state.slices['05-01'].tests, 'green');
  assert.doesNotMatch(text(r), /only tests red at the phase base already failed/);
  assert.match(text(r), /: the red after 05-01 is not run again alone: its run is red as a whole \(pytest counted 2 failed tests and errors, and its output names 1 of them\)$/m);
  const run = fs.readFileSync(path.join(dir, logs(dir, /^tests-[0-9a-f]{7}\.log$/)[0]), 'utf8');
  assert.match(run, /^SUBFAILED\(i=1\) tests\/test_u\.py::TestUnit::test_unit_sub /m, 'pytest named the red subtest');
  assert.doesNotMatch(run, /^FAILED tests\/test_u\.py/m, 'and no FAILED line of its test');
});

// Round 6 (the read of round 5, finding 1; turbo's developer's ruling for 0.11.12): a slice breaks a subtest of a test
// already red at the phase base. pytest names that test by its FAILED line before the slice and after it, and its
// failure sign is the same both times, so read beside that FAILED line the new red subtest was excused with the old
// red: the merge counted green, no fixer. A run with a red subtest is red as a whole: the fixer (which changes nothing
// here), the card, never a green merge. The base's red is recorded as turbo records it: the project's pytest -q in the
// base checkout, before the slice, and its failure signs.
function realBase(root, id) {
  const r = spawnSync(PYTHON, ['-m', 'pytest', '-q'], { cwd: root, encoding: 'utf8', windowsHide: true });
  const signs = failureSigns(`${r.stdout}${r.stderr}`, { roots: [root] });
  return { tests: [id], signs: { [id]: signs[id] } };
}
async function subtestAtBase(t, files, id, counted) {
  const { r, ctx, dir } = await pyRig(t, { command: `${PYTHON} -m pytest -q`, files, fixes: IDLE, baseRed: { green: false, tests: [id], signs: null } });
  const base = realBase(r.root, id);
  assert.ok(base.signs[id], 'the base run names the test red at the base');
  Object.assign(ctx.state.baseRed, base);
  ctx.save();
  const seen = answerAll(t, r.root, 2);
  assert.equal(await runStep(ctx, 'build'), 'stopped', text(r));
  assert.equal(seen.length, 1, 'the card after the fixer, answered Stop here');
  assert.equal(fixers(r).length, 1);
  assert.notEqual(ctx.state.slices['05-01'].tests, 'green');
  assert.doesNotMatch(text(r), /only tests red at the phase base already failed/);
  assert.match(text(r), new RegExp(`: the red after 05-01 is not run again alone: its run is red as a whole \\(pytest counted ${counted} failed tests and errors, and its output names 1 of them\\)$`, 'm'));
  const run = fs.readFileSync(path.join(dir, logs(dir, /^tests-[0-9a-f]{7}\.log$/)[0]), 'utf8');
  // the shape the read found: pytest trims the FAILED line's message to the terminal's width, so its failure sign is
  // the same before the slice and after it. With CI or BUILD_NUMBER set pytest writes the message whole («contains 2
  // failed subtests», plural), and the sign may differ: there it is only reported
  const sign = { base: base.signs[id].sig, now: failureSigns(run)[id]?.sig };
  if (['CI', 'BUILD_NUMBER'].some((v) => process.env[v])) t.diagnostic(`on CI: the failure sign at the base ${JSON.stringify(sign.base)}, now ${JSON.stringify(sign.now)}`);
  else assert.equal(sign.now, sign.base, 'the failure sign cannot tell the new red subtest from the old red');
  return run;
}

test('#38 round 6, real pytest 9 (finding 1): a table test on pytest 9\'s subtests fixture, one case red at the phase base, the slice breaks another: red as a whole, never a green merge', REAL9, async (t) => {
  const P = 'tests/integration/test_parser_tables.py::test_short';
  const files = {
    'pytest.ini': '[pytest]\n',
    'tests/integration/test_parser_tables.py': [
      'import pathlib',
      '',
      'CASES = ["a", "b", "c", "d"]',
      '',
      '',
      'def test_short(subtests):',
      '    p = pathlib.Path("src/a.js")',
      '    # the slice writes «=> 1» into src/a.js: case c goes red as well',
      '    broken = p.exists() and "=> 1" in p.read_text()',
      '    for c in CASES:',
      '        with subtests.test(case=c):',
      '            assert c != "a", "known bug in case a"',
      '            assert not (broken and c == "c"), "the slice broke case c"',
      '',
    ].join('\n'),
    'tests/test_ok.py': 'def test_ok():\n    pass\n',
  };
  const run = await subtestAtBase(t, files, P, 3);
  assert.match(run, /^SUBFAILED\(case='c'\) tests\/integration\/test_parser_tables\.py::test_short /m, 'pytest named the new red subtest');
  assert.match(run, /^FAILED tests\/integration\/test_parser_tables\.py::test_short - /m, 'beside its test\'s FAILED line');
});

test('#38 round 6, real pytest 9 (finding 1): a unittest test red by itself at the phase base, the slice breaks one of its self.subTest: red as a whole, never a green merge', REAL9, async (t) => {
  const P = 'tests/test_u.py::TestUnit::test_unit_sub_and_self';
  const files = {
    'pytest.ini': '[pytest]\n',
    'tests/test_u.py': [
      'import pathlib',
      'import unittest',
      '',
      '',
      'class TestUnit(unittest.TestCase):',
      '    def test_unit_sub_and_self(self):',
      '        p = pathlib.Path("src/a.js")',
      '        for i in range(2):',
      '            with self.subTest(i=i):',
      '                # the slice writes «=> 1» into src/a.js: the subtest i=1 goes red',
      '                self.assertFalse(i == 1 and p.exists() and "=> 1" in p.read_text(), "the slice broke this subtest")',
      '        self.assertTrue(False, "red at the base")',
      '',
    ].join('\n'),
    'tests/test_ok.py': 'def test_ok():\n    pass\n',
  };
  const run = await subtestAtBase(t, files, P, 2);
  assert.match(run, /^SUBFAILED\(i=1\) tests\/test_u\.py::TestUnit::test_unit_sub_and_self /m, 'pytest named the new red subtest');
  assert.match(run, /^FAILED tests\/test_u\.py::TestUnit::test_unit_sub_and_self - /m, 'beside its test\'s own FAILED line');
});
