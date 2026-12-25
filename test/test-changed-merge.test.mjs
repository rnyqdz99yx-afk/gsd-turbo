import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpGitRepo } from './helpers/tmp.mjs';
import { ISOLATED } from './helpers/slots.mjs';
import { runTestChanged } from '../lib/test-changed.mjs';
import { phaseEndState } from '../lib/phase-progress.mjs';
import { writeJsonAtomic } from '../lib/fsx.mjs';

const CLI = path.resolve('bin/turbo-run.mjs');
const TEST_OF = (name) => `import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { ${name} } from '../src/${name}.js';\ntest('${name}', () => assert.equal(${name}, 1));\n`;

function project(dir, { full = 'node --test', maxTargeted, lists } = {}) {
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), s); };
  w('package.json', JSON.stringify({ name: 't', type: 'module', scripts: { test: 'node --test' } }));
  w('src/a.js', 'export const a = 1;\n');
  w('test/a.test.js', TEST_OF('a'));
  w('src/b.js', 'export const b = 1;\n');
  w('test/b.test.js', TEST_OF('b'));
  w('.planning/turbo/config.json', JSON.stringify({ test: { full, max_targeted: maxTargeted, lists } }));
  return w;
}
const gitIn = (dir) => (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim();
const markerOf = (dir) => path.resolve(dir, gitIn(dir)('rev-parse', '--git-path', 'turbo-last-green'));
const markerText = (dir) => { try { return fs.readFileSync(markerOf(dir), 'utf8'); } catch { return null; } };
const readMarker = (dir) => { const t = markerText(dir); return t === null ? null : JSON.parse(t); };
const runner = (root, env = {}) => {
  const logs = [];
  return { logs, run: (merge = null) => runTestChanged({ root, env, stdio: 'ignore', log: (l) => logs.push(l), merge }) };
};

// A side branch from HEAD that runs `change`, then commits; merged back with --no-ff. Returns the merge sha.
let sides = 0;
function mergeIn(repo, change, { allowEmpty = false } = {}) {
  const git = gitIn(repo);
  const side = `side-${++sides}`;
  git('checkout', '-q', '-b', side);
  change();
  git('add', '-A');
  git('commit', '-q', ...(allowEmpty ? ['--allow-empty'] : []), '-m', `work on ${side}`);
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-ff', '-m', `merge ${side}`, side);
  return git('rev-parse', 'HEAD');
}

// A captured process.stderr for the in-process refusals.
async function withStderr(fn) {
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = (s) => { lines.push(String(s)); return true; };
  try { return { value: await fn(), stderr: lines.join('') }; } finally { process.stderr.write = write; }
}

function greenRepo(opts) {
  const repo = tmpGitRepo();
  const git = gitIn(repo);
  const w = project(repo, opts);
  git('add', '-A'); git('commit', '-q', '-m', 'c1');
  return { repo, git, w };
}

test('--merge runs only the tests of the files the merge brought in', async () => {
  const { repo, git, w } = greenRepo();
  const r = runner(repo);
  assert.equal(await r.run(), 0);
  const h0 = git('rev-parse', 'HEAD');
  assert.deepEqual(readMarker(repo), { fullSha: h0, targetedSince: 0, command: 'node --test' });
  const before = markerText(repo);
  const sha = mergeIn(repo, () => w('src/b.js', 'export const b = 1; // side\n'));
  assert.equal(await r.run(sha), 0);
  assert.match(r.logs.at(-1), /^merge [0-9a-f]{7}: targeted: 1 related test file\(s\)$/);
  assert.equal(r.logs.at(-1).slice(6, 13), sha.slice(0, 7));
  assert.equal(markerText(repo), before, 'the marker is byte-identical');
});

// v0.13.4: slices are merged beside turbo's and GSD's own planning files that could not be committed (lib/build-queue.mjs mergeSlice, leave)
test('--merge beside planning files that could not be committed runs only what the merge reaches; so does the retest of a build. Any other change in the checkout runs everything', async () => {
  const { repo, git, w } = greenRepo();
  const FILES = ['.planning/ROADMAP.md', '.planning/STATE.md', '.planning/state.json', '.planning/phases/05-demo/05-01-PLAN.md'];
  for (const f of FILES) w(f, '{}\n');
  git('add', '-A'); git('commit', '-q', '-m', 'planning');
  const r = runner(repo);
  assert.equal(await r.run(), 0);
  const from = git('rev-parse', 'HEAD');
  const sha = mergeIn(repo, () => w('src/b.js', 'export const b = 1; // side\n'));
  for (const f of FILES) w(f, '{"n":1}\n');
  assert.equal(await r.run(sha), 0);
  assert.match(r.logs.at(-1), /^merge [0-9a-f]{7}: targeted: 1 related test file\(s\)$/);
  const retest = runner(repo, { TURBO_PHASE_BASE: from });
  assert.equal(await retest.run(), 0);
  assert.match(retest.logs.at(-1), /^targeted: 1 related test file\(s\)$/);
  // a run by hand, a staged planning file, a change of somebody else's
  const hand = runner(repo);
  assert.equal(await hand.run(), 0);
  assert.equal(hand.logs.at(-1), 'full: uncommitted changes in tracked files');
  git('add', '.planning/STATE.md');
  assert.equal(await r.run(sha), 0);
  assert.match(r.logs.at(-1), /: full: uncommitted changes in tracked files$/);
  git('reset', '-q', '--', '.planning/STATE.md');
  w('src/a.js', 'export const a = 1; // mine\n');
  assert.equal(await r.run(sha), 0);
  assert.match(r.logs.at(-1), /: full: uncommitted changes in tracked files$/);
});

test('--merge runs never count and never clear the count', async () => {
  const { repo, git, w } = greenRepo({ maxTargeted: 1 });
  const r = runner(repo);
  assert.equal(await r.run(), 0);
  w('src/a.js', 'export const a = 1; // plain\n');
  git('commit', '-qam', 'plain change');
  assert.equal(await r.run(), 0);
  assert.match(r.logs.at(-1), /^targeted: /);
  assert.equal(readMarker(repo).targetedSince, 1);
  for (let i = 0; i < 4; i++) {
    const sha = mergeIn(repo, () => w('src/b.js', `export const b = 1; // merge ${i}\n`));
    assert.equal(await r.run(sha), 0);
    assert.match(r.logs.at(-1), /^merge [0-9a-f]{7}: targeted: /);
    assert.equal(readMarker(repo).targetedSince, 1, `merge ${i} leaves the count`);
  }
  assert.equal(await r.run(), 0);
  assert.equal(r.logs.at(-1), 'full: 1 targeted run(s) since the last full run (max_targeted 1)');
});

test('--merge: its own full rules hold', async () => {
  const { repo, git, w } = greenRepo();
  const r = runner(repo);
  assert.equal(await r.run(), 0);
  const sha = mergeIn(repo, () => w('package.json', JSON.stringify({ name: 't', description: 'd', type: 'module', scripts: { test: 'node --test' } })));
  assert.equal(await r.run(sha), 0);
  assert.match(r.logs.at(-1), /^merge [0-9a-f]{7}: full: dependency or config file changed/);
  assert.deepEqual(readMarker(repo), { fullSha: git('rev-parse', 'HEAD'), targetedSince: 0, command: 'node --test' });

  const forced = runner(repo, { TURBO_FULL: '1' });
  assert.equal(await forced.run(sha), 0);
  assert.equal(forced.logs.at(-1), `merge ${sha.slice(0, 7)}: full: TURBO_FULL=1`);

  const fresh = greenRepo();
  const m = mergeIn(fresh.repo, () => fresh.w('src/b.js', 'export const b = 1; // x\n'));
  const f = runner(fresh.repo);
  assert.equal(await f.run(m), 0);
  assert.equal(f.logs.at(-1), `merge ${m.slice(0, 7)}: full: no previous full green run`);
  assert.equal(readMarker(fresh.repo).fullSha, m, 'a full merge run records its full green run');
});

test('--merge: the phase-end rule does not apply to a merge', async () => {
  const { repo, git, w } = greenRepo();
  w('.planning/turbo/.gitignore', 'run/\nlogs/\nlocks/\n');
  w('.planning/phases/03-alpha/03-01-PLAN.md', 'plan\n');
  w('.planning/phases/03-alpha/03-01-SUMMARY.md', 'summary\n');
  git('add', '-A'); git('commit', '-q', '-m', 'phase 3 executed');
  writeJsonAtomic(path.join(repo, '.planning', 'turbo', 'run', 'supervisor.json'), { lane: { phase: '3' } });
  assert.deepEqual(phaseEndState(repo), { phase: '3' });
  const r = runner(repo);
  assert.equal(await r.run(), 0); // the first full green run
  const before = markerText(repo);
  const sha = mergeIn(repo, () => w('src/b.js', 'export const b = 1; // late\n'));
  assert.equal(await r.run(sha), 0);
  assert.match(r.logs.at(-1), /^merge [0-9a-f]{7}: targeted: /);
  assert.equal(markerText(repo), before);
  assert.equal(await r.run(), 0);
  assert.equal(r.logs.at(-1), 'full: phase 3 end: every plan has a summary');
});

test('--merge: a merge that changed no files', async () => {
  const { repo } = greenRepo();
  const r = runner(repo);
  assert.equal(await r.run(), 0);
  const before = markerText(repo);
  const sha = mergeIn(repo, () => {}, { allowEmpty: true });
  assert.equal(await r.run(sha), 0);
  assert.equal(r.logs.at(-1), `merge ${sha.slice(0, 7)}: skip: the merge changed no files`);
  assert.equal(markerText(repo), before);
});

test('#53 --merge: a package script with no package.json ever committed has nothing to run; one that is gone, or a full run, is red', async () => {
  const repo = tmpGitRepo();
  const git = gitIn(repo);
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), s); };
  const commit = (m) => { git('add', '-A'); git('commit', '-q', '-m', m); };
  const main = git('rev-parse', '--abbrev-ref', 'HEAD');
  w('.planning/turbo/config.json', JSON.stringify({ test: { full: 'npm test' } }));
  commit('c1');
  const merge = (name, change) => {
    git('checkout', '-q', '-b', name);
    change();
    commit(name);
    git('checkout', '-q', main);
    git('merge', '-q', '--no-ff', '-m', name, name);
    return git('rev-parse', 'HEAD');
  };
  const run = async (o = {}, env = {}) => {
    const logs = [];
    const code = await runTestChanged({ root: repo, env, stdio: 'ignore', log: (l) => logs.push(l), ...o });
    return { code, text: logs.join('\n') };
  };
  const spike = await run({ merge: merge('spike', () => w('docs/spike.md', 'x\n')) });
  assert.equal(spike.code, 0, spike.text);
  assert.match(spike.text, /skip: no package\.json yet: `npm test` has nothing to run/);
  assert.equal(markerText(repo), null, 'nothing ran, so nothing is recorded as green');
  assert.notEqual((await run({}, { TURBO_FULL: '1' })).code, 0, 'the full run still says that the manifest is missing');

  const made = await run({ merge: merge('manifest', () => w('package.json', JSON.stringify({ name: 't', scripts: { test: 'node -e 0' } }))) });
  assert.equal(made.code, 0, made.text);
  assert.doesNotMatch(made.text, /no package\.json yet/);
  const gone = await run({ merge: merge('gone', () => fs.rmSync(path.join(repo, 'package.json'))) });
  assert.notEqual(gone.code, 0, gone.text);
});

// the independent read of 0.13.1: `npm --prefix backend test` reads backend/package.json, and turbo looked for one in the
// root, found none, and counted the merge green with no test run
test('#53 --merge: only a plain package script is skipped with no package.json; one pointed at another directory, or with shell syntax, runs', async () => {
  const repo = tmpGitRepo();
  const git = gitIn(repo);
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), s); };
  const commit = (m) => { git('add', '-A'); git('commit', '-q', '-m', m); };
  const main = git('rev-parse', '--abbrev-ref', 'HEAD');
  // the manifest is the backend's, and its test is red
  w('backend/package.json', JSON.stringify({ name: 'b', scripts: { test: 'node -e "process.exit(1)"' } }));
  commit('c1');
  git('checkout', '-q', '-b', 'slice');
  w('backend/a.js', 'module.exports = 1;\n');
  commit('slice');
  git('checkout', '-q', main);
  git('merge', '-q', '--no-ff', '-m', 'slice', 'slice');
  const sha = git('rev-parse', 'HEAD');
  const run = async (full) => {
    w('.planning/turbo/config.json', JSON.stringify({ test: { full } }));
    const logs = [];
    const code = await runTestChanged({ root: repo, env: {}, stdio: 'ignore', log: (l) => logs.push(l), merge: sha });
    return { code, text: logs.join('\n') };
  };
  for (const full of ['npm --prefix backend test', 'npm test --prefix backend', 'cd backend && npm test', 'pnpm -C backend test', 'yarn --cwd backend test', 'bun test', 'npm test && echo done']) {
    const r = await run(full);
    assert.notEqual(r.code, 0, `${full}: ${r.text}`);
    assert.doesNotMatch(r.text, /nothing to run/, full);
  }
  for (const full of ['npm test', ' npm run test:unit ', 'pnpm test', 'yarn run test']) {
    const r = await run(full);
    assert.equal(r.code, 0, `${full}: ${r.text}`);
    assert.ok(r.text.includes(`skip: no package.json yet: \`${full.trim()}\` has nothing to run`), r.text);
  }
});

// H6-3 of the hunt of 2026-12-24: the marker was written from a record the skipped directory did not have: the green merge
// ended as a crash, and no later one could get past it
test('#53 --merge with a list in test.full: one directory green, another with no package.json yet: green, and the marker holds the first alone', async () => {
  const repo = tmpGitRepo();
  const git = gitIn(repo);
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), s); };
  w('.planning/turbo/config.json', JSON.stringify({ test: { full: [{ dir: 'backend', command: 'npm test' }, { dir: 'web', command: 'npm test' }] } }));
  w('backend/package.json', JSON.stringify({ name: 'b', scripts: { test: 'node -e 0' } }));
  w('web/readme.md', 'later\n');
  git('add', '-A'); git('commit', '-q', '-m', 'c1');
  const logs = [];
  const run = (merge) => runTestChanged({ root: repo, env: {}, stdio: 'ignore', log: (l) => logs.push(l), merge });
  const sha = mergeIn(repo, () => w('backend/a.js', 'module.exports = 1;\n'));
  assert.equal(await run(sha), 0, logs.join('\n'));
  assert.match(logs.join('\n'), /web: skip: no web\/package\.json yet: `npm test` has nothing to run/);
  assert.deepEqual(readMarker(repo), { entries: { backend: { fullSha: git('rev-parse', 'HEAD'), targetedSince: 0, command: 'npm test' } } });
  // the next one, with that marker
  assert.equal(await run(mergeIn(repo, () => w('web/index.html', '<p>\n'))), 0, logs.join('\n'));
});

// H6-4 of the hunt of 2026-12-24: a new app from a template with no test script, or `npm init -y`: every merge was red as a
// whole, and that red held the slice which adds the script
test('--merge: a package.json with no such script yet, or npm\'s stub, has nothing to run; a script taken away, a bin, or a full run, is red', async () => {
  const STUB = 'echo "Error: no test specified" && exit 1';
  const rig = (scripts, full = 'npm test') => {
    const repo = tmpGitRepo();
    const git = gitIn(repo);
    const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), s); };
    const pkg = (x) => w('package.json', JSON.stringify({ name: 't', scripts: x }));
    w('.planning/turbo/config.json', JSON.stringify({ test: { full } }));
    if (scripts) pkg(scripts);
    git('add', '-A'); git('commit', '-q', '-m', 'c1');
    const run = async (change, env = {}) => {
      const logs = [];
      const merge = change ? mergeIn(repo, () => change({ w, pkg })) : null;
      const code = await runTestChanged({ root: repo, env, stdio: 'ignore', log: (l) => logs.push(l), merge });
      return { code, text: logs.join('\n') };
    };
    return run;
  };
  const code = ({ w }) => w('src/a.js', 'module.exports = 1;\n');
  const nothing = async (run, change, script = 'test') => {
    const r = await run(change);
    assert.equal(r.code, 0, r.text);
    assert.ok(r.text.includes(`skip: package.json has no ${script} script yet: `), r.text);
  };
  const vite = rig({ dev: 'vite' });
  await nothing(vite, code);
  assert.notEqual((await vite(null, { TURBO_FULL: '1' })).code, 0, 'the full run says that the script is missing');
  // the slice that adds it is tested by it; taking it away again is red
  assert.equal((await vite(({ pkg }) => pkg({ test: 'node -e 0' }))).code, 0);
  const gone = await vite(({ pkg }) => pkg({ dev: 'vite' }));
  assert.notEqual(gone.code, 0, gone.text);
  await nothing(rig({ test: STUB }), code);
  await nothing(rig(null), ({ pkg }) => pkg({ test: STUB }));
  await nothing(rig({ dev: 'vite' }, 'npm run test:unit'), code, 'test:unit');
  // a word that need not be a script: npm's own command, and what yarn finds among the installed programs
  for (const full of ['npm ci', 'yarn jest', 'yarn run jest']) assert.doesNotMatch((await rig({ dev: 'vite' }, full)(code)).text, /has nothing to run/, full);
});

test('--merge refuses what is no merge on this branch', async () => {
  const { repo, git, w } = greenRepo();
  const r = runner(repo);
  assert.equal(await r.run(), 0);
  const plain = git('rev-parse', 'HEAD');
  // a merge kept on another branch only
  const elsewhere = mergeIn(repo, () => w('src/b.js', 'export const b = 1; // other\n'));
  git('branch', 'other', elsewhere);
  git('reset', '-q', '--hard', plain);
  const before = markerText(repo);
  for (const arg of [plain, 'f'.repeat(40), 'no-such-ref', elsewhere, '--help']) {
    const n = r.logs.length;
    const { value, stderr } = await withStderr(() => r.run(arg));
    assert.equal(value, 2, arg);
    assert.equal(stderr, `[turbo-test] --merge needs a merge commit on this branch: ${arg}\n`);
    assert.equal(r.logs.length, n, 'nothing planned or run');
  }
  assert.equal(markerText(repo), before);
});

test('CLI: turbo-run test-changed --merge <sha>', async () => {
  const { repo, w } = greenRepo();
  assert.equal(await runner(repo).run(), 0);
  const sha = mergeIn(repo, () => w('src/b.js', 'export const b = 1; // cli\n'));
  const cli = (...a) => spawnSync(process.execPath, [CLI, ...a], { cwd: repo, env: ISOLATED, encoding: 'utf8', windowsHide: true });
  const ok = cli('test-changed', '--merge', sha);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /\[turbo-test\] merge [0-9a-f]{7}: targeted: 1 related test file\(s\)/);
  for (const args of [['test-changed', '--merge'], ['test-changed', '--merge', '--project', repo]]) {
    const bad = cli(...args);
    assert.equal(bad.status, 2, args.join(' '));
    assert.match(bad.stderr, /^usage: turbo-run test-changed \[--merge <sha>\]/);
  }
  const notMerge = cli('test-changed', '--merge', `${sha}^1`);
  assert.equal(notMerge.status, 2);
  assert.match(notMerge.stderr, /--merge needs a merge commit on this branch/);
});

// a test that compares the tree with a list: it names no source, so no change of one selects it (nor its directory: since
// v0.13.2 a test that lists one by a path turbo can read runs for every file in it)
const LISTED = `import { test } from 'node:test';\nimport assert from 'node:assert';\nimport fs from 'node:fs';\nconst SRC = new URL(['..', 'sr' + 'c', ''].join('/'), import.meta.url);\ntest('listed', () => assert.deepEqual(fs.readdirSync(SRC).sort(), JSON.parse(fs.readFileSync(new URL('./list.json', import.meta.url), 'utf8'))));\n`;
const LISTS = [{ tests: ['test/tree.test.js'], files: ['test/list.json'] }];

test('test.lists: a targeted run holds the tests of every list as well; without the setting the same merge passes them by', async () => {
  for (const lists of [undefined, LISTS]) {
    const { repo, git, w } = greenRepo({ lists });
    w('test/tree.test.js', LISTED);
    w('test/list.json', '["a.js","b.js"]\n');
    git('add', '-A'); git('commit', '-q', '-m', 'a list');
    const r = runner(repo);
    assert.equal(await r.run(), 0);
    // a source of its own and its test: nothing in them leads to the list's test
    const sha = mergeIn(repo, () => { w('src/new.js', 'export const fresh = 1;\n'); w('test/new.test.js', TEST_OF('fresh').replace('fresh.js', 'new.js')); });
    assert.equal(await r.run(sha), lists ? 1 : 0, r.logs.join('\n'));
    assert.match(r.logs.at(-1), lists ? /targeted: 2 related test file\(s\), 1 of them of test\.lists$/ : /targeted: 1 related test file\(s\)$/);
    // a change of a document alone runs the lists' tests too, and nothing without the setting
    w('docs/note.md', '# note\n');
    w('test/list.json', '["a.js","b.js","new.js"]\n');
    git('add', '-A'); git('commit', '-q', '-m', 'listed');
    const doc = mergeIn(repo, () => w('docs/note.md', '# note 2\n'));
    assert.equal(await r.run(doc), 0);
    assert.match(r.logs.at(-1), lists ? /targeted: 1 related test file\(s\), 1 of them/ : /targeted: no test mentions the changed docs$/);
    // nothing changed: nothing runs
    assert.equal(await r.run(mergeIn(repo, () => {}, { allowEmpty: true })), 0);
    assert.match(r.logs.at(-1), /skip: the merge changed no files$/);
  }
});

test('test.lists: with several entries, an entry none of whose files changed runs its list tests alone, not counted; a list test git does not track is told', async () => {
  const full = [{ dir: '', command: 'npm test' }, { dir: 'web', command: 'npm test' }];
  const lists = [{ tests: ['test/tree.test.js', 'test/gone.test.js'], files: ['test/list.json'] }];
  const { repo, git, w } = greenRepo();
  w('web/package.json', JSON.stringify({ name: 'web', type: 'module', scripts: { test: 'node --test' } }));
  w('web/src/c.js', 'export const c = 1;\n');
  w('web/test/c.test.js', TEST_OF('c'));
  w('test/tree.test.js', LISTED.replace("'..', ", "'..', 'we' + 'b', "));
  w('test/list.json', '["c.js"]\n');
  w('package.json', JSON.stringify({ name: 't', type: 'module', scripts: { test: 'node --test test/*.test.js' } }));
  w('.planning/turbo/config.json', JSON.stringify({ test: { full, lists } }));
  git('add', '-A'); git('commit', '-q', '-m', 'web');
  const r = runner(repo);
  assert.equal(await r.run(), 0, r.logs.join('\n'));
  w('web/src/c.js', 'export const c = 1; // again\n');
  git('commit', '-qam', 'web change');
  r.logs.length = 0;
  assert.equal(await r.run(), 0, r.logs.join('\n'));
  assert.deepEqual(r.logs, ['warn: test.lists names test/gone.test.js, which git does not track: not run', '(root): targeted: 1 test file(s) of test.lists', 'web: targeted: 1 related test file(s)']);
  const m = readMarker(repo);
  assert.deepEqual([m.targetedSince, m.entries.web.targetedSince], [0, 1]);
  // the root's test catches a file only web gained
  const sha = mergeIn(repo, () => { w('web/src/d.js', 'export const d = 1;\n'); w('web/test/d.test.js', TEST_OF('d')); });
  assert.equal(await r.run(sha), 1);
});

test('--merge: a dependency that is a folder of the project counts as one, though its package has another name', async () => {
  const { repo, git, w } = greenRepo();
  const pkg = (name, more) => JSON.stringify({ name, type: 'module', scripts: { test: 'node --test' }, ...more });
  w('web/package.json', pkg('web', { dependencies: { '@app/shared': 'link:../shared', 'left-pad': '^1.0.0' } }));
  w('web/src/use.js', "export const use = 1;\nexport const load = () => import('@app/shared');\nexport const pad = () => import('left-pad');\n");
  w('web/test/use.test.js', TEST_OF('use'));
  w('shared/package.json', pkg('shared-code'));
  w('shared/index.js', 'export const s = 1;\n');
  w('shared/left-pad.js', 'export const p = 1;\n');
  w('shared/test/s.test.js', TEST_OF('s').replace('../src/s.js', '../index.js'));
  w('shared/test/p.test.js', TEST_OF('p').replace('../src/p.js', '../left-pad.js'));
  w('.planning/turbo/config.json', JSON.stringify({ test: { full: ['web', 'shared'].map((dir) => ({ dir, command: 'npm test' })) } }));
  git('add', '-A'); git('commit', '-q', '-m', 'two packages');
  const r = runner(repo);
  assert.equal(await r.run(), 0, r.logs.join('\n'));
  assert.equal(await r.run(mergeIn(repo, () => w('shared/index.js', 'export const s = 1; // again\n'))), 0);
  assert.match(r.logs.at(-2), /web: targeted: 1 related test file\(s\)$/, 'nothing of web ran, though it imports the file');
  assert.equal(await r.run(mergeIn(repo, () => w('shared/left-pad.js', 'export const p = 1; // again\n'))), 0);
  assert.match(r.logs.at(-2), /web: skip: no changes that concern this entry/, 'a package from outside is none of the project\'s files');
});

test('--merge: a test that lists a directory runs for a file the merge brought into it, without test.lists', async () => {
  const { repo, git, w } = greenRepo();
  w('test/tree.test.js', LISTED.replace(/const SRC.*;\n/, '').replace('SRC', "new URL('../src/', import.meta.url)"));
  w('test/list.json', '["a.js","b.js"]\n');
  git('add', '-A'); git('commit', '-q', '-m', 'a list');
  const r = runner(repo);
  assert.equal(await r.run(), 0);
  const sha = mergeIn(repo, () => { w('src/new.js', 'export const fresh = 1;\n'); w('test/new.test.js', TEST_OF('fresh').replace('fresh.js', 'new.js')); });
  assert.equal(await r.run(sha), 1, 'green until v0.13.2: only test/new.test.js ran');
  assert.match(r.logs.at(-1), /targeted: 2 related test file\(s\)$/);
});

// RR-5 of the read of 0.13.1: scripts test:unit and test:e2e but no `test`, or a Python project with test.full left at its
// default: every merge of a phase was green with no test run, and the first word of it was the phase's red full run
test('--merge: tests that exist and no script to run them is no «nothing to run»; nor is a manifest npm or pnpm finds elsewhere', async () => {
  const code = async (files, { full = 'npm test', change = 'src/b.js', phase = null } = {}) => {
    const repo = tmpGitRepo();
    const git = gitIn(repo);
    const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), s); };
    w('.planning/turbo/config.json', JSON.stringify({ test: { full } }));
    for (const [f, s] of Object.entries(files)) w(f, s);
    git('add', '-A'); git('commit', '-q', '-m', 'c1');
    const env = phase ? { TURBO_PHASE_BASE: phase(git, () => mergeIn(repo, () => w('test/first.test.js', RED))) } : {};
    const logs = [];
    const r = await runTestChanged({ root: repo, env, stdio: 'ignore', log: (l) => logs.push(l), merge: mergeIn(repo, () => w(change, 'x\n')) });
    return { r, text: logs.join('\n') };
  };
  const RED = 'throw new Error("red");\n';
  for (const files of [{ 'package.json': JSON.stringify({ scripts: { 'test:unit': 'node --test' } }), 'src/a.test.js': RED }, { 'tests/test_a.py': 'def test_a():\n    assert False\n' }]) {
    const { r, text } = await code(files);
    assert.notEqual(r, 0, text);
    assert.doesNotMatch(text, /has nothing to run/);
  }
  // tests an earlier merge of the same phase brought are not the project's own: they wait for the slice that makes the script.
  // Told no base, or one that is no commit before the merge, turbo goes by the merge's first parent
  const since = (git, first) => { const base = git('rev-parse', 'HEAD'); first(); return base; };
  const own = await code({ 'readme.md': 'x\n' }, { phase: since });
  assert.deepEqual([own.r, /skip: no package\.json yet/.test(own.text)], [0, true], own.text);
  const had = await code({ 'src/a.test.js': RED }, { phase: since });
  assert.notEqual(had.r, 0, had.text);
  for (const phase of [(git, first) => first(), () => 'f'.repeat(40)]) assert.notEqual((await code({ 'src/a.test.js': RED }, { phase })).r, 0);
  // an entry of a folder with no manifest runs the script of the folder above it
  const up = await code({ 'package.json': JSON.stringify({ scripts: { test: 'node -e "process.exit(1)"' } }), 'api/readme.md': 'x\n' }, { full: [{ dir: 'api', command: 'npm test' }], change: 'api/a.js' });
  assert.equal(up.r, 1, up.text);
  // no test yet, or only a fixture's: nothing to run, as before
  const none = await code({ 'package.json': JSON.stringify({ scripts: { dev: 'vite' } }), 'test/fixtures/demo/a.test.js': RED });
  assert.equal(none.r, 0, none.text);
  assert.match(none.text, /skip: package\.json has no test script yet: `npm test` has nothing to run/);
});
