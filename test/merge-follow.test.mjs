import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers/tmp.mjs';
import { gitIn } from './helpers/slots.mjs';
import { finishPhase, laneOf, laneProject, mergeCtx, reportReady } from './helpers/lane-merge.mjs';
import { mergeFollowUp, mergeHolds, mergePlanningOnly, mergeReady, mergeState } from '../lib/merge.mjs';
import { setMergeHold } from '../lib/integrate.mjs';
import { STEPS, completeStep, readProgress } from '../lib/phase-progress.mjs';
import { readLaneStatus } from '../lib/run-status.mjs';
import { readSlotRecord } from '../lib/slots.mjs';
import { pushTick, recordFile, requestFile, requestPush } from '../lib/push.mjs';
import { readJson, writeJsonAtomic } from '../lib/fsx.mjs';
import { PHASE_DIR, fakeDigest } from './helpers/lane-merge.mjs';

// the push allow file lives in turbo's own directory: a throwaway one for this file
process.env.CLAUDE_CONFIG_DIR = tmpDir('home');

// A lane merged into main, its steps through close done (the supervisor marks integrate).
async function merged({ push = { mode: 'off' }, remote = false, lang = 'en' } = {}) {
  const p = laneProject();
  let bare = null;
  if (remote) {
    bare = path.join(tmpDir('bare'), 'remote.git');
    gitIn(p.root, 'init', '-q', '--bare', '-b', 'main', bare);
    p.inMain('remote', 'add', 'origin', bare);
    p.inMain('push', '-q', 'origin', 'main');
  }
  for (const s of STEPS.slice(0, STEPS.indexOf('integrate'))) completeStep(p.root, '3', s);
  finishPhase(p);
  reportReady(p);
  const m = mergeCtx(p, { push, lang });
  const r = await mergeReady(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'merged', r.reason);
  return { p, m, sha: r.sha, bare };
}
// What S2's CI watch leaves in the phase's push record, for a push of sha.
function ciRecord(p, sha, state, { phase = '3', requestId = mergeState(p.root, '3').pushRequestId, at = '2026-10-13T13:05:00.000Z' } = {}) {
  writeJsonAtomic(recordFile(p.root, phase), {
    requestId, phase, remote: 'origin', at, outcome: 'pushed', branch: 'main', sha,
    lastPush: { requestId, sha, branch: 'main', remote: 'origin', at, ci: { state, since: at, runs: [] } },
  });
}

test('push off: the slot is released at once; integrate done, the lane done, the hold gone; a second call waits', async () => {
  const { p, m, sha } = await merged();
  setMergeHold(p.slot, '3');
  const r = await mergeFollowUp(m.ctx, laneOf(p));
  assert.deepEqual(r, { outcome: 'released', sha });
  const job = readSlotRecord(p.slot).job;
  assert.deepEqual([job.state, job.outcome], ['done', 'merged']);
  assert.ok(readProgress(p.root, '3').done.includes('integrate'));
  assert.equal(readProgress(p.root, '3').notes.integrate, `merged into main at ${sha.slice(0, 12)}; CI off`);
  const lane = readLaneStatus(p.root, '3');
  assert.deepEqual([lane.status, lane.reason], ['done', `merged into main at ${sha.slice(0, 12)}; CI off`]);
  assert.deepEqual(mergeHolds(p.root), []);
  assert.equal(mergeState(p.root, '3').state, 'released');
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'wait');
});

test('push on, through S2\'s pushTick to a local bare remote: wait until pushed, then released with CI none', async () => {
  const { p, m, sha, bare } = await merged({ push: { mode: 'after-phase', ci: 'none' }, remote: true });
  let r = await mergeFollowUp(m.ctx, laneOf(p));
  assert.deepEqual(r, { outcome: 'wait', reason: `the supervisor has not pushed main at ${sha.slice(0, 12)} yet` });
  await pushTick(m.ctx, new Date('2026-10-13T13:01:00.000Z'));
  assert.equal(gitIn(p.root, 'ls-remote', bare, 'refs/heads/main').split(/\s/)[0], sha);
  r = await mergeFollowUp(m.ctx, laneOf(p));
  assert.deepEqual(r, { outcome: 'released', sha });
  assert.equal(readLaneStatus(p.root, '3').reason, `merged into main at ${sha.slice(0, 12)}; CI none`);
});

test('CI pending waits; red is told once per red commit and keeps the slot; green releases', async () => {
  const { p, m, sha } = await merged({ push: { mode: 'after-phase', ci: 'github' } });
  ciRecord(p, sha, 'pending');
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'wait');
  ciRecord(p, sha, 'red');
  let r = await mergeFollowUp(m.ctx, laneOf(p));
  assert.deepEqual(r, { outcome: 'ci-red', reason: `CI is red on main at ${sha.slice(0, 12)} after the merge of phase 3`, sha });
  r = await mergeFollowUp(m.ctx, laneOf(p));
  assert.deepEqual(r, { outcome: 'wait', reason: `CI is red on ${sha.slice(0, 12)}; phase 3 fixes it` });
  assert.equal(readSlotRecord(p.slot).job.state, 'active');
  ciRecord(p, sha, 'green');
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'released');
});

test('#22: a refused push of the merge that the owner then pushes by hand releases the slot at the next check', async () => {
  const { p, m, sha, bare } = await merged({ push: { mode: 'after-phase', ci: 'none' }, remote: true });
  const id = mergeState(p.root, '3').pushRequestId;
  // a refusal under this version's scan rules (scan: 4): an older one is scanned again
  writeJsonAtomic(recordFile(p.root, '3'), { requestId: id, phase: '3', remote: 'origin', at: 'x', outcome: 'refused', branch: 'main', sha, findings: [{ file: 'a.log', kind: 'forbidden name *.log' }], scan: 4 });
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'needs-owner');
  assert.equal(readLaneStatus(p.root, '3').status, 'needs-owner');
  // not on the remote yet: the refusal stays
  await pushTick(m.ctx, new Date('2026-10-13T13:01:00.000Z'));
  assert.equal(readJson(recordFile(p.root, '3')).outcome, 'refused');
  // the owner pushes by hand, as the refusal tells; turbo pushes nothing itself
  p.inMain('push', '-q', 'origin', 'main');
  await pushTick(m.ctx, new Date('2026-10-13T13:01:20.000Z'));
  const rec = readJson(recordFile(p.root, '3'));
  assert.deepEqual([rec.requestId, rec.outcome, rec.already, rec.sha], [id, 'pushed', true, sha]);
  assert.equal(gitIn(p.root, 'ls-remote', bare, 'refs/heads/main').split(/\s/)[0], sha);
  assert.deepEqual(await mergeFollowUp(m.ctx, laneOf(p)), { outcome: 'released', sha });
  assert.equal(readLaneStatus(p.root, '3').status, 'done');
});

test('a refused push or a CI timeout goes to the owner and keeps the slot; the lane record is written once', async () => {
  const { p, m, sha } = await merged({ push: { mode: 'after-phase', ci: 'github' } });
  const id = mergeState(p.root, '3').pushRequestId;
  writeJsonAtomic(recordFile(p.root, '3'), { requestId: id, phase: '3', remote: 'origin', at: 'x', outcome: 'refused', branch: 'main', sha, findings: [{ file: 'a.log', kind: 'forbidden name *.log' }] });
  let r = await mergeFollowUp(m.ctx, laneOf(p));
  assert.deepEqual(r, { outcome: 'needs-owner', reason: 'refused: a.log (forbidden name *.log); nothing was pushed', notified: true }, 'the push work told the owner already (pushRefused)');
  const written = readLaneStatus(p.root, '3');
  assert.equal(written.status, 'needs-owner');
  // L1's followUpStep keeps the lane at needs-owner while this lasts and notifies once per reason: the same answer again
  assert.deepEqual(await mergeFollowUp(m.ctx, laneOf(p)), r);
  assert.deepEqual(readLaneStatus(p.root, '3'), written);
  ciRecord(p, sha, 'timeout', { requestId: id });
  r = await mergeFollowUp(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'needs-owner');
  assert.match(r.reason, /CI timeout/);
  assert.equal(r.notified, true, 'the push work told the owner already (ciTimeout)');
  assert.equal(readSlotRecord(p.slot).job.state, 'active');
});

test('v0.9.2: a refused push the owner allowed and turbo then pushed leaves no stale needs-owner lane record', async () => {
  // seen live in a project's phase 36 (2026-11-12 15:48Z): push refused → turbo-run push-allow → «pushed 7776883», and 7 s
  // later «phase 36 needs the owner» with the refused text: the follow-up only waited for CI (outcome wait), so the
  // supervisor read the lane record this follow-up had written at the refusal, and it stayed needs-owner
  const { p, m, sha } = await merged({ push: { mode: 'after-phase', ci: 'github' } });
  const id = mergeState(p.root, '3').pushRequestId;
  writeJsonAtomic(recordFile(p.root, '3'), { requestId: id, phase: '3', remote: 'origin', at: 'x', outcome: 'refused', branch: 'main', sha, findings: [{ file: 'a.log', kind: 'forbidden name *.log' }] });
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'needs-owner');
  assert.equal(readLaneStatus(p.root, '3').status, 'needs-owner');
  // the owner's push-allow: the same request scanned again and pushed; CI runs
  ciRecord(p, sha, 'pending', { requestId: id });
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'wait');
  const lane = readLaneStatus(p.root, '3');
  assert.equal(lane.status, 'ready', 'the lane record is the merged lane\'s again, never the refusal\'s');
  assert.doesNotMatch(lane.reason, /nothing was pushed/);
  assert.equal(mergeState(p.root, '3').ownerNotified ?? null, null);
  // a lane record the follow-up did not write (the lane asked something itself) is left as it is
  writeJsonAtomic(recordFile(p.root, '3'), { requestId: id, phase: '3', remote: 'origin', at: 'x', outcome: 'refused', branch: 'main', sha, findings: [{ file: 'b.log', kind: 'forbidden name *.log' }] });
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'needs-owner');
  const { writeLaneStatus } = await import('../lib/run-status.mjs');
  writeLaneStatus(p.root, '3', 'needs-owner', { reason: 'owner question ask-4' });
  ciRecord(p, sha, 'pending', { requestId: id });
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'wait');
  assert.equal(readLaneStatus(p.root, '3').reason, 'owner question ask-4');
});

test('a superseded CI watch follows the later push that holds the merge (Review Focus 5)', async () => {
  const { p, m, sha } = await merged({ push: { mode: 'after-phase', ci: 'github' } });
  ciRecord(p, sha, 'superseded');
  assert.match((await mergeFollowUp(m.ctx, laneOf(p))).reason, /no push that holds it has a result yet$/);
  // another phase merged and pushed after this one: its commit holds this merge
  p.writeMain('src/next.js', 'export const next = 1;\n');
  const later = p.commitMain('Merge phase 4 (turbo lane 2)');
  ciRecord(p, later, 'red', { phase: '4', requestId: 'r4', at: '2026-10-13T13:10:00.000Z' });
  const r = await mergeFollowUp(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'wait', 'the red belongs to the later push\'s phase');
  assert.match(r.reason, /the CI of the later push [0-9a-f]{12} that holds this merge is red$/);
  ciRecord(p, later, 'green', { phase: '4', requestId: 'r4', at: '2026-10-13T13:10:00.000Z' });
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'released');
  assert.equal(readLaneStatus(p.root, '3').reason, `merged into main at ${sha.slice(0, 12)}; CI green`);
});

test('a CI fix after red: the lane integrates again, the fix merges without a second phase.complete, the new push is watched', async () => {
  const { p, m, sha } = await merged({ push: { mode: 'after-phase', ci: 'github' } });
  ciRecord(p, sha, 'red');
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'ci-red');
  p.writeSlot('src/feature.js', 'export const feature = 1; // fixed\n');
  p.commitSlot('fix(03): CI red');
  // the lane's step integrate again: its re-verify refreshes the report (here: the fake verifier's fingerprint)
  const fix = reportReadyAfterFix(p);
  const r = await mergeReady(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'merged', r.reason);
  assert.equal(m.calls.filter((c) => c === 'query phase.complete 3').length, 1);
  // the slot's own "Merge main into turbo/p3" is in main's history too: count the supervisor's merges by their message
  assert.equal(p.inMain('log', '--merges', '--format=%s', 'HEAD').split('\n').filter((s) => s === 'Merge phase 3 (turbo lane 1)').length, 2);
  const st = mergeState(p.root, '3');
  assert.deepEqual([st.state, st.ciRed, st.finalSha === r.sha], ['merged', null, true]);
  assert.notEqual(st.pushRequestId, null);
  assert.ok(fix);
});

// The lane's re-verify after its fix (§7.1 p.3a), as the fake verifier does it: a fresh fingerprint over the slot's
// bytes, committed; then integrate and ready.
function reportReadyAfterFix(p) {
  const file = path.join(p.slot, ...PHASE_DIR.split('/'), '03-VERIFICATION.md');
  const text = fs.readFileSync(file, 'utf8');
  const digest = fakeDigest(p.slot, ['src/feature.js'], path.join(p.slot, ...PHASE_DIR.split('/')));
  fs.writeFileSync(file, text.replace(/^covered_digest: .*$/m, `covered_digest: "${digest}"`));
  p.commitSlot('docs(phase-3): re-verify after the CI fix');
  return reportReady(p);
}

// reconcile R5: L1's plugin loader takes lib/merge.mjs as it is (mergeReady, mergeFollowUp, mergeState, mergeHolds)
test('L1\'s plugin loader accepts lib/merge.mjs', async () => {
  const { loadLanePlugins } = await import('../lib/lane-plugins.mjs');
  const plugins = await loadLanePlugins({ importer: async (href) => (href.endsWith('/merge.mjs') ? import(href) : Promise.reject(Object.assign(new Error(`Cannot find module '${href.split('/').pop()}'`), { code: 'ERR_MODULE_NOT_FOUND' }))) });
  assert.deepEqual([plugins.mergeReady, plugins.mergeFollowUp, plugins.mergeState, plugins.mergeHolds], [mergeReady, mergeFollowUp, mergeState, mergeHolds]);
});

const prepLane = (p) => ({ key: 'prep-4', job: 'prep', phase: '4', slot: 1, slotPath: p.slot, branch: 'turbo/prep-4' });
// reconcile R9: L3 passes its allowedFor(job); this predicate stands in for it
const onlyPhase4 = { allowed: (f) => f.startsWith('.planning/phases/04-') };

test('mergePlanningOnly: a prep branch that touches only its phase directory merges even after main moved; a repeat is a no-op', async () => {
  const p = laneProject({ job: { kind: 'prep', phase: '4' } });
  p.writeSlot('.planning/phases/04-next/04-CONTEXT.md', '# Context\n');
  const tip = p.commitSlot('docs(04): context');
  p.writeMain('src/other.js', 'export const other = 1;\n');
  p.commitMain('feat: elsewhere');
  const m = mergeCtx(p);
  const r = await mergePlanningOnly(m.ctx, prepLane(p), onlyPhase4);
  assert.deepEqual([r.outcome, r.sha], ['merged', p.inMain('rev-parse', 'HEAD')]);
  assert.equal(p.inMain('log', '-1', '--format=%s'), 'Merge prep 4 (turbo lane 1)');
  assert.equal(p.inMain('rev-parse', 'HEAD^2'), tip);
  assert.deepEqual(await mergePlanningOnly(m.ctx, prepLane(p), onlyPhase4), { outcome: 'merged', reason: 'already in main', sha: r.sha });
  assert.equal(p.inMain('rev-list', '--merges', '--count', 'HEAD'), '1');
  assert.equal(readSlotRecord(p.slot).job.state, 'active', 'L3 releases the slot itself');
});

test('mergePlanningOnly refuses a branch that touched anything else, needs the owner on a conflict, waits for a dirty main; main stays as it was', async () => {
  const p = laneProject({ job: { kind: 'prep', phase: '4' } });
  p.writeSlot('.planning/phases/04-next/04-CONTEXT.md', '# Context\n');
  p.writeSlot('src/app.js', 'export const app = 9;\n');
  p.commitSlot('docs(04): context and a code edit');
  const m = mergeCtx(p);
  const head = p.inMain('rev-parse', 'HEAD');
  let r = await mergePlanningOnly(m.ctx, prepLane(p), onlyPhase4);
  assert.deepEqual(r, { outcome: 'refused', reason: 'the branch turbo/prep-4 changes files it may not: src/app.js; nothing was merged' });
  assert.equal(p.inMain('rev-parse', 'HEAD'), head);

  const q = laneProject({ job: { kind: 'prep', phase: '4' } });
  q.writeSlot('.planning/phases/04-next/04-CONTEXT.md', '# Context: lane\n');
  q.commitSlot('docs(04): context');
  q.writeMain('.planning/phases/04-next/04-CONTEXT.md', '# Context: by hand\n');
  q.commitMain('docs(04): by hand');
  const mq = mergeCtx(q);
  r = await mergePlanningOnly(mq.ctx, prepLane(q), onlyPhase4);
  assert.equal(r.outcome, 'needs-owner');
  assert.match(r.reason, /^merging turbo\/prep-4 into main failed: .+; nothing was merged$/);
  assert.equal(fs.existsSync(path.join(q.root, '.git', 'MERGE_HEAD')), false);
  assert.equal(q.inMain('status', '--porcelain', '--untracked-files=no'), '');
  q.writeMain('src/app.js', 'dirty\n');
  r = await mergePlanningOnly(mq.ctx, prepLane(q), onlyPhase4);
  assert.deepEqual(r, { outcome: 'wait', reason: 'the main checkout has uncommitted changes: src/app.js' });
});

// review I5: after a failed push, the owner's own push request (a new id) that holds the merge is followed
test('a later push request for the phase that holds the merge decides after a failed one', async () => {
  const { p, m, sha } = await merged({ push: { mode: 'after-phase', ci: 'github' } });
  const id = mergeState(p.root, '3').pushRequestId;
  writeJsonAtomic(recordFile(p.root, '3'), { requestId: id, phase: '3', remote: 'origin', at: 'x', outcome: 'failed', branch: 'main', sha, reason: 'network down' });
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'needs-owner');
  ciRecord(p, sha, 'pending', { requestId: 'owner-retry' });
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'wait');
  ciRecord(p, sha, 'green', { requestId: 'owner-retry' });
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'released');
});

// #01123 (seen live 2026-12-17): after a failed push of the merge, the controller's own push request found main's head
// on the remote already; that record (already, no lastPush: the failed one had none) never released the phase
test('a later push request of the phase that found the merge on the remote already releases it with CI none; one whose commit lacks the merge still waits', async () => {
  const { p, m, sha } = await merged({ push: { mode: 'after-phase', ci: 'github' } });
  const id = mergeState(p.root, '3').pushRequestId;
  writeJsonAtomic(recordFile(p.root, '3'), { requestId: id, phase: '3', remote: 'origin', at: 'x', outcome: 'failed', branch: 'main', sha, reason: 'network down' });
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'needs-owner');
  const already = (commit) => writeJsonAtomic(recordFile(p.root, '3'), { requestId: 'controller-retry', phase: '3', remote: 'origin', at: 'y', outcome: 'pushed', branch: 'main', sha: commit, already: true });
  // a commit from before the merge on the remote: the merge is not pushed yet
  already(p.inMain('rev-parse', `${sha}~1`));
  assert.deepEqual(await mergeFollowUp(m.ctx, laneOf(p)), { outcome: 'wait', reason: `the supervisor has not pushed main at ${sha.slice(0, 12)} yet` });
  already(sha);
  assert.deepEqual(await mergeFollowUp(m.ctx, laneOf(p)), { outcome: 'released', sha });
  assert.equal(readLaneStatus(p.root, '3').reason, `merged into main at ${sha.slice(0, 12)}; CI none`);
});

// #01123 (seen live 2026-12-17): a push of the merge the network cut short (HTTP 408) held the phase «waiting for the
// owner» at once, with git's English error on the owner's pane, and a push by hand was never noticed
test('a merge whose push the network cuts short waits while the supervisor tries again; past the bound it waits for the owner in words, never git\'s; a push by hand releases it', async () => {
  const { p, m, sha, bare } = await merged({ push: { mode: 'after-phase', ci: 'none' }, remote: true, lang: 'ru' });
  const inner = m.ctx.deps.git;
  m.ctx.deps.git = (args, opts) => {
    if (args.includes('push')) throw Object.assign(new Error('error: RPC failed; HTTP 408 curl 22 The requested URL returned error: 408 / send-pack: unexpected disconnect while reading sideband packet / fatal: the remote end hung up unexpectedly'), { status: 128, transient: true });
    return inner(args, opts);
  };
  const at = (min) => new Date(Date.parse('2026-10-13T13:01:00.000Z') + min * 60000);
  await pushTick(m.ctx, at(0));
  let r = await mergeFollowUp(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'wait');
  assert.match(r.reason, /failed on the network; the supervisor tries again at /);
  assert.equal(readLaneStatus(p.root, '3').status, 'ready', 'no stop while turbo tries again');
  for (const min of [1, 3, 8, 18]) await pushTick(m.ctx, at(min));
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'wait');
  assert.deepEqual(m.notes.filter(([k]) => k.startsWith('push')), []);
  // 33 min and the sixth try: the owner is told, and the lane waits for them in their language, with what to do
  await pushTick(m.ctx, at(33));
  assert.deepEqual(m.notes.filter(([k]) => k.startsWith('push')).map(([k]) => k), ['pushStuck']);
  r = await mergeFollowUp(m.ctx, laneOf(p));
  const words = 'отправка фазы 3 в origin не проходит из-за сети; turbo продолжает пробовать каждые 15 мин. Проверьте сеть или отправьте вручную: git push origin main; turbo это заметит';
  assert.deepEqual(r, { outcome: 'needs-owner', reason: words, notified: true });
  const lane = readLaneStatus(p.root, '3');
  assert.deepEqual([lane.status, lane.reason], ['needs-owner', words]);
  assert.doesNotMatch(lane.reason, /RPC|HTTP|curl/);
  // the owner pushes by hand from the main checkout: seen at the next check, before the next try; the phase is released
  gitIn(p.root, 'push', '-q', 'origin', 'main');
  await pushTick(m.ctx, at(34));
  assert.equal(gitIn(p.root, 'ls-remote', bare, 'refs/heads/main').split(/\s/)[0], sha);
  assert.deepEqual(await mergeFollowUp(m.ctx, laneOf(p)), { outcome: 'released', sha });
  assert.equal(readLaneStatus(p.root, '3').reason, `merged into main at ${sha.slice(0, 12)}; CI none`);
});

// review I7: the release's own bookkeeping comes before the slot's release, so a stop in between never leaves a hold
test('the hold, the step and the lane record are settled before the slot is released', async () => {
  const { p, m } = await merged();
  setMergeHold(p.slot, '3');
  const seen = [];
  const ctx = { ...m.ctx, deps: { ...m.ctx.deps, releaseSlot: () => { seen.push([mergeHolds(p.root).length, readLaneStatus(p.root, '3').status, readProgress(p.root, '3').done.includes('integrate')]); throw new Error('stopped here'); } } };
  await assert.rejects(mergeFollowUp(ctx, laneOf(p)), /stopped here/);
  assert.deepEqual(seen, [[0, 'done', true]]);
});

// --- v0.13.2 (the hunt of 2026-12-24): what held a merged phase for good -------------------------------------------
const START = Date.parse('2026-10-13T13:01:00.000Z');
const at = (min) => new Date(START + min * 60000);
const CI = { mode: 'after-phase', ci: 'github' };
// gh as the CI watch calls it: the runs of a commit, by its sha (state: a conclusion, or 'running')
function fakeGh(runs) {
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    if (args[1] === 'view') return 'test\tRun\t2026-10-13T10:00:00Z boom';
    const state = args.includes('--commit') ? runs[args[args.indexOf('--commit') + 1]] : null;
    return JSON.stringify(state ? [{ databaseId: 7, name: 'CI', status: state === 'running' ? 'in_progress' : 'completed', conclusion: state === 'running' ? '' : state }] : []);
  };
  return { gh, calls };
}
const lastPushOf = (p, phase = '3') => readJson(recordFile(p.root, phase)).lastPush;
// The push of sha whose CI did not end in time, as turbo leaves it (its repository on GitHub).
function timedOut(p, sha, o = {}) {
  ciRecord(p, sha, 'timeout', o);
  const file = recordFile(p.root, o.phase ?? '3');
  const rec = readJson(file);
  writeJsonAtomic(file, { ...rec, lastPush: { ...rec.lastPush, repo: 'acme/app', ci: { ...rec.lastPush.ci, checkedAt: at(0).toISOString() } } });
}

test('a CI that ends after push.ci_timeout_minutes is still taken: the merged phase goes on by itself, green released, red to the lane', async () => {
  for (const [conclusion, outcome] of [['success', 'released'], ['failure', 'ci-red']]) {
    const { p, m, sha } = await merged({ push: CI });
    timedOut(p, sha);
    const runs = { [sha]: 'running' };
    const g = fakeGh(runs);
    m.ctx.deps.gh = g.gh;
    assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'needs-owner');
    await pushTick(m.ctx, at(1));
    assert.equal(g.calls.length, 0, 'looked at every few minutes, not at every check');
    await pushTick(m.ctx, at(6));
    assert.equal(lastPushOf(p).ci.state, 'timeout', 'still running: still held');
    assert.ok(g.calls.length > 0);
    runs[sha] = conclusion;
    await pushTick(m.ctx, at(12));
    const r = await mergeFollowUp(m.ctx, laneOf(p));
    assert.equal(r.outcome, outcome, r.reason);
    assert.deepEqual(m.notes.filter(([k]) => k === 'ciTimeout'), [], 'the timeout was told when it came');
  }
});

test('a timed-out CI watch nobody waits for is not looked at again', async () => {
  const { p, m, sha } = await merged({ push: CI });
  timedOut(p, sha);
  writeJsonAtomic(path.join(p.root, '.planning', 'turbo', 'run', 'p3-merge.json'), { ...mergeState(p.root, '3'), state: 'released' });
  const g = fakeGh({ [sha]: 'success' });
  m.ctx.deps.gh = g.gh;
  await pushTick(m.ctx, at(60));
  assert.deepEqual([g.calls.length, lastPushOf(p).ci.state], [0, 'timeout']);
});

test('the owner\'s resume after a CI timeout: a new request, and the CI of that very commit is watched again', async () => {
  const { p, m, sha } = await merged({ push: CI, remote: true });
  p.inMain('push', '-q', 'origin', 'main');
  timedOut(p, sha);
  const old = mergeState(p.root, '3').pushRequestId;
  const g = fakeGh({ [sha]: 'running' });
  m.ctx.deps.gh = g.gh;
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'needs-owner');
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p), { again: true })).outcome, 'wait');
  const id = mergeState(p.root, '3').pushRequestId;
  assert.notEqual(id, old);
  assert.equal(readJson(requestFile(p.root, '3')).id, id);
  await pushTick(m.ctx, at(1));
  assert.deepEqual([lastPushOf(p).requestId, lastPushOf(p).sha, lastPushOf(p).ci.state], [id, sha, 'pending']);
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'wait', 'never released before its CI has a word');
  // it does not end within the time again: told again, and held again
  await pushTick(m.ctx, at(40));
  assert.deepEqual(m.notes.map(([k]) => k), ['ciTimeout']);
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'needs-owner');
});

test('a CI that never ends: with push.ci none the resume lets the phase go', async () => {
  const { p, m, sha } = await merged({ push: CI, remote: true });
  p.inMain('push', '-q', 'origin', 'main');
  timedOut(p, sha);
  m.ctx.config.push = { ...m.ctx.config.push, ci: 'none' };
  await mergeFollowUp(m.ctx, laneOf(p), { again: true });
  await pushTick(m.ctx, at(1));
  assert.deepEqual(await mergeFollowUp(m.ctx, laneOf(p)), { outcome: 'released', sha });
});

test('turbo-run push-request after a CI timeout asks anew for the same commit; while the CI runs it keeps its request', async () => {
  const { p, m, sha } = await merged({ push: CI });
  const ask = () => requestPush({ root: p.root, phase: '3', settings: m.ctx.config.push, git: m.ctx.deps.git });
  const id = mergeState(p.root, '3').pushRequestId;
  ciRecord(p, sha, 'pending');
  assert.equal(ask().request.id, id);
  timedOut(p, sha);
  assert.notEqual(ask().request.id, id);
});

test('a superseded CI watch whose later push timed out waits for the owner, not in silence; that push\'s verdict or a push found by hand releases it', async () => {
  const setup = async () => {
    const x = await merged({ push: CI });
    ciRecord(x.p, x.sha, 'superseded');
    x.p.writeMain('src/next.js', 'export const next = 1;\n');
    x.later = x.p.commitMain('Merge phase 4 (turbo lane 2)');
    timedOut(x.p, x.later, { phase: '4', requestId: 'r4' });
    return x;
  };
  const a = await setup();
  const r = await mergeFollowUp(a.m.ctx, laneOf(a.p));
  assert.equal(r.outcome, 'needs-owner');
  assert.match(r.reason, new RegExp(`the CI of the later push ${a.later.slice(0, 12)}, which holds this merge, did not end in time`));
  assert.equal(readLaneStatus(a.p.root, '3').status, 'needs-owner', 'status and the brief name it');
  ciRecord(a.p, a.later, 'green', { phase: '4', requestId: 'r4' });
  assert.equal((await mergeFollowUp(a.m.ctx, laneOf(a.p))).outcome, 'released');
  // phase 4 was let go by a later request that found its commit on the remote already
  const b = await setup();
  const rec = readJson(recordFile(b.p.root, '4'));
  writeJsonAtomic(recordFile(b.p.root, '4'), { ...rec, requestId: 'r5', at: '2026-10-13T14:00:00.000Z', already: true });
  assert.equal((await mergeFollowUp(b.m.ctx, laneOf(b.p))).outcome, 'released');
});

// Another clone's commit on the remote branch, before the merge was pushed.
function otherPush(p, bare) {
  const dir = path.join(tmpDir('other'), 'clone');
  gitIn(p.root, 'clone', '-q', bare, dir);
  gitIn(dir, 'config', 'user.name', 'other');
  gitIn(dir, 'config', 'user.email', 'other@example.invalid');
  fs.writeFileSync(path.join(dir, 'other.txt'), 'x\n');
  gitIn(dir, 'add', '-A');
  gitIn(dir, 'commit', '-q', '-m', 'from another computer');
  gitIn(dir, 'push', '-q', 'origin', 'HEAD:main');
}

test('a diverged push of the merge: the remote merged by hand and pushed releases the phase; merged and resumed, turbo pushes it', async () => {
  const setup = async () => {
    const x = await merged({ push: { mode: 'after-phase', ci: 'none' }, remote: true });
    otherPush(x.p, x.bare);
    await pushTick(x.m.ctx, at(0));
    assert.equal(readJson(recordFile(x.p.root, '3')).outcome, 'diverged');
    assert.equal((await mergeFollowUp(x.m.ctx, laneOf(x.p))).outcome, 'needs-owner');
    x.p.inMain('pull', '-q', '--no-rebase', '--no-edit', 'origin', 'main');
    return x;
  };
  const a = await setup();
  a.p.inMain('push', '-q', 'origin', 'main');
  await pushTick(a.m.ctx, at(1));
  assert.equal((await mergeFollowUp(a.m.ctx, laneOf(a.p))).outcome, 'released');
  const b = await setup();
  await pushTick(b.m.ctx, at(1));
  assert.equal((await mergeFollowUp(b.m.ctx, laneOf(b.p))).outcome, 'needs-owner', 'nothing goes out without the owner\'s word');
  assert.equal((await mergeFollowUp(b.m.ctx, laneOf(b.p), { again: true })).outcome, 'wait');
  await pushTick(b.m.ctx, at(2));
  assert.equal(gitIn(b.bare, 'rev-parse', 'main'), b.p.inMain('rev-parse', 'HEAD'));
  assert.equal((await mergeFollowUp(b.m.ctx, laneOf(b.p))).outcome, 'released');
});

test('a push of the merge that failed for good, its cause mended: the resume pushes; from another branch, or with the merge gone from main, it says so and asks for nothing', async () => {
  const { p, m, sha, bare } = await merged({ push: { mode: 'after-phase', ci: 'none' }, remote: true });
  p.inMain('remote', 'set-url', 'origin', `${bare}-gone`);
  await pushTick(m.ctx, at(0));
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'needs-owner');
  const id = mergeState(p.root, '3').pushRequestId;
  p.inMain('remote', 'set-url', 'origin', bare);
  p.inMain('checkout', '-q', '-b', 'side');
  let r = await mergeFollowUp(m.ctx, laneOf(p), { again: true });
  assert.deepEqual([r.outcome, r.notified ?? false], ['needs-owner', false], 'told: the resume did nothing');
  assert.match(r.reason, /the main checkout is on side, not on main/);
  p.inMain('checkout', '-q', 'main');
  p.inMain('update-ref', 'refs/heads/keep', sha);
  p.inMain('checkout', '-q', '-B', 'main', `${sha}~2`);
  r = await mergeFollowUp(m.ctx, laneOf(p), { again: true });
  assert.match(r.reason, /no longer holds the merge/);
  p.inMain('checkout', '-q', '-B', 'main', sha);
  assert.equal(mergeState(p.root, '3').pushRequestId, id);
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p), { again: true })).outcome, 'wait');
  await pushTick(m.ctx, at(1));
  assert.equal(gitIn(bare, 'rev-parse', 'main'), sha);
  assert.deepEqual(await mergeFollowUp(m.ctx, laneOf(p)), { outcome: 'released', sha });
});

// five sightings in live runs to 2026-12-17: «the push went through; the lane waits for its CI again», 6 ms later «phase
// 48 needs the owner» with the refusal that was over
test('the lane record written back after a stop is the ready record the merge took, not a new one', async () => {
  const { p, m, sha } = await merged({ push: CI });
  const ready = readLaneStatus(p.root, '3');
  const id = mergeState(p.root, '3').pushRequestId;
  writeJsonAtomic(recordFile(p.root, '3'), { requestId: id, phase: '3', remote: 'origin', at: 'x', outcome: 'failed', branch: 'main', sha, reason: 'no login' });
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'needs-owner');
  ciRecord(p, sha, 'pending', { requestId: id });
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'wait');
  const back = readLaneStatus(p.root, '3');
  assert.deepEqual([back.status, back.at, back.base, back.head, back.branch, back.slot], ['ready', ready.at, ready.base, ready.head, ready.branch, ready.slot]);
});

test('a push whose CI runs all ended without testing anything is released with CI none and says why, never green', async () => {
  const { p, m, sha } = await merged({ push: CI });
  ciRecord(p, sha, 'pending', { at: at(0).toISOString() });
  m.ctx.deps.gh = fakeGh({ [sha]: 'action_required' }).gh;
  await pushTick(m.ctx, at(1));
  assert.equal(lastPushOf(p).ci.state, 'pending', 'another workflow may still start');
  await pushTick(m.ctx, at(6));
  assert.deepEqual([lastPushOf(p).ci.state, lastPushOf(p).ci.reason], ['none', 'no CI run tested it: action_required']);
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'released');
  assert.equal(readLaneStatus(p.root, '3').reason, `merged into main at ${sha.slice(0, 12)}; CI none`);
});
