#!/usr/bin/env node
// Runs a command under a time limit that ends its whole process tree. git push and git fetch start pre-push hooks, ssh
// and remote helpers as children; a timeout that kills only git would leave them running (spec §6, S2).
// Usage: node tree-timeout.mjs <milliseconds> [guards] <command> [args...]
// stdin, stdout and stderr are the command's own. Exit: the command's status; 124 with "turbo: timed out" on stderr
// after the time limit; 127 when the command cannot start; 130, 143, 129 or 131 after SIGINT (on Windows also
// SIGBREAK), SIGTERM, SIGHUP or SIGQUIT.
// v0.13.1 (#39: a hung test held the machine for the whole time limit and grew to 18.7 GB): two guards, each only when
// asked for (a test run asks, lib/build-queue.mjs testGuards; git, a preflight and a refresh do not). A guard ends the
// tree as the time limit does, exit 124, its own words in place of "timed out":
// --silence-ms=<n> --log=<file>  the run wrote nothing for that long. Read from the size of the file its output goes to:
//   a pipe through this wrapper would change how runners print.
// --memory-pct=<n>  the run eats the machine's memory (below).
// --look-ms=<n>  the time between two looks of either guard (a minute; tests shorten it).
// v0.13.3 (#63): --full-ms=<n> --full-line=<pattern> --log=<file>  a run whose output has a line like that by the time limit has
// n milliseconds instead: what a test run turned out to be, the whole suite or a few files, only its own first lines say.
// #67: with --log the time limit's line also says for how long the run had written nothing when its time was over: whether it hung or
// was still at work decides which limit its next try gets (lib/build-queue.mjs atWork).
// v0.13.3 (#64): --whole-tree=<file>  (<file>: a note that no job can be had here, lib/win-job.mjs NO_JOB) Windows, a test run: its processes are kept in a job object (lib/win-job.mjs), for no parent pid
// leads from a Git Bash to the program it started. The last line of an ended test run then says what a second look found:
// «process tree ended» when nothing of it is left; what could not be ended, by pid and name; or, where only parent pids could tell
// (no job), that Windows links no more to it. A run whose job went before its end has no result: exit 124 too (JOB_GONE).
import fs from 'node:fs';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { canReadTree, treeMemory } from './tree-memory.mjs';
import { JOB_GONE, JOIN_ENV, endLinked, openJob } from './win-job.mjs';

const [ms, ...rest] = process.argv.slice(2);
const opt = {};
while (rest[0]?.startsWith('--')) {
  const [, key, value = true] = /^--([a-z-]+)(?:=(.*))?$/s.exec(rest.shift()) ?? [];
  if (key) opt[key] = value;
}
const [cmd, ...args] = rest;

const windows = process.platform === 'win32';
function killTree(pid) {
  try {
    // Windows: taskkill ends the tree; elsewhere the command leads its own process group. Review 2 of 0.11.10: taskkill
    // under a time limit of its own (lib/headless.mjs killTree's), so one that hangs on a loaded machine never holds
    // this time limit open
    if (windows) execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true, timeout: 15000 });
    else process.kill(-pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

const whole = windows && opt['whole-tree'];
const leaveNote = (why) => {
  try {
    fs.writeFileSync(whole, why);
  } catch { /* then the next run asks again */ }
};
const job = whole && !fs.existsSync(whole) ? openJob({ silent: () => leaveNote('silent') }) : null;
let joined = false;
// (detached, with the job: what this process starts itself is in Node's own job, which ends with it, lib/win-job.mjs joinRun. The
// run's own children are all started without a window)
const child = spawn(cmd, args, job ? { stdio: ['inherit', 'inherit', 'inherit', 'ipc'], windowsHide: true, detached: true, env: { ...process.env, [JOIN_ENV]: '1' } } : { stdio: 'inherit', windowsHide: true, detached: !windows });
if (job) {
  child.on('message', async ({ join }) => {
    joined = await job.add(join);
    if (child.connected) child.send('go', () => {});
  });
}
let gone = false; // the command itself has ended
let ended = null; // why the tree was ended, in the words of the last line
const words = (left) => (left.length ? `process tree not ended, still there: ${left.join(', ')}` : 'process tree ended');
// The whole tree ended and looked for again -> the words for it
async function endTree() {
  if (!whole) {
    killTree(child.pid);
    return words([]);
  }
  // (the run itself first, so that it starts nothing more; it is in no job: its tests are)
  if (joined) child.kill();
  const left = joined ? await job.end() : null;
  if (left) return words(left);
  const linked = gone ? [] : await endLinked(child.pid);
  if (!linked) killTree(child.pid);
  return linked?.length ? words(linked) : 'process tree ended as far as Windows links it';
}
const end = async (why) => {
  if (ended) return;
  ended = why;
  let said = await endTree();
  // (a machine out of memory may need more than one try)
  for (let i = 0; !gone && i < 10; i++) {
    await delay(500);
    if (!gone) said = await endTree();
  }
  stopWatching();
  process.stderr.write(`turbo: ${why}, ${gone ? said : words([`${child.pid} (the command itself)`])}\n`);
  process.exit(124);
};
const limit = Number(ms) || 60000;
const longer = (Number(opt['full-ms']) || 0) - limit;
function ranFull() {
  const head = Buffer.alloc(65536);
  try {
    const fd = fs.openSync(opt.log, 'r');
    try {
      return new RegExp(opt['full-line'], 'm').test(head.toString('utf8', 0, fs.readSync(fd, head, 0, head.length, 0)));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false; // no log: nothing is known of the run
  }
}
let timer = setTimeout(() => {
  if (longer > 0 && ranFull()) timer = setTimeout(() => end(timedOut()), longer);
  else end(timedOut());
}, limit);

// The guards (#39). Both count looks, never the clock: a computer that slept wakes to one look, not to hours of silence.
// Memory: a run is ended only when all of this holds at HELD looks in a row, so that no healthy run is:
// - the machine is short of memory: less than SHORT of it is free. Free alone never tells more: Windows moves pages out
//   to keep some free (seen on 32 GB whose programs had asked for 48: 2 to 6 % stayed free for minutes);
// - the run itself asked for more than --memory-pct of the machine's memory (100: more than the machine has, whatever
//   else runs) and at least half of that is in RAM.
// Reading the free memory costs nothing. The tree's own use costs a process on Windows, so it is asked only while the
// machine is short, and every fifth look once the run turned out not to be the cause.
const LOOK_MS = Number(opt['look-ms']) || 60000;
const HELD = 5;
const SHORT = 0.1;
const silenceMs = opt.log ? Number(opt['silence-ms']) || 0 : 0;
const memory = canReadTree() ? (Number(opt['memory-pct']) || 0) / 100 : 0;
const gb = (n) => (n / 2 ** 30).toFixed(1);
const minutes = (ms) => Number((ms / 60000).toFixed(2));
let size = null;
let quiet = 0;
let held = 0;
let skip = 0;
let asking = false;
function lookSilence() {
  let now = null;
  try {
    now = fs.statSync(opt.log).size;
  } catch { /* no log: nothing is known of its silence */ }
  quiet = now !== null && now === size ? quiet + 1 : 0;
  size = now;
  if (silenceMs && quiet * LOOK_MS >= silenceMs) end(`no output for ${minutes(silenceMs)} min`);
}
function timedOut() {
  const silent = minutes(quiet * LOOK_MS);
  return `timed out${silent ? ` (no output in its last ${silent} min)` : ''}`;
}
async function lookMemory() {
  const [free, total] = [os.freemem(), os.totalmem()];
  if (free >= total * SHORT) {
    held = 0;
    return;
  }
  if (asking) return;
  if (skip > 0) {
    skip--;
    return;
  }
  asking = true;
  const m = await treeMemory(child.pid, { more: (joined && (await job.members())) || [] });
  asking = false;
  // (a look that could not read it, on a machine this short of memory, counts neither way)
  if (!m || ended) return;
  if (m.asked < total * memory || m.resident < (total * memory) / 2) {
    held = 0;
    skip = HELD - 1;
  } else if (++held >= HELD) end(`out of memory (the run asked for ${gb(m.asked)} GB, this machine has ${gb(total)} GB, ${gb(free)} GB of it free)`);
}
const looks = opt.log || memory ? setInterval(() => {
  if (ended) return;
  if (opt.log) lookSilence();
  if (memory && !ended) lookMemory();
}, LOOK_MS) : null;
const stopWatching = () => {
  clearTimeout(timer);
  clearInterval(looks);
};

// #42: elsewhere than Windows the command leads a process group of its own, which a terminal's Ctrl+C, a hang-up or a
// SIGTERM to the wrapper's group never reaches: a wrapper ended by one left the tree running. A catchable signal ends
// the tree as the time limit does, then the wrapper exits 128 + the signal's number, and says nothing: "turbo: timed
// out" stays the time limit's line alone (lib/build-queue.mjs treeTimedOut reads it). SIGQUIT (Ctrl+\) exists elsewhere
// than Windows and SIGBREAK (Ctrl+Break) on Windows only; where a name is no signal, its listener is never called.
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129], ['SIGQUIT', 131], ['SIGBREAK', 130]]) {
  process.on(signal, () => {
    stopWatching();
    killTree(child.pid);
    process.exit(code);
  });
}
child.on('error', (e) => {
  stopWatching();
  process.stderr.write(`${e.code || e.message}\n`);
  process.exit(127);
});
child.on('exit', async (code) => {
  gone = true;
  if (ended) return; // (end says so once nothing of it is left)
  stopWatching();
  if (joined && !(await job.free())) {
    // v0.13.4: ended like a run a limit ends, exit 124 and a line of its own: it names no red test and says nothing of the code, so
    // it runs once more and no fixer is sent (before, exit 1 read as a red run). And without a job from here on: what took the
    // holder away once (a virus scanner, somebody who ended it) would take it away again
    leaveNote('gone');
    process.stderr.write(`turbo: ${JOB_GONE}, process tree ended\n`);
    process.exit(124);
  }
  process.exit(code ?? 1);
});
