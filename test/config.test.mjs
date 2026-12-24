import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpDir, tmpGitRepo } from './helpers/tmp.mjs';
import { DEFAULTS, GATE_NAMES, LANE_MODES, loadConfig, initConfig, deepMerge, fullEntries, laneGates, lanesSettings, maxPrep, mergeRounds, planDraftsSettings, pushSettings, allowNames, EFFORTS, BUILD_ROLES, EFFORT_BEFORE, leanSettings, prepSettings, laneEffort, buildSettings, laneEnv, lanePreflight, testLists } from '../lib/config.mjs';
import { findProjectRoot, turboDir, claudeHome } from '../lib/paths.mjs';
import { writeJsonAtomic, readJson } from '../lib/fsx.mjs';

test('deepMerge merges nested objects and replaces arrays', () => {
  assert.deepEqual(deepMerge({ a: { b: 1, c: 2 }, l: [1] }, { a: { c: 3 }, l: [2] }), { a: { b: 1, c: 3 }, l: [2] });
});

test('loadConfig returns defaults when no file exists', () => {
  const root = tmpDir('cfg');
  fs.mkdirSync(path.join(root, '.planning'));
  assert.deepEqual(loadConfig(root), DEFAULTS);
});

test('initConfig writes config + .gitignore once and is idempotent', () => {
  const root = tmpDir('cfg');
  fs.mkdirSync(path.join(root, '.planning'));
  const first = initConfig(root, { lang: 'ru' });
  assert.equal(first.created, true);
  assert.equal(loadConfig(root).lang, 'ru');
  const ignore = fs.readFileSync(path.join(turboDir(root), '.gitignore'), 'utf8');
  assert.match(ignore, /^run\/$/m);
  assert.match(ignore, /^logs\/$/m);
  assert.match(ignore, /^locks\/$/m);
  const second = initConfig(root, { lang: 'en' });
  assert.equal(second.created, false);
  assert.equal(loadConfig(root).lang, 'ru');
});

test('findProjectRoot walks up to the directory containing .planning', () => {
  const root = tmpDir('root');
  fs.mkdirSync(path.join(root, '.planning'));
  fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true });
  assert.equal(findProjectRoot(path.join(root, 'a', 'b')), root);
});

test('claudeHome honours CLAUDE_CONFIG_DIR', () => {
  assert.equal(claudeHome({ CLAUDE_CONFIG_DIR: '/x/y' }), path.resolve('/x/y'));
});

test('writeJsonAtomic + readJson round-trip; readJson falls back on missing/corrupt', () => {
  const dir = tmpDir('fsx');
  const f = path.join(dir, 'sub', 'a.json');
  writeJsonAtomic(f, { ok: 1 });
  assert.deepEqual(readJson(f), { ok: 1 });
  fs.writeFileSync(f, '{bad');
  assert.equal(readJson(f, 'fb'), 'fb');
  assert.equal(readJson(path.join(dir, 'none.json'), null), null);
});

const writeConfig = (root, text) => {
  fs.mkdirSync(turboDir(root), { recursive: true });
  const file = path.join(turboDir(root), 'config.json');
  fs.writeFileSync(file, text);
  return file;
};

test('loadConfig throws naming the file on corrupt JSON', () => {
  const root = tmpDir('cfg');
  const file = writeConfig(root, '{bad');
  assert.throws(() => loadConfig(root), (err) => err.message.includes(file));
});

test('loadConfig throws when the top-level value is not a plain object', () => {
  const root = tmpDir('cfg');
  const file = writeConfig(root, '["x"]');
  assert.throws(() => loadConfig(root), (err) => err.message.includes(file));
});

test('loadConfig throws on a read error other than a missing file', () => {
  const root = tmpDir('cfg');
  const file = path.join(turboDir(root), 'config.json');
  fs.mkdirSync(file, { recursive: true });
  assert.throws(() => loadConfig(root), (err) => err.message.includes(file));
});

test('loadConfig merges a partial nested config with defaults', () => {
  const root = tmpDir('cfg');
  writeConfig(root, '{"notify":{"telegram":true}}');
  assert.deepEqual(loadConfig(root).notify, { desktop: true, telegram: true });
});

test('loadConfig accepts a UTF-8 byte order mark (PowerShell 5.1 Set-Content -Encoding UTF8)', () => {
  const root = tmpDir('cfg');
  const file = writeConfig(root, '\uFEFF{"poll_seconds": 30}');
  assert.equal(loadConfig(root).poll_seconds, 30);
  // init merges test.full into the file through readJson: a BOM must not turn it into {}
  assert.deepEqual(readJson(file, {}), { poll_seconds: 30 });
});

test('tmpGitRepo ignores the global git config (hooks, autocrlf)', (t) => {
  const dir = tmpDir('gitglobal');
  const hooks = path.join(dir, 'hooks');
  fs.mkdirSync(hooks);
  fs.writeFileSync(path.join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const cfg = path.join(dir, 'gitconfig');
  fs.writeFileSync(cfg, `[core]\n\thooksPath = ${hooks.replace(/\\/g, '/')}\n\tautocrlf = true\n`);
  const prev = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = cfg;
  t.after(() => { if (prev === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = prev; });
  const repo = tmpGitRepo(); // the global pre-commit hook would fail its commit
  const get = (key) => execFileSync('git', ['config', key], { cwd: repo, encoding: 'utf8' }).trim();
  assert.equal(get('core.autocrlf'), 'false');
  assert.notEqual(path.resolve(repo, get('core.hooksPath')), path.resolve(hooks));
});

test('a test run started by git (GIT_DIR and GIT_WORK_TREE inherited) never acts on the caller\'s repository', () => {
  const host = tmpGitRepo();
  const state = () => [execFileSync('git', ['rev-parse', 'HEAD'], { cwd: host, encoding: 'utf8' }), fs.readFileSync(path.join(host, '.git', 'config'), 'utf8')];
  const before = state();
  const helper = new URL('./helpers/tmp.mjs', import.meta.url).href;
  const code = `import { tmpGitRepo } from ${JSON.stringify(helper)}; process.stdout.write(tmpGitRepo());`;
  const env = { ...process.env, GIT_DIR: path.join(host, '.git'), GIT_WORK_TREE: host };
  const made = execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env, windowsHide: true });
  assert.notEqual(path.resolve(made), path.resolve(host));
  assert.ok(fs.existsSync(path.join(made, '.git', 'config')));
  assert.deepEqual(state(), before);
});

test('writeJsonAtomic throws and leaves no tmp file when the rename fails', () => {
  const dir = tmpDir('fsx');
  const target = path.join(dir, 'occupied');
  fs.mkdirSync(target);
  assert.throws(() => writeJsonAtomic(target, { a: 1 }));
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.tmp-')), []);
});

// --- test.full as a list of packages ------------------------------------------------------------

function entriesRoot() {
  const root = tmpDir('cfg');
  fs.mkdirSync(path.join(root, '.planning'));
  for (const d of ['server', 'app/web']) fs.mkdirSync(path.join(root, d), { recursive: true });
  fs.writeFileSync(path.join(root, 'notes.txt'), 'a file, not a directory\n');
  return root;
}

test('fullEntries: a string is the root command; a list holds root strings and { dir, command } entries', () => {
  const root = entriesRoot();
  assert.deepEqual(fullEntries('npm test', root), [{ dir: '', command: 'npm test' }]);
  assert.deepEqual(fullEntries('  make check ', root), [{ dir: '', command: 'make check' }]);
  assert.deepEqual(fullEntries('', root), [{ dir: '', command: '' }], 'an empty string stays an error of the full run, as before');
  assert.deepEqual(fullEntries(undefined, root), [{ dir: '', command: '' }]);
  assert.deepEqual(fullEntries(['npm test', { dir: 'server', command: 'npm test' }, { dir: './app/web/', command: ' pnpm test ' }], root), [
    { dir: '', command: 'npm test' }, { dir: 'server', command: 'npm test' }, { dir: 'app/web', command: 'pnpm test' },
  ]);
  assert.deepEqual(fullEntries([{ dir: '.', command: 'npm test' }, { dir: 'server', command: 'npm test' }], root).map((e) => e.dir), ['', 'server']);
  assert.deepEqual(fullEntries([{ dir: 'server', command: 'npm test' }], root), [{ dir: 'server', command: 'npm test' }], 'no root entry is allowed');
});

// H6-13: { "dir": "Server" } for the folder server: accepted, and no changed file ever belonged to it
test('fullEntries: a directory in another letter case is the one on the disk', (t) => {
  const root = tmpDir('case');
  fs.mkdirSync(path.join(root, 'server', 'Api'), { recursive: true });
  if (!fs.existsSync(path.join(root, 'SERVER'))) { t.skip('a case-sensitive file system'); return; }
  assert.deepEqual(fullEntries([{ dir: 'Server/api', command: 'npm test' }], root), [{ dir: 'server/Api', command: 'npm test' }]);
});

test('fullEntries: an invalid list is a config error naming the file and the entry, never a fallback', () => {
  const root = entriesRoot();
  const file = path.join(turboDir(root), 'config.json');
  const cases = [
    [42, /test\.full must be a command string or a list/],
    [{ dir: 'server', command: 'npm test' }, /test\.full must be a command string or a list/],
    [[], /test\.full is an empty list/],
    [[7], /test\.full\[0\] must be a command string or/],
    [['npm test', { dir: 'server' }], /test\.full\[1\]\.command must be a string/],
    [[{ command: 'npm test' }], /test\.full\[0\]\.dir must be a string/],
    [[{ dir: 'server', command: '  ' }], /test\.full\[0\] has an empty command/],
    [['  '], /test\.full\[0\] has an empty command/],
    [[{ dir: 'server', command: 'npm test', cwd: 'x' }], /test\.full\[0\] has an unknown key "cwd"/],
    [[{ dir: '/srv', command: 'npm test' }], /test\.full\[0\]\.dir "\/srv" must be relative to the project root/],
    [[{ dir: 'C:/srv', command: 'npm test' }], /must be relative to the project root/],
    [[{ dir: '../server', command: 'npm test' }], /test\.full\[0\]\.dir "\.\.\/server" must stay inside the project root \(no "\.\."\)/],
    [[{ dir: 'server/../app', command: 'npm test' }], /must stay inside the project root/],
    [[{ dir: 'app\\web', command: 'npm test' }], /test\.full\[0\]\.dir "app\\web" must use forward slashes/],
    [[{ dir: 'missing', command: 'npm test' }], /test\.full\[0\]\.dir "missing" is not a directory in the project/],
    [[{ dir: 'notes.txt', command: 'npm test' }], /is not a directory in the project/],
    [['npm test', { dir: 'server', command: 'a' }, { dir: './server/', command: 'b' }], /test\.full\[2\]\.dir "server" is listed twice/],
    [['npm test', 'npm run lint'], /test\.full\[1\] runs at the project root, which is listed twice/],
    [['npm test', { dir: '.', command: 'b' }], /test\.full\[1\] runs at the project root, which is listed twice/],
  ];
  for (const [full, re] of cases) {
    assert.throws(() => fullEntries(full, root), (err) => {
      assert.match(err.message, /^invalid turbo config /, JSON.stringify(full));
      assert.ok(err.message.includes(file), err.message);
      assert.match(err.message, re, JSON.stringify(full));
      return true;
    }, JSON.stringify(full));
  }
});

test('fullEntries review 4/6: a dir that leads outside through a link, or names a listed directory again, is a config error', (t) => {
  const root = entriesRoot();
  const outside = tmpDir('outside');
  try {
    fs.symlinkSync(outside, path.join(root, 'linked'), 'junction');
    fs.symlinkSync(path.join(root, 'server'), path.join(root, 'alias'), 'junction');
  } catch (err) {
    t.skip(`cannot create a directory link here (${err.code})`);
    return;
  }
  assert.throws(() => fullEntries(['npm test', { dir: 'linked', command: 'npm test' }], root), /test\.full\[1\]\.dir "linked" leads outside the project root \(through a link\)/);
  assert.throws(() => fullEntries(['npm test', { dir: 'server', command: 'a' }, { dir: 'alias', command: 'b' }], root), /test\.full\[2\]\.dir "alias" is listed twice \(as test\.full\[1\]\)/);
  // a case-insensitive file system (Windows, macOS): another spelling is the same directory
  const other = [{ dir: 'server', command: 'a' }, { dir: 'SERVER', command: 'b' }];
  const insensitive = fs.existsSync(path.join(root, 'SERVER'));
  assert.throws(() => fullEntries(other, root), insensitive ? /test\.full\[1\]\.dir "SERVER" is listed twice \(as test\.full\[0\]\)/ : /test\.full\[1\]\.dir "SERVER" is not a directory in the project/);
});

test('pushSettings: off by default; every key validated; a bad value is a one-line config error (S2)', () => {
  assert.deepEqual(pushSettings(), { mode: 'off', remote: 'origin', ci: 'github', ci_timeout_minutes: 30, ci_fix_rounds: 2 });
  assert.deepEqual(DEFAULTS.push, pushSettings());
  const all = { mode: 'after-wave', remote: 'up-stream_2', ci: 'none', ci_timeout_minutes: 5, ci_fix_rounds: 0 };
  assert.deepEqual(pushSettings(all), all);
  const cases = [
    [{ mode: 'after_wave' }, /^invalid turbo config push\.mode: must be one of off, after-wave, after-phase$/],
    [{ mode: true }, /push\.mode/],
    [{ remote: '--upload-pack=x' }, /push\.remote/],
    [{ remote: 'https://example.com/r.git' }, /push\.remote/],
    [{ remote: '' }, /push\.remote/],
    [{ remote: 'a..b' }, /push\.remote/],
    [{ ci: 'gitlab' }, /push\.ci: must be github or none/],
    [{ ci_timeout_minutes: 0 }, /push\.ci_timeout_minutes/],
    [{ ci_timeout_minutes: '30' }, /push\.ci_timeout_minutes/],
    [{ ci_fix_rounds: -1 }, /push\.ci_fix_rounds/],
    [{ ci_fix_rounds: 1.5 }, /push\.ci_fix_rounds/],
  ];
  for (const [raw, re] of cases) {
    assert.throws(() => pushSettings(raw), (e) => re.test(e.message) && /^invalid turbo config /.test(e.message), JSON.stringify(raw));
  }
  assert.throws(() => pushSettings(null), { message: /^invalid turbo config push: must be an object$/ });
  // a partial push object in the config file keeps the other defaults
  const root = tmpDir('cfg');
  fs.mkdirSync(path.join(root, '.planning', 'turbo'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'turbo', 'config.json'), JSON.stringify({ push: { mode: 'after-phase' } }));
  assert.deepEqual(pushSettings(loadConfig(root).push), { ...DEFAULTS.push, mode: 'after-phase' });
});

// #43: push.allow_names is read by the push work from the remote branch (lib/push.mjs), never from this file; a typo in
// it here is still a one-line config error, and the settings the run keeps never carry it.
test('#43: push.allow_names is a list of relative path masks; anything else is a one-line config error', () => {
  assert.deepEqual(allowNames(undefined), []);
  assert.deepEqual(allowNames([' **/*.sql.log ', 'evidence/*.log']), ['**/*.sql.log', 'evidence/*.log']);
  assert.deepEqual(pushSettings({ mode: 'after-phase', allow_names: ['**/*.sql.log'] }), { ...DEFAULTS.push, mode: 'after-phase' });
  for (const bad of ['**/*.log', [''], [3], ['logs\\*.log'], ['/logs/*.log'], ['C:/logs/*.log'], ['../x/*.log']]) {
    assert.throws(() => allowNames(bad), { message: /^invalid turbo config push\.allow_names: / }, JSON.stringify(bad));
    assert.throws(() => pushSettings({ allow_names: bad }), { message: /^invalid turbo config push\.allow_names: / }, JSON.stringify(bad));
  }
});

test('lanes (Stage 4 L0): defaults, a valid hand-edited value, and every invalid one stops with the key named', () => {
  assert.deepEqual(DEFAULTS.lanes, { mode: 'slots', dir: '', copy: ['.env', '*/.env', '.env.local', '*/.env.local'], install: '', trust_write: true, gates: [], write_guard: true, effort: 'high' });
  assert.deepEqual(LANE_MODES, ['slots', 'checkout']);
  assert.deepEqual(lanesSettings(), DEFAULTS.lanes);
  assert.deepEqual(
    lanesSettings({ mode: 'checkout', dir: ' ../slots ', copy: [' config/*.env ', '**/.npmrc'], install: ' pnpm install --offline ', trust_write: false, gates: ['packaged-build'], write_guard: false }),
    { mode: 'checkout', dir: '../slots', copy: ['config/*.env', '**/.npmrc'], install: 'pnpm install --offline', trust_write: false, gates: ['packaged-build'], write_guard: false },
  );
  // a key of a later sub-project (L1's lanes.gates) passes through unchecked (I2)
  assert.deepEqual(lanesSettings({ gates: { full: true } }).gates, { full: true });
  const cases = [
    [null, /lanes: must be an object/],
    [{ mode: 'worktree' }, /lanes\.mode: must be one of slots, checkout/],
    [{ dir: 3 }, /lanes\.dir: must be a path/],
    [{ copy: '.env' }, /lanes\.copy: must be a list of path masks/],
    [{ copy: [''] }, /lanes\.copy: must be a list of path masks/],
    [{ copy: ['api\\.env'] }, /must use forward slashes/],
    [{ copy: ['/etc/app.env'] }, /must be relative to the project root/],
    [{ copy: ['C:/app.env'] }, /must be relative to the project root/],
    [{ copy: ['../.env'] }, /must stay inside the project/],
    [{ copy: ['.git/config'] }, /must not name \.git/],
    [{ install: 1 }, /lanes\.install: must be a command string/],
    [{ trust_write: 'no' }, /lanes\.trust_write: must be true or false/],
    [{ write_guard: 'off' }, /lanes\.write_guard: must be true or false/],
  ];
  for (const [v, re] of cases) assert.throws(() => lanesSettings(v), re, JSON.stringify(v));
  // a hand-edited config file reaches it through loadConfig; the rest keeps its default
  const root = tmpDir('lanes');
  fs.mkdirSync(path.join(root, '.planning', 'turbo'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'turbo', 'config.json'), JSON.stringify({ lanes: { mode: 'checkout' } }));
  assert.deepEqual(lanesSettings(loadConfig(root).lanes), { ...DEFAULTS.lanes, mode: 'checkout' });
});

test('Stage 4 L1 keys: max_prep, merge_rounds and lanes.gates, their defaults and every invalid value', () => {
  assert.equal(DEFAULTS.max_prep, null);
  assert.equal(DEFAULTS.merge_rounds, 3);
  assert.deepEqual(DEFAULTS.lanes.gates, []);
  assert.deepEqual(GATE_NAMES, ['prod-deploy', 'owner-live', 'owner-signature', 'packaged-build']);
  assert.deepEqual(laneGates(DEFAULTS), GATE_NAMES);
  assert.deepEqual(laneGates({ lanes: { gates: [' db-migrate ', 'prod-deploy'] } }), [...GATE_NAMES, 'db-migrate']);
  for (const gates of ['x', [''], ['Prod'], ['a b'], ['-x'], [3], ['x'.repeat(41)]]) {
    assert.throws(() => laneGates({ lanes: { gates } }), /^Error: invalid turbo config lanes\.gates: must be a list of names/, JSON.stringify(gates));
  }
  assert.equal(mergeRounds(DEFAULTS), 3);
  assert.equal(mergeRounds({ merge_rounds: ' 5 ' }), 5);
  for (const v of [0, 21, 2.5, '-1', 'x', false]) assert.throws(() => mergeRounds({ merge_rounds: v }), /merge_rounds: must be a whole number from 1 to 20/, String(v));
  assert.equal(maxPrep(DEFAULTS, 3), 3);
  assert.equal(maxPrep({ max_prep: 0 }, 3), 0);
  assert.equal(maxPrep({ max_prep: 2 }, 3), 2);
  for (const v of [-1, 4, 1.5, '2']) assert.throws(() => maxPrep({ max_prep: v }, 3), /max_prep: must be null or a whole number from 0 to max_lanes \(3\)/, String(v));
  // a hand-edited file reaches them through loadConfig; the rest keeps its default
  const root = tmpDir('l1keys');
  fs.mkdirSync(path.join(root, '.planning', 'turbo'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'turbo', 'config.json'), JSON.stringify({ max_prep: 1, lanes: { gates: ['db-migrate'] } }));
  const c = loadConfig(root);
  assert.deepEqual([maxPrep(c, 3), mergeRounds(c), laneGates(c).at(-1), c.lanes.mode], [1, 3, 'db-migrate', 'slots']);
});

test('Stage 5 B13: plan_drafts defaults, digit strings accepted, every invalid value stops with the key named', () => {
  // off by default until their live check on a long plan chain
  assert.deepEqual(DEFAULTS.plan_drafts, { enabled: false, min_waves: 3, max_parallel: 8 });
  assert.deepEqual(planDraftsSettings(), { enabled: false, min_waves: 3, max_parallel: 8 });
  assert.deepEqual(planDraftsSettings({}), { enabled: false, min_waves: 3, max_parallel: 8 });
  assert.deepEqual(planDraftsSettings({ enabled: true, min_waves: '4', max_parallel: ' 2 ' }), { enabled: true, min_waves: 4, max_parallel: 2 });
  const bad = [
    [{ enabled: 'yes' }, /plan_drafts\.enabled: must be true or false/],
    [{ min_waves: 1 }, /plan_drafts\.min_waves: must be a whole number from 2 to 20/],
    [{ min_waves: 21 }, /plan_drafts\.min_waves: must be a whole number from 2 to 20/],
    [{ min_waves: 2.5 }, /plan_drafts\.min_waves/],
    [{ max_parallel: 0 }, /plan_drafts\.max_parallel: must be a whole number from 1 to 20/],
    [{ max_parallel: 21 }, /plan_drafts\.max_parallel/],
    [{ max_parallel: 'x' }, /plan_drafts\.max_parallel/],
  ];
  for (const [raw, re] of bad) assert.throws(() => planDraftsSettings(raw), (e) => /^invalid turbo config plan_drafts\./.test(e.message) && re.test(e.message), JSON.stringify(raw));
  assert.throws(() => planDraftsSettings('on'), /^Error: invalid turbo config plan_drafts: must be an object/);
  // a hand-edited file reaches it through loadConfig; the rest keeps its default
  const root = tmpDir('drafts-cfg');
  fs.mkdirSync(path.join(root, '.planning', 'turbo'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'turbo', 'config.json'), JSON.stringify({ plan_drafts: { min_waves: 5 } }));
  assert.deepEqual(planDraftsSettings(loadConfig(root).plan_drafts), { enabled: false, min_waves: 5, max_parallel: 8 });
});

test('Stage 6 L1 keys: lean, prep, lanes.effort and build: defaults, digit strings, partial objects, every invalid value names its key', () => {
  assert.deepEqual(EFFORTS, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(BUILD_ROLES, ['slicer', 'builder', 'fixer', 'researcher', 'reviewer', 'verifier']);
  const build = { enabled: true, maxBuilders: 4, maxSessions: 6, effort: { slicer: 'xhigh', builder: 'high', fixer: 'xhigh', researcher: 'high', reviewer: 'xhigh', verifier: 'xhigh' }, stallMin: 15, timeoutMin: 120, adoptPlans: false, flakeRerun: true, testSilenceMin: 0, testMemoryPct: 100 };
  assert.deepEqual(leanSettings(DEFAULTS), { enabled: true, stateBudgetKb: 16, keep: [] });
  assert.deepEqual(prepSettings(DEFAULTS), { lookahead: 1, sliceAhead: false });
  assert.equal(laneEffort(DEFAULTS), 'high');
  assert.deepEqual(buildSettings(DEFAULTS), build);
  assert.equal(DEFAULTS.plan_drafts.enabled, false);
  for (const get of [leanSettings, prepSettings, laneEffort, buildSettings]) {
    assert.deepEqual(get({}), get(DEFAULTS), get.name);
    assert.deepEqual(get(), get(DEFAULTS), get.name);
  }
  // a hand-edited file reaches them through loadConfig; partial objects keep the other defaults
  const root = tmpDir('s6-keys');
  fs.mkdirSync(path.join(root, '.planning', 'turbo'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'turbo', 'config.json'), JSON.stringify({ lean: { state_budget_kb: '32' }, prep: { lookahead: 3, slice_ahead: true }, lanes: { effort: 'medium' }, build: { effort: { builder: 'xhigh' } } }));
  const c = loadConfig(root);
  assert.deepEqual(leanSettings(c), { enabled: true, stateBudgetKb: 32, keep: [] });
  // lean.keep: lean keys only, each once
  assert.deepEqual(leanSettings({ lean: { keep: ['context_window', 'workflow.pattern_mapper', 'context_window'] } }).keep, ['context_window', 'workflow.pattern_mapper']);
  assert.deepEqual(prepSettings(c), { lookahead: 3, sliceAhead: true });
  assert.equal(prepSettings({ prep: { lookahead: 2 } }).sliceAhead, false);
  assert.equal(laneEffort(c), 'medium');
  assert.deepEqual(buildSettings(c).effort, { ...build.effort, builder: 'xhigh' });
  // #56: a level the project names stays, whatever turbo's own is
  assert.deepEqual(buildSettings({ build: { effort: { ...EFFORT_BEFORE } } }).effort, EFFORT_BEFORE);
  // direct partial objects too
  assert.deepEqual(buildSettings({ build: { effort: { builder: 'low' }, max_builders: ' 2 ' } }), { ...build, maxBuilders: 2, effort: { ...build.effort, builder: 'low' } });
  // #39: the guards of a test run; 0 is off
  const guards = (b, o = {}) => (({ testSilenceMin, testMemoryPct }) => [testSilenceMin, testMemoryPct])(buildSettings({ build: b, ...o }));
  assert.deepEqual(guards({ test_silence_min: '10', test_memory_pct: 60 }), [10, 60]);
  assert.deepEqual(guards({ test_silence_min: 0, test_memory_pct: '0' }), [0, 0]);
  assert.deepEqual(guards({ test_silence_min: 10 }, { lanes: { preflight: { check: 'x', timeout_seconds: 599 } } }), [10, 100]);
  assert.deepEqual(guards({}, { lanes: { preflight: { check: 'x', timeout_seconds: 600 } } }), [0, 100], 'off: no word about the preflight');
  const bad = [
    [{ lean: 'on' }, 'lean', /must be an object/],
    [{ lean: { enabled: 'yes' } }, 'lean.enabled', /must be true or false/],
    [{ lean: { state_budget_kb: 3 } }, 'lean.state_budget_kb', /must be a whole number of KB from 4 to 1024/],
    [{ lean: { state_budget_kb: 1025 } }, 'lean.state_budget_kb', /from 4 to 1024/],
    [{ lean: { state_budget_kb: 2.5 } }, 'lean.state_budget_kb', /from 4 to 1024/],
    [{ prep: { lookahead: 0 } }, 'prep.lookahead', /must be a whole number from 1 to 10/],
    [{ prep: { lookahead: 11 } }, 'prep.lookahead', /from 1 to 10/],
    [{ prep: { lookahead: 'x' } }, 'prep.lookahead', /from 1 to 10/],
    [{ prep: 2 }, 'prep', /must be an object/],
    [{ prep: { slice_ahead: 'yes' } }, 'prep.slice_ahead', /must be true or false/],
    [{ lanes: { effort: 'turbo' } }, 'lanes.effort', /must be one of low, medium, high, xhigh, max$/],
    [{ build: { enabled: 1 } }, 'build.enabled', /must be true or false/],
    [{ build: { max_builders: 0 } }, 'build.max_builders', /must be a whole number from 1 to 12/],
    [{ build: { max_builders: 13 } }, 'build.max_builders', /from 1 to 12/],
    [{ build: { max_sessions: 21 } }, 'build.max_sessions', /must be a whole number from 1 to 20/],
    [{ build: { effort: 'high' } }, 'build.effort', /must be an object/],
    [{ build: { effort: { builder: 'ultra' } } }, 'build.effort.builder', /must be one of low, medium, high, xhigh, max/],
    [{ build: { effort: { planner: 'high' } } }, 'build.effort.planner', /unknown role.*slicer, builder, fixer, researcher, reviewer, verifier/],
    [{ build: { stall_min: 0 } }, 'build.stall_min', /must be a whole number of minutes from 1 to 120/],
    [{ build: { stall_min: 121 } }, 'build.stall_min', /from 1 to 120/],
    [{ build: { timeout_min: 4 } }, 'build.timeout_min', /must be a whole number of minutes from 5 to 720/],
    [{ build: { timeout_min: 721 } }, 'build.timeout_min', /from 5 to 720/],
    [{ build: { stall_min: 60, timeout_min: 60 } }, 'build.stall_min', /must be less than build\.timeout_min/],
    [{ build: { adopt_plans: 'no' } }, 'build.adopt_plans', /must be true or false/],
    [{ build: { flake_rerun: 'yes' } }, 'build.flake_rerun', /must be true or false/],
    [{ build: { test_silence_min: 4 } }, 'build.test_silence_min', /must be 0 \(off\) or a whole number of minutes from 5 to 720/],
    [{ build: { test_silence_min: false } }, 'build.test_silence_min', /must be 0 \(off\)/],
    [{ build: { test_silence_min: 60, timeout_min: 60 } }, 'build.test_silence_min', /must be less than build\.timeout_min/],
    [{ build: { test_silence_min: 10 }, lanes: { preflight: { check: 'x', timeout_seconds: 600 } } }, 'build.test_silence_min', /must be longer than lanes\.preflight\.timeout_seconds \(600 s\)/],
    [{ build: { test_memory_pct: 19 } }, 'build.test_memory_pct', /must be 0 \(off\) or a whole number \(percent of the machine's memory\) from 20 to 400/],
    [{ build: { test_memory_pct: '90%' } }, 'build.test_memory_pct', /must be 0 \(off\)/],
    [{ lean: { keep: 'context_window' } }, 'lean.keep', /must be a list of lean keys \(workflow\.nyquist_validation, .*context_window\)$/],
    [{ lean: { keep: ['workflow.research'] } }, 'lean.keep', /names "workflow\.research", which is not a lean key/],
  ];
  const getter = { lean: leanSettings, prep: prepSettings, lanes: laneEffort, build: buildSettings };
  for (const [cfg, key, re] of bad) {
    const get = getter[key.split('.')[0]];
    assert.throws(() => get(cfg), (e) => e.message.startsWith(`invalid turbo config ${key}: `) && re.test(e.message), `${key} ${JSON.stringify(cfg)}`);
  }
});

test('lanes.preflight and lanes.env (#26, #19): optional, off without them, malformed values refused with the key named', () => {
  // absent, or both commands empty: no preflight; absent: no variables (a project without them runs as before)
  for (const cfg of [{}, DEFAULTS, { lanes: { preflight: {} } }, { lanes: { preflight: { command: ' ', check: '' } } }]) assert.equal(lanePreflight(cfg), null, JSON.stringify(cfg));
  for (const cfg of [{}, DEFAULTS, { lanes: { env: {} } }]) assert.deepEqual(laneEnv(cfg), {});
  assert.equal('preflight' in DEFAULTS.lanes || 'env' in DEFAULTS.lanes, false);
  // read through loadConfig from a hand-edited file; a digit string is a number of seconds
  const root = tmpDir('pf-keys');
  fs.mkdirSync(path.join(root, '.planning', 'turbo'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'turbo', 'config.json'), JSON.stringify({ lanes: { preflight: { command: ' docker compose up -d db ', check: 'pg_isready', timeout_seconds: '90' }, env: { TEST_DB: 'app_test_{slot}', Redis_Db: '{slot}', FIXED: '1' } } }));
  const c = loadConfig(root);
  assert.deepEqual(lanePreflight(c), { command: 'docker compose up -d db', check: 'pg_isready', timeoutSeconds: 90 });
  assert.deepEqual(lanePreflight({ lanes: { preflight: { check: 'true' } } }), { command: '', check: 'true', timeoutSeconds: 120 });
  assert.deepEqual(laneEnv(c), { TEST_DB: 'app_test_{slot}', Redis_Db: '{slot}', FIXED: '1' });
  // the limit stays under half of build.timeout_min (a 5-minute build limit allows less than 150 s)
  assert.equal(lanePreflight({ lanes: { preflight: { check: 'x', timeout_seconds: 149 } }, build: { timeout_min: 5 } }).timeoutSeconds, 149);
  const secret = 'hunter2-value';
  const bad = [
    [{ lanes: { preflight: 'docker compose up' } }, 'lanes.preflight', /must be an object/],
    [{ lanes: { preflight: { command: 'x', timeout: 5 } } }, 'lanes.preflight.timeout', /unknown key \(only command, check, timeout_seconds\)/],
    [{ lanes: { preflight: { command: ['docker'] } } }, 'lanes.preflight.command', /must be a command string/],
    [{ lanes: { preflight: { check: 1 } } }, 'lanes.preflight.check', /must be a command string/],
    [{ lanes: { preflight: { check: 'x', timeout_seconds: 0 } } }, 'lanes.preflight.timeout_seconds', /must be a whole number of seconds from 1 to 600/],
    [{ lanes: { preflight: { check: 'x', timeout_seconds: 601 } } }, 'lanes.preflight.timeout_seconds', /from 1 to 600/],
    [{ lanes: { preflight: { check: 'x', timeout_seconds: 1.5 } } }, 'lanes.preflight.timeout_seconds', /from 1 to 600/],
    [{ lanes: { preflight: { check: 'x', timeout_seconds: 150 } }, build: { timeout_min: 5 } }, 'lanes.preflight.timeout_seconds', /must be less than half of build\.timeout_min \(150 s\)/],
    [{ lanes: { env: ['TEST_DB=x'] } }, 'lanes.env', /must be an object of variable names and values/],
    [{ lanes: { env: { '1DB': 'x' } } }, 'lanes.env', /"1DB" is no variable name/],
    [{ lanes: { env: { 'TEST-DB': 'x' } } }, 'lanes.env', /"TEST-DB" is no variable name/],
    [{ lanes: { env: { TURBO_LANE: '0' } } }, 'lanes.env.TURBO_LANE', /is set by turbo or Claude Code itself/],
    [{ lanes: { env: { claude_config_dir: 'x' } } }, 'lanes.env.claude_config_dir', /is set by turbo or Claude Code itself/],
    [{ lanes: { env: { Path: 'x' } } }, 'lanes.env.Path', /is set by turbo/],
    [{ lanes: { env: { tmpdir: 'x' } } }, 'lanes.env.tmpdir', /is set by turbo/],
    [{ lanes: { env: { DB: 'a', db: 'b' } } }, 'lanes.env.db', /is listed twice/],
    [{ lanes: { env: { PORT: 5432 } } }, 'lanes.env.PORT', /must be a string on one line/],
    [{ lanes: { env: { DB: `a\n${secret}` } } }, 'lanes.env.DB', /must be a string on one line/],
    [{ lanes: { env: { DB: `${secret}_{slots}` } } }, 'lanes.env.DB', /has an unknown placeholder \{slots\} \(only \{slot\}\)/],
    [{ lanes: { env: { DB: '{SLOT}' } } }, 'lanes.env.DB', /unknown placeholder \{SLOT\}/],
  ];
  for (const [cfg, key, re] of bad) {
    const get = key.startsWith('lanes.env') ? laneEnv : lanePreflight;
    assert.throws(() => get(cfg), (e) => e.message.startsWith(`invalid turbo config ${key}: `) && re.test(e.message) && !e.message.includes(secret), `${key} ${JSON.stringify(cfg)}`);
  }
});

test('test.lists: optional, none without it, exact files of the project only, malformed values refused with the key named', () => {
  for (const cfg of [{}, DEFAULTS, { test: {} }, { test: { lists: [] } }]) assert.deepEqual(testLists(cfg), []);
  assert.equal('lists' in DEFAULTS.test, false);
  assert.deepEqual(testLists({ test: { lists: [
    { tests: ['server/test/routes.test.js'], files: ['./server/test/fixtures/routes.json', 'docs/routes.md', 'docs/routes.md'], refresh: ' npm run pin:routes ', dir: 'server/' },
    { tests: ['test/store.test.js'], files: ['test/store.test.js', '.planning/audits/writers.md', 'app/[id]/page.js'], refresh: ' ' },
  ] } }), [
    { tests: ['server/test/routes.test.js'], files: ['server/test/fixtures/routes.json', 'docs/routes.md'], refresh: 'npm run pin:routes', dir: 'server' },
    { tests: ['test/store.test.js'], files: ['test/store.test.js', '.planning/audits/writers.md', 'app/[id]/page.js'], refresh: null, dir: '' },
  ]);
  const ok = { tests: ['test/a.test.js'], files: ['test/a.json'] };
  const bad = [
    [{ ...ok }, 'test.lists', /must be a list of \{ "tests"/],
    [['test/a.json'], 'test.lists[0]', /must be \{ "tests"/],
    [[ok, { ...ok, command: 'x' }], 'test.lists[1].command', /unknown key \(only tests, files, refresh, dir\)/],
    [[{ files: ok.files }], 'test.lists[0].tests', /at least one/],
    [[{ ...ok, files: [] }], 'test.lists[0].files', /at least one/],
    [[{ ...ok, files: ['test/a.json', 7] }], 'test.lists[0].files', /must be a list of files/],
    [[{ ...ok, files: ['test/*.json'] }], 'test.lists[0].files', /not a pattern or a directory/],
    [[{ ...ok, files: ['test/fixtures/'] }], 'test.lists[0].files', /not a pattern or a directory/],
    [[{ ...ok, files: ['test\\a.json'] }], 'test.lists[0].files', /forward slashes/],
    [[{ ...ok, files: ['../a.json'] }], 'test.lists[0].files', /stay inside the project/],
    [[{ ...ok, tests: ['C:/a.test.js'] }], 'test.lists[0].tests', /relative to the project root/],
    [[{ ...ok, files: ['.planning/STATE.md'] }], 'test.lists[0].files', /git's, GSD's or turbo's own file/],
    [[{ ...ok, files: ['.planning/turbo/config.json'] }], 'test.lists[0].files', /own file/],
    [[{ ...ok, files: ['.git/config'] }], 'test.lists[0].files', /own file/],
    [[{ ...ok, refresh: ['npm', 'run'] }], 'test.lists[0].refresh', /must be a command string/],
    [[{ ...ok, refresh: 'make pins' }, ok, { ...ok, refresh: 'make pins ', dir: './' }], 'test.lists[2].refresh', /is the command of test\.lists\[0\] too/],
    [[{ ...ok, dir: 1 }], 'test.lists[0].dir', /must be a directory of the project/],
    [[{ ...ok, dir: '../x' }], 'test.lists[0].dir', /stay inside the project/],
  ];
  for (const [lists, key, re] of bad) assert.throws(() => testLists({ test: { lists } }), (e) => e.message.startsWith(`invalid turbo config ${key}: `) && re.test(e.message), `${key} ${JSON.stringify(lists)}`);
});
