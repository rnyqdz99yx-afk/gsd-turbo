import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { failingFiles, failingTests, failureSigns, passingTests, redLine, wholeRed } from '../lib/build-queue.mjs';
import { envSign } from '../lib/build.mjs';
import * as runs from './fixtures/red-runs-js.mjs';

// v0.13.2: the readers of a red run over recorded output of vitest 3 to 5 and node --test (test/fixtures/red-runs-js.mjs)
const root = path.resolve('js-root');
const ids = (text) => failingTests(text, { roots: [root] });

// GitHub #60 and J4-15: «|browser| tests/a.test.ts» was taken for the file, --only refused it, and in a project with vitest's
// `projects` no flake was ever excused: three of one day cost a fixer, a card and one more run of 4800 tests each
test('#60 vitest with named projects: the label is no part of the file, so the red test runs alone', () => {
  for (const run of [runs.VITEST5_PROJECTS, runs.VITEST4_PROJECTS]) {
    assert.deepEqual(ids(run), ['unit/a.test.ts > suite > counts |unit|'], 'one test, not a second one of the tree line');
    assert.deepEqual(failingFiles(run, ids(run), { root }), ['unit/a.test.ts']);
    assert.equal(wholeRed(run, 1), null);
    assert.equal(failureSigns(run)['unit/a.test.ts > suite > counts |unit|']?.line, 'AssertionError: expected 1 to be 9 // Object.is equality');
  }
  // two projects run one file: two tests
  const two = [' FAIL  |chromium| test/a.test.ts > opens', 'Error: one', '', ' FAIL  |webkit| test/a.test.ts > opens', 'Error: two', ''].join('\n');
  assert.deepEqual(ids(two), ['test/a.test.ts > opens |chromium|', 'test/a.test.ts > opens |webkit|']);
  assert.deepEqual(failingFiles(two, ids(two), { root }), ['test/a.test.ts']);
  // a test's own name may begin with a bar
  assert.deepEqual(ids(' FAIL  test/a.test.ts > |x| is absolute'), ['test/a.test.ts > |x| is absolute']);
});

test('vitest: a file that does not load is named by itself; a project with a folder of its own by its path from the root', () => {
  assert.deepEqual(ids(runs.VITEST5_ERRORS), ['test/load.test.ts > (the file did not load)', 'test/red.test.ts > red one']);
  assert.deepEqual(failingFiles(runs.VITEST5_ERRORS, ids(runs.VITEST5_ERRORS), { root }), ['test/load.test.ts', 'test/red.test.ts'], 'none of them until v0.13.2');
  assert.deepEqual(ids(runs.VITEST5_FOLDERS), ['packages/web/src/load.test.ts > (the file did not load) |web part|', 'src/a.test.ts > opens |api part|', 'src/a.test.ts > opens |web part|']);
});

test('vitest: a line number behind the file is no part of it (includeTaskLocation; vitest 5 and 4 print it so)', () => {
  for (const at of [':2', ':2:1', '']) assert.deepEqual(ids(` FAIL  |web| test/a.test.ts${at} > in the app`), ['test/a.test.ts > in the app |web|']);
  assert.deepEqual(ids(' FAIL  test/a.test.ts > at 10:30 > opens'), ['test/a.test.ts > at 10:30 > opens']);
  // vitest 2 writes the label without a space before it and two behind
  assert.deepEqual(ids(' FAIL |web part|  src/a.test.ts > opens'), ['src/a.test.ts > opens |web part|']);
});

// connections to this machine that failed in several files are a fault of the machine: files are told apart behind a label too
test('envSign reads the files of a project of vitest\'s', () => {
  const run = (label) => ['a', 'b', 'c'].flatMap((n) => [` FAIL  ${label}test/${n}.test.ts > opens`, 'Error: connect ECONNREFUSED 127.0.0.1:5432', '']).join('\n');
  assert.ok(envSign(run(''), 1));
  assert.deepEqual(envSign(run('|web| '), 1), envSign(run(''), 1));
});

// H1-8: under a supervisor started at logon or from a terminal vitest colours its output on Windows, also into a file
test('H1-8 a coloured run reads as the plain one: names, files, signatures, the red line', () => {
  for (const [color, plain] of [[runs.VITEST5_PROJECTS_COLOR, runs.VITEST5_PROJECTS], [runs.VITEST4_PROJECTS_COLOR, runs.VITEST4_PROJECTS], [runs.VITEST5_ERRORS_COLOR, runs.VITEST5_ERRORS]]) {
    assert.match(color, /\x1b\[/);
    assert.deepEqual(ids(color), ids(plain));
    assert.deepEqual(failingFiles(color, ids(color), { root }), failingFiles(plain, ids(plain), { root }));
    assert.deepEqual(Object.values(failureSigns(color)).map((s) => s.sig), Object.values(failureSigns(plain)).map((s) => s.sig));
    assert.equal(wholeRed(color, 1), wholeRed(plain, 1));
    assert.doesNotMatch(redLine(color), /\x1b/);
  }
  assert.deepEqual(ids(runs.VITEST3_PROJECTS_COLOR), ['unit/a.test.ts > suite > counts |unit|']);
  // node's spec reporter under FORCE_COLOR, an entry's own line behind it, and a fault of the machine
  const node = ['\x1b[31m✖ parses \x1b[90m(1.2ms)\x1b[39m\x1b[39m', 'test at test/a.test.js:3:1', '\x1b[31m✖ parses \x1b[90m(1.2ms)\x1b[39m\x1b[39m', '  \x1b[31mError: listen EADDRINUSE: address already in use :::3000\x1b[39m', '\x1b[0m[turbo-test] api: failed (exit code 1)'].join('\n');
  assert.deepEqual(ids(node), ['api/test/a.test.js > parses', 'parses']); // (H1-9: by its entry's directory)
  assert.deepEqual(failingFiles(node, ['parses'], { root }), ['api/test/a.test.js']);
  assert.ok(envSign(node, 1));
  assert.ok(passingTests('\x1b[32m✔ fine \x1b[90m(0.3ms)\x1b[39m\x1b[39m\n').has('fine'));
});

// H1-10: node counts a red test marked todo as no failure and exits 0 for it; it was a new red in every run
test('H1-10 a red test marked todo is no failure, a test named after the marker is one', () => {
  assert.deepEqual(ids(runs.NODE_TODO_SPEC), ['keeps the # TODO marker', 'old red', 'todo.test.mjs > keeps the # TODO marker', 'todo.test.mjs > old red']);
  assert.deepEqual(ids(runs.NODE_TODO_TAP).filter((x) => !x.includes(' > ')), ['keeps the \\# TODO marker', 'old red']);
  assert.deepEqual(Object.keys(failureSigns(runs.NODE_TODO_SPEC)).filter((x) => /not made|decision/.test(x)), []);
  // a name that holds a time and a # of its own
  assert.deepEqual(ids('✖ waits (3ms) # soon (5.1ms)\n'), ['waits (3ms) # soon']);
});

// H1-11: beside a test red at the phase base the error was not seen, and the merge that brought it counted green
test('H1-11 an error vitest caught outside its tests makes the run red as a whole', () => {
  const why = 'vitest caught 1 error outside its tests («Unhandled Errors»)';
  assert.equal(wholeRed(runs.VITEST5_ERRORS, 1), why);
  assert.equal(wholeRed(runs.VITEST5_ERRORS_COLOR, 1), why);
});

test('#60 a run alone that was refused says why', () => {
  assert.equal(wholeRed('[turbo-test] only: cannot run the files alone: (root): vitest config sets isolate\n', 2), 'cannot run the files alone: (root): vitest config sets isolate');
  assert.equal(wholeRed('anything\n', 2), 'the run ended with exit code 2');
});
