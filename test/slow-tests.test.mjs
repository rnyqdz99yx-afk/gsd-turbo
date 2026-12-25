import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpDir } from './helpers/tmp.mjs';
import { slowTests } from '../lib/slow-tests.mjs';
import { runDir } from '../lib/paths.mjs';

// A live run of 2026-12-24: five slow test files made each merge of a build take a quarter of an hour, and nobody was told which.
test('doctor names the slowest test files of the last merges by the times node printed, and offers them for test.merge_skip', () => {
  const root = tmpDir('slow');
  const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' });
  const write = (f, text) => {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), text);
  };
  const config = (t = {}) => write('.planning/turbo/config.json', JSON.stringify({ build: { enabled: true }, test: { full: 'npm test', ...t } }));
  config();
  write('test/slow.test.js', "test('it\\'s the long one', () => {});\ntest(\"the second (with 2 brackets)\", () => {});\n");
  write('test/other.test.js', "test('another long one', () => {});\ntest('in two files', () => {});\ntest(`quick`, () => {});\n");
  write('test/third.test.js', "test('in two files', () => {});\n");
  write('docs/notes.md', "'another long one'\n");
  git('init', '-q');
  git('add', '-A');
  assert.equal(slowTests(root), null, 'no build has merged anything yet');
  const log = (phase, sha, lines, min) => {
    const file = path.join(runDir(root), `build-p${phase}`, `tests-${sha}.log`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `[turbo-test] merge ${sha}: full: x\n\n${lines.join('\n')}\n`);
    const at = new Date(Date.now() - min * 60000);
    fs.utimesSync(file, at, at);
  };
  log('5', 'aaaaaa1', ["✔ it's the long one (40000.5ms)", '✔ the second (with 2 brackets) (25000ms)', '✖ another long one (31000ms)', '✔ in two files (90000ms)', '✔ quick (3ms)', '  ✔ another long one (99000ms)', '✔ made at run time 7 (80000ms)'], 10);
  log('5.1', 'aaaaaa2', ["✔ it's the long one (50000ms)"], 5);
  const got = slowTests(root);
  assert.deepEqual([got.name, got.ok, got.warn], ['slow-tests', true, undefined]);
  assert.equal(got.detail, "the slowest test files of the last 2 merges of a build: test/slow.test.js (65 s), test/other.test.js (31 s). Those that may wait for the phase's full run make each merge shorter in test.merge_skip: \"test/slow.test.js\", \"test/other.test.js\"");
  // what is left out already, or always run, is not offered; older merges count no more
  config({ merge_skip: ['test/slow*'] });
  assert.match(slowTests(root).detail, /merges of a build: test\/other\.test\.js \(31 s\)\. .* added to what is there: "test\/other\.test\.js"$/);
  config({ merge_skip: ['test/slow*'], merge_always: ['test/other.test.js'] });
  assert.equal(slowTests(root), null);
  config();
  for (let i = 0; i < 5; i++) log('6', `bbbbbb${i}`, ['✔ quick (3ms)', '✔ another long one (2000ms)'], 1);
  assert.equal(slowTests(root), null);
});
