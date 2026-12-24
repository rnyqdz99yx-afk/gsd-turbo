import fs from 'node:fs';
import { execFile } from 'node:child_process';

// v0.13.1 (#39: a hung test grew to 18.7 GB and held the machine until the time limit): the memory of a process and
// everything it started, for lib/tree-timeout.mjs, which asks only while the machine itself is short of memory.
// - asked: the memory the tree's processes asked for and got, wherever it is now (RAM or the page file, swap);
// - resident: how much of it is in RAM.
// Two numbers, because neither alone tells a run that eats the machine: Windows counts as asked what a process never
// touched (a library that reserves gigabytes in each of ten workers), and moves a growing process's older pages out of
// RAM, so resident alone stays low. Shared pages are never counted once per process: ten workers of one program would
// add up to memory nobody uses.
// Windows: one Get-CimInstance call through a hidden PowerShell (half a second for 360 processes), the way lib/worktrees.mjs
// reads its parents; the tree by parent pids, as taskkill /T follows them, a child older than its parent left out
// (Windows reuses the pid of a dead parent). Linux: /proc, the command's process group, which is what the wrapper ends.
// Elsewhere null: on macOS Node's free memory is only the pages nobody ever used (little on a healthy Mac), and ps does
// not count what macOS compressed, so nothing cheap tells either number there.
// -> { asked, resident } in bytes | null (it cannot be told: the caller then ends nothing)
const WIN_TABLE = 'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,PrivatePageCount,WorkingSetSize | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CreationDate.Ticks) $($_.PrivatePageCount) $($_.WorkingSetSize)" }';

export const canReadTree = (platform = process.platform) => platform === 'win32' || platform === 'linux';

// more (v0.13.3, #64): pids known to belong to the tree though no parent pid leads there (lib/win-job.mjs members): below Git Bash
// that was every process of the tests, and this limit never saw what they took
export async function treeMemory(pid, { platform = process.platform, exec = execFile, proc = '/proc', more = [] } = {}) {
  try {
    const rows = platform === 'win32' ? await windowsTree(pid, { exec, more }) : platform === 'linux' ? linuxGroup(pid, proc) : [];
    // the command itself is in its own tree: no row means the table was not read
    return rows.length ? { asked: rows.reduce((n, r) => n + r.asked, 0), resident: rows.reduce((n, r) => n + r.resident, 0) } : null;
  } catch {
    return null;
  }
}

function windowsTable(exec) {
  return new Promise((resolve, reject) => {
    exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_TABLE], { encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 16 * 1024 * 1024 }, (err, out) => (err ? reject(err) : resolve(String(out))));
  });
}

// The processes of a tree: [{ pid, parent, born (ticks), asked, resident }], parents first; [] when root is not in the table
export async function windowsTree(root, { exec = execFile, more = [] } = {}) {
  const all = new Map();
  for (const line of (await windowsTable(exec)).split(/\r?\n/)) {
    const m = /^(\d+) (\d+) (\d*) (\d+) (\d+)$/.exec(line.trim());
    if (m) all.set(Number(m[1]), { pid: Number(m[1]), parent: Number(m[2]), born: BigInt(m[3] || 0), asked: Number(m[4]), resident: Math.min(Number(m[4]), Number(m[5])) });
  }
  const tree = all.has(root) ? [root, ...more.filter((x) => x !== root && all.has(x))].map((x) => all.get(x)) : [];
  const seen = new Set([root, ...more]);
  for (const p of tree) {
    for (const c of all.values()) {
      if (c.parent !== p.pid || seen.has(c.pid) || c.born < p.born) continue;
      seen.add(c.pid);
      tree.push(c);
    }
  }
  return tree;
}

function linuxGroup(group, proc) {
  const rows = [];
  for (const id of fs.readdirSync(proc)) {
    if (!/^\d+$/.test(id)) continue;
    try {
      // pid (name) state parent group …: the name may hold spaces and brackets
      const stat = fs.readFileSync(`${proc}/${id}/stat`, 'utf8');
      if (Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]) !== group) continue;
      const text = fs.readFileSync(`${proc}/${id}/smaps_rollup`, 'utf8');
      const kB = (key) => Number(new RegExp(`^${key}:\\s+(\\d+) kB$`, 'm').exec(text)?.[1] ?? 0) * 1024;
      rows.push({ asked: kB('Pss') + kB('SwapPss'), resident: kB('Pss') });
    } catch { /* ended meanwhile */ }
  }
  return rows;
}
