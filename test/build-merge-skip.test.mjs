import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildRig, claudeHome } from './helpers/build-fake.mjs';
import { compactPlan } from './helpers/slices.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { adoptRound, openBuild, runBuild, runStep } from '../lib/build.mjs';
import { writeAttend } from '../lib/attend.mjs';
import { loadBuildState } from '../lib/build-queue.mjs';
import { readQuestions } from '../lib/questions.mjs';
import { answerQuestion } from '../lib/answers.mjs';

// GitHub #61 on the build path: what test.merge_skip leaves out of a merge's tests runs in the phase's full run, the build's
// log names it once, and a red that came from one of these tests is never called mended by a run without them.

const H = claudeHome();
after(() => H.restore());
const REL = '.planning/phases/05-demo';
// a test that notes each of its runs in a file outside the project
const spec = (from, name, note, expect = 'number') => `const test = require('node:test');\nconst assert = require('node:assert');\nrequire('fs').appendFileSync(${JSON.stringify(note)}, '${name}\\n');\ntest('${name}', () => assert.equal(typeof require('${from}').price, '${expect}'));\n`;
const plan = (id, files, o = {}) => compactPlan({ id, files, ...o });

async function rig(t, { config = { merge_skip: ['e2e/**'] }, plans, slices = () => ({}), script = {}, before = {}, flakes = false }) {
  const note = path.join(tmpDir('ran'), 'ran.txt');
  fs.writeFileSync(note, '');
  const r = await buildRig({ project: { config: { test: { full: 'node --test', ...config }, build: { flake_rerun: flakes } } }, script: { slices: slices(note), ...script } });
  r.write('src/shop.js', 'exports.price = 1;\n');
  r.write('test/shop.test.js', spec('../src/shop.js', 'shop', note));
  r.write('e2e/buy.test.js', spec('../src/shop.js', 'buy', note));
  r.write('e2e/tour.test.js', spec('../src/shop.js', 'tour', note));
  for (const [f, text] of Object.entries(before)) r.write(f, typeof text === 'function' ? text(note) : text);
  for (const [id, text] of Object.entries(plans)) r.write(`${REL}/${id}-PLAN.md`, text);
  r.commit('docs: plans');
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => ctx.release());
  ctx.state.base = r.git('rev-parse', 'HEAD');
  adoptRound(ctx, { round: 0 });
  const marker = path.resolve(r.root, r.git('rev-parse', '--git-path', 'turbo-last-green'));
  const ran = () => {
    const names = fs.readFileSync(note, 'utf8').split('\n').filter(Boolean).sort();
    fs.writeFileSync(note, '');
    return names;
  };
  return { ...r, ctx, ran, greenAt: (sha) => fs.writeFileSync(marker, JSON.stringify({ fullSha: sha, targetedSince: 0 })), marker, log: () => r.lines.join('\n') };
}
const shop = (n) => ({ 'src/shop.js': `exports.price = ${n};\n` });
const TWO = { '05-01': plan('05-01', ['src/shop.js']), '05-02': plan('05-02', ['src/shop.js', 'e2e/tour.test.js'], { reqs: ['DEMO-02'], deps: ['05-01'] }) };

test('two merges: the long tests wait, but for the one a merge changed; the log names each file once; the phase\'s full run holds them and says so', async (t) => {
  const r = await rig(t, { plans: TWO, slices: (note) => ({ '05-01': { files: shop(2) }, '05-02': { files: { ...shop(3), 'e2e/tour.test.js': `${spec('../src/shop.js', 'tour', note)}// more\n` } } }) });
  r.greenAt(r.ctx.state.base);
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.log());
  assert.deepEqual(Object.values(r.ctx.state.slices).map((s) => s.tests), ['green', 'green'], r.log());
  assert.deepEqual(r.ran(), ['shop', 'shop', 'tour'], r.log());
  const said = r.lines.filter((l) => /merge_skip/.test(l)).map((l) => l.replace(/^\S+ phase 5 build: /, ''));
  assert.deepEqual(said, ["left out of the tests after the merge of 05-01, as test.merge_skip says: e2e/buy.test.js; e2e/tour.test.js; the phase's full run holds them"], r.log());
  assert.deepEqual(r.ctx.state.leftOut, { files: ['e2e/buy.test.js', 'e2e/tour.test.js'], at: r.git('rev-parse', 'HEAD') });
  // the step every build ends with
  assert.equal(await runStep(r.ctx, 'tests'), 'done', r.log());
  assert.deepEqual(r.ran(), ['buy', 'shop', 'tour']);
  assert.match(r.log(), /the phase's full run held the 2 test files its merges had left out \(test\.merge_skip\)/);
  assert.equal(r.ctx.state.leftOut, undefined);
});

test('a project that sets nothing: every merge runs what it reaches, and no word of the setting', async (t) => {
  const r = await rig(t, { config: {}, plans: { '05-01': TWO['05-01'] }, slices: () => ({ '05-01': { files: shop(2) } }) });
  r.greenAt(r.ctx.state.base);
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.log());
  assert.deepEqual(r.ran(), ['buy', 'shop', 'tour']);
  assert.equal(await runStep(r.ctx, 'tests'), 'done', r.log());
  assert.doesNotMatch(r.log(), /merge_skip|left out/);
  assert.equal(r.ctx.state.leftOut, undefined);
});

test('a long test broken by a merge: the merge is green, the phase\'s full run is red, and its fixer gets it', async (t) => {
  const r = await rig(t, {
    plans: { '05-01': TWO['05-01'] }, slices: () => ({ '05-01': { files: { 'src/shop.js': 'exports.price = 2;\nexports.tax = "x";\n' } } }),
    before: { 'e2e/tax.test.js': (note) => spec('../src/shop.js', 'tax', note).replace(').price', ').tax').replace("'number'", "'undefined'") },
    script: { fixes: [{ files: shop(2), result: 'fixed' }] },
  });
  r.greenAt(r.ctx.state.base);
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.log());
  assert.deepEqual(r.ran(), ['shop']);
  assert.equal(await runStep(r.ctx, 'tests'), 'done', r.log());
  assert.match(r.log(), /the full test run is red/);
  assert.equal(r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer')).length, 1);
  assert.match(r.log(), /the phase's full run held the 3 test files/);
});

// the first merge of a checkout runs everything (no green run on record), as one does whose runner could not list its tests in
// time; the retest after its fixer may then be a targeted one
test('a merge that ran every test, red in a long one: the retest holds the long ones too, and does not call it mended', async (t) => {
  const broken = { 'src/shop.js': 'exports.price = "free";\n' };
  const r = await rig(t, {
    plans: { '05-01': TWO['05-01'] }, slices: () => ({ '05-01': { files: broken } }),
    before: { 'test/shop.test.js': (note) => spec('../src/shop.js', 'shop', note).replace(').price', ').missing').replace("'number'", "'undefined'") },
    script: { fixes: [{ files: { 'src/shop.js': 'exports.price = "still free";\n' }, result: 'fixed' }] },
  });
  // the record appears while the fixer works
  const start = r.ctx.deps.runSession;
  r.ctx.deps.runSession = (o) => {
    if (o.prompt.startsWith('You are the fixer')) r.greenAt(r.ctx.state.base);
    return start(o);
  };
  const stop = setInterval(() => {
    const q = readQuestions(r.root, '5').find((x) => x.state === 'open');
    if (q) answerQuestion({ root: r.root, phase: '5', id: q.id, option: q.options.findIndex((o) => String(o.label ?? o).startsWith('Stop here')) + 1, by: 'pane', laneRunning: true });
  }, 15);
  t.after(() => clearInterval(stop));
  assert.equal(await runStep(r.ctx, 'build'), 'stopped', r.log());
  const retest = fs.readdirSync(path.join(r.ctx.runDir, 'build-p5')).filter((f) => f.startsWith('tests-retest-')).map((f) => fs.readFileSync(path.join(r.ctx.runDir, 'build-p5', f), 'utf8'));
  assert.ok(retest.length, r.log());
  assert.match(retest[0], /^\[turbo-test\] targeted: 3 related test file\(s\)/m, 'the retest is a targeted one, and holds the long tests');
  assert.doesNotMatch(r.log(), /the retest is green|left out of the tests/);
});

// the red put off after that first merge is looked at by a targeted run that holds the long tests for it, and the red it finds has
// that run's log: the retest after its fixer answers a run that held them as well
test('a long test red since a merge that ran everything, put off and still red at the end: no retest without it calls it mended', async (t) => {
  const r = await rig(t, {
    plans: { '05-01': plan('05-01', ['src/shop.js']), '05-02': plan('05-02', ['src/shop.js', 'test/shop.test.js'], { reqs: ['DEMO-02'], deps: ['05-01'] }) },
    // the second slice brings the short test up to the change of the first; nobody planned the red of the long ones
    slices: (note) => ({ '05-01': { files: { 'src/shop.js': 'exports.price = "free";\n' } }, '05-02': { files: { 'src/shop.js': 'exports.price = "still free";\n', 'test/shop.test.js': spec('../src/shop.js', 'shop', note, 'string') } } }),
  });
  // what made the first run a full one is gone by the second merge
  r.ctx.deps.checkpoint = (n) => n === 'merged:05-02' && r.greenAt(r.ctx.state.base);
  const stop = setInterval(() => {
    const q = readQuestions(r.root, '5').find((x) => x.state === 'open');
    if (q) answerQuestion({ root: r.root, phase: '5', id: q.id, option: q.options.findIndex((o) => String(o.label ?? o).startsWith('Stop here')) + 1, by: 'pane', laneRunning: true });
  }, 15);
  t.after(() => clearInterval(stop));
  assert.equal(await runStep(r.ctx, 'build'), 'stopped', r.log());
  assert.match(r.log(), /the tests are still red \(e2e\/buy\.test\.js > buy; e2e\/tour\.test\.js > tour\)/);
  assert.doesNotMatch(r.log(), /the retest is green/);
  const dir = path.join(r.ctx.runDir, 'build-p5');
  const last = fs.readdirSync(dir).filter((f) => f.startsWith('tests-retest-')).sort().at(-1);
  assert.match(fs.readFileSync(path.join(dir, last), 'utf8'), /^\[turbo-test\] targeted: 3 related test file\(s\)/m, 'the retest after the last fixer');
});

// (0.13.11) the retest after the review fixes left the long tests out, and its red passed alone; the full run again was red in a long
// one. Its fixer is told of that one, so the retest after it answers that run
test('the red a fixer was told of from a full run made again lies in a long test: the retest after that fixer holds the long ones, and does not call it mended', { timeout: 60000 }, async (t) => {
  const flag = path.join(tmpDir('flake'), 'ran-once');
  const review = '---\nstatus: issues_found\n---\n\n# Code Review\n\n## Findings\n\n### CR-01: the price is wrong\n\n**File:** `src/shop.js:1`\n**Issue:** it breaks.\n';
  const r = await rig(t, {
    plans: { '05-01': TWO['05-01'] }, flakes: true,
    before: {
      'test/shop.test.js': `const test = require('node:test');\nconst fs = require('node:fs');\nrequire('../src/shop.js');\ntest('shop', () => {\n  if (fs.existsSync(${JSON.stringify(flag)})) return;\n  fs.writeFileSync(${JSON.stringify(flag)}, '');\n  throw new Error('timed out under load');\n});\n`,
      'e2e/buy.test.js': (note) => spec('../src/shop.js', 'buy', note, 'string'),
    },
    script: { reviews: [{ path: `${REL}/05-REVIEW.md`, text: review }], fixes: [{ files: shop(2), message: 'fix(05): CR-01', result: 'CR-01 — fixed abc1234' }, { files: shop(3), result: 'shop — fixed def5678' }] },
  });
  r.ctx.deps.baseTests = async () => ({ green: true, code: 0, log: null, tests: [], whole: null, leftover: null });
  r.greenAt(r.ctx.state.base);
  r.write('src/shop.js', 'exports.price = 9;\n');
  r.commit('feat: a price');
  const stop = setInterval(() => {
    const q = readQuestions(r.root, '5').find((x) => x.state === 'open');
    if (q) answerQuestion({ root: r.root, phase: '5', id: q.id, option: q.options.findIndex((o) => String(o.label ?? o).startsWith('Stop here')) + 1, by: 'pane', laneRunning: true });
  }, 15);
  t.after(() => clearInterval(stop));
  assert.equal(await runStep(r.ctx, 'review'), 'stopped', r.log());
  const dir = path.join(r.ctx.runDir, 'build-p5');
  const plans = fs.readdirSync(dir).filter((f) => f.startsWith('tests-retest-')).sort().map((f) => /^\[turbo-test\] (.*)$/m.exec(fs.readFileSync(path.join(dir, f), 'utf8'))[1]);
  assert.match(plans[0], /^targeted: 1 related test file\(s\)/, plans.join('\n'));
  assert.match(plans.at(-1), /^targeted: 3 related test file\(s\)/, plans.join('\n'));
  assert.match(r.log(), /tests red after the review fixes: e2e\/buy\.test\.js > buy/);
});

test('a build that stops with tests left out says that they have not run yet, and keeps the account', async (t) => {
  const r = await rig(t, { plans: { '05-01': TWO['05-01'] }, slices: () => ({ '05-01': { files: shop(2) } }) });
  r.greenAt(r.ctx.state.base);
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.log());
  r.ctx.state.step = 'review';
  r.ctx.save();
  r.ctx.release();
  // the owner's sitting pauses it before its next step
  writeAttend(r.root, '5');
  assert.equal((await runBuild({ root: r.root, phase: '5', resume: true, deps: r.deps })).outcome, 'paused', r.log());
  assert.deepEqual(loadBuildState(r.ctx.runDir, '5').leftOut.files, ['e2e/buy.test.js', 'e2e/tour.test.js']);
  assert.match(r.log(), /2 test files the merges left out \(test\.merge_skip\) have not run yet: the phase's full run holds them when the build goes on/);
});
