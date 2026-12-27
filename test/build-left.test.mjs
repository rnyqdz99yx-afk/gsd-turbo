import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildRig, claudeHome, sliceFiles } from './helpers/build-fake.mjs';
import { compactPlan } from './helpers/slices.mjs';
import { laneProject } from './helpers/lane-merge.mjs';
import { fakeGsdCore } from './helpers/fake-gsd.mjs';
import { ISOLATED } from './helpers/slots.mjs';
import { adoptRound, haltQuestion, openBuild, runStep, setStep } from '../lib/build.mjs';
import { runGsdJson } from '../lib/gsd.mjs';
import { gsdText } from '../lib/gates.mjs';
import { gsdCoreDir } from '../lib/paths.mjs';
import { asMainHas, integrateMain } from '../lib/integrate.mjs';
import { slotGit } from '../lib/slots.mjs';
import { laneQuestion, readQuestions } from '../lib/questions.mjs';
import { answerQuestion } from '../lib/answers.mjs';
import { writeOwnerStop } from '../lib/autostart.mjs';

// A tracked change a role leaves uncommitted in the phase checkout: seen right after its step, never first at a slice's
// merge once the builders have worked.
const H = claudeHome();
after(() => H.restore());
const REL = '.planning/phases/05-demo';
const NOTES = '.planning/notes.md';
const PLANS = { [`${REL}/05-01-PLAN.md`]: compactPlan({ id: '05-01', files: ['src/a.js', 'test/a.test.js'] }) };
const lint = () => ({ ok: true, problems: [], edges: [] });
const every = (t, fn) => {
  const timer = setInterval(() => {
    try {
      if (fn()) clearInterval(timer);
    } catch { /* again */ }
  }, 15);
  t.after(() => clearInterval(timer));
};
// Answers each new open card with its option of that label (before: run first with the card), keeping them in seen.
function answer(t, root, labels, { before = () => {} } = {}) {
  const seen = [];
  every(t, () => {
    const q = readQuestions(root, '5').find((x) => x.state === 'open' && !seen.some((y) => y.id === x.id));
    if (!q) return false;
    before(q, seen.length);
    answerQuestion({ root, phase: '5', id: q.id, option: q.options.findIndex((o) => o.label === labels[seen.length]) + 1, by: 'pane', laneRunning: true });
    seen.push(q);
    return seen.length >= labels.length;
  });
  return seen;
}

// A build in a checkout with a tracked notes file; the slicer writes the plans and these files. told: what the step's own
// session was told; back(write): what it then does.
async function rig(t, { left = {}, back = () => {}, slices = {}, project = {}, script = {} } = {}) {
  const told = [];
  const box = {};
  const gsd = (args, { json = true } = {}) => (json ? runGsdJson(gsdCoreDir(box.root), args, { cwd: box.root }) : gsdText(gsdCoreDir(box.root), box.root, args));
  const resumeSession = async (id, text) => {
    told.push([id, text]);
    back(box.write);
    return { sessionId: id, result: 'put back', usage: {}, wallMs: 1, exitCode: 0 };
  };
  const r = await buildRig({ project, script: { plans: { ...PLANS, ...left }, slices, ...script }, deps: { gsd, lint, resumeSession } });
  Object.assign(box, { root: r.root, write: r.write });
  r.write(NOTES, 'one\n');
  r.commit('docs: notes');
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => ctx.release());
  return { ...r, ctx, told, dirty: () => r.git('status', '--porcelain', '--untracked-files=no'), log: () => r.lines.join('\n') };
}

test('slice: a planning file the slicer took as the main branch has it is committed with the step; no session, no card', async (t) => {
  const p = laneProject({ job: { kind: 'phase', phase: '5' }, files: { [`${REL}/05-CONTEXT.md`]: '# Context\n', '.planning/ROADMAP.md': '# Roadmap\n\n### Phase 5: Demo\n', [NOTES]: 'one\n' } });
  fakeGsdCore(p.slot);
  const gsd = (args, { json = true } = {}) => (json ? runGsdJson(gsdCoreDir(p.slot), args, { cwd: p.slot }) : gsdText(gsdCoreDir(p.slot), p.slot, args));
  const told = [];
  const r = await buildRig({ script: { plans: { ...PLANS, [NOTES]: 'two, from main\n' } } });
  const git = slotGit(ISOLATED);
  const ctx = await openBuild(p.slot, '5', { deps: { ...r.deps, gsd, lint, resumeSession: async (id, text) => { told.push(text); return { sessionId: id, result: 'x', usage: {}, wallMs: 1, exitCode: 0 }; }, integrate: (root, phase) => integrateMain(root, phase, { git }) } });
  t.after(() => ctx.release());
  p.writeMain(NOTES, 'two, from main\n');
  p.commitMain('docs: notes');
  assert.equal(await runStep(ctx, 'slice'), 'done', r.lines.join('\n'));
  assert.deepEqual([p.inSlot('status', '--porcelain', '--untracked-files=no'), told, readQuestions(p.slot, '5')], ['', [], []]);
  assert.deepEqual(p.inSlot('log', '-2', '--format=%s').split('\n'), ['docs(phase-5): notes.md as the main branch has it', 'docs(phase-5): slice plans']);
  assert.equal(p.inSlot('show', '--name-only', '--format=', 'HEAD'), NOTES);

  // asMainHas: the main branch's version alone, and nothing outside a slot
  p.writeSlot(NOTES, 'three\n');
  p.writeSlot('.planning/STATE.md', fs.readFileSync(path.join(p.root, '.planning', 'STATE.md'), 'utf8'));
  assert.deepEqual(asMainHas(p.slot, '5', [NOTES, '.planning/STATE.md', '.planning/none.md'], { git }), ['.planning/STATE.md']);
  assert.deepEqual(asMainHas(p.root, '5', ['.planning/STATE.md'], { git }), []);
});

test('slice: any other change goes back once to the session that left it; put back there, the step is done with no card', async (t) => {
  const r = await rig(t, { left: { [NOTES]: 'edited\n', 'package.json': '{"name":"x"}\n' }, back: (write) => { write(NOTES, 'one\n'); write('package.json', `${JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } })}\n`); } });
  assert.equal(await runStep(r.ctx, 'slice'), 'done', r.log());
  assert.deepEqual([r.dirty(), readQuestions(r.root, '5')], ['', []]);
  assert.equal(r.told.length, 1);
  assert.equal(r.told[0][0], r.ctx.state.steps.slice.session.id, 'the slicer\'s own session');
  assert.match(r.told[0][1], /^The phase's checkout holds changes that are not committed: \.planning\/notes\.md, package\.json\. .*A file you did not change is somebody else's work: leave it as it is\. Change nothing else and do not commit\./);
  assert.match(r.log(), /: step slice left changes in the phase checkout that are not committed \(\.planning\/notes\.md; package\.json\): its session is told, before anything is built on it$/m);
  assert.equal(r.git('log', '-1', '--format=%s'), 'docs(phase-5): slice plans');
  assert.equal(r.ctx.state.steps.slice.leftTold, undefined);
});

test('slice: what stays is the owner\'s card before any builder starts: the file and what clears it, Stop here recommended; Try again looks again', async (t) => {
  const r = await rig(t, { left: { [NOTES]: 'edited\n' } });
  // the first Try again changes nothing, before the second the file is put back
  const seen = answer(t, r.root, ['Try again', 'Try again'], { before: (q, n) => { if (n === 1) r.write(NOTES, 'one\n'); } });
  assert.equal(await runStep(r.ctx, 'slice'), 'done', r.log());
  assert.deepEqual([seen.length, r.told.length, r.dirty()], [2, 1, '']);
  const [q] = seen;
  assert.equal(q.question, "Phase 5: the phase's working folder holds a change that is not committed, and nothing can be merged over it. What should the build do?");
  assert.equal(q.context, 'Not committed: `.planning/notes.md`. What clears it: put it back as it was, or commit it, in that folder (the details have both commands). Try again is for after that.');
  assert.deepEqual(q.options.map((o) => [o.label, o.recommended]), [['Stop here', true], ['Try again', false]]);
  for (const line of ['not committed (1): .planning/notes.md', `the phase's working folder: ${r.root}`, 'to put it back, there: git checkout HEAD -- .planning/notes.md', 'to keep it, there: git add -- .planning/notes.md and then git commit']) assert.ok(q.details.includes(line), q.details.join('\n'));
  assert.deepEqual(r.a.acts().map((x) => x.role), ['slicer'], 'one slicer, no builder');
});

test('slice: a relaunch while that card waits: no second slicer; a change cleared meanwhile withdraws the card', async (t) => {
  const r = await rig(t, { left: { [NOTES]: 'edited\n' } });
  r.ctx.deps.checkpoint = (n) => {
    if (n.startsWith('owner:')) writeOwnerStop(r.ctx.control);
  };
  assert.equal(await runStep(r.ctx, 'slice'), 'paused', r.log());
  assert.equal(readQuestions(r.root, '5').filter((q) => q.state === 'open').length, 1);
  r.ctx.release();
  r.write(NOTES, 'one\n');
  const again = await openBuild(r.root, '5', { resume: true, deps: { ...r.deps } });
  t.after(() => again.release());
  assert.equal(await runStep(again, 'slice'), 'done', r.log());
  assert.deepEqual([readQuestions(r.root, '5').filter((q) => q.state === 'open'), r.a.acts().length, r.told.length], [[], 1, 1]);
  assert.match(r.log(), /: card ask-1 asked about a change in the phase checkout that is gone: withdrawn$/m);
  assert.deepEqual([again.state.steps.slice.state, again.state.steps.slice.halt], ['done', undefined]);
});

test('slice: Stop here on that card, given while no build ran, stops the step though the change is gone by then (0.13.7)', async (t) => {
  const r = await rig(t, { left: { [NOTES]: 'edited\n' } });
  r.ctx.deps.checkpoint = (n) => {
    if (n.startsWith('owner:')) writeOwnerStop(r.ctx.control);
  };
  assert.equal(await runStep(r.ctx, 'slice'), 'paused', r.log());
  r.ctx.release();
  const [q] = readQuestions(r.root, '5');
  answerQuestion({ root: r.root, phase: '5', id: q.id, option: q.options.findIndex((o) => o.label === 'Stop here') + 1, by: 'pane', laneRunning: true });
  r.write(NOTES, 'one\n');
  const again = await openBuild(r.root, '5', { resume: true, deps: { ...r.deps } });
  t.after(() => again.release());
  assert.equal(await runStep(again, 'slice'), 'stopped', r.log());
});

test('discuss: the same look after its step; a relaunch while its card waits holds no second discussion', async (t) => {
  const context = { path: `${REL}/05-CONTEXT.md`, text: '# Phase 5: Demo - Context\n\n## Implementation Decisions\n- **D-01:** greet takes a name\n' };
  const r = await rig(t, { project: { context: false }, script: { context } });
  const run = r.ctx.deps.runSession;
  r.ctx.deps.runSession = async (o) => {
    const out = await run(o);
    r.write(NOTES, 'edited in the discussion\n');
    return out;
  };
  r.ctx.deps.checkpoint = (n) => {
    if (n.startsWith('owner:')) writeOwnerStop(r.ctx.control);
  };
  assert.equal(await runStep(r.ctx, 'discuss'), 'paused', r.log());
  assert.equal(r.told.length, 1, 'told once, then the card');
  r.ctx.release();
  const again = await openBuild(r.root, '5', { resume: true, deps: { ...r.deps } });
  t.after(() => again.release());
  answer(t, r.root, ['Try again'], { before: () => r.write(NOTES, 'one\n') });
  assert.equal(await runStep(again, 'discuss'), 'done', r.log());
  assert.deepEqual([r.a.acts().map((x) => x.role), r.told.length, r.dirty()], [['discuss'], 1, '']);
});

test('a gap round\'s slices: the same look, and a relaunch while its card waits writes no second set of plans', async (t) => {
  const r = await rig(t, { left: { [NOTES]: 'edited\n' } });
  const findingsPath = `${REL}/05-VERIFICATION.md`;
  r.write(findingsPath, '---\nstatus: gaps_found\n---\n\n# Verification\n');
  r.commit('docs(phase-5): verification');
  r.ctx.state.base = r.git('rev-parse', 'HEAD');
  setStep(r.ctx.state, 'verify', { state: 'running', phase: 'slice', gapRound: 1, findingsPath });
  r.ctx.deps.checkpoint = (n) => {
    if (n.startsWith('owner:')) writeOwnerStop(r.ctx.control);
  };
  assert.equal(await runStep(r.ctx, 'verify'), 'paused', r.log());
  r.ctx.release();
  r.write(NOTES, 'one\n');
  const again = await openBuild(r.root, '5', { resume: true, deps: { ...r.deps } });
  t.after(() => again.release());
  assert.equal(await runStep(again, 'verify'), 'gap', r.log());
  assert.deepEqual([r.a.acts().map((x) => x.role), r.told.length, r.dirty(), again.state.step, again.state.steps.verify], [['slicer'], 1, '', 'build', undefined]);
});

test('the merge of a finished slice blocked by a change in the checkout: its card names the file and what clears it and recommends no Try again; once cleared the finished slice is merged, never built again', { timeout: 120000 }, async (t) => {
  const r = await rig(t, { slices: { '05-01': { files: sliceFiles('a') } } });
  for (const [f, text] of Object.entries(PLANS)) r.write(f, text);
  r.commit('docs(phase-5): slice plans');
  r.ctx.state.base = r.git('rev-parse', 'HEAD');
  adoptRound(r.ctx, { round: 0 });
  r.write(NOTES, 'edited\n');
  const seen = answer(t, r.root, ['Try again', 'Try again'], { before: (q, n) => { if (n === 1) r.write(NOTES, 'one\n'); } });
  assert.equal(await runStep(r.ctx, 'build'), 'done', r.log());
  assert.equal(seen.length, 2);
  assert.equal(seen[0].question, "Phase 5: a finished part of the work cannot be merged: the phase's working folder holds a change that is not committed. What should the build do?");
  assert.equal(seen[0].context, 'Not committed: `.planning/notes.md`. What clears it: put it back as it was, or commit it, in that folder (the details have both commands). Try again is for after that: the finished part is then merged, not built again.');
  assert.deepEqual(seen[0].options.map((o) => [o.label, o.recommended]), [['Stop here', true], ['Try again', false]]);
  assert.ok(seen[0].details.includes('to put it back, there: git checkout HEAD -- .planning/notes.md'), seen[0].details.join('\n'));
  assert.deepEqual([r.a.acts().filter((x) => x.role === 'builder').length, r.ctx.state.slices['05-01'].state, r.ctx.state.slices['05-01'].salvage ?? []], [1, 'merged', []], r.log());

  // Stop here, the change cleared, then the phase started again: the same branch is merged
  const s = await rig(t, { slices: { '05-01': { files: sliceFiles('a') } } });
  for (const [f, text] of Object.entries(PLANS)) s.write(f, text);
  s.commit('docs(phase-5): slice plans');
  s.ctx.state.base = s.git('rev-parse', 'HEAD');
  adoptRound(s.ctx, { round: 0 });
  s.write(NOTES, 'edited\n');
  answer(t, s.root, ['Stop here']);
  assert.equal(await runStep(s.ctx, 'build'), 'stopped', s.log());
  assert.equal(readQuestions(s.root, '5').filter((q) => q.state === 'open').length, 0, 'one card');
  s.write(NOTES, 'one\n');
  assert.equal(await runStep(s.ctx, 'build'), 'done', s.log());
  assert.equal(s.a.acts().filter((x) => x.role === 'builder').length, 1, s.log());
});

test('the card of a change left in the checkout in Russian, with a long list and names with spaces; plain words the questions module takes', () => {
  const left = ['.planning/a b.md', '.planning/c.md', 'src/d.js', 'src/e.js', 'src/f.js'];
  for (const [kind, extra, what] of [['checkout', {}, 'в рабочей папке фазы есть изменение, не сохранённое в git, и поверх него ничего нельзя слить'], ['slice', { variant: 'checkout', slice: '05-01', reason: 'checkout: x', tries: 1 }, 'готовую часть работы нельзя слить: в рабочей папке фазы есть изменение, не сохранённое в git']]) {
    const h = haltQuestion(kind, { phase: '5', lang: 'ru', facts: { ...extra, left, root: 'D:\\app' } });
    assert.equal(h.question, `Фаза 5: ${what}. Что делать сборке?`);
    assert.equal(h.context, `Не сохранено: \`.planning/a b.md\`, \`.planning/c.md\` и ещё 3. Что это снимет: вернуть как было или закоммитить в этой папке (обе команды — в подробностях). «Ещё раз» — после этого${kind === 'slice' ? ': готовая часть тогда сольётся, заново её не собирают' : ''}.`);
    assert.ok(h.details.includes('to put it back, there: git checkout HEAD -- ".planning/a b.md" .planning/c.md src/d.js src/e.js'), h.details.join('\n'));
    const q = laneQuestion({ ...h, phase: '5', id: 'ask-1', lang: 'ru' });
    assert.deepEqual([q.context, q.options.map((o) => [o.label, o.recommended])], [h.context, [['Остановить', true], ['Ещё раз', false]]]);
  }
});
