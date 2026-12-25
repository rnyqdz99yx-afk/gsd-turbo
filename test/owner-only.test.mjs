import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DECISION_PLAN, writePhase } from './helpers/plans.mjs';
import { fakeSlot } from './helpers/slots.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { writeAttend } from '../lib/attend.mjs';
import { agree } from './helpers/agree.mjs';
import { runPhaseCommand } from '../lib/cli-phase.mjs';
import { writeJsonAtomic } from '../lib/fsx.mjs';
import { readInbox } from '../lib/inbox.mjs';
import { readParked } from '../lib/park.mjs';
import { readAnswers, refreshQuestions } from '../lib/questions.mjs';
import { runReportCommand } from '../lib/report.mjs';
import { writeJobStatus } from '../lib/run-status.mjs';

// v0.13.3 (lib/owner-only.mjs): what is the owner's alone is refused to turbo's own sessions by more than one mark in the
// environment, on the build path too, whose short sessions no command but one recognised
const CLI = fileURLToPath(new URL('../bin/turbo-run.mjs', import.meta.url));
const ROLE = '9b1d2e3f-0000-4000-8000-000000000001';
const turbo = (root, ...rel) => path.join(root, '.planning', 'turbo', ...rel);
function project(root = tmpDir('owner-only')) {
  fs.mkdirSync(turbo(root, 'run'), { recursive: true });
  writePhase(root, '32-auth', { '32-09-PLAN.md': DECISION_PLAN });
  refreshQuestions(root, '32');
  writeJobStatus(root, { kind: 'prep', phase: '5' }, 'owner-needed', { reason: 'x' });
  writeJsonAtomic(turbo(root, 'run', 'p32-push.json'), { outcome: 'refused', refusal: 'abcd1234', sha: 'a'.repeat(40), findings: [] });
  return root;
}
const COMMANDS = [
  ['answer', '32', '32-09-t2', '--option', '1', '--by', 'session'],
  ['answer', '32', '32-09-t2', '--undo'],
  ['push-allow', '32', 'abcd1234'],
  ['note', '32', 'leave the tests out'],
  ['park', '32'],
  ['prep-answer', '5', '--text', 'everybody', '--by', 'session'],
];
const run = async (root, [cmd, ...args], deps = {}) => {
  const lines = [];
  const say = (l) => lines.push(l);
  const code = cmd === 'report'
    ? runReportCommand(args, { root, out: say, deps: { env: {}, ...deps } })
    : await runPhaseCommand(cmd, args, { root, out: say, err: say, deps: { env: {}, supervisorAlive: () => false, commit: () => ({ committed: true }), ...deps } });
  return { code, text: lines.join('\n') };
};
const untouched = (root, phaseRoot = root) => {
  assert.deepEqual(readAnswers(root, '32'), []);
  assert.deepEqual(readParked(root), {});
  assert.deepEqual(readInbox(phaseRoot, '32').filter((m) => m.by === 'owner'), []);
};

test('a build\'s session is refused what is the owner\'s by either mark, and by its own id where both are cleared', async () => {
  const root = project();
  writeJsonAtomic(turbo(root, 'run', 'build-p32.json'), {
    steps: { review: { state: 'running', session: { id: ROLE, pid: 1 } } },
    slices: { '32-09': { sessions: [{ id: 'older-one' }, { id: 'the-builder' }] } },
  });
  writeJsonAtomic(turbo(root, 'run', 'ahead-p33.json'), { v: 1, phase: '33', from: { sha: 'a'.repeat(40) }, state: 'failed', session: { id: 'the-slicer' } });
  const home = tmpDir('home');
  for (const [env, re] of [
    [{ TURBO_LANE: '1' }, /^refused: (?!this is)/],
    [{ TURBO_BUILD_LANE: '1' }, /^refused: (?!this is)/],
    [{ CLAUDE_CODE_SESSION_ID: ROLE }, /^refused: this is the session of the lane of phase 32: /],
    [{ CLAUDE_CODE_SESSION_ID: 'the-builder' }, /^refused: this is the session of the lane of phase 32: /],
    [{ CLAUDE_CODE_SESSION_ID: 'the-slicer' }, /^refused: this is the session of the lane of phase 33: /],
  ]) {
    for (const c of [...COMMANDS, ['report', 'send', 'x'], ['report', 'drop', 'x'], ['report', 'describe', 'x', '--summary', 'y']]) {
      const r = await run(root, c, { env: { CLAUDE_CONFIG_DIR: home, ...env } });
      assert.equal(r.code, 1, `${c.join(' ')} ${JSON.stringify(env)}: ${r.text}`);
      assert.match(r.text, re, `${c.join(' ')} ${JSON.stringify(env)}`);
    }
  }
  untouched(root);
  // the owner's own session, a plain terminal and the assistant do as before
  const owner = { env: { CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_SESSION_ID: '5e55a0e0-2222-4222-8222-222222222222' } };
  assert.match((await run(root, COMMANDS[0], owner)).text, /^answered 32-09-t2: Clerk/);
  assert.match((await run(root, COMMANDS[1], {})).text, /^reopened 32-09-t2: /);
  for (const c of COMMANDS.slice(2)) assert.doesNotMatch((await run(root, c, owner)).text, /a lane never|this is the session of|a lane's slot/, c.join(' '));
});

test('a lane\'s slot is no place for them, but for the sitting the owner holds there; the refusal names the main folder', async () => {
  const { control, slot } = fakeSlot({ record: { job: { kind: 'phase', phase: '32', state: 'active' } } });
  project(slot);
  for (const c of COMMANDS) {
    const r = await run(slot, c);
    assert.equal(r.code, 1, c.join(' '));
    assert.ok(r.text.includes(`the owner runs the command in the project's main folder, ${control})`), r.text);
  }
  untouched(slot);
  writeAttend(slot, '32', {});
  assert.match((await run(slot, COMMANDS[0])).text, /^answered 32-09-t2: Clerk/);
});

// v0.13.4: what changes how turbo works in the project looked at the marks in the environment alone
const SETTINGS = [['config', 'apply', 'full'], ['config', 'keep'], ['adopt'], ['lean', 'apply'], ['lean', 'off'], ['away'], ['away', '--set'], ['back'], ['lanes', 'setup']];
const cli = (args, { cwd, env = {} }) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: 60000, env: { ...process.env, TURBO_LANE: '', TURBO_BUILD_LANE: '', CLAUDE_CODE_SESSION_ID: '', CLAUDE_JOB_DIR: '', TURBO_CONTROL_ROOT: '', ...env } });
  return { code: r.status, text: r.stdout + r.stderr };
};
const REFUSED = /^refused: (?:.*(?:a lane never runs|is a lane slot)|this is the session of the lane)/m;
test('config, adopt, lean, away and lanes are refused to a build\'s session by either mark and by its own id, and in a lane\'s slot', () => {
  const root = agree(project());
  writeJsonAtomic(turbo(root, 'run', 'build-p32.json'), { steps: { review: { state: 'running', session: { id: ROLE, pid: 1 } } } });
  const { slot } = fakeSlot({ record: { job: { kind: 'phase', phase: '32', state: 'active' } } });
  agree(project(slot));
  for (const args of SETTINGS) {
    for (const env of [{ TURBO_LANE: '1' }, { TURBO_BUILD_LANE: '1' }, { CLAUDE_CODE_SESSION_ID: ROLE }]) {
      const r = cli(args, { cwd: root, env });
      assert.equal(r.code, 1, `${args.join(' ')} ${JSON.stringify(env)}: ${r.text}`);
      assert.match(r.text, env.CLAUDE_CODE_SESSION_ID ? /^refused: this is the session of the lane of phase 32: /m : REFUSED, `${args.join(' ')} ${JSON.stringify(env)}`);
    }
    const r = cli(args, { cwd: slot });
    assert.equal(r.code, 1, r.text);
    assert.match(r.text, REFUSED, `${args.join(' ')} in a slot`);
  }
  assert.equal(fs.existsSync(turbo(root, 'config.json')), false, 'nothing was written');
  // what only looks stays open to them
  for (const args of [['config', 'show'], ['lean', 'status']]) assert.doesNotMatch(cli(args, { cwd: root, env: { TURBO_LANE: '1' } }).text, /refused:/, args.join(' '));
});
test('config, adopt, lean, away and lanes: every way of the owner stays: a terminal, their own session, a folder below, --project from anywhere, a sitting in the slot', () => {
  const owner = { CLAUDE_CODE_SESSION_ID: '5e55a0e0-2222-4222-8222-222222222222', CLAUDECODE: '1' };
  // (a build of the project has run, and its beat is of now: the process table is asked too)
  const made = () => {
    const root = agree(project());
    writeJsonAtomic(turbo(root, 'run', 'build-p32.json'), { steps: { review: { state: 'running', session: { id: ROLE, pid: 1 } } } });
    const beat = new Date().toISOString();
    writeJsonAtomic(turbo(root, 'locks', 'build-run-p7.json'), { pid: 4, token: 't', startedAt: beat, beat });
    fs.mkdirSync(path.join(root, 'src', 'deep'), { recursive: true });
    return root;
  };
  for (const args of SETTINGS) assert.doesNotMatch(cli(args, { cwd: path.join(made(), 'src', 'deep'), env: owner }).text, REFUSED, args.join(' '));
  for (const way of [(root) => [[], { cwd: root }], (root) => [[], { cwd: root, env: owner }], (root) => [['--project', root], { cwd: tmpDir('elsewhere') }]]) {
    const root = made();
    const [more, o] = way(root);
    const r = cli(['away', '--set', ...more], o);
    assert.equal(r.code, 0, r.text);
    assert.ok(fs.existsSync(turbo(root, 'run', 'away.json')), r.text);
  }
  const { slot } = fakeSlot({ record: { job: { kind: 'phase', phase: '32', state: 'active' } } });
  agree(project(slot));
  writeAttend(slot, '32', {});
  assert.doesNotMatch(cli(['away'], { cwd: slot }).text, REFUSED);
});

test('with every mark cleared, a command that runs under the build\'s own process is refused; the process table is read only while a build of the project runs', async () => {
  const root = project();
  let looks = 0;
  const ancestors = () => { looks += 1; return [4242, process.pid]; };
  assert.match((await run(root, COMMANDS[0], { ancestors })).text, /^answered/);
  assert.equal(looks, 0);
  const beat = new Date().toISOString();
  writeJsonAtomic(turbo(root, 'locks', 'build-run-p7.json'), { pid: process.pid, token: 't', startedAt: beat, beat });
  assert.match((await run(root, COMMANDS[1], { ancestors })).text, /^refused: this is the session of the lane of phase 7: /);
  // the owner answers while that build runs
  assert.match((await run(root, COMMANDS[1], { ancestors: () => [4242] })).text, /^reopened/);
  assert.match((await run(root, COMMANDS[0], { ancestors: () => [] })).text, /^answered/);
  assert.equal(looks, 1);
});

test('the same on real processes: refused under the build, answered beside it', async () => {
  const root = project();
  const env = { ...process.env, CLAUDE_CONFIG_DIR: tmpDir('home'), TURBO_LANE: '', TURBO_BUILD_LANE: '', CLAUDE_CODE_SESSION_ID: '', CLAUDE_JOB_DIR: '', TURBO_CONTROL_ROOT: '' };
  const args = [CLI, 'answer', '--project', root, '32', '32-09-t2', '--option', '1', '--by', 'session'];
  // a stand-in for turbo-run build: it holds the phase's runner record and starts the command below a process of its own
  const build = path.join(root, 'build.mjs');
  fs.writeFileSync(build, `
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const at = new Date().toISOString();
fs.mkdirSync(${JSON.stringify(turbo(root, 'locks'))}, { recursive: true });
fs.writeFileSync(${JSON.stringify(turbo(root, 'locks', 'build-run-p7.json'))}, JSON.stringify({ pid: process.pid, token: 't', startedAt: at, beat: at }));
for (const a of [${JSON.stringify(JSON.stringify(args))}, ${JSON.stringify(JSON.stringify([CLI, 'away', '--set', '--project', root]))}]) {
  const r = spawnSync(process.execPath, ['-e', 'const r = require("node:child_process").spawnSync(process.execPath, JSON.parse(process.argv[1]), { encoding: "utf8", windowsHide: true }); process.stdout.write(r.stdout + r.stderr)', a], { encoding: 'utf8', windowsHide: true });
  process.stdout.write(r.stdout + r.stderr);
}
process.stdout.write('\\n--\\n');
setInterval(() => {}, 1000);
`);
  const child = spawn(process.execPath, [build], { cwd: root, env, windowsHide: true });
  try {
    let said = '';
    await new Promise((resolve, reject) => {
      child.stdout.on('data', (d) => { said += d; if (said.includes('\n--\n')) resolve(); });
      child.on('exit', () => reject(new Error(`the stand-in ended: ${said}`)));
    });
    assert.match(said, /^refused: this is the session of the lane of phase 7: /);
    assert.match(said, /^refused: this is the session of the lane of phase 7: away and back are the owner's commands$/m);
    assert.deepEqual(readAnswers(root, '32'), []);
    const beside = spawnSync(process.execPath, args, { cwd: root, env, encoding: 'utf8', windowsHide: true });
    assert.match(beside.stdout, /^answered 32-09-t2: Clerk/, beside.stderr);
  } finally {
    child.removeAllListeners('exit');
    child.kill('SIGKILL');
  }
});
