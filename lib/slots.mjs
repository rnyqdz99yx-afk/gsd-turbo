import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { dirKey, excludeGsdRuntime, runDir, slotRecordFile, writeExcludeBlock } from './paths.mjs';
import { normalizePhaseId } from './gsd.mjs';
import { ensureDir, readJson, renameWithRetry, writeFileDurable, writeJsonAtomic } from './fsx.mjs';
import { DEFAULTS, deepMerge, fullEntries, lanesSettings, loadConfig } from './config.mjs';
import { leads } from './lead.mjs';
import { maskSecrets } from './secrets.mjs';
import { trustSlot, trustState, untrustSlot } from './trust.mjs';
import { outsideEnv, resolveBash, wslOnly } from './which.mjs';
import { installRunning, readInstall, removeInstall } from './slot-install.mjs';

// Stage 4 (spec §4): a slot is a lasting local clone of the project, <lanes.dir>/lane-<k>, where one lane, prep or
// annotate job works at a time. Its record (.git/turbo-lane.json, lib/paths.mjs slotRecordFile) names the project that
// owns it (the control root) and the job it holds; only this module writes it.
export const SLOT_RE = /^lane-([1-9]\d*)$/;
export const SETTINGS_LOCAL = '.claude/settings.local.json';
// The main checkout's local git settings a slot takes before its first checkout: the same identity, signing and line
// endings (S3: other line endings break the verification fingerprint), long paths and links as the main checkout has
// them (Windows). An absolute core.hooksPath names the main checkout's own hooks directory and is skipped.
export const COPIED_GIT_CONFIG = Object.freeze(['user.name', 'user.email', 'user.signingkey', 'commit.gpgsign', 'gpg.format', 'core.autocrlf', 'core.eol', 'core.safecrlf', 'core.hooksPath', 'core.longpaths', 'core.symlinks']);
const GIT_TIMEOUT_MS = 120000;
const CLONE_TIMEOUT_MS = 600000;
const EXCLUDE_BEGIN = '# gsd-turbo slot files: begin';
const EXCLUDE_END = '# gsd-turbo slot files: end';
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const errLine = (err) => String(err?.message ?? err).split(/\r?\n/)[0];
const zList = (out) => String(out ?? '').split('\0').filter(Boolean);

export class SlotRefused extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SlotRefused';
    this.code = code;
  }
}
const refuse = (code, text) => { throw new SlotRefused(code, text); };

// git in a directory: its output without the last newline; { ok: true } turns exit 1 (git's documented "no") into null.
export function slotGit(env = process.env) {
  return (dir, args, { ok = false, timeout = GIT_TIMEOUT_MS, env: more, input } = {}) => {
    try {
      return String(execFileSync('git', args, { cwd: dir, env: more ? { ...env, ...more } : env, encoding: 'utf8', ...(input === undefined ? {} : { input }), stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], windowsHide: true, timeout, killSignal: 'SIGKILL', maxBuffer: 256 * 1024 * 1024 })).replace(/\r?\n$/, '');
    } catch (err) {
      if (ok && err?.status === 1) return null;
      const why = err?.code === 'ETIMEDOUT' ? `timed out after ${timeout / 1000} s` : String(err?.stderr || err?.message || err).trim().split(/\r?\n/).at(-1);
      // v0.13.2: git's whole output goes along (lib/merge.mjs names the files in the way of a merge from it)
      throw Object.assign(new Error(`git ${args[0]} in ${dir} failed: ${why}`), { stderr: String(err?.stderr ?? ''), stdout: String(err?.stdout ?? '') });
    }
  };
}
const gitOf = (deps) => deps?.git || slotGit(deps?.env);

export function maxLanes(config) {
  const n = config?.max_lanes;
  return Number.isInteger(n) && n >= 1 ? n : DEFAULTS.max_lanes;
}

// <parent>/<repo>.turbo next to the project, or lanes.dir (a relative one counts from the project root).
export function slotsDir(root, config) {
  const { dir } = lanesSettings(config?.lanes);
  const abs = path.resolve(root);
  return dir ? path.resolve(abs, dir) : path.join(path.dirname(abs), `${path.basename(abs)}.turbo`);
}
export const slotPath = (root, config, k) => path.join(slotsDir(root, config), `lane-${k}`);
// Stage 6 B2: the build path's slice worktrees live in <slots folder>/b/<plan id> (lib/build-queue.mjs).
export const BUILD_DIR = 'b';

const inside = (root, dir) => {
  const r = path.relative(path.resolve(root), dir);
  return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
};

export function readSlotRecord(slot) {
  const r = readJson(slotRecordFile(slot), null);
  return isObj(r) && Number.isInteger(r.k) && typeof r.control === 'string' && r.control ? r : null;
}
const writeSlotRecord = (slot, rec) => writeJsonAtomic(slotRecordFile(slot), rec);
const ours = (rec, root) => rec !== null && dirKey(rec.control) === dirKey(root);
const describeJob = (job) => `${job.kind}${job.phase ? ` ${job.phase}` : ''} on ${job.branch}`;

// What keeps a slot from its next job: its tracked changes always; its untracked files unless the last job ended
// merged (then they are turbo's own leftovers, and git clean removes them). GSD's runtime files never show: the
// slot's exclude lists them.
function blocking(record, lines) {
  const merged = record?.job?.state === 'done' && record.job.outcome === 'merged';
  return lines.filter((l) => !(merged && l.startsWith('?? ')));
}

// v0.13.2: the uncommitted files a failed prep or annotate job left in its slot (it died in the middle of its work), when
// every one is a path the job may change (jobAllowed, as for its commits: keptAside); null otherwise. Seen by a reader of
// the live runs: such files read as changes no finished job explains, the slot was no free one any more, and no word was
// said. prepareSlot commits them on the job's branch, and they are kept aside with it.
function leftFiles(slot, record, git, jobAllowed) {
  const job = record?.job;
  if (!jobAllowed || (job?.kind !== 'prep' && job?.kind !== 'annotate') || job.state !== 'done' || job.outcome !== 'failed') return null;
  if (git(slot, ['symbolic-ref', '-q', '--short', 'HEAD'], { ok: true }) !== job.branch) return null;
  const allowed = jobAllowed({ kind: job.kind, phase: job.phase ?? null });
  const files = zList(git(slot, ['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames']));
  // (U, AA, DD: a merge it was in the middle of)
  return files.length && files.every((f) => !/U|AA|DD/.test(f.slice(0, 2)) && allowed(f.slice(3))) ? files.map((f) => f.slice(3)) : null;
}
// Plumbing, so that no hook and no signing of the project runs for turbo's own keeping.
function commitLeft(slot, job, files, git) {
  git(slot, ['add', '-A', '--', ...files.map((f) => `:(literal)${f}`)]);
  const tip = git(slot, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
  const sha = git(slot, ['commit-tree', git(slot, ['write-tree']), '-p', tip, '-m', `turbo: what the failed ${describeJob(job)} left uncommitted`]);
  git(slot, ['update-ref', `refs/heads/${job.branch}`, sha, tip]);
}

function slotInfo(root, k, slot, git, { jobAllowed = null, late = false } = {}) {
  if (!fs.existsSync(slot)) return { k, path: slot, state: 'missing', record: null, dirty: [] };
  const record = readSlotRecord(slot);
  if (!ours(record, root) || record.k !== k) return { k, path: slot, state: 'foreign', record, dirty: [] };
  const lines = git(slot, ['status', '--porcelain', '--untracked-files=normal']).split(/\r?\n/).filter(Boolean);
  if (record.job?.state === 'active') return { k, path: slot, state: 'busy', record, dirty: lines };
  // v0.10.2: a dependency install runs in the slot (lib/slot-install.mjs): no job takes it meanwhile
  const install = readInstall(slot);
  if (installRunning(install, { late })) return { k, path: slot, state: 'installing', record, dirty: lines, install };
  const dirty = blocking(record, lines);
  const left = dirty.length ? leftFiles(slot, record, git, jobAllowed) : null;
  return { k, path: slot, state: dirty.length && !left ? 'dirty' : 'free', record, dirty: left ? [] : dirty, ...(left ? { left } : {}) };
}

// Why a slot of listSlots takes no job, [code, words]; null for a free one. One text for the refusal of its preparation
// and for the supervisor, which names a slot that is never offered for one (v0.13.2).
export function slotBlock({ k, path: s, state, record, dirty = [], install, why }) {
  if (state === 'missing') return ['missing', `slot ${k} does not exist (${s}): turbo-run lanes setup`];
  if (state === 'foreign') return ['foreign', `${s} is not slot ${k} of this project: turbo never uses it`];
  if (state === 'broken') return ['broken', `slot ${k} cannot be read (${why}): nothing was changed; look at ${s}`];
  if (state === 'busy') return ['busy', `slot ${k} holds ${describeJob(record.job)}: release it first; its work is never overwritten`];
  if (state === 'installing') return ['installing', `slot ${k} installs its dependencies (pid ${install.pid}, since ${install.startedAt}): nothing was changed`];
  if (state === 'dirty') return ['dirty', `slot ${k} has changes no finished job explains (${dirty.slice(0, 10).join('; ')}${dirty.length > 10 ? '; …' : ''}): nothing was changed; look at ${s}`];
  return null;
}

function slotNumbers(root, config) {
  const ks = new Set(Array.from({ length: maxLanes(config) }, (_, i) => i + 1));
  try {
    for (const n of fs.readdirSync(slotsDir(root, config))) {
      const m = SLOT_RE.exec(n);
      if (m) ks.add(Number(m[1]));
    }
  } catch {
    // no slots directory yet
  }
  return [...ks].sort((a, b) => a - b);
}

// The paths of every slot place, without a look inside them.
export const slotPaths = (root, config) => slotNumbers(root, config).map((k) => slotPath(root, config, k));

// Every slot place 1..max_lanes, and every lane-<k> directory beyond it, with its state. deps.jobAllowed: as prepareSlot's
// (what a failed prep left within its scope keeps no slot); deps.late: installRunning's.
export function listSlots(root, config, deps = {}) {
  const git = gitOf(deps);
  return slotNumbers(root, config).map((k) => {
    const slot = slotPath(root, config, k);
    try {
      return slotInfo(root, k, slot, git, deps);
    } catch (err) {
      return { k, path: slot, state: 'broken', record: readSlotRecord(slot), dirty: [], why: errLine(err) };
    }
  });
}

// The branch of the main checkout (spec §7 <main_branch>): its current branch; never a detached HEAD or a lane branch.
export function mainBranch(root, deps = {}) {
  const b = gitOf(deps)(root, ['symbolic-ref', '-q', '--short', 'HEAD'], { ok: true });
  if (!b) refuse('detached', `the main checkout ${root} is not on a branch (detached HEAD): check out the main branch first`);
  if (b.startsWith('turbo/')) refuse('detached', `the main checkout is on ${b}, a lane branch: check out the main branch first`);
  return b;
}

// v0.13.2: the main checkout's branch now (on), and the one the jobs the slots hold were prepared on (jobs; null: none).
export function runBranches(root, config, deps = {}) {
  const job = slotPaths(root, config).map((s) => readSlotRecord(s)).find((r) => ours(r, root) && r.job?.state === 'active' && r.job.base?.branch)?.job;
  return { on: mainBranch(root, deps), jobs: job?.base.branch ?? null };
}

// A lanes.copy mask as a regular expression over a path from the project root: * and ? stay within one segment, **
// spans segments.
export function maskRegExp(mask) {
  const segs = mask.split('/');
  let re = '';
  segs.forEach((s, i) => {
    const last = i === segs.length - 1;
    if (s === '**') {
      re += last ? '.*' : '(?:[^/]+/)*';
      return;
    }
    re += s.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]') + (last ? '' : '/');
  });
  return new RegExp(`^${re}$`);
}

const WILD = /[*?]/;
// Where a mask leads inside a folder that is ignored whole (its path with a / at the end): the longest path of fixed
// segments there, or null when the mask names nothing in it. Only a folder the mask names itself counts: its first and its
// last segment are fixed ones of the mask, those between match one by one. So a mask that starts with a wildcard, one
// with ** on the way and one whose * only happens to match the folder open none, and node_modules is never walked.
function insideFolder(mask, folder) {
  const segs = mask.split('/');
  const dirs = folder.slice(0, -1).split('/');
  const n = dirs.length;
  if (segs.length <= n || WILD.test(segs[0]) || segs[n - 1] !== dirs[n - 1]) return null;
  if (dirs.some((d, i) => segs[i] === '**' || !maskRegExp(segs[i]).test(d))) return null;
  const wild = segs.findIndex((x, i) => i >= n && WILD.test(x));
  return [...dirs, ...segs.slice(n, wild < 0 ? segs.length : wild)].join('/');
}

// The ignored files of the main checkout that lanes.copy names, and the files it names that git does not ignore. git
// prints a folder that is ignored whole as one line, never the files in it: a folder a mask names is asked for apart.
export function copyPlan(root, config, deps = {}) {
  const git = gitOf(deps);
  const { copy } = lanesSettings(config?.lanes);
  const masks = copy.map(maskRegExp);
  const hit = (p) => masks.some((re) => re.test(p));
  const ignored = ['ls-files', '-z', '--others', '--ignored', '--exclude-standard'];
  const listed = zList(git(root, [...ignored, '--directory']));
  const inside = new Set(listed.filter((p) => p.endsWith('/')).flatMap((d) => copy.map((m) => insideFolder(m, d)).filter(Boolean)));
  if (inside.size) listed.push(...zList(git(root, [...ignored, '--', ...[...inside].map((p) => `:(literal)${p}`)])));
  const files = [...new Set(listed)].filter((p) => !p.endsWith('/') && hit(p));
  const notIgnored = [...zList(git(root, ['ls-files', '-z'])), ...zList(git(root, ['ls-files', '-z', '--others', '--exclude-standard']))].filter(hit);
  return { files: files.sort(), notIgnored: notIgnored.sort() };
}

// doctor: the masks of lanes.copy that name one file (no wildcard) and find none, so that no slot gets it. turbo's own
// default masks are left out: a project without a .env misses nothing.
export function copiesMissing(root, config, deps = {}) {
  const named = lanesSettings(config?.lanes).copy.filter((m) => !WILD.test(m) && !DEFAULTS.lanes.copy.includes(m));
  if (!named.length) return [];
  const { files, notIgnored } = copyPlan(root, config, deps);
  const there = new Set([...files, ...notIgnored]);
  return named.filter((m) => !there.has(m));
}

function checkedCopies(root, config, git) {
  const plan = copyPlan(root, config, { git });
  if (plan.notIgnored.length) refuse('copy', `lanes.copy names files git does not ignore: ${plan.notIgnored.join(', ')}; a slot copies only ignored files (add them to .gitignore, or drop the mask from lanes.copy); nothing was changed`);
  return plan.files;
}

// A path as a gitignore line (exclude block, git clean -e): anchored at the root, its pattern characters escaped.
const ignoreLine = (rel) => `/${rel.replace(/[\\*?[]/g, '\\$&').replace(/ +$/, (s) => s.replace(/ /g, '\\ '))}`;

export function copyFiles(root, slot, files) {
  for (const f of files) {
    const src = path.join(root, ...f.split('/'));
    let st;
    try {
      st = fs.lstatSync(src);
    } catch {
      continue; // gone since git listed it
    }
    if (!st.isFile()) continue; // a link is never followed out of the project
    const dst = path.join(slot, ...f.split('/'));
    ensureDir(path.dirname(dst));
    fs.copyFileSync(src, dst);
  }
}

// G8, S2: the slot's settings.local.json is the main checkout's with worktree.baseRef "head", so GSD runs a wave's
// plans in parallel in the slot. The project's own file is never written here. The leave to work in every slot that the
// way full adds to it (lib/claude-settings.mjs) is the leading session's: a lane keeps to its own.
function withoutLeave(settings, root, config) {
  const list = settings.permissions?.additionalDirectories;
  if (!leads(config) || !Array.isArray(list)) return settings;
  const dir = dirKey(slotsDir(root, config));
  return { ...settings, permissions: { ...settings.permissions, additionalDirectories: list.filter((d) => typeof d !== 'string' || dirKey(path.resolve(root, d)) !== dir) } };
}
function writeSlotSettings(root, slot, config) {
  const src = path.join(root, ...SETTINGS_LOCAL.split('/'));
  let base = {};
  if (fs.existsSync(src)) {
    try {
      base = JSON.parse(fs.readFileSync(src, 'utf8').replace(/^\uFEFF/, ''));
    } catch (err) {
      refuse('settings', `${SETTINGS_LOCAL} of the main checkout is not valid JSON (${errLine(err)}): fix it, then run turbo-run lanes setup again`);
    }
    if (!isObj(base)) refuse('settings', `${SETTINGS_LOCAL} of the main checkout is not a JSON object`);
  }
  writeJsonAtomic(path.join(slot, ...SETTINGS_LOCAL.split('/')), deepMerge(withoutLeave(base, root, config), { worktree: { baseRef: 'head' } }));
}

// The copies and settings.local.json never show in the slot's git status and are never committed: turbo lists them in
// the slot's .git/info/exclude, a block it replaces whole.
function writeSlotExclude(slot, files) {
  writeExcludeBlock(path.join(slot, '.git', 'info', 'exclude'), EXCLUDE_BEGIN, EXCLUDE_END, [SETTINGS_LOCAL, ...files].map(ignoreLine));
}

function copyGitConfig(root, slot, git) {
  for (const key of COPIED_GIT_CONFIG) {
    const v = git(root, ['config', '--local', '--get', key], { ok: true });
    if (v === null) continue;
    if (key === 'core.hooksPath' && path.isAbsolute(v)) continue;
    git(slot, ['config', '--local', key, v]);
  }
}

// The files a slot takes from the main checkout, again: local git settings, copies, settings.local.json, the exclude
// blocks (the slot's own files; GSD's runtime files, lib/paths.mjs), and the list of copies in the record (prepare
// keeps them out of git clean).
function refreshSlot(root, slot, files, git, config) {
  copyGitConfig(root, slot, git);
  copyFiles(root, slot, files);
  writeSlotSettings(root, slot, config);
  writeSlotExclude(slot, files);
  excludeGsdRuntime(slot, { git });
  writeSlotRecord(slot, { ...readSlotRecord(slot), copied: files });
}

// #01123 (seen live 2026-12-17): a hard restart left files written in the 90 s before it at their size, all zero bytes:
// three slots' .git/config among them (a start's refresh had just rewritten them), and git reads none ("bad config line
// 1"), so the next start stopped. Only such a config, empty or nothing but zero bytes, is rebuilt here, by the clone
// createSlot makes (--shared: no objects copied) into a throwaway folder next to the slot, whose config is what that clone
// wrote; refreshSlot then sets the main checkout's settings again. A config with any other content is left to git and the
// owner. -> the plain line to print and log, or null when the config is not such a file.
function repairSlotConfig(root, slot, git) {
  const file = path.join(slot, '.git', 'config');
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return null; // no config file: git's own message stands
  }
  if (buf.some((b) => b !== 0)) return null;
  const fresh = `${slot}.config-rebuild-${process.pid}-${Date.now()}`;
  try {
    git(path.dirname(slot), ['clone', '-q', '--local', '--shared', '--no-checkout', '--', root, fresh], { timeout: CLONE_TIMEOUT_MS });
    const part = `${file}.turbo-${process.pid}`;
    writeFileDurable(part, fs.readFileSync(path.join(fresh, '.git', 'config')));
    renameWithRetry(part, file);
  } finally {
    fs.rmSync(fresh, { recursive: true, force: true, maxRetries: 3 });
  }
  return `its git settings (.git/config) were ${buf.length ? `${buf.length} zero bytes` : 'empty'}, most likely cut short by a hard restart; rebuilt as its clone first wrote them`;
}

function createSlot(root, slot, k, { git, now, branch, files, config }) {
  ensureDir(path.dirname(slot));
  try {
    // No --local here: a clone of a path is a local one anyway (hard links), and only without the flag does git copy the
    // objects when a link cannot be made. With it, slots on another disk than the project failed ("Improper link").
    git(path.dirname(slot), ['clone', '-q', '--no-checkout', '--', root, slot], { timeout: CLONE_TIMEOUT_MS });
    copyGitConfig(root, slot, git);
    // D4: an empty index after --no-checkout would read as every file deleted
    git(slot, ['checkout', '-q', '-f', '--detach', `refs/remotes/origin/${branch}`]);
    writeSlotRecord(slot, { v: 1, k, path: slot, control: path.resolve(root), createdAt: now().toISOString(), copied: [], job: null });
    refreshSlot(root, slot, files, git, config);
  } catch (err) {
    // only what this call created: the directory did not exist before it
    fs.rmSync(slot, { recursive: true, force: true });
    throw err;
  }
}

// turbo-run lanes setup (spec §4): slots 1..max_lanes, each created when missing (clone, copies, settings, record) or
// refreshed when it is this project's, then trusted (§4.1). A directory in a slot's place that is not this project's
// slot is refused and never touched. Refusals of the whole setup come before any clone. Leftovers of earlier removes
// (lane-<k>.removing-<ts>) are deleted again first: swept.
export function setupSlots(root, config, deps = {}) {
  const git = gitOf(deps);
  const now = deps.now || (() => new Date());
  const lanes = lanesSettings(config?.lanes);
  if (lanes.mode !== 'slots') refuse('mode', 'lanes.mode is checkout: lanes work in this checkout, no slots');
  const top = git(root, ['rev-parse', '--show-toplevel']);
  if (dirKey(top) !== dirKey(root)) refuse('layout', `the project root ${root} is not the top of its git repository (${top}): a slot clones the whole repository`);
  const dir = slotsDir(root, config);
  if (inside(root, dir)) refuse('inside', `lanes.dir ${dir} lies inside the project: slots live outside it (empty lanes.dir: next to the project)`);
  if (git(root, ['ls-files', '--error-unmatch', '--', SETTINGS_LOCAL], { ok: true }) !== null) refuse('settings', `${SETTINGS_LOCAL} is tracked by git: turbo writes a slot's own copy of it, which would show as a change; untrack it (git rm --cached) and ignore it`);
  const files = checkedCopies(root, config, git);
  const branch = mainBranch(root, { git });
  const run = {};
  const trust = deps.trust || ((slot) => trustSlot(slot, { file: deps.claudeJson, write: deps.trustWrite ?? lanes.trust_write, run, lang: config?.lang, now }));
  const swept = sweepRemoving(root, config, deps);
  const slots = [];
  for (let k = 1; k <= maxLanes(config); k++) {
    const slot = slotPath(root, config, k);
    const exists = fs.existsSync(slot);
    const rec = exists ? readSlotRecord(slot) : null;
    if (exists && !(ours(rec, root) && rec.k === k)) {
      slots.push({ k, path: slot, action: 'refused', why: `${slot} exists and is not slot ${k} of this project: move it away, or set lanes.dir`, trust: null });
      continue;
    }
    // #01123: a config a hard restart zeroed is rebuilt first, told in one line (printed by start and lanes setup) and
    // logged (deps.log)
    const repaired = exists ? repairSlotConfig(root, slot, git) : null;
    if (repaired) deps.log?.(`lane-${k}: ${repaired}`);
    if (exists) refreshSlot(root, slot, files, git, config);
    else createSlot(root, slot, k, { git, now, branch, files, config });
    slots.push({ k, path: slot, action: exists ? 'kept' : 'created', why: null, trust: trust(slot), ...(repaired ? { repaired } : {}) });
  }
  return { dir, slots, backup: run.backup ?? null, swept };
}

export const JOB_KINDS = Object.freeze(['phase', 'prep', 'annotate']);
export const JOB_OUTCOMES = Object.freeze(['merged', 'failed', 'abandoned']);
const BRANCH_RE = /^turbo\/[A-Za-z0-9._-]+$/;

// D6: the branch of a job: turbo/p<N>, turbo/prep-<N>, turbo/annotate.
export function jobBranch(job) {
  if (job.kind === 'phase') return `turbo/p${job.phase}`;
  if (job.kind === 'prep') return `turbo/prep-${job.phase}`;
  return 'turbo/annotate';
}

function checkJob(job) {
  if (!isObj(job) || !JOB_KINDS.includes(job.kind)) throw new Error(`job.kind must be one of ${JOB_KINDS.join(', ')}`);
  const phase = job.phase === undefined || job.phase === null ? null : String(job.phase);
  if (job.kind !== 'annotate' && !/^[A-Za-z0-9._-]+$/.test(phase ?? '')) throw new Error(`a ${job.kind} job needs a phase id`);
  const branch = job.branch ?? jobBranch({ ...job, phase });
  if (!BRANCH_RE.test(branch) || branch.includes('..') || branch.endsWith('.lock')) throw new Error(`job.branch must be turbo/<name> (letters, digits, . _ -), not ${branch}`);
  return { kind: job.kind, phase, branch };
}

// A slot given as its number, its path or a Slot: always looked up again at its place for this project, so a path
// never leads turbo elsewhere.
function slotK(slot) {
  const k = typeof slot === 'number' ? slot : slot?.k ?? Number(SLOT_RE.exec(path.basename(String(slot)))?.[1]);
  if (!Number.isInteger(k) || k < 1) throw new Error(`not a slot: ${String(slot?.path ?? slot)}`);
  return k;
}

// D10: the lockfiles of npm, pnpm and yarn and their install commands, first match per directory.
export const LOCKFILES = Object.freeze([
  ['package-lock.json', 'npm ci'],
  ['npm-shrinkwrap.json', 'npm ci'],
  ['pnpm-lock.yaml', 'pnpm install --frozen-lockfile'],
  ['yarn.lock', 'yarn install --immutable'],
]);
export const INSTALL_TIMEOUT_MS = 30 * 60 * 1000;
export const depsFile = (slot) => path.join(slot, '.git', 'turbo-deps.json');
const isLink = (p) => {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

// v0.11.5: what of a directory's package.json an install depends on: its dependency fields, so a scripts or version
// edit installs nothing; the whole text when it does not parse; '' without one.
const MANIFEST_DEPS = Object.freeze(['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies', 'overrides', 'resolutions', 'workspaces', 'pnpm']);
function manifestDeps(cwd) {
  let text;
  try {
    text = fs.readFileSync(path.join(cwd, 'package.json'), 'utf8');
  } catch {
    return '';
  }
  try {
    const j = JSON.parse(text.replace(/^﻿/, ''));
    return JSON.stringify(MANIFEST_DEPS.map((k) => [k, isObj(j) ? j[k] ?? null : null]));
  } catch {
    return text;
  }
}

// v0.13.2 (seen live: a builder ran `npm ci` in its worktree, whose node_modules is a link to the slot's; npm emptied the
// folder behind the link, and since the lockfile was the recorded one nothing installed it again: 427 tests red on «Cannot
// find module» for the rest of the phase): what an install leaves in node_modules to know it by, the package manager's own
// file, '*' for any other content, null for none (an install that makes no node_modules).
const INSTALL_MARKS = Object.freeze(['.package-lock.json', '.modules.yaml', '.yarn-state.yml', '.yarn-integrity']);
function installMark(cwd) {
  let names;
  try {
    names = fs.readdirSync(path.join(cwd, 'node_modules'));
  } catch {
    return null;
  }
  return INSTALL_MARKS.find((m) => names.includes(m)) ?? (names.length ? '*' : null);
}
const packagesGone = (cwd, mark) => Boolean(mark) && (mark === '*' ? installMark(cwd) === null : !fs.existsSync(path.join(cwd, 'node_modules', mark)));

// For each directory of test.full: its lockfile, the install command (lanes.install or by the lockfile), the hash of
// both and of package.json's dependency fields (v0.11.5: a dependency change the lockfile does not show installs too),
// and whether the slot's last install had that hash. gone: it had, but what it installed is no longer there.
export function depsPlan(slot, config) {
  const lanes = lanesSettings(config?.lanes);
  const saved = readJson(depsFile(slot), null);
  const entries = isObj(saved?.entries) ? saved.entries : {};
  return fullEntries(config?.test?.full, slot).map(({ dir }) => {
    const cwd = dir ? path.join(slot, ...dir.split('/')) : slot;
    const found = LOCKFILES.find(([f]) => fs.existsSync(path.join(cwd, f)));
    if (!found) return { dir, cwd, lockfile: null, command: null, sha256: null, action: 'none' };
    const [lockfile, auto] = found;
    const command = lanes.install || auto;
    const sha256 = createHash('sha256').update(fs.readFileSync(path.join(cwd, lockfile))).update('\0').update(command).update('\0').update(manifestDeps(cwd)).digest('hex');
    const same = entries[dir]?.sha256 === sha256;
    const gone = same && packagesGone(cwd, entries[dir].mark);
    return { dir, cwd, lockfile, command, sha256, action: same && !gone ? 'unchanged' : 'install', ...(gone ? { gone } : {}) };
  });
}

// The bash an install runs through (lib/which.mjs resolveBash, outside the slot). On Windows Git Bash: WSL's launcher
// would run the command in Linux against a Windows node_modules, so a machine with no other bash is refused; null
// without any. Elsewhere: bash from PATH.
export function installBash({ env = process.env, platform = process.platform, cwd, exists } = {}) {
  const { bash, wsl } = resolveBash({ env, platform, exclude: cwd ? [cwd] : [], ...(exists ? { exists } : {}) });
  return { bash, refused: wsl ? wslOnly(wsl) : null };
}

// The install command through bash -c, as test.full runs (GSD runs commands that way; on Windows Git Bash, never WSL's
// bash); the system shell without bash.
export function runInstall(command, { cwd, timeout = INSTALL_TIMEOUT_MS, env = outsideEnv(), platform = process.platform, exists } = {}) {
  const opts = { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 };
  const { bash, refused } = installBash({ env, platform, cwd, exists });
  if (refused) return { code: 1, tail: refused };
  let r = bash ? spawnSync(bash, ['-c', command], opts) : { error: { code: 'ENOENT' } };
  if (r.error?.code === 'ENOENT') r = spawnSync(command, { ...opts, shell: true });
  if (r.error) return { code: 1, tail: r.error.code || errLine(r.error) };
  const tail = maskSecrets(String(r.stderr || r.stdout || '').trim().split(/\r?\n/).slice(-3).join(' ')).slice(-300);
  return { code: r.status ?? 1, tail };
}

export function checkLink(cwd) {
  const nm = path.join(cwd, 'node_modules');
  if (isLink(nm)) refuse('link', `${nm} is a link: node_modules is a link; a slot installs its own dependencies, never another checkout's (remove the link, not its target); nothing was changed`);
}

// One directory's install is done: its record in the slot's turbo-deps.json (ensureDeps here, the background host in
// lib/install-host.mjs; one of them at a time per slot).
export function recordDeps(slot, p, at) {
  const saved = readJson(depsFile(slot), null);
  const entries = isObj(saved?.entries) ? { ...saved.entries } : {};
  entries[p.dir] = { lockfile: p.lockfile, sha256: p.sha256, command: p.command, at, mark: installMark(p.cwd) };
  writeJsonAtomic(depsFile(slot), { v: 1, entries });
}

// spec §4: install only where the lockfile (or the command) changed since the slot's last install. A failure refuses
// the job and leaves that directory's record as it was; a node_modules that is a link refuses before anything runs.
// installs yields each command and takes its { code, tail }: run at once here, awaited in ensureDepsAsync.
function* installs(slot, config, now = () => new Date()) {
  const plan = depsPlan(slot, config);
  for (const p of plan) {
    if (p.action !== 'install') continue;
    checkLink(p.cwd);
    const r = yield p;
    if (r.code !== 0) refuse('install', `${p.command} in ${p.dir || 'the project root'} of ${slot} failed (exit ${r.code})${r.tail ? `: ${r.tail}` : ''}`);
    recordDeps(slot, p, now().toISOString());
  }
  return plan.map(({ dir, lockfile, command, action }) => ({ dir, lockfile, command, action: action === 'install' ? 'installed' : action }));
}
export function ensureDeps(slot, config, { run = runInstall, now } = {}) {
  const it = installs(slot, config, now);
  let step = it.next();
  while (!step.done) step = it.next(run(step.value.command, { cwd: step.value.cwd }));
  return step.value;
}
// v0.13.2: the same for a process that has more to do meanwhile (a build: its heartbeat, its sessions). run: async
// (command, { cwd }) -> { code, tail }, lib/install-host.mjs runInstallTree.
export async function ensureDepsAsync(slot, config, { run, now } = {}) {
  const it = installs(slot, config, now);
  let step = it.next();
  while (!step.done) step = it.next(await run(step.value.command, { cwd: step.value.cwd }));
  return step.value;
}

// Work in a slot the main branch lacks (after a fetch): every local branch with commits origin/<branch> does not have.
// Prepare and remove refuse it (code unmerged): a failed or abandoned job's commits are never reset or deleted.
function unmergedWork(s, branch, git) {
  return (git(s, ['for-each-ref', '--format=%(refname:short)', '--no-merged', `refs/remotes/origin/${branch}`, 'refs/heads']) || '').split(/\r?\n/).filter(Boolean);
}

// v0.11.5: the build path's salvage branches, turbo-salvage/<slice>-<UTC> (lib/build.mjs parkSlice, lib/build-queue.mjs
// reconcile) and turbo-salvage/fix-<slice>-<UTC> (setFixAside), with -2, -3 … when taken: the phase of the slice id
// (lib/exec-graph.mjs planIdOf, <phase>-<plan>), normalized; null for any other name.
const SALVAGE_RE = /^turbo-salvage\/(?:fix-)?(\d+[A-Za-z]?(?:\.\d+)*)-\d+[A-Za-z]?-\d{8}T\d{6}Z(?:-\d+)?$/;
export function salvagePhase(branch) {
  const m = SALVAGE_RE.exec(String(branch));
  return m ? normalizePhaseId(m[1]) : null;
}

// v0.11.5 (seen live 2026-12-03): the salvage branches of phases whose merge is over (done) leave the slot: per phase
// one bundle of their commits the main branch lacks, <run dir>/salvage/p<N>-slot<k>-<UTC>.bundle, checked (git bundle
// verify, and every branch at its tip in list-heads) before any branch is deleted. Called only when nothing else
// blocks. Throws when a bundle does not check out: no branch is deleted then. -> [{ phase, bundle, branches }]
function bundleSalvage(root, s, k, byPhase, base, git, now) {
  const dir = path.join(runDir(root), 'salvage');
  ensureDir(dir);
  const stamp = now().toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '');
  const out = [];
  for (const [phase, branches] of byPhase) {
    const bundle = path.join(dir, `p${phase}-slot${k}-${stamp}.bundle`);
    const tips = branches.map((b) => git(s, ['rev-parse', '--verify', '-q', `refs/heads/${b}^{commit}`]));
    git(s, ['bundle', 'create', '-q', bundle, ...branches.map((b) => `refs/heads/${b}`), '--not', base]);
    git(s, ['bundle', 'verify', '-q', bundle]);
    const heads = new Set(git(s, ['bundle', 'list-heads', bundle]).split(/\r?\n/).filter(Boolean));
    const missing = branches.filter((b, i) => !heads.has(`${tips[i]} refs/heads/${b}`));
    if (missing.length) throw new Error(`the bundle ${bundle} does not hold ${missing.join(', ')} at their tips`);
    out.push({ phase, bundle, branches, tips });
  }
  // every bundle checked first; then each branch is deleted only while it still points where its bundle has it
  for (const o of out) o.branches.forEach((b, i) => git(s, ['update-ref', '-d', `refs/heads/${b}`, o.tips[i]]));
  return out.map(({ phase, bundle, branches }) => ({ phase, bundle, branches }));
}

// #40 (turbo 0.11.10): a prep job the usage limit cut short ended failed with its CONTEXT.md committed on its branch, and
// that branch kept every later job out of the slot for good. The slot's last job, when it was a prep or annotate job that
// ended failed and its branch is among the unmerged ones: { branch, kind, phase, tip } when every path its commits touch
// (each commit main lacks; a merge against each parent) is one the job may change (jobAllowed(job), lib/prep.mjs
// asideAllowed: since v0.11.24 a prep's also include .planning/STATE.md, which GSD's discuss commits), { branch, kind,
// outside } when not, else null. Reads only.
const KEPT_NS = 'refs/turbo/kept';
function keptAside(s, job, unmerged, base, jobAllowed, git) {
  if (!job || (job.kind !== 'prep' && job.kind !== 'annotate') || job.state !== 'done' || job.outcome !== 'failed' || !unmerged.includes(job.branch)) return null;
  const tip = git(s, ['rev-parse', '--verify', '-q', `refs/heads/${job.branch}^{commit}`]);
  const allowed = jobAllowed({ kind: job.kind, phase: job.phase ?? null });
  const touched = [...new Set(zList(git(s, ['-c', 'core.quotePath=false', 'log', '-m', '--no-renames', '--name-only', '--format=', '-z', tip, '--not', base])).map((p) => p.replace(/^\n+/, '')))];
  const outside = touched.filter((p) => !allowed(p));
  return outside.length ? { branch: job.branch, kind: job.kind, outside } : { branch: job.branch, kind: job.kind, phase: job.phase ?? null, tip };
}

// #40: the commits keptAside found go under refs/turbo/kept/<prep-N|annotate>-<UTC> (-2, -3 … when taken), a ref git gc
// keeps and no branch check counts; checked before anything else changes. -> { ref, branch, job, tip }
function keepAside(s, aside, now, git) {
  const stamp = now().toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '');
  const job = aside.kind === 'annotate' ? 'annotate' : `prep-${aside.phase}`;
  let ref = `${KEPT_NS}/${job}-${stamp}`;
  for (let i = 2; git(s, ['rev-parse', '--verify', '-q', ref], { ok: true }) !== null; i++) ref = `${KEPT_NS}/${job}-${stamp}-${i}`;
  git(s, ['update-ref', ref, aside.tip, '']);
  if (git(s, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]) !== aside.tip) refuse('git', `${ref} in ${s} does not point at ${aside.tip}; look at ${s}`);
  return { ref, branch: aside.branch, job, tip: aside.tip };
}

// git that fails as SlotRefused git: the caller of prepare or remove gets one kind of error for every refusal.
const refusingGit = (git, k, s) => (dir, args, o) => {
  try {
    return git(dir, args, o);
  } catch (err) {
    return refuse('git', `slot ${k}: ${errLine(err)}; look at ${s}`);
  }
};

// spec §4 Подготовка к задаче: fetch the main checkout, a fresh turbo/<job> branch at its main branch, git clean of
// everything but the copies and node_modules, the copies and settings again, the dependencies, then the job record.
// Only a free slot (D12). Every refusal up to the fetch and the unmerged check changes nothing: the state checks, a
// node_modules link in any directory of test.full (link), the copies, git (git). Later a git failure (git) or a failed
// install (install) leaves the slot on the new branch, cleaned, with no job recorded: it stays free, its record names
// the last job, and the next prepare starts over.
// v0.10.2: with deps.background (the supervisor's) an install the slot needs runs off the caller's loop: refused at
// once when the same lockfile failed lately (deps.failedInstall), else started by deps.background({ k, slot, job,
// plan }) -> { pid }; the result then carries installing: { pid, dirs } and no job is recorded. The caller prepares the
// slot again once the install is done: the dependencies are then unchanged and the job is recorded.
export function prepareSlot(root, slot, job, deps = {}) {
  const git = gitOf(deps);
  const now = deps.now || (() => new Date());
  const config = deps.config || loadConfig(root);
  if (lanesSettings(config.lanes).mode !== 'slots') refuse('mode', 'lanes.mode is checkout: lanes work in this checkout, no slots');
  const j = checkJob(job);
  const k = slotK(slot);
  const s = slotPath(root, config, k);
  let info;
  try {
    info = slotInfo(root, k, s, git, deps);
  } catch (err) {
    info = { k, path: s, state: 'broken', why: errLine(err) };
  }
  const blocked = slotBlock(info);
  if (blocked) refuse(...blocked);
  for (const { dir } of fullEntries(config?.test?.full, s)) checkLink(dir ? path.join(s, ...dir.split('/')) : s);
  const g = refusingGit(git, k, s);
  const files = checkedCopies(root, config, g);
  const branch = mainBranch(root, { git: g });
  const prev = g(s, ['symbolic-ref', '-q', '--short', 'HEAD'], { ok: true });
  g(s, ['fetch', '-q', '--prune', 'origin']);
  const sha = g(s, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${branch}^{commit}`]);
  if (info.left) commitLeft(s, info.record.job, info.left, g);
  const unmerged = unmergedWork(s, branch, g);
  // v0.11.5: deps.salvageDone(phase) says the phase's merge is over; its salvage branches are bundled when they are all
  // that blocks
  const done = new Map();
  if (unmerged.length && deps.salvageDone) {
    const asked = new Map(); // once per phase: the answer may read GSD's phase list
    for (const b of unmerged) {
      const phase = salvagePhase(b);
      if (phase !== null && !asked.has(phase)) asked.set(phase, deps.salvageDone(phase) === true);
      if (phase !== null && asked.get(phase)) done.set(phase, [...(done.get(phase) ?? []), b]);
    }
  }
  // #40: deps.jobAllowed(job) -> the paths a failed job's commits may touch (lib/prep.mjs asideAllowed); a failed prep or
  // annotate job's work within them is kept aside
  const aside = deps.jobAllowed ? keptAside(s, info.record.job, unmerged, `refs/remotes/origin/${branch}`, deps.jobAllowed, g) : null;
  const held = unmerged.filter((b) => !done.get(salvagePhase(b))?.includes(b) && !(aside?.tip && b === aside.branch));
  const notKept = aside?.outside ? `; ${aside.branch} was not kept aside: its commits touch ${aside.outside.slice(0, 5).join(', ')}${aside.outside.length > 5 ? ` (+${aside.outside.length - 5})` : ''}, outside what a${aside.kind === 'annotate' ? 'n' : ''} ${aside.kind} job may change` : '';
  if (held.length) refuse('unmerged', `slot ${k} has branches with commits ${branch} does not have (${unmerged.join(', ')}): nothing was changed; merge their work, or when it is not needed delete them in ${s} (git branch -D <branch>)${notKept}`);
  let salvaged = [];
  if (done.size) {
    try {
      salvaged = bundleSalvage(root, s, k, [...done].map(([p, list]) => [p, list.sort()]), `refs/remotes/origin/${branch}`, git, now);
    } catch (err) {
      refuse('unmerged', `slot ${k} has salvage branches of a merged phase (${unmerged.join(', ')}), and their bundle failed (${errLine(err)}): nothing of them was deleted; look at ${s}`);
    }
  }
  // #40: under its kept ref first; the branch goes only once HEAD has left it, and only while it still points there
  const kept = aside?.tip ? keepAside(s, aside, now, g) : null;
  const rest = () => {
    const keep = ['-e', 'node_modules', ...[SETTINGS_LOCAL, ...(info.record.copied || [])].flatMap((f) => ['-e', ignoreLine(f)])];
    g(s, ['clean', '-q', '-f', '-d', '-x', ...keep]);
    g(s, ['checkout', '-q', '--no-track', '-B', j.branch, `refs/remotes/origin/${branch}`]);
    g(s, ['clean', '-q', '-f', '-d', '-x', ...keep]);
    if (kept && kept.branch !== j.branch) g(s, ['update-ref', '-d', `refs/heads/${kept.branch}`, kept.tip]);
    if (prev && prev !== j.branch && prev.startsWith('turbo/')) {
      try {
        g(s, ['branch', '-q', '-d', prev], { ok: true });
      } catch (err) {
        deps.log?.(`slot ${k}: the old branch ${prev} was kept (${errLine(err)})`);
      }
    }
    refreshSlot(root, s, files, g, config);
    if (deps.background) {
      const need = depsPlan(s, config).filter((p) => p.action === 'install');
      if (need.length) {
        for (const p of need) checkLink(p.cwd);
        const failed = deps.failedInstall?.(need.map((p) => p.sha256));
        if (failed) refuse('install', `${failed.command} in ${failed.dir || 'the project root'} failed in slot ${failed.k}${failed.at ? ` at ${failed.at}` : ''} (${failed.tail || `exit ${failed.code}`}); turbo does not run it again for the same lockfile until turbo-run start or resume`);
        const { pid } = deps.background({ k, slot: s, job: j, plan: need });
        return { k, path: s, branch: j.branch, base: { branch, sha }, installing: { pid, dirs: need.map((p) => p.dir) }, deps: need.map(({ dir, lockfile, command }) => ({ dir, lockfile, command, action: 'installing' })), record: readSlotRecord(s), salvaged, kept };
      }
    }
    const installed = ensureDeps(s, config, { run: deps.run, now });
    const record = {
      ...readSlotRecord(s),
      job: { kind: j.kind, phase: j.phase, branch: j.branch, base: { branch, sha }, state: 'active', startedAt: now().toISOString(), endedAt: null, outcome: null },
    };
    writeSlotRecord(s, record);
    // a finished background install is spent once the job is recorded; a failed one stays (the owner's start clears it)
    if (readInstall(s)?.state === 'done') removeInstall(s);
    return { k, path: s, branch: j.branch, base: { branch, sha }, deps: installed, record, salvaged, kept };
  };
  // #40: a refusal after the keep still carries the kept ref (err.kept), so the supervisor names it once
  try {
    return rest();
  } catch (err) {
    if (kept && err && typeof err === 'object') err.kept = kept;
    throw err;
  }
}

// The job of the slot is over (L2 after the merge and green CI, L1 when a lane fails or is abandoned). The slot keeps
// its branch and files until its next prepare. job ({ kind, phase }, v0.13.2): the job that ended; a slot that holds
// another one by now is left as it is (a second release of the first would end the work of the second).
export function releaseSlot(root, slot, { outcome = 'merged', now = () => new Date(), config, job = null } = {}) {
  if (!JOB_OUTCOMES.includes(outcome)) throw new Error(`outcome must be one of ${JOB_OUTCOMES.join(', ')}`);
  const k = slotK(slot);
  const s = slotPath(root, config ?? loadConfig(root), k);
  const rec = readSlotRecord(s);
  if (!ours(rec, root) || rec.k !== k) refuse('foreign', `${s} is not slot ${k} of this project`);
  if (!rec.job || rec.job.state === 'done') return rec;
  if (job && (rec.job.kind !== job.kind || (rec.job.phase ?? null) !== (job.phase == null ? null : String(job.phase)))) return rec;
  const next = { ...rec, job: { ...rec.job, state: 'done', endedAt: now().toISOString(), outcome } };
  writeSlotRecord(s, next);
  return next;
}

// Seen live 2026-12-02 (a phase closed outside turbo kept its slot's job active for good, and the slot was
// never offered again): the job of a finished phase ends. Merged when its branch is in the main checkout's base branch
// and the slot's tree is clean (nothing of it is lost when the next prepare cleans the slot), else abandoned (its
// leftovers keep the slot for the owner; its commits stay, and prepare refuses them as before). -> { k, outcome }, or
// null when no slot holds an active phase job of this phase.
export function releasePhaseDone(root, phase, { config, ...deps } = {}) {
  const cfg = config ?? loadConfig(root);
  const held = slotForPhase(root, cfg, phase);
  if (!held) return null;
  const git = gitOf(deps);
  const job = held.record.job;
  let outcome = 'abandoned';
  try {
    const tip = git(held.path, ['rev-parse', '--verify', '-q', `refs/heads/${job.branch}^{commit}`], { ok: true });
    // exit 1: not in it; a commit the main checkout does not have fails, and stays abandoned
    const inMain = tip && job.base?.branch && git(root, ['merge-base', '--is-ancestor', tip, `refs/heads/${job.base.branch}`], { ok: true }) !== null;
    // an untracked file may be work never committed: a merged job's would go with the next prepare's clean
    if (inMain && !git(held.path, ['status', '--porcelain', '--untracked-files=normal'])) outcome = 'merged';
  } catch { /* not found in the main checkout: abandoned */ }
  releaseSlot(root, held.k, { outcome, config: cfg, ...(deps.now ? { now: deps.now } : {}) });
  return { k: held.k, outcome };
}

// The slot whose active job is this phase's (kind phase by default; prep, or annotate with phase null). Records only:
// no git call.
export function slotForPhase(root, config, phase, { kind = 'phase' } = {}) {
  const want = phase === null || phase === undefined ? null : String(phase);
  for (const k of slotNumbers(root, config)) {
    const p = slotPath(root, config, k);
    const rec = readSlotRecord(p);
    if (ours(rec, root) && rec.k === k && rec.job?.state === 'active' && rec.job.kind === kind && (rec.job.phase ?? null) === want) return { k, path: p, record: rec };
  }
  return null;
}

// spec §5 p.4: the first slot that is free and that Claude Code trusts, or null.
export function freeSlot(root, config, deps = {}) {
  return listSlots(root, config, deps).find((s) => s.state === 'free' && trustState(s.path, { file: deps.claudeJson, platform: deps.platform }) === 'trusted') ?? null;
}

function removeLink(p) {
  try {
    fs.unlinkSync(p);
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'EISDIR') fs.rmdirSync(p);
    else throw err;
  }
}

// Links inside a slot that lead outside it (a junction into another checkout's node_modules, say) are removed first,
// as links: the recursive delete never reaches what they point to.
export function unlinkOutsideLinks(dir) {
  const base = fs.realpathSync.native(dir);
  const within = (p) => {
    const r = path.relative(base, p);
    return r === '' || (!r.startsWith('..') && !path.isAbsolute(r));
  };
  const walk = (d) => {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) {
        let target = null;
        try {
          target = fs.realpathSync.native(p);
        } catch {
          // a dangling link goes too
        }
        if (target === null || !within(target)) removeLink(p);
      } else if (e.isDirectory()) {
        walk(p);
      }
    }
  };
  walk(dir);
}

// A slot on its way out: removeSlot renames lane-<k> to lane-<k>.removing-<ms> before it deletes anything, so a
// delete Windows stops halfway never leaves a lane-<k> without its record (a "foreign" directory turbo would refuse).
export const REMOVING_RE = /^lane-([1-9]\d*)\.removing-\d+(?:-\d+)?$/;
const rmTree = (p) => fs.rmSync(p, { recursive: true, force: true, maxRetries: 3 });

function deleteTree(dir, rm) {
  unlinkOutsideLinks(dir);
  rm(dir);
}

// The leftovers of earlier removes, deleted again (lanes setup and lanes remove call it): { removed, kept } paths,
// kept with the reason it failed again. listSlots never counts them as slots.
export function sweepRemoving(root, config, deps = {}) {
  const rm = deps.rm || rmTree;
  const dir = slotsDir(root, config);
  const out = { removed: [], kept: [] };
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return out; // no slots directory yet
  }
  for (const n of names.filter((x) => REMOVING_RE.test(x)).sort()) {
    const p = path.join(dir, n);
    try {
      deleteTree(p, rm);
      out.removed.push(p);
    } catch (err) {
      out.kept.push({ path: p, why: err?.code || errLine(err) });
    }
  }
  return out;
}

// turbo-run lanes remove (spec §4): only a free slot without work the main branch lacks (a branch of any name, a
// stash, a detached HEAD commit). The slot is renamed aside first (a held file refuses it, code held, nothing
// changed), then its trust goes (§4.1 rules), then its outside links and the directory; a delete that stops halfway
// leaves the renamed directory as leftover, deleted again by the next lanes setup or remove.
export function removeSlot(root, config, k, deps = {}) {
  const now = deps.now || (() => new Date());
  const s = slotPath(root, config, k);
  const git = refusingGit(gitOf(deps), k, s);
  const info = slotInfo(root, k, s, git);
  if (info.state === 'missing') return { k, path: s, removed: false, why: 'missing', untrust: null, leftover: null };
  if (info.state === 'foreign') refuse('foreign', `${s} is not slot ${k} of this project: turbo never deletes it`);
  if (info.state === 'busy') refuse('busy', `slot ${k} holds ${describeJob(info.record.job)}: release it first`);
  if (info.state !== 'free') refuse('dirty', `slot ${k} has changes (${info.dirty.slice(0, 10).join('; ')}): nothing was removed; look at ${s}`);
  const branch = mainBranch(root, { git });
  git(s, ['fetch', '-q', '--prune', 'origin']);
  const unmerged = unmergedWork(s, branch, git);
  const stashes = (git(s, ['stash', 'list']) || '').split(/\r?\n/).filter(Boolean).length;
  if (stashes) unmerged.push(`${stashes} stash ${stashes === 1 ? 'entry' : 'entries'} (git stash list)`);
  const detached = git(s, ['symbolic-ref', '-q', 'HEAD'], { ok: true }) === null;
  if (detached && git(s, ['merge-base', '--is-ancestor', 'HEAD', `refs/remotes/origin/${branch}`], { ok: true }) === null) unmerged.push('a detached HEAD commit');
  // #40: the work of failed prep and annotate jobs a prepare kept aside
  const kept = (git(s, ['for-each-ref', '--format=%(refname)', '--no-merged', `refs/remotes/origin/${branch}`, KEPT_NS]) || '').split(/\r?\n/).filter(Boolean);
  unmerged.push(...kept);
  if (unmerged.length) refuse('unmerged', `slot ${k} has work ${branch} does not have (${unmerged.join(', ')}): nothing was removed; when it is not needed, delete it in ${s} (git branch -D <branch>, git stash drop, git checkout --detach origin/${branch}${kept.length ? `, git update-ref -d ${KEPT_NS}/<name>` : ''})`);
  let aside = `${s}.removing-${now().getTime()}`;
  for (let i = 1; fs.existsSync(aside); i++) aside = `${s}.removing-${now().getTime()}-${i}`;
  try {
    (deps.rename || fs.renameSync)(s, aside);
  } catch (err) {
    refuse('held', `slot ${k} cannot be moved aside for removal (${err?.code || errLine(err)}): a program holds a file in it; nothing was removed; close it and run turbo-run lanes remove ${k} again`);
  }
  const lanes = lanesSettings(config?.lanes);
  // deps.trustRun: the command's run, so the command makes one backup of .claude.json (lib/cli-lanes.mjs remove)
  const untrust = (deps.untrust || ((p) => untrustSlot(p, { file: deps.claudeJson, write: deps.trustWrite ?? lanes.trust_write, now: deps.now, run: deps.trustRun })))(s);
  let leftover = null;
  try {
    deleteTree(aside, deps.rm || rmTree);
  } catch {
    leftover = aside;
  }
  return { k, path: s, removed: true, why: null, untrust, leftover };
}
