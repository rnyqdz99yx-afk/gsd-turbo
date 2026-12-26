import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir, tmpGitRepo } from './helpers/tmp.mjs';
import { SESSION, entry, usage, writeSession } from './helpers/transcripts.mjs';
import { fakeClaude } from './helpers/fake-claude.mjs';
import { runSession, resumeSession, buildHeadlessArgs } from '../lib/headless.mjs';
import { projectKey } from '../lib/transcripts.mjs';
import { pidAlive } from '../lib/merge-lock.mjs';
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
