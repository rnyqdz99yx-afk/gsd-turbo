import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { OWNER_BLOCK, claudeHome, sliceFiles } from './helpers/build-fake.mjs';
import { PLAN, PLANS, aheadRig, plan } from './helpers/slice-ahead.mjs';
import { runStep } from '../lib/build.mjs';
import { answerQuestion } from '../lib/answers.mjs';
import { readJson } from '../lib/fsx.mjs';
import { runDir } from '../lib/paths.mjs';
import { readQuestions } from '../lib/questions.mjs';
import { aheadFile, aheadNow, readAhead } from '../lib/slice-ahead.mjs';

// Plans written ahead, taken by the phase's slice step (test/helpers/slice-ahead.mjs).

const H = claudeHome();
after(() => H.restore());

test('a file a plan names changed since: the plan stays, and its builder is told which file and how to see the change', async (t) => {
  const h = await aheadRig(t, { script: { slices: { '05-01': { files: sliceFiles('a') }, '05-02': { files: sliceFiles('b') }, '05-03': { files: sliceFiles('c') } } } });
  h.written();
  h.merge({ 'src/a.js': 'module.exports = 40;\n', 'src/x.js': 'module.exports = 41;\n' });
  const p = await h.phase5();
  assert.equal(await p.slice(), 'done');
  assert.equal(h.slicers(), 0, 'no session');
  assert.deepEqual(p.ctx.state.ahead.changed, { '05-01': ['src/a.js'] });
  assert.equal(await runStep(p.ctx, 'build'), 'done', h.log());
  const builders = h.f.calls().map((c) => c.stdin).filter((s) => /^You are a builder/.test(s));
  assert.deepEqual(builders.map((s) => [/plan (05-\d+),/.exec(s)[1], s.includes(`These files changed after your plan was written: src/a.js. Read \`git diff ${h.sha} HEAD -- src/a.js\``)]).sort(), [['05-01', true], ['05-02', false], ['05-03', false]]);
});

test('a file a plan names is gone: one short session corrects that plan alone, whatever else it writes', async (t) => {
  const h = await aheadRig(t);
  h.written();
  h.merge({ 'src/b.js': null });
  const fixed = plan(2, 'b2', { reqs: ['DEMO-02'], decisions: ['D-02'] });
  h.a.set({ plans: { [PLAN(1)]: 'overwritten', [PLAN(2)]: fixed, [PLAN(4)]: plan(4, 'z') } });
  const p = await h.phase5();
  assert.equal(await p.slice(), 'done', h.log());
  assert.equal(h.slicers(), 1);
  assert.deepEqual([p.read(PLAN(1)), p.read(PLAN(2))], [PLANS[PLAN(1)], fixed]);
  assert.equal(fs.existsSync(path.join(p.slot, ...PLAN(4).split('/'))), false);
  assert.deepEqual([Object.keys(p.ctx.state.slices), p.ctx.state.ahead.revised], [['05-01', '05-02', '05-03'], ['05-02']]);
  const prompt = h.f.calls().at(-1).stdin;
  assert.match(prompt, new RegExp(`## Bring these plans up to date\\n.*at commit ${h.sha}`));
  assert.match(prompt, /05-02-PLAN\.md: src\/b\.js\n/);
  assert.doesNotMatch(prompt, /05-01-PLAN\.md: /);
  assert.deepEqual(h.costs().sort(), ['slice', 'slice']);
  h.gone();
});

test('more than half of the plans name a changed file: the session brings all of those up to date', async (t) => {
  const h = await aheadRig(t);
  h.written();
  h.merge({ 'src/a.js': 'module.exports = 40;\n', 'src/b.js': 'module.exports = 41;\n' });
  const p = await h.phase5();
  assert.equal(await p.slice(), 'done', h.log());
  assert.equal(h.slicers(), 1);
  assert.deepEqual([p.ctx.state.ahead.revised, p.ctx.state.ahead.changed], [['05-01', '05-02'], {}]);
});

test('a take-over cut short: the plans put in place but not committed are taken anew', async (t) => {
  const h = await aheadRig(t);
  h.written();
  h.merge();
  const p = await h.phase5();
  fs.writeFileSync(path.join(p.slot, ...PLAN(2).split('/')), 'half');
  assert.equal(await p.slice(), 'done');
  assert.equal(p.read(PLAN(2)), PLANS[PLAN(2)]);
  // as if the run had died between that commit and the end of the record: the plans are adopted, the record goes
  h.written();
  delete p.ctx.state.steps.slice;
  assert.equal(await p.slice(), 'done');
  assert.equal(h.slicers(), 0);
  h.gone();
});

test('the slicer asks the owner: a card of the next phase; the phase begins meanwhile and waits for the same card; the answer goes to the same session', async (t) => {
  const h = await aheadRig(t, { script: { slicers: [{ answer: { result: OWNER_BLOCK } }] } });
  h.start();
  const ahead = h.ahead();
  await h.until(() => readAhead(h.root, '5')?.state === 'asked');
  assert.deepEqual(aheadNow(h.root), { phase: '5', asked: true });
  const [q] = readQuestions(h.root, '5');
  assert.deepEqual([q.id, q.state, q.held], ['ask-1', 'open', true]);
  assert.equal(readJson(path.join(runDir(h.root), 'p5.json'), null), null, 'no lane record of the phase');
  h.merge({ 'src/x.js': 'module.exports = 41;\n' });
  const p = await h.phase5(); // the very slot whose clone holds the worktree
  const step = p.slice();
  await h.until(() => /waits for it and the owner's answer to its question/.test(h.log()));
  answerQuestion({ root: h.root, phase: '5', id: 'ask-1', option: 1, by: 'pane' });
  assert.deepEqual(await ahead, { outcome: 'ready', why: '' });
  assert.equal(await step, 'done');
  const acts = h.a.acts().filter((a) => a.role === 'slicer');
  assert.deepEqual(acts.map((a) => Boolean(a.resume)), [false, true], 'one session, nobody asked again');
  assert.deepEqual(readQuestions(h.root, '5').map((x) => [x.id, x.state]), [['ask-1', 'delivered']]);
  assert.equal(p.log()[0], 'docs(phase-5): slice plans');
  assert.equal(fs.existsSync(aheadFile(h.root, '5')), false);
  h.gone();
});
