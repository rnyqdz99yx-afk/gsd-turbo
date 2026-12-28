import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpDir, tmpGitRepo } from './helpers/tmp.mjs';
import { planEntries, planNotes, planOnly, runTestChanged, targetingOffIn } from '../lib/test-changed.mjs';

// v0.13.2 (GitHub #58): a vitest config with `projects` (a unit group and a browser group, one after the other) switched targeted
// runs off: all 50 merges of one phase ran the whole suite, 264 minutes. The runner is asked for its test files now.
const FILES = {
  'package.json': '{}', 'src/a.ts': '', 'src/b.ts': '',
  'unit/a.test.ts': "import '../src/a'", 'unit/a.check.ts': "import '../src/a'", 'web/a.test.ts': "import '../src/a'", 'web/skipme.test.ts': "import '../src/a'", 'unit/b.test.ts': "import '../src/b'",
};
const LIST = ['unit/a.test.ts', 'unit/a.check.ts', 'web/a.test.ts', 'unit/b.test.ts'];
const PROJECTS = "export default defineConfig({ test: { projects: [{ test: { name: 'unit', include: ['unit/**/*.{test,check}.ts'] } }, { test: { name: 'web', exclude: ['**/skipme*'] } }] } });";
const entry = { dir: '', command: 'npm test' };
function plan(changed, { config = PROJECTS, listTests = () => new Set(LIST), script = 'vitest run', files = {} } = {}) {
  const all = { ...FILES, 'vitest.config.ts': config, ...files };
  return planEntries({
    entries: [entry], markers: { '': { fullSha: 'X', targetedSince: 0 } }, windows: { '': { changed } }, allFiles: Object.keys(all),
    packages: [{ dir: '', testScript: script, hooks: [] }], readFile: (f) => all[f] ?? '', head: 'H', at: 'C:/work/app', listTests,
  }).plans[0].plan;
}
const commands = (p) => p.groups.map((g) => g.args[1]);

test('#58: with projects in the vitest config the tests come from the runner\'s own list, and nothing else runs', () => {
  const p = plan(['src/a.ts']);
  assert.deepEqual([p.mode, p.reason], ['targeted', '3 related test file(s)']);
  // unit/a.check.ts by the config's include; web/skipme.test.ts, which it leaves out, is no test
  assert.deepEqual(commands(p), ["npx --no-install vitest run --passWithNoTests=false 'unit/a.check.ts' 'unit/a.test.ts' 'web/a.test.ts'"]);
  assert.deepEqual([plan(['web/skipme.test.ts']).mode, plan(['web/skipme.test.ts']).groups], ['targeted', []], 'a test the config leaves out runs in no full run either');
  assert.equal(plan(['src/lone.ts']).reason, 'no related test for src/lone.ts');
  // jest, through testMatch in package.json's own config, with relative paths
  const all = { 'package.json': '{}', 'src/a.js': '', 'spec/a.it.js': "require('../src/a')" };
  const jest = planEntries({ entries: [entry], markers: { '': { fullSha: 'X', targetedSince: 0 } }, windows: { '': { changed: ['src/a.js'] } }, allFiles: Object.keys(all), packages: [{ dir: '', testScript: 'jest', hooks: [], jest: { testMatch: ['**/*.it.js'] } }], readFile: (f) => all[f], head: 'H', at: 'C:/work/app', listTests: () => new Set(['spec/a.it.js']) });
  assert.deepEqual(commands(jest.plans[0].plan), ["npx --no-install jest --passWithNoTests=false --findRelatedTests 'spec/a.it.js'"]);
});

test('#58: include or exclude of the coverage alone, a comment, a threshold nothing switches on: the runner is asked at most', () => {
  let asked = 0;
  const listTests = () => { asked++; return new Set(LIST); };
  assert.equal(plan(['src/a.ts'], { config: "export default { test: { coverage: { exclude: ['e2e/**'], thresholds: { lines: 80 } } } }", listTests }).mode, 'targeted');
  assert.equal(asked, 1);
  assert.equal(plan(['src/a.ts'], { config: "// projects: none, isolate: false would hurt\nexport default { test: { environment: 'node' } }", listTests }).mode, 'targeted');
  assert.equal(asked, 1, 'a config that says nothing of the tests is not asked about');
  assert.equal(plan(['docs/x.md'], { listTests }).mode, 'targeted');
});

// the read before the release: with a test of its own on the changed file only that one ran, though every test loads the file
test('what the config loads before every test, and what that imports, runs all of them', () => {
  const files = { 'vitest.setup.ts': "import { db } from './src/b';", 'test/global.ts': "import './setup-part';", 'test/setup-part.ts': '', 'unit/part.test.ts': "import '../test/setup-part'" };
  const of = (setting, changed) => { const p = plan([changed], { config: `export default { test: { environment: 'node', ${setting} } }`, files }); return p.mode === 'full' ? p.reason : p.mode; };
  for (const setting of ["setupFiles: ['./vitest.setup.ts']", "setupFiles: './vitest.setup'", "setupFiles: [\n  '@testing-library/jest-dom/vitest',\n  path.resolve(__dirname, 'vitest.setup.ts'),\n]"]) {
    assert.equal(of(setting, 'src/b.ts'), 'src/b.ts reaches vitest.setup.ts, which is loaded before every test (vitest config)', setting);
    assert.equal(of(setting, 'vitest.setup.ts'), 'vitest.setup.ts is loaded before every test (vitest config)');
    assert.equal(of(setting, 'src/a.ts'), 'targeted', 'nothing of the setup leads to it');
  }
  assert.equal(of("globalSetup: fileURLToPath(new URL('./test/global.ts', import.meta.url)), reporters: ['dot']", 'test/setup-part.ts'), 'test/setup-part.ts reaches test/global.ts, which is loaded before every test (vitest config)');
  assert.equal(of("setupFiles: ['dotenv/config']", 'src/b.ts'), 'targeted');
  // jest's, in package.json
  const all = { 'package.json': '{}', 'src/a.js': '', 'src/a.test.js': "require('./a')", 'jest.setup.js': "require('./src/a')" };
  const jest = (setting) => planEntries({ entries: [entry], markers: { '': { fullSha: 'X', targetedSince: 0 } }, windows: { '': { changed: ['src/a.js'] } }, allFiles: Object.keys(all), packages: [{ dir: '', testScript: 'jest', hooks: [], jest: setting }], readFile: (f) => all[f], head: 'H', at: 'C:/work/app', listTests: () => new Set(['src/a.test.js']) }).plans[0].plan;
  assert.equal(jest({ setupFilesAfterEnv: ['<rootDir>/jest.setup.js'] }).reason, 'src/a.js reaches jest.setup.js, which is loaded before every test (jest config)');
  assert.equal(jest({ testEnvironment: 'node' }).mode, 'targeted');
});

test('#58: the full run stays where the runner cannot say, where files share their state, and where a check of the whole is on', () => {
  const why = '`vitest list --filesOnly --json` could not say which files are its tests (exit code 1)';
  assert.deepEqual([plan(['src/a.ts'], { listTests: () => ({ why }) }).mode, plan(['src/a.ts'], { listTests: () => ({ why }) }).reason], ['full', `vitest config sets projects, and ${why}`]);
  for (const [config, word] of [['export default { test: { isolate: false } }', 'isolate'], ['export default { test: { typecheck: { enabled: true } } }', 'typecheck'], ['export default { test: { coverage: { enabled: true, thresholds: { lines: 9 } } } }', 'thresholds']]) {
    assert.deepEqual([plan(['src/a.ts'], { config }).mode, plan(['src/a.ts'], { config }).reason], ['full', `vitest config sets ${word}`]);
  }
  // the words in a file the config imports count too: it read as a config that sets nothing, and tests were left out unsaid
  const files = { 'vitest.shared.ts': 'export const shared = { isolate: false };' };
  assert.equal(plan(['src/a.ts'], { config: "import { shared } from './vitest.shared';\nexport default { test: shared };", files }).reason, 'vitest config sets isolate');
  assert.equal(plan(['src/a.ts'], { config: '', files: { 'vitest.workspace.ts': "export default ['packages/*'];" }, listTests: () => ({ why }) }).reason, `vitest config sets workspace, and ${why}`);
});

// H1-12: with `exclude` in the config no red test ever ran again alone: measured in one project, 10 times «could not run again alone»
const alone = (only, { config = PROJECTS, script = 'vitest run', files = {} } = {}) => {
  const all = { ...FILES, 'vitest.config.ts': config, ...files };
  return planOnly({ entries: [entry], only, allFiles: Object.keys(all), packages: [{ dir: '', testScript: script, hooks: [] }], readFile: (f) => all[f] ?? '', head: 'H' });
};
test('H1-12 --only: a red file runs alone whatever the config says of the tests; shared state and a type check refuse it as before', () => {
  assert.deepEqual(alone(['web/a.test.ts']).plans.map((p) => commands(p.plan)), [["npx --no-install vitest run --passWithNoTests=false 'web/a.test.ts'"]]);
  assert.deepEqual(alone(['unit/a.check.ts']).plans.map((p) => commands(p.plan)), [["npx --no-install vitest run --passWithNoTests=false 'unit/a.check.ts'"]], 'a test by the config, not by its name');
  // a coverage threshold is no matter of one file: its run collects none
  assert.deepEqual(alone(['web/a.test.ts'], { config: "export default { test: { exclude: ['e2e/**'], coverage: { enabled: true, thresholds: { lines: 80 } } } }" }).plans.map((p) => commands(p.plan)), [["npx --no-install vitest run --passWithNoTests=false --coverage.enabled=false 'web/a.test.ts'"]]);
  assert.equal(alone(['web/a.test.ts'], { config: 'export default { test: { isolate: false } }' }).refused, '(root): vitest config sets isolate');
  assert.equal(alone(['web/a.test.ts'], { config: 'export default { test: { typecheck: { enabled: true } } }' }).refused, '(root): vitest config sets typecheck');
  // under node --test a file that is no test passes with no test run: still refused
  assert.equal(alone(['src/a.ts'], { script: 'node --test' }).refused, 'src/a.ts is no test file');
  assert.equal(alone(['src/a.ts'], { config: '' }).refused, 'src/a.ts is no test file');
});

// GitHub #60's neighbour: with projects: ['packages/*'] vitest names a red file by its path in the project's own folder
test('--only: a file named by its path in a project of vitest\'s stands for every test of that path', () => {
  const files = { 'packages/web/src/a.test.ts': '', 'packages/api/src/a.test.ts': '', 'packages/api/src/other.test.ts': '' };
  const config = "export default { test: { projects: ['packages/*'] } }";
  const command = (only) => commands(alone(only, { config, files }).plans[0].plan)[0].replace(/^.*?(?= ')/, '').trim();
  assert.equal(command(['src/a.test.ts']), "'packages/api/src/a.test.ts' 'packages/web/src/a.test.ts'");
  assert.equal(alone(['src/a.test.ts'], { config: '', files }).refused, '(root): no related test for src/a.test.ts', 'only where the config moves the folder');
});

// GitHub #58: «the only trace is the first line of each test log; status, doctor and the build log do not say it»
test('planNotes: why every test ran, or none, in plain words, the same kind of reason once', () => {
  const log = (...lines) => lines.map((l) => `[turbo-test] ${l}`).join('\n');
  const said = (text, labels = ['']) => planNotes(text, labels, 'the merge of 05-01').map((n) => n.line);
  assert.deepEqual(said(log('merge abc1234: full: vitest config sets isolate')), ['warn: targeted tests are off, so every merge runs all of its tests: vitest config sets isolate']);
  assert.deepEqual(said(log('merge abc1234: (root): targeted: 2 related test file(s)', 'merge abc1234: api: full: no related test for src/x.js', 'merge abc1234: my app: full: my app/package.json has a pretest script'), ['(root)', 'api', 'my app']),
    ['every test in api ran after the merge of 05-01, not only those the change reaches: no related test for src/x.js', 'warn: targeted tests are off in my app, so every merge runs all of its tests: my app/package.json has a pretest script']);
  assert.deepEqual(said(log('merge abc1234: skip: package.json has no test script yet: `npm test` has nothing to run')), ['warn: no test ran after the merge of 05-01: package.json has no test script yet: `npm test` has nothing to run']);
  assert.deepEqual(said(log('full: TURBO_FULL=1', 'merge abc1234: skip: the merge changed no files', 'merge abc1234: targeted: 1 related test file(s)')), []);
  const key = (why) => planNotes(log(`full: ${why}`), [''], 'x')[0].key;
  assert.equal(key('no related test for src/a.js'), key('no related test for lib/b/c.ts'));
  assert.notEqual(key('no related test for src/a.js'), key('dependency or config file changed'));
});

test('targetingOffIn (doctor): the entries whose targeted tests are off for good', () => {
  const root = tmpDir('off');
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), s); };
  const files = { 'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }), 'vitest.config.ts': 'export default { test: { isolate: false } }', 'api/package.json': JSON.stringify({ scripts: { test: 'node --test' } }), 'web/package.json': JSON.stringify({ scripts: { pretest: 'x', test: 'jest' } }), 'new/package.json': '{}' };
  for (const [f, s] of Object.entries(files)) w(f, s);
  const entries = ['', 'api', 'web', 'new'].map((dir) => ({ dir, command: 'npm test' }));
  assert.deepEqual(targetingOffIn(root, entries, Object.keys(files)), [{ label: '(root)', why: 'vitest config sets isolate' }, { label: 'web', why: 'web/package.json has a pretest script' }]);
});

// The runner's part played by a program named npx, first on PATH: it answers `list` with what list.json holds, else keeps its arguments
function fakeRunner(t) {
  const bin = tmpDir('bin');
  fs.writeFileSync(path.join(bin, 'npx'), '#!/bin/sh\nd=$(dirname "$0")\ncase "$*" in\n  *--filesOnly*) echo "a line of the config"; cat "$d/list.json"; exit "$(cat "$d/listed")";;\nesac\nprintf \'%s\\n\' "$@" > "$d/args"\nexit 0\n');
  fs.chmodSync(path.join(bin, 'npx'), 0o755);
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${PATH}`;
  t.after(() => { process.env.PATH = PATH; });
  return { list: (files, code = 0) => { fs.writeFileSync(path.join(bin, 'list.json'), JSON.stringify(files.map((file) => ({ file, projectName: 'unit' })))); fs.writeFileSync(path.join(bin, 'listed'), String(code)); }, args: () => fs.readFileSync(path.join(bin, 'args'), 'utf8').trim().split('\n') };
}
// v0.13.11: `bail` ends a run at its first red test, which vitest's output need not show (lib/build-queue.mjs wholeRed reads the line)
test('a red run of an entry with bail says so: from the command, its script or the runner\'s config; `CI ? 1 : 0` by CI; a green one says nothing', async (t) => {
  const bin = tmpDir('bin');
  for (const name of ['vitest', 'jest']) {
    fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nexit "$(cat "$(dirname "$0")/code")"\n');
    fs.chmodSync(path.join(bin, name), 0o755);
  }
  const PATH = process.env.PATH;
  const CI = process.env.CI;
  process.env.PATH = `${bin}${path.delimiter}${PATH}`;
  delete process.env.CI;
  t.after(() => { process.env.PATH = PATH; if (CI === undefined) delete process.env.CI; else process.env.CI = CI; });
  const said = async (files, { full = 'vitest run', code = 1, ci = null } = {}) => {
    fs.writeFileSync(path.join(bin, 'code'), String(code));
    const repo = tmpGitRepo();
    const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
    for (const [f, s] of Object.entries({ ...files, '.planning/turbo/config.json': JSON.stringify({ test: { full } }) })) { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), s); }
    git('add', '-A'); git('commit', '-q', '-m', 'c1');
    if (ci) process.env.CI = ci; else delete process.env.CI;
    const logs = [];
    assert.equal(await runTestChanged({ root: repo, env: { TURBO_FULL: '1' }, stdio: 'ignore', log: (l) => logs.push(l) }), code);
    return logs.filter((l) => /bail/.test(l));
  };
  const LINE = 'bail: the runner may end this run at its first red test';
  const vitest = (value, more = '') => ({ 'vitest.config.ts': `${more}export default { test: { ${value} } };\n` });
  assert.deepEqual(await said(vitest('bail: 1')), [LINE]);
  assert.deepEqual(await said(vitest('bail: 1'), { code: 0 }), []);
  for (const none of ['bail: 0', 'bail: false, isolate: true', "name: 'bails'", 'bail: process.env.CI ? 1 : 0', "bail: process.env.CI === 'true' ? 3 : undefined", 'bail: isCI ? 1 : 0', 'bail: !!process.env.CI ? 1 : 0']) assert.deepEqual(await said(vitest(none, '// bail: 1 would hide the rest\n')), [], none);
  assert.deepEqual(await said(vitest('bail: process.env.CI ? 1 : 0'), { ci: '1' }), [LINE]);
  assert.deepEqual(await said(vitest('bail: process.env.CI ? 0 : 1')), [LINE]);
  for (const local of ['bail: !process.env.CI ? 1 : 0', 'bail: process.env.CI === undefined ? 1 : 0', "bail: process.env.CI !== 'true' ? 1 : 0"]) assert.deepEqual(await said(vitest(local)), [LINE], local);
  assert.deepEqual(await said(vitest('bail', "import { bail } from './shared';\n")), [LINE], 'a value nobody can read here');
  assert.deepEqual(await said({ 'package.json': JSON.stringify({ jest: { bail: true } }) }, { full: 'jest' }), [LINE]);
  assert.deepEqual(await said({}, { full: 'vitest run --bail=1' }), [LINE]);
  assert.deepEqual(await said({}, { full: 'vitest run --bail 0' }), []);
  // the script behind the command, and which entry it is
  assert.deepEqual(await said({ 'web/package.json': JSON.stringify({ scripts: { unit: 'vitest run --bail 1' } }), 'api/a.js': '' }, { full: [{ dir: 'web', command: 'npm run unit' }, { dir: 'api', command: 'vitest run' }] }), [`web: ${LINE}`]);
  assert.deepEqual(await said({ 'package.json': JSON.stringify({ scripts: { build: 'exit 0', test: 'vitest run --bail=1' } }) }, { full: 'npm run build && npm test' }), [LINE]);
  // another runner beside a config that is not its own
  assert.deepEqual(await said({ ...vitest('bail: 1'), 'test/a.test.js': "require('node:test')('a', () => { throw new Error('x'); });\n" }, { full: 'node --test' }), []);
});

test('#58 end to end: test-changed asks the runner once, runs the chosen files, and says why when it cannot', async (t) => {
  const npx = fakeRunner(t);
  const repo = tmpGitRepo();
  const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), s); };
  for (const [f, s] of Object.entries({ ...FILES, 'package.json': JSON.stringify({ name: 't', scripts: { test: 'vitest run' } }), 'vitest.config.ts': PROJECTS, '.planning/turbo/config.json': JSON.stringify({ test: { full: 'npm test' } }) })) w(f, s);
  git('add', '-A'); git('commit', '-q', '-m', 'c1');
  fs.writeFileSync(path.resolve(repo, git('rev-parse', '--git-path', 'turbo-last-green')), JSON.stringify({ fullSha: git('rev-parse', 'HEAD'), targetedSince: 0 }));
  w('src/b.ts', 'export const b = 2;\n');
  git('commit', '-qam', 'c2');
  const logs = [];
  const run = () => runTestChanged({ root: repo, env: {}, stdio: 'ignore', log: (l) => logs.push(l) });
  npx.list(LIST.map((f) => path.join(repo, f)));
  assert.equal(await run(), 0);
  assert.equal(logs.at(-1), 'targeted: 1 related test file(s)');
  assert.deepEqual(npx.args(), ['--no-install', 'vitest', 'run', '--passWithNoTests=false', 'unit/b.test.ts']);
  npx.list([], 1);
  await run();
  assert.equal(logs.at(-1), 'full: vitest config sets projects, and `vitest list --filesOnly --json` could not say which files are its tests (exit code 1)');
});
