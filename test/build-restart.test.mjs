import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildRig, claudeHome, sliceFiles, summaryText } from './helpers/build-fake.mjs';
import { compactPlan } from './helpers/slices.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { adoptRound, openBuild, runBuild, runStep, setStep } from '../lib/build.mjs';
import { readQuestions } from '../lib/questions.mjs';
import { answerQuestion } from '../lib/answers.mjs';
import { loadBuildState, setSlice } from '../lib/build-queue.mjs';
import { runDir, slotRecordFile } from '../lib/paths.mjs';

// What a build that was ended at a bad moment leaves behind (0.13.2, a reader of the live runs, 2026-12-24): the next run of
// it loses no finished work and no answer of the owner, and asks nothing about its own leftovers.
const H = claudeHome();
after(() => H.restore());
const REL = '.planning/phases/05-demo';
const plan = (id, name, o = {}) => compactPlan({ id, files: [`src/${name}.js`, `test/${name}.test.js`], ...o });
const ONE = { '05-01': plan('05-01', 'a') };
const openCard = (root) => readQuestions(root, '5').find((q) => q.state === 'open');
const answer = (root, id, option) => answerQuestion({ root, phase: '5', id, option, by: 'pane', laneRunning: true });
const pick = (r, q, label) => answer(r.root, q.id, q.options.findIndex((o) => o.label === label) + 1);
const builders = (r) => r.a.acts().filter((x) => x.role === 'builder').length;
const slices = (r) => loadBuildState(runDir(r.root), '5').slices;

// A build in its build step, its plans committed and adopted; released, as a run that ended leaves it. slot: the checkout is
// a lane slot (its own control root here).
async function rig({ plans = ONE, script = {}, config = {}, slot = true } = {}) {
  const r = await buildRig({ project: { config }, script });
  for (const [id, text] of Object.entries(plans)) r.write(`${REL}/${id}-PLAN.md`, text);
  r.commit('docs: plans');
  if (slot) {
    r.git('remote', 'add', 'origin', r.root);
    fs.writeFileSync(slotRecordFile(r.root), JSON.stringify({ v: 1, k: 1, path: r.root, control: r.root }));
  }
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  ctx.state.base = r.git('rev-parse', 'HEAD');
  adoptRound(ctx, { round: 0 });
  for (const s of ['begin', 'discuss', 'research', 'slice']) setStep(ctx.state, s, { state: 'done' });
  setStep(ctx.state, 'build', { state: 'running' });
  ctx.save();
  ctx.release();
  return { ...r, ctx };
}
// Slice <id> as its builder left it when the run ended: a branch in its worktree with these files and its SUMMARY.
function built(r, id, files, { summary = summaryText({ phaseSlug: '05-demo', plan: id }), fields = {} } = {}) {
  const wt = path.join(tmpDir('wt'), id);
  const base = r.git('rev-parse', 'HEAD');
  const branch = `turbo-build/${id}`;
  r.git('worktree', 'add', '-q', '-b', branch, wt, base);
  for (const [f, text] of Object.entries({ ...files, ...(summary ? { [`${REL}/${id}-SUMMARY.md`]: summary } : {}) })) {
    fs.mkdirSync(path.dirname(path.join(wt, ...f.split('/'))), { recursive: true });
    fs.writeFileSync(path.join(wt, ...f.split('/')), text);
  }
  execFileSync('git', ['add', '-A'], { cwd: wt });
  execFileSync('git', ['commit', '-q', '-m', `feat(${id}): build`], { cwd: wt });
  setSlice(r.ctx.state, id, 'dispatched', { worktree: wt, branch, base });
  setSlice(r.ctx.state, id, 'running', { pid: null, ...fields });
  r.ctx.dead = false;
  r.ctx.save();
  return { wt, branch };
}
// The next run of the build, up to the end of its build step. onCard: what is done with an open card (none is expected
// without it: the first one ends the build)
async function resume(t, r, { onCard = (q) => pick(r, q, 'Stop here') } = {}) {
  const seen = [];
  const timer = setInterval(() => {
    try {
      const q = openCard(r.root);
      if (!q || seen.some((x) => x.id === q.id)) return;
      onCard(q);
      seen.push(q);
    } catch { /* a file being written: again */ }
  }, 15);
  t.after(() => clearInterval(timer));
  let done = false;
  const out = await runBuild({ root: r.root, phase: '5', resume: true, deps: { ...r.deps, checkpoint: (n) => {
    if (n !== 'step:build') return;
    done = true;
    throw new Error('the build step is done');
  } } }).catch((err) => {
    if (!done) throw err;
    return { outcome: 'done' };
  });
  clearInterval(timer);
  return { ...out, cards: seen };
}
const gitPath = (r, name) => path.resolve(r.root, r.git('rev-parse', '--git-path', name));

test('an index.lock a killed git left in the lane\'s checkout: the finished slice is merged, not asked about and not built again', { timeout: 120000 }, async (t) => {
  const r = await rig();
  built(r, '05-01', sliceFiles('a'));
  fs.writeFileSync(gitPath(r, 'index.lock'), '');
  const out = await resume(t, r);
  assert.deepEqual([out.outcome, out.cards.map((q) => q.question)], ['done', []], r.lines.join('\n'));
  assert.deepEqual([slices(r)['05-01'].state, slices(r)['05-01'].tests, builders(r)], ['merged', 'green', 0]);
  assert.ok(r.lines.some((l) => /index\.lock/.test(l)), r.lines.join('\n'));
});

test('a slice merge that was ended before its commit is taken back and made again', { timeout: 120000 }, async (t) => {
  const r = await rig();
  r.write('src/a.js', 'module.exports = () => 0;\n');
  r.write('gone.txt', 'x\n');
  r.commit('feat: an older a');
  const { branch, wt } = built(r, '05-01', sliceFiles('a'));
  fs.unlinkSync(path.join(wt, 'gone.txt'));
  execFileSync('git', ['commit', '-q', '-am', 'chore: drop'], { cwd: wt });
  r.write('other.txt', 'main went on\n');
  r.commit('docs: other');
  r.git('merge', '--no-ff', '--no-commit', branch);
  assert.ok(fs.existsSync(gitPath(r, 'MERGE_HEAD')));
  const out = await resume(t, r);
  assert.deepEqual([out.outcome, out.cards.map((q) => q.question)], ['done', []], r.lines.join('\n'));
  assert.deepEqual([slices(r)['05-01'].state, slices(r)['05-01'].tests, builders(r)], ['merged', 'green', 0]);
  assert.equal(r.git('log', '-1', '--format=%s', slices(r)['05-01'].merge), 'chore(phase-5): merge slice 05-01');
});

test('a slice merge that was ended while git wrote the files is taken back; a change of somebody else stays and is asked about', { timeout: 120000 }, async (t) => {
  const half = async (more = () => {}) => {
    const r = await rig();
    r.write('src/a.js', 'module.exports = () => 0;\n');
    r.write('gone.txt', 'x\n');
    r.commit('feat: an older a');
    const { branch, wt } = built(r, '05-01', sliceFiles('a'));
    fs.unlinkSync(path.join(wt, 'gone.txt'));
    execFileSync('git', ['commit', '-q', '-am', 'chore: drop'], { cwd: wt });
    // the merged files are there, git's index is the old one and still locked, no MERGE_HEAD yet
    r.git('merge', '--no-ff', '--no-commit', branch);
    fs.unlinkSync(gitPath(r, 'MERGE_HEAD'));
    r.git('read-tree', 'HEAD');
    fs.writeFileSync(gitPath(r, 'index.lock'), '');
    more(r);
    return r;
  };
  const r = await half();
  const out = await resume(t, r);
  assert.deepEqual([out.outcome, out.cards.map((q) => q.question)], ['done', []], r.lines.join('\n'));
  assert.deepEqual([slices(r)['05-01'].state, builders(r), fs.existsSync(path.join(r.root, 'gone.txt'))], ['merged', 0, false]);

  const o = await half((x) => x.write('package.json', '{"name":"mine"}\n'));
  const res = await resume(t, o);
  assert.equal(res.outcome, 'failed');
  assert.match(res.cards[0]?.question ?? '', /cannot be merged/);
  assert.equal(fs.readFileSync(path.join(o.root, 'package.json'), 'utf8'), '{"name":"mine"}\n');
});

test('a finished slice whose merge a held lock blocked is merged after Try again, never built a second time; in a checkout of the user\'s own the lock stays', { timeout: 180000 }, async (t) => {
  const r = await rig({ slot: false });
  built(r, '05-01', sliceFiles('a'));
  const lock = gitPath(r, 'index.lock');
  fs.writeFileSync(lock, '');
  const out = await resume(t, r, { onCard: (q) => {
    fs.unlinkSync(lock);
    pick(r, q, 'Try again');
  } });
  assert.equal(out.outcome, 'done', r.lines.join('\n'));
  assert.equal(out.cards.length, 1);
  assert.match(out.cards[0].context, /another git command held/);
  assert.match(out.cards[0].context, /not built again/);
  assert.ok(out.cards[0].details.some((l) => /index\.lock/.test(l)), JSON.stringify(out.cards[0].details));
  assert.deepEqual([slices(r)['05-01'].state, slices(r)['05-01'].tests, builders(r)], ['merged', 'green', 0]);
});
