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
import { BuildLocked, MERGE_RETRY_MS, buildLockFile, createSliceWorktree, failingFiles, failingTests, failureSig, failureSigns, filesByTest, fullRun, mergeSlice, mergeSubject, passingTests, redLine, SIG_INPUT_MAX, runMergeTests, testIdFile, wholeRed } from '../lib/build-queue.mjs';
import * as queue from '../lib/build-queue.mjs';
import { NODE_PY_NAMED, NODE_PY_NAMED_TAP, NODE_QUOTES_MARK, PYTEST_BANNER_Q, PYTEST_BANNER_QQ, PYTEST_BANNER_S, PYTEST_COLL_CONTINUE_Q, PYTEST_COLL_Q, PYTEST_EDGE_Q, PYTEST_EDGE_RED, PYTEST_EXIT_LONG, PYTEST_EXIT_Q, PYTEST_HANG_Q, PYTEST_HANG_V, PYTEST_MAXFAIL2_Q, PYTEST_ONLY_ALONE, PYTEST_ONLY_FULL, PYTEST_PLAIN, PYTEST_Q, PYTEST_RED, PYTEST_SPACE_Q, PYTEST_SPACE_QQ, PYTEST_STOP_PLAIN, PYTEST_STOP_Q, PYTEST_STOP_QQ, PYTEST_STOP_RN, PYTEST_SUB_Q, PYTEST_SW_TAIL, PYTEST_UNIT_Q, PYTEST_UNIT_QQ, PYTEST_V, PYTEST_STOP_QQ_CI, PYTEST_MAXFAIL2_QQ_CI, PYTEST_ALL_QQ_CI, PYTEST_ALL_Q_CI, PYTEST_SPACE_QQ_CI, PYTEST_BANG_THIRD_Q_CI, PYTEST_WARN_AFTER_QQ, PYTEST_SUB_DESC_Q, PYTEST_SUB_DESC_QQ, PYTEST_SUB_MSGEND_Q_CI, PYTEST_SUB_MSGEND_QQ_CI, PYTEST_SAME_ID_SUB_Q, PYTEST_SAME_ID_RED_Q, PYTEST8_SUB_UNIT_QQ, PYTEST8_SUB_FIXTURE_QQ, PYTEST8_SUB_SELF_QQ, PYTEST8_NAMES_V, PYTEST_NOSUB_TABLE_Q, PYTEST_NOSUB_TABLE_QQ, PYTEST_NOSUB_TABLE_BASE_Q, PYTEST_TEARDOWN_Q, PYTEST_TEARDOWN_BASE_Q, TREE_MARK, VITEST_MERGED, VITEST_RED, vitestRun } from './fixtures/red-runs.mjs';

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

test('test.lists: a conflict in nothing but files a command rewrites takes the phase branch\'s side and names them; any other conflict stays one', () => {
  const l = lane();
  const both = (id, n, more = {}) => built(l, id, { 'test/list.json': `[${n}]\n`, [`src/${id}.js`]: 'export const x = 1;\n', ...more }, { base });
  const config = JSON.parse(fs.readFileSync(path.join(l.root, '.planning', 'turbo', 'config.json'), 'utf8'));
  const lists = (extra) => {
    l.write('.planning/turbo/config.json', JSON.stringify({ ...config, test: { ...config.test, lists: [{ tests: ['test/a.test.js'], files: ['test/list.json'], ...extra }] } }));
    return l.commit('chore: lists');
  };
  l.write('test/list.json', '[0]\n');
  let base = lists({ refresh: 'node pin.js' });
  const [one, two, three] = [both('33-01', 1), both('33-02', 2), both('33-03', 3, { 'src/shared.js': 'export const shared = 3;\n' })];
  assert.equal(mergeSlice(l.root, one).stale, undefined);
  const r = mergeSlice(l.root, two);
  assert.deepEqual([r.blocked, r.stale], [undefined, ['test/list.json']]);
  assert.equal(r.sha, head(l));
  assert.equal(l.git('log', '-1', '--format=%s'), mergeSubject('33', '33-02'));
  assert.equal(l.git('log', '-1', '--format=%P').split(' ').length, 2, 'a merge commit');
  assert.equal(fs.readFileSync(path.join(l.root, 'test', 'list.json'), 'utf8').trim(), '[1]');
  assert.ok(exists(path.join(l.root, 'src', '33-02.js')), 'the slice\'s own files are in');
  assert.equal(l.git('status', '--porcelain'), '');
  assert.equal(exists(two.path), false, 'its worktree is gone');
  // a file of the slices in the conflict too
  l.write('src/shared.js', 'export const shared = 9;\n');
  const after = l.commit('feat: shared');
  assert.deepEqual([mergeSlice(l.root, three).kind, head(l)], ['conflict', after]);
  kept(l, three, after);
  // a list kept by hand
  base = lists({});
  const four = built(l, '33-04', { 'test/list.json': '[4]\n' }, { base });
  l.write('test/list.json', '[5]\n');
  const hand = l.commit('test: by hand');
  const blocked = mergeSlice(l.root, four);
  assert.deepEqual([blocked.kind, blocked.reason], ['conflict', 'merge conflict in test/list.json']);
  kept(l, four, hand);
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

// v0.13.1 (expected_red under jest): only for a question that is safe with every file a test may be of
test('filesByTest heads: a test jest names under its file\'s line may be of any failing file of its own entry\'s run; without heads it has none', () => {
  const root = path.resolve('flake-root');
  const out = [
    'FAIL test/a.test.js (5.2 s)', '  ● guard › compares', '', '[turbo-test] web: failed (exit code 1)',
    'FAIL test/b.test.js', '  ● b › one', 'FAIL test/c.test.js', '  ● c › two', '[turbo-test] app: failed (exit code 1)',
    'not ok 1 - names no file', '[turbo-test] api: failed (exit code 1)',
  ].join('\n');
  const of = (heads) => Object.fromEntries([...filesByTest(out, { root, heads })].map(([k, v]) => [k, [...v].sort()]));
  assert.deepEqual(of(true), {
    'test/a.test.js': ['web/test/a.test.js'], 'guard › compares': ['web/test/a.test.js'],
    'test/b.test.js': ['app/test/b.test.js'], 'test/c.test.js': ['app/test/c.test.js'],
    'b › one': ['app/test/b.test.js', 'app/test/c.test.js'], 'c › two': ['app/test/b.test.js', 'app/test/c.test.js'],
  }, 'the test of the directory whose run names no file has none');
  assert.deepEqual(of(false), {});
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
  // TAP closes the suite with a not ok and its location of its own, and says why (v0.13.2: before, it counted as a third)
  assert.equal(distinctTests(failingTests(NODE_PY_NAMED_TAP, { roots: [root] })).length, 2);
});

test('#38 pytest: a red test\'s file is read in the directory its entry ran in, and never outside it', () => {
  const root = path.resolve('py-root');
  const part = (line) => [line, '1 failed in 0.06s', '[turbo-test] pkg: failed (exit code 1)'].join('\n');
  const inside = part('FAILED tests/test_x.py::test_x - assert 1 == 2');
  assert.deepEqual(failingFiles(inside, failingTests(inside), { root }), ['pkg/tests/test_x.py']);
  // recorded (pytest 9.2.0 in an entry directory pkg, a test of ../shared): pytest names a file outside its rootdir with
  // the system's separators. Such a file is another entry's, whose runner and configuration are not the ones it failed in
  const outside = part("FAILED ..\\shared\\tests\\test_s.py::test_s - AssertionError: assert 'shared' ==...");
  assert.deepEqual(failingTests(outside), ['shared/tests/test_s.py::test_s']);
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

// Round 3 of #38 (the read of round 2, F2 and F3; the runs recorded, test/fixtures/red-runs.mjs). A pytest run that
// stopped early (-x, --exitfirst, --maxfail, from its command, the configuration's addopts or PYTEST_ADDOPTS alike) never
// ran the tests after its stop; one whose own count of failed tests and errors is more than the FAILED and ERROR lines
// read holds a red no reader names (a path with a space). Either is red as a whole: no red test of it is excused, none
// runs alone, and a run alone or a full run again green after it counts nothing.
test('#38 round 3: a pytest run that stopped early, or that counts more red tests than its lines name, is red as a whole', () => {
  for (const run of [PYTEST_STOP_Q, PYTEST_STOP_PLAIN]) {
    assert.deepEqual(failingTests(run), ['tests/test_a.py::test_flaky']);
    assert.equal(wholeRed(run, 1), 'pytest stopped early (stopping after 1 failures): the tests after the stop did not run');
    assert.equal(queue.pytestStop?.(run), 'stopping after 1 failures');
  }
  // pytest.exit(returncode=0): an exit 0 is no red, but the run stopped early all the same
  assert.equal(wholeRed(PYTEST_EXIT_Q, 0), null);
  assert.equal(queue.pytestStop?.(PYTEST_EXIT_Q), '_pytest.outcomes.Exit: the database is down');
  // three red tests and an error counted, the one under «my tests/» not read
  assert.deepEqual(failingTests(PYTEST_SPACE_Q), ['tests/test_a.py::test_a1', 'tests/test_b.py::test_b1', 'tests/test_b.py::test_b2']);
  assert.equal(wholeRed(PYTEST_SPACE_Q, 1), 'pytest counted 4 failed tests and errors, and its output names 3 of them');
  // -qq prints no count: nothing to compare (round 4: its unread summary line makes it whole, the test below)
  // (the read of round 2, F5; docs/reference.md says so) a case whose brackets hold «] - » is cut there: one red line
  // read, so pytest's count holds, but the id is the case's up to that «]»
  const cut = "FAILED tests/test_edge.py::test_param[a] - b] - AssertionError: assert 'a] - ...\n1 failed in 0.05s\n";
  assert.deepEqual(failingTests(cut), ['tests/test_edge.py::test_param[a]']);
  assert.equal(wholeRed(cut, 1), null);
  // every recorded run whose lines name all it counts reads as before
  for (const [what, run] of [['-q', PYTEST_Q], ['plain', PYTEST_PLAIN], ['-v', PYTEST_V], ['edge', PYTEST_EDGE_Q], ['full', PYTEST_ONLY_FULL], ['alone', PYTEST_ONLY_ALONE]]) {
    assert.equal(wholeRed(run, 1), null, what);
    assert.equal(queue.pytestStop?.(run), null, what);
  }
  // another runner's own lines shaped like pytest's stop line are no stop of pytest's
  const node = ['✖ a (1ms)', '!!!!!!!! the fixture warns !!!!!!!!', 'ℹ fail 1'].join('\n');
  assert.equal(wholeRed(node, 1), null);
  assert.equal(queue.pytestStop?.(node), null);
});

// Round 4 of #38 (the read of round 3; the runs recorded, test/fixtures/red-runs.mjs). The other way round: a healthy run
// read as red as a whole loses the base red's excuse, the run alone, the put-off and the run more, and stops a build at
// its first merge. A test's own line between rows of «!» (its captured output, or inline with -s) is no stop line of
// pytest's, which pytest writes only next to its count line, or right after its short summary when -qq prints no count;
// and pytest's own stop line is read however few «!» a long reason leaves it. Round 6 (the read of round 5, findings 1
// and 2; turbo's developer's ruling for 0.11.12), on purpose: round 4 counted pytest 9's red subtests as read beside
// their tests' FAILED lines; a run with a red subtest is red as a whole again (the round-6 test below).
test('#38 round 4: a test\'s own «!!! … !!!» line reads as it is; pytest\'s own stop line wherever pytest writes it; round 6: a red subtest makes the run red as a whole', () => {
  // finding 1: three red subtests and their two tests, «5 failed», five lines; round 6: red as a whole, its two tests
  // still named
  assert.deepEqual(failingTests(PYTEST_SUB_Q), ['tests/test_sub.py::test_msg', 'tests/test_sub.py::test_sub']);
  assert.equal(wholeRed(PYTEST_SUB_Q, 1), 'pytest counted 5 failed tests and errors, and its output names 2 of them');
  // finding 2: a red test that prints a line between rows of «!» (captured, inline, and under -qq), and logs an error
  // whose message starts with «ERROR tests/…::…»: every test ran, its red is named
  for (const [what, run] of [['-q', PYTEST_BANNER_Q], ['-s', PYTEST_BANNER_S], ['-qq', PYTEST_BANNER_QQ]]) {
    assert.deepEqual(failingTests(run), ['tests/test_banner.py::test_banner'], what);
    assert.equal(queue.pytestStop?.(run), null, what);
    assert.equal(wholeRed(run, 1), null, what);
  }
  // two test.full entries: such a line in another runner's part is no stop of pytest's (the read's q4 text)
  const two = ['✖ adds (1ms)', '!!!!!!!! the fixture warns !!!!!!!!', '[turbo-test] web: failed (exit code 1)', 'F.', 'FAILED tests/test_a.py::test_x - assert 0', '1 failed, 1 passed in 0.02s', '[turbo-test] py: failed (exit code 1)'].join('\n');
  assert.equal(queue.pytestStop?.(two), null);
  assert.equal(wholeRed(two, 1), null);
  // pytest's own stop lines: -x and --maxfail before the count line, -qq -x after the short summary, -x -rN after the last
  // failure, pytest.exit() after the count line with one «!» each side, an interrupted run (a module that cannot be
  // imported; stepwise) before the count line
  for (const [run, words, whole] of [
    [PYTEST_STOP_Q, 'stopping after 1 failures', 'pytest stopped early (stopping after 1 failures): the tests after the stop did not run'],
    [PYTEST_MAXFAIL2_Q, 'stopping after 2 failures', 'pytest stopped early (stopping after 2 failures): the tests after the stop did not run'],
    [PYTEST_STOP_QQ, 'stopping after 1 failures', 'pytest stopped early (stopping after 1 failures): the tests after the stop did not run'],
    [PYTEST_STOP_RN, 'stopping after 1 failures', 'the output names no failing test'],
    [PYTEST_EXIT_LONG, '_pytest.outcomes.Exit: the shared database on the integration host is down, so nothing after this can run', 'pytest stopped early (_pytest.outcomes.Exit: the shared database on the integration host is down, so nothing after this can run): the tests after the stop did not run'],
  ]) {
    assert.equal(queue.pytestStop?.(run), words, words);
    assert.equal(wholeRed(run, 1), whole, words);
  }
  assert.equal(queue.pytestStop?.(PYTEST_COLL_Q), 'Interrupted: 1 error during collection');
  assert.equal(wholeRed(PYTEST_COLL_Q, 2), 'the run ended with exit code 2');
  assert.equal(queue.pytestStop?.(PYTEST_SW_TAIL), 'Interrupted: Test failed, continuing from this test next run.');
  // a collection error the run went on after: its ERROR line is read, the count holds
  assert.deepEqual(failingTests(PYTEST_COLL_CONTINUE_Q), ['tests/test_bad.py', 'tests/test_good.py::test_red']);
  assert.equal(wholeRed(PYTEST_COLL_CONTINUE_Q, 1), null);
});

// Round 4 of #38 (the read of round 3, finding 3): with -qq pytest prints no count, so a red line of its short summary
// that no reader takes (a path with a space) went unseen, and with the named reds all red at the phase base the merge
// counted green. A FAILED or ERROR line of pytest's short summary that no reader takes makes the run red as a whole,
// count or no count: -qq reads as -q does. Only inside the short summary: a test's captured log line «ERROR    app:…»
// is none of it.
test('#38 round 4: a red line of pytest\'s short summary that no reader takes makes the run red as a whole, under -qq too', () => {
  assert.equal(wholeRed(PYTEST_SPACE_QQ, 1), "pytest's short summary names a red test turbo cannot read (FAILED my tests/test_sp.py::test_space - assert 0)");
  assert.ok(wholeRed(PYTEST_SPACE_Q, 1), 'the same run under -q is red as a whole too');
  assert.equal(wholeRed(PYTEST_BANNER_QQ, 1), null, 'a captured log line is no summary line');
});

// Round 5 of #38 (the read of round 4, finding 1): a SUBFAILED line names a subtest, not a test turbo can excuse or run
// alone. pytest 9's subtests fixture prints the FAILED line of the test that holds it as well (round 4); a unittest
// self.subTest does not. Counted as read without its test's own FAILED line, a red unittest subtest beside a test red
// at the phase base made the merge count green. Such a SUBFAILED line is one turbo cannot read: the run is red as a
// whole, count or no count. Round 6, on purpose: so is one beside its own test's FAILED line (the test below).
test('#38 round 5: a SUBFAILED line whose test has no FAILED line of its own is one turbo cannot read: red as a whole, count or no count', () => {
  for (const run of [PYTEST_UNIT_Q, PYTEST_UNIT_QQ]) assert.deepEqual(failingTests(run), ['tests/test_c.py::test_other']);
  assert.equal(wholeRed(PYTEST_UNIT_Q, 1), 'pytest counted 2 failed tests and errors, and its output names 1 of them');
  assert.equal(wholeRed(PYTEST_UNIT_QQ, 1), "pytest's short summary names a red test turbo cannot read (SUBFAILED(i=1) tests/test_u.py::TestUnit::test_unit_sub - AssertionError: 1 =...)");
  // a FAILED line of another test, or of a test whose id the subtest's merely starts with, or of a path that ends the
  // same, does not read it
  const sub = (failed) => ['=========================== short test summary info ===========================', `FAILED ${failed} - contains 1 failed subtest`, 'SUBFAILED(i=1) tests/test_s.py::test_sub[a] - assert 0', ''].join('\n');
  assert.ok(wholeRed(sub('tests/test_s.py::test_sub'), 1), 'test_sub is not test_sub[a]');
  assert.ok(wholeRed(sub('s.py::test_sub[a]'), 1), 'a path that ends the same is another file');
  // round 6, on purpose: neither does its own test's FAILED line
  assert.equal(wholeRed(sub('tests/test_s.py::test_sub[a]'), 1), "pytest's short summary names a red test turbo cannot read (SUBFAILED(i=1) tests/test_s.py::test_sub[a] - assert 0)");
});

// Round 6 of #38 (the read of round 5, findings 1 and 2; turbo's developer's ruling for 0.11.12). Pairing a SUBFAILED
// line with a FAILED line hid a red: a new red subtest of a test already red at the phase base was excused with that
// test (the failure sign masks the number in «contains N failed subtests», and a unittest test red by itself prints the
// same FAILED line), and an orphan unittest subtest was paired with another test's FAILED line whose id its description
// or message holds, or that another test.full entry prints. A SUBFAILED line names a subtest, no test turbo can run
// alone or compare with the phase base: every one is a line turbo cannot read, and the run is red as a whole.
test('#38 round 6: every SUBFAILED line is one turbo cannot read: a run with a red subtest is red as a whole, beside any FAILED line', () => {
  const C = 'tests/test_c.py::test_other';
  // another red test's id in the subtest's description, followed by « - »
  assert.deepEqual(failingTests(PYTEST_SUB_DESC_Q), [C]);
  assert.equal(wholeRed(PYTEST_SUB_DESC_Q, 1), 'pytest counted 2 failed tests and errors, and its output names 1 of them');
  assert.equal(wholeRed(PYTEST_SUB_DESC_QQ, 1), "pytest's short summary names a red test turbo cannot read (SUBFAILED[case tests/test_c.py::test_other - data] (i=1) tests/test_umsg.py::TestMsg::test_desc_names_other)");
  // at the end of its message's first line, written whole on CI
  assert.deepEqual(failingTests(PYTEST_SUB_MSGEND_Q_CI), [C]);
  assert.equal(wholeRed(PYTEST_SUB_MSGEND_Q_CI, 1), 'pytest counted 2 failed tests and errors, and its output names 1 of them');
  assert.equal(wholeRed(PYTEST_SUB_MSGEND_QQ_CI, 1), "pytest's short summary names a red test turbo cannot read (SUBFAILED(i=1) tests/test_umsg.py::TestMsg::test_msg_ends_with_other - AssertionError: unexpected red in tests/test_c.py::test_other)");
  // the same relative id red in another test.full entry, in either order (as lib/test-changed.mjs writes two entries)
  const entries = (list) => [...list.map(([label]) => `[turbo-test] ${label}: full: test.full`), ...list.flatMap(([label, out]) => [out.replace(/\r?\n$/, ''), `[turbo-test] ${label}: failed (exit code 1)`])].join('\n');
  for (const run of [entries([['b', PYTEST_SAME_ID_RED_Q], ['a', PYTEST_SAME_ID_SUB_Q]]), entries([['a', PYTEST_SAME_ID_SUB_Q], ['b', PYTEST_SAME_ID_RED_Q]])]) {
    assert.deepEqual(failingTests(run), ['a/tests/test_y.py::test_z', 'b/tests/test_x.py::TestX::test_m']);
    assert.equal(wholeRed(run, 1), 'pytest counted 3 failed tests and errors, and its output names 2 of them');
  }
});

// Round 7 of #38 (the read of round 6, findings 1 and 2; turbo's developer's ruling for round 7), on runs that read
// recorded. Finding 1: pytest 8's pytest-subtests plugin writes a red subtest as «(i=1) SUBFAIL <node id> - …», not
// SUBFAILED; under -qq (no count) no rule read it, so beside a test red at the phase base the merge counted green. A
// short summary's line with that word standing alone is one turbo cannot read. Only there, and only standing alone: a
// test whose own name holds it, in its -v progress lines, its failure, or its own FAILED line glued to its brackets, is
// read as before. Finding 2: one test, two red lines in one short summary. pytest 9 with -p no:subtests writes one more
// FAILED line of the test per red unittest subtest; a test red at the base whose fixture's teardown the slice breaks
// gets an ERROR line after its FAILED line. Its failure sign is its first line's, the base's, so the new red was excused
// with the old one. A red line of a node id that the same entry's short summary already named is one turbo cannot
// read. The cost, on purpose: a test red in its call and again in its teardown is red as a whole, at the base too.
test('#38 round 7: pytest-subtests\' SUBFAIL line, and a second red line of one test in one summary, are lines turbo cannot read: red as a whole', () => {
  const C = 'tests/test_c.py::test_other';
  const cannot = (line) => `pytest's short summary names a red test turbo cannot read (${line})`;
  // finding 1, -qq: a unittest subTest and a subtests-fixture case beside a test red at the base; a unittest test red
  // by itself at the base whose subTest the slice breaks
  for (const [what, run, tests, line] of [
    ['unittest subTest', PYTEST8_SUB_UNIT_QQ, [C], '(i=1) SUBFAIL tests/test_w.py::TestW::test_w - AssertionError: True is not fa...'],
    ['subtests fixture', PYTEST8_SUB_FIXTURE_QQ, [C], "(case='c') SUBFAIL tests/test_f.py::test_f - AssertionError: the slice broke ..."],
    ['a test red by itself', PYTEST8_SUB_SELF_QQ, ['tests/test_u.py::TestUnit::test_unit_sub_and_self'], '(i=1) SUBFAIL tests/test_u.py::TestUnit::test_unit_sub_and_self - AssertionEr...'],
  ]) {
    assert.deepEqual(failingTests(run), tests, what);
    assert.equal(wholeRed(run, 1), cannot(line), what);
  }
  // the word in a test's own name ([SUBFAIL] red, [a SUBFAIL b] green, -v) is no subtest's
  assert.deepEqual(failingTests(PYTEST8_NAMES_V), ['tests/test_n.py::test_status[SUBFAIL]']);
  assert.equal(wholeRed(PYTEST8_NAMES_V, 1), null);
  // finding 2: -p no:subtests, -q and -qq; a teardown ERROR line after the FAILED line of the same test, -q
  const T = 'tests/test_ut.py::TestTable::test_cases';
  for (const run of [PYTEST_NOSUB_TABLE_Q, PYTEST_NOSUB_TABLE_QQ]) {
    assert.deepEqual(failingTests(run), [T]);
    assert.equal(wholeRed(run, 1), cannot(`FAILED ${T} - AssertionError: True is not ...`));
  }
  assert.deepEqual(failingTests(PYTEST_TEARDOWN_Q), ['tests/test_t.py::test_x']);
  assert.equal(wholeRed(PYTEST_TEARDOWN_Q, 1), cannot('ERROR tests/test_t.py::test_x - RuntimeError: the slice broke the teardown'));
  // one red line per test, as at the base: named, as before
  assert.deepEqual(failingTests(PYTEST_NOSUB_TABLE_BASE_Q), [T]);
  assert.equal(wholeRed(PYTEST_NOSUB_TABLE_BASE_Q, 1), null);
  assert.deepEqual(failingTests(PYTEST_TEARDOWN_BASE_Q), ['tests/test_t.py::test_x']);
  assert.equal(wholeRed(PYTEST_TEARDOWN_BASE_Q, 1), null);
  // per entry: the same relative id red once in each of two test.full entries (as lib/test-changed.mjs writes them) is
  // no second line of one test
  const entries = (list) => [...list.map(([label]) => `[turbo-test] ${label}: full: test.full`), ...list.flatMap(([label, out]) => [out.replace(/\r?\n$/, ''), `[turbo-test] ${label}: failed (exit code 1)`])].join('\n');
  const two = entries([['a', PYTEST_SAME_ID_RED_Q], ['b', PYTEST_SAME_ID_RED_Q]]);
  assert.deepEqual(failingTests(two), ['a/tests/test_x.py::TestX::test_m', 'b/tests/test_x.py::TestX::test_m']);
  assert.equal(wholeRed(two, 1), null);
});

// v0.13.2: two packages of one layout, each with its own test/config.test.js > reads the settings. The first is red before
// the phase, the phase breaks the second: read as one test, the new red was excused as the old one's
test('a red test of one package is never taken for the test of the same name in another', () => {
  const root = path.resolve('two-root');
  const E = (dir) => `[turbo-test] ${dir}: failed (exit code 1)`;
  const node = (err, file = 'test/config.test.js') => ['✖ reads the settings (3.1ms)', '✖ failing tests:', '', `test at ${file}:3:1`, '✖ reads the settings (3.1ms)', `  ${err}`, '      at x (y.js:1:1)', ''].join('\n');
  const old = 'AssertionError [ERR_ASSERTION]: port is 80';
  const both = [node(old), E('backend'), node('TypeError: cfg.load is not a function', path.join(root, 'agent', 'test', 'config.test.js')), E('agent')].join('\n');
  const [a, b] = ['agent/test/config.test.js > reads the settings', 'backend/test/config.test.js > reads the settings'];
  assert.deepEqual(failingTests(both, { roots: [root] }), [a, b, 'reads the settings']);
  assert.deepEqual(distinctTests(failingTests(both, { roots: [root] })), [a, b]);
  const base = failingTests([node(old), E('backend')].join('\n'), { roots: [root] });
  assert.deepEqual(failingTests(both, { roots: [root] }).filter((x) => !base.includes(x)), [a], 'the new red');
  const signs = failureSigns(both, { roots: [root] });
  assert.deepEqual([signs[a].line, signs[b].line], ['TypeError: cfg.load is not a function', old]);
  assert.deepEqual(failingFiles(both, failingTests(both, { roots: [root] }), { root }), ['agent/test/config.test.js', 'backend/test/config.test.js']);
  // pytest: the whole id has the directory, so its file is still found
  const py = (id, err) => ['=========================== short test summary info ============================', `FAILED ${id} - ${err}`, '1 failed in 0.12s'].join('\n');
  const two = [py('tests/test_cfg.py::test_load', 'AssertionError: port'), E('api'), py('tests/test_cfg.py::test_load', 'KeyError: x'), E('bot')].join('\n');
  const ids = new Set();
  assert.deepEqual(failingTests(two, { roots: [root], py: ids }), ['api/tests/test_cfg.py::test_load', 'bot/tests/test_cfg.py::test_load']);
  assert.equal(ids.size, 2);
  assert.deepEqual(failingFiles(two, ['bot/tests/test_cfg.py::test_load'], { root }), ['bot/tests/test_cfg.py']);
  assert.equal(failureSigns(two)['bot/tests/test_cfg.py::test_load'].line, 'KeyError: x');
  // one entry, or the project's own root: as before
  assert.deepEqual(failingTests(node(old), { roots: [root] }), ['reads the settings', 'test/config.test.js > reads the settings']);
  assert.deepEqual(failingTests([node(old), E('(root)')].join('\n'), { roots: [root] }), ['reads the settings', 'test/config.test.js > reads the settings']);
});

test('a test that breaks in its setup where it failed before has another failure line (pytest ERROR)', () => {
  const run = (word, err) => `${word} tests/test_cfg.py::test_load - ${err}\n1 ${word === 'ERROR' ? 'error' : 'failed'} in 0.10s\n`;
  const [was, now] = [failureSigns(run('FAILED', 'AssertionError: port')), failureSigns(run('ERROR', 'RuntimeError: no database'))];
  const id = 'tests/test_cfg.py::test_load';
  assert.deepEqual([was[id].line, now[id].line], ['AssertionError: port', 'RuntimeError: no database']);
});

// v0.13.2: the time a runner prints after a name is no part of it; a time in the name is
test('a time at the end of a test\'s own name stays: two tests are two, and vitest\'s tree and summary name one', () => {
  const py = 'FAILED t/test_a.py::test_retry_3s - AssertionError: a\nFAILED t/test_a.py::test_retry_5s - AssertionError: a\n2 failed in 0.10s\n';
  assert.deepEqual(failingTests(py), ['t/test_a.py::test_retry_3s', 't/test_a.py::test_retry_5s']);
  assert.deepEqual(failingTests('not ok 1 - waits 5s\nnot ok 2 - waits 30s\n'), ['waits 30s', 'waits 5s']);
  const root = path.resolve('time-root');
  const vitest = ' ❯ test/a.test.ts (2 tests | 1 failed) 20ms\n   × retry > waits 5s 12ms\n\n⎯⎯ Failed Tests 1 ⎯⎯\n\n FAIL  test/a.test.ts > retry > waits 5s\nAssertionError: x\n';
  assert.deepEqual(failingTests(vitest, { roots: [root] }), ['test/a.test.ts > retry > waits 5s']);
  // (in a named project and in an entry with a directory: the same readers)
  assert.deepEqual(failingTests(`${vitest.replace(/ test\/a/g, ' |web| test/a')}[turbo-test] web: failed (exit code 1)\n`, { roots: [root] }), ['web/test/a.test.ts > retry > waits 5s |web|']);
  assert.deepEqual(failingFiles(vitest, failingTests(vitest, { roots: [root] }), { root }), ['test/a.test.ts']);
  // what the runners do print goes: node, jest's file and its tree
  assert.deepEqual(failingTests('✖ gives up after 5s (5003.214ms)\nFAIL test/a.test.js (5.123 s)\n'), ['gives up after 5s', 'test/a.test.js']);
  assert.deepEqual([...passingTests('✔ waits 5s (5001.2ms)\n  ✓ waits 30 ms (31 ms)\n ✓ holds 2s 2001ms\nok 4 - gives up after 5s\n')], ['waits 5s', 'waits 30 ms', 'holds 2s', 'gives up after 5s']);
});

// a node that prints a red suite marked todo as «not ok … # TODO» (subtestsFailed): no red test, and its block says nothing of
// the red test before it, which went for a suite and was lost
test('TAP: the block of a red todo suite never takes the red test before it away', () => {
  const block = (at, type) => ['  ---', `  location: '/r/test/a.test.js:${at}:1'`, `  failureType: '${type}'`, '  ...'];
  const tap = ['not ok 1 - opens', ...block(3, 'testCodeFailure'), 'not ok 2 - later # TODO', ...block(5, 'subtestsFailed'), 'not ok 3 - closes', ...block(9, 'testCodeFailure')].join('\n');
  assert.deepEqual(failingTests(tap, { roots: ['/r'] }).filter((x) => !x.includes(' > ')), ['closes', 'opens']);
});

// v0.13.2: the card and the log counted two red tests for one («Red tests now: 2»)
test('TAP: a suite closed by the failure of a test in it is no red test of its own; one that failed itself is', () => {
  const at = (n, type) => ['  ---', `  type: '${type}'`, `  location: 'test/a.test.mjs:${n}:3'`];
  const out = ['TAP version 13', '    # Subtest: adds', '    not ok 1 - adds', ...at(4, 'test'), "  failureType: 'testCodeFailure'", '  ...', 'not ok 1 - group', ...at(3, 'suite'), "  failureType: 'subtestsFailed'", "  error: '1 subtest failed'", '  ...', 'not ok 2 - broken hook', ...at(9, 'suite'), "  failureType: 'hookFailed'", '  ...'].join('\n');
  assert.deepEqual(distinctTests(failingTests(out)), ['test/a.test.mjs > adds', 'test/a.test.mjs > broken hook']);
  assert.deepEqual(failingTests(`${out}\nnot ok 3 - group\n${at(20, 'test').join('\n')}\n  failureType: 'testCodeFailure'\n  ...\n`).filter((x) => x.includes('group')), ['group', 'test/a.test.mjs > group'], 'a test of the same name');
});

// v0.13.2: a new red in such a file was put off with the listed one
test('filesByTest heads: a file with a space in its path, or a long extension, is read as one; a path that names no file here tells nothing of its entry', () => {
  const root = tmpDir('heads');
  for (const f of ['src/a.test.js', 'src/my part/b.test.js', 'src/c.test.svelte']) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), '');
  }
  const run = (other) => `FAIL src/a.test.js\n  ● guard › compares\n\nFAIL ${other}\n  ● b › new bug\n`;
  const of = (text) => Object.fromEntries([...filesByTest(text, { root, heads: true })].map(([k, v]) => [k, [...v].sort()]));
  for (const other of ['src/my part/b.test.js', 'src/c.test.svelte']) assert.deepEqual(of(run(other))['b › new bug'], ['src/a.test.js', other], other);
  assert.deepEqual(of(run('src/my part/gone.test.js')), {});
});

// Round 5 of #38 (the read of round 4, findings 2 and 3). With CI or BUILD_NUMBER set pytest writes a summary entry's
// whole message, and every `assert x, "msg"` entry goes on with a line of its own («assert 0»). The short summary read
// as its entry lines alone ended there: under -qq (no count) pytest's stop line after it was missed, and so was a red
// line no reader takes after it. A warning raised while pytest writes its summary does the same without CI: it comes
// between the short summary and the stop line. What pytest writes from its short summary to the end of its output (the
// end of the text, or turbo's «<entry>: failed» line) is read as one: entries, their messages, a section after them,
// its stop line and its count line.
test('#38 round 5: pytest\'s short summary runs to the end of its output: its stop line and a red line no reader takes after a message of several lines, or after a section, are read', () => {
  for (const [run, words] of [[PYTEST_STOP_QQ_CI, 'stopping after 1 failures'], [PYTEST_MAXFAIL2_QQ_CI, 'stopping after 2 failures'], [PYTEST_WARN_AFTER_QQ, 'stopping after 1 failures']]) {
    assert.equal(queue.pytestStop?.(run), words, words);
    assert.equal(wholeRed(run, 1), `pytest stopped early (${words}): the tests after the stop did not run`, words);
  }
  assert.deepEqual(failingTests(PYTEST_SPACE_QQ_CI), ['a_tests/test_m.py::test_multi', 'c_tests/test_c.py::test_other']);
  assert.equal(wholeRed(PYTEST_SPACE_QQ_CI, 1), "pytest's short summary names a red test turbo cannot read (FAILED b my tests/test_sp.py::test_space - assert 0)");
  // every test ran and every red is named: no red as a whole, count or no count
  for (const run of [PYTEST_ALL_QQ_CI, PYTEST_ALL_Q_CI]) {
    assert.deepEqual(failingTests(run), ['tests/test_a.py::test_a1', 'tests/test_a.py::test_a2', 'tests/test_b.py::test_b1']);
    assert.equal(queue.pytestStop?.(run), null);
    assert.equal(wholeRed(run, 1), null);
  }
  // the safe side, on purpose (the read of round 4, finding 4): a line between rows of «!» anywhere in a message that
  // pytest writes whole (CI, or -vv) is read as pytest's stop line: red as a whole, never green
  assert.equal(queue.pytestStop?.(PYTEST_BANG_THIRD_Q_CI), 'legacy cache is cold');
  assert.ok(wholeRed(PYTEST_BANG_THIRD_Q_CI, 1));
  const SUM = '=========================== short test summary info ===========================';
  // turbo's «<entry>: failed» line ends a red pytest entry's output: another runner's lines after it are its own
  const redFirst = ['F', SUM, 'FAILED tests/test_a.py::test_x - AssertionError: x', 'assert 0', '1 failed in 0.02s', '[turbo-test] py: failed (exit code 1)', '✖ adds (1ms)', '!!!!!!!! the fixture warns !!!!!!!!', 'ERROR the fixture warns', '[turbo-test] web: failed (exit code 1)'].join('\n');
  assert.equal(queue.pytestStop?.(redFirst), null);
  assert.equal(wholeRed(redFirst, 1), null);
  // the cost, on purpose: a green pytest entry that wrote a short summary (-ra, a skip) has no line that ends its
  // output, so a red entry after it is read as part of it: its captured log line «ERROR    app:…» is a red line no
  // reader takes, and the run is red as a whole
  const greenFirst = ['.s', SUM, 'SKIPPED [1] tests/test_a.py:4: not on this machine', '1 passed, 1 skipped in 0.02s', 'F', '------------------------------ Captured log call ------------------------------', 'ERROR    app:test_b.py:3 refused', SUM, 'FAILED tests/test_b.py::test_y - assert 0', '1 failed in 0.02s', '[turbo-test] api: failed (exit code 1)'].join('\n');
  assert.equal(wholeRed(greenFirst, 1), "pytest's short summary names a red test turbo cannot read (ERROR    app:test_b.py:3 refused)");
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
  assert.deepEqual(failingTests(run, { roots: [root] }), ['src/broken.test.ts > (the file did not load)', ...VITEST_RED]);
  assert.deepEqual(failingFiles(run, VITEST_RED, { root }), ['src/card.test.tsx']);
});

test('vitest: a red test\'s failure line is read from its own block under its FAIL line, never from the error printed above it', () => {
  const signs = failureSigns(vitestRun());
  assert.equal(signs['src/card.test.tsx > Card > opens the card']?.line, 'Error: Test timed out in 30000ms.');
  assert.equal(signs['src/card.test.tsx > Card > closes the card']?.line, "AssertionError: expected 'open' to be 'closed' // Object.is equality");
  assert.equal(signs['src/broken.test.ts > (the file did not load)']?.line, 'Error: Failed to load url ./missing (resolved id: ./missing) in src/broken.test.ts. Does the file exist?');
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
