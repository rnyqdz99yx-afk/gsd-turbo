import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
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
// gives it. Preloaded with --require: the process reads as Windows, and taskkill is recorded and played by a kill.
function taskkillSpy() {
  const cp = require('node:child_process');
  const fs = require('node:fs');
  Object.defineProperty(process, 'platform', { value: 'win32' });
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

test('the time limit ends the tree with a taskkill that has a time limit of its own (Windows)', () => {
  const dir = tmpDir('tree-spy');
  const log = path.join(dir, 'calls.jsonl');
  const preload = path.join(dir, 'spy.cjs');
  fs.writeFileSync(preload, `(${taskkillSpy})();\n`);
  const r = spawnSync(process.execPath, ['--require', preload, TREE, '500', process.execPath, '-e', 'setTimeout(() => {}, 60000)'], { encoding: 'utf8', timeout: 30000, windowsHide: true, env: { ...process.env, TREE_SPY_LOG: log } });
  assert.equal(r.status, 124, r.stderr);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => c.cmd === 'taskkill');
  assert.deepEqual(calls, [{ cmd: 'taskkill', timeout: 15000 }]);
});

test('within the time limit the command\'s status, stdout and stderr pass through', () => {
  const r = spawnSync(process.execPath, [TREE, '30000', process.execPath, '-e', "process.stdout.write('out'); process.stderr.write('err'); process.exit(3)"], { encoding: 'utf8', windowsHide: true });
  assert.deepEqual([r.status, r.stdout, r.stderr], [3, 'out', 'err']);
});
