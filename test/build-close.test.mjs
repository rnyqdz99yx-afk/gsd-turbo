import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { buildRig, claudeHome, summaryText } from './helpers/build-fake.mjs';
import { compactPlan } from './helpers/slices.mjs';
import { laneProject } from './helpers/lane-merge.mjs';
import { fakeGsdCore, setStrictComplete } from './helpers/fake-gsd.mjs';
import { ISOLATED } from './helpers/slots.mjs';
import { BUILD_STEPS, adoptRound, haltQuestion, openBuild, runBuild, runStep, setStep } from '../lib/build.mjs';
import { failingTests, failureSigns } from '../lib/build-queue.mjs';
import { msg } from '../lib/messages.mjs';
import { readQuestions, askOwner, laneQuestion } from '../lib/questions.mjs';
import { answerQuestion } from '../lib/answers.mjs';
import { runPhaseCommand } from '../lib/cli-phase.mjs';
import { applyUatResults, humanChecks, parseUat } from '../lib/uat.mjs';
import { readLaneStatus, writeLaneStatus } from '../lib/run-status.mjs';
import { writeJsonAtomic } from '../lib/fsx.mjs';
import { mergeFile } from '../lib/merge.mjs';
import { appendInbox, formatInboxMessage } from '../lib/inbox.mjs';
import { recordSessionUsage } from '../lib/cost.mjs';
import { IntegrateRefused, integrateMain, holdFile } from '../lib/integrate.mjs';
import { writeOwnerStop } from '../lib/autostart.mjs';
import { depsPlan, ensureDeps, slotGit } from '../lib/slots.mjs';
import { gsdCoreDir, logsDir, runDir, slotRecordFile } from '../lib/paths.mjs';
import { runGsdJson } from '../lib/gsd.mjs';
import { STEP_RULES } from '../lib/lane-prompt.mjs';
import { gsdText } from '../lib/gates.mjs';

const H = claudeHome();
after(() => H.restore());
const REL = '.planning/phases/05-demo';
const verification = (status) => `---\nphase: 05-demo\nstatus: ${status}\n---\n\n# Verification\n`;
const uatFile = (rows) => ['---', 'status: testing', 'phase: 05-demo', '---', '', '## Tests', '', ...rows.flatMap(([n, name, result]) => [`### ${n}. ${name}`, 'expected: it works', `result: ${result}`, '']), '## Summary', ''].join('\n');

// deps.turbo as a recorder: answers[<first two args>] is { code, out } or a list taken in order (then code 0).
function turboRec(answers = {}) {
  const calls = [];
  const fn = async (args, o = {}) => {
    calls.push({ args, o });
    const a = answers[args.slice(0, 2).join(' ')];
    const pick = Array.isArray(a) ? a.shift() : a;
    const v = typeof pick === 'function' ? pick(args, o) : pick;
    return v ?? { code: 0, out: '' };
  };
  return { fn, calls, args: () => calls.map((c) => c.args) };
}
const json = (o, code = 0) => ({ code, out: JSON.stringify(o) });

async function closeRig(t, { script = {}, turbo = {}, config = {}, setup = null, deps = {} } = {}) {
  const rec = turboRec(turbo);
  const gsdCalls = [];
  const holder = {};
  const gsd = (args, { json = true } = {}) => {
    gsdCalls.push(args);
    const core = gsdCoreDir(holder.root);
    return json ? runGsdJson(core, args, { cwd: holder.root }) : gsdText(core, holder.root, args);
  };
  const r = await buildRig({ project: { config }, script, deps: { turbo: rec.fn, gsd, ...deps } });
  holder.root = r.root;
  if (setup) setup(r);
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => ctx.release());
  ctx.state.base = r.git('rev-parse', 'HEAD');
  ctx.save();
  return { ...r, ctx, turbo: rec, gsdCalls };
}
function every(t, fn) {
  const timer = setInterval(() => {
    try {
      if (fn()) clearInterval(timer);
    } catch { /* again */ }
  }, 15);
  t.after(() => clearInterval(timer));
}
const answerNext = (t, root, phase, option, seen = []) => {
  every(t, () => {
    const q = readQuestions(root, phase).find((x) => x.state === 'open');
    if (!q) return false;
    seen.push(q);
    answerQuestion({ root, phase, id: q.id, option, by: 'pane', laneRunning: true });
    return true;
  });
  return seen;
};

test('uat: nothing to check by hand when verification passed', async (t) => {
  const r = await closeRig(t, { setup: (x) => { x.write(`${REL}/05-VERIFICATION.md`, verification('passed')); x.commit('docs: v'); } });
  assert.equal(await runStep(r.ctx, 'uat'), 'skipped');
  assert.equal(r.ctx.state.steps.uat.why, 'verification passed: nothing to check by hand');
  assert.deepEqual(r.turbo.calls, []);
  // the owner's Go on at the verify card holds here too
  const g = await closeRig(t, { setup: (x) => { x.write(`${REL}/05-VERIFICATION.md`, verification('gaps_found')); x.commit('docs: v'); } });
  setStep(g.ctx.state, 'verify', { state: 'done', accepted: 'ask-1', acceptedBy: 'pane', acceptedOn: createHash('sha256').update(verification('gaps_found')).digest('hex') });
  assert.equal(await runStep(g.ctx, 'uat'), 'skipped');
  // v0.8.1: who accepted them, and that they stay open (this report lists none in its frontmatter)
  assert.equal(g.ctx.state.steps.uat.why, `verification gaps accepted by the owner (0 goal(s) stay open in ${REL}/05-VERIFICATION.md): nothing to check by hand`);
  // a state an older turbo saved has no record of who answered: never «by the owner» by default
  const old = await closeRig(t, { setup: (x) => { x.write(`${REL}/05-VERIFICATION.md`, verification('gaps_found')); x.commit('docs: v'); } });
  setStep(old.ctx.state, 'verify', { state: 'done', accepted: 'ask-1', acceptedOn: createHash('sha256').update(verification('gaps_found')).digest('hex') });
  assert.equal(await runStep(old.ctx, 'uat'), 'skipped');
  assert.match(old.ctx.state.steps.uat.why, /^verification gaps accepted on its card \(0 goal\(s\) stay open/);
  // v0.11.2: a report written again with the accepted gaps in new words holds here too
  const said = (words) => `---\nphase: 05-demo\nstatus: gaps_found\nscore: ${words}\ngaps:\n  - truth: "the release is live on the server"\n    status: failed\n    reason: "${words}"\n---\n\n# Verification\n`;
  const again = await closeRig(t, { setup: (x) => { x.write(`${REL}/05-VERIFICATION.md`, said('second run')); x.commit('docs: v'); } });
  setStep(again.ctx.state, 'verify', { state: 'done', accepted: 'ask-1', acceptedBy: 'pane', acceptedOn: createHash('sha256').update(said('first run')).digest('hex'), acceptedGaps: [{ status: 'failed', truth: 'the release is live on the server' }] });
  assert.equal(await runStep(again.ctx, 'uat'), 'skipped');
  assert.match(again.ctx.state.steps.uat.why, /^verification gaps accepted by the owner \(1 goal\(s\) stay open/);
});

test('uat: human_needed runs turbo-uat and the uat commands in the skill\'s order', async (t) => {
  const setup = (x) => {
    x.write(`${REL}/05-VERIFICATION.md`, verification('human_needed'));
    x.write(`${REL}/05-UAT.md`, uatFile([[1, 'the greeting shows', '[pending]'], [2, 'the owner likes it', '[pending]']]));
    x.commit('docs: v and uat');
  };
  const script = { uatResult: { path: `${REL}/05-UAT.md`, text: uatFile([[1, 'the greeting shows', 'pass'], [2, 'the owner likes it', 'pass']]) } };
  const r = await closeRig(t, { script, setup, turbo: { 'uat plan': json({ items: [{ test: 1 }] }), 'uat owner-request': json({ needsOwner: false, sign: [] }) } });
  assert.equal(await runStep(r.ctx, 'uat'), 'done');
  assert.deepEqual(r.turbo.args(), [['uat', 'plan', '5'], ['uat', 'stand', '5', 'cleanup'], ['uat', 'defer', '5', '--rulings'], ['uat', 'owner-request', '5', '--json'], ['uat', 'settle', '5']]);
  const calls = r.f.calls();
  assert.equal(calls[0].argv[calls[0].argv.indexOf('--agent') + 1], 'turbo-uat');
  const said = `Phase 5. Phase directory: ${REL}. Run your procedure and reply with your report.\n\n${STEP_RULES}\n\n`;
  assert.equal(calls[0].stdin.slice(0, said.length), said);
  assert.match(calls[0].stdin.slice(said.length), /^Time limit: turbo ends this session 120 minutes after it began [^\n]*\n$/);
  // B5 A/B: no gsd-verify-work session (its verify:pre and verify:post hooks gate on files the build path does not
  // write); its own canonicalization instead: GSD's UAT predicate, then the report's status
  assert.equal(calls.length, 1);
  const has = (args) => r.gsdCalls.some((a) => JSON.stringify(a) === JSON.stringify(args));
  assert.ok(has(['query', 'uat.complete-session', `${REL}/05-UAT.md`, '--message', 'test(5): complete UAT']));
  assert.ok(has(['phase', 'uat-passed', '5', '--uat-only']));
  assert.ok(has(['query', 'frontmatter.set', `${REL}/05-VERIFICATION.md`, '--field', 'status', '--value', 'passed']));
  assert.match(fs.readFileSync(path.join(r.root, ...`${REL}/05-VERIFICATION.md`.split('/')), 'utf8'), /^status: passed$/m);
  assert.equal(r.git('log', '-1', '--format=%s'), 'docs(phase-5): verification passed after UAT');

  // a UAT with a row still pending is no pass: the report stays human_needed and the step fails
  const p = await closeRig(t, { setup, turbo: { 'uat plan': json({ items: [] }), 'uat owner-request': json({ needsOwner: false, sign: [] }) } });
  await assert.rejects(runStep(p.ctx, 'uat'), /verification human_needed after UAT/);

  // the owner's signature: a held sign-off card; Accept signs those rows, then the step starts again
  const signSetup = (x) => {
    x.write(`${REL}/05-VERIFICATION.md`, verification('human_needed'));
    // (turbo uat sign is a recorded stub here: the rows pass as signing would leave them)
    x.write(`${REL}/05-UAT.md`, uatFile([[1, 'the greeting shows', 'pass'], [2, 'the owner likes it', 'pass']]));
    x.commit('docs: v and uat');
  };
  const s = await closeRig(t, {
    script, setup: signSetup,
    turbo: { 'uat plan': json({ items: [] }), 'uat owner-request': [json({ needsOwner: true, sign: [2], reason: 'row 2' }), json({ needsOwner: false, sign: [] })] },
  });
  const seen = answerNext(t, s.root, '5', 1);
  assert.equal(await runStep(s.ctx, 'uat'), 'done');
  assert.deepEqual([seen[0].held, seen[0].sign, seen[0].signText.length], [true, [2], 1]);
  // #17: the card has details: the UAT file and what the row is
  assert.equal(seen[0].details[0], `UAT file: ${REL}/05-UAT.md`);
  assert.match(seen[0].details[1], /^UAT row 2: (?:class [A-D] (?:recorded by turbo-uat|from the row text)|no class) \(.+\); Accept writes result: pass, source: owner on it \(turbo-run uat sign\), Defer records it as an open follow-up, Fix records it as an issue for a gap round \(turbo-run uat fix\)$/);
  assert.ok(s.turbo.args().some((a) => a.join(' ') === `uat sign 5 --answer ${seen[0].id}`));

  // a row with an issue starts a gap round with the UAT file as the findings
  const gap = compactPlan({ id: '05-03', files: ['src/c.js'], extra: ['gap_closure: true'] });
  const u = await closeRig(t, {
    script: { plans: { [`${REL}/05-03-PLAN.md`]: gap } },
    setup: (x) => {
      for (const [id, req] of [['05-01', 'DEMO-01'], ['05-02', 'DEMO-02']]) {
        x.write(`${REL}/${id}-PLAN.md`, compactPlan({ id, files: [`src/${id}.js`], reqs: [req] }));
        x.write(`${REL}/${id}-SUMMARY.md`, summaryText({ phaseSlug: '05-demo', plan: id }));
      }
      x.write(`${REL}/05-VERIFICATION.md`, verification('human_needed'));
      x.write(`${REL}/05-UAT.md`, uatFile([[1, 'the greeting shows', 'issue']]));
      x.commit('docs: plans, v and uat');
    },
    turbo: { 'uat plan': json({ items: [] }), 'uat owner-request': json({ needsOwner: false, sign: [] }) },
  });
  assert.equal(await runStep(u.ctx, 'uat'), 'gap');
  assert.equal(u.ctx.state.gapRounds, 1);
  const slicer = u.f.calls().find((c) => c.stdin.startsWith('You are the slicer'));
  assert.ok(slicer.stdin.includes(`${REL}/05-UAT.md`));
  // B5: after the slicer read them, the issue rows go back to pending, so the next UAT step re-tests them
  const uatText = fs.readFileSync(path.join(u.root, ...`${REL}/05-UAT.md`.split('/')), 'utf8');
  assert.match(uatText, /result: \[pending\]\r?\nretest: "gap round 1: was an issue/);
  assert.ok(u.git('log', '--format=%s').split(/\r?\n/).includes('test(phase-5): UAT issues back to pending for the re-test after gap round 1'));
});

// A live run of 2026-12-25: GSD's own commit of the finished UAT was ended at its time limit and left its lock, with an index in it, in the
// lane's slot. The step never looked at that answer; the next commit failed, and the whole lane stopped as failed
const inSlot = (x) => {
  x.write(`${REL}/05-VERIFICATION.md`, verification('human_needed'));
  x.write(`${REL}/05-UAT.md`, uatFile([[1, 'the greeting shows', '[pending]']]));
  x.commit('docs: v and uat');
  x.git('remote', 'add', 'origin', x.root);
  fs.writeFileSync(slotRecordFile(x.root), JSON.stringify({ v: 1, k: 1, path: x.root, control: x.root }));
};
// gone: whether the git that was ended is gone. busy: its answers to the commits after it, one each, then GSD's own
async function cutCommit(t, { table, sleep = () => {}, busy = [] }) {
  const box = {};
  const gsd = (args, o = {}) => {
    const lock = path.join(box.root, '.git', 'index.lock');
    const refusal = (reason, error) => (o.json === false ? JSON.stringify({ committed: false, hash: null, reason, error }) : { committed: false, reason });
    if (args[1] === 'uat.complete-session') {
      for (const [f, text] of [[lock, 'DIRC'], [path.join(box.root, '.git', 'next-index-99996.lock'), 'DIRC']]) {
        fs.writeFileSync(f, text);
        fs.utimesSync(f, new Date(Date.now() - 300000), new Date(Date.now() - 300000));
      }
      fs.appendFileSync(path.join(box.root, ...`${REL}/05-UAT.md`.split('/')), '\nupdated\n');
      return { changed: true, status: 'complete', committed: false, reason: 'commit_timeout' };
    }
    if (args[0] === 'commit') {
      if (fs.existsSync(lock)) return refusal('staging_failed', `fatal: Unable to create '${lock}': File exists.`);
      if (busy.length) return refusal(...busy.shift());
    }
    const core = gsdCoreDir(box.root);
    return o.json === false ? gsdText(core, box.root, args) : runGsdJson(core, args, { cwd: box.root });
  };
  return closeRig(t, {
    setup: (x) => { box.root = x.root; inSlot(x); }, script: { uatResult: { path: `${REL}/05-UAT.md`, text: uatFile([[1, 'the greeting shows', 'pass']]) } },
    turbo: { 'uat plan': [json({ items: [{ test: 1 }] }), json({ items: [] })], 'uat owner-request': json({ needsOwner: false, sign: [] }) },
    deps: { gsd, gitLock: { table, lookMs: 40, againMs: 40, patienceMs: 200, sleep } },
  });
}
const subjects = (r) => r.git('log', '--format=%s').split(/\r?\n/);
test('uat: the commit of the finished UAT was ended and left its lock with an index in it: the lock is moved aside, both files are committed, the step goes on', async (t) => {
  const r = await cutCommit(t, { table: () => ({ rows: [{ pid: 1, cmd: 'node x' }], text: '' }) });
  assert.equal(await runStep(r.ctx, 'uat'), 'done', r.lines.join('\n'));
  assert.deepEqual(subjects(r).slice(0, 2), ['docs(phase-5): verification passed after UAT', 'test(5): complete UAT']);
  assert.equal(r.git('status', '--porcelain', '--untracked-files=no'), '');
  assert.deepEqual(fs.readdirSync(path.join(r.root, '.git')).filter((f) => /lock$/.test(f)).map((f) => f.replace(/\d{8}T\d{6}Z/, 'AT')).sort(), ['turbo-aside-AT-index.lock', 'turbo-aside-AT-next-index-99996.lock']);
  assert.equal(readQuestions(r.root, '5').length, 0);
  assert.equal(r.lines.filter((l) => /moved .*index\.lock aside as turbo-aside-\S+-index\.lock, left by a git that was ended \(4 bytes, /.test(l)).length, 1, r.lines.join('\n'));
});

test('uat: a git that lives holds the lock: the step waits, then asks with a card of its own, and Try again saves both files; the lane never fails', { timeout: 60000 }, async (t) => {
  let lives = true;
  const r = await cutCommit(t, { table: () => ({ rows: lives ? [{ pid: 4242, cmd: 'git commit -m x' }] : [{ pid: 1, cmd: 'node x' }], text: '' }) });
  const seen = [];
  every(t, () => {
    const q = readQuestions(r.root, '5').find((x) => x.state === 'open');
    if (!q) return false;
    seen.push(q);
    lives = false;
    // the owner answers sooner than turbo would look at the lock again by itself (on Linux this test did so by chance)
    r.ctx.deps.gitLock.againMs = 60000;
    answerQuestion({ root: r.root, phase: '5', id: q.id, option: 1, by: 'pane', laneRunning: true });
    return true;
  });
  assert.equal(await runStep(r.ctx, 'uat'), 'done', r.lines.join('\n'));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].question, 'Phase 5: a finished step could not be saved in git. What should the build do?');
  assert.deepEqual([seen[0].header, seen[0].options.map((o) => o.label)], ['Save', ['Try again', 'Stop here']]);
  assert.match(seen[0].context, /^Nothing is lost: /);
  const details = seen[0].details.join('\n');
  assert.match(details, /gsd-tools commit "test\(5\): complete UAT": staging_failed/);
  assert.match(details, /a git that may hold it still runs: git commit \(pid 4242\)/);
  assert.ok(details.includes(`${REL}/05-UAT.md`), details);
  assert.deepEqual(subjects(r).slice(0, 2), ['docs(phase-5): verification passed after UAT', 'test(5): complete UAT']);
});

test('uat: that card closes by itself once the git in the way has ended: the commit is made, nobody answers (0.13.7)', { timeout: 60000 }, async (t) => {
  let lives = true;
  const r = await cutCommit(t, { table: () => ({ rows: lives ? [{ pid: 4242, cmd: 'git commit -m x' }] : [{ pid: 1, cmd: 'node x' }], text: '' }) });
  const seen = [];
  every(t, () => {
    const q = readQuestions(r.root, '5').find((x) => x.state === 'open');
    if (!q) return false;
    seen.push(q);
    lives = false;
    return true;
  });
  assert.equal(await runStep(r.ctx, 'uat'), 'done', r.lines.join('\n'));
  assert.equal(seen.length, 1);
  assert.match(seen[0].context, /This card closes by itself/);
  assert.deepEqual([readQuestions(r.root, '5'), r.ctx.state.steps.uat.owed ?? null], [[], null]);
  assert.deepEqual(subjects(r).slice(0, 2), ['docs(phase-5): verification passed after UAT', 'test(5): complete UAT']);
});

// turbo looks at the lock for seconds, and nothing else runs in its process then: an answer given meanwhile was never read
test('uat: Stop here given while turbo looks at the lock, or at the moment the card goes, is taken: an answer that was accepted is never lost (0.13.7)', { timeout: 60000 }, async (t) => {
  const gits = (alive) => ({ rows: alive ? [{ pid: 4242, cmd: 'git commit -m x' }] : [{ pid: 1, cmd: 'node x' }], text: '' });
  const stop = (r, id) => answerQuestion({ root: r.root, phase: '5', id, option: 2, by: 'pane', laneRunning: true });
  const box = {};
  const r = await cutCommit(t, { table: () => {
    const q = box.r && readQuestions(box.r.root, '5').find((x) => x.state === 'open');
    if (q) stop(box.r, box.id = q.id);
    return gits(!box.id);
  } });
  box.r = r;
  assert.equal(await runStep(r.ctx, 'uat'), 'stopped', r.lines.join('\n'));
  assert.ok(!subjects(r).includes('docs(phase-5): verification passed after UAT'), 'nothing went on');
  assert.ok(!r.lines.some((l) => /withdrawn/.test(l)), r.lines.join('\n'));

  // as the log says that the card is gone: refused, or taken, and never both given and lost
  let lives = true;
  const w = await cutCommit(t, { table: () => gits(lives) });
  let given = null;
  const { log } = w.ctx;
  w.ctx.log = (l) => {
    const id = /^card (ask-\d+) withdrawn: /.exec(l)?.[1];
    if (id) {
      try {
        given = stop(w, id).status;
      } catch {
        given = 'refused';
      }
    }
    log(l);
  };
  every(t, () => { if (readQuestions(w.root, '5').some((x) => x.state === 'open')) lives = false; return !lives; });
  const out = await runStep(w.ctx, 'uat');
  assert.deepEqual([given, out], ['refused', 'done'], w.lines.join('\n'));
});

test('uat: a build that ends while that card waits makes the commit first when it goes on, withdraws the card and runs no session again', { timeout: 60000 }, async (t) => {
  let lives = true;
  const r = await cutCommit(t, { table: () => ({ rows: lives ? [{ pid: 4242, cmd: 'git commit -m x' }] : [{ pid: 1, cmd: 'node x' }], text: '' }) });
  r.ctx.deps.checkpoint = (n) => {
    if (n.startsWith('owner:')) writeOwnerStop(r.ctx.control);
  };
  assert.equal(await runStep(r.ctx, 'uat'), 'paused', r.lines.join('\n'));
  assert.deepEqual([r.ctx.state.steps.uat.halt, r.ctx.state.steps.uat.owed.message], ['commit', 'test(5): complete UAT']);
  const sessions = r.f.calls().length;
  lives = false;
  // (the build that goes on is a new process: it remembers no look at the lock. On a fast machine the old one was 40 ms young)
  r.ctx.lockLeft = null;
  r.ctx.startedAt = new Date(Date.now() + 1000);
  assert.equal(await runStep(r.ctx, 'uat'), 'done', r.lines.join('\n'));
  assert.deepEqual([r.f.calls().length, readQuestions(r.root, '5').filter((q) => q.state === 'open').length, r.ctx.state.steps.uat.owed ?? null], [sessions, 0, null]);
  assert.ok(subjects(r).includes('test(5): complete UAT') && subjects(r)[0] === 'docs(phase-5): verification passed after UAT', subjects(r).join(' | '));
});

test('uat: a commit GSD ended at its time limit, with no lock left, is made again; one a hook refuses stops the step as before', async (t) => {
  const none = () => ({ rows: [{ pid: 1, cmd: 'node x' }], text: '' });
  const r = await cutCommit(t, { table: none, busy: [['commit_timeout', 'git commit timed out after 30s'], ['staging_timeout', ''], ['commit_timeout', '']] });
  assert.equal(await runStep(r.ctx, 'uat'), 'done', r.lines.join('\n'));
  assert.equal(readQuestions(r.root, '5').length, 0);
  const o = await cutCommit(t, { table: none, busy: Array.from({ length: 9 }, () => ['commit_failed', 'husky: no']) });
  await assert.rejects(runStep(o.ctx, 'uat'), /^Error: gsd-tools commit "test\(phase-5\): owner-ruled UAT rows as deferred follow-ups": commit_failed$/);
});

// A check the project runs at each commit takes longer than GSD gives a commit: the ended git leaves its lock, which is the trace of that end and
// not its cause. The card closed itself as soon as the lock was gone, the commit was ended again, the next card came, without end.
const oldLock = (root) => {
  const lock = path.join(root, '.git', 'index.lock');
  fs.writeFileSync(lock, 'DIRC');
  fs.utimesSync(lock, new Date(Date.now() - 300000), new Date(Date.now() - 300000));
};
const TOO_SLOW = /this computer is too busy, or a check the project runs at each commit takes too long\. Try again saves them once more\.$/;
// (two seconds after the first card, many times what turbo waits here before it looks at a lock again: what is open then is answered)
function answerLater(t, root, lines, before) {
  const seen = [];
  every(t, () => {
    if (!lines.some((l) => /asked ask-\d+ \(halt: /.test(l))) return false;
    setTimeout(() => {
      before();
      const q = readQuestions(root, '5').find((x) => x.state === 'open');
      if (!q) return;
      seen.push(q);
      answerQuestion({ root, phase: '5', id: q.id, option: 1, by: 'pane', laneRunning: true });
    }, 2000);
    return true;
  });
  return seen;
}
test('uat: a commit that is ended at its time limit each time and leaves its lock: one card, which stands until it is answered and blames no other git (0.13.7)', { timeout: 60000 }, async (t) => {
  let slow = true;
  const r = await cutCommit(t, { table: () => ({ rows: [{ pid: 1, cmd: 'node x' }], text: '' }) });
  const { gsd } = r.ctx.deps;
  r.ctx.deps.gsd = (args, o) => {
    if (args[0] !== 'commit' || !slow || fs.existsSync(path.join(r.root, '.git', 'index.lock'))) return gsd(args, o);
    oldLock(r.root);
    return JSON.stringify({ committed: false, hash: null, reason: 'commit_timeout', error: 'git commit timed out after 30000 ms' });
  };
  const seen = answerLater(t, r.root, r.lines, () => { slow = false; });
  assert.equal(await runStep(r.ctx, 'uat'), 'done', r.lines.join('\n'));
  assert.equal(r.lines.filter((l) => /asked ask-\d+ \(halt: commit\)/.test(l)).length, 1, r.lines.join('\n'));
  assert.ok(!r.lines.some((l) => /card ask-\d+ withdrawn/.test(l)), r.lines.join('\n'));
  assert.match(seen[0].context, TOO_SLOW);
  assert.doesNotMatch(seen[0].context, /Another git command|closes by itself/);
  assert.ok(seen[0].details.some((l) => /commit_timeout$/.test(l)), seen[0].details.join('\n'));
  assert.deepEqual(subjects(r).slice(0, 2), ['docs(phase-5): verification passed after UAT', 'test(5): complete UAT']);
});

test('uat at the gap-round limit: an issue asks the owner; Try again is one more gap round (B5 A/B: the same UAT again and again)', async (t) => {
  const gap = compactPlan({ id: '05-03', files: ['src/c.js'], extra: ['gap_closure: true'] });
  const u = await closeRig(t, {
    script: { plans: { [`${REL}/05-03-PLAN.md`]: gap } },
    setup: (x) => {
      x.write(`${REL}/05-01-PLAN.md`, compactPlan({ id: '05-01', files: ['src/05-01.js'], reqs: ['DEMO-01', 'DEMO-02'] }));
      x.write(`${REL}/05-01-SUMMARY.md`, summaryText({ phaseSlug: '05-demo', plan: '05-01' }));
      x.write(`${REL}/05-VERIFICATION.md`, verification('human_needed'));
      x.write(`${REL}/05-UAT.md`, uatFile([[1, 'the greeting shows', 'issue']]));
      x.commit('docs: plan, v and uat');
    },
    turbo: { 'uat plan': json({ items: [] }), 'uat owner-request': json({ needsOwner: false, sign: [] }) },
  });
  u.ctx.state.gapRounds = 1;
  u.ctx.save();
  const seen = answerNext(t, u.root, '5', 1);
  assert.equal(await runStep(u.ctx, 'uat'), 'gap');
  assert.match(seen[0].question, /still finds gaps/);
  assert.equal(u.ctx.state.gapRounds, 2);
  assert.equal(u.turbo.args().filter((a) => a.join(' ') === 'uat plan 5').length, 1);
});

// live run 2026-12-07: past the gap rounds, Go on led to «verification human_needed after UAT» and nothing more; the
// open row was the controller's (an edit of REQUIREMENTS.md). The stop names the open rows and the controller's way.
test('uat: a stop past the gap rounds names the open UAT rows and, for an issue, the controller\'s attest', async (t) => {
  const u = await closeRig(t, {
    setup: (x) => {
      x.write(`${REL}/05-01-PLAN.md`, compactPlan({ id: '05-01', files: ['src/05-01.js'], reqs: ['DEMO-01', 'DEMO-02'] }));
      x.write(`${REL}/05-01-SUMMARY.md`, summaryText({ phaseSlug: '05-demo', plan: '05-01' }));
      x.write(`${REL}/05-VERIFICATION.md`, verification('human_needed'));
      // row 1: an issue turbo-uat reported in REQUIREMENTS.md; row 2: a lane issue on a row that only cites it
      x.write(`${REL}/05-UAT.md`, ['---', 'status: testing', 'phase: 05-demo', '---', '', '## Tests', '',
        '### 1. Controller: add REQ-9 to .planning/REQUIREMENTS.md', 'expected: REQ-9 is defined', 'result: issue', 'reported: "REQ-9 is absent from .planning/REQUIREMENTS.md"', 'source: turbo-uat', 'class: A', '',
        '### 2. The export writes a CSV file (REQ-9 in .planning/REQUIREMENTS.md)', 'expected: a CSV file is written', 'result: issue', 'reported: "no writeCsv in src/"', 'source: turbo-uat', 'class: A', '',
        '### 3. the greeting shows', 'expected: it works', 'result: pass', '', '## Summary', ''].join('\n'));
      x.commit('docs: plan, v and uat');
    },
    turbo: { 'uat plan': json({ items: [] }), 'uat owner-request': json({ needsOwner: false, sign: [] }) },
  });
  u.ctx.state.gapRounds = 1;
  u.ctx.save();
  // (v0.13.2: the assistant's Go on; the owner's own accepts the rows as they are, the next test)
  every(t, () => Boolean(readQuestions(u.root, '5').find((x) => x.state === 'open')) && Boolean(answerQuestion({ root: u.root, phase: '5', id: 'ask-1', option: 2, by: 'agent', laneRunning: true })));
  await assert.rejects(runStep(u.ctx, 'uat'), (e) => {
    assert.equal(e.message, 'verification human_needed after UAT: UAT rows still open: 1 (issue), 2 (issue). Row 1 reports an issue in a shared planning file (.planning/STATE.md, .planning/ROADMAP.md or .planning/REQUIREMENTS.md), which no lane can edit: the controller does that work on the main branch, then turbo-run uat attest 5 <row> --commit <sha> --file <file> --grep <added text> --grep-absent <removed text> from the main checkout, then turbo-run resume 5 --start');
    return true;
  });
});

// v0.13.2: the card's Go on («accept it as it is and go to the next step») could only fail the lane, and every resume asked
// the same card again
test('uat past the gap rounds: the owner\'s own Go on takes the failed checks on record as open follow-ups, and the step ends (v0.13.2)', async (t) => {
  const u = await closeRig(t, {
    setup: (x) => {
      x.write(`${REL}/05-VERIFICATION.md`, verification('human_needed'));
      x.write(`${REL}/05-UAT.md`, ['---', 'status: testing', 'phase: 05-demo', '---', '', '## Tests', '', '### 1. the greeting shows', 'expected: it works', 'result: issue', 'reported: "it reads Hi"', 'source: turbo-uat', 'class: A', '', '### 2. the farewell shows', 'expected: it works', 'result: pass', '', '## Summary', '', 'issues: 1', ''].join('\n'));
      x.commit('docs: v and uat');
    },
    turbo: { 'uat plan': json({ items: [] }), 'uat owner-request': json({ needsOwner: false, sign: [] }) },
  });
  u.ctx.state.gapRounds = 1;
  u.ctx.save();
  const seen = answerNext(t, u.root, '5', 2);
  assert.equal(await runStep(u.ctx, 'uat'), 'done', u.lines.join('\n'));
  assert.match(seen[0].context, /Your own Go on leaves the problem as it is/);
  const text = fs.readFileSync(path.join(u.root, ...`${REL}/05-UAT.md`.split('/')), 'utf8');
  const [row] = parseUat(text).tests;
  assert.deepEqual([row.result, row.fields.reported], ['skipped', '"it reads Hi"']);
  assert.match(row.fields.reason, /^"Deferred follow-up: accepted as it is by the owner's Go on at ask-1: the check failed and nothing was fixed since; it stays open"$/);
  assert.match(text, /## Deferred Follow-Ups\n\n- test: 1\n/);
  assert.match(fs.readFileSync(reportIn(u.root), 'utf8'), /^status: passed$/m);
});

// #5 (a milestone adopted while a phase was verifying): plain GSD planned and executed gap plans for UAT issues but never
// re-tested them; the build started a new slice round for issues already worked on. They are re-tested first, once.
test('uat: issue rows older than gap plans executed before this build are re-tested, not sliced again; once (#5)', async (t) => {
  const setup = (x) => {
    x.write(`${REL}/05-01-PLAN.md`, compactPlan({ id: '05-01', files: ['src/05-01.js'], reqs: ['DEMO-01', 'DEMO-02'] }));
    x.write(`${REL}/05-01-SUMMARY.md`, summaryText({ phaseSlug: '05-demo', plan: '05-01' }));
    x.write(`${REL}/05-VERIFICATION.md`, verification('human_needed'));
    x.write(`${REL}/05-UAT.md`, uatFile([[1, 'the greeting shows', 'issue']]));
    x.commit('docs: plan, v and uat');
    x.write(`${REL}/05-02-PLAN.md`, compactPlan({ id: '05-02', files: ['src/05-02.js'], extra: ['gap_closure: true'] }));
    x.write(`${REL}/05-02-SUMMARY.md`, summaryText({ phaseSlug: '05-demo', plan: '05-02' }));
    x.commit('docs(05-02): gap closure executed by plain GSD');
  };
  // turbo-run uat plan as it plans: the pending rows only
  const box = {};
  const pending = () => json({ items: fs.readFileSync(path.join(box.root, ...`${REL}/05-UAT.md`.split('/')), 'utf8').split(/\r?\n/).filter((l) => l === 'result: [pending]').map((_, i) => ({ test: i + 1 })) });
  const turbo = () => ({ 'uat plan': pending, 'uat owner-request': json({ needsOwner: false, sign: [] }) });
  const subject = 'test(phase-5): UAT issues back to pending for the re-test: their gap plans ran before this build';
  const gap = compactPlan({ id: '05-03', files: ['src/c.js'], extra: ['gap_closure: true'] });
  const u = await closeRig(t, { setup, turbo: turbo(), script: { plans: { [`${REL}/05-03-PLAN.md`]: gap }, uatResult: { path: `${REL}/05-UAT.md`, text: uatFile([[1, 'the greeting shows', 'pass']]) } } });
  box.root = u.root;
  assert.equal(await runStep(u.ctx, 'uat'), 'done');
  assert.equal(u.ctx.state.gapRounds, 0);
  assert.equal(u.f.calls().some((c) => c.stdin.startsWith('You are the slicer')), false);
  const sha = u.git('log', '-1', '--format=%H', `--grep=${subject}`, '--fixed-strings').trim();
  assert.ok(sha, u.git('log', '--format=%s'));
  assert.match(u.git('show', `${sha}:${REL}/05-UAT.md`), /result: \[pending\]\r?\nretest: "gap plans executed before this build: was an issue/);

  // the re-test finds the issue again: an ordinary gap round, and the rows are never moved back a second time
  const v = await closeRig(t, { setup, turbo: turbo(), script: { plans: { [`${REL}/05-03-PLAN.md`]: gap }, uatResult: { path: `${REL}/05-UAT.md`, text: uatFile([[1, 'the greeting shows', 'issue']]) } } });
  box.root = v.root;
  assert.equal(await runStep(v.ctx, 'uat'), 'gap');
  assert.equal(v.ctx.state.gapRounds, 1);
  assert.equal(v.git('log', '--format=%s').split(/\r?\n/).filter((s) => s === subject).length, 1);
  assert.ok(v.git('log', '--format=%s').split(/\r?\n/).includes('test(phase-5): UAT issues back to pending for the re-test after gap round 1'));
});

test('tests: one full run; red → one fixer → full again → else the owner', async (t) => {
  const r = await closeRig(t, { turbo: { 'test-changed': [{ code: 1, out: 'red\n' }, { code: 0, out: '' }] }, script: { fixes: [{ files: { 'src/fix.js': 'export const fixed = 1;\n' }, result: 'x' }] } });
  assert.equal(await runStep(r.ctx, 'tests'), 'done');
  const full = r.turbo.calls.filter((c) => c.args[0] === 'test-changed');
  assert.equal(full.length, 2);
  assert.deepEqual(full[0].o.env, { TURBO_FULL: '1' });
  assert.ok(full[0].o.logFile.startsWith(path.join(runDir(r.root), 'build-p5', 'tests-full-')));
  const fixer = r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer'));
  assert.equal(fixer.length, 1);
  assert.ok(fixer[0].stdin.includes('.planning/turbo/run/build-p5/tests-full-'));
  assert.match(r.ctx.state.steps.tests.why, /push\.mode off/);

  const red = await closeRig(t, { turbo: { 'test-changed': { code: 1, out: 'red\n' } }, script: { fixes: [{ files: { 'src/fix.js': 'export const fixed = 1;\n' }, result: 'x' }] } });
  const seen = answerNext(t, red.root, '5', 2);
  assert.equal(await runStep(red.ctx, 'tests'), 'stopped');
  assert.match(seen[0].question, /the tests stay red after one fix/);
  assert.equal(red.turbo.calls.filter((c) => c.args[0] === 'test-changed').length, 2, 'a fix that changed something is tested again');
});

test('v0.9.2: a full-run fixer that changes nothing is not followed by the same run again: the card says so at once', async (t) => {
  // seen live in a project's phase 35 (2026-11-11 23:12Z): the project's budget test failed on .planning/STATE.md, the
  // fixer rightly changed nothing (its rule: nothing under .planning/), the build ran the whole suite again (the same
  // red, 2 more minutes) and asked ask-29 with an empty context
  const red = await closeRig(t, { turbo: { 'test-changed': { code: 1, out: 'red\n' } } });
  const seen = answerNext(t, red.root, '5', 2);
  assert.equal(await runStep(red.ctx, 'tests'), 'stopped');
  assert.equal(red.turbo.calls.filter((c) => c.args[0] === 'test-changed').length, 1, 'no second run after a fixer that changed nothing');
  assert.equal(red.f.calls().filter((c) => c.stdin.startsWith('You are the fixer')).length, 1);
  assert.match(seen[0].context, /The fixer changed nothing, so the run was not repeated\./);
});

// (0.13.10: the mark for the full runs after a fixer asks for code; whether the run is made again still asks for any change)
test('a full-run fixer that wrote planning files only has its run again, as ever, and leaves no mark for the full runs after it (0.13.10)', async (t) => {
  const r = await closeRig(t, { turbo: { 'test-changed': [{ code: 1, out: 'red\n' }, { code: 0, out: '' }] }, script: { fixes: [{ files: { '.planning/notes.md': 'the cause\n' }, message: 'docs: the cause', result: 'x' }] } });
  assert.equal(await runStep(r.ctx, 'tests'), 'done', r.lines.join('\n'));
  assert.deepEqual([r.turbo.calls.filter((c) => c.args[0] === 'test-changed').length, r.ctx.state.fullFixed], [2, undefined], r.lines.join('\n'));
});

// v0.13.2: a build that stopped while the full run's card waited ran the whole suite and a fixer before it read the answer,
// also when that was Stop here; the answer was then nobody's.
test('tests: a red card that waited across a restart is answered before any run; code that changed since is run at once and leaves no card open (v0.13.2)', async (t) => {
  const FIX = [{ files: { 'src/fix.js': 'export const fixed = 1;\n' }, result: 'x' }];
  const rig = async (runs) => {
    const r = await closeRig(t, { turbo: { 'test-changed': runs.map((code) => ({ code, out: code ? 'red\n' : '' })) }, script: { fixes: FIX }, deps: { checkpoint: (n) => { if (n === 'owner:ask-1') throw new Error('crash'); } } });
    await assert.rejects(runStep(r.ctx, 'tests'), /crash/);
    r.runs = () => r.turbo.calls.filter((c) => c.args[0] === 'test-changed').length;
    assert.equal(r.runs(), 2);
    r.again = async () => {
      r.ctx.release();
      const ctx = await openBuild(r.root, '5', { resume: true, deps: { ...r.ctx.deps, checkpoint: () => {} } });
      t.after(() => ctx.release());
      return ctx;
    };
    r.answer = (option) => answerQuestion({ root: r.root, phase: '5', id: 'ask-1', option, by: 'pane', laneRunning: true });
    return r;
  };
  const stop = await rig([1, 1, 1]);
  stop.answer(2);
  assert.equal(await runStep(await stop.again(), 'tests'), 'stopped');
  assert.equal(stop.runs(), 2, 'no run and no fixer before Stop here');
  assert.equal(fullFixers(stop).length, 1);

  const retry = await rig([1, 1, 0]);
  retry.answer(1);
  assert.equal(await runStep(await retry.again(), 'tests'), 'done');
  assert.equal(retry.runs(), 3);
  assert.equal(fullFixers(retry).length, 1, 'Try again tests first');

  // mended by hand while nobody answered: turbo goes on by itself
  const mended = await rig([1, 1, 0]);
  mended.write('src/fix.js', 'export const fixed = 2;\n');
  mended.commit('fix: by hand');
  assert.equal(await runStep(await mended.again(), 'tests'), 'done');
  assert.deepEqual(readQuestions(mended.root, '5'), []);
});

test('uat: a sign-off card that waited across a restart is answered before turbo-uat runs again (v0.13.2)', async (t) => {
  const r = await closeRig(t, {
    setup: (x) => {
      x.write(`${REL}/05-VERIFICATION.md`, verification('human_needed'));
      x.write(`${REL}/05-UAT.md`, uatFile([[1, 'The owner signs the release', '[pending]']]));
      x.commit('docs: v and uat');
    },
    turbo: { 'uat plan': json({ items: [{ test: 1 }] }), 'uat owner-request': json({ needsOwner: true, sign: [1] }) },
  });
  const from = (o) => { throw new Error(o); };
  r.ctx.deps.sleep = async () => from('the run ended here');
  await assert.rejects(runStep(r.ctx, 'uat'), /the run ended here/);
  assert.equal(r.ctx.state.steps.uat.sign, 'ask-1');
  r.ctx.release();
  answerQuestion({ root: r.root, phase: '5', id: 'ask-1', option: 2, by: 'pane', laneRunning: true });
  const { sleep, ...deps } = r.ctx.deps;
  const ctx = await openBuild(r.root, '5', { resume: true, deps });
  t.after(() => ctx.release());
  assert.equal(await runStep(ctx, 'uat'), 'stopped');
  assert.equal(r.f.calls().filter((c) => c.argv.includes('turbo-uat')).length, 1);
});

// v0.11.7 (live run 2026-12-04: at close five timing tests of one file went red on a tree a full run had passed seven
// minutes before, while other jobs loaded the machine; the file passed alone, the fixer rightly changed nothing and a
// card went out): the full run's red tests get the merge path's run alone before the fixer. The full run is faked red
// on test/a.test.js; the run alone is a real turbo-run test-changed --only.
const fullRed = { code: 1, out: ['✖ failing tests:', '', 'test at test/a.test.js:3:1', '✖ a (12ms)', '  Error: timed out under load', ''].join('\n') };
const specA = (body) => `const test = require('node:test');\nconst assert = require('node:assert');\ntest('a', () => { ${body} });\n`;
test('v0.11.7: a full run red only on tests that pass when run again alone counts green: no fixer, no card; a test red alone keeps the fixer', async (t) => {
  const setup = (body) => (x) => {
    x.write('test/a.test.js', specA(body));
    x.commit('test: a');
  };
  const r = await closeRig(t, { turbo: { 'test-changed': [fullRed] }, setup: setup('assert.ok(true);') });
  assert.equal(await runStep(r.ctx, 'tests'), 'done');
  assert.equal(r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer')).length, 0);
  assert.deepEqual(readQuestions(r.root, '5'), []);
  assert.equal(r.turbo.calls.filter((c) => c.args[0] === 'test-changed').length, 1);
  const [f] = r.ctx.state.flakes;
  assert.deepEqual([f.after, f.run, f.step, f.tests], [null, 'full', 'tests', ['test/a.test.js > a']]);
  assert.match(f.log, /tests-full-\d+\.log$/);
  assert.match(f.rerun, /tests-rerun-\d+\.log$/);
  assert.ok(r.lines.some((l) => l.endsWith("build: flake: 1 red test passes when run again alone (test/a.test.js > a): that red was not the code's, the full run counts green")), r.lines.join('\n'));

  const red = await closeRig(t, { turbo: { 'test-changed': [fullRed] }, setup: setup("assert.fail('red alone too');") });
  const seen = answerNext(t, red.root, '5', 2);
  assert.equal(await runStep(red.ctx, 'tests'), 'stopped');
  assert.equal(red.f.calls().filter((c) => c.stdin.startsWith('You are the fixer')).length, 1, 'the fixer as before');
  assert.match(seen[0].question, /the tests stay red after one fix/);
  assert.equal(red.ctx.state.flakes, undefined);
  assert.ok(red.lines.some((l) => l.endsWith('build: the 1 red test of the full run stays red when run again alone')), red.lines.join('\n'));
});

// (its red tests are the fake run's; the run alone is the project's own two files: a passes there, b stays red)
test('a part of the full run\'s red tests passes when run again alone: the fixer is told which are its own, the card names only those, the others are kept as flakes', async (t) => {
  const r = await closeRig(t, {
    turbo: { 'test-changed': [dbRed([A_DB, B_NEW])] },
    setup: (x) => {
      x.write('test/a.test.js', "const test = require('node:test');\ntest('a', () => {});\n");
      x.write('test/b.test.js', redSpec('b', 'expected 2, got 1'));
      x.commit('test: a and b');
    },
    script: { fixes: [{ files: {}, result: 'nothing to change' }] },
  });
  const seen = answerNext(t, r.root, '5', 2);
  assert.equal(await runStep(r.ctx, 'tests'), 'stopped', r.lines.join('\n'));
  const [fixer] = fullFixers(r);
  assert.ok(fixer.stdin.includes("Make this red test of the full run pass: test/b.test.js > b. The log also names test/a.test.js > a: green when run again alone, so that red was not the code's and is not yours."), fixer.stdin);
  assert.match(seen[0].context, /^Red tests now: 1\./);
  assert.ok(seen[0].details.includes('red now (1): test/b.test.js > b'), seen[0].details.join('\n'));
  assert.deepEqual(r.ctx.state.flakes.map((f) => [f.run, f.step, f.tests]), [['full', 'tests', ['test/a.test.js > a']]]);
  assert.match(r.lines.join('\n'), /: of the 2 red tests of the full run, 1 stays red when run again alone: test\/b\.test\.js > b; the fixer goes on$/m);
});

// A live run: the first red got its fixer; the full run after it was red in ONE other test, a flake of a busy machine, and a card came
// at once. The rule a red merge has: a red that was not there before the fixer runs again alone first. Green there is not enough after a
// fixer (below): the full run runs once more, here for real.
test('the full run after its fixer is red in another test: that test runs again alone first, green there no card, red there the card (0.13.7)', async (t) => {
  const passes = (name) => `const test = require('node:test');\ntest('${name}', () => {});\n`;
  const rig = (a) => closeRig(t, {
    turbo: { 'test-changed': [dbRed([B_NEW]), dbRed([A_DB])] },
    setup: (x) => {
      x.write('test/a.test.js', a);
      x.write('test/b.test.js', redSpec('b', 'expected 2, got 1'));
      x.commit('test: a and b');
    },
    script: { fixes: [{ files: { 'test/b.test.js': passes('b') }, result: 'mended' }] },
  });
  const full = (r) => r.turbo.calls.filter((c) => c.args[0] === 'test-changed').length;
  const flake = await rig(passes('a'));
  const none = answerNext(t, flake.root, '5', 2);
  assert.equal(await runStep(flake.ctx, 'tests'), 'done', flake.lines.join('\n'));
  assert.deepEqual([fullFixers(flake).length, full(flake), none.length], [1, 2, 0]);
  assert.deepEqual(flake.ctx.state.flakes.map((f) => [f.run, f.step, f.tests]), [['full', 'tests', ['test/a.test.js > a']]]);
  assert.match(fs.readFileSync(String(flake.ctx.state.flakes[0].full), 'utf8'), /^\[turbo-test\] full: TURBO_FULL=1$/m);
  assert.ok(flake.lines.some((l) => l.endsWith("build: flake: 1 red test passes when run again alone, and the full run again is green (test/a.test.js > a): that red was not the code's, the full run counts green")), flake.lines.join('\n'));

  const real = await rig(redSpec('a', 'needs the database'));
  const seen = answerNext(t, real.root, '5', 2);
  assert.equal(await runStep(real.ctx, 'tests'), 'stopped', real.lines.join('\n'));
  assert.deepEqual([fullFixers(real).length, full(real), real.ctx.state.flakes], [1, 2, undefined]);
  assert.match(seen[0].question, /the tests stay red after one fix/);
  assert.equal(real.lines.filter((l) => l.endsWith('build: the 1 red test of the full run stays red when run again alone')).length, 2, real.lines.join('\n'));
  assert.ok(real.lines.some((l) => l.endsWith('build: the full test run after the fix is red in tests its fixer did not get (test/a.test.js > a): its red tests run again alone before the owner is asked')), real.lines.join('\n'));
});

test('the full run after its fixer is red in the test it was red in before: the card at once, no second run alone; another test beside it that passes alone stays on the card (0.13.7)', async (t) => {
  const rig = (second) => closeRig(t, {
    turbo: { 'test-changed': [dbRed([B_NEW]), dbRed(second)] },
    setup: (x) => {
      x.write('test/a.test.js', "const test = require('node:test');\ntest('a', () => {});\n");
      x.write('test/b.test.js', redSpec('b', 'expected 2, got 1'));
      x.commit('test: a and b');
    },
    script: { fixes: [{ files: { 'src/fix.js': 'export const fixed = 1;\n' }, result: 'x' }] },
  });
  const reruns = (r) => fs.readdirSync(path.join(runDir(r.root), 'build-p5')).filter((f) => /^tests-rerun-/.test(f)).length;
  const same = await rig([B_NEW]);
  const seen = answerNext(t, same.root, '5', 2);
  assert.equal(await runStep(same.ctx, 'tests'), 'stopped', same.lines.join('\n'));
  assert.deepEqual([reruns(same), same.ctx.state.flakes], [1, undefined]);
  assert.ok(seen[0].details.includes('red now (1): test/b.test.js > b'), seen[0].details.join('\n'));

  const both = await rig([A_DB, B_NEW]);
  const cards = answerNext(t, both.root, '5', 2);
  assert.equal(await runStep(both.ctx, 'tests'), 'stopped', both.lines.join('\n'));
  assert.equal(reruns(both), 2);
  assert.match(cards[0].context, /^Red tests now: 2\./);
  assert.ok(cards[0].details.some((l) => /^red now \(2\): .*test\/a\.test\.js > a/.test(l)), cards[0].details.join('\n'));
  assert.equal(both.ctx.state.flakes, undefined);
  assert.match(both.lines.join('\n'), /: the 2 red tests of the full run stay red when run again alone \(test\/a\.test\.js > a passed alone, which clears nothing after a fixer\)$/m);
});

// A fixer mended one test with a server on the port another one uses: that one was red in every full run from then on and passed alone, so
// it was called a flake, and the step went on to the push with no full run ever green on that code. fullOnly: such a test.
const fullOnly = (name) => `const test = require('node:test');\nconst assert = require('node:assert');\ntest('${name}', () => { assert.notEqual(process.env.TURBO_FULL, '1', 'its port is taken'); });\n`;
const mended = (name) => `const test = require('node:test');\ntest('${name}', () => {});\n`;
test('after a fixer of the full run a red test that passes alone is cleared by a green full run only: red there too it is the card, and no later run of the phase excuses it (0.13.7)', { timeout: 120000 }, async (t) => {
  const rig = (second, files, fixes) => closeRig(t, {
    turbo: { 'test-changed': second.map((x) => dbRed(x)) },
    setup: (x) => {
      x.write('test/a.test.js', files.a);
      x.write('test/b.test.js', redSpec('b', 'expected 2, got 1'));
      x.commit('test: a and b');
    },
    script: { fixes },
  });
  // the fixer broke another test: the card; Try again runs the full run, which the same test turns red: a fixer, never «green»
  const other = await rig([[B_NEW], [A_DB], [A_DB]], { a: fullOnly('a') }, [{ files: { 'test/b.test.js': mended('b') }, result: 'mended' }, { files: {}, result: 'nothing' }]);
  const cards = answerInTurn(t, other.root, [1, 2]);
  assert.equal(await runStep(other.ctx, 'tests'), 'stopped', other.lines.join('\n'));
  assert.deepEqual([cards.length, fullFixers(other).length, other.ctx.state.flakes], [2, 2, undefined], other.lines.join('\n'));
  assert.ok(cards.every((q) => q.details.includes('red now (1): test/a.test.js > a')), cards[0].details.join('\n'));
  assert.equal(other.lines.filter((l) => /: the 1 red test of the full run passes when run again alone, but not in the full run again \(red: test\/a\.test\.js > a\): after a fixer such a test needs a full run in which it is green; /.test(l)).length, 2, other.lines.join('\n'));
  // (what comes next is a card, and no fixer, right after the first one)
  assert.match(other.lines.find((l) => /needs a full run in which it is green/.test(l)), /; the red stands$/);

  // the fixer's own test, red as before in a full run, and a flake beside it: both pass alone
  const own = await rig([[B_NEW], [B_NEW, A_DB]], { a: mended('a') }, [{ files: { 'test/b.test.js': fullOnly('b') }, result: 'mended' }]);
  const seen = answerInTurn(t, own.root, [2]);
  assert.equal(await runStep(own.ctx, 'tests'), 'stopped', own.lines.join('\n'));
  assert.deepEqual([seen.length, fullFixers(own).length, own.ctx.state.flakes], [1, 1, undefined], own.lines.join('\n'));
  assert.ok(seen[0].details.some((l) => /^red now \(2\): .*test\/b\.test\.js > b/.test(l)), seen[0].details.join('\n'));
});

test('the full run of the close after a fixer of the tests step holds a red test that passes alone to a green full run too; a fixer that changed nothing leaves the first run\'s rule (0.13.7)', { timeout: 120000 }, async (t) => {
  const close = async (fix) => {
    const a = await slotRig(t, {
      files: { 'package.json': `${JSON.stringify({ name: 'app', scripts: { test: 'node --test' } })}\n`, 'test/a.test.js': fullOnly('a'), 'test/b.test.js': redSpec('b', 'expected 2, got 1'), '.planning/turbo/config.json': `${JSON.stringify({ lang: 'en', max_lanes: 1, test: { full: 'node --test' } })}\n` },
      turbo: { 'test-changed': [dbRed([B_NEW]), { code: 0, out: '' }, dbRed([A_DB])] },
      script: { fixes: [{ files: fix ? { 'test/b.test.js': mended('b') } : {}, result: 'x' }, { files: {}, result: 'nothing' }] },
    });
    const cards = answerInTurn(t, a.p.slot, fix ? [2] : [1, 2]);
    assert.equal(await runStep(a.ctx, 'tests'), 'done', a.r.lines.join('\n'));
    return { a, cards, out: await runStep(a.ctx, 'close') };
  };
  const after = await close(true);
  assert.deepEqual([after.out, after.cards.length, after.a.ctx.state.flakes], ['stopped', 1, undefined], after.a.r.lines.join('\n'));
  assert.ok(after.cards[0].details.includes('red now (1): test/a.test.js > a'), after.cards[0].details.join('\n'));
  const idle = await close(false);
  assert.deepEqual([idle.out, idle.cards.length, idle.a.ctx.state.flakes?.map((f) => [f.step, f.tests])], ['done', 1, [['close', ['test/a.test.js > a']]]], idle.a.r.lines.join('\n'));
});

// (0.13.10) The second full run red in another test than the first (test/build-gates.test.mjs has the case that clears both): what is not
// proven green in the other run, or is red when both run together, stands, and the card says what the second run was red in.
test('after a fixer, a full run again that is red in another test clears nothing while that one is red beside the first, or the first run does not name it as passed; the card tells of that run (0.13.10)', { timeout: 200000 }, async (t) => {
  // what a complete first run prints: its plan line and the tests it passed
  const first = (passed) => ({ ...dbRed([A_DB]), out: `[turbo-test] full: TURBO_FULL=1\n${passed.map((n) => `✔ ${n} (1.2ms)\n`).join('')}${dbRed([A_DB]).out}` });
  const rig = async ({ passed = ['b'], a = mended('a'), b = fullOnly('b'), run = first(passed) }) => {
    const r = await closeRig(t, { turbo: { 'test-changed': [run] }, setup: (x) => { x.write('test/a.test.js', a); x.write('test/b.test.js', b); x.commit('test: a and b'); } });
    r.ctx.state.fullFixed = true;
    const cards = answerInTurn(t, r.root, [2]);
    return { r, cards, out: await runStep(r.ctx, 'tests'), text: r.lines.join('\n') };
  };
  const head = ': the 1 red test of the full run passes when run again alone, and the full run again is red in other tests (test/b.test.js > b): ';
  const stands = (x, why) => {
    assert.deepEqual([x.out, x.cards.length, fullFixers(x.r).length, x.r.ctx.state.flakes], ['stopped', 1, 1, undefined], x.text);
    assert.ok(x.r.lines.some((l) => l.endsWith(`${head}${why}; the fixer goes on`)), x.text);
    const [q] = x.cards;
    assert.ok(q.context.includes('Alone it passes, and one more full run of the same code was red in other tests: 1.'), q.context);
    assert.ok(q.details.includes('red now (1): test/a.test.js > a'), q.details.join('\n'));
    assert.ok(q.details.includes('passes when run again alone (1): test/a.test.js > a'), q.details.join('\n'));
    assert.ok(q.details.some((l) => /^one more full run was red in \(1\): test\/b\.test\.js > b; its log: .*tests-full-\d+\.log$/.test(l)), q.details.join('\n'));
  };
  const real = await rig({ b: redSpec('b', 'expected 2, got 1') });
  stands(real, 'test/b.test.js > b is red when the red tests of both runs run together');
  // (0.13.11) its fixer got the first run's log alone, and only the card named the test that was the real red
  const TOLD = /The red tests of that log pass when run again alone, but one more full run of the same code was red in another test: test\/b\.test\.js > b; its log: \S*tests-full-\d+\.log\. The red tests of both runs, run together without the others, were red in test\/b\.test\.js > b; its log: \S*tests-rerun-\d+\.log\. The other test is yours too: the real cause may lie there\./;
  assert.match(fullFixers(real.r)[0].stdin, TOLD);
  // the first run's own test red again in the second is what a fix breaks beside the others: green alone, it is told so, with another one or not
  const AGAIN = 'The red tests of that log pass when run again alone, but one more full run of the same code was red in test/a.test.js > a again';
  const REAL = 'Green alone proves nothing here: a test that is red in both full runs is red beside the other tests, so look for what they share.';
  for (const [b, more, end] of [[mended('b'), '', ''], [fullOnly('b'), ', and in another test: test/b.test.js > b', ' The other test is yours too: the real cause may lie there.']]) {
    const x = await rig({ a: fullOnly('a'), b });
    assert.deepEqual([x.out, x.r.ctx.state.flakes], ['stopped', undefined], x.text);
    const told = fullFixers(x.r)[0].stdin.replace(/its log: \S*tests-full-\d+\.log\./, 'its log: L.');
    assert.ok(told.includes(`${AGAIN}${more}; its log: L. ${REAL}${end}`), told);
  }
  assert.match(fullFixers(real.r)[0].stdin, /tests-full-\d+\.log is the output of tests that failed/);
  // so it can mend that one, and no card comes; red there again it had its turn: the card at once, as for any test its fixer got
  const after = async (fix) => {
    const r = await closeRig(t, {
      turbo: { 'test-changed': [first(['b']), () => (fs.readFileSync(path.join(r.root, 'test/b.test.js'), 'utf8') === mended('b') ? { code: 0, out: '' } : dbRed([B_NEW]))] },
      setup: (x) => { x.write('test/a.test.js', mended('a')); x.write('test/b.test.js', redSpec('b', 'expected 2, got 1')); x.commit('test: a and b'); },
      script: { fixes: [{ files: fix, result: 'x' }] },
    });
    r.ctx.state.fullFixed = true;
    const cards = answerInTurn(t, r.root, [2]);
    return { out: await runStep(r.ctx, 'tests'), cards: cards.length, fixers: fullFixers(r).length, text: r.lines.join('\n') };
  };
  const good = await after({ 'test/b.test.js': mended('b') });
  assert.deepEqual([good.out, good.cards, good.fixers], ['done', 0, 1], good.text);
  const bad = await after({ 'src/a.js': 'module.exports = () => 3;\n' });
  assert.deepEqual([bad.out, bad.cards, bad.fixers], ['stopped', 1, 1], bad.text);
  assert.doesNotMatch(bad.text, /red in tests its fixer did not get/);
  const UNPROVEN = 'one of the two runs shows neither every one of them as passed nor its whole file, with as many tests and none skipped';
  stands(await rig({ passed: [] }), UNPROVEN);
  // cut off: no word that it held every test
  stands(await rig({ run: { ...dbRed([A_DB]), out: `✔ b (1.2ms)\n${dbRed([A_DB]).out}` } }), 'one of the two is no full run by its own output');
  // and with all of it told, both are flakes
  const clear = await rig({});
  assert.deepEqual([clear.out, clear.cards.length, clear.r.ctx.state.flakes?.length], ['done', 0, 2], clear.text);
});

test('the red card tells of the full run made again after its red tests passed alone, in both languages (0.13.10)', () => {
  const say = (second, lang = 'en') => haltQuestion('red', { phase: '5', lang, facts: { now: ['test/a.test.js > a', 'test/c.test.js > c'], whole: false, step: 'tests', log: 'x.log', second: { log: 'y.log', ...second } } });
  const OTHER = { red: ['test/b.test.js > b'], both: [] };
  assert.match(say(OTHER).context, /^Red tests now: 2\. Alone they pass, and one more full run of the same code was red in other tests: 1\.$/);
  assert.match(say(OTHER, 'ru').context, /^Красных тестов сейчас: 2\. По отдельности они проходят, а ещё один полный прогон того же кода упал на других тестах: 1\.$/);
  const BOTH = { red: ['test/a.test.js > a', 'test/b.test.js > b'], both: ['test/a.test.js > a'] };
  assert.match(say(BOTH).context, /Alone they pass, but one more full run of the same code was red in 1 of them again\.$/);
  assert.match(say(BOTH, 'ru').context, /По отдельности они проходят, но ещё один полный прогон того же кода снова упал на них: 1 из 2\.$/);
  const CUT = { red: null, both: [], why: 'it ran out of time: the limit of 120 min' };
  assert.match(say(CUT).context, /Alone they pass, but one more full run of the same code told nothing about single tests\.$/);
  assert.match(say(CUT, 'ru').context, /По отдельности они проходят, но ещё один полный прогон того же кода не сказал ничего об отдельных тестах\.$/);
  assert.ok(say(CUT).details.includes('one more full run did not tell its tests one by one (it ran out of time: the limit of 120 min); its log: y.log'), say(CUT).details.join('\n'));
  const TOGETHER = { ...OTHER, together: { red: ['test/b.test.js > b'], log: 'z.log' } };
  assert.match(say(TOGETHER).context, /was red in other tests: 1\. The red tests of both runs, run together without the others, are red again: 1\.$/);
  assert.match(say(TOGETHER, 'ru').context, /упал на других тестах: 1\. Красные тесты обоих прогонов, запущенные вместе без остальных, снова упали: 1\.$/);
  assert.ok(say(TOGETHER).details.includes('red when the red tests of both runs ran together (1): test/b.test.js > b; its log: z.log'), say(TOGETHER).details.join('\n'));
  for (const lang of ['en', 'ru']) for (const x of [OTHER, BOTH, CUT, TOGETHER]) assert.doesNotThrow(() => laneQuestion({ ...say(x, lang), phase: '5', id: 'ask-1', lang }));
});

// (0.13.10, the hostile read) An older turbo did the review: its fixer took the port of a test, and no mark says so.
test('a phase begun by an older turbo, which kept no mark of its fixers, holds its full runs to a green one too; a new phase does not (0.13.10)', { timeout: 120000 }, async (t) => {
  const rig = async (older) => {
    const r = await closeRig(t, { turbo: { 'test-changed': [dbRed([A_DB])] }, setup: (x) => { x.write('test/a.test.js', fullOnly('a')); x.commit('test: a'); } });
    if (older) delete r.ctx.state.fixMarks;
    r.ctx.save();
    r.ctx.release();
    const ctx = await openBuild(r.root, '5', { resume: true, deps: r.ctx.deps });
    t.after(() => ctx.release());
    const cards = answerInTurn(t, r.root, [2]);
    return { ctx, cards, lines: r.lines, out: await runStep(ctx, 'tests') };
  };
  const old = await rig(true);
  assert.deepEqual([old.out, old.cards.length, old.ctx.state.flakes, old.ctx.state.fullFixed], ['stopped', 1, undefined, true], old.lines.join('\n'));
  assert.equal(old.lines.filter((l) => l.endsWith(': an older turbo began this phase and kept no mark of its fixers: from now on a red test that passes alone needs a green full run too')).length, 1, old.lines.join('\n'));
  const fresh = await rig(false);
  assert.deepEqual([fresh.out, fresh.cards.length, fresh.ctx.state.flakes?.length, fresh.ctx.state.fullFixed], ['done', 0, 1, undefined], fresh.lines.join('\n'));
});

test('a full run red in a test red at the phase base and in one that passes when run again alone: nothing of this phase is red, so the base card, no fixer', async (t) => {
  const r = await closeRig(t, {
    turbo: { 'test-changed': [dbRed([A_DB, B_NEW])] },
    setup: (x) => {
      x.write('test/a.test.js', redSpec('a', 'needs the database'));
      x.write('test/b.test.js', "const test = require('node:test');\ntest('b', () => {});\n");
      x.commit('test: a and b');
    },
  });
  setBaseRed(r, [A_DB]);
  const seen = answerNext(t, r.root, '5', 1);
  assert.equal(await runStep(r.ctx, 'tests'), 'stopped', r.lines.join('\n'));
  assert.deepEqual([fullFixers(r).length, seen[0].question, seen[0].context], [0, BASE_Q.en, BASE_CONTEXT.en(1)]);
});

// --- #42: a full run red only in tests red at the phase base ---------------------------------------------------------

// #42 (a full run red in 105 files, each one red at the phase base the same way: suites that need a disposable database
// and fail on purpose without its variable, and two timing tests; the fixer changed nothing, and the card offered Try
// again, which runs the same command): the phase's full run still excuses none of them, on purpose, but it sends no
// fixer for a red that holds nothing of this phase, and its card says so and what changes it. The build step's base
// record is set here as baseRedOf keeps it (its tests, and how each fails there).
const dbRed = (tests) => ({ code: 1, out: ['✖ failing tests:', '', ...tests.flatMap(([file, name, why]) => [`test at ${file}:3:1`, `✖ ${name} (12ms)`, `  Error: ${why}`, '']), 'ℹ tests 3', `ℹ fail ${tests.length}`, ''].join('\n') });
const A_DB = ['test/a.test.js', 'a', 'needs the database'];
const B_NEW = ['test/b.test.js', 'b', 'expected 2, got 1'];
const redSpec = (name, why) => `const test = require('node:test');\nconst assert = require('node:assert');\ntest('${name}', () => { assert.fail('${why}'); });\n`;
const dbFiles = (x) => {
  x.write('test/a.test.js', redSpec('a', 'needs the database'));
  x.write('test/b.test.js', redSpec('b', 'expected 2, got 1'));
  x.commit('test: a and b');
};
const BASE_LOG = (r) => path.join(runDir(r.root), 'build-p5', 'tests-base-abc1234.log');
function setBaseRed(r, base, { out = dbRed(base).out, signs = failureSigns(out, { roots: [r.root] }) } = {}) {
  r.ctx.state.baseRed = { sha: r.ctx.state.base, green: false, tests: failingTests(out, { roots: [r.root] }), known: true, why: null, log: BASE_LOG(r), signs, lockMissing: null, at: '2026-12-01T00:00:00.000Z' };
  r.ctx.save();
}
// Answers the open cards of phase 5 in turn with the options given, and keeps them in seen.
function answerInTurn(t, root, options, seen = []) {
  every(t, () => {
    const q = readQuestions(root, '5').find((x) => x.state === 'open' && !seen.some((y) => y.id === x.id));
    if (!q) return false;
    answerQuestion({ root, phase: '5', id: q.id, option: options[seen.length], by: 'pane', laneRunning: true });
    seen.push(q);
    return seen.length >= options.length;
  });
  return seen;
}
const fullFixers = (r) => r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer'));
// Answers every open card of phase 5 with its «Stop here» option, found by its label (the base card shows it first, the
// plain red card last), and keeps the cards in seen.
function stopEach(t, root, seen = []) {
  every(t, () => {
    const q = readQuestions(root, '5').find((x) => x.state === 'open' && !seen.some((y) => y.id === x.id));
    if (!q) return false;
    answerQuestion({ root, phase: '5', id: q.id, option: q.options.findIndex((o) => o.label === 'Stop here') + 1, by: 'pane', laneRunning: true });
    seen.push(q);
    return false;
  });
  return seen;
}
const BASE_Q = {
  en: "Phase 5: the phase's full test run is red only in tests that were already red before this phase started. What should the build do?",
  ru: 'Фаза 5: полный прогон тестов фазы красный только в тестах, которые были красными ещё до начала этой фазы. Что делать сборке?',
};
// review of #42: lanes.env is named only in a lane slot, the one place it is applied (the main checkout keeps its own
// environment); lanes.preflight everywhere
const BASE_CONTEXT = {
  en: (n, slot = false) => `${n === 1 ? 'This test was' : `These ${n} tests were`} red before this phase started and ${n === 1 ? 'fails' : 'fail'} the same way now: nothing of this phase is red, so there is nothing for a fixer to fix. The phase's full test run ${n === 1 ? 'does not excuse it' : 'excuses none of them'}, so as the tests stand here it cannot be green. The ways out: give the tests what they need on this machine (\`lanes.preflight\` starts their services${slot ? ', `lanes.env` sets their values' : ''}), or set a \`test.full\` that can be green here${slot ? ', or mend them on the main branch (this lane takes it in before its next run)' : ''}. Try again is for after that change.`,
  ru: (n, slot = false) => `${n === 1 ? 'Этот тест был красным' : `Эти тесты (${n}) были красными`} ещё до начала этой фазы и ${n === 1 ? 'падает' : 'падают'} так же: красного от этой фазы нет, поэтому исправляющему здесь нечего чинить. Полный прогон тестов фазы ${n === 1 ? 'его не прощает' : 'не прощает ни одного из них'}, поэтому, пока тесты здесь такие, зелёным он не станет. Выход: дать тестам то, что им нужно на этом компьютере (\`lanes.preflight\` запускает их службы${slot ? ', `lanes.env` задаёт их значения' : ''}), или задать \`test.full\`, который здесь может быть зелёным${slot ? ', или починить их в основной ветке (перед следующим прогоном полоса возьмёт её к себе)' : ''}. «Ещё раз» — после такого изменения.`,
};
// the same card once the main branch was taken in and its own tests are red the same way (variant main); in a slot a
// third way out: the lane takes the main branch in before its next run
const MAIN_Q = {
  en: "Phase 5: the phase's full test run is red only in tests that are red on the main branch too. What should the build do?",
  ru: 'Фаза 5: полный прогон тестов фазы красный только в тестах, которые красные и в основной ветке. Что делать сборке?',
};
// review of #42: in a lane slot a change of the slot's turbo config must be committed there (the close step's integrate
// refuses an uncommitted change); the card's details say so, only there
// (third review: a line of its own, so a long config path never cuts it at the card's cap on a details line)
const SLOT_CLAUSE = 'in this lane slot a change of that turbo config must be committed here: the close step does not take in the main branch over an uncommitted change';

// v0.13.2: the verify card said that Go on fits a goal that waits for a live step, and recommended one more round
test('the verify card recommends Go on when every goal left waits for a live step or the owner, one more round when one is code (v0.13.2)', () => {
  const card = (truths, more = {}, lang = 'en') => haltQuestion('verify', { phase: '5', lang, facts: { gaps: truths.map((truth) => ({ status: 'failed', truth })), rounds: 1, ...more } });
  const live = ['EXECUTION-ONLY: the release answers its users', 'The owner checks the live page on production', 'OWNER ONLY: the new key is in place'];
  for (const lang of ['en', 'ru']) {
    const q = card(live, {}, lang);
    assert.equal(q.options[q.recommended - 1].label, lang === 'ru' ? 'Дальше' : 'Go on');
    assert.match(q.context, lang === 'ru' ? /ещё один круг доработки её не закроет/ : /one more round of work cannot close it/);
    laneQuestion({ ...q, phase: '5', id: 'ask-1', lang });
  }
  assert.equal(card([...live, 'the greeting is trimmed']).recommended, 1);
  assert.equal(card(live, { variant: 'unsigned', by: 'agent' }).recommended, 1, 'there only the owner\'s own answer counts');
  assert.equal(card(live, { issues: ['1. the page shows'] }).recommended, 1);
});

test('#42: the card of a full run red only in tests red before the phase: plain words in both languages, the ways out, no machine line; the base and the config in the details', () => {
  for (const [lang, n, slot] of [['en', 1, false], ['en', 105, false], ['en', 105, true], ['ru', 1, false], ['ru', 105, false], ['ru', 1, true]]) {
    {
      // (third review) a slot's config path long enough that one details line could not hold it and the clause
      const config = slot ? `D:\\home\\dev\\${'lanes-of-a-long-project-name\\'.repeat(5)}lane-2\\.planning\\turbo\\config.json` : 'D:\\home\\dev\\app\\.planning\\turbo\\config.json';
      if (slot) assert.ok(config.length > 140, String(config.length));
      const now = Array.from({ length: n }, (_, i) => `test/db${i}.test.js > reads row ${i}`);
      const env = { en: 'connections to this machine itself failed in several test files at once', ru: 'подключения к самому этому компьютеру не удались сразу в нескольких файлах тестов', sign: 'connect ECONNREFUSED 127.0.0.1' };
      const facts = { variant: 'base', whole: false, now, line: '', log: 'D:\\home\\dev\\app\\.planning\\turbo\\run\\build-p5\\tests-full-1.log', step: 'tests', env, base: { sha: 'abc1234def5678', log: 'D:\\home\\dev\\app\\.planning\\turbo\\run\\build-p5\\tests-base-abc1234.log' }, config, ...(slot ? { slot: true } : {}) };
      const h = haltQuestion('red', { phase: '5', lang, facts });
      assert.equal(h.question, BASE_Q[lang]);
      assert.equal(h.context, BASE_CONTEXT[lang](n, slot), 'the base words alone: no count line, no machine line that says Try again fits');
      assert.deepEqual(h.options.map((o) => o.label), lang === 'en' ? ['Try again', 'Stop here'] : ['Ещё раз', 'Остановить']);
      // review of #42: Try again is for after a change, so the card recommends Stop here (turbo-run resume after the
      // change does what Try again does); an assistant that takes the recommended option never loops on the same run
      assert.equal(h.recommended, 2);
      const card = laneQuestion({ ...h, phase: '5', id: 'ask-1', lang });
      assert.deepEqual(card.options.map((o) => [o.label, o.recommended]), lang === 'en' ? [['Stop here', true], ['Try again', false]] : [['Остановить', true], ['Ещё раз', false]]);
      assert.equal(card.context, h.context, 'the card keeps the context whole');
      for (const line of [`red at the phase base abc1234 too, failing there the same way: all ${n}; the base run's log: ${facts.base.log}`, `the turbo config the next full run reads: ${config}`, ...(slot ? [SLOT_CLAUSE] : []), `environment signature: ${env.sign}`, 'step: tests']) assert.ok(card.details.includes(line), card.details.join('\n'));
      assert.equal(card.details.includes(SLOT_CLAUSE), slot);
    }
  }
});

test('#42: a full run red only in tests red at the phase base, failing there the same way: no fixer; the card says so, and Try again runs the full run again', async (t) => {
  const r = await closeRig(t, { turbo: { 'test-changed': [dbRed([A_DB]), dbRed([A_DB])] }, setup: dbFiles });
  setBaseRed(r, [A_DB]);
  // the card puts its recommended option, Stop here, first: Try again is its option 2
  const seen = answerInTurn(t, r.root, [2, 1]);
  assert.equal(await runStep(r.ctx, 'tests'), 'stopped', r.lines.join('\n'));
  assert.equal(fullFixers(r).length, 0, 'nothing of this phase to fix');
  assert.equal(r.turbo.calls.filter((c) => c.args[0] === 'test-changed').length, 2, 'the full run, and again after Try again');
  assert.deepEqual(seen.map((q) => q.question), [BASE_Q.en, BASE_Q.en]);
  assert.equal(seen[0].context, BASE_CONTEXT.en(1));
  const sha = r.ctx.state.base.slice(0, 7);
  for (const line of ['red now (1): test/a.test.js > a', `red at the phase base ${sha} too, failing there the same way: all 1; the base run's log: ${BASE_LOG(r)}`, `the turbo config the next full run reads: ${path.join(r.root, '.planning', 'turbo', 'config.json')}`, 'step: tests']) assert.ok(seen[0].details.includes(line), seen[0].details.join('\n'));
  const text = r.lines.join('\n');
  // its red test ran alone first, as for any red full run: red there too
  assert.match(text, /: the 1 red test of the full run stays red when run again alone$/m);
  assert.match(text, new RegExp(`: the full test run is red only in tests red at the phase base ${sha} that fail there the same way \\(1: test/a\\.test\\.js > a\\): nothing of this phase is red, so no fixer; the phase's full run excuses none of them$`, 'm'));
  assert.equal(readLaneStatus(r.root, '5').reason, "phase 5 build stopped at step tests: the phase's full test run is red only in tests that were already red before this phase started");
  assert.equal(r.ctx.state.baseRed.excused, undefined, 'the full run excuses nothing, so nothing is recorded as excused');
});

test('#42 review: the base card of a build in a lane slot names lanes.env, and its details say a change of the slot\'s turbo config must be committed there', async (t) => {
  const a = await slotRig(t, { files: { 'test/a.test.js': redSpec('a', 'needs the database') }, turbo: { 'test-changed': [dbRed([A_DB])] } });
  a.ctx.state.base = a.p.inSlot('rev-parse', 'HEAD');
  a.ctx.settings.flakeRerun = false;
  setBaseRed({ ctx: a.ctx, root: a.p.slot }, [A_DB]);
  const seen = answerNext(t, a.p.slot, '5', 1);
  assert.equal(await runStep(a.ctx, 'tests'), 'stopped', a.r.lines.join('\n'));
  assert.equal(seen[0].question, BASE_Q.en);
  assert.equal(seen[0].context, BASE_CONTEXT.en(1, true));
  for (const line of [`the turbo config the next full run reads: ${path.join(a.p.slot, '.planning', 'turbo', 'config.json')}`, SLOT_CLAUSE]) assert.ok(seen[0].details.includes(line), seen[0].details.join('\n'));
  // the base record read by the full run's judgement is told too (once per base sha), with the slot's words
  assert.deepEqual(a.r.notified.map((n) => [n.key, n.vars.slot]), [['baseRedAhead', 'yes']]);
  assert.match(msg('en', 'baseRedAhead', a.r.notified[0].vars).body, /\(lanes\.preflight starts its services, lanes\.env sets its values\).*This phase runs in a lane slot: commit the change there/);
});

test('#42: a full run red in a test of this phase beside one red at the phase base: the fixer as before; the card counts the one red before the phase', async (t) => {
  const r = await closeRig(t, { turbo: { 'test-changed': [dbRed([A_DB, B_NEW]), dbRed([A_DB, B_NEW])] }, setup: dbFiles, script: { fixes: [{ files: { 'src/fix.js': 'export const fixed = 1;\n' }, result: 'x' }] } });
  setBaseRed(r, [A_DB]);
  const seen = answerNext(t, r.root, '5', 2);
  assert.equal(await runStep(r.ctx, 'tests'), 'stopped', r.lines.join('\n'));
  assert.equal(fullFixers(r).length, 1);
  assert.match(seen[0].question, /the tests stay red after one fix/);
  assert.match(seen[0].context, /Red tests now: 2\. Of them, red before this phase too and failing the same way: 1; the phase's full test run excuses none of them\./);
  assert.ok(seen[0].details.includes('red at the phase base too, failing there the same way (1): test/a.test.js > a'), seen[0].details.join('\n'));
  assert.match(r.lines.join('\n'), new RegExp(`: of the 2 red tests of the full run, 1 was red at the phase base ${r.ctx.state.base.slice(0, 7)} and fails there the same way; the phase's full run excuses none of them$`, 'm'));
});

// the fixer of this phase's own red leaves only the base red: the base card after it, whose words hold for a run that
// had a fixer before it as well
test('#42: a fixer that leaves only tests red at the phase base: the base card after it, no second fixer', async (t) => {
  const r = await closeRig(t, { turbo: { 'test-changed': [dbRed([A_DB, B_NEW]), dbRed([A_DB])] }, setup: dbFiles, script: { fixes: [{ files: { 'src/fix.js': 'export const fixed = 1;\n' }, result: 'x' }] } });
  setBaseRed(r, [A_DB]);
  const seen = answerNext(t, r.root, '5', 1); // Stop here, the base card's first and recommended option
  assert.equal(await runStep(r.ctx, 'tests'), 'stopped', r.lines.join('\n'));
  assert.equal(fullFixers(r).length, 1, 'the fixer of the red test of this phase, then none');
  assert.equal(r.turbo.calls.filter((c) => c.args[0] === 'test-changed').length, 2);
  assert.equal(seen[0].question, BASE_Q.en);
  assert.equal(seen[0].context, BASE_CONTEXT.en(1));
});

// review of #42: the full run's judgement keeps a test as red at the base, failing there the same way, only when both
// runs show how it fails, in more than its own name. A failure line missing at the base or in the full run, or jest's
// title line (failureSigns takes «● <suite> › <name>» as the failure of its file), compares nothing: the test is this
// phase's red, and goes the old way (its fixer, then the plain card). Runs alone are off here: the judgement alone.
const NODE_NO_LINE = { code: 1, out: ['✖ failing tests:', '', 'test at test/a.test.js:3:1', '✖ a (12ms)', '', 'ℹ tests 3', 'ℹ fail 1', ''].join('\n') };
const jestRed = (why) => ({ code: 1, out: ['FAIL test/db.test.js', '  ● db › reads a row', '', `    Error: ${why}`, '', '      at Object.<anonymous> (test/db.test.js:3:11)', '', 'Tests:       1 failed, 2 passed, 3 total', ''].join('\n') });
// third review of #42 (a live pytest 9.2.0 run with its output in a file): pytest takes 80 columns and cuts the message
// of its summary line, so with an id of middling length only the exception's class is left, at the base and after the
// phase broke the test another way alike
const pyCut = (why) => ({ code: 1, out: ['F', '=================================== FAILURES ===================================', '______________________ test_refund_is_applied_to_the_card ______________________', '', '    def test_refund_is_applied_to_the_card():', `>       assert refund(10) == 10, "${why}"`, `E       AssertionError: ${why}`, '', 'tests/test_pay.py:5: AssertionError', '=========================== short test summary info ============================', 'FAILED tests/test_pay.py::test_refund_is_applied_to_the_card - AssertionError...', '1 failed in 0.15s', ''].join('\n') });
// (a live node 24 run) a file that ends through process.exit(1) or process.exitCode = 1 with no error line: node's bare
// 'test failed', at the base and after the phase alike
const NODE_EXIT = { code: 1, out: ['✖ failing tests:', '', 'test at test/exit.test.js:1:1', '✖ test/exit.test.js (78.6ms)', "  'test failed'", '', 'ℹ tests 1', 'ℹ fail 1', ''].join('\n') };
// jest --verbose: what stands first under its FAIL line is a describe name, or, with no describe, a «✕ <name> (N ms)» line
const jestVerbose = (why, { describe = true, passedFirst = false } = {}) => ({ code: 1, out: ['FAIL test/db.test.js', ...(describe ? ['  db', '    ✕ reads a row (3 ms)', '    ✓ other (1 ms)', '', '  ● db › reads a row'] : [...(passedFirst ? ['  ✓ other (1 ms)', '  ✕ reads a row (3 ms)'] : ['  ✕ reads a row (3 ms)', '  ✓ other (1 ms)']), '', '  ● reads a row']), '', `    Error: ${why}`, '', 'Tests:       1 failed, 1 passed, 2 total', ''].join('\n') });
for (const [what, run, base, named] of [
  ['no failure line at the phase base', dbRed([A_DB]), (r) => setBaseRed(r, [A_DB], { signs: {} }), 'test/a.test.js > a'],
  ['no failure line in the full run', NODE_NO_LINE, (r) => setBaseRed(r, [A_DB]), 'test/a.test.js > a'],
  ['only the test\'s own name as its failure (jest\'s title line)', jestRed('expected 2, got 1'), (r) => setBaseRed(r, [], { out: jestRed('DATABASE_URL is not set').out }), 'test/db.test.js'],
  ['pytest\'s summary line cut short in both runs', pyCut('the refund amount is wrong after this phase'), (r) => setBaseRed(r, [], { out: pyCut('the database is not configured for this run').out }), 'tests/test_pay.py::test_refund_is_applied_to_the_card'],
  ['node\'s bare \'test failed\' in both runs', NODE_EXIT, (r) => setBaseRed(r, [], { out: NODE_EXIT.out }), 'test/exit.test.js'],
  ['jest --verbose, a describe name first under its FAIL line', jestVerbose('TypeError: row.id is not a function'), (r) => setBaseRed(r, [], { out: jestVerbose('DATABASE_URL is not set').out }), 'test/db.test.js'],
  ['jest --verbose, a «✕» line first under its FAIL line', jestVerbose('TypeError: row.id is not a function', { describe: false }), (r) => setBaseRed(r, [], { out: jestVerbose('DATABASE_URL is not set', { describe: false }).out }), 'test/db.test.js'],
  ['jest --verbose, a passed test\'s «✓» line first under its FAIL line', jestVerbose('TypeError: row.id is not a function', { describe: false, passedFirst: true }), (r) => setBaseRed(r, [], { out: jestVerbose('DATABASE_URL is not set', { describe: false, passedFirst: true }).out }), 'test/db.test.js'],
]) {
  test(`#42 review: a test red at the phase base with ${what} is no base red for the full run: its fixer, then the plain card`, { timeout: 120000 }, async (t) => {
    const r = await closeRig(t, { turbo: { 'test-changed': [run, run] }, script: { fixes: [{ files: { 'src/fix.js': 'export const fixed = 1;\n' }, result: 'x' }] } });
    base(r);
    r.ctx.settings.flakeRerun = false;
    const seen = stopEach(t, r.root);
    assert.equal(await runStep(r.ctx, 'tests'), 'stopped', r.lines.join('\n'));
    assert.equal(fullFixers(r).length, 1, 'its fixer');
    assert.match(seen[0].question, /the tests stay red after one fix/);
    // (third review) nor counted on the plain card as red before the phase and failing the same way
    assert.doesNotMatch(seen[0].context, /red before this phase too/);
    const text = r.lines.join('\n');
    assert.doesNotMatch(text, /the full test run is red only in tests red at the phase base|red at the phase base [0-9a-f]{7} and fails? there the same way/);
    const line = text.split('\n').find((l) => l.includes('the full run cannot compare with the base')) ?? '';
    assert.match(line, /base red: (?:a test|\d+ tests) red at the phase base that the full run cannot compare with the base \(no failure line on one side, or one that tells nothing of how it fails: the test's own name, pytest's summary line cut short, node's bare 'test failed'\), so (?:it counts|they count) as this phase's red: /, text);
    assert.ok(line.includes(named), line);
  });
}

// third review of #42: node's other generic line, «test did not finish before its parent and was cancelled» (the tests
// of a suite whose before hook failed, the usual shape of #42), still compares: such a full run keeps its base card
test('#42 review: tests of a suite whose before hook failed, red the same way at the base and in the full run, keep the base card', { timeout: 120000 }, async (t) => {
  const cancelled = { code: 1, out: ['✖ failing tests:', '', 'test at test/db.test.js:5:3', '✖ reads a row (0.4ms)', "  'test did not finish before its parent and was cancelled'", '', 'ℹ tests 1', 'ℹ fail 1', ''].join('\n') };
  const r = await closeRig(t, { turbo: { 'test-changed': [cancelled, cancelled] }, script: { fixes: [{ files: { 'src/fix.js': 'export const fixed = 1;\n' }, result: 'x' }] } });
  setBaseRed(r, [], { out: cancelled.out });
  r.ctx.settings.flakeRerun = false;
  const seen = stopEach(t, r.root);
  assert.equal(await runStep(r.ctx, 'tests'), 'stopped', r.lines.join('\n'));
  assert.equal(fullFixers(r).length, 0);
  assert.equal(seen[0].question, BASE_Q.en);
});

test('#42: a test red at the phase base that fails another way in the full run is this phase\'s red: its fixer, then the red card', async (t) => {
  const r = await closeRig(t, { turbo: { 'test-changed': [dbRed([A_DB]), dbRed([A_DB])] }, setup: dbFiles, script: { fixes: [{ files: { 'src/fix.js': 'export const fixed = 1;\n' }, result: 'x' }] } });
  setBaseRed(r, [['test/a.test.js', 'a', 'connection refused']]);
  const seen = answerNext(t, r.root, '5', 2);
  assert.equal(await runStep(r.ctx, 'tests'), 'stopped', r.lines.join('\n'));
  assert.equal(fullFixers(r).length, 1);
  assert.match(seen[0].question, /the tests stay red after one fix/);
  assert.match(r.lines.join('\n'), /base red: a test red at the phase base fails another way now, so it counts as red/);
});

test('#42: with no record of the phase base, or a green one, a red full run goes as before: no base run, its fixer, the red card', async (t) => {
  for (const base of [null, 'green']) {
    const r = await closeRig(t, { turbo: { 'test-changed': [dbRed([A_DB]), dbRed([A_DB])] }, setup: dbFiles, script: { fixes: [{ files: { 'src/fix.js': 'export const fixed = 1;\n' }, result: 'x' }] } });
    if (base) {
      r.ctx.state.baseRed = { sha: r.ctx.state.base, green: true, tests: [], known: true, why: null, log: null, at: '2026-12-01T00:00:00.000Z' };
      r.ctx.save();
    }
    const seen = answerNext(t, r.root, '5', 2);
    assert.equal(await runStep(r.ctx, 'tests'), 'stopped', String(base));
    assert.equal(fullFixers(r).length, 1, String(base));
    assert.match(seen[0].question, /the tests stay red after one fix/, String(base));
    assert.ok(!r.lines.some((l) => /phase base/.test(l)), r.lines.join('\n'));
  }
});

// #42 (the issue's point 1): a phase base red in named tests is told when the base run keeps it, not only in the log
// line at the end of the build step: the log and one notification of the owner (no card: the phase goes on). Two red
// merges here, each red only in that test: the base runs once, and it is told once.
// A build of two slices whose merges are each red only in a test red at the phase base (A_DB), the base run faked
// (baseTests, counted). setup(ctx): the state before the build step (a base record left before, say). files: committed
// with the plans.
async function baseRedBuild(t, setup = () => {}, { files = {} } = {}) {
  const old = dbRed([A_DB]);
  let baseRuns = 0;
  const baseTests = async (root, dir, phase) => {
    baseRuns++;
    const log = path.join(dir, `build-p${phase}`, 'tests-base-abc1234.log');
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.writeFileSync(log, old.out);
    return { green: false, code: 1, log, tests: failingTests(old.out, { roots: [root] }), whole: null, signs: failureSigns(old.out, { roots: [root] }), leftover: null };
  };
  const r = await buildRig({
    project: { config: { test: { full: 'node old-red.cjs' } } },
    script: { slices: { '05-01': { files: { 'src/a.js': 'module.exports = 1;\n' } }, '05-02': { files: { 'src/b.js': 'module.exports = 2;\n' } } } },
    deps: { baseTests },
  });
  r.write('old-red.cjs', `process.stdout.write(${JSON.stringify(old.out)});\nprocess.exitCode = 1;\n`);
  r.write(`${REL}/05-01-PLAN.md`, compactPlan({ id: '05-01', files: ['src/a.js'] }));
  r.write(`${REL}/05-02-PLAN.md`, compactPlan({ id: '05-02', files: ['src/b.js'] }));
  for (const [f, text] of Object.entries(files)) r.write(f, text);
  r.commit('docs: plans');
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => ctx.release());
  ctx.state.base = r.git('rev-parse', 'HEAD');
  adoptRound(ctx, { round: 0 });
  setup(ctx, r);
  ctx.save();
  assert.equal(await runStep(ctx, 'build'), 'done', r.lines.join('\n'));
  return { r, ctx, baseRuns: () => baseRuns };
}

// review of #42: the tell ran only where baseRedOf ran the base afresh, so a record an older turbo left (an update in
// the middle of a phase) was never told, though the full run's base card works by it; and «once» came from the cache,
// never from state.baseRedTold. Two red merges read the same record (no base run): one notification. A record of an
// earlier base that was told: the new base runs and is told once more.
test('#42 review: the red phase base is told once per base sha, from a record an older turbo left too: two reads, one notification; a new base, one more', async (t) => {
  const left = await baseRedBuild(t, (ctx, r) => setBaseRed({ ctx, root: r.root }, [A_DB]));
  assert.equal(left.baseRuns(), 0, 'the record left before is read, the base not run again');
  assert.deepEqual(left.r.notified.map((n) => [n.key, n.vars.n]), [['baseRedAhead', 1]], 'two reads of the same record: one notification');
  assert.equal(left.ctx.state.baseRedTold, left.ctx.state.base);

  const earlier = 'f'.repeat(40);
  const moved = await baseRedBuild(t, (ctx, r) => {
    setBaseRed({ ctx, root: r.root }, [A_DB]);
    ctx.state.baseRed.sha = earlier;
    ctx.state.baseRedTold = earlier;
  });
  assert.equal(moved.baseRuns(), 1, 'the record of another base: this base runs');
  assert.deepEqual(moved.r.notified.map((n) => n.key), ['baseRedAhead'], 'a new base sha: told once more, once');
  assert.equal(moved.ctx.state.baseRedTold, moved.ctx.state.base);
});

// third review of #42: a record an older turbo left has no signatures; baseSigns reads them from its log and drops the
// tests that failed there on a package the project's lockfile names (no red of the base's code, so never excused). The
// tell from that record came before it, and named and counted such a test too. Now the notification names only the
// tests the merges still excuse.
test('#42 review: the red base read from an older record is told after its tests failing on a package the lockfile names are dropped', async (t) => {
  const PKG = ['test/pkg.test.js', 'pkg', "Cannot find module 'left-pad'"];
  const lock = `${JSON.stringify({ name: 'demo', lockfileVersion: 3, packages: { '': { name: 'demo' }, 'node_modules/left-pad': { version: '1.3.0' } } }, null, 2)}\n`;
  const b = await baseRedBuild(t, (ctx, r) => {
    setBaseRed({ ctx, root: r.root }, [A_DB, PKG]);
    fs.mkdirSync(path.dirname(BASE_LOG(r)), { recursive: true });
    fs.writeFileSync(BASE_LOG(r), dbRed([A_DB, PKG]).out);
    // as an older turbo wrote it: no signatures, no check of the lockfile yet
    delete ctx.state.baseRed.signs;
    delete ctx.state.baseRed.lockMissing;
  }, { files: { 'package-lock.json': lock } });
  assert.equal(b.baseRuns(), 0);
  assert.deepEqual(b.ctx.state.baseRed.lockMissing?.pkgs, ['left-pad'], 'the package test is no base red');
  assert.deepEqual(b.r.notified.map((n) => [n.vars.n, n.vars.names, n.vars.more]), [[1, 'test/a.test.js > a', 0]], 'only the test the merges still excuse');
});

test('#42: a phase base red in named tests is told once, when its run keeps it: the log and one notification, no card; the merges excuse them', async (t) => {
  const { r, ctx, baseRuns } = await baseRedBuild(t);
  assert.equal(baseRuns(), 1);
  assert.deepEqual(readQuestions(r.root, '5'), [], 'no card');
  assert.deepEqual(Object.values(ctx.state.slices).map((s) => s.tests), ['green', 'green'], 'the merges excuse it');
  assert.equal(ctx.state.baseRedTold, ctx.state.base);
  const config = path.join(r.root, '.planning', 'turbo', 'config.json');
  const log = path.join(ctx.runDir, 'build-p5', 'tests-base-abc1234.log');
  // (review of #42) the first names and the rest counted apart, so each language builds its own words; not in a slot
  assert.deepEqual(r.notified, [{ key: 'baseRedAhead', vars: { phase: '5', n: 1, names: 'test/a.test.js > a', more: 0, slot: '', config, log }, lang: 'en' }], 'told once');
  // (review of #42) not in a slot: lanes.env, applied only there, is not named
  assert.match(r.lines.join('\n'), new RegExp(`: the phase base's 1 red test is excused in this build's merges, but the phase's full test run \\(the tests and close steps\\) excuses none: as the tests stand it cannot be green; the ways out: give the tests what they need on this machine \\(lanes\\.preflight\\) or set a test\\.full that can be green \\(${config.replace(/[\\.()]/g, '\\$&')}\\); a notification goes to the owner$`, 'm'));
  const [n] = r.notified;
  const en = msg('en', n.key, n.vars);
  assert.equal(en.title, 'Phase 5: a test red before it started');
  assert.equal(en.body, `Its merges excuse it (test/a.test.js > a), but its full test run at the end does not, so as the test stands that run cannot be green and the phase will stop there. The phase goes on meanwhile. Give the test what it needs on this machine (lanes.preflight starts its services) or set a test.full that can be green, in ${config}. The base run's log: ${log}`);
  const ru = msg('ru', n.key, n.vars);
  assert.equal(ru.title, 'Фаза 5: тест, красный ещё до её начала');
  assert.equal(ru.body, `Её слияния его прощают (test/a.test.js > a), но полный прогон тестов в конце фазы его не прощает, поэтому, пока тест такой, этот прогон не станет зелёным и фаза на нём остановится. Пока фаза идёт дальше. Дайте тесту то, что ему нужно на этом компьютере (lanes.preflight запускает его службы), или задайте test.full, который может быть зелёным, в ${config}. Лог прогона базы: ${log}`);
});

test('push: off by default; on, push-request --wait until it ends; CI red → one fixer per round', async (t) => {
  const on = { push: { mode: 'after-phase' } };
  const a = await closeRig(t, { config: on, turbo: { 'push-request 5': [{ code: 3 }, { code: 3 }, { code: 0 }] } });
  assert.equal(await runStep(a.ctx, 'tests'), 'done');
  assert.deepEqual(a.turbo.args().filter((x) => x[0] === 'push-request'), Array(3).fill(['push-request', '5', '--at', 'phase', '--wait']));

  const holder = {};
  const red = (args) => {
    appendInbox(holder.root, '5', { kind: 'ci-red', sha: 'a'.repeat(40), run: 7, job: 'test', step: 'npm test', tail: ['boom'] });
    return { code: 1, out: 'ci red\n' };
  };
  const b = await closeRig(t, { config: on, turbo: { 'push-request 5': [red, { code: 0 }] }, setup: (x) => { holder.root = x.root; } });
  assert.equal(await runStep(b.ctx, 'tests'), 'done');
  const fixer = b.f.calls().find((c) => c.stdin.startsWith('You are the fixer'));
  const file = path.join(runDir(b.root), 'build-p5', 'ci-red-1.md');
  assert.ok(fixer.stdin.includes('.planning/turbo/run/build-p5/ci-red-1.md'));
  assert.equal(fs.readFileSync(file, 'utf8').trim(), formatInboxMessage({ kind: 'ci-red', sha: 'a'.repeat(40), run: 7, job: 'test', step: 'npm test', tail: ['boom'], seq: 1 }, { phase: '5', ciFixRounds: 2 }));
  assert.equal(b.turbo.calls.filter((c) => c.args[0] === 'test-changed').length, 2, 'full tests again after the fix');

  // v0.13.2: two workflows red on one commit are one round, with both logs; the red of a commit before it is past
  const two = {};
  const both = () => {
    for (const [sha, run, line] of [['9', 5, 'long ago'], ['a', 7, 'boom'], ['a', 8, 'lint says no']]) appendInbox(two.root, '5', { kind: 'ci-red', sha: sha.repeat(40), run, workflow: `w${run}`, tail: [line] });
    return { code: 1, out: 'ci red\n' };
  };
  const w = await closeRig(t, { config: on, turbo: { 'push-request 5': [both, { code: 0 }] }, setup: (x) => { two.root = x.root; } });
  assert.equal(await runStep(w.ctx, 'tests'), 'done');
  assert.equal(w.f.calls().filter((c) => c.stdin.startsWith('You are the fixer')).length, 1);
  const logs = fs.readFileSync(path.join(runDir(w.root), 'build-p5', 'ci-red-3.md'), 'utf8');
  assert.match(logs, /run 7 \(w7\)[\s\S]*boom[\s\S]*run 8 \(w8\)[\s\S]*lint says no/);
  assert.doesNotMatch(logs, /long ago/);

  const holder2 = {};
  const red2 = () => {
    appendInbox(holder2.root, '5', { kind: 'ci-red', sha: 'b'.repeat(40), run: 8, tail: [] });
    return { code: 1, out: '' };
  };
  const c = await closeRig(t, { config: on, turbo: { 'push-request 5': red2 }, setup: (x) => { holder2.root = x.root; } });
  const seen = answerNext(t, c.root, '5', 2);
  assert.equal(await runStep(c.ctx, 'tests'), 'stopped');
  assert.match(seen[0].question, /CI stays red/);
  assert.equal(c.f.calls().filter((x) => x.stdin.startsWith('You are the fixer')).length, 2);
});

// v0.13.2: in a slot the phase is merged before its CI runs, so every ci-red comes to a relaunched build. The relaunch
// threw the tests record away and with it the count of the rounds: a CI no fixer cured went round for ever.
test('push in a slot: the CI fix rounds are counted across relaunches, and the fixer runs before any full run; past them the owner is asked (v0.13.2)', async (t) => {
  const a = await slotRig(t, { files: { '.planning/turbo/config.json': `${JSON.stringify({ lang: 'en', push: { mode: 'after-phase', ci_fix_rounds: 2 }, build: { enabled: true }, test: { full: 'node --test' } })}\n` }, script: { fixes: [1, 2, 3].map((n) => ({ files: { 'src/fix.js': `export const n = ${n};\n` }, message: `fix(05): CI ${n}`, result: 'CI — fixed' })) } });
  assert.equal(a.ctx.config.push?.ci_fix_rounds, 2, 'the slot reads the config of the test');
  for (const s of BUILD_STEPS) setStep(a.ctx.state, s, { state: 'done', ...(s === 'tests' ? { phase: 'push', ciRounds: 0 } : {}) });
  a.ctx.state.step = 'close';
  a.ctx.save();
  a.ctx.release();
  const fixersRun = () => a.r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer')).length;
  const red = async () => {
    appendInbox(a.p.slot, '5', { kind: 'ci-red', sha: 'e'.repeat(40), run: 9, tail: [] });
    const from = a.turbo.calls.length;
    const before = fixersRun();
    const out = await runBuild({ root: a.p.slot, phase: '5', resume: true, deps: { ...a.ctx.deps, turbo: async (args, o) => { if (args[0] === 'test-changed' && fixersRun() === before) early.push(a.turbo.calls.length); return a.turbo.fn(args, o); } } });
    return { out, calls: a.turbo.args().slice(from) };
  };
  const early = [];
  for (const n of [1, 2]) {
    const { out } = await red();
    assert.equal(out.outcome, 'closed', out.why);
    assert.equal(fixersRun(), n);
  }
  assert.deepEqual(early, [], 'no full run of the code the close had passed');
  const seen = answerNext(t, a.p.slot, '5', 2);
  const { out } = await red();
  assert.equal(out.outcome, 'failed');
  assert.match(seen[0].question, /CI stays red after the allowed fix rounds/);
  assert.equal(fixersRun(), 2);
});

test('push: a stop during the full run after a CI fix owes that run before any push; a relaunch while the ci card waits keeps that card (v0.13.2)', async (t) => {
  const on = (rounds) => ({ push: { mode: 'after-phase', ci_fix_rounds: rounds } });
  const red = (root) => appendInbox(root, '5', { kind: 'ci-red', sha: 'b'.repeat(40), run: 8, tail: [] });
  const FIX = [{ files: { 'src/fix.js': 'export const n = 1;\n' }, message: 'fix(05): CI', result: 'CI — fixed' }];
  // the full run after the CI fixer is cut short
  let runs = 0;
  const a = await closeRig(t, { config: on(2), script: { fixes: FIX }, turbo: { 'test-changed': () => { runs += 1; if (runs === 1) throw new Error('the run ended here'); return { code: 0, out: '' }; } } });
  setStep(a.ctx.state, 'tests', { phase: 'push', ciRounds: 0 });
  red(a.root);
  await assert.rejects(runStep(a.ctx, 'tests'), /the run ended here/);
  a.ctx.release();
  const again = await openBuild(a.root, '5', { resume: true, deps: a.ctx.deps });
  t.after(() => again.release());
  assert.equal(await runStep(again, 'tests'), 'done');
  const names = a.turbo.args().map((x) => x[0]);
  assert.deepEqual(names, ['test-changed', 'test-changed', 'push-request']);
  assert.equal(again.state.steps.tests.ciRounds, 1);

  // ci_fix_rounds 0: the card waits, the build is stopped and goes on
  const b = await closeRig(t, { config: on(0) });
  for (const s of BUILD_STEPS.slice(0, BUILD_STEPS.indexOf('tests'))) setStep(b.ctx.state, s, { state: 'done' });
  setStep(b.ctx.state, 'tests', { state: 'running', phase: 'push', ciRounds: 0 });
  red(b.root);
  b.ctx.deps.checkpoint = (n) => {
    if (n.startsWith('owner:')) throw new Error('crash');
  };
  await assert.rejects(runStep(b.ctx, 'tests'), /crash/);
  b.ctx.release();
  answerQuestion({ root: b.root, phase: '5', id: 'ask-1', option: 2, by: 'pane', laneRunning: true });
  const out = await runBuild({ root: b.root, phase: '5', resume: true, deps: { ...b.ctx.deps, checkpoint: () => {} } });
  assert.deepEqual([out.outcome, out.step], ['failed', 'tests']);
  assert.match(out.why, /CI stays red after the allowed fix rounds/);
  assert.equal(b.turbo.args().length, 0, 'no full run and no push');
  assert.deepEqual(readQuestions(b.root, '5').filter((q) => q.id !== 'ask-1'), []);
});

test('close in a checkout: phase.complete, one commit, the done record', async (t) => {
  for (const lane of ['', '1']) {
    const saved = process.env.TURBO_BUILD_LANE;
    if (lane) process.env.TURBO_BUILD_LANE = lane;
    else delete process.env.TURBO_BUILD_LANE;
    try {
      const r = await closeRig(t);
      recordSessionUsage(runDir(r.root), '5', { step: 'build', role: 'builder', sessionId: 's1', usage: { input_tokens: 1, output_tokens: 1 }, wallMs: 1000 });
      assert.equal(await runStep(r.ctx, 'close'), 'done');
      assert.match(fs.readFileSync(path.join(r.root, '.planning', 'ROADMAP.md'), 'utf8'), /^- \[x\] \*\*Phase 5/m);
      assert.equal(r.git('log', '-1', '--format=%s'), 'docs(phase-5): complete phase (build path)');
      assert.equal(readLaneStatus(r.root, '5').status, 'done');
      const log = fs.readFileSync(path.join(logsDir(r.root), 'supervisor.log'), 'utf8');
      assert.equal(/phase 5 cost: path build/.test(log), !lane, `TURBO_BUILD_LANE=${lane}`);
    } finally {
      if (saved === undefined) delete process.env.TURBO_BUILD_LANE;
      else process.env.TURBO_BUILD_LANE = saved;
    }
  }
});

// GSD 1.22 (#6293) ticks a row whose Status carries a note and drops the note: the close puts it back and says so
test('close in a checkout: a requirement row with a note in its Status stays as written and the step says so', async (t) => {
  const NOTE = 'Pending (waits for a live check)';
  const h = {};
  const gsd = (args, { json = true } = {}) => {
    const core = gsdCoreDir(h.root);
    const out = json ? runGsdJson(core, args, { cwd: h.root }) : gsdText(core, h.root, args);
    if (args[1] === 'phase.complete') fs.writeFileSync(h.req, fs.readFileSync(h.req, 'utf8').replaceAll('- [ ]', '- [x]').replace(`| ${NOTE} |`, '| Complete |').replace('| Pending |', '| Complete |'));
    return out;
  };
  const setup = (x) => {
    h.root = x.root;
    h.req = path.join(x.root, '.planning', 'REQUIREMENTS.md');
    x.write('.planning/REQUIREMENTS.md', fs.readFileSync(h.req, 'utf8').replace('| DEMO-01 | Phase 5 | Pending |', `| DEMO-01 | Phase 5 | ${NOTE} |`));
    x.commit('docs: a requirement waits for a live check');
  };
  const r = await closeRig(t, { deps: { gsd }, setup });
  assert.equal(await runStep(r.ctx, 'close'), 'done');
  const text = fs.readFileSync(h.req, 'utf8');
  assert.match(text, /^- \[ \] \*\*DEMO-01\*\*: greet works$/m);
  assert.match(text, /^\| DEMO-01 \| Phase 5 \| Pending \(waits for a live check\) \|$/m);
  assert.match(text, /^- \[x\] \*\*DEMO-02\*\*: farewell works$/m);
  assert.match(text, /^\| DEMO-02 \| Phase 5 \| Complete \|$/m);
  assert.equal(r.ctx.state.steps.close.why, `1 requirement row(s) kept as written (GSD would mark them Complete and drop the note): DEMO-01 «${NOTE}»`);
  assert.deepEqual(r.ctx.state.keptRequirements, [{ id: 'DEMO-01', status: NOTE }]);
  // the same line is in the supervisor log, where the controller reads
  assert.match(fs.readFileSync(path.join(logsDir(r.root), 'supervisor.log'), 'utf8'), /phase 5 build: step close done: 1 requirement row\(s\) kept as written/);
  assert.equal(r.git('status', '--porcelain', '--untracked-files=no', '--', '.planning/REQUIREMENTS.md'), '', 'what was put back is what the close committed');
});

test('close in a checkout: requirements GSD marks Complete while a live check of the phase is deferred are named (v0.13.2)', async (t) => {
  const h = {};
  const gsd = (args, { json = true } = {}) => {
    const core = gsdCoreDir(h.root);
    const out = json ? runGsdJson(core, args, { cwd: h.root }) : gsdText(core, h.root, args);
    const req = path.join(h.root, '.planning', 'REQUIREMENTS.md');
    if (args[1] === 'phase.complete') fs.writeFileSync(req, fs.readFileSync(req, 'utf8').replaceAll('| Phase 5 | Pending |', '| Phase 5 | Complete |'));
    return out;
  };
  const r = await closeRig(t, { deps: { gsd }, setup: (x) => {
    h.root = x.root;
    x.write(`${REL}/05-UAT.md`, ['## Tests', '', '### 1. the phone shows it', 'result: skipped', 'reason: "Deferred follow-up: the owner\'s live check"', ''].join('\n'));
    x.commit('docs: uat');
  } });
  assert.equal(await runStep(r.ctx, 'close'), 'done');
  assert.equal(r.ctx.state.steps.close.why, 'GSD marked 2 requirement(s) Complete although 1 check(s) or goal(s) of the phase are still open (deferred, or accepted as they are): DEMO-01, DEMO-02');
});

// A slot of phase 5 (Stage 4 L0's helpers) with the build state's B4 fields, gsd-tools answered by a stub.
// files: more files of the main checkout; deps: build deps over the rig's.
async function slotRig(t, { integrate = null, turbo = {}, script = {}, gsd: gsdFake = null, files = {}, deps = {} } = {}) {
  const p = laneProject({ job: { kind: 'phase', phase: '5' }, files: { [`${REL}/05-CONTEXT.md`]: '# Context\n', [`${REL}/05-VERIFICATION.md`]: verification('passed'), '.planning/ROADMAP.md': '# Roadmap\n\n### Phase 5: Demo Feature\n', ...files } });
  fakeGsdCore(p.slot);
  const rec = turboRec(turbo);
  const gsd = gsdFake ?? ((args) => {
    if (args[0] === 'init') return { phase_name: 'Demo Feature', padded_phase: '05' };
    if (args[0] === 'verification') return { status: 'passed' };
    return '{"committed":false,"reason":"nothing_to_commit"}';
  });
  const git = slotGit(ISOLATED);
  const r = await buildRig({ script, deps: { turbo: rec.fn, gsd, integrate: integrate ?? ((root, phase) => integrateMain(root, phase, { git })) } });
  const ctx = await openBuild(p.slot, '5', { deps: { ...r.deps, gsd, turbo: rec.fn, integrate: integrate ?? ((root, phase) => integrateMain(root, phase, { git })), ...deps } });
  t.after(() => ctx.release());
  return { p, r, ctx, turbo: rec, git };
}

// turbo-run uat attest end to end (live run 2026-12-07): the uat step ended «verification human_needed after UAT» on an
// issue row whose work is an edit of REQUIREMENTS.md (a lane's copy of it is main's from when the lane started, and
// integrate takes main's), next to the owner's live rows deferred, its gap rounds used. The controller does the work on
// main and attests the row from the main checkout; the resume goes through uat with no gap round and no turbo-uat run,
// GSD's uat-passed passes, and the phase closes ready to merge.
test('uat attest end to end: the controller\'s work on main and its attest let the resumed build pass uat and close, no gap round, no turbo-uat run', async (t) => {
  const REQS = '.planning/REQUIREMENTS.md';
  const box = {};
  const real = async (args) => {
    const lines = [];
    const code = await runPhaseCommand('uat', args.slice(1), { root: box.slot, out: (l) => lines.push(l), err: (l) => lines.push(l) });
    return { code, out: lines.join('\n') };
  };
  // turbo-run uat as it runs in the lane's slot; every other turbo-run call (the test runs) green
  const turbo = async (args) => (args[0] === 'uat' ? real(args) : { code: 0, out: '' });
  // gsd-tools: the slot's fake core (its UAT predicate, uat.complete-session, frontmatter.set); the rig's own calls
  // before the slot is known get what slotRig's stub gives
  const gsd = (args, { json = true } = {}) => {
    if (!box.slot) return args[0] === 'init' ? { phase_name: 'Demo Feature', padded_phase: '05' } : '{"committed":false,"reason":"nothing_to_commit"}';
    return json ? runGsdJson(gsdCoreDir(box.slot), args, { cwd: box.slot }) : gsdText(gsdCoreDir(box.slot), box.slot, args);
  };
  const a = await slotRig(t, { gsd, files: { [REQS]: '# Requirements\n\n- [ ] REQ-1 the report lists every order\n' }, deps: { turbo } });
  const { p } = a;
  box.slot = p.slot;
  // the controller's checkout finds the lane's slot where the project's config puts the slots
  p.writeMain('.planning/turbo/config.json', `${JSON.stringify({ max_lanes: 1, lanes: { dir: p.config.lanes.dir } })}\n`);
  p.commitMain('chore: the slots folder');
  // the lane as the stop left it: the report human_needed, row 1 an issue against the lane's own copy, rows 2 and 3 the
  // owner's live checks deferred
  const rows = [
    '### 1. Controller: add REQ-9 to .planning/REQUIREMENTS.md and reword REQ-1', 'expected: REQ-9 is defined', 'result: [pending]', '',
    '### 2. The owner checks the export on the live site', 'expected: the export works there', 'result: skipped', 'reason: "Deferred follow-up: the owner\'s live check, after the merge"', 'source: turbo-uat', 'class: C', '',
    '### 3. The owner signs the release notes', 'expected: they are signed', 'result: skipped', 'reason: "Deferred follow-up: deferred at the sign-off card, not signed"', 'source: turbo-uat', 'class: D', '',
  ];
  const uat = ['---', 'status: testing', 'phase: 05-demo', '---', '', '## Tests', '', ...rows, '## Summary', '', '## Gaps', ''].join('\n');
  const issue = applyUatResults(uat, [{ test: 1, result: 'issue', class: 'A', harness: 'static', reported: 'REQ-9 is absent from .planning/REQUIREMENTS.md', severity: 'minor', checks: ['git grep REQ-9 in .planning/REQUIREMENTS.md at HEAD'] }], { head: p.inSlot('rev-parse', 'HEAD'), phase: '5' });
  p.writeSlot(`${REL}/05-UAT.md`, issue);
  p.writeSlot(`${REL}/05-VERIFICATION.md`, verification('human_needed'));
  p.commitSlot('test(phase-5): UAT; verification');
  const ctx = a.ctx;
  for (const s of BUILD_STEPS.slice(0, BUILD_STEPS.indexOf('uat'))) setStep(ctx.state, s, { state: 'done' });
  setStep(ctx.state, 'uat', { state: 'running' });
  ctx.state.step = 'uat';
  ctx.state.gapRounds = 1;
  ctx.save();
  ctx.release();
  writeLaneStatus(p.root, '5', 'failed', { reason: 'verification human_needed after UAT' });

  // the controller: the work on main, then the attest from the main checkout
  p.writeMain(REQS, '# Requirements\n\n- [ ] REQ-1 the report lists every order by its date\n- [ ] REQ-9 the export writes a CSV file\n');
  const fix = p.commitMain('docs: define REQ-9 and reword REQ-1');
  const lines = [];
  const code = await runPhaseCommand('uat', ['attest', '5', '1', '--commit', fix, '--file', REQS, '--grep', 'REQ-9 the export writes a CSV file'], { root: p.root, out: (l) => lines.push(l), err: (l) => lines.push(l), deps: { slotGit: a.git, env: ISOLATED } });
  assert.equal(code, 0, lines.join('\n'));
  const row = () => parseUat(fs.readFileSync(path.join(p.slot, ...`${REL}/05-UAT.md`.split('/')), 'utf8')).tests[0];
  assert.deepEqual([row().result, row().fields.source], ['pass', 'controller']);

  // turbo-run resume: the build goes on at uat
  const out = await runBuild({ root: p.slot, phase: '5', resume: true, deps: { ...a.r.deps, gsd, turbo, integrate: (root, phase) => integrateMain(root, phase, { git: a.git }) } });
  assert.deepEqual([out.outcome, out.step], ['closed', 'close'], JSON.stringify(out));
  assert.equal(readLaneStatus(p.root, '5').status, 'ready');
  // no turbo-uat run and no gap round: the attested row stands as the controller left it
  assert.equal(a.r.f.calls().some((c) => c.argv.includes('turbo-uat') || c.stdin.startsWith('You are the slicer')), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(runDir(p.slot), 'build-p5.json'), 'utf8')).gapRounds, 1);
  assert.deepEqual([row().result, row().fields.source, row().fields.main], ['pass', 'controller', fix]);
  assert.match(fs.readFileSync(path.join(p.slot, ...`${REL}/05-VERIFICATION.md`.split('/')), 'utf8'), /^status: passed$/m);
  // the uat step ran (GSD's predicate passed it and its report reads passed), then the tests and the close
  const log = fs.readFileSync(path.join(logsDir(p.slot), 'supervisor.log'), 'utf8');
  for (const l of ['phase 5 build: resumes at step uat', 'phase 5 build: step uat done', 'phase 5 build: step close done']) assert.ok(log.includes(l), `${l}\n${log}`);
  assert.ok(p.inSlot('log', '--format=%s').split('\n').includes('docs(phase-5): verification passed after UAT'));
  // the lane took main's copy of the file in at its close
  assert.match(fs.readFileSync(path.join(p.slot, ...REQS.split('/')), 'utf8'), /REQ-9 the export writes a CSV file/);
});

// #11: a phase merged into main changed a lockfile while this lane ran; the lane's close took in the main branch and
// ran the full suite on the slot's old node_modules: the other phase's tests went red and a «red» card followed. A
// lockfile changed since the slot's last install is installed before the next test run, once per lockfile.
test('close in a slot: a lockfile the main branch brought in is installed before the full run, once (#11)', async (t) => {
  const rig = async ({ code, turbo, script = {} }) => {
    const order = [];
    const run = () => {
      order.push('install');
      return { code, tail: code ? 'the registry cannot be reached' : '' };
    };
    const a = await slotRig(t, {
      files: { 'package-lock.json': '{"lockfileVersion":3,"v":1}\n' }, script,
      turbo: { 'test-changed': turbo.map((c) => () => { order.push('tests'); return { code: c, out: c ? 'red\n' : '' }; }) },
      deps: { ensureDeps: (slot, config) => ensureDeps(slot, config, { run }) },
    });
    assert.deepEqual(depsPlan(a.p.slot, a.ctx.config).map((x) => x.action), ['unchanged'], 'the slot installed its lockfile when it was prepared');
    a.p.writeMain('package-lock.json', '{"lockfileVersion":3,"v":2}\n');
    a.p.commitMain('feat: another phase bumps a dependency');
    assert.equal(await runStep(a.ctx, 'close'), 'done');
    assert.equal(readLaneStatus(a.p.root, '5').status, 'ready');
    return { a, order, log: fs.readFileSync(path.join(logsDir(a.p.slot), 'supervisor.log'), 'utf8') };
  };
  const ok = await rig({ code: 0, turbo: [0] });
  assert.deepEqual(ok.order, ['install', 'tests']);
  assert.match(ok.log, /installed the project root after a lockfile change, before the tests/);
  assert.deepEqual(depsPlan(ok.a.p.slot, ok.a.ctx.config).map((x) => x.action), ['unchanged']);

  // a failed install is tried once: the tests run as the checkout stands, and the run after the fixer tries no install
  const bad = await rig({ code: 1, turbo: [1, 0], script: { fixes: [{ files: { 'src/fix.js': 'export const fixed = 1;\n' }, result: 'x' }] } });
  assert.deepEqual(bad.order, ['install', 'tests', 'tests']);
  assert.match(bad.log, /warn: the install after a lockfile change failed \(.*the registry cannot be reached\); the tests run as the checkout stands/);
});

test('close in a slot: integrate, full tests, verification, then ready', async (t) => {
  const a = await slotRig(t);
  assert.equal(await runStep(a.ctx, 'close'), 'done');
  const st = readLaneStatus(a.p.root, '5');
  assert.equal(st.status, 'ready');
  assert.equal(st.base, a.p.inMain('rev-parse', 'HEAD'));
  assert.ok(a.turbo.args().some((x) => x[0] === 'test-changed'));

  let n = 0;
  const holder = {};
  const conflictsOnce = (root, phase) => (++n === 1 ? { state: 'conflicts', conflicts: ['src/a.js'] } : integrateMain(root, phase, { git: holder.git }));
  const b = await slotRig(t, { integrate: conflictsOnce });
  holder.git = b.git;
  assert.equal(await runStep(b.ctx, 'close'), 'done');
  const sessions = b.r.f.calls();
  assert.equal(sessions.length, 1);
  assert.ok(sessions[0].stdin.startsWith("The merge of the main branch into this phase's branch stopped with conflicts in: src/a.js."));

  const c = await slotRig(t, { integrate: () => ({ state: 'conflicts', conflicts: ['src/a.js'] }) });
  const seen = answerNext(t, c.p.slot, '5', 2);
  assert.equal(await runStep(c.ctx, 'close'), 'stopped');
  assert.match(seen[0].question, /the main branch changed the same places/);

  // the supervisor's merge-rounds card, named by a needs-owner lane record
  const card = { question: 'Phase 5 cannot be merged: the main branch keeps changing before the phase catches up with it', context: 'It happened three times.', options: [{ label: 'Wait', description: 'Turbo waits and the phase catches up once more.' }, { label: 'I will merge it myself', description: 'The phase stops here.' }], recommended: 1 };
  for (const option of [1, 2]) {
    const d = await slotRig(t);
    const q = askOwner(d.p.slot, '5', card).question;
    answerQuestion({ root: d.p.slot, phase: '5', id: q.id, option, by: 'pane', laneRunning: true });
    const out = await runStep(d.ctx, 'close');
    if (option === 1) {
      assert.equal(out, 'done');
      assert.ok(fs.existsSync(holdFile(d.p.slot, '5')));
      assert.equal(readLaneStatus(d.p.root, '5').status, 'ready');
    } else {
      assert.equal(out, 'paused');
      assert.deepEqual([readLaneStatus(d.p.root, '5').status, readLaneStatus(d.p.root, '5').reason], ['needs-owner', 'the owner merges phase 5 by hand']);
    }
  }

  // the card in the supervisor's merge record, after the relaunch wrote running over the lane record: --resume of a
  // closed build opens close again and acts on it once
  {
    const m = await slotRig(t);
    for (const s of BUILD_STEPS) setStep(m.ctx.state, s, { state: 'done' });
    m.ctx.state.step = 'close';
    m.ctx.save();
    m.ctx.release();
    const q = askOwner(m.p.slot, '5', card).question;
    writeJsonAtomic(mergeFile(m.p.root, '5'), { phase: '5', state: 'needs-owner', reason: `the main branch moved 3 times in a row before phase 5 could be merged; owner question ${q.id}` });
    writeLaneStatus(m.p.slot, '5', 'running');
    answerQuestion({ root: m.p.slot, phase: '5', id: q.id, option: 2, by: 'pane', laneRunning: true });
    const out = await runBuild({ root: m.p.slot, phase: '5', resume: true, deps: { ...m.ctx.deps } });
    assert.equal(out.outcome, 'paused');
    assert.deepEqual([readLaneStatus(m.p.root, '5').status, readLaneStatus(m.p.root, '5').reason], ['needs-owner', 'the owner merges phase 5 by hand']);
  }

  // --resume with an unread reintegrate runs close again; with an unread ci-red, tests then close
  for (const kind of ['reintegrate', 'ci-red']) {
    const e = await slotRig(t, { turbo: {} });
    for (const s of BUILD_STEPS) setStep(e.ctx.state, s, { state: 'done' });
    e.ctx.state.step = 'close';
    e.ctx.save();
    e.ctx.release();
    appendInbox(e.p.slot, '5', kind === 'reintegrate' ? { kind, base: 'c'.repeat(40), was: 'd'.repeat(40), round: 1, of: 3 } : { kind, sha: 'e'.repeat(40), run: 9, tail: [] });
    const out = await runBuild({ root: e.p.slot, phase: '5', resume: true, deps: { ...e.ctx.deps } });
    assert.equal(out.outcome, 'closed', kind);
    assert.equal(readLaneStatus(e.p.root, '5').status, 'ready', kind);
    if (kind === 'ci-red') assert.ok(e.turbo.args().some((x) => x[0] === 'test-changed'));
  }
});

// v0.13.2 (the hunt of 2026-12-24): the merge into main failed before anything was merged, and the resume took the ready
// record with it: a build whose close is done ended at once without a new one, three times, and the run halted
test('close in a slot: a resumed build whose merge failed before it reached main closes again and reports ready', async (t) => {
  const failed = 'merging phase 5 into main failed: git merge failed; nothing was merged';
  for (const [record, ready] of [[{ state: 'needs-owner', afterMerge: false, reason: failed }, true], [{ state: 'relaunch', afterMerge: false, reason: 'the lane moved on' }, true], [{ state: 'needs-owner', afterMerge: true, reason: 'phase.complete failed after the merge of phase 5: x; the merge stays' }, false], [{ state: 'merged' }, false]]) {
    const m = await slotRig(t);
    for (const s of BUILD_STEPS) setStep(m.ctx.state, s, { state: 'done' });
    m.ctx.state.step = 'close';
    m.ctx.save();
    m.ctx.release();
    writeJsonAtomic(mergeFile(m.p.root, '5'), { phase: '5', ...record });
    writeLaneStatus(m.p.slot, '5', 'running');
    const out = await runBuild({ root: m.p.slot, phase: '5', resume: true, deps: { ...m.ctx.deps } });
    assert.equal(out.outcome, 'closed');
    assert.equal(readLaneStatus(m.p.root, '5').status, ready ? 'ready' : 'running', record.reason);
  }
});

// --- a full run red only in tests red at the phase base, and a main branch that moved since -------------------------

// A lane slot of phase 5 at its tests step, its base red in A_DB alone; runs: the full runs in turn (a function runs
// first, as a change of the main branch during that run), then green. baseRed(sha): the tests red at a base run at sha.
async function movedRig(t, { runs = [dbRed([A_DB])], baseRed = () => [], ...o } = {}) {
  const bases = [];
  const baseTests = async (root, dir, phase, { sha }) => {
    bases.push(sha);
    const red = baseRed(sha);
    const out = red.length ? dbRed(red).out : '';
    return { green: !red.length, code: red.length ? 1 : 0, log: null, tests: failingTests(out, { roots: [root] }), signs: failureSigns(out, { roots: [root] }), whole: null, leftover: null };
  };
  const a = await slotRig(t, { files: { 'src/a.js': 'export const a = 1;\n' }, turbo: { 'test-changed': [...runs] }, ...o, deps: { baseTests, ...o.deps } });
  a.ctx.state.base = a.p.inSlot('rev-parse', 'HEAD');
  a.ctx.settings.flakeRerun = false;
  setBaseRed({ ctx: a.ctx, root: a.p.slot }, [A_DB]);
  a.ctx.state.baseRedTold = a.ctx.state.base; // the build step told the owner of it
  a.bases = bases;
  a.full = () => a.turbo.calls.filter((c) => c.args[0] === 'test-changed').length;
  a.fix = (text = 'export const a = 2;\n', message = 'fix: a') => {
    a.p.writeMain('src/a.js', text);
    return a.p.commitMain(message);
  };
  a.log = () => a.r.lines.join('\n');
  return a;
}

test('a full run red only in tests red at the phase base: code the main branch got since is taken in and the full run runs again before any card; the close reports that base', async (t) => {
  const a = await movedRig(t);
  const old = a.ctx.state.base;
  const tip = a.fix();
  assert.equal(await runStep(a.ctx, 'tests'), 'done', a.log());
  assert.deepEqual([a.full(), readQuestions(a.p.slot, '5'), fullFixers(a.r).length, a.bases], [2, [], 0, []], 'one more full run, no card, no fixer, no base run');
  assert.equal(fs.readFileSync(path.join(a.p.slot, 'src', 'a.js'), 'utf8'), 'export const a = 2;\n');
  assert.equal(a.p.inSlot('log', '-1', '--format=%s'), 'Merge main into turbo/p5 (turbo integrate)');
  assert.match(a.log(), new RegExp(`: the main branch has code this lane lacks \\(${tip.slice(0, 7)}\\): it is taken in and the full test run runs again before anything is asked$`, 'm'));
  // the base moved with it: what the phase changed is told from there, and the old base's red tests excuse nothing
  assert.deepEqual([a.ctx.state.base, a.ctx.state.baseRed.sha, a.ctx.state.steps.tests.taking], [tip, old, undefined]);
  assert.equal(await runStep(a.ctx, 'close'), 'done', a.log());
  assert.deepEqual([readLaneStatus(a.p.root, '5').status, readLaneStatus(a.p.root, '5').base], ['ready', tip]);
});

test('nothing new on the main branch, planning files alone, or a main branch that cannot be read: the base card at once, as before', async (t) => {
  for (const what of ['nothing', 'planning', 'unreadable']) {
    const a = await movedRig(t, what === 'unreadable' ? { deps: { codeAhead: () => { throw new Error('git fetch failed: no such repository'); } } } : {});
    const before = a.p.inSlot('rev-parse', 'HEAD');
    if (what === 'planning') {
      a.p.writeMain('.planning/notes.md', 'a note\n');
      a.p.commitMain('docs: a note');
    }
    const seen = answerNext(t, a.p.slot, '5', 1);
    assert.equal(await runStep(a.ctx, 'tests'), 'stopped', what);
    assert.deepEqual([a.full(), seen.map((q) => q.question), seen[0].context, a.bases], [1, [BASE_Q.en], BASE_CONTEXT.en(1, true), []], what);
    assert.equal(a.p.inSlot('rev-parse', 'HEAD'), before, `${what}: nothing taken in`);
    assert.equal(/warn: whether the main branch has new code cannot be told \(git fetch failed: no such repository\)/.test(a.log()), what === 'unreadable', a.log());
  }
});

test('a red of this phase beside the base\'s takes nothing in: its fixer first; what the fixer leaves, red at the base alone, does', async (t) => {
  const a = await movedRig(t, { runs: [dbRed([A_DB, B_NEW]), dbRed([A_DB])], script: { fixes: [{ files: { 'src/fix.js': 'export const fixed = 1;\n' }, result: 'x' }] } });
  const tip = a.fix();
  assert.equal(await runStep(a.ctx, 'tests'), 'done', a.log());
  assert.deepEqual([a.full(), fullFixers(a.r).length, readQuestions(a.p.slot, '5'), a.ctx.state.base], [3, 1, [], tip]);
  assert.ok(a.log().indexOf('the full test run is red (exit 1)') < a.log().indexOf('the main branch has code this lane lacks'));
});

test('still red after the main branch was taken in: its own tests run once; red there the same way, the card says so and nothing is taken in twice; Try again takes in what the main branch got since', async (t) => {
  const a = await movedRig(t, { runs: [dbRed([A_DB]), dbRed([A_DB]), dbRed([A_DB])], baseRed: () => [A_DB] });
  const tip = a.fix('export const a = 3;\n', 'feat: another phase');
  let mended;
  const seen = [];
  every(t, () => {
    const q = readQuestions(a.p.slot, '5').find((x) => x.state === 'open' && !seen.some((y) => y.id === x.id));
    if (!q) return false;
    seen.push(q);
    // the card's Try again is its option 2 (Stop here first); before the second one the main branch is mended
    if (seen.length === 2) mended = a.fix();
    answerQuestion({ root: a.p.slot, phase: '5', id: q.id, option: 2, by: 'pane', laneRunning: true });
    return seen.length === 2;
  });
  assert.equal(await runStep(a.ctx, 'tests'), 'done', a.log());
  assert.deepEqual(seen.map((q) => q.question), [MAIN_Q.en, MAIN_Q.en]);
  assert.match(seen[0].context, /^This test is red on the main branch too, which this phase has taken in, and fails the same way there: nothing of this phase is red, so there is nothing for a fixer to fix\. .*mend them on the main branch \(this lane takes it in before its next run\)\. Try again is for after that change\.$/);
  assert.ok(seen[0].details.some((d) => d.startsWith(`red at the phase base ${tip.slice(0, 7)} too, failing there the same way: all 1`)), seen[0].details.join('\n'));
  // run 1 red, taken in, run 2 red (card), run 3 after Try again red (card: nothing new), then the mended main and run 4
  assert.deepEqual([a.full(), fullFixers(a.r).length, a.bases], [4, 0, [tip]], a.log());
  assert.equal(a.p.inSlot('rev-list', '--count', '--merges', 'HEAD'), '2');
  assert.equal(a.ctx.state.base, mended);
  assert.deepEqual(a.r.notified, [], 'the card says it; no notification beside it');
});

test('red after the main branch was taken in, in a test green there: the phase\'s own red, so its fixer', async (t) => {
  const a = await movedRig(t, { runs: [dbRed([A_DB]), dbRed([A_DB])], script: { fixes: [{ files: { 'src/fix.js': 'export const fixed = 1;\n' }, result: 'x' }] } });
  const tip = a.fix();
  assert.equal(await runStep(a.ctx, 'tests'), 'done', a.log());
  assert.deepEqual([a.full(), fullFixers(a.r).length, readQuestions(a.p.slot, '5'), a.bases], [3, 1, [], [tip]]);
  assert.equal(a.ctx.state.baseRed.green, true);
});

test('taking the main branch in at the tests step: a conflict gets its resolver, then the owner; a build that ended in that merge goes on with it before any test run', async (t) => {
  const holder = {};
  let answered = false;
  // unresolved until the owner answered the card
  const stuck = (root, phase, o) => (answered ? integrateMain(root, phase, { git: holder.git, ...o }) : { state: 'conflicts', conflicts: ['src/a.js'] });
  const a = await movedRig(t, { integrate: stuck });
  holder.git = a.git;
  for (const s of BUILD_STEPS.slice(0, BUILD_STEPS.indexOf('tests'))) setStep(a.ctx.state, s, { state: 'done' });
  a.ctx.state.step = 'tests';
  a.ctx.save();
  const tip = a.fix();
  // the owner's stop while the card waits: the build pauses in the middle of that merge
  a.ctx.deps.checkpoint = (c) => {
    if (c.startsWith('owner:')) writeOwnerStop(a.ctx.control);
  };
  assert.equal(await runStep(a.ctx, 'tests'), 'paused', a.log());
  const resolvers = () => a.r.f.calls().filter((c) => c.stdin.startsWith("The merge of the main branch into this phase's branch stopped with conflicts in: src/a.js."));
  const [q] = readQuestions(a.p.slot, '5');
  assert.deepEqual([resolvers().length, a.full(), a.ctx.state.steps.tests.taking], [1, 1, true]);
  assert.match(q.question, /the main branch changed the same places/);
  a.ctx.release();
  const order = [];
  // the relaunch meets the conflict again, as the close step does: the card that waits, no resolver before it (v0.13.2)
  every(t, () => {
    if (!order.length) return false;
    answerQuestion({ root: a.p.slot, phase: '5', id: q.id, option: 1, by: 'pane', laneRunning: true });
    return (answered = true);
  });
  const deps = { ...a.ctx.deps, checkpoint: () => {}, integrate: (...x) => { order.push('integrate'); return stuck(...x); }, turbo: async (args, o) => { if (args[0] === 'test-changed') order.push('tests'); return a.turbo.fn(args, o); } };
  const out = await runBuild({ root: a.p.slot, phase: '5', resume: true, deps });
  assert.equal(out.outcome, 'closed', a.log());
  assert.equal(resolvers().length, 1);
  assert.ok(answered && order.indexOf('tests') === order.filter((x, i) => x === 'integrate' && i < order.indexOf('tests')).length && order[0] === 'integrate', order.join(' '));
  assert.equal(readQuestions(a.p.slot, '5').filter((x) => x.state === 'open').length, 0, 'one card, answered');
  assert.deepEqual([readLaneStatus(a.p.root, '5').status, readLaneStatus(a.p.root, '5').base], ['ready', tip]);
});

test('taking the main branch in at the tests step is refused: the owner\'s card, and a relaunch waits on it before it integrates again', async (t) => {
  let refusals = 0;
  const holder = {};
  const refusedOnce = (root, phase) => {
    if (!refusals++) throw new IntegrateRefused('uncommitted changes: src/a.js; commit or discard them first');
    return integrateMain(root, phase, { git: holder.git });
  };
  const a = await movedRig(t, { integrate: refusedOnce });
  holder.git = a.git;
  for (const s of BUILD_STEPS.slice(0, BUILD_STEPS.indexOf('tests'))) setStep(a.ctx.state, s, { state: 'done' });
  a.ctx.state.step = 'tests';
  a.ctx.save();
  a.fix();
  a.ctx.deps.checkpoint = (c) => {
    if (c.startsWith('owner:')) writeOwnerStop(a.ctx.control);
  };
  assert.equal(await runStep(a.ctx, 'tests'), 'paused', a.log());
  const [q] = readQuestions(a.p.slot, '5');
  assert.match(q.question, /^Phase 5: taking in the main branch was refused/);
  a.ctx.release();
  const seen = answerNext(t, a.p.slot, '5', 1);
  const out = await runBuild({ root: a.p.slot, phase: '5', resume: true, deps: { ...a.ctx.deps, checkpoint: () => {} } });
  assert.equal(out.outcome, 'closed', a.log());
  assert.deepEqual(seen.map((x) => x.id), [q.id], 'one card');
  assert.equal(a.full(), 3, 'the red run, the run after the merge, and the close\'s (this run keeps no green one)');
});

test('close in a slot: the main branch moves during its full run, red only in tests red at the phase base: taken in once more, and ready names the new base', async (t) => {
  const box = {};
  const a = await movedRig(t, { runs: [() => { box.tip = box.fix(); return dbRed([A_DB]); }] });
  box.fix = a.fix;
  const was = a.p.inMain('rev-parse', 'HEAD');
  assert.equal(await runStep(a.ctx, 'close'), 'done', a.log());
  assert.notEqual(box.tip, was);
  assert.deepEqual([a.full(), readQuestions(a.p.slot, '5')], [2, []]);
  assert.deepEqual([readLaneStatus(a.p.root, '5').status, readLaneStatus(a.p.root, '5').base], ['ready', box.tip]);
});

test('the card of a full run red only in tests red on the main branch too: plain words in both languages', () => {
  for (const [lang, n] of [['en', 1], ['en', 7], ['ru', 1], ['ru', 7]]) {
    const now = Array.from({ length: n }, (_, i) => `test/db${i}.test.js > reads row ${i}`);
    const h = haltQuestion('red', { phase: '5', lang, facts: { variant: 'main', whole: false, now, line: '', step: 'tests', base: { sha: 'abc1234def5678', log: null }, config: 'D:\\app\\config.json', slot: true } });
    assert.equal(h.question, MAIN_Q[lang]);
    const lead = lang === 'en' ? `${n === 1 ? 'This test is' : 'These 7 tests are'} red on the main branch too, which this phase has taken in, and ${n === 1 ? 'fails' : 'fail'} the same way there: ` : `${n === 1 ? 'Этот тест красный' : 'Эти тесты (7) красные'} и в основной ветке, которую фаза уже взяла к себе, и ${n === 1 ? 'падает' : 'падают'} там так же: `;
    // from there on the base card's own words
    assert.equal(h.context, `${lead}${BASE_CONTEXT[lang](n, true).slice(BASE_CONTEXT[lang](n, true).indexOf(lang === 'en' ? 'nothing of this phase' : 'красного от этой фазы'))}`);
    assert.equal(h.recommended, 2, 'Stop here');
    assert.ok(laneQuestion({ ...h, phase: '5', id: 'ask-1', lang }).context === h.context, 'the card keeps the context whole');
  }
});

// Issue #6: a refused integrate ended the build with an unexpected error, and the supervisor relaunched it into the
// same refusal until its restarts ran out. Now the owner's card, the refusal in its details; a relaunch waits on that
// card before it integrates again; Try again integrates once more.
test('close in a slot: a refused integrate asks the owner instead of failing the build; a relaunch waits on the same card', async (t) => {
  const REFUSAL = 'uncommitted changes: src/a.js; commit or discard them first';
  let refusals = 0;
  const openAtRetry = [];
  const holder = {};
  const refusedOnce = (root, phase) => {
    if (!refusals++) throw new IntegrateRefused(REFUSAL);
    openAtRetry.push(readQuestions(root, phase).some((x) => x.state === 'open'));
    return integrateMain(root, phase, { git: holder.git });
  };
  const a = await slotRig(t, { integrate: refusedOnce });
  holder.git = a.git;
  for (const s of BUILD_STEPS.slice(0, -1)) setStep(a.ctx.state, s, { state: 'done' });
  a.ctx.state.step = 'close';
  a.ctx.save();
  // the owner's stop while the card waits: the build pauses, the card stays open
  a.ctx.deps.checkpoint = (n) => {
    if (n.startsWith('owner:')) writeOwnerStop(a.ctx.control);
  };
  assert.equal(await runStep(a.ctx, 'close'), 'paused');
  const [q] = readQuestions(a.p.slot, '5');
  assert.equal(q.question, 'Phase 5: taking in the main branch was refused: the phase\'s working folder is not as the merge needs it. What should the build do?');
  assert.ok(q.details.includes(`refused: ${REFUSAL}`), q.details.join(' | '));
  assert.deepEqual(q.options.map((o) => o.label), ['Try again', 'Stop here']);
  a.ctx.release();
  const seen = answerNext(t, a.p.slot, '5', 1);
  const out = await runBuild({ root: a.p.slot, phase: '5', resume: true, deps: { ...a.ctx.deps, checkpoint: () => {} } });
  assert.equal(out.outcome, 'closed');
  assert.deepEqual([seen.map((x) => x.id), refusals, openAtRetry], [[q.id], 2, [false]], 'one card; the relaunch integrated only after its answer');
  assert.equal(readLaneStatus(a.p.root, '5').status, 'ready');
});

// v0.13.4: a git error of integrate's own ended the build with an unexpected error
test('close in a slot: a lock that holds up a commit of integrate is waited for; held for long, it is the owner\'s card, never an unexpected error', async (t) => {
  const LOCKED = "fatal: Unable to create '/w/.git/index.lock': File exists.";
  for (const [times, patienceMs, cards] of [[3, 1000, 0], [4, 20, 1]]) {
    let n = 0;
    const holder = {};
    const integrate = (root, phase) => {
      if (n++ < times) throw Object.assign(new Error('git commit failed'), { stderr: LOCKED });
      return integrateMain(root, phase, { git: holder.git });
    };
    const a = await slotRig(t, { integrate, deps: { gitLock: { againMs: 10, patienceMs }, sleep: () => new Promise((r) => setTimeout(r, 1)) } });
    holder.git = a.git;
    const seen = answerNext(t, a.p.slot, '5', 1);
    assert.equal(await runStep(a.ctx, 'close'), 'done');
    assert.equal(seen.length, cards, JSON.stringify(seen.map((q) => q.question)));
    if (cards) assert.match(seen[0].question, /^Phase 5: taking in the main branch was refused/);
    assert.equal(readLaneStatus(a.p.root, '5').status, 'ready');
  }
});

// (a merge a lock kept from starting was a refusal like any other: a card at once, which told of changes no step had saved)
test('close in a slot: the merge of the main branch meets a held lock: it is waited for, then the card names it and closes by itself when it is gone (0.13.7)', { timeout: 60000 }, async (t) => {
  for (const patienceMs of [60000, 30]) {
    const holder = {};
    const integrate = (root, phase) => integrateMain(root, phase, { git: holder.git });
    const table = () => ({ rows: [{ pid: 4242, cmd: 'git commit -m x' }], text: '' });
    const a = await slotRig(t, { integrate, deps: { gitLock: { table, lookMs: 5, limitMs: 100, againMs: 10, patienceMs }, sleep: () => new Promise((r) => setTimeout(r, 5)) } });
    a.p.writeMain('src/other.js', 'export const other = 2;\n');
    a.p.commitMain('feat: other');
    const lock = path.join(a.p.slot, '.git', 'index.lock');
    let merges = 0;
    holder.git = (dir, args, o) => {
      if (args[0] === 'merge' && args.includes('--no-ff') && ++merges === 1) fs.writeFileSync(lock, '');
      return a.git(dir, args, o);
    };
    const seen = [];
    every(t, () => {
      const q = readQuestions(a.p.slot, '5').find((x) => x.state === 'open');
      if (q && !seen.length) seen.push(q);
      if (patienceMs < 1000 ? !q : merges < 3) return false;
      fs.unlinkSync(lock);
      return true;
    });
    assert.equal(await runStep(a.ctx, 'close'), 'done', a.r.lines.join('\n'));
    assert.equal(seen.length, patienceMs < 1000 ? 1 : 0, a.r.lines.join('\n'));
    if (seen.length) {
      assert.match(seen[0].context, /^Another git command holds the phase's working folder.*This card closes by itself/);
      assert.ok(seen[0].details.some((l) => /^lock: .*\/index\.lock$/.test(l)), seen[0].details.join('\n'));
    }
    assert.deepEqual(readQuestions(a.p.slot, '5'), []);
    assert.equal(fs.readFileSync(path.join(a.p.slot, 'src', 'other.js'), 'utf8'), 'export const other = 2;\n');
    assert.equal(readLaneStatus(a.p.root, '5').status, 'ready');
  }
});

test('close in a slot: a commit of integrate that is ended at its time limit each time and leaves its lock: one card, which stands until it is answered (0.13.7)', { timeout: 60000 }, async (t) => {
  const holder = {};
  let slow = true;
  const integrate = (root, phase) => {
    if (!slow) return integrateMain(root, phase, { git: holder.git });
    oldLock(root);
    throw Object.assign(new Error(`git commit in ${root} failed: timed out after 120 s`), { stderr: '' });
  };
  const a = await slotRig(t, { integrate, deps: { gitLock: { table: () => ({ rows: [{ pid: 1, cmd: 'node x' }], text: '' }), lookMs: 5, limitMs: 100, againMs: 10, patienceMs: 30, sleep() {} }, sleep: () => new Promise((r) => setTimeout(r, 5)) } });
  holder.git = a.git;
  const seen = answerLater(t, a.p.slot, a.r.lines, () => {
    slow = false;
    fs.rmSync(path.join(a.p.slot, '.git', 'index.lock'), { force: true });
  });
  assert.equal(await runStep(a.ctx, 'close'), 'done', a.r.lines.join('\n'));
  assert.equal(a.r.lines.filter((l) => /asked ask-\d+ \(halt: integrate\)/.test(l)).length, 1, a.r.lines.slice(0, 40).join('\n'));
  assert.match(seen[0].context, TOO_SLOW);
  assert.doesNotMatch(seen[0].context, /Another git command|closes by itself/);
});

// Issue #50 (b): integrate said lost (the resolution staged left out hunks of the phase; nothing committed): the owner's
// card at once, its details naming the files and the hunks. Try again: one resolver session told what is missing, then
// integrate again; Go on: the next integrate commits that resolution (keepResolution).
test('close in a slot: #50 a resolution that left out the phase\'s changes asks the owner; Try again runs the resolver, Go on keeps it', async (t) => {
  const LOST = [{ file: 'src/a.js', hunks: 1, entries: ['line 3: «export const a = 3;»'], blob: 'b'.repeat(40) }];
  for (const option of [1, 2]) {
    const holder = {};
    const opts = [];
    let n = 0;
    const lostOnce = (root, phase, o) => {
      opts.push(o);
      return ++n === 1 ? { state: 'lost', base: 'c'.repeat(40), main: 'main', lost: LOST, mergeBase: 'd'.repeat(40), laneTip: 'e'.repeat(40) } : integrateMain(root, phase, { git: holder.git });
    };
    const a = await slotRig(t, { integrate: lostOnce });
    holder.git = a.git;
    const seen = answerNext(t, a.p.slot, '5', option);
    assert.equal(await runStep(a.ctx, 'close'), 'done', `option ${option}`);
    assert.equal(seen[0].question, 'Phase 5: the merge with the main branch was resolved without some of this phase\'s changes. What should the build do?');
    assert.deepEqual(seen[0].options.map((o) => o.label), ['Try again', 'Go on', 'Stop here']);
    assert.ok(seen[0].details.includes('lost: src/a.js: line 3: «export const a = 3;»'), seen[0].details.join(' | '));
    const sessions = a.r.f.calls();
    if (option === 1) {
      assert.equal(sessions.length, 1);
      assert.ok(sessions[0].stdin.startsWith("The merge of the main branch into this phase's branch is resolved, but the resolution left out changes this phase made"), sessions[0].stdin);
      assert.ok(sessions[0].stdin.includes(`since the merge base (git diff ${'d'.repeat(40)} ${'e'.repeat(40)} -- <file> shows them):\n- src/a.js: line 3: «export const a = 3;»\n`), sessions[0].stdin);
      assert.deepEqual(opts, [{}, {}]);
    } else {
      assert.equal(sessions.length, 0, 'Go on runs no resolver');
      assert.deepEqual(opts, [{}, { keepResolution: true }]);
    }
    assert.equal(readLaneStatus(a.p.root, '5').status, 'ready');
    assert.match(fs.readFileSync(path.join(logsDir(a.p.root), 'supervisor.log'), 'utf8'), /phase 5 build: integrate: the resolution left out changes of this phase: src\/a\.js \(line 3: «export const a = 3;»\)/);
  }
  // a file with hundreds of lost hunks (a regenerated one): the log line and the resolver's prompt name the first 10,
  // then how many more (the resolver's git diff shows them all)
  {
    const many = [{ file: 'package-lock.json', hunks: 12, entries: Array.from({ length: 12 }, (_, k) => `line ${k + 1}: «"v${k + 1}"»`), blob: 'b'.repeat(40) }];
    const first10 = many[0].entries.slice(0, 10).join('; ');
    let n = 0;
    const holder = {};
    const a = await slotRig(t, { integrate: (root, phase) => (++n === 1 ? { state: 'lost', base: 'c'.repeat(40), main: 'main', lost: many, mergeBase: 'd'.repeat(40), laneTip: 'e'.repeat(40) } : integrateMain(root, phase, { git: holder.git })) });
    holder.git = a.git;
    const asked = answerNext(t, a.p.slot, '5', 1);
    assert.equal(await runStep(a.ctx, 'close'), 'done');
    // the card's details in the same words
    assert.ok(asked[0].details.includes(`lost: package-lock.json: ${first10}; and 2 more`), asked[0].details.join(' | '));
    assert.ok(a.r.f.calls()[0].stdin.includes(`-- <file> shows them):\n- package-lock.json: ${first10}; and 2 more\n`), a.r.f.calls()[0].stdin);
    assert.ok(fs.readFileSync(path.join(logsDir(a.p.root), 'supervisor.log'), 'utf8').includes(`integrate: the resolution left out changes of this phase: package-lock.json (${first10}; and 2 more)\n`));
  }
  // Stop here: the lane stops with the card's words
  const s = await slotRig(t, { integrate: () => ({ state: 'lost', base: 'c'.repeat(40), main: 'main', lost: LOST }) });
  answerNext(t, s.p.slot, '5', 3);
  assert.equal(await runStep(s.ctx, 'close'), 'stopped');
  assert.equal(readLaneStatus(s.p.root, '5').reason, 'phase 5 build stopped at step close: the merge with the main branch was resolved without some of this phase\'s changes');
});

// v0.8.1 (live run 2026-11-12, phase 36, twice): a report that waits only on UAT which already passes GSD's predicate
// became a dead end at every close after an integrate that made it stale
test('close in a slot: a stale report the verifier writes human_needed again is passed by GSD\'s UAT predicate, then ready', async (t) => {
  const calls = [];
  let reads = 0;
  let status = 'human_needed';
  const gsd = (args) => {
    calls.push(args.join(' '));
    if (args[0] === 'init') return { phase_name: 'Demo Feature', padded_phase: '05' };
    // stale at the close's first look (the integrate brought commits), then what the verifier's new report says
    if (args[0] === 'verification') return { status: reads++ === 0 ? 'stale' : status };
    if (args[0] === 'phase' && args[1] === 'uat-passed') return '{"passed":true,"blockers":[]}';
    if (args[0] === 'query' && args[1] === 'frontmatter.set') {
      status = 'passed';
      return '{"updated":true}';
    }
    // gsd-tools commit: the report the verifier wrote goes into the lane's branch
    if (args[0] === 'commit' && holder.p && holder.p.inSlot('status', '--porcelain')) {
      holder.p.inSlot('add', '-A');
      holder.p.inSlot('commit', '-q', '-m', String(args[1]));
      return '{"committed":true}';
    }
    return '{"committed":false,"reason":"nothing_to_commit"}';
  };
  const holder = {};
  const a = await slotRig(t, { gsd, script: { verifications: [{ path: `${REL}/05-VERIFICATION.md`, text: verification('human_needed') }] } });
  holder.p = a.p;
  assert.equal(await runStep(a.ctx, 'close'), 'done');
  assert.equal(readLaneStatus(a.p.root, '5').status, 'ready');
  assert.ok(calls.includes('phase uat-passed 5 --uat-only'), calls.join(' | '));
  assert.ok(calls.some((c) => c.startsWith('query frontmatter.set') && c.endsWith('--field status --value passed')));

  // UAT that does not pass GSD's predicate: the close still fails, in plain words
  const st2 = 'human_needed';
  const gsd2 = (args) => {
    if (args[0] === 'init') return { phase_name: 'Demo Feature', padded_phase: '05' };
    if (args[0] === 'verification') return { status: st2 };
    if (args[0] === 'phase' && args[1] === 'uat-passed') return '{"passed":false,"blockers":["row 3"]}';
    return '{"committed":false,"reason":"nothing_to_commit"}';
  };
  const b = await slotRig(t, { gsd: gsd2 });
  await assert.rejects(runStep(b.ctx, 'close'), /verification human_needed after taking in the main branch/);
});

// v0.11.2 (live run 2026-12-01): the owner accepted one open goal (a live step); the verifier run again after the close
// took in the main branch wrote the same one gap in new words and a new timestamp; the acceptance was the old report's
// byte digest, so the phase failed at close. The acceptance covers the accepted gaps now, not the report's bytes.
const gapReport = (gaps, words) => ['---', 'phase: 05-demo', `verified: ${words}`, 'status: gaps_found', `score: ${words}`, 'gaps:',
  ...gaps.flatMap((g) => [`  - truth: "${g}"`, '    status: failed', `    reason: "${words}"`]), '---', '', `# Verification (${words})`, ''].join('\n');
const sha = (text) => createHash('sha256').update(text).digest('hex');
// a gap round's plan and a code check that passes it (the slice check is not what these tests are about)
const GAP_PLAN = { [`${REL}/05-02-PLAN.md`]: compactPlan({ id: '05-02', files: ['src/c.js'], extra: ['gap_closure: true'] }) };
const lintOk = () => ({ ok: true, problems: [] });
// A slot whose report the owner accepted at the verify card; the close finds it stale and the verifier writes `now`.
// accepted: the report the Go on was given on; record: the verify step's record (an older turbo's has no acceptedGaps).
// v0.11.9: gsd-tools reads the status of the report on disk, and the verifier run once more after the owner's acceptance
// is written into the report applies it (passed)
async function acceptedClose(t, { accepted, now, record }) {
  const holder = {};
  let reads = 0;
  const gsd = (args) => {
    if (args[0] === 'init') return { phase_name: 'Demo Feature', padded_phase: '05' };
    if (args[0] === 'verification') return { status: reads++ === 0 ? 'stale' : statusIn(holder.p.slot) };
    if (args[0] === 'commit' && holder.p.inSlot('status', '--porcelain')) {
      holder.p.commitSlot(String(args[1]));
      return '{"committed":true}';
    }
    return '{"committed":false,"reason":"nothing_to_commit"}';
  };
  const a = await slotRig(t, { gsd, script: { verifications: [now, verification('passed')].map((text) => ({ path: `${REL}/05-VERIFICATION.md`, text })), plans: GAP_PLAN }, deps: { lint: lintOk } });
  holder.p = a.p;
  a.p.writeSlot(`${REL}/05-VERIFICATION.md`, accepted);
  a.p.commitSlot('docs(phase-5): verification');
  setStep(a.ctx.state, 'verify', { state: 'done', status: 'gaps_found', accepted: 'ask-1', acceptedBy: 'pane', ...record });
  a.ctx.save();
  return a;
}

test('close: the verifier run again writes the accepted gaps in new words: covered; a new gap is not', async (t) => {
  const one = gapReport(['the release is live on the server'], 'first run');
  const two = gapReport(['the release is live on the server', 'the keys are rotated'], 'first run');
  const failed = (...truths) => truths.map((truth) => ({ status: 'failed', truth }));
  const closes = async (o) => {
    const a = await acceptedClose(t, o);
    const out = await runStep(a.ctx, 'close').catch((err) => err.message);
    return out === 'done' ? readLaneStatus(a.p.root, '5').status : out;
  };
  // #33: a report the Go on does not cover holds a gap nobody accepted: the close's gap round (gap_rounds 1, none used),
  // where it failed the lane before
  const NOT = 'gap';
  // the same gap, the prose and the score written anew
  assert.equal(await closes({ accepted: one, now: gapReport(['the release is live on the server'], 'second run'), record: { acceptedOn: sha(one), acceptedGaps: failed('the release is live on the server') } }), 'ready');
  // fewer gaps than were accepted
  assert.equal(await closes({ accepted: two, now: gapReport(['the keys are rotated'], 'second run'), record: { acceptedOn: sha(two), acceptedGaps: failed('the release is live on the server', 'the keys are rotated') } }), 'ready');
  // a gap the owner never saw
  assert.equal(await closes({ accepted: one, now: gapReport(['the release is live on the server', 'the keys are rotated'], 'second run'), record: { acceptedOn: sha(one), acceptedGaps: failed('the release is live on the server') } }), NOT);
  // the same truth with another status is another gap
  assert.equal(await closes({ accepted: one, now: gapReport(['the release is live on the server'], 'second run').replace('status: failed', 'status: partial'), record: { acceptedOn: sha(one), acceptedGaps: failed('the release is live on the server') } }), NOT);
  // a report whose gaps cannot be read, or one that lists none, is covered only as the bytes accepted
  assert.equal(await closes({ accepted: one, now: gapReport(['the release is live on the server'], 'second run').replace('  - truth: "the release', '  - truth: "the release\n    is'), record: { acceptedOn: sha(one), acceptedGaps: failed('the release is live on the server') } }), NOT);
  assert.equal(await closes({ accepted: one, now: verification('gaps_found'), record: { acceptedOn: sha(one), acceptedGaps: failed('the release is live on the server') } }), NOT);
  // a state v0.11.1 saved (the digest alone): the accepted report is found in the branch's history by its digest
  assert.equal(await closes({ accepted: one, now: gapReport(['the release is live on the server'], 'second run'), record: { acceptedOn: sha(one) } }), 'ready');
  assert.equal(await closes({ accepted: one, now: gapReport(['the release is live on the server', 'the keys are rotated'], 'second run'), record: { acceptedOn: sha(one) } }), NOT);
  // a digest no committed report has: as before, the bytes alone
  assert.equal(await closes({ accepted: one, now: gapReport(['the release is live on the server'], 'second run'), record: { acceptedOn: sha('another report') } }), NOT);
});

// #33 (reported on 0.11.5): the build path in a slot, gap_rounds 1 and no gap round used. Verify passed, UAT and the tests
// were green; the close took in the main branch, the report went stale, and the verifier run again found a goal not met
// (gaps_found). The close failed the lane, and every resume took in main, ran the full suite and failed on the same
// report: no door. A gap nobody accepted opens the verify step's own: a gap round while gap_rounds allows, else its card.
const reportIn = (dir) => path.join(dir, ...`${REL}/05-VERIFICATION.md`.split('/'));
// the status line of the report on disk, as gsd-tools reads it (missing without one)
const statusIn = (dir) => /^status: (\S+)$/m.exec(fs.readFileSync(reportIn(dir), 'utf8'))?.[1] ?? 'missing';
const NEW_GAP = gapReport(['the keys are rotated'], 'after the merge');
// A slot whose verify step passed with no Go on; the close finds the report stale (gsd-tools' first status read), and
// the verifier writes `reports` in turn. deps: build deps over the rig's. holder.stale: more status reads that say stale
// (a relaunch whose merge made the report stale again).
async function staleClose(t, { reports, rounds = 0, deps = {} }) {
  const holder = { stale: 1 };
  const gsd = (args) => {
    if (args[0] === 'init') return { phase_name: 'Demo Feature', padded_phase: '05' };
    if (args[0] === 'verification') return { status: holder.stale-- > 0 ? 'stale' : statusIn(holder.p.slot) };
    if (args[0] === 'commit' && holder.p.inSlot('status', '--porcelain')) {
      holder.p.commitSlot(String(args[1]));
      return '{"committed":true}';
    }
    return '{"committed":false,"reason":"nothing_to_commit"}';
  };
  const a = await slotRig(t, { gsd, script: { verifications: reports.map((text) => ({ path: `${REL}/05-VERIFICATION.md`, text })), plans: GAP_PLAN }, deps: { lint: lintOk, ...deps } });
  holder.p = a.p;
  for (const s of BUILD_STEPS.slice(0, -1)) setStep(a.ctx.state, s, { state: 'done' });
  setStep(a.ctx.state, 'verify', { status: 'passed' });
  a.ctx.state.step = 'close';
  a.ctx.state.gapRounds = rounds;
  a.ctx.save();
  return { ...a, holder };
}
const sessionsOf =(f, agent) => f.calls().filter((c) => c.argv[c.argv.indexOf('--agent') + 1] === agent).length;
const slicersOf = (f) => f.calls().filter((c) => c.stdin.startsWith('You are the slicer'));
const fullRuns = (turbo) => turbo.calls.filter((c) => c.args[0] === 'test-changed').length;

test('close in a slot: the verifier run again after taking in the main branch finds a new gap: the close starts a gap round, the lane never fails; a relaunch goes on with that round (#33)', async (t) => {
  const a = await staleClose(t, { reports: [NEW_GAP] });
  assert.equal(await runStep(a.ctx, 'close'), 'gap');
  assert.equal(a.ctx.state.gapRounds, 1);
  assert.equal(a.ctx.state.step, 'build');
  assert.equal(a.ctx.state.steps.close, undefined, 'the next close runs afresh, not the gap round again');
  const [slicer] = slicersOf(a.r.f);
  assert.ok(slicer.stdin.includes(`${REL}/05-VERIFICATION.md`));
  assert.ok(a.p.inSlot('log', '--format=%s').split(/\r?\n/).includes('docs(phase-5): gap slices (round 1)'));
  assert.ok(!['ready', 'failed'].includes(readLaneStatus(a.p.root, '5')?.status));
  assert.deepEqual(readQuestions(a.p.slot, '5'), []);

  // the run ends inside that round (here the code check of its plans throws once): the relaunch goes on with it, with no
  // second round, no second full run and no second verifier pass
  let lints = 0;
  const b = await staleClose(t, { reports: [NEW_GAP], deps: { lint: () => { if (!lints++) throw new Error('the run ended here'); return lintOk(); } } });
  await assert.rejects(runStep(b.ctx, 'close'), /the run ended here/);
  assert.deepEqual([b.ctx.state.gapRounds, b.ctx.state.steps.close.phase, b.ctx.state.steps.close.findingsPath], [1, 'slice', `${REL}/05-VERIFICATION.md`]);
  b.ctx.release();
  const again = await openBuild(b.p.slot, '5', { resume: true, deps: b.ctx.deps });
  t.after(() => again.release());
  assert.equal(await runStep(again, 'close'), 'gap');
  assert.equal(again.state.gapRounds, 1, 'the same round');
  assert.deepEqual([slicersOf(b.r.f).length, fullRuns(b.turbo), sessionsOf(b.r.f, 'gsd-verifier')], [1, 1, 1]);
  assert.ok(b.p.inSlot('log', '--format=%s').split(/\r?\n/).includes('docs(phase-5): gap slices (round 1)'));
});

test('close in a slot past gap_rounds: a new gap after taking in the main branch asks the verify card once; Try again is a gap round, only the owner\'s own Go on goes on, Stop here stops (#33)', async (t) => {
  // the second report: the verifier's pass after the owner's acceptance, when the release writes it into the report
  const run = async (option, by) => {
    const a = await staleClose(t, { reports: [NEW_GAP, verification('passed')], rounds: 1 });
    const seen = answerBy(t, a.p.slot, option, by);
    const out = await runStep(a.ctx, 'close');
    assert.equal(readQuestions(a.p.slot, '5').length, 1, `one card (${option} ${by})`);
    return { a, out, q: seen[0], lane: readLaneStatus(a.p.root, '5') };
  };
  const retry = await run(1, 'pane');
  assert.equal(retry.out, 'gap');
  assert.equal(retry.a.ctx.state.gapRounds, 2);
  assert.equal(retry.q.question, 'Phase 5: the check against the phase goals still finds gaps after the extra rounds. What should the build do?');
  assert.deepEqual(retry.q.options.map((o) => o.label), ['Try again', 'Go on', 'Stop here']);
  assert.ok(retry.q.details.includes('failed: the keys are rotated'), retry.q.details.join(' | '));

  const own = await run(2, 'pane');
  assert.equal(own.out, 'done');
  assert.equal(own.lane.status, 'ready');
  assert.deepEqual([own.a.ctx.state.steps.verify.accepted, own.a.ctx.state.steps.verify.acceptedBy], [own.q.id, 'pane']);

  // the assistant's Go on signs nothing, as at the close's own card (#12)
  const agent = await run(2, 'agent');
  assert.equal(agent.out, 'stopped');
  assert.equal(agent.lane.status, 'failed');
  assert.equal(agent.lane.reason, 'phase 5 build stopped at step close: GSD refuses to complete the phase while its verification lists goals not met, and only the owner\'s own Go on accepts them (this one came by the owner\'s assistant, not by the owner)');
  assert.equal(agent.a.ctx.state.steps.verify.accepted, undefined);

  const stop = await run(3, 'pane');
  assert.equal(stop.out, 'stopped');
  assert.equal(stop.lane.reason, 'phase 5 build stopped at step close: the check against the phase goals still finds gaps after the extra rounds');
});

test('close in a slot: a report the verifier run again leaves with no status still fails the close, with no round and no card (#33)', async (t) => {
  const a = await staleClose(t, { reports: ['---\nphase: 05-demo\n---\n\n# Verification\n'] });
  await assert.rejects(runStep(a.ctx, 'close'), /verification missing after taking in the main branch/);
  assert.deepEqual([a.ctx.state.gapRounds, slicersOf(a.r.f).length, readQuestions(a.p.slot, '5').length], [0, 0, 0]);
});

// v0.13.2: the first verification passed, so there was no UAT; another phase was merged, and the verifier run again at the
// close asked for a check by hand. The close failed the lane, and so did every resume: no step could make that check.
test('close in a slot: a conflict card that waited across a restart is answered before another resolver runs (v0.13.2)', async (t) => {
  const h = { more: 2 };
  const a = await slotRig(t, { integrate: (root, phase) => (h.more-- > 0 ? { state: 'conflicts', conflicts: ['src/a.js'] } : integrateMain(root, phase, { git: h.git })), deps: { checkpoint: (n) => { if (n === 'owner:ask-1') throw new Error('crash'); } } });
  h.git = a.git;
  await assert.rejects(runStep(a.ctx, 'close'), /crash/);
  assert.equal(a.r.f.calls().length, 1);
  a.ctx.release();
  h.more = 1;
  answerQuestion({ root: a.p.slot, phase: '5', id: 'ask-1', option: 2, by: 'pane', laneRunning: true });
  const ctx = await openBuild(a.p.slot, '5', { resume: true, deps: { ...a.ctx.deps, checkpoint: () => {} } });
  t.after(() => ctx.release());
  assert.equal(await runStep(ctx, 'close'), 'stopped');
  assert.equal(a.r.f.calls().length, 1, 'no resolver before Stop here');
});

// gsd-tools' phase uat-passed and frontmatter.set --value passed on the files of dir
const uatPredicate = (dir) => {
  const file = path.join(dir, ...`${REL}/05-UAT.md`.split('/'));
  return JSON.stringify({ passed: fs.existsSync(file) && parseUat(fs.readFileSync(file, 'utf8')).tests.every((x) => x.result === 'pass'), blockers: [] });
};
const setPassed = (dir) => fs.writeFileSync(reportIn(dir), fs.readFileSync(reportIn(dir), 'utf8').replace(/^status: .*$/m, 'status: passed'));
test('close in a slot: a verification run again that asks for a check by hand goes back to the uat step, which makes it; the lane never fails (v0.13.2)', async (t) => {
  const h = { stale: 1 };
  const uatRel = `${REL}/05-UAT.md`;
  const gsd = (args) => {
    if (args[0] === 'init') return { phase_name: 'Demo Feature', padded_phase: '05' };
    if (args[0] === 'verification') return { status: h.stale-- > 0 ? 'stale' : statusIn(h.p.slot) };
    if (args[0] === 'phase' && args[1] === 'uat-passed') return uatPredicate(h.p.slot);
    if (args[1] === 'frontmatter.set') setPassed(h.p.slot);
    if (args[0] === 'commit' && h.p.inSlot('status', '--porcelain')) {
      h.p.commitSlot(String(args[1]));
      return '{"committed":true}';
    }
    return '{"committed":false,"reason":"nothing_to_commit"}';
  };
  const report = ['---', 'phase: 05-demo', 'status: human_needed', 'human_verification:', '  - test: "the greeting shows"', '    expected: "it reads hello"', '---', '', '# Verification', ''].join('\n');
  const a = await slotRig(t, {
    gsd, script: { verifications: [{ path: `${REL}/05-VERIFICATION.md`, text: report }], uatResult: { path: uatRel, text: uatFile([[1, 'the greeting shows', 'pass']]) } },
    turbo: { 'uat plan': () => json({ items: [{ test: 1 }] }), 'uat owner-request': json({ needsOwner: false, sign: [] }) },
  });
  h.p = a.p;
  for (const s of BUILD_STEPS.slice(0, -1)) setStep(a.ctx.state, s, { state: s === 'uat' ? 'skipped' : 'done' });
  a.ctx.state.step = 'close';
  a.ctx.save();
  a.ctx.release();
  const out = await runBuild({ root: a.p.slot, phase: '5', resume: true, deps: { ...a.ctx.deps } });
  assert.deepEqual([out.outcome, out.step], ['closed', 'close'], out.why);
  assert.equal(readLaneStatus(a.p.root, '5').status, 'ready');
  assert.deepEqual([sessionsOf(a.r.f, 'gsd-verifier'), sessionsOf(a.r.f, 'turbo-uat')], [1, 1]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(runDir(a.p.slot), 'build-p5.json'), 'utf8')).uatAgain, undefined, 'a later round of the merge counts its own');
  const at = a.p.inSlot('log', '-1', '--format=%H', '--grep=persist human verification items as UAT');
  assert.match(a.p.inSlot('show', `${at}:${uatRel}`), /### 1\. the greeting shows\nexpected: it reads hello\nresult: \[pending\]/);
});

// v0.13.2: the run before left a report GSD cannot read: every resume took in main, passed the tests and failed on it
test('close in a slot: a report GSD cannot read is verified again, never a lane that fails on it at every resume (v0.13.2)', async (t) => {
  const a = await staleClose(t, { reports: [verification('passed')] });
  a.holder.stale = 0;
  a.p.writeSlot(`${REL}/05-VERIFICATION.md`, verification('unparseable'));
  a.p.commitSlot('docs(phase-5): verification');
  assert.equal(await runStep(a.ctx, 'close'), 'done');
  assert.equal(readLaneStatus(a.p.root, '5').status, 'ready');
  assert.equal(sessionsOf(a.r.f, 'gsd-verifier'), 1);
});

// #33, at the end of the UAT step: the report the UAT left stale, run again, finds a goal not met. Its body quotes a test
// list in a UAT file's shape: the gap round from the report re-tests UAT rows only, never in the report.
const UAT_GAP = `${gapReport(['the keys are rotated'], 'after UAT')}\n## Tests\n\n### 1. the keys are rotated\nresult: issue\n`;
async function staleUat(t, { rounds = 0, rows = [[1, 'the greeting shows', 'pass']] } = {}) {
  const h = {};
  let reads = 0;
  // gsd-tools as the rig runs it, but the report reads stale once the UAT is done (the step's second status read)
  const gsd = (args, { json = true } = {}) => {
    if (args[0] === 'verification' && ++reads === 2) return { status: 'stale' };
    const core = gsdCoreDir(h.root);
    return json ? runGsdJson(core, args, { cwd: h.root }) : gsdText(core, h.root, args);
  };
  const r = await closeRig(t, {
    deps: { gsd, lint: lintOk },
    script: { verifications: [{ path: `${REL}/05-VERIFICATION.md`, text: UAT_GAP }], plans: GAP_PLAN },
    setup: (x) => {
      h.root = x.root;
      x.write(`${REL}/05-VERIFICATION.md`, verification('human_needed'));
      x.write(`${REL}/05-UAT.md`, uatFile(rows));
      x.commit('docs: v and uat');
    },
    turbo: { 'uat plan': json({ items: [] }), 'uat owner-request': json({ needsOwner: false, sign: [] }) },
  });
  r.ctx.state.gapRounds = rounds;
  r.ctx.save();
  return r;
}

test('uat: the report the UAT made stale, run again, finds a new gap: a gap round from the report, which no re-test rewrites (#33)', async (t) => {
  const r = await staleUat(t);
  assert.equal(await runStep(r.ctx, 'uat'), 'gap');
  assert.equal(r.ctx.state.gapRounds, 1);
  assert.ok(slicersOf(r.f)[0].stdin.includes(`${REL}/05-VERIFICATION.md`));
  assert.equal(fs.readFileSync(reportIn(r.root), 'utf8'), UAT_GAP, 'the report as the verifier wrote it');
  assert.ok(!r.git('log', '--format=%s').split(/\r?\n/).some((s) => s.startsWith('test(phase-5): UAT issues back to pending')));
  assert.deepEqual(readQuestions(r.root, '5'), []);
});

test('uat past gap_rounds: a new gap in the report run again after UAT asks the verify card once; a relaunch while it waits answers that card, never the UAT issues\' card (#33)', async (t) => {
  for (const [option, by, out] of [[1, 'pane', 'gap'], [2, 'pane', 'done'], [2, 'agent', 'stopped']]) {
    const r = await staleUat(t, { rounds: 1 });
    const seen = answerBy(t, r.root, option, by);
    assert.equal(await runStep(r.ctx, 'uat'), out, `${option} ${by}`);
    assert.equal(readQuestions(r.root, '5').length, 1, `${option} ${by}`);
    assert.match(seen[0].question, /still finds gaps after the extra rounds/);
    if (out === 'gap') assert.equal(r.ctx.state.gapRounds, 2);
    if (out === 'done') assert.deepEqual([r.ctx.state.steps.verify.accepted, r.ctx.state.steps.verify.acceptedBy], [seen[0].id, 'pane']);
    if (out === 'stopped') assert.match(readLaneStatus(r.root, '5').reason, /^phase 5 build stopped at step uat: GSD refuses to complete the phase while its verification lists goals not met/);
  }

  // a UAT issue the owner let go on its card (Go on), then the report's card; the run ends while that one waits
  const r = await staleUat(t, { rounds: 1, rows: [[1, 'the greeting shows', 'issue']] });
  let cards = 0;
  r.ctx.deps.checkpoint = (n) => {
    if (n.startsWith('owner:') && ++cards === 2) writeOwnerStop(r.ctx.control);
  };
  const issues = answerBy(t, r.root, 2, 'pane');
  assert.equal(await runStep(r.ctx, 'uat'), 'paused');
  const [first, second] = readQuestions(r.root, '5');
  assert.deepEqual([issues[0].id, first.id, second.state], [first.id, first.id, 'open']);
  assert.match(first.context, /Checks by hand that found a problem: 1\./);
  r.ctx.release();
  const again = await openBuild(r.root, '5', { resume: true, deps: { ...r.ctx.deps, checkpoint: () => {} } });
  t.after(() => again.release());
  answerBy(t, r.root, 1, 'pane');
  assert.equal(await runStep(again, 'uat'), 'gap');
  assert.equal(readQuestions(r.root, '5').length, 2, 'no card asked again');
  assert.equal(again.state.gapRounds, 2);
  assert.ok(slicersOf(r.f)[0].stdin.includes(`${REL}/05-VERIFICATION.md`), 'the round of the report\'s card');
  assert.equal(r.turbo.args().filter((a) => a.join(' ') === 'uat plan 5').length, 1, 'the relaunch went to the waiting card');
  // review of 0.11.9: the UAT issue the owner let go on predates the round's changes: it goes back to pending for the next
  // UAT step's re-test (as after a round started from the UAT file), never the same issues' card again on an old result
  const row = parseUat(fs.readFileSync(path.join(r.root, ...`${REL}/05-UAT.md`.split('/')), 'utf8')).tests.find((x) => x.number === 1);
  assert.deepEqual([row.result, /^"gap round \d+: was an issue/.test(row.fields.retest ?? '')], ['pending', true], JSON.stringify(row.fields));
  assert.ok(r.git('log', '--format=%s').split(/\r?\n/).some((s) => /^test\(phase-5\): UAT issues back to pending for the re-test after gap round \d+$/.test(s)));
  assert.equal(fs.readFileSync(reportIn(r.root), 'utf8'), UAT_GAP, 'the report as the verifier wrote it');
});

// #37: the card stepUat's relaunch answers was asked at the end of the step, with a UAT file on disk: the owner's own Go
// on ends the step there, and never runs the UAT a second time
test('uat past gap_rounds: the owner\'s own Go on, given after a relaunch, to the report\'s card asked after UAT ends the step without another UAT (#37)', async (t) => {
  const r = await staleUat(t, { rounds: 1, rows: [[1, 'the greeting shows', 'issue']] });
  let cards = 0;
  r.ctx.deps.checkpoint = (n) => {
    if (n.startsWith('owner:') && ++cards === 2) writeOwnerStop(r.ctx.control);
  };
  answerBy(t, r.root, 2, 'pane');
  assert.equal(await runStep(r.ctx, 'uat'), 'paused');
  r.ctx.release();
  // (a card the relaunch asks anew stops it, so a wrong path ends paused, never waits for an answer)
  const stopAtCard = (n) => {
    if (n.startsWith('owner:')) writeOwnerStop(r.ctx.control);
  };
  const again = await openBuild(r.root, '5', { resume: true, deps: { ...r.ctx.deps, checkpoint: stopAtCard } });
  t.after(() => again.release());
  answerBy(t, r.root, 2, 'pane');
  assert.equal(await runStep(again, 'uat'), 'done');
  assert.equal(readQuestions(r.root, '5').length, 2, 'no card asked again');
  assert.equal(r.turbo.args().filter((a) => a.join(' ') === 'uat plan 5').length, 1, 'the UAT ran once, before the relaunch');
});

// #12: the verifier found one goal not met and one item for the owner's own eyes; the owner's assistant answered Go on
// at the verify card (--by agent). The UAT step skipped («nothing to check by hand»), the item was never asked, the lane
// reported ready, and after the merge GSD's phase.complete refused: its verification was not passed.
const GAP = 'the parity notes are written';
const gapsAndHuman = ['---', 'phase: 05-demo', 'status: gaps_found', 'score: 1/2', 'gaps:', `  - truth: "${GAP}"`, '    status: failed',
  'human_verification:', '  - test: "the dashboard looks right"', '    expected: "the owner likes it"', '---', '', '# Verification', ''].join('\n');
const acceptedBy = (by, report) => ({ state: 'done', status: 'gaps_found', accepted: 'ask-1', acceptedBy: by, acceptedOn: sha(report), acceptedGaps: [{ status: 'failed', truth: GAP }] });

test('uat: gaps accepted at the verify card never skip the report\'s human items, whoever accepted them (#12)', async (t) => {
  for (const by of ['agent', 'pane']) {
    const r = await closeRig(t, {
      setup: (x) => { x.write(`${REL}/05-VERIFICATION.md`, gapsAndHuman); x.commit('docs: v'); },
      script: { uatResult: { path: `${REL}/05-UAT.md`, text: uatFile([[1, 'the dashboard looks right', 'pass']]) } },
      turbo: { 'uat plan': json({ items: [{ test: 1 }] }), 'uat owner-request': json({ needsOwner: false, sign: [] }) },
    });
    setStep(r.ctx.state, 'verify', acceptedBy(by, gapsAndHuman));
    assert.equal(await runStep(r.ctx, 'uat'), 'done', by);
    assert.ok(r.git('log', '--format=%s').split(/\r?\n/).includes('test(05): persist human verification items as UAT'), by);
    assert.ok(r.turbo.args().some((a) => a.join(' ') === 'uat plan 5'), by);
    const uat = r.f.calls().filter((c) => c.argv[c.argv.indexOf('--agent') + 1] === 'turbo-uat');
    assert.equal(uat.length, 1, by);
    // the accepted goals still go to the owner's request file
    assert.match(fs.readFileSync(path.join(runDir(r.root), 'p5-owner.md'), 'utf8'), new RegExp(`- \\[ \\] ${GAP}`), by);
  }
});

// #37 (reported on 0.11.10): verify read human_needed, then a later step (the security audit's fixer) changed code the
// report covers, and GSD read the report as stale when the UAT step started. Nothing there handled it: no UAT file was
// seeded, and turbo-run uat defer --rulings failed with «no UAT file», which failed the build. statuses: what gsd-tools'
// verification status answers first, in turn (then the report on disk, as the rig's gsd-tools reads it); reports: what
// the verifier writes, in turn. turbo-run uat plan and uat defer answer as the CLI does when no UAT file is on disk.
const UAT_REL = `${REL}/05-UAT.md`;
const NO_UAT = { code: 1, out: 'no UAT file in 05-demo (GSD writes it when verification is human_needed)' };
const humanReport = (words) => ['---', 'phase: 05-demo', `verified: ${words}`, 'status: human_needed', 'human_verification:', '  - test: "the greeting shows"', '    expected: "it reads hello"', '---', '', '# Verification', ''].join('\n');
// statuses: what gsd-tools answers in turn (null: what the report on disk says)
async function uatStart(t, { statuses = ['stale'], report = humanReport('first run'), reports = [], rounds = 0, uat = null } = {}) {
  const h = { statuses: [...statuses] };
  const gsd = (args, { json = true } = {}) => {
    const told = args[0] === 'verification' ? h.statuses.shift() : null;
    if (told) return { status: told };
    const core = gsdCoreDir(h.root);
    return json ? runGsdJson(core, args, { cwd: h.root }) : gsdText(core, h.root, args);
  };
  const onDisk = () => fs.existsSync(path.join(h.root, ...UAT_REL.split('/')));
  const r = await closeRig(t, {
    deps: { gsd, lint: lintOk },
    script: { verifications: reports.map((text) => ({ path: `${REL}/05-VERIFICATION.md`, text })), plans: GAP_PLAN, uatResult: { path: UAT_REL, text: uatFile([[1, 'the greeting shows', 'pass']]) } },
    setup: (x) => {
      h.root = x.root;
      x.write(`${REL}/05-VERIFICATION.md`, report);
      if (uat) x.write(UAT_REL, uat);
      x.commit('docs(phase-5): verification');
    },
    turbo: {
      'uat plan': () => (onDisk() ? json({ items: [{ test: 1 }] }) : NO_UAT),
      'uat defer': () => (onDisk() ? null : NO_UAT),
      'uat owner-request': json({ needsOwner: false, sign: [] }),
    },
  });
  r.ctx.state.gapRounds = rounds;
  r.ctx.save();
  return r;
}
const agentsOf = (f) => f.calls().map((c) => c.argv[c.argv.indexOf('--agent') + 1]);
// the step failed before UAT, in words that name the status, never at turbo-run uat defer
const failsBeforeUat = (status) => (err) => {
  assert.match(err.message, new RegExp(`^verification ${status} before UAT: `));
  assert.doesNotMatch(err.message, /no UAT file/);
  return true;
};

test('uat: a report read as stale when the step starts is verified again first; human_needed seeds the UAT file from its items and the step completes (#37)', async (t) => {
  const r = await uatStart(t, { reports: [humanReport('again')] });
  assert.equal(await runStep(r.ctx, 'uat'), 'done');
  // the verifier exactly once more, before UAT
  assert.deepEqual(agentsOf(r.f), ['gsd-verifier', 'turbo-uat']);
  assert.ok(r.git('log', '--format=%s').split(/\r?\n/).includes('test(05): persist human verification items as UAT'));
  assert.ok(r.turbo.args().some((a) => a.join(' ') === 'uat defer 5 --rulings'));
  assert.match(fs.readFileSync(reportIn(r.root), 'utf8'), /^status: passed$/m, 'GSD\'s UAT predicate passed the report after UAT');
});

test('uat: a stale report the verifier writes passed again ends the step as a passed report does (#37)', async (t) => {
  const r = await uatStart(t, { reports: [verification('passed')] });
  assert.equal(await runStep(r.ctx, 'uat'), 'skipped');
  assert.equal(r.ctx.state.steps.uat.why, 'verification passed: nothing to check by hand');
  assert.deepEqual(r.turbo.calls, []);
  assert.deepEqual(agentsOf(r.f), ['gsd-verifier']);
});

test('uat: a stale report the verifier writes with a goal not met that nobody accepted opens the verify door before UAT, with the answers it has at the end of the step (#37)', async (t) => {
  // gap_rounds left: a gap round from the report
  const a = await uatStart(t, { reports: [gapsAndHuman] });
  assert.equal(await runStep(a.ctx, 'uat'), 'gap');
  assert.equal(a.ctx.state.gapRounds, 1);
  assert.ok(slicersOf(a.f)[0].stdin.includes(`${REL}/05-VERIFICATION.md`));
  assert.deepEqual(a.turbo.calls, []);
  // past gap_rounds: the verify card; the owner's own Go on accepts the goal and the step goes on to the report's item
  // to check by hand (#12)
  for (const [option, by, out] of [[1, 'pane', 'gap'], [2, 'pane', 'done'], [2, 'agent', 'stopped']]) {
    const r = await uatStart(t, { reports: [gapsAndHuman], rounds: 1 });
    const seen = answerBy(t, r.root, option, by);
    assert.equal(await runStep(r.ctx, 'uat'), out, `${option} ${by}`);
    assert.match(seen[0].question, /still finds gaps after the extra rounds/);
    assert.equal(agentsOf(r.f).filter((x) => x === 'turbo-uat').length, out === 'done' ? 1 : 0, `${option} ${by}`);
    if (out === 'gap') assert.equal(r.ctx.state.gapRounds, 2);
    if (out === 'done') {
      assert.deepEqual([r.ctx.state.steps.verify.accepted, r.ctx.state.steps.verify.acceptedBy], [seen[0].id, 'pane']);
      assert.ok(r.git('log', '--format=%s').split(/\r?\n/).includes('test(05): persist human verification items as UAT'));
    }
    if (out === 'stopped') assert.match(readLaneStatus(r.root, '5').reason, /^phase 5 build stopped at step uat: GSD refuses to complete the phase/);
  }
  // a relaunch while that card waits answers it; the owner's Go on goes on to UAT, never ends the step without it
  const w = await uatStart(t, { reports: [gapsAndHuman], rounds: 1 });
  w.ctx.deps.checkpoint = (n) => {
    if (n.startsWith('owner:')) writeOwnerStop(w.ctx.control);
  };
  assert.equal(await runStep(w.ctx, 'uat'), 'paused');
  w.ctx.release();
  const again = await openBuild(w.root, '5', { resume: true, deps: { ...w.ctx.deps, checkpoint: () => {} } });
  t.after(() => again.release());
  answerBy(t, w.root, 2, 'pane');
  assert.equal(await runStep(again, 'uat'), 'done');
  assert.equal(readQuestions(w.root, '5').length, 1, 'no card asked again');
  assert.deepEqual(agentsOf(w.f), ['gsd-verifier', 'turbo-uat']);
});

test('uat: a report still stale after the verifier ran again fails the step before UAT, naming the status (#37)', async (t) => {
  const r = await uatStart(t, { statuses: ['stale', 'stale'], reports: [humanReport('again')] });
  await assert.rejects(runStep(r.ctx, 'uat'), failsBeforeUat('stale'));
  assert.deepEqual(agentsOf(r.f), ['gsd-verifier']);
  assert.deepEqual(r.turbo.calls, []);
});

test('uat: with no UAT file, a status the step cannot run UAT on fails before UAT in plain words; a goal not met opens the door (#37)', async (t) => {
  // statuses gsd-tools answers besides the verifier's own three, still there after the verifier ran again (v0.13.2: it
  // runs for any of them, twice for a report it wrote that GSD cannot read; before, every resume failed on the same report)
  for (const [status, runs] of [['missing', 1], ['unparseable', 2], ['phase_dir_not_found', 0]]) {
    const r = await uatStart(t, { statuses: Array(runs + 1).fill(status), reports: Array(runs).fill(humanReport('again')) });
    await assert.rejects(runStep(r.ctx, 'uat'), failsBeforeUat(status));
    assert.deepEqual([r.turbo.calls, agentsOf(r.f)], [[], Array(runs).fill('gsd-verifier')], status);
  }
  const back = await uatStart(t, { statuses: ['unparseable'], reports: [humanReport('again')] });
  assert.equal(await runStep(back.ctx, 'uat'), 'done');
  assert.deepEqual(agentsOf(back.f), ['gsd-verifier', 'turbo-uat']);
  const m = await uatStart(t, { reports: ['---\nphase: 05-demo\n---\n\n# Verification\n'] });
  await assert.rejects(runStep(m.ctx, 'uat'), failsBeforeUat('missing'));
  // human_needed whose report lists no item to check by hand
  const h = await uatStart(t, { statuses: [], report: verification('human_needed') });
  await assert.rejects(runStep(h.ctx, 'uat'), failsBeforeUat('human_needed'));
  assert.deepEqual(h.turbo.calls, []);
  // a goal not met that nobody accepted, read at once: the same door (a gap round here)
  const g = await uatStart(t, { statuses: [], report: gapsAndHuman });
  assert.equal(await runStep(g.ctx, 'uat'), 'gap');
  assert.deepEqual(g.turbo.calls, []);
});

// v0.13.2: only a missing UAT file was written from the report. With one there (the first round's rows, all closed), a
// check by hand a later verification added was in no row and on no card, GSD's predicate passed the old rows, and turbo
// set the report to passed: the phase closed on a check nobody made.
const humanWith = (...tests) => ['---', 'phase: 05-demo', 'status: human_needed', 'human_verification:', ...tests.flatMap((x) => [`  - test: "${x}"`, '    expected: "it works"']), '---', '', '# Verification', ''].join('\n');
const pendingRows = (file) => parseUat(fs.readFileSync(file, 'utf8')).tests.filter((x) => x.result === 'pending');
const uatByRows = (h) => ({
  'uat plan': () => json({ items: pendingRows(path.join(h.root, ...UAT_REL.split('/'))).map((x) => ({ test: x.number })) }),
  'uat owner-request': json({ needsOwner: false, sign: [] }),
});
test('uat: a check by hand a later verification adds becomes a pending row and is made; the report never passes without it (v0.13.2)', async (t) => {
  // the report at the start of the step has an item the UAT file lacks
  const h = {};
  const made = uatFile([[1, 'the greeting shows', 'pass'], [2, 'the farewell shows', 'pass']]);
  const a = await closeRig(t, {
    script: { uatResult: { path: UAT_REL, text: made } }, turbo: uatByRows(h),
    setup: (x) => {
      h.root = x.root;
      x.write(`${REL}/05-VERIFICATION.md`, humanWith('The greeting  shows.', 'the farewell shows'));
      x.write(UAT_REL, uatFile([[1, 'the greeting shows', 'pass']]));
      x.commit('docs: v and uat');
    },
  });
  assert.equal(await runStep(a.ctx, 'uat'), 'done');
  assert.deepEqual(agentsOf(a.f), ['turbo-uat']);
  const added = a.git('log', '-1', '--format=%H', '--grep=new human verification items as pending UAT rows');
  assert.deepEqual(parseUat(a.git('show', `${added}:${UAT_REL}`)).tests.map((x) => [x.number, x.name, x.result]), [[1, 'the greeting shows', 'pass'], [2, 'the farewell shows', 'pending']]);
  assert.match(fs.readFileSync(reportIn(a.root), 'utf8'), /^status: passed$/m);

  // the verifier that runs again after UAT adds one: the step goes round once more before it ends
  const b = await uatStart(t, { statuses: ['stale', 'stale'], report: humanWith('the greeting shows'), reports: [humanWith('the greeting shows', 'the farewell shows')], uat: uatFile([[1, 'the greeting shows', '[pending]']]) });
  const rows = b.a;
  rows.set({ uatResult: { path: UAT_REL, text: uatFile([[1, 'the greeting shows', 'pass']]) } });
  b.ctx.deps.log = (l) => {
    b.lines.push(l);
    if (l.includes('added, to be checked')) rows.set({ uatResult: { path: UAT_REL, text: made } });
  };
  assert.equal(await runStep(b.ctx, 'uat'), 'done', b.lines.join('\n'));
  assert.deepEqual(agentsOf(b.f), ['turbo-uat', 'gsd-verifier', 'turbo-uat']);
  // the verifier is told to keep the words of the rows it means
  assert.ok(b.f.calls()[1].stdin.includes(`${UAT_REL} holds the checks by hand of this phase so far`));

  // one that words its checks anew each time ends in a stop, never in an endless round
  const c = await uatStart(t, { statuses: ['stale', 'stale', null, 'stale', null, 'stale', null], report: humanWith('the greeting shows'), reports: ['one', 'two', 'three', 'four'].map((x) => humanWith(`check ${x}`)), uat: uatFile([[1, 'the greeting shows', 'pass']]) });
  await assert.rejects(runStep(c.ctx, 'uat'), /the verifier asks for new checks by hand each time/);
  assert.equal(agentsOf(c.f).filter((x) => x === 'gsd-verifier').length, 3);
});

test('humanChecks: every entry of human_verification is a check, whatever its form (v0.13.2)', () => {
  const fm = (...l) => ['---', 'status: human_needed', 'human_verification:', ...l, 'score: 3/3', '---', '', '- test: not in the frontmatter', ''].join('\n');
  assert.deepEqual(humanChecks(fm('  - test: "say \\"hi\\""', '    expected: \'it greets\'', '    why_human: "taste"', '  - test: plain: with a colon')), [{ test: 'say "hi"', expected: 'it greets' }, { test: 'plain: with a colon', expected: '' }]);
  assert.deepEqual(humanChecks(fm('- test: at the first column', '  expected: read')), [{ test: 'at the first column', expected: 'read' }]);
  assert.deepEqual(humanChecks(fm('  - test: >-', '      the page', '      shows it', '    expected: |', '      yes')), [{ test: 'the page shows it', expected: 'yes' }]);
  assert.deepEqual(humanChecks(fm('  - "look at the page"', '  - name: the sound', '    expected: plays')), [{ test: 'look at the page', expected: '' }, { test: 'the sound', expected: 'plays' }]);
  assert.deepEqual(humanChecks('---\nstatus: human_needed\n---\n'), []);
});

test('humanChecks: what no test exercises (behavior_unverified_items) is a check by hand too; a report that reads human_needed lists it under human_verification itself (#65)', () => {
  const unverified = ['behavior_unverified: 2', 'behavior_unverified_items:', '  - truth: "a save is never lost"', '    test: "close the window while a save runs"', '    expected: "the file is whole"', '    why_human: "no test exercises it"', '  - truth: "two saves queue up"'];
  const human = ['human_verification:', '  - test: "Close the window, while a save runs."', '    expected: "whole"', '  - test: "look at the page"', '    expected: "it reads well"'];
  const report = (status, ...l) => ['---', `status: ${status}`, ...l, 'score: 1/2', '---', ''].join('\n');
  const own = [{ test: 'close the window while a save runs', expected: 'the file is whole' }, { test: 'two saves queue up', expected: '' }];
  const asked = [{ test: 'Close the window, while a save runs.', expected: 'whole' }, { test: 'look at the page', expected: 'it reads well' }];
  // the only list, in a report with gaps or without
  assert.deepEqual(humanChecks(report('gaps_found', ...unverified)), own);
  assert.deepEqual(humanChecks(report('human_needed', ...unverified)), own);
  assert.deepEqual(humanChecks(report('human_needed', ...unverified, 'human_verification: []')), own);
  // both lists: with gaps, each check once, whatever its case and punctuation; without, GSD's own full list
  for (const lists of [[...unverified, ...human], [...human, ...unverified]]) {
    assert.deepEqual(humanChecks(report('gaps_found', ...lists)), [...asked, own[1]]);
    assert.deepEqual(humanChecks(report('human_needed', ...lists)), asked);
  }
  assert.deepEqual(humanChecks(report('gaps_found', 'behavior_unverified: 0', 'behavior_unverified_items: []')), []);
});

test('uat: a stale report with a UAT file already written goes to UAT first, as before; the verifier runs again after it (#37)', async (t) => {
  // (the UAT's own writes leave the report stale: a relaunch in the middle of the UAT reads it so)
  const r = await uatStart(t, { statuses: ['stale', 'stale'], reports: [verification('passed')], uat: uatFile([[1, 'the greeting shows', '[pending]']]) });
  assert.equal(await runStep(r.ctx, 'uat'), 'done');
  assert.deepEqual(agentsOf(r.f), ['turbo-uat', 'gsd-verifier']);
});

test('uat: a build that failed on a stale report at the start of the step goes through when it is resumed (#37)', async (t) => {
  const r = await uatStart(t, { reports: [humanReport('again')] });
  // as the failed run left it: step uat running, the lane failed on turbo-run uat defer
  for (const s of BUILD_STEPS.slice(0, BUILD_STEPS.indexOf('uat'))) setStep(r.ctx.state, s, { state: 'done' });
  setStep(r.ctx.state, 'uat', { state: 'running' });
  r.ctx.state.step = 'uat';
  r.ctx.save();
  writeLaneStatus(r.root, '5', 'failed', { reason: `turbo-run uat defer 5 --rulings: ${NO_UAT.out}`, at: new Date().toISOString() });
  r.ctx.release();
  // turbo-run build 5 --resume; the owner's stop once the UAT step ends keeps the run to that step
  const checkpoint = (n) => {
    if (n === 'step:uat') writeOwnerStop(r.ctx.control);
  };
  const out = await runBuild({ root: r.root, phase: '5', resume: true, deps: { ...r.ctx.deps, checkpoint } });
  assert.deepEqual([out.outcome, out.step], ['paused', 'tests'], out.why);
  assert.deepEqual(agentsOf(r.f), ['gsd-verifier', 'turbo-uat']);
});

// review of 0.11.7: gaps the owner accepted as they are on a gap round's card (GSD's overrides, state.gapOverrides) were
// named «accepted by the owner's assistant, not by the owner» when the assistant answered the verify card, and the owner's
// request file said they wait for a step outside the code. Who accepted a gap comes from its override's own record.
test('uat skip and the owner\'s request file: gaps the owner accepted as they are on a gap round\'s card are named so, whoever answered the verify card (review of 0.11.7)', async (t) => {
  const SECOND = 'the keys are rotated';
  const report = (...truths) => ['---', 'phase: 05-demo', 'status: gaps_found', 'score: 0/2', 'gaps:', ...truths.flatMap((x) => [`  - truth: "${x}"`, '    status: failed']), '---', '', '# Verification', ''].join('\n');
  const own = { truth: GAP, card: 'ask-1', by: 'telegram', at: '2026-12-04T10:00:00.000Z' };
  const skip = async (lang, text) => {
    const r = await closeRig(t, { config: { lang }, setup: (x) => { x.write(`${REL}/05-VERIFICATION.md`, text); x.commit('docs: v'); } });
    setStep(r.ctx.state, 'verify', { ...acceptedBy('agent', text), acceptedGaps: null });
    r.ctx.state.gapOverrides = [own];
    r.ctx.save();
    assert.equal(await runStep(r.ctx, 'uat'), 'skipped');
    return { why: r.ctx.state.steps.uat.why, file: fs.readFileSync(path.join(runDir(r.root), 'p5-owner.md'), 'utf8') };
  };
  const en = await skip('en', report(GAP));
  assert.equal(en.why, `verification gaps accepted as they are by the owner on a gap round's card (ask-1), which GSD's report lists until a verification run applies the overrides (1 goal(s) stay open in ${REL}/05-VERIFICATION.md): nothing to check by hand`);
  assert.equal(en.file, `# Phase 5: goals accepted as open\n\n1 goal(s) in ${REL}/05-VERIFICATION.md were accepted as they are by the owner on a gap round's card (ask-1) and written there as GSD's overrides; GSD's report still lists them until a verification run applies the overrides:\n- ${GAP}\n`);
  const ru = await skip('ru', report(GAP));
  assert.equal(ru.file, `# Фаза 5: цели, принятые открытыми\n\nВ ${REL}/05-VERIFICATION.md владелец сам принял как есть на карточке круга доработки (ask-1) целей: 1; они записаны там как переопределения GSD, но отчёт GSD перечисляет их, пока проверка не применит переопределения:\n- ${GAP}\n`);
  // one gap the owner accepted as it is, one only the assistant's Go on accepted: each named by who accepted it
  const mixed = await skip('en', report(GAP, SECOND));
  assert.equal(mixed.why, `verification gaps accepted: 1 by the owner's assistant, not by the owner; 1 as they are by the owner on a gap round's card (ask-1), which GSD's report lists until a verification run applies the overrides (2 goal(s) stay open in ${REL}/05-VERIFICATION.md): nothing to check by hand`);
  assert.equal(mixed.file, `# Phase 5: goals accepted as open\n\nThe verification gaps were accepted by the owner's assistant, not by the owner: 1 goal(s) stay open in ${REL}/05-VERIFICATION.md. They wait for a step outside the code (a deploy, a check on the running system); tick them off yourself when done:\n- [ ] ${SECOND}\n\n1 goal(s) in ${REL}/05-VERIFICATION.md were accepted as they are by the owner on a gap round's card (ask-1) and written there as GSD's overrides; GSD's report still lists them until a verification run applies the overrides:\n- ${GAP}\n`);
});

// The close of a slot whose verify step was accepted (record) and whose report lists the gap; gsd-tools reads the status
// of the report on disk (gaps_found). reports: what the verifier writes when it runs again (v0.11.9: after the owner's
// own acceptance), in turn.
// holder.stale: status reads that say stale (a relaunch whose merge made the report stale); holder.before(args): called
// first on every gsd-tools call (a run that ends at a chosen call throws there).
async function unsignedClose(t, { by, rounds = 0, script = {}, reports = [], turbo = {} }) {
  const holder = { stale: 0 };
  const gsd = (args) => {
    holder.before?.(args);
    if (args[0] === 'init') return { phase_name: 'Demo Feature', padded_phase: '05' };
    if (args[0] === 'verification') return { status: holder.stale-- > 0 ? 'stale' : statusIn(holder.p.slot) };
    if (args[0] === 'phase' && args[1] === 'uat-passed') return uatPredicate(holder.p.slot);
    if (args[1] === 'frontmatter.set') setPassed(holder.p.slot);
    if (args[0] === 'commit' && holder.p.inSlot('status', '--porcelain')) {
      holder.p.commitSlot(String(args[1]));
      return '{"committed":true}';
    }
    return '{"committed":false,"reason":"nothing_to_commit"}';
  };
  // (the gap round's plans: the slice check is not what this test is about)
  const a = await slotRig(t, { gsd, turbo, script: { ...script, verifications: reports.map((text) => ({ path: `${REL}/05-VERIFICATION.md`, text })) }, deps: { lint: lintOk } });
  holder.p = a.p;
  a.p.writeSlot(`${REL}/05-VERIFICATION.md`, gapsAndHuman);
  a.p.commitSlot('docs(phase-5): verification');
  for (const s of BUILD_STEPS.slice(0, -1)) setStep(a.ctx.state, s, { state: 'done' });
  setStep(a.ctx.state, 'verify', acceptedBy(by, gapsAndHuman));
  a.ctx.state.step = 'close';
  a.ctx.state.gapRounds = rounds;
  a.ctx.save();
  return { ...a, holder };
}
// The run ends (throws) at the first status read after the verifier's report was committed: after the verifier ran
// again, before its result was recorded.
const endAfterVerifier = (holder) => {
  let armed = false;
  holder.before = (args) => {
    if (args[0] === 'commit' && args[1] === 'docs(phase-5): verification') armed = true;
    else if (armed && args[0] === 'verification') {
      holder.before = null;
      throw new Error('the run ended here');
    }
  };
};
const answerBy =(t, root, option, by, seen = []) => {
  every(t, () => {
    const q = readQuestions(root, '5').find((x) => x.state === 'open');
    if (!q) return false;
    seen.push(q);
    answerQuestion({ root, phase: '5', id: q.id, option, by, laneRunning: true });
    return true;
  });
  return seen;
};

test('close: gaps the owner\'s assistant accepted never report ready: a gap round while gap_rounds allows (#12)', async (t) => {
  const gapPlan = compactPlan({ id: '05-02', files: ['src/c.js'], extra: ['gap_closure: true'] });
  const a = await unsignedClose(t, { by: 'agent', script: { plans: { [`${REL}/05-02-PLAN.md`]: gapPlan } } });
  assert.equal(await runStep(a.ctx, 'close'), 'gap');
  assert.notEqual(readLaneStatus(a.p.root, '5')?.status, 'ready');
  assert.equal(a.ctx.state.gapRounds, 1);
  assert.equal(a.ctx.state.step, 'build');
  assert.equal(a.ctx.state.steps.close, undefined, 'the next close runs afresh, not the gap round again');
  const slicer = a.r.f.calls().find((c) => c.stdin.startsWith('You are the slicer'));
  assert.ok(slicer.stdin.includes(`${REL}/05-VERIFICATION.md`));
  assert.ok(a.p.inSlot('log', '--format=%s').split(/\r?\n/).includes('docs(phase-5): gap slices (round 1)'));
  assert.match(fs.readFileSync(path.join(logsDir(a.p.slot), 'supervisor.log'), 'utf8'), /the verification gaps were accepted by the owner's assistant, not by the owner: that signs nothing/);
});

test('close: past gap_rounds the owner gets a card that GSD will refuse; only the owner\'s own Go on goes on (#12)', async (t) => {
  // the assistant's Go on on the card again: the phase stops for the owner
  const a = await unsignedClose(t, { by: 'agent', rounds: 1 });
  const seen = answerBy(t, a.p.slot, 2, 'agent');
  assert.equal(await runStep(a.ctx, 'close'), 'stopped');
  const q = seen[0];
  assert.equal(q.question, 'Phase 5: GSD will refuse to complete this phase: its verification still lists goals not met, and only you can accept them. What should the build do?');
  assert.match(q.context, /^Your assistant answered Go on to them, which is not your acceptance: GSD completes a phase only when its verification has passed\. Not met: the parity notes are written\. Goals not met: 1\./);
  assert.deepEqual(q.options.map((o) => o.label), ['Try again', 'Go on', 'Stop here']);
  assert.ok(q.details.includes(`failed: ${GAP}`), q.details.join(' | '));
  const st = readLaneStatus(a.p.root, '5');
  assert.equal(st.status, 'failed');
  assert.match(st.reason, /^phase 5 build stopped at step close: GSD refuses to complete the phase while its verification lists goals not met, and only the owner's own Go on accepts them \(this one came by the owner's assistant, not by the owner\)$/);

  // the owner's own Go on: their acceptance, as at the verify card; v0.11.9: written into the report as GSD's override,
  // and the verifier run once more applies it (passed): the lane is ready
  const b = await unsignedClose(t, { by: 'agent', rounds: 1, reports: [verification('passed')] });
  answerBy(t, b.p.slot, 2, 'pane');
  assert.equal(await runStep(b.ctx, 'close'), 'done');
  assert.equal(readLaneStatus(b.p.root, '5').status, 'ready');
  assert.equal(b.ctx.state.steps.verify.acceptedBy, 'pane');
  assert.ok(b.p.inSlot('log', '--format=%s').split(/\r?\n/).includes('docs(phase-5): the owner accepts 1 verification gap as it is (ask-1)'));
  assert.equal(sessionsOf(b.r.f, 'gsd-verifier'), 1);

  // Try again: one more gap round
  const c = await unsignedClose(t, { by: 'agent', rounds: 1, script: { plans: { [`${REL}/05-02-PLAN.md`]: compactPlan({ id: '05-02', files: ['src/c.js'], extra: ['gap_closure: true'] }) } } });
  answerBy(t, c.p.slot, 1, 'agent');
  assert.equal(await runStep(c.ctx, 'close'), 'gap');
  assert.equal(c.ctx.state.gapRounds, 2);

  // the owner's Go on at the verify card (v0.11.9: once the verifier run again applies it), and one an older turbo
  // recorded without its channel (as before: no override, no verifier run): ready, with no card
  for (const by of ['session', null]) {
    const d = await unsignedClose(t, { by, rounds: 1, reports: [verification('passed')] });
    assert.equal(await runStep(d.ctx, 'close'), 'done', String(by));
    assert.equal(readLaneStatus(d.p.root, '5').status, 'ready', String(by));
    assert.deepEqual(readQuestions(d.p.slot, '5'), [], String(by));
    assert.equal(sessionsOf(d.r.f, 'gsd-verifier'), by ? 1 : 0, String(by));
  }
});

// review of 0.11.7: the owner accepted the gap as it is on a gap round's card (state.gapOverrides), the report still says
// gaps_found, and the assistant answered Go on at the verify card. A slot never reports ready on that: the supervisor's
// merge would run GSD's phase.complete, which reads the status alone and refuses. A gap round, else the owner's card.
test('close in a slot: gaps the owner accepted on a gap round\'s card, still gaps_found, after the assistant\'s Go on: never ready without a gap round or the owner\'s card (review of 0.11.7)', async (t) => {
  const own = { truth: GAP, card: 'ask-1', by: 'telegram', at: '2026-12-04T10:00:00.000Z' };
  const gapPlan = compactPlan({ id: '05-02', files: ['src/c.js'], extra: ['gap_closure: true'] });
  const a = await unsignedClose(t, { by: 'agent', script: { plans: { [`${REL}/05-02-PLAN.md`]: gapPlan } } });
  a.ctx.state.gapOverrides = [own];
  a.ctx.save();
  assert.equal(await runStep(a.ctx, 'close'), 'gap');
  assert.notEqual(readLaneStatus(a.p.root, '5')?.status, 'ready');
  assert.equal(a.ctx.state.gapRounds, 1);

  const b = await unsignedClose(t, { by: 'agent', rounds: 1 });
  b.ctx.state.gapOverrides = [own];
  b.ctx.save();
  const seen = answerBy(t, b.p.slot, 3, 'pane');
  assert.equal(await runStep(b.ctx, 'close'), 'stopped');
  assert.match(seen[0].question, /GSD will refuse to complete this phase/);
  assert.notEqual(readLaneStatus(b.p.root, '5')?.status, 'ready');
});

test('close in a checkout: gaps the owner\'s assistant accepted never reach phase.complete (#12)', async (t) => {
  const r = await closeRig(t, { setup: (x) => { x.write(`${REL}/05-VERIFICATION.md`, gapsAndHuman); x.commit('docs: v'); } });
  setStep(r.ctx.state, 'verify', acceptedBy('agent', gapsAndHuman));
  r.ctx.state.gapRounds = 1;
  r.ctx.save();
  const seen = answerNext(t, r.root, '5', 3);
  assert.equal(await runStep(r.ctx, 'close'), 'stopped');
  assert.match(seen[0].question, /GSD will refuse to complete this phase/);
  assert.equal(r.gsdCalls.some((a) => a[1] === 'phase.complete'), false);
  assert.doesNotMatch(fs.readFileSync(path.join(r.root, '.planning', 'ROADMAP.md'), 'utf8'), /^- \[x\] \*\*Phase 5/m);

  // a truth that names a file (the plain-words check refuses it in the context): the card goes with the rest of its
  // explanation, the truth in its details; in the owner's language
  const named = gapsAndHuman.replace(GAP, 'docs/notes/parity.md is written');
  const ru = await closeRig(t, { config: { lang: 'ru' }, setup: (x) => { x.write(`${REL}/05-VERIFICATION.md`, named); x.commit('docs: v'); } });
  setStep(ru.ctx.state, 'verify', acceptedBy('agent', named));
  ru.ctx.state.gapRounds = 1;
  ru.ctx.save();
  const asked = answerNext(t, ru.root, '5', 3);
  assert.equal(await runStep(ru.ctx, 'close'), 'stopped');
  assert.equal(asked[0].question, 'Фаза 5: GSD откажется завершить эту фазу: в её проверке остались невыполненные цели, и принять их можете только вы. Что делать сборке?');
  assert.match(asked[0].context, /^Ваш помощник ответил на них «Дальше», но это не ваше согласие: GSD завершает фазу, только когда её проверка пройдена\. Невыполненных целей: 1\./);
  assert.doesNotMatch(asked[0].context, /Не выполнено:/);
  assert.ok(asked[0].details.includes('failed: docs/notes/parity.md is written'), asked[0].details.join(' | '));
  assert.match(fs.readFileSync(path.join(logsDir(ru.root), 'supervisor.log'), 'utf8'), /the halt card's explanation was refused \(.*\); asked with less of it/);
});

// v0.11.9 (0.11.8's known limitation): the owner's own Go on to gaps GSD's report still lists did not complete the
// phase, since GSD's phase.complete reads the report's status alone. In a checkout it refused and the relaunched build
// halted for no progress; in a slot the lane was merged and the completion refused after the merge. The acceptance is now
// written into the report as GSD's overrides and the verifier runs once more, which applies them.
const ACCEPTS = 'docs(phase-5): the owner accepts 1 verification gap as it is (ask-1)';
const UNHONOURED = 'GSD\'s verification still has not passed after your acceptance of its open goals, and GSD would refuse to complete this phase';
// A checkout whose verify step the owner accepted (the pane) on `report`; GSD's phase.complete as strict as GSD's.
// reports: what the verifier writes when it runs again; stale: gsd-tools calls the report stale at the close's first look.
// die: the run ends once the verifier ran again, at the commit of its report ('commit': the report left uncommitted) or at
// the status read after it ('read')
async function ownCheckout(t, { reports, report = gapsAndHuman, stale = false, die = null, script = {}, turbo = {} }) {
  const h = {};
  const called = [];
  let reads = 0;
  let armed = false;
  const gsd = (args, { json = true } = {}) => {
    called.push(args.join(' '));
    if (die && args[0] === 'commit' && args[1] === 'docs(phase-5): verification') {
      if (die === 'commit') {
        die = null;
        throw new Error('the run ended here');
      }
      armed = true;
    } else if (armed && args[0] === 'verification') {
      armed = false;
      die = null;
      throw new Error('the run ended here');
    }
    if (stale && args[0] === 'verification' && !reads++) return { status: 'stale' };
    const core = gsdCoreDir(h.root);
    return json ? runGsdJson(core, args, { cwd: h.root }) : gsdText(core, h.root, args);
  };
  const r = await closeRig(t, {
    deps: { gsd },
    script: { ...script, verifications: reports.map((text) => ({ path: `${REL}/05-VERIFICATION.md`, text })) },
    turbo,
    setup: (x) => {
      h.root = x.root;
      setStrictComplete(gsdCoreDir(x.root));
      x.write(`${REL}/05-VERIFICATION.md`, report);
      x.commit('docs: v');
    },
  });
  setStep(r.ctx.state, 'verify', acceptedBy('pane', report));
  r.ctx.state.gapRounds = 1;
  r.ctx.save();
  return { r, completes: () => called.filter((c) => c.startsWith('query phase.complete')).length };
}
const ticked = (root) => /^- \[x\] \*\*Phase 5/m.test(fs.readFileSync(path.join(root, '.planning', 'ROADMAP.md'), 'utf8'));

test('close in a checkout: the owner\'s own Go on is written into the report as GSD\'s override and the verifier runs once more; passed completes the phase, else one card with no Go on and never phase.complete (v0.11.9)', async (t) => {
  for (const stale of [false, true]) {
    const ok = await ownCheckout(t, { reports: [verification('passed')], stale });
    assert.equal(await runStep(ok.r.ctx, 'close'), 'done', `stale ${stale}`);
    assert.ok(ticked(ok.r.root));
    assert.equal(readLaneStatus(ok.r.root, '5').status, 'done');
    const sha = ok.r.git('log', '-1', '--format=%H', '--fixed-strings', `--grep=${ACCEPTS}`).trim();
    assert.ok(sha, ok.r.git('log', '--format=%s'));
    assert.match(ok.r.git('show', `${sha}:${REL}/05-VERIFICATION.md`), new RegExp(`\\noverrides:\\n  - must_have: "${GAP}"\\n    reason: "accepted as it is by the owner's Go on at ask-1"\\n    accepted_by: "owner \\(pane, ask-1\\)"\\n    accepted_at: "[^"]+"\\n---\\n`));
    assert.deepEqual([sessionsOf(ok.r.f, 'gsd-verifier'), ok.completes(), readQuestions(ok.r.root, '5').length], [1, 1, 0], `stale ${stale}`);
  }

  // the verifier does not apply it: one card, Try again or Stop here; Stop here leaves the phase uncompleted
  const no = await ownCheckout(t, { reports: [gapsAndHuman] });
  const seen = answerNext(t, no.r.root, '5', 2);
  assert.equal(await runStep(no.r.ctx, 'close'), 'stopped');
  const [q] = seen;
  assert.equal(q.question, `Phase 5: ${UNHONOURED}. What should the build do?`);
  assert.deepEqual(q.options.map((o) => o.label), ['Try again', 'Stop here']);
  assert.equal(q.context, 'Your acceptance was written into its report as GSD\'s overrides and the check ran once more, but it has still not passed. Goals not met: 1. Extra rounds of work so far: 1. Try again runs one more round of work on them; Stop here leaves the phase waiting for you.');
  assert.ok(q.details.includes(`failed: ${GAP}`), q.details.join(' | '));
  assert.deepEqual([no.completes(), ticked(no.r.root)], [0, false]);
  assert.equal(readLaneStatus(no.r.root, '5').reason, `phase 5 build stopped at step close: ${UNHONOURED}`);
  // the same card in the owner's language passes the questions module's check
  const ru = haltQuestion('verify', { phase: '5', lang: 'ru', facts: { variant: 'unhonoured', written: true, gaps: [{ status: 'failed', truth: GAP }], rounds: 1 } });
  assert.deepEqual(ru.options.map((o) => o.label), ['Ещё раз', 'Остановить']);
  assert.doesNotThrow(() => askOwner(no.r.root, '5', ru, { lang: 'ru', keepRunning: true }));
  // review of 0.11.9: asked without its explanation (askHalt's last resort) it still offers no Go on
  assert.deepEqual(haltQuestion('verify', { phase: '5', lang: 'en', facts: null, goOn: false }).options.map((o) => o.label), ['Try again', 'Stop here']);

  // a report whose gaps cannot be read (no gaps list): nothing to write, no verifier run, the card at once
  const bare = await ownCheckout(t, { reports: [], report: verification('gaps_found') });
  const asked = answerNext(t, bare.r.root, '5', 2);
  assert.equal(await runStep(bare.r.ctx, 'close'), 'stopped');
  assert.match(asked[0].context, /^Your acceptance could not be applied to its report as it is now\. /);
  assert.deepEqual([sessionsOf(bare.r.f, 'gsd-verifier'), bare.completes()], [0, 0]);
  assert.ok(!bare.r.git('log', '--format=%s').includes('the owner accepts'));
});

test('close in a checkout: a re-verification after the owner\'s acceptance that lists a goal the acceptance does not cover asks the one card, and a relaunch or a resume asks it again, never phase.complete (v0.11.9)', async (t) => {
  const twoGaps = gapsAndHuman.replace('    status: failed\n', '    status: failed\n  - truth: "the keys are rotated"\n    status: failed\n');
  const more = await ownCheckout(t, { reports: [twoGaps] });
  more.r.ctx.deps.checkpoint = (n) => {
    if (n.startsWith('owner:')) writeOwnerStop(more.r.ctx.control);
  };
  assert.equal(await runStep(more.r.ctx, 'close'), 'paused');
  assert.match(readQuestions(more.r.root, '5')[0].question, /still has not passed after your acceptance/);
  more.r.ctx.release();
  const again = await openBuild(more.r.root, '5', { resume: true, deps: { ...more.r.ctx.deps, checkpoint: () => {} } });
  t.after(() => again.release());
  answerNext(t, more.r.root, '5', 2);
  assert.equal(await runStep(again, 'close'), 'stopped');
  assert.deepEqual([readQuestions(more.r.root, '5').length, more.completes(), sessionsOf(more.r.f, 'gsd-verifier')], [1, 0, 1], 'the same card; nothing completed or verified again');
  // a resume after Stop here asks it afresh
  answerNext(t, more.r.root, '5', 2);
  assert.equal(await runStep(again, 'close'), 'stopped');
  assert.deepEqual([readQuestions(more.r.root, '5').length, more.completes(), ticked(more.r.root)], [2, 0, false]);
});

test('close in a slot: the owner\'s acceptance the verifier run again does not apply asks one card and never reports ready; a relaunch while it waits writes nothing again and runs no verifier; Try again is a gap round (v0.11.9)', async (t) => {
  const a = await unsignedClose(t, { by: 'pane', rounds: 1, reports: [gapsAndHuman] });
  a.ctx.deps.checkpoint = (n) => {
    if (n.startsWith('owner:')) writeOwnerStop(a.ctx.control);
  };
  assert.equal(await runStep(a.ctx, 'close'), 'paused');
  const [q] = readQuestions(a.p.slot, '5');
  assert.equal(q.question, `Phase 5: ${UNHONOURED}. What should the build do?`);
  assert.deepEqual(q.options.map((o) => o.label), ['Try again', 'Stop here']);
  const accepts = () => a.p.inSlot('log', '--format=%s').split(/\r?\n/).filter((s) => s === ACCEPTS).length;
  assert.deepEqual([accepts(), sessionsOf(a.r.f, 'gsd-verifier')], [1, 1]);
  assert.notEqual(readLaneStatus(a.p.root, '5')?.status, 'ready');
  a.ctx.release();
  const again = await openBuild(a.p.slot, '5', { resume: true, deps: { ...a.ctx.deps, checkpoint: () => {} } });
  t.after(() => again.release());
  answerBy(t, a.p.slot, 2, 'pane');
  assert.equal(await runStep(again, 'close'), 'stopped');
  assert.deepEqual([readQuestions(a.p.slot, '5').length, accepts(), sessionsOf(a.r.f, 'gsd-verifier')], [1, 1, 1], 'the same card; nothing written or verified again');
  assert.deepEqual([readLaneStatus(a.p.root, '5').status, readLaneStatus(a.p.root, '5').reason], ['failed', `phase 5 build stopped at step close: ${UNHONOURED}`]);

  const b = await unsignedClose(t, { by: 'pane', rounds: 1, reports: [gapsAndHuman], script: { plans: GAP_PLAN } });
  answerBy(t, b.p.slot, 1, 'pane');
  assert.equal(await runStep(b.ctx, 'close'), 'gap');
  assert.equal(b.ctx.state.gapRounds, 2);
  assert.ok(slicersOf(b.r.f)[0].stdin.includes(`${REL}/05-VERIFICATION.md`));
});

// The first open card that is none of `skip`, answered (option, by the pane).
const answerOther = (t, root, option, skip, seen = []) => {
  every(t, () => {
    const q = readQuestions(root, '5').find((x) => x.state === 'open' && !skip.includes(x.id));
    if (!q) return false;
    seen.push(q);
    answerQuestion({ root, phase: '5', id: q.id, option, by: 'pane', laneRunning: true });
    return true;
  });
  return seen;
};
const TWO_GAPS = gapsAndHuman.replace('    status: failed\n', '    status: failed\n  - truth: "the keys are rotated"\n    status: failed\n');

// review of 0.11.9: a card on the verification is bound to the report it was asked on. A relaunch while it waits takes in
// the main branch again; when that made the report stale, the verifier writes another, maybe with a goal the card never
// showed. The owner's Go on to the old card was recorded against the new report and accepted that goal unseen.
test('close in a slot: a relaunch that finds another report withdraws the waiting card and asks again on it; a Go on is never recorded against a goal the card did not show (review of 0.11.9)', async (t) => {
  const MORE = gapReport(['the keys are rotated', 'the logs are kept'], 'after the second merge');
  const a = await staleClose(t, { reports: [NEW_GAP, MORE, verification('passed')], rounds: 1 });
  a.ctx.deps.checkpoint = (n) => {
    if (n.startsWith('owner:')) writeOwnerStop(a.ctx.control);
  };
  assert.equal(await runStep(a.ctx, 'close'), 'paused');
  const [first] = readQuestions(a.p.slot, '5');
  assert.ok(!first.details.includes('failed: the logs are kept'), first.details.join(' | '));
  a.ctx.release();
  a.holder.stale = 1;
  const again = await openBuild(a.p.slot, '5', { resume: true, deps: { ...a.ctx.deps, checkpoint: () => {} } });
  t.after(() => again.release());
  const seen = answerOther(t, a.p.slot, 2, [first.id]);
  assert.equal(await runStep(again, 'close'), 'done');
  assert.ok(seen[0].details.includes('failed: the logs are kept'), seen[0].details.join(' | '));
  assert.ok(!readQuestions(a.p.slot, '5').some((q) => q.id === first.id), 'the first card is withdrawn');
  assert.deepEqual([again.state.steps.verify.accepted, again.state.steps.verify.acceptedGaps.map((g) => g.truth)], [seen[0].id, ['the keys are rotated', 'the logs are kept']]);
  assert.equal(readLaneStatus(a.p.root, '5').status, 'ready');
  assert.match(fs.readFileSync(path.join(logsDir(a.p.slot), 'supervisor.log'), 'utf8'), new RegExp(`card ${first.id} was asked on another verification report: withdrawn`));
});

test('close in a slot: Stop here on a card about the report, given while no build ran, stops the close though the relaunch finds another report (0.13.7)', async (t) => {
  const MORE = gapReport(['the keys are rotated', 'the logs are kept'], 'after the second merge');
  for (const rounds of [1, 0]) {
    const a = await staleClose(t, { reports: [NEW_GAP, MORE, verification('passed')], rounds: 1 });
    a.ctx.deps.checkpoint = (n) => {
      if (n.startsWith('owner:')) writeOwnerStop(a.ctx.control);
    };
    assert.equal(await runStep(a.ctx, 'close'), 'paused');
    const [first] = readQuestions(a.p.slot, '5');
    a.ctx.release();
    answerQuestion({ root: a.p.slot, phase: '5', id: first.id, option: first.options.length, by: 'pane', laneRunning: true });
    a.holder.stale = 1;
    const again = await openBuild(a.p.slot, '5', { resume: true, deps: { ...a.ctx.deps, checkpoint: () => {} } });
    t.after(() => again.release());
    // (rounds 0: a gap round would be allowed, and began)
    again.state.gapRounds = rounds;
    const seen = answerOther(t, a.p.slot, 2, [first.id]);
    assert.equal(await runStep(again, 'close'), 'stopped', a.r.lines.join('\n'));
    assert.deepEqual([seen.length, slicersOf(a.r.f).length], [0, 0], a.r.lines.join('\n'));
  }
});

// (the relaunch opens the close again for the main branch's new commits, and the card went with its record)
test('close in a slot: Stop here on the close\'s card, given while no build ran, stops a relaunch that would open the close again; the one after it goes on (0.13.7)', async (t) => {
  const a = await slotRig(t, {});
  const q = askOwner(a.p.slot, '5', haltQuestion('red', { phase: '5', lang: 'en', facts: { now: ['test/a.test.js > a'] } }), { lang: 'en', keepRunning: true }).question;
  for (const s of BUILD_STEPS.slice(0, -1)) setStep(a.ctx.state, s, { state: 'done' });
  setStep(a.ctx.state, 'verify', { status: 'passed' });
  setStep(a.ctx.state, 'close', { state: 'owner', question: q.id, halt: 'red' });
  a.ctx.state.step = 'close';
  a.ctx.save();
  a.ctx.release();
  answerQuestion({ root: a.p.slot, phase: '5', id: q.id, option: 2, by: 'pane', laneRunning: true });
  appendInbox(a.p.slot, '5', { kind: 'reintegrate', reason: 'main moved' });
  const run = () => runBuild({ root: a.p.slot, phase: '5', resume: true, deps: { ...a.ctx.deps, checkpoint: () => {} } });
  const first = await run();
  assert.deepEqual([first.outcome, readLaneStatus(a.p.root, '5').status], ['failed', 'failed'], a.r.lines.join('\n'));
  assert.match(first.why, /stopped at step close/);
  assert.equal((await run()).outcome, 'closed', a.r.lines.join('\n'));
  assert.equal(readLaneStatus(a.p.root, '5').status, 'ready');
});

// review of 0.11.9: a card on the report asked before 0.11.9 has no digest of its report. It was answered as it was, so
// a relaunch that took in main and found a report with a new goal recorded the Go on to the old card against that goal.
// Such a card is asked again once, on the report as it is now.
const oldCard = (a) => {
  const q = askOwner(a.p.slot, '5', haltQuestion('verify', { phase: '5', lang: 'en', facts: { gaps: [{ status: 'failed', truth: GAP }], rounds: 1, variant: 'unsigned', by: 'agent' } }), { lang: 'en', keepRunning: true }).question;
  setStep(a.ctx.state, 'close', { state: 'owner', question: q.id, halt: 'verify' });
  a.ctx.state.step = 'close';
  a.ctx.save();
  return q;
};
test('close in a slot: a card on the report asked before 0.11.9 is asked again once on the report as it is now: a new goal is on the new card and the old one is withdrawn; an unchanged report asks it once, not at every relaunch (review of 0.11.9)', async (t) => {
  const a = await unsignedClose(t, { by: 'agent', rounds: 1, reports: [TWO_GAPS] });
  const old = oldCard(a);
  a.holder.stale = 1;
  const seen = answerOther(t, a.p.slot, 3, [old.id]);
  assert.equal(await runStep(a.ctx, 'close'), 'stopped');
  assert.ok(seen[0].details.includes('failed: the keys are rotated'), seen[0].details.join(' | '));
  assert.ok(!readQuestions(a.p.slot, '5').some((q) => q.id === old.id), 'the old card is withdrawn');
  assert.equal(a.ctx.state.steps.verify.acceptedBy, 'agent', 'nothing was accepted');

  const b = await unsignedClose(t, { by: 'agent', rounds: 1 });
  const before = oldCard(b);
  b.ctx.deps.checkpoint = (n) => {
    if (n.startsWith('owner:')) writeOwnerStop(b.ctx.control);
  };
  assert.equal(await runStep(b.ctx, 'close'), 'paused');
  const open = readQuestions(b.p.slot, '5').filter((q) => q.state === 'open');
  assert.deepEqual([open.length, open[0].id !== before.id, readQuestions(b.p.slot, '5').some((q) => q.id === before.id)], [1, true, false]);
  b.ctx.release();
  const again = await openBuild(b.p.slot, '5', { resume: true, deps: { ...b.ctx.deps, checkpoint: () => {} } });
  t.after(() => again.release());
  answerOther(t, b.p.slot, 3, [before.id]);
  assert.equal(await runStep(again, 'close'), 'stopped');
  assert.deepEqual(readQuestions(b.p.slot, '5').map((q) => q.id), [open[0].id], 'asked again once, not at the next relaunch');
});

// review of 0.11.9: the re-check after the owner's acceptance read human_needed that GSD's predicate does not pass. The
// card without Go on was asked; Stop here, or a relaunch while it waited, then took in main, ran the full suite and
// failed with «verification human_needed after taking in the main branch» before reaching that card, every resume again.
test('close in a slot: a re-check after the owner\'s acceptance that reads human_needed keeps its card as the door across Stop here and a resume; a relaunch that finds another report asks it again on that one (review of 0.11.9)', async (t) => {
  const AGAIN = verification('human_needed').replace('# Verification', '# Verification (after the second merge)');
  const a = await unsignedClose(t, { by: 'pane', rounds: 1, reports: [verification('human_needed'), AGAIN] });
  answerBy(t, a.p.slot, 2, 'pane');
  assert.equal(await runStep(a.ctx, 'close'), 'stopped');
  const [first] = readQuestions(a.p.slot, '5');
  assert.equal(first.question, `Phase 5: ${UNHONOURED}. What should the build do?`);
  assert.deepEqual(first.options.map((o) => o.label), ['Try again', 'Stop here']);
  // the resume after Stop here: the same card again, no failed lane and no second verifier pass
  a.ctx.deps.checkpoint = (n) => {
    if (n.startsWith('owner:')) writeOwnerStop(a.ctx.control);
  };
  assert.equal(await runStep(a.ctx, 'close'), 'paused');
  const second = readQuestions(a.p.slot, '5').find((q) => q.state === 'open');
  assert.equal(second.question, first.question);
  assert.equal(sessionsOf(a.r.f, 'gsd-verifier'), 1);
  // a relaunch whose merge made the report stale: the verifier writes another one, the waiting card goes, and the card
  // is asked on that one
  a.ctx.release();
  a.holder.stale = 1;
  const again = await openBuild(a.p.slot, '5', { resume: true, deps: { ...a.ctx.deps, checkpoint: () => {} } });
  t.after(() => again.release());
  const seen = answerOther(t, a.p.slot, 2, [second.id]);
  assert.equal(await runStep(again, 'close'), 'stopped');
  assert.equal(seen[0].question, first.question);
  assert.ok(!readQuestions(a.p.slot, '5').some((q) => q.id === second.id), 'the card asked on the earlier report is withdrawn');
  assert.equal(sessionsOf(a.r.f, 'gsd-verifier'), 2);
  assert.deepEqual([readLaneStatus(a.p.root, '5').status, readLaneStatus(a.p.root, '5').reason], ['failed', `phase 5 build stopped at step close: ${UNHONOURED}`]);
});

// #65: the owner accepted a goal not met at the verify card. GSD's verifier lists what no test exercises under
// behavior_unverified_items while its report says gaps_found, and under human_verification only once it says
// human_needed: the UAT step saw nothing to check by hand and was skipped, the close wrote the acceptance into the report,
// and the report made after it asked for those checks. The card then offered a gap round with nothing to repair, or a stop.
const CHECKS = ['close the window while a save runs', 'two saves at the same time'];
const checkList = (key) => [`${key}:`, ...CHECKS.flatMap((x) => [...(key === 'human_verification' ? [`  - test: "${x}"`] : ['  - truth: "a save is never lost"', `    test: "${x}"`]), '    expected: "the file is whole"', '    why_human: "no test exercises it"'])];
const reportWith = (status, ...lines) => ['---', 'phase: 05-demo', `status: ${status}`, 'score: 1/2', ...lines, '---', '', '# Verification', ''].join('\n');
const GAP_LINES = ['gaps:', `  - truth: "${GAP}"`, '    status: failed'];
const AFTER_IT = reportWith('human_needed', 'overrides_applied: 1', ...checkList('behavior_unverified_items'), ...checkList('human_verification'));
const CHECKED = { uatResult: { path: UAT_REL, text: uatFile(CHECKS.map((x, i) => [i + 1, x, 'pass'])) } };
// the build pauses at its n-th card (it would wait for an answer nobody gives)
const stopAtCard = (ctx, n) => {
  let cards = 0;
  return (p) => {
    if (p.startsWith('owner:') && ++cards >= n) writeOwnerStop(ctx.control);
  };
};
const uatRows = (root) => parseUat(fs.readFileSync(path.join(root, ...UAT_REL.split('/')), 'utf8')).tests.map((x) => [x.name, x.result]);

test('gaps accepted at the verify card, then a report that asks for checks by hand: the uat step makes them and the phase closes, whichever report named them first (#65)', { timeout: 300000 }, async (t) => {
  for (const [what, first] of [
    ['named by the accepted report as behaviour no test exercises', reportWith('gaps_found', ...GAP_LINES, 'behavior_unverified: 2', ...checkList('behavior_unverified_items'))],
    ['named only by the report after the acceptance', reportWith('gaps_found', ...GAP_LINES)],
  ]) {
    const h = {};
    const c = await ownCheckout(t, { report: verification('gaps_found'), reports: [first, AFTER_IT], script: CHECKED, turbo: uatByRows(h) });
    const { ctx, root, f, git, lines } = c.r;
    h.root = root;
    for (const s of BUILD_STEPS.slice(0, BUILD_STEPS.indexOf('verify'))) setStep(ctx.state, s, { state: 'done' });
    delete ctx.state.steps.verify;
    setStep(ctx.state, 'security', { state: 'done' });
    ctx.state.step = 'verify';
    ctx.save();
    ctx.release();
    // the verify card: Go on, the owner's own
    const seen = answerBy(t, root, 2, 'pane');
    const out = await runBuild({ root, phase: '5', resume: true, deps: { ...ctx.deps, checkpoint: stopAtCard(ctx, 2) } });
    assert.deepEqual([out.outcome, out.step], ['closed', 'close'], `${what}: ${out.why}\n${lines.join('\n')}`);
    assert.match(seen[0].question, /still finds gaps after the extra rounds/, what);
    assert.equal(readQuestions(root, '5').length, 1, `${what}: no card but the first`);
    assert.deepEqual([sessionsOf(f, 'gsd-verifier'), sessionsOf(f, 'turbo-uat'), c.completes()], [2, 1, 1], what);
    assert.deepEqual(uatRows(root), CHECKS.map((x) => [x, 'pass']), what);
    const seeded = git('log', '-1', '--format=%H', '--grep=persist human verification items as UAT');
    assert.deepEqual(parseUat(git('show', `${seeded}:${UAT_REL}`)).tests.map((x) => [x.name, x.result]), CHECKS.map((x) => [x, 'pending']), what);
    assert.match(fs.readFileSync(reportIn(root), 'utf8'), /^status: passed$/m, what);
    assert.ok(ticked(root), what);
  }
});

test('close in a slot: a phase an older turbo stopped at the card after the owner\'s acceptance goes on with the uat step when it is resumed (#65)', { timeout: 300000 }, async (t) => {
  for (const waiting of [false, true]) {
    const h = {};
    const a = await unsignedClose(t, { by: 'pane', rounds: 1, script: CHECKED, turbo: uatByRows(h) });
    h.root = a.p.slot;
    a.p.writeSlot(`${REL}/05-VERIFICATION.md`, AFTER_IT);
    a.p.commitSlot('docs(phase-5): verification');
    const { state } = a.ctx;
    setStep(state, 'verify', { honouring: sha('the report the acceptance was written into'), honoured: sha(AFTER_IT) });
    setStep(state, 'uat', { state: 'skipped' });
    setStep(state, 'close', { state: 'stopped' });
    let id = null;
    if (waiting) {
      id = askOwner(a.p.slot, '5', haltQuestion('verify', { phase: '5', facts: { variant: 'unhonoured', written: true, gaps: [], rounds: 1 } }), { keepRunning: true }).question.id;
      setStep(state, 'close', { state: 'owner', halt: 'verify', question: id, cardOn: sha(AFTER_IT) });
    }
    a.ctx.save();
    a.ctx.release();
    const out = await runBuild({ root: a.p.slot, phase: '5', resume: true, deps: { ...a.ctx.deps, checkpoint: stopAtCard(a.ctx, 1) } });
    assert.deepEqual([out.outcome, out.step], ['closed', 'close'], out.why);
    assert.equal(readLaneStatus(a.p.root, '5').status, 'ready');
    assert.deepEqual([sessionsOf(a.r.f, 'gsd-verifier'), sessionsOf(a.r.f, 'turbo-uat')], [0, 1]);
    assert.deepEqual(uatRows(a.p.slot), CHECKS.map((x) => [x, 'pass']));
    assert.deepEqual(readQuestions(a.p.slot, '5').filter((q) => q.state === 'open'), [], `the card is gone (${id})`);
  }
});

test('close in a checkout: a verifier that asks for other checks by hand after each UAT ends at the card, never in an endless round (#65)', { timeout: 300000 }, async (t) => {
  const asks = (x) => reportWith('human_needed', 'human_verification:', `  - test: "check ${x}"`, '    expected: "it works"');
  const h = {};
  const c = await ownCheckout(t, { reports: [asks('one')], turbo: uatByRows(h) });
  const { ctx, root } = c.r;
  h.root = root;
  for (const s of BUILD_STEPS.slice(0, -1)) if (s !== 'verify') setStep(ctx.state, s, { state: 'done' });
  ctx.state.uatAgain = 2;
  ctx.state.step = 'close';
  ctx.save();
  const seen = answerBy(t, root, 2, 'pane');
  assert.equal(await runStep(ctx, 'close'), 'stopped');
  assert.equal(seen[0].question, `Phase 5: ${UNHONOURED}. What should the build do?`);
  assert.deepEqual([c.completes(), ticked(root)], [0, false]);
});

// review of 0.11.9: the run ended after the verifier ran again on the owner's acceptance and before its result was
// recorded (a reboot, a supervisor restart). The relaunch read a report the acceptance did not cover, or human_needed,
// as nothing to honour: a checkout called phase.complete, which GSD refused, at every relaunch, with no card.
test('close: a run that ends after the verifier ran again on the owner\'s acceptance, before its result was recorded, comes back to the card on the report it left, never phase.complete or ready (review of 0.11.9)', async (t) => {
  for (const [left, die] of [[TWO_GAPS, 'commit'], [verification('human_needed'), 'read']]) {
    const c = await ownCheckout(t, { reports: [left], die });
    await assert.rejects(runStep(c.r.ctx, 'close'), /the run ended here/);
    c.r.ctx.release();
    const again = await openBuild(c.r.root, '5', { resume: true, deps: c.r.ctx.deps });
    t.after(() => again.release());
    const seen = answerNext(t, c.r.root, '5', 2);
    assert.equal(await runStep(again, 'close'), 'stopped', die);
    assert.equal(seen[0].question, `Phase 5: ${UNHONOURED}. What should the build do?`, die);
    assert.deepEqual([c.completes(), ticked(c.r.root), sessionsOf(c.r.f, 'gsd-verifier')], [0, false, 1], die);
    assert.equal(fs.readFileSync(reportIn(c.r.root), 'utf8'), left, die);
    assert.equal(c.r.git('status', '--porcelain', '--', `${REL}/05-VERIFICATION.md`), '', `the report the verifier left is committed (${die})`);
  }
  // the run ended while the overrides were being written, and the report now holds a goal the owner never accepted (a
  // slot's relaunch took in main and the verifier wrote another report): nothing is written for it, no verifier runs
  // again, and the card is asked on that report
  const w = await ownCheckout(t, { reports: [], report: TWO_GAPS });
  setStep(w.r.ctx.state, 'verify', { ...acceptedBy('pane', gapsAndHuman), honouring: 'writing' });
  w.r.ctx.save();
  const asked = answerNext(t, w.r.root, '5', 2);
  assert.equal(await runStep(w.r.ctx, 'close'), 'stopped');
  assert.equal(asked[0].question, `Phase 5: ${UNHONOURED}. What should the build do?`);
  // (the card never claims the acceptance was written into this report)
  assert.match(asked[0].context, /^Your acceptance could not be applied to its report as it is now\. /);
  assert.ok(!w.r.git('log', '--format=%s').includes('the owner accepts'), w.r.git('log', '--format=%s'));
  assert.equal(fs.readFileSync(reportIn(w.r.root), 'utf8'), TWO_GAPS);
  assert.deepEqual([sessionsOf(w.r.f, 'gsd-verifier'), w.completes()], [0, 0]);
  // a slot, the run ended at the same place: the relaunch takes in main, runs the full suite and comes to the card
  const s = await unsignedClose(t, { by: 'pane', rounds: 1, reports: [verification('human_needed')] });
  endAfterVerifier(s.holder);
  await assert.rejects(runStep(s.ctx, 'close'), /the run ended here/);
  s.ctx.release();
  const back = await openBuild(s.p.slot, '5', { resume: true, deps: s.ctx.deps });
  t.after(() => back.release());
  const seen = answerBy(t, s.p.slot, 2, 'pane');
  assert.equal(await runStep(back, 'close'), 'stopped');
  assert.equal(seen[0].question, `Phase 5: ${UNHONOURED}. What should the build do?`);
  assert.equal(sessionsOf(s.r.f, 'gsd-verifier'), 1);
  assert.notEqual(readLaneStatus(s.p.root, '5')?.status, 'ready');
});

// v0.13.2: the card's sentence for this was written in 0.9.2, after the first of four live runs, and nothing ever set it
test('tests: a full run red only in a test of the planning files gets no fixer; the card says why, and a red that stays gets one', async (t) => {
  const guard = "const test = require('node:test');\nconst assert = require('node:assert');\nconst fs = require('node:fs');\ntest('PROJECT.md stays small', () => assert.ok(fs.readFileSync('.planning/PROJECT.md', 'utf8').length < 100));\n";
  const rig = async (files) => {
    const r = await buildRig({ project: { config: { build: { flake_rerun: false } } }, script: { fixes: [{ files: {}, result: 'not fixed' }] } });
    r.write('test/planning-size.test.js', guard);
    r.write('.planning/PROJECT.md', 'small\n');
    r.commit('test: the planning files stay small');
    const ctx = await openBuild(r.root, '5', { deps: r.deps });
    t.after(() => ctx.release());
    ctx.state.base = r.git('rev-parse', 'HEAD');
    for (const [f, text] of Object.entries({ '.planning/PROJECT.md': 'x'.repeat(200), 'src/a.js': 'module.exports = 1;\n', ...files })) r.write(f, text);
    r.commit('feat: a');
    ctx.save();
    return { ...r, ctx };
  };
  const fixers = (r) => r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer')).length;
  const go = async (r, labels) => {
    const seen = [];
    const timer = setInterval(() => {
      try {
        const q = readQuestions(r.root, '5').find((x) => x.state === 'open');
        if (!q) return;
        seen.push({ context: q.context, fixers: fixers(r) });
        answerQuestion({ root: r.root, phase: '5', id: q.id, option: q.options.findIndex((o) => o.label === labels[seen.length - 1]) + 1, by: 'pane', laneRunning: true });
      } catch { /* again */ }
    }, 15);
    t.after(() => clearInterval(timer));
    const out = await runStep(r.ctx, 'tests');
    clearInterval(timer);
    return { out, seen };
  };
  const a = await rig({});
  const first = await go(a, ['Try again', 'Stop here']);
  assert.deepEqual([first.out, first.seen.length, first.seen[0].fixers, first.seen[1].fixers], ['stopped', 2, 0, 1], a.lines.join('\n'));
  assert.match(first.seen[0].context, /No part of this phase owns the failing check: it guards the planning files, which a fixer may not change\./);
  assert.doesNotMatch(first.seen[1].context, /No part of this phase owns/);
  // the phase changed what the test names: its fixer, as ever
  const b = await rig({ 'src/PROJECT.js': 'module.exports = 2;\n' });
  const second = await go(b, ['Stop here']);
  assert.deepEqual([second.out, second.seen.length, second.seen[0].fixers], ['stopped', 1, 1], b.lines.join('\n'));
});

// v0.8.1 (live runs 2026-11-12/13): the lane's own STATE.md writes pushed the file over the project's size test; the
// full run went red on a file no slice owns and a card followed. The build path never applied the STATE budget.
test('tests: STATE.md is kept within lean.state_budget_kb before the full run, in a commit of its own', async (t) => {
  const big = ['# State', '', '## Current Position', '', 'Phase: 5', '', '## Session Log', '', ...Array.from({ length: 200 }, (_, i) => `- entry ${i} ${'x'.repeat(40)}`), ''].join('\n');
  assert.ok(Buffer.byteLength(big) > 8 * 1024);
  const r = await closeRig(t, {
    config: { lean: { state_budget_kb: 4 } },
    setup: (x) => {
      x.write('.planning/STATE.md', big);
      x.commit('docs: a long STATE');
    },
  });
  assert.equal(await runStep(r.ctx, 'tests'), 'done');
  const state = fs.readFileSync(path.join(r.root, '.planning', 'STATE.md'), 'utf8');
  assert.ok(Buffer.byteLength(state) <= 4 * 1024, `${Buffer.byteLength(state)} B; log: ${fs.readFileSync(path.join(logsDir(r.root), "supervisor.log"), "utf8").slice(-600)}`);
  assert.ok(state.includes('## Current Position'), 'the protected sections stay');
  assert.ok(fs.existsSync(path.join(r.root, '.planning', 'STATE-ARCHIVE.md')));
  assert.match(fs.readFileSync(path.join(logsDir(r.root), 'supervisor.log'), 'utf8'), /STATE\.md kept within its size: the history of 1 section\(s\) moved to STATE-ARCHIVE\.md/);
  assert.equal(r.git('status', '--porcelain', '--', '.planning/STATE.md', '.planning/STATE-ARCHIVE.md'), '', 'committed before the run');
});

// v0.8.1 (live run 2026-11-12, phase 36: «the only go-on button writes a false record»)
test('the sign-off card offers Defer: the rows become open follow-ups with a true reason, nothing is signed, the step goes on', async (t) => {
  const setup = (x) => {
    x.write(`${REL}/05-VERIFICATION.md`, verification('human_needed'));
    x.write(`${REL}/05-UAT.md`, uatFile([[1, 'the greeting shows', 'pass'], [2, 'the release runs on the server', 'pass']]));
    x.commit('docs: v and uat');
  };
  const s = await closeRig(t, {
    setup,
    turbo: { 'uat plan': json({ items: [] }), 'uat owner-request': [json({ needsOwner: true, sign: [2], reason: 'row 2' }), json({ needsOwner: false, sign: [] })] },
  });
  const seen = answerNext(t, s.root, '5', 3);
  assert.equal(await runStep(s.ctx, 'uat'), 'done');
  assert.deepEqual(seen[0].options.map((o) => o.label), ['Accept', 'Not now', 'Defer', 'Fix']);
  assert.equal(seen[0].header, 'Checks');
  const calls = s.turbo.args().map((a) => a.join(' '));
  assert.ok(!calls.some((c) => c.startsWith('uat sign')), 'nothing is signed');
  const defer = s.turbo.args().find((a) => a[1] === 'defer' && a[3] === '2');
  assert.deepEqual(defer.slice(0, 5), ['uat', 'defer', '5', '2', '--reason']);
  assert.equal(defer[5], 'deferred at the sign-off card by the owner: not checked and not signed; it waits for what comes after this phase (its merge or a live step)');
  assert.match(fs.readFileSync(path.join(logsDir(s.root), 'supervisor.log'), 'utf8'), /ask-1: UAT rows 2 deferred by the owner, not signed/);
});

// review of 2026-12-24: eight checks left to the owner went onto one card, which ended inside the fifth; Accept signed all
test('eight rows to sign take more than one card, and each Accept signs only the rows its card showed; a row no card can show stops the step with the file that has it', async (t) => {
  const name = (n, len = 360) => `check ${n} ${'on the page the owner compares the total with their own note '.repeat(60)}`.slice(0, len).trim();
  const rows = [1, 2, 3, 4, 5, 6, 7, 8];
  const setup = (x) => {
    x.write(`${REL}/05-VERIFICATION.md`, verification('human_needed'));
    x.write(`${REL}/05-UAT.md`, uatFile(rows.map((n) => [n, name(n), 'pass'])));
    x.commit('docs: v and uat');
  };
  // turbo uat sign is a stub: the owner request lists what the cards before it left
  let left = rows;
  const s = await closeRig(t, {
    setup,
    turbo: {
      'uat plan': json({ items: [] }),
      'uat owner-request': () => json({ needsOwner: left.length > 0, sign: left }),
      'uat sign': (args) => {
        const q = readQuestions(s.root, '5').find((x) => x.id === args[4]);
        left = left.filter((n) => !q.sign.includes(n));
        return { code: 0, out: '' };
      },
    },
  });
  const seen = [];
  every(t, () => {
    const q = readQuestions(s.root, '5').find((x) => x.state === 'open');
    if (!q) return false;
    seen.push(q);
    answerQuestion({ root: s.root, phase: '5', id: q.id, option: 1, by: 'pane', laneRunning: true });
    return false;
  });
  assert.equal(await runStep(s.ctx, 'uat'), 'done');
  assert.ok(seen.length >= 2, `cards: ${seen.length}`);
  assert.deepEqual(seen.flatMap((q) => q.sign), rows, 'each row on one card');
  for (const q of seen) for (const n of q.sign) assert.ok(q.context.includes(name(n)), `row ${n} is whole on ${q.id}`);
  assert.deepEqual(s.turbo.args().filter((a) => a[1] === 'sign').map((a) => a[4]), seen.map((q) => q.id));

  const long = await closeRig(t, {
    setup: (x) => {
      x.write(`${REL}/05-VERIFICATION.md`, verification('human_needed'));
      x.write(`${REL}/05-UAT.md`, uatFile([[1, name(1, 2500), 'pass']]));
      x.commit('docs: v and uat');
    },
    turbo: { 'uat plan': json({ items: [] }), 'uat owner-request': json({ needsOwner: true, sign: [1], reason: '1 item(s) need your sign-off; see .planning/turbo/run/p5-owner.md' }) },
  });
  assert.equal(await runStep(long.ctx, 'uat'), 'stopped');
  assert.equal(readLaneStatus(long.root, '5').reason, 'phase 5 build stopped at step uat: 1 item(s) need your sign-off; see .planning/turbo/run/p5-owner.md');
  assert.deepEqual(readQuestions(long.root, '5'), []);
});

// #30 (live run: the verifier's owner item «decide on the open warnings of the re-review: fix them or accept them»; the
// card had no Fix, and the controller had to edit the UAT file by hand)
test('the sign-off card offers Fix: the assistant\'s Fix records the rows as issues and the step goes into a gap round; nothing is signed', async (t) => {
  const row = ['### 2. Decide on the open warnings of the re-review', 'expected: fix them or accept them explicitly', 'result: [pending]', 'source: turbo-uat', 'class: D', ''];
  const uat = uatFile([[1, 'the greeting shows', 'pass']]).replace('## Summary', [...row, '## Summary'].join('\n'));
  const box = {};
  // turbo-run uat fix as it runs, on the rig's checkout
  const fixRun = async (args) => {
    const lines = [];
    const code = await runPhaseCommand('uat', args.slice(1), { root: box.root, out: (l) => lines.push(l), err: (l) => lines.push(l) });
    return { code, out: lines.join('\n') };
  };
  const s = await closeRig(t, {
    script: { plans: { [`${REL}/05-03-PLAN.md`]: compactPlan({ id: '05-03', files: ['src/c.js'], extra: ['gap_closure: true'] }) } },
    setup: (x) => {
      for (const [id, req] of [['05-01', 'DEMO-01'], ['05-02', 'DEMO-02']]) {
        x.write(`${REL}/${id}-PLAN.md`, compactPlan({ id, files: [`src/${id}.js`], reqs: [req] }));
        x.write(`${REL}/${id}-SUMMARY.md`, summaryText({ phaseSlug: '05-demo', plan: id }));
      }
      x.write(`${REL}/05-VERIFICATION.md`, verification('human_needed'));
      x.write(`${REL}/05-UAT.md`, uat);
      x.commit('docs: plans, v and uat');
    },
    turbo: { 'uat plan': json({ items: [] }), 'uat owner-request': [json({ needsOwner: true, sign: [2], reason: 'row 2' }), json({ needsOwner: false, sign: [] })], 'uat fix': fixRun },
  });
  box.root = s.root;
  const seen = answerBy(t, s.root, 4, 'agent');
  assert.equal(await runStep(s.ctx, 'uat'), 'gap');
  assert.deepEqual(seen[0].options.map((o) => [o.label, o.fix === true]), [['Accept', false], ['Not now', false], ['Defer', false], ['Fix', true]]);
  assert.ok(s.turbo.args().some((a) => a.join(' ') === 'uat fix 5 --answer ask-1'));
  assert.ok(!s.turbo.args().some((a) => a[1] === 'sign' || (a[1] === 'defer' && a[3] === '2')), 'nothing is signed or deferred');
  assert.equal(s.ctx.state.gapRounds, 1);
  const slicer = s.f.calls().find((c) => c.stdin.startsWith('You are the slicer'));
  assert.ok(slicer.stdin.includes(`${REL}/05-UAT.md`));
  const subjects = s.git('log', '--format=%s').split(/\r?\n/);
  for (const subject of ['test(phase-5): UAT rows 2 recorded as issues at the sign-off card, not signed', 'test(phase-5): UAT issues back to pending for the re-test after gap round 1']) assert.ok(subjects.includes(subject), subject);
  // what the slicer read: the row as an issue with its open gap, the assistant's Fix named
  const fixSha = s.git('log', '-1', '--format=%H', '--fixed-strings', '--grep=test(phase-5): UAT rows 2 recorded as issues at the sign-off card').trim();
  const fixed = s.git('show', `${fixSha}:${REL}/05-UAT.md`);
  assert.match(fixed, /### 2\. Decide on the open warnings of the re-review\nexpected: fix them or accept them explicitly\nresult: issue\nreported: "the owner's assistant chose Fix at the sign-off card ask-1 \(agent, [^)]+\): fix what this item names rather than accept it as it is"\n/);
  assert.match(fixed, /\n- gap_id: G-5-2\n {2}truth: "fix them or accept them explicitly"\n {2}status: failed\n/);
  assert.doesNotMatch(fixed, /source: owner|signed:/);
  // after the round the row waits to be checked again, still the owner's (class D)
  const back = parseUat(fs.readFileSync(path.join(s.root, ...`${REL}/05-UAT.md`.split('/')), 'utf8')).tests.find((x) => x.number === 2);
  assert.deepEqual([back.result, back.fields.source, back.fields.class], ['pending', 'turbo-uat', 'D']);
  assert.match(fs.readFileSync(path.join(logsDir(s.root), 'supervisor.log'), 'utf8'), /ask-1: UAT rows 2 recorded as issues by the owner's assistant, not by the owner \(Fix\), not signed: a gap round fixes them/);
});

// v0.8.1: `--by agent` must never fail a build: an assistant's Accept on a sign-off card is refused at the answer
test('an assistant cannot accept a sign-off card; it may defer', async (t) => {
  const r = await closeRig(t);
  const q = askOwner(r.root, '5', { question: 'Phase 5: please check these items yourself and accept them.', context: '', sign: [2], signText: ['the release runs on the server'], signDefer: true }, { lang: 'en', keepRunning: true }).question;
  assert.throws(() => answerQuestion({ root: r.root, phase: '5', id: q.id, option: 1, by: 'agent', laneRunning: true }), /accepting these items is the owner's own signature/);
  assert.equal(readQuestions(r.root, '5').find((x) => x.id === q.id).state, 'open', 'nothing was recorded');
  assert.doesNotThrow(() => answerQuestion({ root: r.root, phase: '5', id: q.id, option: 3, by: 'agent', laneRunning: true }));
  assert.equal(readQuestions(r.root, '5').find((x) => x.id === q.id).answer.by, 'agent');
});
