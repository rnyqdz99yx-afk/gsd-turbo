import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normPath, planEdges, planIdOf, planInfo, planOrder, remaining, resolveDeps } from './exec-graph.mjs';
import { frontList } from './plan-drafts.mjs';
import { findPhaseDir, phaseArtifacts } from './phase-files.mjs';
import { ensureDir, readJsonState, writeJsonAtomic } from './fsx.mjs';
import { buildConfig, buildSettings, fullEntries, loadConfig, readConfigFile, testLists } from './config.mjs';
import { dirKey, locksDir, stateRoot } from './paths.mjs';
import { BUILD_DIR, copyFiles, copyPlan, slotsDir, unlinkOutsideLinks } from './slots.mjs';
import { listWorktrees, outsideLinks } from './worktrees.mjs';
import { dropLaneQuestions, liveAnswer, readAnswers, readQuestions, withFileLock } from './questions.mjs';
import { processAlive } from './merge-lock.mjs';
import { processTable } from './daemon-probe.mjs';
import { JOB_GONE, NO_JOB } from './win-job.mjs';
import { GIT_LIMIT_MS, dropMerge, freeIndexLock, lockGoneWords } from './git-lock.mjs';

// Stage 6 B2 (spec docs/specs/2026-10-17-stage-6-lean-design.md §6.3 step 5, §6.4, §6.6): the deterministic mechanics of
// the build path's build step. The phase's plans as a graph of slices (one slice = one plan, id = the plan id), the
// build state file run/build-p<N>.json, the ready queue, one git worktree per slice, the merge of a finished slice
// into the phase branch, the targeted tests of that merge, and the reconcile after a crash. No model and no sessions:
// turbo-run build (B4) drives these functions.

// v0.10.2: a refused delete of a slice's leftover folder is tried again after each pause (the build process, never the
// supervisor's loop, runs it)
const RM_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);
const RM_BACKOFF_MS = Object.freeze([250, 500, 1000, 2000, 4000, 8000]);
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const zList = (out) => String(out ?? '').split('\0').filter(Boolean);
const toPosix = (p) => p.split(path.sep).join('/');

// git in a directory: its output without the last newline; { ok: true } turns exit 1 (git's documented "no") into null.
// The error names the last line git wrote and keeps all of it (err.stderr): a lock message ends in advice lines.
export function buildGit(env = process.env) {
  return (dir, args, { ok = false, timeout = GIT_LIMIT_MS } = {}) => {
    try {
      return String(execFileSync('git', args, { cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 * 1024 })).replace(/\r?\n$/, '');
    } catch (err) {
      if (ok && err?.status === 1) return null;
      const stderr = String(err?.stderr ?? '');
      const why = err?.code === 'ETIMEDOUT' ? `timed out after ${timeout / 1000} s` : (stderr.trim() || String(err?.message ?? err)).split(/\r?\n/).filter((l) => l.trim()).at(-1);
      const e = new Error(`git ${args[0]} in ${dir} failed: ${why}`);
      e.stderr = stderr;
      e.stdout = String(err?.stdout ?? '');
      e.status = err?.status ?? null;
      throw e;
    }
  };
}
const gitOf = (deps) => deps?.git || buildGit(deps?.env);

// --- the state file ----------------------------------------------------------------------------------------------

// A build state file that exists but cannot be read as one: never taken for a fresh start (reconcile finds orphan
// turbo-build/* branches anyway).
export class BuildStateDamaged extends Error {}

export const SLICE_STATES = Object.freeze(['waiting', 'dispatched', 'running', 'merged', 'owner', 'failed', 'blocked', 'done-before']);
// The moves the build makes; reconcile (git and disk say what happened) sets states without this table.
const MOVES = Object.freeze({
  waiting: ['dispatched', 'done-before'],
  dispatched: ['running', 'waiting'],
  running: ['merged', 'owner', 'failed', 'blocked', 'waiting'],
  owner: ['running', 'waiting'],
  failed: ['waiting'],
  // (running: back to its builder after a restart, lib/build.mjs unfinished)
  blocked: ['waiting', 'merged', 'running'],
  merged: ['waiting', 'done-before'],
  'done-before': [],
});

export const buildStateFile = (runDir, phase) => path.join(runDir, `build-p${phase}.json`);

// The state of phase <N>'s build, or null when there is none. Damaged -> BuildStateDamaged('<file>: <why>').
export function loadBuildState(runDir, phase) {
  const file = buildStateFile(runDir, phase);
  const r = readJsonState(file);
  if (r.state === 'missing') return null;
  if (r.state === 'damaged') throw new BuildStateDamaged(`${file}: ${r.why}`);
  const s = r.value;
  if (s.v !== 1 || !isObj(s.slices) || !Array.isArray(s.order) || !Array.isArray(s.edges)) throw new BuildStateDamaged(`${file}: not a build state of version 1`);
  return s;
}

export function saveBuildState(runDir, phase, state) {
  writeJsonAtomic(buildStateFile(runDir, phase), state);
}

// --- the slice graph ---------------------------------------------------------------------------------------------

const listOf = (text, key) => (frontList(text, key) ?? []).map(normPath).filter(Boolean);

// The plans of the phase's current round as slices: the first round's plans, or (gaps) the gap-closure plans
// (gap_closure: true), which run in rounds of their own. Edges: exec-graph's (depends_on, shared written files,
// key_links reads), only forward in plan order. A slice whose SUMMARY is in HEAD is done (done-before). graphSha
// changes when a plan of the round changes (line endings aside), is added or goes.
// -> { nodes: [{ id, plan, summary, files, deletions, reads, gapClosure, done }], edges, order: [ids], dropped, graphSha }
export function planGraph(root, phase, { gaps = false, deps = {} } = {}) {
  const dir = findPhaseDir(root, phase);
  if (!dir) throw new Error(`no phase directory for phase ${phase}`);
  const rel = toPosix(path.relative(root, dir));
  const git = gitOf(deps);
  let inHead = new Set();
  try {
    inHead = new Set(zList(git(root, ['ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', `${rel}/`])));
  } catch {
    // no commit yet: nothing is done
  }
  const seen = new Map();
  const all = phaseArtifacts(dir).plans.map((p) => {
    const text = fs.readFileSync(path.join(dir, p.file), 'utf8');
    const info = planInfo(text, planIdOf(p.id));
    if (seen.has(info.id)) throw new Error(`plan id ${info.id} names two plan files: ${seen.get(info.id)}, ${p.file}`);
    seen.set(info.id, p.file);
    const summary = `${rel}/${p.id}-SUMMARY.md`;
    const node = { id: info.id, plan: `${rel}/${p.file}`, summary, files: listOf(text, 'files_modified'), deletions: listOf(text, 'files_deleted'), reads: info.reads, gapClosure: info.gapClosure, done: inHead.has(summary) };
    return { info, text, node };
  });
  const round = all.filter((x) => x.node.gapClosure === Boolean(gaps));
  const infos = round.map((x) => x.info);
  const edges = planEdges(infos); // a depends_on cycle throws here
  const order = planOrder(infos).map((p) => p.id);
  const graphSha = sha256(round.map((x) => `${x.node.plan}\0${sha256(x.text.replace(/\r\n/g, '\n'))}\n`).sort().join(''));
  return { nodes: round.map((x) => x.node), edges, order, dropped: resolveDeps(infos).dropped, graphSha };
}

// built (#34, v0.11.9): when the slice's builder finished and the slice was queued for its merge (lib/build.mjs
// stepBuild), or null. The slice stays running until its merge, so the view tells it from one whose builder still works.
const newSlice = (node, now) => {
  const state = node.done ? 'done-before' : 'waiting';
  return {
    state, plan: node.plan, summary: node.summary, base: null, sessions: [], pid: null, worktree: null, branch: null, links: [], merge: null, tests: null,
    question: null, ownerQuestion: null, reason: null, retries: 0, rebuilds: 0, salvage: [], leftover: null, built: null, at: { [state]: now.toISOString() },
  };
};

// A fresh build state of one round. maxBuilders: build.max_builders (the caller reads the config).
export function newBuildState({ phase, graph, head, maxBuilders = 4, round = 0, now = new Date() }) {
  return {
    v: 1, phase: String(phase), round, startedAt: now.toISOString(), head0: head, graphSha: graph.graphSha, maxBuilders,
    edges: graph.edges, order: graph.order, red: null, hold: null,
    slices: Object.fromEntries(graph.nodes.map((n) => [n.id, newSlice(n, now)])),
  };
}

// The slice moved to `to` (or, the same state, only its fields updated), stamped at[to]. fields.session ({ id, role })
// is appended to sessions. failed -> waiting counts a retry, blocked -> waiting a rebuild.
function applySlice(slice, to, fields, now) {
  const { session, state: _state, ...rest } = fields ?? {};
  // #34 (v0.11.9): built holds only while the slice stays running with the session that built it: a move (merged, a
  // failure, a block, a requeue, the owner's card) or a new session takes it away. The reconcile of a relaunch moves
  // every running slice (merged, blocked or waiting) through here, so no mark outlives the run that wrote it. Only a
  // mark there is cleared: a record an older turbo wrote gets no field
  if (slice.built && (to !== slice.state || session)) slice.built = null;
  if (to !== slice.state) {
    if (slice.state === 'failed' && to === 'waiting') slice.retries += 1;
    if (slice.state === 'blocked' && to === 'waiting') slice.rebuilds += 1;
    slice.state = to;
    slice.at = { ...slice.at, [to]: now.toISOString() };
  }
  Object.assign(slice, rest);
  if (session) slice.sessions = [...slice.sessions, { id: session.id, role: session.role, at: session.at ?? now.toISOString() }];
  return slice;
}

// -> the slice; a move not in the table, or an unknown id, throws.
export function setSlice(state, id, to, fields = {}, now = new Date()) {
  const slice = state?.slices?.[id];
  if (!slice) throw new Error(`no slice ${id} in the build state of phase ${state?.phase}`);
  if (to !== slice.state && !MOVES[slice.state]?.includes(to)) throw new Error(`slice ${id}: ${slice.state} -> ${to} is not a build transition`);
  return applySlice(slice, to, fields, now);
}

const LANDED = new Set(['merged', 'done-before']);
const SEATED = new Set(['dispatched', 'running']);

// The slices that start after slice <id>: those that depend on it, directly or through others. waiting: also those that
// wait for it only to take a file it lists (waitsFor); nothing says that these are built on what it does.
export function startsAfter(state, id, { waiting = false } = {}) {
  const seen = new Set([id]);
  // a Set visits what is added while it is walked
  for (const from of seen) {
    for (const e of state.edges ?? []) if (e.from === from) seen.add(e.to);
    if (waiting) for (const [x, s] of Object.entries(state.slices)) if (s.waitsFor?.includes(from)) seen.add(x);
  }
  seen.delete(id);
  return seen;
}

// The merged slices whose tests have no result yet.
export const untestedMerges = (state) => Object.keys(state.slices).filter((id) => state.slices[id].state === 'merged' && state.slices[id].tests === null);

// The slices to dispatch now, the longest remaining chain first, then plan order: waiting slices whose every
// predecessor is merged or done-before, at most maxBuilders minus the slices dispatched or running (a slice waiting
// for its owner takes no seat, and since v0.13.2 neither does one that is built: its session is over; with five seats and
// three slices waiting for their merges two builders worked, #62). None while the phase branch is red (state.red), on hold
// (state.hold: a pause, an attend), or while a merged slice is not yet tested (tests: null). waitsFor (v0.13.1,
// lib/build.mjs partsOf): the slices a blocked one waits for besides its predecessors, since they list a file it needs; one
// that starts after it itself is not waited for (two parts that each took the other's file: the graph then puts one of them
// first).
// idle: the slices whose session is over though nothing says so in the state yet; they take no seat either.
// fits(id, predecessors): given only while the tests of a merge run (lib/build.mjs besideTests, #62): the ready slices no
// predecessor of which is still to be tested, and that it says can start from the last tested commit.
export function nextReady(state, { maxBuilders = state.maxBuilders, idle = [], fits = null } = {}) {
  if (state.red || state.hold) return [];
  const slices = state.slices;
  const ids = Object.keys(slices);
  const untested = untestedMerges(state);
  if (untested.length && !fits) return [];
  const seats = maxBuilders - ids.filter((id) => SEATED.has(slices[id].state) && !slices[id].built && !idle.includes(id)).length;
  if (!(seats > 0)) return [];
  const known = new Set(ids);
  const edges = state.edges.filter((e) => known.has(e.from) && known.has(e.to));
  const preds = new Map(ids.map((id) => [id, []]));
  // an edge from a slice the state no longer has holds its dependent: nothing is dispatched past it
  for (const e of state.edges) preds.get(e.to)?.push(e.from);
  const landed = (p) => LANDED.has(slices[p]?.state) && !untested.includes(p);
  const ready = ids.filter((id) => slices[id].state === 'waiting' && preds.get(id).every(landed) && (slices[id].waitsFor ?? []).every((p) => !slices[p] || landed(p) || startsAfter(state, id, { waiting: true }).has(p)));
  const prio = remaining(ids.map((id) => ({ id })), edges, new Map(ids.map((id) => [id, 1])), 0);
  const rank = (id) => {
    const i = state.order.indexOf(id);
    return i < 0 ? Infinity : i;
  };
  ready.sort((a, b) => prio.get(b) - prio.get(a) || rank(a) - rank(b) || a.localeCompare(b, 'en', { numeric: true }));
  const out = [];
  for (const id of ready) if (out.length < seats && (!fits || fits(id, preds.get(id)))) out.push(id);
  return out;
}

// #62: the merges whose tests are the only reason why no builder starts now (for the view): a seat is free, and a slice would
// start if they were green. -> [ids] | []
export function heldByTests(state, { maxBuilders = state.maxBuilders } = {}) {
  const untested = untestedMerges(state);
  const green = Object.fromEntries(untested.map((id) => [id, { ...state.slices[id], tests: 'green' }]));
  return untested.length && nextReady({ ...state, slices: { ...state.slices, ...green } }, { maxBuilders }).length ? untested : [];
}

// --- slice worktrees ---------------------------------------------------------------------------------------------

// Git refuses a command while another git process holds the index or the config lock: tried again after 2, 4, 8 s.
export const MERGE_RETRY_MS = Object.freeze([2000, 4000, 8000]);
// (v0.13.7: an old git's merge names no lock: lib/git-lock.mjs dropMerge)
export const LOCK_ERROR = /Unable to create '[^']*\.lock'|\b(?:index|config)\.lock\b|\bUnable to write index\b|\bfatal: stash failed\b/;
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const isLockError = (err) => LOCK_ERROR.test(`${err?.message ?? ''}\n${err?.stderr ?? ''}`);
const firstLine = (err) => String(err?.message ?? err).split(/\r?\n/)[0];

// run() again after each pause of MERGE_RETRY_MS while it fails on a held lock; then the lock error is thrown.
// before() runs ahead of each pause (a merge aborts what the failed attempt left).
function lockRetry(run, { sleep = sleepSync, before = () => {} } = {}) {
  for (let i = 0; ; i++) {
    try {
      return run();
    } catch (err) {
      if (!isLockError(err) || i >= MERGE_RETRY_MS.length) throw err;
      before();
      sleep(MERGE_RETRY_MS[i]);
    }
  }
}

const LINKS_BEGIN = '# gsd-turbo build links: begin';
const LINKS_END = '# gsd-turbo build links: end';
const ignoreLine = (rel) => `/${rel.replace(/[\\*?[]/g, '\\$&')}`;
const gitPath = (git, dir, name) => path.resolve(dir, git(dir, ['rev-parse', '--git-path', name]));
const lstatOrNull = (p) => {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
};
const hasBranch = (git, root, branch) => git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { ok: true }) !== null;
const rmTree = (p) => fs.rmSync(p, { recursive: true, force: true, maxRetries: 3 });
// What wt is to the repository: 'listed' (a worktree git lists, with its own .git file), 'broken' (listed, but
// prunable or without its .git file), 'none' (not listed), 'unknown' (the listing failed: nothing may be removed or
// skipped on its account). A removal Windows stops halfway leaves a folder git no longer lists, or lists without its
// .git file: git must never run in such a folder, it would find a repository above it.
function worktreeState(git, root, wt) {
  let list;
  try {
    list = listWorktrees(root, { git });
  } catch {
    return 'unknown';
  }
  const key = dirKey(wt);
  const w = list.find((x) => dirKey(x.path) === key);
  if (!w) return 'none';
  return !w.prunable && lstatOrNull(path.join(wt, '.git'))?.isFile() ? 'listed' : 'broken';
}
// The count of commits of `rev` that no other ref holds (every branch but `branch`, tags, remotes, the checkout's
// HEAD); not --all, which also counts the HEAD of the slice's own worktree.
const commitsOnNoOtherRef = (git, root, rev, branch) => Number(git(root, ['rev-list', '--count', rev, '--not', `--exclude=${branch}`, '--branches', '--tags', '--remotes', 'HEAD']));
// The slice branch deleted only when another ref holds every commit of it; a branch still checked out stays.
function dropBranch(git, root, branch) {
  if (!hasBranch(git, root, branch) || commitsOnNoOtherRef(git, root, `refs/heads/${branch}`, branch) !== 0) return false;
  try {
    git(root, ['branch', '-q', '-D', branch]);
    return true;
  } catch {
    return false;
  }
}

export const sliceBranch = (id) => `turbo-build/${id}`;

// <slots folder>/b/<plan id>: outside the lane checkout (its test runner and linters never see a slice), the same
// path every time for a slice (claude --resume finds its session by the cwd).
export function sliceWorktreePath(root, id) {
  return path.join(slotsDir(stateRoot(root), loadConfig(root)), BUILD_DIR, id);
}

// The links of the build worktrees hidden from git status in the common info/exclude, a block turbo replaces whole: a
// .gitignore line `node_modules/` never matches a link.
function writeLinksExclude(git, root, links) {
  const file = path.join(path.resolve(root, git(root, ['rev-parse', '--git-common-dir'])), 'info', 'exclude');
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    // none yet
  }
  const start = text.indexOf(LINKS_BEGIN);
  const end = text.indexOf(LINKS_END);
  const block = start >= 0 && end > start;
  const had = block ? text.slice(start + LINKS_BEGIN.length, end).split(/\r?\n/).filter(Boolean) : [];
  const kept = block ? text.slice(0, start) + text.slice(end + LINKS_END.length).replace(/^\r?\n/, '') : text;
  const lines = [...new Set([...had, ...links.map(ignoreLine)])].sort();
  if (!lines.length) return;
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, `${kept}${kept && !kept.endsWith('\n') ? '\n' : ''}${[LINKS_BEGIN, ...lines, LINKS_END].join('\n')}\n`);
}

// The lane's node_modules of each test.full directory as a link in the worktree wt (a junction on Windows), hidden from
// git status. -> [rel] of the links made
function linkTestDeps(git, root, wt, config) {
  const links = [];
  for (const { dir } of fullEntries(config.test?.full, root)) {
    const rel = dir ? `${dir}/node_modules` : 'node_modules';
    const target = path.resolve(root, ...rel.split('/'));
    const link = path.join(wt, ...rel.split('/'));
    // only a real directory: a link in the lane is never chained
    if (!lstatOrNull(target)?.isDirectory() || lstatOrNull(link)) continue;
    ensureDir(path.dirname(link));
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    links.push(rel);
  }
  writeLinksExclude(git, root, links);
  return links;
}

// The packages of a full run in a worktree of its own (runBaseTests) as a real folder there, every file a hard link of the
// lane's: no copy, and nothing written to a new file reaches the lane. Seen in seven phases of one project: with the link
// of linkTestDeps Node resolves a package to where the link leads, outside the checkout; a test that keeps its lookups
// inside the checkout then finds the package and none of the package's own dependencies («Cannot find module»), so every
// base run was red on a fault the lane never has, ran twice, and excused that red. (NODE_PRESERVE_SYMLINKS is no way
// out: a runner started by its .bin script then loads twice, once by each path.) A link inside the packages that leads
// elsewhere keeps leading there; one that stays inside them leads to its place in the new folder. Links are made
// LINKS_AT_ONCE at a time, off the event loop (13 000 files: under a minute on a busy Windows disk). Where the file system
// refuses (another volume, no hard links), the link of linkTestDeps as before.
// -> [{ rel, why: null | why it is a link after all }]
const LINKS_AT_ONCE = 4;
async function mirrorTestDeps(git, root, wt, config, { link = fs.promises.link } = {}) {
  const out = [];
  for (const { dir } of fullEntries(config.test?.full, root)) {
    const rel = dir ? `${dir}/node_modules` : 'node_modules';
    const from = path.resolve(root, ...rel.split('/'));
    const to = path.join(wt, ...rel.split('/'));
    if (!lstatOrNull(from)?.isDirectory() || lstatOrNull(to)) continue;
    try {
      await mirrorTree(from, to, link);
      out.push({ rel, why: null });
    } catch (err) {
      if (lstatOrNull(to)) {
        unlinkOutsideLinks(to);
        rmTree(to);
      }
      out.push({ rel, why: err?.code || firstLine(err) });
    }
  }
  // the ones left out get their link, and all are hidden from git status
  linkTestDeps(git, root, wt, config);
  writeLinksExclude(git, root, out.map((x) => x.rel));
  return out;
}
async function mirrorTree(from, to, link) {
  // a cache a tool keeps in node_modules (.cache, .vite) is written anew while others' tests run: a file gone since it was
  // listed is no part of the packages
  const gone = (err, p) => err?.code === 'ENOENT' && !lstatOrNull(p);
  const files = [];
  const links = [];
  const walk = async (a, b) => {
    await fs.promises.mkdir(b, { recursive: true });
    const entries = await fs.promises.readdir(a, { withFileTypes: true }).catch((err) => {
      if (gone(err, a)) return [];
      throw err;
    });
    for (const e of entries) {
      const pair = [path.join(a, e.name), path.join(b, e.name)];
      if (e.isSymbolicLink()) links.push(pair);
      else if (e.isDirectory()) await walk(...pair);
      else if (e.isFile()) files.push(pair);
    }
  };
  await walk(from, to);
  let next = 0;
  let failed = null;
  await Promise.all(Array.from({ length: LINKS_AT_ONCE }, async () => {
    while (next < files.length && !failed) {
      const [a, b] = files[next++];
      try {
        await link(a, b);
      } catch (err) {
        if (!gone(err, a)) failed ??= err;
      }
    }
  }));
  if (failed) throw failed;
  for (const [a, b] of links) {
    let type;
    try {
      type = fs.statSync(a).isDirectory() ? (process.platform === 'win32' ? 'junction' : 'dir') : 'file';
    } catch {
      continue; // it leads to nothing in the lane either
    }
    const target = fs.readlinkSync(a);
    const abs = path.resolve(path.dirname(a), target);
    const inner = path.relative(from, abs);
    const own = !inner.startsWith('..') && !path.isAbsolute(inner);
    fs.symlinkSync(own && !path.isAbsolute(target) ? target : own ? path.join(to, inner) : abs, b, type);
  }
}

// The lane's test marker (and its import graph) into the worktree when every full run it records is an ancestor of
// the base: the builder's tests then run targeted from the lane's last full green run.
function seedMarker(git, root, wt, baseSha) {
  const marker = readJsonState(gitPath(git, root, 'turbo-last-green')).value;
  if (!marker) return;
  const shas = [marker.fullSha, ...Object.values(isObj(marker.entries) ? marker.entries : {}).map((e) => e?.fullSha)].filter((s) => s !== undefined);
  if (!shas.length || shas.some((s) => typeof s !== 'string' || !/^[0-9a-f]{40,64}$/.test(s))) return;
  for (const s of shas) if (git(root, ['merge-base', '--is-ancestor', s, baseSha], { ok: true }) === null) return;
  writeJsonAtomic(gitPath(git, wt, 'turbo-last-green'), marker);
  const graph = readJsonState(gitPath(git, root, 'turbo-import-graph.json')).value;
  if (graph && graph.fullSha === marker.fullSha) writeJsonAtomic(gitPath(git, wt, 'turbo-import-graph.json'), graph);
}

// A worktree for slice <id> on branch turbo-build/<id> from baseSha (the phase branch's HEAD), with the lane's
// node_modules of each test.full directory as a link (a junction on Windows), the lanes.copy files and the lane's test
// marker. A worktree or branch that exists already is refused, nothing changed. -> { path, branch, links: [rel] }
// deps: { git, sleep, env }
export function createSliceWorktree(root, { phase, id, baseSha }, deps = {}) {
  const git = gitOf(deps);
  const config = loadConfig(root);
  const wt = sliceWorktreePath(root, id);
  const branch = sliceBranch(id);
  if (lstatOrNull(wt)) throw new Error(`the worktree of slice ${id} (phase ${phase}) exists: ${wt}`);
  if (hasBranch(git, root, branch)) throw new Error(`branch ${branch} of slice ${id} (phase ${phase}) exists`);
  ensureDir(path.dirname(wt));
  try {
    // a retry after an attempt that made the branch already takes the branch as it is
    const add = () => (hasBranch(git, root, branch) ? ['worktree', 'add', '-q', toPosix(wt), branch] : ['worktree', 'add', '-q', '-b', branch, toPosix(wt), baseSha]);
    lockRetry(() => git(root, add()), { sleep: deps.sleep });
    const links = linkTestDeps(git, root, wt, config);
    copyFiles(root, wt, copyPlan(root, config, { git }).files);
    try {
      seedMarker(git, root, wt, baseSha);
    } catch {
      // the marker only saves time (a commit it names may be gone): without it the builder's first run is full
    }
    return { path: wt, branch, links };
  } catch (err) {
    // nothing of this attempt stays: the worktree, then the branch it made (no commit of its own yet)
    removeSliceWorktree(root, { path: wt, branch, deleteBranch: false }, deps);
    dropBranch(git, root, branch);
    throw err;
  }
}

// The worktree the next phase's plans are written in while this one is checked (lib/slice-ahead.mjs): detached at sha, no
// branch of its own; the lane's node_modules as links, for the slicer to read. What an earlier one left goes first.
export function createAheadWorktree(root, { path: wt, sha }, deps = {}) {
  const git = gitOf(deps);
  const r = removeSliceWorktree(root, { path: wt, branch: null, deleteBranch: false }, deps);
  if (r.leftover) throw new Error(`the worktree ${wt} is left from before and cannot be removed: ${r.why}`);
  ensureDir(path.dirname(wt));
  lockRetry(() => git(root, ['worktree', 'add', '-q', '--detach', toPosix(wt), sha]), { sleep: deps.sleep });
  linkTestDeps(git, root, wt, loadConfig(root));
}

// v0.13.2: `git worktree add` locks the record it makes and takes the lock off at its end. Ended in between (a power cut, a
// stop of the build, turbo's own time limit on a busy disk) it leaves a worktree that `worktree remove --force` refuses and
// `prune` skips: the slice could never start again, its card spoke of a program that holds the folder, and under
// b/base-p<N> no red of the phase base was known for the rest of the phase. That lock goes: git's own word for it, or, where
// git speaks another language, a worktree without an index (written at the end of the checkout). Any other lock is
// somebody's and holds.
function unlockUnfinished(git, root, wt) {
  try {
    const key = dirKey(wt);
    const w = listWorktrees(root, { git }).find((x) => dirKey(x.path) === key);
    if (!w || w.locked === null) return;
    const made = lstatOrNull(path.join(wt, '.git'))?.isFile() && lstatOrNull(gitPath(git, wt, 'index'));
    if (w.locked === 'initializing' || !made) git(root, ['worktree', 'unlock', toPosix(wt)]);
  } catch {
    // git says why at the removal
  }
}

// v0.13.3 (#64: a builder was ended at its time limit, a test run it had left in the background held its worktree, and the card named
// only the folder): the processes whose command line names a file under wt, for whoever ends them: turbo does not, for only their
// words tie them to it, and an editor somebody opened there has the same. -> '; from there: <pid> <program>, …' | ''
function runningFrom(wt, table = processTable) {
  const plain = (x) => String(x).replace(/["\\/]+/g, '/').toLowerCase();
  const own = `${plain(wt)}/`;
  const rows = (table()?.rows ?? []).filter((r) => r.pid !== process.pid && plain(r.cmd).includes(own));
  return rows.length ? `; from there: ${rows.slice(0, 5).map((r) => `${r.pid} ${path.win32.basename(/^"([^"]+)"|^(\S+)/.exec(r.cmd)?.slice(1).find(Boolean) ?? '')}`).join(', ')}` : '';
}

// The slice worktree removed without ever following a link: links that lead outside it are unlinked as links first,
// and nothing is removed while one remains. Its branch goes only when every commit of it is on HEAD (deleteBranch).
// A removal git or Windows refuses is no failure: { removed: false, leftover: path, why }, the branch kept. What a
// removal stopped halfway left (a folder git no longer lists) is deleted as a plain folder, now or by a later call.
// -> { removed, leftover: path | null, why: string | null }
// deps: { git, rm (a folder's recursive delete), env, table (processTable) }
export function removeSliceWorktree(root, { path: wt, branch, deleteBranch = true }, deps = {}) {
  const git = gitOf(deps);
  const left = (why) => ({ removed: false, leftover: wt, why });
  unlockUnfinished(git, root, wt);
  if (lstatOrNull(wt)) {
    try {
      unlinkOutsideLinks(wt);
    } catch (err) {
      return left(`a link in it cannot be removed: ${err?.code || firstLine(err)}`);
    }
    const links = outsideLinks(wt);
    if (links.length) return left(`links outside it remain (${links.map((l) => l.path).join(', ')}); nothing was removed`);
    let ws = worktreeState(git, root, wt);
    if (ws === 'unknown') return left('git cannot list the worktrees; nothing was removed');
    if (ws === 'listed') {
      try {
        git(root, ['worktree', 'remove', '--force', toPosix(wt)]);
      } catch (err) {
        // git may have given the worktree up and left files a process holds: then what is left is a plain folder
        ws = worktreeState(git, root, wt);
        if (ws === 'listed' || ws === 'unknown') return left(firstLine(err));
      }
    }
    if (lstatOrNull(wt)) {
      // v0.10.2: Windows releases a handle late (an indexer, an antivirus, a builder that just exited): a refused delete
      // is tried again with a back-off (about 16 s in all) before the slice waits for the owner
      const rm = deps.rm || rmTree;
      const sleep = deps.sleep || sleepMs;
      for (let i = 0; ; i++) {
        try {
          rm(wt);
          break;
        } catch (err) {
          const code = err?.code;
          if (RM_RETRY_CODES.has(code) && i < RM_BACKOFF_MS.length) {
            sleep(RM_BACKOFF_MS[i]);
            continue;
          }
          const tried = RM_RETRY_CODES.has(code) ? `${code}, ${i + 1} tries over ${Math.round(RM_BACKOFF_MS.reduce((a, b) => a + b, 0) / 1000)} s: a process still holds a file in it${runningFrom(wt, deps.table)}` : (code || firstLine(err));
          return left(`what is left of it is no worktree any more and cannot be deleted yet (${tried})`);
        }
      }
    }
    // a record left without its folder goes with the prune below, a locked one too: the folder was turbo's own
    if (ws === 'broken') {
      try {
        git(root, ['worktree', 'unlock', toPosix(wt)]);
      } catch {
        // not locked
      }
    }
  }
  try {
    git(root, ['worktree', 'prune']);
  } catch {
    // a stale entry stays listed until the next prune
  }
  let why = null;
  if (deleteBranch && branch && hasBranch(git, root, branch)) {
    if (git(root, ['rev-list', '--count', `HEAD..refs/heads/${branch}`]) !== '0') why = `branch ${branch} has commits not on HEAD: kept`;
    else {
      try {
        git(root, ['branch', '-q', '-d', branch]);
      } catch (err) {
        why = `branch ${branch} kept: ${firstLine(err)}`;
      }
    }
  }
  return { removed: true, leftover: null, why };
}

// --- merge a slice, test the merge ---------------------------------------------------------------------------------

// One merge at a time per phase. A B4 process lock must use another file name.
export class BuildLocked extends Error {}
export const buildLockFile = (root, phase) => path.join(locksDir(root), `build-p${phase}`);
// How a merge is found again after a crash.
export const mergeSubject = (phase, id) => `chore(phase-${phase}): merge slice ${id}`;
const BUILD_LOCK_WAIT_MS = 60000;
// A lock whose owner is gone is taken over once it is this old (the moment between creating the file and writing the
// owner into it); a lock older than BUILD_LOCK_MAX_MS is a crash's even when its pid runs again (Windows reuses pids):
// a merge holds the lock for seconds, its tests run outside it.
const BUILD_LOCK_STALE_MS = 10000;
const BUILD_LOCK_MAX_MS = 30 * 60000;
// the lock token is `<pid>-<uuid>` (withFileLock)
const lockOwnerAlive = (file) => (token) => {
  const st = lstatOrNull(file);
  if (st && Date.now() - st.mtimeMs > BUILD_LOCK_MAX_MS) return false;
  const pid = Number(/^(\d+)-/.exec(String(token))?.[1]);
  return Number.isInteger(pid) && pid > 0 && processAlive(pid);
};
const SELF_CHECK_FAILED = /^##\s*Self-Check:\s*FAILED/m;
const statusNames = (out) => String(out ?? '').split(/\r?\n/).filter((l) => l.trim()).map((l) => l.slice(3));
const succeeds = (git, dir, args) => {
  try {
    git(dir, args);
    return true;
  } catch {
    return false;
  }
};

// The SUMMARY path (project-relative) of plan <id> of the phase: its PLAN.md's name with -SUMMARY.md; null without one.
export function sliceSummary(root, phase, id) {
  const dir = findPhaseDir(root, phase);
  const p = dir ? phaseArtifacts(dir).plans.find((x) => planIdOf(x.id) === id) : null;
  return p ? `${toPosix(path.relative(root, dir))}/${p.id}-SUMMARY.md` : null;
}

// The newest merge commit on HEAD's first-parent line whose subject is the slice's (and that holds `tip`), or null.
export function findSliceMerge(root, phase, id, { tip = null, deps = {} } = {}) {
  const git = gitOf(deps);
  const subject = mergeSubject(phase, id);
  let out = '';
  try {
    out = git(root, ['log', '--first-parent', '--merges', '-F', `--grep=${subject}`, '--format=%H%x1f%s', 'HEAD']);
  } catch {
    return null; // no commit yet
  }
  for (const line of out.split(/\r?\n/).filter(Boolean)) {
    const [sha, s] = line.split('\x1f');
    if (s !== subject) continue;
    if (tip && git(root, ['merge-base', '--is-ancestor', tip, sha], { ok: true }) === null) continue;
    return sha;
  }
  return null;
}

// Slice <id>'s branch merged into the phase branch (the checkout at root) with `git merge --no-ff`, under the build lock
// locks/build-p<N>. A branch already merged (a crash after the merge) is not merged again: its merge commit is found by
// its subject. Before anything is merged: the SUMMARY on the branch, at least one commit beyond HEAD, no
// `## Self-Check: FAILED`, a clean worktree and a clean checkout. A held index or config lock is waited for
// (MERGE_RETRY_MS); a conflict is aborted. Every refusal leaves the checkout as it was (no MERGE_HEAD, HEAD unchanged)
// and the branch and worktree in place. After the merge the worktree and branch go (a leftover is reported, never a
// failure). A conflict in nothing but files a test.lists command rewrites from the tree (two parallel slices that both
// added to one list) is no conflict of the slices: the phase branch's side of them is taken, and stale names them for the
// caller to refresh.
// -> { sha, already?: true, leftover?: path, stale?: [files] } | { blocked: true, kind: 'artifacts'|'dirty'|'checkout'|'conflict'|'lock'|'git', reason }
// deps: { git, sleep (sync ms), lockWaitMs, env, leave }
// leave (v0.13.4): files whose change may lie in the checkout uncommitted while the slice is merged (turbo's and GSD's own planning files
// in a slot, lib/build.mjs commitOwnPlanning), when it is not staged and the slice does not touch them: git leaves them as they are then
export function mergeSlice(root, { phase, id, path: wt, branch }, deps = {}) {
  const git = gitOf(deps);
  const locked = () => new BuildLocked(`the build of phase ${phase} is locked by another turbo-run (build-p${phase}); try again`);
  const file = buildLockFile(root, phase);
  return withFileLock(file, merge, { waitMs: deps.lockWaitMs ?? BUILD_LOCK_WAIT_MS, staleMs: BUILD_LOCK_STALE_MS, alive: lockOwnerAlive(file), locked });

  function merge() {
    const blocked = (kind, reason) => ({ blocked: true, kind, reason });
    const done = (sha, extra = {}) => {
      const r = removeSliceWorktree(root, { path: wt, branch }, deps);
      return { sha, ...extra, ...(r.leftover ? { leftover: r.leftover } : {}) };
    };
    const tip = git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], { ok: true });
    if (tip === null) {
      const found = findSliceMerge(root, phase, id, { deps });
      return found ? done(found, { already: true }) : blocked('git', `no branch ${branch}`);
    }
    if (git(root, ['merge-base', '--is-ancestor', tip, 'HEAD'], { ok: true }) !== null) {
      const found = findSliceMerge(root, phase, id, { tip, deps });
      if (found) return done(found, { already: true });
    }
    const summary = sliceSummary(root, phase, id);
    if (!summary) return blocked('artifacts', `no plan ${id} in phase ${phase}`);
    if (!succeeds(git, root, ['cat-file', '-e', `${tip}:${summary}`])) return blocked('artifacts', `no ${summary} on ${branch}`);
    if (git(root, ['rev-list', '--count', `HEAD..${tip}`]) === '0') return blocked('artifacts', `no commit on ${branch}`);
    if (SELF_CHECK_FAILED.test(git(root, ['show', `${tip}:${summary}`]))) return blocked('artifacts', `${summary} on ${branch} says Self-Check: FAILED`);
    // git runs only in a listed worktree (in a leftover folder it would find the repository above it)
    const ws = wt && lstatOrNull(wt) ? worktreeState(git, root, wt) : 'none';
    if (ws === 'unknown') return blocked('git', `git cannot list the worktrees, so the worktree of slice ${id} cannot be checked`);
    if (ws === 'listed') {
      const dirty = statusNames(git(wt, ['status', '--porcelain', '--untracked-files=normal']));
      if (dirty.length) return blocked('dirty', `uncommitted files in the worktree of slice ${id}: ${dirty.slice(0, 10).join(', ')}`);
    }
    const lies = new Set(deps.leave ?? []);
    if (lies.size) for (const f of zList(git(root, ['diff', '-z', '--name-only', '--no-renames', `HEAD...${tip}`]))) lies.delete(f);
    const changed = statusNames(git(root, ['status', '--porcelain', '--untracked-files=no']).split(/\r?\n/).filter((l) => !(l.startsWith(' M ') && lies.has(l.slice(3)))).join('\n'));
    if (changed.length) return blocked('checkout', `uncommitted changes in the phase checkout: ${changed.slice(0, 10).join(', ')}`);
    // read before the merge: a conflict may stand in the config itself
    const lists = new Set(testLists(loadConfig(root)).filter((l) => l.refresh).flatMap((l) => l.files));
    const mergeHead = () => git(root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { ok: true }) !== null;
    const abort = () => dropMerge(git, root);
    try {
      lockRetry(() => git(root, ['merge', '--no-ff', '--no-edit', '-m', mergeSubject(phase, id), tip]), { sleep: deps.sleep, before: abort });
    } catch (err) {
      if (isLockError(err)) {
        abort();
        const line = `${err.stderr ?? ''}\n${err.message}`.split(/\r?\n/).find((l) => LOCK_ERROR.test(l))?.trim();
        const lock = gitPath(git, root, 'index.lock');
        const named = /\.lock\b/.test(line) || !lstatOrNull(lock) ? '' : ` (${toPosix(lock)})`;
        return blocked('lock', `git merge found a lock held after ${MERGE_RETRY_MS.reduce((a, b) => a + b, 0) / 1000} s: ${line}${named}`);
      }
      if (mergeHead()) {
        const files = (git(root, ['diff', '--name-only', '--diff-filter=U'], { ok: true }) ?? '').split(/\r?\n/).filter(Boolean);
        const names = files.map((f) => `:(literal)${f}`);
        // a side that lacks the file, or a commit a hook refuses: a conflict like any other
        if (files.length && files.every((f) => lists.has(f)) && [['checkout', '-q', '--ours', '--', ...names], ['add', '--', ...names], ['commit', '-q', '-m', mergeSubject(phase, id)]].every((a) => succeeds(git, root, a))) {
          return done(git(root, ['rev-parse', 'HEAD']), { stale: files });
        }
        git(root, ['merge', '--abort']);
        if (files.length) return blocked('conflict', `merge conflict in ${files.join(', ')}`);
      }
      return blocked('git', firstLine(err));
    }
    return done(git(root, ['rev-parse', 'HEAD']));
  }
}

// v0.13.2: what a git ended in the middle leaves in the phase checkout (the build's tree is ended while it merges or commits:
// a stop, a relaunch, a crash, a reboot), taken back before anything is merged there; only the runner of the phase calls it.
// Before, nothing did: a stale index.lock blocked every merge, half a merge was asked about as somebody's change, and each
// Try again built the finished slice once more.
// - index.lock, still the same after MERGE_RETRY_MS: removed in a lane's slot, where no git but turbo's is at work; in a
//   checkout of the user's own a git of theirs may hold it (a commit whose editor is open): it stays. v0.13.4: in a slot too
//   while a git runs that may hold it (lib/git-lock.mjs), or when nobody can tell;
// - a merge of a slice's branch that has no commit yet (MERGE_HEAD): aborted, and made again later, while everything it
//   changed is still as git made it (untouchedMerge): a conflict somebody solved in it is nowhere else;
// - the files of such a merge written while the index is still the old one (halfWritten): put back, in a slot only.
// lock: freeIndexLock's options; leave: mergeSlice's: such a file, changed and not staged, lay there before the merge and is none of
// its changes -> what was done, for the log: [line]
export function clearCutGit(root, { slot = false, lock: how = {}, leave = [] } = {}, deps = {}) {
  const git = gitOf(deps);
  const ofMerge = (e) => !(e.startsWith(' M ') && leave.includes(e.slice(3)));
  const sleep = deps.sleep ?? sleepSync;
  const done = [];
  const lock = gitPath(git, root, 'index.lock');
  if (!slot) {
    for (const ms of MERGE_RETRY_MS) if (lstatOrNull(lock)) sleep(ms);
    if (lstatOrNull(lock)) return done;
  } else if (lstatOrNull(lock)) {
    const r = freeIndexLock(lock, { sleep, gitsMs: 60000, ...how, limitMs: 0 });
    if (!r.gone) return [`${toPosix(lock)} stays: ${r.why}`];
    if (r.removed) done.push(lockGoneWords(toPosix(lock), r));
  }
  const tips = git(root, ['for-each-ref', '--format=%(objectname) %(refname:short)', 'refs/heads/turbo-build/']).split(/\r?\n/).filter(Boolean).map((l) => l.split(' '));
  const merging = git(root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { ok: true });
  if (merging !== null) {
    const ours = tips.find(([sha]) => sha === merging);
    if (ours && untouchedMerge(git, root, merging, ofMerge) && succeeds(git, root, ['merge', '--abort'])) done.push(`took back the merge of ${ours[1]}, ended before its commit; it is made again`);
  } else if (slot) {
    const half = halfWritten(git, root, tips, ofMerge);
    if (half) {
      const names = half.tracked.map((f) => `:(literal)${f}`);
      if (names.length) git(root, ['checkout', '-q', 'HEAD', '--', ...names]);
      for (const f of half.added) fs.rmSync(path.join(root, ...f.split('/')), { force: true });
      done.push(`took back the merge of ${half.branch}, ended while its files were written (${half.tracked.length + half.added.length}); it is made again`);
    }
  }
  return done;
}
// The merge of a slice's branch that git was ended in while it wrote the merged files: every changed file of the checkout is,
// byte for byte, what that merge makes of it (git merge-tree, from git 2.38 on; an older git and a merge with conflicts tell
// nothing). A change of anybody else beside them: null, nothing is touched.
// -> { branch, tracked: [files to put back], added: [new files to remove] } | null
function halfWritten(git, root, tips, ofMerge) {
  const entries = changedNow(git, root, 'all').filter(ofMerge);
  const tracked = entries.filter((e) => !e.startsWith('??')).map((e) => e.slice(3));
  const fresh = entries.filter((e) => e.startsWith('??')).map((e) => e.slice(3));
  if (!entries.length || entries.some((e) => !/^(?: [MD]|\?\?)/.test(e))) return null;
  const blob = blobIn(git, root);
  for (const [tip, branch] of tips) {
    if (git(root, ['merge-base', '--is-ancestor', tip, 'HEAD'], { ok: true }) !== null) continue;
    const made = mergeResult(git, root, tip);
    if (!made || made.conflict) continue;
    const added = fresh.filter((f) => made.files.has(f) && made.files.get(f) === blob(f));
    if ((tracked.length || added.length) && tracked.every((f) => (made.files.get(f) ?? null) === blob(f))) return { branch, tracked, added };
  }
  return null;
}
// Whether the merge of tip that stands here without its commit is all git's own work: every file it changes, and every other
// changed one, is what git makes of that merge, its conflict marks included (they name the tip as mergeSlice gives it).
function untouchedMerge(git, root, tip, ofMerge) {
  const made = mergeResult(git, root, tip);
  if (!made) return false;
  const blob = blobIn(git, root);
  const files = new Set([...zList(git(root, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', 'HEAD', made.tree])), ...changedNow(git, root, 'no').filter(ofMerge).map((e) => e.slice(3))]);
  return [...files].every((f) => (made.files.get(f) ?? null) === blob(f));
}
const changedNow = (git, root, untracked) => zList(git(root, ['status', '--porcelain', '-z', `--untracked-files=${untracked}`, '--no-renames']));
const blobIn = (git, root) => (f) => (lstatOrNull(path.join(root, ...f.split('/')))?.isFile() ? git(root, ['hash-object', '--', f]) : null);
// What git makes of merging tip into HEAD -> { tree, files: Map path -> blob, conflict } | null (git before 2.38 cannot say)
function mergeResult(git, root, tip) {
  let out;
  let conflict = false;
  try {
    out = git(root, ['merge-tree', '--write-tree', '--no-messages', 'HEAD', tip]);
  } catch (err) {
    if (err.status !== 1) return null;
    out = err.stdout;
    conflict = true;
  }
  const tree = /^[0-9a-f]{40,64}/.exec(out ?? '')?.[0];
  if (!tree) return null;
  return { tree, conflict, files: new Map(zList(git(root, ['ls-tree', '-r', '-z', tree])).map((l) => [l.slice(l.indexOf('\t') + 1), l.split(/[ \t]/)[2]])) };
}

const TREE_TIMEOUT = fileURLToPath(new URL('./tree-timeout.mjs', import.meta.url));
const TURBO_RUN = fileURLToPath(new URL('../bin/turbo-run.mjs', import.meta.url));
// test-changed's own words for a run (or an entry of it) that takes every test, printed before the first one
export const RAN_FULL = /^\[turbo-test\] (?:.+: )?full: /m;

// The targeted tests of one merge (turbo-run test-changed --merge <sha>), or with sha null a plain test-changed (the
// retest after a fix, counted as usual), under a time limit that ends the whole process tree. Output to
// <runDir>/build-p<N>/tests-<sha7>.log (tests-retest-<ms>.log). v0.11.7: with `only` (project-relative test files),
// those files alone (turbo-run test-changed --only, exit 2 when they cannot run alone), to tests-rerun-<ms>.log.
// -> { green, code, line (the last line written), log, timedOut }
// #39: timedOut, when the time limit or a guard ended the run (treeTimedOut): its answer with min: the limit, run: the
// command | null
// Round 3 of #38: with `full`, every test.full entry by its own full command (TURBO_FULL=1 turbo-run test-changed, as
// the tests and close steps run it), to tests-full-<ms>.log; stopped: the words of pytest's stop line when the run
// ended its session early (pytestStop: an exit 0 too) | null
// timeoutMin: the limit of a run of chosen tests; fullMin (#63): the one of a run that turns out to be the whole suite, by its own
// words (RAN_FULL), whoever asked for it. timedOut: also full, and min, the limit that ended it; #67: longer, the limit a run of
// chosen tests could have had, while that is more than the one that ended it
// base: the commit the phase began at (lib/test-changed.mjs nothingToRun)
// #61: later: the phase's full run is sure to follow, so test-changed may leave out what test.merge_skip names
// (TURBO_FULL_LATER=1); left: the test files it left out
export async function runMergeTests(root, runDir, phase, { sha = null, only = null, full = false, later = false, timeoutMin = 30, fullMin = timeoutMin, base = null } = {}) {
  const dir = path.join(runDir, `build-p${phase}`);
  ensureDir(dir);
  const log = path.join(dir, only ? `tests-rerun-${Date.now()}.log` : full ? `tests-full-${Date.now()}.log` : sha ? `tests-${String(sha).slice(0, 7)}.log` : `tests-retest-${Date.now()}.log`);
  const args = only ? only.flatMap((f) => ['--only', f]) : sha && !full ? ['--merge', sha] : [];
  const code = await testChanged(root, { args, env: { ...(only ? {} : full ? { TURBO_FULL: '1' } : later ? { TURBO_FULL_LATER: '1' } : {}), ...(base ? { TURBO_PHASE_BASE: base } : {}) }, log, timeoutMin, fullMin });
  const text = readText(log);
  const tests = failingTests(text, { roots: [root] });
  const late = code === 0 ? null : treeTimedOut(text, code);
  const left = leftOutOf(text);
  const run = [...(full && !only ? ['TURBO_FULL=1'] : left.length ? ['TURBO_FULL_LATER=1'] : []), 'turbo-run test-changed', ...(sha && !only && !full ? ['--merge', String(sha).slice(0, 7)] : args)].join(' ');
  // v0.11.10: how each failing test fails (failureSigns), so a test red at the phase base is told by how it fails
  // plans: the lines that say which tests ran, for the build's log (lib/test-changed.mjs planNotes)
  const plans = text.split(/\r?\n/).filter((l) => /^\[turbo-test\] .*\b(?:(?:full|skip): |nearly every test: |warn: .*test\.merge_always )/.test(l)).slice(0, 40).join('\n');
  return { green: code === 0, code, plans, left, line: redLine(text), log, tests, whole: wholeRed(text, code, tests), signs: code === 0 ? {} : failureSigns(text, { roots: [root] }), timedOut: late ? { ...late, ...(RAN_FULL.test(text) ? { min: fullMin, full: true } : { min: timeoutMin, ...(fullMin > timeoutMin ? { longer: fullMin } : {}) }), run } : null, stopped: pytestStop(text) };
}

// The test files a run says it left out (lib/test-changed.mjs LEFT): its first such line, printed before any test runs
function leftOutOf(text) {
  try {
    return JSON.parse(/^\[turbo-test\] (?:merge [0-9a-f]+: )?left to the full run \(test\.merge_skip\): (\[.*\])\r?$/m.exec(text)?.[1] ?? '[]');
  } catch {
    return [];
  }
}

// v0.13.1 (#39): the guards lib/tree-timeout.mjs gets for a test run in project whose output goes to log
// (build.test_silence_min, build.test_memory_pct), read from the config at each run, as test-changed reads it: a limit
// changed while the owner's card waits counts for the run after Try again; for a lane's slot the main checkout's (#57).
// -> [arguments]
export function testGuards(project, log) {
  let b;
  try {
    b = buildSettings(buildConfig(project).config);
  } catch {
    return []; // a config that cannot be read: test-changed says so
  }
  return [...(b.testSilenceMin && log ? [`--silence-ms=${b.testSilenceMin * 60000}`, `--log=${log}`] : []), ...(b.testMemoryPct ? [`--memory-pct=${b.testMemoryPct}`] : [])];
}

// turbo-run test-changed --project <project> [args] under a time limit that ends the whole process tree, its output to
// log. -> exit code (127: it could not start). onChild(child): told of the child process once it is spawned (#42: doctor
// --full-test ends its tree on Ctrl+C)
// guards: the checkout whose limits hold (a worktree of the phase base's has no main checkout to ask)
async function testChanged(project, { args = [], env = {}, log, timeoutMin = 30, fullMin = timeoutMin, onChild = null, guards = project }) {
  // a nested node --test that inherits NODE_TEST_CONTEXT skips every file and exits 0
  const childEnv = { ...process.env, ...env };
  delete childEnv.NODE_TEST_CONTEXT;
  const longer = [`--log=${log}`, ...(fullMin > timeoutMin ? [`--full-ms=${fullMin * 60000}`, `--full-line=${RAN_FULL.source}`] : [])];
  const argv = [TREE_TIMEOUT, String(timeoutMin * 60000), `--whole-tree=${NO_JOB}`, ...testGuards(guards, log), ...longer, process.execPath, TURBO_RUN, 'test-changed', '--project', project, ...args];
  const fd = fs.openSync(log, 'w');
  try {
    return await new Promise((resolve) => {
      const child = spawn(process.execPath, argv, { cwd: project, env: childEnv, stdio: ['ignore', fd, fd], windowsHide: true });
      onChild?.(child);
      child.on('error', () => resolve(127));
      child.on('close', (c) => resolve(c ?? 1));
    });
  } finally {
    fs.closeSync(fd);
  }
}

const readText = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return ''; // nothing written
  }
};

// v0.6.1 (a red base poisoned a foreign merge): the phase base's tests, every test.full entry run full (TURBO_FULL=1
// turbo-run test-changed) at sha in a detached worktree beside the slices' (<slots>/b/base-p<N>, node_modules as a real
// folder of hard links (mirrorTestDeps), lanes.copy files copied as for a slice, the lane's turbo config copied in so
// test.full is the phase's), removed after. packages: what mirrorTestDeps made.
// Output to <runDir>/build-p<N>/tests-base-<sha7>.log. -> { green, code, log, tests: failingTests, whole: wholeRed,
// leftover: the worktree's path when its removal failed (removed by the next run), alone }
// v0.11.7 (live run 2026-12-03: a base red that was green in every later run excused the phase's own guard): with
// `alone`, a red run's failing tests' files run once more, alone, in the same worktree (turbo-run test-changed --only,
// tests-base-<sha7>-alone.log): a test green there is not kept in tests. alone: { log, passed: [ids], why: why they
// could not run alone (all kept) | null }
// #42 (turbo-run doctor --full-test, lib/doctor-full-test.mjs): worktree and logDir name the worktree under <slots>/b
// and the log's folder under runDir, base-p<N> and build-p<N> by default; the result also carries line (redLine) and
// timedOut (treeTimedOut's answer with min: the limit, when lib/tree-timeout.mjs ended the run | null), as runMergeTests'
// does.
// onChild(child): told of each test run's child process (the run, and the run alone), so a caller can end its tree.
// v0.13.13 (GitHub #74): only: these test files (project-relative) in place of every test, as runMergeTests runs them; whole then says
// so when they cannot run alone. entries: the directories of the test.full entries to run ('' the root's), by default all of them.
// Either has a log of its own (tests-base-<sha7>-<ms>.log). keep: the worktree stays for the next call, which takes it with reuse; one
// that is there without it is a run's that was cut off, and goes first.
// deps: { git, sleep, env, link (one hard link) }
export async function runBaseTests(root, runDir, phase, { sha, only = null, entries = null, keep = false, reuse = false, timeoutMin = 30, alone = false, worktree = `base-p${phase}`, logDir = `build-p${phase}`, onChild = null } = {}, deps = {}) {
  const git = gitOf(deps);
  const config = loadConfig(root);
  const wt = sliceWorktreePath(root, worktree);
  const remove = () => removeSliceWorktree(root, { path: wt, branch: null, deleteBranch: false }, deps);
  const stands = Boolean(reuse && lstatOrNull(wt));
  if (!stands && lstatOrNull(wt)) {
    const r = remove();
    if (r.leftover) throw new Error(`the base worktree ${wt} is left from before and cannot be removed: ${r.why}`);
  }
  if (!stands) {
    ensureDir(path.dirname(wt));
    lockRetry(() => git(root, ['worktree', 'add', '-q', '--detach', toPosix(wt), sha]), { sleep: deps.sleep });
  }
  let result = null;
  try {
    const packages = stands ? [] : await mirrorTestDeps(git, root, wt, config, deps);
    if (!stands) copyFiles(root, wt, copyPlan(root, config, { git }).files);
    const own = path.join(root, '.planning', 'turbo', 'config.json');
    if (lstatOrNull(own)?.isFile()) {
      const there = path.join(wt, '.planning', 'turbo', 'config.json');
      ensureDir(path.dirname(there));
      const as = entries && readConfigFile(root);
      if (as) writeJsonAtomic(there, { ...as, test: { ...as.test, full: fullEntries(config.test?.full, root).filter((e) => entries.includes(e.dir)) } });
      else fs.copyFileSync(own, there);
    }
    const dir = path.join(runDir, logDir);
    ensureDir(dir);
    const log = path.join(dir, `tests-base-${String(sha).slice(0, 7)}${only || entries ? `-${Date.now()}` : ''}.log`);
    const code = await testChanged(wt, { ...(only ? { args: only.flatMap((f) => ['--only', f]) } : { env: { TURBO_FULL: '1' } }), log, timeoutMin, onChild, guards: root });
    const text = readText(log);
    const tests = failingTests(text, { roots: [wt] });
    const late = code === 0 ? null : treeTimedOut(text, code);
    // v0.11.10: how each red test fails at the base (failureSigns)
    result = { green: code === 0, code, log, tests, whole: wholeRed(text, code, tests), leftover: null, signs: code === 0 ? {} : failureSigns(text, { roots: [wt] }), line: redLine(text), timedOut: late ? { ...late, min: timeoutMin } : null, packages };
    if (alone && !result.green && !result.whole) {
      result.alone = await baseAlone(wt, log, text, tests, timeoutMin, onChild, root);
      if (result.alone.passed.length) result.tests = tests.filter((x) => !result.alone.passed.includes(x));
    }
  } finally {
    const r = keep && result ? {} : remove();
    if (result && r.leftover) result.leftover = r.leftover;
  }
  return result;
}
// (runBaseTests alone) the red base's failing tests' files run alone in the base's worktree wt; first: the red run's log.
// -> { log, passed, why }
async function baseAlone(wt, first, text, tests, timeoutMin, onChild = null, guards = wt) {
  const files = failingFiles(text, tests, { root: wt });
  if (!files) return { log: null, passed: [], why: 'the output names no test file' };
  const log = first.replace(/\.log$/, '-alone.log');
  const code = await testChanged(wt, { args: files.flatMap((f) => ['--only', f]), log, timeoutMin, onChild, guards });
  const out = readText(log);
  const red = failingTests(out, { roots: [wt] });
  const why = code === 0 ? null : wholeRed(out, code, red);
  if (why) return { log, passed: [], why };
  const still = new Set(red);
  return { log, passed: tests.filter((x) => !still.has(x)), why: null };
}

// #38: a pytest node id, <file>::<name>[::<name>…], a parametrized case's ids in brackets, which may hold spaces
// (`test_named[two words]`): two such cases are two tests, never one id cut at the space. The ids may hold brackets
// too (`test_parse[List[int]]`, `[[1]]`, `[a]b]`): the case's brackets end where its line goes on with « - » (the
// summary's error) or ends; elsewhere at its first «]»
const PY_NODE = String.raw`\S+?::[^\s[]+(?:\[.*?\](?= - |$)|\[[^\]\r\n]*\])?`;

// #39 (pytest -q on 0.11.10: «tests red after <slice>: ............................turbo: timed out, process tree ended»):
// the line lib/tree-timeout.mjs writes last when it ends a run's process tree at its time limit (exit 124). It lands on
// the line the run was writing when that one was not finished (pytest -q's progress dots, the node id pytest -v prints
// before a result): the readers of a run's output take it to a line of its own, so it is never part of a test id. Only
// where it ends the run's output, as lib/tree-timeout.mjs writes it after the run's last byte: anywhere else (a test's
// own name, or its message, which may end a line: «AssertionError [ERR_ASSERTION]: turbo: timed out, process tree
// ended», review of this fix) it is no time limit's.
// v0.13.1: a guard of the run ends it the same way with words of its own (no output for a while, the machine's memory).
export const TREE_TIMEOUT_MARK = 'turbo: timed out, process tree ended';
export const TREE_TIMEOUT_EXIT = 124;
const TREE_ENDED = String.raw`turbo: (?:timed out(?: \(no output in its last ([\d.]+) min\))?|(${JOB_GONE})|no output for ([\d.]+) min|out of memory \(the run asked for ([\d.]+) GB, this machine has ([\d.]+) GB, ([\d.]+) GB of it free\)), process tree (?:ended(?: as far as Windows links it)?|not ended, still there: ([^\r\n]+))`;
const MARK_LAST = new RegExp(`${TREE_ENDED}$`);
const MARK_GLUED = new RegExp(`([^\\r\\n])(${TREE_ENDED})(?=\\s*$)`);
// v0.13.2 (H1-8 of the hunt of 2026-12-24): a run's output without its colours. vitest colours into a file too on Windows, unless
// it sees one of Claude Code's variables: under a supervisor the logon or the user started no red test had a name, so every red
// counted as a whole (nothing excused, nothing run again alone, a fixer with no test names). NO_COLOR in the run's environment
// could change what the project's own tests see, so the readers take the colours off. vitest prints a project's name as a badge,
// black on a colour, and as |name| without colours: the badge reads as that (GitHub #60).
const BADGE = /\x1b\[30m\x1b\[(?:4|10)[0-7]m ([^\x1b\r\n]+?) \x1b\[49m\x1b\[39m/g;
const ESCAPES = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]/g;
export const plain = (text) => {
  const s = String(text ?? '');
  return s.includes('\x1b') ? s.replace(BADGE, '|$1|').replace(ESCAPES, '') : s;
};
const linesOf = (text) => plain(text).replace(MARK_GLUED, '$1\n$2').split(/\r?\n/);

// The line that names a red run: its first failing test (node --test ✖, TAP not ok, vitest FAIL, pytest FAILED), else
// its last line (B5 demo: node's last line is an error object's closing brace), never a line of pytest's progress (#39)
const FAIL_LINE = /^(?:✖ (?!failing tests:?$)|not ok\b|FAIL(?:ED)?\b|×)/;
const PROGRESS = /^[.FEsxX]+(?:\s+\[\s*\d+%\])?$/;
export function redLine(text) {
  const lines = linesOf(text).map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => FAIL_LINE.test(l)) ?? lines.findLast((l) => !PROGRESS.test(l) && !BAIL_LINE.test(l)) ?? '';
}

// #39: whether a run's output is one lib/tree-timeout.mjs ended at its time limit: its exit code (undefined: a red an
// older turbo kept, read by its line alone) and its line as the last one the run wrote (a project's own output may
// quote that line; turbo's own tests do). -> { started: the test the run had started and not finished, when its output
// names it (the node id pytest -v prints before a result that never came) | null } | null
// v0.13.3 (#64): left: the processes of the run that could not be ended, as the line names them («<pid> <name>, …»).
// v0.13.1: a run one of its guards ended goes the same way everywhere (it names no red test either): the answer then says
// which one, by: 'silence' with quiet (the minutes without output), or 'memory' with asked, total and free (GB), and mark,
// its line. v0.13.4: or 'lost': Windows ended the run with what held it together (lib/win-job.mjs), a fault of this machine.
// #67: idle, with mark: the time limit ended it, and it had written nothing for that many minutes.
// pytest -q prints a dot for a test that is done and nothing for the one it runs, so started stays null there, on purpose:
// nothing outside pytest knows the name. The place of the last dot in --collect-only's order is a guess (xdist, random
// order and reruns change it, a broken teardown prints a second letter), and what would make pytest tell it
// (PYTEST_ADDOPTS, a plugin of turbo's) changes the project's own run. The -v of the project's command does.
const PY_STARTED = new RegExp(`^${PY_NODE}$`);
export function treeTimedOut(text, code) {
  if (code !== undefined && code !== TREE_TIMEOUT_EXIT) return null;
  const s = plain(text).trimEnd();
  const m = MARK_LAST.exec(s);
  if (!m) return null;
  const head = s.slice(0, m.index);
  const last = head.slice(head.lastIndexOf('\n') + 1).trim();
  const [mark, idle, lost, quiet, asked, total, free, left] = m;
  const guard = idle ? { idle, mark } : lost ? { by: 'lost', mark } : quiet ? { by: 'silence', quiet, mark } : asked ? { by: 'memory', asked, total, free, mark } : {};
  return { started: PY_STARTED.test(last) ? last : null, ...guard, ...(left ? { left } : {}) };
}
// #67: whether a run its time limit ended was still at work then (late: treeTimedOut's answer): one that had printed nothing for
// ten minutes hangs, or cannot be told from one that does. An older turbo's line says nothing of it: counted at work
const HUNG_MIN = 10;
export const atWork = (late) => Boolean(late) && !late.by && !(Number(late.idle) >= HUNG_MIN);
// (#39) how the run ended, for a line of the log after «the tests …»: late is treeTimedOut's answer with run (its command)
// and min (its time limit)
export function lateWords({ by, run = 'the test run', min, quiet, asked, total, free, idle }) {
  if (by === 'silence') return `went silent: ${run} was ended after ${quiet} min without output (build.test_silence_min)`;
  if (by === 'memory') return `ran out of memory: ${run} was ended, it had asked for ${asked} GB on a machine of ${total} GB with ${free} GB free (build.test_memory_pct)`;
  if (by === 'lost') return `lost its processes: Windows ended ${run} with what held it together`;
  return `ran out of time: ${run} was ended at its limit${min ? ` of ${min} min` : ''}${atWork({ idle }) ? '' : `, silent for its last ${idle} min`}`;
}

// v0.6.1: the failing tests a run names, each as an id that reads the same in another run of the same test (durations,
// TAP counters and line numbers left out): node --test's ✖ lines, TAP's not ok (a TODO or SKIP directive is no failure),
// vitest's FAIL and × lines, jest's ●, pytest's FAILED and ERROR lines of a test node. A test whose file the output names
// (node's "test at <file>:<line>:<col>" before its ✖ in the summary, TAP's location: <file>:<line>:<col>) gets a second
// id <file> > <name>, so two tests of one name in two files never read as one. roots: the checkouts the run ran in (a
// path under one is taken relative to it). Sorted, unique; [] when the output names none (a crash, a missing command).
// py (#38): a Set that receives the ids pytest's own lines named (FAILED / ERROR <node id>): only those are pytest node
// ids, whose file failingFiles reads; an id alone does not tell its runner (a node test may be named utils.py::parse)
// v0.13.2 (H1-10): node's spec reporter writes a test marked todo that fails as «✖ name (3.6ms) # TODO» (or its reason) and exits 0:
// it was a new red in every run, under a name with its duration in it that no list of the base ever held. And TAP escapes a # of
// the test's own name (\#): «keeps the \# TODO marker» read as a directive, and that red test was not seen at all.
// The time stands last in the line of every other red test, so a reason may hold brackets («# waits for the fix (#12)»)
const NODE_TODO = /^✖ .*\(\d+(?:\.\d+)?ms\) # (?!.*\(\d+(?:\.\d+)?ms\)$)/;
const NODE_FAIL = /^✖ (?!failing tests:?$)(.+)$/;
const TAP_FAIL = /^not ok \d+(?: -)? (?!.*(?<!\\)#\s*(?:TODO|SKIP)\b)(.+)$/i;
const FAIL_HEAD = /^FAIL\s+(.+)$/;
// v0.13.2 (GitHub #60, J4-15: in a vitest config with projects no red test ever ran again alone; three flakes of one day cost a
// fixer, a card and one more run of 4800 tests each): what a FAIL line names. «|web| src/a.test.ts > opens»: the project's label
// goes behind the name, so the file reads as one, and two projects' tests of one name stay two. «src/b.test.ts [ src/b.test.ts ]»:
// a file that did not load, named by itself; a project with a folder of its own has its path from the root in the brackets.
const FAIL_LABEL = /^\|([^|]+)\|\s+(.+)$/;
const FAIL_FILE = /^(.+?) \[ (.+) \]$/;
// the line (and column) of the test behind its file, where the config sets includeTaskLocation
const FAIL_AT = /^((?:(?! > ).)+\.[A-Za-z]{1,5}):\d+(?::\d+)?(?= > )/;
const failHead = (head) => {
  const [, label = '', named = head] = FAIL_LABEL.exec(head) ?? [];
  const rest = named.replace(FAIL_AT, '$1');
  const [, name, file] = FAIL_FILE.exec(rest) ?? [];
  return `${file && `/${file}`.endsWith(`/${name}`) ? `${file} > (the file did not load)` : rest}${label ? ` |${label}|` : ''}`;
};
const unlabelled = (name) => name.replace(/ \|[^|]+\|$/, '');
// (failingTests, failureSigns) the id a failing line's match names, without the duration
const idOf = (re, m) => {
  const id = untimed(m[0], m[1]).replace(/\s+/g, ' ').trim();
  return re === FAIL_HEAD || (re === TREE_FAIL && TREE_FILE.test(id)) ? failHead(id) : id;
};
const TREE_FAIL = /^[×✗] (.+)$/;
// vitest's verbose reporter writes the project and the file into the tree line, as its FAIL line has them: one test, not two. A
// script's extension makes the file: a suite may be called «a.b:3»
const TREE_FILE = /^(?:\|[^|]+\|\s+)?(?:(?! > ).)+\.[cm]?[jt]sx?(?::\d+){0,2} > /;
const PY_FAIL = new RegExp(`^(?:FAILED|ERROR) (${PY_NODE}|\\S+\\.py)(?:\\s|$)`);
const FAILED_TEST = [NODE_FAIL, TAP_FAIL, FAIL_HEAD, TREE_FAIL, /^● (.+)$/, PY_FAIL];

// Round 3 of #38 (the read of round 2, F2 and F3) and round 4 (the read of round 3, findings 1, 2, 3 and 8: a pytest 9
// subtest, and a test's own line between rows of «!», made a healthy run red as a whole). What pytest's own lines say of
// a run (recorded on pytest 9.2.0, test/fixtures/red-runs.mjs). Round 5 (the read of round 4, findings 2 and 3): its
// short summary is read from its header to the end of that pytest run's output (the end of the text, or turbo's
// «<entry>: failed (…)» line, ENTRY_FAILED below), never only to its first line that starts no entry: with CI or
// BUILD_NUMBER set (pytest takes itself to run on CI), or -vv, pytest writes each entry's whole message on lines of
// their own (an `assert 0, "msg"` entry goes on with «assert 0»), and a section may follow the entries (the «warnings
// summary» of a warning raised while pytest writes its summary). Its stop line and its count line come after them:
// - its stop line, a line between rows of «!» (one each side for a long reason), only where pytest writes it when it
//   ended the session early: right before its count line (-x, --exitfirst and --maxfail print «stopping after N
//   failures», from the command, the configuration's addopts or PYTEST_ADDOPTS alike; an interrupted run «Interrupted:
//   …»), right after it (pytest.exit(), after an exit 0 too), or after its short summary's header (where -qq prints no
//   count it is pytest's last line). A test's own line between rows of «!» (its captured output, or inline with -s)
//   comes before that header and is never read so. Read so, on the safe side: such a line inside a message pytest writes
//   whole, and a line of another runner whose output follows a green pytest run that wrote a short summary (nothing
//   ends that run's output);
// - its count of failed tests and errors (its count line: «3 failed, 1 passed, 1 error in 0.08s», «1 failed in 0.07s»
//   between rows of «=»; -qq prints none) against its red lines the readers take: FAILED and ERROR (pytest 9 counts each
//   red subtest as failed too);
// - the FAILED and ERROR lines from its short summary's header to the end of its output that no reader takes (a path
//   with a space), count or no count. Only there: a test's captured log line «ERROR    app:…» before that header is
//   none of them;
// - round 6 (the read of round 5, findings 1 and 2; turbo's developer's ruling for 0.11.12): every SUBFAILED line,
//   wherever it stands, count or no count. A red subtest (pytest 9's subtests fixture, a unittest self.subTest) names a
//   subtest, no test turbo can run alone or compare with the phase base. Read beside a FAILED line (rounds 4 and 5), a
//   new red subtest of a test red at the phase base was excused with that test (its FAILED line reads the same with one
//   red subtest or two, and beside the test's own red), and an orphan one was tied to another test's FAILED line whose
//   id its description, its message or another entry held. A run with a red subtest is red as a whole;
// - round 7 (the read of round 6, findings 1 and 2; turbo's developer's ruling): in the short summary, a line with the
//   word SUBFAIL standing alone, as the pytest-subtests plugin writes a red subtest after its description, «(i=1)
//   SUBFAIL <node id> - …» (recorded on pytest 8.4.2 with pytest-subtests 0.15.0: no SUBFAILED line, and -qq prints no
//   count). Only there and only standing alone: a test whose own name holds the word (test_status[SUBFAIL]) is read
//   as before in its -v progress lines, its failure and its own FAILED line;
// - round 7: a FAILED or ERROR line of a node id that an earlier red line of the same short summary, in the same entry's
//   part of the output (turbo's «<entry>: failed» line ends it), already named. pytest 9 with -p no:subtests writes one
//   FAILED line of the test per red unittest subtest, and a test red in its call whose fixture's teardown breaks gets an
//   ERROR line after its FAILED line: its failure sign is its first line's, so a new red after a red of the phase base
//   was excused with it. On purpose: a test red twice in one run is red as a whole, at the phase base too.
// -> { stop: the stop line's words | null, counted, read, unread: [lines] }
const PY_STOP = /^!+ (.+?) !+$/;
const PY_COUNT = /^=*\s*(\d+ [a-z]+(?: [a-z]+)?(?:, \d+ [a-z]+(?: [a-z]+)?)*) in \d+(?:\.\d+)?s(?: \([^)]*\))?\s*=*$/;
const PY_SUBFAIL = /^SUBFAILED\b/;
const PY_SUBFAIL_WORD = /(?:^|\s)SUBFAIL(?=\s|$)/;
const PY_SUMMARY = /^=+ short test summary info =+$/;
function pytestTally(text) {
  const lines = linesOf(text).map((l) => l.trim());
  const listed = lines.map(() => false); // a line after pytest's short summary header, to the end of its output
  let counted = 0;
  let read = 0;
  const unread = [];
  let summary = false;
  const named = new Set(); // the node ids a red line of this entry's short summary named
  lines.forEach((line, i) => {
    if (ENTRY_FAILED.test(line)) {
      summary = false;
      named.clear();
    }
    const red = PY_FAIL.test(line);
    if (red) read++;
    let cannot = PY_SUBFAIL.test(line);
    if (summary) {
      listed[i] = true;
      if (!red && /^(?:FAILED|ERROR) /.test(line)) cannot = true;
      if (PY_SUBFAIL_WORD.test(line)) cannot = true;
      if (red) {
        const id = PY_FAIL.exec(line)[1];
        if (named.has(id)) cannot = true;
        named.add(id);
      }
    }
    if (cannot) unread.push(line);
    if (PY_SUMMARY.test(line)) summary = true;
    // its count line, wherever it stands (it ends pytest's output; -qq prints none)
    const c = PY_COUNT.exec(line);
    if (c) {
      for (const part of c[1].split(', ')) {
        const m = /^(\d+) (failed|errors?)$/.exec(part);
        if (m) counted += Number(m[1]);
      }
    }
  });
  let stop = null;
  for (let i = 0; i < lines.length && !stop; i++) {
    if (!PY_STOP.test(lines[i])) continue;
    let j = i;
    while (j + 1 < lines.length && PY_STOP.test(lines[j + 1])) j++;
    if (PY_COUNT.test(lines[j + 1] ?? '')) stop = PY_STOP.exec(lines[j])[1];
    else if (i > 0 && (PY_COUNT.test(lines[i - 1]) || listed[i - 1])) stop = PY_STOP.exec(lines[i])[1];
    i = j;
  }
  return { stop, counted, read, unread };
}
// The words of pytest's stop line in a run's output (it ended the session early: the tests after it never ran), or null
export const pytestStop = (text) => pytestTally(text).stop;
// (v0.13.2: ERROR too. A test red at the phase base that now breaks in its setup is another failure; without its line it was
// excused by its name)
const PY_DASH = new RegExp(`^(?:FAILED|ERROR) (?:${PY_NODE}|\\S+) - (.+)$`);
const NODE_AT = /^test at (.+?):\d+:\d+$/;
const NODE_SUITE = /^▶ (.+)$/;
const TAP_LOCATION = /^location:\s*['"]?(.+?):\d+:\d+['"]?$/;
// v0.13.2 (a time was cut off the end of every kind of line, also of those that carry none: «waits 5s» and «waits 30s» of
// one file became one test, so a new red was excused as the old one's; and vitest's summary, which names no time, no longer
// matched its tree, which does, so its red tests ran alone in no phase): only where the runner prints one after the name.
// node's spec output and jest: in brackets; vitest's tree: bare, in whole milliseconds, and behind it how often it was tried
// again and its memory; tap (node-tap): as «# time=5.1ms». Node's TAP, pytest, vitest's FAIL lines and jest's ● print none.
const TIME_IN_BRACKETS = /\s*\(\d+(?:\.\d+)?\s?m?s\)$/;
const TIME_IN_TREE = /\s+\d+ms(?:\s+\((?:retry|repeat) x\d+\))*(?:\s+\d+ MB heap used)?$/;
const TIME_IN_TAP = /\s+# time=[\d.]+m?s(?:\s*\{)?$/;
const untimed = (line, name) => {
  if (/^[×✗✓√]/u.test(line)) return TIME_IN_TREE.test(name) ? name.replace(TIME_IN_TREE, '') : name.replace(TIME_IN_BRACKETS, '');
  if (/^(?:not )?ok\s/.test(line)) return name.replace(TIME_IN_TAP, '');
  if (/^[✖✔▶]/u.test(line) || (/^FAIL\s/.test(line) && !name.includes(' > '))) return name.replace(TIME_IN_BRACKETS, '');
  return name;
};
const winCase = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);
// The parts of a run of several test.full entries: test-changed ends each red one with its own line (ENTRY_FAILED), and what
// stands above it is its output (with that of the green ones before it). rest: what follows the last red one.
// -> { parts: [{ dir ('' for the root's), text }], rest }
function entryParts(text) {
  const lines = plain(text).split(/\r?\n/);
  const parts = [];
  let from = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = ENTRY_FAILED.exec(lines[i].trim());
    if (!m) continue;
    parts.push({ dir: m[1] === '(root)' ? '' : m[1], text: lines.slice(from, i).join('\n') });
    from = i + 1;
  }
  return { parts, rest: lines.slice(from).join('\n') };
}
// v0.13.2 (two packages of one layout, both with a test/config.test.js > reads the settings: the first was red before the
// phase, the phase broke the second, and that red read as the old one: «the merge counts green», and at the end a card
// that nothing of the phase is red): with several entries each one's part is read by itself, and the file an id names is
// the project's, never its own directory's. A bare name stays bare (jest names its tests with no file: two packages'
// tests of one name are one there still). own: pytest's own line named it.
function entryId(dir, id, own, roots) {
  if (!dir) return id;
  const file = own ? id.slice(0, id.indexOf('::')) : testIdFile(id)?.file;
  if (!file) return id;
  const f = file.replace(/\\/g, '/');
  let at = /^(?:[A-Za-z]:)?\//.test(f) ? f : path.posix.normalize(path.posix.join(dir, f));
  for (const r of roots.map((x) => `${path.resolve(x).replace(/\\/g, '/').replace(/\/+$/, '')}/`)) if (winCase(at).startsWith(winCase(r))) at = at.slice(r.length);
  return `${at}${id.slice(file.length)}`;
}
const inEntry = (roots, dir) => (dir ? roots.map((r) => path.join(r, ...dir.split('/'))) : roots);
// (failingTests) dirs (v0.13.13): a Map that receives, for each id of an entry with a directory, that directory
export function failingTests(text, { roots = [], py = null, dirs = null } = {}) {
  const { parts, rest } = entryParts(text);
  if (!parts.some((p) => p.dir)) return testsOf(text, { roots, py });
  const out = new Set();
  for (const p of [...parts, { dir: '', text: rest }]) {
    const own = new Set();
    for (const id of testsOf(p.text, { roots: inEntry(roots, p.dir), py: own })) {
      const x = entryId(p.dir, id, own.has(id), roots);
      out.add(x);
      if (p.dir) dirs?.set(x, p.dir);
      if (own.has(id)) py?.add(x);
    }
  }
  return [...out].sort();
}
// (failingTests of one entry's output)
function testsOf(text, { roots = [], py = null } = {}) {
  const prefixes = roots.map((r) => `${path.resolve(r).replace(/\\/g, '/').replace(/\/+$/, '')}/`);
  const rel = (f) => {
    let s = f.replace(/^file:\/\/\/?/, '').replace(/\\+/g, '/').replace(/\/{2,}/g, '/');
    for (const p of prefixes) if (winCase(s).startsWith(winCase(p))) s = s.slice(p.length);
    return s.replace(/^\.\//, '');
  };
  const ids = new Set();
  const suites = new Set(); // node's spec output: the headers of its suites (▶ <name>)
  const tree = new Set(); // vitest's tree lines (× <name> <ms>)
  const named = new Set(); // the ids any other line gave
  let at = null; // node: the file of the next ✖ of the summary
  let tap = null; // TAP: the last not ok, whose YAML block may name its location
  const taps = []; // TAP: each not ok, whether it is a suite closed by the failure of a test in it
  let block = null; // TAP: the one of them whose YAML block may stand here
  for (const raw of linesOf(text)) {
    const line = raw.trim();
    // (a result that is no red test, a red todo among them, has a block of its own: never the block of the one before)
    if (/^(?:not )?ok \d/.test(line)) tap = block = null;
    const suite = NODE_SUITE.exec(line);
    if (suite) {
      suites.add(untimed(line, suite[1]).replace(/\s+/g, ' ').trim());
      continue;
    }
    const where = NODE_AT.exec(line);
    if (where) {
      at = rel(where[1]);
      continue;
    }
    const loc = tap && TAP_LOCATION.exec(line);
    if (loc) {
      ids.add(`${rel(loc[1])} > ${tap}`);
      block.filed = `${rel(loc[1])} > ${tap}`;
      tap = null;
      continue;
    }
    if (block && /^failureType:\s*'?subtestsFailed'?$/.test(line)) block.suite = true;
    if (NODE_TODO.test(line)) {
      at = null;
      continue;
    }
    for (const re of FAILED_TEST) {
      const m = re.exec(line);
      if (!m) continue;
      const id = idOf(re, m);
      if (id) {
        ids.add(id);
        if (re === TAP_FAIL) taps.push(block = { id, filed: null, suite: false });
        (re === TREE_FAIL ? tree : named).add(id);
        if (re === PY_FAIL) py?.add(id);
        if (re === NODE_FAIL && at) ids.add(`${at} > ${id}`);
      }
      at = null;
      tap = re === TAP_FAIL && id ? id : null;
      break;
    }
  }
  // v0.11.7 (review: a test that failed inside a describe made the rerun alone find no file, and counted one test
  // more): node's spec output closes a suite whose tests failed with ✖ <suite> as well. Such a suite is no failing test
  // of its own unless the summary names its file (it failed itself: a hook, its body); its failing tests are named.
  // v0.13.2: and so does TAP, which says why («failureType: 'subtestsFailed'») and names the suite's place as well: the card
  // counted two red tests for one
  const tests = new Set(taps.filter((t) => !t.suite).flatMap((t) => [t.id, t.filed]));
  for (const t of taps) if (t.suite) for (const x of [t.id, t.filed]) if (!tests.has(x)) ids.delete(x);
  const filed = new Set([...ids].map(testIdFile).filter(Boolean).map((t) => t.name));
  for (const s of suites) if (!filed.has(s)) ids.delete(s);
  // a report on vitest 4.1.10 (0.11.10: «the 14 red tests … name no test file: not run again alone», and the count of red
  // tests doubled): its tree line (× <name> <ms>) and its summary line (FAIL <file> > <suite> > <name>) name one test.
  // The tree's bare name goes where a summary id with its file ends with it: each test is one id, with its file.
  const tails = [...filed].map(unlabelled);
  for (const b of tree) if (!named.has(b) && tails.some((n) => n === b || n.endsWith(` > ${b}`))) ids.delete(b);
  return [...ids].sort();
}

// A failingTests id split into its file and its test name: { file, name } for the form <file> > <name>, null for a bare
// name. The part before the first ' > ' is a file only when it reads as one (a path, or a name with an extension and no
// space): a test whose own name holds ' > ' (a suite > a case) is a bare name, never a file.
// #38: an id shaped like a pytest node id (<file>.py::<name>) is a name of its own, as pytest names a test in every
// output (its summary, -v's result lines, passingTests): never split at a ' > ' inside its brackets. Its file is read
// only where pytest's own line named it (failingFiles, pyIdFile): an id alone does not tell its runner, and a node
// test may be named utils.py::parse (review of this fix: such a test was counted twice and run alone as utils.py).
const FILE_LIKE = /[\\/]|^[^\s]+\.[A-Za-z]{1,5}$/;
const PY_FILE = /^([^\s:]+\.py)::\S/;
export function testIdFile(id) {
  const s = String(id ?? '');
  if (PY_FILE.test(s)) return null;
  const k = s.indexOf(' > ');
  if (k <= 0) return null;
  const file = s.slice(0, k);
  return FILE_LIKE.test(file) ? { file, name: s.slice(k + 3) } : null;
}
// #38 (pytest on 0.11.10: «the 1 red test … name no test file: not run again alone»): the file of an id pytest's own line
// named (failingTests' py), before its first :: (a .py path with no space, its separators as /); its name is the whole id
const pyIdFile = (id) => {
  const m = PY_FILE.exec(id);
  return m ? { file: m[1].replace(/\\/g, '/'), name: id } : null;
};

// v0.11.10 (live runs 2026-12-03 and 2026-12-04: a test red at the phase base was excused by its name for the whole
// phase, while it later failed for another reason the phase itself brought in): how each failing test of a run fails.
// -> { [failingTests id]: { sig, line, pkgs? } }. line: the first line of its error (the error class and the message's
// first line), as the output has it, cut; sig: that line with paths, numbers and durations blanked, the same for the
// same failure in another run; pkgs: the bare packages its failure says cannot be found («Cannot find module 'x'» /
// «Cannot find package 'x'»), from all of its error text and from what the run printed just above its result (a file
// that fails to load reports only «test failed», with the loader's error above it). An id whose error the output does
// not show is left out. Read from node --test's spec output (its failing tests list, or the error under the ✖ line)
// and TAP (the error and name of the YAML block); for other reporters, the first line under the failing test.
const CANT_FIND = /\bCannot find (?:module|package) ['"]((?:@[^'"/\\\s:]+\/)?[^'"/\\\s.:][^'"/\\\s:]*)(?:\/[^'"]*)?['"]/g;
const RESULT_LINE = /^(?:[✔✖✓✕√×﹣▶]\s|(?:not )?ok \d+\b|test at |FAIL\s|PASS\s|●\s|FAILED\s|ERROR\s|PASSED\s)/u;
const GENERIC_FAIL = /^(?:Error: )?'?(?:test failed|\d+ subtests? failed|test did not finish before its parent and was cancelled)'?$/i;
const ERROR_SHAPED = /^(?:#\s*)?(?:Uncaught )?((?:[A-Z][\w$]*)?(?:Error|Exception)\b(?: \[[^\]\n]{1,40}\])?: .*)$/;
const LINE_MAX = 200;
// where a vitest error block under its FAIL line ends: the next FAIL line, its ⎯ separator, the run's summary or
// test-changed's own line
const VITEST_END = /^(?:FAIL\s|⎯|\[turbo-test\] |Test Files\s)/u;
const indentOf = (s) => /^\s*/.exec(s)[0].replace(/\t/g, '  ').length;
const unquote = (s) => {
  const v = s.trim();
  if (/^'.*'$/.test(v)) return v.slice(1, -1).replace(/''/g, "'").replace(/\\\\/g, '\\');
  if (/^".*"$/.test(v)) {
    try {
      return JSON.parse(v);
    } catch {
      return v.slice(1, -1);
    }
  }
  return v;
};
// The line of a failure as a signature: the error code in brackets out, then file URLs, absolute and relative paths,
// numbers (durations, line and column, ports, counts) blanked, spaces folded. Review of 0.11.10: cut to SIG_INPUT_MAX
// first (the path blanking is quadratic on one long token: 5 s on a line of 100 000 characters)
export const SIG_INPUT_MAX = 1000;
export function failureSig(line) {
  return String(line ?? '')
    .slice(0, SIG_INPUT_MAX)
    .replace(/^#\s*/, '')
    // its code or a tag in brackets ([ERR_ASSERTION], and «TypeError [Error]» as some node builds print it)
    .replace(/^((?:[A-Z][\w$]*)?(?:Error|Exception)) \[[^\]\n]{1,40}\]:/, '$1:')
    .replace(/\bfile:\/\/\/?[^\s'"`)]+/g, '<path>')
    .replace(/(?:\b[A-Za-z]:|\\\\)[\\/][^\s'"`)]*/g, '<path>')
    .replace(/(^|[\s'"`(=])\/[^\s'"`)]+/g, '$1<path>')
    .replace(/\.{1,2}[\\/][^\s'"`)]+/g, '<path>')
    .replace(/[^\s'"`(]*\\[^\s'"`)]*/g, '<path>')
    .replace(/\b0x[0-9a-f]+\b/gi, '#')
    // a hash, an id or a uuid a run makes anew
    .replace(/\b(?=[0-9a-f-]*\d)[0-9a-f]{6,}(?:-[0-9a-f]{4,})*\b/gi, '#')
    .replace(/\d+(?:[.,:]\d+)*/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, LINE_MAX);
}
// #42 (review): whether a failure signature says no more than a test's own name: its line is a line that names a
// failing test (jest's title «● <suite> › <name>», which failureSigns takes for a FAIL header's file when it stands first
// under it; a result line), or its signature is the test's name. Such a signature tells nothing of how the test fails.
// Third review: jest --verbose puts its tests' tree first under a FAIL line, so a file's signature may be a describe
// name (suites: the first parts of the run's jest ids, <describe> › <name>) or a «✕ <name> (N ms)» line.
// (fourth review) the first line of that tree may as well be a test that passed, was skipped or is a todo (✓ ○ ✎).
const JEST_VERBOSE_FAIL = /^[✕✓○✎] /;
export function nameOnlySign(sign, id, { suites = null } = {}) {
  const line = String(sign?.line ?? '').trim();
  return FAILED_TEST.some((re) => re.test(line)) || JEST_VERBOSE_FAIL.test(line) || Boolean(suites?.has(line)) || [id, testIdFile(id)?.name].filter(Boolean).some((n) => failureSig(n) === sign?.sig);
}
// #42 (third review): whether the phase's full run may compare a test's failure signature with the base's (lib/build.mjs
// excusable strict): there is one, it says more than the test's name (nameOnlySign), and it is neither pytest's summary
// line cut short nor node's bare 'test failed'. With its output going to a file pytest takes 80 columns and cuts the
// message of «FAILED <id> - <message>» to end in «...»: with an id of middling length only the exception's class is
// left («AssertionError...»), whatever the test's message. Node prints 'test failed' for a test it has no error for (a
// file that ended through process.exit or process.exitCode); its line for the tests of a suite whose before hook failed
// («test did not finish before its parent and was cancelled») stays comparable. The merge path's reader is unchanged.
const PY_CUT = /\.\.\.$/;
const BARE_FAILED = /^(?:Error: )?'?test failed'?$/i;
export function comparableSign(sign, id, { suites = null } = {}) {
  if (!sign || nameOnlySign(sign, id, { suites })) return false;
  if (String(id).includes('::') && PY_CUT.test(String(sign.line ?? '').trim())) return false;
  return !BARE_FAILED.test(String(sign.sig ?? '').trim());
}
// (each entry's part by itself, as failingTests; a bare name red in two of them has the first one's)
export function failureSigns(text, { roots = [] } = {}) {
  const { parts, rest } = entryParts(text);
  if (!parts.some((p) => p.dir)) return signsOf(text, { roots });
  const out = {};
  for (const p of [...parts, { dir: '', text: rest }]) {
    const at = inEntry(roots, p.dir);
    const own = new Set();
    testsOf(p.text, { roots: at, py: own });
    for (const [id, sign] of Object.entries(signsOf(p.text, { roots: at }))) {
      const x = entryId(p.dir, id, own.has(id), roots);
      if (!Object.hasOwn(out, x)) Object.defineProperty(out, x, { value: sign, enumerable: true, writable: true, configurable: true });
    }
  }
  return out;
}
function signsOf(text, { roots = [] } = {}) {
  const lines = linesOf(text);
  const ids = new Set(testsOf(text, { roots }));
  const prefixes = roots.map((r) => `${path.resolve(r).replace(/\\/g, '/').replace(/\/+$/, '')}/`);
  const rel = (f) => {
    let s = f.replace(/^file:\/\/\/?/, '').replace(/\\+/g, '/').replace(/\/{2,}/g, '/');
    for (const p of prefixes) if (winCase(s).startsWith(winCase(p))) s = s.slice(p.length);
    return s.replace(/^\.\//, '');
  };
  const seen = new Map(); // id -> { blocks: [[line]], pre: [line] }
  let pre = [];
  let at = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    const where = NODE_AT.exec(line);
    if (where) {
      at = rel(where[1]);
      pre = [];
      continue;
    }
    let id = null;
    for (const re of FAILED_TEST) {
      const m = re.exec(line);
      if (m) {
        id = NODE_TODO.test(line) ? null : idOf(re, m);
        break;
      }
    }
    if (!id || !ids.has(id)) {
      // a TAP YAML block ends with «...»; a result line of another test ends what was printed above the next
      if (RESULT_LINE.test(line) || line === '...') pre = [];
      else if (line && !/^# Subtest:/.test(line)) pre.push(line);
      if (!id) continue;
    }
    // the lines under it that are indented deeper: its error (spec), its YAML block (TAP)
    const block = [];
    const own = indentOf(raw);
    let j = i + 1;
    for (; j < lines.length; j++) {
      if (lines[j].trim() && indentOf(lines[j]) <= own) break;
      block.push(lines[j]);
    }
    // a report on vitest 4.1.10 (0.11.10: each red test's failure line was the error printed above it, another test's
    // or a failed suite's): vitest prints « FAIL  <file> > <suite> > <name>» with one space of indent and its error under
    // it with none, down to its ⎯ separator; the headers of tests with one error stand one under the other, the error
    // once below the last of them
    if (FAIL_HEAD.test(line) && !block.some((l) => l.trim())) {
      let k = i + 1;
      while (k < lines.length && (!lines[k].trim() || FAIL_HEAD.test(lines[k].trim()))) k++;
      const merged = lines.slice(i + 1, k).some((l) => l.trim());
      block.length = 0;
      for (; k < lines.length && !VITEST_END.test(lines[k].trim()); k++) block.push(lines[k]);
      if (!merged) j = k;
    }
    // pytest: FAILED <node id> - <the error> (#38: a case whose id holds a space too)
    const dash = PY_DASH.exec(line);
    if (dash) block.unshift(`  ${dash[1]}`);
    let file = null;
    if (at) file = `${at} > ${id}`;
    const loc = block.map((l) => TAP_LOCATION.exec(l.trim())).find(Boolean);
    if (loc) file = `${rel(loc[1])} > ${id}`;
    for (const key of [id, file].filter((k) => k && ids.has(k))) {
      const rec = seen.get(key) ?? { blocks: [], pre: [] };
      rec.blocks.push(block);
      if (!rec.pre.length) rec.pre = pre;
      seen.set(key, rec);
    }
    at = null;
    pre = [];
    i = j - 1;
  }
  const out = {};
  for (const [id, own] of seen) {
    // node's spec output names the file only in its failing tests list: what was printed above the test's result is
    // read where its bare name stands
    const bare = testIdFile(id) ? seen.get(testIdFile(id).name) : null;
    const rec = own.pre.length || !bare ? own : { ...own, pre: bare.pre };
    let line = null;
    for (const block of rec.blocks) {
      const first = errorLine(block);
      if (first && !GENERIC_FAIL.test(first)) {
        line = first;
        break;
      }
      line ??= first;
    }
    // a file that failed to load: the loader's error above its result (crashAbove: its own crash, never what the file
    // before it printed last)
    let above = null;
    if (!line || GENERIC_FAIL.test(line)) {
      const region = crashAbove(rec.pre);
      const found = region.error;
      if (found) {
        line = found;
        above = region.lines;
      }
    }
    if (!line) continue;
    // review of 0.11.10: the packages its own failure names; what was printed above its result only when its error line
    // came from there (a file that logged an optional package's absence and then failed an assertion is no load failure)
    const all = [...rec.blocks.flat(), ...(above ?? [])].join('\n');
    const pkgs = [...new Set([...all.matchAll(CANT_FIND)].map((m) => m[1]))];
    // own properties only: a test may be named like a key of Object.prototype (toString, constructor)
    Object.defineProperty(out, id, { value: { sig: failureSig(line), line: line.slice(0, LINE_MAX), ...(pkgs.length ? { pkgs } : {}) }, enumerable: true, writable: true, configurable: true });
  }
  return out;
}
// Review of 0.11.10: what a file that crashed printed above its result, read from its own crash. Node prints an uncaught
// error as its place (<file or node:internal module>:<line>), the source line, a caret line, then the error: the last
// such place in the lines above starts the crash, and its first error line is the crash's. Without one, the error line
// nearest to the result. -> { lines (the region read), error (its error line) | null }
const CRASH_AT = /^(?:node:[\w/.-]+|file:\/\/\S+|[A-Za-z]:[\\/]\S+|\/\S+):\d+$/;
const CARET = /^\^+$/;
function crashAbove(pre) {
  const bare = pre.map((l) => l.replace(/^#\s?/, '').trim());
  let start = -1;
  for (let k = 0; k < bare.length; k++) if (CRASH_AT.test(bare[k]) && bare.slice(k + 1, k + 4).some((l) => CARET.test(l))) start = k;
  if (start >= 0) {
    const lines = pre.slice(start);
    return { lines, error: lines.map((l) => ERROR_SHAPED.exec(l)?.[1]).find(Boolean) ?? null };
  }
  const k = pre.findLastIndex((l) => ERROR_SHAPED.test(l));
  return k < 0 ? { lines: [], error: null } : { lines: pre.slice(k), error: ERROR_SHAPED.exec(pre[k])[1] };
}
// The first line of a failure's error from the lines under its result: TAP's YAML (name: and the first line of error:),
// else the first line that is not empty.
function errorLine(block) {
  const yaml = block.map((l) => l.trim());
  const e = yaml.findIndex((l) => /^error:/.test(l));
  if (e >= 0) {
    let msg = yaml[e].slice('error:'.length).trim();
    if (/^[|>][-+]?$/.test(msg)) msg = yaml.slice(e + 1).find((l) => l) ?? '';
    else msg = unquote(msg);
    const name = yaml.map((l) => /^name:\s*(.+)$/.exec(l)?.[1]).find(Boolean);
    return `${name ? unquote(name) : 'Error'}: ${msg.split(/\r?\n/)[0]}`.trim();
  }
  const first = yaml.find((l) => l && l !== '---');
  return first ?? null;
}

// v0.11.10: the tests a run passed, by bare name (node --test's ✔ lines, TAP's ok lines but a SKIP or TODO, jest's and
// vitest's ✓ and √, pytest's PASSED), less the names the same run also names as failing (two tests of one name, one in
// each file: that name tells nothing).
const PASSED_TEST = [/^✔ (.+)$/, /^ok \d+(?: -)? (?!.*(?<!\\)#\s*(?:TODO|SKIP)\b)(.+)$/i, /^[✓√] (.+)$/, /^(\S+::\S+) PASSED\b/, /^PASSED (\S+::\S+)/];
// (v0.13.2: a pytest id is here as its own entry prints it, with no directory before it: a green entry ends with no line of
// its own; whoever compares takes the directory off: lib/build.mjs passedInRuns)
export function passingTests(text) {
  const failing = new Set(testsOf(text).flatMap((x) => [testIdFile(x)?.name ?? x, unlabelled(testIdFile(x)?.name ?? x)]));
  const out = new Set();
  for (const raw of linesOf(text)) {
    const line = raw.trim();
    for (const re of PASSED_TEST) {
      const m = re.exec(line);
      if (!m) continue;
      const id = untimed(line, m[1]).replace(/\s+/g, ' ').trim();
      if (id && !failing.has(id)) out.add(id);
      break;
    }
  }
  return out;
}
// v0.13.11 (a flaky suite under vitest's default reporter or pytest without -v still ended in cards after a fixer: neither names the
// tests that passed): each test file of a run by the line its runner prints for it, as recorded on vitest 1.6.1, 3.2.7 and 5.1.2 and on
// pytest 9.2.0: «✓ |project| <file> (3 tests | 1 skipped) 4ms», «<file> ..F.   [ 50%]» with the lines it goes on in. What stands right
// under a pytest line and is none of its own (a test's own words, a mark turbo does not know) leaves open how that file went.
// -> Map <file>[ |project|] -> [{ tests: how many, failed, passed: every one of them passed, none skipped }], one per line
const VITEST_FILE = /^(\S) (?:(\|[^|]+\|) {1,2})?(\S.*?) {1,2}\((\d+) tests?((?: \| \d+ [a-z ]+)*)\)(?: |$)/;
const PY_FILE_LINE = /^(\S+\.py) ([.FEsxX]+)(?:\s+\[\s*\d+%\])?$/;
export function testFiles(text) {
  const out = new Map();
  const add = (key, rec) => {
    out.set(key, [...(out.get(key) ?? []), rec]);
    return rec;
  };
  const marks = (rec, m) => Object.assign(rec, { tests: rec.tests + m.length, failed: rec.failed || /[FE]/.test(m), passed: rec.passed && !/[^.]/.test(m) });
  let py = null; // the file of the pytest line right above
  for (const raw of linesOf(text)) {
    const line = raw.trim();
    if (py && PROGRESS.test(line)) {
      marks(py, line.split(/\s/)[0]);
      continue;
    }
    const own = PY_FILE_LINE.exec(line);
    if (py && line && !own) py.passed = false;
    py = own ? marks(add(own[1].replace(/\\/g, '/'), { tests: 0, failed: false, passed: true }), own[2]) : null;
    const v = own ? null : VITEST_FILE.exec(line);
    if (v) add(`${v[3]}${v[2] ? ` ${v[2]}` : ''}`, { tests: Number(v[4]), failed: /[❯×]/.test(v[1]) || / failed/.test(v[5]), passed: /[✓√]/.test(v[1]) && !v[5] && v[4] !== '0' });
  }
  return out;
}
// Whether a test red in one full run (id: failingTests') was green in the other because its whole file was, without doubt: that file
// stands in both as often (two entries of test.full may have a file of one name) and with as many tests (one may be there under a
// condition only), red in the first, and in the other every test of it passed (one skipped may be the very one).
// was, now: testFiles of the two runs. labels: test-changed's names of the entries (planLabels); an entry's own output names a file
// without its directory.
export function filePassed(id, was, now, labels = []) {
  const t = PY_FILE.test(id) ? { file: PY_FILE.exec(id)[1], name: '' } : testIdFile(id);
  if (!t) return false;
  const project = / \|[^|]+\|$/.exec(t.name)?.[0] ?? '';
  const names = [t.file, ...labels.filter((l) => l && t.file.startsWith(`${l}/`)).map((l) => t.file.slice(l.length + 1))];
  const rows = names.map((f) => [was, now].map((m) => m.get(`${f}${project}`) ?? [])).filter(([w]) => w.length);
  const counts = (list) => list.map((x) => x.tests).sort((a, b) => a - b).join();
  return rows.some(([w]) => w.some((x) => x.failed)) && rows.every(([w, n]) => n.every((x) => x.passed) && counts(w) === counts(n));
}
// Review of 0.11.10: whether a test-changed log is a full run: every entry of test.full printed its plan line
// ([turbo-test] [merge <sha>: |only: ][<entry>: ]<mode>: <why>) and each says full. Only such a run certainly ran every
// test of the project; a targeted run, a run of some files alone (only:) or a skip did not. Review 2 of 0.11.10 (an
// entry whose directory holds a space, «my app: targeted: …», read as no entry's line, and the run was taken for full):
// the lines are read by the entries' own names, labels (lib/test-changed.mjs planLabels: '' for a single root entry),
// never by a guess of their shape; with no names nothing is known to be full.
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function fullRun(text, labels = []) {
  if (!Array.isArray(labels) || !labels.length) return false;
  const named = labels.filter(Boolean);
  const line = new RegExp(`^\\[turbo-test\\] (?:(?:merge [0-9a-f]+|only): )?${named.length ? `(${named.map(escapeRe).join('|')}): ` : '()'}(full|targeted|skip): `);
  const modes = new Map(labels.map((l) => [l, []]));
  for (const raw of plain(text).split(/\r?\n/)) {
    const m = line.exec(raw.trim());
    if (m) modes.get(m[1])?.push(m[2]);
  }
  return [...modes.values()].every((list) => list.length > 0 && list.every((m) => m === 'full'));
}

// v0.6.1: why a red run counts red as a whole, never by the tests it names (null: it may be judged by them): an exit code
// other than 1 (a time limit, a crash, a missing command), no failing test named, or, with several test.full entries,
// a red entry that ended otherwise or named none in its own part of the output (test-changed's "<dir>: failed" lines).
// Round 3 of #38 (pytestTally): also a pytest run that stopped early, whose tests after the stop never ran, and one whose
// own count of failed tests and errors is more than its lines name: no test of either is excused or runs alone. Round 4:
// and one whose short summary has a red line no reader takes, which -qq's run, with no count, holds as well. Round 5:
// such a line is also one after a message of several lines or a section. Round 6: so is every SUBFAILED line, so a run
// with a red subtest is red as a whole (pytestTally). Round 7: so is pytest-subtests' «… SUBFAIL <node id>» line, and a
// second red line of one test in one short summary.
// v0.13.11: and one that vitest or jest ended before all of its tests ran (endedEarly), as pytest's that stopped early: what comes after the
// first red test may be red in every run.
const ENTRY_FAILED = /^\[turbo-test\] (.+?): failed \((?:exit code (\d+)|its directory .* is missing)\)$/;
// Their own numbers say it («Test Files  1 failed | 1 passed (3)», «Test Suites: 1 failed, 1 of 6 total»): those of a whole run add up,
// the skipped ones too (vitest 2 to 5.1 and jest 29 and 30 were run for it; vitest 1 leaves the tests behind a failed hook out). Where
// `bail` is set (test-changed's line, BAIL_LINE) vitest may count what it did not reach as skipped, so there a run is whole only when it
// skipped nothing.
const BAIL_LINE = /^\[turbo-test\] (?:.+: )?bail: /;
const RUNNER_COUNT = /^(?:(Test Files|Tests)\s+(\d.*) \((\d+)\)|Test Suites:\s+(\d.*), (?:\d+ of )?(\d+) total)$/;
function endedEarly(text) {
  let [bail, counted, skipped] = [false, false, false];
  for (const raw of linesOf(text)) {
    const line = raw.trim();
    bail ||= BAIL_LINE.test(line);
    const [, vitest, some = '', all, suites = '', total = all] = RUNNER_COUNT.exec(line) ?? [];
    if (!total) continue;
    const left = Number(total) - [...(some || suites).matchAll(/(\d+) [a-z]/g)].reduce((n, m) => n + Number(m[1]), 0);
    if (left > 0) return `${vitest ? 'vitest' : 'jest'} ended this run early: ${left} of its ${total} ${vitest === 'Tests' ? 'tests' : 'test files'} did not run`;
    counted = true;
    skipped ||= / skipped/.test(some); // (jest counts a file it did not reach nowhere)
  }
  return bail && (skipped || !counted) ? 'the runner may end a run at its first red test (bail), and this output does not show that every test ran' : null;
}
export function wholeRed(text, code, tests = failingTests(text)) {
  if (code === 0) return null;
  // v0.13.2 (GitHub #60: «could not run again alone (the run ended with exit code 2)» said nothing): test-changed's own reason
  const refused = code === 2 ? linesOf(text).map((l) => /^\[turbo-test\] only: (cannot run the files alone: .+)$/.exec(l.trim())?.[1]).find(Boolean) : null;
  if (refused) return refused;
  if (code !== 1) return `the run ended with exit code ${code}`;
  // v0.13.2 (H1-11): vitest counts an error no test of its waited for in its summary («Errors  1 error») and names no red test for
  // it. Beside a test red at the phase base the new error was not seen, and the merge counted green
  const errors = linesOf(text).map((l) => /^Errors\s+(\d+) errors?$/.exec(l.trim())?.[1]).find(Boolean);
  if (errors) return `vitest caught ${errors} error${errors === '1' ? '' : 's'} outside its tests («Unhandled Errors»)`;
  const early = endedEarly(text);
  if (early) return early;
  if (!tests.length) return 'the output names no failing test';
  const py = pytestTally(text);
  if (py.stop) return `pytest stopped early (${py.stop}): the tests after the stop did not run`;
  if (py.counted > py.read) return `pytest counted ${py.counted} failed tests and errors, and its output names ${py.read} of them`;
  if (py.unread.length) return `pytest's short summary names ${py.unread.length === 1 ? 'a red test' : `${py.unread.length} red tests`} turbo cannot read (${py.unread[0]}${py.unread.length > 1 ? '; …' : ''})`;
  const lines = plain(text).split(/\r?\n/);
  let from = 0;
  for (let i = 0; i < lines.length; i++) {
    const m = ENTRY_FAILED.exec(lines[i].trim());
    if (!m) continue;
    if (m[2] !== '1') return `${m[1]}: ${m[2] ? `exit code ${m[2]}` : 'its directory is missing'}`;
    if (!failingTests(lines.slice(from, i).join('\n')).length) return `${m[1]} failed without naming a test`;
    from = i + 1;
  }
  return null;
}

// v0.11.7 (the build path's rerun of red tests alone, ported from the flake-rerun branch): the project-relative test
// files of the failing tests of a red run that `fresh` names (failingTests ids: a name, <file> > <name>, or a node id a
// pytest line named, #38). Each red
// entry's part of the output (test-changed ends it with "[turbo-test] <dir>: failed (…)"; one entry has no such line)
// is read in its own directory: node names a file relative to the directory its run started in, or absolute. Sorted;
// null when one of them names no file (TAP without a location, jest, a crash) or a file outside the project.
export function failingFiles(text, fresh, { root }) {
  const byTest = filesByTest(text, { root });
  const want = [...new Set((fresh ?? []).map((id) => testIdFile(id)?.name ?? id))];
  const files = new Set(want.flatMap((x) => [...(byTest.get(x) ?? [null])]));
  return files.size && !files.has(null) ? [...files].sort() : null;
}
// (failingFiles) the files of every failing test the output names with one, by the test's name. -> Map name -> Set of
// project-relative files (null in it: one outside the project)
// heads (v0.13.1, expected_red under jest, which names a failing file on a line of its own, «FAIL <file>», and its tests
// under it with no file): an id that is itself a file stands for that file, and a test with no file may be of any file
// its entry's output has such a line for. Only for a question whose answer is safe so (all of them have to be listed);
// what runs alone (failingFiles) is never guessed.
export function filesByTest(text, { root, heads = false }) {
  const { parts } = entryParts(text);
  if (!parts.length) parts.push({ dir: '', text: plain(text) });
  const files = new Map();
  for (const p of parts) {
    const base = path.join(root, ...p.dir.split('/').filter(Boolean));
    const py = new Set();
    const add = (name, file, foreign = () => false) => {
      const rel = path.posix.normalize(/^(?:[A-Za-z]:)?\//.test(file) ? toPosix(path.relative(root, file)) : path.posix.join(p.dir || '.', file));
      const out = !rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel);
      if (!files.has(name)) files.set(name, new Set());
      files.get(name).add(out || foreign(rel) ? null : rel);
    };
    const bare = [];
    const named = new Set();
    for (const id of testsOf(p.text, { roots: [base], py })) {
      const t = py.has(id) ? pyIdFile(id) : testIdFile(id);
      if (!t) {
        bare.push(id);
        continue;
      }
      named.add(t.name);
      // #38: pytest names a test outside its rootdir by a path out of the directory its entry ran in (..\shared\…, with
      // the system's separators): another entry's file, whose runner and configuration are not the ones it failed in
      // (its name is the whole id, as failingTests gives it: with its entry's directory)
      add(py.has(id) ? entryId(p.dir, id, true, [root]) : t.name, t.file, (rel) => py.has(id) && p.dir && !rel.startsWith(`${p.dir}/`));
    }
    if (!heads) continue;
    const loose = bare.filter((id) => !named.has(id));
    // v0.13.2 (a new red in src/my part/b.test.js went for one of the listed file's, whose line alone read as a file's): a
    // file's line is also one that names a file there is; and one that looks like a path and is neither tells that nothing
    // is known of this entry's files
    const isFile = (id) => FILE_ID.test(id) || (/[\\/]/.test(id) && Boolean(lstatOrNull(path.join(base, id))?.isFile()));
    if (loose.some((id) => /^[^›]*[\\/][^›]*\.\w+$/.test(id) && !isFile(id))) continue;
    const failed = loose.filter(isFile);
    for (const id of loose) for (const f of failed.includes(id) ? [id] : failed) add(id, f.replace(/\\/g, '/'));
  }
  return files;
}
const FILE_ID = /^(?:[A-Za-z]:)?[^\s:]+\.[A-Za-z]{1,5}$/;

// --- after a crash (spec §6.6) -------------------------------------------------------------------------------------

// 2026-10-17T12:00:00.000Z -> 20261017T120000Z
const utcStamp = (now) => now.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '');
const IN_FLIGHT = new Set(['dispatched', 'running']);

// The build state checked against git and the disk at every `build N` start, before any dispatch; saved. Nothing is
// lost or done twice: a branch already merged is found by its merge subject, a finished slice (SUMMARY on its branch)
// is merged, partial work (commits on no other ref, uncommitted files) goes to turbo-salvage/<id>-<UTC> before its
// worktree goes, and the slice is built again. A slice whose recorded pid is alive is left to the caller (never
// killed); a slice waiting for its owner follows its card. The plans are read again when they changed.
// -> { state | null (no state file), actions: [{ id, action, detail }] }; actions graph, alive, merged (sha), blocked,
// salvaged (branch), requeued, done-before, answered, reask, cleaned, retest, test. alive, answered, reask, retest and
// test stand until the caller acts on them.
export function reconcileBuildState(root, runDir, phase, { alive = (s) => Boolean(s.pid) && processAlive(s.pid), now = new Date(), deps = {} } = {}) {
  const state = loadBuildState(runDir, phase);
  if (!state) return { state: null, actions: [] };
  const git = gitOf(deps);
  const actions = [];
  const act = (id, action, detail = null) => actions.push({ id, action, detail });
  try {
    git(root, ['worktree', 'prune']);
  } catch {
    // the entries of worktrees gone stay listed until the next prune
  }

  // the plans changed since the state was made: new plans join as waiting, kept slices keep their states, a waiting
  // slice whose plan is gone goes (after its branch is settled below)
  const graph = planGraph(root, phase, { gaps: state.round > 0, deps });
  const gone = new Set();
  let graphAct = null;
  if (graph.graphSha !== state.graphSha) {
    const added = [];
    for (const n of graph.nodes) {
      if (state.slices[n.id]) Object.assign(state.slices[n.id], { plan: n.plan, summary: n.summary });
      else {
        state.slices[n.id] = newSlice(n, now);
        added.push(n.id);
      }
    }
    const ids = new Set(graph.nodes.map((n) => n.id));
    for (const id of Object.keys(state.slices)) if (!ids.has(id)) gone.add(id);
    Object.assign(state, { edges: graph.edges, order: graph.order, graphSha: graph.graphSha });
    graphAct = { id: null, action: 'graph', detail: added.length ? `new: ${added.join(', ')}` : 'plans changed' };
    actions.push(graphAct);
  }

  const onHead = (rel) => Boolean(rel) && succeeds(git, root, ['cat-file', '-e', `HEAD:${rel}`]);
  const isAncestor = (a, b) => git(root, ['merge-base', '--is-ancestor', a, b], { ok: true }) !== null;
  const set = (s, to, fields) => applySlice(s, to, fields, now);
  const gotten = (s, id, sha, leftover = null) => {
    set(s, 'merged', { merge: sha, tests: null, pid: null, worktree: null, branch: null, leftover });
    act(id, 'merged', sha);
  };
  // no branch (any more): the SUMMARY on HEAD says merged (by its merge commit) or done before; else built again
  const final = (s, id, { requeue = true } = {}) => {
    if (onHead(s.summary)) {
      const found = findSliceMerge(root, phase, id, { deps });
      if (found) return gotten(s, id, found);
      set(s, 'done-before', { pid: null, worktree: null, branch: null, merge: null, tests: null });
      return act(id, 'done-before');
    }
    set(s, 'waiting', { pid: null, worktree: null, branch: null, base: null, links: [], merge: null, tests: null, question: null, ownerQuestion: null });
    if (requeue) act(id, 'requeued');
  };
  // a ref turbo-salvage/<id>-<UTC> (-2, -3, … when taken) made for sha, checked to hold it
  const keep = (s, id, sha) => {
    const stem = `turbo-salvage/${id}-${utcStamp(now)}`;
    let name = stem;
    for (let i = 2; hasBranch(git, root, name); i++) name = `${stem}-${i}`;
    git(root, ['update-ref', `refs/heads/${name}`, sha, '']);
    if (git(root, ['rev-parse', `refs/heads/${name}`]) !== sha) throw new Error(`${name} does not hold ${sha}`);
    s.salvage = [...(s.salvage ?? []), name];
    act(id, 'salvaged', name);
  };
  // partial work kept before the worktree goes: uncommitted files as a wip commit on the worktree's HEAD (made with
  // git's plumbing, so no hook or commit message rule of the project can refuse it), the worktree's HEAD when the
  // builder left the slice branch, the slice branch's own commits; then the worktree goes, and the slice branch once
  // the salvage refs hold every commit of it. -> false when it failed (the slice blocked, nothing removed)
  // A killed builder may leave its worktree's index.lock (B5, CI Windows): git then refuses every add. The lock is
  // waited for first (a git process may still be ending); a lock that stays belongs to a session of the dead run
  // (reconcile salvages only slices whose session is gone): removed once, and the add runs again.
  const addAll = (wt) => {
    const add = () => git(wt, ['add', '-A']);
    try {
      return lockRetry(add, { sleep: deps.sleep });
    } catch (err) {
      if (!isLockError(err)) throw err;
      const lock = path.resolve(wt, git(wt, ['rev-parse', '--git-path', 'index.lock']));
      if (!lstatOrNull(lock)) throw err;
      fs.rmSync(lock, { force: true });
      return add();
    }
  };
  const salvage = (s, id, branch, wt, { dirty, wtHead, tip, uniqueTip, uniqueHead }) => {
    try {
      let top = wtHead;
      if (dirty) {
        addAll(wt);
        top = git(wt, ['commit-tree', git(wt, ['write-tree']), '-p', wtHead, '-m', `wip(${id}): uncommitted work salvaged by turbo`]);
        // the worktree's HEAD (its branch) moves to the wip commit: a worktree that outlives a refused removal is clean,
        // so a later reconcile does not salvage it again
        git(wt, ['update-ref', 'HEAD', top, wtHead]);
      }
      const shas = dirty || uniqueHead ? [top] : [];
      if (uniqueTip && !(shas.length && isAncestor(tip, shas[0]))) shas.push(tip);
      for (const sha of shas) keep(s, id, sha);
      const r = removeSliceWorktree(root, { path: wt, branch, deleteBranch: false }, deps);
      s.leftover = r.leftover;
      dropBranch(git, root, branch);
      return true;
    } catch (err) {
      set(s, 'blocked', { reason: `salvage failed: ${firstLine(err)}`, pid: null, worktree: wt, branch });
      act(id, 'blocked', s.reason);
      return false;
    }
  };
  // a slice with no live session: what its branch and worktree hold decides. byHand: its SUMMARY is on HEAD already, made in
  // a sitting: what a builder left is never merged over it, only kept
  const settle = (s, id, { byHand = false } = {}) => {
    const branch = s.branch ?? sliceBranch(id);
    const wt = s.worktree ?? s.leftover ?? sliceWorktreePath(root, id);
    const tip = hasBranch(git, root, branch) ? git(root, ['rev-parse', `refs/heads/${branch}`]) : null;
    if (tip && isAncestor(tip, 'HEAD')) {
      const found = findSliceMerge(root, phase, id, { tip, deps });
      if (found) return gotten(s, id, found, removeSliceWorktree(root, { path: wt, branch }, deps).leftover);
    } else if (tip && !byHand && succeeds(git, root, ['cat-file', '-e', `${tip}:${s.summary}`])) {
      const r = mergeSlice(root, { phase, id, path: wt, branch }, deps);
      if (!r.blocked) return gotten(s, id, r.sha, r.leftover ?? null);
      set(s, 'blocked', { reason: `${r.kind}: ${r.reason}`, pid: null, worktree: wt, branch });
      return act(id, 'blocked', r.reason);
    }
    // git runs only in a listed worktree: a folder a removal left behind is no worktree any more
    const ws = lstatOrNull(wt) ? worktreeState(git, root, wt) : 'none';
    if (ws === 'unknown') {
      set(s, 'blocked', { reason: 'git cannot list the worktrees: nothing was salvaged or removed', pid: null, worktree: wt, branch: tip ? branch : null });
      return act(id, 'blocked', s.reason);
    }
    const listed = ws === 'listed';
    const wtHead = listed ? git(wt, ['rev-parse', 'HEAD']) : null;
    const dirty = listed && statusNames(git(wt, ['status', '--porcelain', '--untracked-files=normal'])).length > 0;
    const uniqueTip = Boolean(tip) && commitsOnNoOtherRef(git, root, tip, branch) > 0;
    // a HEAD the builder moved off the slice branch, with commits of its own (not one the branch holds already)
    const uniqueHead = Boolean(wtHead) && wtHead !== tip && !(tip && isAncestor(wtHead, tip)) && commitsOnNoOtherRef(git, root, wtHead, branch) > 0;
    if (dirty || uniqueTip || uniqueHead) {
      if (!salvage(s, id, branch, wt, { dirty, wtHead, tip, uniqueTip, uniqueHead })) return;
      return final(s, id, { requeue: false });
    }
    if (lstatOrNull(wt)) s.leftover = removeSliceWorktree(root, { path: wt, branch, deleteBranch: false }, deps).leftover;
    if (tip) dropBranch(git, root, branch);
    return final(s, id);
  };
  let cards = null;
  const card = (ask) => {
    cards ??= { questions: readQuestions(root, phase), answers: readAnswers(root, phase) };
    const q = cards.questions.find((x) => x.id === ask);
    // a delivered lane card leaves the questions file on its next refresh; its answer stays in the answers file
    return q ? q.state : ask && liveAnswer(cards.answers, ask) ? 'delivered' : null;
  };

  const ids = [...state.order.filter((id) => state.slices[id]), ...Object.keys(state.slices).filter((id) => !state.order.includes(id))];
  for (const id of ids) {
    const s = state.slices[id];
    const branch = s.branch ?? sliceBranch(id);
    if (s.state === 'merged') {
      if (s.merge && isAncestor(s.merge, 'HEAD') && onHead(s.summary)) {
        const wt = s.leftover ?? s.worktree ?? sliceWorktreePath(root, id);
        if (lstatOrNull(wt) || hasBranch(git, root, branch)) {
          const r = removeSliceWorktree(root, { path: wt, branch }, deps);
          s.leftover = r.leftover;
          if (!r.leftover) act(id, 'cleaned', wt);
        }
        continue;
      }
      // the merge left HEAD (a reset): the slice's commits, which its deleted branch no longer holds, are kept first
      try {
        const work = s.merge ? git(root, ['rev-parse', '--verify', '--quiet', `${s.merge}^2`], { ok: true }) : null;
        if (work && commitsOnNoOtherRef(git, root, work, branch) > 0) keep(s, id, work);
      } catch (err) {
        set(s, 'blocked', { reason: `salvage failed: ${firstLine(err)}`, pid: null });
        act(id, 'blocked', s.reason);
        continue;
      }
      settle(s, id);
      continue;
    }
    if (s.state === 'done-before' && s.leftover) {
      // what a removal left behind (its work was kept before) goes once nothing holds it
      const wt = s.leftover;
      s.leftover = removeSliceWorktree(root, { path: wt, branch: null }, deps).leftover;
      if (!s.leftover) act(id, 'cleaned', wt);
      continue;
    }
    if (s.state === 'owner') {
      // built while the owner sat with the phase (attend): its card is closed, its partial work kept
      if (onHead(s.summary)) {
        settle(s, id, { byHand: true });
        if (s.question) dropLaneQuestions(root, phase, { ids: [s.question] });
        continue;
      }
      const c = card(s.question);
      if (c === 'open') continue;
      if (c === 'answered') {
        act(id, 'answered', s.question);
        continue;
      }
      if (c !== 'delivered') {
        act(id, 'reask', s.question);
        continue;
      }
    } else if (s.state === 'waiting') {
      // an orphan branch (a crash between worktree add and the save) or a folder a removal left is in flight; a plan
      // built in an attend sitting is done
      if (!hasBranch(git, root, branch) && !lstatOrNull(s.leftover ?? sliceWorktreePath(root, id))) {
        if (onHead(s.summary)) final(s, id);
        continue;
      }
    } else if (!IN_FLIGHT.has(s.state)) {
      // failed, blocked, done-before: the caller's. v0.13.2: but one that waits for the owner and was built by hand meanwhile
      // (attend hands out exactly the plans without a SUMMARY) is done, as in state owner: its card went on asking about a
      // thing that was there, and Try again built it once more over the hand-made one
      if (s.state === 'done-before' || !onHead(s.summary)) continue;
      const { halt } = s;
      s.halt = null;
      settle(s, id, { byHand: true });
      // (v0.13.4: one card may be about several slices)
      if (halt?.question && !Object.values(state.slices).some((x) => x.halt?.question === halt.question)) {
        dropLaneQuestions(root, phase, { ids: [halt.question], open: true });
        // (v0.13.7: an answer that is there by then, Stop here say, is the build's to take)
        if (liveAnswer(readAnswers(root, phase), halt.question)) s.halt = halt;
      }
      continue;
    }
    if (alive(s)) {
      act(id, 'alive', s.pid ?? null);
      continue;
    }
    settle(s, id);
  }
  const removed = [...gone].filter((id) => state.slices[id]?.state === 'waiting');
  for (const id of removed) delete state.slices[id];
  if (graphAct && removed.length) graphAct.detail += `; gone: ${removed.join(', ')}`;
  if (state.red) act(null, 'retest', state.red.merge ?? null);
  for (const id of ids) if (state.slices[id]?.state === 'merged' && state.slices[id].tests === null) act(id, 'test', state.slices[id].merge);
  saveBuildState(runDir, phase, state);
  return { state, actions };
}
