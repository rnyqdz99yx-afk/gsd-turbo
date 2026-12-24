import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildRig, claudeHome, sliceFiles, summaryText } from './helpers/build-fake.mjs';
import { compactPlan } from './helpers/slices.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { adoptRound, openBuild, runBuild, runStep, setStep } from '../lib/build.mjs';
import { readQuestions } from '../lib/questions.mjs';
import { writeOwnerStop } from '../lib/autostart.mjs';
import { loadBuildState, runBaseTests } from '../lib/build-queue.mjs';
import { runDir } from '../lib/paths.mjs';

// The builder seats while merges are tested (#62, reported on 0.13.1: five seats, three slices finished at once; for their
// three merges and test runs two builders worked, and five slices whose only predecessor was tested long before stood ready).
const H = claudeHome();
after(() => H.restore());
const REL = '.planning/phases/05-demo';
const plan = (id, name, o = {}) => compactPlan({ id, files: [`src/${name}.js`, `test/${name}.test.js`], ...o });
const LIMIT = { timeout: 180000 };

// A build in its build step with these plans; every builder session with its slice, start and end (ms) in r.sessions, the
// fixers' in r.fixers. onEnd(id), onStart(id): called as a builder's session ends or begins.
async function rig(t, { plans, slices, config = {}, script = {}, before = null, onStart = () => {}, onEnd = () => {} }) {
  const r = await buildRig({ project: { config }, script: { slices, ...script } });
  const sessions = [];
  const fixers = [];
  const { runSession } = r.deps;
  r.deps.runSession = async (o) => {
    const one = { id: path.basename(o.cwd), at: Date.now(), end: null };
    (o.role === 'builder' ? sessions : fixers).push(one);
    if (o.role === 'builder') onStart(one.id);
    try {
      return await runSession(o);
    } finally {
      one.end = Date.now();
      if (o.role === 'builder') onEnd(one.id);
    }
  };
  for (const [id, text] of Object.entries(plans)) r.write(`${REL}/${id}-PLAN.md`, text);
  if (before) before(r);
  r.commit('docs: plans');
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => ctx.release());
  ctx.state.base = r.git('rev-parse', 'HEAD');
  adoptRound(ctx, { round: 0 });
  for (const s of ['begin', 'discuss', 'research', 'slice']) setStep(ctx.state, s, { state: 'done' });
  setStep(ctx.state, 'build', { state: 'running' });
  ctx.save();
  return { ...r, ctx, sessions, fixers };
}
// A slice whose own test waits until `file` is there (then it is as fast as any), at most cap ms: <file>.capped tells it gave
// up. So the tests after its merge run as long as the test needs them to.
const slowTest = (name, file, { value = 1, expect = 1, cap = 15000 } = {}) => ({
  [`src/${name}.js`]: `module.exports = () => ${value};\n`,
  [`test/${name}.test.js`]: [
    "const test = require('node:test');", "const assert = require('node:assert');", "const fs = require('node:fs');", `const file = ${JSON.stringify(file)};`,
    `test('${name}', async () => {`, `  const until = Date.now() + ${cap};`,
    '  while (!fs.existsSync(file) && Date.now() < until) await new Promise((ok) => setTimeout(ok, 30));',
    "  if (!fs.existsSync(file)) fs.writeFileSync(`${file}.capped`, '');", `  assert.equal(require('../src/${name}.js')(), ${expect});`, '});', '',
  ].join('\n'),
});
// One builder until slice <id> is merged, two from then on: the ready slices wait for a seat, and have one while that merge is
// tested. at(): called at that merge
function secondSeatAt(r, id, at = () => {}) {
  r.ctx.settings.maxBuilders = 1;
  r.ctx.deps.checkpoint = (n) => {
    if (n !== `merged:${id}`) return;
    r.ctx.settings.maxBuilders = 2;
    at();
  };
}
const mark = (name) => path.join(tmpDir('mark'), name);
const put = (file) => fs.writeFileSync(file, '');
const capped = (file) => fs.existsSync(`${file}.capped`);
const holds = (r, commit, sha) => {
  try {
    r.git('merge-base', '--is-ancestor', commit, sha);
    return true;
  } catch {
    return false;
  }
};
const times = (r, id) => r.sessions.filter((s) => s.id === id).length;
const allGreen = (r) => Object.values(r.ctx.state.slices).every((s) => (s.state === 'merged' && s.tests === 'green') || s.state === 'done-before');
// slice <id> built in the phase before this build: its files and its SUMMARY are in the base
const doneBefore = (id, name) => (r) => {
  for (const [f, text] of Object.entries(sliceFiles(name))) r.write(f, text);
  r.write(`${REL}/${id}-SUMMARY.md`, summaryText({ phaseSlug: '05-demo', plan: id }));
};
function every(t, fn) {
  const timer = setInterval(() => {
    try {
      if (fn()) clearInterval(timer);
    } catch { /* a file being written: again */ }
  }, 15);
  t.after(() => clearInterval(timer));
}

test('#62: after a green merge the slices it made ready start before the next finished slice is merged', LIMIT, async (t) => {
  const merged = mark('merged-01');
  const ended = mark('ended');
  const left = new Set(['05-02', '05-03']);
  const r = await rig(t, {
    plans: { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b'), '05-03': plan('05-03', 'c'), '05-04': plan('05-04', 'd', { deps: ['05-02'] }), '05-05': plan('05-05', 'e', { deps: ['05-03'] }) },
    config: { build: { max_builders: 3 } },
    // 05-02 and 05-03 end while the merge of 05-01 is tested: both stand in the merge queue
    slices: { '05-01': { files: slowTest('a', ended) }, '05-02': { files: sliceFiles('b'), waitFor: merged }, '05-03': { files: sliceFiles('c'), waitFor: merged }, '05-04': { files: sliceFiles('d') }, '05-05': { files: sliceFiles('e') } },
    onEnd: (id) => left.delete(id) && !left.size && put(ended),
  });
  r.ctx.deps.checkpoint = (n) => n === 'merged:05-01' && put(merged);
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  const s = r.ctx.state.slices;
  assert.ok(allGreen(r) && !capped(ended), JSON.stringify(s));
  const [first, second] = ['05-02', '05-03'].sort((a, b) => s[a].at.merged.localeCompare(s[b].at.merged));
  const next = first === '05-02' ? '05-04' : '05-05';
  assert.ok(holds(r, s[first].merge, s[next].base), `${next} starts from the tested merge it needs`);
  assert.equal(holds(r, s[second].merge, s[next].base), false, `${next} started before ${second} was merged`);
});

test('#62: while a merge is tested the slices that need nothing of it start from the last tested commit; the ones that need it wait', LIMIT, async (t) => {
  const started = mark('started-03');
  const r = await rig(t, {
    plans: { '05-01': plan('05-01', 'p'), '05-02': plan('05-02', 'a'), '05-03': plan('05-03', 'b', { deps: ['05-01'] }), '05-04': plan('05-04', 'c', { deps: ['05-02'] }) },
    before: doneBefore('05-01', 'p'),
    slices: { '05-02': { files: slowTest('a', started) }, '05-03': { files: sliceFiles('b') }, '05-04': { files: sliceFiles('c') } },
    onStart: (id) => id === '05-03' && put(started),
  });
  // the longest chain first: 05-02 (05-04 waits for it), then 05-03
  let before = null;
  secondSeatAt(r, '05-02', () => {
    before = r.git('rev-parse', 'HEAD^1');
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  const s = r.ctx.state.slices;
  assert.equal(capped(started), false, '05-03 was built while the merge of 05-02 was tested');
  assert.equal(s['05-03'].base, before, 'from the commit before the merge under test');
  assert.equal(holds(r, s['05-02'].merge, s['05-03'].base), false);
  assert.ok(holds(r, s['05-02'].merge, s['05-04'].base), '05-04 needs 05-02: only once its merge was tested');
  assert.ok(allGreen(r), JSON.stringify(s));
  assert.deepEqual(['05-02', '05-03', '05-04'].map((id) => times(r, id)), [1, 1, 1]);
  assert.ok(r.lines.some((l) => /dispatch 05-03 \(from [0-9a-f]{7}, the last tested commit: the merge of 05-02 is still tested\)/.test(l)), r.lines.join('\n'));
});

test('#62: the merge under test turns red: the slice that started meanwhile goes on from its tested commit, nothing new starts, one fixer once it is done', LIMIT, async (t) => {
  const started = mark('started-02');
  const red = mark('red');
  const r = await rig(t, {
    plans: { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b'), '05-03': plan('05-03', 'c', { deps: ['05-01'] }) },
    slices: {
      '05-01': { files: slowTest('a', started, { value: 1, expect: 2 }) },
      // builds on until the red is known
      '05-02': { files: sliceFiles('b'), waitFor: red },
      '05-03': { files: sliceFiles('c') },
    },
    script: { fixes: [{ files: { 'src/a.js': 'module.exports = () => 2;\n' }, message: 'fix(05): the red test', result: 'fixed' }] },
    onStart: (id) => id === '05-02' && put(started),
  });
  secondSeatAt(r, '05-01');
  let third = null;
  every(t, () => {
    if (!r.ctx.state.red) return false;
    third ??= r.ctx.state.slices['05-03'].state;
    put(red);
    return true;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  const s = r.ctx.state.slices;
  assert.deepEqual([capped(started), capped(red)], [false, false], '05-02 was at work while 05-01 was tested, and still when its red was known');
  assert.equal(holds(r, s['05-01'].merge, s['05-02'].base), false, 'never from the red merge');
  assert.equal(third, 'waiting', 'nothing new starts on a red');
  assert.equal(r.fixers.length, 1);
  assert.ok(r.fixers[0].at >= r.sessions.find((x) => x.id === '05-02').end, 'the fixer works alone');
  assert.ok(holds(r, r.git('rev-parse', `${s['05-02'].merge}^1`), 'HEAD') && r.git('log', '--format=%s', `${s['05-02'].merge}^1`).includes('fix(05): the red test'), '05-02 is merged onto the repaired branch');
  assert.ok(holds(r, s['05-01'].merge, s['05-03'].base));
  assert.deepEqual([allGreen(r), readQuestions(r.root, '5'), ['05-01', '05-02', '05-03'].map((id) => times(r, id))], [true, [], [1, 1, 1]]);
});

// The build ends while the tests after 05-01's merge run and 05-02, started meanwhile, is at work (done: has finished); the next
// run takes over. -> the rig, with s: the slices after it
async function cutShort(t, { done }) {
  const never = mark('never');
  const slices = { '05-01': { files: slowTest('a', never, { cap: 6000 }) }, '05-02': { files: sliceFiles('b'), ...(done ? {} : { firstDelayMs: 60000 }) } };
  let ended = false;
  const r = await rig(t, { plans: { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b') }, slices, onEnd: (id) => (ended ||= id === '05-02') });
  secondSeatAt(r, '05-01');
  const { sleep } = r.ctx.deps;
  let cut = null;
  r.ctx.deps.sleep = async (ms) => {
    const s = r.ctx.state.slices;
    if (s['05-01'].state === 'merged' && s['05-01'].tests === null && (done ? ended : s['05-02'].pid)) {
      cut = structuredClone(s);
      throw new Error('the machine went off');
    }
    return sleep(ms);
  };
  await assert.rejects(runStep(r.ctx, 'build'), /the machine went off/, 'it was cut while 05-02 was at work beside the tests of 05-01');
  r.ctx.release();
  assert.equal(holds(r, cut['05-01'].merge, cut['05-02'].base), false);
  put(never);
  const deps = { ...r.deps, checkpoint: (n) => {
    if (n === 'step:build') throw new Error('the build step is done');
  } };
  await assert.rejects(runBuild({ root: r.root, phase: '5', resume: true, deps }), /the build step is done/);
  return { ...r, s: loadBuildState(runDir(r.root), '5').slices };
}

test('#62: a build that ended while a slice was built beside a merge\'s tests: the next run tests that merge, then builds the slice again from it', LIMIT, async (t) => {
  const r = await cutShort(t, { done: false });
  assert.deepEqual([r.s['05-01'].state, r.s['05-01'].tests, r.s['05-02'].state, r.s['05-02'].tests], ['merged', 'green', 'merged', 'green'], r.lines.join('\n'));
  assert.deepEqual([times(r, '05-01'), times(r, '05-02')], [1, 2], 'its first builder was ended with the build');
  assert.ok(holds(r, r.s['05-01'].merge, r.s['05-02'].base), 'the next run knows no older tested commit');
  assert.equal(Number(r.git('rev-list', '--merges', '--count', 'HEAD')), 2);
  assert.deepEqual(readQuestions(r.root, '5'), []);
});

test('#62: the same with the slice finished beside the tests: it is merged, never built twice', LIMIT, async (t) => {
  const r = await cutShort(t, { done: true });
  assert.deepEqual([r.s['05-01'].state, r.s['05-01'].tests, r.s['05-02'].state, r.s['05-02'].tests], ['merged', 'green', 'merged', 'green'], r.lines.join('\n'));
  assert.deepEqual([times(r, '05-01'), times(r, '05-02')], [1, 1]);
  assert.equal(Number(r.git('rev-list', '--merges', '--count', 'HEAD')), 2);
  assert.deepEqual(readQuestions(r.root, '5'), []);
});

test('#62: a slice waits for the end of the tests when the last tested commit lacks something of it, or none is known', { timeout: 400000 }, async (t) => {
  // the merge under test takes a second; 05-02 is ready and has a seat all the while
  const slow = (more = {}) => ({ ...slowTest('a', mark('none'), { cap: 1000 }), ...more });
  const run = async ({ files = slow(), merged = () => {}, ended = () => {}, first = null, one = false, outcome = 'done' }) => {
    const r = await rig(t, { onEnd: (id) => id === '05-01' && ended(r), plans: { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b') }, slices: { '05-01': { files }, '05-02': { files: sliceFiles('b') } } });
    first?.(r);
    secondSeatAt(r, '05-01', () => {
      if (one) r.ctx.settings.maxBuilders = 1;
      merged(r);
    });
    assert.equal(await runStep(r.ctx, 'build'), outcome, r.lines.join('\n'));
    assert.ok(!r.lines.some((l) => /dispatch 05-02 \(from/.test(l)), r.lines.join('\n'));
    return { r, s: r.ctx.state.slices };
  };
  // its worktree links the packages of the phase's checkout, which are the merged lockfile's now
  const lock = await run({ files: slow({ 'package-lock.json': '{}\n' }) });
  assert.ok(holds(lock.r, lock.s['05-01'].merge, lock.s['05-02'].base), 'a lockfile');
  // its plan changed on the branch since: the older commit has the old one
  let changed = null;
  const other = await run({ merged: (r) => {
    r.write(`${REL}/05-02-PLAN.md`, plan('05-02', 'b', { files: ['src/b.js', 'test/b.test.js', 'src/more.js'] }));
    changed = r.commit('docs: 05-02 takes src/more.js');
  } });
  assert.ok(holds(other.r, changed, other.s['05-02'].base), 'its own plan');
  // it waited for a file: it takes it in a commit on the phase branch, never under a running test
  const waited = await run({ first: (r) => Object.assign(r.ctx.state.slices['05-02'], { waitsFor: ['05-00'], notTaken: [{ path: 'src/more.js', why: 'part', parts: ['05-00'] }] }) });
  assert.ok(holds(waited.r, waited.s['05-01'].merge, waited.s['05-02'].base) && waited.r.lines.some((l) => /it takes src\/more\.js/.test(l)), 'a file it waited for');
  // merged already when this run came to it (a git that lost its lock after the commit): the branch before that merge was not
  // read, and its HEAD holds the merge under test
  const already = await run({ ended: (r) => r.git('merge', '-q', '--no-ff', '-m', 'chore(phase-5): merge slice 05-01', 'turbo-build/05-01') });
  assert.equal(allGreen(already.r), true, 'merged already');
  // build.max_builders 1: the builder and the tests take turns, as before
  const one = await run({ one: true });
  assert.ok(holds(one.r, one.s['05-01'].merge, one.s['05-02'].base), 'one seat');
  // the owner's stop, written while the merge is tested (#13)
  const stop = await run({ merged: (r) => writeOwnerStop(r.root), outcome: 'paused' });
  assert.deepEqual([stop.s['05-01'].tests, stop.s['05-02'].state, times(stop.r, '05-02')], ['green', 'waiting', 0]);
});

test('#62: with two merges whose tests have no result yet a slice starts from the commit before both', LIMIT, async (t) => {
  const merged = mark('merged-01');
  const started = mark('started-03');
  const r = await rig(t, {
    plans: { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b'), '05-03': plan('05-03', 'c') },
    config: { build: { max_builders: 2 } },
    slices: { '05-01': { files: sliceFiles('a') }, '05-02': { files: slowTest('b', started), waitFor: merged }, '05-03': { files: sliceFiles('c') } },
    onStart: (id) => id === '05-03' && put(started),
  });
  // the packages are gone once 05-01 is merged: the install waits for 05-02's builder, 05-01 stays untested, and nothing starts
  fs.writeFileSync(path.join(r.root, '.git', 'turbo-deps.json'), '{"v":1,"entries":{}}');
  const s = r.ctx.state.slices;
  let installed = false;
  Object.assign(r.ctx.deps, {
    depsPlan: () => [{ dir: '', sha256: 'one', ...(s['05-01'].state === 'merged' && !installed ? { action: 'install', gone: true } : { action: 'unchanged' }) }],
    ensureDeps: () => {
      installed = true;
      return [{ dir: '', action: 'installed' }];
    },
    checkpoint: (n) => n === 'merged:05-01' && put(merged),
  });
  const base = r.git('rev-parse', 'HEAD');
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.deepEqual([allGreen(r), capped(started), installed], [true, false, true], r.lines.join('\n'));
  assert.equal(s['05-03'].base, base);
});

test('#62: an error nothing expected in a start beside the tests ends the build once the tests are over, and the log has both, the error and what the tests came to', LIMIT, async (t) => {
  // red: the tests after 05-01 come out so; broken: they cannot even run
  const run = async ({ red = false, broken = false }) => {
    const none = mark('none');
    const r = await rig(t, {
      plans: { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b') },
      slices: { '05-01': { files: slowTest('a', none, { cap: 2000, ...(red ? { value: 1, expect: 2 } : {}) }) }, '05-02': { files: sliceFiles('b') } },
    });
    secondSeatAt(r, '05-01', () => {
      if (!broken) return;
      r.ctx.runDir = path.join(tmpDir('file'), 'no-folder');
      put(r.ctx.runDir);
    });
    const { save } = r.ctx;
    r.ctx.save = () => {
      if (r.ctx.state.slices['05-02'].state === 'dispatched') throw new Error('EPERM: the state cannot be written');
      save();
    };
    await assert.rejects(runStep(r.ctx, 'build'), /EPERM: the state cannot be written/);
    assert.equal(r.ctx.state.slices['05-01'].tests, null, 'the next run tests that merge again');
    return { over: capped(none), said: r.lines.map((l) => l.replace(/^\S+ phase 5 build: /, '')).filter((l) => /beside the tests|the tests after/.test(l)) };
  };
  const start = 'warn: a slice could not be started beside the tests after 05-01 (EPERM: the state cannot be written): the build ends with that error once they are over';
  const again = 'that merge is tested again when the build goes on';
  assert.deepEqual(await run({ red: true }), { over: true, said: [start, `the tests after 05-01 ended red (test/a.test.js > a); ${again}`] });
  assert.deepEqual(await run({}), { over: true, said: [start, `the tests after 05-01 ended green; ${again}`] });
  const { over, said } = await run({ broken: true });
  assert.deepEqual([over, said[0], said.length], [false, start, 2]);
  assert.match(said[1], /^the tests after 05-01 ended with an error \(.+\); that merge is tested again when the build goes on$/);
});

// A builder's own npm ci empties the packages (through the link of its worktree) while the phase base's tests run for the first red
// merge: that run is no base, and the install waits for the builder. The merge counts green, so no other test run comes to look
// at the packages again.
test('packages that were gone during the base run of a merge that counts green hold no start for good, whatever becomes of the builder at work', LIMIT, async (t) => {
  const green = mark('counts-green');
  const r = await rig(t, {
    plans: { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b'), '05-03': plan('05-03', 'c', { deps: ['05-01'] }) },
    config: { build: { max_builders: 2 } },
    before: (x) => x.write('test/old.test.js', "require('node:test')('old red', () => { throw new Error('always'); });\n"),
    // 05-02 ends with an error once 05-01 counts green: nothing is at work then, and nothing waits for its tests
    slices: { '05-01': { files: sliceFiles('a') }, '05-02': { files: sliceFiles('b'), waitFor: green, waitCapMs: 90000, fail: 1 }, '05-03': { files: sliceFiles('c') } },
  });
  fs.writeFileSync(path.join(r.root, '.git', 'turbo-deps.json'), '{"v":1,"entries":{}}');
  let gone = false;
  let installs = 0;
  let bases = 0;
  Object.assign(r.ctx.deps, {
    depsPlan: () => [{ dir: '', sha256: 'one', ...(gone ? { action: 'install', gone } : { action: 'unchanged' }) }],
    ensureDeps: () => {
      installs += 1;
      gone = false;
      return [{ dir: '', action: 'installed' }];
    },
    baseTests: (...a) => {
      bases += 1;
      if (bases > 1) return runBaseTests(...a);
      gone = true;
      const log = path.join(tmpDir('base'), 'base.log');
      fs.writeFileSync(log, "✖ old red (1ms)\n  Error: Cannot find module 'express'\n");
      return { green: false, code: 1, log, tests: ['old red'], whole: null, signs: {}, line: 'old red', timedOut: null };
    },
  });
  every(t, () => r.lines.some((l) => /the merge counts green/.test(l)) && (put(green), true));
  // (held for good, the build only waits: with no session and no test run for a while, the next wait ends it)
  const { sleep } = r.ctx.deps;
  let idle = 0;
  r.ctx.deps.sleep = (ms) => {
    const busy = r.sessions.some((x) => !x.end) || Object.values(r.ctx.state.slices).some((x) => x.state === 'merged' && !x.tests);
    idle = busy ? 0 : idle + 1;
    if (idle > 250) throw new Error('nothing is at work and nothing starts');
    return sleep(ms);
  };
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.lines.join('\n'));
  assert.deepEqual([allGreen(r), bases, installs, capped(green)], [true, 2, 1, false], r.lines.join('\n'));
  assert.deepEqual(['05-01', '05-02', '05-03'].map((id) => times(r, id)), [1, 2, 1]);
  assert.deepEqual(readQuestions(r.root, '5'), []);
});

test('#62: a start beside the tests that fails is no failed try of the slice: it starts the usual way after them', LIMIT, async (t) => {
  const r = await rig(t, {
    plans: { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b') },
    slices: { '05-01': { files: slowTest('a', mark('none'), { cap: 1500 }) }, '05-02': { files: sliceFiles('b') } },
  });
  secondSeatAt(r, '05-01', () => r.git('branch', 'turbo-build/05-02'));
  every(t, () => {
    if (!r.lines.some((l) => /slice 05-02 could not start beside the tests after 05-01/.test(l))) return false;
    r.git('branch', '-D', 'turbo-build/05-02');
    return true;
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  const s = r.ctx.state.slices['05-02'];
  assert.deepEqual([s.state, s.tests, s.retries, times(r, '05-02')], ['merged', 'green', 0, 1], r.lines.join('\n'));
  assert.ok(holds(r, r.ctx.state.slices['05-01'].merge, s.base));
  assert.equal(r.lines.filter((l) => /could not start beside/.test(l)).length, 1);
});

// How long a seat stood empty with a slice ready for it, from the first merge on, in seconds: the integral of min(free seats,
// ready slices not started) over the time.
function emptySeats(r, { seats, ready, from }) {
  const start = Object.fromEntries(ready.map((id) => [id, r.sessions.find((s) => s.id === id).at]));
  const to = Math.max(...Object.values(start));
  const points = [...new Set([from, to, ...r.sessions.flatMap((s) => [s.at, s.end])])].filter((x) => x >= from && x <= to).sort((a, b) => a - b);
  let sum = 0;
  for (let i = 1; i < points.length; i++) {
    const at = (points[i - 1] + points[i]) / 2;
    const working = r.sessions.filter((s) => s.at <= at && s.end > at).length;
    sum += Math.min(Math.max(0, seats - working), ready.filter((id) => start[id] > at).length) * (points[i] - points[i - 1]);
  }
  return { empty: sum / 1000, span: (to - from) / 1000, most: Math.max(...points.map((p) => r.sessions.filter((s) => s.at <= p && s.end > p).length)) };
}

test('#62: five seats, three slices finished at once, two at work, five ready: the ready ones do not wait for the three merges', LIMIT, async (t) => {
  const TEST_MS = 3000;
  const all = mark('all-started');
  const ready = ['05-07', '05-08', '05-09', '05-10', '05-11'];
  const finished = ['05-02', '05-03', '05-04'];
  const slow = (name) => slowTest(name, mark('none'), { cap: TEST_MS });
  const ids = Object.fromEntries(['p', 'a', 'b', 'c', 'x', 'y', 'q', 'r', 's', 'u', 'v'].map((n, i) => [`05-${String(i + 1).padStart(2, '0')}`, n]));
  const started = new Set();
  let from = null;
  const r = await rig(t, {
    plans: Object.fromEntries(Object.entries(ids).map(([id, n]) => [id, plan(id, n, ready.includes(id) ? { deps: ['05-01'] } : {})])),
    config: { build: { max_builders: 5, max_sessions: 12 } },
    before: doneBefore('05-01', 'p'),
    slices: {
      ...Object.fromEntries(finished.map((id) => [id, { files: slow(ids[id]) }])),
      '05-05': { files: sliceFiles('x'), waitFor: all, waitCapMs: 90000 },
      '05-06': { files: sliceFiles('y'), waitFor: all, waitCapMs: 90000 },
      ...Object.fromEntries(ready.map((id) => [id, { files: sliceFiles(ids[id]), delayMs: 500 }])),
    },
    onStart: (id) => {
      if (ready.includes(id) && started.add(id).size === ready.length) put(all);
    },
  });
  r.ctx.deps.checkpoint = (n) => {
    if (n.startsWith('merged:')) from ??= Date.now();
  };
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  assert.ok(allGreen(r), JSON.stringify(r.ctx.state.slices));
  const m = emptySeats(r, { seats: 5, ready, from });
  t.diagnostic(`empty seat time ${m.empty.toFixed(1)} s over ${m.span.toFixed(1)} s from the first merge to the last start (${TEST_MS / 1000} s of tests per merge), at most ${m.most} builders at once`);
  assert.ok(m.most <= 5, `${m.most} builders at once`);
  // (before: all five after the three merges and their tests; measured then 57 s of empty seats in 23 s, now 3 s in 4 s)
  const s = r.ctx.state.slices;
  const last = finished.reduce((a, b) => (s[a].at.merged > s[b].at.merged ? a : b));
  assert.deepEqual(ready.filter((id) => holds(r, s[last].merge, s[id].base)), [], 'started after the last of the three merges');
  assert.deepEqual(Object.keys(ids).slice(1).filter((id) => times(r, id) !== 1), []);
});
