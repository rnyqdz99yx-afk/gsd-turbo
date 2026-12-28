// turbo-run wait: the quiet watch of the session that leads a project. It runs in the background, says nothing while
// turbo works on its own, and ends (exit 0) at the first thing that needs that session: its end is the one notice.
//
// What it ends at is read from the records turbo keeps (recordFacts): the questions, the lane and merge and push records,
// the steps' records and supervisor.json. Only what no record keeps comes from supervisor.log (logFacts), whose lines are
// worded in lib/log-lines.mjs for the code that writes them and for this one. Every fact has a key that names it for
// good (a card's revision, a merge's commit, a stop's time), so what was told once is known again.
//
// The place (run/wait.json: the keys told, how far the log was read, when the quiet hour began) survives the wait, so
// nothing is missed between two waits and nothing told twice. One wait per project: the newest writes its own token into
// run/wait-pid.json, and an older one ends when that file no longer names it. Nothing is ever killed, so a pid that
// belongs to another program by now is never harmed.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { attendedPhases } from './attend.mjs';
import { readOwnerStop } from './autostart.mjs';
import { BuildStateDamaged, loadBuildState } from './build-queue.mjs';
import { slotPath } from './slots.mjs';
import { trustLine } from './trust.mjs';
import { githubRepo, isRed, parseRuns } from './ci.mjs';
import { loadConfig } from './config.mjs';
import { readJson, writeJsonAtomic } from './fsx.mjs';
import { LIMIT_MAX_WAITS } from './headless.mjs';
import { laneCwd, laneLabel, lanesSummary, supervisorLanes } from './lanes-state.mjs';
import { LOG_LINES, stampedLine } from './log-lines.mjs';
import { mergeState } from './merge.mjs';
import { msg, stopWords } from './messages.mjs';
import { logsDir, runDir } from './paths.mjs';
import { findPhaseDir, phaseArtifacts } from './phase-files.mjs';
import { nextStep, readProgress } from './phase-progress.mjs';
import { currentBranch, describeRecord, recordFile, refusalLine, retrying, standingRefusals } from './push.mjs';
import { readQuestions } from './questions.mjs';
import { ownerNeededPreps, readLaneStatus, standingPrompt } from './run-status.mjs';
import { comparePhase, rangeLabel } from './scheduler.mjs';
import { maskSecrets } from './secrets.mjs';
import { readSupervisor } from './sup-state.mjs';
import { clean, openQuestions, plansOf } from './view.mjs';

export const WAIT_USAGE = 'wait [--once] [--quiet-min <minutes>]';
const POLL_MS = 15000;
const QUIET_MIN = 60;
const QUIET_MAX = 24 * 60;
// How long a fact must stand before it is told. A merge: with no push to wait for, the phase is done at the next tick,
// and one notice says both. A pid that is gone: stop, resume and attend end the supervisor first and clear its pid right
// after. One that ended without a word of the run's end, or whose heartbeat is stale while its pid lives: a resume that
// starts it again (doctor takes seconds), a machine that slept.
const MERGED_MS = 60 * 1000;
const GONE_MS = 30 * 1000;
const ENDED_MS = 2 * 60 * 1000;
// A finished phase the main folder keeps from its merge, or no slot to work in: whoever has files open there may be
// about to commit them, and a slot is often free again at the next try.
const STUCK_MS = 3 * 60 * 1000;
// A told key whose fact has been away this long is forgotten: the same thing coming back later is news again. Shorter
// absences are a file being replaced.
const FORGET_MS = 5 * 60 * 1000;
// turbo's records unreadable for this long end the wait with an error: a deaf watch must not look like a quiet one.
const DEAF_MS = 5 * 60 * 1000;
const LOG_CHUNK = 8 * 1024 * 1024;
const HEAD_BYTES = 256;
const TAIL_BYTES = 64 * 1024;
const KEPT_KEYS = 300;
const SHOWN_FACTS = 12;
const TEXT_MAX = 400;

// The text of a record, a log line or GitHub on one line: no terminal escapes or control characters, secrets masked, cut.
const words = (s, n = TEXT_MAX) => {
  const t = maskSecrets(clean(String(s ?? ''))).replace(/\s+/g, ' ').trim();
  return [...t].length > n ? `${[...t].slice(0, n - 1).join('')}…` : t;
};
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const phaseWords = (phase) => (String(phase) === 'annotate' ? 'the lane markup' : `phase ${words(phase, 40)}`);
const short = (sha) => String(sha ?? '').slice(0, 7);
const pidExists = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};
const contextOf = (dir, phase) => {
  try {
    const d = findPhaseDir(dir, phase);
    const name = d ? phaseArtifacts(d).context : null;
    return name ? path.join(d, name) : null;
  } catch {
    return null;
  }
};
const sameText = (a, b) => {
  try {
    return fs.readFileSync(a, 'utf8').replace(/\r/g, '') === fs.readFileSync(b, 'utf8').replace(/\r/g, '');
  } catch {
    return false;
  }
};
const slashed = (p) => String(p).replace(/\\/g, '/');

// --- what turbo's records say -------------------------------------------------------------------------------------

// What the run does now: running, or why no supervisor runs. finished and halted come first: a supervisor writes them
// before it exits.
export function runState(root, { sup, damaged, alive, pidRuns = pidExists }) {
  if (damaged) return { state: 'damaged', why: damaged.why, at: damaged.at };
  if (!sup) return { state: 'never' };
  const id = String(sup.runStartedAt ?? '');
  if (sup.finished) return { state: 'finished', id };
  if (sup.halted) return { state: 'halted', id };
  if (alive) return { state: 'running', id };
  const stop = readOwnerStop(root);
  if (stop) return { state: 'stopped', at: stop.at };
  // a sitting in the main checkout stops the supervisor and keeps it so until attend N --done
  if (sup.lane && attendedPhases(root).length) return { state: 'attended' };
  const pid = Number.isInteger(sup.pid) && sup.pid > 0 ? sup.pid : null;
  return pid ? { state: 'dead', pid, at: sup.updatedAt ?? null, hung: pidRuns(pid) } : { state: 'ended', id, at: sup.updatedAt ?? null };
}

const RUN_OVER = (sup) => (sup.planOnly ? 'the preparation is done' : sup.range ? `phases ${rangeLabel(sup.range)} are done` : 'the milestone is done');
// Why no run is on, for the wait's first line and its look; null while one runs.
function noRun(sup, run) {
  switch (run.state) {
    case 'running': return null;
    case 'never': return 'no run was ever started here';
    case 'finished': return RUN_OVER(sup);
    case 'halted': return 'the run halted';
    case 'stopped': return `stopped with turbo-run stop${run.at ? ` at ${run.at}` : ''}`;
    case 'attended': return 'the supervisor waits for the end of a sitting';
    case 'damaged': return `supervisor.json is damaged (${words(run.why, 120)})`;
    default: return `the supervisor does not run (last check-in ${run.at ?? 'unknown'})`;
  }
}

// The run's own events. news: something that happened; without it, something that stands until somebody acts.
function runFacts(root, sup, run, tail) {
  const last = () => tail().map((l) => `log: ${l}`);
  switch (run.state) {
    case 'finished': return [{ key: `finished:${run.id}`, news: true, head: `run over: ${RUN_OVER(sup)}` }];
    case 'halted': return [{ key: `run-halted:${run.id}`, head: `the run halted${sup.lane?.phase != null ? ` at ${phaseWords(sup.lane.phase)}` : ''}: nothing goes on until a resume`, lines: [...last(), 'try again: turbo-run resume <phase> --start'] }];
    case 'stopped': return [{ key: `stopped:${run.at}`, news: true, head: `the run was stopped (turbo-run stop${run.at ? ` at ${run.at}` : ''})` }];
    case 'damaged': return [{ key: `damaged:${run.at}`, settleMs: GONE_MS, head: `supervisor crashed: its state file is damaged (${words(run.why, 120)})`, lines: ['turbo-run start keeps the file aside and rebuilds the lanes'] }];
    case 'dead': return [{
      key: `dead:${run.pid}:${run.at}`, settleMs: run.hung ? ENDED_MS : GONE_MS,
      head: `supervisor gone: pid ${run.pid} has not checked in since ${run.at ?? 'its start'} (${run.hung ? 'hung, or another program has that pid now' : 'it crashed or was ended'})`,
      lines: ['nothing goes on until it runs again: turbo-run start'],
    }];
    case 'ended': return [{ key: `ended:${run.id}:${run.at}`, settleMs: ENDED_MS, head: 'supervisor gone: it ended before the run was over', lines: [...last(), 'nothing goes on until it runs again: turbo-run start'] }];
    default: return [];
  }
}

function cardFact(q) {
  const options = (Array.isArray(q.options) ? q.options : []).filter(isObj).map((o, i) => `${i + 1}. ${words(o.label, 80)}${o.recommended ? ' (recommended)' : ''}`);
  if (q.allowOther) options.push(options.length ? 'or own words' : 'an answer in own words');
  // a live sitting the phase stands at has no answer: the session that leads conducts it
  const how = q.sitting && q.stopped ? `a live sitting: turbo-run attend ${words(q.phase, 40)}` : `answer: turbo-run answer ${words(q.phase, 40)} ${words(q.id, 64)} --option <k> --by <session|agent>`;
  return {
    // a card over a refused push and that refusal are one event
    key: q.push?.refusal ? `push:${q.phase}:${q.push.refusal}` : `card:${q.phase}:${q.id}:${q.rev || 1}`,
    head: `question card: ${phaseWords(q.phase)}, card ${words(q.id, 64)}`,
    lines: [words(q.question), ...(options.length && !(q.sitting && q.stopped) ? [options.join(' · ')] : []), `all of it: turbo-run questions --open · ${how}`],
  };
}

// What a lane's notified marks say (supervisor.json: the owner was told once): the lane waits for somebody and turbo
// does nothing more by itself. [mark, time that names it, words]
const LANE_STOPS = [
  ['blocked', (l) => l.notified.blocked && l.blockedSince, (l) => [`its session ended its turn without a result (since ${l.blockedSince})`, `look inside: claude attach ${words(l.sessionId, 80)}`]],
  // #55 (lib/supervisor.mjs permissionStep): somebody was told of the permission prompt the lane's session stands at
  ['prompt', (l) => standingPrompt(l)?.told && l.prompt.since, (l) => [
    `a command in its session waits for a permission nobody can see${l.prompt.what ? `: ${words(l.prompt.what, 100)}` : ''}`,
    `${l.prompt.told === 'later' ? 'turbo wakes the session once the rest of its work is over; sooner: ' : ''}tell the session to stop the helper that asks and to do its step without the command, or answer the prompt: claude attach ${words(l.sessionId, 80)}`,
  ]],
  ['stalled', (l) => l.notified.stalled && (l.stall?.at ?? l.launchedAt), (l) => ['its session writes nothing, and waking it did not help', `look inside: claude attach ${words(l.sessionId, 80)}`]],
  ['downgraded', (l) => l.notified.downgraded && l.launchedAt, () => ['GSD completed it before turbo\'s own checks ran, and turbo runs in safe mode now', 'turbo-run doctor says why']],
  ['undelivered', (l) => l.woken?.told && l.woken.key, (l) => [`the answers did not reach its session (${words(l.woken.failed, 160)})`]],
  ['failing', (l) => l.failingNotified && l.failingSince, (l) => [`turbo's check of it has failed since ${l.failingSince}`, 'the reason is in .planning/turbo/logs/supervisor.log']],
];

// The decisions of a discussion that is over -> its CONTEXT.md, or null: no discussion of this lane's own, or its
// CONTEXT.md is the one the main checkout has already (the prep that wrote it was told, or the user discussed it).
function discussed(root, lane) {
  let done = readProgress(root, lane.phase).done.includes('discuss');
  if (!done) {
    try {
      done = loadBuildState(runDir(root), lane.phase)?.steps?.discuss?.state === 'done';
    } catch (e) {
      if (!(e instanceof BuildStateDamaged)) throw e;
    }
  }
  if (!done) return null;
  const file = contextOf(laneCwd(root, lane), lane.phase);
  const known = lane.slot ? contextOf(root, lane.phase) : null;
  return file && known && sameText(file, known) ? null : { file };
}

// Why a finished lane's work is not merged although nothing of it is left to do -> { since (the time that names this wait),
// why }, or null: the main folder has uncommitted changes, a merge in progress or another branch out. A phase: its merge
// record keeps the reason (lib/merge.mjs waitNotified), also after the wait is over, so it counts only while the
// supervisor names it as the lane's wait or the lane's ready record has had no decision yet. A prep or the markup has no
// merge record: the supervisor's own word (jobWait).
function mergeWait(root, lane) {
  if (lane.job !== 'phase') return lane.jobWait && lane.jobWait !== 'unavailable' ? { since: lane.launchedAt, why: lane.jobWait } : null;
  const mr = mergeState(root, lane.phase);
  if (!mr?.waitNotified || mr.state === 'merged' || mr.state === 'released') return null;
  const rec = readLaneStatus(root, lane.phase);
  const undecided = rec?.status === 'ready' && rec.at !== mr.readyAt;
  return undecided || lane.mergeWait === mr.waitNotified ? { since: rec?.at ?? mr.readyAt, why: mr.waitNotified } : null;
}

// Why no phase has a slot to work in, one line per slot: what the supervisor found at its last try (supervisor.json
// slotRefused), and the free ones Claude Code does not trust (slotNotes trust-<k>). [] while a phase lane runs.
function unusableSlots(root, sup, lanes) {
  if (lanes.some((l) => l.job === 'phase')) return [];
  const refused = Object.entries(isObj(sup.slotRefused) ? sup.slotRefused : {}).map(([k, r]) => {
    const why = words(r?.why || 'no reason recorded');
    return /^slot \d/.test(why) ? why : `slot ${words(k, 10)}: ${why}`;
  });
  const untrusted = Object.keys(isObj(sup.slotNotes) ? sup.slotNotes : {}).map((n) => /^trust-(\d+)$/.exec(n)?.[1]).filter(Boolean);
  let config = {};
  try {
    config = loadConfig(root);
  } catch { /* a broken config: the slots' usual place */ }
  return [...refused, ...untrusted.map((k) => `slot ${k}: Claude Code does not trust its folder: ${trustLine(slashed(slotPath(root, config, k)))}`)];
}

const RUN_RECORD = /^p(.+)-(merge|push)\.json$/;

// Everything turbo's records say now that ends a wait: [{ key, head, lines?, news?, at?, settleMs? }], in the order it is
// told. alive: whether the supervisor sup names runs. tail(): the last lines of the log.
export function recordFacts(root, { sup, damaged = null, alive, pidRuns, tail = () => [] }) {
  const facts = [];
  const add = (key, head, lines = [], more = {}) => facts.push({ key, head, lines, ...more });
  const lanes = supervisorLanes(sup, root);
  const attended = new Set(attendedPhases(root).map((a) => String(a.phase)));
  const dir = runDir(root);
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const withRecord = (kind) => names.map((n) => RUN_RECORD.exec(n)).filter((m) => m?.[2] === kind).map((m) => m[1]).sort(comparePhase);

  // an attended phase's questions and stops are asked in its sitting
  for (const q of openQuestions(root)) if (!attended.has(String(q.phase))) facts.push(cardFact(q));

  // a push turbo could not do: refused (it stands until pushed), diverged, or failed for good or for long
  const pushStops = new Set();
  for (const r of standingRefusals(root)) {
    pushStops.add(String(r.phase));
    // v0.13.2: the same finding as another phase's refused push is told once, as that one
    if (r.same !== null) continue;
    add(`push:${r.phase}:${r.refusal}`, `push refused: ${phaseWords(r.phase)}`, [words(refusalLine(r, 'en'))]);
  }
  for (const phase of withRecord('push')) {
    const rec = readJson(recordFile(root, phase), null);
    if (rec?.outcome !== 'diverged' && !(rec?.outcome === 'failed' && (!retrying(rec) || rec.retry.told === true))) continue;
    pushStops.add(phase);
    add(`push:${phase}:${rec.requestId}:${rec.outcome}`, `push ${rec.outcome}: ${phaseWords(phase)}`, [words(describeRecord(rec).line)]);
  }

  for (const phase of withRecord('merge')) {
    const mr = mergeState(root, phase);
    if (!isObj(mr)) continue;
    const released = mr.state === 'released';
    const at = mr.finalSha || mr.mergeSha;
    if (released) add(`done:${phase}:${mr.mergeSha}`, `done: ${phaseWords(phase)}, merged into the main branch at ${short(at)}${mr.released?.ci && mr.released.ci !== 'off' ? `, CI ${words(mr.released.ci, 20)}` : ''}`, [], { news: true, covers: `merged:${phase}:${mr.mergeSha}` });
    if ((released || mr.state === 'merged') && mr.mergeSha) add(`merged:${phase}:${mr.mergeSha}`, `merged: ${phaseWords(phase)} into the main branch at ${short(at)}`, ['the push and its CI follow; turbo says done after them'], { news: true, at: mr.at, settleMs: MERGED_MS });
    // a merge that asked a card was told as that card
    if (mr.state === 'needs-owner' && !/owner question ask-\d+/.test(String(mr.reason ?? ''))) add(`merge-stop:${phase}:${mr.at}`, `stop for the owner: the merge of ${phaseWords(phase)}`, [words(mr.reason), `after the fix: turbo-run resume ${phase}`]);
  }

  for (const l of lanes) {
    const who = laneLabel(l);
    const lane = { ...l, notified: isObj(l.notified) ? l.notified : {} };
    if (isObj(l.halted)) add(`halted:${l.key}:${l.halted.at}`, `halted: ${msg('en', 'laneStopped', { phase: l.phase, why: l.halted.why }).title}`, [...(l.halted.error ? [words(l.halted.error)] : []), `try again: turbo-run resume ${words(l.phase, 40)}`]);
    if (l.phase !== null && attended.has(l.phase)) continue;
    if (!isObj(l.halted)) {
      for (const [mark, when, say] of LANE_STOPS) {
        const at = when(lane);
        if (!at) continue;
        const [why, ...rest] = say(lane);
        add(`${mark}:${l.key}:${at}`, `stop for the owner: ${who}: ${why}`, rest);
      }
    }
    const held = mergeWait(root, l);
    if (held) add(`merge-wait:${l.key}:${held.since}`, `${who} is finished, but cannot be merged`, [words(held.why), 'turbo merges it by itself once the main folder is clean and on its branch: commit these changes, or put them away'], { settleMs: STUCK_MS });
    if (l.job !== 'phase') continue;
    const rec = readLaneStatus(root, l.phase);
    const own = rec?.status === 'needs-owner' && Date.parse(rec.at) >= Date.parse(l.launchedAt);
    // a stop that asked a question was told as its card; one answered waits only for the lane to take the answer
    const asked = readQuestions(root, l.phase).some((q) => q.stopped && (q.state === 'open' || q.state === 'answered'));
    if ((own || lane.notified.owner) && !asked && !pushStops.has(l.phase)) add(`stop:${l.phase}:${own ? rec.at : l.launchedAt}`, `stop for the owner: ${who}`, [words(own ? rec.reason || 'no reason recorded' : 'human verification'), `after it: turbo-run resume ${words(l.phase, 40)}`]);
    const talk = discussed(root, l);
    if (talk) add(`discuss:${l.phase}`, `discussion done: ${who}`, talk.file ? [`its decisions: ${slashed(talk.file)}`] : [], { news: true });
  }

  for (const [key, f] of Object.entries(isObj(sup?.jobsFailed) ? sup.jobsFailed : {})) {
    const phase = /^prep-(.+)$/.exec(key)?.[1];
    if (phase) add(`prep-failed:${key}:${f?.at}`, `prep failed: ${phaseWords(phase)}`, [words(f?.why), 'the phase\'s own lane does that work instead'], { news: true });
  }
  for (const p of ownerNeededPreps(root)) {
    if (mergeState(root, p.phase)?.completed) continue;
    add(`prep-owner:${p.phase}:${p.at}`, `prep stopped for the owner: ${phaseWords(p.phase)}`, [words(p.reason || 'no reason recorded'), ...(p.questions ? [`its questions: ${p.questions}`] : [])]);
  }

  if (alive && sup.failingNotified && sup.failingSince) add(`failing:${sup.failingSince}`, `the supervisor's checks have failed since ${sup.failingSince}: nothing goes on`, tail().map((l) => `log: ${l}`));
  if (alive && !lanes.length && (sup.noReady || sup.noPhases)) {
    const left = (Array.isArray(sup.remaining) ? sup.remaining : []).map((p) => words(p, 40));
    add(`idle:${sup.runStartedAt}:${left.join(',')}`, 'the run stands still: no phase can start', [left.length ? `phases ${left.join(', ')} are parked or wait on each other: turbo-run status` : 'GSD lists no phase to run: check ROADMAP.md'], { settleMs: ENDED_MS });
  }
  const noSlot = alive && !sup.finished && !sup.halted ? unusableSlots(root, sup, lanes) : [];
  if (noSlot.length) add(`no-slot:${digest(Buffer.from(noSlot.join('\n')))}`, 'no phase runs: turbo has no slot it can use', noSlot, { settleMs: STUCK_MS });
  const run = runState(root, { sup, damaged, alive, ...(pidRuns ? { pidRuns } : {}) });
  facts.push(...runFacts(root, sup, run, tail));
  const seen = new Set();
  return { run, facts: facts.filter((f) => !seen.has(f.key) && seen.add(f.key)) };
}

// --- what only the log says --------------------------------------------------------------------------------------

export const logFile = (root) => path.join(logsDir(root), 'supervisor.log');
const digest = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 16);
function readAt(fd, from, length) {
  const buf = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const n = fs.readSync(fd, buf, got, length - got, from + got);
    if (!n) break;
    got += n;
  }
  return buf.subarray(0, got);
}

// The complete lines written since the place { offset, head, at } -> { lines: [{ at, text }], place }. head is the digest
// of the file's first bytes: another beginning, or a file shorter than the offset, is a log that was rotated or cut, and
// it is read from its start, without the lines up to the last time read (a cut may keep them). A line still being
// written stays for the next read. place null (the first wait of the project): the log's complete lines are history.
export function readLog(file, place) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch (e) {
    if (e.code === 'ENOENT') return { lines: [], place: place ?? { offset: 0, head: null, at: null } };
    throw e;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const headOf = (n) => ({ n, sha: digest(readAt(fd, 0, n)) });
    if (!place) {
      const from = Math.max(0, size - TAIL_BYTES);
      const buf = readAt(fd, from, size - from);
      const end = buf.lastIndexOf(10) + 1;
      const offset = end ? from + end : from ? size : 0;
      const at = buf.subarray(0, end).toString('utf8').split(/\r?\n/).map(stampedLine).filter(Boolean).at(-1)?.at ?? null;
      return { lines: [], place: { offset, head: headOf(Math.min(offset, HEAD_BYTES)), at } };
    }
    if (size === place.offset) return { lines: [], place };
    const same = size > place.offset && (!place.head || headOf(place.head.n).sha === place.head.sha);
    const start = same ? place.offset : 0;
    const from = Math.max(start, size - LOG_CHUNK);
    const buf = readAt(fd, from, size - from);
    const end = buf.lastIndexOf(10) + 1;
    if (!end) return { lines: [], place: same ? place : { offset: 0, head: null, at: place.at } };
    // a gap longer than one chunk: its oldest part is given up, and the first line may be half of one
    const begin = from > start ? buf.indexOf(10) + 1 : 0;
    const all = buf.subarray(begin, end).toString('utf8').split(/\r?\n/).map(stampedLine).filter(Boolean);
    const lines = same ? all : all.filter((l) => !place.at || Date.parse(l.at) > Date.parse(place.at));
    const offset = from + end;
    return { lines, place: { offset, head: headOf(Math.min(offset, HEAD_BYTES)), at: all.at(-1)?.at ?? place.at } };
  } finally {
    fs.closeSync(fd);
  }
}

// The facts of the log's lines (lib/log-lines.mjs), each named by its own time.
export function logFacts(root, lines) {
  const facts = [];
  for (const { at, text } of lines) {
    let m = LOG_LINES.phaseDone.re.exec(text);
    // a merged phase's end is its merge record's to say
    if (m && mergeState(root, m[1])?.state !== 'released') facts.push({ key: `log:done:${m[1]}:${at}`, head: `done: ${phaseWords(m[1])}` });
    m = LOG_LINES.jobMerged.re.exec(text);
    const prep = m && /^prep-(.+)$/.exec(m[1])?.[1];
    if (prep) {
      const file = contextOf(root, prep);
      facts.push({ key: `log:prep-merged:${prep}:${at}`, head: `prep merged: ${phaseWords(prep)} is prepared ahead`, lines: file ? [`its decisions: ${slashed(file)}`] : [] });
    }
    m = LOG_LINES.jobWaits.re.exec(text);
    if (m) facts.push({ key: `log:job-waits:${m[1]}:${at}`, head: `stop for the owner: ${m[1] === 'annotate' ? 'the lane markup' : `the ${m[1].replace(/^prep-/, 'prep of phase ')}`} waits`, lines: [words(m[2])] });
  }
  return facts.map((f) => ({ lines: [], ...f }));
}

// The last lines of the log, for an event that has no reason of its own.
function logTail(root, n = 3) {
  try {
    const fd = fs.openSync(logFile(root), 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const from = Math.max(0, size - 8192);
      return readAt(fd, from, size - from).toString('utf8').split(/\r?\n/).filter(Boolean).slice(-n).map((l) => words(l, 240));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

// --- the hourly look --------------------------------------------------------------------------------------------

const ALERTS = [
  ['dependabot', 'Dependabot', '[.[] | {n: .number, level: .security_advisory.severity, what: .dependency.package.name}]'],
  ['code-scanning', 'code scanning', '[.[] | {n: .number, level: (.rule.security_severity_level // .rule.severity), what: .rule.description}]'],
  // only the kind: GitHub's answer holds the secret itself, and --jq leaves it out
  ['secret-scanning', 'secret scanning', '[.[] | {n: .number, level: "secret", what: .secret_type_display_name}]'],
];
const DECISIVE = new Set(['success', 'failure', 'timed_out', 'startup_failure']);

// What GitHub says of the project now: the workflows whose newest finished run on the main branch is red, and the open
// security alerts. Every call only reads. No GitHub remote, no gh, no login, no network, a feature that is off: silence.
export function githubFacts(root, { git, gh, remote = 'origin' }) {
  const ask = (fn) => {
    try {
      return fn();
    } catch {
      return null;
    }
  };
  const repo = ask(() => githubRepo(String(git(['remote', 'get-url', remote])).trim()));
  if (!repo) return [];
  const parts = repo.split('/');
  const host = parts.length === 3 ? parts[0] : null;
  // a server other than github.com hears from turbo only once gh is logged in to it
  if (host && ask(() => gh(['auth', 'status', '--hostname', host])) === null) return [];
  const facts = [];
  const branch = ask(() => currentBranch(git));
  const newest = new Map();
  for (const r of (branch && ask(() => parseRuns(gh(['run', 'list', '-R', repo, '--branch', branch, '--limit', '50', '--json', 'databaseId,name,status,conclusion'])))) || []) {
    if (r.status === 'completed' && DECISIVE.has(r.conclusion) && !newest.has(r.name)) newest.set(r.name, r);
  }
  for (const r of newest.values()) if (isRed(r)) facts.push({ key: `ci:${r.id}`, head: `red CI on ${words(branch, 80)}: ${words(r.name, 80)} (${words(r.conclusion, 40)})`, lines: [`why: gh run view ${r.id} --log-failed`] });
  for (const [kind, label, jq] of ALERTS) {
    const list = ask(() => JSON.parse(gh(['api', ...(host ? ['--hostname', host] : []), `repos/${parts.slice(-2).join('/')}/${kind}/alerts?state=open&per_page=100`, '--jq', jq])));
    for (const a of Array.isArray(list) ? list : []) if (Number.isInteger(a?.n)) facts.push({ key: `alert:${kind}:${a.n}`, head: `security alert: ${label} #${a.n}, ${words(a.level, 20) || 'no level'}: ${words(a.what, 120)}`, lines: [] });
  }
  return facts;
}

function stepOf(root, lane, at) {
  if (isObj(lane.halted)) return `halted (${words(stopWords('en', lane.halted.why), 100)})`;
  if (Date.parse(lane.limit?.until) > at && lane.limit.kind === 'network') return `waits for the network, ${lane.limit.outage ? `outage ${lane.limit.outage} of ${LIMIT_MAX_WAITS} with no progress between them, goes on at ${Date.parse(lane.limit.goesOn) > at ? lane.limit.goesOn : lane.limit.until}` : `the API cannot be reached${lane.limit.from ? ` since ${lane.limit.from}` : ''}`}`;
  if (Date.parse(lane.limit?.until) > at) return lane.limit.kind ? `waits for the account (${lane.limit.kind === 'auth' ? 'its login expired: /login' : 'its payment or credit'}), tried again at ${lane.limit.until}` : `waits for the account's usage limit until ${lane.limit.until}`;
  const held = mergeWait(root, lane);
  if (held) return `finished, waits for its merge: ${words(held.why, 200)}`;
  if (lane.job !== 'phase') return 'at work';
  let step = null;
  try {
    step = lane.path === 'build' ? loadBuildState(runDir(root), lane.phase)?.step ?? null : nextStep(readProgress(root, lane.phase));
  } catch { /* a damaged build state: status says so */ }
  const plans = plansOf(laneCwd(root, lane), lane.phase);
  return [step ? `step ${words(step, 40)}` : 'at work', plans ? `plans ${plans.done} of ${plans.total}` : null].filter(Boolean).join(', ');
}

// The short look: whether a run is on, the lanes, the questions that wait.
function lookLines(root, { sup, run }, at) {
  const lanes = supervisorLanes(sup, root);
  const open = openQuestions(root);
  const why = noRun(sup, run);
  return [
    why ? `no run is on: ${why}` : lanesSummary({ lanes: lanes.length, questions: open.length, next: sup?.next ?? null }),
    ...lanes.map((l) => `${laneLabel(l)}: ${stepOf(root, l, at)}`),
    ...(open.length ? [`waits for an answer: ${open.slice(0, 8).map((q) => `${words(q.id, 64)} (${phaseWords(q.phase)})`).join(', ')}${open.length > 8 ? ` and ${open.length - 8} more` : ''}`] : []),
  ];
}

// --- the wait --------------------------------------------------------------------------------------------------

const placeFile = (root) => path.join(runDir(root), 'wait.json');
const pidFile = (root) => path.join(runDir(root), 'wait-pid.json');

// null: no wait of this project has told anything yet (or a crash damaged the file).
function readPlace(root) {
  const p = readJson(placeFile(root), null);
  return p?.v === 1 && isObj(p.told) ? { v: 1, told: p.told, log: isObj(p.log) && Number.isInteger(p.log.offset) ? p.log : null, since: p.since ?? null } : null;
}

// A key of a log line, a CI run or an alert is looked for once and never missed again (look forgets only what a record
// named): the newest KEPT_KEYS of them stay.
function writePlace(root, place) {
  const keys = Object.keys(place.told);
  const once = keys.filter((k) => /^(?:log|ci|alert):/.test(k)).sort((a, b) => String(place.told[b]).localeCompare(String(place.told[a])));
  for (const k of once.slice(KEPT_KEYS)) delete place.told[k];
  writeJsonAtomic(placeFile(root), place);
}

const factLines = (facts) => [
  ...facts.slice(0, SHOWN_FACTS).flatMap((f) => [`- ${f.head}`, ...(f.lines ?? []).filter(Boolean).map((l) => `  ${l}`)]),
  ...(facts.length > SHOWN_FACTS ? [`- and ${facts.length - SHOWN_FACTS} more: turbo-run brief`] : []),
];
const clock = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');

// What --quiet-min says -> whole minutes from 1 to a day; null when it says anything else.
export function quietMinutes(value) {
  const n = /^\d+$/.test(String(value)) ? Number(value) : NaN;
  return n >= 1 && n <= QUIET_MAX ? n : null;
}

// The command. deps: alive(sup) (the supervisor's own liveness rule), say(text) (resolves once the text is out,
// never when nobody reads any more: then nothing is marked as told), git and gh (lib/push.mjs, lib/ci.mjs), openSessions() (the ids of the
// interactive Claude Code sessions, or a throw), session (this one's id), now, sleep and pollMs. Returns the exit code.
export async function runWait(root, { once = false, quietMin = QUIET_MIN } = {}, deps) {
  const { alive, say, git, gh, openSessions = () => { throw new Error('not known'); }, session = null, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pollMs = POLL_MS, pidRuns } = deps;
  const start = now();
  const quietMs = quietMin * 60 * 1000;
  const firstSeen = new Map();
  const goneSince = new Map();
  const tail = () => logTail(root);

  // One look at the records and the log -> { fresh (to be told now), settling, run, sup, place (the log read on), moved }
  const look = (settle) => {
    const at = now();
    const saved = readPlace(root);
    const place = saved ?? { v: 1, told: {}, log: null, since: null };
    const { sup, damaged } = readSupervisor(root);
    const isAlive = Boolean(sup) && alive(sup);
    // a file that cannot be read at this moment says nothing: the next look decides
    const { run, facts } = recordFacts(root, { sup, damaged, alive: isAlive, tail, ...(pidRuns ? { pidRuns } : {}) });
    const log = readLog(logFile(root), place.log);
    const all = [...facts, ...logFacts(root, log.lines)];
    let moved = !saved || log.place !== place.log;
    place.log = log.place;
    // the first wait of a project: what happened before it is history; what stands is told
    if (!saved) for (const f of facts) if (f.news) place.told[f.key] = clock(at);
    const here = new Set(all.map((f) => f.key));
    for (const k of Object.keys(place.told)) {
      if (here.has(k) || /^(?:log|ci|alert):/.test(k)) {
        goneSince.delete(k);
        continue;
      }
      if (!goneSince.has(k)) goneSince.set(k, at);
      if (at - goneSince.get(k) >= FORGET_MS) {
        delete place.told[k];
        goneSince.delete(k);
        moved = true;
      }
    }
    for (const k of firstSeen.keys()) if (!here.has(k)) firstSeen.delete(k);
    const due = all.filter((f) => {
      if (Object.hasOwn(place.told, f.key)) return false;
      if (!firstSeen.has(f.key)) firstSeen.set(f.key, at);
      const since = Date.parse(f.at) || firstSeen.get(f.key);
      return !settle || !f.settleMs || at - since >= f.settleMs;
    });
    const covered = new Set(all.map((f) => f.covers).filter(Boolean));
    // settling: a fact that has not stood long enough yet
    const settling = all.some((f) => !Object.hasOwn(place.told, f.key) && !due.includes(f));
    return { fresh: due.filter((f) => !covered.has(f.key)), settling, run, sup, place, moved };
  };
  const github = (place) => githubFacts(root, { git, gh, remote: remoteOf(root) }).filter((f) => !Object.hasOwn(place.told, f.key));
  // told, then written down: a wait cut off in between tells once more rather than never
  const tell = async (place, facts, lines) => {
    await say(lines.join('\n'));
    for (const f of facts) for (const k of [f.key, f.covers]) if (k) place.told[k] = clock(now());
    const why = savePlace(place);
    if (why) await say(`warn: what was told could not be written down (${why}): the next wait tells it again`);
  };
  const savePlace = (place) => {
    try {
      writePlace(root, place);
      return null;
    } catch (e) {
      return words(e?.code ?? e?.message, 200);
    }
  };
  const unreadable = (e) => say(`turbo-run wait: turbo's records cannot be read: ${words(String(e?.message ?? e).split(/\r?\n/)[0], 300)}`);

  if (once) {
    let r;
    try {
      r = look(false);
    } catch (e) {
      await unreadable(e);
      return 1;
    }
    const facts = [...r.fresh, ...github(r.place)];
    await tell(r.place, facts, [`turbo-run wait, one look at ${clock(now())}`, ...factLines(facts), ...(facts.length ? [] : ['- nothing new']), ...lookLines(root, r, now()).map((l) => `  ${l}`)]);
    return 0;
  }

  const token = randomUUID();
  const claim = () => writeJsonAtomic(pidFile(root), { pid: process.pid, token, ...(session ? { session } : {}), at: clock(now()) });
  claim();
  // gone or unreadable is nobody's claim: only a file that names another wait ends this one
  const mine = () => {
    const held = readJson(pidFile(root), null);
    return !held?.token || held.token === token;
  };
  const leave = () => {
    try {
      if (readJson(pidFile(root), null)?.token === token) fs.rmSync(pidFile(root), { force: true });
    } catch { /* a leftover harms nothing */ }
  };
  // whether the session that started this wait still reads it: only when it was listed at the start and is not now. A
  // wait whose session is gone (its window closed) must not mark as told what nobody read.
  const listed = () => {
    try {
      return openSessions().includes(session);
    } catch {
      return null;
    }
  };
  const known = session ? listed() === true : false;
  const deserted = () => known && listed() === false;

  let deafSince = null;
  let introduced = false;
  let since = null;
  for (;;) {
    if (!mine()) {
      // no notice: a session that started the next wait at every end would take the place back, and two chats would go on so
      const by = readJson(pidFile(root), null)?.session;
      // after /clear a chat has a new id, and this line may reach it: so it compares, and is not told that it was replaced
      const whose = by && by === session ? '' : `${by ? `It was started by session ${words(by, 80)}. ` : ''}When that is not this chat (turbo-run journal where prints its id), another chat leads this project now`;
      await say(`turbo-run wait: a newer wait took over; this one ends. This is no notice: do not start another wait.${whose ? ` ${whose}: tell the user so once, and leave the project to it.` : ''}`);
      return 0;
    }
    let r = null;
    try {
      r = look(true);
      deafSince = null;
    } catch (e) {
      deafSince ??= now();
      if (now() - deafSince >= DEAF_MS) {
        await unreadable(e);
        leave();
        return 1;
      }
    }
    if (r) {
      // the quiet hour goes on over a restarted wait, so a busy run gets its look too; one long past begins again
      const began = Date.parse(r.place.since);
      since ??= began <= start && start - began < quietMs ? began : start;
      if (r.place.since !== clock(since)) {
        r.place.since = clock(since);
        r.moved = true;
      }
      const quiet = now() - Date.parse(r.place.since) >= quietMs;
      if (r.fresh.length || quiet) {
        if (deserted()) {
          await say('turbo-run wait: the session that started it is no longer open; nothing was marked as told. Start it again: turbo-run wait');
          leave();
          return 0;
        }
        if (!mine()) continue;
        const news = quiet ? github(r.place) : [];
        const facts = [...r.fresh, ...news];
        if (quiet) r.place.since = clock(now());
        await tell(r.place, facts, [
          `turbo-run wait, ${clock(now())}: ${r.fresh.length ? 'this happened' : `the look every ${quietMin} min`}`,
          ...factLines(facts),
          ...(quiet ? lookLines(root, r, now()).map((l) => `  ${l}`) : []),
          `${facts.length ? 'Act on it, then start' : 'Start'} the wait again: turbo-run wait`,
        ]);
        leave();
        return 0;
      }
      // a place that cannot be written now is written later: the log is read again from the old one
      if (r.moved) savePlace(r.place);
      if (!introduced && !r.settling) {
        introduced = true;
        if (r.run.state !== 'running') await say(`turbo-run wait: no run is on (${noRun(r.sup, r.run)}); only the look after ${quietMin} min goes on, and a run that starts is seen`);
      }
    }
    await sleep(r ? Math.max(1, Math.min(pollMs, since + quietMs - now())) : pollMs);
  }
}

function remoteOf(root) {
  try {
    return loadConfig(root).push?.remote || 'origin';
  } catch {
    return 'origin';
  }
}
