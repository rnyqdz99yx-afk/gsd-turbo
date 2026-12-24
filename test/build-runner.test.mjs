import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildRig, claudeHome } from './helpers/build-fake.mjs';
import { openBuild, runBuild } from '../lib/build.mjs';
import { writeOwnerStop } from '../lib/autostart.mjs';
import { runnerFile, runnerOf } from '../lib/build-lane.mjs';
import { loadBuildState } from '../lib/build-queue.mjs';
import { runDir } from '../lib/paths.mjs';

// A build and its runner record (locks/build-run-p<N>.json), by a reader of the live runs, 2026-12-24: a dependency install
// of more than five minutes ran on the build's own loop, so its record got no beat; the supervisor took the build for dead
// and started a second one in the same checkout, and the first went on beside it.
const H = claudeHome();
after(() => H.restore());

test('the install after a lockfile change runs beside the build\'s own loop: its record beats on meanwhile', async (t) => {
  const r = await buildRig({ project: { config: { lanes: { install: `node -e "setTimeout(() => {}, 1500)"` }, test: { full: 'node --test' } } } });
  r.write('package-lock.json', '{"lockfileVersion":3}\n');
  const ctx = await openBuild(r.root, '5', { deps: { ...r.deps, beatMs: 100 } });
  t.after(() => ctx.release());
  await sleep(150);
  const before = Date.parse(runnerOf(r.root, '5').beat);
  const beats = new Set();
  const timer = setInterval(() => beats.add(runnerOf(r.root, '5')?.beat), 50);
  const done = await ctx.deps.ensureDeps(r.root, ctx.config);
  clearInterval(timer);
  assert.deepEqual(done.map((p) => [p.lockfile, p.action]), [['package-lock.json', 'installed']]);
  assert.ok([...beats].filter((b) => Date.parse(b) > before).length >= 3, `${beats.size} beats while it ran`);
});

test('a build that finds its runner record taken over ends, and writes the phase\'s state no more', async (t) => {
  const r = await buildRig();
  let quits = 0;
  const ctx = await openBuild(r.root, '5', { deps: { ...r.deps, beatMs: 50, quit: () => { quits += 1; } } });
  t.after(() => ctx.release());
  await sleep(150);
  assert.equal(quits, 0);
  const file = runnerFile(r.root, '5');
  fs.writeFileSync(file, JSON.stringify({ ...runnerOf(r.root, '5'), token: 'the other build' }));
  for (let i = 0; i < 100 && !quits; i++) await sleep(20);
  assert.equal(quits, 1);
  ctx.state.step = 'close';
  ctx.save();
  assert.notEqual(loadBuildState(runDir(r.root), '5').step, 'close');
  assert.ok(r.lines.some((l) => /another build of this phase runs now/.test(l)), r.lines.join('\n'));
  ctx.release();
  assert.equal(runnerOf(r.root, '5').token, 'the other build', 'its record stays');
});

// The owner's stop in the seconds between the supervisor's launch of a build and the build's own first line (node's start,
// its claim, its state): it was older than the build's start, so the build took it for a stop of the run before.
test('a stop given while the build was only starting pauses it before its first step; one from before its launch does not', async () => {
  const at = (ms) => new Date(Date.now() + ms).toISOString();
  const run = async (launched, stopped) => {
    const r = await buildRig();
    writeOwnerStop(r.root, stopped);
    process.env.TURBO_BUILD_LAUNCHED = launched;
    try {
      const out = await runBuild({ root: r.root, phase: '5', deps: { ...r.deps, checkpoint: () => { throw new Error('its first step is done'); } } });
      return [out.outcome, out.step, out.why];
    } catch (err) {
      return err.message;
    } finally {
      delete process.env.TURBO_BUILD_LAUNCHED;
    }
  };
  assert.deepEqual(await run(at(-4000), at(-2000)), ['paused', 'begin', 'stop']);
  assert.equal(await run(at(-2000), at(-4000)), 'its first step is done');
});
