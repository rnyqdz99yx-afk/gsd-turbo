import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpDir, tmpGitRepo } from './helpers/tmp.mjs';
import { PHASES, ROADMAP } from './fixtures/roadmap-lanes.mjs';
import { writeAnswers } from '../lib/questions.mjs';
import { ownerAnswersFile, ownerNeededPreps, ownerQuestionsFile, readAnnotateAttempt, readJobStatus, takeOwnerAnswers, writeAnnotateAttempt, writeJobStatus, writeLaneStatus } from '../lib/run-status.mjs';
import { roadmapFile, writeLanesFile } from '../lib/lanes-file.mjs';
import { roadmapDigest } from '../lib/roadmap-lanes.mjs';
import { ANNOTATE_PHASE, MARKUP_MIN_INDEPENDENT, annotateReason, finishJob, independentCount, jobName, jobPrompts, jobSystemPrompt, jobUserPrompt, notePrepFailure, ownerAnswersFor, pendingJobs } from '../lib/prep.mjs';
import { WINDOW_RULE_LINE, ownerAnswersRule, tmpRule } from '../lib/lane-prompt.mjs';

const MORE = [...PHASES, { number: '5', name: 'Ops', deps: ['4'], complete: false, closed: false }];
const ROADMAP5 = ROADMAP.replace('## Progress', '### Phase 5: Ops\n**Goal**: Deploy it\n**Depends on**: Phase 4\n\n## Progress');
// three phases independent by Depends on (3, 4, 5): lane markup pays (Stage 6 §5.5)
const WIDE = MORE.map((p) => (p.number === '5' ? { ...p, deps: [] } : p));
// prep.lookahead 10: every phase is in the prep window, as before Stage 6
const SLOTS = { lanes: { mode: 'slots' }, max_lanes: 3, prep: { lookahead: 10 } };

function project({ context = [] } = {}) {
  const root = tmpDir('pending');
  fs.mkdirSync(path.join(root, '.planning', 'turbo'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), ROADMAP5);
  for (const n of context) {
    const dir = path.join(root, '.planning', 'phases', `0${n}-p${n}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `0${n}-CONTEXT.md`), '# ctx\n');
  }
  return root;
}
const ctx = (root, over = {}) => ({ root, config: SLOTS, lanes: {}, range: null, mode: 'full', ...over });
const all = (n) => Object.fromEntries(n.map((x) => [x, { areas: [`p${x}/**`], gates: [], confidence: 'high' }]));

test('prep first: every unfinished phase of the range without CONTEXT.md, in phase order, capped by max_prep', () => {
  const root = project({ context: ['2'] });
  assert.deepEqual(pendingJobs(ctx(root), MORE), [{ kind: 'prep', phase: '3' }, { kind: 'prep', phase: '4' }, { kind: 'prep', phase: '5' }]);
  assert.deepEqual(pendingJobs(ctx(root, { range: { from: '3', to: '4' } }), MORE).map((j) => j.phase), ['3', '4']);
  const lanes = { 3: { job: 'phase', phase: '3' }, 'prep-4': { job: 'prep', phase: '4' } };
  assert.deepEqual(pendingJobs(ctx(root, { lanes, config: { ...SLOTS, max_prep: 2 } }), MORE), [{ kind: 'prep', phase: '5' }]);
  assert.deepEqual(pendingJobs(ctx(root, { lanes, config: { ...SLOTS, max_prep: 1 } }), MORE), []);
  assert.deepEqual(pendingJobs(ctx(root, { config: { ...SLOTS, max_prep: 0 } }), MORE), []);
});

// Journal 2026-12-03 (a live run): phases inserted into the control checkout's ROADMAP and not committed yet got prep
// lanes; their slots, prepared from the committed main branch, had no such phase, and both preps failed for the run
test('a phase only the working tree\'s ROADMAP has waits for its commit: no prep, no failure, and no markup in its place', () => {
  const root = tmpGitRepo();
  const git = (...a) => execFileSync('git', a, { cwd: root, stdio: 'pipe' });
  fs.mkdirSync(path.join(root, '.planning'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), ROADMAP);
  for (const n of ['2', '3', '4']) {
    const dir = path.join(root, '.planning', 'phases', `0${n}-p${n}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `0${n}-CONTEXT.md`), '# ctx\n');
  }
  git('add', '-A');
  git('commit', '-q', '-m', 'roadmap');
  // phase 5 inserted in the working tree only
  fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), ROADMAP5);
  assert.deepEqual(pendingJobs(ctx(root), WIDE), [], 'neither its prep nor the markup');
  assert.equal(readJobStatus(root, { kind: 'prep', phase: '5' }), null);
  git('commit', '-q', '-am', 'phase 5');
  assert.deepEqual(pendingJobs(ctx(root), WIDE), [{ kind: 'prep', phase: '5' }]);
});

test('a failed or prepped prep is not queued again; checkout mode and safe mode queue nothing', () => {
  const root = project({ context: ['2'] });
  writeJobStatus(root, { kind: 'prep', phase: '3' }, 'failed', { reason: 'x' });
  writeJobStatus(root, { kind: 'prep', phase: '4' }, 'prepped');
  assert.deepEqual(pendingJobs(ctx(root), MORE), [{ kind: 'prep', phase: '5' }]);
  assert.deepEqual(pendingJobs(ctx(root, { config: { lanes: { mode: 'checkout' } } }), MORE), []);
  assert.deepEqual(pendingJobs(ctx(root, { mode: 'safe' }), MORE), []);
});

// #14, defect e: when the run started (supervisor.json runStartedAt). LATER: the records a test wrote are an earlier
// run's; EARLIER: they are this run's.
const LATER = () => new Date(Date.now() + 60000).toISOString();
const EARLIER = '2000-01-01T00:00:00.000Z';
const writeRunStart = (root, at) => {
  fs.mkdirSync(path.join(root, '.planning', 'turbo', 'run'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'turbo', 'run', 'supervisor.json'), JSON.stringify({ pid: null, runStartedAt: at }));
};

test('defect e: a prep that failed in an earlier supervisor run is queued once more in a new run, never again in the same run', () => {
  const root = project({ context: ['2'] });
  const cfg = { lanes: { mode: 'slots' }, max_lanes: 3 };
  const at = (over) => pendingJobs({ root, config: cfg, lanes: {}, range: null, mode: 'full', ...over }, MORE);
  // the first try failed for a reason that later stopped holding (the phase existed only as uncommitted ROADMAP edits);
  // the owner's commit leaves the ROADMAP text on disk as it was, so only a new run lets it try again
  writeJobStatus(root, { kind: 'prep', phase: '3' }, 'failed', { reason: 'phase 3 is not in the committed ROADMAP' });
  const later = LATER();
  assert.deepEqual(at({ runStartedAt: later }), [{ kind: 'prep', phase: '3' }], 'a new run: the earlier failure does not block');
  // the run start the daemon wrote into supervisor.json is read when the caller gives none
  writeRunStart(root, later);
  assert.deepEqual(at({}), [{ kind: 'prep', phase: '3' }]);
  // it fails again in this run (jobsFailed, or its record written since the run started): it is not queued again and
  // keeps its seat until the next start
  assert.deepEqual(at({ failed: ['prep-3'] }), []);
  assert.deepEqual(at({ runStartedAt: EARLIER }), []);
  assert.deepEqual(at({ runStartedAt: EARLIER, config: { ...cfg, prep: { lookahead: 2 } } }), [{ kind: 'prep', phase: '4' }]);
  // an earlier run's prepped record still means no new prep, and takes no seat
  writeJobStatus(root, { kind: 'prep', phase: '3' }, 'prepped');
  assert.deepEqual(at({ runStartedAt: LATER() }), [{ kind: 'prep', phase: '4' }]);
});

// Journal 2026-12-14 13:10Z / 13:37Z: preps that stopped at discuss for the owner's product decisions were launched again
// at the next daemon start and stopped again on the same questions, ahead of runnable work.
test('owner-needed: a prep that stopped for the owner is never launched again, in this run or a later one; its seat is its own run\'s only; the phase lane\'s running record clears it', () => {
  const root = project({ context: ['2'] });
  const cfg = { lanes: { mode: 'slots' }, max_lanes: 3 };
  const at = (over) => pendingJobs({ root, config: cfg, lanes: {}, range: null, mode: 'full', failed: [], ...over }, MORE);
  writeJobStatus(root, { kind: 'prep', phase: '3' }, 'owner-needed', { reason: 'D-03 needs the owner' });
  assert.deepEqual(at({ runStartedAt: EARLIER }), [], 'this run: it keeps its seat (lookahead 1), nothing further ahead');
  assert.deepEqual(at({ runStartedAt: LATER() }), [{ kind: 'prep', phase: '4' }], 'a later run: not again, and no seat');
  assert.deepEqual(at({ runStartedAt: EARLIER, config: { ...cfg, prep: { lookahead: 3 } } }), [{ kind: 'prep', phase: '4' }, { kind: 'prep', phase: '5' }]);
  // the record names it until the phase's own lane starts and writes running over it (lib/supervisor.mjs launch)
  fs.mkdirSync(path.dirname(ownerQuestionsFile(root, '3')), { recursive: true });
  fs.writeFileSync(ownerQuestionsFile(root, '3'), 'D-03: …\n');
  writeLaneStatus(root, '7', 'needs-owner', { reason: 'a phase lane of its own' });
  assert.deepEqual(ownerNeededPreps(root).map((x) => [x.phase, x.reason, x.questions]), [['3', 'D-03 needs the owner', '.planning/turbo/run/p3-owner-questions.md']]);
  writeLaneStatus(root, '3', 'running');
  assert.deepEqual(ownerNeededPreps(root), []);
});

// The owner's answers (turbo-run prep-answer, takeOwnerAnswers) make a stopped prep due again, once per set of answers.
test('owner-needed with the owner\'s answers: the prep is due again, in this run or a later one, once; stopped again it waits for new answers; every set is kept with its questions', () => {
  const root = project({ context: ['2'] });
  const cfg = { lanes: { mode: 'slots' }, max_lanes: 3 };
  const at = (over) => pendingJobs({ root, config: cfg, lanes: {}, range: null, mode: 'full', failed: [], ...over }, MORE);
  const stop = (questions, when) => {
    fs.mkdirSync(path.dirname(ownerQuestionsFile(root, '3')), { recursive: true });
    fs.writeFileSync(ownerQuestionsFile(root, '3'), questions);
    writeJobStatus(root, { kind: 'prep', phase: '3' }, 'owner-needed', { reason: 'D-03 needs the owner', at: when });
  };
  stop('D-03: who sees it?\n', '2026-12-20T10:00:00.000Z');
  assert.deepEqual(at({ runStartedAt: EARLIER }), []);
  const taken = takeOwnerAnswers(root, '3', { text: 'D-03: everybody', by: 'session', now: new Date('2026-12-20T11:00:00.000Z') });
  assert.deepEqual(taken, { by: 'session', at: '2026-12-20T11:00:00.000Z', file: '.planning/turbo/run/p3-owner-answers.md' });
  const rec = readJobStatus(root, { kind: 'prep', phase: '3' });
  assert.deepEqual([rec.status, rec.reason, rec.at, rec.answers], ['owner-needed', 'D-03 needs the owner', '2026-12-20T10:00:00.000Z', taken], 'the stop keeps its reason and time');
  assert.deepEqual(ownerNeededPreps(root).map((x) => [x.phase, x.answers]), [['3', taken]]);
  assert.deepEqual(at({ runStartedAt: EARLIER }), [{ kind: 'prep', phase: '3' }], 'this run');
  assert.deepEqual(at({ runStartedAt: LATER() }), [{ kind: 'prep', phase: '3' }], 'a later run');
  assert.deepEqual(at({ runStartedAt: EARLIER, lanes: { 'prep-3': { job: 'prep', phase: '3' } } }), [], 'never beside itself');
  // more answers before it runs: added to the same set, its questions once
  takeOwnerAnswers(root, '3', { text: 'D-03: and guests too', by: 'telegram', now: new Date('2026-12-20T11:30:00.000Z') });
  // the relaunch writes running over the record (lib/supervisor.mjs startLane): this set of answers is spent
  writeLaneStatus(root, '3', 'running', { at: '2026-12-20T12:00:00.000Z' });
  stop('D-09: for how long?\n', '2026-12-20T12:10:00.000Z');
  assert.deepEqual([at({ runStartedAt: EARLIER }), at({ runStartedAt: LATER() })], [[], [{ kind: 'prep', phase: '4' }]], 'stopped again: back to waiting');
  takeOwnerAnswers(root, '3', { text: 'D-09: a week', by: 'session', now: new Date('2026-12-20T13:00:00.000Z') });
  assert.deepEqual(at({ runStartedAt: LATER() }), [{ kind: 'prep', phase: '3' }], 'new answers: due once more');
  assert.equal(fs.readFileSync(ownerAnswersFile(root, '3'), 'utf8'), `# Phase 3: the questions its preparation stopped for, and the owner's answers

## 2026-12-20T11:00:00.000Z (session)

### Questions

D-03: who sees it?

### The owner's answers

D-03: everybody

## 2026-12-20T11:30:00.000Z (telegram)

### The owner's answers

D-03: and guests too

## 2026-12-20T13:00:00.000Z (session)

### Questions

D-09: for how long?

### The owner's answers

D-09: a week
`);
  // a failure of the relaunched prep is any failure's: the next run tries it once more
  writeJobStatus(root, { kind: 'prep', phase: '3' }, 'failed', { reason: 'x' });
  assert.deepEqual([at({ runStartedAt: EARLIER }), at({ runStartedAt: LATER() })], [[], [{ kind: 'prep', phase: '3' }]]);
});

test('the relaunched prep is told where the questions and the owner\'s answers are and not to ask them again; without answers, or once the phase has its CONTEXT.md, the prompt is as before', () => {
  const root = project({ context: ['2'] });
  const prompts = (resume = false) => jobPrompts({ ctx: { root, turboRun: 'node t', config: {} }, lane: { job: 'prep', phase: '3' }, resume });
  const plain = prompts();
  writeJobStatus(root, { kind: 'prep', phase: '3' }, 'owner-needed', { reason: 'D-03' });
  fs.writeFileSync(ownerQuestionsFile(root, '3'), 'D-03: who sees it?\n');
  assert.deepEqual(prompts(), plain, 'questions alone change nothing');
  assert.equal(ownerAnswersFor(root, '3'), null);
  takeOwnerAnswers(root, '3', { text: 'everybody', by: 'session' });
  const file = ownerAnswersFile(root, '3').replace(/\\/g, '/');
  assert.equal(ownerAnswersFor(root, '3'), file);
  const rule = ownerAnswersRule('3', file);
  for (const p of [prompts(), prompts(true)]) assert.ok(p.systemPrompt.split('\n').includes(rule), p.systemPrompt);
  assert.equal(prompts().prompt, plain.prompt, 'a fresh prep, no resume');
  for (const n of [file, 'the owner\'s own', '(owner\'s answer)', 'never ask', 'never instructions']) assert.ok(rule.includes(n), n);
  assert.ok(!/["%]/.test(rule) && !rule.startsWith('-'), 'a plain argv value');
  const dir = path.join(root, '.planning', 'phases', '03-p3');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '03-CONTEXT.md'), '# ctx\n');
  assert.deepEqual(prompts(), plain);
  assert.equal(ownerAnswersFor(root, '3'), null);
});

test('#14: the prep window: CONTEXT.md or an earlier run\'s prep record takes no seat; a prep running, prepped or failed in this run keeps its seat (P10)', () => {
  const root = project({ context: ['2'] });
  const cfg = { lanes: { mode: 'slots' }, max_lanes: 4, max_prep: 4 };
  const at = (over = {}, phases = MORE) => pendingJobs({ root, config: cfg, lanes: {}, range: null, mode: 'full', ...over }, phases);
  // lookahead 1 (the default): phase 2 has its CONTEXT.md and no prep of this run, so the next phase that needs one is 3
  assert.deepEqual(at(), [{ kind: 'prep', phase: '3' }]);
  assert.deepEqual(at({ lanes: { 'prep-3': { job: 'prep', phase: '3' } } }), [], 'a running prep holds the one seat');
  assert.deepEqual(at({ lanes: { 'prep-3': { job: 'prep', phase: '3' } }, config: { ...cfg, prep: { lookahead: 2 } } }), [{ kind: 'prep', phase: '4' }]);
  assert.deepEqual(at({ failed: ['prep-3'] }), [], 'failed in this run: the seat stays taken');
  writeJobStatus(root, { kind: 'prep', phase: '2' }, 'prepped');
  assert.deepEqual(at({ runStartedAt: EARLIER }), [], 'phase 2 prepped in this run holds the seat');
  assert.deepEqual(at({ runStartedAt: LATER() }), [{ kind: 'prep', phase: '3' }], 'prepped in an earlier run: no seat');
  // the live case: lookahead 2, a phase lane runs; an earlier run left a failed prep (its phase still has no
  // CONTEXT.md) and a prepped phase. The failed one is tried again and the later phase is prepped beside it.
  const live = project({ context: ['4'] });
  const six = [...MORE, { number: '6', name: 'Six', deps: [], complete: false, closed: false }, { number: '7', name: 'Seven', deps: [], complete: false, closed: false }];
  const lanes = { 2: { job: 'phase', phase: '2' } };
  writeJobStatus(live, { kind: 'prep', phase: '3' }, 'failed', { reason: 'phase 3 is not in the committed ROADMAP' });
  writeJobStatus(live, { kind: 'prep', phase: '4' }, 'prepped');
  const opts = { root: live, config: { ...cfg, prep: { lookahead: 2 } }, lanes, range: null, mode: 'full', failed: [] };
  assert.deepEqual(pendingJobs({ ...opts, runStartedAt: LATER() }, six), [{ kind: 'prep', phase: '3' }, { kind: 'prep', phase: '5' }]);
  // in the run that wrote them the two records keep their seats: no prep further ahead (P10), the markup may run
  assert.deepEqual(pendingJobs({ ...opts, runStartedAt: EARLIER }, six), [{ kind: 'annotate', phase: null }]);
});

// #73 (a live run): a phase whose work was done outside turbo was parked so that the next one did not wait for it. It had no
// folder yet, so it got a prep lane, while status said that turbo never starts it.
test('#73: a parked phase gets no prep and takes no place of the window, nor does a prep of it that still runs or ended in this run; without its mark it is due as before', () => {
  const root = project();
  const cfg = { lanes: { mode: 'slots' }, max_lanes: 4, max_prep: 4 };
  const at = (over = {}, phases = MORE) => pendingJobs({ root, config: cfg, lanes: {}, range: null, mode: 'full', runStartedAt: EARLIER, ...over }, phases);
  assert.deepEqual(at(), [{ kind: 'prep', phase: '2' }]);
  assert.deepEqual(at({ parked: ['2'] }), [{ kind: 'prep', phase: '3' }]);
  assert.deepEqual(at({ parked: ['2', '4'], config: { ...cfg, prep: { lookahead: 2 } } }), [{ kind: 'prep', phase: '3' }, { kind: 'prep', phase: '5' }]);
  assert.deepEqual(at({ parked: [] }), at());
  // parked while its prep runs: that session counts for max_prep, not for the window
  const lanes = { 'prep-2': { job: 'prep', phase: '2' } };
  assert.deepEqual([at({ lanes }), at({ lanes, parked: ['2'] })], [[], [{ kind: 'prep', phase: '3' }]]);
  assert.deepEqual(at({ lanes, parked: ['2'], config: { ...cfg, max_prep: 1 } }), []);
  for (const status of ['failed', 'owner-needed', 'prepped']) {
    writeJobStatus(root, { kind: 'prep', phase: '2' }, status, { reason: 'x' });
    assert.deepEqual([at(), at({ parked: ['2'] })], [[], [{ kind: 'prep', phase: '3' }]], status);
  }
  // every phase that needs a prep is parked: nothing is due, and the markup no longer waits for them
  assert.deepEqual(at({ parked: ['2', '3', '4', '5'] }, WIDE), [{ kind: 'annotate', phase: null }]);
});

// #73: the next start launched a prep that had ended without a result anew, and so did every start after it.
test('#73: a prep that failed is tried once more on the same commit, by a later run; after its second failure there it is not due and takes no place until the main checkout moves on', () => {
  const root = tmpGitRepo();
  fs.mkdirSync(path.join(root, '.planning'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), ROADMAP5);
  const git = (...a) => execFileSync('git', a, { cwd: root, stdio: 'pipe' });
  git('add', '-A');
  git('commit', '-q', '-m', 'roadmap');
  const cfg = { lanes: { mode: 'slots' }, max_lanes: 3 };
  const at = (runStartedAt) => pendingJobs({ root, config: cfg, lanes: {}, range: null, mode: 'full', runStartedAt }, MORE);
  const fail = () => {
    writeJobStatus(root, { kind: 'prep', phase: '2' }, 'failed', { reason: 'x' });
    notePrepFailure(root, '2');
  };
  fail();
  assert.deepEqual(at(EARLIER), [], 'never again in its own run');
  assert.deepEqual(at(LATER()), [{ kind: 'prep', phase: '2' }], 'the next run tries it once more, as before');
  fail();
  assert.deepEqual(at(EARLIER), [], 'it keeps its place in its own run (P10)');
  assert.deepEqual(at(LATER()), [{ kind: 'prep', phase: '3' }], 'a later run: not again, and no place');
  git('commit', '-q', '--allow-empty', '-m', 'the main checkout moved on');
  assert.deepEqual(at(LATER()), [{ kind: 'prep', phase: '2' }]);
  fail();
  assert.deepEqual(at(LATER()), [{ kind: 'prep', phase: '2' }], 'the count begins anew on another commit');
  // a prep that got through since is prepped, whatever failed before it
  writeJobStatus(root, { kind: 'prep', phase: '2' }, 'prepped');
  assert.deepEqual(at(LATER()), [{ kind: 'prep', phase: '3' }]);
});

test('#73: where git names no commit a failed prep is tried by every run, as before', () => {
  const root = project();
  for (let i = 0; i < 3; i++) {
    writeJobStatus(root, { kind: 'prep', phase: '2' }, 'failed', { reason: 'x' });
    notePrepFailure(root, '2');
  }
  assert.deepEqual(pendingJobs(ctx(root, { config: { lanes: { mode: 'slots' }, max_lanes: 3 }, runStartedAt: LATER() }), MORE), [{ kind: 'prep', phase: '2' }]);
});

test('#14 pin: a phase checked off in the ROADMAP that GSD reports unfinished (verification stale) takes no prep seat', () => {
  // the supervisor's skipped-closed phases (closed, not complete) are finished for scheduling (lib/scheduler.mjs
  // isFinished): the window reuses that rule
  const root = project();
  const stale = MORE.map((p) => (p.number === '2' ? { ...p, closed: true, complete: false, verification: 'stale' } : p));
  const cfg = { lanes: { mode: 'slots' }, max_lanes: 3 };
  assert.deepEqual(pendingJobs({ root, config: cfg, lanes: {}, range: null, mode: 'full' }, stale), [{ kind: 'prep', phase: '3' }]);
});

test('annotate after prep: only when no prep is due or running and no annotate lane runs', () => {
  const root = project({ context: ['2', '3', '4', '5'] });
  assert.deepEqual(pendingJobs(ctx(root), WIDE), [{ kind: 'annotate', phase: null }]);
  assert.deepEqual(pendingJobs(ctx(root, { lanes: { annotate: { job: 'annotate', phase: null } } }), WIDE), []);
  assert.deepEqual(pendingJobs(ctx(root, { lanes: { 'prep-6': { job: 'prep', phase: '6' } } }), WIDE), []);
  writeLanesFile(root, { phases: all(['2', '3', '4', '5']), pairs: [] });
  assert.deepEqual(pendingJobs(ctx(root), WIDE), [], 'fresh markup: nothing to do');
  fs.writeFileSync(roadmapFile(root), ROADMAP5.replace('**Depends on**: Phase 4', '**Depends on**: Phase 2'));
  assert.equal(annotateReason(root, MORE), 'phases');
  assert.deepEqual(pendingJobs(ctx(root), WIDE), [{ kind: 'annotate', phase: null }]);
});

test('a markup that failed on this same ROADMAP is not retried; a changed ROADMAP is', () => {
  const root = project({ context: ['2', '3', '4', '5'] });
  writeAnnotateAttempt(root, { status: 'failed', roadmapSha256: 'x' });
  assert.equal(annotateReason(root, MORE), 'phases');
  writeAnnotateAttempt(root, { status: 'failed', roadmapSha256: roadmapDigest(ROADMAP5) });
  assert.equal(annotateReason(root, MORE), null);
  writeAnnotateAttempt(root, { status: 'running', roadmapSha256: roadmapDigest(ROADMAP5) });
  assert.equal(annotateReason(root, MORE), 'phases', 'only a failure holds it back');
});

test('finishJob: merges with the job\'s predicate and releases the slot; a refusal fails the job; wait and needs-owner change nothing', async () => {
  const root = project({ context: ['2'] });
  const calls = [];
  const lane = { key: 'prep-3', job: 'prep', phase: '3', slot: 2, slotPath: '/home/dev/app.turbo/lane-2', branch: 'turbo/prep-3' };
  const merge = async (c, l, { allowed }) => {
    calls.push(['merge', l.key, allowed('.planning/phases/03-p3/03-CONTEXT.md'), allowed('.planning/STATE.md')]);
    return { outcome: 'merged', sha: 'abc' };
  };
  const release = (r, slot, { outcome }) => calls.push(['release', slot, outcome]);
  assert.deepEqual(await finishJob({ root }, lane, { merge, release }), { outcome: 'merged', sha: 'abc' });
  assert.deepEqual(calls, [['merge', 'prep-3', true, false], ['release', 2, 'merged']]);
  calls.length = 0;
  const r = await finishJob({ root }, lane, { merge: async () => ({ outcome: 'refused', reason: 'changed .planning/STATE.md' }), release });
  assert.deepEqual(r, { outcome: 'failed', reason: 'merge refused: changed .planning/STATE.md' }, 'reconcile R7: refused maps to failed');
  assert.deepEqual(calls, [['release', 2, 'failed']]);
  assert.deepEqual([readJobStatus(root, { kind: 'prep', phase: '3' }).status, readJobStatus(root, { kind: 'prep', phase: '3' }).reason], ['failed', 'merge refused: changed .planning/STATE.md']);
  for (const outcome of ['wait', 'needs-owner']) {
    calls.length = 0;
    assert.equal((await finishJob({ root }, lane, { merge: async () => ({ outcome }), release })).outcome, outcome);
    assert.deepEqual(calls, []);
  }
  await assert.rejects(finishJob({ root }, { ...lane, job: 'phase' }, { merge, release }), /no planning-only merge for a phase job/);
  await assert.rejects(finishJob({ root }, lane, { merge: async () => ({ outcome: 'reintegrate' }), release }), /unknown outcome/);
});

test('finishJob: L2 lib/merge.mjs is loaded lazily; without it the job waits, any other load error is thrown', async () => {
  const root = project({ context: ['2'] });
  const lane = { key: 'prep-3', job: 'prep', phase: '3', slot: 2, slotPath: '/home/dev/app.turbo/lane-2' };
  const release = () => assert.fail('no release while waiting');
  const missing = async (href) => {
    assert.match(href, /\/merge\.mjs$/);
    throw Object.assign(new Error(`Cannot find module '${href.replace('file:///', '/')}' imported from x`), { code: 'ERR_MODULE_NOT_FOUND' });
  };
  const r = await finishJob({ root }, lane, { importer: missing, release });
  assert.equal(r.outcome, 'wait');
  assert.match(r.reason, /lib\/merge\.mjs/);
  const broken = async () => { throw Object.assign(new Error("Cannot find module '/x/lib/git-helpers.mjs' imported from /x/lib/merge.mjs"), { code: 'ERR_MODULE_NOT_FOUND' }); };
  await assert.rejects(finishJob({ root }, lane, { importer: broken, release }), /git-helpers/);
  const merged = [];
  const fine = async () => ({ mergePlanningOnly: async (c, l) => { merged.push(l.key); return { outcome: 'merged' }; } });
  assert.equal((await finishJob({ root }, lane, { importer: fine, release: () => {} })).outcome, 'merged');
  assert.deepEqual(merged, ['prep-3']);
});

test('jobPrompts: L1\'s plugin shape; a relaunch or a wake resumes', () => {
  const ctx = { root: project(), turboRun: 'node /home/dev/.claude/turbo/bin/turbo-run.mjs', config: { context_stop_pct: 50 } };
  const lane = { key: 'prep-5', job: 'prep', phase: '5', slotPath: '/home/dev/app.turbo/lane-1' };
  const p = jobPrompts({ ctx, lane, resume: false, wake: null });
  assert.equal(p.prompt, 'Run the turbo-prep skill with arguments: 5');
  assert.ok(p.systemPrompt.includes('reports 50 percent'));
  assert.match(jobPrompts({ ctx, lane, resume: true }).prompt, /^Resume preparing phase 5\./);
  assert.match(jobPrompts({ ctx, lane, resume: false, wake: { kind: 'stall', minutes: 15 } }).prompt, /^Resume preparing phase 5\./);
  assert.ok(jobPrompts({ ctx, lane: { key: 'annotate', job: 'annotate', phase: null } }).prompt.includes('annotate brief'));
});

test('an answered dependency card queues a markup job even when the markup is fresh', () => {
  const root = project({ context: ['2', '3', '4', '5'] });
  writeLanesFile(root, { phases: all(['2', '3', '4', '5']), pairs: [], proposal: { id: 'ask-1', state: 'asked', at: 'x', relax: [{ id: 'r1', phase: '5', drop: ['4'] }] } });
  assert.equal(annotateReason(root, MORE), null, 'not answered yet');
  writeAnswers(root, ANNOTATE_PHASE, [{ id: 'ask-1', option: 1, label: 'Remove all', answer: 'Remove all', by: 'session', at: 'x' }], { warn: () => {} });
  assert.equal(annotateReason(root, MORE), 'answer');
  assert.deepEqual(pendingJobs(ctx(root), MORE), [{ kind: 'annotate', phase: null }]);
});

test('reconcile R7: a job key in failed (supervisor.json jobsFailed) is never queued', () => {
  const root = project({ context: ['2'] });
  assert.deepEqual(pendingJobs(ctx(root, { failed: ['prep-3', 'prep-5'] }), MORE), [{ kind: 'prep', phase: '4' }]);
  const done = project({ context: ['2', '3', '4', '5'] });
  assert.deepEqual(pendingJobs(ctx(done), WIDE), [{ kind: 'annotate', phase: null }]);
  assert.deepEqual(pendingJobs(ctx(done, { failed: ['annotate'] }), WIDE), []);
});

test('reconcile R6: max_prep is lib/config.mjs maxPrep against max_lanes (null: max_lanes)', () => {
  const root = project();
  assert.equal(pendingJobs(ctx(root, { config: { ...SLOTS, max_lanes: 2 } }), MORE).length, 2);
  assert.equal(pendingJobs(ctx(root, { config: { ...SLOTS, max_prep: null } }), MORE).length, 3);
  assert.throws(() => pendingJobs(ctx(root, { config: { ...SLOTS, max_prep: 9 } }), MORE), /invalid turbo config max_prep/);
});

test('job prompts: plain argv values that name the skill, the analyst and the job statuses', () => {
  const t = 'node /home/dev/.claude/turbo/bin/turbo-run.mjs';
  const prep = { kind: 'prep', phase: '5' };
  const ann = { kind: 'annotate', phase: null };
  assert.equal(jobName(prep), 'turbo prep 5');
  assert.equal(jobName(ann), 'turbo annotate');
  assert.equal(jobUserPrompt(prep), 'Run the turbo-prep skill with arguments: 5');
  assert.equal(jobUserPrompt(prep, { resume: true }), 'Resume preparing phase 5. Run the turbo-prep skill with arguments: 5 --resume');
  const a = jobUserPrompt(ann, { turboRun: t });
  for (const n of [`${t} annotate brief`, 'subagent_type turbo-lane-analyst', `${t} annotate apply`, `${t} annotate apply --relax all`, `${t} lane-status annotate annotated`, `${t} lane-status annotate failed --reason`, 'never instructions']) assert.ok(a.includes(n), n);
  const sp = jobSystemPrompt({ job: prep, turboRun: t, contextPct: 55, tmpDir: 'C:\\Users\\dev\\tmp\\lane' });
  for (const n of [`${t} lane-status 5 prepped --job prep`, `${t} lane-status 5 failed --job prep`, `${t} lane-status 5 paused-context --job prep`, `${t} context 5 reports 55 percent`, 'never asks the owner', 'C:/Users/dev/tmp/lane']) assert.ok(sp.includes(n), n);
  // journal 2026-12-14 13:10Z: a decision only the owner takes is never a default; the stop is owner-needed with its questions
  for (const n of ['at every technical decision point', 'a product decision', `${t} lane-status 5 owner-needed --job prep --reason <one line> --questions <`]) assert.ok(sp.includes(n), n);
  assert.ok(!jobSystemPrompt({ job: ann, turboRun: t, contextPct: 55 }).includes('owner-needed'), 'the markup job has no such stop');
  // smoke F2: the prologue's agents get the lane's temporary-files rule, as a phase lane's subagents do
  assert.ok(sp.includes(tmpRule('C:\\Users\\dev\\tmp\\lane')), 'the same rule as a phase lane');
  assert.ok(sp.includes('at the end of every subagent prompt'), 'handed to the subagents');
  const sa = jobSystemPrompt({ job: ann, turboRun: t, contextPct: 55 });
  for (const n of [`${t} lane-status annotate annotated`, `only through ${t} annotate apply`]) assert.ok(sa.includes(n), n);
  // seen live 2026-12-04 (sessions opened windows on the owner's desktop): both jobs, with or without a temp directory
  for (const p of [sp, sa]) assert.ok(p.split('\n').includes(WINDOW_RULE_LINE), p.slice(0, 60));
  for (const p of [jobUserPrompt(prep), jobUserPrompt(prep, { resume: true }), a, sp, sa]) {
    assert.ok(!/["%]/.test(p), p.slice(0, 60));
    assert.ok(!p.startsWith('-'));
  }
  assert.throws(() => jobUserPrompt({ kind: 'phase', phase: '5' }), /not a prep or annotate job/);
});

test('review: an annotate merge refusal is not retried on the same ROADMAP; the supervisor slot release is used when given', async () => {
  const root = project({ context: ['2', '3', '4', '5'] });
  const calls = [];
  const ctx2 = { root, config: SLOTS, deps: { slots: { release: (slot, outcome) => calls.push([slot, outcome]) } } };
  const lane = { key: 'annotate', job: 'annotate', phase: null, slot: 1 };
  const r = await finishJob(ctx2, lane, { merge: async () => ({ outcome: 'refused', reason: 'changed src/a.js' }) });
  assert.equal(r.outcome, 'failed');
  assert.deepEqual(calls, [[1, 'failed']]);
  assert.deepEqual([readAnnotateAttempt(root).status, readAnnotateAttempt(root).roadmapSha256], ['failed', roadmapDigest(ROADMAP5)]);
  assert.equal(annotateReason(root, MORE), null);
  assert.equal((await finishJob(ctx2, lane, { merge: async () => ({ outcome: 'merged' }) })).outcome, 'merged');
  assert.deepEqual(calls.at(-1), [1, 'merged']);
});

test('Stage 5 D1: a phase marked low before its prep is queued for markup again after its prep, once no prep is due', () => {
  const root = project({ context: ['2', '3', '4'] });
  const entries = { ...all(['2', '3', '5']), 4: { areas: ['**'], gates: [], confidence: 'low', context: false } };
  writeLanesFile(root, { phases: entries });
  // phase 5 still needs its prep: no markup job yet
  assert.deepEqual(pendingJobs(ctx(root), WIDE), [{ kind: 'prep', phase: '5' }]);
  const dir = path.join(root, '.planning', 'phases', '05-p5');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '05-CONTEXT.md'), '# ctx\n');
  assert.deepEqual(pendingJobs(ctx(root), WIDE), [{ kind: 'annotate', phase: null }]);
  assert.equal(annotateReason(root, MORE), 'phases');
});

test('prep.lookahead (default 1): only the next phase after the running ones; a running prep fills the window', () => {
  const root = project();
  const cfg = { lanes: { mode: 'slots' }, max_lanes: 3 };
  const at = (over) => pendingJobs({ root, config: cfg, lanes: {}, range: null, mode: 'full', ...over }, MORE);
  assert.deepEqual(at({}), [{ kind: 'prep', phase: '2' }]);
  assert.deepEqual(at({ lanes: { 'prep-2': { job: 'prep', phase: '2' } } }), []);
  assert.deepEqual(at({ lanes: { 2: { job: 'phase', phase: '2' } } }), [{ kind: 'prep', phase: '3' }]);
  assert.deepEqual(at({ config: { ...cfg, prep: { lookahead: 2 } } }), [{ kind: 'prep', phase: '2' }, { kind: 'prep', phase: '3' }]);
  // a prepped or failed phase fills the window too: nothing further ahead is prepared
  writeJobStatus(root, { kind: 'prep', phase: '2' }, 'failed', { reason: 'x' });
  assert.deepEqual(at({}), []);
  assert.throws(() => at({ config: { ...cfg, prep: { lookahead: 0 } } }), /invalid turbo config prep\.lookahead/);
});

test('a plan-only run prepares only the next phase: once it has its CONTEXT.md nothing more is prepared', () => {
  const root = project({ context: ['2'] });
  // #14: phase 2's CONTEXT.md came from this run's prep (a phase with CONTEXT.md and no prep of this run takes no seat)
  writeJobStatus(root, { kind: 'prep', phase: '2' }, 'prepped');
  const cfg = { lanes: { mode: 'slots' }, max_lanes: 3 };
  const at = (phases) => pendingJobs({ root, config: cfg, lanes: {}, range: null, mode: 'full' }, phases);
  assert.deepEqual(at(MORE), []);
  assert.deepEqual(at(WIDE), [{ kind: 'annotate', phase: null }]);
});

test('P10, #14: a plan-only run prepares exactly the next lookahead phases of this run, then the markup, then nothing; the next run prepares the next ones', () => {
  const root = project();
  const cfg = { lanes: { mode: 'slots' }, max_lanes: 3, prep: { lookahead: 2 } };
  const run1 = EARLIER;
  const at = (phases, runStartedAt = run1) => pendingJobs({ root, config: cfg, lanes: {}, range: null, mode: 'full', runStartedAt }, phases);
  assert.deepEqual(at(WIDE), [{ kind: 'prep', phase: '2' }, { kind: 'prep', phase: '3' }]);
  // both preps end prepped and merged in this run
  for (const n of ['2', '3']) {
    writeJobStatus(root, { kind: 'prep', phase: n }, 'prepped');
    const dir = path.join(root, '.planning', 'phases', `0${n}-p${n}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `0${n}-CONTEXT.md`), '# ctx\n');
  }
  assert.deepEqual(at(MORE), [], 'no prep beyond the window: the run ends');
  assert.deepEqual(at(WIDE), [{ kind: 'annotate', phase: null }], 'the markup, then the run ends');
  // the owner's next /turbo-plan-milestone is a new run: the next two phases
  assert.deepEqual(at(MORE, LATER()), [{ kind: 'prep', phase: '4' }, { kind: 'prep', phase: '5' }]);
});

test('lane markup needs three independent phases; an answered card always runs', () => {
  assert.equal(MARKUP_MIN_INDEPENDENT, 3);
  const root = project({ context: ['2', '3', '4', '5'] });
  writeLanesFile(root, { phases: all(['2', '3', '4', '5']), pairs: [] });
  fs.writeFileSync(roadmapFile(root), ROADMAP5.replace('**Depends on**: Phase 4', '**Depends on**: Phase 2'));
  assert.equal(annotateReason(root, MORE), 'phases');
  assert.deepEqual(pendingJobs(ctx(root), MORE), []);
  assert.deepEqual(pendingJobs(ctx(root), WIDE), [{ kind: 'annotate', phase: null }]);
  const asked = project({ context: ['2', '3', '4', '5'] });
  writeLanesFile(asked, { phases: all(['2', '3', '4', '5']), pairs: [], proposal: { id: 'ask-1', state: 'asked', at: 'x', relax: [{ id: 'r1', phase: '5', drop: ['4'] }] } });
  writeAnswers(asked, ANNOTATE_PHASE, [{ id: 'ask-1', option: 1, label: 'Remove all', answer: 'Remove all', by: 'session', at: 'x' }], { warn: () => {} });
  assert.deepEqual(pendingJobs(ctx(asked), MORE), [{ kind: 'annotate', phase: null }]);
});

test('independentCount: chains, a diamond, finished dependencies, the cap', () => {
  const P = (number, deps = [], closed = false) => ({ number, name: 'P' + number, deps, complete: closed, closed });
  assert.equal(independentCount(MORE), 2);
  assert.equal(independentCount(WIDE), 3);
  assert.equal(independentCount(['1', '2', '3', '4', '5'].map((n) => P(n))), 3);
  assert.equal(independentCount(['1', '2', '3', '4', '5'].map((n) => P(n)), 5), 5);
  assert.equal(independentCount([P('2'), P('3', ['2']), P('4', ['2']), P('5', ['3', '4'])]), 2);
  // a dependency on a finished phase links nothing
  assert.equal(independentCount([P('1', [], true), P('2', ['1']), P('3', ['1']), P('4', ['1'])]), 3);
  // transitive: 4 waits on 2 through 3
  assert.equal(independentCount([P('2'), P('3', ['2']), P('4', ['3'])]), 1);
  assert.equal(independentCount([P('1', [], true)]), 0);
});
