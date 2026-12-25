import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { tmpDir } from './helpers/tmp.mjs';
import { GIT_LIMIT_MS, freeIndexLock, gitVerb } from '../lib/git-lock.mjs';
import { processTable } from '../lib/daemon-probe.mjs';

// A live run of 2026-12-24: the lock an ended git left in a lane's slot held every merge of the phase up. When it may go, and when not.
const MIN = 60000;
const rows = (...cmds) => ({ rows: [{ pid: 1, cmd: 'node turbo-run.mjs build 5' }, ...cmds.map(([pid, cmd]) => ({ pid, cmd }))], text: '' });
// A lock ageMs old, and a clock that runs only while turbo waits. tables: what the process list says at the first look and later
function lockRig({ ageMs = 10000, text = '', tables = [rows()], onSleep = () => {} } = {}) {
  const file = path.join(tmpDir('lock'), 'index.lock');
  fs.writeFileSync(file, text);
  const start = Date.now();
  fs.utimesSync(file, new Date(start - ageMs), new Date(start - ageMs));
  let waited = 0;
  let asked = 0;
  const opts = {
    now: () => start + waited,
    sleep: (ms) => {
      waited += ms;
      onSleep(file, waited);
    },
    table: () => tables[Math.min(asked++, tables.length - 1)],
  };
  return { file, there: () => fs.existsSync(file), waited: () => waited, free: (more = {}) => freeIndexLock(file, { ...opts, ...more }) };
}

test('an empty lock older than turbo\'s git time limit that no living git can hold is removed, and what it was is told', () => {
  const r = lockRig({ ageMs: 10000 });
  const got = r.free();
  assert.deepEqual([got.gone, r.there()], [true, false]);
  assert.match(got.removed, /^empty, 2 min old, and no git runs that could hold it$/);
  assert.ok(r.waited() >= GIT_LIMIT_MS - 10000 && r.waited() < GIT_LIMIT_MS, `waited until it was old enough: ${r.waited()}`);
  // one that is old already is still watched for a while: the gits of that moment are compared
  const old = lockRig({ ageMs: 30 * MIN });
  assert.equal(old.free().gone, true);
  assert.ok(old.waited() >= 14000 && old.waited() < 20000, String(old.waited()));
  assert.deepEqual(freeIndexLock(path.join(tmpDir('none'), 'index.lock')), { gone: true, removed: null });
});

test('the lock of a git that lives stays, whatever its age; so does one of which that cannot be known', () => {
  const add = [77, '"C:\\Program Files\\Git\\mingw64\\bin\\git.exe" add -- .planning/ROADMAP.md'];
  const stays = (o, why) => {
    const r = lockRig({ ageMs: 30 * MIN, ...o });
    const got = r.free();
    assert.deepEqual([got.gone, r.there()], [false, true], JSON.stringify(got));
    assert.match(got.why, why);
  };
  stays({ tables: [rows(add)] }, /a git that may hold it still runs: git add \(pid 77\)/);
  stays({ tables: [rows([77, '/usr/bin/git -C /w/slot commit -m x'])] }, /git commit \(pid 77\)/);
  stays({ tables: [rows([77, '[git.exe]'])] }, /git \? \(pid 77\)/);
  // no list at the end: nobody can tell; none at the first look: every git there now may hold it
  stays({ tables: [rows(), null] }, /list of the running programs could not be read/);
  stays({ tables: [null, rows(add)] }, /git add \(pid 77\)/);
  // another git took the lock meanwhile, or wrote in it
  stays({ onSleep: (file, waited) => { if (waited > 5000) fs.writeFileSync(file, 'DIRC'); } }, /it changed while turbo waited/);
  // a clock that runs behind the file's: its age says nothing
  stays({ ageMs: -60 * MIN }, /not older than turbo's own time limit/);
});

test('a git that came later, or that never writes an index, does not keep the lock; one that ends gives it back itself', () => {
  const later = lockRig({ ageMs: 5 * MIN, tables: [rows([5, 'git status']), rows([6, 'git add x'])] });
  assert.equal(later.free().gone, true);
  const idle = lockRig({ ageMs: 5 * MIN, tables: [rows([5, 'git fsmonitor--daemon run --detach'], [6, '/usr/lib/git-core/git-credential-cache--daemon /x'], [7, 'git --no-pager log'], [8, 'vim /home/me/git'], [9, '[git] <defunct>'])] });
  assert.equal(idle.free().gone, true);
  assert.equal(idle.there(), false);
  const ends = lockRig({ ageMs: 1000, tables: [rows([77, 'git add x'])], onSleep: (file, waited) => { if (waited > 3000) fs.rmSync(file, { force: true }); } });
  assert.deepEqual(ends.free(), { gone: true, removed: null });
  assert.ok(ends.waited() < 6000);
});

// ps joins the words with spaces and quotes none: «-C /home/me/my log add» reads like a log in /home/me/my
test('a folder with a space in its name never makes a git that writes look like one that does not', () => {
  for (const cmd of ['git -C /home/me/my log add -A', 'git -C /home/me/my log/app add -A', 'git -c user.name=the push commit -m x', 'git --work-tree /home/me/my fetch add -A']) {
    const r = lockRig({ ageMs: 5 * MIN, tables: [rows([77, cmd])] });
    assert.deepEqual([r.free({ platform: 'linux' }).gone, r.there()], [false, true], cmd);
  }
  // Windows quotes such a folder, and a git that reads alone keeps nothing where no value stands before its command
  for (const [platform, cmd] of [['win32', '"C:\\Program Files\\Git\\bin\\git.exe" -C "C:/my log" fetch'], ['win32', 'git -C C:/app log'], ['darwin', 'git --no-pager log']]) {
    assert.equal(lockRig({ ageMs: 5 * MIN, tables: [rows([77, cmd])] }).free({ platform }).gone, true, cmd);
  }
});

// seen on a Windows machine that had worked for days: three gits, hours old, their parents gone, started standing still and never let go. As
// long as one of them stood there no lock went any more, not even the one of an ended run
test('a git that has never run keeps no lock on Windows; one that has, does', () => {
  const old = [rows([77, 'git commit -m x'], [78, 'git diff --cached --quiet'])];
  const free = (more, o = {}) => {
    const r = lockRig({ ageMs: 30 * MIN, tables: old, ...o });
    const got = r.free({ platform: 'win32', ...more });
    return [got.gone, r.there(), got.why ?? null];
  };
  const asked = [];
  const both = (pids) => {
    asked.push(pids);
    return new Set([77, 78]);
  };
  assert.deepEqual(free({ cannotHold: both }), [true, false, null]);
  assert.deepEqual(asked, [[77, 78]]);
  // (the clean-up at the start of a run waits for no such git either)
  assert.deepEqual(free({ cannotHold: both, limitMs: 0, gitsMs: 60000 }, { text: 'DIRC' }).slice(0, 2), [true, false]);
  const [gone, there, why] = free({ cannotHold: () => new Set([77]) });
  assert.deepEqual([gone, there], [false, true]);
  assert.match(why, /still runs: git diff \(pid 78\)$/);
  assert.deepEqual(free({ platform: 'linux', cannotHold: () => assert.fail('Windows alone') }).slice(0, 2), [false, true]);
});

// A live run of 2026-12-25: a `git commit <paths>` was ended at its time limit. It had written its lock and, beside it, a second index under its
// own pid; both stayed, and every later commit in that slot failed
test('a lock with an index in it is moved aside, never deleted, by the same proof; the second index of the commit that made it goes along', () => {
  const inDir = (r) => fs.readdirSync(path.dirname(r.file)).sort();
  const beside = (r, name, ageMs) => {
    const f = path.join(path.dirname(r.file), name);
    fs.writeFileSync(f, 'DIRC2');
    const at = new Date(Date.now() - ageMs);
    fs.utimesSync(f, at, at);
  };
  const r = lockRig({ ageMs: 5 * MIN, text: 'DIRC', tables: [rows([4244, 'git status'], [4248, 'node x.js']), rows([4248, 'node x.js'], [4252, 'git fetch'])] });
  beside(r, 'next-index-4240.lock', 5 * MIN - 1000); // the commit's own
  beside(r, 'next-index-4236.lock', 60 * MIN); // an older one's, no matter of this lock
  beside(r, 'next-index-4252.lock', 5 * MIN - 1000); // of a git that lives
  const got = r.free();
  assert.deepEqual([got.gone, r.there()], [true, false]);
  assert.match(got.removed, /^4 bytes, 5 min old, and no git runs that could hold it$/);
  const aside = inDir(r).filter((f) => f.startsWith('turbo-aside-'));
  assert.deepEqual(aside.map((f) => f.replace(/\d{8}T\d{6}Z/, 'AT')), ['turbo-aside-AT-index.lock', 'turbo-aside-AT-next-index-4240.lock']);
  assert.equal(got.aside, aside[0]);
  assert.equal(fs.readFileSync(path.join(path.dirname(r.file), aside[0]), 'utf8'), 'DIRC');
  assert.deepEqual(inDir(r).filter((f) => f.startsWith('next-index-')), ['next-index-4236.lock', 'next-index-4252.lock']);
  // an empty one holds nothing to keep
  const empty = lockRig({ ageMs: 5 * MIN });
  assert.deepEqual([empty.free().aside ?? null, inDir(empty)], [null, []]);
  // a young one is waited for as an empty one is, but not while a git runs that may be at work in it: its hooks may take long
  const young = lockRig({ ageMs: 10000, text: 'DIRC' });
  assert.equal(young.free().gone, true);
  assert.ok(young.waited() >= GIT_LIMIT_MS - 10000, String(young.waited()));
  const held = lockRig({ ageMs: 10000, text: 'DIRC', tables: [rows([77, 'git commit -m x'])] });
  assert.match(held.free({ cannotHold: () => new Set() }).why, /^it is not empty \(4 bytes\) and younger than turbo's own time limit/);
  assert.deepEqual([held.there(), held.waited() < 20000], [true, true]);
});

// (Windows alone keeps the time a program was started as it was then)
test('Windows is asked about the gits left with the birth of the lock, so that one hours older is not taken for its maker', () => {
  const asked = [];
  const r = lockRig({ ageMs: 5 * MIN, tables: [rows([77, 'git commit -m x'])] });
  const got = r.free({ platform: 'win32', cannotHold: (pids, born) => {
    asked.push([pids, born]);
    return new Set(pids);
  } });
  assert.equal(got.gone, true);
  assert.deepEqual([asked.length, asked[0][0]], [1, [77]]);
  assert.ok(Math.abs(asked[0][1] - (Date.now() - 5 * MIN)) < 60000, String(asked[0][1]));
});

test('gitsMs: the gits that may hold it are waited for; the lock goes once none of them runs', () => {
  const [a, b, c] = [[5, 'git commit'], [6, 'git status'], [7, 'git add y']];
  const o = { ageMs: 5 * MIN, tables: [rows(a, b), rows(a, b), rows(a, c), rows(c)] };
  assert.equal(lockRig(o).free().gone, false);
  const r = lockRig(o);
  assert.equal(r.free({ gitsMs: 30000 }).gone, true);
  assert.ok(r.waited() >= 24000 && r.waited() < 30000, String(r.waited()));
  const long = lockRig({ ageMs: 5 * MIN, tables: [rows(a)] });
  assert.match(long.free({ gitsMs: 30000 }).why, /git commit \(pid 5\)/);
});

// the run that made it is over (clearCutGit): neither its age nor what stands in it matters, a living git still does
test('with the run that made it over, a young lock with something in it goes, and never a living git\'s', () => {
  const r = lockRig({ ageMs: 1000, text: 'DIRC' });
  assert.match(r.free({ limitMs: 0 }).removed, /^4 bytes, /);
  const held = lockRig({ ageMs: 1000, text: 'DIRC', tables: [rows([77, 'git commit'])] });
  assert.equal(held.free({ limitMs: 0 }).gone, false);
  assert.equal(held.there(), true);
});

test('gitVerb: git by name or path, quoted or not; no other program', () => {
  for (const [cmd, verb] of [
    ['git add -- x', 'add'], ['"C:\\Program Files\\Git\\cmd\\git.exe" -C "C:/a b" -c core.x=1 commit -m x', 'commit'], ['/usr/bin/git --no-pager log', 'log'],
    ['/Applications/A Git App.app/Contents/git/bin/git status', 'status'], ['git-remote-https origin', 'remote-https'], ['git', '?'],
    ['bash -c "git add"', null], ['node C:/git/x.js', null], ['vim /home/me/git', null], ['C:\\Windows\\explorer.exe C:\\work\\git', null], ['[System]', null], ['', null],
  ]) assert.equal(gitVerb(cmd), verb, cmd);
});

// the real list of this machine: a living program under a git's name is seen in it (node, named git, that only waits)
test('the machine\'s own process list shows a git that lives', { timeout: 120000 }, async (t) => {
  const dir = tmpDir('git-bin');
  const bin = path.join(dir, process.platform === 'win32' ? 'git.exe' : 'git');
  try {
    fs.linkSync(process.execPath, bin);
  } catch {
    fs.copyFileSync(process.execPath, bin);
  }
  const child = spawn(bin, ['-e', 'setTimeout(() => {}, 100000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((resolve, reject) => {
    child.on('spawn', resolve);
    child.on('error', reject);
  });
  const table = processTable();
  if (!table) return t.skip('no process list on this machine');
  assert.ok(gitVerb(table.rows.find((x) => x.pid === child.pid)?.cmd), JSON.stringify(table.rows.find((x) => x.pid === child.pid)));
  const file = path.join(dir, 'index.lock');
  fs.writeFileSync(file, '');
  const got = freeIndexLock(file, { limitMs: 0, lookMs: 20 });
  assert.deepEqual([got.gone, fs.existsSync(file)], [false, true], JSON.stringify(got));
  assert.match(got.why, /a git that may hold it still runs/);
});
