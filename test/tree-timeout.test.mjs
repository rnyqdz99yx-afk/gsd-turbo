import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpDir } from './helpers/tmp.mjs';
import { resolveBash } from '../lib/which.mjs';
import { NO_JOB, endLinked, noJobLine } from '../lib/win-job.mjs';
import { runMergeTests, treeTimedOut } from '../lib/build-queue.mjs';
import { gitIn } from './helpers/slots.mjs';

const TREE = path.resolve('lib/tree-timeout.mjs');

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('the time limit ends the whole process tree, not only the command', async () => {
  const pidFile = path.join(tmpDir('tree'), 'grandchild.pid');
  // the command starts a grandchild (as git starts a pre-push hook, ssh or a remote helper), then both wait
  const grand = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60000);`;
  const child = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grand)}], { stdio: 'ignore' }); setTimeout(() => {}, 60000);`;
  const r = spawnSync(process.execPath, [TREE, '2000', process.execPath, '-e', child], { encoding: 'utf8', timeout: 30000, windowsHide: true });
  assert.equal(r.status, 124, r.stderr);
  assert.match(r.stderr, /turbo: timed out/);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  for (let i = 0; i < 50 && alive(pid); i++) await delay(100);
  assert.equal(alive(pid), false, `grandchild ${pid} survived the time limit`);
});

// #63: only a test run's own output says that it turned out to be the whole suite: the limit it has then
test('a run whose output has the line asked for has the longer limit; one without it, or with no longer limit, the first', () => {
  const run = (say, ...more) => {
    const log = path.join(tmpDir('tree-log'), 'run.log');
    const fd = fs.openSync(log, 'w');
    const child = `process.stdout.write(${JSON.stringify(say)}); setTimeout(() => console.log('done'), 2500);`;
    const r = spawnSync(process.execPath, [TREE, '1000', `--log=${log}`, ...more, process.execPath, '-e', child], { stdio: ['ignore', fd, fd], timeout: 30000, windowsHide: true });
    fs.closeSync(fd);
    return [r.status, fs.readFileSync(log, 'utf8').split('\n').at(-2)];
  };
  const line = '--full-line=^\\[t\\] (?:.+: )?full: ';
  const ended = 'turbo: timed out, process tree ended';
  assert.deepEqual(run('[t] warn: x\n[t] web: full: a config changed\n', '--full-ms=20000', line), [0, 'done']);
  assert.deepEqual(run('[t] web: full: a config changed\n', '--full-ms=1500', line), [124, ended], 'the longer one holds as well');
  assert.deepEqual(run('[t] targeted: 2 files\n', '--full-ms=20000', line), [124, ended]);
  assert.deepEqual(run('[t] full: x\n'), [124, ended]);
});

// review 2 of 0.11.10: on Windows the tree is ended with taskkill, which ran with no time limit of its own: one that
// hangs on a loaded machine held the command's time limit open for good. It gets the one lib/headless.mjs killTree
// gives it. Preloaded with --require: taskkill is recorded and played by a kill.
function taskkillSpy() {
  const cp = require('node:child_process');
  const fs = require('node:fs');
  const sync = cp.execFileSync;
  cp.execFileSync = function (cmd, args, opts) {
    fs.appendFileSync(process.env.TREE_SPY_LOG, `${JSON.stringify({ cmd, timeout: opts && opts.timeout !== undefined ? opts.timeout : null })}\n`);
    if (cmd !== 'taskkill') return sync.apply(this, arguments);
    try {
      process.kill(Number(args[args.length - 1]), 'SIGKILL');
    } catch { /* gone already */ }
    return '';
  };
  require('node:module').syncBuiltinESMExports();
}

test('the time limit ends the tree with a taskkill that has a time limit of its own (Windows)', { skip: process.platform !== 'win32' && 'taskkill is Windows\' own' }, () => {
  const dir = tmpDir('tree-spy');
  const log = path.join(dir, 'calls.jsonl');
  const preload = path.join(dir, 'spy.cjs');
  fs.writeFileSync(preload, `(${taskkillSpy})();\n`);
  const r = spawnSync(process.execPath, ['--require', preload, TREE, '500', process.execPath, '-e', 'setTimeout(() => {}, 60000)'], { encoding: 'utf8', timeout: 30000, windowsHide: true, env: { ...process.env, TREE_SPY_LOG: log } });
  assert.equal(r.status, 124, r.stderr);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => c.cmd === 'taskkill');
  assert.deepEqual(calls, [{ cmd: 'taskkill', timeout: 15000 }]);
});

// #42: elsewhere than Windows the command leads its own process group, which a terminal's Ctrl+C, a hang-up or a
// SIGTERM to the wrapper's group never reaches; a wrapper ended by one left the command's tree running (doctor
// --full-test's tests went on in a removed worktree). A catchable signal ends the tree as the time limit does.
test('SIGTERM, SIGINT, SIGHUP or SIGQUIT to the wrapper ends the whole tree, exits 128 + the signal\'s number, and never writes the time limit\'s line', { skip: process.platform === 'win32' && 'node on Windows ends a process it signals without running its handlers' }, async () => {
  const grand = 'setTimeout(() => {}, 60000);';
  const child = `const g = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grand)}], { stdio: 'ignore' }); process.stdout.write(g.pid + '\\n'); setTimeout(() => {}, 60000);`;
  for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130], ['SIGHUP', 129], ['SIGQUIT', 131]]) {
    const w = spawn(process.execPath, [TREE, '60000', process.execPath, '-e', child], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    w.stdout.on('data', (d) => { out += d; });
    w.stderr.on('data', (d) => { err += d; });
    const ended = new Promise((resolve) => w.on('close', (c, s) => resolve([c, s])));
    for (let i = 0; i < 200 && !out.includes('\n'); i++) await delay(50);
    const pid = Number(out.trim());
    assert.ok(pid > 0 && alive(pid), `${signal}: no grandchild (${JSON.stringify(out)}, ${err})`);
    w.kill(signal);
    assert.deepEqual(await ended, [code, null], `${signal}: ${err}`);
    for (let i = 0; i < 50 && alive(pid); i++) await delay(100);
    assert.equal(alive(pid), false, `${signal}: grandchild ${pid} survived`);
    assert.doesNotMatch(err, /turbo: timed out/, signal);
  }
});

// v0.13.1 (#39: a hung test held the machine for the whole time limit and grew to 18.7 GB): the two guards of a test run,
// each asked for by its own argument. The limits here are a few looks of 100 ms; no test uses up any memory: the size of
// the machine is what is faked (--require), the reading of the run's own tree is the real one.
function runGuarded(guards, script, { preload = '', limit = 60000, log = null } = {}) {
  const dir = tmpDir('tree-guard');
  const file = path.join(dir, 'machine.cjs');
  fs.writeFileSync(file, `const os = require('node:os');\nconst cp = require('node:child_process');\n${preload}\nrequire('node:module').syncBuiltinESMExports();\n`);
  const out = log ?? path.join(dir, 'run.log');
  const fd = fs.openSync(out, 'w');
  const started = Date.now();
  try {
    const r = spawnSync(process.execPath, ['--require', file, TREE, String(limit), '--look-ms=100', ...guards.map((g) => g.replace('<log>', out)), process.execPath, '-e', script], { stdio: ['ignore', fd, fd], windowsHide: true, timeout: 90000 });
    return { code: r.status, out: fs.readFileSync(out, 'utf8'), ms: Date.now() - started, dir };
  } finally {
    fs.closeSync(fd);
  }
}

test('#39 the silence guard ends a run that writes nothing for its time, with a line of its own; the whole tree goes', async () => {
  const pidFile = path.join(tmpDir('tree-quiet'), 'grandchild.pid');
  const grand = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 90000);`;
  const r = runGuarded(['--silence-ms=3000', '--log=<log>'], `process.stdout.write('....'); require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grand)}], { stdio: 'ignore' }); setTimeout(() => {}, 90000);`);
  assert.equal(r.code, 124, r.out);
  assert.equal(r.out, '....turbo: no output for 0.05 min, process tree ended\n');
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  for (let i = 0; i < 50 && alive(pid); i++) await delay(100);
  assert.equal(alive(pid), false, `grandchild ${pid} survived the silence guard`);
});

test('#39 the silence guard leaves a run that writes now and then alone, and one whose log it cannot read', () => {
  // (the log is written by another process that keeps it open: its size is read by name all the same)
  const talks = "let n = 0; const t = setInterval(() => { process.stdout.write('.'); if (++n === 12) { clearInterval(t); process.exitCode = 3; } }, 500);";
  const r = runGuarded(['--silence-ms=5000', '--log=<log>'], talks);
  assert.deepEqual([r.code, r.out], [3, '............']);
  assert.ok(r.ms > 5000, `the run took longer than the silence allowed: ${r.ms}`);
  const none = runGuarded(['--silence-ms=300', `--log=${path.join(tmpDir('tree-nolog'), 'none.log')}`], 'setTimeout(() => process.exit(4), 2000)');
  assert.deepEqual([none.code, none.out], [4, '']);
});

// #67 (a run of chosen tests was ended at 30 minutes twice while its test files were still finishing): what the build gives the next
// try depends on whether the run was at work when its time was over, so the time limit's line says how long it had been silent
test('#67 the time limit\'s line says for how long the run had written nothing; one that was still writing has the plain line', () => {
  const plain = 'turbo: timed out, process tree ended\n';
  const quiet = runGuarded(['--log=<log>'], "process.stdout.write('....'); setTimeout(() => {}, 90000);", { limit: 4000 });
  assert.equal(quiet.code, 124, quiet.out);
  assert.match(quiet.out, /^\.{4}turbo: timed out \(no output in its last 0\.0\d min\), process tree ended\n$/);
  const { idle, ...late } = treeTimedOut(quiet.out, 124);
  assert.ok(Number(idle) >= 0.01 && Number(idle) <= 0.07, idle);
  assert.deepEqual(late, { started: null, mark: quiet.out.slice(4, -1) });
  const busy = runGuarded(['--log=<log>'], "setInterval(() => process.stdout.write('.'), 20);", { limit: 4000 });
  assert.equal(busy.code, 124, busy.out);
  assert.match(busy.out, /^\.+turbo: timed out(?: \(no output in its last 0\.0[12] min\))?, process tree ended\n$/, 'a few looks at most');
  // without a log nothing is known of it
  assert.equal(runGuarded([], 'setTimeout(() => {}, 90000);', { limit: 1500 }).out, plain);
});

const canRead = process.platform === 'win32' || process.platform === 'linux';
const noRead = !canRead && 'the memory of a tree is read on Windows and Linux only';
test('#39 the memory guard ends a run that asked for more than the machine has while the machine is short of memory', { skip: noRead }, () => {
  // a machine of 8 MB with 0.5 MB free: any node process asked for more
  const r = runGuarded(['--memory-pct=100'], "process.stdout.write('tests/test_slow.py::test_waits '); setTimeout(() => {}, 90000);", { preload: 'os.totalmem = () => 8 * 2 ** 20; os.freemem = () => 2 ** 19;' });
  assert.equal(r.code, 124, r.out);
  assert.match(r.out, /^tests\/test_slow\.py::test_waits turbo: out of memory \(the run asked for 0\.\d GB, this machine has 0\.0 GB, 0\.0 GB of it free\), process tree ended\n$/);
});

test('#39 the memory guard leaves a run alone that is not the cause of a full machine, and starts no process while memory is free', { skip: noRead }, () => {
  // the machine's real size, nothing free: this run holds next to none of it
  const small = runGuarded(['--memory-pct=100'], 'setTimeout(() => process.exit(5), 4000)', { preload: 'os.freemem = () => 0;' });
  assert.deepEqual([small.code, small.out], [5, '']);
  // memory to spare: the run would be over any limit, and nothing is even asked (Windows: no PowerShell)
  const spare = runGuarded(['--memory-pct=100'], 'setTimeout(() => process.exit(6), 1500)', { preload: "os.totalmem = () => 8 * 2 ** 20; os.freemem = () => 2 ** 21; cp.execFile = () => { process.stderr.write('ASKED'); throw new Error('asked'); };" });
  assert.deepEqual([spare.code, spare.out], [6, '']);
});

test('#39 a wrapper without guards never looks: git, a preflight and a refresh run as before', () => {
  const r = runGuarded([], 'setTimeout(() => process.exit(7), 1500)', { preload: "os.freemem = () => { process.stderr.write('LOOKED'); return 0; };" });
  assert.deepEqual([r.code, r.out], [7, '']);
});

test('within the time limit the command\'s status, stdout and stderr pass through', () => {
  const r = spawnSync(process.execPath, [TREE, '30000', process.execPath, '-e', "process.stdout.write('out'); process.stderr.write('err'); process.exit(3)"], { encoding: 'utf8', windowsHide: true });
  assert.deepEqual([r.status, r.stdout, r.stderr], [3, 'out', 'err']);
});

// --- a test run on Windows (#64) --------------------------------------------------------------------------------------------

// A made-up test run, as lib/test-changed.mjs makes one: a service (its preflight's), the join, then its tests, `npm test` through
// Git Bash. The runner starts a worker, one that is detached, and one whose own parent has gone. Each writes its pid.
const bash = process.platform === 'win32' ? resolveBash({ env: process.env, exclude: [] }).bash : null;
const noJob = !bash && 'a job object is Windows\' own, and the run goes through Git Bash';
const NAMES = ['runner', 'worker', 'detached', 'orphan'];
function madeUp({ ms = 0 } = {}) {
  const dir = tmpDir('tree-run');
  const put = (name, text) => fs.writeFileSync(path.join(dir, name), text);
  put('package.json', JSON.stringify({ name: 'made-up', scripts: { test: 'node runner.cjs' } }));
  put('runner.cjs', [
    "const { spawn } = require('node:child_process');",
    "const fs = require('node:fs');",
    'const [, me, what, name] = process.argv;',
    "const note = (n) => fs.writeFileSync(require('node:path').join(__dirname, n + '.pid'), String(process.pid));",
    'const start = (args, o = {}) => spawn(process.execPath, [me, ...args], { windowsHide: true, stdio: \'inherit\', ...o });',
    "if (what === 'leaf') { note(name); setTimeout(() => {}, 90000); }",
    "else if (what === 'middle') { start(['leaf', 'orphan'], { detached: true, stdio: 'ignore' }).unref(); process.exit(0); }",
    "else { start(['leaf', 'detached'], { detached: true, stdio: 'ignore' }).unref(); start(['middle']);",
    `  ${ms ? `note('runner'); setTimeout(() => process.exit(7), ${ms});` : "start(['leaf', 'worker']); note('runner'); setInterval(() => process.stdout.write('.'), 200);"} }`,
    '',
  ].join('\n'));
  put('run.mjs', [
    "import { execFileSync, spawn } from 'node:child_process';",
    `import { joinRun } from ${JSON.stringify(new URL('../lib/win-job.mjs', import.meta.url).href)};`,
    // (the real one has asked git before: Node has a job of its own for what it starts from then on)
    "execFileSync('git', ['--version'], { windowsHide: true });",
    "spawn(process.execPath, ['runner.cjs', 'leaf', 'service'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();",
    'const start = await joinRun();',
    'if (!start) process.exit(9);',
    `process.exitCode = (await start(${JSON.stringify(bash)}, ['-c', 'npm test'], { env: process.env })).code;`,
    '',
  ].join('\n'));
  return dir;
}
const pidOf = (dir, name) => {
  try {
    return Number(fs.readFileSync(path.join(dir, `${name}.pid`), 'utf8')) || null;
  } catch {
    return null;
  }
};
const until = async (what, ms = 45000) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (what()) return true;
    await delay(50);
  }
  return false;
};
// The wrapper over that run. preload: code it loads first. -> { w, out(), over: its exit code, alive(): who of the run is there }
function wrapped(t, dir, { limit = 90000, preload = '', args = ['run.mjs'] } = {}) {
  const pre = path.join(dir, 'pre.cjs');
  fs.writeFileSync(pre, `const cp = require('node:child_process');\n${preload}\nrequire('node:module').syncBuiltinESMExports();\n`);
  const w = spawn(process.execPath, ['--require', pre, TREE, String(limit), `--whole-tree=${path.join(dir, 'no-job')}`, process.execPath, ...args], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = '';
  for (const s of [w.stdout, w.stderr]) s.on('data', (d) => { out += d; });
  t.after(() => {
    for (const n of [...NAMES, 'service']) {
      const pid = pidOf(dir, n);
      if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    }
  });
  return { w, out: () => out, over: new Promise((resolve) => w.on('exit', resolve)), alive: () => [...NAMES, 'service'].filter((n) => pidOf(dir, n) && alive(pidOf(dir, n))) };
}

test('#64 the time limit ends a whole test run that goes through Git Bash and npm, also what is detached and what lost its parent; a service its preflight started stays', { skip: noJob, timeout: 120000 }, async (t) => {
  const dir = madeUp();
  // (the limit counts from the wrapper's start: long enough for npm on a loaded machine)
  const r = wrapped(t, dir, { limit: 20000 });
  assert.ok(await until(() => NAMES.every((n) => pidOf(dir, n)), 19000), `the run began: ${r.out()}`);
  const pids = NAMES.map((n) => pidOf(dir, n));
  assert.equal(await r.over, 124, r.out());
  // at once: the line stands for what a look found
  assert.deepEqual(r.alive(), ['service'], `${JSON.stringify(pids)} ${r.out()}`);
  assert.match(r.out(), /\.turbo: timed out, process tree ended\n$/);
});

test('#64 a run that ends by itself leaves what its tests started and left, with its own exit code; a wrapper that is killed leaves nothing of the run', { skip: noJob, timeout: 120000 }, async (t) => {
  const done = madeUp({ ms: 3000 });
  const r = wrapped(t, done);
  assert.equal(await r.over, 7, r.out());
  await delay(500);
  assert.deepEqual(r.alive(), ['detached', 'orphan', 'service']);

  const dir = madeUp();
  const k = wrapped(t, dir);
  assert.ok(await until(() => NAMES.every((n) => pidOf(dir, n))), k.out());
  k.w.kill();
  assert.ok(await until(() => k.alive().length === 1, 15000), k.alive().join(', '));
  assert.deepEqual(k.alive(), ['service']);
});

test('#64 the real way, from the build to npm: a green run leaves the daemon its tests started', { skip: noJob, timeout: 120000 }, async (t) => {
  const root = tmpDir('tree-real');
  const put = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  };
  put('package.json', JSON.stringify({ name: 'made-up', scripts: { test: 'node tests.cjs' } }));
  put('tests.cjs', "const c = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore', windowsHide: true });\nc.unref();\nconsole.log('daemon ' + c.pid + ' ' + process.env.TURBO_TREE_JOIN);\n");
  put('.planning/turbo/config.json', JSON.stringify({ test: { full: 'npm test' } }));
  gitIn(root, 'init', '-q');
  gitIn(root, 'add', '-A');
  gitIn(root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'x');
  const r = await runMergeTests(root, tmpDir('tree-real-run'), '5');
  const text = fs.readFileSync(r.log, 'utf8');
  const [, pid, join] = /^daemon (\d+) (\S+)/m.exec(text) ?? [];
  assert.deepEqual([r.green, join], [true, 'undefined'], text);
  t.after(() => alive(Number(pid)) && process.kill(Number(pid), 'SIGKILL'));
  await delay(1000);
  assert.equal(alive(Number(pid)), true, text);
  assert.equal(fs.existsSync(NO_JOB), false, 'it had its job');
});

test('#64 a PowerShell that never answers costs its time once: the note it leaves keeps the next run from asking', { skip: noJob, timeout: 120000 }, async (t) => {
  const dir = madeUp();
  fs.writeFileSync(path.join(dir, 'joins.mjs'), `import { joinRun } from ${JSON.stringify(new URL('../lib/win-job.mjs', import.meta.url).href)};\nconst start = await joinRun();\nconsole.log(start ? 'asked' : 'not asked');\n`);
  const mute = "const { spawn } = cp; cp.spawn = (cmd, a, o) => (cmd === 'powershell.exe' ? (console.log('powershell'), spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], o)) : spawn(cmd, a, o));";
  const first = wrapped(t, dir, { preload: mute, args: ['joins.mjs'] });
  assert.equal(await first.over, 0);
  assert.equal(first.out(), 'powershell\nasked\n');
  const next = wrapped(t, dir, { preload: mute, args: ['joins.mjs'] });
  assert.equal(await next.over, 0);
  assert.equal(next.out(), 'not asked\n');
  // v0.13.4: what the build says about it, once
  const note = path.join(dir, 'no-job');
  assert.match(noJobLine(note), /^warn: PowerShell did not answer within 20 s: the test runs and sessions of this build go on without a Windows job object\. Their results count as before; /);
  assert.equal(noJobLine(note), null);
  assert.equal(noJobLine(path.join(dir, 'no-note')), null);
});

test('#64 a run whose processes went with their holder has no result, though Windows gives them exit code 0: it ends as one a limit ends, and the next run asks for no holder', { skip: noJob, timeout: 120000 }, async (t) => {
  const dir = madeUp();
  const holder = path.join(dir, 'holder.pid').replace(/\\/g, '/');
  const r = wrapped(t, dir, { preload: `const { spawn } = cp; cp.spawn = (cmd, ...a) => { const c = spawn(cmd, ...a); if (cmd === 'powershell.exe') require('fs').writeFileSync(${JSON.stringify(holder)}, String(c.pid)); return c; };` });
  assert.ok(await until(() => NAMES.every((n) => pidOf(dir, n))), r.out());
  process.kill(Number(fs.readFileSync(holder, 'utf8')), 'SIGKILL');
  // v0.13.4: exit 1 before, which read as a red run that names no test, and a fixer was sent after a fault of the machine
  assert.equal(await r.over, 124, r.out());
  const mark = 'turbo: what held the processes of this run together has gone, process tree ended';
  assert.ok(r.out().endsWith(`${mark}\n`), r.out());
  assert.deepEqual(treeTimedOut(r.out(), 124), { started: null, by: 'lost', mark });
  assert.match(noJobLine(path.join(dir, 'no-job')), /^warn: the PowerShell that held the last test run or session together was ended before it was: /);
  fs.writeFileSync(path.join(dir, 'joins.mjs'), `import { joinRun } from ${JSON.stringify(new URL('../lib/win-job.mjs', import.meta.url).href)};\nconsole.log((await joinRun()) ? 'asked' : 'not asked');\n`);
  const next = wrapped(t, dir, { args: ['joins.mjs'] });
  assert.equal(await next.over, 0);
  assert.equal(next.out(), 'not asked\n');
});

test('#64 without a job the line says only what Windows still links to the run', { skip: noJob, timeout: 120000 }, async (t) => {
  const dir = madeUp();
  const none = "const { spawn } = cp; cp.spawn = (cmd, ...a) => (cmd === 'powershell.exe' ? spawn('no-such-program.exe', ...a) : spawn(cmd, ...a));";
  const r = wrapped(t, dir, { limit: 4000, preload: none, args: ['runner.cjs'] });
  assert.equal(await r.over, 124, r.out());
  assert.match(r.out(), /turbo: timed out, process tree ended as far as Windows links it\n$/);
  assert.deepEqual(r.alive(), ['orphan'], 'no parent pid leads to that one');
});

test('#64 what cannot be ended is named by its pid', { skip: noJob, timeout: 60000 }, async (t) => {
  const dir = madeUp();
  // a holder that ends the command and says that two others are still there
  const holder = "let pid; console.log('ready'); require('readline').createInterface({ input: process.stdin }).on('line', (l) => { if (l.startsWith('add')) pid = Number(l.slice(4)); if (l === 'end') process.kill(pid); console.log(l === 'end' ? 'ok 4711 node|4712 cmd' : 'ok'); });";
  const fake = `const { spawn } = cp; cp.spawn = (cmd, a, o) => (cmd === 'powershell.exe' ? spawn(process.execPath, ['-e', ${JSON.stringify(holder)}], o) : spawn(cmd, a, o));`;
  fs.writeFileSync(path.join(dir, 'joins.mjs'), `import { joinRun } from ${JSON.stringify(new URL('../lib/win-job.mjs', import.meta.url).href)};\nawait joinRun();\nsetTimeout(() => {}, 60000);\n`);
  const r = wrapped(t, dir, { limit: 4000, preload: fake, args: ['joins.mjs'] });
  assert.equal(await r.over, 124, r.out());
  assert.match(r.out(), /^turbo: timed out, process tree not ended, still there: 4711 node, 4712 cmd\n$/);
  assert.deepEqual(treeTimedOut(`....${r.out()}`, 124), { started: null, left: '4711 node, 4712 cmd' });
  assert.deepEqual(treeTimedOut('turbo: no output for 10 min, process tree ended as far as Windows links it\n', 124), { started: null, by: 'silence', quiet: '10', mark: 'turbo: no output for 10 min, process tree ended as far as Windows links it' });
});

test('#64 a pid that Windows has given to another process since is left alone: its time of birth is compared', { skip: process.platform !== 'win32' && 'Windows\' process table' }, async (t) => {
  const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => c.kill());
  const { execFile } = await import('node:child_process');
  // the table as it was: that pid, born a second earlier
  const born = (n) => new Promise((resolve) => execFile('powershell.exe', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter 'ProcessId=${n}').CreationDate.Ticks`], { windowsHide: true }, (e, out) => resolve(BigInt(out.trim()))));
  const real = await born(c.pid);
  const exec = (table) => (cmd, args, o, done) => (/Get-CimInstance/.test(args.at(-1)) ? done(null, table) : execFile(cmd, args, o, done));
  assert.deepEqual(await endLinked(c.pid, { exec: exec(`${c.pid} 1 ${real - 10000000n} 1 1\r\n`) }), []);
  assert.equal(alive(c.pid), true);
  assert.deepEqual(await endLinked(c.pid, { exec: exec(`${c.pid} 1 ${real} 1 1\r\n`) }), []);
  assert.ok(await until(() => !alive(c.pid), 5000));
  assert.equal(await endLinked(c.pid, { exec: (cmd, args, o, done) => done(new Error('no')) }), null);
});
