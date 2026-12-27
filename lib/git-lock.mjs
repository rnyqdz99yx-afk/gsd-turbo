import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { processTable } from './daemon-probe.mjs';

// v0.13.4 (a live run of 2026-12-24): the index.lock of a checkout that a git which was ended left behind. On a machine whose disk
// could not keep up, GSD's `git add` for the plan progress met GSD's time limit and was ended; its lock stayed, empty. No git write
// worked in that slot any more: every progress commit failed, seven finished slices could not be merged, and the owner got a
// card for each within 90 seconds, until somebody deleted the file by hand.
//
// A git that lives and holds the lock must keep it: two gits in one index damage it. So a lock goes only when all of this is known:
// - it is older than turbo's own git time limit (GIT_LIMIT_MS; GSD ends its gits after 10 s): none that turbo or GSD
//   started holds it any more;
// - no git runs that was there when the lock was first seen. Whoever holds it was: it had made the file. On no system does the process
//   list say in which folder a git works (Windows and macOS tell it to nobody cheaply), so any such git counts, wherever
//   it works, but for those that never write an index (IDLE_GIT: git's own services, a log left open in its pager). An end on Windows
//   reaches the process that was started, there often only a launcher of the real git: that one lives on, and is seen here.
//   Compared by pid between two looks: no clock can hide the holder. Two kinds are none, on Windows (notMakers): one that has never run,
//   and one that had stood there for over an hour when the lock was made;
// - and it is still that very file at the end.
// Git makes the file first and writes the new index into it at the end. An empty lock is deleted; Windows refuses that while a git has it
// open, and a git has for as long as it is empty. One with an index in it (a commit whose hooks run has written and closed
// it; a live run of 2026-12-25: a commit ended at its time limit left 250 kB) goes by the same proof, for that git is in the list all
// the same, but nothing else stands in the way of a mistake: it is moved aside in the git directory (aside), so that nothing is lost, and with it the
// second index that `git commit <paths>` writes beside its lock under its own pid (next-index-<pid>.lock).
// What cannot be told (no process list, a file that cannot be read) is no yes: the lock stays, and the caller says why.
export const GIT_LIMIT_MS = 120000;
// how long a lock is watched at least before the programs are compared
export const LOCK_LOOK_MS = 14000;

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// A command line whose program is git: git, git.exe, git-remote-https and the like, by name or by path; quoted when the path has
// spaces, and not quoted on macOS and Linux, where ps joins the words (a space before an option or another path ends it). Windows
// hides the command lines of other users' processes: processTable has [git.exe] for one.
const GIT_CMD = /^(?:"[^"]*[\\/]|(?:(?! (?:[-/"]|[A-Za-z]:))[^"])*[\\/])?"?git(?:-([\w-]+))?(?:\.exe)?(?:"|\s|$)/i;
const HIDDEN_GIT = /^\[git(?:-[\w-]+)?\.exe\]$/i;
const IDLE_GIT = /^(?:fsmonitor--daemon|daemon|credential.*|cat-file|log|fetch|push|clone|maintenance|gc|remote-.*)$/i;
// An option whose value is a word of its own. Where nothing is quoted (ps), a value with a space in it is not told from the command:
// «-C /home/me/my log add» read as a log, and the lock of that living add would have gone. Such a git may hold it
const VALUE_OPTION = / (?:-[Cc]|--(?:git-dir|work-tree|namespace|exec-path|super-prefix|config-env)) /;

// What a git process does, by its command line: 'add', 'commit', … ('?' when it cannot be told); null: no git
export function gitVerb(cmd) {
  const text = String(cmd ?? '').trim();
  if (HIDDEN_GIT.test(text)) return '?';
  const m = GIT_CMD.exec(text);
  if (!m) return null;
  return m[1] ?? /^\s*(?:(?:-[Cc]\s+(?:"[^"]*"|\S+)|-\S+)\s+)*([A-Za-z][\w-]*)/.exec(text.slice(m[0].length))?.[1] ?? '?';
}
// -> Map pid -> verb of the gits that may hold a lock | null (no process list)
function gitsNow(table, platform) {
  let t = null;
  try {
    t = table();
  } catch { /* no list */ }
  if (!t) return null;
  const idle = (cmd, verb) => IDLE_GIT.test(verb) && (platform === 'win32' || !VALUE_OPTION.test(cmd));
  return new Map(t.rows.map((r) => [r.pid, gitVerb(r.cmd), r.cmd]).filter(([, verb, cmd]) => verb && !idle(cmd, verb)).map(([pid, verb]) => [pid, verb]));
}

// Windows: which of these gits did not make a lock that is there since born (ms). None when it cannot be told.
// - One that has never run. Node starts a program standing still and lets it go a moment later; a node that is ended in between, as a build
//   that is stopped, leaves it standing there for ever. It has done nothing yet, so it holds nothing.
// - One started more than OLD_GIT_MS before the lock was made: a git takes its lock as it begins, or after minutes of looking at files
//   (status, diff); one that is hours older hangs somewhere (an editor nobody sees). Windows keeps the time a program was started as it was
//   then, by the clock that dates the file too. ps on macOS and Linux works it out anew from the time now, so there a clock set back
//   could make the holder look old: every git counts there. That its parent is gone says nothing: Git Bash itself drops
//   out of that chain (lib/owner-only.mjs).
const OLD_GIT_MS = 60 * 60000;
function notMakers(pids, born) {
  try {
    const list = `$old = [DateTimeOffset]::FromUnixTimeMilliseconds(${Math.floor(born - OLD_GIT_MS)}).UtcDateTime; Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | Where-Object { ($_.Threads.Count -eq 1 -and $_.Threads[0].ThreadState -eq 'Wait' -and $_.Threads[0].WaitReason -eq 'Suspended' -and $_.TotalProcessorTime.Ticks -eq 0) -or ($_.StartTime -and $_.StartTime.ToUniversalTime() -lt $old) } | ForEach-Object { $_.Id }; exit 0`;
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', list], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 30000 });
    return new Set(String(out).split(/\s+/).filter(Boolean).map(Number));
  } catch {
    return new Set();
  }
}

const lookAt = (file) => {
  try {
    return fs.lstatSync(file);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
    throw err;
  }
};
// (Windows gives a file made soon after one of its name went the birth of that one: never later than its own)
const birth = (lock) => Math.min(lock.birthtimeMs || lock.mtimeMs, lock.mtimeMs);
// The lock out of the way under a name git knows nothing of, with the second index of the commit that made it: written after the lock, by
// a git that is gone. -> the lock's new name
function aside(file, lock, table, when) {
  const dir = path.dirname(file);
  const to = (name) => `turbo-aside-${new Date(when).toISOString().replace(/[-:]|\.\d+/g, '')}-${name}`;
  const move = (name) => fs.renameSync(path.join(dir, name), path.join(dir, to(name)));
  move(path.basename(file));
  try {
    const gits = new Set(table().rows.filter((r) => gitVerb(r.cmd)).map((r) => r.pid));
    for (const name of fs.readdirSync(dir)) {
      const pid = Number(/^next-index-(\d+)\.lock$/.exec(name)?.[1]);
      if (pid && !gits.has(pid) && lookAt(path.join(dir, name))?.mtimeMs >= lock.mtimeMs) move(name);
    }
  } catch { /* it is in nobody's way: only a commit under that very pid would meet it */ }
  return to(path.basename(file));
}
const sameFile = (a, b) => a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.size === b.size;
const ageOf = (ms) => (ms < 90000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60000)} min`);

// The index.lock at file (git rev-parse --git-path index.lock: a worktree's lies in its own git directory), waited for, and removed when it
// is a dead git's (above). For a checkout where no git but turbo's, GSD's and turbo's sessions' is at work: a lane's slot.
// limitMs: the age it must have; less for a caller who knows the run that made it is over (lib/build-queue.mjs clearCutGit); that no
// living git holds it is looked at always.
// gitsMs: how long the gits that may hold it are waited for to end (a commit in another folder whose hooks take a while).
// Waits in this process (sleep), at most until the lock is limitMs old, and lookMs.
// -> { gone: true, removed: null | what it was, aside: the name it lies under now, or null } | { gone: false, why }
export function freeIndexLock(file, { limitMs = GIT_LIMIT_MS, lookMs = LOCK_LOOK_MS, gitsMs = 0, table = processTable, sleep = sleepSync, now = Date.now, platform = process.platform, cannotHold = notMakers } = {}) {
  const stays = (why) => ({ gone: false, why });
  try {
    const first = lookAt(file);
    if (!first) return { gone: true, removed: null };
    const before = gitsNow(table, platform);
    // (the pauses are added up: a clock set anew while it waits neither ends nor prolongs this)
    const step = Math.max(1, Math.min(1000, lookMs / 4));
    let waited = 0;
    let lock = lookAt(file);
    // (one with an index in it is not waited for to grow old while a git runs that may be at work in it: its hooks may take their time)
    const old = (l) => now() - l.mtimeMs >= limitMs;
    while (lock && (waited < lookMs || (!(lock.size && before?.size !== 0) && !old(lock) && waited < limitMs + lookMs))) {
      sleep(step);
      waited += step;
      lock = lookAt(file);
    }
    if (!lock) return { gone: true, removed: null };
    if (!sameFile(lock, first)) return stays('it changed while turbo waited for it, so a git is at work there');
    const age = now() - lock.mtimeMs;
    if (age < limitMs) return stays(lock.size ? `it is not empty (${lock.size} bytes) and younger than turbo's own time limit for a git command (${ageOf(limitMs)}), so a git may be at work in it` : `by its time it is not older than turbo's own time limit for a git command (${ageOf(limitMs)})`);
    let alive = null;
    for (let more = 0; ; more += 5000) {
      const after = gitsNow(table, platform);
      if (!after) return stays('the list of the running programs could not be read, so nobody can tell whether the git that made it still runs');
      alive = (alive ?? [...after]).filter(([pid]) => after.has(pid) && (!before || before.has(pid)));
      if (alive.length && platform === 'win32') {
        const others = cannotHold(alive.map(([pid]) => pid), birth(lock));
        alive = alive.filter(([pid]) => !others.has(pid));
      }
      if (!alive.length || more >= gitsMs) break;
      sleep(5000);
    }
    if (alive.length) return stays(`a git that may hold it still runs: ${alive.slice(0, 3).map(([pid, verb]) => `git ${verb} (pid ${pid})`).join(', ')}`);
    const last = lookAt(file);
    if (!last) return { gone: true, removed: null };
    if (!sameFile(last, lock)) return stays('it changed while turbo waited for it, so a git is at work there');
    // (a file some program holds open is refused here on Windows: it stays)
    let kept = null;
    if (lock.size) kept = aside(file, lock, table, now());
    else fs.unlinkSync(file);
    return { gone: true, removed: `${lock.size ? `${lock.size} bytes` : 'empty'}, ${ageOf(age)} old, and no git runs that could hold it`, aside: kept };
  } catch (err) {
    return stays(`it could not be looked at or removed (${err?.code ?? String(err?.message ?? err).split(/\r?\n/)[0]})`);
  }
}

// What became of a lock that is gone, for the log: name, its path as the log shows it; r: freeIndexLock's answer
export const lockGoneWords = (name, r) => (r.aside ? `moved ${name} aside as ${r.aside}, left by a git that was ended (${r.removed})` : `removed ${name}, left by a git that was ended (${r.removed})`);

// A merge in progress in the checkout at root, taken back. v0.13.7: an old git (seen: 2.39, Debian 12) that finds the index held has
// written MERGE_HEAD by then, has changed nothing else, and never names the lock («Unable to write index», «stash failed»);
// `git merge --abort` needs that very lock. Where the index is the commit's own there is nothing to take back but the merge's
// record, which --quit drops without it.
// git: (dir, args, { ok }) as lib/build-queue.mjs buildGit and lib/slots.mjs slotGit
const inMerge = (git, root) => git(root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { ok: true }) !== null;
const indexIsHead = (git, root) => git(root, ['diff-index', '--cached', '--quiet', 'HEAD', '--'], { ok: true }) !== null;
export function dropMerge(git, root) {
  if (!inMerge(git, root)) return;
  try {
    git(root, ['merge', '--abort']);
  } catch (err) {
    if (!inMerge(git, root)) return;
    if (!indexIsHead(git, root)) throw err;
    git(root, ['merge', '--quit']);
  }
}
// Whether the merge that stands in the checkout merged nothing (above): what is staged is HEAD's, but for the files of `beside`, which the
// caller stages itself after its merge.
export const mergedNothing = (git, root, beside = []) => inMerge(git, root) && (indexIsHead(git, root) || (beside.length > 0 && git(root, ['diff-index', '--cached', '--name-only', '--no-renames', '-z', 'HEAD', '--']).split('\0').filter(Boolean).every((f) => beside.includes(f))));
