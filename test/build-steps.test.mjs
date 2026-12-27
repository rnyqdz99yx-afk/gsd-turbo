import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildRig, claudeHome } from './helpers/build-fake.mjs';
import { compactPlan } from './helpers/slices.mjs';
import { BuildFailed, HALT_KINDS, haltQuestion, openBuild, runStep, stepPrompt } from '../lib/build.mjs';
import { autoChoice, autoTick } from '../lib/auto-answer.mjs';
import { runGsdJson } from '../lib/gsd.mjs';
import { gsdText } from '../lib/gates.mjs';
import { gsdCoreDir } from '../lib/paths.mjs';
import { needsResearch, readPhaseInfo } from '../lib/phase-signals.mjs';
import { rolePrompt } from '../lib/roles.mjs';
import { formatProblems } from '../lib/slice-lint.mjs';
import { LEAN_RESEARCH_RULE, RESEARCH_TOPICS_RULE, ownerAnswersRule } from '../lib/lane-prompt.mjs';
import { ownerAnswersFile, takeOwnerAnswers, writeJobStatus, writeLaneStatus } from '../lib/run-status.mjs';
import { askOwner, laneQuestion, readQuestions } from '../lib/questions.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { answerQuestion } from '../lib/answers.mjs';

const H = claudeHome();
after(() => H.restore());
const REL = '.planning/phases/05-demo';
const PLAN1 = compactPlan({ id: '05-01' });
const PLAN2 = compactPlan({ id: '05-02', wave: 2, deps: ['05-01'], files: ['src/b.js', 'test/b.test.js'], reqs: ['DEMO-02'], decisions: ['D-02'] });
const PLANS = { [`${REL}/05-01-PLAN.md`]: PLAN1, [`${REL}/05-02-PLAN.md`]: PLAN2 };

// A rig whose gsd records its calls; ctx opened and released after the test. refuse(args, root): a text gsd-tools
// answers instead of running (null: it runs), as a commit GSD refused.
async function rig(t, { project = {}, script = {}, deps = {}, refuse = () => null } = {}) {
  const calls = [];
  const holder = {};
  const gsd = (args, { json = true } = {}) => {
    calls.push(args);
    const refused = refuse(args, holder.root);
    if (refused !== null) return refused;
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

// The phase's own lane on the build path starts before its prep ran again on the owner's answers: the same words
test('discuss: the owner\'s answers to what the phase\'s prep stopped for are named in its prompt by the prep\'s own words; without them the prompt is as before', async (t) => {
  const text = fs.readFileSync(path.join((await rig(t)).phaseDir, '05-CONTEXT.md'), 'utf8');
  const prompts = [];
  for (const answered of [false, true]) {
    const r = await rig(t, { project: { context: false }, script: { context: { path: CTX_REL, text } } });
    writeJobStatus(r.root, { kind: 'prep', phase: '5' }, 'owner-needed', { reason: 'D-03' });
    if (answered) takeOwnerAnswers(r.root, '5', { text: 'D-03: everybody', by: 'session' });
    // the lane's launch writes over the prep's record; the answers stay
    writeLaneStatus(r.root, '5', 'running');
    assert.equal(await runStep(r.ctx, 'discuss'), 'done');
    prompts.push([r.f.calls()[0].stdin, ownerAnswersRule('5', ownerAnswersFile(r.root, '5').replace(/\\/g, '/'))]);
  }
  assert.ok(!prompts[0][0].includes('owner-answers'), prompts[0][0]);
  assert.ok(prompts[1][0].includes(`\n\n${prompts[1][1]}\n\n`), prompts[1][0]);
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

// v0.13.6 (a live run: five topics left to the research in one sentence, and the step was skipped)
test('research: topics the discussion left in a sentence start the researcher, which is told them; the discussion is asked for a list', async (t) => {
  const left = "Not done here. Left to the phase's research: what the printer answers with no ink, and how it names a paper size.";
  const r = await rig(t, { script: { research: { path: `${REL}/05-RESEARCH.md`, text: '# Research\n' } } });
  r.write(`${REL}/05-DISCUSSION-LOG.md`, `# Log\n\n## External Research\n\n${left}\n`);
  r.commit('docs: log');
  assert.equal(await runStep(r.ctx, 'research'), 'done');
  const call = r.f.calls()[0];
  assert.equal(call.argv[call.argv.indexOf('--agent') + 1], 'gsd-phase-researcher');
  assert.ok(call.stdin.includes(`**Topics the discussion left to this research (MUST answer):**\n- ${left}\n</additional_context>`), call.stdin);
  assert.ok(stepPrompt('discuss', { core: 'C:/gsd', phase: '5', lang: 'en' }).includes(RESEARCH_TOPICS_RULE));
  assert.ok(fs.readFileSync('skills/turbo-phase/SKILL.md', 'utf8').includes(RESEARCH_TOPICS_RULE), 'the other path is told the same');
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
  assert.equal(call.argv[call.argv.indexOf('--effort') + 1], 'high');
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
  const { stdin } = f.calls()[0];
  assert.equal(stdin.slice(0, expected.length), expected);
  assert.match(stdin.slice(expected.length), /^\nTime limit: [^\n]*\n$/, '#69');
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
  assert.equal(card.context, "GSD cannot read one decision in `05-CONTEXT.md`: `D-03`. Each needs a colon right after its number, as in `- **D-01:** the decision`. Until then nothing checks that the work plan covers them, and a new plan does not change that. Go on (recommended) keeps the plan as it is, without that check. Try again helps only once those lines are corrected in the phase's copy of that file (path in the details): the plan is then written again and checked. Stop here: the phase waits.");
  assert.deepEqual(card.details.slice(0, 5), [
    'decisions GSD cannot read (1): D-03',
    'cannot read: - **D-03.** logs nothing',
    'the form GSD reads: - **D-01:** the decision (a title goes after the colon: - **D-01: Title.** the decision)',
    `file: ${path.join(root, ...CTX_REL.split('/'))}`,
    `GSD: ${GSD_MESSAGE}`,
  ]);
  // the repair had nothing to rewrite; Try again took the owner's correction, committed, and a new slicer session
  assert.equal(git('log', '--format=%s').includes('decisions in the form GSD reads'), false);
  assert.deepEqual(git('log', '-2', '--format=%s').split('\n'), ['docs(phase-5): slice plans', 'docs(phase-5): context corrected at the work plan card']);
  assert.deepEqual(git('show', '--name-only', '--format=', 'HEAD~1').split('\n'), [CTX_REL]);
  assert.equal(git('status', '--porcelain', '--', CTX_REL), '');
  assert.equal(f.calls().filter((x) => !x.argv.includes('--resume')).length, 2);
  assert.equal(ctx.state.steps.slice.contextCard, undefined, 'the mark of that card is gone with its round');
});

// review of #36, finding 3: only a plan card on decisions GSD cannot read lets the round commit a CONTEXT changed in
// the checkout; any other change (a slicer that dropped a decision, an unfinished edit) stays as it is, as in 0.11.10, and
// is the owner's to settle right then (settleCheckout, test/build-left.test.mjs), never first at a slice's merge
test('slice: a CONTEXT changed in the checkout with no card on its decisions is not committed with the plans', async (t) => {
  const { root, git, write, ctx } = await rig(t, { script: { plans: PLANS }, deps: { lint: () => OK() } });
  write(CTX_REL, contextWith('- **D-01:** greet takes a name'));
  const stop = answerWhenAsked(root, 1); // Stop here, that card's first and recommended option
  t.after(stop);
  assert.equal(await runStep(ctx, 'slice'), 'stopped');
  assert.equal(git('log', '-1', '--format=%s'), 'docs(phase-5): slice plans');
  assert.ok(readQuestions(root, '5')[0].details.includes(`not committed (1): ${CTX_REL}`));
  assert.equal(git('log', '--format=%s').includes('context corrected at the work plan card'), false);
  assert.match(git('status', '--porcelain', '--', CTX_REL), /^ M /);
  assert.equal(readContext(root), contextWith('- **D-01:** greet takes a name'));
  assert.equal(ctx.state.steps.slice.contextCard, undefined);
});

// review of #36, finding 7: a repair GSD would not commit is undone (the file and the index), the round goes on as if
// nothing was repaired, and the card names the bullets; the build never fails on it
test('slice: a repair that cannot be committed is undone, and the card names the bullets', async (t) => {
  // refused as a pre-commit hook refuses: after GSD staged the files, so the repair is in the index too
  const refuse = (args, root) => {
    if (args[0] !== 'commit' || !/decisions in the form GSD reads/.test(args[1])) return null;
    execFileSync('git', ['add', '-A', '--', ...args.slice(args.indexOf('--files') + 1)], { cwd: root, stdio: 'pipe' });
    return '{"committed":false,"reason":"pre-commit hook refused"}';
  };
  const { root, git, write, commit, ctx, lines } = await rig(t, { script: { plans: PLANS }, deps: { lint: decisionLint() }, refuse });
  const bad = contextWith('- **D-01 Greet.** greet takes a name', '- **D-02** farewell prints bye');
  write(CTX_REL, bad);
  commit('docs(05): context from the prep path');
  let card = null;
  const stop = answerWhenAsked(root, 1, { before: (q) => { card = q; } });
  t.after(stop);
  assert.equal(await runStep(ctx, 'slice'), 'done');
  assert.equal(readContext(root), bad);
  assert.equal(git('status', '--porcelain', '--', CTX_REL), '', 'neither the file nor the index keeps the repair');
  assert.equal(git('diff', '--cached', '--name-only'), '', 'nothing left staged');
  assert.ok(lines.some((l) => l.endsWith(`build: warn: decisions: the repair of 2 bullet(s) of ${CTX_REL} could not be committed (gsd-tools commit "docs(phase-5): decisions in the form GSD reads": pre-commit hook refused); the file is back as it was`)), lines.join('\n'));
  assert.ok(card.context.startsWith('GSD cannot read 2 decisions in `05-CONTEXT.md`: `D-01`, `D-02`.'), card.context);
  assert.deepEqual(card.details.slice(0, 3), ['decisions GSD cannot read (2): D-01, D-02', 'cannot read: - **D-01 Greet.** greet takes a name', 'cannot read: - **D-02** farewell prints bye']);
  // Go on: the plans as they are; the CONTEXT as it was is committed already, so nothing more of it
  assert.equal(git('log', '-1', '--format=%s'), 'docs(phase-5): slice plans');
  assert.equal(git('log', '--format=%s').includes('decisions in the form GSD reads'), false);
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

// The step's sessions end as `ends` says, in order (what a SessionResult holds of a failed run); after them they run for
// real. Returns how many were started.
function failing(ctx, ends) {
  const real = ctx.deps.runSession;
  const seen = { n: 0 };
  ctx.deps.runSession = async (o) => {
    seen.n += 1;
    if (!ends.length) return real(o);
    o.onStart({ sessionId: `gone-${seen.n}`, pid: null, transcript: null });
    return { sessionId: `gone-${seen.n}`, result: null, messages: [], usage: {}, exitCode: 1, timedOut: false, stalled: false, waiting: null, wallMs: 1, ownerQuestion: null, isError: true, accountStop: null, stderrTail: '', ...ends.shift() };
  };
  return seen;
}
const cardsOf = (root) => readQuestions(root, '5');

// v0.13.2: a restart of the machine (Windows Update, at night) ended a step's session, the build started the next one into
// the shutdown, and after the restart the phase stood on «failed twice» until a person came. A slice was spared that since
// v0.10; a step was not.
test('a step\'s session that a shutdown of the machine ended is no try: it starts again after a pause, twice at most, with no card', { timeout: 90000 }, async (t) => {
  const SHUTDOWN = { exitCode: 0xC000013A };
  const a = await rig(t, { script: { plans: PLANS }, deps: { lint: OK } });
  a.ctx.deps.interruptGraceMs = 40;
  const n = failing(a.ctx, [SHUTDOWN, { exitCode: 1 }, SHUTDOWN]);
  assert.equal(await runStep(a.ctx, 'slice'), 'done');
  assert.deepEqual([n.n, cardsOf(a.root)], [4, []], 'two shutdowns and one failure: still one try left');
  assert.equal(a.lines.filter((l) => l.endsWith('slicer session ended by a shutdown of the machine (exit 3221225786): not counted as a try')).length, 2, a.lines.join('\n'));

  // a third such end is a failure like any other
  const b = await rig(t, { script: { plans: PLANS }, deps: { lint: OK } });
  b.ctx.deps.interruptGraceMs = 1;
  failing(b.ctx, Array(4).fill(SHUTDOWN));
  t.after(answerWhenAsked(b.root, 1));
  assert.equal(await runStep(b.ctx, 'slice'), 'done');
  assert.equal(cardsOf(b.root).length, 1);
});

// v0.13.2 (live run 2026-11-30): the login expired at night; the slicer ended twice within seconds, and the card said only
// that the last try ended with an error. Try again, recommended, failed the same way, card after card.
test('a step\'s session the account stopped is not tried twice, and its card names the way out', { timeout: 90000 }, async (t) => {
  for (const [accountStop, en, ru] of [
    [{ kind: 'auth', limit: null, resets: null }, /`\/login`/, /`\/login`/],
    [{ kind: 'payment', limit: null, resets: null }, /payment or credit/, /оплат/],
  ]) {
    const a = await rig(t, { script: { plans: PLANS }, deps: { lint: OK } });
    const n = failing(a.ctx, [{ accountStop }]);
    let asked = null;
    t.after(answerWhenAsked(a.root, 1, { before: (q) => { asked = { ...q, started: n.n }; } }));
    assert.equal(await runStep(a.ctx, 'slice'), 'done');
    assert.equal(asked.started, 1, 'no second try before the card');
    assert.match(asked.context, en);
    assert.doesNotMatch(`${asked.question} ${asked.context}`, /failed twice|ended with an error/);
    assert.equal(asked.autoOk, false, 'only the owner can settle it');
    assert.match(haltQuestion('session', { phase: '5', lang: 'ru', facts: { variant: 'account', ended: 'exit 1', why: accountStop.kind === 'auth' ? 'the login of the account expired: run /login' : 'the account cannot be used: its payment or its credit has to be settled' } }).context, ru);
  }
  const limit = haltQuestion('session', { phase: '5', facts: { variant: 'account', ended: 'exit 1', why: 'the usage limit of the account did not reset in the waits allowed' } });
  assert.match(limit.context, /usage limit/);
});

// #68
test('#68: a step\'s session that could not reach the API is no failed try; the card after the waits allowed names the API error and is the owner\'s', { timeout: 90000 }, async (t) => {
  const REACH = "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)";
  const DOWN = { apiError: REACH, accountStop: { kind: 'network', limit: null, resets: null, error: REACH } };
  const deps = { lint: OK, limitLookMs: 5, networkLookMs: 10, apiAnswers: async () => true };
  // the network, then a failure of its own in the same session: one try; the next session is the second
  const a = await rig(t, { script: { plans: PLANS }, deps });
  const n = failing(a.ctx, [DOWN]);
  const resumed = [];
  a.ctx.deps.resumeSession = async (id) => {
    resumed.push(id);
    return { sessionId: id, result: null, messages: [], usage: {}, exitCode: 1, timedOut: false, stalled: false, waiting: null, wallMs: 1, ownerQuestion: null, isError: true, accountStop: null, stderrTail: '' };
  };
  assert.equal(await runStep(a.ctx, 'slice'), 'done');
  assert.deepEqual([n.n, resumed, cardsOf(a.root)], [2, ['gone-1'], []]);
  // the waits are over
  const b = await rig(t, { script: { plans: PLANS }, deps: { ...deps, limitMaxWaits: 0 } });
  const m = failing(b.ctx, [DOWN]);
  let asked = null;
  t.after(answerWhenAsked(b.root, 1, { before: (q) => { asked = { ...q, started: m.n }; } }));
  assert.equal(await runStep(b.ctx, 'slice'), 'done');
  assert.deepEqual([asked.started, asked.autoOk], [1, false]);
  assert.match(asked.question, /could not reach the API/);
  assert.ok(asked.details.includes(`last API error: ${REACH}`), asked.details.join('\n'));
  assert.doesNotMatch([asked.question, asked.context, ...asked.details].join('\n'), /exit 1|failed twice|ended with an error/);
  // in both languages; and any other card of a session that failed names its last API error beside its end
  for (const lang of ['en', 'ru']) {
    const h = haltQuestion('session', { phase: '5', lang, autoOk: true, facts: { variant: 'network', ended: 'exit 1', why: `the API could not be reached in the waits allowed: ${REACH}`, apiError: REACH } });
    assert.match(h.context, lang === 'ru' ? /интернет.*DNS.*прокси/ : /internet.*DNS.*proxy/);
    assert.equal(h.autoOk, undefined);
    assert.doesNotThrow(() => laneQuestion({ ...h, phase: '5', id: 'ask-1', lang }));
  }
  const other = haltQuestion('session', { phase: '5', facts: { ended: 'exit 1', apiError: 'API Error: 529 Overloaded' } });
  assert.deepEqual(other.details.slice(0, 2), ['ended: exit 1', 'last API error: API Error: 529 Overloaded']);
});

// v0.13.2: the owner's word of 2026-11-20: turbo may take «Try again» itself on the card of a step whose session crashed, ran
// out of time or stopped answering, never on any other card of a build.
test('only the card of a session that ended without an answer may be answered by turbo itself, in every wording', () => {
  for (const lang of ['en', 'ru']) {
    for (const lead of [false, true]) {
      for (const ended of ['timed out', 'stalled', 'exit 1']) {
        const facts = { role: 'verifier', step: 'verify', ended, waiting: 'its Bash call in flight: npm run deploy', stderr: 'Error: delete the database password' };
        const q = askOwner(tmpDir('halt'), '5', haltQuestion('session', { phase: '5', lang, lead, facts, autoOk: true }), { lang, keepRunning: true }).question;
        assert.deepEqual([q.autoOk, autoChoice(q, [], lang)], [true, { option: 1, condition: null }], `${lang} ${ended}`);
        assert.match(q.options[0].label, /^(?:Try again|Ещё раз)$/);
      }
    }
  }
  for (const kind of HALT_KINDS) assert.equal(haltQuestion(kind, { phase: '5', facts: {} }).autoOk, undefined, `${kind}: never by itself`);
  for (const kind of HALT_KINDS.filter((k) => k !== 'session')) assert.equal(haltQuestion(kind, { phase: '5', facts: {}, autoOk: true }).autoOk, undefined, kind);
});

test('turbo takes «Try again» itself once in a step: failed again, the card waits for the owner; a session that worked, or the owner\'s own answer, gives it back', { timeout: 90000 }, async (t) => {
  const a = await rig(t, { script: { plans: PLANS }, deps: { lint: OK } });
  const FAIL = { exitCode: 1 };
  const n = failing(a.ctx, Array(6).fill(FAIL));
  const cards = [];
  const timer = setInterval(() => {
    const q = cardsOf(a.root).find((x) => x.state === 'open' && !cards.some((c) => c.id === x.id));
    if (!q) return;
    cards.push({ id: q.id, autoOk: q.autoOk, started: n.n });
    const config = { owner: { auto_answer_minutes: 10 }, lang: 'en' };
    autoTick({ root: a.root, config, deps: { log: () => {}, notify: async () => {} } }, new Date(Date.now() + 11 * 60000), { laneRunning: true }).then((taken) => {
      cards.at(-1).auto = taken.length;
      if (!taken.length) answerQuestion({ root: a.root, phase: '5', id: q.id, option: 1, by: 'pane', laneRunning: true });
    });
  }, 20);
  t.after(() => clearInterval(timer));
  assert.equal(await runStep(a.ctx, 'slice'), 'done');
  assert.deepEqual(cards.map(({ autoOk, started, auto }) => [autoOk, started, auto]), [[true, 2, 1], [false, 4, 0], [true, 6, 1]]);
  assert.equal(a.ctx.state.steps.slice.autoRetried, undefined, 'a session that worked clears the mark');
});
