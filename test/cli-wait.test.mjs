import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { tmpDir } from './helpers/tmp.mjs';

// turbo-run wait as real processes on a temporary project: only node on PATH, so no claude, git or gh answers, and a
// Claude config directory of its own.
const CLI = path.resolve('bin/turbo-run.mjs');
const PATH_KEY = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function project({ turbo = true } = {}) {
  const root = tmpDir('cli-wait');
  fs.mkdirSync(path.join(root, '.planning', ...(turbo ? ['turbo', 'run'] : [])), { recursive: true });
  const home = tmpDir('cli-wait-home');
  const env = { ...process.env, [PATH_KEY]: path.dirname(process.execPath), CLAUDE_CONFIG_DIR: home, HOME: home, USERPROFILE: home, TURBO_LANE: '', TURBO_BUILD_LANE: '', CLAUDE_CODE_SESSION_ID: '', TURBO_WAIT_POLL_MS: '100' };
  return { root, env, run: (name) => path.join(root, '.planning', 'turbo', 'run', name) };
}
// a supervisor that runs: this test's own process, with a fresh heartbeat
const supervisor = (p) => fs.writeFileSync(p.run('supervisor.json'), JSON.stringify({ pid: process.pid, runStartedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), finished: false, halted: false, lanes: {} }));
const cli = (p, args, env = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd: p.root, env: { ...p.env, ...env }, encoding: 'utf8', windowsHide: true, timeout: 60000 });

// a wait in the background: { child, out(), ended (resolves with its exit code), until(re) }
const started = [];
function background(p, args = []) {
  const child = spawn(process.execPath, [CLI, 'wait', ...args], { cwd: p.root, env: p.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  started.push(child);
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const ended = new Promise((resolve, reject) => {
    const guard = setTimeout(() => { child.kill(); reject(new Error(`the wait still runs after 60 s: ${out}${err}`)); }, 60000);
    child.on('close', (code) => { clearTimeout(guard); resolve({ code, out, err }); });
  });
  return { child, ended };
}
test.after(() => { for (const c of started) if (c.exitCode === null) c.kill(); });
const claimed = async (p, not = null) => {
  for (let i = 0; i < 300; i++) {
    try {
      const { token } = JSON.parse(fs.readFileSync(p.run('wait-pid.json'), 'utf8'));
      if (token !== not) return token;
    } catch { /* not yet */ }
    await sleep(100);
  }
  throw new Error('no wait claimed the place');
};

test('turbo-run wait runs until a card is asked, prints it as one block and exits 0', async () => {
  const p = project();
  supervisor(p);
  const w = background(p);
  await claimed(p);
  await sleep(500);
  const ask = cli(p, ['ask', '3', '--question', 'Which currency should the report use?', '--option', 'Euro|as before', '--option', 'Dollar|as in the shop', '--recommended', '1']);
  assert.equal(ask.status, 0, ask.stderr);
  const r = await w.ended;
  assert.deepEqual([r.code, r.err], [0, '']);
  assert.match(r.out, /^turbo-run wait, \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ: this happened\n- question card: phase 3, card ask-1\n {2}Which currency should the report use\?\n[^]*\nAct on it, then start the wait again: turbo-run wait\n$/);
  assert.ok(!fs.existsSync(p.run('wait-pid.json')));
  const once = cli(p, ['wait', '--once']);
  assert.equal(once.status, 0, once.stderr);
  assert.match(once.stdout, /\n- nothing new\n {2}lanes: 0 · questions: 1\n {2}waits for an answer: ask-1 \(phase 3\)\n$/);
});

test('a second wait takes over: the first ends by itself and says so; the second goes on', async () => {
  const p = project();
  supervisor(p);
  const first = background(p);
  const token = await claimed(p);
  const second = background(p);
  await claimed(p, token);
  const r = await first.ended;
  assert.deepEqual([r.code, r.err], [0, '']);
  assert.match(r.out, /^turbo-run wait: a newer wait took over; this one ends\. This is no notice: do not start another wait\.[^\n]*\n$/);
  assert.equal(second.child.exitCode, null);
  second.child.kill();
  await second.ended;
});

test('with no run on, the wait says so and goes on; a reader that went away ends it quietly, with nothing marked as told', async () => {
  const p = project();
  const w = background(p);
  await new Promise((resolve) => { w.child.stdout.once('data', resolve); });
  w.child.stdout.destroy();
  cli(p, ['ask', '3', '--question', 'Which currency should the report use?', '--option', 'Euro|as before', '--option', 'Dollar|as in the shop', '--recommended', '1']);
  const r = await w.ended;
  assert.deepEqual([r.code, r.err], [0, '']);
  assert.match(r.out, /^turbo-run wait: no run is on \(no run was ever started here\); only the look after 60 min goes on/);
  assert.match(cli(p, ['wait', '--once']).stdout, /\n- question card: phase 3, card ask-1\n/);
});

test('refused, and nothing written: no project, turbo never set up, a lane, a bad number of minutes, an unknown flag, an argument', () => {
  const bare = project({ turbo: false });
  let r = cli(bare, ['wait']);
  assert.deepEqual([r.status, r.stderr], [1, 'no .planning/turbo/ in this project: run /turbo-autonomous here first\n']);
  assert.deepEqual(fs.readdirSync(path.join(bare.root, '.planning')), []);
  const p = project();
  for (const [args, env, re] of [
    [['wait'], { TURBO_LANE: '1' }, /^refused: wait is for the session that leads the project/],
    [['wait', '--once'], { TURBO_BUILD_LANE: '1' }, /^refused: wait is for the session that leads the project/],
    [['wait', '--quiet-min', '0'], {}, /^--quiet-min takes a whole number of minutes from 1 to 1440\nusage: turbo-run wait/],
    [['wait', '--quiet-min'], {}, /^--quiet-min takes a whole number/],
    [['wait', '--quite-min', '5'], {}, /^turbo-run wait: unknown flag --quite-min; nothing was done\nusage: turbo-run wait \[--once\] \[--quiet-min <minutes>\]\n$/],
    [['wait', '5'], {}, /^turbo-run wait: it takes no argument \(got "5"\); nothing was done/],
  ]) {
    r = cli(p, args, env);
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, re, args.join(' '));
    assert.equal(r.stdout, '');
  }
  assert.deepEqual(fs.readdirSync(path.join(p.root, '.planning', 'turbo', 'run')), []);
});
