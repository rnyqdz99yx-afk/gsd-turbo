import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { COMPLETE_SUBJECT, NEXT_ACTION, completeByHand, fakeGsd, finishPhase, fixOnMain, gapLane, laneProject, mergeCtx, reportReady } from './helpers/lane-merge.mjs';
import { lanesHarness, P } from './helpers/lanes.mjs';
import * as merge from '../lib/merge.mjs';
import { mergeState } from '../lib/merge.mjs';
import { tick } from '../lib/supervisor.mjs';
import { requestResume } from '../lib/attend.mjs';
import { readLaneStatus, writeLaneStatus } from '../lib/run-status.mjs';
import { unreadInbox } from '../lib/inbox.mjs';
import { writeJsonAtomic } from '../lib/fsx.mjs';
import { recordFile } from '../lib/push.mjs';

// Issue #12 (seen live twice), through the supervisor: the real merge (lib/merge.mjs), real git and the
// fake gsd-tools; the lane is a build lane whose process ended after it reported ready. Live, the owner's resume
// relaunched the build three times («resumes at step close» … «closed» within milliseconds), noProgress stopped the lane
// and the run halted. Both ways out the owner took by hand are modelled.

const completes = (calls) => calls.filter((c) => c === 'query phase.complete 3').length;

// A relaunched build finds its close done and its process ends at once.
function fakeBuild() {
  let pid = 4300;
  const b = {
    calls: [], live: new Set(),
    pathFor: () => ({ build: true, why: '' }),
    running: () => null,
    launch: (o) => { b.calls.push(['launch', o]); pid += 1; return { pid }; },
    alive: (l) => b.live.has(l.pid),
    stop: (l) => { b.calls.push(['stop', l.pid]); b.live.delete(l.pid); },
  };
  return b;
}
const launches = (b) => b.calls.filter((c) => c[0] === 'launch').length;

function supervised(p, m) {
  const h = lanesHarness({ phases: [P('3')], slots: 1, maxLanes: 1, merge: () => ({ outcome: 'wait' }) });
  const b = fakeBuild();
  h.ctx.root = p.root;
  h.ctx.config = { ...h.ctx.config, ...m.ctx.config };
  Object.assign(h.ctx.deps, {
    mergeReady: async (ctx, lane, opts) => { h.merges.push(opts?.again ? 'again' : 'ready'); return merge.mergeReady(ctx, lane, opts); },
    mergeFollowUp: merge.mergeFollowUp, mergeState: merge.mergeState, mergeHolds: merge.mergeHolds,
    gitAt: m.ctx.deps.gitAt, git: m.ctx.deps.git, gsd: m.ctx.deps.gsd, stateSync: m.ctx.deps.stateSync, mergeLockWaitMs: 200,
    build: b,
  });
  // the harness's slot 1 holds phase 3, as laneProject's real slot does
  h.slots[0].job = { kind: 'phase', phase: '3', branch: 'turbo/p3', state: 'active' };
  const s = { lanesMode: 'slots', finished: false, halted: false, lanes: { 3: { key: '3', job: 'phase', phase: '3', slot: 1, slotPath: p.slot, branch: 'turbo/p3', sessionId: null, path: 'build', pid: 4242, launchedAt: h.at(), restarts: 0, notified: {}, mode: 'full', blockedSince: null } } };
  return { h, b, s };
}

// The ticks up to the hold: the lane's ready record merged by the supervisor, GSD's refusal told to the owner once,
// and nothing more while nobody resumes it
async function toHold(p, h, s) {
  gapLane(p);
  h.advance(1);
  let st = await tick(s, h.ctx);
  assert.equal(mergeState(p.root, '3').state, 'needs-owner');
  for (let i = 0; i < 5; i++) {
    h.advance(1);
    st = await tick(st, h.ctx);
  }
  assert.deepEqual(h.notes.filter((x) => x.key === 'laneNeedsOwner').map((x) => x.vars.phase), ['3']);
  return st;
}

test('way out (i): a resume while still not passed relaunches nothing and halts nothing; after the fix on main the resume completes the phase and releases it', async () => {
  const p = laneProject();
  const calls = [];
  const m = mergeCtx(p, { gsd: fakeGsd({ calls }) });
  const { h, b, s } = supervised(p, m);
  let st = await toHold(p, h, s);
  // turbo-run resume 3 with the supervisor running (F5): the redo, never the build's finished close
  requestResume(p.root, '3');
  for (let i = 0; i < 2 + h.ctx.config.max_restarts_without_progress * 2; i++) {
    h.advance(1);
    st = await tick(st, h.ctx);
  }
  assert.equal(launches(b), 0, 'the finished close is never relaunched');
  assert.equal(st.halted, false);
  assert.equal(st.lanes['3'].halted, undefined, 'no noProgress');
  assert.deepEqual(h.merges, ['ready', 'again'], 'a held merge is not asked again at every check; one redo per resume');
  const told = h.notes.filter((x) => x.key === 'mergeCloseWaits');
  assert.deepEqual(told.map((x) => [x.vars.phase, x.vars.action]), [['3', NEXT_ACTION.gaps_found]]);
  assert.equal(completes(calls), 1);
  // the owner's fix on main, then turbo-run resume 3 again
  fixOnMain(p);
  requestResume(p.root, '3');
  h.advance(1);
  st = await tick(st, h.ctx);
  assert.equal(mergeState(p.root, '3').state, 'merged');
  assert.equal(p.inMain('log', '-1', '--format=%s'), COMPLETE_SUBJECT);
  h.phases[0].complete = true;
  h.advance(1);
  st = await tick(st, h.ctx);
  assert.deepEqual(st.lanes, {}, 'released after the merge (push off) and dropped as done');
  assert.equal(mergeState(p.root, '3').state, 'released');
  assert.deepEqual(h.notes.filter((x) => x.key === 'phaseDone').map((x) => x.vars.phase), ['3']);
  assert.equal(launches(b), 0);
  assert.equal(completes(calls), 2);
});

for (const resumedFirst of [false, true]) {
  test(`way out (ii): fixed and completed on main by hand, then lane-status 3 done${resumedFirst ? ', after a resume that found it not passed' : ''}: the slot is released as merged, nothing relaunched`, async () => {
    const p = laneProject();
    const calls = [];
    const m = mergeCtx(p, { gsd: fakeGsd({ calls }) });
    const { h, b, s } = supervised(p, m);
    let st = await toHold(p, h, s);
    if (resumedFirst) {
      requestResume(p.root, '3');
      h.advance(1);
      st = await tick(st, h.ctx);
      assert.equal(h.notes.filter((x) => x.key === 'mergeCloseWaits').length, 1);
    }
    fixOnMain(p);
    completeByHand(p);
    h.phases[0].complete = true;
    h.advance(1);
    writeLaneStatus(p.root, '3', 'done', { reason: 'closed by hand', at: h.at() });
    h.advance(1);
    st = await tick(st, h.ctx);
    assert.deepEqual(st.lanes, {});
    assert.deepEqual(h.released, [[1, 'merged']]);
    assert.ok(h.logs.includes('phase 3 is done without a merge (closed outside turbo, or found closed by its lane): slot 1 released (merged)'), h.logs.join('\n'));
    assert.equal(launches(b), 0);
    assert.equal(completes(calls), 1, 'no phase.complete after the owner\'s');
    assert.equal(st.halted, false);
    // v0.11.5 (seen live 2026-12-03): the merge record stays held after the merge; with the phase complete in GSD its
    // merge counts as over, so its salvage branches may leave their slot (lib/slots.mjs prepareSlot salvageDone)
    assert.equal(mergeState(p.root, '3').state, 'needs-owner');
    assert.equal(merge.mergeSettled(mergeState(p.root, '3'), () => true), true);
    assert.equal(merge.mergeSettled(mergeState(p.root, '3'), () => false), false, 'not complete in GSD: still blocking');
  });
}

test('v0.11.5: mergeSettled: released, merged with its complete commit, or held after the merge while GSD lists the phase finished', () => {
  const asked = [];
  const finished = (v) => () => (asked.push(v), v);
  assert.equal(merge.mergeSettled({ state: 'released' }, finished(false)), true);
  assert.equal(merge.mergeSettled({ state: 'merged', completed: true }, finished(false)), true);
  assert.equal(merge.mergeSettled({ state: 'merged' }, finished(true)), false, 'merged, not completed: push and CI pending is no end');
  assert.equal(merge.mergeSettled({ state: 'needs-owner', afterMerge: true }, finished(true)), true);
  assert.equal(merge.mergeSettled({ state: 'needs-owner', afterMerge: false }, finished(true)), false, 'nothing was merged');
  assert.equal(merge.mergeSettled({ state: 'reintegrate' }, finished(true)), false);
  assert.deepEqual(asked, [true], 'GSD is asked only for a held merge');
  // v0.13.2: closed outside turbo, no merge record: GSD's word decides, or its salvage branches block the slot for good
  assert.equal(merge.mergeSettled(null, finished(true)), true);
  assert.equal(merge.mergeSettled(null, finished(false)), false);
  assert.deepEqual(asked, [true, true, false]);
});

// v0.13.2 (the hunt of 2026-12-24), #12's loop on the other side of the merge: git refused the merge itself (a file of
// the user, not in git, lay where the phase adds one). The user put it away and resumed; the ready record was gone with
// the resume, the relaunched build found its close done and ended at once, three times: noProgress, the run halted, and
// the finished phase never reached main.
async function toFailedMerge(p, h, s) {
  finishPhase(p);
  reportReady(p);
  p.writeMain('src/feature.js', 'a file of the user, not in git\n');
  h.advance(1);
  let st = await tick(s, h.ctx);
  assert.deepEqual([mergeState(p.root, '3').state, mergeState(p.root, '3').afterMerge], ['needs-owner', false]);
  h.advance(1);
  st = await tick(st, h.ctx);
  const told = h.notes.filter((x) => x.key === 'laneNeedsOwner');
  assert.equal(told.length, 1, 'told once');
  return { st, reason: told[0].vars.reason };
}
const putAway = (p) => fs.renameSync(path.join(p.root, 'src', 'feature.js'), path.join(p.root, 'mine.js'));

test('a merge that failed before it reached main: the resume merges the same ready record again; nothing is relaunched, nothing halts', async () => {
  const p = laneProject();
  const m = mergeCtx(p);
  const { h, b, s } = supervised(p, m);
  let { st, reason } = await toFailedMerge(p, h, s);
  assert.match(reason, /src\/feature\.js/, 'the card names the file in the way');
  // a resume while the file still lies there: told again, no relaunch
  requestResume(p.root, '3');
  for (let i = 0; i < 6; i++) { h.advance(1); st = await tick(st, h.ctx); }
  assert.equal(launches(b), 0);
  assert.deepEqual([st.halted, st.lanes['3'].halted], [false, undefined]);
  assert.equal(h.notes.filter((x) => x.key === 'laneNeedsOwner').length, 2, 'once per resume');
  assert.equal(readLaneStatus(p.root, '3').status, 'ready', 'the lane reads as finished and waiting');
  putAway(p);
  requestResume(p.root, '3');
  h.advance(1);
  st = await tick(st, h.ctx);
  assert.equal(mergeState(p.root, '3').state, 'merged');
  assert.equal(p.inMain('show', 'HEAD:src/feature.js'), 'export const feature = 1;');
  h.phases[0].complete = true;
  h.advance(1);
  st = await tick(st, h.ctx);
  assert.deepEqual(st.lanes, {});
  assert.equal(launches(b), 0, 'the finished close is never relaunched');
});

test('a merge that failed before it reached main while main moved on: the resume sends the lane to integrate again, once', async () => {
  const p = laneProject();
  const { h, b, s } = supervised(p, mergeCtx(p));
  let { st } = await toFailedMerge(p, h, s);
  putAway(p);
  p.writeMain('src/other.js', 'export const other = 1;\n');
  p.commitMain('feat: elsewhere');
  requestResume(p.root, '3');
  h.advance(1);
  st = await tick(st, h.ctx);
  assert.equal(mergeState(p.root, '3').state, 'reintegrate');
  assert.equal(launches(b), 1, 'the build is started to read its inbox');
  assert.deepEqual(unreadInbox(p.root, '3').map((x) => x.kind), ['reintegrate']);
  assert.equal(st.lanes['3'].forceRelaunch ?? false, false);
});

test('a merge that failed before it reached main while the lane\'s own branch moved on: the resume relaunches the lane, once', async () => {
  const p = laneProject();
  const { h, b, s } = supervised(p, mergeCtx(p));
  let { st } = await toFailedMerge(p, h, s);
  putAway(p);
  p.writeSlot('src/more.js', 'export const more = 1;\n');
  p.commitSlot('feat(03): one more thing, by hand');
  requestResume(p.root, '3');
  h.advance(1);
  st = await tick(st, h.ctx);
  assert.equal(launches(b), 1, 'its close runs again and reports the new tip');
  assert.equal(merge.needsNewReady(mergeState(p.root, '3')), true);
  assert.equal(p.inMain('rev-list', '--merges', '--count', 'HEAD'), '0');
  assert.equal(st.lanes['3'].forceRelaunch ?? false, false);
});

test('a resume of a merge a stop cut short before it reached main redoes it from its record', async () => {
  const p = laneProject();
  const { h, b, s } = supervised(p, mergeCtx(p));
  finishPhase(p);
  reportReady(p);
  const rec = readLaneStatus(p.root, '3');
  writeJsonAtomic(merge.mergeFile(p.root, '3'), { v: 1, phase: '3', state: 'merging', readyAt: rec.at, laneHead: rec.head, base: rec.base, slot: 1, branch: 'turbo/p3', mergeSha: null, rounds: 0, afterMerge: false });
  requestResume(p.root, '3');
  h.advance(1);
  await tick(s, h.ctx);
  assert.equal(mergeState(p.root, '3').state, 'merged');
  assert.equal(launches(b), 0);
});

// v0.13.2: the phase that had this number in an earlier milestone: its merge failed before it reached main, the user merged
// and closed it by hand, and its merge record stayed. The new lane's first resume read it as its own.
test('a resume never redoes the failed merge of an earlier phase of the same number: its lane is relaunched, nothing reads as merged', async () => {
  const p = laneProject();
  const { h, b, s } = supervised(p, mergeCtx(p));
  const old = p.inMain('rev-parse', 'HEAD');
  const rec = { v: 1, phase: '3', state: 'needs-owner', readyAt: '2025-12-01T00:00:00.000Z', laneHead: old, base: old, slot: 1, branch: 'turbo/p3', mergeSha: null, rounds: 0, afterMerge: false, outcome: 'needs-owner', reason: 'merging phase 3 into main failed: changed files are in the way: a.js; nothing was merged' };
  writeJsonAtomic(merge.mergeFile(p.root, '3'), rec);
  requestResume(p.root, '3');
  h.advance(1);
  const st = await tick(s, h.ctx);
  assert.equal(launches(b), 1, h.logs.join('\n'));
  assert.equal(st.lanes['3'].forceRelaunch ?? false, false);
  assert.deepEqual(mergeState(p.root, '3'), rec, 'the old record is left as it was');
  assert.equal(readLaneStatus(p.root, '3').status, 'running');
  assert.deepEqual(h.notes, []);
});

// v0.13.2: the same phase had been completed once (its CI turned red, and the merge of the fix was the one git refused).
test('the merge record of an earlier phase of the same number never makes the new one look completed: GSD completes it', async () => {
  const p = laneProject();
  const calls = [];
  const { h, s } = supervised(p, mergeCtx(p, { gsd: fakeGsd({ calls }) }));
  const old = p.inMain('rev-parse', 'HEAD');
  writeJsonAtomic(merge.mergeFile(p.root, '3'), { v: 1, phase: '3', state: 'needs-owner', readyAt: '2025-12-01T00:00:00.000Z', laneHead: old, base: old, slot: 1, branch: 'turbo/p3', mergeSha: null, rounds: 2, completed: true, afterMerge: false, outcome: 'needs-owner', reason: 'merging phase 3 into main failed: changed files are in the way: a.js; nothing was merged' });
  finishPhase(p);
  reportReady(p);
  h.advance(1);
  await tick(s, h.ctx);
  const mr = mergeState(p.root, '3');
  assert.deepEqual([completes(calls), mr.state, mr.completed, mr.completeSha === p.inMain('rev-parse', 'HEAD')], [1, 'merged', true, true]);
  assert.ok(p.inMain('log', '--format=%s', '-2').split('\n').includes(COMPLETE_SUBJECT));
  assert.match(fs.readFileSync(path.join(p.root, '.planning', 'ROADMAP.md'), 'utf8'), /Phase 3 complete/);
});

// The lane merged with push on (this project has no remote): the push record is written as the push work leaves it.
async function mergedLane(p, h, s) {
  finishPhase(p);
  reportReady(p);
  h.advance(1);
  const st = await tick(s, h.ctx);
  assert.equal(mergeState(p.root, '3').state, 'merged');
  const { pushRequestId, finalSha } = mergeState(p.root, '3');
  const push = (outcome, fields = {}, id = pushRequestId) => writeJsonAtomic(recordFile(p.root, '3'), { requestId: id, phase: '3', remote: 'origin', branch: 'main', at: h.at(), outcome, sha: finalSha, ...fields });
  const pushed = (state, id = pushRequestId) => push('pushed', { lastPush: { requestId: id, sha: finalSha, branch: 'main', remote: 'origin', at: h.at(), ci: { state, since: h.at(), runs: [] } } }, id);
  return { st, push, pushed };
}
const CI = { mode: 'after-phase', ci: 'github' };

test('a stop of the push that is over is never told again: no «needs the owner» and no «merge waits» once the push went through', async () => {
  const p = laneProject();
  const { h, b, s } = supervised(p, mergeCtx(p, { push: CI }));
  h.ctx.deps.gh = () => JSON.stringify([{ databaseId: 1, name: 'CI', status: 'in_progress', conclusion: '' }]);
  let { st, push, pushed } = await mergedLane(p, h, s);
  push('refused', { findings: [{ file: 'a.log', kind: 'forbidden name *.log' }], scan: 4 });
  h.advance(1);
  st = await tick(st, h.ctx);
  assert.equal(readLaneStatus(p.root, '3').status, 'needs-owner');
  // the owner allowed it and the push work pushed; CI runs
  pushed('pending');
  h.notes.length = 0;
  h.logs.length = 0;
  for (let i = 0; i < 3; i++) { h.advance(1); st = await tick(st, h.ctx); }
  assert.deepEqual(h.notes.map((x) => x.key), []);
  assert.deepEqual(h.logs.filter((l) => /needs the owner|merge waits/.test(l)), []);
  assert.equal(launches(b), 0);
});

test('a resume of a merged phase asks for its push again and relaunches nothing, also while its CI still runs', async () => {
  const p = laneProject();
  const { h, b, s } = supervised(p, mergeCtx(p, { push: CI }));
  h.ctx.deps.gh = () => JSON.stringify([{ databaseId: 1, name: 'CI', status: 'in_progress', conclusion: '' }]);
  let { st, push, pushed } = await mergedLane(p, h, s);
  const id = mergeState(p.root, '3').pushRequestId;
  push('failed', { reason: 'no login' });
  h.advance(1);
  st = await tick(st, h.ctx);
  requestResume(p.root, '3');
  h.advance(1);
  st = await tick(st, h.ctx);
  const again = mergeState(p.root, '3').pushRequestId;
  assert.notEqual(again, id, 'a new request');
  pushed('pending', again);
  // the resume took the lane's ready record away; without it the finished build was relaunched until noProgress
  requestResume(p.root, '3');
  for (let i = 0; i < 8; i++) { h.advance(1); st = await tick(st, h.ctx); }
  assert.equal(launches(b), 0);
  assert.deepEqual([st.halted, st.lanes['3'].halted], [false, undefined]);
  assert.equal(mergeState(p.root, '3').pushRequestId, again, 'a running CI is waited for, not asked again');
  assert.equal(readLaneStatus(p.root, '3').status, 'ready');
});

test('a resume of a stopped push while the main folder is on another branch: the owner is told why, and the phase goes on saying that it waits for them (v0.13.2)', async () => {
  const p = laneProject();
  const { h, b, s } = supervised(p, mergeCtx(p, { push: CI }));
  let { st, push } = await mergedLane(p, h, s);
  const id = mergeState(p.root, '3').pushRequestId;
  push('failed', { reason: 'no login' });
  h.advance(1);
  st = await tick(st, h.ctx);
  p.inMain('checkout', '-q', '-b', 'side');
  requestResume(p.root, '3');
  for (let i = 0; i < 4; i++) { h.advance(1); st = await tick(st, h.ctx); }
  assert.deepEqual(h.notes.filter((x) => x.key === 'laneNeedsOwner').map((x) => x.vars.reason), ['the main checkout is on side, not on main: nothing was asked to be pushed; switch it back and resume again']);
  assert.deepEqual([readLaneStatus(p.root, '3').status, mergeState(p.root, '3').pushRequestId, launches(b)], ['needs-owner', id, 0]);
  assert.match(readLaneStatus(p.root, '3').reason, /no login/);
  // back on it, the next resume asks for the push
  p.inMain('checkout', '-q', 'main');
  requestResume(p.root, '3');
  h.advance(1);
  st = await tick(st, h.ctx);
  assert.notEqual(mergeState(p.root, '3').pushRequestId, id);
  assert.equal(readLaneStatus(p.root, '3').status, 'ready');
});

test('a resume of a merged phase whose CI is red relaunches its lane, which fixes it', async () => {
  const p = laneProject();
  const { h, b, s } = supervised(p, mergeCtx(p, { push: CI }));
  let { st, pushed } = await mergedLane(p, h, s);
  pushed('red');
  h.advance(1);
  st = await tick(st, h.ctx);
  assert.equal(launches(b), 1, 'the lane is started to fix it');
  writeLaneStatus(p.root, '3', 'needs-owner', { reason: 'CI red after 2 fix rounds', at: h.at() });
  h.advance(1);
  st = await tick(st, h.ctx);
  assert.equal(launches(b), 1);
  requestResume(p.root, '3');
  h.advance(1);
  await tick(st, h.ctx);
  assert.equal(launches(b), 2);
});
