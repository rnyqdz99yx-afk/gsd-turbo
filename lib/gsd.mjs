import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export function readVersion(coreDir) {
  try {
    return fs.readFileSync(path.join(coreDir, 'VERSION'), 'utf8').trim();
  } catch {
    return null;
  }
}

const parseV = (v) => (/^(\d+)\.(\d+)\.(\d+)/.exec(String(v)) || []).slice(1).map(Number);
const cmpV = (a, b) => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
};

// The GSD core versions turbo is tested against; doctor reports the same range.
export const GSD_TESTED_RANGE = '>=1.16.0 <1.26.0';

export function versionInRange(v, range = GSD_TESTED_RANGE) {
  const pv = parseV(v);
  if (pv.length !== 3) return false;
  return range.split(/\s+/).every((part) => {
    const m = /^(>=|<=|>|<|=)?(\d+\.\d+\.\d+)$/.exec(part);
    if (!m) return false;
    const c = cmpV(pv, parseV(m[2]));
    return { '>=': c >= 0, '<=': c <= 0, '>': c > 0, '<': c < 0, '=': c === 0, undefined: c === 0 }[m[1]];
  });
}

// 'tested': in the range. 'newer': at or above the range's upper bound, in its major: doctor checks what turbo reads
// from such a GSD (lib/contract.mjs) instead of judging by the number. 'other': older, another major, no version.
export function versionClass(v, range = GSD_TESTED_RANGE) {
  if (versionInRange(v, range)) return 'tested';
  const pv = parseV(v);
  const top = parseV(/(?:^|\s)<(\d+\.\d+\.\d+)/.exec(range)?.[1]);
  if (pv.length !== 3 || top.length !== 3) return 'other';
  return pv[0] === top[0] && cmpV(pv, top) >= 0 ? 'newer' : 'other';
}

const GSD_TIMEOUT_MS = 120000;

// Runs inside the supervisor tick: a hung gsd-tools must not freeze the daemon.
export function runGsdJson(coreDir, args, { cwd, exec = execFileSync } = {}) {
  const tool = path.join(coreDir, 'bin', 'gsd-tools.cjs');
  let out;
  try {
    out = String(exec(process.execPath, [tool, ...args, '--raw', '--cwd', cwd], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
      timeout: GSD_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    }));
  } catch (err) {
    // Node's timeout message carries the full argv; report only what timed out
    if (err?.code === 'ETIMEDOUT') throw new Error(`gsd-tools ${args.join(' ')} timed out after ${GSD_TIMEOUT_MS / 1000} s`);
    throw err;
  }
  const start = out.search(/[{[]/);
  if (start < 0) throw new Error(`gsd-tools ${args.join(' ')}: no JSON in output`);
  try {
    return JSON.parse(out.slice(start));
  } catch (err) {
    throw new Error(`gsd-tools ${args.join(' ')}: invalid JSON in output: ${err.message}`);
  }
}

// Mirrors GSD 1.16 init.cjs cmdInitManager's local normalizePhaseNumber.
export function normalizePhaseId(id) {
  return String(id).split('.').map((part) => {
    const m = /^(\d+)([A-Z]?)$/i.exec(part);
    return m ? `${Number(m[1])}${m[2].toUpperCase()}` : part;
  }).join('.');
}

// Mirrors GSD 1.16 phase-id.cjs isSentinelPhaseId(id) without convention, as init manager calls it:
// leading int after an optional CODE- prefix in SENTINEL_RANGES [0, 999] (so a bare Phase 0 is a sentinel too).
export function isSentinelPhase(number) {
  const m = String(number).replace(/^[A-Z][A-Z0-9_]*-(?=\d)/i, '').match(/^0*(\d+)/);
  return m !== null && [0, 999].includes(parseInt(m[1], 10));
}

export function normalizePhases(json) {
  return (json.phases || []).filter((p) => !isSentinelPhase(p.number)).map((p) => {
    const raw = Array.isArray(p.dep_phases)
      ? p.dep_phases
      : String(p.deps_display || '').split(',').map((s) => s.trim()).filter((s) => /^\d+[A-Z]?(\.\d+)*$/i.test(s));
    // Numbers are normalized the same way, so a normalized dep equals the matching phase's number.
    const deps = raw.map(normalizePhaseId);
    return {
      number: normalizePhaseId(p.number),
      name: p.name || '',
      deps,
      complete: p.phase_complete === true || p.disk_status === 'complete',
      // Checked off in the ROADMAP and fully implemented. GSD may still report it unfinished (its
      // verification goes stale once later phases change the files it covers): the scheduler never
      // starts it again. Lanes go by `complete` only.
      closed: p.roadmap_complete === true && p.implementation_complete === true,
      diskStatus: p.disk_status || '',
      verification: p.verification_status || null,
      isActive: p.is_active === true,
    };
  });
}

export function loadPhases(root, coreDir, { exec } = {}) {
  const json = runGsdJson(coreDir, ['init', 'manager'], { cwd: root, exec });
  return { milestone: json.milestone_version || '', phases: normalizePhases(json) };
}

// v0.13.2: the phase list for a caller that asks again and again (the supervisor, at every check). On a loaded machine
// `init manager` can take longer than its time limit (a live run's log, 2026-12-07: six checks in a row, 13 minutes in which
// no lane was looked after). While nothing the list is read from changed (key), the last good one stands in for one that
// timed out, STEADY_MAX times in a row at most: a GSD that does not answer at all is a failure after all. Any other failure
// is one at once. load, key: () -> phases, string.
const STEADY_MAX = 10;
export function steadyPhases({ load, key, log = () => {} }) {
  let last = null;
  return () => {
    const now = key();
    try {
      last = { key: now, phases: load(), used: 0 };
    } catch (err) {
      if (!last || last.key !== now || last.used >= STEADY_MAX || !/ timed out after /.test(String(err?.message))) throw err;
      last.used += 1;
      if (last.used === 1) log(`${String(err.message).split(/\r?\n/)[0]}: the machine is slow; the phase list of the check before stands (the roadmap and the phase files are the same)`);
    }
    return last.phases;
  };
}
