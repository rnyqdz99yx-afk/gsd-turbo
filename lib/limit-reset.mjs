import path from 'node:path';
import { runDir } from './paths.mjs';
import { readJson, writeJsonAtomic } from './fsx.mjs';
import { runningBuilds } from './build-lane.mjs';
import { loadBuildState } from './build-queue.mjs';
import { laneLabel, supervisorLanes } from './lanes-state.mjs';

// #35 (turbo 0.11.10; journal 2026-12-05 02:55Z): a session the account's usage limit stopped waited until the time
// Claude Code named, though the owner had renewed the limit minutes later (an upgrade, extra usage): nothing could end
// the wait but stopping the run. turbo-run limit-reset is the owner's word that the limit has reset:
// run/limit-reset.json { at }, in the control root. A wait that began before that time ends at its next look (a build's
// nap, lib/build.mjs waitOutLimit; the supervisor's check, lib/supervisor.mjs limitStep) and its session goes on as
// after the reset; a wait that began after it never reads it, so an old word cancels nothing. A limit still on stops
// the session again, and it waits again.
export const LIMIT_RESET_USAGE = 'usage: turbo-run limit-reset [--project <root>]';
export const limitResetFile = (root) => path.join(runDir(root), 'limit-reset.json');

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// The time of the owner's latest word in ms; null when there is none or it cannot be read.
export function limitResetAt(root) {
  const ms = Date.parse(readJson(limitResetFile(root), null)?.at);
  return Number.isFinite(ms) ? ms : null;
}

// The owner's word when it came after sinceMs (the start of a wait) and is not later than nowMs (a word from the future
// is a clock that moved, no word yet): its time in ms, else null.
export function limitResetAfter(root, sinceMs, nowMs) {
  const at = limitResetAt(root);
  return at !== null && at > sinceMs && at <= nowMs ? at : null;
}

export function writeLimitReset(root, now = new Date()) {
  const word = { at: now.toISOString() };
  writeJsonAtomic(limitResetFile(root), word);
  return word;
}

// What waits for the usage limit now, only where the process that waits runs: the build waits of a phase whose build
// runs (run/build-p<N>.json limitWaits: a build that is gone waits for nothing, and its resume drops them), and the
// lane waits of a supervisor that runs (lane.limit of the session the lane runs: a start relaunches a session the stop
// ended). -> [{ kind: 'build'|'lane', what, until }]
export function limitWaiting(root, { now = new Date(), supervisorAlive = () => false } = {}) {
  const nowMs = now.getTime();
  const ahead = (u) => Date.parse(u) > nowMs;
  const waits = [];
  for (const { phase } of runningBuilds(root)) {
    let state = null;
    try {
      state = loadBuildState(runDir(root), phase);
    } catch { /* a damaged state: no wait read from it */ }
    for (const [key, until] of Object.entries(isObj(state?.limitWaits) ? state.limitWaits : {})) {
      if (ahead(until)) waits.push({ kind: 'build', what: `phase ${phase} build, ${key}`, until });
    }
  }
  const sup = readJson(path.join(runDir(root), 'supervisor.json'), null);
  if (isObj(sup) && supervisorAlive(sup)) {
    for (const l of supervisorLanes(sup, root)) {
      const lim = l.limit;
      if (l.path !== 'build' && l.sessionId && isObj(lim) && lim.id === l.sessionId && ahead(lim.until)) waits.push({ kind: 'lane', what: `lane ${l.key} (${laneLabel(l)}), session ${l.sessionId}`, until: lim.until });
    }
  }
  return waits;
}

// turbo-run limit-reset: the waits it ends and the word, or that nothing waits (no word written). Exit 0.
export function runLimitResetCommand({ root, out, now = new Date(), supervisorAlive = () => false }) {
  const waits = limitWaiting(root, { now, supervisorAlive });
  if (!waits.length) {
    out('no session waits for the usage limit');
    return 0;
  }
  writeLimitReset(root, now);
  for (const w of waits) out(`${w.what}: waited until ${w.until}; its session goes on ${w.kind === 'build' ? 'within a few seconds' : "at the supervisor's next check"}`);
  out("recorded: the account's usage limit has reset. A session the limit still stops waits again.");
  return 0;
}
