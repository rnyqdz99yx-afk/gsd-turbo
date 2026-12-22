import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { OWNER_BLOCK, buildRig, claudeHome, claudeShim, sliceFiles } from './helpers/build-fake.mjs';
import { compactPlan } from './helpers/slices.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { gitIn } from './helpers/slots.mjs';
// the installed GSD, looked up (at import) before CLAUDE_CONFIG_DIR is redirected
import { NO_REAL_GSD, REAL_CORE } from './helpers/real-gsd.mjs';
import { openBuild, runSliceAhead, runStep } from '../lib/build.mjs';
import { buildStateFile } from '../lib/build-queue.mjs';
import { aheadAlive, aheadFile, aheadNow, aheadPlans, aheadRunner, aheadWorktree, dropAhead, filesRead, readAhead, startAhead } from '../lib/slice-ahead.mjs';
import { answerQuestion } from '../lib/answers.mjs';
import { writeAttend } from '../lib/attend.mjs';
import { loadConfig } from '../lib/config.mjs';
import { readJson } from '../lib/fsx.mjs';
import { appendInbox } from '../lib/inbox.mjs';
import { gsdCoreDir, runDir } from '../lib/paths.mjs';
import { readQuestions } from '../lib/questions.mjs';
import { prepareSlot, releaseSlot, setupSlots } from '../lib/slots.mjs';

// prep.slice_ahead: phase 4 runs in slot 1, its build step done; the plans of phase 5 are written on its code meanwhile,
// and phase 5's slice step takes them after the merge, or throws them away.

const H = claudeHome();
after(() => H.restore());
const REL = '.planning/phases/05-demo';
const PLAN = (n) => `${REL}/05-0${n}-PLAN.md`;
const plan = (n, file, o = {}) => compactPlan({ id: `05-0${n}`, files: [`src/${file}.js`, `test/${file}.test.js`], ...o });
const PLANS = { [PLAN(1)]: plan(1, 'a'), [PLAN(2)]: plan(2, 'b', { reqs: ['DEMO-02'], decisions: ['D-02'] }), [PLAN(3)]: plan(3, 'c') };
const CONTEXT = `${REL}/05-CONTEXT.md`;

// slots 1: phase 5 gets the slot phase 4 had, the very clone that held the worktree; 2: a clone of its own
// core: a GSD core other than the fake one
async function rig(t, { script = {}, slots = 1, core = null } = {}) {
  const r = await buildRig({ project: { config: { max_lanes: slots, prep: { slice_ahead: true } } }, script: { plans: PLANS, ...script }, deps: core ? { core } : {} });
  const { root } = r;
  if (core) fs.rmSync(path.join(root, '.claude', 'gsd-core'), { recursive: true });
  for (const f of ['a', 'b', 'c', 'x']) r.write(`src/${f}.js`, 'module.exports = 0;\n');
  r.commit('feat: the code so far');
  const cfg = loadConfig(root);
  const slotDeps = { claudeJson: path.join(tmpDir('home'), '.claude.json'), config: cfg, run: () => ({ code: 0, tail: '' }) };
  setupSlots(root, cfg, slotDeps);
  const prepare = (k, phase) => prepareSlot(root, k, { kind: 'phase', phase }, slotDeps).path;
  const lane = prepare(1, '4');
  const put = (dir, files, message) => {
    for (const [f, text] of Object.entries(files)) {
      const abs = path.join(dir, ...f.split('/'));
      if (text === null) fs.rmSync(abs);
      else {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, text);
      }
    }
    gitIn(dir, 'add', '-A');
    gitIn(dir, 'commit', '-q', '-m', message);
    return gitIn(dir, 'rev-parse', 'HEAD');
  };
  const sha = put(lane, { 'src/n.js': 'module.exports = 4;\n' }, 'feat(04-01): build');
  const h = {
    ...r, lane, sha, put, prepare,
    core: core ?? gsdCoreDir(root),
    log: () => r.lines.join('\n'),
    start: () => startAhead(root, { phase: '5', from: { phase: '4', root: lane } }, { launch: () => ({ pid: 1 }), log: (l) => r.lines.push(l) }),
    ahead: () => runSliceAhead({ root, phase: '5', deps: r.deps }),
    slicers: () => r.a.acts().filter((a) => a.role === 'slicer').length,
    // phase 4 ends: its last commits, its merge into main as lib/merge.mjs makes it, its slot given back
    merge(fixes = {}) {
      if (Object.keys(fixes).length) put(lane, fixes, 'fix(04): the review');
      r.git('fetch', '-q', lane, 'turbo/p4');
      r.git('merge', '-q', '--no-ff', '--no-edit', '-m', 'Merge phase 4 (turbo lane 1)', 'FETCH_HEAD');
      releaseSlot(root, 1, { outcome: 'merged', config: cfg });
    },
    // phase 5 in a slot of its own, up to its slice step
    async phase5(k = slots) {
      const slot = prepare(k, '5');
      const ctx = await openBuild(slot, '5', { resume: fs.existsSync(buildStateFile(runDir(root), '5')), deps: { core: h.core, ...r.deps } });
      t.after(() => ctx.release());
      for (const step of ['begin', 'discuss', 'research']) await runStep(ctx, step);
      return { slot, ctx, read: (f) => fs.readFileSync(path.join(slot, ...f.split('/')), 'utf8'), log: () => gitIn(slot, 'log', '--format=%s').split('\n') };
    },
    costs: () => (readJson(path.join(runDir(root), 'cost-p5.json'), null)?.sessions ?? []).map((s) => s.step),
    // nothing of a slicing ahead is left: no record, plans, worktree, branch or runner
    gone() {
      assert.deepEqual([aheadFile(root, '5'), aheadPlans(root, '5'), aheadWorktree(root, '5'), aheadRunner(root, '5')].filter((f) => fs.existsSync(f)), []);
      assert.equal(gitIn(lane, 'worktree', 'list').split('\n').length, 1);
      assert.deepEqual(gitIn(lane, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').filter((b) => b !== 'main' && !b.startsWith('turbo/p')), []);
    },
  };
  return h;
}
const until = async (h, ok, ms = 60000) => {
  for (const end = Date.now() + ms; !ok() && Date.now() < end;) await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.ok(ok(), h.log());
};
const ready = async (h) => {
  h.start();
  assert.deepEqual(await h.ahead(), { outcome: 'ready', why: '' }, h.log());
};

test('the plans are written on the running phase\'s code with the main branch\'s own planning files, kept beside the run and committed nowhere; the phase takes them without a session', async (t) => {
  const h = await rig(t, { slots: 2 });
  // on main only: what the phase's prep brought after phase 4 began
  h.write(CONTEXT, `${fs.readFileSync(path.join(h.root, ...CONTEXT.split('/')), 'utf8')}\nFrom the prep.\n`);
  h.commit('docs(05): prep');
  const seen = [];
  const { runSession } = h.deps;
  h.deps.runSession = (o) => {
    const at = (f) => fs.readFileSync(path.join(o.cwd, ...f.split('/')), 'utf8');
    seen.push({ cwd: o.cwd, code: at('src/n.js'), context: at(CONTEXT), head: gitIn(o.cwd, 'rev-parse', 'HEAD'), branch: gitIn(o.cwd, 'branch', '--show-current'), state: readAhead(h.root, '5').state, now: aheadNow(h.root) });
    return runSession(o);
  };
  await ready(h);
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0].cwd, seen[0].code, seen[0].head, seen[0].branch], [aheadWorktree(h.root, '5'), 'module.exports = 4;\n', h.sha, '']);
  assert.match(seen[0].context, /From the prep\./);
  assert.deepEqual([seen[0].state, seen[0].now], ['running', { phase: '5', asked: false }]);
  const rec = readAhead(h.root, '5');
  assert.deepEqual([rec.state, rec.pid, rec.plans.map((p) => p.file), rec.from], ['ready', null, ['05-01-PLAN.md', '05-02-PLAN.md', '05-03-PLAN.md'], { phase: '4', root: h.lane, sha: h.sha }]);
  assert.equal(aheadNow(h.root), null, 'a ready one says nothing');
  assert.equal(fs.existsSync(aheadWorktree(h.root, '5')), false);
  assert.equal(fs.existsSync(buildStateFile(runDir(h.root), '5')), false, 'phase 5 has not begun');
  assert.equal(h.git('ls-files', '--', REL), CONTEXT, 'no plan on main');
  assert.equal(gitIn(h.lane, 'log', '--all', '--format=%s', '--', `${REL}/*-PLAN.md`), '');
  assert.deepEqual(h.costs(), []);

  h.merge();
  const p = await h.phase5();
  assert.equal(await runStep(p.ctx, 'slice'), 'done');
  assert.equal(h.slicers(), 1, 'no session of its own');
  assert.equal(p.log()[0], 'docs(phase-5): slice plans');
  assert.equal(p.read(PLAN(1)), PLANS[PLAN(1)]);
  assert.equal(h.git('ls-files', '--', REL), CONTEXT, 'still none on main: they are on phase 5\'s own branch');
  assert.deepEqual(Object.keys(p.ctx.state.slices), ['05-01', '05-02', '05-03']);
  assert.deepEqual([p.ctx.state.ahead.sha, p.ctx.state.ahead.changed, p.ctx.state.ahead.revised], [h.sha, {}, []]);
  assert.deepEqual(h.costs(), ['slice'], 'the phase\'s own slice step paid for it');
  assert.match(h.log(), /takes its work plan made ahead on phase 4's code at [0-9a-f]{7}: 3 plans, 0 brought up to date, 0 whose builder is told/);
  assert.equal(gitIn(p.slot, 'status', '--porcelain'), '');
  h.gone();
});

test('the supervisor\'s own child: a detached process that says its pid, writes to a log of its own and leaves the record ready', async (t) => {
  const h = await rig(t, { script: { slicers: [{ delayMs: 500 }] } });
  const key = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const saved = process.env[key];
  process.env[key] = `${claudeShim(path.dirname(h.a.act))}${path.delimiter}${saved}`;
  t.after(() => { process.env[key] = saved; });
  startAhead(h.root, { phase: '5', from: { phase: '4', root: h.lane } }, { log: (l) => h.lines.push(l) });
  assert.equal(aheadAlive(h.root, readAhead(h.root, '5')), true, 'before it says its pid too');
  const log = path.join(h.root, '.planning', 'turbo', 'logs', 'ahead-p5.log');
  h.log = () => fs.readFileSync(log, 'utf8');
  await until(h, () => Boolean(readAhead(h.root, '5').pid));
  assert.notEqual(readAhead(h.root, '5').pid, process.pid);
  await until(h, () => !['running', 'asked'].includes(readAhead(h.root, '5').state));
  assert.equal(readAhead(h.root, '5').state, 'ready', h.log());
  await until(h, () => !fs.existsSync(aheadRunner(h.root, '5')));
  assert.equal(fs.existsSync(aheadWorktree(h.root, '5')), false);
  assert.match(h.log(), /phase 5: slicing ahead: ready/);
  assert.match(fs.readFileSync(path.join(path.dirname(log), 'supervisor.log'), 'utf8'), /phase 5 ahead: its work plan is ready \(3 plans, on phase 4's code at [0-9a-f]{7}\)/);
});

test('with the installed GSD: its checks read the worktree\'s own planning files, and the plans are taken', { skip: NO_REAL_GSD }, async (t) => {
  const h = await rig(t, { core: REAL_CORE });
  // a check that read the slot instead would find no plans, and other requirements
  h.write('.planning/REQUIREMENTS.md', fs.readFileSync(path.join(h.root, '.planning', 'REQUIREMENTS.md'), 'utf8').replace('greet works', 'greet works at last'));
  h.commit('docs: requirements');
  await ready(h);
  h.merge({ 'src/x.js': 'module.exports = 41;\n' });
  const p = await h.phase5();
  assert.equal(await runStep(p.ctx, 'slice'), 'done', h.log());
  assert.equal(h.slicers(), 1, h.log());
  assert.deepEqual(Object.keys(p.ctx.state.slices), ['05-01', '05-02', '05-03']);
});

test('a file a plan names changed since: the plan stays, and its builder is told which file and how to see the change', async (t) => {
  const h = await rig(t, { script: { slices: { '05-01': { files: sliceFiles('a') }, '05-02': { files: sliceFiles('b') }, '05-03': { files: sliceFiles('c') } } } });
  await ready(h);
  h.merge({ 'src/a.js': 'module.exports = 40;\n', 'src/x.js': 'module.exports = 41;\n' });
  const p = await h.phase5();
  assert.equal(await runStep(p.ctx, 'slice'), 'done');
  assert.equal(h.slicers(), 1);
  assert.deepEqual(p.ctx.state.ahead.changed, { '05-01': ['src/a.js'] });
  assert.equal(await runStep(p.ctx, 'build'), 'done', h.log());
  const builders = h.f.calls().map((c) => c.stdin).filter((s) => /^You are a builder/.test(s));
  assert.deepEqual(builders.map((s) => [/plan (05-\d+),/.exec(s)[1], s.includes(`These files changed after your plan was written: src/a.js. Read \`git diff ${h.sha} HEAD -- src/a.js\``)]).sort(), [['05-01', true], ['05-02', false], ['05-03', false]]);
});

test('a file a plan names is gone: one short session corrects that plan alone, whatever else it writes', async (t) => {
  const h = await rig(t);
  await ready(h);
  h.merge({ 'src/b.js': null });
  const fixed = plan(2, 'b2', { reqs: ['DEMO-02'], decisions: ['D-02'] });
  h.a.set({ plans: { [PLAN(1)]: 'overwritten', [PLAN(2)]: fixed, [PLAN(4)]: plan(4, 'z') } });
  const p = await h.phase5();
  assert.equal(await runStep(p.ctx, 'slice'), 'done', h.log());
  assert.equal(h.slicers(), 2);
  assert.deepEqual([p.read(PLAN(1)), p.read(PLAN(2))], [PLANS[PLAN(1)], fixed]);
  assert.equal(fs.existsSync(path.join(p.slot, ...PLAN(4).split('/'))), false);
  assert.deepEqual([Object.keys(p.ctx.state.slices), p.ctx.state.ahead.revised], [['05-01', '05-02', '05-03'], ['05-02']]);
  const prompt = h.f.calls().map((c) => c.stdin).findLast((s) => s.includes('## Bring these plans up to date'));
  assert.match(prompt, new RegExp(`at commit ${h.sha}`));
  assert.match(prompt, /05-02-PLAN\.md: src\/b\.js\n/);
  assert.doesNotMatch(prompt, /05-01-PLAN\.md: /);
  assert.deepEqual(h.costs(), ['slice', 'slice']);
  h.gone();
});

test('more than half of the plans name a changed file: the session brings all of those up to date', async (t) => {
  const h = await rig(t);
  await ready(h);
  h.merge({ 'src/a.js': 'module.exports = 40;\n', 'src/b.js': 'module.exports = 41;\n' });
  const p = await h.phase5();
  assert.equal(await runStep(p.ctx, 'slice'), 'done', h.log());
  assert.equal(h.slicers(), 2);
  assert.deepEqual([p.ctx.state.ahead.revised, p.ctx.state.ahead.changed], [['05-01', '05-02'], {}]);
});

test('a session that brings stale plans up to date and asks the owner, or fails: all of it is thrown away and the phase sliced as usual, no card left', async (t) => {
  for (const answer of [{ result: OWNER_BLOCK }, { result: 'no', isError: true, exitCode: 1 }]) {
    const h = await rig(t);
    await ready(h);
    h.merge({ 'src/b.js': null });
    h.a.set({ slicers: [{ answer }], plans: { [PLAN(1)]: plan(1, 'a', { reqs: ['DEMO-01', 'DEMO-02'], decisions: ['D-01', 'D-02'] }) } });
    const p = await h.phase5();
    assert.equal(await runStep(p.ctx, 'slice'), 'done', h.log());
    assert.equal(h.slicers(), 3);
    assert.deepEqual([Object.keys(p.ctx.state.slices), p.ctx.state.ahead, readQuestions(h.root, '5')], [['05-01'], undefined, []]);
    assert.deepEqual(h.costs().sort(), ['slice', 'slice', 'slice-ahead'], 'the plans thrown away are a step of their own');
    assert.match(h.log(), /thrown away \(the session that brings them up to date ended with(?: a question|out an answer)\); it had cost [\d.]+[KM]? input-equivalent tokens/);
    h.gone();
  }
});

test('the phase before never reached this branch: thrown away, nothing of it blocks a slot, the phase sliced as usual', async (t) => {
  const h = await rig(t);
  await ready(h);
  // phase 4 is dropped: its branch goes, its slot takes phase 5 on main
  releaseSlot(h.root, 1, { outcome: 'abandoned', config: loadConfig(h.root) });
  gitIn(h.lane, 'checkout', '-q', '--detach', 'origin/main');
  gitIn(h.lane, 'branch', '-q', '-D', 'turbo/p4');
  const p = await h.phase5();
  assert.equal(p.slot, h.lane);
  assert.equal(await runStep(p.ctx, 'slice'), 'done');
  assert.equal(h.slicers(), 2);
  assert.match(h.log(), /thrown away \(the code of phase 4 they were written on is not in this phase's branch\)/);
  assert.deepEqual(h.costs(), ['slice-ahead', 'slice']);
  h.gone();
});

test('what the plans were written from changed (the CONTEXT, a requirement, a note): sliced anew; the progress GSD writes into the ROADMAP is no change', async (t) => {
  const edits = {
    'its CONTEXT.md': (h) => h.write(CONTEXT, fs.readFileSync(path.join(h.root, ...CONTEXT.split('/')), 'utf8').replace('greet takes a name', 'greet takes two names')),
    'its requirements': (h) => h.write('.planning/REQUIREMENTS.md', fs.readFileSync(path.join(h.root, '.planning', 'REQUIREMENTS.md'), 'utf8').replace('greet works', 'greet works twice')),
    'its notes': (h) => appendInbox(h.root, '5', { kind: 'note', by: 'owner', text: 'the other server' }),
  };
  for (const [what, edit] of Object.entries(edits)) {
    const h = await rig(t);
    await ready(h);
    edit(h);
    h.commit('docs: a change');
    h.merge();
    const p = await h.phase5();
    assert.equal(await runStep(p.ctx, 'slice'), 'done');
    assert.equal(h.slicers(), 2, what);
    assert.ok(h.log().includes(`thrown away (${what} changed since)`), h.log());
    h.gone();
  }
  const h = await rig(t);
  await ready(h);
  const roadmap = fs.readFileSync(path.join(h.root, '.planning', 'ROADMAP.md'), 'utf8');
  h.write('.planning/ROADMAP.md', roadmap.replace('| 5. Demo Feature | 0/0 | Not started | - |', '| 4. Before | 1/1 | Complete | 2026-01-02 |\n| 5. Demo Feature | 0/3 | Planned | - |'));
  h.commit('docs: progress');
  h.merge();
  const p = await h.phase5();
  assert.equal(await runStep(p.ctx, 'slice'), 'done');
  assert.equal(h.slicers(), 1, h.log());
});

test('the slicer asks the owner: a card of the next phase; the phase begins meanwhile and waits for the same card; the answer goes to the same session', async (t) => {
  const h = await rig(t, { script: { slicers: [{ answer: { result: OWNER_BLOCK } }] } });
  h.start();
  const ahead = h.ahead();
  await until(h, () => readAhead(h.root, '5')?.state === 'asked');
  assert.deepEqual(aheadNow(h.root), { phase: '5', asked: true });
  const [q] = readQuestions(h.root, '5');
  assert.deepEqual([q.id, q.state, q.held], ['ask-1', 'open', true]);
  assert.equal(readJson(path.join(runDir(h.root), 'p5.json'), null), null, 'no lane record of the phase');
  h.merge({ 'src/x.js': 'module.exports = 41;\n' });
  const p = await h.phase5(); // the very slot whose clone holds the worktree
  const step = runStep(p.ctx, 'slice');
  await until(h, () => /waits for it and the owner's answer to its question/.test(h.log()));
  answerQuestion({ root: h.root, phase: '5', id: 'ask-1', option: 1, by: 'pane' });
  assert.deepEqual(await ahead, { outcome: 'ready', why: '' });
  assert.equal(await step, 'done');
  const acts = h.a.acts().filter((a) => a.role === 'slicer');
  assert.deepEqual(acts.map((a) => Boolean(a.resume)), [false, true], 'one session, nobody asked again');
  assert.deepEqual(readQuestions(h.root, '5').map((x) => [x.id, x.state]), [['ask-1', 'delivered']]);
  assert.equal(p.log()[0], 'docs(phase-5): slice plans');
  h.gone();
});

test('thrown away after the owner answered: the slicer that starts over is given the question and the answer', async (t) => {
  const h = await rig(t, { script: { slicers: [{ answer: { result: OWNER_BLOCK } }] } });
  const timer = setInterval(() => {
    if (readQuestions(h.root, '5').some((q) => q.state === 'open')) answerQuestion({ root: h.root, phase: '5', id: 'ask-1', option: 2, by: 'pane', laneRunning: true });
  }, 20);
  t.after(() => clearInterval(timer));
  await ready(h);
  appendInbox(h.root, '5', { kind: 'note', by: 'owner', text: 'the other server' });
  h.merge();
  const p = await h.phase5();
  assert.equal(await runStep(p.ctx, 'slice'), 'done');
  const last = h.f.calls().at(-1).stdin;
  assert.match(last, /## Owner answers given ahead\n[\s\S]*An earlier session that made this work plan asked the owner: "Which greeting should the bot use\?"[\s\S]*Casual/);
  assert.equal(readQuestions(h.root, '5').filter((q) => q.state === 'open').length, 0);
});

test('the account\'s limit stops the slicer: it ends at once and never waits; what is left keeps a second try away until the phase begins', async (t) => {
  const h = await rig(t, { script: { slicers: [{ answer: { result: "You've hit your 5-hour limit · resets 1:20am (Asia/Bangkok)", isError: true, exitCode: 1 } }] } });
  h.start();
  assert.deepEqual(await h.ahead(), { outcome: 'failed', why: 'the account\'s usage limit stopped its slicer' });
  assert.equal(readAhead(h.root, '5').state, 'failed');
  assert.equal(aheadNow(h.root), null);
  assert.deepEqual(h.costs(), ['slice-ahead']);
  assert.deepEqual(await h.ahead(), { outcome: 'none', why: 'no record of the supervisor asks for it' });
  h.merge();
  const p = await h.phase5();
  assert.equal(await runStep(p.ctx, 'slice'), 'done');
  assert.equal(h.slicers(), 2);
  assert.equal(h.log().match(/thrown away/g).length, 1, 'said once');
  h.gone();
});

test('plans the check refuses after one revision are thrown away; a revision that mends them is not', async (t) => {
  const bad = { ...PLANS, [PLAN(3)]: plan(3, 'c', { tasks: 6 }) };
  const h = await rig(t, { script: { plans: bad } });
  h.start();
  assert.deepEqual(await h.ahead(), { outcome: 'failed', why: 'the code check finds problems in its plans: 05-03 tasks' });
  assert.equal(h.slicers(), 2);
  const g = await rig(t, { script: { plans: bad } });
  const { resumeSession } = g.deps;
  g.deps.resumeSession = (...a) => {
    g.a.set({ plans: PLANS });
    return resumeSession(...a);
  };
  await ready(g);
});

test('the owner takes the phase over, or nobody asks for it any more: nothing is left ready', async (t) => {
  const h = await rig(t);
  h.start();
  writeAttend(h.root, '5');
  assert.deepEqual(await h.ahead(), { outcome: 'failed', why: 'the owner took the phase over' });
  assert.equal(h.slicers(), 0);
  const g = await rig(t);
  g.start();
  dropAhead(g.root, '5', 'the run was stopped');
  assert.deepEqual(await g.ahead(), { outcome: 'none', why: 'no record of the supervisor asks for it' });
  g.gone();
});

test('a take-over cut short: the plans put in place but not committed are taken anew; committed ones are adopted and the record goes', async (t) => {
  const h = await rig(t);
  await ready(h);
  h.merge();
  const p = await h.phase5();
  fs.writeFileSync(path.join(p.slot, ...PLAN(2).split('/')), 'half');
  assert.equal(await runStep(p.ctx, 'slice'), 'done');
  assert.equal(p.read(PLAN(2)), PLANS[PLAN(2)]);
  assert.equal(h.slicers(), 1);

  const g = await rig(t);
  await ready(g);
  const record = fs.readFileSync(aheadFile(g.root, '5'));
  g.merge();
  const q = await g.phase5();
  assert.equal(await runStep(q.ctx, 'slice'), 'done');
  // as if the run had died between the commit and the end of the record
  fs.writeFileSync(aheadFile(g.root, '5'), record);
  delete q.ctx.state.steps.slice;
  assert.equal(await runStep(q.ctx, 'slice'), 'done');
  assert.equal(g.slicers(), 1);
  g.gone();
});

test('switched off meanwhile, or its files damaged: thrown away', async (t) => {
  const h = await rig(t);
  await ready(h);
  fs.writeFileSync(path.join(aheadPlans(h.root, '5'), '05-02-PLAN.md'), 'other');
  h.merge();
  const p = await h.phase5();
  assert.equal(await runStep(p.ctx, 'slice'), 'done');
  assert.match(h.log(), /thrown away \(its plan files are damaged\)/);
  assert.equal(h.slicers(), 2);

  const g = await rig(t);
  await ready(g);
  g.merge();
  const cfg = path.join(g.root, '.planning', 'turbo', 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ ...readJson(cfg), prep: { slice_ahead: false } }));
  const q = await g.phase5();
  assert.equal(await runStep(q.ctx, 'slice'), 'done');
  assert.match(g.log(), /thrown away \(prep\.slice_ahead is off\)/);
  assert.equal(g.slicers(), 2);
});

test('filesRead: the project files a session opened, from its transcript', () => {
  const dir = tmpDir('read');
  const file = path.join(dir, 's.jsonl');
  const use = (name, input) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }, { type: 'tool_use', name, input }] } });
  fs.writeFileSync(file, [use('Read', { file_path: path.join(dir, 'src', 'a.js') }), use('Read', { file_path: 'src/b.js' }), use('Edit', { file_path: 'src/c.js' }), use('Read', { file_path: path.join(dir, '..', 'other.js') }), '{"tool_use" torn', ''].join('\n'));
  assert.deepEqual(filesRead(file, dir), ['src/a.js', 'src/b.js']);
  assert.deepEqual(filesRead(path.join(dir, 'none.jsonl'), dir), []);
});
