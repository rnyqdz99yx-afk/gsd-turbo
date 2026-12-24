import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers/tmp.mjs';
import { writeLaneStatus, readLaneStatus, inferStatus, isAgentAlive, turnEnded, unknownAgentState } from '../lib/run-status.mjs';

const root = () => { const r = tmpDir('rs'); fs.mkdirSync(path.join(r, '.planning')); return r; };
const phase = (o = {}) => ({ number: '2', complete: false, verification: null, ...o });
const T0 = '2026-01-01T00:00:00.000Z';
const later = '2026-01-01T01:00:00.000Z';

test('write/read lane status round-trip; rejects unknown status', () => {
  const r = root();
  writeLaneStatus(r, '2', 'paused-context', { reason: 'ctx 56%' });
  const rec = readLaneStatus(r, '2');
  assert.equal(rec.status, 'paused-context');
  assert.equal(rec.reason, 'ctx 56%');
  assert.throws(() => writeLaneStatus(r, '2', 'weird'));
  assert.equal(readLaneStatus(r, '9'), null);
});

test('working agent → running; blocked agent → blocked', () => {
  assert.equal(inferStatus({ agent: { state: 'working' }, phase: phase(), launchedAt: T0 }), 'running');
  assert.equal(inferStatus({ agent: { state: 'busy' }, phase: phase(), launchedAt: T0 }), 'running');
  assert.equal(inferStatus({ agent: { state: 'blocked' }, phase: phase(), launchedAt: T0 }), 'blocked');
});

test('finished agent: fresh lane record wins; stale record ignored', () => {
  const fresh = { status: 'needs-owner', at: later };
  assert.equal(inferStatus({ agent: { state: 'done' }, laneRecord: fresh, phase: phase(), launchedAt: T0 }), 'needs-owner');
  const stale = { status: 'done', at: '2025-12-31T00:00:00.000Z' };
  assert.equal(inferStatus({ agent: { state: 'done' }, laneRecord: stale, phase: phase(), launchedAt: T0 }), 'paused-context');
  const running = { status: 'running', at: later };
  assert.equal(inferStatus({ agent: { state: 'done' }, laneRecord: running, phase: phase(), launchedAt: T0 }), 'paused-context');
});

test('missing agent (removed/rebooted) or no state field → inferred from GSD', () => {
  assert.equal(inferStatus({ agent: undefined, phase: phase({ complete: true }), launchedAt: T0 }), 'done');
  assert.equal(inferStatus({ agent: { state: '' }, phase: phase({ verification: 'human_needed' }), launchedAt: T0 }), 'needs-owner');
  assert.equal(inferStatus({ agent: { state: 'failed' }, phase: phase(), launchedAt: T0 }), 'failed');
  assert.equal(inferStatus({ agent: { state: 'done' }, phase: phase(), launchedAt: T0 }), 'paused-context');
});

test('GSD completion beats a stale paused record', () => {
  const rec = { status: 'paused-context', at: later };
  assert.equal(inferStatus({ agent: { state: 'done' }, laneRecord: rec, phase: phase({ complete: true }), launchedAt: T0 }), 'done');
});

test('fresh record "done" without GSD completion is not trusted', () => {
  const rec = { status: 'done', at: later };
  assert.equal(inferStatus({ agent: { state: 'done' }, laneRecord: rec, phase: phase(), launchedAt: T0 }), 'paused-context');
});

test('fresh record with unknown or missing status is ignored', () => {
  const unknown = { status: 'weird', at: later };
  assert.equal(inferStatus({ agent: { state: 'done' }, laneRecord: unknown, phase: phase(), launchedAt: T0 }), 'paused-context');
  const missing = { at: later };
  assert.equal(inferStatus({ agent: { state: 'done' }, laneRecord: missing, phase: phase(), launchedAt: T0 }), 'paused-context');
});

test('missing agent, phase not complete, no record → paused-context', () => {
  assert.equal(inferStatus({ agent: undefined, phase: phase(), launchedAt: T0 }), 'paused-context');
});

test('record written exactly at launch counts as fresh', () => {
  const rec = { status: 'needs-owner', at: T0 };
  assert.equal(inferStatus({ agent: { state: 'done' }, laneRecord: rec, phase: phase(), launchedAt: T0 }), 'needs-owner');
});

test('waiting agent → blocked', () => {
  assert.equal(inferStatus({ agent: { state: 'waiting' }, phase: phase(), launchedAt: T0 }), 'blocked');
});

// A background session that finished its turn is listed as state "blocked" (status idle, Claude Code
// 2.1.292). Lanes run without AskUserQuestion and with bypassPermissions, so a blocked lane has ended
// its turn: it is inferred like an ended one, except that it waits as blocked instead of the
// paused-context / failed fallbacks. A live state still wins; an unknown state still waits.
test('blocked agent with a fresh trusted lane record → the record status; stale or untrusted → blocked', () => {
  for (const state of ['blocked', 'waiting']) {
    for (const status of ['needs-owner', 'paused-context', 'failed']) {
      assert.equal(inferStatus({ agent: { state }, laneRecord: { status, at: later }, phase: phase(), launchedAt: T0 }), status, `${state}/${status}`);
    }
    assert.equal(inferStatus({ agent: { state }, laneRecord: { status: 'needs-owner', at: T0 }, phase: phase(), launchedAt: later }), 'blocked', `${state}/stale`);
    assert.equal(inferStatus({ agent: { state }, laneRecord: { status: 'running', at: later }, phase: phase(), launchedAt: T0 }), 'blocked', `${state}/running record`);
  }
  for (const state of ['working', 'busy']) {
    assert.equal(inferStatus({ agent: { state }, laneRecord: { status: 'needs-owner', at: later }, phase: phase(), launchedAt: T0 }), 'running', state);
  }
});

test('blocked agent (turn finished) ends the phase like an ended one; it waits as blocked instead of the fallbacks', () => {
  const doneRec = { status: 'done', at: later };
  for (const state of ['blocked', 'waiting']) {
    const agent = { state };
    assert.equal(inferStatus({ agent, phase: phase({ complete: true }), launchedAt: T0 }), 'done', `${state}/safe complete`);
    assert.equal(inferStatus({ agent, laneRecord: doneRec, phase: phase({ complete: true }), launchedAt: T0, mode: 'full' }), 'done', `${state}/full complete + fresh done`);
    assert.equal(inferStatus({ agent, phase: phase({ complete: true }), launchedAt: T0, mode: 'full' }), 'blocked', `${state}/full complete, no record`);
    assert.equal(inferStatus({ agent, laneRecord: { status: 'done', at: T0 }, phase: phase({ complete: true }), launchedAt: later, mode: 'full' }), 'blocked', `${state}/full complete, stale done`);
    assert.equal(inferStatus({ agent, laneRecord: { status: 'running', at: later }, phase: phase({ complete: true }), launchedAt: T0, mode: 'full' }), 'blocked', `${state}/full complete, running record`);
    assert.equal(inferStatus({ agent, laneRecord: doneRec, phase: phase(), launchedAt: T0, mode: 'full' }), 'blocked', `${state}/done record without GSD completion`);
    assert.equal(inferStatus({ agent, phase: phase({ verification: 'human_needed' }), launchedAt: T0 }), 'needs-owner', `${state}/safe human_needed`);
    assert.equal(inferStatus({ agent, phase: phase({ verification: 'human_needed' }), launchedAt: T0, mode: 'full' }), 'blocked', `${state}/full human_needed`);
    assert.equal(inferStatus({ agent, phase: phase(), launchedAt: T0 }), 'blocked', `${state}/nothing`);
  }
  for (const mode of ['safe', 'full']) {
    assert.equal(inferStatus({ agent: { state: 'working' }, laneRecord: doneRec, phase: phase({ complete: true }), launchedAt: T0, mode }), 'running', `working/${mode}`);
  }
});

test('turnEnded: ended states and a finished turn (blocked, waiting); never a live or unknown state', () => {
  for (const state of ['blocked', 'waiting', 'done', 'failed', 'idle', 'stopped', '']) assert.equal(turnEnded({ state }), true, state);
  for (const state of ['working', 'busy', 'running', 'stopping']) assert.equal(turnEnded({ state }), false, state);
  assert.equal(turnEnded(undefined), true);
});

test('isAgentAlive: false only for ended states (done/failed/idle/stopped) and an empty or missing state', () => {
  for (const state of ['working', 'busy', 'blocked', 'waiting', 'running', 'stopping']) assert.equal(isAgentAlive({ state }), true, state);
  for (const state of ['done', 'failed', 'idle', 'stopped', '']) assert.equal(isAgentAlive({ state }), false, state);
  assert.equal(isAgentAlive(undefined), false);
  assert.equal(isAgentAlive({}), false);
});

// #52 (v0.11.26): Claude Code 2.1.333 listed a background session whose turn had ended with the state "working" and
// the status "idle"; its ready lane was never merged. 2.1.354 (seen live 2026-12-22) lists "working" with "busy" through
// a turn and while a background subagent runs, and "done" with "busy" while a background shell outlives the turn.
test('#52: a live state with an idle status is a finished turn of a session that still exists', () => {
  for (const state of ['working', 'busy']) {
    const agent = { state, status: 'idle', pid: 4242 };
    assert.equal(turnEnded(agent), true, state);
    assert.equal(isAgentAlive(agent), true, `${state}: never ended; claude rm goes first`);
    assert.equal(unknownAgentState(agent), '', state);
    for (const mode of ['safe', 'full']) assert.equal(inferStatus({ agent, phase: phase(), launchedAt: T0, mode }), 'blocked', `${state}/${mode}: no record, so it waits as blocked: neither running nor paused-context`);
    assert.equal(inferStatus({ agent, laneRecord: { status: 'needs-owner', at: later }, phase: phase(), launchedAt: T0 }), 'needs-owner', `${state}: its fresh record is read`);
    assert.equal(inferStatus({ agent, phase: phase({ complete: true }), launchedAt: T0 }), 'done', `${state}: GSD completed the phase`);
  }
});

test('#52: every other pair of state and status reads as before', () => {
  for (const status of ['busy', '', undefined, 'waiting']) {
    const agent = { state: 'working', status, pid: 4242 };
    assert.equal(turnEnded(agent), false, `working/${status}`);
    assert.equal(isAgentAlive(agent), true, `working/${status}`);
    assert.equal(inferStatus({ agent, phase: phase({ complete: true }), launchedAt: T0 }), 'running', `working/${status}`);
  }
  const blocked = { state: 'blocked', status: 'idle' };
  assert.deepEqual([isAgentAlive(blocked), turnEnded(blocked), inferStatus({ agent: blocked, phase: phase(), launchedAt: T0 })], [true, true, 'blocked']);
  // 2.1.354 lists done with the status busy, and a pid, while a background shell outlives the turn: the turn has ended, and
  // (v0.13.2) the session lives and goes on by itself when the shell ends, so it is neither removed nor replaced meanwhile
  const done = { state: 'done', status: 'busy', pid: 4242 };
  assert.deepEqual([isAgentAlive(done), turnEnded(done), inferStatus({ agent: done, phase: phase(), launchedAt: T0 })], [true, true, 'blocked']);
  assert.equal(inferStatus({ agent: done, laneRecord: { status: 'paused-context', at: later }, phase: phase(), launchedAt: T0 }), 'paused-context', 'its fresh record is read');
  assert.deepEqual([isAgentAlive({ state: 'done', status: 'idle' }), inferStatus({ agent: { state: 'done', status: 'idle' }, phase: phase(), launchedAt: T0 })], [false, 'paused-context']);
  // an idle status makes no unknown state known
  const unknown = { state: 'stopping', status: 'idle' };
  assert.deepEqual([unknownAgentState(unknown), turnEnded(unknown), isAgentAlive(unknown)], ['stopping', false, true]);
  // an entry with a status only: parseAgents gives the status as its state, and idle there is ended, as before
  assert.deepEqual([isAgentAlive({ state: 'idle', status: 'idle' }), turnEnded({ state: 'idle', status: 'idle' })], [false, true]);
});

// An unknown state may be a live session: never treat it as finished (rm kills running
// sessions) and never relaunch next to it; wait instead.
test('unknown agent state → blocked, whatever GSD or the lane record say', () => {
  const rec = { status: 'paused-context', at: later };
  for (const p of [phase(), phase({ complete: true }), phase({ verification: 'human_needed' })]) {
    assert.equal(inferStatus({ agent: { state: 'running' }, laneRecord: rec, phase: p, launchedAt: T0 }), 'blocked');
  }
  assert.equal(unknownAgentState({ state: 'running' }), 'running');
  for (const state of ['working', 'busy', 'blocked', 'waiting', 'done', 'failed', 'idle', 'stopped', '']) assert.equal(unknownAgentState({ state }), '', state);
  assert.equal(unknownAgentState(undefined), '');
});

// `claude stop <id>` leaves the session listed (with --all) in state "stopped" (Claude Code 2.1.292)
test('stopped agent (after claude stop) is ended: inferred like done, never blocked', () => {
  const stopped = { state: 'stopped' };
  assert.equal(inferStatus({ agent: stopped, phase: phase(), launchedAt: T0 }), 'paused-context');
  assert.equal(inferStatus({ agent: stopped, phase: phase({ verification: 'human_needed' }), launchedAt: T0 }), 'needs-owner');
  assert.equal(inferStatus({ agent: stopped, phase: phase({ complete: true }), launchedAt: T0 }), 'done');
  assert.equal(inferStatus({ agent: stopped, laneRecord: { status: 'needs-owner', at: later }, phase: phase(), launchedAt: T0 }), 'needs-owner');
});

test('writeLaneStatus accepts an explicit at', () => {
  const r = root();
  const rec = writeLaneStatus(r, '3', 'failed', { at: later });
  assert.equal(rec.at, later);
  assert.equal(readLaneStatus(r, '3').at, later);
  const auto = writeLaneStatus(r, '4', 'done');
  assert.ok(!Number.isNaN(Date.parse(auto.at)));
});
