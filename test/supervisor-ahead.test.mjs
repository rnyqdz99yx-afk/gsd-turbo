import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { A, P, annotated, freshLanes, lanesHarness } from './helpers/lanes.mjs';
import { gitIn } from './helpers/slots.mjs';
import { tick } from '../lib/supervisor.mjs';
import { writeAttend } from '../lib/attend.mjs';
import { buildStateFile } from '../lib/build-queue.mjs';
import { readJson, writeJsonAtomic } from '../lib/fsx.mjs';
import { pidAlive } from '../lib/merge-lock.mjs';
import { parkPhase } from '../lib/park.mjs';
import { runDir } from '../lib/paths.mjs';
import { askOwner, readQuestions } from '../lib/questions.mjs';
import { writeJobStatus } from '../lib/run-status.mjs';
import { aheadFile, aheadRunner, aheadWorktree, readAhead } from '../lib/slice-ahead.mjs';

// prep.slice_ahead in the supervisor: phase 4 is built in slot 1 and being checked, phase 5 comes after it.

const CHECKED = { phase: '4', round: 0, red: null, hold: null, steps: { build: { state: 'done' }, review: { state: 'running' } } };
const write = (root, rel, text) => {
  const f = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
};

// after the first tick phase 4 runs as a build in slot 1, a repository with one commit
async function running({ state = CHECKED, phases = [P('4'), P('5', ['4'])], on = true, lanes = null, slots = 2 } = {}) {
  const h = lanesHarness({ phases, slots, maxLanes: slots, lanes });
  h.ctx.config.prep.slice_ahead = on;
  h.launches = [];
  h.live = new Set();
  h.asked = [];
  h.ctx.deps.build = {
    pathFor: (phase) => {
      h.asked.push(phase);
      return h.noBuild?.[phase] ? { build: false, why: h.noBuild[phase] } : { build: true, why: '' };
    },
    running: () => null,
    launch: ({ phase }) => {
      const pid = 4200 + Number(phase);
      h.live.add(pid);
      return { pid };
    },
    alive: (l) => h.live.has(l.pid),
    stop: (l) => { h.live.delete(l.pid); },
    started: (phase) => fs.existsSync(buildStateFile(runDir(h.root), phase)),
  };
  h.ctx.deps.ahead = { launch: (o) => { h.launches.push(o.phase); return { pid: 99 }; } };
  gitIn(h.root, 'init', '-q', '-b', 'main');
  const slot = h.slots[0].path;
  gitIn(slot, 'init', '-q', '-b', 'turbo/p4');
  gitIn(slot, 'config', 'user.email', 'test@example.invalid');
  gitIn(slot, 'config', 'user.name', 'test');
  gitIn(slot, 'commit', '-q', '--allow-empty', '-m', 'feat(04-01): build');
  h.sha = gitIn(slot, 'rev-parse', 'HEAD');
  write(h.root, '.planning/ROADMAP.md', '# Roadmap\n\n### Phase 5: Next\n**Goal**: Ship it\n**Requirements**: DEMO-01\n');
  write(h.root, '.planning/phases/05-next/05-CONTEXT.md', '# Context\n');
  h.s = await tick(freshLanes(), h.ctx);
  assert.deepEqual([h.s.lanes['4'].path, h.s.lanes['4'].slot], ['build', 1], h.logs.join('\n'));
  assert.deepEqual(h.launches, [], 'its build step has not begun');
  if (state) writeJsonAtomic(buildStateFile(runDir(h.root), '4'), state);
  h.tick = async () => { h.s = await tick(h.s, h.ctx); };
  // the process at work, as this test's own pid
  h.runs = (pid = process.pid) => writeJsonAtomic(aheadRunner(h.root, '5'), { pid, token: 'x', startedAt: new Date().toISOString(), beat: new Date().toISOString() });
  return h;
}

test('the next phase\'s plans are begun once the running phase\'s build step is done: one process, no lane, no slot', async () => {
  const h = await running({ state: { ...CHECKED, steps: { build: { state: 'running' } } } });
  await h.tick();
  assert.deepEqual(h.launches, []);
  writeJsonAtomic(buildStateFile(runDir(h.root), '4'), CHECKED);
  await h.tick();
  assert.deepEqual(h.launches, ['5']);
  const rec = readAhead(h.root, '5');
  assert.deepEqual([rec.state, rec.pid, rec.from], ['running', null, { phase: '4', root: h.slots[0].path, sha: h.sha }]);
  assert.deepEqual([Object.keys(h.s.lanes), h.slots[1].job], [['4'], null]);
  assert.ok(h.logs.includes(`phase 5: its work plan is made ahead, on phase 4's code at ${h.sha.slice(0, 7)} (pid 99)`), h.logs.join('\n'));
  await h.tick();
  assert.deepEqual(h.launches, ['5'], 'never twice');
});

test('never begun: each case that would make the plans useless or cost the running phase', async () => {
  const context = '.planning/phases/05-next/05-CONTEXT.md';
  const soon = new Date(Date.now() + 1e9).toISOString();
  const cases = {
    'the setting off': { o: { on: false } },
    'the range ends at the running phase': { do: (h) => { h.s.range = { from: null, to: '4' }; } },
    'its build step red': { o: { state: { ...CHECKED, red: { slice: '04-01' } } } },
    'a gap round': { o: { state: { ...CHECKED, round: 1 } } },
    'a step waits for the owner': { o: { state: { ...CHECKED, steps: { build: { state: 'done' }, review: { state: 'owner', question: 'ask-1' } } } } },
    'the build paused': { o: { state: { ...CHECKED, hold: { reason: 'attend' } } } },
    'the usage limit': { o: { state: { ...CHECKED, limitWaits: { 'step review': soon } } } },
    'the lane halted': { do: (h) => { h.s.lanes['4'].halted = { why: 'failed' }; } },
    'a merge hold': { do: (h) => { h.ctx.deps.mergeHolds = () => ['3']; } },
    'no CONTEXT.md': { do: (h) => fs.rmSync(path.join(h.root, ...context.split('/'))) },
    'its prep stopped for the owner': { do: (h) => writeJobStatus(h.root, { kind: 'prep', phase: '5' }, 'owner-needed') },
    'its prep failed': { do: (h) => writeJobStatus(h.root, { kind: 'prep', phase: '5' }, 'failed') },
    'it has plans': { do: (h) => write(h.root, '.planning/phases/05-next/05-01-PLAN.md', 'x') },
    'it has begun': { do: (h) => writeJsonAtomic(buildStateFile(runDir(h.root), '5'), {}) },
    'a question of it is open': { do: (h) => askOwner(h.root, '5', { question: 'Which greeting?', options: [{ label: 'One' }, { label: 'Two' }], recommended: 1 }, { keepRunning: true }) },
    'its research is not done': { do: (h) => write(h.root, '.planning/ROADMAP.md', '# Roadmap\n\n### Phase 5: Next\n**Goal**: Take payments with the Stripe API\n**Requirements**: DEMO-01\n') },
    'attended': { do: (h) => writeAttend(h.root, '5') },
    'parked': { do: (h) => parkPhase(h.root, '5') },
    'safe mode': { do: (h) => { h.ctx.mode = 'safe'; } },
    'a run that only prepares': { do: (h) => { h.s.planOnly = true; } },
  };
  for (const [what, c] of Object.entries(cases)) {
    const h = await running(c.o);
    c.do?.(h);
    await h.tick();
    assert.deepEqual([h.launches, fs.existsSync(aheadFile(h.root, '5'))], [[], false], what);
    assert.ok(!h.logs.some((l) => l.startsWith('slicing ahead:')), `${what}: ${h.logs.join('\n')}`);
  }
  const h = await running();
  writeJobStatus(h.root, { kind: 'prep', phase: '5' }, 'prepped');
  await h.tick();
  assert.deepEqual(h.launches, ['5'], 'and with none of them it is begun');
});

test('two phases at once: not begun; the build path refuses the next phase: not begun, said once', async () => {
  const two = await running({ phases: [P('4'), P('6'), P('5', ['4'])], lanes: annotated({ 4: A('a/**'), 5: A('b/**'), 6: A('c/**') }), slots: 3 });
  assert.deepEqual(Object.keys(two.s.lanes).sort(), ['4', '6']);
  await two.tick();
  assert.deepEqual(two.launches, []);

  const h = await running();
  h.noBuild = { 5: 'build.enabled is false' };
  h.asked.length = 0;
  await h.tick();
  await h.tick();
  assert.deepEqual([h.launches, h.asked], [[], ['5']]);
  assert.equal(h.logs.filter((l) => l === 'phase 5: its work plan is not made ahead: the build path does not take it (build.enabled is false)').length, 1);
});

test('the phase the scheduler would start next is the one, whatever its number: a parked phase is passed over, its dependants not held', async () => {
  const h = await running({ phases: [P('4'), P('5', ['4']), P('6', ['5'])] });
  parkPhase(h.root, '5');
  write(h.root, '.planning/phases/06-later/06-CONTEXT.md', '# Context\n');
  await h.tick();
  assert.deepEqual(h.launches, ['6']);
  assert.equal(readAhead(h.root, '6').from.phase, '4');
});

test('plans of a phase that was parked since, or that was finished by hand after it had begun, keep no other phase from being begun ahead', async () => {
  const phases = [P('4'), P('5', ['4']), P('6', ['4'])];
  const later = async () => {
    const h = await running({ phases });
    write(h.root, '.planning/phases/06-later/06-CONTEXT.md', '# Context\n');
    await h.tick();
    writeJsonAtomic(aheadFile(h.root, '5'), { ...readAhead(h.root, '5'), state: 'ready', plans: [] });
    await h.tick();
    assert.deepEqual(h.launches, ['5'], 'one at a time');
    return h;
  };
  const h = await later();
  parkPhase(h.root, '5');
  await h.tick();
  assert.deepEqual([h.launches, readAhead(h.root, '5').state], [['5', '6'], 'ready'], 'the parked one keeps its plans');
  const g = await later();
  writeJsonAtomic(buildStateFile(runDir(g.root), '5'), {});
  g.phases = [P('4'), P('5', ['4'], true), P('6', ['4'])];
  await g.tick();
  assert.deepEqual([g.launches, readAhead(g.root, '5')], [['5', '6'], null]);
});

test('a phase that waits for a slot alone starts beside the running one: not begun ahead; with one lane it is the next one, and is', async () => {
  const lanes = annotated({ 4: A('a/**'), 5: A('b/**') });
  const two = await running({ phases: [P('4')], lanes });
  two.phases = [P('4'), P('5')];
  two.refuse[2] = 'slot 2 has changes no finished job explains';
  await two.tick();
  assert.deepEqual([Object.keys(two.s.lanes), two.s.next.why, two.launches], [['4'], 'slots', []]);
  const one = await running({ phases: [P('4'), P('5')], lanes, slots: 1 });
  await one.tick();
  assert.deepEqual([Object.keys(one.s.lanes), one.s.next.why, one.launches], [['4'], 'slots', ['5']]);
});

test('a restarted supervisor leaves a live one alone and throws a dead one away: its card, worktree and files; no second try', async () => {
  const h = await running();
  await h.tick();
  h.runs();
  const restart = async () => {
    delete h.ctx.aheadSwept;
    await h.tick();
  };
  await restart();
  assert.equal(readAhead(h.root, '5').state, 'running');
  // it asked the owner, and then the machine went down
  const { question } = askOwner(h.root, '5', { question: 'Which greeting?', options: [{ label: 'One' }, { label: 'Two' }], recommended: 1 }, { keepRunning: true });
  writeJsonAtomic(aheadFile(h.root, '5'), { ...readAhead(h.root, '5'), state: 'asked', pid: 2 ** 30, question: question.id, asked: [{ id: question.id, question: 'Which greeting?' }] });
  h.runs(2 ** 30);
  gitIn(h.slots[0].path, 'worktree', 'add', '-q', '--detach', aheadWorktree(h.root, '5'), h.sha);
  await restart();
  const rec = readAhead(h.root, '5');
  assert.deepEqual([rec.state, rec.why, rec.asked.length], ['failed', 'its process ended before the plans were ready', 1]);
  assert.equal(fs.existsSync(aheadWorktree(h.root, '5')), false);
  assert.equal(gitIn(h.slots[0].path, 'worktree', 'list').split('\n').length, 1);
  assert.deepEqual(readQuestions(h.root, '5'), []);
  await restart();
  assert.deepEqual(h.launches, ['5']);
});

test('a record nobody will take goes: the phase finished, out of the roadmap, the setting off; a folder left behind too; one the phase itself holds stays', async () => {
  for (const [what, change] of Object.entries({
    'the phase is finished': (h) => { h.phases = [P('4'), P('5', ['4'], true)]; },
    'the phase is no longer in the roadmap': (h) => { h.phases = [P('4')]; },
    "the phase is outside this run's range": (h) => { h.s.range = { from: null, to: '4' }; },
    'the phase does not run the build path': (h) => { h.s.lanes['5'] = { key: '5', job: 'phase', phase: '5', slot: 2, slotPath: h.slots[1].path, sessionId: 's9', launchedAt: h.at(), restarts: 0, notified: {}, mode: 'full', halted: { why: 'failed' } }; },
    'prep.slice_ahead is off': (h) => { h.ctx.config.prep.slice_ahead = false; },
  })) {
    const h = await running();
    await h.tick();
    writeJsonAtomic(aheadFile(h.root, '5'), { ...readAhead(h.root, '5'), state: 'ready', plans: [] });
    change(h);
    await h.tick();
    assert.equal(fs.existsSync(aheadFile(h.root, '5')), false, what);
    assert.ok(h.logs.some((l) => l.includes(`thrown away (${what})`)), h.logs.join('\n'));
  }
  const h = await running();
  fs.mkdirSync(path.join(aheadWorktree(h.root, '9'), 'src'), { recursive: true });
  delete h.ctx.aheadSwept; // a daemon's start
  await h.tick();
  assert.equal(fs.existsSync(aheadWorktree(h.root, '9')), false);
  writeJsonAtomic(buildStateFile(runDir(h.root), '5'), {});
  writeJsonAtomic(aheadFile(h.root, '5'), { ...readAhead(h.root, '5'), startedAt: '2026-01-01T00:00:00.000Z' });
  await h.tick();
  assert.equal(readJson(aheadFile(h.root, '5')).state, 'running', 'its slice step throws it away, or takes it');
});

test('its live process ends with what is thrown away', async (t) => {
  const h = await running();
  await h.tick();
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32' });
  t.after(() => { try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ } });
  h.runs(child.pid);
  h.phases = [P('4')];
  await h.tick();
  for (let i = 0; i < 50 && pidAlive(child.pid); i++) await sleep(100);
  assert.equal(pidAlive(child.pid), false);
});
