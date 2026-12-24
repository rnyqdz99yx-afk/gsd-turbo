import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { mainProject, slotFixture } from './helpers/slots.mjs';
import { SlotRefused, depsFile, depsPlan, listSlots, prepareSlot, readSlotRecord, recordDeps, setupSlots, slotPath, slotPaths } from '../lib/slots.mjs';
import { clearInstallFailures, failedInstallFor, installRunning, installState, readInstall, stopInstalls, writeInstall } from '../lib/slot-install.mjs';
import { runInstallHost, runInstallTree } from '../lib/install-host.mjs';
import { killTree } from '../lib/headless.mjs';

const refused = (fn, code, re) => assert.throws(fn, (e) => e instanceof SlotRefused && e.code === code && (!re || re.test(e.message)), `${code} ${re ?? ''}`);
const LOCK = { 'package.json': '{"name":"app","private":true}\n', 'package-lock.json': '{"lockfileVersion":3,"packages":{}}\n' };
const AT = '2026-10-13T12:00:00.000Z';
function ready() {
  const p = mainProject({ files: LOCK });
  const t = slotFixture(p.root);
  setupSlots(p.root, t.config, t.deps);
  return { p, t, s1: slotPath(p.root, t.config, 1), s2: slotPath(p.root, t.config, 2) };
}
const fresh = () => new Date().toISOString();
const running = (slot, extra = {}) => writeInstall(slot, { v: 1, k: 1, pid: process.pid, state: 'running', startedAt: fresh(), beatAt: fresh(), ...extra });
const node = JSON.stringify(process.execPath);

test('a running install holds its slot (installing); prepare refuses it; a stale beat or another state frees it', () => {
  const { p, t, s1 } = ready();
  running(s1);
  assert.deepEqual(listSlots(p.root, t.config, t.deps).map((s) => s.state), ['installing', 'free']);
  refused(() => prepareSlot(p.root, 1, { kind: 'phase', phase: '3' }, t.deps), 'installing', new RegExp(`slot 1 installs its dependencies \\(pid ${process.pid}`));
  running(s1, { beatAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(listSlots(p.root, t.config, t.deps)[0].state, 'free', 'a stale beat is a dead host (pid reuse)');
  assert.equal(installState(s1).state, 'gone');
  for (const state of ['done', 'failed', 'stopped']) {
    running(s1, { state });
    assert.equal(listSlots(p.root, t.config, t.deps)[0].state, 'free');
    assert.equal(installState(s1).state, state);
  }
  assert.equal(installRunning({ state: 'running', pid: 1, beatAt: fresh() }), false);
});

// v0.13.2: the supervisor looks first when a machine wakes; the host beats at its next timer.
test('a living install under an old beat holds its slot for the supervisor until it had the time for its next beat', () => {
  const { p, t, s1 } = ready();
  running(s1, { beatAt: '2026-01-02T00:00:00.000Z' });
  assert.equal(listSlots(p.root, t.config, { ...t.deps, late: true })[0].state, 'installing');
  refused(() => prepareSlot(p.root, 1, { kind: 'phase', phase: '3' }, { ...t.deps, late: true }), 'installing');
  const rec = readInstall(s1);
  const at = (ms, alive = () => true) => installRunning(rec, { late: true, now: Date.now() + ms, alive });
  assert.deepEqual([at(20000), at(40000), at(60000), at(0, () => false)], [true, true, false, false]);
  assert.equal(installState(s1, { late: true }).state, 'gone', 'silent for good');
});

test('prepare with a background installer: no job, no install in the call; once the host recorded the deps the next prepare records the job', () => {
  const { p, t, s1 } = ready();
  const launched = [];
  const bg = { ...t.deps, background: (o) => { launched.push(o); return { pid: 4242 }; }, failedInstall: () => null };
  const r = prepareSlot(p.root, 1, { kind: 'phase', phase: '3' }, bg);
  assert.deepEqual([r.installing, r.branch, readSlotRecord(s1).job, t.calls.length], [{ pid: 4242, dirs: [''] }, 'turbo/p3', null, 0]);
  assert.deepEqual([launched.length, launched[0].k, launched[0].slot, launched[0].job.branch, launched[0].plan.map((x) => x.command)], [1, 1, s1, 'turbo/p3', ['npm ci']]);
  // the host's work
  for (const x of launched[0].plan) recordDeps(s1, x, AT);
  writeInstall(s1, { v: 1, k: 1, pid: 4242, state: 'done', startedAt: AT, beatAt: AT });
  const again = prepareSlot(p.root, 1, { kind: 'phase', phase: '3' }, bg);
  assert.equal(again.installing, undefined);
  assert.deepEqual(again.deps, [{ dir: '', lockfile: 'package-lock.json', command: 'npm ci', action: 'unchanged' }]);
  assert.equal(readSlotRecord(s1).job.state, 'active');
  assert.equal(readInstall(s1), null, 'the spent done record goes with the job');
  assert.equal(launched.length, 1);
});

test('a lockfile whose install failed lately is refused at once, naming the way out; start or resume clears it', () => {
  const { p, t, s1, s2 } = ready();
  const sha = depsPlan(s1, t.config)[0].sha256;
  writeInstall(s2, { v: 1, k: 2, pid: 7, state: 'failed', startedAt: AT, endedAt: AT, failed: { dir: '', command: 'npm ci', code: 1, tail: 'made no progress: no output for 10 min', sha } });
  const paths = slotPaths(p.root, t.config);
  assert.deepEqual(failedInstallFor(paths, [sha]), { k: 2, at: AT, dir: '', command: 'npm ci', code: 1, tail: 'made no progress: no output for 10 min', sha });
  assert.equal(failedInstallFor(paths, ['other']), null);
  const launched = [];
  const bg = { ...t.deps, background: (o) => { launched.push(o); return { pid: 1 }; }, failedInstall: (shas) => failedInstallFor(paths, shas) };
  refused(() => prepareSlot(p.root, 1, { kind: 'phase', phase: '3' }, bg), 'install', /npm ci in the project root failed in slot 2 at .* \(made no progress: no output for 10 min\); turbo does not run it again for the same lockfile until turbo-run start or resume/);
  assert.equal(launched.length, 0);
  running(s1);
  assert.deepEqual(clearInstallFailures(paths), [2]);
  assert.equal(readInstall(s2), null);
  assert.equal(readInstall(s1).state, 'running', 'a running install is never cleared');
});

test('stop ends every running install by its pid and marks it stopped', () => {
  const { p, t, s1, s2 } = ready();
  running(s1, { k: 1 });
  writeInstall(s2, { v: 1, k: 2, pid: process.pid, state: 'failed' });
  const killed = [];
  const ended = stopInstalls(slotPaths(p.root, t.config), { kill: (pid) => killed.push(pid) });
  assert.deepEqual([ended, killed], [[{ k: 1, pid: process.pid }], [process.pid]]);
  assert.equal(readInstall(s1).state, 'stopped');
  assert.equal(readInstall(s2).state, 'failed');
});

test('runInstallTree: the exit code and the last output; a quiet or too long install ends with its tree and its reason', async () => {
  const out = [];
  const ok = await runInstallTree(`${node} -e "console.log('added 3 packages')"`, { cwd: process.cwd(), write: (s) => out.push(s) });
  assert.deepEqual([ok.code, ok.tail, ok.reason], [0, 'added 3 packages', null]);
  assert.match(out.join(''), /added 3 packages/);
  const bad = await runInstallTree(`${node} -e "console.error('npm ERR! 400'); process.exit(3)"`, { cwd: process.cwd(), write: () => {} });
  assert.deepEqual([bad.code, bad.tail], [3, 'npm ERR! 400']);
  const killed = [];
  const kill = (pid) => { killed.push(pid); killTree(pid); };
  const quiet = await runInstallTree(`${node} -e "console.log('start'); setTimeout(() => {}, 20000)"`, { cwd: process.cwd(), quietMs: 300, timeoutMs: 60000, kill, write: () => {} });
  assert.equal(quiet.code, 1);
  assert.match(quiet.tail, /^made no progress: no output for 0 min; last output: start$/);
  const long = await runInstallTree(`${node} -e "setInterval(() => console.log('.'), 50)"`, { cwd: process.cwd(), quietMs: 60000, timeoutMs: 400, kill, write: () => {} });
  assert.match(long.tail, /^timed out after 0 min/);
  assert.equal(killed.length, 2);
});

test('runInstallTree: the time the machine slept is neither the install\'s nor its silence', async (t) => {
  const real = Date.now;
  let shift = 0;
  t.after(() => { Date.now = real; });
  Date.now = () => real() + shift;
  setTimeout(() => { shift = 8 * 3600000; }, 300);
  const r = await runInstallTree(`${node} -e "setTimeout(() => console.log('added 3 packages'), 2500)"`, { cwd: process.cwd(), quietMs: 4000, timeoutMs: 30000, write: () => {} });
  assert.deepEqual([r.code, r.tail], [0, 'added 3 packages']);
});

test('#27 runInstallTree on Windows with the logon PATH runs Git Bash by its path, never WSL\'s launcher; with only the launcher nothing runs', async () => {
  const calls = [];
  const spawn = (cmd, args) => {
    calls.push([cmd, args]);
    const child = new EventEmitter();
    setImmediate(() => child.emit('close', 0));
    return child;
  };
  const exists = (f) => [String.raw`C:\Windows\System32\bash.exe`, String.raw`C:\Program Files\Git\cmd\git.exe`, String.raw`C:\Program Files\Git\bin\bash.exe`].includes(f);
  const cwd = String.raw`D:\work\app\lane-1`;
  const ok = await runInstallTree('npm ci', { cwd, platform: 'win32', env: { PATH: String.raw`C:\Windows\System32;C:\Program Files\Git\cmd` }, exists, spawn, write: () => {} });
  assert.deepEqual([ok.code, calls], [0, [[String.raw`C:\Program Files\Git\bin\bash.exe`, ['-c', 'npm ci']]]]);
  const wsl = await runInstallTree('npm ci', { cwd, platform: 'win32', env: { PATH: String.raw`C:\Windows\System32` }, exists, spawn, write: () => {} });
  assert.equal(wsl.code, 1);
  assert.match(wsl.tail, /^C:\\Windows\\System32\\bash\.exe is WSL's launcher, and no Git Bash was found: .*install Git for Windows, or start turbo from Git Bash$/);
  assert.equal(calls.length, 1, 'nothing was started');
});

test('the host installs, records each directory and writes done; a failure is written with its lockfile hash; a stopped record stays stopped', async () => {
  const { p, t, s1 } = ready();
  const logs = [];
  const base = { config: t.config, pid: 4242, waitMs: 1, beatMs: 10000, now: () => new Date(AT), log: (l) => logs.push(l) };
  assert.equal(await runInstallHost(p.root, 1, base), 1, 'no record for this pid');
  writeInstall(s1, { v: 1, k: 1, pid: 4242, state: 'running', startedAt: AT, beatAt: AT });
  const ran = [];
  assert.equal(await runInstallHost(p.root, 1, { ...base, run: async (command, o) => { ran.push([command, o.cwd]); return { code: 0, tail: '' }; } }), 0);
  assert.deepEqual(ran, [['npm ci', s1]]);
  assert.deepEqual([readInstall(s1).state, readInstall(s1).endedAt], ['done', AT]);
  assert.equal(JSON.parse(fs.readFileSync(depsFile(s1), 'utf8')).entries[''].command, 'npm ci');
  fs.rmSync(depsFile(s1));
  const sha = depsPlan(s1, t.config)[0].sha256;
  writeInstall(s1, { v: 1, k: 1, pid: 4242, state: 'running', startedAt: AT, beatAt: AT });
  assert.equal(await runInstallHost(p.root, 1, { ...base, run: async () => ({ code: 1, tail: 'timed out after 30 min' }) }), 1);
  assert.deepEqual(readInstall(s1).failed, { dir: '', command: 'npm ci', code: 1, tail: 'timed out after 30 min', sha });
  assert.equal(fs.existsSync(depsFile(s1)), false);
  writeInstall(s1, { v: 1, k: 1, pid: 4242, state: 'running', startedAt: AT, beatAt: AT });
  await runInstallHost(p.root, 1, { ...base, run: async () => { writeInstall(s1, { ...readInstall(s1), state: 'stopped' }); return { code: 1, tail: 'killed' }; } });
  assert.equal(readInstall(s1).state, 'stopped');
  assert.ok(logs.some((l) => /slot 1: npm ci in the project root failed \(exit 1\)/.test(l)));
  assert.ok(!fs.existsSync(path.join(s1, 'node_modules', '.never')));
});
