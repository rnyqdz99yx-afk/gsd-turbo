import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { A, P, annotated, freshLanes, lanesHarness } from './helpers/lanes.mjs';
import { resumableLanes, sweepLeftoverTmp, tick } from '../lib/supervisor.mjs';
import { ownerAnswersFile, ownerQuestionsFile, readJobStatus, readLaneStatus, takeOwnerAnswers, writeJobStatus, writeLaneStatus } from '../lib/run-status.mjs';
import { jobPrompts, pendingJobs } from '../lib/prep.mjs';
import { ownerAnswersRule } from '../lib/lane-prompt.mjs';
import { acquireGate, heldGates } from '../lib/gate-locks.mjs';
import { COMMANDS_ENDED, inboxWakePrompt, stallWakePrompt } from '../lib/wake.mjs';
import { msg } from '../lib/messages.mjs';
import { requestResume } from '../lib/attend.mjs';
import { parkPhase, unparkPhase } from '../lib/park.mjs';
import { writeLimitReset } from '../lib/limit-reset.mjs';
import { LIMIT_NOTE_RESUME_TEXT, LIMIT_RESUME_TEXT } from '../lib/headless.mjs';

// L2's fake: each call takes the next outcome; merged marks the phase complete in main and records the merge state,
// as L2 does; the slot stays held until mergeFollowUp releases it (reconcile R5). An empty list is L2's wait for a
// ready record it already decided.
function mergeFrom(outcomes) {
  return (lane, h) => {
    const r = outcomes.shift() ?? { outcome: 'wait', reason: 'already decided' };
    if (r.outcome === 'merged') {
      h.phases.find((p) => p.number === lane.phase).complete = true;
      h.mergeStates[lane.phase] = { state: 'merged' };
    }
    return r;
  };
}

test('a ready lane goes to L2\'s merge only once its turn ended; wait, reintegrate, needs-owner, merged, then the follow-up: ci-red, needs-owner, wait, released (spec §7.2; reconcile R5)', async () => {
  const follow = [{ outcome: 'ci-red', sha: 'b'.repeat(40) }, { outcome: 'needs-owner', reason: 'CI timed out' }, { outcome: 'needs-owner', reason: 'CI timed out' }, { outcome: 'wait' }, { outcome: 'released' }];
  const h = lanesHarness({
    phases: [P('1')],
    followUp: () => follow.shift(),
    merge: mergeFrom([
      { outcome: 'wait', reason: 'main is dirty' },
      { outcome: 'wait', reason: 'main is dirty' },
      { outcome: 'reintegrate', reason: 'main moved' },
      { outcome: 'needs-owner', reason: 'phase 1 cannot catch up with main' },
      { outcome: 'needs-owner', reason: 'phase 1 cannot catch up with main' },
      { outcome: 'merged' },
    ]),
  });
  let s = await tick(freshLanes(), h.ctx);
  writeLaneStatus(h.root, '1', 'ready', { at: h.at() });
  s = await tick(s, h.ctx);
  assert.deepEqual(h.merges, [], 'the session still works: its last words may be on their way');
  h.agentOf('1').state = 'blocked';
  s = await tick(s, h.ctx);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.merges, ['1', '1']);
  assert.equal(h.logs.filter((l) => l === 'phase 1: merge waits: main is dirty').length, 1);
  h.advance(1);
  s = await tick(s, h.ctx);
  // reconcile R5: reintegrate carries no prompt; L1 wakes the lane with its inbox wake prompt
  assert.deepEqual(h.resumed.map((r) => [r.id, r.prompt, r.cwd]), [['s1', inboxWakePrompt({ phase: '1', turboRun: 'node x', kind: 'reintegrate' }), h.slots[0].path]]);
  assert.equal(s.lanes['1'].launchedAt, h.at(), 'its ready record is older than the wake now');
  h.advance(1);
  writeLaneStatus(h.root, '1', 'ready', { at: h.at() });
  s = await tick(s, h.ctx);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.notes.filter((x) => x.key === 'laneNeedsOwner').map((x) => x.vars), [{ phase: '1', reason: 'phase 1 cannot catch up with main' }]);
  s = await tick(s, h.ctx);
  // merged: main has it, but the slot is held and the lane entry stays until the follow-up releases it
  assert.ok(s.lanes['1']);
  assert.equal(h.slots[0].job.state, 'active');
  assert.deepEqual(h.notes.map((x) => x.key), ['laneNeedsOwner']);
  assert.equal(s.finished, false);
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.at(-1).prompt, inboxWakePrompt({ phase: '1', turboRun: 'node x', kind: 'ci-red' }), 'ci-red wakes the lane to read its inbox');
  h.agentOf('1').state = 'working';
  h.advance(1);
  s = await tick(s, h.ctx);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.notes.filter((x) => x.key === 'laneNeedsOwner').map((x) => x.vars.reason), ['phase 1 cannot catch up with main', 'CI timed out'], 'a follow-up needs-owner is told once');
  s = await tick(s, h.ctx);
  assert.ok(s.lanes['1'], 'wait: nothing happens');
  s = await tick(s, h.ctx);
  assert.deepEqual(s.lanes, {});
  assert.deepEqual(h.removed, ['s1']);
  assert.deepEqual(h.released, [[1, 'merged']]);
  assert.deepEqual(h.notes.map((x) => x.key), ['laneNeedsOwner', 'laneNeedsOwner', 'phaseDone', 'milestoneDone']);
  assert.equal(s.finished, true);
});

// #52 (v0.11.26): Claude Code 2.1.333 listed a session whose turn had ended as state "working", status "idle". Its lane
// had recorded ready and was never merged, and no line said why.
test('#52: a ready lane whose session is listed working with an idle status goes to the merge; one still busy waits, and a long wait is said once', async () => {
  const h = lanesHarness({ phases: [P('1')], merge: mergeFrom([{ outcome: 'wait', reason: 'main is dirty' }]) });
  let s = await tick(freshLanes(), h.ctx);
  writeLaneStatus(h.root, '1', 'ready', { at: h.at() });
  Object.assign(h.agentOf('1'), { state: 'working', status: 'busy', pid: 4242 });
  const waits = () => h.logs.filter((l) => l.startsWith('phase 1 recorded ready '));
  h.advance(9);
  s = await tick(s, h.ctx);
  assert.deepEqual([h.merges, waits()], [[], []], 'a busy session may still be writing its last words');
  h.advance(2);
  s = await tick(s, h.ctx);
  h.advance(5);
  s = await tick(s, h.ctx);
  assert.deepEqual(waits(), ['phase 1 recorded ready 11 min ago and its session s1 is still listed as "working, status busy": turbo takes its work once that turn ends (claude stop s1 ends it)']);
  assert.deepEqual(h.merges, []);
  h.agentOf('1').status = 'idle';
  s = await tick(s, h.ctx);
  assert.deepEqual(h.merges, ['1'], 'an idle status under the state working is a finished turn');
  assert.deepEqual([h.removed, h.launched.length], [[], 1], 'the session still exists: not removed, nothing started beside it');
  assert.ok(s.lanes['1']);
});

test('without L2\'s merge a ready lane waits, logged once (D14)', async () => {
  const h = lanesHarness({ phases: [P('1')] });
  let s = await tick(freshLanes(), h.ctx);
  writeLaneStatus(h.root, '1', 'ready', { at: h.at() });
  h.agentOf('1').state = 'blocked';
  s = await tick(s, h.ctx);
  s = await tick(s, h.ctx);
  assert.equal(h.logs.filter((l) => l.startsWith('phase 1 is ready, but this turbo has no merge')).length, 1);
  assert.ok(s.lanes['1']);
  assert.equal(s.finished, false);
});

test('prep and annotate jobs take the slots the phases leave, at most max_prep; finished, failed and refused jobs (spec §6.1, D6, D9)', async () => {
  const outcomes = { annotate: [{ outcome: 'merged' }], 'prep-3': [{ outcome: 'wait', reason: 'main is busy' }, { outcome: 'wait', reason: 'main is busy' }, { outcome: 'failed', reason: 'it touched src/x.ts' }] };
  const h = lanesHarness({
    phases: [P('1'), P('2'), P('3')],
    jobs: (options, hh) => {
      hh.jobOptions = options;
      return hh.jobList;
    },
    finish: (lane, hh) => {
      const r = outcomes[lane.key].shift();
      if (r.outcome === 'merged' || r.outcome === 'failed') hh.release(lane.slot, r.outcome);
      return r;
    },
  });
  h.jobList = [{ kind: 'annotate', phase: null }, { kind: 'prep', phase: '1' }, { kind: 'prep', phase: '2' }, { kind: 'prep', phase: '3' }];
  h.ctx.config.max_prep = 1;
  let s = await tick(freshLanes(), h.ctx);
  // no annotation: one phase lane; one job (max_prep 1) in the slots left
  assert.deepEqual(Object.keys(s.lanes), ['1', 'annotate']);
  assert.deepEqual([s.lanes.annotate.slot, s.lanes.annotate.branch, s.lanes.annotate.phase], [2, 'turbo/annotate', null]);
  assert.deepEqual(h.launched.map((l) => [l.prompt, l.systemPrompt.startsWith('job ') ? l.systemPrompt : 'phase']), [['Run the turbo-phase skill with arguments: 1', 'phase'], ['Run annotate', 'job annotate']]);
  // annotate is merged by L3; the next job starts in its slot
  writeLaneStatus(h.root, 'annotate', 'annotated', { at: h.at() });
  h.agentOf('annotate').state = 'blocked';
  h.jobList = h.jobList.slice(1);
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1', 'prep-2'], 'prep of a phase that has a lane (prep-1) is never started');
  assert.ok(h.logs.includes('lane annotate merged'));
  // the prep session fails: its slot is released as failed and the job is not proposed again this run
  h.agentOf('prep-2').state = 'failed';
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1', 'prep-3']);
  assert.equal(s.jobsFailed['prep-2'].why, 'failed');
  // reconcile R7: pendingJobs gets { root, config, lanes, range, mode, failed }
  assert.deepEqual([h.jobOptions.root, h.jobOptions.mode, h.jobOptions.range, h.jobOptions.failed, Object.keys(h.jobOptions.lanes)], [h.root, 'full', null, ['prep-2'], ['1', 'prep-3']]);
  assert.deepEqual(h.released, [[2, 'merged'], [2, 'failed']]);
  // L3 refuses the merge of prep-3 (it touched code): failed with L3's reason; a wait is logged once
  writeLaneStatus(h.root, '3', 'prepped', { at: h.at() });
  h.agentOf('prep-3').state = 'blocked';
  s = await tick(s, h.ctx);
  s = await tick(s, h.ctx);
  assert.equal(h.logs.filter((l) => l === 'lane prep-3 waits: main is busy').length, 1);
  s = await tick(s, h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1']);
  assert.equal(s.jobsFailed['prep-3'].why, 'it touched src/x.ts');
  assert.deepEqual(h.notes, [], 'jobs never notify the owner on their own end');
});

// Journal 2026-12-14 13:10Z: three preps stopped at discuss on purpose (product decisions only the owner takes) and the
// log said `lane prep-NN failed (failed); slot N released, the job is not queued again`, the line of a crash.
test('a prep that recorded owner-needed: once its turn ended, its slot is released (failed for L0: #40 keeps its branch aside), no jobsFailed, its record kept, its own log line, no notification', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2', ['1'])], jobs: (options, hh) => hh.jobList });
  h.jobList = [{ kind: 'prep', phase: '2' }];
  let s = await tick(freshLanes(), h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1', 'prep-2']);
  const slot = s.lanes['prep-2'].slot;
  h.jobList = [];
  fs.mkdirSync(path.dirname(ownerQuestionsFile(h.root, '2')), { recursive: true });
  fs.writeFileSync(ownerQuestionsFile(h.root, '2'), 'D-04: who sees the notes?\n');
  h.advance(1);
  writeJobStatus(h.root, { kind: 'prep', phase: '2' }, 'owner-needed', { reason: 'D-04  needs\nthe owner', at: h.at() });
  s = await tick(s, h.ctx);
  assert.ok(s.lanes['prep-2'], 'its session still works: its last words may be on their way');
  h.agentOf('prep-2').state = 'blocked';
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1']);
  assert.deepEqual([s.jobsFailed, h.released, h.notes], [undefined, [[slot, 'failed']], []]);
  assert.equal(readJobStatus(h.root, { kind: 'prep', phase: '2' }).status, 'owner-needed', 'not rewritten as failed');
  assert.ok(h.logs.includes(`lane prep-2 stopped for the owner (owner-needed: D-04 needs the owner); questions: .planning/turbo/run/p2-owner-questions.md; slot ${slot} released; its prep waits for the owner's answers (turbo-run prep-answer 2 --file <answers> --by session), and without them the phase's own lane asks the owner`), h.logs.join('\n'));
  assert.ok(!h.logs.some((l) => /prep-2 failed/.test(l)), h.logs.join('\n'));
});

// The owner's answers to a stopped prep's questions (turbo-run prep-answer): one new prep, prepared from main in a free
// slot and never resumed, whose session is told of them; stopped again, it waits for new ones. The real job module.
test('a prep that stopped for the owner runs again, once, when the owner\'s answers are in: a fresh session in a slot prepared anew; stopped again it waits', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2', ['1'])], jobs: (options, hh) => pendingJobs(options, hh.phases) });
  h.ctx.deps.jobPrompts = jobPrompts;
  const stopFor = async (s, questions) => {
    fs.mkdirSync(path.dirname(ownerQuestionsFile(h.root, '2')), { recursive: true });
    fs.writeFileSync(ownerQuestionsFile(h.root, '2'), questions);
    h.advance(1);
    writeJobStatus(h.root, { kind: 'prep', phase: '2' }, 'owner-needed', { reason: 'the owner decides', at: h.at() });
    h.agentOf('prep-2').state = 'blocked';
    h.advance(1);
    return tick(s, h.ctx);
  };
  const preps = () => h.launched.filter((l) => l.name.endsWith('prep-2'));
  let s = await tick(freshLanes(), h.ctx);
  assert.equal(preps().length, 1);
  s = await stopFor(s, 'D-04: who sees the notes?\n');
  for (let i = 0; i < 3; i++) {
    h.advance(5);
    s = await tick(s, h.ctx);
  }
  assert.deepEqual([Object.keys(s.lanes), preps().length], [['1'], 1], 'no answers: as before');

  takeOwnerAnswers(h.root, '2', { text: 'D-04: everybody', by: 'session', now: new Date(h.at()) });
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1', 'prep-2']);
  assert.equal(preps().length, 2, h.logs.join('\n'));
  assert.deepEqual(h.prepared.filter((x) => x[1] === 'prep').length, 2, 'its slot prepared from main once more');
  const [first, again] = preps();
  assert.equal(again.prompt, first.prompt, 'a fresh prep, never --resume');
  const rule = ownerAnswersRule('2', ownerAnswersFile(h.root, '2').replace(/\\/g, '/'));
  assert.deepEqual([first, again].map((l) => l.systemPrompt.includes(rule)), [false, true]);
  assert.equal(readJobStatus(h.root, { kind: 'prep', phase: '2' }).answers, undefined, 'this set of answers is spent');
  s = await tick(s, h.ctx);
  assert.equal(h.released.length, 1, 'the new lane is not taken for the stopped one');

  s = await stopFor(s, 'D-09: for how long?\n');
  for (let i = 0; i < 3; i++) {
    h.advance(5);
    s = await tick(s, h.ctx);
  }
  assert.deepEqual([Object.keys(s.lanes), preps().length, h.released.length, s.jobsFailed], [['1'], 2, 2, undefined], 'stopped again: it waits');
  takeOwnerAnswers(h.root, '2', { text: 'D-09: a week', by: 'session', now: new Date(h.at()) });
  s = await tick(s, h.ctx);
  assert.equal(preps().length, 3, 'new answers, one more prep');
});

test('answers that came before the stopped prep\'s slot was released: the slot is released all the same, then the prep starts anew; a restarted supervisor that finds the stopped prep in its slot does the same', async () => {
  for (const restarted of [false, true]) {
    const h = lanesHarness({ phases: [P('1'), P('2', ['1'])], jobs: (options, hh) => pendingJobs(options, hh.phases) });
    h.ctx.deps.jobPrompts = jobPrompts;
    let s = await tick(freshLanes(), h.ctx);
    h.advance(1);
    writeJobStatus(h.root, { kind: 'prep', phase: '2' }, 'owner-needed', { reason: 'the owner decides', at: h.at() });
    takeOwnerAnswers(h.root, '2', { text: 'everybody', by: 'session', now: new Date(h.at()) });
    h.agentOf('prep-2').state = 'blocked';
    // the supervisor's state lost: the lane comes back from its slot's record alone, with no launch time
    if (restarted) s = { ...freshLanes(), lanes: resumableLanes({ finished: false, lanes: { 1: s.lanes['1'] } }, null, h.ctx) };
    h.advance(1);
    s = await tick(s, h.ctx);
    const preps = h.launched.filter((l) => l.name.endsWith('prep-2'));
    assert.equal(preps.length, 2, `restarted ${restarted}\n${h.logs.join('\n')}`);
    assert.deepEqual(h.released, [[2, 'failed']]);
    assert.equal(preps[1].prompt, 'Run the turbo-prep skill with arguments: 2', 'never resumed in the stopped prep\'s slot');
    assert.equal(s.lanes['prep-2'].sessionId, preps[1].id);
    assert.deepEqual(h.removed, [preps[0].id], 'the stopped session went first, never taken up by the new lane');
    assert.ok(h.logs.some((l) => l.startsWith('lane prep-2 stopped for the owner') && l.endsWith('the owner\'s answers are in, so its prep starts again from the main branch')), h.logs.join('\n'));
  }
});

// #73 (a live run): a parked phase without a folder got a prep lane, at the start of the run and again at the next one.
// The real job module and the real parked.json; h.start: what a starting supervisor does with the state of the last one.
function prepHarness(phases, config = {}) {
  const h = lanesHarness({ phases, jobs: (options, hh) => pendingJobs({ ...options, runStartedAt: hh.startedAt }, hh.phases) });
  Object.assign(h.ctx.config, config);
  h.start = (prev = null) => {
    h.advance(1);
    h.startedAt = h.at();
    return tick({ ...freshLanes(), takeover: true, lanes: resumableLanes(prev, null, h.ctx) }, h.ctx);
  };
  h.preps = () => h.launched.filter((l) => l.name.includes('prep-')).map((l) => l.prompt);
  return h;
}

test('#73: a parked phase gets no prep lane: the place in prep.lookahead goes to the next phase that needs one; park --undo brings it back', async () => {
  const h = prepHarness([P('1'), P('2', ['1']), P('3', ['1'])]);
  parkPhase(h.root, '2', { by: 'session', now: new Date(h.at()) });
  let s = await h.start();
  assert.deepEqual(Object.keys(s.lanes), ['1', 'prep-3'], h.logs.join('\n'));
  s = await tick(s, h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1', 'prep-3']);
  unparkPhase(h.root, '2');
  s = await tick(s, h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1', 'prep-3', 'prep-2']);
});

test('#73: a phase parked while its prep runs: that session goes on, also under a new supervisor; one that has ended is not resumed by a new start, its slot is free again, and after park --undo the phase is prepared anew', async () => {
  const h = prepHarness([P('1'), P('2', ['1'])]);
  let s = await h.start();
  const first = s.lanes['prep-2'];
  assert.deepEqual(h.preps(), ['Run prep 2']);
  h.advance(1);
  parkPhase(h.root, '2', { by: 'session', now: new Date(h.at()) });
  s = await tick(s, h.ctx);
  assert.equal(s.lanes['prep-2'].sessionId, first.sessionId, 'the same run: it goes on');
  // the supervisor crashed, the session did not
  s = await h.start(s);
  assert.deepEqual([s.lanes['prep-2'].sessionId, h.preps().length, h.released], [first.sessionId, 1, []], h.logs.join('\n'));
  // turbo-run stop ends the session too
  h.agentOf('prep-2').state = 'stopped';
  s = await h.start(s);
  assert.deepEqual([Object.keys(s.lanes), h.preps().length, h.released, h.removed], [['1'], 1, [[first.slot, 'failed']], [first.sessionId]], h.logs.join('\n'));
  assert.ok(h.logs.includes(`lane prep-2: phase 2 is parked and no session prepares it any more: its prep is not taken up again; slot ${first.slot} released (take the phase back: turbo-run park 2 --undo)`), h.logs.join('\n'));
  assert.equal(s.jobsFailed, undefined, 'no failure');
  s = await tick(s, h.ctx);
  assert.deepEqual([Object.keys(s.lanes), h.notes], [['1'], []]);
  unparkPhase(h.root, '2');
  s = await tick(s, h.ctx);
  assert.deepEqual([Object.keys(s.lanes), h.preps()], [['1', 'prep-2'], ['Run prep 2', 'Run prep 2']]);
});

test('#73: what a parked phase\'s prep has recorded is taken in by a new start as ever: prepped is merged, failed is a failure', async () => {
  for (const [status, released, failed] of [['prepped', 'merged', []], ['failed', 'failed', ['prep-2']]]) {
    const h = prepHarness([P('1'), P('2', ['1'])]);
    h.ctx.deps.finishJob = async (ctx, lane) => { h.release(lane.slot, 'merged'); return { outcome: 'merged' }; };
    let s = await h.start();
    const { slot } = s.lanes['prep-2'];
    h.advance(1);
    writeJobStatus(h.root, { kind: 'prep', phase: '2' }, status, { reason: 'x', at: h.at() });
    parkPhase(h.root, '2', { by: 'session', now: new Date(h.at()) });
    h.agentOf('prep-2').state = 'stopped';
    s = await h.start(s);
    assert.deepEqual([Object.keys(s.lanes), h.released, Object.keys(s.jobsFailed ?? {}), h.preps().length], [['1'], [[slot, released]], failed, 1], `${status}\n${h.logs.join('\n')}`);
  }
});

test('#73: a prep whose launch failed gets no session once its phase is parked', async () => {
  const h = prepHarness([P('1'), P('2', ['1'])]);
  h.launchFail = (opts) => (opts.name.endsWith('prep-2') ? 'claude --bg failed' : null);
  let s = await h.start();
  assert.equal(s.lanes['prep-2'].sessionId, null);
  h.launchFail = () => null;
  parkPhase(h.root, '2', { by: 'session', now: new Date(h.at()) });
  s = await tick(s, h.ctx);
  assert.deepEqual([Object.keys(s.lanes), h.preps(), h.released], [['1'], [], [[2, 'failed']]], h.logs.join('\n'));
});

test('#73: a prep that ends without a result costs one more session at the next start, not one at every start, while the main checkout stays on its commit', async () => {
  for (const how of ['its record says failed', 'the job module refuses its merge']) {
    const h = prepHarness([P('1'), P('2', ['1'])]);
    h.ctx.deps.finishJob = async (ctx, lane) => {
      writeJobStatus(h.root, { kind: 'prep', phase: '2' }, 'failed', { reason: 'merge refused', at: h.at() });
      h.release(lane.slot, 'failed');
      return { outcome: 'failed', reason: 'merge refused' };
    };
    const git = (...a) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: h.root, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'one');
    let s = null;
    const run = async () => {
      s = await h.start(s);
      if (!s.lanes['prep-2']) return;
      h.advance(1);
      writeJobStatus(h.root, { kind: 'prep', phase: '2' }, how === 'its record says failed' ? 'failed' : 'prepped', { reason: 'x', at: h.at() });
      h.agentOf('prep-2').state = 'blocked';
      s = await tick(s, h.ctx);
      assert.deepEqual([Object.keys(s.lanes), Object.keys(s.jobsFailed)], [['1'], ['prep-2']], h.logs.join('\n'));
    };
    const counts = [];
    for (let i = 0; i < 4; i++) {
      await run();
      counts.push(h.preps().length);
    }
    assert.deepEqual(counts, [1, 2, 2, 2], `${how}\n${h.logs.join('\n')}`);
    git('commit', '-q', '--allow-empty', '-m', 'two');
    await run();
    assert.equal(h.preps().length, 3, 'another commit: tried again');
  }
});

test('the phase\'s own lane that starts before the prep ran again gets the same words', async () => {
  const h = lanesHarness({ phases: [P('2')] });
  writeJobStatus(h.root, { kind: 'prep', phase: '2' }, 'owner-needed', { reason: 'the owner decides', at: h.at() });
  takeOwnerAnswers(h.root, '2', { text: 'everybody', by: 'session', now: new Date(h.at()) });
  await tick(freshLanes(), h.ctx);
  const rule = ownerAnswersRule('2', ownerAnswersFile(h.root, '2').replace(/\\/g, '/'));
  assert.deepEqual(h.launched.map((l) => [l.prompt, l.systemPrompt.split('\n').includes(rule)]), [['Run the turbo-phase skill with arguments: 2', true]]);
  const none = lanesHarness({ phases: [P('2')] });
  await tick(freshLanes(), none.ctx);
  assert.ok(!none.launched[0].systemPrompt.includes('owner-answers'));
});

// #8 (live 2026-12-02): the prep lane hit the weekly limit at the same minute as a build lane; the supervisor logged it
// blocked, then «no transcript write for 15 min; waking session», started and removed a copy, and woke it again and
// again, while status showed it running with no limit note.
test('#8: a prep lane the account\'s usage limit stopped waits for the reset: no block notice, no wake; then the same session goes on', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2', ['1'])], jobs: () => [{ kind: 'prep', phase: '2' }] });
  let s = await tick(freshLanes(), h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1', 'prep-2']);
  const prep = s.lanes['prep-2'].sessionId;
  // the prep session's turn ended on the limit; the phase lane works on
  let stop = null;
  h.ctx.deps.lanes.limit = (id, sinceMs) => (stop && id === prep && stop.atMs > sinceMs ? { limit: 'weekly', resets: stop.resets, atMs: stop.atMs } : null);
  let quietSince = Date.parse(h.at());
  h.ctx.deps.lanes.activity = (id) => ({ lastMs: id === prep ? quietSince : Date.parse(h.at()), active: 0 });
  h.advance(1);
  stop = { resets: '9am (UTC)', atMs: Date.parse(h.at()) };
  h.agentOf('prep-2').state = 'blocked';
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lanes['prep-2'].limit.until, s.lanes['prep-2'].limit.resets, s.lanes['prep-2'].limit.waits], ['2026-01-01T09:01:00.000Z', '9am (UTC)', 1]);
  assert.ok(h.logs.includes(`lane prep-2: the account's usage limit stopped session ${prep} (resets 9am (UTC)); it goes on in the same session after 2026-01-01T09:01:00.000Z; nothing wakes it until then`), h.logs.join('\n'));
  // hours of silence: no block notice, no stall wake, no copy, no new session
  for (let i = 0; i < 26; i++) {
    h.advance(20);
    s = await tick(s, h.ctx);
  }
  assert.deepEqual([h.resumed.length, h.launched.length, h.notes.map((x) => x.key), h.removed], [0, 2, [], []]);
  assert.ok(!h.logs.some((l) => /prep-2 blocked|waking session/.test(l)), h.logs.join('\n'));
  // the reset (09:01): the same session goes on with the limit's resume text
  h.advance(60);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.resumed.map((r) => [r.id, r.prompt, r.cwd]), [[prep, `The account usage limit that stopped you has reset. Go on exactly where you stopped. ${COMMANDS_ENDED}`, h.slots[1].path]]);
  assert.equal(s.lanes['prep-2'].limit.until, null);
  assert.ok(h.logs.includes(`lane prep-2: the account's usage limit has reset; session ${prep} goes on`), h.logs.join('\n'));
  // the limit is still on: the resumed session (its prompt written) stops at once again; one more wait, no new session
  quietSince = Date.parse(h.at());
  h.agentOf('prep-2').state = 'working';
  h.advance(1);
  s = await tick(s, h.ctx);
  stop = { resets: '9am (UTC)', atMs: Date.parse(h.at()) };
  h.agentOf('prep-2').state = 'blocked';
  quietSince = Date.parse(h.at());
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lanes['prep-2'].limit.until, s.lanes['prep-2'].limit.waits], ['2026-01-02T09:01:00.000Z', 2]);
  assert.deepEqual([h.resumed.length, h.launched.length], [1, 2]);
});

// #40 (turbo 0.11.10, Claude Code 2.1.337): a prep session reached the account's usage limit right after its discuss
// step. Claude Code gave it a grace allowance (its wrap-up note) instead of a stop; the session committed CONTEXT.md,
// recorded failed («usage limit reached after discuss …») and ended its turn in its own words. The supervisor read a
// failed job: slot released, the job not queued again, and its leftover branch refused every later job of the slot.
// A job lane with the wrap-up note in its transcript (probe.limitNote) waits for the reset like a stopped session.
function wrappedUp(kind, { record = true } = {}) {
  const h = lanesHarness({ phases: [P('1'), P('2', ['1'])], jobs: () => [{ kind, phase: kind === 'prep' ? '2' : null }] });
  const key = kind === 'prep' ? 'prep-2' : 'annotate';
  const w = { h, key, note: null };
  h.ctx.deps.lanes.limit = () => null;
  h.ctx.deps.lanes.limitNote = (id, sinceMs) => (w.note && id === w.id && w.note > sinceMs ? { note: 'wrap_up', atMs: w.note } : null);
  // the session gets the note, wraps up, records failed and ends its turn
  w.wrapUp = () => {
    h.advance(1);
    w.note = Date.parse(h.at());
    h.advance(1);
    if (record) writeJobStatus(h.root, { kind, phase: kind === 'prep' ? '2' : null }, 'failed', { reason: 'usage limit reached after discuss: CONTEXT.md committed; prologue not run', at: h.at() });
    h.agentOf(key).state = 'blocked';
    h.advance(1);
  };
  return w;
}

test('#40: a prep session the usage limit made wrap up and record failed is kept: it waits for the reset, limit-reset ends the wait early, the same session resumes the job, and its failed record no longer counts', async () => {
  const w = wrappedUp('prep');
  const { h } = w;
  let s = await tick(freshLanes(), h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1', 'prep-2']);
  w.id = s.lanes['prep-2'].sessionId;
  w.wrapUp();
  s = await tick(s, h.ctx);
  const until = new Date(Date.parse(h.at()) + 15 * 60000).toISOString();
  assert.ok(s.lanes['prep-2'], 'the job is kept');
  assert.deepEqual([s.jobsFailed, h.released, s.lanes['prep-2'].limit.until, s.lanes['prep-2'].limit.note, s.lanes['prep-2'].limit.waits], [undefined, [], until, 'wrap_up', 1]);
  assert.ok(h.logs.includes(`lane prep-2: the account's usage limit made session ${w.id} wrap up (Claude Code's wrap-up note at 2026-01-01T00:01:00.000Z); the failed status it recorded is set aside; the job goes on in the same session after ${until}; nothing wakes it until then`), h.logs.join('\n'));
  // the wait: no failure, no wake, no notice
  h.advance(5);
  s = await tick(s, h.ctx);
  assert.deepEqual([h.resumed.length, h.launched.length, h.notes, h.released], [0, 2, [], []]);
  // the owner renewed the limit (turbo-run limit-reset): the same session resumes the job with its resume prompt
  h.advance(1);
  writeLimitReset(h.root, new Date(h.at()));
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.resumed.map((r) => [r.id, r.prompt, r.cwd]), [[w.id, `${LIMIT_NOTE_RESUME_TEXT} Wake limit prep 2`, h.slots[1].path]]);
  assert.equal(s.lanes['prep-2'].launchedAt, h.at(), 'what the session recorded before the resume no longer counts');
  assert.deepEqual([s.lanes['prep-2'].limit.waits, s.lanes['prep-2'].noteWaits], [0, 0], 'a wait the owner ended is not counted, among the note waits neither');
  // the session is still listed blocked at the next check: its old failed record fails nothing
  h.agentOf('prep-2').state = 'blocked';
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.ok(s.lanes['prep-2']);
  assert.deepEqual([s.jobsFailed, h.released, h.launched.length], [undefined, [], 2]);
});

// #40 (v0.11.24): the other order of the same events. The session recorded failed under the wrap-up note, and Claude Code
// then cut its turn off with its own stop, so the stop was read first: a plain wait, the resume told it to go on where
// it stopped, and the failed record it had left before the stop failed the job at its next ended turn.
test('#40: a prep session that recorded failed under the wrap-up note and was then cut off by Claude Code\'s stop waits for the reset the stop names, resumes its job, and its failed record no longer counts', async () => {
  const w = wrappedUp('prep');
  const { h } = w;
  let cut = null;
  h.ctx.deps.lanes.limit = (id, sinceMs) => (cut && id === w.id && cut > sinceMs ? { limit: '5-hour', resets: '9am (UTC)', atMs: cut } : null);
  let s = await tick(freshLanes(), h.ctx);
  w.id = s.lanes['prep-2'].sessionId;
  // the note at 00:01, failed at 00:02, Claude Code's stop half a minute later
  w.wrapUp();
  cut = Date.parse(h.at()) - 30000;
  s = await tick(s, h.ctx);
  const until = '2026-01-01T09:01:00.000Z';
  assert.ok(s.lanes['prep-2'], 'the job is kept');
  const lim = s.lanes['prep-2'].limit;
  assert.deepEqual([s.jobsFailed, h.released, lim.until, lim.resets, lim.note, lim.waits], [undefined, [], until, '9am (UTC)', 'wrap_up', 1]);
  assert.ok(h.logs.includes(`lane prep-2: the account's usage limit made session ${w.id} wrap up (Claude Code's wrap-up note at 2026-01-01T00:01:00.000Z), then stopped it (resets 9am (UTC)); the failed status it recorded is set aside; the job goes on in the same session after ${until}; nothing wakes it until then`), h.logs.join('\n'));
  // the wait: no failure, no wake, no notice
  h.advance(60);
  s = await tick(s, h.ctx);
  assert.deepEqual([h.resumed.length, h.launched.length, h.notes, h.released], [0, 2, [], []]);
  // the reset: the same session resumes its job from its step records, with the note's resume sentence
  h.advance(480);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.resumed.map((r) => [r.id, r.prompt, r.cwd]), [[w.id, `${LIMIT_NOTE_RESUME_TEXT} Wake limit prep 2`, h.slots[1].path]]);
  assert.equal(s.lanes['prep-2'].launchedAt, h.at(), 'what the session recorded before the resume no longer counts');
  // still listed blocked at the next check: its old failed record fails nothing
  h.agentOf('prep-2').state = 'blocked';
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.ok(s.lanes['prep-2']);
  assert.deepEqual([s.jobsFailed, h.released, h.launched.length], [undefined, [], 2]);
});

// #40 (v0.11.24): Claude Code may grant a new wrap-up note at each wake. The session answers after the wake before the
// note comes, and an answer of its own ended the run of waits, so each note started wait 1 again: no bound.
test('#40: a prep session Claude Code makes wrap up again at each wake waits for the note at most limitMaxWaits times in all, though it answers after each wake; then the job ends failed', async () => {
  const w = wrappedUp('prep');
  const { h } = w;
  h.ctx.deps.limitMaxWaits = 2;
  let answeredAt = 0;
  h.ctx.deps.lanes.replied = (id, sinceMs) => id === w.id && answeredAt > sinceMs;
  let s = await tick(freshLanes(), h.ctx);
  w.id = s.lanes['prep-2'].sessionId;
  w.wrapUp();
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lanes['prep-2'].limit.waits, s.lanes['prep-2'].noteWaits], [1, 1]);
  // each wake: the session works and answers, then Claude Code's next note, a new failed record, its turn ends
  const wake = async () => {
    h.advance(16);
    s = await tick(s, h.ctx);
    h.agentOf('prep-2').state = 'working';
    h.advance(1);
    s = await tick(s, h.ctx);
    answeredAt = Date.parse(h.at());
    w.wrapUp();
    s = await tick(s, h.ctx);
  };
  await wake();
  assert.deepEqual([h.resumed.length, s.lanes['prep-2'].limit.waits, s.lanes['prep-2'].noteWaits, s.lanes['prep-2'].limit.until !== null], [1, 1, 2, true], 'a second wait, counted');
  await wake();
  assert.equal(h.resumed.length, 2);
  assert.ok(h.logs.includes(`lane prep-2: Claude Code's wrap-up note came again after 2 waits of the job (session ${w.id}) for the account's usage limit; the job ends failed`), h.logs.join('\n'));
  // the job ends failed: its lane gone, its slot released, its own failed record kept
  assert.deepEqual([s.lanes['prep-2'], s.jobsFailed?.['prep-2']?.why, h.released], [undefined, 'usageLimit', [[2, 'failed']]]);
  assert.equal(readJobStatus(h.root, { kind: 'prep', phase: '2' }).reason, 'usage limit reached after discuss: CONTEXT.md committed; prologue not run');
});

// review of the bound: a session that recorded nothing under its notes was left to the usual checks past the bound, and
// those woke it as stalled every 15 minutes, as its answer after each wake ended each spell of stall wakes.
test('#40: past its waits for the wrap-up note a prep that recorded nothing ends failed too', async () => {
  const w = wrappedUp('prep', { record: false });
  const { h } = w;
  h.ctx.deps.limitMaxWaits = 1;
  let answeredAt = 0;
  h.ctx.deps.lanes.replied = (id, sinceMs) => id === w.id && answeredAt > sinceMs;
  let s = await tick(freshLanes(), h.ctx);
  w.id = s.lanes['prep-2'].sessionId;
  w.wrapUp();
  s = await tick(s, h.ctx);
  h.advance(16);
  s = await tick(s, h.ctx);
  h.agentOf('prep-2').state = 'working';
  h.advance(1);
  s = await tick(s, h.ctx);
  answeredAt = Date.parse(h.at());
  w.wrapUp();
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lanes['prep-2'], s.jobsFailed?.['prep-2']?.why, h.released, h.resumed.length], [undefined, 'usageLimit', [[2, 'failed']], 1]);
  assert.equal(readJobStatus(h.root, { kind: 'prep', phase: '2' }).status, 'failed', 'its record says failed, so no later start of this run queues it');
});

test('#40: a prep session that wrapped up under the usage limit without recording anything waits for the reset too: no block notice, no stall wake', async () => {
  const w = wrappedUp('prep', { record: false });
  const { h } = w;
  let s = await tick(freshLanes(), h.ctx);
  w.id = s.lanes['prep-2'].sessionId;
  w.wrapUp();
  s = await tick(s, h.ctx);
  const until = new Date(Date.parse(h.at()) + 15 * 60000).toISOString();
  assert.deepEqual([s.lanes['prep-2'].limit.until, s.lanes['prep-2'].limit.note], [until, 'wrap_up']);
  assert.ok(h.logs.includes(`lane prep-2: the account's usage limit made session ${w.id} wrap up (Claude Code's wrap-up note at 2026-01-01T00:01:00.000Z); the job goes on in the same session after ${until}; nothing wakes it until then`), h.logs.join('\n'));
  // silent for 14 minutes, its turn ended without a record: still no wake, no notice
  h.ctx.deps.lanes.activity = (id) => ({ lastMs: id === w.id ? Date.parse('2026-01-01T00:02:00Z') : Date.parse(h.at()), active: 0 });
  h.advance(14);
  s = await tick(s, h.ctx);
  assert.deepEqual([h.resumed.length, h.notes, h.released], [0, [], []]);
});

test('#40: an annotate session the usage limit made wrap up and record failed waits for the reset too', async () => {
  const w = wrappedUp('annotate');
  const { h } = w;
  let s = await tick(freshLanes(), h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1', 'annotate']);
  w.id = s.lanes.annotate.sessionId;
  w.wrapUp();
  s = await tick(s, h.ctx);
  assert.ok(s.lanes.annotate);
  assert.deepEqual([s.jobsFailed, h.released, s.lanes.annotate.limit.note], [undefined, [], 'wrap_up']);
  assert.equal(readJobStatus(h.root, { kind: 'annotate', phase: null }).status, 'running', 'v0.13.1: no reader finds the failed record while the job waits');
});

// #40 (v0.13.1): a phase lane in its slot read Claude Code's stop alone: the note's failed record stopped the lane.
test('#40: a phase lane the usage limit made wrap up and record failed keeps its slot, waits and resumes the phase in its session; past the waits allowed it stops alone, named by the limit, and the owner\'s resume gives the waits back', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2')], lanes: annotated({ 1: A('a/**'), 2: A('b/**') }) });
  h.ctx.deps.limitMaxWaits = 1;
  let s = await tick(freshLanes(), h.ctx);
  const t = limitProbes(h, s.lanes['1'].sessionId);
  const noted = async () => {
    h.advance(1);
    t.note = Date.parse(h.at());
    h.advance(1);
    t.answered = Date.parse(h.at());
    writeLaneStatus(h.root, '1', 'failed', { reason: 'usage limit reached', at: h.at() });
    h.agentOf('1').state = 'blocked';
    h.advance(1);
    s = await tick(s, h.ctx);
  };
  await noted();
  assert.deepEqual([s.lanes['1'].halted, s.lanes['1'].limit?.note, h.notes, h.slots[0].job.state], [undefined, 'wrap_up', [], 'active']);
  assert.equal(readLaneStatus(h.root, '1').status, 'running');
  h.advance(16);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.resumed.map((r) => [r.id, r.prompt, r.cwd]), [[t.id, `${LIMIT_NOTE_RESUME_TEXT} ${stallWakePrompt({ phase: '1', turboRun: 'node x', mode: 'full' })}`, h.slots[0].path]]);
  // the limit is still on, one wait allowed: the lane stops alone, its slot kept
  await noted();
  assert.deepEqual([s.lanes['1'].halted?.why, s.lanes['2'].halted, s.halted, h.slots[0].job.state], ['usageLimit', undefined, false, 'active']);
  assert.deepEqual(h.notes.map((x) => [x.key, x.vars.phase, x.vars.why]), [['laneStopped', '1', 'usageLimit']]);
  assert.equal(msg('en', 'laneStopped', h.notes[0].vars).title, "Phase 1 stopped: the account's usage limit did not reset in the waits turbo allows");
  assert.equal(msg('ru', 'laneStopped', h.notes[0].vars).title, 'Фаза 1 остановлена: лимит подписки не сбросился за все ожидания, которые turbo допускает');
  // the owner's resume: a new session with its waits its own
  requestResume(h.root, '1', { now: new Date(h.at()) });
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lanes['1'].halted, s.lanes['1'].sessionId === t.id, s.lanes['1'].noteWaits], [undefined, false, undefined], h.logs.join('\n'));
  t.id = s.lanes['1'].sessionId;
  await noted();
  assert.deepEqual([s.lanes['1'].halted, s.lanes['1'].noteWaits], [undefined, 1]);
});

// Review of #40 (v0.11.24): a prep lane whose probes answer from times the test sets. t.note and t.cut: Claude Code's
// note and stop in the session's transcript; t.answered: the session's last own words (the real probe reads a stop only
// while it is the last assistant entry, so an answer after it hides it).
const prepLane = () => lanesHarness({ phases: [P('1'), P('2', ['1'])], jobs: () => [{ kind: 'prep', phase: '2' }] });
function limitProbes(h, id) {
  const t = { id, note: null, cut: null, answered: 0, resets: '9am (UTC)' };
  h.ctx.deps.lanes.limitNote = (sid, sinceMs) => (t.note && sid === t.id && t.note > sinceMs ? { note: 'wrap_up', atMs: t.note } : null);
  h.ctx.deps.lanes.limit = (sid, sinceMs) => (t.cut && sid === t.id && t.cut > sinceMs && t.cut > t.answered ? { limit: '5-hour', resets: t.resets, atMs: t.cut } : null);
  h.ctx.deps.lanes.replied = (sid, sinceMs) => sid === t.id && t.answered > sinceMs;
  return t;
}

// #68 (the hostile read of 0.13.7): a line that cuts every answer, in a slot
const LOST = "API Error: Connection lost mid-response. The response above may be incomplete.";
// The lane of session id on such a line for the given minutes: whenever it is started or woken it is cut at once. idOf: the session's id by then
async function onCutLine(h, s, key, minutes) {
  let stop = null;
  let answered = 0;
  let seen = -1;
  const mine = (sid) => h.agentOf(key)?.id === sid;
  h.ctx.deps.lanes.limit = (sid, sinceMs) => (mine(sid) && stop > sinceMs ? { kind: 'network', limit: null, resets: null, error: LOST, reached: true, atMs: stop } : null);
  h.ctx.deps.lanes.replied = (sid, sinceMs) => mine(sid) && answered > sinceMs;
  h.ctx.deps.lanes.activity = (sid) => ({ lastMs: mine(sid) ? stop : Date.parse(h.at()), active: 0 });
  h.ctx.deps.apiAnswers = async () => true;
  for (let i = 0; i < minutes * 2; i++) {
    h.advance(0.5);
    const starts = h.resumed.length + h.launched.length;
    if (starts > seen && h.agentOf(key)) {
      seen = starts;
      stop = answered = Date.parse(h.at());
      h.agentOf(key).state = 'blocked';
    }
    s = await tick(s, h.ctx);
    if (!s.lanes[key]) break; // a job that ended
  }
  return s;
}

test('#68: a phase lane on a line that cuts every answer stops alone after 8 outages, by a reason of its own; nothing wakes it for a day, the other lane goes on, and the owner\'s resume clears the count', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2')], lanes: annotated({ 1: A('a/**'), 2: A('b/**') }) });
  let s = await tick(freshLanes(), h.ctx);
  const id = s.lanes['1'].sessionId;
  s = await onCutLine(h, s, '1', 24 * 60);
  assert.equal(h.resumed.length, 8);
  assert.ok(h.resumed.every((r) => r.id === id));
  assert.deepEqual([s.lanes['1'].halted.why, s.lanes['1'].halted.error, s.lanes['2'].halted, s.halted, h.slots[0].job.state], ['network', LOST, undefined, false, 'active']);
  assert.deepEqual(h.notes, [{ key: 'accountWaits', vars: { phase: '1', kind: 'network' } }, { key: 'laneNetwork', vars: { phase: '1', slot: h.slots[0].path, error: LOST } }]);
  assert.match(msg('en', 'laneNetwork', h.notes[1].vars).body, /The other lanes go on\./);
  assert.match(msg('ru', 'laneNetwork', h.notes[1].vars).body, /Остальные полосы продолжают работу\./);
  // turbo-run wait names a halted lane so
  assert.equal(msg('en', 'laneStopped', { phase: '1', why: 'network' }).title, 'Phase 1 stopped: Claude Code keeps losing its connection to the API');
  assert.equal(msg('ru', 'laneStopped', { phase: '1', why: 'network' }).title, 'Фаза 1 остановлена: Claude Code всё время теряет связь с API');
  requestResume(h.root, '1', { now: new Date(h.at()) });
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lanes['1'].halted, s.lanes['1'].sessionId === id, s.lanes['1'].outages], [undefined, false, undefined], h.logs.slice(-5).join('\n'));
  const before = h.resumed.length;
  s = await onCutLine(h, s, '1', 300);
  assert.deepEqual([h.resumed.length - before, s.lanes['1'].halted.why], [8, 'network']);
});

test('#68: a prep job on such a line ends failed after 8 outages, its record names the API error, its slot is free', async () => {
  const h = prepLane();
  let s = await tick(freshLanes(), h.ctx);
  const { slot } = s.lanes['prep-2'];
  s = await onCutLine(h, s, 'prep-2', 300);
  assert.equal(h.resumed.length, 8);
  assert.deepEqual([s.lanes['prep-2'], s.jobsFailed['prep-2'].why, h.released], [undefined, 'network', [[slot, 'failed']]]);
  assert.deepEqual([readJobStatus(h.root, { kind: 'prep', phase: '2' }).status, readJobStatus(h.root, { kind: 'prep', phase: '2' }).reason], ['failed', `network: ${LOST}`]);
});

test('#40: a wrap-up note check that fails does not cancel Claude Code\'s stop read beside it: the wait goes by the stop, one line logged', async () => {
  const h = prepLane();
  let s = await tick(freshLanes(), h.ctx);
  const t = limitProbes(h, s.lanes['prep-2'].sessionId);
  h.ctx.deps.lanes.limitNote = () => { throw new Error('EBUSY: resource busy or locked, read'); };
  h.advance(1);
  writeJobStatus(h.root, { kind: 'prep', phase: '2' }, 'failed', { reason: 'usage limit reached', at: h.at() });
  h.advance(1);
  t.cut = Date.parse(h.at());
  h.agentOf('prep-2').state = 'blocked';
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.ok(s.lanes['prep-2'], 'the job is kept');
  assert.deepEqual([s.jobsFailed, h.released, s.lanes['prep-2'].limit.until, s.lanes['prep-2'].limit.note], [undefined, [], '2026-01-01T09:01:00.000Z', undefined]);
  assert.deepEqual(h.logs.filter((l) => /^lane prep-2: .*check failed/.test(l)), ['lane prep-2: wrap-up note check failed: EBUSY: resource busy or locked, read']);
  assert.ok(h.logs.includes(`lane prep-2: the account's usage limit stopped session ${t.id} (resets 9am (UTC)); it goes on in the same session after 2026-01-01T09:01:00.000Z; nothing wakes it until then`), h.logs.join('\n'));
});

// Review (S4): the count lived in lane.limit, which belongs to one session. A note wake that failed started a new
// session, lane.limit went with the old one, and the next note counted from 1 again: no bound for the job.
test('#40: a job\'s waits for the wrap-up note are counted across its sessions: a note wake that fails starts a new session, and its note still counts', async () => {
  const h = prepLane();
  h.ctx.deps.limitMaxWaits = 1;
  let s = await tick(freshLanes(), h.ctx);
  const t = limitProbes(h, s.lanes['prep-2'].sessionId);
  h.ctx.deps.claude.resume = () => { throw new Error('claude --bg --resume failed'); };
  const noted = () => {
    h.advance(1);
    t.note = Date.parse(h.at());
    h.advance(1);
    writeJobStatus(h.root, { kind: 'prep', phase: '2' }, 'failed', { reason: 'usage limit reached', at: h.at() });
    h.agentOf('prep-2').state = 'blocked';
    h.advance(1);
  };
  noted();
  s = await tick(s, h.ctx);
  assert.notEqual(s.lanes['prep-2'].limit.until, null, 'the first session waits');
  // 15 minutes on: the wake fails and a new session starts
  h.advance(16);
  s = await tick(s, h.ctx);
  const second = s.lanes['prep-2'].sessionId;
  assert.deepEqual([second !== t.id, h.launched.length], [true, 3]);
  // the new session's own note is the job's second: past its bound, the job ends failed
  t.id = second;
  noted();
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lanes['prep-2'], s.jobsFailed?.['prep-2']?.why, h.launched.length], [undefined, 'usageLimit', 3]);
  assert.ok(h.logs.includes(`lane prep-2: Claude Code's wrap-up note came again after 1 wait of the job (session ${second}) for the account's usage limit; the job ends failed`), h.logs.join('\n'));
});

// Review (S3): the bound of waits in a row ran out on a stop with a note while the job's note waits were within theirs:
// the lane gave up as before, but the count took a note wait for a wait that never began.
test('#40: when the waits in a row run out on a stop with a note, the lane is left to the usual checks and no note wait is counted for the wait that did not begin', async () => {
  const h = prepLane();
  h.ctx.deps.limitMaxWaits = 2;
  let s = await tick(freshLanes(), h.ctx);
  const t = limitProbes(h, s.lanes['prep-2'].sessionId);
  t.resets = null;
  // two plain stops in a row, no answer between
  for (let i = 0; i < 2; i++) {
    h.advance(1);
    t.cut = Date.parse(h.at());
    h.agentOf('prep-2').state = 'blocked';
    h.advance(1);
    s = await tick(s, h.ctx);
    h.advance(16);
    s = await tick(s, h.ctx);
  }
  // the third: a note, then Claude Code's stop a minute later
  h.advance(1);
  t.note = Date.parse(h.at());
  h.advance(1);
  t.cut = Date.parse(h.at());
  h.agentOf('prep-2').state = 'blocked';
  h.advance(1);
  s = await tick(s, h.ctx);
  const lim = s.lanes['prep-2'].limit;
  assert.deepEqual([lim.gaveUp, lim.spent, s.lanes['prep-2'].noteWaits, s.jobsFailed], [true, undefined, undefined, undefined]);
  assert.ok(h.logs.includes(`lane prep-2: the account's usage limit did not reset in 2 waits; session ${t.id} is left to the usual checks`), h.logs.join('\n'));
  // the session answers and ends its turn: that note begins no wait later either
  h.advance(1);
  t.answered = Date.parse(h.at());
  for (let i = 0; i < 2; i++) {
    h.advance(1);
    s = await tick(s, h.ctx);
  }
  assert.deepEqual([h.logs.filter((l) => /^lane prep-2: .*wrap up/.test(l)), s.lanes['prep-2'].noteWaits], [[], undefined]);
});

// Review (S5): a note, then two hours of work in the same turn, then Claude Code's stop. The note went with the stop: the
// resume was the note's, launchedAt moved and a note wait was counted, so a real failed recorded between them would have
// been set aside.
test('#40: a note long before Claude Code\'s stop in the same turn does not go with it: a plain wait, launchedAt stays, no note wait counted; the note begins no wait later', async () => {
  const h = prepLane();
  let s = await tick(freshLanes(), h.ctx);
  const t = limitProbes(h, s.lanes['prep-2'].sessionId);
  t.resets = null;
  h.advance(1);
  t.note = Date.parse(h.at());
  // the turn goes on for two hours, the session working in its own words
  for (let i = 0; i < 12; i++) {
    t.answered = Date.parse(h.at());
    h.advance(10);
    s = await tick(s, h.ctx);
  }
  const launched = s.lanes['prep-2'].launchedAt;
  t.cut = Date.parse(h.at());
  h.agentOf('prep-2').state = 'blocked';
  h.advance(1);
  s = await tick(s, h.ctx);
  const lim = s.lanes['prep-2'].limit;
  assert.deepEqual([lim.waits, lim.note, s.lanes['prep-2'].noteWaits], [1, undefined, undefined]);
  // the wait is over: the plain resume, and what the session recorded before it still counts
  h.advance(16);
  s = await tick(s, h.ctx);
  assert.deepEqual([h.resumed.at(-1).prompt, s.lanes['prep-2'].launchedAt], [`${LIMIT_RESUME_TEXT} ${COMMANDS_ENDED}`, launched]);
  // it answers in its own words and ends its turn: the old note begins no wait
  h.advance(1);
  t.answered = Date.parse(h.at());
  for (let i = 0; i < 2; i++) {
    h.advance(1);
    s = await tick(s, h.ctx);
  }
  assert.deepEqual([h.logs.filter((l) => /^lane prep-2: .*wrap up/.test(l)), s.lanes['prep-2'].noteWaits], [[], undefined]);
});

// Second review (S9): a note, an hour of work in the session's own words, a real failed, silence past stall_minutes, the
// stall wake, and Claude Code's stop at once. Measured from the stall wake, the stop came a minute after it and the note
// went with it: the resume was the note's and the real failed was set aside, where main failed the job.
test('#40: a note the session worked past does not go with a later stop: an hour of work, a real failed, the stall wake and a stop at once give the plain wait, and the failed counts', async () => {
  const h = prepLane();
  let s = await tick(freshLanes(), h.ctx);
  const t = limitProbes(h, s.lanes['prep-2'].sessionId);
  let quiet = null;
  h.ctx.deps.lanes.activity = (sid) => ({ lastMs: sid === t.id && quiet ? quiet : Date.parse(h.at()), active: 0, calls: [] });
  h.advance(1);
  t.note = Date.parse(h.at());
  // an hour of work in its own words
  for (let i = 0; i < 6; i++) {
    h.advance(10);
    t.answered = Date.parse(h.at());
    s = await tick(s, h.ctx);
  }
  // a real failure, recorded; then silence past stall_minutes, and the stall wake
  h.advance(1);
  writeJobStatus(h.root, { kind: 'prep', phase: '2' }, 'failed', { reason: 'a real failure', at: h.at() });
  t.answered = Date.parse(h.at());
  quiet = Date.parse(h.at());
  h.advance(16);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.resumed.map((r) => r.prompt), ['Wake stall prep 2']);
  const launched = s.lanes['prep-2'].launchedAt;
  // Claude Code stops the woken turn at once
  h.advance(1);
  t.cut = Date.parse(h.at());
  h.agentOf('prep-2').state = 'blocked';
  h.advance(1);
  s = await tick(s, h.ctx);
  const lim = s.lanes['prep-2'].limit;
  assert.deepEqual([lim.note, lim.until, s.lanes['prep-2'].noteWaits], [undefined, '2026-01-01T09:01:00.000Z', undefined]);
  assert.ok(h.logs.includes(`lane prep-2: the account's usage limit stopped session ${t.id} (resets 9am (UTC)); it goes on in the same session after 2026-01-01T09:01:00.000Z; nothing wakes it until then`), h.logs.join('\n'));
  // the reset: the plain resume, launchedAt stays
  h.advance(480);
  s = await tick(s, h.ctx);
  assert.deepEqual([h.resumed.at(-1).prompt, s.lanes['prep-2'].launchedAt], [`${LIMIT_RESUME_TEXT} ${COMMANDS_ENDED}`, launched]);
  // it answers and ends its turn: its real failed ends the job, as on main
  quiet = null;
  h.agentOf('prep-2').state = 'working';
  h.advance(1);
  s = await tick(s, h.ctx);
  t.answered = Date.parse(h.at());
  h.agentOf('prep-2').state = 'blocked';
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lanes['prep-2'], s.jobsFailed?.['prep-2']?.why], [undefined, 'failed']);
});

// Second review (S2b): a note whose read failed was never marked. The read threw once, the wait went by the stop, and
// after the plain resume and the session's answer the same note began a 15-minute note wait at the second check.
test('#40: a note whose read failed is spent at the stop it came before: after the plain wait and the session\'s answer, it begins no note wait', async () => {
  const h = prepLane();
  let s = await tick(freshLanes(), h.ctx);
  const t = limitProbes(h, s.lanes['prep-2'].sessionId);
  const read = h.ctx.deps.lanes.limitNote;
  let fail = true;
  h.ctx.deps.lanes.limitNote = (...a) => {
    if (fail) {
      fail = false;
      throw new Error('EBUSY: resource busy or locked, read');
    }
    return read(...a);
  };
  h.advance(1);
  t.note = Date.parse(h.at());
  h.advance(1);
  t.cut = Date.parse(h.at());
  h.agentOf('prep-2').state = 'blocked';
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lanes['prep-2'].limit.until, s.lanes['prep-2'].limit.note], ['2026-01-01T09:01:00.000Z', undefined]);
  // the reset, the plain resume; the woken session works, answers and ends its turn, with no failed record
  h.advance(540);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.at(-1).prompt, `${LIMIT_RESUME_TEXT} ${COMMANDS_ENDED}`);
  h.agentOf('prep-2').state = 'working';
  h.advance(1);
  s = await tick(s, h.ctx);
  h.advance(1);
  t.answered = Date.parse(h.at());
  h.advance(1);
  h.agentOf('prep-2').state = 'blocked';
  for (let i = 0; i < 3; i++) {
    s = await tick(s, h.ctx);
    h.advance(1);
  }
  assert.deepEqual([s.lanes['prep-2'].sessionId, h.logs.filter((l) => /^lane prep-2: .*wrap up/.test(l)), s.lanes['prep-2'].noteWaits], [t.id, [], undefined]);
});

// Review (S7): the answer after a wait narrowed lane.limit and dropped its last resume, so at the next check the note was
// floored at the launch only, and the same note began a second wait and counted again.
test('#40: a note that began a wait is spent for good: after the owner wakes the session by hand and it answers, the same note begins no second wait', async () => {
  const h = prepLane();
  let s = await tick(freshLanes(), h.ctx);
  const t = limitProbes(h, s.lanes['prep-2'].sessionId);
  h.advance(1);
  t.note = Date.parse(h.at());
  h.advance(1);
  h.agentOf('prep-2').state = 'blocked';
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lanes['prep-2'].limit.note, s.lanes['prep-2'].noteWaits], ['wrap_up', 1]);
  // the owner opens the session: it works again, answers in its own words and ends its turn, with no new note
  h.agentOf('prep-2').state = 'working';
  h.advance(1);
  s = await tick(s, h.ctx);
  h.advance(1);
  t.answered = Date.parse(h.at());
  h.advance(1);
  h.agentOf('prep-2').state = 'blocked';
  for (let i = 0; i < 3; i++) {
    s = await tick(s, h.ctx);
    h.advance(1);
  }
  assert.equal(h.logs.filter((l) => /^lane prep-2: .*wrap up/.test(l)).length, 1, h.logs.join('\n'));
  assert.deepEqual([s.lanes['prep-2'].limit.until ?? null, s.lanes['prep-2'].noteWaits], [null, 1]);
});

// Review (S1): the note's threshold took the stall wake in. A note, failed, a session silent past stall_minutes, the stall
// wake, and Claude Code's stop of the woken turn at once: the note was older than the wake and not read, the wait was the
// plain one, launchedAt stayed, and the failed record from under the note failed the job after the resume.
test('#40: a note before a stall wake still goes with the stop that cut the woken turn off: the job waits, resumes by the note, and its failed record no longer counts', async () => {
  const h = prepLane();
  let s = await tick(freshLanes(), h.ctx);
  const t = limitProbes(h, s.lanes['prep-2'].sessionId);
  let quiet = null;
  h.ctx.deps.lanes.activity = (sid) => ({ lastMs: sid === t.id && quiet ? quiet : Date.parse(h.at()), active: 0, calls: [] });
  h.advance(1);
  t.note = Date.parse(h.at());
  h.advance(1);
  writeJobStatus(h.root, { kind: 'prep', phase: '2' }, 'failed', { reason: 'usage limit reached after discuss', at: h.at() });
  quiet = Date.parse(h.at());
  // alive and silent past stall_minutes: the stall wake
  h.advance(16);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.resumed.map((r) => r.prompt), ['Wake stall prep 2']);
  // Claude Code stops the woken turn at once
  h.advance(1);
  t.cut = Date.parse(h.at());
  h.agentOf('prep-2').state = 'blocked';
  h.advance(1);
  s = await tick(s, h.ctx);
  const lim = s.lanes['prep-2'].limit;
  assert.deepEqual([lim.note, lim.until, s.jobsFailed], ['wrap_up', '2026-01-01T09:01:00.000Z', undefined]);
  // the reset: the session resumes its job by the note's path
  h.advance(600);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.at(-1).prompt, `${LIMIT_NOTE_RESUME_TEXT} Wake limit prep 2`);
  assert.equal(s.lanes['prep-2'].launchedAt, h.at());
  // it answers in its own words and ends its turn: the failed record from under the note fails nothing
  quiet = null;
  h.agentOf('prep-2').state = 'working';
  h.advance(1);
  s = await tick(s, h.ctx);
  t.answered = Date.parse(h.at());
  h.agentOf('prep-2').state = 'blocked';
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.ok(s.lanes['prep-2']);
  assert.deepEqual([s.jobsFailed, h.released], [undefined, []]);
});

test('phases come first: while a ready phase waits for a slot no job starts (D9)', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2')], slots: 1, lanes: annotated({ 1: A('a/**'), 2: A('b/**') }), jobs: () => [{ kind: 'prep', phase: '3' }] });
  const s = await tick(freshLanes(), h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1']);
  assert.deepEqual(s.next, { phase: '2', why: 'slots', waitsFor: [] });
  assert.equal(h.launched.length, 1);
});

test('a lane\'s gate locks are released when it ends; the phase that waited for its declared gate starts then (spec §5)', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2')], lanes: annotated({ 1: A('a/**', ['prod-deploy']), 2: A('b/**', ['prod-deploy']) }), merge: mergeFrom([{ outcome: 'merged' }]) });
  let s = await tick(freshLanes(), h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1']);
  await acquireGate(h.root, 'owner-live', '1'); // lane 1 took a lock on one of its steps and never unlocked it
  writeLaneStatus(h.root, '1', 'ready', { at: h.at() });
  h.agentOf('1').state = 'blocked';
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1'], 'merged: the lane holds its gates until the follow-up releases it (reconcile R5)');
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(heldGates(h.root), []);
  assert.ok(h.logs.includes('phase 1: released owner-live'), h.logs.join('\n'));
  assert.deepEqual(Object.keys(s.lanes), ['2']);
});

test('while a merge hold exists no new phase lane starts; jobs may (reconcile R5)', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2'), P('7', ['1'])], lanes: annotated({ 1: A('a/**'), 2: A('b/**') }), merge: mergeFrom([]), jobs: () => [{ kind: 'prep', phase: '3' }] });
  h.holds = ['7'];
  let s = await tick(freshLanes(), h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['prep-3']);
  assert.deepEqual(s.next, { phase: '1', why: 'merge', waitsFor: ['7'] });
  s = await tick(s, h.ctx);
  assert.equal(h.logs.filter((l) => l.startsWith('merge hold')).length, 1);
  h.holds = [];
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1', '2', 'prep-3']);
});

// A reader of the live runs, 2026-12-24: the owner answered Wait on the merge card, then the phase ended another way, or they
// parked it to let the others go on. Only a release after turbo's own merge takes the hold away, so no phase started again.
test('a merge hold ends with its phase: closed by hand, gone from the roadmap or parked, it holds nobody back', async () => {
  const LANES = annotated({ 1: A('a/**'), 2: A('b/**') });
  for (const how of ['complete', 'gone', 'parked']) {
    const h = lanesHarness({ phases: [...(how === 'gone' ? [] : [P('1', [], how === 'complete')]), P('2')], lanes: LANES, merge: mergeFrom([]) });
    h.holds = ['1'];
    if (how === 'parked') parkPhase(h.root, '1');
    const s = await tick(freshLanes(), h.ctx);
    assert.deepEqual(Object.keys(s.lanes), ['2'], `${how}: ${h.logs.join('\n')}`);
  }
  // its lane closed by hand: the hold's file goes with it
  const c = lanesHarness({ phases: [P('1')], merge: mergeFrom([]) });
  let s = await tick(freshLanes(), c.ctx);
  const file = path.join(c.root, '.planning', 'turbo', 'run', 'p1-merge-hold.json');
  fs.writeFileSync(file, '{"at":"2026-01-01T00:00:00.000Z"}');
  c.phases[0].complete = true;
  c.agentOf('1').state = 'done';
  c.advance(1);
  writeLaneStatus(c.root, '1', 'done', { at: c.at() });
  s = await tick(s, c.ctx);
  assert.deepEqual([s.lanes, fs.existsSync(file)], [{}, false]);
});

test('start --plan-only: no phase lane, only prep and annotate jobs; the run ends with milestonePrepared once nothing is due and no job runs (reconcile R10)', async () => {
  const h = lanesHarness({
    phases: [P('1'), P('2')],
    lanes: annotated({ 1: A('a/**'), 2: A('b/**') }),
    jobs: (options, hh) => hh.jobList,
    finish: (lane, hh) => { hh.release(lane.slot, 'merged'); return { outcome: 'merged' }; },
  });
  h.jobList = [{ kind: 'prep', phase: '1' }, { kind: 'prep', phase: '2' }];
  let s = await tick({ ...freshLanes(), planOnly: true }, h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['prep-1', 'prep-2'], 'phases 1 and 2 are ready, yet no phase lane starts');
  assert.equal(s.next, null);
  // both preps end and are merged; pendingJobs has nothing more
  for (const n of ['1', '2']) {
    writeLaneStatus(h.root, n, 'prepped', { at: h.at() });
    h.agentOf(`prep-${n}`).state = 'blocked';
  }
  h.jobList = [];
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(s.lanes, {});
  assert.deepEqual([s.finished, s.halted, s.planOnly], [true, false, true]);
  assert.deepEqual(h.notes.map((x) => x.key), ['milestonePrepared']);
  assert.ok(h.logs.includes('milestone prepared: no prep or annotate job is due and none runs'), h.logs.join('\n'));
  // without the job module there is nothing to prepare: it ends at once
  const bare = lanesHarness({ phases: [P('1')] });
  const b = await tick({ ...freshLanes(), planOnly: true }, bare.ctx);
  assert.deepEqual([Object.keys(b.lanes), b.finished, bare.notes.map((x) => x.key)], [[], true, ['milestonePrepared']]);
});

// ---- final review fixes ----

test('review I1: a reintegrate wake whose relaunch fails to launch is retried at the next tick, never dropped', async () => {
  const h = lanesHarness({ phases: [P('1')], merge: mergeFrom([{ outcome: 'reintegrate', reason: 'main moved' }]) });
  let s = await tick(freshLanes(), h.ctx);
  writeLaneStatus(h.root, '1', 'ready', { at: h.at() });
  h.agentOf('1').state = 'blocked';
  h.ctx.deps.claude.resume = () => { throw new Error('claude --bg --resume failed'); };
  let fail = true;
  h.launchFail = () => (fail ? 'claude --bg failed: boom' : null);
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual([s.lanes['1'].inboxWake, s.lanes['1'].launchFailures], ['reintegrate', 1]);
  fail = false;
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(s.lanes['1'].sessionId, 's2', 'a new resumed session reads the inbox');
  assert.equal(s.lanes['1'].inboxWake, undefined);
  assert.deepEqual(h.merges, ['1'], 'L2 is not asked again for the wake it already decided');
});

test('review I2: a lane whose slot L2 released while the supervisor was away is finished at the next start', async () => {
  const h = lanesHarness({ phases: [P('1')], merge: mergeFrom([]) });
  await acquireGate(h.root, 'owner-live', '1');
  const prev = { ...freshLanes(), lanes: { 1: { key: '1', job: 'phase', phase: '1', slot: 1, slotPath: h.slots[0].path, branch: 'turbo/p1', sessionId: 'gone', launchedAt: h.at(), restarts: 0, notified: {}, mode: 'full' } } };
  h.mergeStates['1'] = { state: 'released' };
  const lanes = resumableLanes(prev, null, h.ctx);
  assert.deepEqual(Object.keys(lanes), ['1']);
  h.phases[0].complete = true;
  const s = await tick({ ...prev, lanes }, h.ctx);
  assert.deepEqual(s.lanes, {});
  assert.deepEqual(h.notes.map((x) => x.key), ['phaseDone', 'milestoneDone']);
  assert.deepEqual(heldGates(h.root), []);
});

test('review I3: resume of a phase that is merged and waits for push or CI relaunches nothing', async () => {
  const h = lanesHarness({ phases: [P('1')], merge: mergeFrom([{ outcome: 'merged' }]), followUp: () => ({ outcome: 'wait' }) });
  let s = await tick(freshLanes(), h.ctx);
  writeLaneStatus(h.root, '1', 'ready', { at: h.at() });
  h.agentOf('1').state = 'blocked';
  s = await tick(s, h.ctx);
  assert.equal(h.mergeStates['1'].state, 'merged');
  s.lanes['1'].forceRelaunch = true; // the owner's turbo-run resume 1
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.launched.length, 1);
  assert.equal(s.lanes['1'].forceRelaunch, undefined);
  assert.deepEqual(h.followUps, ['1']);
});

test('review I6: start --plan-only never steps a phase lane recorded by an earlier run; the run ends on jobs alone', async () => {
  const h = lanesHarness({ phases: [P('1')], jobs: () => [] });
  const prev = { ...freshLanes(), planOnly: true, lanes: { 1: { key: '1', job: 'phase', phase: '1', slot: 1, slotPath: h.slots[0].path, branch: 'turbo/p1', sessionId: 'old111', launchedAt: h.at(), restarts: 0, notified: {}, mode: 'full', forceRelaunch: true } } };
  const s = await tick(prev, h.ctx);
  assert.equal(h.launched.length, 0);
  assert.deepEqual([s.finished, Object.keys(s.lanes)], [true, ['1']]);
  assert.deepEqual(h.notes.map((x) => x.key), ['milestonePrepared']);
});

test('review I7: a follow-up needs-owner (L2 wrote the lane record needs-owner) reaches the owner once', async () => {
  const h = lanesHarness({ phases: [P('1')], merge: mergeFrom([{ outcome: 'merged' }]), followUp: () => ({ outcome: 'needs-owner', reason: 'CI timed out' }) });
  let s = await tick(freshLanes(), h.ctx);
  writeLaneStatus(h.root, '1', 'ready', { at: h.at() });
  h.agentOf('1').state = 'blocked';
  s = await tick(s, h.ctx);
  writeLaneStatus(h.root, '1', 'needs-owner', { at: h.at(), reason: 'CI timed out' });
  for (let i = 0; i < 3; i++) {
    h.advance(1);
    s = await tick(s, h.ctx);
  }
  assert.deepEqual(h.notes.map((x) => x.key), ['laneNeedsOwner']);
});

// ---- Stage 4 integration ----

test('integration: a job that failed in the supervisor (its session failed, or it could not launch) has its record failed, so the next start does not queue it again (L3 D12)', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2'), P('3')], jobs: (options, hh) => hh.jobList });
  h.jobList = [{ kind: 'prep', phase: '2' }];
  let s = await tick(freshLanes(), h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['1', 'prep-2']);
  h.jobList = [];
  h.agentOf('prep-2').state = 'failed';
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(s.jobsFailed['prep-2'].why, 'failed');
  assert.equal(readJobStatus(h.root, { kind: 'prep', phase: '2' })?.status, 'failed');
  // a record that says failed already (the session's own) keeps its reason
  writeJobStatus(h.root, { kind: 'annotate', phase: null }, 'failed', { reason: 'the analysis was refused twice' });
  h.jobList = [{ kind: 'annotate', phase: null }];
  h.launchFail = () => 'claude --bg failed: boom';
  for (let i = 0; i < 10 && !s.jobsFailed?.annotate; i++) {
    h.advance(1);
    s = await tick(s, h.ctx);
    h.jobList = [];
  }
  assert.ok(s.jobsFailed?.annotate, h.logs.slice(-5).join('\n'));
  assert.equal(s.lanes.annotate, undefined);
  assert.equal(readJobStatus(h.root, { kind: 'annotate', phase: null })?.reason, 'the analysis was refused twice');
  assert.equal(readJobStatus(h.root, { kind: 'annotate', phase: null })?.status, 'failed');
});

test('integration: a job session gets the lane temp dir in jobPrompts (the TMP rule of its system prompt)', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2')], jobs: (options, hh) => hh.jobList });
  const seen = [];
  const prompts = h.ctx.deps.jobPrompts;
  h.ctx.deps.jobPrompts = (a) => { seen.push(a.lane); return prompts(a); };
  h.jobList = [{ kind: 'prep', phase: '2' }];
  await tick(freshLanes(), h.ctx);
  assert.equal(seen.length, 1);
  assert.equal(typeof seen[0].tmpDir, 'string');
  assert.equal(seen[0].tmpDir, h.launched.find((l) => l.name.includes('prep')).tmpDir);
});

test('integration (reconcile R12): an annotate job that needs the owner is notified as the pseudo-phase annotate (titled Lane markup), not "- (annotate)"', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2')], jobs: (options, hh) => hh.jobList, finish: () => ({ outcome: 'needs-owner', reason: 'the markup needs you' }) });
  h.jobList = [{ kind: 'annotate', phase: null }];
  let s = await tick(freshLanes(), h.ctx);
  h.jobList = [];
  writeLaneStatus(h.root, 'annotate', 'annotated', { at: h.at() });
  h.agentOf('annotate').state = 'blocked';
  h.advance(1);
  s = await tick(s, h.ctx);
  const note = h.notes.find((x) => x.key === 'laneNeedsOwner');
  assert.equal(note?.vars.phase, 'annotate', JSON.stringify(h.notes));
});

test('integration: a refused or diverged push or a CI timeout after the merge is told to the owner once, by the push work; followUpStep does not notify again, but does for its other needs-owner reasons', async () => {
  const follow = [
    { outcome: 'needs-owner', reason: 'refused: a.log (forbidden name *.log); nothing was pushed', notified: true },
    { outcome: 'needs-owner', reason: 'diverged: origin/main has commits this checkout does not have; nothing was pushed', notified: true },
    { outcome: 'needs-owner', reason: 'pushed abc · CI timeout: no result within push.ci_timeout_minutes', notified: true },
    { outcome: 'needs-owner', reason: 'something else needs you' },
    { outcome: 'released' },
  ];
  const h = lanesHarness({ phases: [P('1')], followUp: () => follow.shift(), merge: mergeFrom([{ outcome: 'merged' }]) });
  let s = await tick(freshLanes(), h.ctx);
  writeLaneStatus(h.root, '1', 'ready', { at: h.at() });
  h.agentOf('1').state = 'blocked';
  s = await tick(s, h.ctx);
  for (let i = 0; i < 5; i++) s = await tick(s, h.ctx);
  assert.deepEqual(h.notes.filter((x) => x.key === 'laneNeedsOwner').map((x) => x.vars.reason), ['something else needs you']);
  assert.ok(h.logs.some((l) => l.includes('diverged') && l.includes('the push work told the owner')), h.logs.join('\n'));
  assert.deepEqual(s.lanes, {});
});

test('a phase lane released after its merge starts its cost measurement once (Stage 6 M)', async () => {
  const h = lanesHarness({ phases: [P('1')], merge: mergeFrom([{ outcome: 'merged' }]) });
  const calls = [];
  h.ctx.deps.phaseCost = (p) => calls.push(p);
  const asked = [];
  h.ctx.deps.jobSessions = (id, cwd) => {
    asked.push([id, cwd]);
    return [id, 'fork-1'];
  };
  let s = await tick(freshLanes(), h.ctx);
  writeLaneStatus(h.root, '1', 'ready', { at: h.at() });
  h.agentOf('1').state = 'blocked';
  for (let i = 0; i < 4 && Object.keys(s.lanes).length; i++) {
    h.advance(1);
    s = await tick(s, h.ctx);
  }
  assert.deepEqual(s.lanes, {});
  assert.deepEqual(calls, ['1']);
  assert.deepEqual(asked, [['s1', h.slots[0].path]], 'the job state is read in the lane\'s slot, before its rm');
  assert.ok(h.logs.includes('phase 1 job s1 sessions fork-1'), h.logs.join('\n'));
  s = await tick(s, h.ctx);
  assert.deepEqual(calls, ['1'], 'measured once');
});

// v0.11.5 (seen live 2026-12-03, Windows): «lane prep-44: temp directory not removed: … EPERM (in use?)»: the ended
// session still held the directory when its lane was dropped, and nothing tried again.
test('v0.11.5: a lane temp directory still held when its lane ends is tried again at the next ticks, at most 10 more times', async () => {
  const h = lanesHarness({ phases: [P('1', [], true)], jobs: (o, hh) => hh.jobList, finish: (lane, hh) => {
    hh.release(lane.slot, 'merged');
    return { outcome: 'merged' };
  } });
  h.jobList = [{ kind: 'prep', phase: '2' }, { kind: 'prep', phase: '3' }];
  let held = { 'prep-2': 2, 'prep-3': 99 };
  const tried = [];
  h.ctx.deps.removeLaneTmp = (root, key) => {
    tried.push(key);
    if ((held[key] ?? 0) > 0) {
      held[key] -= 1;
      throw new Error(`${key} not removed: EPERM (in use?)`);
    }
    return key;
  };
  let s = await tick(freshLanes(), h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['prep-2', 'prep-3']);
  h.jobList = [];
  for (const key of ['prep-2', 'prep-3']) {
    writeLaneStatus(h.root, key.slice(5), 'prepped', { at: h.at() });
    h.agentOf(key).state = 'blocked';
  }
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.deepEqual(s.lanes, {});
  assert.deepEqual(s.tmpLeft, { 'prep-2': { tries: 0 }, 'prep-3': { tries: 0 } });
  assert.ok(h.logs.includes('lane prep-2: temp directory not removed: prep-2 not removed: EPERM (in use?)'), h.logs.join('\n'));
  s = await tick(s, h.ctx);
  assert.deepEqual(s.tmpLeft, { 'prep-2': { tries: 1 }, 'prep-3': { tries: 1 } });
  s = await tick(s, h.ctx);
  assert.deepEqual(s.tmpLeft, { 'prep-3': { tries: 2 } });
  assert.ok(h.logs.includes('lane prep-2: its temp directory is removed now (try 3)'), h.logs.join('\n'));
  for (let i = 0; i < 12; i++) s = await tick(s, h.ctx);
  assert.equal(s.tmpLeft, undefined, 'bounded: given up');
  assert.equal(tried.filter((k) => k === 'prep-3').length, 11);
  assert.ok(h.logs.includes('lane prep-3: temp directory still not removed after 11 tries (prep-3 not removed: EPERM (in use?)); the next supervisor start sweeps it'), h.logs.join('\n'));
  assert.equal(h.logs.filter((l) => l.includes('prep-3') && l.includes('temp directory')).length, 2, 'logged when it failed and when given up, never per try');
  // a lane of the same key running again takes its directory back: never removed under it
  s = { ...s, tmpLeft: { 'prep-4': { tries: 0 } }, lanes: { 'prep-4': { key: 'prep-4', job: 'prep', phase: '4', slot: 1, slotPath: h.slots[0].path, sessionId: null, launch: 'new', launchedAt: null, restarts: 0, notified: {}, mode: 'full', blockedSince: null } } };
  const before = tried.length;
  s = await tick(s, h.ctx);
  assert.equal(s.tmpLeft, undefined);
  assert.equal(tried.slice(before).includes('prep-4'), false);
});

test('v0.11.5: the bundle of a merged phase\'s salvage branches that a slot prepare made is logged with its path', async () => {
  const h = lanesHarness({ phases: [P('1', [], true)], jobs: (o, hh) => hh.jobList });
  h.jobList = [{ kind: 'prep', phase: '42' }];
  const prepare = h.ctx.deps.slots.prepare;
  h.ctx.deps.slots.prepare = (slot, job) => ({ ...prepare(slot, job), salvaged: [{ phase: '39.1', bundle: '/run/salvage/p39.1-slot1-20261203T050000Z.bundle', branches: ['turbo-salvage/39.1-08-20261203T010203Z', 'turbo-salvage/39.1-08-20261203T010203Z-2'] }] });
  const s = await tick(freshLanes(), h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['prep-42']);
  assert.ok(h.logs.includes('slot 1: the salvage branches of phase 39.1, whose merge is over, are kept in /run/salvage/p39.1-slot1-20261203T050000Z.bundle and deleted (turbo-salvage/39.1-08-20261203T010203Z, turbo-salvage/39.1-08-20261203T010203Z-2)'), h.logs.join('\n'));
});

// #40: a failed prep or annotate job's commits a slot prepare kept aside (lib/slots.mjs keptAside): one line names the ref.
test('#40: the commits of a failed prep job a slot prepare kept aside are logged once with their kept ref; the slot takes the job', async () => {
  const h = lanesHarness({ phases: [P('1', [], true)], jobs: (o, hh) => hh.jobList });
  h.jobList = [{ kind: 'annotate', phase: null }];
  const prepare = h.ctx.deps.slots.prepare;
  const kept = { ref: 'refs/turbo/kept/prep-48-20261205T030000Z', branch: 'turbo/prep-48', job: 'prep-48', tip: 'c'.repeat(40) };
  h.ctx.deps.slots.prepare = (slot, job) => ({ ...prepare(slot, job), kept });
  const s = await tick(freshLanes(), h.ctx);
  assert.deepEqual(Object.keys(s.lanes), ['annotate']);
  const line = `slot 1: the failed prep-48 job's commits on turbo/prep-48 touch only what that job may change, or .planning/STATE.md; kept under refs/turbo/kept/prep-48-20261205T030000Z (git log refs/turbo/kept/prep-48-20261205T030000Z in ${h.slots[0].path})`;
  assert.deepEqual(h.logs.filter((l) => l.includes('refs/turbo/kept')), [line], h.logs.join('\n'));
  assert.deepEqual(h.notes, []);
  // a refusal after the keep (a failed install, say) still names the kept ref, once
  const r = lanesHarness({ phases: [P('1', [], true)], jobs: (o, hh) => hh.jobList });
  r.jobList = [{ kind: 'annotate', phase: null }];
  r.ctx.deps.slots.prepare = () => {
    throw Object.assign(new Error('npm ci in the project root failed in slot 1'), { name: 'SlotRefused', code: 'install', kept });
  };
  await tick(freshLanes(), r.ctx);
  assert.deepEqual(r.logs.filter((l) => l.includes('refs/turbo/kept')), [line.replace(h.slots[0].path, r.slots[0].path)], r.logs.join('\n'));
  assert.ok(r.logs.includes('slot 1 refused annotate: npm ci in the project root failed in slot 1'), r.logs.join('\n'));
});

test('v0.11.5: the daemon start sweeps the lane temp directories no lane uses: kept for the lanes it takes up, the last run recorded and the slots\' jobs', () => {
  const h = lanesHarness({ phases: [P('1')] });
  h.slots[1].job = { kind: 'phase', phase: '7', branch: 'turbo/p7', state: 'active' };
  let inUse = null;
  h.ctx.deps.sweepLaneTmp = (root, keys) => {
    inUse = [...keys].sort();
    return { removed: ['pannotate', 'pprep-44'], kept: ['pprep-45 (pprep-45 not removed: EPERM (in use?))'] };
  };
  sweepLeftoverTmp(h.ctx, { prev: { lanes: { 3: {}, 'prep-5': {} }, lane: { phase: 9 } }, initial: { lanes: { 3: {}, annotate: {} } } });
  assert.deepEqual(inUse, ['3', '7', '9', 'annotate', 'prep-5']);
  assert.deepEqual(h.logs, ['lane temp directories no lane uses removed: pannotate, pprep-44', 'lane temp directories kept: pprep-45 (pprep-45 not removed: EPERM (in use?))']);
  h.ctx.deps.sweepLaneTmp = () => { throw new Error('boom'); };
  sweepLeftoverTmp(h.ctx, {});
  assert.equal(h.logs.at(-1), 'lane temp directories not swept: boom');
});

// A live run's reader, 2026-12-24: CI went red after the merge, the lane's session was woken to fix it, and its record
// stays the merged ready one for the whole fix (turbo-phase writes none before its next ready). Read as a lane that waits
// for CI, its session was never looked at again: no wait for the usage limit, no wake, no relaunch, no word.
function mergedRed() {
  const h = lanesHarness({
    phases: [P('1')],
    merge: (lane, hh) => {
      const rec = readLaneStatus(hh.root, '1');
      if (hh.mergeStates['1']?.readyAt === rec.at) return { outcome: 'wait', reason: 'handled already' };
      hh.phases[0].complete = true;
      hh.mergeStates['1'] = { state: 'merged', readyAt: rec.at, ciRed: null };
      return { outcome: 'merged' };
    },
    // as lib/merge.mjs: red is said once per commit, then the phase is waited for
    followUp: (lane, hh) => {
      const mr = hh.mergeStates['1'];
      if (!hh.red) return { outcome: 'wait', reason: 'CI is still running' };
      if (mr.ciRed === hh.red) return { outcome: 'wait', reason: 'phase 1 fixes it' };
      mr.ciRed = hh.red;
      return { outcome: 'ci-red', sha: hh.red };
    },
  });
  h.toMerged = async () => {
    let s = await tick(freshLanes(), h.ctx);
    h.advance(1);
    writeLaneStatus(h.root, '1', 'ready', { at: h.at() });
    h.agentOf('1').state = 'blocked';
    h.advance(1);
    s = await tick(s, h.ctx);
    assert.equal(h.mergeStates['1'].state, 'merged');
    h.advance(1);
    return s;
  };
  return h;
}

test('a lane woken for red CI is looked after like any lane: its usage limit is waited out, and a session that is gone is replaced; one that waits for CI is left alone', async () => {
  const h = mergedRed();
  let s = await h.toMerged();
  for (let i = 0; i < 5; i++) {
    h.advance(20);
    s = await tick(s, h.ctx);
  }
  assert.deepEqual([h.resumed.length, h.launched.length, h.notes], [0, 1, []], 'nothing is owed while CI runs');
  h.red = 'b'.repeat(40);
  s = await tick(s, h.ctx);
  assert.deepEqual(h.resumed.map((r) => r.prompt), [inboxWakePrompt({ phase: '1', turboRun: 'node x', kind: 'ci-red' })]);
  h.agentOf('1').state = 'working';
  h.advance(5);
  s = await tick(s, h.ctx);
  // the usage limit ends its turn in the middle of the fix
  const stop = { resets: '9am (UTC)', atMs: Date.parse(h.at()) };
  h.ctx.deps.lanes.limit = (id, sinceMs) => (stop.atMs > sinceMs ? { limit: 'weekly', ...stop } : null);
  h.agentOf('1').state = 'blocked';
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(s.lanes['1'].limit?.until, '2026-01-01T09:01:00.000Z', h.logs.join('\n'));
  // after the reset its session is gone (a crash): a new one goes on, and no merge of the old ready record is asked for
  h.ctx.deps.lanes.limit = () => null;
  h.agents = [];
  delete s.lanes['1'].limit;
  h.advance(600);
  s = await tick(s, h.ctx);
  assert.deepEqual([h.launched.length, h.launched.at(-1).prompt.startsWith('Resume phase 1.')], [2, true]);
  assert.deepEqual(h.merges, ['1']);
});

test('a supervisor that starts while a lane fixes red CI relaunches its lost session; the owner\'s resume does too', async () => {
  const h = mergedRed();
  let s = await h.toMerged();
  h.red = 'b'.repeat(40);
  s = await tick(s, h.ctx);
  h.agents = []; // a reboot
  h.advance(30);
  s = await tick({ ...s, takeover: true }, h.ctx);
  assert.equal(h.launched.length, 2, h.logs.join('\n'));
  s.lanes['1'].forceRelaunch = true;
  h.advance(1);
  const again = [];
  const follow = h.ctx.deps.mergeFollowUp;
  h.ctx.deps.mergeFollowUp = (ctx, lane, opts) => {
    again.push(opts?.again === true);
    return follow(ctx, lane, opts);
  };
  s = await tick(s, h.ctx);
  assert.equal(h.launched.length, 3, h.logs.join('\n'));
  assert.equal(s.lanes['1'].forceRelaunch, false);
  assert.deepEqual(again, [true], 'the follow-up hears of the resume too: a push that stopped meanwhile is asked for again');
});

// The same reader: the merge says «integrate again» or «CI is red» once per ready record, and the wake it asks for lived
// only in the tick's copy of the state. A stop of the supervisor in that tick (a reboot, turbo-run stop) lost the wake,
// and the lane waited on a decision already taken for good.
test('a wake the merge asked for survives a supervisor that stopped before its state was written: reintegrate and ci-red', async () => {
  let handled = null;
  const h = lanesHarness({
    phases: [P('1')],
    merge: (lane, hh) => {
      const rec = readLaneStatus(hh.root, '1');
      if (handled === rec.at) return { outcome: 'wait', reason: "phase 1's ready record was handled already (reintegrate)" };
      handled = rec.at;
      hh.mergeStates['1'] = { state: 'reintegrate', readyAt: rec.at };
      return { outcome: 'reintegrate', reason: 'main moved' };
    },
  });
  let s = await tick(freshLanes(), h.ctx);
  h.advance(1);
  writeLaneStatus(h.root, '1', 'ready', { at: h.at() });
  h.agentOf('1').state = 'blocked';
  h.advance(1);
  await tick(s, h.ctx); // its state never reached the disk, nor did its wake reach the session
  h.resumed.length = 0;
  h.advance(1);
  s = await tick({ ...s, takeover: true }, h.ctx);
  assert.deepEqual(h.resumed.map((r) => r.prompt), [inboxWakePrompt({ phase: '1', turboRun: 'node x', kind: 'reintegrate' })]);
  h.advance(1);
  s = await tick(s, h.ctx);
  h.advance(1);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 1, 'once it was woken nothing is owed');

  const r = mergedRed();
  s = await r.toMerged();
  r.red = 'b'.repeat(40);
  await tick(s, r.ctx);
  r.resumed.length = 0;
  r.advance(1);
  s = await tick({ ...s, takeover: true }, r.ctx);
  assert.deepEqual(r.resumed.map((x) => x.prompt), [inboxWakePrompt({ phase: '1', turboRun: 'node x', kind: 'ci-red' })]);
  r.advance(1);
  s = await tick(s, r.ctx);
  assert.equal(r.resumed.length, 1);
});

// The same reader (claude rm of a live session failed six times in one morning, 2026-10-14): a job that ended released its
// slot, its session could not be removed, and the lane went back into the state. The scheduler gave the free slot to a
// phase, and the next step of the old job released that slot once more, with the phase at work in it.
for (const how of ['its record says failed', 'the job module says merged']) {
  test(`a job whose session cannot be removed at once releases its slot once (${how}): the phase that got the slot meanwhile keeps it`, async () => {
    const h = lanesHarness({
      phases: [P('1'), P('2'), P('3', ['1'])], slots: 2, lanes: annotated({ 1: A('a/**'), 2: A('b/**'), 3: A('c/**') }),
      jobs: (options, hh) => hh.jobList,
      finish: (lane, hh) => { hh.release(lane.slot, 'merged'); return { outcome: 'merged' }; },
    });
    h.jobList = [{ kind: 'prep', phase: '3' }];
    h.holds = [];
    const all = h.phases;
    h.phases = [all[0], all[2]];
    let s = await tick(freshLanes(), h.ctx);
    assert.deepEqual(Object.keys(s.lanes), ['1', 'prep-3']);
    h.jobList = [];
    h.phases = all; // phase 2 waits for a slot now
    writeLaneStatus(h.root, '3', how === 'its record says failed' ? 'failed' : 'prepped', { at: h.at() });
    const job = h.agentOf('prep-3');
    job.state = 'blocked';
    const rm = h.ctx.deps.claude.rm;
    let refused = 0;
    h.ctx.deps.claude.rm = (id) => {
      if (id === job.id && refused++ < 2) throw new Error('claude rm failed: timed out after 30 s');
      return rm(id);
    };
    for (let i = 0; i < 4; i++) {
      h.advance(1);
      s = await tick(s, h.ctx);
    }
    assert.equal(refused > 2, true, 'the removal is tried until it goes through');
    assert.deepEqual(Object.keys(s.lanes), ['1', '2']);
    assert.deepEqual([h.slots[1].job.phase, h.slots[1].job.kind, h.slots[1].job.state], ['2', 'phase', 'active'], JSON.stringify(h.released));
    assert.equal(h.released.length, 1);
    assert.ok(resumableLanes(s, null, h.ctx)['2'], 'a restart takes phase 2 up in its slot');
  });
}
