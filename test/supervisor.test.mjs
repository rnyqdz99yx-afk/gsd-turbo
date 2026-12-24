import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir, tmpGitRepo } from './helpers/tmp.mjs';
import { tick, runDaemon, resumableLane, placeOf, wakePrompt } from '../lib/supervisor.mjs';
import { answerWakePrompt, stallWakePrompt } from '../lib/wake.mjs';
import { DEFAULTS } from '../lib/config.mjs';
import { writeLaneStatus, readLaneStatus } from '../lib/run-status.mjs';
import { laneSessionName, parseAgents, projectHash } from '../lib/claude.mjs';
import { clearAttend, writeAttend } from '../lib/attend.mjs';
import { LEAN_EXECUTOR_REFS } from '../lib/lane-prompt.mjs';
import { pinLean } from '../lib/phase-progress.mjs';

// lane temp directories live under turbo's own directory: a throwaway one for this file
const HOME = tmpDir('home');
process.env.CLAUDE_CONFIG_DIR = HOME;
const laneBase = (root) => path.join(HOME, 'turbo', 'tmp', projectHash(root, 16));

function harness({ phases, agents = [], git = false }) {
  const root = git ? tmpGitRepo() : tmpDir('sup');
  fs.mkdirSync(path.join(root, '.planning'));
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const h = {
    root, phases, agents, launched: [], removed: [], notes: [], logs: [], fp: 'A',
    advance(min) { clock += min * 60000; },
  };
  let n = 0;
  h.ctx = {
    root, config: structuredClone(DEFAULTS), turboRun: 'node x',
    deps: {
      loadPhases: () => h.phases,
      claude: {
        launchBg: (opts, cwd) => { const id = `s${++n}`; h.launched.push({ id, cwd, ...opts }); h.agents.push({ id, name: opts.name, cwd, state: 'working' }); return id; },
        list: () => h.agents,
        stop: () => {},
        rm: (id) => {
          h.removed.push(id);
          if (!h.agents.some((a) => a.id === id)) throw new Error(`claude rm failed: no session ${id}`);
          h.agents = h.agents.filter((a) => a.id !== id);
        },
      },
      fingerprint: () => h.fp,
      notify: async (key, vars) => { h.notes.push({ key, vars }); },
      now: () => new Date(clock),
      log: (line) => { h.logs.push(line); },
    },
  };
  return h;
}
const P = (number, deps = [], complete = false, verification = null) => ({ number, deps, complete, verification });
// checked off in the ROADMAP and fully implemented, but GSD reports it unfinished
const C = (number, deps = [], verification = 'stale') => ({ number, deps, complete: false, closed: true, verification });
const fresh = () => ({ lane: null, finished: false, halted: false });
const SKIPPED = /^skipped phases /;

test('launches the next ready phase', async () => {
  const h = harness({ phases: [P('1', [], true), P('2', ['1'])] });
  const s = await tick(fresh(), h.ctx);
  assert.equal(s.lane.phase, '2');
  assert.equal(h.launched.length, 1);
  assert.match(h.launched[0].prompt, /--only 2/);
  assert.equal(h.launched[0].cwd, h.root);
});

test('a launch creates the lane\'s own temp directory outside the checkout, empties a stale one, and hands it to the session and its rules', async () => {
  const h = harness({ phases: [P('2')], git: true });
  const dir = path.join(laneBase(h.root), 'p2');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'stale.json'), '{}'); // left by an earlier session of the phase
  await tick(fresh(), h.ctx);
  assert.equal(h.launched[0].tmpDir, dir);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.ok(h.launched[0].systemPrompt.includes(dir.replace(/\\/g, '/')), h.launched[0].systemPrompt);
  assert.ok(!fs.existsSync(path.join(h.root, '.planning', 'turbo', 'run', 'tmp')), 'nothing in the working tree');
  assert.ok(!fs.existsSync(path.join(h.root, '.git', 'turbo')), 'nothing in the git directory');
});

test('a stale temp directory that cannot be removed is logged and the lane launches with it: never a launch failure', async () => {
  const h = harness({ phases: [P('2')], git: true });
  const base = laneBase(h.root);
  const outside = tmpDir('outside');
  fs.writeFileSync(path.join(outside, 'precious.txt'), 'x');
  fs.mkdirSync(base, { recursive: true });
  fs.symlinkSync(outside, path.join(base, 'p2'), process.platform === 'win32' ? 'junction' : 'dir'); // refused
  const s = await tick(fresh(), h.ctx);
  assert.equal(h.launched.length, 1);
  assert.equal(s.lane.sessionId, 's1');
  assert.equal(s.launchFailures, undefined);
  assert.ok(h.logs.some((l) => /^lane temp directory .*p2 kept: .*not removed/.test(l)), h.logs.join('\n'));
  assert.ok(fs.existsSync(path.join(outside, 'precious.txt')));
});

test('the lane\'s temp directory stays while its session lives or waits, and goes once the supervisor finished the lane and removed the session', async () => {
  const h = harness({ phases: [P('2'), P('3', ['2'])], git: true });
  let s = await tick(fresh(), h.ctx);
  const dir = path.join(laneBase(h.root), 'p2');
  fs.writeFileSync(path.join(dir, 'scratch.txt'), 'x');
  writeLaneStatus(h.root, '2', 'done', { reason: 'closed', at: '2026-01-01T00:00:00.000Z' }); // lane-status 2 done: the session still runs
  s = await tick(s, h.ctx);
  assert.ok(fs.existsSync(path.join(dir, 'scratch.txt')), 'the session is still alive');
  h.agents[0].state = 'blocked'; // it finished its turn
  h.phases[0].complete = true;
  s = await tick(s, h.ctx);
  assert.deepEqual(h.removed, ['s1']);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(s.lane, null);
});

test('adopts an already running session with the lane name instead of launching', async () => {
  const h = harness({ phases: [P('2')], agents: [] });
  // same directory written differently: forward slashes / trailing slash, upper case on win32
  const cwd = process.platform === 'win32' ? h.root.replace(/\\/g, '/').toUpperCase() : `${h.root}/`;
  h.agents.push({ id: 'old', name: laneSessionName(h.root, '2'), cwd, state: 'working' });
  const s = await tick(fresh(), h.ctx);
  assert.equal(h.launched.length, 0);
  assert.equal(s.lane.sessionId, 'old');
});

test('adoption sees through a junction or symlink to the checkout', async () => {
  const h = harness({ phases: [P('2')] });
  const link = path.join(tmpDir('sup-link'), 'checkout');
  fs.symlinkSync(h.root, link, 'junction');
  h.agents.push({ id: 'old', name: laneSessionName(h.root, '2'), cwd: link, state: 'working' });
  const s = await tick(fresh(), h.ctx);
  assert.equal(h.launched.length, 0);
  assert.equal(s.lane.sessionId, 'old');
});

test('does not adopt a same-named session from another directory or without a cwd', async () => {
  const h = harness({ phases: [P('2')] });
  const name = laneSessionName(h.root, '2');
  h.agents.push({ id: 'other', name, cwd: tmpDir('sup-other'), state: 'working' });
  h.agents.push({ id: 'nocwd', name, cwd: '', state: 'working' });
  const s = await tick(fresh(), h.ctx);
  assert.equal(h.launched.length, 1);
  assert.equal(s.lane.sessionId, 's1');
});

test('paused-context with progress relaunches with resume prompt; no progress halts after max', async () => {
  const h = harness({ phases: [P('2')] });
  let s = await tick(fresh(), h.ctx);
  h.agents[0].state = 'done';
  h.fp = 'B';
  s = await tick(s, h.ctx);
  assert.equal(h.launched.length, 2);
  assert.match(h.launched[1].prompt, /HANDOFF/);
  assert.equal(s.lane.restarts, 0);
  for (let i = 0; i < 4; i++) {
    h.agents.find((a) => a.id === s.lane.sessionId).state = 'done';
    s = await tick(s, h.ctx);
  }
  assert.equal(s.halted, true);
  assert.equal(h.notes.at(-1).key, 'laneHalted');
});

test('relaunch adopts an alive same-lane session instead of launching a duplicate', async () => {
  const h = harness({ phases: [P('2')] });
  let s = await tick(fresh(), h.ctx);
  h.agents[0].state = 'done';
  h.agents.push({ id: 'orphan', name: s.lane.name, cwd: h.root, state: 'working' });
  s = await tick(s, h.ctx);
  assert.equal(h.launched.length, 1);
  assert.deepEqual(h.removed, ['s1']);
  assert.equal(s.lane.sessionId, 'orphan');
  assert.equal(s.lane.restarts, 1);
});

test('a throwing launchBg leaves the state unchanged and the next tick launches', async () => {
  const h = harness({ phases: [P('2', [], false, 'human_needed')] });
  const working = h.ctx.deps.claude.launchBg;
  const broken = () => { throw new Error('claude --bg failed: exit status 1'); };

  h.ctx.deps.claude.launchBg = broken;
  let s = await tick(fresh(), h.ctx);
  assert.deepEqual(s, { ...fresh(), failedTicks: { since: '2026-01-01T00:00:00.000Z', n: 1 }, launchFailures: 1 });
  assert.ok(h.logs.some((l) => /tick error: launch phase 2 failed: claude --bg failed/.test(l)));
  h.ctx.deps.claude.launchBg = working;
  s = await tick(s, h.ctx);
  assert.equal(s.lane.sessionId, 's1');
  assert.ok(!('failingSince' in s) && !('launchFailures' in s));

  // relaunch after a context pause: the failed attempt changes nothing (state or the lane's
  // paused-context record, which outranks human_needed) and costs no restart
  h.agents[0].state = 'done';
  writeLaneStatus(h.root, '2', 'paused-context', { reason: 'context', at: '2026-01-01T00:00:00.000Z' });
  const before = structuredClone(s);
  h.ctx.deps.claude.launchBg = broken;
  s = await tick(s, h.ctx);
  assert.deepEqual(s, { ...before, failedTicks: { since: '2026-01-01T00:00:00.000Z', n: 1 }, launchFailures: 1 });
  assert.equal(readLaneStatus(h.root, '2').status, 'paused-context');
  h.ctx.deps.claude.launchBg = working;
  s = await tick(s, h.ctx);
  assert.equal(h.launched.length, 2);
  assert.equal(s.lane.sessionId, 's2');
  assert.equal(s.lane.restarts, 1);
  assert.match(h.launched[1].prompt, /HANDOFF/);
  assert.deepEqual(h.notes, []);
  assert.deepEqual([readLaneStatus(h.root, '2').status, readLaneStatus(h.root, '2').sessionId], ['running', 's2']);
});

// --bg that registers the session and then throws (timeout, or no id in its output)
const registersThenThrows = (h) => {
  const working = h.ctx.deps.claude.launchBg;
  return (opts, cwd) => { working(opts, cwd); throw new Error('claude --bg failed: timed out after 120000 ms'); };
};

test('a relaunch whose --bg registered the session and then threw adopts it with fresh accounting', async () => {
  const h = harness({ phases: [P('2', [], false, 'human_needed')] });
  let s = await tick(fresh(), h.ctx);
  h.agents[0].state = 'done';
  h.advance(1);
  writeLaneStatus(h.root, '2', 'paused-context', { reason: 'context', at: '2026-01-01T00:01:00.000Z' });
  h.ctx.deps.claude.launchBg = registersThenThrows(h);
  h.advance(1);
  s = await tick(s, h.ctx); // rm s1; s2 registers, the call throws
  assert.equal(s.lane.sessionId, 's1');
  h.advance(1);
  s = await tick(s, h.ctx); // s1 is gone: paused-context again, the relaunch adopts s2
  assert.equal(h.launched.length, 2);
  assert.equal(s.lane.sessionId, 's2');
  assert.equal(s.lane.restarts, 1);
  assert.equal(s.lane.launchedAt, '2026-01-01T00:03:00.000Z');
  assert.ok(!('failingSince' in s) && !('launchFailures' in s), 'adoption counts as a successful tick');
  assert.ok(h.logs.some((l) => /rm session s1 failed: claude rm failed/.test(l)));
  // s2 ends without a record of its own: the old paused-context record is not fresh for it,
  // so the human_needed phase goes to the owner instead of another relaunch
  h.agents.find((a) => a.id === 's2').state = 'done';
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.launched.length, 2);
  assert.deepEqual(h.notes, [{ key: 'laneNeedsOwner', vars: { phase: '2', reason: 'human verification' } }]);
});

test('a --bg that always registers and then throws still halts after the restart budget', async () => {
  const h = harness({ phases: [P('2')] });
  h.ctx.deps.claude.launchBg = registersThenThrows(h);
  const statePath = path.join(h.root, '.planning', 'turbo', 'run', 'supervisor.json');
  let sleeps = 0;
  const sleep = async () => {
    if (++sleeps > 50) throw new Error('supervisor never halted');
    const { lane } = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const agent = lane && h.agents.find((a) => a.id === lane.sessionId);
    if (agent) agent.state = 'done'; // every adopted session ends without progress
  };
  const s = await runDaemon({ ctx: h.ctx, statePath, intervalMs: 1, sleep });
  assert.equal(s.halted, true);
  assert.equal(h.notes.at(-1).key, 'laneHalted');
  assert.equal(h.launched.length, DEFAULTS.max_restarts_without_progress + 1);
});

// --bg that registers a session which dies at once, and then throws
const registersDeadThenThrows = (h) => {
  const working = h.ctx.deps.claude.launchBg;
  return (opts, cwd) => {
    const id = working(opts, cwd);
    h.agents.find((a) => a.id === id).state = 'done';
    throw new Error('claude --bg failed: timed out after 120000 ms');
  };
};
const deadLaneSessions = (h, phase) => h.agents.filter((a) => a.name === laneSessionName(h.root, phase) && a.state === 'done');
const BG_ERROR = 'launch phase 2 failed: claude --bg failed: timed out after 120000 ms';
async function tickUntilHalted(h, s) {
  for (let i = 0; i < 50 && !s.halted; i++) {
    s = await tick(s, h.ctx);
    assert.ok(deadLaneSessions(h, '2').length <= 1, `dead lane sessions after tick ${i + 1}`);
  }
  return s;
}

test('register-then-die --bg with no lane: bounded launches, dead sessions removed, launchHalted', async () => {
  const h = harness({ phases: [P('2')] });
  h.ctx.deps.claude.launchBg = registersDeadThenThrows(h);
  const s = await tickUntilHalted(h, fresh());
  assert.equal(s.halted, true);
  assert.equal(h.launched.length, 10);
  assert.equal(s.lane, null);
  assert.equal(s.launchFailures, 10);
  assert.deepEqual(h.notes, [{ key: 'launchHalted', vars: { phase: '2', error: BG_ERROR } }]);
  assert.ok(h.logs.some((l) => /phase 2 halted: launch failed 10 times in a row/.test(l)));
});

test('register-then-die --bg on a relaunch: bounded launches, launchHalted keeps the lane', async () => {
  const h = harness({ phases: [P('2')] });
  let s = await tick(fresh(), h.ctx);
  h.agents[0].state = 'done';
  h.ctx.deps.claude.launchBg = registersDeadThenThrows(h);
  s = await tickUntilHalted(h, s);
  assert.equal(s.halted, true);
  assert.equal(h.launched.length, 1 + 10);
  assert.equal(s.lane.sessionId, 's1');
  assert.deepEqual(h.notes, [{ key: 'launchHalted', vars: { phase: '2', error: BG_ERROR } }]);
});

test('register-then-die --bg on forceRelaunch: bounded launches, launchHalted', async () => {
  const h = harness({ phases: [P('2')] });
  let s = await tick(fresh(), h.ctx);
  s.lane.forceRelaunch = true;
  h.ctx.deps.claude.launchBg = registersDeadThenThrows(h);
  s = await tickUntilHalted(h, s);
  assert.equal(s.halted, true);
  assert.equal(h.launched.length, 1 + 10);
  assert.deepEqual(h.notes, [{ key: 'launchHalted', vars: { phase: '2', error: BG_ERROR } }]);
});

test('a launch removes up to 3 dead sessions of this lane only, never alive or foreign ones', async () => {
  const h = harness({ phases: [P('2')] });
  const name = laneSessionName(h.root, '2');
  for (const id of ['d1', 'd2', 'd3', 'd4']) h.agents.push({ id, name, cwd: h.root, state: 'done' });
  h.agents.push({ id: 'other-phase', name: laneSessionName(h.root, '3'), cwd: h.root, state: 'done' });
  h.agents.push({ id: 'other-dir', name, cwd: tmpDir('sup-other'), state: 'done' });
  const s = await tick(fresh(), h.ctx);
  assert.deepEqual(h.removed, ['d1', 'd2', 'd3']);
  assert.equal(s.lane.sessionId, 's1');
  assert.ok(!('launchFailures' in s));
});

test('a launch that keeps failing notifies supervisorFailing once per failing spell', async () => {
  const h = harness({ phases: [P('2')] });
  const working = h.ctx.deps.claude.launchBg;
  h.ctx.deps.claude.launchBg = () => { throw new Error('claude --bg failed: exit status 1\nsecond line'); };
  let s = await tick(fresh(), h.ctx);
  h.advance(DEFAULTS.blocked_minutes_before_notify - 1);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.notes, []);
  h.advance(1);
  s = await tick(s, h.ctx);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.notes, [{ key: 'supervisorFailing', vars: { error: 'launch phase 2 failed: claude --bg failed: exit status 1' } }]);
  assert.equal(h.logs.filter((l) => /^tick error: launch phase 2 failed/.test(l)).length, 4);
  assert.equal(s.lane, null);
  h.ctx.deps.claude.launchBg = working;
  s = await tick(s, h.ctx);
  assert.equal(s.lane.sessionId, 's1');
  assert.ok(!('failingSince' in s) && !('failingNotified' in s) && !('launchFailures' in s));
});

test('v0.8: a failing spell becomes a failure report when the owner is told; a programming error becomes one at once', async () => {
  const h = harness({ phases: [P('2')] });
  const reports = [];
  h.ctx.deps.report = (r) => { reports.push({ kind: r.kind, message: r.err.message, minutes: r.minutes }); };
  h.ctx.deps.loadPhases = () => { throw new Error('gsd-tools init manager failed'); };
  let s = await tick(fresh(), h.ctx);
  assert.deepEqual(reports, []);
  h.advance(DEFAULTS.blocked_minutes_before_notify);
  s = await tick(s, h.ctx);
  s = await tick(s, h.ctx);
  assert.deepEqual(reports, [{ kind: 'stuck', message: 'gsd-tools init manager failed', minutes: DEFAULTS.blocked_minutes_before_notify }]);
  h.ctx.deps.loadPhases = () => { throw new TypeError('phases.map is not a function'); };
  s = await tick(s, h.ctx);
  assert.deepEqual(reports.at(-1), { kind: 'tick', message: 'phases.map is not a function', minutes: undefined });
  // a report that fails never fails the tick
  h.ctx.deps.report = () => { throw new Error('disk full'); };
  await tick(s, h.ctx);
});

test('loadPhases or list failing every tick notifies once per spell with the first error line, capped', async () => {
  const h = harness({ phases: [P('2')] });
  const long = `gsd-tools init manager: ${'x'.repeat(300)}\nat stack line`;
  h.ctx.deps.loadPhases = () => { throw new Error(long); };
  let s = await tick(fresh(), h.ctx);
  h.advance(DEFAULTS.blocked_minutes_before_notify);
  s = await tick(s, h.ctx);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.notes, [{ key: 'supervisorFailing', vars: { error: long.split('\n')[0].slice(0, 200) } }]);
  // recovery ends the spell; a later failing spell (agents list) notifies again and keeps the lane
  h.ctx.deps.loadPhases = () => h.phases;
  s = await tick(s, h.ctx);
  assert.equal(s.lane.sessionId, 's1');
  assert.ok(!('failingSince' in s));
  const list = h.ctx.deps.claude.list;
  h.ctx.deps.claude.list = () => { throw new Error('claude agents failed: timed out after 30000 ms'); };
  s = await tick(s, h.ctx);
  h.advance(DEFAULTS.blocked_minutes_before_notify);
  s = await tick(s, h.ctx);
  assert.equal(h.notes.length, 2);
  assert.deepEqual(h.notes[1].vars, { error: 'claude agents failed: timed out after 30000 ms' });
  assert.equal(s.lane.sessionId, 's1');
  h.ctx.deps.claude.list = list;
  s = await tick(s, h.ctx);
  assert.ok(!('failingSince' in s));
});

// A live run's log (2026-12-07) had 16 ticks lost to GSD's phase list taking more than two minutes on a loaded machine:
// each turned the pane's one line red, «the supervisor fails since …», for a machine that was only slow.
test('one failed tick is no failing supervisor: failingSince is said at the third in a row, or after blocked_minutes_before_notify, from the first one\'s time', async () => {
  const h = harness({ phases: [P('2')] });
  let s = await tick(fresh(), h.ctx);
  const load = h.ctx.deps.loadPhases;
  const slow = () => { throw new Error('gsd-tools init manager timed out after 120 s'); };
  h.ctx.deps.loadPhases = slow;
  const since = [];
  for (let i = 0; i < 3; i++) {
    h.advance(1);
    s = await tick(s, h.ctx);
    since.push(s.failingSince ?? null);
  }
  assert.deepEqual(since, [null, null, '2026-01-01T00:01:00.000Z']);
  h.ctx.deps.loadPhases = load;
  s = await tick(s, h.ctx);
  assert.deepEqual([s.failingSince, s.failedTicks], [undefined, undefined]);
  // seldom checks: the second one comes past the notice's time
  h.ctx.deps.loadPhases = slow;
  s = await tick(s, h.ctx);
  h.advance(DEFAULTS.blocked_minutes_before_notify);
  s = await tick(s, h.ctx);
  assert.deepEqual([s.failingSince, s.failingNotified, h.notes.at(-1).key], ['2026-01-01T00:03:00.000Z', true, 'supervisorFailing']);
});

test('an agents list that stops parsing fails the tick and never removes the lane session', async () => {
  const h = harness({ phases: [P('2')] });
  let s = await tick(fresh(), h.ctx);
  const before = structuredClone(s);
  h.ctx.deps.claude.list = () => parseAgents(JSON.stringify({ agents: h.agents }));
  for (let i = 0; i < 3; i++) s = await tick(s, h.ctx);
  assert.deepEqual(s, { ...before, failedTicks: { since: '2026-01-01T00:00:00.000Z', n: 3 }, failingSince: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(h.removed, []);
  assert.equal(h.launched.length, 1);
  assert.ok(h.logs.some((l) => /tick error: claude agents output is not a JSON array/.test(l)));
});

test('an unknown lane session state waits as blocked: no rm, no relaunch, logged once', async () => {
  const h = harness({ phases: [P('2', [], false, 'human_needed')] });
  let s = await tick(fresh(), h.ctx);
  h.agents[0].state = 'running';
  s = await tick(s, h.ctx);
  s = await tick(s, h.ctx);
  h.phases[0].complete = true;
  s = await tick(s, h.ctx);
  assert.deepEqual(h.removed, []);
  assert.equal(h.launched.length, 1);
  assert.equal(s.lane.sessionId, 's1');
  assert.equal(h.logs.filter((l) => /session s1 reports unknown state "running"/.test(l)).length, 1);
  h.advance(DEFAULTS.blocked_minutes_before_notify);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.notes, [{ key: 'laneBlocked', vars: { phase: '2', id: 's1' } }]);
});

test('a stopped lane session (claude stop, then start) is relaunched with resume, not waited on', async () => {
  const h = harness({ phases: [P('2')] });
  let s = await tick(fresh(), h.ctx);
  h.agents[0].state = 'stopped';
  h.fp = 'B';
  s = await tick(s, h.ctx);
  assert.equal(h.launched.length, 2);
  assert.match(h.launched[1].prompt, /HANDOFF/);
  assert.deepEqual(h.removed, ['s1']);
  assert.equal(s.lane.sessionId, 's2');
  assert.ok(!h.logs.some((l) => /unknown state/.test(l)));
});

test('a same-lane session in an unknown state is adopted, never removed or duplicated', async () => {
  const h = harness({ phases: [P('2')] });
  h.agents.push({ id: 'live', name: laneSessionName(h.root, '2'), cwd: h.root, state: 'running' });
  let s = await tick(fresh(), h.ctx);
  assert.equal(s.lane.sessionId, 'live');
  // and on a relaunch: the ended lane session is replaced by the unknown-state one
  h.agents.find((a) => a.id === 'live').state = 'done';
  h.agents.push({ id: 'live2', name: laneSessionName(h.root, '2'), cwd: h.root, state: 'running' });
  h.fp = 'B';
  s = await tick(s, h.ctx);
  assert.equal(h.launched.length, 0);
  assert.deepEqual(h.removed, ['live']);
  assert.equal(s.lane.sessionId, 'live2');
});

test('a dependency cycle among unfinished phases is logged and notified once; fixing it launches', async () => {
  const h = harness({ phases: [P('1', [], true), P('2', ['3']), P('3', ['2'])] });
  let s = await tick(fresh(), h.ctx);
  s = await tick(s, h.ctx);
  assert.equal(s.lane, null);
  assert.equal(s.finished, false);
  assert.equal(h.launched.length, 0);
  assert.deepEqual(h.notes, [{ key: 'noReadyPhase', vars: { phases: '2, 3' } }]);
  assert.equal(h.logs.filter((l) => /^no ready phase: 2, 3/.test(l)).length, 1);
  h.phases[2].deps = [];
  s = await tick(s, h.ctx);
  assert.equal(s.lane.phase, '3');
  assert.ok(!('noReady' in s));
});

test('closed phases GSD reports unfinished are skipped: one log line per distinct set, no notification', async () => {
  const h = harness({ phases: [C('1'), P('2', ['3']), P('3', ['2'])] });
  let s = await tick(fresh(), h.ctx);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.logs.filter((l) => SKIPPED.test(l)), ['skipped phases 1: checked off in the roadmap, GSD reports them unfinished (verification stale); re-verify by hand with /gsd-execute-phase <N>']);
  assert.deepEqual(h.notes, [{ key: 'noReadyPhase', vars: { phases: '2, 3' } }], 'a closed phase is not waiting');
  h.phases.push(C('4', [], 'human_needed'));
  s = await tick(s, h.ctx);
  s = await tick(s, h.ctx);
  assert.equal(h.logs.filter((l) => SKIPPED.test(l)).at(-1), 'skipped phases 1, 4: checked off in the roadmap, GSD reports them unfinished (verification stale, human_needed); re-verify by hand with /gsd-execute-phase <N>');
  assert.equal(h.logs.filter((l) => SKIPPED.test(l)).length, 2);
  h.phases[2].deps = [];
  s = await tick(s, h.ctx);
  assert.equal(s.lane.phase, '3');
  assert.equal(h.launched.length, 1);
  assert.equal(h.notes.length, 1);
});

test('closed phases count as done for the milestone', async () => {
  const h = harness({ phases: [C('1'), P('2', ['1'], true)] });
  const s = await tick(fresh(), h.ctx);
  assert.equal(s.finished, true);
  assert.equal(h.launched.length, 0);
  assert.deepEqual(h.notes.map((x) => x.key), ['milestoneDone']);
});

test('a lane whose phase GSD checks off in the roadmap while it runs keeps running as before', async () => {
  const h = harness({ phases: [P('2'), P('3')] });
  let s = await tick(fresh(), h.ctx);
  h.phases[0].closed = true;
  s = await tick(s, h.ctx);
  assert.equal(s.lane.sessionId, 's1');
  // its session ends without a record while GSD does not report the phase complete: resumed, never done
  h.agents[0].state = 'done';
  h.fp = 'B';
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lane.phase, s.lane.sessionId], ['2', 's2']);
  assert.match(h.launched[1].prompt, /HANDOFF/);
  assert.deepEqual(h.notes, []);
  assert.ok(!h.logs.some((l) => SKIPPED.test(l)));
});

test('a range starts only its phases; once they are all finished the run ends with rangeDone', async () => {
  const h = harness({ phases: [P('3', [], true), P('4', ['3']), C('5'), P('6')] });
  let s = await tick({ ...fresh(), range: { from: '4', to: '5' } }, h.ctx);
  assert.equal(s.lane.phase, '4', 'its dep 3, outside the range, is complete');
  h.phases[1].complete = true;
  h.agents[0].state = 'done';
  s = await tick(s, h.ctx); // phase 4 done
  s = await tick(s, h.ctx); // 5 is closed: nothing left in the range
  assert.equal(s.finished, true);
  assert.equal(h.launched.length, 1);
  assert.deepEqual(h.notes, [{ key: 'phaseDone', vars: { phase: '4' } }, { key: 'rangeDone', vars: { range: '4–5' } }]);
  assert.ok(h.logs.includes('phases 4–5 done'), h.logs.join('\n'));
  assert.ok(!h.logs.includes('milestone done'));
  assert.deepEqual(s.range, { from: '4', to: '5' });
});

test('an unfinished dep outside the range holds its phase; nothing else to start halts the run with rangeBlocked', async () => {
  const h = harness({ phases: [P('3'), P('4', ['3']), P('5'), P('6', ['4'])] });
  let s = await tick({ ...fresh(), range: { from: '4', to: '6' } }, h.ctx);
  assert.equal(s.lane.phase, '5', 'a ready phase of the range still starts');
  h.phases[2].complete = true;
  h.agents[0].state = 'done';
  s = await tick(s, h.ctx); // phase 5 done
  s = await tick(s, h.ctx); // 4 waits on 3, 6 on 4: nothing can start
  assert.equal(s.halted, true);
  assert.equal(s.lane, null);
  assert.equal(h.launched.length, 1);
  assert.deepEqual(h.notes, [{ key: 'phaseDone', vars: { phase: '5' } }, { key: 'rangeBlocked', vars: { range: '4–6', phase: '4', dep: '3' } }]);
  assert.deepEqual(h.logs.filter((l) => /outside the range/.test(l)), ['phases 4–6 wait: phase 4 depends on phase 3 outside the range, which is not finished; halted']);
});

test('a launch failure keeps the logged skipped set: the skipped line is not repeated during a failing spell', async () => {
  const h = harness({ phases: [C('1'), P('2')] });
  h.ctx.deps.claude.launchBg = () => { throw new Error('claude --bg failed: exit status 1'); };
  let s = fresh();
  for (let i = 0; i < 3; i++) s = await tick(s, h.ctx);
  assert.equal(s.launchFailures, 3);
  assert.deepEqual(s.skippedClosed, ['1']);
  assert.equal(h.logs.filter((l) => SKIPPED.test(l)).length, 1, h.logs.join('\n'));
});

test('the no-ready-phase list and the skipped list keep to the range', async () => {
  const h = harness({ phases: [C('1'), P('2', ['3']), P('3', ['2']), C('4'), P('5', ['6']), P('6', ['5'])] });
  const s = await tick({ ...fresh(), range: { from: '2', to: '3' } }, h.ctx);
  assert.equal(s.lane, null);
  assert.deepEqual(h.notes, [{ key: 'noReadyPhase', vars: { phases: '2, 3' } }]);
  assert.ok(!h.logs.some((l) => SKIPPED.test(l)), h.logs.join('\n'));
});

// like an empty roadmap: a range no phase of the milestone falls in is never a finished run
test('a range without any phase of the milestone waits and logs once', async () => {
  const h = harness({ phases: [P('2')] });
  let s = await tick({ ...fresh(), range: { from: '9', to: '9' } }, h.ctx);
  s = await tick(s, h.ctx);
  assert.equal(s.finished, false);
  assert.equal(h.launched.length, 0);
  assert.deepEqual(h.notes, []);
  assert.deepEqual(h.logs.filter((l) => /^no phase/.test(l)), ['no phase of the milestone is in the range 9–9; waiting']);
});

test('a daemon resumes the recorded lane only inside its range; the session of one outside is left alone', () => {
  const logs = [];
  const log = (l) => logs.push(l);
  const lane = { phase: '3', sessionId: 's9' };
  assert.equal(resumableLane({ lane, finished: false }, { from: '4', to: '4' }, log), null);
  assert.deepEqual(logs, ['lane phase 3 is outside the range 4–4; not resumed (session s9 kept)']);
  assert.equal(resumableLane({ lane, finished: false }, { from: '3', to: null }, log), lane);
  assert.equal(resumableLane({ lane, finished: false }, null, log), lane);
  assert.equal(resumableLane({ lane, finished: true }, null, log), null);
  assert.equal(resumableLane(null, { from: '4', to: '4' }, log), null);
  assert.equal(logs.length, 1);
});

test('a lane whose phase left the roadmap keeps a live session, and halts once it has ended', async () => {
  const h = harness({ phases: [P('2'), P('3')] });
  let s = await tick(fresh(), h.ctx);
  h.phases = [P('3')];
  s = await tick(s, h.ctx);
  assert.equal(s.halted, false);
  assert.equal(s.lane.sessionId, 's1');
  h.agents[0].state = 'done';
  s = await tick(s, h.ctx);
  assert.equal(s.halted, true);
  assert.equal(s.lane, null, 'a restart (resume) goes on with the next ready phase');
  assert.equal(h.launched.length, 1);
  assert.deepEqual(h.removed, []);
  assert.deepEqual(h.notes, [{ key: 'phaseMissing', vars: { phase: '2', id: 's1' } }]);
});

test('a finished (blocked) session of a phase that left the roadmap halts like an ended one, even with a fresh paused-context record', async () => {
  const h = harness({ phases: [P('2'), P('3')] });
  let s = await tick(fresh(), h.ctx);
  h.phases = [P('3')];
  h.advance(1);
  writeLaneStatus(h.root, '2', 'paused-context', { at: '2026-01-01T00:01:00.000Z' });
  h.agents[0].state = 'blocked';
  s = await tick(s, h.ctx);
  assert.equal(s.halted, true);
  assert.equal(s.lane, null);
  assert.equal(h.launched.length, 1, 'never relaunched for a phase GSD no longer lists');
  assert.deepEqual(h.removed, [], 'the session is kept for inspection');
  assert.deepEqual(h.notes, [{ key: 'phaseMissing', vars: { phase: '2', id: 's1' } }]);
});

test('adoption takes launchedAt from the session start, so a record it wrote before adoption counts', async () => {
  const h = harness({ phases: [P('2')] });
  const working = h.ctx.deps.claude.launchBg;
  h.ctx.deps.claude.launchBg = (opts, cwd) => {
    const id = working(opts, cwd);
    h.agents.find((a) => a.id === id).startedAt = h.ctx.deps.now().getTime();
    throw new Error('claude --bg failed: timed out after 120000 ms');
  };
  let s = await tick(fresh(), h.ctx); // 00:00 s1 registers, the call throws
  h.advance(1);
  writeLaneStatus(h.root, '2', 'needs-owner', { reason: 'owner sign-off', at: h.ctx.deps.now().toISOString() });
  h.advance(1);
  s = await tick(s, h.ctx); // 00:02 adopts s1
  assert.equal(s.lane.sessionId, 's1');
  assert.equal(s.lane.launchedAt, '2026-01-01T00:00:00.000Z');
  h.agents[0].state = 'done';
  s = await tick(s, h.ctx);
  assert.equal(h.launched.length, 1);
  assert.deepEqual(h.notes, [{ key: 'laneNeedsOwner', vars: { phase: '2', reason: 'owner sign-off' } }]);
});

test('adoption falls back to now for a start time that is missing, in seconds, in the future or garbage', async () => {
  const start = Date.parse('2026-01-01T00:03:00Z');
  const cases = [
    [start, '2026-01-01T00:03:00.000Z'],
    ['2026-01-01T00:04:00.000Z', '2026-01-01T00:04:00.000Z'],
    [String(start), '2026-01-01T00:03:00.000Z'],
    [start / 1000, '2026-01-01T00:10:00.000Z'],
    [Date.parse('2026-01-01T00:30:00Z'), '2026-01-01T00:10:00.000Z'],
    ['soon', '2026-01-01T00:10:00.000Z'],
    [0, '2026-01-01T00:10:00.000Z'],
    [undefined, '2026-01-01T00:10:00.000Z'],
  ];
  for (const [startedAt, want] of cases) {
    const h = harness({ phases: [P('2')] });
    h.advance(10);
    h.agents.push({ id: 'old', name: laneSessionName(h.root, '2'), cwd: h.root, state: 'working', startedAt });
    const s = await tick(fresh(), h.ctx);
    assert.equal(s.lane.sessionId, 'old');
    assert.equal(s.lane.launchedAt, want, String(startedAt));
  }
});

test('runDaemon keeps running when the state file cannot be written, logging once per spell', async () => {
  const h = harness({ phases: [P('1', [], true)] });
  const blocker = path.join(h.root, 'not-a-dir');
  fs.writeFileSync(blocker, '');
  let calls = 0;
  h.ctx.deps.loadPhases = () => {
    if (++calls <= 2) throw new Error('gsd-tools failed');
    return h.phases;
  };
  let sleeps = 0;
  const sleep = async () => { if (++sleeps > 10) throw new Error('runaway daemon'); };
  const s = await runDaemon({ ctx: h.ctx, statePath: path.join(blocker, 'supervisor.json'), intervalMs: 1, sleep });
  assert.equal(s.finished, true);
  assert.equal(sleeps, 2);
  assert.equal(h.logs.filter((l) => /^state write failed: /.test(l)).length, 1);
});

test('an empty phase list is not a finished milestone; it is logged once', async () => {
  const h = harness({ phases: [] });
  let s = await tick(fresh(), h.ctx);
  s = await tick(s, h.ctx);
  assert.equal(s.finished, false);
  assert.deepEqual(h.notes, []);
  assert.equal(h.logs.filter((l) => /no phases/.test(l)).length, 1);
  h.phases = [P('2')];
  s = await tick(s, h.ctx);
  assert.equal(s.lane.phase, '2');
  assert.ok(!('noPhases' in s));
});

test('needs-owner ignores the reason of a lane record older than the session', async () => {
  const h = harness({ phases: [P('2', [], false, 'human_needed')] });
  let s = await tick(fresh(), h.ctx);
  writeLaneStatus(h.root, '2', 'needs-owner', { reason: 'old reason', at: '2025-12-31T23:59:00.000Z' });
  h.agents[0].state = 'done';
  s = await tick(s, h.ctx);
  assert.deepEqual(h.notes, [{ key: 'laneNeedsOwner', vars: { phase: '2', reason: 'human verification' } }]);
});

test('needs-owner notifies once and waits; completion advances', async () => {
  const h = harness({ phases: [P('2'), P('3', ['2'])] });
  let s = await tick(fresh(), h.ctx);
  h.agents[0].state = 'done';
  h.advance(1);
  writeLaneStatus(h.root, '2', 'needs-owner', { reason: 'owner sign-off', at: '2026-01-01T00:01:00.000Z' });
  s = await tick(s, h.ctx);
  s = await tick(s, h.ctx);
  const owner = h.notes.filter((x) => x.key === 'laneNeedsOwner');
  assert.equal(owner.length, 1);
  assert.equal(owner[0].vars.reason, 'owner sign-off');
  assert.equal(h.launched.length, 1);
  h.phases[0].complete = true;
  s = await tick(s, h.ctx);
  assert.equal(s.lane, null);
  assert.ok(h.notes.some((x) => x.key === 'phaseDone'));
  s = await tick(s, h.ctx);
  assert.equal(s.lane.phase, '3');
});

test('blocked notifies once per blocked spell after the configured minutes', async () => {
  const h = harness({ phases: [P('2')] });
  let s = await tick(fresh(), h.ctx);
  h.agents[0].state = 'blocked';
  s = await tick(s, h.ctx);
  assert.equal(h.notes.length, 0);
  h.advance(DEFAULTS.blocked_minutes_before_notify + 1);
  s = await tick(s, h.ctx);
  s = await tick(s, h.ctx);
  assert.equal(h.notes.filter((x) => x.key === 'laneBlocked').length, 1);
  assert.deepEqual(h.notes[0].vars, { phase: '2', id: 's1' });
  // unblocked, then blocked again later: a new spell notifies again
  h.agents[0].state = 'working';
  s = await tick(s, h.ctx);
  h.agents[0].state = 'blocked';
  s = await tick(s, h.ctx);
  h.advance(DEFAULTS.blocked_minutes_before_notify + 1);
  s = await tick(s, h.ctx);
  assert.equal(h.notes.filter((x) => x.key === 'laneBlocked').length, 2);
});

test('forceRelaunch (set by turbo-run resume) relaunches once even while GSD says human_needed', async () => {
  const h = harness({ phases: [P('2', [], false, 'human_needed')] });
  let s = await tick(fresh(), h.ctx);
  h.agents[0].state = 'done';
  s.lane.forceRelaunch = true;
  s = await tick(s, h.ctx);
  assert.equal(h.launched.length, 2);
  assert.match(h.launched[1].prompt, /HANDOFF/);
  assert.equal(s.lane.forceRelaunch, false);
});

test('forceRelaunch never adopts the session it has just removed', async () => {
  const h = harness({ phases: [P('2')] });
  let s = await tick(fresh(), h.ctx);
  s.lane.forceRelaunch = true;
  s = await tick(s, h.ctx);
  assert.deepEqual(h.removed, ['s1']);
  assert.equal(h.launched.length, 2);
  assert.equal(s.lane.sessionId, 's2');
});

test('forceRelaunch of a finished (blocked) session that rm cannot remove launches nothing until rm succeeds', async () => {
  const h = harness({ phases: [P('2')] });
  let s = await tick(fresh(), h.ctx);
  h.agents[0].state = 'blocked';
  s.lane.forceRelaunch = true;
  const rm = h.ctx.deps.claude.rm;
  h.ctx.deps.claude.rm = () => { throw new Error('claude rm failed: permission denied'); };
  s = await tick(s, h.ctx);
  assert.equal(h.launched.length, 1);
  assert.equal(s.lane.sessionId, 's1');
  assert.equal(s.lane.forceRelaunch, true, 'the resume is still pending');
  assert.ok(h.logs.some((l) => /tick error: claude rm failed/.test(l)), h.logs.join('\n'));
  h.ctx.deps.claude.rm = rm;
  s = await tick(s, h.ctx);
  assert.equal(h.launched.length, 2);
  assert.equal(s.lane.sessionId, 's2');
  assert.equal(s.lane.forceRelaunch, false);
  assert.deepEqual(h.agents.map((a) => a.id), ['s2']);
});

test('failed session notifies and halts', async () => {
  const h = harness({ phases: [P('2')] });
  let s = await tick(fresh(), h.ctx);
  h.agents[0].state = 'failed';
  s = await tick(s, h.ctx);
  assert.equal(s.halted, true);
  assert.equal(h.notes.at(-1).key, 'laneFailed');
  // the session failed, not the lane's own record: a start at logon may take this run up again (lib/autostart.mjs)
  assert.equal(s.haltedFor, 'sessionFailed');
});

// Gap 2 (v0.4.0): a reboot or a crash took the supervisor and the lane's session down together. The supervisor that
// starts next (takeover, set by turbo-run daemon) relaunches the lane as a continuation, as resume N --start does,
// instead of halting on a session that failed or is gone.
test('a starting supervisor relaunches the lane whose session failed while none ran: a continuation, no halt, no notification', async () => {
  const h = harness({ phases: [P('2')] });
  let s = await tick(fresh(), h.ctx);
  h.agents[0].state = 'failed';
  h.advance(30);
  s = await tick({ ...s, takeover: true }, h.ctx);
  assert.equal(s.halted, false);
  assert.equal(s.takeover, undefined, 'only the first tick of a supervisor');
  assert.deepEqual([s.lane.sessionId, s.lane.restarts, s.lane.forceRelaunch], ['s2', 0, false]);
  assert.match(h.launched[1].prompt, /^Resume phase 2\./);
  assert.deepEqual(h.removed, ['s1']);
  assert.deepEqual(h.notes, []);
  assert.ok(h.logs.includes('phase 2: session s1 failed before this supervisor started (a reboot, a crash or a halt); relaunching it (continuation)'), h.logs.join('\n'));
});

test('a starting supervisor relaunches a lane whose session is gone with a fresh count of restarts, however many it had', async () => {
  const h = harness({ phases: [P('2')] });
  let s = await tick(fresh(), h.ctx);
  s.lane.restarts = DEFAULTS.max_restarts_without_progress; // no progress since: the next counted relaunch would halt
  h.agents = []; // claude agents no longer lists it after the reboot
  h.advance(30);
  s = await tick({ ...s, takeover: true }, h.ctx);
  assert.equal(s.halted, false);
  assert.deepEqual([s.lane.sessionId, s.lane.restarts], ['s2', 0]);
  assert.ok(h.logs.some((l) => /^phase 2: session s1 is gone before this supervisor started/.test(l)), h.logs.join('\n'));
  // a session claude lists as ended in another way (stopped, done) is taken up the same (review m7)
  const ended = harness({ phases: [P('2')] });
  s = await tick(fresh(), ended.ctx);
  s.lane.restarts = DEFAULTS.max_restarts_without_progress;
  ended.agents[0].state = 'stopped';
  s = await tick({ ...s, takeover: true }, ended.ctx);
  assert.deepEqual([s.halted, s.lane.sessionId, s.lane.restarts], [false, 's2', 0]);
  assert.ok(ended.logs.some((l) => /^phase 2: session s1 ended \(stopped\) before this supervisor started/.test(l)), ended.logs.join('\n'));
});

test('a starting supervisor held by the owner\'s sitting keeps its takeover check for the step after the sitting (review m8)', async () => {
  const h = harness({ phases: [P('2')] });
  let s = await tick(fresh(), h.ctx);
  h.agents[0].state = 'failed';
  writeAttend(h.root, '2');
  s = await tick({ ...s, takeover: true }, h.ctx);
  assert.equal(s.takeover, true);
  clearAttend(h.root, '2');
  s = await tick(s, h.ctx);
  assert.deepEqual([s.takeover, s.halted, s.lane.sessionId], [undefined, false, 's2']);
});

test('a starting supervisor keeps the usual handling of a lane that recorded its own state, of a live session and of a completed phase', async () => {
  // the lane asked the owner before the reboot: it waits for the answer, nothing is relaunched
  const asked = harness({ phases: [P('2')] });
  let s = await tick(fresh(), asked.ctx);
  asked.advance(1);
  writeLaneStatus(asked.root, '2', 'needs-owner', { reason: 'owner sign-off', at: asked.ctx.deps.now().toISOString() });
  asked.agents[0].state = 'failed';
  s = await tick({ ...s, takeover: true }, asked.ctx);
  assert.deepEqual([asked.launched.length, s.halted, s.lane.sessionId], [1, false, 's1']);
  assert.deepEqual(asked.notes.map((x) => x.key), ['laneNeedsOwner']);
  // the lane recorded its own failure: that still stops the run
  const failed = harness({ phases: [P('2')] });
  s = await tick(fresh(), failed.ctx);
  failed.advance(1);
  writeLaneStatus(failed.root, '2', 'failed', { reason: 'tests broke', at: failed.ctx.deps.now().toISOString() });
  failed.agents[0].state = 'failed';
  s = await tick({ ...s, takeover: true }, failed.ctx);
  assert.deepEqual([failed.launched.length, s.halted, s.haltedFor], [1, true, undefined]);
  // a session that still works is adopted as it is
  const live = harness({ phases: [P('2')] });
  s = await tick(fresh(), live.ctx);
  s = await tick({ ...s, takeover: true }, live.ctx);
  assert.deepEqual([live.launched.length, s.lane.sessionId], [1, 's1']);
  // safe mode: GSD completed the phase while the session was down: it is done, not relaunched
  const done = harness({ phases: [P('2')] });
  s = await tick(fresh(), done.ctx);
  done.agents = [];
  done.phases[0].complete = true;
  s = await tick({ ...s, takeover: true }, done.ctx);
  assert.deepEqual([done.launched.length, s.lane], [1, null]);
  assert.deepEqual(done.notes.map((x) => x.key), ['phaseDone']);
});

// A lane that writes its record and ends its turn stays listed as state "blocked" (Claude Code 2.1.292).
test('blocked session with a fresh needs-owner record: one laneNeedsOwner with its reason, never laneBlocked', async () => {
  const h = harness({ phases: [P('2')] });
  let s = await tick(fresh(), h.ctx);
  h.advance(1);
  writeLaneStatus(h.root, '2', 'needs-owner', { reason: 'owner sign-off', at: '2026-01-01T00:01:00.000Z' });
  h.agents[0].state = 'blocked';
  s = await tick(s, h.ctx);
  h.advance(DEFAULTS.blocked_minutes_before_notify + 1);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.notes, [{ key: 'laneNeedsOwner', vars: { phase: '2', reason: 'owner sign-off' } }]);
  assert.equal(h.launched.length, 1);
  assert.deepEqual(h.removed, []);
});

test('blocked session with a fresh paused-context record is removed, then the lane is relaunched', async () => {
  const h = harness({ phases: [P('2')] });
  const order = [];
  const { rm, launchBg } = h.ctx.deps.claude;
  h.ctx.deps.claude.rm = (id) => { order.push(`rm ${id}`); return rm(id); };
  h.ctx.deps.claude.launchBg = (opts, cwd) => { const id = launchBg(opts, cwd); order.push(`launch ${id}`); return id; };
  let s = await tick(fresh(), h.ctx);
  h.advance(1);
  writeLaneStatus(h.root, '2', 'paused-context', { reason: 'ctx 56%', at: '2026-01-01T00:01:00.000Z' });
  h.agents[0].state = 'blocked';
  h.fp = 'B';
  s = await tick(s, h.ctx);
  assert.deepEqual(order, ['launch s1', 'rm s1', 'launch s2']);
  assert.equal(s.lane.sessionId, 's2');
  assert.match(h.launched[1].prompt, /HANDOFF/);
  assert.deepEqual(h.agents.map((a) => a.id), ['s2']);
});

test('a blocked paused-context session that rm cannot remove is never relaunched next to', async () => {
  const h = harness({ phases: [P('2')] });
  let s = await tick(fresh(), h.ctx);
  h.advance(1);
  writeLaneStatus(h.root, '2', 'paused-context', { at: '2026-01-01T00:01:00.000Z' });
  h.agents[0].state = 'blocked';
  const rm = h.ctx.deps.claude.rm;
  h.ctx.deps.claude.rm = () => { throw new Error('claude rm failed: permission denied'); };
  s = await tick(s, h.ctx);
  assert.equal(h.launched.length, 1);
  assert.equal(s.lane.sessionId, 's1');
  assert.ok(h.logs.some((l) => /tick error: claude rm failed/.test(l)), h.logs.join('\n'));
  h.ctx.deps.claude.rm = rm;
  s = await tick(s, h.ctx);
  assert.equal(h.launched.length, 2);
  assert.equal(s.lane.sessionId, 's2');
});

test('blocked session with a fresh failed record notifies laneFailed and halts', async () => {
  const h = harness({ phases: [P('2')] });
  let s = await tick(fresh(), h.ctx);
  h.advance(1);
  writeLaneStatus(h.root, '2', 'failed', { reason: 'tests broke', at: '2026-01-01T00:01:00.000Z' });
  h.agents[0].state = 'blocked';
  s = await tick(s, h.ctx);
  assert.equal(s.halted, true);
  assert.deepEqual(h.notes.map((x) => x.key), ['laneFailed']);
  assert.equal(h.launched.length, 1);
  assert.equal(s.haltedFor, undefined, 'the lane\'s own failure: never taken up again at logon');
});

test('blocked session with a stale needs-owner record waits as blocked; a working one with a fresh record runs', async () => {
  const h = harness({ phases: [P('2')] });
  let s = await tick(fresh(), h.ctx);
  writeLaneStatus(h.root, '2', 'needs-owner', { reason: 'old reason', at: '2025-12-31T23:59:00.000Z' });
  h.agents[0].state = 'blocked';
  s = await tick(s, h.ctx);
  h.advance(DEFAULTS.blocked_minutes_before_notify + 1);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.notes.map((x) => x.key), ['laneBlocked']);
  writeLaneStatus(h.root, '2', 'needs-owner', { reason: 'owner sign-off', at: '2026-01-01T00:11:00.000Z' });
  h.agents[0].state = 'working';
  s = await tick(s, h.ctx);
  assert.deepEqual(h.notes.map((x) => x.key), ['laneBlocked']);
  assert.equal(s.lane.blockedSince, null);
  assert.equal(h.launched.length, 1);
});

// Claude Code 2.1.292 lists a session that finished its turn as state "blocked", status idle.
test('a finished (blocked) session on a completed phase: removed before phaseDone, the next phase gets its own session', async () => {
  const h = harness({ phases: [P('2'), P('3', ['2'])] });
  const order = [];
  const { rm } = h.ctx.deps.claude;
  h.ctx.deps.claude.rm = (id) => { order.push(`rm ${id}`); return rm(id); };
  const notify = h.ctx.deps.notify;
  h.ctx.deps.notify = async (key, vars) => { order.push(key); return notify(key, vars); };
  let s = await tick(fresh(), h.ctx);
  h.agents[0].state = 'blocked';
  h.phases[0].complete = true;
  s = await tick(s, h.ctx);
  assert.deepEqual(order, ['rm s1', 'phaseDone']);
  assert.equal(s.lane, null);
  s = await tick(s, h.ctx);
  assert.equal(s.lane.phase, '3');
  assert.equal(s.lane.sessionId, 's2');
  assert.deepEqual(h.agents.map((a) => a.id), ['s2']);
});

test('a finished (blocked) session that rm cannot remove keeps the lane: no phaseDone, no next launch, retried', async () => {
  const h = harness({ phases: [P('2'), P('3', ['2'])] });
  let s = await tick(fresh(), h.ctx);
  h.agents[0].state = 'blocked';
  h.phases[0].complete = true;
  const rm = h.ctx.deps.claude.rm;
  h.ctx.deps.claude.rm = () => { throw new Error('claude rm failed: permission denied'); };
  s = await tick(s, h.ctx);
  s = await tick(s, h.ctx);
  assert.equal(s.lane.phase, '2');
  assert.deepEqual(h.notes, []);
  assert.equal(h.launched.length, 1);
  h.ctx.deps.claude.rm = rm;
  s = await tick(s, h.ctx);
  assert.equal(s.lane, null);
  assert.deepEqual(h.notes.map((x) => x.key), ['phaseDone']);
  assert.deepEqual(h.agents, []);
});

test('a finished (blocked) safe-mode session on a human_needed phase: one laneNeedsOwner, the session kept', async () => {
  const h = harness({ phases: [P('2', [], false, 'human_needed')] });
  let s = await tick(fresh(), h.ctx);
  h.agents[0].state = 'blocked';
  s = await tick(s, h.ctx);
  h.advance(DEFAULTS.blocked_minutes_before_notify + 1);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.notes, [{ key: 'laneNeedsOwner', vars: { phase: '2', reason: 'human verification' } }]);
  assert.deepEqual(h.removed, []);
  assert.equal(h.launched.length, 1);
});

test('milestone done when all phases complete', async () => {
  const h = harness({ phases: [P('1', [], true)] });
  const s = await tick(fresh(), h.ctx);
  assert.equal(s.finished, true);
  assert.equal(h.notes[0].key, 'milestoneDone');
});

test('runDaemon survives a tick error, persists state every tick, stops when finished', async () => {
  const h = harness({ phases: [P('1', [], true)] });
  const statePath = path.join(h.root, '.planning', 'turbo', 'run', 'supervisor.json');
  let calls = 0;
  h.ctx.deps.loadPhases = () => {
    if (++calls === 1) throw new Error('gsd-tools failed');
    return h.phases;
  };
  const seen = [];
  const s = await runDaemon({ ctx: h.ctx, statePath, intervalMs: 1, sleep: async () => { seen.push(JSON.parse(fs.readFileSync(statePath, 'utf8'))); } });
  assert.equal(s.finished, true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].finished, false);
  assert.equal(seen[0].pid, process.pid);
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).finished, true);
  assert.ok(h.logs.some((l) => /tick error: gsd-tools failed/.test(l)));
});

test('push work runs in every tick but its errors never fail the lane tick (S2)', async () => {
  const h = harness({ phases: [P('2')] });
  h.ctx.config.push = { ...DEFAULTS.push, mode: 'after-wave' };
  h.ctx.deps.git = () => { throw new Error('git is broken'); };
  h.ctx.deps.gh = () => { throw new Error('gh is broken'); };
  const run = path.join(h.root, '.planning', 'turbo', 'run');
  fs.mkdirSync(run, { recursive: true });
  fs.writeFileSync(path.join(run, 'p2-push-request.json'), JSON.stringify({ id: 'r1', phase: '2', branch: 'main', head: 'a'.repeat(40), at: '2026-01-01T00:00:00.000Z' }));
  const s = await tick(fresh(), h.ctx);
  assert.equal(s.lane.phase, '2');
  assert.equal(h.launched.length, 1);
  assert.ok(!('failingSince' in s));
  // the broken git fails this request once (recorded and notified), never the tick
  assert.ok(h.logs.includes('push p2: failed aaaaaaa: reading the branch failed: git is broken'), h.logs.join('\n'));
  assert.deepEqual(h.notes.map((n) => n.key), ['pushFailed']);
});

test('a lane launched with push on gets the push rule in its system prompt; with push off it does not (S2)', async () => {
  const on = harness({ phases: [P('2')] });
  on.ctx.config.push = { ...DEFAULTS.push, mode: 'after-phase' };
  on.ctx.deps.git = () => { throw new Error('no push request exists'); };
  await tick(fresh(), on.ctx);
  assert.match(on.launched[0].systemPrompt, /push-request 2 --at phase --wait/);
  const off = harness({ phases: [P('2')] });
  await tick(fresh(), off.ctx);
  assert.ok(!off.launched[0].systemPrompt.includes('push-request'));
});

// Stage 6 L2 (spec §5.4): a lean phase's lane hands its executors fewer reference files.
test('supervisor: a lean phase\'s lane gets the reference diet; a phase pinned lean off does not', async () => {
  const on = harness({ phases: [P('2')] });
  await tick(fresh(), on.ctx);
  assert.ok(on.launched[0].systemPrompt.includes(LEAN_EXECUTOR_REFS));
  const off = harness({ phases: [P('2')] });
  pinLean(off.root, '2', false);
  await tick(fresh(), off.ctx);
  assert.ok(!off.launched[0].systemPrompt.includes(LEAN_EXECUTOR_REFS));
});

test('the daemon lends its ticks its heartbeat writer, so long push work keeps the supervisor alive (S2)', async () => {
  const h = harness({ phases: [P('2', [], true)] });
  const statePath = path.join(h.root, '.planning', 'supervisor.json');
  let mid = null;
  h.ctx.deps.loadPhases = () => {
    h.advance(7); // a tick that has worked for 7 minutes
    h.ctx.deps.heartbeat();
    mid = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return h.phases;
  };
  let sleeps = 0;
  await runDaemon({ ctx: h.ctx, statePath, intervalMs: 1, sleep: async () => { if (++sleeps > 3) throw new Error('runaway daemon'); } });
  assert.deepEqual([mid?.pid, mid?.updatedAt], [process.pid, '2026-01-01T00:07:00.000Z']);
});

test('the lent heartbeat writes nothing once the daemon lost its lease, and answers false (S2)', async () => {
  const h = harness({ phases: [P('2', [], true)] });
  const statePath = path.join(h.root, '.planning', 'supervisor.json');
  let answer = null;
  let written = null;
  h.ctx.deps.loadPhases = () => {
    h.ctx.deps.leaseHeld = () => false; // another daemon took over mid-tick
    answer = h.ctx.deps.heartbeat();
    written = fs.existsSync(statePath);
    h.ctx.deps.leaseHeld = () => true;
    return h.phases;
  };
  let sleeps = 0;
  await runDaemon({ ctx: h.ctx, statePath, intervalMs: 1, sleep: async () => { if (++sleeps > 3) throw new Error('runaway daemon'); } });
  assert.deepEqual([answer, written], [false, false]);
});

test('placeOf: v0.3\'s lane runs in this checkout as phase <N>; a slot lane in its slot, with the control root for its session (Stage 4 L1)', () => {
  const ctx = { root: path.resolve('/home/dev/app') };
  const slot = path.resolve('/home/dev/app.turbo/lane-2');
  assert.deepEqual(placeOf(ctx, { phase: '3' }), { key: '3', job: 'phase', phase: '3', cwd: ctx.root, controlRoot: null });
  assert.deepEqual(placeOf(ctx, { key: '34', job: 'phase', phase: '34', slotPath: slot }), { key: '34', job: 'phase', phase: '34', cwd: slot, controlRoot: ctx.root });
  assert.deepEqual(placeOf(ctx, { key: 'prep-4', job: 'prep', phase: '4', slotPath: slot }), { key: 'prep-4', job: 'prep', phase: '4', cwd: slot, controlRoot: ctx.root });
  assert.deepEqual(placeOf(ctx, { key: 'annotate', job: 'annotate', phase: null, slotPath: slot }), { key: 'annotate', job: 'annotate', phase: null, cwd: slot, controlRoot: ctx.root });
});

test('wakePrompt: a phase lane gets v0.3\'s wake prompts; a job lane asks the job module, with the wake (Stage 4 L1)', () => {
  const ctx = { root: path.resolve('/home/dev/app'), turboRun: 'node x', deps: { jobPrompts: ({ lane, resume, wake }) => ({ prompt: `${lane.key} ${resume} ${wake.kind}`, systemPrompt: 's' }) } };
  assert.equal(wakePrompt(ctx, { phase: '3', mode: 'full' }, { kind: 'stall', minutes: 16 }), stallWakePrompt({ phase: '3', turboRun: 'node x', mode: 'full', minutes: 16 }));
  assert.equal(wakePrompt(ctx, { phase: '3' }, { kind: 'stall', minutes: 16 }), stallWakePrompt({ phase: '3', turboRun: 'node x', mode: undefined, minutes: 16 }));
  assert.equal(wakePrompt(ctx, { phase: '3', mode: 'full' }, { kind: 'answers', ids: ['03-01-t2'], lane: [] }), answerWakePrompt({ phase: '3', turboRun: 'node x', ids: ['03-01-t2'], lane: [], mode: 'full' }));
  const prep = { key: 'prep-4', job: 'prep', phase: '4', slotPath: path.resolve('/home/dev/app.turbo/lane-1') };
  assert.equal(wakePrompt(ctx, prep, { kind: 'stall', minutes: 16 }), 'prep-4 true stall');
  assert.throws(() => wakePrompt({ ...ctx, deps: {} }, prep, { kind: 'stall', minutes: 1 }), /^Error: no prep\/annotate support \(lib\/prep\.mjs\) for lane prep-4$/);
});

test('every tick records the unfinished phases of the run in phase order (remaining): the view ends the last one\'s chain with the end of the run', async () => {
  const h = harness({ phases: [P('1', [], true), P('2', ['1']), P('3', ['2'])] });
  let s = await tick(fresh(), h.ctx);
  assert.deepEqual(s.remaining, ['2', '3']);
  h.phases = [P('1', [], true), P('2', ['1'], true), P('3', ['2'])];
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(s.remaining, ['2', '3'], 'the phase of the running lane, complete in the roadmap or not');
  s = await tick({ ...s, lane: null, range: { from: '3', to: null } }, h.ctx);
  assert.deepEqual(s.remaining, ['3']);
  s = await tick({ ...fresh(), range: { from: '1', to: '2' } }, h.ctx);
  assert.deepEqual(s.remaining, [], 'only the range counts');
});

test('a finished phase starts its cost measurement once; one that cannot start is logged and the run goes on (Stage 6 M)', async () => {
  for (const fail of [false, true]) {
    const h = harness({ phases: [P('4')] });
    const calls = [];
    h.ctx.deps.phaseCost = (p) => {
      calls.push(p);
      if (fail) throw new Error('boom');
    };
    let s = await tick(fresh(), h.ctx);
    h.phases[0].complete = true;
    h.agents[0].state = 'done';
    s = await tick(s, h.ctx);
    assert.deepEqual(calls, ['4']);
    assert.ok(h.notes.some((x) => x.key === 'phaseDone' && x.vars.phase === '4'), JSON.stringify(h.notes));
    assert.equal(h.logs.includes('phase 4 cost: not measured: boom'), fail, h.logs.join('\n'));
    s = await tick(s, h.ctx);
    assert.deepEqual(calls, ['4'], 'measured once');
  }
});

test('a lane job\'s other transcripts are logged before claude rm takes its state: at a relaunch and at phase close (Stage 6 M)', async () => {
  const h = harness({ phases: [P('4'), P('5', ['4'])] });
  const order = [];
  h.ctx.deps.jobSessions = (id, cwd) => {
    order.push(`ids ${id}`);
    assert.equal(cwd, h.root);
    return new Set([id, `${id}-0000-4000-8000-000000000000`, `fork-${id}`]);
  };
  const { rm } = h.ctx.deps.claude;
  h.ctx.deps.claude.rm = (id) => {
    order.push(`rm ${id}`);
    return rm(id);
  };
  let s = await tick(fresh(), h.ctx);
  h.agents[0].state = 'done';
  h.fp = 'B';
  s = await tick(s, h.ctx); // relaunched: s1 goes, s2 starts
  assert.equal(s.lane.sessionId, 's2');
  h.phases[0].complete = true;
  h.agents.find((a) => a.id === 's2').state = 'blocked';
  s = await tick(s, h.ctx); // phase 4 done
  assert.deepEqual(order, ['ids s1', 'rm s1', 'ids s2', 'rm s2']);
  assert.deepEqual(h.logs.filter((l) => / job /.test(l)), ['phase 4 job s1 sessions fork-s1', 'phase 4 job s2 sessions fork-s2']);
});

test('a job state that cannot be read before claude rm is logged; the phase still closes and is measured (Stage 6 M)', async () => {
  const h = harness({ phases: [P('4')] });
  const calls = [];
  h.ctx.deps.phaseCost = (p) => calls.push(p);
  h.ctx.deps.jobSessions = () => {
    throw new Error('EACCES: state.json');
  };
  let s = await tick(fresh(), h.ctx);
  h.phases[0].complete = true;
  h.agents[0].state = 'blocked';
  s = await tick(s, h.ctx);
  assert.ok(h.logs.includes('phase 4 job s1: its sessions were not read: EACCES: state.json'), h.logs.join('\n'));
  assert.deepEqual(h.removed, ['s1']);
  assert.deepEqual(calls, ['4']);
  assert.ok(h.notes.some((x) => x.key === 'phaseDone'));
  assert.equal(s.lane, null);
});
