import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpDir } from './helpers/tmp.mjs';
import { prepareStand, startStand, standDir, STAND_HOST } from '../lib/uat-stand.mjs';

// v0.10.2 item 1: the uat role started the stand by hand with `shell: true, detached: true`. On Windows a detached
// child has no console, so the shell's console child (the app) opened a VISIBLE console window that took the focus on
// the owner's desktop. turbo now starts the stand itself: on Windows a detached, window-less node host runs the
// command through the shell with windowsHide and pipes (CREATE_NO_WINDOW); elsewhere the shell leads its own group.

function fakeSpawn() {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { pid: 4242, unref() { calls.at(-1).unref = true; }, on() {} };
  };
  return { calls, spawn };
}

test('startStand on Windows: a detached node host, never a detached shell', () => {
  const root = tmpDir('st');
  const { dataDir } = prepareStand(root, '3');
  const f = fakeSpawn();
  const r = startStand(root, '3', { command: 'npm run dev', spawn: f.spawn, platform: 'win32', env: { PATH: 'x' } });
  assert.equal(f.calls.length, 1);
  const [c] = f.calls;
  assert.equal(c.cmd, process.execPath);
  assert.deepEqual(c.args, [STAND_HOST, 'npm run dev']);
  assert.equal(c.opts.detached, true);
  assert.equal(c.opts.windowsHide, true);
  assert.notEqual(c.opts.shell, true, 'a detached shell gives the app a visible console');
  assert.equal(c.opts.stdio[0], 'ignore');
  assert.equal(typeof c.opts.stdio[1], 'number');
  assert.equal(c.opts.stdio[1], c.opts.stdio[2]);
  assert.equal(c.opts.env.DATA_DIR, dataDir);
  assert.equal(c.opts.env.PATH, 'x');
  assert.equal(c.unref, true);
  assert.equal(r.pid, 4242);
  assert.equal(fs.readFileSync(path.join(standDir(root, '3'), 'stand.pid'), 'utf8').trim(), '4242');
  assert.equal(r.log, path.join(standDir(root, '3'), 'stand.log'));
});

test('startStand elsewhere: the shell itself, detached, leads its own process group', () => {
  const root = tmpDir('st');
  const { dataDir } = prepareStand(root, '3');
  const f = fakeSpawn();
  startStand(root, '3', { command: 'npm run dev', spawn: f.spawn, platform: 'linux', env: {} });
  const [c] = f.calls;
  assert.equal(c.cmd, 'npm run dev');
  assert.equal(c.opts.shell, true);
  assert.equal(c.opts.detached, true);
  assert.equal(c.opts.windowsHide, true);
  assert.equal(c.opts.env.DATA_DIR, dataDir);
});

test('startStand refuses an unprepared stand and an empty command', () => {
  const root = tmpDir('st');
  const f = fakeSpawn();
  assert.throws(() => startStand(root, '3', { command: 'npm run dev', spawn: f.spawn }), /prepare/);
  prepareStand(root, '3');
  assert.throws(() => startStand(root, '3', { command: '  ', spawn: f.spawn }), /command/);
  assert.equal(f.calls.length, 0);
});

test('the stand host runs its command through the shell and exits with its code', () => {
  const r = spawnSync(process.execPath, [STAND_HOST, 'node -e "console.log(\'up\');process.exit(3)"'], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(r.status, 3);
  assert.match(r.stdout, /up/);
});

test('startStand really starts the command with DATA_DIR and returns at once', async () => {
  const root = tmpDir('st');
  const { dataDir } = prepareStand(root, '3');
  const script = path.join(root, 'app.js');
  fs.writeFileSync(script, "require('fs').writeFileSync(require('path').join(process.env.DATA_DIR, 'up'), 'yes'); console.log('started');\n");
  const r = startStand(root, '3', { command: `node "${script.replace(/\\/g, '/')}"` });
  assert.ok(Number.isInteger(r.pid) && r.pid > 1);
  const up = path.join(dataDir, 'up');
  for (let i = 0; i < 100 && !fs.existsSync(up); i++) await new Promise((res) => setTimeout(res, 100));
  assert.equal(fs.readFileSync(up, 'utf8'), 'yes');
  for (let i = 0; i < 50 && !/started/.test(fs.readFileSync(r.log, 'utf8')); i++) await new Promise((res) => setTimeout(res, 100));
  assert.match(fs.readFileSync(r.log, 'utf8'), /started/);
});
