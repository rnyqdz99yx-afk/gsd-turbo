import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpDir, tmpGitRepo } from './helpers/tmp.mjs';
import { ISOLATED } from './helpers/slots.mjs';
import { PREFLIGHT_FAILED, PREFLIGHT_STOP, checkoutPlace, preflightWords, runPreflight, startPreflight, whyWords } from '../lib/lane-env.mjs';
import { preflight, runTestChanged } from '../lib/test-changed.mjs';
import { msg } from '../lib/messages.mjs';

// #19, #26: lanes.env (per slot) and lanes.preflight (the services the tests need), and where they reach.

const CLI = path.resolve('bin/turbo-run.mjs');

// A project with only a turbo config (no git, no GSD): enough for the commands that check the config first.
function bare(config) {
  const root = tmpDir('lane-env');
  fs.mkdirSync(path.join(root, '.planning', 'turbo'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'turbo', 'config.json'), JSON.stringify(config));
  return root;
}
const cli = (root, ...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, env: { ...ISOLATED, CLAUDE_CONFIG_DIR: tmpDir('lane-env-home') }, encoding: 'utf8', windowsHide: true });

test('start and status stop with one line on a malformed lanes.env or lanes.preflight; nothing is started', () => {
  for (const [lanes, line] of [
    [{ env: { TURBO_LANE: '0' } }, /^invalid turbo config lanes\.env\.TURBO_LANE: is set by turbo or Claude Code itself/],
    [{ preflight: { command: 'x', timeout: 5 } }, /^invalid turbo config lanes\.preflight\.timeout: unknown key/],
  ]) {
    const root = bare({ lanes });
    for (const cmd of ['start', 'status']) {
      const r = cli(root, cmd);
      assert.equal(r.status, 1, `${cmd}: ${r.stdout}`);
      assert.match(r.stderr, line, cmd);
      assert.equal(r.stderr.trim().split(/\r?\n/).length, 1, r.stderr);
    }
    assert.equal(fs.existsSync(path.join(root, '.planning', 'turbo', 'logs')), false, 'no daemon was spawned');
  }
});

// --- lanes.preflight (#26) -------------------------------------------------------------------------------------------

// A clock that sleep moves, and steps that answer from a script per step name (a number is an exit code).
function rig(script) {
  let t = 0;
  const calls = [];
  return {
    calls,
    now: () => t,
    sleep: async (ms) => { t += ms; },
    step: async (name, command, timeoutMs) => {
      calls.push([name, command, timeoutMs]);
      const r = script[name].length > 1 ? script[name].shift() : script[name][0];
      return typeof r === 'number' ? { code: r } : r;
    },
  };
}
const PF = { command: 'up', check: 'ready', timeoutSeconds: 10 };

test('runPreflight: a ready machine runs only the check; else the command once, then the check until it passes', async () => {
  const ready = rig({ check: [0], command: [0] });
  assert.deepEqual(await runPreflight(PF, { ...ready, pollMs: 1000 }), { ok: true });
  assert.deepEqual(ready.calls.map((c) => c[0]), ['check']);
  const later = rig({ check: [1, 1, 1, 0], command: [0] });
  assert.deepEqual(await runPreflight(PF, { ...later, pollMs: 1000 }), { ok: true });
  assert.deepEqual(later.calls.map((c) => c[0]), ['check', 'command', 'check', 'check', 'check']);
  assert.equal(later.now(), 2000, 'two polls of a second');
  // every step gets the time left, never less than a second
  assert.ok(later.calls.every(([, , ms]) => ms >= 1000 && ms <= 10000), JSON.stringify(later.calls));
  // a start command alone: tried again while it fails (a service manager still starting), done at its first success
  const alone = rig({ command: [1, 1, 0] });
  assert.deepEqual(await runPreflight({ command: 'up', check: '', timeoutSeconds: 10 }, { ...alone, pollMs: 1000 }), { ok: true });
  assert.deepEqual(alone.calls.map((c) => c[1]), ['up', 'up', 'up']);
});

test('runPreflight: the time limit, a step that cannot start, and once', async () => {
  const never = rig({ check: [2], command: [0] });
  const r = await runPreflight({ ...PF, timeoutSeconds: 5 }, { ...never, pollMs: 1000 });
  assert.deepEqual(r, { ok: false, why: { step: 'check', code: 2, seconds: 5, once: false } });
  assert.ok(never.now() >= 5000);
  assert.equal(never.calls.filter((c) => c[0] === 'command').length, 1, 'a start command that succeeded runs once');
  const failing = rig({ check: [1], command: [3] });
  assert.deepEqual((await runPreflight({ ...PF, timeoutSeconds: 3 }, { ...failing, pollMs: 1000 })).why, { step: 'command', code: 3, seconds: 3, once: false });
  const broken = rig({ check: [{ error: { code: 'ENOENT' } }], command: [0] });
  assert.deepEqual(await runPreflight(PF, broken), { ok: false, why: { step: 'check', error: 'ENOENT', seconds: 10, once: false } });
  assert.equal(broken.calls.length, 1);
  const once = rig({ check: [1], command: [0] });
  assert.deepEqual(await runPreflight(PF, { ...once, once: true }), { ok: false, why: { step: 'check', code: 1, seconds: 10, once: true } });
  assert.deepEqual(once.calls.map((c) => c[0]), ['check'], 'after a red run only the check, once');
});

test('preflight words: plain, in the config language, the mark the build reads, never a red test', () => {
  const why = { step: 'check', code: 2, seconds: 120, once: false };
  assert.equal(whyWords('en', why), 'the readiness check still ends with exit code 2 after 120 s of tries');
  assert.equal(whyWords('ru', { ...why, step: 'command', code: 124 }), 'команда запуска не завершилась за 120 с');
  assert.equal(whyWords('en', { step: 'check', error: 'ENOENT', seconds: 5 }), 'the readiness check could not start: ENOENT');
  assert.equal(whyWords('en', { ...why, once: true }), 'the readiness check ended with exit code 2');
  for (const lang of ['en', 'ru']) {
    for (const where of ['test', 'during', 'start']) {
      const w = preflightWords(lang, why, { where, log: '/x/preflight.log' });
      assert.match(w, /^preflight failed: /, `${lang} ${where}`);
      assert.ok(w.includes(whyWords(lang, why)) && w.endsWith('/x/preflight.log'), w);
      assert.match(w, lang === 'ru' ? /сбой на этом компьютере, а не ошибка в коде/ : /a fault of this machine, not of the code/);
      assert.ok(PREFLIGHT_STOP.test(`ok\n[turbo-test] ${w}\n`), w);
      assert.doesNotMatch(w, /\bred tests?\b|красн\S* тест/);
    }
  }
  assert.match(preflightWords('en', why), /No test ran\./);
  assert.match(preflightWords('ru', why, { where: 'start' }), /Ни одна полоса не запущена\. .*снова turbo-run start/);
  assert.equal(PREFLIGHT_STOP.test('[turbo-test] full: preflight failed: x'), false);
});

// A committed project: src/a.js and its green test (b: red with red: true), test.full node --test, and lanes.preflight.
function project({ pf = { check: 'ready', command: 'up', timeout_seconds: 2 }, red = false, lang = 'en' } = {}) {
  const repo = tmpGitRepo();
  const w = (f, t) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), t); };
  w('package.json', JSON.stringify({ name: 't', type: 'module', scripts: { test: 'node --test' } }));
  w('src/a.js', 'export const a = 1;\n');
  w('test/a.test.js', `import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { a } from '../src/a.js';\ntest('a', () => assert.equal(a, ${red ? 2 : 1}));\n`);
  w('.planning/turbo/config.json', JSON.stringify({ lang, test: { full: 'node --test' }, lanes: { preflight: pf } }));
  w('.planning/turbo/.gitignore', 'run/\nlogs/\nlocks/\n');
  const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('add', '-A');
  git('commit', '-q', '-m', 'c1');
  const marker = path.resolve(repo, git('rev-parse', '--git-path', 'turbo-last-green'));
  return { repo, marker, pfLog: path.join(repo, '.planning', 'turbo', 'logs', 'preflight.log') };
}
// runTestChanged with preflight steps from a script (rig), the clock moved by its sleeps
const runWith = (root, script) => {
  const r = rig(script);
  const logs = [];
  const run = () => runTestChanged({ root, stdio: 'ignore', log: (l) => logs.push(l), preflightDeps: { exec: r.step, now: r.now, sleep: r.sleep } });
  return { r, logs, run };
};

test('a test run whose preflight fails runs no test: exit PREFLIGHT_FAILED, the plain line, the output in preflight.log', async () => {
  const p = project();
  const t = runWith(p.repo, { check: [1], command: [1] });
  assert.equal(await t.run(), PREFLIGHT_FAILED);
  assert.equal(PREFLIGHT_FAILED, 75);
  assert.equal(t.logs[0], 'full: no previous full green run');
  assert.equal(t.logs.at(-1), `preflight failed: this machine is not ready for the tests: the services they need are not running (the start command still ends with exit code 1 after 2 s of tries). No test ran. This is a fault of this machine, not of the code, and no code change fixes it: start those services, then run the tests again. Output: ${p.pfLog}`);
  assert.equal(fs.existsSync(p.marker), false, 'no test ran, so nothing is green');
  const out = fs.readFileSync(p.pfLog, 'utf8');
  assert.match(out, /^--- \S+ test run: lanes\.preflight\.check\n--- exit code 1\n--- \S+ test run: lanes\.preflight\.command\n--- exit code 1\n/);
  assert.deepEqual(fs.readdirSync(path.dirname(p.pfLog)), ['preflight.log'], "the run's own part file is gone");
  // in Russian when the config says so
  const ru = project({ lang: 'ru' });
  const tr = runWith(ru.repo, { check: [1], command: [1] });
  assert.equal(await tr.run(), PREFLIGHT_FAILED);
  assert.match(tr.logs.at(-1), /^preflight failed: этот компьютер не готов к тестам: .*Ни один тест не запускался\./);
});

test('a ready machine runs the tests; a run that runs nothing (a skip) runs no preflight', async () => {
  const p = project();
  const t = runWith(p.repo, { check: [0], command: [0] });
  assert.equal(await t.run(), 0);
  assert.equal(fs.existsSync(p.marker), true);
  assert.equal(t.r.calls.length, 1);
  assert.equal(await t.run(), 0);
  assert.equal(t.logs.at(-1), 'skip: already fully green at HEAD');
  assert.equal(t.r.calls.length, 1, 'no preflight for a skip');
});

test('a red run whose readiness check fails now is a machine stop; with the check passing it stays red', async () => {
  const down = project({ red: true });
  const t = runWith(down.repo, { check: [0, 1], command: [0] });
  assert.equal(await t.run(), PREFLIGHT_FAILED);
  assert.match(t.logs.at(-1), /^preflight failed: the services the tests need stopped during the run \(the readiness check ended with exit code 1\), so its red result says nothing about the code\./);
  assert.deepEqual(t.r.calls.map((c) => c[0]), ['check', 'check'], 'the check once after the run; the start command never');
  assert.match(fs.readFileSync(down.pfLog, 'utf8'), /test run, after it was red: lanes\.preflight\.check/);
  const up = project({ red: true });
  const u = runWith(up.repo, { check: [0], command: [0] });
  assert.equal(await u.run(), 1);
  // without a check there is nothing to ask after the run: the red stays
  const blind = project({ red: true, pf: { command: 'up' } });
  const b = runWith(blind.repo, { command: [0] });
  assert.equal(await b.run(), 1);
  assert.deepEqual(b.r.calls.map((c) => c[0]), ['command']);
});

const hasBash = () => { try { execFileSync('bash', ['-c', 'exit 0'], { stdio: 'ignore', windowsHide: true }); return true; } catch { return false; } };

test('preflight through bash: a passing check, and a step past the limit ended by tree-timeout', { skip: !hasBash() && 'bash not available' }, async () => {
  const p = project({ pf: { check: 'echo checking; exit 0', timeout_seconds: 5 } });
  const logs = [];
  assert.equal(await runTestChanged({ root: p.repo, stdio: 'ignore', log: (l) => logs.push(l) }), 0, logs.join('\n'));
  assert.match(fs.readFileSync(p.pfLog, 'utf8'), /lanes\.preflight\.check\nchecking\n--- exit code 0\n/);
  const dir = tmpDir('pf-bash');
  const started = Date.now();
  const r = await preflight({ command: '', check: 'sleep 20', timeoutSeconds: 1 }, { cwd: dir, logFile: path.join(dir, 'pf.log'), label: 'test', pollMs: 50 });
  assert.deepEqual(r, { ok: false, why: { step: 'check', code: 124, seconds: 1, once: false } });
  assert.ok(Date.now() - started < 15000, 'the sleep was ended at the limit');
  assert.match(fs.readFileSync(path.join(dir, 'pf.log'), 'utf8'), /turbo: timed out, process tree ended\n--- exit code 124\n/);
});

test('startPreflight (start, autostart at logon): nothing without lanes.preflight; ready goes on; failing stops, told at logon', async () => {
  const root = tmpDir('pf-start');
  const runs = [];
  const run = (script) => (pf, o) => { runs.push(o); const r = rig(script); return preflight(pf, { ...o, exec: r.step, now: r.now, sleep: r.sleep }); };
  const lines = [];
  const told = [];
  const base = { root, out: (l) => lines.push(l), tell: async (w) => { told.push(w); } };
  assert.equal(await startPreflight({ ...base, config: { lanes: {} }, run: run({ check: [0] }) }), null);
  assert.equal(runs.length, 0);
  const config = { lang: 'en', lanes: { preflight: { command: 'up', check: 'ready', timeout_seconds: 3 } } };
  assert.equal(await startPreflight({ ...base, config, run: run({ check: [1, 0], command: [0] }) }), null);
  assert.deepEqual(lines, ['preflight: making the services the tests need ready (lanes.preflight)', 'preflight: ready']);
  assert.deepEqual([runs[0].cwd, runs[0].label, runs[0].logFile], [root, 'supervisor start', path.join(root, '.planning', 'turbo', 'logs', 'preflight.log')]);
  const words = await startPreflight({ ...base, config, run: run({ check: [1], command: [0] }) });
  assert.match(words, /^preflight failed: this machine is not ready for the lanes: the services the tests need did not come up \(the readiness check still ends with exit code 1 after 3 s of tries\)\. No lane was started\./);
  assert.deepEqual(told, [], 'the owner who ran start reads it there');
  const atLogon = await startPreflight({ ...base, config: { ...config, lang: 'ru' }, logon: true, run: run({ check: [1], command: [0] }) });
  assert.match(atLogon, /^preflight failed: этот компьютер не готов к работе полос/);
  assert.equal(runs.at(-1).label, 'supervisor autostart');
  assert.deepEqual(told, ['проверка готовности всё ещё завершается с кодом 1, а 3 с истекли']);
});

test('the notification of a failed autostart preflight exists in en and ru, with the same placeholders', () => {
  const keep = new Proxy({}, { get: (_, k) => `{${String(k)}}` });
  const holes = (m) => [...`${m.title}\n${m.body}`.matchAll(/\{(\w+)\}/g)].map((x) => x[1]).sort();
  const en = msg('en', 'preflightFailed', keep);
  const ru = msg('ru', 'preflightFailed', keep);
  assert.equal(en.title, 'No phase started: this machine is not ready');
  assert.notEqual(ru.title, en.title);
  assert.deepEqual([holes(en), holes(ru)], [['why'], ['why']]);
  assert.match(msg('en', 'preflightFailed', { why: 'the readiness check ended with exit code 1' }).body, /^The services the tests need did not come up \(the readiness check ended with exit code 1\), so the supervisor did not start\. This is a fault of the machine, not of the code\./);
});
