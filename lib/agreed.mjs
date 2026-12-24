import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { dirKey, isSlot, slotRecordFile, stateRoot, turboDir, turboHome } from './paths.mjs';
import { readJson, writeJsonAtomic } from './fsx.mjs';
import { whichAbsolute } from './which.mjs';

// v0.13.3: the yes a person gave on this computer, one file for each project folder, outside the project:
// <turbo home>/agreed/<16 hex of the folder's real path>.json { root, at, made, lead: { deploy } | null }. It says that turbo may
// work there: run the project's commands, a copy of GSD that lies in the project, its settings. lead: also that Claude leads
// the project (the way full), deploy: and may put it on a server. Before, the yes was run/lead.json inside the project
// alone, which git ignores only until somebody adds it by force; and it was asked only where the config said lead: true.
//
// A project turbo works in already on this computer counts as agreed without a question (ranHere): by its record in run/, or
// by its slots. Both are looked at so that nothing a clone brings passes for them. The first command that finds it so writes
// the yes down (settleYes), and nobody looks again.
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const yesFile = (root, env = process.env) => path.join(turboHome(env), 'agreed', `${createHash('sha1').update(dirKey(root)).digest('hex').slice(0, 16)}.json`);
const leadOf = (v) => (isObj(v) ? { deploy: v.deploy === true } : null);

// The folder that holds .git, from dir up; null without one.
function repositoryOf(dir) {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    if (path.dirname(d) === d) return null;
  }
}
const mtime = (f) => {
  try {
    return fs.statSync(f).mtimeMs;
  } catch {
    return null;
  }
};

// When the repository around root was made on this disk: git writes .git/description then and never again (a worktree: its .git
// file). Another repository at the same path has another time, whichever of the two is older; the same one that was moved, or
// restored with its dates, keeps it. null without a repository, or without that file.
function repositoryMade(root) {
  const top = repositoryOf(root);
  if (!top) return null;
  const own = path.join(top, '.git');
  return mtime(path.join(own, 'description')) ?? (fs.statSync(own).isFile() ? mtime(own) : null);
}
// A yes is for the repository that was there when it was given (made), compared and never ordered: a clock that was wrong once
// asks one more time, not at every start. To the second: an archive and some disks keep no more.
const sameMade = (a, b) => (typeof a === 'number' && typeof b === 'number' ? Math.trunc(a / 1000) === Math.trunc(b / 1000) : a === b);
function readYes(root, env) {
  const r = readJson(yesFile(root, env), null);
  return isObj(r) && typeof r.root === 'string' && r.root && dirKey(r.root) === dirKey(root) && sameMade(r.made, repositoryMade(root)) ? { lead: leadOf(r.lead) } : null;
}
const writeYes = (root, lead, env) => writeJsonAtomic(yesFile(root, env), { root: path.resolve(root), at: new Date().toISOString(), made: repositoryMade(root), lead });

// Records of a run or of a yes: what turbo-run start, a build, a phase run by hand and the old yes leave in run/. A command
// that runs without a yes (a look, a stop, a note) writes none of these (bin/turbo-run.mjs yesNeeded, stopDaemon).
const RECORD_RE = /^(?:lead|supervisor|(?:build|phase)-p[A-Za-z0-9._-]+)\.json$/; // with a phase id, nothing else
// The yes to being led as the project keeps it, beside this computer's own: a project that is renamed or moved takes it along,
// and another Claude home of the same person finds it. It counts as the other records do (ownRecords), never by itself.
const yesInside = (root) => path.join(turboDir(root), 'run', 'lead.json');

// The names in run/ that were written on this computer. Not: one git tracks, under whatever name it reaches the file (another
// letter case, a short name of Windows, a link: compared by the real path), and any in a planning folder that is a repository
// of its own or lies elsewhere. Nor one older than the repository here or dated ahead of now: it came in an archive that
// somebody made a repository of afterwards, with its .gitignore in place.
// git is asked with fixed patterns alone, never with a name out of the project: such a name may hold pattern signs of its own,
// and git then answers for another file.
const TRACKED = ['**/lead.json', '**/supervisor.json', '**/build-p*.json', '**/phase-p*.json', '**/*~[0-9]*', '**/*~[0-9]*/**'].map((p) => `:(icase,top,glob)${p}`);
// What git has in its index (its file system monitor stays off: a repository may name a program for it). -> [path]
const listed = (git, root, args) => String(execFileSync(git, ['-c', 'core.fsmonitor=false', 'ls-files', '-z', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 15000, maxBuffer: 64 * 1024 * 1024 })).split('\0').filter(Boolean);
function ownRecords(root) {
  const run = path.join(turboDir(root), 'run');
  let names = [];
  try {
    names = fs.readdirSync(run).filter((n) => RECORD_RE.test(n));
  } catch {
    return [];
  }
  if (!names.length) return [];
  const [top, holds] = [repositoryOf(root), repositoryOf(fs.realpathSync.native(run))];
  if (!top || !holds || dirKey(holds) !== dirKey(top)) return [];
  const git = whichAbsolute('git', { exclude: [top] });
  if (!git) return [];
  let tracked;
  try {
    tracked = listed(git, root, ['--full-name', '--', ...TRACKED]);
  } catch {
    return []; // git cannot say: nothing here proves anything
  }
  const real = new Set(tracked.map((f) => dirKey(path.join(top, f))));
  const made = repositoryMade(root) ?? 0;
  return names.filter((n) => {
    const at = mtime(path.join(run, n));
    return at !== null && at >= made && at <= Date.now() + 60000 && !real.has(dirKey(path.join(run, n)));
  });
}

// A slot of this project beside it: a clone turbo made, whose record names this folder, made after the repository here and
// from it (another project may lie at this path now). In <repo>.turbo or in lanes.dir, never inside the project; a network path the config names is not opened (Windows signs in to it with the user's login).
function hasSlots(root) {
  const abs = path.resolve(root);
  const named = readJson(path.join(turboDir(root), 'config.json'), null)?.lanes?.dir;
  const network = (p) => /^[\\/]{2}/.test(p);
  const dirs = [`${abs}.turbo`];
  if (typeof named === 'string' && named.trim()) {
    const dir = path.resolve(abs, named.trim());
    if (!network(dir) || network(abs)) dirs.push(dir);
  }
  return dirs.some((dir) => {
    const key = `${dirKey(dir)}/`;
    if (key.startsWith(`${dirKey(abs)}/`)) return false;
    let names = [];
    try {
      names = fs.readdirSync(dir).filter((n) => /^lane-[1-9]\d*$/.test(n));
    } catch {
      return false;
    }
    return names.some((n) => {
      const { control, createdAt } = readJson(slotRecordFile(path.join(dir, n)), null) ?? {};
      return typeof control === 'string' && control !== '' && !network(control) === !network(abs) && dirKey(control) === dirKey(abs)
        && Date.parse(createdAt) >= (repositoryMade(root) ?? 0) && madeFrom(path.join(dir, n), root);
    });
  });
}
// Whether the slot was cloned from the repository at root: a commit its clone took from there is in it.
function madeFrom(slot, root) {
  const git = whichAbsolute('git', { exclude: [root, slot] });
  const ask = (cwd, args) => String(execFileSync(git, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 15000 })).trim();
  try {
    const sha = ask(slot, ['for-each-ref', '--count=1', '--format=%(objectname)', 'refs/remotes/origin']);
    ask(root, ['cat-file', '-e', `${sha}^{commit}`]);
    return sha !== '';
  } catch {
    return false;
  }
}

// What turbo's own work on this computer left -> { lead } (the yes to being led, when it is one of the records) | null
function ranHere(root) {
  const own = ownRecords(root);
  const lead = own.includes('lead.json') ? leadOf(readJson(yesInside(root), null)) : null;
  return lead || own.some((n) => n !== 'lead.json') || hasSlots(root) ? { lead } : null;
}

const readOr = (root, env) => readYes(root, env) ?? ranHere(root);

// A git worktree of a project (git worktree add; the build path's slices): the main checkout, which has it in its own list;
// null for anything else. No clone brings a .git file, and the list lies in the main checkout's .git.
function mainCheckout(root) {
  try {
    const own = path.resolve(root, /^gitdir: (.+?)\s*$/.exec(fs.readFileSync(path.join(root, '.git'), 'utf8'))?.[1] ?? '');
    const git = path.dirname(path.dirname(own));
    if (path.basename(path.dirname(own)) !== 'worktrees' || path.basename(git) !== '.git') return null;
    const back = path.resolve(own, fs.readFileSync(path.join(own, 'gitdir'), 'utf8').trim());
    return dirKey(path.dirname(back)) === dirKey(root) ? path.dirname(git) : null;
  } catch {
    return null;
  }
}

// Whether turbo may work in the project at root on this computer. A slot is turbo's own clone, made after a yes; a worktree is
// asked for with its main checkout. A yes, once found, holds for this process.
const known = new Set();
export function agreed(root, env = process.env) {
  if (!root) return false;
  if (isSlot(root)) return true;
  const key = `${turboHome(env)}\0${path.resolve(root)}`;
  if (known.has(key)) return true;
  const main = mainCheckout(root);
  const yes = readOr(root, env) !== null || (main !== null && (isSlot(main) || readOr(main, env) !== null));
  if (yes) known.add(key);
  return yes;
}

// The yes to being led by Claude, for this very folder (a slot: its main checkout's): { deploy } | null. A second folder of the
// same project, a worktree included, has no leader before somebody says so there.
export function agreedHere(root, env = process.env) {
  try {
    return readOr(stateRoot(root, env), env)?.lead ?? null;
  } catch {
    return null; // a slot whose main checkout is gone
  }
}

export function agreeHere(root, { deploy = false, env = process.env } = {}) {
  const at = stateRoot(root, env);
  writeYes(at, { deploy: deploy === true }, env);
  try {
    writeJsonAtomic(yesInside(at), { deploy: deploy === true, at: new Date().toISOString() });
  } catch { /* this computer's own holds; a renamed project is asked again */ }
}
// turbo may work here; who leads stays as it is
export function agreeToWork(root, env = process.env) {
  const at = stateRoot(root, env);
  writeYes(at, readOr(at, env)?.lead ?? null, env);
}
// Another way of working: nobody leads here any more, turbo works on. The one in the project goes too, or another Claude home on
// this computer would still read it.
export function disagreeHere(root, env = process.env) {
  const at = stateRoot(root, env);
  if (ownRecords(at).includes('lead.json')) fs.rmSync(yesInside(at), { force: true });
  writeYes(at, null, env);
}

// What the bin does first for a project it is called in: a yes that only turbo's own traces show is written down, once and
// without a word. A failure costs nothing: the traces are read again.
export function settleYes(root, env = process.env) {
  try {
    if (isSlot(root) || readYes(root, env)) return;
    const ran = ranHere(root);
    if (ran) writeYes(root, ran.lead, env);
  } catch { /* asked again next time */ }
}

// turbo's records of a run that git tracks in this project: another computer's, whoever added them. -> [path from the
// repository's top], at most a few are named by whoever tells it
export function trackedRecords(root) {
  const git = whichAbsolute('git', { exclude: [root] });
  if (!git) return [];
  try {
    return listed(git, root, ['--', ...['run', 'logs', 'locks'].map((d) => `:(icase).planning/turbo/${d}`)]);
  } catch {
    return [];
  }
}
