import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { tmpDir, tmpGitRepo } from './helpers/tmp.mjs';
import { SESSION, entry, usage, writeSession } from './helpers/transcripts.mjs';
import { fakeClaude } from './helpers/fake-claude.mjs';
import { runSession, resumeSession, buildHeadlessArgs, endKept, killTree } from '../lib/headless.mjs';
import { projectKey } from '../lib/transcripts.mjs';
import { pidAlive } from '../lib/merge-lock.mjs';
import { holdSession, openJob } from '../lib/win-job.mjs';
import { setTimeout as sleep } from 'node:timers/promises';

const sumOf = (...list) => Object.fromEntries(Object.keys(list[0]).map((k) => [k, list.reduce((n, x) => n + x[k], 0)]));
const u = (i, c, r, o) => ({ input_tokens: i, cache_creation_input_tokens: c, cache_read_input_tokens: r, output_tokens: o });

// One fake claude per test: its own directory, repository and Claude home; a grandchild it left is ended afterwards.
function setup(t, behavior = {}) {
  const dir = tmpDir('hl');
  const cwd = tmpGitRepo();
  const f = fakeClaude(dir, behavior);
  const env = { ...process.env, CLAUDE_CONFIG_DIR: f.home };
  const deps = { bin: f.bin, pollMs: 100 };
  const S = path.join(dir, 'settings.json');
  const R = path.join(dir, 'role.md');
  fs.writeFileSync(S, '{}');
  fs.writeFileSync(R, 'role');
  t.after(() => {
    const pid = f.grandchildPid();
    try { if (pid) process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  });
  return { dir, cwd, f, env, deps, S, R };
}

test('runSession passes the flags, sends the prompt on stdin and returns the session', async (t) => {
  const { cwd, f, env, deps, S } = setup(t);
  const prompt = 'Сделай кусок 02\nстрока 2 — «ok»';
  const r = await runSession({ cwd, role: 'builder', prompt, effort: 'high', settingsFile: S, env }, deps);
  assert.deepEqual(f.calls()[0].argv, buildHeadlessArgs({ effort: 'high', settingsFile: S }));
  assert.equal(f.calls()[0].stdin, prompt);
  assert.deepEqual([r.sessionId, r.result, r.exitCode, r.isError, r.timedOut, r.stalled, r.role, r.ownerQuestion], [SESSION, 'done', 0, false, false, false, 'builder', null]);
  assert.deepEqual(r.usage, usage(20, 200, 2000));
  assert.equal(r.transcript, path.join(f.home, 'projects', projectKey(cwd), `${SESSION}.jsonl`));
  assert.ok(fs.existsSync(r.transcript) && r.wallMs >= 0);
  assert.equal(r.stderrTail, '');
});

test('runSession scrubs the calling session from the child env', async (t) => {
  const { cwd, f, env, deps } = setup(t);
  await runSession({ cwd, prompt: 'x', env: { ...env, CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'owner' } }, deps);
  assert.deepEqual(f.calls()[0].env, { CLAUDECODE: null, CLAUDE_CODE_SESSION_ID: null, CLAUDE_CONFIG_DIR: f.home });
});

test('runSession calls onStart once with the session id, the pid and the transcript', async (t) => {
  const { cwd, f, env, deps } = setup(t);
  const seen = [];
  const r = await runSession({ cwd, prompt: 'x', env, onStart: (s) => { seen.push(s); throw new Error('a caller bug is not the session\'s'); } }, deps);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].sessionId, SESSION);
  assert.ok(Number.isInteger(seen[0].pid));
  assert.equal(seen[0].transcript, path.join(f.home, 'projects', projectKey(cwd), `${SESSION}.jsonl`));
  assert.equal(r.result, 'done');
});

test('runSession returns the owner question of the final message', async (t) => {
  const { cwd, f, env, deps } = setup(t);
  f.set({ result: 'Slice blocked.\n## OWNER QUESTION\nQuestion: Which port?\nOptions:\n1. 8080 — free (recommended)\n2. 80 — needs admin' });
  const r = await runSession({ cwd, prompt: 'x', env }, deps);
  assert.equal(r.ownerQuestion.question, 'Which port?');
  assert.equal(r.ownerQuestion.options[0].recommended, true);
});

test('runSession: an is_error result or an exit without a result is an error, with the exit code', async (t) => {
  const { cwd, f, env, deps } = setup(t);
  f.set({ isError: true, exitCode: 1 });
  let r = await runSession({ cwd, prompt: 'x', env }, deps);
  assert.deepEqual([r.isError, r.exitCode], [true, 1]);
  f.set({ noResult: true, exitCode: 0 });
  r = await runSession({ cwd, prompt: 'x', env }, deps);
  assert.deepEqual([r.isError, r.exitCode, r.result], [true, 0, null]);
  assert.deepEqual(r.usage, u(11, 101, 1001, 6)); // msg_1's last usage + msg_2's
});

test('resumeSession runs the same flags plus --resume <id> with the answer on stdin', async (t) => {
  const { cwd, f, env, deps, S, R } = setup(t);
  const opts = { cwd, prompt: 'first', effort: 'high', agent: 'gsd-code-reviewer', settingsFile: S, appendSystemPromptFile: R, env };
  const r = await resumeSession(SESSION, 'Вариант 1', opts, deps);
  assert.deepEqual(f.calls()[0].argv, buildHeadlessArgs({ effort: 'high', agent: 'gsd-code-reviewer', settingsFile: S, appendSystemPromptFile: R, resume: SESSION }));
  assert.equal(f.calls()[0].stdin, 'Вариант 1');
  assert.equal(r.sessionId, SESSION);
  await assert.rejects(resumeSession('a b', 'x', opts, deps), /session id/);
  await assert.rejects(resumeSession(SESSION, '', opts, deps), /answer/);
  assert.equal(f.calls().length, 1);
});

test('paths with spaces reach claude as single arguments', async (t) => {
  const { dir, cwd, f, env, deps } = setup(t);
  const spaced = path.join(dir, 'with space');
  fs.mkdirSync(spaced);
  const S = path.join(spaced, 'settings file.json');
  const R = path.join(spaced, 'role prompt.md');
  fs.writeFileSync(S, '{}');
  fs.writeFileSync(R, 'role');
  await runSession({ cwd, prompt: 'x', settingsFile: S, appendSystemPromptFile: R, env }, deps);
  const argv = f.calls()[0].argv;
  assert.equal(argv[argv.indexOf('--settings') + 1], S);
  assert.equal(argv[argv.indexOf('--append-system-prompt-file') + 1], R);
});

test('a grandchild holding stdout does not hold the result', { timeout: 20000 }, async (t) => {
  const { cwd, f, env, deps } = setup(t);
  f.set({ grandchild: 'inherit' });
  const t0 = Date.now();
  const r = await runSession({ cwd, prompt: 'x', env }, { ...deps, closeGraceMs: 500 });
  assert.equal(r.exitCode, 0);
  assert.equal(r.result, 'done');
  assert.ok(Date.now() - t0 < 5000);
});

test('runSession rejects when claude cannot start or cwd is no directory', async (t) => {
  const { dir, cwd, env, deps } = setup(t);
  await assert.rejects(runSession({ cwd, prompt: 'x', env }, { bin: { cmd: path.join(dir, 'missing.exe'), prefix: [], shell: false } }), /failed to start/);
  await assert.rejects(runSession({ cwd: path.join(dir, 'nope'), prompt: 'x', env }, deps), /not a directory/);
  await assert.rejects(runSession({ cwd, prompt: '', env }, deps), /prompt/);
  await assert.rejects(runSession({ cwd, prompt: 'x', env }, { bin: { cmd: 'claude.cmd', prefix: [], shell: false, unsupported: 'claude is installed as an unrecognized .cmd shim' } }), /unrecognized/);
  for (const bad of [{ timeoutMin: 0 }, { stallMin: -1 }, { stallMin: 'x' }]) await assert.rejects(runSession({ cwd, prompt: 'x', env, ...bad }, deps), /timeoutMin and stallMin/);
});

// Task 5: the watch
const gone = async (pid) => {
  for (let i = 0; i < 50; i++) {
    if (!pidAlive(pid)) return true;
    await sleep(100);
  }
  return false;
};

test('a silent session is stalled after stallMin and its whole tree is killed', { timeout: 20000 }, async (t) => {
  const { cwd, f, env, deps } = setup(t, { hang: true, grandchild: 'ignore' });
  const r = await runSession({ cwd, prompt: 'x', env, stallMin: 0.02, timeoutMin: 5 }, deps);
  assert.deepEqual([r.stalled, r.timedOut, r.sessionId, r.ownerQuestion, r.isError], [true, false, SESSION, null, true]);
  assert.equal(r.waiting, 'nothing: no tool call in flight and no background command running');
  assert.ok(r.wallMs < 10000);
  assert.ok(f.grandchildPid());
  assert.ok(await gone(f.grandchildPid()), 'the grandchild survived the stall kill');
});

test('a session past timeoutMin is timedOut even while it keeps talking', { timeout: 20000 }, async (t) => {
  const { cwd, f, env, deps } = setup(t, { chatter: true, grandchild: 'ignore' });
  const r = await runSession({ cwd, prompt: 'x', env, stallMin: 1, timeoutMin: 0.03 }, deps);
  assert.deepEqual([r.timedOut, r.stalled], [true, false]);
  assert.equal(r.waiting, null, '#47: a session that worked until its time limit waited for nothing');
  assert.ok(await gone(f.grandchildPid()), 'the grandchild survived the timeout kill');
});

// A reader of the live runs, 2026-12-24: at the first look after a night's sleep of the computer every session at work was
// hours silent and hours over its time by the clock; each was killed and counted as a failed try.
test('a machine that slept between two looks: the session is neither timed out nor stalled by it; silence after the waking counts', { timeout: 30000 }, async (t) => {
  const real = Date.now;
  let shift = 0;
  t.after(() => { Date.now = real; });
  const lid = (ms) => setTimeout(() => { shift += ms; }, 700);
  Date.now = () => real() + shift;
  const a = setup(t, { transcriptTicks: 16, tickMs: 150 });
  lid(8 * 3600000);
  const r = await runSession({ cwd: a.cwd, prompt: 'x', env: a.env }, a.deps);
  assert.deepEqual([r.timedOut, r.stalled, r.result], [false, false, 'done']);
  const b = setup(t, { hang: true });
  lid(8 * 3600000);
  const s = await runSession({ cwd: b.cwd, prompt: 'x', env: b.env, stallMin: 0.03, timeoutMin: 120 }, b.deps);
  assert.deepEqual([s.timedOut, s.stalled], [false, true]);
});

test('transcript writes keep a session alive without stream events (its own and a subagent\'s)', { timeout: 30000 }, async (t) => {
  const { cwd, f, env, deps } = setup(t);
  for (const tickSubagent of [false, true]) {
    f.set({ transcriptTicks: 16, tickMs: 150, tickSubagent });
    const r = await runSession({ cwd, prompt: 'x', env, stallMin: 0.02, timeoutMin: 5 }, deps);
    assert.deepEqual([r.stalled, r.result], [false, 'done'], `tickSubagent ${tickSubagent}`);
  }
});

test('a transcript written after init under another directory name still counts as activity', { timeout: 20000 }, async (t) => {
  const { cwd, f, env, deps } = setup(t, { transcriptKey: 'C--elsewhere', transcriptLateMs: 200, transcriptTicks: 16, tickMs: 150 });
  const r = await runSession({ cwd, prompt: 'x', env, stallMin: 0.02, timeoutMin: 5 }, deps);
  assert.deepEqual([r.stalled, r.result], [false, 'done']);
  assert.equal(r.transcript, path.join(f.home, 'projects', 'C--elsewhere', `${SESSION}.jsonl`));
});

test('a session the tree kill misses is killed alone and finished after killGraceMs, a grandchild on its stdout or not', { timeout: 20000 }, async (t) => {
  const { cwd, env, deps } = setup(t, { hang: true, grandchild: 'inherit' });
  const seen = [];
  const r = await runSession({ cwd, prompt: 'x', env, stallMin: 0.01 }, { ...deps, killGraceMs: 300, kill: (pid) => seen.push(pid) });
  assert.equal(r.stalled, true);
  assert.equal(seen.length, 1);
  assert.ok(await gone(seen[0]), 'claude survived child.kill');
});

// #47 (live run: a builder started a browser download in the background, waited for it in silence and was ended as
// stalled, twice): silence is no stall while a background command of the session has not ended
const BG = { command: 'npx playwright install chromium', taskId: 'b1x2y3z4w' };

test('a session silent while its background command runs is not stalled; it ends when the notification comes', { timeout: 20000 }, async (t) => {
  const { cwd, env, deps } = setup(t, { background: { ...BG, notifyMs: 3000 } });
  const r = await runSession({ cwd, prompt: 'x', env, stallMin: 0.01, timeoutMin: 5 }, deps);
  assert.deepEqual([r.stalled, r.timedOut, r.result, r.waiting], [false, false, 'done', null]);
  assert.ok(r.wallMs >= 2500, `ended after ${r.wallMs} ms, before the notification`);
});

test('a background command that never ends: the time limit stays the cap, and the stop names the command', { timeout: 20000 }, async (t) => {
  const { cwd, env, deps } = setup(t, { background: BG });
  const r = await runSession({ cwd, prompt: 'x', env, stallMin: 0.01, timeoutMin: 0.05 }, deps);
  assert.deepEqual([r.stalled, r.timedOut], [false, true]);
  assert.equal(r.waiting, 'a background command still running: npx playwright install chromium (task b1x2y3z4w)');
});

test('a resumed session: a background command an earlier run left without a notification does not hold off the stall', { timeout: 20000 }, async (t) => {
  const { cwd, f, env, deps } = setup(t, { hang: true });
  const dir = path.join(f.home, 'projects', projectKey(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const ts = '2026-12-01T10:00:00.000Z';
  writeSession(dir, SESSION, [
    entry.assistant({ ts, id: 'msg_bg', tool: { id: 'toolu_bg', name: 'Bash', input: { command: BG.command, run_in_background: true } } }),
    { ...entry.toolResult('toolu_bg', `Command running in background with ID: ${BG.taskId}`, ts), toolUseResult: { backgroundTaskId: BG.taskId } },
  ]);
  const r = await resumeSession(SESSION, 'Вариант 1', { cwd, env, stallMin: 0.01, timeoutMin: 5 }, deps);
  assert.deepEqual([r.stalled, r.timedOut], [true, false]);
  assert.equal(r.waiting, 'nothing: no tool call in flight and no background command running');
});

// v0.13.2: a background command that ends after the session's question gives it one more turn, whose remark («the command
// ended, nothing changes») is the run's result: the question was lost, and the builder was told to finish without its answer.
test('runSession keeps the owner question when a notice gave the session one more turn after it; work done after it takes it back', async (t) => {
  const { cwd, f, env, deps } = setup(t);
  const asked = 'Slice blocked.\n## OWNER QUESTION\nQuestion: Which port?\nOptions:\n1. 8080 — free (recommended)\n2. 80 — needs admin';
  const one = usage(1, 1, 1);
  f.set({ turns: [{ result: asked, usage: one }], result: 'The background command ended; nothing changes.' });
  let r = await runSession({ cwd, prompt: 'x', env }, deps);
  assert.equal(r.ownerQuestion?.question, 'Which port?');
  assert.equal(r.result, 'The background command ended; nothing changes.');
  // the latest question stands
  f.set({ turns: [{ result: asked, usage: one }, { result: asked.replace('Which port?', 'Which host?'), usage: one }] });
  r = await runSession({ cwd, prompt: 'x', env }, deps);
  assert.equal(r.ownerQuestion?.question, 'Which host?');
  // it went on by itself after the question: no question any more
  f.set({ turns: [{ result: asked, usage: one }, { result: 'Took 8080.', usage: one, tool: true }], result: 'Done.' });
  r = await runSession({ cwd, prompt: 'x', env }, deps);
  assert.equal(r.ownerQuestion, null);
});

// v0.13.2: a reviewer of 13,520 output tokens was recorded with the 141 of its last turn, and a helper's calls with none
test('runSession counts the tokens of every turn and of the session\'s helpers, those of this run only', async (t) => {
  const { cwd, f, env, deps } = setup(t);
  f.set({ turns: [{ result: 'the review', usage: usage(5, 50, 500) }], helper: [['msg_h1', usage(1, 0, 3)], ['msg_h1', usage(1, 0, 3)], ['msg_h2', usage(2, 0, 4)]] });
  const r = await runSession({ cwd, prompt: 'x', env }, deps);
  assert.deepEqual(r.usage, sumOf(usage(20, 200, 2000), usage(5, 50, 500), usage(1, 0, 3), usage(2, 0, 4)));
  // the same session goes on: the helper's calls of the run before are not counted again
  f.set({ turns: [], helper: [['msg_h3', usage(7, 0, 0)]] });
  const again = await resumeSession(SESSION, 'go on', { cwd, env }, deps);
  assert.deepEqual(again.usage, sumOf(usage(20, 200, 2000), usage(7, 0, 0)));
});

// v0.13.2: the entry Claude Code writes for a usage stop carries the reset as a number (quotaLimits.resetsAt, 2.1.332 on),
// which no wording of the sentence can hide
test('runSession takes the reset of a usage stop from Claude Code\'s own entry in the transcript, never from an older run\'s', async (t) => {
  const { cwd, f, env, deps } = setup(t);
  const resetsAt = Math.floor(Date.now() / 1000) + 3 * 86400;
  const own = { error: 'rate_limit', quotaLimits: { status: 'rejected', resetsAt, rateLimitType: 'seven_day' } };
  f.set({ isError: true, exitCode: 1, result: "You've hit your weekly limit · resets in a while", own });
  let r = await runSession({ cwd, prompt: 'x', env }, deps);
  assert.deepEqual(r.accountStop, { kind: 'usage', limit: 'weekly', resets: 'in a while', resetsAt: resetsAt * 1000 });
  // the same session again: its transcript still ends on the entry of the run before
  f.set({ own: null });
  r = await resumeSession(SESSION, 'go on', { cwd, env }, deps);
  assert.deepEqual(r.accountStop, { kind: 'usage', limit: 'weekly', resets: 'in a while' });
  // a number that is no reset of this stop is not taken
  f.set({ own: { ...own, quotaLimits: { status: 'rejected', resetsAt: 12 } } });
  r = await runSession({ cwd, prompt: 'x', env }, deps);
  assert.equal(r.accountStop.resetsAt, undefined);
});

test('runSession names an account stop of a failed run (usage limit, expired login); a plain fault has none', async (t) => {
  const { cwd, f, env, deps } = setup(t);
  f.set({ isError: true, exitCode: 1, result: "You've hit your 5-hour limit · resets 1:20am (Asia/Bangkok)" });
  let r = await runSession({ cwd, prompt: 'x', env }, deps);
  assert.deepEqual(r.accountStop, { kind: 'usage', limit: '5-hour', resets: '1:20am (Asia/Bangkok)' });
  f.set({ isError: true, exitCode: 1, result: 'Error: something broke' });
  r = await runSession({ cwd, prompt: 'x', env }, deps);
  assert.equal(r.accountStop, null);
  f.set({ result: "Done. Note: you've hit your limit of three retries." });
  r = await runSession({ cwd, prompt: 'x', env }, deps);
  assert.equal(r.accountStop, null, 'a successful run is never an account stop');
});

// #68: the stop is the session's own API error, from the entry Claude Code wrote itself or its result event, never what the
// session or a test said last
test('runSession names an API it could not reach, by the session\'s own API error only; any API error is kept for the card', async (t) => {
  const { cwd, f, env, deps } = setup(t);
  const REACH = "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)";
  const NET = { kind: 'network', limit: null, resets: null, error: REACH };
  f.set({ isError: true, exitCode: 1, result: REACH, own: { error: 'server_error' } });
  let r = await runSession({ cwd, prompt: 'x', env }, deps);
  assert.deepEqual([r.accountStop, r.apiError], [NET, REACH]);
  // without that entry the result of the failed run says it; a login the session spoke of before is not what ended it
  f.set({ own: null, texts: ['The hub said: Failed to authenticate, run /login.'] });
  r = await runSession({ cwd, prompt: 'x', env }, deps);
  assert.deepEqual([r.accountStop, r.apiError], [NET, REACH]);
  // the session's last words quote it, or a test's connection to this machine: a fault as any other
  f.set({ texts: [REACH, 'API Error: Unable to connect to API (ECONNREFUSED)'], result: 'Error: connect ECONNREFUSED 127.0.0.1:5432' });
  r = await runSession({ cwd, prompt: 'x', env }, deps);
  assert.deepEqual([r.accountStop, r.apiError], [null, null]);
  // another API error is no stop, and its words are kept
  f.set({ texts: null, result: 'API Error: 529 Overloaded\nmore' });
  r = await runSession({ cwd, prompt: 'x', env }, deps);
  assert.deepEqual([r.accountStop, r.apiError], [null, 'API Error: 529 Overloaded']);
  // a finished answer that speaks of it is an answer
  f.set({ isError: false, exitCode: 0, result: REACH });
  r = await runSession({ cwd, prompt: 'x', env }, deps);
  assert.deepEqual([r.accountStop, r.apiError], [null, null]);
});

// #69: Claude Code's shells are Git Bash on Windows, which starts a program through a copy of itself that is gone a moment later: no
// parent pid leads from the session to the test run it left in the background. The stand-in: a process that starts one and ends.
const windowsOnly = process.platform === 'win32' ? false : 'a Windows job object';
function leaver(t) {
  const { dir, cwd, env } = setup(t);
  const put = (name, text) => fs.writeFileSync(path.join(dir, name), text);
  const pid = (name) => {
    try {
      return Number(fs.readFileSync(path.join(dir, name + '.pid'), 'utf8'));
    } catch {
      return 0;
    }
  };
  put('left.cjs', "require('fs').writeFileSync(__dirname + '/left.pid', String(process.pid));\nsetInterval(() => {}, 1000);\n");
  put('shell.cjs', "require('child_process').spawn(process.execPath, [__dirname + '/left.cjs'], { stdio: 'ignore', detached: true, windowsHide: true }).unref();\n");
  // it speaks once the shell is gone and what it started is there; then the end the test asks for
  put('claude.cjs', `const fs = require('fs');
const out = (e) => console.log(JSON.stringify(e));
fs.writeFileSync(__dirname + '/claude.pid', String(process.pid));
require('child_process').spawn(process.execPath, [__dirname + '/shell.cjs'], { stdio: 'ignore', windowsHide: true }).on('exit', () => {
  const look = setInterval(() => {
    if (!fs.existsSync(__dirname + '/left.pid')) return;
    clearInterval(look);
    out({ type: 'system', subtype: 'init', session_id: '${SESSION}' });
    if (process.argv[2] !== 'works') {
      const limit = { limit: "You've hit your 5-hour limit \\u00b7 resets 1:20am (UTC)", login: 'Failed to authenticate: this login reached its time limit' }[process.argv[2]];
      out({ type: 'result', subtype: 'success', is_error: Boolean(limit), result: limit || 'done', session_id: '${SESSION}', usage: {} });
      process.exit(limit ? 1 : 0);
    }
    setInterval(() => out({ type: 'assistant', session_id: '${SESSION}', message: { id: 'm', usage: {} } }), 100);
  }, 20);
});
`);
  t.after(() => {
    for (const n of ['left', 'claude']) if (pid(n) && pidAlive(pid(n))) process.kill(pid(n), 'SIGKILL');
  });
  const run = (how, opts = {}, deps = {}) => runSession({ cwd, prompt: 'x', env, ...opts }, { bin: { cmd: process.execPath, prefix: [path.join(dir, 'claude.cjs'), how], shell: false }, pollMs: 100, ...deps });
  return { dir, pid, run };
}

test('#69 a session turbo ends at its time limit takes along what it left in the background, though no parent pid leads there; its pid is its own', { skip: windowsOnly, timeout: 60000 }, async (t) => {
  const a = leaver(t);
  const seen = [];
  const r = await a.run('works', { timeoutMin: 0.05, onStart: (s) => seen.push(s.pid) });
  assert.deepEqual([r.timedOut, r.result, r.left], [true, null, []]);
  assert.deepEqual(seen, [a.pid('claude')], 'the pid a restarted build looks for is the session\'s');
  assert.equal(pidAlive(a.pid('left')), false, 'gone when the session is over, not some time later');
});

test('#69 a session somebody else ends leaves nothing either; one that ends by itself leaves what it started, as ever', { skip: windowsOnly, timeout: 60000 }, async (t) => {
  const a = leaver(t);
  const r = await a.run('works', { onStart: ({ pid }) => process.kill(pid, 'SIGKILL') });
  assert.deepEqual([r.timedOut, r.stalled, r.isError, pidAlive(a.pid('left'))], [false, false, true, false]);
  const b = leaver(t);
  const done = await b.run('ends');
  assert.deepEqual([done.result, done.exitCode, done.isError], ['done', 0, false]);
  await sleep(500);
  assert.equal(pidAlive(b.pid('left')), true);
});

test('#69 a build that is ended (a second stop, or a crash) leaves nothing of its sessions', { skip: windowsOnly, timeout: 60000 }, async (t) => {
  const a = leaver(t);
  const src = `import { runSession } from ${JSON.stringify(new URL('../lib/headless.mjs', import.meta.url).href)};
import fs from 'node:fs';
await runSession({ cwd: ${JSON.stringify(a.dir)}, prompt: 'x', env: { ...process.env, CLAUDE_CONFIG_DIR: ${JSON.stringify(path.join(a.dir, 'claude-home'))} }, onStart: () => fs.writeFileSync(${JSON.stringify(path.join(a.dir, 'on'))}, '') }, { bin: { cmd: process.execPath, prefix: [${JSON.stringify(path.join(a.dir, 'claude.cjs'))}, 'works'] }, pollMs: 100 });\n`;
  fs.writeFileSync(path.join(a.dir, 'build.mjs'), src);
  for (const end of [(pid) => killTree(pid), (pid) => process.kill(pid, 'SIGKILL')]) {
    for (const n of ['on', 'left.pid', 'claude.pid']) fs.rmSync(path.join(a.dir, n), { force: true });
    const build = spawn(process.execPath, [path.join(a.dir, 'build.mjs')], { stdio: 'ignore', windowsHide: true });
    t.after(() => build.kill());
    for (let i = 0; i < 200 && !fs.existsSync(path.join(a.dir, 'on')); i++) await sleep(100);
    const pids = [a.pid('left'), a.pid('claude')];
    assert.ok(pids.every((p) => p && pidAlive(p)));
    end(build.pid);
    for (const p of pids) assert.ok(await gone(p));
  }
});

test('#69 a session that stops for a usage limit keeps what it left running; ended when it goes on, that goes too', { skip: windowsOnly, timeout: 60000 }, async (t) => {
  const a = leaver(t);
  const first = await a.run('limit');
  assert.equal(first.accountStop?.kind, 'usage');
  const left = a.pid('left');
  assert.equal(pidAlive(left), true, 'it may be done when the session goes on');
  for (const n of ['left', 'claude']) fs.rmSync(path.join(a.dir, n + '.pid'));
  const r = await a.run('works', { resume: SESSION, timeoutMin: 0.05 });
  assert.deepEqual([r.timedOut, r.left, pidAlive(a.pid('left')), pidAlive(left)], [true, [], false, false]);
  // its PowerShell is ended in the hours of the wait: the session goes on with a new one, and so does the rest of the build
  const b = leaver(t);
  const note = path.join(b.dir, 'no-job');
  const holders = [];
  const hold = (cmd, args, opts, o) => holdSession(cmd, args, opts, { ...o, note, open: (x) => openJob({ ...x, spawn: (...y) => (holders[holders.push(spawn(...y)) - 1]) }) });
  await b.run('limit', {}, { hold });
  holders[0].kill();
  assert.ok(await gone(b.pid('left')));
  for (const n of ['left', 'claude']) fs.rmSync(path.join(b.dir, n + '.pid'));
  const on = await b.run('works', { resume: SESSION, timeoutMin: 0.05 }, { hold });
  assert.deepEqual([on.timedOut, pidAlive(b.pid('left')), holders.length, fs.existsSync(note)], [true, false, 2, false]);
  // a session that waits and is not wanted any more; and one whose login expired, after which a new one begins
  const c = leaver(t);
  await c.run('limit');
  await endKept(SESSION);
  assert.equal(pidAlive(c.pid('left')), false);
  const d = leaver(t);
  assert.equal((await d.run('login')).accountStop?.kind, 'auth');
  assert.equal(pidAlive(d.pid('left')), false);
});

// The read of 0.13.8 before its release: such a session never ended, its time limit included
test('#69 a program that cannot be started, or that is ended before it has begun, is an error at once', { skip: windowsOnly, timeout: 60000 }, async (t) => {
  const a = leaver(t);
  const half = path.join(a.dir, 'half.exe');
  fs.writeFileSync(half, '');
  await assert.rejects(a.run('works', {}, { bin: { cmd: half, prefix: [], shell: false } }), /failed to start: EFTYPE/);
  // (0.13.10) the program is there and did not begin: it starts once more, by itself. times: how many starts are ended so
  const early = (b, end, times) => {
    const starts = [];
    const hold = (cmd, args, opts, more) => {
      let holder;
      starts.push(more.kept);
      return holdSession(cmd, args, opts, {
        ...more,
        note: path.join(b.dir, 'early'),
        open: (o) => openJob({ ...o, spawn: (...x) => (holder = spawn(...x)) }),
        spawn: (...x) => {
          const relay = spawn(...x);
          const send = relay.send.bind(relay);
          if (starts.length <= times) relay.send = () => (end === 'relay' ? relay.kill() : holder.kill()) && send({ cmd: 'x' }, () => {});
          return relay;
        },
      });
    };
    return { starts, hold };
  };
  for (const end of ['relay', 'holder']) {
    const b = leaver(t);
    const once = early(b, end, 1);
    const told = [];
    const r = await b.run('ends', { onStart: (s) => told.push(s.pid) }, { hold: once.hold });
    assert.deepEqual([r.result, r.exitCode, r.isError, once.starts.length, told], ['done', 0, false, 2, [b.pid('claude')]], end);
  }
  // never without an end: ended so again, it is the error it was
  const c = leaver(t);
  const always = early(c, 'relay', Infinity);
  await assert.rejects(c.run('works', {}, { hold: always.hold }), /failed to start: it was ended before it had begun/);
  assert.deepEqual([always.starts.length, c.pid('claude')], [2, 0]);
});

// (0.13.10) a second start beside a first one that lives would be two sessions in one folder
test('a session lost before its first word starts again once, and only when nothing of its first start is left', { timeout: 60000 }, async () => {
  const dir = tmpDir('again');
  // pid: the program had begun, and had said nothing or (word) its first line
  const run = (left, { pid = 0, lost = true, word = '', code = 1 } = {}) => {
    const seen = [];
    const hold = async () => {
      const held = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), release: async (whole) => { seen.push(`release ${whole}`); await sleep(50); seen.push('released'); return left; } });
      seen.push('start');
      setTimeout(() => {
        if (pid) Object.assign(held, { pid }).emit('spawn');
        held.stdout.write(word);
        setTimeout(() => {
          held.lost = lost;
          if (!pid) return held.emit('error', new Error('it was ended before it had begun'));
          held.emit('exit', code);
          return held.emit('close');
        }, 30);
      }, 10);
      return held;
    };
    return { seen, done: runSession({ cwd: dir, prompt: 'x', env: { ...process.env, CLAUDE_CONFIG_DIR: dir } }, { bin: { cmd: process.execPath, prefix: [], shell: false }, hold }) };
  };
  const once = ['start', 'release true', 'released'];
  const never = /failed to start: it was ended before it had begun/;
  const alive = run(['4711 claude']);
  await assert.rejects(alive.done, never);
  assert.deepEqual(alive.seen, once);
  const gone = run([]);
  await assert.rejects(gone.done, never);
  assert.deepEqual(gone.seen.slice(0, 4), [...once, 'start'], 'the first is over before the second begins');
  assert.equal(gone.seen.filter((x) => x === 'start').length, 2);
  // the program had its pid already, and had not said a word
  const begun = run([], { pid: 4711 });
  assert.deepEqual([(await begun.done).exitCode, begun.seen], [1, [...once, ...once]]);
  const stays = run(['4711 claude'], { pid: 4711 });
  assert.deepEqual([(await stays.done).left, stays.seen], [['4711 claude'], once]);
  // one that had begun its work, and one that ended by itself, are what they were: a failed try
  const worked = run([], { pid: 4711, word: `${JSON.stringify({ type: 'system', subtype: 'init', session_id: SESSION })}\n` });
  assert.deepEqual([(await worked.done).sessionId, worked.seen], [SESSION, once]);
  const own = run([], { pid: 4711, lost: false });
  assert.deepEqual([(await own.done).exitCode, own.seen], [1, once]);
  // the machine goes down: a start into that ends in another way, and the build counts no try for this one (endedByShutdown)
  const down = run([], { pid: 4711, code: 0xC000013A });
  assert.deepEqual([(await down.done).exitCode, down.seen], [0xC000013A, once]);
});

test('#69 the exit code of a session is its own: with a busy build, and when a shutdown takes its holder first', { skip: windowsOnly, timeout: 60000 }, async (t) => {
  const a = leaver(t);
  const h = await holdSession(process.execPath, ['-e', 'process.exit(3)'], { cwd: a.dir, env: process.env });
  const code = new Promise((resolve) => { h.on('exit', resolve); });
  h.on('spawn', () => { for (const until = Date.now() + 600; Date.now() < until;); });
  assert.equal(await code, 3);
  await h.release(true);
  // Windows ends every process with this code when it goes down; the session's is then the one of its job, 0
  let holder;
  const down = (cmd, args) => (holder = spawn(cmd, [...args.slice(0, -1), args.at(-1).replace('$what, $id =', "if ($line -eq 'down') { [Environment]::Exit(-1073741510) }\n$what, $id =")], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true }));
  const hold = (cmd, args, opts) => holdSession(cmd, args, opts, { note: path.join(a.dir, 'down'), open: (o) => openJob({ ...o, spawn: down }) });
  const r = await a.run('works', { onStart: () => holder.stdin.write('down\n') }, { hold });
  assert.deepEqual([r.exitCode, r.isError], [0xC000013A, true]);
});

test('#69 what held a session together is ended under it: no session that ended well, and the next one goes without', { skip: windowsOnly, timeout: 60000 }, async (t) => {
  const a = leaver(t);
  const note = path.join(a.dir, 'no-job');
  let holder;
  const hold = (cmd, args, opts) => holdSession(cmd, args, opts, { note, open: (o) => openJob({ ...o, spawn: (...x) => (holder = spawn(...x)) }) });
  const r = await a.run('works', { onStart: () => holder.kill() }, { hold });
  assert.deepEqual([r.exitCode, r.isError, r.result, r.timedOut], [1, true, null, false]);
  assert.ok(await gone(a.pid('left')));
  assert.equal(fs.readFileSync(note, 'utf8'), 'gone');
  assert.equal(await hold(process.execPath, [], {}), null);
  // no PowerShell at all: null, and no note, for that costs no time
  const none = path.join(a.dir, 'none');
  assert.equal(await holdSession(process.execPath, [], {}, { note: none, open: (o) => openJob({ ...o, spawn: (c, ...x) => spawn('no-such-program.exe', ...x) }) }), null);
  assert.equal(fs.existsSync(none), false);
});
