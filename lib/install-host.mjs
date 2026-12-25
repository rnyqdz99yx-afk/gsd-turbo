// v0.10.2: `turbo-run install-host <k> --project <root>`, the supervisor's detached child (lib/slot-install.mjs
// launchInstall). It installs the slot's changed dependency directories one after another, beats in the slot's
// .git/turbo-install.json, records each finished directory in turbo-deps.json (lib/slots.mjs recordDeps), and writes
// done or failed. An install ends with its whole process tree when it runs longer than lanes.install timeout
// (INSTALL_TIMEOUT_MS) or prints nothing for INSTALL_QUIET_MS. The install runs through bash with windowsHide and
// piped output, as test.full does: the shell and what it starts share one console that has no window.
import { spawn as nodeSpawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadConfig } from './config.mjs';
import { maskSecrets } from './secrets.mjs';
import { killTree } from './headless.mjs';
import { sleptMs, workMs } from './liveness.mjs';
import { INSTALL_TIMEOUT_MS, checkLink, depsPlan, installBash, recordDeps, slotPath } from './slots.mjs';
import { INSTALL_BEAT_MS, INSTALL_QUIET_MS, readInstall, writeInstall } from './slot-install.mjs';
import { outsideEnv } from './which.mjs';

const errLine = (err) => String(err?.message ?? err).split(/\r?\n/)[0];
const minutes = (ms) => `${Math.round(ms / 60000)} min`;

// One install command; resolves { code, tail, reason } and never rejects. reason: why turbo ended it (time, quiet).
export function runInstallTree(command, { cwd, env = outsideEnv(), platform = process.platform, timeoutMs = INSTALL_TIMEOUT_MS, quietMs = INSTALL_QUIET_MS, spawn = nodeSpawn, kill = killTree, write = (s) => process.stdout.write(s), exists } = {}) {
  const { bash, refused } = installBash({ env, platform, cwd, exists });
  if (refused) return Promise.resolve({ code: 1, tail: refused, reason: null });
  return new Promise((resolve) => {
    const opts = { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true };
    let child;
    try {
      child = bash ? spawn(bash, ['-c', command], opts) : spawn(command, { ...opts, shell: true });
    } catch (err) {
      resolve({ code: 1, tail: err?.code || errLine(err), reason: null });
      return;
    }
    let started = Date.now();
    let last = started;
    let looked = started;
    let worked = workMs();
    let buf = '';
    let reason = null;
    let spawnError = null;
    const onData = (d) => {
      last = Date.now();
      const s = String(d);
      write(s);
      buf = (buf + s).slice(-8000);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    const end = (why) => {
      if (reason) return;
      reason = why;
      kill(child.pid);
    };
    const step = Math.max(20, Math.min(5000, Math.floor(Math.min(timeoutMs || Infinity, quietMs || Infinity) / 4)));
    const timer = setInterval(() => {
      const t = Date.now();
      // v0.13.2: the time the machine slept counts neither as the install's nor as its silence
      const work = workMs();
      const gap = sleptMs(t - looked, step, work - worked);
      looked = t;
      worked = work;
      if (gap) {
        started += gap;
        last = t;
      }
      if (timeoutMs && t - started >= timeoutMs) end(`timed out after ${minutes(timeoutMs)}`);
      else if (quietMs && t - last >= quietMs) end(`made no progress: no output for ${minutes(quietMs)}`);
    }, step);
    child.on('error', (err) => {
      spawnError = err?.code || errLine(err);
    });
    child.on('close', (code) => {
      clearInterval(timer);
      const tail = maskSecrets(buf.trim().split(/\r?\n/).slice(-3).join(' ')).slice(-300);
      if (reason) resolve({ code: 1, tail: `${reason}${tail ? `; last output: ${tail}` : ''}`, reason });
      else if (spawnError) resolve({ code: 1, tail: spawnError, reason: null });
      else resolve({ code: code ?? 1, tail, reason: null });
    });
  });
}

// The host's work for slot k. -> exit code (0 done, 1 failed or not this host's record).
export async function runInstallHost(root, k, deps = {}) {
  const config = deps.config || loadConfig(root);
  const slot = slotPath(root, config, k);
  const me = deps.pid ?? process.pid;
  const now = deps.now || (() => new Date());
  const log = deps.log || ((l) => process.stdout.write(`${l}\n`));
  const run = deps.run || runInstallTree;
  // the supervisor writes the record right after the spawn
  let rec = readInstall(slot);
  for (let i = 0; i < 100 && rec?.pid !== me; i++) {
    await sleep(deps.waitMs ?? 100);
    rec = readInstall(slot);
  }
  if (rec?.pid !== me || rec.state !== 'running') {
    log(`[turbo] slot ${k}: no running install record for pid ${me}; nothing installed`);
    return 1;
  }
  const mine = () => {
    const r = readInstall(slot);
    return r?.pid === me && r.state === 'running' ? r : null;
  };
  const beat = setInterval(() => {
    const r = mine();
    if (r) writeInstall(slot, { ...r, beatAt: now().toISOString() });
  }, deps.beatMs ?? INSTALL_BEAT_MS);
  const finish = (state, extra = {}) => {
    const r = mine(); // the owner's stop marked it stopped: that stays
    if (r) writeInstall(slot, { ...r, ...extra, state, endedAt: now().toISOString() });
  };
  try {
    const plan = depsPlan(slot, config).filter((p) => p.action === 'install');
    for (const p of plan) {
      checkLink(p.cwd);
      const where = p.dir || 'the project root';
      log(`[turbo] ${now().toISOString()} slot ${k}: ${p.command} in ${where}`);
      const r = await run(p.command, { cwd: p.cwd, timeoutMs: deps.timeoutMs ?? INSTALL_TIMEOUT_MS, quietMs: deps.quietMs ?? INSTALL_QUIET_MS });
      if (r.code !== 0) {
        log(`[turbo] ${now().toISOString()} slot ${k}: ${p.command} in ${where} failed (exit ${r.code})`);
        finish('failed', { failed: { dir: p.dir, command: p.command, code: r.code, tail: r.tail || null, sha: p.sha256 } });
        return 1;
      }
      recordDeps(slot, p, now().toISOString());
    }
    log(`[turbo] ${now().toISOString()} slot ${k}: dependencies installed`);
    finish('done');
    return 0;
  } catch (err) {
    finish('failed', { failed: { dir: null, command: 'the install', code: 1, tail: errLine(err), sha: rec.shas?.[0] ?? null } });
    return 1;
  } finally {
    clearInterval(beat);
  }
}
