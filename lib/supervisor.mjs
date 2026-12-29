import fs from 'node:fs';
import path from 'node:path';
import { annotationOf, comparePhase, cycleOf, inRange, isFinished, nextPhase, pickPhases, rangeBlocker, rangeLabel, relaunchDecision } from './scheduler.mjs';
import { asksPermission, inferStatus, isAgentAlive, ownerQuestionsFile, ownerQuestionsName, readJobStatus, readLaneStatus, setAsideOwnerAnswers, turnEnded, unknownAgentState, writeJobStatus, writeLaneStatus } from './run-status.mjs';
import { daemonAware, isDaemonDown, laneSessionName, NOT_RUNNING, parseResume, SERVICE_GONE } from './claude.mjs';
import { laneSystemPrompt, laneUserPrompt } from './lane-prompt.mjs';
import { leads } from './lead.mjs';
import { notePrepFailure, ownerAnswersFor } from './prep.mjs';
import { phaseLean, setAsideRound } from './phase-progress.mjs';
import { writeJsonAtomic } from './fsx.mjs';
import { runDir } from './paths.mjs';
import { prepareLaneTmp, removeLaneTmp, sweepLaneTmp } from './lane-tmp.mjs';
import { pushTick } from './push.mjs';
import { askNamed, deliveryState, dropLaneQuestions, resetQuestions } from './questions.mjs';
import { commitPendingAnswers, whoAnswered } from './answers.mjs';
import { COMMANDS_ENDED, answerWakePrompt, inboxWakePrompt, permissionWakeText, stallWakePrompt } from './wake.mjs';
import { commandKind } from './transcripts.mjs';
import { appendInbox } from './inbox.mjs';
import { parkedNote, readParked } from './park.mjs';
import { movedNote, movedSince } from './main-moved.mjs';
import { compareLanes, DONE_STATUSES, laneCwd, laneKey, recordKey } from './lanes-state.mjs';
import { heldGates, releaseGatesOf } from './gate-locks.mjs';
import { buildSettings, laneEffort, maxPrep, prepSettings } from './config.mjs';
import { slotEnv } from './lane-env.mjs';
import { maxLanes, slotBlock } from './slots.mjs';
import { stallMs } from './view.mjs';
import { aheadAlive, aheadRecords, aheadTarget, aheadWorking, dropAhead, startAhead, sweepAhead } from './slice-ahead.mjs';
import { HELPER_TOOLS, MAX_STALL_WAKES, liveness, overran, sleptMs, workMs } from './liveness.mjs';
import { ownerTick } from './owner-tick.mjs';
import { ACCOUNT_RESUME_TEXT, BLIND_TELL, LIMIT_BLIND_MAX_WAITS, LIMIT_MAX_WAITS, LIMIT_NOTE_RESUME_TEXT, LIMIT_RESUME_TEXT, LIMIT_RETRY_MS, NETWORK_LOOK_MS, NETWORK_RESUME_TEXT, limitWait, networkWait, unreadResetText } from './headless.mjs';
import { limitResetAfter } from './limit-reset.mjs';
import { attendedPhases, clearResumeRequest, handBack, resumeRequests } from './attend.mjs';
import { LOG_LINES } from './log-lines.mjs';

const SUPERVISOR_LOG = '.planning/turbo/logs/supervisor.log';
// Consecutive failed launches before the supervisor halts: a --bg that keeps failing (or
// registers a session that dies at once) must never launch on every tick forever.
const MAX_LAUNCH_FAILURES = 10;
// Dead sessions of the lane removed before a launch; the cap keeps a tick inside the heartbeat window.
const MAX_DEAD_REMOVED = 3;
// claude --bg --resume attempts per wake: a copy is removed and the wake tried once more (spec §5.5.1 step 4).
const WAKE_ATTEMPTS = 2;
// Wakes for the same set of answers: a lane that stops again without delivering them is the owner's.
const ANSWER_WAKES = 2;
// Stall wakes in a row without a transcript write after them; then the owner is told once: MAX_STALL_WAKES
// (lib/liveness.mjs, where the view reads it too).
const errLine = (err) => String(err?.message ?? err).split(/\r?\n/)[0];
// claude --bg in a folder Claude Code does not trust yet fails at once; no retry can fix that.
const UNTRUSTED_RE = /workspace not trusted/i;
// The lane mode doctor chose when the daemon started: full runs /turbo-phase, anything else is safe.
const laneMode = (ctx) => (ctx.mode === 'full' ? 'full' : 'safe');
// A relaunched lane runs this supervisor's mode. An adopted live session may run either prompt: one
// an earlier supervisor launched (the lane's recorded mode) or one whose --bg call from this
// supervisor timed out after it registered (this supervisor's mode). It takes the stricter of the
// two: a full lane never ends on GSD's completion alone, while safe mode would end it early.
const relaunchMode = (lane, adopted, ctx) => (adopted && lane.mode === 'full' ? 'full' : laneMode(ctx));

// Real path when it exists (resolve() otherwise), forward slashes, case-insensitive on win32:
// the same normalization laneSessionName uses.
function dirKey(p) {
  let abs;
  try {
    abs = fs.realpathSync.native(p);
  } catch {
    abs = path.resolve(p);
  }
  const key = abs.replace(/\\/g, '/');
  return process.platform === 'win32' ? key.toLowerCase() : key;
}

/// Sessions of a lane: its name AND started in its directory (this checkout, or its slot). An empty cwd never matches
// (it would resolve to the supervisor's own working directory).
function laneAgents(agents, name, cwd, exclude) {
  const home = dirKey(cwd);
  return agents.filter((a) => a.id !== exclude && a.name === name && Boolean(a.cwd) && dirKey(a.cwd) === home);
}

// Where a lane runs (Stage 4 L1): v0.3's lane (no slotPath) in this checkout under its phase; a slot lane in its slot,
// under its own key and job, with the control root in its session env (L0 D16).
export function placeOf(ctx, lane) {
  return {
    key: lane?.key ?? String(lane.phase),
    job: lane?.job || 'phase',
    phase: lane?.phase == null ? null : String(lane.phase),
    cwd: laneCwd(ctx.root, lane),
    controlRoot: lane?.slotPath ? ctx.root : null,
    // Stage 6 B4: a build lane relaunches as a build; a lane session never turns into one
    ...(lane?.path ? { path: lane.path } : {}),
  };
}

// How logs and notifications name a lane: v0.3's words for a phase lane; a job by its key, its phase with its kind.
const lname = (lane) => (!lane.job || lane.job === 'phase' ? `phase ${lane.phase}` : `lane ${lane.key}`);
// reconcile R12: the annotate job is the pseudo-phase annotate, which the messages title «Lane markup»
const notePhase = (lane) => (!lane.job || lane.job === 'phase' ? lane.phase : lane.job === 'annotate' ? 'annotate' : `${lane.phase ?? '-'} (${lane.job})`);

// A job lane's prompts come from L3's job module (lib/prep.mjs jobPrompts, Interfaces for L2–L4).
function jobPromptsOf(ctx, place, { resume, wake, tmpDir = null }) {
  if (!ctx.deps.jobPrompts) throw new Error(`no prep/annotate support (lib/prep.mjs) for lane ${place.key}`);
  return ctx.deps.jobPrompts({ ctx, lane: { key: place.key, job: place.job, phase: place.phase, slotPath: place.cwd, ...(tmpDir ? { tmpDir } : {}) }, resume, wake });
}

// The prompt that wakes a lane's own conversation: v0.3's for a phase lane, the job module's for prep and annotate.
export function wakePrompt(ctx, lane, wake) {
  if (!lane.job || lane.job === 'phase') {
    if (wake.kind === 'inbox') return inboxWakePrompt({ phase: lane.phase, turboRun: ctx.turboRun, kind: wake.message });
    return wake.kind === 'answers'
      ? answerWakePrompt({ phase: lane.phase, turboRun: ctx.turboRun, ids: wake.ids, lane: wake.lane, mode: lane.mode === 'full' ? 'full' : 'safe', moved: wake.moved ?? 0, by: wake.by ?? {} })
      : stallWakePrompt({ phase: lane.phase, turboRun: ctx.turboRun, mode: lane.mode, minutes: wake.minutes });
  }
  return jobPromptsOf(ctx, placeOf(ctx, lane), { resume: true, wake }).prompt;
}

// v0.13.2: the minutes since a time, counted from the machine's last waking (runDaemon's ctx.wokeAt) when that is later: what
// was silent, blocked or failing before the computer slept had no time to go on yet
const minutesSince = (ctx, iso, now) => (now - Math.max(Date.parse(iso), ctx.wokeAt ?? 0)) / 60000;

const isFresh = (record, launchedAt) => Boolean(record && launchedAt && Date.parse(record.at) >= Date.parse(launchedAt));

const MIN_START_MS = Date.parse('2000-01-01T00:00:00Z');
// An adopted session's start time (ms number, digit string or ISO string) as ISO, or null
// unless it lies between 2000 and now: seconds since the epoch would make stale lane records
// count as fresh, and a future time would make the session's own records stale.
function startedAtIso(agent, at) {
  const v = agent?.startedAt;
  const text = typeof v === 'string' ? v.trim() : '';
  const ms = typeof v === 'number' ? v : /^\d+$/.test(text) ? Number(text) : text ? Date.parse(text) : NaN;
  return Number.isFinite(ms) && ms >= MIN_START_MS && ms <= Date.parse(at) ? new Date(ms).toISOString() : null;
}

// The answers no session took yet, for a new session's prompt: the checkpoints' (their agents are gone: the
// continuation path) and the lane's own questions (v0.3.3: the lane takes them itself).
function undelivered(root, phase) {
  const { ready } = deliveryState(root, phase, { ask: askNamed(readLaneStatus(root, phase)?.reason) });
  return { answered: ready.filter((q) => q.source !== 'lane').map((q) => q.id), laneAnswered: ready.filter((q) => q.source === 'lane').map((q) => q.id) };
}

// The optional deps.leanBoundary(phase) (bin: lib/lean.mjs leanBoundary). It never stops a launch.
function leanAtBoundary(ctx, phase) {
  if (!ctx.deps.leanBoundary) return;
  try {
    ctx.deps.leanBoundary(phase);
  } catch (err) {
    ctx.deps.log(`lean: ${errLine(err)}`);
  }
}

// Stage 6 L2 (spec §5.4): a lean phase's lane hands its executors fewer reference files; turbo state it cannot read
// leaves the stage-5 prompt.
function leanPhase(root, phase, config) {
  try {
    return phaseLean(root, phase, config);
  } catch {
    return false;
  }
}

// Stage 6 B4 (spec §6.1, §6.8): an eligible phase runs `turbo-run build N` (detached, lib/build-lane.mjs) instead of a
// lane session; a build that already runs for it is adopted, never launched twice. Same returns and failures as a launch.
function startBuild(ctx, place, { resume, at }) {
  const { root, deps } = ctx;
  const running = deps.build.running(place.phase);
  if (running) {
    deps.log(`adopt phase ${place.phase} build pid ${running}`);
    return { sessionId: null, pid: running, path: 'build', name: null, launchedAt: at, adopted: true };
  }
  if (deps.leaseHeld && !deps.leaseHeld()) throw Object.assign(new Error(`launch phase ${place.phase} skipped: lease lost`), { leaseLost: true });
  try {
    const { pid } = deps.build.launch({ phase: place.phase, cwd: place.cwd, controlRoot: place.controlRoot, resume: Boolean(resume) });
    writeLaneStatus(root, recordKey(place), 'running', { at });
    deps.log(`launch phase ${place.phase} build pid ${pid}${resume ? ' (resume)' : ''}`);
    return { sessionId: null, pid, path: 'build', name: null, launchedAt: at, adopted: false };
  } catch (err) {
    throw Object.assign(new Error(`launch phase ${place.phase} build failed: ${err.message}`, { cause: err }), { launchFailed: true, phase: place.key });
  }
}


// Adopts an alive session of this lane (for example one whose --bg call timed out after it
// registered) instead of launching a duplicate. Before a launch, removes dead sessions of this
// lane (a --bg that registers a session that dies at once would otherwise leave one per tick);
// `exclude` (the old session, already removed by the caller) is skipped. Throws when the
// launch fails, with the error marked launchFailed for failedTick's bound.
// Returns { sessionId, name, launchedAt, adopted }: an adopted session keeps its own start time when
// it is valid, so lane records it wrote before the adoption still count as fresh.
function startLane(phase, agents, ctx, { resume, exclude, at, place = placeOf(ctx, { phase: phase.number }) }) {
  const { root, config, turboRun, deps } = ctx;
  // Stage 6 B4 (spec §6.8): the build path for a phase it takes; a refusal other than build.enabled false is said once
  // per phase and reason, and the phase runs its lane session
  // only a fresh launch or a build lane asks: a lane session's relaunch stays a lane session (spec §6.8)
  // (a lane rebuilt from its slot's record has no path: its build state, or a live build, says it is one)
  if (place.job === 'phase' && deps.build && (!resume || place.path === 'build' || deps.build.started?.(place.phase) || deps.build.running(place.phase))) {
    const pick = deps.build.pathFor(place.phase);
    if (pick.build) return startBuild(ctx, place, { resume, at });
    const said = `${place.phase}|${pick.why}`;
    if (pick.why && pick.why !== 'build.enabled is false' && !(ctx.buildRefused ??= new Set()).has(said)) {
      ctx.buildRefused.add(said);
      deps.log(`phase ${place.phase}: build path refused (${pick.why}); it runs /turbo-phase`);
    }
  }
  const name = laneSessionName(root, place.key);
  const what = place.job === 'phase' ? `phase ${place.phase}` : `lane ${place.key}`;
  const mine = laneAgents(agents, name, place.cwd, exclude);
  const alive = mine.find(isAgentAlive);
  if (alive) {
    deps.log(`adopt ${what} session ${alive.id}`);
    return { sessionId: alive.id, name, launchedAt: startedAtIso(alive, at) || at, adopted: true };
  }
  for (const dead of mine.filter((a) => !isAgentAlive(a)).slice(0, MAX_DEAD_REMOVED)) {
    noteJob(ctx, { job: place.job, phase: place.phase, key: place.key, slotPath: place.controlRoot ? place.cwd : null }, dead.id);
    removeSession(ctx, dead.id);
  }
  // A daemon whose lease was revoked mid-tick (stop, resume, another start) launches nothing: the
  // lease check after this tick ends it. Not a launch failure.
  if (deps.leaseHeld && !deps.leaseHeld()) throw Object.assign(new Error(`launch ${what} skipped: lease lost`), { leaseLost: true });
  // review 1: a fresh lane drops the phase's stale lane questions (its steps ask again)
  if (!resume && place.job === 'phase') {
    try {
      const dropped = dropLaneQuestions(root, place.phase);
      if (dropped.length) deps.log(`phase ${place.phase}: dropped its questions ${dropped.join(', ')} (the restarted step asks again)`);
    } catch (err) {
      deps.log(`phase ${place.phase}: its lane questions were not dropped: ${errLine(err)}`);
    }
  }
  // Stage 6 D10: lean mode reaches a checkout-mode phase at its boundary (a fresh launch or a relaunch; the phase's own
  // record says whether its execute step began). A slot lane got it before its slot was prepared (openLane).
  if (place.job === 'phase' && !place.controlRoot) leanAtBoundary(ctx, place.phase);
  let sessionId = null;
  try {
    // the session's TMP, TEMP and TMPDIR, emptied of what an earlier session of the lane left
    const tmpDir = prepareLaneTmp(root, place.key, deps.log);
    // #19: the slot's lanes.env values (none in this checkout), logged by name only
    const slot = slotEnv(config, place.cwd);
    const names = Object.keys(slot.env).join(', ');
    const prompts = place.job === 'phase'
      ? {
        prompt: laneUserPrompt({ phase: place.phase, resume, mode: ctx.mode, turboRun, ...(resume ? undelivered(root, place.phase) : {}) }),
        systemPrompt: laneSystemPrompt({ phase: place.phase, turboRun, contextPct: config.context_stop_pct, autonomy: config.autonomy, mode: ctx.mode, tmpDir, pushMode: config.push?.mode, slots: Boolean(place.controlRoot), lean: leanPhase(root, place.phase, config), lead: leads(config), ownerAnswers: ownerAnswersFor(root, place.phase) }),
      }
      : jobPromptsOf(ctx, place, { resume, wake: null, tmpDir });
    sessionId = deps.claude.launchBg({
      name,
      prompt: prompts.prompt,
      systemPrompt: prompts.systemPrompt,
      permissionMode: config.lane_permission_mode,
      model: config.lane_model,
      // Stage 6 D9: every lane session (phase, prep, annotate) thinks at lanes.effort
      effort: laneEffort(config),
      tmpDir,
      ...(place.controlRoot ? { controlRoot: place.controlRoot } : {}),
      // smoke F2: the lane's write guard (lib/lane-guard.mjs), unless lanes.write_guard is false
      guard: config.lanes?.write_guard !== false,
      ...(names ? { env: slot.env } : {}),
    }, place.cwd);
    // Written only after a successful launch: a failed launch leaves the lane record
    // (paused-context, needs-owner) as it was, so the next tick reaches the same decision.
    writeLaneStatus(root, recordKey(place), 'running', { sessionId, at });
    deps.log(`launch ${what} session ${sessionId}${resume ? ' (resume)' : ''}${names ? ` with lanes.env of slot ${slot.slot}: ${names}` : ''}`);
  } catch (err) {
    // Any error from the launch on counts toward MAX_LAUNCH_FAILURES: a session that starts but whose
    // lane record cannot be written would otherwise be launched again on every tick, unbounded.
    const fail = sessionId ? `session ${sessionId} started, then ${err.message}` : err.message;
    throw Object.assign(new Error(`launch ${what} failed: ${fail}`, { cause: err }), { launchFailed: true, phase: place.key });
  }
  return { sessionId, name, launchedAt: at, adopted: false };
}

// GSD marks a phase complete inside execute-phase (G9), before a full lane's fan-out runs the gates.
// A safe relaunch of such a lane (gsd-autonomous) would end at once on the completed phase and count
// as done, so the gates and the owner items would be lost. Until the lane's own fresh done record
// exists, a full lane on a completed phase is never relaunched or adopted by a safe-mode supervisor:
// the owner is told once and the lane waits, still recorded as full. Returns true while it waits.
async function holdDowngradedLane(lane, ctx, phase, record) {
  const doneRecord = record?.status === 'done' && isFresh(record, lane.launchedAt);
  if (lane.mode !== 'full' || laneMode(ctx) === 'full' || !phase.complete || doneRecord) return false;
  if (!lane.notified.downgraded) {
    ctx.deps.log(`phase ${lane.phase}: GSD completed it before turbo's gates finished and this supervisor runs in safe mode; waiting for the owner`);
    await ctx.deps.notify('laneDowngraded', { phase: lane.phase, turboRun: ctx.turboRun });
    lane.notified.downgraded = true;
  }
  return true;
}

// Stage 6 M (spec §7): a closed phase's cost line, measured by a detached `turbo-run cost <N> --log`, never inside a tick.
// A job's state names only its newest transcript, and claude rm takes the state with it: before each wake and before a
// phase or prep lane's job is removed, the session ids it moved to are logged (`phase N job <id> sessions <ids>`), where
// the cost finds them (lib/cost.mjs). The ids its job id prefixes are found without the line.
function noteJob(ctx, lane, jobId = lane?.sessionId) {
  if (!jobId || !ctx.deps.jobSessions || (lane.job && lane.job !== 'phase' && lane.job !== 'prep')) return;
  try {
    const ids = [...ctx.deps.jobSessions(jobId, laneCwd(ctx.root, lane))].filter((id) => !String(id).startsWith(jobId));
    if (ids.length) ctx.deps.log(`${lname(lane)} job ${jobId} sessions ${ids.join(',')}`);
  } catch (err) {
    ctx.deps.log(`${lname(lane)} job ${jobId}: its sessions were not read: ${errLine(err)}`);
  }
}
function measurePhase(ctx, phase) {
  try {
    ctx.deps.phaseCost?.(phase);
  } catch (err) {
    ctx.deps.log(`phase ${phase} cost: not measured: ${errLine(err)}`);
  }
}

// v0.11.5 (seen live 2026-12-03, Windows): an ended lane's session may still hold its temp directory for a moment, so
// its removal fails (EPERM, in use). The key is kept in s.tmpLeft and tried again at the next ticks (tmpRetryStep), at
// most TMP_TRIES times; what is still there then waits for the next daemon start's sweep (sweepLeftoverTmp).
// ctx.deps.removeLaneTmp: the tests' remover.
const TMP_TRIES = 10;
function removeTmp(s, ctx, key, label) {
  try {
    (ctx.deps.removeLaneTmp ?? removeLaneTmp)(ctx.root, key);
    if (s.tmpLeft) delete s.tmpLeft[key];
  } catch (err) {
    ctx.deps.log(`${label}: temp directory not removed: ${errLine(err)}`);
    (s.tmpLeft ??= {})[key] = { tries: 0 };
  }
}
function tmpRetryStep(s, ctx) {
  for (const [key, left] of Object.entries(s.tmpLeft ?? {})) {
    // a lane of that key runs again: its launch prepared the directory, and it is in use
    if (s.lanes?.[key] || (s.lane && String(s.lane.phase) === key)) {
      delete s.tmpLeft[key];
      continue;
    }
    try {
      (ctx.deps.removeLaneTmp ?? removeLaneTmp)(ctx.root, key);
      ctx.deps.log(`lane ${key}: its temp directory is removed now (try ${left.tries + 2})`);
      delete s.tmpLeft[key];
    } catch (err) {
      left.tries = (Number(left.tries) || 0) + 1;
      if (left.tries < TMP_TRIES) continue;
      ctx.deps.log(`lane ${key}: temp directory still not removed after ${TMP_TRIES + 1} tries (${errLine(err)}); the next supervisor start sweeps it`);
      delete s.tmpLeft[key];
    }
  }
  if (s.tmpLeft && !Object.keys(s.tmpLeft).length) delete s.tmpLeft;
}

// v0.11.5: at a daemon's start, the lane temp directories of this project that no lane uses go (lib/lane-tmp.mjs
// sweepLaneTmp): in use is every lane this start takes up, every lane the last run recorded (one outside the range keeps
// its session), and every job a slot of this project holds. Never fails the start.
export function sweepLeftoverTmp(ctx, { prev = null, initial = {} } = {}) {
  const { root, deps } = ctx;
  const inUse = new Set();
  const add = (st) => {
    for (const k of Object.keys(st?.lanes && typeof st.lanes === 'object' ? st.lanes : {})) inUse.add(k);
    if (st?.lane?.phase != null) inUse.add(String(st.lane.phase));
  };
  add(prev);
  add(initial);
  try {
    const home = dirKey(root);
    for (const slot of deps.slots?.list?.() ?? []) {
      const job = slot.record?.job;
      if (job?.state === 'active' && slot.record.control && dirKey(slot.record.control) === home) inUse.add(laneKey({ job: job.kind, phase: job.phase == null ? null : String(job.phase) }));
    }
    const r = (deps.sweepLaneTmp ?? sweepLaneTmp)(root, inUse);
    if (r.removed.length) deps.log(`lane temp directories no lane uses removed: ${r.removed.join(', ')}`);
    if (r.kept.length) deps.log(`lane temp directories kept: ${r.kept.join('; ')}`);
  } catch (err) {
    deps.log(`lane temp directories not swept: ${errLine(err)}`);
  }
}

// A lane that finished its turn stays listed as blocked, which counts as alive: it is removed before
// phaseDone and before the next lane starts, and a failed rm fails the tick, which the next tick retries.
async function finishLane(s, ctx, agent) {
  const { phase, sessionId } = s.lane;
  // Stage 6 B4 (spec §6.1): a build lane's process ends here
  const build = s.lane.path === 'build' && Boolean(ctx.deps.build);
  const alive = !build && isAgentAlive(agent);
  noteJob(ctx, s.lane);
  if (build) endLaneProcess(ctx, s.lane, agent);
  if (alive) ctx.deps.claude.rm(sessionId);
  ctx.deps.log(LOG_LINES.phaseDone.line(phase));
  measurePhase(ctx, phase);
  await ctx.deps.notify('phaseDone', { phase });
  if (!alive && !build) removeSession(ctx, sessionId);
  // the session is gone now: its temp directory goes too (Claude Code's scratch files and GSD's hook
  // files may live there while it runs)
  removeTmp(s, ctx, String(phase), `phase ${phase}`);
  s.lane = null;
}

// The scheduler skips closed phases that GSD reports unfinished (verification stale, for example):
// logged once per distinct set (the last one is kept in the state), never notified.
function logSkipped(s, phases, deps) {
  const skipped = phases.filter((x) => x.closed && !x.complete).sort((a, b) => comparePhase(a.number, b.number));
  const numbers = skipped.map((x) => x.number);
  if (numbers.join() === (s.skippedClosed || []).join()) return;
  if (!numbers.length) {
    delete s.skippedClosed;
    return;
  }
  const why = [...new Set(skipped.map((x) => x.verification || 'missing'))].join(', ');
  deps.log(`skipped phases ${numbers.join(', ')}: checked off in the roadmap, GSD reports them unfinished (verification ${why}); re-verify by hand with /gsd-execute-phase <N>`);
  s.skippedClosed = numbers;
}

// Stage 6 B4 (spec §6.1, §6.6): a build lane (path build) runs turbo-run build N, no claude session: its liveness is a
// synthetic working agent, so the status, restart, done and merge paths run unchanged; ended, none. Else the lane's
// claude session by id.
function laneAgentOf(ctx, lane, agents) {
  if (lane?.path === 'build' && ctx.deps.build) return ctx.deps.build.alive(lane) ? { id: null, name: null, state: 'working', pid: lane.pid } : undefined;
  return lane?.sessionId ? agents.find((a) => a.id === lane.sessionId) : undefined;
}

// Stage 6 B4 (spec §6.1): the end of a lane's process before a relaunch or after its end: a build's process tree, else
// the claude session (the rm of a live one must succeed).
function endLaneProcess(ctx, lane, agent) {
  if (lane?.path === 'build' && ctx.deps.build) return ctx.deps.build.stop(lane);
  if (isAgentAlive(agent)) ctx.deps.claude.rm(lane.sessionId);
  else removeSession(ctx, lane.sessionId);
}

function removeSession(ctx, id) {
  // Stage 6 B4 (spec §6.1): a build lane has no claude session to remove
  if (!id) return;
  try {
    ctx.deps.claude.rm(id);
  } catch (err) {
    // the background service down: deps.claude logged it once; the next tick tries again
    if (!isDaemonDown(err)) ctx.deps.log(`rm session ${id} failed: ${err.message}`);
  }
}

// Whether a session may still run: listed and not ended (an unreadable list counts as running).
function mayRun(deps, id) {
  try {
    return isAgentAlive(deps.claude.list().find((a) => a.id === id));
  } catch {
    return true;
  }
}

// One wake of the lane's own conversation (spec §5.5.1, the §9 spikes): claude stop <job id>, then claude --bg
// --resume <session id> <prompt> without any other flag. A session that may still run after a failed claude stop is
// never resumed: that only starts a copy (F4). A copy cannot reach the old subagents: it is stopped and removed, and
// the wake is tried once more. Output that is neither a wake nor a copy, or an error, is a failed attempt. Returns
// { woke, why }: why is the last failure. Claude Code's background service may have idle-exited while the lane waited
// (its job listed blocked or done, no pid): claude stop then counts as done (NOT_RUNNING), and the same session is
// resumed inside a kick that holds the service up (lib/claude.mjs daemonAware). A service that stays down returns { daemonDown: true } at once: no attempt counted.
function wakeSession(ctx, lane, prompt) {
  const { deps } = ctx;
  const cwd = laneCwd(ctx.root, lane);
  // the transcript's session id from the job state, read while the lane is idle (§5.5.1 step 5); else the job id
  const target = deps.lanes?.session(lane.sessionId, cwd) || lane.sessionId;
  // Stage 6 M: the job's state names only its newest transcript; a lane woken again moves on to another one
  noteJob(ctx, lane);
  let why = '';
  for (let attempt = 1; attempt <= WAKE_ATTEMPTS; attempt++) {
    try {
      // a job the stopped service no longer runs counts as stopped; deps.claude kicks the service up for the resume
      deps.claude.stop(lane.sessionId);
    } catch (err) {
      if (isDaemonDown(err)) return { woke: false, why: errLine(err), daemonDown: true };
      deps.log(`wake ${lname(lane)}: stop ${lane.sessionId}: ${errLine(err)}`);
      if (mayRun(deps, lane.sessionId)) {
        why = errLine(err);
        deps.log(`wake ${lname(lane)} attempt ${attempt}: session ${lane.sessionId} may still run; not resumed (that would only start a copy)`);
        continue;
      }
    }
    let r;
    try {
      r = parseResume(deps.claude.resume(target, prompt, cwd), { jobId: lane.sessionId, sessionId: target });
    } catch (err) {
      if (isDaemonDown(err)) return { woke: false, why: errLine(err), daemonDown: true };
      why = errLine(err);
      deps.log(`wake ${lname(lane)} attempt ${attempt}: ${why}`);
      continue;
    }
    if (r.woke) {
      deps.log(`wake ${lname(lane)}: woke session ${lane.sessionId}`);
      return { woke: true, why: '' };
    }
    if (!r.copyId) {
      why = 'claude reported neither a wake nor a copy';
      deps.log(`wake ${lname(lane)} attempt ${attempt}: ${why}`);
      continue;
    }
    why = `claude started a copy ${r.copyId}`;
    deps.log(`wake ${lname(lane)} attempt ${attempt}: started a copy ${r.copyId}; stopped and removed`);
    for (const f of ['stop', 'rm']) {
      try {
        deps.claude[f](r.copyId);
      } catch (err) {
        deps.log(`${f} copy ${r.copyId}: ${errLine(err)}`);
      }
    }
  }
  return { woke: false, why };
}

// The session did not wake: it goes, and a new one starts (spec §5.5.1 step 4, path continuation). startLane puts
// the undelivered answers into its prompt; the skill delivers them by the continuation path. The guards of every
// other relaunch hold here too: a full lane on a phase GSD completed waits under a safe-mode supervisor
// (holdDowngradedLane: 'held'), and no session starts next to one that may still run: when claude rm cannot remove
// it, the lane keeps it ('kept') and the caller counts the try; when the background service stays down, 'daemon-down'
// (nothing counted, the next tick tries again). Returns 'relaunched', 'held', 'kept' or 'daemon-down'; a failed launch
// throws, as every launch does.
async function relaunchAfterFailedWake(ctx, lane, phase, at) {
  const { deps, root } = ctx;
  if (await holdDowngradedLane(lane, ctx, phase, readLaneStatus(root, recordKey(lane)))) return 'held';
  deps.log(`wake ${lname(lane)}: the session did not wake; starting a new session (continuation path)`);
  // a session still listed, in any state (claude agents may report a live one as ended), goes first and its rm must
  // succeed; an unlisted one is gone already; an unreadable list counts as listed
  let listed = true;
  try {
    listed = deps.claude.list().some((a) => a.id === lane.sessionId);
  } catch { /* unknown: remove it */ }
  if (listed) noteJob(ctx, lane);
  if (listed) {
    try {
      deps.claude.rm(lane.sessionId);
    } catch (err) {
      if (isDaemonDown(err)) return 'daemon-down';
      deps.log(`wake ${lname(lane)}: session ${lane.sessionId} was not removed (${errLine(err)}) and may still run; no new session next to it`);
      return 'kept';
    }
  }
  // listed again: the copies just removed must not be adopted
  const { adopted, ...started } = startLane(phase, deps.claude.list(), ctx, { resume: true, exclude: lane.sessionId, at, place: placeOf(ctx, lane) });
  Object.assign(lane, started, { notified: {}, blockedSince: null, mode: relaunchMode(lane, adopted, ctx) });
  return 'relaunched';
}

// The relaunch after a failed wake; a failure that fails the tick keeps this tick's count of tries (laneKeep, applied
// by failedTick), so the bounds of D13 hold across failing ticks too.
async function relaunchCounted(ctx, lane, phase, at, keep) {
  try {
    return await relaunchAfterFailedWake(ctx, lane, phase, at);
  } catch (err) {
    throw Object.assign(err, { laneKeep: keep(errLine(err)) });
  }
}

// The lane question the lane's fresh needs-owner record names, or null (review 1: no other lane question counts).
function currentAsk(root, lane) {
  const record = readLaneStatus(root, recordKey(lane));
  return record?.status === 'needs-owner' && isFresh(record, lane.launchedAt) ? askNamed(record.reason) : null;
}

// Stage 6 B4 (spec §6.5, §6.6): a build lane's wake: its process ends (when it still runs) and `turbo-run build N
// --resume` starts, which takes its answered cards and its inbox from disk. -> true
async function relaunchBuild(ctx, lane, at) {
  endLaneProcess(ctx, lane, undefined);
  const { adopted, ...started } = startLane({ number: lane.phase }, [], ctx, { resume: true, at, place: placeOf(ctx, lane) });
  Object.assign(lane, started, { notified: {}, blockedSince: null });
  delete lane.inboxWake;
  return true;
}

// lib/main-moved.mjs: a slot lane's answers came after the main branch moved: the commits since its earliest asked
// question go to its inbox as a note, once per answer set (lane.movedNoted). A checkout-mode lane commits to the main
// branch itself: nothing foreign to tell. Returns how many commits the note names (0: none, or noted before).
export function noteMainMoved(ctx, lane, ready, key, at) {
  if (!lane.slotPath || lane.movedNoted?.key === key) return 0;
  lane.movedNoted = { key, count: 0 };
  const asked = ready.map((q) => Date.parse(q.askedAt ?? '')).filter(Number.isFinite);
  if (!asked.length) return 0;
  const moved = (ctx.deps.movedSince ?? movedSince)(ctx.root, new Date(Math.min(...asked)).toISOString());
  if (!moved.length) return 0;
  try {
    appendInbox(ctx.root, lane.phase, { kind: 'note', by: 'turbo', text: movedNote(moved, lane.phase, ctx.config?.lang) }, { now: new Date(at) });
  } catch (err) {
    ctx.deps.log(`${lname(lane)}: the main-branch note did not reach its inbox: ${errLine(err)}`);
    return 0;
  }
  lane.movedNoted.count = moved.length;
  ctx.deps.log(`${lname(lane)}: the main branch got ${moved.length} commit${moved.length === 1 ? '' : 's'} since its question; told in its inbox`);
  return moved.length;
}

// spec §5.5.1: every question the lane stopped for has an answer → its own conversation goes on. Returns true when
// it tried this tick (woke the lane, started a new session for it, or counted a failed try). After ANSWER_WAKES tries
// for the same answers it stops; when the last try did not reach a session, the owner is told once.
async function wakeForAnswers(ctx, lane, phase, at) {
  const { deps, root } = ctx;
  if (!deps.claude.resume) return false;
  const { waiting, ready } = deliveryState(root, recordKey(lane), { ask: currentAsk(root, lane) });
  if (waiting.length || !ready.length) return false;
  const ids = ready.map((q) => q.id);
  // the same answers: each question's revision and the time of its answer (a checkpoint that stopped again and got a
  // new answer is a new set, D13)
  const key = ready.map((q) => `${q.id}:${q.rev || 1}:${q.answer?.at ?? ''}`).join(',');
  // the main branch moved since the lane asked: a note in its inbox before it acts on the answers, once per answer set
  const moved = noteMainMoved(ctx, lane, ready, key, at);
  // Stage 6 B4 (spec §6.5): a build reads its answered cards itself: it is relaunched with --resume
  if (lane.path === 'build' && ctx.deps.build) return relaunchBuild(ctx, lane, at);
  const count = lane.woken?.key === key ? lane.woken.count : 0;
  if (count >= ANSWER_WAKES) {
    if (lane.woken.failed && !lane.woken.told) {
      deps.log(`${lname(lane)}: the answers to ${ids.join(', ')} did not reach session ${lane.sessionId} in ${count} tries; waiting for the owner`);
      await deps.notify('laneNeedsOwner', { phase: notePhase(lane), reason: `the answers to ${ids.join(', ')} did not reach session ${lane.sessionId} (${lane.woken.failed})` });
      lane.woken.told = true;
    }
    return false;
  }
  // the background service down (logged once by deps.claude): the try is undone and made again at the next tick
  const before = lane.woken;
  // v0.11.10: who answered each (its answer's channel): an answer of the owner's assistant or of turbo is no owner's
  if (!deps.claude.isDown?.()) deps.log(`${lname(lane)}: answered: ${ready.map((q) => `${q.id} ${whoAnswered(q.answer?.by)}`).join(', ')}; waking session ${lane.sessionId}`);
  lane.woken = { key, count: count + 1, at };
  // v0.3.3 (D4): a question the lane asked itself goes to the lane, named with the chosen option
  const own = ready.filter((q) => q.source === 'lane').map((q) => ({ id: q.id, option: q.answer?.option ?? null, label: q.answer?.label ?? null, by: q.answer?.by ?? null }));
  const cps = ready.filter((q) => q.source !== 'lane').map((q) => q.id);
  // review of 0.11.7: who answered each, so an answer the owner did not give is never announced as theirs
  const by = Object.fromEntries(ready.filter((q) => q.source !== 'lane').map((q) => [q.id, q.answer?.by ?? null]));
  const w = wakeSession(ctx, lane, wakePrompt(ctx, lane, { kind: 'answers', ids: cps, lane: own, by, moved: moved || lane.movedNoted?.count || 0 }));
  const undo = () => {
    if (before === undefined) delete lane.woken;
    else lane.woken = before;
    return true;
  };
  if (w.daemonDown) return undo();
  if (w.woke) {
    // its needs-owner record is older than this: it no longer counts
    Object.assign(lane, { launchedAt: at, notified: {}, blockedSince: null });
    return true;
  }
  const outcome = await relaunchCounted(ctx, lane, phase, at, (why) => ({ woken: { ...lane.woken, failed: why } }));
  if (outcome === 'daemon-down') return undo();
  if (outcome === 'kept') lane.woken.failed = w.why || 'the session could not be stopped or removed';
  return true;
}

// Whether the lane session answered since a time (the probe reads its transcript); no answer when it cannot tell.
function replied(ctx, lane, sinceMs) {
  try {
    return Boolean(ctx.deps.lanes.replied?.(lane.sessionId, sinceMs, laneCwd(ctx.root, lane)));
  } catch (err) {
    ctx.deps.log(`${lname(lane)}: reply check failed: ${errLine(err)}`);
    return false;
  }
}

// v0.13.2: a command the session itself left running in the background keeps the lane busy too. Claude Code moves one there
// at its timeout (a full test run); the session ends its turn (checkStall's ended) to wait for it, and wakes when it ends.
// The wake after stall_minutes ended the run, the session began it again, and so on. At most build.timeout_min per command: a
// server left running hides no hang for good.
function ownBackground(ctx, lane, sinceMs, now) {
  try {
    const c = ctx.deps.lanes.background?.(lane.sessionId, sinceMs, laneCwd(ctx.root, lane));
    return c && now - c.startMs < buildSettings(ctx.config).timeoutMin * 60000 ? c : null;
  } catch (err) {
    ctx.deps.log(`${lname(lane)}: background command check failed: ${errLine(err)}`);
    return null;
  }
}

// 0.13.1: when the lane's session began to run as it runs now (ms): its launch, or its last wake or resume. Each of those
// stopped the session, and every helper and command with it, and nothing answers the call a helper was ended in: its
// transcript goes on looking like a command at work until its time limit (up to an hour). After a wake out of a permission
// prompt that call kept the lane busy, then counted as overrun, and the working session was woken in the middle of its
// turn; a new prompt waited for it too. What began before this time runs no more. (Before the first resume of a usage
// limit its at is when the wait began, its since: nothing was stopped then, and a helper's command may still run.)
function runningSince(lane) {
  const own = (x) => (x?.id === lane.sessionId ? x : null);
  const limit = own(lane.limit);
  const ats = [lane.launchedAt, lane.stall?.at, own(lane.prompt)?.at, limit?.at === limit?.since ? null : limit?.at];
  return Math.max(...ats.map((x) => Date.parse(x) || 0));
}

// The lane's activity as the probe reads it, without what a wake stopped (runningSince); null without a probe.
function laneActivity(ctx, lane, now) {
  const since = runningSince(lane);
  const live = ctx.deps.lanes?.activity(lane.sessionId, now, stallMs(ctx.config), laneCwd(ctx.root, lane), since) ?? null;
  return live && { ...live, calls: (live.calls ?? []).filter((c) => !(c.startMs < since)) };
}

// spec §5.5.6: a lane alive (or with its turn ended and no record) that is silent by liveness.mjs is woken with the
// interruption prompt: it wrote nothing, neither its transcript nor its subagents', for stall_minutes, or a command in
// its tree ran past its timeout and nothing was written since. A lane with a command in flight within its timeout is
// busy, never woken: a wake stops the session and would end the command. Returns 'woken', or the lane's activity
// { lastMs, active, calls }, with busy (the command in flight) while one runs; null without a probe. No transcript found
// is no proof of a stall.
async function checkStall(ctx, lane, phase, now, at, { ended = false } = {}) {
  const { deps } = ctx;
  // Stage 6 B4 (spec §6.2): a build watches its own sessions (their stall and time limits); it is never woken
  if (lane.path === 'build') return null;
  // a full lane under a safe-mode supervisor waits for the owner (holdDowngradedLane), never for a wake
  if (!deps.lanes || !deps.claude.resume || (lane.mode === 'full' && laneMode(ctx) !== 'full')) return null;
  const stall = stallMs(ctx.config);
  let live;
  try {
    live = laneActivity(ctx, lane, now);
  } catch (err) {
    deps.log(`${lname(lane)}: activity check failed: ${errLine(err)}`);
    return null;
  }
  if (!live || live.lastMs === null) return live;
  const wokenAt = Date.parse(lane.stall?.at);
  // D13: progress after a wake is what the woken session did itself, an answer of its own; the wake prompt it records
  // (and what claude stop writes) moves the transcript's time too, so a write alone is no progress
  if (Number.isFinite(wokenAt) && live.lastMs > wokenAt && replied(ctx, lane, wokenAt)) {
    lane.stall = null;
    lane.notified.stalled = false;
  }
  // #8: silence counts from the last resume after a usage limit too (limitStep)
  const sessionMs = runningSince(lane);
  const floorMs = Math.max(sessionMs, ctx.wokeAt ?? 0);
  const state = liveness({ lastMs: live.lastMs, calls: live.calls, nowMs: Number(now), stallMs: stall, floorMs });
  if (state.state === 'busy') return { ...live, busy: state.call };
  if (live.active || (state.state !== 'silent' && !ended)) return live;
  // (its commands count from the last launch or wake; a sleep of the machine starts none anew)
  const own = state.call ? null : ownBackground(ctx, lane, sessionMs, now);
  if (own) return { ...live, busy: own };
  if (state.state !== 'silent') return live;
  const minutes = Math.floor((now - live.lastMs) / 60000);
  const why = state.call ? `a ${state.call.tool} command ran past its time limit and nothing was written for ${minutes} min` : `no transcript write for ${minutes} min`;
  const count = lane.stall?.count || 0;
  if (count >= MAX_STALL_WAKES) {
    if (!lane.notified.stalled) {
      deps.log(`${lname(lane)}: ${why}, also after ${count} wakes`);
      await deps.notify('laneStalled', { phase: notePhase(lane), minutes, wakes: count, id: lane.sessionId });
      lane.notified.stalled = true;
    }
    return live;
  }
  if (!deps.claude.isDown?.()) deps.log(`${lname(lane)}: ${why}; waking session ${lane.sessionId}`);
  const before = lane.stall;
  lane.stall = { count: count + 1, at };
  const w = wakeSession(ctx, lane, wakePrompt(ctx, lane, { kind: 'stall', minutes }));
  const outcome = w.daemonDown ? 'daemon-down' : w.woke ? 'woke' : await relaunchCounted(ctx, lane, phase, at, () => ({ stall: lane.stall }));
  // the background service down: no wake counted, the next tick tries again
  if (outcome === 'daemon-down') {
    lane.stall = before ?? null;
    return 'woken';
  }
  if (outcome === 'woke') Object.assign(lane, { notified: {}, blockedSince: null });
  // what the view tells the owner turbo did: a new session started in place of one that did not wake, or a session
  // it could neither wake nor replace (kept: it may still run)
  if (outcome === 'relaunched') lane.stall.relaunched = true;
  if (outcome === 'kept') lane.stall.missed = true;
  return 'woken';
}

// #8 (live 2026-12-02): a lane session the account's usage limit stopped ended its turn on Claude Code's «You've hit
// your weekly limit · resets Dec 5, 5am (Asia/Bangkok)»; the supervisor read it as blocked, then silent, and woke it into
// the same limit every 15 minutes. As the build path does (lib/build.mjs waitOutLimit): the lane waits for the reset
// (lane.limit { id: the session, waits, resets, until, at: its last resume, since: when this wait began }; status and
// the view show it), nothing wakes, relaunches or notifies it meanwhile, then the same session goes on
// (LIMIT_RESUME_TEXT). A limit still on stops it again at once: one more wait, no session spent; past LIMIT_MAX_WAITS
// waits in a row (no answer of its own after a resume) it is left to the usual checks. A wait of a session the lane no
// longer runs (a relaunch, the owner's resume) is dropped. Build lanes wait in their own process; a full lane under a
// safe-mode supervisor waits for the owner (holdDowngradedLane), never for a resume. -> true while the lane waits or
// was resumed (this tick is done).
// #35 (v0.11.11): the owner's word that the limit was renewed sooner (turbo-run limit-reset, lib/limit-reset.mjs) ends a
// wait that began before it (lane.limit.since; a record of an older turbo has none: its last resume, lim.at, which the
// wait began after, and no word of the command can be older than the upgrade) at the next check, and is not counted.
// Review of #35: one word ends one wait of the session (lane.limit.heard: the time of the word that ended one, kept
// across its waits; a clock set back never replays it); and a full lane under a safe-mode supervisor, which waits for the
// owner, keeps no wait (status, the pane and limit-reset show none).
// #40 (turbo 0.11.10): a prep session the limit made wrap up (Claude Code's grace allowance, lib/wake.mjs limitNoteOf)
// recorded failed and ended its turn in its own words, so no stop was read and the job failed. That note (noteOf) starts
// the same wait (lane.limit.note; no reset time named: LIMIT_RETRY_MS), whatever the session recorded after it; the job
// then resumes from its step records (limitResume).
// #40 (v0.11.24): the session may record failed under the note and only then be cut off by Claude Code's own stop. The
// stop was read first, the resume told it to go on where it stopped, and its failed record failed the job. A note before
// the stop now goes with it: the wait is until the reset the stop names, the resume and the set-aside record the note's.
// #40 (v0.11.24): the waits were not bounded when Claude Code granted a new note at each wake: the woken session answers
// before the note comes, and that answer ended the run of waits, so each note began wait 1 again. The waits a note began
// are counted for the job on the lane itself (lane.noteWaits: lane.limit belongs to one session, and a new session after a
// failed wake began the count again), across its answers and its sessions: past LIMIT_MAX_WAITS of them the job ends
// failed (lane.limit.spent; laneStep's stopLane), whatever it recorded: left to the usual checks, a session that
// recorded nothing was woken as stalled every 15 minutes, its answer after each wake ending each spell of stall wakes.
// A wait the owner ended gives one back.
// Review of #40 (v0.11.24): a note the step took is spent for good (lane.limit.noteAt, kept through an answer of its own
// as heard is): the answer dropped the last resume, and the same note began a second wait at the next check. A stall wake
// is no floor for the note: the note before it is still the reason when Claude Code cuts the woken turn off at once.
// The note goes with a stop only when the session said nothing of its own later than LIMIT_RETRY_MS after the note (the
// probe's replied): a note, two hours of work and then a stop resumed by the note's path and set a real failed aside.
// What stays assumed: a wrap-up whose own words went on past that time loses the note at the stop, and the session goes
// on by the plain stop's path, as before #40's note.
// #40 (v0.13.1): a phase lane read Claude Code's stop alone, so a phase session the limit made wrap up reached the owner
// as a failed phase. It waits and goes on by the note as a job does, bounded the same way, with what a phase has and a
// job has not:
// - helpers in the background. Claude Code's note says that they keep going on the grace allowance, and a phase's turn
//   ends to wait for them: a turn that ended without a record while one works begins no wait (helpersWork), for the
//   resume at its end would stop the helper; the helper's own end wakes the session.
// - hours of work after a note it did not stop for. Then only a failed record still goes by that note (a session that
//   waited for its helpers records it long after the note; a real one is set aside once, as a job's); a turn that ended
//   without a record, or a paused-context, more than LIMIT_RETRY_MS of its own words later is not the note's.
// - more than one limit. The waits its notes began count in a row: a note more than LIMIT_RETRY_MS after the last launch
//   or resume met a new limit, and the count begins again. Past the bound the phase stops (usageLimit); the owner's
//   resume gives its waits back.
// v0.13.2: a stop whose reset does not read is waited out for days (lib/headless.mjs limitWait), its waits counted apart
// (lane.limit.blind, among waits; unread: this wait is one); a note's waits (it names no reset) lengthen the same way
// but keep their own bound (noteWaits).
// v0.13.2: a session an expired login or a payment due stopped (cut.kind) waits the same way, tried again at the pace of a
// reset nobody named: the owner is told once what to do (tellAccount), and the session goes on within the hour after it.
// #68: a session that could not reach the API (cut.kind network: its first minutes without internet read as silence, it was woken
// twice into the same error, and the owner heard that waking did not help) waits so too, and as the build's do (lib/build.mjs
// waitOutLimit): once a minute the supervisor looks whether the API's host answers, one look for all lanes (apiAnswering), and the
// session goes on when it does, from the second outage with no progress between them on only after a gap that grows (networkWait;
// lane.limit.outage: which one it is, goesOn: the end of its gap). lane.limit.from: since when, answered: such a look ended the wait; when the session did not reach
// the API all the same, the next wait has none (noLook). The owner hears of it as of a limit with no reset, after an hour of tries.
// A response cut in the middle leaves an answer of the session's own, which ends a run of waits: on a line that cuts every answer
// such a lane was resumed every minute, for the tokens of each, without an end; left to the usual checks after 8 of them, it was woken
// from its silence every quarter of an hour, for its half answer ended that count too (the hostile read of 0.13.7: 97 wakes in a day).
// So its outages are counted on the lane (lane.outages { n, fp, since }), across its answers and its sessions, as a note's waits are,
// and progress alone begins the count again (fp: deps.fingerprint, as for a restart): time tells nothing, since Claude Code tries by
// itself for up to an hour on a line that goes silent. Past LIMIT_MAX_WAITS outages, or past its waits of one, the lane stops as one
// past its note waits does (lane.limit.spent: 'network', error: the last API error), by a reason of its own, and nothing wakes it: a
// phase waits for the owner's resume or a new start, which clear the count; a job ends failed.
// The record the note's wait sets aside is written back to running when the wait begins: status, the pane and the brief
// read the record, and would name the phase (or the job) as failed for as long as it waits.
async function limitStep(ctx, lane, phase, agent, now, at) {
  const { deps } = ctx;
  if (lane.path === 'build' || !lane.sessionId || !deps.lanes?.limit || !deps.claude.resume) return false;
  if (lane.mode === 'full' && laneMode(ctx) !== 'full') {
    if (lane.limit?.until) lane.limit.until = null;
    return false;
  }
  let lim = lane.limit?.id === lane.sessionId ? lane.limit : null;
  if (!lim) delete lane.limit;
  const nowMs = Number(now);
  if (lim?.until) {
    // it runs again (the owner woke it): the wait is over
    if (!turnEnded(agent)) {
      lim.until = null;
      return false;
    }
    // (an until that does not read is past, as before)
    if (!(nowMs < Date.parse(lim.until))) return limitResume(ctx, lane, lim, phase, at);
    const said = limitResetAfter(ctx.root, Math.max(Date.parse(lim.since) || Date.parse(lim.at) || 0, Date.parse(lim.heard) || 0), nowMs);
    if (said !== null) return limitResume(ctx, lane, lim, phase, at, { owner: said });
    if (lim.kind !== 'network' || lim.noLook || nowMs - Date.parse(lim.since) < NETWORK_LOOK_MS || nowMs < Date.parse(lim.goesOn) || !(await apiAnswering(ctx, nowMs))) return true;
    lim.answered = true;
    return limitResume(ctx, lane, lim, phase, at);
  }
  if (!turnEnded(agent)) return false;
  const heard = lim?.heard ?? null;
  const job = lane.job === 'prep' || lane.job === 'annotate';
  const what = job ? 'job' : 'phase';
  const retryMs = deps.limitRetryMs ?? LIMIT_RETRY_MS;
  // #40 (v0.11.24): a note no newer than the launch, the last resume (lim.at, gone once an answer of its own ends the run
  // of waits) or the last note the step took (lane.limit.noteAt, kept through that answer) is spent
  const noteAt = lim?.noteAt ?? null;
  const resumedAt = Date.parse(lim?.at) || 0;
  // an answer of its own after the last resume ends the run of waits (the word it heard and the spent note stay)
  if (lim?.at && replied(ctx, lane, Date.parse(lim.at))) {
    if (heard || noteAt) lane.limit = { id: lane.sessionId, ...(heard ? { heard } : {}), ...(noteAt ? { noteAt } : {}) };
    else delete lane.limit;
    lim = null;
  }
  if (lim?.gaveUp) return false;
  const since = Math.max(Date.parse(lane.launchedAt) || 0, Date.parse(lane.stall?.at) || 0, Date.parse(lim?.at) || 0);
  let cut;
  try {
    cut = deps.lanes.limit(lane.sessionId, since, laneCwd(ctx.root, lane));
  } catch (err) {
    deps.log(`${lname(lane)}: usage limit check failed: ${errLine(err)}`);
    return false;
  }
  // #40 (v0.11.24): the note counts also when Claude Code's own stop followed it: the wait is the stop's, the resume
  // the note's. The note is read apart: a failed read leaves the stop it would have joined as it is. A stall wake is no
  // floor for it: Claude Code may cut the woken turn off at once, the note before the wake still the reason.
  let n = null;
  let unread = false;
  try {
    n = noteOf(ctx, lane, Math.max(Date.parse(lane.launchedAt) || 0, resumedAt, Date.parse(noteAt) || 0));
  } catch (err) {
    unread = true;
    deps.log(`${lname(lane)}: wrap-up note check failed: ${errLine(err)}`);
  }
  // the note goes with the stop only when the session said nothing of its own later than LIMIT_RETRY_MS after the note
  // (the grace, and the time a noted session would have waited anyway): a session that worked on past it met a stop of
  // its own. Silence and a stall wake between them are no work: Claude Code cuts a woken turn off at once.
  const record = n ? readLaneStatus(ctx.root, recordKey(lane)) : null;
  const recorded = isFresh(record, lane.launchedAt) && (record.status === 'failed' || record.status === 'paused-context') ? record.status : null;
  // v0.13.1: a phase that worked past the note, or whose helpers still work (above)
  const glued = n && !cut?.kind
    && !((cut || (!job && recorded !== 'failed')) && replied(ctx, lane, n.atMs + retryMs))
    && !(!job && !cut && !recorded && helpersWork(ctx, lane, now));
  const stop = glued ? { limit: cut?.limit ?? null, resets: cut?.resets ?? null, atMs: n.atMs, note: n.note, cut: Boolean(cut) } : cut;
  if (!stop) return false;
  // the note this step took is spent, whatever it does with it; when its read failed, any note before the stop is
  const markMs = n ? n.atMs : unread && cut ? Math.max(cut.atMs, Date.parse(noteAt) || 0) : null;
  const mark = markMs !== null ? { noteAt: new Date(markMs).toISOString() } : noteAt ? { noteAt } : {};
  const waits = (lim?.waits ?? 0) + 1;
  // #40 (v0.11.24): the waits a wrap-up note began for this job, on the lane itself (lane.noteWaits): neither an answer of
  // its own nor a new session (a failed wake, a stall or paused-context relaunch) begins the count again; v0.13.1: a
  // phase's begins again with a note of a new limit (above)
  const newLimit = !job && n && n.atMs - Math.max(Date.parse(lane.launchedAt) || 0, resumedAt) > retryMs;
  const noteWaits = (newLimit ? 0 : Number(lane.noteWaits) || 0) + (stop.note ? 1 : 0);
  const max = deps.limitMaxWaits ?? LIMIT_MAX_WAITS;
  const blindSoFar = lim?.blind ?? 0;
  const lost = stop.kind === 'network';
  if (lost) lane.outages = outagesOf(ctx, lane, phase, stop, lim);
  const { until: untilMs, read = false, goesOn = null } = lost ? networkWait({ n: lane.outages.n, sinceMs: Date.parse(lane.outages.since), nowMs, blind: blindSoFar, retryMs }) : limitWait(stop.resets, { nowMs, atMs: cut?.atMs ?? nowMs, resetsAt: cut?.resetsAt, blind: Math.max(blindSoFar, stop.note ? noteWaits - 1 : 0), retryMs });
  const blind = blindSoFar + (read ? 0 : 1);
  const maxBlind = deps.limitMaxWaits ?? LIMIT_BLIND_MAX_WAITS;
  const again = lost && lane.outages.n > max;
  if ((read ? waits - blind > max : blind > maxBlind) || noteWaits > max || again) {
    // past its note waits a job ends failed, a phase stops (lane.limit.spent: laneStep and step stop it at once); past its
    // waits in a row it is left to the usual checks. No wait begins, so none is counted.
    // (#68: so is one that lost the network for good)
    const spent = lost ? 'network' : noteWaits > max;
    lane.limit = { ...lim, id: lane.sessionId, waits, until: null, at: lim?.at ?? at, gaveUp: true, ...(heard ? { heard } : {}), ...mark, ...(spent ? { spent } : {}), ...(lost ? { error: stop.error } : {}) };
    deps.log(lost
      ? `${lname(lane)}: ${again ? `session ${lane.sessionId} lost its connection to the API again after ${max} outages with no progress between them` : `the API could not be reached in ${maxBlind} waits`} (${stop.error}); the ${what} ${job ? 'ends failed' : 'stops'}`
      : spent
      ? `${lname(lane)}: Claude Code's wrap-up note came again after ${max} wait${max === 1 ? '' : 's'} of the ${what} (session ${lane.sessionId}) for the account's usage limit; the ${what} ${job ? 'ends failed' : 'stops'}`
      : `${lname(lane)}: the account's usage limit did not reset in ${read ? max : maxBlind} waits; session ${lane.sessionId} is left to the usual checks`);
    return false;
  }
  const until = new Date(untilMs).toISOString();
  // the record it left under the note, set aside for every reader (above)
  if (stop.note && recorded) writeLaneStatus(ctx.root, recordKey(lane), 'running', { sessionId: lane.sessionId, at });
  const kind = stop.kind ?? null;
  const nth = lost && lane.outages.n > 1 ? lane.outages.n : 0;
  const net = lost ? { from: lane.outages.since, ...(nth ? { outage: nth, goesOn: new Date(goesOn).toISOString() } : {}), ...(lim?.answered ? { noLook: true } : {}) } : null;
  lane.limit = { id: lane.sessionId, waits, ...(blind ? { blind } : {}), ...(read ? {} : { unread: true }), ...(kind ? { kind } : {}), ...net, resets: stop.resets ?? null, until, at: lim?.at ?? at, since: at, ...(heard ? { heard } : {}), ...(stop.note ? { note: stop.note } : {}), ...mark };
  if (stop.note) {
    lane.noteWaits = noteWaits;
    const then = stop.cut ? `, then stopped it (resets ${stop.resets ?? 'at a time it did not name'})` : '';
    deps.log(`${lname(lane)}: the account's usage limit made session ${lane.sessionId} wrap up (Claude Code's wrap-up note at ${new Date(stop.atMs).toISOString()})${then}${recorded ? `; the ${recorded} status it recorded is set aside` : ''}; the ${what} goes on in the same session after ${until}; nothing wakes it until then`);
  } else if (net) deps.log(`${lname(lane)}: session ${lane.sessionId} ${stop.reached ? 'lost its connection to' : 'could not reach'} the API (${stop.error})${nth ? `, outage ${nth} of ${max} with no progress between them; it` : `; it waits for the network since ${net.from} and`} goes on in the same session ${goesOn >= untilMs ? `at ${until}` : net.noLook ? `after ${until} (the API's host answers, but the session did not reach it)` : `${goesOn > nowMs ? `at ${net.goesOn}, once the API's host answers` : `once the API's host answers (looked for every minute)`}, after ${until} at the latest`}; nothing wakes it until then`);
  else if (kind) deps.log(`${lname(lane)}: ${ACCOUNT_STOPS[kind]} and stopped session ${lane.sessionId}; it is tried again after ${until}, then every hour (${kind === 'auth' ? 'logged in' : 'settled'} already: turbo-run limit-reset)`);
  else deps.log(`${lname(lane)}: the account's usage limit stopped session ${lane.sessionId} (resets ${stop.resets ?? 'at a time it did not name'}); it goes on in the same session after ${until}; nothing wakes it until then`);
  if (!read && !stop.note && !kind && blind === 1) deps.log(`${lname(lane)}: ${unreadResetText(stop.resets)}`);
  if ((kind && !net) || (!read && !stop.note && Math.max(blind, nth) >= BLIND_TELL)) await tellAccount(ctx, lane, kind ?? 'limit', nowMs);
  return true;
}

const ACCOUNT_STOPS = { auth: 'the login of the account expired', payment: 'the payment or the credit of the account has to be settled' };
// One notice for all lanes: the account is one. Told again only when it still stops them half a day later.
const ACCOUNT_TELL_MS = 12 * 3600000;
async function tellAccount(ctx, lane, kind, nowMs) {
  const told = (ctx.accountTold ??= {});
  if (nowMs - (told[kind] ?? -Infinity) < ACCOUNT_TELL_MS) return;
  told[kind] = nowMs;
  await ctx.deps.notify('accountWaits', { phase: notePhase(lane), kind });
}

// #68: how many outages the lane met with no progress between them, this one with them, and since when it lasts (lane.outages,
// limitStep); a stop with no answer since the last is the same outage.
function outagesOf(ctx, lane, phase, stop, lim) {
  const fp = ctx.deps.fingerprint(phase, laneCwd(ctx.root, lane));
  const had = lane.outages?.fp === fp ? lane.outages.n : 0;
  if (lim?.kind === 'network' && !stop.reached) return { n: Math.max(1, had), fp, since: lane.outages?.since ?? lim.from };
  return { n: had + 1, fp, since: new Date(stop.atMs).toISOString() };
}

// #68: whether the API's host answers (lib/headless.mjs apiAnswers), looked for at most once a minute for all lanes.
async function apiAnswering(ctx, nowMs) {
  const last = ctx.apiLook;
  if (!last || nowMs < last.at || nowMs - last.at >= NETWORK_LOOK_MS) ctx.apiLook = { at: nowMs, answers: Boolean(await ctx.deps.apiAnswers?.()) };
  return ctx.apiLook.answers;
}

// #40 (v0.13.1): a phase started again by the owner (its restarts counted afresh) has its waits for the wrap-up note back;
// the old session's lane.limit goes at once: its spent would stop the phase again at a check that skips limitStep.
function forgetLimit(lane) {
  delete lane.limit;
  delete lane.noteWaits;
  delete lane.outages;
}

// #40: Claude Code's wrap-up note in the lane's session (the probe's limitNote: { note, atMs }), or null.
const noteOf = (ctx, lane, sinceMs) => ctx.deps.lanes.limitNote?.(lane.sessionId, sinceMs, laneCwd(ctx.root, lane)) ?? null;

// #40 (v0.13.1): whether a helper of the lane still works, or a command in flight within its timeout, as checkStall reads
// them. A read that fails says yes: no wait begins on it, and the next check reads again (checkStall logs the failure).
function helpersWork(ctx, lane, now) {
  const stall = stallMs(ctx.config);
  try {
    const live = laneActivity(ctx, lane, now);
    return Boolean(live?.active) || liveness({ lastMs: live?.lastMs, calls: live?.calls, nowMs: Number(now), stallMs: stall }).state === 'busy';
  } catch {
    return true;
  }
}

// The reset is past, or the owner said the limit has reset (owner): the same session goes on (wakeSession,
// LIMIT_RESUME_TEXT); one that does not wake is replaced as after any failed wake. The background service down: tried
// again at the next tick. A wait the owner ended is given back once it is over (not counted against LIMIT_MAX_WAITS),
// and the word that ended it is kept (heard). owner: the time of the owner's word, else null.
// #40: a session the limit made wrap up (lim.note) resumes its job or its phase from its step records (its own resume
// prompt after LIMIT_NOTE_RESUME_TEXT), and once woken what it recorded before no longer counts: launchedAt moves.
async function limitResume(ctx, lane, lim, phase, at, { owner = null } = {}) {
  const w = wakeSession(ctx, lane, lim.note ? `${LIMIT_NOTE_RESUME_TEXT} ${wakePrompt(ctx, lane, { kind: 'limit' })}` : `${lim.kind === 'network' ? NETWORK_RESUME_TEXT : lim.kind ? ACCOUNT_RESUME_TEXT : LIMIT_RESUME_TEXT} ${COMMANDS_ENDED}`);
  if (w.daemonDown) return true;
  const over = () => {
    if (owner !== null) Object.assign(lim, { waits: Math.max(0, (Number(lim.waits) || 1) - 1), ...(lim.unread ? { blind: Math.max(0, (Number(lim.blind) || 1) - 1) } : {}), heard: new Date(owner).toISOString() });
    if (owner !== null && lim.note) lane.noteWaits = Math.max(0, (Number(lane.noteWaits) || 1) - 1);
    Object.assign(lim, { until: null, at });
  };
  if (w.woke) {
    const until = lim.until;
    over();
    Object.assign(lane, { notified: {}, blockedSince: null, stall: null, ...(lim.note ? { launchedAt: at } : {}) });
    ctx.deps.log(owner !== null && lim.kind === 'network' ? `${lname(lane)}: the owner ended the wait for the network (turbo-run limit-reset); session ${lane.sessionId} goes on now`
      : lim.answered ? `${lname(lane)}: the API's host answers again; session ${lane.sessionId} goes on`
      : owner !== null
      ? `${lname(lane)}: the owner said the account's usage limit has reset (turbo-run limit-reset); session ${lane.sessionId} goes on now instead of after ${until}; this wait is not counted`
      : lim.kind || lim.unread ? `${lname(lane)}: session ${lane.sessionId} is tried again` : `${lname(lane)}: the account's usage limit has reset; session ${lane.sessionId} goes on`);
    return true;
  }
  if (await relaunchCounted(ctx, lane, phase, at, () => ({})) !== 'daemon-down') over();
  return true;
}

// #55 (a live run of 2026-12-24): two prep sessions stood at a permission prompt of a background helper, one for 55
// minutes: Claude Code asks before some deletes in bypass mode too, and nobody sees the prompt of a background session.
// The supervisor read them as blocked, kept quiet while a helper counted as at work, then said that the session waits
// for input. The prompt is lane.prompt { id: the session, since, call, what: the command that asks (transcripts.mjs
// askingCall) or null, told, woke: the commands the session was woken for, at: its last such wake }; since null: no
// prompt stands. It is named at once in the log, the status and the pane. Then, once it has stood for PROMPT_WAIT_MS (a
// prompt of the session's own is refused by Claude Code itself after two minutes; one of a background helper never is):
// - the session is woken once for that command, with the advice to do the step without it (permissionWakeText), when
//   nothing else of the lane works (restWorks): the wake stops the session and every other helper with it;
// - somebody is told, once per prompt (told): later (the wake comes when the rest is silent), or stands: the same command
//   asked again after its wake, PROMPT_WAKES wakes are spent, or no wake is turbo's to make: a lane in safe mode (as
//   ownersBlock below), or a lane_permission_mode that asks on purpose, where the answer is the owner's and is asked for
//   at once.
// The command itself (what) stays on this machine: in supervisor.json, status, the pane and the log (git ignores run/ and
// logs/, no notice and no report reads them), and in the wake prompt, which goes to the session whose helper wrote it and
// has to name what it must not run again. A notice names its kind alone (commandKind): it may carry a password.
// -> true while the prompt stands (nothing else is said of the lane: no stall wake, no block notice).
const PROMPT_WAIT_MS = 180000;
const PROMPT_WAKES = 5;
async function permissionStep(ctx, lane, phase, status, agent, now, at) {
  const { config, deps } = ctx;
  const mine = lane.prompt?.id === lane.sessionId ? lane.prompt : null;
  const none = (p) => ({ id: lane.sessionId, since: null, call: null, what: null, told: false, woke: p?.woke ?? [], at: p?.at ?? null });
  if ((status !== 'running' && status !== 'blocked') || !asksPermission(agent)) {
    // answered, or refused by Claude Code: what the session was woken for stays with it
    if (mine?.woke?.length) lane.prompt = none(mine);
    else delete lane.prompt;
    return false;
  }
  let live = null;
  // ask: the calls that may be the one that asks; asks: those that surely do, sure: their name. 0.13.1: a delete in flight
  // may as well be at work: a test run that removes its own output at its end was stopped, and the session told never to
  // run it again. Claude Code ends a command at its time limit, so one that ran past it since the prompt began never ran:
  // it asks, whatever it is. Until one has, a delete asks for sure only where no other transcript has one in flight. (One
  // past its time limit before the prompt began was left by a helper that is gone; without another it is named all the same.)
  let ask = null;
  let sure = null;
  let asks = [];
  try {
    live = laneActivity(ctx, lane, now);
    const asked = (calls) => deps.lanes.asked?.(calls, runningSince(lane)) ?? null;
    const calls = (live?.calls ?? []).filter((c) => !overran(c, Date.parse(mine?.since) || Number(now)));
    ask = live && (asked(calls) ?? asked(live.calls));
    const late = calls.filter((c) => overran(c, Number(now)));
    const may = (live?.calls ?? []).filter((c) => ask?.ids.includes(c.id));
    const several = new Set(may.map((c) => c.file)).size > 1;
    asks = late.length ? late : several ? [] : may;
    sure = late.length ? asked(late) : several ? null : ask;
  } catch (err) {
    deps.log(`${lname(lane)}: the command at the permission prompt was not read: ${errLine(err)}`);
  }
  // another call than the one named asks: that prompt was answered, this one is new
  const fresh = !mine?.since || Boolean(mine.call && ask && !ask.ids.includes(mine.call));
  const p = fresh ? { ...none(mine), since: at } : mine;
  const name = sure ?? (p.call ? null : ask);
  const named = Boolean(name && !name.ids.includes(p.call));
  if (named) Object.assign(p, { call: name.ids[0], what: name.what });
  lane.prompt = p;
  lane.blockedSince = null;
  lane.notified.blocked = false;
  if (fresh || named) deps.log(`${lname(lane)}: session ${lane.sessionId} waits on a permission prompt nobody can see${p.what ? `: ${p.what}` : ' (its transcripts do not show which command asks)'}`);

  const bypass = config.lane_permission_mode === 'bypassPermissions';
  const waited = Number(now) - Date.parse(p.since);
  // (v0.13.2: the time the machine slept is no wait, as everywhere else: the first check after it woke cut off whatever the
  // lane had at work)
  if (bypass && minutesSince(ctx, p.since, now) * 60000 < PROMPT_WAIT_MS) return true;
  const what = p.what ?? '';
  // (without a readable transcript nobody can tell whether the rest of the lane works: no wake)
  const ours = bypass && laneMode(ctx) === 'full' && lane.mode === 'full' && Boolean(deps.claude.resume) && Number.isFinite(live?.lastMs);
  const wakes = ours && !p.woke.includes(what) && p.woke.length < PROMPT_WAKES;
  if (wakes && !restWorks(ctx, lane, live, asks, p, now)) return wakeForPermission(ctx, lane, phase, p, Math.floor(waited / 60000), at);
  const told = wakes ? 'later' : 'stands';
  if (p.told !== told) {
    deps.log(`${lname(lane)}: ${wakes ? 'the rest of the lane still works: its session is woken once that is silent' : ours ? 'its session was woken for that already: waiting for an answer to the prompt' : 'waiting for an answer to the prompt'}`);
    await deps.notify('lanePermission', { phase: notePhase(lane), id: lane.sessionId, kind: commandKind(what), next: wakes ? 'later' : ours ? 'again' : '' });
  }
  p.told = told;
  return true;
}

// 0.13.1: whether anything of the lane works beside the helpers that stand at the prompt p (asks: their calls). The rest
// was silent after three minutes without a write, and the wake cut off a helper that waited for the model: Claude Code
// writes nothing meanwhile, and one answer in many takes longer. So work is, as for the stall check, also an answer the
// model still owes and a call with no time limit of its own (a file being written, a page being fetched), each for
// stall_minutes at the longest: a prompt nobody answers ends in a wake. A call that waits for a helper is no work of its own.
// A read that fails says yes, and the next check reads again.
// v0.13.2: so is a command the session itself left running in the background (ownBackground: a full test run Claude Code
// moved there at its timeout), whose call was answered at once and is no call in flight; also for stall_minutes of the
// prompt at the longest, for a server left running never ends.
function restWorks(ctx, lane, live, asks, p, now) {
  const stall = stallMs(ctx.config);
  const nowMs = Number(now);
  const files = new Set(asks.map((c) => c.file));
  const rest = live.calls.filter((c) => !files.has(c.file));
  if (liveness({ lastMs: live.lastMs, calls: rest, nowMs, stallMs: PROMPT_WAIT_MS, floorMs: Math.max(Date.parse(p.since), ctx.wokeAt ?? 0) }).state !== 'silent') return true;
  if (rest.some((c) => c.timeoutMs === null && !HELPER_TOOLS.has(c.tool) && nowMs - c.startMs < stall)) return true;
  if (minutesSince(ctx, p.since, now) * 60000 < stall && ownBackground(ctx, lane, runningSince(lane), now)) return true;
  try {
    return Boolean(ctx.deps.lanes.thinking?.(lane.sessionId, Math.max(runningSince(lane), nowMs - stall), laneCwd(ctx.root, lane)));
  } catch (err) {
    ctx.deps.log(`${lname(lane)}: activity check failed: ${errLine(err)}`);
    return true;
  }
}

// The one wake for that prompt. The background service down: nothing is counted, the next tick tries again. A session
// that does not wake is replaced as after any failed wake, and the new one keeps what the lane was woken for.
async function wakeForPermission(ctx, lane, phase, p, minutes, at) {
  const { deps } = ctx;
  if (!deps.claude.isDown?.()) deps.log(`${lname(lane)}: nobody answered that prompt for ${minutes} min and nothing else of the lane works; waking session ${lane.sessionId} once, to do the step without that command`);
  const before = { ...p };
  Object.assign(p, { woke: [...p.woke, p.what ?? ''], at });
  const w = wakeSession(ctx, lane, `${permissionWakeText({ minutes, what: p.what ?? '' })} ${wakePrompt(ctx, lane, { kind: 'permission' })}`);
  const outcome = w.daemonDown ? 'daemon-down' : w.woke ? 'woke' : await relaunchCounted(ctx, lane, phase, at, () => ({ prompt: lane.prompt }));
  if (outcome === 'daemon-down') lane.prompt = before;
  // it was not stopped, or may still run: what it runs is no older run's (runningSince)
  if (outcome === 'kept' || outcome === 'held') p.at = before.at;
  if (outcome === 'woke') Object.assign(lane, { notified: {}, blockedSince: null });
  if (outcome === 'woke' || outcome === 'relaunched') lane.prompt = { ...p, id: lane.sessionId, since: null, call: null, what: null, told: false };
  return true;
}

/// The part of a lane's step both modes share (spec §5.5): stall wakes, a blocked lane's wait, the owner's answers.
// true when it handled the status (running, blocked, needs-owner); done, paused-context and failed are the caller's.
async function sharedStatus(ctx, lane, phase, record, status, agent, now, at) {
  const { config, deps } = ctx;
  // spec §5.5.6: alive but silent for stall_minutes → woken; a turn that ended while subagents still work waits for
  // them. A blocked lane under a safe-mode supervisor, or one that runs gsd-autonomous, waits for the owner as before
  // (laneBlocked) and is never stall-woken: there a turn that ended is gsd-autonomous asking in its text.
  const ownersBlock = status === 'blocked' && (laneMode(ctx) !== 'full' || lane.mode !== 'full');
  if ((status === 'running' || status === 'blocked') && !ownersBlock) {
    const live = await checkStall(ctx, lane, phase, now, at, { ended: status === 'blocked' });
    if (live === 'woken') return true;
    if (status === 'blocked' && (live?.active || live?.busy)) {
      lane.blockedSince = null;
      lane.notified.blocked = false;
      return true;
    }
  }
  if (status === 'running') {
    lane.blockedSince = null;
    lane.notified.blocked = false;
    return true;
  }
  if (status === 'blocked') {
    // a full lane that finished its turn on a phase GSD completed waits for full mode, never as a generic block
    if (turnEnded(agent) && await holdDowngradedLane(lane, ctx, phase, record)) return true;
    lane.blockedSince ||= at;
    const waited = minutesSince(ctx, lane.blockedSince, now);
    if (waited >= config.blocked_minutes_before_notify && !lane.notified.blocked) {
      deps.log(`${lname(lane)} blocked for ${Math.floor(waited)} min`);
      await deps.notify('laneBlocked', { phase: notePhase(lane), id: lane.sessionId });
      lane.notified.blocked = true;
    }
    return true;
  }
  if (status === 'needs-owner') {
    // spec §5.5.1: the owner's answers are in → the same conversation goes on
    if (await wakeForAnswers(ctx, lane, phase, at)) return true;
    if (!lane.notified.owner) {
      // v0.3.3 (D3): a question the lane asked (turbo-run ask) reaches the owner as its plain question (owner-tick's
      // questionsReady, the pane's card, Telegram): no second notification with the lane's reason
      const asked = deliveryState(ctx.root, recordKey(lane), { ask: currentAsk(ctx.root, lane) }).waiting.filter((q) => q.source === 'lane').map((q) => q.id);
      if (asked.length) deps.log(`${lname(lane)} needs the owner: question ${asked.join(', ')} waits for the answer`);
      else {
        deps.log(`${lname(lane)} needs the owner`);
        const own = record?.status === 'needs-owner' && record.reason && isFresh(record, lane.launchedAt);
        await deps.notify('laneNeedsOwner', { phase: notePhase(lane), reason: own ? record.reason : 'human verification' });
      }
      lane.notified.owner = true;
    }
    return true;
  }
  return false;
}

// Gap 2 (v0.4.0): the first tick of a supervisor that takes a run over (turbo-run daemon sets s.takeover; tick clears
// it after its first successful step) finds the session of a lane ended (failed, stopped, done) or gone: a reboot or a
// crash took it down with the supervisor before, or the run halted on it. No supervisor watched it end, so it is no
// failure of the lane: it is relaunched as a continuation, as the owner's resume N --start does (forceRelaunch, its
// restarts counted afresh). A lane that recorded its own state since its
// launch (asked the owner, paused, failed, ready, done), a session that lives, and a phase GSD completed under a
// safe-mode lane keep their usual handling. Returns true when the lane is armed.
function takeOver(ctx, lane, agent, phase) {
  if (!lane.sessionId || lane.forceRelaunch || lane.halted) return false;
  // #68: the run halted because the phase lost the network for good; its session still stands there, ended. This start tries it again;
  // one the owner has set to work by hand goes on. Either way its outages begin anew
  if (lane.limit?.spent === 'network' && !turnEnded(agent)) forgetLimit(lane);
  else if (lane.limit?.spent === 'network') {
    ctx.deps.log(`${lname(lane)}: it had stopped because the API could not be reached; this start tries it again`);
    Object.assign(lane, { forceRelaunch: true, restarts: 0, notified: {} });
    return true;
  }
  if (isAgentAlive(agent)) return false;
  const record = readLaneStatus(ctx.root, recordKey(lane));
  if (isFresh(record, lane.launchedAt) && record.status !== 'running') return false;
  const status = inferStatus({ agent, laneRecord: record, launchedAt: lane.launchedAt, phase, mode: ctx.lanes === 'slots' ? 'full' : lane.mode || 'safe' });
  if (status !== 'failed' && status !== 'paused-context') return false;
  const ended = !agent ? 'is gone' : agent.state === 'failed' ? 'failed' : `ended (${agent.state || 'no state'})`;
  ctx.deps.log(`${lname(lane)}: session ${lane.sessionId} ${ended} before this supervisor started (a reboot, a crash or a halt); relaunching it (continuation)`);
  Object.assign(lane, { forceRelaunch: true, restarts: 0, notified: {} });
  return true;
}

/// No lane runs and none can start: an empty roadmap or range, a finished run, a dependency outside the range, parked
// phases (slots mode: the scheduler never launches one, lib/park.mjs), or a dependency cycle. Shared by both modes.
async function runEnd(s, phases, scoped, range, deps, parked = []) {
  if (!scoped.length) {
    // an empty list is a broken or empty roadmap, never a finished milestone; nor is an empty range a finished run
    if (!s.noPhases) deps.log(phases.length ? `no phase of the milestone is in the range ${rangeLabel(range)}; waiting` : 'no phases in the current milestone; waiting');
    s.noPhases = true;
  } else if (scoped.every(isFinished)) {
    if (range) {
      deps.log(`phases ${rangeLabel(range)} done`);
      await deps.notify('rangeDone', { range: rangeLabel(range) });
    } else {
      deps.log('milestone done');
      await deps.notify('milestoneDone', {});
    }
    s.finished = true;
  } else if (rangeBlocker(phases, range)) {
    // only the owner can change the range or finish the phase outside it
    const { phase, dep } = rangeBlocker(phases, range);
    deps.log(`phases ${rangeLabel(range)} wait: phase ${phase} depends on phase ${dep} outside the range, which is not finished; halted`);
    await deps.notify('rangeBlocked', { range: rangeLabel(range), phase, dep });
    s.halted = true;
  } else if (!s.noReady) {
    const unfinished = scoped.filter((x) => !isFinished(x)).map((x) => x.number);
    // v0.11.14 (live run 2026-12-07): a parked phase is never launched and no dependency of the phases after it; it
    // read as a cycle and the notice sent the owner to ROADMAP.md
    const held = new Set(parked.map(String));
    const parkedOnes = unfinished.filter((n) => held.has(String(n)));
    // every other unfinished phase waits on another unfinished one: a dependency cycle
    const behind = unfinished.filter((n) => !held.has(String(n)));
    // v0.13.2: the loop's own phases, not everything that waits behind it
    const loop = cycleOf(scoped.filter((x) => !held.has(String(x.number))));
    const waiting = loop.length ? loop : behind;
    if (parkedOnes.length) {
      const undo = parkedOnes.map((n) => `turbo-run park ${n} --undo`).join(', ');
      deps.log(`no ready phase: ${parkedOnes.length === 1 ? `phase ${parkedOnes[0]} is` : `phases ${parkedOnes.join(', ')} are`} parked, and a parked phase is never started (take it back: ${undo})${waiting.length ? `; ${waiting.join(', ')} wait on each other` : ''}; waiting`);
      await deps.notify('phasesParked', { phases: parkedOnes.slice(0, 10).join(', '), undo: parkedOnes.slice(0, 3).map((n) => `turbo-run park ${n} --undo`).join(', ') });
    } else deps.log(`no ready phase: ${waiting.join(', ')} wait on each other; waiting for the roadmap to change`);
    if (waiting.length) await deps.notify('noReadyPhase', { phases: waiting.slice(0, 10).join(', ') });
    s.noReady = true;
  }
}

// The unfinished phases of the run's scope (its range, else the milestone) and the phases its lanes run (GSD may mark
// a lane's phase complete before its lane ends), in phase order: the view ends the chain of the last one with the end
// of the run (supervisor.json remaining).
const remainingOf = (phases, range, running = []) => [...new Set([...phases.filter((x) => inRange(x.number, range || null) && !isFinished(x)).map((x) => String(x.number)), ...running.filter((p) => p != null).map(String)])].sort(comparePhase);

// One supervisor step; mutates s. Throws on any failure, and tick then keeps the previous state.
async function step(s, ctx, now) {
  // Stage 4 L1 (D1): slots mode runs several lanes from supervisor.json lanes; checkout mode is v0.3, below
  if (ctx.lanes === 'slots') return stepSlots(s, ctx, now);
  const { root, config, deps } = ctx;
  const at = now.toISOString();
  // spec §8 (S4): while the owner attends a phase in their own session (turbo-run attend N), that session is the only
  // writer in this checkout: no lane of that phase or any other starts, relaunches, wakes or is notified until
  // turbo-run attend N --done or resume N clears the mark. Logged once per set of marks.
  const attended = attendedPhases(root).map((a) => a.phase).join(', ');
  if (attended) {
    if (s.attendWait !== attended) deps.log(`attended in the owner's session: phase ${attended}; no lane starts, relaunches or wakes until turbo-run attend <phase> --done`);
    s.attendWait = attended;
    return;
  }
  delete s.attendWait;
  const phases = deps.loadPhases();
  s.remaining = remainingOf(phases, s.range, [s.lane?.phase]);
  const agents = deps.claude.list();

  if (!s.lane) {
    const range = s.range || null;
    // what the scheduler looks at: the run's range, or the whole milestone without one
    const scoped = phases.filter((x) => inRange(x.number, range));
    if (scoped.length) delete s.noPhases;
    logSkipped(s, scoped, deps);
    const p = nextPhase(phases, { range });
    if (!p) {
      await runEnd(s, phases, scoped, range, deps);
      return;
    }
    delete s.noReady;
    const fingerprint = deps.fingerprint(p);
    const { adopted, ...started } = startLane(p, agents, ctx, { resume: false, exclude: null, at });
    s.lane = { phase: p.number, ...started, mode: laneMode(ctx), restarts: 0, fingerprint, notified: {}, blockedSince: null };
    return;
  }

  const lane = s.lane;
  lane.notified ??= {};
  const listed = phases.find((x) => x.number === lane.phase);
  const phase = listed || { number: lane.phase, complete: false, verification: null };
  // By id only: an unlisted session counts as ended, and the relaunch below adopts an already
  // registered session of this lane with full accounting (restarts, launchedAt, notified).
  // Stage 6 B4 (spec §6.1): a build lane's agent is its process
  const agent = laneAgentOf(ctx, lane, agents);
  if (s.takeover && listed) takeOver(ctx, lane, agent, phase);
  if (lane.forceRelaunch) {
    const record = readLaneStatus(root, lane.phase);
    // resume removed the lane record: a fresh done record on a completed phase (the owner ran the
    // remaining steps and recorded it, or the lane did) leaves nothing to relaunch
    if (phase.complete && record?.status === 'done' && isFresh(record, lane.launchedAt)) return finishLane(s, ctx, agent);
    if (await holdDowngradedLane(lane, ctx, phase, record)) return;
    const fingerprint = deps.fingerprint(phase);
    // a still-listed (usually blocked) old session must be gone first; a failed rm fails the tick and keeps the resume
    noteJob(ctx, lane);
    // Stage 6 B4: a live build is stopped first (the owner's resume)
    endLaneProcess(ctx, lane, agent);
    const { adopted, ...started } = startLane(phase, agents, ctx, { resume: true, exclude: lane.sessionId, at, place: placeOf(ctx, lane) });
    Object.assign(lane, started, { restarts: 0, fingerprint, notified: {}, blockedSince: null, forceRelaunch: false, mode: relaunchMode(lane, adopted, ctx) });
    forgetLimit(lane);
    return;
  }

  if (!listed && turnEnded(agent)) {
    // Relaunching a phase GSD no longer lists would loop; the lane is cleared so that a
    // restart goes on with the next ready phase. The ended (or finished, listed blocked)
    // session is kept for inspection.
    deps.log(`phase ${lane.phase} is no longer in the roadmap and session ${lane.sessionId} has ended; halted`);
    await deps.notify('phaseMissing', { phase: lane.phase, id: lane.sessionId });
    s.lane = null;
    s.halted = true;
    return;
  }
  const record = readLaneStatus(root, lane.phase);
  const status = inferStatus({ agent, laneRecord: record, launchedAt: lane.launchedAt, phase, mode: lane.mode || 'safe' });
  const unknown = unknownAgentState(agent);
  if (unknown && lane.notified.unknownState !== unknown) {
    deps.log(`phase ${lane.phase} session ${lane.sessionId} reports unknown state ${JSON.stringify(unknown.slice(0, 40))}; waiting`);
    lane.notified.unknownState = unknown;
  }

  // #8: a session the account's usage limit stopped waits for the reset: no stall wake, block notice or relaunch
  if (status !== 'needs-owner' && status !== 'done') {
    if (await limitStep(ctx, lane, phase, agent, now, at)) return;
    // #40 (v0.13.1): a phase past its waits for the wrap-up note (limitStep) stops, whatever it recorded; one the owner
    // set to work again by hand goes on
    if (lane.limit?.spent && turnEnded(agent)) {
      if (lane.limit.spent === 'network') await deps.notify('laneNetwork', { phase: lane.phase, error: lane.limit.error });
      else await deps.notify('laneLimit', { phase: lane.phase });
      s.halted = true;
      return;
    }
  }
  if (await permissionStep(ctx, lane, phase, status, agent, now, at)) return;
  if (await sharedStatus(ctx, lane, phase, record, status, agent, now, at)) return;
  if (status === 'done') return finishLane(s, ctx, agent);
  if (status === 'paused-context') {
    if (await holdDowngradedLane(lane, ctx, phase, record)) return;
    const fp = deps.fingerprint(phase);
    const d = relaunchDecision({ restarts: lane.restarts, progressed: fp !== lane.fingerprint, maxRestarts: config.max_restarts_without_progress });
    if (d.action === 'halt') {
      deps.log(`phase ${lane.phase} halted: no progress after ${lane.restarts} restarts`);
      await deps.notify('laneHalted', { phase: lane.phase, restarts: lane.restarts, log: SUPERVISOR_LOG });
      s.halted = true;
      return;
    }
    // A blocked session that wrote paused-context is still alive: two sessions must never work in one
    // checkout, so its rm must succeed (a failure fails the tick, which the next tick retries).
    noteJob(ctx, lane);
    // Stage 6 B4: a build that died is relaunched with --resume
    endLaneProcess(ctx, lane, agent);
    const { adopted, ...started } = startLane(phase, agents, ctx, { resume: true, exclude: lane.sessionId, at, place: placeOf(ctx, lane) });
    Object.assign(lane, started, { restarts: d.restarts, fingerprint: fp, notified: {}, blockedSince: null, mode: relaunchMode(lane, adopted, ctx) });
    return;
  }
  deps.log(`phase ${lane.phase} failed: session ${lane.sessionId}`);
  await deps.notify('laneFailed', { phase: lane.phase, id: lane.sessionId });
  s.halted = true;
  // the session failed, not the lane by its own record: a start at logon takes the run up again (lib/autostart.mjs)
  if (!(isFresh(record, lane.launchedAt) && record.status === 'failed')) s.haltedFor = 'sessionFailed';
}

/// ---- Stage 4 L1: slots mode (spec §5, §8, §9) ----

// spec §9 (D6): a phase lane that cannot go on stops alone; its slot keeps the work (the job stays active), its phase,
// areas and gates stay taken until the owner's resume N (or a new start) tries it again. The other lanes go on.
async function haltLane(ctx, lane, why, at, extra = {}) {
  if (lane.halted) return;
  lane.halted = { why, at, ...extra };
  ctx.deps.log(`${lname(lane)} stopped (${why}${extra.error ? `: ${extra.error}` : ''}); the other lanes go on`);
  if (why === 'network') await ctx.deps.notify('laneNetwork', { phase: lane.phase, slot: lane.slotPath, error: extra.error });
  else await ctx.deps.notify('laneStopped', { phase: lane.phase, why, slot: lane.slotPath, error: extra.error || '' });
}

// The one way a slot lane that cannot go on stops: a phase lane halts alone (D6); a job fails, its slot released.
async function stopLane(s, ctx, lane, agent, why, at, extra = {}) {
  if (lane.job !== 'phase') return failJob(s, ctx, lane, agent, why, at, why === 'network' ? `${why}: ${extra.error}` : why);
  return haltLane(ctx, lane, why, at, extra);
}

// A slot lane that ended (merged by L2 or L3, or a job that failed): its session goes (the rm of a live one must
// succeed), then its temp directory and its gate locks; the entry goes last. Its slot was released by whoever merged.
// v0.13.2: when the session cannot be removed yet (claude rm timed out six times in one morning, 2026-10-14) the entry
// stays, marked ended: laneStep then only comes back here. Its whole end ran again, slot release included, and by then the
// slot held the next phase: that one's job was marked done while it worked, and its checkout was offered to a third.
async function dropLane(s, ctx, lane, agent, { done = false } = {}) {
  try {
    await endLane(s, ctx, lane, agent, done);
  } catch (err) {
    throw Object.assign(err, { laneKeep: { ended: { done } } });
  }
}
async function endLane(s, ctx, lane, agent, done) {
  const { deps, root } = ctx;
  // Stage 6 B4: a build lane's process too
  if (lane.sessionId || lane.pid) {
    noteJob(ctx, lane);
    endLaneProcess(ctx, lane, agent);
  }
  if (done) {
    // the owner's «wait until it is merged» is over with it, however it ended (lib/integrate.mjs holdFile)
    fs.rmSync(path.join(runDir(root), `p${lane.phase}-merge-hold.json`), { force: true });
    deps.log(LOG_LINES.phaseDone.line(lane.phase));
    measurePhase(ctx, lane.phase);
    await deps.notify('phaseDone', { phase: lane.phase });
  }
  removeTmp(s, ctx, lane.key, lname(lane));
  if (lane.job === 'phase') {
    try {
      const freed = releaseGatesOf(root, lane.phase);
      if (freed.length) deps.log(`phase ${lane.phase}: released ${freed.join(', ')}`);
    } catch (err) {
      deps.log(`phase ${lane.phase}: gate locks not released: ${errLine(err)}`);
    }
  }
  delete s.lanes[lane.key];
}

// D6: a prep or annotate job that cannot go on: its slot is released as failed (L0 releaseSlot). One rule for every
// failed job (L3 D12): its record says failed, as a session-recorded failure does; jobsFailed and that record keep it
// out of this run (pendingJobs). A prep failed in an earlier run is tried once more by the next run (defect e), and on the
// same commit no further (#73, noteFailed); the phase's lane redoes the prep work in any case.
async function failJob(s, ctx, lane, agent, why, at, reason = why) {
  ctx.deps.log(`lane ${lane.key} failed (${why}); slot ${lane.slot} released, the job is not queued again`);
  noteFailed(s, ctx, lane, why, at);
  const job = { kind: lane.job, phase: lane.phase ?? null };
  try {
    if (readJobStatus(ctx.root, job)?.status !== 'failed') writeJobStatus(ctx.root, job, 'failed', { reason, at });
  } catch (err) {
    ctx.deps.log(`lane ${lane.key}: its failed record was not written: ${errLine(err)}`);
  }
  ctx.deps.slots.release(lane.slot, 'failed', job);
  await dropLane(s, ctx, lane, agent);
}

// The one place a failed job enters jobsFailed; a failed prep is counted there once for the runs after this one (#73,
// lib/prep.mjs notePrepFailure), also when the rest of its end is tried again at the next tick.
function noteFailed(s, ctx, lane, why, at) {
  const known = Boolean(s.jobsFailed?.[lane.key]);
  (s.jobsFailed ??= {})[lane.key] = { why, at };
  if (known || lane.job !== 'prep') return;
  try {
    notePrepFailure(ctx.root, lane.phase);
  } catch (err) {
    ctx.deps.log(`lane ${lane.key}: its failure was not counted: ${errLine(err)}`);
  }
}

// #73: a phase parked while its prep was there (a parked phase gets none: pendingJobs). A session that works goes on, as
// parking says of every lane, and what the prep has recorded as its end is taken in as ever. But turbo begins nothing for a
// parked phase: a new start does not resume its ended prep, and one still without a session gets none (laneStep).
function parkedPrepOver(ctx, lane, agents) {
  const { root } = ctx;
  if (lane.job !== 'prep' || !Object.hasOwn(readParked(root), String(lane.phase))) return false;
  const record = readLaneStatus(root, recordKey(lane));
  if (record?.status === 'prepped' || (record?.status === 'failed' && isFresh(record, lane.launchedAt))) return false;
  return !laneAgents(agents, laneSessionName(root, lane.key), laneCwd(root, lane), null).some(isAgentAlive);
}
// Its slot goes to work that can run, released failed for L0 only, as ownerJob's; no failure: its record stays as it is, so
// the phase is prepared anew once the mark is gone.
async function dropParkedPrep(s, ctx, lane, agent) {
  ctx.deps.log(`lane ${lane.key}: phase ${lane.phase} is parked and no session prepares it any more: its prep is not taken up again; slot ${lane.slot} released (take the phase back: turbo-run park ${lane.phase} --undo)`);
  ctx.deps.slots.release(lane.slot, 'failed', { kind: lane.job, phase: lane.phase });
  await dropLane(s, ctx, lane, agent);
}

// Journal 2026-12-14 13:10Z: three preps stopped at discuss on purpose (product decisions only the owner takes, 0.11.19)
// and the log said `lane prep-NN failed (failed)`, the line of a crash; the next daemon start launched them again and
// each stopped again on the same questions. A prep that recorded owner-needed is no failure: no jobsFailed entry, its
// record stays owner-needed (lib/prep.mjs pendingJobs launches its prep again only on the owner's answers, turbo-run
// prep-answer; without them the phase's own lane asks the owner at its discuss, and its launch writes running over the
// record), its questions stay in p<N>-owner-questions.md (turbo-run status, away and brief name them), and its slot goes
// to work that can run. The slot is released failed for L0 only: a leftover prep branch is then kept aside (#40), where
// any other outcome would keep every later job out of the slot. Jobs never notify the owner on their own end.
async function ownerJob(s, ctx, lane, agent, record, view) {
  const why = String(record?.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 300) || 'no reason recorded';
  const file = ownerQuestionsFile(ctx.root, lane.phase);
  const where = fs.existsSync(file) ? `.planning/turbo/run/${ownerQuestionsName(lane.phase)}` : 'no questions file';
  ctx.deps.log(`lane ${lane.key} stopped for the owner (owner-needed: ${why}); questions: ${where}; slot ${lane.slot} released; ${record?.answers ? "the owner's answers are in, so its prep starts again from the main branch" : `its prep waits for the owner's answers (turbo-run prep-answer ${lane.phase} --file <answers> --by session), and without them the phase's own lane asks the owner`}`);
  // with the answers in, the new prep may open in this very tick: the stopped session goes first, one a restarted
  // supervisor only finds listed too, and out of this tick's list, or the new lane would take it up as its own
  const listed = record?.answers ? laneAgents(view.agents, laneSessionName(ctx.root, lane.key), laneCwd(ctx.root, lane), lane.sessionId) : [];
  for (const a of listed) endLaneProcess(ctx, { sessionId: a.id }, a);
  ctx.deps.slots.release(lane.slot, 'failed', { kind: lane.job, phase: lane.phase ?? null });
  await dropLane(s, ctx, lane, agent);
  view.agents = view.agents.filter((a) => a.id !== lane.sessionId && !listed.includes(a));
}

// spec §7.2 through L2 (mergeReady): the phase lane recorded ready (or done) and its turn ended.
async function mergeStep(s, ctx, lane, agent, at) {
  const { deps } = ctx;
  if (!deps.mergeReady) {
    if (lane.mergeWait !== 'unavailable') deps.log(`phase ${lane.phase} is ready, but this turbo has no merge (lib/merge.mjs); waiting`);
    lane.mergeWait = 'unavailable';
    return;
  }
  const r = await deps.mergeReady(ctx, lane);
  // reconcile R5: merged into main and phase.complete committed; the slot stays held and the entry stays until
  // mergeFollowUp releases it (push and CI)
  if (r?.outcome === 'merged') {
    delete lane.mergeWait;
    deps.log(`phase ${lane.phase}: merged into main${r.sha ? ` at ${String(r.sha).slice(0, 12)}` : ''}; the slot is released after push and CI`);
    return;
  }
  // reconcile R5: reintegrate carries no prompt; L2 put the message into the lane's inbox and counts the rounds
  if (r?.outcome === 'reintegrate') {
    deps.log(`phase ${lane.phase}: integrate again${r.reason ? ` (${r.reason})` : ''}; waking session ${lane.sessionId}`);
    delete lane.mergeWait;
    return wakeForInbox(ctx, lane, 'reintegrate', at);
  }
  if (r?.outcome === 'needs-owner') {
    if (!lane.notified.merge) {
      deps.log(`phase ${lane.phase}: the merge waits for the owner: ${r.reason || ''}`);
      await deps.notify('laneNeedsOwner', { phase: lane.phase, reason: r.reason || 'the merge needs you' });
      lane.notified.merge = true;
    }
    return;
  }
  if (r?.outcome === 'wait') {
    const why = r.reason || 'waiting';
    if (lane.mergeWait !== why) deps.log(`phase ${lane.phase}: merge waits: ${why}`);
    lane.mergeWait = why;
    return;
  }
  throw new Error(`the merge of phase ${lane.phase} returned an unknown outcome ${JSON.stringify(r?.outcome)}`);
}

// Wakes the lane's own session to read its inbox (L2's reintegrate or ci-red); a session that does not wake is
// replaced by a new resumed one, which reads its inbox at its next step.
async function wakeForInbox(ctx, lane, message, at) {
  // Stage 6 B4 (spec §6.6): a build reads its inbox (reintegrate, ci-red) itself at --resume
  if (lane.path === 'build' && ctx.deps.build) return relaunchBuild(ctx, lane, at);
  // review I1: L2 says reintegrate and ci-red once; the wake stays due (lane.inboxWake) until a session takes it
  lane.inboxWake = message;
  const w = wakeSession(ctx, lane, wakePrompt(ctx, lane, { kind: 'inbox', message }));
  if (w.woke) {
    // its ready record is older than this wake: it no longer counts
    Object.assign(lane, { launchedAt: at, notified: {}, blockedSince: null });
    delete lane.inboxWake;
    return;
  }
  const outcome = await relaunchCounted(ctx, lane, { number: lane.phase, complete: false, verification: null }, at, () => ({ inboxWake: message }));
  if (outcome === 'relaunched') delete lane.inboxWake;
}

// Reconcile R5: §7.2 p.6–7 through L2 (mergeFollowUp) while the phase's merge state is merged: push and CI, then the
// release. Returns true when this tick is done with the lane (released and dropped, or woken).
async function followUpStep(s, ctx, lane, agent, at, again) {
  const { deps } = ctx;
  const r = await (again ? deps.mergeFollowUp(ctx, lane, { again }) : deps.mergeFollowUp(ctx, lane));
  if (r?.outcome === 'released') {
    // L2 released the slot, marked integrate done and wrote the lane record done
    await dropLane(s, ctx, lane, agent, { done: true });
    return true;
  }
  if (r?.outcome === 'ci-red') {
    deps.log(`phase ${lane.phase}: CI is red after the merge${r.sha ? ` (${String(r.sha).slice(0, 12)})` : ''}; waking session ${lane.sessionId}`);
    await wakeForInbox(ctx, lane, 'ci-red', at);
    return true;
  }
  if (r?.outcome === 'needs-owner') {
    const why = r.reason || 'the push or CI of the merge needs you';
    if (lane.notified.followUp !== why) {
      // a refused or diverged push or a CI timeout: the push work told the owner already (r.notified); one notification
      if (r.notified) deps.log(`phase ${lane.phase}: after the merge, waiting for the owner: ${why} (the push work told the owner)`);
      else {
        deps.log(`phase ${lane.phase}: after the merge, waiting for the owner: ${why}`);
        await deps.notify('laneNeedsOwner', { phase: lane.phase, reason: why });
      }
      lane.notified.followUp = why;
    }
    // review I7: L2 wrote the lane record needs-owner; the lane's own status must not tell the owner again
    return true;
  }
  if (r?.outcome === 'wait') return false;
  throw new Error(`the merge follow-up of phase ${lane.phase} returned an unknown outcome ${JSON.stringify(r?.outcome)}`);
}

// v0.11.4 (#12): lib/merge.mjs heldAfterMerge, repeated here (L2's merge is a plugin this module never imports): the
// merge went into main and waits for the owner (GSD's phase.complete refused it; seen live twice).
const heldAfterMerge = (mr) => (mr?.state === 'needs-owner' || mr?.state === 'merging')
  && (mr.afterMerge ?? (mr.state === 'needs-owner' && /; the merge stays$/.test(String(mr.reason ?? '')))) === true;
// v0.13.2: a merge that failed before it reached main (lib/merge.mjs failedBeforeMain), or that a stop cut short: the
// owner's resume merges the lane's ready record again, for its build's close is done and a relaunch would end at once.
const mergeToRedo = (mr) => mr?.state === 'merging' || (mr?.state === 'needs-owner' && mr.afterMerge === false && /; nothing was merged$/.test(String(mr.reason ?? '')));

// v0.13.2: what the merge's record says of a lane whose ready record it has decided on already. lib/merge.mjs decides once
// per ready record and keeps the decision there, so this is read at every step and never lives in the tick's state alone:
// - 'waits': merged; push and CI follow, and nothing of the lane is left to run;
// - 'reintegrate' | 'ci-red': the phase went back to its session (main moved; main's CI is red after the merge). While the
//   ready record is newer than the lane's last launch or wake, no session has taken that up yet;
// - null: the lane has no ready record the merge decided on, or its merge waits for the owner.
function mergeSays(merge, record) {
  if (!merge || record?.status !== 'ready' || record.at !== merge.readyAt) return null;
  if (merge.state === 'merged') return merge.ciRed == null ? 'waits' : 'ci-red';
  return merge.state === 'reintegrate' ? 'reintegrate' : null;
}

// v0.13.2: a new lane of a phase whose number was merged before (a milestone that counts from 1 again, a phase opened again
// in ROADMAP.md): the old merge's record read as this lane's, so the phase was «done» without a session, once per slot,
// until every slot held its job. What is left of the old one steps aside once the slot is prepared (the prepare still reads
// the record: the old phase's salvage branches may leave the slot). since: only a record older than that time, for a slot
// whose job no lane names (resumableLanes: it may have been merged from there). The old phase's questions and answers go
// too: its plans made the same ids, and the new phase's checkpoint was «answered» with what the owner had said to another
// question. First: once the merge's record is aside, nobody knows any more that they are old.
function dropOldRound(ctx, phase, since = null) {
  const mr = ctx.deps.mergeState?.(ctx.root, phase);
  if (mr?.state !== 'released' && mr?.state !== 'merged' && !heldAfterMerge(mr)) return;
  if (since !== null && !(Date.parse(mr.at) < Date.parse(since))) return;
  try {
    const opts = { now: ctx.deps.now(), before: mr.at };
    const answers = resetQuestions(ctx.root, phase, opts);
    const file = setAsideOwnerAnswers(ctx.root, phase, opts);
    if (answers) ctx.deps.log(`phase ${phase}: ${answers} answer(s) to the questions of the phase that had this number no longer count`);
    if (file) ctx.deps.log(`phase ${phase}: the owner's answers to the prep of the phase that had this number are set aside in .planning/turbo/run/${file}`);
    // the answers file is in git, and nothing is merged into a main checkout with a changed file
    if (answers) commitPendingAnswers(ctx.root, { lock: true, message: `docs(turbo): the answers to an earlier phase ${phase} set aside` });
  } catch (err) {
    ctx.deps.log(`phase ${phase}: the questions and answers of the phase that had this number: ${errLine(err)}`);
  }
  try {
    const old = setAsideRound(ctx.root, phase, { now: ctx.deps.now() });
    ctx.deps.log(`phase ${phase}: a phase of this number was merged before; what turbo kept of it is set aside in ${old}, and this one starts with its first step`);
  } catch (err) {
    ctx.deps.log(`phase ${phase}: a phase of this number was merged before, and what turbo kept of it could not be set aside: ${errLine(err)}`);
  }
}

// #12: a phase lane whose merge is held after it went into main. Nothing of the lane is left to run (its close is done:
// a relaunch only ended at once, three times, and noProgress stopped it and then the run), so it is never relaunched
// and never counts restarts. The owner was told when the merge stopped (mergeStep); a check without a resume changes
// nothing. The owner's resume (or a relaunch the supervisor arms: a start after a halt) redoes the merge's last part
// instead (L2's mergeReady with again): merged, or still held with what GSD says is missing, told once per resume; a
// main not ready waits with the redo armed. A record still merging is a redo a crash cut short (the resume request was
// taken, the supervisor state not saved): it is redone without a new resume. true: the redo found nothing held (main
// lost the lane's head), and the lane goes on with its usual step (its relaunch).
async function mergeHeldStep(ctx, lane, merge, at) {
  const { deps } = ctx;
  if (!(lane.forceRelaunch || merge?.state === 'merging') || !deps.mergeReady) return false;
  const r = await deps.mergeReady(ctx, lane, { again: true });
  if (r?.outcome === 'relaunch') {
    deps.log(`phase ${lane.phase}: ${r.reason || 'its merge holds no more'}; its lane is relaunched`);
    return true;
  }
  if (r?.outcome === 'wait') {
    const why = r.reason || 'waiting';
    if (lane.mergeWait !== why) deps.log(`phase ${lane.phase}: the redo of its merge waits: ${why}`);
    lane.mergeWait = why;
    // the owner's card asked instead: its answer, not this resume, goes on
    if (r.card) delete lane.forceRelaunch;
    return false;
  }
  delete lane.mergeWait;
  // v0.13.2: a merge redone before it reached main found that main moved on: the lane integrates again, as at its first try
  if (r?.outcome === 'reintegrate') {
    delete lane.forceRelaunch;
    deps.log(`phase ${lane.phase}: integrate again${r.reason ? ` (${r.reason})` : ''}`);
    await wakeForInbox(ctx, lane, 'reintegrate', at);
    return false;
  }
  if (r?.outcome === 'merged') {
    delete lane.forceRelaunch;
    deps.log(`phase ${lane.phase}: merged into main${r.sha ? ` at ${String(r.sha).slice(0, 12)}` : ''} after the owner's fix; the slot is released after push and CI`);
    return false;
  }
  if (r?.outcome === 'needs-owner') {
    delete lane.forceRelaunch;
    const why = r.reason || 'the merge needs you';
    deps.log(`phase ${lane.phase}: the merge ${heldAfterMerge(merge) ? 'is in main and ' : ''}waits for the owner: ${why}`);
    if (r.action) await deps.notify('mergeCloseWaits', { phase: lane.phase, action: r.action });
    else await deps.notify('laneNeedsOwner', { phase: lane.phase, reason: why });
    lane.notified.merge = true;
    return false;
  }
  throw new Error(`the merge of phase ${lane.phase} returned an unknown outcome ${JSON.stringify(r?.outcome)}`);
}

// A phase lane recorded done without a merge (laneStep): its slot is released by L0's releasePhaseDone (merged when its
// branch is in main, else abandoned), then the lane ends as done. A release that fails fails this lane's step (guarded),
// and the next tick tries again.
async function closedOutside(s, ctx, lane, agent) {
  const r = ctx.deps.slots.releaseDone(lane.phase);
  ctx.deps.log(`phase ${lane.phase} is done without a merge (closed outside turbo, or found closed by its lane): ${r ? `slot ${r.k} released (${r.outcome})` : 'no slot holds its job any more'}`);
  return dropLane(s, ctx, lane, agent, { done: true });
}

// spec §6.1, §6.2 through L3 (finishJob): a prep or annotate job recorded its end and its turn ended.
async function finishJobStep(s, ctx, lane, agent, at) {
  const { deps } = ctx;
  if (!deps.finishJob) {
    if (lane.jobWait !== 'unavailable') deps.log(`lane ${lane.key} is done, but this turbo has no job module (lib/prep.mjs); waiting`);
    lane.jobWait = 'unavailable';
    return;
  }
  const r = await deps.finishJob(ctx, lane);
  if (r?.outcome === 'merged') {
    deps.log(LOG_LINES.jobMerged.line(lane.key));
    return dropLane(s, ctx, lane, agent);
  }
  if (r?.outcome === 'failed') {
    const why = r.reason || 'refused';
    deps.log(`lane ${lane.key} failed: ${why}`);
    noteFailed(s, ctx, lane, why, at);
    return dropLane(s, ctx, lane, agent);
  }
  if (r?.outcome === 'needs-owner') {
    if (!lane.notified.job) {
      deps.log(LOG_LINES.jobWaits.line(lane.key, r.reason || ''));
      await deps.notify('laneNeedsOwner', { phase: notePhase(lane), reason: r.reason || 'the job needs you' });
      lane.notified.job = true;
    }
    return;
  }
  if (r?.outcome === 'wait') {
    const why = r.reason || 'waiting';
    if (lane.jobWait !== why) deps.log(`lane ${lane.key} waits: ${why}`);
    lane.jobWait = why;
    return;
  }
  throw new Error(`the job module returned an unknown outcome ${JSON.stringify(r?.outcome)} for lane ${lane.key}`);
}

// spec §8 (D11): the owner runs this phase in its slot. A session of its lane that still runs (a launch or a wake of an
// earlier tick that registered after attend stopped the listed ones) is stopped; nothing starts, relaunches or wakes it.
// A session the stop found not running (a record Claude Code's stopped background service left listed) is not stopped
// again while it stays listed the same way (state and pid): no probe and no log line at every tick.
function holdAttended(ctx, lane, agents) {
  const { deps, root } = ctx;
  delete lane.prompt;
  ctx.attendIdle ??= new Map();
  for (const a of laneAgents(agents, laneSessionName(root, lane.key), laneCwd(root, lane), null).filter(isAgentAlive)) {
    const listed = `${a.state}|${a.pid || 0}`;
    if (ctx.attendIdle.get(a.id) === listed) continue;
    try {
      const r = deps.claude.stop(a.id);
      if (r === NOT_RUNNING || r === SERVICE_GONE) ctx.attendIdle.set(a.id, listed);
      deps.log(`phase ${lane.phase} is attended: stopped its session ${a.id}`);
    } catch (err) {
      deps.log(`phase ${lane.phase} is attended: session ${a.id} not stopped: ${errLine(err)}`);
    }
  }
  if (!lane.notified.attended) {
    deps.log(`phase ${lane.phase} is attended in the owner's session; its lane waits until turbo-run attend ${lane.phase} --done`);
    lane.notified.attended = true;
  }
}

// One slot lane's step (spec §5): what step does for v0.3's lane, per entry, with per-lane halts (D6).
async function laneStep(s, key, ctx, view, now) {
  const { root, config, deps } = ctx;
  const at = now.toISOString();
  const lane = s.lanes[key];
  lane.notified ??= {};
  // v0.13.2: its end is settled and its slot released, only its session is still there (dropLane). Out of this tick's list
  // too: a prep of the same phase that opens now must not take the removed session up as its own (ownerJob)
  if (lane.ended) {
    await dropLane(s, ctx, lane, laneAgentOf(ctx, lane, view.agents), lane.ended);
    view.agents = view.agents.filter((a) => a.id !== lane.sessionId);
    return;
  }
  // v0.10.2: no session before the slot's dependencies are installed
  if (lane.installing && !(await installStep(s, ctx, lane, now))) return;
  const isPhase = lane.job === 'phase';
  // Stage 6 B4 (spec §6.1): a build lane's agent is its process
  const agent = laneAgentOf(ctx, lane, view.agents);
  const listed = isPhase ? view.phases.find((x) => x.number === lane.phase) : null;
  // a slot lane's phase is never complete for its own status: main records it only after L2's merge
  const phase = { number: isPhase ? lane.phase : recordKey(lane), complete: false, verification: listed?.verification ?? null };
  const cwd = laneCwd(root, lane);
  if (isPhase && view.attended.has(lane.phase)) return holdAttended(ctx, lane, view.agents);
  if (isPhase && view.resuming?.has(String(lane.phase))) return;
  // reconcile R10 (review I6): a plan-only run never steps a phase lane an earlier run recorded
  if (isPhase && s.planOnly) {
    if (!lane.notified.planOnly) deps.log(`phase ${lane.phase}: this run prepares only; its lane waits for a start without --plan-only`);
    lane.notified.planOnly = true;
    return;
  }
  // reconcile R5: L2 merged the phase into main; its follow-up (push, CI, release) runs every tick until released.
  // Before any launch (review I3): a merged phase is never relaunched, the owner's resume included.
  const merge = isPhase && deps.mergeState ? deps.mergeState(root, lane.phase) : null;
  if (merge?.state === 'released') {
    // released by L2 while this supervisor was away: the lane's work is done
    return dropLane(s, ctx, lane, agent, { done: true });
  }
  let record = readLaneStatus(root, recordKey(lane));
  let says = isPhase ? mergeSays(merge, record) : null;
  if (merge?.state === 'merged') {
    // v0.13.2: main's CI is red and the phase fixes it (merge.ciRed, null again once its fix is merged): the lane works, so
    // it goes the way of every lane below. It read as one that waits for CI for the whole fix (turbo-phase records nothing
    // before its next ready), and a session that met the usage limit, crashed or was gone after a reboot was never looked
    // at again: main stayed red, the slot taken, and nobody was told.
    const fixing = merge.ciRed != null;
    const again = Boolean(lane.forceRelaunch);
    if (again && !fixing) {
      deps.log(`phase ${lane.phase} is merged into main and waits for push and CI; nothing is relaunched`);
      delete lane.forceRelaunch;
    }
    if (deps.mergeFollowUp && await followUpStep(s, ctx, lane, agent, at, again)) return;
    // v0.13.2: the follow-up may have written the lane's record back (a stop that is over, the owner's resume): the one
    // read before it told the owner of a refusal at the very check that found the push went through
    record = readLaneStatus(root, recordKey(lane));
    says = mergeSays(merge, record);
    if (!lane.sessionId && !lane.pid && !fixing) return;
    // #12: an ended lane still on the very ready record its merge took waits for push and CI. After the owner's redo
    // that record was written back with its first time, which may be older than the lane's last launch (a relaunch
    // before the hold): read as stale, it would send the lane into a paused-context relaunch.
    if (turnEnded(agent) && says === 'waits') return;
  }
  // Seen live 2026-12-02: a phase lane recorded done without a merge of its own (its lane found the phase closed
  // already, or the owner closed it with lane-status N done) waited on mergeReady (a ready record only) for good, and a
  // halted one was never looked at again: its slot stayed taken. Once its session's turn has ended and GSD has the phase
  // finished (or no longer lists it), its slot is released and the lane ends as done. Before the halt and the launch.
  if (isPhase && record?.status === 'done' && isFresh(record, lane.launchedAt) && merge?.state !== 'merged' && (!listed || isFinished(listed)) && deps.slots?.releaseDone && turnEnded(agent)) return closedOutside(s, ctx, lane, agent);
  // journal 2026-12-14 13:10Z: a prep that stopped for the owner (ownerJob), once its turn has ended; before the launch,
  // so a prep lane a restarted supervisor found in its slot with no launch time (resumableLanes) is not resumed over it.
  // A lane just opened on the owner's answers (launch new) is no such prep: the record is its forerunner's until it starts
  if (lane.job === 'prep' && record?.status === 'owner-needed' && (isFresh(record, lane.launchedAt) || (!lane.launchedAt && !(record.answers && lane.launch === 'new')))) {
    if (!turnEnded(agent)) return;
    return ownerJob(s, ctx, lane, agent, record, view);
  }
  if ((s.takeover || !lane.sessionId) && parkedPrepOver(ctx, lane, view.agents)) return dropParkedPrep(s, ctx, lane, agent);
  if (lane.halted) return;
  // #12: a merge held after it went into main is the owner's: no relaunch, no restart count, no noProgress stop (the
  // other lanes go on). A new ready record (the owner's attended sitting) merges as usual.
  const newReady = isFresh(record, lane.launchedAt) && record.status === 'ready' && record.at !== merge?.readyAt;
  if (isPhase && (heldAfterMerge(merge) || (lane.forceRelaunch && mergeToRedo(merge))) && !newReady && !(await mergeHeldStep(ctx, lane, merge, at))) return;
  // review I1: a wake L2 asked for that no session took yet
  if (isPhase && lane.inboxWake && (lane.sessionId || lane.pid)) return wakeForInbox(ctx, lane, lane.inboxWake, at);
  // v0.13.2: the same wake when the supervisor that asked for it stopped before its state was written (turbo-run stop, a
  // crash, a reboot within that tick): the merge answers «handled already» from then on, and the lane was never woken
  if ((says === 'reintegrate' || says === 'ci-red') && (lane.sessionId || lane.pid) && !lane.forceRelaunch && isFresh(record, lane.launchedAt) && turnEnded(agent)) {
    deps.log(`phase ${lane.phase}: ${says === 'ci-red' ? 'CI is red after its merge' : 'it has to integrate again'}, and no session took that up yet; waking ${lane.sessionId ? `session ${lane.sessionId}` : 'its build'}`);
    return wakeForInbox(ctx, lane, says, at);
  }
  // Stage 6 B4: a build lane runs by its pid
  if (!(lane.sessionId || lane.pid) || lane.forceRelaunch) {
    // D8: a new lane (its slot just prepared), one whose launch failed, one a restarted supervisor found in its slot,
    // or the owner's resume
    const resume = Boolean(lane.forceRelaunch) || lane.launch === 'resume';
    if (lane.sessionId || lane.pid) {
      // a still-listed old session (a live build) must be gone first; a failed rm fails this lane's step and keeps the
      // resume
      noteJob(ctx, lane);
      endLaneProcess(ctx, lane, agent);
    }
    const { adopted, ...started } = startLane(phase, view.agents, ctx, { resume, exclude: lane.sessionId, at, place: placeOf(ctx, lane) });
    const restarts = lane.forceRelaunch ? 0 : Number(lane.restarts) || 0;
    // #40 (v0.13.1): the owner's resume, or a start that tries a stopped lane again: a phase's waits begin again too
    if (isPhase && lane.forceRelaunch) forgetLimit(lane);
    Object.assign(lane, started, { restarts, fingerprint: deps.fingerprint(phase, cwd), notified: {}, blockedSince: null, forceRelaunch: false, mode: relaunchMode(lane, adopted, ctx) });
    delete lane.launch;
    return;
  }
  if (isPhase && !listed && turnEnded(agent)) {
    deps.log(`phase ${lane.phase} is no longer in the roadmap and session ${lane.sessionId} has ended`);
    return haltLane(ctx, lane, 'missing', at, { id: lane.sessionId });
  }
  // D3: the lane's end, once its turn has ended (its last words may still be on their way): L2's merge, L3's job
  if (isFresh(record, lane.launchedAt) && DONE_STATUSES[lane.job].includes(record.status)) {
    if (!turnEnded(agent)) {
      // #52 (v0.11.26): a lane that recorded its end while its session stayed listed as working waited here for good
      // and no line said so. Said once per record, after blocked_minutes_before_notify.
      const waited = Math.floor((now - Date.parse(record.at)) / 60000);
      if (waited >= config.blocked_minutes_before_notify && lane.notified.endWait !== record.at) {
        const listedAs = JSON.stringify(`${agent?.state || ''}${agent?.status ? `, status ${agent.status}` : ''}`.slice(0, 60));
        deps.log(lane.sessionId
          ? `${lname(lane)} recorded ${record.status} ${waited} min ago and its session ${lane.sessionId} is still listed as ${listedAs}: turbo takes its work once that turn ends (claude stop ${lane.sessionId} ends it)`
          : `${lname(lane)} recorded ${record.status} ${waited} min ago and its process still runs: turbo takes its work once it ends`);
        lane.notified.endWait = record.at;
      }
      return;
    }
    return isPhase ? mergeStep(s, ctx, lane, agent, at) : finishJobStep(s, ctx, lane, agent, at);
  }
  const status = inferStatus({ agent, laneRecord: record, launchedAt: lane.launchedAt, phase, mode: 'full' });
  const unknown = unknownAgentState(agent);
  if (unknown && lane.notified.unknownState !== unknown) {
    deps.log(`${lname(lane)} session ${lane.sessionId} reports unknown state ${JSON.stringify(unknown.slice(0, 40))}; waiting`);
    lane.notified.unknownState = unknown;
  }
  // #8: a session the account's usage limit stopped waits for the reset: no stall wake, block notice or relaunch
  if (status !== 'needs-owner' && await limitStep(ctx, lane, phase, agent, now, at)) return;
  // #40 (v0.11.24): a job past its waits for the wrap-up note (limitStep) ends failed, whatever it recorded; v0.13.1: a
  // phase stops, the other lanes go on
  if (lane.limit?.spent) return lane.limit.spent === 'network' ? stopLane(s, ctx, lane, agent, 'network', at, { error: lane.limit.error }) : stopLane(s, ctx, lane, agent, 'usageLimit', at);
  if (await permissionStep(ctx, lane, phase, status, agent, now, at)) return;
  if (await sharedStatus(ctx, lane, phase, record, status, agent, now, at)) return;
  if (status === 'paused-context') {
    const fp = deps.fingerprint(phase, cwd);
    const d = relaunchDecision({ restarts: lane.restarts, progressed: fp !== lane.fingerprint, maxRestarts: config.max_restarts_without_progress });
    if (d.action === 'halt') {
      const error = lane.path === 'build' ? deps.build?.lastError?.(lane.phase) : '';
      return stopLane(s, ctx, lane, agent, 'noProgress', at, { restarts: lane.restarts, ...(error ? { error } : {}) });
    }
    // two sessions never work in one slot: a still-listed one goes first and its rm must succeed (a build: its tree)
    noteJob(ctx, lane);
    endLaneProcess(ctx, lane, agent);
    const { adopted, ...started } = startLane(phase, view.agents, ctx, { resume: true, exclude: lane.sessionId, at, place: placeOf(ctx, lane) });
    Object.assign(lane, started, { restarts: d.restarts, fingerprint: fp, notified: {}, blockedSince: null, mode: relaunchMode(lane, adopted, ctx) });
    return;
  }
  // complete is false here, so done is never inferred: anything left is a failure. sessionFailed: the session failed,
  // not the lane by its own record, so a start at logon tries it again (resumableLanes)
  return stopLane(s, ctx, lane, agent, 'failed', at, { id: lane.sessionId, ...(isFresh(record, lane.launchedAt) && record.status === 'failed' ? {} : { sessionFailed: true }) });
}

// D7: an error in one lane's step restores only that lane (plus what must survive a failure, laneKeep) and counts on it.
async function guarded(s, key, ctx, view, now) {
  if (!s.lanes[key]) return;
  const before = structuredClone(s.lanes[key]);
  try {
    await laneStep(s, key, ctx, view, now);
    const lane = s.lanes[key];
    if (lane) {
      delete lane.launchFailures;
      delete lane.failingSince;
      delete lane.failingNotified;
    }
  } catch (err) {
    const lane = { ...before, ...(err?.laneKeep || {}) };
    s.lanes[key] = lane;
    try {
      await laneError(s, ctx, lane, err, now);
    } catch (again) {
      ctx.deps.log(`${lname(lane)}: ${errLine(again)}`);
    }
  }
}

// v0.8 (deps.report, lib/report.mjs): turbo's own failures are recorded as reports for the owner to send. A programming
// error is one at once; any other error is one when its failing spell is told to the owner (supervisorFailing): by then
// the same error has stopped every check for blocked_minutes_before_notify. A report never fails the tick.
const isBug = (err) => [TypeError, ReferenceError, RangeError, SyntaxError].some((E) => err instanceof E) || err?.code === 'ERR_ASSERTION';
function reportFailure(deps, kind, err, extra = {}) {
  try {
    deps.report?.({ kind, err, ...extra });
  } catch {
    // the failure itself is in the log already
  }
}

async function laneError(s, ctx, lane, err, now) {
  const { config, deps } = ctx;
  // Claude Code's background service stays down after a kick (deps.claude logged it once): retried next tick, nothing
  // counted or notified
  if (isDaemonDown(err)) return;
  const at = now.toISOString();
  const text = errLine(err);
  deps.log(`${lname(lane)}: tick error: ${String(err?.message ?? err).replace(/\s*\r?\n\s*/g, ' ')}`);
  // the lease check after this tick ends the daemon: nothing to count
  if (err?.leaseLost) return;
  if (isBug(err)) reportFailure(deps, 'tick', err);
  if (err?.launchFailed && UNTRUSTED_RE.test(String(err.message))) return stopLane(s, ctx, lane, undefined, 'untrusted', at, { error: text });
  if (err?.launchFailed) {
    lane.launchFailures = (Number(lane.launchFailures) || 0) + 1;
    if (lane.launchFailures >= MAX_LAUNCH_FAILURES) await stopLane(s, ctx, lane, undefined, 'launch', at, { error: text });
    return;
  }
  lane.failingSince ||= at;
  if (!lane.failingNotified && minutesSince(ctx, lane.failingSince, now) >= config.blocked_minutes_before_notify) {
    await deps.notify('supervisorFailing', { error: `${lname(lane)}: ${text}`.slice(0, 200) });
    lane.failingNotified = true;
    reportFailure(deps, 'stuck', err, { minutes: config.blocked_minutes_before_notify });
  }
}

// D10: a free slot Claude Code trusts, leaving out the slots that refused their preparation lately (one named by its state,
// tellUnusable, is offered again as soon as it is free).
function freeSlotFor(s, ctx, now) {
  const window = ctx.config.blocked_minutes_before_notify * 60000;
  const skip = Object.entries(s.slotRefused || {}).filter(([, r]) => !r.state && now - Date.parse(r.at) < window).map(([k]) => Number(k));
  return ctx.deps.slots.free({ skip });
}

// D10, spec §9: the owner is told once per free slot that Claude Code does not trust, with L0's line for it.
async function tellUntrusted(s, ctx) {
  for (const u of ctx.deps.slots.untrusted()) {
    const note = `trust-${u.k}`;
    if ((s.slotNotes ??= {})[note]) continue;
    ctx.deps.log(`slot ${u.k}: ${u.line}`);
    await ctx.deps.notify('slotUntrusted', { k: u.k, line: u.line });
    s.slotNotes[note] = true;
  }
}

// v0.13.2: a job found no slot. A slot that is no free one (changes a job that died left, one git cannot read, a folder that
// is not turbo's, a phase this run leaves out) is never offered for a job, so its preparation never refused it and nobody
// was told: with no other slot the run stood still without a word. Each is said once, for as long as it stays in that
// state, and kept in slotRefused, where status and turbo-run wait read why no phase has a slot.
async function tellUnusable(s, ctx, view, now) {
  const { config, deps } = ctx;
  view.unusable = new Set();
  for (const x of deps.slots.list()) {
    // (a folder beyond max_lanes is nobody's loss)
    if (x.k > maxLanes(config)) continue;
    const job = x.state === 'busy' ? x.record?.job : null;
    if (x.state === 'free' || x.state === 'installing' || (job && s.lanes[laneKey({ job: job.kind, phase: job.phase == null ? null : String(job.phase) })])) continue;
    const [, words] = slotBlock(x);
    const why = job ? `${words.split(': release it first')[0]}, which this run does not go on with: its work stays there until a start that includes it (turbo-run stop, then turbo-run start --all)` : words;
    view.unusable.add(String(x.k));
    const was = s.slotRefused?.[x.k];
    (s.slotRefused ??= {})[x.k] = { why, at: now.toISOString(), state: x.state };
    if (was?.state === x.state || was?.why === why) continue;
    deps.log(`slot ${x.k} takes no job: ${why}`);
    await deps.notify('slotRefused', { k: x.k, why, minutes: config.blocked_minutes_before_notify });
  }
}
// What tellUnusable kept of a slot that is usable again, or that nothing waits for any more.
function forgetUsable(s, unusable = new Set()) {
  for (const [k, r] of Object.entries(s.slotRefused ?? {})) if (r?.state && !unusable.has(k)) delete s.slotRefused[k];
}

// #40: a failed prep or annotate job's commits within its own scope that the slot's prepare kept aside (lib/slots.mjs
// keptAside), so that they no longer keep the slot: one line names the ref, also when a later step refused the slot.
// v0.11.24: a prep's may also touch .planning/STATE.md, which GSD's discuss commits (lib/prep.mjs asideAllowed).
function logKept(deps, k, where, kept) {
  if (kept?.ref) deps.log(`slot ${k}: the failed ${kept.job} job's commits on ${kept.branch} touch only what that job may change${kept.job === 'annotate' ? '' : ', or .planning/STATE.md'}; kept under ${kept.ref} (git log ${kept.ref} in ${where})`);
}

// D8: prepares the slot for the job (L0 prepareSlot) and records the lane without a session; its own step launches it.
// A refusal changes nothing in the slot: it is skipped for a while and the owner told once per reason.
async function openLane(s, ctx, slot, job, now) {
  const { config, deps } = ctx;
  const key = laneKey({ job: job.kind, phase: job.phase });
  // Stage 6 D10: lean lands on main before the slot is prepared, so the slot fetches it with the phase; a prep job
  // too (v0.6.3: its discuss and research run GSD with lean's keys, as the phase will). An annotate job runs no GSD
  // workflow and gets none.
  if (job.kind === 'phase' || job.kind === 'prep') leanAtBoundary(ctx, job.phase);
  let prepared;
  try {
    prepared = deps.slots.prepare(slot, job);
  } catch (err) {
    const why = errLine(err);
    const was = s.slotRefused?.[slot.k];
    (s.slotRefused ??= {})[slot.k] = { why, at: now.toISOString() };
    logKept(deps, slot.k, slot.path, err?.kept);
    deps.log(`slot ${slot.k} refused ${key}: ${why}`);
    if (was?.why !== why) await deps.notify('slotRefused', { k: slot.k, why, minutes: config.blocked_minutes_before_notify });
    return null;
  }
  if (s.slotRefused) delete s.slotRefused[slot.k];
  if (s.slotNotes) delete s.slotNotes[`trust-${slot.k}`];
  if (job.kind === 'phase') dropOldRound(ctx, job.phase);
  // v0.11.5: the salvage branches of a phase whose merge is over left the slot as a bundle (lib/slots.mjs prepareSlot)
  for (const b of prepared.salvaged ?? []) deps.log(`slot ${prepared.k}: the salvage branches of phase ${b.phase}, whose merge is over, are kept in ${b.bundle} and deleted (${b.branches.join(', ')})`);
  logKept(deps, prepared.k, prepared.path, prepared.kept);
  s.lanes[key] = { key, job: job.kind, phase: job.phase, slot: prepared.k, slotPath: prepared.path, branch: prepared.branch, sessionId: null, launch: 'new', launchedAt: null, restarts: 0, notified: {}, mode: 'full', blockedSince: null };
  const label = job.kind === 'phase' ? `phase ${job.phase}` : `lane ${key}`;
  if (prepared.installing) {
    // v0.10.2: the install runs detached (lib/slot-install.mjs); the lane holds its phase and slot meanwhile, and its
    // step starts the session once the install is done (installStep)
    s.lanes[key].installing = { pid: prepared.installing.pid, dirs: prepared.installing.dirs, since: now.toISOString() };
    deps.log(`${label}: slot ${prepared.k} installs its dependencies first (${dirsText(prepared.installing.dirs)}; pid ${prepared.installing.pid}); the session starts after it`);
    return key;
  }
  deps.log(`${label}: slot ${prepared.k} prepared on ${prepared.branch}`);
  return key;
}

const dirsText = (dirs) => (dirs || []).map((d) => d || 'the project root').join(', ');

// v0.10.2: a lane whose slot installs its dependencies (openLane). true: the install is done and the slot prepared
// again, so the lane's step goes on to its launch; false: it waits, or the lane was dropped (a failed install refuses
// the slot as openLane's refusals do and tells the owner once; a stopped or dead install puts the phase back in line).
async function installStep(s, ctx, lane, now) {
  const { config, deps } = ctx;
  const st = deps.slots.installState(lane.slot);
  if (st.state === 'running') return false;
  const drop = async (why, refused) => {
    delete s.lanes[lane.key];
    deps.log(`${lname(lane)}: ${why}`);
    if (!refused) return false;
    const was = s.slotRefused?.[lane.slot];
    (s.slotRefused ??= {})[lane.slot] = { why, at: now.toISOString() };
    if (was?.why !== why) await deps.notify('slotRefused', { k: lane.slot, why, minutes: config.blocked_minutes_before_notify });
    return false;
  };
  if (st.state === 'failed') {
    const f = st.rec?.failed || {};
    return drop(`the dependency install in slot ${lane.slot} failed: ${f.command || 'the install'} in ${f.dir || 'the project root'} (${f.tail || `exit ${f.code}`}); turbo does not run it again for the same lockfile until turbo-run start or resume`, true);
  }
  if (st.state !== 'done') return drop(`the dependency install in slot ${lane.slot} ${st.state === 'stopped' ? 'was stopped' : 'ended without a result'}; the phase waits for a slot again`, false);
  let prepared;
  try {
    prepared = deps.slots.prepare({ k: lane.slot, path: lane.slotPath }, { kind: lane.job, phase: lane.phase, branch: lane.branch });
  } catch (err) {
    return drop(`slot ${lane.slot} refused ${lane.key} after its install: ${errLine(err)}`, true);
  }
  if (prepared.installing) {
    // the lockfile changed during the install: another round
    lane.installing = { pid: prepared.installing.pid, dirs: prepared.installing.dirs, since: now.toISOString() };
    deps.log(`${lname(lane)}: slot ${prepared.k} installs its dependencies again (${dirsText(prepared.installing.dirs)}; pid ${prepared.installing.pid})`);
    return false;
  }
  delete lane.installing;
  Object.assign(lane, { slotPath: prepared.path, branch: prepared.branch });
  deps.log(`${lname(lane)}: slot ${prepared.k} prepared on ${prepared.branch} (dependencies installed)`);
  return true;
}

// D5: L3's lane annotation; an unreadable one is none (one phase lane at a time), logged once per reason.
function readAnnotation(s, ctx) {
  try {
    const f = ctx.deps.lanesFile ? ctx.deps.lanesFile() : null;
    delete s.lanesFileError;
    return f && typeof f === 'object' ? f : null;
  } catch (err) {
    const why = errLine(err);
    if (s.lanesFileError !== why) ctx.deps.log(`lanes.json unreadable (${why}); one phase lane at a time`);
    s.lanesFileError = why;
    return null;
  }
}

// v0.13.2 (journal of a live run): a session had switched the main folder to a branch of its own (a quick fix) at the very
// moment the next phase was due. The phase was built on that branch, half its work included, and when the branch was gone
// it could never be merged; nothing had said a word when it started. The branch this run works on is the one its jobs in
// the slots were prepared on, else the one the main folder is on when the supervisor starts: while the folder is on
// another, nothing new starts, and the owner is told once. phase: the one that would start. -> true: nothing may start
async function offBranch(s, ctx, phase) {
  const { deps } = ctx;
  if (!deps.slots?.branches || (s.mainBranch && phase === undefined)) return false;
  let b;
  try {
    b = deps.slots.branches();
  } catch {
    return false; // a detached HEAD, a lane branch: the slot's own preparation refuses it and says so
  }
  s.mainBranch ??= b.jobs ?? b.on;
  if (phase === undefined || b.on === s.mainBranch) {
    if (b.on === s.mainBranch) delete s.offBranch;
    return false;
  }
  s.next = { phase, why: 'branch', waitsFor: [b.on, s.mainBranch] };
  if (s.offBranch !== b.on) {
    deps.log(`the main checkout is on ${b.on}, and this run works on ${s.mainBranch}: nothing new starts until it is back`);
    await deps.notify('startWaits', { phase, on: b.on, want: s.mainBranch });
    s.offBranch = b.on;
  }
  return true;
}

// spec §5: the ready phases get slots first (pickPhases); returns the keys of the lanes opened in this tick.
async function schedule(s, ctx, view, now) {
  const { root, config, deps } = ctx;
  const limit = maxLanes(config);
  const lanesFile = readAnnotation(s, ctx);
  const annotation = (n) => annotationOf(lanesFile, n);
  const lanes = () => Object.values(s.lanes);
  // the areas and gates of every phase lane, refreshed: the scheduler and turbo-run lock read them
  for (const l of lanes()) if (l.job === 'phase') Object.assign(l, annotation(l.phase));
  const busy = () => new Set([...lanes().map((l) => l.phase).filter((p) => p != null), ...view.attended, ...(view.resuming ?? [])]);
  // lib/park.mjs: a parked phase's lane waits for the owner; its areas and gates hold no other lane back
  let parked = {};
  try {
    parked = readParked(root);
  } catch (err) {
    deps.log(`parked.json unreadable (${errLine(err)}); no phase counts as parked`);
  }
  // v0.11.14: the run's end names them (settle, runEnd)
  view.parked = Object.keys(parked);
  // v0.13.2: a loop is said as soon as it is there: with another lane at work for a day, nobody heard of it for a day
  const loop = cycleOf(view.phases.filter((p) => inRange(p.number, s.range || null) && !Object.hasOwn(parked, String(p.number)))).join(', ');
  if (loop && loop !== s.loop) deps.log(`phases ${loop} wait on each other in a loop: none of them can start before their dependencies in ROADMAP.md change`);
  if (loop) s.loop = loop;
  else delete s.loop;
  const running = lanes().filter((l) => l.job === 'phase' && !Object.hasOwn(parked, String(l.phase))).map((l) => ({ phase: l.phase, areas: l.areas, gates: l.gates }));
  // reconcile R10: start --plan-only runs prep and annotate jobs only, never a phase lane
  const { picked, next } = s.planOnly ? { picked: [], next: null } : pickPhases(view.phases, {
    range: s.range || null, running, exclude: [...busy()], annotation, heldGates: heldGates(root),
    // reconcile R8: only no annotation at all limits the lanes; a stale one leaves its changed phases out (they read
    // as **, so they run alone) and keeps the marks of the others
    slots: Math.max(0, limit - lanes().length), oneLane: !lanesFile, parked: Object.keys(parked),
  });
  s.next = next;
  const started = [];
  let waiting = null;
  // reconcile R5: while a phase's merge waits on the owner (a merge hold), no new phase lane starts; jobs may. v0.13.2:
  // the phase that is waited for must still be on its way: its hold went only with turbo's own merge, so one closed by hand,
  // taken out of the roadmap or parked (the owner lets the others go on) held every later phase for good, without a word
  const comes = (n) => !Object.hasOwn(parked, n) && (lanes().some((l) => l.job === 'phase' && String(l.phase) === n) || view.phases.some((p) => String(p.number) === n && !isFinished(p)));
  const holds = deps.mergeHolds ? deps.mergeHolds(root).map(String).filter(comes) : [];
  const holdKey = holds.join(', ');
  if (holdKey !== (s.mergeHold || '')) {
    if (holdKey) deps.log(`merge hold of phase ${holdKey}: no new phase lane starts until it is released`);
    if (holdKey) s.mergeHold = holdKey;
    else delete s.mergeHold;
  }
  if (holds.length && picked.length) s.next = { phase: picked[0].number, why: 'merge', waitsFor: holds };
  // what the scheduler went by, for aheadStep
  view.rules = { annotation, oneLane: !lanesFile, parked: Object.keys(parked), holds };
  if (await offBranch(s, ctx, holds.length ? undefined : picked[0]?.number)) return started;
  for (const p of holds.length ? [] : picked) {
    const slot = freeSlotFor(s, ctx, now);
    if (!slot) {
      await tellUntrusted(s, ctx);
      await tellUnusable(s, ctx, view, now);
      waiting ??= p.number;
      break;
    }
    // a phase that starts without a parked phase it depends on is told so before its first step (its inbox)
    const without = (p.deps ?? []).map(String).filter((d) => Object.hasOwn(parked, d));
    const key = await openLane(s, ctx, slot, { kind: 'phase', phase: p.number }, now);
    if (key) {
      Object.assign(s.lanes[key], annotation(p.number));
      started.push(key);
      if (without.length) {
        try {
          appendInbox(root, p.number, { kind: 'note', by: 'turbo', text: parkedNote(without, config.lang) }, { now });
          deps.log(`phase ${p.number}: started without parked phase ${without.join(', ')}; told in its inbox`);
        } catch (err) {
          deps.log(`phase ${p.number}: the parked-phase note did not reach its inbox: ${errLine(err)}`);
        }
      }
    } else waiting ??= p.number;
  }
  if (waiting) s.next = { phase: waiting, why: 'slots', waitsFor: [] };
  // D9: jobs only in the slots the ready phases leave, at most max_prep at once. view.jobsDue: how many jobs
  // pendingJobs named this tick (null: not asked or failed), for the end of a plan-only run
  view.jobsDue = deps.pendingJobs ? null : 0;
  if ((!holds.length && (waiting || next?.why === 'slots')) || !deps.pendingJobs) return started;
  const failed = Object.keys(s.jobsFailed || {});
  let jobs;
  try {
    // reconcile R7: L3's signature; the lanes after this tick's phase launches
    jobs = await deps.pendingJobs({ root, config, lanes: s.lanes, range: s.range || null, mode: ctx.mode, failed, parked: view.parked }, view.phases);
  } catch (err) {
    const why = errLine(err);
    if (s.jobsError !== why) deps.log(`jobs: ${why}`);
    s.jobsError = why;
    return started;
  }
  delete s.jobsError;
  view.jobsDue = Array.isArray(jobs) ? jobs.length : 0;
  const cap = maxPrep(config, limit);
  for (const j of Array.isArray(jobs) ? jobs : []) {
    if (limit - lanes().length <= 0 || lanes().filter((l) => l.job !== 'phase').length >= cap) break;
    // reconcile R7: a job is { kind, phase } (L0's job field name)
    if (!j || (j.kind !== 'prep' && j.kind !== 'annotate')) continue;
    const phase = j.kind === 'annotate' ? null : String(j.phase);
    const key = laneKey({ job: j.kind, phase });
    // never two lanes of one phase (D3): not the prep of a phase that runs, is attended or is prepped already
    if (s.lanes[key] || failed.includes(key) || (phase !== null && busy().has(phase))) continue;
    if (await offBranch(s, ctx, phase ?? 'annotate')) break;
    const slot = freeSlotFor(s, ctx, now);
    if (!slot) {
      await tellUntrusted(s, ctx);
      await tellUnusable(s, ctx, view, now);
      break;
    }
    const opened = await openLane(s, ctx, slot, { kind: j.kind, phase }, now);
    if (opened) started.push(opened);
  }
  return started;
}

// prep.slice_ahead (lib/slice-ahead.mjs): the plans of the phase after the one running phase, written by a child process
// while that one is checked. After the scheduler, so a phase that starts now is no target. The process is no lane: it
// holds no slot, no run waits for it and the relaunch of a phase does not end it; what is known of it is its record.
function aheadStep(s, ctx, view, now) {
  const { root, config, deps } = ctx;
  if (!deps.ahead) return;
  const { sliceAhead } = prepSettings(config);
  const lanes = Object.values(s.lanes);
  for (const rec of aheadRecords(root)) {
    // from its start on the phase itself takes its record or throws it away (lib/build.mjs takeAhead); a lane session of
    // it never would
    const own = lanes.find((l) => l.job === 'phase' && String(l.phase) === rec.phase);
    const p = view.phases.find((x) => String(x.number) === rec.phase);
    // (one finished by hand after it had begun never comes to its slice step)
    if (!(p && isFinished(p)) && (own ? !own.sessionId : deps.build?.started?.(rec.phase))) continue;
    const why = !sliceAhead ? 'prep.slice_ahead is off' : !p ? 'the phase is no longer in the roadmap' : isFinished(p) ? 'the phase is finished' : own ? 'the phase does not run the build path' : !inRange(p.number, s.range || null) ? 'the phase is outside this run\'s range' : null;
    if (why) dropAhead(root, rec.phase, why, { log: deps.log });
    else if (aheadWorking(rec) && !aheadAlive(root, rec)) dropAhead(root, rec.phase, 'its process ended before the plans were ready', { keep: true, log: deps.log });
  }
  if (!sliceAhead) return;
  if (!ctx.aheadSwept) sweepAhead(root);
  ctx.aheadSwept = true;
  if (ctx.mode !== 'full' || s.planOnly || !view.rules || !deps.build) return;
  // a phase that waits for a slot alone starts beside the running one as soon as one is free, on the main branch
  if (s.next?.why === 'slots' && maxLanes(config) > 1) return;
  const target = aheadTarget(root, { lanes, phases: view.phases, range: s.range || null, ...view.rules, heldGates: heldGates(root), attended: view.attended, resuming: view.resuming, now });
  if (!target || ctx.aheadRefused?.has(target.phase)) return;
  const pick = deps.build.pathFor(target.phase);
  if (pick.build) return startAhead(root, target, { launch: deps.ahead.launch, log: deps.log });
  (ctx.aheadRefused ??= new Set()).add(target.phase);
  deps.log(`phase ${target.phase}: its work plan is not made ahead: the build path does not take it (${pick.why})`);
}

// After the lanes and the scheduler: the run halts when every lane waits for the owner (D6), or ends as in v0.3 when
// no lane runs and no phase can start.
async function settle(s, ctx, view, started) {
  const { deps } = ctx;
  const range = s.range || null;
  const scoped = view.phases.filter((x) => inRange(x.number, range));
  if (scoped.length) delete s.noPhases;
  logSkipped(s, scoped, deps);
  const lanes = Object.values(s.lanes);
  // reconcile R10: a plan-only run ends once pendingJobs names nothing and no job lane runs (a phase lane of an
  // earlier run is not stepped meanwhile, review I6, and waits for the next start)
  if (s.planOnly) {
    if (view.jobsDue === 0 && !started.length && lanes.every((l) => l.job === 'phase')) {
      deps.log('milestone prepared: no prep or annotate job is due and none runs');
      await deps.notify('milestonePrepared', {});
      s.finished = true;
    }
    return;
  }
  if (lanes.length) {
    delete s.noReady;
    // v0.13.2: a phase that only waits for the main folder to come back to the run's branch (offBranch) can start: the owner
    // was told that turbo starts it once the folder is back, and the run halted in the same check
    if (lanes.every((l) => l.halted) && !['slots', 'branch'].includes(s.next?.why)) {
      deps.log(`every lane is stopped (${lanes.map((l) => `${l.key}: ${l.halted.why}`).join(', ')}) and no phase can start; halted until the owner's resume`);
      s.halted = true;
      // only their sessions failed: a start at logon takes the run up again (lib/autostart.mjs logonSkip)
      if (lanes.every((l) => l.halted.sessionFailed)) s.haltedFor = 'sessionFailed';
    }
    return;
  }
  // a ready phase waits for a slot or for the annotation: not the end of anything
  if (started.length || (s.next && s.next.why !== 'deps')) return;
  await runEnd(s, view.phases, scoped, range, deps, view.parked ?? []);
}

// F5 (Stage 4 §9): the owner's turbo-run resume N, handed to this running supervisor (run/p<N>-resume.json) instead
// of stopping it. At the start of a tick, before the owner's part (so its notices see the phase's questions as handBack
// rebuilt them) and before any lane's step: the phase is cleared (handBack: its record, owner request, bounded rounds,
// lane questions, attend mark) and its lane armed for a relaunch, as resume does with no supervisor running; the other
// lanes go on untouched. Also a request a slots supervisor left before a checkout-mode one started. A request that fails
// stays (its lane is held meanwhile: stepSlots) and is tried again at the next tick. Returns the phases taken.
const armResumed = (lane) => {
  delete lane.halted;
  Object.assign(lane, { notified: {}, restarts: 0, forceRelaunch: true });
};
const resumedLane = (s, phase) => (s.lanes ? Object.values(s.lanes).find((l) => l?.job === 'phase' && String(l.phase) === phase) : s.lane && String(s.lane.phase) === phase ? s.lane : null) ?? null;
function takeResumes(s, ctx) {
  const { root, config, deps } = ctx;
  const taken = [];
  for (const phase of resumeRequests(root)) {
    const lane = resumedLane(s, phase);
    try {
      const { dropped } = handBack(root, phase, { phaseRoot: lane?.slotPath || root, lang: config?.lang === 'ru' ? 'ru' : 'en', warn: (line) => deps.log(`resume phase ${phase}: ${line}`) });
      clearResumeRequest(root, phase);
      if (lane) armResumed(lane);
      taken.push(phase);
      deps.log(`phase ${phase}: resumed by the owner (turbo-run resume ${phase})${lane ? '; its lane is relaunched' : ''}${dropped.length ? `; dropped questions: ${dropped.join(', ')}` : ''}`);
    } catch (err) {
      deps.log(`resume phase ${phase}: ${errLine(err)}; tried again at the next check`);
    }
  }
  return taken;
}

// One slots-mode tick (spec §5): every lane on its own, then the scheduler, then the lanes it opened, then the run's end.
// GSD's phase list and claude's session list are read once; their failure fails the tick (failedTick), as in v0.3.
async function stepSlots(s, ctx, now) {
  const { root, deps } = ctx;
  s.lanes ??= {};
  const view = { phases: deps.loadPhases(), agents: deps.claude.list(), attended: new Set(attendedPhases(root).map((a) => a.phase)) };
  s.remaining = remainingOf(view.phases, s.range, Object.values(s.lanes).filter((l) => l.job === 'phase').map((l) => l.phase));
  // F5: a resume the tick could not take yet holds its phase: no step of its lane, no new lane of it
  view.resuming = new Set(resumeRequests(root));
  // armed before any lane's step, so a step that fails (guarded restores the lane) keeps the relaunch
  if (s.takeover) {
    for (const lane of Object.values(s.lanes)) {
      const isPhase = lane.job === 'phase';
      const listed = isPhase ? view.phases.find((x) => x.number === lane.phase) : null;
      if (isPhase && (!listed || view.attended.has(lane.phase) || s.planOnly)) continue;
      if (parkedPrepOver(ctx, lane, view.agents)) continue;
      lane.notified ??= {};
      takeOver(ctx, lane, lane.sessionId ? view.agents.find((a) => a.id === lane.sessionId) : undefined, { number: isPhase ? lane.phase : recordKey(lane), complete: false, verification: listed?.verification ?? null });
    }
  }
  for (const key of Object.keys(s.lanes).sort((a, b) => compareLanes(s.lanes[a], s.lanes[b]))) await guarded(s, key, ctx, view, now);
  let started = [];
  try {
    started = await schedule(s, ctx, view, now);
    forgetUsable(s, view.unusable);
    delete s.scheduleError;
  } catch (err) {
    // the lanes keep what this tick did for them; scheduling is tried again at the next tick
    const why = errLine(err);
    if (s.scheduleError !== why) deps.log(`schedule: ${why}`);
    s.scheduleError = why;
  }
  for (const key of started) await guarded(s, key, ctx, view, now);
  // a saving only: its failure costs the run nothing
  try {
    aheadStep(s, ctx, view, now);
    delete ctx.aheadError;
  } catch (err) {
    if (ctx.aheadError !== errLine(err)) deps.log(`slicing ahead: ${errLine(err)}`);
    ctx.aheadError = errLine(err);
  }
  await settle(s, ctx, view, started);
}

// A failing tick (launch, agents list, GSD phases) keeps the previous state so the next tick
// retries, and notifies the owner once per failing spell that lasts blocked_minutes_before_notify.
// Failed launches are counted (a successful tick resets the count) and halt at MAX_LAUNCH_FAILURES.
// v0.13.2: failingSince, which status and the pane say in red («the supervisor fails since …»), is set at the third failed
// tick in a row, or with the notice: one slow answer of GSD is a machine that is slow, not a supervisor that needs somebody.
// failedTicks { since, n } counts from the first.
const FAILING_TICKS = 3;
async function failedTick(state, err, ctx, now) {
  const { config, deps } = ctx;
  // Claude Code's background service stays down after a kick (deps.claude logged it once): no failing spell, no owner
  // notice; the next tick tries again
  // (no laneKeep either: that is a counted try)
  if (isDaemonDown(err)) return structuredClone(state);
  const text = String(err?.message ?? err);
  const firstLine = text.split(/\r?\n/)[0].slice(0, 200);
  deps.log(`tick error: ${text.replace(/\s*\r?\n\s*/g, ' ')}`);
  const s = structuredClone(state);
  // what a failing tick must not roll back: the tries of a wake (the D13 bounds), set by relaunchCounted
  if (err?.laneKeep && s.lane) Object.assign(s.lane, err.laneKeep);
  // the lease check after this tick ends the daemon: nothing to count or notify
  if (err?.leaseLost) return s;
  if (isBug(err)) reportFailure(deps, 'tick', err);
  if (err?.launchFailed && UNTRUSTED_RE.test(text)) {
    deps.log(`phase ${err.phase} halted: Claude Code does not trust ${ctx.root}`);
    await deps.notify('workspaceUntrusted', { phase: err.phase, dir: ctx.root });
    s.halted = true;
    return s;
  }
  s.failedTicks = { since: s.failedTicks?.since ?? s.failingSince ?? now.toISOString(), n: (Number(s.failedTicks?.n) || 0) + 1 };
  const due = minutesSince(ctx, s.failedTicks.since, now) >= config.blocked_minutes_before_notify;
  if (due || s.failedTicks.n >= FAILING_TICKS) s.failingSince ||= s.failedTicks.since;
  if (due && !s.failingNotified) {
    await deps.notify('supervisorFailing', { error: firstLine });
    s.failingNotified = true;
    reportFailure(deps, 'stuck', err, { minutes: config.blocked_minutes_before_notify });
  }
  if (err?.launchFailed) {
    s.launchFailures = (Number(s.launchFailures) || 0) + 1;
    if (s.launchFailures >= MAX_LAUNCH_FAILURES) {
      deps.log(`phase ${err.phase} halted: launch failed ${s.launchFailures} times in a row`);
      await deps.notify('launchHalted', { phase: err.phase, error: firstLine });
      s.halted = true;
    }
  }
  return s;
}

// Smoke F2 (lib/strays.mjs, deps.strays): while lanes run, the new entries next to the project since the first of them
// started, each once: the ones named like a lane's scratch file in the log and to the owner (one notice per tick), the
// others only counted in the log (they are likely the owner's own files: their names stay out of turbo's log). Nothing
// is moved or deleted. seen keeps only entries still there; past MAX_STRAYS_SEEN of them, since moves to now and seen
// empties, so nothing is reported twice. With no lane, the record goes: the next lanes count from their own start.
const MAX_STRAYS_SEEN = 500;
const MAX_STRAYS_NAMED = 5;
async function strayStep(s, ctx, now) {
  const { deps } = ctx;
  if (!deps.strays) return;
  const starts = [...Object.values(s.lanes ?? {}), s.lane].map((l) => l?.launchedAt).filter((at) => Number.isFinite(Date.parse(at))).sort();
  if (!starts.length) {
    delete s.strays;
    return;
  }
  const since = s.strays?.since || starts[0];
  const seen = Array.isArray(s.strays?.seen) ? s.strays.seen : [];
  const { found, kept } = deps.strays({ sinceMs: Date.parse(since), seen });
  const next = [...kept, ...found.map((f) => f.path)];
  s.strays = next.length > MAX_STRAYS_SEEN ? { since: now.toISOString(), seen: [] } : { since, seen: next };
  const scratch = found.filter((f) => f.scratch);
  for (const f of scratch) deps.log(`next to the project: ${f.path} appeared while lanes run, named like a lane's scratch file; left as it is`);
  const other = found.length - scratch.length;
  if (other) deps.log(`next to the project: ${other} other new entr${other === 1 ? 'y' : 'ies'} since the lanes started (not turbo's; left as they are)`);
  if (!scratch.length) return;
  const more = scratch.length > MAX_STRAYS_NAMED ? ` (+${scratch.length - MAX_STRAYS_NAMED})` : '';
  await deps.notify('strayFiles', { files: `${scratch.slice(0, MAX_STRAYS_NAMED).map((f) => f.path).join(', ')}${more}` });
}

export async function tick(state, ctx) {
  // stop, rm and resume that bring Claude Code's background service up when it idle-exited (wrapped once per ctx)
  ctx.deps.claude = daemonAware(ctx.deps.claude, { log: (line) => ctx.deps.log(line) });
  const now = ctx.deps.now();
  const s = structuredClone(state);
  const resumed = takeResumes(s, ctx);
  // push requests and CI watches live in their own run files (spec §6, S2): their failures never fail the lane's tick
  try {
    await pushTick(ctx, now);
  } catch (err) {
    ctx.deps.log(`push: ${String(err?.message ?? err).split(/\r?\n/)[0]}`);
  }
  // owner questions (spec §5.2, S1): their notifications never fail the lane's tick
  try {
    await ownerTick(ctx, now, s);
  } catch (err) {
    ctx.deps.log(`questions: ${errLine(err)}`);
  }
  // the owner's part may have waited on Telegram's long poll (up to 50 s): what the lane wrote meanwhile is older than
  // the times the step records (a wake's launchedAt), never newer
  const later = ctx.deps.now();
  // v0.11.5: the temp directories of lanes dropped at an earlier tick that were still held then; never fails the tick
  try {
    if (s.tmpLeft) tmpRetryStep(s, ctx);
  } catch (err) {
    ctx.deps.log(`lane temp directories: ${errLine(err)}`);
  }
  try {
    await step(s, ctx, later);
  } catch (err) {
    const failed = await failedTick(state, err, ctx, later);
    // F5: the resumes this tick took are done on disk (their requests gone): their lanes stay armed
    for (const phase of resumed) {
      const lane = resumedLane(failed, phase);
      if (lane) armResumed(lane);
    }
    // the skipped line this tick logged stays logged: it is not repeated during a failing spell
    if (s.skippedClosed) failed.skippedClosed = s.skippedClosed;
    else delete failed.skippedClosed;
    return failed;
  }
  // smoke F2: what the lanes left next to the project (lib/strays.mjs); its failure never fails the tick
  try {
    await strayStep(s, ctx, later);
  } catch (err) {
    ctx.deps.log(`strays: ${errLine(err)}`);
  }
  delete s.failedTicks;
  delete s.failingSince;
  delete s.failingNotified;
  // any successful tick, adoption included, ends a launch-failure spell; restarts bound it from there
  delete s.launchFailures;
  // the takeover check (takeOver) is the first successful step's only; a checkout lane held by the owner's sitting
  // (attendWait) keeps it for the step after the sitting
  if (!s.attendWait) delete s.takeover;
  return s;
}

// The lane a starting daemon takes over: none after a finished run, and none outside the run's range.
// The session of a lane outside it is left alone (turbo-run stop already stopped it; kept for inspection).
export function resumableLane(prev, range, log) {
  const lane = prev && !prev.finished ? prev.lane || null : null;
  if (!lane || inRange(lane.phase, range)) return lane;
  log(`lane phase ${lane.phase} is outside the range ${rangeLabel(range)}; not resumed (session ${lane.sessionId} kept)`);
  return null;
}

// Seen live 2026-12-02: a lane outside the run's range is never stepped, so a phase finished outside turbo
// kept its slot for good and the phases in the range waited for a slot. A phase outside the range that is finished
// (complete or closed in GSD, merged into main by turbo, or recorded done since its job started: turbo-run lane-status
// N done) gets its slot released (L0's releasePhaseDone). The phase list is read once, and only when such a lane is
// there. -> (phase, since) => { why, released } (the log's words), or null: the lane keeps its slot as before.
function finishedOutsideRange(ctx) {
  const { root, deps } = ctx;
  let phases = null;
  const listed = (phase) => {
    if (phases === null) {
      try {
        phases = deps.loadPhases() ?? [];
      } catch (err) {
        deps.log(`GSD's phase list was not read (${errLine(err)}); a lane outside the range counts as finished only when merged or recorded done`);
        phases = [];
      }
    }
    return phases.find((x) => String(x.number) === String(phase)) ?? null;
  };
  return (phase, since) => {
    if (!deps.slots?.releaseDone) return null;
    const p = listed(phase);
    const merge = deps.mergeState?.(root, phase)?.state;
    const rec = readLaneStatus(root, phase);
    const recorded = rec?.status === 'done' && Number.isFinite(Date.parse(since)) && Date.parse(rec.at) >= Date.parse(since);
    const why = p && isFinished(p) ? 'complete in GSD' : merge === 'merged' || merge === 'released' ? 'merged into main' : recorded ? 'recorded done' : null;
    if (!why) return null;
    try {
      const r = deps.slots.releaseDone(phase);
      return { why, released: r ? `slot ${r.k} released (${r.outcome})` : 'no slot holds its job any more' };
    } catch (err) {
      deps.log(`phase ${phase}: its slot was not released: ${errLine(err)}`);
      return null;
    }
  };
}

// spec §9 (D8): what a starting slots-mode daemon takes over. The recorded lanes whose job a slot still holds (L0's
// slot record wins: a lane found in another slot moves there), inside the run's range; a lane that was stopped is tried
// again, as a new start does in v0.3. Then every slot of this project whose job is active but that no entry names (the
// supervisor stopped between preparing it and writing its state): its lane resumes there, adopting an alive session.
// logon (Gap 2): a start at logon (turbo-run start --autostart) tries again only a lane stopped by its session's failure
// (sessionFailed: a crash); a lane stopped for the owner stays stopped until the owner's resume.
export function resumableLanes(prev, range, ctx, { logon = false } = {}) {
  const { root, deps } = ctx;
  const log = deps.log;
  const lanes = {};
  const skipped = new Set();
  const doneOutside = finishedOutsideRange(ctx);
  if (prev?.lane && !prev.finished) log(`a checkout-mode lane of phase ${prev.lane.phase} is recorded; slots mode does not resume it (session ${prev.lane.sessionId} kept)`);
  const recorded = prev && !prev.finished && prev.lanes && typeof prev.lanes === 'object' ? prev.lanes : {};
  for (const [key, lane] of Object.entries(recorded)) {
    if (!lane || typeof lane !== 'object') continue;
    if (lane.job === 'phase' && !inRange(lane.phase, range)) {
      const done = doneOutside(lane.phase, lane.launchedAt);
      if (done) log(`lane ${key} is outside the range ${rangeLabel(range)}; its phase is ${done.why}: ${done.released}; not resumed`);
      else log(`lane ${key} is outside the range ${rangeLabel(range)}; not resumed (session ${lane.sessionId} and slot ${lane.slot} kept)`);
      skipped.add(key);
      continue;
    }
    if (lane.installing) {
      // v0.10.2: a lane recorded while its slot installed: a running or finished install is adopted; else its phase
      // waits for a slot again
      const st = deps.slots.installState?.(lane.slot)?.state;
      if (st === 'running' || st === 'done') {
        log(`lane ${key}: slot ${lane.slot} ${st === 'running' ? 'still installs its dependencies; the lane waits for it' : 'finished its dependency install; the lane goes on'}`);
        lanes[key] = { ...lane, key };
      } else log(`lane ${key}: the dependency install in slot ${lane.slot} did not finish (${st || 'unknown'}); not resumed`);
      continue;
    }
    const held = deps.slots.forJob(lane.phase ?? null, lane.job);
    if (!held && lane.job === 'phase' && deps.mergeState?.(root, lane.phase)?.state === 'released') {
      // review I2: L2 released its slot after the merge while no supervisor ran; its step finishes the lane
      log(`lane ${key}: merged and released while the supervisor was away; finishing it`);
      lanes[key] = { ...lane, key };
      continue;
    }
    if (!held && lane.ended) {
      log(`lane ${key}: ended; its session is still to be removed`);
      lanes[key] = { ...lane, key };
      continue;
    }
    if (!held) {
      log(`lane ${key}: no slot holds its job any more; not resumed`);
      skipped.add(key);
      continue;
    }
    if (held.k !== lane.slot) log(`lane ${key}: its job is in slot ${held.k}, not ${lane.slot}; the slot record wins`);
    const entry = { ...lane, key, slot: held.k, slotPath: held.path };
    for (const f of ['launchFailures', 'failingSince', 'failingNotified']) delete entry[f];
    if (entry.halted && logon && !(entry.halted.why === 'failed' && entry.halted.sessionFailed)) {
      log(`lane ${key} stays stopped (${entry.halted.why}) at logon: turbo-run resume ${entry.phase ?? key} tries it again`);
    } else if (entry.halted) {
      log(`lane ${key} was stopped (${entry.halted.why}); this start tries it again`);
      delete entry.halted;
      Object.assign(entry, { forceRelaunch: true, restarts: 0 });
    }
    lanes[key] = entry;
  }
  // after a finished run too (v0.13.2): it may have run other phases (start --only 2), and one left half done before it
  // is known by its slot alone; it began anew in another slot, its steps recorded as done, its commits left behind
  let slots = [];
  try {
    slots = deps.slots.list();
  } catch (err) {
    log(`slots not listed (${errLine(err)}); a slot with a job and no record is not looked for`);
  }
  const home = dirKey(root);
  for (const slot of slots) {
    const job = slot.record?.job;
    if (!job || job.state !== 'active' || !slot.record.control || dirKey(slot.record.control) !== home) continue;
    const phase = job.phase == null ? null : String(job.phase);
    const key = laneKey({ job: job.kind, phase });
    if (lanes[key] || skipped.has(key)) continue;
    if (job.kind === 'phase' && !inRange(phase, range)) {
      const done = doneOutside(phase, job.startedAt);
      if (done) log(`slot ${slot.k} holds phase ${phase}, outside the range ${rangeLabel(range)}; its phase is ${done.why}: ${done.released}`);
      continue;
    }
    if (job.kind === 'phase' && job.startedAt) dropOldRound(ctx, phase, job.startedAt);
    lanes[key] = { key, job: job.kind, phase, slot: slot.k, slotPath: slot.path, branch: job.branch, sessionId: null, launch: 'resume', launchedAt: null, restarts: 0, notified: {}, mode: 'full', blockedSince: null };
    log(`lane ${key}: slot ${slot.k} holds its job without a record; its session is adopted or resumed there`);
  }
  return lanes;
}

export async function runDaemon({ ctx, statePath, initial, intervalMs, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  let state = initial || { lane: null, finished: false, halted: false };
  let writeFailing = false;
  const beat = () => writeJsonAtomic(statePath, { ...state, pid: process.pid, updatedAt: ctx.deps.now().toISOString() });
  // long push work inside a tick refreshes the heartbeat between its steps (lib/push.mjs pushTick); a failing write
  // is reported by the write after the tick. A daemon that lost its lease writes nothing and answers false: its push
  // work stops, and the daemon ends the way it does after any tick without the lease.
  ctx.deps.heartbeat = () => {
    if (ctx.deps.leaseHeld && !ctx.deps.leaseHeld()) return false;
    try {
      beat();
    } catch {
      // reported after the tick
    }
    return true;
  };
  // the machine slept, between two checks or in the long poll of one (lib/telegram.mjs)
  ctx.deps.slept = (ms) => {
    ctx.deps.log(`the machine slept or stood still (${Math.round(ms / 60000)} min): silence, blocks and failures count from now on`);
    ctx.wokeAt = Number(ctx.deps.now());
  };
  const work = ctx.deps.workMs ?? workMs;
  while (!state.finished && !state.halted) {
    try {
      state = await tick(state, ctx);
    } catch (err) {
      ctx.deps.log(`tick error: ${err.message}`);
      // nothing in the tick caught it: turbo's own failure, whatever its class
      reportFailure(ctx.deps, 'tick', err);
    }
    // A failed state write (disk full, locked file) must not kill the daemon: the state stays
    // in memory and the next tick writes it again. Logged once per failing spell.
    try {
      beat();
      if (writeFailing) ctx.deps.log('state write ok again');
      writeFailing = false;
    } catch (err) {
      if (!writeFailing) ctx.deps.log(`state write failed: ${err.message}`);
      writeFailing = true;
    }
    if (state.finished || state.halted) break;
    const before = Number(ctx.deps.now());
    const worked = work();
    await sleep(intervalMs);
    const gap = ctx.deps.now() - before;
    const slept = sleptMs(gap, intervalMs, work() - worked);
    if (slept) ctx.deps.slept(slept);
    // v0.13.4: late by its own work (lib/liveness.mjs sleptMs)
    else if (sleptMs(gap, intervalMs)) ctx.deps.log(`the next check came only after ${Math.round(gap / 60000)} min: turbo's own work held it up (a slow disk, a busy machine). The machine was awake, so nothing counts anew`);
  }
  return state;
}
