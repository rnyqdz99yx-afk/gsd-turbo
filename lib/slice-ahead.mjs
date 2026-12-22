import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RUNNER_BEAT_MS, processAlive, runnerAlive, stopBuild } from './build-lane.mjs';
import { buildStateFile, removeSliceWorktree, sliceWorktreePath } from './build-queue.mjs';
import { sessionFreeEnv } from './claude.mjs';
import { eachLine, ieuOf, recordSessionUsage, tok } from './cost.mjs';
import { processTable } from './daemon-probe.mjs';
import { repairDecisionBullets } from './decision-bullets.mjs';
import { ensureDir, readJson, writeJsonAtomic } from './fsx.mjs';
import { removeSessionSettings } from './headless.mjs';
import { notesBlock, phaseNotes } from './inbox.mjs';
import { laneTmpBase } from './lane-tmp.mjs';
import { CONTROL_ENV, locksDir, logsDir, runDir } from './paths.mjs';
import { findPhaseDir, phaseArtifacts } from './phase-files.mjs';
import { needsResearch, readPhaseInfo } from './phase-signals.mjs';
import { dropLaneQuestions, readQuestions } from './questions.mjs';
import { readJobStatus } from './run-status.mjs';
import { isFinished, pickPhases } from './scheduler.mjs';

// prep.slice_ahead: while the one running phase N is reviewed, checked and tested, the slicer of the phase after it works
// already, on N's code: those checks usually take longer than a slice step. The plans never reach a branch before that
// phase has begun (committed plans would take it off the build path, lib/build-lane.mjs buildPathFor), and nothing is
// committed: a detached worktree <slots>/b/ahead-<phase> of N's slot, no lane slot, no branch, no build state. A child
// process of its own (`turbo-run slice-ahead`, lib/build.mjs runSliceAhead) writes them; the phase's own slice step takes
// them (takeAhead there) or throws them away: any doubt means that the phase is sliced as without this setting. One at a
// time, and one try per phase (a stop by the owner before any answer leaves the try open).
//
// All of it is run/ahead-p<phase>.json, plus the plan files in run/ahead-p<phase>/ once they are ready:
// { v, phase, from: { phase, sha, root (N's slot, whose clone holds the worktree) }, state: running | asked | ready |
//   failed, pid, startedAt, at, inputs: { <INPUTS>: sha256 }, session, question (asked: the open card), asked: [{ id,
//   question }], spent: [the sessions' usage], read: [files the slicer opened], plans: [{ file, sha256 }], why }
// failed is what a try that came to nothing leaves until the phase begins: no second try, and what the owner answered.

const BIN = fileURLToPath(new URL('../bin/turbo-run.mjs', import.meta.url));
const RECORD_RE = /^ahead-p([A-Za-z0-9._-]+)\.json$/;
const FOLDER_RE = /^ahead-([A-Za-z0-9._-]+)$/;
const SETTINGS_RE = /^p([A-Za-z0-9._-]+)-slice-ahead(?:\.settings\.json)?$/;
// how long a record may wait for its process to say its pid
const START_MS = 2 * 60000;
// how long a live process under an old beat has for its next one: one beat, and half of one for a late timer
const LATE_BEAT_MS = 1.5 * RUNNER_BEAT_MS;
const WORKING = new Set(['running', 'asked']);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const errLine = (err) => String(err?.message ?? err).split(/\r?\n/)[0];
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

export const aheadFile = (root, phase) => path.join(runDir(root), `ahead-p${phase}.json`);
export const aheadPlans = (root, phase) => path.join(runDir(root), `ahead-p${phase}`);
export const aheadRunner = (root, phase) => path.join(locksDir(root), `ahead-run-p${phase}.json`);
export const aheadLog = (root, phase) => path.join(logsDir(root), `ahead-p${phase}.log`);
export const aheadWorktree = (root, phase) => sliceWorktreePath(root, `ahead-${phase}`);
export const aheadWorking = (rec) => WORKING.has(rec?.state);
// the key of its session's settings and temporary folder (lib/headless.mjs sessionSettings)
export const aheadKey = (phase) => `${phase}-slice-ahead`;
export function dropSettings(root, key) {
  try {
    removeSessionSettings({ root, key });
  } catch { /* in use, or never made */ }
}

export function readAhead(root, phase) {
  const rec = readJson(aheadFile(root, phase), null);
  return isObj(rec) && isObj(rec.from) && typeof rec.from.sha === 'string' ? { asked: [], spent: [], ...rec, phase: String(phase) } : null;
}

export function aheadRecords(root) {
  let names = [];
  try {
    names = fs.readdirSync(runDir(root));
  } catch {
    return [];
  }
  return names.map((n) => RECORD_RE.exec(n)?.[1]).filter(Boolean).map((phase) => readAhead(root, phase)).filter(Boolean);
}

const runnerOf = (root, phase) => {
  const run = readJson(aheadRunner(root, phase), null);
  return runnerAlive(run) ? run : null;
};
// Its process works, or was started a moment ago and has not said its pid yet. A machine that slept wakes to a beat too
// old under a process that lives: it counts as alive until it had the time for its next beat (LATE_BEAT_MS, from when
// this process first saw the old one); what lives under that pid without a beat then is hung, or another process.
const lateSince = new Map();
export function aheadAlive(root, rec, { now = Date.now(), alive = processAlive } = {}) {
  const file = aheadRunner(root, rec.phase);
  const run = readJson(file, null);
  if (runnerAlive(run, { now, alive })) return true;
  if (!rec.pid) return rec.state === 'running' && now - Date.parse(rec.startedAt) < START_MS;
  if (!alive(rec.pid)) return false;
  const beat = `${file}|${rec.pid}|${run?.beat}`;
  if (!lateSince.has(beat)) lateSince.set(beat, now);
  return now - lateSince.get(beat) < LATE_BEAT_MS;
}
// The pid of its process, to end it: by a beat that is fresh; under an old one only when that pid's command line is the
// one this very record was started with (startAhead), never a process that took a dead one's pid; else null.
function pidOf(root, rec) {
  const run = runnerOf(root, rec.phase);
  if (run) return run.pid;
  if (!rec.pid || !rec.startedAt || !processAlive(rec.pid)) return null;
  return processTable()?.rows.some((r) => r.pid === rec.pid && r.cmd.includes(` slice-ahead ${rec.phase} `) && r.cmd.includes(rec.startedAt)) ? rec.pid : null;
}

// What status and the pane say: { phase, asked: a question of it waits for the owner }, or null.
export function aheadNow(root) {
  const rec = aheadRecords(root).find((r) => aheadWorking(r) && aheadAlive(root, r));
  return rec ? { phase: rec.phase, asked: rec.state === 'asked' } : null;
}

// --- what the plans were written from ------------------------------------------------------------------------------

const INPUTS = { section: 'its goal or success criteria', requirements: 'its requirements', context: 'its CONTEXT.md', research: 'its RESEARCH.md', notes: 'its notes' };
// The words the slicer is given (lib/roles.mjs slicerValues), read from root, each as one hash: parsed, never the raw
// ROADMAP, where GSD writes the progress of other phases; a CONTEXT whose decision bullets turbo repairs is the same one.
export function aheadInputs(root, phase, control) {
  const info = readPhaseInfo(root, phase);
  const dir = findPhaseDir(root, phase);
  const art = dir ? phaseArtifacts(dir) : {};
  const text = (name) => (name ? fs.readFileSync(path.join(dir, name), 'utf8').replace(/\r\n/g, '\n') : '');
  return {
    section: sha256(JSON.stringify([info.goal, info.successCriteria, info.needsResearchItems])),
    requirements: sha256(JSON.stringify(info.requirements)),
    context: sha256(repairDecisionBullets(text(art.context)).text),
    research: sha256(text(art.research)),
    notes: sha256(notesBlock(phaseNotes(control, phase))),
  };
}
export function inputsChanged(before, after) {
  const changed = Object.keys(INPUTS).filter((k) => before?.[k] !== after[k]).map((k) => INPUTS[k]);
  return changed.length ? `${changed.join(', ')} changed since` : null;
}

// The files of root a session opened, from its transcript; kept to learn whether one it read and no plan names matters.
export function filesRead(transcript, root) {
  const out = new Set();
  try {
    eachLine(transcript, (line) => {
      if (!line.includes('"tool_use"')) return;
      let content = null;
      try {
        content = JSON.parse(line)?.message?.content;
      } catch { /* a torn line */ }
      for (const b of Array.isArray(content) ? content : []) {
        if (b?.type !== 'tool_use' || b.name !== 'Read' || typeof b.input?.file_path !== 'string') continue;
        const rel = path.relative(root, path.resolve(root, b.input.file_path)).split(path.sep).join('/');
        if (rel && !rel.startsWith('../') && !path.isAbsolute(rel)) out.add(rel);
      }
    });
  } catch { /* no transcript */ }
  return [...out].sort();
}

// The plan files of dir kept beside the record -> [{ file, sha256 }]
export function keepPlans(root, phase, dir, files) {
  const to = aheadPlans(root, phase);
  fs.rmSync(to, { recursive: true, force: true });
  ensureDir(to);
  return files.map((file) => {
    const bytes = fs.readFileSync(path.join(dir, file));
    fs.writeFileSync(path.join(to, file), bytes);
    return { file, sha256: sha256(bytes) };
  });
}
// The kept plan files' bytes by name, or null when one is missing or not as it was written.
export function keptPlans(root, rec) {
  const out = new Map();
  for (const p of Array.isArray(rec.plans) ? rec.plans : []) {
    if (!/^[\w.-]+-PLAN\.md$/.test(String(p?.file))) return null;
    let bytes;
    try {
      bytes = fs.readFileSync(path.join(aheadPlans(root, rec.phase), p.file));
    } catch {
      return null;
    }
    if (sha256(bytes) !== p.sha256) return null;
    out.set(p.file, bytes);
  }
  return out.size ? out : null;
}

// --- its end -------------------------------------------------------------------------------------------------------

// The sessions' cost goes to the phase, under its slice step when the plans were taken, else under a step of its own.
function settleCost(root, rec, step, log) {
  let ieu = 0;
  for (const s of rec.spent) {
    ieu += ieuOf(s?.usage);
    try {
      recordSessionUsage(runDir(root), rec.phase, { step, role: s.role, sessionId: s.sessionId ?? null, usage: s.usage ?? {}, wallMs: s.wallMs ?? 0 }, { now: new Date(s.at) });
    } catch (err) {
      log(`warn: phase ${rec.phase}: the cost of its slicing ahead was not recorded: ${errLine(err)}`);
    }
  }
  return ieu;
}
const forget = (root, phase) => {
  for (const f of [aheadFile(root, phase), aheadPlans(root, phase)]) fs.rmSync(f, { recursive: true, force: true });
};

// The plans are the phase's now, committed.
export function endAhead(root, phase, { log = () => {} } = {}) {
  const rec = readAhead(root, phase);
  if (rec) settleCost(root, rec, 'slice', log);
  forget(root, phase);
}

// Thrown away: its process ended, its open card withdrawn, its worktree and files gone. keep: a failed record stays
// instead (the head of this file). The record changes first: a process that is only starting reads it once it holds the
// runner record, and ends by itself. A folder Windows still holds stays for the next sweep; it blocks nothing.
// wait: tries a held folder again for some seconds (removeSliceWorktree), which a supervisor's check must not.
export function dropAhead(root, phase, why, { keep = false, wait = false, log = () => {} } = {}) {
  const rec = readAhead(root, phase);
  if (!rec) return forget(root, phase);
  if (keep) writeJsonAtomic(aheadFile(root, phase), { v: 1, phase: rec.phase, from: rec.from, state: 'failed', why, asked: rec.asked, at: new Date().toISOString() });
  else fs.rmSync(aheadFile(root, phase), { force: true });
  // a failed one was thrown away before, and said so then
  if (rec.state === 'failed') return forget(root, phase);
  const pid = pidOf(root, rec);
  if (pid !== process.pid) {
    try {
      if (pid) stopBuild({ pid });
      fs.rmSync(aheadRunner(root, phase), { force: true });
    } catch (err) {
      log(`warn: phase ${phase}: its slicing ahead was not ended: ${errLine(err)}`);
    }
  }
  if (rec.question) {
    try {
      dropLaneQuestions(root, phase, { ids: [rec.question] });
    } catch (err) {
      log(`warn: phase ${phase}: card ${rec.question} was not withdrawn: ${errLine(err)}`);
    }
  }
  try {
    dropWorktree(root, rec.phase, rec.from.root, { wait });
  } catch (err) {
    // where it is stands in the config: one that cannot be read leaves the folder to the next sweep
    log(`warn: phase ${phase}: the worktree of its slicing ahead stays until a supervisor starts: ${errLine(err)}`);
  }
  dropSettings(root, aheadKey(phase));
  fs.rmSync(aheadPlans(root, phase), { recursive: true, force: true });
  const ieu = settleCost(root, rec, 'slice-ahead', log);
  log(`phase ${phase}: its slicing ahead is thrown away (${why})${ieu ? `; it had cost ${tok(ieu)} input-equivalent tokens` : ''}; its work plan is made when it starts`);
}
export function dropWorktree(root, phase, repo, { wait = false } = {}) {
  return removeSliceWorktree(repo && fs.existsSync(repo) ? repo : root, { path: aheadWorktree(root, phase), branch: null, deleteBranch: false }, wait ? {} : { sleep: () => {} });
}

// What an ended one left (a file Windows held, a machine that went down): its worktree, as a plain folder, and its
// session's settings and temporary folder.
export function sweepAhead(root) {
  const left = new Set();
  for (const [dir, re] of [[path.dirname(aheadWorktree(root, '0')), FOLDER_RE], [laneTmpBase(root), SETTINGS_RE]]) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch { /* nothing there yet */ }
    for (const n of names) if (re.test(n)) left.add(re.exec(n)[1]);
  }
  for (const phase of left) {
    const rec = readAhead(root, phase);
    if (aheadWorking(rec) || runnerOf(root, phase)) continue;
    dropWorktree(root, phase, rec?.from.root);
    dropSettings(root, aheadKey(phase));
  }
}

// --- its start -----------------------------------------------------------------------------------------------------

// The phase whose plans may be written now, or null: exactly one phase lane runs, on the build path, its build step done
// with nothing red, held, asked or waited for and no gap round; and the scheduler itself (pickPhases) would start that
// phase next were this one finished: the range, dependencies, Areas, Gates and parked phases are its rules. That phase
// has all its slicer reads (CONTEXT.md, RESEARCH.md when it needs one) and nothing of its own begun or asked.
// -> { phase, from: { phase, root } } | null. The build path's own word on it (buildPathFor) is the caller's to ask.
export function aheadTarget(root, { lanes, phases, range = null, annotation, oneLane, parked, holds, heldGates, attended, resuming, now }) {
  const running = lanes.filter((l) => l.job === 'phase');
  const [lane] = running;
  if (running.length !== 1 || lane.path !== 'build' || !lane.slotPath || !lane.pid || lane.halted || lane.installing || lane.forceRelaunch || holds.length) return null;
  const N = String(lane.phase);
  if (attended.has(N) || resuming.has(N)) return null;
  // one at a time; a parked phase takes its plans who knows when, so they hold nobody back
  if (aheadRecords(root).some((r) => r.state !== 'failed' && !parked.includes(r.phase))) return null;
  const st = readJson(buildStateFile(runDir(root), N), null);
  const steps = Object.values(isObj(st?.steps) ? st.steps : {});
  if (st?.steps?.build?.state !== 'done' || st.round > 0 || st.red || st.hold || steps.some((s) => s?.state === 'owner' || s?.state === 'stopped')) return null;
  if (Object.values(st.limitWaits ?? {}).some((until) => Date.parse(until) > +now)) return null;
  const [next] = pickPhases(phases.map((p) => (String(p.number) === N ? { ...p, complete: true } : p)), {
    range, exclude: [...attended, ...resuming], annotation, oneLane, parked, slots: 1, heldGates: heldGates.filter((h) => String(h.phase) !== N),
  }).picked;
  if (!next || isFinished(next)) return null;
  const id = String(next.number);
  if (readAhead(root, id) || lanes.some((l) => String(l.phase) === id) || fs.existsSync(buildStateFile(runDir(root), id))) return null;
  if (!['prepped', undefined].includes(readJobStatus(root, { kind: 'prep', phase: id })?.status)) return null;
  const dir = findPhaseDir(root, id);
  const art = dir ? phaseArtifacts(dir) : null;
  if (!art?.context || art.plans.length || readQuestions(root, id).some((q) => q.state === 'open')) return null;
  if (!art.research && needsResearch(readPhaseInfo(root, id)).yes) return null;
  return { phase: id, from: { phase: N, root: lane.slotPath } };
}

// The record written, then its process started (launch, below): what it does from here is in the record.
export function startAhead(root, { phase, from }, { launch = launchAhead, log = () => {} } = {}) {
  const sha = String(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: from.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 30000 })).trim();
  const at = new Date().toISOString();
  writeJsonAtomic(aheadFile(root, phase), { v: 1, phase, from: { ...from, sha }, state: 'running', pid: null, startedAt: at, at, asked: [], spent: [] });
  try {
    const { pid } = launch({ root, phase, startedAt: at });
    log(`phase ${phase}: its work plan is made ahead, on phase ${from.phase}'s code at ${sha.slice(0, 7)} (pid ${pid})`);
  } catch (err) {
    dropAhead(root, phase, `its process did not start: ${errLine(err)}`, { keep: true, log });
  }
}

// `turbo-run slice-ahead <phase>` detached, as lib/build-lane.mjs launchBuild starts a build, in the main checkout.
// startedAt goes into its command line: pidOf tells this very process by it. -> { pid }
export function launchAhead({ root, phase, startedAt, script = BIN, node = process.execPath }) {
  ensureDir(logsDir(root));
  const env = { ...sessionFreeEnv(), TURBO_BUILD_LANE: '1', [CONTROL_ENV]: root };
  delete env.NODE_TEST_CONTEXT;
  const fd = fs.openSync(aheadLog(root, phase), 'a');
  try {
    const child = spawn(node, [script, 'slice-ahead', String(phase), '--started', startedAt, '--project', root], { cwd: root, env, detached: true, windowsHide: true, stdio: ['ignore', fd, fd] });
    child.on('error', () => {}); // a spawn failure: no process ever says its pid
    child.unref();
    return { pid: child.pid };
  } finally {
    fs.closeSync(fd);
  }
}
