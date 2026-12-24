import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync, spawn as nodeSpawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { killTree } from './headless.mjs';
import { runDir } from './paths.mjs';
import { readJson } from './fsx.mjs';
import { outsideEnv } from './which.mjs';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const HTTP_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:']);
// schemes whose name is a real scheme; any other may be a "user:" that a scheme-less "user:pw@host" was read as
const KNOWN_SCHEMES = new Set([...HTTP_SCHEMES, 'ftp:', 'file:']);
// a dev server can still hold files in the stand for a moment after it stops (EBUSY/EPERM on Windows)
const RM = { recursive: true, force: true, maxRetries: 5, retryDelay: 200 };

export function isLoopbackHost(host) {
  const h = String(host).toLowerCase();
  return LOOPBACK.has(h) || /^127(\.\d{1,3}){3}$/.test(h) || h.endsWith('.localhost');
}

export function isLoopbackUrl(u) {
  try {
    const url = new URL(u);
    return HTTP_SCHEMES.has(url.protocol) && isLoopbackHost(url.hostname);
  } catch {
    return false;
  }
}

// What a message may show of a URL: a known scheme and the host, never userinfo, path, query or fragment; nothing
// of an unparsable URL or of one with an unknown scheme.
function shownHost(u) {
  let url;
  try {
    url = new URL(u);
  } catch {
    return '(unparsable URL)';
  }
  return KNOWN_SCHEMES.has(url.protocol) ? `${url.protocol}//${url.host}` : '(opaque URL)';
}

// A forbidden_hosts entry as the host name URLs report: a scheme, port, path or userinfo around it is dropped.
function hostOf(entry) {
  const s = String(entry ?? '').trim().toLowerCase();
  if (!s) return null;
  try {
    return new URL(s.includes('://') ? s : `http://${s}`).hostname || null;
  } catch {
    return null;
  }
}

function forbiddenList(list) {
  if (!Array.isArray(list)) throw new Error('forbidden_hosts must be a list of host names');
  return list.map((e, i) => {
    const h = hostOf(e);
    if (!h) throw new Error(`forbidden_hosts entry ${i + 1} is not a host name`);
    return h;
  });
}

const isForbidden = (host, forbidden) => forbidden.some((h) => host === h || host.endsWith(`.${h}`));

// Spec §6.3: the stand is loopback only; forbidden_hosts are never reached. Refusals show a URL's scheme and host
// only, and a forbidden_hosts entry only by its position.
export function standCheck(uat = {}) {
  const baseUrl = String(uat?.base_url || '').trim();
  let forbiddenHosts;
  try {
    forbiddenHosts = forbiddenList(uat?.forbidden_hosts ?? []);
  } catch (err) {
    return { ok: false, reason: `uat.${err.message}`, forbiddenHosts: [] };
  }
  const refuse = (reason) => ({ ok: false, reason: `${reason}: ${shownHost(baseUrl)}`, forbiddenHosts });
  if (baseUrl) {
    if (!isLoopbackUrl(baseUrl)) return refuse('uat.base_url must be a loopback URL (localhost, 127.0.0.1 or [::1])');
    const url = new URL(baseUrl);
    // the stand's one-time credentials come from prepareStand, never from the config
    if (url.username || url.password) return refuse('uat.base_url must not carry credentials (user:password@)');
    if (isForbidden(url.hostname.toLowerCase(), forbiddenHosts)) return refuse('uat.base_url is one of uat.forbidden_hosts');
  }
  return { ok: true, baseUrl: baseUrl || null, inferred: !baseUrl, boot: String(uat?.boot || ''), seed: String(uat?.seed || ''), forbiddenHosts };
}

const SAFE_SCHEMES = new Set(['data:', 'blob:', 'about:', 'chrome:', 'chrome-extension:']);

// Each violation shows the URL's scheme and host only: paths and queries can carry tokens.
export function netViolations(urls, { forbiddenHosts = [] } = {}) {
  const forbidden = forbiddenList(forbiddenHosts);
  const bad = [];
  for (const raw of urls) {
    const u = String(raw ?? '').trim();
    if (!u) continue;
    let url;
    try {
      url = new URL(u);
    } catch {
      bad.push({ url: shownHost(u), why: 'unparsable' });
      continue;
    }
    if (SAFE_SCHEMES.has(url.protocol)) continue;
    const host = url.hostname.toLowerCase();
    if (isForbidden(host, forbidden)) bad.push({ url: shownHost(u), why: 'forbidden host' });
    else if (!HTTP_SCHEMES.has(url.protocol)) bad.push({ url: shownHost(u), why: 'scheme not allowed' });
    else if (!isLoopbackHost(host)) bad.push({ url: shownHost(u), why: 'not loopback' });
  }
  return bad;
}

// The phase id names one directory under run/ that prepareStand and cleanupStand delete recursively, so it never
// carries a path separator (the same rule as the CLI's phase argument).
const phaseSeg = (phase) => {
  const p = String(phase ?? '');
  if (!/^[A-Za-z0-9._-]+$/.test(p)) throw new Error(`invalid phase id for the UAT stand: ${JSON.stringify(p)}`);
  return p;
};

export const standDir = (root, phase) => path.join(runDir(root), `uat-p${phaseSeg(phase)}`);
export const evidenceDir = (root, phase) => path.join(runDir(root), 'evidence', `p${phaseSeg(phase)}`);

// When a process started (ms), or null when that cannot be told.
function startedAt(pid, { platform = process.platform, exec = execFileSync } = {}) {
  const opts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 30000 };
  try {
    const at = Date.parse(String(platform === 'win32'
      ? exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString('o')`], opts)
      : exec('ps', ['-o', 'lstart=', '-p', String(pid)], { ...opts, env: { ...process.env, LC_ALL: 'C' } })).trim());
    return Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

// v0.13.2 (a turbo-uat session ended by its time limit left its stand running, a process of no session; the next try's
// prepare removed the directory with stand.pid: the first app lived on and kept its port, the checks looked at it with
// its data gone, and nobody could stop it any more): the stand of the run before is stopped before its directory goes.
// Only that process: the pid stand.pid holds, alive, and started before that file was written (a pid is used again
// soon, and the file may be days old); one whose start cannot be told is left alone. -> true when it was stopped
export function stopStand(root, phase, { kill = killTree, started = startedAt } = {}) {
  const file = path.join(standDir(root, phase), 'stand.pid');
  let pid;
  let written;
  try {
    pid = Number(fs.readFileSync(file, 'utf8').trim());
    written = fs.statSync(file).mtimeMs;
    if (!Number.isInteger(pid) || pid <= 1) return false;
    process.kill(pid, 0);
  } catch {
    return false; // no stand, or it is gone
  }
  const at = started(pid);
  if (at === null || at > written + 2000) return false;
  kill(pid);
  return true;
}

export function prepareStand(root, phase, { random = randomBytes } = {}) {
  const dir = standDir(root, phase);
  stopStand(root, phase);
  fs.rmSync(dir, RM);
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const credsFile = path.join(dir, 'creds.json');
  const creds = { username: `turbo-uat-${random(3).toString('hex')}`, password: random(18).toString('base64url') };
  fs.writeFileSync(credsFile, `${JSON.stringify(creds)}\n`, { mode: 0o600 });
  return { dataDir, credsFile };
}

export function readStandSecrets(root, phase) {
  const c = readJson(path.join(standDir(root, phase), 'creds.json'), null);
  return c?.password ? [String(c.password)] : [];
}

export function cleanupStand(root, phase) {
  stopStand(root, phase);
  fs.rmSync(standDir(root, phase), RM);
}

// v0.10.2: turbo starts the stand, never the uat role by hand. The role's own `spawn(cmd, { shell: true, detached:
// true })` gave the app a visible console window on Windows: a detached child has no console, so the shell's console
// child opens one of its own. On Windows a detached node host (lib/stand-host.mjs) runs the command window-less;
// elsewhere the shell, detached, leads its own process group (the cleanup's kill(-pid)). The command gets DATA_DIR,
// its output goes to stand.log, the root's PID to stand.pid, and the call returns at once.
export const STAND_HOST = fileURLToPath(new URL('./stand-host.mjs', import.meta.url));
export function startStand(root, phase, { command, env = outsideEnv(), platform = process.platform, spawn = nodeSpawn } = {}) {
  const dir = standDir(root, phase);
  const dataDir = path.join(dir, 'data');
  if (!fs.existsSync(dataDir)) throw new Error(`the stand of phase ${phase} is not prepared: run turbo-run uat stand ${phase} prepare first`);
  const cmd = String(command ?? '').trim();
  if (!cmd) throw new Error('no start command: set uat.boot in .planning/turbo/config.json or pass --command "<command>"');
  const log = path.join(dir, 'stand.log');
  const fd = fs.openSync(log, 'a');
  let child;
  try {
    const opts = { cwd: root, env: { ...env, DATA_DIR: dataDir }, detached: true, windowsHide: true, stdio: ['ignore', fd, fd] };
    child = platform === 'win32' ? spawn(process.execPath, [STAND_HOST, cmd], opts) : spawn(cmd, [], { ...opts, shell: true });
  } finally {
    fs.closeSync(fd);
  }
  child.on?.('error', () => {}); // a spawn failure shows as a dead pid
  if (!Number.isInteger(child.pid) || child.pid <= 1) throw new Error(`the stand of phase ${phase} did not start`);
  fs.writeFileSync(path.join(dir, 'stand.pid'), `${child.pid}\n`);
  child.unref();
  return { pid: child.pid, log, dataDir };
}
