import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildRig, claudeHome, sliceFiles } from './helpers/build-fake.mjs';
import { buildRepo } from './helpers/build.mjs';
import { compactPlan } from './helpers/slices.mjs';
import { fakeGsdCore } from './helpers/fake-gsd.mjs';
import { laneProject } from './helpers/lane-merge.mjs';
import { ISOLATED } from './helpers/slots.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { adoptRound, openBuild, runStep } from '../lib/build.mjs';
import { runBaseTests } from '../lib/build-queue.mjs';
import { loadConfig } from '../lib/config.mjs';
import { integrateMain } from '../lib/integrate.mjs';
import { slotGit } from '../lib/slots.mjs';
import { logsDir, runDir } from '../lib/paths.mjs';
import { readLaneStatus } from '../lib/run-status.mjs';
import { planningTests } from '../lib/test-changed.mjs';
import { GREEN_RUN_MAX_AGE_MS, codeNow, codeTree, dropGreenRun, greenRunOf, keepGreenRun, planningSince, runConditions } from '../lib/green-runs.mjs';

// The same tests on the same code are not run twice: the phase base's run and the close's full run stand on a green full
// run of that code (lib/green-runs.mjs), and any doubt runs them as before.

const H = claudeHome();
after(() => H.restore());
const REL = '.planning/phases/05-demo';
const AT = new Date('2026-12-01T10:00:00Z');

test('the code of a commit leaves the planning files out; a checkout with uncommitted code has none', () => {
  const r = buildRepo();
  const first = r.git('rev-parse', 'HEAD');
  r.write('.planning/notes.md', 'x\n');
  const noted = r.commit('docs: notes');
  assert.equal(codeTree(r.root, noted), codeTree(r.root, first));
  r.write('src/a.js', 'export const a = 1;\n');
  assert.equal(codeNow(r.root), null, 'an untracked file');
  const coded = r.commit('feat: a');
  assert.notEqual(codeTree(r.root, coded), codeTree(r.root, first));
  r.write('.planning/notes.md', 'y\n');
  assert.deepEqual(codeNow(r.root), { commit: coded, tree: codeTree(r.root, coded) }, 'a changed planning file is no code');
  r.write('src/a.js', 'export const a = 2;\n');
  assert.equal(codeNow(r.root), null, 'a changed file');
  assert.deepEqual(planningSince(r.root, first, coded), ['.planning/notes.md']);
  assert.deepEqual(planningSince(r.root, coded), ['.planning/notes.md'], 'as the checkout stands');
  assert.throws(() => codeTree(r.root, 'f'.repeat(40)));
});

test('a green run stands for one with the same conditions only: another setting, environment, lockfile or copied file, a day, a red run since', () => {
  const r = buildRepo({ config: { lanes: { copy: ['.env'] } } });
  const config = loadConfig(r.root);
  r.write('.env', 'A=1\n');
  r.write('package-lock.json', '{"v":1}\n');
  const dir = tmpDir('run');
  const of = (over = {}, env = { PATH: 'p' }) => runConditions(r.root, { ...config, ...over }, { env });
  const was = of();
  keepGreenRun(dir, { tree: 't1', commit: 'c1', conditions: was, phase: '4', step: 'close', log: 'l', at: AT.toISOString() });
  const ask = (conditions, now = AT) => greenRunOf(dir, { tree: 't1', conditions, now });
  assert.equal(ask(was).run.commit, 'c1');
  assert.deepEqual(greenRunOf(dir, { tree: 't2', conditions: was, now: AT }), { run: null, why: null });
  assert.deepEqual(ask(of({ test: { ...config.test, full: 'node --test test' } })), { run: null, why: 'other test settings' });
  assert.deepEqual(ask(of({}, { PATH: 'q' })), { run: null, why: 'other environment' });
  assert.equal(ask(of({}, { PATH: 'p', SHLVL: '3', CLAUDE_CODE_SESSION_ID: 's' })).run.commit, 'c1', 'what a shell or a session says of itself');
  assert.equal(JSON.stringify(was).includes('PATH'), false, 'no name and no value of the environment is written');
  r.write('package-lock.json', '{"v":2}\n');
  assert.deepEqual(ask(of()), { run: null, why: 'other packages' });
  r.write('package-lock.json', '{"v":1}\n');
  r.write('.env', 'A=2\n');
  assert.deepEqual(ask(of()), { run: null, why: 'other copied files' });
  assert.deepEqual(ask(was, new Date(AT.getTime() + GREEN_RUN_MAX_AGE_MS + 1)), { run: null, why: 'it is more than a day old' });
  assert.deepEqual(ask(was, new Date(AT.getTime() - 1)).run, null, 'a clock set back');
  dropGreenRun(dir, 't1');
  assert.deepEqual(ask(was), { run: null, why: null });
});

test('the tests that may read planning files: by a string of their own or of a file they load, never by a comment; null where nobody can say', () => {
  const r = buildRepo();
  r.write('test/own.test.js', "const f = '.planning/STATE.md';\n");
  r.write('test/through.test.js', "import '../src/deep.js';\n");
  r.write('src/deep.js', "export * from './budget.js';\n");
  r.write('src/budget.js', 'export const f = `${root}/.planning/x`;\n');
  r.write('test/all.test.js', "git('ls-files');\n");
  r.write('test/docs.test.js', "glob('**/*.md');\n");
  r.write('test/comment.test.js', '// see .planning/STATE.md\nconst f = "src/x.js";\n');
  r.commit('test: files');
  const config = loadConfig(r.root);
  assert.deepEqual([...planningTests(r.root, config)].sort(), ['test/all.test.js', 'test/docs.test.js', 'test/own.test.js', 'test/through.test.js']);
  for (const full of ['make check', 'pytest', 'node --test && npm run lint', 'node --test checks/all.mjs', 'node --test checks/*.mjs']) assert.equal(planningTests(r.root, { test: { full } }), null, full);
  r.write('package.json', '{"scripts":{"pretest":"node check.js","test":"node --test"}}\n');
  assert.equal(planningTests(r.root, { test: { full: 'npm test' } }), null, 'a pretest script');
});

test('a test reads planning files through a script it starts, a search of the tree or a package script; starting a program or reading a directory alone says nothing', () => {
  const r = buildRepo();
  r.write('scripts/budget.js', "fs.readFileSync('.planning/size.txt');\n");
  r.write('scripts/other.js', "fs.readFileSync('src/size.txt');\n");
  const yes = {
    'script-join': "spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'budget.js')]);",
    'script-rel': "spawnSync('node', ['scripts/budget.js']);",
    'script-dot': "spawnSync('node', ['./scripts/budget.js'], { cwd: root });",
    'package-script': "spawnSync('npm', ['run', 'check:docs']);",
    'git-grep': "execFileSync('git', ['grep', '-l', 'TODO']);",
    'ls-tree': "execFileSync('git', ['ls-tree', '-r', 'HEAD']);",
    'md-regex': 'const docs = list(root).filter((f) => /\\.md$/.test(f));',
    'md-braces': "globSync('**/*.{md,txt}');",
    'git-grep-shell': "execSync('git grep -n TODO');",
    'walk': 'for (const f of fs.readdirSync(root, { recursive: true })) scan(f);',
    'walk-lines': 'const all = await readdir(root, {\n  withFileTypes: true,\n  recursive: true,\n});',
    'walk-dir': 'for await (const f of await opendir(root, { recursive: true })) scan(f);',
    'glob-all': "globSync('**/*');",
    'quotes-inside': 'execSync(`node "${root}"/.planning/check.js`);',
  };
  const no = {
    'other-script': "spawnSync('node', ['scripts/other.js']);",
    'program': "import { spawn } from 'node:child_process';\nspawn('node', ['-e', '1']);",
    'directory': "fs.readdirSync(path.join(root, 'src'));",
    'made-up-script': "write('lib/none.js');",
    'columns': 'const grid = { xs: 12, md: 6 };\nconst { sm, md } = sizes;',
  };
  for (const [n, text] of Object.entries({ ...yes, ...no })) r.write(`test/${n}.test.js`, `${text}\n`);
  r.commit('test: files');
  assert.deepEqual([...planningTests(r.root, loadConfig(r.root))].sort(), Object.keys(yes).map((n) => `test/${n}.test.js`).sort());
  // the runner takes files by another name
  assert.equal(planningTests(r.root, { test: { full: 'node --test checks/*' } }), null);
  assert.notEqual(planningTests(r.root, { test: { full: 'jest' } }), null);
  r.write('jest.config.js', "module.exports = { testMatch: ['<rootDir>/checks/*.js'] };\n");
  r.commit('test: jest');
  assert.equal(planningTests(r.root, { test: { full: 'jest' } }), null);
});

// v0.13.6 (a live run: a script beside the tests that the package's own command never runs could not run alone, so all tests ran twice)
test('a file no command of test.full would run is no test that may read planning files; a real one stays, also one that cannot run alone', () => {
  const r = buildRepo();
  const READ = "const f = '.planning/STATE.md';\n";
  for (const f of ['test/own.test.js', 'test/deep/own.test.js', 'test/tries/paper.try.js', 'test/plain.js', 'tests/run.js', 'test/helpers/state.js', 'api/test/x.test.js', 'api/test/tries/y.try.js', 'tools/z.test.js']) r.write(f, READ);
  r.write('test/loads.test.js', "import './helpers/state.js';\n");
  r.write('api/package.json', '{"scripts":{"test":"node --test test/*.test.js"}}\n');
  const at = (script, full, o) => {
    r.write('package.json', JSON.stringify({ scripts: { test: script } }));
    r.commit('test: files');
    return [...planningTests(r.root, { test: { full } }, o)].sort();
  };
  const API = { dir: 'api', command: 'npm test' };
  assert.deepEqual(at('node --test test/*.test.js', ['npm test', API]), ['api/test/x.test.js', 'test/loads.test.js', 'test/own.test.js']);
  assert.deepEqual(at('node --test test/*.test.js', [API]), ['api/test/x.test.js'], 'a folder no entry holds');
  // node by itself runs whatever lies in a folder named test, and a path of a folder what is under it
  assert.deepEqual(at('node --test', 'npm test'), ['api/test/tries/y.try.js', 'api/test/x.test.js', 'test/deep/own.test.js', 'test/helpers/state.js', 'test/loads.test.js', 'test/own.test.js', 'test/plain.js', 'test/tries/paper.try.js', 'tools/z.test.js']);
  assert.ok(at('node --test tests', 'npm test').includes('tests/run.js'));
  // a helper goes with the test that loads it; what nothing loads may be a test that uses no test module
  assert.deepEqual(at('node --test', 'npm test', { alone: true }), ['api/test/tries/y.try.js', 'api/test/x.test.js', 'test/deep/own.test.js', 'test/loads.test.js', 'test/own.test.js', 'test/plain.js', 'test/tries/paper.try.js', 'tools/z.test.js']);
  for (const runner of ['jest', 'vitest run']) assert.deepEqual(at(runner, 'npm test'), ['api/test/x.test.js', 'test/deep/own.test.js', 'test/loads.test.js', 'test/own.test.js', 'tools/z.test.js'], runner);
  // arguments nobody can read here, a config that may name others: counted as run
  assert.ok(at('node --test test/+(a|b).js', 'node --test ../x/test/*.js').includes('test/tries/paper.try.js'));
  r.write('jest.config.js', "module.exports = { roots: ['<rootDir>/test'] };\n");
  assert.ok(at('jest', 'npm test').includes('test/tries/paper.try.js'));
});

test('a line of one megabyte that never closes what it opens takes no time', () => {
  const r = buildRepo();
  const long = (s) => s.repeat(Math.ceil(1e6 / s.length));
  for (const [n, text] of Object.entries({ paren: long('\\.('), planning: `'${long('.planning ')}`, brace: `{${long('md,')}`, walk: long('readdirSync(d),'), git: long('git ') })) r.write(`test/${n}.test.js`, text);
  r.commit('test: long lines');
  const at = Date.now();
  planningTests(r.root, loadConfig(r.root));
  assert.ok(Date.now() - at < 8000, `${Date.now() - at} ms`);
});

// Phase 5 with one slice whose merge turns its own test red, fixed by the first fixer; before it a green full run of
// phase 4 on `at` (a commit; default the phase base), its conditions over the real ones. base(): how often the base's
// own tests ran. files: committed before the base; later: committed between the green run and the base.
async function baseBuild(t, { files = {}, later = {}, over = {}, conditions = {}, slice = sliceFiles('d', { value: 1, expect: 2 }), keep = true, stub = false } = {}) {
  let runs = 0;
  const baseTests = async (...a) => {
    runs++;
    return stub ? { green: true, code: 0, log: null, tests: [], whole: null, leftover: null } : runBaseTests(...a);
  };
  const r = await buildRig({
    script: { slices: { '05-01': { files: slice } }, fixes: [{ files: { 'src/d.js': 'module.exports = () => 2;\n' }, message: 'fix(05): d', result: 'd — fixed' }] },
    deps: { baseTests },
  });
  for (const [f, text] of Object.entries(files)) r.write(f, text);
  const at = r.commit('feat: phase 4');
  r.write(`${REL}/05-01-PLAN.md`, compactPlan({ id: '05-01', files: Object.keys(slice) }));
  for (const [f, text] of Object.entries(later)) r.write(f, text);
  r.commit('docs: plans');
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => ctx.release());
  ctx.state.base = r.git('rev-parse', 'HEAD');
  adoptRound(ctx, { round: 0 });
  if (keep) keepGreenRun(ctx.runDir, { tree: codeTree(r.root, at), commit: at, conditions: { ...runConditions(r.root, ctx.config), ...conditions }, phase: '4', step: 'close', log: 'p4.log', at: new Date().toISOString(), ...over });
  assert.equal(await runStep(ctx, 'build'), 'done', r.lines.join('\n'));
  return { r, ctx, at, base: () => runs, log: r.lines.join('\n') };
}

test('the phase base is the code the last phase\'s full run passed: its tests do not run again, and a red merge is the phase\'s own', async (t) => {
  const b = await baseBuild(t);
  assert.equal(b.base(), 0);
  assert.match(b.log, new RegExp(`the phase base [0-9a-f]{7} is the code the full run of phase 4 \\(step close, ${b.at.slice(0, 7)}, .*; its log: p4\\.log\\) passed: it counts as green and its tests do not run again`));
  assert.deepEqual([b.ctx.state.baseRed.green, b.ctx.state.baseRed.known, b.ctx.state.baseRed.from.commit], [true, true, b.at]);
  assert.equal(b.r.f.calls().filter((c) => c.stdin.startsWith('You are the fixer')).length, 1, 'the red goes to its fixer');
  assert.equal(b.ctx.state.slices['05-01'].tests, 'green');
});

test('the phase base runs as before on any doubt: no such run, other code since, other conditions, a day', async (t) => {
  const cases = {
    'no run': [{ keep: false }, null],
    'code committed since': [{ later: { 'src/x.js': 'module.exports = 1;\n' } }, null],
    'another environment': [{ conditions: { environment: 'other' } }, /that run does not stand for it: other environment/],
    'a day old': [{ over: { at: new Date(Date.now() - GREEN_RUN_MAX_AGE_MS - 1000).toISOString() } }, /that run does not stand for it: it is more than a day old/],
  };
  for (const [name, [o, said]] of Object.entries(cases)) {
    // (GitHub #74: the red test's file is there before the phase, or the base has nothing to tell of it)
    const b = await baseBuild(t, { files: sliceFiles('d'), ...o, stub: true });
    assert.equal(b.base(), 1, name);
    assert.equal(b.ctx.state.baseRed.from, undefined, name);
    assert.match(b.log, /the phase base is green/, name);
    if (said) assert.match(b.log, said, name);
  }
});

test('a red test that may read a planning file changed since that run: the base runs after all, and its red is no merge\'s', { timeout: 110000 }, async (t) => {
  const reads = "const test = require('node:test');\nconst assert = require('node:assert');\ntest('the plan is short', () => assert.equal(require('node:fs').readFileSync('.planning/size.txt', 'utf8'), 'short'));\n";
  const b = await baseBuild(t, { files: { 'test/size.test.js': reads, '.planning/size.txt': 'short' }, later: { '.planning/size.txt': 'long' }, slice: sliceFiles('d') });
  assert.equal(b.base(), 1);
  assert.match(b.log, /the phase base's planning files are not those of the full run that stands for it, and a red test may read them \(test\/size\.test\.js > the plan is short\): the base's own tests run/);
  assert.deepEqual(b.ctx.state.baseRed.tests.filter((x) => x.includes(' > ')), ['test/size.test.js > the plan is short']);
  assert.equal(b.ctx.state.baseRed.from, undefined);
  assert.equal(b.r.f.calls().some((c) => c.stdin.startsWith('You are the fixer')), false, 'excused as before');
  // a red that reads none, with the same planning files changed: the run stands
  const c = await baseBuild(t, { files: { 'test/size.test.js': reads.replace("'.planning/size.txt'", "'size.txt'"), 'size.txt': 'short', '.planning/size.txt': 'short' }, later: { '.planning/size.txt': 'long' } });
  assert.equal(c.base(), 0);
});

// A lane slot at the steps tests and close; turbo-run test-changed answered as a green full run (its plan line), counted.
async function closeSlot(t, { files = {}, out = '[turbo-test] full: TURBO_FULL=1\n', codes = [], stray = false } = {}) {
  const config = { max_lanes: 1, test: { full: 'node --test' } };
  const p = laneProject({ job: { kind: 'phase', phase: '5' }, files: { [`${REL}/05-CONTEXT.md`]: '# Context\n', [`${REL}/05-VERIFICATION.md`]: '---\nstatus: passed\n---\n', '.planning/ROADMAP.md': '# Roadmap\n\n### Phase 5: Demo Feature\n', '.planning/turbo/config.json': `${JSON.stringify(config)}\n`, 'package.json': '{"scripts":{"test":"node --test"}}\n', '.gitignore': '.claude/\n', ...files } });
  fakeGsdCore(p.slot);
  if (stray) p.writeSlot('notes.txt', 'x\n');
  let full = 0;
  const turbo = async (args, { logFile } = {}) => {
    if (args[0] !== 'test-changed') return { code: 0, out: '' };
    full++;
    const code = codes.shift() ?? 0;
    fs.writeFileSync(logFile, code ? 'red\n' : out);
    return { code, out };
  };
  const gsd = (args) => (args[0] === 'init' ? { phase_name: 'Demo Feature', padded_phase: '05' } : args[0] === 'verification' ? { status: 'passed' } : '{"committed":false,"reason":"nothing_to_commit"}');
  const git = slotGit(ISOLATED);
  const r = await buildRig({ script: { fixes: [{ files: { 'src/fix.js': 'export const fixed = 1;\n' }, result: 'fixed' }] } });
  const ctx = await openBuild(p.slot, '5', { deps: { ...r.deps, gsd, turbo, integrate: (root, phase) => integrateMain(root, phase, { git }) } });
  t.after(() => ctx.release());
  assert.equal(await runStep(ctx, 'tests'), 'done');
  return {
    p, ctx, full: () => full, log: () => fs.readFileSync(path.join(logsDir(p.slot), 'supervisor.log'), 'utf8'),
    async close() {
      assert.equal(await runStep(ctx, 'close'), 'done');
      assert.equal(readLaneStatus(p.root, '5').status, 'ready');
    },
  };
}
const READS = "import { test } from 'node:test';\nimport fs from 'node:fs';\ntest('state', () => { if (fs.readFileSync('.planning/size.txt', 'utf8').length > 5) throw new Error('long'); });\n";

test('close: the main branch brought no code since the green full run: no second full run', async (t) => {
  const a = await closeSlot(t);
  a.p.writeMain('.planning/journal.md', 'a note\n');
  a.p.commitMain('docs: a note');
  await a.close();
  assert.equal(a.full(), 1);
  assert.equal(fs.existsSync(path.join(a.p.slot, '.planning', 'journal.md')), true, 'the main branch is taken in');
  assert.match(a.log(), /no second full run: the code is the one the full run of phase 5 \(step tests, [0-9a-f]{7}, .*\) passed; \d+ planning file\(s\) changed since, which no test reads/);
});

test('close: the tests that may read a planning file changed since run alone; red there, the full run goes as ever', async (t) => {
  const files = { 'test/size.test.js': READS, '.planning/size.txt': 'ok' };
  const a = await closeSlot(t, { files });
  a.p.writeMain('.planning/size.txt', 'fine');
  a.p.commitMain('docs: size');
  await a.close();
  assert.equal(a.full(), 1);
  assert.match(a.log(), /planning file\(s\) changed since, and the 1 test file\(s\) that may read them are green/);
  const only = fs.readdirSync(path.join(runDir(a.p.slot), 'build-p5')).filter((f) => f.startsWith('tests-rerun-'));
  assert.equal(only.length, 1);
  assert.match(fs.readFileSync(path.join(runDir(a.p.slot), 'build-p5', only[0]), 'utf8'), /^(?:✔|ok 1 -) state/m, 'Node 24 prints the spec format, Node 22 TAP');

  const b = await closeSlot(t, { files });
  b.p.writeMain('.planning/size.txt', 'much too long');
  b.p.commitMain('docs: size');
  await b.close();
  assert.equal(b.full(), 2);
  assert.match(b.log(), /are not green when run alone \(.*\): the full run goes as ever/);
});

// v0.13.6: the same at the close
test('close: a script beside the tests, which no command of test.full runs, never makes the full run go again; a real test that cannot run alone does', async (t) => {
  const TRY = "import fs from 'node:fs';\nconsole.log(fs.readFileSync('.planning/size.txt', 'utf8'));\n";
  const own = (script, full) => ({ 'package.json': JSON.stringify({ type: 'module', scripts: { test: script } }), '.planning/turbo/config.json': JSON.stringify({ max_lanes: 1, test: { full } }), 'test/size.test.js': READS, 'test/tries/size.try.js': TRY, '.planning/size.txt': 'ok' });
  const a = await closeSlot(t, { files: own('node --test test/*.test.js', 'npm test') });
  a.p.writeMain('.planning/size.txt', 'fine');
  a.p.commitMain('docs: size');
  await a.close();
  assert.equal(a.full(), 1, a.log());
  assert.match(a.log(), /and the 1 test file\(s\) that may read them are green/);
  // node alone starts that file as a test: whether it is one, nobody can say, so the run goes as ever, and the log names it
  const b = await closeSlot(t, { files: own('node --test', 'npm test') });
  b.p.writeMain('.planning/size.txt', 'fine');
  b.p.commitMain('docs: size');
  await b.close();
  assert.equal(b.full(), 2, b.log());
  assert.match(b.log(), /cannot run the files alone: \(root\): no related test for test\/tries\/size\.try\.js/);
});

test('close: a test that starts a script which reads the changed planning file is not left out', async (t) => {
  const a = await closeSlot(t, { files: {
    'scripts/budget.cjs': "process.exit(require('node:fs').readFileSync('.planning/size.txt', 'utf8').length > 5 ? 1 : 0);\n",
    'test/budget.test.cjs': "const { test } = require('node:test');\nconst path = require('node:path');\ntest('budget', () => { if (require('node:child_process').spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'budget.cjs')]).status) throw new Error('long'); });\n",
    '.planning/size.txt': 'ok',
  } });
  a.p.writeMain('.planning/size.txt', 'much too long');
  a.p.commitMain('docs: size');
  await a.close();
  assert.equal(a.full(), 2);
  assert.match(a.log(), /the 1 tests that may read the planning files changed since are not green when run alone/);
});

test('close: a second full run as before when the main branch brought code, when the first run is no proof, or when nobody can say what reads a planning file', async (t) => {
  const a = await closeSlot(t);
  a.p.writeMain('src/other.js', 'export const other = 1;\n');
  a.p.commitMain('feat: another phase');
  await a.close();
  assert.equal(a.full(), 2, 'code');

  const b = await closeSlot(t, { out: '[turbo-test] targeted: 1 related test file(s)\n' });
  await b.close();
  assert.equal(b.full(), 2, 'the log of the first run does not say that every entry ran full');

  const u = await closeSlot(t, { stray: true });
  await u.close();
  assert.equal(u.full(), 2, 'an untracked file');
  assert.match(u.log(), /this green full run stands for no later one: the checkout has files outside \.planning that no commit holds as they are \(notes\.txt\)/);

  // the settings are a planning file: the code is the same, yet the suite the main branch added never ran on it
  const c = await closeSlot(t, { files: { 'backend/package.json': '{"scripts":{"test":"node --test"}}\n' } });
  c.p.writeMain('.planning/turbo/config.json', `${JSON.stringify({ max_lanes: 1, test: { full: ['node --test', { dir: 'backend', command: 'npm test' }] } })}\n`);
  c.p.commitMain('chore: the backend suite joins test.full');
  await c.close();
  assert.equal(c.full(), 2, 'another command since');
  assert.match(c.log(), /this code passed a full run before, but that run does not stand for this one: other test settings/);

  // red, then fixed: the run after the fix is the one that counts
  const d = await closeSlot(t, { codes: [1, 0] });
  await d.close();
  assert.equal(d.full(), 2);
  assert.match(d.log(), /no second full run/);
});
