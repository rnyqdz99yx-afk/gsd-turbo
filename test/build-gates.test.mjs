import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { buildRig, claudeHome, summaryText } from './helpers/build-fake.mjs';
import { compactPlan } from './helpers/slices.mjs';
import { BuildFailed, adoptRound, openBuild, ownerAsk, resultWith, runStep, securityReport, securityVerdict, setStep, whoAnswered, withOverrides } from '../lib/build.mjs';
import { needsSecurity, readPhaseInfo } from '../lib/phase-signals.mjs';
import { liveAnswer, readAnswers, readQuestions } from '../lib/questions.mjs';
import { answerQuestion } from '../lib/answers.mjs';
import { gsdCoreDir, runDir } from '../lib/paths.mjs';
import { readLaneStatus } from '../lib/run-status.mjs';
import { runGsdJson } from '../lib/gsd.mjs';
import { gsdText } from '../lib/gates.mjs';
import { appendInbox } from '../lib/inbox.mjs';
import { writeOwnerStop } from '../lib/autostart.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { setStrictComplete } from './helpers/fake-gsd.mjs';
import { VITEST5_BAIL_AT_WORK, VITEST5_BAIL_SERIAL } from './fixtures/red-runs-js.mjs';

const H = claudeHome();
after(() => H.restore());
const REL = '.planning/phases/05-demo';
const REVIEW = `${REL}/05-REVIEW.md`;
const clean = { path: REVIEW, text: '---\nstatus: clean\n---\n\n# Code Review\n\nNo findings.\n' };
const finding = (code, title, file = 'src/a.js:3') => `### ${code}: ${title}\n\n**File:** \`${file}\`\n**Issue:** it breaks.\n`;
const reviewOf = (...items) => ({ path: REVIEW, text: `---\nstatus: issues_found\n---\n\n# Code Review\n\n## Findings\n\n${items.join('\n')}` });
const verification = (status) => ({ path: `${REL}/05-VERIFICATION.md`, text: `---\nphase: 05-demo\nstatus: ${status}\n---\n\n# Verification\n` });

// A build project whose base is recorded, with src/a.js (or the file `code` names) and a planning note committed after
// it.
async function gatesRig(t, { script = {}, setup = null, code = 'src/a.js', deps = {} } = {}) {
  const r = await buildRig({ script, deps });
  if (setup) setup(r);
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => ctx.release());
  ctx.state.base = r.git('rev-parse', 'HEAD');
  r.write(code, 'module.exports = (n) => `Hello, ${n}`;\n');
  r.write('.planning/notes.md', 'notes\n');
  r.commit('feat: a');
  ctx.save();
  return { ...r, ctx };
}

function every(t, fn) {
  const timer = setInterval(() => {
    try {
      if (fn()) clearInterval(timer);
    } catch { /* again */ }
  }, 15);
  t.after(() => clearInterval(timer));
}
// Answers the next open card with the option (by its label) once it shows; records its question.
function answerCard(t, root, label, seen = []) {
  every(t, () => {
    const q = readQuestions(root, '5').find((x) => x.state === 'open');
    if (!q) return false;
    seen.push(q);
    const option = q.options.findIndex((o) => o.label === label) + 1;
    answerQuestion({ root, phase: '5', id: q.id, option, by: 'pane', laneRunning: true });
    return true;
  });
  return seen;
}
const byAgent = (r, agent) => r.f.calls().filter((c) => c.argv[c.argv.indexOf('--agent') + 1] === agent && c.argv.includes('--agent'));
const fixers = (r) => r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer'));

test('review: a clean review ends the step', async (t) => {
  const r = await gatesRig(t, { script: { reviews: [clean] } });
  const base = r.ctx.state.base;
  assert.equal(await runStep(r.ctx, 'review'), 'done');
  const calls = byAgent(r, 'gsd-code-reviewer');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].argv[calls[0].argv.indexOf('--effort') + 1], 'xhigh');
  for (const s of ['depth: standard', `phase_dir: ${REL}`, `review_path: ${REVIEW}`, `diff_base: ${base}`, 'files:\n  - src/a.js']) assert.ok(calls[0].stdin.includes(s), s);
  assert.equal(calls[0].stdin.includes('.planning/notes.md'), false);
  assert.equal(r.git('log', '-1', '--format=%s'), 'docs(phase-5): code review');

  const none = await buildRig({});
  const ctx = await openBuild(none.root, '5', { deps: none.deps });
  t.after(() => ctx.release());
  ctx.state.base = none.git('rev-parse', 'HEAD');
  assert.equal(await runStep(ctx, 'review'), 'skipped');
  assert.equal(ctx.state.steps.review.why, 'no code changed in this phase');
});

// #16: an adopted phase whose plans plain GSD executed (and main took in) before this build: its code lies before the
// build's base, so a diff from the base is empty; the commits of those plans name it
async function executedBeforeRig(t, { script = {}, subjects = ['feat(05-01): greet', 'test(05-01): greet'], slug = 'demo', code = 'src/a.js' } = {}) {
  const r = await buildRig({ project: { slug }, script });
  const rel = `.planning/phases/05-${slug}`;
  r.write(`${rel}/05-01-PLAN.md`, compactPlan({ id: '05-01', files: [code, 'test/a.test.js'] }));
  r.commit('docs(05): plan');
  r.write(code,'module.exports = (n) => `Hello, ${n}`;\n');
  const first = r.commit(subjects[0]);
  r.write('test/a.test.js', 'require("node:test");\n');
  r.commit(subjects[1]);
  r.write('src/c.js', 'module.exports = 3;\n');
  r.commit('feat(05-011): not this plan');
  r.write(`${rel}/05-01-SUMMARY.md`, summaryText({ phaseSlug: `05-${slug}`, plan: '05-01' }));
  r.commit('docs(05-01): complete plan');
  r.write('src/other.js', 'module.exports = 6;\n');
  r.commit('feat(06-01): another phase, later');
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => ctx.release());
  ctx.state.base = r.git('rev-parse', 'HEAD');
  adoptRound(ctx, { round: 0 });
  return { ...r, ctx, first };
}

test('review: plans executed before this build (an adopted phase) have their own commits\' code reviewed, from before the first of them (#16)', async (t) => {
  const r = await executedBeforeRig(t, { script: { reviews: [clean] } });
  assert.equal(await runStep(r.ctx, 'review'), 'done');
  const [call] = byAgent(r, 'gsd-code-reviewer');
  assert.ok(call.stdin.includes(`diff_base: ${r.git('rev-parse', `${r.first}^`)}`), call.stdin);
  assert.ok(call.stdin.includes('files:\n  - src/a.js\n  - test/a.test.js\n</config>'), call.stdin);
  assert.equal(r.git('log', '-1', '--format=%s'), 'docs(phase-5): code review');

  // no commit names the plan: the skip says the review did not happen, not that nothing changed
  const none = await executedBeforeRig(t, { subjects: ['greet', 'tests'] });
  assert.equal(await runStep(none.ctx, 'review'), 'skipped');
  assert.match(none.ctx.state.steps.review.why, /^no code review: plan 05-01 ran before this build and no commit of it was found \(GSD's subject <type>\(05-01\): …\)$/);
});

// review of 0.11.7: git quotes a path that is not ASCII unless core.quotePath is off; the SUMMARY check of an adopted
// phase then missed, and quoted names reached the reviewer
test('review: a phase directory and code files named outside ASCII reach the reviewer as they are (#16)', async (t) => {
  const slug = 'démo';
  const code = 'src/grüß.js';
  const r = await executedBeforeRig(t, { slug, code, script: { reviews: [{ path: `.planning/phases/05-${slug}/05-REVIEW.md`, text: clean.text }] } });
  assert.equal(await runStep(r.ctx, 'review'), 'done', r.ctx.state.steps.review.why);
  const [call] = byAgent(r, 'gsd-code-reviewer');
  assert.ok(call.stdin.includes(`diff_base: ${r.git('rev-parse', `${r.first}^`)}`), call.stdin);
  assert.ok(call.stdin.includes(`files:\n  - ${code}\n  - test/a.test.js\n</config>`), call.stdin);
  // the round's own code, a diff from the build's base
  const g = await gatesRig(t, { code, script: { reviews: [clean] } });
  assert.equal(await runStep(g.ctx, 'review'), 'done');
  const [own] = byAgent(g, 'gsd-code-reviewer');
  assert.ok(own.stdin.includes(`files:\n  - ${code}\n</config>`), own.stdin);
});

test('review: one fixer pass, then a review of the fix diff only', async (t) => {
  const fix = { files: { 'src/a.js': 'module.exports = (n) => `Hello, ${n ?? "you"}`;\n' }, message: 'fix(05): CR-01 null check', result: 'CR-01 — fixed abc1234\nWR-01 — not fixed: needs a design choice' };
  const r = await gatesRig(t, { script: { reviews: [reviewOf(finding('CR-01', 'greet crashes on null'), finding('WR-01', 'no trim', 'src/a.js'), finding('IN-01', 'naming')), clean], fixes: [fix] } });
  const base = r.ctx.state.base;
  assert.equal(await runStep(r.ctx, 'review'), 'done');
  const before = r.ctx.state.steps.review.since;
  assert.equal(r.git('log', '-1', '--format=%s', before), 'docs(phase-5): code review');
  const [fixer] = fixers(r);
  assert.ok(fixer.stdin.includes('05-REVIEW.md is a GSD code review.'), fixer.stdin);
  assert.ok(fixer.stdin.includes(`git diff ${base}..${before}`));
  const second = byAgent(r, 'gsd-code-reviewer')[1];
  assert.ok(second.stdin.includes(`Lean review of the fixes: review only what changed since commit ${before}`));
  assert.ok(second.stdin.includes('1. WR-01 (warning, the fixer did not fix it): no trim'), second.stdin);
  assert.equal(r.ctx.state.steps.review.rounds, 1);
  assert.ok(fs.readdirSync(path.join(runDir(r.root), 'build-p5')).some((n) => /^tests-retest-\d+\.log$/.test(n)), 'a plain test-changed ran after the fixer');
});

// v0.11.7 (the merge path's run alone, for the retest after the fixes too): a test red in its first run only, the
// phase base green
test('v0.11.7: a retest after the review fixes red only on tests that pass when run again alone counts green: no card', async (t) => {
  const flag = path.join(tmpDir('flake'), 'ran-once');
  const flaky = `const test = require('node:test');\nconst assert = require('node:assert');\nconst fs = require('node:fs');\ntest('a', () => {\n  if (!fs.existsSync(${JSON.stringify(flag)})) {\n    fs.writeFileSync(${JSON.stringify(flag)}, '');\n    assert.fail('timed out under load');\n  }\n});\n`;
  const fix = { files: { 'src/a.js': 'module.exports = (n) => `Hello, ${n ?? "you"}`;\n' }, message: 'fix(05): CR-01 null check', result: 'CR-01 — fixed abc1234' };
  const r = await gatesRig(t, {
    script: { reviews: [reviewOf(finding('CR-01', 'greet crashes on null')), clean], fixes: [fix] },
    deps: { baseTests: async () => ({ green: true, code: 0, log: null, tests: [], whole: null, leftover: null }) },
    setup: (x) => {
      x.write('test/a.test.js', flaky);
      x.commit('test: a');
    },
  });
  assert.equal(await runStep(r.ctx, 'review'), 'done');
  assert.deepEqual(readQuestions(r.root, '5'), []);
  assert.equal(fixers(r).length, 1);
  const [f] = r.ctx.state.flakes;
  assert.deepEqual([f.after, f.run, f.step, f.tests], [null, 'retest', 'review', ['test/a.test.js > a']]);
  assert.match(f.log, /tests-retest-\d+\.log$/);
  // (0.13.10: after a fixer that changed something the full run is made once more, here for real)
  assert.match(fs.readFileSync(String(f.full), 'utf8'), /^\[turbo-test\] full: TURBO_FULL=1$/m);
  assert.ok(r.lines.some((l) => l.endsWith("build: flake: 1 red test passes when run again alone, and the full run again is green (test/a.test.js > a): that red was not the code's, the retest counts green")), r.lines.join('\n'));
});

// A fixer mended the finding with a server on the port of a test: red in every run beside the others, green alone, so it was called a flake
// and the step went on. beside: such a test (its runs take turns: beside the others red, then alone green).
const beside = (counter) => `const test = require('node:test');\nconst assert = require('node:assert');\nconst fs = require('node:fs');\nconst f = ${JSON.stringify(counter)};\nconst n = (fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0) + 1;\nfs.writeFileSync(f, String(n));\ntest('a', () => assert.equal(n % 2, 0, 'its port is taken'));\n`;
test('a red the fixes of the review or of the security audit caused beside the other tests only passes when run again alone: a green full run clears it, nothing less, and the phase\'s full runs know of the fixer (0.13.10)', { timeout: 120000 }, async (t) => {
  const open = '## OPEN_THREATS\n\n**threats_open:** 1\n\n### Open (blocking)\n\n| Threat ID | Category | Severity | Mitigation |\n|---|---|---|---|\n| T-5-01 | Spoofing | high | session check |\n';
  const mend = { files: { 'test/a.test.js': "const test = require('node:test');\ntest('a', () => {});\n" }, message: 'fix(05): its own port', result: 'a — fixed def5678' };
  for (const [step, code, script] of [['review', 'CR-01', { reviews: [reviewOf(finding('CR-01', 'greet crashes on null')), clean] }], ['security', 'T-5-01', { audits: [open, '## SECURED\n\n**threats_open:** 0\n'] }]]) {
    const r = await gatesRig(t, {
      script: { ...script, fixes: [{ files: { 'src/a.js': 'module.exports = () => 2;\n' }, message: `fix(05): ${code}`, result: `${code} — fixed abc1234` }, mend] },
      deps: { baseTests: async () => ({ green: true, code: 0, log: null, tests: [], whole: null, leftover: null }) },
      setup: (x) => {
        x.write('test/a.test.js', beside(path.join(tmpDir('port'), 'runs')));
        x.commit('test: a');
      },
    });
    assert.equal(await runStep(r.ctx, step), 'done', r.lines.join('\n'));
    assert.deepEqual([fixers(r).length, r.ctx.state.flakes, readQuestions(r.root, '5').length], [2, undefined, 0], r.lines.join('\n'));
    assert.match(fixers(r)[1].stdin, new RegExp(`The retest after the ${step} fixes is red in this test: test[\\\\/]a\\.test\\.js > a\\.`));
    assert.ok(r.lines.some((l) => l.endsWith(`: the 1 red test after the ${step} fixes passes when run again alone, but not in the full run again (red: test/a.test.js > a): after a fixer such a test needs a full run in which it is green; the red stands`)), r.lines.join('\n'));
    assert.equal(r.ctx.state.fullFixed, true);
  }
});

test('a part of the red tests of a retest after the review fixes passes when run again alone: the fixer gets both, and the card names the one still red after it', async (t) => {
  const flag = path.join(tmpDir('flake'), 'ran-once');
  const spec = (name, body) => `const test = require('node:test');\nconst assert = require('node:assert');\nconst fs = require('node:fs');\ntest('${name}', () => {\n${body}});\n`;
  const r = await gatesRig(t, {
    script: { reviews: [reviewOf(finding('CR-01', 'greet crashes on null')), clean], fixes: [{ files: { 'src/a.js': 'module.exports = (n) => `Hello, ${n ?? "you"}`;\n' }, message: 'fix(05): CR-01 null check', result: 'CR-01 — fixed abc1234' }] },
    deps: { baseTests: async () => ({ green: true, code: 0, log: null, tests: [], whole: null, leftover: null }) },
    setup: (x) => {
      x.write('test/a.test.js', spec('a', `  if (!fs.existsSync(${JSON.stringify(flag)})) {\n    fs.writeFileSync(${JSON.stringify(flag)}, '');\n    assert.fail('timed out under load');\n  }\n`));
      x.write('test/b.test.js', spec('b', "  assert.fail('broken by the fix');\n"));
      x.commit('test: a and b');
    },
  });
  const seen = [];
  const timer = setInterval(() => {
    const q = readQuestions(r.root, '5').find((x) => x.state === 'open');
    if (!q || seen.length) return;
    seen.push(q);
    answerQuestion({ root: r.root, phase: '5', id: q.id, option: q.options.findIndex((o) => o.label === 'Stop here') + 1, by: 'pane', laneRunning: true });
  }, 15);
  t.after(() => clearInterval(timer));
  assert.equal(await runStep(r.ctx, 'review'), 'stopped', r.lines.join('\n'));
  assert.ok(seen[0].details.includes('red now (1): test/b.test.js > b'), seen[0].details.join('\n'));
  assert.deepEqual(r.ctx.state.steps.review.red.tests, ['test/b.test.js > b'], 'what the fixer after Try again gets');
  assert.match(fixers(r)[1].stdin, /The retest after the review fixes is red in these 2 tests: test[\\/]a\.test\.js > a; test[\\/]b\.test\.js > b\./);
  assert.equal(r.ctx.state.flakes, undefined);
  assert.match(r.lines.join('\n'), /: the 2 red tests after the review fixes stay red when run again alone \(test\/a\.test\.js > a passed alone, which clears nothing after a fixer\)$/m);
});

// A test file that counts its runs in dir and is red in these
const redInRuns = (dir, name, runs) => `const test = require('node:test');\nconst assert = require('node:assert');\nconst fs = require('node:fs');\nconst f = ${JSON.stringify(path.join(dir, name))};\nconst n = (fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0) + 1;\nfs.writeFileSync(f, String(n));\ntest('${name}', () => assert.ok(!${JSON.stringify(runs)}.includes(n), 'timed out under load'));\n`;

// (0.13.10, the hostile read) A suite with a flaky test in most full runs, after the review's fixer: each full run again was red in another
// one, so a fixer with nothing to fix, a card, and Try again did it all anew. No test is red in both runs here, everything run for real.
test('after a fixer, two full runs red in different tests, each green in the other run and alone: flakes, no fixer, no card, no third run (0.13.10)', { timeout: 120000 }, async (t) => {
  const dir = tmpDir('runs');
  // «a» is red in the first full run; «b» in the second, which is its own second run too
  const r = await gatesRig(t, { setup: (x) => { x.write('test/a.test.js', redInRuns(dir, 'a', [1])); x.write('test/b.test.js', redInRuns(dir, 'b', [2])); x.commit('test: a and b'); } });
  r.ctx.state.fullFixed = true;
  assert.equal(await runStep(r.ctx, 'tests'), 'done', r.lines.join('\n'));
  assert.deepEqual([fixers(r).length, readQuestions(r.root, '5').length], [0, 0], r.lines.join('\n'));
  assert.deepEqual(['a', 'b'].map((n) => fs.readFileSync(path.join(dir, n), 'utf8')), ['4', '3'], 'two full runs, «a» once alone, and both once together');
  const logs = fs.readdirSync(path.join(runDir(r.root), 'build-p5')).filter((n) => /^tests-full-/.test(n)).sort().map((n) => path.join(runDir(r.root), 'build-p5', n));
  // each with the full run it was red in, and the one it was green in
  assert.deepEqual(r.ctx.state.flakes.map((f) => [f.run, f.step, f.tests, path.resolve(f.log), path.resolve(f.full)]), [['full', 'tests', ['test/a.test.js > a'], logs[0], logs[1]], ['full', 'tests', ['test/b.test.js > b'], logs[1], logs[0]]]);
  assert.ok(r.lines.some((l) => l.endsWith(': flake: no test is red in both full runs: test/a.test.js > a in the first one only, test/b.test.js > b in the second one only, each green in the other run, and all of them when run together: that red was not the code\'s, the full run counts green')), r.lines.join('\n'));
});

// (0.13.10, the second look) A fixer gave one server the port of another's: which of the two is red depends on which one is up first, so no
// test is red in both runs, each is green alone, and the phase went on to the push with a break in every full run. The order is forced here:
// the second waits until the first is up, and the first stays up until the second has tried. turns: what each file is in its runs.
const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});
const onePort = (dir, port, name, turns, { hides }) => `const test = require('node:test');
const net = require('node:net');
const fs = require('node:fs');
const at = (f) => ${JSON.stringify(`${dir.replace(/\\/g, '/')}/`)} + f;
const n = (fs.existsSync(at('${name}')) ? Number(fs.readFileSync(at('${name}'), 'utf8')) : 0) + 1;
fs.writeFileSync(at('${name}'), String(n));
const [role, pair] = ${JSON.stringify(turns)}[n - 1];
const sign = (f) => fs.writeFileSync(at(f + pair), '');
const seen = async (f, ms) => {
  for (const until = Date.now() + ms; Date.now() < until && !fs.existsSync(at(f + pair));) await new Promise((r) => setTimeout(r, 20));
};
test('${name}', async () => {
  if (role === 'second') await seen('up', 30000);
  const s = net.createServer();
  const err = await new Promise((done) => s.on('error', done).listen(${port}, '127.0.0.1', () => done(null)));
  if (role === 'second') sign('tried');
  if (err) throw ${hides ? "new Error('the server did not come up')" : 'err'};
  if (role === 'first') {
    sign('up');
    await seen('tried', 3000);
  }
  await new Promise((r) => s.close(r));
});
`;
test('after a fixer, two tests that take one port from each other are no flakes though no test is red in both full runs: the red tests of both run together (0.13.10)', { timeout: 200000 }, async (t) => {
  // both files at once on any machine
  const command = 'node --test-concurrency=2 --test';
  const rig = async (hides) => {
    const dir = tmpDir('port');
    const port = await freePort();
    const r = await gatesRig(t, { setup: (x) => {
      const config = path.join(x.root, '.planning', 'turbo', 'config.json');
      fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, 'utf8')), test: { full: command } }));
      x.write('package.json', `${JSON.stringify({ name: 'demo', scripts: { test: command } })}\n`);
      // full run 1: web is up first, api is red; api alone; full run 2: the other way round; then both together
      x.write('test/api.test.js', onePort(dir, port, 'api', [['second', 1], ['alone', 0], ['first', 2], ['second', 3]], { hides }));
      x.write('test/web.test.js', onePort(dir, port, 'web', [['first', 1], ['second', 2], ['first', 3]], { hides }));
      x.commit('test: api and web');
    } });
    r.ctx.state.fullFixed = true;
    const cards = answerCard(t, r.root, 'Stop here');
    const out = await runStep(r.ctx, 'tests');
    assert.deepEqual([out, r.ctx.state.flakes, fixers(r).length, cards.length], ['stopped', undefined, 1, 1], r.lines.join('\n'));
    return { r, card: cards[0], runs: ['api', 'web'].map((n) => fs.readFileSync(path.join(dir, n), 'utf8')) };
  };
  const head = ': the 1 red test of the full run passes when run again alone, and the full run again is red in other tests (test/web.test.js > web): ';
  const both = await rig(true);
  assert.deepEqual(both.runs, ['4', '3']);
  assert.ok(both.r.lines.some((l) => l.endsWith(`${head}test/api.test.js > api is red when the red tests of both runs run together; the fixer goes on`)), both.r.lines.join('\n'));
  assert.ok(both.card.context.includes('Alone it passes, and one more full run of the same code was red in other tests: 1. The red tests of both runs, run together without the others, are red again: 1.'), both.card.context);
  assert.ok(both.card.details.some((l) => /^red when the red tests of both runs ran together \(1\): test\/api\.test\.js > api; its log: .*tests-rerun-\d+\.log$/.test(l)), both.card.details.join('\n'));
  // the failure names the port itself in both runs: that is enough, wherever the two meet (in a run of two files they may miss each other)
  const says = await rig(false);
  assert.deepEqual(says.runs, ['3', '2'], 'no run together');
  assert.ok(says.r.lines.some((l) => l.endsWith(`${head}both runs say that a port was in use, so two of these tests may share one; the fixer goes on`)), says.r.lines.join('\n'));
});

test('after a fixer, two full runs of jest red in different tests clear nothing: it may run a few files one after another (0.13.10)', async (t) => {
  const dir = tmpDir('runs');
  const summary = "console.log('Test Suites: 1 failed, 1 passed, 2 total');\n";
  const command = 'node --test-reporter=spec --test';
  const r = await gatesRig(t, { setup: (x) => {
    // the spec reporter by name: Node 22 without a terminal prints TAP, which puts a «# » before that line, and jest does not
    const config = path.join(x.root, '.planning/turbo/config.json');
    fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, 'utf8')), test: { full: command } }));
    x.write('package.json', `${JSON.stringify({ name: 'demo', scripts: { test: command } })}\n`);
    x.write('test/a.test.js', summary + redInRuns(dir, 'a', [1]));
    x.write('test/b.test.js', summary + redInRuns(dir, 'b', [2]));
    x.commit('test: a and b');
  } });
  r.ctx.state.fullFixed = true;
  answerCard(t, r.root, 'Stop here');
  assert.equal(await runStep(r.ctx, 'tests'), 'stopped', r.lines.join('\n'));
  assert.equal(r.ctx.state.flakes, undefined);
  assert.ok(r.lines.some((l) => l.endsWith(': jest may run these few files one after another, where tests that disturb each other at the same time are green; the fixer goes on')), r.lines.join('\n'));
});

// (0.13.11, the hostile read) With `bail` a full run ends at its first red test. «a» and «b» are red by turns, «z» in every run and reached in
// none: the two cleared each other, and before a fixer one of them green alone was enough. The runs are vitest's own words.
test('vitest with bail: a red test that no full run reached is never behind two flakes, after a fixer or before one (0.13.11)', { timeout: 200000 }, async (t) => {
  for (const [what, full, set] of [['its file never began', VITEST5_BAIL_SERIAL, ''], ['its file was at work', VITEST5_BAIL_AT_WORK, 'bail: 1']]) for (const fixed of [true, false]) {
    const bin = tmpDir('bin');
    full.forEach((text, i) => fs.writeFileSync(path.join(bin, `full.${i + 1}`), text));
    // the n-th full run prints its text; the named files alone are green
    fs.writeFileSync(path.join(bin, 'vitest'), '#!/bin/sh\nd=$(dirname "$0")\nn=$(( $(cat "$d/n" 2>/dev/null || echo 0) + 1 ))\necho "$n" > "$d/n"\ncat "$d/full.$n"\nexit 1\n');
    fs.writeFileSync(path.join(bin, 'npx'), '#!/bin/sh\necho x >> "$(dirname "$0")/alone"\necho " Test Files  1 passed (1)"\nexit 0\n');
    for (const f of ['vitest', 'npx']) fs.chmodSync(path.join(bin, f), 0o755);
    const PATH = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${PATH}`;
    try {
      const r = await gatesRig(t, { setup: (x) => {
        const config = path.join(x.root, '.planning/turbo/config.json');
        fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, 'utf8')), test: { full: 'vitest run' } }));
        x.write('package.json', `${JSON.stringify({ name: 'demo', scripts: { test: 'vitest run' } })}\n`);
        x.write('vitest.config.ts', `export default { test: { ${set} } };\n`);
        for (const n of ['a', 'b', 'z']) x.write(`test/${n}.test.ts`, `${n}\n`);
        x.commit('test: the suite');
      } });
      if (fixed) r.ctx.state.fullFixed = true;
      const cards = answerCard(t, r.root, 'Stop here');
      const text = () => `${what}, ${fixed ? 'after' : 'before'} a fixer\n${r.lines.join('\n')}`;
      assert.equal(await runStep(r.ctx, 'tests'), 'stopped', text());
      assert.deepEqual([r.ctx.state.flakes, fixers(r).length, cards.length, fs.existsSync(path.join(bin, 'alone'))], [undefined, 1, 1, false], text());
    } finally {
      process.env.PATH = PATH;
    }
  }
});

// (0.13.10, the second look) A retest that takes every test went round as the full run did: a fixer with nothing to fix, then the card.
for (const step of ['review', 'security']) test(`a retest after the ${step} fixes that took every test: two runs red in different tests are flakes there too; what stands tells its card of the second run (0.13.10)`, { timeout: 200000 }, async (t) => {
  const looks = step === 'review'
    ? { reviews: [reviewOf(finding('CR-01', 'greet crashes on null')), clean] }
    : { audits: ['## OPEN_THREATS\n\n**threats_open:** 1\n\n### Open (blocking)\n\n| Threat ID | Category | Severity | Mitigation |\n|---|---|---|---|\n| T-5-01 | Spoofing | high | session check |\n', '## SECURED\n\n**threats_open:** 0\n'] };
  const id = step === 'review' ? 'CR-01' : 'T-5-01';
  const rig = async (a, b) => {
    const dir = tmpDir('runs');
    const fix = { files: { 'src/a.js': 'module.exports = () => 2;\n' }, message: `fix(05): ${id}`, result: `${id} — fixed abc1234` };
    const r = await gatesRig(t, {
      script: { ...looks, fixes: [fix, { files: {}, result: 'nothing to fix' }] },
      deps: { baseTests: async () => ({ green: true, code: 0, log: null, tests: [], whole: null, leftover: null }) },
      setup: (x) => { x.write('test/a.test.js', redInRuns(dir, 'a', a)); x.write('test/b.test.js', redInRuns(dir, 'b', b)); x.commit('test: a and b'); },
    });
    const cards = answerCard(t, r.root, 'Stop here');
    return { r, cards, out: await runStep(r.ctx, step), text: r.lines.join('\n') };
  };
  const clear = await rig([1], [2]);
  assert.deepEqual([clear.out, clear.cards.length, fixers(clear.r).length], ['done', 0, 1], clear.text);
  assert.deepEqual(clear.r.ctx.state.flakes.map((f) => [f.run, f.step, f.tests]), [['retest', step, ['test/a.test.js > a']], ['retest', step, ['test/b.test.js > b']]]);
  assert.match(clear.text, /: flake: no test is red in both full runs: .* the retest counts green$/m);
  // «b» is red in the run together as well, both times: one fixer on that red, then the card
  const stands = await rig([1, 5], [2, 3, 5, 6]);
  assert.deepEqual([stands.out, stands.cards.length, fixers(stands.r).length, stands.r.ctx.state.flakes], ['stopped', 1, 2, undefined], stands.text);
  assert.ok(stands.cards[0].context.includes('Alone it passes, and one more full run of the same code was red in other tests: 1.'), stands.cards[0].context);
  assert.ok(stands.cards[0].details.some((l) => /^one more full run was red in \(1\): test\/b\.test\.js > b; its log: /.test(l)), stands.cards[0].details.join('\n'));
  // (0.13.11) that fixer got the test of the first run alone
  assert.match(fixers(stands.r)[1].stdin, new RegExp(`The retest after the ${step} fixes is red in this test: test[\\\\/]a\\.test\\.js > a\\. Make the tests pass; the ${step} findings are not this pass's\\. The red tests of that log pass when run again alone, but one more full run of the same code was red in another test: test/b\\.test\\.js > b; its log: \\S+\\.log\\. The red tests of both runs, run together without the others, were red in test/b\\.test\\.js > b; its log: \\S+\\.log\\. The other test is yours too: the real cause may lie there\\.`));
});

// (0.13.10, the hostile read: the answer's own file under .planning/, or the pause itself, left the mark of a fixer that changed the code, and
// each flaky test from then on cost a full run) The mark is about code, and a pause of a fixer that changed none leaves it as it was.
test('a fixer that asked, was answered or paused, and changed no code leaves no mark for the phase\'s full runs (0.13.10)', async (t) => {
  const ASK = 'A choice.\n## OWNER QUESTION\nQuestion: Should the greeting trim the name or keep it as typed?\nContext: Both are safe; trimming changes what people see.\nOptions:\n1. Trim — the greeting trims the name (recommended)\n2. Keep — the greeting keeps the name as typed';
  const rig = (files) => gatesRig(t, { script: { reviews: [reviewOf(finding('CR-01', 'greet crashes on null')), clean], fixes: [{ ask: ASK, files, result: 'CR-01 — not fixed: as typed' }] } });
  const open = (r) => readQuestions(r.root, '5').find((x) => x.state === 'open');
  const run = async (r, act) => {
    every(t, () => Boolean(open(r)) && (act(r, open(r)), true));
    return runStep(r.ctx, 'review');
  };
  const answered = await rig({});
  assert.equal(await run(answered, (r, q) => answerQuestion({ root: r.root, phase: '5', id: q.id, option: 2, by: 'pane', laneRunning: true })), 'done', answered.lines.join('\n'));
  assert.deepEqual([fixers(answered).length, answered.ctx.state.fullFixed], [1, undefined]);
  // paused before it changed anything; the same with the change made before the pause
  const paused = await rig({});
  assert.equal(await run(paused, (r) => writeOwnerStop(r.root)), 'paused', paused.lines.join('\n'));
  assert.equal(paused.ctx.state.fullFixed, undefined);
  const changed = await rig({});
  assert.equal(await run(changed, (r) => { r.write('src/a.js', 'module.exports = () => 3;\n'); writeOwnerStop(r.root); }), 'paused', changed.lines.join('\n'));
  assert.equal(changed.ctx.state.fullFixed, true);
});

// review of 0.11.7 (seen twice in live runs): a card the review fixer asked was answered by the owner's assistant
// (--by agent); the fixer wrote «owner ruling» into a comment and a test name, and the next review raised a finding
// «against the owner's ruling». The fixer resumed with the answer and the re-reviewer are told who answered.
const ASSISTANT_SAID = "This was answered by the owner's assistant, not by the owner: do not call it an owner ruling or an owner decision in code, tests, commit messages or reports; say \"decided by the assistant\".";
test('review: the fixer\'s card answered by the assistant reaches the fixer and the re-review as the assistant\'s; the owner\'s answer as the owner\'s', async (t) => {
  const ASK = 'A choice.\n## OWNER QUESTION\nQuestion: Should the greeting trim the name or keep it as typed?\nContext: Both are safe; trimming changes what people see.\nOptions:\n1. Trim — the greeting trims the name (recommended)\n2. Keep — the greeting keeps the name as typed';
  for (const by of ['agent', 'pane']) {
    const fix = { ask: ASK, files: { 'src/a.js': 'module.exports = (n) => `Hello, ${String(n).trim()}`;\n' }, message: 'fix(05): WR-01 trim', result: 'WR-01 — fixed abc1234' };
    const r = await gatesRig(t, { script: { reviews: [reviewOf(finding('WR-01', 'no trim')), clean], fixes: [fix] } });
    every(t, () => {
      const q = readQuestions(r.root, '5').find((x) => x.state === 'open');
      if (!q) return false;
      answerQuestion({ root: r.root, phase: '5', id: q.id, option: 1, by, laneRunning: true });
      return true;
    });
    assert.equal(await runStep(r.ctx, 'review'), 'done', by);
    const resumed = r.f.calls().find((c) => c.argv.includes('--resume') && c.stdin.includes('(ask-1)'));
    const second = byAgent(r, 'gsd-code-reviewer')[1];
    if (by === 'agent') {
      assert.ok(resumed.stdin.includes(ASSISTANT_SAID), resumed.stdin);
      assert.doesNotMatch(resumed.stdin, /The owner's answer/);
      assert.ok(second.stdin.includes(`ask-1: ${ASSISTANT_SAID}`), second.stdin);
    } else {
      assert.match(resumed.stdin, /^The owner's answer to the question you asked \(ask-1\)/);
      assert.ok(second.stdin.includes('ask-1 was answered by the owner.'), second.stdin);
      for (const s of [resumed.stdin, second.stdin]) assert.ok(!s.includes(ASSISTANT_SAID), s);
    }
    // (review of 0.11.8) the answer to that card alone, never an acceptance of the findings
    assert.ok(second.stdin.includes("It is the answer to that card only, not an acceptance of the review's findings or of anything else."), second.stdin);
  }
});

test('review: a second round only for a new critical', async (t) => {
  const fix1 = { files: { 'src/a.js': 'module.exports = (n) => `Hello, ${n ?? ""}`;\n' }, message: 'fix(05): CR-01 null check', result: 'CR-01 — fixed abc1234' };
  const fix2 = { files: { 'src/a.js': 'module.exports = (n) => `Hello, ${n ?? "x"}`;\n' }, message: 'fix(05): CR-02 race', result: 'CR-02 — fixed def5678' };
  const r = await gatesRig(t, { script: { reviews: [reviewOf(finding('CR-01', 'greet crashes on null')), reviewOf(finding('CR-02', 'race on save')), clean], fixes: [fix1, fix2] } });
  assert.equal(await runStep(r.ctx, 'review'), 'done');
  const f = fixers(r);
  assert.equal(f.length, 2);
  assert.match(f[1].stdin, /Fix exactly these: CR-02;/);
  assert.equal(byAgent(r, 'gsd-code-reviewer').length, 3);
  assert.equal(r.ctx.state.steps.review.rounds, 2);
});

// v0.13.2: the warnings of the look after the fixes reached nobody: no fixer, and «step review done» with no word of them
test('review: a round for a new critical takes that look\'s warnings along, and the step names the warnings its last look leaves (v0.13.2)', async (t) => {
  const fix = (n, code) => ({ files: { 'src/a.js': `module.exports = (n) => n ?? ${n};\n` }, message: `fix(05): ${code} fix`, result: `${code} — fixed abc1234` });
  const r = await gatesRig(t, { script: { reviews: [reviewOf(finding('CR-01', 'greet crashes on null')), reviewOf(finding('CR-02', 'race on save'), finding('WR-03', 'the name is not trimmed')), reviewOf(finding('WR-04', 'a room stays on air with no feed'))], fixes: [fix(1, 'CR-01'), fix(2, 'CR-02')] } });
  assert.equal(await runStep(r.ctx, 'review'), 'done');
  assert.match(fixers(r)[1].stdin, /Fix exactly these: CR-02, WR-03;/);
  assert.equal(fixers(r).length, 2, 'a warning starts no round by itself');
  assert.equal(r.ctx.state.steps.review.why, '1 warning stays open: WR-04 a room stays on air with no feed');
  assert.ok(r.lines.some((l) => l.endsWith('step review done: 1 warning stays open: WR-04 a room stays on air with no feed')));
  assert.deepEqual(readQuestions(r.root, '5'), []);
});

// v0.13.2: a session asked the owner, got the answer and then ended without a result; the fresh one knew nothing of it and
// asked the same again
test('a fresh session in place of one that failed after the owner\'s answer gets the question and the answer, and asks nothing twice (v0.13.2)', async (t) => {
  const ASK = 'Need you.\n## OWNER QUESTION\nQuestion: Which greeting should the bot use?\nContext: Two styles fit.\nOptions:\n1. Formal — Hello, Ann (recommended)\n2. Casual — Hi, Ann';
  const fix = { files: { 'src/a.js': 'module.exports = (n) => `Hi, ${n}`;\n' }, message: 'fix(05): CR-01 null', result: 'CR-01 — fixed abc1234' };
  let stalls = 0;
  const r = await gatesRig(t, { script: { reviews: [reviewOf(finding('CR-01', 'greet crashes on null')), clean], fixes: [{ ...fix, ask: ASK }] } });
  const resume = r.ctx.deps.resumeSession;
  r.ctx.deps.resumeSession = async (id, text, o) => {
    if (stalls++) return resume(id, text, o);
    r.a.set({ fixes: [fix] }); // the fresh session goes on with the fix
    return { sessionId: id, result: '', messages: [], usage: {}, wallMs: 1, stalled: true, exitCode: null, stderrTail: '' };
  };
  const seen = answerCard(t, r.root, 'Casual');
  assert.equal(await runStep(r.ctx, 'review'), 'done', r.lines.join('\n'));
  const [first, second, ...more] = fixers(r);
  assert.equal(more.length, 0);
  assert.equal(first.stdin.includes('## Owner answers so far'), false);
  assert.match(second.stdin, /## Owner answers so far\n[^\n]*\n- Earlier in this step the session before you asked the owner: "Which greeting should the bot use\?"\. .*Casual/);
  assert.equal(seen.length, 1);
});

// v0.13.2: turbo-run note promised every later step the note; the reviewer, the verifier and the auditor never had it
test('a note to the phase is in the prompt of every step\'s session, once, and goes with an answer to a session that began before it (v0.13.2)', async (t) => {
  const NOTE = 'the size warning goes to the admin only; it is no gap';
  const fix = { files: { 'src/a.js': 'module.exports = (n) => `Hi, ${n}`;\n' }, message: 'fix(05): CR-01 null', result: 'CR-01 — fixed abc1234' };
  const r = await gatesRig(t, { script: { reviews: [reviewOf(finding('CR-01', 'greet crashes on null')), clean], fixes: [fix], verifications: [verification('passed')] } });
  const plain = await gatesRig(t, { script: { reviews: [clean] } });
  assert.equal(await runStep(plain.ctx, 'review'), 'done');
  assert.equal(byAgent(plain, 'gsd-code-reviewer')[0].stdin.includes('Notes for this phase'), false);
  appendInbox(r.root, '5', { kind: 'note', by: 'owner', text: NOTE });
  for (const s of ['review', 'verify', 'security']) assert.equal(await runStep(r.ctx, s), 'done', s);
  const calls = r.f.calls();
  assert.deepEqual(new Set(r.a.acts().map((x) => x.role)), new Set(['gsd-code-reviewer', 'fixer', 'gsd-verifier', 'gsd-security-auditor']));
  for (const c of calls) assert.equal(c.stdin.split(NOTE).length, 2, c.stdin.slice(0, 80));

  // a fixer that waits on its card when the note is written
  const ASK = 'Need you.\n## OWNER QUESTION\nQuestion: Which greeting should the bot use?\nContext: Two styles fit.\nOptions:\n1. Formal — Hello, Ann (recommended)\n2. Casual — Hi, Ann';
  const q = await gatesRig(t, { script: { reviews: [reviewOf(finding('CR-01', 'greet crashes on null')), clean], fixes: [{ ...fix, ask: ASK }] } });
  every(t, () => {
    if (!readQuestions(q.root, '5').some((x) => x.state === 'open')) return false;
    appendInbox(q.root, '5', { kind: 'note', by: 'owner', text: NOTE }, { now: new Date(Date.now() + 1000) });
    answerQuestion({ root: q.root, phase: '5', id: 'ask-1', option: 2, by: 'pane', laneRunning: true });
    return true;
  });
  assert.equal(await runStep(q.ctx, 'review'), 'done');
  const taken = q.f.calls().find((c) => c.argv.includes('--resume'));
  assert.ok(taken.stdin.includes(NOTE), taken.stdin);
});

// v0.13.2: a fixer ended in the middle of its edits; nobody told the next one, and its leftovers became the owner's card
test('a fixer that takes the place of an ended one is told what that one left uncommitted, never what was changed before it (v0.13.2)', async (t) => {
  const fix = { files: { 'src/b.js': 'module.exports = 3;\n' }, message: 'fix(05): CR-01 null', result: 'CR-01 — fixed abc1234' };
  const r = await gatesRig(t, {
    script: { reviews: [reviewOf(finding('CR-01', 'greet crashes on null')), clean], fixes: [fix] },
    setup: (x) => {
      x.write('src/mine.js', 'module.exports = 0;\n');
      x.write('src/b.js', 'module.exports = 1;\n');
      x.commit('feat: b');
    },
  });
  r.write('src/mine.js', 'module.exports = "a change that was there";\n');
  const run = r.ctx.deps.runSession;
  let ended = 0;
  r.ctx.deps.runSession = async (o) => {
    if (o.role !== 'fixer' || ended++) return run(o);
    r.write('src/b.js', 'module.exports = 2; // half\n');
    o.onStart({ sessionId: 'b4000000-0000-4000-8000-00000000ffff', pid: null, transcript: null });
    return { sessionId: 'b4000000-0000-4000-8000-00000000ffff', result: '', messages: [], usage: {}, wallMs: 1, timedOut: true, exitCode: null, stderrTail: '' };
  };
  assert.equal(await runStep(r.ctx, 'review'), 'done', r.lines.join('\n'));
  const [second] = fixers(r);
  assert.match(second.stdin, /## Left by the pass before you\n.*did not commit them: src\/b\.js\./);
  assert.equal(second.stdin.includes('src/mine.js'), false);
  assert.equal(r.ctx.state.steps.review.dirty, undefined);
});

test('review: an old critical still open goes to the owner, never a second round', async (t) => {
  const fix = { files: { 'src/a.js': 'module.exports = (n) => `Hi, ${n}`;\n' }, message: 'fix(05): CR-01 try', result: 'CR-01 — fixed abc1234' };
  const r = await gatesRig(t, { script: { reviews: [reviewOf(finding('CR-01', 'greet crashes on null')), reviewOf(finding('CR-01', 'greet crashes on null'))], fixes: [fix] } });
  const seen = answerCard(t, r.root, 'Go on');
  assert.equal(await runStep(r.ctx, 'review'), 'done');
  assert.equal(fixers(r).length, 1);
  assert.match(seen[0].question, /the code review still finds a serious problem/);
  assert.equal(seen[0].held, true);
  assert.equal(r.ctx.state.steps.review.accepted, 'ask-1');
});

// #28: a fix of the review turned a test red; the owner's Try again on the red card ran the review fixer again with the
// review's findings, fixed already, so it had nothing to aim at and the same red came back. The fixer after the red card
// gets the red run: its log as the findings and its failing test named. The security step's retest is the same.
const specOf = (expect) => `const test = require('node:test');\nconst assert = require('node:assert');\ntest('a', () => assert.equal(require('../src/a.js')(), ${expect}));\n`;
const greenBase = { baseTests: async () => ({ green: true, code: 0, tests: [], whole: null, log: null }) };
const breaks = (code) => ({ files: { 'src/a.js': 'module.exports = () => 2;\n', 'test/a.test.js': specOf(1) }, message: `fix(05): ${code} null check`, result: `${code} — not fixed: the check covers one path only` });
const mends = { files: { 'test/a.test.js': specOf(2) }, message: 'fix(05): the test expects the new value', result: 'a — fixed def5678' };

// (v0.13.2: the first fixer on that red runs by itself, as after a merge; the card comes when it stays red)
const gaveUp = { result: 'a — not fixed: the cause was not found' };
test('review: a red retest gets one fixer on that red run by itself, then the card; Try again is that fixer again, not the review findings (#28)', async (t) => {
  const r = await gatesRig(t, { deps: greenBase, script: { reviews: [reviewOf(finding('CR-01', 'greet crashes on null')), clean], fixes: [breaks('CR-01'), gaveUp, mends] } });
  const seen = answerCard(t, r.root, 'Try again');
  assert.equal(await runStep(r.ctx, 'review'), 'done', r.lines.join('\n'));
  assert.equal(seen.length, 1);
  assert.match(seen[0].question, /the tests stay red after one fix/);
  const [first, second, third, ...more] = fixers(r);
  assert.equal(more.length, 0);
  assert.match(third.stdin, /The retest after the review fixes is red in this test: test[\\/]a\.test\.js > a\./);
  const own = r.lines.findIndex((l) => l.includes('one fixer works on that red before the owner is asked'));
  assert.ok(own >= 0 && own < r.lines.findIndex((l) => l.includes('asked ask-1')), r.lines.join('\n'));
  assert.ok(first.stdin.includes('05-REVIEW.md is a GSD code review.'), first.stdin);
  assert.match(second.stdin, /tests-retest-\d+\.log is the output of tests that failed/);
  assert.equal(second.stdin.includes('is a GSD code review'), false, second.stdin);
  assert.match(second.stdin, /The retest after the review fixes is red in this test: test[\\/]a\.test\.js > a\./);
  // the red pass leaves the review fixer's own report: the re-review still names the finding it left open
  const rereview = byAgent(r, 'gsd-code-reviewer')[1];
  assert.ok(rereview.stdin.includes('1. CR-01 (critical, the fixer did not fix it): greet crashes on null'), rereview.stdin);
  assert.equal(r.ctx.state.steps.review.red, undefined);
});

test('security: the fixer after a red retest gets that red run, not the audit again, and no card when it mends it (#28, v0.13.2)', async (t) => {
  const OPEN = '## OPEN_THREATS\n\n**threats_open:** 1\n\n### Open (blocking)\n\n| Threat ID | Category | Severity | Mitigation |\n|---|---|---|---|\n| T-5-01 | Spoofing | high | session check |\n';
  const r = await gatesRig(t, { deps: greenBase, script: { audits: [OPEN, '## SECURED\n\n**threats_open:** 0\n'], fixes: [breaks('T-5-01'), mends] } });
  assert.equal(await runStep(r.ctx, 'security'), 'done', r.lines.join('\n'));
  assert.deepEqual(readQuestions(r.root, '5'), []);
  const [first, second] = fixers(r);
  assert.match(first.stdin, /05-SECURITY\.md is a GSD security audit\. Fix exactly these: T-5-01;/);
  assert.match(second.stdin, /tests-retest-\d+\.log is the output of tests that failed/);
  assert.match(second.stdin, /The retest after the security fixes is red in this test: test[\\/]a\.test\.js > a\./);
  assert.equal(byAgent(r, 'gsd-security-auditor').length, 2);
});

// #29: the build stopped while the red card of the review's retest was open; the resumed build ran the retest again by
// itself, found another red, and applied the answer given to the first card to it without asking. A resume now waits for
// the open card: its answer is for the red it names, and a red found after it asks a card of its own.
test('review: a resume while the red card is open waits for it; its answer is for the red it names, a later red asks anew (#29)', async (t) => {
  // a built phase has its SUMMARY (no lean window: every retest runs, none is skipped)
  const built = (x) => {
    x.write(`${REL}/05-01-SUMMARY.md`, summaryText({ phaseSlug: '05-demo', plan: '05-01' }));
    x.commit('docs: summary');
  };
  const r = await gatesRig(t, { setup: built, deps: { ...greenBase, checkpoint: (n) => { if (n === 'owner:ask-1') throw new Error('crash'); } }, script: { reviews: [reviewOf(finding('CR-01', 'greet crashes on null')), clean], fixes: [breaks('CR-01'), gaveUp, mends] } });
  await assert.rejects(runStep(r.ctx, 'review'), /crash/);
  r.ctx.release();
  assert.deepEqual([r.ctx.state.steps.review.halt, r.ctx.state.steps.review.question], ['red', 'ask-1']);
  // meanwhile another test turned red, and the owner answers the card asked for the first red
  r.write('test/b.test.js', "const test = require('node:test');\nconst assert = require('node:assert');\ntest('b', () => assert.equal(1, 2));\n");
  r.commit('test: b');
  answerQuestion({ root: r.root, phase: '5', id: 'ask-1', option: 1, by: 'agent', laneRunning: true });
  const ctx = await openBuild(r.root, '5', { resume: true, deps: { ...r.deps, checkpoint: () => {} } });
  t.after(() => ctx.release());
  const from = r.lines.length;
  const seen = answerCard(t, r.root, 'Stop here');
  assert.equal(await runStep(ctx, 'review'), 'stopped', r.lines.join('\n'));
  const after = r.lines.slice(from);
  const answered = after.findIndex((l) => /ask-1 \(halt: red\) answered by the owner's assistant, not by the owner: try again/.test(l));
  const retested = after.findIndex((l) => /tests red after the review fixes/.test(l));
  assert.ok(answered >= 0 && retested > answered, `no retest before the answer was taken:\n${after.join('\n')}`);
  // the answer went to the red it was given for: the fixer after it got that red alone
  const second = fixers(r)[2];
  assert.match(second.stdin, /The retest after the review fixes is red in this test: test[\\/]a\.test\.js > a\./);
  // the red found after it asked a card of its own
  assert.equal(seen[0].id, 'ask-2');
  assert.match(seen[0].details[0], /^red now \(1\): test[\\/]b\.test\.js > b$/);
});

// v0.13.2: a build that stopped while a halt card waited did the step again first, and the owner's answer, given to the
// finding the card showed, was taken for the new result: a critical nobody had seen was booked as accepted, or a clean new
// look left the card open for good. A card carries what it was asked about: its answer comes first while that is still so.
const crashAt = (id) => ({ checkpoint: (n) => { if (n === `owner:${id}`) throw new Error('crash'); } });
async function reopened(t, r) {
  r.ctx.release();
  const ctx = await openBuild(r.root, '5', { resume: true, deps: { ...r.deps, checkpoint: () => {} } });
  t.after(() => ctx.release());
  return ctx;
}
const NULLS = finding('CR-01', 'greet crashes on null');
const TOKEN = finding('CR-02', 'the admin token is written to the log');
const tryFix = { files: { 'src/a.js': 'module.exports = (n) => `Hi, ${n}`;\n' }, message: 'fix(05): CR-01 try', result: 'CR-01 — fixed abc1234' };
const reviewCardRig = async (t, reviews) => {
  const r = await gatesRig(t, { deps: crashAt('ask-1'), script: { reviews: [reviewOf(NULLS), reviewOf(NULLS), ...reviews], fixes: [tryFix] } });
  await assert.rejects(runStep(r.ctx, 'review'), /crash/);
  assert.deepEqual([r.ctx.state.steps.review.halt, r.ctx.state.steps.review.question], ['review', 'ask-1']);
  return r;
};
test('review: a card that waited across a restart is answered for the findings it showed, with no new look before it (v0.13.2)', async (t) => {
  const r = await reviewCardRig(t, [reviewOf(TOKEN)]);
  answerQuestion({ root: r.root, phase: '5', id: 'ask-1', option: 2, by: 'pane', laneRunning: true });
  const ctx = await reopened(t, r);
  assert.equal(await runStep(ctx, 'review'), 'done');
  assert.equal(byAgent(r, 'gsd-code-reviewer').length, 2, 'no look on what the owner has accepted');
  assert.equal(ctx.state.steps.review.accepted, 'ask-1');

  // Try again: the fixer gets that card's findings
  const again = await reviewCardRig(t, [clean]);
  answerQuestion({ root: again.root, phase: '5', id: 'ask-1', option: 1, by: 'pane', laneRunning: true });
  assert.equal(await runStep(await reopened(t, again), 'review'), 'done');
  assert.match(fixers(again)[1].stdin, /Fix exactly these: CR-01;/);
});

test('review: once the code the card was asked on is another, its answer accepts nothing: the look runs and asks anew, or nothing is left to ask (v0.13.2)', async (t) => {
  const mend = (r) => {
    r.write('src/a.js', 'module.exports = (n) => `Hi, ${n ?? "you"}`;\n');
    r.commit('fix: null, by hand');
  };
  const r = await reviewCardRig(t, [reviewOf(TOKEN)]);
  answerQuestion({ root: r.root, phase: '5', id: 'ask-1', option: 2, by: 'pane', laneRunning: true });
  mend(r);
  const ctx = await reopened(t, r);
  const seen = answerCard(t, r.root, 'Stop here');
  // (a new critical in round 2: the card, never the old Go on)
  ctx.state.steps.review.rounds = 2;
  assert.equal(await runStep(ctx, 'review'), 'stopped');
  assert.equal(seen[0].id, 'ask-2');
  assert.ok(seen[0].details.some((d) => d.includes('the admin token is written to the log')), seen[0].details.join(' | '));
  assert.equal(ctx.state.steps.review.accepted, undefined);

  // the look is clean: the step ends, and the old card is not left waiting for nobody
  const c = await reviewCardRig(t, [clean]);
  mend(c);
  assert.equal(await runStep(await reopened(t, c), 'review'), 'done');
  assert.deepEqual(readQuestions(c.root, '5').filter((q) => q.state === 'open'), []);

  // Stop here stops, whatever changed
  const s = await reviewCardRig(t, [clean]);
  mend(s);
  answerQuestion({ root: s.root, phase: '5', id: 'ask-1', option: 3, by: 'pane', laneRunning: true });
  assert.equal(await runStep(await reopened(t, s), 'review'), 'stopped');
  assert.equal(byAgent(s, 'gsd-code-reviewer').length, 2);
});

test('security: a card that waited across a restart is answered for the verdict it showed, with no new audit before it (v0.13.2)', async (t) => {
  const open = (id) => `## OPEN_THREATS\n\n**threats_open:** 1\n\n### Open (blocking)\n\n| Threat ID | Category | Severity | Mitigation |\n|---|---|---|---|\n| ${id} | Spoofing | high | session check |\n`;
  const fix = { files: { 'src/a.js': 'module.exports = 1;\n' }, message: 'fix(05): T-5-01', result: 'T-5-01 — fixed abc1234' };
  const rig = async () => {
    const r = await gatesRig(t, { deps: crashAt('ask-1'), script: { audits: [open('T-5-01'), open('T-5-01'), open('T-5-02')], fixes: [fix] } });
    await assert.rejects(runStep(r.ctx, 'security'), /crash/);
    answerQuestion({ root: r.root, phase: '5', id: 'ask-1', option: 2, by: 'pane', laneRunning: true });
    return r;
  };
  const r = await rig();
  const ctx = await reopened(t, r);
  assert.equal(await runStep(ctx, 'security'), 'done');
  assert.equal(byAgent(r, 'gsd-security-auditor').length, 2);
  assert.equal(ctx.state.steps.security.accepted, 'ask-1');
  // the code changed since: the Go on accepts no threat of the new audit
  const c = await rig();
  c.write('src/b.js', 'module.exports = 2;\n');
  c.commit('feat: b, by hand');
  const other = await reopened(t, c);
  const seen = answerCard(t, c.root, 'Stop here');
  assert.equal(await runStep(other, 'security'), 'stopped');
  assert.deepEqual([seen[0].id, other.state.steps.security.accepted], ['ask-2', undefined]);
});

test('a session\'s card that waited across a restart is answered before another session starts; a question asked after a halt card reaches its session (v0.13.2)', async (t) => {
  const r = await gatesRig(t, { deps: crashAt('ask-1'), script: { reviews: [{ answer: { result: 'failed', isError: true, exitCode: 1 } }, { answer: { result: 'failed', isError: true, exitCode: 1 } }, clean] } });
  await assert.rejects(runStep(r.ctx, 'review'), /crash/);
  assert.equal(r.ctx.state.steps.review.halt, 'session');
  const ctx = await reopened(t, r);
  setTimeout(() => answerQuestion({ root: r.root, phase: '5', id: 'ask-1', option: 1, by: 'pane', laneRunning: true }), 1500);
  const from = r.lines.length;
  assert.equal(await runStep(ctx, 'review'), 'done');
  assert.equal(byAgent(r, 'gsd-code-reviewer').length, 3);
  const after = r.lines.slice(from).join('\n');
  assert.ok(after.indexOf('ask-1 (halt: session) answered') >= 0, after);
  assert.equal(readQuestions(r.root, '5').length <= 1, true);

  // ownerAsk on a record that still names a halt: the question has its waiter
  const q = await gatesRig(t);
  setStep(q.ctx.state, 'tests', { state: 'owner', halt: 'red', question: 'ask-9', session: { id: 'b4000000-0000-4000-8000-000000000001', key: '5-fix-full' } });
  await ownerAsk(q.ctx, { ownerQuestion: { question: 'Which greeting should the bot use?', context: 'Two styles fit.', options: [{ label: 'Formal', description: 'Hello, Ann', recommended: true }, { label: 'Casual', description: 'Hi, Ann' }] } }, { step: 'tests' });
  assert.deepEqual([q.ctx.state.steps.tests.state, q.ctx.state.steps.tests.halt], ['owner', undefined]);
});

// v0.13.2: a reviewer (or a verifier) that ended in good order and wrote nothing: the report of the round before was taken
// for its own, so a gap round's code was passed with no look at it
test('review, verify: a session that leaves the report of the round before as it was gets one fresh try, then its card (v0.13.2)', async (t) => {
  const earlier = (x) => {
    x.write(REVIEW, clean.text);
    x.write(`${REL}/05-VERIFICATION.md`, verification('gaps_found').text);
    x.commit('docs: the reports of the round before');
  };
  const nothing = { answer: { result: 'No problems found.' } };
  const fix = { files: { 'src/a.js': 'module.exports = (n) => `Hi, ${n}`;\n' }, message: 'fix(05): CR-01 null', result: 'CR-01 — fixed abc1234' };
  const r = await gatesRig(t, { setup: earlier, script: { reviews: [nothing, reviewOf(finding('CR-01', 'greet crashes on null')), clean], fixes: [fix], verifications: [nothing, verification('passed')] } });
  assert.equal(await runStep(r.ctx, 'review'), 'done');
  assert.equal(fixers(r).length, 1, 'the critical of the second session reaches the fixer');
  assert.ok(r.lines.some((l) => l.includes("reviewer session ended and wrote no report (the one there is the run before's)")), r.lines.join('\n'));
  assert.equal(await runStep(r.ctx, 'verify'), 'done');
  assert.equal(byAgent(r, 'gsd-verifier').length, 2);
  // twice, with no report at all as well: the card, never a failed build
  const n = await gatesRig(t, { script: { reviews: [nothing, nothing] } });
  const seen = answerCard(t, n.root, 'Stop here');
  assert.equal(await runStep(n.ctx, 'review'), 'stopped');
  assert.match(seen[0].question, /a step of the build failed twice/);
  assert.match(seen[0].context, /it ended but wrote no report/);
});

test('verify: passed ends; gaps start a gap round through the slicer, at most gap_rounds', async (t) => {
  const gap = compactPlan({ id: '05-03', files: ['src/c.js'], extra: ['gap_closure: true'] });
  const r = await gatesRig(t, {
    script: { verifications: [verification('passed')] },
    setup: (x) => {
      for (const [id, file] of [['05-01', 'src/a.js'], ['05-02', 'src/b.js']]) {
        x.write(`${REL}/${id}-PLAN.md`, compactPlan({ id, files: [file], reqs: [id === '05-01' ? 'DEMO-01' : 'DEMO-02'] }));
        x.write(`${REL}/${id}-SUMMARY.md`, summaryText({ phaseSlug: '05-demo', plan: id }));
      }
      x.commit('docs: plans and summaries');
    },
  });
  assert.equal(await runStep(r.ctx, 'verify'), 'done');
  const [v] = byAgent(r, 'gsd-verifier');
  assert.ok(v.stdin.startsWith('Verify phase 5 goal achievement.'));
  for (const s of [`Phase directory: ${REL}`, 'Phase goal: Ship the demo', 'Phase requirement IDs: DEMO-01, DEMO-02', 'Create VERIFICATION.md.']) assert.ok(v.stdin.includes(s), s);
  assert.equal(v.argv[v.argv.indexOf('--effort') + 1], 'xhigh');
  assert.equal(r.git('log', '-1', '--format=%s'), 'docs(phase-5): verification');

  r.a.set({ verifications: [verification('gaps_found'), verification('gaps_found')], plans: { [`${REL}/05-03-PLAN.md`]: gap } });
  const { ctx } = r;
  adoptRound(ctx, { round: 0 });
  for (const s of ['slice', 'build', 'review']) setStep(ctx.state, s, { state: 'done' });
  delete ctx.state.steps.verify;
  assert.equal(await runStep(ctx, 'verify'), 'gap');
  const slicer = r.f.calls().find((c) => c.stdin.startsWith('You are the slicer'));
  assert.match(slicer.stdin, /## Gap round/);
  assert.equal(r.git('log', '-1', '--format=%s'), 'docs(phase-5): gap slices (round 1)');
  assert.deepEqual([ctx.state.round, Object.keys(ctx.state.slices), ctx.state.gapRounds, ctx.state.roundBase], [1, ['05-03'], 1, r.git('rev-parse', 'HEAD')]);
  assert.deepEqual([ctx.state.steps.build, ctx.state.steps.review, ctx.state.steps.verify, ctx.state.step], [undefined, undefined, undefined, 'build']);
  assert.equal(ctx.state.steps.slice.state, 'done');

  const seen = answerCard(t, r.root, 'Go on');
  assert.equal(await runStep(ctx, 'verify'), 'done');
  assert.match(seen[0].question, /the check against the phase goals still finds gaps/);
  assert.equal(ctx.state.gapRounds, 1);
});

// v0.13.2: the record said verified, so no verifier ran: a report gone stale while the step stood stopped (a gap mended by
// hand), one whose frontmatter is no YAML, or one with a status GSD does not know failed every resume again, until
// somebody edited the build's state.
async function readsRig(t, { reads, reports = [], state = null }) {
  const h = { reads: [...reads] };
  const gsd = (args, { json = true } = {}) => {
    if (args[0] === 'verification' && h.reads.length) {
      const s = h.reads.shift();
      if (s instanceof Error) throw s;
      return { status: s };
    }
    const core = gsdCoreDir(h.root);
    return json ? runGsdJson(core, args, { cwd: h.root }) : gsdText(core, h.root, args);
  };
  const r = await gatesRig(t, { script: { verifications: reports.map(verification) }, setup: (x) => {
    h.root = x.root;
    x.write(`${REL}/05-VERIFICATION.md`, verification('gaps_found').text);
    x.commit('docs(phase-5): verification');
  }, deps: { gsd } });
  if (state) setStep(r.ctx.state, 'verify', state);
  r.ctx.save();
  return { ...r, h, verifiers: () => byAgent(r, 'gsd-verifier') };
}
// what GSD 1.25 answers a report with a status outside its set (exit 1), as runGsdJson throws it
const REFUSED = () => new Error('Command failed: node gsd-tools.cjs verification status .planning/phases/05-demo --raw\nError: Verification report "05-VERIFICATION.md" has status "partial", which is outside the closed set — accepted values: passed | gaps_found | human_needed. Recovery: set the report\'s frontmatter `status:` to one of passed | gaps_found | human_needed, or delete the report and re-run the phase\'s verification.\n');
test('verify: a report of the run before that reads stale, unparseable or with a status GSD refuses is verified again on a resume (v0.13.2)', async (t) => {
  const refused = REFUSED();
  for (const read of ['stale', 'unparseable', refused]) {
    const r = await readsRig(t, { reads: [read], reports: ['passed'], state: { state: 'stopped', halt: 'verify', phase: 'verified' } });
    assert.equal(await runStep(r.ctx, 'verify'), 'done', r.lines.join('\n'));
    assert.equal(r.verifiers().length, 1);
    assert.deepEqual(readQuestions(r.root, '5'), []);
  }
});

test('verify: a report just written that GSD cannot read is written once more, the verifier told why; then the step fails and a resume verifies again (v0.13.2)', async (t) => {
  const r = await readsRig(t, { reads: ['unparseable', 'unparseable'], reports: ['passed', 'passed', 'passed'] });
  await assert.rejects(runStep(r.ctx, 'verify'), /^Error: verification status unparseable$/);
  assert.equal(r.verifiers().length, 2);
  assert.match(r.verifiers()[1].stdin, /its status reads as unparseable\. Write it again: its frontmatter must be valid YAML/);
  assert.equal(await runStep(r.ctx, 'verify'), 'done');
  assert.equal(r.verifiers().length, 3);
  // a status GSD exits on is a failed build in turbo's words, never an unexpected error
  const p = await readsRig(t, { reads: [REFUSED(), REFUSED()], reports: ['passed', 'passed'] });
  await assert.rejects(runStep(p.ctx, 'verify'), (err) => err instanceof BuildFailed && err.message === 'verification status invalid (status "partial")');
  assert.match(p.verifiers()[1].stdin, /its status reads as invalid \(status "partial"\)\. Write it again/);
  // any other error of gsd-tools says nothing about the report
  const other = await readsRig(t, { reads: [new Error('gsd-tools verification status timed out after 60 s')], reports: ['passed'] });
  await assert.rejects(runStep(other.ctx, 'verify'), /^Error: gsd-tools verification status timed out after 60 s$/);
});

test('verify at the gap-round limit: Try again is one more gap round, never the same check again (B5 A/B: it looped)', async (t) => {
  const gap = compactPlan({ id: '05-04', files: ['src/d.js'], extra: ['gap_closure: true'] });
  const r = await gatesRig(t, {
    script: { verifications: [verification('gaps_found')], plans: { [`${REL}/05-04-PLAN.md`]: gap } },
    setup: (x) => {
      x.write(`${REL}/05-01-PLAN.md`, compactPlan({ id: '05-01', files: ['src/a.js'], reqs: ['DEMO-01', 'DEMO-02'] }));
      x.write(`${REL}/05-01-SUMMARY.md`, summaryText({ phaseSlug: '05-demo', plan: '05-01' }));
      x.commit('docs: plan and summary');
    },
  });
  const { ctx } = r;
  adoptRound(ctx, { round: 0 });
  for (const s of ['slice', 'build', 'review']) setStep(ctx.state, s, { state: 'done' });
  ctx.state.gapRounds = 1;
  ctx.save();
  const seen = answerCard(t, r.root, 'Try again');
  assert.equal(await runStep(ctx, 'verify'), 'gap');
  assert.equal(seen[0].options[0].description, 'the build runs one more round of fixes for the gaps, then checks again');
  assert.equal(byAgent(r, 'gsd-verifier').length, 1);
  assert.equal(ctx.state.gapRounds, 2);
  assert.match(r.f.calls().find((c) => c.stdin.startsWith('You are the slicer')).stdin, /## Gap round/);
});

// #5 (a milestone adopted while a phase was verifying): plain GSD's executed plans, each over the size limit with a
// directory and a planning file in its list, were linted as slices in the gap round; the slicer cannot rewrite them
test('a gap round in an adopted phase: plain GSD\'s executed plans are not checked as slices, no revision and no card (#5)', async (t) => {
  const gap = compactPlan({ id: '05-03', files: ['src/c.js'], extra: ['gap_closure: true'] });
  const r = await gatesRig(t, {
    script: { verifications: [verification('gaps_found')], plans: { [`${REL}/05-03-PLAN.md`]: gap } },
    setup: (x) => {
      for (const [id, req] of [['05-01', 'DEMO-01'], ['05-02', 'DEMO-02']]) {
        x.write(`${REL}/${id}-PLAN.md`, compactPlan({ id, files: [`src/${id}.js`, 'src/', '.planning/STATE.md'], reqs: [req], extra: [`# ${'p'.repeat(9000)}`] }));
        x.write(`${REL}/${id}-SUMMARY.md`, summaryText({ phaseSlug: '05-demo', plan: id }));
      }
      x.commit('docs: plain GSD plans and summaries');
    },
  });
  const seen = answerCard(t, r.root, 'Stop here');
  const { ctx } = r;
  adoptRound(ctx, { round: 0 });
  for (const s of ['slice', 'build', 'review']) setStep(ctx.state, s, { state: 'done' });
  ctx.save();
  assert.equal(await runStep(ctx, 'verify'), 'gap');
  assert.deepEqual(seen, []);
  assert.equal(r.f.calls().filter((c) => c.argv.includes('--resume')).length, 0);
  assert.equal(r.git('log', '-1', '--format=%s'), 'docs(phase-5): gap slices (round 1)');
  assert.deepEqual(Object.keys(ctx.state.slices), ['05-03']);
});

// #5: Try again starts a new slicer from the committed plans; a problem in a committed plan it was told to leave as it
// is (plain GSD's gap plan, not executed yet) ends the same way every time
test('the slices card never recommends Try again when no problem is in what the round writes: no revision, Go on first (#5)', async (t) => {
  const gap = compactPlan({ id: '05-03', files: ['src/c.js'], extra: ['gap_closure: true'] });
  const r = await gatesRig(t, {
    script: { verifications: [verification('gaps_found')], plans: { [`${REL}/05-03-PLAN.md`]: gap } },
    setup: (x) => {
      x.write(`${REL}/05-01-PLAN.md`, compactPlan({ id: '05-01', files: ['src/a.js'], reqs: ['DEMO-01', 'DEMO-02'] }));
      x.write(`${REL}/05-01-SUMMARY.md`, summaryText({ phaseSlug: '05-demo', plan: '05-01' }));
      x.write(`${REL}/05-02-PLAN.md`, compactPlan({ id: '05-02', files: ['src/b.js', 'src/'], extra: ['gap_closure: true'] }));
      x.commit('docs: plain GSD plans, a gap plan not executed yet');
    },
  });
  const seen = answerCard(t, r.root, 'Go on');
  const { ctx } = r;
  adoptRound(ctx, { round: 0 });
  for (const s of ['slice', 'build', 'review']) setStep(ctx.state, s, { state: 'done' });
  ctx.save();
  assert.equal(await runStep(ctx, 'verify'), 'gap');
  assert.equal(r.f.calls().filter((c) => c.argv.includes('--resume')).length, 0, 'the slicer is never asked to fix a plan it must leave alone');
  assert.deepEqual(seen[0].options.map((o) => [o.label, o.recommended]), [['Go on', true], ['Try again', false], ['Stop here', false]]);
  assert.match(seen[0].question, /writing the plan again cannot fix/);
  assert.ok(seen[0].details.some((d) => d.startsWith('05-02 files: src/')), JSON.stringify(seen[0].details));
  assert.deepEqual(Object.keys(ctx.state.slices).sort(), ['05-02', '05-03']);
});

test('security: by the phase\'s signal; the auditor\'s verdict becomes SECURITY.md', async (t) => {
  // #23: only a phase whose files are all documentation, tests, styles or assets skips it
  const neutral = await gatesRig(t, { code: 'docs/a.md' });
  assert.equal(await runStep(neutral.ctx, 'security'), 'skipped');
  assert.equal(neutral.ctx.state.steps.security.why, needsSecurity(readPhaseInfo(neutral.root, '5'), { files: ['docs/a.md'] }).why);

  const auth = (x) => {
    x.write(`${REL}/05-01-PLAN.md`, compactPlan({ id: '05-01', files: ['src/auth/session.js'] }));
    x.commit('docs: auth plan');
  };
  const SECURED = '## SECURED\n\n**Phase:** 5\n**threats_open:** 0\n';
  const OPEN = '## OPEN_THREATS\n\n**threats_open:** 1\n\n### Open (blocking)\n\n| Threat ID | Category | Severity | Mitigation |\n|---|---|---|---|\n| T-5-01 | Spoofing | high | session check |\n';
  const fix = { files: { 'src/auth/session.js': 'module.exports = 1;\n' }, message: 'fix(05): T-5-01 session check', result: 'T-5-01 — fixed abc1234' };
  const a = await gatesRig(t, { script: { audits: [SECURED] }, setup: auth });
  assert.equal(await runStep(a.ctx, 'security'), 'done');
  const [audit] = byAgent(a, 'gsd-security-auditor');
  assert.equal(audit.argv[audit.argv.indexOf('--effort') + 1], 'xhigh');
  assert.ok(audit.stdin.includes('<config>asvs_level: 1, block_on: high</config>'));
  assert.ok(audit.stdin.includes('register_authored_at_plan_time: false — Retroactive-STRIDE'));
  const report = fs.readFileSync(path.join(a.phaseDir, '05-SECURITY.md'), 'utf8');
  assert.match(report, /^threats_open: 0$/m);
  assert.match(report, /^status: secured$/m);
  assert.ok(report.includes(SECURED.trim()));
  assert.equal(a.git('log', '-1', '--format=%s'), 'docs(phase-5): security audit');

  const b = await gatesRig(t, { script: { audits: [OPEN, SECURED], fixes: [fix] }, setup: auth });
  assert.equal(await runStep(b.ctx, 'security'), 'done');
  assert.match(fixers(b)[0].stdin, /Fix exactly these: T-5-01;/);

  const c = await gatesRig(t, { script: { audits: [OPEN, OPEN], fixes: [fix] }, setup: auth });
  const seenC = answerCard(t, c.root, 'Stop here');
  assert.equal(await runStep(c.ctx, 'security'), 'stopped');
  assert.match(seenC[0].question, /the security check still finds an open threat/);

  const d = await gatesRig(t, { script: { audits: ['## ESCALATE\n\nNeeds a person.\n'] }, setup: auth });
  const seenD = answerCard(t, d.root, 'Go on');
  assert.equal(await runStep(d.ctx, 'security'), 'done');
  assert.equal(fixers(d).length, 0);
  assert.match(seenD[0].question, /security check/);
});

// #23: a phase serving private data that no word of its goal or criteria named skipped the audit
test('security: with no signal the audit still runs for a phase that changed code, and the log says why (#23)', async (t) => {
  const r = await gatesRig(t, { script: { audits: ['## SECURED\n\n**threats_open:** 0\n'] } });
  assert.equal(await runStep(r.ctx, 'security'), 'done');
  const [audit] = byAgent(r, 'gsd-security-auditor');
  assert.ok(audit.stdin.includes('- src/a.js'), audit.stdin);
  assert.ok(r.lines.some((l) => l.includes('security: no auth, private data or cross-user signal, but code file "src/a.js": the audit runs unless every planned or changed file is documentation, a test, a style or an asset')), r.lines.join('\n'));
});

test('security: while GSD\'s own workflow.security_enforcement is on the audit runs whatever the signals (B5 demo: GSD\'s verify-work needs SECURITY.md)', async (t) => {
  const enforce = (value) => (x) => {
    x.write('.planning/config.json', `${JSON.stringify({ workflow: { security_enforcement: value } })}\n`);
    x.commit('chore: GSD security switch');
  };
  const on = await gatesRig(t, { script: { audits: ['## SECURED\n\n**threats_open:** 0\n'] }, setup: enforce(true), code: 'docs/a.md' });
  assert.equal(needsSecurity(readPhaseInfo(on.root, '5'), { files: ['docs/a.md'] }).yes, false);
  assert.equal(await runStep(on.ctx, 'security'), 'done');
  assert.equal(byAgent(on, 'gsd-security-auditor').length, 1);
  assert.match(fs.readFileSync(path.join(on.phaseDir, '05-SECURITY.md'), 'utf8'), /^threats_open: 0$/m);

  const off = await gatesRig(t, { setup: enforce(false), code: 'docs/a.md' });
  assert.equal(await runStep(off.ctx, 'security'), 'skipped');
  assert.equal(byAgent(off, 'gsd-security-auditor').length, 0);
});

test('security: OPEN_THREATS with threats_open 0 (only threats below block_on) passes, as GSD\'s gate does (B5 demo: a fixer with nothing to fix, then a card, again and again)', async (t) => {
  const LOW = '## OPEN_THREATS\n\n**threats_open:** 0\n\n### Open (non-blocking, below block_on)\n\n| Threat ID | Category | Severity | Mitigation |\n|---|---|---|---|\n| T-5-05 | Tampering | low | escape control characters |\n';
  const r = await gatesRig(t, { script: { audits: [LOW] }, setup: (x) => {
    x.write(`${REL}/05-01-PLAN.md`, compactPlan({ id: '05-01', files: ['src/auth/session.js'] }));
    x.commit('docs: auth plan');
  } });
  assert.equal(await runStep(r.ctx, 'security'), 'done');
  assert.equal(byAgent(r, 'gsd-security-auditor').length, 1);
  assert.equal(fixers(r).length, 0);
  assert.deepEqual(readQuestions(r.root, '5'), []);
  const report = fs.readFileSync(path.join(r.phaseDir, '05-SECURITY.md'), 'utf8');
  assert.match(report, /^threats_open: 0$/m);
  assert.match(report, /^status: secured$/m);
  assert.ok(report.includes('T-5-05'));
});

// v0.13.2: an OPEN_THREATS verdict whose count was written in another form (bold, backticks, a table under another
// title) was read as 0 open threats, and an open verdict with 0 is secured: SECURITY.md said so, no fixer, no card, and the
// phase closed on a blocking threat its own report named.
const ROWS = '| Threat ID | Category | Severity | Mitigation |\n|---|---|---|---|\n| T-5-01 | Spoofing | high | session check |\n';
const OPEN1 = '## OPEN_THREATS\n\n**threats_open:** 1\n\n### Open (blocking)\n\n| Threat ID | Category | Severity | Mitigation |\n|---|---|---|---|\n| T-5-01 | Spoofing | high | session check |\n';
// v0.13.2: Try again ran the audit alone on the same code, and a kinder answer closed a threat two audits had confirmed
test('security: Try again on a threat still open runs the fixer before the next audit (v0.13.2)', async (t) => {
  const fix = (n) => ({ files: { 'src/a.js': `module.exports = ${n};\n` }, message: `fix(05): T-5-01 ${n}`, result: 'T-5-01 — fixed abc1234' });
  const r = await gatesRig(t, { script: { audits: [OPEN1, OPEN1, '## SECURED\n\n**threats_open:** 0\n'], fixes: [fix(1), fix(2)] } });
  const seen = answerCard(t, r.root, 'Try again');
  assert.equal(await runStep(r.ctx, 'security'), 'done');
  assert.equal(seen.length, 1);
  assert.deepEqual(r.a.acts().map((x) => x.role), ['gsd-security-auditor', 'fixer', 'gsd-security-auditor', 'fixer', 'gsd-security-auditor']);
  assert.match(fixers(r)[1].stdin, /Fix exactly these: T-5-01;/);
});

// v0.13.2: the only blocking threat was a key rotation on the server: a fixer that changed nothing, a retest, a second
// audit, and a card that recommended the same once more
test('security: a fixer that changes nothing goes to the card at once; it recommends Go on only for threats the fixer says wait for a live step (v0.13.2)', async (t) => {
  for (const [why, recommended] of [['the key must be rotated on the production server', 'Go on'], ['the cause was not found', 'Try again']]) {
    const r = await gatesRig(t, { script: { audits: [OPEN1, '## SECURED\n\n**threats_open:** 0\n'], fixes: [{ result: `T-5-01 — not fixed: ${why}` }] } });
    const seen = answerCard(t, r.root, 'Stop here');
    assert.equal(await runStep(r.ctx, 'security'), 'stopped');
    assert.equal(byAgent(r, 'gsd-security-auditor').length, 1, 'no second audit of the same code');
    assert.equal(r.lines.some((l) => /tests red|the retest/.test(l)), false);
    assert.match(seen[0].context, /The fixer changed nothing/);
    assert.equal(seen[0].options.find((o) => o.recommended).label, recommended, why);
  }
});

test('security: OPEN_THREATS is never read as secured for the form its count or its table has (v0.13.2)', () => {
  const read = (body) => {
    const v = securityVerdict(`## OPEN_THREATS\n\n${body}`);
    return v && [v.status, v.threatsOpen, v.blocking.join()];
  };
  assert.deepEqual(read('**threats_open:** 1\n'), ['open', 1, '']);
  assert.deepEqual(read('threats_open: **1**\n'), ['open', 1, '']);
  assert.deepEqual(read('`threats_open`: 1\n'), ['open', 1, '']);
  assert.deepEqual(read('One blocking threat (`threats_open` = 1).\n'), ['open', 1, '']);
  assert.deepEqual(read('| Field | Value |\n|---|---|\n| threats_open | 2 |\n'), ['open', 2, '']);
  assert.deepEqual(read(`### Open threats (blocking)\n\n${ROWS}`), ['open', 1, 'T-5-01']);
  assert.deepEqual(read(`**Open (blocking)**\n\n${ROWS}`), ['open', 1, 'T-5-01']);
  // a written 0 beside a blocking row: the row counts
  assert.deepEqual(read(`threats_open: 0\n\n### Open (blocking)\n\n${ROWS}`), ['open', 1, 'T-5-01']);
  // neither a count nor a row: no verdict, and no report is made of it
  assert.equal(read('One threat is open: the session is never checked.\n'), null);
  assert.equal(securityReport({ phase: '5', slug: 'demo', verdict: '## OPEN_THREATS\n\nOne threat is open.\n', asvs: '1' }), null);
  // below the threshold alone, as GSD's gate has it
  assert.deepEqual(read(`threats_open: **0**\n\n### Open (non-blocking, below block_on)\n\n${ROWS}`), ['secured', 0, '']);
});

test('security: OPEN_THREATS with no count and no table runs the audit once more; twice, the owner is asked, never a secured report (v0.13.2)', async (t) => {
  const PROSE = '## OPEN_THREATS\n\nOne threat is open: the session is never checked.\n';
  const a = await gatesRig(t, { script: { audits: [PROSE, '## SECURED\n\n**threats_open:** 0\n'] } });
  assert.equal(await runStep(a.ctx, 'security'), 'done');
  assert.equal(byAgent(a, 'gsd-security-auditor').length, 2);
  const b = await gatesRig(t, { script: { audits: [PROSE, PROSE] } });
  const seen = answerCard(t, b.root, 'Stop here');
  assert.equal(await runStep(b.ctx, 'security'), 'stopped');
  assert.match(seen[0].question, /the security check gave no result twice/);
  assert.equal(fs.existsSync(path.join(b.phaseDir, '05-SECURITY.md')), false);
});

// v0.8.1 (live run 2026-11-12, phase 36: «a gate's verdict was replaced by a remark and a halt card with a false
// statement went to the owner»)
test('security: a remark after the verdict does not replace it; the report holds the register', async (t) => {
  const auth = (x) => {
    x.write(`${REL}/05-01-PLAN.md`, compactPlan({ id: '05-01', files: ['src/auth/session.js'] }));
    x.commit('docs: auth plan');
  };
  const VERDICT = '## OPEN_THREATS\n\n**threats_open:** 0\n\n| Threat ID | Category | Severity |\n|---|---|---|\n| T-5-26 | Tampering | medium |\n';
  const a = await gatesRig(t, { script: { audits: [{ texts: [VERDICT], result: 'A background command I had started timed out; the verdict above stands.' }] }, setup: auth });
  assert.equal(await runStep(a.ctx, 'security'), 'done');
  const report = fs.readFileSync(path.join(a.phaseDir, '05-SECURITY.md'), 'utf8');
  assert.match(report, /^status: secured$/m);
  assert.ok(report.includes('| T-5-26 | Tampering | medium |'), 'the register, not the remark');
  assert.ok(!report.includes('timed out'));
  assert.equal(readQuestions(a.root, '5').length, 0);
  assert.match(fs.readFileSync(path.join(a.root, '.planning', 'turbo', 'logs', 'supervisor.log'), 'utf8'), /security: the verdict is taken from an earlier message of the auditor/);
  assert.equal(resultWith({ messages: ['## SECURED\nfirst', 'chat'], result: '## ESCALATE\nlast' }, /^##\s*(?:SECURED|ESCALATE)\b/m), '## ESCALATE\nlast');
  assert.equal(resultWith({ messages: ['chat'], result: 'more chat' }, /^##\s*SECURED\b/m), null);
});

test('security: an answer with no verdict writes nothing and runs once more; twice, the card says so', async (t) => {
  const auth = (x) => {
    x.write(`${REL}/05-01-PLAN.md`, compactPlan({ id: '05-01', files: ['src/auth/session.js'] }));
    x.commit('docs: auth plan');
  };
  const SECURED = '## SECURED\n\n**threats_open:** 0\n';
  const a = await gatesRig(t, { script: { audits: ['I looked around and it seems fine.', SECURED] }, setup: auth });
  assert.equal(await runStep(a.ctx, 'security'), 'done');
  assert.equal(byAgent(a, 'gsd-security-auditor').length, 2);
  assert.equal(readQuestions(a.root, '5').length, 0, 'no card for one answer without a verdict');
  assert.match(fs.readFileSync(path.join(a.phaseDir, '05-SECURITY.md'), 'utf8'), /^status: secured$/m);

  const b = await gatesRig(t, { script: { audits: ['Nothing to say.', 'Still nothing.', SECURED] }, setup: auth });
  const seen = answerCard(t, b.root, 'Try again');
  assert.equal(await runStep(b.ctx, 'security'), 'done');
  assert.equal(seen[0].question, 'Phase 5: the security check gave no result twice. What should the build do?');
  assert.equal(seen[0].context, 'Its answer held no result both times; nothing was checked.');
  assert.equal(byAgent(b, 'gsd-security-auditor').length, 3);
  assert.equal(fixers(b).length, 0, 'no fixer for an audit that gave no verdict');
});

test('the review, verify and security cards say what they halted on', async (t) => {
  const auth = (x) => {
    x.write(`${REL}/05-01-PLAN.md`, compactPlan({ id: '05-01', files: ['src/auth/session.js'] }));
    x.commit('docs: auth plan');
  };
  const d = await gatesRig(t, { script: { audits: ['## ESCALATE\n\n**threats_open:** 1\n\n### Open (blocking)\n\n| Threat ID | Category |\n|---|---|\n| T-5-24 | Spoofing |\n'] }, setup: auth });
  const seen = answerCard(t, d.root, 'Go on');
  assert.equal(await runStep(d.ctx, 'security'), 'done');
  assert.equal(seen[0].question, 'Phase 5: the security check found something it cannot close by itself and hands the decision to you. What should the build do?');
  assert.match(seen[0].context, /^Open threats that block the phase: 1\. No fix was tried\./);
  assert.deepEqual(seen[0].details, ['verdict: escalate, threats_open 1', 'blocking: T-5-24', `report: ${REL}/05-SECURITY.md`]);
  assert.equal(seen[0].header, 'Security');
});

// v0.8.1 (live run 2026-11-13: the controller's «Дальше» on a verify card was logged «accepted by the owner»)
test('a Go on from the owner\'s assistant is on record as such: the card names the open goals, the uat skip says who accepted them', async (t) => {
  const gaps = { path: `${REL}/05-VERIFICATION.md`, text: '---\nphase: 05-demo\nstatus: gaps_found\nscore: 1/3 must-haves verified\ngaps:\n  - truth: "the release is live on the server"\n    status: failed\n    reason: "live step not run"\n  - truth: "the keys are rotated"\n    status: failed\n    reason: "live step not run"\n---\n\n# Verification\n' };
  const r = await gatesRig(t, {
    script: { verifications: [gaps] },
    setup: (x) => {
      x.write(`${REL}/05-01-PLAN.md`, compactPlan({ id: '05-01', files: ['src/a.js'], reqs: ['DEMO-01', 'DEMO-02'] }));
      x.write(`${REL}/05-01-SUMMARY.md`, summaryText({ phaseSlug: '05-demo', plan: '05-01' }));
      x.commit('docs: plan and summary');
    },
  });
  const { ctx } = r;
  adoptRound(ctx, { round: 0 });
  for (const s of ['slice', 'build', 'review']) setStep(ctx.state, s, { state: 'done' });
  ctx.state.gapRounds = 1;
  ctx.save();
  const seen = [];
  every(t, () => {
    const q = readQuestions(r.root, '5').find((x) => x.state === 'open');
    if (!q) return false;
    seen.push(q);
    answerQuestion({ root: r.root, phase: '5', id: q.id, option: 2, by: 'agent', laneRunning: true });
    return true;
  });
  assert.equal(await runStep(ctx, 'verify'), 'done');
  assert.match(seen[0].context, /^Goals not met: 2\. Extra rounds of work so far: 1\./);
  assert.deepEqual(seen[0].details, ['score: 1/3 must-haves verified', 'failed: the release is live on the server', 'failed: the keys are rotated', `report: ${REL}/05-VERIFICATION.md`]);
  assert.deepEqual([ctx.state.steps.verify.accepted, ctx.state.steps.verify.acceptedBy], [seen[0].id, 'agent']);
  // v0.11.2: the gaps accepted, each its status and truth (a later report with only these is covered by the Go on)
  assert.deepEqual(ctx.state.steps.verify.acceptedGaps, [{ status: 'failed', truth: 'the release is live on the server' }, { status: 'failed', truth: 'the keys are rotated' }]);
  const log = fs.readFileSync(path.join(r.root, '.planning', 'turbo', 'logs', 'supervisor.log'), 'utf8');
  assert.match(log, /ask-1 \(halt: verify\) answered by the owner's assistant, not by the owner: go on/);
  assert.equal(await runStep(ctx, 'uat'), 'skipped');
  assert.equal(ctx.state.steps.uat.why, `verification gaps accepted by the owner's assistant, not by the owner (2 goal(s) stay open in ${REL}/05-VERIFICATION.md): nothing to check by hand`);
  // v0.9.2: the accepted open goals reach the owner's request file (a live run, phase 35, 2026-11-11 23:09Z: the skip
  // left no checklist for the live half at all; the open truths lived only in VERIFICATION.md and the build state)
  const own = fs.readFileSync(path.join(r.root, '.planning', 'turbo', 'run', 'p5-owner.md'), 'utf8');
  assert.match(own, /^# Phase 5: goals accepted as open/m);
  assert.match(own, /^- \[ \] the release is live on the server$/m);
  assert.match(own, /^- \[ \] the keys are rotated$/m);
  assert.ok(own.includes(`${REL}/05-VERIFICATION.md`), own);
  assert.ok(own.includes("accepted by the owner's assistant, not by the owner"), own);
  assert.equal(whoAnswered('pane'), 'by the owner');
  assert.equal(whoAnswered('session'), 'by the owner');
  assert.equal(whoAnswered('auto'), 'by turbo itself');
  assert.equal(whoAnswered(null), 'on its card');
  // the owner's alone stay the owner's: an assistant's answer parks no phase
  assert.throws(() => answerQuestion({ root: r.root, phase: '5', id: 'nope', option: 1, by: 'robot', laneRunning: true }), /unknown channel robot/);
});

// v0.11.7 (live run 2026-12-04): the verifier called its one failed truth intentional and printed GSD's override; gap
// round 1's slicer asked the owner, who chose «accept as is» in Telegram, and nothing wrote the override: the next
// verification listed the same gap (overrides_applied: 0) and a card recommended one more round
const GAP_TRUTH = "The greeting speaks the visitor's language";
const gapReport = { path: `${REL}/05-VERIFICATION.md`, text: `---\nphase: 05-demo\nstatus: gaps_found\nscore: 1/2 must-haves verified\ngaps:\n  - truth: "${GAP_TRUTH}"\n    status: failed\n    reason: "English only"\n---\n\n# Verification\n\n**This looks intentional.**\n` };
const ACCEPT_ASK = 'One gap is a choice.\n## OWNER QUESTION\nQuestion: The check says the greeting is in English only, as decided. Accept that as it is?\nContext: The greeting is English only on purpose; nothing else is missing.\nGaps: 1\nOptions:\n1. Accept as is — your consent is written into the check in your name, no new work (recommended) (accepts)\n2. Rework — add the other languages';
async function acceptRig(t) {
  const r = await gatesRig(t, {
    script: { verifications: [gapReport, gapReport], results: ['report written', ACCEPT_ASK, 'no slices: the owner accepts the gap'] },
    setup: (x) => {
      x.write(`${REL}/05-01-PLAN.md`, compactPlan({ id: '05-01', files: ['src/a.js'], reqs: ['DEMO-01', 'DEMO-02'] }));
      x.write(`${REL}/05-01-SUMMARY.md`, summaryText({ phaseSlug: '05-demo', plan: '05-01' }));
      x.commit('docs: plan and summary');
    },
  });
  adoptRound(r.ctx, { round: 0 });
  for (const s of ['slice', 'build', 'review']) setStep(r.ctx.state, s, { state: 'done' });
  // rounds left after the first: an accepted gap must not start one more by itself
  r.ctx.config.gap_rounds = 2;
  r.ctx.save();
  return r;
}
const slicers = (r) => r.f.calls().filter((c) => c.stdin.startsWith('You are the slicer'));

test('verify: the owner\'s accept on a gap round\'s card is written into the report as GSD\'s override and committed; the gap then asks no round more (v0.11.7)', async (t) => {
  const r = await acceptRig(t);
  const { ctx } = r;
  const refused = [];
  every(t, () => {
    const q = readQuestions(r.root, '5').find((x) => x.state === 'open');
    if (!q) return false;
    const k = q.options.findIndex((o) => o.label === 'Accept as is') + 1;
    // an agent's answer accepts no deviation: refused before anything is recorded
    try {
      answerQuestion({ root: r.root, phase: '5', id: q.id, option: k, by: 'agent', laneRunning: true });
    } catch (err) {
      refused.push(err.message);
    }
    answerQuestion({ root: r.root, phase: '5', id: q.id, option: k, by: 'telegram', laneRunning: true });
    return true;
  });
  assert.equal(await runStep(ctx, 'verify'), 'gap');
  assert.match(refused[0] ?? '', /accepting these gaps as they are is the owner's own decision/);
  const slicer = slicers(r)[0].stdin;
  assert.ok(slicer.includes('ask with "Gaps: <its numbers in the report\'s gaps list>" after Context and "(accepts)" ending the accepting option.'), slicer);
  const at = liveAnswer(readAnswers(r.root, '5'), 'ask-1').at;
  const report = fs.readFileSync(path.join(r.root, ...gapReport.path.split('/')), 'utf8');
  assert.ok(report.includes(`reason: "English only"\noverrides:\n  - must_have: "${GAP_TRUTH}"\n    reason: "The greeting is English only on purpose; nothing else is missing."\n    accepted_by: "owner (telegram, ask-1)"\n    accepted_at: "${at}"\n---\n`), report);
  assert.equal(r.git('status', '--porcelain', '--', gapReport.path), '', 'the override is committed');
  assert.equal(r.git('log', '-1', '--format=%s'), 'docs(phase-5): the owner accepts 1 verification gap as it is (ask-1)');
  assert.deepEqual(ctx.state.gapOverrides, [{ truth: GAP_TRUTH, card: 'ask-1', by: 'telegram', at }]);
  assert.ok(r.lines.some((l) => l.endsWith(`build: ask-1: the owner accepts 1 verification gap as it is (by telegram): written into ${gapReport.path} as GSD's override`)), r.lines.join('\n'));

  // the verifier still lists the gap (it did not honour the override): no round more by itself, and the card
  // recommends Go on, never another round that would ask the owner the same
  for (const s of ['build', 'review']) setStep(ctx.state, s, { state: 'done' });
  const seen = answerCard(t, r.root, 'Go on');
  assert.equal(await runStep(ctx, 'verify'), 'done');
  assert.equal(slicers(r).length, 1, 'no second gap round');
  assert.deepEqual(seen[0].options.map((o) => [o.label, o.recommended]), [['Go on', true], ['Try again', false], ['Stop here', false]]);
  assert.match(seen[0].question, /still lists only gaps you already accepted as they are/);
  assert.match(seen[0].context, /You already accepted them as they are/);
  assert.equal(ctx.state.steps.verify.accepted, seen[0].id);
});

// review of 0.11.7: the owner accepted the gap on the slicer's card, the verifier still listed it (status gaps_found),
// the verify card recommended Go on and the assistant answered so (--by agent). GSD's phase.complete reads the report's
// status alone, never its overrides, so it refuses such a phase (the strict fake does too): the close never reaches it.
// It asks the owner again instead, the smaller harm: gap round 2's slicer, or with gap_rounds 1 the unsigned card.
for (const rounds of [2, 1]) {
  test(`close in a checkout: gaps the owner accepted on a gap round's card, still gaps_found, after the assistant's Go on at the verify card: a gap round or the owner's card, never phase.complete (gap_rounds ${rounds}, review of 0.11.7)`, async (t) => {
    const called = [];
    const holder = {};
    const gsd = (args, { json = true } = {}) => {
      called.push(args.join(' '));
      const core = gsdCoreDir(holder.root);
      return json ? runGsdJson(core, args, { cwd: holder.root }) : gsdText(core, holder.root, args);
    };
    const r = await gatesRig(t, {
      deps: { gsd },
      script: { verifications: [gapReport, gapReport, gapReport], results: ['report written', ACCEPT_ASK, 'no slices: the owner accepts the gap', 'report written', ACCEPT_ASK, 'no slices again'] },
      setup: (x) => {
        holder.root = x.root;
        setStrictComplete(gsdCoreDir(x.root));
        x.write(`${REL}/05-01-PLAN.md`, compactPlan({ id: '05-01', files: ['src/a.js'], reqs: ['DEMO-01', 'DEMO-02'] }));
        x.write(`${REL}/05-01-SUMMARY.md`, summaryText({ phaseSlug: '05-demo', plan: '05-01' }));
        x.commit('docs: plan and summary');
      },
    });
    const { ctx } = r;
    adoptRound(ctx, { round: 0 });
    for (const s of ['slice', 'build', 'review']) setStep(ctx.state, s, { state: 'done' });
    ctx.config.gap_rounds = rounds;
    ctx.save();
    // every card answered so the run ends: Accept as is by the owner (Telegram), the verify card's Go on by the
    // assistant, any other card Stop here
    const seen = [];
    every(t, () => {
      const q = readQuestions(r.root, '5').find((x) => x.state === 'open' && !seen.some((y) => y.id === x.id));
      if (!q) return false;
      const k = (label) => q.options.findIndex((o) => o.label === label) + 1;
      if (k('Accept as is')) answerQuestion({ root: r.root, phase: '5', id: q.id, option: k('Accept as is'), by: 'telegram', laneRunning: true });
      else if (/still lists only gaps you already accepted/.test(q.question)) answerQuestion({ root: r.root, phase: '5', id: q.id, option: k('Go on'), by: 'agent', laneRunning: true });
      else answerQuestion({ root: r.root, phase: '5', id: q.id, option: q.options.length, by: 'pane', laneRunning: true });
      seen.push(q);
      return false;
    });
    assert.equal(await runStep(ctx, 'verify'), 'gap');
    for (const s of ['build', 'review']) setStep(ctx.state, s, { state: 'done' });
    assert.equal(await runStep(ctx, 'verify'), 'done');
    assert.equal(ctx.state.steps.verify.acceptedBy, 'agent');
    for (const s of ['security', 'uat', 'tests']) setStep(ctx.state, s, { state: 'done' });
    ctx.save();
    assert.equal(ctx.state.gapOverrides.length, 1, 'the owner accepted the gap on the slicer\'s card');
    if (rounds === 2) {
      assert.equal(await runStep(ctx, 'close'), 'gap');
      assert.equal(slicers(r).length, 2, 'gap round 2');
      assert.equal(ctx.state.gapRounds, 2);
    } else {
      assert.equal(await runStep(ctx, 'close'), 'stopped');
      assert.equal(slicers(r).length, 1);
      assert.match(seen.at(-1).question, /GSD will refuse to complete this phase/);
    }
    assert.equal(called.some((c) => c.startsWith('query phase.complete')), false, called.join(' | '));
    assert.doesNotMatch(fs.readFileSync(path.join(r.root, '.planning', 'ROADMAP.md'), 'utf8'), /^- \[x\] \*\*Phase 5/m);
    assert.notEqual(readLaneStatus(r.root, '5')?.status, 'done');
    assert.ok(r.lines.some((l) => /accepted by the owner's assistant, not by the owner: that signs nothing/.test(l)), r.lines.join('\n'));
  });
}

test('the strict fake refuses phase.complete as GSD does while the report is not passed (review of 0.11.7)', async (t) => {
  const r = await gatesRig(t, { setup: (x) => { setStrictComplete(gsdCoreDir(x.root)); x.write(gapReport.path, gapReport.text); x.commit('docs: v'); } });
  assert.throws(() => runGsdJson(gsdCoreDir(r.root), ['query', 'phase.complete', '5'], { cwd: r.root }), /Phase 5 verification is incomplete: status gaps_found/);
  r.write(gapReport.path, gapReport.text.replace('status: gaps_found', 'status: passed'));
  assert.equal(runGsdJson(gsdCoreDir(r.root), ['query', 'phase.complete', '5'], { cwd: r.root }).completed, true);
});

test('verify: an accept on a gap round\'s card that is not the owner\'s own writes nothing into the report (v0.11.7)', async (t) => {
  const r = await acceptRig(t);
  every(t, () => {
    const q = readQuestions(r.root, '5').find((x) => x.state === 'open');
    if (!q) return false;
    answerQuestion({ root: r.root, phase: '5', id: q.id, option: q.options.findIndex((o) => o.label === 'Accept as is') + 1, by: 'auto', laneRunning: true });
    return true;
  });
  assert.equal(await runStep(r.ctx, 'verify'), 'gap');
  assert.equal(fs.readFileSync(path.join(r.root, ...gapReport.path.split('/')), 'utf8'), gapReport.text);
  assert.equal(r.ctx.state.gapOverrides, undefined);
  assert.ok(r.lines.some((l) => l.endsWith('build: ask-1 accepts verification gaps by turbo itself: that accepts nothing, only the owner\'s own answer does')), r.lines.join('\n'));
});

test('withOverrides: GSD\'s overrides under the report\'s own key or a new one; one per must_have; line ends kept (v0.11.7)', () => {
  const e = (must_have) => ({ must_have, reason: 'on "purpose"', accepted_by: 'owner (pane, ask-2)', accepted_at: '2026-12-04T10:00:00.000Z' });
  const lines = (m, ind = '  ') => [`${ind}- must_have: "${m}"`, `${ind}  reason: "on \\"purpose\\""`, `${ind}  accepted_by: "owner (pane, ask-2)"`, `${ind}  accepted_at: "2026-12-04T10:00:00.000Z"`];
  const own = ['---', 'status: gaps_found', 'overrides:', '- must_have: \'Old one\'', '  reason: r', '', 'gaps:', '  - truth: x', '---', '# V'].join('\n');
  assert.equal(withOverrides(own, [e('old  ONE'), e('New one')]), ['---', 'status: gaps_found', 'overrides:', '- must_have: \'Old one\'', '  reason: r', ...lines('New one', ''), '', 'gaps:', '  - truth: x', '---', '# V'].join('\n'));
  assert.equal(withOverrides('---\r\noverrides: []\r\nstatus: x\r\n---\r\n', [e('a')]), ['---', 'overrides:', ...lines('a'), 'status: x', '---', ''].join('\r\n'));
  assert.equal(withOverrides('---\nstatus: x\n---\n', [e('a'), e('a')]), ['---', 'status: x', 'overrides:', ...lines('a'), '---', ''].join('\n'));
  assert.equal(withOverrides('---\noverrides: [{ must_have: a }]\n---\n', [e('b')]), null);
  assert.equal(withOverrides('# no frontmatter\n', [e('b')]), null);
});
