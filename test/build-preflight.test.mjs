import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { buildRig, claudeHome } from './helpers/build-fake.mjs';
import { compactPlan } from './helpers/slices.mjs';
import { adoptRound, envSign, haltQuestion, openBuild, runStep } from '../lib/build.mjs';
import { laneQuestion, readQuestions } from '../lib/questions.mjs';
import { answerQuestion } from '../lib/answers.mjs';
import { preflightWords } from '../lib/lane-env.mjs';

// #26: a test run lanes.preflight stopped (the services the tests need are down) is a fault of this machine on the
// build path: no fixer, and the card names the machine, never red tests.

const H = claudeHome();
after(() => H.restore());
const REL = '.planning/phases/05-demo';
const WHY = { step: 'check', code: 1, seconds: 1, once: false };
const LINE = `[turbo-test] ${preflightWords('en', WHY, { log: '/w/app/.planning/turbo/logs/preflight.log' })}`;

// Answers the next open card of phase 5 with option (2: Stop here) and keeps it.
function answerNext(t, root, option, seen = []) {
  const timer = setInterval(() => {
    try {
      const q = readQuestions(root, '5').find((x) => x.state === 'open');
      if (!q) return;
      seen.push(q);
      answerQuestion({ root, phase: '5', id: q.id, option, by: 'pane', laneRunning: true });
      clearInterval(timer);
    } catch { /* again */ }
  }, 15);
  t.after(() => clearInterval(timer));
  return seen;
}
const fixers = (r) => r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer'));

test('the machine card: the services are down, no test could run; plain words in both languages', () => {
  const env = envSign(`[turbo-test] full: no previous full green run\n${LINE}\n`);
  assert.equal(env.en, 'the services the tests need were not running, so the tests could not run');
  for (const lang of ['en', 'ru']) {
    const facts = { variant: 'machine', whole: false, now: [], line: LINE, env, log: '/w/run/build-p5/tests-retest-1.log', step: 'build' };
    const h = haltQuestion('red', { phase: '5', lang, facts });
    assert.equal(h.question, lang === 'en'
      ? 'Phase 5: this machine is not ready for the tests: the services they need are not running, so no test could run. What should the build do?'
      : 'Фаза 5: этот компьютер не готов к тестам: нужные им службы не работают, поэтому тесты не запускались. Что делать сборке?');
    assert.equal(h.context, lang === 'en'
      ? 'It looks like a fault of this machine, not of the code (the services the tests need were not running, so the tests could not run): Try again fits here.'
      : 'Похоже на сбой на этом компьютере, а не на ошибку в коде (нужные тестам службы не работали, поэтому тесты не могли пройти): здесь уместно «Ещё раз».');
    assert.ok(h.details.includes(`first failing line: ${LINE}`), h.details.join('\n'));
    assert.doesNotThrow(() => laneQuestion({ ...h, phase: '5', id: 'ask-1', lang }));
  }
});

test('the full test run stopped by the preflight: no fixer, the card names the machine', async (t) => {
  const calls = [];
  const turbo = async (args) => {
    calls.push(args);
    return { code: 75, out: `[turbo-test] full: TURBO_FULL=1\n${LINE}\n` };
  };
  const r = await buildRig({ deps: { turbo } });
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => ctx.release());
  ctx.state.base = r.git('rev-parse', 'HEAD');
  ctx.save();
  const seen = answerNext(t, r.root, 2);
  assert.equal(await runStep(ctx, 'tests'), 'stopped');
  assert.equal(fixers(r).length, 0, 'no fixer for a machine fault');
  assert.equal(calls.filter((a) => a[0] === 'test-changed').length, 1);
  assert.match(seen[0].question, /this machine is not ready for the tests/);
  assert.match(seen[0].context, /^It looks like a fault of this machine, not of the code/);
  assert.doesNotMatch(seen[0].context, /Red tests|failed as a whole/);
});

const hasBash = () => { try { execFileSync('bash', ['-c', 'exit 0'], { stdio: 'ignore', windowsHide: true }); return true; } catch { return false; } };
const spec = (name, expect) => `const test = require('node:test');\nconst assert = require('node:assert');\ntest('${name}', () => assert.equal(require('../src/${name}.js')(), ${expect}));\n`;

test('a merge whose test run the preflight stops: no fixer, the retest runs the preflight again, then the machine card', { skip: !hasBash() && 'bash not available' }, async (t) => {
  const r = await buildRig({
    project: { config: { lanes: { preflight: { check: 'exit 1', timeout_seconds: 1 } } } },
    script: { slices: { '05-01': { files: { 'src/a.js': 'module.exports = () => 1;\n', 'test/a.test.js': spec('a', 1) } } } },
  });
  r.write(`${REL}/05-01-PLAN.md`, compactPlan({ id: '05-01', files: ['src/a.js', 'test/a.test.js'] }));
  r.commit('docs: plans');
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => ctx.release());
  ctx.state.base = r.git('rev-parse', 'HEAD');
  adoptRound(ctx, { round: 0 });
  const seen = answerNext(t, r.root, 2);
  assert.equal(await runStep(ctx, 'build'), 'stopped');
  assert.equal(fixers(r).length, 0, 'no fixer for a machine fault');
  assert.match(seen[0].question, /^Phase 5: this machine is not ready for the tests/);
  assert.doesNotMatch(seen[0].context, /Red tests|failed as a whole/);
  assert.ok(r.lines.some((l) => /stopped at lanes\.preflight, a fault of this machine: no fixer; the tests run again/.test(l)), r.lines.join('\n'));
  const retest = fs.readFileSync(ctx.state.red.retest, 'utf8');
  assert.match(retest, /^\[turbo-test\] preflight failed: this machine is not ready for the tests/m);
  assert.doesNotMatch(retest, /✔|✖|ℹ tests/, 'no test ran');
});
