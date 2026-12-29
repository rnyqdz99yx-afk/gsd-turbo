import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildRig, claudeHome, summaryText } from './helpers/build-fake.mjs';
import { compactPlan } from './helpers/slices.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { adoptRound, conditionFiles, distinctTests, endedByShutdown, neededPaths, planWithFiles, openBuild, resetTime, runBuild, runStep, setStep, wideningOf } from '../lib/build.mjs';
import { askOwner, markDelivered, readQuestions } from '../lib/questions.mjs';
import { answerQuestion } from '../lib/answers.mjs';
import { readLaneStatus } from '../lib/run-status.mjs';
import { clearAttend, writeAttend } from '../lib/attend.mjs';
import { loadBuildState, reconcileBuildState, setSlice } from '../lib/build-queue.mjs';
import { writeOwnerStop } from '../lib/autostart.mjs';
import { runDir } from '../lib/paths.mjs';
import { appendInbox } from '../lib/inbox.mjs';
import { writeLimitReset } from '../lib/limit-reset.mjs';
import { TREE_MARK } from './fixtures/red-runs.mjs';

const H = claudeHome();
after(() => H.restore());
const REL = '.planning/phases/05-demo';
const OQ = 'Need you.\n## OWNER QUESTION\nQuestion: Which greeting should the bot use?\nContext: Two styles fit.\nOptions:\n1. Formal — Hello, Ann (recommended)\n2. Casual — Hi, Ann';
const spec = (name, expect) => `const test = require('node:test');\nconst assert = require('node:assert');\ntest('${name}', () => assert.equal(require('../src/${name}.js')(), ${expect}));\n`;
const files = (name, { value = 1, expect = 1 } = {}) => ({ [`src/${name}.js`]: `module.exports = () => ${value};\n`, [`test/${name}.test.js`]: spec(name, expect) });
const plan = (id, name, o = {}) => compactPlan({ id, files: [`src/${name}.js`, `test/${name}.test.js`], ...o });
const FOUR = {
  '05-01': plan('05-01', 'a'),
  '05-02': plan('05-02', 'b', { reqs: ['DEMO-02'] }),
  '05-03': plan('05-03', 'c', { wave: 2, deps: ['05-02'] }),
  '05-04': plan('05-04', 'd'),
};
const BUILT = { '05-01': { files: files('a') }, '05-02': { files: files('b') }, '05-03': { files: files('c') }, '05-04': { files: files('d') } };

// A build project with these plans committed and adopted as the round's slices; ctx released after the test.
async function loopRig(t, { plans = FOUR, slices = BUILT, config = {}, script = {}, before = null } = {}) {
  const r = await buildRig({ project: { config }, script: { slices, ...script } });
  for (const [id, text] of Object.entries(plans)) r.write(`${REL}/${id}-PLAN.md`, text);
  r.commit('docs: plans');
  if (before) before(r);
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => ctx.release());
  ctx.state.base = r.git('rev-parse', 'HEAD');
  adoptRound(ctx, { round: 0 });
  return { ...r, ctx };
}

// Calls fn every 15 ms until it returns true (or the test ends).
function every(t, fn) {
  const timer = setInterval(() => {
    try {
      if (fn()) clearInterval(timer);
    } catch { /* a git lock: again next time */ }
  }, 15);
  t.after(() => clearInterval(timer));
}
const answer = (root, id, option) => answerQuestion({ root, phase: '5', id, option, by: 'pane', laneRunning: true });
const openCard = (root) => readQuestions(root, '5').find((q) => q.state === 'open');
const read = (r, rel) => fs.readFileSync(path.join(r.root, ...rel.split('/')), 'utf8');
const merges = (r) => Number(r.git('rev-list', '--merges', '--count', 'HEAD'));

test('slices run in parallel and an owner question holds only its dependents', async (t) => {
  const r = await loopRig(t, { slices: { ...BUILT, '05-02': { files: files('b'), ask: OQ } } });
  const { root, ctx } = r;
  let answeredAt = null;
  let statusSeen = null;
  every(t, () => {
    statusSeen ??= readLaneStatus(root, '5');
    const s = ctx.state.slices;
    if (answeredAt || s['05-01'].state !== 'merged' || s['05-04'].state !== 'merged' || openCard(root)?.id !== 'ask-1') return false;
    answer(root, 'ask-1', 1);
    answeredAt = Date.now();
    return false;
  });
  assert.equal(await runStep(ctx, 'build'), 'done');
  const s = ctx.state.slices;
  for (const id of ['05-01', '05-04']) assert.ok(Date.parse(s[id].at.dispatched) < answeredAt, `${id} ran while the card waited`);
  assert.ok(Date.parse(s['05-03'].at.dispatched) >= Date.parse(s['05-02'].at.merged));
  const first = s['05-02'].sessions[0].id;
  assert.ok(r.f.calls().some((c) => c.argv.slice(-2).join(' ') === `--resume ${first}`));
  assert.deepEqual(Object.values(s).map((x) => [x.state, x.tests]), Array(4).fill(['merged', 'green']));
  assert.equal(merges(r), 4);
  assert.equal(statusSeen, null);
  assert.equal(readLaneStatus(root, '5'), null);
  assert.deepEqual(readQuestions(root, '5').map((q) => [q.id, q.state, q.held]), [['ask-1', 'delivered', true]]);
});

test('a red merge stops new slices; one fixer fixes it; the retest clears it', async (t) => {
  const plans = { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b', { reqs: ['DEMO-02'] }) };
  const r = await loopRig(t, {
    plans,
    config: { build: { max_builders: 1 } },
    slices: { '05-01': { files: files('a', { value: 1, expect: 2 }) }, '05-02': { files: files('b') } },
    script: { fixes: [{ files: { 'src/a.js': 'module.exports = () => 2;\n' }, message: 'fix(05): the red test', result: 'fixed' }] },
  });
  let seen = null;
  every(t, () => {
    if (r.ctx.state.red?.after === '05-01') seen = r.ctx.state.slices['05-02'].state;
    return seen !== null;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.equal(seen, 'waiting');
  const fixer = r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer'));
  assert.equal(fixer.length, 1);
  assert.match(fixer[0].stdin, /is the output of tests that failed after a merge/);
  assert.equal(r.ctx.state.red, null);
  assert.equal(r.ctx.state.slices['05-02'].state, 'merged');
  assert.equal(r.a.acts().filter((x) => x.role === 'fixer').length, 1);
});

test('red after the fix stops for the owner', async (t) => {
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a') },
    slices: { '05-01': { files: files('a', { value: 1, expect: 2 }) } },
    script: { fixes: [{ files: {}, result: 'nothing to change' }] },
  });
  every(t, () => {
    const q = openCard(r.root);
    if (!q) return false;
    assert.equal(q.held, true);
    assert.match(q.question, /the tests stay red after one fix/);
    // v0.8.1: the card says what is red and that it is the red from before the fix; the details name the test and the log
    assert.equal(q.context, 'Red tests now: 1. They are the same tests as before the fix: it did not help.');
    assert.equal(q.header, 'Tests');
    assert.match(q.details[0], /^red now \(1\): test[\\/]a\.test\.js > a$/);
    assert.match(q.details[1], /^red before the fix \(1\): test[\\/]a\.test\.js > a$/);
    assert.match(q.details.at(-1), /^log: .*tests-/);
    answer(r.root, q.id, 2);
    return true;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'stopped');
  const st = readLaneStatus(r.root, '5');
  assert.deepEqual([st.status, st.reason], ['failed', 'phase 5 build stopped at step build: the tests stay red after one fix']);
  assert.equal(r.ctx.state.red.tries, 1, 'the fix round the status line shows');
  // the next run (turbo-run resume 5) tries the step afresh: one more fixer, then a new card
  r.a.set({ fixes: [{ files: {}, result: 'nothing to change' }] });
  every(t, () => {
    const q = openCard(r.root);
    if (!q) return false;
    answer(r.root, q.id, 2);
    return true;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'stopped');
  assert.deepEqual(readQuestions(r.root, '5').map((q) => q.id).sort(), ['ask-1', 'ask-2']);
  assert.equal(r.a.acts().filter((x) => x.role === 'fixer').length, 2);
  assert.equal(r.ctx.state.red.tries, 2);
});

test('a red a later, unmerged, test-editing slice will fix is deferred, not halted', async (t) => {
  // 05-01 changes its source to a new value; the test that 05-02 will update still expects the old value -> red after
  // 05-01 merges, and the fixer (scoped to 05-01 = src/a.js) cannot touch the test. 05-02 edits test/a.test.js to the
  // new value -> green. No owner card; the phase finishes.
  const r = await loopRig(t, {
    plans: {
      '05-01': compactPlan({ id: '05-01', files: ['src/a.js'] }),
      '05-02': compactPlan({ id: '05-02', files: ['test/a.test.js'], deps: ['05-01'] }),
    },
    config: { build: { max_builders: 1 } },
    slices: {
      '05-01': { files: { 'src/a.js': 'module.exports = () => 2;\n' } },
      '05-02': { files: { 'test/a.test.js': spec('a', 2) } },
    },
    script: { fixes: [{ files: {}, result: 'nothing to change' }] },
    before: (r) => {
      r.write('src/a.js', 'module.exports = () => 1;\n');
      r.write('test/a.test.js', spec('a', 1));
      r.commit('feat: a is green at the phase base');
    },
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.deepEqual(readQuestions(r.root, '5').map((q) => q.id), [], 'no owner card was raised');
  const s = r.ctx.state.slices;
  assert.deepEqual([s['05-01'].state, s['05-01'].tests], ['merged', 'green']);
  assert.deepEqual([s['05-02'].state, s['05-02'].tests], ['merged', 'green']);
  assert.equal(r.ctx.state.red, null);
  assert.equal(r.ctx.state.pendingRed ?? null, null, 'the deferred red was cleared');
});

// The deferred red, after the live run of 2026-11-11 (a phase where three slices each break suites that three later
// slices migrate). The phase base has src/<name>.js returning 1 and its test expecting 1.
const greenBase = (...names) => (r) => {
  for (const n of names) for (const [f, text] of Object.entries(files(n))) r.write(f, text);
  r.commit('feat: green at the phase base');
};
const src = (name, value) => ({ [`src/${name}.js`]: `module.exports = () => ${value};\n` });
const fixerActs = (r) => r.a.acts().filter((x) => x.role === 'fixer').length;
const logOf = (r) => fs.readFileSync(path.join(r.root, '.planning', 'turbo', 'logs', 'supervisor.log'), 'utf8');
// Stop here (the last option) on every card, so a build that asks ends instead of waiting. -> the questions asked
function stopOnCard(t, r) {
  const asked = [];
  every(t, () => {
    const q = openCard(r.root);
    if (!q) return false;
    asked.push(q.question);
    // Stop here: the last option, or the first where the card recommends it
    answer(r.root, q.id, q.options.findIndex((o) => o.label === 'Stop here') + 1 || q.options.length);
    return false;
  });
  return asked;
}

// the live defect: a restart while the branch was red merged two finished slices untested; the retest was deferred,
// nothing could be dispatched in that pass (a merged slice not yet tested holds the queue), and the loop read "nothing
// in flight" as "no slice left": it took the deferred red back and started a fixer with no test output (a crash, the
// supervisor's relaunch, the same again)
test('after a restart with slices merged untested, a deferred red waits for the slices ahead', async (t) => {
  const r = await loopRig(t, {
    plans: {
      '05-01': compactPlan({ id: '05-01', files: ['src/a.js'] }),
      '05-02': plan('05-02', 'b', { reqs: ['DEMO-02'] }),
      '05-03': plan('05-03', 'c', { reqs: ['DEMO-03'] }),
      '05-04': compactPlan({ id: '05-04', files: ['test/a.test.js'], deps: ['05-01'], reqs: ['DEMO-04'] }),
    },
    slices: {
      '05-01': { files: src('a', 2) },
      '05-02': { files: files('b'), delayMs: 3000 },
      '05-03': { files: files('c'), delayMs: 3000 },
      '05-04': { files: { 'test/a.test.js': spec('a', 2) } },
    },
    script: { fixes: [{ files: {}, result: 'nothing to change' }] },
    before: greenBase('a'),
  });
  // the owner sits down right after 05-01's merge: its tests turn the branch red, 05-02 and 05-03 finish and wait
  r.ctx.deps.checkpoint = (n) => {
    if (n === 'merged:05-01') writeAttend(r.root, '5');
  };
  assert.equal(await runStep(r.ctx, 'build'), 'paused');
  assert.equal(r.ctx.state.red.after, '05-01');
  assert.deepEqual(['05-02', '05-03'].map((id) => r.ctx.state.slices[id].state), ['running', 'running']);
  // turbo-run build 5 --resume (lib/build.mjs resumeState): the hold ends, the reconcile merges the finished slices
  clearAttend(r.root, '5');
  r.ctx.deps.checkpoint = () => {};
  r.ctx.state.hold = null;
  r.ctx.save();
  r.ctx.state = reconcileBuildState(r.root, r.ctx.runDir, '5', { alive: () => false, now: r.ctx.deps.now() }).state;
  assert.deepEqual(['05-02', '05-03'].map((id) => [r.ctx.state.slices[id].state, r.ctx.state.slices[id].tests]), [['merged', null], ['merged', null]]);
  const asked = stopOnCard(t, r);
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.deepEqual(asked, [], 'no owner card');
  assert.equal(fixerActs(r), 1, 'the one fixer of the first red; none for the deferred red');
  assert.deepEqual(Object.values(r.ctx.state.slices).map((x) => [x.state, x.tests]), Array(4).fill(['merged', 'green']));
  assert.deepEqual([r.ctx.state.red, r.ctx.state.pendingRed ?? null], [null, null]);
});

// test-changed --merge runs what one merge's files reach: its green says nothing of the tests put off
test('a green run of an unrelated merge does not clear the deferred red: the phase is tested as it stands at the end', async (t) => {
  const r = await loopRig(t, {
    plans: {
      // a green slice first: the full green run the later, targeted runs start from
      '05-01': plan('05-01', 'z'),
      '05-02': compactPlan({ id: '05-02', files: ['src/a.js'], deps: ['05-01'], reqs: ['DEMO-02'] }),
      '05-03': plan('05-03', 'b', { reqs: ['DEMO-03'] }),
      // built on the breaker and changes an existing test, but not the red one
      '05-04': plan('05-04', 'c', { deps: ['05-02'], reqs: ['DEMO-04'] }),
    },
    config: { build: { max_builders: 1 } },
    slices: { '05-01': { files: files('z') }, '05-02': { files: src('a', 2) }, '05-03': { files: files('b') }, '05-04': { files: files('c', { value: 3, expect: 3 }) } },
    script: { fixes: [{ files: {}, result: 'nothing to change' }, { files: src('a', 1), message: 'fix(05): a as its test wants it', result: 'fixed' }] },
    before: greenBase('a', 'c'),
  });
  const asked = stopOnCard(t, r);
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.deepEqual(asked, [], 'no owner card');
  assert.match(logOf(r), /no slice left to clear the deferred red/);
  const fixer = r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer'));
  assert.equal(fixer.length, 2, 'the first red\'s fixer, and one more when no slice was left to fix it');
  assert.match(fixer[1].stdin, /tests-retest-\d+\.log is the output of tests that failed after a merge/);
  // v0.11.0: no slice was left to clear it, so the red is the phase's: the fixer works within every merged slice's files
  assert.ok(fixer[1].stdin.includes("The phase's slices, merged together, turned these tests red"), fixer[1].stdin);
  const scope = fixer[1].stdin.split("Change only the files of the phase's slices: ")[1]?.split('. Code checks')[0] ?? '';
  assert.deepEqual(scope.split(', ').sort(), ['src/a.js', 'src/b.js', 'src/c.js', 'src/z.js', 'test/b.test.js', 'test/c.test.js', 'test/z.test.js'], scope);
  assert.match(logOf(r), /the red after 05-02 is fixed now, within the files of the phase's slices/);
  assert.equal(read(r, 'src/a.js'), 'module.exports = () => 1;\n');
  assert.deepEqual(Object.values(r.ctx.state.slices).map((x) => [x.state, x.tests]), Array(4).fill(['merged', 'green']));
  assert.deepEqual([r.ctx.state.red, r.ctx.state.pendingRed ?? null], [null, null]);
});

test('a second planned break joins the deferred red without a fixer round or a card', async (t) => {
  const r = await loopRig(t, {
    plans: {
      '05-01': compactPlan({ id: '05-01', files: ['src/a.js'] }),
      '05-02': compactPlan({ id: '05-02', files: ['src/b.js'], reqs: ['DEMO-02'] }),
      '05-03': compactPlan({ id: '05-03', files: ['test/a.test.js', 'test/b.test.js'], deps: ['05-01', '05-02'], reqs: ['DEMO-03'] }),
    },
    config: { build: { max_builders: 1 } },
    slices: {
      '05-01': { files: src('a', 2) },
      '05-02': { files: src('b', 2) },
      '05-03': { files: { 'test/a.test.js': spec('a', 2), 'test/b.test.js': spec('b', 2) } },
    },
    script: { fixes: [{ files: {}, result: 'nothing to change' }] },
    before: greenBase('a', 'b'),
  });
  const asked = stopOnCard(t, r);
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.deepEqual(asked, [], 'no owner card');
  assert.equal(fixerActs(r), 1, 'the first break\'s fixer only');
  assert.match(logOf(r), /tests red after 05-02 \(.*\): a slice ahead is built on 05-02 and edits tests; put off until no slice ahead edits tests/);
  assert.deepEqual(Object.values(r.ctx.state.slices).map((x) => [x.state, x.tests]), Array(3).fill(['merged', 'green']));
  assert.deepEqual([r.ctx.state.red, r.ctx.state.pendingRed ?? null], [null, null]);
});

// a merge's tests run on the branch as it stands: after a restart several merges wait for their tests at once, and the
// run of the first is red by a later one's planned break too
test('after a crash, a red found while other merges wait for their tests is told by their planned breaks too', async (t) => {
  const r = await loopRig(t, {
    plans: {
      '05-01': compactPlan({ id: '05-01', files: ['src/a.js'] }),
      '05-02': plan('05-02', 'b', { reqs: ['DEMO-02'] }),
      '05-03': compactPlan({ id: '05-03', files: ['src/c.js'], reqs: ['DEMO-03'] }),
      '05-04': compactPlan({ id: '05-04', files: ['test/a.test.js', 'test/c.test.js'], deps: ['05-01', '05-03'], reqs: ['DEMO-04'] }),
    },
    slices: {
      '05-01': { files: src('a', 2) },
      // 05-02 ends well before 05-03: it is merged first
      '05-02': { files: files('b'), delayMs: 1500 },
      '05-03': { files: src('c', 2), delayMs: 5000 },
      '05-04': { files: { 'test/a.test.js': spec('a', 2), 'test/c.test.js': spec('c', 2) } },
    },
    script: { fixes: [{ files: {}, result: 'nothing to change' }] },
    before: greenBase('a', 'c'),
  });
  // the red after 05-01 is put off; 05-02 is merged and the build dies before its tests, 05-03 built and not merged
  r.ctx.deps.checkpoint = (n) => {
    if (n === 'merged:05-02') throw new Error('crash');
  };
  await assert.rejects(runStep(r.ctx, 'build'), /crash/);
  assert.equal(r.ctx.state.pendingRed.after, '05-01');
  assert.equal(r.ctx.state.slices['05-03'].state, 'running');
  r.ctx.release();
  // turbo-run build 5 --resume: the reconcile merges 05-03; 05-02's tests then run with 05-03's break in the branch
  const ctx = await openBuild(r.root, '5', { resume: true, deps: { ...r.deps, checkpoint: () => {} } });
  t.after(() => ctx.release());
  ctx.state = reconcileBuildState(r.root, ctx.runDir, '5', { alive: () => false, now: ctx.deps.now() }).state;
  assert.deepEqual(['05-02', '05-03'].map((id) => [ctx.state.slices[id].state, ctx.state.slices[id].tests]), [['merged', null], ['merged', null]]);
  const asked = stopOnCard(t, r);
  assert.equal(await runStep(ctx, 'build'), 'done');
  assert.deepEqual(asked, [], 'no owner card');
  assert.equal(fixerActs(r), 1, 'no fixer for 05-02: the new red test is 05-03\'s planned break');
  assert.match(logOf(r), /tests red after 05-02 \(.*\): a slice ahead is built on 05-03 and edits tests; put off/);
  assert.deepEqual(Object.values(ctx.state.slices).map((x) => [x.state, x.tests]), Array(4).fill(['merged', 'green']));
  assert.deepEqual([ctx.state.red, ctx.state.pendingRed ?? null], [null, null]);
});

test('a new break no slice ahead is built on gets its fixer and the owner\'s card, deferred red or not', async (t) => {
  const r = await loopRig(t, {
    plans: {
      '05-01': compactPlan({ id: '05-01', files: ['src/a.js'] }),
      '05-02': plan('05-02', 'b', { reqs: ['DEMO-02'] }),
      '05-03': compactPlan({ id: '05-03', files: ['test/a.test.js'], deps: ['05-01'], reqs: ['DEMO-03'] }),
    },
    config: { build: { max_builders: 1 } },
    slices: {
      '05-01': { files: src('a', 2) },
      '05-02': { files: files('b', { value: 1, expect: 2 }) },
      '05-03': { files: { 'test/a.test.js': spec('a', 2) } },
    },
    script: { fixes: [{ files: {}, result: 'nothing to change' }, { files: {}, result: 'nothing to change' }] },
    before: greenBase('a'),
  });
  const asked = stopOnCard(t, r);
  assert.equal(await runStep(r.ctx, 'build'), 'stopped');
  assert.equal(asked.length, 1);
  assert.match(asked[0], /the tests stay red after one fix/);
  const fixer = r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer'));
  assert.equal(fixer.length, 2);
  assert.ok(fixer[1].stdin.includes('Change only the files of slice 05-02: src/b.js, test/b.test.js.'), fixer[1].stdin);
  // the tests put off are not this slice's: its fixer is told only what its merge turned red
  assert.ok(fixer[1].stdin.includes('The merge of slice 05-02 turned these tests red: "test/b.test.js > b".'), fixer[1].stdin);
  assert.equal(r.ctx.state.red.after, '05-02');
  assert.equal(r.ctx.state.pendingRed.after, '05-01', 'the planned break stays deferred');
  assert.equal(r.ctx.state.slices['05-03'].state, 'waiting', 'nothing new started while red');
});

// where every merge runs the whole suite, every merge is red by the tests put off: a join that waited for the running
// builders gave one merge per builder session
test('a red that joins the deferred red does not wait for the running builders: the free seat is filled at once', async (t) => {
  const marker = path.join(tmpDir('seat'), 'next-dispatched');
  const r = await loopRig(t, {
    plans: {
      '05-01': compactPlan({ id: '05-01', files: ['src/a.js'] }),
      '05-02': plan('05-02', 'b', { deps: ['05-01'], reqs: ['DEMO-02'] }),
      '05-03': plan('05-03', 'c', { deps: ['05-01'], reqs: ['DEMO-03'] }),
      '05-04': plan('05-04', 'd', { deps: ['05-01'], reqs: ['DEMO-04'] }),
      '05-05': compactPlan({ id: '05-05', files: ['test/a.test.js'], deps: ['05-02', '05-03', '05-04'], reqs: ['DEMO-05'] }),
    },
    config: { build: { max_builders: 2 } },
    slices: {
      '05-01': { files: src('a', 2) },
      '05-02': { files: files('b') },
      // builds until 05-04 is dispatched: that needs the seat 05-02 left, while the branch is red by the test put off
      '05-03': { files: files('c'), waitFor: marker },
      '05-04': { files: files('d') },
      '05-05': { files: { 'test/a.test.js': spec('a', 2) } },
    },
    script: { fixes: [{ files: {}, result: 'nothing to change' }] },
    before: greenBase('a'),
  });
  every(t, () => {
    if (r.ctx.state.slices['05-04'].state === 'waiting') return false;
    fs.writeFileSync(marker, '');
    return true;
  });
  const asked = stopOnCard(t, r);
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.deepEqual(asked, [], 'no owner card');
  assert.equal(fs.existsSync(`${marker}.capped`), false, '05-04 was dispatched while 05-03 was still building');
  assert.deepEqual(Object.values(r.ctx.state.slices).map((x) => [x.state, x.tests]), Array(5).fill(['merged', 'green']));
});

// «edits a test» means: changes a test that exists. A slice that only adds its own new test file fixes nobody's red.
test('a slice ahead that only adds a test of its own makes no break planned: the fixer, then the owner\'s card', async (t) => {
  const r = await loopRig(t, {
    plans: {
      '05-01': compactPlan({ id: '05-01', files: ['src/a.js'] }),
      // built on the breaker, with a new test file of its own
      '05-02': plan('05-02', 'b', { deps: ['05-01'], reqs: ['DEMO-02'] }),
    },
    config: { build: { max_builders: 1 } },
    slices: { '05-01': { files: src('a', 2) }, '05-02': { files: files('b') } },
    script: { fixes: [{ files: {}, result: 'nothing to change' }] },
    before: greenBase('a'),
  });
  const asked = stopOnCard(t, r);
  assert.equal(await runStep(r.ctx, 'build'), 'stopped');
  assert.equal(asked.length, 1);
  assert.match(asked[0], /the tests stay red after one fix/);
  assert.equal(fixerActs(r), 1);
  assert.equal(r.ctx.state.pendingRed ?? null, null, 'nothing was put off');
  assert.equal(r.ctx.state.slices['05-02'].state, 'waiting', 'nothing new started while red');
});

test('a run red as a whole (no failing test to tell it by) is never deferred', async (t) => {
  const r = await loopRig(t, {
    plans: {
      '05-01': compactPlan({ id: '05-01', files: ['src/boom.js'] }),
      // changes an existing test and is built on 05-01: by its tests alone the break would count as planned
      '05-02': compactPlan({ id: '05-02', files: ['test/a.test.js'], deps: ['05-01'], reqs: ['DEMO-02'] }),
    },
    config: { build: { max_builders: 1 }, test: { full: 'node tests.cjs' } },
    slices: { '05-01': { files: { 'src/boom.js': 'module.exports = 1;\n' } }, '05-02': { files: { 'test/a.test.js': spec('a', 2) } } },
    script: { fixes: [{ files: {}, result: 'nothing to change' }] },
    before: (r) => {
      // the project's test command: once src/boom.js is there it ends with exit code 3 and names no test
      r.write('tests.cjs', "process.exit(require('node:fs').existsSync('src/boom.js') ? 3 : 0);\n");
      r.write('test/a.test.js', spec('a', 1));
      r.commit('test: a test command that crashes with src/boom.js');
    },
  });
  const asked = stopOnCard(t, r);
  assert.equal(await runStep(r.ctx, 'build'), 'stopped');
  assert.equal(asked.length, 1);
  assert.match(asked[0], /the tests stay red after one fix/);
  assert.equal(r.ctx.state.pendingRed ?? null, null);
  assert.equal(r.ctx.state.slices['05-02'].state, 'waiting', 'nothing new started while red');
});

// #48 (demo-app 47-03, 2026-12-15): the breaking slice's own plan names the later slice that updates its red tests.
// 05-01 breaks test/a.test.js, which 05-02 (built on it) updates.
const declaring = (line) => ({
  '05-01': compactPlan({ id: '05-01', files: ['src/a.js'] }).replace('</objective>', `${line}\n</objective>`),
  '05-02': compactPlan({ id: '05-02', files: ['test/a.test.js'], deps: ['05-01'], reqs: ['DEMO-02'] }),
});
const declaredRig = (t, line) => loopRig(t, {
  plans: declaring(line),
  config: { build: { max_builders: 1 } },
  slices: { '05-01': { files: src('a', 2) }, '05-02': { files: { 'test/a.test.js': spec('a', 2) } } },
  script: { fixes: [{ files: {}, result: 'nothing to change' }] },
  before: greenBase('a'),
});

test('#48: a first red its slice\'s own plan declares until a later slice is put off at once: no fixer, no card', async (t) => {
  const r = await declaredRig(t, '- Decision (slicer): a returns 2 — its test is updated in 05-02.');
  const asked = stopOnCard(t, r);
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.deepEqual(asked, [], 'no owner card');
  assert.equal(fixerActs(r), 0, 'no fixer for the red the plan declares');
  assert.match(logOf(r), /tests red after 05-01 \(.*\): the plan of 05-01 declares it until 05-02; put off until no slice ahead edits tests/);
  assert.deepEqual(Object.values(r.ctx.state.slices).map((x) => [x.state, x.tests]), Array(2).fill(['merged', 'green']));
  assert.deepEqual([r.ctx.state.red, r.ctx.state.pendingRed ?? null], [null, null]);
});

// v0.13.1 (a project of turbo's user): a guard compares the code with a report; the slice that renews the report edits no test file
const GUARD = "const test = require('node:test');\nconst assert = require('node:assert');\nconst fs = require('node:fs');\ntest('guard', () => assert.equal(require('../src/a.js')(), Number(fs.readFileSync('data/report.txt', 'utf8'))));\n";
const guardRig = (t, { listed, report = '2\n', fixes = [] }) => loopRig(t, {
  plans: {
    '05-01': compactPlan({ id: '05-01', files: ['src/a.js'], extra: listed ? [`expected_red: ["${listed}"]`] : [] }),
    '05-02': compactPlan({ id: '05-02', files: ['data/report.txt'], wave: 2, deps: ['05-01'] }),
  },
  before: (x) => {
    for (const [f, text] of Object.entries({ ...src('a', 1), 'test/a.test.js': GUARD, 'data/report.txt': '1\n' })) x.write(f, text);
    x.commit('feat: a, its report and the guard');
  },
  slices: { '05-01': { files: src('a', 2) }, '05-02': { files: { 'data/report.txt': report } } },
  script: { fixes },
});

test('expected_red: a red whose tests the plan lists waits for the slice that closes it, though that one edits no test', async (t) => {
  const r = await guardRig(t, { listed: '05-02: test/a.test.js' });
  const asked = stopOnCard(t, r);
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual([asked, fixerActs(r)], [[], 0]);
  assert.match(logOf(r), /tests red after 05-01 \(.*guard.*\): the plan of 05-01 lists it as expected until 05-02; put off/);
  assert.deepEqual([r.ctx.state.red, r.ctx.state.pendingRed ?? null], [null, null]);
});

test('expected_red: still red once its closing slice is merged is a red as any other; a test it does not list keeps its fixer', async (t) => {
  const still = await guardRig(t, { listed: '05-02: test/a.test.js', report: '3\n', fixes: [{ files: src('a', 3), message: 'fix(05): a', result: 'fixed' }] });
  const a = stopOnCard(t, still);
  assert.equal(await runStep(still.ctx, 'build'), 'done', still.lines.join('\n'));
  assert.deepEqual([a, fixerActs(still)], [[], 1]);
  assert.ok(logOf(still).indexOf('fixing the red tests') > logOf(still).indexOf('merged 05-02'), 'not before the closing slice');
  const other = await guardRig(t, { listed: '05-02: test/b.test.js', fixes: [{ files: src('a', 1), message: 'fix(05): a', result: 'fixed' }] });
  stopOnCard(t, other);
  await runStep(other.ctx, 'build');
  assert.ok(logOf(other).indexOf('fixing the red tests after 05-01') > 0, other.lines.join('\n'));
  assert.doesNotMatch(logOf(other), /lists it as expected/);
});

// The independent read of 0.13.1: what a listed red meets beside it, and once its closing slice is merged. guard(<name>):
// src/<name>.js against data/<name>.txt, which a later slice renews.
const guard = (name) => ({ [`test/${name}.test.js`]: GUARD.replace("test('guard'", `test('guard ${name}'`).replace('../src/a.js', `../src/${name}.js`).replace('data/report.txt', `data/${name}.txt`) });
const report = (name, value) => ({ [`data/${name}.txt`]: `${value}\n` });
const listing = (id, name, { until, ...o } = {}) => compactPlan({ id, files: [`src/${name}.js`], ...(until ? { extra: [`expected_red: [${until.map((x) => `"${x}"`).join(', ')}]`] } : {}), ...o });
const guarded = (...names) => (x) => {
  for (const n of names) for (const [f, text] of Object.entries({ ...src(n, 1), ...guard(n), ...report(n, 1) })) x.write(f, text);
  x.commit('feat: the code, its reports and their guards');
};
const fixersOf = (r) => r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer'));
const settled = (r) => [r.ctx.state.red, r.ctx.state.pendingRed ?? null];

// (the same read) jest names a failing file on a line of its own and its tests below it with no file: no list ever counted
test('expected_red under a runner that names the file apart from its tests (jest): put off when every failing file is listed', async (t) => {
  // prints what jest prints for each red file: the guard of a, and c's test
  const jest = "const fs = require('node:fs');\nlet red = 0;\nconst check = (file, name, ok) => { if (ok) return console.log('PASS ' + file); red = 1; console.log('FAIL ' + file + '\\n  \u25cf ' + name + '\\n\\n    expect(received).toBe(expected)\\n'); };\ncheck('test/a.test.js', 'guard \u203a compares', require('./src/a.js')() === Number(fs.readFileSync('data/a.txt', 'utf8')));\ncheck('test/c.test.js', 'c \u203a is 1', require('./src/c.js')() === 1);\nprocess.exit(red);\n";
  const r = await loopRig(t, {
    plans: {
      '05-01': listing('05-01', 'a', { until: ['05-03: test/a.test.js'], files: ['src/a.js', 'src/c.js'] }),
      '05-02': listing('05-02', 'a', { until: ['05-03: test/a.test.js'], deps: ['05-01'] }),
      '05-03': compactPlan({ id: '05-03', files: ['data/a.txt'], deps: ['05-02'] }),
    },
    config: { test: { full: 'node jest.cjs' } },
    before: (x) => {
      x.write('jest.cjs', jest);
      for (const [f, text] of Object.entries({ ...src('a', 1), ...src('c', 1), ...report('a', 1), 'test/a.test.js': '', 'test/c.test.js': '' })) x.write(f, text);
      x.commit('feat: a project under jest');
    },
    // the first merge breaks c as well: its red is not all listed, so it gets its fixer; the second one's is
    slices: { '05-01': { files: { ...src('a', 2), ...src('c', 2) } }, '05-02': { files: src('a', 3) }, '05-03': { files: report('a', 3) } },
    script: { fixes: [{ files: src('c', 1), message: 'fix(05): c', result: 'fixed' }] },
  });
  const asked = stopOnCard(t, r);
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual([asked, fixerActs(r), settled(r)], [[], 1, [null, null]]);
  assert.match(logOf(r), /the plan of 05-01 lists it as expected until 05-03; put off/);
});

test('expected_red beside another red of the same merge: the listed one is put off at once, the other goes to the run alone and the fixer', async (t) => {
  const plans = { '05-01': listing('05-01', 'a', { until: ['05-02: test/a.test.js'], files: ['src/a.js', 'src/c.js'] }), '05-02': compactPlan({ id: '05-02', files: ['data/a.txt'], deps: ['05-01'] }) };
  const before = (x) => {
    for (const [f, text] of Object.entries(files('c'))) x.write(f, text);
    guarded('a')(x);
  };
  const real = await loopRig(t, {
    plans,
    before,
    slices: { '05-01': { files: { ...src('a', 2), ...src('c', 2) } }, '05-02': { files: report('a', 2) } },
    script: { fixes: [{ files: src('c', 1), message: 'fix(05): c', result: 'fixed' }] },
  });
  const asked = stopOnCard(t, real);
  assert.equal(await runStep(real.ctx, 'build'), 'done', real.lines.join('\n'));
  assert.deepEqual([asked, fixerActs(real)], [[], 1]);
  assert.ok(fixersOf(real)[0].stdin.includes('The merge of slice 05-01 turned these tests red: "test/c.test.js > c".'), fixersOf(real)[0].stdin);
  assert.deepEqual(settled(real), [null, null]);
  // the other red passes alone: no fixer for the listed one either
  const flag = path.join(tmpDir('flake'), 'ran-once');
  const flake = await loopRig(t, {
    plans: { ...plans, '05-01': listing('05-01', 'a', { until: ['05-02: test/a.test.js'], files: ['src/a.js', 'test/c.test.js'] }) },
    before,
    slices: { '05-01': { files: { ...src('a', 2), 'test/c.test.js': flakySpec(flag).replace('../src/a.js', '../src/c.js') } }, '05-02': { files: report('a', 2) } },
  });
  const cards = stopOnCard(t, flake);
  assert.equal(await runStep(flake.ctx, 'build'), 'done', flake.lines.join('\n'));
  assert.deepEqual([cards, fixerActs(flake), settled(flake)], [[], 0, [null, null]]);
});

test('expected_red of two slices, each with its own closing slice: the second red joins the first, no fixer and no card', async (t) => {
  const r = await loopRig(t, {
    plans: {
      '05-01': listing('05-01', 'a', { until: ['05-03: test/a.test.js'] }),
      '05-02': listing('05-02', 'b', { until: ['05-04: test/b.test.js'], deps: ['05-01'] }),
      '05-03': compactPlan({ id: '05-03', files: ['data/a.txt'], deps: ['05-02'] }),
      '05-04': compactPlan({ id: '05-04', files: ['data/b.txt'], deps: ['05-03'] }),
    },
    before: guarded('a', 'b'),
    slices: { '05-01': { files: src('a', 2) }, '05-02': { files: src('b', 2) }, '05-03': { files: report('a', 2) }, '05-04': { files: report('b', 2) } },
  });
  const asked = stopOnCard(t, r);
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual([asked, fixerActs(r), settled(r)], [[], 0, [null, null]]);
});

test('expected_red: a merge whose own plan lists a put-off test may change how it fails; one that does not list it gets a fixer', async (t) => {
  // 05-02 makes the code read the report itself, and refuse the old one
  const refuse = "const fs = require('node:fs');\nmodule.exports = () => {\n  const n = Number(fs.readFileSync('data/a.txt', 'utf8'));\n  if (n < 2) throw new RangeError('the report is too old');\n  return n;\n};\n";
  const rig = (own) => loopRig(t, {
    plans: {
      '05-01': listing('05-01', 'a', { until: ['05-03: test/a.test.js'] }),
      '05-02': listing('05-02', 'a', { until: own ? ['05-03: test/a.test.js'] : null, deps: ['05-01'] }),
      '05-03': compactPlan({ id: '05-03', files: ['data/a.txt'], deps: ['05-02'] }),
    },
    before: guarded('a'),
    slices: { '05-01': { files: src('a', 2) }, '05-02': { files: { 'src/a.js': refuse } }, '05-03': { files: report('a', 2) } },
    script: { fixes: [{ files: {}, result: 'nothing to change' }] },
  });
  for (const own of [true, false]) {
    const r = await rig(own);
    const asked = stopOnCard(t, r);
    assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
    assert.deepEqual([asked, fixerActs(r), settled(r)], [[], own ? 0 : 1, [null, null]], own ? 'listed by both' : 'listed by the first alone');
  }
});

test('expected_red: a red its closing slice did not close is a new red right then, before the next slice; one whose own test a slice ahead changes waits on', async (t) => {
  const plans = {
    '05-01': listing('05-01', 'a', { until: ['05-02: test/a.test.js'] }),
    '05-02': compactPlan({ id: '05-02', files: ['data/a.txt'], deps: ['05-01'] }),
    '05-03': plan('05-03', 'z', { deps: ['05-02'] }),
  };
  const r = await loopRig(t, {
    plans,
    before: guarded('a'),
    slices: { '05-01': { files: src('a', 2) }, '05-02': { files: report('a', 3) }, '05-03': { files: files('z') } },
    script: { fixes: [{ files: src('a', 3), message: 'fix(05): a', result: 'fixed' }] },
  });
  const asked = stopOnCard(t, r);
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual([asked, fixerActs(r), settled(r)], [[], 1, [null, null]]);
  const log = logOf(r);
  assert.ok(log.indexOf('fixing the red tests') < log.indexOf('dispatch 05-03'), log);
  assert.ok(log.indexOf('fixing the red tests') > log.indexOf('merged 05-02'), log);

  // 05-03 changes the guard itself: it closes what 05-02 left, whatever the list says
  const on = await loopRig(t, {
    plans: { ...plans, '05-03': compactPlan({ id: '05-03', files: ['test/a.test.js'], deps: ['05-02'] }) },
    before: guarded('a'),
    slices: { '05-01': { files: src('a', 2) }, '05-02': { files: report('a', 3) }, '05-03': { files: { 'test/a.test.js': spec('a', 2) } } },
  });
  const cards = stopOnCard(t, on);
  assert.equal(await runStep(on.ctx, 'build'), 'done', on.lines.join('\n'));
  assert.deepEqual([cards, fixerActs(on), settled(on)], [[], 0, [null, null]]);
});

test('expected_red of an earlier merge, red for the first time after a later one: put off, unless a full run since passed it', async (t) => {
  const rig = (first) => loopRig(t, {
    plans: {
      '05-01': compactPlan({ id: '05-01', files: ['src/y.js'], extra: ['expected_red: ["05-03: test/a.test.js"]'] }),
      '05-02': listing('05-02', 'a', { deps: ['05-01'] }),
      '05-03': compactPlan({ id: '05-03', files: ['data/a.txt'], deps: ['05-02'] }),
    },
    before: guarded('a'),
    slices: { '05-01': { files: src('y', 1) }, '05-02': { files: src('a', 2) }, '05-03': { files: report('a', 2) } },
    script: { fixes: [{ files: {}, result: 'nothing to change' }] },
    ...first,
  });
  // the first merge's full run passed the guard: the second one broke it, and its fixer looks at it before it is put off
  const passed = await rig({});
  const a = stopOnCard(t, passed);
  assert.equal(await runStep(passed.ctx, 'build'), 'done', passed.lines.join('\n'));
  assert.deepEqual([a, fixerActs(passed), settled(passed)], [[], 1, [null, null]]);
  // no run since the first merge says anything of it (the first merge's log is gone here): the plan is believed
  const unseen = await rig({});
  unseen.ctx.deps.checkpoint = (n) => {
    if (n !== 'merged:05-02') return;
    const dir = path.join(unseen.ctx.runDir, 'build-p5');
    for (const f of fs.readdirSync(dir)) if (/^tests-.+\.log$/.test(f)) fs.writeFileSync(path.join(dir, f), '');
  };
  const b = stopOnCard(t, unseen);
  assert.equal(await runStep(unseen.ctx, 'build'), 'done', unseen.lines.join('\n'));
  assert.deepEqual([b, fixerActs(unseen), settled(unseen)], [[], 0, [null, null]]);
});

test('#48: a plan whose Decision (slicer) line names no slice ahead (a date is none) keeps the first red\'s fixer', async (t) => {
  const r = await declaredRig(t, '- Decision (slicer): a returns 2 — the owner ruling of 2026-05-02.');
  const asked = stopOnCard(t, r);
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.deepEqual(asked, [], 'no owner card: the break is planned, put off after its fixer as before');
  assert.equal(fixerActs(r), 1, 'the first red\'s scoped fixer');
  assert.doesNotMatch(logOf(r), /declares it until/);
  assert.match(logOf(r), /tests red after 05-01 \(.*\): a slice ahead is built on 05-01 and edits tests; put off/);
  assert.deepEqual([r.ctx.state.red, r.ctx.state.pendingRed ?? null], [null, null]);
});

test('a pause or a stop while the tests are red ends with merges still queued', async (t) => {
  const plans = { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b', { reqs: ['DEMO-02'] }) };
  const slices = { '05-01': { files: files('a', { value: 1, expect: 2 }) }, '05-02': { files: files('b'), delayMs: 3000 } };
  // attend while red and 05-02 still builds: 05-02 finishes, waits for its merge, and the build pauses (no fixer)
  const a = await loopRig(t, { plans, slices });
  // the attend mark right after 05-01's merge, before its tests turn the branch red (no race with the fixer)
  a.ctx.deps.checkpoint = (n) => {
    if (n === 'merged:05-01') writeAttend(a.root, '5');
  };
  assert.equal(await runStep(a.ctx, 'build'), 'paused');
  assert.equal(a.ctx.state.slices['05-02'].state, 'running');
  assert.equal(a.a.acts().filter((x) => x.role === 'fixer').length, 0);
  // Stop here on the red card while 05-02 waits for its merge: the step stops
  const s = await loopRig(t, { plans, slices, script: { fixes: [{ files: {}, result: 'nothing to change' }] } });
  every(t, () => {
    const q = openCard(s.root);
    if (!q) return false;
    answer(s.root, q.id, 2);
    return true;
  });
  assert.equal(await runStep(s.ctx, 'build'), 'stopped');
});

test('#34 (v0.11.9): a slice whose merge the red tests hold is marked built in the state file until its merge', async (t) => {
  // 05-01 merges a red test that takes two seconds; 05-02's builder is let go at that merge, so it mostly ends while
  // the test runs: its end is taken (the mark) before the fixer starts, never after the fix round
  const slow = "const test = require('node:test');\nconst assert = require('node:assert');\ntest('a', async () => {\n  await new Promise((ok) => setTimeout(ok, 2000));\n  assert.equal(require('../src/a.js')(), 2);\n});\n";
  const go = path.join(tmpDir('go'), 'merged');
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b', { reqs: ['DEMO-02'] }) },
    slices: { '05-01': { files: { 'src/a.js': 'module.exports = () => 1;\n', 'test/a.test.js': slow } }, '05-02': { files: files('b'), waitFor: go } },
    script: { fixes: [{ files: { 'src/a.js': 'module.exports = () => 2;\n' }, message: 'fix(05): the red test', result: 'fixed' }] },
  });
  r.ctx.deps.checkpoint = (n) => {
    if (n === 'merged:05-01') fs.writeFileSync(go, '');
  };
  const onDisk = () => loadBuildState(r.ctx.runDir, '5');
  let held = null;
  const run = r.ctx.deps.runSession;
  r.ctx.deps.runSession = (o) => {
    if (o.role === 'fixer' && !held) held = { red: onDisk().red, slice: onDisk().slices['05-02'] };
    return run(o);
  };
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.equal(fs.existsSync(`${go}.capped`), false, '05-02 was let go at the merge of 05-01');
  assert.equal(held?.red?.after, '05-01', 'the fixer ran for the red after 05-01');
  const s = held.slice;
  assert.deepEqual([s.state, s.pid], ['running', null], JSON.stringify(s));
  assert.ok(Date.parse(s.built) >= Date.parse(s.sessions.at(-1).at), JSON.stringify(s));
  const after = onDisk().slices['05-02'];
  assert.deepEqual([after.state, after.tests, after.built], ['merged', 'green', null]);
});

test('a slice built again gets the answer it took before in its prompt', async (t) => {
  const r = await loopRig(t, { plans: { '05-01': plan('05-01', 'a') }, slices: { '05-01': { files: files('a') } } });
  const q = askOwner(r.root, '5', { question: 'Which greeting should the bot use?', context: '', options: [{ label: 'Formal', description: 'Hello, Ann' }, { label: 'Casual', description: 'Hi, Ann' }], recommended: 1 }, { keepRunning: true }).question;
  answer(r.root, q.id, 2);
  markDelivered(r.root, '5', q.id, 'lane');
  r.ctx.state.slices['05-01'].answered = [q.id];
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  const builder = r.f.calls().find((c) => c.stdin.startsWith('You are a builder'));
  assert.match(builder.stdin, /## Owner answers given ahead/);
  assert.match(builder.stdin, /Which greeting should the bot use\?/);
  assert.match(builder.stdin, /option 2, Casual — Hi, Ann/);
});

test('a merge conflict rebuilds the slice once from the new HEAD, then asks the owner', async (t) => {
  const plans = { '05-01': plan('05-01', 'a'), '05-04': plan('05-04', 'd') };
  const shared = (id, delayMs = 0) => ({ files: { ...files(id === '05-01' ? 'a' : 'd'), 'src/shared.js': `module.exports = '${id}';\n` }, delayMs });
  const r = await loopRig(t, { plans, slices: { '05-01': shared('05-01'), '05-04': shared('05-04', 300) } });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  const s = r.ctx.state.slices;
  const again = Object.keys(s).find((id) => s[id].rebuilds === 1);
  assert.ok(again, JSON.stringify(s));
  assert.match(s[again].salvage[0], /^turbo-salvage\/05-0[14]-\d{8}T\d{6}Z$/);
  assert.equal(r.git('branch', '--list', s[again].salvage[0]).trim().replace(/^\*?\s*/, ''), s[again].salvage[0]);
  assert.deepEqual(Object.values(s).map((x) => x.state), ['merged', 'merged']);

  const r2 = await loopRig(t, { plans, slices: { '05-01': shared('05-01', 800), '05-04': shared('05-04', 800) } });
  let moved = false;
  every(t, () => {
    const x = Object.values(r2.ctx.state.slices).find((y) => y.rebuilds === 1);
    // dispatched until its session starts, then running while the fake act waits before it writes
    if (!moved && ['dispatched', 'running'].includes(x?.state)) {
      r2.write('src/shared.js', "module.exports = 'main';\n");
      r2.commit('feat: shared on the phase branch');
      moved = true;
    }
    const q = moved && openCard(r2.root);
    if (!q) return false;
    assert.match(q.question, /one part of the work did not get built/);
    answer(r2.root, q.id, 2);
    return true;
  });
  assert.equal(await runStep(r2.ctx, 'build'), 'stopped');
});

test('a failed builder gets one fresh try, then the owner', async (t) => {
  const plans = { '05-01': plan('05-01', 'a') };
  const r = await loopRig(t, { plans, slices: { '05-01': { files: files('a'), fail: 1 } } });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.deepEqual([r.ctx.state.slices['05-01'].retries, r.ctx.state.slices['05-01'].state], [1, 'merged']);

  const r2 = await loopRig(t, { plans, slices: { '05-01': { files: files('a'), fail: 2 } } });
  every(t, () => {
    const q = openCard(r2.root);
    if (!q) return false;
    // v0.8.1: the card names the slice, why it failed and its own number of tries
    assert.equal(q.question, 'Phase 5: one part of the work did not get built (tries: 2). What should the build do?');
    assert.equal(q.context, 'Its builder ended with an error.');
    assert.deepEqual(q.details.slice(0, 2), ['slice 05-01', 'reason: the builder ended with exit 1']);
    answer(r2.root, q.id, 2);
    return true;
  });
  assert.equal(await runStep(r2.ctx, 'build'), 'stopped');
  // Stop here leaves no answered card behind: the next run builds the slice afresh (its third try succeeds)
  assert.equal(await runStep(r2.ctx, 'build'), 'done');
  assert.equal(r2.ctx.state.slices['05-01'].state, 'merged');
  assert.equal(r2.a.acts().filter((x) => x.role === 'builder').length, 3);
});

test('endedByShutdown: only the exit status Windows gives a process it ends at a shutdown', () => {
  assert.ok(endedByShutdown({ exitCode: 3221225786 }));
  assert.ok(!endedByShutdown({ exitCode: 1 }) && !endedByShutdown({ exitCode: null }) && !endedByShutdown(undefined));
});

// 0xC000013A is a Windows exit status: elsewhere a process cannot end with it (exit statuses are 0–255)
test('a builder ended by a shutdown of the machine is no try of its slice and raises no card', { skip: process.platform !== 'win32' && 'a Windows exit status' }, async (t) => {
  const plans = { '05-01': plan('05-01', 'a') };
  const r = await loopRig(t, { plans, slices: { '05-01': { files: files('a'), fail: 1, failExit: 0xC000013A } } });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  const s = r.ctx.state.slices['05-01'];
  assert.deepEqual([s.retries, s.interrupts, s.interrupted, s.state], [0, 1, false, 'merged']);
  assert.ok(!openCard(r.root));
  assert.equal(r.a.acts().filter((x) => x.role === 'builder').length, 2);

  // the same exit every time is a failure after all: two free tries, the usual retry, then the owner's card
  const r2 = await loopRig(t, { plans, slices: { '05-01': { files: files('a'), fail: 9, failExit: 0xC000013A } } });
  every(t, () => {
    const q = openCard(r2.root);
    if (!q) return false;
    assert.match(q.question, /one part of the work did not get built \(tries: 2\)/);
    answer(r2.root, q.id, 2);
    return true;
  });
  assert.equal(await runStep(r2.ctx, 'build'), 'stopped');
  // (the answer to the card puts the slice back in the queue: the second counted retry)
  assert.deepEqual([r2.ctx.state.slices['05-01'].interrupts, r2.ctx.state.slices['05-01'].retries], [2, 2]);
  assert.equal(r2.a.acts().filter((x) => x.role === 'builder').length, 4);
});

// v0.11.0 (journal 2026-11-30 night): a slice whose builder hit the account's usage limit ended three times with
// «the builder ended with exit 1», a retry spent on a limit that could not clear, and a card that did not name it.
test('resetTime: the reset Claude Code names, in its zone, as the next such moment', () => {
  const now = Date.parse('2026-11-30T16:51:36Z');
  const at = (x) => new Date(resetTime(x, now)).toISOString();
  assert.equal(at('1:20am (Asia/Bangkok)'), '2026-11-30T18:20:00.000Z');
  assert.equal(at('9pm (UTC)'), '2026-11-30T21:00:00.000Z');
  assert.equal(at('4pm (UTC)'), '2026-12-01T16:00:00.000Z', 'a time already past today is tomorrow\'s');
  assert.equal(at('12:05pm (UTC)'), '2026-12-01T12:05:00.000Z');
  assert.equal(at('12am (UTC)'), '2026-12-01T00:00:00.000Z');
  assert.equal(at('Dec 3, 9am (Europe/Berlin)'), '2026-12-03T08:00:00.000Z');
  for (const x of ['soon', '', null, undefined, '1:20am (Mars/Olympus)', '13pm (UTC)', '9:75am (UTC)', 'Foo 3, 9am (UTC)']) assert.equal(resetTime(x, now), null, String(x));
});

test('a builder the account\'s usage limit stopped waits for the reset and goes on in the same session: no try, no card', async (t) => {
  const plans = { '05-01': plan('05-01', 'a') };
  const r = await loopRig(t, { plans, slices: { '05-01': { files: files('a'), limit: 2, limitResets: 'soon' } } });
  r.ctx.deps.limitRetryMs = 30;
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  const s = r.ctx.state.slices['05-01'];
  assert.deepEqual([s.state, s.retries, s.salvage ?? []], ['merged', 0, []]);
  assert.ok(!openCard(r.root));
  const b = r.a.acts().filter((x) => x.role === 'builder');
  assert.deepEqual(b.map((x) => Boolean(x.resume)), [false, true, true], 'the same session goes on after each reset');
  assert.equal(r.lines.filter((l) => / slice 05-01: the account's usage limit stopped its session \(resets soon\)/.test(l)).length, 2, r.lines.join('\n'));
  assert.deepEqual(r.ctx.state.limitWaits ?? {}, {});
});

// #35 (turbo 0.11.10): a builder the weekly limit stopped held every new slice until the named reset, hours after the
// owner renewed the limit. limit-reset's word ends the wait: the same session goes on, and the slices it held start.
test('#35: limit-reset ends a builder\'s usage-limit wait: the same session goes on and the slices the wait held start, hours before the named reset', { timeout: 240000 }, async (t) => {
  const r = await loopRig(t, { slices: { ...BUILT, '05-01': { files: files('a'), limit: 1, limitResets: 'Dec 31, 11pm (UTC)' } } });
  r.ctx.deps.limitLookMs = 20;
  let saidAt = null;
  every(t, () => {
    // the word once 05-02 is merged: 05-03, which waits for it, is held by the wait until then
    if (r.ctx.state.slices['05-02'].state !== 'merged' || !r.lines.some((l) => / slice 05-01: the account's usage limit stopped its session/.test(l))) return false;
    saidAt = writeLimitReset(r.root).at;
    return true;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  const s = r.ctx.state.slices;
  assert.deepEqual(Object.values(s).map((x) => x.state), Array(4).fill('merged'));
  assert.ok(Date.parse(s['05-03'].at.dispatched) >= Date.parse(saidAt), '05-03 started after the word');
  assert.deepEqual(r.a.acts().filter((x) => x.role === 'builder' && x.plan === '05-01').map((x) => Boolean(x.resume)), [false, true], 'the same session goes on');
  assert.equal(s['05-01'].retries, 0);
  assert.ok(r.lines.some((l) => / slice 05-01: the owner said the account's usage limit has reset \(turbo-run limit-reset\); the same session goes on now instead of after /.test(l)), r.lines.join('\n'));
  assert.deepEqual(r.ctx.state.limitWaits, {});
});

// #68
const REACH = "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)";
test('#68: a builder that could not reach the API goes on in the same session once the host answers: no try, no card', async (t) => {
  const r = await loopRig(t, { plans: { '05-01': plan('05-01', 'a') }, slices: { '05-01': { files: files('a'), limit: 3, limitText: REACH } } });
  let looks = 0;
  Object.assign(r.ctx.deps, { limitLookMs: 5, networkLookMs: 20, limitRetryMs: 300, apiAnswers: async () => (looks += 1) > 2 });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  const s = r.ctx.state.slices['05-01'];
  assert.deepEqual([s.state, s.retries, s.salvage ?? []], ['merged', 0, []]);
  assert.ok(!openCard(r.root));
  assert.deepEqual(r.a.acts().filter((x) => x.role === 'builder').map((x) => Boolean(x.resume)), [false, true, true, true]);
  assert.equal(r.lines.filter((l) => / slice 05-01: its session could not reach the API /.test(l)).length, 3, r.lines.join('\n'));
});

test('#68: a line that cuts every answer: the session goes on after 8 of them, then the card names the API error', async (t) => {
  const LOST = "API Error: Connection lost mid-response. The response above may be incomplete.";
  const r = await loopRig(t, { plans: { '05-01': plan('05-01', 'a') }, slices: { '05-01': { files: files('a'), limit: 99, limitText: LOST } } });
  Object.assign(r.ctx.deps, { limitLookMs: 5, networkLookMs: 5, limitRetryMs: 30, apiAnswers: async () => true });
  let q = null;
  every(t, () => {
    q = openCard(r.root) ?? null;
    if (!q) return false;
    answer(r.root, q.id, 2);
    return true;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'stopped');
  assert.deepEqual(r.a.acts().filter((x) => x.role === 'builder').map((x) => Boolean(x.resume)), [false, ...Array(8).fill(true)], 'one session, never a second try');
  assert.ok(q.details.includes(`reason: the API could not be reached in the waits allowed: ${LOST}`), q.details.join('\n'));
  assert.equal(r.lines.filter((l) => / slice 05-01: its session lost its connection to the API /.test(l)).length, 8, r.lines.join('\n'));
});

test('a usage limit that does not reset in the waits allowed, and an expired login, end in the card that names them', async (t) => {
  const plans = { '05-01': plan('05-01', 'a') };
  const cardOf = async (slice) => {
    const r = await loopRig(t, { plans, slices: { '05-01': { files: files('a'), ...slice } } });
    Object.assign(r.ctx.deps, { limitRetryMs: 20, limitMaxWaits: 2, apiAnswers: async () => false });
    let seen = null;
    every(t, () => {
      const q = openCard(r.root);
      if (!q) return false;
      seen = q;
      answer(r.root, q.id, 2);
      return true;
    });
    assert.equal(await runStep(r.ctx, 'build'), 'stopped');
    return { r, q: seen };
  };
  const usage = await cardOf({ limit: 99, limitResets: 'soon' });
  assert.match(usage.q.context, /usage limit/);
  assert.match(usage.r.ctx.state.slices['05-01'].reason, /usage limit of the account did not reset/);
  const auth = await cardOf({ limit: 99, limitText: 'Failed to authenticate: this login reached its time limit' });
  assert.match(auth.q.context, /`\/login`/);
  assert.match(auth.r.ctx.state.slices['05-01'].reason, /login of the account expired/);
  // #68: nor does a wait for the network that ends: its card names the API error, never «exit 1»
  const net = await cardOf({ limit: 99, limitText: REACH });
  assert.match(net.q.context, /could not reach the API/);
  assert.ok(net.q.details.includes(`reason: the API could not be reached in the waits allowed: ${REACH}`), net.q.details.join('\n'));
  // v0.13.2: no fresh try either: it was built again at once into the same stop
  assert.deepEqual([auth, usage, net].map((x) => x.r.a.acts().filter((y) => y.role === 'builder' && !y.resume).length), [1, 1, 1]);
  assert.ok(!auth.r.lines.some((l) => /usage limit stopped/.test(l)), 'an expired login waits for no reset');
});

// v0.11.0 (journal 2026-11-30 night, defect 4): a slice added a dependency; the lane never installed it, and every
// later round was red on MODULE_NOT_FOUND. A merge that changed a lockfile gets the install before its tests, while no
// builder runs (their worktrees link the lane's node_modules, and npm ci empties it first).
test('a lockfile a merge changed is installed before the next tests, only while no builder runs', async (t) => {
  const plans = { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b') };
  const r = await loopRig(t, { plans, slices: { '05-01': { files: files('a') }, '05-02': { files: files('b'), delayMs: 1500 } } });
  fs.writeFileSync(path.join(r.root, '.git', 'turbo-deps.json'), '{"v":1,"entries":{}}');
  const installs = [];
  const s = r.ctx.state.slices;
  Object.assign(r.ctx.deps, {
    depsPlan: () => [{ dir: 'backend', action: s['05-01'].state === 'merged' && !installs.length ? 'install' : 'unchanged' }],
    ensureDeps: () => {
      installs.push({ builders: Object.values(s).filter((x) => x.pid).length, tested: s['05-01'].tests });
      return [{ dir: 'backend', action: 'installed' }];
    },
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.deepEqual(installs, [{ builders: 0, tested: null }], 'one install, with no builder running, before 05-01 was tested');
  assert.deepEqual([s['05-01'].tests, s['05-02'].tests], ['green', 'green']);
  assert.ok(r.lines.some((l) => /a merged slice changed a lockfile, or the packages are gone: the install waits until no builder runs/.test(l)), r.lines.join('\n'));
  assert.ok(r.lines.some((l) => /installed backend after a lockfile change, before the tests/.test(l)), r.lines.join('\n'));

  // v0.13.2: packages gone again and again under one lockfile (a builder's npm ci empties them through its link): installed
  // before each run of the tests that would miss them
  const g = await loopRig(t, { plans, slices: { '05-01': { files: files('a') }, '05-02': { files: files('b'), delayMs: 1500 } } });
  fs.writeFileSync(path.join(g.root, '.git', 'turbo-deps.json'), '{"v":1,"entries":{}}');
  const at = [];
  const gs = g.ctx.state.slices;
  const missing = () => Object.keys(gs).filter((id) => gs[id].state === 'merged').length > at.length;
  Object.assign(g.ctx.deps, {
    depsPlan: () => [{ dir: '', sha256: 'one', ...(missing() ? { action: 'install', gone: true } : { action: 'unchanged' }) }],
    ensureDeps: () => {
      at.push(Object.keys(gs).filter((id) => gs[id].state === 'merged'));
      return [{ dir: '', action: 'installed' }];
    },
  });
  assert.equal(await runStep(g.ctx, 'build'), 'done');
  assert.equal(at.length, 2, g.lines.join('\n'));
  assert.ok(g.lines.some((l) => /installed the project root because its packages were gone, before the tests/.test(l)), g.lines.join('\n'));

  // a checkout whose installs turbo does not record (a run by hand): its dependencies are never touched
  const h = await loopRig(t, { plans: { '05-01': plan('05-01', 'a') }, slices: { '05-01': { files: files('a') } } });
  let asked = 0;
  Object.assign(h.ctx.deps, { depsPlan: () => { asked++; return [{ dir: '', action: 'install' }]; }, ensureDeps: () => assert.fail('no install by hand') });
  assert.equal(await runStep(h.ctx, 'build'), 'done');
  assert.equal(asked, 0);
});

test('a builder blocked for a file no unmerged slice lists: the slice takes it and is built again, once (B5 A/B)', async (t) => {
  const plans = { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b') };
  const shared = { ...files('a'), 'src/shared.js': 'module.exports = 2;\n' };
  const r = await loopRig(t, { plans, slices: { '05-01': { files: shared, blocked: 'src/shared.js' }, '05-02': { files: files('b') } } });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  const s = r.ctx.state.slices['05-01'];
  assert.equal(s.state, 'merged');
  assert.deepEqual(s.widened, ['src/shared.js']);
  assert.match(read(r, `${REL}/05-01-PLAN.md`), /^files_modified: \[src\/a\.js, test\/a\.test\.js, src\/shared\.js\]$/m);
  assert.ok(r.git('log', '--format=%s').split('\n').includes('docs(phase-5): slice 05-01 takes src/shared.js'));
  const builds = r.f.calls().filter((c) => c.stdin.includes('05-01-PLAN.md') && c.stdin.includes('You may create, change or delete only:'));
  assert.equal(builds.length, 2);
  assert.ok(!builds[0].stdin.includes('src/shared.js') && builds[1].stdin.includes('src/shared.js'));
  assert.deepEqual(readQuestions(r.root, '5'), []);
  assert.equal(read(r, 'src/shared.js'), 'module.exports = 2;\n');
});

test('the same with the plan\'s files in a block list (live run 2026-12-23): it grows in its own style', async (t) => {
  const inline = plan('05-01', 'a');
  const block = inline.replace(/^files_modified: \[(.*)\]$/m, (_, l) => `files_modified:\n${l.split(', ').map((f) => `  - ${f}`).join('\n')}`);
  assert.notEqual(block, inline);
  const plans = { '05-01': block, '05-02': plan('05-02', 'b') };
  const shared = { ...files('a'), 'src/shared.js': 'module.exports = 2;\n' };
  const r = await loopRig(t, { plans, slices: { '05-01': { files: shared, blocked: 'src/shared.js' }, '05-02': { files: files('b') } } });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  const s = r.ctx.state.slices['05-01'];
  assert.deepEqual([s.state, s.widened], ['merged', ['src/shared.js']]);
  assert.match(read(r, `${REL}/05-01-PLAN.md`), /^files_modified:\r?\n  - src\/a\.js\r?\n  - test\/a\.test\.js\r?\n  - src\/shared\.js\r?\nfiles_deleted/m);
  assert.deepEqual(readQuestions(r.root, '5'), []);
});

test('planWithFiles: inline, block, CRLF, a comment, an empty list, no list', () => {
  const rest = 'files_deleted: []\n---\nfiles_modified:\n  - in/the/body.js\n';
  assert.equal(planWithFiles(`---\nfiles_modified: [a.js]\n${rest}`, ['b.js', 'c.js']), `---\nfiles_modified: [a.js, b.js, c.js]\n${rest}`);
  assert.equal(planWithFiles(`---\nfiles_modified: []\n${rest}`, ['b.js']), `---\nfiles_modified: [b.js]\n${rest}`);
  assert.equal(planWithFiles(`---\nfiles_modified:\n- a.js\n- "b.js"\n${rest}`, ['c.js']), `---\nfiles_modified:\n- a.js\n- "b.js"\n- c.js\n${rest}`);
  assert.equal(planWithFiles('---\r\nfiles_modified: # two\r\n    - a.js\r\n    - b.js\r\nwave: 1\r\n---\r\n', ['c.js', 'd.js']),
    '---\r\nfiles_modified: # two\r\n    - a.js\r\n    - b.js\r\n    - c.js\r\n    - d.js\r\nwave: 1\r\n---\r\n');
  // (the independent read of 0.13.1: a comment after an inline list, which the readers of the plan take)
  assert.equal(planWithFiles(`---\nfiles_modified: [a.js] # one [so far]\n${rest}`, ['b.js']), `---\nfiles_modified: [a.js, b.js] # one [so far]\n${rest}`);
  assert.equal(planWithFiles('---\r\nfiles_modified: [a.js]   # one\r\nwave: 1\r\n---\r\n', ['b.js']), '---\r\nfiles_modified: [a.js, b.js]   # one\r\nwave: 1\r\n---\r\n');
  assert.equal(planWithFiles('---\nwave: 1\n---\n', ['c.js']), null);
  assert.equal(planWithFiles('---\nfiles_modified: $&.js\n---\n', ['c.js']), null, 'a plain word is no list');
});

test('#54: a file listed only by slices built on the blocked one, directly or through others, joins its list', async (t) => {
  const plans = { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'c', { wave: 2, deps: ['05-01'] }), '05-03': plan('05-03', 'b', { wave: 3, deps: ['05-02'] }) };
  const first = { ...files('a'), 'src/b.js': 'module.exports = 0;\n' };
  const r = await loopRig(t, { plans, slices: { '05-01': { files: first, blocked: 'src/b.js' }, '05-02': { files: files('c') }, '05-03': { files: files('b') } } });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  const s = r.ctx.state.slices;
  assert.deepEqual([s['05-01'].state, s['05-01'].widened, s['05-01'].notTaken, s['05-03'].state], ['merged', ['src/b.js'], undefined, 'merged']);
  assert.deepEqual(readQuestions(r.root, '5'), []);
  // the order the two slices had still holds
  const at = (id) => r.a.acts().findIndex((x) => x.role === 'builder' && x.plan === id);
  assert.ok(at('05-01') < at('05-03'), JSON.stringify(r.a.acts()));
});

// The independent read of 0.13.1: the card of such a slice recommended Stop here, which ends the phase, and nothing looked
// at it again once the other part was merged
test('a builder blocked for a file another part still ahead lists: the slice waits for that part with no card, then takes the file and is built', async (t) => {
  const go = path.join(tmpDir('part'), 'blocked');
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b') },
    slices: {
      '05-01': { files: { ...files('a'), 'src/b.js': 'module.exports = () => 1; // for a too\n' }, blocked: 'src/b.js' },
      // still building when 05-01 is blocked
      '05-02': { files: files('b'), waitFor: go },
    },
  });
  let waits = null;
  every(t, () => {
    const s = r.ctx.state.slices['05-01'];
    if (!s.waitsFor) return false;
    waits = [s.state, s.waitsFor, r.ctx.state.slices['05-02'].state];
    fs.writeFileSync(go, '');
    return true;
  });
  const asked = stopOnCard(t, r);
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual([asked, readQuestions(r.root, '5')], [[], []]);
  assert.deepEqual(waits, ['waiting', ['05-02'], 'running']);
  const s = r.ctx.state.slices['05-01'];
  assert.deepEqual([s.state, s.widened, s.waitsFor, s.notTaken], ['merged', ['src/b.js'], undefined, undefined]);
  assert.equal(r.a.acts().filter((x) => x.role === 'builder' && x.plan === '05-01').length, 2, 'blocked once, built once');
  assert.match(logOf(r), /slice 05-01 waits: its builder needs src\/b\.js, which 05-02 changes too; it takes the file and is built again once that is merged/);
  assert.equal(read(r, 'src/b.js'), 'module.exports = () => 1; // for a too\n');
});

// v0.13.2: the merge of the part they wait for let both go at once, and the second was built again with its old list
test('two slices that wait for a file of one part: they take it one after the other, two builder sessions each', { timeout: 240000 }, async (t) => {
  const go = path.join(tmpDir('part'), 'blocked');
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b'), '05-03': plan('05-03', 'c') },
    slices: {
      '05-01': { files: files('a'), blocked: 'src/c.js' },
      '05-02': { files: files('b'), blocked: 'src/c.js' },
      '05-03': { files: files('c'), waitFor: go, waitCapMs: 60000 },
    },
  });
  every(t, () => {
    if (!['05-01', '05-02'].every((id) => r.ctx.state.slices[id].waitsFor)) return false;
    fs.writeFileSync(go, '');
    return true;
  });
  const asked = stopOnCard(t, r);
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual([asked, readQuestions(r.root, '5')], [[], []]);
  const built = (id) => r.a.acts().filter((x) => x.role === 'builder' && x.plan === id).length;
  assert.deepEqual(['05-01', '05-02', '05-03'].map(built), [2, 2, 1], r.lines.join('\n'));
  assert.deepEqual(['05-01', '05-02'].map((id) => r.ctx.state.slices[id].widened), [['src/c.js'], ['src/c.js']]);
  assert.match(logOf(r), /slice 05-0[12] waited for 05-03: src\/c\.js went to 05-0[12] first, so it waits for that one now/);
});

test('a slice that waited for a file and has taken files twice already goes to the owner, not to a builder with the old list', async (t) => {
  const go = path.join(tmpDir('part'), 'blocked');
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b') },
    slices: { '05-01': { files: files('a'), blocked: 'src/b.js' }, '05-02': { files: files('b'), waitFor: go } },
  });
  every(t, () => {
    const s = r.ctx.state.slices['05-01'];
    if (!s.waitsFor) return false;
    s.widenings = 2;
    fs.writeFileSync(go, '');
    return true;
  });
  const asked = stopOnCard(t, r);
  assert.equal(await runStep(r.ctx, 'build'), 'stopped', r.lines.join('\n'));
  assert.equal(asked.length, 1);
  assert.match(readQuestions(r.root, '5')[0].context, /`src\/b\.js` was not added: turbo has widened this part's list twice already\./);
  assert.equal(r.a.acts().filter((x) => x.role === 'builder' && x.plan === '05-01').length, 1);
});

test('two parts that need each other\'s file: the first waits for the second, which takes the first one\'s file and goes on', async (t) => {
  const go = path.join(tmpDir('part'), 'blocked');
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b') },
    slices: { '05-01': { files: files('a'), blocked: 'src/b.js' }, '05-02': { files: files('b'), blocked: 'src/a.js', waitFor: go } },
  });
  every(t, () => {
    if (!r.ctx.state.slices['05-01'].waitsFor) return false;
    fs.writeFileSync(go, '');
    return true;
  });
  const asked = stopOnCard(t, r);
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual([asked, ...['05-01', '05-02'].map((id) => r.ctx.state.slices[id].widened)], [[], ['src/b.js'], ['src/a.js']]);
});

test('wideningOf: what a blocked slice takes, and why not the rest', () => {
  const phaseDir = '.planning/phases/05-demo';
  const w = (needs, others = {}) => wideningOf({ needs, own: ['src/a.js'], others, phaseDir });
  assert.deepEqual(w(['src/x.js', 'src/a.js']), { take: ['src/x.js'], left: [] });
  assert.deepEqual(w(['src/x.js', 'src/y.js'], { '05-02': ['src/x.js'], '05-03': ['src/z.js'], '05-04': ['src/x.js'] }),
    { take: ['src/y.js'], left: [{ path: 'src/x.js', why: 'part', parts: ['05-02', '05-04'] }] });
  const own = w(['.planning/STATE.md'], { '05-02': ['.planning/STATE.md'] });
  assert.deepEqual([own.take, own.left.map((x) => [x.path, x.why, typeof x.detail])], [[], [['.planning/STATE.md', 'path', 'string']]]);
});

// v0.13.2 (seen twice in a live run: a second full session with the same list, blocked for the same file): no retry
test('a builder blocked for a file of GSD\'s own: the plan stays; the owner is asked at once, and the card says why', async (t) => {
  const plans = { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b', { wave: 2, deps: ['05-01'] }) };
  for (const needed of ['.planning/STATE.md']) {
    const r = await loopRig(t, { plans, slices: { '05-01': { files: files('a'), blocked: needed, blockedTimes: 2 }, '05-02': { files: files('b') } } });
    every(t, () => {
      const q = openCard(r.root);
      if (!q) return false;
      // v0.8.1: the card quotes the builder's Blocked line (the owner's helper sees which file it is)
      assert.match(q.context, /^Its builder needs files that are not in its list/);
      assert.ok(q.details.includes(`Blocked: needs \`${needed}\` because the slice cannot pass without it`), q.details.join(' | '));
      // v0.13.1: the file by its name, and no «Try again» recommended while the list is the same
      assert.ok(q.context.includes(`turbo may not add \`${needed}\` to the list by itself.`), q.context);
      assert.deepEqual([q.options[0].label, q.options[0].recommended], ['Stop here', true]);
      answer(r.root, q.id, 1);
      return true;
    });
    assert.equal(await runStep(r.ctx, 'build'), 'stopped', needed);
    assert.equal(r.ctx.state.slices['05-01'].widened, undefined, needed);
    assert.equal(read(r, `${REL}/05-01-PLAN.md`), plans['05-01'], needed);
    assert.equal(r.a.acts().filter((x) => x.role === 'builder' && x.plan === '05-01').length, 1, needed);
  }
});

test('a slice without its SUMMARY is told once in the same session', async (t) => {
  const r = await loopRig(t, { plans: { '05-01': plan('05-01', 'a') }, slices: { '05-01': { files: files('a'), noSummary: 1 } } });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  const resumed = r.f.calls().find((c) => c.argv.includes('--resume'));
  assert.ok(resumed.stdin.startsWith(`The merge found: no ${REL}/05-01-SUMMARY.md on turbo-build/05-01. Finish the slice:`), resumed.stdin);
  assert.equal(resumed.argv.at(-1), r.ctx.state.slices['05-01'].sessions[0].id);
  assert.equal(r.ctx.state.slices['05-01'].state, 'merged');
});

test('attend and stop pause the queue: running slices finish and merge, nothing new starts', async (t) => {
  const plans = { ...FOUR, '05-02': plan('05-02', 'b', { reqs: ['DEMO-02'], wave: 2, deps: ['05-01'] }), '05-03': plan('05-03', 'c') };
  const slices = { ...BUILT, '05-01': { files: files('a'), delayMs: 1500 } };
  for (const how of ['attend', 'stop']) {
    const r = await loopRig(t, { plans, slices, config: { build: { max_builders: 1 } } });
    every(t, () => {
      if (!['dispatched', 'running'].includes(r.ctx.state.slices['05-01'].state)) return false;
      if (how === 'attend') writeAttend(r.root, '5');
      else writeOwnerStop(r.root);
      return true;
    });
    assert.equal(await runStep(r.ctx, 'build'), 'paused', how);
    assert.equal(r.ctx.state.hold.reason, how);
    const s = r.ctx.state.slices;
    assert.equal(s['05-01'].state, 'merged');
    assert.deepEqual(['05-02', '05-03', '05-04'].map((id) => s[id].state), ['waiting', 'waiting', 'waiting']);
  }
  const old = await loopRig(t, { plans, slices: BUILT, before: (r) => writeOwnerStop(r.root, new Date(Date.now() - 60000).toISOString()) });
  assert.equal(await runStep(old.ctx, 'build'), 'done');
  assert.equal(old.ctx.state.hold, null);
});

// #13 (seen on 0.11.0): the owner's stop came while the build merged a slice and ran its tests; the loop had read the
// stop mark at the top of its round, minutes before, so it committed the progress and dispatched the next slice after
// the stop. The mark is read again right before anything new starts.
test('a stop written while a merge is tested: the next slice is not dispatched (#13)', async (t) => {
  const plans = { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b', { wave: 2, deps: ['05-01'] }) };
  const r = await loopRig(t, { plans, slices: { '05-01': { files: files('a') }, '05-02': { files: files('b') } }, config: { build: { max_builders: 1 } } });
  r.ctx.deps.checkpoint = (n) => {
    if (n === 'merged:05-01') writeOwnerStop(r.root);
  };
  assert.equal(await runStep(r.ctx, 'build'), 'paused');
  const s = r.ctx.state.slices;
  assert.deepEqual([s['05-01'].state, s['05-01'].tests, s['05-02'].state], ['merged', 'green', 'waiting']);
  assert.equal(r.ctx.state.hold.reason, 'stop');
  assert.ok(!r.lines.some((l) => / dispatch 05-02$/.test(l)), r.lines.join('\n'));
  assert.equal(r.a.acts().filter((x) => x.role === 'builder' && x.plan === '05-02').length, 0);
});

// #9 (a follow-up to #6): GSD 1.16 and later rewrites its published state (.planning/state.json) after its phase.* and
// state.* calls and never commits it; a tracked one, changed in the phase checkout, blocked every slice merge (the merge
// needs a clean checkout) and the build retried, then waited on a card. The build puts it back as integrate does.
const STATE_JSON = '.planning/state.json';
const gsdState = (x) => {
  x.write(STATE_JSON, '{"next":{"label":"plan"}}\n');
  x.commit('chore: GSD state tracked');
  x.write(STATE_JSON, '{"next":{"label":"execute"}}\n');
};

test('an uncommitted GSD state.json never blocks a slice merge: it is put back to the committed one (#9)', async (t) => {
  const plans = { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b', { wave: 2, deps: ['05-01'] }) };
  const r = await loopRig(t, { plans, slices: { '05-01': { files: files('a') }, '05-02': { files: files('b') } }, before: gsdState });
  // GSD writes it again between the merges (its progress call after each one)
  r.ctx.deps.checkpoint = (n) => {
    if (n === 'merged:05-01') r.write(STATE_JSON, '{"next":{"label":"verify"}}\n');
  };
  stopOnCard(t, r);
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual(Object.values(r.ctx.state.slices).map((s) => [s.state, s.tests]), [['merged', 'green'], ['merged', 'green']]);
  assert.ok(!r.lines.some((l) => /blocked \(checkout\)/.test(l)), r.lines.join('\n'));
  assert.equal(r.lines.filter((l) => /put back GSD's own \.planning\/state\.json/.test(l)).length, 2, r.lines.join('\n'));
  assert.equal(r.git('status', '--porcelain', '--', STATE_JSON), '');
  assert.deepEqual(readQuestions(r.root, '5'), []);

  // another change beside it: nothing is put back, the merge is refused as before and the checkout stays as it was
  const o = await loopRig(t, { plans: { '05-01': plan('05-01', 'a') }, slices: { '05-01': { files: files('a') } }, before: (x) => { gsdState(x); x.write('package.json', '{"name":"changed"}\n'); } });
  stopOnCard(t, o);
  assert.equal(await runStep(o.ctx, 'build'), 'stopped');
  assert.ok(o.lines.some((l) => /merge of 05-01 blocked \(checkout\): uncommitted changes in the phase checkout: .*package\.json/.test(l)), o.lines.join('\n'));
  assert.equal(o.git('status', '--porcelain', '--', STATE_JSON), ' M .planning/state.json');
});

test('a resumed build puts GSD state.json back before its reconcile merges a finished slice (#9)', async (t) => {
  const r = await loopRig(t, { plans: { '05-01': plan('05-01', 'a') }, slices: { '05-01': { files: files('a') } }, before: gsdState });
  const { ctx } = r;
  // slice 05-01 as its builder left it when the run before died before the merge: a finished branch in its worktree
  const wt = path.join(tmpDir('wt'), '05-01');
  const base = r.git('rev-parse', 'HEAD');
  r.git('worktree', 'add', '-q', '-b', 'turbo-build/05-01', wt, base);
  for (const [f, text] of Object.entries({ ...files('a'), [`${REL}/05-01-SUMMARY.md`]: summaryText({ phaseSlug: '05-demo', plan: '05-01' }) })) {
    fs.mkdirSync(path.dirname(path.join(wt, ...f.split('/'))), { recursive: true });
    fs.writeFileSync(path.join(wt, ...f.split('/')), text);
  }
  execFileSync('git', ['add', '-A'], { cwd: wt });
  execFileSync('git', ['commit', '-q', '-m', 'feat(05-01): build'], { cwd: wt });
  setSlice(ctx.state, '05-01', 'dispatched', { worktree: wt, branch: 'turbo-build/05-01', base });
  setSlice(ctx.state, '05-01', 'running', { pid: null });
  for (const s of ['begin', 'discuss', 'research', 'slice']) setStep(ctx.state, s, { state: 'done' });
  setStep(ctx.state, 'build', { state: 'running' });
  ctx.save();
  ctx.release();
  stopOnCard(t, r);
  await assert.rejects(runBuild({ root: r.root, phase: '5', resume: true, deps: { ...r.deps, checkpoint: (n) => { if (n === 'step:build') throw new Error('crash'); } } }), /crash/);
  const s = loadBuildState(runDir(r.root), '5').slices['05-01'];
  assert.deepEqual([s.state, s.tests], ['merged', 'green'], r.lines.join('\n'));
  assert.ok(r.lines.some((l) => /reconcile: 05-01 merged/.test(l)), r.lines.join('\n'));
  assert.equal(r.git('status', '--porcelain', '--', STATE_JSON), '');
});

// v0.6.1 (A/B on a real phase: a test red on the base made an unrelated merge red, and the fixer edited another
// slice's files): a merge is red only by the tests it turned red; the fixer works within the slice that turned them red
const OLD_RED = { 'test/old.test.js': "const test = require('node:test');\nconst assert = require('node:assert');\ntest('old is red', () => assert.equal(1, 2));\n" };
const redBase = (r) => {
  for (const [f, text] of Object.entries(OLD_RED)) r.write(f, text);
  r.commit('test: a test that is red before the phase');
};

test('a test red at the phase base makes no merge red: no fixer, every slice merged green', async (t) => {
  const plans = { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b', { reqs: ['DEMO-02'] }) };
  const r = await loopRig(t, { plans, slices: { '05-01': { files: files('a') }, '05-02': { files: files('b') } }, before: redBase });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.equal(r.a.acts().filter((x) => x.role === 'fixer').length, 0);
  assert.deepEqual(Object.values(r.ctx.state.slices).map((s) => [s.state, s.tests]), [['merged', 'green'], ['merged', 'green']]);
  const base = r.ctx.state.baseRed;
  assert.deepEqual([base.sha, base.known, base.tests], [r.ctx.state.base, true, ['old is red', 'test/old.test.js > old is red']]);
  const log = fs.readFileSync(path.join(r.root, '.planning', 'turbo', 'logs', 'supervisor.log'), 'utf8');
  assert.match(log, /tests after 05-0[12]: only tests red at the phase base already failed \(test\/old\.test\.js > old is red\); the merge counts green/);
  // v0.11.7: each test once in the log
  assert.match(log, /the phase base has 1 red test\(s\): test\/old\.test\.js > old is red(?:\r?\n|$)/);
  assert.equal((log.match(/the tests at the phase base [0-9a-f]{7} run once/g) ?? []).length, 1, 'the base runs once a phase');
  // the base's worktree is gone
  assert.ok(!r.git('worktree', 'list').includes('base-p5'));
  // v0.11.10: the end of the build step lists what its green does not cover
  // (review of 0.11.10, F11: the merges' judgement did not cover them; the phase's full run excuses none)
  assert.match(log, /the tests still excused as red before this phase \(1\), which the judgement of this build's merges and retests did not cover: test\/old\.test\.js > old is red \(each failed in a run of this build as at the phase base [0-9a-f]{7}; its log: .*tests-base-[0-9a-f]{7}-\d+\.log\); the phase's full test run \(the tests and close steps\) excuses none of them/);
  assert.equal(base.signs['test/old.test.js > old is red'].sig, 'AssertionError: # == #');
});

// v0.11.7 (live run 2026-12-03: the base run's checkout had no whole dependencies that minute; its one red test, on
// «Cannot find module» of a bare package, stayed excused for the whole phase): a base run with a fault of the machine is
// no base. A guard test that needs a package nobody installed, in every run.
const MISSING = { 'test/guard.test.js': "const test = require('node:test');\ntest('old guard', () => { require('no-such-package-q7'); });\n" };

// review of 0.11.7: a test that always fails on a machine fault in two base runs once made the whole base unknown, and
// every other test red before the phase then counted as the phase's own
test('v0.11.7: a phase base faulty twice with the same red tests keeps them as its red, the others too: no fixer, no card', async (t) => {
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a') },
    slices: { '05-01': { files: files('a') } },
    script: { fixes: [{ files: {}, result: 'nothing to change' }] },
    before: (x) => {
      for (const [f, text] of Object.entries({ ...MISSING, ...OLD_RED })) x.write(f, text);
      x.commit('test: a guard that needs a package, and a test red before the phase');
    },
  });
  every(t, () => Boolean(openCard(r.root)) && (answer(r.root, openCard(r.root).id, 2), true)); // a card: Stop here
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  const base = r.ctx.state.baseRed;
  assert.deepEqual([base.known, base.fault, base.tests], [true, undefined, ['old guard', 'old is red', 'test/guard.test.js > old guard', 'test/old.test.js > old is red']]);
  assert.equal(base.sign, "a dependency is not installed (Cannot find module 'no-such-package-q7')");
  const log = read(r, '.planning/turbo/logs/supervisor.log');
  assert.match(log, /the tests at the phase base failed on a fault of this machine \(a dependency is not installed: Cannot find module 'no-such-package-q7'\): that run is no base; the dependencies are made ready and the base runs once more/);
  assert.match(log, /the tests at the phase base failed on a fault of this machine again \(.*\), with the same red tests: they are kept as red before this phase \(the base carries that fault\)/);
  assert.equal((log.match(/the tests at the phase base [0-9a-f]{7} run once/g) ?? []).length, 1);
  // both red tests were red before the phase: the merge counts green
  assert.equal(fixerActs(r), 0);
  assert.deepEqual(readQuestions(r.root, '5'), []);
  assert.deepEqual([r.ctx.state.slices['05-01'].state, r.ctx.state.slices['05-01'].tests], ['merged', 'green']);
});

test('v0.11.7: a phase base faulty twice with other red tests each time keeps no list yet; the next red run takes the base again', async (t) => {
  const counter = path.join(tmpDir('base-differ'), 'count').replace(/\\/g, '/');
  // in the base's worktree only: run 1 two red guards on «Cannot find module», run 2 one, then none
  const guard = `const test = require('node:test');\nconst fs = require('node:fs');\nconst f = ${JSON.stringify(counter)};\nlet n = 0;\nif (__dirname.includes('base-p')) {\n  n = (fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0) + 1;\n  fs.writeFileSync(f, String(n));\n}\ntest('guard one', () => { if (n === 1 || n === 2) require('no-such-package-q7'); });\ntest('guard two', () => { if (n === 1) require('no-such-package-q7'); });\ntest('old is red', () => require('node:assert').equal(1, 2));\n`;
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a') },
    config: { build: { flake_rerun: false } },
    slices: { '05-01': { files: files('a') } },
    script: { fixes: [{ files: {}, result: 'nothing to change' }] },
    before: (x) => {
      x.write('test/old.test.js', guard);
      x.commit('test: guards, and a test red before the phase');
    },
  });
  every(t, () => Boolean(openCard(r.root)) && (answer(r.root, openCard(r.root).id, 2), true)); // a card: Stop here
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.equal(fs.readFileSync(counter, 'utf8'), '3', 'two faulty base runs, then the base taken again at the retest');
  const log = read(r, '.planning/turbo/logs/supervisor.log');
  assert.match(log, /the tests at the phase base failed on a fault of this machine again \(.*\), with other red tests than the run before: no list of tests red before this phase is kept yet, so this red run counts every red test of test\/old\.test\.js as the phase's; the next red run takes the base again/);
  assert.equal((log.match(/the tests at the phase base [0-9a-f]{7} run once/g) ?? []).length, 2);
  // the merge's red could not be told from the base: one fixer; at the retest the base is known and the old red excused
  assert.equal(fixerActs(r), 1);
  const base = r.ctx.state.baseRed;
  assert.deepEqual([base.known, base.fault, base.tests], [true, undefined, ['old is red', 'test/old.test.js > old is red']]);
  assert.match(log, /the retest is green but for tests red at the phase base already \(test\/old\.test\.js > old is red\)/);
  assert.deepEqual(readQuestions(r.root, '5'), []);
});

// v0.13.2: the ids of a run of several entries hold the entry's directory now; a list of before the update names none right
// (one entry with a directory has it in its ids as well)
for (const [what, full, dir] of [['several test.full entries', ['node --test', { dir: 'web', command: 'node --test' }], ''], ['one test.full entry in a directory', [{ dir: 'web', command: 'node --test' }], 'web/']]) test(`with ${what} a base list an older turbo kept is taken anew, once`, async (t) => {
  const old = "const test = require('node:test');\nconst assert = require('node:assert');\ntest('reads the settings', () => assert.equal(1, 2));\n";
  const at = (list) => Object.fromEntries(Object.entries(list).map(([k, v]) => [`${dir}${k}`, v]));
  const part = (id, name, o) => compactPlan({ id, files: Object.keys(at(files(name))), ...o });
  const r = await loopRig(t, {
    plans: { '05-01': part('05-01', 'a'), '05-02': part('05-02', 'b', { wave: 2, deps: ['05-01'] }) },
    config: { build: { flake_rerun: false }, test: { full } },
    slices: { '05-01': { files: at(files('a')) }, '05-02': { files: at(files('b')) } },
    before: (x) => {
      x.write('web/test/config.test.js', old);
      x.write('test/config.test.js', old.replace('1, 2', '1, 1'));
      x.commit('test: a test red before the phase, and its namesake');
    },
  });
  const sha = r.ctx.state.base;
  r.ctx.state.baseRed = { sha, green: false, tests: ['reads the settings', 'test/config.test.js > reads the settings'], known: true, why: null, log: null, signs: {}, at: '2026-12-01T00:00:00.000Z' };
  const cards = stopOnCard(t, r);
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual([cards, fixerActs(r)], [[], 0]);
  assert.deepEqual(distinctTests(r.ctx.state.baseRed.tests), ['web/test/config.test.js > reads the settings']);
  // (no package.json in web: its command takes no single files)
  assert.equal((logOf(r).match(/the tests at the phase base [0-9a-f]{7} run once, to tell what was red before this phase: every test(?: of web)?, since /g) ?? []).length, 1);
});

// v0.13.2: the base run is started by a red merge, on a machine its builders load; one ended by a limit was the record for
// good, and every test red before the phase counted as the phase's own at every merge after it
test('a phase base run that a limit ended runs once more; ended again it is final only for the suite\'s own time, a machine short of memory is asked again', async (t) => {
  const late = (by) => ({ green: false, code: 124, log: null, tests: [], whole: 'the run ended with exit code 124', leftover: null, signs: {}, timedOut: by === 'memory' ? { started: null, by, asked: '40', total: '32', free: '1', min: 120 } : { started: null, ...(by ? { by, quiet: '20' } : {}), min: 120 } });
  const red = { green: false, code: 1, log: null, tests: ['old is red', 'test/old.test.js > old is red'], whole: null, leftover: null, signs: null, timedOut: null };
  const go = async (runs, fixes = []) => {
    const asked = [];
    const r = await loopRig(t, {
      plans: { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b', { wave: 2, deps: ['05-01'] }) },
      config: { build: { flake_rerun: false } },
      slices: { '05-01': { files: files('a') }, '05-02': { files: files('b') } },
      script: { fixes },
      before: redBase,
    });
    r.ctx.deps.baseTests = async () => {
      asked.push(runs.length);
      return runs.shift() ?? assert.fail('one base run too many');
    };
    const cards = stopOnCard(t, r);
    const out = await runStep(r.ctx, 'build');
    return { r, out, cards, runs: asked.length, log: logOf(r), base: r.ctx.state.baseRed };
  };
  const once = await go([late(), red]);
  assert.deepEqual([once.out, once.runs, once.cards, fixerActs(once.r)], ['done', 2, [], 0], once.log);
  assert.match(once.log, /the tests at the phase base ran out of time: the test run was ended at its limit of 120 min: that run is no base; the dependencies are made ready and the base runs once more/);

  // twice short of memory: this red is the phase's (a fixer, which leaves it red), the retest asks the base again
  const memory = await go([late('memory'), late('memory'), red], [{ files: {}, result: 'nothing to change' }]);
  assert.deepEqual([memory.out, memory.runs, memory.cards, fixerActs(memory.r)], ['done', 3, [], 1], memory.log);
  assert.match(memory.log, /the next red run takes the base again \(build\.test_memory_pct changes that limit\)/);
  // v0.13.4: so does Windows ending the run with what held it together, which no setting changes
  const lost = await go([late('lost'), late('lost'), red], [{ files: {}, result: 'nothing to change' }]);
  assert.deepEqual([lost.out, lost.runs, lost.cards, fixerActs(lost.r)], ['done', 3, [], 1], lost.log);
  assert.match(lost.log, /the next red run takes the base again$/m);

  // twice out of time: that is the suite on this machine; no third run
  const time = await go([late(), late()], [{ files: {}, result: 'nothing to change' }]);
  assert.deepEqual([time.out, time.runs, time.cards.length], ['stopped', 2, 1], time.log);
  assert.deepEqual([time.base.known, time.base.fault], [false, undefined]);
  assert.match(time.log, /every red test of test\/old\.test\.js counts as the phase's from now on \(build\.timeout_min changes that limit\)/);
});

test('v0.11.7: a phase base faulty once runs again and is taken from the second run; a base red that passes alone is not kept', async (t) => {
  const flag = path.join(tmpDir('base-fault'), 'once').replace(/\\/g, '/');
  // the merge turns the old test red as well, so the base is asked for it
  const red = "if (fs.existsSync(__dirname + '/../src/a.js')) require('node:assert').equal(require('../src/a.js')(), 2);";
  // red in the base's worktree the first time only: «Cannot find module» of a bare package
  const once = `const test = require('node:test');\nconst fs = require('node:fs');\ntest('old guard', () => {\n  if (__dirname.includes('base-p') && !fs.existsSync(${JSON.stringify(flag)})) {\n    fs.writeFileSync(${JSON.stringify(flag)}, '');\n    require('no-such-package-q7');\n  }\n  ${red}\n});\n`;
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a') },
    slices: { '05-01': { files: files('a', { value: 1, expect: 2 }) } },
    script: { fixes: [{ files: src('a', 2), message: 'fix(05): the red test', result: 'fixed' }] },
    before: (x) => {
      x.write('test/old.test.js', once);
      x.commit('test: a guard');
    },
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  const base = r.ctx.state.baseRed;
  assert.deepEqual([base.green, base.known, base.tests], [true, true, []]);
  const log = read(r, '.planning/turbo/logs/supervisor.log');
  assert.match(log, /that run is no base; the dependencies are made ready and the base runs once more/);
  assert.match(log, /the phase base is green/);
  assert.doesNotMatch(log, /fault of this machine again/);
  assert.equal(fixerActs(r), 1);
  assert.deepEqual(readQuestions(r.root, '5'), []);
  // a base red with no machine fault that passes when its file runs alone: not kept
  const flag2 = path.join(tmpDir('base-flaky'), 'once').replace(/\\/g, '/');
  const flaky = `const test = require('node:test');\nconst assert = require('node:assert');\nconst fs = require('node:fs');\ntest('old flaky', () => {\n  if (__dirname.includes('base-p') && !fs.existsSync(${JSON.stringify(flag2)})) {\n    fs.writeFileSync(${JSON.stringify(flag2)}, '');\n    assert.fail('busy');\n  }\n  ${red}\n});\n`;
  const b = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a') },
    slices: { '05-01': { files: files('a', { value: 1, expect: 2 }) } },
    script: { fixes: [{ files: src('a', 2), message: 'fix(05): the red test', result: 'fixed' }] },
    before: (x) => {
      x.write('test/old.test.js', flaky);
      x.commit('test: a flaky guard');
    },
  });
  assert.equal(await runStep(b.ctx, 'build'), 'done');
  const bb = b.ctx.state.baseRed;
  assert.deepEqual([bb.green, bb.known, bb.tests], [false, true, []]);
  assert.deepEqual(bb.alone.passed, ['old flaky', 'test/old.test.js > old flaky']);
  assert.match(bb.alone.log, /tests-base-[0-9a-f]{7}-\d+-alone\.log$/);
  assert.match(read(b, '.planning/turbo/logs/supervisor.log'), /the phase base's red test passes when run again alone \(test\/old\.test\.js > old flaky\): not kept as red before this phase/);
});

// v0.11.10 (live runs 2026-12-03 and 2026-12-04: a base red excused by name for the whole phase hid a later failure the
// phase brought in; a base run under a fault of the machine excused tests that every earlier run had passed): a base
// red is excused only while it fails the same way, never once a run of this phase passed it, and never when it fails on
// a package the project's lockfile names.
const GUARD_A = "const test = require('node:test');\ntest('old guard', () => { const a = require('../src/a.js'); a.extra(); });\n";

test('v0.11.10: a test red at the phase base that fails another way after a merge is a new red; its fixer gets both lines', async (t) => {
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a') },
    config: { build: { flake_rerun: false } },
    slices: { '05-01': { files: files('a') } },
    script: { fixes: [{ files: { 'src/a.js': 'module.exports = Object.assign(() => 1, { extra: () => {} });\n' }, message: 'fix(05): the guard', result: 'fixed' }] },
    before: (x) => {
      x.write('test/guard.test.js', GUARD_A);
      x.commit('test: a guard of a module the phase adds');
    },
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  const base = r.ctx.state.baseRed;
  assert.deepEqual(base.tests, ['old guard', 'test/guard.test.js > old guard']);
  assert.equal(base.signs['test/guard.test.js > old guard'].sig, "Error: Cannot find module '<path>'");
  assert.equal(fixerActs(r), 1, 'the new red has its fixer');
  const [fixer] = r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer'));
  // (some node builds print «TypeError [Error]: …»: the line as the output has it, the signature without the tag)
  assert.match(fixer.stdin, /This test was red at the phase base already, but it fails another way now, so it is yours: "test\/guard\.test\.js > old guard" \(at the phase base: Error: Cannot find module '\.\.\/src\/a\.js'; now: TypeError(?: \[Error\])?: a\.extra is not a function\)\./);
  const log = read(r, '.planning/turbo/logs/supervisor.log');
  assert.match(log, /base red: a test red at the phase base fails another way now, so it counts as red: test\/guard\.test\.js > old guard \(at the base: Error: Cannot find module '\.\.\/src\/a\.js'; now: TypeError(?: \[Error\])?: a\.extra is not a function\)/);
  assert.doesNotMatch(log, /only tests red at the phase base already failed/);
  assert.equal(r.ctx.state.red, null, 'the retest after the fix is green');
});

test('v0.11.10: a base red that passed in an earlier run of this phase is not excused: the machine or the base checkout differs', async (t) => {
  const busy = path.join(tmpDir('busy'), 'busy').replace(/\\/g, '/');
  // it reads src/b.js (when there): 05-02's targeted run takes it in; the first merge's run is full
  const temp = `const test = require('node:test');\nconst fs = require('node:fs');\ntest('temp writes', () => {\n  try { require('../src/b.js'); } catch { /* not there yet */ }\n  if (fs.existsSync(${JSON.stringify(busy)})) throw new Error('EBUSY: resource busy or locked, rename 4711');\n});\n`;
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b', { wave: 2, deps: ['05-01'] }) },
    config: { build: { max_builders: 1, flake_rerun: false } },
    slices: { '05-01': { files: files('a') }, '05-02': { files: files('b') } },
    script: { fixes: [{ files: {}, result: 'nothing to change' }] },
    before: (x) => {
      x.write('test/temp.test.js', temp);
      x.commit('test: a test that writes in the temp folder');
    },
  });
  // the machine's fault begins after the first merge's run passed that test
  r.ctx.deps.checkpoint = (n) => {
    if (n === 'merged:05-02') fs.writeFileSync(busy, '');
  };
  let card = null;
  every(t, () => {
    const q = openCard(r.root);
    if (!q) return false;
    card = q;
    answer(r.root, q.id, 2); // a card: Stop here
    return true;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'stopped', r.lines.join('\n'));
  const base = r.ctx.state.baseRed;
  assert.deepEqual(base.tests, ['temp writes', 'test/temp.test.js > temp writes'], 'red at the base under the same fault');
  assert.match(base.passedIn['temp writes'], /^tests-[0-9a-f]{7}\.log$/);
  assert.equal(r.ctx.state.slices['05-02'].tests, 'red', 'the merge does not count green');
  assert.equal(fixerActs(r), 1);
  const log = read(r, '.planning/turbo/logs/supervisor.log');
  assert.match(log, /base red: a test red at the phase base passed in tests-[0-9a-f]{7}\.log, an earlier full run of this phase's build \(temp writes\): the machine or the base checkout differs from that run \(or this phase made it pass\), so the red at the base does not excuse it; it counts as red/);
  assert.doesNotMatch(log, /only tests red at the phase base already failed/);
  // review of 0.11.10 (F8): the fixer and the card say why a test red at the base counts as this phase's red
  const [fixer] = r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer'));
  assert.match(fixer.stdin, /This test was red at the phase base too, yet it counts as this phase's red: "test\/temp\.test\.js > temp writes" \(it passed in tests-[0-9a-f]{7}\.log, an earlier full run of this phase's build\)\. This merge need not have caused it/);
  assert.match(card.context, /Of them, red before this phase too but counted now: 1; the details say why\./);
  assert.ok(card.details.some((d) => /^red at the phase base too, counted now: test\/temp\.test\.js > temp writes — it passed in tests-[0-9a-f]{7}\.log, an earlier full run of this phase's build$/.test(d)), card.details.join('\n'));
});

const LOCK = (pkg) => `${JSON.stringify({ name: 'demo', lockfileVersion: 3, packages: { '': { name: 'demo' }, [`node_modules/${pkg}`]: { version: '1.0.0' } } }, null, 2)}\n`;
test('v0.11.10: base reds on a package the lockfile names are a state of the base checkout and not excused: a load smoke and a file that fails to load', async (t) => {
  const smoke = "const test = require('node:test');\nconst assert = require('node:assert');\ntest('loads every module', () => {\n  const errors = [];\n  for (const m of ['no-such-package-q7', 'no-such-package-q8']) {\n    try { require(m); } catch (e) { errors.push(e.message.split(/\\r?\\n/)[0]); }\n  }\n  assert.deepEqual(errors, []);\n});\n";
  const top = "const test = require('node:test');\nrequire('no-such-package-q7');\ntest('never runs', () => {});\n";
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a') },
    config: { build: { flake_rerun: false } },
    slices: { '05-01': { files: files('a') } },
    script: { fixes: [{ files: {}, result: 'nothing to change' }] },
    before: (x) => {
      x.write('package-lock.json', LOCK('no-such-package-q7'));
      x.write('test/smoke.test.js', smoke);
      x.write('test/top.test.js', top);
      x.commit('test: a load smoke, and a module that needs a package');
    },
  });
  every(t, () => Boolean(openCard(r.root)) && (answer(r.root, openCard(r.root).id, 2), true)); // a card: Stop here
  assert.equal(await runStep(r.ctx, 'build'), 'stopped');
  const base = r.ctx.state.baseRed;
  assert.deepEqual(base.tests, [], 'nothing excused');
  assert.deepEqual([base.lockMissing.pkgs, base.lockMissing.lockfiles], [['no-such-package-q7'], ['package-lock.json']]);
  assert.equal(distinctTests(base.lockMissing.tests).length, 2, base.lockMissing.tests.join('; '));
  assert.ok(base.lockMissing.tests.includes('test/smoke.test.js > loads every module'));
  assert.equal(r.ctx.state.slices['05-01'].tests, 'red', 'the merge does not count green');
  const log = read(r, '.planning/turbo/logs/supervisor.log');
  assert.match(log, /the phase base's red tests fail on packages the project's lockfile names \(no-such-package-q7; package-lock\.json\) and its checkout lacks: a state of the base checkout, not a red of its code, so they are not excused/);
  assert.doesNotMatch(log, /only tests red at the phase base already failed/);
  // review of 0.11.10 (F8): the fixer is told why these count, and that only an install mends that
  const [fixer] = r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer'));
  assert.ok(fixer.stdin.includes('"test/smoke.test.js > loads every module" (at the phase base it failed on a package the base checkout lacked (no-such-package-q7, named in package-lock.json))'), fixer.stdin);
  assert.match(fixer.stdin, /what only an install or the machine can mend is not yours to change/);
});

test('v0.11.10: a base record from before 0.11.10 whose log fails a test on a package the lockfile names excuses it in no run, the first included', async (t) => {
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a') },
    config: { build: { flake_rerun: false } },
    slices: { '05-01': { files: files('a') } },
    script: { fixes: [{ files: {}, result: 'nothing to change' }] },
    before: (x) => {
      x.write('package-lock.json', LOCK('no-such-package-q7'));
      for (const [f, text] of Object.entries(MISSING)) x.write(f, text);
      x.commit('test: a guard that needs a package of the lockfile');
    },
  });
  const log = path.join(tmpDir('old-base'), 'tests-base-old.log');
  fs.writeFileSync(log, ['✖ failing tests:', '', 'test at test/guard.test.js:2:1', '✖ old guard (1ms)', "  Error: Cannot find module 'no-such-package-q7'", ''].join('\n'));
  r.ctx.state.baseRed = { sha: r.ctx.state.base, green: false, tests: ['old guard', 'test/guard.test.js > old guard'], known: true, why: null, log, at: '2026-12-01T00:00:00.000Z' };
  r.ctx.save();
  every(t, () => Boolean(openCard(r.root)) && (answer(r.root, openCard(r.root).id, 2), true)); // a card: Stop here
  assert.equal(await runStep(r.ctx, 'build'), 'stopped');
  assert.equal(r.ctx.state.slices['05-01'].tests, 'red', 'the first run after the resume excuses nothing');
  assert.deepEqual(r.ctx.state.baseRed.tests, []);
  assert.deepEqual(r.ctx.state.baseRed.lockMissing.pkgs, ['no-such-package-q7']);
  assert.doesNotMatch(read(r, '.planning/turbo/logs/supervisor.log'), /only tests red at the phase base already failed/);
});

test('v0.11.10: a base record from before 0.11.10 (no signs) reads them from its base log; with that log gone its tests are excused by name', async (t) => {
  for (const gone of [false, true]) {
    const r = await loopRig(t, {
      plans: { '05-01': plan('05-01', 'a') },
      config: { build: { flake_rerun: false } },
      slices: { '05-01': { files: files('a') } },
      script: { fixes: [{ files: {}, result: 'nothing to change' }] },
      before: redBase,
    });
    const log = path.join(tmpDir('old-base'), 'tests-base-old.log');
    if (!gone) fs.writeFileSync(log, ['✖ failing tests:', '', 'test at test/old.test.js:3:1', '✖ old is red (1ms)', '  Error: another failure at the base', ''].join('\n'));
    r.ctx.state.baseRed = { sha: r.ctx.state.base, green: false, tests: ['old is red', 'test/old.test.js > old is red'], known: true, why: null, log, at: '2026-12-01T00:00:00.000Z' };
    r.ctx.save();
    every(t, () => Boolean(openCard(r.root)) && (answer(r.root, openCard(r.root).id, 2), true)); // a card: Stop here
    assert.equal(await runStep(r.ctx, 'build'), gone ? 'done' : 'stopped', String(gone));
    const text = read(r, '.planning/turbo/logs/supervisor.log');
    assert.doesNotMatch(text, /the tests at the phase base [0-9a-f]{7} run once/, 'the record stands: no base run');
    if (gone) {
      assert.match(text, /the record of the tests red at the phase base comes from an older turbo and its log .* is gone: its 1 red test\(s\) are excused by name, as before/);
      assert.equal(r.ctx.state.baseRed.signs, null);
      assert.equal(fixerActs(r), 0);
    } else {
      assert.match(text, /the record of the tests red at the phase base comes from an older turbo: how its red tests fail is read from its log /);
      assert.equal(r.ctx.state.baseRed.signs['test/old.test.js > old is red'].sig, 'Error: another failure at the base');
      assert.match(text, /fails another way now, so it counts as red: test\/old\.test\.js > old is red \(at the base: Error: another failure at the base; now: AssertionError/);
      assert.equal(fixerActs(r), 1);
    }
  }
});

// review of 0.11.10 (F1, the reader's dupname2): merge 1 has a flaky test in a file that also holds a passing test named
// like the base red («works»); its run alone passed «works»; merge 2's full run fails the base red exactly as at the base.
// A run of some files alone proves nothing about the base red's own test, and a full run where the name also fails
// proves nothing either: the base red stays excused, and the build goes on
test('review of 0.11.10: a test of the base red\'s name that passes in another file (a run alone, a run where the base red fails too) un-excuses nothing', async (t) => {
  const marker = path.join(tmpDir('flake'), 'once').replace(/\\/g, '/');
  const aTest = `const test = require('node:test');\nconst assert = require('node:assert');\nconst fs = require('node:fs');\ntest('a', () => { if (!fs.existsSync(${JSON.stringify(marker)})) { fs.writeFileSync(${JSON.stringify(marker)}, ''); assert.fail('first run only'); } assert.equal(require('../src/a.js')(), 1); });\ntest('works', () => assert.ok(true));\n`;
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b', { wave: 2, deps: ['05-01'] }) },
    config: { build: { max_builders: 1 } },
    slices: { '05-01': { files: { ...src('a', 1), 'test/a.test.js': aTest } }, '05-02': { files: files('b') } },
    script: { fixes: [{ files: {}, result: 'nothing to change' }] },
    before: (x) => {
      x.write('test/old.test.js', "const test = require('node:test');\nconst assert = require('node:assert');\ntest('works', () => assert.equal(1, 2));\n");
      x.commit('test: red before the phase');
    },
  });
  every(t, () => Boolean(openCard(r.root)) && (answer(r.root, openCard(r.root).id, 2), true)); // a card: Stop here
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.ok(r.lines.some((l) => /flake: 1 red test passes when run again alone \(test\/a\.test\.js > a\)/.test(l)), 'the run alone of a.test.js passed «works» there');
  assert.deepEqual(r.ctx.state.baseRed.passedIn ?? {}, {});
  assert.deepEqual(Object.values(r.ctx.state.slices).map((s) => [s.state, s.tests]), [['merged', 'green'], ['merged', 'green']]);
  assert.equal(fixerActs(r), 0);
  assert.deepEqual(readQuestions(r.root, '5'), []);
});

// review of 0.11.10 (F2, the reader's proto): a base red named like a key of Object.prototype was never excused (the
// record's lookups found the inherited function)
test('review of 0.11.10: base reds named toString, constructor and __proto__ are excused like any other', async (t) => {
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a') },
    config: { build: { flake_rerun: false } },
    slices: { '05-01': { files: files('a') } },
    script: { fixes: [{ files: {}, result: 'nothing to change' }] },
    before: (x) => {
      x.write('test/old.test.js', "const test = require('node:test');\nconst assert = require('node:assert');\nfor (const n of ['toString', 'constructor', '__proto__']) test(n, () => assert.equal(1, 2));\n");
      x.commit('test: red before the phase');
    },
  });
  every(t, () => Boolean(openCard(r.root)) && (answer(r.root, openCard(r.root).id, 2), true)); // a card: Stop here
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual([r.ctx.state.slices['05-01'].state, r.ctx.state.slices['05-01'].tests], ['merged', 'green']);
  assert.equal(fixerActs(r), 0);
  const base = r.ctx.state.baseRed;
  assert.deepEqual(Object.keys(base.signs).sort(), ['__proto__', 'constructor', 'test/old.test.js > __proto__', 'test/old.test.js > constructor', 'test/old.test.js > toString', 'toString']);
  assert.deepEqual(Object.keys(base.excused).sort(), ['test/old.test.js > __proto__', 'test/old.test.js > constructor', 'test/old.test.js > toString']);
  // and the record survives its file: own keys after a save and a load
  const saved = loadBuildState(runDir(r.root), '5').baseRed;
  assert.equal(Object.hasOwn(saved.signs, '__proto__'), true);
  assert.match(read(r, '.planning/turbo/logs/supervisor.log'), /the tests still excused as red before this phase \(3\)/);
});

test('with a red base, the fixer of a red merge gets only the tests it turned red and its slice\'s files', async (t) => {
  const plans = { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b', { reqs: ['DEMO-02'] }) };
  const r = await loopRig(t, {
    plans,
    config: { build: { max_builders: 1 } },
    slices: { '05-01': { files: files('a', { value: 1, expect: 2 }) }, '05-02': { files: files('b') } },
    script: { fixes: [{ files: { 'src/a.js': 'module.exports = () => 2;\n' }, message: 'fix(05): the red test', result: 'fixed' }] },
    before: redBase,
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  const fixer = r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer'));
  assert.equal(fixer.length, 1);
  assert.ok(fixer[0].stdin.includes('The merge of slice 05-01 turned these tests red: "test/a.test.js > a". Other failures in the output were red before this phase: leave them alone.'), fixer[0].stdin);
  assert.ok(fixer[0].stdin.includes('Change only the files of slice 05-01: src/a.js, test/a.test.js. Code checks your commits against that list'), fixer[0].stdin);
  assert.ok(!fixer[0].stdin.includes('"old is red"'));
  assert.equal(r.ctx.state.red, null, 'the retest is green but for the base\'s red test');
  assert.deepEqual(Object.values(r.ctx.state.slices).map((s) => s.state), ['merged', 'merged']);
});

test('a fixer that changes another slice\'s file is refused: its commits set aside, the owner asked', async (t) => {
  const plans = { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b', { reqs: ['DEMO-02'] }) };
  const r = await loopRig(t, {
    plans,
    config: { build: { max_builders: 1 } },
    slices: { '05-01': { files: files('a', { value: 1, expect: 2 }) }, '05-02': { files: files('b') } },
    script: { fixes: [{ files: { 'src/a.js': 'module.exports = () => 2;\n', 'src/b.js': 'module.exports = () => 9;\n' }, message: 'fix(05): the red test', result: 'fixed' }] },
  });
  let fixBase = null;
  every(t, () => {
    fixBase ??= r.ctx.state.red?.fixBase ?? null;
    const q = openCard(r.root);
    if (!q) return false;
    assert.match(q.question, /fixing the tests one part of the work turned red needed changes outside that part/);
    answer(r.root, q.id, 3); // Stop here (2 keeps the fix)
    return true;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'stopped');
  const red = r.ctx.state.red;
  assert.deepEqual(red.scope, ['src/b.js']);
  assert.equal(r.git('rev-parse', 'HEAD'), fixBase, 'the fixer\'s commit is off the phase branch');
  assert.match(red.setAside[0], /^turbo-salvage\/fix-05-01-\d{8}T\d{6}Z$/);
  assert.equal(r.git('log', '-1', '--format=%s', red.setAside[0]), 'fix(05): the red test');
  assert.equal(fs.existsSync(path.join(r.root, 'src', 'b.js')), false);
  assert.equal(readLaneStatus(r.root, '5').reason, 'phase 5 build stopped at step build: fixing the tests one part of the work turned red needed changes outside that part');
  assert.equal(r.ctx.state.slices['05-02'].state, 'waiting', 'nothing new started while red');
});

test('v0.13.2: the guard of a slice in a dynamic-route folder keeps the files beside it out; a granted file there holds for the phase', async (t) => {
  const route = { 'src/app/[id]/a.js': 'module.exports = () => 1;\n', 'test/a.test.js': spec('app/[id]/a', 2) };
  const r = await loopRig(t, {
    plans: { '05-01': compactPlan({ id: '05-01', files: Object.keys(route) }) },
    slices: { '05-01': { files: route } },
    script: { fixes: [{ files: { 'src/app/[id]/a.js': 'module.exports = () => 2;\n', 'src/app/other.js': 'module.exports = 1;\n' }, message: 'fix(05): the red test', result: 'fixed' }] },
  });
  const seen = [];
  every(t, () => {
    const q = openCard(r.root);
    if (!q) return false;
    seen.push(q);
    answer(r.root, q.id, q.options.findIndex((o) => o.label === 'Go on') + 1);
    return false;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.equal(seen.length, 1, 'the owner is asked about the file outside');
  assert.ok(seen[0].details.some((l) => l.includes('src/app/other.js')), seen[0].details.join('\n'));
  assert.deepEqual(conditionFiles(r.root, 'files: src/app/[id]/b.js, src/app/*.js'), ['src/app/[id]/b.js']);
});

test('the owner keeps a fix that went outside the slice: its commits come back and the retest decides', async (t) => {
  const plans = { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b', { reqs: ['DEMO-02'] }) };
  const r = await loopRig(t, {
    plans,
    config: { build: { max_builders: 1 } },
    slices: { '05-01': { files: files('a', { value: 1, expect: 2 }) }, '05-02': { files: files('b') } },
    script: { fixes: [{ files: { 'src/a.js': 'module.exports = () => 2;\n', 'src/shared.js': 'module.exports = 1;\n' }, message: 'fix(05): the red test', result: 'fixed' }] },
  });
  let card = null;
  every(t, () => {
    const q = openCard(r.root);
    if (!q) return false;
    card = q.id;
    answer(r.root, q.id, 2); // Go on: keep that fix
    return true;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.equal(r.ctx.state.red, null);
  assert.ok(r.git('log', '--format=%s').split('\n').includes('fix(05): the red test'), 'the kept fix is on the phase branch');
  assert.equal(read(r, 'src/shared.js'), 'module.exports = 1;\n');
  assert.equal(r.a.acts().filter((x) => x.role === 'fixer').length, 1, 'no second fixer');
  assert.deepEqual(Object.values(r.ctx.state.slices).map((s) => s.state), ['merged', 'merged']);
  // v0.11.10: the log names the card and who answered it
  assert.ok(r.lines.some((l) => new RegExp(`build: the fix of the tests after 05-01 is kept \\(${card} answered by the owner\\): its commits are back from turbo-salvage/fix-05-01-`).test(l)), r.lines.join('\n'));
});

// v0.11.10 (live run 2026-12-04: «the owner keeps the fix» after an answer given --by agent)
test('the owner\'s assistant keeps a fix that went outside the slice: the log says the assistant answered, never the owner', async (t) => {
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a') },
    slices: { '05-01': { files: files('a', { value: 1, expect: 2 }) } },
    script: { fixes: [{ files: { 'src/a.js': 'module.exports = () => 2;\n', 'src/shared.js': 'module.exports = 1;\n' }, message: 'fix(05): the red test', result: 'fixed' }] },
  });
  let card = null;
  every(t, () => {
    const q = openCard(r.root);
    if (!q) return false;
    card = q.id;
    answerQuestion({ root: r.root, phase: '5', id: q.id, option: 2, by: 'agent', laneRunning: true }); // Go on
    return true;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.ok(r.lines.some((l) => l.includes(`the fix of the tests after 05-01 is kept (${card} answered by the owner's assistant, not by the owner)`)), r.lines.join('\n'));
  assert.ok(!r.lines.some((l) => /the owner keeps/.test(l)), r.lines.join('\n'));
});

// v0.6.1 (review): a slice a restart's reconcile merged while the fixer's window was open is no fixer's commit, and its
// merge keeps the fixer's commits on the branch (no reset)
test('fixerWindow: the first-parent commits that are no merge; a merge on the line is told', async (t) => {
  const { fixerWindow } = await import('../lib/build.mjs');
  const r = await loopRig(t, { plans: { '05-01': plan('05-01', 'a') } });
  const from = r.git('rev-parse', 'HEAD');
  r.git('checkout', '-q', '-b', 'side');
  r.write('src/slice.js', 'module.exports = 1;\n');
  r.commit('feat(05-02): a slice commit');
  r.git('checkout', '-q', '-');
  r.write('src/fix.js', 'module.exports = 2;\n');
  r.write('.planning/STATE.md', '# state\n');
  r.commit('fix(05): the fixer');
  r.git('merge', '-q', '--no-ff', '-m', 'chore(phase-5): merge slice 05-02', 'side');
  const w = fixerWindow(r.root, from);
  assert.deepEqual(w.files, ['src/fix.js']);
  assert.equal(w.shas.length, 1);
  assert.equal(w.merges.length, 1);
});

// live run 2026-11-11: a fixer asked the owner whether it may change test files outside its slice, the owner said yes,
// the fixer changed exactly those, and the scope guard set them aside and asked again (ask-8 -> ask-9).
const SCOPE_ASK = 'Need you.\n## OWNER QUESTION\nQuestion: May I update the shared inventory test outside this slice?\nContext: It lists every file; the new one is missing.\nFiles: src/shared.js\nOptions:\n1. Yes — update it (recommended) (grants)\n2. No — leave it red';
const scopeRig = (t, ask = SCOPE_ASK) => loopRig(t, {
  plans: { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b', { reqs: ['DEMO-02'] }) },
  config: { build: { max_builders: 1 } },
  slices: { '05-01': { files: files('a', { value: 1, expect: 2 }) }, '05-02': { files: files('b') } },
  script: { fixes: [{ ask, files: { 'src/a.js': 'module.exports = () => 2;\n', 'src/shared.js': 'module.exports = 1;\n' }, message: 'fix(05): the red test', result: 'fixed' }] },
});

// v0.11.0 (live run 2026-11-30): the owner's assistant answers for the owner; its «yes» is the same one decision
test('a fixer that asked the owner during its round keeps its changes outside the slice: no second card', async (t) => {
  const plans = { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b', { reqs: ['DEMO-02'] }) };
  const ask = SCOPE_ASK;
  for (const by of ['pane', 'agent']) {
    const r = await loopRig(t, {
      plans,
      config: { build: { max_builders: 1 } },
      slices: { '05-01': { files: files('a', { value: 1, expect: 2 }) }, '05-02': { files: files('b') } },
      script: { fixes: [{ ask, files: { 'src/a.js': 'module.exports = () => 2;\n', 'src/shared.js': 'module.exports = 1;\n' }, message: 'fix(05): the red test', result: 'fixed' }] },
    });
    const asked = [];
    every(t, () => {
      const q = openCard(r.root);
      if (!q) return false;
      asked.push(q.question);
      answerQuestion({ root: r.root, phase: '5', id: q.id, option: 1, by, laneRunning: true });
      return true;
    });
    assert.equal(await runStep(r.ctx, 'build'), 'done', by);
    assert.deepEqual(asked, ['May I update the shared inventory test outside this slice?'], `${by}: only the fixer's own question`);
    assert.equal(r.ctx.state.red, null, by);
    assert.equal(read(r, 'src/shared.js'), 'module.exports = 1;\n', by);
    const log = fs.readFileSync(path.join(r.root, '.planning', 'turbo', 'logs', 'supervisor.log'), 'utf8');
    const who = by === 'agent' ? "by the owner's assistant, not by the owner" : 'by the owner';
    assert.ok(new RegExp(`the fixer changed files outside slice 05-01 \\(src/shared\\.js\\), as allowed in ask-\\d+ \\(${who}\\): kept`).test(log), `${by}: ${log}`);
  }
});

// turbo's own answers never widen a fixer's scope: the guard's card follows, as for a «no»
test('turbo\'s automatic answer or a standing rule choosing the allowing option allows nothing: the fix goes aside', async (t) => {
  for (const by of ['auto', 'standing-rule']) {
    const r = await scopeRig(t);
    const asked = [];
    every(t, () => {
      const q = openCard(r.root);
      if (!q) return false;
      asked.push(q.question);
      if (asked.length === 1) answerQuestion({ root: r.root, phase: '5', id: q.id, option: 1, by, laneRunning: true });
      else answer(r.root, q.id, 3);
      return asked.length >= 2;
    });
    assert.equal(await runStep(r.ctx, 'build'), 'stopped', by);
    assert.equal(asked.length, 2, `${by}: the guard asked after the fixer's question`);
    assert.deepEqual(r.ctx.state.red.scope, ['src/shared.js'], by);
    assert.equal(fs.existsSync(path.join(r.root, 'src', 'shared.js')), false, `${by}: the fix is off the phase branch`);
  }
});

// the side check of 2026-11-11: only the option that allows the change counts, and only for the files it names
test('the owner\'s «no», or an allowing option without the file in Files, keeps the scope guard: the fix goes aside', async (t) => {
  for (const [option, ask] of [[2, SCOPE_ASK], [1, SCOPE_ASK.replace('Files: src/shared.js', 'Files: src/other.js')]]) {
    const r = await scopeRig(t, ask);
    const asked = [];
    every(t, () => {
      const q = openCard(r.root);
      if (!q) return false;
      asked.push(q.question);
      // the fixer's question gets the option under test; the guard's card: Stop here (then the poller ends)
      answer(r.root, q.id, asked.length === 1 ? option : 3);
      return asked.length >= 2;
    });
    assert.equal(await runStep(r.ctx, 'build'), 'stopped');
    assert.equal(asked.length, 2, `option ${option}: the guard asked after the fixer's question`);
    assert.deepEqual(r.ctx.state.red.scope, ['src/shared.js']);
    assert.equal(fs.existsSync(path.join(r.root, 'src', 'shared.js')), false, 'the fix is off the phase branch');
  }
});

// issue #25 (a report of 2026-12-03: three slices each turned the same registry test outside them red, and the same
// scope card was asked three times): an allowance answered once holds for the phase. A registry test outside both
// slices that names their sources; each slice's merge turns it red, and each fixer has to change it.
const REGISTRY = (known) => `const test = require('node:test');\nconst assert = require('node:assert');\nconst fs = require('node:fs');\nconst path = require('node:path');\nconst KNOWN = ${JSON.stringify(known)};\ntest('every source is registered', () => {\n  for (const n of ['a', 'b']) if (fs.existsSync(path.join(__dirname, '..', 'src', n + '.js'))) assert.ok(KNOWN.includes(n), n + ' is not registered');\n});\n`;
const registryRig = (t, ask = null) => loopRig(t, {
  plans: { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b', { reqs: ['DEMO-02'] }) },
  config: { build: { max_builders: 1 } },
  slices: { '05-01': { files: files('a') }, '05-02': { files: files('b') } },
  before: (x) => {
    x.write('test/registry.test.js', REGISTRY([]));
    x.commit('test: the registry');
  },
  script: { fixes: [{ ...(ask ? { ask } : {}), files: { 'test/registry.test.js': REGISTRY(['a']) }, message: 'fix(05): register a', result: 'fixed' }, { files: { 'test/registry.test.js': REGISTRY(['a', 'b']) }, message: 'fix(05): register b', result: 'fixed' }] },
});

test('#25: two slices that turn one registry test outside them red: the scope card is asked once; the next fixer is told the file', async (t) => {
  const r = await registryRig(t);
  const asked = [];
  every(t, () => {
    const q = openCard(r.root);
    if (!q || asked.includes(q.id)) return false;
    asked.push(q.id);
    assert.match(q.question, /needed changes outside that part/);
    answer(r.root, q.id, 2); // Go on: keep that fix
    // a note sent after the answer reaches the next fixer's prompt
    appendInbox(r.root, '5', { kind: 'note', by: 'owner', text: 'The registry lists every source by name.' });
    return false;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.equal(asked.length, 1, `one card: ${asked.join(', ')}`);
  assert.deepEqual(r.ctx.state.fixAllowed, [{ files: ['test/registry.test.js'], by: `${asked[0]} (by the owner)` }]);
  assert.deepEqual(Object.values(r.ctx.state.slices).map((s) => [s.state, s.tests]), [['merged', 'green'], ['merged', 'green']]);
  assert.equal(r.ctx.state.red, null);
  assert.equal(read(r, 'test/registry.test.js'), REGISTRY(['a', 'b']));
  const fixers = r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer'));
  assert.equal(fixers.length, 2);
  assert.ok(!fixers[0].stdin.includes('earlier in this phase'), fixers[0].stdin);
  assert.ok(fixers[1].stdin.includes('Change only the files of slice 05-02: src/b.js, test/b.test.js. Changes to these files outside the slice were allowed earlier in this phase; you may change them too: test/registry.test.js. Code checks your commits against these lists'), fixers[1].stdin);
  assert.ok(fixers[1].stdin.includes('The registry lists every source by name.'), 'the note reaches the next fixer');
  const log = read(r, '.planning/turbo/logs/supervisor.log');
  assert.match(log, /ask-\d+ \(by the owner\) allows test\/registry\.test\.js to every later fixer of this phase/);
  assert.match(log, /fixing the red tests after 05-02 \(only its files: src\/b\.js, test\/b\.test\.js\); also allowed earlier in this phase: test\/registry\.test\.js/);
  assert.match(log, /the fixer changed files outside slice 05-02 \(test\/registry\.test\.js\), as allowed earlier in this phase in ask-\d+ \(by the owner\): kept/);
});

// review of 0.11.7: a directory or a glob granted once to one fixer opened all of it to every later fixer of the phase
test('#25: a directory or a glob the owner granted on a fixer\'s question holds for that round only; the next slice asks again', async (t) => {
  for (const grant of ['test', 'test/registry*']) {
    const ask = `Need you.\n## OWNER QUESTION\nQuestion: May I update the registry test outside this slice?\nContext: It lists every source.\nFiles: ${grant}\nOptions:\n1. Yes — update it (recommended) (grants)\n2. No — leave it red`;
    const r = await registryRig(t, ask); // the first fixer asks before its change
    const asked = [];
    every(t, () => {
      const q = openCard(r.root);
      if (!q || asked.some((a) => a.id === q.id)) return false;
      asked.push(q);
      answer(r.root, q.id, /^May I update/.test(q.question) ? 1 : 2); // the grant; Go on on the scope card
      return false;
    });
    assert.equal(await runStep(r.ctx, 'build'), 'done', grant);
    assert.deepEqual(asked.map((q) => /^May I update/.test(q.question) ? 'grant' : /needed changes outside that part/.test(q.question) ? 'scope' : q.question), ['grant', 'scope'], grant);
    assert.deepEqual(r.ctx.state.fixAllowed, [{ files: ['test/registry.test.js'], by: `${asked[1].id} (by the owner)` }], grant);
    assert.equal(read(r, 'test/registry.test.js'), REGISTRY(['a', 'b']), grant);
    assert.ok(r.lines.some((l) => l.endsWith(`${asked[0].id} (by the owner) allows ${grant} to this fixer only: a directory or a glob is not kept for the phase`)), r.lines.join('\n'));
  }
});

// review of 0.11.7: a Files entry the file system refuses to look up (a NUL byte here; a name too long or with
// characters the OS does not allow alike) threw out of the build where the grant was kept for the phase
test('#25: a Files entry that cannot be looked up is no exact file: the build goes on, the exact file of the grant holds for the phase', async (t) => {
  const bad = 'test/bad\u0000name.js';
  const ask = `Need you.\n## OWNER QUESTION\nQuestion: May I update the registry test outside this slice?\nContext: It lists every source.\nFiles: test/registry.test.js, ${bad}\nOptions:\n1. Yes — update it (recommended) (grants)\n2. No — leave it red`;
  const r = await registryRig(t, ask);
  const asked = [];
  every(t, () => {
    const q = openCard(r.root);
    if (!q || asked.includes(q.id)) return false;
    asked.push(q.id);
    answer(r.root, q.id, 1); // the grant
    return false;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.equal(asked.length, 1, `the grant only, no scope card: ${asked.join(', ')}`);
  assert.deepEqual(r.ctx.state.fixAllowed, [{ files: ['test/registry.test.js'], by: `${asked[0]} (by the owner)` }]);
  assert.equal(read(r, 'test/registry.test.js'), REGISTRY(['a', 'b']));
  assert.ok(r.lines.some((l) => l.endsWith(`${asked[0]} (by the owner) allows ${bad} to this fixer only: a directory or a glob is not kept for the phase`)), r.lines.join('\n'));
});

test('#25: turbo\'s automatic Go on on the scope card allows nothing for the phase: the next slice asks again', async (t) => {
  const r = await registryRig(t);
  const asked = [];
  every(t, () => {
    const q = openCard(r.root);
    if (!q || asked.includes(q.id)) return false;
    asked.push(q.id);
    answerQuestion({ root: r.root, phase: '5', id: q.id, option: 2, by: 'auto', laneRunning: true });
    return false;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.equal(asked.length, 2, asked.join(', '));
  assert.equal(r.ctx.state.fixAllowed ?? null, null);
});

// v0.11.10 (live run 2026-12-04: a fixer's question answered «yes», the fix made, and the scope guard still took the
// commit off the phase branch and asked a second card whose recommended Try again would have looped): one decision, one
// card. A grant covers exactly the files it names; the guard stays for any other file.
const scopeFixRig = (t, { ask = SCOPE_ASK, files: changed = { 'src/a.js': 'module.exports = () => 2;\n', 'src/shared.js': 'module.exports = 1;\n' } } = {}) => loopRig(t, {
  plans: { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b', { reqs: ['DEMO-02'] }) },
  config: { build: { max_builders: 1 } },
  slices: { '05-01': { files: files('a', { value: 1, expect: 2 }) }, '05-02': { files: files('b') } },
  script: { fixes: [{ ask, files: changed, message: 'fix(05): the red test', result: 'fixed' }] },
});
const isAsk = (q) => /^May I update/.test(q.question);

test('v0.11.10: a granted file is kept with the fix; a file the grant does not name keeps the guard, and the scope card names only it', async (t) => {
  const r = await scopeFixRig(t, { files: { 'src/a.js': 'module.exports = () => 2;\n', 'src/shared.js': 'module.exports = 1;\n', 'src/extra.js': 'module.exports = 3;\n' } });
  const asked = [];
  every(t, () => {
    const q = openCard(r.root);
    if (!q || asked.some((a) => a.id === q.id)) return false;
    asked.push(q);
    answer(r.root, q.id, isAsk(q) ? 1 : 3); // the grant; Stop here on the scope card
    return asked.length >= 2;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'stopped');
  assert.deepEqual(asked.map((q) => (isAsk(q) ? 'grant' : 'scope')), ['grant', 'scope']);
  assert.deepEqual(r.ctx.state.red.scope, ['src/extra.js'], 'only the file no grant names');
  const card = asked[1];
  assert.equal(card.context, 'The fix changed files outside its part of the work: 1. It is set aside: Go on brings it back and tests again; Try again runs the fix anew.');
  assert.ok(card.details.includes('files outside the slice: src/extra.js'), card.details.join('\n'));
  assert.ok(card.details.includes("allowed by the answer to the fixer's question, kept with the fix: src/shared.js"), card.details.join('\n'));
  assert.ok(card.details.includes('changed outside: src/extra.js (+1 -0)'), card.details.join('\n'));
  // (review of 0.11.10, F9: the allowed file goes aside with the rest, and the log says so; never «kept»)
  assert.ok(r.lines.some((l) => l.endsWith(`the fixer changed files outside slice 05-01 (src/shared.js), as allowed in ${asked[0].id} (by the owner), but the same commits also change files nothing allows (src/extra.js), so they go aside with them (Go on on the scope card brings them all back)`)), r.lines.join('\n'));
  assert.ok(!r.lines.some((l) => /\(src\/shared\.js\), as allowed in .*: kept$/.test(l)), r.lines.join('\n'));
  assert.equal(fs.existsSync(path.join(r.root, 'src', 'shared.js')), false, 'it went aside with the rest');
  assert.ok(r.lines.some((l) => l.endsWith(`the fixer changed files outside slice 05-01 (src/extra.js): ${asked[0].id} allows src/shared.js, not src/extra.js`)), r.lines.join('\n'));
});

test('v0.11.10: the grant is the option\'s place on the card: an option whose label the card cuts still grants', async (t) => {
  const long = `Yes, update the shared inventory test outside this slice so that it lists the new file as well${' and nothing else'.repeat(3)}`;
  const r = await scopeFixRig(t, { ask: SCOPE_ASK.replace('1. Yes — update it (recommended) (grants)', `1. ${long} (recommended) (grants)`) });
  const asked = [];
  every(t, () => {
    const q = openCard(r.root);
    if (!q || asked.some((a) => a.id === q.id)) return false;
    asked.push(q);
    answer(r.root, q.id, isAsk(q) ? 1 : 3);
    return false;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.equal(asked.length, 1, 'no scope card');
  assert.notEqual(asked[0].options[0].label, long, 'the card cut the label');
  assert.deepEqual(r.ctx.state.red, null);
  assert.equal(read(r, 'src/shared.js'), 'module.exports = 1;\n');
});

test('v0.11.10: a pause while the fixer\'s question waits keeps its grant: the answer after the resume keeps the change, no second card', async (t) => {
  const r = await scopeFixRig(t);
  let card = null;
  every(t, () => {
    const q = openCard(r.root);
    if (!q || !isAsk(q)) return false;
    card = q.id;
    writeAttend(r.root, '5');
    return true;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'paused');
  assert.ok(card);
  clearAttend(r.root, '5');
  answer(r.root, card, 1);
  const later = [];
  every(t, () => {
    const q = openCard(r.root);
    if (!q || later.includes(q.id)) return false;
    later.push(q.id);
    answer(r.root, q.id, 3);
    return true;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual(later, [], 'no scope card');
  assert.equal(read(r, 'src/shared.js'), 'module.exports = 1;\n');
  assert.ok(r.lines.some((l) => l.endsWith(`the fixer changed files outside slice 05-01 (src/shared.js), as allowed in ${card} (by the owner): kept`)), r.lines.join('\n'));
});

test('v0.11.10: an answer in the owner\'s own words grants nothing; the scope card says why and recommends Go on, which keeps the fix', async (t) => {
  const r = await scopeFixRig(t);
  const asked = [];
  let refused = null;
  every(t, () => {
    const q = openCard(r.root);
    if (!q || asked.some((a) => a.id === q.id)) return false;
    asked.push(q);
    if (isAsk(q)) {
      // the assistant's own words are refused at once: the permission is the option
      try {
        answerQuestion({ root: r.root, phase: '5', id: q.id, text: 'yes, if the test keeps its name', by: 'agent', laneRunning: true });
      } catch (err) {
        refused = err.message;
      }
      answerQuestion({ root: r.root, phase: '5', id: q.id, text: 'yes, if the test keeps its name', by: 'pane', laneRunning: true });
    }
    else answerQuestion({ root: r.root, phase: '5', id: q.id, option: 1, by: 'pane', laneRunning: true }); // its first option: the recommended one
    return false;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  // (review of 0.11.10, F7: the option by its number, and the condition with it reaches the fixer)
  assert.match(refused ?? '', /only option 1 \(«Yes»\) gives that permission to the build: answer with --option 1, and give a condition with it as --text '<condition>' \(the fixer gets both\); words alone allow nothing; or ask the owner$/);
  assert.equal(asked.length, 2);
  const card = asked[1];
  assert.deepEqual(card.options.map((o) => [o.label, o.recommended]), [['Go on', true], ['Try again', false], ['Stop here', false]]);
  assert.match(card.context, /the answer was given in words of its own, which the build cannot take as a permission \(the details quote them\); another try would need the same files\./);
  // (review of 0.11.10, F6: the words themselves, which Go on is recommended with)
  assert.ok(card.details.includes(`asked before: ${asked[0].id}, answered in own words: «yes, if the test keeps its name»`), card.details.join('\n'));
  assert.ok(r.lines.some((l) => l.endsWith(`the fixer changed files outside slice 05-01 (src/shared.js): ${asked[0].id} was answered by the owner in words of their own, which the build cannot read as a permission (only the option the fixer marked as allowing grants)`)), r.lines.join('\n'));
  assert.equal(read(r, 'src/shared.js'), 'module.exports = 1;\n', 'Go on kept the fix');
  assert.equal(r.ctx.state.red, null);
});

// review of 0.11.10 (F7): the assistant answers with the option and gives its condition with it: the grant holds, and the
// fixer that takes the answer gets the condition with it (words alone still grant nothing)
test('review of 0.11.10: an option with a condition grants, and the fixer that takes the answer gets the condition', async (t) => {
  const r = await scopeFixRig(t);
  const asked = [];
  every(t, () => {
    const q = openCard(r.root);
    if (!q || asked.some((a) => a.id === q.id)) return false;
    asked.push(q);
    answerQuestion({ root: r.root, phase: '5', id: q.id, option: isAsk(q) ? 1 : 3, by: 'agent', laneRunning: true, ...(isAsk(q) ? { condition: 'keep the test name as it is' } : {}) });
    return false;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.equal(asked.length, 1, 'no scope card');
  assert.equal(read(r, 'src/shared.js'), 'module.exports = 1;\n');
  const resumed = r.f.calls().find((c) => c.stdin.startsWith(`The answer to the question you asked (${asked[0].id})`));
  assert.ok(resumed, 'the fixer was resumed with the answer');
  assert.match(resumed.stdin, /: option 1, Yes — update it\. With it, the assistant's condition: keep the test name as it is\. This was answered by the owner's assistant/);
});

// #49: the answerer chose the grant option and listed one more path in the condition; the fixer got the condition and
// changed both files; the guard, which read only the card's own Files line, set the fix aside and asked a second card
const BOTH = { 'src/a.js': 'module.exports = () => 2;\n', 'src/shared.js': 'module.exports = 1;\n', 'src/extra.js': 'module.exports = 3;\n' };
test('#49: a list of files in the condition given with the grant option allows those exact files too: one decision, one card', async (t) => {
  for (const label of ['Allowed paths: src/shared.js and src/extra.js', 'It needs the registry too.\nFiles: src/extra.js, src/nothing-here.js']) {
    const r = await scopeFixRig(t, { files: BOTH });
    const asked = [];
    every(t, () => {
      const q = openCard(r.root);
      if (!q || asked.some((a) => a.id === q.id)) return false;
      asked.push(q);
      answerQuestion({ root: r.root, phase: '5', id: q.id, option: isAsk(q) ? 1 : 3, by: 'agent', laneRunning: true, ...(isAsk(q) ? { condition: label } : {}) });
      return false;
    });
    assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
    assert.equal(asked.length, 1, 'no scope card');
    assert.equal(read(r, 'src/extra.js'), 'module.exports = 3;\n');
    assert.equal(read(r, 'src/shared.js'), 'module.exports = 1;\n');
    assert.ok(r.lines.some((l) => /the fixer changed files outside slice 05-01 \(src\/extra\.js, src\/shared\.js\), as allowed in ask-\d+ \(by the owner's assistant, not by the owner\): kept$/.test(l)), r.lines.join('\n'));
  }
});

// Seen live on 0.11.23: the fixer's question answered with the grant option, and the condition's Files list granted one
// more file; the log said the grant allows it, yet the same fixer, woken with that answer, asked for that very file two
// minutes later. The answer that wakes the fixer names every file the grant covers; an answer that grants nothing, none.
test('the answer that wakes the fixer names every file its grant covers: the card\'s Files line and the list in the condition', async (t) => {
  for (const [option, words] of [[1, 'Allowed paths: src/extra.js'], [2, 'Allowed paths: src/extra.js']]) {
    const r = await scopeFixRig(t, { files: BOTH });
    const asked = [];
    every(t, () => {
      const q = openCard(r.root);
      if (!q || asked.some((a) => a.id === q.id)) return false;
      asked.push(q);
      answerQuestion({ root: r.root, phase: '5', id: q.id, option: isAsk(q) ? option : 3, by: 'agent', laneRunning: true, ...(isAsk(q) ? { condition: words } : {}) });
      return false;
    });
    assert.equal(await runStep(r.ctx, 'build'), option === 1 ? 'done' : 'stopped', r.lines.join('\n'));
    const resumed = r.f.calls().find((c) => c.stdin.startsWith(`The answer to the question you asked (${asked[0].id})`));
    assert.ok(resumed, 'the fixer was resumed with the answer');
    const named = 'The option chosen allows these files outside slice 05-01 for this fix: src/shared.js, src/extra.js.';
    if (option === 1) assert.ok(resumed.stdin.includes(named), resumed.stdin);
    else assert.ok(!resumed.stdin.includes('The option chosen allows'), resumed.stdin);
  }
});

test('#49: a path the condition only mentions, a directory or a pattern in its list allow nothing more: the guard keeps the file for the scope card', async (t) => {
  // the list is the run of paths right after its label: a sentence or an aside after it is no part of it
  for (const words of ['but do not touch src/extra.js', 'Files: src/, src/*.js, ../src/extra.js', 'Allowed paths: src/shared.js. Do not touch src/extra.js', 'Files: src/shared.js (src/extra.js stays as it is)', 'Files: src/shared.js but never src/extra.js']) {
    const r = await scopeFixRig(t, { files: BOTH });
    const asked = [];
    every(t, () => {
      const q = openCard(r.root);
      if (!q || asked.some((a) => a.id === q.id)) return false;
      asked.push(q);
      answerQuestion({ root: r.root, phase: '5', id: q.id, option: isAsk(q) ? 1 : 3, by: 'agent', laneRunning: true, ...(isAsk(q) ? { condition: words } : {}) });
      return asked.length >= 2;
    });
    assert.equal(await runStep(r.ctx, 'build'), 'stopped', words);
    assert.deepEqual(asked.map((q) => (isAsk(q) ? 'grant' : 'scope')), ['grant', 'scope'], words);
    assert.deepEqual(r.ctx.state.red.scope, ['src/extra.js'], words);
  }
});

// 0.11.18 (review of 0.11.17): the label counted after any word, so «Forbidden files: x» allowed x for the phase
test('0.11.18: the list in a grant\'s condition counts only where its label opens the condition or a sentence; a word before the label makes no list', () => {
  const root = path.resolve('no-such-project');
  for (const words of ['Allowed paths: src/a.js and test/a.test.js', 'It needs the registry too. Files: src/a.js, test/a.test.js', 'Only these; allowed files: `src/a.js` `test/a.test.js`', 'Yes (files: src/a.js, test/a.test.js) and nothing else', 'Really? Files: src/a.js, test/a.test.js. Thanks', 'Files: `src/a.js`. Allowed paths: test/a.test.js; not src/b.js']) {
    assert.deepEqual(conditionFiles(root, words), ['src/a.js', 'test/a.test.js'], words);
  }
  for (const words of ['Forbidden files: src/a.js', 'Disallowed files: src/a.js', 'Not allowed paths: src/a.js', 'Do not touch these files: src/a.js', 'Leave the other files: src/a.js', 'No files: src/a.js', 'see package.json.files: src/a.js']) {
    assert.deepEqual(conditionFiles(root, words), [], words);
  }
});

// review of 0.11.10 (F4, the reader's carry): a grant meant for its own round covered the next round's fixer after the
// scope card's Try again (the step's record kept the answered card's id), and «Files: *» granted every file
const LIB_ASK = 'Need you.\n## OWNER QUESTION\nQuestion: May I update the helpers in lib outside this slice?\nContext: The fix needs a helper there.\nFiles: lib/\nOptions:\n1. Yes — update them (recommended) (grants)\n2. No — leave it red';
test('review of 0.11.10: a grant holds for its own round only, after the scope card\'s Try again too; a bare pattern in Files grants nothing', async (t) => {
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a') },
    config: { build: { flake_rerun: false } },
    slices: { '05-01': { files: files('a', { value: 1, expect: 2 }) } },
    script: {
      fixes: [
        // round 1: asks for lib/, changes lib/x.js (granted) and other/z.js (not): the scope card
        { ask: LIB_ASK, files: { ...src('a', 2), 'lib/x.js': 'module.exports = 1;\n', 'other/z.js': 'module.exports = 1;\n' }, message: 'fix(05): round 1', result: 'fixed' },
        // round 2, after Try again: no question, changes lib/y.js besides its slice
        { files: { ...src('a', 2), 'lib/y.js': 'module.exports = 2;\n' }, message: 'fix(05): round 2', result: 'fixed' },
      ],
    },
  });
  const seen = [];
  every(t, () => {
    const q = openCard(r.root);
    if (!q || seen.some((s) => s.id === q.id)) return false;
    seen.push(q);
    const halts = seen.filter((s) => !/^May I update/.test(s.question)).length;
    answer(r.root, q.id, /^May I update/.test(q.question) ? 1 : halts === 1 ? 1 : 3); // the grant; Try again; then Stop here
    return false;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'stopped', r.lines.join('\n'));
  assert.deepEqual(seen.map((q) => (/^May I update/.test(q.question) ? 'grant' : 'scope')), ['grant', 'scope', 'scope']);
  assert.ok(seen[1].details.includes('files outside the slice: other/z.js'), seen[1].details.join('\n'));
  assert.ok(seen[2].details.includes('files outside the slice: lib/y.js'), seen[2].details.join('\n'));
  assert.deepEqual(r.ctx.state.red.scope, ['lib/y.js']);
  assert.equal(fs.existsSync(path.join(r.root, 'lib', 'y.js')), false, 'round 2\'s file is off the phase branch');

  // «Files: *»: the grant option chosen, and nothing granted
  const star = await scopeFixRig(t, { ask: SCOPE_ASK.replace('Files: src/shared.js', 'Files: *') });
  const cards = [];
  every(t, () => {
    const q = openCard(star.root);
    if (!q || cards.some((c) => c.id === q.id)) return false;
    cards.push(q);
    answer(star.root, q.id, isAsk(q) ? 1 : 3);
    return false;
  });
  assert.equal(await runStep(star.ctx, 'build'), 'stopped');
  assert.deepEqual(cards.map((q) => (isAsk(q) ? 'grant' : 'scope')), ['grant', 'scope']);
  assert.deepEqual(star.ctx.state.red.scope, ['src/shared.js']);
  assert.ok(star.lines.some((l) => l.endsWith(`${cards[0].id} names * in its Files line: a bare pattern grants nothing (a path or a directory does)`)), star.lines.join('\n'));
  assert.ok(star.lines.some((l) => l.endsWith(`${cards[0].id} allows no file (its Files line holds only bare patterns), not src/shared.js`)), star.lines.join('\n'));
});

// v0.8.1 (live run 2026-11-12, ask-4 of phase 36): the red after a fix was another red, of the machine
const flaky = (marker) => `const test = require('node:test');\nconst assert = require('node:assert');\nconst fs = require('node:fs');\ntest('other', () => { if (!fs.existsSync(${JSON.stringify(marker)})) { fs.writeFileSync(${JSON.stringify(marker)}, ''); assert.fail('first run'); } });\n`;

// v0.13.1 (live run 2026-12-23): two runs of one commit red in different tests, each of them green alone
test('two runs after the fix red in different tests: the last one runs alone before any card, and the build goes on', async (t) => {
  const mark = path.join(tmpDir('turbo-flaky-'), 'n').replace(/\\/g, '/');
  // run 1 after the fix: «one» red; run 2: «two» red; alone: green
  const turns = `const test = require('node:test');\nconst assert = require('node:assert');\nconst fs = require('node:fs');\nconst n = Number(fs.existsSync('${mark}') ? fs.readFileSync('${mark}', 'utf8') : 0) + 1;\nfs.writeFileSync('${mark}', String(n));\ntest('one', () => assert.notEqual(n, 1));\ntest('two', () => assert.notEqual(n, 2));\n`;
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a') },
    slices: { '05-01': { files: files('a', { value: 1, expect: 2 }) } },
    script: { fixes: [{ files: { 'src/a.js': 'module.exports = () => 2;\n', 'test/a.test.js': turns }, message: 'fix(05): the red test', result: 'fixed' }] },
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual(readQuestions(r.root, '5'), []);
  const log = read(r, '.planning/turbo/logs/supervisor.log');
  assert.match(log, /one run more before the owner is asked/);
  // (0.13.10: after a fixer that changed something, in the full run again as well)
  assert.match(log, /flake: 1 red test passes when run again alone, and the full run again is green \(.*two.*\)/);
  assert.equal(r.a.acts().filter((x) => x.role === 'fixer').length, 1);
});

// The same two runs, but «two» is red beside the other tests every time: the fixer took its port, say. Green alone, it was called a flake.
test('two runs after the fix red in different tests, the last one\'s red in every run but the one alone: no flake, the card (0.13.10)', async (t) => {
  const mark = path.join(tmpDir('turbo-flaky-'), 'n').replace(/\\/g, '/');
  // «one» is red in the first run after the fix, «two» in each one after it, but green alone (the third)
  const turns = `const test = require('node:test');\nconst assert = require('node:assert');\nconst fs = require('node:fs');\nconst n = Number(fs.existsSync('${mark}') ? fs.readFileSync('${mark}', 'utf8') : 0) + 1;\nfs.writeFileSync('${mark}', String(n));\ntest('one', () => assert.notEqual(n, 1));\ntest('two', () => assert.ok(n === 1 || n === 3, 'its port is taken'));\n`;
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a') },
    slices: { '05-01': { files: files('a', { value: 1, expect: 2 }) } },
    script: { fixes: [{ files: { 'src/a.js': 'module.exports = () => 2;\n', 'test/a.test.js': turns }, message: 'fix(05): the red test', result: 'fixed' }] },
  });
  const seen = [];
  every(t, () => {
    const q = openCard(r.root);
    if (!q) return false;
    seen.push(q);
    answer(r.root, q.id, 2);
    return true;
  });
  // (what the status says of it: alone, then the full run again)
  const runs = new Set();
  every(t, () => { if (r.ctx.state.red?.tries && r.ctx.state.red.runsAlone) runs.add(r.ctx.state.red.runsAlone); });
  assert.equal(await runStep(r.ctx, 'build'), 'stopped', r.lines.join('\n'));
  assert.deepEqual([[...runs], r.ctx.state.red.runsAlone], [[true, 'full'], undefined]);
  assert.deepEqual([seen.length, r.ctx.state.flakes, r.a.acts().filter((x) => x.role === 'fixer').length], [1, undefined, 1], r.lines.join('\n'));
  assert.match(seen[0].details[0], /^red now \(1\): test[\\/]a\.test\.js > two$/);
  assert.ok(r.lines.some((l) => l.endsWith(': the 1 red test after 05-01 passes when run again alone, but not in the full run again (red: test/a.test.js > two): after a fixer only a green full run clears such a test; the red stands')), r.lines.join('\n'));
});

// A test file whose tests read its run count, kept in f. reds: name -> the runs it is red in
const inRuns = (f, reds, when = 'true') => `const test = require('node:test');\nconst assert = require('node:assert');\nconst fs = require('node:fs');\nconst f = ${JSON.stringify(f)};\nconst on = ${when};\nconst n = on ? (fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0) + 1 : 0;\nif (on) fs.writeFileSync(f, String(n));\n${Object.entries(reds).map(([name, runs]) => `test('${name}', () => assert.ok(!${JSON.stringify(runs)}.includes(n), 'red in run ' + n));\n`).join('')}`;

test('a red merge\'s fixer that wrote planning files only is none that changed the code: a red after it is judged by its run alone (0.13.10)', async (t) => {
  const f = path.join(tmpDir('runs'), 'count');
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a') },
    // the merge and the run alone red in «a», the two runs after the fixer in «one» and in «two», the run alone green
    slices: { '05-01': { files: { ...src('a', 1), 'test/a.test.js': inRuns(f, { a: [1, 2], one: [3], two: [4] }) } } },
    script: { fixes: [{ files: { '.planning/notes.md': 'the cause\n' }, message: 'docs: the cause', result: 'not fixed' }] },
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual([fs.readFileSync(f, 'utf8'), r.ctx.state.flakes?.map((x) => [x.tests, x.full]), r.ctx.state.fullFixed], ['5', [[['test/a.test.js > two'], undefined]], undefined], r.lines.join('\n'));
});

// (0.13.10, the hostile read) That fixer mends one test and turns another one red beside the others; a slice ahead edits tests, so this red
// is put off, and the run of the phase as it stands called it a flake: with nothing ahead and no builder at work it is held to the full run.
test('a red put off after its fixer is held to a green full run when the phase is tested as it stands (0.13.10)', async (t) => {
  const f = path.join(tmpDir('runs'), 'count');
  const r = await loopRig(t, {
    plans: {
      '05-01': compactPlan({ id: '05-01', files: ['src/a.js', 'src/hog.js', 'test/real.test.js'] }),
      '05-02': compactPlan({ id: '05-02', files: ['src/b.js', 'test/old.test.js', 'test/port.test.js'], wave: 2, deps: ['05-01'], reqs: ['DEMO-02'] }),
    },
    config: { build: { max_builders: 1 } },
    slices: { '05-01': { files: { ...src('a', 1), 'test/real.test.js': "require('node:test')('real', () => { throw new Error('broken'); });\n" } }, '05-02': { files: { ...src('b', 1), 'test/old.test.js': "require('node:test')('old', () => { /* new */ });\n" } } },
    script: { fixes: [
      { files: { 'src/hog.js': 'module.exports = 1;\n', 'test/real.test.js': "require('node:test')('real', () => {});\n" }, message: 'fix(05): real', result: 'fixed' },
      { files: { 'test/port.test.js': "require('node:test')('port', () => {});\n" }, message: 'fix(05): its own port', result: 'fixed' },
    ] },
    before: (x) => {
      // red in each run once the hog is there, but for the fourth: the one alone
      x.write('test/port.test.js', inRuns(f, { port: [1, 2, 3, 5] }, "fs.existsSync('src/hog.js')"));
      x.write('test/old.test.js', "require('node:test')('old', () => {});\n");
      x.commit('test: port');
    },
  });
  const asked = stopOnCard(t, r);
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual([asked, fixerActs(r), r.ctx.state.flakes], [[], 2, undefined], r.lines.join('\n'));
  assert.match(logOf(r), /: the 1 red test of the phase passes when run again alone, but not in the full run again \(red: test\/port\.test\.js > port\): after a fixer only a green full run clears such a test; the fixer goes on$/m);
});

// (0.13.10, the hostile read) The build of an older turbo ended between the fixer of a red merge and its retest: the red says that it is
// fixed, and not that code was changed. One whose fixer changed nothing says that (idle).
// The second look: of two fixers the last one alone says so, and the change of the first is in the code.
test('a red merge an older turbo\'s fixer worked on is retested as one of this turbo\'s; one whose only fixer changed nothing is judged as before (0.13.10)', async (t) => {
  for (const [tries, last] of [[1, false], [2, true], [1, true]]) {
    const idle = last && tries === 1;
    const f = path.join(tmpDir('runs'), 'count');
    const r = await loopRig(t, { plans: { '05-01': plan('05-01', 'a') }, slices: { '05-01': { files: files('a') } } });
    assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
    // the retest is red in «one», the run after it in «two», which passes alone and is red in the full run again
    r.write('test/a.test.js', inRuns(f, { one: [1], two: [2, 4] }));
    r.commit('fix(05): what the fixer changed');
    const log = path.join(runDir(r.root), 'build-p5', 'tests-red.log');
    fs.writeFileSync(log, '');
    setStep(r.ctx.state, 'build', { state: 'running' });
    r.ctx.state.red = { after: '05-01', log, code: 1, fresh: ['test/a.test.js > a'], before: [], fixed: true, fixing: false, tries, question: null, ...(last ? { idle: true } : {}) };
    delete r.ctx.state.fixMarks;
    r.ctx.save();
    r.ctx.release();
    const ctx = await openBuild(r.root, '5', { resume: true, deps: r.ctx.deps });
    t.after(() => ctx.release());
    const asked = stopOnCard(t, { ...r, ctx });
    assert.equal(await runStep(ctx, 'build'), idle ? 'done' : 'stopped', r.lines.join('\n'));
    assert.deepEqual([asked.length, ctx.state.flakes?.length], idle ? [0, 1] : [1, undefined], r.lines.join('\n'));
  }
});

// The retest after a fixer was ended by its time limit; the owner's Try again runs the tests, which finish red: a new red, on the code that
// fixer changed all the same.
test('the red of the tests that ran again after a fixer\'s retest was ended by the time limit is held to a green full run too (0.13.10)', async (t) => {
  const count = path.join(tmpDir('port'), 'runs').replace(/\\/g, '/');
  // beside the other tests red, then alone green, in turns
  const beside = `const test = require('node:test');\nconst assert = require('node:assert');\nconst fs = require('node:fs');\nconst n = Number(fs.existsSync('${count}') ? fs.readFileSync('${count}', 'utf8') : 0) + 1;\nfs.writeFileSync('${count}', String(n));\ntest('a', () => assert.equal(n % 2, 0, 'its port is taken'));\n`;
  const r = await loopRig(t, { plans: { '05-01': plan('05-01', 'a') }, slices: { '05-01': { files: files('a') } }, script: { fixes: [{ files: files('a'), message: 'fix(05): its own port', result: 'fixed' }] } });
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  r.write('test/a.test.js', beside);
  r.commit('fix(05): what the first fixer changed');
  const log = path.join(runDir(r.root), 'build-p5', 'tests-retest-1.log');
  fs.writeFileSync(log, `${TREE_MARK}\n`);
  setStep(r.ctx.state, 'build', { state: 'running' });
  r.ctx.state.red = { after: '05-01', log, code: 124, whole: true, fresh: [], before: [], fixed: false, afterFix: true, tries: 1, question: null };
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual([r.ctx.state.flakes, r.a.acts().filter((x) => x.role === 'fixer').length, readQuestions(r.root, '5').length], [undefined, 1, 0], r.lines.join('\n'));
  assert.match(r.lines.join('\n'), /: the tests ran again after the run that ran out of time and are red: test\/a\.test\.js > a$/m);
  assert.match(r.lines.join('\n'), /but not in the full run again \(red: test\/a\.test\.js > a\): after a fixer only a green full run clears such a test; the fixer goes on$/m);
});

test('another red after the fix gets one run more before any card: green then, the build goes on with no card', async (t) => {
  const marker = path.join(tmpDir('turbo-flaky-'), 'ran').replace(/\\/g, '/');
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a') },
    slices: { '05-01': { files: files('a', { value: 1, expect: 2 }) } },
    script: { fixes: [{ files: { 'src/a.js': 'module.exports = () => 2;\n', 'test/a.test.js': flaky(marker) }, message: 'fix(05): the red test', result: 'fixed' }] },
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.deepEqual(readQuestions(r.root, '5'), []);
  const log = read(r, '.planning/turbo/logs/supervisor.log');
  assert.match(log, /the red after the fix is another one \(.*other.*\); the 1 from before are green: one run more before the owner is asked/);
  assert.match(log, /the run after it is green: that red was not the code's/);
  assert.equal(r.a.acts().filter((x) => x.role === 'fixer').length, 1);
});

test('another red after the fix that stays red: one run more, then a card that says it is another red; the next fixer gets the red of now', async (t) => {
  const other = "const test = require('node:test');\nconst assert = require('node:assert');\ntest('other', () => assert.fail('still red'));\n";
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a') },
    slices: { '05-01': { files: files('a', { value: 1, expect: 2 }) } },
    script: { fixes: [{ files: { 'src/a.js': 'module.exports = () => 2;\n', 'test/a.test.js': other }, message: 'fix(05): the red test', result: 'fixed' }, { files: {}, result: 'nothing to change' }] },
  });
  let cards = 0;
  every(t, () => {
    const q = openCard(r.root);
    if (!q) return false;
    cards += 1;
    if (cards === 1) {
      assert.equal(q.context, 'Red tests now: 1. They are other tests: the ones that failed before the fix (1) are green now. One more run gave the same result.');
      assert.match(q.details[0], /^red now \(1\): test[\\/]a\.test\.js > other$/);
      assert.match(q.details[1], /^red before the fix \(1\): test[\\/]a\.test\.js > a$/);
      answer(r.root, q.id, 1);
      return false;
    }
    // the second card: the same red now (no run more: once per red)
    assert.equal(q.context, 'Red tests now: 1. They are the same tests as before the fix: it did not help.');
    answer(r.root, q.id, 2);
    return true;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'stopped');
  const fixers = r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer'));
  assert.equal(fixers.length, 2);
  assert.match(fixers[1].stdin, /other/, 'the second fixer is told the red of now');
  assert.equal((read(r, '.planning/turbo/logs/supervisor.log').match(/one run more before the owner is asked/g) ?? []).length, 1);
});

// v0.8.1: the older open marks that still stood (journal 2026-11-15, point 13)
test('neededPaths: every path of a Blocked line, not only the first', () => {
  assert.deepEqual(neededPaths('Blocked: needs `backend/test/agent-hub-contract.test.js` and `backend/test/fixtures/agent-hub-contract.json` because both list the deleted file'), ['backend/test/agent-hub-contract.test.js', 'backend/test/fixtures/agent-hub-contract.json']);
  assert.deepEqual(neededPaths('x\nBlocked: needs src/b.js: the slice cannot pass without it\nBlocked: needs a\\b.js, c/d.js; e.json and the fixture because …\n'), ['src/b.js', 'a/b.js', 'c/d.js', 'e.json']);
  assert.deepEqual(neededPaths('Blocked: needs `src/b.js` because the slice cannot pass without it'), ['src/b.js']);
  assert.deepEqual(neededPaths('status: blocked\nnothing named'), []);
  // «and» inside a file name is no separator
  assert.deepEqual(neededPaths('Blocked: needs src/drag-and-drop.js and test/drag-and-drop.test.js because the handler moved'), ['src/drag-and-drop.js', 'test/drag-and-drop.test.js']);
});

test('a builder blocked a second time for another file: the slice takes that one too (twice per slice), then it is built', async (t) => {
  const plans = { '05-01': plan('05-01', 'a') };
  const r = await loopRig(t, { plans, slices: { '05-01': { files: files('a'), blocked: ['src/x.js', 'src/y.js'], blockedTimes: 2 } } });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  const s = r.ctx.state.slices['05-01'];
  assert.deepEqual([s.state, s.widened, s.widenings], ['merged', ['src/x.js', 'src/y.js'], 2]);
  assert.match(read(r, `${REL}/05-01-PLAN.md`), /^files_modified: \[src\/a\.js, test\/a\.test\.js, src\/x\.js, src\/y\.js\]$/m);
  assert.deepEqual(readQuestions(r.root, '5'), []);
  // the builder that starts the slice again is told where its earlier try is kept
  const builders = r.f.calls().filter((c) => c.stdin.startsWith('You are a builder'));
  assert.equal(builders.length, 3);
  assert.doesNotMatch(builders[0].stdin, /## Facts from the build/);
  assert.match(builders[1].stdin, /## Facts from the build\n- An earlier try of this slice is kept on the branch turbo-salvage\/05-01-\d{8}T\d{6}Z: read what it did/);
});

// v0.13.4: the plan with its new file could not be committed: the whole build failed, with the other builders at work
test('a slice\'s new file whose commit git holds up: its plan stays as it was, its card says so, and Try again takes the file', async (t) => {
  const r = await loopRig(t, { plans: { '05-01': plan('05-01', 'a') }, slices: { '05-01': { files: files('a'), blocked: ['src/x.js'], blockedTimes: 2 } } });
  const real = r.ctx.deps.gsd;
  let refused = 0;
  r.ctx.deps.gsd = (args, o) => (args[0] === 'commit' && / takes /.test(args[1]) && refused++ < 2 ? JSON.stringify({ committed: false, reason: 'commit_timeout', error: 'git commit timed out after 30s' }) : real(args, o));
  const seen = [];
  const timer = setInterval(() => {
    const q = readQuestions(r.root, '5').find((x) => x.state === 'open');
    if (!q) return;
    seen.push([q.context, read(r, `${REL}/05-01-PLAN.md`), r.git('status', '--porcelain', '--untracked-files=no')]);
    answerQuestion({ root: r.root, phase: '5', id: q.id, option: q.options.findIndex((o) => o.label === 'Try again') + 1, by: 'pane', laneRunning: true });
  }, 15);
  t.after(() => clearInterval(timer));
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.equal(seen.length, 1);
  assert.match(seen[0][0], /`src\/x\.js` was not added: git could not save the plan then; Try again asks for it once more\./);
  assert.match(seen[0][1], /^files_modified: \[src\/a\.js, test\/a\.test\.js\]$/m);
  assert.equal(seen[0][2], '');
  assert.deepEqual([r.ctx.state.slices['05-01'].state, r.ctx.state.slices['05-01'].widened], ['merged', ['src/x.js']]);
});

// v0.13.2 (seen live: seven of eleven tests put off had nobody to mend them, and every builder was told they were planned)
test('a red put off that no slice ahead is known to change is said so: the log names it, no builder is told that it is red on purpose', async (t) => {
  // 05-01 breaks t1, which nobody planned; 05-02 is built on it and renews t2 alone
  const old = (name) => `const test = require('node:test');\nconst assert = require('node:assert');\ntest('${name}', () => assert.equal(require('../src/${name}.js')(), 1));\n`;
  const r = await loopRig(t, {
    plans: {
      '05-01': compactPlan({ id: '05-01', files: ['src/t1.js', 'src/t2.js'], decisions: ['D-01'] }),
      '05-02': compactPlan({ id: '05-02', files: ['test/t2.test.js'], reqs: ['DEMO-02'], decisions: ['D-02'], wave: 2, deps: ['05-01'] }),
    },
    config: { build: { flake_rerun: false } },
    slices: {
      '05-01': { files: { 'src/t1.js': 'module.exports = () => 2;\n', 'src/t2.js': 'module.exports = () => 2;\n' } },
      '05-02': { files: { 'test/t2.test.js': spec('t2', 2) } },
    },
    script: { fixes: [{ files: {}, result: 'nothing to change' }, { files: { 'src/t1.js': 'module.exports = () => 1;\n' }, message: 'fix(05): t1', result: 'fixed' }] },
    before: (x) => {
      for (const n of ['t1', 't2']) {
        x.write(`src/${n}.js`, 'module.exports = () => 1;\n');
        x.write(`test/${n}.test.js`, old(n));
      }
      x.commit('test: two old tests');
    },
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.match(logOf(r), /of the tests put off, no slice ahead is known to change test\/t1\.test\.js > t1: nobody planned that red/);
  // (the fixer of that first red, whose plan said nothing of it: which test it may not ask for)
  const asked = r.f.calls().find((c) => c.stdin.startsWith('You are the fixer')).stdin;
  assert.match(asked, /one file belongs to a later slice of this phase, which is not built yet and works on this one's result: test\/t2\.test\.js \(slice 05-02\)\. Never change it and never ask to/);
  const { stdin } = r.f.calls().find((c) => /^You are a builder[\s\S]*plan 05-02,/.test(c.stdin));
  assert.match(stdin, /Tests red on this branch on purpose \(a later part of the work updates them\): test\/t2\.test\.js > t2\. /);
  assert.match(stdin, /Tests red on this branch already, which no later part is known to update: test\/t1\.test\.js > t1\. /);
});

test('a builder is told which tests are red on the branch on purpose while a red is put off', async (t) => {
  // 05-01 breaks test b on purpose; 05-03, built on it, edits test b; 05-02 is built in between and must know
  const plans = {
    '05-01': compactPlan({ id: '05-01', files: ['src/b.js'] }),
    '05-02': compactPlan({ id: '05-02', files: ['src/c.js', 'test/c.test.js'], wave: 2, deps: ['05-01'] }),
    '05-03': compactPlan({ id: '05-03', files: ['test/b.test.js'], wave: 3, deps: ['05-02'] }),
  };
  const r = await loopRig(t, {
    plans,
    config: { build: { max_builders: 1 } },
    before: (x) => {
      for (const [f, text] of Object.entries(files('b'))) x.write(f, text);
      x.commit('feat: b and its test');
    },
    slices: {
      '05-01': { files: { 'src/b.js': 'module.exports = () => 2;\n' } },
      '05-02': { files: files('c') },
      '05-03': { files: { 'test/b.test.js': spec('b', 2) } },
    },
    script: { fixes: [{ files: {}, result: 'nothing to change' }] },
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  const builders = r.f.calls().filter((c) => c.stdin.startsWith('You are a builder'));
  assert.equal(builders.length, 3);
  assert.doesNotMatch(builders[0].stdin, /Tests red on this branch on purpose/);
  assert.match(builders[1].stdin, /## Facts from the build\n- Tests red on this branch on purpose \(a later part of the work updates them\): test[\\/]b\.test\.js > b\. They are not yours to fix/);
  assert.deepEqual(readQuestions(r.root, '5'), []);
});

// v0.13.1 (live run 2026-12-23): the put-off test fails for a new cause, under its old name
test('a put-off red that fails another way after a later merge is a new red: one fixer, no card, and the old one stays put off', async (t) => {
  // 05-01 breaks test b on purpose, 05-03 edits it; 05-02, between them, breaks the module itself
  const plans = {
    '05-01': compactPlan({ id: '05-01', files: ['src/b.js'] }),
    '05-02': compactPlan({ id: '05-02', files: ['src/b.js'], wave: 2, deps: ['05-01'] }),
    '05-03': compactPlan({ id: '05-03', files: ['test/b.test.js'], wave: 3, deps: ['05-02'] }),
  };
  const r = await loopRig(t, {
    plans,
    config: { build: { max_builders: 1 } },
    before: (x) => {
      for (const [f, text] of Object.entries(files('b'))) x.write(f, text);
      x.commit('feat: b and its test');
    },
    slices: {
      '05-01': { files: src('b', 2) },
      '05-02': { files: { 'src/b.js': 'module.exports = () => nowhere;\n' } },
      '05-03': { files: { 'test/b.test.js': spec('b', 2) } },
    },
    script: { fixes: [{ files: {}, result: 'nothing to change' }, { files: src('b', 2), message: 'fix(05): the name', result: 'fixed' }] },
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual(readQuestions(r.root, '5'), []);
  const fixers = r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer'));
  assert.equal(fixers.length, 2, r.lines.join('\n'));
  assert.match(fixers[1].stdin, /red on this branch on purpose, a later part of the work turns it green, but it fails another way now, and that new cause is yours: "[^"]*b" \(on purpose: [^)]+; now: ReferenceError/);
  const log = logOf(r);
  assert.match(log, /a test put off fails another way after 05-02: .*nowhere is not defined.*: a new red/);
  assert.match(log, /tests red after 05-02 \(.*b.*\): nothing new is red; put off/);
  assert.equal(r.ctx.state.pendingRed, null);
});

test('the owner keeps a fix that went outside the slice after the branch moved: its commits are picked onto the branch', async (t) => {
  const plans = { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b', { reqs: ['DEMO-02'] }) };
  const r = await loopRig(t, {
    plans,
    config: { build: { max_builders: 1 } },
    slices: { '05-01': { files: files('a', { value: 1, expect: 2 }) }, '05-02': { files: files('b') } },
    script: { fixes: [{ files: { 'src/a.js': 'module.exports = () => 2;\n', 'src/shared.js': 'module.exports = 1;\n' }, message: 'fix(05): the red test', result: 'fixed' }] },
  });
  every(t, () => {
    const q = openCard(r.root);
    if (!q) return false;
    // the branch moves while the card waits (a restart's reconcile merged a slice, a docs commit)
    r.write('.planning/moved.md', 'moved\n');
    r.commit('docs: the branch moved');
    answer(r.root, q.id, 2); // Go on: keep that fix
    return true;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  const subjects = r.git('log', '--format=%s').split('\n');
  assert.ok(subjects.includes('fix(05): the red test'), 'the kept fix is on the phase branch');
  assert.ok(subjects.includes('docs: the branch moved'));
  assert.equal(read(r, 'src/shared.js'), 'module.exports = 1;\n');
  assert.match(read(r, '.planning/turbo/logs/supervisor.log'), /the fix of the tests after 05-01 is kept \(ask-\d+ answered by the owner\): its commits are back from turbo-salvage\/fix-05-01-/);
  assert.equal(r.a.acts().filter((x) => x.role === 'fixer').length, 1, 'no second fixer');
});

// v0.11.7 (live runs 2026-12-01 and 2026-12-03: a red after a merge under load took a fixer round that changed nothing;
// the test passed alone): before the first fixer the red tests' files run once more, alone. A test that fails on its
// first run only.
const flakySpec = (flag) => `const test = require('node:test');\nconst assert = require('node:assert');\nconst fs = require('node:fs');\ntest('a', () => {\n  if (!fs.existsSync(${JSON.stringify(flag)})) {\n    fs.writeFileSync(${JSON.stringify(flag)}, '');\n    assert.fail('a port was taken');\n  }\n  assert.equal(require('../src/a.js')(), 1);\n});\n`;

test('v0.11.7: red tests that pass when run again alone before the first fixer: no fixer, no card, the merge green and recorded', async (t) => {
  const flag = path.join(tmpDir('flake'), 'ran-once');
  const r = await loopRig(t, { plans: { '05-01': plan('05-01', 'a') }, slices: { '05-01': { files: { ...src('a', 1), 'test/a.test.js': flakySpec(flag) } } } });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.equal(fixerActs(r), 0);
  assert.deepEqual(readQuestions(r.root, '5'), []);
  assert.deepEqual([r.ctx.state.slices['05-01'].state, r.ctx.state.slices['05-01'].tests, r.ctx.state.red], ['merged', 'green', null]);
  assert.equal(r.ctx.state.flakes.length, 1);
  const [f] = r.ctx.state.flakes;
  assert.deepEqual([f.after, f.run, f.tests], ['05-01', 'merge', ['test/a.test.js > a']]);
  assert.match(f.log, /tests-[0-9a-f]{7}\.log$/);
  assert.match(f.rerun, /tests-rerun-\d+\.log$/);
  assert.ok(r.lines.some((l) => l.endsWith("build: flake: 1 red test passes when run again alone (test/a.test.js > a): that red was not the code's, no fixer")), r.lines.join('\n'));
});

// v0.13.6 (a live run: a merge red in four tests under load; run alone they took 4 s and were green, but that run waited 9.5 minutes
// for three builders to end, and up to seven finished slices with it). failing: how many of its first runs fail
const loadedSpec = (count, failing) => `const test = require('node:test');\nconst assert = require('node:assert');\nconst fs = require('node:fs');\ntest('a', () => {\n  const n = fs.existsSync(${JSON.stringify(count)}) ? fs.readFileSync(${JSON.stringify(count)}, 'utf8').length : 0;\n  fs.writeFileSync(${JSON.stringify(count)}, 'x'.repeat(n + 1));\n  assert.ok(n >= ${failing}, 'a connection timed out');\n  assert.equal(require('../src/a.js')(), 1);\n});\n`;
const THREE = { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b', { reqs: ['DEMO-02'] }), '05-03': plan('05-03', 'c') };
test('v0.13.6: a red that passes when run again alone is cleared beside the builders at work: the merges go on, nobody waits for them to end', { timeout: 110000 }, async (t) => {
  const dir = tmpDir('beside');
  const go = path.join(dir, 'go');
  const r = await loopRig(t, { plans: THREE, slices: { '05-01': { files: { ...src('a', 1), 'test/a.test.js': loadedSpec(path.join(dir, 'runs'), 1) } }, '05-02': { files: files('b'), waitFor: go, waitCapMs: 60000 }, '05-03': { files: files('c') } } });
  // 05-02 is at work until the slices beside it are merged and green
  every(t, () => {
    const s = r.ctx.state.slices;
    if (s['05-01'].tests !== 'green' || s['05-03'].tests !== 'green') return false;
    fs.writeFileSync(go, '');
    return true;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.equal(fs.existsSync(`${go}.capped`), false, r.lines.join('\n'));
  assert.deepEqual([fixerActs(r), readQuestions(r.root, '5'), r.ctx.state.red], [0, [], null]);
  assert.deepEqual(r.ctx.state.flakes.map((f) => [f.after, f.tests, f.aloneRed]), [['05-01', ['test/a.test.js > a'], undefined]]);
  assert.equal(fs.readFileSync(path.join(dir, 'runs'), 'utf8').length >= 2, true);
});

test('v0.13.6: a red that stays red alone beside the builders has one run alone more when they have ended, before any fixer; what the status shows meanwhile', { timeout: 110000 }, async (t) => {
  const dir = tmpDir('beside');
  const [go, runs] = [path.join(dir, 'go'), path.join(dir, 'runs')];
  const r = await loopRig(t, { plans: { '05-01': THREE['05-01'], '05-02': THREE['05-02'] }, slices: { '05-01': { files: { ...src('a', 1), 'test/a.test.js': loadedSpec(runs, 2) } }, '05-02': { files: files('b'), waitFor: go, waitCapMs: 60000 } } });
  const seen = new Set();
  every(t, () => {
    const red = r.ctx.state.red;
    if (red) seen.add(red.runsAlone ? 'alone' : red.aloneBeside ? 'waits' : 'found');
    if (!fs.existsSync(go) && red?.aloneBeside && !red.runsAlone) {
      seen.add(`runs ${fs.readFileSync(runs, 'utf8').length}`);
      fs.writeFileSync(go, '');
    }
    return false;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.equal(fs.existsSync(`${go}.capped`), false);
  assert.ok(['alone', 'waits', 'runs 2'].every((x) => seen.has(x)), [...seen].join(' '));
  assert.deepEqual([fixerActs(r), readQuestions(r.root, '5')], [0, []], r.lines.join('\n'));
  const at = (re) => r.lines.findIndex((l) => re.test(l));
  const [first, waits, flake] = [at(/the 1 red test after 05-01 stays red when run again alone/), at(/the red after 05-01 was run alone beside 1 builder\(s\), whose load may be the cause: once they have ended it runs alone once more, before any fixer/), at(/flake: 1 red test passes when run again alone/)];
  assert.ok(first >= 0 && first < waits && waits < flake, r.lines.join('\n'));
  // (0.13.7: the record tells such a flake from one that was green alone at once)
  const [f] = r.ctx.state.flakes;
  assert.match(String(f.aloneRed), /tests-rerun-\d+\.log$/);
  assert.ok(f.aloneRed !== f.rerun && fs.readFileSync(f.aloneRed, 'utf8').includes('a connection timed out'), JSON.stringify(f));
  assert.deepEqual(Object.values(r.ctx.state.slices).map((s) => [s.state, s.tests]), [['merged', 'green'], ['merged', 'green']]);
});

test('v0.13.6: an error nothing expected while a red runs alone beside the builders ends the build once that run is over, never before it: the next run tests in the same checkout', { timeout: 110000 }, async (t) => {
  const dir = tmpDir('beside');
  const [go, runs, end] = ['go', 'runs', 'end'].map((x) => path.join(dir, x));
  // red under load, and green alone, where it takes three seconds
  const slow = `const test = require('node:test');\nconst assert = require('node:assert');\nconst fs = require('node:fs');\ntest('a', async () => {\n  const alone = fs.existsSync(${JSON.stringify(runs)});\n  fs.appendFileSync(${JSON.stringify(runs)}, 'x');\n  assert.ok(alone, 'a connection timed out');\n  await new Promise((ok) => setTimeout(ok, 3000));\n  fs.writeFileSync(${JSON.stringify(end)}, '');\n});\n`;
  const r = await loopRig(t, { plans: { '05-01': THREE['05-01'], '05-02': THREE['05-02'] }, slices: { '05-01': { files: { ...src('a', 1), 'test/a.test.js': slow } }, '05-02': { files: files('b'), waitFor: go, waitCapMs: 60000 } } });
  every(t, () => {
    if (!r.ctx.state.red?.runsAlone || fs.readFileSync(runs, 'utf8').length < 2) return false;
    fs.writeFileSync(go, '');
    return true;
  });
  const { save } = r.ctx;
  r.ctx.save = () => {
    if (r.ctx.state.slices['05-02'].built) throw new Error('EPERM: the state cannot be written');
    save();
  };
  await assert.rejects(runStep(r.ctx, 'build'), /EPERM: the state cannot be written/);
  assert.equal(fs.existsSync(`${go}.capped`), false);
  assert.equal(fs.existsSync(end), true, 'the tests at work were waited for');
  assert.ok(r.lines.some((l) => l.endsWith('build: warn: a builder that ended beside the run alone after 05-01 could not be taken (EPERM: the state cannot be written): the build ends with that error once the tests are over')), r.lines.join('\n'));
});

test('v0.11.7: the rerun alone off (build.flake_rerun: false), or a red that stays red alone: the fixer as before', async (t) => {
  const flag = path.join(tmpDir('flake'), 'ran-once');
  const off = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a') },
    config: { build: { flake_rerun: false } },
    slices: { '05-01': { files: { ...src('a', 1), 'test/a.test.js': flakySpec(flag) } } },
    script: { fixes: [{ files: {}, result: 'nothing to change' }] },
  });
  assert.equal(await runStep(off.ctx, 'build'), 'done');
  assert.equal(fixerActs(off), 1);
  assert.equal(off.ctx.state.flakes ?? null, null);
  assert.equal(fs.readdirSync(path.join(off.ctx.runDir, 'build-p5')).some((x) => x.startsWith('tests-rerun-')), false);
  const red = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a') },
    slices: { '05-01': { files: files('a', { value: 1, expect: 2 }) } },
    script: { fixes: [{ files: src('a', 2), message: 'fix(05): the red test', result: 'fixed' }] },
  });
  assert.equal(await runStep(red.ctx, 'build'), 'done');
  assert.equal(fixerActs(red), 1);
  assert.equal(red.ctx.state.flakes ?? null, null);
  assert.ok(red.lines.some((l) => l.endsWith('build: the 1 red test after 05-01 stays red when run again alone')), red.lines.join('\n'));
});

// GitHub #60 and #58 (v0.13.2): «could not run again alone (the run ended with exit code 2): the owner is asked», three times in
// one day, and 50 full runs in one phase: neither the build's log nor the card said why
test('a red that cannot run again alone, and tests that always run whole: the log and the card say why, once', async (t) => {
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b', { deps: ['05-01'], wave: 2 }) },
    config: { test: { full: 'node --test && node -e 0' } },
    slices: { '05-01': { files: files('a') }, '05-02': { files: files('b', { value: 1, expect: 2 }) } },
    script: { fixes: [{ files: {}, result: 'nothing to change' }] },
  });
  const cards = [];
  every(t, () => {
    const q = openCard(r.root);
    if (!q) return false;
    cards.push(q);
    answer(r.root, q.id, 2);
    return true;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'stopped');
  const why = 'cannot run the files alone: (root): test.full is not the package test script';
  assert.ok(r.lines.some((l) => l.endsWith(`build: the 1 red test after 05-02 could not run again alone (${why}): the fixer goes on`)), r.lines.join('\n'));
  assert.ok(cards[0].details.includes(`the red tests were not run again alone: turbo ${why}`), cards[0].details.join('\n'));
  const told = r.lines.filter((l) => /not only those the change reaches|targeted tests are off/.test(l));
  assert.equal(told.length, 1, told.join('\n'));
});

// Some of a merge's red tests pass when run again alone, others stay red (a time bound missed on a busy machine beside a
// real break): the log said all of them stay red, and the fixer got them all
test('a part of a merge\'s red tests passes when run again alone: the log names both, the fixer gets only the ones still red, the others are kept as flakes', async (t) => {
  const flag = path.join(tmpDir('flake'), 'ran-once');
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a', { files: ['src/a.js', 'test/a.test.js', 'src/b.js', 'test/b.test.js'] }) },
    slices: { '05-01': { files: { ...src('a', 1), 'test/a.test.js': flakySpec(flag), ...files('b', { value: 1, expect: 2 }) } } },
    script: { fixes: [{ files: src('b', 2), message: 'fix(05): the red test', result: 'fixed' }] },
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual([fixerActs(r), readQuestions(r.root, '5')], [1, []]);
  const [fixer] = r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer'));
  assert.ok(fixer.stdin.includes('test/b.test.js > b') && !fixer.stdin.includes('test/a.test.js > a'), fixer.stdin);
  assert.deepEqual(r.ctx.state.flakes.map((f) => [f.after, f.run, f.tests]), [['05-01', 'merge', ['test/a.test.js > a']]]);
  assert.match(r.ctx.state.flakes[0].rerun, /tests-rerun-\d+\.log$/);
  const log = r.lines.join('\n');
  assert.match(log, /build: of the 2 red tests after 05-01, 1 stays red when run again alone: test\/b\.test\.js > b; the fixer goes on$/m);
  assert.match(log, /build: flake: 1 of them passes there \(test\/a\.test\.js > a\): that red was not the code's, and neither the fixer nor a card gets it$/m);
  assert.ok(!/stay red when run again alone$/m.test(log), log);
});

// review of 0.11.7: the merge's red was judged while the phase base could not be told; the judge of the run alone took
// the base, and a test red again there, red at the base too, was logged and kept as a flake that passed alone
test('v0.11.7: a red test the phase base, taken only at the run alone, has red too: a base red confirmed alone, never a flake', async (t) => {
  const r = await loopRig(t, { plans: { '05-01': plan('05-01', 'a') }, slices: { '05-01': { files: files('a') } }, before: redBase });
  const baseTests = r.ctx.deps.baseTests;
  let runs = 0;
  r.ctx.deps.baseTests = async (...a) => {
    if (++runs === 1) throw new Error('the base worktree is held');
    return baseTests(...a);
  };
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.equal(runs, 2, 'the base: not at the merge, then at the run alone');
  assert.equal(fixerActs(r), 0);
  assert.deepEqual(readQuestions(r.root, '5'), []);
  assert.deepEqual([r.ctx.state.slices['05-01'].state, r.ctx.state.slices['05-01'].tests, r.ctx.state.red], ['merged', 'green', null]);
  assert.deepEqual(r.ctx.state.baseRed.tests, ['old is red', 'test/old.test.js > old is red']);
  const [f] = r.ctx.state.flakes;
  assert.deepEqual([f.after, f.run, f.tests, f.baseRed], ['05-01', 'merge', [], ['test/old.test.js > old is red']]);
  assert.ok(r.lines.some((l) => l.endsWith('build: base red: 1 red test stays red when run again alone, and the phase base, unknown when its run was judged, has it red too (test/old.test.js > old is red): a base red confirmed alone, not a flake; no fixer')), r.lines.join('\n'));
  assert.ok(!r.lines.some((l) => l.includes('flake:')), r.lines.join('\n'));
});

// v0.11.7 (live run 2026-12-03: the fixer changed nothing; the retest of the same tree was red in 179 tests where the
// run before had 8, 6 of them shared, and a card went out): a test file whose tests read its run count. a: red in the
// first three runs (the merge's, the run alone, the retest); other: red in the third only.
const countSpec = (counter) => `const test = require('node:test');\nconst assert = require('node:assert');\nconst fs = require('node:fs');\nconst f = ${JSON.stringify(counter)};\nconst n = (fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0) + 1;\nfs.writeFileSync(f, String(n));\ntest('a', () => assert.ok(n > 3, 'red in the first three runs'));\ntest('other', () => assert.ok(n !== 3, 'red in the third run only'));\n`;

test('v0.11.7: a fixer that changed nothing and a retest red in another set: one run more before any card', async (t) => {
  const counter = path.join(tmpDir('runs'), 'count');
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a') },
    slices: { '05-01': { files: { ...src('a', 1), 'test/a.test.js': countSpec(counter) } } },
    script: { fixes: [{ files: {}, result: 'nothing to change' }] },
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.deepEqual(readQuestions(r.root, '5'), []);
  assert.equal(fixerActs(r), 1);
  assert.equal(fs.readFileSync(counter, 'utf8'), '4');
  const log = read(r, '.planning/turbo/logs/supervisor.log');
  assert.match(log, /the fixer changed nothing, yet the red is not the one before \(1 red test\(s\) before, 2 now\): the same code gave two results, so one run more before the owner is asked/);
  assert.match(log, /the run after it is green: that red was not the code's/);
  assert.equal(r.ctx.state.red, null);
});

// v0.13.2: the install runs beside the build's own process since the release's lanes work (a build that lives keeps its
// beat), and two callers did not wait for it: the tests ran while npm ci had emptied node_modules.
test('the retest after a fixer and the test of the phase as it stands wait for the install of a changed lockfile', async (t) => {
  const r = await loopRig(t, {
    plans: {
      '05-01': compactPlan({ id: '05-01', files: ['src/a.js'] }),
      // built on the breaker and changes an existing test, but not the red one: the red is put off, then tested at the end
      '05-02': plan('05-02', 'c', { deps: ['05-01'], reqs: ['DEMO-02'] }),
    },
    config: { build: { max_builders: 1 } },
    slices: { '05-01': { files: src('a', 2) }, '05-02': { files: files('c', { value: 3, expect: 3 }) } },
    script: { fixes: [{ files: {}, result: 'nothing to change' }, { files: src('a', 1), message: 'fix(05): a as its test wants it', result: 'fixed' }] },
    before: greenBase('a', 'c'),
  });
  fs.writeFileSync(path.join(r.root, '.git', 'turbo-deps.json'), '{"v":1,"entries":{}}');
  const due = [() => fixerActs(r) === 1, () => r.lines.some((l) => /no slice left to clear the deferred red/.test(l))];
  let installs = 0;
  Object.assign(r.ctx.deps, {
    depsPlan: () => [{ dir: '', sha256: `s${installs}`, action: due[installs]?.() ? 'install' : 'unchanged' }],
    ensureDeps: async () => {
      installs += 1;
      await new Promise((done) => setTimeout(done, 3000));
      return [{ dir: '', action: 'installed' }];
    },
  });
  const asked = stopOnCard(t, r);
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.deepEqual([asked, installs], [[], 2]);
  const at = (re, from = 0) => r.lines.findIndex((l, i) => i >= from && re.test(l));
  const first = at(/^.*installed the project root after a lockfile change/);
  const putOff = at(/tests red after 05-01 .*put off/);
  const second = at(/installed the project root after a lockfile change/, first + 1);
  const still = at(/the tests are still red/);
  assert.ok(first >= 0 && first < putOff && putOff < second && second < still, r.lines.join('\n'));
});

// the third caller: packages that go while a merge's tests run (a builder's npm ci empties them through its link) make them
// red, and the red tests ran alone beside the install, on the same empty folder: a fixer for a red that was nobody's
test('the red tests run alone only once the packages that were gone are installed again', async (t) => {
  const pkg = path.join(tmpDir('pkg'), 'installed');
  fs.writeFileSync(pkg, '');
  const needs = `const test = require('node:test');\nconst fs = require('node:fs');\ntest('a', () => {\n  const there = fs.existsSync(${JSON.stringify(pkg)}) && !fs.existsSync(${JSON.stringify(`${pkg}-first`)});\n  if (!there) return;\n  fs.unlinkSync(${JSON.stringify(pkg)});\n  fs.writeFileSync(${JSON.stringify(`${pkg}-first`)}, '');\n});\ntest('b', () => fs.statSync(${JSON.stringify(pkg)}));\n`;
  const r = await loopRig(t, { plans: { '05-01': plan('05-01', 'a') }, slices: { '05-01': { files: { ...src('a', 1), 'test/a.test.js': needs } } } });
  fs.writeFileSync(path.join(r.root, '.git', 'turbo-deps.json'), '{"v":1,"entries":{}}');
  Object.assign(r.ctx.deps, {
    depsPlan: () => [{ dir: '', sha256: 'one', ...(fs.existsSync(pkg) ? { action: 'unchanged' } : { action: 'install', gone: true }) }],
    ensureDeps: async () => {
      await new Promise((done) => setTimeout(done, 5000));
      fs.writeFileSync(pkg, '');
      return [{ dir: '', action: 'installed' }];
    },
  });
  const asked = stopOnCard(t, r);
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual([asked, fixerActs(r)], [[], 0], r.lines.join('\n'));
  assert.ok(r.lines.some((l) => /flake: 1 red test passes when run again alone/.test(l)), r.lines.join('\n'));
});

// #53 again, by the repair that came after it: a phase that begins with no test at all, and whose first slices bring tests of
// their own before the one that makes package.json. From the second merge on `npm test` was run for the tests of the first,
// could not start, and that red held every merge, also of the slice that would cure it
test('the first slices of an empty project bring tests before the slice that makes package.json: no merge is red for it, and the log says so once', async (t) => {
  const r = await loopRig(t, {
    plans: { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b', { deps: ['05-01'], wave: 2 }), '05-03': compactPlan({ id: '05-03', files: ['package.json'], deps: ['05-02'], wave: 3 }) },
    config: { build: { max_builders: 1 }, test: { full: 'npm test' } },
    slices: { '05-01': { files: files('a') }, '05-02': { files: files('b') }, '05-03': { files: { 'package.json': JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }) } } },
    before: (x) => {
      // no package.json, in the history neither
      x.git('rm', '-q', 'package.json');
      x.git('reset', '-q', '--hard', x.git('commit-tree', x.git('write-tree'), '-m', 'docs: an empty project and its plans'));
      assert.deepEqual(x.git('ls-files').split('\n').filter((n) => /package\.json$|\.test\./.test(n)), []);
    },
  });
  const asked = stopOnCard(t, r);
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual([asked, fixerActs(r)], [[], 0], r.lines.join('\n'));
  assert.equal(r.lines.filter((l) => /warn: no test ran after the merge of /.test(l)).length, 1, r.lines.join('\n'));
  const last = fs.readFileSync(path.join(r.ctx.runDir, 'build-p5', `tests-${r.ctx.state.slices['05-03'].merge.slice(0, 7)}.log`), 'utf8');
  assert.match(last, /pass 2/, 'with the script there the tests of the slices before it run');
});
