import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fullEntries } from './config.mjs';
import { LOCKFILES, copyPlan, depsFile } from './slots.mjs';
import { sessionFreeEnv } from './claude.mjs';
import { readJson, writeJsonAtomic } from './fsx.mjs';

// The green full runs of test.full, each by the code it ran on and what it ran with, so that the build path does not run
// the same tests on the same code again (lib/build.mjs): the phase base's run is the last phase's full run at its close
// (six phase pairs of six in one project had the same code there; the base run took ten minutes each time), and the full
// run at the close is the one of the tests step while the main branch brought no code. A run stands for another only when
// nothing it depends on differs: the code (codeTree: every path git holds and its content, the project's .planning/ left
// out: turbo and GSD write there all the time, and the caller looks at the tests that read it), and runConditions. Any
// doubt is an answer of no: the tests run.
export const GREEN_RUN_MAX_AGE_MS = 24 * 3600000; // a test that reads the clock, a service that changed since
const KEEP = 10;
const fileOf = (dir) => path.join(dir, 'green-runs.json');
const LOCK_NAMES = [...LOCKFILES.map(([f]) => f), 'bun.lock', 'bun.lockb', 'node_modules/.package-lock.json']; // the last: what npm really installed
// what a shell says of itself
const SHELL_VARS = new Set(['_', 'PWD', 'OLDPWD', 'SHLVL', 'NODE_TEST_CONTEXT']);

const git = (root, args) => String(execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 120000, maxBuffer: 256 * 1024 * 1024 }));
const sha256 = (x) => createHash('sha256').update(x).digest('hex');
const digest = (x) => sha256(JSON.stringify(x));
const shaOf = (file) => {
  try {
    return sha256(fs.readFileSync(file));
  } catch {
    return null; // none
  }
};
// the project's planning files as git names them, from the top of the repository
const planningOf = (root) => `${git(root, ['rev-parse', '--show-prefix']).trim()}.planning/`;

// The code of a commit as one hash. Throws when this repository does not hold the commit.
export function codeTree(root, rev) {
  const own = planningOf(root);
  const rows = git(root, ['ls-tree', '-r', '-z', '--full-tree', rev]).split('\0').filter((l) => l && !l.slice(l.indexOf('\t') + 1).startsWith(own));
  return sha256(rows.join('\0'));
}

// The files outside .planning/ that are changed or untracked in this checkout.
export function strayCode(root) {
  const own = planningOf(root);
  return git(root, ['status', '--porcelain', '-z', '--untracked-files=all', '--no-renames']).split('\0').filter((l) => l.length > 3).map((l) => l.slice(3)).filter((n) => !n.startsWith(own));
}

// What a test run in this checkout runs on now. -> { commit, tree } | null: with stray code no commit says what it runs on
export function codeNow(root) {
  if (strayCode(root).length) return null;
  return { commit: git(root, ['rev-parse', 'HEAD']).trim(), tree: codeTree(root, 'HEAD') };
}

// What a full run depends on besides the code, each part as a hash (a value of the environment is never written): this
// machine and its Node; the test settings and lanes.env, lanes.preflight, lanes.install; the lockfiles on disk and what
// was last installed from them; the lanes.copy files; the environment. lanes.env is taken with its {slot} as it stands:
// every checkout fills in its own.
export function runConditions(root, config, { env = process.env } = {}) {
  const lanes = config?.lanes ?? {};
  const installed = readJson(depsFile(root), null)?.entries ?? {};
  const at = (rel) => path.join(root, ...rel.split('/'));
  return {
    machine: digest([os.hostname(), process.platform, process.arch, process.version]),
    'test settings': digest([config?.test ?? null, lanes.env ?? null, lanes.preflight ?? null, lanes.install ?? null]),
    packages: digest(fullEntries(config?.test?.full, root).map(({ dir }) => [dir, installed[dir]?.sha256 ?? null, ...LOCK_NAMES.map((f) => shaOf(at(dir ? `${dir}/${f}` : f)))])),
    'copied files': digest(copyPlan(root, config).files.map((f) => [f, shaOf(at(f))])),
    environment: digest(Object.entries(sessionFreeEnv(env)).filter(([k]) => !SHELL_VARS.has(k)).sort(([a], [b]) => (a < b ? -1 : 1))),
  };
}

const read = (dir) => {
  const runs = readJson(fileOf(dir), null)?.runs;
  return Array.isArray(runs) ? runs.filter((r) => r && typeof r.tree === 'string' && typeof r.commit === 'string') : [];
};
// rec: { tree, commit, conditions, phase, step, log, at }. One record a tree: the newest.
export function keepGreenRun(dir, rec) {
  writeJsonAtomic(fileOf(dir), { v: 1, runs: [rec, ...read(dir).filter((r) => r.tree !== rec.tree)].slice(0, KEEP) });
}
// A red run of the same code: what was green there once stands for nothing any more.
export function dropGreenRun(dir, tree) {
  const runs = read(dir);
  if (runs.some((r) => r.tree === tree)) writeJsonAtomic(fileOf(dir), { v: 1, runs: runs.filter((r) => r.tree !== tree) });
}

// The green full run that stands for a run on this code with these conditions. -> { run: the record | null, why: null
// (no run of this code) | why the one there does not stand for it }
export function greenRunOf(dir, { tree, conditions, now = new Date() }) {
  const run = read(dir).find((r) => r.tree === tree);
  if (!run) return { run: null, why: null };
  const other = Object.keys({ ...conditions, ...run.conditions }).filter((k) => run.conditions?.[k] !== conditions[k]);
  if (other.length) return { run: null, why: `other ${other.join(', other ')}` };
  const age = now.getTime() - Date.parse(run.at);
  if (!(age >= 0 && age <= GREEN_RUN_MAX_AGE_MS)) return { run: null, why: 'it is more than a day old' };
  return { run, why: null };
}

// The project's planning files that differ between a commit and this checkout as it stands (or the commit `to`), from the
// project's root. Throws when this repository does not hold a commit.
export function planningSince(root, from, to = null) {
  const list = (args) => git(root, ['-c', 'core.quotePath=false', ...args]).split('\0').filter(Boolean);
  const changed = list(['diff', '--name-only', '--relative', '--no-renames', '-z', from, ...(to ? [to] : []), '--', '.planning']);
  return [...new Set([...changed, ...(to ? [] : list(['ls-files', '-z', '--others', '--exclude-standard', '--', '.planning']))])];
}
