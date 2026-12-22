import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildProject, buildRig } from './build-fake.mjs';
import { compactPlan } from './slices.mjs';
import { gitIn } from './slots.mjs';
import { tmpDir } from './tmp.mjs';
import { openBuild, runSliceAhead, runStep } from '../../lib/build.mjs';
import { buildStateFile } from '../../lib/build-queue.mjs';
import { loadConfig } from '../../lib/config.mjs';
import { readJson, writeJsonAtomic } from '../../lib/fsx.mjs';
import { gsdCoreDir, runDir, slotRecordFile, turboDir } from '../../lib/paths.mjs';
import { aheadFile, aheadInputs, aheadPlans, aheadRunner, aheadWorktree, keepPlans, readAhead, startAhead } from '../../lib/slice-ahead.mjs';
import { prepareSlot, releaseSlot, setupSlots } from '../../lib/slots.mjs';

// prep.slice_ahead: phase 4 runs in slot 1, its build step done; the plans of phase 5 are written on its code meanwhile,
// and phase 5's slice step takes them after the merge, or throws them away.

export const REL = '.planning/phases/05-demo';
export const CONTEXT = `${REL}/05-CONTEXT.md`;
export const PLAN = (n) => `${REL}/05-0${n}-PLAN.md`;
export const plan = (n, file, o = {}) => compactPlan({ id: `05-0${n}`, files: [`src/${file}.js`, `test/${file}.test.js`], ...o });
export const PLANS = { [PLAN(1)]: plan(1, 'a'), [PLAN(2)]: plan(2, 'b', { reqs: ['DEMO-02'], decisions: ['D-02'] }), [PLAN(3)]: plan(3, 'c') };
// what a ready record holds: written() below stands for a real one, which test/slice-ahead.test.mjs compares with this
export const READY_FIELDS = ['asked', 'at', 'from', 'inputs', 'phase', 'pid', 'plans', 'question', 'read', 'session', 'spent', 'startedAt', 'state', 'v'];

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

// The project with its two slots, phase 4 built in the first: some hundred git processes, so once for a test file. Every
// test gets it back as it was made: main, both slots with their records and branches, and none of turbo's run files.
let made = null;
function project() {
  if (made) {
    const { p, base, slots } = made;
    p.git('reset', '-q', '--hard', base);
    p.git('clean', '-q', '-f', '-d');
    for (const d of ['run', 'logs', 'locks']) fs.rmSync(path.join(turboDir(p.root), d), { recursive: true, force: true });
    for (const s of slots) {
      gitIn(s.path, 'checkout', '-q', '-f', '--detach', s.sha);
      gitIn(s.path, 'clean', '-q', '-f', '-d');
      const branches = gitIn(s.path, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').filter((b) => b && b !== 'main');
      if (branches.length) gitIn(s.path, 'branch', '-q', '-D', ...branches);
      if (s.branch) gitIn(s.path, 'checkout', '-q', '-b', s.branch);
      fs.writeFileSync(slotRecordFile(s.path), s.record);
    }
    return made;
  }
  const p = buildProject({ config: { max_lanes: 2, prep: { slice_ahead: true } } });
  for (const f of ['a', 'b', 'c', 'x']) p.write(`src/${f}.js`, 'module.exports = 0;\n');
  const base = p.commit('feat: the code so far');
  const cfg = loadConfig(p.root);
  const deps = { claudeJson: path.join(tmpDir('home'), '.claude.json'), config: cfg, run: () => ({ code: 0, tail: '' }) };
  setupSlots(p.root, cfg, deps);
  const prepare = (k, phase) => prepareSlot(p.root, k, { kind: 'phase', phase }, deps).path;
  const lane = prepare(1, '4');
  const sha = put(lane, { 'src/n.js': 'module.exports = 4;\n' }, 'feat(04-01): build');
  const slots = [{ path: lane, sha, branch: 'turbo/p4' }, { path: path.join(path.dirname(lane), 'lane-2'), sha: base, branch: null }];
  for (const s of slots) s.record = fs.readFileSync(slotRecordFile(s.path), 'utf8');
  made = { p, base, cfg, slots, prepare, lane, sha };
  return made;
}

// core: a GSD core other than the fake one
export async function aheadRig(t, { script = {}, core = null } = {}) {
  const { p, cfg, prepare, lane, sha } = project();
  const { root } = p;
  const r = await buildRig({ made: p, script: { plans: PLANS, ...script }, deps: core ? { core } : {} });
  const h = {
    ...r, lane, sha, put, prepare,
    core: core ?? gsdCoreDir(root),
    log: () => r.lines.join('\n'),
    read: (f) => fs.readFileSync(path.join(root, ...f.split('/')), 'utf8'),
    start: () => startAhead(root, { phase: '5', from: { phase: '4', root: lane } }, { launch: () => ({ pid: 1 }), log: (l) => r.lines.push(l) }),
    ahead: () => runSliceAhead({ root, phase: '5', deps: r.deps }),
    async ready() {
      h.start();
      assert.deepEqual(await h.ahead(), { outcome: 'ready', why: '' }, h.log());
    },
    // the record as ready() leaves it, without the session: for the tests of what comes after it
    written() {
      h.start();
      const dir = tmpDir('plans');
      for (const [f, text] of Object.entries(PLANS)) fs.writeFileSync(path.join(dir, path.posix.basename(f)), text);
      const rec = {
        ...readAhead(root, '5'), state: 'ready', question: null, session: null, read: ['src/a.js'], inputs: aheadInputs(root, '5', root),
        spent: [{ step: 'slice', role: 'slicer', sessionId: 'ahead-1', usage: { input_tokens: 1000, output_tokens: 100 }, wallMs: 1000, at: new Date().toISOString() }],
        plans: keepPlans(root, '5', dir, Object.keys(PLANS).map((f) => path.posix.basename(f))),
      };
      assert.deepEqual(Object.keys(rec).sort(), READY_FIELDS);
      writeJsonAtomic(aheadFile(root, '5'), rec);
    },
    slicers: () => r.a.acts().filter((a) => a.role === 'slicer').length,
    // phase 4 ends: its last commits, its merge into main as lib/merge.mjs makes it, its slot given back
    merge(fixes = {}) {
      if (Object.keys(fixes).length) put(lane, fixes, 'fix(04): the review');
      r.git('fetch', '-q', lane, 'turbo/p4');
      r.git('merge', '-q', '--no-ff', '--no-edit', '-m', 'Merge phase 4 (turbo lane 1)', 'FETCH_HEAD');
      releaseSlot(root, 1, { outcome: 'merged', config: cfg });
    },
    // phase 5 opened in slot k: 1, the one phase 4 had, the very clone that held the worktree; 2, a clone of its own.
    // before: its steps up to the slice step run too
    async phase5({ k = 1, before = false } = {}) {
      const slot = prepare(k, '5');
      const ctx = await openBuild(slot, '5', { resume: fs.existsSync(buildStateFile(runDir(root), '5')), deps: { core: h.core, ...r.deps } });
      t.after(() => ctx.release());
      if (before) for (const step of ['begin', 'discuss', 'research']) await runStep(ctx, step);
      return { slot, ctx, slice: () => runStep(ctx, 'slice'), read: (f) => fs.readFileSync(path.join(slot, ...f.split('/')), 'utf8'), log: () => gitIn(slot, 'log', '--format=%s').split('\n') };
    },
    costs: () => (readJson(path.join(runDir(root), 'cost-p5.json'), null)?.sessions ?? []).map((s) => s.step),
    // nothing of a slicing ahead is left: no record, plans, worktree, branch or runner
    gone() {
      assert.deepEqual([aheadFile(root, '5'), aheadPlans(root, '5'), aheadWorktree(root, '5'), aheadRunner(root, '5')].filter((f) => fs.existsSync(f)), []);
      assert.equal(gitIn(lane, 'worktree', 'list').split('\n').length, 1);
      assert.deepEqual(gitIn(lane, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').filter((b) => b !== 'main' && !b.startsWith('turbo/p')), []);
    },
    async until(ok, ms = 60000) {
      for (const end = Date.now() + ms; !ok() && Date.now() < end;) await new Promise((resolve) => { setTimeout(resolve, 20); });
      assert.ok(ok(), h.log());
    },
  };
  return h;
}
