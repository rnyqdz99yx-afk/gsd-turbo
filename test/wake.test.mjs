import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers/tmp.mjs';
import { AGENT, AGENT2, DEFAULT_META, entry, jsonl, projectDirFor, setMtime, writeAgent, writeJob, writeSession } from './helpers/transcripts.mjs';
import { sessionTreeMtimeMs } from '../lib/transcripts.mjs';
import { COMMANDS_ENDED, activityOf, answerWakePrompt, createLaneProbe, inboxWakePrompt, stallWakePrompt } from '../lib/wake.mjs';
import { laneUserPrompt } from '../lib/lane-prompt.mjs';

// a claude argv value: no double quotes, no percent signs, never an option
const plain = (s) => !s.includes('"') && !s.includes('%') && !s.startsWith('-');

test('the answer wake prompt names the questions and the delivery command, never an answer (Review Focus 4)', () => {
  const p = answerWakePrompt({ phase: '32', turboRun: 'node /t/turbo-run.mjs', ids: ['32-09-t2', '32-10-t3'] });
  assert.equal(p, 'The owner answered the questions phase 32 stopped for: 32-09-t2, 32-10-t3. Deliver them first: run node /t/turbo-run.mjs questions 32 --deliver and follow the turbo-phase skill, section Owner questions, Delivery: SendMessage each answer to the agent it names and wait for its result. Every command this session had left running in the background ended when it was stopped, and no notice of its end will come: start again what you still need. Then go on with the turbo-phase skill for phase 32 from where you stopped; its step loop resumes by itself (arguments: 32 --resume).');
  assert.ok(plain(p));
});

test('the stall wake prompt: the unfinished subagents first, then the lane\'s own work, in full and in safe mode', () => {
  const full = stallWakePrompt({ phase: '32', turboRun: 'node x', mode: 'full', minutes: 16 });
  assert.match(full, /^This session was interrupted: nothing was written for 16 minutes\. Run node x view --json and follow the turbo-phase skill, section Owner questions, After an interruption: /);
  assert.match(full, /\(arguments: 32 --resume\)\.$/);
  const safe = stallWakePrompt({ phase: '32', turboRun: 'node x', mode: 'safe', minutes: 20 });
  assert.match(safe, /SendMessage with the current state of the disk and git \(git status --short, git log --oneline -5\)/);
  assert.match(safe, /Then: Resume phase 32\. First run node x gates restore 32 .*--only 32\. The state on disk/);
  // v0.13.2: the stop ended its commands too, and nothing tells the session so
  for (const p of [full, safe]) assert.match(p, /partial write\. Every command this session had left running in the background ended when it was stopped, .+: start again what you still need\. Then/);
  // and so do the other wakes: each stops the session
  for (const mode of ['full', 'safe']) assert.ok(answerWakePrompt({ phase: '32', turboRun: 'node x', lane: [{ id: 'ask-1', option: 1, label: 'Fix' }], mode }).includes(` ${COMMANDS_ENDED} Then`), mode);
  assert.ok(inboxWakePrompt({ phase: '32', turboRun: 'node x', kind: 'reintegrate' }).includes(` ${COMMANDS_ENDED} Then`));
  assert.ok(plain(full) && plain(safe));
  // #40 (v0.13.1): the resume of a phase session the usage limit made wrap up: no silence to name, the same procedure
  for (const mode of ['full', 'safe']) {
    const limit = stallWakePrompt({ phase: '32', turboRun: 'node x', mode });
    assert.match(limit, /^This session was interrupted\. /);
    assert.equal(limit.slice('This session was interrupted.'.length), stallWakePrompt({ phase: '32', turboRun: 'node x', mode, minutes: 16 }).slice('This session was interrupted: nothing was written for 16 minutes.'.length));
  }
});

test('laneUserPrompt carries the owner\'s undelivered answers into a new full-mode session; unchanged without them and in safe mode', () => {
  assert.equal(laneUserPrompt({ phase: '2', mode: 'full', resume: true, turboRun: 'node x' }), 'Resume phase 2. Run the turbo-phase skill with arguments: 2 --resume');
  const p = laneUserPrompt({ phase: '2', mode: 'full', resume: true, turboRun: 'node x', answered: ['02-01-t2'] });
  assert.equal(p, "Resume phase 2. Run the turbo-phase skill with arguments: 2 --resume. Before its step loop, deliver the answers to 02-01-t2: run node x questions 2 --deliver and follow the skill's section Owner questions, Delivery. This is a new session: SendMessage cannot reach those agents, so take the continuation path for each.");
  assert.ok(plain(p));
  assert.equal(laneUserPrompt({ phase: '2', resume: true, turboRun: 'node x', answered: ['02-01-t2'] }), laneUserPrompt({ phase: '2', resume: true, turboRun: 'node x' }));
});

const JOB = '1a2b3c4d';
const SID = `${JOB}-2222-4333-8444-555555555555`;
const at = (hhmm) => `2026-01-01T${hhmm}:00.000Z`;

test('the lane probe: the session id from the job state, the newest write of the lane and its subagents, and the subagents still running', () => {
  const base = tmpDir('probe');
  const root = path.join(base, 'app');
  fs.mkdirSync(root);
  const home = path.join(base, 'home');
  const dir = projectDirFor(home, root);
  writeJob(home, JOB, { sessionId: SID, cwd: root });
  setMtime(writeSession(dir, SID, [entry.user('go', at('10:00'))]), new Date(at('10:00')));
  setMtime(writeAgent(dir, SID, AGENT, [entry.agentUser(AGENT, 'task', at('10:01')), entry.assistant({ ts: at('10:20'), text: 'working', sidechain: true })]), new Date(at('10:20')));
  const probe = createLaneProbe(root, { CLAUDE_CONFIG_DIR: home });
  assert.equal(probe.session(JOB), SID);
  assert.deepEqual(probe.activity(JOB, new Date(at('10:25')), 15 * 60000), { lastMs: Date.parse(at('10:20')), active: 1, calls: [] });
  assert.deepEqual(probe.activity(JOB, new Date(at('10:40')), 15 * 60000), { lastMs: Date.parse(at('10:20')), active: 0, calls: [] });
  assert.equal(probe.session('ffffffff'), null);
  assert.deepEqual(probe.activity('ffffffff', new Date(at('10:40')), 15 * 60000), { lastMs: null, active: 0, calls: [] });
  assert.deepEqual(activityOf({ lastAt: null, agents: [] }), { lastMs: null, active: 0 });
});

test('the lane probe tells whether the lane session itself answered after a time: its own assistant entries, not the prompt it was given or a synthetic error', () => {
  const base = tmpDir('replied');
  const root = path.join(base, 'app');
  fs.mkdirSync(root);
  const home = path.join(base, 'home');
  const dir = projectDirFor(home, root);
  writeJob(home, JOB, { sessionId: SID, cwd: root });
  const synthetic = { ...entry.assistant({ ts: at('10:30'), text: 'API Error' }), message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'API Error' }] } };
  writeSession(dir, SID, [entry.assistant({ ts: at('10:00'), text: 'working' }), entry.user('This session was interrupted', at('10:20')), synthetic]);
  const probe = createLaneProbe(root, { CLAUDE_CONFIG_DIR: home });
  const woken = Date.parse(at('10:15'));
  assert.equal(probe.replied(JOB, woken), false);
  writeSession(dir, SID, [entry.assistant({ ts: at('10:00'), text: 'working' }), entry.user('This session was interrupted', at('10:20')), entry.assistant({ ts: at('10:21'), text: 'Resuming the subagents' })]);
  assert.equal(probe.replied(JOB, woken), true);
  assert.equal(probe.replied('ffffffff', woken), false);
});

// #8: a prep lane's transcript ended on «You've hit your weekly limit · resets Dec 5, 5am (Asia/Bangkok)» (Claude Code's
// synthetic entry, as a live lane wrote it on 2026-12-02); the supervisor never read it and woke the lane every 15 min.
test('#8: the probe reads the usage limit that ended a lane session\'s turn: Claude Code\'s own entry after a time, never text a session wrote', () => {
  const base = tmpDir('limit');
  const root = path.join(base, 'app');
  fs.mkdirSync(root);
  const home = path.join(base, 'home');
  const dir = projectDirFor(home, root);
  writeJob(home, JOB, { sessionId: SID, cwd: root });
  const LIMIT = "You've hit your weekly limit · resets Dec 5, 5am (Asia/Bangkok)";
  const synthetic = (ts, text) => ({ ...entry.assistant({ ts, text }), isApiErrorMessage: true, error: 'rate_limit', message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text }] } });
  // what Claude Code writes after the stop carries no message
  const after = [{ type: 'file-history-snapshot', messageId: 'm1', snapshot: {} }, { type: 'last-prompt', lastPrompt: 'Resume preparing phase 39.1' }];
  const probe = createLaneProbe(root, { CLAUDE_CONFIG_DIR: home });
  const since = Date.parse(at('10:15'));
  writeSession(dir, SID, [entry.assistant({ ts: at('10:00'), text: 'working' }), entry.user('Resume preparing phase 39.1', at('10:20')), synthetic(at('10:20'), LIMIT), ...after]);
  assert.deepEqual(probe.limit(JOB, since), { limit: 'weekly', resets: 'Dec 5, 5am (Asia/Bangkok)', atMs: Date.parse(at('10:20')) });
  assert.equal(probe.limit(JOB, Date.parse(at('10:25'))), null, 'a stop from before the lane\'s last launch or wake is spent');
  // v0.13.2: the reset as a number, where Claude Code's entry carries it (2.1.332 on)
  const reset = Date.parse('2027-01-01T22:00:00.000Z');
  const seen = Date.parse('2026-12-27T10:00:00.000Z');
  writeSession(dir, SID, [{ ...synthetic(new Date(seen).toISOString(), "You've hit your weekly limit · resets in five days"), quotaLimits: { status: 'rejected', resetsAt: reset / 1000 } }]);
  assert.deepEqual(probe.limit(JOB, since), { limit: 'weekly', resets: 'in five days', resetsAt: reset, atMs: seen });
  // v0.13.2: a stop of the account that is no usage limit says what it is
  writeSession(dir, SID, [{ ...synthetic(at('10:20'), 'Login reached its time limit · Please run /login'), error: 'authentication_failed' }]);
  assert.deepEqual(probe.limit(JOB, since), { kind: 'auth', limit: null, resets: null, atMs: Date.parse(at('10:20')) });
  // #68: nor is an API it could not reach, by Claude Code's own error; the same words of the session itself are none
  const REACH = "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)";
  writeSession(dir, SID, [{ ...synthetic(at('10:20'), REACH), error: 'server_error' }]);
  assert.deepEqual(probe.limit(JOB, since), { kind: 'network', limit: null, resets: null, error: REACH, atMs: Date.parse(at('10:20')) });
  writeSession(dir, SID, [{ ...synthetic(at('10:20'), 'API Error: No connection'), error: 'server_error', apiErrorParams: { connection_code: 'EAI_AGAIN' } }]);
  assert.equal(probe.limit(JOB, since)?.kind, 'network');
  writeSession(dir, SID, [entry.assistant({ ts: at('10:20'), text: REACH })]);
  assert.equal(probe.limit(JOB, since), null);
  // the session goes on after the reset: its own answer is the last word
  writeSession(dir, SID, [synthetic(at('10:20'), LIMIT), entry.user('The account usage limit that stopped you has reset.', at('10:40')), entry.assistant({ ts: at('10:41'), text: 'Resuming' })]);
  assert.equal(probe.limit(JOB, since), null);
  // the same words written by the session itself, another API error, or no transcript are no stop
  writeSession(dir, SID, [entry.assistant({ ts: at('10:20'), text: LIMIT })]);
  assert.equal(probe.limit(JOB, since), null);
  writeSession(dir, SID, [synthetic(at('10:20'), 'API Error: 529 Overloaded')]);
  assert.equal(probe.limit(JOB, since), null);
  // #68: a response that was cut is the network's
  writeSession(dir, SID, [entry.assistant({ ts: at('10:19'), text: 'half an answer' }), { ...synthetic(at('10:20'), 'API Error: Connection lost mid-response.'), error: 'server_error', apiError: 'connection_failed' }]);
  assert.deepEqual([probe.limit(JOB, since)?.kind, probe.limit(JOB, since)?.reached], ['network', true]);
  assert.equal(probe.limit('ffffffff', since), null);
});

test('the probe names the lane session\'s own background command that has not ended: after a time, read on as the transcript grows', () => {
  const base = tmpDir('background');
  const root = path.join(base, 'app');
  fs.mkdirSync(root);
  const home = path.join(base, 'home');
  const dir = projectDirFor(home, root);
  writeJob(home, JOB, { sessionId: SID, cwd: root });
  const probe = createLaneProbe(root, { CLAUDE_CONFIG_DIR: home });
  const call = (id, command, ts) => entry.assistant({ ts, tool: { id, name: 'Bash', input: { command, timeout: 600000 } } });
  const moved = (id, taskId, ts) => ({ ...entry.toolResult(id, 'Command was moved to the background', ts), toolUseResult: { backgroundTaskId: taskId } });
  assert.equal(probe.background(JOB, 0), null, 'no transcript');
  const file = writeSession(dir, SID, [call('toolu_a', 'npm run dev', at('09:00')), moved('toolu_a', 'b0000000a', at('09:10')), call('toolu_b', 'npm test', at('10:00')), moved('toolu_b', 'b0000000b', at('10:10'))]);
  assert.deepEqual(probe.background(JOB, Date.parse(at('09:30'))), { command: 'npm test', startMs: Date.parse(at('10:10')) }, 'one from before the last wake went with it');
  assert.equal(probe.background(JOB, 0).command, 'npm test', 'the newest: a server left running hides no test run that began after it');
  assert.equal(probe.background(JOB, Date.parse(at('10:30'))), null);
  fs.appendFileSync(file, jsonl([entry.note('b0000000b', 'completed', at('10:40'))]));
  assert.equal(probe.background(JOB, Date.parse(at('09:30'))), null);
});

// #40 (Claude Code 2.1.337): a prep session reached the usage limit and got a grace allowance instead of a stop. Claude
// Code wrote a meta user entry with usageLimitNote wrap_up; the session wrapped up in its own words, recorded failed and
// ended its turn, so its last entry was its own and probe.limit read no stop.
test('#40: the probe reads Claude Code\'s usage-limit wrap-up note in a lane session after a time, far back in a long transcript too; never text a session wrote or quoted', () => {
  const base = tmpDir('limit-note');
  const root = path.join(base, 'app');
  fs.mkdirSync(root);
  const home = path.join(base, 'home');
  const dir = projectDirFor(home, root);
  writeJob(home, JOB, { sessionId: SID, cwd: root });
  const GRACE = "[Usage limit reached; a short grace allowance remains, then this turn is cut off without warning. Judge what's left.]";
  const note = (ts, extra = {}) => ({ ...entry.user(GRACE, ts), isMeta: true, turnCompanion: true, usageLimitNote: 'wrap_up', ...extra });
  const wrapUp = [entry.assistant({ ts: at('10:22'), text: 'The usage limit was reached: the context is committed, the prologue did not run.' })];
  const probe = createLaneProbe(root, { CLAUDE_CONFIG_DIR: home });
  const since = Date.parse(at('10:15'));
  writeSession(dir, SID, [entry.assistant({ ts: at('10:00'), text: 'working' }), note(at('10:20')), ...wrapUp]);
  assert.deepEqual(probe.limitNote(JOB, since), { note: 'wrap_up', atMs: Date.parse(at('10:20')) });
  assert.equal(probe.limitNote(JOB, Date.parse(at('10:20'))), null, 'a note from before the lane\'s last launch or resume is spent');
  // the session wrote a lot after the note: the note lies further back than one tail window
  const bulk = Array.from({ length: 40 }, (_, i) => entry.assistant({ ts: at('10:21'), text: `${i} ${'x'.repeat(10000)}` }));
  writeSession(dir, SID, [entry.assistant({ ts: at('10:00'), text: 'working' }), note(at('10:20')), ...bulk, ...wrapUp]);
  assert.deepEqual(probe.limitNote(JOB, since), { note: 'wrap_up', atMs: Date.parse(at('10:20')) });
  // the grace words written or quoted by the session, a subagent's entry, another note kind, or no transcript: no note
  writeSession(dir, SID, [entry.assistant({ ts: at('10:20'), text: GRACE }), entry.toolResult('toolu_01CCCCCCCCCCCCCCCCCCCCCC', GRACE, at('10:21')), entry.user(GRACE, at('10:21'))]);
  assert.equal(probe.limitNote(JOB, since), null);
  writeSession(dir, SID, [note(at('10:20'), { isSidechain: true }), note(at('10:21'), { usageLimitNote: 'approaching' })]);
  assert.equal(probe.limitNote(JOB, since), null);
  assert.equal(probe.limitNote('ffffffff', since), null);
});

// #40 (v0.13.1): Claude Code takes its notes back with one of its own, usageLimitNote release («Earlier usage-limit notes
// no longer apply. Continue working normally.»). It was passed over as an unknown kind, and the note before it counted.
test('#40: Claude Code\'s release note takes the wrap-up note before it back; a wrap-up note after the release counts again', () => {
  const base = tmpDir('limit-release');
  const root = path.join(base, 'app');
  fs.mkdirSync(root);
  const home = path.join(base, 'home');
  const dir = projectDirFor(home, root);
  writeJob(home, JOB, { sessionId: SID, cwd: root });
  const RELEASE = "Earlier usage-limit notes no longer apply. Continue working normally. Don't mention this to the user.";
  const note = (kind, ts, extra = {}) => ({ ...entry.user(kind === 'release' ? RELEASE : '[Usage limit reached; a short grace allowance remains.]', ts), isMeta: true, turnCompanion: true, usageLimitNote: kind, ...extra });
  const says = (ts) => entry.assistant({ ts, text: 'working on' });
  const probe = createLaneProbe(root, { CLAUDE_CONFIG_DIR: home });
  const since = Date.parse(at('10:15'));
  const read = (...entries) => {
    writeSession(dir, SID, [says(at('10:00')), ...entries]);
    return probe.limitNote(JOB, since);
  };
  assert.equal(read(note('wrap_up', at('10:20')), says(at('10:21')), note('release', at('10:30')), says(at('10:31'))), null, 'taken back');
  assert.deepEqual(read(note('wrap_up', at('10:20')), note('release', at('10:30')), says(at('10:31')), note('wrap_up', at('10:50')), says(at('10:52')), says(at('10:53'))), { note: 'wrap_up', atMs: Date.parse(at('10:50')) }, 'a new note after the release');
  // the release's words written or quoted by the session, or a subagent's entry: the note stands
  assert.deepEqual(read(note('wrap_up', at('10:20')), entry.user(RELEASE, at('10:30')), note('release', at('10:32'), { isSidechain: true }), says(at('10:33'))), { note: 'wrap_up', atMs: Date.parse(at('10:20')) });
});

// #40 (v0.11.24): the session recorded failed under the note and Claude Code then cut its turn off with its own stop. The
// supervisor reads both on the one transcript (lib/supervisor.mjs limitStep): the stop for the wait, the note for the
// resume. The two shapes are the ones above.
test('#40: on one transcript with the wrap-up note, the session\'s own words and Claude Code\'s stop last, the probe reads both the stop and the note', () => {
  const base = tmpDir('limit-both');
  const root = path.join(base, 'app');
  fs.mkdirSync(root);
  const home = path.join(base, 'home');
  const dir = projectDirFor(home, root);
  writeJob(home, JOB, { sessionId: SID, cwd: root });
  const GRACE = "[Usage limit reached; a short grace allowance remains, then this turn is cut off without warning. Judge what's left.]";
  const LIMIT = "You've hit your 5-hour limit · resets 1:20am (Asia/Bangkok)";
  const note = { ...entry.user(GRACE, at('10:20')), isMeta: true, turnCompanion: true, usageLimitNote: 'wrap_up' };
  const stop = { ...entry.assistant({ ts: at('10:23'), text: LIMIT }), isApiErrorMessage: true, error: 'rate_limit', message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: LIMIT }] } };
  writeSession(dir, SID, [entry.assistant({ ts: at('10:00'), text: 'working' }), note, entry.assistant({ ts: at('10:21'), text: 'The usage limit was reached: recording failed.' }), entry.toolResult('toolu_01DDDDDDDDDDDDDDDDDDDDDD', 'lane prep-2: failed', at('10:22')), stop]);
  const probe = createLaneProbe(root, { CLAUDE_CONFIG_DIR: home });
  const since = Date.parse(at('10:15'));
  assert.deepEqual(probe.limit(JOB, since), { limit: '5-hour', resets: '1:20am (Asia/Bangkok)', atMs: Date.parse(at('10:23')) });
  assert.deepEqual(probe.limitNote(JOB, since), { note: 'wrap_up', atMs: Date.parse(at('10:20')) });
});

test('v0.3.3: a wake for checkpoint answers and the lane\'s own question names both; a new full session takes the lane\'s own one itself', () => {
  const p = answerWakePrompt({ phase: '32', turboRun: 'node x', ids: ['32-09-t2'], lane: [{ id: 'ask-2', option: 1, label: 'Go -on' }] });
  assert.match(p, /^The owner answered the questions phase 32 stopped for: 32-09-t2\. Deliver them first: .* The owner answered the question you asked at your stop: ask-2 \(option 1, Go -on\)\. .*--delivered ask-2 --path lane\. Every command .* start again what you still need\. Then go on with the turbo-phase skill for phase 32 /);
  assert.ok(plain(p));
  assert.equal(answerWakePrompt({ phase: '32', turboRun: 'node x', ids: ['32-09-t2'] }), answerWakePrompt({ phase: '32', turboRun: 'node x', ids: ['32-09-t2'], lane: [], mode: 'full' }), 'a checkpoint wake is unchanged');
  const u = laneUserPrompt({ phase: '2', mode: 'full', resume: true, turboRun: 'node x', laneAnswered: ['ask-1'] });
  assert.equal(u, "Resume phase 2. Run the turbo-phase skill with arguments: 2 --resume. Before its step loop, take the answer to the question you asked: ask-1. Run node x questions 2 --deliver, do what the chosen option says, then run node x questions 2 --delivered ask-1 --path lane.");
  assert.ok(plain(u));
});

test('the probe\'s last write covers nested subagents: any transcript under the session\'s subagents tree (journal: a busy lane was woken twice; Review Focus 5)', () => {
  const base = tmpDir('tree');
  const root = path.join(base, 'app');
  fs.mkdirSync(root);
  const home = path.join(base, 'home');
  const dir = projectDirFor(home, root);
  writeJob(home, JOB, { sessionId: SID, cwd: root });
  setMtime(writeSession(dir, SID, [entry.user('go', at('10:00'))]), new Date(at('10:00')));
  setMtime(writeAgent(dir, SID, AGENT, [entry.agentUser(AGENT, 'task', at('10:01'))]), new Date(at('10:01')));
  // a level-2 agent: the lane's agent list leaves it out (it reports to its parent)
  const nested = writeAgent(dir, SID, AGENT2, [entry.agentUser(AGENT2, 'sub', at('10:02'))], { ...DEFAULT_META, spawnDepth: 2, parentAgentId: AGENT });
  setMtime(nested, new Date(at('10:30')));
  // and one a level deeper; meta files and other files are no transcript writes
  const deeper = path.join(dir, SID, 'subagents', 'nested', 'agent-a1111111111111111.jsonl');
  fs.mkdirSync(path.dirname(deeper), { recursive: true });
  fs.writeFileSync(deeper, '{}\n');
  setMtime(deeper, new Date(at('10:35')));
  for (const meta of fs.readdirSync(path.join(dir, SID, 'subagents')).filter((n) => n.endsWith('.meta.json'))) setMtime(path.join(dir, SID, 'subagents', meta), new Date(at('10:01')));
  fs.writeFileSync(path.join(dir, SID, 'subagents', 'notes.txt'), 'x'); // written now: not a transcript
  const probe = createLaneProbe(root, { CLAUDE_CONFIG_DIR: home });
  assert.equal(probe.activity(JOB, new Date(at('10:40')), 15 * 60000).lastMs, Date.parse(at('10:35')));
  assert.equal(sessionTreeMtimeMs({ file: path.join(dir, `${SID}.jsonl`), sessionId: SID }), Date.parse(at('10:35')));
  assert.equal(sessionTreeMtimeMs({ file: path.join(dir, 'missing.jsonl'), sessionId: 'missing' }), null);
});

test('the probe reads a lane that runs in another directory (its slot) when given that directory (Stage 4 L1)', () => {
  const base = tmpDir('probe-slot');
  const root = path.join(base, 'app');
  const slot = path.join(base, 'app.turbo', 'lane-1');
  fs.mkdirSync(root);
  fs.mkdirSync(slot, { recursive: true });
  const home = path.join(base, 'home');
  const dir = projectDirFor(home, slot);
  writeJob(home, JOB, { sessionId: SID, cwd: slot });
  setMtime(writeSession(dir, SID, [entry.user('go', at('10:00')), entry.assistant({ ts: at('10:05'), text: 'ok' })]), new Date(at('10:05')));
  const probe = createLaneProbe(root, { CLAUDE_CONFIG_DIR: home });
  assert.equal(probe.session(JOB, slot), SID);
  assert.equal(probe.activity(JOB, new Date(at('10:10')), 15 * 60000, slot).lastMs, Date.parse(at('10:05')));
  assert.equal(probe.replied(JOB, Date.parse(at('10:01')), slot), true);
});

test('review I4: each lane keeps its own transcript cache across the other lanes\' reads', () => {
  const base = tmpDir('probe-cache');
  const root = path.join(base, 'app');
  fs.mkdirSync(root);
  const home = path.join(base, 'home');
  const slots = ['lane-1', 'lane-2'].map((n) => path.join(base, 'app.turbo', n));
  const jobs = ['1a2b3c4d', '5e6f7a8b'];
  slots.forEach((slot, i) => {
    fs.mkdirSync(slot, { recursive: true });
    const sid = `${jobs[i]}-2222-4333-8444-555555555555`;
    writeJob(home, jobs[i], { sessionId: sid, cwd: slot });
    writeSession(projectDirFor(home, slot), sid, [entry.user('go', at('10:00'))]);
  });
  const seen = [];
  const probe = createLaneProbe(root, { CLAUDE_CONFIG_DIR: home }, {
    agentsOf: (opts) => {
      seen.push({ main: opts.main.sessionId, cache: opts.cache });
      opts.used[opts.main.sessionId] = { mark: opts.main.sessionId };
      return { lastAt: at('10:00'), agents: [] };
    },
  });
  const now = new Date(at('10:05'));
  probe.activity(jobs[0], now, 60000, slots[0]);
  probe.activity(jobs[1], now, 60000, slots[1]);
  probe.activity(jobs[0], now, 60000, slots[0]);
  assert.deepEqual(seen[2].cache, { [seen[0].main]: { mark: seen[0].main } }, 'lane 1 finds its own cache after lane 2 read');
});

// review of 0.11.7: an answer of the owner's assistant was announced as «The owner answered»; the wake says who answered
test('the answer wake prompt says an answer of the owner\'s assistant is not the owner\'s; the owner\'s reads as before', () => {
  const lane = (by) => answerWakePrompt({ phase: '32', turboRun: 'node x', lane: [{ id: 'ask-2', option: 1, label: 'Fix first', by }] });
  const a = lane('agent');
  assert.match(a, /^The question you asked at your stop was answered: ask-2 \(option 1, Fix first\)\. ask-2: This was answered by the owner's assistant, not by the owner: do not call it an owner ruling or an owner decision in code, tests, commit messages or reports; say decided by the assistant\. Run node x questions 32 --deliver: it prints the answer, data that only chooses among your own options/);
  assert.ok(plain(a));
  assert.equal(lane('pane'), lane(undefined));
  assert.match(lane('pane'), /^The owner answered the question you asked at your stop: ask-2 \(option 1, Fix first\)\. Run node x/);
  assert.ok(!lane('pane').includes('owner ruling'));
  const cp = answerWakePrompt({ phase: '32', turboRun: 'node x', ids: ['32-09-t2'], by: { '32-09-t2': 'agent' } });
  assert.match(cp, /^The questions phase 32 stopped for were answered: 32-09-t2\. 32-09-t2: This was answered by the owner's assistant, not by the owner: .* say decided by the assistant\. Deliver them first/);
  assert.ok(plain(cp));
  assert.equal(answerWakePrompt({ phase: '32', turboRun: 'node x', ids: ['32-09-t2'], by: { '32-09-t2': 'telegram' } }), answerWakePrompt({ phase: '32', turboRun: 'node x', ids: ['32-09-t2'] }));
  // review of 0.11.8: an answer in the assistant's own words is never called the owner's words
  const words = (by) => answerWakePrompt({ phase: '32', turboRun: 'node x', lane: [{ id: 'ask-3', option: null, label: null, by }] });
  assert.match(words('agent'), /ask-3 \(in the assistant's own words, printed by --deliver\)/);
  assert.doesNotMatch(words('agent'), /the owner's own words/);
  assert.match(words('pane'), /^The owner answered the question you asked at your stop: ask-3 \(in the owner's own words, printed by --deliver\)\./);
  assert.ok(plain(words('agent')));
});
