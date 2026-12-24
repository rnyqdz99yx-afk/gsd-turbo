import fs from 'node:fs';
import path from 'node:path';
import { dirKey } from './paths.mjs';

// Smoke F2: GSD executors in lanes wrote TDD scratch files into the folder above the slots (on the owner's machine,
// the Desktop). The lane rules (lib/lane-prompt.mjs tmpRule) say where temporary files go; this is the mechanical half:
// a PreToolUse hook that only lane sessions get (lib/claude.mjs laneSettings, through --settings, so every subagent of
// the lane runs it too). It denies a file tool's write to any path outside the lane's own places: its checkout (the
// slot, or the main checkout of a v0.3 lane), its temporary directory, and the control root's .planning/turbo where a
// slot lane's turbo state lives. Bash writes (a redirect, a script that writes) are not seen by it: the supervisor's
// sweep (lib/strays.mjs) reports what appears next to the project instead.
export const GUARDED_TOOLS = Object.freeze(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
export const GUARD_MATCHER = GUARDED_TOOLS.join('|');

// v0.10.2: a lane runs unattended on the owner's machine, and browser MCP servers (Playwright, chrome-devtools, Claude in
// Chrome — the owner's own Chrome —, Puppeteer, computer use) open a headed browser on the owner's desktop. Their tools are
// denied in every lane session and its subagents; the hook runs for MCP tools only and decides by the tool's name.
export const BROWSER_MATCHER = 'mcp__.*';
export const BROWSER_MCP = /^mcp__.*(?:playwright|puppeteer|selenium|chrome|browser|devtools|computer[-_]?use)/i;

// A Windows path as the agent may spell it: Git Bash's /c/… and Cygwin's /cygdrive/c/… for a drive, the \\?\ prefix
// (\\?\UNC\server\share is \\server\share).
export function windowsPath(p) {
  let s = String(p);
  s = s.replace(/^[\\/]{2}[?.][\\/]UNC[\\/]/i, '\\\\').replace(/^[\\/]{2}[?.][\\/](?=[A-Za-z]:)/, '');
  const drive = /^\/(?:cygdrive\/)?([A-Za-z])(?:\/(.*))?$/.exec(s.replace(/\\/g, '/'));
  return drive ? `${drive[1]}:\\${(drive[2] ?? '').replace(/\//g, '\\')}` : s;
}

const within = (key, root) => key === root || key.startsWith(root.endsWith('/') ? root : `${root}/`);

// v0.13.3 (lib/main-owns.mjs): inside a lane's places, what its file tools never write: the owner's answers and the two
// records that say what the owner agreed to and which session leads the run, in every .planning/turbo it reaches; and in
// the project's main folder (roots names its .planning/turbo itself) everything but what a run keeps there, run/, logs/
// and locks/: its settings and records are the owner's. A checkout's own copy of them stays open: a phase changes how its
// tests run there, and the merge takes nothing else of it. turbo-run writes all of
// them through its own commands, which this guard never sees. Told from the lane's places, so a session that began
// under an older turbo is held to it as well. root: the place the target lies in, both as dirKey keys them
const CLOSED = /^(?:answers(?:\/|$)|run\/(?:lead|supervisor)\.json$)/;
function closed(key, root) {
  const main = /(?:^|\/)\.planning\/turbo$/i.test(root);
  const base = main ? root : `${root.replace(/\/$/, '')}/.planning/turbo`;
  // letter case aside, on macOS too: both names are one file there
  const [k, b] = [key.toLowerCase(), base.toLowerCase()];
  if (!k.startsWith(`${b}/`)) return false;
  const rel = k.slice(b.length + 1);
  return CLOSED.test(rel) || (main && !/^(?:run|logs|locks)(?:\/|$)/.test(rel));
}

// The hook's decision for one tool call: { allow: true }, or { allow: false, reason } for the agent. tool and input are
// the hook input's tool_name and tool_input; cwd the directory a relative path counts from (the hook input's cwd);
// roots the lane's own places, tmp its temporary directory. Paths are compared as lib/paths.mjs dirKey keys them: the
// real path of the nearest existing parent (links, junctions and 8.3 short names resolved), forward slashes, lower case
// on Windows (drive letters included). Nothing to compare (no roots, no path, another tool) allows: the tool decides.
export function guardDecision({ tool, input, cwd = '', roots = [], tmp = '', platform = process.platform, realpath } = {}) {
  if (typeof tool === 'string' && BROWSER_MCP.test(tool)) {
    return {
      allow: false,
      reason: `gsd-turbo lane guard: ${tool} drives a browser that opens a window on the owner's desktop, and this lane runs unattended. For a browser check run a Node Playwright script through Bash with chromium.launch({ headless: true }) and a fresh context; if the project has no Playwright, record the check for the owner.`,
    };
  }
  if (!GUARDED_TOOLS.includes(tool)) return { allow: true };
  const target = tool === 'NotebookEdit' ? input?.notebook_path : input?.file_path;
  const own = roots.filter((r) => typeof r === 'string' && r);
  if (typeof target !== 'string' || !target.trim() || !own.length) return { allow: true };
  const P = platform === 'win32' ? path.win32 : path.posix;
  const fix = (p) => (platform === 'win32' ? windowsPath(p) : String(p));
  const abs = P.resolve(fix(cwd || own[0]), fix(target));
  const opts = { platform, ...(realpath ? { realpath } : {}) };
  const key = dirKey(abs, opts);
  const slash = (p) => String(p).replace(/\\/g, '/');
  const places = own.map((r) => dirKey(fix(r), opts)).filter((r) => within(key, r));
  if (places.some((r) => closed(key, r))) {
    return {
      allow: false,
      reason: `gsd-turbo lane guard: ${slash(abs)} is the owner's: a lane never writes the owner's answers, what they agreed to, or turbo's settings and records in the project's main folder. A decision only the owner takes: ask with turbo-run ask. A setting that belongs to this phase's code (test.*, lanes.install, lanes.env, lanes.preflight, lanes.gates, uat.boot, uat.base_url, uat.seed): change it in the checkout's own .planning/turbo/config.json and commit it there.`,
    };
  }
  if (places.length) return { allow: true };
  const where = tmp ? `Write temporary files (scratch scripts, captured output, test data, copies) under ${slash(tmp)}: TMP, TEMP and TMPDIR point there. ` : '';
  return {
    allow: false,
    reason: `gsd-turbo lane guard: ${slash(abs)} lies outside this lane's checkout ${slash(own[0])}. ${where}Files of the project go inside the checkout. Nothing goes next to the checkout, in a folder above it or in the home directory.`,
  };
}

// The guard's settings travel in one argument, base64url JSON: no shell (bash, cmd or PowerShell) changes it.
export const encodeGuardArg = ({ roots, tmp }) => Buffer.from(JSON.stringify({ roots, tmp })).toString('base64url');
export function decodeGuardArg(arg) {
  const v = JSON.parse(Buffer.from(String(arg ?? ''), 'base64url').toString('utf8'));
  return { roots: Array.isArray(v?.roots) ? v.roots.filter((r) => typeof r === 'string') : [], tmp: typeof v?.tmp === 'string' ? v.tmp : '' };
}

const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
// The hook command: node on PATH (as the lane's turbo-run calls), the script in double quotes with forward slashes on
// Windows (the same in Git Bash, cmd and PowerShell), single quotes elsewhere.
export function guardCommand({ script, roots, tmp, platform = process.platform }) {
  const q = platform === 'win32' ? `"${String(script).replace(/\\/g, '/')}"` : shQuote(script);
  return `node ${q} ${encodeGuardArg({ roots, tmp })}`;
}

// The hooks entry of a lane's --settings: the write guard (writes false: none, lanes.write_guard false) and the browser
// guard, one command for both.
export function guardHooks({ writes = true, ...opts }) {
  const hooks = [{ type: 'command', command: guardCommand(opts), timeout: 10 }];
  return { PreToolUse: [...(writes ? [{ matcher: GUARD_MATCHER, hooks }] : []), { matcher: BROWSER_MATCHER, hooks }] };
}

// What the hook prints for one call: '' allows (exit 0, no output), a deny is Claude Code's PreToolUse JSON. Anything
// it cannot read allows: a broken guard must never stop a lane.
export function hookOutput(stdin, arg, opts = {}) {
  let decision;
  try {
    const input = JSON.parse(String(stdin));
    const { roots, tmp } = decodeGuardArg(arg);
    decision = guardDecision({ tool: input?.tool_name, input: input?.tool_input, cwd: typeof input?.cwd === 'string' ? input.cwd : '', roots, tmp, ...opts });
  } catch {
    return '';
  }
  if (decision.allow) return '';
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: decision.reason } });
}

// The hook's stdin, read to its end. fs.readFileSync(0) gives up on two answers a pipe may give: EOF, what a read of a
// Windows pipe whose writer closed can throw instead of returning 0, and EAGAIN, a pipe the parent left non-blocking
// (read again after a short pause; maxWaits pauses in a row without data end it, about 3 s with Windows' 15.6 ms timer
// tick, well inside the hook's 10 s timeout). Anything else throws: the hook then allows.
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
export function readStdin({ fd = 0, readSync = fs.readSync, sleep = sleepSync, maxWaits = 200 } = {}) {
  const chunks = [];
  const buf = Buffer.alloc(64 * 1024);
  for (let waits = 0; ;) {
    let n;
    try {
      n = readSync(fd, buf, 0, buf.length, null);
    } catch (err) {
      if (err?.code === 'EOF') break;
      if (err?.code === 'EAGAIN' && waits++ < maxWaits) {
        sleep(10);
        continue;
      }
      throw err;
    }
    if (!n) break;
    waits = 0;
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks).toString('utf8');
}
