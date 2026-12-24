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
import fs from 'node:fs';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { canReadTree, treeMemory } from './tree-memory.mjs';

const [ms, ...rest] = process.argv.slice(2);
const opt = {};
while (rest[0]?.startsWith('--')) {
  const [, key, value] = /^--([a-z-]+)=(.*)$/s.exec(rest.shift()) ?? [];
  if (key) opt[key] = value;
}
const [cmd, ...args] = rest;

function killTree(pid) {
  try {
    // Windows: taskkill ends the tree; elsewhere the command leads its own process group. Review 2 of 0.11.10: taskkill
    // under a time limit of its own (lib/headless.mjs killTree's), so one that hangs on a loaded machine never holds
    // this time limit open
    if (process.platform === 'win32') execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true, timeout: 15000 });
    else process.kill(-pid, 'SIGKILL');
  } catch {
    // already gone
  }
}

const child = spawn(cmd, args, { stdio: 'inherit', windowsHide: true, detached: process.platform !== 'win32' });
let ended = null; // why the tree was ended, in the words of the last line
const end = (why) => {
  ended ??= why;
  killTree(child.pid);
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
  if (longer > 0 && ranFull()) timer = setTimeout(() => end('timed out'), longer);
  else end('timed out');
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
  if (quiet * LOOK_MS >= silenceMs) end(`no output for ${Number((silenceMs / 60000).toFixed(2))} min`);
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
  const m = await treeMemory(child.pid);
  asking = false;
  // (a look that could not read it, on a machine this short of memory, counts neither way)
  if (!m || ended) return;
  if (m.asked < total * memory || m.resident < (total * memory) / 2) {
    held = 0;
    skip = HELD - 1;
  } else if (++held >= HELD) end(`out of memory (the run asked for ${gb(m.asked)} GB, this machine has ${gb(total)} GB, ${gb(free)} GB of it free)`);
}
const looks = silenceMs || memory ? setInterval(() => {
  // a machine out of memory may need more than one taskkill
  if (ended) return killTree(child.pid);
  if (silenceMs) lookSilence();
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
child.on('exit', (code) => {
  stopWatching();
  if (ended) {
    process.stderr.write(`turbo: ${ended}, process tree ended\n`);
    process.exit(124);
  }
  process.exit(code ?? 1);
});
