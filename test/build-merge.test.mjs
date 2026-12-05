import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { gitIn } from './helpers/slots.mjs';
import { buildRepo } from './helpers/build.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { distinctTests, lockfileMissing } from '../lib/build.mjs';
import { planLabels } from '../lib/test-changed.mjs';
import { BuildLocked, MERGE_RETRY_MS, buildLockFile, createSliceWorktree, failingFiles, failingTests, failureSig, failureSigns, fullRun, mergeSlice, mergeSubject, passingTests, redLine, SIG_INPUT_MAX, runMergeTests, testIdFile, wholeRed } from '../lib/build-queue.mjs';
import * as queue from '../lib/build-queue.mjs';
import { NODE_PY_NAMED, NODE_PY_NAMED_TAP, NODE_QUOTES_MARK, PYTEST_EDGE_Q, PYTEST_EDGE_RED, PYTEST_HANG_Q, PYTEST_HANG_V, PYTEST_ONLY_ALONE, PYTEST_ONLY_FULL, PYTEST_PLAIN, PYTEST_Q, PYTEST_RED, PYTEST_V, TREE_MARK, VITEST_MERGED, VITEST_RED, vitestRun } from './fixtures/red-runs.mjs';

const PLANS = ['33-01', '33-02', '33-03', '33-04'].map((id) => ({ id, files: [`src/${id}.js`] }));
const TEST_OF = (name) => `import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { ${name} } from '../src/${name}.js';\ntest('${name}', () => assert.equal(${name}, 1));\n`;

function lane() {
  const l = buildRepo({ plans: PLANS });
  l.write('src/a.js', 'export const a = 1;\n');
  l.write('test/a.test.js', TEST_OF('a'));
  l.write('src/b.js', 'export const b = 1;\n');
  l.write('test/b.test.js', TEST_OF('b'));
  l.write('src/shared.js', 'export const shared = 0;\n');
  l.commit('feat: code');
  return l;
}
const head = (l) => l.git('rev-parse', 'HEAD');
const exists = (p) => fs.existsSync(p);
const branchExists = (root, b) => { try { gitIn(root, 'rev-parse', '--verify', '-q', `refs/heads/${b}`); return true; } catch { return false; } };
const mergeHead = (root) => { try { gitIn(root, 'rev-parse', '-q', '--verify', 'MERGE_HEAD'); return true; } catch { return false; } };

// A builder's work in the slice worktree: files, a commit, then its SUMMARY committed (summary: false leaves it out).
function built(l, id, files = { [`src/${id}.js`]: `export const x = '${id}';\n` }, { summary = '# Summary\n\n## Self-Check: PASSED\n', base = head(l) } = {}) {
  const w = createSliceWorktree(l.root, { phase: '33', id, baseSha: base });
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(w.path, f)), { recursive: true });
    fs.writeFileSync(path.join(w.path, f), text);
  }
  gitIn(w.path, 'add', '-A');
  gitIn(w.path, 'commit', '-q', '--allow-empty', '-m', `feat(${id}): work`);
  if (summary !== false) {
    fs.writeFileSync(path.join(w.path, ...`${l.rel}/${id}-SUMMARY.md`.split('/')), summary);
    gitIn(w.path, 'add', '-A');
    gitIn(w.path, 'commit', '-q', '-m', `docs(${id}): summary`);
  }
  return { phase: '33', id, ...w };
}
const kept = (l, s, before) => {
  assert.equal(head(l), before, 'HEAD unchanged');
  assert.equal(mergeHead(l.root), false, 'no MERGE_HEAD');
  assert.equal(l.git('status', '--porcelain'), '', 'a clean checkout');
  assert.equal(branchExists(l.root, s.branch), true, 'the branch kept');
  assert.equal(exists(s.path), true, 'the worktree kept');
};

test('two siblings from one base merge in either order', () => {
  const l = lane();
  const base = head(l);
  const two = built(l, '33-02', undefined, { base });
  const three = built(l, '33-03', undefined, { base });
  const r3 = mergeSlice(l.root, three);
  const r2 = mergeSlice(l.root, two);
  for (const [r, id] of [[r3, '33-03'], [r2, '33-02']]) {
    assert.match(r.sha, /^[0-9a-f]{40}$/, JSON.stringify(r));
    assert.equal(r.blocked, undefined);
    assert.equal(l.git('rev-list', '--parents', '-n', '1', r.sha).split(' ').length, 3, 'two parents');
    assert.equal(l.git('log', '-1', '--format=%s', r.sha), `chore(phase-33): merge slice ${id}`);
    assert.equal(mergeSubject('33', id), `chore(phase-33): merge slice ${id}`);
  }
  assert.equal(head(l), r2.sha);
  for (const s of [two, three]) {
    assert.equal(exists(s.path), false);
    assert.equal(branchExists(l.root, s.branch), false);
  }
  const four = createSliceWorktree(l.root, { phase: '33', id: '33-04', baseSha: head(l) });
  for (const f of ['src/33-02.js', 'src/33-03.js', `${l.rel}/33-02-SUMMARY.md`, `${l.rel}/33-03-SUMMARY.md`]) assert.ok(exists(path.join(four.path, f)), f);
});

test('artifacts are checked before anything is merged', () => {
  const l = lane();
  const before = head(l);
  const none = built(l, '33-02', undefined, { summary: false });
  assert.deepEqual(mergeSlice(l.root, none), { blocked: true, kind: 'artifacts', reason: 'no .planning/phases/33-demo/33-02-SUMMARY.md on turbo-build/33-02' });
  kept(l, none, before);

  const failed = built(l, '33-03', undefined, { summary: '# Summary\n\n## Self-Check: FAILED\n\n- tests red\n' });
  const f = mergeSlice(l.root, failed);
  assert.deepEqual([f.blocked, f.kind], [true, 'artifacts']);
  assert.match(f.reason, /Self-Check: FAILED/);
  kept(l, failed, before);

  const dirty = built(l, '33-04');
  fs.writeFileSync(path.join(dirty.path, 'notes.txt'), 'left over\n');
  const d = mergeSlice(l.root, dirty);
  assert.deepEqual([d.blocked, d.kind], [true, 'dirty']);
  assert.match(d.reason, /notes\.txt/);
  kept(l, dirty, before);
  fs.rmSync(path.join(dirty.path, 'notes.txt'));

  fs.writeFileSync(path.join(l.root, 'src', 'a.js'), 'export const a = 1; // edited\n');
  const c = mergeSlice(l.root, dirty);
  assert.deepEqual([c.blocked, c.kind], [true, 'checkout']);
  assert.match(c.reason, /src\/a\.js/);
  assert.equal(head(l), before);
  assert.equal(exists(dirty.path), true);
  l.git('checkout', '--', 'src/a.js');

  // a SUMMARY already in HEAD and a branch with no commit beyond it
  const l2 = lane();
  l2.write(`${l2.rel}/33-02-SUMMARY.md`, '# Summary\n');
  const b2 = l2.commit('docs(33-02): summary');
  const empty = { phase: '33', id: '33-02', ...createSliceWorktree(l2.root, { phase: '33', id: '33-02', baseSha: b2 }) };
  assert.deepEqual(mergeSlice(l2.root, empty), { blocked: true, kind: 'artifacts', reason: 'no commit on turbo-build/33-02' });
  kept(l2, empty, b2);
});

test('a conflict is aborted', () => {
  const l = lane();
  const base = head(l);
  const one = built(l, '33-02', { 'src/shared.js': 'export const shared = 2;\n' }, { base });
  const two = built(l, '33-03', { 'src/shared.js': 'export const shared = 3;\n' }, { base });
  assert.ok(mergeSlice(l.root, one).sha);
  const after = head(l);
  const r = mergeSlice(l.root, two);
  assert.deepEqual([r.blocked, r.kind], [true, 'conflict']);
  assert.match(r.reason, /merge conflict in src\/shared\.js/);
  kept(l, two, after);
});

test('a held index.lock is waited for', () => {
  const l = lane();
  const s = built(l, '33-02');
  const lock = path.join(l.root, '.git', 'index.lock');
  fs.writeFileSync(lock, '');
  const sleeps = [];
  const r = mergeSlice(l.root, s, { sleep: (ms) => { sleeps.push(ms); fs.rmSync(lock, { force: true }); } });
  assert.match(r.sha ?? '', /^[0-9a-f]{40}$/, JSON.stringify(r));
  assert.deepEqual(sleeps, [2000]);

  const l2 = lane();
  const before = head(l2);
  const s2 = built(l2, '33-02');
  fs.writeFileSync(path.join(l2.root, '.git', 'index.lock'), '');
  const waited = [];
  const r2 = mergeSlice(l2.root, s2, { sleep: (ms) => waited.push(ms) });
  assert.deepEqual([r2.blocked, r2.kind], [true, 'lock']);
  assert.match(r2.reason, /index\.lock/);
  assert.deepEqual(waited, [...MERGE_RETRY_MS]);
  assert.deepEqual(waited, [2000, 4000, 8000]);
  kept(l2, s2, before);
});

test('already merged (a crash after the merge)', () => {
  const l = lane();
  const s = built(l, '33-02');
  const tip = gitIn(s.path, 'rev-parse', 'HEAD');
  const first = mergeSlice(l.root, s);
  assert.ok(first.sha);
  const merges = l.git('rev-list', '--count', '--merges', 'HEAD');
  l.git('branch', s.branch, tip);
  const again = mergeSlice(l.root, s);
  assert.deepEqual(again, { sha: first.sha, already: true });
  assert.equal(l.git('rev-list', '--count', '--merges', 'HEAD'), merges);
  assert.equal(branchExists(l.root, s.branch), false, 'the merged branch goes');
});

test('the build lock orders merges', () => {
  const l = lane();
  const before = head(l);
  const s = built(l, '33-02');
  const file = buildLockFile(l.root, '33');
  assert.equal(file, path.join(l.root, '.planning', 'turbo', 'locks', 'build-p33'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${process.pid}-held-by-a-live-process`);
  assert.throws(() => mergeSlice(l.root, s, { lockWaitMs: 200 }), (e) => e instanceof BuildLocked && /build-p33/.test(e.message));
  assert.equal(head(l), before, 'the merge did not run');
  assert.ok(exists(file), 'the other owner\'s lock is left alone');
});

test('a lock a dead build left is taken over at once; a very old one even when its pid runs again', () => {
  const dead = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;
  for (const [token, ageMs] of [[`${dead}-a-killed-build`, 60000], [`${process.pid}-a-reused-pid`, 31 * 60000]]) {
    const l = lane();
    const s = built(l, '33-02');
    const file = buildLockFile(l.root, '33');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, token);
    const at = new Date(Date.now() - ageMs);
    fs.utimesSync(file, at, at);
    const t0 = Date.now();
    const r = mergeSlice(l.root, s, { lockWaitMs: 5000 });
    assert.match(r.sha ?? '', /^[0-9a-f]{40}$/, `${token}: ${JSON.stringify(r)}`);
    assert.ok(Date.now() - t0 < 5000, 'not waited out');
    assert.equal(exists(file), false, 'released');
  }
  // a fresh lock is waited on, even when its owner is gone: it may still be writing its token
  const l = lane();
  const s = built(l, '33-02');
  const file = buildLockFile(l.root, '33');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${dead}-just-made`);
  assert.throws(() => mergeSlice(l.root, s, { lockWaitMs: 300 }), BuildLocked);
});

test('runMergeTests: the targeted tests of one merge, a red one, a retest', async () => {
  const l = lane();
  const runDir = path.join(l.root, '.planning', 'turbo', 'run');
  const first = await runMergeTests(l.root, runDir, '33', { sha: null });
  assert.equal(first.green, true, fs.readFileSync(first.log, 'utf8'));
  assert.match(path.basename(first.log), /^tests-retest-\d+\.log$/);
  assert.equal(path.dirname(first.log), path.join(runDir, 'build-p33'));
  assert.match(fs.readFileSync(first.log, 'utf8'), /\[turbo-test\] full: no previous full green run/);

  const green = built(l, '33-02', { 'src/b.js': 'export const b = 1; // slice\n' });
  const g = mergeSlice(l.root, green);
  const r = await runMergeTests(l.root, runDir, '33', { sha: g.sha });
  assert.deepEqual([r.green, r.code], [true, 0], fs.readFileSync(r.log, 'utf8'));
  assert.equal(r.log, path.join(runDir, 'build-p33', `tests-${g.sha.slice(0, 7)}.log`));
  assert.match(fs.readFileSync(r.log, 'utf8'), new RegExp(`merge ${g.sha.slice(0, 7)}: targeted`));

  const red = built(l, '33-03', { 'src/b.js': 'export const b = 2;\n' });
  const m = mergeSlice(l.root, red);
  const x = await runMergeTests(l.root, runDir, '33', { sha: m.sha });
  assert.equal(x.green, false);
  assert.notEqual(x.code, 0);
  const lines = fs.readFileSync(x.log, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  // the first failing test, not the runner's last line (B5 demo: an error object's closing brace)
  // (node's spec reporter on a terminal, TAP elsewhere, as on CI)
  assert.equal(x.line, lines.find((s) => (/^✖ /.test(s) && !/^✖ failing tests:?$/.test(s)) || /^not ok\b/.test(s)) ?? lines.at(-1));
  assert.match(x.line, /^(?:✖ |not ok\b)/);
  assert.ok(lines.some((s) => s.includes(`merge ${m.sha.slice(0, 7)}: targeted`)));
});

test('redLine: the first failing test of node --test, vitest or pytest; else the last line', () => {
  const node = [
    '[turbo-test] merge 69b438f: full: no previous full green run', '✖ farewell contract (1.0492ms)', '✔ shout (0.7ms)', 'ℹ fail 1', '',
    '✖ failing tests:', '', 'test at test\\contract.test.js:3:1', '✖ farewell contract (1.0492ms)', "  Error: Cannot find module '../src/farewell.js'", '  }',
  ].join('\n');
  assert.equal(redLine(node), '✖ farewell contract (1.0492ms)');
  assert.equal(redLine(['✖ failing tests:', '', '✖ b (1ms)', '}'].join('\r\n')), '✖ b (1ms)');
  assert.equal(redLine(' FAIL  src/a.test.ts > lightbox > closes\n Test Files  1 failed (1)\n'), 'FAIL  src/a.test.ts > lightbox > closes');
  assert.equal(redLine('tests/test_a.py F\nFAILED tests/test_a.py::test_one - AssertionError\n1 failed in 0.1s\n'), 'FAILED tests/test_a.py::test_one - AssertionError');
  assert.equal(redLine('not ok 2 - b\n# fail 1\n'), 'not ok 2 - b');
  assert.equal(redLine('[turbo-test] red\nexit 1\n'), 'exit 1');
  assert.equal(redLine(''), '');
});

// v0.6.1: the same failure reads the same in two runs (the phase base's and a merge's)
test('failingTests: node --test, TAP, vitest, jest and pytest failures as ids without durations', () => {
  const node = ['[turbo-test] merge 1234567: targeted: 2 related test file(s)', '✖ old is red (1.1676ms)', '✔ fine (0.12ms)', '✖ failing tests:', '', 'test at test/old.test.js:3:1', '✖ old is red (2.5ms)'].join('\n');
  assert.deepEqual(failingTests(node), ['old is red', 'test/old.test.js > old is red']);
  assert.deepEqual(failingTests('not ok 3 - tap name\nnot ok 4 - later # TODO not yet\n    not ok 1 - nested one\nok 5 - fine'), ['nested one', 'tap name']);
  const vitest = [' ❯ src/a.test.tsx (3 tests | 1 failed) 7665ms', '     × opens the card 151ms', ' FAIL  src/a.test.tsx > Card > opens the card', ' Test Files  1 failed | 2 passed (3)'].join('\n');
  // (a report on vitest 4.1.10) the tree line's bare name and the FAIL line are one test: the id with its file
  assert.deepEqual(failingTests(vitest), ['src/a.test.tsx > Card > opens the card']);
  assert.deepEqual(failingTests('● Suite › it works\nFAILED tests/test_x.py::test_y - AssertionError: 1 != 2\nERROR tests/test_z.py'), ['Suite › it works', 'tests/test_x.py::test_y', 'tests/test_z.py']);
  assert.deepEqual(failingTests('Error: Cannot find module x\n    at y'), [], 'a crash names no test');
});

// v0.6.1 (review): two tests of one name in two files are two tests; a run red otherwise than by its tests is red whole
test('failingTests: the file a summary or a TAP location names makes a second id; pytest only for test nodes', () => {
  const spec = (file) => ['✖ parser (2ms)', '  ✖ works (1ms)', '✖ failing tests:', '', `test at ${file}:4:3`, '✖ works (1ms)', '  Error: x'].join('\n');
  const a = failingTests(spec('test\\a.test.js'));
  const b = failingTests(spec('test/b.test.js'));
  assert.deepEqual(a, ['parser', 'test/a.test.js > works', 'works']);
  assert.ok(b.includes('test/b.test.js > works') && !a.includes('test/b.test.js > works'), 'the same name in another file is another test');
  const tap = ['not ok 1 - works', '  ---', "  location: 'C:\\\\proj\\\\test\\\\a.test.js:4:3'", '  ...'].join('\n');
  assert.deepEqual(failingTests(tap, { roots: ['C:\\proj'] }), process.platform === 'win32' ? ['test/a.test.js > works', 'works'] : ['C:/proj/test/a.test.js > works', 'works']);
  assert.deepEqual(failingTests("not ok 2 - y\n  location: '/w/base-p5/test/y.test.js:1:1'", { roots: ['/w/base-p5'] }), process.platform === 'win32' ? ['/w/base-p5/test/y.test.js > y', 'y'] : ['test/y.test.js > y', 'y']);
  assert.deepEqual(failingTests('ERROR 2026-10-18 12:00 the app logged\nERROR tests/test_z.py\nERROR tests/test_q.py::test_a - boom'), ['tests/test_q.py::test_a', 'tests/test_z.py']);
});

// v0.11.10: how a failing test fails, the same in node's spec output and in TAP, paths and numbers blanked; a file that
// fails to load is read from the loader's error printed above its result; the packages that cannot be found are named
const SPEC_RUN = [
  '✔ passes here (0.49ms)', '✖ equal fails (0.65ms)', '▶ suite one', '  ✔ inner passes (0.75ms)', '  ✖ inner fails (0.11ms)', '✖ suite one (1.08ms)',
  'node:internal/modules/cjs/loader:1451', '  throw err;', '', "Error: Cannot find module 'some-pkg/sub'", 'Require stack:', '- C:\\proj\\test\\b.test.cjs', '{', "  code: 'MODULE_NOT_FOUND'", '}',
  '✖ test\\b.test.cjs (47.7ms)', 'ℹ tests 5', 'ℹ fail 3', '', '✖ failing tests:', '',
  'test at test\\a.test.mjs:5:1', '✖ equal fails (0.65ms)', '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:', '  ', '  1 !== 2', '      at TestContext.<anonymous> (file:///C:/proj/test/a.test.mjs:5:36)', '',
  'test at test\\a.test.mjs:9:3', '✖ inner fails (0.11ms)', '  Error: boom at C:\\x\\y.js line 12 after 30 ms', '',
  'test at test\\b.test.cjs:1:1', '✖ test\\b.test.cjs (47.7ms)', "  'test failed'",
].join('\n');
const TAP_RUN = [
  'TAP version 13', '# Subtest: passes here', 'ok 1 - passes here', '  ---', '  duration_ms: 0.4983', '  ...',
  '# Subtest: equal fails', 'not ok 2 - equal fails', '  ---', "  location: 'C:\\\\proj\\\\test\\\\a.test.mjs:5:1'", '  error: |-', '    Expected values to be strictly equal:', '    ', '    1 !== 2', "  code: 'ERR_ASSERTION'", "  name: 'AssertionError'", '  ...',
  '# Subtest: suite one', '    # Subtest: inner fails', '    not ok 1 - inner fails', '      ---', "      location: 'C:\\\\proj\\\\test\\\\a.test.mjs:9:3'", "      error: 'boom at C:\\\\z\\\\w.js line 7 after 31 ms'", "      code: 'ERR_TEST_FAILURE'", '      ...',
  "# Error: Cannot find module 'some-pkg'", '# Subtest: test\\\\b.test.cjs', 'not ok 3 - test\\\\b.test.cjs', '  ---', "  location: 'C:\\\\proj\\\\test\\\\b.test.cjs:1:1'", "  error: 'test failed'", '  ...',
].join('\n');
test('failureSigns: the error line of each failing test, the same signature in spec and TAP output; the missing packages', () => {
  const spec = failureSigns(SPEC_RUN, { roots: ['C:\\proj'] });
  const tap = failureSigns(TAP_RUN, { roots: ['C:\\proj'] });
  assert.deepEqual(spec['equal fails'], { sig: 'AssertionError: Expected values to be strictly equal:', line: 'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:' });
  assert.equal(spec['test/a.test.mjs > equal fails'].sig, spec['equal fails'].sig);
  assert.equal(tap['equal fails'].sig, spec['equal fails'].sig, 'TAP: name and the first line of error');
  // paths and numbers blanked: the same failure in another checkout, another minute
  assert.equal(spec['inner fails'].sig, 'Error: boom at <path> line # after # ms');
  assert.equal(tap['inner fails'].sig, spec['inner fails'].sig);
  // a file that failed to load: only «test failed» under it, the loader's error above it
  assert.deepEqual(spec['test\\b.test.cjs'], { sig: "Error: Cannot find module 'some-pkg/sub'", line: "Error: Cannot find module 'some-pkg/sub'", pkgs: ['some-pkg'] });
  assert.deepEqual(spec['test/b.test.cjs > test\\b.test.cjs'].pkgs, ['some-pkg'], 'its file form too');
  assert.deepEqual(tap['test\\\\b.test.cjs'].pkgs, ['some-pkg']);
  assert.equal(spec['suite one'], undefined, 'a suite is no failing test of its own');
  // the limit of a signature (class and first line): two failures under the same assertion header read the same
  const other = failureSigns(SPEC_RUN.replace('1 !== 2', '3 !== 4'), { roots: ['C:\\proj'] });
  assert.equal(other['equal fails'].sig, spec['equal fails'].sig);
  assert.equal(failureSig("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'x' imported from /w/base-p5/src/a.js"), "Error: Cannot find package 'x' imported from <path>");
  assert.equal(failureSig('Error: connect ETIMEDOUT 127.0.0.1:54321'), 'Error: connect ETIMEDOUT #');
  // a tag in brackets after the class, as some node builds print it, reads as the class alone
  assert.equal(failureSig('TypeError [Error]: a.extra is not a function'), 'TypeError: a.extra is not a function');
  assert.equal(failureSig('Error: job 3f2a9c71 of session 0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0 timed out'), 'Error: job # of session # timed out');
  // a relative or absolute module path, a node: builtin and a drive path are no package
  const crash = (what) => failureSigns(`✖ t (1ms)\n✖ failing tests:\n\ntest at a.test.js:1:1\n✖ t (1ms)\n  Error: Cannot find module '${what}'\n`);
  for (const what of ['../src/a.js', '/abs/a.js', 'node:fs', 'C:/proj/a.js']) assert.equal(crash(what).t.pkgs, undefined, what);
  assert.deepEqual(crash('@scope/pkg/lib/x.js').t.pkgs, ['@scope/pkg']);
});

test('passingTests: the passed tests by name, less a name the same run also fails', () => {
  assert.deepEqual([...passingTests(SPEC_RUN)].sort(), ['inner passes', 'passes here']);
  assert.deepEqual([...passingTests(TAP_RUN)], ['passes here']);
  assert.deepEqual([...passingTests('ok 1 - later # SKIP no\nok 2 - real\n✔ twice (1ms)\n✖ twice (1ms)\n')], ['real']);
});

// review of 0.11.10 (F1): only a full run certainly ran a base red's own test; a targeted run, a run of some files alone
// or a skip did not
test('fullRun: a log is a full run when every plan line test-changed printed says full', () => {
  const one = planLabels([{ dir: '', command: 'npm test' }]);
  const two = planLabels([{ dir: 'backend', command: 'npm test' }, { dir: 'agent', command: 'npm test' }]);
  assert.equal(fullRun('[turbo-test] merge 8a9c06e: full: no previous full green run\n✔ a (1ms)\n', one), true);
  assert.equal(fullRun('[turbo-test] full: TURBO_FULL=1\n', one), true);
  assert.equal(fullRun('[turbo-test] backend: full: no previous full green run\n[turbo-test] agent: full: x\n', two), true);
  assert.equal(fullRun('[turbo-test] backend: full: x\n[turbo-test] agent: targeted: 2 related test file(s)\n', two), false);
  assert.equal(fullRun('[turbo-test] merge 732c367: targeted: 1 related test file(s)\n✔ b (1ms)\n', one), false);
  assert.equal(fullRun('[turbo-test] only: targeted: 1 test file(s) alone\n✔ works (1ms)\n', one), false);
  assert.equal(fullRun('[turbo-test] skip: no file changes since the last full green run\n', one), false);
  assert.equal(fullRun('✔ works (1ms)\n', one), false, 'no plan line: not known to be full');
});

// review 2 of 0.11.10: a test.full entry whose directory holds a space printed «my app: targeted: …», which the guess of
// the line's shape read as no entry name; the run was taken for full, and a passing test of the same name in another
// file un-excused a base red. The lines are read by the entries' own names (test-changed's planLabels).
test('fullRun: the plan lines are read by the names of test.full\'s entries, a directory with a space or a pattern\'s characters included', () => {
  const entries = [{ dir: '', command: 'npm test' }, { dir: 'my app', command: 'npm test' }];
  assert.deepEqual(planLabels(entries), ['(root)', 'my app']);
  const labels = planLabels(entries);
  const log = (root, app) => `[turbo-test] merge abc1234: (root): ${root}: x\n[turbo-test] merge abc1234: my app: ${app}: 2 test file(s) reach the changed files\n✔ works (1ms)\n`;
  assert.equal(fullRun(log('full', 'targeted'), labels), false);
  assert.equal(fullRun(log('full', 'skip'), labels), false);
  assert.equal(fullRun(log('full', 'full'), labels), true);
  assert.equal(fullRun('[turbo-test] (root): full: TURBO_FULL=1\n✔ works (1ms)\n', labels), false, 'an entry without its plan line: not known to be full');
  const odd = planLabels([{ dir: 'a+b (x)', command: 't' }, { dir: 'a', command: 't' }]);
  assert.equal(fullRun('[turbo-test] a+b (x): targeted: 1 test file(s)\n[turbo-test] a: full: x\n', odd), false);
  assert.equal(fullRun('[turbo-test] a+b (x): full: x\n[turbo-test] a: full: x\n', odd), true);
  // no names to read the lines by: no run is known to be full
  assert.equal(fullRun('[turbo-test] full: TURBO_FULL=1\n', []), false);
  assert.equal(fullRun('[turbo-test] full: TURBO_FULL=1\n'), false);
});

// review of 0.11.10 (F3): a file that logs an optional package's absence at load and then fails an ordinary assertion is
// no load failure: the package is not pinned on it (the reader's fx3, spec and TAP)
test('failureSigns: a package named only in console lines above a test\'s own error line is not that test\'s', () => {
  const spec = ["optional feature off: Cannot find module 'optional-native-pkg'", '✖ totals add up (1.1ms)', '✔ first passes (0.1ms)', 'ℹ tests 2', '', '✖ failing tests:', '', 'test at test\\old.test.js:11:1', '✖ totals add up (1.1ms)', '  AssertionError [ERR_ASSERTION]: 2 == 3', '      at TestContext.<anonymous> (C:\\p\\test\\old.test.js:11:36)', ''].join('\n');
  const tap = ['TAP version 13', "# optional feature off: Cannot find module 'optional-native-pkg'", '# Subtest: totals add up', 'not ok 1 - totals add up', '  ---', "  location: 'C:\\\\p\\\\test\\\\old.test.js:11:1'", "  error: '2 == 3'", "  name: 'AssertionError'", '  ...'].join('\n');
  for (const [what, text] of [['spec', spec], ['tap', tap]]) {
    const s = failureSigns(text);
    assert.equal(s['totals add up'].sig, 'AssertionError: # == #', what);
    assert.equal(s['totals add up'].pkgs, undefined, what);
  }
});

// review of 0.11.10 (F10): a file that crashed reports only «test failed»; its error is its own crash above its result,
// never what the file before it printed last
test('failureSigns: a crashed file\'s signature comes from its own crash, not from the lines the file before it left', () => {
  const crash = [
    '✔ prev passes (1ms)', 'Error: teardown noise of the file before', "warn: Cannot find module 'noise-pkg'",
    'node:internal/modules/cjs/loader:1451', '  throw err;', '  ^', '', "Error: Cannot find module 'pkg-x'", 'Require stack:', '- C:\\p\\test\\c.test.cjs', '', 'Node.js v24.13.1',
    '✖ test\\c.test.cjs (40ms)', 'ℹ tests 2', '', '✖ failing tests:', '', 'test at test\\c.test.cjs:1:1', '✖ test\\c.test.cjs (40ms)', "  'test failed'", '',
  ].join('\n');
  const s = failureSigns(crash)['test\\c.test.cjs'];
  assert.deepEqual([s.line, s.pkgs], ["Error: Cannot find module 'pkg-x'", ['pkg-x']]);
  // no crash place above: the error line nearest to the result
  const plain = ['✔ prev passes (1ms)', 'Error: noise of the file before', 'Error: its own error', '✖ test\\d.test.cjs (4ms)', '✖ failing tests:', '', 'test at test\\d.test.cjs:1:1', '✖ test\\d.test.cjs (4ms)', "  'test failed'", ''].join('\n');
  assert.equal(failureSigns(plain)['test\\d.test.cjs'].line, 'Error: its own error');
});

// review of 0.11.10 (F5): the blanking is quadratic on one long token, so a signature reads only the line's first
// SIG_INPUT_MAX characters (a bound on the work, not a timing)
test('failureSig: reads a bounded head of the line; two lines that differ only beyond it are one signature', () => {
  // a path longer than the bound blanks to <path>; a word after it is beyond the bound and never read
  assert.equal(failureSig(`Error: /${'p'.repeat(SIG_INPUT_MAX + 100)} beyond-the-bound`), 'Error: <path>');
  assert.equal(failureSig(`Error: /${'p'.repeat(SIG_INPUT_MAX - 100)} within-the-bound`), 'Error: <path> within-the-bound');
  assert.ok(failureSig(`Error: '${'x'.repeat(100000)}`).length <= 200);
});

// review of 0.11.10: a lockfile in a test.full directory below the root names the package too
test('lockfileMissing: a lockfile of a test.full directory below the root names a package', () => {
  const root = tmpDir('lock-nested');
  fs.mkdirSync(path.join(root, 'agent'), { recursive: true });
  fs.writeFileSync(path.join(root, 'agent', 'package-lock.json'), `${JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/pkg-q9': { version: '1.0.0' } } })}\n`);
  const signs = { 'agent/test/smoke.test.js > loads': { sig: 's', line: 'l', pkgs: ['pkg-q9', 'pkg-unnamed'] }, other: { sig: 's', line: 'l' } };
  const config = { test: { full: [{ dir: '', command: 'node --test' }, { dir: 'agent', command: 'node --test' }] } };
  assert.deepEqual(lockfileMissing({ root, config }, signs), { tests: ['agent/test/smoke.test.js > loads'], pkgs: ['pkg-q9'], lockfiles: ['agent/package-lock.json'] });
  assert.equal(lockfileMissing({ root, config: { test: { full: 'node --test' } } }, signs), null, 'a directory test.full does not name is not read');
});

test('wholeRed: an exit code other than 1, no test named, or a red entry that names none', () => {
  const named = '✖ works (1ms)';
  assert.equal(wholeRed('', 0), null);
  assert.equal(wholeRed(named, 1), null);
  assert.equal(wholeRed(named, 124), 'the run ended with exit code 124');
  assert.equal(wholeRed('Error: Cannot find module', 1), 'the output names no failing test');
  const two = (frontendTail, backendCode = 1) => ['[turbo-test] frontend: targeted: 2 related test file(s)', '[turbo-test] backend: full: no full green run yet', ' FAIL  src/a.test.ts > a', frontendTail, `[turbo-test] frontend: failed (exit code 1)`, 'SyntaxError: bad config', `[turbo-test] backend: failed (exit code ${backendCode})`].join('\n');
  assert.equal(wholeRed(two(''), 1), 'backend failed without naming a test');
  assert.equal(wholeRed(two('', 2), 1), 'backend: exit code 2');
  assert.equal(wholeRed(['[turbo-test] frontend: failed (its directory frontend is missing)'].join('\n') + `\n${named}`, 1), 'frontend: its directory is missing');
  assert.equal(wholeRed([' FAIL  src/a.test.ts > a', '[turbo-test] frontend: failed (exit code 1)', '✖ b (1ms)', '[turbo-test] backend: failed (exit code 1)'].join('\n'), 1), null);
});

// v0.11.7 (the rerun alone before a fixer): node names a failing test's file relative to the directory its entry ran
// in, or absolute
test('failingFiles: the project-relative test files of the fresh red tests, each entry read in its directory; null when one names no file', () => {
  const root = path.resolve('flake-root');
  const summary = (file, name) => ['✖ failing tests:', '', `test at ${file}:4:3`, `✖ ${name} (1ms)`, '  Error: x'];
  const one = summary('test\\a.test.js', 'works').join('\n');
  assert.deepEqual(failingFiles(one, failingTests(one, { roots: [root] }), { root }), ['test/a.test.js']);
  const two = [
    '[turbo-test] backend: full: no full green run yet', ...summary('test\\x.test.js', 'P3 revoke'), ...summary('test/old.test.js', 'red before'), '[turbo-test] backend: failed (exit code 1)',
    ...summary(path.join(root, 'agent', 'test', 'y.test.js'), 'RD1 dial'), '[turbo-test] agent: failed (exit code 1)',
  ].join('\n');
  const fresh = failingTests(two, { roots: [root] }).filter((x) => !x.includes('red before'));
  assert.deepEqual(failingFiles(two, fresh, { root }), ['agent/test/y.test.js', 'backend/test/x.test.js']);
  assert.deepEqual(failingFiles(two, ['P3 revoke'], { root }), ['backend/test/x.test.js'], 'the bare name finds its file');
  assert.equal(failingFiles('not ok 1 - tap name\n', ['tap name'], { root }), null, 'a TAP failure without its location');
  assert.equal(failingFiles(`${one}\n● Suite › it works`, ['works', 'Suite › it works'], { root }), null, 'one of them names no file');
  assert.equal(failingFiles(one, [], { root }), null);
  // a test whose own name holds ' > ' is found by its whole name
  const nested = summary('test/n.test.js', 'hub > reconnects').join('\n');
  assert.deepEqual(failingFiles(nested, failingTests(nested, { roots: [root] }), { root }), ['test/n.test.js']);
});

// review of 0.11.7: node's spec output closes a suite whose test failed with ✖ <suite> too, a bare id with no file; the
// rerun alone then found no file at all, and the red count was one too high per suite. Real output of nested suites.
test('a suite whose tests failed is no failing test of its own; one that failed itself (a hook) is, with its file', () => {
  const dir = tmpDir('spec');
  const spec = {
    'a.test.mjs': "describe('outer suite', () => {\n  describe('inner suite', () => {\n    test('deep case', () => assert.equal(1, 2));\n    test('deep ok', () => {});\n  });\n  test('outer case', () => assert.equal(1, 3));\n});\ntest('top ok', () => {});\n",
    'b.test.mjs': "describe('b suite', () => {\n  test('b case', () => assert.equal(1, 2));\n});\n",
    'c.test.mjs': "describe('hook suite', () => {\n  before(() => { throw new Error('the hook broke'); });\n  test('h case', () => {});\n});\n",
  };
  fs.mkdirSync(path.join(dir, 'test'));
  for (const [f, body] of Object.entries(spec)) fs.writeFileSync(path.join(dir, 'test', f), `import { before, describe, test } from 'node:test';\nimport assert from 'node:assert/strict';\n${body}`);
  // a nested node --test that inherits NODE_TEST_CONTEXT skips every file
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const run = spawnSync(process.execPath, ['--test', '--test-reporter=spec', ...Object.keys(spec).map((f) => `test/${f}`)], { cwd: dir, env, encoding: 'utf8', windowsHide: true });
  const out = `${run.stdout}${run.stderr}`;
  assert.equal(run.status, 1, out);
  assert.match(out, /^\s*▶ inner suite$/m, 'node\'s spec output with its suite headers');
  const ids = failingTests(out, { roots: [dir] });
  for (const s of ['outer suite', 'inner suite', 'b suite']) assert.ok(!ids.includes(s), `${s}: ${ids.join(' | ')}`);
  assert.ok(ids.includes('test/c.test.mjs > hook suite'), ids.join(' | '));
  assert.deepEqual(failingFiles(out, ids, { root: dir }), ['test/a.test.mjs', 'test/b.test.mjs', 'test/c.test.mjs']);
  const counted = distinctTests(ids);
  assert.deepEqual(counted.filter((x) => !x.startsWith('test/c.test.mjs')), ['test/a.test.mjs > deep case', 'test/a.test.mjs > outer case', 'test/b.test.mjs > b case']);
  assert.ok(counted.includes('test/c.test.mjs > hook suite'), counted.join(' | '));
});

test('testIdFile: the file of a <file> > <name> id; a name that holds \' > \' itself is no file', () => {
  assert.deepEqual(testIdFile('test/a.test.js > a'), { file: 'test/a.test.js', name: 'a' });
  assert.deepEqual(testIdFile('a.test.js > hub > reconnects'), { file: 'a.test.js', name: 'hub > reconnects' });
  assert.deepEqual(testIdFile('C:\\w\\t.test.js > a'), { file: 'C:\\w\\t.test.js', name: 'a' });
  for (const id of ['a', 'hub > reconnects', 'v1.2 > upgrade', 'the hub > a.js', '> a']) assert.equal(testIdFile(id), null, id);
});

// #38 (pytest on 0.11.10: «the 1 red test … name no test file: not run again alone», and a fixer started on a red the
// rerun alone would have shown to be the machine's). The runs: test/fixtures/red-runs.mjs, recorded.
// (review of this fix: testIdFile read every id shaped like a pytest node id as one, and a node test named
// utils.py::parse was counted twice and run alone as the file utils.py) An id alone does not tell its runner: a pytest
// node id is a name of its own here, never split at a ' > ' inside its brackets; its file is read only where pytest's
// own line named it (failingFiles).
test('#38 testIdFile: an id shaped like a pytest node id is a name of its own, never split; a node or vitest id reads as before', () => {
  for (const id of ['tests/test_x.py::test_name', 'tests/test_sample.py::test_named[two words]', 'tests/test_x.py::TestCart::test_total[a::b > c]', 'utils.py::parse']) assert.equal(testIdFile(id), null, id);
  // a node --test or vitest id reads as before, its name may hold :: itself
  assert.deepEqual(testIdFile('test/a.test.js > Parser::parse works'), { file: 'test/a.test.js', name: 'Parser::parse works' });
  assert.deepEqual(testIdFile('test/names.test.mjs > utils.py::parse'), { file: 'test/names.test.mjs', name: 'utils.py::parse' });
  for (const id of ['std::vector grows', 'a.b::c', 'tests/test_x.py::', '::test_x', 'my tests/test_x.py::test_a']) assert.equal(testIdFile(id), null, id);
});

test('#38 a node test named like a pytest node id is read by the node reader only: counted once, its own test file run alone', () => {
  const root = path.resolve('nd-root');
  const ids = failingTests(NODE_PY_NAMED, { roots: [root] });
  assert.deepEqual(ids, ['keeps the parts', 'test/names.test.mjs > keeps the parts', 'test/names.test.mjs > utils.py::parse', 'utils.py::parse']);
  assert.equal(distinctTests(ids).length, 2);
  assert.deepEqual(failingFiles(NODE_PY_NAMED, ids, { root }), ['test/names.test.mjs']);
  // TAP closes the suite with a not ok and its location of its own: three, as before
  assert.equal(distinctTests(failingTests(NODE_PY_NAMED_TAP, { roots: [root] })).length, 3);
});

test('#38 pytest: a red test\'s file is read in the directory its entry ran in, and never outside it', () => {
  const root = path.resolve('py-root');
  const part = (line) => [line, '1 failed in 0.06s', '[turbo-test] pkg: failed (exit code 1)'].join('\n');
  const inside = part('FAILED tests/test_x.py::test_x - assert 1 == 2');
  assert.deepEqual(failingFiles(inside, failingTests(inside), { root }), ['pkg/tests/test_x.py']);
  // recorded (pytest 9.2.0 in an entry directory pkg, a test of ../shared): pytest names a file outside its rootdir with
  // the system's separators. Such a file is another entry's, whose runner and configuration are not the ones it failed in
  const outside = part("FAILED ..\\shared\\tests\\test_s.py::test_s - AssertionError: assert 'shared' ==...");
  assert.deepEqual(failingTests(outside), ['..\\shared\\tests\\test_s.py::test_s']);
  assert.equal(failingFiles(outside, failingTests(outside), { root }), null);
});

test('#38 pytest: the recorded -q, plain and -v runs name each red test once, with its file, and the rerun alone finds it', () => {
  const root = path.resolve('py-root');
  for (const [what, run] of [['-q', PYTEST_Q], ['plain', PYTEST_PLAIN], ['-v', PYTEST_V]]) {
    const ids = failingTests(run, { roots: [root] });
    // two cases whose ids hold a space are two tests
    assert.deepEqual(ids, PYTEST_RED, what);
    assert.deepEqual(failingFiles(run, ids, { root }), ['tests/test_sample.py'], what);
    assert.equal(distinctTests(ids).length, 5, what);
    const signs = failureSigns(run, { roots: [root] });
    assert.equal(signs['tests/test_sample.py::test_raises']?.line, 'ValueError: boom', what);
    assert.equal(signs['tests/test_sample.py::test_named[two words]']?.line, "AssertionError: assert '...", what);
  }
  // -v names the passing tests by their node ids, the same key as the red ones (a base red's excuse is read by it)
  assert.deepEqual([...passingTests(PYTEST_V)].sort(), ['tests/test_sample.py::test_adds', 'tests/test_sample.py::test_equal[1-1]', 'tests/test_sample.py::test_joins', 'tests/test_sample.py::test_named[one]']);
});

// A case whose id holds brackets inside its brackets (a real test_parse[List[int]]) was not read at all: a new red test
// went unseen, and a merge's run could count green.
test('#38 pytest: a case whose id holds brackets ([[1]], [a]b], [[1, 2]]) is read whole, with its file and its failure line', () => {
  const root = path.resolve('py-root');
  const ids = failingTests(PYTEST_EDGE_Q, { roots: [root] });
  assert.deepEqual(ids, PYTEST_EDGE_RED);
  assert.deepEqual(failingFiles(PYTEST_EDGE_Q, ids, { root }), ['tests/test_edge.py', 'tests/test_other.py']);
  assert.equal(distinctTests(ids).length, 11);
  const signs = failureSigns(PYTEST_EDGE_Q, { roots: [root] });
  assert.equal(signs['tests/test_edge.py::test_brackets[[1]]']?.line, "AssertionError: assert '[1]' ...");
  assert.equal(signs['tests/test_edge.py::test_brackets[a]b]']?.line, "AssertionError: assert 'a]b' ...");
  assert.equal(signs['tests/test_edge.py::test_brackets[[1, 2]]']?.line, "AssertionError: assert '[1...");
  assert.equal(signs['tests/test_edge.py::test_brackets[x - y]']?.line, "AssertionError: assert 'x -...");
  // the case pytest -v had started when the time limit ended the run
  assert.deepEqual(queue.treeTimedOut(`tests/test_edge.py::test_brackets[[1, 2]] ${TREE_MARK}\n`, 124), { started: 'tests/test_edge.py::test_brackets[[1, 2]]' });
});

// The run alone of a pytest red file (turbo-run test-changed --only, recorded): the build tells a test that stays red
// there from one that passes by its id, so the run alone must name it as the full run did
test('#38 pytest: a red file\'s run alone names its red test as the full run named it', () => {
  const root = path.resolve('py-root');
  const full = failingTests(PYTEST_ONLY_FULL, { roots: [root] });
  assert.deepEqual(full, ['tests/test_io.py::test_write', 'tests/test_parse.py::test_parse[List[int]]']);
  assert.deepEqual(failingFiles(PYTEST_ONLY_FULL, full, { root }), ['tests/test_io.py', 'tests/test_parse.py']);
  assert.deepEqual(failingTests(PYTEST_ONLY_ALONE, { roots: [root] }), ['tests/test_parse.py::test_parse[List[int]]']);
  assert.equal(wholeRed(PYTEST_ONLY_ALONE, 1), null);
  assert.equal(fullRun(PYTEST_ONLY_ALONE, ['']), false, 'a run alone is no full run');
});
// a report on vitest 4.1.10 (default reporter, on 0.11.10): «the 14 red tests after <slice> name no test file: not
// run again alone»; build.flake_rerun never ran. The run: rebuilt from the report's quotes (test/fixtures/red-runs.mjs).
test('vitest: the tree line and the FAIL line of one red test are one id with its file, and the rerun alone finds it', () => {
  const root = path.resolve('vi-root');
  for (const tree of [(n) => n, (n) => `Card > ${n}`]) {
    const run = vitestRun({ tree, suites: false });
    const ids = failingTests(run, { roots: [root] });
    assert.deepEqual(ids, VITEST_RED, tree('<name>'));
    assert.deepEqual(failingFiles(run, ids, { root }), ['src/card.test.tsx'], tree('<name>'));
    assert.equal(distinctTests(ids).length, 2, tree('<name>'));
  }
  // a suite that failed to load is named by its FAIL line; the tests of a run, without it, still find their file
  const run = vitestRun();
  assert.deepEqual(failingTests(run, { roots: [root] }), ['src/broken.test.ts [ src/broken.test.ts ]', ...VITEST_RED]);
  assert.deepEqual(failingFiles(run, VITEST_RED, { root }), ['src/card.test.tsx']);
});

test('vitest: a red test\'s failure line is read from its own block under its FAIL line, never from the error printed above it', () => {
  const signs = failureSigns(vitestRun());
  assert.equal(signs['src/card.test.tsx > Card > opens the card']?.line, 'Error: Test timed out in 30000ms.');
  assert.equal(signs['src/card.test.tsx > Card > closes the card']?.line, "AssertionError: expected 'open' to be 'closed' // Object.is equality");
  assert.equal(signs['src/broken.test.ts [ src/broken.test.ts ]']?.line, 'Error: Failed to load url ./missing (resolved id: ./missing) in src/broken.test.ts. Does the file exist?');
  // the headers of tests with one error share it
  const merged = failureSigns(VITEST_MERGED);
  assert.equal(merged['src/list.test.ts > List > sorts']?.line, 'AssertionError: expected [ 2, 1 ] to deeply equal [ 1, 2 ]');
  for (const t of ['connects', 'reconnects']) assert.equal(merged[`src/net.test.ts > Net > ${t}`]?.line, 'Error: connect ECONNREFUSED 10.0.0.1:443', t);
});


// #39 (pytest -q on 0.11.10: «tests red after <slice>: ............................turbo: timed out, process tree ended»,
// and a fixer on the slice's files). The runs: recorded under lib/tree-timeout.mjs (test/fixtures/red-runs.mjs).
test('#39 a run the time limit ended: its line is no part of a test id or of the red line, progress dots are no red line; the test it was running', () => {
  assert.equal(redLine(PYTEST_HANG_Q), TREE_MARK);
  assert.equal(redLine('[turbo-test] full: TURBO_FULL=1\n............F.                         [ 40%]\n'), '[turbo-test] full: TURBO_FULL=1');
  for (const run of [PYTEST_HANG_Q, PYTEST_HANG_V]) assert.deepEqual(failingTests(run), []);
  assert.deepEqual(failingTests(`not ok 1 - hangs${TREE_MARK}\n`), ['hangs']);
  // the line quoted inside a line (a test's own name or message) is no time limit's: that line stays whole
  assert.deepEqual(failingTests(`✖ quotes '${TREE_MARK}' (1ms)\n`), [`quotes '${TREE_MARK}'`]);
  assert.equal(queue.TREE_TIMEOUT_MARK, TREE_MARK);
  assert.deepEqual(queue.treeTimedOut?.(PYTEST_HANG_Q, 124), { started: null });
  assert.deepEqual(queue.treeTimedOut?.(PYTEST_HANG_V, 124), { started: 'tests/test_slow.py::test_waits' });
  assert.equal(queue.treeTimedOut?.(PYTEST_HANG_V, 1), null, 'only with the time limit\'s exit code');
  assert.equal(queue.treeTimedOut?.(`${TREE_MARK}\n✔ a test printed it (1ms)\n`, 124), null, 'only as the last line the run wrote');
});

// (review of this fix) the line was split off the end of any line, so a test's own message that ends with it lost it:
// «AssertionError [ERR_ASSERTION]: turbo: timed out, process tree ended» read as «AssertionError [ERR_ASSERTION]:»
test('#39 the time limit\'s line is split off only where it ends the run\'s output, never off a test\'s own message', () => {
  const root = path.resolve('nd-root');
  const signs = failureSigns(NODE_QUOTES_MARK, { roots: [root] });
  for (const id of ['quotes the mark', 'test/mark.test.mjs > quotes the mark']) assert.equal(signs[id]?.line, `AssertionError [ERR_ASSERTION]: ${TREE_MARK}`, id);
  assert.deepEqual(failingTests(NODE_QUOTES_MARK, { roots: [root] }), ['quotes the mark', 'test/mark.test.mjs > quotes the mark']);
  assert.equal(queue.treeTimedOut(NODE_QUOTES_MARK, 1), null);
  // the same run, its last line ended by the time limit as it was written: that line alone is split
  const ended = `${NODE_QUOTES_MARK}✔ pas${TREE_MARK}\n`;
  assert.equal(failureSigns(ended, { roots: [root] })['quotes the mark']?.line, `AssertionError [ERR_ASSERTION]: ${TREE_MARK}`);
  assert.equal(redLine(ended), '✖ quotes the mark (0.8875ms)');
  assert.deepEqual(queue.treeTimedOut(ended, 124), { started: null });
  assert.equal(redLine(PYTEST_HANG_Q), TREE_MARK);
});
