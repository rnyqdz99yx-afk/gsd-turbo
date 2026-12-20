import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpDir } from './helpers/tmp.mjs';

const TREE = path.resolve('lib/tree-timeout.mjs');

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('the time limit ends the whole process tree, not only the command', async () => {
  const pidFile = path.join(tmpDir('tree'), 'grandchild.pid');
  // the command starts a grandchild (as git starts a pre-push hook, ssh or a remote helper), then both wait
  const grand = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000);`;
  const child = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grand)}], { stdio: 'ignore' }); setTimeout(() => {}, 60000);`;
  const r = spawnSync(process.execPath, [TREE, '2000', process.execPath, '-e', child], { encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.equal(r.status, 124, r.stderr);
  assert.match(r.stderr, /turbo: timed out/);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  for (let i = 0; i < 50 && alive(pid); i++) await delay(100);
  assert.equal(alive(pid), false, `grandchild ${pid} survived the time limit`);
});

// review 2 of 0.11.10: on Windows the tree is ended with taskkill, which ran with no time limit of its own: one that
// hangs on a loaded machine held the command's time limit open for good. It gets the one lib/headless.mjs killTree
// gives it. Preloaded with --require: taskkill is recorded and played by a kill.
function taskkillSpy() {
  const cp = require('node:child_process');
  const fs = require('node:fs');
  const sync = cp.execFileSync;
  cp.execFileSync = function (cmd, args, opts) {
    fs.appendFileSync(process.env.TREE_SPY_LOG, `${JSON.stringify({ cmd, timeout: opts && opts.timeout !== undefined ? opts.timeout : null })}\n`);
    if (cmd !== 'taskkill') return sync.apply(this, arguments);
    try {
      process.kill(Number(args[args.length - 1]), 'SIGKILL');
    } catch { /* gone already */ }
    return '';
  };
  require('node:module').syncBuiltinESMExports();
}

test('the time limit ends the tree with a taskkill that has a time limit of its own (Windows)', { skip: process.platform !== 'win32' && 'taskkill is Windows\' own' }, () => {
  const dir = tmpDir('tree-spy');
  const log = path.join(dir, 'calls.jsonl');
  const preload = path.join(dir, 'spy.cjs');
  fs.writeFileSync(preload, `(${taskkillSpy})();\n`);
  const r = spawnSync(process.execPath, ['--require', preload, TREE, '500', process.execPath, '-e', 'setTimeout(() => {}, 60000)'], { encoding: 'utf8', timeout: 30000, windowsHide: true, env: { ...process.env, TREE_SPY_LOG: log } });
  assert.equal(r.status, 124, r.stderr);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => c.cmd === 'taskkill');
  assert.deepEqual(calls, [{ cmd: 'taskkill', timeout: 15000 }]);
});

// #42: elsewhere than Windows the command leads its own process group, which a terminal's Ctrl+C, a hang-up or a
// SIGTERM to the wrapper's group never reaches; a wrapper ended by one left the command's tree running (doctor
// --full-test's tests went on in a removed worktree). A catchable signal ends the tree as the time limit does.
test('SIGTERM, SIGINT, SIGHUP or SIGQUIT to the wrapper ends the whole tree, exits 128 + the signal\'s number, and never writes the time limit\'s line', { skip: process.platform === 'win32' && 'node on Windows ends a process it signals without running its handlers' }, async () => {
  const grand = 'setTimeout(() => {}, 60000);';
  const child = `const g = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grand)}], { stdio: 'ignore' }); process.stdout.write(g.pid + '\\n'); setTimeout(() => {}, 60000);`;
  for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129], ['SIGQUIT', 131]]) {
    const w = spawn(process.execPath, [TREE, '60000', process.execPath, '-e', child], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    w.stdout.on('data', (d) => { out += d; });
    w.stderr.on('data', (d) => { err += d; });
    const ended = new Promise((resolve) => w.on('close', (c, s) => resolve([c, s])));
    for (let i = 0; i < 200 && !out.includes('\n'); i++) await delay(50);
    const pid = Number(out.trim());
    assert.ok(pid > 0 && alive(pid), `${signal}: no grandchild (${JSON.stringify(out)}, ${err})`);
    w.kill(signal);
    assert.deepEqual(await ended, [code, null], `${signal}: ${err}`);
    for (let i = 0; i < 50 && alive(pid); i++) await delay(100);
    assert.equal(alive(pid), false, `${signal}: grandchild ${pid} survived`);
    assert.doesNotMatch(err, /turbo: timed out/, signal);
  }
});

test('within the time limit the command\'s status, stdout and stderr pass through', () => {
  const r = spawnSync(process.execPath, [TREE, '30000', process.execPath, '-e', "process.stdout.write('out'); process.stderr.write('err'); process.exit(3)"], { encoding: 'utf8', windowsHide: true });
  assert.deepEqual([r.status, r.stdout, r.stderr], [3, 'out', 'err']);
});
