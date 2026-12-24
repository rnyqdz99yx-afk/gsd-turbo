import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ISOLATED, gitIn, mainProject, slotFixture } from './helpers/slots.mjs';
import { controlRoot, dirKey, localRemotePath } from '../lib/paths.mjs';
import { SlotRefused, copiesMissing, copyPlan, installBash, listSlots, maskRegExp, prepareSlot, readSlotRecord, runInstall, setupSlots, slotGit, slotPath, slotsDir } from '../lib/slots.mjs';
import { setupLines } from '../lib/lanes-state.mjs';
import { trustLine, trustState } from '../lib/trust.mjs';

const refused = (fn, code, re) => assert.throws(fn, (e) => e instanceof SlotRefused && e.code === code && (!re || re.test(e.message)), `${code} ${re ?? ''}`);
const readJsonFile = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

test('lanes.copy masks: * and ? within one path segment, ** across segments', () => {
  const cases = [
    ['.env', '.env', true], ['.env', 'api/.env', false],
    ['*/.env', 'api/.env', true], ['*/.env', '.env', false], ['*/.env', 'a/b/.env', false],
    ['**/.env', '.env', true], ['**/.env', 'a/b/.env', true], ['config/*.env', 'config/dev.env', true],
    ['.env.?', '.env.1', true], ['.env.?', '.env.12', false], ['a+b/(x).env', 'a+b/(x).env', true],
  ];
  for (const [mask, p, want] of cases) assert.equal(maskRegExp(mask).test(p), want, `${mask} ${p}`);
});

// git names a folder that is ignored whole as one line (private/), never the files in it, so a mask that named one of
// them copied nothing.
test('copyPlan: a file a mask names inside a folder that is ignored whole; a folder no mask\'s fixed segments lead into is never opened', () => {
  const p = mainProject({ ignore: ['.env', 'node_modules', 'private/', 'keys/', 'data/'] });
  for (const f of ['.env', 'private/terms.txt', 'private/deep/a.key', 'private/deep/b.txt', 'node_modules/dep/.env', 'node_modules/terms.txt', 'api/.env', 'api/node_modules/dep/.env', 'api/keys/k.pem', 'api/keys/other.txt', 'api/web/keys/k.pem', 'data/one/x.json', 'data/two.json']) p.write(f, 'x\n');
  const asked = [];
  const git = (dir, args, o) => {
    asked.push(...args.slice(args.indexOf('--') < 0 ? args.length : args.indexOf('--') + 1));
    return slotGit(ISOLATED)(dir, args, o);
  };
  const plan = (...copy) => {
    asked.length = 0;
    const r = copyPlan(p.root, { lanes: { copy } }, { git });
    assert.deepEqual(r.notIgnored, []);
    return r.files;
  };
  assert.deepEqual(plan('private/terms.txt'), ['private/terms.txt']);
  assert.deepEqual(asked, [':(literal)private/terms.txt'], 'asked for that file alone');
  assert.deepEqual(plan('private/deep/*.key', '.env', 'private/terms.txt'), ['.env', 'private/deep/a.key', 'private/terms.txt']);
  assert.deepEqual(plan('private/**'), ['private/deep/a.key', 'private/deep/b.txt', 'private/terms.txt']);
  assert.deepEqual(plan('api/keys/k.pem'), ['api/keys/k.pem']);
  assert.deepEqual(plan('api/*/keys/k.pem'), ['api/web/keys/k.pem'], 'a * on the way to a folder the mask names');
  assert.deepEqual(plan('data/one/*.json'), ['data/one/x.json']);
  // as before, and nothing asked inside any ignored folder: the masks that start with a wildcard, one whose folder is
  // another, a folder named with no file in it, a folder only a wildcard matches
  for (const [masks, files] of [[['**/.env'], ['.env', 'api/.env']], [['*/.env', '.env'], ['.env', 'api/.env']], [['api/**/.env'], ['api/.env']], [['api/*/dep/.env'], []], [['secret/terms.txt'], []], [['private'], []], [['*.env'], ['.env']], [['*/keys/k.pem'], []]]) {
    assert.deepEqual(plan(...masks), files, masks.join(' '));
    assert.deepEqual(asked, [], `${masks.join(' ')}: no ignored folder opened`);
  }
  assert.deepEqual(plan('node_modules/dep/.env'), ['node_modules/dep/.env'], 'named outright');
  assert.deepEqual(asked, [':(literal)node_modules/dep/.env']);
  assert.deepEqual(plan('private/none.txt'), []);
});

test('copiesMissing: the project\'s own masks without wildcards that find no file; turbo\'s default masks are no news', () => {
  const p = mainProject({ ignore: ['.env', 'private/'] });
  p.write('private/terms.txt', 'x\n');
  const missing = (copy) => copiesMissing(p.root, { lanes: { copy } }, { env: ISOLATED });
  assert.deepEqual(missing(['.env', '.env.local', '*/.env', 'private/terms.txt', 'private/gone.txt', 'private', 'private/*.key', 'gone.txt', 'api/index.js']), ['private/gone.txt', 'private', 'gone.txt'], 'a file git does not ignore is there: lanes setup refuses it by name');
  assert.deepEqual(copiesMissing(p.root, {}, { env: ISOLATED }), []);
});

test('setup copies a file out of a folder that is ignored whole, and the next job keeps it', () => {
  const p = mainProject({ ignore: ['.env', 'private/'] });
  p.write('private/terms.txt', 'one\n');
  p.write('private/other.txt', 'not named\n');
  const t = slotFixture(p.root, { max: 1, lanes: { copy: ['private/terms.txt'] } });
  setupSlots(p.root, t.config, t.deps);
  const s = slotPath(p.root, t.config, 1);
  const terms = path.join(s, 'private', 'terms.txt');
  assert.equal(fs.readFileSync(terms, 'utf8'), 'one\n');
  p.write('private/terms.txt', 'two\n');
  prepareSlot(p.root, 1, { kind: 'phase', phase: '3' }, t.deps);
  assert.equal(fs.readFileSync(terms, 'utf8'), 'two\n');
  assert.deepEqual([fs.readdirSync(path.join(s, 'private')), gitIn(s, 'status', '--porcelain', '--untracked-files=all')], [['terms.txt'], '']);
});

test('setup clones each slot next to the project, copies the ignored files lanes.copy names, sets baseRef head and trusts it', () => {
  const p = mainProject();
  p.write('.env', 'A=1\n');
  p.write('api/.env', 'B=2\n');
  p.write('.claude/settings.local.json', JSON.stringify({ permissions: { allow: ['Bash(ls)'] } }));
  p.git('config', '--local', 'core.longpaths', 'true');
  p.git('config', '--local', 'core.symlinks', 'true');
  const t = slotFixture(p.root);
  assert.equal(slotsDir(p.root, t.config), t.dir);
  const r = setupSlots(p.root, t.config, t.deps);
  assert.deepEqual(r.slots.map((s) => [s.k, s.action, s.trust.status]), [[1, 'created', 'trusted'], [2, 'created', 'trusted']]);
  assert.equal(r.backup, `${t.claudeJson}.turbo-bak-20261013T120000Z`);
  for (const k of [1, 2]) {
    const s = slotPath(p.root, t.config, k);
    assert.equal(s, path.join(t.dir, `lane-${k}`));
    assert.equal(fs.readFileSync(path.join(s, '.env'), 'utf8'), 'A=1\n');
    assert.equal(fs.readFileSync(path.join(s, 'api', '.env'), 'utf8'), 'B=2\n');
    assert.deepEqual(readJsonFile(path.join(s, '.claude', 'settings.local.json')), { permissions: { allow: ['Bash(ls)'] }, worktree: { baseRef: 'head' } });
    assert.equal(gitIn(s, 'status', '--porcelain', '--untracked-files=all'), '', 'copies never show');
    assert.equal(dirKey(localRemotePath(gitIn(s, 'config', '--get', 'remote.origin.url'))), dirKey(p.root));
    assert.deepEqual([gitIn(s, 'config', '--local', '--get', 'core.autocrlf'), gitIn(s, 'config', '--local', '--get', 'user.name')], ['false', 'test']);
    assert.deepEqual(['core.longpaths', 'core.symlinks'].map((key) => gitIn(s, 'config', '--local', '--get', key)), ['true', 'true'], 'M5');
    assert.equal(gitIn(s, 'rev-parse', 'HEAD'), p.git('rev-parse', 'HEAD'));
    const rec = readSlotRecord(s);
    assert.deepEqual([rec.v, rec.k, rec.path, rec.job, rec.copied, rec.createdAt], [1, k, s, null, ['.env', 'api/.env'], '2026-10-13T12:00:00.000Z']);
    assert.equal(dirKey(rec.control), dirKey(p.root));
    assert.equal(trustState(s, { file: t.claudeJson }), 'trusted');
  }
  assert.deepEqual(readJsonFile(path.join(p.root, '.claude', 'settings.local.json')), { permissions: { allow: ['Bash(ls)'] } }, 'the project file is untouched');
  assert.equal(dirKey(controlRoot(path.join(slotPath(p.root, t.config, 1), 'api'), {})), dirKey(p.root));
  assert.deepEqual(listSlots(p.root, t.config, t.deps).map((s) => [s.k, s.state]), [[1, 'free'], [2, 'free']]);
  // again: kept, nothing cloned again, the trust already there
  const again = setupSlots(p.root, t.config, t.deps);
  assert.deepEqual(again.slots.map((s) => [s.k, s.action, s.trust.status]), [[1, 'kept', 'already'], [2, 'kept', 'already']]);
  assert.equal(again.backup, null);
});

test('slots on another disk than the project: the clone leaves git free to copy where it cannot link', () => {
  const p = mainProject();
  const t = slotFixture(p.root, { max: 1 });
  const real = slotGit(ISOLATED);
  // What git does across volumes (measured W: to D:): only an explicit --local without --shared insists on the link.
  const git = (cwd, args, opts) => {
    if (args[0] === 'clone' && args.includes('--local') && !args.includes('--shared')) throw new Error("fatal: failed to create link '.git/objects/08/58': Improper link");
    return real(cwd, args, opts);
  };
  const r = setupSlots(p.root, t.config, { ...t.deps, git });
  assert.deepEqual(r.slots.map((s) => [s.k, s.action]), [[1, 'created']]);
  assert.equal(gitIn(slotPath(p.root, t.config, 1), 'rev-parse', 'HEAD'), p.git('rev-parse', 'HEAD'));
});

test('settings.local.json stays hidden in a slot even when the project does not ignore it; trust_write false gives the owner\'s line (Review Focus 4)', () => {
  const p = mainProject({ ignore: ['.env'] });
  p.write('.claude/settings.local.json', '{}');
  const t = slotFixture(p.root, { max: 1, lanes: { trust_write: false } });
  const bytes = fs.readFileSync(t.claudeJson, 'utf8');
  const r = setupSlots(p.root, t.config, t.deps);
  const s = slotPath(p.root, t.config, 1);
  assert.deepEqual([r.slots[0].trust.status, r.slots[0].trust.line], ['manual', trustLine(s)]);
  assert.equal(fs.readFileSync(t.claudeJson, 'utf8'), bytes);
  assert.equal(gitIn(s, 'status', '--porcelain', '--untracked-files=all'), '');
  assert.match(fs.readFileSync(path.join(s, '.git', 'info', 'exclude'), 'utf8'), /# gsd-turbo slot files: begin\n\/\.claude\/settings\.local\.json\n# gsd-turbo slot files: end\n/);
});

test('GSD\'s runtime files never show in a slot\'s git status: setup lists them in its exclude once, however often it runs; other files still show (v0.5.1)', () => {
  const p = mainProject();
  const t = slotFixture(p.root, { max: 1 });
  setupSlots(p.root, t.config, t.deps);
  const s = slotPath(p.root, t.config, 1);
  const first = fs.readFileSync(path.join(s, '.git', 'info', 'exclude'), 'utf8');
  setupSlots(p.root, t.config, t.deps);
  assert.equal(fs.readFileSync(path.join(s, '.git', 'info', 'exclude'), 'utf8'), first, 'each block stays where it is');
  for (const f of ['state.json', 'milestone.lock', 'STATE.md.lock', '.lock', '.WINDOWS.lock', 'WAITING.json', 'workstreams/ws1/state.json']) {
    fs.mkdirSync(path.dirname(path.join(s, '.planning', f)), { recursive: true });
    fs.writeFileSync(path.join(s, '.planning', f), '{}\n');
  }
  assert.equal(gitIn(s, 'status', '--porcelain', '--untracked-files=all'), '');
  const exclude = fs.readFileSync(path.join(s, '.git', 'info', 'exclude'), 'utf8');
  assert.equal(exclude.split('# gsd-turbo: GSD runtime files: begin').length, 2, exclude);
  assert.match(exclude, /^\/\.planning\/state\.json$/m);
  assert.match(exclude, /^\/\.planning\/workstreams\/\*\/milestone\.lock$/m);
  fs.writeFileSync(path.join(s, '.planning', 'notes.json'), '{}\n');
  assert.equal(gitIn(s, 'status', '--porcelain', '--untracked-files=all'), '?? .planning/notes.json');
  assert.deepEqual(listSlots(p.root, t.config, t.deps).map((x) => x.state), ['dirty']);
});

test('setup refuses, creating nothing: a lanes.copy file git does not ignore, lanes.dir inside the project, a detached main checkout, lanes.mode checkout, a tracked settings.local.json (Review Focus 4)', () => {
  const tracked = mainProject({ ignore: ['node_modules'], files: { '.env': 'A=1\n' } });
  let t = slotFixture(tracked.root);
  refused(() => setupSlots(tracked.root, t.config, t.deps), 'copy', /lanes\.copy names files git does not ignore: \.env/);
  assert.equal(fs.existsSync(t.dir), false);

  const loose = mainProject({ ignore: ['node_modules'] });
  loose.write('api/.env', 'B=2\n');
  t = slotFixture(loose.root);
  refused(() => setupSlots(loose.root, t.config, t.deps), 'copy', /api\/\.env/);
  assert.equal(fs.existsSync(t.dir), false);

  const p = mainProject();
  refused(() => setupSlots(p.root, slotFixture(p.root, { lanes: { dir: 'slots' } }).config, t.deps), 'inside');
  refused(() => setupSlots(p.root, slotFixture(p.root, { lanes: { mode: 'checkout' } }).config, t.deps), 'mode');
  t = slotFixture(p.root);
  p.git('checkout', '-q', '--detach');
  refused(() => setupSlots(p.root, t.config, t.deps), 'detached');
  assert.equal(fs.existsSync(t.dir), false);
  p.git('checkout', '-q', 'main');

  const s = mainProject({ ignore: ['.env'], files: { '.claude/settings.local.json': '{}' } });
  t = slotFixture(s.root);
  refused(() => setupSlots(s.root, t.config, t.deps), 'settings', /is tracked by git/);
});

test('a directory in a slot\'s place that is not a slot of this project is never touched', () => {
  const p = mainProject();
  const t = slotFixture(p.root);
  fs.mkdirSync(path.join(t.dir, 'lane-1'), { recursive: true });
  fs.writeFileSync(path.join(t.dir, 'lane-1', 'notes.txt'), 'mine');
  const r = setupSlots(p.root, t.config, t.deps);
  assert.deepEqual(r.slots.map((s) => [s.k, s.action]), [[1, 'refused'], [2, 'created']]);
  assert.match(r.slots[0].why, /exists and is not slot 1 of this project/);
  assert.equal(fs.readFileSync(path.join(t.dir, 'lane-1', 'notes.txt'), 'utf8'), 'mine');
  assert.deepEqual(listSlots(p.root, t.config, t.deps).map((s) => [s.k, s.state]), [[1, 'foreign'], [2, 'free']]);
});

// #01123 (seen live 2026-12-17): a hard restart left three slots' .git/config at their size, all zero bytes (written by
// the start's refresh 90 s before it), and the next start stopped: «git config in …\lane-1 failed: fatal: bad config
// line 1 in file .git/config; nothing was started»
test('setup rebuilds a slot\'s .git/config that is empty or all zero bytes as its clone wrote it, says so and goes on; a config with any other content is never touched', () => {
  const p = mainProject();
  p.git('config', '--local', 'core.longpaths', 'true');
  const t = slotFixture(p.root, { max: 3 });
  const logs = [];
  const deps = { ...t.deps, log: (line) => logs.push(line) };
  setupSlots(p.root, t.config, deps);
  const slot = (k) => slotPath(p.root, t.config, k);
  const cfg = (k) => path.join(slot(k), '.git', 'config');
  const settings = (k) => gitIn(slot(k), 'config', '--local', '--list');
  const healthy = settings(3);
  fs.writeFileSync(cfg(1), Buffer.alloc(334));
  fs.writeFileSync(cfg(2), '');
  assert.throws(() => gitIn(slot(1), 'status'), /bad config line 1/);
  assert.equal(listSlots(p.root, t.config, t.deps)[0].state, 'broken');
  const r = setupSlots(p.root, t.config, deps);
  assert.deepEqual(r.slots.map((s) => [s.k, s.action, s.repaired ?? null]), [
    [1, 'kept', 'its git settings (.git/config) were 334 zero bytes, most likely cut short by a hard restart; rebuilt as its clone first wrote them'],
    [2, 'kept', 'its git settings (.git/config) were empty, most likely cut short by a hard restart; rebuilt as its clone first wrote them'],
    [3, 'kept', null],
  ]);
  for (const k of [1, 2]) assert.equal(settings(k), healthy, `lane-${k}: the clone's settings and the main checkout's again`);
  assert.equal(dirKey(localRemotePath(gitIn(slot(1), 'config', '--get', 'remote.origin.url'))), dirKey(p.root));
  assert.deepEqual(listSlots(p.root, t.config, t.deps).map((s) => s.state), ['free', 'free', 'free']);
  // one plain line each: printed by start and lanes setup, and logged
  assert.deepEqual(setupLines(r).filter((l) => /git settings/.test(l)), r.slots.slice(0, 2).map((s) => `lane-${s.k}: ${s.repaired}`));
  assert.deepEqual(logs, r.slots.slice(0, 2).map((s) => `lane-${s.k}: ${s.repaired}`));
  // nothing of the rebuild is left next to the slots, and the rebuilt slot takes a job
  assert.deepEqual(fs.readdirSync(t.dir).sort(), ['lane-1', 'lane-2', 'lane-3']);
  assert.equal(prepareSlot(p.root, 1, { kind: 'phase', phase: '3' }, t.deps).branch, 'turbo/p3');
  // a config with content git cannot read is not turbo's to rebuild: left as it is, and the setup stops as before
  const bad = '[core\n\trepositoryformatversion = 0\n';
  fs.writeFileSync(cfg(3), bad);
  assert.throws(() => setupSlots(p.root, t.config, deps), /git config in .*lane-3 failed: fatal: bad config line 1/);
  assert.equal(fs.readFileSync(cfg(3), 'utf8'), bad);
  assert.equal(logs.length, 2);
});

test('the install shell on Windows: Git Bash by its absolute path, never WSL\'s launcher ahead of it in PATH; a machine with only the launcher is refused with a clear message (M9, #27)', () => {
  const env = { PATH: String.raw`C:\Windows\System32;C:\Program Files\Git\bin` };
  const cwd = String.raw`D:\work\app`;
  const gitBash = String.raw`C:\Program Files\Git\bin\bash.exe`;
  assert.deepEqual(installBash({ env, platform: 'win32', cwd, exists: (f) => /bash\.exe$/i.test(f) }), { bash: gitBash, refused: null });
  // the logon PATH: Git only as <Git>\cmd
  const logon = { PATH: String.raw`C:\Windows\System32;C:\Program Files\Git\cmd` };
  assert.deepEqual(installBash({ env: logon, platform: 'win32', cwd, exists: (f) => /bash\.exe$|\\cmd\\git\.exe$/i.test(f) }), { bash: gitBash, refused: null });
  const only = { PATH: String.raw`C:\Windows\System32` };
  const wsl = installBash({ env: only, platform: 'win32', cwd, exists: (f) => /bash\.exe$/i.test(f) });
  assert.equal(wsl.bash, null);
  assert.ok(wsl.refused.startsWith(String.raw`C:\Windows\System32\bash.exe is WSL's launcher, and no Git Bash was found`), wsl.refused);
  assert.match(wsl.refused, /install Git for Windows, or start turbo from Git Bash$/);
  const r = runInstall('npm ci', { cwd, platform: 'win32', env: only, exists: (f) => /bash\.exe$/i.test(f) });
  assert.equal(r.code, 1);
  assert.equal(r.tail, wsl.refused);
  assert.deepEqual(installBash({ env, platform: 'win32', cwd, exists: (f) => f === gitBash }), { bash: gitBash, refused: null });
  assert.deepEqual(installBash({ env: { PATH: '' }, platform: 'win32', cwd, exists: () => false }), { bash: null, refused: null });
  assert.deepEqual(installBash({ platform: 'linux' }), { bash: 'bash', refused: null });
});
