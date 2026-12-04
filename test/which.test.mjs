import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveBash, whichAbsolute, wslOnly } from '../lib/which.mjs';

test('a program is found only in absolute PATH directories outside the project: never the project, a relative or an empty entry (POSIX)', () => {
  const files = new Set(['/proj/git', '/proj/bin/git', 'bin/git', '/usr/local/bin/git', '/usr/bin/git']);
  const exists = (f) => files.has(f);
  assert.equal(whichAbsolute('git', { env: { PATH: ':.:bin:/proj:/proj/bin:/usr/local/bin:/usr/bin' }, platform: 'linux', exclude: ['/proj'], exists }), '/usr/local/bin/git');
  assert.equal(whichAbsolute('git', { env: { PATH: '/opt:/srv' }, platform: 'linux', exists }), null);
  assert.equal(whichAbsolute('git', { env: {}, platform: 'linux', exists }), null);
});

test('on Windows the program is <name>.exe in an absolute PATH directory outside the project, compared without case; Path is read as PATH', () => {
  const files = new Set(['C:\\work\\git.exe', 'C:\\work\\tools\\git.exe', 'C:\\Program Files\\Git\\cmd\\git.exe', '\\\\srv\\share\\git.exe']);
  const exists = (f) => files.has(f);
  const env = { Path: '.;;tools;C:\\work;C:\\work\\tools;"C:\\Program Files\\Git\\cmd";\\\\srv\\share' };
  assert.equal(whichAbsolute('git', { env, platform: 'win32', exclude: ['c:\\WORK'], exists }), 'C:\\Program Files\\Git\\cmd\\git.exe');
  assert.equal(whichAbsolute('git', { env: { PATH: '\\\\srv\\share' }, platform: 'win32', exists }), '\\\\srv\\share\\git.exe');
  assert.equal(whichAbsolute('git', { env: { PATH: '\\rooted;relative' }, platform: 'win32', exists: () => true }), null, 'a drive-relative or relative entry is never used');
});

// #27: a supervisor autostart starts at logon has the logon PATH: System32 (WSL's launcher bash.exe) first, Git only as
// <Git>\cmd. Every bash -c of turbo must still run in Git Bash.
const GIT = String.raw`C:\Program Files\Git`;
const SYS = String.raw`C:\Windows\System32`;
const STORE = String.raw`D:\apps\Microsoft\WindowsApps`;
const has = (...files) => (f) => files.includes(f);

test('#27 resolveBash on Windows: Git Bash next to the git.exe in PATH, ahead of WSL\'s launcher; bin before usr\\bin', () => {
  const logon = { PATH: `${SYS};C:\\Windows;${GIT}\\cmd` };
  const all = has(`${SYS}\\bash.exe`, `${GIT}\\cmd\\git.exe`, `${GIT}\\bin\\bash.exe`, `${GIT}\\usr\\bin\\bash.exe`);
  assert.deepEqual(resolveBash({ env: logon, platform: 'win32', exists: all }), { bash: `${GIT}\\bin\\bash.exe`, wsl: null });
  assert.deepEqual(resolveBash({ env: logon, platform: 'win32', exists: has(`${SYS}\\bash.exe`, `${GIT}\\cmd\\git.exe`, `${GIT}\\usr\\bin\\bash.exe`) }), { bash: `${GIT}\\usr\\bin\\bash.exe`, wsl: null });
  // a Git Bash shell: git from mingw64\bin, usr\bin first in PATH; the same Git's bin\bash.exe
  const shell = { Path: `${GIT}\\usr\\bin;${GIT}\\mingw64\\bin;${SYS}` };
  assert.deepEqual(resolveBash({ env: shell, platform: 'win32', exists: has(`${GIT}\\mingw64\\bin\\git.exe`, `${GIT}\\bin\\bash.exe`, `${GIT}\\usr\\bin\\bash.exe`, `${SYS}\\bash.exe`) }), { bash: `${GIT}\\bin\\bash.exe`, wsl: null });
  assert.deepEqual(resolveBash({ env: { PATH: `${GIT}\\bin` }, platform: 'win32', exists: has(`${GIT}\\bin\\git.exe`, `${GIT}\\bin\\bash.exe`) }), { bash: `${GIT}\\bin\\bash.exe`, wsl: null });
});

test('#27 resolveBash on Windows: without Git, the first bash.exe in PATH that is no launcher; with only launchers none, naming the launcher', () => {
  const launchers = [`${SYS}\\bash.exe`, `${STORE}\\bash.exe`, String.raw`C:\Windows\Sysnative\bash.exe`];
  const env = { PATH: `${STORE};${SYS};C:\\Windows\\Sysnative;C:\\msys64\\usr\\bin` };
  assert.deepEqual(resolveBash({ env, platform: 'win32', exists: has(...launchers, String.raw`C:\msys64\usr\bin\bash.exe`) }), { bash: String.raw`C:\msys64\usr\bin\bash.exe`, wsl: null });
  assert.deepEqual(resolveBash({ env, platform: 'win32', exists: has(...launchers) }), { bash: null, wsl: `${STORE}\\bash.exe` });
  assert.deepEqual(resolveBash({ env: { PATH: SYS }, platform: 'win32', exists: has(...launchers) }), { bash: null, wsl: `${SYS}\\bash.exe` });
  // a git.exe whose Git has no bash (MinGit) adds none
  assert.deepEqual(resolveBash({ env: { PATH: `${SYS};D:\\mingit\\cmd` }, platform: 'win32', exists: has(`${SYS}\\bash.exe`, String.raw`D:\mingit\cmd\git.exe`) }), { bash: null, wsl: `${SYS}\\bash.exe` });
  assert.deepEqual(resolveBash({ env: { PATH: '' }, platform: 'win32', exists: () => true }), { bash: null, wsl: null });
});

test('#27 resolveBash never takes a git.exe or bash.exe from inside the project; elsewhere than Windows it is bash from PATH, as before', () => {
  const proj = String.raw`D:\work\app`;
  const env = { PATH: `${proj}\\tools;${SYS}` };
  assert.deepEqual(resolveBash({ env, platform: 'win32', exclude: [proj], exists: has(`${proj}\\tools\\git.exe`, `${proj}\\bin\\bash.exe`, `${proj}\\tools\\bash.exe`, `${SYS}\\bash.exe`) }), { bash: null, wsl: `${SYS}\\bash.exe` });
  for (const platform of ['linux', 'darwin']) {
    assert.deepEqual(resolveBash({ env: { PATH: '/usr/bin' }, platform, exists: () => { throw new Error('not looked up'); } }), { bash: 'bash', wsl: null }, platform);
  }
  assert.equal(wslOnly(`${SYS}\\bash.exe`), String.raw`C:\Windows\System32\bash.exe is WSL's launcher, and no Git Bash was found: turbo runs commands through Git Bash; install Git for Windows, or start turbo from Git Bash`);
});
