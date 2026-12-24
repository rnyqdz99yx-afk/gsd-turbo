// v0.10.2: a slot's dependency install runs off the supervisor's loop. The supervisor starts `turbo-run install-host
// <k>` detached (lib/install-host.mjs) and records it in the slot's .git/turbo-install.json; the host beats there
// while it installs and writes its outcome. While the record runs, the slot reads «installing» (lib/slots.mjs
// slotInfo): no other job takes it, and the supervisor's loop keeps its own heartbeat. The owner's stop ends the
// host's process tree; a failed install is remembered by its lockfile hash until the owner's start or resume.
import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { ensureDir, readJson, writeJsonAtomic } from './fsx.mjs';
import { killTree } from './headless.mjs';
import { beatLate } from './liveness.mjs';
import { processAlive } from './merge-lock.mjs';

export const INSTALL_BEAT_MS = 30 * 1000;
// a record whose beat is older than this is a dead host's, even when its pid runs again (pid reuse)
export const INSTALL_STALE_MS = 3 * 60 * 1000;
// a healthy install prints at least every few seconds (npm's warnings, the browser download's 10 % steps); a slow
// link can stay quiet for minutes between two steps, so the quiet limit is wide
export const INSTALL_QUIET_MS = 10 * 60 * 1000;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const installFile = (slot) => path.join(slot, '.git', 'turbo-install.json');
export function readInstall(slot) {
  const rec = readJson(installFile(slot), null);
  return isObj(rec) ? rec : null;
}
export const writeInstall = (slot, rec) => writeJsonAtomic(installFile(slot), rec);
export function removeInstall(slot) {
  fs.rmSync(installFile(slot), { force: true });
}

// A record that runs now: its pid lives and its beat is fresh. late (the supervisor's, which looks again and again): a
// living pid under an old beat has a beat and a half to beat again (v0.13.2, lib/liveness.mjs beatLate): a machine that
// slept woke to such a record, the slot read as free, and a second npm ci emptied node_modules under the first.
export function installRunning(rec, { now = Date.now(), alive = processAlive, staleMs = INSTALL_STALE_MS, late = false } = {}) {
  if (rec?.state !== 'running' || !Number.isInteger(rec.pid) || rec.pid <= 1) return false;
  const beat = Date.parse(rec.beatAt || rec.startedAt);
  if (!Number.isFinite(beat) || !alive(rec.pid)) return false;
  return now - beat < staleMs || (late && beatLate(`install|${rec.log ?? rec.k}|${rec.pid}|${beat}`, { now, lateMs: 1.5 * INSTALL_BEAT_MS }));
}

// The slot's install as the supervisor sees it: running, done, failed, stopped, gone (a running record whose host is
// dead) or none.
export function installState(slot, opts = {}) {
  const rec = readInstall(slot);
  if (!rec) return { state: 'none', rec: null };
  if (rec.state === 'running') return { state: installRunning(rec, opts) ? 'running' : 'gone', rec };
  return { state: ['done', 'failed', 'stopped'].includes(rec.state) ? rec.state : 'gone', rec };
}

// Starts the host detached and window-less, its output appended to logFile, and records it. plan: the depsPlan
// entries to install. -> { pid }
export function launchInstall({ root, slot, k, job, plan, script, logFile, node = process.execPath, spawn = nodeSpawn, now = () => new Date() }) {
  ensureDir(path.dirname(logFile));
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const fd = fs.openSync(logFile, 'a');
  let child;
  try {
    child = spawn(node, [script, 'install-host', String(k), '--project', root], { cwd: slot, env, detached: true, windowsHide: true, stdio: ['ignore', fd, fd] });
  } finally {
    fs.closeSync(fd);
  }
  child.on?.('error', () => {}); // a spawn failure shows as a dead pid
  if (!Number.isInteger(child.pid) || child.pid <= 1) throw new Error(`the dependency install of slot ${k} did not start`);
  const at = now().toISOString();
  writeInstall(slot, { v: 1, k, pid: child.pid, state: 'running', startedAt: at, beatAt: at, job, dirs: plan.map((p) => p.dir), shas: plan.map((p) => p.sha256), log: logFile });
  child.unref?.();
  return { pid: child.pid };
}

// A failed install of one of these lockfile hashes in any of the slots: { k, dir, command, code, tail, sha, at } or
// null. It stays until the owner's start or resume (clearInstallFailures).
export function failedInstallFor(slotPaths, shas) {
  for (const p of slotPaths) {
    const rec = readInstall(p);
    if (rec?.state === 'failed' && isObj(rec.failed) && shas.includes(rec.failed.sha)) return { k: rec.k, at: rec.endedAt, ...rec.failed };
  }
  return null;
}

// The owner's start or resume: the failed records go, so the install runs again. -> the slot numbers cleared.
export function clearInstallFailures(slotPaths) {
  const cleared = [];
  for (const p of slotPaths) {
    const rec = readInstall(p);
    if (rec?.state !== 'failed') continue;
    removeInstall(p);
    cleared.push(rec.k);
  }
  return cleared;
}

// The owner's stop: every running host's tree ends, its record marked stopped. -> [{ k, pid }]
export function stopInstalls(slotPaths, { kill = killTree, now = () => new Date(), running = installRunning } = {}) {
  const ended = [];
  for (const p of slotPaths) {
    const rec = readInstall(p);
    if (!running(rec)) continue;
    kill(rec.pid);
    writeInstall(p, { ...rec, state: 'stopped', endedAt: now().toISOString() });
    ended.push({ k: rec.k, pid: rec.pid });
  }
  return ended;
}
