import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildRig, claudeHome } from './helpers/build-fake.mjs';
import { compactPlan } from './helpers/slices.mjs';
import { BuildFailed, haltQuestion, openBuild, runStep } from '../lib/build.mjs';
import { laneQuestion } from '../lib/questions.mjs';
import { runGsdJson } from '../lib/gsd.mjs';
import { gsdText } from '../lib/gates.mjs';
import { gsdCoreDir } from '../lib/paths.mjs';
import { needsResearch, readPhaseInfo } from '../lib/phase-signals.mjs';
import { rolePrompt } from '../lib/roles.mjs';
import { formatProblems } from '../lib/slice-lint.mjs';
import { LEAN_RESEARCH_RULE } from '../lib/lane-prompt.mjs';
import { readQuestions } from '../lib/questions.mjs';
import { answerQuestion } from '../lib/answers.mjs';

const H = claudeHome();
after(() => H.restore());
const REL = '.planning/phases/05-demo';
const PLAN1 = compactPlan({ id: '05-01' });
const PLAN2 = compactPlan({ id: '05-02', wave: 2, deps: ['05-01'], files: ['src/b.js', 'test/b.test.js'], reqs: ['DEMO-02'], decisions: ['D-02'] });
const PLANS = { [`${REL}/05-01-PLAN.md`]: PLAN1, [`${REL}/05-02-PLAN.md`]: PLAN2 };

// A rig whose gsd records its calls; ctx opened and released after the test.
async function rig(t, { project = {}, script = {}, deps = {} } = {}) {
  const calls = [];
  const holder = {};
  const gsd = (args, { json = true } = {}) => {
    calls.push(args);
    const core = gsdCoreDir(holder.root);
    return json ? runGsdJson(core, args, { cwd: holder.root }) : gsdText(core, holder.root, args);
  };
  const r = await buildRig({ project, script, deps: { gsd, ...deps } });
  holder.root = r.root;
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => ctx.release());
  return { ...r, ctx, calls };
}

// Answers the first open card of phase 5 with this option once it appears (before: run first, with the card).
function answerWhenAsked(root, option, { id = null, before = null } = {}) {
  const timer = setInterval(() => {
    const q = readQuestions(root, '5').find((x) => x.state === 'open' && (!id || x.id === id));
    if (!q) return;
    clearInterval(timer);
    before?.(q);
    answerQuestion({ root, phase: '5', id: q.id, option, by: 'pane', laneRunning: true });
  }, 20);
  return () => clearInterval(timer);
}

// #36: a CONTEXT.md with these decision bullets, and GSD's decision gate as the build path meets it: could-not-parse
// (the problem lintSlices builds from GSD 1.24's verdict) while a bullet has no colon after its id, else next().
const CTX_REL = `${REL}/05-CONTEXT.md`;
const contextWith = (...bullets) => [
  '# Phase 5: Demo Feature - Context', '', '<domain>', '## Phase Boundary', '', 'Ship the demo.', '', '</domain>', '',
  '<decisions>', '## Implementation Decisions', '', '### Demo', ...bullets, '', '</decisions>', '',
].join('\n');
const readContext = (root) => fs.readFileSync(path.join(root, ...CTX_REL.split('/')), 'utf8');
const OK = () => ({ ok: true, problems: [], edges: [] });
const GSD_MESSAGE = 'Decision coverage gate: decisions could not be fully parsed — one or more `- **D-NN ...**` bullets appear malformed (missing `:` or ` — ` separator). Fix the bullet format so all decisions can be read before re-running the gate.';
function decisionLint(unreadable = /^- \*\*(D-\d+)(?:[ .][^:*\r\n]*)?\*\*/gm, next = OK) {
  return (root) => {
    const text = readContext(root);
    const hits = [...text.matchAll(unreadable)];
    if (!hits.length) return next();
    const ids = hits.map((m) => m[1]);
    const bullets = hits.map((m) => text.slice(m.index).split(/\r?\n/)[0]);
    return { ok: false, problems: [{ plan: null, kind: 'decisions', detail: `GSD cannot read ${ids.length} decision bullets of 05-CONTEXT.md: ${ids.join(', ')}`, unreadable: { file: '05-CONTEXT.md', ids, bullets, message: GSD_MESSAGE } }], edges: [] };
  };
}

test('begin records the phase base and begins the phase in GSD', async (t) => {
  const { root, git, ctx, calls, lines } = await rig(t);
  assert.equal(await runStep(ctx, 'begin'), 'done');
  assert.ok(calls.some((a) => JSON.stringify(a) === JSON.stringify(['query', 'state.begin-phase', '--phase', '5', '--name', 'Demo Feature', '--plans', '0'])));
  assert.equal(ctx.state.base, git('rev-parse', 'HEAD'));
  assert.ok(lines.some((l) => / phase 5 build: warn: state-sync: /.test(l)), lines.join('\n'));
  // B5 demo: GSD's begin-phase answers --raw with a bare true, which is no failure
  assert.equal(lines.some((l) => /warn: state\.begin-phase/.test(l)), false, lines.join('\n'));
  assert.equal(await runStep(ctx, 'begin'), 'done');
  assert.equal(root, ctx.root);
});

test('discuss: skipped with a CONTEXT.md; otherwise one session runs GSD\'s assumptions workflow with --auto', async (t) => {
  const a = await rig(t);
  assert.equal(await runStep(a.ctx, 'discuss'), 'skipped');
  assert.equal(a.ctx.state.steps.discuss.why, 'CONTEXT.md exists');
  assert.deepEqual(a.a.acts(), []);

  const ctxText = fs.readFileSync(path.join(a.phaseDir, '05-CONTEXT.md'), 'utf8');
  const b = await rig(t, { project: { context: false }, script: { context: { path: `${REL}/05-CONTEXT.md`, text: ctxText } } });
  assert.equal(await runStep(b.ctx, 'discuss'), 'done');
  assert.deepEqual(b.a.acts().map((x) => x.role), ['discuss']);
  const call = b.f.calls()[0];
  const core = gsdCoreDir(b.root).split(path.sep).join('/');
  assert.ok(call.stdin.startsWith(`Read and execute ${core}/workflows/discuss-phase-assumptions.md with the arguments "5 --auto".`), call.stdin);
  assert.match(call.stdin, /skip the workflow's auto_advance step/);
  // #36: the decision bullets in the form GSD's template shows and its parser reads
  assert.ok(call.stdin.includes("Write every decision bullet of CONTEXT.md in the form the workflow's template shows, `- **D-01:** <the decision>` (a title, when there is one, goes after the colon: `- **D-01: Title.** <the decision>`): GSD's decision-coverage gate cannot read a bullet without that colon."), call.stdin);
  assert.match(call.stdin, /## OWNER QUESTION\nQuestion: <one line>/);
  assert.equal(call.argv[call.argv.indexOf('--effort') + 1], 'high');
  assert.equal(call.argv.includes('--agent'), false);

  const c = await rig(t, { project: { context: false } });
  await assert.rejects(runStep(c.ctx, 'discuss'), (err) => err instanceof BuildFailed && err.message === 'discuss produced no CONTEXT.md');
});

// #36: the session committed decision bullets GSD cannot read: a follow-up commit gives them the colon GSD reads
test('discuss: decision bullets GSD cannot read get the colon in a commit of their own', async (t) => {
  const bad = contextWith('- **D-05-01 Greet takes a name.** greet() returns Hello', '- **D-05-02** farewell prints bye', '- **D-05-03:** logs nothing');
  const { git, ctx, lines, root } = await rig(t, { project: { context: false }, script: { context: { path: CTX_REL, text: bad } } });
  assert.equal(await runStep(ctx, 'discuss'), 'done');
  assert.deepEqual(git('log', '-2', '--format=%s').split('\n'), ['docs(phase-5): decisions in the form GSD reads', 'docs(05): capture phase context']);
  assert.deepEqual(git('show', '--name-only', '--format=', 'HEAD').split('\n'), [CTX_REL]);
  assert.equal(readContext(root), contextWith('- **D-05-01: Greet takes a name.** greet() returns Hello', '- **D-05-02:** farewell prints bye', '- **D-05-03:** logs nothing'));
  assert.equal(git('status', '--porcelain'), '');
  assert.ok(lines.some((l) => l.endsWith(`build: decisions: 2 bullet(s) of ${CTX_REL} rewritten into the form GSD reads (D-05-01, D-05-02)`)), lines.join('\n'));

  // bullets GSD reads: one commit, the session's, and nothing logged
  const good = await rig(t, { project: { context: false }, script: { context: { path: CTX_REL, text: contextWith('- **D-01:** greet takes a name') } } });
  assert.equal(await runStep(good.ctx, 'discuss'), 'done');
  assert.equal(good.git('log', '-1', '--format=%s'), 'docs(05): capture phase context');
  assert.equal(good.lines.some((l) => /decisions: \d+ bullet/.test(l)), false);
});

test('research: by the phase\'s signals', async (t) => {
  const a = await rig(t);
  assert.equal(await runStep(a.ctx, 'research'), 'skipped');
  assert.equal(a.ctx.state.steps.research.why, needsResearch(readPhaseInfo(a.root, '5')).why);

  const b = await rig(t, { script: { research: { path: `${REL}/05-RESEARCH.md`, text: '# Research\n' } } });
  const roadmap = path.join(b.root, '.planning', 'ROADMAP.md');
  fs.writeFileSync(roadmap, fs.readFileSync(roadmap, 'utf8').replace('**Goal**: Ship the demo', '**Goal**: Ship the demo through the Stripe API'));
  b.commit('docs: stripe');
  assert.equal(await runStep(b.ctx, 'research'), 'done');
  const call = b.f.calls()[0];
  assert.equal(call.argv[call.argv.indexOf('--agent') + 1], 'gsd-phase-researcher');
  assert.equal(call.argv[call.argv.indexOf('--effort') + 1], 'medium');
  for (const s of ['Research how to implement Phase 5: Demo Feature', `Write to: ${REL}/05-RESEARCH.md`, LEAN_RESEARCH_RULE, 'Keep RESEARCH.md under 25 KB.']) assert.ok(call.stdin.includes(s), s);
  assert.equal(b.git('log', '-1', '--format=%s'), 'docs(phase-5): research');

  const c = await rig(t);
  c.write(`${REL}/05-RESEARCH.md`, '# Research\n');
  c.commit('docs: research');
  assert.equal(await runStep(c.ctx, 'research'), 'skipped');
  assert.equal(c.ctx.state.steps.research.why, 'RESEARCH.md exists');
  const d = await rig(t);
  d.write(`${REL}/05-RESEARCH.md`, '# Research\n');
  assert.equal(await runStep(d.ctx, 'research'), 'done');
  assert.equal(d.git('log', '-1', '--format=%s'), 'docs(phase-5): research');
  assert.deepEqual(d.a.acts(), []);
});

test('slice: plans written, checked, committed', async (t) => {
  const { root, git, f, ctx } = await rig(t, { script: { plans: PLANS } });
  const expected = rolePrompt('slicer', { root, phase: '5', contextPath: `${REL}/05-CONTEXT.md`, lang: 'en' });
  assert.equal(await runStep(ctx, 'slice'), 'done');
  assert.equal(git('log', '-1', '--format=%s'), 'docs(phase-5): slice plans');
  assert.deepEqual(git('show', '--name-only', '--format=', 'HEAD').split('\n').sort(), [`${REL}/05-01-PLAN.md`, `${REL}/05-02-PLAN.md`]);
  assert.deepEqual(Object.entries(ctx.state.slices).map(([id, s]) => [id, s.state]), [['05-01', 'waiting'], ['05-02', 'waiting']]);
  assert.deepEqual(ctx.state.edges, [{ from: '05-01', to: '05-02', kind: 'depends', why: '' }]);
  assert.equal(f.calls()[0].stdin, expected);
});

test('slice: one revision by the same session, then a held card', async (t) => {
  const P = [{ plan: '05-01', kind: 'tasks', detail: 'no task' }];
  let n = 0;
  const once = (r) => (++n === 1 ? { ok: false, problems: P, edges: [] } : { ok: true, problems: [], edges: [] });
  const a = await rig(t, { script: { plans: PLANS }, deps: { lint: () => once() } });
  assert.equal(await runStep(a.ctx, 'slice'), 'done');
  const [first, second] = a.f.calls();
  assert.equal(second.stdin, formatProblems(P));
  assert.deepEqual(second.argv.slice(-2), ['--resume', a.ctx.state.steps.slice.session.id]);
  assert.equal(a.ctx.state.steps.slice.revised, true);
  assert.ok(first);

  const bad = () => ({ ok: false, problems: P, edges: [] });
  const b = await rig(t, { script: { plans: PLANS }, deps: { lint: bad } });
  const stop = answerWhenAsked(b.root, 2);
  t.after(stop);
  assert.equal(await runStep(b.ctx, 'slice'), 'done');
  const card = readQuestions(b.root, '5')[0];
  assert.equal(card.held, true);
  assert.match(card.question, /automatic check of the work plan/);
  assert.equal(b.git('log', '-1', '--format=%s'), 'docs(phase-5): slice plans');

  let k = 0;
  const c = await rig(t, { script: { plans: PLANS }, deps: { lint: () => (++k <= 2 ? bad() : { ok: true, problems: [], edges: [] }) } });
  const stop2 = answerWhenAsked(c.root, 1);
  t.after(stop2);
  assert.equal(await runStep(c.ctx, 'slice'), 'done');
  assert.deepEqual(readQuestions(c.root, '5').map((q) => [q.held, q.state]), [[true, 'delivered']]);
  const fresh = c.f.calls().filter((x) => !x.argv.includes('--resume'));
  assert.equal(fresh.length, 2, 'Try again starts a new slicer session');
});

test('slice: a check that could not run is no revision', async (t) => {
  const lint = () => ({ ok: false, problems: [{ plan: null, kind: 'gsd', detail: 'GSD core not found' }], edges: [] });
  const { f, ctx } = await rig(t, { script: { plans: PLANS }, deps: { lint } });
  await assert.rejects(runStep(ctx, 'slice'), (err) => err instanceof BuildFailed && /^gsd-tools could not check the slices: GSD core not found$/.test(err.message));
  assert.equal(f.calls().filter((x) => x.argv.includes('--resume')).length, 0);
});

test('slice: a CONTEXT GSD cannot read goes to the owner, not back to the slicer', async (t) => {
  const lint = () => ({ ok: false, problems: [{ plan: null, kind: 'decisions', detail: 'could-not-parse' }], edges: [] });
  const { root, f, ctx } = await rig(t, { script: { plans: PLANS }, deps: { lint } });
  const stop = answerWhenAsked(root, 1);
  t.after(stop);
  assert.equal(await runStep(ctx, 'slice'), 'done');
  assert.equal(f.calls().filter((x) => x.argv.includes('--resume')).length, 0);
  const [card] = readQuestions(root, '5');
  assert.equal(readQuestions(root, '5').length, 1);
  // #5: a new slicer session would meet the same CONTEXT: the card never recommends Try again (laneQuestion puts the
  // recommended option first) and says no correction ran
  assert.deepEqual(card.options.map((o) => [o.label, o.recommended]), [['Go on', true], ['Try again', false], ['Stop here', false]]);
  assert.match(card.question, /finds problems that writing the plan again cannot fix/);
  assert.match(card.context, /Try again would end the same way/);
});

// #36 (a CONTEXT from the prep path, the owner or an older turbo, a gap round's too): could-not-parse is repaired and
// committed before the revision is skipped for it, and the round goes on as if the check had found what is left
test('slice: decision bullets GSD cannot read are repaired and committed; the revision still runs for the slicer\'s own problems', async (t) => {
  const mine = { plan: '05-01', kind: 'tasks', detail: 'no tasks' };
  let n = 0;
  const lint = decisionLint(undefined, () => (++n === 1 ? { ok: false, problems: [mine], edges: [] } : OK()));
  const { root, git, write, commit, f, ctx, lines } = await rig(t, { script: { plans: PLANS }, deps: { lint } });
  write(CTX_REL, contextWith('- **D-01 Greet.** greet takes a name', '- **D-02** farewell prints bye'));
  commit('docs(05): context from the prep path');
  assert.equal(await runStep(ctx, 'slice'), 'done');
  assert.deepEqual(readQuestions(root, '5'), [], 'no card');
  assert.equal(readContext(root), contextWith('- **D-01: Greet.** greet takes a name', '- **D-02:** farewell prints bye'));
  assert.deepEqual(git('log', '-2', '--format=%s').split('\n'), ['docs(phase-5): slice plans', 'docs(phase-5): decisions in the form GSD reads']);
  assert.deepEqual(git('show', '--name-only', '--format=', 'HEAD~1').split('\n'), [CTX_REL], 'the repair commit holds the CONTEXT alone');
  assert.deepEqual(f.calls().filter((x) => x.argv.includes('--resume')).map((x) => x.stdin), [formatProblems([mine])]);
  assert.ok(lines.some((l) => l.endsWith(`build: decisions: 2 bullet(s) of ${CTX_REL} rewritten into the form GSD reads (D-01, D-02)`)), lines.join('\n'));
});

test('slice: a CONTEXT that stays unreadable halts with a card that names its bullets; a correction made at the card is committed', async (t) => {
  const { root, git, write, commit, f, ctx } = await rig(t, { script: { plans: PLANS }, deps: { lint: decisionLint() } });
  write(CTX_REL, contextWith('- **D-01:** greet takes a name', '- **D-03.** logs nothing'));
  commit('docs(05): context by hand');
  let card = null;
  const stop = answerWhenAsked(root, 2, {
    before: (q) => {
      card = q;
      write(CTX_REL, contextWith('- **D-01:** greet takes a name', '- **D-03:** logs nothing'));
    },
  });
  t.after(stop);
  assert.equal(await runStep(ctx, 'slice'), 'done');
  assert.deepEqual(card.options.map((o) => [o.label, o.recommended]), [['Go on', true], ['Try again', false], ['Stop here', false]]);
  assert.match(card.question, /finds problems that writing the plan again cannot fix/);
  assert.equal(card.context, "Problems left in the work plan: 1. Go on takes the plan as it is. Decisions in `05-CONTEXT.md` that GSD cannot read: 1. So it cannot check that the plan covers them, and no new plan changes that. Each decision line needs the form GSD's template shows, `- **D-01:** the decision`: correct the lines the details name, then answer Try again.");
  assert.deepEqual(card.details.slice(0, 5), [
    'decisions GSD cannot read (1): D-03',
    'cannot read: - **D-03.** logs nothing',
    'the form GSD reads: - **D-01:** the decision (a title goes after the colon: - **D-01: Title.** the decision)',
    `file: ${path.join(root, ...CTX_REL.split('/'))}`,
    `GSD: ${GSD_MESSAGE}`,
  ]);
  // the repair had nothing to rewrite; Try again took the owner's correction, committed, and a new slicer session
  assert.equal(git('log', '--format=%s').includes('decisions in the form GSD reads'), false);
  assert.deepEqual(git('log', '-2', '--format=%s').split('\n'), ['docs(phase-5): slice plans', 'docs(phase-5): context as corrected in the phase checkout']);
  assert.deepEqual(git('show', '--name-only', '--format=', 'HEAD~1').split('\n'), [CTX_REL]);
  assert.equal(git('status', '--porcelain', '--', CTX_REL), '');
  assert.equal(f.calls().filter((x) => !x.argv.includes('--resume')).length, 2);
});

// #36: what the card says stays plain words in both languages, with the phase's plan ids about
test('the work plan card of a CONTEXT GSD cannot read, in both languages', () => {
  const unreadable = { file: '05-CONTEXT.md', ids: ['D-05-01', 'D-05-02'], bullets: ['- **D-05-01 Greet.** greet takes a name', '- **D-05-02** farewell prints bye'], message: GSD_MESSAGE, where: '/w/app/.planning/phases/05-demo/05-CONTEXT.md' };
  const facts = { problems: ['phase decisions: GSD cannot read 2 decision bullets of 05-CONTEXT.md: D-05-01, D-05-02', '05-01 tasks: no tasks'], unreadable };
  const en = haltQuestion('slices', { phase: '5', lang: 'en', facts, futile: true });
  assert.equal(en.context, "Problems left in the work plan: 2. Go on takes the plan as it is. Decisions in `05-CONTEXT.md` that GSD cannot read: 2. So it cannot check that the plan covers them, and no new plan changes that. Each decision line needs the form GSD's template shows, `- **D-01:** the decision`: correct the lines the details name, then answer Try again.");
  const ru = haltQuestion('slices', { phase: '5', lang: 'ru', facts, futile: true });
  assert.equal(ru.context, 'Ошибок в плане работ осталось: 2. «Дальше» возьмёт план как есть. Решений в `05-CONTEXT.md`, которые GSD не может прочитать: 2. Поэтому он не может проверить, что план их покрывает, и новый план этого не изменит. Каждой строке решения нужен вид из шаблона GSD, `- **D-01:** решение`: исправьте строки, названные в подробностях, затем ответьте «Ещё раз».');
  for (const [lang, h] of [['en', en], ['ru', ru]]) {
    const q = laneQuestion({ ...h, phase: '5', id: 'ask-1', lang, planIds: ['05-01', '05-02'] });
    assert.equal(q.context, h.context, lang);
    assert.deepEqual(q.details, [
      'decisions GSD cannot read (2): D-05-01, D-05-02',
      'cannot read: - **D-05-01 Greet.** greet takes a name',
      'cannot read: - **D-05-02** farewell prints bye',
      'the form GSD reads: - **D-01:** the decision (a title goes after the colon: - **D-01: Title.** the decision)',
      'file: /w/app/.planning/phases/05-demo/05-CONTEXT.md',
      `GSD: ${GSD_MESSAGE}`,
      ...facts.problems,
    ], lang);
  }
  // more bullets than a card shows: five, and how many more
  const many = { ...unreadable, ids: ['D-1', 'D-2', 'D-3', 'D-4', 'D-5', 'D-6', 'D-7'], bullets: [1, 2, 3, 4, 5, 6, 7].map((k) => `- **D-${k}** x`) };
  const d = haltQuestion('slices', { phase: '5', lang: 'en', facts: { problems: [], unreadable: many }, futile: true }).details;
  assert.deepEqual(d.slice(1, 7), ['cannot read: - **D-1** x', 'cannot read: - **D-2** x', 'cannot read: - **D-3** x', 'cannot read: - **D-4** x', 'cannot read: - **D-5** x', 'and 2 more bullets GSD cannot read']);
  // a could-not-parse with no bullet named (an id grammar GSD does not read at all)
  const none = haltQuestion('slices', { phase: '5', lang: 'en', facts: { problems: ['phase decisions: x'], unreadable: { file: '05-CONTEXT.md', ids: [], bullets: [], message: 'm' } }, futile: true });
  assert.match(none.context, /GSD cannot read the decisions in `05-CONTEXT\.md`\. So it cannot check/);
  assert.equal(none.details[0], 'the form GSD reads: - **D-01:** the decision (a title goes after the colon: - **D-01: Title.** the decision)');
});

// #5: the revision is sent only what the slicer may change; one problem it may not change keeps the check from passing
test('slice: a problem in a plan this round did not write goes to no revision, and the card then recommends Go on', async (t) => {
  const mine = { plan: '05-01', kind: 'tasks', detail: 'no tasks' };
  const lint = () => ({ ok: false, problems: [mine, { plan: '05-09', kind: 'size', detail: '9000 bytes, more than 8192' }], edges: [] });
  const { root, f, ctx } = await rig(t, { script: { plans: PLANS }, deps: { lint } });
  const stop = answerWhenAsked(root, 1);
  t.after(stop);
  assert.equal(await runStep(ctx, 'slice'), 'done');
  const revisions = f.calls().filter((x) => x.argv.includes('--resume'));
  assert.deepEqual(revisions.map((x) => x.stdin), [formatProblems([mine])]);
  const [card] = readQuestions(root, '5');
  assert.deepEqual(card.options.map((o) => o.label), ['Go on', 'Try again', 'Stop here']);
});

test('slice: adopted GSD plans skip the slicer', async (t) => {
  const { write, commit, a, ctx } = await rig(t, { project: { config: { build: { adopt_plans: true } } } });
  write(`${REL}/05-01-PLAN.md`, PLAN1);
  write(`${REL}/05-02-PLAN.md`, PLAN2);
  commit('docs: GSD plans');
  assert.equal(await runStep(ctx, 'slice'), 'skipped');
  assert.equal(ctx.state.steps.slice.why, 'GSD plans adopted (2)');
  assert.deepEqual(a.acts(), []);
  assert.deepEqual(Object.keys(ctx.state.slices), ['05-01', '05-02']);
});
