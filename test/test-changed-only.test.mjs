import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpDir, tmpGitRepo } from './helpers/tmp.mjs';
import { ISOLATED } from './helpers/slots.mjs';
import { planOnly, runTestChanged } from '../lib/test-changed.mjs';
import { runMergeTests } from '../lib/build-queue.mjs';

// v0.11.7 (the build path's flake rerun): turbo-run test-changed --only <file>... runs those test files alone, each with
// the runner of the test.full entry it belongs to, as a targeted run would; nothing else, and no marker.

const CLI = path.resolve('bin/turbo-run.mjs');
const TEST_OF = (name, value = 1) => `import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { ${name} } from '../src/${name}.js';\ntest('${name}', () => assert.equal(${name}, ${value}));\n`;
const gitIn = (dir) => (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
const markerOf = (dir) => path.resolve(dir, gitIn(dir)('rev-parse', '--git-path', 'turbo-last-green'));

// A committed project: src/a.js and src/b.js with their tests, b's test red; full: the test.full value.
function project({ full = 'node --test', more = {} } = {}) {
  const repo = tmpGitRepo();
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), s); };
  w('package.json', JSON.stringify({ name: 't', type: 'module', scripts: { test: 'node --test' } }));
  w('src/a.js', 'export const a = 1;\n');
  w('test/a.test.js', TEST_OF('a'));
  w('src/b.js', 'export const b = 1;\n');
  w('test/b.test.js', TEST_OF('b', 2));
  w('.planning/turbo/config.json', JSON.stringify({ test: { full } }));
  for (const [f, s] of Object.entries(more)) w(f, s);
  const git = gitIn(repo);
  git('add', '-A');
  git('commit', '-q', '-m', 'c1');
  return { repo, git, w };
}
const runner = (root) => {
  const logs = [];
  return { logs, run: (only) => runTestChanged({ root, stdio: 'ignore', log: (l) => logs.push(l), only }) };
};

test('--only runs the given test files alone and writes no marker', async () => {
  const { repo } = project();
  const r = runner(repo);
  assert.equal(await r.run(['test/a.test.js']), 0, 'the red test/b.test.js did not run');
  assert.deepEqual(r.logs, ['only: targeted: 1 related test file(s)']);
  assert.equal(await r.run(['test/a.test.js', 'test/b.test.js']), 1);
  assert.equal(fs.existsSync(markerOf(repo)), false);
});

test('--only: each file runs in its own test.full entry', async () => {
  const pkg = { 'pkg/package.json': JSON.stringify({ name: 'p', type: 'module', scripts: { test: 'node --test' } }), 'pkg/src/c.js': 'export const c = 1;\n', 'pkg/test/c.test.js': TEST_OF('c', 2) };
  const { repo } = project({ full: ['node --test', { dir: 'pkg', command: 'npm test' }], more: pkg });
  const r = runner(repo);
  assert.equal(await r.run(['pkg/test/c.test.js']), 1);
  assert.deepEqual(r.logs, ['only: pkg: targeted: 1 related test file(s)', 'pkg: failed (exit code 1)']);
  const g = runner(repo);
  assert.equal(await g.run(['test/a.test.js']), 0);
  assert.deepEqual(g.logs, ['only: (root): targeted: 1 related test file(s)']);
});

test('--only refuses what it cannot run alone: exit 2, nothing run', async () => {
  const { repo, w } = project();
  w('test/new.test.js', TEST_OF('a'));
  for (const [files, why] of [
    [['src/a.js'], /^only: cannot run the files alone: src\/a\.js is no test file$/],
    [['test/new.test.js'], /^only: cannot run the files alone: \(root\): no related test for test\/new\.test\.js$/],
    [['../outside.test.js'], /^only: cannot run the files alone: \.\.\/outside\.test\.js is not a file of the project$/],
    [[], /^only: cannot run the files alone: no file given$/],
  ]) {
    const r = runner(repo);
    assert.equal(await r.run(files), 2, files.join(' '));
    assert.equal(r.logs.length, 1, r.logs.join('\n'));
    assert.match(r.logs[0], why);
  }
  // a test.full command that is not the package's test script: its runner cannot be told
  const odd = project({ full: 'node --test test/' });
  const r = runner(odd.repo);
  assert.equal(await r.run(['test/a.test.js']), 2);
  assert.match(r.logs[0], /^only: cannot run the files alone: \(root\): test\.full is not the package test script$/);
});

// #38 (the report's own complaint: a pytest red never ran again alone, so a fixer started on a red a full disk caused):
// a pytest entry runs its own test.full command with the files appended, relative to its directory
const pyPlan = (command, only, allFiles, dir = '') => planOnly({ entries: [{ dir, command }], only, allFiles, packages: [], readFile: () => '', head: 'f'.repeat(40) });

test('#38 --only, pytest: the entry\'s own command with the files, relative to its directory', () => {
  const files = ['pytest.ini', 'tests/conftest.py', 'tests/test_a.py', 'tests/test_b.py', 'app/core.py'];
  const one = pyPlan('python -m pytest -q', ['tests/test_a.py'], files);
  assert.equal(one.refused, null);
  // the files after --: a flag whose value is optional (pytest's --debug, pytest-cov's --cov) takes no file for its value
  // (recorded on pytest 9.2.0: `--debug tests/test_io.py tests/test_parse.py` wrote its log over test_io.py and ran only
  // test_parse.py)
  assert.deepEqual(one.plans.map((p) => p.plan), [{ mode: 'targeted', reason: '1 test file(s), with pytest', groups: [{ cwd: '', cmd: 'bash', args: ['-c', "python -m pytest -q -- 'tests/test_a.py'"], shell: false }] }]);
  const two = pyPlan('pytest -q --cov', ['tests/test_b.py', 'tests/test_a.py'], files);
  assert.deepEqual(two.plans.map((p) => [p.plan.reason, p.plan.groups]), [['2 test file(s), with pytest', [{ cwd: '', cmd: 'bash', args: ['-c', "pytest -q --cov -- 'tests/test_a.py' 'tests/test_b.py'"], shell: false }]]]);
  // an entry of its own: its directory is the run's, the files relative to it
  const nested = pyPlan('pytest', ['py/tests/test_a.py'], files.map((f) => `py/${f}`), 'py');
  assert.deepEqual(nested.plans.map((p) => p.plan.groups), [[{ cwd: 'py', cmd: 'bash', args: ['-c', "pytest -- 'tests/test_a.py'"], shell: false }]]);
  // under a root entry of another runner
  const under = planOnly({ entries: [{ dir: '', command: 'npm test' }, { dir: 'py', command: 'pytest' }], only: ['py/tests/test_a.py'], allFiles: files.map((f) => `py/${f}`), packages: [], readFile: () => '', head: 'f'.repeat(40) });
  assert.deepEqual(under.plans.map((p) => p.plan.groups), [[{ cwd: 'py', cmd: 'bash', args: ['-c', "pytest -- 'tests/test_a.py'"], shell: false }]]);
});

test('#38 --only, pytest: refused where the files alone could run otherwise than the full run ran them', () => {
  const files = ['pytest.ini', 'tests/test_a.py', 'sub/pytest.ini', 'sub/tests/test_b.py', 'lib/setup.py', 'lib/tests/test_c.py'];
  for (const [command, only, why] of [
    // a word after pytest that is no flag: a path of the command's own, or an option's value (the two look alike)
    ['pytest -q tests/', ['tests/test_a.py'], /^\(root\): test\.full is not pytest with flags alone/],
    ['python -m pytest -p no:cacheprovider', ['tests/test_a.py'], /^\(root\): test\.full is not pytest with flags alone/],
    // a wrapper whose way with more words is not known
    ['uv run pytest -q', ['tests/test_a.py'], /^\(root\): test\.full is not pytest with flags alone/],
    // a -- of its own: what follows it would be no flag
    ['pytest -q --', ['tests/test_a.py'], /^\(root\): test\.full is not pytest with flags alone/],
    // a file under a directory of its own that may hold pytest's configuration (recorded on pytest 9.2.0: run alone, a
    // nested pytest.ini became its rootdir and configuration, and its addopts deselected the red test)
    ['pytest -q', ['sub/tests/test_b.py'], /^\(root\): sub\/tests\/test_b\.py is under sub\/pytest\.ini, from which pytest would take another rootdir$/],
    ['pytest -q', ['lib/tests/test_c.py'], /^\(root\): lib\/tests\/test_c\.py is under lib\/setup\.py, from which pytest would take another rootdir$/],
  ]) {
    const r = pyPlan(command, only, files);
    assert.deepEqual(r.plans, [], command);
    assert.match(r.refused, why, `${command} ${only}`);
  }
  // a file of a pytest entry inside another pytest entry's directory: the outer entry's run may have named it, under its
  // own rootdir and configuration, which the inner entry's run alone would not have
  const both = planOnly({ entries: [{ dir: '', command: 'pytest -q' }, { dir: 'pkg', command: 'pytest -q' }], only: ['pkg/tests/test_x.py'], allFiles: ['pytest.ini', 'pkg/pytest.ini', 'pkg/tests/test_x.py'], packages: [], readFile: () => '', head: 'f'.repeat(40) });
  assert.deepEqual(both.plans, []);
  assert.equal(both.refused, 'pkg: pkg/tests/test_x.py is inside (root), another pytest entry, whose run may have named it under its own rootdir and configuration');
});

// A committed pytest project (test.full `pytest -q`) and, first on PATH, a pytest that writes its arguments to `args`
// beside it, prints `out` and exits with `code`: the files a run alone hands to pytest, and what turbo makes of its exit
function pytestProject(t) {
  const bin = tmpDir('bin');
  fs.writeFileSync(path.join(bin, 'pytest'), '#!/bin/sh\nd=$(dirname "$0")\nprintf \'%s\\n\' "$@" > "$d/args"\ncat "$d/out" 2>/dev/null\nexit "$(cat "$d/code")"\n');
  fs.chmodSync(path.join(bin, 'pytest'), 0o755);
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${PATH}`;
  t.after(() => {
    process.env.PATH = PATH;
  });
  const repo = tmpGitRepo();
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), s); };
  w('pytest.ini', '[pytest]\n');
  w('tests/test_a.py', 'def test_a():\n    assert 1 == 2\n');
  w('tests/test_b.py', 'def test_b():\n    pass\n');
  w('.planning/turbo/config.json', JSON.stringify({ test: { full: 'pytest -q' } }));
  const git = gitIn(repo);
  git('add', '-A');
  git('commit', '-q', '-m', 'c1');
  const as = (code, out = '') => {
    fs.writeFileSync(path.join(bin, 'code'), String(code));
    fs.writeFileSync(path.join(bin, 'out'), out);
  };
  return { repo, as, args: () => fs.readFileSync(path.join(bin, 'args'), 'utf8').split('\n').filter(Boolean) };
}

test('#38 --only, pytest: the files go to pytest; a run alone that ran no test (exit 5) or found no file (exit 4) is red as a whole', async (t) => {
  const p = pytestProject(t);
  p.as(0, '1 passed in 0.01s\n');
  const r = runner(p.repo);
  assert.equal(await r.run(['tests/test_a.py']), 0);
  assert.deepEqual(r.logs, ['only: targeted: 1 test file(s), with pytest']);
  assert.deepEqual(p.args(), ['-q', '--', 'tests/test_a.py']);
  // as the build path's run alone reads it (lib/build-queue.mjs runMergeTests): never green
  for (const [code, out] of [[5, '1 deselected in 0.01s\n'], [4, 'ERROR: file or directory not found: tests/test_a.py\n\nno tests ran in 0.01s\n']]) {
    p.as(code, out);
    const m = await runMergeTests(p.repo, tmpDir('run'), '5', { only: ['tests/test_a.py'], timeoutMin: 1 });
    assert.deepEqual([m.green, m.code, m.whole], [false, code, `the run ended with exit code ${code}`], out);
  }
});

test('CLI: turbo-run test-changed --only <file>', () => {
  const { repo } = project();
  const cli = (...a) => spawnSync(process.execPath, [CLI, ...a], { cwd: repo, env: ISOLATED, encoding: 'utf8', windowsHide: true });
  const ok = cli('test-changed', '--only', 'test/a.test.js');
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /\[turbo-test\] only: targeted: 1 related test file\(s\)/);
  assert.equal(cli('test-changed', '--only', 'test/a.test.js', '--only', 'test/b.test.js').status, 1);
  for (const args of [['test-changed', '--only'], ['test-changed', '--only', 'test/a.test.js', '--merge', 'HEAD']]) {
    const bad = cli(...args);
    assert.equal(bad.status, 2, args.join(' '));
    assert.match(bad.stderr, /^usage: turbo-run test-changed \[--only <test file>\]\.\.\./);
  }
});
