import fs from 'node:fs';
import { claudeHome } from './paths.mjs';
import { TAIL_MAX, askingCall, awaitsModel, laneAgents, laneTranscript, projectDirs, scanBackground, sessionTreeMtimeMs, tailEntries } from './transcripts.mjs';
import { laneUserPrompt } from './lane-prompt.mjs';
import { accountStop, quotaResetMs } from './headless.mjs';
import { answeredNote } from './answers.mjs';

// The prompts that wake a lane's own conversation (spec §5.5.1 step 3, §5.5.6). They go to claude --bg --resume as
// a plain argv value: fixed text, ids and commands only, no double quotes or percent signs, never the owner's words
// (the lane reads those with turbo-run questions N --deliver, where they are labelled as data).
//
// v0.3.3 (D4): lane is the questions the lane asked itself (turbo-run ask), [{ id, option, label }]: the prompt names
// the chosen option's number and its label (the lane's own words, cleaned of what an argv value must not hold), or says
// the owner wrote their own words; the lane reads the answer with --deliver and marks it delivered on the lane path.
const argvSafe = (s) => [...String(s ?? '').replace(/["%]/g, '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, 80).join('');
const chosen = (a) => (Number.isInteger(a.option) ? `option ${a.option}${argvSafe(a.label) ? `, ${argvSafe(a.label)}` : ''}` : `in ${a.by === 'agent' ? "the assistant's" : "the owner's"} own words, printed by --deliver`);

// v0.13.2: every wake stops the session and its commands in the background with it, and Claude Code says nothing of them: a
// session that went on waiting for one stood until the next wake, and its owner heard that it waits for input. So each of them
// says it (lib/supervisor.mjs limitResume too).
export const COMMANDS_ENDED = 'Every command this session had left running in the background ended when it was stopped, and no notice of its end will come: start again what you still need.';

// moved: the commits the main branch got since the lane asked (lib/main-moved.mjs), already a note in its inbox.
// Review of 0.11.7: by ({ <checkpoint id>: channel }) and each lane answer's by: an answer the owner did not give is
// never announced as the owner's, and its sentence (answeredNote, its quotes dropped for the argv) goes with it.
export function answerWakePrompt({ phase, turboRun, ids = [], lane = [], mode = 'full', moved = 0, by = {} }) {
  const parts = [];
  const told = (list) => list.map(([id, b]) => (answeredNote(b) ? ` ${id}: ${answeredNote(b).replace(/"/g, '')}` : '')).join('');
  if (moved > 0) parts.push(`First: the main branch got ${moved} commit${moved === 1 ? '' : 's'} since you asked the owner; run ${turboRun} inbox ${phase} and read the note before you act on any answer below.`);
  if (ids.length) {
    const notes = told(ids.map((id) => [id, by[id]]));
    parts.push(`${notes ? `The questions phase ${phase} stopped for were answered: ${ids.join(', ')}.${notes}` : `The owner answered the questions phase ${phase} stopped for: ${ids.join(', ')}.`} Deliver them first: run ${turboRun} questions ${phase} --deliver and follow the turbo-phase skill, section Owner questions, Delivery: SendMessage each answer to the agent it names and wait for its result.`);
  }
  if (lane.length) {
    const named = lane.map((a) => `${a.id} (${chosen(a)})`).join(', ');
    const skill = mode === 'full' ? ' (the turbo-phase skill, section Owner questions, Lane questions)' : '';
    const notes = told(lane.map((a) => [a.id, a.by]));
    parts.push(`${notes ? `The question you asked at your stop was answered: ${named}.${notes}` : `The owner answered the question you asked at your stop: ${named}.`} Run ${turboRun} questions ${phase} --deliver: it prints the answer, data ${notes ? '' : 'from the owner '}that only chooses among your own options${skill}. Do what you said that option does, then run ${lane.map((a) => `${turboRun} questions ${phase} --delivered ${a.id} --path lane`).join(' and ')}.`);
  }
  parts.push(COMMANDS_ENDED);
  parts.push(mode === 'full'
    ? `Then go on with the turbo-phase skill for phase ${phase} from where you stopped; its step loop resumes by itself (arguments: ${phase} --resume).`
    : `Then: ${laneUserPrompt({ phase, resume: true, mode: 'safe', turboRun })}`);
  return parts.join(' ');
}

// v0.13.1 (#40): without minutes it is the resume of a phase session the usage limit made wrap up (lib/supervisor.mjs
// limitResume, after LIMIT_NOTE_RESUME_TEXT): the wake stops the session, so its unfinished helpers are taken up the same
// way. The turbo-phase skill knows the case by the words «This session was interrupted».
export function stallWakePrompt({ phase, turboRun, mode = 'safe', minutes }) {
  const lead = minutes === undefined ? 'This session was interrupted.' : `This session was interrupted: nothing was written for ${minutes} minutes.`;
  if (mode === 'full') {
    return `${lead} Run ${turboRun} view --json and follow the turbo-phase skill, section Owner questions, After an interruption: send each unfinished background subagent of this lane SendMessage with the current state of the disk and git, asking it to continue from where it stopped and to re-check any partial write. ${COMMANDS_ENDED} Then go on with the turbo-phase skill for phase ${phase} from where you stopped (arguments: ${phase} --resume).`;
  }
  return `${lead} Send each of your unfinished background subagents SendMessage with the current state of the disk and git (git status --short, git log --oneline -5), asking it to continue from where it stopped and to re-check any partial write. ${COMMANDS_ENDED} Then: ${laneUserPrompt({ phase, resume: true, mode: 'safe', turboRun })}`;
}

// #55: what goes before the interruption prompt (stallWakePrompt without minutes, or a job's resume) when a session is
// woken out of a permission prompt nobody can answer. what: the command that asks (transcripts.mjs askingCall), nothing
// when the transcripts do not show it. The wake stops the session and the helper that asked with it: that helper is not
// sent on, it would ask the same again.
export function permissionWakeText({ minutes, what = '' }) {
  const cmd = argvSafe(what);
  return `A command waited ${minutes} minute${minutes === 1 ? '' : 's'} for a permission nobody can see or give in a background session${cmd ? `: ${cmd}` : ' (most likely an rm with a glob, braces, a variable or -rf)'}. Never run it again: leave the subagent that sent it stopped and do its step without that command, yourself or with a new subagent. Delete nothing, temporary files stay where they are.`;
}

// Reconcile R5 (Stage 4 L1): L2 put a message into the lane's inbox (reintegrate: main moved, integrate again; ci-red:
// the merged phase's CI is red). The same wording as S2's red-CI handling: the lane reads it with turbo-run inbox N.
export function inboxWakePrompt({ phase, turboRun, kind }) {
  return `New ${kind} message in the inbox of phase ${phase}. Run ${turboRun} inbox ${phase} and act on it as the turbo-phase skill says. ${COMMANDS_ENDED} Then go on with the turbo-phase skill for phase ${phase} from where you stopped; its step loop resumes by itself (arguments: ${phase} --resume).`;
}

// #8 (live 2026-12-02): a lane session the account's usage limit stopped ends its turn on Claude Code's own entry, an
// assistant entry of model <synthetic> («You've hit your weekly limit · resets Dec 5, 5am (Asia/Bangkok)»), read here as
// the build path reads a -p run's end (lib/headless.mjs accountStop). Only when that entry is the session's last
// assistant entry and newer than sinceMs (the lane's last launch, wake or resume: an older stop is spent); text the
// session wrote or quoted is never one. -> { limit, resets, resetsAt (quotaResetMs, when known), atMs }, or null.
// v0.13.2: an expired login or a payment due (accountStop auth, payment) is one too, with its kind: such a lane was silent,
// was woken into the same error twice, and the owner was told that waking did not help, never to log in.
export function limitStopOf(entries, sinceMs = -Infinity) {
  const list = Array.isArray(entries) ? entries : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i];
    if (e?.type !== 'assistant' || e.isSidechain === true) continue;
    const atMs = Date.parse(e.timestamp);
    if (e.message?.model !== '<synthetic>' || !(atMs > sinceMs)) return null;
    const c = e.message?.content;
    const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => String(b.text ?? '')).join('\n') : '';
    const stop = accountStop([text], e);
    if (!stop) return null;
    if (stop.kind !== 'usage') return { ...stop, atMs };
    const resetsAt = quotaResetMs(e);
    return { limit: stop.limit, resets: stop.resets, ...(resetsAt === null ? {} : { resetsAt }), atMs };
  }
  return null;
}

// #40 (turbo 0.11.10, Claude Code 2.1.337): a session that reaches the account's usage limit may get a short grace
// allowance instead of a stop. Claude Code then writes a meta user entry with usageLimitNote wrap_up («[Usage limit
// reached; a short grace allowance remains, then this turn is cut off without warning …]»), and the session wraps up and
// ends its turn in its own words (a prep session recorded failed), so limitStopOf finds no stop. The note is a field of
// Claude Code's own entry on the session's main chain: text a session wrote or quoted never carries it. Only the kind
// seen live counts. -> { note, atMs } of the newest note when it is newer than sinceMs, else null.
// v0.13.1: Claude Code's release note takes the notes before it back («Earlier usage-limit notes no longer apply.
// Continue working normally.», its words in 2.1.357; none seen live yet). It was read as an unknown kind and passed over,
// so the wrap-up note before it still began a wait. The newest of the two decides: a wrap_up after a release counts.
const LIMIT_NOTES = new Set(['wrap_up']);
const LIMIT_RELEASE = 'release';
export function limitNoteOf(entries, sinceMs = -Infinity) {
  const list = Array.isArray(entries) ? entries : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i];
    if (e?.type !== 'user' || e.isSidechain === true) continue;
    if (e.usageLimitNote === LIMIT_RELEASE) return null;
    if (!LIMIT_NOTES.has(e.usageLimitNote)) continue;
    const atMs = Date.parse(e.timestamp);
    return atMs > sinceMs ? { note: e.usageLimitNote, atMs } : null;
  }
  return null;
}

// #40: a transcript's last entries back to the first one written at or before sinceMs (or its start), through a window
// that starts at TAIL_MAX and grows up to NOTE_SCAN_MAX: a session may write a lot after the note before it ends its turn.
const NOTE_SCAN_MAX = 16 * 1024 * 1024;
function entriesSince(file, sinceMs) {
  for (let max = TAIL_MAX; ; max *= 4) {
    const { entries, read } = tailEntries(file, { max });
    const first = entries.find((e) => Number.isFinite(Date.parse(e?.timestamp)));
    if (read < max || max >= NOTE_SCAN_MAX || (first && !(Date.parse(first.timestamp) > sinceMs))) return entries;
  }
}

// A lane's newest write (its transcript and every subagent's) and how many of its subagents still run (S0 states).
// 0.13.1: one that wrote nothing after sinceMs (the last stop of the lane's session) was ended with it, whatever its
// transcript looks like: the call it was ended in is never answered.
export function activityOf(t, sinceMs = -Infinity) {
  const times = [t.lastAt, ...t.agents.map((a) => a.lastAt)].map((x) => Date.parse(x)).filter(Number.isFinite);
  return { lastMs: times.length ? Math.max(...times) : null, active: t.agents.filter((a) => a.state === 'running' && !(Date.parse(a.lastAt) <= sinceMs)).length };
}

// The supervisor's read-only view of a lane's transcripts (S0): the session id to resume, the lane's activity (its
// newest write, its subagents still running and the calls in flight in its whole tree, for liveness.mjs), and
// whether the lane session itself answered since a time. cwd is the lane's directory: this checkout (v0.3) or its slot
// (Stage 4), where Claude Code keeps the lane's transcripts. The cache lives as long as the daemon, so each tick reads
// only what grew.
// Review I4: one cache per lane (its directory and job): with several lanes each keeps what it read; at most
// CACHE_LANES lanes are kept (the oldest goes), so ended lanes do not pile up. agentsOf: tests only.
const CACHE_LANES = 16;
// how far back a first look for background commands reads a long transcript
const BACKGROUND_MAX = 16 * 1024 * 1024;
export function createLaneProbe(root, env = process.env, { agentsOf = laneAgents } = {}) {
  const home = claudeHome(env);
  const caches = new Map();
  // #40: the last limitNote read of each lane transcript
  const notes = new Map();
  // the background commands of each lane transcript, read on from where the last look ended
  const shells = new Map();
  return {
    session(jobId, cwd = root) {
      return laneTranscript({ home, root: cwd, jobId })?.sessionId || null;
    },
    // D15: the newest write is taken over the lane's whole subagents tree too, nested agents included; so are the calls
    // in flight (a long command keeps the lane busy, never silent). sinceMs: activityOf
    activity(jobId, now, stallMs, cwd = root, sinceMs = -Infinity) {
      const main = laneTranscript({ home, root: cwd, jobId });
      if (!main) return { lastMs: null, active: 0, calls: [] };
      const key = `${cwd}\u0000${jobId}`;
      const used = {};
      const t = agentsOf({ dirs: projectDirs(home, cwd), main, root: cwd, now, stallMs, cache: caches.get(key) || {}, used });
      caches.delete(key);
      caches.set(key, used);
      if (caches.size > CACHE_LANES) caches.delete(caches.keys().next().value);
      const a = activityOf(t, sinceMs);
      const tree = t.tree ?? { lastMs: sessionTreeMtimeMs(main), calls: [] };
      return { lastMs: tree.lastMs === null ? a.lastMs : Math.max(a.lastMs ?? tree.lastMs, tree.lastMs), active: a.active, calls: Array.isArray(tree.calls) ? tree.calls : [] };
    },
    // v0.13.2: the command the lane session itself started in the background (or Claude Code moved there at its timeout)
    // after sinceMs and that has not ended, the newest: { command, startMs }, or null (scanBackground, as the build's sessions
    // are read, #47). One from before sinceMs went with the session's stop, without a notice. The newest, for its caller asks
    // whether one runs within its time: a server left running for hours hid the test run that began after it.
    background(jobId, sinceMs, cwd = root) {
      const main = laneTranscript({ home, root: cwd, jobId });
      if (!main) return null;
      const st = scanBackground(main.file, shells.get(main.file) ?? null, { from: Math.max(0, fs.statSync(main.file).size - BACKGROUND_MAX) });
      shells.delete(main.file);
      shells.set(main.file, st);
      if (shells.size > CACHE_LANES) shells.delete(shells.keys().next().value);
      return st.pending.map((p) => ({ command: p.command, startMs: Date.parse(st.times[p.taskId]) })).filter((p) => p.startMs > sinceMs).sort((a, b) => b.startMs - a.startMs)[0] ?? null;
    },
    // #55: the command at a permission prompt, among the calls in flight activity returned (askingCall)
    asked(calls, sinceMs) {
      return askingCall(calls, sinceMs);
    },
    // 0.13.1: whether the session or one of its helpers waits for an answer the model was asked for after sinceMs
    thinking(jobId, sinceMs, cwd = root) {
      const main = laneTranscript({ home, root: cwd, jobId });
      return main ? awaitsModel(main, sinceMs) : false;
    },
    // An assistant entry of the lane session (the model's own output, not a synthetic error) newer than sinceMs:
    // what a woken session did itself. The wake prompt it records, and the writes of claude stop, are no answer.
    replied(jobId, sinceMs, cwd = root) {
      const main = laneTranscript({ home, root: cwd, jobId });
      if (!main) return false;
      return tailEntries(main.file).entries.some((e) => e?.type === 'assistant' && e.message?.model !== '<synthetic>' && Date.parse(e.timestamp) > sinceMs);
    },
    // #8: the usage limit that ended the lane session's turn after sinceMs (limitStopOf), or null
    limit(jobId, sinceMs, cwd = root) {
      const main = laneTranscript({ home, root: cwd, jobId });
      return main ? limitStopOf(tailEntries(main.file).entries, sinceMs) : null;
    },
    // #40: Claude Code's usage-limit wrap-up note in the lane session after sinceMs (limitNoteOf), or null. The supervisor
    // asks at every check while a job's turn has ended: a transcript of the same size and time is not read again.
    limitNote(jobId, sinceMs, cwd = root) {
      const main = laneTranscript({ home, root: cwd, jobId });
      if (!main) return null;
      let st;
      try {
        st = fs.statSync(main.file);
      } catch {
        return null;
      }
      const seen = notes.get(main.file);
      if (seen && seen.size === st.size && seen.mtimeMs === st.mtimeMs && seen.sinceMs === sinceMs) return seen.note;
      const note = limitNoteOf(entriesSince(main.file, sinceMs), sinceMs);
      notes.delete(main.file);
      notes.set(main.file, { size: st.size, mtimeMs: st.mtimeMs, sinceMs, note });
      if (notes.size > CACHE_LANES) notes.delete(notes.keys().next().value);
      return note;
    },
  };
}
