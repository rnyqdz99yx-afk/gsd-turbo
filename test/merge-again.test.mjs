import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COMPLETE_SUBJECT, NEXT_ACTION, completeByHand, fakeGsd, finishPhase, fixOnMain, gapLane, laneOf, laneProject, mergeCtx, reportReady } from './helpers/lane-merge.mjs';
import { mergeFile, mergeReady, mergeState } from '../lib/merge.mjs';
import { handBack } from '../lib/attend.mjs';
import { readLaneStatus } from '../lib/run-status.mjs';
import { readJson, writeJsonAtomic } from '../lib/fsx.mjs';
import { requestFile } from '../lib/push.mjs';
import { tmpDir } from './helpers/tmp.mjs';

// Issue #12 (seen live twice): the supervisor merged a lane whose verification still had an open goal, GSD's
// phase.complete refused it, and the merge record said needs-owner («the merge stays»). turbo-run resume N then relaunched
// the lane's build, which found its close done and ended at once, three times: noProgress, and the run halted. The way
// out was by hand on main. Here the merge's redo (mergeReady with again) with real git and the fake gsd-tools; the
// supervisor's side is in supervisor-merge-held.test.mjs.

const completes = (calls) => calls.filter((c) => c === 'query phase.complete 3').length;

// The first decision: merged into main, then phase.complete refused (the verification is not passed).
async function heldAfterMerge(p, opts = {}) {
  gapLane(p);
  const calls = [];
  const m = mergeCtx(p, { gsd: fakeGsd({ calls }), ...opts });
  const r = await mergeReady(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'needs-owner', r.reason);
  assert.equal(r.reason, 'phase.complete failed after the merge of phase 3: gsd-tools query phase.complete failed: Error: Phase 3 verification is incomplete: status gaps_found; the merge stays');
  return { m, calls };
}

test('the hold after the merge is recorded as such; holds before any merge are not', async () => {
  const p = laneProject();
  await heldAfterMerge(p);
  assert.equal(mergeState(p.root, '3').afterMerge, true);
  // the merge-rounds card (nothing merged) is no hold after the merge: the lane is relaunched to read its answer
  const q = laneProject();
  finishPhase(q);
  const m = mergeCtx(q, { merge_rounds: 1 });
  const move = (n) => { q.writeMain(`src/m${n}.js`, `export const m = ${n};\n`); q.commitMain(`feat: m${n}`); };
  reportReady(q);
  move(1);
  assert.equal((await mergeReady(m.ctx, laneOf(q))).outcome, 'reintegrate');
  assert.equal(mergeState(q.root, '3').afterMerge, false);
  reportReady(q);
  move(2);
  assert.equal((await mergeReady(m.ctx, laneOf(q))).outcome, 'wait');
  assert.deepEqual([mergeState(q.root, '3').state, mergeState(q.root, '3').afterMerge], ['needs-owner', false]);
});

test('a resume while GSD still reports the verification not passed: the hold stays with GSD\'s next action; nothing is written, no second phase.complete', async () => {
  const p = laneProject();
  const { m, calls } = await heldAfterMerge(p);
  const ready = readLaneStatus(p.root, '3');
  // turbo-run resume 3: the ready record goes (handBack)
  handBack(p.root, '3', { phaseRoot: p.slot });
  assert.equal(readLaneStatus(p.root, '3'), null);
  assert.deepEqual([(await mergeReady(m.ctx, laneOf(p))).outcome], ['wait'], 'no ready record: the usual call waits');
  const head = p.inMain('rev-parse', 'HEAD');
  const r = await mergeReady(m.ctx, laneOf(p), { again: true });
  assert.equal(r.outcome, 'needs-owner');
  assert.equal(r.reason, `phase 3 is merged into main, but GSD does not complete it yet: its verification is gaps_found (${NEXT_ACTION.gaps_found.replace(/\.$/, '')}); the merge stays`);
  assert.deepEqual([r.verification, r.action], ['gaps_found', NEXT_ACTION.gaps_found]);
  assert.equal(p.inMain('rev-parse', 'HEAD'), head, 'nothing committed');
  assert.equal(p.inMain('status', '--porcelain', '--untracked-files=no'), '');
  assert.equal(completes(calls), 1, 'GSD refused once; no second phase.complete');
  const st = mergeState(p.root, '3');
  assert.deepEqual([st.state, st.afterMerge, st.completed], ['needs-owner', true, undefined]);
  // the lane's ready record is back as it was: the lane reads as merged and waiting
  const back = readLaneStatus(p.root, '3');
  assert.deepEqual([back.status, back.at, back.base, back.head, back.branch], ['ready', ready.at, ready.base, ready.head, ready.branch]);
});

test('way out (i) at the merge: the phase dir fixed on main and verified again, then resume: phase.complete, the complete commit and the push request, merged', async () => {
  process.env.CLAUDE_CONFIG_DIR = tmpDir('home');
  const p = laneProject();
  const { m, calls } = await heldAfterMerge(p, { push: { mode: 'after-phase', ci: 'none' } });
  handBack(p.root, '3', { phaseRoot: p.slot });
  fixOnMain(p);
  const r = await mergeReady(m.ctx, laneOf(p), { again: true });
  assert.equal(r.outcome, 'merged', r.reason);
  assert.equal(p.inMain('log', '-1', '--format=%s'), COMPLETE_SUBJECT);
  assert.equal(r.sha, p.inMain('rev-parse', 'HEAD'));
  assert.equal(completes(calls), 2, 'the refused one and this one');
  assert.equal(p.inMain('rev-list', '--merges', '--count', 'HEAD'), '1', 'no second merge (D9)');
  assert.equal(p.inMain('status', '--porcelain', '--untracked-files=no'), '');
  const st = mergeState(p.root, '3');
  assert.deepEqual([st.state, st.completed, st.afterMerge, st.finalSha], ['merged', true, false, r.sha]);
  const req = readJson(requestFile(p.root, '3'), null);
  assert.deepEqual([req.head, st.pushRequestId], [r.sha, req.id]);
  assert.ok(m.logs.some((l) => l.startsWith('merge p3: the merged tree differs from the lane\'s head (') && l.endsWith('GSD\'s current verification passed over it')), m.logs.join('\n'));
  assert.equal(readLaneStatus(p.root, '3').status, 'ready', 'push and CI follow on the lane\'s ready record, as after any merge');
});

test('way out (ii) at the merge: phase.complete committed by hand too: the resume marks the merge merged without a second phase.complete', async () => {
  const p = laneProject();
  const { m, calls } = await heldAfterMerge(p);
  handBack(p.root, '3', { phaseRoot: p.slot });
  fixOnMain(p);
  const done = completeByHand(p);
  const r = await mergeReady(m.ctx, laneOf(p), { again: true });
  assert.equal(r.outcome, 'merged', r.reason);
  assert.equal(r.sha, done, 'nothing committed on top');
  assert.equal(completes(calls), 1);
  assert.deepEqual([mergeState(p.root, '3').state, mergeState(p.root, '3').completed], ['merged', true]);
});

test('the differ check still holds a covered file changed on main without a new verification, also on a resume', async () => {
  const p = laneProject();
  const { m, calls } = await heldAfterMerge(p);
  handBack(p.root, '3', { phaseRoot: p.slot });
  fixOnMain(p);
  completeByHand(p);
  p.writeMain('src/feature.js', 'export const feature = 2;\n');
  p.commitMain('fix: by hand in main, not verified');
  const r = await mergeReady(m.ctx, laneOf(p), { again: true });
  assert.equal(r.outcome, 'needs-owner');
  assert.match(r.reason, /^the merged tree differs from what phase 3's verification covered: .*src\/feature\.js.*; the merge stays$/);
  assert.equal(completes(calls), 1);
});

test('a hold whose lane head is no longer in main (main reset by hand): the redo says relaunch and the record stops holding', async () => {
  const p = laneProject();
  finishPhase(p);
  reportReady(p);
  const rec = readLaneStatus(p.root, '3');
  writeJsonAtomic(mergeFile(p.root, '3'), { v: 1, phase: '3', state: 'needs-owner', readyAt: rec.at, laneHead: rec.head, base: rec.base, slot: 1, branch: 'turbo/p3', mergeSha: null, afterMerge: true, reason: 'phase.complete failed after the merge of phase 3: x; the merge stays', rounds: 0 });
  const r = await mergeReady(mergeCtx(p).ctx, laneOf(p), { again: true });
  assert.equal(r.outcome, 'relaunch', r.reason);
  assert.equal(mergeState(p.root, '3').afterMerge, false);
  assert.equal(p.inMain('rev-list', '--merges', '--count', 'HEAD'), '0');
});
