import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { completeStep } from '../lib/phase-progress.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { buildProject } from './helpers/build-fake.mjs';
import { compactPlan } from './helpers/slices.mjs';
import { writeAttend } from '../lib/attend.mjs';
import { loadConfig } from '../lib/config.mjs';
import { gsdCoreDir, runDir } from '../lib/paths.mjs';
import { pidAlive, processAlive } from '../lib/merge-lock.mjs';
import { buildPathFor, buildLaneDeps, buildLogFile, claimRunner, doctorRunAlive, doctorRunFile, launchBuild, strangersPid, processAlive as laneProcessAlive, runnerAlive, runnerFile, runnerOf, runningBuilds, stopBuild, waitBuildPaused } from '../lib/build-lane.mjs';

const DEAD = 2147483644;
const ago = (ms) => new Date(Date.now() - ms).toISOString();

test('processAlive: a zombie is gone, a running process is not (one function for every wait on a process)', { skip: process.platform === 'win32' && 'POSIX zombies only' }, async (t) => {
  assert.equal(laneProcessAlive, processAlive);
  const running = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const done = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  t.after(() => { try { process.kill(running.pid, 'SIGKILL'); } catch { /* gone */ } });
  // a synchronous wait: this process cannot reap the child that ended, so it stays a zombie meanwhile
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  assert.equal(pidAlive(done.pid), true);
  assert.equal(processAlive(done.pid), false);
  assert.equal(processAlive(running.pid), true);
  assert.equal(processAlive(DEAD), false);
});

test('buildPathFor: the refusals of spec §6.8, each with its reason', () => {
  const off = buildProject({ config: { build: { enabled: false } } });
  assert.deepEqual(buildPathFor(off.root, '5'), { build: false, why: 'build.enabled is false' });
  fs.mkdirSync(runDir(off.root), { recursive: true });
  fs.writeFileSync(path.join(runDir(off.root), 'build-p5.json'), '{}');
  assert.deepEqual(buildPathFor(off.root, '5'), { build: true, why: 'started on the build path' });

  const p = buildProject();
  assert.deepEqual(buildPathFor(p.root, '5'), { build: true, why: '' });
  assert.deepEqual(buildPathFor(p.root, '5', { core: null }), { build: false, why: 'gsd-core not found' });
  // the GSD version: a tested one is taken; an older one never; a newer one by what turbo reads from it (doctor's rule)
  const versionFile = path.join(gsdCoreDir(p.root), 'VERSION');
  const tested = fs.readFileSync(versionFile, 'utf8');
  fs.writeFileSync(versionFile, '1.15.9\n');
  assert.deepEqual(buildPathFor(p.root, '5'), { build: false, why: 'gsd-core 1.15.9 is outside the tested range' });
  fs.writeFileSync(versionFile, '1.26.0\n');
  const seen = [];
  const usable = (ok) => (core, root) => { seen.push([core, root]); return { ok, cls: 'newer', detail: ok ? 'fine' : '1.26.0 (tested >=1.16.0 <1.26.0); on this version: init manager: no phases list' }; };
  assert.deepEqual(buildPathFor(p.root, '5', { gsdUsable: usable(true) }), { build: true, why: '' });
  assert.deepEqual(buildPathFor(p.root, '5', { gsdUsable: usable(false) }), { build: false, why: 'gsd-core 1.26.0 (tested >=1.16.0 <1.26.0); on this version: init manager: no phases list' });
  assert.deepEqual(seen[0], [gsdCoreDir(p.root), p.root]);
  fs.writeFileSync(versionFile, tested);
  writeAttend(p.root, '5');
  assert.deepEqual(buildPathFor(p.root, '5'), { build: false, why: 'phase 5 is attended' });

  const sub = buildProject();
  sub.write('.gitmodules', '[submodule "x"]\n\tpath = x\n\turl = ./x\n');
  sub.commit('chore: submodules');
  assert.deepEqual(buildPathFor(sub.root, '5'), { build: false, why: 'the project has git submodules: the build path does not build inside them' });

  const docs = buildProject();
  docs.write('.planning/config.json', '{ "planning": { "commit_docs": false } }\n');
  assert.deepEqual(buildPathFor(docs.root, '5'), { build: false, why: 'GSD commit_docs is false: the build path commits plans and summaries' });

  const planned = buildProject();
  planned.write(`${planned.rel}/05-01-PLAN.md`, compactPlan({ id: '05-01' }));
  planned.commit('docs: plan');
  assert.deepEqual(buildPathFor(planned.root, '5'), { build: false, why: 'phase 5 has GSD plans without a summary (05-01): the lean path finishes them (build.adopt_plans: true lets the build path take them)' });
  const adopt = { ...loadConfig(planned.root), build: { enabled: true, adopt_plans: true } };
  assert.deepEqual(buildPathFor(planned.root, '5', { config: adopt }), { build: true, why: '' });
  planned.write(`${planned.rel}/05-01-PLAN.md`, compactPlan({ id: '05-01', deps: ['05-02'] }));
  planned.write(`${planned.rel}/05-02-PLAN.md`, compactPlan({ id: '05-02', deps: ['05-01'], files: ['src/b.js'] }));
  const cycle = buildPathFor(planned.root, '5', { config: adopt });
  assert.equal(cycle.build, false);
  assert.match(cycle.why, /^depends_on cycle/);
});

// v0.11.0: GSD 1.22+ resolves commit_docs (a gitignored .planning/ with no value of the project's turns it off); the
// build path would commit plans GSD itself keeps out of git
test('buildPathFor: the commit_docs GSD resolves counts, not only the config file\'s own false', () => {
  const p = buildProject();
  const tools = path.join(gsdCoreDir(p.root), 'bin', 'gsd-tools.cjs');
  const says = (value) => fs.writeFileSync(tools, `const a = process.argv.slice(2);\nif (a[0] === 'config-get' && a[1] === 'commit_docs') process.stdout.write(${JSON.stringify(value)});\n`);
  says('false\n');
  assert.deepEqual(buildPathFor(p.root, '5'), { build: false, why: 'GSD commit_docs is false: the build path commits plans and summaries' });
  says('"false"');
  assert.equal(buildPathFor(p.root, '5').build, false, 'a quoted value too');
  says('true\n');
  assert.deepEqual(buildPathFor(p.root, '5'), { build: true, why: '' });
  // a config-get that fails, or a core without gsd-tools, changes nothing
  fs.writeFileSync(tools, 'process.exit(3);\n');
  assert.deepEqual(buildPathFor(p.root, '5'), { build: true, why: '' });
  fs.rmSync(tools);
  assert.deepEqual(buildPathFor(p.root, '5'), { build: true, why: '' });
});

test('buildPathFor: a phase /turbo-phase began finishes there', () => {
  const p = buildProject();
  completeStep(p.root, '5', 'freshness');
  assert.deepEqual(buildPathFor(p.root, '5'), { build: false, why: 'phase 5 started on the lean path (/turbo-phase): it finishes there' });
});

test('the supervisor\'s stop ends only the build\'s own process', async (t) => {
  const p = buildProject();
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => { try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ } });
  const deps = buildLaneDeps(p.root, loadConfig(p.root));
  // a lane that ended long ago, its pid now someone else's: left alone
  deps.stop({ phase: '5', pid: child.pid, launchedAt: ago(60 * 60000) });
  await sleep(300);
  assert.equal(pidAlive(child.pid), true);
  // the build's own (just launched): ended
  deps.stop({ phase: '5', pid: child.pid, launchedAt: ago(0) });
  for (let i = 0; i < 50 && pidAlive(child.pid); i++) await sleep(100);
  assert.equal(pidAlive(child.pid), false);
});

test('claimRunner: one holder per phase; a dead or silent holder is replaced', async () => {
  const p = buildProject();
  const file = runnerFile(p.root, '5');
  const first = claimRunner(p.root, '5', { beatMs: 50 });
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(rec.pid, process.pid);
  assert.equal(typeof rec.token, 'string');
  assert.ok(rec.startedAt && rec.beat);
  const busy = claimRunner(p.root, '5');
  assert.equal(busy.busy.pid, process.pid);
  await sleep(200);
  assert.ok(Date.parse(runnerOf(p.root, '5').beat) > Date.parse(rec.beat), 'the heartbeat rewrites beat');
  first.release();
  assert.equal(fs.existsSync(file), false);

  fs.writeFileSync(file, JSON.stringify({ pid: DEAD, token: 'x', startedAt: ago(0), beat: ago(0) }));
  const overDead = claimRunner(p.root, '5', { beatMs: 50 });
  assert.equal(overDead.record.pid, process.pid);

  // a silent holder (6 min without a beat) is replaced even while its pid lives; its release leaves the new record
  fs.writeFileSync(file, JSON.stringify({ ...runnerOf(p.root, '5'), beat: ago(6 * 60000) }));
  const second = claimRunner(p.root, '5', { alive: () => true, beatMs: 50 });
  assert.ok(second.record);
  overDead.release();
  assert.equal(runnerOf(p.root, '5').token, second.record.token);
  second.release();
  assert.equal(fs.existsSync(file), false);
});

// #42: doctor --full-test holds its run by the same rule in a record of its own, which runningBuilds never lists
test('claimRunner with file: another record by the same rule, read and written there; runningBuilds does not list it', () => {
  const p = buildProject();
  const file = path.join(path.dirname(runnerFile(p.root, '5')), 'other-run.json');
  const first = claimRunner(p.root, 'other', { file });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, process.pid);
  assert.equal(fs.existsSync(runnerFile(p.root, 'other')), false);
  assert.deepEqual(runningBuilds(p.root), []);
  assert.equal(claimRunner(p.root, 'other', { file }).busy.pid, process.pid, 'its holder is read from that file');
  first.release();
  assert.equal(fs.existsSync(file), false);
  fs.writeFileSync(file, JSON.stringify({ pid: DEAD, token: 'x', startedAt: ago(0), beat: ago(0) }));
  const over = claimRunner(p.root, 'other', { file });
  assert.equal(over.record.pid, process.pid, 'a dead holder is replaced');
  over.release();
});

// #42: turbo-run update's busy check reads doctor --full-test's record by its path, without loading lib/doctor-full-test.mjs
test('doctorRunAlive: the record doctor --full-test holds counts while its holder lives and beats', () => {
  const p = buildProject();
  assert.equal(path.basename(doctorRunFile(p.root)), 'doctor-run.json');
  assert.equal(doctorRunAlive(p.root), null, 'no record');
  const held = claimRunner(p.root, 'doctor', { file: doctorRunFile(p.root) });
  assert.equal(doctorRunAlive(p.root).pid, process.pid);
  held.release();
  assert.equal(doctorRunAlive(p.root), null, 'freed');
  fs.writeFileSync(doctorRunFile(p.root), JSON.stringify({ pid: DEAD, token: 'x', startedAt: ago(0), beat: ago(0) }));
  assert.equal(doctorRunAlive(p.root), null, 'a dead holder');
  fs.writeFileSync(doctorRunFile(p.root), JSON.stringify({ pid: process.pid, token: 'x', startedAt: ago(0), beat: ago(6 * 60000) }));
  assert.equal(doctorRunAlive(p.root), null, 'a silent holder');
});

test('runnerAlive and the supervisor\'s alive', () => {
  const p = buildProject();
  assert.equal(runnerAlive({ pid: process.pid, beat: ago(0) }), true);
  assert.equal(runnerAlive({ pid: DEAD, beat: ago(0) }), false);
  assert.equal(runnerAlive({ pid: process.pid, beat: ago(6 * 60000) }), false);
  assert.deepEqual([runnerAlive({ pid: process.pid, beat: ago(-60000) }), runnerAlive({ pid: process.pid, beat: ago(-6 * 60000) })], [true, false], 'a clock a little apart, and a beat from ahead of now');
  const table = (cmd) => ({ table: () => ({ rows: [{ pid: 7, cmd }] }) });
  assert.deepEqual([strangersPid(7, '5', table('node C:/x/turbo-run.mjs build 5 --project C:/a')), strangersPid(7, '5', table('node C:/x/turbo-run.mjs build 55 --project C:/a')), strangersPid(7, '5', table('notepad.exe'))], [false, true, true]);
  assert.deepEqual([strangersPid(8, '5', table('x')), strangersPid(7, '5', { table: () => null })], [false, false], 'nothing known of it');
  const deps = buildLaneDeps(p.root, loadConfig(p.root));
  assert.equal(deps.alive({ phase: '5', pid: process.pid, launchedAt: ago(0) }), true, 'just launched');
  assert.equal(deps.alive({ phase: '5', pid: process.pid, launchedAt: ago(6 * 60000) }), false);
  const held = claimRunner(p.root, '5');
  try {
    assert.equal(deps.alive({ phase: '5', pid: DEAD, launchedAt: ago(6 * 60000) }), true, 'another pid\'s record counts by its own beat');
    assert.equal(deps.running('5'), process.pid);
    assert.deepEqual(runningBuilds(p.root), [{ phase: '5', pid: process.pid }]);
    fs.writeFileSync(runnerFile(p.root, '5'), JSON.stringify({ ...runnerOf(p.root, '5'), beat: ago(6 * 60000) }));
    fs.writeFileSync(runnerFile(p.root, '5'), JSON.stringify({ ...runnerOf(p.root, '5'), pid: DEAD }));
    assert.equal(deps.alive({ phase: '5', pid: DEAD, launchedAt: ago(0) }), false, 'its own record went silent, its process is gone');
    assert.equal(deps.running('5'), null);
  } finally {
    held.release();
  }
});

// A reader of the live runs, 2026-12-24: a machine that slept wakes to a beat too old under a build that lives, and the
// supervisor looks before the build's next beat; a synchronous npm install longer than five minutes did the same with no
// sleep at all. The living build counted as dead, was not ended either, and a second one started in the same checkout.
const look = (deps, clock, lane, ms) => {
  // the supervisor looks every 20 s
  let last;
  for (let t = 0; t <= ms; t += 20000) {
    last = deps.alive(lane);
    clock.t += 20000;
  }
  return last;
};
function sleeper({ alive = () => true, rows = [] } = {}) {
  const p = buildProject();
  const clock = { t: Date.now() };
  const killed = [];
  const deps = buildLaneDeps(p.root, loadConfig(p.root), { now: () => clock.t, alive, table: () => ({ rows }), end: (pid) => killed.push(pid) });
  const beat = (agoMs, pid = 4242) => fs.writeFileSync(runnerFile(p.root, '5'), JSON.stringify({ pid, token: 'x', startedAt: ago(60 * 60000), beat: new Date(clock.t - agoMs).toISOString() }));
  fs.mkdirSync(path.dirname(runnerFile(p.root, '5')), { recursive: true });
  return { p, clock, killed, deps, beat, lane: { phase: '5', pid: 4242, launchedAt: ago(60 * 60000) } };
}

test('a living build under an old beat counts as alive until it had the time for its next one; a second sleep in between does not use that time up; a dead one never', () => {
  const s = sleeper();
  s.beat(20 * 60000);
  assert.deepEqual([s.deps.alive(s.lane), s.deps.running('5')], [true, 4242], 'adopted, never started beside');
  assert.equal(look(s.deps, s.clock, s.lane, 60000), true, 'its next beat may still be due');
  s.clock.t += 3 * 3600000; // the lid closed again
  assert.equal(s.deps.alive(s.lane), true);
  s.beat(0);
  s.clock.t += 60000;
  assert.equal(s.deps.alive(s.lane), true, 'it beat');
  s.beat(8 * 3600000);
  assert.equal(look(s.deps, s.clock, s.lane, 60000), true, 'a later old beat has its own time');
  assert.deepEqual([look(s.deps, s.clock, s.lane, 60000), s.deps.running('5')], [false, null], 'silent for good: hung, or another process with its pid');
  const dead = sleeper({ alive: () => false });
  dead.beat(20 * 60000);
  assert.deepEqual([dead.deps.alive(dead.lane), dead.deps.running('5')], [false, null]);
});

test('a build that stays silent is ended before the next one starts, when its command line says that it is this build; a stranger with its pid is left alone', () => {
  const cmd = 'C:\\nodejs\\node.exe C:\\turbo\\bin\\turbo-run.mjs build 5 --project C:\\app.turbo\\lane-1 --resume';
  const hung = sleeper({ rows: [{ pid: 4242, cmd }] });
  hung.beat(20 * 60000);
  look(hung.deps, hung.clock, hung.lane, 120000);
  hung.deps.stop(hung.lane);
  assert.deepEqual(hung.killed, [4242]);
  for (const row of [{ pid: 4242, cmd: 'C:\\Program Files\\editor.exe notes.txt' }, { pid: 4242, cmd: cmd.replace('build 5 ', 'build 51 ') }, { pid: 77, cmd }]) {
    const other = sleeper({ rows: [row] });
    other.beat(20 * 60000);
    other.deps.stop(other.lane);
    assert.deepEqual(other.killed, [], row.cmd);
  }
});

test('claimRunner: a new build gives a living one under an old beat the time for its next beat, and leaves when it comes; a build that lost its record is told', async () => {
  const p = buildProject();
  const file = runnerFile(p.root, '5');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const rec = { pid: 4242, token: 'x', startedAt: ago(60 * 60000), beat: ago(20 * 60000) };
  fs.writeFileSync(file, JSON.stringify(rec));
  let looks = 0;
  const alive = () => {
    // its timer fires at last, while the new one waits
    if (++looks === 3) fs.writeFileSync(file, JSON.stringify({ ...rec, beat: ago(0) }));
    return true;
  };
  assert.equal(claimRunner(p.root, '5', { alive, beatMs: 200 }).busy?.pid, 4242);

  fs.writeFileSync(file, JSON.stringify(rec));
  let lost = 0;
  const first = claimRunner(p.root, '5', { alive: () => false, beatMs: 30, onLost: () => { lost += 1; } });
  assert.ok(first.record, 'a dead one is replaced at once');
  await sleep(120);
  assert.equal(lost, 0);
  // unreadable for a moment is no loss
  const mine = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, '');
  await sleep(120);
  assert.equal(lost, 0);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(mine), token: 'another build' }));
  for (let i = 0; i < 50 && !lost; i++) await sleep(20);
  await sleep(100);
  assert.equal(lost, 1, 'once');
  first.release();
  assert.equal(runnerOf(p.root, '5').token, 'another build');
});

test('launchBuild starts a detached turbo-run build; stopBuild ends its tree', async (t) => {
  const p = buildProject();
  const dir = tmpDir('launch');
  const script = path.join(dir, 'build.mjs');
  const out = path.join(dir, 'out.json');
  fs.writeFileSync(script, [
    "import fs from 'node:fs';",
    "import { spawn } from 'node:child_process';",
    "const g = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });",
    `fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({ argv: process.argv.slice(2), lane: process.env.TURBO_BUILD_LANE ?? null, control: process.env.TURBO_CONTROL_ROOT ?? null, pids: [process.pid, g.pid] }));`,
    "console.log('hello');",
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  const pids = [];
  t.after(() => {
    for (const pid of pids) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  });
  const started = async (o) => {
    fs.rmSync(out, { force: true });
    const { pid } = launchBuild({ root: p.root, phase: '5', script, ...o });
    // the script writes the file once: read it when it parses (an empty file is a write in progress)
    let r = null;
    for (let i = 0; i < 200 && !r; i++) {
      try {
        r = JSON.parse(fs.readFileSync(out, 'utf8'));
      } catch {
        await sleep(50);
      }
    }
    pids.push(...r.pids);
    assert.equal(r.pids[0], pid);
    return r;
  };
  const a = await started({});
  assert.deepEqual(a.argv, ['build', '5', '--project', p.root]);
  assert.deepEqual([a.lane, a.control], ['1', null]);
  stopBuild({ pid: a.pids[0] });
  // POSIX: the killed build stays a zombie of this process until the event loop reaps it
  for (let i = 0; i < 50 && a.pids.some(pidAlive); i++) await sleep(100);
  assert.deepEqual(a.pids.map(pidAlive), [false, false]);
  for (let i = 0; i < 50 && !fs.readFileSync(buildLogFile(p.root, '5'), 'utf8').includes('hello'); i++) await sleep(50);
  assert.match(fs.readFileSync(buildLogFile(p.root, '5'), 'utf8'), /hello/);

  const b = await started({ resume: true, controlRoot: dir });
  assert.deepEqual(b.argv, ['build', '5', '--project', p.root, '--resume']);
  assert.equal(b.control, dir);
  stopBuild({ pid: b.pids[0] });
  fs.mkdirSync(runDir(p.root), { recursive: true });
  fs.writeFileSync(path.join(runDir(p.root), 'build-p5.json'), '{}');
  const c = await started({});
  assert.deepEqual(c.argv, ['build', '5', '--project', p.root, '--resume']);
  stopBuild({ pid: c.pids[0] });
  assert.throws(() => stopBuild({ pid: DEAD }, { kill: () => {}, alive: () => true, waitMs: 200 }), /did not stop/);
});

test('waitBuildPaused waits for the runner to go', async () => {
  const p = buildProject();
  const lines = [];
  assert.deepEqual(await waitBuildPaused(p.root, '5', { timeoutMs: 1000, pollMs: 20, out: (l) => lines.push(l) }), { paused: true });
  assert.deepEqual(lines, []);
  const held = claimRunner(p.root, '5');
  setTimeout(() => held.release(), 200);
  assert.deepEqual(await waitBuildPaused(p.root, '5', { timeoutMs: 5000, pollMs: 20, out: (l) => lines.push(l) }), { paused: true });
  assert.deepEqual(lines, ['phase 5: the build pauses: it finishes its running sessions first']);
  const again = claimRunner(p.root, '5');
  try {
    assert.deepEqual(await waitBuildPaused(p.root, '5', { timeoutMs: 100, pollMs: 20 }), { paused: false });
  } finally {
    again.release();
  }
});

test('the last error of a build\'s log: its last Error line near the end, masked; none when the log says none', () => {
  const p = buildProject();
  const deps = buildLaneDeps(p.root, loadConfig(p.root));
  assert.equal(deps.lastError('5'), '');
  fs.mkdirSync(path.dirname(buildLogFile(p.root, '5')), { recursive: true });
  fs.writeFileSync(buildLogFile(p.root, '5'), ['phase 5 build: resumes at step review', 'Error: an old one', 'TypeError: cannot read ghp_' + 'a1B2'.repeat(9), '    at runStep (file:///x/build.mjs:1:1)', '', 'Node.js v22.0.0', ''].join('\n'));
  assert.match(deps.lastError('5'), /^TypeError: cannot read /);
  assert.ok(!deps.lastError('5').includes('a1B2a1B2'));
  fs.writeFileSync(buildLogFile(p.root, '5'), 'phase 5 build: closed\n');
  assert.equal(deps.lastError('5'), '');
});
