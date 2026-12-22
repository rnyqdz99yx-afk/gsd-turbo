import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { buildRig, claudeHome } from './helpers/build-fake.mjs';
import { compactPlan } from './helpers/slices.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { adoptRound, openBuild, refreshLists, runBuild, runStep, setStep } from '../lib/build.mjs';
import { loadBuildState } from '../lib/build-queue.mjs';
import { processAlive } from '../lib/merge-lock.mjs';
import { runDir, slotRecordFile } from '../lib/paths.mjs';
import { readQuestions } from '../lib/questions.mjs';
import { answerQuestion } from '../lib/answers.mjs';

// test.lists on the build path: a test that compares the tree with a pinned list goes red when a slice adds a file and
// nobody updates the list. turbo refreshes it itself; whatever that does not mend goes the usual way, with no card for
// the list's own files.

const H = claudeHome();
after(() => H.restore());
const REL = '.planning/phases/05-demo';
const LIST = 'test/fixtures/sources.json';
const PIN = `require('fs').writeFileSync('${LIST}', JSON.stringify(require('fs').readdirSync('src').sort(), null, 2) + '\\n');\n`;
const LIST_TEST = `const test = require('node:test');\nconst assert = require('node:assert');\nconst fs = require('fs');\nconst path = require('path');\ntest('every source is listed', () => assert.deepEqual(fs.readdirSync(path.join(__dirname, '..', 'src')).sort(), JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'sources.json'), 'utf8'))));\n`;
const LISTS = [{ tests: ['test/sources.test.js'], files: [LIST], refresh: 'node tools/pin.cjs' }];
const spec = (name, expect) => `const test = require('node:test');\nconst assert = require('node:assert');\ntest('${name}', () => assert.equal(require('../src/${name}.js')(), ${expect}));\n`;
const files = (name, { value = 1, expect = 1 } = {}) => ({ [`src/${name}.js`]: `module.exports = () => ${value};\n`, [`test/${name}.test.js`]: spec(name, expect) });
const plan = (id, name, o = {}) => compactPlan({ id, files: [`src/${name}.js`, `test/${name}.test.js`], ...o });
const listOf = (...names) => `${JSON.stringify(names.map((n) => `${n}.js`), null, 2)}\n`;
const ONE = { '05-01': plan('05-01', 'a') };
const TWO = { ...ONE, '05-02': plan('05-02', 'b', { reqs: ['DEMO-02'] }) };

// The first card that opens, answered Stop here: a build that asks where it should not ends, and its test says so.
function stopAtCard(t, root) {
  const seen = { q: null };
  const timer = setInterval(() => {
    const q = seen.q ? null : readQuestions(root, '5').find((x) => x.state === 'open');
    if (!q) return;
    seen.q = q;
    answerQuestion({ root, phase: '5', id: q.id, option: q.options.findIndex((o) => String(o.label ?? o).startsWith('Stop here')) + 1, by: 'pane', laneRunning: true });
  }, 15);
  t.after(() => clearInterval(timer));
  return seen;
}

// A build project whose tests pin src/ in LIST, its plans committed and adopted; pin: what tools/pin.cjs does; before: more
// files the phase starts from.
async function rig(t, { plans = ONE, slices, lists = LISTS, pin = PIN, script = {}, deps = {}, before = {} }) {
  const r = await buildRig({ project: { config: { test: { full: 'node --test', ...(lists ? { lists } : {}) } } }, script: { slices, ...script }, deps });
  r.write('src/base.js', 'module.exports = 0;\n');
  r.write(LIST, listOf('base'));
  r.write('test/sources.test.js', LIST_TEST);
  r.write('tools/pin.cjs', pin);
  for (const [f, text] of Object.entries(before)) r.write(f, text);
  for (const [id, text] of Object.entries(plans)) r.write(`${REL}/${id}-PLAN.md`, text);
  r.commit('docs: plans');
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => ctx.release());
  ctx.state.base = r.git('rev-parse', 'HEAD');
  adoptRound(ctx, { round: 0 });
  return { ...r, ctx, card: stopAtCard(t, r.root), list: () => JSON.parse(fs.readFileSync(path.join(r.root, ...LIST.split('/')), 'utf8')), log: () => r.lines.join('\n') };
}
const fixers = (r) => r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer'));
const chores = (r) => r.git('log', '--first-parent', '--no-merges', '--format=%s', `${r.ctx.state.base}..HEAD`).split('\n').filter((s) => s.startsWith('chore('));
const dirty = (r) => r.git('status', '--porcelain', '--untracked-files=all');
const green = (r) => assert.deepEqual(Object.values(r.ctx.state.slices).map((s) => [s.state, s.tests]), Object.keys(r.ctx.state.slices).map(() => ['merged', 'green']), r.log());

test('parallel slices that both add a file: turbo refreshes the list after each merge, in a commit of the list alone; no fixer, no card, no run of the phase base', async (t) => {
  const r = await rig(t, { plans: TWO, slices: { '05-01': { files: files('a') }, '05-02': { files: files('b') } } });
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.log());
  green(r);
  assert.deepEqual(r.list(), ['a.js', 'b.js', 'base.js']);
  assert.deepEqual(chores(r), Array(2).fill(`chore(phase-5): refresh pinned list ${LIST}`));
  for (const sha of r.git('log', '--no-merges', '--format=%H', '--grep=refresh pinned list').split('\n')) assert.equal(r.git('show', '--name-only', '--format=', sha), LIST);
  assert.equal(fixers(r).length, 0);
  assert.equal(r.card.q, null);
  assert.doesNotMatch(r.log(), /phase base/);
  assert.match(r.log(), /1 of 1 only compare the tree with a pinned list \(test[\\/]sources\.test\.js > every source is listed\): the list is refreshed first/);
});

test('without test.lists the same red is a fixer\'s, and its change of the list asks the owner', async (t) => {
  const r = await rig(t, { lists: null, slices: { '05-01': { files: files('a') } }, script: { fixes: [{ files: { [LIST]: listOf('a', 'base') }, result: 'listed' }] } });
  assert.equal(await runStep(r.ctx, 'build'), 'stopped', r.log());
  assert.match(r.card.q.details.join('\n'), new RegExp(`changed outside: ${LIST}`));
  assert.equal(fixers(r).length, 1);
  assert.doesNotMatch(r.f.calls().map((c) => c.stdin).join('\n'), /Pinned lists/);
  assert.deepEqual(chores(r), []);
});

test('two parallel slices that both updated the list by its command: the merge conflict in the list alone is no conflict of the slices', async (t) => {
  const r = await rig(t, {
    plans: TWO,
    slices: { '05-01': { files: { ...files('a'), [LIST]: listOf('a', 'base') } }, '05-02': { files: { ...files('b'), [LIST]: listOf('b', 'base') } } },
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.log());
  green(r);
  assert.deepEqual(r.list(), ['a.js', 'b.js', 'base.js']);
  assert.deepEqual(Object.values(r.ctx.state.slices).map((s) => s.rebuilds), [0, 0], 'no slice was built again');
  assert.match(r.log(), /met a conflict only in pinned lists \(test\/fixtures\/sources\.json\): the phase branch's side is taken/);
  assert.doesNotMatch(r.log(), /tests red/, 'refreshed before its tests run');
  assert.equal(chores(r).length, 1);
  assert.equal(fixers(r).length, 0);
});

test('a mixed red: the list is refreshed first, so the fixer gets the real red only and is told the other is mended', async (t) => {
  const r = await rig(t, { slices: { '05-01': { files: files('a', { value: 1, expect: 2 }) } }, script: { fixes: [{ files: { 'src/a.js': 'module.exports = () => 2;\n' }, result: 'fixed' }] } });
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.log());
  green(r);
  assert.equal(chores(r).length, 1);
  const [fixer, ...more] = fixers(r);
  assert.equal(more.length, 0);
  assert.match(fixer.stdin, /turned these tests red: "test[\\/]a\.test\.js > a"\. Other failures/);
  assert.match(fixer.stdin, /The output still shows "test[\\/]sources\.test\.js > every source is listed": turbo refreshed the pinned lists they check since/);
  assert.match(r.log(), /1 of 2 only compare the tree with a pinned list/);
  assert.equal(r.card.q, null);
});

test('a list with no command: the usual fixer, and the list is its own file: no card', async (t) => {
  const r = await rig(t, { lists: [{ tests: LISTS[0].tests, files: LISTS[0].files }], slices: { '05-01': { files: files('a') } }, script: { fixes: [{ files: { [LIST]: listOf('a', 'base') }, result: 'listed' }] } });
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.log());
  green(r);
  assert.equal(r.card.q, null);
  assert.deepEqual(chores(r), []);
  assert.match(fixers(r)[0].stdin, new RegExp(`Change only the files of slice 05-01: src/a\\.js, test/a\\.test\\.js, ${LIST}\\.`));
  assert.match(fixers(r)[0].stdin, /checked by test\/sources\.test\.js; kept by hand/);
  assert.doesNotMatch(r.log(), /the fixer changed files outside/);
});

test('a refresh that changes a foreign file is undone whole and said; the fixer then changes the list with no card', async (t) => {
  const r = await rig(t, { pin: `${PIN}require('fs').writeFileSync('src/base.js', 'broken');\n`, slices: { '05-01': { files: files('a') } }, script: { fixes: [{ files: { [LIST]: listOf('a', 'base') }, result: 'listed' }] } });
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.log());
  green(r);
  assert.equal(fs.readFileSync(path.join(r.root, 'src', 'base.js'), 'utf8'), 'module.exports = 0;\n');
  assert.deepEqual(chores(r), []);
  assert.equal(fixers(r).length, 1);
  assert.equal(r.card.q, null);
  assert.match(r.log(), /changed files outside the list: src\/base\.js; its changes are undone \(a copy: .*refresh-\d+\); .*the red goes the usual way/);
});

test('a list still red after its refresh (its test finds something real): the tests run again as the tree stands, and the fixer gets that output', async (t) => {
  // the test also refuses a source named bad: a finding no refresh may silence
  const r = await rig(t, {
    before: { 'test/sources.test.js': `${LIST_TEST}test('no bad source', () => assert.notEqual(require('../src/bad.js'), 1));\n`, 'src/bad.js': 'module.exports = 0;\n', [LIST]: listOf('bad', 'base') },
    plans: { '05-01': plan('05-01', 'a', { files: ['src/a.js', 'src/bad.js', 'test/a.test.js'] }) },
    slices: { '05-01': { files: { ...files('a'), 'src/bad.js': 'module.exports = 1;\n' } } },
    script: { fixes: [{ files: { 'src/bad.js': 'module.exports = 2;\n' }, result: 'fixed' }] },
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.log());
  green(r);
  assert.equal(chores(r).length, 1);
  assert.match(r.log(), /the tests of the refreshed lists are not green when run again alone \(test[\\/]sources\.test\.js > no bad source\)/);
  assert.match(fixers(r)[0].stdin, /turned these tests red: "test[\\/]sources\.test\.js > no bad source"\./);
});

test('a fixer that adds a file turns only the list red: refreshed after the retest, no card', async (t) => {
  const r = await rig(t, {
    slices: { '05-01': { files: { ...files('a', { value: 1, expect: 2 }), [LIST]: listOf('a', 'base') } } },
    plans: { '05-01': plan('05-01', 'a', { files: ['src/a.js', 'src/two.js', 'test/a.test.js'] }) },
    script: { fixes: [{ files: { 'src/two.js': 'module.exports = 2;\n', 'src/a.js': "module.exports = () => require('./two.js');\n" }, result: 'fixed' }] },
  });
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.log());
  green(r);
  assert.deepEqual(r.list(), ['a.js', 'base.js', 'two.js']);
  assert.equal(fixers(r).length, 1);
  assert.equal(r.card.q, null);
});

test('refreshLists: a command that fails, runs out of time, adds a foreign file or meets an uncommitted change leaves the checkout as it was', async (t) => {
  const r = await rig(t, { slices: {}, deps: { refreshMs: 1500 } });
  r.write('src/late.js', 'module.exports = 0;\n');
  r.commit('feat: a source nobody listed');
  const head = r.git('rev-parse', 'HEAD');
  const [list] = r.ctx.lists;
  const tryIt = async (pin) => {
    r.write('tools/pin.cjs', pin);
    r.git('commit', '-q', '--amend', '--no-edit', '--allow-empty', 'tools/pin.cjs');
    const from = r.git('rev-parse', 'HEAD');
    r.lines.length = 0;
    const done = await refreshLists(r.ctx, [list], 'a test');
    return { done, moved: r.git('rev-parse', 'HEAD') !== from, dirty: dirty(r), log: r.log() };
  };
  const failed = await tryIt(`${PIN}process.exit(3);\n`);
  assert.deepEqual([failed.done, failed.moved, failed.dirty], [[], false, ''], failed.log);
  assert.match(failed.log, /failed with exit 3; its changes are undone/);
  const late = await tryIt(`${PIN}setTimeout(() => {}, 60000);\n`);
  assert.deepEqual([late.done, late.moved, late.dirty], [[], false, ''], late.log);
  assert.match(late.log, /was ended at its time limit \(2 s\); its changes are undone/);
  const foreign = await tryIt(`${PIN}require('fs').writeFileSync('report [1].txt', 'x');require('child_process').execFileSync('git', ['add', '-A'], { windowsHide: true });\n`);
  assert.deepEqual([foreign.done, foreign.moved, foreign.dirty], [[], false, ''], foreign.log);
  assert.match(foreign.log, /changed files outside the list: report \[1\]\.txt/);
  const copy = /a copy: (.*?)\)/.exec(foreign.log)[1];
  assert.deepEqual(fs.readdirSync(copy).sort(), ['report [1].txt', 'test']);
  const idle = await tryIt('');
  assert.deepEqual([idle.done, idle.moved, idle.dirty], [[], false, '']);
  assert.match(idle.log, /it changed nothing/);
  // someone's uncommitted change is never run over, committed or taken back; an untracked file of theirs stays
  r.write('tools/pin.cjs', PIN);
  r.git('commit', '-q', '--amend', '--no-edit', 'tools/pin.cjs');
  r.write('src/base.js', 'mine\n');
  r.lines.length = 0;
  assert.deepEqual(await refreshLists(r.ctx, [list], 'a test'), []);
  assert.match(r.log(), /not run, the phase checkout has uncommitted changes \(src\/base\.js\)/);
  r.git('checkout', '-q', '--', 'src/base.js');
  r.write('notes.txt', 'mine\n');
  assert.deepEqual(await refreshLists(r.ctx, [list], 'a test'), [list], r.log());
  assert.equal(dirty(r), '?? notes.txt');
  assert.deepEqual(r.list(), ['base.js', 'late.js']);
  assert.notEqual(head, r.git('rev-parse', 'HEAD'));
});

test('the code review is told which pinned lists changed and by whom; a phase that changed none tells nothing', async (t) => {
  const clean = { path: `${REL}/05-REVIEW.md`, text: '---\nstatus: clean\n---\n\n# Code Review\n\nNo findings.\n' };
  const HAND = 'test/fixtures/hand.json';
  const r = await rig(t, { lists: [...LISTS, { tests: ['test/hand.test.js'], files: [HAND] }], slices: { '05-01': { files: { ...files('a'), [HAND]: '[]\n' } } }, script: { reviews: [clean] } });
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.log());
  assert.equal(await runStep(r.ctx, 'review'), 'done', r.log());
  const review = r.f.calls().find((c) => c.argv.includes('gsd-code-reviewer'));
  assert.ok(review.stdin.includes(`${HAND} (changed by a slice or a fixer)`), review.stdin);
  assert.ok(review.stdin.includes(`${LIST} (refreshed by turbo with its command, read by nobody yet)`), review.stdin);
  assert.match(review.stdin, /Read each diff \(git diff [0-9a-f]{40} -- <file>\)/);
  // no list changed: the reviewer's prompt is the one without the setting
  const none = await rig(t, { slices: { '05-01': { files: { 'lib/a.js': 'module.exports = () => 1;\n', 'test/a.test.js': spec('a', 1).replace('../src/', '../lib/') } } }, script: { reviews: [clean] } });
  assert.equal(await runStep(none.ctx, 'build'), 'done', none.log());
  assert.equal(await runStep(none.ctx, 'review'), 'done', none.log());
  assert.doesNotMatch(none.f.calls().find((c) => c.argv.includes('gsd-code-reviewer')).stdin, /pinned/);
});

// The build's process dies while a list's command runs (the machine, a crash): the list stood changed and uncommitted, no
// merge went in over it and no refresh ran over it. A process of its own is killed here in the middle of the command.
test('a build that died in the middle of a refresh: the next start ends the command, undoes the list and says so, then goes on; no fixer, no card', { timeout: 110000 }, async (t) => {
  const hold = path.join(tmpDir('hold'), 'on');
  fs.writeFileSync(hold, '');
  // half the list, then it hangs while the file is there
  const pin = `const fs = require('fs');\nif (fs.existsSync(${JSON.stringify(hold)})) {\n  fs.writeFileSync('${LIST}', '[ half');\n  setTimeout(() => {}, 60000);\n} else {\n  ${PIN}}\n`;
  const crash = (at) => (n) => { if (n === at) throw new Error(`crash at ${n}`); };
  const r = await rig(t, { slices: { '05-01': { files: files('a') } }, pin });
  for (const s of ['begin', 'discuss', 'research', 'slice']) setStep(r.ctx.state, s, { state: 'done' });
  r.ctx.deps.checkpoint = crash('merged:05-01');
  await assert.rejects(runStep(r.ctx, 'build'), /crash at merged/);
  r.ctx.release();
  const lib = pathToFileURL(path.resolve(import.meta.dirname, '..', 'lib', 'build.mjs')).href;
  const code = `const m = await import(${JSON.stringify(lib)}); const ctx = await m.openBuild(${JSON.stringify(r.root)}, '5', { resume: true, deps: { log: () => {} } }); await m.refreshLists(ctx, ctx.lists, 'the merge of 05-01');`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'ignore', windowsHide: true });
  const record = () => loadBuildState(runDir(r.root), '5')?.refreshing ?? null;
  for (let i = 0; i < 400 && !(record()?.pid && fs.readFileSync(path.join(r.root, ...LIST.split('/')), 'utf8') === '[ half'); i++) await new Promise((x) => { setTimeout(x, 50); });
  const { pid, stem } = record();
  await new Promise((x) => { child.once('exit', x); child.kill('SIGKILL'); });
  // (Windows ends the command with its build; elsewhere it goes on until the next start ends it)
  assert.match(dirty(r), /sources\.json/);
  fs.rmSync(hold);

  await assert.rejects(runBuild({ root: r.root, phase: '5', resume: true, deps: { ...r.deps, checkpoint: crash('step:build') } }), /crash at step:build/);
  assert.equal(processAlive(pid), false);
  assert.match(r.log(), /pinned list test\/fixtures\/sources\.json \(`node tools\/pin\.cjs`\): the run before stopped while its command ran; its uncommitted changes are undone \(test\/fixtures\/sources\.json; a copy: .*\); the command runs again when its test is red/);
  assert.equal(fs.readFileSync(path.join(stem, ...LIST.split('/')), 'utf8'), '[ half', 'the copy');
  assert.equal(dirty(r), '');
  assert.deepEqual(r.list(), ['a.js', 'base.js'], 'its test was red, so it ran again');
  assert.deepEqual(chores(r), [`chore(phase-5): refresh pinned list ${LIST}`]);
  assert.equal(fixers(r).length, 0);
  assert.equal(r.card.q, null);
  assert.equal(record(), null);
});

test('a refresh cut short in a slot somebody worked in since: what the command can have written is undone, later work stays and is named', async (t) => {
  const r = await rig(t, { slices: {}, before: { 'src/gone.js': 'module.exports = 1;\n' } });
  // a lane slot, as turbo knows one
  fs.writeFileSync(slotRecordFile(r.root), JSON.stringify({ v: 1, k: 1, path: r.root, control: r.root }));
  r.git('config', 'remote.origin.url', r.root);
  for (const s of ['begin', 'discuss', 'research', 'slice']) setStep(r.ctx.state, s, { state: 'done' });
  const at = Date.now() - 3600000;
  r.ctx.state.refreshing = { files: [LIST], refresh: 'node tools/pin.cjs', before: [], stem: path.join(tmpDir('copy'), 'c'), at: new Date(at).toISOString(), pid: null };
  r.ctx.save();
  r.ctx.release();
  r.write(LIST, '[ half');
  r.write('src/stray.js', 'module.exports = 0;\n');
  fs.utimesSync(path.join(r.root, 'src', 'stray.js'), new Date(at + 1000), new Date(at + 1000));
  fs.rmSync(path.join(r.root, 'src', 'gone.js'));
  r.write('src/base.js', 'module.exports = 7;\n');
  r.write('src/hand.js', 'module.exports = 8;\n');
  await assert.rejects(runBuild({ root: r.root, phase: '5', resume: true, deps: { ...r.deps, checkpoint: () => { throw new Error('enough'); } } }));
  assert.deepEqual(r.list(), ['base.js']);
  const has = (f) => fs.existsSync(path.join(r.root, 'src', f));
  assert.deepEqual([has('stray.js'), has('gone.js'), has('hand.js')], [false, true, true]);
  assert.equal(fs.readFileSync(path.join(r.root, 'src', 'base.js'), 'utf8'), 'module.exports = 7;\n');
  assert.match(r.log(), /uncommitted changes outside the list stay as they are \(src\/base\.js; src\/hand\.js\)/);
});

test('a list refreshed after the security fixes is shown to the audit that follows them', { timeout: 110000 }, async (t) => {
  const clean = { path: `${REL}/05-REVIEW.md`, text: '---\nstatus: clean\n---\n\n# Code Review\n\nNo findings.\n' };
  const OPEN = '## OPEN_THREATS\n**threats_open:** 1\n| T-1 | high | mitigate | OPEN |';
  const r = await rig(t, { slices: { '05-01': { files: files('a') } }, script: { reviews: [clean], audits: [OPEN, '## SECURED\n**threats_open:** 0'], fixes: [{ files: { 'src/admin.js': 'module.exports = 3;\n' }, message: 'fix(05): T-1', result: 'fixed' }] } });
  for (const s of ['build', 'review', 'security']) assert.equal(await runStep(r.ctx, s), 'done', r.log());
  assert.deepEqual(r.list(), ['a.js', 'admin.js', 'base.js']);
  const audits = r.f.calls().filter((c) => c.argv.includes('gsd-security-auditor')).map((c) => /test\/fixtures\/sources\.json \(refreshed by turbo with its command, read by nobody yet\)/.test(c.stdin));
  assert.deepEqual(audits, [false, true]);
});

test('a refresh cut short in the owner\'s own checkout: only the list is undone, another changed file stays and is named', async (t) => {
  const r = await rig(t, { slices: {} });
  for (const s of ['begin', 'discuss', 'research', 'slice']) setStep(r.ctx.state, s, { state: 'done' });
  r.ctx.state.refreshing = { files: [LIST], refresh: 'node tools/pin.cjs', before: [], stem: path.join(tmpDir('copy'), 'c'), at: new Date().toISOString(), pid: null };
  r.ctx.save();
  r.ctx.release();
  r.write(LIST, '[ half');
  r.write('src/base.js', 'module.exports = 7;\n');
  const { root, deps } = r;
  const gone = () => { throw new Error('enough'); };
  await assert.rejects(runBuild({ root, phase: '5', resume: true, deps: { ...deps, checkpoint: gone } }));
  assert.deepEqual(r.list(), ['base.js']);
  assert.equal(fs.readFileSync(path.join(root, 'src', 'base.js'), 'utf8'), 'module.exports = 7;\n');
  assert.match(r.log(), /warn: pinned list .*: the run before stopped while its command ran; uncommitted changes outside the list stay as they are \(src\/base\.js\), and a merge waits for a clean checkout/);
});
