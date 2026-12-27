import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers/tmp.mjs';
import { runDaemon, tick } from '../lib/supervisor.mjs';
import { DEFAULTS } from '../lib/config.mjs';
import { readLaneStatus, writeLaneStatus } from '../lib/run-status.mjs';
import { laneSessionName } from '../lib/claude.mjs';
import { askOwner, markDelivered, readQuestions, stopQuestion, writeQuestions } from '../lib/questions.mjs';
import { answerQuestion } from '../lib/answers.mjs';
import { attendFile, clearAttend, writeAttend } from '../lib/attend.mjs';
import { writeLimitReset } from '../lib/limit-reset.mjs';
import { ACCOUNT_RESUME_TEXT, NETWORK_RESUME_TEXT, LIMIT_NOTE_RESUME_TEXT } from '../lib/headless.mjs';
import { msg } from '../lib/messages.mjs';
import { COMMANDS_ENDED, stallWakePrompt } from '../lib/wake.mjs';

const WOKE = (id) => `backgrounded · ${id} · lane\nnote: woke session ${id} with its saved options (--name, --permission-mode, --settings, --append-system-prompt, --disallowedTools, --model)\n`;
const COPY = (id) => `note: session is already running in the background, so this started a copy as ${id}\nbackgrounded · ${id} · lane\n`;
const DOWN = (cmd, id) => new Error(`claude ${cmd} failed: couldn't confirm ${id} was stopped — the background service may be restarting. Try again in a moment.`);
const fresh = () => ({ lane: null, finished: false, halted: false });

// A full-mode supervisor for phase 2 with a fake claude that can stop, remove and resume sessions.
function harness() {
  const root = tmpDir('wake');
  fs.mkdirSync(path.join(root, '.planning'));
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const h = {
    root, phases: [{ number: '2', deps: [], complete: false, verification: null }], agents: [], launched: [], removed: [], stopped: [], resumed: [],
    notes: [], logs: [], resumeOut: [], activity: null, replies: [], failStop: false, failRm: false, fp: 'A',
    // the background service: down (stop, rm and resume fail with its message) until a kick starts it; stuck: kick fails
    down: false, stuck: false, kicks: 0,
    advance(min) { clock += min * 60000; },
    now: () => new Date(clock),
  };
  let n = 0;
  h.ctx = {
    root, mode: 'full', config: structuredClone(DEFAULTS), turboRun: 'node x',
    deps: {
      loadPhases: () => h.phases,
      claude: {
        launchBg: (opts, cwd) => { const id = `${++n}a2b3c4d`; h.launched.push({ id, cwd, ...opts }); h.agents.push({ id, name: opts.name, cwd, state: 'working' }); return id; },
        list: () => h.agents.map((a) => ({ ...a })),
        stop: (id) => {
          h.stopped.push(id);
          if (h.down) throw DOWN('stop', id);
          if (h.failStop) throw new Error('claude stop failed: timed out');
          const a = h.agents.find((x) => x.id === id);
          if (!a) throw new Error(`claude stop failed: no session ${id}`);
          a.state = 'stopped';
        },
        rm: (id) => {
          h.removed.push(id);
          if (h.down) throw DOWN('rm', id);
          if (h.failRm) throw new Error('claude rm failed: timed out');
          if (!h.agents.some((a) => a.id === id)) throw new Error(`claude rm failed: no session ${id}`);
          h.agents = h.agents.filter((a) => a.id !== id);
        },
        kick: (during) => {
          h.kicks++;
          if (h.stuck) throw new Error('the background service did not list the kick session c0ffee');
          h.down = false;
          return during ? during() : 'c0ffee';
        },
        resume: (target, prompt, cwd) => {
          if (h.down) throw DOWN('--resume', target);
          h.resumed.push({ target, prompt, cwd });
          const out = h.resumeOut.length ? h.resumeOut.shift() : null;
          if (out instanceof Error) throw out;
          const copy = out && /copy as (\w+)/.exec(out);
          if (copy) {
            h.agents.push({ id: copy[1], name: laneSessionName(root, '2'), cwd: root, state: 'working' });
            return out;
          }
          const lane = h.agents.find((a) => target.startsWith(a.id));
          if (lane) lane.state = 'working';
          return out ?? WOKE(lane?.id ?? target);
        },
      },
      // replies: the times of the lane session's own assistant entries (the model answered after a wake)
      lanes: { session: (jobId) => `${jobId}-2222-4333-8444-555555555555`, activity: () => h.activity, replied: (jobId, sinceMs) => h.replies.some((ms) => ms > sinceMs) },
      fingerprint: () => h.fp,
      notify: async (key, vars) => { h.notes.push({ key, vars }); },
      now: () => new Date(clock),
      log: (line) => { h.logs.push(line); },
    },
  };
  return h;
}

// A question phase 2's lane stopped for (plan 02-01, task 2), waiting for the owner.
const STOP_Q = (over = {}) => ({
  id: '02-01-t2', phase: '2', plan: '02-01', task: '2', kind: 'decision', gate: 'blocking', header: '02-01 T2', question: 'Pick the store', context: '',
  options: [{ label: 'Files', description: '', recommended: true, signal: 'files', defer: false }, { label: 'SQLite', description: '', recommended: false, signal: 'sqlite', defer: false }],
  allowOther: true, condition: null, class: 'decision', topic: null, classified: false,
  agentId: 'a0123456789abcdef', stopped: true, state: 'open', answer: null, delivery: null, rev: 2, source: 'plan', ...over,
});
const owner = (h, id, option) => answerQuestion({ root: h.root, phase: '2', id, option, by: 'session', laneRunning: true });
const stopForOwner = (h) => {
  h.agents.find((a) => a.id === '1a2b3c4d').state = 'blocked';
  h.advance(1);
  writeLaneStatus(h.root, '2', 'needs-owner', { reason: 'owner question 02-01-t2', at: h.now().toISOString() });
};

// The lane stopped for the owner at a checkpoint: its needs-owner record, its session's turn ended.
async function stoppedLane(h) {
  let s = await tick(fresh(), h.ctx);
  writeQuestions(h.root, '2', [STOP_Q()]);
  stopForOwner(h);
  s = await tick(s, h.ctx);
  return s;
}

test('the owner answered every question the lane stopped for: claude stop, then claude --bg --resume of its session without flags (spec §5.5.1)', async () => {
  const h = harness();
  let s = await stoppedLane(h);
  assert.deepEqual(h.resumed, [], 'nothing answered yet');
  assert.equal(h.notes.at(-1).key, 'laneNeedsOwner');
  owner(h, '02-01-t2', 1);
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.stopped, ['1a2b3c4d']);
  assert.equal(h.resumed.length, 1);
  assert.equal(h.resumed[0].target, '1a2b3c4d-2222-4333-8444-555555555555');
  assert.equal(h.resumed[0].cwd, h.root);
  assert.match(h.resumed[0].prompt, /^The owner answered the questions phase 2 stopped for: 02-01-t2\. /);
  assert.match(h.resumed[0].prompt, /node x questions 2 --deliver/);
  assert.ok(!/\bfiles\b/.test(h.resumed[0].prompt), 'no answer text in the argv');
  assert.equal(h.launched.length, 1, 'no new session');
  assert.equal(s.lane.sessionId, '1a2b3c4d');
  assert.equal(s.lane.launchedAt, h.now().toISOString(), 'the needs-owner record no longer counts');
  assert.ok(h.logs.includes('wake phase 2: woke session 1a2b3c4d'));
  // v0.11.10: the log names who answered
  assert.ok(h.logs.some((l) => l.endsWith(': answered: 02-01-t2 by the owner; waking session 1a2b3c4d')), h.logs.join('\n'));
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 1, 'the woken session works: no second wake');
});

// v0.11.10 (live run 2026-12-04: an answer given --by agent was logged as the owner's): the wake names the assistant
test('an answer of the owner\'s assistant wakes the lane as the assistant\'s in the log, never as the owner\'s', async () => {
  const h = harness();
  let s = await stoppedLane(h);
  answerQuestion({ root: h.root, phase: '2', id: '02-01-t2', option: 1, by: 'agent', laneRunning: true });
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 1);
  assert.ok(h.logs.some((l) => l.endsWith(": answered: 02-01-t2 by the owner's assistant, not by the owner; waking session 1a2b3c4d")), h.logs.join('\n'));
  assert.ok(!h.logs.some((l) => /the owner answered/.test(l)), h.logs.join('\n'));
});

test('an open stop keeps the lane waiting; the same answers wake it twice at most, then the owner is told again', async () => {
  const h = harness();
  let s = await stoppedLane(h);
  writeQuestions(h.root, '2', [STOP_Q(), STOP_Q({ id: '02-02-t1', plan: '02-02', task: '1' })]);
  owner(h, '02-01-t2', 1);
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 0, '02-02-t1 is still open');
  owner(h, '02-02-t1', 2);
  h.advance(1);
  s = await tick(s, h.ctx);
  stopForOwner(h);
  s = await tick(s, h.ctx);
  stopForOwner(h);
  const before = h.notes.length;
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 2);
  assert.equal(s.lane.woken.count, 2);
  assert.match(s.lane.woken.key, /^02-01-t2:2:\S+,02-02-t1:2:\S+$/);
  assert.deepEqual(h.notes.slice(before).map((x) => x.key), ['laneNeedsOwner']);
});

test('a copy is stopped and removed and the wake tried once more; a second copy starts a new session that delivers by the continuation path (spec §5.5.1 step 4)', async () => {
  const h = harness();
  let s = await stoppedLane(h);
  owner(h, '02-01-t2', 1);
  h.resumeOut.push(COPY('c0ffee01'), COPY('c0ffee02'));
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 2);
  assert.deepEqual(h.stopped, ['1a2b3c4d', 'c0ffee01', '1a2b3c4d', 'c0ffee02']);
  assert.deepEqual(h.removed, ['c0ffee01', 'c0ffee02', '1a2b3c4d']);
  assert.equal(h.launched.length, 2);
  assert.equal(s.lane.sessionId, '2a2b3c4d');
  assert.equal(h.launched[1].prompt, "Resume phase 2. Run the turbo-phase skill with arguments: 2 --resume. Before its step loop, deliver the answers to 02-01-t2: run node x questions 2 --deliver and follow the skill's section Owner questions, Delivery. This is a new session: SendMessage cannot reach those agents, so take the continuation path for each.");
  assert.deepEqual(h.agents.map((a) => a.id), ['2a2b3c4d'], 'no copy left');
});

test('output that is neither a wake nor a copy, or an error, never counts as a wake: one more try, then a new session (Review Focus 2)', async () => {
  const h = harness();
  let s = await stoppedLane(h);
  owner(h, '02-01-t2', 1);
  h.resumeOut.push('Resumed.\n', new Error('claude --resume failed: exit status 1'));
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 2);
  assert.ok(h.logs.includes('wake phase 2 attempt 1: claude reported neither a wake nor a copy'));
  assert.ok(h.logs.includes('wake phase 2 attempt 2: claude --resume failed: exit status 1'));
  assert.equal(s.lane.sessionId, '2a2b3c4d');
});

test('any relaunch of the lane (here after paused-context) carries the owner\'s undelivered answers', async () => {
  const h = harness();
  let s = await tick(fresh(), h.ctx);
  writeQuestions(h.root, '2', [STOP_Q()]);
  owner(h, '02-01-t2', 1);
  h.agents[0].state = 'done';
  h.advance(1);
  writeLaneStatus(h.root, '2', 'paused-context', { reason: 'before uat', at: h.now().toISOString() });
  s = await tick(s, h.ctx);
  assert.equal(h.launched.length, 2);
  assert.match(h.launched[1].prompt, /deliver the answers to 02-01-t2: run node x questions 2 --deliver/);
  assert.equal(h.resumed.length, 0);
});

test('a lane that writes nothing for stall_minutes is woken with the interruption prompt; twice at most, then the owner is told once (spec §5.5.6)', async () => {
  const h = harness();
  let s = await tick(fresh(), h.ctx);
  h.activity = { lastMs: h.now().getTime(), active: 0 };
  h.advance(14);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 0);
  h.advance(2);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 1);
  assert.match(h.resumed[0].prompt, /^This session was interrupted: nothing was written for 16 minutes\. Run node x view --json/);
  assert.deepEqual(s.lane.stall, { count: 1, at: h.now().toISOString() });
  h.advance(10);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 1, 'stall_minutes after the wake first');
  h.advance(6);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 2);
  h.advance(16);
  s = await tick(s, h.ctx);
  h.advance(16);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 2);
  assert.deepEqual(h.notes.filter((x) => x.key === 'laneStalled').map((x) => [x.vars.phase, x.vars.wakes, x.vars.id]), [['2', 2, '1a2b3c4d']]);
  h.activity = { lastMs: h.now().getTime(), active: 0 };
  h.replies.push(h.now().getTime());
  s = await tick(s, h.ctx);
  assert.equal(s.lane.stall, null, 'it answered and wrote again: a new spell');
});

// #8: a phase session lane the account's usage limit stopped is the build path's case too: it waits for the reset,
// never stall-woken, then goes on in the same session; a limit that does not reset in the waits allowed is left to the
// usual checks.
test('#8: a phase lane the usage limit stopped waits for the reset, no stall wake; then the same session goes on; limitMaxWaits in a row, then the usual checks', async () => {
  const h = harness();
  h.ctx.deps.limitMaxWaits = 2;
  let stop = null;
  h.ctx.deps.lanes.limit = (id, sinceMs) => (stop && stop.atMs > sinceMs ? { limit: '5-hour', resets: stop.resets, atMs: stop.atMs } : null);
  let s = await tick(fresh(), h.ctx);
  const hit = () => {
    stop = { resets: 'soon', atMs: h.now().getTime() };
    h.agents[0].state = 'blocked';
    h.activity = { lastMs: h.now().getTime(), active: 0 };
  };
  const TARGET = '1a2b3c4d-2222-4333-8444-555555555555';
  const RESUME = `The account usage limit that stopped you has reset. Go on exactly where you stopped. ${COMMANDS_ENDED}`;
  h.advance(1);
  hit();
  h.advance(1);
  s = await tick(s, h.ctx);
  // «soon» names no time: the build path's retry wait, 15 minutes
  assert.deepEqual([s.lane.limit.until, s.lane.limit.waits], ['2026-01-01T00:17:00.000Z', 1]);
  assert.ok(h.logs.includes("phase 2: the account's usage limit stopped session 1a2b3c4d (resets soon); it goes on in the same session after 2026-01-01T00:17:00.000Z; nothing wakes it until then"), h.logs.join('\n'));
  h.advance(14);
  s = await tick(s, h.ctx);
  assert.deepEqual([h.resumed.length, h.notes.map((x) => x.key)], [0, []], 'silent past stall_minutes and blocked past the notice: it waits');
  h.advance(2);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.resumed.map((r) => [r.target, r.prompt]), [[TARGET, RESUME]]);
  // the limit stops it again at once: a second wait; a third stop in a row is past limitMaxWaits
  for (const n of [2, 3]) {
    h.advance(1);
    hit();
    h.advance(1);
    s = await tick(s, h.ctx);
    if (n === 2) {
      assert.equal(s.lane.limit.waits, 2);
      h.advance(16);
      s = await tick(s, h.ctx);
      assert.equal(h.resumed.length, 2);
    }
  }
  assert.equal(s.lane.limit.gaveUp, true);
  assert.ok(h.logs.includes("phase 2: the account's usage limit did not reset in 2 waits; session 1a2b3c4d is left to the usual checks"), h.logs.join('\n'));
  h.advance(16);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 3);
  assert.match(h.resumed[2].prompt, /^This session was interrupted: nothing was written for 17 minutes/);
});

// v0.13.2: «resets 4am» read after 4am (the supervisor was down, or its checks failed) meant the 4am of the next day.
test('a lane\'s usage limit read after its reset goes on at once, not a day later', async () => {
  const h = harness();
  let stop = null;
  h.ctx.deps.lanes.limit = (id, sinceMs) => (stop && stop.atMs > sinceMs ? { limit: '5-hour', resets: '4am (UTC)', atMs: stop.atMs } : null);
  let s = await tick(fresh(), h.ctx);
  h.advance(180);
  stop = { atMs: h.now().getTime() };
  h.agents[0].state = 'blocked';
  h.activity = { lastMs: h.now().getTime(), active: 0 };
  h.advance(65);
  s = await tick(s, h.ctx);
  assert.equal(s.lane.limit.until, '2026-01-01T04:06:00.000Z', 'the reset of 04:00 is over');
  h.advance(2);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 1);
});

// v0.13.2: a reset turbo cannot read: 8 waits of 15 minutes, then the lane was woken as silent into the same limit, and a
// card said that waking did not help, days before the reset.
test('a lane whose reset cannot be read tries again for days, says so, and never counts as one the limit gave up on', async () => {
  const h = harness();
  let stop = null;
  h.ctx.deps.lanes.limit = (id, sinceMs) => (stop && stop.atMs > sinceMs ? { limit: 'weekly', resets: stop.resets, atMs: stop.atMs } : null);
  let s = await tick(fresh(), h.ctx);
  const hit = async (resets) => {
    h.advance(1);
    stop = { resets, atMs: h.now().getTime() };
    h.agents[0].state = 'blocked';
    h.activity = { lastMs: h.now().getTime(), active: 0 };
    s = await tick(s, h.ctx);
    return (Date.parse(s.lane.limit.until) - h.now().getTime()) / 60000;
  };
  const minutes = [];
  for (let n = 0; n < 12; n++) {
    minutes.push(await hit('some day'));
    assert.equal(s.lane.limit.unread, true);
    h.advance(minutes.at(-1) + 1);
    s = await tick(s, h.ctx);
  }
  assert.deepEqual(minutes, [15, 15, 15, 15, 60, 60, 60, 60, 60, 60, 60, 60]);
  assert.deepEqual([h.resumed.length, h.notes.map((x) => x.key), s.lane.limit.gaveUp], [12, ['accountWaits'], undefined], 'no wake for silence, no failure: one notice after an hour of tries');
  assert.equal(h.logs.filter((l) => l === "phase 2: turbo cannot read when that limit resets («some day»): it tries the session again at that time, then every hour, for about 8 days (renewed sooner: turbo-run limit-reset)").length, 1, h.logs.join('\n'));
  // a stop that names its reset after them has its own waits
  assert.equal(await hit('9am (UTC)') > 0, true);
  assert.deepEqual([s.lane.limit.unread, s.lane.limit.gaveUp], [undefined, undefined]);
});

// v0.13.2: a lane whose login expired was silent for 15 minutes, was woken twice into the same error, and the owner read
// «waking it did not help, look inside: claude attach …», never that a login was missing.
test('a lane the expired login stopped waits for it: the owner is told once to log in, nothing counts as silence, and the same session goes on after it', async () => {
  const h = harness();
  let stop = null;
  h.ctx.deps.lanes.limit = (id, sinceMs) => (stop && stop.atMs > sinceMs ? { kind: 'auth', limit: null, resets: null, atMs: stop.atMs } : null);
  let s = await tick(fresh(), h.ctx);
  const hit = async () => {
    h.advance(1);
    stop = { atMs: h.now().getTime() };
    h.agents[0].state = 'blocked';
    h.activity = { lastMs: h.now().getTime(), active: 0 };
    s = await tick(s, h.ctx);
  };
  await hit();
  assert.deepEqual([s.lane.limit.kind, s.lane.limit.unread, s.lane.limit.until], ['auth', true, '2026-01-01T00:16:00.000Z']);
  for (let n = 0; n < 6; n++) {
    h.advance(61);
    s = await tick(s, h.ctx);
    await hit();
  }
  assert.equal(h.resumed.length, 6, 'tried again by itself');
  assert.ok(h.resumed.every((r) => r.target === LANE_TARGET && r.prompt === `${ACCOUNT_RESUME_TEXT} ${COMMANDS_ENDED}`), JSON.stringify(h.resumed));
  assert.deepEqual(h.notes, [{ key: 'accountWaits', vars: { phase: '2', kind: 'auth' } }], 'told once, and no notice of a silent lane');
  assert.match(msg('en', 'accountWaits', h.notes[0].vars).body, /\/login/);
  assert.ok(h.logs.includes('phase 2: the login of the account expired and stopped session 1a2b3c4d; it is tried again after 2026-01-01T00:16:00.000Z, then every hour (logged in already: turbo-run limit-reset)'), h.logs.join('\n'));
  // logged in: limit-reset ends the wait at the next check
  h.advance(1);
  writeLimitReset(h.root, h.now());
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 7);
});

// #68: a lane's session that lost the network was silent for stall_minutes, was woken twice into the same error, and the owner heard
// that waking did not help
test('#68: a lane whose session could not reach the API waits for the network: the host is looked for every minute, and the same session goes on; told once, never as a silent lane', async () => {
  const REACH = "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)";
  const RESUME = `${NETWORK_RESUME_TEXT} ${COMMANDS_ENDED}`;
  const h = harness();
  let stop = null;
  const looks = [];
  let answers = false;
  h.ctx.deps.lanes.limit = (id, sinceMs) => (stop && stop.atMs > sinceMs ? { kind: 'network', limit: null, resets: null, error: REACH, atMs: stop.atMs } : null);
  h.ctx.deps.apiAnswers = async () => {
    looks.push(h.now().toISOString().slice(11, 16));
    return answers;
  };
  let s = await tick(fresh(), h.ctx);
  const hit = async () => {
    h.advance(1);
    stop = { atMs: h.now().getTime() };
    h.agents[0].state = 'blocked';
    h.activity = { lastMs: h.now().getTime(), active: 0 };
    s = await tick(s, h.ctx);
  };
  const pass = async (minutes) => {
    for (let i = 0; i < minutes * 2; i++) {
      h.advance(0.5);
      s = await tick(s, h.ctx);
    }
  };
  await hit();
  assert.deepEqual([s.lane.limit.kind, s.lane.limit.from, s.lane.limit.until], ['network', '2026-01-01T00:01:00.000Z', '2026-01-01T00:16:00.000Z']);
  assert.ok(h.logs.includes(`phase 2: session 1a2b3c4d could not reach the API (${REACH}); it waits for the network since 2026-01-01T00:01:00.000Z and goes on in the same session once the API's host answers (looked for every minute), after 2026-01-01T00:16:00.000Z at the latest; nothing wakes it until then`), h.logs.join('\n'));
  await pass(3);
  assert.deepEqual([looks, h.resumed.length], [['00:02', '00:03', '00:04'], 0]);
  answers = true;
  await pass(1);
  assert.deepEqual(h.resumed.map((r) => [r.target, r.prompt]), [[LANE_TARGET, RESUME]]);
  assert.ok(h.logs.includes("phase 2: the API's host answers again; session 1a2b3c4d goes on"), h.logs.join('\n'));
  // the session did not reach it all the same: the next wait has no look, and is the same outage
  const before = looks.length;
  await hit();
  assert.deepEqual([s.lane.limit.from, s.lane.limit.waits], ['2026-01-01T00:01:00.000Z', 2]);
  await pass(14);
  assert.deepEqual([looks.length, h.resumed.length], [before, 1]);
  await pass(1);
  assert.equal(h.resumed.length, 2);
  assert.ok(h.logs.includes('phase 2: session 1a2b3c4d is tried again'), h.logs.join('\n'));
  // tried for longer than an hour: told once, by its own name
  answers = false;
  for (let n = 0; n < 5; n++) {
    await hit();
    h.advance(61);
    s = await tick(s, h.ctx);
  }
  assert.deepEqual(h.notes, [{ key: 'accountWaits', vars: { phase: '2', kind: 'network' } }]);
  assert.match(msg('en', 'accountWaits', h.notes[0].vars).body, /cannot reach the API.*goes on by itself once it can; at once: turbo-run limit-reset$/);
  assert.match(msg('ru', 'accountWaits', h.notes[0].vars).body, /не может связаться с API.*продолжит сам, как только связь появится; сразу: turbo-run limit-reset$/);
  // the session worked again, and the network went once more: a new wait
  h.advance(1);
  h.replies.push(h.now().getTime());
  await hit();
  assert.deepEqual([s.lane.limit.waits, s.lane.limit.from], [1, s.lane.limit.since]);
});

// The hostile read of 0.13.7: 97 wakes in 24 hours. A half answer is an answer of the session's own: it ended the run of waits and, once
// those were over, the count of the stall wakes, each wake for the tokens of the whole context.
// A line for the lane's session, in ticks of half a minute: session(minutes since it was started or woken, minutes since the start)
// says how it ends there: 'cut' in the middle of an answer, 'down' with nothing answered, or null, still at work ('quiet': and trying
// to reach the API).
const LOST = "API Error: Connection lost mid-response. The response above may be incomplete.";
const NO_HOST = "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)";
async function onLine(h, { minutes, session, onWake = () => {} }) {
  let stop = null;
  h.ctx.deps.lanes.limit = (id, sinceMs) => (stop && stop.atMs > sinceMs ? { kind: 'network', limit: null, resets: null, ...stop } : null);
  let s = await tick(fresh(), h.ctx);
  const t0 = h.now().getTime();
  let from = t0;
  for (let i = 0; i < minutes * 2; i++) {
    h.advance(0.5);
    const now = h.now().getTime();
    if (h.agents[0].state === 'working') {
      const end = session((now - from) / 60000, (now - t0) / 60000);
      if (end === null || end === 'cut') h.replies.push(now);
      h.activity = { lastMs: now, active: 0 };
      if (end === 'cut' || end === 'down') {
        stop = { atMs: now, ...(end === 'cut' ? { error: LOST, reached: true } : { error: NO_HOST }) };
        h.agents[0].state = 'blocked';
      }
    }
    const woken = h.resumed.length;
    // (a supervisor that halted has ended)
    if (!s.halted) s = await tick(s, h.ctx);
    if (h.resumed.length > woken) {
      from = h.now().getTime();
      onWake((from - t0) / 60000);
    }
  }
  return s;
}

// (the eight were over in 17 minutes: a line that was bad for 20 minutes at night would have stopped the phase until the morning)
test('#68: a line that cuts every answer for 25 minutes, or for 3 hours, and then heals: the phase goes on by itself, its waits longer each time', async () => {
  for (const [bad, wakes, notes] of [[25, [2, 7, 23, 53], 0], [180, [2, 7, 23, 53, 99, 159, 220], 1]]) {
    const h = harness();
    h.ctx.deps.apiAnswers = async () => true;
    const at = [];
    const s = await onLine(h, { minutes: 600, onWake: (m) => at.push(Math.round(m)), session: (awake, m) => (m < bad && awake >= 0.5 ? 'cut' : null) });
    assert.deepEqual([s.halted, h.agents[0].state, h.launched.length], [false, 'working', 1], `${bad} min`);
    assert.ok(at.length === wakes.length && at.every((m, i) => Math.abs(m - wakes[i]) <= 1), `${bad} min: ${at}`);
    assert.equal(h.notes.length, notes, JSON.stringify(h.notes));
  }
});

test('#68: the log and lane.limit say which outage of 8 it is and when the session goes on; limit-reset ends that wait at once', async () => {
  const h = harness();
  h.ctx.deps.apiAnswers = async () => true;
  const s = await onLine(h, { minutes: 10, session: (awake) => (awake >= 0.5 ? 'cut' : null) });
  const { outage, goesOn, until, from } = s.lane.limit;
  assert.deepEqual([outage, goesOn, until], [3, until, new Date(Date.parse(from) + 15 * 60000).toISOString()]);
  assert.ok(h.logs.includes(`phase 2: session 1a2b3c4d lost its connection to the API (${LOST}), outage 3 of 8 with no progress between them; it goes on in the same session at ${goesOn}; nothing wakes it until then`), h.logs.slice(-2).join('\n'));
  assert.ok(h.logs.some((l) => / outage 2 of 8 with no progress between them; it goes on in the same session at \S+Z, once the API's host answers, after \S+Z at the latest; nothing wakes it until then$/.test(l)), h.logs.join('\n'));
  const woken = h.resumed.length;
  writeLimitReset(h.root, new Date(h.now().getTime() + 1));
  h.advance(0.5);
  await tick(s, h.ctx);
  assert.equal(h.resumed.length, woken + 1);
});

test('#68: a day on a line that cuts every answer, soon or after the hour Claude Code tries by itself: 8 wakes, then the phase stops, and nothing wakes it', async () => {
  for (const after of [0.5, 55]) {
    const h = harness();
    h.ctx.deps.apiAnswers = async () => true;
    const s = await onLine(h, { minutes: 24 * 60, session: (awake) => (awake >= after ? 'cut' : null) });
    assert.deepEqual([h.resumed.length, s.halted, h.launched.length], [8, true, 1], `cut after ${after} min`);
    assert.deepEqual(h.notes, [{ key: 'accountWaits', vars: { phase: '2', kind: 'network' } }, { key: 'laneNetwork', vars: { phase: '2', error: LOST } }], 'told once that it waits, at the fifth, and once that it stopped');
    assert.ok(h.logs.includes(`phase 2: session 1a2b3c4d lost its connection to the API again after 8 outages with no progress between them (${LOST}); the phase stops`), h.logs.slice(-3).join('\n'));
  }
  // what the owner reads: that it stopped, on what, and what to do; never the word that ends a wait
  for (const lang of ['en', 'ru']) {
    for (const lead of [false, true]) {
      const m = msg(lang, 'laneNetwork', { phase: '2', error: LOST }, { lead });
      assert.match(m.title, lang === 'ru' ? /^Фаза 2 остановилась: Claude Code всё время теряет связь с API$/ : /^Phase 2 stopped: Claude Code keeps losing its connection to the API$/);
      assert.ok(m.body.includes(LOST), m.body);
      assert.match(m.body, lang === 'ru' ? /Проверьте интернет, DNS и прокси/ : /Check the internet connection, the DNS and the proxy/);
      assert.doesNotMatch(m.body, /limit-reset|by itself|сам,/);
      assert.equal(m.body.endsWith('/turbo-autonomous resume 2'), !lead, m.body);
    }
  }
});

test('#68: started again by the owner, by resume, by a new start or by hand, such a phase has its outages before it once more', async () => {
  for (const how of ['resume', 'start', 'by hand']) {
    const h = harness();
    h.ctx.deps.apiAnswers = async () => true;
    const s = await onLine(h, { minutes: 300, session: (awake) => (awake >= 0.5 ? 'cut' : null) });
    assert.equal(s.halted, true);
    // (as turbo-run resume 2 and turbo-run start leave it for the next supervisor; by hand: a start after the owner's own word to the session)
    if (how === 'by hand') h.agents[0].state = 'working';
    const next = await tick({ ...s, halted: false, ...(how === 'resume' ? { lane: { ...s.lane, notified: {}, restarts: 0, forceRelaunch: true } } : { takeover: true }) }, h.ctx);
    assert.deepEqual([next.halted, h.launched.length, next.lane.outages, next.lane.limit], [false, how === 'by hand' ? 1 : 2, undefined, undefined], how);
  }
});

test('#68: progress of the phase between two outages begins the count again; a try of the same outage is none of them', async () => {
  const h = harness();
  h.ctx.deps.apiAnswers = async () => true;
  // a commit before every third cut: it begins the gaps again too
  let cuts = 0;
  const s = await onLine(h, { minutes: 10 * 60, session: (awake) => {
    if (awake < 0.5) return null;
    if (++cuts % 3 === 0) h.fp = `commit ${cuts}`;
    return 'cut';
  } });
  assert.equal(s.halted, false);
  assert.ok(h.resumed.length > 50 && s.lane.outages.n <= 3, `${h.resumed.length} ${JSON.stringify(s.lane.outages)}`);
});

test('#68: an ordinary outage, of 25 minutes or of a whole night, ends by itself: the same session goes on, and nothing stops', async () => {
  for (const [length, looks, notes] of [[25, true, 0], [25, false, 0], [8 * 60, true, 1], [8 * 60, false, 1]]) {
    const h = harness();
    const up = () => { const m = (h.now().getTime() - Date.parse('2026-01-01T00:00:00Z')) / 60000; return m < 20 || m >= 20 + length; };
    // behind a proxy no look tells anything
    h.ctx.deps.apiAnswers = async () => looks && up();
    // it begins in the middle of an answer; each try into it ends after Claude Code's own three minutes
    const s = await onLine(h, { minutes: length + 100, session: (awake, m) => (up() ? null : m === 20 ? 'cut' : awake >= 3 ? 'down' : 'quiet') });
    const what = `${length} min, looks: ${looks}`;
    assert.deepEqual([s.halted, h.agents[0].state, h.launched.length], [false, 'working', 1], what);
    assert.ok(h.resumed.length >= 2 && h.resumed.every((r) => r.prompt === `${NETWORK_RESUME_TEXT} ${COMMANDS_ENDED}`), what);
    assert.deepEqual(h.notes.map((x) => [x.key, x.vars.kind]), Array(notes).fill(['accountWaits', 'network']), what);
    assert.deepEqual([s.lane.outages.n, s.lane.limit?.until ?? null], [1, null], what);
  }
});

test('a usage limit with no reset turbo can read is told to the owner once it lasts longer than an hour', async () => {
  const h = harness();
  let stop = null;
  h.ctx.deps.lanes.limit = (id, sinceMs) => (stop && stop.atMs > sinceMs ? { limit: 'monthly spend', resets: null, atMs: stop.atMs } : null);
  let s = await tick(fresh(), h.ctx);
  const told = [];
  for (let n = 0; n < 7; n++) {
    h.advance(1);
    stop = { atMs: h.now().getTime() };
    h.agents[0].state = 'blocked';
    h.activity = { lastMs: h.now().getTime(), active: 0 };
    s = await tick(s, h.ctx);
    told.push(h.notes.length);
    h.advance(61);
    s = await tick(s, h.ctx);
  }
  assert.deepEqual(told, [0, 0, 0, 0, 1, 1, 1]);
  assert.deepEqual(h.notes[0], { key: 'accountWaits', vars: { phase: '2', kind: 'limit' } });
});

// #35 (turbo 0.11.10): the account's usage limit can be renewed before the time Claude Code named (an upgrade, extra
// usage); turbo-run limit-reset is the owner's word (lib/limit-reset.mjs). A lane whose session the limit stopped (limit:
// the probe's answer since a time; hit: the stop now) waits for the word or the time, whichever comes first.
function limitLane(h) {
  let stop = null;
  h.ctx.deps.lanes.limit = (id, sinceMs) => (stop && stop.atMs > sinceMs ? { limit: 'weekly', resets: stop.resets, atMs: stop.atMs } : null);
  return (atMs = h.now().getTime()) => {
    stop = { resets: 'Jan 3, 9am (UTC)', atMs };
    h.agents.find((a) => a.id === '1a2b3c4d').state = 'blocked';
    h.activity = { lastMs: h.now().getTime(), active: 0 };
  };
}
const LANE_TARGET = '1a2b3c4d-2222-4333-8444-555555555555';
const LIMIT_RESUME = `The account usage limit that stopped you has reset. Go on exactly where you stopped. ${COMMANDS_ENDED}`;

test('#35: limit-reset ends a lane\'s usage-limit wait at the next check: the same session goes on, the wait is not counted, a word from before a wait wakes nothing', async () => {
  const h = harness();
  h.ctx.deps.limitMaxWaits = 1;
  const hit = limitLane(h);
  let s = await tick(fresh(), h.ctx);
  h.advance(1);
  hit();
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lane.limit.until, s.lane.limit.waits], ['2026-01-03T09:01:00.000Z', 1]);
  h.advance(5);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 0, 'it waits');
  writeLimitReset(h.root, h.now());
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.resumed.map((r) => [r.target, r.prompt]), [[LANE_TARGET, LIMIT_RESUME]]);
  assert.deepEqual([s.lane.sessionId, s.lane.limit.until, s.lane.limit.waits], ['1a2b3c4d', null, 0]);
  assert.ok(h.logs.includes("phase 2: the owner said the account's usage limit has reset (turbo-run limit-reset); session 1a2b3c4d goes on now instead of after 2026-01-03T09:01:00.000Z; this wait is not counted"), h.logs.join('\n'));
  // the limit is still on: the session stops again and waits again; one wait allowed, and it is this one
  h.advance(1);
  hit();
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lane.limit.until, s.lane.limit.waits, s.lane.limit.gaveUp], ['2026-01-03T09:01:00.000Z', 1, undefined]);
  // the word from before this wait wakes nothing
  h.advance(30);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 1);
});

// review of #35 (finding 9): the build path's nap takes one word for one wait; the lane path keeps the word that ended a
// wait of the session (lane.limit.heard), so a clock set back to before the word never lets it end the next wait too.
test('#35: one word ends one wait of a lane session: with the clock set back, the next wait is not ended by the same word', async () => {
  const h = harness();
  const hit = limitLane(h);
  let s = await tick(fresh(), h.ctx);
  h.advance(1);
  hit();
  h.advance(1);
  s = await tick(s, h.ctx);
  h.advance(5);
  const word = writeLimitReset(h.root, h.now()).at;
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 1);
  assert.equal(s.lane.limit.heard, word);
  // the machine's clock goes back ten minutes, to before the word; the limit stops the session again there
  h.advance(-10);
  hit(Date.parse(s.lane.limit.at) + 1000);
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(s.lane.limit.until, '2026-01-03T09:01:00.000Z');
  assert.ok(Date.parse(s.lane.limit.since) < Date.parse(word), 'this wait began before the word, by the clock');
  // the clock passes the word again: the word ended a wait of this session already
  h.advance(10);
  s = await tick(s, h.ctx);
  assert.deepEqual([h.resumed.length, s.lane.limit.heard], [1, word]);
});

// review of #35 (finding 11): a full lane under a safe-mode supervisor waits for the owner, never for a resume: a wait a
// full-mode supervisor recorded is none now, so status, the pane and limit-reset do not show or promise it.
test('#35: a full lane\'s usage-limit wait under a supervisor restarted in safe mode is no wait: cleared, never resumed', async () => {
  const h = harness();
  const hit = limitLane(h);
  let s = await tick(fresh(), h.ctx);
  h.advance(1);
  hit();
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lane.mode, s.lane.limit.until], ['full', '2026-01-03T09:01:00.000Z']);
  h.ctx.mode = 'safe';
  writeLimitReset(h.root, h.now());
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lane.limit.until, h.resumed.length], [null, 0]);
});

// #35, the «survives stop/start» half: turbo-run stop ends the lane session; turbo-run start takes the lane over from
// supervisor.json (s.takeover) and relaunches a session the stop ended as a continuation, so the old wait goes with the
// old session (a limit still on stops the new one, which waits again). A session the stop could not end (still listed
// blocked) keeps its wait, and limit-reset ends it.
test('#35: after stop and start a lane does not wait out the old usage-limit time: its ended session is relaunched; one the stop could not end waits on until limit-reset', async () => {
  const waiting = async () => {
    const h = harness();
    const hit = limitLane(h);
    let s = await tick(fresh(), h.ctx);
    h.advance(1);
    hit();
    h.advance(1);
    s = await tick(s, h.ctx);
    assert.equal(s.lane.limit.until, '2026-01-03T09:01:00.000Z');
    return { h, s };
  };
  const restarted = (s) => ({ ...JSON.parse(JSON.stringify(s)), takeover: true });
  const a = await waiting();
  a.h.agents[0].state = 'stopped';
  a.h.advance(10);
  let s = await tick(restarted(a.s), a.h.ctx);
  assert.deepEqual([s.lane.sessionId, a.h.launched.length, a.h.resumed.length], ['2a2b3c4d', 2, 0]);
  assert.ok(a.h.logs.some((l) => /session 1a2b3c4d ended \(stopped\) before this supervisor started .*relaunching it \(continuation\)/.test(l)), a.h.logs.join('\n'));
  a.h.advance(1);
  s = await tick(s, a.h.ctx);
  assert.equal(s.lane.limit, undefined, 'the wait of the session the lane no longer runs is dropped');
  const b = await waiting();
  b.h.advance(10);
  s = await tick(restarted(b.s), b.h.ctx);
  assert.deepEqual([s.lane.sessionId, b.h.launched.length, b.h.resumed.length, s.lane.limit.until], ['1a2b3c4d', 1, 0, '2026-01-03T09:01:00.000Z']);
  writeLimitReset(b.h.root, b.h.now());
  b.h.advance(1);
  s = await tick(s, b.h.ctx);
  assert.deepEqual(b.h.resumed.map((r) => [r.target, r.prompt]), [[LANE_TARGET, LIMIT_RESUME]]);
});

// #40 (v0.13.1): a phase session the usage limit made wrap up (Claude Code's wrap-up note, no stop of its own) recorded
// failed and ended its turn: the supervisor read only the stop, told the owner «stopped by a failure» and halted. note:
// Claude Code's note in the session's transcript; h.replies: the session's own words.
function notedPhase(h) {
  const t = { note: null };
  h.ctx.deps.lanes.limit = () => null;
  h.ctx.deps.lanes.limitNote = (id, sinceMs) => (t.note && t.note > sinceMs ? { note: 'wrap_up', atMs: t.note } : null);
  // the note now, the session's last words a minute later, then the record it leaves (status, or none) and its turn's end
  t.wrapUp = (status, reason = 'usage limit reached; plan 02-03 not run') => {
    t.note = h.now().getTime();
    h.advance(1);
    h.replies.push(h.now().getTime());
    if (status) writeLaneStatus(h.root, '2', status, { reason, at: h.now().toISOString() });
    h.agents.at(-1).state = 'blocked';
    h.activity = { lastMs: h.now().getTime(), active: 0, calls: [] };
    h.advance(1);
  };
  return t;
}
const NOTE_RESUME = `${LIMIT_NOTE_RESUME_TEXT} ${stallWakePrompt({ phase: '2', turboRun: 'node x', mode: 'full' })}`;

test('#40: a phase session the usage limit made wrap up, whatever it recorded, waits and goes on in the same session; the owner is never told of a failure, and no reader finds one', async () => {
  for (const status of ['failed', 'paused-context', null]) {
    const h = harness();
    let s = await tick(fresh(), h.ctx);
    const t = notedPhase(h);
    h.advance(60);
    t.wrapUp(status);
    s = await tick(s, h.ctx);
    const until = new Date(h.now().getTime() + 15 * 60000).toISOString();
    assert.deepEqual([s.halted, s.lane.limit?.until, s.lane.limit?.note, s.lane.noteWaits], [false, until, 'wrap_up', 1], `${status}`);
    assert.ok(h.logs.includes(`phase 2: the account's usage limit made session 1a2b3c4d wrap up (Claude Code's wrap-up note at 2026-01-01T01:00:00.000Z)${status ? `; the ${status} status it recorded is set aside` : ''}; the phase goes on in the same session after ${until}; nothing wakes it until then`), h.logs.join('\n'));
    assert.equal(readLaneStatus(h.root, '2').status, 'running', 'status, the pane and the brief read this record');
    // the wait: silent past stall_minutes and blocked past the notice, no wake, no word to the owner, no new session
    h.advance(14);
    s = await tick(s, h.ctx);
    assert.deepEqual([h.resumed.length, h.notes, h.launched.length], [0, [], 1], `${status}`);
    h.advance(1);
    s = await tick(s, h.ctx);
    assert.deepEqual(h.resumed.map((r) => [r.target, r.prompt]), [[LANE_TARGET, NOTE_RESUME]]);
    assert.equal(s.lane.launchedAt, h.now().toISOString(), 'what it recorded before the resume no longer counts');
    // it works and ends its turn with a failure of its own: that one counts
    h.advance(1);
    s = await tick(s, h.ctx);
    h.replies.push(h.now().getTime());
    writeLaneStatus(h.root, '2', 'failed', { reason: 'the tests are red', at: h.now().toISOString() });
    h.agents[0].state = 'blocked';
    s = await tick(s, h.ctx);
    assert.deepEqual([s.halted, h.notes.map((x) => x.key), h.resumed.length], [true, ['laneFailed'], 1], `${status}`);
  }
});

// Claude Code's note says that the session's subagents keep going on the allowance, and a phase's turn ends to wait for
// them: the resume at the end of a wait stops the session, and with it a helper that works.
test('#40: a phase turn that ended under the note while a helper works begins no wait; once none works, it does', async () => {
  const h = harness();
  let s = await tick(fresh(), h.ctx);
  const t = notedPhase(h);
  h.advance(1);
  t.wrapUp(null);
  const working = [{ active: 1, calls: [] }, { active: 0, calls: [{ id: 'toolu_b', tool: 'Bash', startMs: h.now().getTime(), timeoutMs: 3600000 }] }];
  for (const live of working) {
    for (let i = 0; i < 4; i++) {
      h.advance(5);
      h.activity = { lastMs: h.now().getTime(), ...live };
      s = await tick(s, h.ctx);
    }
    assert.deepEqual([s.lane.limit?.until, h.resumed.length, h.notes], [undefined, 0, []], JSON.stringify(live));
  }
  h.activity = { lastMs: h.now().getTime(), active: 0, calls: [] };
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lane.limit?.note, s.lane.noteWaits], ['wrap_up', 1]);
  // a session that recorded its end gave up on its helpers: it waits at once
  const g = harness();
  s = await tick(fresh(), g.ctx);
  const u = notedPhase(g);
  g.advance(1);
  u.wrapUp('failed');
  g.activity.active = 1;
  s = await tick(s, g.ctx);
  assert.deepEqual([s.halted, s.lane.limit?.note], [false, 'wrap_up']);
});

test('#40: a phase session that worked for hours past a note: its context pause relaunches it at once; a failed goes by the note once, and counts when recorded again', async () => {
  const later = async (status) => {
    const h = harness();
    let s = await tick(fresh(), h.ctx);
    const t = notedPhase(h);
    h.advance(1);
    t.note = h.now().getTime();
    h.advance(120);
    h.replies.push(h.now().getTime());
    writeLaneStatus(h.root, '2', status, { reason: 'x', at: h.now().toISOString() });
    h.agents[0].state = 'blocked';
    h.activity = { lastMs: h.now().getTime(), active: 0, calls: [] };
    s = await tick(s, h.ctx);
    return { h, s };
  };
  const paused = await later('paused-context');
  assert.deepEqual([paused.s.lane.limit, paused.h.launched.length, paused.s.lane.sessionId], [undefined, 2, '2a2b3c4d']);
  let { h, s } = await later('failed');
  assert.deepEqual([s.halted, s.lane.limit?.note], [false, 'wrap_up']);
  h.advance(16);
  s = await tick(s, h.ctx);
  h.advance(1);
  h.replies.push(h.now().getTime());
  writeLaneStatus(h.root, '2', 'failed', { reason: 'x', at: h.now().toISOString() });
  h.agents[0].state = 'blocked';
  s = await tick(s, h.ctx);
  assert.deepEqual([s.halted, h.notes.map((x) => x.key), h.resumed.length], [true, ['laneFailed'], 1]);
});

test('#40: the waits a phase\'s notes begin are bounded in a row: past them the owner is told that the limit did not reset, not of a failure, and the resume gives them back; a note of a later limit begins the count again', async () => {
  const h = harness();
  h.ctx.deps.limitMaxWaits = 2;
  let s = await tick(fresh(), h.ctx);
  const t = notedPhase(h);
  const again = async (minutes) => {
    h.advance(16);
    s = await tick(s, h.ctx);
    h.advance(minutes);
    s = await tick(s, h.ctx);
    t.wrapUp('failed');
    s = await tick(s, h.ctx);
  };
  h.advance(1);
  t.wrapUp('failed');
  s = await tick(s, h.ctx);
  await again(1);
  assert.deepEqual([s.lane.noteWaits, s.halted], [2, false], 'the limit still on: a second wait');
  await again(180);
  assert.deepEqual([s.lane.noteWaits, s.halted], [1, false], 'three hours of work, then a new limit');
  await again(1);
  assert.equal(s.lane.noteWaits, 2);
  await again(1);
  assert.deepEqual([s.halted, s.haltedFor, h.notes], [true, undefined, [{ key: 'laneLimit', vars: { phase: '2' } }]]);
  assert.ok(h.logs.includes("phase 2: Claude Code's wrap-up note came again after 2 waits of the phase (session 1a2b3c4d) for the account's usage limit; the phase stops"), h.logs.join('\n'));
  // turbo-run resume 2 --start: a new session, its waits its own
  s = { ...s, halted: false, lane: { ...s.lane, notified: {}, restarts: 0, forceRelaunch: true } };
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lane.sessionId, s.lane.limit, s.lane.noteWaits], ['2a2b3c4d', undefined, undefined]);
  h.advance(1);
  t.wrapUp('failed');
  s = await tick(s, h.ctx);
  assert.deepEqual([s.halted, s.lane.noteWaits, s.lane.limit?.note], [false, 1, 'wrap_up']);
});

// liveness: the probe's calls are the commands in flight in the lane's whole tree (lib/liveness.mjs)
const inFlight = (startMs, timeoutMs) => [{ id: 'toolu_b', tool: 'Bash', startMs, timeoutMs }];

test('liveness: a command in flight within its timeout is never stall-woken (a wake stops the session and the command); one past its timeout and the margin is woken at once, once', async () => {
  const h = harness();
  h.ctx.config.stall_minutes = 5;
  let s = await tick(fresh(), h.ctx);
  const start = h.now().getTime();
  h.activity = { lastMs: start, active: 0, calls: inFlight(start, 600000) };
  for (let i = 0; i < 12; i++) {
    h.advance(1);
    s = await tick(s, h.ctx);
  }
  assert.equal(h.resumed.length, 0, '12 minutes silent, past stall_minutes, but the 10-minute command and its margin still run');
  assert.equal(s.lane.stall ?? null, null);
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 1, 'past its timeout and the margin with nothing written: woken');
  assert.match(h.logs.join('\n'), /phase 2: a Bash command ran past its time limit and nothing was written for 13 min; waking session 1a2b3c4d/);
  // the wake restarts the count: the same command is no overrun twice; stall_minutes after the wake counts again
  h.advance(4);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 1);
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 2);
});

// 0.13.1: a call from before the last stop of the session counts no more, and a wait for the usage limit stops nothing: a
// helper's command goes on, and its end may bring the session back before the reset.
test('liveness: a helper\'s long command that was in flight when a wait for the usage limit began still keeps the lane busy once the session goes on by itself', async () => {
  const h = harness();
  let s = await tick(fresh(), h.ctx);
  h.advance(1);
  const start = h.now().getTime();
  const stop = { limit: '5-hour', resets: 'soon', atMs: start };
  h.ctx.deps.lanes.limit = (id, sinceMs) => (stop.atMs > sinceMs ? stop : null);
  h.agents[0].state = 'blocked';
  h.activity = { lastMs: start, active: 0, calls: inFlight(start, 3600000) };
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.ok(s.lane.limit.until);
  h.agents[0].state = 'working';
  for (let i = 0; i < 8; i++) {
    h.advance(5);
    s = await tick(s, h.ctx);
  }
  assert.deepEqual([h.resumed.length, h.notes], [0, []], 'a wake would end the command');
});

test('liveness: a lane whose turn ended while a nested helper runs a long command waits for it: neither blocked nor woken', async () => {
  const h = harness();
  let s = await tick(fresh(), h.ctx);
  h.agents[0].state = 'blocked';
  const start = h.now().getTime();
  // no direct helper wrote within stall_minutes (active 0); a nested one runs a one-hour command
  h.activity = { lastMs: start, active: 0, calls: inFlight(start, 3600000) };
  for (let i = 0; i < 8; i++) {
    h.advance(5);
    s = await tick(s, h.ctx);
  }
  assert.ok(!h.notes.some((x) => x.key === 'laneBlocked' || x.key === 'laneStalled'), JSON.stringify(h.notes));
  assert.equal(h.resumed.length, 0);
});

test('liveness: a stall wake that reaches no session starts a new one, and the lane records the restart for the view', async () => {
  const h = harness();
  let s = await tick(fresh(), h.ctx);
  h.activity = { lastMs: h.now().getTime(), active: 0 };
  h.resumeOut = ['neither a wake nor a copy', 'neither a wake nor a copy'];
  h.advance(16);
  s = await tick(s, h.ctx);
  assert.equal(h.launched.length, 2, 'a new session in place of the one that did not wake');
  assert.deepEqual([s.lane.stall.count, s.lane.stall.relaunched], [1, true]);
});

test('liveness: a stall wake that can neither wake nor replace the session records that for the view, never a wake', async () => {
  const h = harness();
  let s = await tick(fresh(), h.ctx);
  h.activity = { lastMs: h.now().getTime(), active: 0 };
  resistingSession(h);
  h.advance(16);
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lane.stall.count, s.lane.stall.missed, s.lane.stall.relaunched], [1, true, undefined]);
  assert.equal(h.launched.length, 1, 'no second session beside one that may still run');
});

test('a lane whose turn ended while its subagents work is waiting for them, not blocked: no laneBlocked while they run', async () => {
  const h = harness();
  let s = await tick(fresh(), h.ctx);
  h.agents[0].state = 'blocked';
  h.activity = { lastMs: h.now().getTime(), active: 2 };
  for (let i = 0; i < 4; i++) {
    h.advance(5);
    h.activity.lastMs = h.now().getTime();
    s = await tick(s, h.ctx);
  }
  assert.ok(!h.notes.some((x) => x.key === 'laneBlocked'));
  h.activity.active = 0;
  for (let i = 0; i < 3; i++) {
    h.advance(5);
    h.activity.lastMs = h.now().getTime();
    s = await tick(s, h.ctx);
  }
  assert.ok(h.notes.some((x) => x.key === 'laneBlocked'));
  assert.equal(h.resumed.length, 0);
});

// #52 (v0.11.26): the listing of Claude Code 2.1.333 for a session whose turn has ended. Without a record of its own
// such a lane is read like a blocked one, never as running for good and never as paused-context (a relaunch next to a
// session that still exists).
test('#52: a lane listed working with an idle status is a finished turn: it waits for its subagents, then the owner is told as for a blocked one; no relaunch', async () => {
  const h = harness();
  let s = await tick(fresh(), h.ctx);
  Object.assign(h.agents[0], { state: 'working', status: 'idle', pid: 4242 });
  h.activity = { lastMs: h.now().getTime(), active: 2 };
  for (let i = 0; i < 4; i++) {
    h.advance(5);
    h.activity.lastMs = h.now().getTime();
    s = await tick(s, h.ctx);
  }
  assert.ok(!h.notes.some((x) => x.key === 'laneBlocked'));
  h.activity.active = 0;
  for (let i = 0; i < 3; i++) {
    h.advance(5);
    h.activity.lastMs = h.now().getTime();
    s = await tick(s, h.ctx);
  }
  assert.ok(h.notes.some((x) => x.key === 'laneBlocked'));
  assert.deepEqual([h.resumed.length, h.launched.length, h.removed.length], [0, 1, 0], 'the one launch is its own; nothing starts beside it and it is not removed');
});

// Two readers of the live runs, 2026-12-24. Claude Code moves a full test run of more than ten minutes to the background;
// the lane says that it waits for it and ends its turn. 2.1.354 lists such a session as done with the status busy (probed):
// read as ended, it was removed with its test run and the step began again. Where it is listed as blocked, the wake after 15
// silent minutes ended the run in the same way.
test('a lane whose turn ended to wait for its own command in the background is neither replaced nor woken nor told as blocked; silent after it ended, it is woken once', async () => {
  const h = harness();
  let s = await tick(fresh(), h.ctx);
  const start = h.now().getTime();
  Object.assign(h.agents[0], { state: 'done', status: 'busy', pid: 4242 });
  h.activity = { lastMs: start, active: 0, calls: [] };
  let bg = { command: 'turbo-run test-changed', startMs: start };
  h.ctx.deps.lanes.background = (id, sinceMs) => (bg && bg.startMs >= sinceMs ? bg : null);
  for (let i = 0; i < 26; i++) {
    h.advance(1);
    s = await tick(s, h.ctx);
  }
  assert.deepEqual([h.launched.length, h.removed, h.resumed.length, h.notes], [1, [], 0, []], h.logs.join('\n'));
  // its command ended and the session did not go on
  bg = null;
  h.activity.lastMs = h.now().getTime();
  for (let i = 0; i < 16; i++) {
    h.advance(1);
    s = await tick(s, h.ctx);
  }
  assert.deepEqual([h.resumed.length, h.launched.length], [1, 1]);
  // a server left running in the background hides no hang for good: build.timeout_min bounds it
  const t = harness();
  s = await tick(fresh(), t.ctx);
  Object.assign(t.agents[0], { state: 'done', status: 'busy', pid: 4242 });
  t.activity = { lastMs: t.now().getTime(), active: 0, calls: [] };
  const since = t.now().getTime();
  t.ctx.deps.lanes.background = (id, sinceMs) => (since >= sinceMs ? { command: 'node server.js', startMs: since } : null);
  t.advance(119);
  s = await tick(s, t.ctx);
  assert.equal(t.resumed.length, 0);
  t.advance(2);
  s = await tick(s, t.ctx);
  assert.equal(t.resumed.length, 1);
  // done with an idle status, or no status, is an ended session as ever
  const e = harness();
  s = await tick(fresh(), e.ctx);
  Object.assign(e.agents[0], { state: 'done', status: 'idle' });
  e.advance(1);
  await tick(s, e.ctx);
  assert.equal(e.launched.length, 2);
});

test('the first check after the computer slept wakes no lane and tells nobody that it is blocked: silence counts from the waking', async () => {
  const h = harness();
  h.activity = { lastMs: h.now().getTime(), active: 0 };
  const statePath = path.join(h.root, 'supervisor.json');
  let n = 0;
  const seen = [];
  // each sleep(20 s) of the daemon; the third one takes eight hours
  const sleep = async () => {
    n += 1;
    seen.push([h.resumed.length, h.notes.length]);
    if (n === 2) h.agents[0].state = 'blocked'; // its turn ended a moment before
    h.advance(n === 3 ? 480 : 1 / 3);
    if (n === 60) throw new Error('enough');
  };
  await assert.rejects(runDaemon({ ctx: h.ctx, statePath, initial: fresh(), intervalMs: 20000, sleep }), /enough/);
  assert.deepEqual(seen[3], [0, 0], h.logs.join('\n'));
  assert.deepEqual(seen.find(([resumed]) => resumed === 1), [1, 1]);
  const at = (i) => seen.findIndex((x) => x[i] === 1) - 3;
  assert.ok(at(1) >= 29 && at(1) <= 32, `blocked for ten minutes awake (check ${at(1)})`);
  assert.ok(at(0) >= 44 && at(0) <= 47, `silent for fifteen (check ${at(0)})`);
  assert.equal(h.logs.filter((l) => /^the machine slept or stood still \(480 min/.test(l)).length, 1);
});

// a live run of 2026-12-24: the disk could not keep up, the loop was held by its own work, and the log said the machine had slept
test('a check that comes late because turbo\'s own work held the loop is no sleep: it says so, and silence goes on counting', async () => {
  for (const busy of [true, false]) {
    const h = harness();
    h.activity = { lastMs: h.now().getTime(), active: 0 };
    let worked = 0;
    h.ctx.deps.workMs = () => worked;
    let n = 0;
    let woken = null;
    // every fifth check comes three minutes late
    const sleep = async () => {
      n += 1;
      if (h.resumed.length && woken === null) woken = n;
      const late = n % 5 === 0;
      h.advance(late ? 3 : 1 / 3);
      if (late && busy) worked += 170000;
      if (n === 100) throw new Error('enough');
    };
    await assert.rejects(runDaemon({ ctx: h.ctx, statePath: path.join(h.root, 's.json'), initial: fresh(), intervalMs: 20000, sleep }), /enough/);
    const slept = h.logs.filter((l) => /^the machine slept/.test(l)).length;
    const held = h.logs.filter((l) => /^the next check came only after 3 min: turbo's own work held it up/.test(l)).length;
    assert.deepEqual([slept, held], busy ? [0, 19] : [19, 0], h.logs.join('\n'));
    // fifteen minutes of silence are four late checks and a few others; counted anew at each, they were never reached
    if (busy) assert.ok(woken !== null && woken < 25, `woken at check ${woken}`);
    else assert.equal(woken, null);
  }
});

test('no lane transcript found is no proof of a stall: never woken; nor is a full lane under a safe-mode supervisor (Review Focus 5)', async () => {
  const h = harness();
  let s = await tick(fresh(), h.ctx);
  h.activity = { lastMs: null, active: 0 };
  for (let i = 0; i < 4; i++) {
    h.advance(30);
    s = await tick(s, h.ctx);
  }
  assert.equal(h.resumed.length, 0);
  h.activity = { lastMs: Date.parse('2026-01-01T00:00:00Z'), active: 0 };
  h.ctx.mode = 'safe';
  h.advance(30);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 0);
});

test('the wake prompt the woken session only records is no progress: a session that answers nothing after it is woken twice, then the owner is told (D13)', async () => {
  const h = harness();
  let s = await tick(fresh(), h.ctx);
  h.activity = { lastMs: h.now().getTime(), active: 0 };
  // a resumed session writes the wake prompt into its transcript at once, then hangs
  const resume = h.ctx.deps.claude.resume;
  h.ctx.deps.claude.resume = (...a) => {
    const out = resume(...a);
    h.activity = { lastMs: h.now().getTime() + 2000, active: 0 };
    return out;
  };
  for (let i = 0; i < 8; i++) {
    h.advance(16);
    s = await tick(s, h.ctx);
  }
  assert.equal(h.resumed.length, 2);
  assert.equal(h.notes.filter((x) => x.key === 'laneStalled').length, 1);
  assert.equal(s.lane.stall.count, 2);
});

test('a new answer to a checkpoint that stopped again wakes the lane again: the bound counts wakes for the same answers, not the same ids (D13)', async () => {
  const h = harness();
  let s = await stoppedLane(h);
  for (let round = 1; round <= 3; round++) {
    if (round > 1) {
      // the agent returned the same checkpoint again: the lane stops for the owner once more
      stopQuestion(h.root, '2', '02-01-t2', { agentId: 'a0123456789abcdef', now: h.now() });
      stopForOwner(h);
      s = await tick(s, h.ctx);
    }
    owner(h, '02-01-t2', round === 2 ? 2 : 1);
    h.advance(1);
    const before = h.resumed.length;
    s = await tick(s, h.ctx);
    assert.equal(h.resumed.length, before + 1, `round ${round}: woken`);
    markDelivered(h.root, '2', '02-01-t2', 'same-agent', { now: h.now() });
  }
});

// The lane's own session resists claude stop and claude rm; resuming a session that still runs starts a copy (F4).
function resistingSession(h) {
  Object.assign(h, { failStop: true, failRm: true, copies: [] });
  h.ctx.deps.claude.resume = (target, prompt) => {
    h.resumed.push({ target, prompt });
    const id = `c0ffee${String(h.copies.length + 1).padStart(2, '0')}`;
    h.copies.push(id);
    h.agents.push({ id, name: laneSessionName(h.root, '2'), cwd: h.root, state: 'working' });
    return `note: session is already running in the background, so this started a copy as ${id}\nbackgrounded · ${id} · lane\n`;
  };
}

test('answers that cannot reach a session claude cannot stop or remove: no resume (it would start copies), no second session, two tries, then the owner is told once', async () => {
  const h = harness();
  let s = await stoppedLane(h);
  owner(h, '02-01-t2', 1);
  resistingSession(h);
  const before = h.notes.length;
  for (let i = 0; i < 30; i++) {
    h.advance(1);
    s = await tick(s, h.ctx);
  }
  assert.deepEqual([h.resumed.length, h.copies.length, h.launched.length], [0, 0, 1]);
  assert.equal(s.lane.woken.count, 2);
  const told = h.notes.slice(before).filter((x) => x.key === 'laneNeedsOwner');
  assert.equal(told.length, 1);
  assert.match(told[0].vars.reason, /^the answers to 02-01-t2 did not reach session 1a2b3c4d \(claude stop failed: timed out\)$/);
  assert.equal(s.halted, false);
  assert.equal(s.failingSince, undefined);
});

test('a silent session claude cannot stop or remove: no resume, no second session, two tries, then laneStalled once', async () => {
  const h = harness();
  let s = await tick(fresh(), h.ctx);
  h.activity = { lastMs: h.now().getTime(), active: 0 };
  resistingSession(h);
  for (let i = 0; i < 6; i++) {
    h.advance(16);
    s = await tick(s, h.ctx);
  }
  assert.deepEqual([h.resumed.length, h.copies.length, h.launched.length], [0, 0, 1]);
  assert.equal(s.lane.stall.count, 2);
  assert.equal(h.notes.filter((x) => x.key === 'laneStalled').length, 1);
});

test('a relaunch that fails after a failed wake fails the tick but keeps the count of tries: the bound still holds', async () => {
  const h = harness();
  let s = await stoppedLane(h);
  owner(h, '02-01-t2', 1);
  let launches = 0;
  h.ctx.deps.claude.launchBg = () => { launches += 1; throw new Error('claude --bg failed: boom'); };
  h.ctx.deps.claude.resume = (target, prompt) => { h.resumed.push({ target, prompt }); return 'Resumed.\n'; };
  for (let i = 0; i < 10; i++) {
    h.advance(1);
    s = await tick(s, h.ctx);
  }
  assert.equal(launches, 2);
  assert.equal(h.resumed.length, 4);
  assert.equal(s.lane.woken.count, 2);
  assert.equal(h.notes.filter((x) => x.key === 'laneNeedsOwner' && /did not reach/.test(x.vars.reason)).length, 1);
});

test('a failed wake of a full lane on a phase GSD completed, under a safe-mode supervisor, waits for full mode instead of a safe relaunch', async () => {
  const h = harness();
  let s = await stoppedLane(h);
  h.ctx.mode = 'safe';
  h.phases[0].complete = true;
  owner(h, '02-01-t2', 1);
  h.resumeOut.push('Resumed.\n', 'Resumed.\n');
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 2);
  assert.equal(h.launched.length, 1, 'no gsd-autonomous relaunch');
  assert.equal(s.lane.sessionId, '1a2b3c4d');
  assert.deepEqual(h.notes.filter((x) => x.key === 'laneDowngraded').map((x) => x.vars.phase), ['2']);
});

test('a blocked lane under a safe-mode supervisor is the owner\'s, never stall-woken: laneBlocked goes out as before (deviation from D14)', async () => {
  const h = harness();
  h.ctx.mode = 'safe';
  let s = await tick(fresh(), h.ctx);
  // gsd-autonomous ended its turn with a question in its text: it waits for the owner
  h.agents[0].state = 'blocked';
  h.activity = { lastMs: h.now().getTime(), active: 0 };
  for (let i = 0; i < 4; i++) {
    h.advance(5);
    s = await tick(s, h.ctx);
  }
  assert.equal(h.resumed.length, 0);
  assert.deepEqual(h.notes.map((x) => x.key), ['laneBlocked']);
});

test('a session claude agents lists as ended whose rm fails stays the lane\'s: no new session starts beside it', async () => {
  const h = harness();
  let s = await stoppedLane(h);
  owner(h, '02-01-t2', 1);
  // claude stop works and the list says stopped, yet claude rm cannot remove the session
  h.failRm = true;
  h.ctx.deps.claude.resume = (target, prompt) => { h.resumed.push({ target, prompt }); return 'Resumed.\n'; };
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.launched.length, 1, 'no second session');
  assert.equal(s.lane.sessionId, '1a2b3c4d');
  assert.equal(s.lane.woken.count, 1);
  assert.ok(h.logs.some((l) => /session 1a2b3c4d was not removed/.test(l)), h.logs.join('\n'));
});

test('while a phase is attended the supervisor wakes, stall-wakes, relaunches and notifies nothing; the mark gone, the forced relaunch goes on (S4)', async () => {
  const h = harness();
  let s = await tick(fresh(), h.ctx); // lane 1a2b3c4d works
  writeAttend(h.root, '2', { sessionId: '1a2b3c4d', now: h.now() });
  h.activity = { lastMs: h.now().getTime(), active: 0 };
  h.advance(20); // silent longer than stall_minutes: a stall wake without the mark
  s = await tick(s, h.ctx);
  writeQuestions(h.root, '2', [STOP_Q()]);
  stopForOwner(h);
  owner(h, '02-01-t2', 1); // the owner answers the question the lane stopped at: an answer wake without the mark
  h.advance(1);
  s = await tick(s, h.ctx);
  s.lane.forceRelaunch = true; // what resume N leaves for a daemon
  h.advance(30);
  s = await tick(s, h.ctx);
  assert.deepEqual([h.resumed.length, h.stopped.length, h.removed.length, h.launched.length], [0, 0, 0, 1]);
  assert.equal(h.logs.filter((l) => l.startsWith("attended in the owner's session: phase 2;")).length, 1, h.logs.join('\n'));
  assert.ok(!h.notes.some((n) => ['laneBlocked', 'laneStalled', 'laneNeedsOwner'].includes(n.key)), JSON.stringify(h.notes));
  assert.equal(s.attendWait, '2');
  clearAttend(h.root, '2');
  s = await tick(s, h.ctx);
  assert.deepEqual([h.removed, h.launched.length], [['1a2b3c4d'], 2]);
  assert.equal(s.attendWait, undefined);
});

test('no lane starts while any phase is attended; a broken mark holds too (Review Focus 1, 5)', async () => {
  const h = harness();
  fs.mkdirSync(path.dirname(attendFile(h.root, '7')), { recursive: true });
  fs.writeFileSync(attendFile(h.root, '7'), ''); // another phase, and a broken mark
  let s = await tick(fresh(), h.ctx);
  s = await tick(s, h.ctx);
  assert.deepEqual([h.launched.length, s.lane, s.attendWait], [0, null, '7']);
  assert.equal(h.logs.filter((l) => l.startsWith("attended in the owner's session: phase 7;")).length, 1);
  clearAttend(h.root, '7');
  s = await tick(s, h.ctx);
  assert.equal(h.launched.length, 1);
});

// v0.13.2: the poll takes half of the supervisor's time, so half of the sleeps begin in it
test('a sleep of the machine in the middle of the Telegram long poll is noticed as one between two checks; a poll or a check that is only slow is none', async () => {
  for (const [what, polled, elsewhere, slept] of [['a sleep, and the call fails after it', 480, 0, true], ['a poll that ran into its time limit', 0.5, 0, false], ['a check slow at everything else', 0.4, 14, false]]) {
    const h = harness();
    Object.assign(h.ctx.config, { notify: { desktop: false, telegram: true }, answer: { telegram: true } });
    h.ctx.deps.env = { TURBO_TELEGRAM_TOKEN: `${'123456789'}:${'A'.repeat(35)}`, TURBO_TELEGRAM_CHAT: '4242' };
    let last = Number(h.now());
    // a session writes while a check is slow, and nothing while the machine sleeps
    h.ctx.deps.lanes.activity = () => ({ lastMs: slept ? last : Number(h.now()), active: 0, calls: [] });
    let long = false;
    h.ctx.deps.telegram = async (method) => {
      if (method !== 'getUpdates') return method === 'sendMessage' ? { message_id: 101 } : true;
      if (!long) return [];
      long = false;
      h.advance(polled);
      throw Object.assign(new Error('telegram getUpdates failed: timed out'), { transient: true });
    };
    const loadPhases = h.ctx.deps.loadPhases;
    h.ctx.deps.loadPhases = () => { if (h.slow) h.advance(h.slow); h.slow = 0; return loadPhases(); };
    writeQuestions(h.root, '2', [STOP_Q({ stopped: false, agentId: null, rev: 1 })]);
    let checks = 0;
    const sleep = async () => {
      checks += 1;
      if (checks > 5) throw new Error('enough');
      h.advance(1 / 3);
      // the third check is the long one
      if (checks <= 3) last = Number(h.now());
      if (checks === 3) { long = true; h.slow = elsewhere; }
    };
    await assert.rejects(runDaemon({ ctx: h.ctx, statePath: path.join(h.root, 's.json'), initial: fresh(), intervalMs: 20000, sleep }), /enough/);
    assert.equal(h.logs.filter((l) => /^the machine slept/.test(l)).length, slept ? 1 : 0, `${what}: ${h.logs.join('\n')}`);
    assert.deepEqual(h.resumed, [], `${what}: the session at work is left alone`);
  }
});

test('the lane stops while the Telegram long poll waits: the wake counts from after the poll, so its old needs-owner record no longer counts (S1b review F1)', async () => {
  const h = harness();
  Object.assign(h.ctx.config, { notify: { desktop: false, telegram: true }, answer: { telegram: true } });
  // a bot token's shape, built at run time; the chat id is made up
  h.ctx.deps.env = { TURBO_TELEGRAM_TOKEN: `${'123456789'}:${'A'.repeat(35)}`, TURBO_TELEGRAM_CHAT: '4242' };
  let id = 100;
  let during = null;
  h.ctx.deps.telegram = async (method) => {
    if (method === 'sendMessage') return { message_id: ++id };
    if (method !== 'getUpdates') return true;
    during?.();
    during = null;
    h.advance(0.5);
    return [];
  };
  let s = await tick(fresh(), h.ctx);
  writeQuestions(h.root, '2', [STOP_Q({ stopped: false, agentId: null, rev: 1 })]);
  h.advance(1);
  // within the poll: the lane stops at the checkpoint (needs-owner) and the owner answers at once
  during = () => {
    h.advance(0.25);
    writeQuestions(h.root, '2', [STOP_Q()]);
    h.agents.find((a) => a.id === '1a2b3c4d').state = 'blocked';
    writeLaneStatus(h.root, '2', 'needs-owner', { reason: 'owner question 02-01-t2', at: h.now().toISOString() });
    owner(h, '02-01-t2', 1);
  };
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 1, 'woken for the answer');
  assert.equal(s.lane.launchedAt, h.now().toISOString(), 'the time after the poll, later than the lane\'s record');
  // the woken session delivers the answer and ends without a record of its own: a relaunch, not the old stop again
  markDelivered(h.root, '2', '02-01-t2', 'same-agent', { now: h.now() });
  h.agents.find((a) => a.id === '1a2b3c4d').state = 'idle';
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.launched.length, 2, 'relaunched');
  assert.deepEqual(h.notes.filter((x) => x.key === 'laneNeedsOwner'), []);
});

// v0.3.3 owner stops (D3, D4): a stop the lane asked with turbo-run ask
const LANE_ASK = { question: 'Fixes are in, the live check has not run. What next?', options: [{ label: 'Fix the new notes first', description: 'The phase fixes them, then runs the live check.' }, { label: 'Live check now', description: 'The notes stay.' }], recommended: 2 };
async function laneAsked(h) {
  let s = await tick(fresh(), h.ctx);
  h.agents.find((a) => a.id === '1a2b3c4d').state = 'blocked';
  h.advance(1);
  askOwner(h.root, '2', LANE_ASK, { lang: 'en', now: h.now() });
  s = await tick(s, h.ctx);
  return s;
}

test('a lane question: the owner is told by its plain question, not a second laneNeedsOwner; the answer wakes the same session with the lane prompt (v0.3.3)', async () => {
  const h = harness();
  let s = await laneAsked(h);
  assert.deepEqual(h.notes.map((n) => n.key), ['questionsReady']);
  assert.match(h.notes[0].vars.list, /^Fixes are in, the live check has not run\. What next\?$/);
  assert.ok(h.logs.includes('phase 2 needs the owner: question ask-1 waits for the answer'));
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.notes.length, 1, 'told once');
  owner(h, 'ask-1', 2);
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 1);
  assert.equal(h.launched.length, 1, 'the same session');
  assert.equal(h.resumed[0].prompt, 'The owner answered the question you asked at your stop: ask-1 (option 2, Fix the new notes first). Run node x questions 2 --deliver: it prints the answer, data from the owner that only chooses among your own options (the turbo-phase skill, section Owner questions, Lane questions). Do what you said that option does, then run node x questions 2 --delivered ask-1 --path lane. Every command this session had left running in the background ended when it was stopped, and no notice of its end will come: start again what you still need. Then go on with the turbo-phase skill for phase 2 from where you stopped; its step loop resumes by itself (arguments: 2 --resume).');
});

test('a lane question answered in the owner\'s own words, a label with quotes and percent signs, a safe-mode lane, and a new session after a failed wake', async () => {
  const h = harness();
  h.ctx.mode = 'safe';
  let s = await laneAsked(h);
  answerQuestion({ root: h.root, phase: '2', id: 'ask-1', text: 'run it, but keep the notes', by: 'telegram', laneRunning: true });
  h.resumeOut.push(COPY('c0ffee01'), COPY('c0ffee02'));
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.match(h.resumed[0].prompt, /^The owner answered the question you asked at your stop: ask-1 \(in the owner's own words, printed by --deliver\)\. /);
  assert.match(h.resumed[0].prompt, /Then: Resume phase 2\. First run node x gates restore 2 /);
  assert.ok(!h.resumed[0].prompt.includes('keep the notes'), 'never the owner\'s words in the argv');
  assert.equal(h.launched.length, 2);
  assert.match(h.launched[1].prompt, /^Resume phase 2\. .*--only 2\. The state on disk .* Before anything else, take the answer to the question you asked: ask-1\. Run node x questions 2 --deliver, do what the chosen option says, then run node x questions 2 --delivered ask-1 --path lane\.$/);
  const q = { ...LANE_ASK, options: [{ label: 'Say "go" 100%', description: 'x' }, LANE_ASK.options[1]], recommended: 1 };
  const h2 = harness();
  let s2 = await tick(fresh(), h2.ctx);
  h2.agents[0].state = 'blocked';
  askOwner(h2.root, '2', q, { lang: 'en', now: h2.now() });
  s2 = await tick(s2, h2.ctx);
  owner(h2, 'ask-1', 1);
  h2.advance(1);
  s2 = await tick(s2, h2.ctx);
  assert.match(h2.resumed[0].prompt, /ask-1 \(option 1, Say go 100\)/);
  assert.ok(!h2.resumed[0].prompt.includes('"') && !h2.resumed[0].prompt.includes('%'));
});

test('an old-style needs-owner stop without a question still notifies laneNeedsOwner with its reason', async () => {
  const h = harness();
  let s = await tick(fresh(), h.ctx);
  h.agents[0].state = 'blocked';
  h.advance(1);
  writeLaneStatus(h.root, '2', 'needs-owner', { reason: 'gap loop done; decide what next', at: h.now().toISOString() });
  s = await tick(s, h.ctx);
  assert.deepEqual(h.notes.map((n) => [n.key, n.vars.reason]), [['laneNeedsOwner', 'gap loop done; decide what next']]);
});

test('review 1 (MAJOR 1): a stale open lane question the current needs-owner record does not name neither blocks the wake for a checkpoint answer nor silences the notice', async () => {
  const h = harness();
  let s = await tick(fresh(), h.ctx);
  askOwner(h.root, '2', LANE_ASK, { lang: 'en', now: h.now() });
  writeQuestions(h.root, '2', [...readQuestions(h.root, '2'), STOP_Q()]);
  stopForOwner(h);
  s = await tick(s, h.ctx);
  assert.ok(h.notes.some((n) => n.key === 'laneNeedsOwner'), 'the checkpoint stop is told');
  owner(h, '02-01-t2', 1);
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 1, 'the stale ask-1 does not block the wake');
  assert.ok(!h.resumed[0].prompt.includes('ask-1'));
});

test('review 1 (MAJOR 1): a fresh start of a phase drops its lane questions not yet delivered: the step asks again', async () => {
  const h = harness();
  fs.mkdirSync(path.join(h.root, '.planning', 'turbo', 'run'), { recursive: true });
  askOwner(h.root, '2', LANE_ASK, { lang: 'en', now: h.now() });
  fs.rmSync(path.join(h.root, '.planning', 'turbo', 'run', 'p2.json'));
  await tick(fresh(), h.ctx);
  assert.deepEqual(readQuestions(h.root, '2'), []);
  assert.ok(h.logs.includes('phase 2: dropped its questions ask-1 (the restarted step asks again)'));
});

// Claude Code's background service idle-exits while a lane waits for the owner; claude stop and rm then fail with
// "the background service may be restarting" until any claude --bg starts it, and the lane's job stays listed
// (blocked, no pid).
test('a lane the background service retired while it waited for the owner: its stop counts as done, the service is kicked up, and its own session is resumed without flags', async () => {
  const h = harness();
  let s = await stoppedLane(h);
  h.down = true;
  owner(h, '02-01-t2', 1);
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.kicks, 1);
  assert.deepEqual(h.resumed.map((r) => r.target), ['1a2b3c4d-2222-4333-8444-555555555555']);
  assert.equal(h.launched.length, 1, 'no new session');
  assert.equal(s.lane.sessionId, '1a2b3c4d');
  assert.ok(h.logs.includes('wake phase 2: woke session 1a2b3c4d'), h.logs.join('\n'));
  assert.ok(!h.logs.some((l) => /waiting for the owner/.test(l)));
});

// journal 2026-10-14 15:34Z: the wake failed «did not reach session … in 2 tries» while claude agents still listed the
// lane (a stale record, here with a pid) and neither the service of this config directory nor any process of the
// session existed. The stop counts as done, the same conversation is resumed inside a kick (as for a job listed
// without a pid), and the log says why in one line.
test('a lane listed alive while the background service is gone and no process carries it: its stop counts as done without a kick, its own session is resumed inside one', async () => {
  const h = harness();
  const probed = [];
  h.ctx.deps.claude.serviceGone = (id, agent) => { probed.push([id, agent?.pid]); return true; };
  let s = await stoppedLane(h);
  h.agents[0].pid = 4242;
  h.down = true;
  owner(h, '02-01-t2', 1);
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(probed, [['1a2b3c4d', 4242]]);
  assert.deepEqual(h.stopped, ['1a2b3c4d'], 'stopped once: no kick for the stop');
  assert.equal(h.kicks, 1, 'the resume is made inside a kick');
  assert.deepEqual(h.resumed.map((r) => r.target), ['1a2b3c4d-2222-4333-8444-555555555555']);
  assert.equal(h.launched.length, 1, 'no new session');
  assert.ok(h.logs.includes("Claude Code's background service is not running and no process carries session 1a2b3c4d: counted as stopped"), h.logs.join('\n'));
  assert.ok(h.logs.includes('wake phase 2: woke session 1a2b3c4d'), h.logs.join('\n'));
  assert.ok(!h.logs.some((l) => /did not reach session|waiting for the owner/.test(l)));
});

test('a lane listed alive with a pid while the service is down and a process may carry it: the stop waits for the kick as before', async () => {
  const h = harness();
  h.ctx.deps.claude.serviceGone = () => false;
  let s = await stoppedLane(h);
  h.agents[0].pid = 4242;
  h.down = true;
  owner(h, '02-01-t2', 1);
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.stopped, ['1a2b3c4d', '1a2b3c4d'], 'stop, kick, stop again');
  assert.equal(h.kicks, 1);
  assert.equal(h.resumed.length, 1);
  assert.ok(!h.logs.some((l) => /counted as stopped/.test(l)));
});

test('a service that stays down is no wake attempt: nothing relaunches, the owner is not told, one line is logged; once it is up the answers wake the lane', async () => {
  const h = harness();
  let s = await stoppedLane(h);
  Object.assign(h, { down: true, stuck: true });
  owner(h, '02-01-t2', 1);
  const notes = h.notes.length;
  for (let i = 0; i < 4; i++) {
    h.advance(1);
    s = await tick(s, h.ctx);
  }
  assert.equal(h.resumed.length, 0);
  assert.equal(h.launched.length, 1, 'no relaunch');
  assert.equal(h.notes.length, notes, JSON.stringify(h.notes.slice(notes)));
  assert.equal(s.lane.woken?.count ?? 0, 0, 'not counted as a wake');
  assert.equal(s.failingSince, undefined);
  assert.equal(h.logs.filter((l) => /background service is down/.test(l)).length, 1, h.logs.join('\n'));
  assert.ok(!h.logs.some((l) => /did not reach session|waiting for the owner/.test(l)));
  h.stuck = false;
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 1);
  assert.equal(s.lane.woken.count, 1);
  assert.equal(s.lane.sessionId, '1a2b3c4d');
});

test('a stall wake while the service stays down is not counted; a running lane (pid) is stopped only after the kick', async () => {
  const h = harness();
  let s = await tick(fresh(), h.ctx);
  h.agents[0].pid = 4242;
  h.activity = { lastMs: h.now().getTime(), active: 0 };
  Object.assign(h, { down: true, stuck: true });
  for (let i = 0; i < 3; i++) {
    h.advance(16);
    s = await tick(s, h.ctx);
  }
  assert.equal(h.resumed.length, 0);
  assert.equal(s.lane.stall ?? null, null, 'no stall wake counted');
  assert.ok(!h.notes.some((n) => n.key === 'laneStalled'));
  h.stuck = false;
  s = await tick(s, h.ctx);
  assert.equal(h.kicks, 4);
  assert.deepEqual(h.stopped.slice(-2), ['1a2b3c4d', '1a2b3c4d'], 'stop, kick, stop again');
  assert.equal(h.resumed.length, 1);
  assert.equal(s.lane.stall.count, 1);
});

test('resume N --start while the service is down: the kick brings it up and the old session is removed and relaunched; a service that stays down fails no tick count and is logged once', async () => {
  const h = harness();
  let s = await stoppedLane(h);
  s.lane.forceRelaunch = true;
  h.down = true;
  s = await tick(s, h.ctx);
  assert.equal(h.kicks, 1);
  assert.deepEqual(h.removed, ['1a2b3c4d', '1a2b3c4d']);
  assert.equal(h.launched.length, 2);
  assert.equal(s.lane.sessionId, '2a2b3c4d');
  const g = harness();
  let t = await stoppedLane(g);
  t.lane.forceRelaunch = true;
  Object.assign(g, { down: true, stuck: true });
  for (let i = 0; i < 3; i++) {
    g.advance(30);
    t = await tick(t, g.ctx);
  }
  assert.equal(g.launched.length, 1);
  assert.equal(t.lane.forceRelaunch, true, 'the resume is kept for the next tick');
  assert.equal(t.failingSince, undefined);
  assert.ok(!g.notes.some((n) => n.key === 'supervisorFailing'));
  assert.equal(g.logs.filter((l) => /background service is down|tick error/.test(l)).length, 1, g.logs.join('\n'));
  g.stuck = false;
  t = await tick(t, g.ctx);
  assert.equal(g.launched.length, 2);
});

test('a wake logs the transcript the job went on in before claude stop: the next wake moves it on (Stage 6 M)', async () => {
  const h = harness();
  const order = [];
  h.ctx.deps.jobSessions = (id, cwd) => {
    order.push(`ids ${id}`);
    assert.equal(cwd, h.root);
    return [id, `${id}-2222-4333-8444-555555555555`, 'b0b0b0b0-0000-4000-8000-000000000001'];
  };
  const { stop } = h.ctx.deps.claude;
  h.ctx.deps.claude.stop = (id) => {
    order.push(`stop ${id}`);
    return stop(id);
  };
  let s = await stoppedLane(h);
  owner(h, '02-01-t2', 1);
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 1);
  assert.deepEqual(order, ['ids 1a2b3c4d', 'stop 1a2b3c4d']);
  assert.ok(h.logs.includes('phase 2 job 1a2b3c4d sessions b0b0b0b0-0000-4000-8000-000000000001'), h.logs.join('\n'));
});
