import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { processTable } from './daemon-probe.mjs';

// v0.13.4 (a live run of 2026-12-24): the index.lock of a checkout that a git which was ended left behind. On a machine whose disk
// could not keep up, GSD's `git add` for the plan progress met GSD's time limit and was ended; its lock stayed, empty. No git write
// worked in that slot any more: every progress commit failed, seven finished slices could not be merged, and the owner got a
// card for each within 90 seconds, until somebody deleted the file by hand.
//
// A git that lives and holds the lock must keep it: two gits in one index damage it. So a lock goes only when all of this is known:
// - it is empty. Git makes the file first and writes the new index into it at the end; a git at work further on (a commit whose
//   hooks run, say) has written into it already;
// - it is older than turbo's own git time limit (GIT_LIMIT_MS; GSD ends its gits after 10 s): none that turbo or GSD
//   started holds it any more;
// - no git runs that was there when the lock was first seen. Whoever holds it was: it had made the file. On no system does the process
//   list say in which folder a git works (Windows and macOS tell it to nobody cheaply), so any such git counts, wherever
//   it works, but for those that never write an index (IDLE_GIT: git's own services, a log left open in its pager). An end on Windows
//   reaches the process that was started, there often only a launcher of the real git: that one lives on, and is seen here.
//   Compared by pid between two looks, never by a clock: neither a start time nor a clock set anew can hide the holder. One that
//   has never run is none (standingStill);
// - and it is still that very file at the end.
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

// Windows: which of these processes have never run. Node starts a program standing still and lets it go a moment later; a node that is
// ended in between, as a build that is stopped, leaves it standing there for ever. It has done nothing yet, so it holds nothing.
// None when it cannot be told
function standingStill(pids) {
  try {
    const list = `Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | Where-Object { $_.Threads.Count -eq 1 -and $_.Threads[0].ThreadState -eq 'Wait' -and $_.Threads[0].WaitReason -eq 'Suspended' -and $_.TotalProcessorTime.Ticks -eq 0 } | ForEach-Object { $_.Id }; exit 0`;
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
const sameFile = (a, b) => a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.size === b.size;
const ageOf = (ms) => (ms < 90000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60000)} min`);

// The index.lock at file (git rev-parse --git-path index.lock: a worktree's lies in its own git directory), waited for, and removed when it
// is a dead git's (above). For a checkout where no git but turbo's, GSD's and turbo's sessions' is at work: a lane's slot.
// limitMs: the age it must have; anySize: a lock with something in it may go too. Both are for a caller who knows the run that
// made it is over (lib/build-queue.mjs clearCutGit); that no living git holds it is looked at always.
// gitsMs: how long the gits that may hold it are waited for to end (a commit in another folder whose hooks take a while).
// Waits in this process (sleep), at most until the lock is limitMs old, and lookMs.
// -> { gone: true, removed: null | what it was } | { gone: false, why }
export function freeIndexLock(file, { limitMs = GIT_LIMIT_MS, lookMs = LOCK_LOOK_MS, anySize = false, gitsMs = 0, table = processTable, sleep = sleepSync, now = Date.now, platform = process.platform, neverRan = standingStill } = {}) {
  const stays = (why) => ({ gone: false, why });
  try {
    const first = lookAt(file);
    if (!first) return { gone: true, removed: null };
    const before = gitsNow(table, platform);
    // (the pauses are added up: a clock set anew while it waits neither ends nor prolongs this)
    const step = Math.max(1, Math.min(1000, lookMs / 4));
    let waited = 0;
    let lock = lookAt(file);
    while (lock && (waited < lookMs || (!lock.size && now() - lock.mtimeMs < limitMs && waited < limitMs + lookMs))) {
      sleep(step);
      waited += step;
      lock = lookAt(file);
    }
    if (!lock) return { gone: true, removed: null };
    if (!sameFile(lock, first)) return stays('it changed while turbo waited for it, so a git is at work there');
    if (lock.size && !anySize) return stays(`it is not empty (${lock.size} bytes), so git had begun to write in it`);
    const age = now() - lock.mtimeMs;
    if (age < limitMs) return stays(`by its time it is not older than turbo's own time limit for a git command (${ageOf(limitMs)})`);
    let alive = null;
    for (let more = 0; ; more += 5000) {
      const after = gitsNow(table, platform);
      if (!after) return stays('the list of the running programs could not be read, so nobody can tell whether the git that made it still runs');
      alive = (alive ?? [...after]).filter(([pid]) => after.has(pid) && (!before || before.has(pid)));
      if (alive.length && platform === 'win32') {
        const still = neverRan(alive.map(([pid]) => pid));
        alive = alive.filter(([pid]) => !still.has(pid));
      }
      if (!alive.length || more >= gitsMs) break;
      sleep(5000);
    }
    if (alive.length) return stays(`a git that may hold it still runs: ${alive.slice(0, 3).map(([pid, verb]) => `git ${verb} (pid ${pid})`).join(', ')}`);
    const last = lookAt(file);
    if (!last) return { gone: true, removed: null };
    if (!sameFile(last, lock)) return stays('it changed while turbo waited for it, so a git is at work there');
    // (a file some program holds open is refused here on Windows: it stays)
    fs.unlinkSync(file);
    return { gone: true, removed: `${lock.size ? `${lock.size} bytes` : 'empty'}, ${ageOf(age)} old, and no git runs that could hold it` };
  } catch (err) {
    return stays(`it could not be looked at or removed (${err?.code ?? String(err?.message ?? err).split(/\r?\n/)[0]})`);
  }
}
