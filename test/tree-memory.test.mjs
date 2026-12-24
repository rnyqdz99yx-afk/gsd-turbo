import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { canReadTree, treeMemory } from '../lib/tree-memory.mjs';
import { tmpDir } from './helpers/tmp.mjs';

// v0.13.1 (#39): what a test run's tree asked for and holds (lib/tree-memory.mjs), from made-up tables of the two forms the
// real ones have (Get-CimInstance on Windows 11; /proc of a Linux 6.18 kernel).
const MB = 1024 * 1024;
const windows = (text, seen = []) => ({
  platform: 'win32',
  exec: (cmd, args, opts, done) => {
    seen.push({ cmd, args, opts });
    if (text instanceof Error) done(text);
    else done(null, text);
  },
});

test('Windows: the run\'s own tree by parent pids, asked and in RAM; a stranger, and an older process whose parent\'s pid was reused, are left out', async () => {
  const rows = [
    // pid parent born asked resident
    `4 0  ${50 * MB} ${1 * MB}`, // the system: no time of birth
    `100 7 1000 ${40 * MB} ${60 * MB}`, // the run: its shared pages (60 in RAM, 40 of its own) count once, as its own 40
    `200 100 1001 ${9000 * MB} ${3000 * MB}`, // a child that grew: 3000 of its 9000 still in RAM
    `300 200 1002 ${10 * MB} ${5 * MB}`,
    `400 200 900 ${7000 * MB} ${7000 * MB}`, // older than 200: its parent was another process with that pid
    `500 7 1001 ${8000 * MB} ${8000 * MB}`, // not of this run
    '',
  ].join('\r\n');
  const seen = [];
  assert.deepEqual(await treeMemory(100, windows(rows, seen)), { asked: 9050 * MB, resident: 3045 * MB });
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0].cmd, seen[0].opts.windowsHide, seen[0].opts.timeout], ['powershell.exe', true, 30000]);
});

test('Windows: what is known to be of the run though no parent pid leads there counts too, with all it started, each once (#64)', async () => {
  const rows = [
    `100 7 1000 ${40 * MB} ${40 * MB}`, // the run: its shell
    `300 299 1005 ${10 * MB} ${10 * MB}`, // npm, whose own parent has gone
    `400 300 1006 ${9000 * MB} ${3000 * MB}`, // the runner below it
    `500 7 1001 ${8000 * MB} ${8000 * MB}`, // not of this run
    '',
  ].join('\r\n');
  assert.deepEqual(await treeMemory(100, windows(rows)), { asked: 40 * MB, resident: 40 * MB });
  assert.deepEqual(await treeMemory(100, { ...windows(rows), more: [100, 300, 400, 999] }), { asked: 9050 * MB, resident: 3050 * MB });
});

test('a table that cannot be read, or without the run in it, tells nothing', async () => {
  assert.equal(await treeMemory(100, windows(new Error('timed out'))), null);
  assert.equal(await treeMemory(100, windows('')), null);
  assert.equal(await treeMemory(100, windows(`7 1 1000 ${MB} ${MB}`)), null);
  assert.equal(await treeMemory(100, { platform: 'linux', proc: path.join(tmpDir('no-proc'), 'none') }), null);
  assert.equal(await treeMemory(100, { platform: 'darwin' }), null);
  assert.deepEqual(['win32', 'linux', 'darwin'].map((p) => canReadTree(p)), [true, true, false]);
});

test('Linux: the command\'s process group from /proc, shared pages once, swapped pages as asked', async () => {
  const proc = tmpDir('proc');
  const put = (pid, name, group, files) => {
    fs.mkdirSync(path.join(proc, String(pid)));
    fs.writeFileSync(path.join(proc, String(pid), 'stat'), `${pid} (${name}) S 1 ${group} ${group} 34817 236893 4194304 33 0 0 0 0 0 0 0 20 0 1 0\n`);
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(proc, String(pid), f), text);
  };
  const rollup = (pss, swap) => `6535b8e87000-7ffefa4fe000 ---p 00000000 00:00 0                          [rollup]\nRss:              999999 kB\nPss:              ${String(pss).padStart(6)} kB\nPss_Dirty:            48 kB\nPss_Anon:             48 kB\nSwap:             999999 kB\nSwapPss:          ${String(swap).padStart(6)} kB\nLocked:                0 kB\n`;
  put(100, 'node', 100, { smaps_rollup: rollup(1000, 0) });
  put(101, 'a (b) c 7 7', 100, { smaps_rollup: rollup(2000, 5000) });
  put(102, 'gone', 100, {}); // ended between the two reads
  put(200, 'other', 200, { smaps_rollup: rollup(9000, 9000) });
  fs.writeFileSync(path.join(proc, 'meminfo'), 'MemTotal: 1 kB\n');
  assert.deepEqual(await treeMemory(100, { platform: 'linux', proc }), { asked: 8000 * 1024, resident: 3000 * 1024 });
});
