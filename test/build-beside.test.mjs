import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { OWNER_BLOCK, buildRig, claudeHome } from './helpers/build-fake.mjs';
import { openBuild, runBuild, runStep, setStep } from '../lib/build.mjs';
import { loadBuildState } from '../lib/build-queue.mjs';
import { processAlive } from '../lib/merge-lock.mjs';
import { answerQuestion } from '../lib/answers.mjs';
import { readQuestions } from '../lib/questions.mjs';
import { gsdCoreDir, runDir } from '../lib/paths.mjs';
import { runGsdJson } from '../lib/gsd.mjs';
import { gsdText } from '../lib/gates.mjs';
import { clearAttend, writeAttend } from '../lib/attend.mjs';

// The goal check and the security audit run beside the review's look at its own fixes, and their steps take what they
// left; whatever makes them say nothing about the code as it is then has them run again as before.

const H = claudeHome();
after(() => H.restore());
const REL = '.planning/phases/05-demo';
const VERIFICATION = `${REL}/05-VERIFICATION.md`;
const review = (...codes) => ({ path: `${REL}/05-REVIEW.md`, text: `---\nstatus: ${codes.length ? 'issues_found' : 'clean'}\n---\n\n# Code Review\n\n${codes.map((c) => `### ${c}: ${c} breaks\n\n**File:** \`src/a.js:1\`\n**Issue:** it breaks.\n`).join('\n')}` });
const report = (words, status = 'passed') => ({ path: VERIFICATION, text: `---\nphase: 05-demo\nstatus: ${status}\n---\n\n# Verification ${words}\n` });
const SECURED = '## SECURED\n**threats_open:** 0';
const fix = (n) => ({ files: { 'src/a.js': `module.exports = ${n};\n` }, message: `fix(05): CR-0${n} it breaks`, result: `CR-0${n} — fixed` });
const BOTH = ['gsd-verifier', 'gsd-security-auditor'];

// A phase whose code is built, at the review step.
async function rig(t, { script = {}, deps = {}, setup = null } = {}) {
  const r = await buildRig({ script, deps });
  setup?.(r);
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => ctx.release());
  ctx.state.base = r.git('rev-parse', 'HEAD');
  r.write('src/a.js', 'module.exports = 0;\n');
  r.commit('feat: a');
  ctx.save();
  const log = () => r.lines.join('\n');
  return { ...r, ctx, log, has: (f) => fs.existsSync(path.join(r.root, ...f.split('/'))), read: (f) => fs.readFileSync(path.join(r.root, ...f.split('/')), 'utf8') };
}
const roles = (r, role) => r.a.acts().filter((a) => a.role === role);
const capped = (r) => fs.existsSync(path.join(path.dirname(r.a.act), 'capped'));
function onCard(t, root, option, seen = []) {
  const timer = setInterval(() => {
    try {
      const q = readQuestions(root, '5').find((x) => x.state === 'open');
      if (!q || seen.some((x) => x.id === q.id)) return;
      seen.push(q);
      answerQuestion({ root, phase: '5', id: q.id, option, by: 'pane', laneRunning: true });
    } catch { /* again */ }
  }, 15);
  t.after(() => clearInterval(timer));
  return seen;
}

test('after its fixes the review looks again while the goal check and the audit run; their steps take the results, committed in the steps\' order', async (t) => {
  // the look at the fixes ends only once both others have begun
  const r = await rig(t, { script: { reviews: [review('CR-01'), { ...review(), waitActs: BOTH }], fixes: [fix(1)], verifications: [report('one')], audits: [SECURED] } });
  assert.equal(await runStep(r.ctx, 'review'), 'done');
  assert.equal(capped(r), false, 'all three were at work at once');
  assert.deepEqual(BOTH.map((x) => roles(r, x).length), [1, 1]);
  assert.match(r.log(), /the goal check and the security audit run beside the review of the fixes, on [0-9a-f]{7}/);
  assert.equal(r.ctx.state.step, 'review', 'the step of the build is the review\'s until it is done');
  assert.equal(r.git('log', '-1', '--format=%s'), 'docs(phase-5): code review', 'neither report is committed yet');
  assert.equal(await runStep(r.ctx, 'verify'), 'done');
  assert.equal(await runStep(r.ctx, 'security'), 'done');
  assert.deepEqual(BOTH.map((x) => roles(r, x).length), [1, 1], 'no session more');
  assert.deepEqual(r.git('log', '-3', '--format=%s').split('\n'), ['docs(phase-5): security audit', 'docs(phase-5): verification', 'docs(phase-5): code review']);
  assert.match(r.read(VERIFICATION), /Verification one/);
  assert.match(r.read(`${REL}/05-SECURITY.md`), /status: secured/);
  assert.equal(r.git('status', '--porcelain'), '');
  assert.deepEqual([r.ctx.state.steps.verify.status, r.ctx.state.steps.verify.beside, r.ctx.state.steps.security.beside], ['passed', undefined, undefined]);
  assert.deepEqual(readQuestions(r.root, '5'), []);
});

test('nothing runs beside a first look, nor beside a review with nothing to fix', async (t) => {
  const r = await rig(t, { script: { reviews: [review()] } });
  assert.equal(await runStep(r.ctx, 'review'), 'done');
  assert.equal(r.ctx.state.steps.verify, undefined);
  assert.deepEqual(r.a.acts().map((a) => a.role), ['gsd-code-reviewer']);
});

test('a look that leads to another fix ends both and throws them away, the report of the round before put back; they run again at their steps', async (t) => {
  const old = '---\nphase: 05-demo\nstatus: gaps_found\n---\n\n# Verification of the round before\n';
  const r = await rig(t, {
    setup: (x) => { x.write(VERIFICATION, old); x.commit('docs: verification'); },
    // the audit has written, the verifier too; the verifier's process is still at work when the look is done
    script: { reviews: [review('CR-01'), { ...review('CR-02'), waitActs: BOTH }, review()], fixes: [fix(1), fix(2)], verifications: [{ ...report('void'), delayMs: 30000 }, report('two')], audits: [SECURED, SECURED] },
  });
  assert.equal(await runStep(r.ctx, 'review'), 'done');
  assert.match(r.log(), /the goal check and the security audit made beside the review are thrown away: the review goes on with a fix, and what they judged changes; they run again at their own steps/);
  assert.deepEqual([r.ctx.state.steps.verify, r.ctx.state.steps.security], [undefined, undefined]);
  assert.equal(r.read(VERIFICATION).replace(/\r\n/g, '\n'), old);
  assert.equal(r.git('status', '--porcelain'), '');
  assert.equal(r.git('show', '--name-only', '--format=', r.git('log', '-1', '--format=%H', '--grep=CR-02')), 'src/a.js', 'the second fixer committed no report');
  assert.deepEqual(BOTH.map((x) => roles(r, x).length), [1, 1], 'none beside the third look');
  assert.equal(await runStep(r.ctx, 'verify'), 'done');
  assert.equal(await runStep(r.ctx, 'security'), 'done');
  assert.deepEqual(BOTH.map((x) => roles(r, x).length), [2, 2]);
  assert.match(r.read(VERIFICATION), /Verification two/);
});

test('code changed after they judged it: neither counts', async (t) => {
  const r = await rig(t, { script: { reviews: [review('CR-01'), review()], fixes: [fix(1)], verifications: [report('one'), report('two')], audits: [SECURED, SECURED] } });
  assert.equal(await runStep(r.ctx, 'review'), 'done');
  assert.equal(r.has(VERIFICATION), true);
  r.write('src/b.js', 'module.exports = 1;\n');
  r.git('add', 'src/b.js');
  r.git('commit', '-q', '-m', 'feat: b');
  assert.equal(await runStep(r.ctx, 'verify'), 'done');
  assert.equal(await runStep(r.ctx, 'security'), 'done');
  assert.deepEqual(BOTH.map((x) => roles(r, x).length), [2, 2]);
  assert.match(r.log(), /the goal check made beside the review does not count \(the code or its report changed since\): it runs now/);
  assert.match(r.read(VERIFICATION), /Verification two/);
});

test('a role that failed or asks beside the review stops the phase at its own step, as before: one try more, then the card; the question\'s card, its answer to the same session', async (t) => {
  const failed = { result: 'failed', isError: true, exitCode: 1 };
  const r = await rig(t, { script: { reviews: [review('CR-01'), { ...review(), waitActs: BOTH }], fixes: [fix(1)], verifications: [{ answer: failed }, { answer: failed }, report('three')], audits: [{ result: OWNER_BLOCK }, SECURED] } });
  assert.equal(await runStep(r.ctx, 'review'), 'done');
  assert.match(r.log(), /the goal check beside the review ended without an answer; its step takes it from there/);
  assert.match(r.log(), /the security audit beside the review ended with a question; its step takes it from there/);
  assert.deepEqual(readQuestions(r.root, '5'), [], 'no card before its step');
  const seen = onCard(t, r.root, 1);
  assert.equal(await runStep(r.ctx, 'verify'), 'done');
  assert.equal(roles(r, 'gsd-verifier').length, 3, 'the one beside, one try more, one after the card');
  assert.equal(seen.length, 1);
  assert.match(seen[0].question, /two attempts|twice|two tries/i);
  assert.equal(await runStep(r.ctx, 'security'), 'done');
  assert.deepEqual(roles(r, 'gsd-security-auditor').map((a) => Boolean(a.resume)), [false, true], 'the session that asked takes the answer');
  assert.match(seen[1].question, /Which greeting/);
  assert.match(r.read(`${REL}/05-SECURITY.md`), /status: secured/);
});

test('gaps found beside the review start the gap round; the audit made with it is not kept for the next round', async (t) => {
  const gaps = { path: VERIFICATION, text: '---\nphase: 05-demo\nstatus: gaps_found\nscore: 1/2\ngaps:\n  - truth: "it greets"\n    status: failed\n---\n\n# Verification\n' };
  const { compactPlan } = await import('./helpers/slices.mjs');
  const r = await rig(t, { script: { reviews: [review('CR-01'), review()], fixes: [fix(1)], verifications: [gaps], plans: { [`${REL}/05-01-PLAN.md`]: compactPlan({ id: '05-01', files: ['src/g.js'], gap: true }) } }, deps: { lint: () => ({ ok: true, problems: [] }) } });
  assert.equal(await runStep(r.ctx, 'review'), 'done');
  assert.equal(r.ctx.state.steps.security.beside.done, true);
  assert.equal(await runStep(r.ctx, 'verify'), 'gap');
  assert.deepEqual([r.ctx.state.steps.verify, r.ctx.state.steps.security, r.ctx.state.step], [undefined, undefined, 'build']);
});

test('a report made beside the review that GSD calls stale is made once more, never a failed phase', async (t) => {
  let asked = 0;
  const holder = {};
  const gsd = (args, { json = true } = {}) => {
    if (args[0] === 'verification' && args[1] === 'status' && ++asked === 1) return { status: 'stale' };
    return json ? runGsdJson(gsdCoreDir(holder.root), args, { cwd: holder.root }) : gsdText(gsdCoreDir(holder.root), holder.root, args);
  };
  const r = await rig(t, { script: { reviews: [review('CR-01'), review()], fixes: [fix(1)], verifications: [report('one'), report('two')] }, deps: { gsd }, setup: (x) => { holder.root = x.root; } });
  assert.equal(await runStep(r.ctx, 'review'), 'done');
  assert.equal(await runStep(r.ctx, 'verify'), 'done');
  assert.equal(roles(r, 'gsd-verifier').length, 2);
  assert.match(r.read(VERIFICATION), /Verification two/);
  assert.match(r.log(), /the report made beside the review reads stale: the goal check runs once more/);
});

test('the review\'s own card, Stop here: what runs beside it is ended', async (t) => {
  const r = await rig(t, { script: { reviews: [review('CR-01'), { ...review('CR-01'), waitActs: BOTH }], fixes: [fix(1)], verifications: [{ ...report('one'), delayMs: 60000 }], audits: [SECURED] } });
  let pid = null;
  const timer = setInterval(() => { pid ??= r.ctx.state.steps.verify?.session?.pid ?? null; }, 10);
  t.after(() => clearInterval(timer));
  const seen = [];
  const answer = setInterval(() => {
    const q = readQuestions(r.root, '5').find((x) => x.state === 'open');
    if (!q || seen.length || !pid) return;
    seen.push(q);
    answerQuestion({ root: r.root, phase: '5', id: q.id, option: q.options.findIndex((o) => /stop/i.test(o.label)) + 1, by: 'pane', laneRunning: true });
  }, 20);
  t.after(() => clearInterval(answer));
  assert.equal(await runStep(r.ctx, 'review'), 'stopped');
  assert.equal(processAlive(pid), false);
  assert.equal(r.ctx.state.steps.verify, undefined);
  assert.equal(r.has(VERIFICATION), false);
  assert.match(r.log(), /thrown away: the review step stopped/);
});

test('the owner\'s pause while they wait for a seat: neither starts, not when a seat comes free later either', async (t) => {
  // seats for the first look, its fixer and the second look; whoever asks next waits
  let asked = 0;
  let free = null;
  const seat = new Promise((resolve) => { free = resolve; });
  const slot = async () => {
    if (++asked > 3) await seat;
    return () => {};
  };
  const r = await rig(t, { script: { reviews: [review('CR-01'), review('CR-01')], fixes: [fix(1)] }, deps: { slot } });
  attendOnce(t, r.root, () => readQuestions(r.root, '5').length > 0);
  assert.equal(await runStep(r.ctx, 'review'), 'paused');
  assert.equal(asked, 5);
  assert.deepEqual([r.ctx.state.steps.verify, r.ctx.state.steps.security], [undefined, undefined]);
  assert.match(r.log(), /the goal check and the security audit made beside the review are thrown away: the owner paused the build before it was at work/);
  free();
  await new Promise((resolve) => { setTimeout(resolve, 300); });
  assert.deepEqual(BOTH.map((x) => roles(r, x).length), [0, 0]);
});

// The usage limit stopped the goal check; while the same session waits for a seat to go on, the look finds a new critical.
test('one thrown away while it waited to go on after the usage limit never comes back beside the fixer', { timeout: 110000 }, async (t) => {
  let free = null;
  const seat = new Promise((resolve) => { free = resolve; });
  let verifiers = 0;
  const slot = async ({ label }) => {
    if (label.endsWith('verifier') && ++verifiers === 2) await seat;
    return () => {};
  };
  const limit = { result: "You've hit your 5-hour limit", isError: true, exitCode: 1 };
  const r = await rig(t, {
    script: { reviews: [review('CR-01'), { ...review('CR-02'), delayMs: 4000 }, review()], fixes: [fix(1), fix(2)], verifications: [{ answer: limit }, report('of the dropped session')], audits: [SECURED] },
    deps: { slot, limitRetryMs: 50, limitLookMs: 20 },
  });
  const timer = setInterval(() => { if (/thrown away/.test(r.log())) free(); }, 20);
  t.after(() => clearInterval(timer));
  assert.equal(await runStep(r.ctx, 'review'), 'done');
  await new Promise((resolve) => { setTimeout(resolve, 500); });
  assert.deepEqual(r.ctx.state.limitWaits, {}, 'nothing of it is left in the state');
  assert.equal(verifiers, 2, 'it did wait for its seat');
  assert.equal(roles(r, 'gsd-verifier').length, 1, 'and never went on');
  assert.equal(r.has(VERIFICATION), false);
  assert.equal(r.git('status', '--porcelain'), '');
});

test('the owner\'s pause once the look is done: one that waits for a seat is dropped, not waited for', { timeout: 60000 }, async (t) => {
  let free = null;
  const seat = new Promise((resolve) => { free = resolve; });
  const slot = async ({ label }) => {
    if (label.endsWith('verifier')) await seat;
    return () => {};
  };
  const r = await rig(t, { script: { reviews: [review('CR-01'), review()], fixes: [fix(1)], verifications: [report('late')], audits: [SECURED] }, deps: { slot, limitLookMs: 20 } });
  const timer = setInterval(() => {
    if (r.git('log', '--format=%s').split('\n').filter((s) => s === 'docs(phase-5): code review').length < 2 || !r.ctx.state.steps.security?.beside?.done) return;
    clearInterval(timer);
    writeAttend(r.root, '5');
  }, 50);
  t.after(() => clearInterval(timer));
  assert.equal(await runStep(r.ctx, 'review'), 'done', 'the review itself was over');
  assert.match(r.log(), /the goal check made beside the review is thrown away: the owner paused the build before it was at work/);
  assert.equal(r.ctx.state.steps.security.beside.done, true, 'the finished one is kept');
  free();
  await new Promise((resolve) => { setTimeout(resolve, 300); });
  assert.equal(roles(r, 'gsd-verifier').length, 0);
});

// The steps before the review done: the build goes on at the review.
const atReview = (r) => {
  for (const s of ['begin', 'discuss', 'research', 'slice', 'build']) setStep(r.ctx.state, s, { state: 'done' });
  r.ctx.state.step = 'review';
  r.ctx.save();
  r.ctx.release();
};
// The owner takes the phase into their own session once ready() holds: the build pauses at its next boundary.
function attendOnce(t, root, ready) {
  const timer = setInterval(() => {
    if (!ready()) return;
    clearInterval(timer);
    writeAttend(root, '5');
  }, 10);
  t.after(() => clearInterval(timer));
}

test('the owner\'s pause waits for them, and the build that goes on takes what they left; one that died in their middle throws it away', { timeout: 110000 }, async (t) => {
  const script = { reviews: [review('CR-01'), { ...review(), waitActs: BOTH }], fixes: [fix(1)], verifications: [{ ...report('one'), delayMs: 1500 }, report('two')], audits: [SECURED, SECURED] };
  const r = await rig(t, { script });
  atReview(r);
  attendOnce(t, r.root, () => roles(r, 'gsd-verifier').length > 0);
  const paused = await runBuild({ root: r.root, phase: '5', resume: true, deps: r.deps });
  assert.deepEqual([paused.outcome, paused.step], ['paused', 'verify'], r.log());
  const kept = loadBuildState(runDir(r.root), '5');
  assert.deepEqual([kept.steps.verify.beside.done, kept.steps.security.beside.done], [true, true]);
  assert.match(r.read(VERIFICATION), /Verification one/);

  const next = await openBuild(r.root, '5', { resume: true, deps: r.deps });
  t.after(() => next.release());
  clearAttend(r.root, '5');
  assert.equal(await runStep(next, 'verify'), 'done');
  assert.equal(await runStep(next, 'security'), 'done');
  assert.deepEqual(BOTH.map((x) => roles(r, x).length), [1, 1], 'no session more');

  // the machine went down while the verifier wrote: its half report goes, and the review looks again with both beside it
  const d = await rig(t, { script: { reviews: [review()], verifications: [report('new')], audits: [SECURED] } });
  setStep(d.ctx.state, 'review', { state: 'running', phase: 'rereview', rounds: 1, since: d.git('rev-parse', 'HEAD'), open: [], findings: [], seen: [] });
  setStep(d.ctx.state, 'verify', { beside: { code: d.git('rev-parse', 'HEAD'), before: null }, session: { id: 'x', key: '5-verify', pid: 999999, at: new Date().toISOString() } });
  d.write(VERIFICATION, 'half a rep');
  atReview(d);
  attendOnce(t, d.root, () => roles(d, 'gsd-verifier').length > 0);
  await runBuild({ root: d.root, phase: '5', resume: true, deps: d.deps });
  assert.match(d.log(), /the goal check made beside the review is thrown away: the run before stopped while a session was at work/);
  assert.match(d.read(VERIFICATION), /Verification new/);
  assert.deepEqual(BOTH.map((x) => roles(d, x).length), [1, 1]);
});

test('after a crash a finished goal check is kept although the audit beside it was cut short', { timeout: 110000 }, async (t) => {
  const d = await rig(t, { script: { reviews: [review()], verifications: [report('again')], audits: [SECURED] } });
  const code = d.git('rev-parse', 'HEAD');
  const { text } = report('finished before the crash');
  d.write(VERIFICATION, text);
  setStep(d.ctx.state, 'review', { state: 'running', phase: 'rereview', rounds: 1, since: code, open: [], findings: [], seen: [] });
  setStep(d.ctx.state, 'verify', { beside: { code, before: null, ended: true, done: true, report: createHash('sha256').update(text).digest('hex') } });
  setStep(d.ctx.state, 'security', { beside: { code, before: null }, session: { id: 'x', key: '5-security', pid: 999999, at: new Date().toISOString() } });
  atReview(d);
  attendOnce(t, d.root, () => roles(d, 'gsd-security-auditor').length > 0);
  await runBuild({ root: d.root, phase: '5', resume: true, deps: d.deps });
  assert.match(d.log(), /the security audit made beside the review is thrown away: the run before stopped/);
  assert.deepEqual(BOTH.map((x) => roles(d, x).length), [0, 1]);
  assert.match(d.read(VERIFICATION), /finished before the crash/);
});

// #69: the verifier is told what became of the one before it also when that one ran beside the review, whose record goes
test('a goal check beside the review that was ended with its build: the next one is told so', async (t) => {
  const d = await rig(t, { script: { reviews: [review()], verifications: [report('new')], audits: [SECURED] } });
  const code = d.git('rev-parse', 'HEAD');
  const settings = path.join(d.root, '..', `settings-${process.pid}.json`);
  fs.writeFileSync(settings, '{}');
  setStep(d.ctx.state, 'review', { state: 'running', phase: 'rereview', rounds: 1, since: code, open: [], findings: [], seen: [] });
  setStep(d.ctx.state, 'verify', { beside: { code, before: null }, session: { id: 'x', key: '5-verify', pid: 999999, transcript: null, settings, at: new Date().toISOString() } });
  d.write(VERIFICATION, 'half a rep');
  atReview(d);
  attendOnce(t, d.root, () => roles(d, 'gsd-verifier').length > 0);
  await runBuild({ root: d.root, phase: '5', resume: true, deps: d.deps });
  const calls = d.f.calls();
  assert.ok(calls.find((c) => c.argv.includes('gsd-verifier')).argv.includes(settings), 'its settings, or the folder with the output it is sent to would be emptied');
  const says = (agent) => calls.filter((c) => c.argv.includes(agent)).map((c) => c.stdin.includes('An earlier session had this same job: it was ended when the build was stopped'));
  assert.deepEqual(says('gsd-verifier'), [true], d.log());
  assert.equal([...says('gsd-security-auditor'), ...says('gsd-code-reviewer')].includes(true), false);
});
