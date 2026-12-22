import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { OWNER_BLOCK, buildProject, claudeHome } from './helpers/build-fake.mjs';
import { CONTEXT, PLAN, aheadRig, plan } from './helpers/slice-ahead.mjs';
import { gitIn } from './helpers/slots.mjs';
import { answerQuestion } from '../lib/answers.mjs';
import { loadConfig } from '../lib/config.mjs';
import { repairDecisionBullets } from '../lib/decision-bullets.mjs';
import { readJson } from '../lib/fsx.mjs';
import { appendInbox } from '../lib/inbox.mjs';
import { readQuestions } from '../lib/questions.mjs';
import { aheadInputs, aheadPlans, inputsChanged } from '../lib/slice-ahead.mjs';
import { releaseSlot } from '../lib/slots.mjs';

// Plans written ahead that are thrown away: the phase is then sliced as without them (test/helpers/slice-ahead.mjs).

const H = claudeHome();
after(() => H.restore());

for (const [what, answer] of [['asks the owner', { result: OWNER_BLOCK }], ['fails', { result: 'no', isError: true, exitCode: 1 }]]) {
  test(`a session that brings stale plans up to date and ${what}: all of it is thrown away and the phase sliced as usual, no card left`, async (t) => {
    const h = await aheadRig(t);
    h.written();
    h.merge({ 'src/b.js': null });
    h.a.set({ slicers: [{ answer }], plans: { [PLAN(1)]: plan(1, 'a', { reqs: ['DEMO-01', 'DEMO-02'], decisions: ['D-01', 'D-02'] }) } });
    const p = await h.phase5();
    assert.equal(await p.slice(), 'done', h.log());
    assert.equal(h.slicers(), 2);
    assert.deepEqual([Object.keys(p.ctx.state.slices), p.ctx.state.ahead, readQuestions(h.root, '5')], [['05-01'], undefined, []]);
    assert.deepEqual(h.costs().sort(), ['slice', 'slice', 'slice-ahead'], 'the plans thrown away are a step of their own');
    assert.match(h.log(), /thrown away \(the session that brings them up to date ended with(?: a question|out an answer)\); it had cost [\d.]+[KM]? input-equivalent tokens/);
    h.gone();
  });
}

test('the phase before never reached this branch: thrown away, nothing of it blocks a slot, the phase sliced as usual', async (t) => {
  const h = await aheadRig(t);
  await h.ready();
  // phase 4 is dropped: its branch goes, its slot takes phase 5 on main
  releaseSlot(h.root, 1, { outcome: 'abandoned', config: loadConfig(h.root) });
  gitIn(h.lane, 'checkout', '-q', '--detach', 'origin/main');
  gitIn(h.lane, 'branch', '-q', '-D', 'turbo/p4');
  const p = await h.phase5();
  assert.equal(p.slot, h.lane);
  assert.equal(await p.slice(), 'done');
  assert.equal(h.slicers(), 2);
  assert.match(h.log(), /thrown away \(the code of phase 4 they were written on is not in this phase's branch\)/);
  assert.deepEqual(h.costs(), ['slice-ahead', 'slice']);
  h.gone();
});

test('what the plans were written from changed: sliced anew', async (t) => {
  const h = await aheadRig(t);
  h.written();
  h.write(CONTEXT, h.read(CONTEXT).replace('greet takes a name', 'greet takes two names'));
  h.commit('docs: a change');
  h.merge();
  const p = await h.phase5();
  assert.equal(await p.slice(), 'done');
  assert.equal(h.slicers(), 1);
  assert.ok(h.log().includes('thrown away (its CONTEXT.md changed since)'), h.log());
  h.gone();
});

test('what counts as a change: the goal, a criterion, a requirement, the CONTEXT, the RESEARCH, a note; not the progress GSD writes into the ROADMAP, a repaired decision bullet or a line end', () => {
  const read = (p, f) => fs.readFileSync(path.join(p.root, ...f.split('/')), 'utf8');
  const edit = (f, a, b) => (p) => {
    assert.ok(read(p, f).includes(a), a);
    p.write(f, read(p, f).replace(a, b));
  };
  const cases = [
    ['its goal or success criteria', edit('.planning/ROADMAP.md', 'Ship the demo', 'Ship the whole demo')],
    ['its goal or success criteria', edit('.planning/ROADMAP.md', 'greet() returns a greeting', 'greet() returns two')],
    ['its requirements', edit('.planning/REQUIREMENTS.md', 'greet works', 'greet works twice')],
    ['its CONTEXT.md', edit(CONTEXT, 'greet takes a name', 'greet takes two names')],
    ['its RESEARCH.md', (p) => p.write(CONTEXT.replace('CONTEXT', 'RESEARCH'), '# Research\n')],
    ['its notes', (p) => appendInbox(p.root, '5', { kind: 'note', by: 'owner', text: 'the other server' })],
    [null, edit('.planning/ROADMAP.md', '| 5. Demo Feature | 0/0 | Not started | - |', '| 4. Before | 1/1 | Complete | 2026-01-02 |\n| 5. Demo Feature | 0/3 | Planned | - |')],
    [null, (p) => p.write(CONTEXT, read(p, CONTEXT).replace(/\n/g, '\r\n'))],
  ];
  const p = buildProject();
  for (const [what, change] of cases) {
    p.git('reset', '-q', '--hard');
    p.git('clean', '-q', '-f', '-d');
    const before = aheadInputs(p.root, '5', p.root);
    change(p);
    const after5 = aheadInputs(p.root, '5', p.root);
    assert.equal(inputsChanged(before, after5), what && `${what} changed since`, String(what));
  }
  p.git('reset', '-q', '--hard');
  edit(CONTEXT, '- **D-01:** greet', '- **D-01 Greeting.** greet')(p);
  const before = aheadInputs(p.root, '5', p.root);
  const fixed = repairDecisionBullets(read(p, CONTEXT));
  assert.deepEqual(fixed.ids, ['D-01']);
  p.write(CONTEXT, fixed.text);
  assert.equal(inputsChanged(before, aheadInputs(p.root, '5', p.root)), null, 'the bullet turbo repairs when the phase starts');
});

test('thrown away after the owner answered: the slicer that starts over is given the question and the answer', async (t) => {
  const h = await aheadRig(t, { script: { slicers: [{ answer: { result: OWNER_BLOCK } }] } });
  const timer = setInterval(() => {
    if (readQuestions(h.root, '5').some((q) => q.state === 'open')) answerQuestion({ root: h.root, phase: '5', id: 'ask-1', option: 2, by: 'pane', laneRunning: true });
  }, 20);
  t.after(() => clearInterval(timer));
  await h.ready();
  appendInbox(h.root, '5', { kind: 'note', by: 'owner', text: 'the other server' });
  h.merge();
  const p = await h.phase5();
  assert.equal(await p.slice(), 'done');
  assert.ok(h.log().includes('thrown away (its notes changed since)'), h.log());
  const last = h.f.calls().at(-1).stdin;
  assert.match(last, /## Owner answers given ahead\n[\s\S]*An earlier session that made this work plan asked the owner: "Which greeting should the bot use\?"[\s\S]*Casual/);
  assert.equal(readQuestions(h.root, '5').filter((q) => q.state === 'open').length, 0);
});

for (const [why, spoil] of [
  ['its plan files are damaged', (h) => fs.writeFileSync(path.join(aheadPlans(h.root, '5'), '05-02-PLAN.md'), 'other')],
  ['prep.slice_ahead is off', (h) => {
    const cfg = path.join(h.root, '.planning', 'turbo', 'config.json');
    fs.writeFileSync(cfg, JSON.stringify({ ...readJson(cfg), prep: { slice_ahead: false } }));
  }],
]) {
  test(`thrown away: ${why}`, async (t) => {
    const h = await aheadRig(t);
    h.written();
    h.merge();
    spoil(h);
    const p = await h.phase5();
    assert.equal(await p.slice(), 'done');
    assert.ok(h.log().includes(`thrown away (${why})`), h.log());
    assert.equal(h.slicers(), 1);
    h.gone();
  });
}
