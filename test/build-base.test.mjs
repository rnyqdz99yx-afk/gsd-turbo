import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildRig, claudeHome, sliceFiles } from './helpers/build-fake.mjs';
import { compactPlan } from './helpers/slices.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { adoptRound, distinctTests, openBuild, runBuild, runStep } from '../lib/build.mjs';
import { failingTests, failureSigns, loadBuildState, runBaseTests, sliceWorktreePath } from '../lib/build-queue.mjs';
import { readQuestions } from '../lib/questions.mjs';
import { answerQuestion } from '../lib/answers.mjs';

// GitHub #74: one red test after a merge ran all of test.full at the phase base, for hours, though only that test's file
// can tell whether it was red before the phase. The base is asked for the files of the red tests alone, each answer is
// kept as it comes, and only what cannot be told so has the tests of its test.full entry run whole.

const H = claudeHome();
after(() => H.restore());
const REL = '.planning/phases/05-demo';
const LIMIT = { timeout: 5 * 60 * 1000 };

// A test file that writes its name into <note> when it runs at the phase base; red: how it fails.
const noted = (note, name, { red = null, needs = null } = {}) => [
  "const test = require('node:test');",
  "const assert = require('node:assert');",
  `if (__dirname.includes('base-p')) require('node:fs').appendFileSync(${JSON.stringify(note)}, '${name}\\n');`,
  `test('${name}', () => { ${red ? `assert.fail('${red}');` : needs ? `assert.equal(require('${needs}'), 1);` : ''} });`,
  '',
].join('\n');

// A build of phase 5: files (path -> text, or a function of the note) are committed before the phase base, slices are its
// plans in a chain. ran(): the test files that ran at the phase base since the last look.
async function rig(t, { files = {}, slices, config = {}, fixes = [], deps = {} }) {
  const note = path.join(tmpDir('ran'), 'ran.txt').replace(/\\/g, '/');
  fs.writeFileSync(note, '');
  const own = Object.fromEntries(Object.entries(slices).map(([id, s]) => [id, typeof s === 'function' ? s(note) : s]));
  const r = await buildRig({ project: { config }, script: { slices: Object.fromEntries(Object.entries(own).map(([id, s]) => [id, { files: s }])), fixes }, deps });
  for (const [f, text] of Object.entries(files)) r.write(f, typeof text === 'function' ? text(note) : text);
  Object.keys(own).forEach((id, i, all) => r.write(`${REL}/${id}-PLAN.md`, compactPlan({ id, files: Object.keys(own[id]), ...(i ? { wave: i + 1, deps: [all[i - 1]] } : {}) })));
  r.commit('docs: plans');
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => ctx.release());
  ctx.state.base = r.git('rev-parse', 'HEAD');
  adoptRound(ctx, { round: 0 });
  const cards = [];
  const timer = setInterval(() => {
    try {
      const q = readQuestions(r.root, '5').find((x) => x.state === 'open');
      if (!q) return;
      cards.push(q.question);
      answerQuestion({ root: r.root, phase: '5', id: q.id, option: q.options.findIndex((o) => String(o.label ?? o).startsWith('Stop here')) + 1, by: 'pane', laneRunning: true });
    } catch { /* a git lock: again */ }
  }, 15);
  t.after(() => clearInterval(timer));
  const ran = () => {
    const names = fs.readFileSync(note, 'utf8').split('\n').filter(Boolean);
    fs.writeFileSync(note, '');
    return names;
  };
  return { ...r, ctx, cards, ran, log: () => r.lines.join('\n'), fixers: () => r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer')), base: () => ctx.state.baseRed };
}

test('#74: a red test after a merge runs its own file alone at the phase base: no other test, none of test.merge_skip', LIMIT, async (t) => {
  const r = await rig(t, {
    files: { 'test/old.test.js': (n) => noted(n, 'old', { red: 'red before' }), 'test/fine.test.js': (n) => noted(n, 'fine'), 'e2e/long.test.js': (n) => noted(n, 'long') },
    slices: { '05-01': sliceFiles('a') },
    config: { test: { full: 'node --test', merge_skip: ['e2e/**'] } },
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.log());
  // (twice: a red there is confirmed by one more run alone, build.flake_rerun)
  assert.deepEqual(r.ran(), ['old', 'old'], r.log());
  assert.deepEqual([r.fixers().length, r.cards, r.ctx.state.slices['05-01'].tests], [0, [], 'green']);
  assert.deepEqual([r.base().known, r.base().green, r.base().tests, Object.keys(r.base().files)], [true, false, ['old', 'test/old.test.js > old'], ['test/old.test.js']]);
  assert.match(r.log(), /the tests at the phase base [0-9a-f]{7} run once, to tell what was red before this phase: the file of the red test alone \(test\/old\.test\.js\)$/m);
  assert.equal(r.ctx.state.baseRun, undefined, 'what the status shows of it goes with the run');
});

test('#74: a test of the phase itself, whose file the base has not, runs nothing there; one the phase broke is asked for alone, and is never excused', LIMIT, async (t) => {
  const mend = { files: { 'src/a.js': 'module.exports = () => 2;\n' }, message: 'fix(05): a', result: 'a — fixed' };
  const own = await rig(t, { files: { 'test/fine.test.js': (n) => noted(n, 'fine') }, slices: { '05-01': sliceFiles('a', { value: 1, expect: 2 }) }, fixes: [mend] });
  let asked = 0;
  const { baseTests } = own.ctx.deps;
  own.ctx.deps.baseTests = (...a) => {
    asked++;
    return baseTests(...a);
  };
  assert.equal(await runStep(own.ctx, 'build'), 'done', own.log());
  assert.deepEqual([asked, own.ran(), own.fixers().length], [0, [], 1], own.log());
  assert.match(own.log(), /test\/a\.test\.js came with this phase: nothing of it was red before/);

  // green at the base, red since the merge: the fixer's
  const broke = await rig(t, {
    files: { 'src/price.js': 'module.exports = 1;\n', 'test/price.test.js': (n) => noted(n, 'price', { needs: '../src/price.js' }), 'test/fine.test.js': (n) => noted(n, 'fine') },
    slices: { '05-01': { 'src/price.js': 'module.exports = 2;\n' } },
    fixes: [{ files: { 'src/price.js': 'module.exports = 1; // as before\n' }, message: 'fix(05): the price', result: 'fixed' }],
  });
  assert.equal(await runStep(broke.ctx, 'build'), 'done', broke.log());
  assert.deepEqual([broke.ran(), broke.fixers().length, broke.base().tests, broke.base().green], [['price'], 1, [], true], broke.log());
  assert.doesNotMatch(broke.log(), /only tests red at the phase base already failed/);
});

test('#74: the record is kept file by file: what a stop leaves is read by the next start, which asks for the rest alone', LIMIT, async (t) => {
  const files = { 'test/one.test.js': (n) => noted(n, 'one', { red: 'first' }), 'test/two.test.js': (n) => noted(n, 'two', { red: 'second' }), 'test/fine.test.js': (n) => noted(n, 'fine') };
  const r = await rig(t, { files, slices: { '05-01': sliceFiles('a') }, config: { build: { flake_rerun: false } } });
  const { baseTests } = r.ctx.deps;
  const onDisk = [];
  r.ctx.deps.baseTests = (...a) => {
    const s = loadBuildState(r.ctx.runDir, '5');
    onDisk.push({ record: s.baseRed ?? null, run: s.baseRun });
    return baseTests(...a);
  };
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.log());
  assert.deepEqual(r.ran(), ['one', 'two']);
  assert.deepEqual(onDisk.map((x) => [Object.keys(x.record?.files ?? {}), x.run]), [[[], { done: 0, of: 2 }], [['test/one.test.js'], { done: 1, of: 2 }]]);
  assert.deepEqual(distinctTests(r.base().tests), ['test/one.test.js > one', 'test/two.test.js > two']);
  assert.ok(!r.git('worktree', 'list').includes('base-p5'), 'one worktree for both, gone after the last');

  // the state as a stop during the second file left it
  const n = await rig(t, { files, slices: { '05-01': sliceFiles('a') }, config: { build: { flake_rerun: false } } });
  n.ctx.state.baseRed = { ...onDisk[1].record, sha: n.ctx.state.base };
  assert.equal(await runStep(n.ctx, 'build'), 'done', n.log());
  assert.deepEqual([n.ran(), n.fixers().length, distinctTests(n.base().tests)], [['two'], 0, ['test/one.test.js > one', 'test/two.test.js > two']], n.log());
  // each of them told, the one already known by name as well
  assert.deepEqual(n.notified.map((x) => x.key), ['baseRedAhead']);
});

test('#74: a later merge red in another old test asks for that file alone, and the owner is told of it by itself', LIMIT, async (t) => {
  const old = (name) => (n) => `require('../src/${name}.js');\n${noted(n, name, { red: `${name} before` })}`;
  const r = await rig(t, {
    files: { 'src/one.js': 'module.exports = 1;\n', 'src/two.js': 'module.exports = 1;\n', 'test/one.test.js': old('one'), 'test/two.test.js': old('two') },
    slices: { '05-01': { 'src/one.js': 'module.exports = 2;\n' }, '05-02': { 'src/two.js': 'module.exports = 2;\n' }, '05-03': { 'src/one.js': 'module.exports = 3;\n' } },
    config: { build: { flake_rerun: false } },
  });
  // each merge runs what it reaches alone
  fs.writeFileSync(path.resolve(r.root, r.git('rev-parse', '--git-path', 'turbo-last-green')), JSON.stringify({ fullSha: r.ctx.state.base, targetedSince: 0 }));
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.log());
  assert.deepEqual([r.ran(), r.fixers().length, distinctTests(r.base().tests)], [['one', 'two'], 0, ['test/one.test.js > one', 'test/two.test.js > two']], r.log());
  assert.deepEqual(r.notified.map((x) => [x.key, x.vars.n, x.vars.names]), [['baseRedAhead', 1, 'test/one.test.js > one'], ['baseRedAhead', 1, 'test/two.test.js > two']]);
});

test('#74: an entry whose runner cannot run single files has its own tests run whole at the base, and no other entry of test.full', LIMIT, async (t) => {
  const r = await rig(t, {
    files: {
      'api/package.json': '{"name":"api","scripts":{"pretest":"node -e 0","test":"node --test"}}\n',
      'api/test/old.test.js': (n) => noted(n, 'api-old', { red: 'red before' }), 'api/test/fine.test.js': (n) => noted(n, 'api-fine'),
      'web/package.json': '{"name":"web","scripts":{"test":"node --test"}}\n',
      'web/test/fine.test.js': (n) => noted(n, 'web-fine'), 'web/e2e/long.test.js': (n) => noted(n, 'web-long'),
    },
    slices: { '05-01': { 'api/src/a.js': 'module.exports = 1;\n' } },
    config: { test: { full: [{ dir: 'api', command: 'npm test' }, { dir: 'web', command: 'npm test' }], merge_skip: ['web/e2e/**'] }, build: { flake_rerun: false } },
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.log());
  assert.deepEqual(r.ran().sort(), ['api-fine', 'api-old'], r.log());
  assert.deepEqual([r.fixers().length, distinctTests(r.base().tests), Object.keys(r.base().entries)], [0, ['api/test/old.test.js > api-old'], ['api']], r.log());
  assert.match(r.log(), /run once, to tell what was red before this phase: every test of api, since turbo cannot run the files alone: api: api\/package\.json has a pretest script$/m);
});

// A phase whose merges' test run prints what <out> is, and a phase base whose runs (o: what is asked) are faked.
async function faked(t, { out, base, files = {}, flakes = false, slices = { '05-01': { 'src/a.js': 'module.exports = 1;\n' } }, fixes = [] }) {
  const asked = [];
  const baseTests = async (root, dir, phase, o) => {
    asked.push(o.only ?? 'whole');
    const said = base(o, asked.length);
    const log = path.join(tmpDir('base'), 'base.log');
    fs.writeFileSync(log, said.out ?? '');
    return { green: false, code: 1, log, tests: failingTests(said.out ?? '', { roots: [root] }), signs: failureSigns(said.out ?? '', { roots: [root] }), whole: null, leftover: null, ...said };
  };
  const r = await rig(t, { files: { ...files, 'run.cjs': `process.stdout.write(${JSON.stringify(out)});\nprocess.exitCode = 1;\n` }, slices, fixes, config: { test: { full: 'node run.cjs' }, build: { flake_rerun: flakes } }, deps: { baseTests } });
  return { ...r, asked };
}
const nodeRed = (list) => ['✖ failing tests:', '', ...list.flatMap(([file, name, why]) => [`test at ${file}:3:1`, `✖ ${name} (12ms)`, `  Error: ${why}`, ''])].join('\n');

test('#74: jest names a red test without its file: the files it calls failed are asked for, never the whole suite', async (t) => {
  const out = 'FAIL test/old.test.js\n  ● old › adds\n\n    expect(received).toBe(expected)\n\nTest Suites: 1 failed, 3 passed, 4 total\n';
  const r = await faked(t, { out, base: () => ({ out }), files: { 'test/old.test.js': "test('adds', () => {});\n" } });
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.log());
  assert.deepEqual([r.asked, r.fixers().length], [[['test/old.test.js']], 0], r.log());
});

test('#74: a red test the output names no file for has the whole suite run at the base, once', async (t) => {
  const out = 'not ok 1 - reads the settings\n  ---\n  error: \'gone\'\n  ...\n';
  const r = await faked(t, { out, base: () => ({ out }), slices: { '05-01': { 'src/a.js': 'module.exports = 1;\n' }, '05-02': { 'src/b.js': 'module.exports = 1;\n' } } });
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.log());
  assert.deepEqual([r.asked, r.fixers().length, Object.keys(r.base().entries)], [['whole'], 0, ['']], r.log());
  assert.match(r.log(), /run once, to tell what was red before this phase: every test, since the output names no test file for reads the settings$/m);
});

test('#74: red tests in many files are asked for in twenty runs, not in one for each; files that go down together are asked for one by one', async (t) => {
  const list = Array.from({ length: 41 }, (_, i) => [`test/t${String(i).padStart(2, '0')}.test.js`, `t${i}`, 'no database']);
  const r = await faked(t, {
    out: nodeRed(list), files: Object.fromEntries(list.map(([f]) => [f, '// a test\n'])),
    // the file t04 takes its run down
    base: ({ only }) => (only.includes('test/t04.test.js') ? { code: 7, whole: 'the run ended with exit code 7' } : { out: nodeRed(list.filter(([f]) => only.includes(f))) }),
    fixes: [{ files: {}, result: 'nothing to change' }],
  });
  assert.equal(await runStep(r.ctx, 'build'), 'stopped', r.log());
  assert.deepEqual(r.asked.map((x) => x.length), [3, 3, 1, 1, 1, ...Array(11).fill(3), 2], r.log());
  assert.equal(distinctTests(r.base().tests).length, 40);
  assert.equal(r.base().files['test/t04.test.js'].why, 'the run ended with exit code 7');
  // what the base could not tell counts as the phase's; the others are excused
  assert.deepEqual(r.ctx.state.red.fresh.filter((x) => x.includes(' > ')), ['test/t04.test.js > t4']);
  assert.equal(r.fixers().length, 1);
});

test('#74: a base run that cannot be made says nothing of the files already told: they stay, the rest is asked at the next red', async (t) => {
  const list = [['test/one.test.js', 'one', 'first'], ['test/two.test.js', 'two', 'second']];
  let held = true;
  const r = await faked(t, {
    out: nodeRed(list), files: Object.fromEntries(list.map(([f]) => [f, '// a test\n'])),
    base: ({ only }) => {
      if (only.includes('test/two.test.js') && held) throw new Error('the base worktree is held');
      return { out: nodeRed(list.filter(([f]) => only.includes(f))) };
    },
    fixes: [{ files: {}, result: 'nothing to change' }],
  });
  const start = r.ctx.deps.runSession;
  r.ctx.deps.runSession = (o) => {
    if (o.prompt.startsWith('You are the fixer')) {
      assert.deepEqual(r.ctx.state.red.fresh.filter((x) => x.includes(' > ')), ['test/two.test.js > two']);
      held = false;
    }
    return start(o);
  };
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.log());
  assert.deepEqual([r.asked, r.fixers().length], [[['test/one.test.js'], ['test/two.test.js'], ['test/two.test.js']], 1], r.log());
});

// The full run of the phase's end holds files no merge asked the base for: before, the whole base run of the first red merge told of them.
test('#74: the last full run, red in a test no merge ran: the base is asked for its file, and a test red before the phase gets no fixer', LIMIT, async (t) => {
  const r = await rig(t, {
    files: { 'test/old.test.js': (n) => noted(n, 'old', { red: 'red before' }), 'test/fine.test.js': (n) => noted(n, 'fine') },
    slices: { '05-01': sliceFiles('a', { value: 1, expect: 2 }) },
    fixes: [{ files: { 'src/a.js': 'module.exports = () => 2;\n' }, message: 'fix(05): a', result: 'a — fixed' }],
  });
  // the merges run what they reach alone
  fs.writeFileSync(path.resolve(r.root, r.git('rev-parse', '--git-path', 'turbo-last-green')), JSON.stringify({ fullSha: r.ctx.state.base, targetedSince: 0 }));
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.log());
  assert.deepEqual([r.ran(), r.fixers().length, r.base().green], [[], 1, true], r.log());
  assert.equal(await runStep(r.ctx, 'tests'), 'stopped', r.log());
  assert.deepEqual([r.ran(), r.fixers().length], [['old', 'old'], 1], r.log());
  assert.match(r.log(), /the full test run is red only in tests red at the phase base [0-9a-f]{7} that fail there the same way \(1: test\/old\.test\.js > old\)/);
  assert.match(r.cards[0], /red before this phase|before this phase/);
});

test('#74: runBaseTests with files runs those alone; keep leaves its worktree to the next call, which uses it, and the last one takes it away', LIMIT, async (t) => {
  const r = await rig(t, { files: { 'test/one.test.js': (n) => noted(n, 'one', { red: 'first' }), 'test/two.test.js': (n) => noted(n, 'two') }, slices: { '05-01': sliceFiles('a') } });
  const wt = sliceWorktreePath(r.root, 'base-p5');
  const sha = r.ctx.state.base;
  const one = await runBaseTests(r.root, r.ctx.runDir, '5', { sha, only: ['test/one.test.js'], keep: true, alone: true });
  assert.deepEqual([one.green, one.whole, one.tests, one.alone.passed, r.ran()], [false, null, ['one', 'test/one.test.js > one'], [], ['one', 'one']]);
  fs.writeFileSync(path.join(wt, 'left.txt'), 'x');
  const two = await runBaseTests(r.root, r.ctx.runDir, '5', { sha, only: ['test/two.test.js'], keep: true, reuse: true });
  assert.deepEqual([two.green, r.ran(), fs.existsSync(path.join(wt, 'left.txt')), two.packages], [true, ['two'], true, []]);
  assert.notEqual(one.log, two.log);
  assert.deepEqual([fs.existsSync(one.log), fs.existsSync(one.alone.log)], [true, true]);
  // without reuse: what a run that was cut off left is taken away first
  const all = await runBaseTests(r.root, r.ctx.runDir, '5', { sha });
  assert.deepEqual([all.green, r.ran().sort(), fs.existsSync(wt)], [false, ['one', 'two'], false]);
  assert.match(all.log, /tests-base-[0-9a-f]{7}\.log$/);
});

test('#74: what the status showed of a base run goes with the run a stop ended', async (t) => {
  const r = await rig(t, { slices: { '05-01': sliceFiles('a') } });
  r.ctx.state.baseRun = { done: 1, of: 3 };
  r.ctx.save();
  r.ctx.release();
  await assert.rejects(runBuild({ root: r.root, phase: '5', resume: true, deps: { ...r.deps, checkpoint: () => { throw new Error('stop here'); } } }), /stop here/);
  assert.equal(loadBuildState(r.ctx.runDir, '5').baseRun, undefined);
});
