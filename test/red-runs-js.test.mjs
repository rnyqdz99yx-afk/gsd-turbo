import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { failingFiles, failingTests, failureSigns, filePassed, passingTests, redLine, testFiles, wholeRed } from '../lib/build-queue.mjs';
import { envSign } from '../lib/build.mjs';
import * as runs from './fixtures/red-runs-js.mjs';
import { PYTEST_Q, PYTEST_TWO_RUNS } from './fixtures/red-runs.mjs';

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

test('a todo\'s reason may hold brackets', () => {
  assert.deepEqual(ids('✖ later (3.6ms) # waits for the fix (#12)\n✖ soon (2ms) # see plan (b)\n✖ real (1ms)\n'), ['real']);
});

// The read before the release. vitest's verbose reporter (3 to 5) names the project and the file in its tree line too: a second red
// test whose file was «|web| src/a.test.ts», so none of the run ran again alone
test('vitest\'s verbose reporter: the tree line and the FAIL line are one test, with a project and with a line number', () => {
  for (const [label, name] of [['|web| ', ' |web|'], ['', '']]) {
    for (const at of ['', ':3:1']) {
      const run = [` × ${label}src/a.test.ts${at} > door > opens 12ms`, '   → expected 1 to be 2', '', ` FAIL  ${label}src/a.test.ts${at} > door > opens`, 'AssertionError: expected 1 to be 2', ''].join('\n');
      assert.deepEqual(ids(run), [`src/a.test.ts > door > opens${name}`]);
      assert.deepEqual(failingFiles(run, ids(run), { root }), ['src/a.test.ts']);
    }
  }
  assert.deepEqual(ids('   × |x| is absolute 3ms\n FAIL  test/a.test.ts > |x| is absolute\n'), ['test/a.test.ts > |x| is absolute']);
  // a suite whose name looks like a file with a line, or like one behind a label
  for (const name of ['a.b:3 > opens', '|x| is.abs > opens']) assert.deepEqual(ids(`   × ${name} 5ms\n FAIL  src/a.test.ts > ${name}\n`), [`src/a.test.ts > ${name}`]);
});

test('vitest: a test tried again (retry, repeats) or with its memory printed is one test, and runs again alone', () => {
  for (const more of [' (retry x2)', ' (repeat x3)', ' (retry x1) (repeat x3)', ' 34 MB heap used', ' (retry x2) 34 MB heap used']) {
    const run = `   × waits 50ms 12ms${more}\n     → x\n   ✓ closes 1ms${more}\n\n FAIL  src/a.test.ts > waits 50ms\nAssertionError: x\n`;
    assert.deepEqual(ids(run), ['src/a.test.ts > waits 50ms'], more);
    assert.deepEqual(failingFiles(run, ids(run), { root }), ['src/a.test.ts'], more);
    assert.deepEqual([...passingTests(run)], ['closes'], more);
  }
});

// a test red at the phase base read as a new one in every run
test('node-tap: the time behind a name is no part of it', () => {
  const run = (ms) => `TAP version 14\nnot ok 1 - test/a.js # time=${ms}ms\nok 2 - test/b.js # time=${ms}ms\nnot ok 3 - part # time=${ms}ms {\n}\n`;
  assert.deepEqual(ids(run('532.114')), ['part', 'test/a.js']);
  assert.deepEqual(ids(run('498.2')), ids(run('532.114')));
  assert.deepEqual([...passingTests(run('12.3'))], ['test/b.js']);
});

// H1-11: beside a test red at the phase base the error was not seen, and the merge that brought it counted green
test('H1-11 an error vitest caught outside its tests makes the run red as a whole', () => {
  const why = 'vitest caught 1 error outside its tests («Unhandled Errors»)';
  assert.equal(wholeRed(runs.VITEST5_ERRORS, 1), why);
  assert.equal(wholeRed(runs.VITEST5_ERRORS_COLOR, 1), why);
});

// v0.13.11: vitest's default reporter and pytest without -v name no test that passed. That the whole file of a red test was green in the
// other run is said by the file's own line, and only a line that leaves no doubt counts: a real red called a flake would be merged
test('filePassed: a red test was green in the other run when its whole file was, in vitest\'s default output and in pytest\'s', () => {
  const passed = (id, red, green, labels) => filePassed(id, testFiles(red), testFiles(green), labels);
  for (const [version, [one, two]] of Object.entries(runs.VITEST_TWO_RUNS)) {
    assert.equal(passed('test/a.test.ts > suite > counts', one, two), true, version);
    assert.equal(passed('test/b.test.ts > opens', two, one), true, version);
    assert.equal(passed('test/self.test.ts > goes', one, two), false, `${version}: it skipped itself in the other run`);
    assert.equal(passed('test/b.test.ts > opens', two, two), false, `${version}: red there too`);
    assert.equal(passed('test/a.test.ts > suite > counts', two, two), false, `${version}: red in neither`);
    assert.equal(passed('test/gone.test.ts > opens', one, two), false, version);
    assert.equal(passed('test/a.test.ts > suite > counts', one, two.replaceAll('(3 tests) ', '(2 tests) ')), false, `${version}: a test fewer there`);
    assert.equal(passed('opens', two, one), false, 'a test whose file is unknown');
  }
  const [one, two] = PYTEST_TWO_RUNS;
  assert.deepEqual(testFiles(one).get('tests/test_a.py'), [{ tests: 92, failed: true, passed: false }], 'the line it goes on in counts too');
  assert.equal(passed('tests/test_a.py::test_one', one, two), true);
  assert.equal(passed('tests/test_b.py::test_b', two, one), true);
  assert.equal(passed('tests/test_tear.py::test_t', one, two), false, 'a mark more: the test, and its teardown');
  for (const under of ['words of its own', '..R.']) assert.equal(passed('tests/test_b.py::test_b', two, one.replace(/(test_b\.py \..*\r\n)/, `$1${under}\r\n`)), false, under);
  assert.equal(passed('tests/test_b.py::test_b', PYTEST_Q, PYTEST_Q), false, '-q names no file');
});

// v0.13.11 (the hostile read): with `bail` a run ends at its first red test, and a test that is red in every run after it was seen in none
test('a run of vitest or jest that ended before all of its tests ran is red as a whole; a whole one with skipped files is not', () => {
  const BAIL = '[turbo-test] bail: the runner may end this run at its first red test\n';
  const HIDDEN = 'the runner may end a run at its first red test (bail), and this output does not show that every test ran';
  for (const run of runs.VITEST5_BAIL_SERIAL) for (const more of ['', BAIL]) assert.equal(wholeRed(run + more, 1), 'vitest ended this run early: 1 of its 3 test files did not run');
  assert.equal(wholeRed(runs.JEST_BAIL[0], 1), 'jest ended this run early: 5 of its 6 test files did not run');
  assert.equal(wholeRed(runs.JEST_BAIL[1], 1), 'jest ended this run early: 3 of its 6 test files did not run');
  // the red test was not the last of its file: the ones after it stand in no number
  assert.equal(wholeRed(' ❯ a.test.ts (3 tests | 1 failed) 6ms\n FAIL  a.test.ts > one\n\n Test Files  1 failed (1)\n      Tests  1 failed (3)\n', 1), 'vitest ended this run early: 2 of its 3 tests did not run');
  // what was at work then, and in vitest 1 what never began, counts as skipped: only the setting tells it from a test that is always skipped
  for (const run of [...runs.VITEST5_BAIL_AT_WORK, runs.VITEST1_BAIL]) assert.deepEqual([wholeRed(run, 1), wholeRed(run + BAIL, 1)], [null, HIDDEN]);
  assert.equal(wholeRed(` FAIL  test/a.test.ts > opens\nError: x\n[turbo-test] web: ${BAIL.slice(13)}`, 1), HIDDEN, 'a reporter that counts nothing');
  // whole runs: every number adds up, and with the setting nothing in them was skipped
  for (const run of [runs.VITEST5_PROJECTS, runs.VITEST4_PROJECTS_COLOR, runs.JEST_WHOLE]) for (const more of ['', BAIL]) assert.equal(wholeRed(run + more, 1), null);
  for (const two of Object.values(runs.VITEST_TWO_RUNS)) for (const run of two) assert.equal(wholeRed(`${run}\n FAIL  test/a.test.ts > plain\n`, 1), null);
  // the line is never the one that names a red run
  assert.equal(redLine(`Error: no config\n${BAIL}`), 'Error: no config');
});

test('filePassed: a file\'s line is told apart by its project, and two entries with a file of one name both have to be there', () => {
  const passed = (id, red, green, labels) => filePassed(id, testFiles(red), testFiles(green), labels);
  const id = 'unit/a.test.ts > suite > counts |unit|';
  const green = runs.VITEST5_PROJECTS.replace('❯ |unit| unit/a.test.ts (1 test | 1 failed)', '✓ |unit| unit/a.test.ts (1 test)');
  assert.equal(passed(id, runs.VITEST5_PROJECTS, green), true);
  assert.equal(passed(id, runs.VITEST5_PROJECTS_COLOR, green), true);
  assert.equal(passed(id, runs.VITEST5_PROJECTS, green.replace('|unit| unit/a', '|web| unit/a')), false, 'the same file in another project');
  assert.deepEqual([...testFiles(runs.VITEST5_PROJECTS_COLOR)].sort(), [...testFiles(runs.VITEST5_PROJECTS)].sort());
  // web and api each have a src/a.test.ts, and an entry's own output names it so
  const run = (...rows) => rows.map((r) => ` ${r} 3ms`).join('\n');
  const red = run('✓ src/a.test.ts (2 tests)', '❯ src/a.test.ts (2 tests | 1 failed)');
  const web = 'web/src/a.test.ts > opens';
  const ok = '✓ src/a.test.ts (2 tests)';
  assert.equal(passed(web, red, run(ok, ok), ['api', 'web']), true);
  assert.equal(passed(web, red, run(ok), ['api', 'web']), false, 'one of the two did not get so far');
  assert.equal(passed(web, red, run(ok, '✓ src/a.test.ts (2 tests | 1 skipped)'), ['api', 'web']), false);
  assert.equal(passed(web, red, run(ok, ok)), false, 'no entry of that name');
  // an entry of the root runs web's file as well: both have to be green
  const both = `${red}\n${run('❯ web/src/a.test.ts (2 tests | 1 failed)')}`;
  assert.equal(passed(web, both, run(ok, ok, '✓ web/src/a.test.ts (2 tests)'), ['(root)', 'web']), true);
  assert.equal(passed(web, both, run(ok, ok, '✓ web/src/a.test.ts (2 tests | 1 skipped)'), ['(root)', 'web']), false);
  // a long line costs no time
  const at = Date.now();
  for (const line of [`✓ ${'a ('.repeat(70000)}`, `✓ ${' '.repeat(200000)}x`, `✓ a (1 test${' | 1 a'.repeat(40000)}`, `${'a.py'.repeat(50000)} .`, `tests/test_a.py ${'.'.repeat(200000)}!`]) testFiles(`${line}\n${line}\n`);
  assert.ok(Date.now() - at < 2000, `${Date.now() - at} ms`);
});

test('#60 a run alone that was refused says why', () => {
  assert.equal(wholeRed('[turbo-test] only: cannot run the files alone: (root): vitest config sets isolate\n', 2), 'cannot run the files alone: (root): vitest config sets isolate');
  assert.equal(wholeRed('anything\n', 2), 'the run ended with exit code 2');
});
