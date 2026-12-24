import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers/tmp.mjs';
import { ISOLATED, gitIn, mainProject, slotFixture } from './helpers/slots.mjs';
import { SlotRefused, slotGit, depsFile, depsPlan, freeSlot, jobBranch, listSlots, prepareSlot, readSlotRecord, releasePhaseDone, releaseSlot, removeSlot, setupSlots, slotForPhase, slotPath, sweepRemoving } from '../lib/slots.mjs';
import { trustState, untrustSlot } from '../lib/trust.mjs';
import { asideAllowed } from '../lib/prep.mjs';
import { completePrepStep, nextPrepStep, readPrepProgress } from '../lib/phase-progress.mjs';

const refused = (fn, code, re) => assert.throws(fn, (e) => e instanceof SlotRefused && e.code === code && (!re || re.test(e.message)), `${code} ${re ?? ''}`);
const LOCK = { 'package.json': '{"name":"app","private":true}\n', 'package-lock.json': '{"lockfileVersion":3,"packages":{}}\n' };
const AT = '2026-10-13T12:00:00.000Z';
function ready({ files = {}, before = () => {} } = {}) {
  const p = mainProject({ files });
  before(p);
  const t = slotFixture(p.root);
  setupSlots(p.root, t.config, t.deps);
  return { p, t, s1: slotPath(p.root, t.config, 1), s2: slotPath(p.root, t.config, 2) };
}
const head = (dir) => gitIn(dir, 'rev-parse', 'HEAD');
const branchOf = (dir) => gitIn(dir, 'symbolic-ref', '--short', 'HEAD');

test('prepare puts a fresh slot on turbo/<job> at the main branch and records the job; a held slot is refused', () => {
  const { p, t, s1 } = ready();
  assert.deepEqual([jobBranch({ kind: 'phase', phase: '3' }), jobBranch({ kind: 'prep', phase: '4' }), jobBranch({ kind: 'annotate' })], ['turbo/p3', 'turbo/prep-4', 'turbo/annotate']);
  const r = prepareSlot(p.root, 1, { kind: 'phase', phase: '3' }, t.deps);
  const base = { branch: 'main', sha: head(p.root) };
  assert.deepEqual([r.k, r.path, r.branch, r.base], [1, s1, 'turbo/p3', base]);
  assert.deepEqual([branchOf(s1), head(s1)], ['turbo/p3', head(p.root)]);
  assert.deepEqual(readSlotRecord(s1).job, { kind: 'phase', phase: '3', branch: 'turbo/p3', base, state: 'active', startedAt: AT, endedAt: null, outcome: null });
  assert.deepEqual(r.deps, [{ dir: '', lockfile: null, command: null, action: 'none' }]);
  assert.equal(slotForPhase(p.root, t.config, '3').k, 1);
  assert.equal(slotForPhase(p.root, t.config, '4'), null);
  assert.equal(slotForPhase(p.root, t.config, '3', { kind: 'prep' }), null);
  assert.deepEqual(listSlots(p.root, t.config, t.deps).map((s) => [s.k, s.state]), [[1, 'busy'], [2, 'free']]);
  refused(() => prepareSlot(p.root, 1, { kind: 'prep', phase: '4' }, t.deps), 'busy', /slot 1 holds phase 3 on turbo\/p3/);
  assert.throws(() => prepareSlot(p.root, 2, { kind: 'phase' }, t.deps), /a phase job needs a phase id/);
  assert.throws(() => prepareSlot(p.root, 2, { kind: 'phase', phase: '3', branch: 'main' }, t.deps), /job\.branch must be turbo\//);
  assert.throws(() => prepareSlot(p.root, 2, { kind: 'deploy', phase: '3' }, t.deps), /job\.kind must be one of phase, prep, annotate/);
  const a = prepareSlot(p.root, 2, { kind: 'annotate' }, t.deps);
  assert.deepEqual([a.branch, readSlotRecord(a.path).job.phase], ['turbo/annotate', null]);
  assert.equal(slotForPhase(p.root, t.config, null, { kind: 'annotate' }).k, 2);
});

test('the next job: the new main, the last job\'s leftovers and branch gone, the copies refreshed, node_modules kept', () => {
  const { p, t, s1 } = ready({ before: (q) => q.write('.env', 'A=1\n') });
  prepareSlot(p.root, 1, { kind: 'phase', phase: '3' }, t.deps);
  fs.writeFileSync(path.join(s1, '.planning', 'state.json'), '{}');
  fs.mkdirSync(path.join(s1, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(s1, 'dist', 'app.js'), 'x');
  fs.mkdirSync(path.join(s1, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(s1, 'node_modules', 'dep', 'index.js'), 'x');
  const done = releaseSlot(p.root, 1, { outcome: 'merged', config: t.config, now: t.deps.now });
  assert.deepEqual([done.job.state, done.job.outcome, done.job.endedAt], ['done', 'merged', AT]);
  assert.equal(listSlots(p.root, t.config, t.deps)[0].state, 'free', 'a merged job\'s untracked leftovers do not block');
  p.write('.env', 'A=2\n');
  p.write('src/next.js', 'export const x = 1;\n');
  p.git('add', 'src/next.js');
  p.git('commit', '-q', '-m', 'next');
  const r = prepareSlot(p.root, 1, { kind: 'prep', phase: '4' }, t.deps);
  assert.deepEqual([r.branch, head(s1), branchOf(s1)], ['turbo/prep-4', head(p.root), 'turbo/prep-4']);
  assert.equal(fs.existsSync(path.join(s1, '.planning', 'state.json')), false);
  assert.equal(fs.existsSync(path.join(s1, 'dist')), false);
  assert.equal(fs.existsSync(path.join(s1, 'src', 'next.js')), true);
  assert.equal(fs.readFileSync(path.join(s1, 'node_modules', 'dep', 'index.js'), 'utf8'), 'x');
  assert.equal(fs.readFileSync(path.join(s1, '.env'), 'utf8'), 'A=2\n');
  assert.equal(JSON.parse(fs.readFileSync(path.join(s1, '.claude', 'settings.local.json'), 'utf8')).worktree.baseRef, 'head');
  assert.equal(gitIn(s1, 'branch', '--list', 'turbo/p3'), '', 'the last job\'s branch is gone');
  assert.equal(gitIn(s1, 'status', '--porcelain'), '');
  assert.equal(slotForPhase(p.root, t.config, '4', { kind: 'prep' }).k, 1);
});

test('prepare never overwrites work: tracked changes, a file no job explains, a failed job\'s files; nothing changes (Review Focus 3)', () => {
  const { p, t, s1, s2 } = ready();
  prepareSlot(p.root, 1, { kind: 'phase', phase: '3' }, t.deps);
  fs.appendFileSync(path.join(s1, 'README.md'), 'edited\n');
  releaseSlot(p.root, 1, { outcome: 'merged', config: t.config });
  refused(() => prepareSlot(p.root, 1, { kind: 'phase', phase: '5' }, t.deps), 'dirty', /M README\.md/);
  assert.deepEqual([branchOf(s1), fs.readFileSync(path.join(s1, 'README.md'), 'utf8')], ['turbo/p3', '# t\nedited\n']);
  assert.equal(readSlotRecord(s1).job.outcome, 'merged');
  fs.writeFileSync(path.join(s2, 'notes.txt'), 'mine');
  refused(() => prepareSlot(p.root, 2, { kind: 'phase', phase: '5' }, t.deps), 'dirty', /\?\? notes\.txt/);
  assert.equal(fs.readFileSync(path.join(s2, 'notes.txt'), 'utf8'), 'mine');
  fs.rmSync(path.join(s2, 'notes.txt'));
  prepareSlot(p.root, 2, { kind: 'phase', phase: '5' }, t.deps);
  fs.writeFileSync(path.join(s2, 'draft.js'), 'x');
  // v0.13.2: a release that names the job it ends leaves a slot that holds another one by now alone
  for (const job of [{ kind: 'prep', phase: '5' }, { kind: 'phase', phase: '4' }, { kind: 'annotate', phase: null }]) {
    assert.equal(releaseSlot(p.root, 2, { outcome: 'failed', config: t.config, job }).job.state, 'active', JSON.stringify(job));
  }
  assert.equal(readSlotRecord(s2).job.state, 'active');
  releaseSlot(p.root, 2, { outcome: 'failed', config: t.config, job: { kind: 'phase', phase: '5' } });
  assert.equal(readSlotRecord(s2).job.outcome, 'failed');
  refused(() => prepareSlot(p.root, 2, { kind: 'phase', phase: '6' }, t.deps), 'dirty', /\?\? draft\.js/);
  assert.equal(fs.readFileSync(path.join(s2, 'draft.js'), 'utf8'), 'x');
  assert.deepEqual(listSlots(p.root, t.config, t.deps).map((s) => s.state), ['dirty', 'dirty']);
  assert.throws(() => releaseSlot(p.root, 2, { outcome: 'lost', config: t.config }), /outcome must be one of merged, failed, abandoned/);
});

test('dependencies: installed by the lockfile at the first job, again only when the lockfile or lanes.install changes', () => {
  const { p, t, s1 } = ready({ files: LOCK });
  let r = prepareSlot(p.root, 1, { kind: 'phase', phase: '3' }, t.deps);
  assert.deepEqual(r.deps, [{ dir: '', lockfile: 'package-lock.json', command: 'npm ci', action: 'installed' }]);
  assert.deepEqual(t.calls, [{ command: 'npm ci', cwd: s1 }]);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(depsFile(s1), 'utf8')).entries), ['']);
  releaseSlot(p.root, 1, { config: t.config });
  r = prepareSlot(p.root, 1, { kind: 'phase', phase: '4' }, t.deps);
  assert.deepEqual([r.deps[0].action, t.calls.length], ['unchanged', 1]);
  releaseSlot(p.root, 1, { config: t.config });
  p.write('package-lock.json', '{"lockfileVersion":3,"packages":{"":{"name":"app"}}}\n');
  p.git('commit', '-q', '-am', 'lock');
  r = prepareSlot(p.root, 1, { kind: 'phase', phase: '5' }, t.deps);
  assert.deepEqual([r.deps[0].action, t.calls.length], ['installed', 2]);
  releaseSlot(p.root, 1, { config: t.config });
  const custom = { ...t.deps, config: { ...t.config, lanes: { ...t.config.lanes, install: 'npm install --offline' } } };
  r = prepareSlot(p.root, 1, { kind: 'phase', phase: '6' }, custom);
  assert.deepEqual([r.deps[0].command, r.deps[0].action, t.calls.at(-1).command], ['npm install --offline', 'installed', 'npm install --offline']);
});

// v0.11.5: a package.json whose dependencies changed while the lockfile did not (lanes.install npm install, or a
// lockfile not committed with it) was never installed: its dependency fields are in the hash too, its scripts are not.
test('dependencies: a package.json dependency change installs again without a lockfile change; a scripts edit does not', () => {
  const { p, t } = ready({ files: LOCK });
  const next = (phase, edit) => {
    releaseSlot(p.root, 1, { config: t.config });
    if (edit) {
      p.write('package.json', edit);
      p.git('commit', '-q', '-am', `edit ${phase}`);
    }
    return prepareSlot(p.root, 1, { kind: 'phase', phase }, t.deps).deps[0].action;
  };
  prepareSlot(p.root, 1, { kind: 'phase', phase: '3' }, t.deps);
  assert.equal(t.calls.length, 1);
  assert.equal(next('4', '{"name":"app","private":true,"scripts":{"test":"node --test"}}\n'), 'unchanged');
  assert.equal(next('5', '{"name":"app","private":true,"scripts":{"test":"node --test"},"dependencies":{"left-pad":"1.3.0"}}\n'), 'installed');
  assert.equal(t.calls.length, 2);
  assert.equal(next('6', '{"name":"app","version":"1.0.1","private":true,"scripts":{"test":"node --test x"},"dependencies":{"left-pad":"1.3.0"}}\n'), 'unchanged');
  assert.equal(next('7', '{"name":"app","private":true,"devDependencies":{"left-pad":"1.3.0"}}\n'), 'installed');
  assert.equal(next('8', '{ not json'), 'installed', 'a package.json that does not parse counts whole');
  assert.equal(next('9', null), 'unchanged');
  assert.equal(t.calls.length, 4);
});

// v0.13.2 (seen live: `npm ci` in a slice's worktree empties the slot's node_modules through the link to it)
test('dependencies: packages that are gone under the same lockfile are installed again; an install that makes none is not repeated', () => {
  for (const [file, others] of [['.package-lock.json', ['dep']], ['.modules.yaml', []], [null, ['dep']], [null, []]]) {
    const { p, t, s1 } = ready({ files: LOCK });
    const nm = path.join(s1, 'node_modules');
    const deps = { ...t.deps, run: (command, o) => {
      t.calls.push({ command, cwd: o.cwd });
      const names = [...others, ...(file ? [file] : [])];
      for (const n of names) {
        fs.mkdirSync(nm, { recursive: true });
        fs.writeFileSync(path.join(nm, n), '');
      }
      return { code: 0, tail: '' };
    } };
    const next = (phase) => {
      releaseSlot(p.root, 1, { config: t.config });
      return prepareSlot(p.root, 1, { kind: 'phase', phase }, deps).deps[0].action;
    };
    prepareSlot(p.root, 1, { kind: 'phase', phase: '3' }, deps);
    assert.equal(next('4'), 'unchanged');
    for (const n of fs.existsSync(nm) ? fs.readdirSync(nm) : []) fs.unlinkSync(path.join(nm, n));
    const made = Boolean(file) || others.length > 0;
    assert.equal(depsPlan(s1, t.config)[0].action, made ? 'install' : 'unchanged', `${file} ${others}`);
    assert.equal(next('5'), made ? 'installed' : 'unchanged');
    assert.equal(next('6'), 'unchanged');
  }
});

test('a failed install or a linked node_modules refuses the job: the slot stays free, the deps record unchanged, the link target untouched', () => {
  const { p, t, s1 } = ready({ files: LOCK });
  const failing = { ...t.deps, run: () => ({ code: 1, tail: 'npm ERR! network' }) };
  refused(() => prepareSlot(p.root, 1, { kind: 'phase', phase: '3' }, failing), 'install', /npm ci in the project root of .* failed \(exit 1\): npm ERR! network/);
  assert.equal(readSlotRecord(s1).job, null);
  assert.equal(fs.existsSync(depsFile(s1)), false);
  assert.equal(listSlots(p.root, t.config, t.deps)[0].state, 'free');
  const outside = tmpDir('outside');
  fs.writeFileSync(path.join(outside, 'keep.js'), 'x');
  fs.symlinkSync(outside, path.join(s1, 'node_modules'), 'junction');
  refused(() => prepareSlot(p.root, 1, { kind: 'phase', phase: '3' }, t.deps), 'link', /node_modules is a link/);
  assert.equal(fs.readFileSync(path.join(outside, 'keep.js'), 'utf8'), 'x');
  assert.deepEqual(t.calls, []);
});

test('free and trusted for a job; remove only a free slot, with its trust; links leading outside go as links; unmerged lane branches stop it (Review Focus 5)', () => {
  const { p, t, s1, s2 } = ready();
  assert.equal(freeSlot(p.root, t.config, t.deps).k, 1);
  untrustSlot(s1, { file: t.claudeJson });
  assert.equal(freeSlot(p.root, t.config, t.deps).k, 2, 'an untrusted slot takes no job');
  prepareSlot(p.root, 2, { kind: 'phase', phase: '3' }, t.deps);
  assert.equal(freeSlot(p.root, t.config, t.deps), null);
  refused(() => removeSlot(p.root, t.config, 2, t.deps), 'busy', /slot 2 holds phase 3 on turbo\/p3/);
  fs.writeFileSync(path.join(s2, 'work.js'), 'x');
  gitIn(s2, 'add', 'work.js');
  gitIn(s2, 'commit', '-q', '-m', 'work');
  releaseSlot(p.root, 2, { outcome: 'failed', config: t.config });
  refused(() => removeSlot(p.root, t.config, 2, t.deps), 'unmerged', /turbo\/p3/);
  gitIn(s2, 'checkout', '-q', '--detach', 'origin/main');
  gitIn(s2, 'branch', '-q', '-D', 'turbo/p3');
  const outside = tmpDir('outside');
  fs.writeFileSync(path.join(outside, 'keep.js'), 'x');
  fs.symlinkSync(outside, path.join(s2, 'node_modules'), 'junction');
  const r = removeSlot(p.root, t.config, 2, t.deps);
  assert.deepEqual([r.removed, r.untrust.status], [true, 'removed']);
  assert.equal(fs.existsSync(s2), false);
  assert.equal(fs.readFileSync(path.join(outside, 'keep.js'), 'utf8'), 'x');
  assert.equal(trustState(s2, { file: t.claudeJson }), 'untrusted');
  assert.deepEqual(removeSlot(p.root, t.config, 2, t.deps), { k: 2, path: s2, removed: false, why: 'missing', untrust: null, leftover: null });
  const foreign = path.join(t.dir, 'lane-3');
  fs.mkdirSync(foreign);
  fs.writeFileSync(path.join(foreign, 'x'), 'x');
  refused(() => removeSlot(p.root, t.config, 3, t.deps), 'foreign');
  assert.equal(fs.existsSync(path.join(foreign, 'x')), true);
});

test('a failed job\'s commits are never reset or deleted: prepare of the same phase and of another phase refuses unmerged (C1)', () => {
  const { p, t, s1 } = ready();
  prepareSlot(p.root, 1, { kind: 'phase', phase: '3' }, t.deps);
  fs.writeFileSync(path.join(s1, 'work.js'), 'x');
  gitIn(s1, 'add', 'work.js');
  gitIn(s1, 'commit', '-q', '-m', 'work');
  const work = head(s1);
  releaseSlot(p.root, 1, { outcome: 'failed', config: t.config });
  assert.equal(listSlots(p.root, t.config, t.deps)[0].state, 'free', 'committed work leaves the tree clean');
  refused(() => prepareSlot(p.root, 1, { kind: 'phase', phase: '3' }, t.deps), 'unmerged', /turbo\/p3/);
  assert.deepEqual([branchOf(s1), head(s1), gitIn(s1, 'rev-parse', 'turbo/p3')], ['turbo/p3', work, work]);
  refused(() => prepareSlot(p.root, 1, { kind: 'phase', phase: '4' }, t.deps), 'unmerged', /turbo\/p3/);
  assert.deepEqual([branchOf(s1), gitIn(s1, 'rev-parse', 'turbo/p3')], ['turbo/p3', work]);
  assert.equal(readSlotRecord(s1).job.outcome, 'failed');
  // once main has the work, the next job goes ahead and the old branch is deleted with -d
  p.git('fetch', '-q', s1, 'turbo/p3');
  p.git('merge', '-q', '--ff-only', 'FETCH_HEAD');
  const r = prepareSlot(p.root, 1, { kind: 'phase', phase: '4' }, t.deps);
  assert.deepEqual([r.branch, head(s1)], ['turbo/p4', work]);
  assert.equal(gitIn(s1, 'branch', '--list', 'turbo/p3'), '');
});

// #40 (turbo 0.11.10): a prep job the usage limit cut short ended failed with its CONTEXT.md committed on
// turbo/prep-<N>; every later job of that slot was refused for good (branches with commits main does not have), and
// the run went on with one lane fewer. A failed prep or annotate job's commits that touch only what the job may change
// (deps.jobAllowed, lib/prep.mjs asideAllowed) are kept under refs/turbo/kept/<job>-<UTC> instead: the slot takes its
// next job, and nothing is deleted.
const commitIn = (dir, files, message) => {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
    gitIn(dir, 'add', '--', rel);
  }
  gitIn(dir, 'commit', '-q', '-m', message);
  return head(dir);
};
const keptRefs = (dir) => gitIn(dir, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/turbo/kept').split(/\r?\n/).filter(Boolean);

test('#40: a failed prep or annotate job\'s commits that touch only its own planning files are kept under refs/turbo/kept and the slot takes its next job; nothing is deleted', () => {
  const { p, t, s1 } = ready();
  const keep = { ...t.deps, jobAllowed: asideAllowed };
  prepareSlot(p.root, 1, { kind: 'prep', phase: '4' }, t.deps);
  commitIn(s1, { '.planning/phases/04-setup/04-CONTEXT.md': '# context\n' }, 'docs(04): capture phase context');
  const prep = commitIn(s1, { '.planning/phases/04-setup/04-DISCUSSION-LOG.md': '# log\n' }, 'docs(04): discussion log');
  releaseSlot(p.root, 1, { outcome: 'failed', config: t.config });
  // without the job's own scope nothing is kept, as before
  refused(() => prepareSlot(p.root, 1, { kind: 'annotate' }, t.deps), 'unmerged', /turbo\/prep-4/);
  const r = prepareSlot(p.root, 1, { kind: 'annotate' }, keep);
  const ref = 'refs/turbo/kept/prep-4-20261013T120000Z';
  assert.deepEqual(r.kept, { ref, branch: 'turbo/prep-4', job: 'prep-4', tip: prep });
  assert.deepEqual(keptRefs(s1), [`${ref} ${prep}`]);
  assert.deepEqual([branchOf(s1), head(s1), gitIn(s1, 'branch', '--list', 'turbo/prep-4')], ['turbo/annotate', head(p.root), '']);
  assert.equal(gitIn(s1, 'show', '-s', '--format=%s', `${ref}~1`), 'docs(04): capture phase context', 'both commits stay reachable');
  // the markup fails too, with its ROADMAP and lanes.json committed: kept the same way
  const markup = commitIn(s1, { '.planning/ROADMAP.md': '# Roadmap\n\n**Areas**: a/**\n', '.planning/turbo/lanes.json': '{}\n' }, 'docs(turbo): lane markup');
  releaseSlot(p.root, 1, { outcome: 'failed', config: t.config });
  const again = prepareSlot(p.root, 1, { kind: 'prep', phase: '4' }, keep);
  assert.deepEqual(again.kept, { ref: 'refs/turbo/kept/annotate-20261013T120000Z', branch: 'turbo/annotate', job: 'annotate', tip: markup });
  // the same prep fails again in the same second: its kept ref gets a number
  const second = commitIn(s1, { '.planning/phases/04-setup/04-CONTEXT.md': '# context 2\n' }, 'docs(04): capture phase context');
  releaseSlot(p.root, 1, { outcome: 'failed', config: t.config });
  assert.equal(prepareSlot(p.root, 1, { kind: 'annotate' }, keep).kept.ref, `${ref}-2`);
  assert.deepEqual(keptRefs(s1), [`refs/turbo/kept/annotate-20261013T120000Z ${markup}`, `${ref} ${prep}`, `${ref}-2 ${second}`]);
  assert.equal(gitIn(s1, 'status', '--porcelain'), '');
});

// v0.13.2: a prep that died in the middle of its work leaves files it never committed. They read as changes no finished job
// explains, so its slot was no free one for good, one slot fewer with each such death. What lies within the job's own
// scope is committed on its branch first, and kept aside with it.
test('a failed prep\'s uncommitted files within its own scope are kept aside like its commits; anything else keeps the slot', () => {
  const { p, t, s1, s2 } = ready();
  const keep = { ...t.deps, jobAllowed: asideAllowed };
  const states = (deps) => listSlots(p.root, t.config, deps).map((s) => s.state);
  const put = (dir, rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  const CTX = '.planning/phases/04-setup/04-CONTEXT.md';
  prepareSlot(p.root, 1, { kind: 'prep', phase: '4' }, keep);
  const log = commitIn(s1, { '.planning/phases/04-setup/04-NOTES.md': '# notes\n' }, 'docs(04): notes');
  put(s1, CTX, '# half a context\n');
  put(s1, '.planning/phases/04-setup/04-NOTES.md', '# notes, more\n');
  assert.deepEqual(states(keep), ['busy', 'free']);
  releaseSlot(p.root, 1, { outcome: 'failed', config: t.config });
  assert.deepEqual([states(t.deps), states(keep)], [['dirty', 'free'], ['free', 'free']], 'only who knows the job\'s scope offers the slot');
  const r = prepareSlot(p.root, 1, { kind: 'phase', phase: '3' }, keep);
  assert.equal(r.kept.ref, 'refs/turbo/kept/prep-4-20261013T120000Z');
  assert.deepEqual([gitIn(s1, 'show', `${r.kept.ref}:${CTX}`), gitIn(s1, 'show', `${r.kept.ref}:.planning/phases/04-setup/04-NOTES.md`), gitIn(s1, 'rev-parse', `${r.kept.ref}~1`)], ['# half a context', '# notes, more', log]);
  assert.deepEqual([branchOf(s1), head(s1), gitIn(s1, 'status', '--porcelain', '--untracked-files=all')], ['turbo/p3', head(p.root), '']);
  // a file outside its scope, or a phase's own leftovers: nothing is touched
  prepareSlot(p.root, 2, { kind: 'prep', phase: '4' }, keep);
  put(s2, CTX, '# half\n');
  put(s2, 'src/x.js', 'x');
  releaseSlot(p.root, 2, { outcome: 'failed', config: t.config });
  assert.equal(states(keep)[1], 'dirty');
  refused(() => prepareSlot(p.root, 2, { kind: 'phase', phase: '5' }, keep), 'dirty', /src\//);
  assert.deepEqual([fs.readFileSync(path.join(s2, 'src', 'x.js'), 'utf8'), keptRefs(s2)], ['x', []]);
  put(s1, '.planning/phases/03-x/03-CONTEXT.md', 'x');
  releaseSlot(p.root, 1, { outcome: 'failed', config: t.config });
  assert.equal(states(keep)[0], 'dirty', 'a phase\'s work is the owner\'s');
});

// A prep that stopped for the owner runs again on the owner's answers (lib/prep.mjs pendingJobs), its slot released
// failed (lib/supervisor.mjs ownerJob): in that same slot too it starts from the main branch as it is by then, on a clean
// checkout, with none of the stopped prep's steps counted as done and its commits kept aside.
test('the same prep again in the slot it stopped in: from the new main, a clean checkout, its first step; the stopped one\'s commits kept aside', () => {
  const { p, t, s1 } = ready();
  const keep = { ...t.deps, jobAllowed: asideAllowed };
  prepareSlot(p.root, 1, { kind: 'prep', phase: '4' }, keep);
  const old = commitIn(s1, { '.planning/phases/04-setup/04-NOTES.md': '# half a discussion\n' }, 'docs(04): notes');
  completePrepStep(s1, '4', 'freshness');
  assert.equal(nextPrepStep(readPrepProgress(s1, '4')), 'discuss');
  releaseSlot(p.root, 1, { outcome: 'failed', config: t.config });
  p.write('src/next.js', 'export const x = 1;\n');
  p.git('add', 'src/next.js');
  p.git('commit', '-q', '-m', 'next');
  const r = prepareSlot(p.root, 1, { kind: 'prep', phase: '4' }, keep);
  assert.deepEqual([r.branch, branchOf(s1), head(s1), r.base.sha], ['turbo/prep-4', 'turbo/prep-4', head(p.root), head(p.root)]);
  assert.equal(gitIn(s1, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.ok(!fs.existsSync(path.join(s1, '.planning', 'phases', '04-setup')));
  assert.equal(nextPrepStep(readPrepProgress(s1, '4')), 'freshness');
  assert.deepEqual(keptRefs(s1), [`${r.kept.ref} ${old}`]);
});

// #40 (v0.11.24): GSD's discuss (discuss-phase-assumptions) commits the context, then records its session in STATE.md
// and commits that file alone (step update_state); a prep that failed after it has not reached its Finish, which puts
// STATE.md back. That commit no longer keeps the slot refused: the commits are kept aside like the others.
test('#40: a failed prep whose commits also hold GSD\'s own STATE.md commit after discuss is kept aside and the slot takes its next job; the markup\'s STATE.md is not', () => {
  const { p, t, s1, s2 } = ready();
  const keep = { ...t.deps, jobAllowed: asideAllowed };
  prepareSlot(p.root, 1, { kind: 'prep', phase: '4' }, t.deps);
  commitIn(s1, { '.planning/phases/04-setup/04-CONTEXT.md': '# context\n', '.planning/phases/04-setup/04-DISCUSSION-LOG.md': '# log\n' }, 'docs(04): capture phase context (assumptions mode)');
  const tip = commitIn(s1, { '.planning/STATE.md': '# state\n\nStopped at: Phase 4 context gathered (assumptions mode)\n' }, 'docs(state): record phase 4 context session');
  releaseSlot(p.root, 1, { outcome: 'failed', config: t.config });
  const r = prepareSlot(p.root, 1, { kind: 'annotate' }, keep);
  const ref = 'refs/turbo/kept/prep-4-20261013T120000Z';
  assert.deepEqual(r.kept, { ref, branch: 'turbo/prep-4', job: 'prep-4', tip });
  assert.deepEqual(keptRefs(s1), [`${ref} ${tip}`]);
  assert.deepEqual([branchOf(s1), head(s1), gitIn(s1, 'branch', '--list', 'turbo/prep-4'), gitIn(s1, 'status', '--porcelain')], ['turbo/annotate', head(p.root), '', '']);
  // a failed markup that committed STATE.md keeps its slot refused: it runs no GSD workflow
  prepareSlot(p.root, 2, { kind: 'annotate' }, t.deps);
  const markup = commitIn(s2, { '.planning/ROADMAP.md': '# Roadmap\n\n**Areas**: a/**\n', '.planning/STATE.md': '# state\n' }, 'docs(turbo): lane markup');
  releaseSlot(p.root, 2, { outcome: 'failed', config: t.config });
  refused(() => prepareSlot(p.root, 2, { kind: 'prep', phase: '5' }, keep), 'unmerged', /turbo\/annotate.*not kept aside: its commits touch \.planning\/STATE\.md, outside what an annotate job may change/);
  assert.deepEqual([branchOf(s2), head(s2), keptRefs(s2)], ['turbo/annotate', markup, []]);
});

test('#40: a failed prep whose commits touch anything else outside its phase directory, and a failed phase job, keep their slot refused as before, with what was not kept named; nothing changes', () => {
  const { p, t, s1, s2 } = ready();
  const keep = { ...t.deps, jobAllowed: asideAllowed };
  prepareSlot(p.root, 1, { kind: 'prep', phase: '4' }, t.deps);
  const tip = commitIn(s1, { '.planning/phases/04-setup/04-CONTEXT.md': '# context\n', '.planning/STATE.md': '# state\n', '.planning/ROADMAP.md': '# Roadmap\n\nPhase 4: planned\n' }, 'docs(04): capture phase context');
  releaseSlot(p.root, 1, { outcome: 'failed', config: t.config });
  refused(() => prepareSlot(p.root, 1, { kind: 'annotate' }, keep), 'unmerged', /turbo\/prep-4.*not kept aside: its commits touch \.planning\/ROADMAP\.md, outside what a prep job may change$/);
  assert.deepEqual([branchOf(s1), head(s1), keptRefs(s1)], ['turbo/prep-4', tip, []]);
  // a phase job's work is never kept aside, even when it touched only planning files
  prepareSlot(p.root, 2, { kind: 'phase', phase: '3' }, t.deps);
  const work = commitIn(s2, { '.planning/phases/03-x/03-CONTEXT.md': '# context\n' }, 'docs(03): context');
  releaseSlot(p.root, 2, { outcome: 'failed', config: t.config });
  refused(() => prepareSlot(p.root, 2, { kind: 'annotate' }, keep), 'unmerged', /turbo\/p3/);
  assert.deepEqual([branchOf(s2), head(s2), keptRefs(s2)], ['turbo/p3', work, []]);
});

test('#40: a refusal after the keep (an install that failed lately) still carries the kept ref; the commits stay kept', () => {
  const { p, t, s1 } = ready({ files: LOCK });
  prepareSlot(p.root, 1, { kind: 'prep', phase: '4' }, t.deps);
  const tip = commitIn(s1, { '.planning/phases/04-setup/04-CONTEXT.md': '# context\n' }, 'docs(04): capture phase context');
  releaseSlot(p.root, 1, { outcome: 'failed', config: t.config });
  // another install command: the slot needs an install, and that one failed lately
  const config = { ...t.config, lanes: { ...t.config.lanes, install: 'npm install' } };
  const failing = { ...t.deps, config, jobAllowed: asideAllowed, background: () => ({ pid: 1 }), failedInstall: () => ({ command: 'npm install', dir: '', k: 2, code: 1, tail: 'E404' }) };
  const ref = 'refs/turbo/kept/prep-4-20261013T120000Z';
  assert.throws(() => prepareSlot(p.root, 1, { kind: 'annotate' }, failing), (e) => e instanceof SlotRefused && e.code === 'install' && e.kept?.ref === ref && e.kept.tip === tip);
  assert.deepEqual(keptRefs(s1), [`${ref} ${tip}`]);
});

test('#40: remove keeps a slot whose kept ref holds commits main lacks; nothing removed', () => {
  const { p, t, s1 } = ready();
  gitIn(s1, 'checkout', '-q', '-b', 'turbo/prep-9');
  const tip = commitIn(s1, { '.planning/phases/09-x/09-CONTEXT.md': '# context\n' }, 'docs(09): context');
  gitIn(s1, 'update-ref', 'refs/turbo/kept/prep-9-20261013T120000Z', tip);
  gitIn(s1, 'checkout', '-q', '--detach', 'origin/main');
  gitIn(s1, 'branch', '-q', '-D', 'turbo/prep-9');
  refused(() => removeSlot(p.root, t.config, 1, t.deps), 'unmerged', /refs\/turbo\/kept\/prep-9-20261013T120000Z.*git update-ref -d refs\/turbo\/kept\/<name>/);
  assert.equal(fs.existsSync(path.join(s1, '.git')), true);
  gitIn(s1, 'update-ref', '-d', 'refs/turbo/kept/prep-9-20261013T120000Z');
  assert.equal(removeSlot(p.root, t.config, 1, t.deps).removed, true);
});

// Seen live 2026-12-02: a phase closed outside turbo kept its slot's job active for good, so the slot was never offered
// again. releasePhaseDone ends the job of a finished phase: merged when its branch is in main (the next prepare may
// clean the slot's leftovers), else abandoned (its commits stay, and prepare refuses them as before).
test('releasePhaseDone: the slot of a finished phase is released, merged when its branch is in main, else abandoned', () => {
  const { p, t, s1, s2 } = ready();
  prepareSlot(p.root, 1, { kind: 'phase', phase: '3' }, t.deps);
  prepareSlot(p.root, 2, { kind: 'phase', phase: '5' }, t.deps);
  fs.writeFileSync(path.join(s2, 'work.js'), 'x');
  gitIn(s2, 'add', 'work.js');
  gitIn(s2, 'commit', '-q', '-m', 'work');
  const work = head(s2);
  const opts = { config: t.config, env: ISOLATED, now: t.deps.now };
  assert.deepEqual(releasePhaseDone(p.root, '3', opts), { k: 1, outcome: 'merged' }, 'nothing on its branch that main lacks');
  assert.deepEqual([readSlotRecord(s1).job.state, readSlotRecord(s1).job.endedAt], ['done', AT]);
  assert.deepEqual(releasePhaseDone(p.root, '5', opts), { k: 2, outcome: 'abandoned' }, 'its commit is not in main');
  assert.equal(releasePhaseDone(p.root, '5', opts), null, 'released already: no slot holds its job');
  assert.equal(releasePhaseDone(p.root, '9', opts), null);
  assert.deepEqual(listSlots(p.root, t.config, t.deps).map((s) => s.state), ['free', 'free']);
  refused(() => prepareSlot(p.root, 2, { kind: 'phase', phase: '6' }, t.deps), 'unmerged', /turbo\/p5/);
  assert.equal(gitIn(s2, 'rev-parse', 'turbo/p5'), work, 'the abandoned job\'s commit is kept');
  // a prep job of the same phase is no phase job: never released here
  prepareSlot(p.root, 1, { kind: 'prep', phase: '7' }, t.deps);
  assert.equal(releasePhaseDone(p.root, '7', opts), null);
  assert.equal(readSlotRecord(s1).job.state, 'active');
  // an untracked file may be work never committed: abandoned, so the next prepare's clean never takes it
  releaseSlot(p.root, 1, { outcome: 'merged', config: t.config });
  prepareSlot(p.root, 1, { kind: 'phase', phase: '8' }, t.deps);
  fs.writeFileSync(path.join(s1, 'draft.js'), 'x');
  assert.deepEqual(releasePhaseDone(p.root, '8', opts), { k: 1, outcome: 'abandoned' });
  assert.equal(listSlots(p.root, t.config, t.deps)[0].state, 'dirty');
  assert.equal(fs.readFileSync(path.join(s1, 'draft.js'), 'utf8'), 'x');
});

test('remove refuses any work main lacks: a branch of any name, a stash, a detached HEAD commit; nothing removed (I5)', () => {
  const { p, t, s1 } = ready();
  const keeps = () => assert.equal(fs.existsSync(path.join(s1, '.git')), true);
  gitIn(s1, 'checkout', '-q', '-b', 'feature');
  gitIn(s1, 'commit', '-q', '--allow-empty', '-m', 'feature work');
  gitIn(s1, 'checkout', '-q', '--detach', 'origin/main');
  refused(() => removeSlot(p.root, t.config, 1, t.deps), 'unmerged', /feature/);
  keeps();
  gitIn(s1, 'branch', '-q', '-D', 'feature');
  fs.appendFileSync(path.join(s1, 'README.md'), 'stashed\n');
  gitIn(s1, 'stash', '-q');
  refused(() => removeSlot(p.root, t.config, 1, t.deps), 'unmerged', /stash/);
  keeps();
  gitIn(s1, 'stash', 'drop', '-q');
  gitIn(s1, 'commit', '-q', '--allow-empty', '-m', 'detached work');
  refused(() => removeSlot(p.root, t.config, 1, t.deps), 'unmerged', /detached HEAD/);
  keeps();
  gitIn(s1, 'checkout', '-q', '--detach', 'origin/main');
  assert.equal(removeSlot(p.root, t.config, 1, t.deps).removed, true);
});

test('remove moves the slot aside first: a held file refuses with nothing changed; a partial delete leaves lane-<k>.removing-<ts>, which the next setup or remove deletes (I4)', () => {
  const { p, t, s2 } = ready();
  const fail = () => { throw Object.assign(new Error('resource busy'), { code: 'EBUSY' }); };
  refused(() => removeSlot(p.root, t.config, 2, { ...t.deps, rename: fail }), 'held', /EBUSY/);
  assert.deepEqual([fs.existsSync(path.join(s2, '.git')), trustState(s2, { file: t.claudeJson })], [true, 'trusted']);
  const r = removeSlot(p.root, t.config, 2, { ...t.deps, rm: fail });
  assert.deepEqual([r.removed, r.untrust.status, fs.existsSync(s2)], [true, 'removed', false]);
  assert.match(path.basename(r.leftover), /^lane-2\.removing-\d+$/);
  assert.equal(fs.existsSync(r.leftover), true);
  assert.deepEqual(listSlots(p.root, t.config, t.deps).map((s) => [s.k, s.state]), [[1, 'free'], [2, 'missing']], 'a leftover is never a foreign slot');
  assert.deepEqual(sweepRemoving(p.root, t.config, { rm: fail }), { removed: [], kept: [{ path: r.leftover, why: 'EBUSY' }] });
  const again = setupSlots(p.root, t.config, t.deps);
  assert.deepEqual(again.swept, { removed: [r.leftover], kept: [] });
  assert.equal(fs.existsSync(r.leftover), false);
  assert.deepEqual(again.slots.map((s) => s.action), ['kept', 'created']);
});

test('a linked node_modules refuses every prepare before fetch and clean, install needed or not; a git failure is SlotRefused git; a failed install leaves the slot free on the new branch (M1, M2)', () => {
  const { p, t, s1 } = ready({ files: LOCK });
  prepareSlot(p.root, 1, { kind: 'phase', phase: '3' }, t.deps);
  releaseSlot(p.root, 1, { config: t.config });
  fs.mkdirSync(path.join(s1, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(s1, 'dist', 'app.js'), 'x');
  fs.rmSync(path.join(s1, 'node_modules'), { recursive: true });
  const outside = tmpDir('outside');
  fs.symlinkSync(outside, path.join(s1, 'node_modules'), 'junction');
  refused(() => prepareSlot(p.root, 1, { kind: 'phase', phase: '4' }, t.deps), 'link', /node_modules is a link/);
  assert.deepEqual([branchOf(s1), fs.existsSync(path.join(s1, 'dist', 'app.js')), t.calls.length], ['turbo/p3', true, 1], 'nothing cleaned, nothing installed');
  fs.rmSync(path.join(s1, 'node_modules'), { recursive: true });
  const real = slotGit(ISOLATED);
  const noFetch = { ...t.deps, git: (dir, args, o) => (args[0] === 'fetch' ? real(dir, ['fetch', '-q', 'no-such-remote']) : real(dir, args, o)) };
  refused(() => prepareSlot(p.root, 1, { kind: 'phase', phase: '4' }, noFetch), 'git', /git fetch in .* failed/);
  assert.equal(branchOf(s1), 'turbo/p3');
  const failing = { ...t.deps, run: () => ({ code: 1, tail: 'npm ERR! network' }) };
  fs.rmSync(depsFile(s1));
  refused(() => prepareSlot(p.root, 1, { kind: 'phase', phase: '4' }, failing), 'install');
  assert.deepEqual([branchOf(s1), readSlotRecord(s1).job.phase, listSlots(p.root, t.config, t.deps)[0].state], ['turbo/p4', '3', 'free'], 'no job recorded: the next prepare starts over');
});

// v0.11.5 (seen live 2026-12-03): four turbo-salvage/<slice>-<UTC> branches of a phase merged and closed kept their slot
// from a prep job until they were bundled by hand. Those of a phase whose merge is over (salvageDone) go into a verified
// bundle under the project's run directory and are deleted; any other branch still refuses, and then nothing changes.
test('v0.11.5: salvage branches of a phase whose merge is over are bundled, verified and deleted; any other phase\'s keep blocking', () => {
  const { p, t, s1 } = ready();
  prepareSlot(p.root, 1, { kind: 'phase', phase: '39.1' }, t.deps);
  const salvage = (name, file) => {
    gitIn(s1, 'checkout', '-q', '-b', name, 'origin/main');
    fs.writeFileSync(path.join(s1, file), file);
    gitIn(s1, 'add', file);
    gitIn(s1, 'commit', '-q', '-m', `wip ${file}`);
    return head(s1);
  };
  const ours = ['turbo-salvage/39.1-08-20261203T010203Z', 'turbo-salvage/39.1-08-20261203T010203Z-2', 'turbo-salvage/fix-39.1-08-20261203T020000Z'];
  const tips = ours.map((b, i) => salvage(b, `w${i}.js`));
  const other = salvage('turbo-salvage/39.10-01-20261203T010203Z', 'x.js');
  gitIn(s1, 'checkout', '-q', 'turbo/p39.1');
  releaseSlot(p.root, 1, { outcome: 'merged', config: t.config });
  const asked = [];
  const done = { ...t.deps, salvageDone: (phase) => (asked.push(phase), phase === '39.1') };
  const bundles = path.join(p.root, '.planning', 'turbo', 'run', 'salvage');
  // without the check, and with another phase's branch there: refused as before, nothing changed
  refused(() => prepareSlot(p.root, 1, { kind: 'prep', phase: '42' }, t.deps), 'unmerged', /turbo-salvage\/39\.1-08-20261203T010203Z/);
  refused(() => prepareSlot(p.root, 1, { kind: 'prep', phase: '42' }, done), 'unmerged', /turbo-salvage\/39\.10-01-20261203T010203Z/);
  assert.deepEqual(asked.sort(), ['39.1', '39.10']);
  assert.deepEqual(ours.map((b) => gitIn(s1, 'rev-parse', b)), tips);
  assert.equal(fs.existsSync(bundles), false);
  // a branch named otherwise keeps blocking too
  gitIn(s1, 'branch', '-q', '-D', 'turbo-salvage/39.10-01-20261203T010203Z');
  gitIn(s1, 'branch', '-q', 'turbo-salvage/39.1-odd', other);
  refused(() => prepareSlot(p.root, 1, { kind: 'prep', phase: '42' }, done), 'unmerged', /turbo-salvage\/39\.1-odd/);
  gitIn(s1, 'branch', '-q', '-D', 'turbo-salvage/39.1-odd');
  // only the merged phase's salvage is left: bundled, checked, deleted; the slot takes the job
  const r = prepareSlot(p.root, 1, { kind: 'prep', phase: '42' }, done);
  assert.equal(r.branch, 'turbo/prep-42');
  assert.equal(r.salvaged.length, 1);
  const [{ phase, bundle, branches }] = r.salvaged;
  assert.deepEqual([phase, path.dirname(bundle), branches], ['39.1', bundles, [...ours].sort()]);
  assert.match(path.basename(bundle), /^p39\.1-slot1-20261013T120000Z\.bundle$/);
  assert.equal(gitIn(s1, 'branch', '--list', 'turbo-salvage/*'), '');
  // the bundle holds each branch at its tip and is complete against the main checkout
  const heads = gitIn(p.root, 'bundle', 'list-heads', bundle).split(/\r?\n/).sort();
  assert.deepEqual(heads, ours.map((b, i) => `${tips[i]} refs/heads/${b}`).sort());
  gitIn(p.root, 'bundle', 'verify', '-q', bundle);
});
