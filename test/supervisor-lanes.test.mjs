import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { A, P, annotated, freshLanes, lanesHarness } from './helpers/lanes.mjs';
import { resumableLanes, tick } from '../lib/supervisor.mjs';
import { mergeState } from '../lib/merge.mjs';
import { STEPS, nextStep, readProgress } from '../lib/phase-progress.mjs';
import { readLaneStatus, writeLaneStatus } from '../lib/run-status.mjs';
import { laneSessionName } from '../lib/claude.mjs';
import { requestResume, writeAttend } from '../lib/attend.mjs';
import { liveAnswer, readAnswers, readQuestions, writeAnswers, writeQuestions } from '../lib/questions.mjs';
import { acquireGate, releaseGate } from '../lib/gate-locks.mjs';
import { msg } from '../lib/messages.mjs';
import { nextLine } from '../lib/lanes-state.mjs';

test('two independent phases start together, each in its own slot, with the control root in its session; the dependent one waits (spec §5, §13)', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2'), P('3', ['1'])], lanes: annotated({ 1: A('src/a/**'), 2: A('src/b/**'), 3: A('src/a/**') }) });
  const s = await tick(freshLanes(), h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1', '2']);
  const l1 = s.lanes['1'];
  assert.deepEqual(
    [l1.key, l1.job, l1.phase, l1.slot, l1.slotPath, l1.branch, l1.sessionId, l1.launchedAt, l1.restarts, l1.mode, l1.areas, l1.gates, l1.launch],
    ['1', 'phase', '1', 1, h.slots[0].path, 'turbo/p1', 's1', h.at(), 0, 'full', ['src/a/**'], [], undefined],
  );
  assert.deepEqual(h.launched.map((l) => [l.cwd, l.controlRoot, l.name]), [
    [h.slots[0].path, h.root, laneSessionName(h.root, '1')],
    [h.slots[1].path, h.root, laneSessionName(h.root, '2')],
  ]);
  assert.equal(h.launched[0].prompt, 'Run the turbo-phase skill with arguments: 1');
  assert.match(h.launched[0].systemPrompt, /lock <gate> 1 /, 'slot lanes get the lock rule');
  assert.equal(readLaneStatus(h.root, '1').status, 'running');
  assert.deepEqual(s.next, { phase: '3', why: 'deps', waitsFor: ['1'] });
  assert.equal(s.lane, undefined, 'slots mode never writes v0.3\'s lane');
  assert.ok(h.logs.includes(`phase 1: slot 1 prepared on turbo/p1`), h.logs.join('\n'));
});

test('without an annotation only one phase lane runs; a stale one keeps the unchanged phases marks (spec §5, reconcile R8)', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2')] });
  let s = await tick(freshLanes(), h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1']);
  assert.deepEqual(s.next, { phase: '2', why: 'annotation', waitsFor: ['1'] });
  // reconcile R8: a stale annotation does not limit the lanes; L3 leaves the changed phases out (they read as **)
  h.annotation = { fresh: false, phases: { 1: A('a/**') } };
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1'], 'phase 2 changed since its markup: ** overlaps phase 1');
  assert.deepEqual(s.next, { phase: '2', why: 'areas', waitsFor: ['1'] });
  h.annotation = { fresh: false, phases: { 1: A('a/**'), 2: A('b/**') } };
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1', '2'], 'unchanged phases keep their marks');
});

test('an error in one lane rolls back only that lane; ten failed launches stop it alone; an untrusted folder stops it at once (D6, D7; Review Focus 2)', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2'), P('3')], lanes: annotated({ 1: A('a/**'), 2: A('b/**'), 3: A('c/**') }) });
  h.launchFail = (opts) => (opts.name === laneSessionName(h.root, '2') ? 'claude --bg failed: boom' : null);
  let s = await tick(freshLanes(), h.ctx);
  assert.deepEqual([s.lanes['1'].sessionId, s.lanes['2'].sessionId, s.lanes['3'].sessionId], ['s1', null, 's2']);
  assert.deepEqual([s.lanes['2'].launchFailures, s.lanes['2'].slot, s.lanes['2'].launch], [1, 2, 'new']);
  assert.equal(s.failingSince, undefined, 'a lane error never fails the tick');
  for (let i = 0; i < 9; i++) {
    h.advance(1);
    s = await tick(s, h.ctx);
  }
  assert.equal(s.lanes['2'].halted.why, 'launch');
  assert.match(s.lanes['2'].halted.error, /^launch phase 2 failed: claude --bg failed: boom$/);
  assert.deepEqual(h.notes.filter((x) => x.key === 'laneStopped').map((x) => [x.vars.phase, x.vars.why]), [['2', 'launch']]);
  assert.deepEqual(h.prepared.map((p) => p[2]), ['1', '2', '3'], 'the same slot is retried, never a second one');
  assert.equal(h.slots[1].job.state, 'active', 'its slot keeps the job');
  assert.equal(h.launched.length, 2);
  assert.equal(s.halted, false);
  const u = lanesHarness({ phases: [P('1')] });
  u.launchFail = () => 'claude --bg failed: Workspace not trusted';
  s = await tick(freshLanes(), u.ctx);
  assert.equal(s.lanes['1'].halted.why, 'untrusted');
  assert.equal(s.halted, true, 'every lane stopped and nothing can start');
});

test('a failed session or no progress stops only its lane; the run halts once every lane is stopped (spec §9)', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2')], lanes: annotated({ 1: A('a/**'), 2: A('b/**') }) });
  h.ctx.config.max_restarts_without_progress = 0;
  let s = await tick(freshLanes(), h.ctx);
  h.agentOf('1').state = 'failed';
  h.agentOf('2').state = 'done'; // ended without a record and without a new commit: paused-context without progress
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lanes['1'].halted?.why, s.lanes['2'].halted?.why], ['failed', 'noProgress']);
  assert.equal(s.lanes['1'].halted.sessionFailed, true, 'its session failed, not the lane by its own record');
  assert.equal(s.halted, true);
  assert.equal(s.haltedFor, undefined, 'a lane stopped for the owner: a start at logon leaves the run halted');
  assert.deepEqual(h.notes.map((x) => x.key), ['laneStopped', 'laneStopped']);
  assert.equal(msg('en', 'laneStopped', h.notes[0].vars).body, `The other lanes go on. To look inside: cd "${h.slots[0].path}" && claude. To try again: /turbo-autonomous resume 1`);
});

test('every lane stopped by its session\'s failure: the run halts with haltedFor sessionFailed, which a start at logon takes up (Gap 2, review I2)', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2')], lanes: annotated({ 1: A('a/**'), 2: A('b/**') }) });
  let s = await tick(freshLanes(), h.ctx);
  h.agentOf('1').state = 'failed';
  h.agentOf('2').state = 'failed';
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lanes['1'].halted?.sessionFailed, s.lanes['2'].halted?.sessionFailed, s.halted, s.haltedFor], [true, true, true, 'sessionFailed']);
});

test('a supervisor that starts after a reboot relaunches the slot lanes whose sessions failed or are gone, as continuations; a lane that asked the owner keeps waiting (Gap 2)', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2'), P('3')], lanes: annotated({ 1: A('a/**'), 2: A('b/**'), 3: A('c/**') }) });
  h.ctx.config.max_restarts_without_progress = 0;
  let s = await tick(freshLanes(), h.ctx);
  h.agentOf('1').state = 'failed';
  h.agents = h.agents.filter((a) => a.id !== s.lanes['2'].sessionId); // gone after the reboot
  h.agentOf('3').state = 'failed';
  writeLaneStatus(h.root, '3', 'needs-owner', { reason: 'sign-off', at: h.at() }); // phase 3 asked before the crash
  h.advance(30);
  // a lane step that fails keeps the relaunch armed for the next tick (the takeover is the first tick's only)
  h.launchFail = (opts) => (opts.name === laneSessionName(h.root, '1') ? 'claude --bg failed: the background service may be restarting' : null);
  s = await tick({ ...s, takeover: true }, h.ctx);
  assert.equal(s.takeover, undefined);
  assert.deepEqual([s.lanes['1'].halted, s.lanes['1'].forceRelaunch, s.lanes['1'].sessionId], [undefined, true, 's1']);
  assert.deepEqual([s.lanes['2'].halted, s.lanes['2'].sessionId, s.lanes['2'].restarts], [undefined, 's4', 0]);
  assert.deepEqual([s.lanes['3'].halted, s.lanes['3'].sessionId], [undefined, 's3'], 'phase 3 waits for its answer');
  h.launchFail = () => null;
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lanes['1'].halted, s.lanes['1'].forceRelaunch, s.lanes['1'].sessionId], [undefined, false, 's5']);
  assert.equal(h.launched.find((l) => l.id === 's5').prompt, 'Resume phase 1. Run the turbo-phase skill with arguments: 1 --resume');
  assert.equal(s.halted, false);
  assert.deepEqual(h.notes.filter((x) => x.key === 'laneStopped'), []);
});

test('a slot Claude Code does not trust is never used (the owner is told once); a slot that refuses its preparation is skipped for a while (D10)', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2')], slots: 2, lanes: annotated({ 1: A('a/**'), 2: A('b/**') }) });
  h.trust[1] = false;
  h.refuse[2] = 'uncommitted changes: M src/x.ts';
  let s = await tick(freshLanes(), h.ctx);
  assert.deepEqual(s.lanes, {});
  assert.deepEqual(h.notes.map((x) => x.key), ['slotRefused', 'slotUntrusted']);
  assert.deepEqual(h.notes[0].vars, { k: 2, why: 'uncommitted changes: M src/x.ts', minutes: 10 });
  assert.deepEqual(h.notes[1].vars, { k: 1, line: `open claude in ${h.slots[0].path} once and accept the trust dialog` });
  assert.deepEqual(s.next, { phase: '1', why: 'slots', waitsFor: [] });
  assert.equal(s.halted, false);
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.notes.length, 2, 'each told once');
  assert.equal(h.prepared.length, 1, 'the refused slot is skipped for blocked_minutes_before_notify');
  h.trust[1] = true;
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([Object.keys(s.lanes), s.lanes['1'].slot], [['1'], 1]);
  delete h.refuse[2];
  h.advance(10);
  s = await tick(s, h.ctx);
  assert.deepEqual([Object.keys(s.lanes), s.lanes['2'].slot], [['1', '2'], 2]);
  assert.equal(s.slotRefused?.[2], undefined);
});

test('an attended lane is held alone: a late session of it is stopped, nothing relaunches or wakes it; the other lanes go on (D11; Review Focus 3)', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2')], lanes: annotated({ 1: A('a/**'), 2: A('b/**') }) });
  let s = await tick(freshLanes(), h.ctx);
  writeAttend(h.root, '1', { sessionId: 's1' });
  // a launch or wake of an earlier tick that registered after attend stopped the listed sessions
  h.agents.push({ id: 'late', name: laneSessionName(h.root, '1'), cwd: h.slots[0].path, state: 'working' });
  h.agentOf('2').state = 'done'; // lane 2 ended its turn without a record: relaunched as usual
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([...h.stopped].sort(), ['late', 's1']);
  assert.deepEqual(h.launched.map((l) => l.name), [laneSessionName(h.root, '1'), laneSessionName(h.root, '2'), laneSessionName(h.root, '2')]);
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([...h.stopped].sort(), ['late', 's1'], 'a stopped session is not stopped again');
  assert.equal(h.logs.filter((l) => l.startsWith('phase 1 is attended in the owner\'s session')).length, 1);
  assert.equal(s.lanes['1'].sessionId, 's1');
});

test('an attended lane whose late session is a stale record of a stopped background service: counted as stopped once, never probed again while listed the same way (journal 2026-10-14 15:34Z)', async () => {
  const h = lanesHarness({ phases: [P('1')], lanes: annotated({ 1: A('a/**') }) });
  const inner = h.ctx.deps.claude;
  let s = await tick(freshLanes(), h.ctx);
  writeAttend(h.root, '1', { sessionId: 's1' });
  h.agentOf('1').state = 'stopped';
  h.agents.push({ id: 'late', name: laneSessionName(h.root, '1'), cwd: h.slots[0].path, state: 'blocked', pid: 4242 });
  let probes = 0;
  inner.serviceGone = () => { probes++; return true; };
  const stop = inner.stop;
  inner.stop = (id) => {
    if (id === 'late') {
      h.stopped.push(id);
      throw new Error("claude stop failed: couldn't confirm late was stopped — the background service may be restarting. Try again in a moment.");
    }
    return stop(id);
  };
  for (let i = 0; i < 3; i++) {
    h.advance(1);
    s = await tick(s, h.ctx);
  }
  assert.deepEqual(h.stopped, ['late']);
  assert.equal(probes, 1);
  assert.equal(h.logs.filter((l) => /no process carries session late: counted as stopped/.test(l)).length, 1, h.logs.join('\n'));
  // listed running again (a wake that registered late): stopped again
  Object.assign(h.agents.find((a) => a.id === 'late'), { state: 'working', pid: 5150 });
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.stopped, ['late', 'late']);
  assert.equal(s.lanes['1'].sessionId, 's1');
});

test('Gates: a phase whose gate a running phase declares waits; one whose gate a lock holds waits until it is unlocked (spec §5)', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2'), P('3')], lanes: annotated({ 1: A('a/**', ['prod-deploy']), 2: A('b/**', ['prod-deploy']), 3: A('c/**', ['packaged-build']) }) });
  await acquireGate(h.root, 'packaged-build', '9'); // the owner's own lock: only unlock frees it (D13)
  let s = await tick(freshLanes(), h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1']);
  assert.deepEqual(s.lanes['1'].gates, ['prod-deploy']);
  assert.deepEqual(s.next, { phase: '2', why: 'gates', waitsFor: ['1'], gate: 'prod-deploy' });
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1']);
  releaseGate(h.root, 'packaged-build', '9');
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1', '3']);
});

// #40: a slot refused for a branch with commits main lacks (one lib/slots.mjs does not keep aside) reaches the owner
// through the slotRefused notice, which names the slot, the branch and both ways out: once per slot and reason, not at
// each retry after blocked_minutes_before_notify; a refusal for another branch is told again.
test('#40: a slot refused for a leftover branch is told to the owner once per slot and branch, not at every retry', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2')], slots: 2, lanes: annotated({ 1: A('a/**'), 2: A('b/**') }) });
  const why = (b) => `slot 2 has branches with commits main does not have (${b}): nothing was changed; merge their work, or when it is not needed delete them in ${h.slots[1].path} (git branch -D <branch>)`;
  h.refuse[2] = why('turbo/prep-48');
  let s = await tick(freshLanes(), h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1']);
  for (let i = 0; i < 6; i++) {
    h.advance(11);
    s = await tick(s, h.ctx);
  }
  assert.equal(h.prepared.filter(([k]) => k === 2).length, 7, 'offered again after each window');
  assert.deepEqual(h.notes.filter((x) => x.key === 'slotRefused').map((x) => x.vars), [{ k: 2, why: why('turbo/prep-48'), minutes: 10 }]);
  h.refuse[2] = why('turbo/prep-49');
  h.advance(11);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.notes.filter((x) => x.key === 'slotRefused').map((x) => x.vars.why), [why('turbo/prep-48'), why('turbo/prep-49')]);
});

test('laneStopped, slotUntrusted and slotRefused in en and ru', () => {
  const slot = 'C:\\Users\\dev\\app.turbo\\lane-2';
  assert.deepEqual(msg('en', 'laneStopped', { phase: '2', why: 'launch', slot, error: 'launch phase 2 failed: boom' }), {
    title: 'Phase 2 stopped: its session could not start',
    body: `Error: launch phase 2 failed: boom. The other lanes go on. To look inside: cd "${slot}" && claude. To try again: /turbo-autonomous resume 2`,
  });
  assert.equal(msg('ru', 'laneStopped', { phase: '2', why: 'failed', slot, error: '' }).title, 'Фаза 2 остановлена: её сессия завершилась сбоем');
  assert.equal(msg('ru', 'laneStopped', { phase: '2', why: 'failed', slot, error: '' }).body, `Остальные полосы продолжают работу. Посмотреть: cd "${slot}" && claude. Попробовать снова: /turbo-autonomous resume 2`);
  assert.deepEqual(msg('en', 'slotUntrusted', { k: 1, line: 'open claude in C:\\Users\\dev\\app.turbo\\lane-1 once and accept the trust dialog' }), {
    title: 'Lane slot 1 is not trusted yet',
    body: 'open claude in C:\\Users\\dev\\app.turbo\\lane-1 once and accept the trust dialog. Phases wait for a trusted slot meanwhile.',
  });
  assert.deepEqual(msg('ru', 'slotRefused', { k: 2, why: 'uncommitted changes', minutes: 10 }), {
    title: 'Слот полосы 2 нельзя использовать',
    body: 'uncommitted changes. В нём ничего не изменено; turbo попробует снова через 10 мин, а пока использует другие слоты.',
  });
});

test('slots mode records the unfinished phases of the run too (remaining), the running ones included', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2', [], true), P('3', ['1'])], lanes: annotated({ 1: A('a/**'), 3: A('a/**') }) });
  const s = await tick(freshLanes(), h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1']);
  assert.deepEqual(s.remaining, ['1', '3']);
});

test('F5: the owner\'s resume N handed to the running supervisor clears that phase between lane steps and relaunches its lane; the other lanes go on untouched', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { requestResume } = await import('../lib/attend.mjs');
  const { readProgress } = await import('../lib/phase-progress.mjs');
  const h = lanesHarness({ phases: [P('1'), P('2')], lanes: annotated({ 1: A('a/**'), 2: A('b/**') }) });
  h.ctx.config.max_restarts_without_progress = 0;
  let s = await tick(freshLanes(), h.ctx);
  h.agentOf('2').state = 'failed';
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(s.lanes['2'].halted?.why, 'failed');
  const run = path.join(h.root, '.planning', 'turbo', 'run');
  fs.writeFileSync(path.join(run, 'p2-owner.md'), '# Phase 2\n');
  fs.writeFileSync(path.join(run, 'phase-p2.json'), JSON.stringify({ phase: '2', done: ['freshness'], notes: {}, attempts: { fix: 3 } }));
  writeLaneStatus(h.root, '2', 'failed', { reason: 'tests red', at: h.at() });
  const lane1 = structuredClone(s.lanes['1']);
  requestResume(h.root, '2', { now: new Date(h.at()) });
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(s.lanes['2'].halted, undefined);
  assert.deepEqual([s.lanes['2'].restarts, s.lanes['2'].forceRelaunch, s.lanes['2'].sessionId], [0, false, 's3'], 'relaunched in the same tick');
  assert.equal(h.launched.at(-1).name, laneSessionName(h.root, '2'));
  assert.equal(readLaneStatus(h.root, '2')?.status, 'running', 'the old failed record is gone; the relaunch wrote its own');
  assert.equal(fs.existsSync(path.join(run, 'p2-owner.md')), false);
  assert.deepEqual([readProgress(h.root, '2').done, readProgress(h.root, '2').attempts], [['freshness'], {}]);
  assert.equal(fs.existsSync(path.join(run, 'p2-resume.json')), false, 'the request is taken once');
  assert.deepEqual({ ...s.lanes['1'], notified: lane1.notified }, { ...lane1, notified: lane1.notified }, 'lane 1 is as it was');
  assert.ok(h.logs.includes('phase 2: resumed by the owner (turbo-run resume 2); its lane is relaunched'), h.logs.join('\n'));
  assert.equal(s.halted, false);
});

test('review: a resume the tick cannot take yet holds its lane and stays; one taken while the tick then fails keeps its lane armed; a phase without a lane is cleared alone', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { requestResume } = await import('../lib/attend.mjs');
  const h = lanesHarness({ phases: [P('1'), P('2'), P('3', ['2'])], lanes: annotated({ 1: A('a/**'), 2: A('b/**'), 3: A('c/**') }) });
  h.ctx.config.max_restarts_without_progress = 0;
  let s = await tick(freshLanes(), h.ctx);
  h.agentOf('2').state = 'done'; // ended without a record: it would be stopped as failed
  const run = path.join(h.root, '.planning', 'turbo', 'run');
  // the lane record cannot be removed (a directory in its place): the resume fails, its lane is held, the request stays
  fs.rmSync(path.join(run, 'p2.json'));
  fs.mkdirSync(path.join(run, 'p2.json', 'x'), { recursive: true });
  requestResume(h.root, '2');
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(s.lanes['2'].halted, undefined, 'held, never stopped meanwhile');
  assert.equal(h.launched.length, 2);
  assert.ok(fs.existsSync(path.join(run, 'p2-resume.json')));
  assert.ok(h.logs.some((l) => /^resume phase 2: .*; tried again at the next check$/.test(l)), h.logs.join('\n'));
  fs.rmSync(path.join(run, 'p2.json'), { recursive: true });
  // taken, then the tick fails (the roadmap cannot be read): the lane stays armed and relaunches at the next tick
  const load = h.ctx.deps.loadPhases;
  h.ctx.deps.loadPhases = () => { throw new Error('gsd-tools failed'); };
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(fs.existsSync(path.join(run, 'p2-resume.json')), false);
  assert.deepEqual([s.lanes['2'].forceRelaunch, s.lanes['2'].restarts], [true, 0]);
  h.ctx.deps.loadPhases = load;
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lanes['2'].forceRelaunch, h.launched.at(-1).name], [false, laneSessionName(h.root, '2')]);
  // phase 3 has no lane: its files are cleared, nothing is armed
  fs.writeFileSync(path.join(run, 'p3-owner.md'), '# Phase 3\n');
  requestResume(h.root, '3');
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(fs.existsSync(path.join(run, 'p3-owner.md')), false);
  assert.ok(h.logs.includes('phase 3: resumed by the owner (turbo-run resume 3)'), h.logs.join('\n'));
  assert.equal(s.lanes['3'], undefined);
});

// live run 2026-11-11: the owner parked a phase that waited for offline sittings; the phase after it starts at the next
// tick, even without a markup, and reads in its inbox that it runs without the parked phase.
test('a parked phase holds no phase after it: the next one starts beside its lane and gets a note in its inbox', async () => {
  const { parkPhase } = await import('../lib/park.mjs');
  const { readInbox } = await import('../lib/inbox.mjs');
  const h = lanesHarness({ phases: [P('1'), P('2', ['1'])] });
  let s = await tick(freshLanes(), h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1']);
  assert.deepEqual(s.next, { phase: '2', why: 'deps', waitsFor: ['1'] });
  writeLaneStatus(h.root, '1', 'needs-owner', { reason: 'owner question 1-05-t2', at: h.at() });
  parkPhase(h.root, '1', { by: 'pane', now: new Date(h.at()) });
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1', '2'], 'no markup, yet the parked lane holds no one back');
  assert.equal(s.lanes['1'].sessionId, 's1', 'the parked lane keeps waiting for its question');
  const notes = readInbox(h.root, '2').filter((m) => m.kind === 'note');
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /^Phase 1 is parked by the owner/);
  assert.ok(h.logs.some((l) => l === 'phase 2: started without parked phase 1; told in its inbox'), h.logs.join('\n'));
});

// v0.11.14 (live run 2026-12-07, `start --only 45`): every dependency closed, the only phase of the range parked and no
// lane of it: the run's end called it a dependency loop and sent the owner to ROADMAP.md. It names the parked phase and
// the command that takes it back; a real loop beside it is still a loop.
test('v0.11.14: no lane and the phases left are parked: the run end names them and turbo-run park N --undo, not a dependency loop', async () => {
  const { parkPhase, unparkPhase } = await import('../lib/park.mjs');
  const h = lanesHarness({ phases: [P('44', [], true), P('45', ['44'])] });
  parkPhase(h.root, '45', { by: 'session', now: new Date(h.at()) });
  let s = await tick(freshLanes(), h.ctx);
  assert.deepEqual(Object.keys(s.lanes), []);
  assert.ok(h.logs.includes('no ready phase: phase 45 is parked, and a parked phase is never started (take it back: turbo-run park 45 --undo); waiting'), h.logs.join('\n'));
  assert.ok(!h.logs.some((l) => /wait on each other/.test(l)), h.logs.join('\n'));
  assert.deepEqual(h.notes, [{ key: 'phasesParked', vars: { phases: '45', undo: 'turbo-run park 45 --undo' } }]);
  // said once; taken back, the phase starts
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.notes.length, 1);
  unparkPhase(h.root, '45');
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['45']);

  // a parked phase and two that wait on each other: both said, each in its own notice
  const m = lanesHarness({ phases: [P('1'), P('2', ['3']), P('3', ['2'])] });
  parkPhase(m.root, '1', { by: 'session', now: new Date(m.at()) });
  await tick(freshLanes(), m.ctx);
  assert.ok(m.logs.includes('no ready phase: phase 1 is parked, and a parked phase is never started (take it back: turbo-run park 1 --undo); 2, 3 wait on each other; waiting'), m.logs.join('\n'));
  assert.deepEqual(m.notes, [{ key: 'phasesParked', vars: { phases: '1', undo: 'turbo-run park 1 --undo' } }, { key: 'noReadyPhase', vars: { phases: '2, 3' } }]);
});

test('v0.10.2: a slot that installs its dependencies holds its phase without a session; done → prepared again and launched; failed → refused once; a restart adopts a running install', async () => {
  const h = lanesHarness({ phases: [P('1')] });
  const st = { 1: { state: 'running' } };
  const real = h.ctx.deps.slots.prepare;
  let installs = 1;
  h.ctx.deps.slots.prepare = (slot, job) => {
    if (installs > 0) {
      installs--;
      h.prepared.push([slot.k, job.kind, job.phase]);
      return { k: slot.k, path: h.slots[slot.k - 1].path, branch: 'turbo/p1', base: { branch: 'main', sha: 'a'.repeat(40) }, installing: { pid: 4242, dirs: ['agent'] } };
    }
    return real(slot, job);
  };
  h.ctx.deps.slots.installState = (k) => st[k] || { state: 'none' };
  let s = await tick(freshLanes(), h.ctx);
  assert.deepEqual([Object.keys(s.lanes), s.lanes['1'].installing.pid, s.lanes['1'].installing.dirs, s.lanes['1'].sessionId, h.launched.length], [['1'], 4242, ['agent'], null, 0]);
  assert.ok(h.logs.includes('phase 1: slot 1 installs its dependencies first (agent; pid 4242); the session starts after it'), h.logs.join('\n'));
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([h.launched.length, h.prepared.length], [0, 1], 'no session and no second slot while it installs');
  st[1] = { state: 'done' };
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lanes['1'].installing, s.lanes['1'].sessionId, h.launched.length, h.prepared.length], [undefined, 's1', 1, 2]);
  assert.ok(h.logs.includes('phase 1: slot 1 prepared on turbo/p1 (dependencies installed)'), h.logs.join('\n'));

  const f = lanesHarness({ phases: [P('1')] });
  const fst = { 1: { state: 'running' } };
  f.ctx.deps.slots.prepare = (slot) => ({ k: slot.k, path: f.slots[0].path, branch: 'turbo/p1', base: { branch: 'main', sha: 'a'.repeat(40) }, installing: { pid: 7, dirs: [''] } });
  f.ctx.deps.slots.installState = (k) => fst[k] || { state: 'none' };
  s = await tick(freshLanes(), f.ctx);
  fst[1] = { state: 'failed', rec: { failed: { dir: '', command: 'npm ci', code: 1, tail: 'made no progress: no output for 10 min' } } };
  f.advance(1);
  s = await tick(s, f.ctx);
  assert.equal(s.lanes['1']?.installing?.pid ?? null, null, 'the failed lane is dropped');
  assert.match(s.slotRefused[1].why, /the dependency install in slot 1 failed: npm ci in the project root \(made no progress: no output for 10 min\); turbo does not run it again/);
  assert.deepEqual(f.notes.filter((x) => x.key === 'slotRefused').map((x) => x.vars.k), [1]);

  const { resumableLanes } = await import('../lib/supervisor.mjs');
  const r = lanesHarness({ phases: [P('1')] });
  const prev = { lanes: { 1: { key: '1', job: 'phase', phase: '1', slot: 1, slotPath: r.slots[0].path, branch: 'turbo/p1', sessionId: null, installing: { pid: 9, dirs: [''], since: r.at() } } } };
  r.ctx.deps.slots.installState = () => ({ state: 'running' });
  assert.deepEqual(Object.keys(resumableLanes(prev, null, r.ctx)), ['1']);
  r.ctx.deps.slots.installState = () => ({ state: 'gone' });
  assert.deepEqual(Object.keys(resumableLanes(prev, null, r.ctx)), []);
  assert.ok(r.logs.some((l) => /lane 1: the dependency install in slot 1 did not finish \(gone\); not resumed/.test(l)), r.logs.join('\n'));
});

// Seen live 2026-12-02: a supervisor started with range 39–40 found the lane of phase 38.3 (completed and archived
// outside turbo) still recorded; it kept the lane's slot for good, and the next phases waited for a slot.
test('a start with a range: an out-of-range lane whose phase is finished has its slot released; an unfinished one keeps it', async () => {
  const { resumableLanes } = await import('../lib/supervisor.mjs');
  // 38.3 complete in GSD; 38.4 open; 37 no longer listed (archived) but merged by turbo; 36 not listed, nothing known
  const h = lanesHarness({ phases: [P('38.3', [], true), P('38.4'), P('39'), P('40')], slots: 4, maxLanes: 4, merge: () => ({ outcome: 'wait' }) });
  h.mergeStates['37'] = { state: 'merged' };
  for (const [k, phase] of [[1, '38.3'], [2, '38.4'], [3, '37'], [4, '36']]) h.ctx.deps.slots.prepare(h.slots[k - 1], { kind: 'phase', phase });
  h.doneOutcome = { 37: 'abandoned' };
  const rec = (phase, k, sessionId) => ({ key: phase, job: 'phase', phase, slot: k, slotPath: h.slots[k - 1].path, branch: `turbo/p${phase}`, sessionId, launchedAt: h.at(), restarts: 0, notified: {}, mode: 'full' });
  // 38.3 and 38.4 recorded; 37 and 36 only in their slots (the lane entries went with an earlier start)
  const prev = { lanes: { 38.3: rec('38.3', 1, 's9'), 38.4: rec('38.4', 2, 's8') }, finished: false };
  const range = { from: '39', to: '40' };
  assert.deepEqual(resumableLanes(prev, range, h.ctx), {});
  assert.deepEqual(h.released, [[1, 'merged'], [3, 'abandoned']]);
  assert.deepEqual(h.slots.map((x) => x.job.state), ['done', 'active', 'done', 'active']);
  for (const line of [
    'lane 38.3 is outside the range 39–40; its phase is complete in GSD: slot 1 released (merged); not resumed',
    'lane 38.4 is outside the range 39–40; not resumed (session s8 and slot 2 kept)',
    'slot 3 holds phase 37, outside the range 39–40; its phase is merged into main: slot 3 released (abandoned)',
  ]) assert.ok(h.logs.includes(line), `${line}\n---\n${h.logs.join('\n')}`);
  assert.ok(!h.logs.some((l) => / 36\b/.test(l)), 'an unknown phase outside the range keeps its slot, silently as before');
  // a phase recorded done since its job started (turbo-run lane-status N done) is finished too
  const d = lanesHarness({ phases: [P('39')] });
  d.ctx.deps.slots.prepare(d.slots[0], { kind: 'phase', phase: '38.3' });
  writeLaneStatus(d.root, '38.3', 'done', { reason: 'closed by hand', at: d.at() });
  assert.deepEqual(resumableLanes({ lanes: { 38.3: { ...rec('38.3', 1, 's9'), slotPath: d.slots[0].path } } }, range, d.ctx), {});
  assert.ok(d.logs.includes('lane 38.3 is outside the range 39–40; its phase is recorded done: slot 1 released (merged); not resumed'), d.logs.join('\n'));
});

// A phase lane whose record says done without a merge (its lane found the phase closed already, or the owner closed it
// by hand) waited on the merge for good: mergeReady reads only a ready record.
test('a lane recorded done without a merge ends once GSD has the phase complete: its slot is released and the next phase starts in it', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2', ['1'])], merge: () => ({ outcome: 'wait', reason: 'phase 1 has no ready record for turbo/p1' }) });
  let s = await tick(freshLanes(), h.ctx);
  writeLaneStatus(h.root, '1', 'done', { reason: 'already closed', at: h.at() });
  h.agentOf('1').state = 'blocked';
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.ok(s.lanes['1'], 'GSD does not have it complete yet: it waits as before');
  assert.deepEqual(h.released, []);
  h.phases[0].complete = true;
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.released, [[1, 'merged']]);
  assert.deepEqual(Object.keys(s.lanes), ['2']);
  assert.equal(s.lanes['2'].slot, 1, 'the next phase starts in the slot it freed');
  assert.ok(h.logs.includes('phase 1 is done without a merge (closed outside turbo, or found closed by its lane): slot 1 released (merged)'), h.logs.join('\n'));
  assert.deepEqual(h.notes.filter((x) => x.key === 'phaseDone').map((x) => x.vars.phase), ['1']);
  assert.ok(h.removed.includes('s1'), 'its session is removed');
});

// The usual reason an owner closes a phase by hand is a lane that stopped; and an archived phase GSD no longer lists
// would stop as missing first. Both kept their slots.
test('a halted lane, or one whose phase GSD no longer lists, recorded done by hand: its slot is released and the lane ends', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2')], lanes: annotated({ 1: A('a/**'), 2: A('b/**') }) });
  let s = await tick(freshLanes(), h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1', '2']);
  h.agentOf('1').state = 'failed';
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(s.lanes['1'].halted.why, 'failed');
  h.phases[0].complete = true;
  h.phases.splice(1, 1); // phase 2 archived: GSD no longer lists it
  h.agentOf('2').state = 'blocked';
  h.advance(1);
  writeLaneStatus(h.root, '1', 'done', { reason: 'closed by hand', at: h.at() });
  writeLaneStatus(h.root, '2', 'done', { reason: 'closed by hand', at: h.at() });
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(s.lanes, {});
  assert.deepEqual(h.released, [[1, 'merged'], [2, 'merged']]);
  assert.ok(!h.logs.some((l) => /no longer in the roadmap/.test(l)), h.logs.join('\n'));
});

// Issue #12 (seen live twice): a merge held after the lane's head went into main (GSD's phase.complete refused)
// was relaunched by the owner's resume; the lane's finished close ended at once, three times, and noProgress stopped it
// and then the run. Such a lane never relaunches and never counts restarts: a resume redoes the merge's last part.
const HELD = 'phase.complete failed after the merge of phase 1: gsd-tools query phase.complete failed: Error: Phase 1 verification is incomplete: Gaps found; the merge stays';
for (const legacy of [false, true]) {
  test(`a merge held after it went into main: a resume redoes the merge's last part, never relaunches the lane, and the other lane goes on${legacy ? ' (a 0.11.3 record)' : ''}`, async () => {
    const ACTION = 'Gaps found. Plan the fixes, then re-run execute-phase before shipping.';
    let redo = { outcome: 'needs-owner', reason: `phase 1 is merged into main, but GSD does not complete it yet: its verification is gaps_found (${ACTION}); the merge stays`, verification: 'gaps_found', action: ACTION };
    const h = lanesHarness({ phases: [P('1'), P('2')], lanes: annotated({ 1: A('a/**'), 2: A('b/**') }), merge: (lane, hh, opts) => (opts?.again ? redo : { outcome: 'wait', reason: 'handled already' }) });
    let s = await tick(freshLanes(), h.ctx);
    // lane 1 reported ready, the merge went in and GSD refused the close: its session ended, the record holds
    const readyAt = h.at();
    writeLaneStatus(h.root, '1', 'ready', { at: readyAt });
    h.agentOf('1').state = 'done';
    h.mergeStates['1'] = { state: 'needs-owner', readyAt, reason: HELD, mergeSha: 'b'.repeat(40), ...(legacy ? {} : { afterMerge: true }) };
    h.advance(1);
    s = await tick(s, h.ctx);
    assert.deepEqual(h.merges, [], 'a held merge is not asked again at every check');
    // turbo-run resume 1 (F5): its ready record goes, its lane is armed
    requestResume(h.root, '1');
    for (let i = 0; i < 3 + h.ctx.config.max_restarts_without_progress * 2; i++) {
      h.advance(1);
      s = await tick(s, h.ctx);
    }
    assert.deepEqual(h.merges, ['1 again'], 'one redo per resume');
    assert.deepEqual(h.launched.map((l) => l.id), ['s1', 's2'], 'lane 1 is never relaunched');
    assert.deepEqual([s.lanes['1'].halted, s.lanes['1'].forceRelaunch, s.lanes['1'].restarts, s.halted], [undefined, undefined, 0, false]);
    assert.equal(s.lanes['2'].sessionId, 's2');
    const told = h.notes.filter((x) => x.key === 'mergeCloseWaits');
    assert.deepEqual(told.map((x) => x.vars), [{ phase: '1', action: ACTION }]);
    assert.equal(msg('en', 'mergeCloseWaits', told[0].vars).body, `GSD does not mark phase 1 complete yet: ${ACTION} Fix it in the main branch, then run: /turbo-autonomous resume 1. The other phases go on.`);
    assert.ok(h.logs.includes(`phase 1: the merge is in main and waits for the owner: ${redo.reason}`), h.logs.join('\n'));
    assert.deepEqual(h.notes.filter((x) => x.key === 'laneStopped' || x.key === 'laneHalted'), []);
    // the owner fixed it on main and resumes again: the redo merges; the follow-up releases the slot
    redo = { outcome: 'merged', sha: 'c'.repeat(40) };
    requestResume(h.root, '1');
    h.advance(1);
    s = await tick(s, h.ctx);
    h.mergeStates['1'] = { state: 'merged' };
    h.phases[0].complete = true;
    h.advance(1);
    s = await tick(s, h.ctx);
    assert.equal(s.lanes['1'], undefined);
    assert.deepEqual(h.released, [[1, 'merged']]);
    assert.deepEqual(h.launched.map((l) => l.id), ['s1', 's2']);
  });
}

test('after the redo merged, a lane last launched after its ready record (relaunched before the hold) waits for push and CI: no relaunch', async () => {
  const h = lanesHarness({
    phases: [P('1')],
    merge: (lane, hh, opts) => {
      if (!opts?.again) return { outcome: 'wait', reason: 'handled already' };
      // the real redo writes the ready record back as it was (its first time) and records the merge
      writeLaneStatus(hh.root, '1', 'ready', { at: hh.readyAt });
      hh.mergeStates['1'] = { state: 'merged', readyAt: hh.readyAt };
      return { outcome: 'merged', sha: 'c'.repeat(40) };
    },
    followUp: (lane, hh) => hh.ci ?? { outcome: 'wait', reason: 'CI pending' },
  });
  let s = await tick(freshLanes(), h.ctx);
  // the ready record is older than the lane's last launch: 0.11.3 relaunched it before it halted
  h.readyAt = new Date(Date.parse(h.at()) - 60000).toISOString();
  h.agentOf('1').state = 'done';
  h.mergeStates['1'] = { state: 'needs-owner', readyAt: h.readyAt, reason: HELD };
  requestResume(h.root, '1');
  for (let i = 0; i < 3 + h.ctx.config.max_restarts_without_progress * 2; i++) {
    h.advance(1);
    s = await tick(s, h.ctx);
  }
  assert.deepEqual(h.merges, ['1 again']);
  assert.deepEqual(h.launched.map((l) => l.id), ['s1'], 'never relaunched while push and CI run');
  assert.deepEqual([s.lanes['1'].halted, s.halted], [undefined, false]);
  h.ci = { outcome: 'released' };
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.released, [[1, 'merged']]);
});

test('a held merge still merging (a redo a crash cut short, its resume request taken) is redone without a new resume', async () => {
  const h = lanesHarness({
    phases: [P('1')],
    merge: (lane, hh, opts) => {
      if (!opts?.again) return { outcome: 'wait', reason: 'w' };
      hh.mergeStates['1'] = { ...hh.mergeStates['1'], state: 'needs-owner' };
      return { outcome: 'needs-owner', reason: 'phase 1 is merged into main, but GSD does not complete it yet: x; the merge stays', action: 'Gaps found.' };
    },
  });
  let s = await tick(freshLanes(), h.ctx);
  h.agentOf('1').state = 'done';
  h.mergeStates['1'] = { state: 'merging', readyAt: h.at(), afterMerge: true };
  for (let i = 0; i < 4; i++) {
    h.advance(1);
    s = await tick(s, h.ctx);
  }
  assert.deepEqual(h.merges, ['1 again']);
  assert.deepEqual(h.launched.map((l) => l.id), ['s1']);
  assert.equal(h.notes.filter((x) => x.key === 'mergeCloseWaits').length, 1);
});

test('a held merge whose redo finds the lane\'s head no longer in main relaunches the lane as before; a new ready record merges as usual', async () => {
  const h = lanesHarness({ phases: [P('1')], merge: (lane, hh, opts) => (opts?.again ? { outcome: 'relaunch', reason: 'the lane\'s head is not in main' } : { outcome: 'wait', reason: 'w' }) });
  let s = await tick(freshLanes(), h.ctx);
  const readyAt = h.at();
  writeLaneStatus(h.root, '1', 'ready', { at: readyAt });
  h.agentOf('1').state = 'done';
  h.mergeStates['1'] = { state: 'needs-owner', readyAt, reason: HELD, afterMerge: true };
  requestResume(h.root, '1');
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.merges, ['1 again']);
  assert.deepEqual(h.launched.map((l) => l.id), ['s1', 's2'], 'relaunched');
  // a lane (the owner's attended sitting) that reports a new ready record is merged as usual, the hold aside
  h.mergeStates['1'] = { state: 'needs-owner', readyAt, reason: HELD, afterMerge: true };
  h.agentOf('1').state = 'done';
  h.advance(1);
  writeLaneStatus(h.root, '1', 'ready', { at: h.at() });
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.merges, ['1 again', '1']);
});

// A live run's reader, 2026-12-24: run/p<N>-merge.json of a merged phase says released for ever. A new milestone that
// counts its phases from 1 again (or a phase opened again in ROADMAP.md) met it: the lane just opened read as merged, «done»
// went to the owner without a session, its slot kept the job, and the next check took the next slot.
for (const left of ['released', 'held after the merge, closed by hand']) {
  test(`a phase whose number was merged once before starts anew (${left}): what is left of the old one is set aside, one slot is used`, async () => {
    const h = lanesHarness({ phases: [P('1')], merge: () => ({ outcome: 'wait', reason: 'w' }) });
    h.ctx.deps.mergeState = mergeState;
    const run = (name) => path.join(h.root, '.planning', 'turbo', 'run', name);
    fs.mkdirSync(run('build-p1'), { recursive: true });
    fs.writeFileSync(run('build-p1/tests.log'), 'old');
    const old = left === 'released' ? { state: 'released' } : { state: 'needs-owner', afterMerge: true, reason: HELD };
    fs.writeFileSync(run('p1-merge.json'), JSON.stringify({ v: 1, phase: '1', completed: true, readyAt: '2025-12-01T00:00:00.000Z', at: '2025-12-01T01:00:00.000Z', ...old }));
    fs.writeFileSync(run('build-p1.json'), '{}');
    fs.writeFileSync(run('phase-p1.json'), JSON.stringify({ phase: '1', done: STEPS }));
    let s = await tick(freshLanes(), h.ctx);
    for (let i = 0; i < 4; i++) {
      h.advance(1);
      s = await tick(s, h.ctx);
    }
    assert.deepEqual([h.launched.length, h.notes.map((x) => x.key), h.prepared.length], [1, [], 1], h.logs.join('\n'));
    assert.deepEqual([s.lanes['1'].sessionId, h.slots.map((x) => x.job?.state ?? null)], ['s1', ['active', null, null]]);
    assert.equal(nextStep(readProgress(h.root, '1')), 'freshness', 'the old steps are not this phase\'s');
    assert.deepEqual(['p1-merge.json', 'build-p1.json', 'phase-p1.json', 'build-p1'].filter((n) => fs.existsSync(run(n))), []);
    const [aside] = fs.readdirSync(run('old'));
    assert.deepEqual(fs.readdirSync(run(`old/${aside}`)).sort(), ['build-p1', 'build-p1.json', 'p1-merge.json', 'phase-p1.json'], 'nothing is deleted');
  });
}

// The same number, the answers: the old phase's plans made the same question ids, and a stop at the new phase's checkpoint got
// what the owner had said to another question. What was asked or answered since the old phase was merged is the new one's.
test('a phase whose number was merged once before takes no answer of the old one; what was asked and answered ahead for it stays', async () => {
  const h = lanesHarness({ phases: [P('1')], merge: () => ({ outcome: 'wait', reason: 'w' }) });
  h.ctx.deps.mergeState = mergeState;
  const run = path.join(h.root, '.planning', 'turbo', 'run');
  fs.mkdirSync(run, { recursive: true });
  const [before, merged, after] = ['2025-12-01T00:00:00.000Z', '2025-12-01T01:00:00.000Z', '2025-12-20T00:00:00.000Z'];
  fs.writeFileSync(path.join(run, 'p1-merge.json'), JSON.stringify({ v: 1, phase: '1', completed: true, state: 'released', at: merged }));
  const q = (id, askedAt) => ({ id, phase: '1', kind: 'decision', question: `Question ${id}?`, context: '', options: [{ label: 'A', description: '' }, { label: 'B', description: '' }], state: 'answered', source: 'plan', rev: 1, askedAt });
  const a = (id, at) => ({ id, option: 1, answer: 'A', label: 'A', by: 'session', at, rev: 1 });
  writeQuestions(h.root, '1', [q('01-01-t1', before), q('01-02-t1', after)]);
  writeAnswers(h.root, '1', [a('01-01-t1', before), a('01-02-t1', after)]);
  const kept = path.join(run, 'p1-owner-answers.md');
  fs.writeFileSync(kept, 'the old prep');
  fs.utimesSync(kept, new Date(before), new Date(before));
  await tick(freshLanes(), h.ctx);
  assert.equal(h.launched.length, 1);
  const answers = readAnswers(h.root, '1');
  assert.deepEqual(['01-01-t1', '01-02-t1'].map((id) => liveAnswer(answers, id)?.answer ?? null), [null, 'A']);
  assert.equal(answers.length, 2, 'kept in the file');
  assert.deepEqual(readQuestions(h.root, '1').map((x) => x.id), ['01-02-t1']);
  assert.equal(fs.existsSync(kept), false);
  assert.ok(h.logs.some((l) => l.startsWith('phase 1: 1 answer(s) to the questions of the phase that had this number no longer count')), h.logs.join('\n'));
});

test('a slot an earlier run took for a phase whose number was merged before (no lane names it): the start resumes the phase there, not its old end', async () => {
  const h = lanesHarness({ phases: [P('1')], merge: () => ({ outcome: 'wait', reason: 'w' }) });
  h.ctx.deps.mergeState = mergeState;
  const file = path.join(h.root, '.planning', 'turbo', 'run', 'p1-merge.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const put = (at) => fs.writeFileSync(file, JSON.stringify({ v: 1, phase: '1', state: 'released', at }));
  h.slots[0].job = { kind: 'phase', phase: '1', branch: 'turbo/p1', state: 'active', startedAt: h.at() };
  put('2025-12-01T01:00:00.000Z');
  const lanes = resumableLanes(freshLanes(), null, h.ctx);
  const s = await tick({ ...freshLanes(), lanes }, h.ctx);
  assert.deepEqual([h.launched.length, h.notes, s.lanes['1']?.sessionId], [1, [], 's1'], h.logs.join('\n'));
  // merged from this very slot while no supervisor ran: its end is its own
  const m = lanesHarness({ phases: [P('1', [], true)], merge: () => ({ outcome: 'wait', reason: 'w' }) });
  m.ctx.deps.mergeState = () => ({ state: 'released', at: new Date(Date.parse(m.at()) + 60000).toISOString() });
  m.slots[0].job = { kind: 'phase', phase: '1', branch: 'turbo/p1', state: 'active', startedAt: m.at() };
  await tick({ ...freshLanes(), lanes: resumableLanes(freshLanes(), null, m.ctx) }, m.ctx);
  assert.deepEqual([m.launched.length, m.notes[0]?.key], [0, 'phaseDone']);
});

// The same reader: turbo-run stop, start --only 2 (phase 1 half done, its slot kept, its lane no longer recorded), and once
// that run had finished a plain start: the slots were not looked through after a finished run, so phase 1 began anew in
// another slot, from the main branch, with its steps recorded as done.
test('a start after a finished run of other phases takes up the half-done phase in the slot that holds it', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2')], lanes: annotated({ 1: A('a/**'), 2: A('b/**') }) });
  h.phases = [h.phases[0]];
  let s = await tick(freshLanes(), h.ctx);
  h.phases = [P('1'), P('2')];
  h.agents = []; // turbo-run stop
  const only = { from: '2', to: '2' };
  s = { ...freshLanes(), range: only, lanes: resumableLanes(s, only, h.ctx) };
  assert.deepEqual(s.lanes, {});
  s = await tick(s, h.ctx);
  assert.deepEqual([Object.keys(s.lanes), s.lanes['2'].slot], [['2'], 2]);
  h.phases[1].complete = true;
  writeLaneStatus(h.root, '2', 'done', { at: h.at() });
  h.agents = [];
  s = await tick(s, h.ctx);
  assert.deepEqual([s.finished, s.lanes], [true, {}], h.logs.join('\n'));
  // turbo-run start: the whole milestone
  const lanes = resumableLanes(s, null, h.ctx);
  assert.deepEqual([lanes['1']?.slot, lanes['1']?.launch], [1, 'resume'], h.logs.join('\n'));
  s = await tick({ ...freshLanes(), lanes }, h.ctx);
  assert.deepEqual([h.launched.at(-1).cwd, h.launched.at(-1).prompt.startsWith('Resume phase 1.')], [h.slots[0].path, true]);
  assert.deepEqual(h.prepared.map((p) => [p[0], p[2]]), [[1, '1'], [2, '2']], 'no other slot is prepared for it');
});

// The same reader: a slot left with uncommitted files by a job that died is no free slot, so nothing ever tried to prepare
// it, its refusal never came, and with no other slot the run stood still without a word (100 hours in the trial).
test('a slot no job can use is told to the owner once while a phase waits for a slot, and named in the state until it is usable again', async () => {
  const h = lanesHarness({ phases: [P('1')], slots: 1, maxLanes: 1 });
  h.bad[1] = { state: 'dirty', dirty: ['?? src/half.js'] };
  let s = await tick(freshLanes(), h.ctx);
  const why = `slot 1 has changes no finished job explains (?? src/half.js): nothing was changed; look at ${h.slots[0].path}`;
  assert.deepEqual(h.notes, [{ key: 'slotRefused', vars: { k: 1, why, minutes: 10 } }]);
  assert.equal(s.slotRefused[1].why, why, 'what turbo-run wait and status say');
  for (let i = 0; i < 5; i++) {
    h.advance(30);
    s = await tick(s, h.ctx);
  }
  assert.equal(h.notes.length, 1, 'once');
  assert.deepEqual(s.next, { phase: '1', why: 'slots', waitsFor: [] });
  // the owner cleaned it: the very next check uses it
  delete h.bad[1];
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([Object.keys(s.lanes), s.slotRefused?.[1]], [['1'], undefined]);
  // one git cannot read, and one that is not there
  const b = lanesHarness({ phases: [P('1')], slots: 3, maxLanes: 2 });
  b.bad[3] = { state: 'foreign' };
  b.bad[1] = { state: 'broken', why: 'git status failed: bad config line 1' };
  b.bad[2] = { state: 'missing' };
  await tick(freshLanes(), b.ctx);
  assert.deepEqual(b.notes.map((x) => [x.vars.k, x.vars.why]), [
    [1, `slot 1 cannot be read (git status failed: bad config line 1): nothing was changed; look at ${b.slots[0].path}`],
    [2, `slot 2 does not exist (${b.slots[1].path}): turbo-run lanes setup`],
  ]);
});

test('max_lanes 1 and a run of phase 2 alone while the only slot holds the half-done phase 1: the owner is told what holds it', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2')], slots: 1, maxLanes: 1 });
  h.slots[0].job = { kind: 'phase', phase: '1', branch: 'turbo/p1', state: 'active' };
  const range = { from: '2', to: '2' };
  let s = await tick({ ...freshLanes(), range, lanes: resumableLanes(freshLanes(), range, h.ctx) }, h.ctx);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.notes.map((x) => [x.key, x.vars.why]), [['slotRefused', 'slot 1 holds phase 1 on turbo/p1, which this run does not go on with: its work stays there until a start that includes it (turbo-run stop, then turbo-run start --all)']]);
  // a slot whose lane runs is no such slot
  const two = lanesHarness({ phases: [P('1'), P('2')], slots: 1, maxLanes: 2, lanes: annotated({ 1: A('a/**'), 2: A('b/**') }) });
  s = await tick(freshLanes(), two.ctx);
  s = await tick(s, two.ctx);
  assert.deepEqual([Object.keys(s.lanes), two.notes, s.next.why], [['1'], [], 'slots']);
});

test('a loop between phases is named in the log while other lanes still run, and the run\'s end names the loop alone, not what waits behind it', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2', ['3']), P('3', ['2']), P('4', ['3'])] });
  let s = await tick(freshLanes(), h.ctx);
  s = await tick(s, h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1']);
  const said = h.logs.filter((l) => /wait on each other in a loop/.test(l));
  assert.equal(said.length, 1, h.logs.join('\n'));
  assert.match(said[0], /^phases 2, 3 wait on each other in a loop/);
  assert.deepEqual(h.notes, []);
  h.phases[0].complete = true;
  h.agentOf('1').state = 'done';
  writeLaneStatus(h.root, '1', 'done', { at: h.at() });
  s = await tick(s, h.ctx);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.notes.filter((x) => x.key === 'noReadyPhase').map((x) => x.vars), [{ phases: '2, 3' }]);
});

test('a build that ends at each start is stopped with the error of its log, not only as «no progress»', async () => {
  const h = lanesHarness({ phases: [P('1')] });
  const live = new Set();
  let pid = 4242;
  h.ctx.deps.build = {
    pathFor: () => ({ build: true, why: '' }), running: () => null, alive: (l) => live.has(l.pid), stop: () => {},
    launch: () => ({ pid: ++pid }), started: () => true, lastError: (phase) => `Error: phase ${phase}: findingsPath is required`,
  };
  let s = await tick(freshLanes(), h.ctx);
  for (let i = 0; i < 6 && !s.lanes['1'].halted; i++) {
    h.advance(1);
    s = await tick(s, h.ctx);
  }
  assert.deepEqual([s.lanes['1'].halted.why, s.lanes['1'].halted.error], ['noProgress', 'Error: phase 1: findingsPath is required']);
  assert.equal(h.notes.find((x) => x.key === 'laneStopped').vars.error, 'Error: phase 1: findingsPath is required');
});

// v0.13.2 (journal of a live run): a session had the main folder on a branch of its own when the next phase came due
test('the main folder on another branch than the run\'s: nothing new starts, told once with both branches; back on it, the phase starts', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2')], slots: 2, maxLanes: 1, merge: () => ({ outcome: 'merged', sha: 'a'.repeat(40) }) });
  let on = 'main';
  h.ctx.deps.slots.branches = () => ({ on, jobs: h.slots.some((x) => x.job?.state === 'active') ? 'main' : null });
  let s = await tick(freshLanes(), h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1']);
  on = 'fix/x';
  h.phases[0].complete = true;
  h.release(1, 'merged');
  s.lanes = {};
  for (let i = 0; i < 3; i++) { h.advance(1); s = await tick(s, h.ctx); }
  assert.deepEqual(Object.keys(s.lanes), []);
  assert.equal(s.finished, false, 'a phase that waits is no end of the run');
  assert.deepEqual(h.notes.filter((x) => x.key === 'startWaits').map((x) => x.vars), [{ phase: '2', on: 'fix/x', want: 'main' }]);
  assert.equal(nextLine(s.next), 'phase 2 waits for the main folder: it is on fix/x, this run works on main');
  on = 'main';
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['2']);
  assert.equal(h.notes.filter((x) => x.key === 'startWaits').length, 1);
});

// v0.13.2 (found where the areas of the release met): the notice said that turbo starts the phase once the folder is back,
// and in the same check the run halted, for its only lane was stopped: back on the branch nothing started.
test('the only lane is stopped while the main folder is on another branch: the run waits for the folder and starts the next phase once it is back', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2')], slots: 2, maxLanes: 2, lanes: annotated({ 1: A('a/**'), 2: A('b/**') }) });
  let on = 'main';
  h.ctx.deps.slots.branches = () => ({ on, jobs: 'main' });
  h.phases = [h.phases[0]];
  let s = await tick(freshLanes(), h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1']);
  h.phases = [P('1'), P('2')];
  s.lanes['1'].halted = { why: 'failed', at: h.at() };
  on = 'fix/x';
  for (let i = 0; i < 3; i++) { h.advance(1); s = await tick(s, h.ctx); }
  assert.deepEqual([s.halted, Object.keys(s.lanes), s.next.why], [false, ['1'], 'branch'], h.logs.join('\n'));
  assert.equal(h.notes.filter((x) => x.key === 'startWaits').length, 1, 'told once');
  on = 'main';
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([s.halted, Object.keys(s.lanes)], [false, ['1', '2']]);
  // with nothing left that could start the run halts as before
  s.lanes['2'].halted = { why: 'failed', at: h.at() };
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(s.halted, true);
});
