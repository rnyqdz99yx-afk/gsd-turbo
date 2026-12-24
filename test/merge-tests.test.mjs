import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpGitRepo } from './helpers/tmp.mjs';
import { DEFAULTS, mergeTestSettings } from '../lib/config.mjs';
import { planEntries, planNotes, runTestChanged } from '../lib/test-changed.mjs';

// GitHub #61: test.merge_skip (long tests a merge leaves to the phase's full run) and test.merge_always (tests every
// targeted run holds). A project that sets neither: test/test-changed*.test.mjs, unchanged.

test('config: none without them, plain paths, each once; a wrong value is refused with the key named', () => {
  for (const cfg of [{}, DEFAULTS, { test: {} }, { test: { merge_skip: [], merge_always: [] } }]) assert.deepEqual(mergeTestSettings(cfg), { skip: [], always: [] });
  assert.deepEqual(mergeTestSettings({ test: { merge_skip: [' ./e2e/** ', 'e2e/**', 'src/**/*.slow.test.ts', 'app/[id]/(shop)/x.test.ts'], merge_always: ['./e2e/smoke.test.ts', 'e2e/smoke.test.ts'] } }), { skip: ['e2e/**', 'src/**/*.slow.test.ts', 'app/[id]/(shop)/x.test.ts'], always: ['e2e/smoke.test.ts'] });
  const bad = [
    ['merge_skip', 'e2e/**', /must be a list of path masks, for example \["e2e\/\*\*"\]/], ['merge_skip', [7], /must be a list of path masks/], ['merge_skip', [' '], /must be a list of path masks/], ['merge_skip', null, /must be a list/],
    ['merge_skip', ['e2e\\**'], /must use forward slashes/], ['merge_skip', ['/e2e/**'], /relative to the project root/], ['merge_skip', ['C:/e2e/**'], /relative to the project root/], ['merge_skip', ['../e2e/**'], /stay inside the project/],
    ['merge_skip', ['e2e/'], /"e2e\/" is a directory: "e2e\/\*\*" names the files under it/], ['merge_skip', ['.'], /is a directory: "\*\*" names/],
    ['merge_skip', ['!e2e/smoke.test.ts'], /! and \{a,b\} have no meaning here/], ['merge_skip', ['e2e/*.{spec,test}.ts'], /! and \{a,b\} have no meaning here/],
    ['merge_always', 'e2e/a.test.ts', /must be a list of test files/], ['merge_always', ['e2e/*.test.ts'], /must be one exact file, not a pattern/], ['merge_always', ['e2e/'], /must be one exact file/], ['merge_always', ['../a.test.ts'], /stay inside the project/],
  ];
  for (const [key, v, re] of bad) assert.throws(() => mergeTestSettings({ test: { [key]: v } }), (e) => e.message.startsWith(`invalid turbo config test.${key}: `) && re.test(e.message), `${key} ${JSON.stringify(v)}`);
});

// A repository whose shared file every test reaches, two long tests among them, green in full once. set: the test settings.
const T = (from) => `import { test } from 'node:test';\nimport '${from}';\ntest('t', () => {});\n`;
const FILES = {
  'package.json': JSON.stringify({ name: 'demo-app', type: 'module', scripts: { test: 'node --test' } }),
  'src/types.js': 'export const a = 1;\n', 'src/cart.js': "import './types.js';\n", 'src/cart.test.js': T('./cart.js'),
  'e2e/shop.test.js': T('../src/cart.js'), 'e2e/smoke.test.js': T('../src/cart.js'), 'e2e/only.js': 'export const o = 1;\n', 'e2e/only.test.js': T('./only.js'),
  'guards/tree.test.js': "import { test } from 'node:test';\ntest('g', () => {});\n",
};
const LATER = { TURBO_FULL_LATER: '1' };
function rig(set, files = {}) {
  const repo = tmpGitRepo();
  const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8', stdio: 'pipe' }).trim();
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), s); };
  const config = (test) => w('.planning/turbo/config.json', JSON.stringify({ test: { full: 'npm test', ...test } }));
  for (const [f, s] of Object.entries({ ...FILES, ...files })) w(f, s);
  config(set);
  git('add', '-A'); git('commit', '-q', '-m', 'c1');
  const marker = path.resolve(repo, git('rev-parse', '--git-path', 'turbo-last-green'));
  const full = git('rev-parse', 'HEAD');
  fs.writeFileSync(marker, JSON.stringify({ fullSha: full, targetedSince: 0 }));
  let n = 0;
  const merge = (change) => {
    git('checkout', '-q', '-b', `side-${++n}`);
    change();
    git('add', '-A'); git('commit', '-q', '-m', `side ${n}`);
    git('checkout', '-q', 'main'); git('merge', '-q', '--no-ff', '-m', `merge ${n}`, `side-${n}`);
    return git('rev-parse', 'HEAD');
  };
  // -> { code, logs, ran: the test files node named in its output }
  const run = async (o = {}, env = LATER) => {
    const logs = [];
    const out = path.join(repo, '..', `${path.basename(repo)}-out-${++n}.txt`);
    const fd = fs.openSync(out, 'w');
    let code;
    try {
      code = await runTestChanged({ root: repo, env, stdio: ['ignore', fd, fd], log: (l) => logs.push(l.replace(/^merge [0-9a-f]{7}: /, 'merge: ')), ...o });
    } finally {
      fs.closeSync(fd);
    }
    return { code, logs, out: fs.readFileSync(out, 'utf8') };
  };
  return { repo, git, w, config, merge, run, full, marker: () => JSON.parse(fs.readFileSync(marker, 'utf8')) };
}
const SKIP = { merge_skip: ['e2e/**'], merge_always: ['e2e/smoke.test.js', 'guards/tree.test.js'] };

test('a merge leaves the masked tests out but for the ones it changed, holds the named ones, and says which are left', async () => {
  const r = rig(SKIP);
  const types = r.merge(() => r.w('src/types.js', 'export const a = 2;\n'));
  const one = await r.run({ merge: types });
  assert.equal(one.code, 0, one.out);
  assert.deepEqual(one.logs, ['merge: targeted: 3 related test file(s), 2 of them of test.merge_always', 'merge: left to the full run (test.merge_skip): ["e2e/shop.test.js"]']);
  assert.deepEqual(r.marker(), { fullSha: r.full, targetedSince: 0 }, 'nothing is proved of what was left out');
  // the long test the merge itself changed runs
  const own = await r.run({ merge: r.merge(() => { r.w('src/types.js', 'export const a = 3;\n'); r.w('e2e/shop.test.js', `${T('../src/cart.js')}// more\n`); }) });
  assert.deepEqual(own.logs, ['merge: targeted: 4 related test file(s), 2 of them of test.merge_always']);
  // without the settings the same merge runs all three
  r.config({});
  r.git('commit', '-qam', 'no settings');
  assert.deepEqual((await r.run({ merge: types })).logs, ['merge: targeted: 3 related test file(s)']);
});

test('a retest of the build leaves them out too, and the green record stands where it was: the next plain run has them all', async () => {
  const r = rig({ merge_skip: ['e2e/**'] });
  r.merge(() => r.w('src/types.js', 'export const a = 2;\n'));
  assert.deepEqual((await r.run()).logs, ['targeted: 1 related test file(s)', 'left to the full run (test.merge_skip): ["e2e/shop.test.js","e2e/smoke.test.js"]']);
  assert.deepEqual(r.marker(), { fullSha: r.full, targetedSince: 1 });
  assert.deepEqual((await r.run({}, {})).logs, ['targeted: 3 related test file(s)', 'test.merge_skip leaves nothing out of this run: only a phase\'s build has a full run to follow']);
  // a full run holds everything, whatever asked for it
  assert.deepEqual((await r.run({}, { TURBO_FULL: '1', ...LATER })).logs, ['full: TURBO_FULL=1']);
});

test('no full run is known to follow (a merge tested by hand): nothing is left out, and the run says so', async () => {
  const r = rig({ merge_skip: ['e2e/**'] });
  const sha = r.merge(() => r.w('src/types.js', 'export const a = 2;\n'));
  assert.deepEqual((await r.run({ merge: sha }, {})).logs, ['merge: targeted: 3 related test file(s)', 'merge: test.merge_skip leaves nothing out of this run: only a phase\'s build has a full run to follow']);
  // the run that has nothing to leave out says nothing
  const lone = r.merge(() => r.w('src/cart.test.js', `${T('./cart.js')}// x\n`));
  assert.deepEqual((await r.run({ merge: lone }, {})).logs, ['merge: targeted: 1 related test file(s)']);
});

test('nothing but left-out tests: no test runs, and the run says why; a document alone still runs what is named', async () => {
  const r = rig({ merge_skip: ['e2e/**'] });
  const sha = r.merge(() => r.w('e2e/only.js', 'export const o = 2;\n'));
  const one = await r.run({ merge: sha });
  assert.equal(one.code, 0);
  assert.deepEqual(one.logs, ['merge: skip: the change reaches 1 test file(s), every one left to the full run (test.merge_skip)', 'merge: left to the full run (test.merge_skip): ["e2e/only.test.js"]']);
  assert.deepEqual(planNotes('[turbo-test] merge abc1234: skip: the change reaches 1 test file(s), every one left to the full run (test.merge_skip)', [''], 'the merge of 05-01').map((x) => x.line),
    ['no test ran after the merge of 05-01: the change reaches 1 test file(s), every one left to the full run (test.merge_skip)']);
  // a file nothing leads to still runs everything: the setting never makes a full run a targeted one
  assert.equal((await r.run({ merge: r.merge(() => r.w('src/lone.js', 'x\n')) })).logs[0], 'merge: full: no related test for src/lone.js');
  r.config({ merge_always: ['guards/tree.test.js'] });
  r.git('commit', '-qam', 'always');
  assert.deepEqual((await r.run({ merge: r.merge(() => r.w('docs/x.md', 'x\n')) })).logs, ['merge: targeted: 1 related test file(s), 1 of them of test.merge_always']);
});

test('the setting is not handed on to the tests a run starts: one that starts turbo itself is judged by its own', async () => {
  const seen = "import { test } from 'node:test';\nimport assert from 'node:assert';\ntest('t', () => assert.equal(process.env.TURBO_FULL_LATER, undefined));\n";
  const r = rig(SKIP, { 'guards/tree.test.js': seen });
  const before = process.env.TURBO_FULL_LATER;
  process.env.TURBO_FULL_LATER = '1';
  try {
    const x = await r.run({ merge: r.merge(() => r.w('src/types.js', 'export const a = 2;\n')) });
    assert.equal(x.code, 0, x.out);
  } finally {
    if (before === undefined) delete process.env.TURBO_FULL_LATER;
    else process.env.TURBO_FULL_LATER = before;
  }
});

test('test.merge_always: a file git does not track, one outside every directory of test.full, and one the runner does not call a test are told, not passed over', async () => {
  const r = rig({ merge_always: ['e2e/gone.test.js', 'guards/tree.test.js'], lists: [{ tests: ['test/none.test.js'], files: ['package.json'] }] });
  const x = await r.run({ merge: r.merge(() => r.w('src/types.js', 'export const a = 2;\n')) });
  assert.deepEqual(x.logs, ['warn: test.lists names test/none.test.js, which git does not track: not run', 'warn: test.merge_always names e2e/gone.test.js, which git does not track: not run', 'merge: targeted: 4 related test file(s), 1 of them of test.merge_always']);
  const sha40 = 'a'.repeat(40);
  const plans = (entries, files, always, more = {}) => planEntries({
    entries, markers: Object.fromEntries(entries.map((e) => [e.dir, { fullSha: sha40, targetedSince: 0 }])), windows: Object.fromEntries(entries.map((e) => [e.dir, { changed: ['api/a.js'] }])),
    allFiles: Object.keys(files), packages: [{ dir: 'api', testScript: 'node --test', hooks: [] }, { dir: '', testScript: 'vitest run', hooks: [] }], readFile: (f) => files[f] ?? '', head: 'H', pinned: new Map(always.map((f) => [f, 'test.merge_always'])), ...more,
  });
  const nested = plans([{ dir: 'api', command: 'npm test' }], { 'api/a.js': '', 'api/a.test.js': "import { test } from 'node:test'; import './a.js';", 'e2e/x.test.js': '' }, ['e2e/x.test.js']);
  assert.deepEqual(nested.warnings, ['test.merge_always names e2e/x.test.js, which is in no directory of test.full: not run']);
  // vitest was asked for its tests, and it is none of them: named in the command line it would find nothing, and nobody would hear
  const files = { 'vitest.config.ts': "export default { test: { include: ['src/**'] } }", 'api/a.js': '', 'src/a.test.ts': "import '../api/a.js';", 'e2e/x.test.ts': '' };
  const asked = plans([{ dir: '', command: 'npm test' }], files, ['e2e/x.test.ts'], { packages: [{ dir: '', testScript: 'vitest run', hooks: [] }], listTests: () => new Set(['src/a.test.ts']) });
  assert.deepEqual(asked.warnings, ['test.merge_always names e2e/x.test.ts, which vitest does not run as a test: not run']);
  // the build's log gets such a line as it stands, once
  for (const w of [asked.warnings[0], 'the tests of test.lists and test.merge_always cannot run alone, only in a full run: (root): unknown test runner in root']) assert.deepEqual(planNotes(`[turbo-test] warn: ${w}`, [''], 'x'), [{ key: `warn: ${w}`, line: `warn: ${w}` }]);
  assert.equal(asked.plans[0].plan.reason, '1 related test file(s)');
});

test('test.merge_always and test.lists together: each file once, both named; an entry with no change of its own runs its own alone', () => {
  const files = { 'a.js': '', 'a.test.js': "import { test } from 'node:test'; import './a.js';", 'web/x.test.js': "import { test } from 'node:test';", 'web/y.test.js': "import { test } from 'node:test';" };
  const entries = [{ dir: '', command: 'npm test' }, { dir: 'web', command: 'npm test' }];
  const { plans } = planEntries({
    entries, markers: { '': { fullSha: 'X', targetedSince: 0 }, web: { fullSha: 'X', targetedSince: 0 } }, windows: { '': { changed: ['a.js'] }, web: { changed: ['a.js'] } }, allFiles: Object.keys(files),
    packages: [{ dir: '', testScript: 'node --test *.test.js', hooks: [] }, { dir: 'web', testScript: 'node --test', hooks: [] }], readFile: (f) => files[f], head: 'H', pinned: new Map([['web/x.test.js', 'test.lists'], ['web/y.test.js', 'test.merge_always']]), leaveOut: () => true, later: true,
  });
  assert.deepEqual(plans.map(({ plan }) => [plan.mode, plan.reason, plan.left ?? []]), [
    ['skip', 'the change reaches 1 test file(s), every one left to the full run (test.merge_skip)', ['a.test.js']],
    ['targeted', '2 test file(s) of test.lists and test.merge_always', []],
  ]);
});

test('a targeted run that holds nearly every test says so once a phase, with the numbers', async () => {
  const many = Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`src/m${i}.test.js`, T('./types.js')]));
  const r = rig({}, many);
  const x = await r.run({ merge: r.merge(() => r.w('src/types.js', 'export const a = 2;\n')) });
  assert.deepEqual(x.logs, ['merge: targeted: 27 related test file(s)', 'merge: nearly every test: 27 of 29 test files']);
  const line = planNotes('[turbo-test] merge abc1234: nearly every test: 27 of 29 test files', [''], 'the merge of 05-01');
  assert.deepEqual(line.map((l) => l.line), ['nearly every test ran after the merge of 05-01: the change reaches 27 of 29 test files; long ones can wait for the phase\'s full run (test.merge_skip)']);
  assert.equal(line[0].key, planNotes('[turbo-test] merge def1234: nearly every test: 28 of 29 test files', [''], 'the merge of 05-02')[0].key);
  // a small project, or a few of many: no word
  assert.doesNotMatch((await r.run({ merge: r.merge(() => r.w('src/cart.js', "import './types.js';\n// x\n")) })).logs.join('\n'), /nearly/);
});
