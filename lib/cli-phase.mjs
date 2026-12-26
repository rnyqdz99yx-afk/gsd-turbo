import fs from 'node:fs';
import path from 'node:path';
import { gsdCoreDir, isSlot, runDir, stateRoot } from './paths.mjs';
import { loadPhases, normalizePhaseId, runGsdJson } from './gsd.mjs';
import { PREP_STEPS, STEPS, completeStep, completePrepStep, countAttempt, nextPrepStep, nextStep, phaseLean, pinLean, readPrepProgress, readProgress, recordPlanCheck, resetProgress, setAsideRound } from './phase-progress.mjs';
import { anySummary, findPhaseDir, phaseArtifacts, phaseDirMatches, phasesDir, planFileNames, planOutline } from './phase-files.mjs';
import { artifactFiles, changedSince, gitRunner, headSha, lastCommitOf, recordBases, stalenessReport, verificationRoute } from './staleness.mjs';
import { createGsdConfig, docsCommitsOff, docsCommitsRestore, ensureChunkedParallel, gatesActive, gatesOff, gatesRel, gatesRestore, gsdText } from './gates.mjs';
import { JOB_ARTIFACT, fanoutJobs, gateOutcome, prologueJobs, regateJobs } from './phase-jobs.mjs';
import { leanSettings, loadConfig, pushSettings, testLists } from './config.mjs';
import { needsResearch, needsSecurity, readPhaseInfo } from './phase-signals.mjs';
import { appendInbox, formatInboxMessage, markRead, unreadInbox } from './inbox.mjs';
import { splitPoints } from './note-gaps.mjs';
import { positional } from './cli-flags.mjs';
import { loadBuildState } from './build-queue.mjs';
import { readLaneStatus } from './run-status.mjs';
import { noSuchPhase, parkPhase, unparkPhase } from './park.mjs';
import { UNHANDLED_MS, allowRefusal, allowableHits, createGit, hitCount, hitName, listFindings, recordFile, requestPush, short, waitPush } from './push.mjs';
import { SECRET_RULES } from './secrets.mjs';
import { readJson, writeJsonAtomic } from './fsx.mjs';
import { laneLabel, supervisorLanes } from './lanes-state.mjs';
import { SESSION_ID, laneOfSession, refusedToLanes } from './owner-only.mjs';
import { msg } from './messages.mjs';
import { notify } from './notify.mjs';
import { itemText, recordedClass, rowOf, uatPlan } from './uat-classify.mjs';
import { deferUat, fixUat, ownerReports, ownerRequest, parseUat, recordUat, retestUat, settleUat, signUat } from './uat.mjs';
import { cleanupStand, evidenceDir, netViolations, prepareStand, readStandSecrets, standCheck, startStand } from './uat-stand.mjs';
import { stateSync } from './state-sync.mjs';
import { clean, openQuestions } from './view.mjs';
import { AGENT_ID, ASK_ID, QUESTION_ID, askOwner, classifyQuestions, liveAnswer, markDelivered, readAnswers, readQuestions, refreshQuestions, resetQuestions, rowsShown, stopQuestion } from './questions.mjs';
import { LIVE_CHECK_OPTION, leanReviewNext, loopSentence, ownerGapsText, reviewLoop, reviewVersions } from './review-loop.mjs';
import { agentTail, formatAgentTail } from './agent-tail.mjs';
import { GAP_STEPS, gapRound } from './gap-rounds.mjs';
import { attendedPhases } from './attend.mjs';
import { readJobStatus, setAsideOwnerAnswers, takeOwnerAnswers } from './run-status.mjs';
import { needsPrep } from './prep.mjs';
import { IntegrateRefused, droppedWords, integrateMain, lostWords, setMergeHold } from './integrate.mjs';
import { mainsWords } from './main-owns.mjs';
import { runList, sameMerge, settleGenerated, undoCut } from './list-merge.mjs';
import { slotForPhase, slotGit } from './slots.mjs';
import { ATTEST_USAGE, AttestRefused, attestRow, deferInLane } from './uat-attest.mjs';
import { leadsAt } from './lead.mjs';
import { AnswerRefused, QuestionChanged, answerQuestion, applyStandingRule, commitPendingAnswers, deliveries, describeAnswer, handPreAnswers, undoAutoAnswer, withdrawAnswer, withdrawable } from './answers.mjs';
import { logsDir } from './paths.mjs';
import { markPlanStarted, planTiming, prefixStepNote } from './phase-progress.mjs';
import { draftsGuard, draftsPlan, draftsSummary, finishReconcile, markDrafted, promote, readOutline, replan, startDraft, startReconcile } from './plan-drafts.mjs';

// Stage-2 subcommands. bin/turbo-run.mjs routes these names here.
export const PHASE_COMMANDS = new Set(['phase-step', 'staleness', 'gates', 'jobs', 'uat', 'state-sync', 'inbox', 'push-request', 'push-allow', 'questions', 'answer', 'prep-answer', 'ask', 'owner-gaps', 'agent-tail', 'integrate', 'plan-drafts', 'park', 'note']);

// No path separators: a phase id only ever names files inside turbo's own directories.
const PHASE_ID = /^[A-Za-z0-9._-]+$/;
// Flags whose next argument is their value. lib/cli-flags.mjs names each command's own, for bin: a value never reads as
// --project, and a flag the command does not know is refused there.
export const VALUE_FLAGS = new Set([
  '--project', '--done', '--note', '--results', '--log', '--attempt', '--at', '--check',
  '--class', '--preanswers', '--stop', '--agent', '--kind', '--question', '--delivered', '--path', '--option', '--text', '--by', '--rev',
  '--context', '--recommended', '--action', '--review', '--gap', '--sign', '--answer', '--command',
  // plan-drafts (Stage 5 §7): its --plan takes no value
  '--drafting', '--drafted', '--reconcile', '--reconciled', '--verdict', '--promote', '--replan', '--reason',
  // uat attest (--grep and --grep-absent repeat)
  '--commit', '--file', '--grep', '--grep-absent',
]);

class UsageError extends Error {}
export const usage = (text) => { throw new UsageError(text); };
export const fail = (text) => { throw new Error(text); };

// flags keeps a flag's last value; values every value of a flag that repeats (ask's --option), in order.
export function parseArgs(args) {
  const pos = [];
  const flags = new Map();
  const values = new Map();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (VALUE_FLAGS.has(a)) {
      const v = args[++i] ?? '';
      flags.set(a, v);
      values.set(a, [...(values.get(a) || []), v]);
    } else if (a.startsWith('--')) flags.set(a, true);
    else pos.push(a);
  }
  return { pos, flags, values };
}

export function phaseArg(pos, i, text) {
  const p = pos[i];
  if (!p || !PHASE_ID.test(p)) usage(text);
  return normalizePhaseId(p);
}

export const coreOrFail = (root) => gsdCoreDir(root) || fail('gsd-core not found (run turbo-run doctor)');
export const relTo = (root, p) => path.relative(root, p).split(path.sep).join('/');

// One entry per subcommand; later tasks add theirs.
export const HANDLERS = {
  'phase-step': phaseStep,
  staleness,
  gates,
  jobs,
  uat,
  'state-sync': syncState,
  inbox,
  'push-request': pushRequest,
  'push-allow': pushAllow,
  questions,
  answer,
  'prep-answer': prepAnswer,
  ask,
  'owner-gaps': ownerGaps,
  'agent-tail': agentTailCommand,
  integrate: integrateCommand,
  'plan-drafts': planDraftsCommand,
  park: parkCommand,
  note: noteCommand,
};

// live run 2026-11-11: the owner's «let the other phases go on» while a phase waits for them (lib/park.mjs).
const PARK_USAGE = 'park <phase> [--undo]';
// v0.11.10 (live run 2026-12-04: two controller sessions read «park» as «hold this phase back»; one parked a phase to
// get an install window and so released the phase after it): what park does not do, and what holds a run, in its output.
// (The scheduler never launches a parked phase; a lane of it already running goes on: lib/scheduler.mjs pickPhases.)
const parkHolds = (phase) => `parking does not hold the run: every phase after ${phase} stops waiting for it and may start now (${phase} itself is not launched while parked, and a lane of it that already runs goes on); only the run's range holds phases back: turbo-run stop, then turbo-run start --to <the last phase to run>`;
function parkCommand({ root, pos, flags, out, deps }) {
  const phase = phaseArg(pos, 0, PARK_USAGE);
  const lane = refusedToLanes(root, deps.env || process.env, { never: "parking a phase is the owner's; a lane never parks one", owners: "parking a phase is the owner's" }, deps);
  if (lane) {
    out(`refused: ${lane}`);
    return 1;
  }
  if (flags.has('--undo')) {
    const r = unparkPhase(root, phase);
    out(r.unparked ? `unparked phase ${phase}: the phases after it wait for it again (those already started go on)` : `phase ${phase} was not parked`);
    return 0;
  }
  const unknown = noSuchPhase(root, phase, { loadPhases: () => loadPhases(root, coreOrFail(root)).phases });
  if (unknown) fail(unknown);
  const r = parkPhase(root, phase, { by: 'session', now: deps.now ? deps.now() : new Date() });
  out(r.parked ? `parked phase ${phase}: the phases that wait for it may start at the supervisor's next check; its own questions stay open (undo: turbo-run park ${phase} --undo)` : `phase ${phase} is parked already (since ${r.mark.at})`);
  out(parkHolds(phase));
  return 0;
}

// live run 2026-11-10: the owner tells a running phase something it cannot see (the main branch already holds a fix):
// a note in its inbox, read before its next step and given to every role after it (lib/inbox.mjs, lib/roles.mjs).
// v0.13.2 (#59): --gap says that the note names faults of the phase: its points (a list in the text or in --file, else the
// whole text) each have to be confirmed closed by the phase's verification, or a gap round starts (lib/note-gaps.mjs).
const NOTE_USAGE = 'note <phase> <text> | note <phase> --gap (<text> | --file <file>)';
const NOTE_MAX = 2000;
const GAP_LIMITS = Object.freeze({ file: 64 * 1024, points: 60, point: 1000 });
// The steps of a phase that will still read a note written now (the reply said «every step after it», also to a phase whose
// last step had begun, and whoever wrote the note took it as delivered).
// -> { kind: 'none', why } | { kind: 'start' } | { kind: 'lean' | 'build', now: the step it is at, later: [steps], parts:
// the parts of the work that have not started, round: its card on goals not met waits, and Try again there is a gap round }
async function noteReaders(root, phase) {
  const lane = readLaneStatus(root, phase)?.status;
  const merged = ['merged', 'released'].includes(readJson(path.join(runDir(root), `p${phase}-merge.json`), null)?.state);
  let state = null;
  try {
    state = loadBuildState(runDir(root), phase);
  } catch { /* damaged: the build says so */ }
  const p = readProgress(root, phase);
  const { BUILD_STEPS } = state ? await import('./build.mjs') : { BUILD_STEPS: [] };
  const over = (s) => ['done', 'skipped'].includes(state.steps?.[s]?.state);
  const left = state ? BUILD_STEPS.filter((s, i) => i >= BUILD_STEPS.indexOf(state.step ?? 'begin') && !over(s)) : p.done.length ? STEPS.filter((s) => !p.done.includes(s)) : null;
  if (merged || lane === 'done') return { kind: 'none', why: 'it is finished' };
  if (left && !left.length) return { kind: 'none', why: lane === 'ready' ? 'its work is checked and waits for its merge' : 'all its steps are done' };
  if (!left) return { kind: 'start' };
  const parts = state && left[0] === 'build' ? Object.values(state.slices ?? {}).filter((s) => ['waiting', 'failed', 'blocked'].includes(s.state)).length : 0;
  const at = state?.steps?.[left[0]];
  return { kind: state ? 'build' : 'lean', now: left[0], later: left.slice(1), parts, round: at?.state === 'owner' && at.halt === 'verify' };
}
const andList = (xs) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}` : xs[0] ?? '');
function readersText(r) {
  if (r.kind === 'start') return 'it has not started yet: every step of it reads the note';
  const next = [...(r.parts ? [`${r.parts} part${r.parts === 1 ? '' : 's'} of the work not started yet`] : []), ...r.later];
  return `it is at step ${r.now}; ${next.length ? `the note is read by ${andList(next)}, and` : 'no step comes after it: the note is read only'} by a session of step ${r.now} that starts from now on${next.length ? '' : ', if one does'}; one that is running now goes on without it${r.round ? '; a card waits here: answered with Try again, the phase goes back to work, and the slicer, the builders and the review of that round read the note too' : ''}`;
}
async function noteCommand({ root, args, out, deps }) {
  const pos = positional('note', args);
  const phase = phaseArg(pos, 0, NOTE_USAGE);
  const lane = refusedToLanes(root, deps.env || process.env, { never: "a note is the owner's to a phase; a lane asks the owner with turbo-run ask instead" }, deps);
  if (lane) {
    out(`refused: ${lane}`);
    return 1;
  }
  const gap = args.includes('--gap');
  const at = args.indexOf('--file');
  let text = clean(pos.slice(1).join(' ')).trim();
  if (at >= 0) {
    if (!gap || text || !args[at + 1]) usage(NOTE_USAGE);
    const file = path.resolve(deps.cwd ?? process.cwd(), args[at + 1]);
    try {
      if (fs.statSync(file).size > GAP_LIMITS.file) fail(`${file} is larger than ${GAP_LIMITS.file / 1024} KB; nothing was sent`);
      text = clean(fs.readFileSync(file, 'utf8')).trim();
    } catch (err) {
      fail(err?.code ? `${file} cannot be read (${err.code}); nothing was sent` : err.message);
    }
  }
  if (!text) usage(NOTE_USAGE);
  if (!gap && [...text].length > NOTE_MAX) {
    out(`refused: the note is longer than ${NOTE_MAX} characters`);
    return 1;
  }
  const points = gap ? splitPoints(text) : [];
  const long = points.findIndex((p) => [...p].length > GAP_LIMITS.point);
  if (points.length > GAP_LIMITS.points || long >= 0) {
    out(`refused: ${long >= 0 ? `point ${long + 1} is longer than ${GAP_LIMITS.point} characters` : `the list has ${points.length} points, more than ${GAP_LIMITS.points}`}; nothing was sent: the verification answers each point by itself, so write them short, or in two notes`);
    return 1;
  }
  const rule = SECRET_RULES.find(([, re]) => re.test(text))?.[0];
  if (rule) {
    out(`refused: the note looks like it contains a secret (${rule}); nothing was sent: write it without the secret`);
    return 1;
  }
  const unknown = noSuchPhase(root, phase, { loadPhases: () => loadPhases(root, coreOrFail(root)).phases });
  if (unknown) fail(unknown);
  const readers = await noteReaders(root, phase);
  const none = readers.kind === 'none';
  if (gap && none) {
    out(`refused: nothing of phase ${phase} is left to check these points: ${readers.why}. Nothing was sent; what still holds needs a phase of its own, or a change by hand`);
    return 1;
  }
  const n = appendInbox(root, phase, { kind: 'note', by: 'owner', text, ...(gap ? { points } : {}) }, { now: deps.now ? deps.now() : new Date() }).seq;
  // #47 (a live run: a note written after a builder had started never reached that builder): the reply says so; #59: and
  // names the steps, or that there are none
  if (none) out(`noted for phase ${phase}, but no step of it is left to read the note: ${readers.why}. What it asks for needs a phase of its own, or a change by hand`);
  else out(`noted for phase ${phase}${gap ? ` as ${points.length === 1 ? 'a fault' : `${points.length} faults`} (${points.length === 1 ? `N${n}.1` : `N${n}.1 to N${n}.${points.length}`})` : ''}: ${readersText(readers)}`);
  if (gap) {
    const verified = !none && readers.kind === 'build' && !['start', 'verify'].includes(readers.now) && !readers.later.includes('verify');
    out(`each of them has to be confirmed closed by the goal check of the phase${verified ? ', which runs again for them before the next step' : ''}; what is not becomes a gap of its report and gets a gap round, whatever else the check finds`);
  }
  return 0;
}

// gsd-tools' JSON answer (printed without --raw), or null.
function gsdAnswer(text) {
  const at = text.indexOf('{');
  try {
    return at < 0 ? null : JSON.parse(text.slice(at));
  } catch {
    return null;
  }
}

const STATE_SYNC_USAGE = 'state-sync <phase> [--no-commit]';
function syncState({ root, pos, flags, out, err, deps }) {
  const phase = phaseArg(pos, 0, STATE_SYNC_USAGE);
  const gsd = deps.gsd || ((args) => gsdAnswer(gsdText(coreOrFail(root), root, args)));
  // Stage 6 §5.4: in lean mode STATE.md stays within lean.state_budget_kb (a config error: no budget)
  let budgetKb = null;
  try {
    const lean = leanSettings(loadConfig(root));
    if (lean.enabled) budgetKb = lean.stateBudgetKb;
  } catch {
    // the budget is lean mode's extra, never a reason for state-sync to fail
  }
  let r;
  try {
    const now = typeof deps.now === 'function' ? deps.now() : deps.now instanceof Date ? deps.now : new Date();
    r = stateSync({ root, phase, gsd, budgetKb, now, commit: !flags.has('--no-commit') });
  } catch (e) {
    // best effort: every caller is a stop or a step's end, which must not fail on it
    err(`warn: state-sync: ${String(e?.message ?? e).split(/\r?\n/)[0]}`);
    return 0;
  }
  const restored = r.restored?.length ? `; put back the text begin-phase replaced: ${r.restored.join(', ')}` : '';
  const outside = r.outside?.length ? `; not written, their first match lies outside Current Position: ${r.outside.join(', ')}` : '';
  if (r.repaired) out(`STATE.md: every plan of phase ${r.phase} has a summary; put back what begin-phase reset: ${r.fields.join(', ')}; ${r.commit}`);
  else out(r.synced ? `STATE.md: phase ${r.phase} executing, next plan ${r.next} (${r.at} of ${r.total}); ${r.commit}${restored}${outside}` : `STATE.md: left as it is (${r.reason})`);
  const t = r.trimmed;
  const kb = (bytes) => Math.ceil(bytes / 1024);
  if (t?.moved.length) out(`STATE.md: history trimmed to stay within ${budgetKb} KB (${t.moved.join(', ')}): ${kb(t.before)} → ${kb(t.after)} KB`);
  if (t?.over) err(`warn: STATE.md is ${kb(t.after)} KB, over its ${budgetKb} KB budget after trimming history: the rest is the current position and decisions`);
  return 0;
}

export async function runPhaseCommand(cmd, args, { root, out = (l) => process.stdout.write(`${l}\n`), err = (l) => process.stderr.write(`${l}\n`), deps = {} } = {}) {
  try {
    const handler = Object.hasOwn(HANDLERS, cmd) ? HANDLERS[cmd] : usage(`<${[...PHASE_COMMANDS].join('|')}> ... (unknown command ${cmd})`);
    return (await handler({ root, out, err, deps, args, ...parseArgs(args) })) ?? 0;
  } catch (e) {
    if (e instanceof UsageError) {
      err(`usage: turbo-run ${e.message}`);
      return 2;
    }
    err(`turbo-run ${cmd}: ${String(e?.message ?? e).split(/\r?\n/)[0]}`);
    return 1;
  }
}

// A YAML scalar as written after its key: a quoted one up to its closing quote, a plain one up to an inline comment
// (` #…`, as YAML and GSD's frontmatter reader take it).
function scalar(raw) {
  const v = raw.trim();
  const q = /^(["'])(.*?)\1/.exec(v);
  return q ? q[2] : v.replace(/(^|\s)#.*$/, '').trim();
}

// A YAML frontmatter key's plain value, or null.
function frontField(text, key) {
  const lines = String(text ?? '').split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return null;
  for (let i = 1; i < lines.length && lines[i].trim() !== '---'; i++) {
    const at = lines[i].indexOf(':');
    if (at > 0 && lines[i].slice(0, at) === key) return scalar(lines[i].slice(at + 1));
  }
  return null;
}

// What keeps the close step from being marked done, or null: VERIFICATION.md must read passed, and SECURITY.md, when
// the phase has one, must count no open threat. (GSD's uat-passed check needs gsd-tools: the skill runs it.)
export function closeBlocker(root, phase) {
  const dir = findPhaseDir(root, phase);
  const a = dir ? phaseArtifacts(dir) : {};
  const read = (name) => {
    try {
      return fs.readFileSync(path.join(dir, name), 'utf8');
    } catch {
      return null;
    }
  };
  const v = a.verification ? read(a.verification) : null;
  if (v === null) return 'no VERIFICATION.md';
  const status = frontField(v, 'status');
  if (status !== 'passed') return `VERIFICATION.md status is ${status || 'missing'}, not passed`;
  if (a.security) {
    const open = frontField(read(a.security), 'threats_open');
    if (!/^\d+$/.test(open ?? '')) return 'SECURITY.md threats_open is not a count';
    if (Number(open) > 0) return `SECURITY.md has ${Number(open)} open threat(s)`;
  }
  return null;
}

// The plan step's done check beyond GSD's has_plans (true from the first plan on): a chunked planning run that stopped
// part-way left an outline that is unfinished or lists plans not written yet. { why } when the set is incomplete,
// { ok } otherwise; without an outline has_plans decides alone.
export function planSetCheck(root, phase) {
  const dir = findPhaseDir(root, phase);
  const o = dir ? planOutline(dir) : { outlines: [] };
  if (!o.outlines.length) return { ok: 'no chunked plan outline (gsd-tools has_plans decides)' };
  const what = `GSD's chunked plan outline ${o.outlines.join(', ')}`;
  // GSD writes plans only after the outline is finished: plans beside an unfinished outline, or none of its plans among
  // the phase's plans, mean an outline an earlier planning run left (GSD reuses it only on a chunked resume)
  if (o.plans && (o.unfinished.length || (o.ids.length && o.missing.length === o.ids.length))) return { ok: `${what} does not match the phase's plans: a leftover of an earlier planning run (gsd-tools has_plans decides)` };
  if (o.unfinished.length) return { why: `GSD's chunked plan outline ${o.unfinished.join(', ')} is unfinished (no ## OUTLINE COMPLETE line)` };
  if (o.missing.length) return { why: `${what} lists ${o.ids.length} plans, ${o.missing.length} not written yet: ${o.missing.join(', ')}` };
  // Stage 5 §5.5 (B11): a plan of the set that came from a plan draft without a passed reconcile is no plan yet
  const drafts = draftsGuard(root, phase);
  if (drafts) return { why: drafts };
  return { ok: o.ids.length ? `${what} lists ${o.ids.length} plans, all written` : `${what} names no plan id turbo can read (gsd-tools has_plans decides)` };
}

// GSD 1.16's plan-phase runs its plan-checker (and the planner's revisions, steps 10-12) after the last plan's commit;
// only after them it records the planning (13b state.planned-phase, 13c roadmap.annotate-dependencies) and, with
// commit_docs, commits `docs(<padded phase>): create phase plan` (13d). A session cut before that leaves a whole plan set
// nobody checked. { state, line }: incomplete (planSetCheck), unchecked, complete. Checked: turbo's own record
// (recordPlanCheck, --plan-checked, which the skill writes once gsd-plan-phase returned or its checker pass ran) covering
// every plan file; GSD's create-phase-plan commit at or after the last commit of a plan file (planned by hand, or by a
// session cut after it); GSD's checker off (plan_checker, else workflow.plan_check, false: the keys GSD reads); a phase
// whose execution began (a plan summary: planned before turbo kept the record, or checked then).
export function planCheckState(root, phase) {
  const set = planSetCheck(root, phase);
  if (set.why) return { state: 'incomplete', line: `plan set incomplete: ${set.why}` };
  const dir = findPhaseDir(root, phase);
  const plans = dir ? planFileNames(dir) : [];
  const done = (how) => ({ state: 'complete', line: `plan set complete: ${set.ok}; plan check: ${how}` });
  if (!plans.length) return done('no plan files (gsd-tools has_plans decides)');
  if (anySummary(dir)) return done('execution has begun (a plan has its SUMMARY)');
  if (gsdPlanChecker(root) === false) return done("off in GSD's config (plan_checker / workflow.plan_check false)");
  const rec = readProgress(root, phase).checks.plan;
  const later = rec ? plans.filter((f) => !rec.plans.includes(f)) : plans;
  if (rec && !later.length) return done(`verdict recorded ${rec.at}${rec.note ? ` (${rec.note})` : ''}`);
  const created = createPlanCommit(root, phase, dir, plans);
  if (created) return done(`GSD's commit ${created.slice(0, 12)} (create phase plan) follows the last plan's commit`);
  if (!rec) return { state: 'unchecked', line: `plan set unchecked: ${set.ok}; no plan-checker verdict on record for its ${plans.length} plan(s) and no create-phase-plan commit after them (a session may have stopped before GSD's plan-checker ran)` };
  return { state: 'unchecked', line: `plan set unchecked: ${later.join(', ')} written after the plan-checker's verdict of ${rec.at}` };
}

// GSD's checker switch as GSD 1.16 reads the project config (config-loader: the flat plan_checker, else
// workflow.plan_check); undefined when neither is set (GSD's default: on).
function gsdPlanChecker(root) {
  const c = readJson(path.join(root, '.planning', 'config.json'), null);
  if (!c || typeof c !== 'object') return undefined;
  return c.plan_checker !== undefined ? c.plan_checker : c.workflow?.plan_check;
}

// GSD's step 13d commit, `docs(<padded phase>): create phase plan`, at or after the newest commit that touched a plan
// file of the phase (walking back from HEAD to that commit, itself included): its sha, else null (no git, no commit).
// GSD's step 13d commit (plan-phase.md: --files <phase dir>/*-PLAN.md .planning/STATE.md .planning/ROADMAP.md, after
// state.planned-phase) changes STATE.md and adds no plan file; a gsd-planner's own git_commit (gsd-planner.md: the
// phase's PLAN files and ROADMAP.md, never STATE.md) adds its plan, or in a concurrent chunked run, when another
// planner's commit took its plan, holds ROADMAP.md alone (Stage 5 reviews I3, I-b).
function stepThirteenCommit(git, sha) {
  const changed = String(git(['diff-tree', '--no-commit-id', '-r', '--root', '--name-only', '-z', sha])).split('\0').filter(Boolean);
  const added = String(git(['diff-tree', '--no-commit-id', '-r', '--root', '--diff-filter=A', '--name-only', '-z', sha])).split('\0');
  const addsPlan = added.some((f) => /-PLAN\.md$/i.test(f) || /(?:^|\/)plans\/[^/]+\.md$/i.test(f));
  return !addsPlan && changed.some((f) => /(?:^|\/)\.planning\/STATE\.md$/.test(f));
}
function createPlanCommit(root, phase, dir, plans) {
  try {
    const git = gitRunner(root);
    const rel = plans.map((f) => path.relative(root, path.join(dir, f)).replace(/\\/g, '/'));
    const last = String(git(['log', '-1', '--format=%H', '--', ...rel])).trim();
    if (!last) return null;
    const want = normalizePhaseId(phase);
    for (const line of String(git(['log', '--format=%H%x09%s', '-n', '2000', 'HEAD'])).split('\n')) {
      const [sha, subject = ''] = line.split('\t');
      const m = /^docs\(([^)\s]+)\): create phase plan\b/.exec(subject);
      // a gsd-planner's own git_commit has the same subject: only GSD's step 13d commit counts (stepThirteenCommit)
      if (m && normalizePhaseId(m[1]) === want && stepThirteenCommit(git, sha)) return sha;
      if (sha === last) break;
    }
  } catch {
    // no git or no history: turbo's own record decides
  }
  return null;
}

const PHASE_STEP_USAGE = 'phase-step <phase> [--done <step> [--note <text>] | --attempt <step> | --check plan | --plan-checked [--note <text>] | --reset] [--json] | phase-step <phase> --prep [--done <step> [--note <text>]] [--json]';
function phaseStep({ root, pos, flags, out, err }) {
  const text = PHASE_STEP_USAGE;
  const phase = phaseArg(pos, 0, text);
  if (flags.has('--prep')) return prepStep({ phase, root, flags, out, err, text });
  if (flags.has('--check')) {
    if (flags.get('--check') !== 'plan') usage(text);
    out(`phase ${phase}: ${planCheckState(root, phase).line}`);
    return 0;
  }
  // the plan-checker gave its verdict on the phase's whole plan set (the skill's step plan)
  if (flags.has('--plan-checked')) {
    const set = planSetCheck(root, phase);
    if (set.why) fail(`phase ${phase}: no plan check to record: plan set incomplete: ${set.why}`);
    const dir = findPhaseDir(root, phase);
    const plans = dir ? planFileNames(dir) : [];
    if (!plans.length) fail(`phase ${phase}: no plan check to record: the phase has no plan files`);
    const rec = recordPlanCheck(root, phase, { plans, note: String(flags.get('--note') || '') });
    out(`phase ${phase}: plan check recorded for ${rec.plans.length} plan(s)`);
    return 0;
  }
  if (flags.has('--reset')) {
    resetProgress(root, phase);
    const aside = setAsideOwnerAnswers(root, phase);
    // the merge and the build of the phase that had this number
    const round = setAsideRound(root, phase);
    const old = resetQuestions(root, phase);
    // set aside either way; a commit that cannot be made now (a merge holds the lock) is the next answer's or merge's
    if (old) try { commitPendingAnswers(root, { lock: true, message: `docs(turbo): the answers to an earlier phase ${phase} set aside` }); } catch (err) { out(`warn: the answers file is not committed (${String(err?.message ?? err).split(/\r?\n/)[0]}); the next answer or merge commits it`); }
    out(`phase ${phase}: progress reset${old ? `; ${old} answer(s) to the questions of an earlier phase ${phase} no longer count` : ''}${aside ? `; the owner's answers to an earlier prep of phase ${phase} are set aside in .planning/turbo/run/${aside}` : ''}${round ? `; what turbo kept of an earlier phase ${phase} (its merge, its build) is set aside in ${round}` : ''}`);
    return 0;
  }
  if (flags.has('--attempt')) {
    const step = String(flags.get('--attempt'));
    if (!step) usage(text);
    // spec §8 (S4): execute's and uat's gap-closure rounds: at most gap_rounds, each with new evidence
    if (GAP_STEPS.includes(step)) {
      const r = gapRound(root, phase, step, { config: loadConfig(root) });
      const resumed = r.resumed.length ? ` (round ${r.n} resumed: its gap plans ${r.resumed.join(', ')} have no SUMMARY yet)` : '';
      out(`attempt ${step} ${r.n} of ${r.max}: ${r.go ? `go${resumed}` : `stop: ${r.reason}`}`);
      return 0;
    }
    out(`attempt ${step} ${countAttempt(root, phase, step)}`);
    return 0;
  }
  let p = readProgress(root, phase);
  if (flags.has('--done')) {
    const step = String(flags.get('--done'));
    // Stage 4 §7.2: in a slot the supervisor marks integrate done once it merged the phase and its CI is green
    if (step === 'integrate' && isSlot(root)) fail(`phase ${phase}: step integrate is marked by the supervisor after it merges the phase into main; report ready with turbo-run lane-status ${phase} ready --base <sha>`);
    // review 1: close is the phase's last gate; a lane that marks it done past a failed verification or an open
    // threat (an owner's "go on", say) is refused here
    const why = step === 'close' ? closeBlocker(root, phase) : null;
    if (why) fail(`phase ${phase} cannot close: ${why}`);
    // a lane interrupted inside chunked planning resumes it instead of executing part of the plans
    // ... and one cut between the last plan's commit and GSD's plan-checker runs the checker pass first
    const plans = step === 'plan' && nextStep(readProgress(root, phase)) === 'plan' ? planCheckState(root, phase) : null;
    if (plans?.state === 'incomplete') fail(`phase ${phase} cannot finish planning: ${plans.line.replace(/^plan set incomplete: /, '')}`);
    if (plans?.state === 'unchecked') fail(`phase ${phase} cannot finish planning: ${plans.line.replace(/^plan set unchecked: /, '')}; run GSD's plan-checker over the plans, then turbo-run phase-step ${phase} --plan-checked`);
    // Stage 6 L2 (D10): lean is pinned when execution starts, so a later change of lean.enabled leaves the phase alone
    // (first: a stop between the two would otherwise leave a lean phase without its pin, and so without lean)
    if (step === 'gates-off' && nextStep(readProgress(root, phase)) === 'gates-off') pinLean(root, phase, leanOf(root, phase, err));
    p = completeStep(root, phase, step, { note: String(flags.get('--note') || '') });
  }
  if (flags.get('--done') === 'plan') measurePlanning(root, phase);
  // outside a slot (lanes.mode checkout, a hand run) there is nothing to integrate: the step passes as soon as it is next.
  // Review I6: not for a phase whose job runs in a slot, when the owner runs this in the control root (shared progress)
  if (nextStep(p) === 'integrate' && !isSlot(root) && !slotForPhase(root, loadConfig(root), phase)) p = completeStep(root, phase, 'integrate', { note: 'not a slot: nothing to integrate (checkout mode)' });
  const next = nextStep(p);
  if (next === 'plan') markPlanStarted(root, phase);
  if (flags.has('--json')) out(JSON.stringify({ phase, done: p.done, next, steps: STEPS, attempts: p.attempts, timings: { plan: planTiming(root, phase) } }));
  else {
    if (leanOf(root, phase, err)) out('lean: on');
    out(`phase ${phase}: next ${next ?? 'none'}${p.done.length ? ` (done: ${p.done.join(', ')})` : ''}`);
  }
  return 0;
}

// Stage 6 L2: whether phase N runs lean (phaseLean). A config turbo cannot read leaves it off, with a warning.
function leanOf(root, phase, err) {
  try {
    return phaseLean(root, phase);
  } catch (e) {
    err?.(`warn: lean: ${String(e?.message ?? e).split(/\r?\n/)[0]}`);
    return false;
  }
}

// Stage 5 §5.8 (B12): the plan step's measurement line, once the step is done: its wall clock from the first time
// phase-step named it next, and how the plans were written (draftsSummary), in the control root's supervisor.log and
// before the lane's own note of the step.
function measurePlanning(root, phase) {
  const t = planTiming(root, phase);
  const clock = t.ms === null ? 'wall clock unknown' : `${Math.floor(t.ms / 3600000)}h${String(Math.floor(t.ms / 60000) % 60).padStart(2, '0')}m wall clock`;
  const line = `phase ${phase} plan: ${clock} · ${draftsSummary(root, phase)}`;
  try {
    fs.mkdirSync(logsDir(root), { recursive: true });
    fs.appendFileSync(path.join(logsDir(root), 'supervisor.log'), `${new Date().toISOString()} ${line}\n`);
  } catch { /* the log is best-effort */ }
  prefixStepNote(root, phase, 'plan', line);
}

// Stage 5 §5, §7: the lane's plan drafts (lib/plan-drafts.mjs), one action per call. A refusal prints refused: <why>
// and exits 1: the lane then takes GSD's own path for that plan.
const PLAN_DRAFTS_USAGE = 'plan-drafts <phase> --plan [--json] | --drafting <id> | --drafted <id> | --reconcile <id> | --reconciled <id> --verdict passed|failed [--reason <text>] | --promote <id> | --replan <id> [--reason <text>]';
const DRAFT_ACTIONS = ['--plan', '--drafting', '--drafted', '--reconcile', '--reconciled', '--promote', '--replan'];
const idsOrNone = (ids) => (ids.length ? ids.join(', ') : 'none');

function planDraftsCommand({ root, pos, flags, out }) {
  const phase = phaseArg(pos, 0, PLAN_DRAFTS_USAGE);
  const actions = DRAFT_ACTIONS.filter((a) => flags.has(a));
  if (actions.length !== 1) usage(PLAN_DRAFTS_USAGE);
  const action = actions[0];
  if (flags.has('--verdict') !== (action === '--reconciled')) usage(PLAN_DRAFTS_USAGE);
  if (flags.has('--reason') && !['--reconciled', '--replan'].includes(action)) usage(PLAN_DRAFTS_USAGE);
  const refused = (why) => {
    out(`refused: ${why}`);
    return 1;
  };
  if (action === '--plan') {
    const r = draftsPlan(root, phase, { config: loadConfig(root) });
    if (flags.has('--json')) {
      out(JSON.stringify(r));
      return 0;
    }
    out(r.use ? `drafts on: ${r.waves.length} waves, ${r.waves.flat().length} plans · draft now: ${idsOrNone(r.draftNow)} · left to GSD: ${idsOrNone(r.rest)}` : `drafts off: ${r.why}`);
    for (const f of r.removed) out(`removed: ${f} (a draft an agent wrote into the phase directory)`);
    if (r.commitFirst.length) out(`commit first: ${r.commitFirst.join(', ')}`);
    return 0;
  }
  const id = String(flags.get(action));
  const ol = readOutline(root, phase);
  if (!id || ol.why || !ol.rows.some((r) => r.id === id)) usage(`${PLAN_DRAFTS_USAGE} (${id || '<id>'}: not a plan id of the phase's outline${ol.why ? `: ${ol.why}` : ''})`);
  if (action === '--drafting') {
    const r = startDraft(root, phase, id, { config: loadConfig(root) });
    if (r.refused) return refused(r.refused);
    out(r.paragraph);
    return 0;
  }
  if (action === '--drafted') {
    const r = markDrafted(root, phase, id);
    if (r.refused) return refused(r.refused);
    out(`drafted ${id}`);
    return 0;
  }
  if (action === '--reconcile') {
    const r = startReconcile(root, phase, id);
    if (r.refused) return refused(r.refused);
    out(r.gsd ? `use: gsd (${r.gsd})` : r.block);
    return 0;
  }
  if (action === '--reconciled') {
    const verdict = String(flags.get('--verdict'));
    if (!['passed', 'failed'].includes(verdict)) usage(PLAN_DRAFTS_USAGE);
    const r = finishReconcile(root, phase, id, verdict, { reason: String(flags.get('--reason') || '') });
    if (r.refused) return refused(r.refused);
    out(`${r.ok} ${id}`);
    return 0;
  }
  if (action === '--promote') {
    const r = promote(root, phase, id);
    if (r.refused) return refused(r.refused);
    out(`promoted ${id}: ${r.promoted}`);
    return 0;
  }
  const r = replan(root, phase, id, { reason: String(flags.get('--reason') || '') });
  out(`replanned ${id}`);
  for (const f of r.removed) out(`removed: ${f} (a draft an agent wrote into the phase directory)`);
  return 0;
}

// spec §6.1 (L3, D1): /turbo-prep's own record of freshness, discuss and prologue.
function prepStep({ phase, root, flags, out, err, text }) {
  if (flags.has('--attempt') || flags.has('--reset')) usage(text);
  let p = readPrepProgress(root, phase);
  if (flags.has('--done')) p = completePrepStep(root, phase, String(flags.get('--done')), { note: String(flags.get('--note') || '') });
  const next = nextPrepStep(p);
  if (flags.has('--json')) out(JSON.stringify({ phase, prep: true, done: p.done, next, steps: [...PREP_STEPS] }));
  else {
    if (leanOf(root, phase, err)) out('lean: on');
    out(`phase ${phase}: prep next ${next ?? 'none'}${p.done.length ? ` (done: ${p.done.join(', ')})` : ''}`);
  }
  return 0;
}

const QUESTIONS_USAGE = 'questions <phase> [--json] | questions <phase> --class <id>=<class>[,<id>=<class>…] | questions <phase> --preanswers <plan> | questions <phase> --stop <id> --agent <agent id> [--unmet] [--kind human-verify|human-action] [--question <text> [--context <text>]] | questions <phase> --deliver [--json] | questions <phase> --delivered <id> --path same-agent|continuation|lane | questions --open [--json]';
const ANSWER_USAGE = 'answer <phase> <question id> (--option <k> [--text <condition>] | --text <text>) --by <session|pane|agent> [--rev <n>] | answer <phase> <question id> --undo [--by <session|pane>]';
// v0.13.3: an answer from Telegram is recorded by the supervisor itself, which saw who pressed (lib/telegram.mjs record); the
// command took anybody's word for it, and the answers file then named a channel nobody had used
const NOT_TELEGRAM = 'an answer given in Telegram is recorded by turbo itself, from the message it got; what the owner told you is --by session';

// A lane works in this checkout when the supervisor runs and has one, whatever its phase: the lane then commits the
// whole answers directory at its step boundaries (an answer to another phase included), and turbo-run answer commits
// nothing, so two git commits never race in the shared checkout; otherwise turbo-run answer commits it (spec §5.4).
// spec §8 (S4): while a phase is attended no lane runs (attend stopped them, and a supervisor started meanwhile holds
// every lane), so the owner's session commits its answers itself
// Stage 4 (L0 D14): slots-mode lanes (supervisor.json lanes) work in their own clones, never here: false for them.
export function laneRuns(root, deps) {
  const sup = readJson(path.join(runDir(root), 'supervisor.json'), null);
  return Boolean(sup?.lane) && Boolean(deps.supervisorAlive?.()) && !attendedPhases(root).length;
}

// An answered question names its answer, channel and time: what an attended sitting takes ahead (a released stop keeps it).
const answerOf = (a) => (a ? ` (${clean(String(a.label ?? a.answer ?? '')).replace(/\s+/g, ' ').trim().slice(0, 60)}, ${clean(a.by)}, ${clean(a.at)})` : '');
function questionLine(q) {
  const cls = q.classified ? `class ${q.class}${q.topic ? `:${q.topic}` : ''}` : 'unclassified';
  return `${q.id} · ${q.kind} · ${q.state}${answerOf(q.answer)}${q.stopped ? ' (stopped)' : ''} · ${cls} · ${q.question}`;
}

// The lane's side of the owner questions (spec §5.1–§5.3, §5.5): list and classify, the pre-answers for a plan, a
// stop at a checkpoint, the answers to deliver and their delivery. --open lists every phase's open questions.
function questions({ root, pos, flags, out, err, deps }) {
  if (flags.has('--open')) {
    const list = openQuestions(root);
    out(flags.has('--json') ? JSON.stringify(list) : list.length ? list.map((q) => `p${q.phase} ${questionLine(q)}`).join('\n') : 'no open questions');
    return 0;
  }
  const phase = phaseArg(pos, 0, QUESTIONS_USAGE);
  const config = loadConfig(root);
  const now = deps.now ? deps.now() : new Date();
  const laneRunning = laneRuns(root, deps);
  // (v0.13.3: the rule is the owner's, so it is read where they set it: the main checkout, never a lane's copy of the config)
  const standing = ({ left } = {}) => applyStandingRule({ root, phase, config: isSlot(root) ? loadConfig(stateRoot(root)) : config, now, laneRunning, ...(left ? { left } : {}), ...(deps.commit ? { commit: deps.commit } : {}) });
  if (flags.has('--preanswers')) {
    const plan = String(flags.get('--preanswers'));
    if (!QUESTION_ID.test(plan)) usage(QUESTIONS_USAGE);
    // whoever asks for them hands them to an executor (skills turbo-phase, attend): taken from here on
    const text = handPreAnswers(root, phase, plan, { now });
    if (text) out(text);
    return 0;
  }
  if (flags.has('--deliver')) {
    const list = deliveries(root, phase);
    if (flags.has('--json')) out(JSON.stringify(list));
    else if (!list.length) out(`phase ${phase}: nothing to deliver`);
    else for (const d of list) out(`${d.id} · ${d.lane ? 'your own question (take it yourself, no agent)' : `plan ${d.plan} task ${d.task} · agent ${d.agentId}`}\n  message: ${d.message}`);
    return 0;
  }
  if (flags.has('--delivered')) {
    const q = markDelivered(root, phase, String(flags.get('--delivered')), String(flags.get('--path') || ''), { now });
    out(`${q.id}: delivered (${q.delivery.path})`);
    return 0;
  }
  if (flags.has('--stop')) {
    const r = stopQuestion(root, phase, String(flags.get('--stop')), {
      agentId: String(flags.get('--agent') || ''),
      unmet: flags.has('--unmet'),
      kind: flags.has('--kind') ? String(flags.get('--kind')) : null,
      question: String(flags.get('--question') || ''),
      context: String(flags.get('--context') || ''),
      lang: config.lang,
      now,
    });
    const id = r.question.id;
    out(r.status === 'answered' || standing().includes(id)
      ? `answered: ${id}; deliver it now (turbo-run questions ${phase} --deliver)`
      : r.question.diagnosis
        ? `stopped: ${id} waits for the owner, its card in your words (diagnosis ${r.question.diagnosis}${r.question.diagnosis > 1 ? ': the same failure again' : ''}); stop for the owner with the reason: owner question ${id}${r.question.diagnosis > 1 ? ': <your diagnosis in one line>' : ''}`
        : `stopped: ${id} waits for the owner; stop for the owner with the reason: owner question ${id}`);
    return 0;
  }
  if (flags.has('--class')) classifyQuestions(root, phase, String(flags.get('--class')));
  else {
    // v0.13.2: run in the project folder (the owner's assistant looks a card up), the plans are read where the phase's
    // lane works
    const plans = isSlot(root) ? root : slotForPhase(root, config, phase)?.path ?? root;
    refreshQuestions(plans, phase, { lang: config.lang, warn: (line) => err(`warn: ${line}`) });
  }
  standing({ left: (id, why) => err(`note: ${id} is classed a deploy consent, but the owner's standing deploy rule does not answer it (${why}): the owner is asked`) });
  const list = readQuestions(root, phase);
  if (flags.has('--json')) out(JSON.stringify(list));
  else {
    const count = (s) => list.filter((q) => q.state === s).length;
    out(`phase ${phase}: ${list.length} question(s) · ${count('open')} open · ${count('answered')} answered · ${count('deferred')} deferred`);
    for (const q of list) out(`  ${questionLine(q)}`);
  }
  return 0;
}

const NEVER_ANSWERS = "a lane never answers the owner's questions; the owner answers them (/turbo-autonomous answer, the turbo-view pane or Telegram)";

// The single arbiter for the owner's answers (spec §5.3): the first answer wins. --rev is the question's revision the
// channel showed; another revision records nothing (exit 4). Never from inside a lane.
function answer({ root, pos, flags, out, deps }) {
  const phase = phaseArg(pos, 0, ANSWER_USAGE);
  const id = pos[1];
  if (flags.has('--undo')) return undoAnswer({ root, phase, id, flags, out, deps });
  const by = String(flags.get('--by') || '');
  if (by === 'telegram') {
    out(`refused: ${NOT_TELEGRAM}`);
    return 1;
  }
  const hasOption = flags.has('--option');
  // review of 0.11.10: --text with --option is a condition given with that option (delivered with it); --text alone the
  // answerer's own words
  if (!id || !QUESTION_ID.test(id) || !['session', 'pane', 'agent'].includes(by) || (!hasOption && !flags.has('--text'))) usage(ANSWER_USAGE);
  const option = hasOption ? Number(flags.get('--option')) : null;
  if (hasOption && !(Number.isInteger(option) && option >= 1)) usage(ANSWER_USAGE);
  const rev = flags.has('--rev') ? Number(flags.get('--rev')) : null;
  if (rev !== null && !(Number.isInteger(rev) && rev >= 1)) usage(ANSWER_USAGE);
  const env = deps.env || process.env;
  // F1, #43 and, since v0.13.3, every card (lib/owner-only.mjs)
  const card = readQuestions(root, phase).find((q) => q.id === id);
  const signs = Array.isArray(card?.sign);
  const lane = refusedToLanes(root, env, {
    never: NEVER_ANSWERS,
    owners: `${signs ? 'a sign-off card' : card?.push ? 'a card that allows a refused push' : card?.options?.some((o) => o.accepts === true) ? 'a card that accepts verification gaps' : 'a question to the owner'} is the owner's to answer (/turbo-autonomous answer, the turbo-view pane or Telegram)`,
  }, deps);
  if (lane) {
    out(`refused: ${lane}`);
    return 1;
  }
  // the answer to a sign-off card keeps the session for turbo-run uat sign
  const session = signs && SESSION_ID.test(String(env.CLAUDE_CODE_SESSION_ID ?? '')) ? String(env.CLAUDE_CODE_SESSION_ID) : null;
  let r;
  try {
    r = answerQuestion({
      root, phase, id, option, text: hasOption ? null : String(flags.get('--text')), by, rev, session,
      ...(hasOption && flags.has('--text') ? { condition: String(flags.get('--text')) } : {}),
      now: deps.now ? deps.now() : new Date(), laneRunning: laneRuns(root, deps), ...(deps.commit ? { commit: deps.commit } : {}),
    });
  } catch (err) {
    if (err instanceof QuestionChanged) {
      out(`changed: ${err.message}`);
      return 4;
    }
    if (!(err instanceof AnswerRefused)) throw err;
    out(`refused: ${err.message}`);
    return 1;
  }
  if (r.status === 'already') {
    out(`already answered: ${describeAnswer(r.record)}`);
    // for the user's own session alone: the pane reads the whole output as its one line
    if (by === 'session' && withdrawable(readQuestions(root, phase).find((q) => q.id === id), r.record)) out(`nothing has acted on that answer yet: when the owner changed their mind, turbo-run answer ${phase} ${id} --undo takes it back and opens the question again`);
    return 3;
  }
  // the park option: nothing recorded, the question stays open
  if (r.status === 'parked') {
    out(`parked phase ${phase}${r.fresh ? '' : ' (already)'}: the phases that wait for it may start; ${id} stays open, answer it when you are ready (undo: turbo-run park ${phase} --undo)`);
    out(parkHolds(phase));
    return 0;
  }
  out(`answered ${id}: ${describeAnswer(r.record)}${r.commit ? ` · ${r.commit}` : ''}`);
  return 0;
}

// v0.4.0: turbo-run answer N <id> --undo, the owner's: takes back an answer turbo took by itself (by auto). Not yet
// delivered: the question opens again; delivered: the lane gets an owner-correction in its inbox (answers.mjs).
// v0.13.2: and the owner's own answer given ahead, while nothing has taken it (withdrawAnswer). --by: the channel they took
// it back through (session by default). Never a lane's, a prep's or a build session's (lib/owner-only.mjs).
function undoAnswer({ root, phase, id, flags, out, deps }) {
  const by = flags.has('--by') ? String(flags.get('--by')) : 'session';
  if (by === 'telegram') {
    out(`refused: ${NOT_TELEGRAM}`);
    return 1;
  }
  if (!id || !QUESTION_ID.test(id) || !['session', 'pane', 'agent'].includes(by) || ['--option', '--text', '--rev'].some((f) => flags.has(f))) usage(ANSWER_USAGE);
  const lane = refusedToLanes(root, deps.env || process.env, { never: NEVER_ANSWERS, owners: "taking an answer back is the owner's" }, deps);
  if (lane) {
    out(`refused: ${lane}`);
    return 1;
  }
  const now = deps.now ? deps.now() : new Date();
  const commit = { laneRunning: laneRuns(root, deps), ...(deps.commit ? { commit: deps.commit } : {}) };
  if (OWNER_CHANNELS.includes(liveAnswer(readAnswers(root, phase), id)?.by)) {
    const { lang } = loadConfig(root);
    try {
      const w = withdrawAnswer({ root, phase, id, by, lang, now, ...commit });
      const said = String(w.record.label ?? w.record.answer).replace(/\s+/g, ' ').slice(0, 100);
      out(`reopened ${id}: ${lang === 'ru' ? `ваш ответ «${said}» отменён и больше не действует; вопрос снова открыт и ждёт вас, сам turbo на него не ответит` : `your answer “${said}” is taken back and counts no more; the question is open again and waits for you, turbo will not answer it by itself`}${w.commit ? ` · ${w.commit}` : ''}`);
      return 0;
    } catch (err) {
      if (!(err instanceof AnswerRefused)) throw err;
      out(`refused: ${err.message}`);
      return 1;
    }
  }
  let r;
  try {
    r = undoAutoAnswer({ root, phase, id, now, ...commit });
  } catch (err) {
    if (!(err instanceof AnswerRefused)) throw err;
    out(`refused: ${err.message}`);
    return 1;
  }
  const what = `the automatic answer${r.record.label ? ` (${r.record.label})` : ''}`;
  if (r.status === 'reopened') {
    out(`reopened ${id}: ${what} is taken back; the question is open again and waits for your answer${r.commit ? ` · ${r.commit}` : ''}`);
    if (r.inbox) out('the phase also got a note in its inbox, in case an executor already holds it');
    return 0;
  }
  // review I1: say what really happens to an answer already taken
  const sup = readJson(path.join(runDir(root), 'supervisor.json'), null);
  const live = Boolean(deps.supervisorAlive?.()) && supervisorLanes(sup, root).some((l) => l.job === 'phase' && l.phase === String(phase));
  if (r.markup) out(`noted ${id}: the lane markup already took ${what}; to undo it, revert the commit of its decision record (.planning/turbo/DECISIONS.md or .planning/decisions/) and the ROADMAP change it made`);
  else if (live) out(`noted ${id}: phase ${phase} already took ${what}; it got your correction in its inbox and will ask you whether to keep that result or redo that part`);
  else out(`noted ${id}: phase ${phase} already took ${what} and no lane runs it now; your correction waits in its inbox for its next run, and the work done with that answer is in its commits`);
  return 0;
}

// The owner's answers to the questions a prep stopped for (lane-status owner-needed): no card carries them, so no answer
// N <id> takes them, and turbo never guesses that they are there. Kept beside the questions, they make the prep due again
// (lib/run-status.mjs takeOwnerAnswers). The channels are answer's own; a prep stops for product decisions only, so the
// assistant's own judgment (agent) is refused, as it is wherever a card takes the owner's decision, and turbo's own
// sessions (lib/owner-only.mjs).
const PREP_ANSWER_USAGE = 'prep-answer <phase> (--file <answers file> | --text <text>) --by <session|pane>';
function prepAnswer({ root, pos, flags, out, deps }) {
  const phase = phaseArg(pos, 0, PREP_ANSWER_USAGE);
  const by = String(flags.get('--by') || '');
  const from = flags.has('--file') ? String(flags.get('--file')) : null;
  if (pos.length !== 1 || (from === null) === !flags.has('--text') || !(OWNER_CHANNELS.includes(by) || by === 'agent')) usage(PREP_ANSWER_USAGE);
  const refuse = (why) => {
    out(`refused: ${why}`);
    return 1;
  };
  if (by === 'telegram') return refuse(NOT_TELEGRAM);
  const lane = refusedToLanes(root, deps.env || process.env, { never: "a lane never answers the owner's questions; the owner answers them and their own session records it", owners: "what a prep stops for is the owner's to answer" }, deps);
  if (lane) return refuse(lane);
  if (by === 'agent') return refuse("what a prep stops for is the owner's own decision, never the assistant's: ask the owner, then give their answers with --by session");
  const rec = readJobStatus(root, { kind: 'prep', phase });
  if (rec?.status !== 'owner-needed') return refuse(`no prep of phase ${phase} waits for the owner (${rec ? `its record says ${rec.status}` : 'it has no record'})`);
  if (!needsPrep(root, phase)) return refuse(`phase ${phase} has its CONTEXT.md already, so nothing discusses it again: write the answers there`);
  let text = String(flags.get('--text') ?? '');
  if (from !== null) {
    try {
      text = fs.readFileSync(from, 'utf8').replace(/^\uFEFF/, '');
    } catch (err) {
      return refuse(`the answers file ${from} cannot be read: ${String(err?.message ?? err).split(/\r?\n/)[0]}`);
    }
  }
  text = clean(text.replace(/\r\n?/g, '\n')).trim();
  if (!text) return refuse('the answers are empty');
  const rule = SECRET_RULES.find(([, re]) => re.test(text))?.[0];
  if (rule) return refuse(`the answers look like they contain a secret (${rule}); nothing was recorded: write them without the secret`);
  const kept = takeOwnerAnswers(root, phase, { text, by, now: deps.now ? deps.now() : new Date() });
  try {
    fs.mkdirSync(logsDir(root), { recursive: true });
    fs.appendFileSync(path.join(logsDir(root), 'supervisor.log'), `${kept.at} phase ${phase}: the owner's answers to what its prep stopped for are in (${by}): its prep is due again\n`);
  } catch { /* the answers are kept; the log line is only a trace */ }
  out(`prep ${phase}: the owner's answers are kept in ${kept.file} (${by}, ${kept.at}); the phase is prepared again in its turn${deps.supervisorAlive?.() ? '' : ' once a supervisor runs (turbo-run start)'}`);
  return 0;
}

const ASK_USAGE = 'ask <phase> --question <text> [--context <text>] --option "<label>|<description>" (2 to 4 times) --recommended <n> [--about-review] [--auto-ok] [--keep-running] [--json] | ask <phase> --action <text> [--context <text>] [--json] | ask <phase> --sign <test>[,<test>...] --question <text> [--context <text>] [--json]';

// v0.3.3 (D2, D7): the lane's stop for the owner, asked as an owner question in plain words (a decision with 2-4
// options, or owner-only work), and the lane's needs-owner record. --about-review: a question about review findings
// says so when the review keeps finding new edges in the same code, and offers the live check.
function ask({ root, pos, flags, values, out, deps }) {
  const phase = phaseArg(pos, 0, ASK_USAGE);
  const action = flags.has('--action') ? String(flags.get('--action')) : null;
  if ((action === null) === !flags.has('--question') || (action !== null && flags.has('--about-review'))) usage(ASK_USAGE);
  // F1: a sign-off card takes turbo's options (accept, not now) and is never answered automatically
  const sign = flags.has('--sign') ? String(flags.get('--sign')) : null;
  if (sign !== null && (action !== null || !/^\d+(,\d+)*$/.test(sign) || ['--option', '--recommended', '--auto-ok', '--about-review'].some((f) => flags.has(f)))) usage(ASK_USAGE);
  let rows = null;
  let signText = [];
  let signClass = [];
  let signRetest = [];
  if (sign !== null) {
    rows = [...new Set(sign.split(',').map(Number))];
    // only the rows that wait for the owner's signature now: never one closed, skipped or blocked
    const { tests } = parseUat(readUatFile(phaseDirOrFail(root, phase)).text);
    const waiting = ownerRequest({ phase, tests }).sign;
    const not = rows.filter((n) => !waiting.includes(n));
    if (not.length) fail(`${not.length > 1 ? 'tests' : 'test'} ${not.join(', ')} ${not.length > 1 ? 'do' : 'does'} not wait for a signature (the rows that do: ${waiting.join(', ') || 'none'}; turbo-run uat owner-request ${phase} --json lists them as sign)`);
    // the rows as the card shows them; uat sign signs them only while they still read so
    signText = rows.map((n) => itemText(tests.find((t) => t.number === n)));
    // #17: the class turbo-uat recorded on each, which the card names in the owner's language
    signClass = rows.map((n) => recordedClass(tests.find((t) => t.number === n)));
    // #31: the rows with a retest: line (uat-classify rowClass)
    signRetest = rows.map((n) => rowOf(tests.find((t) => t.number === n)).retest);
  }
  const options = (values.get('--option') || []).map((v) => {
    const at = v.indexOf('|');
    if (at < 0) usage(ASK_USAGE);
    return { label: v.slice(0, at), description: v.slice(at + 1) };
  });
  let recommended = null;
  if (flags.has('--recommended')) {
    recommended = Number(flags.get('--recommended'));
    if (!Number.isInteger(recommended)) usage(ASK_USAGE);
  }
  const config = loadConfig(root);
  let context = flags.has('--context') ? String(flags.get('--context')) : '';
  let loopLine = null;
  if (flags.has('--about-review')) {
    const loop = reviewLoop(reviewVersions(root, phase, deps.git));
    if (loop.rounds >= 2) {
      const opt = LIVE_CHECK_OPTION(config.lang);
      context = [loopSentence(config.lang, loop.rounds), context.trim()].filter(Boolean).join(' ');
      if (!options.some((o) => o.label.trim() === opt.label)) {
        if (options.length >= 4) fail(`the review loop adds the option «${opt.label}»: drop one of yours, 4 options at most`);
        options.push(opt);
      }
      loopLine = `review loop: ${loop.rounds} reviews in a row found new edges in the same code (${loop.files.join(', ')}); added the sentence and the option «${opt.label}»`;
    } else {
      loopLine = `review loop: none (${loop.rounds} review round${loop.rounds === 1 ? '' : 's'})`;
    }
  }
  // v0.4.0: --auto-ok lets turbo take the recommended option itself after owner.auto_answer_minutes (safe questions only)
  // review 2 of 0.11.10: the lane takes the answer itself (questions --deliver), a condition with its option included;
  // a sign-off card's answer is acted on by its option alone (uat sign), so it has no such mark
  let input = action === null ? { question: String(flags.get('--question')), context, options, recommended, autoOk: flags.has('--auto-ok'), askedBy: 'session' } : { action, context, options, recommended, askedBy: 'session' };
  if (rows) input = { question: String(flags.get('--question')), context, sign: rows, signText, signClass, signRetest };
  // Stage 6 build path: --keep-running holds only the work that needs this answer (no needs-owner)
  const keepRunning = flags.has('--keep-running');
  const r = askOwner(root, phase, input, { lang: config.lang, now: deps.now ? deps.now() : new Date(), keepRunning });
  if (flags.has('--json')) {
    out(JSON.stringify({ ...r, reviewLoop: loopLine }));
    return 0;
  }
  out(keepRunning
    ? `asked: ${r.question.id} waits for the owner; the lane keeps running (only the work that needs this answer waits)`
    : `asked: ${r.question.id} waits for the owner; now end your turn (the lane status is needs-owner)`);
  if (r.superseded.length) out(`superseded: ${r.superseded.join(', ')} (an older question of this phase)`);
  if (r.question.signLeft?.length) out(`not on this card: ${r.question.signLeft.join(', ')} (a card signs only the rows it shows whole; ask for them once this one is answered)`);
  if (loopLine) out(loopLine);
  return 0;
}

const OWNER_GAPS_USAGE = 'owner-gaps <phase> [--review <code>,…] [--gap <n>,…]';

// v0.3.3 (D6): the paragraph for the gsd-planner prompt of gsd-plan-phase N --gaps that makes the owner-chosen REVIEW.md
// findings and VERIFICATION.md gaps the gaps of this round.
function ownerGaps({ root, pos, flags, out }) {
  const phase = phaseArg(pos, 0, OWNER_GAPS_USAGE);
  const list = (f) => (flags.has(f) ? String(flags.get(f)).split(',').map((x) => x.trim()).filter(Boolean) : []);
  const numbers = list('--gap').map(Number);
  if (numbers.some((n) => !Number.isInteger(n) || n < 1)) usage(OWNER_GAPS_USAGE);
  const dir = findPhaseDir(root, phase);
  const a = dir ? phaseArtifacts(dir) : {};
  const read = (name) => {
    if (!name) return null;
    try {
      return fs.readFileSync(path.join(dir, name), 'utf8');
    } catch {
      return null;
    }
  };
  out(ownerGapsText({ review: read(a.review), verification: read(a.verification), codes: list('--review'), numbers }));
  return 0;
}

// spec §5.5.3: the end of an agent's transcript for a continuation agent, as data.
const AGENT_TAIL_USAGE = 'agent-tail <agent id> [--json]';
function agentTailCommand({ root, pos, flags, out, deps }) {
  const id = pos[0];
  if (!id || !AGENT_ID.test(id)) usage(AGENT_TAIL_USAGE);
  const r = agentTail({ root, agentId: id, env: deps.env || process.env }) || fail(`agent ${id}: no transcript of it in this project's sessions`);
  out(flags.has('--json') ? JSON.stringify(r) : formatAgentTail(r));
  return 0;
}

// The lane's inbox (spec §6, S2): unread messages once, then marked read.
const INBOX_USAGE = 'inbox <phase> [--json]';
function inbox({ root, pos, flags, out }) {
  const phase = phaseArg(pos, 0, INBOX_USAGE);
  const unread = unreadInbox(root, phase);
  if (flags.has('--json')) out(JSON.stringify(unread));
  else if (!unread.length) out(`inbox ${phase}: nothing new`);
  else {
    const { ci_fix_rounds: ciFixRounds } = pushSettings(loadConfig(root).push);
    for (const m of unread) out(formatInboxMessage(m, { phase, ciFixRounds }));
  }
  if (unread.length) markRead(root, phase, unread.at(-1).seq);
  return 0;
}

// The lane's push request (spec §6, S2): only the supervisor pushes. --wait waits for the push and its CI, one slice per call.
const PUSH_REQUEST_USAGE = 'push-request <phase> [--at wave|phase] [--wait]';
async function pushRequest({ root, pos, flags, out, deps }) {
  const text = PUSH_REQUEST_USAGE;
  const phase = phaseArg(pos, 0, text);
  const point = flags.has('--at') ? String(flags.get('--at')) : null;
  if (point !== null && point !== 'wave' && point !== 'phase') usage(text);
  const config = loadConfig(root);
  const settings = pushSettings(config.push);
  // Stage 4 §7.3 (D20): a lane in a slot never pushes; the supervisor merges the phase and pushes main
  if (isSlot(root) && settings.mode !== 'off') {
    out(point === 'wave' ? 'push in slots: nothing requested at a wave; the supervisor pushes main after it merges this phase' : 'push in slots: nothing requested; the supervisor merges this phase in step integrate and pushes main');
    return 0;
  }
  const now = deps.now || (() => new Date());
  const alive = deps.supervisorAlive || (() => false);
  const r = requestPush({ root, phase, point, settings, git: deps.git || createGit(root), now: now() });
  out(r.line);
  if (!r.request) return r.code;
  if (!flags.has('--wait')) {
    if (!alive()) out('warn: no supervisor is running; the request waits for the next turbo-run start');
    return 0;
  }
  // a supervisor checks every poll_seconds (5–3600): three checks, never less than UNHANDLED_MS
  const poll = Math.min(3600, Math.max(5, Number(config.poll_seconds) || 20));
  const w = await waitPush({ root, phase, id: r.request.id, supervisorAlive: alive, now, sleep: deps.sleep, unhandledMs: Math.max(UNHANDLED_MS, 3 * poll * 1000) });
  out(w.line);
  return w.code;
}

// The owner clears the findings of a phase's last refused push that they checked and found clean. Without a refusal
// id it lists where each hit is (commit, file and line for a secret-pattern line; commit and path for each version of
// a forbidden file name, #43; never the value) and writes nothing; with the id of that refusal (named in the
// notification, the card and the list) the fingerprints of exactly those hits go into the allow file outside the
// checkout (lib/push.mjs allowRefusal), and the supervisor scans that request again at its next check. An id of any
// other refusal allows nothing, so hits a later wave added are never allowed unseen. An unreadable name or an LFS
// pointer has no fingerprint: those still go by hand. Never in a lane.
const REFUSAL_ID = /^[0-9a-f]{8}$/;
const PUSH_ALLOW_USAGE = 'push-allow <phase> [<refusal>]';
function pushAllow({ root, pos, out, deps }) {
  const phase = phaseArg(pos, 0, PUSH_ALLOW_USAGE);
  const lane = refusedToLanes(root, deps.env || process.env, { never: "a lane never clears the push scan's findings; the owner checks them and runs turbo-run push-allow", owners: "what the push scan stopped is the owner's to check and allow" }, deps);
  if (lane) {
    out(`refused: ${lane}`);
    return 1;
  }
  // any other value (a line fingerprint, a typo) is a mismatch below: the owner sees the lines and the right command
  const id = pos[1];
  const rec = readJson(recordFile(root, phase), null);
  if (rec?.outcome !== 'refused') {
    out(`push-allow ${phase}: the last push of phase ${phase} was not refused; nothing to allow`);
    return 1;
  }
  if (typeof rec.refusal !== 'string' || !REFUSAL_ID.test(rec.refusal)) {
    out(`push-allow ${phase}: the last refusal has no id (an earlier turbo wrote it); the lane's next push request is scanned afresh`);
    return 1;
  }
  // another id allows nothing; the current refusal is listed with its lines, never only its id to copy
  const mismatch = id !== undefined && id !== rec.refusal;
  if (mismatch) out(`push-allow ${phase}: ${id} is not the last refusal of phase ${phase}; nothing allowed`);
  const where = allowableHits(rec);
  // a finding with no fingerprint among the hits (an unreadable name, an LFS pointer) goes by hand
  const others = (Array.isArray(rec.findings) ? rec.findings : []).filter((f) => !where.some((l) => l.file === f.file && l.kind === f.kind));
  // where each hit is, never its value: the owner reads them in the commit before allowing
  out(`push-allow ${phase}: the last refusal is ${rec.refusal} (commit ${short(rec.sha)}); what the scan found:`);
  for (const l of where) out(`  ${short(l.commit) || '?'} ${hitName(l)} (${l.kind})`);
  if (others.length) out(`not allowed (push these once by hand after checking them): ${listFindings(others)}`);
  if (!where.length) {
    out(`push-allow ${phase}: nothing of this refusal can be allowed`);
    return mismatch ? 1 : 0;
  }
  if (id === undefined || mismatch) {
    out(`after checking them, allow exactly these: turbo-run push-allow ${phase} ${rec.refusal}`);
    return mismatch ? 1 : 0;
  }
  const fresh = allowRefusal(root, phase, rec, { now: deps.now ? deps.now() : new Date() });
  if (!fresh.length) {
    out(`push-allow ${phase}: these are allowed already; the supervisor scans the request again at its next check`);
    return 0;
  }
  out(`push-allow ${phase}: allowed ${hitCount(fresh)} of refusal ${rec.refusal}; the supervisor scans the request again at its next check`);
  return 0;
}

const INTEGRATE_USAGE = 'integrate <phase> [--hold | --keep-resolution]';
const INTEGRATED = {
  merged: 'merged into the phase branch',
  shared: 'main had not moved; took STATE.md, ROADMAP.md and REQUIREMENTS.md from it',
  'up-to-date': 'already up to date',
};

// Stage 4 §7.1 p.1: the lane takes in the main branch in its slot; --hold is the owner's "wait" on the merge card (D16).
// v0.13.6: a lost file a command of test.lists writes is settled here too (lib/list-merge.mjs), as the build does: whatever the
// session puts back into such a file, the next look would call its line numbers lost again. A conflict in one stays the
// session's: a lost file alone changes in the working folder only, which the next call puts right (cutFile: what this one was at
// when the session's tool ended it).
const cutFile = (root, phase) => path.join(runDir(root), `integrate-p${phase}`, 'cut.json');
async function integrateCommand({ root, pos, flags, out, deps }) {
  const phase = phaseArg(pos, 0, INTEGRATE_USAGE);
  const now = deps.now ? deps.now() : new Date();
  if (flags.has('--hold')) {
    try {
      setMergeHold(root, phase, { now });
    } catch (e) {
      if (e instanceof IntegrateRefused) fail(e.message);
      throw e;
    }
    out(`phase ${phase}: merge hold set; turbo starts no new phase until this one is merged`);
    return 0;
  }
  let r;
  let own = { settled: [], failed: [] };
  const git = deps.slotGit || slotGit(deps.env || process.env);
  const take = (o = {}) => integrateMain(root, phase, { git, now, keepResolution: flags.has('--keep-resolution'), ...o });
  // (while a build settles a conflict, one side's version stands staged: it looks resolved, and what the other side changed in numbers
  // alone nobody would miss)
  const half = buildAt(root, phase);
  if (half?.merge && sameMerge(git, root, half.merge)) {
    out(`refused: the build of phase ${phase} stopped while \`${half.refresh}\` ran in this merge, and what is staged of ${half.files.join(', ')} may be one side's version alone: turbo-run build ${phase} --resume puts the merge back as it was and goes on`);
    return 1;
  }
  const cut = readJson(cutFile(root, phase), null);
  if (cut) {
    const undone = undoCut(git, root, cut);
    fs.rmSync(cutFile(root, phase), { force: true });
    if (undone.length) out(`put back: ${undone.join(', ')}: a call before this one was ended while \`${cut.refresh}\` ran; a copy: ${cut.stem}`);
  }
  try {
    r = take();
    if (r.state === 'lost') {
      own = await settleLost(root, phase, r, git);
      if (own.settled.length) r = take({ settled: own.settled });
    }
  } catch (e) {
    if (!(e instanceof IntegrateRefused)) throw e;
    out(`refused: ${e.message}`);
    return 1;
  }
  if (r.state === 'not-slot') {
    out(`integrate ${phase}: not a slot (lanes.mode checkout or a hand run): nothing to integrate`);
    return 0;
  }
  if (r.state === 'conflicts') {
    out(`conflicts: ${r.conflicts.join(', ')}`);
    out(`resolve them within phase ${phase}, git add each, then run turbo-run integrate ${phase} again (it commits the merge)`);
    return 4;
  }
  const wrote = own.settled.map((x) => `written anew: ${x.file}, by \`${x.refresh}\` (test.lists) on the merged code`);
  // #50 (b): the staged resolution left out changes of this phase; nothing is committed, the merge stays in progress
  if (r.state === 'lost') {
    for (const l of wrote) out(l);
    for (const x of own.failed) out(`not written anew: ${x.files.join(', ')}, by \`${x.refresh}\` (test.lists): ${x.why}${x.log ? `; its output: ${x.log}` : ''}`);
    for (const l of r.lost) out(`lost: ${l.file}: ${lostWords(l.entries)}`);
    out(`the resolution drops these changes${r.lost.some((l) => l.side === 'main') ? '' : ` of phase ${phase}`}: put each back${r.lost.every((l) => l.side === 'main') ? ` beside phase ${phase}'s own` : ' on top of the main branch\'s change'}, git add the file and run turbo-run integrate ${phase} again`);
    out(`when one cannot be kept that way, stop for the owner (turbo-run ask ${phase}); on the owner's word to keep the resolution as it is: turbo-run integrate ${phase} --keep-resolution`);
    return 5;
  }
  out(`integrated ${r.main} at ${r.base.slice(0, 12)} (${INTEGRATED[r.state]})`);
  out(`base ${r.base}`);
  out(`full test rounds allowed: ${pushSettings(loadConfig(root).push).ci_fix_rounds}`);
  // #50 (a): the shared planning files are main's; what the rule took from this phase's own edits of them (the phase's
  // inbox has it as a note too)
  for (const d of r.dropped ?? []) out(`dropped: ${d.file}: ${droppedWords(d, 20)} (this phase's edits since the merge base; main's copy is kept, by turbo's rule)`);
  for (const l of wrote) out(l);
  for (const f of r.mains ?? []) out(`put back: ${mainsWords([f])}: the main branch's copy stands (a phase never changes the owner's answers, the settings or turbo's own files; what this branch had: git show ${f.from.slice(0, 12)}:${f.file})`);
  return 0;
}

// The list's command the phase's build is at, or was when it died (lib/build.mjs settleLists), as its state has it | null
function buildAt(root, phase) {
  try {
    return loadBuildState(runDir(root), phase)?.refreshing ?? null;
  } catch {
    return null; // a damaged state is the build's to report
  }
}

// -> settleGenerated's result, each settled file with the command that wrote it
async function settleLost(root, phase, r, git) {
  let lists;
  try {
    lists = testLists(loadConfig(root));
  } catch {
    return { settled: [], failed: [] }; // a config that cannot be read: as without lists
  }
  const keep = path.join(runDir(root), `integrate-p${phase}`, `refresh-${Date.now()}`);
  fs.mkdirSync(path.dirname(keep), { recursive: true });
  const dir = findPhaseDir(root, phase);
  const s = await settleGenerated(root, { git, lists, files: r.lost.map((l) => l.file), sides: [r.laneTip, r.base], keep, phase, phaseDir: dir ? path.relative(root, dir).split(path.sep).join('/') : null, run: (l, logFile) => runList(l, { root, logFile }), mark: (rec) => (rec ? writeJsonAtomic(cutFile(root, phase), rec) : fs.rmSync(cutFile(root, phase), { force: true })) });
  return { ...s, settled: s.settled.map((x) => ({ ...x, refresh: lists.find((l) => l.refresh && l.files.includes(x.file)).refresh })) };
}

// Several matches mean unrelated projects share .planning/phases (GSD #2237): name them, never pick one.
export function phaseDirOrFail(root, phase) {
  const hit = phaseDirMatches(root, phase);
  if (hit.length > 1) fail(`phase ${phase} is ambiguous: ${hit.join(', ')} — resolve it in .planning/phases`);
  if (!hit.length) fail(`no phase directory for phase ${phase} under .planning/phases`);
  return path.join(phasesDir(root), hit[0]);
}

function planIndex(root, phase, deps) {
  if (deps.planIndex) return deps.planIndex(phase);
  // A missing or ambiguous phase still exits 0 with `{error, plans: []}`: never read that as no plans.
  const r = runGsdJson(coreOrFail(root), ['phase-plan-index', phase], { cwd: root });
  if (r.error) fail(`gsd-tools phase-plan-index ${phase}: ${r.error}`);
  return r.plans || [];
}

// An artifact named on the command line, as artifactFiles names it: "plans/<file>" for the nested
// layout, the bare file name otherwise.
const artifactName = (f) => {
  const n = String(f).replace(/\\/g, '/');
  return /(?:^|\/)(plans\/[^/]+)$/.exec(n)?.[1] ?? path.posix.basename(n);
};

const STALENESS_USAGE = 'staleness <phase> [--json] | staleness <phase> --record <file>... | staleness <phase> --record-all | staleness <phase> --verification [--json]';
function staleness({ root, pos, flags, out, deps }) {
  const phase = phaseArg(pos, 0, STALENESS_USAGE);
  const dir = phaseDirOrFail(root, phase);
  if (flags.has('--verification')) {
    const v = verificationRoute({ root, phaseDir: dir });
    const sha = v.since ? v.since.slice(0, 12) : '';
    const more = v.code.length > 10 ? ` (+${v.code.length - 10} more)` : '';
    if (flags.has('--json')) out(JSON.stringify(v));
    else if (v.route === 'verifier-only') out(`verifier-only: no code changed since the report's commit ${sha} (${v.planning.length} planning file(s) changed); ${v.note}`);
    else if (!v.code.length) out(`full: ${v.reason}`);
    else if (v.reason === 'code changed after the last code review') out(`full: code changed after the last code review (${v.review.slice(0, 12)}): ${v.code.slice(0, 10).join(', ')}${more}`);
    else out(`full: code changed since the report's commit ${sha}: ${v.code.slice(0, 10).join(', ')}${more}`);
    return 0;
  }
  if (flags.has('--record') || flags.has('--record-all')) {
    const all = artifactFiles(dir);
    const names = flags.has('--record-all') ? all : pos.slice(1).map(artifactName);
    if (!names.length) usage('staleness <phase> --record <file>...');
    for (const n of names) if (!all.includes(n)) fail(`not a planning artifact of phase ${phase}: ${n}`);
    const head = headSha(gitRunner(root));
    if (!head) {
      out('no commit yet: nothing recorded');
      return 0;
    }
    const file = recordBases(dir, names, head);
    out(`recorded base ${head.slice(0, 12)} for ${names.length} artifact(s) in ${relTo(root, file)}`);
    return 0;
  }
  const report = stalenessReport({ root, phaseDir: dir, plans: planIndex(root, phase, deps) });
  if (flags.has('--json')) {
    out(JSON.stringify(report));
    return 0;
  }
  if (report.skipped) out(`phase ${phase}: ${report.skipped}`);
  else if (!report.artifacts.length) out(`phase ${phase}: no planning artifacts yet`);
  for (const x of report.artifacts) out(`${x.action.padEnd(8)} ${x.file}${x.reasons.length ? `: ${x.reasons.join('; ')}` : ''}`);
  return 0;
}

const GATE_SUBS = { off: gatesOff, restore: gatesRestore, 'docs-off': docsCommitsOff, 'docs-restore': docsCommitsRestore };

const GATES_USAGE = 'gates <off|restore|docs-off|docs-restore> <phase> | gates chunked';
function gates({ root, pos, out, deps }) {
  const [sub] = pos;
  if (sub !== 'chunked' && !Object.hasOwn(GATE_SUBS, sub)) usage(GATES_USAGE);
  const phase = sub === 'chunked' ? null : phaseArg(pos, 1, `gates ${sub} <phase>`);
  const cfg = deps.gsdConfig || createGsdConfig({ root, core: coreOrFail(root) });
  const outcome = (c) => (c.committed ? 'committed' : c.reason);
  if (sub === 'chunked') {
    const r = ensureChunkedParallel({ root, cfg });
    out(r.note || `planning.chunked_parallel: true${r.changed ? ` (set; ${outcome(r.commit)})` : ''}`);
    return 0;
  }
  const r = GATE_SUBS[sub]({ root, phase, cfg });
  // a refusal (docs-off for a decimal phase) is an answer, not a failure: exit 0 with its reason
  const status = r.changed ? 'done' : r.reason ? `not done: ${r.reason}` : 'nothing to do';
  out(`gates ${sub} ${phase}: ${status}${r.commit ? `; ${outcome(r.commit)}` : ''}`);
  return 0;
}

function gsdQueries(root) {
  const core = coreOrFail(root);
  const json = (args) => runGsdJson(core, args, { cwd: root });
  return {
    hooks: (point) => json(['loop', 'render-hooks', point]).activeHooks || [],
    // a failing ui-plan-gate is left to plan-phase §5.6, which stops on it with GSD's own message
    frontend: (phase) => { try { return json(['check', 'ui-plan-gate', phase]).frontend === true; } catch { return false; } },
    // plain text: with --raw this verb prints the roadmap section, not JSON (G15)
    goal: (phase) => { try { return gsdText(core, root, ['roadmap', 'get-phase', phase, '--pick', 'goal']).trim(); } catch { return ''; } },
    frontmatter: (file) => json(['frontmatter', 'get', file]),
  };
}

const describeJob = (j) => (j.direct ? `${j.id}: direct audit by secure-phase.md (${j.why})` : `${j.id}: ${j.skill ? `Skill ${j.skill} ${j.args}` : `gsd-tools ${j.gsdTools.join(' ')}`}${j.isolation === 'worktree' ? ' (own worktree)' : ''}`);

// Stage 6 L2 (spec §5.2): the phase's research and security verdicts, L1's predicates over its GSD files by default.
const SIGNALS = {
  research: (root, phase) => needsResearch(readPhaseInfo(root, phase)),
  security: (root, phase) => needsSecurity(readPhaseInfo(root, phase)),
};
// A verdict that cannot be read runs the step: research and the audit cost time, a skipped one may cost a bug.
function signal(fn, root, phase) {
  try {
    const v = fn(root, phase);
    return { yes: v?.yes !== false, why: String(v?.why ?? '') };
  } catch (e) {
    return { yes: true, why: `the phase's signals could not be read: ${String(e?.message ?? e).split(/\r?\n/)[0]}` };
  }
}

// Stage 6 L2 (spec §5.3): the fan-out jobs whose inputs changed since their report's last commit (regateJobs).
function regate({ root, phase, dir, artifacts, list, git }) {
  const phaseRel = relTo(root, dir);
  const changes = {};
  for (const j of list) {
    const report = artifacts[JOB_ARTIFACT[j.id]];
    const since = report ? lastCommitOf(git, `${phaseRel}/${report}`) : null;
    changes[j.id] = since ? { since, ...changedSince(git, since) } : { since: null, code: [], planning: [] };
  }
  return regateJobs({ phase, phaseRel, jobs: list, changes, exists: (p) => fs.existsSync(path.join(root, p)) });
}

// Stage 6 L2 (spec §5.3): the lean fix loop's state, from git's commit order of REVIEW.md and REVIEW-FIX.md (a resumed
// session reads the same); a report git does not hold as it is on disk falls back to the stage-5 loop.
function reviewState({ root, dir, artifacts, git }) {
  const empty = { next: 'done', since: null, files: [], open: [], newCritical: 0, critical: 0, warning: 0, paragraph: '' };
  if (!artifacts.review) return empty;
  const rel = `${relTo(root, dir)}/${artifacts.review}`;
  const fixRel = rel.replace(/-REVIEW\.md$/i, '-REVIEW-FIX.md');
  // the counts of the report on disk, for the re-gate's check, even when the loop falls back
  const fallback = (why) => {
    let review = '';
    try { review = fs.readFileSync(path.join(root, rel), 'utf8'); } catch { /* gone */ }
    const { critical, warning } = leanReviewNext({ review, since: null });
    return { ...empty, next: 'fallback', why, critical, warning };
  };
  const dirty = (p) => {
    try {
      return String(git(['status', '--porcelain', '--', p])).trim() !== '';
    } catch {
      return true;
    }
  };
  const r = lastCommitOf(git, rel);
  if (!r) return fallback(`${artifacts.review} is not committed`);
  if (dirty(rel)) return fallback(`${artifacts.review} has uncommitted changes`);
  const fixName = path.posix.basename(fixRel);
  const hasFix = fs.existsSync(path.join(root, fixRel));
  const f = hasFix ? lastCommitOf(git, fixRel) : null;
  if (hasFix && !f) return fallback(`${fixName} is not committed`);
  if (hasFix && dirty(fixRel)) return fallback(`${fixName} has uncommitted changes`);
  let ancestor = false;
  try {
    git(['merge-base', '--is-ancestor', r, f || r]);
    ancestor = true;
  } catch { /* not an ancestor */ }
  const fixedAfterReview = Boolean(f) && f !== r && ancestor;
  const show = (sha, p) => {
    try {
      return String(git(['show', `${sha}:./${p}`]));
    } catch {
      return null;
    }
  };
  return leanReviewNext({
    review: fs.readFileSync(path.join(root, rel), 'utf8'),
    fixReport: hasFix ? fs.readFileSync(path.join(root, fixRel), 'utf8') : null,
    previousReview: f ? show(f, rel) : null,
    since: r,
    fixedAfterReview,
    diffReview: Boolean(f) && !fixedAfterReview,
    // committed only: an untracked or edited file would ask for a diff review after every review
    changedCode: changedSince(git, r, { worktree: false }).code,
    commitFiles: (sha) => {
      try {
        return String(git(['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--root', '--relative', sha])).split('\0').filter(Boolean);
      } catch {
        return null;
      }
    },
    exists: (p) => fs.existsSync(path.join(root, p)),
  });
}

const JOBS_USAGE = 'jobs <phase> <prologue|fanout|outcome|research|regate|review> [--json]';
function jobs({ root, pos, flags, out, err, deps }) {
  const text = JOBS_USAGE;
  const phase = phaseArg(pos, 0, text);
  const kind = pos[1];
  if (!['prologue', 'fanout', 'outcome', 'research', 'regate', 'review'].includes(kind)) usage(text);
  const dir = phaseDirOrFail(root, phase);
  const artifacts = phaseArtifacts(dir);
  if (kind === 'review') {
    const r = reviewState({ root, dir, artifacts, git: deps.git || gitRunner(root) });
    if (flags.has('--json')) out(JSON.stringify(r));
    else out(r.next === 'fallback' ? `review: fallback (${r.why})` : `review: ${r.next}; critical ${r.critical}, warning ${r.warning}, new critical ${r.newCritical}; open ${r.open.map((o) => o.code).join(', ') || 'none'}; files ${r.files.length}`);
    return 0;
  }
  const gsd = deps.gsd || gsdQueries(root);
  const signals = deps.signals || SIGNALS;
  const lean = leanOf(root, phase, err);
  const research = () => (!lean ? { yes: true, why: 'lean off: GSD decides' } : artifacts.research ? { yes: true, why: 'RESEARCH.md exists' } : signal(signals.research, root, phase));
  let result;
  if (kind === 'research') {
    result = research();
    out(flags.has('--json') ? JSON.stringify(result) : `research: ${result.yes ? 'yes' : 'no'} (${result.why})`);
    return 0;
  }
  if (kind === 'prologue') {
    result = prologueJobs({ phase, hooks: gsd.hooks('plan:pre'), artifacts, frontend: gsd.frontend(phase), goal: gsd.goal(phase), lean: lean ? { research: research() } : null });
  } else {
    const active = gatesActive(root, phase) || fail(`GSD gates were never switched off for phase ${phase}: run turbo-run gates off ${phase} before execute`);
    // while they are off, GSD's gate skills exit without doing anything (G16)
    if (fs.existsSync(path.join(root, gatesRel(phase)))) fail(`GSD's built-in gates are still off for phase ${phase}: run turbo-run gates restore ${phase} before the fan-out`);
    const list = fanoutJobs({ phase, active, artifacts, lean: lean ? { security: signal(signals.security, root, phase) } : null });
    if (kind === 'fanout') result = list;
    else if (kind === 'regate') result = regate({ root, phase, dir, artifacts, list, git: deps.git || gitRunner(root) });
    else {
      const fm = {};
      const files = {};
      for (const j of list) {
        const f = artifacts[JOB_ARTIFACT[j.id]];
        if (!f) continue;
        files[j.id] = f;
        fm[j.id] = gsd.frontmatter(path.join(dir, f));
      }
      result = gateOutcome({ jobs: list, fm, files });
    }
  }
  if (flags.has('--json')) out(JSON.stringify(result));
  else if (kind === 'outcome') out(`next ${result.next}; review findings ${result.reviewFindings}; open threats ${result.securityOpen}; missing ${result.missing.join(', ') || 'none'}${result.unreadable.length ? `; unreadable ${result.unreadable.join(' | ')}` : ''}`);
  else if (kind === 'regate') out(result.length ? result.map((j) => `${j.id}: ${j.since ? `${j.changed.length} input file(s) changed since ${j.since.slice(0, 12)}` : 'no committed report'}`).join('\n') : 'no regate jobs');
  else out(result.length ? result.map(describeJob).join('\n') : `no ${kind} jobs`);
  return 0;
}

const UAT_USAGE = 'uat <plan|stand|net-check|record|retest|defer|settle|sign|fix|owner-request|attest> <phase> ...';
// the channels the owner answers on; standing-rule and auto are turbo's own answers, which never sign (F1)
const OWNER_CHANNELS = ['session', 'pane', 'telegram'];

function readUatFile(dir) {
  const name = phaseArtifacts(dir).uat || fail(`no UAT file in ${path.basename(dir)} (GSD writes it when verification is human_needed)`);
  return { file: path.join(dir, name), text: fs.readFileSync(path.join(dir, name), 'utf8') };
}

async function uat({ root, pos, flags, values, out, deps }) {
  const sub = pos[0];
  if (!['plan', 'stand', 'net-check', 'record', 'retest', 'defer', 'settle', 'sign', 'fix', 'owner-request', 'attest'].includes(sub)) usage(UAT_USAGE);
  const phase = phaseArg(pos, 1, sub === 'attest' ? ATTEST_USAGE : UAT_USAGE);
  if (sub === 'attest') {
    // the controller's check of main's copy of a shared planning file passes a row (lib/uat-attest.mjs)
    const [, , test] = pos;
    const commit = flags.get('--commit');
    const file = flags.get('--file');
    // each pattern has its own polarity (a row adds one text and removes another): the global --absent is gone
    if (flags.has('--absent')) fail('--absent is gone: give each pattern that must not be there as --grep-absent <pattern>, and each that must be there as --grep <pattern>');
    const present = values.get('--grep') || [];
    const absent = values.get('--grep-absent') || [];
    if (!/^\d+$/.test(String(test ?? '')) || pos.length > 3 || typeof commit !== 'string' || !commit || typeof file !== 'string' || !file || !(present.length + absent.length) || [...present, ...absent].some((p) => !p)) usage(ATTEST_USAGE);
    let r;
    try {
      r = attestRow({ root, phase, test, commit, file, present, absent, regex: flags.has('--regex'), git: deps.slotGit || slotGit(deps.env || process.env), now: deps.now || (() => new Date()), out });
    } catch (e) {
      if (e instanceof AttestRefused) fail(e.message);
      throw e;
    }
    const kept = r.committed ? `committed ${r.committed.slice(0, 12)}` : `not committed: GSD's commit policy (${r.skipped})`;
    // a stopped one-lane run has no supervisor left: --start starts one; with one running, resume hands the phase to it
    out(`attested: test ${r.test} of phase ${phase} passed (source: controller; ${file} at ${r.commit.slice(0, 12)}, changed since the lane's base ${r.base.slice(0, 12)}) in ${path.join(r.where, r.file)}, ${kept}; then turbo-run resume ${phase} --start`);
    return 0;
  }
  const config = loadConfig(root);
  const stand = standCheck(config.uat);
  // a refused stand config is never used: an invalid forbidden_hosts reads as an empty list
  const standOrFail = () => stand.ok || fail(`stand refused: ${stand.reason}`);
  if (sub === 'stand') {
    const action = pos[2];
    if (action === 'prepare') {
      standOrFail();
      const s = prepareStand(root, phase);
      fs.mkdirSync(evidenceDir(root, phase), { recursive: true });
      out(JSON.stringify({ dataDir: s.dataDir, credsFile: s.credsFile, evidenceDir: evidenceDir(root, phase) }));
      return 0;
    }
    if (action === 'start') {
      standOrFail();
      let s;
      try {
        s = (deps.startStand || startStand)(root, phase, { command: flags.get('--command') || stand.boot });
      } catch (err) {
        fail(err.message);
      }
      out(JSON.stringify({ pid: s.pid, log: s.log, dataDir: s.dataDir }));
      return 0;
    }
    if (action === 'cleanup') {
      cleanupStand(root, phase);
      out(`uat stand for phase ${phase} removed`);
      return 0;
    }
    usage('uat stand <phase> prepare|start [--command "<command>"]|cleanup');
  }
  if (sub === 'net-check') {
    const log = flags.get('--log') || usage('uat net-check <phase> --log <file>');
    standOrFail();
    const urls = fs.readFileSync(path.resolve(root, String(log)), 'utf8').split(/\r?\n/).filter((l) => l.trim());
    // whether a log was required is the turbo-uat procedure's call; this only says it is empty
    if (!urls.length) {
      out('no requests logged');
      return 0;
    }
    const bad = netViolations(urls, { forbiddenHosts: stand.forbiddenHosts });
    for (const b of bad) out(`${b.why}: ${b.url}`);
    out(bad.length ? `${bad.length} request(s) left the allowlist` : 'network: every request stayed on loopback');
    return bad.length ? 1 : 0;
  }
  const dir = sub === 'defer' ? null : phaseDirOrFail(root, phase);
  if (sub === 'plan') {
    const { file, text } = readUatFile(dir);
    // ownerReports (#7): the owner's own answers and notes of the phase, which turbo-uat reads before it defers a C item
    const plan = { phase, uatFile: relTo(root, file), autonomy: config.autonomy, stand, items: uatPlan(parseUat(text).tests, { autonomy: config.autonomy }), ownerReports: ownerReports(root, phase) };
    out(JSON.stringify(plan, null, 2));
    return stand.ok ? 0 : 1;
  }
  if (sub === 'record') {
    const resultsFile = flags.get('--results') || usage('uat record <phase> --results <file.json>');
    const results = readJson(path.resolve(root, String(resultsFile)), null);
    if (!Array.isArray(results)) fail('--results must name a JSON array of results');
    const head = headSha(gitRunner(root)) || fail('record needs a commit');
    const known = readStandSecrets(root, phase);
    // without the stand's one-time credentials the evidence scan cannot look for them
    if (!known.length && results.some((r) => Array.isArray(r?.evidence) && r.evidence.length)) {
      fail(`record before stand cleanup: the results carry evidence, but phase ${phase} has no prepared stand whose one-time credentials the scan could look for`);
    }
    const r = recordUat({ root, phaseDir: dir, phase, results, head, known, autonomy: config.autonomy });
    out(`recorded ${results.length} result(s) in ${r.file}: ${JSON.stringify(r.counts)}`);
    return 0;
  }
  if (sub === 'retest') {
    // after a gap round of the lane's session: its issue rows go back to pending, for the next uat plan (lib/uat.mjs)
    const r = retestUat({ root, phaseDir: dir, git: gitRunner(root) });
    if (flags.has('--json')) out(JSON.stringify(r));
    else out(r.retest.length ? `back to pending for the re-test: ${r.retest.join(', ')} (${r.file}); commit it` : `nothing to re-test (${r.file})`);
    return 0;
  }
  if (sub === 'settle') {
    // before uat.complete-session: the working UAT file with the line endings of its blob at HEAD (lib/uat.mjs)
    const r = settleUat({ root, file: readUatFile(dir).file, git: gitRunner(root) });
    if (flags.has('--json')) out(JSON.stringify(r));
    else if (!r.settled) out(`nothing to settle (${r.file})`);
    else out(r.clean ? `settled: ${r.file} has the committed bytes again (git diff shows nothing; git status may still list it)` : `settled: ${r.file} has the committed line endings (LF); its own changes wait for their commit`);
    return 0;
  }
  if (sub === 'sign') {
    // F1: the owner's Accept on a sign-off card (turbo-run ask N --sign) signs exactly that card's rows
    const id = flags.get('--answer');
    if (typeof id !== 'string' || !ASK_ID.test(id)) usage('uat sign <phase> --answer <ask id>');
    const q = readQuestions(root, phase).find((x) => x.id === id) || fail(`no question ${id} in phase ${phase}: nothing signed`);
    if (!Array.isArray(q.sign)) fail(`${id} is no sign-off card (turbo-run ask ${phase} --sign): nothing signed`);
    const a = liveAnswer(readAnswers(root, phase), id) || fail(`${id} has no answer yet: nothing signed`);
    if (!OWNER_CHANNELS.includes(a.by)) fail(`${id} was answered by ${a.by}, not by the owner: a signature is the owner's own; nothing signed`);
    // the session that answered, checked again here: a lane's never signs (the lane itself runs this command)
    const from = a.session ? laneOfSession(root, deps.env || process.env, [String(a.session)]) : null;
    if (from) fail(`${id} was answered from the session of the lane of ${laneLabel(from)}, not by the owner: nothing signed`);
    // option 1 is turbo's accept (laneQuestion puts it first)
    if (a.option !== 1) fail(`the owner chose ${a.label ? `«${a.label}»` : 'their own words'}, not «${q.options?.[0]?.label ?? 'Accept'}»: nothing signed`);
    // only the rows as the card showed them (signText): a file rewritten or renumbered since signs nothing
    const seen = Object.fromEntries(q.sign.map((n, i) => [n, Array.isArray(q.signText) ? q.signText[i] : undefined]));
    // v0.13.2: never a row the card did not show whole (questions.mjs rowsShown); it waits for the next card
    const shown = rowsShown(q);
    const hidden = q.sign.filter((n) => !shown.includes(n));
    if (hidden.length) out(`not signed: ${hidden.join(', ')} (the card did not show ${hidden.length > 1 ? 'them' : 'it'} whole; the phase asks again)`);
    if (!shown.length) return 0;
    const r = signUat({ root, phaseDir: dir, tests: shown, seen, answer: { id, by: a.by, at: a.at } });
    const already = r.already.length ? `${r.already.join(', ')} already closed` : '';
    out(r.signed.length ? `signed ${r.signed.length} row(s) in ${r.file}: ${r.signed.join(', ')} (owner answer ${id})${already ? `; ${already}` : ''}` : `nothing to sign in ${r.file}: ${already}`);
    return 0;
  }
  if (sub === 'fix') {
    // #30: Fix on a sign-off card records exactly that card's rows as issues, so the phase goes into a gap round. It
    // signs nothing, so any answer that chose Fix counts, the owner's assistant's too (an Accept stays the owner's)
    const id = flags.get('--answer');
    if (typeof id !== 'string' || !ASK_ID.test(id)) usage('uat fix <phase> --answer <ask id>');
    const q = readQuestions(root, phase).find((x) => x.id === id) || fail(`no question ${id} in phase ${phase}: nothing recorded`);
    if (!Array.isArray(q.sign)) fail(`${id} is no sign-off card (turbo-run ask ${phase} --sign): nothing recorded`);
    const fix = (Array.isArray(q.options) ? q.options : []).find((o) => o?.fix === true) || fail(`${id} offers no Fix: nothing recorded`);
    const a = liveAnswer(readAnswers(root, phase), id) || fail(`${id} has no answer yet: nothing recorded`);
    if (q.options[a.option - 1] !== fix) fail(`${id} was answered ${a.label ? `«${a.label}»` : 'in own words'}, not «${fix.label}»: nothing recorded`);
    const head = headSha(gitRunner(root)) || fail('fix needs a commit');
    const seen = Object.fromEntries(q.sign.map((n, i) => [n, Array.isArray(q.signText) ? q.signText[i] : undefined]));
    const r = fixUat({ root, phaseDir: dir, phase, tests: q.sign, seen, answer: { id, by: a.by, at: a.at }, head, autonomy: config.autonomy });
    const already = r.already.length ? `${r.already.join(', ')} already closed` : '';
    out(r.fixed.length ? `recorded ${r.fixed.length} row(s) as issues in ${r.file}: ${r.fixed.join(', ')} (answer ${id} by ${a.by}: Fix); a gap round fixes them${already ? `; ${already}` : ''}` : `nothing to record in ${r.file}: ${already}`);
    return 0;
  }
  if (sub === 'defer') {
    const DEFER_USAGE = 'uat defer <phase> --rulings | uat defer <phase> <test>[,<test>...] [--reason <why they wait>]';
    const rulings = flags.has('--rulings');
    const list = pos[2] === undefined ? [] : String(pos[2]).split(',').map((n) => n.trim());
    // one comma-separated list at most: a second positional would be silently dropped
    if (pos.length > 3 || rulings === Boolean(list.length) || list.some((n) => !/^\d+$/.test(n)) || (rulings && flags.has('--reason'))) usage(DEFER_USAGE);
    const rows = { rulings, tests: list.map(Number), reason: String(flags.get('--reason') || '') };
    let r;
    try {
      r = deferInLane({ root, phase, ...rows, git: deps.slotGit || slotGit(deps.env || process.env) });
    } catch (e) {
      if (e instanceof AttestRefused) fail(e.message);
      throw e;
    }
    if (!r) {
      const here = phaseDirOrFail(root, phase);
      readUatFile(here);
      r = deferUat({ root, phaseDir: here, ...rows });
    }
    const kept = !r.where || !r.deferred.length ? '' : ` in ${r.where}, ${r.committed ? `committed ${r.committed.slice(0, 12)}` : `not committed: GSD's commit policy (${r.skipped})`}; then turbo-run resume ${phase} --start`;
    if (flags.has('--json')) out(JSON.stringify(r));
    else out(r.deferred.length ? `deferred as follow-ups: ${r.deferred.join(', ')} (${r.file})${kept}` : `nothing to defer (${r.file})${r.already.length ? `; already deferred: ${r.already.join(', ')}` : ''}`);
    return 0;
  }
  // owner-request
  const { text } = readUatFile(dir);
  const file = path.join(runDir(root), `p${phase}-owner.md`);
  // the checklist last sent to the owner; ownerRequestFiles lists only -owner.md, so status never shows it
  const sent = path.join(runDir(root), `p${phase}-owner.notified`);
  const rel = relTo(root, file);
  const { tests } = parseUat(text);
  const lead = leadsAt(root);
  const req = ownerRequest({ phase, tests, lang: config.lang, lead, file: rel });
  const pending = req.counts.checklist + req.counts.signoff;
  if (pending) {
    fs.mkdirSync(runDir(root), { recursive: true });
    fs.writeFileSync(file, `${req.text}\n`);
  } else {
    fs.rmSync(file, { force: true });
    fs.rmSync(sent, { force: true });
  }
  if (!req.needsOwner && req.counts.checklist) {
    // the lane's uat step runs owner-request more than once (repeats, context-limit resumes): one notification per
    // checklist. ownerRequest's own predicate picks the checklist items, one test at a time.
    const checklist = tests.filter((t) => ownerRequest({ phase, tests: [t] }).counts.checklist).map((t) => `${t.number}. ${t.name}`).sort();
    if (JSON.stringify(readJson(sent, null)?.checklist) !== JSON.stringify(checklist)) {
      const send = deps.notify || ((key, vars) => notify(config, msg(config.lang, key, vars, { lead })));
      await send('ownerChecklist', { phase, n: req.counts.checklist, file: rel });
      writeJsonAtomic(sent, { checklist });
    }
  }
  // sign (F1): the rows a sign-off card asks the owner to accept (turbo-run ask N --sign)
  const res = { file: pending ? rel : null, needsOwner: req.needsOwner, reason: req.reason, counts: req.counts, sign: req.sign };
  out(flags.has('--json') ? JSON.stringify(res) : `${pending ? `owner request: ${rel}` : 'nothing left for the owner'}${req.needsOwner ? ` (needs-owner: ${req.reason})` : ''}`);
  return 0;
}

// Each subcommand's usage line, without the leading `usage: turbo-run ` (bin's --help prints it). Last in the file: the
// lines above are consts.
export const PHASE_USAGE = {
  'phase-step': PHASE_STEP_USAGE,
  staleness: STALENESS_USAGE,
  gates: GATES_USAGE,
  jobs: JOBS_USAGE,
  uat: UAT_USAGE,
  'state-sync': STATE_SYNC_USAGE,
  inbox: INBOX_USAGE,
  'push-request': PUSH_REQUEST_USAGE,
  'push-allow': PUSH_ALLOW_USAGE,
  questions: QUESTIONS_USAGE,
  answer: ANSWER_USAGE,
  'prep-answer': PREP_ANSWER_USAGE,
  ask: ASK_USAGE,
  'owner-gaps': OWNER_GAPS_USAGE,
  'agent-tail': AGENT_TAIL_USAGE,
  integrate: INTEGRATE_USAGE,
  'plan-drafts': PLAN_DRAFTS_USAGE,
  park: PARK_USAGE,
  note: NOTE_USAGE,
};
