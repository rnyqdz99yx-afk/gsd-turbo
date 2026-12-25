import fs from 'node:fs';
import path from 'node:path';
import { ofTheSessions, withSessionEnv } from './config.mjs';
import { ensureDir, jsonInForm } from './fsx.mjs';
import { GATE_KEYS } from './gates.mjs';
import { JOURNAL_FILES, dirKey, runDir } from './paths.mjs';

// v0.13.3: what of turbo's own files a phase's branch never brings into the main branch. The owner's answers and turbo's
// settings are read from the files git tracks, and a phase's branch was merged whole: a branch that had changed them (a
// mistake of a session, a text it read somewhere) changed for every later phase what the owner had said and allowed,
// without a word. Nothing honest reaches them that way: every answer, whoever gives it and wherever it is given, is
// written in the main checkout (lib/paths.mjs stateRoot), and so are the settings. So the main branch's copy always
// stands, the log and the owner are told what the branch had, and the phase goes on: nothing to refuse, nothing lost
// (the branch's own commit keeps its version, `git show <commit>:<file>`).
// Which files: all of .planning/turbo/, whatever turbo comes to keep there, but for the one file a phase does commit on
// its branch (lib/gates.mjs gatesRel, its own). Looked through one by one for 0.13.3: answers/ (the owner's word); config.json
// (the settings of the code pass, CODE_KEYS); adopt.json and adopt/ (what the owner decided at the set-up); lanes.json (which
// phases may run at once, and the gates each has to hold); lean-prev.json (what `lean off` writes back into GSD's config);
// gates/p<X>.json of another phase (it says which checks that phase runs); DECISIONS.md (the markup's record); .gitignore
// (what git may take from here); run/, logs/ and locks/, git-ignored: a branch that tracks a file there would write over this
// computer's own. And the journal of the leading session, whose rules are the owner's decisions (lib/journal.mjs).
// v0.13.4: and GSD's own settings, .planning/config.json: which checks a phase gets, how much it asks, which models work. What
// changes that file in a lane, looked through in turbo and in GSD 1.25:
// - turbo: GSD's four gates, off while GSD executes and given back before the checks (lib/gates.mjs); what stays of them is at most
//   a gate that is on by GSD's default, written out as on. phase_commit_docs.<N>, the same, never committed.
//   planning.chunked_parallel, which stays and comes along;
// - GSD: workflow._auto_chain_active, its mark of a running chain, set and cleared at nearly every command; and old spellings of its
//   settings, rewritten by the first command that reads them. Those come along too: phase.complete would rewrite the main
//   folder's file after the merge, and the uncommitted file would hold up every later one. Every other config-set in its
//   workflows is behind a flag turbo never gives, or is the user's command;
// - the work of a phase: a slice never owns this file (lib/slice-lint.mjs ownPlanningFile), and a prep never changes it.
// So the main branch's copy stands for the rest, as for turbo's config. lean and adopt write it in the main folder.
const TURBO = '.planning/turbo';
const CONFIG = `${TURBO}/config.json`;
const GSD = '.planning/config.json';
const GATES = /^\.planning\/turbo\/gates\/p[^/]+\.json$/;
const JOURNALS = [...JOURNAL_FILES].map((f) => f.toLowerCase());
// The settings that belong to the code (the line lib/config.mjs draws above RUN_LANES, and how the app is started for a
// check): a phase that changes how the tests run changes them with it, in its own branch. lanes.gates is a list of lock
// names (lib/config.mjs laneGates): a phase whose code brings a service that takes one user at a time names it there.
const CODE_KEYS = [['test'], ['lanes', 'install'], ['lanes', 'env'], ['lanes', 'preflight'], ['lanes', 'gates'], ['uat', 'boot'], ['uat', 'base_url'], ['uat', 'seed']];
export const CODE_SETTINGS = CODE_KEYS.map((k) => (k.length > 1 ? k.join('.') : `${k}.*`)).map((k) => (k === 'lanes.env' ? `${k} (not ANTHROPIC_*)` : k));
// v0.13.4: lanes.env but for the names that say where the sessions themselves go (lib/config.mjs ofTheSessions).
const within = (keys, key) => keys.some((k) => k.every((part, i) => key[i] === part)) && !(key[0] === 'lanes' && key[1] === 'env' && key.length > 2 && ofTheSessions(key[2]));

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (o, k) => (isObj(o) && Object.hasOwn(o, k) ? o[k] : undefined);
const at = (o, key) => key.reduce(own, o);
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const objectOf = (text) => {
  try {
    const v = JSON.parse(String(text).replace(/^\uFEFF/, ''));
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
};
// The settings two configs differ in, down to the last object; a section only one of them has is told by its settings.
// -> [[key, …]]
function apart(a, b, key = []) {
  if ((isObj(a) || a === undefined) && (isObj(b) || b === undefined)) return [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].flatMap((k) => apart(own(a, k), own(b, k), [...key, k]));
  return same(a, b) ? [] : [key];
}

// GSD's own config: what comes along, what is no change by itself (a gate written out as on among it), and the old spellings
// GSD rewrites (normalizeLegacyKeys of its configuration.cjs) with what it makes of them. -> was, with those the branch no longer has
const GSD_KEYS = [['planning', 'chunked_parallel']];
const GSD_QUIET = [['workflow', '_auto_chain_active'], ['phase_commit_docs']];
const GATES_ON = Object.values(GATE_KEYS);
const RESPELLED = { depth: ['granularity'], branching_strategy: ['git', 'branching_strategy'], base_branch: ['git', 'base_branch'], sub_repos: ['planning', 'sub_repos'] };
const GRANULARITY = { quick: 'coarse', standard: 'standard', comprehensive: 'fine' };
function respelled(was, has) {
  const out = structuredClone(was);
  for (const [old, to] of Object.entries(RESPELLED)) {
    if (own(was, old) === undefined || own(has, old) !== undefined) continue;
    delete out[old];
    if (at(out, to) !== undefined) continue;
    const v = old === 'depth' ? GRANULARITY[was.depth] ?? was.depth : was[old];
    if (to.length > 1) out[to[0]] = { ...own(out, to[0]), [to[1]]: v };
    else out[to[0]] = v;
  }
  return out;
}

// The branch's config with every setting but the code's as it was where the branch began (fork), so that merging it
// brings the code's alone. main: the main branch's now; a setting the branch has exactly as main has it is no change of
// its own. Texts; null for no file. gsd: GSD's config, whose settings that pass and that say nothing are its own. -> null (nothing to put back) | { keys: [setting], text: the config to put in place of
// the branch's, undefined where fork's own file goes back whole (also for a file that is no config at all) }
export function codeConfig({ fork, main = fork, branch, gsd = false }) {
  const [was, now, has] = [fork, main, branch].map((t) => (t === null ? null : objectOf(t)));
  // (a file the branch made: GSD's may hold nothing but its own marks)
  if (!has || (!was && (fork !== null || !gsd))) return { keys: [] };
  const comes = gsd ? GSD_KEYS : CODE_KEYS;
  const from = gsd ? respelled(was ?? {}, has) : was;
  const quiet = (k) => gsd && (within(GSD_QUIET, k) || (GATES_ON.includes(k.join('.')) && at(from, k) === undefined && at(has, k) === true));
  const keys = apart(from, has).filter((k) => !within(comes, k) && !quiet(k) && !same(at(has, k), at(now, k))).map((k) => k.join('.'));
  if (!keys.length) return null;
  if (!was) return { keys };
  const out = structuredClone(from);
  for (const key of comes) {
    const [last] = key.slice(-1);
    const section = key.length > 1 ? own(has, key[0]) : has;
    if (!isObj(section)) continue;
    if (key.length > 1 && !isObj(own(out, key[0]))) {
      if (at(has, key) === undefined) continue;
      out[key[0]] = {};
    }
    const into = key.length > 1 ? out[key[0]] : out;
    if (at(has, key) === undefined) delete into[last];
    else into[last] = at(has, key);
  }
  // (the sessions' own names in lanes.env as they were, also where the branch took the whole of it away)
  const env = withSessionEnv(at(out, ['lanes', 'env']), at(was, ['lanes', 'env']));
  if (isObj(at(out, ['lanes', 'env']))) out.lanes.env = env;
  else if (Object.keys(env).length) out.lanes = { ...out.lanes, env };
  // (git's output comes without its last line end)
  return { keys, ...(same(out, was) ? {} : { text: jsonInForm(`${fork}\n`, out) }) };
}

const NONE = /^0+$/;
const FILE_MODE = /^100(?:644|755)$/;
// Every path two commits differ in: [{ file, was: { mode, sha }, now: { mode, sha } }]
function changes(git, root, from, to) {
  const parts = String(git(root, ['diff-tree', '-r', '-z', '--raw', '--no-abbrev', '--no-renames', from, to]) ?? '').split('\0');
  const out = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const m = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) /.exec(parts[i]);
    if (m) out.push({ file: parts[i + 1], was: { mode: m[1], sha: m[3] }, now: { mode: m[2], sha: m[4] } });
  }
  return out;
}
const textOf = (git, root, e) => (NONE.test(e.sha) || !FILE_MODE.test(e.mode) ? null : git(root, ['cat-file', 'blob', e.sha]));

// Whether a path of git's is one of those files, by its spelling in any letter case (a file or a link in place of a folder
// is one too), and by where the file system of the checkout at root puts it: a Windows disk has a second, short name for
// .planning (PLANNI~1), and git writes a file under that name into the same folder without a word. Only a disk knows its
// names, so it is asked (lib/paths.mjs dirKey: the real path of the nearest parent that exists); once for each folder, and
// for a file itself only where its folder is one that matters. phase: whose branch it is. -> (file) => boolean
const SINGLE = [...JOURNALS, GSD];
const ofMain = (f) => f === TURBO || f.startsWith(`${TURBO}/`) || SINGLE.includes(f);
export function mainsOwn(root, phase) {
  const keyOf = (rel) => dirKey(path.join(root, ...rel.split('/'))).toLowerCase();
  const turbo = keyOf(TURBO);
  const single = new Map(SINGLE.map((f) => [keyOf(f), f]));
  const around = ['.', '.planning', TURBO, ...SINGLE.map((f) => path.posix.dirname(f))].map(keyOf);
  const folders = new Map();
  const real = (file) => {
    const dir = path.posix.dirname(file);
    if (!folders.has(dir)) {
      const key = keyOf(dir);
      folders.set(dir, around.includes(key) || key.startsWith(`${turbo}/`));
    }
    if (!folders.get(dir)) return null;
    const key = keyOf(file);
    return key === turbo || key.startsWith(`${turbo}/`) ? `${TURBO}${key.slice(turbo.length)}` : single.get(key) ?? null;
  };
  const gates = `${TURBO}/gates/p${phase}.json`.toLowerCase();
  return (file) => {
    const f = file.toLowerCase();
    if (f === gates) return false;
    return ofMain(f) || real(file) !== null;
  };
}

// What the branch at head changed since fork of what is the main branch's own, main being its commit now (what the branch
// has exactly as main has it, a copy taken from there, is no change of the branch's).
// -> [{ file, was: the entry at fork, keys and text: codeConfig's }]
// A file or a link the branch put in place of a folder above them counts too. A gates file of another phase that the branch
// took away passes: a phase that finds one left over puts GSD's settings back first (turbo-run gates restore).
export function mainsChanged(git, root, { fork, head, main = fork, phase }) {
  const isMains = mainsOwn(root, phase);
  const found = changes(git, root, fork, head).filter(({ file, was, now }) => {
    const f = file.toLowerCase();
    if (f === '.planning' || f === TURBO) return NONE.test(was.sha);
    return isMains(file) && !(GATES.test(f) && NONE.test(now.sha));
  });
  if (!found.length) return [];
  const mains = main === fork ? null : new Map(changes(git, root, main, head).map((c) => [c.file, c.was]));
  return found.flatMap(({ file, was, now }) => {
    if (mains && !mains.has(file)) return [];
    if (file !== CONFIG && file !== GSD) return [{ file, keys: [], was }];
    const fix = codeConfig({ gsd: file === GSD, fork: textOf(git, root, was), main: textOf(git, root, mains ? mains.get(file) : was), branch: textOf(git, root, now) });
    return fix ? [{ file, was, ...fix }] : [];
  });
}

// The branch's head with those files as they were at fork: one commit on top of head, made beside every checkout (an index
// of its own), so no file of a working folder is touched; merging it brings the main branch's copy of them and everything
// else the branch has. -> { sha, files: [{ file, keys }], from: head } | null (the branch changed none)
export function withoutMains(git, root, { fork, head, main = fork, phase }) {
  const files = mainsChanged(git, root, { fork, head, main, phase });
  if (!files.length) return null;
  ensureDir(runDir(root));
  const index = path.join(runDir(root), `main-owns-${process.pid}.index`);
  const env = { GIT_INDEX_FILE: index };
  try {
    git(root, ['read-tree', head], { env });
    // the removals first: a link in place of a folder makes room for the folder
    const gone = files.map((f) => `0 ${'0'.repeat(head.length)}\t${f.file}\0`);
    const back = files.filter((f) => !NONE.test(f.was.sha)).map((f) => {
      const sha = f.text === undefined ? f.was.sha : git(root, ['hash-object', '-w', '--stdin'], { input: f.text });
      return `${f.was.mode} ${sha}\t${f.file}\0`;
    });
    git(root, ['update-index', '-z', '--index-info'], { env, input: [...gone, ...back].join('') });
    const tree = git(root, ['write-tree'], { env });
    const sha = git(root, ['commit-tree', tree, '-p', head, '-m', `chore(turbo): phase ${phase} leaves turbo's own files as the main branch has them\n\n${files.map((f) => mainsWords([f])).join('\n')}`]);
    return { sha, files: files.map(({ file, keys }) => ({ file, keys })), from: head };
  } finally {
    for (const f of [index, `${index}.lock`]) fs.rmSync(f, { force: true });
  }
}

// Those files in a few words, a config with its settings.
export const mainsWords = (files) => files.map((f) => `${f.file}${f.keys?.length ? ` (${f.keys.join(', ')})` : ''}`).join(', ');
// Several rounds' lists as one, a file once with all its settings. from: the commit that has the branch's version
export function joinMains(...lists) {
  const out = [];
  for (const f of lists.flat()) {
    const had = out.find((x) => x.file === f.file);
    if (had) Object.assign(had, { keys: [...new Set([...had.keys, ...(f.keys ?? [])])], from: f.from ?? had.from });
    else out.push({ file: f.file, keys: [...(f.keys ?? [])], from: f.from });
  }
  return out;
}
