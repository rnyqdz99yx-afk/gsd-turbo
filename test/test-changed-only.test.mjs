import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpGitRepo } from './helpers/tmp.mjs';
import { ISOLATED } from './helpers/slots.mjs';
import { runTestChanged } from '../lib/test-changed.mjs';

// v0.12.0 (the build path's flake rerun): turbo-run test-changed --only <file>... runs those test files alone, each with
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
