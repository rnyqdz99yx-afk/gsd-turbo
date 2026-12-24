import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpDir, tmpGitRepo } from './helpers/tmp.mjs';
import { installedVersion, latestRelease, liveSessions, liveSupervisors, newer, readUpdateCheck, registerSupervisor, releaseNotes, runUpdateCommand, updateNotice } from '../lib/update.mjs';

// A stand-in for turbo's repository: an installer that writes the install manifest of the Claude home it is given, two
// released versions (0.9.0, then 0.10.0: a later version by number, not by spelling) and tags that are no release.
const INSTALLER = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  "const here = path.dirname(fileURLToPath(import.meta.url));",
  "const version = JSON.parse(fs.readFileSync(path.join(here, 'package.json'), 'utf8')).version;",
  "const dry = process.argv.includes('--dry-run');",
  "const home = path.join(process.env.CLAUDE_CONFIG_DIR, 'turbo');",
  "if (process.env.TURBO_TEST_INSTALL_FAILS && !dry) { process.stderr.write('disk full\\n'); process.exit(1); }",
  "if (!dry) { fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(path.join(home, 'install-manifest.json'), JSON.stringify({ version, files: [] })); }",
  "process.stdout.write(`${dry ? 'would install' : 'installed'} gsd-turbo ${version}: 1 files\\n`);",
].join('\n');
function releaseRepo() {
  const dir = tmpGitRepo();
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' });
  for (const version of ['0.9.0', '0.10.0']) {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'gsd-turbo', version }));
    fs.writeFileSync(path.join(dir, 'install.mjs'), INSTALLER);
    git('add', '-A');
    git('commit', '-q', '-m', `v${version}`);
    git('tag', `v${version}`);
  }
  git('tag', 'v1.0.0-beta');
  git('tag', 'stage-4');
  return dir;
}
const REPO = releaseRepo();
function machine(installed) {
  const home = tmpDir('upd-home');
  if (installed) {
    fs.mkdirSync(path.join(home, 'turbo'), { recursive: true });
    fs.writeFileSync(path.join(home, 'turbo', 'install-manifest.json'), JSON.stringify({ version: installed, files: [] }));
  }
  const lines = [];
  const env = { ...process.env, CLAUDE_CONFIG_DIR: home, TURBO_UPDATE_REPO: REPO };
  const run = async (args = [], deps = {}, extra = {}) => { lines.length = 0; return runUpdateCommand(args, { out: (l) => lines.push(l), env: { ...env, ...extra }, deps }); };
  return { home, env, lines, run, version: () => installedVersion({ env }) };
}
const leftovers = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('turbo-update-')).length;

test('newer compares versions by number', () => {
  assert.ok(newer('0.10.0', '0.9.0') && newer('v1.0.0', '0.99.99') && newer('0.8.1', 'v0.8.0'));
  assert.ok(!newer('0.8.0', '0.8.0') && !newer('0.7.3', '0.8.0') && !newer('1.0.0-beta', '0.1.0') && !newer('0.8.0', ''));
});

test('latestRelease: the highest vX.Y.Z tag; other tags are no release', () => {
  const git = (a) => String(execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  assert.deepEqual(latestRelease(REPO, { git }), { tag: 'v0.10.0', version: '0.10.0', sha: git(['-C', REPO, 'rev-parse', 'v0.10.0']).trim() });
  assert.equal(latestRelease(tmpGitRepo(), { git }), null);
});

test('update --check tells of a newer version and changes nothing', async () => {
  const m = machine('0.9.0');
  assert.equal(await m.run(['--check']), 0);
  assert.deepEqual(m.lines, ['installed: 0.9.0 · latest: 0.10.0', 'update available: 0.9.0 → 0.10.0 (/turbo-update, or turbo-run update)']);
  assert.equal(m.version(), '0.9.0');
});

test('update installs the newest version with its own installer and leaves no temporary copy', async () => {
  const m = machine('0.9.0');
  const before = leftovers();
  assert.equal(await m.run(), 0);
  assert.deepEqual(m.lines.slice(0, 4), ['installed: 0.9.0 · latest: 0.10.0', 'would install gsd-turbo 0.10.0: 1 files', 'installed gsd-turbo 0.10.0: 1 files', 'updated: 0.9.0 → 0.10.0']);
  assert.match(m.lines.at(-1), /^next: turbo-run doctor/);
  assert.equal(m.version(), '0.10.0');
  assert.equal(leftovers(), before);
  // the newest already: nothing to do
  assert.equal(await m.run(), 0);
  assert.deepEqual(m.lines, ['installed: 0.10.0 · latest: 0.10.0', 'turbo is up to date']);
});

// v0.13.3: a tag's name alone is not trusted
test('a release that is no part of the main branch is not installed; one behind its tip is, whether the tag is annotated or not', async () => {
  const repo = releaseRepo();
  const git = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' });
  const release = (version) => {
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'gsd-turbo', version }));
    git('commit', '-qam', `v${version}`);
  };
  const extra = { TURBO_UPDATE_REPO: repo };
  release('0.11.0');
  git('tag', '-a', 'v0.11.0', '-m', 'v0.11.0');
  git('commit', '-q', '--allow-empty', '-m', 'later work');
  const m = machine('0.9.0');
  assert.equal(await m.run([], {}, extra), 0, m.lines.join('\n'));
  assert.equal(m.version(), '0.11.0');

  git('switch', '-qc', 'aside');
  release('0.12.0');
  git('tag', 'v0.12.0');
  git('switch', '-q', 'main');
  const before = leftovers();
  assert.equal(await m.run([], {}, extra), 1);
  assert.match(m.lines.at(-1), /^update failed: the release v0\.12\.0 is no part of the main branch of .*, as every release of turbo is, so it is not installed/);
  assert.deepEqual([m.version(), leftovers()], ['0.11.0', before]);
  // the same release once the main branch has it
  git('merge', '-q', '--ff-only', 'aside');
  assert.equal(await m.run([], {}, extra), 0, m.lines.join('\n'));
  assert.equal(m.version(), '0.12.0');
});

test('a release that is not what this computer first saw under its name is not installed, however often it looks', async () => {
  const repo = releaseRepo();
  const git = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' });
  const extra = { TURBO_UPDATE_REPO: repo };
  const m = machine('0.9.0');
  assert.equal(await m.run(['--check'], {}, extra), 0);
  const seen = readUpdateCheck(m.env);
  assert.deepEqual([seen.tag, /^[0-9a-f]{40}$/.test(seen.sha), seen.seenAt], ['v0.10.0', true, seen.checkedAt]);
  git('commit', '-q', '--allow-empty', '-m', 'another');
  git('tag', '-f', 'v0.10.0');
  for (const args of [['--check'], [], ['--dry-run']]) {
    assert.equal(await m.run(args, {}, extra), 1, args.join(' '));
    assert.match(m.lines.at(-1), /^refused: the release v0\.10\.0 is not what it was when this computer first saw it \(\d{4}-\d\d-\d\d\): a release never changes, so it is not installed/);
  }
  assert.deepEqual([m.version(), readUpdateCheck(m.env).sha], ['0.9.0', seen.sha]);
  // a later release is a new one
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'gsd-turbo', version: '0.10.1' }));
  git('commit', '-qam', 'v0.10.1');
  git('tag', 'v0.10.1');
  assert.equal(await m.run([], {}, extra), 0, m.lines.join('\n'));
  assert.equal(m.version(), '0.10.1');
});

test('update refuses while turbo runs, and --dry-run changes nothing', async () => {
  const m = machine('0.9.0');
  assert.equal(await m.run([], { busy: () => 'the supervisor of this project is running' }), 3);
  assert.match(m.lines.at(-1), /^refused: the supervisor of this project is running; turbo is never replaced while it runs/);
  assert.equal(await m.run(['--dry-run']), 0);
  assert.deepEqual(m.lines.slice(-2), ['would install gsd-turbo 0.10.0: 1 files', 'dry run: nothing changed']);
  assert.equal(m.version(), '0.9.0');
  assert.equal(await m.run(['--force']), 2);
});

test('a failing installer keeps the new version on disk and names the command that finishes by hand', async () => {
  const m = machine('0.9.0');
  assert.equal(await m.run([], {}, { TURBO_TEST_INSTALL_FAILS: '1' }), 1);
  assert.equal(m.lines.at(-2), 'update failed: disk full');
  const kept = /^the new version is kept in (.+); to finish by hand: node "(.+)"$/.exec(m.lines.at(-1));
  assert.ok(kept && fs.existsSync(kept[2]));
  fs.rmSync(kept[1], { recursive: true, force: true });
});

test('a source that cannot be read fails with one line', async () => {
  const m = machine('0.9.0');
  assert.equal(await m.run([], {}, { TURBO_UPDATE_REPO: path.join(m.home, 'no-such-repo') }), 1);
  assert.match(m.lines[0], /^cannot look for a newer turbo at /);
  assert.equal(m.lines.length, 1);
});

test('updateNotice: status names a newer turbo once a look found one, and looks again once a day', async () => {
  const m = machine('0.9.0');
  const env = { ...m.env };
  delete env.NODE_TEST_CONTEXT; // the notice is silent under the test runner; this test stands in for the owner's session
  delete env.TURBO_LANE;
  delete env.TURBO_BUILD_LANE;
  const spawned = [];
  const options = [];
  const spawnImpl = (cmd, args, o) => { spawned.push(args); options.push(o); return { unref() {}, on() {} }; };
  const notice = (extra = {}) => updateNotice('en', { env, script: '/turbo/bin/turbo-run.mjs', spawnImpl, ...extra });
  // nothing known yet: no line, one detached look
  assert.equal(notice(), null);
  assert.deepEqual(spawned, [['/turbo/bin/turbo-run.mjs', 'update', '--check']]);
  assert.deepEqual([options[0].detached, options[0].windowsHide, options[0].stdio], [true, true, 'ignore'], 'nobody waits for it, no window');
  assert.equal(notice(), null);
  assert.equal(spawned.length, 1); // looked a moment ago
  // the look itself (update --check) writes what it found
  assert.equal(await m.run(['--check']), 0);
  assert.equal(readUpdateCheck(env).latest, '0.10.0');
  assert.equal(notice(), 'turbo 0.10.0 is out (installed: 0.9.0): /turbo-update installs it');
  assert.equal(updateNotice('ru', { env, spawnImpl }), 'вышел turbo 0.10.0 (у вас 0.9.0): обновить — /turbo-update');
  assert.equal(notice({ installed: '0.10.0' }), null);
  // a day later it looks again; never in a lane, under node --test or when switched off
  notice({ now: Date.now() + 25 * 3600 * 1000 });
  assert.equal(spawned.length, 2);
  for (const off of [{ TURBO_LANE: '1' }, { TURBO_BUILD_LANE: '1' }, { NODE_TEST_CONTEXT: 'child-v8' }, { TURBO_UPDATE_CHECK: 'off' }]) {
    assert.equal(updateNotice('en', { env: { ...env, ...off }, script: 'x', spawnImpl, now: Date.now() + 99 * 3600 * 1000 }), null);
  }
  assert.equal(spawned.length, 2);
});

test('liveSessions counts the role sessions whose holder lives and whose heartbeat is fresh', () => {
  const m = machine();
  const dir = path.join(m.home, 'turbo', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(liveSessions({ env: m.env }), 0);
  fs.writeFileSync(path.join(dir, 'slot-1.json'), JSON.stringify({ pid: process.pid, token: 't' }));
  fs.writeFileSync(path.join(dir, 'slot-2.json'), JSON.stringify({ pid: process.pid, token: 't' }));
  fs.writeFileSync(path.join(dir, 'slot-3.json'), 'not json');
  assert.equal(liveSessions({ env: m.env }), 2);
  assert.equal(liveSessions({ env: m.env, alive: () => false }), 0);
  assert.equal(liveSessions({ env: m.env, now: Date.now() + 31 * 60000 }), 0);
});

// #10: a project whose supervisor runs: its supervisor.json names the daemon's pid with a fresh heartbeat
function runningProject(pid = process.pid, { updatedAt = new Date().toISOString(), poll = 20 } = {}) {
  const root = tmpDir('upd-proj');
  fs.mkdirSync(path.join(root, '.planning', 'turbo', 'run'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'turbo', 'run', 'supervisor.json'), JSON.stringify({ pid, updatedAt, poll_seconds: poll, finished: false }));
  return root;
}
const registryOf = (home) => path.join(home, 'turbo', 'supervisors');
const DEAD_PID = 2147483644;

test('#10: update refuses while the supervisor of another project that uses this install runs, and names that project and its stop command', async () => {
  const m = machine('0.9.0');
  const a = runningProject();
  const b = runningProject();
  const leaveA = registerSupervisor(a, { env: m.env });
  registerSupervisor(b, { env: m.env });
  assert.deepEqual(liveSupervisors({ env: m.env }).map((e) => e.root).sort(), [a, b].map((r) => path.resolve(r)).sort());
  // the command runs in a third project (or none): neither supervisor is the caller's own
  assert.equal(await m.run(), 3);
  const line = m.lines.at(-1);
  assert.match(line, /^refused: 2 turbo supervisors run on this machine and use this install: /);
  for (const r of [a, b]) assert.ok(line.includes(`project ${path.resolve(r)} (pid ${process.pid}; stop: turbo-run stop --project "${path.resolve(r)}")`), line);
  assert.match(line, /; turbo is never replaced while it runs: stop it at a pause \(\/turbo-autonomous stop\), update, then start it again$/);
  assert.equal(m.version(), '0.9.0', 'nothing was installed');
  // --check only looks; --dry-run is refused like the install
  assert.equal(await m.run(['--check']), 0);
  assert.equal(await m.run(['--dry-run']), 3);
  // one supervisor left: named alone; the caller's own project is the caller's busy check (bin/turbo-run.mjs)
  leaveA();
  assert.equal(await m.run(), 3);
  assert.match(m.lines.at(-1), new RegExp(`^refused: a turbo supervisor runs on this machine and uses this install: project ${path.resolve(b).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')} \\(pid `));
  const lines = [];
  assert.equal(await runUpdateCommand([], { root: b, out: (l) => lines.push(l), env: m.env, deps: { busy: () => null } }), 0, 'the caller\'s own project is not named twice');
  assert.equal(m.version(), '0.10.0');
});

test('#10: the registry never blocks for good: a crashed, stopped, stale, moved or unreadable entry is no running supervisor', async () => {
  const m = machine('0.9.0');
  const live = runningProject();
  registerSupervisor(live, { env: m.env });
  assert.deepEqual(liveSupervisors({ env: m.env, alive: () => false }), [], 'its daemon was killed: no exit handler ran, the pid is gone');
  fs.rmSync(live, { recursive: true, force: true });
  const dead = runningProject(DEAD_PID);
  registerSupervisor(dead, { env: m.env, pid: DEAD_PID });
  const stopped = runningProject(null); // turbo-run stop clears supervisor.json's pid
  registerSupervisor(stopped, { env: m.env });
  const stale = runningProject(process.pid, { updatedAt: new Date(Date.now() - 11 * 60000).toISOString() }); // a crash long ago; the pid may be reused
  registerSupervisor(stale, { env: m.env });
  const other = runningProject(process.pid + 1); // supervisor.json names another daemon
  registerSupervisor(other, { env: m.env });
  const moved = runningProject();
  registerSupervisor(moved, { env: m.env });
  fs.rmSync(moved, { recursive: true, force: true });
  fs.writeFileSync(path.join(registryOf(m.home), '0123456789abcdef.json'), '{ not json');
  assert.deepEqual(liveSupervisors({ env: m.env }), []);
  // a slow poll widens the heartbeat window, as for status, start and stop
  const slow = runningProject(process.pid, { updatedAt: new Date(Date.now() - 20 * 60000).toISOString(), poll: 600 });
  registerSupervisor(slow, { env: m.env });
  // TURBO_UPTIME_SECONDS stands in for the machine's uptime (a heartbeat from before the boot is a dead daemon's)
  assert.deepEqual(liveSupervisors({ env: { ...m.env, TURBO_UPTIME_SECONDS: '999999' } }).map((e) => e.root), [path.resolve(slow)]);
  assert.deepEqual(liveSupervisors({ env: { ...m.env, TURBO_UPTIME_SECONDS: '60' } }), [], 'beat before the boot');
  fs.rmSync(slow, { recursive: true, force: true });
  assert.equal(await m.run(), 0);
  assert.equal(m.version(), '0.10.0');
});

test('#10: registerSupervisor writes one entry per project under the install; its remover takes away only its own pid', () => {
  const m = machine();
  const root = runningProject();
  const first = registerSupervisor(root, { env: m.env, pid: 4242 });
  const names = fs.readdirSync(registryOf(m.home));
  assert.equal(names.length, 1);
  assert.match(names[0], /^[0-9a-f]{16}\.json$/);
  const entry = JSON.parse(fs.readFileSync(path.join(registryOf(m.home), names[0]), 'utf8'));
  assert.deepEqual([entry.pid, entry.root], [4242, path.resolve(root)]);
  // the next daemon of the same project takes the entry over; the first one's late exit leaves it alone
  const second = registerSupervisor(root, { env: m.env, pid: 4343 });
  first();
  assert.equal(JSON.parse(fs.readFileSync(path.join(registryOf(m.home), names[0]), 'utf8')).pid, 4343);
  second();
  second();
  assert.deepEqual(fs.readdirSync(registryOf(m.home)), []);
  // a registry that cannot be written is told, never thrown: the daemon runs on
  const told = [];
  const blocked = machine();
  fs.mkdirSync(path.join(blocked.home, 'turbo'), { recursive: true });
  fs.writeFileSync(registryOf(blocked.home), 'a file, not a directory');
  const leave = registerSupervisor(root, { env: blocked.env, log: (l) => told.push(l) });
  assert.equal(told.length, 1);
  assert.match(told[0], /^supervisor registry: not written/);
  leave();
});

test('releaseNotes: the versions after the installed one up to the newest, oldest first; silent when GitHub does not answer', async () => {
  const list = [
    { tag_name: 'v0.8.1', name: 'v0.8.1 — a fix', body: 'one\n\ntwo' },
    { tag_name: 'v0.9.0', name: 'v0.9.0', body: '' },
    { tag_name: 'v0.8.0', name: 'v0.8.0 — reports', body: 'old' },
    { tag_name: 'nightly', name: 'x', body: 'x' },
  ];
  const asked = [];
  const fetchImpl = async (url) => { asked.push(url); return { ok: true, json: async () => list }; };
  assert.deepEqual(await releaseNotes('https://github.com/o/r', '0.8.0', '0.8.1', { fetchImpl }), ['v0.8.1 — a fix', '  one', '  two']);
  assert.deepEqual(asked, ['https://api.github.com/repos/o/r/releases?per_page=30']);
  assert.deepEqual(await releaseNotes('https://github.com/o/r.git', '0.8.0', '0.9.0', { fetchImpl }), ['v0.8.1 — a fix', '  one', '  two', 'v0.9.0']);
  assert.deepEqual(await releaseNotes('/local/path', '0.8.0', '0.9.0', { fetchImpl }), []);
  assert.deepEqual(await releaseNotes('https://github.com/o/r', '0.8.0', '0.9.0', { fetchImpl: async () => { throw new Error('offline'); } }), []);
  assert.deepEqual(await releaseNotes('https://github.com/o/r', '0.8.0', '0.9.0', { fetchImpl: async () => ({ ok: false }) }), []);
});
