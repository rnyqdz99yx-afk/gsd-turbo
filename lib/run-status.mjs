import fs from 'node:fs';
import path from 'node:path';
import { runDir } from './paths.mjs';
import { writeJsonAtomic, readJson } from './fsx.mjs';

// Stage 4 L1 (D3): ready (a phase lane integrated, L2 merges it), prepped and annotated (a job ended, L3 merges it).
// Checkout mode never writes them; inferStatus reads them like any status it does not trust (lanes-state DONE_STATUSES).
// owner-needed (journal 2026-12-14 13:10Z): a prep that stopped on purpose for the owner, never a failure (JOB_STATUSES).
export const LANE_STATUSES = ['running', 'paused-context', 'needs-owner', 'done', 'failed', 'ready', 'prepped', 'annotated', 'owner-needed'];
const file = (root, phase) => path.join(runDir(root), `p${phase}.json`);

// fields: the ready record's base, head, branch and slot (lib/integrate.mjs readyRecord); never a core key.
export function writeLaneStatus(root, phase, status, { reason = '', sessionId = '', at = new Date().toISOString(), fields = {} } = {}) {
  if (!LANE_STATUSES.includes(status)) throw new Error(`unknown lane status: ${status}`);
  const rec = { ...fields, phase: String(phase), status, reason, sessionId, at };
  writeJsonAtomic(file(root, phase), rec);
  return rec;
}

export function readLaneStatus(root, phase) {
  return readJson(file(root, phase), null);
}

const LIVE = new Set(['working', 'busy']);
const BLOCKED = new Set(['blocked', 'waiting']);
// States of a session that has finished; `stopped` is what `claude stop` leaves listed.
// An empty or missing state counts as finished too.
const ENDED = new Set(['done', 'failed', 'idle', 'stopped']);
// Lane-record statuses GSD cannot infer itself; 'done' needs GSD completion.
const TRUSTED = new Set(['needs-owner', 'paused-context', 'failed']);

// #52 (v0.11.26): the state every reader below judges. A listed session carries two words: `state`, the label of its
// job, and `status`, what its process does now. Claude Code 2.1.333 kept the state "working" on a session whose turn
// had ended and whose status was "idle": its lane had recorded ready and was never merged, with no line in the log.
// The status is the nearer word (2.1.354 keeps it "busy" through a turn, a subagent in the background and a shell in
// the background), so a live state with an idle status is a finished turn of a session that still exists: blocked.
// Never ended: its process lives, and `claude rm` must go first before anything starts next to it.
// v0.13.2: so is the state done with the status "busy": 2.1.354 lists a session so whose turn ended to wait for a shell of
// its own in the background, and it wakes by itself when that shell ends (probed; back to "working"). Read as ended, a
// lane that waited for its full test run was removed with the run, and a new session began the step again.
function stateOf(agent) {
  const state = agent?.state || '';
  return (LIVE.has(state) && agent?.status === 'idle') || (state === 'done' && agent?.status === 'busy') ? 'blocked' : state;
}

// Any state that is not known to be ended counts as alive: `claude rm` kills a running
// session, and a relaunch next to a live one runs two lanes in the same checkout.
export function isAgentAlive(agent) {
  const state = stateOf(agent);
  return Boolean(state) && !ENDED.has(state);
}

// True for a session that has ended, or that finished its turn (listed blocked, see inferStatus; or listed live
// with an idle status, see stateOf). Such a session still counts as alive for removal: `claude rm` must succeed
// before a relaunch.
export function turnEnded(agent) {
  return !isAgentAlive(agent) || BLOCKED.has(stateOf(agent));
}

// #55 (a live run of 2026-12-24): bypassPermissions still asks before some commands (an rm Claude Code cannot tell to be
// harmless: a glob under a variable, a command it cannot parse), and the prompt of a helper in the background waits for
// good, for nobody sees it. claude agents --json lists such a session with the state blocked, the status waiting and
// waitingFor "permission prompt": blocked in the middle of its work, not after its turn (inferStatus). The other waits
// it names (input needed, sandbox request, …) stay a plain blocked: the owner is told that the session waits for input.
export const asksPermission = (agent) => agent?.status === 'waiting' && agent.waitingFor === 'permission prompt';

// The prompt a lane's session stands at now, as the supervisor recorded it (lib/supervisor.mjs permissionStep), or null: a
// record of a session the lane no longer runs, one that was answered, and a lane that stopped name none.
export const standingPrompt = (lane) => (!lane?.halted && lane?.sessionId && lane.prompt?.id === lane.sessionId && lane.prompt.since ? lane.prompt : null);

// The agent's state when it is none of the known ones, else ''.
export function unknownAgentState(agent) {
  const state = stateOf(agent);
  return state && !LIVE.has(state) && !BLOCKED.has(state) && !ENDED.has(state) ? state : '';
}

export function inferStatus({ agent, laneRecord, launchedAt, phase, mode = 'safe' }) {
  const state = stateOf(agent);
  if (LIVE.has(state)) return 'running';
  // A session that finished its turn stays listed as blocked (status idle, Claude Code 2.1.292; 2.1.333 listed one
  // as working with the status idle, which stateOf reads as blocked; 2.1.354 lists one as done). Lanes
  // run without AskUserQuestion and with bypassPermissions, so blocked means the turn ended: it is
  // inferred like an ended session, but without a decision it waits as blocked (the owner is notified
  // after blocked_minutes_before_notify) instead of the paused-context / failed fallbacks. #55: or a permission prompt
  // is open (asksPermission), which the supervisor deals with before it goes by this status.
  const blocked = BLOCKED.has(state);
  // unknown state: wait
  if (state && !blocked && !ENDED.has(state)) return 'blocked';
  const fresh = Boolean(laneRecord && launchedAt && Date.parse(laneRecord.at) >= Date.parse(launchedAt));
  // Full mode: GSD marks the phase complete inside execute-phase (G9), before turbo's fan-out,
  // fixes and UAT. Only the lane's own fresh done record ends a /turbo-phase lane.
  if (phase?.complete && (mode !== 'full' || (fresh && laneRecord.status === 'done'))) return 'done';
  if (fresh && TRUSTED.has(laneRecord.status)) return laneRecord.status;
  if (mode !== 'full' && phase?.verification === 'human_needed') return 'needs-owner';
  if (blocked) return 'blocked';
  if (state === 'failed') return 'failed';
  return 'paused-context';
}
// spec §6 (L3, D11): prep and annotate jobs record their statuses as lane records, where L1 reads them (its recordKey):
// p<N>.json for a prep job, pannotate.json for the annotate job. Each kind takes only its own statuses.
// Journal 2026-12-14 13:10Z: a prep whose discuss met decisions only the owner takes (0.11.19: a product decision is the
// owner's) was recorded failed, the same as a crash, and its questions lived only in its last chat message. It ends
// owner-needed instead, its questions in ownerQuestionsFile; the record stays until the phase's own lane starts (its
// launch writes running over it), and no prep of that phase is launched meanwhile, until the owner's answers are in
// (takeOwnerAnswers, lib/prep.mjs pendingJobs).
export const JOB_STATUSES = Object.freeze({ prep: ['running', 'paused-context', 'failed', 'prepped', 'owner-needed'], annotate: ['running', 'paused-context', 'failed', 'annotated'] });
// L0's supervisor.json.lanes key, and L1's record key
export const jobKey = (job) => (job.kind === 'annotate' ? 'annotate' : `${job.kind}-${job.phase}`);
export const jobRecordKey = (job) => (job.kind === 'annotate' ? 'annotate' : String(job.phase));

export function writeJobStatus(root, job, status, { reason = '', at = new Date().toISOString() } = {}) {
  const allowed = Object.hasOwn(JOB_STATUSES, job?.kind) ? JOB_STATUSES[job.kind] : null;
  if (!allowed || !allowed.includes(status)) throw new Error(`unknown ${job?.kind} status: ${status}`);
  return writeLaneStatus(root, jobRecordKey(job), status, { reason, at });
}

export const readJobStatus = (root, job) => readLaneStatus(root, jobRecordKey(job));

// Journal 2026-12-14 13:10Z: the owner questions a prep stopped for, plain text as its role wrote them (turbo-run
// lane-status N owner-needed --job prep --questions <file> copies them here, in the control root, before the record).
export const ownerQuestionsName = (phase) => `p${phase}-owner-questions.md`;
export const ownerQuestionsFile = (root, phase) => path.join(runDir(root), ownerQuestionsName(phase));

// The owner's answers to them, beside them: every set with its time, its channel and the questions it answers, so the
// file alone says it all to the next prep or the phase's own lane, also after a second stop wrote other questions.
const ownerAnswersName = (phase) => `p${phase}-owner-answers.md`;
export const ownerAnswersFile = (root, phase) => path.join(runDir(root), ownerAnswersName(phase));

// turbo-run prep-answer (lib/cli-phase.mjs), for a phase whose record says owner-needed: the answers added to that file,
// then the record marked with them (answers), its stop's reason and time kept. The mark makes the prep due again
// (lib/prep.mjs pendingJobs) and goes with the next launch, which writes running over the record: one relaunch for each
// set of answers, and a prep that stops once more waits for new ones. -> the mark { by, at, file }
export function takeOwnerAnswers(root, phase, { text, by, now = new Date() }) {
  const rec = readLaneStatus(root, phase);
  const file = ownerAnswersFile(root, phase);
  const at = now.toISOString();
  let questions = '';
  try {
    // answers added to a set not used yet: its questions are in the file already
    if (!rec.answers) questions = fs.readFileSync(ownerQuestionsFile(root, phase), 'utf8').trim();
  } catch { /* the questions file is gone: the answers stand alone */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const parts = [
    ...(fs.existsSync(file) ? [''] : [`# Phase ${phase}: the questions its preparation stopped for, and the owner's answers`, '']),
    `## ${at} (${by})`, '',
    ...(questions ? ['### Questions', '', questions, ''] : []),
    "### The owner's answers", '', String(text).trim(), '',
  ];
  fs.appendFileSync(file, parts.join('\n'));
  const answers = { by, at, file: `.planning/turbo/run/${ownerAnswersName(phase)}` };
  writeLaneStatus(root, phase, rec.status, { reason: rec.reason, sessionId: rec.sessionId, at: rec.at, fields: { answers } });
  return answers;
}

// turbo-run phase-step N --reset: the number is a new phase's (a milestone that counts from 1 again), and the answers given
// for the old one are not this one's: their file steps aside under another name, never deleted. before: only a file written
// before that time (as lib/questions.mjs resetQuestions). -> that name | null
export function setAsideOwnerAnswers(root, phase, { now = new Date(), before = null } = {}) {
  const file = ownerAnswersFile(root, phase);
  if (!fs.existsSync(file) || (before !== null && fs.statSync(file).mtimeMs >= Date.parse(before))) return null;
  const aside = `p${phase}-owner-answers-${now.toISOString().replace(/[-:.]/g, '')}.md`;
  fs.renameSync(file, path.join(runDir(root), aside));
  return aside;
}

// The phase whose own record a file of the run directory is (p<N>.json: not pannotate.json, p<N>-push.json and the like),
// or null; the number as GSD writes it: 7, 10A, 2.1.
export const recordPhase = (name) => /^p(\d+[A-Za-z]?(?:\.\d+[A-Za-z]?)*)\.json$/.exec(name)?.[1] ?? null;

// Journal 2026-12-14 13:10Z, 2026-12-15 01:10Z: every phase whose prep ended owner-needed (its record still says so: the
// phase's own lane has not started), in phase order: { phase, reason, at, questions, answers } with questions the file's
// path from the project root (.planning/turbo/run/…), or null when the file is gone, and answers the mark of
// takeOwnerAnswers while no prep took them yet, else null. Reads only.
export function ownerNeededPreps(root) {
  let names = [];
  try {
    names = fs.readdirSync(runDir(root));
  } catch {
    return [];
  }
  const ids = names.map(recordPhase).filter(Boolean);
  return ids.map((phase) => ({ phase, rec: readLaneStatus(root, phase) }))
    .filter(({ rec }) => rec?.status === 'owner-needed')
    .sort((a, b) => a.phase.localeCompare(b.phase, 'en', { numeric: true }))
    .map(({ phase, rec }) => ({ phase, reason: String(rec.reason ?? ''), at: rec.at ?? null, questions: fs.existsSync(ownerQuestionsFile(root, phase)) ? `.planning/turbo/run/${ownerQuestionsName(phase)}` : null, answers: rec.answers ?? null }));
}

// D11, D12: the last annotate status with the ROADMAP digest it ran on; a failed markup is not retried on the same one.
const attemptFile = (root) => path.join(runDir(root), 'annotate-attempt.json');
export function writeAnnotateAttempt(root, { status, roadmapSha256 = null, at = new Date().toISOString() }) {
  const rec = { status, roadmapSha256, at };
  writeJsonAtomic(attemptFile(root), rec);
  return rec;
}
export const readAnnotateAttempt = (root) => readJson(attemptFile(root), null);
