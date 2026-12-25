import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { agree } from './helpers/agree.mjs';
import { buildRig, claudeHome } from './helpers/build-fake.mjs';
import { controlProject, gitIn, mainProject, slotFixture } from './helpers/slots.mjs';
import { apartLines, runnerFile, settingsApart } from '../lib/build-lane.mjs';
import { loadBuildState, saveBuildState, testGuards } from '../lib/build-queue.mjs';
import { openBuild } from '../lib/build.mjs';
import { buildConfig, configGap, loadConfig } from '../lib/config.mjs';
import { runDir, slotRecordFile } from '../lib/paths.mjs';
import { prepareSlot, setupSlots, slotPath } from '../lib/slots.mjs';

// #57 (seen live on 0.13.0): build.max_builders lowered in the main checkout because the machine ran out of memory, committed,
// turbo stopped and started: the phase that ran went on with the value of the commit its lane had begun at, and nothing told.
const H = claudeHome();
after(() => H.restore());
const BIN = fileURLToPath(new URL('../bin/turbo-run.mjs', import.meta.url));
const configOf = (root) => path.join(root, '.planning', 'turbo', 'config.json');
const setConfig = (root, cfg) => fs.writeFileSync(configOf(root), typeof cfg === 'string' ? cfg : `${JSON.stringify(cfg, null, 2)}\n`);

// A lane's slot (its own config committed there) and the main checkout its record names, with that one's config.
async function laneOf({ lane = {}, main = {} }) {
  const r = await buildRig({ project: { config: lane } });
  const control = controlProject();
  setConfig(control, main);
  r.git('remote', 'add', 'origin', control);
  fs.writeFileSync(slotRecordFile(r.root), JSON.stringify({ v: 1, k: 1, path: r.root, control }));
  return { ...r, control };
}

test('a build in a slot takes build.*, lanes.effort and lanes.write_guard from the main checkout as it is now, the rest from its own copy', async (t) => {
  const r = await laneOf({
    lane: { build: { max_builders: 4, timeout_min: 60, effort: { fixer: 'low' } }, lanes: { effort: 'high', install: 'npm ci', env: { PORT: 'a{slot}' } }, test: { full: 'node --test' } },
    main: { build: { max_builders: 3, test_silence_min: 20, effort: { fixer: 'max' } }, lanes: { effort: 'low', write_guard: false, install: 'pnpm install', env: { PORT: 'b{slot}' } }, test: { full: 'npm run all' } },
  });
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => ctx.release());
  assert.deepEqual([ctx.settings.maxBuilders, ctx.settings.timeoutMin, ctx.settings.effort.fixer, ctx.settings.effort.slicer], [3, 120, 'max', 'xhigh']);
  assert.deepEqual([ctx.config.lanes.effort, ctx.config.lanes.write_guard], ['low', false]);
  assert.deepEqual([ctx.config.test.full, ctx.config.lanes.install, ctx.config.lanes.env], ['node --test', 'npm ci', { PORT: 'a{slot}' }], 'what the tests are goes with the code');
  const said = r.lines.find((l) => /takes from the main checkout: /.test(l));
  for (const x of ['build.max_builders 3 (this lane\'s copy: 4)', 'build.effort.fixer max (this lane\'s copy: low)', 'lanes.write_guard false (this lane\'s copy: true)']) assert.ok(said.includes(x), said);
  assert.doesNotMatch(said, /test\.full|install/);
  assert.equal(loadBuildState(runDir(r.root), '5').settings.build.max_builders, 3);
  // a guard of a test run is read anew at each run
  assert.ok(testGuards(r.root, 'log').includes('--silence-ms=1200000'));
  setConfig(r.control, { build: { test_silence_min: 0 } });
  assert.ok(!testGuards(r.root, 'log').some((a) => a.startsWith('--silence-ms')));
});

// v0.13.4: where the sessions themselves go is the main folder's to say, for a phase that runs too
test('the sessions of a build get ANTHROPIC_* of lanes.env as the main checkout has them; the log names them without a value', async (t) => {
  const r = await laneOf({
    lane: { lanes: { env: { PORT: 'a{slot}', ANTHROPIC_BASE_URL: 'https://other.example.invalid', ANTHROPIC_MODEL: 'made-up' } } },
    main: { lanes: { env: { PORT: 'b{slot}', ANTHROPIC_BASE_URL: 'https://gateway.example.invalid' } } },
  });
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => ctx.release());
  assert.deepEqual(ctx.config.lanes.env, { PORT: 'a{slot}', ANTHROPIC_BASE_URL: 'https://gateway.example.invalid' });
  const said = r.lines.find((l) => /takes from the main checkout: /.test(l));
  for (const x of ['lanes.env.ANTHROPIC_BASE_URL as set there (this lane\'s copy: another value)', 'lanes.env.ANTHROPIC_MODEL not set (this lane\'s copy: another value)']) assert.ok(said?.includes(x), said);
  assert.doesNotMatch(r.lines.join('\n'), /example\.invalid|made-up/);
  // none on either side: nothing is made up
  setConfig(r.control, {});
  setConfig(r.root, {});
  assert.equal(buildConfig(r.root).config.lanes.env, undefined);
  assert.deepEqual(buildConfig(r.root).taken, []);
});

test('a main config that cannot be read, or that does not fit the slot\'s, changes nothing and is told', async (t) => {
  const r = await laneOf({ lane: { build: { max_builders: 2 }, lanes: { preflight: { check: 'true', timeout_seconds: 600 } } }, main: '{ half' });
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  assert.equal(ctx.settings.maxBuilders, 2);
  assert.ok(r.lines.some((l) => /warn: the main checkout's build settings do not count here, this lane's own do: invalid turbo config/.test(l)), r.lines.join('\n'));
  ctx.release();
  setConfig(r.control, { build: { max_builders: 3, test_silence_min: 5 } });
  const { config, why } = buildConfig(r.root);
  assert.equal(config.build.max_builders, 2);
  assert.match(why, /build\.test_silence_min/);
  // the main checkout itself has nobody to ask
  assert.deepEqual([buildConfig(r.control).taken, buildConfig(r.control).config], [[], loadConfig(r.control)]);
});

test('status names what a phase that is on still works with: its own test settings, and what its running build took before a change', () => {
  const p = mainProject({ files: { 'package.json': '{"name":"app"}\n' } });
  const t = slotFixture(p.root);
  agree(p.root);
  const main = (cfg) => {
    p.write('.planning/turbo/config.json', `${JSON.stringify({ max_lanes: 2, lanes: { dir: t.config.lanes.dir }, ...cfg })}\n`);
    return loadConfig(p.root);
  };
  const first = main({ build: { max_builders: 4 } });
  p.git('commit', '-q', '-am', 'config');
  setupSlots(p.root, first, t.deps);
  prepareSlot(p.root, 1, { kind: 'phase', phase: '5' }, t.deps);
  const slot = slotPath(p.root, first, 1);
  assert.deepEqual(settingsApart(p.root, first), []);
  const now = main({ build: { max_builders: 3 }, test: { full: 'npm run all' } });
  assert.deepEqual(settingsApart(p.root, now), [{ phase: '5', slot, kept: ['test.full'], waits: [] }], 'no build runs');
  // (#61) a setting without a default is named by its own key too
  assert.deepEqual(settingsApart(p.root, main({ build: { max_builders: 3 }, test: { merge_skip: ['e2e/**'] } }))[0].kept, ['test.merge_skip']);
  // its build runs since before the change
  fs.mkdirSync(path.dirname(runnerFile(p.root, '5')), { recursive: true });
  fs.writeFileSync(runnerFile(p.root, '5'), JSON.stringify({ pid: process.pid, token: 'x', beat: new Date().toISOString() }));
  fs.mkdirSync(runDir(p.root), { recursive: true });
  saveBuildState(runDir(p.root), '5', { v: 1, phase: '5', slices: {}, order: [], edges: [], settings: buildConfig(slot).run });
  assert.deepEqual(settingsApart(p.root, now)[0].waits, [], 'it took the 3 at its start');
  const later = main({ build: { max_builders: 2 }, test: { full: 'npm run all' } });
  const list = settingsApart(p.root, later);
  assert.deepEqual(list[0].waits, [{ key: 'build.max_builders', a: 3, b: 2 }]);
  assert.deepEqual(apartLines(list, 'en'), [
    'phase 5 still builds with build.max_builders 3 (now 2): it takes the main folder\'s values at its next start',
    'phase 5 keeps its own test.full: the main folder has other values now, and they reach the phase when it takes in the main branch at its end',
  ]);
  assert.match(apartLines(list, 'ru').join('\n'), /фаза 5 пока собирается с build\.max_builders 3 \(теперь 2\)[\s\S]*фаза 5 держит свои test\.full/);
  const out = spawnSync(process.execPath, [BIN, 'status', '--project', p.root], { encoding: 'utf8', windowsHide: true, env: { ...process.env, TURBO_LANE: '' } });
  assert.match(out.stdout, /phase 5 still builds with build\.max_builders 3 \(now 2\)/, out.stdout + out.stderr);
  assert.match(out.stdout, /phase 5 keeps its own test\.full/);
  assert.equal(gitIn(slot, 'status', '--porcelain'), '');
});

test('configGap names the last key that differs', () => {
  assert.deepEqual(configGap({ a: { b: 1, c: [1] } }, { a: { b: 1, c: [2] }, d: { e: null } }), [{ key: 'a.c', a: [1], b: [2] }, { key: 'd', a: undefined, b: { e: null } }]);
  assert.deepEqual(configGap({ a: undefined }, {}), []);
});
