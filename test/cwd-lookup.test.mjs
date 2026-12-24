import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { sessionFreeEnv } from '../lib/claude.mjs';
import { headlessEnv } from '../lib/headless.mjs';
import { noCwdLookup, outsideEnv, programInTheWay } from '../lib/which.mjs';
import { tmpDir } from './helpers/tmp.mjs';

// v0.13.3: Windows looks for a bare program name in the working directory first, which is the project's. turbo's own
// programs are the ones of this computer.
const CLI = path.resolve('bin/turbo-run.mjs');
const VAR = 'NoDefaultCurrentDirectoryInExePath';
const WINDOWS = process.platform === 'win32';
const PATH_KEY = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';

test('on Windows turbo switches the look into the working directory off for itself; a value somebody set stays; elsewhere nothing', () => {
  const env = { PATH: 'x' };
  noCwdLookup({ env, platform: 'win32' });
  assert.ok(env[VAR]);
  const theirs = { [VAR]: '1' };
  noCwdLookup({ env: theirs, platform: 'win32' });
  assert.deepEqual(theirs, { [VAR]: '1' });
  const nix = {};
  noCwdLookup({ env: nix, platform: 'linux' });
  assert.deepEqual(nix, {});
});

test('the project\'s commands and Claude Code\'s sessions get the environment as it was before turbo', () => {
  const env = { OTHER: '1' };
  noCwdLookup({ env, platform: 'win32' });
  assert.deepEqual([outsideEnv(env), sessionFreeEnv(env), headlessEnv(env)], [{ OTHER: '1' }, { OTHER: '1' }, { OTHER: '1' }]);
  const theirs = { [VAR]: '1', OTHER: '1' };
  assert.deepEqual([outsideEnv(theirs), sessionFreeEnv(theirs)], [theirs, theirs], 'a session of Claude Code has set it for itself');
});

test('a Node that does not know the switch: a program of turbo\'s that lies in the project is named; newer ones and other systems need no look', () => {
  const at = (...files) => (f) => files.includes(f);
  const dirs = [null, 'C:\\w\\my app', 'C:\\w\\my app\\sub'];
  const old = { platform: 'win32', uv: '1.46.0' };
  assert.equal(programInTheWay(dirs, { ...old, exists: at('C:\\w\\my app\\sub\\git.exe') }), 'C:\\w\\my app\\sub\\git.exe');
  assert.equal(programInTheWay(dirs, { ...old, exists: at('C:\\w\\my app\\taskkill.com') }), 'C:\\w\\my app\\taskkill.com');
  // claude is started by its bare name when the PATH has none
  for (const name of ['claude', 'gh', 'node', 'powershell', 'bash', 'reg']) assert.equal(programInTheWay(dirs, { ...old, exists: at(`C:\\w\\my app\\${name}.exe`) }), `C:\\w\\my app\\${name}.exe`);
  assert.equal(programInTheWay(dirs, { ...old, exists: at('C:\\w\\my app\\git', 'C:\\w\\my app\\git.cmd', 'C:\\w\\my app\\tool.exe') }), null);
  for (const o of [{ platform: 'win32', uv: '1.48.0' }, { platform: 'win32', uv: '1.51.0' }, { platform: 'win32', uv: '2.0.0' }, { platform: 'linux', uv: '1.46.0' }]) assert.equal(programInTheWay(dirs, { ...o, exists: () => true }), null, JSON.stringify(o));
});

// A project folder with a space in its name that holds a git.exe and a claude.exe of its own (a small program of Windows
// that answers neither), and a claude on the PATH, as an npm shim.
function planted() {
  const root = path.join(tmpDir('planted'), 'my app');
  fs.mkdirSync(path.join(root, '.planning', 'turbo'), { recursive: true });
  for (const name of ['git.exe', 'claude.exe', 'gh.exe']) fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'whoami.exe'), path.join(root, name));
  const bin = path.join(tmpDir('bin'), 'with space');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'fake.cjs'), "console.log(process.argv[2] === 'agents' ? '[]' : '2.1.291 (Claude Code)');\n");
  fs.writeFileSync(path.join(bin, 'claude.cmd'), '@"%dp0%\\fake.cjs" %*\r\n');
  const env = { ...process.env, TURBO_LANE: '', CLAUDE_CONFIG_DIR: tmpDir('home'), [PATH_KEY]: `${bin};${process.env[PATH_KEY]}` };
  delete env.NODE_TEST_CONTEXT;
  for (const k of Object.keys(env)) if (k.toUpperCase() === VAR.toUpperCase()) delete env[k]; // a terminal, a start at logon
  const cli = (args, more = {}) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: root, env: { ...env, ...more }, encoding: 'utf8', windowsHide: true, timeout: 60000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { root, cli };
}

test('doctor in a project that holds a git.exe and a claude.exe runs the ones of this computer', { skip: !WINDOWS }, () => {
  const { cli } = planted();
  for (const more of [{}, { [VAR]: '1' }]) {
    const checks = Object.fromEntries(JSON.parse(cli(['doctor', '--json'], more).out).checks.map((c) => [c.name, c]));
    assert.deepEqual([checks.git.ok, checks['claude-version'].ok, checks['claude-agents'].ok], [true, true, true], JSON.stringify([more, checks.git, checks['claude-version']]));
    assert.match(checks['claude-version'].detail, /^2\.1\.291/);
  }
});

test('a test command of the project keeps Windows\' own way of finding programs, and a value that was there', { skip: !WINDOWS }, () => {
  const { root, cli } = planted();
  fs.writeFileSync(path.join(root, 'show.cjs'), `console.log('switch: ' + process.env.${VAR});\n`);
  fs.writeFileSync(path.join(root, '.planning', 'turbo', 'config.json'), JSON.stringify({ test: { full: 'node show.cjs' } }));
  assert.match(cli(['test-changed']).out, /switch: undefined/);
  assert.match(cli(['test-changed'], { [VAR]: '1' }).out, /switch: 1/);
});
