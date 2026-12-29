import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { attendMark, attendedPhases } from './attend.mjs';
import { readOwnerStop } from './autostart.mjs';
import { DEFAULTS, viewRefreshSeconds } from './config.mjs';
import { autoAnswers, readAway } from './away-state.mjs';
import { readJson, writeJsonAtomic } from './fsx.mjs';
import { leads, leadsAt, overlay, withoutCommands } from './lead.mjs';
import { claudeHome, runDir } from './paths.mjs';
import { findPhaseDir, phaseArtifacts } from './phase-files.mjs';
import { STEPS, nextStep, readProgress } from './phase-progress.mjs';
import { readLaneStatus, standingPrompt } from './run-status.mjs';
import { runnerAlive, runnerOf } from './build-lane.mjs';
import { laneCwd, recordKey, supervisorLanes } from './lanes-state.mjs';
import { comparePhase } from './scheduler.mjs';
import { maskSecrets } from './secrets.mjs';
import { agentSnapshot, laneAgents, laneTranscript, projectDirs, sessionById } from './transcripts.mjs';
import { MAX_STALL_WAKES, liveness, longCall } from './liveness.mjs';
import { whichAbsolute } from './which.mjs';
import { buildStateFile, heldByTests } from './build-queue.mjs';
import { sittingWords } from './questions.mjs';
import { aheadNow } from './slice-ahead.mjs';
import { LIMIT_MAX_WAITS } from './headless.mjs';

// What view keeps between calls (git-ignored run directory): per transcript file, the transcript layer's last result.
const CACHE_FILE = 'view-cache.json';
const CACHE_VERSION = 1;
const COMMITS = 5;
const GIT_TIMEOUT_MS = 5000;
const QUESTIONS_RE = /^p([A-Za-z0-9._-]+)-questions\.json$/;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Minutes without a transcript write before a subagent or a lane reads as quiet (config stall_minutes, at least 1),
// unless a command of it is in flight within its timeout (lib/liveness.mjs).
export function stallMs(config) {
  const n = Math.floor(Number(config?.stall_minutes));
  return (Number.isFinite(n) && n >= 1 ? n : DEFAULTS.stall_minutes) * 60000;
}

// Repository data (commit subjects, reasons, questions, agent actions) can hold terminal escapes and bidi controls:
// OSC 52 rewrites the clipboard, ESC[2J clears the screen, U+202E reverses what follows. clean drops escape
// sequences, C0/C1 controls except tab and newline, and bidi overrides and isolates, where view reads the text, so
// view --json, view and status --watch never pass them on (the turbo-view mod cleans again on its side).
const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[PX^_][^\x1b]*(?:\x1b\\)?|[@-Z\\-_])/g;
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/g;
export const clean = (text) => String(text ?? '').replace(ESCAPES, '').replace(CONTROLS, '');
// what view shows of a text from the repository: cleaned, then secrets masked
const shown = (text) => maskSecrets(clean(text));

// The text of a question as view shows it: cleaned and secrets masked in what is read (question, context, header,
// condition, an option's label, description and signal). view only displays: an answer is taken from the questions
// file. Ids, rev, state, plan, task and agentId stay as written, so a button in the view still names its question.
const QUESTION_TEXT = ['question', 'context', 'header', 'condition'];
const OPTION_TEXT = ['label', 'description', 'signal'];
const maskFields = (o, keys) => ({ ...o, ...Object.fromEntries(keys.filter((k) => typeof o[k] === 'string').map((k) => [k, shown(o[k])])) });

function shownQuestion(q) {
  const out = maskFields(q, QUESTION_TEXT);
  if (Array.isArray(q.options)) out.options = q.options.map((o) => (isObj(o) ? maskFields(o, OPTION_TEXT) : o));
  return out;
}

// The owner questions still open, in phase order, their text masked (shownQuestion). S1 writes them to
// run/p<N>-questions.json as a JSON array of question objects whose state is "open" until answered; any other file
// content is skipped. A live sitting's card says the way in as the project works now (sittingWords): it may have been
// written before the way of working changed.
export function openQuestions(root) {
  let names = [];
  try {
    names = fs.readdirSync(runDir(root));
  } catch {
    return [];
  }
  const files = names.map((n) => QUESTIONS_RE.exec(n)).filter(Boolean).sort((a, b) => comparePhase(a[1], b[1]));
  const out = [];
  let lead = null;
  for (const m of files) {
    const list = readJson(path.join(runDir(root), m[0]), null);
    if (Array.isArray(list)) for (const q of list) if (isObj(q) && q.state === 'open' && typeof q.id === 'string') out.push(shownQuestion(q.sitting === true ? sittingWords(q, (lead ??= leadsAt(root))) : q));
  }
  return out;
}

// The last commits of the checkout, newest first: [{ sha, at (the commit time, ISO), subject }]; none outside a git
// repository or before the first commit.
export function recentCommits(root, n = COMMITS) {
  // git by its absolute path from PATH, never one placed in the project (whichAbsolute)
  const git = whichAbsolute('git', { exclude: [root] });
  if (!git) return [];
  let text = '';
  try {
    text = execFileSync(git, ['log', `-${n}`, '--format=%h%x1f%cI%x1f%s'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: GIT_TIMEOUT_MS, killSignal: 'SIGKILL' });
  } catch {
    return [];
  }
  return text.split('\n').filter(Boolean).map((line) => {
    const [sha, at, ...rest] = line.split('\x1f');
    const ms = Date.parse(at);
    return { sha: clean(sha), at: Number.isFinite(ms) ? new Date(ms).toISOString() : null, subject: shown(rest.join(' ')).slice(0, 200) };
  });
}

function loadCache(file) {
  const c = readJson(file, null);
  return isObj(c) && c.v === CACHE_VERSION && isObj(c.files) ? c.files : {};
}

// Written only where the run directory already exists: view never creates turbo's directories in a project. The
// cache is an optimization, so a failed write changes nothing.
function saveCache(file, files, before) {
  if (!fs.existsSync(path.dirname(file)) || JSON.stringify(files) === JSON.stringify(before)) return;
  try {
    writeJsonAtomic(file, { v: CACHE_VERSION, files });
  } catch { /* next call reads the transcripts again */ }
}

// The phase's push as the supervisor recorded it (S2: run/p<N>-push.json, written by lib/push.mjs), reduced to what
// the live view shows. S2 keeps the latest request's outcome and time at the top and the last push with its CI watch
// in lastPush, which later requests carry over: { outcome, at (the latest request's), sha (7 characters), ci (the CI
// state) of the last push, or null before any push }; null without a readable record. #01123: a failed request adds
// reason (git's own words, which the pane never draws) and, when the supervisor tries it again by itself, retry
// { tries, next, told }: the band shows no push ✗ until the owner was told.
const PUSH_OUTCOMES = new Set(['pushed', 'refused', 'diverged', 'failed']);
export function pushOf(root, phase) {
  const rec = readJson(path.join(runDir(root), `p${phase}-push.json`), null);
  if (!isObj(rec) || !PUSH_OUTCOMES.has(rec.outcome)) return null;
  const text = (v) => (typeof v === 'string' && v ? clean(v) : null);
  const last = isObj(rec.lastPush) ? rec.lastPush : null;
  const out = { outcome: rec.outcome, at: text(rec.at), sha: text(last?.sha)?.slice(0, 7) ?? null, ci: isObj(last?.ci) ? text(last.ci.state) : null };
  if (rec.outcome !== 'failed') return out;
  return { ...out, reason: text(rec.reason), ...(isObj(rec.retry) ? { retry: { tries: Number(rec.retry.tries) || 0, next: text(rec.retry.next), told: rec.retry.told === true } } : {}) };
}

// A subagent as view shows it: the text read from its transcript (type, description, plan, task, action) cleaned.
const textOrNull = (v) => (typeof v === 'string' ? clean(v) : v);
function shownAgent(a) {
  const out = { ...a, type: textOrNull(a.type), description: textOrNull(a.description), plan: textOrNull(a.plan), task: textOrNull(a.task) };
  if (isObj(a.action)) out.action = { ...a.action, tool: textOrNull(a.action.tool), detail: textOrNull(a.action.detail) };
  return out;
}

// The phase's plans and how many have their SUMMARY (GSD's mark of a plan done): { done, total }; null without a single
// phase directory or before any plan.
// A phases directory that cannot be read (EACCES, ENOTDIR) counts nothing: view only shows.
export function plansOf(root, phase) {
  try {
    const dir = findPhaseDir(root, phase);
    const plans = dir ? phaseArtifacts(dir).plans : [];
    return plans.length ? { done: plans.filter((p) => p.hasSummary).length, total: plans.length } : null;
  } catch {
    return null;
  }
}

// The red-CI fix rounds of the phase: { fixes (counted so far, phase-p<N>.json attempts.ci), rounds (push.ci_fix_rounds,
// what S2 allows) }.
function ciRounds(progress, config) {
  const rounds = config?.push?.ci_fix_rounds;
  return { fixes: progress.attempts.ci || 0, rounds: Number.isInteger(rounds) && rounds >= 0 ? rounds : DEFAULTS.push.ci_fix_rounds };
}

// The attended phases; none when the run directory cannot be read (view only shows: the supervisor reads the marks
// itself and a damaged one still holds its lanes).
function attendedOrNone(root) {
  try {
    return attendedPhases(root).map((a) => clean(a.phase));
  } catch {
    return [];
  }
}

// Stage 4 (reconcile R4): why the next phase waits is the scheduler's (supervisor.json next, written every tick:
// { phase, why, waitsFor, gate? }); the view carries it cleaned and never computes it again. null for a finished run,
// a reason this view does not know, or anything it cannot show.
export const WAIT_KINDS = Object.freeze(['deps', 'areas', 'gates', 'slots', 'annotation', 'merge']);
const idText = (v) => (typeof v === 'string' || typeof v === 'number' ? clean(String(v)) : '');
export function shownNext(sup) {
  const next = isObj(sup) && !sup.finished ? sup.next : null;
  if (!isObj(next) || !WAIT_KINDS.includes(next.why)) return null;
  const phase = idText(next.phase);
  if (!phase) return null;
  const gate = idText(next.gate);
  return { phase, why: next.why, waitsFor: list(next.waitsFor).map(idText).filter(Boolean), gate: gate || null };
}

// One lane of the view (Stage 4: supervisorLanes' entry). Its run files (progress, lane record, push) are the control
// root's; its phase files and its Claude Code transcripts are in the directory it works in (laneCwd: its slot, root
// in checkout mode). The record follows L1's recordKey: p<N>.json for a phase and its prep, pannotate.json for the
// annotation, which has no phase, steps, plans or push. agents false reads no transcript.
// Liveness (lib/liveness.mjs) is the lane's whole session tree, its own transcript and every subagent's: lastAt is its
// newest write, quiet means silent with no helper at work (as the supervisor reads it), busy ({ since }) a long command
// in flight within its timeout while the lane runs; the count starts again at the lane's launch and at the
// supervisor's last stall wake, as the supervisor counts it. wake is what the supervisor did about a silence
// (supervisor.json lane.stall): { count, how (woke, restarted: a new session in place of one that did not wake, tried:
// it could neither wake nor replace it), told (it wakes no more: it told the owner, or does at its next check) },
// null while it did nothing.
// The lanes the view shows: supervisorLanes' entries a lane can be drawn for (a phase job needs its phase); a slotPath
// that is not a path (hand-edited) reads as none, so the lane is shown and nothing throws.
const viewLanes = (sup, root) => supervisorLanes(sup, root)
  .filter((l) => l.job === 'annotate' || l.phase)
  .map((l) => (l.slotPath == null || typeof l.slotPath === 'string' ? l : { ...l, slotPath: null }));

// spec §8: how much of the owner's session transcript the view indexes at first (its notifications and launches): the
// sitting's own helpers are recent, and the agents of its subagents directory are found without the index.
const SITTING_SCAN_MAX = 2 * 1024 * 1024;

// spec §8: an attended phase runs in the owner's session (the attend mark's owner), not in its stopped lane: its sign of
// life and its helpers are read from that session's transcript and subagents tree, by the lane's rule (newest write over
// the tree), its helpers only from those written since the mark. { t (laneAgents' result), sitting: { sessionId (null
// when the mark names none or its transcript is not found: t is then empty), action (the session's own tool call in
// flight, else null: a call it made earlier, or a command past its time, says nothing of now), questions (the phase's open questions, left out of the
// view: the sitting's) } }. The transcript found for the session is kept in the cache (`owner:<id>`), so a refresh does
// not look for it in every project directory again.
const NO_AGENTS = { transcript: null, lastAt: null, agents: [] };
function sittingOf({ root, phase, dir, home, now, stall, cache, used, questions = 0, agents = true }) {
  const none = { t: NO_AGENTS, sitting: { sessionId: null, action: null, questions } };
  const mark = agents ? attendMark(root, phase) : null;
  if (!mark?.owner) return none;
  const known = cache[`owner:${mark.owner}`];
  const main = isObj(known) && typeof known.file === 'string' && fs.existsSync(known.file) ? { file: known.file, sessionId: mark.owner } : sessionById({ home, root: dir, sessionId: mark.owner });
  if (!main) return none;
  used[`owner:${mark.owner}`] = { file: main.file };
  const since = Date.parse(mark.at);
  // v0.13.0: the leading session conducts a slot's sitting from the project folder: its helpers are kept with it
  const own = projectDirs(home, dir);
  const dirs = own.includes(path.dirname(main.file)) ? own : [...own, ...projectDirs(home, root)];
  const t = laneAgents({ dirs, main, root: dir, now, stallMs: stall, cache, used, scanMax: SITTING_SCAN_MAX, sinceMs: Number.isFinite(since) ? since : -Infinity });
  const key = `sitting:${main.file}`;
  let snap = null;
  try {
    snap = agentSnapshot(main.file, dir, cache[key]);
    used[key] = snap;
  } catch { /* gone meanwhile: no action */ }
  // a call of no deadline (a question to the owner, a helper) is in flight until its result; a command only within its time
  const calls = Array.isArray(snap?.calls) ? snap.calls : [];
  const inFlight = calls.some((c) => c?.timeoutMs == null) || (calls.length > 0 && liveness({ lastMs: snap.mtimeMs, calls, nowMs: now.getTime(), stallMs: stall }).state !== 'silent');
  const action = inFlight && isObj(snap.action) ? { tool: textOrNull(snap.action.tool), detail: textOrNull(snap.action.detail) } : null;
  return { t, sitting: { sessionId: clean(main.sessionId), action, questions } };
}

function laneView({ root, lane, home, now, stall, cache, used, config, attended = [], hidden = {}, agents = true, running = true }) {
  const phase = lane.job === 'annotate' || lane.phase == null ? null : clean(lane.phase);
  const dir = laneCwd(root, lane);
  const progress = readProgress(root, phase ?? 'annotate');
  const record = readLaneStatus(root, recordKey(lane));
  // a lane record counts only when written since this lane's launch, as the supervisor reads it
  const fresh = Boolean(record && lane.launchedAt && Date.parse(record.at) >= Date.parse(lane.launchedAt));
  // a lane's sessionId is the background job id claude --bg printed; the job state names the transcript
  const sessionId = typeof lane.sessionId === 'string' ? lane.sessionId : '';
  // an attended phase's stopped lane session is never read: the owner's session is the phase now
  const own = lane.job === 'phase' && phase !== null && attended.includes(phase) ? sittingOf({ root, phase, dir, home, now, stall, cache, used, questions: hidden[phase] ?? 0, agents }) : null;
  const main = !own && agents && sessionId ? laneTranscript({ home, root: dir, jobId: sessionId }) : null;
  const t = own ? own.t : agents ? laneAgents({ dirs: projectDirs(home, dir), main, root: dir, now, stallMs: stall, cache, used }) : NO_AGENTS;
  const launched = Date.parse(lane.launchedAt);
  const nowMs = now.getTime();
  const wake = wakeOf(lane);
  const floorMs = Math.max(Number.isFinite(launched) ? launched : 0, wake ? Date.parse(lane.stall.at) || 0 : 0);
  // the owner's session is never silent to turbo: they may think, or be away
  const live = t.tree && !own ? liveness({ lastMs: t.tree.lastMs, calls: t.tree.calls, nowMs, stallMs: stall, floorMs }) : null;
  const lastMs = Number.isFinite(t.tree?.lastMs) ? t.tree.lastMs : Date.parse(t.lastAt);
  // v0.9.2: a ready lane merged into the main branch is closed once turbo or GSD closed the phase (mergeClose)
  const merge = fresh && clean(record.status) === 'ready' ? mergeClose(root, phase) : null;
  const status = fresh ? (merge === 'closed' ? 'done' : clean(record.status)) : 'running';
  const limit = running ? laneLimit(lane, sessionId, now) : { limitAt: null };
  return {
    key: clean(lane.key),
    job: lane.job,
    // the lane's slot (1, 2, …); 0 for v0.3's lane in the main checkout
    slot: Number.isInteger(lane.slot) && lane.slot >= 0 ? lane.slot : 0,
    phase,
    step: phase === null ? null : nextStep(progress),
    done: progress.done,
    notes: Object.fromEntries(Object.entries(progress.notes).map(([k, v]) => [k, shown(v)])),
    status,
    reason: !fresh ? '' : leads(config) ? withoutCommands(shown(record.reason || '')) : shown(record.reason || ''),
    sessionId,
    mode: lane.mode === 'full' ? 'full' : 'safe',
    launchedAt: lane.launchedAt || null,
    elapsedMs: Number.isFinite(launched) ? Math.max(0, now.getTime() - launched) : null,
    transcript: t.transcript,
    lastAt: Number.isFinite(lastMs) ? new Date(lastMs).toISOString() : null,
    // v0.13.2: a session that waits for the usage limit says nothing, and nobody wakes it
    quiet: live?.state === 'silent' && !limit.limitAt && !t.agents.some((a) => a.state === 'running'),
    busy: status === 'running' ? longCall(live, nowMs) : null,
    wake,
    agents: t.agents.map(shownAgent),
    push: phase === null ? null : pushOf(root, phase),
    plans: phase === null ? null : plansOf(dir, phase),
    ci: ciRounds(progress, config),
    // the supervisor holds the lane until full mode is back (holdDowngradedLane): it waits for the owner
    held: lane.notified?.downgraded ? 'fullMode' : null,
    // v0.9.2: built and merged into the main branch, its close still owed (closeOwed): never «being merged»
    closeOwed: merge === 'owed',
    // Stage 4: the supervisor stopped this lane alone (L1's haltLane); the other lanes go on
    halted: isObj(lane.halted) || lane.halted === true ? { at: idText(lane.halted?.at) || null } : null,
    // #8: the lane's session waits for the account's usage limit to reset (lib/supervisor.mjs limitStep): HH:MM at this
    // machine's clock while the reset is ahead, else null. #35: only while the supervisor that waits runs (a start
    // relaunches a session the stop ended). v0.13.2: limitBlind when that time is only the next try's (limitOf)
    ...limit,
    // #55: a command of the lane's session stands at a permission prompt (lib/supervisor.mjs permissionStep): { since, what:
    // the command, '' when unknown, stands: turbo can do no more by itself }; null without one
    prompt: running && status === 'running' ? promptOf(lane) : null,
    // spec §8: an attended phase's sitting (sittingOf): lastAt and agents above are its session's; null for a lane not
    // attended
    sitting: own ? own.sitting : null,
    // Stage 6 B4: a build phase (lane.path build, or its run/build-p<N>.json): its step, slices and counts; else null
    build: withOver(buildOf(root, lane, { home, now, cache, used }), buildOver(root, lane, status)),
  };
}

// v0.8.1: why a build no longer runs, or null while it may: the lane record says the phase is closed (done), built
// and handed to the merge (ready) or failed; or the record of its runner (locks/build-run-p<N>.json) is there and
// its process is gone or silent (dead: a crash, a restart of the machine). Seen live: «Сборка: закрываю фазу» for
// days under a lane whose build had ended. status: the lane record's status as the lane view reads it.
// v0.9.2: 'merged' — built, merged into the main branch, its close still owed (closeOwed below).
const BUILD_OVER = new Set(['done', 'ready', 'failed']);
export function buildOver(root, lane, status) {
  if (status === 'ready') {
    const m = mergeClose(root, lane?.phase);
    if (m) return m === 'owed' ? 'merged' : 'done';
  }
  if (BUILD_OVER.has(status)) return status;
  if (lane?.path !== 'build' || lane?.phase == null) return null;
  const rec = runnerOf(root, String(lane.phase));
  return rec && !runnerAlive(rec) ? 'dead' : null;
}
// #35: a build that is over waits for no usage limit: its process is gone (turbo-run stop twice, a crash), and the
// build resumed later drops the waits of the run before (lib/build.mjs resumeState)
export const withOver = (build, over) => {
  if (!build || !over) return build ? { ...build, over } : build;
  const { untested, base, ...rest } = build;
  return { ...rest, over, limitAt: null };
};
// v0.9.2: the phase is merged into the main branch and its close (GSD's phase.complete) is still owed. The lane record
// stays `ready` meanwhile, so only the merge record (lib/merge.mjs mergeFile: run/p<N>-merge.json; read here without
// importing the merge step) tells it from a lane that waits for its merge. Seen live: a project's phase 37, merged
// 2026-11-13, GSD refused the close, and status and the pane said «ждёт слияния и закрытия» for days.
// -> 'owed' | 'closed' (merged, and closed by turbo or by hand: GSD ticked the phase in ROADMAP.md, which the merge
// record never learns) | null (not merged)
export function mergeClose(root, phase) {
  if (!root || phase == null) return null;
  const mr = readJson(path.join(runDir(root), `p${phase}-merge.json`), null);
  if (!mr?.mergeSha) return null;
  return mr.completed || roadmapTicked(root, phase) ? 'closed' : 'owed';
}
export const closeOwed = (root, phase) => mergeClose(root, phase) === 'owed';
function roadmapTicked(root, phase) {
  let text = '';
  try {
    text = fs.readFileSync(path.join(root, '.planning', 'ROADMAP.md'), 'utf8');
  } catch {
    return false;
  }
  const id = String(phase).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\s*[-*]\\s+\\[[xX]\\]\\s+\\*{0,2}Phase\\s+${id}(?![\\d.])`, 'm').test(text);
}
// The lane record's status as the supervisor and the view read it: only a record written since this lane's launch.
export function laneRecordStatus(root, lane) {
  const record = readLaneStatus(root, recordKey(lane));
  return record && lane?.launchedAt && Date.parse(record.at) >= Date.parse(lane.launchedAt) ? clean(record.status) : 'running';
}

// Stage 6 B4 (spec §6.7): a build phase's step, its slices at work (id, state, card, last action and time from the
// session's transcript) and its counts, from run/build-p<N>.json; null for a lane that is no build (no path: 'build'
// and no state file). session: the current step's session when the step is not build.
const SLICE_SHOWN = new Set(['dispatched', 'running', 'owner', 'failed', 'blocked']);
export function buildOf(root, lane, { home, now = new Date(), cache = {}, used = {} } = {}) {
  if ((lane?.job ?? 'phase') !== 'phase' || lane?.phase == null) return null;
  const file = buildStateFile(runDir(root), String(lane.phase));
  if (lane.path !== 'build' && !fs.existsSync(file)) return null;
  const state = readJson(file, null);
  const dir = laneCwd(root, lane);
  // the last entries of a session's transcript: its last action and time, its first time
  const snapOf = (transcript, cwd) => {
    if (typeof transcript !== 'string' || !transcript) return null;
    const key = `slice:${transcript}`;
    try {
      const snap = agentSnapshot(transcript, cwd, cache[key]);
      used[key] = snap;
      const first = Date.parse(snap.firstAt);
      return {
        action: isObj(snap.action) ? { tool: textOrNull(snap.action.tool), detail: textOrNull(snap.action.detail) } : null,
        elapsedMs: Number.isFinite(first) ? Math.max(0, now.getTime() - first) : null,
        lastAt: textOrNull(snap.lastAt),
      };
    } catch {
      return null;
    }
  };
  const slices = isObj(state?.slices) ? state.slices : {};
  const order = [...list(state?.order).filter((id) => slices[id]), ...Object.keys(slices).filter((id) => !list(state?.order).includes(id))];
  const shownSlices = order.filter((id) => SLICE_SHOWN.has(slices[id]?.state)).map((id) => {
    const s = slices[id];
    // #34 (v0.11.9): a running slice marked built (lib/build.mjs stepBuild: its builder finished, it waits for its
    // merge) is built: no action from its ended session's transcript, the time since it was built. A running slice
    // with no mark reads as before, also with no live pid (its session waits out the usage limit: not built)
    const built = s.state === 'running' && typeof s.built === 'string' && s.built !== '';
    // a slice only dispatched waits for a seat: its builder has no session yet, and the last record is the one before it
    const live = !built && s.state === 'running';
    const last = list(s.sessions).at(-1);
    const snap = live ? snapOf(last?.transcript, s.worktree || dir) : null;
    // (#69; v0.13.10: only the log told of a builder's second start) what the builder before this one was ended for
    const after = live && typeof last?.after === 'string' ? clean(last.after) : null;
    const builtMs = built ? Date.parse(s.built) : NaN;
    const elapsedMs = built ? (Number.isFinite(builtMs) ? Math.max(0, now.getTime() - builtMs) : null) : snap?.elapsedMs ?? null;
    return { id: clean(id), state: s.state, ...(built ? { built: true } : {}), question: s.state === 'owner' && typeof s.question === 'string' ? clean(s.question) : null, action: snap?.action ?? null, elapsedMs, lastAt: snap?.lastAt ?? null, ...(after ? { after } : {}) };
  });
  const step = typeof state?.step === 'string' ? state.step : 'begin';
  const steps = isObj(state?.steps) ? state.steps : {};
  const rec = isObj(steps[step]?.session) ? steps[step].session : null;
  // only a session that runs (its pid is cleared when it ends): a paused or waiting build shows none
  const snap = step !== 'build' && rec?.pid ? snapOf(rec.transcript, rec.cwd || dir) : null;
  // the sessions of later steps that run beside the review's look (lib/build.mjs startBeside), in the steps' order: at
  // work with what it does now, or done with its report waiting for its step. One that waits for a seat or the usage limit,
  // failed or asks is neither: its step is ahead, as ever
  const beside = BUILD_STEPS.filter((s) => s !== step && isObj(steps[s]?.beside)).map((s) => {
    const own = isObj(steps[s].session) ? steps[s].session : null;
    const running = steps[s].beside.ended !== true && Boolean(own?.pid);
    return { step: s, running, done: steps[s].beside.done === true, ...((running && snapOf(own.transcript, own.cwd || dir)) || {}) };
  }).filter((b) => b.running || b.done).map(({ done, ...b }) => b);
  // #01122: the review's fixer at work on the findings (lib/build.mjs stepReview); the fixer of a red retest after
  // them has the same role and step, and its red run kept in the step's record: it repairs tests, not findings
  const fixing = step === 'review' && rec?.role === 'fixer' && !isObj(steps.review?.red) ? 'review' : null;
  // the tests of a red put off, each once (the build queue names a node test twice when its file is known), and how many of
  // them no later part is known to update (v0.13.2, lib/build.mjs offOwners)
  const testNames = (list) => new Set((Array.isArray(list) ? list : []).map((x) => (String(x).includes(' > ') ? String(x).slice(String(x).indexOf(' > ') + 3) : String(x))));
  const off = testNames(state?.pendingRed?.fresh);
  const loose = [...testNames(state?.pendingRed?.unowned)].filter((x) => off.has(x)).length;
  // v0.13.6: what is done about a red while no fixer is at it (lib/build.mjs aloneBeside, fixRed): its tests run again alone, or its
  // fixer waits for the builders to end
  const redNow = !isObj(state?.red) ? null : state.red.runsAlone === 'full' ? 'full' : state.red.runsAlone === true ? 'alone' : !state.red.tries && !state.red.question && shownSlices.some((s) => (s.state === 'dispatched' || s.state === 'running') && !s.built) ? 'waits' : null;
  // #74: the phase base is asked whether the red tests were red before the phase: how far that is
  const asks = state?.baseRun;
  const baseNow = !isObj(asks) ? null : asks.whole === true ? { whole: true } : Number.isInteger(asks.done) && Number.isInteger(asks.of) ? { done: asks.done, of: asks.of } : null;
  const limit = limitOf(state, now);
  // #62: the merges whose tests alone hold the free seats, with the seats the running build has (its settings, #57)
  let untested = [];
  try {
    if (step === 'build' && !limit.limitAt) untested = heldByTests(state, { maxBuilders: state.settings?.build?.max_builders ?? state.maxBuilders });
  } catch { /* a state file of another shape: nothing to say */ }
  return {
    step,
    round: Number.isInteger(state?.round) ? state.round : 0,
    red: Boolean(state?.red),
    ...(redNow ? { redNow } : {}),
    ...(baseNow ? { base: baseNow } : {}),
    redOff: off.size,
    ...(loose ? { redOffLoose: loose } : {}),
    // v0.11.0: a session waits out the account's usage limit (lib/build.mjs waitOutLimit): the latest reset still
    // ahead, HH:MM at this machine's clock, or null
    ...limit,
    hold: isObj(state?.hold) ? { reason: textOrNull(state.hold.reason), at: textOrNull(state.hold.at) } : null,
    merged: Object.values(slices).filter((s) => s?.state === 'merged' || s?.state === 'done-before').length,
    total: Object.keys(slices).length,
    waiting: Object.values(slices).filter((s) => s?.state === 'waiting').length,
    ...(untested.length ? { untested: untested.map(clean) } : {}),
    fixRound: fixRoundOf(step, state, steps),
    // #01122: the phase's steps (phaseSteps) leave out those the build skipped (lib/build.mjs runStep skips a step
    // whose record says so, ahead too); owner: the current step waits for the owner's card (the lane record stays
    // running meanwhile: the build asks with keepRunning), so its step is marked stopped
    skipped: Object.keys(steps).filter((s) => steps[s]?.state === 'skipped').map(clean),
    owner: steps[step]?.state === 'owner',
    slices: shownSlices,
    session: snap ? { role: textOrNull(rec.role), ...(fixing ? { fixing } : {}), ...(rec.after ? { after: clean(rec.after) } : {}), ...snap } : null,
    ...(beside.length ? { beside } : {}),
  };
}

// v0.6.1: the fix round the build's current step is in (0: none): the red tests' fixer tries (build), the review's
// fix rounds (lib/build.mjs stepReview), the security fix, the CI fix rounds (tests).
function fixRoundOf(step, state, steps) {
  const n = (v) => (Number.isInteger(v) && v > 0 ? v : 0);
  const fixing = (rec) => rec?.phase === 'fix' || rec?.phase === 'retest';
  if (step === 'build') return n(state?.red?.tries);
  if (step === 'review') return n(steps.review?.rounds) + (fixing(steps.review) ? 1 : 0);
  if (step === 'security') return fixing(steps.security) ? 1 : 0;
  if (step === 'tests') return n(steps.tests?.ciRounds);
  return 0;
}

// supervisor.json lane.stall (lib/supervisor.mjs checkStall) as the view tells it; null before any stall wake.
function wakeOf(lane) {
  const s = lane.stall;
  if (!isObj(s) || !Number.isInteger(s.count) || s.count < 1) return null;
  const how = s.relaunched === true ? 'restarted' : s.missed === true ? 'tried' : 'woke';
  return { count: s.count, how, told: lane.notified?.stalled === true || s.count >= MAX_STALL_WAKES };
}

function promptOf(lane) {
  const p = standingPrompt(lane);
  return p && { since: p.since, what: shown(p.what ?? ''), stands: p.told === 'stands' };
}

const ownerStopped = (root) => {
  try {
    return Boolean(readOwnerStop(root));
  } catch {
    return false;
  }
};

// Everything turbo-run view shows (spec §4; Stage 4 §8) as one JSON-ready object: supervisor, range, the lanes (each
// with its key, job, slot, step and subagents), the next phase and why it waits, open questions, the last commits. sup
// is supervisor.json (null when absent); running says whether its daemon is alive (the caller owns the heartbeat
// rules). agents false reads no transcript (the notifications' run line). damaged: supervisor.json exists but holds no
// state ({ why, at }, lib/sup-state.mjs readSupervisor): the supervisor is shown damaged, never as never started.
export function buildView({ root, sup, damaged = null, running = false, config = {}, env = process.env, now = new Date(), commits = recentCommits, agents = true }) {
  const home = claudeHome(env);
  const stall = stallMs(config);
  const cacheFile = path.join(runDir(root), CACHE_FILE);
  const cache = agents ? loadCache(cacheFile) : {};
  const used = {};
  const attended = attendedOrNone(root);
  const open = openQuestions(root);
  // an attended phase's questions are the sitting's: asked in the owner's session, back here after attend N --done; its
  // lane counts them (a sitting paused or cut off still has them)
  const hidden = {};
  for (const q of open) if (attended.includes(clean(q.phase))) hidden[clean(q.phase)] = (hidden[clean(q.phase)] ?? 0) + 1;
  const lanes = viewLanes(sup, root).map((lane) => laneView({ root, lane, home, now, stall, cache, used, config, attended, hidden, agents, running }));
  if (agents) saveCache(cacheFile, used, cache);
  const ahead = aheadNow(root);
  return {
    v: 1,
    at: now.toISOString(),
    // stoppedByOwner (Gap 1): turbo-run stop's mark stands; the turbo-view mod then opens the pane only for a question
    supervisor: damaged && !sup ? { running: false, pid: null, finished: false, halted: false, failingSince: null, updatedAt: null, damaged: { why: String(damaged.why ?? ''), at: damaged.at ?? null }, ...(ownerStopped(root) ? { stoppedByOwner: true } : {}) } : sup ? { running: Boolean(running), pid: running ? sup.pid ?? null : null, finished: Boolean(sup.finished), halted: Boolean(sup.halted), failingSince: sup.failingSince || null, updatedAt: sup.updatedAt || null, ...(!running && ownerStopped(root) ? { stoppedByOwner: true } : {}) } : null,
    range: sup?.range ? { from: sup.range.from ?? null, to: sup.range.to ?? null } : null,
    lanes,
    // Stage 4: the next phase and why it waits, as the scheduler wrote it (null: none, or checkout mode)
    next: running ? shownNext(sup) : null,
    // prep.slice_ahead: the phase whose work plan is made while another is checked: { phase, asked }
    ...(ahead ? { ahead: { phase: idText(ahead.phase), asked: ahead.asked } } : {}),
    // the run's unfinished phases as the supervisor last read them (supervisor.json remaining): the chain of the last one
    // ends with the end of the run, also without a range; null from a supervisor that never wrote them
    remaining: Array.isArray(sup?.remaining) ? sup.remaining.map(idText).filter(Boolean) : null,
    questions: open.filter((q) => !attended.includes(clean(q.phase))),
    commits: commits(root),
    // phases the owner runs in their own session (turbo-run attend, S4): no lane runs meanwhile
    attended,
    // v0.4.0: sleep mode (turbo-run away --set; null: the owner is here) and the answers turbo took itself since the owner
    // last came back (turbo-run back), newest first, at most AUTO_SHOWN
    ...awayView(root),
    // what the turbo-view mod (S3) reads from the owner's config: the language it draws in and how often it reads;
    // and the owner's time zone (minutes east of UTC), so its toasts tell the local time whatever zone the mod runs in
    // lead (v0.13.0): Claude leads the project: the pane's words name no command
    ui: { lang: config?.lang === 'ru' ? 'ru' : 'en', ...(leads(config) ? { lead: true } : {}), refreshSeconds: viewRefreshSeconds(config), utcOffsetMinutes: -now.getTimezoneOffset() },
  };
}

const AUTO_SHOWN = 5;
function awayView(root) {
  const away = readAway(root);
  const auto = autoAnswers(root, { after: away.ackAt }).slice(0, AUTO_SHOWN).map((a) => ({ phase: a.phase, id: a.id, question: shown(a.question), option: shown(a.option), at: a.at, undo: a.undo }));
  return { away: away.since ? { since: away.since } : null, autoAnswered: auto };
}

// The words turbo-run view and status --watch speak: the turbo-view pane's (mod/hooks/view-model.mjs, which the mod
// carries on its own since it is installed apart from turbo-run), in the config's language. test/view.test.mjs holds
// WORDS and TEXT equal to the pane's, function by function, and the text equal to the pane's lines.
export const WORDS = {
  en: {
    step: { freshness: 'freshness check', discuss: 'discussion', prologue: 'planning prep', plan: 'planning', 'gates-off': 'execution prep', execute: 'running plans', restore: 'restoring settings', fanout: 'quality checks', fix: 'fixes', 'final-gate': 'final check', uat: 'acceptance', close: 'wrap-up', integrate: 'merge into main', ci: 'CI check' },
    // Stage 6 B4: a build phase's steps (lib/build.mjs BUILD_STEPS) and its slices' states (lib/build-queue.mjs SLICE_STATES)
    buildStep: { begin: 'starting the build', discuss: 'discussing the phase', research: 'researching', slice: 'cutting the work into slices', build: 'building slices', review: 'reviewing the code', verify: 'checking the phase goals', security: 'checking security', uat: 'checking it works', tests: 'running all tests', close: 'closing the phase' },
    // #01122: the same steps as nouns, for the phase's steps and what comes next (buildStep is what the build does now)
    buildNoun: { begin: 'start', discuss: 'discussion', research: 'research', slice: 'work plan', build: 'building slices', review: 'code review', verify: 'goal check', security: 'security check', uat: 'acceptance', tests: 'all tests', close: 'merge and close' },
    // v0.13.2: what a build failed in, before its reason, which is turbo's own and technical (whyOf)
    buildFailed: { begin: 'the build could not start', discuss: 'the discussion of the phase did not come out', research: 'the research did not come out', slice: 'no work plan came out', build: 'a part of the work could not be built', review: 'the code review did not come through', verify: 'the check against the goals did not pass', security: 'the security check did not pass', uat: 'the check of the finished work did not pass', tests: 'the tests did not pass', close: 'the merge and the close of the phase did not work' },
    buildStopped: 'stopped at the step',
    sliceState: { waiting: 'waits', dispatched: 'starting', running: 'building', merged: 'merged', owner: 'waits for you', failed: 'failed', blocked: 'blocked', 'done-before': 'done before' },
    agent: { 'gsd-executor': 'Executor', 'gsd-verifier': 'Verifier', 'gsd-code-reviewer': 'Reviewer', 'gsd-code-fixer': 'Fixer', 'gsd-planner': 'Planner', 'gsd-plan-checker': 'Plan checker', 'gsd-phase-researcher': 'Researcher', 'gsd-security-auditor': 'Security auditor', 'gsd-nyquist-auditor': 'Test auditor', 'gsd-integration-checker': 'Integration checker', 'gsd-debugger': 'Debugger', 'turbo-uat': 'Acceptance tester', 'general-purpose': 'Helper', Explore: 'Scout' },
  },
  ru: {
    step: { freshness: 'проверка актуальности', discuss: 'обсуждение', prologue: 'подготовка к планированию', plan: 'планирование', 'gates-off': 'подготовка к выполнению', execute: 'выполняются планы', restore: 'восстановление настроек', fanout: 'проверки качества', fix: 'исправления', 'final-gate': 'финальная проверка', uat: 'приёмка', close: 'завершение', integrate: 'слияние с основной веткой', ci: 'проверка CI' },
    buildStep: { begin: 'запускаю сборку', discuss: 'обсуждаю фазу', research: 'исследую', slice: 'режу работу на куски', build: 'собираю куски', review: 'ревью кода', verify: 'сверяю с целями фазы', security: 'проверяю безопасность', uat: 'проверяю, что работает', tests: 'гоняю все тесты', close: 'закрываю фазу' },
    buildNoun: { begin: 'начало', discuss: 'обсуждение', research: 'разведка', slice: 'план работ', build: 'сборка кусков', review: 'ревью кода', verify: 'сверка с целями', security: 'проверка защиты', uat: 'приёмка', tests: 'все тесты', close: 'слияние и закрытие' },
    buildFailed: { begin: 'сборка не смогла начаться', discuss: 'обсуждение фазы не получилось', research: 'разведка не получилась', slice: 'план работ не получился', build: 'часть работы не удалось собрать', review: 'ревью кода не прошло до конца', verify: 'сверка с целями не прошла', security: 'проверка защиты не прошла', uat: 'проверка готовой работы не прошла', tests: 'тесты не прошли', close: 'слить и закрыть фазу не получилось' },
    buildStopped: 'остановлена на шаге',
    sliceState: { waiting: 'ждёт', dispatched: 'запускается', running: 'собирается', merged: 'слит', owner: 'ждёт вас', failed: 'не получился', blocked: 'заблокирован', 'done-before': 'был готов' },
    // all masculine, so «… молчит» and «… закончил» agree with each
    agent: { 'gsd-executor': 'Исполнитель', 'gsd-verifier': 'Проверяющий', 'gsd-code-reviewer': 'Ревьюер', 'gsd-code-fixer': 'Исправляющий', 'gsd-planner': 'Планировщик', 'gsd-plan-checker': 'Контролёр плана', 'gsd-phase-researcher': 'Исследователь', 'gsd-security-auditor': 'Аудитор безопасности', 'gsd-nyquist-auditor': 'Аудитор тестов', 'gsd-integration-checker': 'Контролёр связей', 'gsd-debugger': 'Отладчик', 'turbo-uat': 'Приёмщик', 'general-purpose': 'Помощник', Explore: 'Разведчик' },
  },
};

const ruPlural = (n, one, few, many) => {
  const a = n % 10;
  const b = n % 100;
  return a === 1 && b !== 11 ? one : a >= 2 && a <= 4 && (b < 12 || b > 14) ? few : many;
};
// Phase ids as words: `phase 34`, `phases 33, 34` (one and many name the word in the case the phrase needs).
const ids = (l) => [].concat(l ?? []).map(String);
const idList = (l, one, many) => (ids(l).length > 1 ? `${many} ${ids(l).join(', ')}` : `${one} ${ids(l)[0] ?? ''}`.trim());

// v0.13.2: what a wait for the account waits for, and when it ends. blind: Claude Code named no reset turbo could read, so the
// time is only the next try's (lib/headless.mjs limitWait), or 'auth' | 'payment': no usage limit at all (accountStop).
// #68: or 'network': the API could not be reached, since when (networkStop); outage { n, of }: from the second one on with no progress
// between them, at: when the session goes on.
const LIMIT_WAIT = {
  en: (at, blind, since, outage) => (blind === 'network' && outage
    ? `waits for the network: the connection to the API broke off, outage ${outage.n} of ${outage.of} with no progress between them (goes on by itself about ${at}; at once`
    : blind === 'network'
    ? `waits for the network: the API cannot be reached${since ? ` since ${since}` : ''} (goes on by itself once it can, tried again about ${at} at the latest; back already`
    : blind === 'auth' || blind === 'payment'
    ? `${blind === 'auth' ? 'waits for your login: Claude Code is signed out, run /login' : 'waits for your account: its payment or credit has to be settled'} (it tries again about ${at}, then every hour; done already`
    : `waits for the account's usage limit to reset (${blind ? `turbo could not read when: it tries again about ${at}, then every hour` : `about ${at}`}; renewed sooner`),
  ru: (at, blind, since, outage) => (blind === 'network' && outage
    ? `ждёт сеть: связь с API оборвалась, обрыв ${outage.n} из ${outage.of} без продвижения между ними (продолжит сам около ${at}; чтобы сразу`
    : blind === 'network'
    ? `ждёт сеть: API недоступен${since ? ` с ${since}` : ''} (продолжит сам, как только связь появится, и не позже ${at} попробует снова; если она уже есть`
    : blind === 'auth' || blind === 'payment'
    ? `${blind === 'auth' ? 'ждёт входа: Claude Code вышел из аккаунта, выполните /login' : 'ждёт аккаунт: нужно уладить вопрос с оплатой или пополнить счёт'} (пробует снова около ${at}, дальше каждый час; если уже сделано`
    : `ждёт сброса лимита подписки (${blind ? `когда именно, turbo прочитать не смог: пробует снова около ${at}, дальше каждый час` : `около ${at}`}; если его обновили раньше`),
};
export const TEXT = {
  en: {
    ...WORDS.en,
    allDone: 'all steps done',
    phase: (p) => `Phase ${p}`,
    phaseOnly: (p) => `phase ${p}`,
    plan: (p, task) => `plan ${p}${task ? `, task ${task}` : ''}`,
    plans: (done, total) => `${done} of ${total} plans done`,
    run: 'Run',
    took: (d) => `took ${d}`,
    // a stopped phase names its step as a noun: `step: plan execution`
    stepAt: { execute: 'plan execution' },
    atStep: (s) => `step: ${s}`,
    stoppedAt: (s) => (s ? `stopped at step: ${s}` : 'stopped'),
    verdict: {
      fine: 'all fine', answer: (n) => `needs your answer (${n})`, ciRed: (asked) => (asked ? 'CI red — needs your answer' : 'CI red — needs your decision'), ciFixing: (n, m) => `CI red — the phase fixes it itself (attempt ${n} of ${m}), nothing needed from you`,
      ciLast: "CI red — the phase's last attempt; if it fails, it will ask you", fullMode: 'waits for you: its final checks need full mode',
      needsOwner: (asked) => (asked ? 'stopped — waits for your answer' : 'stopped — waits for your decision'), failed: 'stopped by a failure',
      // a lane waits for the owner while another lane runs: the run has not stopped
      ownerOthersRun: (asked, phases) => ((p) => `going on — ${p.length > 1 ? `phases ${p.join(', ')} wait` : `phase ${p[0] ?? ''} waits`} for your ${asked ? 'answer' : 'decision'}`)([].concat(phases ?? [])),
      // a silent lane says what turbo did about it (lane.wake): it wakes the session, woke, restarted or could not wake it
  // before, or gave up
      quiet: (d) => `silent${d ? ` for ${d}` : ''} — turbo is waking the session`, quietAgain: (d, how) => `silent${d ? ` for ${d}` : ''} — ${how === 'restarted' ? 'restarted the session' : how === 'tried' ? 'could not wake the session' : 'woke the session'}, waking it again`,
      // #55: a command at a permission prompt (lane.prompt): turbo wakes the session itself, or can do no more
      permission: 'a command waits for a permission nobody can see — turbo wakes the session itself', permissionStands: 'a command waits for a permission nobody can see — the session stands still',
      quietTold: (d) => `silent${d ? ` for ${d}` : ''} — waking the session did not help: needs you`, quietHelper: (who, d, more) => `running, but ⚠️ ${who} silent${d ? ` for ${d}` : ''}${more ? ` (and ${more} more)` : ''}`,
      paused: 'paused: needs a fresh context', done: 'done', halted: 'supervisor stopped', failing: (at) => `supervisor failing${at ? ` since ${at}` : ''}`,
      attended: (p) => `phase ${p} is running in your session`, supStopped: 'supervisor not running', finished: 'all phases done', never: 'supervisor never started',
      // Stage 4: a lane the supervisor stopped alone; a lane whose turn ended and that is merged into main
      laneHalted: 'a lane stopped — the other lanes go on', merging: 'done — being merged into the main branch', closeOwed: 'merged into the main branch — the phase still has to be closed',
      // supervisor.json exists but holds no state (lib/sup-state.mjs): never «never started»
      damaged: 'supervisor state damaged (likely a machine crash) — run turbo-run start, it rebuilds the lanes',
    },
    reason: 'Reason',
    life: (d) => `last activity ${d} ago`,
    doing: { edit: (x) => `editing ${x}`, write: (x) => `writing ${x}`, read: (x) => `reading ${x}`, search: 'searching the code', files: 'looking for files', tests: 'running tests', commit: 'committing', command: (x) => `running a command: ${x}`, helper: 'started a helper', skill: 'using a skill', web: 'searching the web', todo: 'updating its to-do list', message: 'messaging a helper', browser: 'using the browser', working: 'working', asks: 'waits for your answer in the session' },
    state: { completed: 'done', stopped: 'stopped', failed: 'failed' },
    idle: (d) => `silent${d ? ` for ${d}` : ''}`,
    quietAgent: (who, d) => `⚠️ ${who} silent${d ? ` for ${d}` : ''}`,
    // a command in flight within its timeout: busy, never silent (lib/liveness.mjs)
    busy: (d) => `a long command is running${d ? ` · ${d}` : ''}`,
    // Stage 6 B4: a build phase's slices (buildRows); v0.6.1: one build line with the step and the fix round
    buildHead: (step) => `Build: ${step}`,
    // v0.8.1: a build that no longer runs is never worded as going on (the lane record, or its runner's dead record)
    buildOver: { done: () => 'Build finished: the phase is closed', ready: () => 'Build finished: the phase is built and waits for its merge and close', merged: () => 'Build finished: the phase is merged into the main branch and waits for its close', failed: (step) => `Build stopped by a failure at: ${step}`, dead: (step) => `Build is not running: it stopped at: ${step}` },
    slicesHead: (m, n) => `slices ${m} of ${n} merged`,
    slicesBuilding: (k) => `${k} building`,
    // #34 (v0.11.9): slices whose builder finished and whose merge waits, counted apart from the ones still building;
    // such a slice's row, and why its merge waits when the phase tests are red
    slicesBuilt: (k) => `${k} built, waiting to merge`,
    sliceBuilt: 'built, waits for its merge',
    sliceBuiltRed: 'the phase tests are red',
    slicesWaiting: (k) => `${k} waiting`,
    // #62: seats are free and slices are ready, and no builder starts: a merge is being tested
    slicesUntested: (ids) => `no new one starts until the tests after ${ids} are done`,
    slicesYours: (k) => `${k} ${k === 1 ? 'waits' : 'wait'} for you`,
    slicesRed: 'tests red, fixing',
    slicesRedNow: { alone: 'tests red, running them again alone', full: 'tests red but green alone, running all tests once more', waits: 'tests red, the fix waits for the slices being built' },
    // #74 (v0.13.13): the phase base is asked whether the red tests were red before the phase (lib/build.mjs askBase)
    slicesBase: (b) => `tests red, checking whether they were red before the phase (${b.whole ? 'all tests run on the code from before it' : `${b.done} of ${b.of} test files checked`})`,
    // v0.8.1: a red put off (tests a later part of the work updates): said, so a build that goes on with red tests is no surprise
    // (loose, v0.13.2: how many of them no later part is known to update; the words promised that for all of them)
    slicesRedOff: (n, loose = 0) => [n - loose ? `${n - loose} test${n - loose === 1 ? '' : 's'} red on purpose until a later part updates ${n - loose === 1 ? 'it' : 'them'}` : '', loose ? `${loose} red test${loose === 1 ? '' : 's'} put off until the later parts are built` : ''].filter(Boolean).join(', '),
    // #35: and the owner's command for a limit renewed before that time (lib/limit-reset.mjs)
    slicesLimit: (at, blind, since, outage) => `${LIMIT_WAIT.en(at, blind, since, outage)}: turbo-run limit-reset)`,
    // #55: with the command that asks, when the transcripts show it
    permission: (what, d) => `a command ${d ? `has waited ${d}` : 'waits'} for a permission nobody can see${what ? `: ${what}` : ''}`,
    // prep.slice_ahead: the plans of the next phase written while this one is checked (view.ahead)
    planAhead: (p, asked) => `Phase ${p}: its work plan is already being made${asked ? ' — it waits for your answer' : ''}`,
    gapRound: (k) => `gap round ${k}`,
    fixRound: (k) => `fix round ${k}`,
    // #01122: a build step's session (buildRows' Now row): its age, never read as the time of the action beside it
    sessionRuns: (d) => `session running ${d}`,
    // #69: what the one before it with the same job was ended for (lib/build.mjs endedPid)
    sessionAfter: { limit: 'started anew: the session before it reached its time limit', silence: 'started anew: the session before it had gone silent', stop: 'started anew: the session before it was ended with the build' },
    // (v0.13.10: in the row of a slice, which names no session)
    sliceAfter: (w) => `session ${w}`,
    // #01122 look: one build lane's parts row (buildBlock): its label and the count beside the bar
    partsHead: 'Slices',
    partsCount: (m, n) => `${m} of ${n}`,
    helpersDone: (n, more) => `${n} ${more ? 'more ' : ''}${n === 1 ? 'helper' : 'helpers'} finished`,
    askHead: (n) => `Needs your answer (${n}):`,
    // v0.4.0: sleep mode and the answers turbo took itself (lib/auto-answer.mjs)
    awayOn: 'Away mode — turbo takes the safe questions itself; when you are back: turbo-run back',
    autoHead: (n) => `Accepted automatically while you were away (${n}):`,
    undo: 'undo',
    holds: 'The phase waits for this answer',
    ahead: (running) => (running ? 'you can answer ahead — the phase is not waiting' : 'you can answer ahead'),
    recommended: 'recommended',
    changes: 'Latest changes in this folder (not in the lanes):',
    ago: (d) => `${d} ago`,
    justNow: 'just now',
    days: (n) => `${n}d`,
    // attended: attend stopped the supervisor (checkout mode); attend N --done starts it again
    sup: { running: 'Supervisor running', stopped: 'Supervisor not running', finished: 'Supervisor finished', halted: 'Supervisor stopped', never: 'Supervisor never started', attended: (p) => `Supervisor paused: phase ${p} is running in your session`, damaged: 'Supervisor state damaged' },
    phases: (from, to) => `phases ${from}–${to}`,
    duration: (h, m, s) => (h ? `${h}h ${m}m` : m ? `${m}m` : `${s}s`),
    // v0.3.3: what the phase does now, its steps, what comes next, when the owner is needed, the commits by kind
    nowHead: 'Now',
    now: {
      ciFix: (n, m) => `fixing the red CI — attempt ${n} of ${m}`, ciLast: 'fixing the red CI — the last attempt', ciWait: 'waiting for CI',
      executors: (n) => (n > 1 ? `writing code for ${n} plans at once` : 'writing code for a plan'), helpers: (n) => `${n} ${n === 1 ? 'helper' : 'helpers'} at work`,
      agent: { 'gsd-code-fixer': 'fixing what the review found', 'gsd-debugger': 'looking for the cause of a failure', 'gsd-code-reviewer': 'reviewing the code', 'gsd-security-auditor': 'checking security', 'gsd-nyquist-auditor': 'checking the tests cover the work', 'gsd-integration-checker': 'checking the parts fit together', 'gsd-verifier': 'checking the phase reached its goal', 'turbo-uat': 'acceptance: checking the items itself', 'gsd-planner': 'writing the plans', 'gsd-plan-checker': 'checking the plans', 'gsd-phase-researcher': 'researching how to build the phase' },
      step: { freshness: 'checking the plans are still current', discuss: 'thinking the phase through', prologue: 'preparing the planning', plan: 'planning', 'gates-off': 'preparing to run the plans', execute: 'running the plans', restore: 'restoring settings', fanout: 'starting the quality checks', fix: 'fixing what the checks found', 'final-gate': 'running the final tests', uat: 'acceptance', close: 'wrapping up the phase', integrate: 'merging the phase into the main branch' },
      gapPlan: 'writing plans to close the gaps the checks found',
    },
    // a lane past its planning whose planner works again: it plans the closing of the gaps a check found
    gapPlan: 'planning gap fixes',
    // a phase the owner attends (turbo-run attend N): it runs in their own session, not in its lane
    inSession: 'is running in your session',
    // an attended phase's questions, left out of the view: where they are and how to go on (a sitting paused or cut off)
    sittingAsks: (n, p) => `${n} ${n === 1 ? 'question' : 'questions'} of the phase in your session · go on: /turbo-autonomous attend ${p} · give the phase back: turbo-run attend ${p} --done`,
    stepsHead: 'Phase steps:',
    // the same list while another lane prepares or marks up: another phase is on the screen too
    stepsOf: (p) => `Steps of phase ${p}:`,
    stepNow: (s) => `${s} — now`,
    stepStopped: (s) => `${s} — stopped here`,
    stepBeside: (s) => `${s} — now, beside the review`,
    stepReady: (s) => `${s} — its report is ready`,
    nextHead: 'What comes next:',
    nextPhase: 'next phase',
    runEnd: 'end of the run',
    need: {
      none: 'Nothing needed from you now', held: 'Needed from you: answer the question above — the phase waits for it', ahead: (n) => `You can answer ${n === 1 ? 'the question' : `the ${n} questions`} above ahead`,
      decide: 'Needed from you: the phase waits for your decision — the reason is above', failed: 'Needed from you: the phase stopped by a failure and will not go on by itself', fullMode: 'Needed from you: its final checks need full mode',
      ciLast: 'If the last CI attempt fails, the phase will ask you',
      halted: 'Needed from you: a stopped lane waits for you to resume it',
      down: 'Needed from you: the run stands still and does not go on by itself — start it again: /turbo-autonomous', failing: 'Needed from you: the supervisor cannot go on — see why: /turbo-autonomous status',
      permission: (id) => `Needed from you: a command waits for your permission — to answer: claude attach ${id}`,
      stalled: (id) => `Needed from you: the phase stays silent after turbo woke it — to look inside: claude attach ${id}`,
      // an attended phase: its session asks the owner now, or its questions wait there
      inSession: (asking, n) => (asking ? 'Your session waits for your answer' : `The phase's questions (${n}) wait for you in your session`),
    },
    kind: {
      feat: (n) => `${n} new ${n === 1 ? 'feature' : 'features'}`, fix: (n) => `${n} ${n === 1 ? 'fix' : 'fixes'}`, refactor: (n) => `${n} ${n === 1 ? 'code rework' : 'code reworks'}`,
      test: (n) => `${n} test ${n === 1 ? 'change' : 'changes'}`, docs: (n) => `${n} docs ${n === 1 ? 'change' : 'changes'}`, other: (n) => `${n} other ${n === 1 ? 'change' : 'changes'}`,
    },
    lastAgo: (ago) => `latest ${ago}`,
    // Stage 4: several lanes (spec §8): a lane's slot, what a prep or annotate lane does, the summary line, why the next
    // phase waits (supervisor.json next: its why, the phases it waits for, a shared resource by name)
    lane: (k) => `lane ${k}`,
    // reconcile R12: the annotate job's questions (pseudo-phase annotate)
    markup: 'lane markup',
    stoppedLane: 'stopped — the other lanes go on',
    laneHead: (k) => `Lane ${k}`,
    lanesCount: (n) => `${n} ${n === 1 ? 'lane' : 'lanes'}`,
    questionsCount: (n) => `${n} ${n === 1 ? 'question' : 'questions'}`,
    job: { prep: (s) => `getting ready ahead: ${s}`, annotate: 'working out which phases can run together' },
    gate: { 'prod-deploy': 'the deploy', 'owner-live': 'your live check', 'owner-signature': 'your signature', 'packaged-build': 'the packaged build' },
    waits: {
      deps: (p, l) => `next: phase ${p} waits for ${idList(l, 'phase', 'phases')}`,
      areas: (p, l) => `next: phase ${p} waits for ${idList(l, 'phase', 'phases')} — they change the same files`,
      gates: (p, l, g) => (ids(l).length ? `next: phase ${p} waits for ${idList(l, 'phase', 'phases')} — both need ${g}` : `next: phase ${p} waits its turn for ${g}`),
      slots: (p) => `next: phase ${p} waits for a free lane`,
      annotation: (p) => `next: phase ${p} waits until turbo knows which phases can run together`,
      merge: (p, l) => `next: phase ${p} waits for ${idList(l, 'phase', 'phases')} to be merged`,
    },
  },
  ru: {
    ...WORDS.ru,
    allDone: 'все шаги пройдены',
    phase: (p) => `Фаза ${p}`,
    phaseOnly: (p) => `фаза ${p}`,
    plan: (p, task) => `план ${p}${task ? `, задача ${task}` : ''}`,
    plans: (done, total) => `${done} из ${total} планов готово`,
    run: 'Прогон',
    took: (d) => `заняла ${d}`,
    stepAt: { execute: 'выполнение планов' },
    atStep: (s) => `шаг: ${s}`,
    stoppedAt: (s) => (s ? `остановлена на шаге: ${s}` : 'остановлена'),
    verdict: {
      fine: 'всё в порядке', answer: (n) => `нужен ваш ответ (${n})`, ciRed: (asked) => (asked ? 'CI красный — нужен ваш ответ' : 'CI красный — нужно ваше решение'), ciFixing: (n, m) => `CI красный — фаза чинит сама (попытка ${n} из ${m}), от вас ничего не нужно`,
      ciLast: 'CI красный — последняя попытка фазы; если не выйдет, она спросит вас', fullMode: 'ждёт вас: для финальных проверок нужен полный режим',
      needsOwner: (asked) => (asked ? 'остановилась — ждёт вашего ответа' : 'остановилась — ждёт вашего решения'), failed: 'остановилась из-за сбоя',
      ownerOthersRun: (asked, phases) => ((p) => `идёт — ${p.length > 1 ? `фазы ${p.join(', ')} ждут` : `фаза ${p[0] ?? ''} ждёт`} вашего ${asked ? 'ответа' : 'решения'}`)([].concat(phases ?? [])),
      quiet: (d) => `тишина${d ? ` ${d}` : ''} — turbo будит сессию`, quietAgain: (d, how) => `тишина${d ? ` ${d}` : ''} — ${how === 'restarted' ? 'перезапустил сессию' : how === 'tried' ? 'не смог разбудить сессию' : 'разбудил сессию'}, будит ещё раз`,
      permission: 'команда ждёт разрешения, которого никто не видит — turbo сам разбудит сессию', permissionStands: 'команда ждёт разрешения, которого никто не видит — сессия стоит',
      quietTold: (d) => `тишина${d ? ` ${d}` : ''} — разбудить сессию не вышло: нужны вы`, quietHelper: (who, d, more) => `идёт, но ⚠️ ${who} молчит${d ? ` ${d}` : ''}${more ? ` (и ещё ${more})` : ''}`,
      paused: 'на паузе: нужен новый контекст', done: 'готова', halted: 'супервизор остановился', failing: (at) => `супервизор сбоит${at ? ` с ${at}` : ''}`,
      attended: (p) => `фаза ${p} идёт у вас в этой сессии`, supStopped: 'супервизор не работает', finished: 'все фазы готовы', never: 'супервизор не запускался',
      laneHalted: 'полоса остановилась — остальные идут дальше', merging: 'готова — вливается в основную ветку', closeOwed: 'влита в основную ветку — осталось закрыть фазу',
      damaged: 'состояние супервизора повреждено (вероятно, сбой машины) — запустите turbo-run start, он восстановит полосы',
    },
    reason: 'Причина',
    life: (d) => `последнее действие ${d} назад`,
    doing: { edit: (x) => `правит ${x}`, write: (x) => `создаёт ${x}`, read: (x) => `читает ${x}`, search: 'ищет в коде', files: 'ищет файлы', tests: 'запустил тесты', commit: 'делает коммит', command: (x) => `выполняет команду: ${x}`, helper: 'запустил помощника', skill: 'запустил навык', web: 'ищет в интернете', todo: 'обновляет список дел', message: 'пишет помощнику', browser: 'работает в браузере', working: 'работает', asks: 'ждёт вашего ответа в сессии' },
    state: { completed: 'готов', stopped: 'остановлен', failed: 'сбой' },
    idle: (d) => `тишина${d ? ` ${d}` : ''}`,
    quietAgent: (who, d) => `⚠️ ${who} молчит${d ? ` ${d}` : ''}`,
    busy: (d) => `идёт долгая команда${d ? ` · ${d}` : ''}`,
    buildHead: (step) => `Сборка: ${step}`,
    buildOver: { done: () => 'Сборка закончена: фаза закрыта', ready: () => 'Сборка закончена: фаза собрана, ждёт слияния и закрытия', merged: () => 'Сборка закончена: фаза влита в основную ветку, ждёт закрытия', failed: (step) => `Сборка остановлена сбоем на шаге: ${step}`, dead: (step) => `Сборка не идёт: остановилась на шаге: ${step}` },
    slicesHead: (m, n) => `куски: слито ${m} из ${n}`,
    slicesBuilding: (k) => `собираются ${k}`,
    slicesBuilt: (k) => `собраны, ждут слияния ${k}`,
    sliceBuilt: 'собран, ждёт слияния',
    sliceBuiltRed: 'тесты фазы красные',
    slicesWaiting: (k) => `в очереди ${k}`,
    slicesUntested: (ids) => `новые не запускаются, пока не закончатся тесты после ${ids}`,
    slicesYours: (k) => `ждут вас ${k}`,
    slicesRed: 'тесты красные, чиню',
    slicesRedNow: { alone: 'тесты красные, прогоняю их ещё раз отдельно', full: 'тесты красные, а отдельно зелёные, прогоняю все тесты ещё раз', waits: 'тесты красные, починка ждёт, пока соберутся начатые куски' },
    slicesBase: (b) => `тесты красные, проверяю, были ли они красными до фазы (${b.whole ? 'идут все тесты на коде до неё' : `проверено файлов с тестами: ${b.done} из ${b.of}`})`,
    slicesRedOff: (n, loose = 0) => [n - loose ? `красных по плану тестов: ${n - loose} (их обновит одна из следующих частей)` : '', loose ? `красных тестов отложено: ${loose} (до сборки следующих частей)` : ''].filter(Boolean).join(', '),
    slicesLimit: (at, blind, since, outage) => `${LIMIT_WAIT.ru(at, blind, since, outage)}: turbo-run limit-reset)`,
    permission: (what, d) => `команда ждёт разрешения, которого никто не видит${d ? `, уже ${d}` : ''}${what ? `: ${what}` : ''}`,
    planAhead: (p, asked) => `Фаза ${p}: план работ уже составляется заранее${asked ? ' — ждёт вашего ответа' : ''}`,
    gapRound: (k) => `круг доработки ${k}`,
    fixRound: (k) => `круг исправлений ${k}`,
    sessionRuns: (d) => `сессия идёт ${d}`,
    sessionAfter: { limit: 'начата заново: прошлая сессия упёрлась в свой лимит времени', silence: 'начата заново: прошлая сессия замолчала', stop: 'начата заново: прошлую остановили вместе со сборкой' },
    sliceAfter: (w) => `сессия ${w}`,
    partsHead: 'Части',
    partsCount: (m, n) => `${m} из ${n}`,
    helpersDone: (n, more) => `${more ? 'ещё ' : ''}${n} ${ruPlural(n, 'помощник закончил', 'помощника закончили', 'помощников закончили')}`,
    askHead: (n) => `Нужен ваш ответ (${n}):`,
    awayOn: 'Режим «ушёл» — безопасные вопросы turbo решает сам; когда вернётесь: turbo-run back',
    autoHead: (n) => `Принято автоматически, пока вас не было (${n}):`,
    undo: 'отменить',
    holds: 'Фаза ждёт этот ответ',
    ahead: (running) => (running ? 'можно ответить заранее — фаза не стоит' : 'можно ответить заранее'),
    recommended: 'рекомендуется',
    changes: 'Последние изменения в этой папке (не в полосах):',
    ago: (d) => `${d} назад`,
    justNow: 'только что',
    days: (n) => `${n} дн`,
    sup: { running: 'Супервизор работает', stopped: 'Супервизор не работает', finished: 'Супервизор закончил', halted: 'Супервизор остановился', never: 'Супервизор не запускался', attended: (p) => `Супервизор на паузе: фаза ${p} идёт у вас в сессии`, damaged: 'Состояние супервизора повреждено' },
    phases: (from, to) => `фазы ${from}–${to}`,
    duration: (h, m, s) => (h ? `${h} ч ${m} мин` : m ? `${m} мин` : `${s} с`),
    nowHead: 'Сейчас',
    now: {
      ciFix: (n, m) => `чинит красный CI — попытка ${n} из ${m}`, ciLast: 'чинит красный CI — последняя попытка', ciWait: 'ждёт результат CI',
      executors: (n) => (n > 1 ? `пишет код по ${n} планам сразу` : 'пишет код по плану'), helpers: (n) => `работают помощники: ${n}`,
      agent: { 'gsd-code-fixer': 'исправляет найденное ревью', 'gsd-debugger': 'ищет причину сбоя', 'gsd-code-reviewer': 'идёт ревью кода', 'gsd-security-auditor': 'проверяет безопасность', 'gsd-nyquist-auditor': 'проверяет, хватает ли тестов', 'gsd-integration-checker': 'проверяет, как части работают вместе', 'gsd-verifier': 'проверяет, достигнута ли цель фазы', 'turbo-uat': 'приёмка: проверяет пункты сама', 'gsd-planner': 'пишет планы', 'gsd-plan-checker': 'проверяет планы', 'gsd-phase-researcher': 'изучает, как сделать фазу' },
      step: { freshness: 'проверяет, не устарели ли планы', discuss: 'обдумывает фазу', prologue: 'готовит планирование', plan: 'планирует', 'gates-off': 'готовится выполнять планы', execute: 'выполняет планы', restore: 'возвращает настройки', fanout: 'запускает проверки качества', fix: 'исправляет найденное проверками', 'final-gate': 'гоняет финальные тесты', uat: 'приёмка', close: 'завершает фазу', integrate: 'вливает фазу в основную ветку' },
      gapPlan: 'пишет планы доработок по итогам проверки',
    },
    gapPlan: 'планирование доработок',
    inSession: 'идёт у вас в этой сессии',
    sittingAsks: (n, p) => `${n} ${ruPlural(n, 'вопрос', 'вопроса', 'вопросов')} фазы — в вашей сессии · продолжить: /turbo-autonomous attend ${p} · вернуть фазу: turbo-run attend ${p} --done`,
    stepsHead: 'Шаги фазы:',
    stepsOf: (p) => `Шаги фазы ${p}:`,
    stepNow: (s) => `${s} — сейчас`,
    stepStopped: (s) => `${s} — остановилась здесь`,
    stepBeside: (s) => `${s} — сейчас, вместе с ревью`,
    stepReady: (s) => `${s} — отчёт готов`,
    nextHead: 'Что дальше:',
    nextPhase: 'следующая фаза',
    runEnd: 'конец прогона',
    need: {
      none: 'От вас сейчас ничего не нужно', held: 'Нужны вы: ответить на вопрос выше — фаза ждёт его', ahead: (n) => (n === 1 ? 'На вопрос выше можно ответить заранее' : `На вопросы выше (${n}) можно ответить заранее`),
      decide: 'Нужны вы: фаза ждёт вашего решения — причина выше', failed: 'Нужны вы: фаза остановилась из-за сбоя и сама не продолжит', fullMode: 'Нужны вы: финальным проверкам нужен полный режим',
      ciLast: 'Если последняя попытка починить CI не выйдет, фаза спросит вас',
      halted: 'Нужны вы: остановленная полоса ждёт, что вы её возобновите',
      down: 'Нужны вы: работа стоит и сама не продолжится — запустите её снова: /turbo-autonomous', failing: 'Нужны вы: супервизор не может продолжить — посмотрите почему: /turbo-autonomous status',
      permission: (id) => `Нужны вы: команда ждёт вашего разрешения — ответить: claude attach ${id}`,
      stalled: (id) => `Нужны вы: фаза молчит и после пробуждений — посмотреть: claude attach ${id}`,
      inSession: (asking, n) => (asking ? 'Ваша сессия ждёт вашего ответа' : `Вопросы фазы (${n}) ждут вас в вашей сессии`),
    },
    kind: {
      feat: (n) => `${n} ${ruPlural(n, 'новая возможность', 'новые возможности', 'новых возможностей')}`, fix: (n) => `${n} ${ruPlural(n, 'исправление', 'исправления', 'исправлений')}`, refactor: (n) => `${n} ${ruPlural(n, 'переделка кода', 'переделки кода', 'переделок кода')}`,
      test: (n) => `${n} ${ruPlural(n, 'правка тестов', 'правки тестов', 'правок тестов')}`, docs: (n) => `${n} ${ruPlural(n, 'правка документов', 'правки документов', 'правок документов')}`, other: (n) => `${n} ${ruPlural(n, 'служебное изменение', 'служебных изменения', 'служебных изменений')}`,
    },
    lastAgo: (ago) => `последнее ${ago}`,
    lane: (k) => `полоса ${k}`,
    markup: 'разметка полос',
    stoppedLane: 'остановилась — остальные полосы идут дальше',
    laneHead: (k) => `Полоса ${k}`,
    lanesCount: (n) => `${n} ${ruPlural(n, 'полоса', 'полосы', 'полос')}`,
    questionsCount: (n) => `${n} ${ruPlural(n, 'вопрос', 'вопроса', 'вопросов')}`,
    job: { prep: (s) => `готовится заранее: ${s}`, annotate: 'разбирает, какие фазы могут идти вместе' },
    // the case after «используют» and «очереди на»
    gate: { 'prod-deploy': 'деплой', 'owner-live': 'вашу живую проверку', 'owner-signature': 'вашу подпись', 'packaged-build': 'сборку пакета' },
    waits: {
      deps: (p, l) => `следующая: фаза ${p} ждёт ${idList(l, 'фазу', 'фазы')}`,
      areas: (p, l) => `следующая: фаза ${p} ждёт ${idList(l, 'фазу', 'фазы')} — они меняют одни и те же файлы`,
      gates: (p, l, g) => (ids(l).length ? `следующая: фаза ${p} ждёт ${idList(l, 'фазу', 'фазы')} — обе используют ${g}` : `следующая: фаза ${p} ждёт своей очереди на ${g}`),
      slots: (p) => `следующая: фаза ${p} ждёт свободную полосу`,
      annotation: (p) => `следующая: фаза ${p} ждёт, пока turbo разберёт, какие фазы могут идти вместе`,
      merge: (p, l) => `следующая: фаза ${p} ждёт слияния ${idList(l, 'фазы', 'фаз')}`,
    },
  },
};

const ACTIVE = new Set(['running', 'quiet']);
const list = (v) => (Array.isArray(v) ? v : []);

// One line: whitespace collapsed, at most max code points, ended with … when cut.
function short(text, max = Infinity) {
  const s = clean(text).replace(/\s+/g, ' ').trim();
  const cps = Array.from(s);
  return cps.length > max ? `${cps.slice(0, max - 1).join('')}…` : s;
}

function duration(t, ms) {
  if (!Number.isFinite(ms) || ms < 0) return null;
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  return t.duration(Math.floor(m / 60), m % 60, s);
}
const since = (t, from, to) => duration(t, Date.parse(to) - Date.parse(from));

function agoText(t, from, to) {
  const ms = Date.parse(to) - Date.parse(from);
  if (!Number.isFinite(ms)) return null;
  if (ms < 60000) return t.justNow;
  return t.ago(ms >= 86400000 ? t.days(Math.floor(ms / 86400000)) : duration(t, ms));
}

const laneLimit = (lane, sessionId, now) => (isObj(lane.limit) && sessionId && lane.limit.id === sessionId ? limitOf({ limitWaits: { lane: lane.limit.until }, limitUnread: { lane: lane.limit.kind ?? lane.limit.unread }, limitSince: { lane: lane.limit.from }, limitOutage: { lane: { n: lane.limit.outage, goesOn: lane.limit.goesOn } } }, now) : { limitAt: null });

// The latest wait still ahead: { limitAt }, with limitBlind when turbo could not read the reset (limitUnread names
// the wait: true, or what the account waits for); #68: limitSince, since when the network is waited for, and
// limitOutage { n, of } from the second outage in a row on, whose limitAt is the end of its gap while that is ahead (networkWait)
function limitOf(state, now) {
  const until = Object.entries(isObj(state?.limitWaits) ? state.limitWaits : {}).map(([k, u]) => [Date.parse(u), k]).filter(([ms]) => Number.isFinite(ms) && ms > now.getTime()).sort((a, b) => b[0] - a[0]);
  if (!until.length) return { limitAt: null };
  // v0.13.2: a weekly limit resets days from now: the day before the time then, as lib/watchdog.mjs writes it
  const [ms, key] = until[0];
  const day = (x) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
  const clock = (d) => `${day(d) === day(now) ? '' : `${day(d)} `}${clockText(d.toISOString())}`;
  const blind = state.limitUnread?.[key];
  const since = blind === 'network' ? new Date(state.limitSince?.[key] ?? NaN) : null;
  const { n, goesOn } = (blind === 'network' && state.limitOutage?.[key]) || {};
  const gap = n > 1 ? { limitOutage: { n, of: LIMIT_MAX_WAITS } } : {};
  return { limitAt: clock(new Date(n > 1 && Date.parse(goesOn) > now.getTime() ? goesOn : ms)), ...(blind ? { limitBlind: blind } : {}), ...gap, ...(since && Number.isFinite(+since) ? { limitSince: clock(since) } : {}) };
}

// HH:MM in this machine's zone (the owner's: turbo-run runs there).
function clockText(iso) {
  const d = new Date(Date.parse(iso));
  return Number.isFinite(d.getTime()) ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : null;
}

// The pane's laneReason: without /turbo-phase's `owner question <plan>-t<task>`.
// A reason may join several parts with «; » (a lane that stopped for two questions): each part loses its owner-question id.
const laneReason = (reason) => clean(reason).split(/\s*;\s*/).map((p) => p.replace(/^owner questions?\s+(?:[\w.-]+-t\d+|ask-\d+)\b\s*:?\s*/i, '').trim()).filter(Boolean).join('; ');

// The pane's whyOf: what a failed build failed in, in the owner's words, before its own technical reason.
function whyOf(t, lane) {
  const why = laneReason(lane.reason);
  if (!isObj(lane.build) || lane.status !== 'failed' || /^build refused\b/.test(why)) return why;
  const step = lane.build.step;
  const say = /\bbuild stopped at step\b/.test(why) ? (t.buildNoun[step] ? `${t.buildStopped} «${t.buildNoun[step]}»` : null) : t.buildFailed[step] ?? null;
  return [say, why].filter(Boolean).join(' — ');
}

const stepWord = (t, step) => (step == null ? t.allDone : t.step[step] ?? short(step, 40));
const stepNoun = (t, step) => (step == null ? null : t.stepAt[step] ?? stepWord(t, step));
const agentWord = (t, type) => (type ? t.agent[type] ?? short(type, 40) : t.agent['general-purpose']);
const planWords = (t, x) => (x?.plan ? t.plan(x.plan, x.task) : null);
const plansWords = (t, lane) => (lane?.plans?.total > 0 ? t.plans(lane.plans.done, lane.plans.total) : null);

// The pane's slotOf, laneHeadText, stepText, gateWord, waitsWords and summaryLine (Stage 4 L4).
const slotOf = (lane) => (Number.isInteger(lane?.slot) && lane.slot >= 1 ? lane.slot : null);
const laneHeadText = (t, lane) => (lane.job === 'annotate' ? t.laneHead(slotOf(lane) ?? '–') : `${t.phase(short(lane.phase, 20))}${slotOf(lane) ? ` · ${t.lane(slotOf(lane))}` : ''}`);
// The pane's gapPlanning and attendedLane.
const GAP_PLANNERS = new Set(['gsd-planner', 'gsd-plan-checker']);
const gapPlanning = (lane) => (lane?.job ?? 'phase') === 'phase' && STEPS.indexOf(lane?.step) > STEPS.indexOf('plan')
  && list(lane?.agents).some((a) => ACTIVE.has(a?.state) && GAP_PLANNERS.has(a.type));
// a build phase (Stage 6 B4) by its build step
const buildWord = (t, step) => t.buildStep[step] ?? short(step, 40);
const stepText = (t, lane) => (lane.job === 'annotate' ? t.job.annotate : lane.job === 'prep' ? t.job.prep(stepWord(t, lane.step)) : isObj(lane.build) ? buildWord(t, lane.build.step) : gapPlanning(lane) ? t.gapPlan : stepWord(t, lane.step));
const attendedLane = (v, lane) => (lane?.job ?? 'phase') === 'phase' && lane?.phase != null && list(v?.attended).some((p) => String(p) === String(lane.phase));
// The pane's shownQuestions: an attended phase's questions are the sitting's (buildView leaves them out already).
const shownQuestions = (v) => list(v?.questions).filter((q) => !list(v?.attended).some((p) => String(p) === String(q?.phase ?? '')));
const waitsFor = (v, q) => q?.stopped === true && !list(v?.attended).some((p) => String(p) === String(q.phase ?? ''));
const gateWord = (t, g) => (Object.hasOwn(t.gate, String(g)) ? t.gate[String(g)] : short(g, 30));
const NAMES_FOR = new Set(['deps', 'areas', 'merge']);
function waitsWords(t, next) {
  if (!next || next.phase == null || !Object.hasOwn(t.waits, String(next.why))) return null;
  const all = list(next.waitsFor);
  const on = [...all.slice(0, 3).map((x) => short(x, 20)), ...(all.length > 3 ? ['…'] : [])];
  if (NAMES_FOR.has(next.why) && !on.length) return null;
  if (next.why === 'gates' && (next.gate == null || next.gate === '')) return null;
  return t.waits[next.why](short(next.phase, 20), on, next.gate == null ? '' : gateWord(t, next.gate));
}
function summaryLine(t, view) {
  const asked = shownQuestions(view).length;
  return [t.lanesCount(list(view?.lanes).length), asked ? t.questionsCount(asked) : null, waitsWords(t, view?.next)].filter(Boolean).join(' · ');
}
// v0.13.0 (lib/lead.mjs): the words where Claude leads the project, laid over the ones above: no command to type, no window
// to open. The pane's are the same (mod/hooks/view-model.mjs LEAD_WORDS).
const LEAD_WORDS = {
  en: {
    verdict: { damaged: "supervisor state damaged (likely a machine crash) — Claude rebuilds it in the project's chat", fullMode: "waits: its final checks need full mode — Claude deals with it in the project's chat" },
    slicesLimit: (at, blind, since, outage) => `${LIMIT_WAIT.en(at, blind, since, outage)}: tell Claude in the project's chat)`,
    awayOn: "Away mode — turbo takes the safe questions itself; when you are back, write in the project's chat",
    undoHow: "say so in the project's chat with Claude",
    sittingAsks: (n) => `${n} ${n === 1 ? 'question' : 'questions'} of the phase in its sitting · it goes on in the project's chat with Claude`,
    need: {
      failed: "The phase stopped by a failure — Claude deals with it in the project's chat", fullMode: "The final checks need full mode — Claude deals with it in the project's chat",
      down: "The run stands still — Claude starts it again; if it has said nothing about it yet, write «go on» in the project's chat", failing: "The supervisor cannot go on — Claude deals with it in the project's chat",
      permission: () => "A command waits for a permission — Claude deals with it in the project's chat",
      halted: "A lane stopped — Claude starts it again from the project's chat", stalled: () => "The phase stays silent after turbo woke it — Claude looks into it in the project's chat",
    },
  },
  ru: {
    verdict: { damaged: 'состояние супервизора повреждено (вероятно, сбой машины) — Claude восстановит его в чате проекта', fullMode: 'ждёт: для финальных проверок нужен полный режим — этим займётся Claude в чате проекта' },
    slicesLimit: (at, blind, since, outage) => `${LIMIT_WAIT.ru(at, blind, since, outage)}, скажите Claude в чате проекта)`,
    awayOn: 'Режим «ушёл» — безопасные вопросы turbo решает сам; когда вернётесь, напишите в чат проекта',
    undoHow: 'скажите об этом в чате проекта с Claude',
    sittingAsks: (n) => `${n} ${ruPlural(n, 'вопрос', 'вопроса', 'вопросов')} фазы — в её сеансе · он продолжается в чате проекта с Claude`,
    need: {
      failed: 'Фаза остановилась из-за сбоя — этим займётся Claude в чате проекта', fullMode: 'Финальным проверкам нужен полный режим — этим займётся Claude в чате проекта',
      down: 'Работа стоит — Claude запустит её снова; если он ещё не написал об этом, напишите «продолжай» в чат проекта', failing: 'Супервизор не может продолжить — этим займётся Claude в чате проекта',
      permission: () => 'Команда ждёт разрешения — Claude разберётся в чате проекта',
      halted: 'Полоса остановилась — Claude запустит её снова из чата проекта', stalled: () => 'Фаза молчит и после пробуждений — Claude разберётся в чате проекта',
    },
  },
};
export const LEAD_TEXT = { en: overlay(TEXT.en, LEAD_WORDS.en), ru: overlay(TEXT.ru, LEAD_WORDS.ru) };
const textFor = (lang, lead = false) => (lead ? LEAD_TEXT : TEXT)[lang === 'ru' ? 'ru' : 'en'];
const textOf = (v) => textFor(v?.ui?.lang, v?.ui?.lead === true);
// The run's summary line while two or more lanes run (the notifications carry it), else null.
export const runLine = (view) => (list(view?.lanes).length > 1 ? clean(summaryLine(textOf(view), view)) : null);
// The line status, the pane and the text view share while a work plan is made ahead, or null.
const aheadLine = (t, ahead) => (ahead?.phase == null ? null : clean(t.planAhead(short(ahead.phase, 20), ahead.asked === true)));
export const aheadWords = (ahead, lang = 'en') => aheadLine(textFor(lang), ahead);
// reconcile R4: a Next (supervisor.json next) in the owner's words, `next: phase 36 waits for phase 34`; null for none
// or a reason this view does not know. A formatter only: the scheduler decides.
export function waitReason(next, lang = 'en') {
  const s = waitsWords(textFor(lang), next);
  return s === null ? null : clean(s);
}

// A notification with the run's summary line under its body (Stage 4 D11); unchanged without one.
export const withRunLine = (note, line) => (line ? { ...note, body: note.body ? `${note.body}\n${line}` : line } : note);

// The summary line for a notification the supervisor sends now: supervisor.json read fresh, no transcript read, no
// commit listed; null with fewer than two lanes or anything unreadable (a notification never fails for it).
export function runLineFor(root, config, { env = process.env, now = new Date(), leaving = null } = {}) {
  try {
    const read = readJson(path.join(runDir(root), 'supervisor.json'), null);
    // a lane whose end this notification tells (phaseDone) is still in supervisor.json: it is left out
    const gone = (l) => leaving != null && l.job === 'phase' && l.phase === String(leaving);
    const sup = isObj(read?.lanes) ? { ...read, lanes: Object.fromEntries(Object.entries(read.lanes).filter(([k, l]) => !(isObj(l) && gone({ job: l.job ?? 'phase', phase: String(l.phase ?? k) })))) } : read;
    if (viewLanes(sup, root).length < 2) return null;
    return runLine(buildView({ root, sup, running: true, config: config ?? {}, env, now, commits: () => [], agents: false }));
  } catch {
    return null;
  }
}

const TEST_RUN = /\b(?:node\s+--test|npm\s+(?:run\s+)?test|npx\s+(?:jest|vitest|mocha)|jest|vitest|mocha|pytest|go\s+test|cargo\s+test|test-changed|plugin\s+test)\b/;
const COMMIT = /\bgit\b.*\bcommit\b/;
const EDITS = new Set(['Edit', 'MultiEdit', 'NotebookEdit']);

// The pane's doingWords (strict: null for a tool it has no words for), sittingDoing, sittingAsking and sittingNeed.
function doingWords(t, action, { strict = false } = {}) {
  const d = t.doing;
  if (!action) return d.working;
  const tool = String(action.tool ?? '');
  const raw = String(action.detail ?? '');
  const x = short(raw, 60);
  if (EDITS.has(tool)) return d.edit(x).trim();
  if (tool === 'Write') return d.write(x).trim();
  if (tool === 'Read') return d.read(x).trim();
  if (tool === 'Grep') return d.search;
  if (tool === 'Glob' || tool === 'LS') return d.files;
  if (tool === 'Bash' || tool === 'PowerShell') return TEST_RUN.test(raw) ? d.tests : COMMIT.test(raw) ? d.commit : d.command(short(raw, 50)).trim();
  if (tool === 'Agent' || tool === 'Task') return d.helper;
  if (tool === 'Skill') return d.skill;
  if (tool === 'WebFetch' || tool === 'WebSearch') return d.web;
  if (tool === 'TodoWrite') return d.todo;
  if (tool === 'SendMessage') return d.message;
  if (/^mcp__.*(?:playwright|browser|chrome)/i.test(tool)) return d.browser;
  return strict ? null : `${short(tool, 40)} ${x}`.trim();
}
const sittingDoing = (t, action) => (String(action?.tool ?? '') === 'AskUserQuestion' ? t.doing.asks : doingWords(t, action, { strict: true }) ?? t.doing.working);
const sittingAsking = (l) => String(l?.sitting?.action?.tool ?? '') === 'AskUserQuestion';
function sittingNeed(t, lanes) {
  const asking = lanes.some(sittingAsking);
  const n = lanes.reduce((sum, l) => sum + (Number.isInteger(l?.sitting?.questions) && l.sitting.questions > 0 ? l.sitting.questions : 0), 0);
  return asking || n ? t.need.inSession(asking, n) : null;
}

// The pane's ciFixing: a red CI the running phase still fixes itself, { n, m }, else null.
function ciFixing(lane) {
  const m = lane?.ci?.rounds;
  const fixes = Number.isInteger(lane?.ci?.fixes) ? lane.ci.fixes : 0;
  if (lane?.push?.ci !== 'red' || lane.status !== 'running' || lane.held || !Number.isInteger(m) || m < 1) return null;
  // at the bound or past it the run in progress is the last one: never "nothing needed from you"
  return { n: Math.min(Math.max(1, fixes), m), m, last: fixes >= m };
}

const ciWords = (t, fix) => (fix.last ? t.verdict.ciLast : t.verdict.ciFixing(fix.n, fix.m));

// The pane's selfFixing: the one condition of Now and the red-CI line.
const selfFixing = (v, l) => (v.supervisor?.running ? ciFixing(l) : null);

// The pane's quietWords and gaveUp: a silent lane in words with what the supervisor did about it (lane.wake), and a
// silent lane the supervisor gave up waking (it told the owner).
function quietWords(t, l, at) {
  const d = since(t, l.lastAt, at);
  if (l.wake?.told) return t.verdict.quietTold(d);
  return l.wake?.count > 0 ? t.verdict.quietAgain(d, l.wake.how) : t.verdict.quiet(d);
}
const gaveUp = (v, l) => Boolean(v?.supervisor?.running) && l?.status === 'running' && Boolean(l.quiet) && l.wake?.told === true;

// The pane's verdict, first match: { kind, text }.
function verdictOf(t, v) {
  const lanes = list(v.lanes).filter((l) => !attendedLane(v, l));
  const sup = v.supervisor;
  const live = Boolean(sup?.running);
  const asked = shownQuestions(v).length;
  const has = (s) => lanes.some((l) => l.status === s);
  const out = (kind, text = t.verdict[kind]) => ({ kind, text });
  if (sup?.damaged) return out('damaged');
  if (sup?.halted) return out('halted');
  if (live && sup.failingSince) return out('failing', t.verdict.failing(clockText(sup.failingSince)));
  const attended = list(v.attended)[0];
  if (attended != null && !lanes.length) return out('attended', t.verdict.attended(short(attended, 20)));
  if (sup && !live && !sup.finished) return out('supStopped');
  if (has('failed')) return out('failed');
  if (lanes.some((l) => l.halted)) return out('laneHalted');
  if (has('needs-owner')) {
    // another lane still runs: the run goes on, and the waiting phases are named (amber, not red)
    const waiting = lanes.filter((l) => l.status === 'needs-owner').map((l) => l.phase).filter((p) => p != null);
    if (live && waiting.length && lanes.some((l) => l.status === 'running')) return out('ownerOthersRun', t.verdict.ownerOthersRun(asked, waiting));
    return out('needsOwner', t.verdict.needsOwner(asked));
  }
  if (lanes.some((l) => l.held === 'fullMode')) return out('fullMode');
  const red = lanes.find((l) => l.push?.ci === 'red');
  const fixing = red ? ciFixing(red) : null;
  if (red && !fixing) return out('ciRed', t.verdict.ciRed(asked));
  if (asked) return out('answer', t.verdict.answer(asked));
  if (fixing) return out('ciFixing', ciWords(t, fixing));
  if (live) {
    const asks = lanes.filter((l) => l.prompt);
    if (asks.length) return out(asks.some((l) => l.prompt.stands) ? 'permissionStands' : 'permission');
    const quiet = lanes.find((l) => l.quiet && l.status === 'running');
    if (quiet) return out('quiet', quietWords(t, quiet, v.at));
    const silent = lanes.filter((l) => l.status === 'running' && !l.limitAt).flatMap((l) => list(l.agents)).filter((a) => a.state === 'quiet').sort((a, b) => String(a.lastAt).localeCompare(String(b.lastAt)));
    if (silent.length) return out('quietHelper', t.verdict.quietHelper(agentWord(t, silent[0].type), since(t, silent[0].lastAt, v.at), silent.length - 1));
  }
  if (lanes.length && lanes.every((l) => l.status === 'done')) return attended != null ? out('attended', t.verdict.attended(short(attended, 20))) : out('done');
  if (has('paused-context')) return out('paused');
  if (!sup) return lanes.length ? out('fine') : out('never');
  if (!live) return out('finished');
  return out('fine');
}

// The pane's supWord: one attend stopped (checkout mode: nothing runs but the owner's sitting) is paused, not down.
function supWord(t, v) {
  const sup = v?.supervisor;
  if (!sup) return t.sup.never;
  if (sup.damaged) return t.sup.damaged;
  if (sup.running) return t.sup.running;
  if (sup.halted) return t.sup.halted;
  if (sup.finished) return t.sup.finished;
  const attended = list(v?.attended)[0];
  const open = list(v?.lanes).filter((l) => l.job !== 'annotate' && l.status !== 'done');
  return attended != null && open.every((l) => attendedLane(v, l)) ? t.sup.attended(short(attended, 20)) : t.sup.stopped;
}

// The pane's lane line, in text: running, held by a supervisor that does not run, or stopped/finished/paused.
const LANE_KINDS = { 'needs-owner': 'needsOwner', failed: 'failed', done: 'done', 'paused-context': 'paused', ready: 'merging', prepped: 'merging', annotated: 'merging' };
const kindOfLane = (v, l) => (attendedLane(v, l) ? 'attended' : l.halted ? 'laneHalted' : l.held === 'fullMode' ? 'fullMode' : l.status === 'ready' && l.closeOwed === true ? 'closeOwed' : LANE_KINDS[l.status]);
function laneLine(t, v, l, verdict, asked, look = false) {
  const kind = kindOfLane(v, l);
  const held = !kind && v.supervisor && !v.supervisor.running;
  const form = kind ? 'state' : held ? 'held' : 'running';
  const ran = form === 'running' ? l.elapsedMs : Date.parse(l.lastAt) - Date.parse(l.launchedAt);
  // v0.8.1 (as the pane): a build lane that does not run has no last activity and shows no time, never the time since launch
  const built = l?.build && typeof l.build === 'object' && !Array.isArray(l.build);
  const dur = kind === 'attended' || (built && form !== 'running' && !Number.isFinite(ran)) ? null : duration(t, Number.isFinite(ran) ? ran : l.elapsedMs);
  const head = laneHeadText(t, l);
  // #01122 look (the pane's): an open build lane names its rounds with its step, and no plans count (its parts row has it)
  const plans = look ? null : plansWords(t, l);
  const rounds = look ? buildRounds(t, l.build) : [];
  const tail = verdict && verdict.kind !== kind ? verdict.text : null;
  if (form === 'running') return [`${head} — ${stepText(t, l)}`, ...rounds, plans, dur, tail].filter(Boolean).join(' · ');
  // v0.8.1 (as the pane): a build phase's step is its build's, never /turbo-phase's first step
  const stepOf = () => (built ? buildWord(t, l.build.step) : stepNoun(t, l.step));
  if (form === 'held') return [`${head} ${t.stoppedAt(stepOf())}`, ...rounds, plans, dur, tail].filter(Boolean).join(' · ');
  const state = kind === 'attended' ? t.inSession : kind === 'laneHalted' ? t.stoppedLane : kind === 'needsOwner' ? t.verdict.needsOwner(asked) : t.verdict[kind];
  // the pane's: an attended lane's step is the stopped lane's; what the sitting does is said under the line
  const noun = kind === 'attended' || (built && l.build.over) ? null : stepOf();
  return [`${head} ${state}`, noun && t.atStep(noun), ...rounds, plans, dur && (l.status === 'done' ? t.took(dur) : dur), tail].filter(Boolean).join(' · ');
}

// The pane's laneAlert and laneSlot (Stage 4 D7, D10).
function laneAlert(v, l) {
  const attended = attendedLane(v, l);
  if (!attended && (l.held === 'fullMode' || l.halted || l.status === 'needs-owner' || l.status === 'failed' || l.status === 'paused-context')) return true;
  if (l.push?.ci === 'red') return true;
  const own = l.job === 'annotate' ? 'annotate' : l.phase;
  if (own != null && shownQuestions(v).some((q) => String(q?.phase ?? '') === String(own))) return true;
  return !attended && Boolean(v?.supervisor?.running) && l.status === 'running' && (Boolean(l.quiet) || Boolean(l.prompt) || list(l.agents).some((a) => a.state === 'quiet'));
}
const laneSlot = (v, phase) => {
  const of = (job) => list(v?.lanes).find((l) => (l.job ?? 'phase') === job && String(l.phase) === String(phase) && slotOf(l));
  return slotOf(of('phase') ?? of('prep'));
};

function agentLine(t, a, at, live) {
  const who = agentWord(t, a.type);
  const plan = planWords(t, a);
  if (a.state === 'quiet' && live) return `${t.quietAgent(who, since(t, a.lastAt, at))}${plan ? ` · ${plan}` : ''}`;
  if (a.state === 'quiet') return [who, plan, t.idle(since(t, a.lastAt, at))].filter(Boolean).join(' · ');
  // a long command in flight: calm, its time since it started
  if (a.busy) return [who, plan, t.busy(since(t, a.busy.since, at))].filter(Boolean).join(' · ');
  return [who, plan, doingWords(t, a.action), duration(t, a.elapsedMs)].filter(Boolean).join(' · ');
}

const lastSign = (lane) => {
  const times = [lane.lastAt, ...list(lane.agents).map((a) => a.lastAt)].filter((x) => Number.isFinite(Date.parse(x)));
  return times.length ? times.reduce((a, b) => (Date.parse(a) >= Date.parse(b) ? a : b)) : null;
};

// The pane's tones (mod/hooks/view-model.mjs TONES) for the verdict kinds and the lane states; formatView colours a line
// by them when asked (status --watch on a terminal).
const VERDICT_TONES = { damaged: 'bad', laneHalted: 'bad', halted: 'bad', failing: 'bad', attended: 'plain', supStopped: 'warn', failed: 'bad', needsOwner: 'bad', ownerOthersRun: 'warn', fullMode: 'bad', ciRed: 'bad', answer: 'warn', ciFixing: 'warn', permission: 'warn', permissionStands: 'bad', quiet: 'warn', quietHelper: 'warn', done: 'ok', paused: 'warn', never: 'dim', fine: 'ok', finished: 'ok' };
const STATE_TONES = { needsOwner: 'bad', failed: 'bad', done: 'ok', paused: 'warn', fullMode: 'bad', laneHalted: 'bad', merging: 'ok', closeOwed: 'warn' };
// SGR codes of each tone: green, amber (yellow), red, dim, bold; plain lines stay bare.
const SGR = { ok: '32', warn: '33', bad: '31', dim: '2', bold: '1' };

// The pane's laneForm: 'state' (it stopped, finished or pauses), 'held' (the supervisor does not run), else 'running'.
function laneForm(v, l) {
  if (attendedLane(v, l) || l.held === 'fullMode' || l.halted || LANE_KINDS[l.status]) return 'state';
  return v.supervisor && !v.supervisor.running ? 'held' : 'running';
}

// The pane's nowOf (v0.3.3 D2): what the running phase does now, { tone, text }, or null.
const NOW_ORDER = ['gsd-code-fixer', 'gsd-debugger', 'gsd-code-reviewer', 'gsd-security-auditor', 'gsd-nyquist-auditor', 'gsd-integration-checker', 'gsd-verifier', 'turbo-uat', 'gsd-executor', 'gsd-planner', 'gsd-plan-checker', 'gsd-phase-researcher'];
function nowOf(t, v, l) {
  if (!l || laneForm(v, l) !== 'running') return null;
  // a build phase: its lane line names the step, the build rows its slices
  if (isObj(l.build)) return null;
  const fix = selfFixing(v, l);
  if (fix) return { tone: 'warn', text: fix.last ? t.now.ciLast : t.now.ciFix(fix.n, fix.m) };
  const plain = (s) => ({ tone: 'plain', text: s });
  const working = list(l.agents).filter((a) => a.state === 'running');
  if (l.job === 'annotate' && !working.length) return null;
  if (working.length) return plain(helpersNow(t, l, working));
  if (l.push?.ci === 'pending') return plain(t.now.ciWait);
  return plain(l.step == null ? t.allDone : t.now.step[l.step] ?? short(l.step, 40));
}

// The pane's helpersNow and sittingRows (spec §8: an attended phase as its sitting, lane.sitting, shows it).
function helpersNow(t, l, working) {
  const type = NOW_ORDER.find((x) => working.some((a) => a.type === x));
  if (type === 'gsd-executor') return t.now.executors(working.filter((a) => a.type === type).length);
  if (type === 'gsd-planner' && gapPlanning(l)) return t.now.gapPlan;
  return type ? t.now.agent[type] : t.now.helpers(working.length);
}
function sittingRows(t, v, l) {
  if (!isObj(l?.sitting)) return { now: null, life: null, helpers: [], asks: null };
  const helpers = list(l.agents).filter((a) => a.state === 'running');
  const now = helpers.length ? helpersNow(t, l, helpers) : l.sitting.action ? sittingDoing(t, l.sitting.action) : null;
  const sign = lastSign(l);
  const n = Number.isInteger(l.sitting.questions) ? l.sitting.questions : 0;
  return { now, life: sign ? t.life(since(t, sign, v.at) ?? '-') : null, helpers, asks: n > 0 ? t.sittingAsks(n, short(l.phase, 20)) : null };
}

// The pane's phaseSteps (D5): [{ step, state }], GSD's gates switching steps and integrate (a slot lane's merge, Stage 4)
// left out unless the lane is at one.
const GATE_STEPS = new Set(['gates-off', 'restore', 'integrate']);
// The pane's BUILD_STEPS (lib/build.mjs BUILD_STEPS: this module does not import the build; test/view-build.test.mjs
// holds the copies equal).
const BUILD_STEPS = Object.freeze(['begin', 'discuss', 'research', 'slice', 'build', 'review', 'verify', 'security', 'uat', 'tests', 'close']);
function phaseSteps(l) {
  if (!l || l.status === 'done' || l.job === 'annotate') return [];
  // #01122 (as the pane): a build phase lists its own steps, by their place against the build step
  if (isObj(l.build)) return withBeside(placed(BUILD_STEPS, l.build.step, new Set(list(l.build.skipped))), l.build);
  return placed(STEPS, l.step, GATE_STEPS);
}
// The pane's placed.
function placed(steps, current, left) {
  const at = current == null ? steps.length : steps.indexOf(current);
  if (at < 0) return [{ step: current, state: 'now' }];
  return steps.map((step, i) => ({ step, state: i < at ? 'done' : i === at ? 'now' : 'ahead' })).filter((s) => s.state === 'now' || !left.has(s.step));
}
// The pane's withBeside, besideRows and besideAtWork.
function withBeside(steps, build) {
  if (build.over) return steps;
  const at = new Map(list(build.beside).map((b) => [b?.step, b?.running === true ? 'beside' : 'ready']));
  return steps.map((s) => (s.state === 'ahead' && at.has(s.step) ? { ...s, state: at.get(s.step) } : s));
}
const besideRows = (t, build) => list(build.beside).filter((b) => b?.running === true).map((b) => [t.buildNoun[b.step] ?? short(b.step, 40), doingWords(t, b.action ?? null), Number.isFinite(b.elapsedMs) ? t.sessionRuns(duration(t, b.elapsedMs)) : null].filter(Boolean).join(' · '));
const besideAtWork = (l, s, halt) => s.state === 'beside' && (!halt || l.build.owner === true);
// The pane's stepsWord.
const stepsWord = (t, l, step) => (isObj(l?.build) ? t.buildNoun[step] ?? short(step, 40) : stepWord(t, step));

// The pane's stepHalt (F4: a lane the supervisor merges goes on).
const MERGING = new Set(['ready', 'prepped', 'annotated']);
function stepHalt(v, l) {
  if (attendedLane(v, l)) return null;
  // #01122 (as the pane): a build waiting for the owner's card, or whose runner is gone, while its lane reads as running
  if (laneForm(v, l) === 'running') return isObj(l.build) ? (l.build.owner === true ? 'bad' : l.build.over === 'dead' ? 'warn' : null) : null;
  const asks = shownQuestions(v).some((q) => String(q?.phase ?? '') === String(l.phase));
  if (MERGING.has(l.status) && l.closeOwed !== true && !l.halted && l.held !== 'fullMode' && v?.supervisor?.running && !asks) return null;
  return l.status === 'needs-owner' || l.status === 'failed' || l.held === 'fullMode' || l.halted ? 'bad' : 'warn';
}

// The pane's stands.
function stands(v) {
  const sup = v?.supervisor;
  if (!sup || sup.stoppedByOwner) return null;
  if (sup.damaged || sup.halted) return 'down';
  if (sup.running) return sup.failingSince ? 'failing' : null;
  return sup.finished || list(v.attended).length ? null : 'down';
}

// The pane's nextOf (D4): { chain, needs: [{ tone, text }] }, or null.
function nextOf(t, v, l) {
  if (!l || l.status === 'done' || l.job === 'annotate') return null;
  const attended = attendedLane(v, l);
  const ahead = attended ? [] : phaseSteps(l).filter((s) => s.state === 'ahead').map((s) => stepsWord(t, l, s.step));
  const last = lastPhase(v, l);
  const questions = shownQuestions(v);
  const held = questions.filter((q) => waitsFor(v, q)).length;
  const needs = [];
  const need = (tone, s) => needs.push({ tone, text: s });
  const own = !attendedLane(v, l);
  if (held) need('bad', t.need.held);
  else if (own && l.status === 'needs-owner') need('bad', t.need.decide);
  if (own && l.status === 'failed') need('bad', t.need.failed);
  if (own && l.held === 'fullMode') need('bad', t.need.fullMode);
  if (own && l.halted) need('bad', t.need.halted);
  if (own && l.prompt?.stands) need('bad', t.need.permission(short(l.sessionId ?? '', 64)));
  if (own && gaveUp(v, l)) need('bad', t.need.stalled(short(l.sessionId ?? '', 64)));
  if (own && !needs.length && stands(v)) need('bad', t.need[stands(v)]);
  if (questions.length > held) need('warn', t.need.ahead(questions.length - held));
  if (selfFixing(v, l)?.last) need('warn', t.need.ciLast);
  const sitting = attended ? sittingNeed(t, [l]) : null;
  if (sitting) need('plain', sitting);
  if (!needs.length) need('ok', t.need.none);
  // #01122 look: a build phase's chain ends with the next phase by its number when the scheduler named it
  const after = isObj(l.build) && v?.next?.phase != null && String(v.next.phase) !== String(l.phase) ? t.phaseOnly(short(v.next.phase, 20)) : t.nextPhase;
  return { chain: attended ? null : [...ahead, last ? t.runEnd : after].join(' → '), needs };
}

// The pane's lastPhase.
function lastPhase(v, l) {
  const id = String(l.phase);
  if (v?.range?.to != null && String(v.range.to) === id) return true;
  return Array.isArray(v?.remaining) && v.remaining.length > 0 && v.remaining.every((p) => String(p) === id);
}

// The pane's nextOfRun (Stage 4 D7).
function nextOfRun(t, v) {
  const lanes = list(v?.lanes).filter((l) => !attendedLane(v, l));
  const questions = shownQuestions(v);
  const held = questions.filter((q) => waitsFor(v, q)).length;
  const needs = [];
  const need = (tone, s) => needs.push({ tone, text: s });
  if (held) need('bad', t.need.held);
  else if (lanes.some((l) => l.status === 'needs-owner')) need('bad', t.need.decide);
  if (lanes.some((l) => l.status === 'failed')) need('bad', t.need.failed);
  if (lanes.some((l) => l.held === 'fullMode')) need('bad', t.need.fullMode);
  if (lanes.some((l) => l.halted)) need('bad', t.need.halted);
  const asks = lanes.find((l) => l.prompt?.stands);
  if (asks) need('bad', t.need.permission(short(asks.sessionId ?? '', 64)));
  const stalled = lanes.find((l) => gaveUp(v, l));
  if (stalled) need('bad', t.need.stalled(short(stalled.sessionId ?? '', 64)));
  if (!needs.length && stands(v)) need('bad', t.need[stands(v)]);
  if (questions.length > held) need('warn', t.need.ahead(questions.length - held));
  if (lanes.some((l) => selfFixing(v, l)?.last)) need('warn', t.need.ciLast);
  const sitting = sittingNeed(t, list(v?.lanes).filter((l) => attendedLane(v, l)));
  if (sitting) need('plain', sitting);
  if (!needs.length) need('ok', t.need.none);
  return { chain: null, needs };
}

// The pane's mainLane, shownSteps, stepMark and stepsLine: the run's one phase lane (the others prepare or mark up), else
// null; the steps a lane shows; a step with its mark, brief: the mark alone says now or stopped; two or more phase
// lanes: a lane's steps on one line, null where it has none.
function mainLane(v) {
  const own = list(v?.lanes).filter((l) => (l.job ?? 'phase') === 'phase');
  return own.length === 1 ? own[0] : null;
}
const shownSteps = (v, l) => ((l?.job ?? 'phase') !== 'phase' || attendedLane(v, l) ? [] : phaseSteps(l));
function stepMark(t, l, s, halt, brief = false) {
  const word = stepsWord(t, l, s.step);
  if (s.state === 'done') return `✓ ${word}`;
  if (besideAtWork(l, s, halt)) return `▶ ${brief ? word : t.stepBeside(word)}`;
  if (s.state === 'ready' && !brief) return `· ${t.stepReady(word)}`;
  if (s.state !== 'now') return `· ${word}`;
  return halt ? `■ ${brief ? word : t.stepStopped(word)}` : `▶ ${brief ? word : t.stepNow(word)}`;
}
function stepsLine(t, v, l) {
  const steps = shownSteps(v, l);
  const halt = stepHalt(v, l);
  return steps.length ? steps.map((s) => stepMark(t, l, s, halt, true)).join('  ') : null;
}

// The pane's commitsOf (D3): the latest commits counted by their conventional-commit type, never a subject.
const KINDS = ['feat', 'fix', 'refactor', 'test', 'docs', 'other'];
const kindOf = (subject) => {
  const k = /^([A-Za-z]+)(?:\([^)]*\))?!?:/.exec(clean(subject).trim())?.[1].toLowerCase();
  return KINDS.includes(k) ? k : 'other';
};
function commitsOf(t, v) {
  const commits = list(v.commits);
  if (!commits.length) return null;
  const counts = new Map();
  for (const c of commits) {
    const k = kindOf(c?.subject);
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const kinds = [...counts].sort((a, b) => b[1] - a[1] || KINDS.indexOf(a[0]) - KINDS.indexOf(b[0])).map(([k, n]) => t.kind[k](n)).join(', ');
  const ago = agoText(t, commits[0]?.at, v.at);
  return { kinds, last: ago ? t.lastAgo(ago) : null };
}

// The text form of buildView's result, what turbo-run view prints without --json and status --watch redraws: the
// turbo-view pane in plain lines, in the config's language (ui.lang): the verdict line, what the phase does now, the
// sign of life, the reason a phase stopped and its helpers, the questions (the ones the phase waits for first) with
// their options (a terminal has no buttons), what comes next and when the owner is needed, the phase's steps, the
// latest commits by kind, the supervisor. Several lanes (Stage 4 D7): the verdict and the summary line on top, a
// block per lane, the owner's needs across lanes. The run's one phase lane (mainLane) keeps the look it has alone, its
// chain and its steps; of two or more each has its steps on one line (past two lanes a calm one is its line and its
// steps). color: each line in the SGR of its tone (the pane's colours), reset at its end; a line is cleaned before it is
// coloured, so repository text never brings its own escapes.
// Stage 6 B4 (spec §6.7): the rows under a build phase's lane line: its slices counted, then each slice at work, waiting
// for the owner, failed or blocked, with its last action and time (lane.build, lib/view.mjs buildOf). [] without one.
const SLICE_ROWS = new Set(['dispatched', 'running', 'owner', 'failed', 'blocked']);
export function buildRows(build, lang, { lead = false } = {}) {
  if (!build || typeof build !== 'object' || Array.isArray(build)) return [];
  const t = textFor(lang, lead);
  const slices = list(build.slices);
  // #34 (v0.11.9): a slice built and waiting for its merge (buildOf) is counted apart: «N building» are sessions at work
  const built = slices.filter((s) => s?.built === true).length;
  const building = slices.filter((s) => (s?.state === 'dispatched' || s?.state === 'running') && s.built !== true).length;
  const yours = slices.filter((s) => s?.state === 'owner').length;
  const count = (v) => (Number.isInteger(v) && v > 0 ? v : 0);
  // v0.6.1: one build line: the step, the slices merged / building / waiting, the gap round, the current fix round
  // v0.8.1: a build that is over (build.over, lib/view.mjs buildOver) says so; nothing of it reads as going on
  const over = typeof build.over === 'string' && t.buildOver[build.over] ? build.over : null;
  const rows = [[
    over ? t.buildOver[over](buildWord(t, build.step)) : t.buildHead(buildWord(t, build.step)),
    build.total > 0 ? t.slicesHead(build.merged, build.total) : null,
    building ? t.slicesBuilding(building) : null,
    built ? t.slicesBuilt(built) : null,
    count(build.waiting) ? t.slicesWaiting(build.waiting) : null,
    list(build.untested).length ? t.slicesUntested(build.untested.join(', ')) : null,
    yours ? t.slicesYours(yours) : null,
    build.base ? t.slicesBase(build.base) : build.red ? t.slicesRedNow[build.redNow] ?? t.slicesRed : null,
    !build.red && count(build.redOff) ? t.slicesRedOff(build.redOff, build.redOffLoose) : null,
    typeof build.limitAt === 'string' && build.limitAt ? t.slicesLimit(build.limitAt, build.limitBlind, build.limitSince, build.limitOutage) : null,
    count(build.round) ? t.gapRound(build.round) : null,
    count(build.fixRound) ? t.fixRound(build.fixRound) : null,
  ].filter(Boolean).join(' · ')];
  // the step's own session (review, verify, …): what it does now and how long the session runs (#01122: said as the
  // session's; beside the action of this second it read as that action's time), and the review's fixer said as such
  const s0 = build.session;
  if (!over && s0 && typeof s0 === 'object') {
    const runs = Number.isFinite(s0.elapsedMs) ? duration(t, s0.elapsedMs) : null;
    rows.push([`${t.nowHead}: ${s0.fixing === 'review' ? `${t.now.agent['gsd-code-fixer']} · ` : ''}${doingWords(t, s0.action ?? null)}`, runs ? t.sessionRuns(runs) : null, t.sessionAfter[s0.after]].filter(Boolean).join(' · '));
  }
  if (!over) rows.push(...besideRows(t, build).map((r) => `${t.nowHead}: ${r}`));
  return [...rows, ...sliceRows(t, build, over)];
}

// Each slice at work, waiting for the owner, failed or blocked, with its last action and time; a build that is over
// shows none at work.
function sliceRows(t, build, over) {
  const rows = [];
  for (const s of list(build.slices)) {
    if (!SLICE_ROWS.has(s?.state) || (over && (s.state === 'dispatched' || s.state === 'running'))) continue;
    const time = Number.isFinite(s.elapsedMs) ? duration(t, s.elapsedMs) : null;
    // (#34) built: «<id> · built, waits for its merge», why when the phase tests are red, the time since it was built
    if (s.built === true) rows.push(`  ${[short(s.id, 20), t.sliceBuilt, build.red ? t.sliceBuiltRed : null, time].filter(Boolean).join(' · ')}`);
    else rows.push(`  ${[short(s.id, 20), t.sliceState[s.state] ?? s.state, s.action ? doingWords(t, s.action) : null, time, t.sessionAfter[s.after] ? t.sliceAfter(t.sessionAfter[s.after]) : null].filter(Boolean).join(' · ')}`);
  }
  return rows;
}

// #01122 look (the pane's buildBlock): the rows under the line of an open build lane whose build runs, in place of
// buildRows — the line names the step and its rounds (buildRounds) and no plans count (the build path's plans are its
// parts), so the step and the count are said once. Rows { label, body, tone }: the parts as a bar (filled: merged)
// with the count, then today's words for what they do (building, waiting, yours, red), dim once the build is past its
// build step with nothing red or waiting; the step's session (Now, as buildRows words it); the usage-limit wait on a
// row of its own, amber; each slice at work as buildRows lists it. Labels share one column. columns (the pane's width,
// when known): the count alone where the bar does not fit. null for no build, or one that is over (buildRows says so).
const BAR_CELLS = 10;
// filled cells: never full before every part is merged, one for the first. █░: one cell in Windows Terminal and in the
// classic console's own fonts (Consolas, Lucida Console have them; ▰▱ they lack)
function partsBar(merged, total) {
  const k = merged >= total ? BAR_CELLS : Math.min(BAR_CELLS - 1, Math.max(merged > 0 ? 1 : 0, Math.floor((merged / total) * BAR_CELLS)));
  return `${'█'.repeat(k)}${'░'.repeat(BAR_CELLS - k)}`;
}
const buildRounds = (t, build) => [Number.isInteger(build?.round) && build.round > 0 ? t.gapRound(build.round) : null, Number.isInteger(build?.fixRound) && build.fixRound > 0 ? t.fixRound(build.fixRound) : null].filter(Boolean);
const buildLook = (l) => isObj(l?.build) && !l.build.over;
export function buildBlock(build, lang, { columns = null, lead = false } = {}) {
  if (!isObj(build) || build.over) return null;
  const t = textFor(lang, lead);
  const slices = list(build.slices);
  const count = (v) => (Number.isInteger(v) && v > 0 ? v : 0);
  const built = slices.filter((s) => s?.built === true).length;
  const building = slices.filter((s) => (s?.state === 'dispatched' || s?.state === 'running') && s.built !== true).length;
  const yours = slices.filter((s) => s?.state === 'owner').length;
  const width = Math.max(...[t.partsHead, t.nowHead].map((s) => Array.from(s).length)) + 3;
  const label = (s) => `${s}${' '.repeat(width - Array.from(s).length)}`;
  const rows = [];
  if (build.total > 0) {
    const doing = [
      building ? t.slicesBuilding(building) : null,
      built ? t.slicesBuilt(built) : null,
      count(build.waiting) ? t.slicesWaiting(build.waiting) : null,
      list(build.untested).length ? t.slicesUntested(build.untested.join(', ')) : null,
      yours ? t.slicesYours(yours) : null,
      build.base ? t.slicesBase(build.base) : build.red ? t.slicesRedNow[build.redNow] ?? t.slicesRed : null,
      !build.red && count(build.redOff) ? t.slicesRedOff(build.redOff, build.redOffLoose) : null,
    ].filter(Boolean);
    const merged = count(build.merged);
    const tally = t.partsCount(merged, build.total);
    const fits = !Number.isFinite(columns) || columns >= 2 + width + BAR_CELLS + 2 + Array.from(tally).length;
    const past = BUILD_STEPS.indexOf(build.step) > BUILD_STEPS.indexOf('build');
    rows.push({ label: label(t.partsHead), body: [fits ? `${partsBar(merged, build.total)}  ${tally}` : tally, ...doing].join(' · '), tone: past && !doing.length ? 'dim' : null });
  }
  const s0 = build.session;
  if (s0 && typeof s0 === 'object') {
    const runs = Number.isFinite(s0.elapsedMs) ? duration(t, s0.elapsedMs) : null;
    rows.push({ label: label(t.nowHead), body: [s0.fixing === 'review' ? t.now.agent['gsd-code-fixer'] : null, doingWords(t, s0.action ?? null), runs ? t.sessionRuns(runs) : null, t.sessionAfter[s0.after]].filter(Boolean).join(' · '), tone: null });
  }
  besideRows(t, build).forEach((body, i) => rows.push({ label: label(!s0 && i === 0 ? t.nowHead : ''), body, tone: null }));
  if (typeof build.limitAt === 'string' && build.limitAt) rows.push({ label: '', body: t.slicesLimit(build.limitAt, build.limitBlind, build.limitSince, build.limitOutage), tone: 'warn' });
  for (const r of sliceRows(t, build, null)) rows.push({ label: '', body: r, tone: null });
  return rows;
}

export function formatView(v, { color = false } = {}) {
  const t = textOf(v);
  const verdict = verdictOf(t, v);
  const live = Boolean(v.supervisor?.running);
  const asked = shownQuestions(v).length;
  const lanes = list(v.lanes);
  const multi = lanes.length > 1;
  const main = mainLane(v);
  const lines = [];
  const say = (text, tone = null) => lines.push([text, tone]);
  if (!lanes.length || multi) say(`${t.run} — ${verdict.text}`, VERDICT_TONES[verdict.kind]);
  if (multi) say(summaryLine(t, v));
  lanes.forEach((l, i) => {
    const kind = kindOfLane(v, l);
    const first = !multi && i === 0;
    // (as the pane) drawn as a lane alone is: the only lane, or the run's one phase lane; past two lanes any other one
    // opens on an alert
    const full = first || l === main;
    const open = full || lanes.length <= 2 || laneAlert(v, l);
    // #01122 look: an open build lane whose build runs (attended, over, the older path: as before)
    const look = open && buildLook(l) && kind !== 'attended';
    say(laneLine(t, v, l, first ? verdict : null, asked, look), first ? VERDICT_TONES[verdict.kind] : STATE_TONES[kind] ?? null);
    const line = full ? null : stepsLine(t, v, l);
    if (line) say(`  ${line}`, stepHalt(v, l));
    // #8: a lane session that waits for the account's usage limit to reset, with its time (calm lanes too)
    if (typeof l.limitAt === 'string' && l.limitAt) say(`  ${t.slicesLimit(l.limitAt, l.limitBlind, l.limitSince, l.limitOutage)}`, 'warn');
    // #55: and a command that waits for a permission
    if (l.prompt) say(`  ${t.permission(l.prompt.what, since(t, l.prompt.since, v.at))}`, l.prompt.stands ? 'bad' : 'warn');
    if (!open) return;
    // the pane's: an attended lane says what its sitting does, calm, and a red CI; nothing of the stopped lane session
    if (kind === 'attended') {
      const s = sittingRows(t, v, l);
      if (s.now) say(`  ${t.nowHead}: ${s.now}`);
      if (s.life) say(`  ${s.life}`, 'dim');
      if (l.push?.ci === 'red') say(`  ${t.verdict.ciRed(asked)}`, 'bad');
      for (const a of s.helpers) say(`  ${agentLine(t, a, v.at, true)}`);
      if (s.asks) say(`  ${s.asks}`, 'dim');
      return;
    }
    const now = nowOf(t, v, l);
    if (now) say(`  ${t.nowHead}: ${now.text}`, now.tone === 'plain' ? null : now.tone);
    const sign = lastSign(l);
    // a long command in flight takes the place of the last activity, calm: the lane is busy, not silent
    if (l.busy) say(`  ${t.busy(since(t, l.busy.since, v.at))}`, 'dim');
    else if (sign) say(`  ${t.life(since(t, sign, v.at) ?? '-')}`, live && l.quiet ? 'warn' : 'dim');
    // a red CI the verdict does not speak of is said under it all the same, unless Now says the phase fixes it (the pane's)
    const fixing = selfFixing(v, l);
    // (as the pane) a build lane has no Now (nowOf): the fix it makes itself is said here, amber
    if (l.push?.ci === 'red' && (!fixing || isObj(l.build)) && !(full && (verdict.kind === 'ciRed' || verdict.kind === 'ciFixing'))) say(`  ${fixing ? ciWords(t, fixing) : t.verdict.ciRed(asked)}`, fixing ? 'warn' : 'bad');
    const why = whyOf(t, l);
    if (why) say(`  ${t.reason}: ${short(why, 200)}`, l.status === 'needs-owner' || l.status === 'failed' ? 'bad' : 'dim');
    const agents = list(l.agents);
    const working = agents.filter((a) => ACTIVE.has(a.state));
    for (const a of working) say(`  ${agentLine(t, a, v.at, live)}`, a.state === 'quiet' ? (live ? 'warn' : 'dim') : live ? null : 'dim');
    if (agents.length > working.length) say(`  ${t.helpersDone(agents.length - working.length, working.length > 0)}`, 'dim');
    // (as the pane) of two or more phase lanes: the parts bar never once it is dim (past its build step)
    if (look) for (const r of buildBlock(l.build, v.ui?.lang, { lead: v.ui?.lead === true }).filter((x) => full || x.tone !== 'dim')) say(`  ${r.label}${r.body}`, r.tone);
    else for (const row of buildRows(l.build, v.ui?.lang, { lead: v.ui?.lead === true })) say(`  ${row}`);
  });
  const early = aheadLine(t, v.ahead);
  if (early) say(early, v.ahead.asked === true ? 'warn' : 'dim');
  const questions = [...shownQuestions(v)].sort((a, b) => waitsFor(v, b) - waitsFor(v, a));
  if (questions.length) {
    say('');
    say(t.askHead(questions.length), 'warn');
    for (const q of questions) {
      const phase = String(q.phase ?? '');
      const running = live && lanes.some((l) => String(l.phase) === phase && l.status === 'running');
      const slot = laneSlot(v, phase);
      const where = [planWords(t, q) ?? (phase === 'annotate' ? t.markup : phase ? t.phaseOnly(phase) : null), slot ? t.lane(slot) : null].filter(Boolean).join(' · ') || null;
      say(`  ${waitsFor(v, q) ? t.holds : t.ahead(running)}`, waitsFor(v, q) ? 'bad' : 'dim');
      say(`  ${short(q.question || q.header || '')}${where ? ` (${where})` : ''}`, 'bold');
      // v0.8.1: the context whole (a halt card's says what is red and whether it is the same red), then the card's
      // technical lines for whoever helps the owner judge it (the pane leaves them out: plain words only)
      // #17: a sign-off card's context lists every row it signs, each whole (lib/questions.mjs SIGN_CONTEXT_MAX)
      if (q.context) say(`    ${short(q.context, 4000)}`, 'dim');
      for (const d of list(q.details)) say(`      · ${short(d, 300)}`, 'dim');
      list(q.options).forEach((o, n) => {
        const label = short(typeof o === 'string' ? o : o?.label ?? '');
        say(`    ${n + 1}. ${label}${o?.recommended === true ? ` ★ ${t.recommended}` : ''}${o?.description ? ` — ${short(o.description, 400)}` : ''}`);
      });
    }
  }
  // v0.4.0: away mode and the answers turbo took itself (the pane's awaySection)
  const auto = list(v.autoAnswered);
  if (v.away || auto.length) {
    say('');
    if (v.away) say(t.awayOn, 'warn');
    if (auto.length) say(t.autoHead(auto.length), 'warn');
    for (const a of auto) {
      say(`  ${short(a?.question ?? '', 300)} → ${short(a?.option ?? '', 80)}`);
      say(`    ${t.undo}: ${short(t.undoHow ?? a?.undo ?? '', 200)}`, 'dim');
    }
  }
  const lane = lanes[0] ?? null;
  // (as the pane) the run's one phase lane beside a prep or the markup: its chain, as alone; the needs are the run's
  const next = multi ? { ...nextOfRun(t, v), chain: nextOf(t, v, main)?.chain ?? null } : lane?.job === 'prep' ? nextOfRun(t, v) : nextOf(t, v, lane);
  if (next) {
    say('');
    say(t.nextHead, 'bold');
    if (next.chain) say(`  ${next.chain}`);
    for (const n of next.needs) say(`  ${n.text}`, n.tone);
  }
  const steps = shownSteps(v, main);
  if (steps.length) {
    const halt = stepHalt(v, main);
    say('');
    say(multi ? t.stepsOf(short(main.phase, 20)) : t.stepsHead, 'bold');
    for (const s of steps) say(`  ${stepMark(t, main, s, halt)}`, s.state === 'now' ? halt ?? 'bold' : besideAtWork(main, s, halt) ? null : 'dim');
  }
  const changes = commitsOf(t, v);
  if (changes) {
    say('');
    say(`${t.changes} ${changes.kinds}${changes.last ? ` · ${changes.last}` : ''}`);
  }
  if (v.supervisor) {
    say('');
    say([supWord(t, v), v.range ? t.phases(short(v.range.from ?? '…', 20), short(v.range.to ?? '…', 20)) : null].filter(Boolean).join(' · '), 'dim');
  }
  // a newer turbo (bin/turbo-run.mjs readView), last as in the pane
  if (v.update) {
    say('');
    say(v.update, 'dim');
  }
  // a view built elsewhere (a test, an older cache) is drawn clean as well; the colour goes on after
  return lines.map(([text, tone]) => {
    const line = clean(text);
    return color && line && SGR[tone] ? `\x1b[${SGR[tone]}m${line}\x1b[0m` : line;
  }).join('\n');
}
