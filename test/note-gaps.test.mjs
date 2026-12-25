import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildRig, claudeHome, summaryText } from './helpers/build-fake.mjs';
import { compactPlan } from './helpers/slices.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { openBuild, runBuild, runStep, setStep } from '../lib/build.mjs';
import { loadBuildState, saveBuildState } from '../lib/build-queue.mjs';
import { runPhaseCommand } from '../lib/cli-phase.mjs';
import { verificationGaps } from '../lib/gap-rounds.mjs';
import { JUDGE_NOTES, formatInboxMessage, phaseNotes } from '../lib/inbox.mjs';
import { gapPoints, pointVerdicts, pointsText, splitPoints, withPointGaps } from '../lib/note-gaps.mjs';
import { runDir } from '../lib/paths.mjs';
import { writeLaneStatus } from '../lib/run-status.mjs';

// #59 (seen live on 0.13.1): an independent audit gave a list of confirmed faults of a phase, sent as notes before its review;
// the reviewer, the verifier and the security auditor never saw them, about half were still open after the first round, and
// only a second audit by hand showed it. turbo-run note had answered that every step after the current one gets the note.
const H = claudeHome();
after(() => H.restore());
const REL = '.planning/phases/05-demo';
const REPORT = `${REL}/05-VERIFICATION.md`;
const clean = { path: `${REL}/05-REVIEW.md`, text: '---\nstatus: clean\n---\n\n# Code Review\n\nNo findings.\n' };
const report = (body, front = 'status: passed') => ({ path: REPORT, text: `---\nphase: 05-demo\n${front}\n---\n\n# Verification\n${body}` });
const says = (...lines) => `\n## Points of the notes\n${lines.map((l) => `- ${l}`).join('\n')}\n`;
const FAULTS = 'Faults the audit confirmed:\n\n- greet returns HTML unescaped\n- the limit of 20 names\n  is not checked: "21" passes\n';

const note = async (root, args, deps = {}) => {
  const lines = [];
  const code = await runPhaseCommand('note', args, { root, out: (l) => lines.push(l), err: (l) => lines.push(l), deps: { env: {}, ...deps } });
  return { code, text: lines.join('\n') };
};
// A phase after its build step, with these reports of the verifier in turn; gap rounds slice one gap plan.
async function rig(t, { verifications = [], script = {}, config = {}, state = () => {} } = {}) {
  const r = await buildRig({ project: { config: { gap_rounds: 1, ...config } }, script: { reviews: [clean], verifications, plans: { [`${REL}/05-03-PLAN.md`]: compactPlan({ id: '05-03', files: ['src/gap.js'], extra: ['gap_closure: true'] }) }, ...script } });
  for (const [id, file, req] of [['05-01', 'src/a.js', 'DEMO-01'], ['05-02', 'src/b.js', 'DEMO-02']]) {
    r.write(`${REL}/${id}-PLAN.md`, compactPlan({ id, files: [file], reqs: [req], decisions: [id === '05-01' ? 'D-01' : 'D-02'] }));
    r.write(`${REL}/${id}-SUMMARY.md`, summaryText({ phaseSlug: '05-demo', plan: id }));
  }
  r.commit('docs: plans and summaries');
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => ctx.release());
  ctx.state.base = r.git('rev-parse', 'HEAD');
  r.write('src/a.js', 'module.exports = (n) => `Hello, ${n}`;\n');
  r.commit('feat: a');
  state(ctx.state);
  ctx.save();
  return { ...r, ctx };
}
const byAgent = (r, agent) => r.f.calls().filter((c) => c.argv[c.argv.indexOf('--agent') + 1] === agent && c.argv.includes('--agent'));
const verifiers = (r) => byAgent(r, 'gsd-verifier');
const gapsNow = (r) => verificationGaps(fs.readFileSync(path.join(r.root, ...REPORT.split('/')), 'utf8')).gaps.map((g) => g.truth);

test('splitPoints: the items of the list, what goes on under one with it; a text without a list is one point', () => {
  assert.deepEqual(splitPoints(FAULTS), ['greet returns HTML unescaped', 'the limit of 20 names is not checked: "21" passes']);
  assert.deepEqual(splitPoints('1. one\n   - part of it\n2) two\n\nA word at the end.\n'), ['one part of it', 'two']);
  assert.deepEqual(splitPoints('the login page\nshows no error'), ['the login page shows no error']);
  assert.deepEqual(splitPoints(' \n'), []);
});

test('pointVerdicts: the verdict right after the id counts, OPEN before CLOSED, a gap of the report is open; other words tell nothing', () => {
  const text = report(`${says('N3.1: CLOSED - src/a.js:4', '**N3.2** — OPEN: no test', 'N3.3: the socket is never CLOSED', 'N3.10: CLOSED')}| N3.4 | CLOSED |\n- N3.5: CLOSED\n- N3.5: OPEN\n`, 'status: gaps_found\ngaps:\n  - truth: "N3.10: the tenth"\n    status: failed').text;
  assert.deepEqual([...pointVerdicts(text)].sort(), [['N3.1', 'closed'], ['N3.10', 'open'], ['N3.2', 'open'], ['N3.4', 'closed'], ['N3.5', 'open']]);
});

test('withPointGaps: the points join the report\'s gaps in GSD\'s own form, whatever they hold; a form it cannot add to is told', () => {
  const points = gapPoints([{ seq: 3, points: ['it says "no": twice', 'a \\ path # here'] }]);
  const truths = points.map((p) => `${p.id}: ${p.text}`);
  for (const front of ['status: passed', 'status: passed\ngaps: []', 'gaps:\n- truth: "old"\n  status: failed\nscore: 1/2\nstatus: gaps_found', 'status: human_needed\r\ngaps:\r\n    - truth: old\r\n      status: failed\r\n']) {
    const out = withPointGaps(report('', front).text, points);
    const v = verificationGaps(out);
    assert.equal(v.unreadable, undefined, out);
    assert.deepEqual(v.gaps.map((g) => g.truth), [...(front.includes('old') ? ['old'] : []), ...truths], out);
    assert.match(out, /^status: gaps_found\r?$/m);
    assert.equal(withPointGaps(out, points), out, 'once');
  }
  assert.equal(withPointGaps(report('', 'status: passed\ngaps: [{truth: x}]').text, points), null);
  assert.equal(withPointGaps('# no frontmatter\n', points), null);
});

test('the sessions that judge a phase are told what its notes are to them; the verifier gets the points, the fixer neither', async (t) => {
  const r = await rig(t, { verifications: [report(says('N1.1: CLOSED - src/a.js:1', 'N1.2: CLOSED - src/a.js:1'))] });
  assert.equal((await note(r.root, ['5', '--gap', FAULTS])).code, 0);
  for (const s of ['review', 'verify', 'security']) assert.equal(await runStep(r.ctx, s), 'done', r.lines.join('\n'));
  for (const agent of ['gsd-code-reviewer', 'gsd-verifier', 'gsd-security-auditor']) {
    const { stdin } = byAgent(r, agent)[0];
    assert.ok(stdin.includes(JUDGE_NOTES), agent);
    assert.ok(stdin.includes('  - N1.2: the limit of 20 names is not checked: "21" passes'), agent);
    assert.equal(stdin.includes('## Points to confirm closed'), agent === 'gsd-verifier', agent);
  }
  assert.match(r.lines.join('\n'), /the verification confirms every point of the owner's notes closed \(2\)/);
  assert.equal(pointsText([]), '');
});

test('a point the verification does not confirm closed starts a gap round, though the verifier calls the phase passed', async (t) => {
  const r = await rig(t, { verifications: [report(says('N1.1: CLOSED - src/a.js:1'))] });
  await note(r.root, ['5', '--gap', FAULTS]);
  assert.equal(await runStep(r.ctx, 'verify'), 'gap', r.lines.join('\n'));
  assert.deepEqual(gapsNow(r), ['N1.2: the limit of 20 names is not checked: "21" passes']);
  assert.match(r.lines.join('\n'), /1 of 2 point\(s\) of the owner's notes are not confirmed closed \(N1\.2, not answered\): gaps of /);
  assert.match(r.f.calls().find((c) => c.stdin.startsWith('You are the slicer')).stdin, /N1\.2: the limit of 20 names/);
  assert.equal(r.git('status', '--porcelain', '--', REPORT), '', 'committed');
});

test('past the gap rounds the owner\'s card lists the point; their own Go on settles it for good, the assistant\'s does not', async (t) => {
  const { answerQuestion } = await import('../lib/answers.mjs');
  const { readQuestions } = await import('../lib/questions.mjs');
  for (const by of ['pane', 'agent']) {
    const r = await rig(t, { config: { gap_rounds: 0 }, verifications: [report(says('N1.1: OPEN - nothing escapes it'))] });
    await note(r.root, ['5', '--gap', 'greet returns HTML unescaped']);
    const timer = setInterval(() => {
      const q = readQuestions(r.root, '5').find((x) => x.state === 'open');
      if (!q) return;
      assert.match(JSON.stringify(q), /greet returns HTML unescaped/);
      answerQuestion({ root: r.root, phase: '5', id: q.id, option: q.options.findIndex((o) => o.label === 'Go on') + 1, by, laneRunning: true });
      clearInterval(timer);
    }, 15);
    t.after(() => clearInterval(timer));
    assert.equal(await runStep(r.ctx, 'verify'), 'done', r.lines.join('\n'));
    assert.deepEqual(r.ctx.state.pointsAccepted, by === 'pane' ? ['N1.1'] : undefined, by);
  }
});

test('a point named while the verifier works, or once the goal check is done: it looks again before the next step begins', { timeout: 120000 }, async (t) => {
  const closed = (n) => report(says(...Array.from({ length: n }, (_, i) => `N${i + 1}.1: CLOSED - src/a.js:1`)));
  const r = await rig(t, { verifications: [{ ...closed(1), delayMs: 1500 }, closed(2)] });
  await note(r.root, ['5', '--gap', 'the first']);
  const timer = setInterval(() => {
    if (!verifiers(r).length) return;
    clearInterval(timer);
    note(r.root, ['5', '--gap', 'the second']);
  }, 15);
  t.after(() => clearInterval(timer));
  assert.equal(await runStep(r.ctx, 'verify'), 'done', r.lines.join('\n'));
  assert.deepEqual(verifiers(r).map((c) => (c.stdin.match(/^- N\d+\.1: the/gm) ?? []).length), [1, 2]);

  // after it: the driver goes back to the goal check, and the steps that are done stay done
  const d = await rig(t, { verifications: [report(''), report(says('N1.1: CLOSED - src/a.js:1'))], state: (s) => {
    for (const step of ['begin', 'discuss', 'research', 'slice', 'build', 'review']) setStep(s, step, { state: 'done' });
  } });
  assert.equal(await runStep(d.ctx, 'verify'), 'done');
  setStep(d.ctx.state, 'security', { state: 'done' });
  setStep(d.ctx.state, 'uat', { state: 'done' });
  d.ctx.state.step = 'uat';
  d.ctx.save();
  d.ctx.release();
  const said = await note(d.root, ['5', '--gap', 'greet returns HTML unescaped']);
  assert.match(said.text, /which runs again for them before the next step/);
  let uats = 0; // (the step it stood at, then once more on the way back)
  await assert.rejects(runBuild({ root: d.root, phase: '5', resume: true, deps: { ...d.deps, checkpoint: (n) => { if (n === 'step:uat' && ++uats === 2) throw new Error('enough'); } } }), /enough/);
  assert.equal(verifiers(d).length, 2, d.lines.join('\n'));
  assert.equal(byAgent(d, 'gsd-security-auditor').length, 0);
  assert.match(d.lines.join('\n'), /the owner named 1 fault\(s\) of this phase after its verification: the goal check runs again before step tests/);
  assert.deepEqual(loadBuildState(runDir(d.root), '5').pointsGiven, ['N1.1']);
});

test('turbo-run note --gap: from a file or the text, each point by its id; refused with nothing written', async (t) => {
  const r = await rig(t);
  const file = path.join(tmpDir('note'), 'audit.md');
  fs.writeFileSync(file, FAULTS);
  const n = await note(r.root, ['5', '--gap', '--file', file]);
  assert.equal(n.code, 0, n.text);
  assert.match(n.text, /^noted for phase 5 as 2 faults \(N1\.1 to N1\.2\): it is at step begin; the note is read by discuss, .*verify.* and close, and by a session of step begin/);
  assert.match(n.text, /each of them has to be confirmed closed by the goal check of the phase; what is not becomes a gap of its report and gets a gap round/);
  assert.deepEqual(phaseNotes(r.root, '5')[0].points, splitPoints(FAULTS));
  assert.match(formatInboxMessage({ ...phaseNotes(r.root, '5')[0], kind: 'note' }, { phase: '5', ciFixRounds: 2 }), /faults of this phase[\s\S]* {2}- N1\.1: greet returns HTML unescaped[\s\S]*give them to the verifier/);
  const bad = async (args, re) => {
    const x = await note(r.root, args);
    assert.notEqual(x.code, 0);
    assert.match(x.text, re);
  };
  await bad(['5', '--gap'], /^usage: turbo-run note/);
  await bad(['5', '--file', file], /^usage: turbo-run note/);
  await bad(['5', '--gap', '--file', `${file}.no`], /cannot be read \(ENOENT\); nothing was sent/);
  await bad(['5', '--gap', Array.from({ length: 61 }, (_, i) => `- p${i}`).join('\n')], /^refused: the list has 61 points, more than 60; nothing was sent/);
  await bad(['5', '--gap', `- a\n- ${'x'.repeat(1001)}`], /^refused: point 2 is longer than 1000 characters/);
  await bad(['5', '--gap', `- use ${'pass'}word=${'hunter2'.repeat(2)}`], /^refused: the note looks like it contains a secret/);
  assert.equal(phaseNotes(r.root, '5').length, 1);
});

test('turbo-run note names the steps that will still read it, and says when none will', async (t) => {
  const r = await rig(t);
  const at = (step, more = {}) => {
    const s = loadBuildState(runDir(r.root), '5');
    const order = ['begin', 'discuss', 'research', 'slice', 'build', 'review', 'verify', 'security', 'uat', 'tests', 'close'];
    s.steps = Object.fromEntries(order.map((x, i) => [x, { state: i < order.indexOf(step) ? 'done' : 'running' }]).slice(0, order.indexOf(step) + 1));
    saveBuildState(runDir(r.root), '5', Object.assign(s, { step }, more));
  };
  at('build', { slices: { '05-01': { state: 'merged' }, '05-02': { state: 'waiting' }, '05-03': { state: 'waiting' } } });
  assert.match((await note(r.root, ['5', 'x'])).text, /^noted for phase 5: it is at step build; the note is read by 2 parts of the work not started yet, review, verify, security, uat, tests and close, and by a session of step build that starts from now on; one that is running now goes on without it$/);
  // its card on the goals not met waits: Try again there is a gap round, so the roles of the steps before read it too
  const ROUND = /; a card waits here: answered with Try again, the phase goes back to work, and the slicer, the builders and the review of that round read the note too$/;
  for (const step of ['verify', 'close']) {
    at(step, { slices: {} });
    assert.doesNotMatch((await note(r.root, ['5', 'x'])).text, ROUND, step);
    const w = loadBuildState(runDir(r.root), '5');
    // (any other card of a step leads to no such round)
    for (const [halt, round] of [['red', false], ['verify', true]]) {
      Object.assign(w.steps[step], { state: 'owner', halt, question: 'ask-1' });
      saveBuildState(runDir(r.root), '5', w);
      const { text } = await note(r.root, ['5', 'x']);
      assert.match(text, step === 'verify' ? /^noted for phase 5: it is at step verify; the note is read by security, uat, tests and close, / : /^noted for phase 5: it is at step close; no step comes after it/);
      (round ? assert.match : assert.doesNotMatch)(text, ROUND, `${step} ${halt}`);
    }
  }
  at('close', { slices: {} });
  assert.match((await note(r.root, ['5', 'x'])).text, /^noted for phase 5: it is at step close; no step comes after it: the note is read only by a session of step close that starts from now on, if one does;/);
  const s = loadBuildState(runDir(r.root), '5');
  s.steps.close.state = 'done';
  saveBuildState(runDir(r.root), '5', s);
  writeLaneStatus(r.root, '5', 'ready', { fields: { head: 'a'.repeat(40), base: 'b'.repeat(40) } });
  assert.match((await note(r.root, ['5', 'x'])).text, /^noted for phase 5, but no step of it is left to read the note: its work is checked and waits for its merge\./);
  const before = phaseNotes(r.root, '5').length;
  const gap = await note(r.root, ['5', '--gap', 'x']);
  assert.deepEqual([gap.code, phaseNotes(r.root, '5').length], [1, before]);
  assert.match(gap.text, /^refused: nothing of phase 5 is left to check these points: its work is checked and waits for its merge\. Nothing was sent/);
});
