import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildRig, claudeHome } from './helpers/build-fake.mjs';
import { compactPlan } from './helpers/slices.mjs';
import { sandboxTmp, tmpDir } from './helpers/tmp.mjs';
import { adoptRound, haltQuestion, openBuild, runStep, setStep } from '../lib/build.mjs';
import * as queue from '../lib/build-queue.mjs';
import { NO_JOB } from '../lib/win-job.mjs';
import { laneQuestion, readQuestions } from '../lib/questions.mjs';
import { answerQuestion } from '../lib/answers.mjs';
import { readLaneStatus } from '../lib/run-status.mjs';
import { writeOwnerStop } from '../lib/autostart.mjs';
import { TREE_MARK } from './fixtures/red-runs.mjs';

// #39 (pytest -q on 0.11.10: a full run hung on one test until the time limit ended its process tree; the build logged
// «tests red after <slice>: ............................turbo: timed out, process tree ended» and started a fixer on the
// slice's files): a run the time limit ended (lib/tree-timeout.mjs: exit 124, its line last) names no red test and says
// nothing about the code. No fixer; the tests run once more; ended so again, the owner's card names the time limit.

const H = claudeHome();
after(() => H.restore());
const REL = '.planning/phases/05-demo';
const LIMIT = { timeout: 5 * 60 * 1000 };
const end = (ctx) => {
  writeOwnerStop(ctx.control);
  ctx.release();
};
const fixers = (r) => r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer'));
// Answers every open card of phase 5 (1: Try again, 2: Stop here, wherever the card has it) and keeps them in seen.
const optionOf = (q, n) => q.options.findIndex((o) => o.label === ['Try again', 'Stop here'][n - 1]) + 1;
function answerAll(t, root, option, seen = []) {
  const timer = setInterval(() => {
    try {
      const q = readQuestions(root, '5').find((x) => x.state === 'open' && !seen.some((y) => y.id === x.id));
      if (!q) return;
      answerQuestion({ root, phase: '5', id: q.id, option: optionOf(q, option), by: 'pane', laneRunning: true });
      seen.push(q);
    } catch { /* again */ }
  }, 15);
  t.after(() => clearInterval(timer));
  return seen;
}

const TIMEOUT_Q = {
  en: 'Phase 5: the test run did not finish within its time limit, so it says nothing about the code. What should the build do?',
  ru: 'Фаза 5: прогон тестов не уложился в отведённое время, поэтому он ничего не говорит о коде. Что делать сборке?',
};
const TIMEOUT_CONTEXT = {
  en: 'The test run was ended at its time limit (30 min) before it finished, so it names no red test: a test that hangs, or a machine too busy to run the tests in time, does this.',
  ru: 'Прогон тестов остановлен по лимиту времени (30 мин), не дойдя до конца, поэтому он не называет ни одного красного теста: так бывает, когда тест зависает или компьютер слишком загружен, чтобы успеть.',
};

// (0.13.3, #63) the same of a run of the whole suite, and what a run ended twice in a row adds
const FULL_CONTEXT = {
  en: TIMEOUT_CONTEXT.en.replace('The test run was', 'The run of all the tests was').replace('(30 min)', '(120 min)'),
  ru: TIMEOUT_CONTEXT.ru.replace('Прогон тестов', 'Прогон всех тестов').replace('(30 мин)', '(120 мин)'),
};
const AGAIN = {
  full: {
    en: ' The run before it was ended by a limit too, so one more under the same limit would most likely end the same way: Try again is for after the tests got faster or the limit longer (`build.timeout_min`; the next run has it already).',
    ru: ' Предыдущий прогон тоже остановил лимит, поэтому ещё один при том же лимите, скорее всего, закончится так же: «Ещё раз» — после того как тесты станут быстрее или лимит больше (`build.timeout_min`; действует уже со следующего прогона).',
  },
  // (#67) a run of chosen tests that had the short limit: Try again gives it the long one
  chosen: {
    en: ' That is the short limit, for a run of chosen tests. Try again gives them the long one, 45 min (`build.timeout_min`; a change of it holds from the next run on).',
    ru: ' Это короткий лимит, для прогона выбранных тестов. «Ещё раз» даст им длинный, 45 мин (`build.timeout_min`; изменённое значение действует уже со следующего прогона).',
  },
  // (0.13.7) and both runs had gone silent: more time helps no test that hangs
  silent: {
    en: ' The run before it had gone silent too, so a test most likely hangs, and a longer limit does not help that. If these tests are only slow and quiet, Try again gives them the long limit, 45 min (`build.timeout_min`; a change of it holds from the next run on).',
    ru: ' Предыдущий прогон замолчал так же, поэтому, скорее всего, какой-то тест завис, и длинный лимит тут не поможет. Если тесты просто долгие и молчат, «Ещё раз» даст им длинный лимит, 45 мин (`build.timeout_min`; изменённое значение действует уже со следующего прогона).',
  },
  hung: {
    en: ' It printed nothing in its last 12 min, as a test that hangs does.',
    ru: ' В последние 12 мин он ничего не выводил: так бывает, когда тест завис.',
  },
};
const recommends = (q) => q.options.find((o) => o.recommended)?.label;

test('lib/tree-timeout.mjs ends a run at its limit with exit 124 and its line last, which treeTimedOut reads', LIMIT, () => {
  const tt = fileURLToPath(new URL('../lib/tree-timeout.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [tt, '1500', process.execPath, '-e', "process.stdout.write('....'); setTimeout(() => {}, 60000)"], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  const out = `${r.stdout}${r.stderr}`;
  assert.equal(r.status, 124, out);
  assert.ok(out.endsWith(`${TREE_MARK}\n`), JSON.stringify(out));
  assert.deepEqual(queue.treeTimedOut?.(out, r.status), { started: null });
});

test('the card of a test run the time limit ended twice: plain words in both languages, the test it was running in the details', LIMIT, () => {
  for (const lang of ['en', 'ru']) {
    const facts = { variant: 'timeout', whole: false, now: [], line: TREE_MARK, timedOut: { min: 30, started: 'tests/test_slow.py::test_waits' }, log: '/w/run/build-p5/tests-retest-1.log', step: 'build' };
    const h = haltQuestion('red', { phase: '5', lang, facts });
    assert.equal(h.question, TIMEOUT_Q[lang]);
    assert.equal(h.context, TIMEOUT_CONTEXT[lang]);
    assert.ok(h.details.includes('time limit: 30 min (build.timeout_min)'), h.details.join('\n'));
    assert.ok(h.details.includes('the test running when the run was ended: tests/test_slow.py::test_waits'), h.details.join('\n'));
    assert.doesNotThrow(() => laneQuestion({ ...h, phase: '5', id: 'ask-1', lang }));
    const left = haltQuestion('red', { phase: '5', lang, facts: { ...facts, timedOut: { min: 30, left: '4711 node' } } });
    assert.ok(left.details.includes('processes of that run turbo could not end (end them before Try again): 4711 node'), left.details.join('\n'));
    // (#63) a run of the whole suite says so, and names the setting that is its limit; ended twice in a row, Try again is no
    // longer the recommended answer
    const all = haltQuestion('red', { phase: '5', lang, facts: { ...facts, timedOut: { min: 120, full: true } } });
    assert.deepEqual([all.context, all.recommended], [FULL_CONTEXT[lang], 1]);
    assert.ok(all.details.includes('time limit: 120 min (build.timeout_min)'), all.details.join('\n'));
    // (#67) so is it of a run of chosen tests that had that limit too
    for (const full of [true, false]) {
      const twice = haltQuestion('red', { phase: '5', lang, facts: { ...facts, timedOut: { min: 120, full, again: true } } });
      assert.equal(twice.context, (full ? FULL_CONTEXT[lang] : FULL_CONTEXT[lang].replace('The run of all the tests was', 'The test run was').replace('Прогон всех тестов', 'Прогон тестов')) + AGAIN.full[lang]);
      assert.equal(twice.recommended, twice.options.length, 'Stop here');
      assert.doesNotThrow(() => laneQuestion({ ...twice, phase: '5', id: 'ask-1', lang }));
    }
    // (#67) while the long limit was not tried, Try again is what helps, ended twice or not; the card names both limits and the
    // setting, and tells of a run that had gone silent
    // (0.13.7: silent both times, Stop here comes first)
    for (const [more, words, stop] of [[{}, AGAIN.chosen[lang]], [{ again: true, idle: '12' }, AGAIN.hung[lang] + AGAIN.chosen[lang]], [{ again: 'silent' }, AGAIN.chosen[lang]], [{ again: 'silent', idle: '12' }, AGAIN.hung[lang] + AGAIN.silent[lang], true]]) {
      const short = haltQuestion('red', { phase: '5', lang, facts: { ...facts, timedOut: { min: 30, longer: 45, ...more } } });
      assert.equal(short.context, TIMEOUT_CONTEXT[lang] + words);
      assert.equal(short.recommended, stop ? short.options.length : 1, stop ? 'Stop here' : 'Try again');
      assert.ok(short.details.includes('time limit: 30 min (a run of chosen tests; Try again gives it build.timeout_min, 45 min)'), short.details.join('\n'));
      assert.doesNotThrow(() => laneQuestion({ ...short, phase: '5', id: 'ask-1', lang }));
    }
  }
});

// A build of one slice 05-01 whose test.full (node slow-tests.cjs) goes, run by run, as `runs` says: 'hang' (`shape`:
// pytest's -q dots, or the node id -v prints before a result; then `mark`, by default the time limit's line, exit 124), 'red' (RED_TEST
// fails, its output names no test file, exit 1), 'whole' (a crash: exit 1, its output names no test), 'green' (and
// every run after the list). hangs: the first runs hang. The phase base is recorded green (no base run). fixes: the
// fixer's work (by default it changes the slice's file). sandbox: a sandboxTmp the test made first, restored after the
// build is released.
const RED_TEST = 'a returns what its test expects';
async function slowSlice(t, { hangs = 0, mark = TREE_MARK, config = {}, shape = '............................', runs = Array(hangs).fill('hang'), fixes = [{ files: { 'src/a.js': 'module.exports = () => 2;\n' }, message: 'fix(05): the red test', result: 'fixed' }], sandbox = null } = {}) {
  const counter = path.join(tmpDir('runs'), 'count').replace(/\\/g, '/');
  const r = await buildRig({
    project: { config: { ...config, test: { full: 'node slow-tests.cjs' } } },
    script: {
      slices: { '05-01': { files: { 'src/a.js': 'module.exports = () => 1;\n' } } },
      fixes,
    },
  });
  r.write('slow-tests.cjs', [
    "const fs = require('fs');",
    `const file = ${JSON.stringify(counter)};`,
    "const n = (fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0) + 1;",
    'fs.writeFileSync(file, String(n));',
    `const run = ${JSON.stringify(runs)}[n - 1] ?? 'green';`,
    "if (run === 'hang') {",
    `  process.stdout.write(${JSON.stringify(shape)});`,
    `  process.stderr.write(${JSON.stringify(`${mark}\n`)});`,
    '  process.exitCode = 124;',
    "} else if (run === 'red') {",
    `  process.stdout.write(${JSON.stringify(`✖ ${RED_TEST} (1.2ms)\nℹ tests 5\nℹ fail 1\n`)});`,
    '  process.exitCode = 1;',
    "} else if (run === 'whole') {",
    "  process.stdout.write('TypeError: config.load is not a function\\n');",
    '  process.exitCode = 1;',
    "} else process.stdout.write('5 passed in 0.10s\\n');",
    '',
  ].join('\n'));
  r.write(`${REL}/05-01-PLAN.md`, compactPlan({ id: '05-01', files: ['src/a.js'] }));
  r.commit('docs: plans');
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => {
    end(ctx);
    sandbox?.restore();
  });
  ctx.state.base = r.git('rev-parse', 'HEAD');
  ctx.state.baseRed = { sha: ctx.state.base, green: true, tests: [], known: true, why: null, log: null, at: '2026-12-01T00:00:00.000Z' };
  adoptRound(ctx, { round: 0 });
  return { r, ctx, runs: () => Number(fs.readFileSync(counter, 'utf8')) };
}

// v0.13.2: the retest after the review's (or the security audit's) fixes knew nothing of it: a card at once, whose Try
// again sent a fixer to code nothing was known against
test('the retest after the review fixes ended by the time limit: one run more, then the time limit\'s card; Try again tests again, never a fixer (v0.13.2)', LIMIT, async (t) => {
  // lean off: inside a lean phase's window a full retest is a skip (lib/test-changed.mjs applyLean)
  const { r, ctx, runs } = await slowSlice(t, { hangs: 2, shape: '............................', config: { lean: { enabled: false } } });
  r.a.set({ reviews: [{ path: `${REL}/05-REVIEW.md`, text: '---\nstatus: clean\n---\n\n# Code Review\n\nNo findings.\n' }] });
  setStep(ctx.state, 'review', { phase: 'retest', since: r.git('rev-parse', 'HEAD'), findings: [], fixerResult: '' });
  r.write('src/z.js', 'module.exports = 1;\n');
  r.commit('fix(05): z');
  const seen = answerAll(t, r.root, 1);
  assert.equal(await runStep(ctx, 'review'), 'done', r.lines.join('\n'));
  assert.equal(runs(), 3, 'the retest, one run more, the one Try again asked for');
  assert.equal(fixers(r).length, 0);
  assert.deepEqual(seen.map((q) => [q.question, q.context, recommends(q)]), [[TIMEOUT_Q.en, FULL_CONTEXT.en + AGAIN.full.en, 'Stop here']]);
  assert.match(r.lines.join('\n'), /: the retest after the review fixes ran out of time: turbo-run test-changed was ended at its limit of 120 min; it names no red test; it runs again$/m);
});

test('a merge whose test run the time limit ended: logged as a timeout, no fixer, the tests run again; green then, the merge counts green', LIMIT, async (t) => {
  const { r, ctx, runs } = await slowSlice(t, { hangs: 1, shape: '............................' });
  assert.equal(await runStep(ctx, 'build'), 'done', r.lines.join('\n'));
  assert.equal(fixers(r).length, 0, 'no fixer for a run the time limit ended');
  assert.equal(runs(), 2, 'the merge\'s run and one run more');
  const text = r.lines.join('\n');
  // (each line of the build's log starts with its time and the phase)
  assert.match(text, /: the tests after 05-01 ran out of time: turbo-run test-changed --merge [0-9a-f]{7} was ended at its limit of 120 min; it names no red test$/m);
  assert.doesNotMatch(text, /tests red after 05-01|\.{3}turbo: timed out/);
  assert.match(text, /: the last test run ran out of time and was ended: it names no red test, so no fixer; the tests run again$/m);
  assert.match(text, /: the retest is green$/m);
  assert.deepEqual(readQuestions(r.root, '5'), [], 'no card');
  // round 4 of #38: a run the time limit ended says so itself, never «red as a whole» for the run alone it skips
  assert.doesNotMatch(text, /is not run again alone/);
});

test('a merge whose test run the time limit ended twice: no fixer, the card names the time limit and the test that was running', LIMIT, async (t) => {
  const { r, ctx, runs } = await slowSlice(t, { hangs: 2, shape: 'tests/test_slow.py::test_waits ' });
  const seen = answerAll(t, r.root, 2);
  assert.equal(await runStep(ctx, 'build'), 'stopped', r.lines.join('\n'));
  assert.equal(fixers(r).length, 0, 'no fixer for a run the time limit ended');
  assert.equal(runs(), 2);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].question, TIMEOUT_Q.en);
  assert.equal(seen[0].context, FULL_CONTEXT.en + AGAIN.full.en);
  assert.equal(recommends(seen[0]), 'Stop here');
  assert.ok(seen[0].details.includes('time limit: 120 min (build.timeout_min)'), seen[0].details.join('\n'));
  assert.ok(seen[0].details.includes('the test running when the run was ended: tests/test_slow.py::test_waits'), seen[0].details.join('\n'));
  assert.match(r.lines.join('\n'), /: the tests after 05-01 ran out of time: .*; the test running then: tests\/test_slow\.py::test_waits$/m);
  assert.match(r.lines.join('\n'), /: the tests ran again and ran out of time: turbo-run test-changed was ended at its limit of 120 min; it names no red test; the test running then: tests\/test_slow\.py::test_waits$/m);
  assert.equal(readLaneStatus(r.root, '5').reason, 'phase 5 build stopped at step build: the test run did not finish within its time limit, so it says nothing about the code');
});

// 0.13.2, and #63 (a suite of 45 minutes, its slices' merges targeted: the first full run of the phase was the retest after its
// last fixer; it was ended at the 30 minutes of a run of chosen tests, with build.timeout_min at 120, and so was the run
// after Try again): a run that turns out to be the whole suite has build.timeout_min from its first minute on, whichever asked
// for it. Until now the first one of a phase was ended at 30 minutes and made again.
for (const [who, runs, limit, more = {}] of [
  ['a merge\'s run', ['hang'], /: the tests after 05-01 ran out of time: turbo-run test-changed --merge [0-9a-f]{7} was ended at its limit of 45 min;/m],
  ['the retest after a fixer', ['red', 'hang'], /: the tests ran again and ran out of time: turbo-run test-changed was ended at its limit of 45 min;/m, { card: true }],
  ['the run of the phase as it stands', ['red', 'hang'], /: the tests of the phase as it stands ran out of time: turbo-run test-changed was ended at its limit of 45 min;/m, { off: true }],
]) {
  test(`#63 the whole suite as ${who}: build.timeout_min from the start, never the 30 minutes of a run of chosen tests`, LIMIT, async (t) => {
    const { r, ctx } = await slowSlice(t, { runs, config: { build: { timeout_min: 45 } } });
    if (more.off) ctx.state.pendingRed = { after: '05-01', fresh: [RED_TEST], at: '2026-12-01T00:00:00.000Z' };
    const seen = answerAll(t, r.root, 1);
    assert.equal(await runStep(ctx, 'build'), 'done', r.lines.join('\n'));
    assert.match(r.lines.join('\n'), limit);
    assert.doesNotMatch(r.lines.join('\n'), /30 min/);
    // (the retest's own run was the only one: Try again may well do it, on a machine less busy)
    assert.deepEqual(seen.map((q) => [q.context, recommends(q)]), more.card ? [[FULL_CONTEXT.en.replace('120', '45'), 'Try again']] : []);
  });
}

test('#63 a limit no longer than 30 minutes leaves the runs after a merge or a fix their 30; one made longer while the card waits counts for the run after Try again', LIMIT, async (t) => {
  const { r, ctx } = await slowSlice(t, { hangs: 3, config: { build: { timeout_min: 20 } } });
  const config = path.join(r.root, '.planning', 'turbo', 'config.json');
  const seen = [];
  const timer = setInterval(() => {
    try {
      const q = readQuestions(r.root, '5').find((x) => x.state === 'open' && !seen.some((y) => y.id === x.id));
      if (!q) return;
      if (!seen.length) fs.writeFileSync(config, fs.readFileSync(config, 'utf8').replace('"timeout_min": 20', '"timeout_min": 90'));
      answerQuestion({ root: r.root, phase: '5', id: q.id, option: optionOf(q, seen.length ? 2 : 1), by: 'pane', laneRunning: true });
      seen.push(q);
    } catch { /* again */ }
  }, 15);
  t.after(() => clearInterval(timer));
  assert.equal(await runStep(ctx, 'build'), 'stopped', r.lines.join('\n'));
  assert.deepEqual(seen.map((q) => q.details.find((l) => l.startsWith('time limit'))), ['time limit: 30 min (build.timeout_min)', 'time limit: 90 min (build.timeout_min)']);
});

// (0.13.2) a run of chosen tests has 30 minutes, so that one that hangs is soon over. #67 (86 chosen test files, one of them of 29
// minutes: ended at 30 minutes, made again by itself, ended at 30 minutes again, then a card that named no setting and recommended
// Stop): the next try of a run that was still at work has build.timeout_min.
// A build of one slice whose merges choose their tests; ends: how the runs of chosen tests go, one after the other: the last line
// lib/tree-timeout.mjs writes (exit 124), or null (and every run after them): green. limits(): the minutes each wrapper of such
// a run was given.
const HUNG = 'turbo: timed out (no output in its last 12 min), process tree ended';
async function chosenSlice(t, ends, { config = {} } = {}) {
  const dir = tmpDir('chosen');
  const file = (name) => path.join(dir, name).replace(/\\/g, '/');
  // the run that `node --test <files>` starts ends as lib/tree-timeout.mjs ends one: its line last, exit 124
  fs.writeFileSync(file('end.cjs'), [
    "const fs = require('fs');",
    `if (/tree-timeout\\.mjs$/.test(process.argv[1] ?? '') && process.argv.includes('test-changed')) fs.appendFileSync(${JSON.stringify(file('limits'))}, \`\${process.argv[2] / 60000}\\n\`);`,
    "if (process.execArgv.includes('--test') && !process.env.NODE_TEST_CONTEXT) {",
    `  const file = ${JSON.stringify(file('count'))};`,
    "  const n = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0;",
    '  fs.writeFileSync(file, String(n + 1));',
    `  const end = ${JSON.stringify(ends)}[n];`,
    '  if (end) {',
    "    fs.writeSync(2, end + '\\n');",
    '    process.exit(124);',
    '  }',
    '}',
    '',
  ].join('\n'));
  const r = await buildRig({ project: { config: { build: { timeout_min: 45 }, ...config } }, script: { slices: { '05-01': { files: { 'src/a.js': 'module.exports = () => 1;\n', 'test/a.test.js': "require('../src/a.js');\n" } } } } });
  r.write('test/base.test.js', "require('node:test')('base', () => {});\n");
  r.write(`${REL}/05-01-PLAN.md`, compactPlan({ id: '05-01', files: ['src/a.js', 'test/a.test.js'] }));
  r.commit('docs: plans');
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => end(ctx));
  ctx.state.base = r.git('rev-parse', 'HEAD');
  adoptRound(ctx, { round: 0 });
  fs.writeFileSync(path.join(r.root, '.git', 'turbo-last-green'), JSON.stringify({ fullSha: ctx.state.base, targetedSince: 0, command: 'node --test' }));
  const saved = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `--require ${file('end.cjs')}`;
  t.after(() => {
    if (saved === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = saved;
  });
  return { r, ctx, limits: () => fs.readFileSync(file('limits'), 'utf8').trim().split('\n').map(Number) };
}
const limitLine = (q) => q.details.find((l) => l.startsWith('time limit'));

test('#67 a run of the tests a merge can reach, ended at its 30 minutes while it was at work: the try after it has build.timeout_min', LIMIT, async (t) => {
  const { r, ctx, limits } = await chosenSlice(t, [TREE_MARK]);
  assert.equal(await runStep(ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual(limits(), [30, 45]);
  assert.deepEqual(readQuestions(r.root, '5'), [], 'no card');
  assert.match(r.lines.join('\n'), /: the last test run ran out of time and was ended: it names no red test, so no fixer; the tests run again, now with build\.timeout_min \(45 min\)$/m);
});

test('#67 ended at that limit too: the card names it and its setting, and Try again is no longer what it recommends', LIMIT, async (t) => {
  const { r, ctx, limits } = await chosenSlice(t, [TREE_MARK, TREE_MARK]);
  const seen = answerAll(t, r.root, 2);
  assert.equal(await runStep(ctx, 'build'), 'stopped', r.lines.join('\n'));
  assert.deepEqual(limits(), [30, 45]);
  assert.equal(seen[0].context, TIMEOUT_CONTEXT.en.replace('30', '45') + AGAIN.full.en);
  assert.deepEqual([limitLine(seen[0]), recommends(seen[0])], ['time limit: 45 min (build.timeout_min)', 'Stop here']);
  assert.match(fs.readFileSync(ctx.state.red.log, 'utf8'), /^\[turbo-test\] .*targeted: /m);
});

test('#67 a run of chosen tests that had gone silent keeps its 30 minutes at the try after it; Try again at the card gives it build.timeout_min', LIMIT, async (t) => {
  const { r, ctx, limits } = await chosenSlice(t, [HUNG, HUNG]);
  const seen = answerAll(t, r.root, 1);
  assert.equal(await runStep(ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual(limits(), [30, 30, 45]);
  assert.deepEqual(seen.map((q) => [q.context, recommends(q)]), [[TIMEOUT_CONTEXT.en + AGAIN.hung.en + AGAIN.silent.en, 'Stop here']]);
  assert.equal(limitLine(seen[0]), 'time limit: 30 min (a run of chosen tests; Try again gives it build.timeout_min, 45 min)');
  const text = r.lines.join('\n');
  assert.match(text, /: the tests ran again and ran out of time: turbo-run test-changed was ended at its limit of 30 min, silent for its last 12 min; it names no red test$/m);
  assert.match(text, /: the last test run ran out of time and was ended: it names no red test, so no fixer; the tests run again$/m);
  assert.match(text, /, now with build\.timeout_min \(45 min\)$/m);
});

// the way of the report: the retest after the review's fixes
test('#67 the retest after the review fixes, a run of chosen tests: ended at work, the next has build.timeout_min; ended silent, only Try again gives it that', LIMIT, async (t) => {
  for (const [ends, want, cards] of [
    [[TREE_MARK], [30, 45], []],
    [[HUNG, HUNG], [30, 30, 45], [['time limit: 30 min (a run of chosen tests; Try again gives it build.timeout_min, 45 min)', 'Stop here']]],
    // (the run before it had asked for too much memory: silent once)
    [[HUNGRY, HUNG], [30, 30, 45], [['time limit: 30 min (a run of chosen tests; Try again gives it build.timeout_min, 45 min)', 'Try again']]],
    // (a guard says what ended the run: its next one keeps the short limit, after the card too)
    [[SILENT, SILENT], [30, 30, 30], [[undefined, 'Try again']]],
  ]) {
    await t.test(`${want.join(', ')}: ${ends[0]}`, async (tt) => {
      const { r, ctx, limits } = await chosenSlice(tt, ends, { config: { lean: { enabled: false } } });
      r.a.set({ reviews: [{ path: `${REL}/05-REVIEW.md`, text: '---\nstatus: clean\n---\n\n# Code Review\n\nNo findings.\n' }] });
      setStep(ctx.state, 'review', { phase: 'retest', since: r.git('rev-parse', 'HEAD'), findings: [], fixerResult: '' });
      r.write('src/a.js', 'module.exports = 1;\n');
      r.write('test/a.test.js', "require('../src/a.js');\n");
      r.commit('fix(05): a');
      const seen = answerAll(tt, r.root, 1);
      assert.equal(await runStep(ctx, 'review'), 'done', r.lines.join('\n'));
      assert.deepEqual(limits(), want);
      assert.deepEqual(seen.map((q) => [limitLine(q), recommends(q)]), cards);
    });
  }
});

test('Try again at the time limit\'s card runs the tests again, never a fixer; green then, the build goes on', LIMIT, async (t) => {
  const { r, ctx, runs } = await slowSlice(t, { hangs: 2, shape: '............................' });
  const seen = answerAll(t, r.root, 1);
  assert.equal(await runStep(ctx, 'build'), 'done', r.lines.join('\n'));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].question, TIMEOUT_Q.en);
  assert.equal(fixers(r).length, 0, 'no fixer for a run the time limit ended');
  assert.equal(runs(), 3, 'the merge\'s run, one run more, and the run after Try again');
});

// (review of this fix: no test failed with this rule taken out) the run after one the time limit ended finishes, and is
// red: a red as any other, worked on as any (its fixer here, its output naming no test file), never the owner's card
test('a run the time limit ended, then a run that finishes red: that red gets its fixer as any red, no card', LIMIT, async (t) => {
  const { r, ctx, runs } = await slowSlice(t, { runs: ['hang', 'red'] });
  const seen = answerAll(t, r.root, 2);
  assert.equal(await runStep(ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual(seen.map((q) => q.question), [], 'no card');
  assert.equal(fixers(r).length, 1, 'the fixer of the red the second run found');
  assert.equal(runs(), 3, 'the merge\'s run, the run after the time limit, the retest after the fixer');
  const text = r.lines.join('\n');
  assert.match(text, new RegExp(`: the tests ran again after the run that ran out of time and are red: ${RED_TEST}$`, 'm'));
  assert.match(text, /: fixing the red tests after 05-01 \(only its files: src\/a\.js\)$/m);
  assert.match(text, /: the retest is green$/m);
});

// a red test, its fixer (which changed the slice's file), and the retest after it ended by the time limit: the time
// limit's card at once, no second fixer and no run more
test('a retest after a fixer, ended by the time limit: the time limit\'s card at once, no second fixer', LIMIT, async (t) => {
  const { r, ctx, runs } = await slowSlice(t, { runs: ['red', 'hang'], shape: 'tests/test_slow.py::test_waits ' });
  const seen = answerAll(t, r.root, 2);
  assert.equal(await runStep(ctx, 'build'), 'stopped', r.lines.join('\n'));
  assert.equal(fixers(r).length, 1);
  assert.equal(runs(), 2, 'the merge\'s run and the retest after the fixer');
  assert.deepEqual(seen.map((q) => q.question), [TIMEOUT_Q.en]);
  assert.ok(seen[0].details.includes('the test running when the run was ended: tests/test_slow.py::test_waits'), seen[0].details.join('\n'));
  assert.match(r.lines.join('\n'), /: the tests ran again and ran out of time: turbo-run test-changed was ended at its limit of 120 min; it names no red test; the test running then: tests\/test_slow\.py::test_waits$/m);
  assert.equal(readLaneStatus(r.root, '5').reason, 'phase 5 build stopped at step build: the test run did not finish within its time limit, so it says nothing about the code');
});

// the same after a fixer that changed nothing (HEAD and the tree as before it): one tree gave a red test, then a run the
// time limit ended, so the tests run once more before the card (v0.11.7's rule for a red that moved)
test('a retest after a fixer that changed nothing, ended by the time limit: one run more, then the time limit\'s card', LIMIT, async (t) => {
  const { r, ctx, runs } = await slowSlice(t, { runs: ['red', 'hang', 'hang'], fixes: [{ files: {}, result: 'nothing to change' }] });
  const seen = answerAll(t, r.root, 2);
  assert.equal(await runStep(ctx, 'build'), 'stopped', r.lines.join('\n'));
  assert.equal(fixers(r).length, 1);
  assert.equal(runs(), 3, 'the merge\'s run, the retest after the fixer, one run more');
  assert.deepEqual(seen.map((q) => q.question), [TIMEOUT_Q.en]);
  assert.match(r.lines.join('\n'), /: the fixer changed nothing, yet the red is not the one before \(1 red test\(s\) before, a run red as a whole now\): the same code gave two results, so one run more before the owner is asked$/m);
});

// The independent read of 0.13.1: the card then said «failed in other tests; red in both runs: 0» of a run that named none
test('a retest ended by the time limit, then one run more that finishes red: the card says that the two ended differently', LIMIT, async (t) => {
  const { r, ctx, runs } = await slowSlice(t, { runs: ['red', 'hang', 'red'], fixes: [{ files: {}, result: 'nothing to change' }] });
  const seen = answerAll(t, r.root, 2);
  assert.equal(await runStep(ctx, 'build'), 'stopped', r.lines.join('\n'));
  assert.deepEqual([fixers(r).length, runs(), seen.length], [1, 3, 1]);
  assert.match(seen[0].context, /One more run of the same code ended another way than the one before it\./);
  assert.doesNotMatch(seen[0].context, /red in both runs/);
});

// The read of round 2, F4: that run more is the rule for a red that moved. A red before the fixer that was itself red as
// a whole and named no test (a crash) is the same red as a run the time limit ended, which names none either: the time
// limit's card at once, no run more (docs/reference.md says so)
test('a retest after a fixer that changed nothing, ended by the time limit, after a red as a whole that named no test: the time limit\'s card at once', LIMIT, async (t) => {
  const sandbox = sandboxTmp();
  const { r, ctx, runs } = await slowSlice(t, { runs: ['whole', 'hang'], fixes: [{ files: {}, result: 'nothing to change' }], sandbox });
  const seen = answerAll(t, r.root, 2);
  assert.equal(await runStep(ctx, 'build'), 'stopped', r.lines.join('\n'));
  assert.equal(fixers(r).length, 1);
  assert.equal(runs(), 2, 'the merge\'s run and the retest after the fixer: no run more');
  assert.deepEqual(seen.map((q) => q.question), [TIMEOUT_Q.en]);
  assert.doesNotMatch(r.lines.join('\n'), /one run more before the owner is asked/);
});

// a red put off before (as a restart finds it in the build state) that the merge's red joins: with no slice left to
// clear it, the phase is tested as it stands, and the time limit ends that run: no fixer, the tests run again
test('the run of the phase as it stands, for a red put off, ended by the time limit: no fixer, the tests run again', LIMIT, async (t) => {
  const { r, ctx, runs } = await slowSlice(t, { runs: ['red', 'hang'] });
  ctx.state.pendingRed = { after: '05-01', fresh: [RED_TEST], at: '2026-12-01T00:00:00.000Z' };
  const seen = answerAll(t, r.root, 2);
  assert.equal(await runStep(ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual(seen.map((q) => q.question), [], 'no card');
  assert.equal(fixers(r).length, 0, 'no fixer for a run the time limit ended');
  assert.equal(runs(), 3, 'the merge\'s run, the run of the phase as it stands, one run more');
  const text = r.lines.join('\n');
  assert.match(text, /: no slice left to clear the deferred red: testing the phase as it stands$/m);
  assert.match(text, /: the tests of the phase as it stands ran out of time: turbo-run test-changed was ended at its limit of 120 min; it names no red test$/m);
  assert.match(text, /: the last test run ran out of time and was ended: it names no red test, so no fixer; the tests run again$/m);
  assert.match(text, /: the retest is green$/m);
});

// --- the full run of the tests and close steps (fullTests) -------------------------------------------------------------

// #39, the part 0.11.12 left open: the full run (TURBO_FULL=1 turbo-run test-changed) of the tests and close steps that
// its time limit ended still got its fixer. deps.turbo is recorded here: `runs` are the results of the step's
// test-changed runs in order (then green), each written to the run's log as the build's own turbo runner does
// (lib/build.mjs turboRunner, checked on a real run: exit 124 and the time limit's line last in the log).
const FULL_LIMIT_Q = { code: 124, out: `[turbo-test] full: TURBO_FULL=1\n✖ a returns 1 (2.1ms)\n............................${TREE_MARK}\n` };
const FULL_LIMIT_V = { code: 124, out: `[turbo-test] full: TURBO_FULL=1\ntests/test_fast.py::test_ok PASSED\ntests/test_slow.py::test_waits ${TREE_MARK}\n` };
const FULL_RED = { code: 1, out: 'red\n' };

async function fullRig(t, runs, { fixes = [{ files: { 'src/fix.js': 'export const fixed = 1;\n' }, result: 'x' }] } = {}) {
  const calls = [];
  const turbo = async (args, o = {}) => {
    calls.push({ args, o });
    const v = args[0] === 'test-changed' ? runs.shift() ?? { code: 0, out: '' } : { code: 0, out: '' };
    if (o.logFile) fs.appendFileSync(o.logFile, v.out);
    return v;
  };
  const r = await buildRig({ script: { fixes }, deps: { turbo } });
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => end(ctx));
  ctx.state.base = r.git('rev-parse', 'HEAD');
  ctx.save();
  return { r, ctx, full: () => calls.filter((c) => c.args[0] === 'test-changed') };
}
// Answers the open cards of phase 5 in turn with the options given, and keeps them in seen.
function answerInTurn(t, root, options, seen = []) {
  const timer = setInterval(() => {
    try {
      const q = readQuestions(root, '5').find((x) => x.state === 'open' && !seen.some((y) => y.id === x.id));
      if (!q || seen.length >= options.length) return;
      answerQuestion({ root, phase: '5', id: q.id, option: optionOf(q, options[seen.length]), by: 'pane', laneRunning: true });
      seen.push(q);
    } catch { /* again */ }
  }, 15);
  t.after(() => clearInterval(timer));
  return seen;
}

test('the full run of the tests step that its time limit ended: no fixer, nothing run alone, the full run again; green then, the step goes on', LIMIT, async (t) => {
  const { r, ctx, full } = await fullRig(t, [FULL_LIMIT_Q]);
  assert.equal(await runStep(ctx, 'tests'), 'done', r.lines.join('\n'));
  assert.equal(fixers(r).length, 0, 'no fixer for a run the time limit ended');
  assert.equal(full().length, 2, 'the full run and the full run again');
  assert.deepEqual(readQuestions(r.root, '5'), [], 'no card');
  const text = r.lines.join('\n');
  assert.match(text, /: the full test run ran out of time: TURBO_FULL=1 turbo-run test-changed was ended at its limit of 120 min; it names no red test$/m);
  assert.match(text, /: the last full test run ran out of time and was ended: it names no red test, so nothing runs alone and no fixer; the full run runs again$/m);
  assert.doesNotMatch(text, /the full test run is red|run again alone|\.{3}turbo: timed out/);
});

test('the full run ended by its time limit twice: no fixer, the card names the time limit and the test that was running', LIMIT, async (t) => {
  const { r, ctx, full } = await fullRig(t, [FULL_LIMIT_V, FULL_LIMIT_V]);
  const seen = answerAll(t, r.root, 2);
  assert.equal(await runStep(ctx, 'tests'), 'stopped', r.lines.join('\n'));
  assert.equal(fixers(r).length, 0, 'no fixer for a run the time limit ended');
  assert.equal(full().length, 2);
  assert.deepEqual(seen.map((q) => q.question), [TIMEOUT_Q.en]);
  assert.equal(seen[0].context, FULL_CONTEXT.en + AGAIN.full.en);
  assert.equal(recommends(seen[0]), 'Stop here');
  for (const line of ['time limit: 120 min (build.timeout_min)', 'the test running when the run was ended: tests/test_slow.py::test_waits', 'step: tests']) assert.ok(seen[0].details.includes(line), seen[0].details.join('\n'));
  assert.match(r.lines.join('\n'), /: the full test run ran out of time: TURBO_FULL=1 turbo-run test-changed was ended at its limit of 120 min; it names no red test; the test running then: tests\/test_slow\.py::test_waits$/m);
  assert.equal(readLaneStatus(r.root, '5').reason, 'phase 5 build stopped at step tests: the test run did not finish within its time limit, so it says nothing about the code');
});

test('a full run the time limit ended, then a full run that finishes red: that red gets its fixer as any red', LIMIT, async (t) => {
  const { r, ctx, full } = await fullRig(t, [FULL_LIMIT_Q, FULL_RED]);
  const seen = answerAll(t, r.root, 2);
  assert.equal(await runStep(ctx, 'tests'), 'done', r.lines.join('\n'));
  assert.deepEqual(seen, [], 'no card');
  assert.equal(fixers(r).length, 1, 'the fixer of the red the second run found');
  assert.equal(full().length, 3, 'the run the time limit ended, the red run, the run after the fixer');
  assert.match(r.lines.join('\n'), /: the full test run is red \(exit 1\)$/m);
});

test('a full run red, its fixer, and the run after it ended by the time limit: the time limit\'s card at once, no second fixer', LIMIT, async (t) => {
  const { r, ctx, full } = await fullRig(t, [FULL_RED, FULL_LIMIT_V]);
  const seen = answerAll(t, r.root, 2);
  assert.equal(await runStep(ctx, 'tests'), 'stopped', r.lines.join('\n'));
  assert.equal(fixers(r).length, 1);
  assert.equal(full().length, 2, 'the red run and the run after the fixer');
  assert.deepEqual(seen.map((q) => [q.question, recommends(q)]), [[TIMEOUT_Q.en, 'Try again']]);
});

test('Try again at the full run\'s time limit card runs the full run once, no fixer for the limit: ended again, the card again; green, the step goes on; red, its fixer', LIMIT, async (t) => {
  const a = await fullRig(t, [FULL_LIMIT_Q, FULL_LIMIT_Q, FULL_LIMIT_Q]);
  const seen = answerInTurn(t, a.r.root, [1, 2]);
  assert.equal(await runStep(a.ctx, 'tests'), 'stopped', a.r.lines.join('\n'));
  assert.deepEqual(seen.map((q) => q.question), [TIMEOUT_Q.en, TIMEOUT_Q.en]);
  assert.equal(a.full().length, 3, 'two runs, Try again, one run');
  assert.equal(fixers(a.r).length, 0);

  const b = await fullRig(t, [FULL_LIMIT_Q, FULL_LIMIT_Q]);
  const again = answerInTurn(t, b.r.root, [1]);
  assert.equal(await runStep(b.ctx, 'tests'), 'done', b.r.lines.join('\n'));
  assert.equal(again.length, 1);
  assert.equal(b.full().length, 3, 'two runs, Try again, the green run');
  assert.equal(fixers(b.r).length, 0);

  // (review of #39: docs/reference.md says so) after Try again, a run that finishes red is a red as any other: its fixer
  const c = await fullRig(t, [FULL_LIMIT_Q, FULL_LIMIT_Q, FULL_RED]);
  const red = answerInTurn(t, c.r.root, [1]);
  assert.equal(await runStep(c.ctx, 'tests'), 'done', c.r.lines.join('\n'));
  assert.equal(red.length, 1, 'the time limit\'s card only');
  assert.equal(c.full().length, 4, 'two runs, Try again, the red run, the run after the fixer');
  assert.equal(fixers(c.r).length, 1);
});

// --- the guards of a test run (v0.13.1) ----------------------------------------------------------------------------------

// #39, the part left open: nothing bounded a run's silence or its memory (a hung test held the machine for the whole time
// limit and grew to 18.7 GB). lib/tree-timeout.mjs ends such a run as the time limit does (test/tree-timeout.test.mjs);
// here: it goes the time limit's way everywhere, and the log and the card say what happened, never «time limit».
const SILENT = 'turbo: no output for 10 min, process tree ended';
const HUNGRY = 'turbo: out of memory (the run asked for 33.1 GB, this machine has 31.8 GB, 0.9 GB of it free), process tree ended';
// v0.13.4: Windows ended the run with what held its processes together (lib/win-job.mjs): a fault of the machine, the same way
const LOST = 'turbo: what held the processes of this run together has gone, process tree ended';
const GUARD_Q = {
  lost: {
    en: 'Phase 5: Windows ended the test run before it finished, so it says nothing about the code. What should the build do?',
    ru: 'Фаза 5: Windows завершила прогон тестов раньше времени, поэтому он ничего не говорит о коде. Что делать сборке?',
  },
  silence: {
    en: 'Phase 5: the test run stopped printing anything and was ended, so it says nothing about the code. What should the build do?',
    ru: 'Фаза 5: прогон тестов перестал что-либо выводить и был остановлен, поэтому он ничего не говорит о коде. Что делать сборке?',
  },
  memory: {
    en: "Phase 5: the test run took too much of this machine's memory and was ended, so it says nothing about the code. What should the build do?",
    ru: 'Фаза 5: прогон тестов занял слишком много памяти этого компьютера и был остановлен, поэтому он ничего не говорит о коде. Что делать сборке?',
  },
};

test('#39 treeTimedOut reads the line of each guard, with the test that was running, only as the run\'s last line', () => {
  const silent = { started: null, by: 'silence', quiet: '10', mark: SILENT };
  const hungry = { started: 'tests/test_slow.py::test_waits', by: 'memory', asked: '33.1', total: '31.8', free: '0.9', mark: HUNGRY };
  assert.deepEqual(queue.treeTimedOut(`......${SILENT}\n`, 124), silent);
  assert.deepEqual(queue.treeTimedOut(`tests/test_slow.py::test_waits ${HUNGRY}\n`, 124), hungry);
  assert.deepEqual(queue.treeTimedOut(`......${SILENT}\n`, undefined), silent, 'a kept red without its code');
  assert.equal(queue.treeTimedOut(`......${SILENT}\n`, 1), null);
  // (#67) the time limit's own line, of a run that had written nothing for a while
  assert.deepEqual(queue.treeTimedOut(`......${HUNG}\n`, 124), { started: null, idle: '12', mark: HUNG });
  assert.deepEqual(queue.treeTimedOut(`......${LOST}\n`, 124), { started: null, by: 'lost', mark: LOST });
  assert.equal(queue.treeTimedOut(`......${LOST}\n`, 1), null);
  assert.equal(queue.treeTimedOut(`${HUNGRY}\n✔ a test printed it (1ms)\n`, 124), null);
  // the line is no part of a test's name, nor of the red line
  for (const mark of [SILENT, HUNGRY, LOST, HUNG]) {
    assert.equal(queue.redLine(`......${mark}\n`), mark);
    assert.deepEqual(queue.failingTests(`not ok 1 - hangs${mark}\n`), ['hangs']);
  }
});

test('#39 the card of a run a guard ended: what happened and the numbers in plain words, both languages; its setting and the running test in the details', () => {
  const words = {
    silence: { en: /^The test run printed nothing for 10 min and was ended, so it names no red test: /, ru: /^Прогон тестов ничего не выводил 10 мин и был остановлен, поэтому он не называет ни одного красного теста: /, detail: 'no output for: 10 min (build.test_silence_min; 0 turns this limit off)' },
    lost: { en: /^The hidden helper that keeps the processes of a test run together was ended, .* so it names no red test\. .*Try again fits here\./, ru: /^Скрытый помощник, который держит вместе процессы прогона тестов, был завершён, .* поэтому он не называет ни одного красного теста\. .*«Ещё раз»/, detail: 'log: /w/run/build-p5/tests-retest-1.log' },
    memory: { en: /^The test run was ended because it took this machine's memory: it had asked for 33\.1 GB, the machine has 31\.8 GB, and 0\.9 GB was still free\. /, ru: /^Прогон тестов остановлен, потому что занял память компьютера: он запросил 33\.1 ГБ, всего на компьютере 31\.8 ГБ, свободно оставалось 0\.9 ГБ\. /, detail: "memory: the run asked for 33.1 GB of the machine's 31.8 GB, 0.9 GB free (build.test_memory_pct; 0 turns this limit off)" },
  };
  const timedOut = { lost: { by: 'lost' }, silence: { by: 'silence', quiet: '10' }, memory: { by: 'memory', asked: '33.1', total: '31.8', free: '0.9' } };
  for (const by of ['silence', 'memory', 'lost']) {
    for (const lang of ['en', 'ru']) {
      const facts = { variant: by, whole: false, now: [], line: SILENT, timedOut: { min: 30, started: 'tests/test_slow.py::test_waits', ...timedOut[by] }, log: '/w/run/build-p5/tests-retest-1.log', step: 'build' };
      const h = haltQuestion('red', { phase: '5', lang, facts });
      assert.equal(h.question, GUARD_Q[by][lang]);
      assert.match(h.context, words[by][lang]);
      assert.ok(h.details.includes(words[by].detail), h.details.join('\n'));
      assert.ok(h.details.includes('the test running when the run was ended: tests/test_slow.py::test_waits'), h.details.join('\n'));
      assert.doesNotMatch([h.question, h.context, ...h.details].join('\n'), /time limit|лимиту времени/);
      assert.doesNotThrow(() => laneQuestion({ ...h, phase: '5', id: 'ask-1', lang }));
    }
  }
});

test('#39 a merge\'s test run a guard ended twice: no fixer, the tests once more, then the card of that guard; the stop names it too', LIMIT, async (t) => {
  for (const [by, mark, said] of [
    ['memory', HUNGRY, 'ran out of memory: turbo-run test-changed --merge [0-9a-f]{7} was ended, it had asked for 33\\.1 GB on a machine of 31\\.8 GB with 0\\.9 GB free \\(build\\.test_memory_pct\\); it names no red test'],
    ['lost', LOST, 'lost its processes: Windows ended turbo-run test-changed --merge [0-9a-f]{7} with what held it together; it names no red test'],
    ['silence', SILENT, 'went silent: turbo-run test-changed --merge [0-9a-f]{7} was ended after 10 min without output \\(build\\.test_silence_min\\); it names no red test'],
  ]) {
    const { r, ctx, runs } = await slowSlice(t, { hangs: 2, mark });
    const seen = answerAll(t, r.root, 2);
    assert.equal(await runStep(ctx, 'build'), 'stopped', r.lines.join('\n'));
    assert.equal(fixers(r).length, 0, 'no fixer for a run a guard ended');
    assert.equal(runs(), 2);
    assert.deepEqual(seen.map((q) => q.question), [GUARD_Q[by].en]);
    const text = r.lines.join('\n');
    assert.match(text, new RegExp(`: the tests after 05-01 ${said}$`, 'm'));
    assert.match(text, new RegExp(`: the last test run ${said.split(':')[0]} and was ended: it names no red test, so no fixer; the tests run again$`, 'm'));
    assert.doesNotMatch(text, /ran out of time|tests red after|time limit/);
    assert.equal(readLaneStatus(r.root, '5').reason, `phase 5 build stopped at step build: ${GUARD_Q[by].en.replace(/^Phase 5: | What should the build do\?$/g, '').replace(/\.$/, '')}`);
  }
});

test('#39 the full run a guard ended twice: no fixer, the full run once more, the guard\'s card', LIMIT, async (t) => {
  const { r, ctx, full } = await fullRig(t, [{ code: 124, out: `............${HUNGRY}\n` }, { code: 124, out: `tests/test_slow.py::test_waits ${HUNGRY}\n` }]);
  const seen = answerAll(t, r.root, 2);
  assert.equal(await runStep(ctx, 'tests'), 'stopped', r.lines.join('\n'));
  assert.equal(fixers(r).length, 0);
  assert.equal(full().length, 2);
  assert.deepEqual(seen.map((q) => q.question), [GUARD_Q.memory.en]);
  assert.ok(seen[0].details.includes('the test running when the run was ended: tests/test_slow.py::test_waits'), seen[0].details.join('\n'));
  const text = r.lines.join('\n');
  assert.match(text, /: the full test run ran out of memory: TURBO_FULL=1 turbo-run test-changed was ended, it had asked for 33\.1 GB on a machine of 31\.8 GB with 0\.9 GB free \(build\.test_memory_pct\); it names no red test$/m);
  assert.match(text, /: the last full test run ran out of memory and was ended: it names no red test, so nothing runs alone and no fixer; the full run runs again$/m);
  assert.equal(readLaneStatus(r.root, '5').reason, "phase 5 build stopped at step tests: the test run took too much of this machine's memory and was ended, so it says nothing about the code");
});

// v0.13.4
test('a run Windows ended with what held it together, once: the full run runs again without a fixer or a card, and the phase goes on', LIMIT, async (t) => {
  const { r, ctx, full } = await fullRig(t, [{ code: 124, out: `............${LOST}\n` }, { code: 0, out: '5 passed\n' }]);
  assert.equal(await runStep(ctx, 'tests'), 'done', r.lines.join('\n'));
  assert.deepEqual([fixers(r).length, full().length, readQuestions(r.root, '5').length], [0, 2, 0]);
  assert.match(r.lines.join('\n'), /: the last full test run lost its processes and was ended: it names no red test, so nothing runs alone and no fixer; the full run runs again$/m);
});

test('the runs of a build go on without a job object: said once in its log, whatever number of runs follows', LIMIT, async (t) => {
  const { r, ctx } = await slowSlice(t, {});
  fs.writeFileSync(NO_JOB, 'silent');
  t.after(() => fs.rmSync(NO_JOB, { force: true }));
  assert.equal(await runStep(ctx, 'build'), 'done', r.lines.join('\n'));
  assert.equal(await runStep(ctx, 'tests'), 'done', r.lines.join('\n'));
  const said = r.lines.filter((l) => /without a Windows job object/.test(l));
  assert.equal(said.length, 1, r.lines.join('\n'));
  assert.match(said[0], /: warn: PowerShell did not answer within 20 s: /);
});

// Every wrapper a build starts for a test run gets the guards of the config, with the log that run writes to: the merge's
// run (runMergeTests) and the full run through the build's own turbo runner. The wrappers are seen through NODE_OPTIONS.
test('#39 the test runs of a build get the guards the config names, each with its own log; a config that cannot be read gives none', LIMIT, async (t) => {
  const dir = tmpDir('argv');
  const seen = path.join(dir, 'argv.jsonl');
  const spy = path.join(dir, 'spy.cjs').replace(/\\/g, '/');
  fs.writeFileSync(spy, `if (/tree-timeout\\.mjs$/.test(process.argv[1] ?? '')) require('fs').appendFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`);
  const before = process.env.NODE_OPTIONS;
  t.after(() => {
    if (before === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = before;
  });
  const { r, ctx } = await slowSlice(t, { config: { build: { test_silence_min: 10, test_memory_pct: 80 } } });
  process.env.NODE_OPTIONS = `${before ?? ''} --require "${spy}"`.trim();
  assert.equal(await runStep(ctx, 'build'), 'done', r.lines.join('\n'));
  assert.equal(await runStep(ctx, 'tests'), 'done', r.lines.join('\n'));
  const runs = fs.readFileSync(seen, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((a) => a.includes('test-changed'));
  assert.equal(runs.length, 2, JSON.stringify(runs));
  for (const [i, name] of [[0, /^tests-[0-9a-f]{7}\.log$/], [1, /^tests-full-\d+\.log$/]]) {
    // (#63) a merge's run knows the longer limit too, and the line of its log that gives it that
    const [ms, whole, silence, log, memory, ...rest] = runs[i];
    assert.equal(whole, `--whole-tree=${NO_JOB}`, 'its processes are kept together (#64)');
    const command = rest.indexOf(process.execPath);
    assert.deepEqual([ms, silence, memory, rest.slice(0, command).map((x) => x.split('=')[0])], i ? ['7200000', '--silence-ms=600000', '--memory-pct=80', []] : ['1800000', '--silence-ms=600000', '--memory-pct=80', ['--log', '--full-ms', '--full-line']]);
    if (!i) assert.deepEqual(rest.slice(0, 3), [log, '--full-ms=7200000', `--full-line=${queue.RAN_FULL.source}`]);
    assert.match(path.basename(log), name);
    assert.ok(log.startsWith('--log=') && fs.existsSync(log.slice(6)), log);
  }
  const root = tmpDir('guards');
  fs.mkdirSync(path.join(root, '.planning', 'turbo'), { recursive: true });
  const put = (text) => fs.writeFileSync(path.join(root, '.planning', 'turbo', 'config.json'), text);
  put('{}');
  assert.deepEqual(queue.testGuards(root, 'x.log'), ['--memory-pct=100'], 'the defaults: no silence guard');
  put(JSON.stringify({ build: { test_memory_pct: 0 } }));
  assert.deepEqual(queue.testGuards(root, 'x.log'), []);
  put('{ broken');
  assert.deepEqual(queue.testGuards(root, 'x.log'), []);
});
