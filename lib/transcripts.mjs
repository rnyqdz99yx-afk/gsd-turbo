import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readJson } from './fsx.mjs';
import { dirKey } from './paths.mjs';
import { maskSecrets } from './secrets.mjs';
import { HELPER_TOOLS, callsInFlight, liveness, longCall, modelAskedMs } from './liveness.mjs';

// Session ids, their prefixes and agent ids only ever name files inside a transcript directory.
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
// Claude Code cuts longer directory names at 200 characters and appends a hash of its own.
const KEY_MAX = 200;

const listNames = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
const listDirs = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; } };
const statOf = (file) => { try { return fs.statSync(file); } catch { return null; } };

// Claude Code's directory name for a project under <claude-home>/projects: every character other than an
// ASCII letter or digit becomes '-'.
export function projectKey(dir) {
  return String(dir).replace(/[^A-Za-z0-9]/g, '-');
}

// The transcript directories of a project: one per spelling of its root (as resolved, and its real path), each
// only when it exists. A key longer than 200 characters matches every directory named with its first 200 and a
// '-' (Claude Code's hash suffix follows).
export function projectDirs(home, root) {
  const base = path.join(home, 'projects');
  const spellings = new Set([path.resolve(root)]);
  try { spellings.add(fs.realpathSync.native(root)); } catch { /* a missing root keeps its resolved spelling */ }
  const found = new Map();
  const add = (dir) => {
    if (!statOf(dir)?.isDirectory()) return;
    let real = dir;
    try { real = fs.realpathSync.native(dir); } catch { /* keep the joined path */ }
    found.set(process.platform === 'win32' ? real.toLowerCase() : real, dir);
  };
  for (const key of [...spellings].map(projectKey)) {
    if (key.length <= KEY_MAX) add(path.join(base, key));
    else for (const n of listNames(base)) if (n.startsWith(`${key.slice(0, KEY_MAX)}-`)) add(path.join(base, n));
  }
  return [...found.values()];
}

// The transcripts of one session, newest first: <dir>/<id>.jsonl whose name starts with sessionId, the full id or
// the prefix claude --bg printed (supervisor.json lane.sessionId). [{ file, sessionId, mtimeMs, size }].
export function sessionTranscripts(dirs, sessionId) {
  if (!SAFE_ID.test(String(sessionId))) return [];
  const found = [];
  for (const dir of dirs) {
    for (const n of listNames(dir)) {
      if (!n.endsWith('.jsonl') || !n.startsWith(sessionId)) continue;
      const file = path.join(dir, n);
      const st = statOf(file);
      if (st?.isFile()) found.push({ file, sessionId: n.slice(0, -'.jsonl'.length), mtimeMs: st.mtimeMs, size: st.size });
    }
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

// Every project directory under <claude-home>/projects.
export function allProjectDirs(home) {
  const base = path.join(home, 'projects');
  return listDirs(base).map((n) => path.join(base, n));
}

// Every subagent transcript of the project: agentId -> [{ file, sessionId }], from
// <dir>/<session>/subagents/agent-<id>.jsonl in every session directory.
export function agentIndex(dirs) {
  const index = new Map();
  for (const dir of dirs) {
    for (const session of listDirs(dir)) {
      const sub = path.join(dir, session, 'subagents');
      for (const n of listNames(sub)) {
        const m = /^agent-([A-Za-z0-9_-]{1,64})\.jsonl$/.exec(n);
        if (!m) continue;
        if (!index.has(m[1])) index.set(m[1], []);
        index.get(m[1]).push({ file: path.join(sub, n), sessionId: session });
      }
    }
  }
  return index;
}

// The subagent's meta file (agentType, description, model, worktreeBranch, spawnDepth); {} when absent or broken.
export function readMeta(file) {
  const m = readJson(file.replace(/\.jsonl$/, '.meta.json'), null);
  return m && typeof m === 'object' && !Array.isArray(m) ? m : {};
}

// The newest transcript of a subagent in any session directory of the project: a session fork moves a running
// subagent's transcript into the new session's directory. The output_file a notification names is never used.
// Returns { file, sessionId, mtimeMs, size, meta } or null.
export function findAgentTranscript(dirs, agentId, index = null) {
  if (!SAFE_ID.test(String(agentId))) return null;
  let best = null;
  for (const c of (index || agentIndex(dirs)).get(agentId) || []) {
    const st = statOf(c.file);
    if (st?.isFile() && (!best || st.mtimeMs > best.mtimeMs)) best = { ...c, mtimeMs: st.mtimeMs, size: st.size };
  }
  return best && { ...best, meta: readMeta(best.file) };
}

// What one refresh parses of a transcript: its tail, at most this many bytes (spec §4).
export const TAIL_MAX = 256 * 1024;
const DETAIL_MAX = 80;
// Input fields that describe a tool call, most telling first: a file path, else the start of a command or pattern.
const DETAIL_KEYS = ['file_path', 'notebook_path', 'path', 'command', 'pattern', 'url', 'query', 'skill', 'description', 'prompt'];
const PATH_KEYS = new Set(['file_path', 'notebook_path', 'path']);

const parseLine = (line) => {
  if (!line.trim()) return null;
  try {
    const e = JSON.parse(line);
    return e && typeof e === 'object' && !Array.isArray(e) ? e : null;
  } catch {
    return null;
  }
};

function readSlice(file, from, length) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const got = fs.readSync(fd, buf, 0, length, from);
    return buf.subarray(0, got);
  } finally {
    fs.closeSync(fd);
  }
}

// The entries of the last `max` bytes of a transcript, oldest first: a line the window starts inside is dropped, and
// lines that do not parse are skipped. Returns { entries, read } (read: bytes read).
export function tailEntries(file, { max = TAIL_MAX } = {}) {
  const size = fs.statSync(file).size;
  const n = Math.min(size, max);
  const buf = readSlice(file, size - n, n);
  const lines = buf.toString('utf8').split('\n');
  if (n < size) lines.shift();
  return { entries: lines.map(parseLine).filter(Boolean), read: buf.length };
}

// headEntry's first window: a first line (the prompt) is rarely longer, and a longer one grows the window.
const HEAD_FIRST = 32 * 1024;

// The first entry of a transcript, read from at most `max` bytes through a window that starts small and grows; null
// when its line is longer or does not parse.
export function headEntry(file, { max = TAIL_MAX } = {}) {
  const size = fs.statSync(file).size;
  for (let n = Math.min(size, max, HEAD_FIRST); ; n = Math.min(size, max, n * 4)) {
    const buf = readSlice(file, 0, n);
    const end = buf.indexOf(0x0a);
    if (end >= 0) return parseLine(buf.subarray(0, end).toString('utf8'));
    if (buf.length >= max) return null;
    if (n >= size || buf.length < n) return parseLine(buf.toString('utf8'));
  }
}

// Context in use after an assistant message: the prompt side of its usage, cache included (spec §4); null without.
// v0.8.1 (live run 2026-11-12: 70% shown for a session at 40%): a turn that calls a server-side helper (the advisor tool)
// reports its requests one by one in usage.iterations and their SUM at the top level, so the top level counts the
// context twice. The context is the prompt side of the LAST request of the session's own model (type message).
export function contextTokens(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const own = Array.isArray(usage.iterations) ? usage.iterations.filter((i) => i && typeof i === 'object' && (i.type === undefined || i.type === 'message')).at(-1) : null;
  const u = own ?? usage;
  const n = [u.input_tokens, u.cache_creation_input_tokens, u.cache_read_input_tokens].reduce((s, x) => s + (Number.isFinite(x) ? x : 0), 0);
  return n > 0 ? n : null;
}

// A file path relative to the root when it lies inside it, with forward slashes; any other path as written.
function shownPath(p, root) {
  if (!root) return p.replace(/\\/g, '/');
  const rel = path.relative(root, path.resolve(root, p));
  if (!rel) return '.';
  const outside = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  return (outside ? p : rel).replace(/\\/g, '/');
}

// A tool call in short (spec §4): { tool, detail }. detail is the first describing input field, whitespace collapsed,
// secrets masked, at most 80 characters (a path keeps its end, anything else its start).
export function actionOf(toolUse, root = '') {
  const input = toolUse?.input && typeof toolUse.input === 'object' ? toolUse.input : {};
  const key = DETAIL_KEYS.find((k) => typeof input[k] === 'string' && input[k].trim());
  const isPath = PATH_KEYS.has(key);
  let detail = key ? input[key] : '';
  if (isPath) detail = shownPath(detail, root);
  detail = maskSecrets(detail.replace(/\s+/g, ' ').trim());
  if (detail.length > DETAIL_MAX) detail = isPath ? `…${detail.slice(-(DETAIL_MAX - 1))}` : `${detail.slice(0, DETAIL_MAX - 1)}…`;
  return { tool: String(toolUse?.name || '?').slice(0, 40), detail };
}

// A phase number as written, compared without leading zeros ("09.2" is phase 9.2).
const phaseKey = (p) => String(p).replace(/(^|\.)0+(?=\d)/g, '$1').toUpperCase();

// The plan and task a GSD dispatch description names: "Execute plan 07 of phase 32" and "Execute plan 07 tasks 1-2 of
// phase 32" -> 32-07; "Continue plan 32-07 from Task 2" -> 32-07 and task 2; a bare id only at the start or right
// after Execute / Continue: "Execute 32-07 task 3" -> 32-07 and task 3. A task range names no task. When the text also
// names a phase, the plan must belong to it. A wrong plan is worse than none: null where unsure.
export function planOf(description) {
  const d = typeof description === 'string' ? description : '';
  const task = /\btask\s+(\d+)\b/i.exec(d)?.[1] ?? null;
  const short = /\bplan\s+(\d+[A-Za-z]?)(?:\s+tasks?\s+\d+(?:\s*[-–,]\s*\d+)*)?\s+of\s+phase\s+(\d+(?:\.\d+)*[A-Z]?)\b/i.exec(d);
  if (short) return { plan: `${short[2]}-${short[1]}`, task };
  const id = /\bplan\s+(\d+(?:\.\d+)*[A-Z]?-\d+[A-Za-z]?)\b/i.exec(d)?.[1]
    ?? /(?:^\s*|\b(?:execute|continue)\s+)(\d{1,3}(?:\.\d+)*[A-Z]?-\d{1,3}[A-Za-z]?)(?!\w|-\d)/i.exec(d)?.[1]
    ?? null;
  const phase = /\bphase\s+(\d+(?:\.\d+)*[A-Z]?)\b/i.exec(d)?.[1];
  if (!id || (phase && phaseKey(id.slice(0, id.lastIndexOf('-'))) !== phaseKey(phase))) return { plan: null, task };
  return { plan: id, task };
}

// The newest-transcript fallback of findTranscript: how many transcripts it looks at, newest first, and how far back it
// reads one for a cwd (the window grows past a long last line).
const CWD_SCAN_MAX = 50;
const CWD_TAIL_MAX = 16 * 1024 * 1024;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Git Bash spells a Windows path /c/Users/…; on win32 that is C:/Users/…. Backslashes become slashes.
export function normalCwd(cwd, platform = process.platform) {
  const s = String(cwd ?? '').replace(/\\/g, '/');
  return platform === 'win32' ? s.replace(/^\/([A-Za-z])(\/|$)/, (m, d) => `${d.toUpperCase()}:/`) : s;
}

// True when a transcript's cwd is the root or a directory inside it: Bash in a session may have moved below the root.
export function cwdInside(cwd, root) {
  if (typeof cwd !== 'string' || !cwd) return false;
  const c = dirKey(normalCwd(cwd));
  const r = dirKey(root);
  return c === r || c.startsWith(r.endsWith('/') ? r : `${r}/`);
}

// A background job's state as Claude Code keeps it: <claude-home>/jobs/<job id>/state.json; null when absent.
export function jobState(home, jobId) {
  if (!SAFE_ID.test(String(jobId))) return null;
  const s = readJson(path.join(home, 'jobs', String(jobId), 'state.json'), null);
  return isObj(s) ? s : null;
}

// A session's transcript by its id (exact: <id>.jsonl) or, for a job id, by prefix: the project's own directories
// first, then every project directory. { file, sessionId, mtimeMs, size } or null.
function bySession(home, root, id, { prefix = false } = {}) {
  const pick = (dirs) => sessionTranscripts(dirs, id).find((t) => prefix || t.sessionId === id) || null;
  return pick(projectDirs(home, root)) || pick(allProjectDirs(home));
}

// A path that names a network share or a device (\\host\share, //host/share, \\?\, \\.\): touching it may reach
// another machine.
const remotePath = (p) => /^[\\/]{2}/.test(p) || /^[\\/]{2}/.test(path.resolve(p));

// True when p lies inside base by its text alone (case-insensitive on win32): nothing on disk is touched.
function lexicallyInside(p, base) {
  const b = `${path.resolve(base)}${path.sep}`;
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase().startsWith(b.toLowerCase()) : r.startsWith(b);
}

// A path a state file or the environment names lies inside base: by its text first; then, for a local path only, by
// directory key (a base or a path spelled through a link or an 8.3 short name). A network or device path outside base
// by its text is refused before anything resolves it.
function insideByKey(p, base) {
  if (lexicallyInside(p, base)) return true;
  if (remotePath(p)) return false;
  return dirKey(p).startsWith(`${dirKey(base)}/`);
}

// The transcript a job's state names: its linkScanPath when that is an existing file under <claude-home>/projects/
// (insideByKey, checked before the file is), else the transcript of its resumeSessionId, else of its sessionId. A job
// woken or resumed may write another transcript than the one its id prefixes; that older file stays on disk.
function jobTranscript(state, home, root) {
  const raw = typeof state.linkScanPath === 'string' ? state.linkScanPath : '';
  const link = raw ? path.resolve(raw) : '';
  if (link.endsWith('.jsonl') && insideByKey(raw, path.join(home, 'projects')) && statOf(link)?.isFile()) return { file: link, sessionId: path.basename(link, '.jsonl'), via: 'job-link' };
  for (const id of [state.resumeSessionId, state.sessionId]) {
    const hit = typeof id === 'string' && SAFE_ID.test(id) ? bySession(home, root, id) : null;
    if (hit) return { file: hit.file, sessionId: hit.sessionId, via: 'job-session' };
  }
  return null;
}

// A lane's transcript, read from outside the lane (supervisor, view). jobId is supervisor.json lane.sessionId: the
// background job id claude --bg printed. The job's state.json decides first; without one, the newest transcript whose
// name starts with the job id. No cwd check: an id decides. { file, sessionId, via } (via: job-link, job-session or
// job-prefix) or null.
export function laneTranscript({ home, root, jobId }) {
  if (!SAFE_ID.test(String(jobId))) return null;
  const state = jobState(home, jobId);
  const fromJob = state ? jobTranscript(state, home, root) : null;
  if (fromJob) return fromJob;
  const hit = bySession(home, root, String(jobId), { prefix: true });
  return hit ? { file: hit.file, sessionId: hit.sessionId, via: 'job-prefix' } : null;
}

// The ids a lane's background job is known by (F1): the job id, the session ids its job state names, and the session of
// the transcript laneTranscript finds for it. A Set; empty for an unsafe id.
export function laneSessionIds({ home, root, jobId }) {
  const ids = new Set();
  if (!SAFE_ID.test(String(jobId ?? ''))) return ids;
  ids.add(String(jobId));
  const state = jobState(home, jobId);
  for (const id of [state?.sessionId, state?.resumeSessionId]) if (typeof id === 'string' && SAFE_ID.test(id)) ids.add(id);
  const t = laneTranscript({ home, root, jobId });
  if (t?.sessionId) ids.add(String(t.sessionId));
  return ids;
}

const TREE_DEPTH = 8;

// callsOf reads a transcript's end through a window that starts small and grows (up to TAIL_MAX) while it holds no
// assistant entry or starts inside the last assistant message: a lane transcript changes at every refresh.
const CALLS_TAIL_FIRST = 64 * 1024;
function tailCalls(file, size) {
  for (let max = CALLS_TAIL_FIRST; ; max = Math.min(max * 4, TAIL_MAX)) {
    const { entries } = tailEntries(file, { max });
    const last = entries.findLast((e) => e?.type === 'assistant');
    const whole = last && !(entries[0]?.type === 'assistant' && last.message?.id && entries[0].message?.id === last.message.id);
    if (whole || max >= size || max >= TAIL_MAX) return callsInFlight(entries);
  }
}

// A transcript's calls in flight (liveness.mjs callsInFlight), read from its end only when its size or mtime changed:
// an agentSnapshot of the same file in `used` (this read's) is taken as is, else this module's earlier result under
// `calls:<file>` in cache, else its end is parsed (tailCalls); the result goes into used under that key.
function callsOf(file, st, cache, used) {
  const same = (s) => isObj(s) && s.size === st.size && s.mtimeMs === st.mtimeMs && Array.isArray(s.calls);
  if (same(used[file])) return used[file].calls;
  const key = `calls:${file}`;
  const snap = same(cache[key]) ? cache[key] : { size: st.size, mtimeMs: st.mtimeMs, calls: tailCalls(file, st.size) };
  used[key] = snap;
  return snap.calls;
}

// Every transcript of a session's subagents at any depth: the *.jsonl under <project dir>/<session id>/subagents/ (links
// are not followed). main: { file, sessionId }.
export function sessionHelperFiles(main) {
  const files = [];
  const walk = (dir, depth) => {
    if (depth > TREE_DEPTH) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) files.push(p);
    }
  };
  walk(path.join(path.dirname(main.file), String(main.sessionId), 'subagents'), 0);
  return files;
}

// The transcripts of a lane's tree: its own, and its subagents' (sessionHelperFiles).
const treeFiles = (main) => [main.file, ...sessionHelperFiles(main)];

// 0.13.1: whether anyone in a lane's tree waits for an answer the model was asked for after sinceMs (liveness.mjs
// modelAskedMs): the session itself or a helper at any depth.
export function awaitsModel(main, sinceMs) {
  return treeFiles(main).some((file) => {
    try {
      const askedMs = fs.statSync(file).mtimeMs > sinceMs ? modelAskedMs(tailEntries(file).entries) : null;
      return askedMs !== null && askedMs > sinceMs;
    } catch {
      return false; // gone meanwhile
    }
  });
}

// spec §5.5.6 (Stage 4 L1, D15; liveness): a lane's newest transcript write and its calls in flight, its own and every
// subagent's at any depth (treeFiles). Nested agents report to their parent, not to the lane, so the lane's agent list leaves
// them out; their writes and their commands are still the lane working. { lastMs (null when nothing can be read),
// calls (each with the file it is in) }; calls false reads only the mtimes (calls: []).
export function sessionTree(main, { cache = {}, used = {}, calls: withCalls = true } = {}) {
  let best = null;
  const calls = [];
  const take = (file) => {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      return; // gone meanwhile
    }
    if (best === null || st.mtimeMs > best) best = st.mtimeMs;
    if (!withCalls) return;
    try {
      for (const c of callsOf(file, st, cache, used)) calls.push({ ...c, file });
    } catch { /* gone meanwhile: no calls */ }
  };
  for (const file of treeFiles(main)) take(file);
  return { lastMs: best, calls };
}

// #55: the call that waits on a permission prompt, among sessionTree's calls in flight (each with its file). Claude Code
// writes a call before it asks and nothing after it, so the entry looks like a command at work, and no field says which
// one asks. In bypass mode it asks about deletes: the calls whose command runs an rm are the ones (ids: all of them, each
// may stand at a prompt of its own; the oldest names the prompt); without one, a call that is alone. Two or more others
// name nobody: a wrong name would forbid the session its own test run. sinceMs: a call no newer than that is of a run a
// wake or a stop ended. what: the part of the command that deletes (a long command may end in it), masked and cut as
// every action (actionOf). -> { ids, what }, or null.
const DELETES = /(?<![\w-])(?<!\bgit\s)rm(?:dir)?(?=\s)/;
export function askingCall(calls, sinceMs = -Infinity) {
  const found = [];
  for (const c of Array.isArray(calls) ? calls : []) {
    if (HELPER_TOOLS.has(c.tool) || !(c.startMs > sinceMs)) continue;
    let use = null;
    try {
      const blocks = tailEntries(c.file).entries.flatMap((e) => (e.type === 'assistant' && Array.isArray(e.message?.content) ? e.message.content : []));
      use = blocks.findLast((b) => b?.type === 'tool_use' && b.id === c.id);
    } catch { /* gone meanwhile */ }
    if (!use) continue;
    const command = SHELL_TOOLS.has(use.name) && typeof use.input?.command === 'string' ? use.input.command : null;
    const part = command?.split(/&&|\|\||[;\n|]/).find((p) => DELETES.test(p));
    const { tool, detail } = actionOf(part === undefined ? use : { name: use.name, input: { command: part } });
    found.push({ id: c.id, startMs: c.startMs, deletes: part !== undefined, what: command === null ? `${tool} ${detail}`.trim() : detail });
  }
  const deletes = found.filter((f) => f.deletes).sort((a, b) => a.startMs - b.startMs);
  if (deletes.length) return { ids: deletes.map((f) => f.id), what: deletes[0].what };
  return found.length === 1 ? { ids: [found[0].id], what: found[0].what } : null;
}

// 0.13.1: what a notice says of a command that asks (what, as askingCall names it): 'delete', else its program's name,
// else ''. A notice goes to Telegram, and maskSecrets does not know every way a command carries a password
// (PGPASSWORD=… psql, mysql -p…, https://me:…@host); no list of them is ever complete. So nothing but the first word goes
// out, and only where it reads as a program: after assignments whose values are plain, or quoted whole with nothing run or
// expanded in them. In anything else the first word may be a piece of the value.
const ASSIGNED = /^(?:[A-Za-z_]\w*=(?:'[^']*'|"[^"$`\\]*"|[^\s'"$`\\()])*\s+)*/;
const PROGRAM = /^(?:[\w.~:+-]*[\\/])*([A-Za-z][\w.+-]{0,39})$/;
export function commandKind(what) {
  const s = String(what ?? '').trim();
  if (DELETES.test(s)) return 'delete';
  return PROGRAM.exec(s.replace(ASSIGNED, '').split(/\s/, 1)[0])?.[1] ?? '';
}

// The newest write of a lane's tree alone (sessionTree without the calls).
export const sessionTreeMtimeMs = (main) => sessionTree(main, { calls: false }).lastMs;

// The newest main-chain cwd of a transcript, read from its end; null when none lies within CWD_TAIL_MAX.
function lastCwd(file) {
  const size = fs.statSync(file).size;
  for (let max = TAIL_MAX; ; max *= 4) {
    const { entries } = tailEntries(file, { max });
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e.isSidechain !== true && typeof e.cwd === 'string' && e.cwd) return e.cwd;
    }
    if (max >= size || max >= CWD_TAIL_MAX) return null;
  }
}

// The transcript to read for the calling session or for a lane, the most exact source first:
// session: CLAUDE_CODE_SESSION_ID, which Claude Code sets in a session's Bash tool to its transcript's id;
// job: the state of the background job in CLAUDE_JOB_DIR (the calling job's current transcript);
// lane: laneTranscript of the given job id (supervisor.json lane.sessionId);
// newest: the newest transcript whose newest main-chain cwd is the root or inside it.
// A transcript found by an id is taken whatever its cwd. { file, sessionId, via } (via: the source's name) or null.
export function findTranscript({ home, root, env = process.env, lane = '' }) {
  const own = String(env.CLAUDE_CODE_SESSION_ID ?? '');
  const mine = SAFE_ID.test(own) ? bySession(home, root, own) : null;
  if (mine) return { file: mine.file, sessionId: mine.sessionId, via: 'session' };
  const jobDir = String(env.CLAUDE_JOB_DIR ?? '');
  // a job directory on a network share is read only when it lies inside the Claude home by its text
  if (jobDir && (!remotePath(jobDir) || lexicallyInside(jobDir, home))) {
    const state = readJson(path.join(path.resolve(jobDir), 'state.json'), null);
    const fromJob = isObj(state) ? jobTranscript(state, home, root) : null;
    if (fromJob) return { file: fromJob.file, sessionId: fromJob.sessionId, via: 'job' };
  }
  const fromLane = lane ? laneTranscript({ home, root, jobId: lane }) : null;
  if (fromLane) return { file: fromLane.file, sessionId: fromLane.sessionId, via: 'lane' };
  const files = allProjectDirs(home).flatMap((dir) => listNames(dir).filter((n) => n.endsWith('.jsonl')).map((n) => path.join(dir, n)));
  const newest = files.map((file) => ({ file, st: statOf(file) })).filter((f) => f.st?.isFile()).sort((a, b) => b.st.mtimeMs - a.st.mtimeMs).slice(0, CWD_SCAN_MAX);
  for (const { file } of newest) {
    let cwd = null;
    try {
      cwd = lastCwd(file);
    } catch {
      continue; // gone meanwhile
    }
    if (cwdInside(cwd, root)) return { file, sessionId: path.basename(file, '.jsonl'), via: 'newest' };
  }
  return null;
}

// The transcript of one session by its exact id (<id>.jsonl): the project's own directories first, then every project
// directory. { file, sessionId } or null.
export function sessionById({ home, root, sessionId }) {
  if (!SAFE_ID.test(String(sessionId ?? ''))) return null;
  const hit = bySession(home, root, String(sessionId));
  return hit ? { file: hit.file, sessionId: hit.sessionId } : null;
}

// spec §8: the session a command runs in, for the attend mark: CLAUDE_CODE_SESSION_ID (Claude Code sets it in a session's
// Bash tool), else null. Never a guess from the newest transcript: another session of the project may be newer.
export function ownSessionId({ env = process.env } = {}) {
  const own = String(env.CLAUDE_CODE_SESSION_ID ?? '');
  return SAFE_ID.test(own) ? own : null;
}

// Lane transcripts are indexed incrementally: each call reads only the bytes appended since the last one.
const SCAN_CHUNK = 1024 * 1024;
const NOTE_RE = /<task-notification>([\s\S]*?)<\/task-notification>/g;
// A killed task (TaskStop) counts as stopped.
const NOTE_STATUS = { completed: 'completed', stopped: 'stopped', killed: 'stopped', failed: 'failed' };

// Every <task-notification> block of a text that names a task and a final status: [{ taskId, status }] with status
// completed, stopped or failed. Other blocks (a background shell's progress event) are skipped.
export function parseNotifications(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(NOTE_RE)) {
    const taskId = /<task-id>\s*([^<\s]+)\s*<\/task-id>/.exec(m[1])?.[1];
    const status = /<status>\s*([A-Za-z_]+)\s*<\/status>/.exec(m[1])?.[1]?.toLowerCase();
    if (taskId && status && Object.hasOwn(NOTE_STATUS, status)) out.push({ taskId, status: NOTE_STATUS[status] });
  }
  return out;
}

// The notification text of a transcript entry the harness wrote, else null (spec §4): a user message it generated
// (origin task-notification, or a plain-text message that is the notification), a notification it queued and
// delivered mid-turn as an attachment, or its enqueue line whose content is the notification (now and then the only
// trace of a completion). Assistant text and tool calls (a dispatch prompt that quotes the marker), tool results (a grep
// that prints it), queue removals and sidechain entries never count.
export function harnessNotificationText(e) {
  if (!e || typeof e !== 'object' || e.isSidechain === true) return null;
  if (e.type === 'queue-operation') {
    return e.operation === 'enqueue' && typeof e.content === 'string' && e.content.trimStart().startsWith('<task-notification>') ? e.content : null;
  }
  if (e.type === 'user') {
    const c = e.message?.content;
    const generated = e.origin?.kind === 'task-notification';
    if (typeof c === 'string') return generated || c.trimStart().startsWith('<task-notification>') ? c : null;
    if (generated && Array.isArray(c) && c.every((b) => b?.type === 'text')) return c.map((b) => String(b.text ?? '')).join('\n');
    return null;
  }
  if (e.type === 'attachment') {
    const a = e.attachment;
    const queued = a?.type === 'queued_command' && (a.commandMode === 'task-notification' || a.origin?.kind === 'task-notification');
    return queued && typeof a.prompt === 'string' ? a.prompt : null;
  }
  return null;
}

// The subagent an Agent tool result launched: its toolUseResult carries the agent id.
export function launchedAgentId(e) {
  if (e?.type !== 'user' || e.isSidechain === true) return null;
  const id = e.toolUseResult?.agentId;
  return typeof id === 'string' && SAFE_ID.test(id) ? id : null;
}

// #47: the background commands of a session that have not ended, from its transcript's main chain. A command starts
// with a tool result whose toolUseResult carries a backgroundTaskId (a run_in_background call, or a command Claude Code
// moved to the background at its timeout: both seen with Claude Code 2.1.33x); it ends with a final harness
// notification for its id, or with a TaskStop or KillShell call naming it (a stopped command gets no notification).
// The command is the Bash or PowerShell call's own (actionOf: masked, cut). Read incrementally: prev is this function's
// earlier result for the same file and only the bytes after prev.scanned are read; without one (or when the file
// shrank) reading starts at `from`, where the session's current run began (an earlier run of a resumed session left
// commands its kill ended without a notice). A last line without its newline waits for the next call.
// -> { scanned, shells: { [taskId]: command | null }, times: { [taskId]: when it started }, ended: [taskId],
//      cmds: [[toolUseId, command]], pending: [{ taskId, command }] }
const STOP_TOOLS = new Set(['TaskStop', 'KillShell']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const BG_MARKS = ['"TaskStop"', '"KillShell"', '"Bash"', '"PowerShell"'];
const CMDS_KEPT = 200;
export function scanBackground(file, prev = null, { from = 0 } = {}) {
  const size = fs.statSync(file).size;
  const ok = isObj(prev) && Number.isInteger(prev.scanned) && prev.scanned <= size;
  const shells = { ...(ok ? prev.shells : {}) };
  const times = { ...(ok ? prev.times : {}) };
  const ended = new Set(ok ? prev.ended : []);
  const cmds = new Map(ok ? prev.cmds : []);
  let scanned = ok ? prev.scanned : Math.min(Math.max(0, from), size);
  const buf = scanned < size ? readSlice(file, scanned, size - scanned) : Buffer.alloc(0);
  const end = buf.lastIndexOf(0x0a);
  for (const line of end < 0 ? [] : buf.subarray(0, end).toString('utf8').split('\n')) {
    const marked = line.includes('"backgroundTaskId"') || line.includes('<task-notification>') || (line.includes('"tool_use"') && BG_MARKS.some((m) => line.includes(m)));
    const e = marked ? parseLine(line) : null;
    if (!e || e.isSidechain === true) continue;
    if (e.type === 'assistant') {
      for (const b of Array.isArray(e.message?.content) ? e.message.content : []) {
        if (b?.type !== 'tool_use') continue;
        const stops = STOP_TOOLS.has(b.name) ? b.input?.task_id ?? b.input?.shell_id : null;
        if (typeof stops === 'string') ended.add(stops);
        if (SHELL_TOOLS.has(b.name) && typeof b.id === 'string') cmds.set(b.id, actionOf(b).detail || null);
        if (cmds.size > CMDS_KEPT) cmds.delete(cmds.keys().next().value);
      }
      continue;
    }
    const id = e.type === 'user' ? e.toolUseResult?.backgroundTaskId : null;
    if (typeof id === 'string' && SAFE_ID.test(id)) {
      const use = (Array.isArray(e.message?.content) ? e.message.content : []).find((b) => b?.type === 'tool_result')?.tool_use_id;
      shells[id] = cmds.get(use) ?? null;
      times[id] = e.timestamp ?? null;
      cmds.delete(use);
    }
    for (const n of parseNotifications(harnessNotificationText(e))) ended.add(n.taskId);
  }
  if (end >= 0) scanned += end + 1;
  const pending = Object.entries(shells).filter(([taskId]) => !ended.has(taskId)).map(([taskId, command]) => ({ taskId, command }));
  return { scanned, shells, times, ended: [...ended], cmds: [...cmds], pending };
}

const isScan = (s) => s && typeof s === 'object' && Number.isInteger(s.scanned) && s.scanned >= 0 && s.notes && typeof s.notes === 'object' && Array.isArray(s.launched);
// A scanned file is recognized by a hash of its first bytes: appending never changes them, a file replaced at the same
// path does.
const FP_BYTES = 4096;
const isFp = (f) => f && typeof f === 'object' && Number.isInteger(f.len) && f.len >= 0 && typeof f.hash === 'string';
const headHash = (file, len) => createHash('sha1').update(readSlice(file, 0, len)).digest('hex').slice(0, 16);

// Indexes a lane transcript: per task id the newest harness notification { status, at }, and every subagent it
// launched. prev is this function's earlier result for the same file: only the bytes after prev.scanned are read
// (a file that shrank or whose first bytes changed is read again from its start). Only lines that carry a marker are
// parsed, and a last line without its newline is left for the next call. Returns { size, scanned, notes, launched,
// read, fp } (read: bytes indexed; fp: the first bytes' length and hash). startMax bounds a first index (no usable
// prev): it begins at the first whole line of the last startMax bytes, so a long session's earlier history is never read.
export function scanLaneTranscript(file, prev = null, { startMax = Infinity } = {}) {
  const size = fs.statSync(file).size;
  const same = isScan(prev) && prev.scanned <= size && isFp(prev.fp) && prev.fp.len <= size && headHash(file, prev.fp.len) === prev.fp.hash;
  const from = same ? prev : null;
  const notes = { ...(from?.notes || {}) };
  const launched = new Set(from?.launched || []);
  let scanned = from ? from.scanned : Math.max(0, size - startMax);
  // a window that starts inside a line drops that line
  let partial = !from && scanned > 0;
  let read = 0;
  let carry = Buffer.alloc(0);
  while (scanned + carry.length < size) {
    const chunk = readSlice(file, scanned + carry.length, Math.min(SCAN_CHUNK, size - scanned - carry.length));
    if (!chunk.length) break;
    read += chunk.length;
    let buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
    if (partial) {
      const nl = buf.indexOf(0x0a);
      if (nl < 0) {
        scanned += buf.length;
        carry = Buffer.alloc(0);
        continue;
      }
      scanned += nl + 1;
      buf = buf.subarray(nl + 1);
      partial = false;
    }
    const end = buf.lastIndexOf(0x0a);
    if (end < 0) {
      carry = buf;
      continue;
    }
    for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
      if (!line.includes('<task-notification>') && !line.includes('"agentId"')) continue;
      const e = parseLine(line);
      const id = launchedAgentId(e);
      if (id) launched.add(id);
      // a helper the session waited for ends with its own tool result (a background one's says async_launched): no
      // notification ever comes, so without this it reads as silent for as long as the lane lives
      if (id && e.toolUseResult.status === 'completed') notes[id] = { status: 'completed', at: typeof e.timestamp === 'string' ? e.timestamp : null };
      const text = harnessNotificationText(e);
      if (!text) continue;
      for (const n of parseNotifications(text)) notes[n.taskId] = { status: n.status, at: typeof e.timestamp === 'string' ? e.timestamp : null };
    }
    scanned += end + 1;
    carry = buf.subarray(end + 1);
  }
  const len = Math.min(size, FP_BYTES);
  const fp = from && from.fp.len === len ? from.fp : { len, hash: headHash(file, len) };
  return { size, scanned, notes, launched: [...launched], read, fp };
}

// A notification counts unless the agent wrote again more than this after it (a SendMessage resume).
const RESUME_GRACE_MS = 2000;
const FINISHED = new Set(['completed', 'stopped', 'failed']);
const iso = (ms) => new Date(ms).toISOString();
const str = (v) => (typeof v === 'string' ? v : '');

const isSnapshot = (s) => s && typeof s === 'object' && Number.isFinite(s.size) && Number.isFinite(s.mtimeMs);

// What view shows of one subagent transcript: { size, mtimeMs, firstAt, lastAt, action, tokens, calls }. firstAt is
// the first entry's time, lastAt the last one's, action the last tool call (actionOf), tokens the context of the last
// answer, calls its tool calls in flight (liveness.mjs callsInFlight). prev, this function's earlier result for the
// same file, is returned unchanged while the file's size and mtime are (one without calls, from an older cache, is
// read again); while the file only grew, firstAt is kept, and so are the action and the tokens when the new tail holds
// none but covers everything appended (less than TAIL_MAX was): a longer append may hide newer ones.
export function agentSnapshot(file, root, prev = null) {
  const st = fs.statSync(file);
  const old = isSnapshot(prev) ? prev : null;
  if (old && old.size === st.size && old.mtimeMs === st.mtimeMs && Array.isArray(old.calls)) return old;
  const grew = Boolean(old && st.size >= old.size);
  const firstAt = (grew && old.firstAt) || headEntry(file)?.timestamp || (st.birthtimeMs > 0 ? iso(st.birthtimeMs) : null);
  const { entries } = tailEntries(file);
  let lastAt = null;
  let action = null;
  let tokens = null;
  for (let i = entries.length - 1; i >= 0 && (lastAt === null || action === null || tokens === null); i--) {
    const e = entries[i];
    if (lastAt === null && typeof e.timestamp === 'string') lastAt = e.timestamp;
    if (e.type !== 'assistant') continue;
    const content = Array.isArray(e.message?.content) ? e.message.content : [];
    if (action === null) {
      const call = content.findLast((b) => b?.type === 'tool_use');
      if (call) action = actionOf(call, root);
    }
    if (tokens === null && e.message?.model !== '<synthetic>') tokens = contextTokens(e.message?.usage);
  }
  if (grew && st.size - old.size < TAIL_MAX) {
    action ??= old.action ?? null;
    tokens ??= old.tokens ?? null;
  }
  return { size: st.size, mtimeMs: st.mtimeMs, firstAt, lastAt: lastAt ?? iso(st.mtimeMs), action, tokens, calls: callsInFlight(entries) };
}

// A subagent's state (spec §4): completed, stopped or failed only by a harness notification in the lane transcript
// that the agent did not outlive (a SendMessage resume writes after it); otherwise quiet when its own transcript is
// silent by liveness.mjs (no command in flight within its time, and nothing written for stallMs or since a command
// overran), else running. An agent that waits for a helper of its own (an Agent call in flight) is running while the
// lane's tree (tree: its liveness state) is not silent: the helper's work is in that tree. quiet is a mark only.
const finishedBy = (note, lastAt) => Boolean(note && FINISHED.has(note.status) && !(Date.parse(lastAt) > Date.parse(note.at) + RESUME_GRACE_MS));
export function agentState({ note, lastAt, writtenMs, nowMs, stallMs, calls = [], tree = null }) {
  if (finishedBy(note, lastAt)) return note.status;
  if (liveness({ lastMs: writtenMs, calls, nowMs, stallMs }).state !== 'silent') return 'running';
  const waits = Array.isArray(calls) && calls.some((c) => HELPER_TOOLS.has(c?.tool));
  return waits && tree && tree !== 'silent' ? 'running' : 'quiet';
}

const ACTIVE_FIRST = (a, b) => (FINISHED.has(a.state) - FINISHED.has(b.state)) || String(b.lastAt).localeCompare(String(a.lastAt));

// The identity fields of a subagent's meta file. Claude Code may rewrite the file later with fewer keys
// ({ agentType, stoppedByUser }), so the lane index keeps the values first seen per agent; the description as view
// shows it (masked, at most 200 characters), since the index goes into view-cache.json.
const IDENTITY = ['agentType', 'description', 'model', 'worktreeBranch', 'spawnDepth', 'parentAgentId'];
const shownDescription = (v) => maskSecrets(str(v)).slice(0, 200);
function identityOf(meta) {
  if (!isObj(meta)) return {};
  const out = Object.fromEntries(IDENTITY.filter((k) => meta[k] !== undefined && meta[k] !== null && meta[k] !== '').map((k) => [k, meta[k]]));
  if (Object.hasOwn(out, 'description')) out.description = shownDescription(out.description);
  return out;
}
// An agent of the lane session's own directory that the lane did not launch is the lane's only when its meta says so:
// depth 1 and no parent agent. Nested agents (depth 2+, a parentAgentId) never appear in the lane's launches.
const directMeta = (meta) => Number(meta.spawnDepth) === 1 && !meta.parentAgentId;

// The subagents of a lane session. main is the lane's transcript ({ file, sessionId }, from laneTranscript; null when
// none was found). They are every one its transcript launched and the direct ones in its own subagents directory
// (directMeta: an agent there without a meta file is not taken), each read from its newest transcript in any session
// directory of `dirs` and of main's directory (a fork moves them). Nested agents (spawnDepth above 1) report to their
// parent agent, not to the lane, and are left out. cache
// maps a file to this module's earlier result for it (scanLaneTranscript, agentSnapshot); every result used is put
// into `used`. The lane transcript's entry also keeps each agent's identity as first seen (`agents`), so a meta file
// Claude Code rewrote with fewer keys changes neither its type nor its depth. Returns { transcript, sessionId, lastAt,
// agents, tree } (lastAt: the lane transcript's mtime; tree: sessionTree's { lastMs, calls } of the lane session).
// An agent at work on a long command carries busy: { since } (liveness.mjs longCall), else null.
// For the owner's attended session (spec §8): scanMax bounds the first index of its transcript (scanLaneTranscript
// startMax), and sinceMs leaves out every agent whose newest transcript write is older (the session's work before the
// sitting).
export function laneAgents({ dirs, main, root, now = new Date(), stallMs, cache = {}, used = {}, scanMax = Infinity, sinceMs = -Infinity }) {
  if (!main) return { transcript: null, sessionId: null, lastAt: null, agents: [] };
  const prev = cache[main.file];
  const known = isObj(prev?.agents) ? prev.agents : {};
  const seen = {};
  let scan = null;
  let mtimeMs = null;
  try {
    mtimeMs = fs.statSync(main.file).mtimeMs;
    scan = scanLaneTranscript(main.file, prev, { startMax: scanMax });
  } catch { /* gone meanwhile: no notifications */ }
  const own = path.dirname(main.file);
  const index = agentIndex(dirs.includes(own) ? dirs : [...dirs, own]);
  const launched = new Set(scan?.launched || []);
  const ids = new Set(launched);
  for (const [id, list] of index) if (list.some((c) => c.sessionId === main.sessionId)) ids.add(id);
  // An agent found in another session's directory (a fork or a copy moved it) may have its notification in that
  // session's transcript only: it is indexed the same way, once per session, and the newer notification counts.
  const sessions = new Map();
  const otherNotes = (found) => {
    if (found.sessionId === main.sessionId) return {};
    if (!sessions.has(found.sessionId)) {
      // <project dir>/<session>/subagents/agent-<id>.jsonl -> <project dir>/<session>.jsonl
      const file = path.join(path.dirname(path.dirname(path.dirname(found.file))), `${found.sessionId}.jsonl`);
      let s = null;
      try {
        s = scanLaneTranscript(file, cache[file], { startMax: scanMax });
        used[file] = s;
      } catch { /* that session has no transcript */ }
      sessions.set(found.sessionId, s?.notes || {});
    }
    return sessions.get(found.sessionId);
  };
  const newer = (a, b) => (!a ? b : !b ? a : Date.parse(b.at) > Date.parse(a.at) ? b : a);
  const nowMs = now.getTime();
  const rows = [];
  for (const id of ids) {
    if (Object.hasOwn(known, id)) seen[id] = identityOf(known[id]);
    const found = findAgentTranscript([], id, index);
    if (!found || found.mtimeMs < sinceMs) continue;
    found.meta = { ...identityOf(found.meta), ...seen[id] };
    seen[id] = found.meta;
    if (Number(found.meta.spawnDepth) > 1 || (!launched.has(id) && !directMeta(found.meta))) continue;
    let snap;
    try {
      snap = agentSnapshot(found.file, root, cache[found.file]);
    } catch {
      continue; // gone meanwhile
    }
    used[found.file] = snap;
    rows.push({ id, found, snap, note: newer(scan?.notes[id] || null, otherNotes(found)[id] || null) });
  }
  // the whole tree after the agents: their snapshots in used are taken as they are; a call left in the transcript of an
  // agent the harness reported finished (stopped, failed) runs no more
  const fileKey = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const ended = new Set(rows.filter((r) => finishedBy(r.note, r.snap.lastAt)).map((r) => fileKey(r.found.file)));
  const whole = sessionTree(main, { cache, used });
  const tree = { lastMs: whole.lastMs, calls: whole.calls.filter((c) => !ended.has(fileKey(c.file))) };
  const treeState = liveness({ lastMs: tree.lastMs, calls: tree.calls, nowMs, stallMs }).state;
  const agents = [];
  for (const { id, found, snap, note } of rows) {
    const calls = Array.isArray(snap.calls) ? snap.calls : [];
    const state = agentState({ note, lastAt: snap.lastAt, writtenMs: snap.mtimeMs, nowMs, stallMs, calls, tree: treeState });
    const started = Date.parse(snap.firstAt);
    const end = FINISHED.has(state) ? Date.parse(snap.lastAt) : nowMs;
    const description = shownDescription(found.meta.description);
    agents.push({
      agentId: id,
      type: str(found.meta.agentType) || null,
      description,
      ...planOf(description),
      model: str(found.meta.model) || null,
      worktreeBranch: str(found.meta.worktreeBranch) || null,
      state,
      busy: FINISHED.has(state) ? null : longCall(liveness({ lastMs: snap.mtimeMs, calls, nowMs, stallMs }), nowMs),
      action: snap.action,
      startedAt: snap.firstAt,
      lastAt: snap.lastAt,
      elapsedMs: Number.isFinite(started) && Number.isFinite(end) ? Math.max(0, end - started) : null,
      tokens: snap.tokens,
      sessionId: found.sessionId,
      transcript: found.file,
    });
  }
  if (scan) used[main.file] = { ...scan, agents: seen };
  return { transcript: main.file, sessionId: main.sessionId, lastAt: mtimeMs === null ? null : iso(mtimeMs), agents: agents.sort(ACTIVE_FIRST), tree };
}
