import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { tmpDir, tmpGitRepo } from './helpers/tmp.mjs';
import { SESSION, entry } from './helpers/transcripts.mjs';
import { accountStop, apiAnswers, networkStop, networkWait, LIMIT_MAX_WAITS, limitWait, resetTime, LIMIT_BLIND_MAX_WAITS, waitingOf, buildHeadlessArgs, headlessEnv, sessionSettings, removeSessionSettings, killTree, parseStreamLine, newStreamState, foldEvent, usageOf, messagesOf, transcriptPath, parseOwnerQuestion, OWNER_CONTEXT_MAX, OWNER_OPTIONS_MAX } from '../lib/headless.mjs';
import { projectKey } from '../lib/transcripts.mjs';
import { BROWSER_MATCHER, decodeGuardArg, GUARD_MATCHER } from '../lib/lane-guard.mjs';
import { pidAlive } from '../lib/merge-lock.mjs';

test('buildHeadlessArgs: the exact flag order', () => {
  assert.deepEqual(buildHeadlessArgs({ effort: 'high', settingsFile: 'S', agent: 'gsd-code-reviewer', appendSystemPromptFile: 'R' }),
    ['-p', '--output-format', 'stream-json', '--verbose', '--model', 'opus', '--effort', 'high', '--permission-mode', 'bypassPermissions',
      '--settings', 'S', '--disallowedTools', 'AskUserQuestion', '--agent', 'gsd-code-reviewer', '--append-system-prompt-file', 'R']);
});

test('buildHeadlessArgs: optional flags are left out; resume comes last', () => {
  assert.deepEqual(buildHeadlessArgs({}), ['-p', '--output-format', 'stream-json', '--verbose', '--model', 'opus', '--permission-mode', 'bypassPermissions', '--disallowedTools', 'AskUserQuestion']);
  assert.deepEqual(buildHeadlessArgs({ resume: SESSION }).slice(-2), ['--resume', SESSION]);
});

test('buildHeadlessArgs: refuses a bad effort, agent or resume id', () => {
  assert.throws(() => buildHeadlessArgs({ effort: 'ultra' }), /effort/);
  assert.throws(() => buildHeadlessArgs({ agent: '../x' }), /agent/);
  assert.throws(() => buildHeadlessArgs({ resume: 'a b' }), /session id/);
});

test('headlessEnv drops the calling session and keeps the config dir', () => {
  const env = { PATH: 'p', CLAUDE_CONFIG_DIR: 'h', claudecode: '1', CLAUDE_CODE_SESSION_ID: 's', CLAUDE_JOB_DIR: 'j', CLAUDE_CODE_MESSAGING_SOCKET: 'm', CLAUDE_EFFORT: 'max', CLAUDE_CODE_USE_POWERSHELL_TOOL: '1' };
  assert.deepEqual(headlessEnv(env), { PATH: 'p', CLAUDE_CONFIG_DIR: 'h', CLAUDE_CODE_USE_POWERSHELL_TOOL: '1' });
});

test('sessionSettings writes the lane settings with the worktree as an allowed root, outside the session temp dir', (t) => {
  const prev = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = tmpDir('home');
  t.after(() => {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prev;
  });
  const root = tmpGitRepo();
  const worktree = tmpDir('wt');
  const { settingsFile, tmpDir: dir } = sessionSettings({ root, key: '3-s02', cwd: worktree, controlRoot: root });
  const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  assert.equal(path.dirname(settingsFile), path.dirname(dir)); // in laneTmpBase(root), not inside the temp dir
  assert.equal(path.basename(dir), 'p3-s02');
  assert.ok(fs.statSync(dir).isDirectory());
  assert.deepEqual([s.env.TURBO_LANE, s.env.TMP], ['1', dir]);
  assert.equal(s.hooks.PreToolUse[0].matcher, GUARD_MATCHER);
  const arg = s.hooks.PreToolUse[0].hooks[0].command.split(' ').at(-1);
  assert.deepEqual(decodeGuardArg(arg).roots, [path.resolve(worktree), dir, path.join(root, '.planning', 'turbo')]);
  // v0.10.2: without the write guard the session still gets the browser guard
  assert.deepEqual(JSON.parse(fs.readFileSync(sessionSettings({ root, key: '3-s03', cwd: worktree, guard: false }).settingsFile, 'utf8')).hooks.PreToolUse.map((e) => e.matcher), [BROWSER_MATCHER]);
  assert.throws(() => sessionSettings({ root, key: '../x', cwd: worktree }), /key/);
  // a lane's key would empty a running lane's temp directory
  for (const key of ['3', '3.1', '12A', 'prep-3', 'annotate']) assert.throws(() => sessionSettings({ root, key, cwd: worktree }), /lane's/);
  removeSessionSettings({ root, key: '3-s02' });
  assert.deepEqual([fs.existsSync(settingsFile), fs.existsSync(dir)], [false, false]);
  removeSessionSettings({ root, key: '3-s02' }); // nothing left: no error
});

test('killTree ends a process and its child', { timeout: 20000 }, async (t) => {
  const grand = 'setInterval(() => {}, 1000)';
  // the child detached off Windows: Claude Code starts its shell commands in a process group of their own
  const parentCode = `const c = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grand)}], { stdio: 'ignore', detached: process.platform !== 'win32' }); console.log(c.pid); setInterval(() => {}, 1000);`;
  const parent = spawn(process.execPath, ['-e', parentCode], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, detached: process.platform !== 'win32' });
  let childPid = null;
  t.after(() => {
    for (const pid of [parent.pid, childPid]) {
      try { if (pid) process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    }
  });
  childPid = await new Promise((resolve, reject) => {
    let out = '';
    parent.stdout.on('data', (d) => {
      out += d;
      const m = /(\d+)\r?\n/.exec(out);
      if (m) resolve(Number(m[1]));
    });
    parent.on('exit', () => reject(new Error('the parent exited before printing its child')));
  });
  assert.ok(pidAlive(childPid));
  killTree(parent.pid);
  let gone = false;
  for (let i = 0; i < 50 && !gone; i++) {
    gone = !pidAlive(parent.pid) && !pidAlive(childPid);
    if (!gone) await sleep(100);
  }
  assert.equal(gone, true, `parent ${parent.pid} or child ${childPid} survived`);
});

test('killTree never throws', () => {
  killTree(2147483644);
  killTree(2147483644, { platform: 'win32', exec: () => { throw new Error('taskkill failed'); } });
  killTree(2147483644, { platform: 'linux', exec: () => { throw new Error('no ps'); } });
  killTree(2147483644, { platform: 'linux', exec: () => 'garbage\n  2147483645 2147483644\n' });
});

// Task 2: stream-json, in the shapes the live probe printed (Claude Code 2.1.302)
const u = (i, c, r, o) => ({ input_tokens: i, cache_creation_input_tokens: c, cache_read_input_tokens: r, output_tokens: o });
const HOOK = { type: 'system', subtype: 'hook_started', hook_name: 'SessionStart:startup' };
const INIT = { type: 'system', subtype: 'init', session_id: SESSION, model: 'claude-opus-5-5', tools: ['Read'], permissionMode: 'bypassPermissions' };
const A = (id, us) => ({ type: 'assistant', session_id: SESSION, parent_tool_use_id: null, message: { id, usage: us } });
const RESULT = { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: SESSION, usage: u(20, 200, 2000, 50) };
const fold = (...evs) => evs.reduce(foldEvent, newStreamState());

test('parseStreamLine: only a JSON object is an event', () => {
  for (const l of ['', 'not json', '[1]', 'null', '"s"']) assert.equal(parseStreamLine(l), null);
  assert.deepEqual(parseStreamLine('{"type":"x"}\r'), { type: 'x' });
});

test('foldEvent: init names the session; result gives text, error flag and final usage', () => {
  const s = fold(HOOK, INIT, A('msg_1', u(1, 2, 3, 4)), RESULT);
  assert.deepEqual([s.sessionId, s.model, s.tools, s.result, s.isError, s.subtype, s.events], [SESSION, 'claude-opus-5-5', ['Read'], 'ok', false, 'success', 4]);
  assert.deepEqual(usageOf(s), u(20, 200, 2000, 50));
});

test('foldEvent: without a result, usage is the last usage of each distinct message id', () => {
  const s = fold(INIT, A('msg_1', u(10, 100, 1000, 1)), A('msg_1', u(10, 100, 1000, 5)), A('msg_2', u(1, 1, 1, 1)));
  assert.deepEqual(usageOf(s), u(11, 101, 1001, 6));
  assert.equal(s.isError, null);
  assert.equal(s.result, null);
});

test('foldEvent: a usage field missing or not a number counts 0; an is_error result is an error', () => {
  const s = fold(INIT, { ...RESULT, is_error: true, subtype: 'error_during_execution', usage: { input_tokens: 'x', output_tokens: 3 } });
  assert.deepEqual(usageOf(s), u(0, 0, 0, 3));
  assert.equal(s.isError, true);
  assert.deepEqual(usageOf(newStreamState()), u(0, 0, 0, 0));
});

test('foldEvent: a session id from a later event fills in when init had none; a bad one never does', () => {
  assert.equal(fold({ type: 'system', subtype: 'init' }, RESULT).sessionId, SESSION);
  assert.equal(fold({ type: 'system', subtype: 'init', session_id: '../x' }).sessionId, null);
  assert.equal(fold(INIT, { ...RESULT, session_id: 'other' }).sessionId, SESSION);
  assert.equal(fold(null, 'x', [], { type: 'result' }).result, '');
});

test('transcriptPath: the found file, else <home>/projects/<projectKey(cwd)>/<id>.jsonl (Windows spelling too)', () => {
  const home = tmpDir('home');
  const cwd = tmpDir('cwd');
  const want = path.join(home, 'projects', projectKey(cwd), `${SESSION}.jsonl`);
  assert.equal(transcriptPath({ home, cwd, sessionId: SESSION }), want); // not written yet: computed
  const elsewhere = path.join(home, 'projects', 'other', `${SESSION}.jsonl`);
  fs.mkdirSync(path.dirname(elsewhere), { recursive: true });
  fs.writeFileSync(elsewhere, '{}\n');
  assert.equal(transcriptPath({ home, cwd, sessionId: SESSION }), elsewhere); // a found file as is
  assert.equal(transcriptPath({ home: 'C:\\h', cwd: 'C:\\Users\\dev\\my proj', sessionId: SESSION, platform: 'win32' }),
    `C:\\h\\projects\\C--Users-dev-my-proj\\${SESSION}.jsonl`);
});

// Task 3: the OWNER QUESTION block
const Q = ['Done: slices 01–03.', '## OWNER QUESTION', 'Question: Which store keeps the sessions?',
  'Context: The bot needs sessions across restarts.', 'Redis is not installed on the VPS.', 'Options:',
  '1. SQLite — one file next to the bot (recommended)', '2. Redis – install and run a service', '3. Memory - lost on restart'];

test('parseOwnerQuestion: the full block', () => {
  assert.deepEqual(parseOwnerQuestion(Q.join('\n')), {
    question: 'Which store keeps the sessions?',
    context: 'The bot needs sessions across restarts.\nRedis is not installed on the VPS.',
    options: [
      { label: 'SQLite', description: 'one file next to the bot', recommended: true },
      { label: 'Redis', description: 'install and run a service', recommended: false },
      { label: 'Memory', description: 'lost on restart', recommended: false }] });
});

test('parseOwnerQuestion: CRLF reads the same', () => assert.deepEqual(parseOwnerQuestion(Q.join('\r\n')), parseOwnerQuestion(Q.join('\n'))));

test('parseOwnerQuestion: no options is a free-text question; no Context is empty', () => {
  assert.deepEqual(parseOwnerQuestion('## OWNER QUESTION\nQuestion: What is the bot token name?'), { question: 'What is the bot token name?', context: '', options: [] });
});

test('parseOwnerQuestion: at most 4 options, one recommended (the first marked), 1) numbering, (Recommended)/(рекомендуется), wrapped lines', () => {
  const r = parseOwnerQuestion(['## OWNER QUESTION', 'Question: q', 'Options:', '1) a — x (Recommended)', '2. b — y (рекомендуется)',
    '   continues here', '3. c', '4. d — w', '5. e — v'].join('\n'));
  assert.equal(r.options.length, 4);
  assert.deepEqual(r.options.map((o) => o.recommended), [true, false, false, false]);
  assert.equal(r.options[1].description, 'y continues here');
  assert.deepEqual(r.options[2], { label: 'c', description: '', recommended: false });
});

// review of 2026-12-24: the wrapped question was asked without its end; under «Question:» alone it was no question at all, so
// the step ran once more for nothing and a halt card came in its place
test('parseOwnerQuestion: a question over more lines, or on the line under its name, is read whole; a fifth option that is recommended is kept', () => {
  const tail = ['Context: c', 'Options:', '1. Yes — a (recommended)', '2. No — b'];
  const whole = 'Can the list of guests show their names to people who are not signed in?';
  assert.equal(parseOwnerQuestion(['## OWNER QUESTION', 'Question: Can the list of guests show their names', 'to people who are not signed in?', ...tail].join('\n')).question, whole);
  for (const name of ['Question:', '**Question:**']) assert.equal(parseOwnerQuestion(['## OWNER QUESTION', name, '', 'Can the list of guests show their names', 'to people who are not signed in?', ...tail].join('\n')).question, whole, name);
  const bare = parseOwnerQuestion(['## OWNER QUESTION', 'Question: Go on?', '', 'I stop here.'].join('\n'));
  assert.equal(bare.question, 'Go on?', 'what follows a blank line is not the question');
  const five = parseOwnerQuestion(['## OWNER QUESTION', 'Question: q', 'Options:', '1. a — 1', '2. b — 2', '3. c — 3', '4. d — 4', '5. e — 5 (recommended)'].join('\n'));
  assert.deepEqual(five.options.map((o) => [o.label, o.recommended]), [['a', false], ['b', false], ['c', false], ['e', true]]);
  // the label ends at the dash of the block's form, not at a hyphen inside it
  const range = parseOwnerQuestion(['## OWNER QUESTION', 'Question: q', 'Options:', '1. Keep 10 - 20 items — as now', '2. Keep 10 - 20 items', '3. All - every one'].join('\n'));
  assert.deepEqual(range.options.map((o) => [o.label, o.description]), [['Keep 10 - 20 items', 'as now'], ['Keep 10 - 20 items', ''], ['All', 'every one']]);
  assert.ok(parseOwnerQuestion(`## OWNER QUESTION\nQuestion: q\nContext: ${'x'.repeat(900)}`).context.endsWith('…'));
});

test('parseOwnerQuestion: context cut to 600 characters', () => {
  assert.equal(OWNER_CONTEXT_MAX, 600);
  assert.equal(OWNER_OPTIONS_MAX, 4);
  assert.equal(parseOwnerQuestion(`## OWNER QUESTION\nQuestion: q\nContext: ${'x'.repeat(900)}`).context.length, 600);
});

test('parseOwnerQuestion: null without the heading or the question; the last heading wins', () => {
  for (const t of ['', 'Question: q', '## OWNER QUESTION\nContext: c', '## OWNER QUESTION\nQuestion:   ', null]) assert.equal(parseOwnerQuestion(t), null);
  assert.equal(parseOwnerQuestion('## OWNER QUESTION\nQuestion: old\n\n## OWNER QUESTION\nQuestion: new').question, 'new');
});

test('parseOwnerQuestion: bold or bulleted field names, a colon after the heading, bulleted options', () => {
  const r = parseOwnerQuestion(['## OWNER QUESTION:', '**Question:** Which port?', '- **Context**: the VPS', '**Options:**',
    '- 8080 — free (recommended)', '* 80 — needs admin'].join('\n'));
  assert.deepEqual(r, { question: 'Which port?', context: 'the VPS', options: [
    { label: '8080', description: 'free', recommended: true }, { label: '80', description: 'needs admin', recommended: false }] });
});

test('parseOwnerQuestion: a later heading ends the block; ### and trailing spaces are a heading too', () => {
  const r = parseOwnerQuestion('### OWNER QUESTION  \nQuestion: q\nContext: c\nOptions:\n1. a — x\n## Notes\n2. b — y');
  assert.deepEqual(r, { question: 'q', context: 'c', options: [{ label: 'a', description: 'x', recommended: false }] });
  assert.equal(parseOwnerQuestion('## OWNER QUESTION\nQuestion: q\nContext: c\n## Next\nmore').context, 'c');
});

test('an OWNER QUESTION may name the files it asks for (Files, never on the card) and mark the option that allows them (grants)', () => {
  const q = parseOwnerQuestion('x\n## OWNER QUESTION\nQuestion: May I update two tests?\nContext: They list every file.\nFiles: `backend/test/a.test.js`, backend/test/fixtures/b.json\nOptions:\n1. Allow — update both (recommended) (grants)\n2. No — leave them red');
  assert.equal(q.context, 'They list every file.');
  assert.deepEqual(q.files, ['backend/test/a.test.js', 'backend/test/fixtures/b.json']);
  assert.deepEqual(q.options, [{ label: 'Allow', description: 'update both', recommended: true, grants: true }, { label: 'No', description: 'leave them red', recommended: false }]);
  assert.equal(parseOwnerQuestion('## OWNER QUESTION\nQuestion: Q?\nOptions:\n1. A\n2. B').files, undefined);
  // v0.11.10: what a fixer writes after a path is no part of it; a path with a space stays whole
  const said = parseOwnerQuestion('## OWNER QUESTION\nQuestion: Q?\nFiles: `test/a.test.js` (the fixed pause); "test/b c.test.js" — its twin, test/d.test.js because it waits.\nOptions:\n1. A (grants)\n2. B');
  assert.deepEqual(said.files, ['test/a.test.js', 'test/b c.test.js', 'test/d.test.js']);
});

// v0.11.7 (live run 2026-12-04: the owner accepted a verification gap on a gap round's card and nothing wrote it down)
test('an OWNER QUESTION may name the verification gaps it asks about (Gaps, never on the card) and mark the option that accepts them (accepts)', () => {
  const q = parseOwnerQuestion('## OWNER QUESTION\nQuestion: Accept the greeting as it is?\nContext: It is English only on purpose.\nGaps: 2, 1 2\nOptions:\n1. Accept as is — your consent goes into the check (recommended) (accepts)\n2. Rework — add the other languages');
  assert.equal(q.context, 'It is English only on purpose.');
  assert.deepEqual(q.gaps, [2, 1]);
  assert.deepEqual(q.options, [{ label: 'Accept as is', description: 'your consent goes into the check', recommended: true, accepts: true }, { label: 'Rework', description: 'add the other languages', recommended: false }]);
  assert.equal(parseOwnerQuestion('## OWNER QUESTION\nQuestion: Q?\nOptions:\n1. A\n2. B').gaps, undefined);
  // a line of an option's description is no Gaps line
  assert.equal(parseOwnerQuestion('## OWNER QUESTION\nQuestion: Q?\nOptions:\n1. A — x\ngaps: 3\n2. B').gaps, undefined);
});

// v0.8.1 (live run 2026-11-12): the run's result is the last message; a notice after the answer replaces it there
test('foldEvent keeps the text of every assistant message, in order (messagesOf)', () => {
  const say = (id, ...blocks) => ({ type: 'assistant', message: { id, usage: { input_tokens: 1 }, content: blocks } });
  const s = fold(
    say('m1', { type: 'text', text: '## OPEN_THREATS\n\nthreats_open: 0' }),
    say('m1', { type: 'text', text: '## OPEN_THREATS\n\nthreats_open: 0' }), // stream-json repeats a message per block
    say('m2', { type: 'tool_use', id: 't1', name: 'Bash', input: {} }),
    say('m3', { type: 'text', text: 'first part' }),
    say('m3', { type: 'text', text: 'second part' }),
    { type: 'assistant', message: { id: 'm4', content: [{ type: 'text', text: '   ' }] } },
    { type: 'result', result: 'second part', is_error: false },
  );
  assert.deepEqual(messagesOf(s), ['## OPEN_THREATS\n\nthreats_open: 0', 'first part\nsecond part']);
  assert.deepEqual(messagesOf(newStreamState()), []);
});

// v0.11.0 (journal 2026-11-30 night): slice 38-26 ended three times with this text and cost 0; the slicer of 11:42Z
// with the auth one. Neither is the session's fault.
test('accountStop: a subscription limit and an expired login are told apart from a session fault', () => {
  assert.deepEqual(accountStop(['You’ve hit your 5-hour limit · resets 1:20am (Asia/Bangkok)']), { kind: 'usage', limit: '5-hour', resets: '1:20am (Asia/Bangkok)' });
  assert.deepEqual(accountStop([null, "You've hit your weekly limit · resets Dec 3, 9am (UTC)"]), { kind: 'usage', limit: 'weekly', resets: 'Dec 3, 9am (UTC)' });
  assert.deepEqual(accountStop(["You've hit your limit"]), { kind: 'usage', limit: null, resets: null });
  assert.deepEqual(accountStop(['Failed to authenticate: this login reached its time limit']), { kind: 'auth', limit: null, resets: null });
  assert.deepEqual(accountStop(['Please run /login · API Error: 401']), { kind: 'auth', limit: null, resets: null });
  for (const t of ['the builder ended with exit 1', 'The hub has a rate limit of 30 a minute; tests hit the limit at 31.', '']) assert.equal(accountStop([t]), null, t);
  assert.equal(accountStop([]), null);
  assert.equal(accountStop(undefined), null);
});

// v0.13.2: Claude Code names a reset more than a day ahead with its date, and one of the next year with the year too: such
// a line did not read, so a weekly limit met in the last days of December was tried 8 times in 2 hours and then failed.
test('resetTime: a reset of the next year, with and without the year, a zone, minutes and «at»', () => {
  const now = Date.parse('2026-12-27T10:00:00Z');
  const at = (x, from = now) => new Date(resetTime(x, from)).toISOString();
  assert.equal(at('Jan 2, 2027, 5am (Asia/Bangkok)'), '2027-01-01T22:00:00.000Z');
  assert.equal(at('Jan 2, 5am (Asia/Bangkok)'), '2027-01-01T22:00:00.000Z', 'the same reset written without its year');
  assert.equal(at('Jan 2, 2027, 5:30am (UTC)'), '2027-01-02T05:30:00.000Z');
  assert.equal(at('Jan 2, 2027 at 5:30 AM (UTC)'), '2027-01-02T05:30:00.000Z');
  assert.equal(at('Jan 2 at 5\u202fPM (UTC)'), '2027-01-02T17:00:00.000Z');
  assert.equal(at('January 2 2027 5am (America/New_York)'), '2027-01-02T10:00:00.000Z');
  assert.equal(at('Dec 31, 2026, 11:59pm (UTC)'), '2026-12-31T23:59:00.000Z');
  // no zone: this machine's
  assert.equal(resetTime('Jan 2, 2027, 5am', now), new Date(2027, 0, 2, 5).getTime());
  // what Claude Code writes after the time is no part of it
  assert.equal(at('Jan 2, 2027, 5am (UTC) · /upgrade to raise it'), '2027-01-02T05:00:00.000Z');
  // read in the new year, the line of the old one: past, never a year ahead
  assert.equal(at('Dec 31, 9pm (UTC)', Date.parse('2027-01-01T00:30:00Z')), '2026-12-31T21:00:00.000Z');
  for (const x of ['Feb 30, 5am (UTC)', 'Jan 0, 2027, 5am (UTC)', 'Jan 2, 2027', 'Jan 2, 27, 5am (UTC)', 'next Monday']) assert.equal(resetTime(x, now), null, x);
});

// v0.13.2: until when a session the usage limit stopped waits: the reset, read from the time of the stop; one that cannot
// be read is looked for again after a quarter of an hour, four times, then every hour, for longer than a week.
test('limitWait: a reset that cannot be read is no reason for eight short waits and a failure', () => {
  const nowMs = Date.parse('2026-12-27T10:00:00Z');
  const min = (r) => (r.until - nowMs) / 60000;
  assert.deepEqual([limitWait('11am (UTC)', { nowMs }), limitWait('Jan 2, 2027, 5am (UTC)', { nowMs })].map((r) => [new Date(r.until).toISOString(), r.read]), [['2026-12-27T11:01:00.000Z', true], ['2027-01-02T05:01:00.000Z', true]]);
  // the stop was read after its reset
  assert.deepEqual([min(limitWait('9am (UTC)', { nowMs, atMs: nowMs - 2 * 3600000 })), min(limitWait('9am (UTC)', { nowMs }))], [1, 23 * 60 + 1]);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 100].map((blind) => min(limitWait('soon', { nowMs, blind }))), [15, 15, 15, 15, 60, 60, 60]);
  assert.deepEqual([limitWait(null, { nowMs }).read, limitWait('soon', { nowMs }).read], [false, false]);
  // the number Claude Code's entry carries (accountStop resetsAt) goes before the sentence
  assert.deepEqual([limitWait('soon', { nowMs, resetsAt: nowMs + 3600000 }), limitWait('9pm (UTC)', { nowMs, resetsAt: nowMs + 3600000 })], Array(2).fill({ until: nowMs + 3660000, read: true }));
  let all = 0;
  for (let blind = 0; blind < LIMIT_BLIND_MAX_WAITS; blind++) all += min(limitWait('soon', { nowMs, blind }));
  assert.ok(all > 8 * 24 * 60 && all < 10 * 24 * 60, `${all / 1440} days: a weekly limit is over by then`);
});

// v0.13.2: the other stops of an account were taken for the session's own failure: a slice was built again at once into the
// same stop, and its card named neither the account nor the payment. entry: Claude Code's own entry of the stop.
test('accountStop: extra usage spent, a limit of several words, a payment due, and what Claude Code\'s own entry calls the stop', () => {
  const usage = (limit, resets = null) => ({ kind: 'usage', limit, resets });
  assert.deepEqual(accountStop(["You're out of extra usage · resets 3am (UTC)"]), usage('extra usage', '3am (UTC)'));
  assert.deepEqual(accountStop(["You're out of usage credits. Add more in the settings."]), usage('usage credits'));
  assert.deepEqual(accountStop(["You've hit your org's monthly usage limit"]), usage("org's monthly usage"));
  assert.deepEqual(accountStop(["You've hit your monthly spend limit · raise it in the settings"]), usage('monthly spend'));
  assert.deepEqual(accountStop(["You've hit your Opus weekly limit · resets Dec 3, 9am (UTC)"]), usage('Opus weekly', 'Dec 3, 9am (UTC)'));
  const payment = { kind: 'payment', limit: null, resets: null };
  for (const t of ["Claude Code can't use your Claude subscription, usually because a payment is past due · Pay or renew in the settings", 'Credit balance is too low']) assert.deepEqual(accountStop([t]), payment, t);
  const named = (error, more = {}) => accountStop(['API Error: 403 words nobody has seen yet'], { error, ...more });
  assert.deepEqual([named('oauth_org_not_allowed'), named('billing_error'), named('authentication_failed')], [payment, payment, { kind: 'auth', limit: null, resets: null }]);
  assert.deepEqual(named('rate_limit', { quotaLimits: { status: 'rejected', resetsAt: 1 } }), usage(null));
  for (const e of [null, { error: 'server_error' }, { error: 'rate_limit' }]) assert.equal(accountStop(['API Error: 500'], e), null, JSON.stringify(e));
  for (const t of ["You've hit your limit of three retries.", 'The test ran out of usage examples.', 'hit your head, then the code reached its limit']) assert.equal(accountStop([t]), null, t);
});

// #47: what a session the watch stopped was waiting for
test('waitingOf: its background commands still running, else its tool call in flight, else nothing', () => {
  const ts = '2026-12-01T10:00:00.000Z';
  const pending = [{ taskId: 'b1', command: 'npx playwright install' }, { taskId: 'b2', command: null }, { taskId: 'b3', command: 'x' }];
  assert.equal(waitingOf({ pending: pending.slice(0, 1) }), 'a background command still running: npx playwright install (task b1)');
  assert.equal(waitingOf({ pending }), '3 background commands still running: npx playwright install (task b1); a command (task b2); and 1 more');
  const call = entry.assistant({ ts, id: 'msg_1', tool: { id: 'toolu_1', name: 'Bash', input: { command: 'curl -sS https://example.test/big.zip -o big.zip', timeout: 3600000 } } });
  assert.equal(waitingOf({ entries: [entry.user('build it', ts), call] }), 'its Bash call in flight: curl -sS https://example.test/big.zip -o big.zip');
  const answered = { ...entry.toolResult('toolu_1', 'ok', ts) };
  assert.equal(waitingOf({ entries: [call, answered, entry.assistant({ ts, id: 'msg_2', text: 'Done.' })] }), 'nothing: no tool call in flight and no background command running');
  assert.equal(waitingOf(), 'nothing: no tool call in flight and no background command running');
});

// #68 (a night without internet for 25 minutes: the fixer's session ended on it after 1 h 50 min of work, the one started in its
// place too, and a card said that the step failed twice): Claude Code's own API error names a connection that could not be made.
test('networkStop: Claude Code\'s own words for an API it cannot reach, by the words or the code; no other API error, no words of a test or a session', () => {
  const REACH = "Can't reach the API server — check your internet or DNS (ENOTFOUND)";
  assert.deepEqual(networkStop(`API Error: ${REACH}`), { kind: 'network', limit: null, resets: null, error: `API Error: ${REACH}` });
  for (const t of [
    "API Error: Can't reach the API server, check your internet or DNS (ENOTFOUND)",
    'API Error: Can’t reach the API server',
    ...['EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'ConnectionRefused', 'FailedToOpenSocket'].map((c) => `API Error: Unable to connect to API (${c})`),
    'API Error: Unable to connect to API. Check your internet connection',
  ]) assert.equal(networkStop(t)?.kind, 'network', t);
  for (const t of [
    // a test that cannot reach its own service, in a run's output or in what a session says of it
    'Error: connect ECONNREFUSED 127.0.0.1:5432', 'The last run failed: API Error: connect ECONNREFUSED 127.0.0.1:4100', '✖ API Error: Unable to connect to API (ECONNREFUSED)',
    // an answer of the API, or of what stands before it; a certificate nobody trusts
    'API Error: 500 {"message":"connect ECONNREFUSED 10.0.0.1:443"}', 'API Error: 529 Overloaded', 'API Error: Unable to connect to API: SSL certificate is not yet valid', 'API Error: Unable to connect to API (EPROTO)',
    '', null, undefined,
  ]) assert.equal(networkStop(t), null, String(t));
  assert.equal(accountStop([`API Error: ${REACH}`], { error: 'server_error' }), null, 'nothing of the account');
  // (as the real Claude Code 2.1.358 wrote it against an address nobody listens on)
  assert.equal(networkStop('API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)')?.kind, 'network');
  // its transcript entry names the code in a field of its own: no other wording hides it, and no other code counts
  const coded = (code, text = 'API Error: words nobody has seen yet') => networkStop(text, { apiErrorParams: { connection: 'network', connection_code: code } });
  assert.deepEqual(coded('ENOTFOUND'), { kind: 'network', limit: null, resets: null, error: 'API Error: words nobody has seen yet' });
  assert.equal(coded('ENOTFOUND', 'No connection').error, 'No connection (ENOTFOUND)');
  for (const code of ['CERT_NOT_YET_VALID', undefined, null]) assert.equal(coded(code), null, String(code));
  // a response that was cut, as real entries have it: by Claude Code's fields (2.1.354), by its words (2.1.332 to 2.1.346 name no more)
  const LOST = "API Error: Connection lost mid-response. The response above may be incomplete.";
  const lost = { kind: 'network', limit: null, resets: null, error: LOST, reached: true };
  const cut = { apiError: 'connection_failed', streamCutCause: 'stale_connection', truncatedAfterOutput: true };
  assert.deepEqual(networkStop(LOST, { ...cut, apiErrorParams: { connection: 'network' } }), lost);
  assert.deepEqual(networkStop('API Error: other words', { ...cut, apiErrorParams: { connection: 'network' } }), { ...lost, error: 'API Error: other words' });
  assert.deepEqual([networkStop(LOST, cut), networkStop(LOST)], [lost, lost]);
  // (2.1.358: a connection reset in the middle of an answer)
  assert.equal(networkStop('API Error: Connection to the API was lost (ECONNRESET). This is usually temporary — try again.', { apiError: 'connection_failed', apiErrorParams: { connection_code: 'ECONNRESET' } })?.kind, 'network');
  // an answer with an HTTP status and a certificate nobody trusts, by the fields of their entries (2.1.358), whatever else they hold
  const net = { apiErrorParams: { connection: 'network', connection_code: 'ECONNREFUSED' } };
  assert.equal(networkStop('API Error: other words', { ...net, apiError: 'connection_failed', apiErrorStatus: 502 }), null);
  assert.equal(networkStop('API Error: other words', { ...net, apiError: 'tls_untrusted_ca' }), null);
  assert.equal(networkStop('API Error: API returned an empty or malformed response (HTTP 200)', { apiError: 'unexpected_response' }), null);
});

test('apiAnswers: a connection to the API\'s host and nothing on it; another host by ANTHROPIC_BASE_URL; behind a proxy a look tells nothing', async (t) => {
  const got = [];
  const server = net.createServer((s) => {
    got.push('');
    s.on('data', (d) => { got[got.length - 1] += d; });
    s.on('error', () => {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const at = (p) => ({ ANTHROPIC_BASE_URL: `http://127.0.0.1:${p}/v1` });
  assert.equal(await apiAnswers({ env: at(port) }), true);
  await sleep(100);
  assert.deepEqual(got, [''], 'one connection, not a byte on it');
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await apiAnswers({ env: at(port) }), false, 'nobody listens');
  // the host and the port without a base URL, and one that never answers
  const asked = [];
  const silent = (o) => { asked.push(o); return new net.Socket(); };
  assert.equal(await apiAnswers({ env: {}, connect: silent, timeoutMs: 30 }), false);
  assert.deepEqual(asked, [{ host: 'api.anthropic.com', port: 443 }]);
  // a proxy answers for itself: no look at all; a base URL that is none
  for (const env of [{ HTTPS_PROXY: 'http://127.0.0.1:1' }, { https_proxy: 'http://127.0.0.1:1' }, { ALL_PROXY: 'socks5://127.0.0.1:1' }, { ANTHROPIC_BASE_URL: 'no url' }]) assert.equal(await apiAnswers({ env, connect: () => assert.fail('no look') }), false, JSON.stringify(env));
});

test('networkWait: the first outage goes on as soon as the host answers, each one after it with no progress between waits longer; 8 of them take four to five hours', () => {
  const T = Date.parse('2026-12-27T01:00:00Z');
  const at = (n, more = {}) => {
    const w = networkWait({ n, sinceMs: T, nowMs: T, ...more });
    return [w.goesOn, w.until].map((ms) => Math.round((ms - T) / 60000));
  };
  const gaps = Array.from({ length: LIMIT_MAX_WAITS }, (_, i) => at(i + 1));
  // [not before, at the latest]: a try into an outage costs nothing, so it comes after a quarter of an hour at the latest, or at the gap's end
  assert.deepEqual(gaps, [[0, 15], [5, 15], [15, 15], [30, 30], [45, 45], [60, 60], [60, 60], [60, 60]]);
  const hours = gaps.reduce((sum, [from]) => sum + from, 0) / 60;
  assert.ok(hours >= 4 && hours <= 5, String(hours));
  // a later wait of one outage: its gap counts from its start, and an hour between the tries from the fifth on
  assert.deepEqual(at(3, { nowMs: T + 15 * 60000, blind: 1 }), [15, 30]);
  assert.deepEqual(at(3, { nowMs: T + 60 * 60000, blind: 4 }), [15, 120]);
  assert.deepEqual(at(99), [60, 60], 'never longer');
});
