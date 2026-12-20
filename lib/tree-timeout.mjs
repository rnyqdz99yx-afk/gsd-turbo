#!/usr/bin/env node
// Runs a command under a time limit that ends its whole process tree. git push and git fetch start pre-push hooks, ssh
// and remote helpers as children; a timeout that kills only git would leave them running (spec §6, S2).
// Usage: node tree-timeout.mjs <milliseconds> <command> [args...]
// stdin, stdout and stderr are the command's own. Exit: the command's status; 124 with "turbo: timed out" on stderr
// after the time limit; 127 when the command cannot start; 130, 143, 129 or 131 after SIGINT (on Windows also
// SIGBREAK), SIGTERM, SIGHUP or SIGQUIT.
import { spawn, execFileSync } from 'node:child_process';

const [ms, cmd, ...args] = process.argv.slice(2);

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
let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  killTree(child.pid);
}, Number(ms) || 60000);
// #42: elsewhere than Windows the command leads a process group of its own, which a terminal's Ctrl+C, a hang-up or a
// SIGTERM to the wrapper's group never reaches: a wrapper ended by one left the tree running. A catchable signal ends
// the tree as the time limit does, then the wrapper exits 128 + the signal's number, and says nothing: "turbo: timed
// out" stays the time limit's line alone (lib/build-queue.mjs treeTimedOut reads it). SIGQUIT (Ctrl+\) exists elsewhere
// than Windows and SIGBREAK (Ctrl+Break) on Windows only; where a name is no signal, its listener is never called.
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129], ['SIGQUIT', 131], ['SIGBREAK', 130]]) {
  process.on(signal, () => {
    clearTimeout(timer);
    killTree(child.pid);
    process.exit(code);
  });
}
child.on('error', (e) => {
  clearTimeout(timer);
  process.stderr.write(`${e.code || e.message}\n`);
  process.exit(127);
});
child.on('exit', (code) => {
  clearTimeout(timer);
  if (timedOut) {
    process.stderr.write('turbo: timed out, process tree ended\n');
    process.exit(124);
  }
  process.exit(code ?? 1);
});
