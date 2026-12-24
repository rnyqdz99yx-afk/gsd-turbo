import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as pane from '../mod/hooks/view-model.mjs';
import { P, freshLanes, lanesHarness } from './helpers/lanes.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { AGENT, AGENT2, entry, projectDirFor, setMtime, writeAgent, writeJob, writeSession } from './helpers/transcripts.mjs';
import { parseAgents } from '../lib/claude.mjs';
import { msg } from '../lib/messages.mjs';
import * as runStatus from '../lib/run-status.mjs';
import { statusWords } from '../lib/status-words.mjs';
import { tick } from '../lib/supervisor.mjs';
import { buildView, formatView } from '../lib/view.mjs';
import { recordFacts } from '../lib/wait.mjs';
import * as wake from '../lib/wake.mjs';

// #55 (a live run of 2026-12-24, Claude Code 2.1.358): two prep sessions stood still although they ran in bypass mode. A
// background helper of each had sent a long command that ends in an rm with a glob under a variable; Claude Code asks
// before such a delete there too, a helper in the background has no time limit for the answer, and nobody sees the prompt
// of a background session. claude agents --json said it, and nothing read it.
const WAITS = { state: 'blocked', status: 'waiting', waitingFor: 'permission prompt' };
const WORKS = { state: 'working', status: 'busy', waitingFor: '' };
const ASKED = 'rm -rf "$OUT"/{a,b}*';

// One lane (a phase, or the prep beside it) whose helper asks: h.asks() starts the prompt, h.tick(min) goes on.
async function lane(kind = 'phase') {
  const prep = kind === 'prep';
  const h = lanesHarness({ phases: prep ? [P('1'), P('2', ['1'])] : [P('1')], ...(prep ? { jobs: () => [{ kind: 'prep', phase: '2' }] } : {}) });
  const key = prep ? 'prep-2' : '1';
  const calm = () => ({ lastMs: Date.parse(h.at()), active: 0, calls: [] });
  let s = null;
  h.live = null;
  h.asked = null;
  h.ctx.deps.lanes.activity = (id) => (h.live && id === s?.lanes[key]?.sessionId ? h.live : calm());
  h.ctx.deps.lanes.asked = () => h.asked;
  h.tick = async (min = 0) => {
    h.advance(min);
    s = await tick(s ?? freshLanes(), h.ctx);
    return s.lanes[key];
  };
  h.id = (await h.tick()).sessionId;
  h.set = (state) => Object.assign(h.agentOf(key), state);
  h.asks = (what = ASKED, id = 'toolu_rm') => {
    h.set(WAITS);
    const startMs = Date.parse(h.at());
    h.live = { lastMs: startMs, active: 1, calls: [{ id, tool: 'Bash', startMs, timeoutMs: 600000, file: 'x' }] };
    h.asked = what === null ? null : { ids: [id], what };
  };
  h.state = () => s;
  return h;
}
const told = (h) => h.notes.filter((n) => n.key === 'lanePermission').map((n) => n.vars);

test('claude agents --json: what a session waits for is read; only an open permission prompt of a live process counts', () => {
  const { asksPermission } = runStatus;
  const at = { kind: 'background', id: 'b1a2c3d4', cwd: '/w', startedAt: 1 };
  const [asks, ended] = parseAgents(JSON.stringify([{ ...at, pid: 7, ...WAITS }, { ...at, id: 'b2', state: 'blocked' }]));
  assert.equal(asks.waitingFor, 'permission prompt');
  assert.equal(asksPermission(asks), true);
  assert.equal(asksPermission(ended), false, 'a turn that ended waits for nobody\'s permission');
  assert.equal(asksPermission({ ...WAITS, waitingFor: 'input needed' }), false);
  assert.equal(asksPermission({ ...WAITS, status: 'busy' }), false);
  assert.equal(asksPermission(undefined), false);
});

test('a phase session at a permission prompt is named at once with the command that asks, then woken once with the advice; the same command asked again is told, never woken for', async () => {
  const h = await lane();
  h.advance(1);
  h.asks();
  let l = await h.tick();
  assert.ok(h.logs.includes(`phase 1: session ${h.id} waits on a permission prompt nobody can see: ${ASKED}`), h.logs.join('\n'));
  assert.deepEqual([l.prompt.since, l.prompt.what, l.prompt.told], [h.at(), ASKED, false]);
  l = await h.tick(2);
  assert.deepEqual([h.resumed.length, h.notes.length], [0, 0], 'Claude Code refuses a prompt of the session\'s own by itself after two minutes');
  l = await h.tick(1);
  assert.deepEqual(h.resumed.map((r) => r.prompt), [`${wake.permissionWakeText({ minutes: 3, what: ASKED })} ${wake.stallWakePrompt({ phase: '1', turboRun: 'node x', mode: 'full' })}`]);
  assert.deepEqual([l.prompt.since, l.prompt.woke], [null, [ASKED]]);
  assert.deepEqual(h.notes, [], 'turbo dealt with it: nobody is told');
  // the session goes on; later a helper asks the very same again
  h.set(WORKS);
  l = await h.tick(1);
  assert.equal(l.prompt.since, null);
  h.asks(ASKED, 'toolu_again');
  await h.tick(1);
  for (let i = 0; i < 6; i++) l = await h.tick(5);
  assert.equal(h.resumed.length, 1, 'never a second time for one command');
  assert.deepEqual(told(h), [{ phase: '1', id: h.id, kind: 'delete', next: 'again' }], 'told once');
  assert.equal(l.prompt.told, 'stands');
  assert.deepEqual(h.notes.map((n) => n.key), ['lanePermission'], 'no other notice hides the cause');
  // somebody answered it: nothing of it is left but the command; another command is woken for
  h.set(WORKS);
  l = await h.tick(1);
  assert.deepEqual([l.prompt.since, l.prompt.told, l.prompt.woke], [null, false, [ASKED]]);
  h.asks('rm -rf "$TMP"/*', 'toolu_other');
  await h.tick(1);
  await h.tick(4);
  assert.equal(h.resumed.length, 2);
  assert.match(h.resumed[1].prompt, /rm -rf \$TMP\/\*/);
});

test('a prep session is woken the same way and resumes its job; when the transcripts do not show the command it is woken once without it', async () => {
  const h = await lane('prep');
  h.advance(1);
  h.asks(null);
  await h.tick();
  assert.ok(h.logs.includes(`lane prep-2: session ${h.id} waits on a permission prompt nobody can see (its transcripts do not show which command asks)`), h.logs.join('\n'));
  h.live.calls = [];
  await h.tick(3);
  assert.deepEqual(h.resumed.map((r) => [r.id, r.prompt]), [[h.id, `${wake.permissionWakeText({ minutes: 3 })} Wake permission prep 2`]]);
  h.asks(null);
  h.live.calls = [];
  await h.tick(1);
  await h.tick(30);
  assert.equal(h.resumed.length, 1);
  assert.deepEqual(told(h).map((v) => [v.phase, v.kind]), [['2 (prep)', '']]);
});

test('while other work of the lane goes on nothing is stopped: the prompt is told once, and the wake waits until the rest is silent', async () => {
  const h = await lane();
  h.advance(1);
  h.asks();
  const rm = h.live.calls[0];
  h.live.calls = [rm, { id: 'toolu_build', tool: 'Bash', startMs: Date.parse(h.at()), timeoutMs: 1800000, file: 'y' }];
  await h.tick();
  const l = await h.tick(4);
  assert.equal(h.resumed.length, 0, 'a wake would end the command of the other helper');
  assert.deepEqual(told(h).map((v) => v.next), ['later']);
  assert.equal(l.prompt.told, 'later');
  await h.tick(10);
  assert.equal(told(h).length, 1);
  // the other helper's command came back and it wrote its last words
  h.live = { lastMs: Date.parse(h.at()), active: 1, calls: [rm] };
  await h.tick(2);
  assert.equal(h.resumed.length, 0);
  await h.tick(1);
  assert.equal(h.resumed.length, 1);
});

test('a lane under a supervisor in safe mode is never woken for a prompt: the owner is told once', async () => {
  const h = await lane();
  h.ctx.mode = 'safe';
  h.advance(1);
  h.asks();
  await h.tick();
  await h.tick(3);
  const l = await h.tick(20);
  assert.equal(h.resumed.length, 0);
  assert.deepEqual(h.notes.map((n) => [n.key, n.vars.next]), [['lanePermission', '']]);
  assert.equal(l.prompt.told, 'stands');
});

// a stricter lane_permission_mode is the user's own wish to be asked: turbo never tells a session to do without a command
test('with a lane_permission_mode that asks on purpose the prompt is the owner\'s: told at once, never woken for', async () => {
  const h = await lane();
  h.ctx.config.lane_permission_mode = 'acceptEdits';
  h.advance(1);
  h.asks('npm publish');
  const l = await h.tick();
  assert.deepEqual(told(h).map((v) => [v.kind, v.next]), [['npm', '']]);
  assert.equal(l.prompt.told, 'stands');
  await h.tick(30);
  assert.deepEqual([h.resumed.length, h.notes.length], [0, 1]);
});

test('the bounds of a wake:the background service down counts nothing; a new session keeps what the lane was woken for; a prompt left when the lane recorded its stop is no wait', async () => {
  const h = await lane();
  h.advance(1);
  h.asks();
  await h.tick();
  const { stop } = h.ctx.deps.claude;
  h.ctx.deps.claude.stop = () => { throw Object.assign(new Error('the background service may be restarting'), { daemonDown: true }); };
  let l = await h.tick(3);
  assert.deepEqual([h.resumed.length, l.prompt.woke, l.prompt.what], [0, [], ASKED]);
  h.ctx.deps.claude.stop = stop;
  h.ctx.deps.claude.resume = () => 'Resumed.\n';
  l = await h.tick(1);
  assert.equal(h.launched.length, 2, 'the session did not wake: a new one');
  assert.deepEqual([l.sessionId, l.prompt.id, l.prompt.woke, l.prompt.since], ['s2', 's2', [ASKED], null]);
  h.asks();
  l = await h.tick(1);
  assert.equal(l.prompt.since, h.at());
  runStatus.writeLaneStatus(h.root, '1', 'needs-owner', { reason: 'a login only you can do', at: h.at() });
  l = await h.tick(10);
  assert.equal(l.prompt.since, null);
  assert.deepEqual(h.notes.map((n) => n.key), ['laneNeedsOwner']);
});

// Claude Code writes the call before it asks, and nothing after it: the entry looks like a command at work.
test('the probe names the command that asks from the calls in flight: the delete among them, wherever in a long command; one of an earlier run, a helper\'s wait and a tie name nobody', () => {
  const base = tmpDir('asks');
  const root = path.join(base, 'app');
  fs.mkdirSync(root);
  const home = path.join(base, 'home');
  const dir = projectDirFor(home, root);
  const JOB = '1a2b3c4d';
  const SID = `${JOB}-2222-4333-8444-555555555555`;
  const at = (hhmm) => `2026-01-01T${hhmm}:00.000Z`;
  writeJob(home, JOB, { sessionId: SID, cwd: root });
  writeSession(dir, SID, [entry.user('go', at('10:00')), entry.launched('toolu_a', AGENT, at('10:01')), entry.launched('toolu_b', AGENT2, at('10:01'))]);
  const bash = (command, ts, id) => entry.assistant({ ts, sidechain: true, tool: { name: 'Bash', id, input: { command, timeout: 600000 } } });
  const secret = `ghp_${'a1B2'.repeat(9)}`;
  const long = `cd build && node scripts/check.mjs --all --report out.json > out.txt 2>&1; tail -5 out.txt; rm -rf "$OUT"/{a,b}*.json`;
  const agent = (id, ...calls) => writeAgent(dir, SID, id, [entry.agentUser(id, 'task', at('10:01')), ...calls]);
  const probe = wake.createLaneProbe(root, { CLAUDE_CONFIG_DIR: home });
  const asked = (since = '10:00') => probe.asked(probe.activity(JOB, new Date(at('10:12')), 15 * 60000).calls, Date.parse(at(since)));
  agent(AGENT, bash(long, at('10:05'), 'toolu_rm'));
  agent(AGENT2, bash('npm test', at('10:03'), 'toolu_test'));
  assert.deepEqual(asked(), { ids: ['toolu_rm'], what: 'rm -rf "$OUT"/{a,b}*.json' });
  assert.equal(asked('10:06'), null, 'both calls are from before the last wake: their session was stopped');
  // no delete: two commands name nobody, one alone is the one that asks
  agent(AGENT, bash('git rm -q old.txt && docker run --rm app', at('10:05'), 'toolu_c'));
  assert.equal(asked(), null);
  assert.deepEqual(asked('10:04'), { ids: ['toolu_c'], what: 'git rm -q old.txt && docker run --rm app' });
  // a secret never leaves the transcript
  agent(AGENT, bash(`rm -rf "$D"/* ${secret}`, at('10:05'), 'toolu_s'));
  assert.ok(!asked().what.includes(secret), asked().what);
  // the session waits for its helper: that call asks nothing
  writeSession(dir, SID, [entry.dispatch('toolu_x', 'gsd-planner', 'plan', 'p', at('10:06'))]);
  agent(AGENT, entry.assistant({ ts: at('10:05'), text: 'done', sidechain: true }));
  agent(AGENT2, entry.assistant({ ts: at('10:05'), text: 'done', sidechain: true }));
  assert.equal(asked(), null);
});

test('the wake text: the command as a plain argv value, never run again, the step without it, nothing deleted', () => {
  const p = wake.permissionWakeText({ minutes: 55, what: 'rm -rf "$OUT%"/{a,b}*' });
  assert.ok(!/["%]/.test(p) && !p.startsWith('-'), p);
  for (const n of ['waited 55 minutes', 'rm -rf $OUT/{a,b}*', 'Never run it again', 'leave the subagent that sent it stopped', 'without that command', 'temporary files stay where they are']) assert.ok(p.includes(n), n);
  assert.match(wake.permissionWakeText({ minutes: 1 }), /^A command waited 1 minute for a permission/);
});

test('the pane, the live view and turbo-run status name the prompt while the supervisor runs; the pane asks for the user only once turbo can do no more', () => {
  const root = path.join(tmpDir('asks-view'), 'app');
  fs.mkdirSync(path.join(root, '.planning', 'turbo', 'run'), { recursive: true });
  const now = new Date('2026-01-01T11:00:00Z');
  const laneOf = (prompt) => ({ key: '1', job: 'phase', phase: '1', slot: 1, slotPath: root, sessionId: 's1abcdef', launchedAt: '2026-01-01T10:00:00Z', restarts: 0, notified: {}, mode: 'full', prompt });
  const view = (prompt, { running = true, lang = 'en', lead = false } = {}) => ({
    ...buildView({ root, sup: { pid: 1, lanes: { 1: laneOf(prompt) }, updatedAt: now.toISOString() }, running, env: { CLAUDE_CONFIG_DIR: path.join(root, 'home') }, now, commits: () => [], agents: false }),
    ui: { lang, lead, refreshSeconds: 3, utcOffsetMinutes: 0 },
  });
  const prompt = { id: 's1abcdef', since: '2026-01-01T10:48:00Z', call: 'toolu_rm', what: ASKED, told: false, woke: [], at: null };
  assert.deepEqual(view(prompt).lanes[0].prompt, { since: prompt.since, what: ASKED, stands: false });
  const shown = (v) => {
    const text = formatView(v);
    assert.equal(text, pane.paneLines(pane.render(v)).join('\n'), 'the pane says the same');
    return text;
  };
  for (const lang of ['en', 'ru']) {
    const calm = shown(view(prompt, { lang }));
    assert.match(calm, /12.*: rm -rf "\$OUT"\/\{a,b\}\*/, lang);
    assert.ok(!calm.includes('claude attach'), 'turbo wakes the session by itself');
    const stands = { ...prompt, told: 'stands' };
    assert.ok(shown(view(stands, { lang })).includes('claude attach s1abcdef'), lang);
    assert.ok(!/claude attach|turbo-run/.test(shown(view(stands, { lang, lead: true }))), lang);
  }
  assert.equal(view({ ...prompt, id: 'other' }).lanes[0].prompt, null, 'a prompt of a session the lane no longer runs');
  assert.equal(view({ ...prompt, since: null }).lanes[0].prompt, null, 'answered');
  assert.equal(view(prompt, { running: false }).lanes[0].prompt, null, 'no supervisor looks: nothing is known');
  assert.match(statusWords(false).permission(ASKED, 's1abcdef', prompt.since), /nobody can see: rm -rf .*claude attach s1abcdef/);
  assert.match(statusWords(true).permission('', 's1abcdef', prompt.since), /nobody can see; .*Claude/);
});

test('turbo-run wait: a prompt somebody was told of is an event of its own, never «ended its turn without a result»', async () => {
  const h = await lane();
  h.ctx.mode = 'safe';
  h.advance(1);
  h.asks();
  await h.tick();
  const facts = () => recordFacts(h.root, { sup: { pid: 1, runStartedAt: h.at(), ...h.state(), finished: false, halted: false }, alive: true }).facts;
  assert.deepEqual(facts(), []);
  const l = await h.tick(3);
  await h.tick(30);
  assert.deepEqual(facts().map((f) => f.key), [`prompt:1:${l.prompt.since}`]);
  assert.match(facts()[0].head, /^stop for the owner: phase 1: a command in its session waits for a permission nobody can see: rm -rf/);
  assert.match(facts()[0].lines.join('\n'), /without the command/);
});


// 0.13.1: the notice carried the first 80 characters of the command, and it goes to the desktop and to Telegram. The mask of
// secrets does not know every way a command carries a password, and no list of such ways is ever complete.
test('the notice names the kind of command alone, whatever the command carries; turbo-run status and the pane keep the command', async () => {
  const PW = 'hunter2x';
  const sent = async (command) => {
    const h = await lane();
    h.ctx.mode = 'safe';
    h.advance(1);
    h.asks(command);
    await h.tick();
    const l = await h.tick(3);
    assert.equal(l.prompt.what, command, 'the record status and the pane read');
    assert.equal(h.notes.length, 1);
    const { key, vars } = h.notes[0];
    const texts = ['en', 'ru'].flatMap((lang) => [false, true].map((lead) => msg(lang, key, vars, { lead }))).map((m) => `${m.title}\n${m.body}`);
    assert.ok(![JSON.stringify(vars), ...texts].some((t) => t.includes(PW)), `${command}\n${texts.join('\n')}`);
    return texts[0];
  };
  for (const [command, name] of [
    [`PGPASSWORD=${PW} psql app`, 'psql'],
    [`PGPASSWORD='my ${PW} word' /usr/bin/psql app`, 'psql'],
    [`mysql -p${PW} app`, 'mysql'],
    [`curl -u me:${PW} example.test`, 'curl'],
    [`git clone https://me:${PW}@example.test/x`, 'git'],
    [`rm -rf "$OUT"/* && deploy --password ${PW}`, 'a delete'],
  ]) assert.ok((await sent(command)).includes(`(${name})`), command);
  // where it does not read as a program after plain assignments, nothing of it is said
  for (const command of [`X="$(echo ${PW} x)" psql`, `X=$(echo ${PW} x) psql`, `PGPASSWORD="a ${PW}`, `KEY=${PW}`, `$(echo ${PW})`, `"${PW}" x`]) {
    assert.ok((await sent(command)).includes('background session, and nobody'), command);
  }
});

test('the notification, in both languages: the kind of command, what turbo does, where the command stands and where to answer; no command to type where Claude leads', () => {
  const vars = { phase: '5', id: 's1abcdef', kind: 'delete' };
  for (const [lang, kind] of [['en', '(a delete)'], ['ru', '(удаление файлов)']]) {
    const bodies = ['later', 'again', ''].map((next) => msg(lang, 'lanePermission', { ...vars, next }).body);
    assert.equal(new Set(bodies).size, 3);
    for (const b of bodies) assert.ok(b.includes(kind) && b.includes('turbo-run status') && b.includes('claude attach s1abcdef'), b);
    const unknown = msg(lang, 'lanePermission', { ...vars, kind: '', next: '' }).body;
    assert.ok(!/\(|undefined|\{/.test(unknown), unknown);
    const lead = msg(lang, 'lanePermission', { ...vars, next: 'again' }, { lead: true }).body;
    assert.ok(lead.includes(kind) && !/claude attach|turbo-run/.test(lead), lead);
  }
});

// The same lane over transcripts on disk, read by the real probe. h.main(...) writes the session's own transcript,
// h.helper(id, ...) a background helper's; h.t(min) is a time, in minutes from now.
async function diskLane() {
  const h = await lane();
  const cwd = h.state().lanes['1'].slotPath;
  const home = path.join(path.dirname(h.root), 'home');
  const sid = `${h.id}-2222-4333-8444-555555555555`;
  const dir = projectDirFor(home, cwd);
  writeJob(home, h.id, { sessionId: sid, cwd });
  h.ctx.deps.lanes = wake.createLaneProbe(h.root, { CLAUDE_CONFIG_DIR: home });
  h.t = (min = 0) => new Date(Date.parse(h.at()) + min * 60000).toISOString();
  const written = (file, entries) => setMtime(file, new Date(entries.at(-1).timestamp));
  h.main = (...entries) => written(writeSession(dir, sid, entries), entries);
  h.helper = (id, ...entries) => written(writeAgent(dir, sid, id, entries), entries);
  h.nested = (id, parentAgentId, ...entries) => written(writeAgent(dir, sid, id, entries, { agentType: 'general-purpose', spawnDepth: 2, parentAgentId }), entries);
  h.advance(1);
  h.began = [entry.user('go', h.t()), entry.launched('toolu_a', AGENT, h.t()), entry.launched('toolu_b', AGENT2, h.t()), ends('Two helpers work.', h.t())];
  h.main(...h.began);
  return h;
}
const stopping = (e, stop_reason) => ({ ...e, message: { ...e.message, stop_reason } });
const ends = (text, ts) => stopping(entry.assistant({ ts, text }), 'end_turn');
const calls = (command, ts, id, timeout = 600000) => stopping(entry.assistant({ ts, sidechain: true, tool: { name: 'Bash', id, input: { command, timeout } } }), 'tool_use');
const answered = (id, ts) => ({ ...entry.toolResult(id, 'ok', ts), isSidechain: true });
const TESTS = 'npm test > out.txt 2>&1; tail -5 out.txt; rm out.txt';

// Claude Code writes a message only once it is whole: while the model thinks, or writes a long file, nothing is written.
test('a wake never cuts off a helper, or the session itself, that waits for the model\'s answer: longer than three silent minutes is common; one silent for stall_minutes holds it no longer', async () => {
  for (const who of ['helper', 'session']) {
    const h = await diskLane();
    const thinks = [entry.agentUser(AGENT2, 'task', h.t()), calls('cat a.js', h.t(), 'toolu_cat'), answered('toolu_cat', h.t())];
    h.helper(AGENT, entry.agentUser(AGENT, 'task', h.t()), calls(ASKED, h.t(), 'toolu_rm'));
    if (who === 'helper') h.helper(AGENT2, ...thinks);
    else h.main(...h.began, entry.note(AGENT2, 'completed', h.t()));
    h.set(WAITS);
    await h.tick();
    await h.tick(4);
    assert.equal(h.resumed.length, 0, who);
    assert.deepEqual(told(h).map((v) => v.next), ['later'], who);
    if (who === 'helper') {
      // its answer came after eight minutes, and it ended its turn
      h.helper(AGENT2, ...thinks, calls('node -e 1', h.t(4), 'toolu_n'), answered('toolu_n', h.t(4)), { ...ends('Done.', h.t(4)), isSidechain: true });
      await h.tick(6);
      assert.equal(h.resumed.length, 0, 'three silent minutes after its last word');
      await h.tick(1);
    } else {
      await h.tick(10);
      assert.equal(h.resumed.length, 0);
      await h.tick(1);
    }
    assert.equal(h.resumed.length, 1, `${who}: a prompt nobody answers ends in a wake`);
    assert.ok(h.resumed[0].prompt.includes('rm -rf $OUT/{a,b}*'), h.resumed[0].prompt);
  }
});

test('work of the lane is also a nested helper that waits for the model, and a call with no time limit; a helper that only waits for its own is none', async () => {
  const NESTED = 'a333333333333333a';
  const other = {
    nested: (h) => h.nested(NESTED, AGENT2, entry.agentUser(NESTED, 'look', h.t())),
    fetch: (h) => h.nested(NESTED, AGENT2, entry.agentUser(NESTED, 'look', h.t()), stopping(entry.assistant({ ts: h.t(), sidechain: true, tool: { name: 'WebFetch', id: 'toolu_w', input: { url: 'https://example.test' } } }), 'tool_use')),
    // the nested helper is the one that asks
    none: (h) => h.nested(NESTED, AGENT2, entry.agentUser(NESTED, 'look', h.t()), calls(ASKED, h.t(), 'toolu_rm')),
  };
  for (const [what, begin] of Object.entries(other)) {
    const h = await diskLane();
    h.helper(AGENT2, entry.agentUser(AGENT2, 'task', h.t()), { ...entry.dispatch('toolu_n', 'general-purpose', 'look', 'look', h.t()), isSidechain: true });
    h.helper(AGENT, entry.agentUser(AGENT, 'task', h.t()), ...(what === 'none' ? [{ ...ends('Done.', h.t()), isSidechain: true }] : [calls(ASKED, h.t(), 'toolu_rm')]));
    begin(h);
    h.set(WAITS);
    await h.tick();
    await h.tick(3);
    assert.equal(h.resumed.length, what === 'none' ? 1 : 0, what);
    await h.tick(12);
    assert.equal(h.resumed.length, 1, `${what}: silent for stall_minutes, it holds the wake no longer`);
  }
});

test('two helpers each with a delete in flight: the one at work is not cut off, and the wake names the command that asks', async () => {
  // the test run removes its own output at its end; it began before the other helper asked
  const h = await diskLane();
  const run = [entry.agentUser(AGENT2, 'task', h.t()), calls(TESTS, h.t(), 'toolu_test', 1800000)];
  h.helper(AGENT2, ...run);
  h.helper(AGENT, entry.agentUser(AGENT, 'task', h.t(0.5)), calls(ASKED, h.t(0.5), 'toolu_rm'));
  h.set(WAITS);
  await h.tick(1);
  await h.tick(4);
  assert.equal(h.resumed.length, 0, 'the run of the tests would be ended');
  assert.deepEqual(told(h).map((v) => v.next), ['later']);
  // past the time limit of the one that asks, Claude Code would have ended a command at work: it is the one
  await h.tick(9);
  assert.deepEqual([h.resumed.length, h.state().lanes['1'].prompt.what, told(h).length], [0, ASKED, 1]);
  h.helper(AGENT2, ...run, answered('toolu_test', h.t()), { ...ends('Green.', h.t()), isSidechain: true });
  await h.tick(2);
  assert.equal(h.resumed.length, 0);
  await h.tick(2);
  assert.equal(h.resumed.length, 1);
  assert.ok(h.resumed[0].prompt.includes('rm -rf $OUT/{a,b}*') && !h.resumed[0].prompt.includes('out.txt'), h.resumed[0].prompt);

  // both ask: nobody can tell until their time limits are past, then the session is woken
  const both = await diskLane();
  both.helper(AGENT2, entry.agentUser(AGENT2, 'task', both.t()), calls('rm -rf "$A"/*', both.t(), 'toolu_1'));
  both.helper(AGENT, entry.agentUser(AGENT, 'task', both.t()), calls(ASKED, both.t(), 'toolu_2'));
  both.set(WAITS);
  await both.tick();
  await both.tick(12);
  assert.equal(both.resumed.length, 0);
  await both.tick(1);
  assert.equal(both.resumed.length, 1);

  // two deletes of one message: the second waits in line behind the first, and nobody else is there
  const one = await diskLane();
  const two = calls(ASKED, one.t(), 'toolu_1');
  two.message.content.push({ type: 'tool_use', id: 'toolu_2', name: 'Bash', input: { command: 'rm -rf "$B"/*' } });
  one.helper(AGENT, entry.agentUser(AGENT, 'task', one.t()), two);
  one.set(WAITS);
  await one.tick();
  await one.tick(3);
  assert.equal(one.resumed.length, 1);
});

test('a command that asks and is no delete, beside a test run with an rm in it: the run is not cut off, and the wake names the command past its time limit; a call left long before the prompt is not taken for it', async () => {
  const h = await diskLane();
  const run = [entry.agentUser(AGENT2, 'task', h.t()), calls(TESTS, h.t(), 'toolu_test', 1800000)];
  h.helper(AGENT2, ...run);
  h.helper(AGENT, entry.agentUser(AGENT, 'task', h.t()), calls('odd ((command', h.t(), 'toolu_odd'));
  h.set(WAITS);
  await h.tick();
  await h.tick(14);
  assert.deepEqual([h.resumed.length, h.state().lanes['1'].prompt.what], [0, 'odd ((command'], 'the run of the tests goes on for half an hour');
  h.helper(AGENT2, ...run, answered('toolu_test', h.t()), { ...ends('Green.', h.t()), isSidechain: true });
  await h.tick(3);
  assert.equal(h.resumed.length, 1);
  assert.ok(h.resumed[0].prompt.includes('odd ((command') && !h.resumed[0].prompt.includes('out.txt'), h.resumed[0].prompt);

  // a helper that was stopped in a delete an hour ago: nothing says that it ended
  const g = await diskLane();
  g.helper(AGENT2, entry.agentUser(AGENT2, 'task', g.t()), calls('rm -rf "$OLD"/*', g.t(), 'toolu_old'));
  g.advance(60);
  g.main(...g.began, ends('On.', g.t()));
  g.helper(AGENT, entry.agentUser(AGENT, 'task', g.t()), calls(ASKED, g.t(), 'toolu_rm', 3600000));
  g.set(WAITS);
  await g.tick();
  await g.tick(3);
  assert.equal(g.resumed.length, 1);
  assert.ok(g.resumed[0].prompt.includes('rm -rf $OUT/{a,b}*'), g.resumed[0].prompt);
});

// A wake ends every helper of the session, and nothing answers the call one was ended in: its transcript goes on looking
// like a command at work, up to its time limit.
async function wokenLane(timeout) {
  const h = await diskLane();
  h.helper(AGENT2, entry.agentUser(AGENT2, 'task', h.t()), { ...ends('Done.', h.t()), isSidechain: true });
  h.began.push(entry.note(AGENT2, 'completed', h.t()), ends('One helper works.', h.t()));
  h.main(...h.began);
  h.helper(AGENT, entry.agentUser(AGENT, 'task', h.t()), calls(ASKED, h.t(), 'toolu_rm', timeout));
  h.set(WAITS);
  await h.tick();
  await h.tick(3);
  assert.equal(h.resumed.length, 1);
  h.set(WORKS);
  h.began.push(entry.user('A command waited 3 minutes for a permission', h.t()));
  h.main(...h.began);
  await h.tick(0.5);
  return h;
}

test('a wake is followed by no second one when the time limit of the call it stopped passes: the session works on; a session that falls silent is woken as ever', async () => {
  // the session does the step itself and writes as it goes; the stopped call's time limit passes 9 minutes after the wake
  const works = await wokenLane(600000);
  works.main(...works.began, calls('node a.mjs', works.t(1), 'toolu_n'), answered('toolu_n', works.t(8)));
  await works.tick(9);
  assert.equal(works.resumed.length, 1, 'the working session would be stopped in the middle of its turn');
  await works.tick(13);
  assert.equal(works.resumed.length, 1);
  await works.tick(1);
  assert.equal(works.resumed.length, 2, 'a session silent for stall_minutes is woken as ever');
  assert.match(works.resumed[1].prompt, /nothing was written for 15 minutes/);
});

test('a new prompt after a wake does not wait for the call that wake stopped', async () => {
  const again = await wokenLane(3600000);
  again.helper(AGENT2, entry.agentUser(AGENT2, 'task', again.t()), calls('rm -rf "$TMP"/*', again.t(), 'toolu_new'));
  again.set(WAITS);
  await again.tick();
  await again.tick(3);
  assert.deepEqual([again.resumed.length, told(again)], [2, []]);
  assert.match(again.resumed[1].prompt, /rm -rf \$TMP\/\*/);
});

test('nor does the wait for the usage limit of a session that was woken out of a prompt', async () => {
  const limited = await wokenLane(3600000);
  limited.main(...limited.began, { ...entry.user('[Usage limit reached]', limited.t()), isMeta: true, usageLimitNote: 'wrap_up' }, ends('Wrapped up.', limited.t()));
  limited.set({ state: 'blocked', status: 'idle', waitingFor: '' });
  assert.equal((await limited.tick(0.5)).limit?.note, 'wrap_up', 'no helper works: the lane waits for the reset');
});

test('a session that could be neither stopped nor replaced goes on, and so does the command somebody then allowed', async () => {
  const h = await diskLane();
  h.helper(AGENT, entry.agentUser(AGENT, 'task', h.t()), calls('rm -rf "$OUT"/* && npm test', h.t(), 'toolu_rm', 3600000));
  h.set(WAITS);
  await h.tick();
  h.ctx.deps.claude.resume = () => 'Resumed.\n';
  h.ctx.deps.claude.rm = () => { throw new Error('claude rm failed: timed out'); };
  const l = await h.tick(3);
  assert.deepEqual([h.stopped.length > 0, h.launched.length, l.sessionId, l.prompt.woke.length], [true, 1, h.id, 1]);
  Object.assign(h.agentOf('1') ?? h.agents[0], WORKS);
  await h.tick(20);
  await h.tick(20);
  assert.deepEqual(h.logs.filter((x) => /; waking session/.test(x)).length, 1, h.logs.join('\n'));
});

// v0.13.2, where #55 met the work on lanes: a full test run Claude Code moved to the background at its timeout is no call in
// flight (its call was answered at once), so the wake out of a helper's prompt ended it.
test('a command the session left running in the background is work of the lane: the wake waits for its end, and for one that never ends stall_minutes at the longest', async () => {
  const h = await lane();
  const startMs = Date.parse(h.at());
  let runs = { command: 'npm test', startMs };
  h.ctx.deps.lanes.background = (id, sinceMs) => (runs && startMs >= sinceMs ? runs : null);
  h.advance(12);
  h.asks();
  await h.tick();
  await h.tick(4);
  assert.deepEqual([h.resumed.length, told(h).map((v) => v.next)], [0, ['later']], h.logs.join('\n'));
  await h.tick(5);
  assert.equal(h.resumed.length, 0);
  runs = null;
  await h.tick(1);
  assert.equal(h.resumed.length, 1, 'it ended: the session is woken');

  // a server somebody left running
  const s = await lane();
  s.ctx.deps.lanes.background = () => ({ command: 'npm run dev', startMs: Date.parse(s.at()) - 60000 });
  s.advance(1);
  s.asks();
  await s.tick();
  await s.tick(10);
  assert.equal(s.resumed.length, 0);
  await s.tick(5);
  assert.equal(s.resumed.length, 1, 'no prompt stands for longer than that');
});

test('the time the machine slept is no wait at a permission prompt: whatever the lane had at work gets its three minutes after the waking', async () => {
  const h = await lane();
  h.advance(1);
  h.asks();
  await h.tick();
  h.advance(480);
  h.ctx.wokeAt = Date.parse(h.at());
  await h.tick();
  await h.tick(2);
  assert.deepEqual([h.resumed.length, h.notes], [0, []], h.logs.join('\n'));
  await h.tick(1);
  assert.equal(h.resumed.length, 1);
});
