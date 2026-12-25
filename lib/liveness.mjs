// Whether a session is busy, active or silent (spec §5.5.6, Stage 4 liveness), one rule for the view and the supervisor.
// Claude Code writes nothing to a transcript while a tool call runs: the call's tool_use stays the last entry until
// its tool_result comes back. A command (Bash, PowerShell) runs at most its timeout, then Claude Code ends it (or
// moves it to the background) and writes the result. So a session with a command in flight within its timeout is
// busy, never silent; a command past its timeout with nothing written since is silent at once. Pure: no imports.

// The timeout of a command without one in its input: Claude Code 2.1.29x runs such a command up to 600000 ms (seen in
// its transcripts: commands without a timeout ran 523 s, and timed out at 601 s), whatever older docs say (120000).
export const COMMAND_TIMEOUT_MS = 600000;
// BASH_MAX_TIMEOUT_MS can raise Claude Code's 600000 cap; a longer timeout in the input still counts as an hour.
const TIMEOUT_CAP_MS = 3600000;
// Time past a command's timeout for Claude Code to end it and write its result.
export const OVERRUN_MS = 120000;
// A command in flight at least this long is a long command the view names.
export const LONG_CALL_MS = 60000;
const COMMANDS = new Set(['Bash', 'PowerShell']);
// Calls that wait for a helper: the helper's own transcript, in the session's subagents tree, tells whether it lives.
export const HELPER_TOOLS = new Set(['Agent', 'Task']);
// Stall wakes in a row without an answer from the session; then the supervisor tells the owner once and wakes no more.
export const MAX_STALL_WAKES = 2;

const tsOf = (e) => {
  const ms = Date.parse(e?.timestamp);
  return Number.isFinite(ms) ? ms : null;
};

function commandTimeout(v) {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.min(n, TIMEOUT_CAP_MS) : COMMAND_TIMEOUT_MS;
}

// The tool calls in flight among a transcript's entries (oldest first, as tailEntries returns them): the tool_use
// blocks of its last assistant message (Claude Code writes each block as an entry of its own, under one message id)
// that no tool_result answers. A run_in_background call is left out: its result comes back at once. A prompt after
// that message (a wake, a message to the session; not a meta entry) means its calls were left: none is in flight.
// Each is { id, tool, startMs, timeoutMs }. startMs is the newest time of the message's own entries and of the results
// after it (no other entry, so a later write never renews it): calls of one message may run one after another, so the
// last result written is the earliest a call still pending started. timeoutMs is a command's timeout (its input's,
// else COMMAND_TIMEOUT_MS) for the first call still pending only: a call after it may wait in line until it ends, so no
// deadline is known for it, nor for a call of another tool.
export function callsInFlight(entries) {
  const list = Array.isArray(entries) ? entries : [];
  let last = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.type === 'assistant') {
      last = i;
      break;
    }
  }
  if (last < 0) return [];
  const mid = list[last].message?.id;
  const ofMessage = (e) => e?.type === 'assistant' && (mid ? e.message?.id === mid : e === list[last]);
  const first = mid ? list.findIndex(ofMessage) : last;
  const answered = new Set();
  let startMs = null;
  const seen = (e) => {
    const t = tsOf(e);
    if (t !== null && (startMs === null || t > startMs)) startMs = t;
  };
  for (let i = first; i < list.length; i++) {
    const e = list[i];
    if (ofMessage(e)) {
      seen(e);
      continue;
    }
    if (e?.type !== 'user' || e.isMeta === true) continue;
    const c = e.message?.content;
    const results = Array.isArray(c) ? c.filter((b) => b?.type === 'tool_result' && typeof b.tool_use_id === 'string') : [];
    if (!results.length) return [];
    for (const b of results) answered.add(b.tool_use_id);
    seen(e);
  }
  if (startMs === null) return [];
  const calls = [];
  for (let i = first; i <= last; i++) {
    const c = ofMessage(list[i]) ? list[i].message?.content : null;
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (b?.type !== 'tool_use' || typeof b.id !== 'string' || answered.has(b.id)) continue;
      const input = b.input && typeof b.input === 'object' ? b.input : {};
      if (input.run_in_background === true) continue;
      const tool = String(b.name ?? '');
      calls.push({ id: b.id, tool, startMs, timeoutMs: !calls.length && COMMANDS.has(tool) ? commandTimeout(input.timeout) : null });
    }
  }
  return calls;
}

// 0.13.1: when the model was asked for the message a transcript waits for (ms), or null while it waits for none. Claude
// Code writes a message once it is whole (2.1.29x: each block of it, with no stop_reason yet), so while the model thinks
// or writes a long file nothing is written, for minutes at a time: the transcript ends in what the model was sent, a
// prompt or the results of all its calls. None is awaited after a turn that ended or was interrupted, nor while a call is
// unanswered (one in the background too: it stands at a permission prompt, its result comes back at once otherwise).
const TURN_GOES_ON = new Set(['tool_use', 'pause_turn']);
export function modelAskedMs(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const last = list.findLast((e) => e?.type === 'assistant' || (e?.type === 'user' && e.isMeta !== true));
  if (!last) return null;
  const blocks = (e) => (Array.isArray(e?.message?.content) ? e.message.content : []);
  if (last.type === 'user' && !blocks(last).some((b) => b?.type === 'tool_result')) {
    const text = typeof last.message?.content === 'string' ? last.message.content : blocks(last).map((b) => b?.text ?? '').join('');
    return text.startsWith('[Request interrupted') ? null : tsOf(last);
  }
  const message = list.findLast((e) => e?.type === 'assistant')?.message;
  if (last.type === 'assistant' && message?.stop_reason && !TURN_GOES_ON.has(message.stop_reason)) return null;
  const answered = new Set(list.flatMap((e) => (e?.type === 'user' ? blocks(e) : [])).map((b) => b?.tool_use_id));
  const own = list.filter((e) => e?.type === 'assistant' && (message?.id ? e.message?.id === message.id : e.message === message));
  return own.flatMap(blocks).some((b) => b?.type === 'tool_use' && !answered.has(b.id)) ? null : tsOf(last);
}

// The time by which Claude Code has ended a command and written its result.
const deadline = (c) => c.startMs + c.timeoutMs + OVERRUN_MS;
// Whether a command in flight is past that time: it hangs, or it never began to run (a permission prompt).
export const overran = (c, nowMs) => Number.isFinite(c?.startMs) && Number.isFinite(c?.timeoutMs) && nowMs > deadline(c);

// The liveness of a session, or of its whole tree (its transcript and every subagent's, at any depth), from its
// newest write lastMs and the calls in flight (callsInFlight of each transcript):
// busy: a command runs within its timeout and OVERRUN_MS;
// silent: a command ran past that and nothing was written after its deadline, or nothing was written for stallMs
// (a call of another tool has no deadline: only the write rule counts for it);
// active: anything else, and always when nothing could be read (lastMs null is no proof of silence).
// floorMs (a launch or a wake) restarts the count: silence counts from it, and a command whose deadline passed before
// it is no overrun. Returns { state, call }: busy, the command running longest; silent by an overrun, that command;
// otherwise null.
export function liveness({ lastMs, calls = [], nowMs, stallMs, floorMs = 0 }) {
  const commands = (Array.isArray(calls) ? calls : []).filter((c) => Number.isFinite(c?.startMs) && Number.isFinite(c?.timeoutMs));
  const oldest = (l) => l.reduce((a, b) => (b.startMs < a.startMs ? b : a));
  const busy = commands.filter((c) => nowMs <= deadline(c));
  if (busy.length) return { state: 'busy', call: oldest(busy) };
  if (!Number.isFinite(lastMs)) return { state: 'active', call: null };
  const floor = Number.isFinite(floorMs) ? floorMs : 0;
  const over = commands.filter((c) => deadline(c) > floor && lastMs <= deadline(c));
  if (over.length) return { state: 'silent', call: oldest(over) };
  return { state: nowMs - Math.max(lastMs, floor) >= stallMs ? 'silent' : 'active', call: null };
}

// The command a view names as long: { since (ISO) } while a busy session's command has run LONG_CALL_MS, else null.
export function longCall(live, nowMs) {
  return live?.state === 'busy' && nowMs - live.call.startMs >= LONG_CALL_MS ? { since: new Date(live.call.startMs).toISOString() } : null;
}

// v0.13.2: a process that beats in a record of its own (a build, a slicing ahead, a dependency install, a session's seat) and lives under a
// beat too old. A machine that slept wakes to exactly that, and whoever looks first sees the process before its timer
// could fire: it has lateMs for its next beat, one beat and half of one more for a late timer. Counted from look to look,
// from the first that saw this beat (key: the record, its pid and its beat); a look that comes later than lateMs after the
// one before is another sleep, and the time starts anew, at most LATE_SLEEPS times (whoever looks that seldom gets an answer
// too). After it, what lives under that pid is hung or another process. -> true while the process counts as alive
const LATE_SLEEPS = 10;
const lateBeats = new Map();
export function beatLate(key, { now = Date.now(), lateMs }) {
  const seen = lateBeats.get(key) ?? { ms: 0, sleeps: 0, last: now };
  const gap = Math.max(0, now - seen.last);
  const slept = gap > lateMs && seen.sleeps < LATE_SLEEPS;
  seen.ms = slept ? 0 : seen.ms + gap;
  if (slept) seen.sleeps += 1;
  seen.last = now;
  lateBeats.set(key, seen);
  return seen.ms < lateMs;
}

// v0.13.2: the time the machine slept between two looks of a loop that looks every periodMs, 0 when it did not: a look that
// comes more than a minute late, and later than three of its periods. A limit read off the clock (a session silent for 15
// minutes, an install of 30) counts only while the machine ran: every session, install and lane at work when a computer
// went to sleep was ended or woken as silent at the first look after it, and counted as a failed try.
// v0.13.4 (a live run of 2026-12-24: «the machine slept (2 min)», and it had not: the disk could not keep up, and the loop itself was held by
// what it was doing): a loop that a command or a file held looks late too, but the machine ran on, and with it the sessions
// whose silence and time then counted anew at each such stop. busyMs: how long this process was at work itself in that gap
// (the difference of two workMs). What is left is a gap in which it only waited: the machine slept, or stood still as a whole; the
// two look alike from inside. (A machine that goes to sleep in the middle of such a command counts as awake.)
export const sleptMs = (gapMs, periodMs, busyMs = 0) => {
  const gap = gapMs - busyMs;
  return gap > Math.max(60000, 3 * periodMs) ? gap : 0;
};
// Node's own count of the time its event loop was not waiting (ms since it began), a synchronous command included
export const workMs = () => performance.eventLoopUtilization().active;
