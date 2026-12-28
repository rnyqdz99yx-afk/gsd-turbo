import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { agree } from './helpers/agree.mjs';
import { sandboxTmp, tmpDir } from './helpers/tmp.mjs';
import { SITTING_PLAN } from './helpers/plans.mjs';
import { GUARD_SCRIPT, laneSessionName, projectHash } from '../lib/claude.mjs';
import { decodeGuardArg } from '../lib/lane-guard.mjs';
import { STEPS } from '../lib/phase-progress.mjs';
import { askOwner } from '../lib/questions.mjs';
import { writeAttend } from '../lib/attend.mjs';
import { LEAN_KEYS } from '../lib/lean.mjs';
import { ISOLATED, mainProject, slotFixture } from './helpers/slots.mjs';
import { prepareSlot, readSlotRecord, setupSlots, slotPath } from '../lib/slots.mjs';
import { liveSupervisors } from '../lib/update.mjs';
import { dirKey } from '../lib/paths.mjs';
import { closeRefused } from '../lib/merge.mjs';
import { loadConfig } from '../lib/config.mjs';
const NO_BOT = { TURBO_TELEGRAM_TOKEN: '', TURBO_TELEGRAM_CHAT: '' }; // v0.13.2: lib/telegram-env.mjs

const CLI = path.resolve('bin/turbo-run.mjs');
// NOT_LANE: turbo's own tests may run inside a turbo lane; a CLI call is the owner's unless a test says otherwise
const NOT_LANE = { ...process.env, TURBO_LANE: '', TURBO_BUILD_LANE: '' };
const run = (args, cwd, env = NOT_LANE, nodeArgs = []) => execFileSync(process.execPath, [...nodeArgs, CLI, ...args], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
// Async, so this process keeps reaping children the CLI kills (no POSIX zombies).
const runAsync = (args, cwd, env = NOT_LANE, nodeArgs = []) => new Promise((resolve) => {
  execFile(process.execPath, [...nodeArgs, CLI, ...args], { cwd, env, encoding: 'utf8', windowsHide: true }, (err, stdout, stderr) => {
    resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr });
  });
});

const PATH_KEY = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
const TURBO_TEST_CMD = 'node "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/turbo/bin/turbo-run.mjs" test-changed';
// Far above any real pid limit (Linux 2^22, macOS 99999; Windows pids are small multiples of 4).
const DEAD_PID = 2147483644;
const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
// a machine up for 30 days: a heartbeat hours old is no heartbeat from before the boot (CI machines boot minutes before)
const LONG_UP = { ...process.env, TURBO_UPTIME_SECONDS: String(30 * 24 * 3600) };
const runDirOf = (root) => path.join(root, '.planning', 'turbo', 'run');
const lockOf = (root) => path.join(root, '.planning', 'turbo', 'locks', 'daemon.lock');
const readJsonFile = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const readSup = (root) => readJsonFile(path.join(runDirOf(root), 'supervisor.json'));
function writeSup(root, obj) {
  fs.mkdirSync(runDirOf(root), { recursive: true });
  fs.writeFileSync(path.join(runDirOf(root), 'supervisor.json'), JSON.stringify(obj));
}
function writeLock(root, obj) {
  fs.mkdirSync(path.dirname(lockOf(root)), { recursive: true });
  fs.writeFileSync(lockOf(root), JSON.stringify(obj));
}
const readLines = (f) => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const pidExists = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// A yes to turbo's work in a fakeProject: in the commands' home, and in this process's.
function yes(root) {
  for (const home of [path.join(root, 'claude-home'), undefined]) agree(root, { home });
}

function plainProject() {
  const root = tmpDir('cli');
  fs.mkdirSync(path.join(root, '.planning'));
  return agree(root);
}

// Stand-ins written into the fake project; they run as CommonJS scripts.
function fakeClaude() {
  const fs = require('fs');
  const path = require('path');
  const args = process.argv.slice(2);
  // the calling session's ids a launched lane sees (none expected); written before argv, so a test that waits for
  // the call in claude-argv.jsonl always finds this line too
  if (args[0] === '--bg') fs.appendFileSync(path.join(__dirname, 'claude-env.jsonl'), JSON.stringify({ sid: process.env.CLAUDE_CODE_SESSION_ID ?? null, job: process.env.CLAUDE_JOB_DIR ?? null }) + '\n');
  fs.appendFileSync(path.join(__dirname, 'claude-argv.jsonl'), JSON.stringify(args) + '\n');
  const b = JSON.parse(fs.readFileSync(path.join(__dirname, 'behavior.json'), 'utf8'));
  const [cmd, id = ''] = args;
  if (cmd === '--version') console.log(`${b.version} (Claude Code)`);
  else if (cmd === 'agents') {
    if (b.agentsFail) { console.error('agents broke'); process.exitCode = 1; } else if (Array.isArray(b.agentsSeq)) {
      const count = path.join(__dirname, 'agents-calls');
      const n = fs.existsSync(count) ? Number(fs.readFileSync(count, 'utf8')) : 0;
      fs.writeFileSync(count, String(n + 1));
      console.log(JSON.stringify(b.agentsSeq[Math.min(n, b.agentsSeq.length - 1)]));
    } else console.log(JSON.stringify(b.agents || []));
  } else if (cmd === '--bg') console.log('backgrounded abcdef123456');
  else if (cmd === 'stop' || cmd === 'rm') {
    if (id.startsWith('gone')) { console.error(`No job matching '${id}'. Run 'claude agents' to list running sessions.`); process.exitCode = 1; }
    if (id.startsWith('stuck')) { console.error('permission denied'); process.exitCode = 1; }
    if (id.startsWith('lost')) { console.error(`session ${id} not found`); process.exitCode = 1; }
    // Claude Code's background service idle-exited: every stop and rm fails until a claude --bg starts it
    if (id.startsWith('retired')) { console.error(`couldn't confirm ${id} was stopped — the background service may be restarting. Try again in a moment.`); process.exitCode = 1; }
  } else process.exitCode = 2;
}
// Preloaded with --require: records every execFileSync call (command, first args, timeout) and
// answers every execFile call (desktop notifications) without running anything.
function execSpyPreload() {
  const cp = require('node:child_process');
  const fs = require('node:fs');
  const log = (rec) => fs.appendFileSync(process.env.TURBO_SPY_LOG, JSON.stringify(rec) + '\n');
  const sync = cp.execFileSync;
  cp.execFileSync = function (cmd, args, opts) {
    log({ cmd, args: (args || []).slice(0, 3), timeout: opts && opts.timeout !== undefined ? opts.timeout : null });
    return sync.apply(this, arguments);
  };
  cp.execFile = function (cmd, args, opts, cb) {
    const done = [opts, cb].find((f) => typeof f === 'function');
    log({ execFile: cmd, args, title: (opts && opts.env && opts.env.TURBO_NOTIFY_TITLE) || null });
    process.nextTick(() => done(null, '', ''));
    return null;
  };
  require('node:module').syncBuiltinESMExports();
}
function execSpy(dir) {
  const preload = path.join(dir, 'exec-spy.cjs');
  const log = path.join(dir, 'exec-spy.jsonl');
  fs.writeFileSync(preload, `(${execSpyPreload})();\n`);
  return { nodeArgs: ['--require', preload], env: { TURBO_SPY_LOG: log }, calls: () => readLines(log) };
}
// Preloaded with --require: the process table lib/daemon-probe.mjs reads (Win32_Process through PowerShell, or ps) is
// this process alone, so a test of the background-service probe never depends on WMI or ps of the machine.
function processTablePreload() {
  const cp = require('node:child_process');
  const sync = cp.execFileSync;
  cp.execFileSync = function (cmd, args) {
    const a = (args || []).join(' ');
    if ((/powershell/i.test(cmd) && /Win32_Process/.test(a) && /CommandLine/.test(a)) || (cmd === 'ps' && /pid=,args=/.test(a))) return `${process.pid} node turbo-run.mjs\n`;
    return sync.apply(this, arguments);
  };
  require('node:module').syncBuiltinESMExports();
}
function processTableFake(dir) {
  const preload = path.join(dir, 'process-table.cjs');
  fs.writeFileSync(preload, `(${processTablePreload})();\n`);
  return ['--require', preload];
}
function fakeGsd() {
  const fs = require('fs');
  const path = require('path');
  const args = process.argv.slice(2);
  fs.appendFileSync(path.join(__dirname, 'gsd-argv.jsonl'), JSON.stringify(args) + '\n');
  const b = JSON.parse(fs.readFileSync(path.join(__dirname, 'behavior.json'), 'utf8'));
  if (args[0] === 'config-get' && args[1] === 'context_window') {
    // absent unless set: the --default value, else GSD's schema default
    const d = args.indexOf('--default');
    process.stdout.write(b.contextWindow ?? (d >= 0 ? args[d + 1] : '200000'));
  } else if (args[0] === 'config-get') {
    process.stdout.write(b.configGet.out);
    if (b.configGet.exit) { console.error('config-get broke'); process.exitCode = b.configGet.exit; }
  } else if (args[0] === 'init' && args[1] === 'manager') process.stdout.write(JSON.stringify({ milestone_version: 'v1', phases: b.phases }));
  else if (args[0] === 'loop' && args[1] === 'render-hooks') process.stdout.write(JSON.stringify({ point: args[2], activeHooks: [] }));
  else if (args[0] !== 'config-set') process.exitCode = 2;
}

// A project whose claude (PATH) and gsd-core (.claude/gsd-core in the project) are local fakes:
// nothing reaches a real claude or GSD install.
function fakeProject({
  phases = [{ number: '1', name: 'one', phase_complete: true }],
  configGet = { out: '', exit: 0 },
  contextWindow, // GSD's context_window in .planning/config.json (a string), absent by default
  claudeVersion = '2.1.291',
  config = { notify: { desktop: false, telegram: false } },
  agents = [],
} = {}) {
  const root = tmpDir('cli');
  // outside the project: turbo takes no claude from inside it
  const bin = path.join(tmpDir('cli-bin'), 'fake-bin');
  const core = path.join(root, '.claude', 'gsd-core');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(core, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(root, '.planning', 'turbo'), { recursive: true });
  // Stage 4 L1: v0.3's tests run one lane in this checkout; a test that wants slots says lanes.mode itself
  // v0.6: the build path is on by default; these tests run lane sessions, so build.enabled is false unless a test says it
  if (config) fs.writeFileSync(path.join(root, '.planning', 'turbo', 'config.json'), JSON.stringify({ build: { enabled: false }, ...(config.lanes ? config : { ...config, lanes: { mode: 'checkout' } }) }));
  fs.writeFileSync(path.join(core, 'VERSION'), '1.16.0');
  fs.writeFileSync(path.join(core, 'bin', 'gsd-tools.cjs'), `(${fakeGsd})();\n`);
  fs.writeFileSync(path.join(core, 'bin', 'behavior.json'), JSON.stringify({ configGet, contextWindow, phases }));
  const setClaude = (patch) => fs.writeFileSync(path.join(bin, 'behavior.json'), JSON.stringify({ version: claudeVersion, agents, ...patch }));
  setClaude({});
  fs.writeFileSync(path.join(bin, 'claude-fake.cjs'), `(${fakeClaude})();\n`);
  // win32: an npm-style shim that resolveBin maps to node + claude-fake.cjs (never run by cmd.exe)
  fs.writeFileSync(path.join(bin, 'claude.cmd'), '@"%dp0%\\claude-fake.cjs" %*\r\n');
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node\n(${fakeClaude})();\n`, { mode: 0o755 });
  // stage 2: doctor reports full mode only with the turbo-phase skill and the turbo-uat agent installed
  const home = path.join(root, 'claude-home');
  fs.mkdirSync(path.join(home, 'skills', 'turbo-phase'), { recursive: true });
  fs.writeFileSync(path.join(home, 'skills', 'turbo-phase', 'SKILL.md'), 'x');
  fs.mkdirSync(path.join(home, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(home, 'agents', 'turbo-uat.md'), 'x');
  const env = { ...process.env, TURBO_LANE: '', TURBO_ATTEND_SETTLE_MS: '0', [PATH_KEY]: `${bin}${path.delimiter}${process.env[PATH_KEY]}`, CLAUDE_CONFIG_DIR: path.join(root, 'claude-home') };
  yes(root);
  return {
    root,
    bin,
    env,
    setClaude,
    gsdCalls: () => readLines(path.join(core, 'bin', 'gsd-argv.jsonl')),
    claudeCalls: () => readLines(path.join(bin, 'claude-argv.jsonl')),
  };
}

function sleeper(t) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => { try { child.kill(); } catch { /* gone */ } });
  return child;
}
const exited = (child, ms = 8000) => new Promise((resolve) => {
  if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
  const timer = setTimeout(() => resolve(false), ms);
  child.once('exit', () => { clearTimeout(timer); resolve(true); });
});
// A daemon run in the background; killed after the test.
function spawnCli(t, args, p, { nodeArgs = [], env = {}, cli = CLI } = {}) {
  const child = spawn(process.execPath, [...nodeArgs, cli, ...args], { cwd: p.root, env: { ...p.env, ...env }, stdio: 'ignore', windowsHide: true });
  t.after(() => { try { child.kill(); } catch { /* gone */ } });
  return child;
}
const logOf = (root) => { try { return fs.readFileSync(path.join(root, '.planning', 'turbo', 'logs', 'supervisor.log'), 'utf8'); } catch { return ''; } };
async function waitFor(fn, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    const v = fn();
    if (v) return v;
  }
  return null;
}

test('lane-status writes the run file from inside the project', () => {
  const root = tmpDir('cli');
  fs.mkdirSync(path.join(root, '.planning', 'phases'), { recursive: true });
  run(['lane-status', '4', 'needs-owner', '--reason', 'owner sign-off'], path.join(root, '.planning', 'phases'));
  const rec = JSON.parse(fs.readFileSync(path.join(root, '.planning', 'turbo', 'run', 'p4.json'), 'utf8'));
  assert.equal(rec.status, 'needs-owner');
  assert.equal(rec.reason, 'owner sign-off');
});

// The session may still run when it records done (Claude Code scratch files, GSD hook files): only the
// supervisor removes the temp directory, once it has removed the session.
test('lane-status N done records done and removes nothing', () => {
  const root = plainProject();
  const tmp = path.join(runDirOf(root), 'tmp', 'p3');
  fs.mkdirSync(tmp, { recursive: true });
  fs.writeFileSync(path.join(tmp, 'scratch.txt'), 'x');
  assert.match(run(['lane-status', '03', 'done', '--reason', 'closed'], root, { ...process.env, TURBO_LANE: '1', TURBO_BUILD_LANE: '' }), /^lane 3: done\r?\n$/);
  assert.ok(fs.existsSync(path.join(tmp, 'scratch.txt')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(runDirOf(root), 'p3.json'), 'utf8')).status, 'done');
  assert.ok(!fs.existsSync(path.join(root, '.planning', 'turbo', 'logs', 'supervisor.log')), 'a lane\'s own record leaves no by-hand line');
});

// v0.8.1 (live run 2026-11-13): a phase closed by hand with GSD's own commands left no trace in turbo's log
test('lane-status N done by hand (outside a lane) says the phase was closed outside turbo and logs it', () => {
  const root = plainProject();
  const out = run(['lane-status', '03', 'done', '--reason', 'closed by hand\nafter the live half'], root, { ...process.env, TURBO_LANE: '', TURBO_BUILD_LANE: '' });
  assert.match(out, /^lane 3: done \(closed outside turbo: the supervisor frees its lane at its next check, once GSD marks the phase complete\)\r?\n$/);
  const log = fs.readFileSync(path.join(root, '.planning', 'turbo', 'logs', 'supervisor.log'), 'utf8');
  assert.match(log, /^\d{4}-\d{2}-\d{2}T[\d:.]+Z phase 3: its lane record was set to done by hand, outside turbo \(closed by hand after the live half\)\n$/);
});

// Seen live 2026-12-02: lane-status 38.3 done rewrote the lane record of a phase closed outside turbo, but its slot kept
// the job active for good, and the next phases waited for a slot.
test('lane-status N done by hand releases the slot of the phase, unless a lane of the supervisor still holds it', () => {
  const p = mainProject();
  const t = slotFixture(p.root);
  p.write('.planning/turbo/config.json', `${JSON.stringify({ max_lanes: 2, lanes: { dir: t.dir }, notify: { desktop: false, telegram: false } })}\n`);
  p.git('commit', '-q', '-am', 'config');
  setupSlots(p.root, t.config, t.deps);
  for (const [k, phase] of [[1, '3'], [2, '4']]) prepareSlot(p.root, k, { kind: 'phase', phase }, t.deps);
  const s = (k) => slotPath(p.root, t.config, k);
  // phase 4's lane is the supervisor's: it releases the slot itself once the lane's turn has ended
  writeSup(p.root, { lanesMode: 'slots', finished: false, halted: false, lanes: { 4: { key: '4', job: 'phase', phase: '4', slot: 2, slotPath: s(2), branch: 'turbo/p4', sessionId: 'abc' } } });
  const env = { ...ISOLATED, TURBO_LANE: '', TURBO_BUILD_LANE: '' };
  assert.match(run(['lane-status', '3', 'done'], p.root, env), /^lane 3: done \(closed outside turbo; slot 1 released, outcome merged\)\r?\n$/);
  assert.deepEqual([readSlotRecord(s(1)).job.state, readSlotRecord(s(1)).job.outcome], ['done', 'merged']);
  assert.match(fs.readFileSync(path.join(p.root, '.planning', 'turbo', 'logs', 'supervisor.log'), 'utf8'), /phase 3: slot 1 released \(merged\): closed outside turbo\n$/);
  assert.match(run(['lane-status', '4', 'done'], p.root, env), /^lane 4: done \(closed outside turbo: the supervisor frees its lane at its next check, once GSD marks the phase complete\)\r?\n$/);
  assert.equal(readSlotRecord(s(2)).job.state, 'active');
  // a lane's own done record releases nothing: its session may still run in the slot
  writeSup(p.root, { lanesMode: 'slots', finished: false, halted: false, lanes: {} });
  assert.match(run(['lane-status', '4', 'done'], p.root, { ...env, TURBO_LANE: '1' }), /^lane 4: done\r?\n$/);
  assert.equal(readSlotRecord(s(2)).job.state, 'active');
});

test('lane-status rejects an unknown status with a non-zero exit', () => {
  const root = tmpDir('cli');
  fs.mkdirSync(path.join(root, '.planning'));
  assert.throws(() => run(['lane-status', '4', 'bogus'], root));
});

test('status without a supervisor prints not running', () => {
  const root = tmpDir('cli');
  fs.mkdirSync(path.join(root, '.planning'));
  assert.match(run(['status'], root), /not running/i);
});

// #24: a reader that stops early (status | head, grep -m, a pager quit) closes the pipe; any command then ends
// quietly with exit 0, never with an EPIPE stack trace
test('a closed stdout pipe ends a command quietly with exit 0, not an EPIPE stack', async () => {
  const root = plainProject();
  for (const args of [['status'], ['context']]) {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: root, env: NOT_LANE, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    child.stdout.destroy(); // the reader is gone before the command writes its first line
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 0, `${args.join(' ')}: ${stderr}`);
    assert.doesNotMatch(stderr, /EPIPE|EOF|\bat .+:\d+:\d+/, args.join(' '));
  }
});

test('unknown command exits non-zero with usage', () => {
  const root = tmpDir('cli');
  fs.mkdirSync(path.join(root, '.planning'));
  assert.throws(() => run(['frobnicate'], root), /usage/i);
});

test('a corrupt turbo config is a one-line error with exit 1, never a stack trace', () => {
  const root = tmpDir('cli');
  fs.mkdirSync(path.join(root, '.planning', 'turbo'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'turbo', 'config.json'), '{\n  "lang": \n}\n');
  for (const cmd of ['status', 'notify']) {
    assert.throws(() => run([cmd], root), (err) => {
      assert.equal(err.status, 1, cmd);
      assert.match(err.stderr, /invalid turbo config/, cmd);
      assert.equal(err.stderr.trim().split(/\r?\n/).length, 1, `${cmd}: ${err.stderr}`);
      assert.doesNotMatch(err.stderr, /\bat .+:\d+:\d+/, cmd);
      return true;
    });
  }
});

test('test-changed with a corrupt turbo config is a one-line error with exit 1', async () => {
  const root = tmpDir('cli');
  fs.mkdirSync(path.join(root, '.planning', 'turbo'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'turbo', 'config.json'), '{\n  "test": \n}\n');
  const r = await runAsync(['test-changed'], root);
  assert.equal(r.code, 1);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /invalid turbo config/);
  assert.equal(r.stderr.trim().split(/\r?\n/).length, 1, r.stderr);
  assert.doesNotMatch(r.stderr, /\bat .+:\d+:\d+/);
});

test('test-changed prints one [turbo-test] line and exits with the test command code', async () => {
  const root = tmpDir('cli'); // not a git repository: always the full command
  fs.mkdirSync(path.join(root, '.planning', 'turbo'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'turbo', 'config.json'), JSON.stringify({ test: { full: 'node -e "process.exit(3)"' } }));
  const r = await runAsync(['test-changed'], root);
  assert.equal(r.code, 3);
  assert.equal(r.stdout, '[turbo-test] full: not a git repository\n');
  assert.equal(r.stderr, '');
});

test('status shows failingSince in text and json output', () => {
  const root = tmpDir('cli');
  const run1 = path.join(root, '.planning', 'turbo', 'run');
  fs.mkdirSync(run1, { recursive: true });
  const since = '2026-01-01T00:00:00.000Z';
  fs.writeFileSync(path.join(run1, 'supervisor.json'), JSON.stringify({ lane: null, finished: false, halted: false, failingSince: since }));
  assert.match(run(['status'], root), new RegExp(`failing since ${since.replace(/\./g, '\\.')}`));
  const json = JSON.parse(run(['status', '--json'], root));
  assert.equal(json.running, false);
  assert.equal(json.failingSince, since);
});

test('a daemon counts as running only with a valid existing pid and a recent heartbeat', () => {
  const root = plainProject();
  const cases = [
    [{ pid: process.pid, updatedAt: ago(0) }, true],
    [{ pid: process.pid, updatedAt: ago(30) }, false],
    [{ pid: process.pid }, false],
    [{ pid: -1, updatedAt: ago(0) }, false],
    [{ pid: 0, updatedAt: ago(0) }, false],
    [{ pid: String(process.pid), updatedAt: ago(0) }, false],
    [{ pid: DEAD_PID, updatedAt: ago(0) }, false],
  ];
  for (const [sup, want] of cases) {
    writeSup(root, sup);
    assert.equal(JSON.parse(run(['status', '--json'], root)).running, want, JSON.stringify(sup));
  }
});

test('the heartbeat window is max(10 min, 5 x poll_seconds) with poll_seconds clamped', () => {
  const root = plainProject();
  const cfg = path.join(root, '.planning', 'turbo', 'config.json');
  writeSup(root, { pid: process.pid, updatedAt: ago(20) });
  fs.writeFileSync(cfg, JSON.stringify({ poll_seconds: 600 }));
  assert.equal(JSON.parse(run(['status', '--json'], root, LONG_UP)).running, true);
  fs.writeFileSync(cfg, JSON.stringify({ poll_seconds: 'often' }));
  assert.equal(JSON.parse(run(['status', '--json'], root, LONG_UP)).running, false);
});

test('a heartbeat from before the machine started is a dead daemon\'s, even inside the window and with its pid taken by another process (review I1)', () => {
  const root = plainProject();
  writeSup(root, { pid: process.pid, updatedAt: ago(5) });
  assert.equal(JSON.parse(run(['status', '--json'], root, { ...process.env, TURBO_UPTIME_SECONDS: '60' })).running, false);
  assert.equal(JSON.parse(run(['status', '--json'], root, LONG_UP)).running, true);
});

test('a pid the OS refuses to signal (EPERM) still counts as an existing process', () => {
  const root = plainProject();
  writeSup(root, { pid: process.platform === 'win32' ? 4 : 1, updatedAt: ago(0) });
  assert.equal(JSON.parse(run(['status', '--json'], root)).running, true);
});

test('heartbeat window: poll capped at 3600 s, the daemon\'s own poll counts, a heartbeat from the future is stale', () => {
  const root = plainProject();
  const cfg = path.join(root, '.planning', 'turbo', 'config.json');
  const running = () => JSON.parse(run(['status', '--json'], root, LONG_UP)).running;
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  for (const poll of ['1e999', '99999999']) {
    fs.writeFileSync(cfg, `{"poll_seconds": ${poll}}`);
    writeSup(root, { pid: process.pid, updatedAt: ago(6 * 60) });
    assert.equal(running(), false, `poll ${poll}, 6 h old`);
    writeSup(root, { pid: process.pid, updatedAt: ago(4 * 60) });
    assert.equal(running(), true, `poll ${poll}, 4 h old`);
  }
  fs.rmSync(cfg);
  writeSup(root, { pid: process.pid, updatedAt: ago(20), poll_seconds: 600 });
  assert.equal(running(), true, 'running daemon polls every 600 s');
  writeSup(root, { pid: process.pid, updatedAt: ago(-30) });
  assert.equal(running(), false, '30 min in the future');
  writeSup(root, { pid: process.pid, updatedAt: ago(-1) });
  assert.equal(running(), true, '1 min clock skew');
});

test('stop kills a live daemon, clears its pid and stops the lane session', async (t) => {
  const p = fakeProject();
  const child = sleeper(t);
  writeSup(p.root, { pid: child.pid, updatedAt: ago(0), lane: { phase: '4', sessionId: 'abc123' } });
  const r = await runAsync(['stop'], p.root, p.env);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(await exited(child), 'daemon process still alive');
  assert.equal(readSup(p.root).pid, null);
  assert.deepEqual(p.claudeCalls().filter((a) => a[0] === 'stop'), [['stop', 'abc123']]);
});

test('stop never kills a pid without a recent heartbeat, and clears it', async (t) => {
  const p = fakeProject();
  const child = sleeper(t);
  writeSup(p.root, { pid: child.pid, updatedAt: ago(30) });
  const r = await runAsync(['stop'], p.root, p.env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /not killed/);
  assert.equal(await exited(child, 300), false);
  assert.ok(pidExists(child.pid));
  assert.equal(readSup(p.root).pid, null);
  assert.equal(readJsonFile(lockOf(p.root)).pid, null, 'the lock ends the lease of a daemon that only looks dead');
});

test('stop counts a lane session as stopped only when claude no longer lists it alive', async () => {
  const p = fakeProject();
  const stopWith = (id, agents) => {
    p.setClaude({ agents });
    writeSup(p.root, { pid: null, lane: { phase: '4', sessionId: id } });
    return runAsync(['stop'], p.root, p.env);
  };
  let r = await stopWith('gone1', []);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /stopped/);
  r = await stopWith('stuck2', [{ id: 'stuck2', name: 'x', cwd: p.root, state: 'done' }]);
  assert.equal(r.code, 0, `ended session: ${r.stderr}`);
  r = await stopWith('stuck1', [{ id: 'stuck1', name: 'x', cwd: p.root, state: 'working' }]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /^warn: lane session stuck1 not stopped: .*permission denied/m);
  // an error text that only looks like "already gone" proves nothing while the session is listed alive
  r = await stopWith('lost1', [{ id: 'lost1', name: 'x', cwd: p.root, state: 'working' }]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /^warn: lane session lost1 not stopped: .*not found/m);
});

test('stop counts a job the idle-exited background service no longer runs (listed blocked, no pid) as stopped, with no kick', async () => {
  const p = fakeProject();
  p.setClaude({ agents: [{ id: 'retired1', name: 'x', cwd: p.root, state: 'blocked' }] });
  writeSup(p.root, { pid: null, lane: { phase: '4', sessionId: 'retired1' } });
  const r = await runAsync(['stop'], p.root, p.env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /stopped/);
  assert.ok(!p.claudeCalls().some((a) => a[0] === '--bg'), 'no kick for a job that is not running');
});

// journal 2026-10-14 15:34Z: claude stop failed «… the background service may be restarting» at every retry while claude
// agents still listed the lane alive (a stale record); no service of this config directory (the test's own, which no
// Claude Code ever ran) and no process carried the session. The probe runs on the real files (no control pipe or socket
// of CLAUDE_CONFIG_DIR) and a process table of turbo-run alone (processTableFake).
test('stop counts a lane session listed alive as stopped when no background service of this config directory runs and no process carries it, and says so in one line', async () => {
  const p = fakeProject();
  p.setClaude({ agents: [{ id: 'retired2', name: 'x', cwd: p.root, state: 'blocked', pid: DEAD_PID }] });
  writeSup(p.root, { pid: null, lane: { phase: '4', sessionId: 'retired2' } });
  const r = await runAsync(['stop'], p.root, p.env, processTableFake(p.root));
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^Claude Code's background service is not running and no process carries lane session retired2: counted as stopped$/m);
  assert.match(r.stdout, /^stopped$/m);
  assert.doesNotMatch(r.stderr, /not stopped/);
  assert.ok(!p.claudeCalls().some((a) => a[0] === '--bg'), 'no kick to stop a session nothing runs');
});

test('stop also stops alive lane sessions of this project that supervisor.json never recorded', async () => {
  const p = fakeProject();
  const lane = (phase) => laneSessionName(p.root, phase);
  p.setClaude({ agents: [
    { id: 'late01', name: lane('5'), cwd: p.root, state: 'working' },
    { id: 'late02', name: lane('6'), cwd: p.root, state: 'blocked' },
    { id: 'done01', name: lane('3'), cwd: p.root, state: 'done' },
    { id: 'other1', name: lane('5'), cwd: path.join(p.root, 'elsewhere'), state: 'working' },
    { id: 'user01', name: 'my-own-session', cwd: p.root, state: 'working' },
  ] });
  writeSup(p.root, { pid: null, lane: { phase: '4', sessionId: 'abc123' } });
  let r = await runAsync(['stop'], p.root, p.env);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(p.claudeCalls().some((a) => a[0] === 'agents' && a.includes('--json') && a.includes('--all')));
  assert.deepEqual(p.claudeCalls().filter((a) => a[0] === 'stop').map((a) => a[1]).sort(), ['abc123', 'late01', 'late02']);

  // the scan cannot run: the recorded lane is still stopped, and stop says what it could not check
  p.setClaude({ agentsFail: true });
  writeSup(p.root, { pid: null, lane: { phase: '4', sessionId: 'abc999' } });
  r = await runAsync(['stop'], p.root, p.env);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /cannot list/);
  assert.ok(p.claudeCalls().some((a) => a[0] === 'stop' && a[1] === 'abc999'));
});

test('daemon replaces a dead lock, runs to the end, then clears its pid and lock', async () => {
  const p = fakeProject();
  writeLock(p.root, { pid: DEAD_PID, at: ago(0) });
  const r = await runAsync(['daemon'], p.root, p.env);
  assert.equal(r.code, 0, r.stderr);
  const sup = readSup(p.root);
  assert.equal(sup.finished, true);
  assert.equal(sup.pid, null);
  assert.equal(sup.poll_seconds, 20, 'the daemon records its own poll for the heartbeat window');
  assert.equal(fs.existsSync(lockOf(p.root)), false);
  assert.ok(p.claudeCalls().some((a) => a[0] === 'agents'));
});

// #01123 (seen live 2026-12-17): a hard restart left daemon.lock, written 90 s before it, at its size and all zero bytes
test('a daemon.lock a hard restart left all zero bytes is a stale lock: the daemon replaces it and runs', async () => {
  const p = fakeProject();
  fs.mkdirSync(path.dirname(lockOf(p.root)), { recursive: true });
  fs.writeFileSync(lockOf(p.root), Buffer.alloc(52));
  const before = new Date(Date.now() - 2 * 60000);
  fs.utimesSync(lockOf(p.root), before, before);
  const r = await runAsync(['daemon'], p.root, p.env);
  assert.equal(r.code, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /already running/);
  assert.equal(readSup(p.root).finished, true);
  assert.equal(fs.existsSync(lockOf(p.root)), false);
});

test('daemon.lock alone decides the lease: a foreign lock or {pid: null} ends it, a foreign supervisor.json or read errors do not', async (t) => {
  const mk = () => fakeProject({ phases: [{ number: '4', name: 'four', phase_complete: false }], config: { notify: { desktop: false, telegram: false }, poll_seconds: 5, lean: { enabled: false } } });
  const [a, b, c, d, e] = [mk(), mk(), mk(), mk(), mk()];
  const other = sleeper(t).pid; // the daemon that took over after this one looked dead
  const supFile = (p) => path.join(runDirOf(p.root), 'supervisor.json');
  // Each change is written as soon as that daemon's own first tick is seen, a whole poll before its
  // lease check: waiting for all daemons first let a fast one tick again and overwrite the change.
  // lean off and a 20 s wait (Windows CI flake): lean's ten gsd-tools spawns in the first tick of five daemons at once
  // took more than 10 s under a loaded runner; the lease is what these tests check.
  const setUp = async (p, change) => {
    const ch = spawnCli(t, ['daemon'], p);
    const s = await waitFor(() => { const v = readSup(p.root); return v?.pid === ch.pid && v.lane ? v : null; }, 20000);
    assert.ok(s, logOf(p.root));
    const at = new Date().toISOString();
    change(s, at);
    return { ch, at };
  };
  const [ra, rb, rc, rd, re] = await Promise.all([
    setUp(a, (s, at) => writeSup(a.root, { ...s, pid: other, updatedAt: at })), // a: only supervisor.json names another pid
    setUp(b, (s, at) => writeLock(b.root, { pid: other, at })), // b: the lock names another pid
    setUp(c, (s, at) => { fs.writeFileSync(supFile(c), '{ not json'); writeLock(c.root, { pid: other, at }); }), // c: state unreadable, lock taken over
    setUp(d, () => { fs.writeFileSync(supFile(d), '{ not json'); fs.rmSync(lockOf(d.root)); }), // d: read errors only
    setUp(e, (s, at) => writeLock(e.root, { pid: null, at })), // e: stop cleared the lock (stale heartbeat)
  ]);
  const [eb, ec, ee] = await Promise.all([exited(rb.ch, 12000), exited(rc.ch, 12000), exited(re.ch, 12000)]);
  assert.ok(eb, `daemon b still running: ${logOf(b.root)}`);
  assert.ok(ec, `daemon c still running: ${logOf(c.root)}`);
  assert.ok(ee, `daemon e still running: ${logOf(e.root)}`);
  assert.equal(readJsonFile(lockOf(b.root)).pid, other, 'the new owner\'s lock is left alone');
  assert.equal(fs.readFileSync(supFile(c), 'utf8'), '{ not json', 'no write after the lease is lost to another owner');
  assert.equal(readSup(e.root).pid, null, 'a daemon whose lock stop cleared leaves no pid behind');
  for (const p of [b, c, e]) assert.match(logOf(p.root), /lease lost/);
  // a and d keep running and write their own state again on their next tick
  for (const [p, r] of [[a, ra], [d, rd]]) {
    const again = await waitFor(() => { const s = readSup(p.root); return s?.pid === r.ch.pid && Date.parse(s.updatedAt) > Date.parse(r.at) ? s : null; }, 12000);
    assert.ok(again, logOf(p.root));
    assert.equal(r.ch.exitCode, null, 'still running');
    assert.doesNotMatch(logOf(p.root), /lease lost/);
  }
});

test('stop with a stale heartbeat clears the lock too; a daemon that only looked dead ends its lease and leaves no pid', async (t) => {
  const p = fakeProject({ phases: [{ number: '4', name: 'four', phase_complete: false }], config: { notify: { desktop: false, telegram: false }, poll_seconds: 5, lean: { enabled: false } } });
  const ch = spawnCli(t, ['daemon'], p);
  const s = await waitFor(() => { const v = readSup(p.root); return v?.pid === ch.pid && v.lane ? v : null; }, 20000);
  assert.ok(s, logOf(p.root));
  writeSup(p.root, { ...s, updatedAt: ago(30) }); // looks hibernated, right after its tick
  const r = await runAsync(['stop'], p.root, p.env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /not killed/);
  assert.equal(readJsonFile(lockOf(p.root)).pid, null, 'the lock no longer names the daemon');
  assert.ok(await exited(ch, 12000), `daemon still running: ${logOf(p.root)}`);
  assert.equal(readSup(p.root).pid, null);
  assert.match(logOf(p.root), /lease lost/);
});

// #14: the prep window tells this run's prep records from an earlier run's by the run's start (lib/prep.mjs runStartedAt)
test('#14: each daemon run records when it started in supervisor.json (runStartedAt), a new run a new time', async () => {
  const p = fakeProject();
  const before = Date.now();
  assert.equal((await runAsync(['daemon'], p.root, p.env)).code, 0);
  const first = readSup(p.root).runStartedAt;
  assert.ok(Date.parse(first) >= before - 1000, String(first));
  writeSup(p.root, { ...readSup(p.root), finished: false });
  assert.equal((await runAsync(['daemon'], p.root, p.env)).code, 0);
  assert.ok(Date.parse(readSup(p.root).runStartedAt) > Date.parse(first), 'the next daemon is a new run');
});

// #10: another project's turbo-run update replaced turbo under this project's running supervisor
test('#10: a running daemon is in the supervisor registry of its install, where another project\'s update finds it; stop and its own exit end that', async (t) => {
  const p = fakeProject({ phases: [{ number: '4', name: 'four', phase_complete: false }], config: { notify: { desktop: false, telegram: false }, poll_seconds: 5, lean: { enabled: false } } });
  const ch = spawnCli(t, ['daemon'], p);
  const s = await waitFor(() => { const v = readSup(p.root); return v?.pid === ch.pid && v.lane ? v : null; }, 20000);
  assert.ok(s, logOf(p.root));
  const registry = path.join(p.env.CLAUDE_CONFIG_DIR, 'turbo', 'supervisors');
  assert.deepEqual(liveSupervisors({ env: p.env }).map((e) => [dirKey(e.root), e.pid]), [[dirKey(p.root), ch.pid]]);
  const r = await runAsync(['stop'], p.root, p.env);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(await exited(ch, 12000), `daemon still running: ${logOf(p.root)}`);
  assert.deepEqual(liveSupervisors({ env: p.env }), [], 'a stopped supervisor never blocks an update');
  // a daemon that ends by itself takes its entry away
  const q = fakeProject();
  const done = await runAsync(['daemon'], q.root, q.env);
  assert.equal(done.code, 0, done.stderr);
  assert.equal(readSup(q.root).finished, true);
  assert.deepEqual(fs.readdirSync(path.join(q.env.CLAUDE_CONFIG_DIR, 'turbo', 'supervisors')), []);
  assert.ok(fs.existsSync(registry));
});

test('stop revokes the lock lease of a daemon that an unreadable supervisor.json no longer names', async (t) => {
  const p = fakeProject({ phases: [{ number: '4', name: 'four', phase_complete: false }], config: { notify: { desktop: false, telegram: false }, poll_seconds: 5, lean: { enabled: false } } });
  const ch = spawnCli(t, ['daemon'], p);
  const s = await waitFor(() => { const v = readSup(p.root); return v?.pid === ch.pid && v.lane ? v : null; }, 20000);
  assert.ok(s, logOf(p.root));
  fs.writeFileSync(path.join(runDirOf(p.root), 'supervisor.json'), '{ not json'); // right after its tick
  const r = await runAsync(['stop'], p.root, p.env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`daemon\\.lock names pid ${ch.pid}.*exits at its next check`));
  assert.equal(readJsonFile(lockOf(p.root)).pid, null);
  assert.ok(await exited(ch, 12000), `daemon still running: ${logOf(p.root)}`);
  assert.match(logOf(p.root), /lease lost/);
  assert.equal(readSup(p.root).pid, null, 'the daemon leaves no pid behind');
});

test('stop sweeps this project\'s alive lane sessions even when supervisor.json is missing or unreadable', async () => {
  const p = fakeProject();
  p.setClaude({ agents: [{ id: 'late01', name: laneSessionName(p.root, '5'), cwd: p.root, state: 'working' }] });
  let r = await runAsync(['stop'], p.root, p.env); // never started: no supervisor.json
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(p.claudeCalls().filter((x) => x[0] === 'stop').map((x) => x[1]), ['late01']);
  fs.mkdirSync(runDirOf(p.root), { recursive: true });
  fs.writeFileSync(path.join(runDirOf(p.root), 'supervisor.json'), '{ not json');
  r = await runAsync(['stop'], p.root, p.env);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(p.claudeCalls().filter((x) => x[0] === 'stop').map((x) => x[1]), ['late01', 'late01']);
});

test('status and stop name the GSD gates and docs commits a stopped phase left off, and never restore them (I4)', async () => {
  const p = fakeProject();
  const gatesDir = path.join(p.root, '.planning', 'turbo', 'gates');
  const docs = path.join(runDirOf(p.root), 'docs-p4.json');
  fs.mkdirSync(gatesDir, { recursive: true });
  fs.mkdirSync(runDirOf(p.root), { recursive: true });
  const state = JSON.stringify({ phase: '3', original: { 'workflow.code_review': true } });
  fs.writeFileSync(path.join(gatesDir, 'p3.json'), state);
  fs.writeFileSync(docs, JSON.stringify({ key: 'phase_commit_docs.4', original: '__turbo_absent__' }));
  const want = ['gates off: phase 3 (run: turbo-run gates restore 3)', 'docs commits off: phase 4 (run: turbo-run gates docs-restore 4)'];
  // never started, then with a supervisor record: both text views list the leftovers
  for (const sup of [null, { lane: null, finished: true, halted: false, pid: null }]) {
    if (sup) writeSup(p.root, sup);
    const text = run(['status'], p.root, p.env);
    for (const l of want) assert.ok(text.includes(`${l}\n`), text);
    assert.deepEqual(JSON.parse(run(['status', '--json'], p.root, p.env)).gatesOff, ['3']);
  }
  const r = await runAsync(['stop'], p.root, p.env);
  assert.equal(r.code, 0, r.stderr);
  for (const l of want) assert.ok(r.stdout.includes(`${l}\n`), r.stdout);
  assert.equal(fs.readFileSync(path.join(gatesDir, 'p3.json'), 'utf8'), state, 'never restored by status or stop');
  assert.ok(fs.existsSync(docs));
  // Stage 5 §4.10: status reads the phase list (init manager) for its closed-phases line; nothing else
  assert.deepEqual(p.gsdCalls().filter((a) => !(a[0] === 'init' && a[1] === 'manager')), [], 'no other gsd-tools call: nothing was restored');
  fs.rmSync(gatesDir, { recursive: true });
  fs.rmSync(docs);
  assert.doesNotMatch(run(['status'], p.root, p.env), /off: phase/);
  assert.deepEqual(JSON.parse(run(['status', '--json'], p.root, p.env)).gatesOff, []);
  assert.doesNotMatch((await runAsync(['stop'], p.root, p.env)).stdout, /off: phase/);
});

test('a daemon that dies on a fatal error notifies the owner', async () => {
  const p = fakeProject({ config: { notify: { desktop: true, telegram: false } } });
  fs.mkdirSync(path.join(runDirOf(p.root), 'supervisor.json'), { recursive: true }); // state cannot be written
  const spy = execSpy(p.root);
  const r = await runAsync(['daemon'], p.root, { ...p.env, ...spy.env }, spy.nodeArgs);
  assert.notEqual(r.code, 0);
  const notes = spy.calls().filter((c) => c.execFile);
  assert.ok(notes.some((c) => JSON.stringify(c).includes('The supervisor cannot go on')), JSON.stringify(notes));
  assert.match(logOf(p.root), /fatal/);
});

// a live run: a machine under load; start said the supervisor did not report, exit 1, and it ran a moment later
test('start waits for a daemon that takes its time to come up', async () => {
  const p = fakeProject({ phases: [] });
  const slow = path.join(tmpDir('slow'), 'slow.cjs');
  fs.writeFileSync(slow, "if (process.argv[2] === 'daemon') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 7000);\n");
  const r = await runAsync(['start'], p.root, { ...p.env, NODE_OPTIONS: `--require "${slow.replace(/\\/g, '/')}"` });
  assert.equal(r.code, 0, `${r.stdout}${r.stderr}`);
  assert.doesNotMatch(r.stderr, /did not report/);
  await runAsync(['stop'], p.root, p.env);
});

test('start fails with the log tail when the daemon exits at once', async (t) => {
  const p = fakeProject({ phases: [{ number: '4', name: 'four', phase_complete: false }] });
  const holder = sleeper(t); // a daemon that holds the lock but never wrote supervisor.json
  writeLock(p.root, { pid: holder.pid, at: ago(0) });
  const r = await runAsync(['start'], p.root, p.env);
  assert.equal(r.code, 1, r.stdout);
  assert.doesNotMatch(r.stdout, /started supervisor/);
  assert.match(r.stderr, /exited/);
  assert.match(r.stderr, new RegExp(`already running \\(pid ${holder.pid}\\)`));
});

test('lane prompts quote a CLI path that contains a single quote; git in the fingerprint has a timeout', async (t) => {
  const p = fakeProject({ phases: [{ number: '4', name: 'four', phase_complete: false }] });
  const copy = path.join(tmpDir('cli'), "it's here");
  for (const d of ['bin', 'lib', 'package.json']) fs.cpSync(path.resolve(d), path.join(copy, d), { recursive: true });
  const spy = execSpy(p.root);
  const child = spawnCli(t, ['daemon'], p, { nodeArgs: spy.nodeArgs, env: spy.env, cli: path.join(copy, 'bin', 'turbo-run.mjs') });
  const bg = await waitFor(() => p.claudeCalls().find((a) => a[0] === '--bg'), 10000);
  assert.ok(bg, logOf(p.root));
  child.kill();
  await exited(child);
  const system = bg[bg.indexOf('--append-system-prompt') + 1];
  const quoted = `node '${copy.replace(/\\/g, '/').replace(/'/g, `'\\''`)}/bin/turbo-run.mjs'`;
  assert.ok(system.includes(`${quoted} lane-status 4 done`), system);
  if (process.platform !== 'win32') {
    execFileSync('sh', ['-c', `${quoted} lane-status 4 paused-context --reason quoted`], { cwd: p.root, env: p.env, stdio: 'pipe' });
    assert.equal(readJsonFile(path.join(runDirOf(p.root), 'p4.json')).reason, 'quoted');
  }
  const git = spy.calls().filter((c) => c.cmd === 'git' && c.args[0] === 'rev-parse');
  assert.ok(git.length > 0, JSON.stringify(spy.calls()));
  assert.ok(git.every((c) => c.timeout === 30000), JSON.stringify(git));
});

test('daemon refuses while a live daemon holds the lock; a lock without heartbeat is stale', async (t) => {
  const p = fakeProject();
  const child = sleeper(t);
  writeLock(p.root, { pid: child.pid, at: ago(0) });
  let r = await runAsync(['daemon'], p.root, p.env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`already running \\(pid ${child.pid}\\)`));
  assert.equal(readSup(p.root), null);
  assert.deepEqual(p.claudeCalls(), []);
  assert.equal(readJsonFile(lockOf(p.root)).pid, child.pid);

  writeLock(p.root, { pid: child.pid, at: ago(30) });
  r = await runAsync(['daemon'], p.root, p.env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readSup(p.root).finished, true);
  assert.equal(fs.existsSync(lockOf(p.root)), false);
  assert.ok(pidExists(child.pid));
});

test('resume with a dead daemon pid clears the phase and arms a forced relaunch', async () => {
  const root = plainProject();
  writeSup(root, { pid: DEAD_PID, updatedAt: ago(0), halted: true, lane: { phase: '4', sessionId: 'abc', restarts: 3, notified: { owner: true } } });
  fs.writeFileSync(path.join(runDirOf(root), 'p4.json'), JSON.stringify({ phase: '4', status: 'failed' }));
  // the owner's resume gives the stopped step a fresh budget of bounded rounds; the steps done stay done
  fs.writeFileSync(path.join(runDirOf(root), 'phase-p4.json'), JSON.stringify({ phase: '4', done: ['freshness'], notes: {}, attempts: { fix: 4 }, updatedAt: ago(1) }));
  assert.match(run(['resume', '04'], root), /phase 4 cleared; run: turbo-run start/);
  const sup = readSup(root);
  assert.equal(sup.pid, null);
  assert.equal(sup.halted, false);
  assert.deepEqual(sup.lane, { phase: '4', sessionId: 'abc', restarts: 0, notified: {}, forceRelaunch: true });
  assert.equal(fs.existsSync(path.join(runDirOf(root), 'p4.json')), false);
  const progress = readJsonFile(path.join(runDirOf(root), 'phase-p4.json'));
  assert.deepEqual([progress.done, progress.attempts], [['freshness'], {}]);
});

test('resume clears the phase\'s owner request, and status shows the resumed lane as a pending relaunch, never the old session to watch', () => {
  const root = plainProject();
  writeSup(root, { pid: DEAD_PID, updatedAt: ago(0), halted: true, lane: { phase: '4', sessionId: 'old111', restarts: 1, launchedAt: ago(2880), mode: 'full', notified: {} } });
  const runDir = runDirOf(root);
  fs.writeFileSync(path.join(runDir, 'p4-owner.md'), '# Phase 4\n\nsign rows 7-10\n');
  fs.writeFileSync(path.join(runDir, 'p4-owner.notified'), JSON.stringify({ checklist: ['3. live check'] }));
  fs.writeFileSync(path.join(runDir, 'p5-owner.md'), '# Phase 5\n');
  assert.match(run(['status'], root), /owner request: \.planning\/turbo\/run\/p4-owner\.md/);
  assert.match(run(['resume', '4'], root), /phase 4 cleared/);
  assert.equal(fs.existsSync(path.join(runDir, 'p4-owner.md')), false, 'the resume answers the owner request');
  assert.ok(fs.existsSync(path.join(runDir, 'p4-owner.notified')), 'the checklist already sent is not sent again');
  assert.ok(fs.existsSync(path.join(runDir, 'p5-owner.md')), 'another phase\'s request stays');
  const text = run(['status'], root);
  assert.doesNotMatch(text, /p4-owner\.md/);
  assert.match(text, /owner request: \.planning\/turbo\/run\/p5-owner\.md/);
  // no supervisor runs after a plain resume: the line says how to go on
  assert.match(text, /^lane: phase 4 · relaunch pending \(resume\) · replaces session old111 once a supervisor runs: turbo-run start · mode full$/m);
  assert.doesNotMatch(text, /watch: claude attach old111/);
  assert.equal(JSON.parse(run(['status', '--json'], root)).lane.forceRelaunch, true);
  // a supervisor that runs (resume --start) replaces it at its next check
  writeSup(root, { ...readSup(root), pid: process.pid, updatedAt: ago(0) });
  assert.match(run(['status'], root), /^lane: phase 4 · relaunch pending \(resume\) · replaces session old111 at the supervisor's next check · mode full$/m);
});

test('resume with a stale heartbeat kills nothing and revokes the lock lease', async (t) => {
  const root = plainProject();
  const child = sleeper(t);
  writeSup(root, { pid: child.pid, updatedAt: ago(30), lane: { phase: '4', sessionId: 'abc' } });
  writeLock(root, { pid: child.pid, at: ago(30) });
  const r = await runAsync(['resume', '4'], root);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /not killed/);
  assert.equal(readJsonFile(lockOf(root)).pid, null, 'the lock no longer names the daemon');
  assert.ok(pidExists(child.pid));
  assert.equal(readSup(root).pid, null);
  assert.equal(readSup(root).lane.forceRelaunch, true);
});

test('resume stops a live daemon (waiting for the owner) but not the lane session', async (t) => {
  const p = fakeProject();
  const child = sleeper(t);
  writeSup(p.root, { pid: child.pid, updatedAt: ago(0), halted: false, lane: { phase: '4', sessionId: 'abc', restarts: 1, notified: { owner: true } } });
  const r = await runAsync(['resume', '4'], p.root, p.env);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(await exited(child), 'daemon process still alive');
  const sup = readSup(p.root);
  assert.equal(sup.pid, null);
  assert.equal(sup.lane.forceRelaunch, true);
  assert.deepEqual(p.claudeCalls(), []);
});

test('resume --start launches a daemon that relaunches the lane; stop ends it', async (t) => {
  const p = fakeProject({ phases: [{ number: '4', name: 'four', phase_complete: false }], config: { notify: { desktop: false, telegram: false }, poll_seconds: 5 } });
  t.after(() => { const pid = readSup(p.root)?.pid; if (pid) try { process.kill(pid); } catch { /* gone */ } });
  writeSup(p.root, { pid: null, halted: true, lane: { phase: '4', sessionId: 'old111', restarts: 3, notified: { owner: true }, launchedAt: ago(5), fingerprint: 'x' } });
  const r = await runAsync(['resume', '4', '--start'], p.root, p.env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /started supervisor pid \d+ \(mode full\)/);
  const sup = await waitFor(() => { const s = readSup(p.root); return s?.pid && s.lane?.sessionId === 'abcdef123456' ? s : null; }, 15000);
  assert.ok(sup, fs.readFileSync(path.join(p.root, '.planning', 'turbo', 'logs', 'supervisor.log'), 'utf8'));
  assert.equal(sup.lane.forceRelaunch, false);
  assert.ok(p.claudeCalls().some((a) => a[0] === 'rm' && a[1] === 'old111'));
  assert.ok(p.claudeCalls().some((a) => a[0] === '--bg'));
  const stop = await runAsync(['stop'], p.root, p.env);
  assert.equal(stop.code, 0, stop.stderr);
  assert.equal(readSup(p.root).pid, null);
  assert.equal(pidExists(sup.pid), false);
});

test('start passes doctor\'s full mode to the daemon: the lane runs the turbo-phase skill', async (t) => {
  const p = fakeProject({ phases: [{ number: '4', name: 'four', phase_complete: false }], config: { notify: { desktop: false, telegram: false }, poll_seconds: 5 } });
  t.after(() => { const pid = readSup(p.root)?.pid; if (pid) try { process.kill(pid); } catch { /* gone */ } });
  // started from the owner's own session: the lane never gets that session's ids
  const r = await runAsync(['start'], p.root, { ...p.env, CLAUDE_CODE_SESSION_ID: 'owner-session', CLAUDE_JOB_DIR: path.join(p.root, 'owner-job') });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /started supervisor pid \d+ \(mode full\)/);
  const bg = await waitFor(() => p.claudeCalls().find((a) => a[0] === '--bg'), 15000);
  assert.ok(bg, logOf(p.root));
  assert.deepEqual(readLines(path.join(p.bin, 'claude-env.jsonl')), [{ sid: null, job: null }]);
  assert.equal(bg.at(-1), 'Run the turbo-phase skill with arguments: 4');
  assert.match(bg[bg.indexOf('--append-system-prompt') + 1], /lane-status 4 done .*close step/);
  // the settings JSON crosses a real process boundary intact (on win32 too: the shim resolves to node, no cmd.exe)
  // never in the project's tree: this fixture's CLAUDE_CONFIG_DIR lies inside the project, so the system temp directory
  const tmp = path.join(os.tmpdir(), 'gsd-turbo', 'tmp', projectHash(p.root, 16), 'p4');
  const { hooks, ...settings } = JSON.parse(bg[bg.indexOf('--settings') + 1]);
  assert.deepEqual(settings, { worktree: { bgIsolation: 'none' }, env: { ...NO_BOT, TURBO_LANE: '1', TMP: tmp, TEMP: tmp, TMPDIR: tmp } });
  // smoke F2: the lane's write guard, over its checkout and its temp directory
  const [entry] = hooks.PreToolUse;
  assert.equal(entry.matcher, 'Write|Edit|MultiEdit|NotebookEdit');
  const command = entry.hooks[0].command;
  assert.ok(command.includes(GUARD_SCRIPT.replace(/\\/g, '/')), command);
  assert.deepEqual(decodeGuardArg(command.split(' ').at(-1)), { roots: [path.resolve(p.root), tmp], tmp });
  assert.ok(fs.statSync(tmp).isDirectory(), 'created before the launch');
  const sup = await waitFor(() => { const s = readSup(p.root); return s?.lane?.mode ? s : null; }, 15000);
  assert.equal(sup?.lane?.mode, 'full', logOf(p.root));
  const stop = await runAsync(['stop'], p.root, p.env);
  assert.equal(stop.code, 0, stop.stderr);
});

// v0.13.2: which processes of a run have the owner's Telegram bot token in their environment (a session had printed it)
test('start hands the bot token to the supervisor alone: not to GSD\'s tools, git or the lane\'s Claude Code', async (t) => {
  const p = fakeProject({ phases: [{ number: '4', name: 'four', phase_complete: false }], config: { notify: { desktop: false, telegram: false }, poll_seconds: 5 } });
  t.after(() => { const pid = readSup(p.root)?.pid; if (pid) try { process.kill(pid); } catch { /* gone */ } });
  const seen = path.join(p.root, 'seen.jsonl');
  const preload = path.join(p.root, 'seen.cjs');
  fs.writeFileSync(preload, `require('fs').appendFileSync(${JSON.stringify(seen)}, JSON.stringify({ argv: process.argv.slice(1, 4), token: Boolean(process.env.TURBO_TELEGRAM_TOKEN), chat: Boolean(process.env.TURBO_TELEGRAM_CHAT) }) + '\\n');\n`);
  const env = { ...p.env, TURBO_TELEGRAM_TOKEN: `${'123456789'}:${'A'.repeat(35)}`, TURBO_TELEGRAM_CHAT: '4242', NODE_OPTIONS: `--require "${preload.replace(/\\/g, '/')}"` };
  const r = await runAsync(['start'], p.root, env);
  assert.equal(r.code, 0, r.stderr);
  const bg = await waitFor(() => p.claudeCalls().find((a) => a[0] === '--bg'), 15000);
  assert.ok(bg, logOf(p.root));
  const stop = await runAsync(['stop'], p.root, p.env);
  assert.equal(stop.code, 0, stop.stderr);
  const runs = readLines(seen);
  const what = (x) => (/turbo-run\.mjs$/.test(x.argv[0] ?? '') ? x.argv[1] : 'other');
  assert.ok(runs.some((x) => what(x) === 'other'), JSON.stringify(runs));
  assert.deepEqual([...new Set(runs.filter((x) => x.token || x.chat).map(what))].sort(), ['daemon', 'start']);
});

test('start refuses conflicting or invalid range flags with exit 1 and starts nothing', async () => {
  const root = plainProject();
  const cases = [
    ['--only', '4', '--from', '3'], ['--only', '4', '--to', '5'], ['--all', '--from', '3'], ['--all', '--only', '4'],
    ['--from', '5', '--to', '3'], ['--from', '2B', '--to', '2.1'], ['--from'], ['--only', '../x'], ['--from', '--to', '5'],
  ];
  for (const args of cases) {
    const r = await runAsync(['start', ...args], root);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.stderr, /usage: turbo-run start \[--from <phase>\] \[--to <phase>\] \| start --only <phase> \| start --all/, args.join(' '));
  }
  assert.equal(readSup(root), null);
  assert.equal(fs.existsSync(path.join(root, '.planning', 'turbo', 'logs')), false, 'no daemon was spawned');
});

test('status shows the run\'s range, and a finished range is not a finished milestone; status --json carries it', () => {
  const root = plainProject();
  const cases = [[{ from: '4', to: '7' }, 'range: phases 4–7'], [{ from: '4', to: null }, 'range: phases 4–end'], [{ from: null, to: '7' }, 'range: phases start–7']];
  for (const [range, line] of cases) {
    writeSup(root, { lane: null, finished: false, halted: true, pid: null, range });
    const text = run(['status'], root);
    assert.ok(text.split(/\r?\n/).includes(line), text);
    assert.deepEqual(JSON.parse(run(['status', '--json'], root)).range, range);
  }
  writeSup(root, { lane: null, finished: true, halted: false, pid: null, range: { from: '4', to: '4' } });
  assert.match(run(['status'], root), /^supervisor: not running · range finished$/m);
  writeSup(root, { lane: null, finished: true, halted: false, pid: null });
  const text = run(['status'], root);
  assert.match(text, /^supervisor: not running · milestone finished$/m);
  assert.doesNotMatch(text, /range/);
});

test('start --only/--from/--all set, keep, drop and clear the range; a lane outside it is not resumed', async (t) => {
  // 3 is checked off in the roadmap but GSD reports its verification stale; 4 is complete
  const p = fakeProject({ phases: [
    { number: '3', name: 'three', phase_complete: false, roadmap_complete: true, implementation_complete: true, disk_status: 'executed', verification_status: 'stale' },
    { number: '4', name: 'four', phase_complete: true },
  ] });
  t.after(() => { const pid = readSup(p.root)?.pid; if (pid) try { process.kill(pid); } catch { /* gone */ } });
  const startRun = async (args) => {
    const r = await runAsync(['start', ...args], p.root, p.env);
    assert.equal(r.code, 0, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    const sup = await waitFor(() => { const s = readSup(p.root); return s?.finished && s.pid === null ? s : null; }, 15000);
    assert.ok(sup, `${args.join(' ')}: ${logOf(p.root)}`);
    return { stdout: r.stdout, sup };
  };
  // start prints its own range line before spawning, and only that one: a daemon that already finished
  // (a fast tick under load) makes start print the status too, without a second range line
  const rangeLines = (stdout) => stdout.split(/\r?\n/).filter((l) => l.startsWith('range:'));

  writeSup(p.root, { pid: null, finished: false, halted: true, lane: { phase: '3', sessionId: 'old333', restarts: 0, launchedAt: ago(5) } });
  let r = await startRun(['--only', '04']);
  assert.deepEqual(rangeLines(r.stdout), ['range: phases 4–4']);
  assert.deepEqual([r.sup.range, r.sup.lane], [{ from: '4', to: '4' }, null]);
  assert.match(logOf(p.root), /lane phase 3 is outside the range 4–4; not resumed \(session old333 kept\)/);
  assert.match(logOf(p.root), /phases 4–4 done/);
  assert.ok(!p.claudeCalls().some((a) => a[0] === 'stop' || a[0] === 'rm' || a[0] === '--bg'), JSON.stringify(p.claudeCalls()));

  r = await startRun([]); // the previous run finished: its range is dropped
  assert.deepEqual(rangeLines(r.stdout), []);
  assert.equal('range' in r.sup, false);
  assert.match(logOf(p.root), /milestone done/);

  writeSup(p.root, { pid: null, finished: false, halted: true, lane: null, range: { from: '4', to: null } });
  r = await startRun([]); // a halted run keeps it
  assert.deepEqual(rangeLines(r.stdout), ['range: phases 4–end (kept from the previous run)']);
  assert.deepEqual(r.sup.range, { from: '4', to: null });

  writeSup(p.root, { pid: null, finished: false, halted: true, lane: null, range: { from: '4', to: '4' } });
  r = await startRun(['--all']);
  assert.deepEqual(rangeLines(r.stdout), []);
  assert.equal('range' in r.sup, false);
  assert.equal(p.claudeCalls().filter((a) => a[0] === '--bg').length, 0, 'the closed phase 3 is never started');
});

test('start with range flags while a run is going exits 1 naming the running range and changes nothing; without flags it reports the run', async (t) => {
  const root = plainProject();
  const child = sleeper(t);
  for (const [range, label] of [[{ from: '4', to: '5' }, 'phases 4–5'], [undefined, 'the whole milestone']]) {
    const sup = { pid: child.pid, updatedAt: ago(0), finished: false, halted: false, lane: null, ...(range ? { range } : {}) };
    writeSup(root, sup);
    for (const args of [['--only', '7'], ['--from', '2'], ['--to', '9'], ['--all']]) {
      const r = await runAsync(['start', ...args], root);
      assert.equal(r.code, 1, args.join(' '));
      assert.ok(r.stderr.includes(`a run of ${label} is going (supervisor pid ${child.pid})`), r.stderr);
      assert.match(r.stderr, /run turbo-run stop first/);
    }
    assert.deepEqual(readSup(root), sup);
  }
  assert.ok(pidExists(child.pid));
  assert.equal(fs.existsSync(path.join(root, '.planning', 'turbo', 'logs')), false, 'no daemon was spawned');
  const r = await runAsync(['start'], root);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`^already running \\(pid ${child.pid}\\)`));
});

test('resume <N> --start with N outside the kept range exits 1 naming the range; nothing is stopped, removed or started', async (t) => {
  const root = plainProject();
  const child = sleeper(t);
  const progress = { phase: '7', done: ['freshness'], notes: {}, attempts: { fix: 2 }, updatedAt: ago(1) };
  for (const [pid, stopFirst] of [[null, false], [child.pid, true]]) {
    const sup = { pid, updatedAt: ago(0), finished: false, halted: pid === null, lane: { phase: '7', sessionId: 'abc', restarts: 2 }, range: { from: '4', to: '5' } };
    writeSup(root, sup);
    fs.writeFileSync(path.join(runDirOf(root), 'p7.json'), JSON.stringify({ phase: '7', status: 'failed' }));
    fs.writeFileSync(path.join(runDirOf(root), 'phase-p7.json'), JSON.stringify(progress));
    const r = await runAsync(['resume', '07', '--start'], root);
    assert.equal(r.code, 1, r.stdout);
    assert.ok(r.stderr.includes('phase 7 is outside the range 4–5'), r.stderr);
    for (const way of ['turbo-run start --only 7', '--from', '--all']) assert.ok(r.stderr.includes(way), way);
    assert.equal(r.stderr.includes('turbo-run stop, then'), stopFirst, r.stderr);
    assert.deepEqual(readSup(root), sup);
    assert.ok(fs.existsSync(path.join(runDirOf(root), 'p7.json')), 'the lane record stays');
    assert.deepEqual(readJsonFile(path.join(runDirOf(root), 'phase-p7.json')), progress, 'the attempts stay');
  }
  assert.ok(pidExists(child.pid), 'the running daemon was not stopped');
  assert.equal(fs.existsSync(path.join(root, '.planning', 'turbo', 'logs')), false, 'no daemon was spawned');
});

// Preloaded into start only: supervisor.json reads see no pid, so start never sees its daemon report and
// takes the path of a daemon that ran and exited before start confirmed it.
function hideSupervisorPid() {
  const fs = require('node:fs');
  const read = fs.readFileSync;
  fs.readFileSync = function (file, ...rest) {
    const out = read.call(this, file, ...rest);
    if (!String(file).endsWith('supervisor.json')) return out;
    try {
      const text = JSON.stringify({ ...JSON.parse(String(out)), pid: null });
      return typeof out === 'string' ? text : Buffer.from(text);
    } catch { return out; }
  };
}

test('start prints the range line once, also when the daemon finished before start confirmed it', async () => {
  const p = fakeProject({ phases: [{ number: '4', name: 'four', phase_complete: true }] });
  const preload = path.join(p.root, 'hide-pid.cjs');
  fs.writeFileSync(preload, `(${hideSupervisorPid})();\n`);
  const r = await runAsync(['start', '--only', '4'], p.root, p.env, ['--require', preload]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /ran and exited/);
  assert.deepEqual(r.stdout.split(/\r?\n/).filter((l) => l.startsWith('range:')), ['range: phases 4–4']);
  assert.match(r.stdout, /^supervisor: not running · range finished$/m);
});

// Preloaded into start only: its first TURBO_TEST_HIDE_READS reads of supervisor.json find nothing, so start
// spawns a daemon although another one already runs (the race of two starts).
function hideFirstSupervisorReads() {
  const fs = require('node:fs');
  const read = fs.readFileSync;
  let left = Number(process.env.TURBO_TEST_HIDE_READS) || 0;
  fs.readFileSync = function (file, ...rest) {
    if (String(file).endsWith('supervisor.json') && left > 0) {
      left--;
      throw Object.assign(new Error('ENOENT: hidden'), { code: 'ENOENT' });
    }
    return read.call(this, file, ...rest);
  };
}

test('start that loses the race to another start reports the winner and its range once; exit 1 only for a different requested range', async (t) => {
  const p = fakeProject({ phases: [{ number: '4', name: 'four', phase_complete: false }] });
  const winner = sleeper(t);
  const preload = path.join(p.root, 'hide-reads.cjs');
  fs.writeFileSync(preload, `(${hideFirstSupervisorReads})();\n`);
  const race = async (args, hide) => {
    writeSup(p.root, { pid: winner.pid, updatedAt: new Date().toISOString(), finished: false, halted: false, lane: null, range: { from: '4', to: '5' } });
    writeLock(p.root, { pid: winner.pid, at: new Date().toISOString() });
    return runAsync(['start', ...args], p.root, { ...p.env, TURBO_TEST_HIDE_READS: String(hide) }, ['--require', preload]);
  };
  const ranges = (r) => r.stdout.split(/\r?\n/).filter((l) => l.startsWith('range:'));
  // start's reads before its spawn: running(), doctor's supervisor-state check, running() again, the damaged-state check
  // (recovery), the kept range
  let r = await race(['--from', '4', '--to', '5'], 3);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`another start launched supervisor pid ${winner.pid} first \\(phases 4–5\\)`));
  assert.deepEqual(ranges(r), ['range: phases 4–5']);
  r = await race(['--only', '7'], 3);
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.deepEqual(ranges(r), ['range: phases 7–7']);
  assert.match(r.stderr, /the running range is phases 4–5, not phases 7–7: run turbo-run stop first/);
  assert.doesNotMatch(r.stderr, /nothing was changed/);
  r = await race([], 5);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(ranges(r), []);
  assert.match(r.stdout, /another start launched supervisor pid \d+ first \(phases 4–5\)/);
  assert.ok(pidExists(winner.pid));
});

test('start refuses an unsupported environment with exit 2 and the failed checks', async () => {
  const p = fakeProject({ claudeVersion: '2.1.100' });
  const r = await runAsync(['start'], p.root, p.env);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /FAIL claude-version 2\.1\.100/);
  assert.match(r.stderr, /mode unsupported/);
  assert.equal(readSup(p.root), null);
});

test('init keeps the previous test command verbatim as test.full and sets the turbo command', () => {
  const prev = 'pytest -k "not slow"';
  const p = fakeProject({ config: null, configGet: { out: prev, exit: 0 } });
  const spy = execSpy(p.root);
  run(['init'], p.root, { ...p.env, ...spy.env }, spy.nodeArgs);
  const cfg = readJsonFile(path.join(p.root, '.planning', 'turbo', 'config.json'));
  assert.equal(cfg.test.full, prev);
  const calls = p.gsdCalls();
  assert.deepEqual(calls[0], ['config-get', 'workflow.test_command', '--default', '', '--raw', '--cwd', p.root]);
  assert.deepEqual(calls[1], ['config-set', 'workflow.test_command', TURBO_TEST_CMD, '--cwd', p.root]);
  const gsd = spy.calls().filter((c) => /gsd-tools\.cjs$/.test(c.args[0] || ''));
  assert.deepEqual(gsd.slice(0, 4).map((c) => [c.args[1], c.args[2], c.timeout]), [['config-get', 'workflow.test_command', 30000], ['config-set', 'workflow.test_command', 30000], ['config-get', 'context_window', 30000], ['config-set', 'context_window', 30000]]);
  // then lean mode's keys (Stage 6 L1; pinned in test/cli-lean.test.mjs)
  const leanKeys = LEAN_KEYS.map(([k]) => k);
  for (const c of gsd.slice(4)) assert.ok(['config-get', 'config-set'].includes(c.args[1]) && leanKeys.includes(c.args[2]) && c.timeout === 30000, JSON.stringify(c.args.slice(1, 3)));
});

test('init sets workflow.test_command only where GSD itself would run npm test, or a full command is known', () => {
  const pkg = JSON.stringify({ scripts: { test: 'node --test' } });
  const cases = [
    ['no package.json', {}, false],
    ['package.json with a test script', { 'package.json': pkg }, true],
    ['package.json without a test script', { 'package.json': '{"scripts":{}}' }, false],
    ['Makefile with a test target', { 'package.json': pkg, Makefile: 'build:\n\ttrue\ntest:\n\ttrue\n' }, false],
    ['Makefile without a test target', { 'package.json': pkg, Makefile: 'build:\n\ttrue\n' }, true],
    ['Justfile', { 'package.json': pkg, Justfile: 'test:\n  true\n' }, false],
    ['justfile', { 'package.json': pkg, justfile: 'test:\n  true\n' }, false],
    ['xcodeproj at depth 2', { 'package.json': pkg, 'ios/App.xcodeproj/project.pbxproj': '' }, false],
    ['xcodeproj deeper than 2', { 'package.json': pkg, 'a/b/App.xcodeproj/project.pbxproj': '' }, true],
    ['xcodeproj inside node_modules', { 'package.json': pkg, 'node_modules/App.xcodeproj/project.pbxproj': '' }, true],
    ['explicit test.full', { '.planning/turbo/config.json': '{"test":{"full":"make check"}}' }, true],
    ['explicit test.full beside a Makefile test target', { Makefile: 'test:\n\ttrue\n', '.planning/turbo/config.json': '{"test":{"full":"make test"}}' }, true],
  ];
  for (const [name, files, set] of cases) {
    const p = fakeProject({ config: null });
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(p.root, rel)), { recursive: true });
      fs.writeFileSync(path.join(p.root, rel), text);
    }
    const stdout = run(['init'], p.root, p.env);
    assert.equal(p.gsdCalls().some((a) => a[0] === 'config-set' && a[1] === 'workflow.test_command'), set, `${name}: ${stdout}`);
    if (set) assert.match(stdout, /workflow\.test_command set/, name);
    else assert.match(stdout, /^targeted tests not enabled: set test\.full in \.planning\/turbo\/config\.json, then run init again$/m, name);
  }
});

test('init run again keeps test.full and re-sets the command when it is known, warns when it is not', () => {
  const p = fakeProject({ config: { test: { full: 'pytest -q' } }, configGet: { out: TURBO_TEST_CMD, exit: 0 } });
  let stdout = run(['init'], p.root, p.env);
  assert.doesNotMatch(stdout, /kept previous/);
  assert.equal(readJsonFile(path.join(p.root, '.planning', 'turbo', 'config.json')).test.full, 'pytest -q');
  assert.deepEqual(p.gsdCalls().filter((a) => a[0] === 'config-set' && a[1] === 'workflow.test_command').map((a) => a[2]), [TURBO_TEST_CMD]);

  const q = fakeProject({ config: { lang: 'en' }, configGet: { out: TURBO_TEST_CMD, exit: 0 } });
  stdout = run(['init'], q.root, q.env);
  assert.ok(!q.gsdCalls().some((a) => a[0] === 'config-set' && a[1] === 'workflow.test_command'), stdout);
  assert.match(stdout, /^warn: workflow\.test_command already runs turbo-run/m);
});

test('init gives GSD turbo\'s context_window when .planning/config.json sets none, and says so; a set one stays', () => {
  // lean off: lean mode gives GSD its own context_window (pinned in test/cli-lean.test.mjs)
  const p = fakeProject({ config: { context_window: 400000, lean: { enabled: false } } });
  let stdout = run(['init'], p.root, p.env);
  assert.deepEqual(p.gsdCalls().filter((a) => a[1] === 'context_window'), [
    ['config-get', 'context_window', '--default', '__turbo_absent__', '--raw', '--cwd', p.root],
    ['config-set', 'context_window', '400000', '--cwd', p.root],
  ]);
  assert.match(stdout, /^context_window set to 400000 in \.planning\/config\.json \(GSD had none; its default is 200000\)$/m);

  const q = fakeProject({ contextWindow: '200000', config: { notify: { desktop: false, telegram: false }, lean: { enabled: false } } });
  stdout = run(['init'], q.root, q.env);
  assert.ok(!q.gsdCalls().some((a) => a[0] === 'config-set' && a[1] === 'context_window'), stdout);
  assert.doesNotMatch(stdout, /context_window set/);
});

test('doctor warns when GSD\'s effective context_window differs from turbo\'s; the mode stays', () => {
  const p = fakeProject();
  let stdout = run(['doctor'], p.root, p.env);
  assert.match(stdout, /^warn context-window GSD's context_window is 200000, turbo's is 1000000/m);
  assert.match(stdout, /^mode: full$/m);
  const q = fakeProject({ contextWindow: '1000000' });
  stdout = run(['doctor'], q.root, q.env);
  assert.match(stdout, /^ok {3}context-window 1000000$/m);
});

// #42 (point 3): doctor --full-test's line comes after the mode; nothing to run is exit 0, a refusal exit 1, --json one
// document with fullTest; without the flag nothing of it. No test runs in any of these.
test('doctor --full-test: its line after the checks, exit 0 with nothing to run, exit 1 while the supervisor runs, fullTest in --json', async () => {
  const p = fakeProject();
  const plain = await runAsync(['doctor'], p.root, p.env);
  assert.equal(plain.code, 0, plain.stderr);
  assert.doesNotMatch(plain.stdout, /full-test/);
  // the fake project's config sets no test.full
  const none = await runAsync(['doctor', '--full-test'], p.root, p.env);
  assert.equal(none.code, 0, none.stderr);
  assert.match(none.stdout, /^mode: full\r?\nwarn full-test not run: .*config\.json sets no test\.full \(a phase's full run would be the default npm test\); set test\.full to the command that runs every test, then run doctor --full-test again\r?\n$/m);
  const cfg = path.join(p.root, '.planning', 'turbo', 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfg, 'utf8')), test: { full: 'npm test' } }));
  writeSup(p.root, { pid: process.pid, updatedAt: ago(0) });
  const busy = await runAsync(['doctor', '--full-test'], p.root, p.env);
  assert.equal(busy.code, 1, busy.stdout);
  assert.match(busy.stdout, /^mode: full\r?\nFAIL full-test not run: this project's supervisor is running, and its lanes run their tests now, so a run here would tell nothing; run it again after turbo-run stop, or once the run is over\r?\n$/m);
  const json = await runAsync(['doctor', '--json', '--full-test'], p.root, p.env);
  assert.equal(json.code, 1);
  const doc = JSON.parse(json.stdout);
  assert.deepEqual([doc.mode, doc.fullTest.result, doc.fullTest.ran, doc.fullTest.ok], ['full', 'refused', false, false]);
  assert.equal(JSON.parse((await runAsync(['doctor', '--json'], p.root, p.env)).stdout).fullTest, undefined);
  // mode unsupported: nothing runs, one warn line, exit 2 as before
  p.setClaude({ version: '2.1.100' });
  const unsupported = await runAsync(['doctor', '--full-test'], p.root, p.env);
  assert.equal(unsupported.code, 2);
  assert.match(unsupported.stdout, /^mode: unsupported\r?\nwarn full-test not run: mode unsupported\r?\n$/m);
});

// #42 (the read of the first round, point 16): the real run through the bin, in a git repository with one commit whose
// test.full is a node one-liner that prints where it runs and exits 3. It pins runBaseTests' worktree and logDir options
// and the line field. One temp root (sandboxTmp) holds the project and the worktrees beside it, removed after; the bin's
// git sees no global or system git config (ISOLATED).
test('doctor --json --full-test runs the phase-base run at HEAD for real: red as a whole, its line, in the base-doctor worktree, gone after, the log in logs/doctor, no run/, a clean git status', async (t) => {
  const sb = sandboxTmp();
  t.after(() => sb.restore());
  const p = fakeProject();
  const env = { ...p.env, GIT_CONFIG_GLOBAL: ISOLATED.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: '1', XDG_CONFIG_HOME: ISOLATED.XDG_CONFIG_HOME };
  const git = (...a) => execFileSync('git', a, { cwd: p.root, env: ISOLATED, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).replace(/\r?\n$/, '');
  const cfg = path.join(p.root, '.planning', 'turbo', 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfg, 'utf8')), test: { full: `node -e "console.log('cwd: ' + process.cwd()); console.error('demo: the database is not set'); process.exit(3)"` } }));
  // what turbo-run init writes, and the fakes kept out of git
  fs.writeFileSync(path.join(p.root, '.planning', 'turbo', '.gitignore'), 'run/\nlogs/\nlocks/\n');
  fs.writeFileSync(path.join(p.root, '.gitignore'), '.claude/\nclaude-home/\n');
  git('init', '-q');
  yes(p.root);
  for (const [k, v] of [['user.email', 'test@example.invalid'], ['user.name', 'test'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git('config', k, v);
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  const sha = git('rev-parse', 'HEAD');
  const r = await runAsync(['doctor', '--json', '--full-test'], p.root, env);
  assert.equal(r.code, 1, `${r.stdout}${r.stderr}`);
  const doc = JSON.parse(r.stdout);
  assert.equal(doc.mode, 'full');
  const log = path.join(p.root, '.planning', 'turbo', 'logs', 'doctor', `tests-base-${sha.slice(0, 7)}.log`);
  assert.deepEqual(
    [doc.fullTest.result, doc.fullTest.ran, doc.fullTest.whole, doc.fullTest.line, doc.fullTest.code, doc.fullTest.sha, doc.fullTest.log, doc.fullTest.timeoutMin],
    ['whole', true, 'the run ended with exit code 3', 'demo: the database is not set', 3, sha, log, 120],
  );
  assert.match(r.stderr, new RegExp(`^full-test: every test\\.full entry \\(1\\) runs full at ${sha.slice(0, 7)}, the commit HEAD names, in a fresh worktree`, 'm'));
  const text = fs.readFileSync(log, 'utf8');
  assert.match(text, /demo: the database is not set/);
  // the run's own working directory: the worktree the option names, under <slots>/b
  const cwd = /^cwd: (.+)$/m.exec(text)?.[1]?.trim().replace(/\\/g, '/');
  assert.ok(cwd?.endsWith('/b/base-doctor'), `the run ran in ${cwd}`);
  assert.doesNotMatch(git('worktree', 'list', '--porcelain'), /base-doctor/);
  assert.equal(fs.existsSync(path.join(`${p.root}.turbo`, 'b', 'base-doctor')), false, 'the worktree folder is gone');
  assert.ok(path.relative(sb.dir, `${p.root}.turbo`).split(path.sep)[0] !== '..', 'the worktrees beside the project are inside the sandbox');
  assert.equal(fs.existsSync(path.join(p.root, '.planning', 'turbo', 'run')), false, 'no run/ folder');
  assert.equal(fs.existsSync(path.join(p.root, '.planning', 'turbo', 'locks', 'doctor-run.json')), false, 'the record is freed');
  assert.equal(git('status', '--porcelain', '--untracked-files=all'), '');
  // the config is taken from this checkout as it is now, an uncommitted edit included, and timedOut reaches the answer:
  // a stand-in that prints the time limit's line last and exits 124, as lib/tree-timeout.mjs ends a run
  fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfg, 'utf8')), test: { full: `node -e "process.stdout.write('tests/test_slow.py::test_wait\\nturbo: timed out, process tree ended\\n'); process.exit(124)"` } }));
  const late = await runAsync(['doctor', '--json', '--full-test'], p.root, env);
  assert.equal(late.code, 1, `${late.stdout}${late.stderr}`);
  const ft = JSON.parse(late.stdout).fullTest;
  assert.deepEqual([ft.result, ft.ran, ft.code, ft.timeoutMin, ft.sha], ['timeout', true, 124, 120, sha]);
  assert.match(ft.detail, /^ran out of time on this commit \([0-9a-f]{7}\): the run was ended at the limit of the build path's test runs, 120 min \(build\.timeout_min\); it names no red test; log: /);
});

test('init aborts before config-set when config-get fails, and on a corrupt turbo config', () => {
  const p = fakeProject({ config: null, configGet: { out: '', exit: 1 } });
  assert.throws(() => run(['init'], p.root, p.env), (err) => {
    assert.equal(err.status, 1);
    assert.match(err.stderr, /init aborted: gsd-tools config-get workflow\.test_command failed/);
    return true;
  });
  assert.deepEqual(p.gsdCalls().map((a) => a[0]), ['config-get']);
  assert.equal(fs.existsSync(path.join(p.root, '.planning', 'turbo', 'config.json')), false);

  const q = fakeProject({ config: null, configGet: { out: 'npm test', exit: 0 } });
  fs.writeFileSync(path.join(q.root, '.planning', 'turbo', 'config.json'), '[]');
  assert.throws(() => run(['init'], q.root, q.env), (err) => {
    assert.equal(err.status, 1);
    assert.match(err.stderr, /invalid turbo config/);
    return true;
  });
  assert.ok(!q.gsdCalls().some((a) => a[0] === 'config-set'));
});

// --- 0.2.2: nested packages and test.full as a list ---------------------------------------------

// Writes the files and tracks them in a new git repository in the project (a new repository: a new yes).
function tracked(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
  yes(root);
  execFileSync('git', ['add', '--', ...Object.keys(files)], { cwd: root, stdio: 'ignore' });
}
const pkgJson = (test) => JSON.stringify({ scripts: { test } });
const NESTED = {
  'package.json': pkgJson('node --test'),
  'server/package.json': pkgJson('node --test'),
  'app/package.json': pkgJson('vitest run'),
  'app/pnpm-lock.yaml': '',
  'web/package.json': pkgJson('jest'),
  'package-lock.json': '{}',
  'tools/package.json': pkgJson('echo "Error: no test specified" && exit 1'),
  'node_modules/dep/package.json': pkgJson('mocha'),
};
const cfgOf = (root) => readJsonFile(path.join(root, '.planning', 'turbo', 'config.json'));

test('init: a config it creates gets test.full as a list, the root command first, when nested packages have their own tests', () => {
  const p = fakeProject({ config: null });
  tracked(p.root, { ...NESTED, 'web/yarn.lock': '' });
  const stdout = run(['init'], p.root, p.env);
  // the command follows the package's own lockfile, else the nearest one above it
  const list = ['npm test', { dir: 'app', command: 'pnpm test' }, { dir: 'server', command: 'npm test' }, { dir: 'web', command: 'yarn test' }];
  assert.deepEqual(cfgOf(p.root).test.full, list);
  assert.ok(stdout.split(/\r?\n/).includes(`test.full set to the root command and every nested package with its own test script: ${JSON.stringify(list)}`), stdout);
  assert.deepEqual(p.gsdCalls().filter((a) => a[0] === 'config-set' && a[1] === 'workflow.test_command').map((a) => a[2]), [TURBO_TEST_CMD]);
  assert.ok(stdout.includes(`workflow.test_command set to turbo-run test-changed (full test command: ${JSON.stringify(list)})`), stdout);

  // the kept previous command is the root entry; a root without package.json has no root entry
  const q = fakeProject({ config: null, configGet: { out: 'make check', exit: 0 } });
  tracked(q.root, { 'server/package.json': pkgJson('node --test') });
  run(['init'], q.root, q.env);
  assert.deepEqual(cfgOf(q.root).test.full, ['make check', { dir: 'server', command: 'npm test' }]);
  const r = fakeProject({ config: null });
  tracked(r.root, { 'server/package.json': pkgJson('node --test'), 'server/package-lock.json': '{}' });
  const rOut = run(['init'], r.root, r.env);
  assert.deepEqual(cfgOf(r.root).test.full, [{ dir: 'server', command: 'npm test' }]);
  assert.match(rOut, /workflow\.test_command set/);
});

test('start review 7b: an invalid test.full list refuses to start, with the config error', async () => {
  const p = fakeProject({ config: { notify: { desktop: false, telegram: false }, test: { full: ['npm test', { dir: 'missing', command: 'npm test' }] } } });
  const r = await runAsync(['start'], p.root, p.env);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /^invalid turbo config .*test\.full\[1\]\.dir "missing" is not a directory in the project/);
  assert.equal(readSup(p.root), null);
  assert.equal(fs.existsSync(path.join(p.root, '.planning', 'turbo', 'logs')), false, 'no daemon was spawned');
});

test('init review 5: a root package.json without a real test script (workspaces, npm\'s stub) gets the nested packages only', () => {
  const nested = { 'server/package.json': pkgJson('node --test'), 'app/package.json': pkgJson('vitest run') };
  const list = [{ dir: 'app', command: 'npm test' }, { dir: 'server', command: 'npm test' }];
  for (const [name, rootPkg] of [['workspaces', JSON.stringify({ workspaces: ['server', 'app'], scripts: { build: 'tsc -b' } })], ['stub', pkgJson('echo "Error: no test specified" && exit 1')]]) {
    const p = fakeProject({ config: null });
    tracked(p.root, { 'package.json': rootPkg, ...nested });
    const stdout = run(['init'], p.root, p.env);
    assert.deepEqual(cfgOf(p.root).test.full, list, name);
    assert.deepEqual(p.gsdCalls().filter((a) => a[0] === 'config-set' && a[1] === 'workflow.test_command').map((a) => a[2]), [TURBO_TEST_CMD], `${name}: ${stdout}`);
  }
});

// H6-4 of the hunt of 2026-12-24
test('init: a lone package.json with npm\'s stub has no full test command, and init says so', () => {
  const p = fakeProject({ config: null });
  tracked(p.root, { 'package.json': pkgJson('echo "Error: no test specified" && exit 1') });
  const stdout = run(['init'], p.root, p.env);
  assert.deepEqual(p.gsdCalls().filter((a) => a[0] === 'config-set' && a[1] === 'workflow.test_command'), [], stdout);
  assert.match(stdout, /package\.json has no test script/);
});

test('init: an existing config only warns and prints the entries to add; a valid list counts as a known full command', () => {
  const p = fakeProject({ config: { test: { full: ['npm test', { dir: 'app', command: 'pnpm test' }] } } });
  tracked(p.root, NESTED);
  const stdout = run(['init'], p.root, p.env);
  assert.deepEqual(cfgOf(p.root).test.full, ['npm test', { dir: 'app', command: 'pnpm test' }], 'not changed');
  const lines = stdout.split(/\r?\n/);
  assert.ok(lines.includes('warn: nested package server has its own test script that test.full does not run'), stdout);
  assert.ok(lines.includes('warn: nested package web has its own test script that test.full does not run'), stdout);
  assert.ok(lines.includes('to run them, add to test.full (a list) in .planning/turbo/config.json: [{"dir":"server","command":"npm test"},{"dir":"web","command":"npm test"}]'), stdout);
  assert.deepEqual(p.gsdCalls().filter((a) => a[0] === 'config-set' && a[1] === 'workflow.test_command').map((a) => a[2]), [TURBO_TEST_CMD], 'the list is a known full command');
  const doctorOut = run(['doctor'], p.root, p.env).split(/\r?\n/);
  assert.deepEqual(doctorOut.filter((l) => l.startsWith('warn nested package ')), ['server', 'web'].map((d) => `warn nested package ${d} has its own test script that test.full does not run`));
  assert.match(doctorOut.filter(Boolean).at(-1), /^mode: /);

  // an invalid list fails init with the config error and changes nothing in GSD
  const q = fakeProject({ config: { test: { full: ['npm test', { dir: 'missing', command: 'npm test' }] } } });
  assert.throws(() => run(['init'], q.root, q.env), (err) => {
    assert.equal(err.status, 1);
    assert.match(err.stderr, /^invalid turbo config .*test\.full\[1\]\.dir "missing" is not a directory in the project/);
    return true;
  });
  assert.ok(!q.gsdCalls().some((a) => a[0] === 'config-set'));
});

// spec §8 (S4): phase 4 with plan 04-01 done and 04-02 open, a live supervisor whose lane is lanePhase (mode, and the
// next turbo-phase step), and a question the lane stopped at
function attendProject(t, { lanePhase = '4', mode = 'full', next = 'execute' } = {}) {
  const p = fakeProject({ phases: [{ number: '4', name: 'four', phase_complete: false }] });
  const dir = path.join(p.root, '.planning', 'phases', '04-four');
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ['04-01-PLAN.md', '04-01-SUMMARY.md', '04-02-PLAN.md']) fs.writeFileSync(path.join(dir, f), '# plan\n');
  const child = sleeper(t);
  writeSup(p.root, { pid: child.pid, updatedAt: ago(0), lane: { phase: lanePhase, sessionId: 'abc123', mode } });
  fs.writeFileSync(path.join(runDirOf(p.root), 'phase-p4.json'), JSON.stringify({ phase: '4', done: STEPS.slice(0, STEPS.indexOf(next)), attempts: {} }));
  p.setClaude({ agents: [{ id: 'abc123', name: laneSessionName(p.root, lanePhase), cwd: p.root, state: 'blocked' }] });
  fs.writeFileSync(path.join(runDirOf(p.root), 'p4-questions.json'), JSON.stringify([
    { id: '04-02-t1', phase: '4', plan: '04-02', task: '1', kind: 'human-action', options: [], stopped: true, agentId: 'a0123456789abcdef', state: 'open', rev: 2 },
    { id: '04-02-t3', phase: '4', plan: '04-02', task: '3', kind: 'decision', options: [], stopped: true, agentId: 'a0123456789abcdef', state: 'delivered', rev: 1 },
  ]));
  // no late-session sweep unless a test asks for one (F7)
  return { p, child, env: { ...p.env, TURBO_LANE: '', TURBO_ATTEND_SETTLE_MS: '0' } };
}

test('attend N stops the supervisor and the lane session, marks the phase, releases its stops and names the open plans; status names the mark (S4)', async (t) => {
  const { p, child, env } = attendProject(t);
  // the owner's session that runs attend: the mark names it, so the view reads the sitting's progress there
  const r = await runAsync(['attend', '4'], p.root, { ...env, CLAUDE_CODE_SESSION_ID: 'owner-session-1' });
  assert.equal(r.code, 0, r.stderr);
  assert.ok(await exited(child), 'the supervisor is stopped');
  assert.equal(readSup(p.root).pid, null);
  assert.deepEqual(p.claudeCalls().filter((a) => a[0] === 'stop' || a[0] === 'rm'), [['stop', 'abc123']], 'claude stop keeps the conversation; nothing is removed');
  assert.match(r.stdout, /^phase 4: attended in this session; no lane starts, relaunches or wakes until turbo-run attend 4 --done$/m);
  assert.match(r.stdout, /^open plans: 04-02$/m);
  assert.match(r.stdout, /^gates: turn off \(/m, 'a full lane before its fan-out: the lane runs the gates after the hand-back');
  assert.match(r.stdout, /^released stops: 04-02-t1 \(asked ahead again\)$/m);
  assert.match(r.stdout, /^already delivered: 04-02-t3 \(the stopped session took these answers; a checkpoint reached again is asked in this session\)$/m, 'a delivered stop is no question asked ahead (F4)');
  const mark = readJsonFile(path.join(runDirOf(p.root), 'p4-attend.json'));
  assert.deepEqual([mark.phase, mark.sessionId, typeof mark.at, mark.owner], ['4', 'abc123', 'string', 'owner-session-1']);
  assert.deepEqual(readJsonFile(path.join(runDirOf(p.root), 'p4-questions.json')).map((q) => [q.stopped, q.agentId]), [[false, null], [true, 'a0123456789abcdef']]);
  assert.match(run(['status'], p.root, env), /^attended: phase 4 since \S+ in the owner's session \(hand it back: turbo-run attend 4 --done\)$/m);
  assert.deepEqual(JSON.parse(run(['status', '--json'], p.root, env)).attended.map((a) => a.phase), ['4']);
});

test('attend names the released stops that keep the owner\'s answer, with its time, apart from those asked ahead again (journal 08:22Z)', async (t) => {
  const { p, env } = attendProject(t);
  // the owner answered 04-02-t1 at its stop; the agent returned the same checkpoint and the stop set the answer aside
  const answers = path.join(p.root, '.planning', 'turbo', 'answers');
  fs.mkdirSync(answers, { recursive: true });
  fs.writeFileSync(path.join(answers, 'p4.json'), JSON.stringify([{ id: '04-02-t1', plan: '04-02', task: '1', option: null, label: null, answer: 'go\nnow', by: 'pane', at: '2026-01-01T08:22:11.000Z', conditional: false, condition: null, defer: false, superseded: '2026-01-01T08:26:09.000Z', supersededBy: 'stop' }]));
  const r = await runAsync(['attend', '4'], p.root, env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^released stops with your answer: 04-02-t1 \(go now, pane, 2026-01-01T08:22:11\.000Z\) \(pre-answers for this sitting\)$/m);
  assert.doesNotMatch(r.stdout, /^released stops: /m, 'nothing is asked ahead again');
  // not a git repository here: the answer is kept all the same, and the warning says it is not committed
  assert.match(r.stderr, /^warn: the kept answer of 04-02-t1 is not committed \(/m);
  const records = readJsonFile(path.join(answers, 'p4.json'));
  assert.deepEqual([records.length, records[1].answer, records[1].superseded, typeof records[1].keptAt], [2, 'go\nnow', undefined, 'string']);
  assert.equal(readJsonFile(path.join(runDirOf(p.root), 'p4-questions.json'))[0].state, 'answered');
});

test('attend drops a done answer on a live sitting stop and says so; the stop is asked ahead again and no pre-answer carries it (journal 2026-10-14)', async (t) => {
  const { p, env } = attendProject(t);
  // 04-02 is the sitting plan: its task 2 is the live sitting the lane stopped at, answered Done on a v0.3.3 card
  fs.writeFileSync(path.join(p.root, '.planning', 'phases', '04-four', '04-02-PLAN.md'), SITTING_PLAN);
  fs.writeFileSync(path.join(runDirOf(p.root), 'p4-questions.json'), JSON.stringify([
    { id: '04-02-t2', phase: '4', plan: '04-02', task: '2', kind: 'human-action', source: 'plan', options: [{ label: 'Сделано', signal: 'go', defer: false }], stopped: true, agentId: 'a0123456789abcdef', state: 'answered', answer: { option: 1, label: 'Сделано', answer: 'go', by: 'pane', at: '2026-01-01T15:19:48.000Z', conditional: false }, rev: 2 },
  ]));
  const answers = path.join(p.root, '.planning', 'turbo', 'answers');
  fs.mkdirSync(answers, { recursive: true });
  fs.writeFileSync(path.join(answers, 'p4.json'), JSON.stringify([{ id: '04-02-t2', plan: '04-02', task: '2', option: 1, label: 'Сделано', answer: 'go', by: 'pane', at: '2026-01-01T15:19:48.000Z', conditional: false, condition: null, defer: false }]));
  const r = await runAsync(['attend', '4'], p.root, env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^released stops: 04-02-t2 \(asked ahead again\)$/m);
  assert.match(r.stdout, /^dropped done answers: 04-02-t2 \(Сделано, pane, 2026-01-01T15:19:48\.000Z\) \(a live sitting is never answered done: it runs in this session, with you\)$/m);
  assert.doesNotMatch(r.stdout, /released stops with your answer/);
  // no repository here: the change stays, and the warning says it is not committed
  assert.match(r.stderr, /^warn: the dropped done answer of 04-02-t2 is not committed \(/m);
  assert.equal(readJsonFile(path.join(answers, 'p4.json'))[0].supersededBy, 'sitting');
  assert.equal(run(['questions', '4', '--preanswers', '04-02'], p.root, env).trim(), '', 'no pre-answer for the sitting');
  // the v0.3.3 card still on file (no refresh yet): its Done is refused
  const refused = spawnSync(process.execPath, [CLI, 'answer', '4', '04-02-t2', '--option', '1', '--by', 'pane'], { cwd: p.root, env, encoding: 'utf8' });
  assert.equal(refused.status, 1);
  assert.match(refused.stdout, /^refused: question 04-02-t2 is a live sitting: .* Run \/turbo-autonomous attend 4 in a new Claude Code window; nothing was recorded$/m);
});

test('attend refuses, changing nothing, for a phase that is not the lane, a phase with every plan summarized, and inside a lane (S4)', async (t) => {
  const other = attendProject(t, { lanePhase: '5' });
  let r = await runAsync(['attend', '4'], other.p.root, other.env);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /phase 4 is not the supervisor's lane \(that is phase 5\)/);
  assert.equal(await exited(other.child, 300), false, 'the supervisor still runs');
  assert.equal(fs.existsSync(path.join(runDirOf(other.p.root), 'p4-attend.json')), false);
  assert.deepEqual(other.p.claudeCalls(), []);

  const done = attendProject(t);
  fs.writeFileSync(path.join(done.p.root, '.planning', 'phases', '04-four', '04-02-SUMMARY.md'), '# done\n');
  r = await runAsync(['attend', '4'], done.p.root, done.env);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /phase 4 has no plan without a summary: nothing to attend/);
  assert.equal(await exited(done.child, 300), false);
  for (const args of [['attend', '4'], ['attend', '4', '--done']]) {
    r = await runAsync(args, done.p.root, { ...done.env, TURBO_LANE: '1' });
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.stderr, /refused: attend is the owner's: a lane never runs it/);
  }
  assert.equal(fs.existsSync(path.join(runDirOf(done.p.root), 'p4-attend.json')), false);
});

test('attend N --done clears the mark and does resume N --start; a plain resume N clears the mark too (S4)', async (t) => {
  const root = plainProject();
  writeSup(root, { pid: null, lane: { phase: '4', sessionId: 'abc' } });
  fs.writeFileSync(path.join(runDirOf(root), 'p4-attend.json'), '{}');
  assert.match(run(['resume', '4'], root), /phase 4 cleared; run: turbo-run start/);
  assert.equal(fs.existsSync(path.join(runDirOf(root), 'p4-attend.json')), false);

  const p = fakeProject({ phases: [{ number: '4', name: 'four', phase_complete: false }], config: { notify: { desktop: false, telegram: false }, poll_seconds: 5 } });
  t.after(() => { const pid = readSup(p.root)?.pid; if (pid) try { process.kill(pid); } catch { /* gone */ } });
  writeSup(p.root, { pid: null, lane: { phase: '4', sessionId: 'old111', restarts: 0, notified: {}, launchedAt: ago(5), fingerprint: 'x' } });
  fs.writeFileSync(path.join(runDirOf(p.root), 'p4-attend.json'), JSON.stringify({ phase: '4', at: ago(30), sessionId: 'old111' }));
  const r = await runAsync(['attend', '4', '--done'], p.root, { ...p.env, TURBO_LANE: '' });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^phase 4 cleared$/m);
  assert.match(r.stdout, /started supervisor pid \d+ \(mode full\)/);
  assert.equal(fs.existsSync(path.join(runDirOf(p.root), 'p4-attend.json')), false);
  const sup = await waitFor(() => { const s = readSup(p.root); return s?.pid && s.lane?.sessionId === 'abcdef123456' ? s : null; }, 15000);
  assert.ok(sup, logOf(p.root));
  assert.ok(p.claudeCalls().some((a) => a[0] === 'rm' && a[1] === 'old111'), 'the stopped lane session goes; a new one resumes the phase');
  const stop = await runAsync(['stop'], p.root, p.env);
  assert.equal(stop.code, 0, stop.stderr);
});

test('attend <N> --done --project <dir>: --done takes no value in attend, so --project after it still names the project (S4)', async () => {
  const root = plainProject();
  const elsewhere = tmpDir('cli-elsewhere');
  const r = await runAsync(['attend', '4', '--done', '--project', root], elsewhere, { ...process.env, TURBO_LANE: '1' });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /refused: attend is the owner's: a lane never runs it/, 'the project was found: the lane refusal comes after it');
});

test('attend decides GSD\'s gates from the lane: on past the fan-out and in safe mode; refused before the plans are checked (F1)', async (t) => {
  for (const [opts, want] of [[{ next: 'uat' }, /^gates: keep on \(/m], [{ next: 'final-gate' }, /^gates: keep on \(/m], [{ mode: 'safe' }, /^gates: keep on \(/m]]) {
    const { p, env } = attendProject(t, opts);
    const r = await runAsync(['attend', '4'], p.root, env);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, want, JSON.stringify(opts));
  }
  for (const next of ['discuss', 'plan']) {
    const { p, child, env } = attendProject(t, { next });
    const r = await runAsync(['attend', '4'], p.root, env);
    assert.equal(r.code, 1, next);
    assert.match(r.stderr, new RegExp(`phase 4 is not ready to attend: its lane's next turbo-phase step is ${next}`));
    assert.equal(await exited(child, 300), false, 'the supervisor still runs');
    assert.equal(fs.existsSync(path.join(runDirOf(p.root), 'p4-attend.json')), false);
    assert.deepEqual(p.claudeCalls(), []);
  }
});

test('resume N (and so attend N --done) rebuilds the phase\'s questions before any supervisor runs: a plan the sitting finished leaves none behind (F3)', () => {
  const root = plainProject();
  const dir = path.join(root, '.planning', 'phases', '04-four');
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ['04-01-PLAN.md', '04-01-SUMMARY.md', '04-02-PLAN.md', '04-02-SUMMARY.md']) fs.writeFileSync(path.join(dir, f), '# plan\n');
  writeSup(root, { pid: null, lane: { phase: '4', sessionId: 'abc' } });
  fs.writeFileSync(path.join(runDirOf(root), 'p4-attend.json'), '{}');
  // the human-action stop attend released: open again, never answered in the sitting (D7), its plan now has a SUMMARY
  fs.writeFileSync(path.join(runDirOf(root), 'p4-questions.json'), JSON.stringify([
    { id: '04-02-t1', phase: '4', plan: '04-02', task: '1', kind: 'human-action', options: [], stopped: false, agentId: null, state: 'open', rev: 3 },
  ]));
  assert.match(run(['resume', '4'], root), /phase 4 cleared; run: turbo-run start/);
  assert.deepEqual(readJsonFile(path.join(runDirOf(root), 'p4-questions.json')), [], 'no questionsReady for a finished plan at the next tick');
});

test('a forgotten mark is never hidden: status shows the lane held instead of claude attach, start names the mark, attend M --done without a mark on M refuses (F5)', async (t) => {
  const root = plainProject();
  writeSup(root, { pid: null, lane: { phase: '4', sessionId: 'abc123', restarts: 0, mode: 'full', launchedAt: ago(60) } });
  fs.writeFileSync(path.join(runDirOf(root), 'p4-attend.json'), JSON.stringify({ phase: '4', at: ago(30), sessionId: 'abc123' }));
  const st = run(['status'], root);
  assert.ok(!st.includes('claude attach abc123'), st);
  assert.match(st, /^ {2}held: phase 4 attended in the owner's session; no lane runs until turbo-run attend <phase> --done$/m);

  fs.writeFileSync(path.join(runDirOf(root), 'phase-p5.json'), JSON.stringify({ phase: '5', done: [], attempts: { execute: 1 } }));
  const r = await runAsync(['attend', '5', '--done'], root, { ...process.env, TURBO_LANE: '' });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /phase 5 is not attended: nothing to hand back \(attended: phase 4\)/);
  assert.equal(readJsonFile(path.join(runDirOf(root), 'phase-p5.json')).attempts.execute, 1, 'no budget reset');
  assert.ok(fs.existsSync(path.join(runDirOf(root), 'p4-attend.json')));
  assert.equal(readSup(root).pid, null, 'no supervisor started');

  const p = fakeProject({ phases: [{ number: '4', name: 'four', phase_complete: false }], config: { notify: { desktop: false, telegram: false }, poll_seconds: 5 } });
  t.after(() => { const pid = readSup(p.root)?.pid; if (pid) try { process.kill(pid); } catch { /* gone */ } });
  writeSup(p.root, { pid: null, lane: null });
  fs.writeFileSync(path.join(runDirOf(p.root), 'p4-attend.json'), JSON.stringify({ phase: '4', at: ago(30), sessionId: null }));
  const s = await runAsync(['start'], p.root, p.env);
  assert.equal(s.code, 0, s.stderr);
  assert.match(s.stdout, /^attended: phase 4 since \S+ in the owner's session \(hand it back: turbo-run attend 4 --done\)$/m);
  assert.equal((await runAsync(['stop'], p.root, p.env)).code, 0);
});

test('attend stops a lane session the killed supervisor registers after the first stop (F7)', async (t) => {
  const { p, env } = attendProject(t);
  const lane = laneSessionName(p.root, '4');
  // the first list is attend's own stop; late01 registers after it, so every list of the sweep shows it. Its window is
  // kept by the clock (N3): under load a slow claude agents call leaves room for one sweep list only, so the test never
  // counts on a second one (it failed once under parallel load when late01 appeared only at the third list)
  p.setClaude({ agentsSeq: [
    [{ id: 'abc123', name: lane, cwd: p.root, state: 'blocked' }],
    [{ id: 'abc123', name: lane, cwd: p.root, state: 'stopped' }, { id: 'late01', name: lane, cwd: p.root, state: 'working' }, { id: 'other9', name: 'another session', cwd: p.root, state: 'working' }],
  ] });
  const r = await runAsync(['attend', '4'], p.root, { ...env, TURBO_ATTEND_SETTLE_MS: '1500' });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(p.claudeCalls().filter((a) => a[0] === 'stop'), [['stop', 'abc123'], ['stop', 'late01']]);
  assert.match(r.stdout, /^stopped late lane session late01 \(started by the stopped supervisor\)$/m);
});

// v0.13.2: so does stop: a start by mistake and a stop right after it is the very moment of a launch, and the phase went on
// alone, with no supervisor, for as long as it liked.
test('stop stops a lane session the killed supervisor registers after the first look', async (t) => {
  const { p, env } = attendProject(t);
  const lane = laneSessionName(p.root, '4');
  p.setClaude({ agentsSeq: [
    [{ id: 'abc123', name: lane, cwd: p.root, state: 'blocked' }],
    [{ id: 'abc123', name: lane, cwd: p.root, state: 'stopped' }, { id: 'late01', name: lane, cwd: p.root, state: 'working' }, { id: 'other9', name: 'another session', cwd: p.root, state: 'working' }],
  ] });
  const r = await runAsync(['stop'], p.root, { ...env, TURBO_ATTEND_SETTLE_MS: '1500' });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(p.claudeCalls().filter((a) => a[0] === 'stop'), [['stop', 'abc123'], ['stop', 'late01']]);
  assert.match(r.stdout, /^stopped late lane session late01 \(started by the stopped supervisor\)$/m);
  // with no supervisor there is nobody whose launch could still be on its way
  const calls = p.claudeCalls().length;
  await runAsync(['stop'], p.root, { ...env, TURBO_ATTEND_SETTLE_MS: '1500' });
  assert.equal(p.claudeCalls().slice(calls).filter((a) => a[0] === 'agents').length, 1);
});

test('attend goes on when the lane session is a stale record of a stopped background service with no process: one plain line in lang, exit 0 (journal 2026-10-14 15:34Z)', async (t) => {
  const { p, env } = attendProject(t);
  const cfg = path.join(p.root, '.planning', 'turbo', 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ ...readJsonFile(cfg), lang: 'ru' }));
  writeSup(p.root, { ...readSup(p.root), lane: { ...readSup(p.root).lane, sessionId: 'retired3' } });
  p.setClaude({ agents: [{ id: 'retired3', name: laneSessionName(p.root, '4'), cwd: p.root, state: 'working', pid: DEAD_PID }] });
  const r = await runAsync(['attend', '4'], p.root, { ...env, TURBO_ATTEND_SETTLE_MS: '1200' }, processTableFake(p.root));
  assert.equal(r.code, 0, r.stderr);
  const said = r.stdout.split('\n').filter((l) => l.includes('retired3'));
  assert.deepEqual(said, ['фоновая служба Claude Code не работает и процесса сессии retired3 нет — считаю полосу остановленной'], 'said once, never as a late lane');
  assert.match(r.stdout, /^phase 4: attended in this session/m);
  assert.doesNotMatch(r.stderr, /did not stop|not stopped/);
  assert.deepEqual(p.claudeCalls().filter((a) => a[0] === 'stop'), [['stop', 'retired3'], ['stop', 'retired3']], 'attend\'s stop, then the sweep once (the record stays listed the same way)');
});

test('lane-status N needs-owner with no owner question waiting hints at turbo-run ask and still records; status lists the questions the phases wait for (v0.3.3)', () => {
  const root = tmpDir('cli');
  fs.mkdirSync(path.join(root, '.planning'));
  const laneStatus = (reason) => spawnSync(process.execPath, [CLI, 'lane-status', '4', 'needs-owner', '--reason', reason], { cwd: root, encoding: 'utf8' });
  let r = laneStatus('decide what next');
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), 'lane 4: needs-owner');
  assert.match(r.stderr, /^hint: no owner question waits for phase 4, so the owner gets only this reason: ask with turbo-run ask 4 /);
  assert.equal(JSON.parse(fs.readFileSync(path.join(runDirOf(root), 'p4.json'), 'utf8')).reason, 'decide what next');
  askOwner(root, '4', { question: 'The fixes are in. What next?', options: [{ label: 'Fix first', description: 'a' }, { label: 'Live check', description: 'b' }], recommended: 2 }, { lang: 'en' });
  r = laneStatus('owner question ask-1');
  assert.equal(r.stderr, '');
  assert.match(run(['status'], root), /^owner question: phase 4 — The fixes are in\. What next\? \(answer: \/turbo-autonomous answer\)$/m);
  fs.mkdirSync(path.join(root, '.planning', 'turbo'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'turbo', 'config.json'), JSON.stringify({ lang: 'ru' }));
  assert.match(run(['status'], root), /^вопрос к вам: фаза 4 — The fixes are in\. What next\? \(ответить: \/turbo-autonomous answer\)$/m);
});

test('review 1 (MAJOR 1): resume drops the phase\'s lane questions not yet delivered, so a stale one never blocks or answers the restarted step', () => {
  const root = plainProject();
  askOwner(root, '4', { action: 'Plug the phone in.' }, { lang: 'en' });
  const out = run(['resume', '4'], root);
  assert.match(out, /^dropped questions: ask-1 \(the restarted step asks again\)$/m);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(runDirOf(root), 'p4-questions.json'), 'utf8')), []);
});

// Stage 4 L1: a slots-mode run with a live daemon (a sleeper) and three lanes: phase 4 working, phase 5 stopped
// (failed), prep of phase 6; slot directories next to the project, where slotsDir puts them by default.
function slotsProject(t, { lang = 'en' } = {}) {
  const p = fakeProject({ phases: [{ number: '4', name: 'four', phase_complete: false }, { number: '5', name: 'five', phase_complete: false }], config: { lang, notify: { desktop: false, telegram: false }, lanes: { mode: 'slots' } } });
  const base = path.join(path.dirname(p.root), `${path.basename(p.root)}.turbo`);
  const slot = (k) => {
    const d = path.join(base, `lane-${k}`);
    fs.mkdirSync(d, { recursive: true });
    return d;
  };
  const child = sleeper(t);
  const lane = (key, job, phase, k, sessionId, extra = {}) => ({ key, job, phase, slot: k, slotPath: slot(k), branch: job === 'phase' ? `turbo/p${phase}` : `turbo/prep-${phase}`, sessionId, launchedAt: ago(5), restarts: 0, notified: {}, mode: 'full', ...extra });
  writeSup(p.root, {
    lanesMode: 'slots', pid: child.pid, updatedAt: ago(0), finished: false, halted: false, poll_seconds: 20,
    next: { phase: '6', why: 'deps', waitsFor: ['4'] },
    lanes: {
      4: lane('4', 'phase', '4', 1, 'abc111'),
      5: lane('5', 'phase', '5', 2, 'abc222', { restarts: 1, halted: { why: 'failed', at: ago(1) } }),
      'prep-6': lane('prep-6', 'prep', '6', 3, 'abc333'),
    },
  });
  return { p, child, slot, env: { ...p.env, TURBO_LANE: '', TURBO_ATTEND_SETTLE_MS: '0' } };
}

test('status in slots mode: the summary line and one block per lane, in the owner\'s language (spec §8, D16)', (t) => {
  const { p, slot, env } = slotsProject(t);
  const text = run(['status'], p.root, env);
  assert.match(text, /^supervisor: running pid \d+$/m);
  assert.match(text, /^lanes: 3 · questions: 0 · next: phase 6 waits for phase 4$/m);
  assert.ok(text.includes(`lane 4: phase 4 · slot 1 ${slot(1)} · session abc111 · restarts 0 · since `), text);
  assert.match(text, /^ {2}watch: claude attach abc111$/m);
  assert.match(text, /^ {2}stopped \(its session failed\): try again with turbo-run resume 5$/m);
  assert.ok(text.includes(`lane prep-6: prep of phase 6 · slot 3 ${slot(3)} · session abc333`), text);
  assert.ok(!/^lane: /m.test(text), 'no v0.3 lane line');
  assert.equal(JSON.parse(run(['status', '--json'], p.root, env)).lanes['4'].slot, 1);
  const ru = slotsProject(t, { lang: 'ru' });
  assert.match(run(['status'], ru.p.root, ru.env), /^полосы: 3 · вопросы: 0 · следующая: фаза 6 ждёт фазу 4$/m);
});

// #8: status showed a prep lane the weekly limit stopped as running, with no limit note
test('#8: status names a lane that waits for the account\'s usage limit to reset, with the reset and the time it goes on', (t) => {
  const { p, env } = slotsProject(t);
  const sup = readSup(p.root);
  const until = new Date(Date.now() + 3 * 3600000).toISOString();
  sup.lanes['prep-6'].limit = { id: 'abc333', waits: 1, resets: 'Dec 5, 5am (Asia/Bangkok)', until, at: ago(1) };
  writeSup(p.root, sup);
  const text = run(['status'], p.root, env);
  // #35: and the command that ends the wait when the limit was renewed sooner
  assert.ok(text.includes(`  waits for the account's usage limit to reset (resets Dec 5, 5am (Asia/Bangkok)): the supervisor resumes session abc333 after ${until}; renewed sooner: turbo-run limit-reset`), text);
  // v0.13.2: a reset turbo could not read: the time is the next try's, no reset
  sup.lanes['prep-6'].limit = { id: 'abc333', waits: 1, blind: 1, unread: true, resets: 'some day', until, at: ago(1) };
  writeSup(p.root, sup);
  const blind = run(['status'], p.root, env);
  assert.ok(blind.includes(`  waits for the account's usage limit to reset (resets some day, which turbo cannot read): the supervisor tries session abc333 again after ${until}, then every hour; renewed sooner: turbo-run limit-reset`), blind);
  // #68: a session the network stopped: what it waits for, and since when
  const from = ago(9);
  sup.lanes['prep-6'].limit = { id: 'abc333', waits: 1, blind: 1, unread: true, kind: 'network', from, resets: null, until, at: ago(1) };
  writeSup(p.root, sup);
  const net = run(['status'], p.root, env);
  assert.ok(net.includes(`  waits for the network: the API cannot be reached since ${from}: the supervisor goes on with session abc333 once it can, and tries it again after ${until} at the latest; back already: turbo-run limit-reset`), net);
  sup.lanes['prep-6'].limit = { ...sup.lanes['prep-6'].limit, outage: 5, goesOn: until };
  writeSup(p.root, sup);
  const fifth = run(['status'], p.root, env);
  assert.ok(fifth.includes(`  waits for the network: the connection to the API broke off, outage 5 of 8 with no progress between them: the supervisor goes on with session abc333 at ${until}; at once: turbo-run limit-reset`), fifth);
  sup.lanes['prep-6'].limit = { id: 'abc333', waits: 1, resets: 'Dec 5, 5am (Asia/Bangkok)', until, at: ago(1) };
  // #35: no supervisor runs: nothing waits (a start relaunches a session the stop ended)
  writeSup(p.root, { ...sup, pid: DEAD_PID });
  assert.doesNotMatch(run(['status'], p.root, env), /waits for the account's usage limit/);
  sup.lanes['prep-6'].limit.until = ago(1);
  writeSup(p.root, sup);
  assert.doesNotMatch(run(['status'], p.root, env), /waits for the account's usage limit/);
});

test('#68: status names what a lane stopped on that lost the network for good', (t) => {
  const { p, env } = slotsProject(t);
  const sup = readSup(p.root);
  const key = Object.keys(sup.lanes).find((k) => sup.lanes[k].job === 'phase' && !sup.lanes[k].halted);
  sup.lanes[key].halted = { why: 'network', at: ago(1), error: 'API Error: Connection lost mid-response.' };
  writeSup(p.root, sup);
  const text = run(['status'], p.root, env);
  assert.ok(text.includes(`  stopped (Claude Code keeps losing its connection to the API: API Error: Connection lost mid-response.): check the connection, then try again with turbo-run resume ${key}\n`), text);
  assert.equal(JSON.parse(run(['status', '--json'], p.root, env)).lanes[key].halted.why, 'network', 'a program reads the id');
});

// #55: status showed a prep lane whose helper stood at a permission prompt as any running lane
test('#55: status names a lane whose session stands at a permission prompt, with the command that asks', (t) => {
  const { p, env } = slotsProject(t);
  const sup = readSup(p.root);
  const since = ago(12);
  sup.lanes['prep-6'].prompt = { id: 'abc333', since, call: 'toolu_1', what: 'rm -rf "$OUT"/*', told: false, woke: [], at: null };
  writeSup(p.root, sup);
  const text = run(['status'], p.root, env);
  assert.ok(text.includes(`  waits since ${since} on a permission prompt nobody can see: rm -rf "$OUT"/*; to answer it: claude attach abc333\n`), text);
  sup.lanes['prep-6'].prompt.since = null;
  writeSup(p.root, sup);
  assert.doesNotMatch(run(['status'], p.root, env), /permission prompt/);
});

// #35 (turbo 0.11.10): a usage-limit wait could not be ended before the time Claude Code named, though the owner had
// renewed the limit. limit-reset is the owner's word: it names what it wakes and records the word for the waiting build
// and the supervisor; with nothing waiting it records nothing. It takes no argument, and a lane never runs it.
test('#35: limit-reset names the waits it ends and records the word; with nothing waiting it says so and records nothing; no argument, never a lane\'s', (t) => {
  const { p, env: base } = slotsProject(t);
  const env = { ...base, TURBO_BUILD_LANE: '' };
  const word = path.join(runDirOf(p.root), 'limit-reset.json');
  assert.equal(run(['limit-reset'], p.root, env), 'no session waits for the usage limit or for the network\n');
  assert.equal(fs.existsSync(word), false);
  const sup = readSup(p.root);
  const until = new Date(Date.now() + 3 * 3600000).toISOString();
  sup.lanes['prep-6'].limit = { id: 'abc333', waits: 1, resets: 'Dec 5, 5am (Asia/Bangkok)', until, at: ago(1) };
  writeSup(p.root, sup);
  const before = Date.now();
  assert.deepEqual(run(['limit-reset'], p.root, env).split('\n'), [
    `lane prep-6 (prep of phase 6), session abc333: waited until ${until}; its session goes on at the supervisor's next check`,
    "recorded: the account's usage limit has reset. A session the limit still stops waits again.",
    '',
  ]);
  assert.ok(Date.parse(readJsonFile(word).at) >= before - 1000, 'the word, with its time');
  fs.rmSync(word);
  for (const [args, extra, re] of [
    [['limit-reset', '6'], {}, /^turbo-run limit-reset: it takes no argument \(got "6"\); nothing was done\nusage: turbo-run limit-reset \[--project <root>\]\n$/],
    [['limit-reset', '--now'], {}, /^turbo-run limit-reset: unknown flag --now; nothing was done/],
    [['limit-reset'], { TURBO_LANE: '1' }, /^refused: limit-reset is the owner's: a lane never runs it\n$/],
    [['limit-reset'], { TURBO_BUILD_LANE: '1' }, /^refused: limit-reset is the owner's: a lane never runs it\n$/],
  ]) {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: p.root, env: { ...env, ...extra }, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    assert.equal(r.status, 1, `${args.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, re, args.join(' '));
    assert.equal(fs.existsSync(word), false, `${args.join(' ')}: no word`);
  }
});

// Seen live 2026-12-02: a free-looking slot refused for salvage branches main lacks was named only in the log; the
// owner saw fewer lanes run and no reason.
test('status in slots mode names a slot the supervisor refused, with why, so the owner sees why fewer lanes run', (t) => {
  const { p, env } = slotsProject(t);
  const sup = readSup(p.root);
  const why = 'slot 2 has branches with commits main does not have (turbo-salvage/05-02-20261202T0102Z): nothing was changed';
  writeSup(p.root, { ...sup, slotRefused: { 2: { why, at: '2026-12-02T01:05:00.000Z' } } });
  const text = run(['status'], p.root, env);
  assert.ok(text.includes(`slot 2 not used (refused at 2026-12-02T01:05:00.000Z): ${why}`), text);
  writeSup(p.root, sup);
  assert.doesNotMatch(run(['status'], p.root, env), /not used \(refused/);
});

test('stop in slots mode stops every lane, prep and annotate, and a lane session the daemon never recorded; slots stay (spec §8)', async (t) => {
  const { p, child, slot, env } = slotsProject(t);
  const name = (k) => laneSessionName(p.root, k);
  p.setClaude({ agents: [
    { id: 'abc111', name: name('4'), cwd: slot(1), state: 'working' },
    { id: 'abc333', name: name('prep-6'), cwd: slot(3), state: 'working' },
    { id: 'abc444', name: name('7'), cwd: slot(4), state: 'working' },
    { id: 'other', name: 'someone-else', cwd: slot(1), state: 'working' },
  ] });
  const r = await runAsync(['stop'], p.root, env);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(await exited(child), 'the supervisor is stopped');
  assert.deepEqual(p.claudeCalls().filter((a) => a[0] === 'stop').map((a) => a[1]).sort(), ['abc111', 'abc222', 'abc333', 'abc444']);
  assert.match(r.stdout, /^stopped$/m);
  assert.match(r.stdout, /^their slots and branches stay for review$/m);
  assert.ok(fs.existsSync(slot(1)));
});

test('attend N in slots mode stops only lane N, keeps the supervisor and the other lanes, and prints the slot to open (spec §8, D11)', async (t) => {
  const { p, child, slot, env } = slotsProject(t);
  const dir = path.join(slot(1), '.planning', 'phases', '04-four');
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ['04-01-PLAN.md', '04-01-SUMMARY.md', '04-02-PLAN.md']) fs.writeFileSync(path.join(dir, f), '# plan\n');
  fs.writeFileSync(path.join(runDirOf(p.root), 'phase-p4.json'), JSON.stringify({ phase: '4', done: STEPS.slice(0, STEPS.indexOf('execute')), attempts: {} }));
  p.setClaude({ agents: [
    { id: 'abc111', name: laneSessionName(p.root, '4'), cwd: slot(1), state: 'working' },
    { id: 'late', name: laneSessionName(p.root, '4'), cwd: slot(1), state: 'working' },
    { id: 'abc333', name: laneSessionName(p.root, 'prep-6'), cwd: slot(3), state: 'working' },
  ] });
  let r = await runAsync(['attend', '4'], p.root, env);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(p.claudeCalls().filter((a) => a[0] === 'stop').map((a) => a[1]).sort(), ['abc111', 'late']);
  assert.equal(await exited(child, 300), false, 'the supervisor keeps the other lanes');
  assert.equal(readSup(p.root).pid, child.pid);
  assert.match(r.stdout, /^phase 4: attended in the owner's session; the other lanes keep running; nothing starts, relaunches or wakes phase 4 until turbo-run attend 4 --done$/m);
  assert.ok(r.stdout.includes(`open: cd "${slot(1)}" && claude`), r.stdout);
  assert.match(r.stdout, /^open plans: 04-02$/m);
  assert.match(r.stdout, /^gates: turn off \(/m);
  assert.ok(fs.existsSync(path.join(runDirOf(p.root), 'p4-attend.json')));
  assert.match(run(['status'], p.root, env), new RegExp(`^ {2}attended in the owner's session: cd "${slot(1).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}" && claude \\(hand it back: turbo-run attend 4 --done\\)$`, 'm'));
  r = await runAsync(['attend', '6'], p.root, env);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /phase 6 has no lane in this run \(lanes: 4, 5, prep-6\)/);
});

test('attend N where Claude leads the project: the leading session takes the slot\'s sitting from the project folder: no window to open, whether it has leave for the folder, and the mark names it (v0.13.0)', async (t) => {
  const { p, slot, env } = slotsProject(t);
  const dir = path.join(slot(1), '.planning', 'phases', '04-four');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '04-02-PLAN.md'), '# plan\n');
  fs.writeFileSync(path.join(runDirOf(p.root), 'phase-p4.json'), JSON.stringify({ phase: '4', done: STEPS.slice(0, STEPS.indexOf('execute')), attempts: {} }));
  p.setClaude({ agents: [{ id: 'abc111', name: laneSessionName(p.root, '4'), cwd: slot(1), state: 'working' }] });
  const cfg = path.join(p.root, '.planning', 'turbo', 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfg, 'utf8')), lead: true }));
  agree(p.root, { home: p.env.CLAUDE_CONFIG_DIR, lead: true });
  const me = '11111111-2222-4333-8444-555555555555';
  const attend = (id) => runAsync(['attend', '4'], p.root, { ...env, CLAUDE_CODE_SESSION_ID: id });
  let r = await attend(me);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.includes(`\nwork in: ${slot(1)}\nleave: .claude/settings.local.json does not name the folder ${path.dirname(slot(1))}: Claude Code may ask the user before the work there\n`), r.stdout);
  assert.doesNotMatch(r.stdout, /open: |&& claude/);
  const mark = () => JSON.parse(fs.readFileSync(path.join(runDirOf(p.root), 'p4-attend.json'), 'utf8')).owner;
  assert.equal(mark(), me);
  // the leave given; a later session takes the sitting on
  fs.mkdirSync(path.join(p.root, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(p.root, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { additionalDirectories: [path.dirname(slot(1))] } }));
  const next = '66666666-7777-4888-9999-000000000000';
  r = await attend(next);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^leave: \.claude\/settings\.local\.json names the folder$/m);
  assert.equal(mark(), next);
});

test('resume N in slots mode without a running supervisor clears its stop and arms a relaunch of that lane only (spec §9)', async (t) => {
  const { p, child, env } = slotsProject(t);
  writeSup(p.root, { ...readSup(p.root), pid: null });
  const r = await runAsync(['resume', '5'], p.root, env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^phase 5 cleared; run: turbo-run start$/m);
  const sup = readSup(p.root);
  assert.deepEqual([sup.lanes['5'].halted, sup.lanes['5'].forceRelaunch, sup.lanes['5'].restarts], [undefined, true, 0]);
  assert.equal(sup.lanes['4'].forceRelaunch, undefined);
  assert.deepEqual([sup.pid, sup.halted, sup.lanesMode], [null, false, 'slots']);
  assert.match(run(['status'], p.root, env), /^ {2}relaunch pending \(resume\)$/m);
  assert.equal(pidExists(child.pid), true, 'a process the record no longer names is never killed');
});

test('F5: resume N in slots mode with a running supervisor hands the phase to it: the supervisor and the other lanes keep running', async (t) => {
  const { p, child, env } = slotsProject(t);
  const runDir = runDirOf(p.root);
  fs.writeFileSync(path.join(runDir, 'p5.json'), JSON.stringify({ phase: '5', status: 'failed', at: ago(1) }));
  const before = readSup(p.root);
  for (const args of [['resume', '5'], ['resume', '5', '--start']]) {
    const r = await runAsync(args, p.root, env);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`^phase 5: handed to the running supervisor \\(pid ${child.pid}\\): at its next check it clears the phase and relaunches its lane; the other lanes keep running$`, 'm'));
    assert.doesNotMatch(r.stdout, /stopped supervisor|started supervisor/);
  }
  assert.equal(await exited(child, 300), false, 'the supervisor keeps running');
  assert.deepEqual(readSup(p.root), before, 'supervisor.json is the running supervisor\'s own: untouched');
  assert.ok(fs.existsSync(path.join(runDir, 'p5.json')), 'the supervisor clears the phase itself, between its lane steps');
  assert.equal(readJsonFile(path.join(runDir, 'p5-resume.json')).phase, '5');
  assert.deepEqual(p.claudeCalls(), []);
  assert.match(run(['status'], p.root, env), /^lane 5: [^\n]*\n {2}resume asked: the running supervisor relaunches it at its next check$/m);
  // the hand-back of a sitting in a slot goes the same way: the supervisor clears the mark with the phase
  writeAttend(p.root, '4', { sessionId: 'abc111' });
  const done = await runAsync(['attend', '4', '--done'], p.root, env);
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stdout, /^phase 4: handed to the running supervisor /m);
  assert.ok(fs.existsSync(path.join(runDir, 'p4-resume.json')));
  assert.equal(await exited(child, 300), false);
  // a phase without a lane: only cleared (one the project has: another is refused, test/cli-project-arg.test.mjs)
  fs.mkdirSync(path.join(p.root, '.planning', 'phases', '07-seven'), { recursive: true });
  assert.match((await runAsync(['resume', '7'], p.root, env)).stdout, /^phase 7: handed to the running supervisor \(pid \d+\): at its next check it clears the phase; the other lanes keep running$/m);
});

// #12: a merge held after it went into main (GSD's phase.complete refused it) is redone at the resume, never relaunched
test('resume N of a phase whose merge waits on the owner after it went into main says so: the supervisor redoes the end of the merge', async (t) => {
  const { p, child, env } = slotsProject(t);
  fs.writeFileSync(path.join(runDirOf(p.root), 'p5-merge.json'), JSON.stringify({ v: 1, phase: '5', state: 'needs-owner', afterMerge: true, reason: 'phase.complete failed after the merge of phase 5: x; the merge stays' }));
  const r = await runAsync(['resume', '5'], p.root, env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^phase 5 is merged into main and its close waits: the supervisor checks GSD's verification again and completes the phase when it passes; its lane is not relaunched$/m);
  assert.match(r.stdout, new RegExp(`^phase 5: handed to the running supervisor \\(pid ${child.pid}\\): at its next check it clears the phase and redoes the end of its merge; the other lanes keep running$`, 'm'));
  assert.equal(await exited(child, 300), false, 'the supervisor keeps running');
  // v0.11.5: status says the resume redoes the end of the merge, not that it relaunches the lane
  assert.match(run(['status'], p.root, env), /^lane 5: [^\n]*\n {2}resume asked: the running supervisor checks GSD's verification again and completes the merge when it passes; the lane is not relaunched$/m);
});

// v0.11.5: a phase whose merge waits because GSD's phase.complete refused it: status says so in plain words, with the
// next step, in the owner's language (it said «watch: claude attach …» or «relaunch pending» before)
for (const lang of ['en', 'ru']) {
  test(`status (${lang}): a merge held because GSD refused to complete the phase is said in plain words with the next step`, (t) => {
    const { p, env } = slotsProject(t, { lang });
    fs.writeFileSync(path.join(runDirOf(p.root), 'p4-merge.json'), JSON.stringify({ v: 1, phase: '4', state: 'needs-owner', afterMerge: true, mergeSha: 'a'.repeat(40), reason: 'phase.complete failed after the merge of phase 4: Gaps found in 04-VERIFICATION.md; the merge stays' }));
    fs.writeFileSync(path.join(runDirOf(p.root), 'p5-merge.json'), JSON.stringify({ v: 1, phase: '5', state: 'needs-owner', afterMerge: false, reason: 'merging phase 5 into main failed: conflict; nothing was merged' }));
    const text = run(['status'], p.root, env);
    const line = lang === 'ru'
      ? '  влита в основную ветку, но GSD отказался завершить фазу 4: Gaps found in 04-VERIFICATION.md. Исправьте это в основной ветке, затем запустите turbo-run resume 4; остальные фазы идут дальше'
      : '  merged into the main branch, but GSD refused to complete phase 4: Gaps found in 04-VERIFICATION.md. Fix that in the main branch, then run turbo-run resume 4; the other phases go on';
    assert.ok(text.split(/\r?\n/).includes(line), text);
    assert.doesNotMatch(text, /claude attach abc111/, 'not the generic watch line');
    assert.doesNotMatch(text, /GSD refused to complete phase 5|GSD отказался завершить фазу 5/, 'nothing was merged: not a refused close');
  });
}

// Issue #50: an integrate that took main's copy over the lane's own edits of the shared planning files is said under
// the phase's lane (and so in turbo-run brief, which quotes status)
test('status: #50 a phase lane whose integrate dropped its edits of the shared planning files says so under its lane', (t) => {
  const { p, env } = slotsProject(t);
  fs.writeFileSync(path.join(runDirOf(p.root), 'p4-integrate.json'), JSON.stringify({ phase: '4', state: 'integrated', dropped: [{ file: '.planning/ROADMAP.md', hunks: 3, entries: ['999.1: Alpha', '999.2: Beta'] }, { file: '.planning/REQUIREMENTS.md', hunks: 2 }] }));
  const text = run(['status'], p.root, env);
  assert.match(text, /^ {2}watch: claude attach abc111\n {2}integrate took main's copy of ROADMAP\.md \(2 entries «999\.1: Alpha», «999\.2: Beta»\), REQUIREMENTS\.md \(2 hunks\): the lane's own edits of them are dropped \(turbo's rule\); the phase's results stay in its directory$/m);
  assert.equal(text.split(/\r?\n/).filter((l) => l.includes('integrate took main')).length, 1, 'lane 5 has no record');
});

// v0.11.14 (live run 2026-12-07): status did not say that the only phase of the range was parked
test('status: the parked phases, each with the command that takes it back; one closed by its merge is left out', (t) => {
  const { p, env } = slotsProject(t);
  fs.writeFileSync(path.join(runDirOf(p.root), 'parked.json'), JSON.stringify({ 45: { at: '2026-12-03T10:00:00.000Z', by: 'session' }, 7: { at: '2026-12-01T10:00:00.000Z', by: 'pane' }, 3: { at: '2026-11-01T10:00:00.000Z', by: 'pane' } }));
  fs.writeFileSync(path.join(runDirOf(p.root), 'p3-merge.json'), JSON.stringify({ v: 1, phase: '3', state: 'merged', completed: true }));
  const lines = run(['status'], p.root, env).split(/\r?\n/).filter((l) => l.startsWith('parked: '));
  assert.deepEqual(lines, [
    'parked: phase 7 since 2026-12-01T10:00:00.000Z: turbo never starts it while it is parked, and the phases after it do not wait for it (take it back: turbo-run park 7 --undo)',
    'parked: phase 45 since 2026-12-03T10:00:00.000Z: turbo never starts it while it is parked, and the phases after it do not wait for it (take it back: turbo-run park 45 --undo)',
  ]);
});

// v0.11.14 (live run 2026-12-07: `start --only 45` with 45 parked days before): start says so before its supervisor
// starts (bin/turbo-run.mjs warnAllParked, GSD's phase list through the fake gsd-tools), where parking holds: a
// slots-mode run, so a git project whose slots start builds (in a temp folder, trusted in the test's Claude home)
function parkedStartProject(t) {
  const p = fakeProject({ phases: [{ number: '44', name: 'four', phase_complete: true }, { number: '45', name: 'five', phase_complete: false }], config: { notify: { desktop: false, telegram: false }, lanes: { mode: 'slots', dir: path.join(tmpDir('parked-slots'), 'app.turbo') } } });
  t.after(() => {
    const pid = readSup(p.root)?.pid;
    if (pid) try { process.kill(pid); } catch { /* gone */ }
  });
  const git = (...a) => execFileSync('git', a, { cwd: p.root, env: ISOLATED, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  fs.writeFileSync(path.join(p.root, '.gitignore'), 'claude-home/\nempty-home/\n.claude/\n');
  fs.writeFileSync(path.join(p.root, '.planning', 'turbo', '.gitignore'), 'run/\nlogs/\nlocks/\n');
  fs.writeFileSync(path.join(p.root, '.planning', 'ROADMAP.md'), '# Roadmap\n');
  git('init', '-q', '-b', 'main');
  yes(p.root);
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  git('config', 'commit.gpgsign', 'false');
  git('add', '-A');
  git('commit', '-q', '-m', 'project');
  fs.writeFileSync(path.join(p.root, 'claude-home', '.claude.json'), `${JSON.stringify({ projects: {} }, null, 2)}\n`);
  fs.mkdirSync(runDirOf(p.root), { recursive: true });
  fs.writeFileSync(path.join(runDirOf(p.root), 'parked.json'), JSON.stringify({ 45: { at: '2026-12-03T10:00:00.000Z', by: 'session' } }));
  return p;
}

test('start (slots mode, doctor full): every unfinished phase of the range parked → a warning with the undo command', async (t) => {
  const p = parkedStartProject(t);
  const r = await runAsync(['start', '--only', '45'], p.root, p.env);
  assert.doesNotMatch(r.stdout, /needs full mode/, r.stdout + r.stderr);
  assert.match(r.stdout, /^warn every unfinished phase of phases 45–45 is parked \(45\): the supervisor starts none of them; take one back first: turbo-run park 45 --undo$/m, r.stdout + r.stderr);
});

test('start: no parked warning where parking holds nothing (doctor safe: one lane in this checkout, which launches a parked phase)', async (t) => {
  const p = parkedStartProject(t);
  const home = path.join(p.root, 'empty-home');
  agree(p.root, { home });
  fs.mkdirSync(home, { recursive: true });
  const r = await runAsync(['start', '--only', '45'], p.root, { ...p.env, CLAUDE_CONFIG_DIR: home });
  assert.match(r.stdout, /^warn lanes\.mode slots needs full mode/m, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /is parked/);
});

// #01123 (seen live 2026-12-17): «warn lane-slots lane-1 broken; …» and «slots: git config in …\lane-1 failed: fatal: bad
// config line 1 in file .git/config; nothing was started» after a hard restart zeroed three slots' configs
test('start rebuilds a slot\'s .git/config a hard restart left all zero bytes, says so in its output and the supervisor log, and starts', async (t) => {
  const p = parkedStartProject(t);
  const config = loadConfig(p.root);
  setupSlots(p.root, config, { env: ISOLATED, claudeJson: path.join(p.root, 'claude-home', '.claude.json') });
  fs.writeFileSync(path.join(slotPath(p.root, config, 1), '.git', 'config'), Buffer.alloc(334));
  const r = await runAsync(['start', '--only', '45'], p.root, p.env);
  const line = 'lane-1: its git settings (.git/config) were 334 zero bytes, most likely cut short by a hard restart; rebuilt as its clone first wrote them';
  assert.ok(r.stdout.split(/\r?\n/).includes(line), r.stdout + r.stderr);
  assert.doesNotMatch(r.stderr, /nothing was started/);
  assert.match(r.stdout, /^started supervisor pid \d+/m, r.stdout + r.stderr);
  assert.match(logOf(p.root), new RegExp(`Z slots: ${line.replace(/[.()]/g, '\\$&')}\\n`));
});

test('v0.11.5: closeRefused reads GSD\'s words from a merge held after it went into main, and nothing else', () => {
  const held = (reason, extra = {}) => ({ state: 'needs-owner', afterMerge: true, reason, ...extra });
  assert.equal(closeRefused(held('phase.complete failed after the merge of phase 4: Gaps found; the merge stays')), 'Gaps found');
  assert.equal(closeRefused(held('phase 4 is merged into main, but GSD does not complete it yet: its verification is gaps_found (fix the gaps); the merge stays')), 'its verification is gaps_found (fix the gaps)');
  assert.equal(closeRefused(held('the push request for main after phase 4 failed: x; the merge stays')), null);
  assert.equal(closeRefused(held('phase.complete failed after the merge of phase 4: x; the merge stays', { afterMerge: false })), null);
  assert.equal(closeRefused({ ...held('phase.complete failed after the merge of phase 4: x; the merge stays'), state: 'merging' }), null);
  assert.equal(closeRefused(null), null);
});

test('review: attend cancels a resume the supervisor has not taken (it would clear the new mark); status without a supervisor says when a resume is taken; a plan-only or halted supervisor is not handed one', async (t) => {
  const { p, child, env } = slotsProject(t);
  const runDir = runDirOf(p.root);
  const dir = path.join(path.dirname(p.root), `${path.basename(p.root)}.turbo`, 'lane-1', '.planning', 'phases', '04-four');
  fs.mkdirSync(dir, { recursive: true });
  for (const f of ['04-01-PLAN.md', '04-01-SUMMARY.md', '04-02-PLAN.md']) fs.writeFileSync(path.join(dir, f), '# plan\n');
  fs.writeFileSync(path.join(runDir, 'phase-p4.json'), JSON.stringify({ phase: '4', done: STEPS.slice(0, STEPS.indexOf('execute')), attempts: {} }));
  assert.equal((await runAsync(['resume', '4'], p.root, env)).code, 0);
  const r = await runAsync(['attend', '4'], p.root, { ...env, CLAUDE_CODE_SESSION_ID: 'owner-session-2' });
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^cancelled the resume of phase 4 that the supervisor had not taken yet$/m);
  assert.equal(fs.existsSync(path.join(runDir, 'p4-resume.json')), false);
  // slots mode: a session outside the lane's slot is not the sitting (the skill runs attend again in the slot)
  assert.equal(readJsonFile(path.join(runDir, 'p4-attend.json')).owner, null);
  const slot = path.dirname(path.dirname(path.dirname(dir)));
  const again = await runAsync(['attend', '4', '--project', p.root], slot, { ...env, CLAUDE_CODE_SESSION_ID: 'owner-session-3' });
  assert.equal(again.code, 0, again.stderr);
  assert.equal(readJsonFile(path.join(runDir, 'p4-attend.json')).owner, 'owner-session-3', 'the session in the slot');
  // no supervisor runs: a request left is taken when one starts
  assert.equal((await runAsync(['resume', '5'], p.root, env)).code, 0);
  writeSup(p.root, { ...readSup(p.root), pid: null });
  assert.match(run(['status'], p.root, env), /^lane 5: [^\n]*\n {2}resume asked: taken when the supervisor starts \(turbo-run start\)$/m);
  // a plan-only run never steps a phase lane, a halted supervisor takes nothing more: the resume goes the old way
  for (const [mark, daemon] of [[{ planOnly: true }, child], [{ halted: true }, sleeper(t)]]) {
    writeSup(p.root, { ...readSup(p.root), pid: daemon.pid, updatedAt: ago(0), planOnly: undefined, halted: false, ...mark });
    const old = await runAsync(['resume', '5'], p.root, env);
    assert.equal(old.code, 0, old.stderr);
    assert.match(old.stdout, /^phase 5 cleared; run: turbo-run start$/m, JSON.stringify(mark));
    assert.equal(fs.existsSync(path.join(runDir, 'p5-resume.json')), false, 'done here: no request is left');
    assert.ok(await exited(daemon), 'stopped as before');
  }
});

test('start in slots mode builds the slots before any supervisor; when none can be built it starts nothing (Stage 4 L1)', async () => {
  const p = fakeProject({ config: { notify: { desktop: false, telegram: false }, lanes: { mode: 'slots' } } }); // not a git repository
  const r = await runAsync(['start'], p.root, p.env);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /^slots: .*nothing was started$/m);
  assert.equal(readSup(p.root), null);
});

test('start --plan-only needs slots mode; a start without it clears a kept plan-only mark (Stage 4 L1, reconcile R10)', async (t) => {
  const p = fakeProject({ phases: [{ number: '4', name: 'four', phase_complete: true }] });
  let r = await runAsync(['start', '--plan-only'], p.root, p.env);
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, /^start --plan-only needs lanes\.mode slots \(this project runs lanes\.mode checkout\); nothing was started$/m);
  assert.equal(readSup(p.root), null);
  t.after(() => { const pid = readSup(p.root)?.pid; if (pid) try { process.kill(pid); } catch { /* gone */ } });
  writeSup(p.root, { pid: null, finished: false, halted: true, planOnly: true, lane: null });
  r = await runAsync(['start'], p.root, p.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const sup = await waitFor(() => { const s = readSup(p.root); return s?.finished && s.pid === null ? s : null; }, 15000);
  assert.ok(sup, logOf(p.root));
  assert.equal(sup.planOnly, undefined);
});

// Gap 2 (v0.4.0): the run comes back after a reboot. turbo-run stop leaves the owner's mark; start --autostart, what
// autostart on registers for the logon, starts only a run that was going when the machine went down.
const stopMarkOf = (root) => path.join(runDirOf(root), 'owner-stop.json');

test('stop leaves the owner\'s stop mark; start --autostart then starts nothing and logs why; the owner\'s start clears the mark (Gap 2)', async (t) => {
  const p = fakeProject({ phases: [{ number: '4', name: 'four', phase_complete: true }] });
  t.after(() => { const pid = readSup(p.root)?.pid; if (pid) try { process.kill(pid); } catch { /* gone */ } });
  writeSup(p.root, { pid: null, finished: false, halted: false, lane: null });
  const stop = await runAsync(['stop'], p.root, p.env);
  assert.equal(stop.code, 0, stop.stderr);
  assert.ok(readJsonFile(stopMarkOf(p.root))?.at, 'the mark names when');
  const r = await runAsync(['start', '--autostart'], p.root, p.env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^autostart: nothing started: the run was stopped by the owner at \S+ \(turbo-run stop\)$/m);
  assert.match(logOf(p.root), /autostart: nothing started: the run was stopped by the owner/);
  assert.equal(readSup(p.root).pid, null);
  assert.ok(!p.claudeCalls().some((a) => a[0] === '--bg'));
  const own = await runAsync(['start'], p.root, p.env);
  assert.equal(own.code, 0, own.stdout + own.stderr);
  assert.equal(fs.existsSync(stopMarkOf(p.root)), false, 'the owner started it again');
  assert.ok(await waitFor(() => { const s = readSup(p.root); return s?.finished && s.pid === null ? s : null; }, 15000), logOf(p.root));
  // a finished run is not started at logon either, nor a project that never ran one
  const fin = await runAsync(['start', '--autostart'], p.root, p.env);
  assert.match(fin.stdout, /^autostart: nothing started: the run finished$/m);
  const never = fakeProject();
  assert.match((await runAsync(['start', '--autostart'], never.root, never.env)).stdout, /^autostart: nothing started: no run was ever started in this project$/m);
});

test('start --autostart takes up a run that was going when the machine went down: the supervisor starts and relaunches the lane whose session failed (Gap 2)', async (t) => {
  const p = fakeProject({ phases: [{ number: '4', name: 'four', phase_complete: false }], config: { notify: { desktop: false, telegram: false }, poll_seconds: 5 } });
  t.after(() => { const pid = readSup(p.root)?.pid; if (pid) try { process.kill(pid); } catch { /* gone */ } });
  // the dead supervisor's pid and heartbeat, its lane's session listed failed after the reboot
  p.setClaude({ agents: [{ id: 'old111', name: laneSessionName(p.root, '4'), cwd: p.root, state: 'failed' }] });
  writeSup(p.root, { pid: DEAD_PID, updatedAt: ago(60), finished: false, halted: false, lane: { phase: '4', sessionId: 'old111', restarts: 3, launchedAt: ago(70), fingerprint: 'x', mode: 'full', notified: {} } });
  const r = await runAsync(['start', '--autostart'], p.root, p.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^autostart: the run was going when the machine went down; starting the supervisor$/m);
  assert.match(r.stdout, /started supervisor pid \d+/);
  const sup = await waitFor(() => { const s = readSup(p.root); return s?.pid && s.lane?.sessionId === 'abcdef123456' ? s : null; }, 15000);
  assert.ok(sup, logOf(p.root));
  assert.deepEqual([sup.halted, sup.lane.restarts, sup.takeover], [false, 0, undefined]);
  assert.match(logOf(p.root), /phase 4: session old111 failed before this supervisor started \(a reboot, a crash or a halt\); relaunching it \(continuation\)/);
  assert.ok(p.claudeCalls().some((a) => a[0] === '--bg' && a.join(' ').includes('--resume')), JSON.stringify(p.claudeCalls()));
  const stop = await runAsync(['stop'], p.root, p.env);
  assert.equal(stop.code, 0, stop.stderr);
});

test('start --autostart takes no range flags; autostart without on, off or status is a usage error that changes nothing (Gap 2)', async () => {
  const p = fakeProject();
  const r = await runAsync(['start', '--autostart', '--only', '4'], p.root, p.env);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /start --autostart takes no range flags/);
  const a = await runAsync(['autostart'], p.root, p.env);
  assert.equal(a.code, 1);
  assert.match(a.stderr, /^usage: turbo-run autostart on\|off\|status/m);
  assert.deepEqual(p.claudeCalls(), []);
});

test('the owner\'s start of a run that still goes removes a stop mark a failed stop left behind (review m10)', async (t) => {
  const p = fakeProject();
  const child = sleeper(t);
  writeSup(p.root, { pid: child.pid, updatedAt: ago(0), finished: false, halted: false, lane: null });
  fs.writeFileSync(stopMarkOf(p.root), JSON.stringify({ at: ago(1) }));
  const r = await runAsync(['start'], p.root, p.env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^already running \(pid \d+\)$/m);
  assert.equal(fs.existsSync(stopMarkOf(p.root)), false);
});

test('a start at logon that fails says why in the supervisor log, where the owner looks (review m9)', async () => {
  const p = fakeProject();
  writeSup(p.root, { pid: null, finished: false, halted: false, lane: null });
  fs.writeFileSync(path.join(p.root, '.planning', 'turbo', 'config.json'), '{ broken');
  const r = await runAsync(['start', '--autostart'], p.root, p.env);
  assert.equal(r.code, 1);
  const log = logOf(p.root);
  assert.match(log, /autostart: the run was going when the machine went down; starting the supervisor/);
  assert.match(log, /autostart: invalid turbo config /);
});

test('resume clears the owner\'s stop mark: the owner goes on with the run (Gap 2)', () => {
  const p = fakeProject({ phases: [{ number: '4', name: 'four', phase_complete: false }] });
  writeSup(p.root, { pid: null, finished: false, halted: false, lane: { phase: '4', sessionId: 'old111', restarts: 0, launchedAt: ago(5) } });
  fs.writeFileSync(stopMarkOf(p.root), JSON.stringify({ at: ago(1) }));
  run(['resume', '4'], p.root, p.env);
  assert.equal(fs.existsSync(stopMarkOf(p.root)), false);
});

test('status in the owner\'s session says how to come back to it after a crash, in the owner\'s language; never in a lane or outside a session (Gap 1)', () => {
  const p = fakeProject();
  writeSup(p.root, { pid: null, finished: false, halted: false, lane: null });
  const sid = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0';
  const back = `back to this chat: claude -r (pick it by its title) or claude --resume ${sid}`;
  assert.ok(run(['status'], p.root, { ...p.env, CLAUDE_CODE_SESSION_ID: sid, TURBO_LANE: '' }).split(/\r?\n/).includes(back));
  fs.writeFileSync(path.join(p.root, '.planning', 'turbo', 'config.json'), JSON.stringify({ lang: 'ru', notify: { desktop: false, telegram: false }, lanes: { mode: 'checkout' } }));
  assert.ok(run(['status'], p.root, { ...p.env, CLAUDE_CODE_SESSION_ID: sid, TURBO_LANE: '' }).split(/\r?\n/).includes(`вернуться в этот чат: claude -r (выбрать по названию) или claude --resume ${sid}`));
  const { CLAUDE_CODE_SESSION_ID: _drop, ...outside } = p.env;
  assert.doesNotMatch(run(['status'], p.root, outside), /claude --resume/);
  assert.doesNotMatch(run(['status'], p.root, { ...p.env, CLAUDE_CODE_SESSION_ID: sid, TURBO_LANE: '1' }), /claude --resume/);
  assert.doesNotMatch(run(['status'], p.root, { ...p.env, CLAUDE_CODE_SESSION_ID: 'x; rm -rf ~' }), /claude --resume/);
});

// A supervisor.json a machine crash damaged (seen: 526 NUL bytes after a bugcheck) is never read as "never started":
// status, status --json, view --json and doctor say it is damaged; the owner's start and resume keep it aside and rebuild
// the lane; attend refuses until then; stop and start at logon leave it to the owner's start.
const DAMAGED = [['zero bytes', '', 'empty (0 bytes)'], ['NUL bytes', Buffer.alloc(526), '526 zero bytes'], ['truncated JSON', '{"pid": 40164, "lane": {"phase": "4", "sess', 'not JSON (43 bytes)']];
const damageSup = (root, content) => {
  fs.mkdirSync(runDirOf(root), { recursive: true });
  fs.writeFileSync(path.join(runDirOf(root), 'supervisor.json'), content);
};
const asideOf = (root) => fs.readdirSync(runDirOf(root)).filter((n) => n.startsWith('supervisor.json.damaged-'));

test('a damaged supervisor.json (zero bytes, NUL bytes, truncated JSON): status, status --json, view --json and doctor say so, never "never started"', async () => {
  const p = fakeProject();
  for (const [name, content, why] of DAMAGED) {
    damageSup(p.root, content);
    const status = run(['status'], p.root, p.env);
    assert.match(status, new RegExp(`^supervisor: state damaged \\(supervisor\\.json: ${why.replace(/[()]/g, '\\$&')}, last changed \\S+\\), most likely by a machine crash; nothing runs the lanes\\. turbo-run start keeps the file aside and rebuilds the lanes from the slots and the lane sessions$`, 'm'), name);
    assert.doesNotMatch(status, /never started/, name);
    const json = JSON.parse(run(['status', '--json'], p.root, p.env));
    assert.deepEqual([json.running, json.damaged.why], [false, why], name);
    const view = JSON.parse(run(['view', '--json'], p.root, p.env));
    assert.equal(view.supervisor.damaged.why, why, name);
    assert.match(run(['view'], p.root, p.env), /^Run — supervisor state damaged \(likely a machine crash\) — run turbo-run start, it rebuilds the lanes$/m, name);
    const doctor = await runAsync(['doctor'], p.root, p.env);
    assert.match(doctor.stdout, new RegExp(`^warn supervisor-state supervisor\\.json is damaged \\(${why.replace(/[()]/g, '\\$&')}\\), most likely by a machine crash: turbo-run start keeps it aside and rebuilds the lanes$`, 'm'), name);
  }
  // stop changes nothing in it
  const stop = await runAsync(['stop'], p.root, p.env);
  assert.equal(stop.code, 0, stop.stderr);
  assert.match(stop.stdout, /^supervisor\.json is damaged \(not JSON \(43 bytes\)\): kept as it is; turbo-run start keeps it aside and rebuilds the lanes$/m);
  assert.deepEqual(asideOf(p.root), []);
  // a healthy project still reads as never started
  assert.match(run(['status'], fakeProject().root, p.env), /^supervisor: not running \(never started\)$/m);
});

test('the owner\'s start over a damaged supervisor.json keeps it aside, rebuilds the lane of this checkout from its session and record, says so, and the supervisor takes the lane up', async (t) => {
  const p = fakeProject({ phases: [{ number: '4', name: 'four', phase_complete: false }], config: { notify: { desktop: false, telegram: false }, poll_seconds: 5 } });
  t.after(() => { const pid = readSup(p.root)?.pid; if (pid) try { process.kill(pid); } catch { /* gone */ } });
  p.setClaude({ agents: [{ id: 'old111', name: laneSessionName(p.root, '4'), cwd: p.root, state: 'failed' }] });
  fs.mkdirSync(runDirOf(p.root), { recursive: true });
  fs.writeFileSync(path.join(runDirOf(p.root), 'p4.json'), JSON.stringify({ phase: '4', status: 'running', reason: '', sessionId: 'old111', at: ago(70) }));
  damageSup(p.root, Buffer.alloc(526));
  const r = await runAsync(['start'], p.root, p.env);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  const [aside] = asideOf(p.root);
  assert.match(aside, /^supervisor\.json\.damaged-\d{8}T\d{6}Z$/);
  assert.deepEqual(fs.readFileSync(path.join(runDirOf(p.root), aside)), Buffer.alloc(526), 'kept, never deleted');
  assert.ok(r.stdout.includes(`supervisor.json was damaged (526 zero bytes; most likely a machine crash): kept as .planning/turbo/run/${aside}\n`), r.stdout);
  assert.match(r.stdout, /^recovered phase 4 in this checkout; session old111 is failed: the supervisor resumes the lane in a new session$/m);
  assert.match(r.stdout, /^not recovered: the run's range and plan-only mark \(the supervisor now runs the whole milestone\), restart counts and sent-notification marks$/m);
  assert.match(r.stdout, /started supervisor pid \d+/);
  assert.match(logOf(p.root), /recovery: recovered phase 4 in this checkout; session old111 is failed/);
  // the supervisor took the rebuilt lane over: a continuation in place of the failed session, never a fresh phase
  const sup = await waitFor(() => { const s = readSup(p.root); return s?.pid && s.lane?.sessionId === 'abcdef123456' ? s : null; }, 15000);
  assert.ok(sup, logOf(p.root));
  assert.match(logOf(p.root), /phase 4: session old111 failed before this supervisor started \(a reboot, a crash or a halt\); relaunching it \(continuation\)/);
  assert.ok(p.claudeCalls().some((a) => a[0] === '--bg' && a.join(' ').includes('--resume')), JSON.stringify(p.claudeCalls()));
  const stop = await runAsync(['stop'], p.root, p.env);
  assert.equal(stop.code, 0, stop.stderr);
});

test('resume over a damaged supervisor.json rebuilds first and arms the phase\'s lane; attend refuses until a start rebuilt it; an unreadable one is refused, never moved', async () => {
  const p = fakeProject({ phases: [{ number: '4', name: 'four', phase_complete: false }] });
  p.setClaude({ agents: [{ id: 'old111', name: laneSessionName(p.root, '4'), cwd: p.root, state: 'blocked' }] });
  damageSup(p.root, '{"pid": 40164, "lane": {"phase": "4", "sess');
  const attend = await runAsync(['attend', '4'], p.root, p.env);
  assert.equal(attend.code, 1);
  assert.match(attend.stderr, /^supervisor\.json is damaged \(not JSON \(43 bytes\)\), most likely by a machine crash: no lane is known to attend; nothing was stopped\. Run turbo-run start first/m);
  assert.deepEqual(asideOf(p.root), []);
  const r = await runAsync(['resume', '4'], p.root, p.env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^recovered phase 4 in this checkout; session old111 runs: the supervisor adopts it$/m);
  assert.match(r.stdout, /^phase 4 cleared; run: turbo-run start$/m);
  assert.equal(asideOf(p.root).length, 1);
  const sup = readSup(p.root);
  assert.deepEqual([sup.lane.phase, sup.lane.sessionId, sup.lane.forceRelaunch, sup.pid], ['4', 'old111', true, null]);
  // unreadable (here: a directory): start refuses and moves nothing
  const q = fakeProject();
  fs.mkdirSync(path.join(runDirOf(q.root), 'supervisor.json'), { recursive: true });
  const s = await runAsync(['start'], q.root, q.env);
  assert.equal(s.code, 1, s.stdout);
  assert.match(s.stderr, /^supervisor\.json cannot be read: unreadable \(E[A-Z]+\); nothing was started or changed: look at /m);
  assert.deepEqual(asideOf(q.root), []);
  assert.ok(!q.claudeCalls().some((a) => a[0] === '--bg'));
});

test('start over a damaged supervisor.json refuses while daemon.lock names a live daemon; an unreadable one draws no damaged state in the view (review)', async (t) => {
  const p = fakeProject();
  damageSup(p.root, Buffer.alloc(526));
  const holder = sleeper(t);
  writeLock(p.root, { pid: holder.pid, at: ago(1) });
  t.after(() => { const pid = readSup(p.root)?.pid; if (pid) try { process.kill(pid); } catch { /* gone */ } });
  const r = await runAsync(['start'], p.root, { ...p.env, TURBO_UPTIME_SECONDS: LONG_UP.TURBO_UPTIME_SECONDS });
  assert.equal(r.code, 1, r.stdout);
  assert.match(r.stderr, new RegExp(`^supervisor\\.json is damaged \\(526 zero bytes\\), but daemon\\.lock names pid ${holder.pid}, which still runs \\(since \\S+\\): nothing was started or changed\\. Run turbo-run stop, then start again$`, 'm'));
  assert.deepEqual(asideOf(p.root), []);
  assert.ok(!p.claudeCalls().some((a) => a[0] === '--bg'));
  // a lock from before the machine started names no daemon of this boot (its pid is another process now): the start
  // recovers and goes on
  writeLock(p.root, { pid: holder.pid, at: ago(120) });
  const after = await runAsync(['start'], p.root, { ...p.env, TURBO_UPTIME_SECONDS: '600' });
  assert.match(after.stdout, /^supervisor\.json was damaged \(526 zero bytes; most likely a machine crash\)/m, after.stdout + after.stderr);
  // unreadable: status says so plainly, the view shows no damaged state
  const q = fakeProject();
  fs.mkdirSync(path.join(runDirOf(q.root), 'supervisor.json'), { recursive: true });
  assert.match(run(['status'], q.root, q.env), /^supervisor: state cannot be read now \(supervisor\.json: unreadable \(E[A-Z]+\)\); look again in a moment; if it stays so, check the file and the disk$/m);
  assert.equal(JSON.parse(run(['view', '--json'], q.root, q.env)).supervisor, null);
});

test('start --autostart over a damaged supervisor.json starts nothing, leaves the file to the owner\'s start and has the owner told (Gap 2)', async () => {
  const p = fakeProject({ config: { notify: { desktop: false, telegram: false } } });
  damageSup(p.root, Buffer.alloc(526));
  const r = await runAsync(['start', '--autostart'], p.root, p.env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^autostart: nothing started: supervisor\.json is damaged \(526 zero bytes\); the owner's turbo-run start rebuilds the lanes$/m);
  assert.deepEqual(asideOf(p.root), []);
  assert.match(logOf(p.root), /watchdog: supervisor\.json is damaged \(526 zero bytes, last changed \S+\), most likely by a machine crash; nothing runs the lanes until the owner's turbo-run start rebuilds it \(seen by autostart at logon\)/);
  assert.ok(!p.claudeCalls().some((a) => a[0] === '--bg'));
});
