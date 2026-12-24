import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildRig, claudeHome } from './helpers/build-fake.mjs';
import { compactPlan } from './helpers/slices.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { adoptRound, envSign, haltQuestion, openBuild, runStep, setStep } from '../lib/build.mjs';
import { askOwner, laneQuestion, readQuestions } from '../lib/questions.mjs';
import { answerQuestion } from '../lib/answers.mjs';
import { readLaneStatus } from '../lib/run-status.mjs';
import { preflightWords } from '../lib/lane-env.mjs';
import { writeOwnerStop } from '../lib/autostart.mjs';
import { resolveBash } from '../lib/which.mjs';

// #26: a test run lanes.preflight stopped (the services the tests need are down) is a fault of this machine on the
// build path: no fixer, and the card names the machine, never red tests.

const H = claudeHome();
after(() => H.restore());
const REL = '.planning/phases/05-demo';
const WHY = { step: 'check', code: 1, seconds: 1, once: false };
const LINE = `[turbo-test] ${preflightWords('en', WHY, { log: '/w/app/.planning/turbo/logs/preflight.log' })}`;

// Answers the next open cards of phase 5 with these options in turn (1: Try again, 2: Stop here) and keeps them;
// before(i) runs before the i-th answer. Review 2 of 0.11.10 (a child hung 43 minutes on a loaded machine: a readiness
// check that outran its budget asked a card more, and the build waits for an owner by design): a card past the list is
// closed with its last option, Stop here, and kept out of seen, so the step returns and the test fails on what it checks.
function answerNext(t, root, options, seen = [], before = () => {}) {
  const list = [options].flat();
  const extra = [];
  const timer = setInterval(() => {
    try {
      const q = readQuestions(root, '5').find((x) => x.state === 'open' && ![...seen, ...extra].some((y) => y.id === x.id));
      if (!q) return;
      if (seen.length < list.length) {
        before(seen.length);
        answerQuestion({ root, phase: '5', id: q.id, option: list[seen.length], by: 'pane', laneRunning: true });
        seen.push(q);
      } else {
        answerQuestion({ root, phase: '5', id: q.id, option: q.options.length, by: 'pane', laneRunning: true });
        extra.push(q);
      }
    } catch { /* again */ }
  }, 15);
  t.after(() => clearInterval(timer));
  return seen;
}
// Review 2 of 0.11.10: a time limit for every test of this file; the readiness check's budget is 10 s, not 1 s (no test
// here is about the budget, and a loaded machine starts bash slower than 1 s), and a failed check waits that budget out
// (a try every 3 s), so a test that meets the check a few times takes up to a minute.
const LIMIT = { timeout: 5 * 60 * 1000 };
const BUDGET = 10;
// After each test the owner's stop ends a build still waiting (a time limit fails the test but leaves the build's wait
// running, and the file's process with it), then the runner is freed.
const end = (ctx) => {
  writeOwnerStop(ctx.control);
  ctx.release();
};
const MACHINE_STOP = 'phase 5 build stopped at step %s: this machine is not ready for the tests: the services they need are not running, so the test run says nothing about the code';
const MACHINE_Q = {
  en: 'Phase 5: this machine is not ready for the tests: the services they need are not running, so the test run says nothing about the code. What should the build do?',
  ru: 'Фаза 5: этот компьютер не готов к тестам: нужные им службы не работают, поэтому прогон тестов ничего не говорит о коде. Что делать сборке?',
};
const MACHINE_CONTEXT = {
  en: 'It looks like a fault of this machine, not of the code (the services the tests need were not running, so the tests could not pass): Try again fits here.',
  ru: 'Похоже на сбой на этом компьютере, а не на ошибку в коде (нужные тестам службы не работали, поэтому тесты не могли пройти): здесь уместно «Ещё раз».',
};
const fixers = (r) => r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer'));

// (review of 0.11.7: true whether the preflight stopped the run before any test or after a red run)
test('the machine card: the services are down, the run says nothing about the code; plain words in both languages', LIMIT, () => {
  const env = envSign(`[turbo-test] full: no previous full green run\n${LINE}\n`);
  assert.equal(env.en, 'the services the tests need were not running, so the tests could not pass');
  for (const lang of ['en', 'ru']) {
    const facts = { variant: 'machine', whole: false, now: [], line: LINE, env, log: '/w/run/build-p5/tests-retest-1.log', step: 'build' };
    const h = haltQuestion('red', { phase: '5', lang, facts });
    assert.equal(h.question, MACHINE_Q[lang]);
    assert.equal(h.context, MACHINE_CONTEXT[lang]);
    assert.ok(h.details.includes(`first failing line: ${LINE}`), h.details.join('\n'));
    assert.doesNotThrow(() => laneQuestion({ ...h, phase: '5', id: 'ask-1', lang }));
  }
});

// review of 0.11.7: the tests ran and named red tests, then the readiness check failed (exit 75): the card said «no test
// could run» beside «Red tests now: 2» and their list. The machine card lists no red test, in either language.
test('a full run red while the services went down (exit 75 after named red tests): the machine card lists no red test, in both languages', LIMIT, async (t) => {
  for (const lang of ['en', 'ru']) {
    const during = `[turbo-test] ${preflightWords(lang, { ...WHY, once: true }, { where: 'during', log: '/w/app/.planning/turbo/logs/preflight.log' })}`;
    const turbo = async () => ({ code: 75, out: `[turbo-test] full: TURBO_FULL=1\n✖ the cache is warm (3ms)\n✖ the queue drains (5ms)\nℹ fail 2\n${during}\n` });
    const r = await buildRig({ project: { config: { lang } }, deps: { turbo } });
    const ctx = await openBuild(r.root, '5', { deps: r.deps });
    t.after(() => end(ctx));
    ctx.state.base = r.git('rev-parse', 'HEAD');
    ctx.save();
    const seen = answerNext(t, r.root, 2);
    assert.equal(await runStep(ctx, 'tests'), 'stopped', lang);
    assert.equal(fixers(r).length, 0, lang);
    assert.equal(seen[0].question, MACHINE_Q[lang]);
    assert.equal(seen[0].context, MACHINE_CONTEXT[lang]);
    assert.equal(seen[0].details.some((d) => /^red now|the cache is warm|the queue drains/.test(d)), false, seen[0].details.join('\n'));
  }
});

test('the full test run stopped by the preflight: no fixer, the card names the machine', LIMIT, async (t) => {
  const calls = [];
  const turbo = async (args) => {
    calls.push(args);
    return { code: 75, out: `[turbo-test] full: TURBO_FULL=1\n${LINE}\n` };
  };
  const r = await buildRig({ deps: { turbo } });
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => end(ctx));
  ctx.state.base = r.git('rev-parse', 'HEAD');
  ctx.save();
  const seen = answerNext(t, r.root, 2);
  assert.equal(await runStep(ctx, 'tests'), 'stopped');
  assert.equal(fixers(r).length, 0, 'no fixer for a machine fault');
  assert.equal(calls.filter((a) => a[0] === 'test-changed').length, 1);
  assert.match(seen[0].question, /this machine is not ready for the tests/);
  assert.match(seen[0].context, /^It looks like a fault of this machine, not of the code/);
  assert.doesNotMatch(seen[0].context, /Red tests|failed as a whole/);
  assert.equal(readLaneStatus(r.root, '5').reason, MACHINE_STOP.replace('%s', 'tests'), 'the stop says so too');
});

// review of 0.11.7: a project's own test output may hold the preflight's line (turbo's own tests do): with an exit code
// other than PREFLIGHT_FAILED the run is an ordinary red, its fixer and its card as any red's
test('a red full run (exit 1) whose output quotes the preflight\'s line is an ordinary red: a fixer, the red card', LIMIT, async (t) => {
  const turbo = async () => ({ code: 1, out: `[turbo-test] full: TURBO_FULL=1\n✖ the stop line is printed (2ms)\n${LINE}\nℹ fail 1\n` });
  const r = await buildRig({ deps: { turbo } });
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => end(ctx));
  ctx.state.base = r.git('rev-parse', 'HEAD');
  ctx.save();
  const seen = answerNext(t, r.root, 2);
  assert.equal(await runStep(ctx, 'tests'), 'stopped');
  assert.equal(fixers(r).length, 1, 'its fixer ran');
  assert.equal(seen[0].question, 'Phase 5: the tests stay red after one fix. What should the build do?');
  assert.doesNotMatch(seen[0].context, /fault of this machine/);
  assert.equal(readLaneStatus(r.root, '5').reason, 'phase 5 build stopped at step tests: the tests stay red after one fix');
});

// review 2 of 0.11.10: the bash the product runs the check with (resolveBash: on Windows Git Bash, never WSL's launcher,
// whose start can hang), asked once, with a time limit
const hasBash = (() => {
  const { bash } = resolveBash();
  if (!bash) return false;
  try {
    execFileSync(bash, ['-c', 'exit 0'], { stdio: 'ignore', windowsHide: true, timeout: 30000 });
    return true;
  } catch {
    return false;
  }
})();
const spec = (name, expect) => `const test = require('node:test');\nconst assert = require('node:assert');\ntest('${name}', () => assert.equal(require('../src/${name}.js')(), ${expect}));\n`;

test('a merge whose test run the preflight stops: no fixer, the retest runs the preflight again, then the machine card', { ...LIMIT, skip: !hasBash && 'bash not available' }, async (t) => {
  const r = await buildRig({
    project: { config: { lanes: { preflight: { check: 'exit 1', timeout_seconds: BUDGET } } } },
    script: { slices: { '05-01': { files: { 'src/a.js': 'module.exports = () => 1;\n', 'test/a.test.js': spec('a', 1) } } } },
  });
  r.write(`${REL}/05-01-PLAN.md`, compactPlan({ id: '05-01', files: ['src/a.js', 'test/a.test.js'] }));
  r.commit('docs: plans');
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => end(ctx));
  ctx.state.base = r.git('rev-parse', 'HEAD');
  adoptRound(ctx, { round: 0 });
  const seen = answerNext(t, r.root, 2);
  assert.equal(await runStep(ctx, 'build'), 'stopped');
  assert.equal(fixers(r).length, 0, 'no fixer for a machine fault');
  assert.match(seen[0].question, /^Phase 5: this machine is not ready for the tests/);
  assert.doesNotMatch(seen[0].context, /Red tests|failed as a whole/);
  assert.ok(r.lines.some((l) => /stopped at lanes\.preflight, a fault of this machine: no fixer; the tests run again/.test(l)), r.lines.join('\n'));
  // round 4 of #38: a run the preflight stopped says so itself, never «red as a whole» for the run alone it skips
  assert.ok(!r.lines.some((l) => /is not run again alone/.test(l)), r.lines.join('\n'));
  const retest = fs.readFileSync(ctx.state.red.retest, 'utf8');
  assert.match(retest, /^\[turbo-test\] preflight failed: this machine is not ready for the tests/m);
  assert.doesNotMatch(retest, /✔|✖|ℹ tests/, 'no test ran');
  assert.equal(readLaneStatus(r.root, '5').reason, MACHINE_STOP.replace('%s', 'build'));
});

// A build of one slice 05-01 whose test is red (fix: a fixer that makes it green), with lanes.preflight check.
async function oneSlice(t, check, { red = false, config = {}, deps = {} } = {}) {
  const r = await buildRig({
    deps,
    project: { config: { lanes: { preflight: { check, timeout_seconds: BUDGET } }, ...config } },
    script: {
      slices: { '05-01': { files: { 'src/a.js': 'module.exports = () => 1;\n', 'test/a.test.js': spec('a', red ? 2 : 1) } } },
      fixes: [{ files: { 'src/a.js': 'module.exports = () => 2;\n' }, message: 'fix(05): the red test', result: 'fixed' }],
    },
  });
  r.write(`${REL}/05-01-PLAN.md`, compactPlan({ id: '05-01', files: ['src/a.js', 'test/a.test.js'] }));
  r.commit('docs: plans');
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => end(ctx));
  ctx.state.base = r.git('rev-parse', 'HEAD');
  adoptRound(ctx, { round: 0 });
  return { r, ctx };
}

test('Try again at the machine card once the services run: a real red then is worked on as any red (one fixer)', { ...LIMIT, skip: !hasBash && 'bash not available' }, async (t) => {
  const flag = path.join(tmpDir('services'), 'up').replace(/\\/g, '/');
  const { r, ctx } = await oneSlice(t, `test -f "${flag}"`, { red: true });
  const seen = answerNext(t, r.root, [1], [], () => fs.writeFileSync(flag, 'up'));
  assert.equal(await runStep(ctx, 'build'), 'done');
  assert.equal(seen.length, 1);
  assert.match(seen[0].question, /this machine is not ready for the tests/);
  assert.equal(fixers(r).length, 1, 'the real red got its fixer');
  assert.ok(r.lines.some((l) => /the tests ran again after the machine stop and are red/.test(l)), r.lines.join('\n'));
});

test('the retest after the review fixes stopped by the preflight: Try again tests again, never the fixer again', { ...LIMIT, skip: !hasBash && 'bash not available' }, async (t) => {
  // lean off: inside a lean phase's window a full retest is a skip (lib/test-changed.mjs applyLean)
  const { r, ctx } = await oneSlice(t, 'exit 1', { config: { lean: { enabled: false } } });
  setStep(ctx.state, 'review', { phase: 'retest', since: r.git('rev-parse', 'HEAD'), findings: [], fixerResult: '' });
  ctx.save();
  const seen = answerNext(t, r.root, [1, 2]);
  assert.equal(await runStep(ctx, 'review'), 'stopped');
  assert.equal(seen.length, 2, 'Try again ran the tests again, and the preflight stopped them again');
  for (const q of seen) assert.match(q.question, /this machine is not ready for the tests/);
  assert.equal(fixers(r).length, 0);
  assert.equal(readLaneStatus(r.root, '5').reason, MACHINE_STOP.replace('%s', 'review'));
});

// review of 0.11.7: the phase base's run stopped by the preflight twice (both red as a whole, no test named) read as «the
// same red twice» and was kept unknown for the whole phase: no red test was ever excused as a base red again. Such a
// base is a fault of the machine, taken again at the next red run.
test('a phase base the preflight stops twice keeps no list and is taken again at the next red run', LIMIT, async (t) => {
  const stopLog = path.join(tmpDir('base-stop'), 'tests-base.log');
  fs.writeFileSync(stopLog, `[turbo-test] full: TURBO_FULL=1\n${LINE}\n`);
  let calls = 0;
  const baseTests = async () => {
    calls++;
    return { green: false, code: 75, log: stopLog, tests: [], whole: 'the run ended with exit code 75', leftover: null };
  };
  // lean off: inside a lean phase's window a full retest is a skip; no run alone: one judge per retest
  const r = await buildRig({ project: { config: { lean: { enabled: false }, build: { flake_rerun: false } } }, deps: { baseTests } });
  r.write('test/old.test.js', "const test = require('node:test');\nconst assert = require('node:assert');\ntest('old is red', () => assert.equal(1, 2));\n");
  r.commit('test: a red test');
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => end(ctx));
  ctx.state.base = r.git('rev-parse', 'HEAD');
  // (v0.13.2: the fixer that works on a red by itself first has had its turn: one retest per step)
  setStep(ctx.state, 'review', { phase: 'retest', since: r.git('rev-parse', 'HEAD'), findings: [], fixerResult: '', redTried: true });
  ctx.save();
  answerNext(t, r.root, [2, 2]);
  assert.equal(await runStep(ctx, 'review'), 'stopped');
  assert.equal(calls, 2, 'the base ran twice');
  assert.deepEqual([ctx.state.baseRed.known, ctx.state.baseRed.fault], [false, true]);
  assert.ok(r.lines.some((l) => /the tests at the phase base failed on a fault of this machine again \(.*\), stopped by lanes\.preflight: no list of tests red before this phase is kept yet/.test(l)), r.lines.join('\n'));
  // the next red run takes the base again
  assert.equal(await runStep(ctx, 'review'), 'stopped');
  assert.equal(calls, 4, 'the base was taken again');
});

// review of 0.11.7: a build that goes on after a stop while the machine card of the retest after the review fixes was
// open takes that card's answer first; its Stop here named the red tests («stay red after one fix») in the lane status
test('Stop here on the machine card a resumed build waits for: the lane status names the machine', LIMIT, async (t) => {
  const r = await buildRig({});
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => end(ctx));
  ctx.state.base = r.git('rev-parse', 'HEAD');
  const card = askOwner(r.root, '5', haltQuestion('red', { phase: '5', lang: 'en', facts: { variant: 'machine', whole: false, now: [], line: LINE, step: 'review' } }), { lang: 'en', keepRunning: true }).question;
  setStep(ctx.state, 'review', { state: 'owner', halt: 'red', question: card.id, machineStop: true, phase: 'retest', since: r.git('rev-parse', 'HEAD'), findings: [], fixerResult: '' });
  ctx.save();
  answerQuestion({ root: r.root, phase: '5', id: card.id, option: 2, by: 'pane', laneRunning: true });
  assert.equal(await runStep(ctx, 'review'), 'stopped');
  assert.deepEqual(readQuestions(r.root, '5').filter((q) => q.id !== card.id), [], 'no card more');
  assert.equal(readLaneStatus(r.root, '5').reason, MACHINE_STOP.replace('%s', 'review'));
});

// review of 0.11.7: the retest ran and named its red test, and the services went down during it (the readiness check
// after the red run failed, exit 75): the machine card, with no red test on it
test('the retest after the review fixes red while the services went down: the machine card lists no red test', { ...LIMIT, skip: !hasBash && 'bash not available' }, async (t) => {
  const flag = path.join(tmpDir('services'), 'up').replace(/\\/g, '/');
  const { r, ctx } = await oneSlice(t, `test -f "${flag}"`, { config: { lean: { enabled: false } } });
  r.write('test/down.test.js', `const test = require('node:test');\nconst fs = require('node:fs');\ntest('the service answers', () => {\n  fs.rmSync(${JSON.stringify(flag)}, { force: true });\n  throw new Error('the service went away');\n});\n`);
  r.commit('test: a test whose run takes the service down');
  fs.writeFileSync(flag, 'up');
  setStep(ctx.state, 'review', { phase: 'retest', since: r.git('rev-parse', 'HEAD'), findings: [], fixerResult: '' });
  ctx.save();
  const seen = answerNext(t, r.root, [2]);
  assert.equal(await runStep(ctx, 'review'), 'stopped');
  const dir = path.join(ctx.runDir, 'build-p5');
  const retest = fs.readdirSync(dir).find((f) => f.startsWith('tests-retest-'));
  assert.match(fs.readFileSync(path.join(dir, retest), 'utf8'), /the service answers[\s\S]*preflight failed: the services the tests need stopped during the run/, 'the test ran, then the check failed');
  assert.equal(seen[0].question, MACHINE_Q.en);
  assert.equal(seen[0].context, MACHINE_CONTEXT.en);
  assert.equal(seen[0].details.some((d) => /^red now|the service answers/.test(d)), false, seen[0].details.join('\n'));
  assert.equal(fixers(r).length, 0);
  assert.equal(readLaneStatus(r.root, '5').reason, MACHINE_STOP.replace('%s', 'review'));
});

// review of 0.11.7: the services went down between a red run and the run of its red tests alone (passAlone), which the
// preflight stopped: «could not run again alone», then a fixer or the red card, on a machine that broke. That run alone
// stands for the red now: no fixer, the machine card, whose Try again tests again.
// A readiness check that passes its first k runs, then fails (a failing check before a run is tried again every 3 s
// until its budget is out).
const passesFirst = (k) => {
  const count = path.join(tmpDir('checks'), 'count').replace(/\\/g, '/');
  return `n=$(cat "${count}" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${count}"; test $n -le ${k}`;
};
const greenBase = { baseTests: async () => ({ green: true, code: 0, tests: [], whole: null, log: null }) };
const OLD_RED = "const test = require('node:test');\nconst assert = require('node:assert');\ntest('old is red', () => assert.equal(1, 2));\n";

test('the retest after the review fixes whose run alone the preflight stops: no fixer, the machine card', { ...LIMIT, skip: !hasBash && 'bash not available' }, async (t) => {
  // the retest: the check before it and after its red pass; its red test's run alone: the check fails
  const { r, ctx } = await oneSlice(t, passesFirst(2), { config: { lean: { enabled: false } }, deps: greenBase });
  r.write('test/old.test.js', OLD_RED);
  r.commit('test: a red test');
  setStep(ctx.state, 'review', { phase: 'retest', since: r.git('rev-parse', 'HEAD'), findings: [], fixerResult: '' });
  ctx.save();
  const seen = answerNext(t, r.root, [1, 2]);
  assert.equal(await runStep(ctx, 'review'), 'stopped');
  assert.equal(fixers(r).length, 0, 'no fixer for a machine fault');
  assert.deepEqual(seen.map((q) => q.question), [MACHINE_Q.en, MACHINE_Q.en], 'Try again tested again');
  assert.ok(r.lines.some((l) => /red test after the review fixes could not run again alone: lanes\.preflight stopped that run, a fault of this machine/.test(l)), r.lines.join('\n'));
  assert.equal(readLaneStatus(r.root, '5').reason, MACHINE_STOP.replace('%s', 'review'));
});

test('the full run whose red test\'s run alone the preflight stops: no fixer, the machine card', { ...LIMIT, skip: !hasBash && 'bash not available' }, async (t) => {
  const turbo = async () => ({ code: 1, out: '[turbo-test] full: TURBO_FULL=1\n✖ old is red (1ms)\nℹ fail 1\n\n✖ failing tests:\n\ntest at test/old.test.js:3:1\n✖ old is red (1ms)\n' });
  const r = await buildRig({ project: { config: { lanes: { preflight: { check: 'exit 1', timeout_seconds: BUDGET } } } }, deps: { turbo } });
  r.write('test/old.test.js', OLD_RED);
  r.commit('test: a red test');
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => end(ctx));
  ctx.state.base = r.git('rev-parse', 'HEAD');
  ctx.save();
  const seen = answerNext(t, r.root, 2);
  assert.equal(await runStep(ctx, 'tests'), 'stopped');
  assert.equal(fixers(r).length, 0, 'no fixer for a machine fault');
  assert.equal(seen[0].question, MACHINE_Q.en);
  assert.equal(seen[0].context, MACHINE_CONTEXT.en);
  assert.ok(r.lines.some((l) => /red test of the full run could not run again alone: lanes\.preflight stopped that run, a fault of this machine/.test(l)), r.lines.join('\n'));
  assert.equal(readLaneStatus(r.root, '5').reason, MACHINE_STOP.replace('%s', 'tests'));
});

test('a merge\'s red whose run alone the preflight stops: no fixer, the tests again, then the machine card', { ...LIMIT, skip: !hasBash && 'bash not available' }, async (t) => {
  // the merge's run: the check before it and after its red pass; the run alone and every run after: the check fails
  const { r, ctx } = await oneSlice(t, passesFirst(2), { red: true, deps: greenBase });
  const seen = answerNext(t, r.root, 2);
  assert.equal(await runStep(ctx, 'build'), 'stopped');
  assert.equal(fixers(r).length, 0, 'no fixer for a machine fault');
  assert.equal(seen[0].question, MACHINE_Q.en);
  assert.ok(r.lines.some((l) => /red test after 05-01 could not run again alone: lanes\.preflight stopped that run, a fault of this machine/.test(l)), r.lines.join('\n'));
  assert.ok(r.lines.some((l) => /stopped at lanes\.preflight, a fault of this machine: no fixer; the tests run again/.test(l)), r.lines.join('\n'));
  assert.equal(readLaneStatus(r.root, '5').reason, MACHINE_STOP.replace('%s', 'build'));
});

// review of 0.11.7: the preflight stopped a merge red's run alone, the tests then ran and were red: that red's record
// carried no run-alone mark, so the run alone came again, the preflight stopped it again, the tests ran red again, and so
// on, with no fixer and no card. The red after such a machine stop has had its run alone: the next round is its fixer.
test('a merge\'s red whose run alone the preflight stops, then red again when the tests run: no second run alone, the fixer', { ...LIMIT, skip: !hasBash && 'bash not available' }, async (t) => {
  // the readiness check fails only while the newest log of the build's test runs is a run alone's
  const check = 'case "$(ls -t .planning/turbo/run/build-p5 2>/dev/null | head -n 1)" in tests-rerun-*) exit 1;; esac';
  const { r, ctx } = await oneSlice(t, check, { red: true, deps: greenBase });
  const stops = () => r.lines.filter((l) => /could not run again alone: lanes\.preflight stopped that run/.test(l)).length;
  // the cycle: once a second run alone is stopped, the owner's stop ends the build (else it would never end)
  const timer = setInterval(() => {
    if (stops() >= 2) {
      writeOwnerStop(ctx.control);
      clearInterval(timer);
    }
  }, 15);
  t.after(() => clearInterval(timer));
  assert.equal(await runStep(ctx, 'build'), 'done', r.lines.join('\n'));
  assert.equal(stops(), 1, 'one run alone');
  assert.ok(r.lines.some((l) => /the tests ran again after the machine stop and are red/.test(l)), r.lines.join('\n'));
  assert.equal(fixers(r).length, 1, 'the red after the machine stop got its fixer');
  assert.deepEqual(readQuestions(r.root, '5'), [], 'no card');
});
