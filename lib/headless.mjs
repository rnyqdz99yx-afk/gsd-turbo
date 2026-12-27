import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { laneSettings, resolveBin, sessionFreeEnv } from './claude.mjs';
import { LANE_TMP_KEY, laneTmpBase, prepareLaneTmp, removeLaneTmp } from './lane-tmp.mjs';
import { eachLine } from './cost.mjs';
import { ensureDir, readJson, readJsonState, writeJsonAtomic } from './fsx.mjs';
import { claudeHome, turboHome } from './paths.mjs';
import { processAlive } from './merge-lock.mjs';
import { withFileLock } from './questions.mjs';
import { maskSecrets } from './secrets.mjs';
import { actionOf, scanBackground, sessionById, sessionHelperFiles, sessionTreeMtimeMs, projectKey, tailEntries } from './transcripts.mjs';
import { beatLate, callsInFlight, sleptMs, workMs } from './liveness.mjs';
import { holdSession } from './win-job.mjs';

// Stage 6 B1 (spec §6.2): the build path's short role sessions run headless, as `claude -p` with stream-json output and
// the prompt on stdin. This module builds their command line, environment and settings, runs them, watches them and
// caps how many run on the machine at once.

export const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

// The calling Claude Code session's markers, its messaging socket and token, and its effort: a child that inherits them
// takes itself for a nested session, or reports into the owner's session. CLAUDE_CODE_SESSION_ID and CLAUDE_JOB_DIR go
// through sessionFreeEnv. Compared upper-cased: Windows env names are case-insensitive.
export const DROP_ENV = Object.freeze(['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'AI_AGENT']);

// appendViaFile and usageSource are set by the live probe (scripts/headless-probe.mjs).
// Probe findings (scripts/headless-probe.mjs, 2026-10-17, Claude Code 2.1.302, Windows 11 / win32), all nine PASS:
// P1 stream-json: events system/hook_started, system/hook_response (SessionStart hooks, before init even without
//    --include-hook-events), system/init, assistant, rate_limit_event, user, result/success. init carries session_id,
//    model (claude-opus-5-5), tools (no AskUserQuestion), permissionMode bypassPermissions, its own messaging socket;
//    result carries result, is_error, subtype, session_id, usage (the four keys, numbers). result.usage is the whole run
//    (input and cache counts equal the sum over message ids); the stream's per-message output_tokens are a snapshot
//    from the message start (21 against 158), so the stream sum undercounts output: usageSource 'result'.
// P2 --effort: accepted with -p; an unknown value only warns on stderr and runs at the default (EFFORTS checks it here).
// P3 --agent: applied (init.tools = the agent's tools line exactly, no Edit); init has no agent field.
// P4 --settings: the lane guard denies a write outside the checkout, allows one inside; TURBO_LANE=1 reaches the shell.
// P5 --resume after -p: the same session id (resumeKeepsId true), the context kept (a Cyrillic token repeated), the
//    same transcript grows.
// P6 transcript: <config dir>/projects/<projectKey(cwd)>/<session id>.jsonl, as transcriptPath computes it.
// P7 GSD hooks in -p: SessionStart, PreToolUse, PostToolUse and Stop hooks run and succeed; Write, Read, Edit and a
//    git commit go through.
// P8 tree kill: taskkill /T /F from the claude pid ends the shell and its node grandchild; claude exits in 290 ms.
// P9 --append-system-prompt-file: known and applied (absent from claude --help): appendViaFile true.
export const HEADLESS = Object.freeze({ model: 'opus', timeoutMin: 120, stallMin: 15, pollMs: 5000, killGraceMs: 5000, closeGraceMs: 2000, appendViaFile: true, usageSource: 'result' });

const NAME = /^[A-Za-z0-9_-]{1,64}$/;
const KEY = /^[A-Za-z0-9._-]{1,64}$/;

// The argv after the claude binary. Never a prompt argument: the prompt goes on stdin. --disallowedTools
// AskUserQuestion always, as for lanes: a session that needs the owner prints an OWNER QUESTION block instead.
export function buildHeadlessArgs({ model = HEADLESS.model, effort, settingsFile, agent, appendSystemPromptFile, resume } = {}) {
  if (effort !== undefined && !EFFORTS.includes(effort)) throw new Error(`headless: effort must be one of ${EFFORTS.join(', ')}, got ${JSON.stringify(effort)}`);
  if (agent !== undefined && !NAME.test(String(agent))) throw new Error(`headless: bad agent name ${JSON.stringify(agent)}`);
  if (resume !== undefined && !NAME.test(String(resume))) throw new Error(`headless: bad session id ${JSON.stringify(resume)}`);
  const append = appendSystemPromptFile === undefined
    ? []
    : HEADLESS.appendViaFile
      ? ['--append-system-prompt-file', String(appendSystemPromptFile)]
      : ['--append-system-prompt', fs.readFileSync(appendSystemPromptFile, 'utf8')];
  return [
    '-p', '--output-format', 'stream-json', '--verbose',
    '--model', String(model),
    ...(effort !== undefined ? ['--effort', effort] : []),
    '--permission-mode', 'bypassPermissions',
    ...(settingsFile !== undefined ? ['--settings', String(settingsFile)] : []),
    '--disallowedTools', 'AskUserQuestion',
    ...(agent !== undefined ? ['--agent', String(agent)] : []),
    ...append,
    ...(resume !== undefined ? ['--resume', String(resume)] : []),
  ];
}

const DROP = new Set(DROP_ENV);
export function headlessEnv(env = process.env) {
  return Object.fromEntries(Object.entries(sessionFreeEnv(env)).filter(([k]) => !DROP.has(k.toUpperCase())));
}

// The session's settings file: the lane settings (TURBO_LANE, TMP/TEMP/TMPDIR, the control root, the write guard with
// cwd as the checkout). The temp directory is <turbo home>/tmp/<project key>/p<key>; the file lies next to it, not in it:
// the guard allows writes to the temp directory, and a session must never rewrite its own guard. resumeSession reuses
// the same file. Lanes keep their temp directories next to these (lanes-state.mjs laneKey: <phase>, prep-<phase>,
// annotate), and preparing one empties it: a key that a lane could have is refused (B4 keys: <phase>-<slice>).
// #19: env, the lanes.env values of the slot or build worktree cwd is (lib/lane-env.mjs slotEnv), goes into the file.
const LANE_KEY = LANE_TMP_KEY;
function checkKey(key) {
  if (!KEY.test(String(key ?? ''))) throw new Error(`headless: bad session key ${JSON.stringify(key)}`);
  if (LANE_KEY.test(key)) throw new Error(`headless: session key ${key} is a lane's (a phase, prep-<phase> or annotate)`);
}
export function sessionSettings({ root, key, cwd, controlRoot, guard = true, platform = process.platform, env = {} }) {
  checkKey(key);
  const tmpDir = prepareLaneTmp(root, key);
  const settingsFile = path.join(laneTmpBase(root), `p${key}.settings.json`);
  writeJsonAtomic(settingsFile, JSON.parse(laneSettings({ tmpDir, controlRoot, cwd, guard, platform, env })));
  return { settingsFile, tmpDir };
}

// Removes what sessionSettings made for a key once its session is over for good (after any resume): the settings file
// and the temp directory (lane-tmp.mjs removeLaneTmp: throws when the directory is in use or resolves elsewhere).
export function removeSessionSettings({ root, key }) {
  checkKey(key);
  fs.rmSync(path.join(laneTmpBase(root), `p${key}.settings.json`), { force: true });
  removeLaneTmp(root, key);
}

export const USAGE_KEYS = Object.freeze(['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens']);

// One stdout line of stream-json: a JSON object, or null (blank, cut short, not an object).
export function parseStreamLine(line) {
  const s = String(line ?? '').replace(/\r$/, '');
  if (!s.trim()) return null;
  try {
    const v = JSON.parse(s);
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

export function newStreamState() {
  return { sessionId: null, model: null, tools: null, byMessage: new Map(), texts: new Map(), asked: null, result: null, isError: null, subtype: null, resultUsage: null, events: 0 };
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const validId = (v) => typeof v === 'string' && NAME.test(v);

// Folds one stream-json event into the state (mutated and returned). init names the session (SessionStart hook events
// come before it); an assistant event's usage is kept per message id, the last one winning (stream-json repeats a
// message once per content block); the result event gives the final text, the error flag and the run's usage. Any
// event's valid session_id fills a session id still unknown.
export function foldEvent(state, event) {
  if (!isObj(event)) return state;
  state.events++;
  if (event.type === 'system' && event.subtype === 'init') {
    if (validId(event.session_id)) state.sessionId = event.session_id;
    if (typeof event.model === 'string') state.model = event.model;
    if (Array.isArray(event.tools)) state.tools = event.tools;
  } else if (event.type === 'assistant' && isObj(event.message) && event.message.id) {
    if (isObj(event.message.usage)) state.byMessage.set(String(event.message.id), event.message.usage);
    // v0.8.1: the text of each assistant message, in order (messagesOf): the run's result is its LAST message, and a
    // notice that arrives after the answer (a background command that ended, a hook) replaces it there
    const id = String(event.message.id);
    for (const block of Array.isArray(event.message.content) ? event.message.content : []) {
      // v0.13.2: the same notice buried an OWNER QUESTION: the last text of the session itself with such a block is kept
      // (asked) until the session works on: a tool call after it, not a remark, takes the question back
      if (!event.parent_tool_use_id && isObj(block)) {
        if (block.type === 'tool_use') state.asked = null;
        else if (block.type === 'text' && parseOwnerQuestion(block.text)) state.asked = block.text;
      }
      if (!isObj(block) || block.type !== 'text' || typeof block.text !== 'string' || !block.text.trim()) continue;
      const parts = state.texts.get(id) ?? [];
      if (!parts.includes(block.text)) state.texts.set(id, [...parts, block.text]);
    }
  } else if (event.type === 'result') {
    state.result = String(event.result ?? '');
    state.isError = event.is_error === true;
    state.subtype = typeof event.subtype === 'string' ? event.subtype : null;
    // v0.13.2: a run of several turns (a background command that ended after the answer) has a result for each, with the
    // usage of that turn alone
    if (isObj(event.usage)) state.resultUsage = sumUsage([state.resultUsage, event.usage]);
  }
  if (state.sessionId === null && validId(event.session_id)) state.sessionId = event.session_id;
  return state;
}

// The texts of the session's assistant messages, oldest first: the last MESSAGES_KEPT, each cut to MESSAGE_MAX
// characters (a role's verdict is a few thousand).
const MESSAGES_KEPT = 30;
const MESSAGE_MAX = 65536;
export const messagesOf = (state) => [...(state.texts?.values() ?? [])].slice(-MESSAGES_KEPT).map((parts) => parts.join('\n').slice(0, MESSAGE_MAX));

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const sumUsage = (list) => Object.fromEntries(USAGE_KEYS.map((k) => [k, list.reduce((sum, u) => sum + num(u?.[k]), 0)]));
// The session's token usage: the result events' (each turn's, probe P1) when there are any, else the last usage of
// each distinct message id summed (its output_tokens undercount: the stream's are start-of-message snapshots).
export const usageOf = (state) => sumUsage(state.resultUsage && HEADLESS.usageSource === 'result' ? [state.resultUsage] : [...state.byMessage.values()]);
// v0.13.2: the usage of the session's helpers since sinceMs, which no result event counts: every call of the subagent
// transcripts once by its message id, each field's largest value over its lines (as lib/cost.mjs counts a lane's).
function helpersUsage(main, sinceMs) {
  const calls = new Map();
  for (const file of sessionHelperFiles(main)) {
    try {
      if (fs.statSync(file).mtimeMs < sinceMs) continue;
      eachLine(file, (line) => {
        const e = parseStreamLine(line);
        if (e?.type !== 'assistant' || !isObj(e.message?.usage) || !(Date.parse(e.timestamp) >= sinceMs)) return;
        const id = e.message.id ?? `${file}|${e.uuid ?? calls.size}`;
        const was = calls.get(id);
        calls.set(id, Object.fromEntries(USAGE_KEYS.map((k) => [k, Math.max(num(was?.[k]), num(e.message.usage[k]))])));
      });
    } catch { /* gone, or cannot be read: not counted */ }
  }
  return sumUsage([...calls.values()]);
}

// Where Claude Code keeps the session's transcript: the file found by its id, else
// <home>/projects/<projectKey(cwd)>/<id>.jsonl (probe P6).
export function transcriptPath({ home, cwd, sessionId, platform = process.platform }) {
  const P = platform === 'win32' ? path.win32 : path.posix;
  const found = sessionById({ home, root: cwd, sessionId });
  if (found) return found.file;
  return P.join(home, 'projects', projectKey(P.resolve(cwd)), `${sessionId}.jsonl`);
}

// spec §6.5: a session that needs the owner ends its final message with this block (lib/questions.mjs CONTEXT_MAX and
// LANE_OPTIONS_MAX are the same limits):
//   ## OWNER QUESTION
//   Question: <one line; a model wraps it, or starts it on the next line, all the same: read up to a blank line>
//   Context: <text, may span lines until Options:>
//   Options:
//   1. <label> — <description> (recommended)
// No options: a free-text question.
export const OWNER_CONTEXT_MAX = 600;
export const OWNER_OPTIONS_MAX = 4;
const OQ_HEADING = /^#{2,3}[ \t]*OWNER QUESTION[ \t]*:?[ \t]*$/i;
const ANY_HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const RECOMMENDED = /\s*\((?:recommended|рекомендуется)\)\s*$/i;
// v0.7.1: the option that allows the changes the Files line names (the red-tests fixer's scope, lib/build.mjs fixRed)
const GRANTS = /\s*\(grants\)\s*/i;
// v0.11.7: the option that accepts the verification gaps the Gaps line names as they are (a gap round's slicer, lib/build.mjs
// acceptGaps)
const ACCEPTS = /\s*\(accepts\)\s*/i;
const OPTION_LINE = /^\s*(?:\d+[.)]|[-*•])\s+(.*)$/;
// the block's own dash first; a hyphen only where the option has no dash, and never one between two numbers («10 - 20»)
const LABEL_CUTS = [/\s+[–—]\s+/, /(?<!\d)\s+-\s+|\s+-\s+(?!\d)/];
const labelCut = (s) => LABEL_CUTS.reduce((m, re) => m ?? re.exec(s), null);
// a field line as a model may dress it: `Question:`, `- Question:`, `**Question:**`, `**Question**:`
const field = (name) => new RegExp(`^\\s*(?:[-*•]\\s+)?(?:\\*\\*|__)?${name}(?:\\*\\*|__)?\\s*:\\s*(?:\\*\\*|__)?(.*)$`, 'i');
const QUESTION_LINE = field('Question');
const CONTEXT_LINE = field('Context');
// v0.11.0 (journal 2026-11-30 night): a run the account stopped, not the session. Claude Code ends a -p run at once
// with «You've hit your 5-hour limit · resets 1:20am (Asia/Bangkok)» (slice 38-26, three times, cost 0) or, for an
// expired login, «Failed to authenticate: this login reached its time limit». { kind: 'usage', limit, resets } (the
// limit's name and the reset as Claude Code wrote it, or null) or { kind: 'auth', … }, else null. A usage line ends
// with «limit», with its reset or with « · » and what to do, so a sentence that only mentions a limit is no stop.
// v0.13.2: also a limit whose name has more words than one («your org's monthly usage limit»), extra usage and credits
// that are spent, and { kind: 'payment', … }: a subscription whose payment is past due (live run 2026-12-09), an empty
// credit. entry: Claude Code's own transcript entry of the stop, where there is one (ownLastEntry; lib/wake.mjs): its
// `error` word names the stop whatever the sentence says.
const USAGE_STOP = /\bhit your (?:((?:[\w'’-]+ ){0,3}?[\w'’-]+) )?limit\b(?:.*?\bresets\s+(.+?)|\s*·.*)?\s*$/im;
const USAGE_SPENT = /\bout of (extra usage|usage credits)\b(?:.*?\bresets\s+(.+?)\s*$)?/im;
const AUTH_STOP = /\bFailed to authenticate\b|\blogin reached its time limit\b|\brun \/login\b/i;
const PAYMENT_STOP = /\bcan['’]t use your Claude subscription\b|\bpayment is past due\b|\bcredit balance is too low\b/i;
const ENTRY_STOP = { authentication_failed: 'auth', oauth_org_not_allowed: 'payment', billing_error: 'payment' };
export function accountStop(texts, entry = null) {
  const stop = (kind, limit = null, resets = null) => ({ kind, limit, resets });
  for (const t of Array.isArray(texts) ? texts : []) {
    if (typeof t !== 'string' || !t) continue;
    const u = USAGE_STOP.exec(t) ?? USAGE_SPENT.exec(t);
    if (u) return stop('usage', u[1], u[2]);
    if (AUTH_STOP.test(t)) return stop('auth');
    if (PAYMENT_STOP.test(t)) return stop('payment');
  }
  if (entry?.quotaLimits?.status === 'rejected') return stop('usage');
  return Object.hasOwn(ENTRY_STOP, entry?.error ?? '') ? stop(ENTRY_STOP[entry.error]) : null;
}

// #68 (a night without internet for 25 minutes: a fixer's session ended on «API Error: Can't reach the API server — check your
// internet or DNS (ENOTFOUND)» after 1 h 50 min of work, the one started in its place three minutes later too, and a card said
// that the step failed twice): a session that could not reach the API is no failure of its own, and nothing of the account. own:
// the text of Claude Code's own error of that session, entry: the transcript entry that holds it, where there is one (runSession,
// lib/wake.mjs limitStopOf), never what the session or a test said: a test that cannot connect to its database is a red test. The
// entry says so in fields of its own, which no wording can hide (apiError connection_failed with apiErrorParams.connection network, seen
// on 2.1.354, or its connection_code, on 2.1.358); they go before the words. Not one: an answer of the API or of what stands before it
// (an HTTP status), a certificate nobody trusts. reached: the response was cut in the middle, so the API had been reached: most of a
// session's time is an answer on its way, and that is how an outage begins for it.
// -> { kind: 'network', …, error: its words, reached } | null
const API_ERROR = /^\s*(API Error: ([^\r\n]+))/;
const NET_CODE = /\b(?:E(?:NOTFOUND|AI_AGAIN|CONNREFUSED|CONNRESET|TIMEDOUT|NETUNREACH|HOSTUNREACH|NETDOWN|HOSTDOWN)|ConnectionRefused|FailedToOpenSocket)\b/;
const NET_WORDS = /^Can['’]t reach the API server\b|\bcheck your internet connection\b/i;
const NET_CUT = /^Connection lost mid-response\b/i;
const errorWords = (own) => {
  const m = API_ERROR.exec(String(own ?? ''));
  return m && { said: m[2], error: maskSecrets(m[1]).trim().slice(0, 200) };
};
export function networkStop(own, entry = null) {
  const e = errorWords(own);
  const said = e?.said ?? '';
  const { connection, connection_code: code = '' } = entry?.apiErrorParams ?? {};
  if (Number.isInteger(entry?.apiErrorStatus) || /^tls_/.test(entry?.apiError ?? '') || /^\d{3}\b|\bcertificate\b/i.test(said)) return null;
  const cut = NET_CUT.test(said) || entry?.truncatedAfterOutput === true;
  const named = (entry?.apiError === 'connection_failed' && connection === 'network') || NET_CODE.test(String(code));
  if (!named && !NET_CODE.test(said) && !NET_WORDS.test(said) && !NET_CUT.test(said)) return null;
  const error = e?.error ?? `${maskSecrets(String(own ?? '')).split(/\r?\n/)[0].trim().slice(0, 180)}${code ? ` (${code})` : ''}`.trim();
  return { kind: 'network', limit: null, resets: null, error, ...(cut ? { reached: true } : {}) };
}

// Whether the API's host answers: a bare TCP connection, closed as soon as it stands; nothing is sent on it. The host is the one the
// sessions use (ANTHROPIC_BASE_URL, else the API's own). Behind a proxy that says nothing: a direct connection may be forbidden, and
// the proxy answers for itself whatever is behind it, so there is no look (false) and a session is tried at the wait's own times
// (limitWait with no reset). -> Promise<boolean>
const PROXY = /^(?:https?|all)_proxy$/i;
export function apiAnswers({ env = process.env, connect = net.connect, timeoutMs = 5000 } = {}) {
  let url;
  try {
    url = new URL(env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com');
  } catch {
    return Promise.resolve(false);
  }
  if (Object.keys(env).some((k) => PROXY.test(k) && env[k])) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = connect({ host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port) || (url.protocol === 'http:' ? 80 : 443) });
    const end = (answers) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(answers);
    };
    const timer = setTimeout(() => end(false), timeoutMs);
    socket.on('connect', () => end(true));
    socket.on('error', () => end(false));
  });
}

// v0.13.2: Claude Code's own transcript entry of a usage stop carries what the server said beside the sentence:
// quotaLimits { status: 'rejected', resetsAt: <seconds since 1970>, … } (2.1.332 on). No wording can hide that number, so it
// goes before the text. -> ms, or null (an older Claude Code, or a number that is no reset of this stop).
const RESET_FAR_MS = 40 * 86400000;
export function quotaResetMs(e) {
  const ms = e?.quotaLimits?.status === 'rejected' ? Number(e.quotaLimits.resetsAt) * 1000 : NaN;
  const ahead = ms - Date.parse(e?.timestamp);
  return ahead > -86400000 && ahead < RESET_FAR_MS ? ms : null;
}
// The text of an assistant entry of a transcript.
export function entryText(e) {
  const c = e?.message?.content;
  return typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => String(b.text ?? '')).join('\n') : '';
}
// The entry a failed run ended on, when Claude Code wrote it itself (model <synthetic>) at sinceMs or later; else null.
function ownLastEntry(file, sinceMs) {
  try {
    const e = tailEntries(file).entries.findLast((x) => x?.type === 'assistant' && x.isSidechain !== true);
    return e?.message?.model === '<synthetic>' && Date.parse(e.timestamp) >= sinceMs ? e : null;
  } catch {
    return null; // no transcript: the text alone
  }
}

// v0.11.0: what a usage stop waits for (lib/build.mjs waitOutLimit; #8: the supervisor's lane sessions too): the reset
// Claude Code named plus LIMIT_SLACK_MS, LIMIT_RETRY_MS when it named none that reads, at most LIMIT_MAX_WAITS waits in
// a row; then the same session goes on with LIMIT_RESUME_TEXT.
export const LIMIT_RETRY_MS = 15 * 60000;
export const LIMIT_SLACK_MS = 60000;
export const LIMIT_MAX_WAITS = 8;
// v0.13.2: a stop whose reset does not read (or that names none) says nothing of how long the limit lasts: 8 waits of a
// quarter of an hour ended in a failed step and a card two hours into a weekly limit. Four such waits, then one an hour (a
// try the limit stops again costs nothing), for a little more than a week; counted apart from the waits for a reset that reads.
export const LIMIT_BLIND_MAX_WAITS = 200;
const BLIND_QUICK = 4;
export const unreadResetText = (resets) => `turbo cannot read when that limit resets (${resets ? `«${String(resets).slice(0, 80)}»` : 'it names no time'}): it tries the session again at that time, then every hour, for about 8 days (renewed sooner: turbo-run limit-reset)`;
// Until when (ms) a session that stopped at atMs on a limit that resets at `resets` waits: { until, read }. The text is read
// from the time of the stop, not of the look: «resets 4am» read at five (the supervisor was down) is over, not tomorrow's.
// blind: how many waits in a row before this one had no reset that reads. resetsAt: the reset as a number (quotaResetMs).
export function limitWait(resets, { nowMs, atMs = nowMs, resetsAt = null, blind = 0, retryMs = LIMIT_RETRY_MS }) {
  const at = resetsAt ?? resetTime(resets, atMs);
  return at === null ? { until: nowMs + (blind < BLIND_QUICK ? 1 : 4) * retryMs, read: false } : { until: Math.max(at, nowMs) + LIMIT_SLACK_MS, read: true };
}
// #68: how long a session waits that the network stopped, in a build and in a lane alike. n: which outage it is with no progress of the
// work between them; sinceMs: when it began; blind: the waits of this outage before this one. goesOn: from when on a look at the
// API's host may end the wait (apiAnswers); until: when the session is tried without one, as after a limit that names no reset.
// The first outage goes on as soon as the host answers. A line that cuts every answer had its eight outages in 17 minutes that way,
// and one that was bad for 20 minutes at night stopped the phase until the morning. So each one more waits longer, even while the host
// answers: 5, 15, 30, 45 minutes, then an hour three times. Five are enough for a router or a tunnel that starts again; an hour is the
// longest gap of every wait here; together they are 4 h 35 min, most of a night, for the tokens of the same eight answers.
// (in units of retryMs, a quarter of an hour) -> { goesOn, until }
const OUTAGE_GAPS = [0, 1 / 3, 1, 2, 3, 4, 4, 4];
export function networkWait({ n, sinceMs, nowMs, blind = 0, retryMs = LIMIT_RETRY_MS }) {
  const goesOn = sinceMs + (OUTAGE_GAPS[n - 1] ?? OUTAGE_GAPS.at(-1)) * retryMs;
  return { goesOn, until: Math.max(goesOn, limitWait(null, { nowMs, blind, retryMs }).until) };
}
export const LIMIT_RESUME_TEXT = 'The account usage limit that stopped you has reset. Go on exactly where you stopped.';
// #68: the same for a session the network stopped; how often its wait looks for the API's host (apiAnswers)
export const NETWORK_RESUME_TEXT = 'You stopped because the API could not be reached; it can be reached again now. Go on exactly where you stopped.';
export const NETWORK_LOOK_MS = 60000;
// v0.13.2: the same for a lane session that an expired login or an account's payment stopped, tried again on the chance
export const ACCOUNT_RESUME_TEXT = 'The login or the payment of the Claude account stopped you; it works again now. Go on exactly where you stopped.';
// how many waits with no reset to read pass before the owner hears of it (an hour), when nothing else asked them to act
export const BLIND_TELL = BLIND_QUICK + 1;
// #40: a lane session the limit made wrap up (Claude Code's wrap-up note) ended its turn in its own words, often with a
// failed status: it resumes its job, or its phase (v0.13.1), from its step records, with this sentence before its prompt.
export const LIMIT_NOTE_RESUME_TEXT = 'The account usage limit that made you wrap up and stop has reset; a status you recorded because of it no longer counts.';
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const RESET_RE = /^(?:([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?(?:,|\s+at)?\s+|at\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)\s*(?:\(([^)]+)\))?$/i;
// The moment (ms) a reset text names («1:20am (Asia/Bangkok)», «Dec 3, 9am (UTC)»; no zone: this machine's): the next
// such moment after nowMs, a dated one the nearest to nowMs; null when it does not read. v0.13.2: with the year too, which
// Claude Code writes when it is not this one («Jan 2, 2027, 5am (UTC)»: every weekly limit met in the last week of a year).
export function resetTime(text, nowMs) {
  const m = RESET_RE.exec(String(text ?? '').replace(/\s[·•|]\s.*$/s, '').trim());
  if (!m) return null;
  const h12 = Number(m[4]);
  const min = Number(m[5] ?? 0);
  if (h12 < 1 || h12 > 12 || min > 59) return null;
  const hour = (h12 % 12) + (m[6].toLowerCase() === 'pm' ? 12 : 0);
  let fmt;
  try {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone: m[7] ?? undefined, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  } catch {
    return null; // a zone Intl does not know
  }
  // the zone's wall clock at an instant, as a UTC count; the instant of a wall clock (two passes for the offset there)
  const wallOf = (ms) => {
    const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((x) => [x.type, Number(x.value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second);
  };
  const instant = (wall) => {
    const t0 = wall - (wallOf(wall) - wall);
    return wall - (wallOf(t0) - t0);
  };
  const now = new Date(wallOf(Math.floor(nowMs / 1000) * 1000));
  const [y, mo, d] = [now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()];
  if (m[1]) {
    const month = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase());
    if (month < 0) return null;
    // the days that exist (Feb 29 in some years only) of the year it names, else of the years around now
    const days = (m[3] ? [Number(m[3])] : [y, y + 1, y - 1]).map((yy) => Date.UTC(yy, month, Number(m[2]), hour, min)).filter((w) => new Date(w).getUTCDate() === Number(m[2]));
    return days.map(instant).sort((a, b) => Math.abs(a - nowMs) - Math.abs(b - nowMs))[0] ?? null;
  }
  const t = instant(Date.UTC(y, mo, d, hour, min));
  return t > nowMs ? t : instant(Date.UTC(y, mo, d + 1, hour, min));
}

// turbo's alone, never on the card: the files outside its slice a session asks to change (comma-separated)
const FILES_LINE = field('Files');
// turbo's alone too (v0.11.7): the numbers of the verification gaps the question asks the owner to accept
const GAPS_LINE = field('Gaps');
const OPTIONS_LINE = field('Options');

// The last OWNER QUESTION block of text: { question, context, options: [{ label, description, recommended }] }, or null
// without the heading or a non-empty Question line. A later heading ends the block; options (numbered, or bulleted)
// keep their written order (the first OWNER_OPTIONS_MAX, the recommended one always among them), a line that is no option continues the previous one's
// description, and only the first option marked (recommended) or (рекомендуется) is recommended.
export function parseOwnerQuestion(text) {
  if (typeof text !== 'string') return null;
  const lines = text.split(/\r?\n/);
  const start = lines.findLastIndex((l) => OQ_HEADING.test(l));
  if (start < 0) return null;
  let question = null;
  let mode = null;
  const context = [];
  const options = [];
  let files = [];
  let gaps = [];
  for (const line of lines.slice(start + 1)) {
    if (ANY_HEADING.test(line)) break;
    let m;
    if (question === null && (m = QUESTION_LINE.exec(line))) {
      question = m[1].trim();
      mode = 'question';
    } else if (!files.length && (m = FILES_LINE.exec(line))) {
      // v0.11.10: a path per part (commas, semicolons), what a fixer wrote after it ((…), — …, because …), quotes
      // and a closing stop off: «`test/a.test.js` (the fixed pause)» names test/a.test.js
      files = m[1].split(/\s*[,;]\s*/).map((f) => f.trim().replace(/\s+(?:\(|[—–-]\s|because\b).*$/, '').replace(/^[`'"]+|[`'"]+$/g, '').replace(/[.:]+$/, '')).filter(Boolean);
      if (mode !== 'options') mode = null;
    } else if (!gaps.length && mode !== 'options' && (m = GAPS_LINE.exec(line))) {
      gaps = [...new Set(m[1].split(/[\s,]+/).filter((n) => /^\d+$/.test(n)).map(Number).filter((n) => n > 0))];
      mode = null;
    } else if (mode !== 'options' && !context.length && (m = CONTEXT_LINE.exec(line))) {
      context.push(m[1]);
      mode = 'context';
    } else if ((m = OPTIONS_LINE.exec(line))) {
      mode = 'options';
      const first = OPTION_LINE.exec(m[1]);
      if (first) options.push([first[1]]);
    } else if (mode === 'question') {
      if (line.trim()) question = `${question} ${line.trim()}`.trim();
      else if (question) mode = null;
    } else if (mode === 'context') {
      context.push(line);
    } else if (mode === 'options' && line.trim()) {
      const opt = OPTION_LINE.exec(line);
      if (opt) options.push([opt[1]]);
      else if (options.length) options.at(-1).push(line);
    }
  }
  if (!question) return null;
  let marked = false;
  const parsed = [];
  for (const parts of options) {
    let rec = false;
    let grants = false;
    let accepts = false;
    const full = parts.map((p) => p.replace(GRANTS, () => { grants = true; return ' '; }).replace(ACCEPTS, () => { accepts = true; return ' '; }).replace(RECOMMENDED, () => { rec = true; return ''; }).trim()).filter(Boolean).join(' ');
    const cut = labelCut(full);
    const label = (cut ? full.slice(0, cut.index) : full).trim();
    if (!label) continue;
    parsed.push({ label, description: cut ? full.slice(cut.index + cut[0].length).trim() : '', recommended: rec && !marked, ...(grants ? { grants: true } : {}), ...(accepts ? { accepts: true } : {}) });
    if (rec) marked = true;
  }
  const said = context.join('\n').trim();
  const rec = parsed.findIndex((o) => o.recommended);
  const kept = rec < OWNER_OPTIONS_MAX ? parsed.slice(0, OWNER_OPTIONS_MAX) : [...parsed.slice(0, OWNER_OPTIONS_MAX - 1), parsed[rec]];
  return { question, context: said.length > OWNER_CONTEXT_MAX ? `${said.slice(0, OWNER_CONTEXT_MAX - 1)}…` : said, options: kept, ...(files.length ? { files } : {}), ...(gaps.length ? { gaps } : {}) };
}

const STDERR_TAIL = 2000;

// #47: what a session the watch stopped was waiting for, for the build's log and card: its background commands that
// have not ended (transcripts.mjs scanBackground pending), else its tool call in flight (liveness.mjs callsInFlight of
// its transcript's end, named by actionOf), else nothing (WAITED_NOTHING).
const SHOWN_SHELLS = 2;
export const WAITED_NOTHING = 'nothing: no tool call in flight and no background command running';
export function waitingOf({ pending = [], entries = [] } = {}) {
  if (pending.length) {
    const head = pending.length === 1 ? 'a background command still running' : `${pending.length} background commands still running`;
    const more = pending.length > SHOWN_SHELLS ? `; and ${pending.length - SHOWN_SHELLS} more` : '';
    return `${head}: ${pending.slice(0, SHOWN_SHELLS).map((p) => `${p.command || 'a command'} (task ${p.taskId})`).join('; ')}${more}`;
  }
  const call = callsInFlight(entries)[0];
  if (!call) return WAITED_NOTHING;
  const block = entries.flatMap((e) => (e?.type === 'assistant' && Array.isArray(e.message?.content) ? e.message.content : [])).findLast((b) => b?.type === 'tool_use' && b.id === call.id);
  const { tool, detail } = actionOf(block ?? { name: call.tool });
  return `its ${tool} call in flight${detail ? `: ${detail}` : ''}`;
}

// Runs one headless session to its end: claude -p with the module's argv in cwd, the prompt on stdin, the environment
// scrubbed of the calling session (headlessEnv of opts.env). onStart({ sessionId, pid, transcript }) is called once,
// when the session id is first known (a throw in it is ignored). Rejects only when the session cannot run at all (bad
// options, claude missing); everything after the start is in the SessionResult:
// { sessionId, transcript, result, usage, exitCode, timedOut, stalled, waiting, left, wallMs, ownerQuestion, isError, accountStop, apiError
// (the words of the API error a failed run ended on, or null), role, stderrTail } (waiting: waitingOf when the watch stopped the
// session, else null; a timed-out session's only when it
// waited for something; left: what the session had started and turbo could not end, [«<pid> <name>»]).
// #69: a session turbo ends, and one that ends without a result, takes along all it started. On Windows its job object knows that
// (lib/win-job.mjs holdSession), for no parent pid leads from Git Bash to its background commands: the tree kill missed them. One that stopped for its owner, a
// usage limit or the network goes on later (resumeSession): its job stays till then (goingOn), so what it left running is ended with it
// then, with the build, or when nobody wants it any more (endKept).
// #47: silence is no stall while a background command the session started in this run has not ended (scanBackground,
// read only once the silence is long enough); timeoutMin stays the hard limit.
// Finishes on close, or closeGraceMs after claude exited while something it started still holds its stdout.
// STARTS (v0.13.10: a relay or a PowerShell of lib/win-job.mjs ended in the first moment of a start, by a virus scanner, say, cost a slice
// one of its tries, or ended a step): a session that was lost so before its first word (no session id yet: nothing was asked of the
// model) starts once more, by itself, when nothing of the first start is left: never two of one session in one folder. Not into a
// shutdown of the machine (SHUTDOWN_EXIT, lib/build.mjs endedByShutdown): the build counts no try for that one and waits.
const STARTS = 2;
export const SHUTDOWN_EXIT = 0xC000013A;
const goingOn = new Map(); // session id -> the job of its last run
export async function endKept(sessionId) {
  const job = goingOn.get(sessionId);
  goingOn.delete(sessionId);
  await job?.end();
  job?.close();
}
export async function runSession(opts = {}, deps = {}) {
  const { cwd, role = null, prompt, model = HEADLESS.model, effort, agent, appendSystemPromptFile, settingsFile, timeoutMin = HEADLESS.timeoutMin, stallMin = HEADLESS.stallMin, env = process.env, onStart, resume } = opts;
  const { bin = resolveBin(), pollMs = HEADLESS.pollMs, killGraceMs = HEADLESS.killGraceMs, closeGraceMs = HEADLESS.closeGraceMs, kill = killTree, hold = holdSession, starts = STARTS } = deps;
  if (!(typeof timeoutMin === 'number' && timeoutMin > 0 && typeof stallMin === 'number' && stallMin > 0)) throw new Error('headless: timeoutMin and stallMin must be positive numbers of minutes');
  let isDir = false;
  try {
    isDir = fs.statSync(cwd).isDirectory();
  } catch { /* missing */ }
  if (!isDir) throw new Error(`headless: cwd ${cwd} is not a directory`);
  if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('headless: the prompt must be a non-empty string');
  if (bin.unsupported) throw new Error(bin.unsupported);
  const args = buildHeadlessArgs({ model, effort, settingsFile, agent, appendSystemPromptFile, resume });
  const childEnv = headlessEnv(env);
  const home = claudeHome(childEnv);
  // #47: a resumed session's transcript holds its earlier runs: background commands count from where this run begins
  let fromBytes = 0;
  try {
    if (resume !== undefined) fromBytes = fs.statSync(transcriptPath({ home, cwd, sessionId: resume })).size;
  } catch { /* no transcript yet */ }
  const opened = { cwd, env: childEnv };
  const kept = goingOn.get(resume) ?? null;
  goingOn.delete(resume);
  const held = await hold(bin.cmd, [...bin.prefix, ...args], opened, { kept });
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const state = newStreamState();
    let child;
    let told = false;
    let spawned = false;
    let settled = false;
    let exitCode = null;
    let tail = '';
    let stderr = '';
    let transcript = null;
    let closeTimer = null;
    let killTimer = null;
    let watch = null;
    let stopped = null; // 'timedOut' | 'stalled'
    let waiting = null;
    let bg = null; // scanBackground's state for bgFile
    let bgFile = null;
    let lastStdoutMs = start;
    const clearTimers = () => {
      clearTimeout(closeTimer);
      clearTimeout(killTimer);
      clearInterval(watch);
    };
    const fail = async (err) => {
      if (settled) return;
      settled = true;
      clearTimers();
      const over = held?.release(true);
      if (held?.lost && starts > 1 && !(await over).length) resolve(runSession(opts, { ...deps, starts: starts - 1 }));
      else reject(new Error(`claude -p failed to start: ${err?.code || err?.message || err}`));
    };
    const line = (s) => {
      const ev = parseStreamLine(s);
      if (!ev) return;
      foldEvent(state, ev);
      if (transcript === null && state.sessionId) {
        transcript = transcriptPath({ home, cwd, sessionId: state.sessionId });
        started();
      }
    };
    // (both are needed: the pid of a held session comes on a way of its own, beside its output)
    const started = () => {
      if (told || transcript === null || !child.pid) return;
      told = true;
      try {
        onStart?.({ sessionId: state.sessionId, pid: child.pid, transcript });
      } catch { /* the caller's problem, not the session's */ }
    };
    const finish = async () => {
      if (settled) return;
      settled = true;
      clearTimers();
      child.stdout.destroy();
      child.stderr.destroy();
      if (tail) line(tail);
      let left = null; // what the end of its job left, once that is over
      if (held?.lost && !stopped && state.sessionId === null && starts > 1 && exitCode !== SHUTDOWN_EXIT) {
        left = await held.release(true);
        if (!left.length) return resolve(runSession(opts, { ...deps, starts: starts - 1 }));
      }
      const sessionId = state.sessionId ?? resume ?? null;
      const timedOut = stopped === 'timedOut';
      const stalled = stopped === 'stalled';
      const file = sessionId ? transcriptPath({ home, cwd, sessionId }) : null;
      // only a failed run can be an account stop (a finished answer may mention a limit)
      const failed = state.isError ?? true;
      const end = failed && file ? ownLastEntry(file, start) : null;
      // (#68) Claude Code's own error of this run: its transcript entry, else the result of a run that says it failed
      const own = failed ? entryText(end) || (state.isError && !stopped ? state.result : null) : null;
      const accountEnd = failed ? networkStop(own, end) ?? accountStop([state.result, messagesOf(state).at(-1)], end) : null;
      if (accountEnd?.kind === 'usage') {
        const resetsAt = quotaResetMs(end);
        if (resetsAt !== null) accountEnd.resetsAt = resetsAt;
      }
      const ownerQuestion = state.result !== null && !timedOut && !stalled ? parseOwnerQuestion(state.result) ?? parseOwnerQuestion(state.asked) : null;
      if (held && !left && !stopped && sessionId && (ownerQuestion || ['usage', 'network'].includes(accountEnd?.kind))) goingOn.set(sessionId, held.job);
      else if (held) left ??= await held.release(Boolean(stopped || accountEnd) || state.result === null);
      resolve({
        sessionId,
        transcript: file,
        result: state.result,
        messages: messagesOf(state),
        usage: file ? sumUsage([usageOf(state), helpersUsage({ file, sessionId }, start)]) : usageOf(state),
        exitCode,
        timedOut,
        stalled,
        waiting,
        left: left ?? [],
        wallMs: Date.now() - start,
        ownerQuestion,
        isError: state.isError ?? true,
        accountStop: accountEnd,
        apiError: errorWords(own)?.error ?? null,
        role,
        stderrTail: maskSecrets(stderr).slice(-STDERR_TAIL),
      });
    };
    try {
      child = held ?? spawn(bin.cmd, [...bin.prefix, ...args], { ...opened, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false, detached: process.platform !== 'win32' });
    } catch (err) {
      fail(err);
      return;
    }
    child.on('spawn', () => {
      spawned = true;
      started();
    });
    child.on('error', (err) => {
      if (!spawned) fail(err);
    });
    child.stdin.on('error', () => {}); // EPIPE: claude ended before reading it all
    child.stdin.end(Buffer.from(prompt, 'utf8'));
    // #47: the background commands of this run that have not ended (none when the transcript cannot be read)
    const pendingShells = () => {
      if (!transcript) return [];
      if (bgFile !== transcript) [bg, bgFile] = [null, transcript];
      try {
        bg = scanBackground(transcript, bg, { from: fromBytes });
        return bg.pending;
      } catch {
        return [];
      }
    };
    // Stops the session once: the whole process tree is killed; a claude that has not exited after killGraceMs is
    // killed alone and the session finished anyway. What it was waiting for is read first.
    const stop = (why) => {
      if (stopped || settled) return;
      stopped = why;
      let entries = [];
      try {
        if (transcript) entries = tailEntries(transcript).entries;
      } catch { /* gone: nothing in flight */ }
      const w = waitingOf({ pending: pendingShells(), entries });
      // a session that worked until its time limit waited for nothing: only a stall says so
      waiting = why === 'timedOut' && w === WAITED_NOTHING ? null : w;
      clearInterval(watch);
      kill(child.pid);
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch { /* gone */ }
        finish();
      }, killGraceMs);
    };
    // Activity: any stdout chunk, or a write anywhere in the session's transcript tree (its subagents included). #47: a
    // silent session that waits for a background command of its own (a download it started) is not stalled.
    // v0.13.2: a machine that slept (sleptMs): that time is none of the session's, and its silence counts from the waking.
    let looked = start;
    let slept = 0;
    let worked = workMs();
    let awakeSince = start;
    watch = setInterval(() => {
      const now = Date.now();
      const work = workMs();
      const gap = sleptMs(now - looked, pollMs, work - worked);
      looked = now;
      worked = work;
      if (gap) {
        slept += gap;
        awakeSince = now;
      }
      let last = Math.max(lastStdoutMs, awakeSince);
      if (transcript) {
        // the path known at the start is computed before Claude Code writes the file: looked up again while it is
        // missing (Claude Code may spell the directory otherwise: a link, an 8.3 name)
        if (!fs.existsSync(transcript)) transcript = transcriptPath({ home, cwd, sessionId: state.sessionId });
        try {
          last = Math.max(last, sessionTreeMtimeMs({ file: transcript, sessionId: state.sessionId }) ?? 0);
        } catch { /* a vanished file is no activity */ }
      }
      if (now - start - slept >= timeoutMin * 60000) stop('timedOut');
      else if (now - last >= stallMin * 60000 && !pendingShells().length) stop('stalled');
    }, pollMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      lastStdoutMs = Date.now();
      const parts = (tail + d).split('\n');
      tail = parts.pop();
      for (const p of parts) line(p);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2 * STDERR_TAIL); });
    child.on('exit', (code) => {
      exitCode = code;
      clearTimeout(killTimer);
      clearInterval(watch);
      if (spawned) closeTimer = setTimeout(finish, closeGraceMs);
    });
    child.on('close', () => {
      if (spawned) finish();
    });
  });
}

// Continues the same session with the owner's answer on stdin (spec §6.5): opts carry the first run's cwd and flags.
export async function resumeSession(sessionId, answer, opts = {}, deps = {}) {
  if (!NAME.test(String(sessionId ?? ''))) throw new Error(`headless: bad session id ${JSON.stringify(sessionId)}`);
  if (typeof answer !== 'string' || !answer.trim()) throw new Error('headless: the answer must be a non-empty string');
  return runSession({ ...opts, prompt: answer, resume: String(sessionId) }, deps);
}

// spec §6.2 build.max_sessions: how many headless sessions run on the machine at once. Numbered slot files
// <turbo home>/sessions/slot-<n>.json, scanned under a short mutex. A slot is free when its file is missing or
// unreadable, its holder's pid is dead, or it was not refreshed for staleMs (a heartbeat touches it every heartbeatMs:
// Windows reuses pids). Slots above a caller's max are never looked at: projects with different max share one numbered
// pool, so the machine never runs more than the largest max (one pool per Claude config directory).
export const SLOT = Object.freeze({ pollMs: 2000, heartbeatMs: 60000, staleMs: 30 * 60000 });
// The mutex guards a scan of a few small files: held for milliseconds, so one older than staleMs was left by a crash
// whatever its pid says (Windows reuses pids: an owner check could keep a dead holder's mutex forever).
const SLOT_MUTEX = { waitMs: 1000, staleMs: 60000 };
const SLOT_RELEASE_TRIES = 30;
class SlotMutexBusy extends Error {}

// Waits for a free slot and takes it: resolves to release() (idempotent; release.slot is the slot number).
export async function acquireSessionSlot({ max, dir = path.join(turboHome(), 'sessions'), pollMs = SLOT.pollMs, heartbeatMs = SLOT.heartbeatMs, staleMs = SLOT.staleMs, alive = processAlive, label = '' } = {}) {
  if (!Number.isInteger(max) || max < 1) throw new Error(`session slots: max must be an integer of at least 1, got ${JSON.stringify(max)}`);
  ensureDir(dir);
  const token = `${process.pid}-${randomUUID()}`;
  const mutex = path.join(dir, '.mutex');
  const underMutex = (fn) => withFileLock(mutex, fn, { ...SLOT_MUTEX, locked: () => new SlotMutexBusy(`session slots: the mutex ${mutex} stayed busy`) });
  const slotFile = (n) => path.join(dir, `slot-${n}.json`);
  const free = (n) => {
    let st;
    try {
      st = fs.statSync(slotFile(n));
    } catch {
      return true; // missing
    }
    const rec = readJson(slotFile(n), null);
    const pid = rec?.pid;
    if (!Number.isInteger(pid) || pid < 1 || typeof rec.token !== 'string') return true; // unreadable
    if (!alive(pid)) return true;
    // v0.13.2: a holder that lives under an old refresh may have slept with the machine (lib/liveness.mjs beatLate)
    return Date.now() - st.mtimeMs > staleMs && !beatLate(`${slotFile(n)}|${pid}|${st.mtimeMs}`, { lateMs: 1.5 * heartbeatMs });
  };
  const take = () => {
    for (let n = 1; n <= max; n++) {
      if (!free(n)) continue;
      writeJsonAtomic(slotFile(n), { pid: process.pid, token, at: new Date().toISOString(), label: String(label), cwd: process.cwd() });
      return n;
    }
    return null;
  };
  // a busy mutex is waited on between polls: withFileLock's wait blocks the event loop, so it is kept short
  const tryTake = () => {
    try {
      return underMutex(take);
    } catch (err) {
      if (err instanceof SlotMutexBusy) return null;
      throw err;
    }
  };
  let slot = null;
  while ((slot = tryTake()) === null) await sleep(pollMs);
  const file = slotFile(slot);
  const holds = () => readJson(file, null)?.token === token;
  // The heartbeat stops only when the file is gone or holds another token: a read or touch that fails for a moment
  // (a scanner holding the file) is tried again at the next beat, or a live holder's slot would go stale.
  const beat = setInterval(() => {
    const st = readJsonState(file);
    if (st.state === 'missing' || (st.state === 'valid' && st.value.token !== token)) {
      clearInterval(beat);
      return;
    }
    if (st.state !== 'valid') return;
    try {
      const now = new Date();
      fs.utimesSync(file, now, now);
    } catch { /* again at the next beat */ }
  }, heartbeatMs);
  beat.unref();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearInterval(beat);
    // a busy mutex is tried again later (a long-lived caller must not lose the slot until it goes stale)
    const drop = (tries) => {
      try {
        underMutex(() => {
          if (holds()) fs.rmSync(file, { force: true });
        });
      } catch {
        if (tries > 1) setTimeout(() => drop(tries - 1), pollMs).unref();
      }
    };
    drop(SLOT_RELEASE_TRIES);
  };
  release.slot = slot;
  return release;
}

// Every descendant of pid in the process table (ps), parents before their children; [] when ps cannot be read.
function descendants(pid, exec) {
  let text;
  try {
    text = String(exec('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15000 }));
  } catch {
    return [];
  }
  const kids = new Map();
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!m) continue;
    const parent = Number(m[2]);
    if (!kids.has(parent)) kids.set(parent, []);
    kids.get(parent).push(Number(m[1]));
  }
  const out = [];
  const seen = new Set([pid]);
  for (const queue = [pid]; queue.length;) {
    for (const c of kids.get(queue.shift()) ?? []) {
      if (seen.has(c)) continue;
      seen.add(c);
      out.push(c);
      queue.push(c);
    }
  }
  return out;
}

// Ends a process and everything it started. Windows: taskkill /T, which follows parent pids. Elsewhere callers spawn
// the child detached, so it leads its own process group, but Claude Code starts every shell-tool command detached too
// (a session and group of its own): the process table is read first, then the child's group and each descendant's
// group (a detached shell leads one), or the descendant alone, are killed parents first, so that nothing killed later
// starts more meanwhile. Never throws.
export function killTree(pid, { platform = process.platform, exec = execFileSync } = {}) {
  if (platform === 'win32') {
    try {
      exec('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true, timeout: 15000 });
    } catch { /* already gone, or not ours to end */ }
    return;
  }
  for (const p of [pid, ...descendants(pid, exec)]) {
    try {
      process.kill(-p, 'SIGKILL');
    } catch {
      try {
        process.kill(p, 'SIGKILL');
      } catch { /* already gone, or not ours to end */ }
    }
  }
}
