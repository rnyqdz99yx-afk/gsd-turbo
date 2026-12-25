import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawn as nodeSpawn } from 'node:child_process';
import { windowsTree } from './tree-memory.mjs';

// v0.13.3 (#64: a test run was ended at its time limit, the log said so, and the runner worked on for three minutes): on Windows a
// process keeps the pid of its parent and nothing else of it. Git Bash starts a program through a copy of itself that is gone a
// moment later, so below `bash -c "npm test"` no parent pid leads from the shell to npm: taskkill /T ends two shells, and the
// tests go on. The same for whatever a run starts through a process that ends. A Windows job object has no such gap: every
// process started in it belongs to it, whoever its parent was, and nothing else does (no pid is compared, so none that Windows gave
// to somebody else's process can be meant).
// Node cannot make one; one hidden PowerShell holds it for the run (half a second to start, beside the run's own start).
// lib/tree-timeout.mjs asks for it for a test run; the run joins it when its tests start (joinRun), so the services its
// lanes.preflight started stay outside: they are for the next run too.
// The job ends what is in it when its last handle goes (KILL_ON_JOB_CLOSE): a build that is stopped, or crashes, takes its test
// run along. Let go of first (free), it leaves what the tests started and left running, as before. A process ended so has exit
// code 0 to whoever waits for it: a run whose holder did not answer free() to the end is never a green one.
export const JOIN_ENV = 'TURBO_TREE_JOIN';
const START_MS = 20000; // for PowerShell on a loaded machine; without an answer the run goes on without a job
const END_MS = 10000; // for the processes to be gone once they were ended
// one that never answers costs that time once a build: the wrapper leaves this note (why: silent, or gone), and the next one asks
// for no job
export const NO_JOB = path.join(os.tmpdir(), `turbo-no-job-${process.pid}-${Math.round(performance.timeOrigin)}`);
// what the last line of a run says whose job went before its end (lib/build-queue.mjs treeTimedOut reads it)
export const JOB_GONE = 'what held the processes of this run together has gone';
// v0.13.4: said once in the build's log, after the test run that found it out; before, nothing told why the first run took 20 s
// longer, and why a run that is ended may leave something running. -> the line, null when there is nothing (new) to say
const WHY_NO_JOB = {
  silent: `PowerShell did not answer within ${START_MS / 1000} s`,
  gone: 'the PowerShell that held the last test run together was ended before the run was',
};
const said = new Set();
export function noJobLine(file = NO_JOB) {
  if (said.has(file)) return null;
  let why;
  try {
    why = fs.readFileSync(file, 'utf8').trim();
  } catch {
    return null; // no note: the runs have their job
  }
  said.add(file);
  return `warn: ${WHY_NO_JOB[why] ?? WHY_NO_JOB.silent}: the test runs of this build go on without a Windows job object. Their results count as before; a run that has to be ended may leave processes behind that Windows no longer links to it`;
}

const SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -Namespace Turbo -Name Job -MemberDefinition '
[DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr CreateJobObject(IntPtr security, string name);
[DllImport("kernel32.dll")] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
[DllImport("kernel32.dll")] public static extern bool TerminateJobObject(IntPtr job, uint code);
[DllImport("kernel32.dll")] public static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] info, int size);
[DllImport("kernel32.dll")] public static extern bool QueryInformationJobObject(IntPtr job, int kind, byte[] info, int size, IntPtr used);
'
$wide = [IntPtr]::Size -eq 8
$job = [Turbo.Job]::CreateJobObject([IntPtr]::Zero, $null)
function Limit([uint32]$flags) {
  $b = New-Object byte[] $(if ($wide) { 144 } else { 112 })
  [BitConverter]::GetBytes($flags).CopyTo($b, 16)
  [Turbo.Job]::SetInformationJobObject($job, 9, $b, $b.Length)
}
function Members {
  $b = New-Object byte[] 65536
  [void][Turbo.Job]::QueryInformationJobObject($job, 3, $b, $b.Length, [IntPtr]::Zero)
  $n = [BitConverter]::ToInt32($b, 4)
  for ($i = 0; $i -lt $n; $i++) { if ($wide) { [BitConverter]::ToInt64($b, 8 + 8 * $i) } else { [BitConverter]::ToInt32($b, 8 + 4 * $i) } }
}
$out = [Console]::Out
$out.WriteLine($(if (Limit 0x2000) { 'ready' } else { 'no job' }))
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $what, $id = $line -split ' '
  try {
    $say = 'no'
    if ($what -eq 'add') {
      if ([Turbo.Job]::AssignProcessToJobObject($job, [Diagnostics.Process]::GetProcessById([int]$id).Handle)) { $say = 'ok' }
    } elseif ($what -eq 'members') {
      $say = 'ok ' + (@(Members) -join ' ')
    } elseif ($what -eq 'end') {
      $until = [DateTime]::UtcNow.AddMilliseconds(${END_MS})
      do {
        [void][Turbo.Job]::TerminateJobObject($job, 1)
        Start-Sleep -Milliseconds 50
        $left = @(Members)
      } while ($left.Count -and [DateTime]::UtcNow -lt $until)
      $say = 'ok ' + (@($left | ForEach-Object { $p = Get-Process -Id $_ -ErrorAction SilentlyContinue; if ($p) { "$_ $($p.ProcessName)" } }) -join '|')
    } elseif ($what -eq 'free') {
      if (Limit 0) { $say = 'ok' }
    }
  } catch { $say = 'no' }
  $out.WriteLine($say)
}`;

// The job of one run. ready: whether it can be used. add(pid): that process and all it starts from now on are in it. end(): all of
// them ended, and looked for again -> what is still there, [«<pid> <name>»]. free(): the job lets go of them. Each answers null
// when the holder does not (any more).
// silent: called when no answer came in the time to start.
export function openJob({ spawn = nodeSpawn, startMs = START_MS, silent = () => {} } = {}) {
  const asked = [];
  let gone = false;
  let text = '';
  const lose = () => {
    gone = true;
    for (const done of asked.splice(0)) done(null);
  };
  const answer = (ms, late = () => {}) => new Promise((resolve) => {
    if (gone) return resolve(null);
    const timer = setTimeout(() => {
      lose();
      late();
    }, ms);
    asked.push((line) => {
      clearTimeout(timer);
      resolve(line);
    });
  });
  let child = null;
  try {
    child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SCRIPT], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    child.on('error', lose);
    child.on('exit', lose);
    child.stdin.on('error', lose);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      const lines = (text + d).split(/\r?\n/);
      text = lines.pop();
      for (const line of lines) asked.shift()?.(line);
    });
  } catch {
    lose();
  }
  const ready = answer(startMs, silent).then((line) => line === 'ready');
  const ask = async (line, ms = 5000) => {
    if (!(await ready) || gone) return null;
    const said = answer(ms);
    child.stdin.write(`${line}\n`);
    const [ok, ...rest] = (await said)?.split(' ') ?? [];
    return ok === 'ok' ? rest.join(' ') : null;
  };
  return {
    ready,
    add: async (pid) => (await ask(`add ${pid}`)) !== null,
    members: async () => (await ask('members'))?.split(' ').filter(Boolean).map(Number) ?? null,
    end: async () => (await ask('end', END_MS + 5000))?.split('|').filter(Boolean) ?? null,
    free: async () => (await ask('free', END_MS + 5000)) !== null,
  };
}

// The run's side (lib/test-changed.mjs), right before its tests start. A process of its own joins and starts them
// (lib/win-relay.mjs), one that has started nothing yet: Node puts what a process starts into a job of its own that ends with that
// process, and a job joined after that lies inside it. test-changed has asked git by then: with test-changed itself in the job, a
// daemon the tests left running on purpose was ended at the end of every run, a green one too (seen before the release).
// -> null: no wrapper asks, the tests are started as ever. false: the wrapper is gone, and nobody is left to end this run.
// Else (cmd, args, opts) => { code } | { error }, as spawnWait.
const RELAY = fileURLToPath(new URL('./win-relay.mjs', import.meta.url));
export async function joinRun(env = process.env) {
  if (!env[JOIN_ENV]) return null;
  const relay = nodeSpawn(process.execPath, [RELAY], { stdio: ['inherit', 'inherit', 'inherit', 'ipc'], windowsHide: true, detached: true });
  let take = () => {};
  let there = true;
  // (it went with its job: that is no green run, whatever exit code Windows gave it)
  const lose = () => {
    there = false;
    take({ code: 1 });
  };
  relay.on('error', lose);
  relay.on('disconnect', lose);
  relay.on('message', (r) => take(r));
  relay.unref();
  const joined = await new Promise((resolve) => {
    process.once('disconnect', () => resolve(false));
    process.once('message', () => resolve(true));
    try {
      process.send({ join: relay.pid }, (err) => err && resolve(false));
    } catch {
      resolve(false);
    }
  });
  if (process.connected) process.disconnect();
  if (!joined) {
    relay.kill();
    return false;
  }
  relay.channel?.unref();
  return async (cmd, args, opts) => {
    if (!there) return { code: 1 };
    relay.channel.ref();
    const r = await new Promise((resolve) => {
      take = resolve;
      relay.send({ cmd, args, opts }, (err) => err && lose());
    });
    relay.channel?.unref();
    return r;
  };
}

// Without a job (no PowerShell that may compile, a run that has not begun its tests): what Windows still links to pid by parent
// pids, each ended only while it is the very process the table named: its pid with its own time of birth, held open, for Windows gives
// a pid out again at once. (taskkill /T asks for no time: a child whose parent's old pid is this one's now would go too.)
// -> what is still there, [«<pid> <name>»] | null: the table could not be read
const END_LINKED = `foreach ($x in 'ROWS' -split ' ') {
  $id, $born = $x -split ':'
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if (-not $p) { continue }
  try {
    $null = $p.Handle
    if ([Math]::Abs($p.StartTime.Ticks - [long]$born) -gt 10000) { continue }
    $p.Kill()
    if (-not $p.WaitForExit(5000)) { "$id $($p.ProcessName)" }
  } catch { if (-not $p.HasExited) { "$id $($p.ProcessName)" } }
}`;
export async function endLinked(pid, { exec = execFile } = {}) {
  try {
    const rows = await windowsTree(pid, { exec });
    if (!rows.length) return null;
    return await new Promise((resolve) => {
      exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', END_LINKED.replace('ROWS', rows.map((r) => `${r.pid}:${r.born}`).join(' '))], { encoding: 'utf8', windowsHide: true, timeout: 60000 }, (err, out) => resolve(err ? null : String(out).split(/\r?\n/).filter(Boolean)));
    });
  } catch {
    return null;
  }
}
