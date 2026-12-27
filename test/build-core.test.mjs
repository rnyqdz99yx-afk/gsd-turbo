import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildRig, claudeHome } from './helpers/build-fake.mjs';
import { compactPlan } from './helpers/slices.mjs';
import { BUILD_STEPS, HALT_KINDS, BuildFailed, LIMIT_RESUME_TEXT, adoptRound, distinctTests, envSign, haltQuestion, logTail, openBuild, ownerAsk, runStep, setStep, stepSession, stoppedWhy, takeAnswer } from '../lib/build.mjs';
import { NETWORK_RESUME_TEXT } from '../lib/headless.mjs';
import { writeLimitReset } from '../lib/limit-reset.mjs';
import { loadBuildState, reconcileBuildState, saveBuildState } from '../lib/build-queue.mjs';
import { runDir } from '../lib/paths.mjs';
import { askOwner, laneQuestion, liveAnswer, markDelivered, readAnswers, readQuestions } from '../lib/questions.mjs';
import { answerQuestion, laneDeliveryMessage } from '../lib/answers.mjs';
import { readLaneStatus } from '../lib/run-status.mjs';
import { wslOnly } from '../lib/which.mjs';

const H = claudeHome();
after(() => H.restore());
const NOW = new Date('2026-10-17T12:00:00Z');
const DISCUSS = `Read and execute x/workflows/discuss-phase-assumptions.md with the arguments "5 --auto".`;
const OQ = (options) => `Need you.\n## OWNER QUESTION\nQuestion: Which greeting should the bot use?\nContext: Two styles fit.\nOptions:\n${options}`;
const TWO = '1. Formal — Hello, Ann (recommended)\n2. Casual — Hi, Ann';

async function opened(t, script = {}) {
  const rig = await buildRig({ script });
  const ctx = await openBuild(rig.root, '5', { deps: rig.deps });
  t.after(() => ctx.release());
  return { ...rig, ctx };
}

test('setStep stamps the step and refuses unknown names', () => {
  const state = { steps: {}, step: 'begin' };
  assert.deepEqual(setStep(state, 'discuss', { state: 'skipped', why: 'CONTEXT.md exists' }, NOW), { state: 'skipped', why: 'CONTEXT.md exists', at: '2026-10-17T12:00:00.000Z' });
  assert.equal(state.step, 'begin');
  setStep(state, 'discuss', { state: 'running' }, NOW);
  assert.equal(state.step, 'discuss');
  assert.throws(() => setStep(state, 'plan', {}, NOW), /unknown build step: plan/);
  assert.throws(() => setStep(state, 'discuss', { state: 'later' }, NOW), /unknown step state: later/);
  assert.equal(BUILD_STEPS.length, 11);
});

test("B4's fields survive B2's save, load and reconcile", async (t) => {
  const { root, rel, write, commit, ctx } = await opened(t);
  const s0 = loadBuildState(runDir(root), '5');
  assert.deepEqual([s0.step, s0.steps, s0.slices, s0.info], ['begin', {}, {}, { name: 'Demo Feature', padded: '05' }]);
  ctx.state.base = commit('chore: x');
  setStep(ctx.state, 'begin', { state: 'done' }, NOW);
  setStep(ctx.state, 'slice', { state: 'running' }, NOW);
  saveBuildState(runDir(root), '5', ctx.state);
  const s1 = loadBuildState(runDir(root), '5');
  assert.deepEqual([s1.step, s1.steps, s1.base, s1.info], ['slice', ctx.state.steps, ctx.state.base, { name: 'Demo Feature', padded: '05' }]);
  write(`${rel}/05-01-PLAN.md`, compactPlan({ id: '05-01' }));
  write(`${rel}/05-02-PLAN.md`, compactPlan({ id: '05-02', files: ['src/b.js'], reqs: ['DEMO-02'] }));
  commit('docs: plans');
  const steps = structuredClone(ctx.state.steps);
  adoptRound(ctx, { round: 0 });
  assert.deepEqual(Object.entries(ctx.state.slices).map(([id, s]) => [id, s.state]), [['05-01', 'waiting'], ['05-02', 'waiting']]);
  assert.deepEqual(ctx.state.steps, steps);
  const { state } = reconcileBuildState(root, runDir(root), '5');
  assert.deepEqual(state.steps, steps);
  assert.equal(state.base, ctx.state.base);
});

test('stepSession runs a role under a machine slot and records its cost', async (t) => {
  const { root, f, ctx } = await opened(t);
  const r = await stepSession(ctx, { step: 'review', role: 'reviewer', effortKey: 'reviewer', agent: 'gsd-code-reviewer', prompt: 'x', cwd: root, key: '5-review' });
  const argv = f.calls()[0].argv;
  assert.equal(argv[argv.indexOf('--agent') + 1], 'gsd-code-reviewer');
  assert.equal(argv[argv.indexOf('--effort') + 1], 'xhigh');
  const settings = argv[argv.indexOf('--settings') + 1];
  assert.ok(settings.startsWith(path.join(H.home, 'turbo', 'tmp')), settings);
  const cost = JSON.parse(fs.readFileSync(path.join(runDir(root), 'cost-p5.json'), 'utf8'));
  const records = cost.sessions;
  assert.equal(records.length, 1);
  assert.deepEqual([records[0].step, records[0].role, records[0].sessionId], ['review', 'reviewer', r.sessionId]);
  const s = ctx.state.steps.review.session;
  assert.equal(s.id, r.sessionId);
  assert.ok(s.transcript && s.settings === settings);
  assert.equal(s.pid, null, 'an ended session keeps no pid');
  const slots = fs.readdirSync(path.join(H.home, 'turbo', 'sessions')).filter((n) => /^slot-/.test(n));
  assert.deepEqual(slots, []);
});

// #69: the verifier's test run could not end within its two hours; the next session was told nothing and was about to begin it again
test('each session is told its time limit; the one after a session turbo ended is told so, once, and where its record lies (#69)', async (t) => {
  const { root, ctx, lines } = await opened(t);
  const prompts = [];
  const ends = [];
  let n = 0;
  ctx.deps.runSession = async (o) => {
    prompts.push(o.prompt);
    o.onStart({ sessionId: `cut-${++n}`, pid: 4000 + n, transcript: path.join(root, `cut-${n}.jsonl`) });
    return { sessionId: `cut-${n}`, isError: true, exitCode: 1, result: null, accountStop: null, usage: {}, wallMs: 1, ...ends.shift() };
  };
  const again = (over = {}) => stepSession(ctx, { ...review(root), ...over });
  const session = () => ctx.state.steps.review.session;
  ends.push({ timedOut: true, waiting: 'a background command still running: npx vitest run (task b1)', left: ['4711 node'] });
  await again();
  assert.match(prompts[0], /^x\n\nTime limit: turbo ends this session 120 minutes after it began \(it is \d\d:\d\d by this computer's clock; [^\n]*split a long test run into parts[^\n]*\n$/);
  assert.deepEqual(session().cut, { why: 'limit', min: 120, waiting: 'a background command still running: npx vitest run (task b1)', left: ['4711 node'] });
  assert.ok(lines.some((l) => l.endsWith('warn: the reviewer session is over, and turbo could not end what it had started: 4711 node')), lines.join('\n'));
  // the next one, which goes silent
  ends.push({ stalled: true, waiting: null });
  await again();
  const record = path.join(root, 'cut-1.jsonl').split(path.sep).join('/');
  assert.ok(prompts[1].startsWith(`x\n\nAn earlier session had this same job: turbo ended it at its time limit of 120 minutes, without its answer, while it waited for a background command still running: npx vitest run (task b1). Of what it had started turbo could not end this: 4711 node. Its record is ${record} (`), prompts[1]);
  assert.match(prompts[1], / A result there counts only for code that has not changed since\. /);
  assert.match(prompts[1], /A run that did not finish in its time will not finish in yours: split it\.\nTime limit: /);
  assert.equal(session().after, 'limit', 'turbo-run status says it');
  ends.push({ isError: false, exitCode: 0, result: 'done' });
  await again();
  assert.match(prompts[2], /: turbo ended it after 15 minutes of silence, without its answer\. What it had started was ended with it, as far as turbo can tell\. Its record/);
  assert.equal(prompts[2].includes('split it.'), false);
  // that one ended by itself: the next look of the review has nothing to be told; nor has a session with another job
  await again();
  assert.equal(prompts[3].includes('An earlier session'), false);
  assert.equal(session().after, undefined);
  ends.push({ timedOut: true });
  await again();
  await again({ key: '5-fix-review', role: 'fixer' });
  assert.equal(prompts.at(-1).includes('An earlier session'), false);
  // the fixers of all red merges have one key: the red of another slice is another job
  const fixer = (about) => again({ key: '5-fix-red', role: 'fixer', about });
  for (const [about, told] of [['05-01', false], ['05-01', true], ['05-02', false]]) {
    ends.push({ timedOut: true });
    await fixer(about);
    assert.equal(prompts.at(-1).includes('An earlier session'), told, about);
  }
  // a builder's record says it too, for the row of its slice (0.13.10)
  const slice = ctx.state.slices['05-01'] = { state: 'dispatched', sessions: [], at: {} };
  for (const why of [undefined, 'limit']) {
    slice.state = 'dispatched';
    ends.push({ timedOut: true });
    await again({ step: 'build', role: 'builder', effortKey: 'builder', key: '5-05-01', slice: '05-01' });
    assert.equal(slice.sessions.at(-1).after, why);
  }
  // what a verifier did not run belongs into its report: nobody reads its last message
  assert.match(prompts[0], /write what was not run, as not verified, into what you hand in \(your report, your SUMMARY, your verdict\)/);
});

// #35 (turbo 0.11.10; journal 2026-12-05 02:55Z): a session the account's usage limit stopped napped until the time
// Claude Code named, though the owner had renewed the limit minutes after; nothing could end the wait. turbo-run
// limit-reset writes the owner's word (lib/limit-reset.mjs); the nap looks for it every few seconds. Here a session the
// limit stops (results, in order), a clock that only the naps move, and the word written at a nap (onNap).
const STOPPED = { sessionId: 'lim-1', isError: true, exitCode: 1, result: "You've hit your 5-hour limit · resets soon", accountStop: { kind: 'usage', limit: '5-hour', resets: 'soon' }, usage: {}, wallMs: 1 };
const FINISHED = { sessionId: 'lim-1', isError: false, exitCode: 0, result: 'done', accountStop: null, usage: {}, wallMs: 1 };
function limitSessions(ctx, { results, onNap = () => {} }) {
  let clock = Date.parse('2026-12-05T02:43:00.000Z');
  const resumes = [];
  const naps = [];
  Object.assign(ctx.deps, {
    now: () => new Date(clock),
    sleep: async (ms) => {
      naps.push(ms);
      clock += ms;
      onNap(clock, naps.length);
    },
    slot: async () => () => {},
    runSession: async (o) => {
      o.onStart({ sessionId: 'lim-1', pid: null, transcript: null });
      return results.shift();
    },
    resumeSession: async (id, text, o) => {
      resumes.push({ id, text, at: clock });
      o.onStart({ pid: null });
      return results.shift();
    },
  });
  return { resumes, naps, from: clock };
}
const review = (root) => ({ step: 'review', role: 'reviewer', effortKey: 'reviewer', agent: 'gsd-code-reviewer', prompt: 'x', cwd: root, key: '5-review' });

test('#35: limit-reset ends a session\'s usage-limit wait within a few seconds: the same session goes on, long before the named time', async (t) => {
  const { root, ctx, lines } = await opened(t);
  let said = null;
  const f = limitSessions(ctx, { results: [STOPPED, FINISHED], onNap: (clock, n) => { if (n === 3) said = writeLimitReset(root, new Date(clock)); } });
  const r = await stepSession(ctx, review(root));
  assert.equal(r.accountStop, null);
  assert.deepEqual(f.resumes.map((x) => [x.id, x.text]), [['lim-1', LIMIT_RESUME_TEXT]]);
  assert.equal(f.resumes[0].at, Date.parse(said.at), 'at its first look after the word');
  assert.ok(f.naps.length === 3 && f.naps.every((ms) => ms <= 5000), `it looks for the word every few seconds: ${f.naps}`);
  assert.ok(lines.some((l) => l.endsWith("step review: the owner said the account's usage limit has reset (turbo-run limit-reset); the same session goes on now instead of after 2026-12-05T02:58:00.000Z; this wait is not counted")), lines.join('\n'));
  assert.deepEqual(ctx.state.limitWaits, {});
});

// v0.13.2: a reset turbo cannot read was tried 8 times in 2 hours and then failed the step, days before the reset
test('a session whose usage limit names a reset turbo cannot read is tried again for days, and the wait says so', async (t) => {
  const { root, ctx, lines } = await opened(t);
  const seen = [];
  const told = [];
  ctx.deps.notify = async (config, key, vars) => told.push([key, vars]);
  const f = limitSessions(ctx, { results: [...Array(12).fill(STOPPED), { ...STOPPED, accountStop: { kind: 'usage', limit: 'weekly', resets: '9pm (UTC)' } }, FINISHED], onNap: () => seen.push(JSON.stringify(ctx.state.limitUnread ?? null)) });
  const r = await stepSession(ctx, review(root));
  assert.equal(r.accountStop, null);
  const gaps = f.resumes.map((x, i) => Math.round((x.at - (f.resumes[i - 1]?.at ?? Date.parse('2026-12-05T02:43:00.000Z'))) / 60000));
  assert.deepEqual(gaps.slice(0, 12), [15, 15, 15, 15, 60, 60, 60, 60, 60, 60, 60, 60]);
  assert.equal(new Date(f.resumes[12].at).toISOString(), '2026-12-05T21:01:00.000Z', 'a reset it can read is waited for as before');
  assert.deepEqual([seen[0], seen.at(-1)], ['{"step review":true}', '{}']);
  assert.deepEqual(told, [['accountWaits', { phase: '5', kind: 'limit' }]], 'the owner is told once it lasts longer than an hour');
  assert.equal(lines.filter((l) => l.endsWith('step review: turbo cannot read when that limit resets («soon»): it tries the session again at that time, then every hour, for about 8 days (renewed sooner: turbo-run limit-reset)')).length, 1, lines.join('\n'));
});

// #68 (a fixer's session of 1 h 50 min, a night without internet for 25 minutes: two sessions failed, a card was asked, its automatic
// answer was spent, and the build stood until somebody looked)
const REACH = "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)";
const NET = { kind: 'network', limit: null, resets: null, error: REACH };
const DOWN = { ...STOPPED, result: REACH, apiError: REACH, accountStop: NET };
// (the session of the report was in the last of its test runs)
const NETWORK_GOES_ON = `${NETWORK_RESUME_TEXT} No notice will come of a command you had left running in the background: look what became of it, and start it again when you still need it.`;
const START = Date.parse('2026-12-05T02:43:00.000Z');
const minutes = (f) => f.resumes.map((x, i) => Math.round((x.at - (f.resumes[i - 1]?.at ?? START)) / 6000) / 10);

test('#68: a session that could not reach the API waits for the network: the host is looked for every minute, and the same session goes on when it answers', async (t) => {
  const { root, ctx, lines } = await opened(t);
  const seen = [];
  const f = limitSessions(ctx, { results: [DOWN, FINISHED], onNap: () => seen.push(JSON.stringify([ctx.state.limitWaits, ctx.state.limitUnread, ctx.state.limitSince])) });
  const looks = [];
  ctx.deps.apiAnswers = async () => looks.push(+ctx.deps.now()) === 7;
  const r = await stepSession(ctx, review(root));
  assert.equal(r.accountStop, null);
  assert.deepEqual(f.resumes.map((x) => [x.id, x.text]), [['lim-1', NETWORK_GOES_ON]]);
  assert.deepEqual(looks.map((x) => (x - START) / 60000), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(f.resumes[0].at, looks.at(-1), 'at once');
  assert.deepEqual([...new Set(seen)], [JSON.stringify([{ 'step review': '2026-12-05T02:58:00.000Z' }, { 'step review': 'network' }, { 'step review': '2026-12-05T02:43:00.000Z' }])]);
  assert.deepEqual(ctx.state.limitWaits, {});
  assert.ok(lines.some((l) => l.endsWith(`step review: its session could not reach the API (${REACH}): it waits for the network since 2026-12-05T02:43:00.000Z and goes on in the same session once the API's host answers (looked for every minute), after 2026-12-05T02:58:00.000Z at the latest; not counted as a try`)), lines.join('\n'));
  assert.ok(lines.some((l) => l.endsWith("step review: the API's host answers again after 7 min; the same session goes on")), lines.join('\n'));
});

test('#68: where a look tells nothing (a proxy) the session is tried at growing gaps; the owner hears of it once, and the wait ends as that of a limit without a reset', async (t) => {
  const { root, ctx, lines } = await opened(t);
  const told = [];
  ctx.deps.notify = async (config, key, vars) => told.push([key, vars]);
  ctx.deps.apiAnswers = async () => false;
  ctx.deps.limitMaxWaits = 7;
  const f = limitSessions(ctx, { results: Array(20).fill(DOWN) });
  const r = await stepSession(ctx, review(root));
  assert.deepEqual([r.accountStop, minutes(f)], [NET, [15, 15, 15, 15, 60, 60, 60]]);
  assert.deepEqual(told, [['accountWaits', { phase: '5', kind: 'network' }]]);
  assert.equal(lines.filter((l) => /: it waits for the network since 2026-12-05T02:43:00\.000Z /.test(l)).length, 7, 'each wait says since when');
  assert.equal(lines.filter((l) => l.endsWith('step review: the same session tries to reach the API again')).length, 7);
});

test('#68: a look that was wrong is not believed twice in a row; a session that worked before the network went again has a new wait', async (t) => {
  const { root, ctx, lines } = await opened(t);
  const since = new Set();
  ctx.deps.apiAnswers = async () => true;
  const WORKED = { ...DOWN, usage: { output_tokens: 5 } };
  const f = limitSessions(ctx, { results: [WORKED, DOWN, DOWN, WORKED, FINISHED], onNap: () => since.add(ctx.state.limitSince['step review']) });
  assert.equal((await stepSession(ctx, review(root))).accountStop, null);
  // (the last one is the second outage of a session that committed nothing: it waits five minutes, though the host answers)
  assert.deepEqual(minutes(f), [1, 15, 1, 5]);
  assert.equal(lines.filter((l) => l.endsWith("it waits for the network since 2026-12-05T02:43:00.000Z and goes on in the same session after 2026-12-05T02:59:00.000Z (the API's host answers, but the session did not reach it); not counted as a try")).length, 1, lines.join('\n'));
  assert.deepEqual([...since], ['2026-12-05T02:43:00.000Z', '2026-12-05T03:00:00.000Z']);
  // not without end: each round of such a session uses tokens
  // (so it is of a line that cuts every answer, whether or not the run counted what the half answers used)
  const CUT = { ...DOWN, accountStop: { ...NET, reached: true } };
  for (const each of [WORKED, CUT]) {
    const g = limitSessions(ctx, { results: Array(20).fill(each) });
    assert.deepEqual((await stepSession(ctx, review(root))).accountStop, each.accountStop);
    const at = g.resumes.map((x, i) => Math.round((x.at - (g.resumes[i - 1]?.at ?? g.from)) / 60000));
    assert.deepEqual(at, [1, 5, 15, 30, 45, 60, 60, 60]);
  }
});

// (its eight outages were over in 17 minutes, and the card stood until the morning)
test('#68: a line that cuts every answer for 25 minutes, or for 3 hours, and then heals: the session goes on by itself, its waits longer each time', async (t) => {
  const { root, ctx, lines } = await opened(t);
  ctx.deps.apiAnswers = async () => true;
  const CUT = { ...DOWN, accountStop: { ...NET, reached: true } };
  for (const [bad, gaps] of [[25, [1, 5, 15, 30]], [180, [1, 5, 15, 30, 45, 60, 60]]]) {
    const seen = [];
    const f = limitSessions(ctx, { results: [CUT], onNap: () => seen.push(JSON.stringify(ctx.state.limitOutage?.['step review'] ?? null)) });
    const real = ctx.deps.resumeSession;
    ctx.deps.resumeSession = async (...a) => {
      await real(...a);
      return +ctx.deps.now() < f.from + bad * 60000 ? CUT : FINISHED;
    };
    assert.equal((await stepSession(ctx, review(root))).accountStop, null, `${bad} min`);
    assert.deepEqual(minutes(f), gaps, `${bad} min`);
    // the first is none of a row; the view reads the others here
    assert.deepEqual([seen[0], [...new Set(seen)].length], ['null', gaps.length], `${bad} min`);
    assert.deepEqual(ctx.state.limitWaits, {});
  }
  assert.ok(lines.some((l) => l.endsWith(`step review: its session lost its connection to the API (${REACH}), outage 2 of 8 with no progress between them: it goes on in the same session at 2026-12-05T02:49:00.000Z, once the API's host answers, after 2026-12-05T02:59:00.000Z at the latest; not counted as a try`)), lines.join('\n'));
  assert.ok(lines.some((l) => l.endsWith(`(${REACH}), outage 4 of 8 with no progress between them: it goes on in the same session at 2026-12-05T03:34:00.000Z; not counted as a try`)), lines.join('\n'));
});

test('#68: a commit of the session between two outages begins the count and the gaps again; limit-reset ends such a wait at once', async (t) => {
  const { root, ctx, write, commit } = await opened(t);
  ctx.deps.apiAnswers = async () => true;
  const CUT = { ...DOWN, accountStop: { ...NET, reached: true } };
  const f = limitSessions(ctx, { results: [CUT] });
  const real = ctx.deps.resumeSession;
  let n = 0;
  ctx.deps.resumeSession = async (...a) => {
    await real(...a);
    n += 1;
    if (n % 3 === 0) {
      write('src/work.js', `module.exports = ${n};\n`);
      commit(`fix(05): work ${n}`);
    }
    return n < 12 ? CUT : FINISHED;
  };
  assert.equal((await stepSession(ctx, review(root))).accountStop, null, 'twelve outages, never more than three of them with no progress between');
  assert.deepEqual(minutes(f), Array(4).fill([1, 5, 15]).flat());
  // the owner's word in the second outage's five minutes
  const g = limitSessions(ctx, { results: [CUT, CUT, FINISHED], onNap: (clock) => { if (g.resumes.length === 1 && clock >= g.resumes[0].at + 60000) writeLimitReset(root, new Date(clock)); } });
  assert.equal((await stepSession(ctx, review(root))).accountStop, null);
  assert.ok(g.resumes[1].at - g.resumes[0].at < 70000, String(g.resumes[1].at - g.resumes[0].at));
});

test("#68: limit-reset ends a wait for the network as well, and a usage limit after it waits for its own reset", async (t) => {
  const { root, ctx, lines } = await opened(t);
  ctx.deps.apiAnswers = async () => false;
  const f = limitSessions(ctx, { results: [DOWN, { ...STOPPED, accountStop: { kind: 'usage', limit: 'weekly', resets: '9pm (UTC)' } }, FINISHED], onNap: (clock, n) => { if (n === 3) writeLimitReset(root, new Date(clock)); } });
  assert.equal((await stepSession(ctx, review(root))).accountStop, null);
  assert.deepEqual(f.resumes.map((x) => x.text), [NETWORK_GOES_ON, LIMIT_RESUME_TEXT]);
  assert.equal(new Date(f.resumes[1].at).toISOString(), '2026-12-05T21:01:00.000Z');
  assert.ok(lines.some((l) => l.endsWith('step review: the owner ended the wait for the network (turbo-run limit-reset); the same session goes on now')), lines.join('\n'));
  assert.deepEqual([ctx.state.limitUnread, ctx.state.limitSince], [{}, {}]);
});

test('#35: a word from before a wait wakes nothing, and a wait the owner ended is not one of the waits allowed', async (t) => {
  const { root, ctx } = await opened(t);
  // a word from before the session's stop: the first wait goes on until the owner says it again
  writeLimitReset(root, new Date('2026-12-05T02:40:00.000Z'));
  ctx.deps.limitMaxWaits = 1;
  // the owner's word at the second nap; the limit is still on: the session stops again and waits its whole time
  const f = limitSessions(ctx, { results: [STOPPED, STOPPED, FINISHED], onNap: (clock, n) => { if (n === 2) writeLimitReset(root, new Date(clock)); } });
  const r = await stepSession(ctx, review(root));
  assert.equal(r.accountStop, null, 'one wait allowed, and the one the owner ended did not count');
  assert.deepEqual(f.resumes.map((x) => [x.text, new Date(x.at).toISOString()]), [
    [LIMIT_RESUME_TEXT, '2026-12-05T02:43:10.000Z'],
    [LIMIT_RESUME_TEXT, '2026-12-05T02:58:10.000Z'],
  ]);
  assert.deepEqual(ctx.state.limitWaits, {});
});

test('an owner question becomes a held card; its answer resumes the same session once', async (t) => {
  const { root, f, a, ctx } = await opened(t, { results: [OQ(TWO)] });
  const r = await stepSession(ctx, { step: 'discuss', role: 'discuss', effortKey: 'lane', prompt: DISCUSS, cwd: root, key: '5-discuss' });
  assert.equal(await ownerAsk(ctx, r, { step: 'discuss' }), 'asked');
  const [q] = readQuestions(root, '5');
  assert.deepEqual([q.id, q.held, q.state], ['ask-1', true, 'open']);
  assert.equal(readLaneStatus(root, '5'), null);
  assert.deepEqual([ctx.state.steps.discuss.state, ctx.state.steps.discuss.question, ctx.state.steps.discuss.session.id], ['owner', 'ask-1', r.sessionId]);
  assert.equal(await takeAnswer(ctx, 'ask-1'), null);
  answerQuestion({ root, phase: '5', id: 'ask-1', option: 2, by: 'pane', laneRunning: true });
  const resumed = await takeAnswer(ctx, 'ask-1');
  assert.equal(resumed.sessionId, r.sessionId);
  const card = readQuestions(root, '5').find((x) => x.id === 'ask-1');
  assert.deepEqual([card.state, card.delivery.path], ['delivered', 'lane']);
  const call = f.calls().at(-1);
  assert.deepEqual(call.argv.slice(-2), ['--resume', r.sessionId]);
  assert.equal(call.stdin, laneDeliveryMessage(card, liveAnswer(readAnswers(root, '5'), 'ask-1')));
  assert.equal(await takeAnswer(ctx, 'ask-1'), null);
  assert.equal(a.acts().length, 2);
});

test('an answer the run before died taking goes to the same session again, never a new question', async (t) => {
  const ctxText = '# Phase 5: Demo Feature - Context\n\n<decisions>\n## Implementation Decisions\n\n- **D-01:** greet\n</decisions>\n';
  const rig = await buildRig({ project: { context: false }, script: { results: [OQ(TWO)] } });
  const ctx = await openBuild(rig.root, '5', { deps: rig.deps });
  t.after(() => ctx.release());
  const r = await stepSession(ctx, { step: 'discuss', role: 'discuss', effortKey: 'lane', prompt: DISCUSS, cwd: rig.root, key: '5-discuss' });
  await ownerAsk(ctx, r, { step: 'discuss' });
  rig.a.set({ context: { path: '.planning/phases/05-demo/05-CONTEXT.md', text: ctxText } });
  answerQuestion({ root: rig.root, phase: '5', id: 'ask-1', option: 1, by: 'pane', laneRunning: true });
  // what takeAnswer leaves behind when the process dies during the continuation
  markDelivered(rig.root, '5', 'ask-1', 'lane');
  setStep(ctx.state, 'discuss', { state: 'running', answering: 'ask-1' });
  assert.equal(await runStep(ctx, 'discuss'), 'done');
  const calls = rig.f.calls();
  assert.equal(calls.length, 2, 'no new session');
  assert.deepEqual(calls[1].argv.slice(-2), ['--resume', r.sessionId]);
  assert.equal(calls[1].stdin, laneDeliveryMessage(readQuestions(rig.root, '5')[0], liveAnswer(readAnswers(rig.root, '5'), 'ask-1')));
  assert.deepEqual(readQuestions(rig.root, '5').map((q) => q.id), ['ask-1']);
  assert.equal(ctx.state.steps.discuss.answering, undefined);
});

test('a card of another session of the step is dropped, never answered into this one', async (t) => {
  const ctxText = '# Phase 5: Demo Feature - Context\n\n<decisions>\n## Implementation Decisions\n\n- **D-01:** greet\n</decisions>\n';
  const rig = await buildRig({ project: { context: false }, script: { context: { path: '.planning/phases/05-demo/05-CONTEXT.md', text: ctxText } } });
  const ctx = await openBuild(rig.root, '5', { deps: rig.deps });
  t.after(() => ctx.release());
  const q = askOwner(rig.root, '5', { question: 'Which greeting should the bot use?', context: '', options: [{ label: 'Formal', description: 'Hello, Ann' }, { label: 'Casual', description: 'Hi, Ann' }], recommended: 1 }, { keepRunning: true }).question;
  setStep(ctx.state, 'discuss', { state: 'owner', question: q.id, session: { id: 'b4000000-0000-4000-8000-000000000077', role: 'other', key: '5-other', cwd: rig.root } });
  assert.equal(await runStep(ctx, 'discuss'), 'done');
  const calls = rig.f.calls();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].argv.includes('--resume'), false);
  assert.deepEqual(readQuestions(rig.root, '5'), []);
});

test('a question the card refuses is rewritten once by the same session, then the step fails', async (t) => {
  const one = OQ('1. Formal — Hello, Ann (recommended)');
  const { root, f, ctx } = await opened(t, { results: [one, OQ(TWO)] });
  const r = await stepSession(ctx, { step: 'discuss', role: 'discuss', effortKey: 'lane', prompt: DISCUSS, cwd: root, key: '5-discuss' });
  await ownerAsk(ctx, r, { step: 'discuss' });
  assert.match(f.calls()[1].stdin, /^Your OWNER QUESTION could not be asked: a question needs 2 to 4 options/);
  assert.deepEqual(f.calls()[1].argv.slice(-2), ['--resume', r.sessionId]);
  assert.deepEqual(readQuestions(root, '5').map((q) => q.id), ['ask-1']);

  const bad = await opened(t, { results: [one, one] });
  const r2 = await stepSession(bad.ctx, { step: 'discuss', role: 'discuss', effortKey: 'lane', prompt: DISCUSS, cwd: bad.root, key: '5-discuss' });
  await assert.rejects(ownerAsk(bad.ctx, r2, { step: 'discuss' }), (err) => err instanceof BuildFailed && /owner question refused twice: /.test(err.message));
});

test('haltQuestion: plain words in the owner\'s language', () => {
  assert.deepEqual(haltQuestion('red', { phase: '5', lang: 'en' }), {
    question: 'Phase 5: the tests stay red after one fix. What should the build do?',
    // v0.8.1: never an empty context, even with no fact at hand; v0.9.2: and never a fact it does not have (it said
    // «The test run failed as a whole», which a card asked without facts cannot know)
    context: 'The build\'s log has the details.',
    details: [],
    header: 'Tests',
    options: [{ label: 'Try again', description: 'the build runs this step once more' }, { label: 'Stop here', description: 'the phase waits; `turbo-run resume 5` starts it again' }],
    recommended: 1,
  });
  assert.deepEqual(haltQuestion('review', { phase: '5', lang: 'en' }).options[1], { label: 'Go on', description: 'accept it as it is and go to the next step' });
  const ru = haltQuestion('red', { phase: '5', lang: 'ru' });
  assert.equal(ru.question, 'Фаза 5: тесты остаются красными после одного исправления. Что делать сборке?');
  assert.deepEqual(ru.options.map((o) => o.label), ['Ещё раз', 'Остановить']);
  for (const lang of ['en', 'ru']) {
    for (const kind of HALT_KINDS) assert.doesNotThrow(() => laneQuestion({ ...haltQuestion(kind, { phase: '5', lang }), phase: '5', id: 'ask-1', lang }), `${kind} ${lang}`);
  }
});

// v0.11.10: the review card at the phase's end says how many tests are still excused as red before the phase (the
// green test runs do not cover them), and names them in its details; the plain-words check takes it
test('haltQuestion: the review card counts the tests still excused as red before the phase and names them in its details', () => {
  const excused = ['test/smoke.test.js > loads every module', 'loads every module', 'test/temp.test.js > temp writes'];
  for (const lang of ['en', 'ru']) {
    const q = haltQuestion('review', { phase: '5', lang, facts: { findings: [{ code: 'CR-01', severity: 'critical', title: 'a leak' }], report: 'x/05-REVIEW.md', excused } });
    // (review of 0.11.10, F11: the merges' runs did not cover them; the phase's full run excuses none)
    assert.match(q.context, lang === 'en' ? /Tests red before this phase and still excused: 2; the test runs of its merges did not cover them, and the phase's full test run, later, excuses none of them\./ : /Тестов, красных ещё до этой фазы и всё ещё прощённых: 2; прогоны слияний их не покрывали, а полный прогон фазы позже не прощает ни одного из них\./);
    assert.ok(q.details.includes('still excused as red before this phase (2): test/smoke.test.js > loads every module; test/temp.test.js > temp writes'), q.details.join('\n'));
    assert.doesNotThrow(() => laneQuestion({ ...q, phase: '5', id: 'ask-1', lang }), lang);
  }
  assert.ok(!haltQuestion('review', { phase: '5', lang: 'en', facts: { findings: [] } }).context.includes('excused'));
});

// v0.6.1 (review): a card a session writes twice in the other language goes as it is, never fails the build
test('a card refused twice for the language alone is asked as it is, with a warning', async (t) => {
  const ru = 'Нужно.\n## OWNER QUESTION\nQuestion: Какое приветствие выбрать боту?\nContext: Подходят оба.\nOptions:\n1. Официальное — Здравствуйте, Анна (recommended)\n2. Простое — Привет, Анна';
  const { root, f, ctx } = await opened(t, { results: [ru, ru] });
  const r = await stepSession(ctx, { step: 'discuss', role: 'discuss', effortKey: 'lane', prompt: DISCUSS, cwd: root, key: '5-discuss' });
  assert.equal(await ownerAsk(ctx, r, { step: 'discuss' }), 'asked');
  assert.match(f.calls()[1].stdin, /^Your OWNER QUESTION could not be asked: the question is not in English: config\.lang is en/);
  assert.deepEqual(readQuestions(root, '5').map((q) => [q.id, q.question]), [['ask-1', 'Какое приветствие выбрать боту?']]);
  assert.match(fs.readFileSync(path.join(root, '.planning', 'turbo', 'logs', 'supervisor.log'), 'utf8'), /warn: an owner question is not in the owner's language \(the question is not in English/);
});

test('haltQuestion scope: try again, keep the fix, stop', () => {
  assert.deepEqual(haltQuestion('scope', { phase: '5', lang: 'en' }).options.map((o) => [o.label, o.description]), [['Try again', 'the build runs this step once more'], ['Go on', 'keep that fix as it is and test again'], ['Stop here', 'the phase waits; `turbo-run resume 5` starts it again']]);
  assert.deepEqual(haltQuestion('scope', { phase: '5', lang: 'ru' }).options.map((o) => o.label), ['Ещё раз', 'Дальше', 'Остановить']);
  // v0.11.0: the red of the phase as a whole (no slice left to clear it) is never told as one part's
  const whole = haltQuestion('scope', { phase: '5', lang: 'ru', facts: { slice: null, outside: ['x.js'], aside: true, variant: 'phase' } });
  assert.equal(whole.question, 'Фаза 5: чтобы починить тесты, которые части работы фазы сломали вместе, понадобились правки за пределами их файлов. Что делать сборке?');
  assert.ok(!whole.details.some((d) => d.startsWith('slice ')), whole.details.join(' | '));
});

// v0.8.1 (live runs 2026-11-11..13: «the known empty halt card»): every halt card says what the build knows
const HALT_FACTS = {
  checkout: { left: ['.planning/notes.md', 'src/a.js'], root: '/w/app' },
  slices: { problems: ['05-02 overlap: src/a.js is also in 05-01'] },
  slice: { slice: '05-02', reason: 'the builder wrote status: blocked', tries: 2, blocked: ['Blocked: needs `backend/test/fixtures/x.json` because the fixture lists the deleted file'], salvage: 'turbo-salvage/05-02-20261111T185620Z' },
  red: { now: ['backend/test/a.test.js > A1', 'A1', 'backend/test/a.test.js > A2', 'A2'], before: ['agent/test/t.test.js > trace 1', 'trace 1'], line: '✖ A1', log: 'D:/home/dev/run/build-p5/tests-retest-1.log', env: envSign('TypeError: fetch failed\n  cause: Error: bad port'), retested: true, step: 'build' },
  scope: { slice: '05-02', outside: ['src/other.js'], aside: true, kept: 'turbo-salvage/fix-05-02-20261111T085520Z' },
  review: { findings: [{ code: 'CR-01', severity: 'critical', title: 'check 6 probes a route that routes/admin.js does not have' }], report: '.planning/phases/05-demo/05-REVIEW.md' },
  verify: { score: '9/14', gaps: [{ status: 'failed', truth: 'SC1 / LIVE-02: the packaged exe passes the build gates' }], rounds: 2, report: '.planning/phases/05-demo/05-VERIFICATION.md' },
  security: { status: 'escalate', threatsOpen: 1, blocking: ['T-35-24'], fixed: false, variant: 'escalate', report: '.planning/phases/05-demo/05-SECURITY.md' },
  ci: { rounds: 2, run: '43702761554' },
  session: { role: 'verifier', step: 'verify', ended: 'exit 1', stderr: 'Error: cannot read D:/home/dev/x/y.js' },
  integrate: { files: ['src/a.js', 'src/b.js'] },
  commit: { reason: 'gsd-tools commit "docs(phase-5): verification": staging_failed', files: ['.planning/phases/05-demo/05-VERIFICATION.md'], lock: 'D:/w/app/.git/index.lock', why: 'a git that may hold it still runs: git commit (pid 4242)', said: null, root: 'D:/w/app' },
};

test('every halt card carries a plain context the questions module takes, technical details and a short title', () => {
  for (const lang of ['en', 'ru']) {
    for (const kind of HALT_KINDS) {
      for (const facts of [HALT_FACTS[kind], {}, null]) {
        const h = haltQuestion(kind, { phase: '5', lang, facts });
        assert.ok(h.context.trim(), `${kind} ${lang}: the context is never empty`);
        assert.ok(h.header && [...h.header].length <= 12, `${kind} ${lang}: a title of 12 characters at most`);
        // the plain-words check with the phase's plan ids: no id, file name or path in what the owner reads
        const q = laneQuestion({ ...h, phase: '5', id: 'ask-1', lang, planIds: ['05-01', '05-02'] });
        assert.equal(q.context, h.context);
        assert.equal(q.header, h.header);
        if (facts === HALT_FACTS[kind]) assert.ok(q.details.length, `${kind} ${lang}: details`);
        else assert.equal(q.details, undefined);
      }
    }
  }
});

// #36 (review of the fix): the plan card of a CONTEXT whose decisions GSD cannot read says in its context which ones,
// the colon they need and what each option does (the pane shows the context alone); the details hold the bullets, the
// file's path and GSD's message, before the problems
const UNREAD_MESSAGE = 'Decision coverage gate: decisions could not be fully parsed — one or more `- **D-NN ...**` bullets appear malformed. Unreadable ids: D-05-01, D-05-02.';
const FORM_LINE = 'the form GSD reads: - **D-01:** the decision (a title goes after the colon: - **D-01: Title.** the decision)';
const TAIL_EN = "Until then nothing checks that the work plan covers them, and a new plan does not change that. Other problems left in the plan: 1. Go on (recommended) keeps the plan as it is, without that check. Try again helps only once those lines are corrected in the phase's copy of that file (path in the details): the plan is then written again and checked. Stop here: the phase waits.";
const TAIL_RU = 'Пока их не прочитать, никто не проверит, что план работ их покрывает, и новый план этого не изменит. Других ошибок в плане: 1. «Дальше» (рекомендуется) берёт план как есть, без этой проверки. «Ещё раз» поможет, только если сначала исправить эти строки в копии файла у этой фазы (путь — в подробностях): тогда план составят заново и проверят. «Остановить»: фаза ждёт.';

test('the plan card of decisions GSD cannot read names them, the colon they need and what each option does, in both languages', () => {
  const unreadable = { file: '05-CONTEXT.md', ids: ['D-05-01', 'D-05-02'], bullets: ['- **D-05-01 Greet.** greet takes a name', '- **D-05-02** farewell prints bye'], message: UNREAD_MESSAGE, where: '/w/app/.planning/phases/05-demo/05-CONTEXT.md' };
  const facts = { problems: ['phase decisions: GSD cannot read 2 decision bullets of 05-CONTEXT.md: D-05-01, D-05-02', '05-01 tasks: no tasks'], unreadable };
  const en = haltQuestion('slices', { phase: '5', lang: 'en', facts, futile: true });
  assert.equal(en.context, `GSD cannot read 2 decisions in \`05-CONTEXT.md\`: \`D-05-01\`, \`D-05-02\`. Each needs a colon right after its number, as in \`- **D-01:** the decision\`. ${TAIL_EN}`);
  const ru = haltQuestion('slices', { phase: '5', lang: 'ru', facts, futile: true });
  assert.equal(ru.context, `GSD не может прочитать решения в \`05-CONTEXT.md\` (2): \`D-05-01\`, \`D-05-02\`. После номера каждого нужно двоеточие, как в \`- **D-01:** решение\`. ${TAIL_RU}`);
  for (const [lang, h] of [['en', en], ['ru', ru]]) {
    // the option the context calls recommended is the one the card recommends, with that label
    assert.equal(h.options[h.recommended - 1].label, lang === 'en' ? 'Go on' : 'Дальше', lang);
    assert.deepEqual(h.options.map((o) => o.label), lang === 'en' ? ['Try again', 'Go on', 'Stop here'] : ['Ещё раз', 'Дальше', 'Остановить'], lang);
    const q = laneQuestion({ ...h, phase: '5', id: 'ask-1', lang, planIds: ['05-01', '05-02'] });
    assert.equal(q.context, h.context, lang);
    assert.deepEqual(q.details, [
      'decisions GSD cannot read (2): D-05-01, D-05-02',
      'cannot read: - **D-05-01 Greet.** greet takes a name',
      'cannot read: - **D-05-02** farewell prints bye',
      FORM_LINE,
      'file: /w/app/.planning/phases/05-demo/05-CONTEXT.md',
      `GSD: ${UNREAD_MESSAGE}`,
      ...facts.problems,
    ], lang);
  }
  // one decision and no other problem: no count of other problems
  const one = haltQuestion('slices', { phase: '5', lang: 'en', facts: { problems: ['phase decisions: x'], unreadable: { ...unreadable, ids: ['D-03'], bullets: ['- **D-03.** x'] } }, futile: true });
  assert.equal(one.context, `GSD cannot read one decision in \`05-CONTEXT.md\`: \`D-03\`. Each needs a colon right after its number, as in \`- **D-01:** the decision\`. ${TAIL_EN.replace(' Other problems left in the plan: 1.', '')}`);
  const oneRu = haltQuestion('slices', { phase: '5', lang: 'ru', facts: { problems: ['phase decisions: x'], unreadable: { ...unreadable, ids: ['D-03'], bullets: ['- **D-03.** x'] } }, futile: true });
  assert.ok(!oneRu.context.includes('Других ошибок'), oneRu.context);
  // more than four: the first four and how many more; more than five bullets: five, and how many more
  const seven = { ...unreadable, ids: ['D-1', 'D-2', 'D-3', 'D-4', 'D-5', 'D-6', 'D-7'], bullets: [1, 2, 3, 4, 5, 6, 7].map((k) => `- **D-${k}** x`) };
  const s = haltQuestion('slices', { phase: '5', lang: 'en', facts: { problems: ['phase decisions: x'], unreadable: seven }, futile: true });
  assert.ok(s.context.startsWith('GSD cannot read 7 decisions in `05-CONTEXT.md`: `D-1`, `D-2`, `D-3`, `D-4` and 3 more. Each needs'), s.context);
  assert.ok(haltQuestion('slices', { phase: '5', lang: 'ru', facts: { problems: ['phase decisions: x'], unreadable: seven }, futile: true }).context.startsWith('GSD не может прочитать решения в `05-CONTEXT.md` (7): `D-1`, `D-2`, `D-3`, `D-4` и ещё 3. После'));
  assert.deepEqual(s.details.slice(1, 7), ['cannot read: - **D-1** x', 'cannot read: - **D-2** x', 'cannot read: - **D-3** x', 'cannot read: - **D-4** x', 'cannot read: - **D-5** x', 'and 2 more bullets GSD cannot read']);
  // no id known (an id grammar GSD does not read at all)
  const none = { file: '05-CONTEXT.md', ids: [], bullets: [], message: 'm' };
  const n = haltQuestion('slices', { phase: '5', lang: 'en', facts: { problems: ['phase decisions: x', '05-01 tasks: no tasks'], unreadable: none }, futile: true });
  assert.equal(n.context, `GSD cannot read the decisions in \`05-CONTEXT.md\`: each needs the form \`- **D-01:** the decision\`. ${TAIL_EN}`);
  const nRu = haltQuestion('slices', { phase: '5', lang: 'ru', facts: { problems: ['phase decisions: x', '05-01 tasks: no tasks'], unreadable: none }, futile: true });
  assert.equal(nRu.context, `GSD не может прочитать решения в \`05-CONTEXT.md\`: каждому нужен вид \`- **D-01:** решение\`. ${TAIL_RU}`);
  assert.deepEqual(n.details, [FORM_LINE, 'GSD: m', 'phase decisions: x', '05-01 tasks: no tasks']);
  // a plan card with no decisions problem says what it said before
  assert.equal(haltQuestion('slices', { phase: '5', lang: 'en', facts: { problems: ['05-01 tasks: no tasks'] }, futile: true }).context, 'Problems left in the work plan: 1. Go on takes the plan as it is. Try again would end the same way: not every problem is in what a new plan writes.');
});

test('the plan card of decisions GSD cannot read stays within a card\'s context for twelve long ids and a long file name', () => {
  const ids = Array.from({ length: 12 }, (_, i) => `D-123-AUTH-SESSION-${String(i + 1).padStart(2, '0')}`);
  const unreadable = { file: '123.45-a-rather-long-phase-name-for-the-test-CONTEXT.md', ids, bullets: ids.map((id) => `- **${id}** x`), message: UNREAD_MESSAGE, where: '/w/x' };
  for (const lang of ['en', 'ru']) {
    const h = haltQuestion('slices', { phase: '5', lang, facts: { problems: ['a', 'b', 'c', 'd'], unreadable }, futile: true });
    assert.ok([...h.context].length <= 600, `${lang}: ${[...h.context].length}`);
    // the questions module takes it whole: plain words, nothing cut
    assert.equal(laneQuestion({ ...h, phase: '5', id: 'ask-1', lang, planIds: ['05-01', '05-02'] }).context, h.context, lang);
    assert.ok(h.context.includes('`D-123-AUTH-SESSION-01`'), lang);
    assert.match(h.context, lang === 'en' ? /`D-123-AUTH-SESSION-01`(?:, `[^`]+`)* and \d+ more\. Each needs/ : /`D-123-AUTH-SESSION-01`(?:, `[^`]+`)* и ещё \d+\. После/, lang);
  }
});

test('the slice card: the slice, its reason, its Blocked lines and its own number of tries', () => {
  const h = haltQuestion('slice', { phase: '5', lang: 'en', facts: HALT_FACTS.slice });
  assert.equal(h.question, 'Phase 5: one part of the work did not get built (tries: 2). What should the build do?');
  assert.equal(h.context, 'Its builder needs files that are not in its list; a retry with the same list ends the same way. What was done is kept aside and is not lost.');
  assert.deepEqual(h.details, ['slice 05-02', 'reason: the builder wrote status: blocked', 'Blocked: needs `backend/test/fixtures/x.json` because the fixture lists the deleted file', 'kept work: turbo-salvage/05-02-20261111T185620Z']);
  assert.equal(haltQuestion('slice', { phase: '5', lang: 'ru', facts: { slice: '05-01', reason: 'the builder timed out', tries: 1 } }).question, 'Фаза 5: одна часть работы не собралась (попыток: 1). Что делать сборке?');
});

// v0.13.1 (live run 2026-12-23): the card said that a retry ends the same way and recommended one
test('the slice card of a file that did not join the list: its name, why, and no Try again recommended', () => {
  const base = { ...HALT_FACTS.slice, salvage: null, plan: '.planning/phases/05-demo/05-02-PLAN.md' };
  const card = (needs, lang = 'en') => haltQuestion('slice', { phase: '5', lang, facts: { ...base, needs } });
  const part = { path: 'src/x.js', why: 'part', parts: ['05-04', '05-05'] };
  assert.equal(card([part]).context, 'Its builder needs files that are not in its list; a retry with the same list ends the same way. `src/x.js` is also changed by another part of the work that is not merged yet: Try again helps once it is.');
  assert.ok(card([part]).details.includes('not added: src/x.js: slice 05-04, 05-05 lists it too and is not merged yet'));
  assert.ok(card([part]).details.includes("to add a file by hand: put it in files_modified of .planning/phases/05-demo/05-02-PLAN.md, commit that in the phase's working folder, then Try again"));
  const own = card([{ path: '.planning/STATE.md', why: 'path', detail: "GSD's or turbo's own planning file" }]);
  assert.ok(own.details.includes("not added: .planning/STATE.md: GSD's or turbo's own planning file"));
  assert.ok(!own.details.some((d) => d.startsWith('to add a file by hand')), 'such a path is refused by hand too');
  for (const lang of ['en', 'ru']) {
    for (const why of ['part', 'path', 'spent', 'list']) {
      const long = `packages/server/src/${'deep/'.repeat(12)}file.test.js`;
      const h = card([{ ...part, path: long, why }, { ...part, path: `${long}x`, why }, part], lang);
      assert.equal(h.options[h.recommended - 1].label, h.options.at(-1).label, `${lang} ${why}`);
      assert.ok(h.context.includes(`\`${long}\``), `${lang} ${why}`);
      const q = laneQuestion({ ...h, phase: '5', id: 'ask-1', lang, planIds: ['05-02', '05-04', '05-05'] });
      assert.ok(q.context.includes(`\`${long}\``), `${lang} ${why}: ${q.context}`);
    }
    assert.equal(haltQuestion('slice', { phase: '5', lang, facts: HALT_FACTS.slice }).recommended, 1, 'no file named: as before');
  }
});

// #47: a stopped builder's reason names what it was waiting for; the card's words come from the reason before it
test('stoppedWhy: a timed-out or stalled builder with what it waited for; the card reads the reason, not the command', () => {
  const quoted = 'its Bash call in flight: echo timed out; git worktree add x';
  assert.equal(stoppedWhy({ stalled: true, waiting: quoted }), `the builder stalled (waiting for ${quoted})`);
  assert.equal(stoppedWhy({ timedOut: true, waiting: 'a background command still running: npx playwright install (task b1)' }), 'the builder timed out (waiting for a background command still running: npx playwright install (task b1))');
  assert.equal(stoppedWhy({ stalled: true }), 'the builder stalled');
  assert.equal(stoppedWhy({ isError: true, exitCode: 1 }), null);
  const h = haltQuestion('slice', { phase: '5', lang: 'en', facts: { slice: '05-01', reason: stoppedWhy({ stalled: true, waiting: quoted }), tries: 2 } });
  assert.equal(h.context, 'Its builder stopped answering.');
  assert.deepEqual(h.details.slice(0, 2), ['slice 05-01', `reason: the builder stalled (waiting for ${quoted})`]);
  const s = haltQuestion('session', { phase: '5', lang: 'en', facts: { role: 'reviewer', step: 'review', ended: 'stalled', waiting: 'nothing: no tool call in flight and no background command running' } });
  assert.ok(s.details.includes('waiting for: nothing: no tool call in flight and no background command running'), s.details.join('\n'));
  assert.match(s.context, /it stopped answering/);
});

// v0.10.2 item 3: a leftover folder that Windows still held stopped the slice; the card names it in plain words
// issue #6: a refused integrate is the owner's card, the refusal in its details and no path in what the owner reads
test('the integrate card for a refusal: its own sentence, plain context, the refusal in the details', () => {
  const refused = 'uncommitted changes: .planning/phases/05-demo/05-UAT.md; commit or discard them first';
  for (const lang of ['en', 'ru']) {
    const h = haltQuestion('integrate', { phase: '5', lang, facts: { variant: 'refused', refused } });
    assert.match(h.question, lang === 'en' ? /^Phase 5: taking in the main branch was refused/ : /^Фаза 5: слияние с основной веткой отклонено/);
    assert.deepEqual([h.details, h.options.length], [[`refused: ${refused}`], 2]);
    const q = laneQuestion({ ...h, phase: '5', id: 'ask-1', lang, planIds: ['05-01'] });
    assert.equal(q.context, h.context);
  }
});

test('the slice card names a working folder that could not be deleted yet', () => {
  for (const lang of ['en', 'ru']) {
    const h = haltQuestion('slice', { phase: '5', lang, facts: { slice: '05-03', reason: 'the builder wrote status: blocked', tries: 1, leftover: '/w/app.turbo/b/05-03' } });
    assert.match(h.context, lang === 'en' ? /could not be deleted yet: a program on this computer still holds a file in it\. Nothing is lost: Try again/ : /пока нельзя удалить: программа на этом компьютере ещё держит в ней файл/);
    assert.ok(!h.context.includes('/w/app.turbo'), 'no path in the context');
    assert.ok(h.details.includes('worktree left: /w/app.turbo/b/05-03'));
  }
});

test('the red card: the same red, another red or a part of it; an environment signature is named as one', () => {
  const ctx = (facts, lang = 'en') => haltQuestion('red', { phase: '5', lang, facts }).context;
  // v0.13.1: «the same result» only for the same tests
  assert.match(ctx({ now: ['a'], retested: { same: true, both: 1 } }), /One more run gave the same result\./);
  assert.match(ctx({ now: ['a'], retested: { same: false, both: 0 } }), /One more run of the same code failed in other tests; red in both runs: 0\./);
  // the independent read of 0.13.1: «red in both runs: 0» of a second run that named no test (ended at its time limit)
  const ended = ctx({ now: [], variant: 'timeout', timedOut: { min: 30 }, retested: { same: false, both: null } });
  assert.match(ended, /One more run of the same code ended another way than the one before it\./);
  assert.doesNotMatch(ended, /red in both runs/);
  assert.match(ctx({ now: [], whole: true, retested: { same: false, both: null } }, 'ru'), /Повторный прогон того же кода закончился иначе, чем предыдущий\./);
  assert.match(ctx({ now: ['a'], retested: { same: false, both: 2 } }, 'ru'), /упал на других тестах; красных в обоих прогонах: 2\./);
  assert.equal(ctx({ now: ['f.js > a', 'a'], before: ['f.js > a', 'a'] }), 'Red tests now: 1. They are the same tests as before the fix: it did not help.');
  assert.equal(ctx({ now: ['f.js > b', 'b'], before: ['f.js > a', 'a', 'g.js > c', 'c'] }), 'Red tests now: 1. They are other tests: the ones that failed before the fix (2) are green now.');
  assert.equal(ctx({ now: ['a', 'b', 'c'], before: ['a', 'd'] }), 'Red tests now: 3. Still red from before the fix: 1 of 2; new ones: 2.');
  assert.equal(ctx({ now: [], line: 'Error: boom', whole: true }), 'The test run failed as a whole, not on single tests.');
  const red = haltQuestion('red', { phase: '36', lang: 'ru', facts: HALT_FACTS.red });
  assert.equal(red.context, 'Красных тестов сейчас: 2. Это другие тесты: те, что падали до исправления (1), позеленели. Повторный прогон дал то же самое. Похоже на сбой на этом компьютере, а не на ошибку в коде (сетевой порт, который тестам нельзя использовать): здесь уместно «Ещё раз».');
  assert.deepEqual(red.details, ['red now (2): backend/test/a.test.js > A1; backend/test/a.test.js > A2', 'red before the fix (1): agent/test/t.test.js > trace 1', 'environment signature: bad port', 'step: build', 'log: D:/home/dev/run/build-p5/tests-retest-1.log']);
  assert.deepEqual(distinctTests(['f.js > a', 'a', 'b']), ['f.js > a', 'b']);
  // v0.11.7: a test whose own name holds ' > ' is one test, not two (it read as a file form and was counted twice)
  assert.deepEqual(distinctTests(['hub > reconnects', 'test/n.test.js > hub > reconnects']), ['test/n.test.js > hub > reconnects']);
  assert.deepEqual(distinctTests(['hub > b', 'b']), ['hub > b', 'b'], 'a suite is no file: two tests');
  assert.deepEqual(distinctTests(['f.js > a', 'f.js > a', 'a']), ['f.js > a']);
  assert.equal(ctx({ now: ['hub > reconnects', 'test/n.test.js > hub > reconnects', 'x', 'test/n.test.js > x'], before: ['test/n.test.js > x', 'x'] }), 'Red tests now: 2. Still red from before the fix: 1 of 1; new ones: 1.');
  assert.deepEqual([envSign('listen EADDRINUSE: address already in use')?.sign, envSign("Error: Cannot find module 'x'")?.sign, envSign('ENOSPC: no space left')?.sign, envSign('AssertionError: 1 !== 2')], ['EADDRINUSE', "Cannot find module 'x'", 'ENOSPC', null]);
  // a module that is a path is a broken import, the code's own fault: never called a fault of the machine
  for (const text of ["Error: Cannot find module './lib/a.js'", "Cannot find module '../b'", "Cannot find module '/srv/app/c.js'", "Cannot find module 'D:\\home\\dev\\d.js'", "code: 'MODULE_NOT_FOUND'"]) assert.equal(envSign(text), null, text);
  assert.equal(envSign("Cannot find package '@scope/pkg' imported from x")?.sign, "Cannot find package '@scope/pkg'");
});

test('v0.11.0: a test NAME that mentions a machine fault is no signature; its error text still is', () => {
  // a passing test named after the fault it guards, in the spec reporter, in TAP, and as a subtest header
  const passing = [
    '▶ port guard',
    '  ✔ P1 (tracer): a port held by another program (EADDRINUSE) is reported (4.1ms)',
    'ok 7 - P2: the disk is full (ENOSPC) is named',
    '# Subtest: P3: a bad port is refused',
    'ℹ tests 3',
  ].join('\n');
  assert.equal(envSign(passing), null);
  // the summary repeats a failed test's title with its mark; the error under it is what counts
  assert.equal(envSign('✖ failing tests:\n\n✖ Q1: answers 413 on a big body (EADDRINUSE guard) (2ms)\n  AssertionError: 500 !== 413'), null);
  assert.equal(envSign('✖ Q2: boots (3ms)\n  Error: listen EADDRINUSE: address already in use :::4100')?.sign, 'EADDRINUSE');
  assert.equal(envSign('not ok 3 - Q3\n  ---\n  error: \'ENOSPC: no space left on device\'')?.sign, 'ENOSPC');
  // a log cut to its tail starts at a whole line: the head of a cut test name loses no mark
  const name = '  ✔ P4: a port held by another program (EADDRINUSE) is reported (1ms)';
  const log = `${'x'.repeat(50)}\n${name}\n  AssertionError: 1 !== 2\n`;
  const at = log.indexOf('P4:');
  assert.equal(envSign(log.slice(at))?.sign, 'EADDRINUSE'); // a plain character cut right after the mark
  const tail = logTail(log, log.length - at);
  assert.equal(tail, '  AssertionError: 1 !== 2\n');
  assert.equal(envSign(tail), null);
  assert.equal(logTail('short'), 'short');
});

// v0.11.7 (live run 2026-12-03: a retest red in many test files on connections to this machine that timed out after
// about 300 ms; the card had no machine line)
test('v0.11.7: a loopback connect fault is a machine sign when its failures span several test files; in one file it is the code\'s', () => {
  const fail = (file, name, err) => [`test at ${file}:3:1`, `✖ ${name} (301ms)`, '  TypeError: fetch failed', `    [cause]: Error: ${err}`, '        at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1636:16) {', '      errno: -4039,'];
  const summary = (...fails) => ['ℹ tests 9', 'ℹ fail 2', '', '✖ failing tests:', '', ...fails.flat()].join('\n');
  const many = summary(fail('test/a.test.js', 'A1', 'connect ETIMEDOUT 127.0.0.1:51234'), fail('test/b.test.js', 'B1', 'connect ETIMEDOUT 127.0.0.1:51240'));
  assert.deepEqual(envSign(many), { en: 'connections to this machine itself failed in several test files at once', ru: 'подключения к самому этому компьютеру не удались сразу в нескольких файлах тестов', sign: 'connect ETIMEDOUT 127.0.0.1' });
  // one file: it can be the code's own server that did not start
  assert.equal(envSign(summary(fail('test/a.test.js', 'A1', 'connect ECONNREFUSED 127.0.0.1:4100'), fail('test/a.test.js', 'A2', 'connect ECONNREFUSED 127.0.0.1:4100'))), null);
  for (const host of ['::1:4100', 'localhost:4100', '127.0.0.2:80']) {
    assert.equal(envSign(summary(fail('test/a.test.js', 'A1', `connect ECONNREFUSED ${host}`), fail('test\\b.test.js', 'B1', `connect ECONNREFUSED ${host}`)))?.en, 'connections to this machine itself failed in several test files at once', host);
  }
  // another machine's address is no sign of this one; nor is a line under no named file (the streaming output)
  assert.equal(envSign(summary(fail('test/a.test.js', 'A1', 'connect ETIMEDOUT 10.0.0.5:443'), fail('test/b.test.js', 'B1', 'connect ETIMEDOUT 10.0.0.5:443'))), null);
  assert.equal(envSign('✖ A1 (301ms)\n  Error: connect ETIMEDOUT 127.0.0.1:1\n✖ B1 (300ms)\n  Error: connect ETIMEDOUT 127.0.0.1:2'), null);
  // TAP: each failure's location before its error
  const tap = ['not ok 1 - A1', '  ---', "  location: '/w/test/a.test.js:3:1'", "  error: 'connect ECONNREFUSED ::1:4100'", '  ...', 'not ok 2 - B1', '  ---', "  location: '/w/test/b.test.js:3:1'", "  error: 'connect ECONNREFUSED ::1:4100'", '  ...'].join('\n');
  assert.equal(envSign(tap)?.sign, 'connect ECONNREFUSED ::1');
  // vitest: FAIL <file> > <suite> > <case> above each error; in one file it is the code's
  const vitest = [' FAIL  test/a.test.ts > db > reads', 'Error: connect ECONNREFUSED 127.0.0.1:5432', ' ❯ test/a.test.ts:5:11', '', ' FAIL  test/b.test.ts > db > writes', 'Error: connect ECONNREFUSED 127.0.0.1:5432', ' ❯ test/b.test.ts:7:11'].join('\n');
  assert.equal(envSign(vitest)?.sign, 'connect ECONNREFUSED 127.0.0.1');
  assert.equal(envSign(vitest.replace('test/b.test.ts >', 'test/a.test.ts >')), null);
  // a test NAME that mentions it is no signature
  assert.equal(envSign(summary(fail('test/a.test.js', 'connect ETIMEDOUT 127.0.0.1 is retried', 'AssertionError: 1 !== 2'), fail('test/b.test.js', 'connect ECONNREFUSED 127.0.0.1 is reported', 'AssertionError: 1 !== 2'))), null);
  // the card says it in plain words the questions module takes; the matched text goes to the details
  for (const lang of ['en', 'ru']) {
    const h = haltQuestion('red', { phase: '5', lang, facts: { now: ['test/a.test.js > A1', 'A1', 'test/b.test.js > B1', 'B1'], env: envSign(many) } });
    const q = laneQuestion({ ...h, phase: '5', id: 'ask-1', lang, planIds: ['05-01'] });
    assert.equal(q.context, h.context);
    assert.match(h.context, lang === 'en' ? /It looks like a fault of this machine, not of the code \(connections to this machine itself failed in several test files at once\)/ : /Похоже на сбой на этом компьютере, а не на ошибку в коде \(подключения к самому этому компьютеру не удались сразу в нескольких файлах тестов\)/);
    assert.ok(h.details.includes('environment signature: connect ETIMEDOUT 127.0.0.1'), h.details.join(' | '));
  }
});

// #27 (a supervisor autostart started at logon ran bash -c through WSL's launcher; every test run failed as a whole and
// the card read like a code problem)
test('#27: WSL\'s launcher error, or turbo\'s refusal of a machine whose only bash is that launcher, is a fault of this machine on the card', () => {
  const run = (...lines) => [...lines, '[turbo-test] (root): failed (exit code 1)', '[turbo-test] frontend: failed (exit code 1)'].join('\n');
  const wsl = run('<3>WSL (5018 - Relay) ERROR: CreateProcessCommon:881: execvpe(/bin/bash) failed: No such file or directory');
  const en = "bash here is WSL's launcher, not Git Bash: install Git for Windows, or start turbo from Git Bash";
  assert.deepEqual(envSign(wsl), { en, ru: 'bash здесь — загрузчик WSL, а не Git Bash: установите Git for Windows или запустите turbo из Git Bash', sign: 'WSL (5018 - Relay) ERROR: CreateProcessCommon:881: execvpe' });
  // another pid, relay and function of another WSL build; a project's own script that calls bash prints the same
  assert.equal(envSign('WSL (12) ERROR: CreateProcessEntryCommon:502: execvpe /bin/sh failed 2')?.en, en);
  assert.equal(envSign(run(`[turbo-test] cannot run npm test: ${wslOnly('C:\\Windows\\System32\\bash.exe')}`))?.en, en);
  // a test NAME that mentions it, and WSL named in a plain assertion, are no signature
  assert.equal(envSign('✔ WSL (1 - Relay) ERROR: execvpe is reported (2ms)\nAssertionError: expected WSL to be absent'), null);
  for (const lang of ['en', 'ru']) {
    const h = haltQuestion('red', { phase: '5', lang, facts: { now: [], whole: true, line: 'WSL (5018 - Relay) ERROR', env: envSign(wsl) } });
    assert.match(h.context, lang === 'en' ? /^The test run failed as a whole, not on single tests\. It looks like a fault of this machine, not of the code \(bash here is WSL's launcher, not Git Bash: install Git for Windows, or start turbo from Git Bash\)/ : /Похоже на сбой на этом компьютере, а не на ошибку в коде \(bash здесь — загрузчик WSL, а не Git Bash: установите Git for Windows или запустите turbo из Git Bash\)/);
    assert.ok(h.details.includes('environment signature: WSL (5018 - Relay) ERROR: CreateProcessCommon:881: execvpe'), h.details.join(' | '));
  }
});

test('v0.9.2: a halt card asked without facts states none, for every kind: it says where the details are', () => {
  // the fallback after a refused explanation (askHalt asks again with no facts), or a caller that passes none
  for (const kind of HALT_KINDS) {
    for (const facts of [null, {}]) {
      assert.equal(haltQuestion(kind, { phase: '5', lang: 'en', facts }).context, 'The build\'s log has the details.', `${kind} ${JSON.stringify(facts)}`);
      assert.equal(haltQuestion(kind, { phase: '5', lang: 'ru', facts }).context, 'Подробности — в журнале сборки.', `${kind} ru`);
    }
  }
  // a red run that names no test is said to fail as a whole only when the run says so (whole), as before
  assert.equal(haltQuestion('red', { phase: '5', lang: 'en', facts: { now: [], whole: true } }).context, 'The test run failed as a whole, not on single tests.');
  assert.equal(haltQuestion('red', { phase: '5', lang: 'en', facts: { now: [], line: 'Error: boom' } }).context, 'The details are below.');
});

test('v0.13.4: the card of a commit git held up says which of the two it is, within what the pane shows', () => {
  for (const lang of ['en', 'ru']) {
    for (const [facts, says] of [[HALT_FACTS.commit, /Another git command holds that folder|Папку держит другая команда git/], [{ ...HALT_FACTS.commit, reason: 'gsd-tools commit "x": commit_timeout', lock: undefined, why: undefined }, /did not finish saving them in its time|не успел их сохранить за своё время/]]) {
      const h = haltQuestion('commit', { phase: '5', lang, facts });
      assert.match(h.context, says);
      assert.ok([...h.context].length <= 400, `${lang}: ${[...h.context].length}`);
      assert.doesNotThrow(() => laneQuestion({ ...h, phase: '5', id: 'ask-1', lang, planIds: ['05-01'] }));
    }
  }
});

test('the security card never says «after one fix» when no fix ran', () => {
  const esc = haltQuestion('security', { phase: '5', lang: 'en', facts: HALT_FACTS.security });
  assert.equal(esc.question, 'Phase 5: the security check found something it cannot close by itself and hands the decision to you. What should the build do?');
  assert.match(esc.context, /^Open threats that block the phase: 1\. No fix was tried\./);
  assert.deepEqual(esc.details, ['verdict: escalate, threats_open 1', 'blocking: T-35-24', 'report: .planning/phases/05-demo/05-SECURITY.md']);
  const open = haltQuestion('security', { phase: '5', lang: 'en', facts: { status: 'open', threatsOpen: 2, blocking: ['T-1', 'T-2'], fixed: true } });
  assert.equal(open.question, 'Phase 5: the security check still finds an open threat after one fix. What should the build do?');
  assert.match(open.context, /One fix was tried\./);
});

test('a card keeps its details masked and capped, a title, and a long option description cut at a word', () => {
  const long = `${'word '.repeat(100)}end`;
  const q = laneQuestion({ phase: '5', id: 'ask-1', question: 'Which way?', context: 'Two ways fit.', header: 'A title that is too long', details: ['  one\n line ', '', ...Array.from({ length: 20 }, (_, i) => `line ${i}`)], options: [{ label: 'One', description: long }, { label: 'Two', description: 'short' }], recommended: 1 });
  assert.equal(q.header, 'A title that');
  assert.equal(q.details.length, 12);
  assert.equal(q.details[0], 'one line');
  const d = q.options[0].description;
  assert.ok([...d].length <= 400 && d.endsWith('word…'), d.slice(-20));
  assert.equal(q.options[1].description, 'short');
  assert.equal(laneQuestion({ phase: '5', id: 'ask-1', question: 'Which way?', options: [{ label: 'One', description: 'a' }, { label: 'Two', description: 'b' }], recommended: 1 }).details, undefined);
});
