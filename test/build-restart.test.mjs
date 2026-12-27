import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { buildRig, claudeHome, sliceFiles, summaryText } from './helpers/build-fake.mjs';
import { compactPlan } from './helpers/slices.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { oldGit } from './helpers/old-git.mjs';
import { adoptRound, haltQuestion, openBuild, runBuild, runStep, setStep } from '../lib/build.mjs';
import { laneQuestion, readQuestions } from '../lib/questions.mjs';
import { answerQuestion } from '../lib/answers.mjs';
import { buildGit, clearCutGit, loadBuildState, mergeSlice, setSlice } from '../lib/build-queue.mjs';
import { runDir, slotRecordFile } from '../lib/paths.mjs';
import { RUNNER_BEAT_MS, RUNNER_STALE_MS, runnerFile } from '../lib/build-lane.mjs';
import { lintSlices } from '../lib/slice-lint.mjs';
import { pidAlive } from '../lib/merge-lock.mjs';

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
// The gits other programs of this machine run never decide a test: the process list a lock is judged by holds none
const NOGIT = { rows: [{ pid: 1, cmd: 'node turbo-run.mjs build 5' }], text: '' };
async function rig({ plans = ONE, script = {}, config = {}, slot = true } = {}) {
  const r = await buildRig({ project: { config }, script, deps: { gitLock: { table: () => NOGIT } } });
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

// v0.13.4 merges slices beside planning files it could not commit: they lie there too when such a merge is ended in the middle
test('a slice merge that was ended beside planning files that could not be committed is taken back all the same, and the files stay as written', { timeout: 120000 }, async (t) => {
  for (const written of [false, true]) {
    const r = await rig();
    r.write('src/a.js', 'module.exports = () => 0;\n');
    r.commit('feat: an older a');
    const { branch } = built(r, '05-01', sliceFiles('a'));
    fs.appendFileSync(path.join(r.root, '.planning', 'ROADMAP.md'), '\n<!-- progress -->\n');
    r.git('merge', '--no-ff', '--no-commit', branch);
    if (written) {
      // the merged files are there, git's index is the old one, no MERGE_HEAD yet
      fs.unlinkSync(gitPath(r, 'MERGE_HEAD'));
      r.git('read-tree', 'HEAD');
    }
    const out = await resume(t, r);
    assert.deepEqual([out.outcome, out.cards.map((q) => q.question)], ['done', []], r.lines.join('\n'));
    assert.deepEqual([slices(r)['05-01'].state, slices(r)['05-01'].tests, builders(r)], ['merged', 'green', 0]);
    assert.match(fs.readFileSync(path.join(r.root, '.planning', 'ROADMAP.md'), 'utf8'), /<!-- progress -->/);
    assert.ok(r.lines.some((l) => /took back the merge of turbo-build\/05-01/.test(l)), r.lines.join('\n'));
  }
});

// a sitting in the slot, or the user in their own checkout: a conflict of a slice solved by hand and not committed yet. Taking
// that merge back would throw the solution away, and git keeps no copy of it
test('a merge of a slice in which somebody solved a conflict by hand is never taken back; one that is git\'s own work is', async () => {
  const r = await rig();
  r.write('src/a.js', 'module.exports = () => 0;\n');
  r.write('src/keep.js', 'module.exports = 0;\n');
  r.commit('feat: an older a');
  const { branch } = built(r, '05-01', { ...sliceFiles('a'), 'src/keep.js': 'module.exports = 1;\n' });
  r.write('src/a.js', 'module.exports = () => 7;\n');
  r.write('src/keep.js', 'module.exports = 2;\n');
  r.commit('feat: another a');
  const tip = r.git('rev-parse', branch);
  const merge = (what) => assert.throws(() => r.git('merge', '--no-ff', '-m', 'x', what));
  const inMerge = () => fs.existsSync(gitPath(r, 'MERGE_HEAD'));
  const clear = (slot) => clearCutGit(r.root, { slot }, { sleep() {} });
  const solutions = [
    // solved in one file, the marks still in the other; both taken as this side has them; staged or not
    () => r.write('src/a.js', 'module.exports = () => [0, 7];\n'),
    () => r.git('checkout', '-q', '--ours', '--', 'src/a.js', 'src/keep.js'),
    () => { r.write('src/a.js', 'module.exports = () => [0, 7];\n'); r.write('src/keep.js', 'module.exports = 3;\n'); r.git('add', '-A'); },
  ];
  for (const solve of solutions) {
    for (const slot of [true, false]) {
      merge(tip);
      solve();
      const was = ['src/a.js', 'src/keep.js'].map((x) => fs.readFileSync(path.join(r.root, x), 'utf8'));
      assert.deepEqual([clear(slot), inMerge()], [[], true], String(solve));
      assert.deepEqual(['src/a.js', 'src/keep.js'].map((x) => fs.readFileSync(path.join(r.root, x), 'utf8')), was);
      r.git('merge', '--abort');
    }
  }
  // the build's own, ended before it could take the conflict back itself
  merge(tip);
  assert.match(clear(true).join('\n'), /took back the merge of turbo-build\/05-01, ended before its commit/);
  assert.deepEqual([inMerge(), r.git('status', '--porcelain', '--untracked-files=no')], [false, '']);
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

// An old git names no lock when a held one stops its merge, and leaves MERGE_HEAD, which its own `merge --abort` cannot take back under
// that lock: the merge of a slice ended the build with an error there.
test('an old git at a held lock: the merge waits for the lock as with a new one, names it, and leaves nothing of the merge behind', async () => {
  for (const stash of [false, true]) {
    const r = await rig();
    const { branch, wt } = built(r, '05-01', sliceFiles('a'));
    r.write('other.txt', 'the phase went on\n');
    r.commit('docs: other');
    const was = r.git('rev-parse', 'HEAD');
    const lock = gitPath(r, 'index.lock');
    fs.writeFileSync(lock, '');
    const waits = [];
    const merge = (free = Infinity) => mergeSlice(r.root, { phase: '5', id: '05-01', path: wt, branch }, { git: oldGit(buildGit(), { stash }), sleep: (ms) => {
      waits.push(ms);
      if (waits.length === free) fs.unlinkSync(lock);
    } });
    const m = merge();
    assert.deepEqual([m.kind, waits], ['lock', [2000, 4000, 8000]], JSON.stringify(m));
    assert.match(m.reason, /^git merge found a lock held after 14 s: (?:error: Unable to write index\.|fatal: stash failed) \(.*\/index\.lock\)$/);
    assert.deepEqual([fs.existsSync(gitPath(r, 'MERGE_HEAD')), r.git('rev-parse', 'HEAD'), r.git('status', '--porcelain'), fs.existsSync(lock)], [false, was, '', true]);
    waits.length = 0;
    const later = merge(2);
    assert.deepEqual([waits, later.blocked, r.git('log', '-1', '--format=%H %P', 'HEAD').split(' ').length], [[2000, 4000], undefined, 3], JSON.stringify(later));
    assert.equal(fs.readFileSync(path.join(r.root, 'other.txt'), 'utf8'), 'the phase went on\n');
    assert.ok(fs.existsSync(path.join(r.root, 'src', 'a.js')));
  }
});

test('two finished slices whose merges the checkout blocks: one card for both, also after a Try again that came too early, and the build beats meanwhile', { timeout: 180000 }, async (t) => {
  const r = await rig({ plans: { ...ONE, '05-02': plan('05-02', 'b') } });
  built(r, '05-01', sliceFiles('a'));
  built(r, '05-02', sliceFiles('b'));
  const was = fs.readFileSync(path.join(r.root, 'package.json'), 'utf8');
  r.write('package.json', '{"name":"mine"}\n');
  // the beat on record as each merge is refused. Refused for ever, the loop let no timer run, the test's own limit neither:
  // the clock it reads ends it then
  const refused = [];
  let cards = 0;
  const deps = {
    ...r.deps,
    beatMs: 20,
    log: (l) => {
      r.lines.push(l);
      const id = /merge of (\S+) blocked \(checkout\)/.exec(l)?.[1];
      if (id) refused.push({ id, cards, beat: JSON.parse(fs.readFileSync(runnerFile(r.root, '5'), 'utf8')).beat });
    },
    now: () => {
      if (refused.length > 24) throw new Error(`${refused.length} refused merges and ${cards} card(s)`);
      return new Date();
    },
  };
  // the first two Try again come while the change is still there
  const out = await resume(t, { ...r, deps }, { onCard: (q) => {
    if (cards === 2) r.write('package.json', was);
    cards += 1;
    pick(r, q, 'Try again');
  } });
  assert.equal(out.outcome, 'done', r.lines.join('\n'));
  assert.deepEqual(Object.values(slices(r)).map((s) => [s.state, s.tests]), [['merged', 'green'], ['merged', 'green']]);
  assert.deepEqual([builders(r), out.cards.length], [0, 3], r.lines.join('\n'));
  assert.equal(out.cards[0].question, "Phase 5: 2 finished parts of the work cannot be merged: the phase's working folder holds a change that is not committed. What should the build do?");
  assert.match(out.cards[0].context, /the finished parts are then merged, not built again\. One answer is for all of them\.$/);
  assert.ok(out.cards.every((q) => q.details.includes('slices 05-01, 05-02')), JSON.stringify(out.cards[0].details));
  assert.equal(refused.filter((x) => !x.cards).length, 5, 'three tries of one, two of the other, then the card for both');
  for (const id of ['05-01', '05-02']) {
    const beats = refused.filter((x) => x.id === id).map((x) => x.beat);
    assert.ok(beats.length >= 3, r.lines.join('\n'));
    assert.equal(new Set(beats).size, beats.length, `the build beats between two tries of ${id}`);
  }
});

test('a slice that is finished while the card of the same cause stands joins it: no second card, one answer merges them all; Stop here is for all too', { timeout: 180000 }, async (t) => {
  const plans = { ...ONE, '05-02': plan('05-02', 'b'), '05-03': plan('05-03', 'c') };
  const r = await rig({ plans, script: { slices: { '05-03': { files: sliceFiles('c') } } } });
  built(r, '05-01', sliceFiles('a'));
  built(r, '05-02', sliceFiles('b'));
  const was = fs.readFileSync(path.join(r.root, 'package.json'), 'utf8');
  r.write('package.json', '{"name":"mine"}\n');
  let joined = null;
  const out = await resume(t, r, { onCard: () => {
    const look = setInterval(() => {
      const q = openCard(r.root);
      if (!q?.details.includes('slices 05-01, 05-02, 05-03')) return;
      clearInterval(look);
      joined = q;
      r.write('package.json', was);
      pick(r, q, 'Try again');
    }, 20);
    t.after(() => clearInterval(look));
  } });
  assert.equal(out.outcome, 'done', r.lines.join('\n'));
  assert.deepEqual([out.cards.length, out.cards[0].id, builders(r)], [1, joined.id, 1], r.lines.join('\n'));
  assert.match(joined.question, /3 finished parts of the work cannot be merged/);
  assert.deepEqual(Object.values(slices(r)).map((s) => [s.state, s.halt ?? null]), [['merged', null], ['merged', null], ['merged', null]]);

  const o = await rig({ plans: { ...ONE, '05-02': plan('05-02', 'b') } });
  built(o, '05-01', sliceFiles('a'));
  built(o, '05-02', sliceFiles('b'));
  const kept = fs.readFileSync(path.join(o.root, 'package.json'), 'utf8');
  o.write('package.json', '{"name":"mine"}\n');
  const stopped = await resume(t, o);
  assert.deepEqual([stopped.outcome, stopped.cards.length, openCard(o.root)], ['failed', 1, undefined], o.lines.join('\n'));
  o.write('package.json', kept);
  const again = await resume(t, o);
  assert.deepEqual([again.outcome, again.cards.length], ['done', 0], o.lines.join('\n'));
  assert.deepEqual([Object.values(slices(o)).map((s) => s.state), builders(o)], [['merged', 'merged'], 0]);
});

test('the card of several finished slices in both languages, for each of its causes; plain words the questions module takes', () => {
  const lock = "lock: git merge found a lock held after 14 s: fatal: Unable to create 'D:/a/.git/index.lock': File exists.";
  for (const [facts, en, ru] of [
    [{ variant: 'checkout', left: ['src/a.js'], root: '/w/app', reason: 'checkout: x' }, /3 finished parts of the work cannot be merged: the phase's working folder holds/, /готовые части работы \(3\) нельзя слить: в рабочей папке фазы/],
    [{ reason: lock, lock: 'it is not empty (4 bytes)' }, /3 finished parts of the work cannot be merged yet, all for the same reason/, /готовые части работы \(3\) пока нельзя слить, причина у всех одна/],
    [{ reason: 'git: git merge in D:/a failed: fatal: no' }, /cannot be merged yet/, /пока нельзя слить/],
    [{ reason: 'lock: the build of phase 5 is locked by another turbo-run (build-p5); try again' }, /cannot be merged yet/, /пока нельзя слить/],
  ]) {
    for (const [lang, what] of [['en', en], ['ru', ru]]) {
      const h = haltQuestion('slice', { phase: '5', lang, facts: { ...facts, slice: '05-01', slices: ['05-01', '05-02', '05-03'], tries: 1 } });
      assert.match(h.question, what);
      const q = laneQuestion({ ...h, phase: '5', id: 'ask-1', lang, planIds: ['05-01', '05-02', '05-03'] });
      assert.match(q.context, lang === 'ru' ? /заново их не собирают.* Один ответ — сразу за все\.$/ : /not built again.* One answer is for all of them\.$/);
      assert.ok(q.details.includes('slices 05-01, 05-02, 05-03'));
    }
  }
  // (0.13.7: the cards that close by themselves)
  const file = 'D:/a/.git/index.lock';
  for (const [kind, facts] of [['slice', { reason: lock, slice: '05-01', slices: ['05-01', '05-02'], tries: 1, closes: true }], ['slice', { reason: lock, slice: '05-01', tries: 1, closes: true }], ['commit', { reason: 'staging_failed', files: ['a.md'], root: 'D:/a', lock: file, closes: true }], ['integrate', { variant: 'refused', refused: 'git merge abc did not start: fatal: no', closes: file }]]) {
    for (const lang of ['en', 'ru']) {
      const q = laneQuestion({ ...haltQuestion(kind, { phase: '5', lang, facts }), phase: '5', id: 'ask-1', lang, planIds: ['05-01', '05-02'] });
      assert.ok(q.context.includes(lang === 'ru' ? 'Когда папка освободится, карточка закроется сама и работа пойдёт дальше.' : 'This card closes by itself, and the work goes on, once the folder is free.'), q.context);
      assert.ok(q.details.some((l) => l.includes(file)), q.details.join('\n'));
    }
  }
  // (a time limit ended git: its lock is a trace, and nothing closes by itself)
  for (const [kind, facts] of [['commit', { reason: 'commit_timeout', files: ['a.md'], root: 'D:/a', trace: file }], ['integrate', { variant: 'refused', refused: 'git commit in D:/a failed: timed out after 120 s', slow: true }]]) {
    for (const lang of ['en', 'ru']) {
      const q = laneQuestion({ ...haltQuestion(kind, { phase: '5', lang, facts }), phase: '5', id: 'ask-1', lang });
      assert.match(q.context, lang === 'ru' ? /проверка, которую проект запускает при каждом коммите, идёт слишком долго/ : /a check the project runs at each commit takes too long/);
      assert.doesNotMatch(q.context, /закроется сама|closes by itself|другая команда git|Another git command/);
    }
  }
});

// A live run of 2026-12-24: GSD's time limit ended the `git add` of a progress commit on a machine whose disk could not keep up; its
// empty index.lock stayed in the slot, no commit and no merge worked there any more, and seven finished slices got a card each.
const TWO = { ...ONE, '05-02': plan('05-02', 'b') };
// GSD as it is, but for the plan progress, which it writes into ROADMAP.md, and for a commit under a held lock, which it refuses.
// onCommit(n, files): what the n-th progress commit answers itself
function gsdOf(r, onCommit = () => null) {
  let n = 0;
  return (args, o) => {
    if (args[0] === 'roadmap' && args[1] === 'update-plan-progress') {
      fs.appendFileSync(path.join(r.root, '.planning', 'ROADMAP.md'), `\n<!-- progress ${++n} -->\n`);
      return '{"updated":true}';
    }
    if (args[0] === 'commit') {
      const own = onCommit(args);
      if (own) return JSON.stringify(own);
      if (fs.existsSync(gitPath(r, 'index.lock'))) return JSON.stringify({ committed: false, reason: 'staging_failed' });
    }
    return r.ctx.deps.gsd(args, o);
  };
}
test('a progress commit whose git was ended and left its lock: the lock goes, the commit is made again, and the slices after it are merged without a card', { timeout: 120000 }, async (t) => {
  const r = await rig({ plans: TWO });
  built(r, '05-01', sliceFiles('a'));
  built(r, '05-02', sliceFiles('b'));
  const lock = gitPath(r, 'index.lock');
  let ended = 0;
  const gsd = gsdOf(r, () => {
    if (ended++) return null;
    fs.writeFileSync(lock, '');
    return { committed: false, reason: 'staging_timeout' };
  });
  const out = await resume(t, { ...r, deps: { ...r.deps, gsd, gitLock: { limitMs: 400, lookMs: 100, table: () => NOGIT } } });
  assert.deepEqual([out.outcome, out.cards.map((q) => q.question)], ['done', []], r.lines.join('\n'));
  assert.deepEqual(Object.values(slices(r)).map((s) => [s.state, s.tests]), [['merged', 'green'], ['merged', 'green']]);
  assert.deepEqual([fs.existsSync(lock), r.git('status', '--porcelain', '--untracked-files=no'), builders(r)], [false, '', 0]);
  assert.match(r.git('show', 'HEAD:.planning/ROADMAP.md'), /progress 2/);
  assert.equal(r.lines.filter((l) => /removed .*index\.lock, left by a git that was ended \(empty, /.test(l)).length, 1, r.lines.join('\n'));
  assert.ok(!r.lines.some((l) => /blocked \(/.test(l)), r.lines.join('\n'));
});

test('the lock of a git that still runs stays: the card says why, and Try again merges once that git has ended', { timeout: 120000 }, async (t) => {
  const r = await rig();
  built(r, '05-01', sliceFiles('a'));
  const lock = gitPath(r, 'index.lock');
  let runs = true;
  const table = () => (runs ? { rows: [...NOGIT.rows, { pid: 4242, cmd: 'git add -- .planning/ROADMAP.md' }], text: '' } : NOGIT);
  const deps = { ...r.deps, gitLock: { limitMs: 100, lookMs: 50, table, sleep() {}, patienceMs: 0 } };
  fs.writeFileSync(lock, '');
  const out = await resume(t, { ...r, deps }, { onCard: (q) => {
    assert.ok(fs.existsSync(lock), 'the lock of a living git is not touched');
    runs = false;
    pick(r, q, 'Try again');
  } });
  assert.equal(out.outcome, 'done', r.lines.join('\n'));
  assert.equal(out.cards.length, 1);
  assert.match(out.cards[0].details.join('\n'), /turbo left the lock where it is: a git that may hold it still runs: git add \(pid 4242\)/);
  assert.deepEqual([slices(r)['05-01'].state, builders(r), fs.existsSync(lock)], ['merged', 0, false]);
});

// the card stood until somebody answered it, however long ago that git had ended
test('the card about a held lock closes by itself once the folder is free, for all its slices: the lock is gone, or its git was ended and turbo removes it (0.13.7)', { timeout: 120000 }, async (t) => {
  for (const [slot, left] of [[true, true], [false, false]]) {
    const r = await rig({ plans: TWO, slot });
    built(r, '05-01', sliceFiles('a'));
    built(r, '05-02', sliceFiles('b'));
    const lock = gitPath(r, 'index.lock');
    let runs = true;
    const table = () => (runs ? { rows: [...NOGIT.rows, { pid: 4242, cmd: 'git commit -m x' }], text: '' } : NOGIT);
    fs.writeFileSync(lock, '');
    // nobody answers
    const out = await resume(t, { ...r, deps: { ...r.deps, gitLock: { limitMs: 100, lookMs: 50, table, sleep() {}, againMs: 0, patienceMs: 0 } } }, { onCard: (q) => {
      assert.ok(fs.existsSync(lock));
      // (a git that lives lets go of its lock by itself)
      if (left) runs = false;
      else setTimeout(() => fs.unlinkSync(lock), 200);
    } });
    const log = r.lines.join('\n');
    assert.equal(out.outcome, 'done', log);
    assert.equal(out.cards.length, 1, log);
    assert.match(out.cards[0].context, /This card closes by itself, and the work goes on, once the folder is free\./);
    assert.equal(openCard(r.root), undefined);
    assert.deepEqual([Object.values(slices(r)).map((s) => [s.state, s.tests, s.ownerRetries ?? 0]), builders(r), fs.existsSync(lock)], [[['merged', 'green', 0], ['merged', 'green', 0]], 0, false], log);
    assert.equal(r.lines.filter((l) => l.endsWith(`build: card ${out.cards[0].id} withdrawn: the git command in the way has ended: it goes on by itself`)).length, 1, log);
  }
});

// a builder's commit whose hooks take their time is a git too, and nobody can tell in which folder it works
test('a lock left behind while other gits are at work: the merges wait for them to end, and nobody is asked', { timeout: 120000 }, async (t) => {
  const r = await rig({ plans: TWO });
  built(r, '05-01', sliceFiles('a'));
  built(r, '05-02', sliceFiles('b'));
  const lock = gitPath(r, 'index.lock');
  let asked = 0;
  const table = () => (++asked < 7 ? { rows: [...NOGIT.rows, { pid: 4242, cmd: 'git commit -m x' }], text: '' } : NOGIT);
  fs.writeFileSync(lock, '');
  const out = await resume(t, { ...r, deps: { ...r.deps, gitLock: { limitMs: 100, lookMs: 50, table, sleep() {}, againMs: 100 } } });
  assert.deepEqual([out.outcome, out.cards.map((q) => q.question)], ['done', []], r.lines.join('\n'));
  assert.deepEqual(Object.values(slices(r)).map((s) => [s.state, s.tests]), [['merged', 'green'], ['merged', 'green']]);
  assert.ok(asked >= 7 && !fs.existsSync(lock), r.lines.join('\n'));
});

// each `git add` that GSD's time limit ends leaves a lock again: a wait of two minutes for each, one after another, and the build's
// own process stands still meanwhile. The supervisor takes a build that has not beaten for five minutes for ended, ends it and starts another
test('locks left one after another on a machine whose disk cannot keep up: the build beats between its waits', { timeout: 120000 }, async (t) => {
  const r = await rig({ plans: TWO, script: { slices: { '05-01': { files: sliceFiles('a') }, '05-02': { files: sliceFiles('b') } } } });
  const lock = gitPath(r, 'index.lock');
  let waited = 0;
  let silent = 0;
  let longest = 0;
  let last = null;
  const gsd = gsdOf(r, () => {
    if (!fs.existsSync(lock)) {
      fs.writeFileSync(lock, '');
      const at = new Date(Date.now() + waited);
      fs.utimesSync(lock, at, at);
    }
    return { committed: false, reason: 'staging_timeout' };
  });
  // (a turn of the loop lets the build's own timer beat)
  const turn = setInterval(() => { silent = 0; }, 1);
  t.after(() => clearInterval(turn));
  const sleep = (ms) => {
    const { beat } = JSON.parse(fs.readFileSync(runnerFile(r.root, '5'), 'utf8'));
    if (beat !== last) silent = 0;
    last = beat;
    waited += ms;
    silent += ms;
    longest = Math.max(longest, silent);
  };
  const out = await resume(t, { ...r, deps: { ...r.deps, gsd, gitLock: { table: () => NOGIT, sleep, now: () => Date.now() + waited } } });
  assert.deepEqual([out.outcome, out.cards.map((q) => q.question)], ['done', []], r.lines.join('\n'));
  assert.ok(waited > RUNNER_STALE_MS, `${waited} ms waited`);
  assert.ok(longest < RUNNER_STALE_MS - RUNNER_BEAT_MS, `${longest} ms without a beat`);
});

// after the last slice there is no later progress commit to take the file along, and the close refuses to take the main branch in over it
test('the progress commit after the last slice was refused for a moment: the build step commits it at its end, nothing is left for the close to ask about', { timeout: 120000 }, async (t) => {
  const r = await rig({ script: { slices: { '05-01': { files: sliceFiles('a') } } } });
  let n = 0;
  const gsd = gsdOf(r, () => (++n < 3 ? { committed: false, reason: 'staging_timeout' } : null));
  const out = await resume(t, { ...r, deps: { ...r.deps, gsd } });
  assert.deepEqual([out.outcome, out.cards.map((q) => q.question)], ['done', []], r.lines.join('\n'));
  assert.ok(n >= 2, r.lines.join('\n'));
  assert.equal(r.git('status', '--porcelain', '--untracked-files=no'), '', r.lines.join('\n'));
  assert.match(r.git('show', 'HEAD:.planning/ROADMAP.md'), /progress 1/);
});

test('planning files of turbo\'s and GSD\'s own that cannot be committed block no merge; a change of somebody else still does', { timeout: 120000 }, async (t) => {
  const r = await rig({ plans: TWO });
  for (const f of ['.planning/STATE.md', '.planning/state.json']) r.write(f, '{}\n');
  r.commit('docs: state');
  built(r, '05-01', sliceFiles('a'));
  built(r, '05-02', sliceFiles('b'));
  // the project's own hook refuses every commit of the roadmap
  const hook = gitPath(r, 'hooks/pre-commit');
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, '#!/bin/sh\ngit diff --cached --name-only | grep -q ROADMAP.md && { echo "no roadmap" >&2; exit 1; }\nexit 0\n', { mode: 0o755 });
  r.write('.planning/STATE.md', '{"n":1}\n');
  r.write('.planning/state.json', '{"n":1}\n');
  const out = await resume(t, { ...r, deps: { ...r.deps, gsd: gsdOf(r) } });
  assert.deepEqual([out.outcome, out.cards.map((q) => q.question)], ['done', []], r.lines.join('\n'));
  assert.deepEqual(Object.values(slices(r)).map((s) => [s.state, s.tests]), [['merged', 'green'], ['merged', 'green']]);
  assert.match(fs.readFileSync(path.join(r.root, '.planning', 'ROADMAP.md'), 'utf8'), /progress 2/, 'what was written is still there');
  assert.match(r.git('status', '--porcelain', '--untracked-files=no'), /^ M \.planning\/ROADMAP\.md$/m);

  // one the slice changes too, and a file that is nobody's planning file: the merge waits, as before
  const o = await rig({ plans: TWO });
  const s = built(o, '05-01', { ...sliceFiles('a'), '.planning/ROADMAP.md': 'mine\n' });
  o.write('.planning/ROADMAP.md', 'theirs\n');
  const merge = (leave) => mergeSlice(o.root, { phase: '5', id: '05-01', path: s.wt, branch: s.branch }, { leave });
  assert.deepEqual([merge(['.planning/ROADMAP.md']).kind, fs.readFileSync(path.join(o.root, '.planning', 'ROADMAP.md'), 'utf8')], ['checkout', 'theirs\n']);
  o.git('checkout', '-q', '--', '.planning/ROADMAP.md');
  o.write('package.json', '{"name":"mine"}\n');
  assert.equal(merge(['.planning/ROADMAP.md']).reason, 'uncommitted changes in the phase checkout: package.json');
});

const QUESTION = 'Need you.\n## OWNER QUESTION\nQuestion: Which greeting should the bot use?\nContext: Two styles fit.\nOptions:\n1. Formal: Hello, Ann (recommended)\n2. Casual: Hi, Ann';
// The first two plans alone pass the check of the work plan: they cite every requirement and decision of the phase.
const PART = { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b', { reqs: ['DEMO-02'], decisions: ['D-02'] }) };
const WHOLE = { ...PART, '05-03': plan('05-03', 'c'), '05-04': plan('05-04', 'd') };
const planFiles = (plans) => Object.fromEntries(Object.entries(plans).map(([id, text]) => [`${REL}/${id}-PLAN.md`, text]));
const BUILT = Object.fromEntries(Object.keys(WHOLE).map((id, i) => [id, { files: sliceFiles('abcd'[i]) }]));
const slicers = (r) => r.f.calls().filter((c) => c.stdin.startsWith('You are the slicer') || c.argv.includes('--resume'));
const planned = (r) => r.git('show', '--format=', '--name-only', r.git('log', '-1', '--format=%H', '--grep=slice plans')).split('\n').filter(Boolean).map((f) => path.basename(f).slice(0, 5));
const endAt = (name) => (n) => {
  if (n === name) throw new Error('the run ends here');
};
const goesOn = (r, deps = {}) => assert.rejects(runBuild({ root: r.root, phase: '5', resume: true, deps: { ...r.deps, ...deps, checkpoint: endAt('step:slice') } }), /the run ends here/);

test('a build that ended while its slicer took the owner\'s answer: the answer goes to that session first, its first plans are not the whole plan', { timeout: 120000 }, async () => {
  const r = await buildRig({ script: { plans: planFiles(WHOLE), slices: BUILT, slicers: [{ answer: { result: QUESTION } }] } });
  // the plans that are done are written before it asks (roles/slicer.md); the run ends as the answer is on its way
  const deps = { ...r.deps, resumeSession: async () => { throw new Error('the run ends here'); }, checkpoint: (n) => {
    if (n !== 'owner:ask-1') return;
    for (const [f, text] of Object.entries(planFiles(PART))) r.write(f, text);
    answer(r.root, 'ask-1', 2);
  } };
  await assert.rejects(runBuild({ root: r.root, phase: '5', deps }), /the run ends here/);
  assert.equal(loadBuildState(runDir(r.root), '5').steps.slice.answering, 'ask-1');
  await goesOn(r);
  const calls = slicers(r);
  assert.equal(calls.length, 2, r.lines.join('\n'));
  assert.match(calls[1].stdin, /Casual: Hi, Ann/);
  assert.deepEqual(planned(r), Object.keys(WHOLE));
});

test('a build that ended in the middle of its slicer\'s work slices again: half a plan is never committed as the whole', { timeout: 120000 }, async () => {
  const r = await buildRig({ script: { plans: planFiles(WHOLE), slices: BUILT } });
  const deps = { ...r.deps, runSession: async (o) => {
    o.onStart({ sessionId: 'b4000000-0000-4000-8000-000000000099', pid: spawnSync(process.execPath, ['-e', '']).pid, transcript: null });
    for (const [f, text] of Object.entries(planFiles(PART))) r.write(f, text);
    throw new Error('the run ends here');
  } };
  await assert.rejects(runBuild({ root: r.root, phase: '5', deps }), /the run ends here/);
  await goesOn(r);
  assert.equal(slicers(r).length, 1, r.lines.join('\n'));
  assert.match(slicers(r)[0].stdin, /\nAn earlier session had this same job: it was ended when the build was stopped, without its answer\. /, '#69');
  assert.deepEqual(planned(r), Object.keys(WHOLE));
});

test('plans of a slicer session that had ended are taken by the next run as they are, no second session', { timeout: 120000 }, async () => {
  const r = await buildRig({ script: { plans: planFiles(WHOLE), slices: BUILT } });
  await assert.rejects(runBuild({ root: r.root, phase: '5', deps: { ...r.deps, lint: () => { throw new Error('the run ends here'); } } }), /the run ends here/);
  await goesOn(r, { lint: lintSlices });
  assert.equal(slicers(r).length, 1, r.lines.join('\n'));
  assert.deepEqual(planned(r), Object.keys(WHOLE));
});

test('after a restart of the computer a resumed build ends no process that has the pid of a session of the run before', { timeout: 180000 }, async (t) => {
  // a process of the user's that got the pid, and one that really is the session (its settings file on its command line)
  const run = (...args) => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', ...args], { stdio: 'ignore', windowsHide: true });
    t.after(() => child.kill());
    return child;
  };
  const left = async (child, { ago, settings = path.join(tmpDir('settings'), 'p5-fix-red.settings.json'), uptime = null, table }) => {
    const r = await rig();
    r.ctx.dead = false;
    const at = new Date(Date.now() - ago * 60000).toISOString();
    setStep(r.ctx.state, 'build', { session: { id: 'b4000000-0000-4000-8000-000000000077', role: 'fixer', key: '5-fix-red', pid: child.pid, at, settings, transcript: null, cwd: r.root } });
    built(r, '05-01', sliceFiles('a'), { fields: { pid: child.pid } });
    Object.assign(r.ctx.state.slices['05-01'].sessions, [{ id: 'b4000000-0000-4000-8000-000000000078', role: 'builder', at, settings }]);
    r.ctx.save();
    const saved = process.env.TURBO_UPTIME_SECONDS;
    if (uptime) process.env.TURBO_UPTIME_SECONDS = String(uptime);
    try {
      assert.equal((await resume(t, { ...r, deps: { ...r.deps, ...(table !== undefined ? { processTable: () => table } : {}) } })).outcome, 'done', r.lines.join('\n'));
    } finally {
      if (saved === undefined) delete process.env.TURBO_UPTIME_SECONDS;
      else process.env.TURBO_UPTIME_SECONDS = saved;
    }
    return r;
  };
  // the machine started five minutes ago, the record is ten minutes old: the boot alone tells (no process table)
  const stranger = run();
  let r = await left(stranger, { ago: 10, uptime: 300, table: null });
  assert.equal(pidAlive(stranger.pid), true, r.lines.join('\n'));
  if (process.platform === 'win32') {
    // a shutdown with fast startup: the uptime goes on, the command line tells
    r = await left(stranger, { ago: 10 });
    assert.equal(pidAlive(stranger.pid), true, r.lines.join('\n'));
  }
  const settings = path.join(tmpDir('settings'), 'p5-fix-red.settings.json');
  const own = run('--settings', settings);
  r = await left(own, { ago: 1, settings });
  assert.equal(pidAlive(own.pid), false, r.lines.join('\n'));
});

const blockedSummary = (id, needs) => summaryText({ phaseSlug: '05-demo', plan: id, status: 'blocked', check: 'FAILED' }).replace('## Task Commits', `Blocked: needs \`${needs}\` because the slice cannot pass without it\n\n## Task Commits`);
const resumes = (r) => r.f.calls().filter((c) => c.argv.includes('--resume'));

test('a build that ended before it took a blocked builder\'s word: the next run gives the slice its file by itself, no card', { timeout: 120000 }, async (t) => {
  const r = await rig({ script: { slices: { '05-01': { files: { ...sliceFiles('a'), 'src/more.js': 'module.exports = 1;\n' } } } } });
  built(r, '05-01', sliceFiles('a'), { summary: blockedSummary('05-01', 'src/more.js') });
  const out = await resume(t, r);
  assert.deepEqual([out.outcome, out.cards.map((q) => q.question)], ['done', []], r.lines.join('\n'));
  assert.match(fs.readFileSync(path.join(r.root, ...`${REL}/05-01-PLAN.md`.split('/')), 'utf8'), /^files_modified: \[.*src\/more\.js\]$/m);
  assert.deepEqual([slices(r)['05-01'].state, builders(r)], ['merged', 1]);
});

test('a build that ended before it told a builder what its slice lacks: the next run tells that session, no card', { timeout: 120000 }, async (t) => {
  const r = await rig();
  const id = 'b4000000-0000-4000-8000-000000000088';
  const { wt } = built(r, '05-01', sliceFiles('a'), { fields: { session: { id, role: 'builder' } } });
  Object.assign(r.ctx.state.slices['05-01'].sessions.at(-1), { key: '5-05-01', cwd: wt, effortKey: 'builder' });
  r.ctx.save();
  fs.writeFileSync(path.join(wt, 'src', 'left.js'), 'module.exports = 2;\n');
  // that session commits what it left
  const deps = { ...r.deps, resumeSession: async (sid, text, o) => {
    execFileSync('git', ['add', '-A'], { cwd: o.cwd });
    execFileSync('git', ['commit', '-q', '-m', 'feat(05-01): the rest'], { cwd: o.cwd });
    r.lines.push(`told ${sid}: ${text}`);
    return { sessionId: sid, result: 'done', exitCode: 0, isError: false, usage: {} };
  } };
  const out = await resume(t, { ...r, deps });
  assert.deepEqual([out.outcome, out.cards.map((q) => q.question)], ['done', []], r.lines.join('\n'));
  assert.ok(r.lines.some((l) => l.startsWith(`told ${id}: The merge found: uncommitted files in the worktree of slice 05-01: src/left.js.`)), r.lines.join('\n'));
  assert.deepEqual([slices(r)['05-01'].state, builders(r), resumes(r).length], ['merged', 0, 0]);
  assert.ok(fs.existsSync(path.join(r.root, 'src', 'left.js')));
});

test('planning files the build had written and not committed when it ended are committed; another change beside them is asked about', { timeout: 120000 }, async (t) => {
  const left = async (more = () => {}) => {
    const r = await rig({ plans: { ...ONE, '05-02': plan('05-02', 'b') }, script: { slices: { '05-02': { files: sliceFiles('b') } } } });
    built(r, '05-01', sliceFiles('a'));
    fs.appendFileSync(path.join(r.root, '.planning', 'ROADMAP.md'), '\n<!-- 1 of 2 plans done -->\n');
    const file = path.join(r.root, ...`${REL}/05-02-PLAN.md`.split('/'));
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('test/b.test.js]', 'test/b.test.js, src/more.js]'));
    more(r);
    return r;
  };
  const r = await left();
  const out = await resume(t, r);
  assert.deepEqual([out.outcome, out.cards.map((q) => q.question)], ['done', []], r.lines.join('\n'));
  assert.deepEqual(Object.values(slices(r)).map((s) => s.state), ['merged', 'merged']);
  assert.match(r.git('show', 'HEAD:.planning/ROADMAP.md'), /1 of 2 plans done/);
  assert.match(r.git('show', `HEAD:${REL}/05-02-PLAN.md`), /src\/more\.js\]/);

  const o = await left((x) => x.write('package.json', '{"name":"mine"}\n'));
  const res = await resume(t, o);
  assert.equal(res.outcome, 'failed');
  assert.match(res.cards[0]?.question ?? '', /cannot be merged/);
  assert.match(o.git('status', '--porcelain'), /^ M \.planning\/ROADMAP\.md$/m, 'nothing is committed beside it');
});

test('a card that is in no file any more is asked again, never waited for without end', { timeout: 60000 }, async (t) => {
  const r = await rig();
  const s = r.ctx.state;
  r.ctx.dead = false;
  setSlice(s, '05-01', 'dispatched', {});
  setSlice(s, '05-01', 'running', {});
  setSlice(s, '05-01', 'failed', { reason: 'the builder timed out' });
  s.slices['05-01'].halt = { kind: 'slice', question: 'ask-7' };
  r.ctx.save();
  const out = await resume(t, r);
  assert.equal(out.outcome, 'failed');
  assert.match(out.cards[0]?.question ?? '', /one part of the work did not get built/);
  assert.ok(r.lines.some((l) => /card ask-7 \(slice 05-01\) is in no file any more: it is asked again/.test(l)), r.lines.join('\n'));
});

test('a gap round whose plans were committed when the build ended is taken as it is, no second slicer for the same gaps', { timeout: 60000 }, async (t) => {
  const r = await rig();
  r.write(`${REL}/05-01-SUMMARY.md`, summaryText({ phaseSlug: '05-demo', plan: '05-01' }));
  r.write(`${REL}/05-02-PLAN.md`, compactPlan({ id: '05-02', files: ['src/b.js'], reqs: ['DEMO-02'], decisions: ['D-02'] }));
  r.write(`${REL}/05-02-SUMMARY.md`, summaryText({ phaseSlug: '05-demo', plan: '05-02' }));
  r.write(`${REL}/05-VERIFICATION.md`, '---\nphase: 05-demo\nstatus: gaps_found\ngaps:\n  - truth: "the size limit holds"\n    status: failed\n---\n');
  r.write(`${REL}/05-03-PLAN.md`, compactPlan({ id: '05-03', files: ['src/c.js'], extra: ['gap_closure: true'] }));
  r.commit('docs(phase-5): gap slices (round 1)');
  const ctx = await openBuild(r.root, '5', { resume: true, deps: r.deps });
  t.after(() => ctx.release());
  setStep(ctx.state, 'verify', { state: 'running', phase: 'slice', gapRound: 1, findingsPath: `${REL}/05-VERIFICATION.md`, wrote: '5-slice-r1', session: { id: 'b4000000-0000-4000-8000-000000000066', role: 'slicer', key: '5-slice-r1', pid: null, cwd: r.root } });
  assert.equal(await runStep(ctx, 'verify'), 'gap', r.lines.join('\n'));
  assert.deepEqual([slicers(r).length, ctx.state.round, Object.keys(ctx.state.slices)], [0, 1, ['05-03']]);
});
