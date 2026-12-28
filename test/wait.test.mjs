import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { A, P, annotated, freshLanes, lanesHarness } from './helpers/lanes.mjs';
import { finishPhase, fixOnMain, gapLane, laneOf, laneProject, mergeCtx, reportReady } from './helpers/lane-merge.mjs';
import { tmpDir, tmpGitRepo } from './helpers/tmp.mjs';
import { tick } from '../lib/supervisor.mjs';
import { writeJobStatus, writeLaneStatus } from '../lib/run-status.mjs';
import { mergeFollowUp, mergeReady, mergeState } from '../lib/merge.mjs';
import { askOwner, readQuestions, writeQuestions } from '../lib/questions.mjs';
import { completeStep } from '../lib/phase-progress.mjs';
import { setStep } from '../lib/build.mjs';
import { saveBuildState } from '../lib/build-queue.mjs';
import { handBack, writeAttend } from '../lib/attend.mjs';
import { writeOwnerStop } from '../lib/autostart.mjs';
import { createGit, pushTick, recordFile, requestPush } from '../lib/push.mjs';
import { DEFAULTS, pushSettings } from '../lib/config.mjs';
import { writeJsonAtomic } from '../lib/fsx.mjs';
import { LOG_LINES, stampedLine } from '../lib/log-lines.mjs';
import { githubFacts, logFacts, logFile, quietMinutes, readLog, recordFacts, runWait } from '../lib/wait.mjs';

// turbo-run wait. Every event is pinned to the code that writes it: the real supervisor's ticks, the real merge, the real
// questions and step records make the state, and the wait reads what they left on disk.
const START = Date.parse('2026-01-01T10:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
const runFile = (root, name) => path.join(root, '.planning', 'turbo', 'run', name);
const heads = (facts) => facts.map((f) => f.head);

function project() {
  const root = path.join(tmpDir('wait'), 'app');
  fs.mkdirSync(path.join(root, '.planning', 'turbo', 'run'), { recursive: true });
  fs.mkdirSync(path.join(root, '.planning', 'turbo', 'logs'), { recursive: true });
  return root;
}
const running = (over = {}) => ({ pid: 4242, runStartedAt: iso(START), updatedAt: iso(START), finished: false, halted: false, lanes: {}, ...over });
const saveSup = (root, sup) => writeJsonAtomic(runFile(root, 'supervisor.json'), sup);
const lane = (phase, over = {}) => ({ key: phase, job: 'phase', phase, slot: 1, slotPath: null, sessionId: 's1', launchedAt: iso(START), notified: {}, ...over });
const ask = (root, phase, over = {}) => askOwner(root, phase, { question: 'Which currency should the report use?', options: [{ label: 'Euro', description: 'as in the old report' }, { label: 'Dollar', description: 'as in the shop' }], recommended: 2, ...over }).question;

// What the wait sees after the ticks of a harness: the state as the daemon writes it, its log lines with their time.
function seen(h, s, { alive = true } = {}) {
  const sup = { ...running(), ...s, lanes: s.lanes };
  return { records: recordFacts(h.root, { sup, alive }).facts, log: logFacts(h.root, h.logs.map((text) => ({ at: h.at(), text }))) };
}

test('pinned to the supervisor: a lane that halts, blocks or stops for the owner without a question', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2')], lanes: annotated({ 1: A('a/**'), 2: A('b/**') }) });
  let s = await tick(freshLanes(), h.ctx);
  assert.deepEqual(seen(h, s), { records: [], log: [] }, 'two lanes at work: nothing to tell');
  writeLaneStatus(h.root, '1', 'failed', { reason: 'the build broke', at: h.at() });
  h.agentOf('1').state = 'blocked';
  h.agentOf('2').state = 'blocked';
  s = await tick(s, h.ctx);
  assert.ok(s.lanes['1'].halted);
  assert.deepEqual(heads(seen(h, s).records), ['halted: Phase 1 stopped: its session failed']);
  h.advance(20);
  h.ctx.deps.claude.resume = null; // no stall wake: the block is the owner's
  s = await tick(s, h.ctx);
  assert.equal(s.lanes['2'].notified.blocked, true);
  const facts = seen(h, s).records;
  assert.match(heads(facts).join('\n'), /^stop for the owner: phase 2: its session ended its turn without a result \(since /m);
  h.advance(1);
  writeLaneStatus(h.root, '2', 'needs-owner', { reason: 'a login only you can do', at: h.at() });
  s = await tick(s, h.ctx);
  const stop = seen(h, s).records.find((f) => f.head === 'stop for the owner: phase 2');
  assert.equal(stop.lines[0], 'a login only you can do');
  assert.equal(stop.key, `stop:2:${h.at()}`);
});

test('pinned to the supervisor: a prep that fails, merges, waits for its merge or stops for the owner', async () => {
  const outcomes = [{ outcome: 'needs-owner', reason: 'merging turbo/prep-3 into main failed: a conflict' }, { outcome: 'merged' }];
  const h = lanesHarness({
    phases: [P('1'), P('2', ['1']), P('3', ['2']), P('4', ['3'])], slots: 4, maxLanes: 4,
    jobs: () => [{ kind: 'prep', phase: '2' }, { kind: 'prep', phase: '3' }, { kind: 'prep', phase: '4' }],
    finish: () => outcomes.shift(),
  });
  let s = await tick(freshLanes(), h.ctx);
  writeJobStatus(h.root, { kind: 'prep', phase: '2' }, 'failed', { reason: 'no research', at: h.at() });
  writeJobStatus(h.root, { kind: 'prep', phase: '3' }, 'prepped', { at: h.at() });
  writeJobStatus(h.root, { kind: 'prep', phase: '4' }, 'owner-needed', { reason: 'which plan is sold first', at: h.at() });
  for (const k of ['prep-2', 'prep-3', 'prep-4']) h.agentOf(k).state = 'blocked';
  s = await tick(s, h.ctx);
  let now = seen(h, s);
  assert.deepEqual(heads(now.records).sort(), ['prep failed: phase 2', 'prep stopped for the owner: phase 4']);
  assert.deepEqual(now.records.find((f) => f.head.startsWith('prep stopped')).lines, ['which plan is sold first']);
  assert.deepEqual(now.log.map((f) => [f.head, f.lines]), [['stop for the owner: the prep of phase 3 waits', ['merging turbo/prep-3 into main failed: a conflict']]]);
  h.logs.length = 0;
  fs.mkdirSync(path.join(h.root, '.planning', 'phases', '03-shop'), { recursive: true });
  fs.writeFileSync(path.join(h.root, '.planning', 'phases', '03-shop', '03-CONTEXT.md'), '# Context\n');
  s = await tick(s, h.ctx);
  now = seen(h, s);
  assert.deepEqual(heads(now.log), ['prep merged: phase 3 is prepared ahead']);
  assert.match(now.log[0].lines[0], /^its decisions: .*\/\.planning\/phases\/03-shop\/03-CONTEXT\.md$/);
});

test('pinned to the supervisor: a phase done without a merge record is its log line; the end of the run and a run nothing can go on in are supervisor.json', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2')] });
  let s = await tick(freshLanes(), h.ctx);
  h.phases[0].complete = true;
  writeLaneStatus(h.root, '1', 'done', { at: h.at() });
  h.agentOf('1').state = 'blocked';
  s = await tick(s, h.ctx);
  assert.deepEqual(heads(seen(h, s).log), ['done: phase 1']);
  h.phases[1].complete = true;
  writeLaneStatus(h.root, '2', 'done', { at: h.at() });
  h.agentOf('2').state = 'blocked';
  s = await tick(s, h.ctx);
  assert.equal(s.finished, true);
  assert.deepEqual(heads(seen(h, s).records), ['run over: the milestone is done']);
  assert.deepEqual(heads(recordFacts(h.root, { sup: { ...running(), ...s, range: { from: '1', to: '2' } }, alive: false }).facts), ['run over: phases 1–2 are done']);

  const loop = lanesHarness({ phases: [P('1', ['2']), P('2', ['1'])] });
  const idle = await tick(freshLanes(), loop.ctx);
  assert.equal(idle.noReady, true);
  const still = seen(loop, idle).records;
  assert.deepEqual(heads(still), ['the run stands still: no phase can start']);
  assert.match(still[0].lines[0], /^phases 1, 2 are parked or wait on each other/);
});

test('what turbo handles itself is no event: a stall wake, a reintegrate, a red CI the lane repairs, a merge that waits', async () => {
  const outcomes = [{ outcome: 'wait', reason: 'main is dirty' }, { outcome: 'reintegrate', reason: 'main moved' }];
  const h = lanesHarness({ phases: [P('1')], merge: () => outcomes.shift() ?? { outcome: 'wait', reason: 'x' } });
  let s = await tick(freshLanes(), h.ctx);
  writeLaneStatus(h.root, '1', 'ready', { at: h.at() });
  h.agentOf('1').state = 'blocked';
  s = await tick(s, h.ctx);
  s = await tick(s, h.ctx);
  assert.equal(h.resumed.length, 1, 'the lane was woken to integrate again');
  assert.deepEqual(seen(h, s), { records: [], log: [] });
  const lines = ['phase 1: CI is red after the merge (abc); waking session s1', 'ci p1: red on abc1234: test', 'phase 1 build: step discuss done', 'lane annotate merged', 'phase 1: no transcript write for 20 min; waking session s1', 'phase 1 build: test-changed: 2 flaky'];
  assert.deepEqual(logFacts(h.root, lines.map((text) => ({ at: h.at(), text }))), []);
});

test('the wording of the log lines and the patterns that read them agree', () => {
  assert.equal(LOG_LINES.phaseDone.re.exec(LOG_LINES.phaseDone.line('4.1'))[1], '4.1');
  assert.equal(LOG_LINES.jobMerged.re.exec(LOG_LINES.jobMerged.line('prep-5'))[1], 'prep-5');
  assert.deepEqual([...LOG_LINES.jobWaits.re.exec(LOG_LINES.jobWaits.line('prep-5', 'a: b'))].slice(1), ['prep-5', 'a: b']);
  assert.deepEqual(stampedLine('2026-01-01T00:00:00.123Z phase 1 done'), { at: '2026-01-01T00:00:00.123Z', text: 'phase 1 done' });
  assert.equal(stampedLine('    at Object.<anonymous> (file.mjs:1:1)'), null);
});

test('a question card: its phase, id, words and options; an answered one is no stop; an attended phase asks in its sitting', () => {
  const root = project();
  const sup = running({ lanes: { 3: lane('3') } });
  const q = ask(root, '3');
  let { facts } = recordFacts(root, { sup, alive: true });
  assert.equal(facts.length, 1, 'the needs-owner record of the same stop is not told beside its card');
  assert.equal(facts[0].head, 'question card: phase 3, card ask-1');
  assert.deepEqual(facts[0].lines, [
    'Which currency should the report use?',
    '1. Dollar (recommended) · 2. Euro · or own words',
    'all of it: turbo-run questions --open · answer: turbo-run answer 3 ask-1 --option <k> --by <session|agent>',
  ]);
  // answered, not yet taken by the lane: its needs-owner record is still there
  writeQuestions(root, '3', readQuestions(root, '3').map((x) => ({ ...x, state: 'answered', answer: { option: 1, by: 'session', at: iso(START) } })));
  assert.deepEqual(recordFacts(root, { sup, alive: true }).facts, []);
  writeQuestions(root, '3', [{ ...q, rev: 2 }]);
  assert.equal(recordFacts(root, { sup, alive: true }).facts[0].key, 'card:3:ask-1:2', 'asked again: another event');
  writeQuestions(root, '3', [{ ...q, sitting: true, options: [] }]);
  assert.deepEqual(recordFacts(root, { sup, alive: true }).facts[0].lines, ['Which currency should the report use?', 'all of it: turbo-run questions --open · a live sitting: turbo-run attend 3']);
  writeAttend(root, '3', { sessionId: null, owner: null });
  assert.deepEqual(recordFacts(root, { sup, alive: true }).facts, []);
});

test('a secret or a terminal escape in a record never reaches what the wait prints', () => {
  const root = project();
  const token = `ghp_${'a1B2'.repeat(9)}`;
  writeLaneStatus(root, '3', 'needs-owner', { reason: `the login \u001b[31m${token}\u001b[0m\nfailed`, at: iso(START + 1000) });
  const { facts } = recordFacts(root, { sup: running({ lanes: { 3: lane('3') } }), alive: true });
  assert.equal(facts[0].lines[0], 'the login [secret] failed');
});

test('pinned to the supervisor: a lane its wakes did not reach, a lane and a supervisor whose checks keep failing', async () => {
  const h = lanesHarness({ phases: [P('1')] });
  let s = await tick(freshLanes(), h.ctx);
  // silent since the launch, also after its wakes
  h.ctx.deps.lanes.activity = () => ({ lastMs: START - 86400000, active: 0 });
  for (let i = 0; i < 6 && !s.lanes['1'].notified.stalled; i++) {
    h.advance(20);
    s = await tick(s, h.ctx);
  }
  assert.equal(s.lanes['1'].notified.stalled, true);
  assert.deepEqual(heads(seen(h, s).records), ['stop for the owner: phase 1: its session writes nothing, and waking it did not help']);

  const l = lanesHarness({ phases: [P('1')], merge: () => { throw new Error('git broke'); } });
  s = await tick(freshLanes(), l.ctx);
  writeLaneStatus(l.root, '1', 'ready', { at: l.at() });
  l.agentOf('1').state = 'blocked';
  for (let i = 0; i < 3; i++) {
    l.advance(10);
    s = await tick(s, l.ctx);
  }
  assert.match(heads(seen(l, s).records).join('\n'), /^stop for the owner: phase 1: turbo's check of it has failed since \S+$/);
  l.ctx.deps.loadPhases = () => { throw new Error('gsd-core not found'); };
  for (let i = 0; i < 3; i++) {
    l.advance(10);
    s = await tick(s, l.ctx);
  }
  assert.match(heads(seen(l, s).records).at(-1), /^the supervisor's checks have failed since \S+: nothing goes on$/);
});

// the read of 0.13.0: a finished phase waited for hours on one uncommitted line, and only the desktop was told
test('pinned to the merge: a finished phase the main folder\'s uncommitted changes keep from its merge is told once, after minutes, with the files; no more once it is merged', async () => {
  const p = laneProject();
  finishPhase(p);
  reportReady(p);
  p.writeMain('src/app.js', 'export const app = 2;\n');
  const m = mergeCtx(p);
  assert.equal((await mergeReady(m.ctx, laneOf(p))).outcome, 'wait');
  const sup = running({ lanes: { 3: laneOf(p) } });
  let { facts } = recordFacts(p.root, { sup, alive: true });
  assert.deepEqual(heads(facts), ['phase 3 is finished, but cannot be merged']);
  assert.equal(facts[0].lines[0], 'the main checkout has uncommitted changes: src/app.js');
  assert.ok(facts[0].settleMs >= 2 * 60000 && facts[0].settleMs <= 5 * 60000);
  const { key } = facts[0];
  p.writeMain('README.md', '# more\n');
  p.inMain('add', '-A');
  await mergeReady(m.ctx, laneOf(p));
  assert.equal(recordFacts(p.root, { sup, alive: true }).facts[0].key, key, 'more files: the same wait');
  p.commitMain('feat: a small fix');
  assert.equal((await mergeReady(m.ctx, laneOf(p))).outcome, 'reintegrate');
  assert.deepEqual(recordFacts(p.root, { sup, alive: true }).facts, [], 'the lane\'s turn: the reason the record still holds is over');
  reportReady(p);
  assert.equal((await mergeReady(m.ctx, laneOf(p))).outcome, 'merged');
  ({ facts } = recordFacts(p.root, { sup, alive: true }));
  assert.match(heads(facts).join(), /^merged: phase 3 /);
});

test('pinned to the supervisor: a prep the main folder keeps from its merge; no slot to work in, refused or untrusted, while no phase runs', async () => {
  const h = lanesHarness({ phases: [P('1'), P('2', ['1'])], jobs: () => [{ kind: 'prep', phase: '2' }], finish: () => ({ outcome: 'wait', reason: 'the main checkout has uncommitted changes: a.txt' }) });
  let s = await tick(freshLanes(), h.ctx);
  writeJobStatus(h.root, { kind: 'prep', phase: '2' }, 'prepped', { at: h.at() });
  h.agentOf('prep-2').state = 'blocked';
  s = await tick(s, h.ctx);
  const prep = seen(h, s).records;
  assert.deepEqual(heads(prep), ['prep of phase 2 is finished, but cannot be merged']);
  assert.equal(prep[0].lines[0], 'the main checkout has uncommitted changes: a.txt');

  const why = 'slot 1 has branches with commits main does not have (turbo/p0): nothing was changed';
  for (const kind of ['refused', 'untrusted']) {
    const one = lanesHarness({ phases: [P('1')], slots: 1, maxLanes: 1 });
    if (kind === 'refused') one.refuse[1] = why;
    else one.trust[1] = false;
    let t = await tick(freshLanes(), one.ctx);
    one.advance(16);
    t = await tick(t, one.ctx);
    const { records } = seen(one, t);
    assert.deepEqual(heads(records), ['no phase runs: turbo has no slot it can use'], kind);
    assert.match(records[0].lines[0], kind === 'refused' ? /^slot 1 has branches with commits main does not have \(turbo\/p0\)/ : /^slot 1: Claude Code does not trust its folder: open claude in .*lane-1 once and accept the trust dialog$/);
    assert.deepEqual(recordFacts(one.root, { sup: { ...running(), ...t, lanes: { 1: lane('1') } }, alive: true }).facts, [], 'a phase runs: the other slots are status\'s to name');
  }
});

test('pinned to the push work: a refused and a diverged push', async () => {
  const root = tmpGitRepo();
  const env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, '.git', 'no-global-config'), GIT_CONFIG_NOSYSTEM: '1' };
  const git = createGit(root, { env });
  const bare = path.join(tmpDir('bare'), 'remote.git');
  git(['init', '-q', '--bare', '-b', 'main', bare]);
  fs.mkdirSync(path.join(root, '.planning', 'turbo', 'run'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'turbo', '.gitignore'), 'run/\nlogs/\nlocks/\n');
  git(['remote', 'add', 'origin', bare]);
  git(['push', '-q', 'origin', 'main']);
  const push = pushSettings({ mode: 'after-phase', ci: 'none' });
  const ctx = { root, config: { ...structuredClone(DEFAULTS), push }, deps: { git, gh: () => { throw new Error('gh is not expected here'); }, notify: async () => {}, log: () => {} } };
  const once = async (file) => {
    fs.writeFileSync(path.join(root, file), 'x\n');
    git(['add', '-A']);
    git(['commit', '-q', '-m', `change ${file}`]);
    requestPush({ root, phase: '3', settings: push, git });
    await pushTick(ctx, new Date());
    return heads(recordFacts(root, { sup: running(), alive: true }).facts);
  };
  // the refusal and the card turbo raises over it are one event
  assert.deepEqual(await once('server.log'), ['question card: phase 3, card ask-1']);
  const refused = recordFacts(root, { sup: running(), alive: true }).facts[0];
  writeQuestions(root, '3', []);
  const alone = recordFacts(root, { sup: running(), alive: true }).facts;
  assert.deepEqual([heads(alone), alone[0].key], [['push refused: phase 3'], refused.key]);
  const other = String(git(['commit-tree', 'HEAD~1^{tree}', '-p', 'HEAD~1', '-m', 'somebody else'])).trim();
  git(['push', '-q', 'origin', `${other}:refs/heads/main`]);
  assert.deepEqual(await once('b.txt'), ['push diverged: phase 3']);
});

test('pinned to the merge: held after it went into main it is a stop, merged is its record, and done, once released, is told as one event with it', async () => {
  const p = laneProject();
  gapLane(p);
  const m = mergeCtx(p);
  const look = () => recordFacts(p.root, { sup: running({ lanes: { 3: laneOf(p) } }), alive: true }).facts;
  assert.equal((await mergeReady(m.ctx, laneOf(p))).outcome, 'needs-owner');
  assert.deepEqual(heads(look()), ['stop for the owner: the merge of phase 3']);
  assert.match(look()[0].lines[0], /verification is incomplete: status gaps_found; the merge stays$/);
  assert.equal(look()[0].lines[1], 'after the fix: turbo-run resume 3');
  fixOnMain(p);
  handBack(p.root, '3', { phaseRoot: p.slot });
  assert.equal((await mergeReady(m.ctx, laneOf(p), { again: true })).outcome, 'merged');
  const sha = mergeState(p.root, '3').finalSha.slice(0, 7);
  const merged = look();
  assert.deepEqual(heads(merged), [`merged: phase 3 into the main branch at ${sha}`]);
  assert.ok(merged[0].news && merged[0].settleMs > 0);
  m.ctx.deps.releaseSlot = () => {};
  assert.equal((await mergeFollowUp(m.ctx, laneOf(p))).outcome, 'released');
  const done = look();
  assert.equal(done[0].head, `done: phase 3, merged into the main branch at ${sha}`);
  assert.equal(done[0].covers, merged[0].key);
  assert.deepEqual(logFacts(p.root, [{ at: iso(START), text: LOG_LINES.phaseDone.line('3') }]), [], 'the log line of the same end is not told beside it');
});

test('a push turbo could not do: refused, diverged, failed for good; one the supervisor tries again by itself is none, and the stop it causes is not told twice', () => {
  const root = project();
  const base = { requestId: 'r1', phase: '3', remote: 'origin', branch: 'main', sha: 'a'.repeat(40), at: iso(START) };
  const put = (rec) => writeJsonAtomic(recordFile(root, '3'), { ...base, ...rec });
  writeLaneStatus(root, '3', 'needs-owner', { reason: 'refused', at: iso(START + 1000) });
  const look = () => heads(recordFacts(root, { sup: running({ lanes: { 3: lane('3') } }), alive: true }).facts);
  put({ outcome: 'refused', refusal: '0123abcd', findings: [{ file: '.env', kind: 'forbidden name .env*' }] });
  assert.deepEqual(look(), ['push refused: phase 3']);
  put({ outcome: 'diverged' });
  assert.deepEqual(look(), ['push diverged: phase 3']);
  put({ outcome: 'failed', reason: 'permission denied' });
  assert.deepEqual(look(), ['push failed: phase 3']);
  put({ outcome: 'failed', reason: 'timed out', retry: { tries: 6, next: iso(START), told: true } });
  assert.deepEqual(look(), ['push failed: phase 3']);
  put({ outcome: 'failed', reason: 'timed out', retry: { tries: 1, next: iso(START), told: false } });
  assert.deepEqual(look(), ['stop for the owner: phase 3'], 'the push goes on; only the lane\'s own stop is left');
  // the card over a refusal is the same event as the refusal
  put({ outcome: 'refused', refusal: '0123abcd', findings: [] });
  const q = ask(root, '3');
  writeQuestions(root, '3', [{ ...q, push: { refusal: '0123abcd' } }]);
  assert.deepEqual(recordFacts(root, { sup: running({ lanes: { 3: lane('3') } }), alive: true }).facts.map((f) => f.key), ['push:3:0123abcd']);
});

test('the discussion of a phase is done: from the lane\'s step record and from the build\'s; a CONTEXT.md the main folder has already is no news', () => {
  const root = project();
  const slot = path.join(path.dirname(root), 'app.turbo', 'lane-1');
  const put = (dir, text) => {
    fs.mkdirSync(path.join(dir, '.planning', 'phases', '03-shop'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.planning', 'phases', '03-shop', '03-CONTEXT.md'), text);
  };
  const sup = running({ lanes: { 3: lane('3', { slotPath: slot }) } });
  const look = () => recordFacts(root, { sup, alive: true }).facts;
  put(slot, '# Context\n- a decision\n');
  completeStep(root, '3', 'freshness');
  assert.deepEqual(look(), []);
  completeStep(root, '3', 'discuss');
  assert.deepEqual(heads(look()), ['discussion done: phase 3']);
  assert.match(look()[0].lines[0], /lane-1\/\.planning\/phases\/03-shop\/03-CONTEXT\.md$/);
  put(root, '# Context\r\n- a decision\r\n');
  assert.deepEqual(look(), [], 'the prep that merged it was told');
  fs.rmSync(path.join(root, '.planning', 'phases'), { recursive: true });
  fs.rmSync(runFile(root, 'phase-p3.json'));
  const state = { v: 1, slices: {}, order: [], edges: [] };
  setStep(state, 'discuss', { state: 'skipped' });
  saveBuildState(path.dirname(runFile(root, 'x')), '3', state);
  assert.deepEqual(look(), []);
  setStep(state, 'discuss', { state: 'done' });
  saveBuildState(path.dirname(runFile(root, 'x')), '3', state);
  assert.deepEqual(heads(look()), ['discussion done: phase 3']);
});

test('the supervisor: gone, hung, ended without a word, stopped, damaged; a sitting that stopped it and a run that was never started are no event', () => {
  const root = project();
  const look = (sup, over = {}) => recordFacts(root, { sup, alive: false, pidRuns: () => false, ...over });
  assert.deepEqual([look(null).run.state, look(null).facts], ['never', []]);
  let r = look(running());
  assert.equal(r.facts[0].key, `dead:4242:${iso(START)}`);
  assert.match(r.facts[0].head, /^supervisor gone: pid 4242 .*\(it crashed or was ended\)$/);
  assert.match(look(running(), { pidRuns: () => true }).facts[0].head, /\(hung, or another program has that pid now\)$/);
  r = look(running({ pid: null }), { tail: () => ['daemon fatal: disk full'] });
  assert.deepEqual([r.facts[0].head, r.facts[0].lines[0]], ['supervisor gone: it ended before the run was over', 'log: daemon fatal: disk full']);
  r = look(running({ pid: null, halted: true, lanes: undefined, lane: { phase: '3', notified: {}, launchedAt: iso(START) } }));
  assert.match(r.facts[0].head, /^the run halted at phase 3/);
  writeAttend(root, '3', { sessionId: null, owner: null });
  assert.deepEqual(look(running({ pid: null, lanes: undefined, lane: { phase: '3', notified: {}, launchedAt: iso(START) } })).facts, []);
  fs.rmSync(runFile(root, 'p3-attend.json'), { force: true });
  writeOwnerStop(root, iso(START));
  r = look(running({ pid: null }));
  assert.deepEqual([r.run.state, r.facts[0].news], ['stopped', true]);
  r = look(null, { damaged: { why: '526 zero bytes', at: iso(START) } });
  assert.match(r.facts[0].head, /^supervisor crashed: its state file is damaged \(526 zero bytes\)$/);
});

// ---- the log ----

test('the log is read on from its place: a half-written line waits, a split character stays whole, a rotated or cut log starts anew without the lines read', () => {
  const root = project();
  const file = logFile(root);
  assert.deepEqual(readLog(file, null), { lines: [], place: { offset: 0, head: null, at: null } });
  fs.writeFileSync(file, `${iso(START)} old\n${iso(START + 1)} be`);
  let r = readLog(file, null);
  assert.deepEqual([r.lines, r.place.at], [[], iso(START)], 'the first wait: the log so far is history');
  fs.appendFileSync(file, 'gun\n');
  assert.deepEqual(readLog(file, r.place).lines, [{ at: iso(START + 1), text: 'begun' }]);
  fs.writeFileSync(file, `${iso(START)} old\n`);
  assert.deepEqual(readLog(file, { ...r.place, offset: 900 }).lines, [], 'cut before the first new line: its history stays history');
  r = readLog(file, null);
  assert.equal(readLog(file, r.place).place, r.place, 'nothing new: nothing changes');
  const word = Buffer.from(`${iso(START + 1)} фаза\n`);
  fs.appendFileSync(file, Buffer.concat([word, Buffer.from(`${iso(START + 2)} half`)]));
  r = readLog(file, r.place);
  assert.deepEqual(r.lines, [{ at: iso(START + 1), text: 'фаза' }]);
  fs.appendFileSync(file, ' and whole\n    at a stack line\n');
  r = readLog(file, r.place);
  assert.deepEqual(r.lines, [{ at: iso(START + 2), text: 'half and whole' }]);
  // cut to its last lines: the kept ones were read
  fs.writeFileSync(file, `${iso(START + 2)} half and whole\n${iso(START + 3)} new\n`);
  r = readLog(file, r.place);
  assert.deepEqual(r.lines, [{ at: iso(START + 3), text: 'new' }]);
  // rotated: another beginning, longer than the place
  fs.writeFileSync(file, `${iso(START + 4)} ${'x'.repeat(4000)}\n${iso(START + 5)} last\n`);
  r = readLog(file, r.place);
  assert.deepEqual(r.lines.map((l) => l.at), [iso(START + 4), iso(START + 5)]);
  fs.rmSync(file);
  assert.deepEqual(readLog(file, r.place), { lines: [], place: r.place }, 'gone for a moment');
  // made anew, still with a half line only
  fs.writeFileSync(file, `${iso(START + 6)} ha`);
  r = readLog(file, r.place);
  assert.deepEqual(r.lines, []);
  fs.appendFileSync(file, 'lf\n');
  assert.deepEqual(readLog(file, r.place).lines, [{ at: iso(START + 6), text: 'half' }]);
});

// ---- GitHub ----

const gitOf = (url = 'https://github.com/acme/shop.git') => (args) => {
  if (args[0] === 'remote') return `${url}\n`;
  if (args[0] === 'symbolic-ref') return 'refs/heads/main\n';
  throw new Error(`git ${args.join(' ')}`);
};
const run = (databaseId, name, conclusion, status = 'completed') => ({ databaseId, name, status, conclusion });

test('GitHub: a workflow whose newest finished run on the main branch is red, and each open alert; every call only reads', () => {
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    if (args[0] === 'run') return JSON.stringify([run(9, 'test', '', 'in_progress'), run(8, 'test', 'cancelled'), run(7, 'test', 'failure'), run(6, 'lint', 'success'), run(5, 'lint', 'failure')]);
    if (args[1].includes('dependabot')) return JSON.stringify([{ n: 12, level: 'high', what: 'left-pad' }]);
    if (args[1].includes('secret-scanning')) return JSON.stringify([{ n: 1, level: 'secret', what: 'a token' }]);
    throw new Error('HTTP 404');
  };
  const facts = githubFacts('/x', { git: gitOf(), gh });
  assert.deepEqual(facts.map((f) => [f.key, f.head]), [
    ['ci:7', 'red CI on main: test (failure)'],
    ['alert:dependabot:12', 'security alert: Dependabot #12, high: left-pad'],
    ['alert:secret-scanning:1', 'security alert: secret scanning #1, secret: a token'],
  ]);
  assert.deepEqual(calls[0].slice(0, 6), ['run', 'list', '-R', 'acme/shop', '--branch', 'main']);
  for (const c of calls.slice(1)) {
    assert.match(c[1], /^repos\/acme\/shop\/[a-z-]+\/alerts\?state=open&per_page=100$/);
    assert.ok(!c.some((a) => /^(?:-X|--method|-f|-F|--field|--raw-field|--input)$/.test(a)), c.join(' '));
  }
  assert.ok(!calls.find((c) => c[1]?.includes('secret-scanning')).at(-1).includes('.secret,'), 'the secret itself is never asked for');
});

test('GitHub silent: no remote, another server, no gh, no login, answers that are no JSON', () => {
  const gone = () => { throw new Error('gh failed'); };
  assert.deepEqual(githubFacts('/x', { git: gone, gh: gone }), []);
  assert.deepEqual(githubFacts('/x', { git: gitOf('/srv/shop.git'), gh: gone }), []);
  assert.deepEqual(githubFacts('/x', { git: gitOf('https://gitlab.com/acme/shop.git'), gh: gone }), []);
  assert.deepEqual(githubFacts('/x', { git: gitOf(), gh: gone }), []);
  assert.deepEqual(githubFacts('/x', { git: gitOf(), gh: () => 'not json' }), []);
  const calls = [];
  assert.deepEqual(githubFacts('/x', { git: gitOf('https://git.acme.test/a/shop.git'), gh: (a) => { calls.push(a); throw new Error('not logged in'); } }), []);
  assert.deepEqual(calls, [['auth', 'status', '--hostname', 'git.acme.test']], 'a server gh does not know hears nothing more');
});

// ---- the wait itself ----

// A wait on a fake clock. onSleep(n, ctx) plays the world between two looks; the wait is cut off after max sleeps.
class CutOff extends Error {}
function watcher(root, { onSleep = () => {}, max = 2000, at = START, alive = () => true, ...over } = {}) {
  const ctx = { t: at, said: [], sleeps: 0 };
  const deps = {
    alive, say: async (text) => { ctx.said.push(text); },
    git: () => { throw new Error('no git'); }, gh: () => { throw new Error('no gh'); },
    pidRuns: () => false, now: () => ctx.t,
    sleep: async (ms) => {
      ctx.t += ms;
      ctx.sleeps += 1;
      if (ctx.sleeps > max) throw new CutOff();
      await onSleep(ctx.sleeps, ctx);
    },
    ...over,
  };
  ctx.wait = (opts) => runWait(root, opts, deps);
  return ctx;
}
const place = (root) => JSON.parse(fs.readFileSync(runFile(root, 'wait.json'), 'utf8'));
const append = (root, ms, text) => fs.appendFileSync(logFile(root), `${iso(ms)} ${text}\n`);

test('the wait ends at a card with one plain block; the next one does not tell it again and tells what happened between them', async () => {
  const root = project();
  saveSup(root, running({ lanes: { 3: lane('3') } }));
  const w = watcher(root, { onSleep: (n) => { if (n === 3) ask(root, '3'); } });
  assert.equal(await w.wait({}), 0);
  assert.equal(w.said.length, 1);
  assert.equal(w.said[0], [
    'turbo-run wait, 2026-01-01T10:00:45Z: this happened',
    '- question card: phase 3, card ask-1',
    '  Which currency should the report use?',
    '  1. Dollar (recommended) · 2. Euro · or own words',
    '  all of it: turbo-run questions --open · answer: turbo-run answer 3 ask-1 --option <k> --by <session|agent>',
    'Act on it, then start the wait again: turbo-run wait',
  ].join('\n'));
  assert.ok(!fs.existsSync(runFile(root, 'wait-pid.json')), 'a wait that ended leaves no claim');
  // between two waits: a prep merges
  append(root, w.t + 1000, LOG_LINES.jobMerged.line('prep-4'));
  const next = watcher(root, { at: w.t + 5000 });
  assert.equal(await next.wait({}), 0);
  assert.match(next.said[0], /^turbo-run wait, .*: this happened\n- prep merged: phase 4 is prepared ahead\nAct on it/);
  assert.equal(next.sleeps, 0);
  const third = watcher(root, { at: next.t + 5000, max: 20 });
  await assert.rejects(third.wait({}), CutOff);
  assert.deepEqual(third.said, [], 'nothing told twice');
});

test('the first wait of a project: what stands is told, what happened before is history', async () => {
  const root = project();
  writeJsonAtomic(runFile(root, 'p1-merge.json'), { v: 1, phase: '1', state: 'released', mergeSha: 'a'.repeat(40), finalSha: 'a'.repeat(40), at: iso(START - 9e6), released: { ci: 'green' } });
  append(root, START - 9e6, LOG_LINES.phaseDone.line('0'));
  saveSup(root, running({ lanes: { 3: lane('3', { halted: { why: 'noProgress', at: iso(START - 60000) } }) } }));
  const w = watcher(root);
  assert.equal(await w.wait({}), 0);
  assert.match(w.said[0], /\n- halted: Phase 3 stopped: no progress after restarts\n/);
  assert.doesNotMatch(w.said[0], /phase [01]\b/);
});

test('a merge waits a minute for its end, and both are one notice; with a push to follow it is told by itself', async () => {
  const sha = 'b'.repeat(40);
  const merged = (root, ms, over = {}) => writeJsonAtomic(runFile(root, 'p3-merge.json'), { v: 1, phase: '3', state: 'merged', mergeSha: sha, finalSha: sha, at: iso(ms), ...over });
  const quick = project();
  saveSup(quick, running({ lanes: { 3: lane('3') } }));
  let w = watcher(quick, { onSleep: (n, c) => { if (n === 1) merged(quick, c.t); if (n === 3) merged(quick, c.t, { state: 'released', released: { ci: 'off' } }); } });
  await w.wait({});
  assert.deepEqual([w.sleeps, w.said[0].split('\n').slice(1, -1)], [3, ['- done: phase 3, merged into the main branch at bbbbbbb']]);
  const slow = project();
  saveSup(slow, running({ lanes: { 3: lane('3') } }));
  w = watcher(slow, { onSleep: (n, c) => { if (n === 1) merged(slow, c.t); } });
  await w.wait({});
  assert.match(w.said[0], /\n- merged: phase 3 into the main branch at bbbbbbb\n {2}the push and its CI follow/);
  assert.equal(w.t - START, 75000);
  // the end of the merge told above is an event of its own later
  merged(slow, w.t + 5 * 60000, { state: 'released', released: { ci: 'green' } });
  const next = watcher(slow, { at: w.t + 6 * 60000 });
  await next.wait({});
  assert.match(next.said[0], /\n- done: phase 3, merged into the main branch at bbbbbbb, CI green\n/);
});

test('a merge that waits for the main folder is told once it has stood three minutes, and not again', async () => {
  const root = project();
  saveSup(root, running({ lanes: { 3: lane('3') } }));
  writeLaneStatus(root, '3', 'ready', { at: iso(START) });
  const w = watcher(root, { onSleep: (n) => { if (n === 2) writeJsonAtomic(runFile(root, 'p3-merge.json'), { v: 1, phase: '3', rounds: 0, at: iso(START), waitNotified: 'the main checkout has uncommitted changes: a.txt, b.txt' }); } });
  await w.wait({});
  assert.equal(w.t - START, 30000 + 180000);
  assert.match(w.said[0], /\n- phase 3 is finished, but cannot be merged\n {2}the main checkout has uncommitted changes: a\.txt, b\.txt\n {2}turbo merges it by itself once the main folder is clean/);
  const next = watcher(root, { at: w.t });
  await next.wait({ quietMin: 5 });
  assert.match(next.said[0], /: the look every 5 min\n {2}lanes: 1 · questions: 0\n {2}phase 3: finished, waits for its merge: the main checkout has uncommitted changes: a\.txt, b\.txt\nStart the wait again/);
});

test('a supervisor that is being restarted is not gone; one that stays gone is told once, then the wait goes on with its look only', async () => {
  const root = project();
  saveSup(root, running({ lanes: {} }));
  let up = true;
  const w = watcher(root, { alive: () => up, onSleep: (n) => { if (n === 2) up = false; if (n === 3) up = true; if (n === 10) up = false; } });
  assert.equal(await w.wait({}), 0);
  assert.match(w.said[0], /\n- supervisor gone: pid 4242 has not checked in since .*\n {2}nothing goes on until it runs again: turbo-run start\n/);
  assert.equal(w.sleeps, 12, 'told after 30 s of absence, not at the blink before');
  const next = watcher(root, { at: w.t + 1000, alive: () => false });
  assert.equal(await next.wait({ quietMin: 5 }), 0);
  assert.equal(next.said.length, 2);
  assert.match(next.said[0], /^turbo-run wait: no run is on \(the supervisor does not run \(last check-in .*\)\); only the look after 5 min goes on, and a run that starts is seen$/);
  assert.match(next.said[1], /: the look every 5 min\n {2}no run is on: the supervisor does not run/);
});

test('the look: after the quiet minutes the lanes, the questions and what is new on GitHub; the hour goes on over a restarted wait', async () => {
  const root = project();
  saveSup(root, running({ lanes: { 3: lane('3') }, next: { phase: '4', why: 'deps', waitsFor: ['3'] } }));
  const gh = (args) => {
    if (args[0] === 'run') return JSON.stringify([run(7, 'test', 'failure')]);
    throw new Error('off');
  };
  const w = watcher(root, { git: gitOf(), gh, onSleep: (n) => { if (n === 80) ask(root, '3'); } });
  await w.wait({});
  assert.equal(w.t - START, 80 * 15000, 'a card after 20 min');
  const next = watcher(root, { at: w.t + 60000, git: gitOf(), gh });
  await next.wait({});
  assert.equal(next.t - START, 60 * 60000, 'the look an hour after the first wait began, not after the second');
  assert.deepEqual(next.said[0].split('\n'), [
    'turbo-run wait, 2026-01-01T11:00:00Z: the look every 60 min',
    '- red CI on main: test (failure)',
    '  why: gh run view 7 --log-failed',
    '  lanes: 1 · questions: 1 · next: phase 4 waits for phase 3',
    '  phase 3: step freshness',
    '  waits for an answer: ask-1 (phase 3)',
    'Act on it, then start the wait again: turbo-run wait',
  ]);
  const third = watcher(root, { at: next.t, git: gitOf(), gh });
  await third.wait({});
  assert.equal(third.t - next.t, 60 * 60000);
  assert.doesNotMatch(third.said[0], /red CI/, 'the same red run is told once');
  assert.match(third.said[0], /\nStart the wait again: turbo-run wait$/);
});

test('one wait per project: an older one ends when a newer one claims the place, whatever pid stands there; a missing file ends nothing', async () => {
  const root = project();
  saveSup(root, running());
  const w = watcher(root, {
    onSleep: (n) => {
      if (n === 2) fs.rmSync(runFile(root, 'wait-pid.json'));
      if (n === 4) writeJsonAtomic(runFile(root, 'wait-pid.json'), { pid: process.pid, token: 'another', at: iso(START) });
    },
  });
  assert.equal(await w.wait({}), 0);
  assert.equal(w.sleeps, 4);
  assert.deepEqual(w.said, ['turbo-run wait: a newer wait took over; this one ends. This is no notice: do not start another wait. When that is not this chat (turbo-run journal where prints its id), another chat leads this project now: tell the user so once, and leave the project to it.']);
  // who started it is read from its claim: this very chat again, or another one
  for (const [session, re] of [['me', /do not start another wait\.$/], ['other', /It was started by session other\. When that is not this chat .*, another chat leads this project now: tell the user so once/]]) {
    const again = watcher(root, { session: 'me', onSleep: (n) => { if (n === 2) writeJsonAtomic(runFile(root, 'wait-pid.json'), { pid: process.pid, token: 'another', session, at: iso(START) }); } });
    assert.equal(await again.wait({}), 0);
    assert.match(again.said.at(-1), re);
  }
  assert.equal(JSON.parse(fs.readFileSync(runFile(root, 'wait-pid.json'), 'utf8')).token, 'another', 'the newer claim stays');
});

test('a wait whose session is gone marks nothing as told; one that cannot tell tells', async () => {
  const root = project();
  saveSup(root, running({ lanes: { 3: lane('3') } }));
  let open = ['me', 'you'];
  const w = watcher(root, { session: 'me', openSessions: () => open, onSleep: (n) => { if (n === 2) { ask(root, '3'); open = ['you']; } } });
  assert.equal(await w.wait({}), 0);
  assert.match(w.said[0], /the session that started it is no longer open; nothing was marked as told/);
  const next = watcher(root, { at: w.t, session: 'you', openSessions: () => { throw new Error('no claude'); } });
  await next.wait({});
  assert.match(next.said[0], /question card: phase 3/);
});

test('what was not read by anybody is told again: the place is written only after the words are out', async () => {
  const root = project();
  saveSup(root, running({ lanes: { 3: lane('3') } }));
  ask(root, '3');
  const w = watcher(root, { say: async () => { throw new CutOff(); } });
  await assert.rejects(w.wait({}), CutOff);
  const next = watcher(root);
  await next.wait({});
  assert.match(next.said[0], /question card: phase 3/);
});

test('a card answered and asked anew later is news again; a file away for a moment is not', async () => {
  const root = project();
  saveSup(root, running({ lanes: {} }));
  const q = ask(root, '3');
  await watcher(root).wait({});
  assert.ok(place(root).told['card:3:ask-1:1']);
  const file = runFile(root, 'p3-questions.json');
  const w = watcher(root, { at: START + 60000, max: 60, onSleep: (n) => { if (n === 1) fs.renameSync(file, `${file}.x`); if (n === 5) fs.renameSync(`${file}.x`, file); } });
  await assert.rejects(w.wait({}), CutOff);
  assert.deepEqual(w.said, []);
  const again = watcher(root, { at: w.t, onSleep: (n) => { if (n === 1) writeQuestions(root, '3', []); if (n === 30) writeQuestions(root, '3', [q]); } });
  await again.wait({});
  assert.equal(again.sleeps, 30);
});

test('--once: one look now, with what is new, the lanes and no claim on the place of a running wait', async () => {
  const root = project();
  saveSup(root, running({ lanes: { 3: lane('3') } }));
  writeJsonAtomic(runFile(root, 'wait-pid.json'), { pid: 1, token: 'the running one', at: iso(START) });
  ask(root, '3');
  const w = watcher(root);
  assert.equal(await w.wait({ once: true }), 0);
  assert.match(w.said[0], /^turbo-run wait, one look at 2026-01-01T10:00:00Z\n- question card: phase 3, card ask-1\n/);
  assert.match(w.said[0], /\n {2}lanes: 1 · questions: 1\n {2}phase 3: step freshness\n {2}waits for an answer: ask-1 \(phase 3\)$/);
  saveSup(root, running({ lanes: { 3: lane('3', { limit: { id: 's1', until: iso(START + 3600000) } }) } }));
  await w.wait({ once: true });
  assert.match(w.said[1], /\n- nothing new\n[^]*\n {2}phase 3: waits for the account's usage limit until 2026-01-01T11:00:00\.000Z\n/);
  // #68
  saveSup(root, running({ lanes: { 3: lane('3', { limit: { id: 's1', kind: 'network', from: iso(START - 60000), until: iso(START + 3600000) } }) } }));
  await w.wait({ once: true });
  assert.match(w.said[2], /\n {2}phase 3: waits for the network, the API cannot be reached since 2026-01-01T09:59:00\.000Z\n/);
  saveSup(root, running({ lanes: { 3: lane('3', { limit: { id: 's1', kind: 'network', outage: 2, goesOn: iso(START + 300000), from: iso(START - 60000), until: iso(START + 900000) } }) } }));
  await w.wait({ once: true });
  assert.match(w.said[3], /\n {2}phase 3: waits for the network, outage 2 of 8 with no progress between them, goes on at 2026-01-01T10:05:00\.000Z\n/);
  // a lane stopped alone says why in the words of its notice, never by turbo's own id; a reason without words stays as it is
  for (const [why, said] of [['network', 'Claude Code keeps losing its connection to the API'], ['usageLimit', "the account's usage limit did not reset in the waits turbo allows"], ['a reason of its own', 'a reason of its own']]) {
    saveSup(root, running({ lanes: { 3: lane('3', { halted: { why, at: iso(START) } }) } }));
    await w.wait({ once: true });
    assert.ok(w.said.at(-1).includes(`\n  phase 3: halted (${said})\n`), w.said.at(-1));
  }
  assert.equal(JSON.parse(fs.readFileSync(runFile(root, 'wait-pid.json'), 'utf8')).token, 'the running one');
  assert.equal(w.sleeps, 0);
});

test('records that cannot be read for five minutes end the wait with exit 1, a shorter while does not', async () => {
  const root = project();
  saveSup(root, running({ lanes: { 3: lane('3') } }));
  let broken = false;
  const alive = () => {
    if (broken) throw new Error('EIO: the disk');
    return true;
  };
  const w = watcher(root, { alive, onSleep: (n) => { if (n === 2) broken = true; if (n === 6) broken = false; if (n === 9) broken = true; } });
  assert.equal(await w.wait({}), 1);
  assert.deepEqual(w.said, ["turbo-run wait: turbo's records cannot be read: EIO: the disk"]);
  assert.equal(w.sleeps, 29);
});

test('--quiet-min takes whole minutes up to a day', () => {
  assert.deepEqual(['1', '60', '1440', '0', '1441', '1.5', '-5', 'x', ''].map(quietMinutes), [1, 60, 1440, null, null, null, null, null, null]);
});
