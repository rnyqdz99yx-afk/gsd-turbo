import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildSettings, loadConfig, phaseGap } from './config.mjs';
import { attendMark } from './attend.mjs';
import { readProgress } from './phase-progress.mjs';
import { findPhaseDir, phaseArtifacts } from './phase-files.mjs';
import { buildStateFile, planGraph } from './build-queue.mjs';
import { gsdCoreDir, locksDir, logsDir, runDir } from './paths.mjs';
import { readSlotRecord, slotPaths } from './slots.mjs';
import { readVersion } from './gsd.mjs';
import { gsdUsable } from './contract.mjs';
import { processAlive } from './merge-lock.mjs';
import { ensureDir, readJson, readJsonState, writeJsonAtomic } from './fsx.mjs';
import { withFileLock } from './questions.mjs';
import { sessionFreeEnv } from './claude.mjs';
import { telegramVars } from './telegram-env.mjs';
import { killTree } from './headless.mjs';
import { maskSecrets } from './secrets.mjs';
import { beatLate } from './liveness.mjs';
import { processTable } from './daemon-probe.mjs';

// Stage 6 B4 (spec §6.1, §6.6, §6.8): the supervisor's side of the build path. Which phases may take it, one runner
// per phase (a lock file with a heartbeat), the detached `turbo-run build N` and the end of its process tree.

export const RUNNER_BEAT_MS = 60000;
export const RUNNER_STALE_MS = 5 * 60000;
// how long a live process under an old beat has for its next one: one beat, and half of one for a late timer
export const LATE_BEAT_MS = 1.5 * RUNNER_BEAT_MS;
export const runnerFile = (root, phase) => path.join(locksDir(root), `build-run-p${phase}.json`);
export const buildLogFile = (root, phase) => path.join(logsDir(root), `build-p${phase}.log`);
const BIN = fileURLToPath(new URL('../bin/turbo-run.mjs', import.meta.url));
const RUNNER_RE = /^build-run-p(.+)\.json$/;
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// processAlive (lib/merge-lock.mjs): a zombie is gone; exported here as well (B4's interface)
export { processAlive };

// GSD's own commit_docs switch: false means GSD commits no plans. The config file's own false (nested or top level),
// or what GSD's config-get prints: from GSD 1.22 the value GSD resolves, where a gitignored .planning/ with no value of
// the project's, sub-repositories or the global defaults turn it off too (seen on 1.24); before 1.22 the file's value
// again. A config-get that fails changes nothing.
function commitDocsOff(root, core) {
  const cfg = readJson(path.join(root, '.planning', 'config.json'), null);
  if (isObj(cfg) && (cfg.planning?.commit_docs === false || cfg.commit_docs === false)) return true;
  try {
    const out = execFileSync(process.execPath, [path.join(core, 'bin', 'gsd-tools.cjs'), 'config-get', 'commit_docs', '--default', 'true', '--raw', '--cwd', root], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 30000 });
    return String(out).trim().replace(/^"(.*)"$/, '$1') === 'false';
  } catch {
    return false;
  }
}

function tracked(root, rel) {
  try {
    return String(execFileSync('git', ['ls-files', '--', rel], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 30000 })).trim() !== '';
  } catch {
    return false;
  }
}

// spec §6.8: whether phase <N> runs the build path, and why not. A phase that started on it stays on it.
// -> { build: boolean, why: string }
export function buildPathFor(root, phase, opts = {}) {
  const no = (why) => ({ build: false, why });
  if (fs.existsSync(buildStateFile(runDir(root), phase))) return { build: true, why: 'started on the build path' };
  let settings;
  try {
    settings = buildSettings(opts.config ?? loadConfig(root));
  } catch (err) {
    return no(String(err?.message ?? err));
  }
  if (!settings.enabled) return no('build.enabled is false');
  if (attendMark(root, phase)) return no(`phase ${phase} is attended`);
  // spec §6.8: a phase /turbo-phase began finishes there (its step record has a done step)
  if (readProgress(root, phase).done.length) return no(`phase ${phase} started on the lean path (/turbo-phase): it finishes there`);
  const core = 'core' in opts ? opts.core : gsdCoreDir(root);
  if (!core) return no('gsd-core not found');
  // a GSD newer than the tested range is taken by what turbo reads from it, as doctor does (lib/contract.mjs)
  const usable = (opts.gsdUsable ?? gsdUsable)(core, root);
  if (!usable.ok) return no(usable.cls === 'newer' ? `gsd-core ${usable.detail}` : `gsd-core ${readVersion(core) || '(no version)'} is outside the tested range`);
  if (commitDocsOff(root, core)) return no('GSD commit_docs is false: the build path commits plans and summaries');
  if (tracked(root, '.gitmodules')) return no('the project has git submodules: the build path does not build inside them');
  const dir = findPhaseDir(root, phase);
  const plans = dir ? phaseArtifacts(dir).plans : [];
  const open = plans.filter((p) => !p.hasSummary).map((p) => p.id);
  if (open.length && !settings.adoptPlans) {
    return no(`phase ${phase} has GSD plans without a summary (${open.join(', ')}): the lean path finishes them (build.adopt_plans: true lets the build path take them)`);
  }
  if (plans.length) {
    try {
      planGraph(root, phase);
    } catch (err) {
      if (/depends_on cycle/.test(String(err?.message))) return no(String(err.message));
    }
  }
  return { build: true, why: '' };
}

export function runnerOf(root, phase) {
  const rec = readJson(runnerFile(root, phase), null);
  return isObj(rec) && Number.isInteger(rec.pid) ? rec : null;
}

// A runner record whose process runs and whose heartbeat is fresh (Windows reuses pids: the beat decides). v0.13.3: a beat
// from ahead of now is no fresh one either (a clock set back, a record that came with a clone), as for the supervisor.
export function runnerAlive(rec, { now = Date.now(), alive = processAlive, staleMs = RUNNER_STALE_MS } = {}) {
  if (!isObj(rec) || !Number.isInteger(rec.pid) || rec.pid < 1) return false;
  const beat = Date.parse(rec.beat);
  return Number.isFinite(beat) && Math.abs(now - beat) <= staleMs && alive(rec.pid);
}

// v0.13.2: the same, asked by a process that looks again and again (the supervisor, attend's wait): a living pid under an
// old beat had no time for its next one yet when the machine has just woken (lib/liveness.mjs beatLate), and counts as
// alive for that long. Without it the supervisor started a second build in the checkout the first one worked in.
export function runnerLives(file, rec, { now = Date.now(), alive = processAlive } = {}) {
  if (runnerAlive(rec, { now, alive })) return true;
  return isObj(rec) && Number.isInteger(rec.pid) && rec.pid > 0 && alive(rec.pid) && beatLate(`${file}|${rec.pid}|${rec.beat}`, { now, lateMs: LATE_BEAT_MS });
}
// Whether this pid is a `turbo-run build N`, by its command line (launchBuild, or the owner's own): what tells a build that
// no longer beats from another process that has its pid by now. Costs a process on Windows: asked only when the beat is old.
const isBuildProcess = (pid, phase, table = processTable) => Boolean(table()?.rows.some((r) => r.pid === pid && /turbo-run(?:\.mjs)?"? build /.test(r.cmd) && `${r.cmd} `.includes(` build ${phase} `)));

// v0.13.3: asked before a stop ends a build by its record: whether the process table knows the pid as another program. A
// table that cannot be read says nothing, and the beat stands.
export function strangersPid(pid, phase, { table = processTable } = {}) {
  const t = table();
  return Boolean(t?.rows.some((r) => r.pid === pid)) && !isBuildProcess(pid, phase, () => t);
}

// One `build N` per phase: the runner record locks/build-run-p<N>.json { pid, token, startedAt, beat }, taken when it
// is missing, unreadable, its pid dead, or its beat older than staleMs. An unref'ed heartbeat rewrites beat while the
// record holds this token. -> { release(), beat(), record } | { busy: { pid, startedAt, beat } }
// #42: file names another record by the same rule (doctor --full-test's run, lib/doctor-full-test.mjs); runningBuilds
// never lists one whose name is not build-run-p<N>.json
// beat (v0.13.4): the heartbeat now, for a holder about to wait on its own loop, where no timer runs
// v0.13.2: a holder that lives under an old beat (the machine slept, this very process may be what woke first) is given one
// beat and a half to beat again before it is replaced: two builds never hold one phase. And a holder whose record is gone
// or carries another token by its next beat has lost the phase: onLost, once (lib/build.mjs openBuild ends the build).
export function claimRunner(root, phase, { now = () => Date.now(), alive = processAlive, beatMs = RUNNER_BEAT_MS, staleMs = RUNNER_STALE_MS, file = runnerFile(root, phase), onLost = null } = {}) {
  const locked = () => new Error(`the runner record ${file === runnerFile(root, phase) ? `of phase ${phase}` : path.basename(file)} stayed locked (${path.basename(file)}.lock)`);
  const under = (fn) => withFileLock(`${file}.lock`, fn, { waitMs: 10000, staleMs: 60000, locked });
  const token = `${process.pid}-${randomUUID()}`;
  const stamp = () => new Date(now()).toISOString();
  // (looks counted, never the clock: the machine may sleep again)
  let looks = 15;
  const take = () => under(() => {
    const read = readJson(file, null);
    const rec = isObj(read) && Number.isInteger(read.pid) ? read : null;
    if (rec && runnerAlive(rec, { now: now(), alive, staleMs })) return { busy: { pid: rec.pid, startedAt: rec.startedAt ?? null, beat: rec.beat ?? null } };
    if (rec && looks > 0 && rec.pid > 0 && rec.pid !== process.pid && alive(rec.pid)) return null;
    const record = { pid: process.pid, token, startedAt: stamp(), beat: stamp() };
    writeJsonAtomic(file, record);
    return { record };
  });
  let taken = take();
  while (!taken) {
    sleepSync(beatMs / 10);
    looks -= 1;
    taken = take();
  }
  if (taken.busy) return taken;
  const holds = () => readJson(file, null)?.token === token;
  const giveSign = () => {
    let lost = false;
    try {
      under(() => {
        const read = readJsonState(file);
        // a record that cannot be read for a moment is no loss: again at the next beat
        if (read.state === 'damaged') return;
        if (read.value?.token !== token) lost = true;
        else writeJsonAtomic(file, { ...read.value, beat: stamp() });
      });
    } catch {
      // again at the next beat
    }
    if (!lost) return;
    clearInterval(timer);
    if (!released) onLost?.();
  };
  const timer = setInterval(giveSign, beatMs);
  timer.unref();
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    clearInterval(timer);
    try {
      under(() => {
        if (holds()) fs.rmSync(file, { force: true });
      });
    } catch {
      // a held lock: the record goes stale by itself
    }
  };
  return { release, beat: giveSign, record: taken.record };
}

// #42: the record turbo-run doctor --full-test holds while its run goes (lib/doctor-full-test.mjs, by claimRunner's rule;
// named here so that turbo-run update reads it without loading that file). -> the record when its holder lives | null
export const doctorRunFile = (root) => path.join(locksDir(root), 'doctor-run.json');
export function doctorRunAlive(root, opts = {}) {
  const rec = readJson(doctorRunFile(root), null);
  return runnerAlive(rec, opts) ? rec : null;
}

// The phases whose runner is alive: [{ phase, pid }]. Asked once by a command (stop, update, doctor), which cannot wait for
// a late beat as the supervisor does: a living pid under an old beat counts when its command line is that build's, or
// `turbo-run stop` just after the machine woke said «stopped» and the build went on.
export function runningBuilds(root) {
  let names = [];
  try {
    names = fs.readdirSync(locksDir(root));
  } catch {
    return [];
  }
  return names.map((n) => RUNNER_RE.exec(n)?.[1]).filter(Boolean).map((phase) => ({ phase, rec: runnerOf(root, phase) }))
    .filter(({ phase, rec }) => runnerAlive(rec) || (rec && processAlive(rec.pid) && isBuildProcess(rec.pid, phase))).map(({ phase, rec }) => ({ phase, pid: rec.pid }));
}

// `turbo-run build N --project <cwd>` detached, its output appended to logs/build-p<N>.log; --resume when asked or
// when the phase's build state exists (a run without it refuses an existing state). -> { pid }
export function launchBuild({ root, phase, cwd = root, controlRoot = null, resume = false, script = BIN, node = process.execPath }) {
  ensureDir(logsDir(root));
  const resumeArg = resume || fs.existsSync(buildStateFile(runDir(root), phase)) ? ['--resume'] : [];
  // TURBO_BUILD_LAUNCHED: a stop of the owner from now on is this build's, also before its own first line (lib/build.mjs holdOf)
  // (telegramVars: a build sends its own notices)
  const env = { ...sessionFreeEnv(), ...telegramVars(), TURBO_BUILD_LANE: '1', TURBO_BUILD_LAUNCHED: new Date().toISOString(), ...(controlRoot ? { TURBO_CONTROL_ROOT: controlRoot } : {}) };
  delete env.NODE_TEST_CONTEXT;
  const fd = fs.openSync(buildLogFile(root, phase), 'a');
  try {
    const child = spawn(node, [script, 'build', String(phase), '--project', cwd, ...resumeArg], { cwd, env, detached: true, windowsHide: true, stdio: ['ignore', fd, fd] });
    child.on('error', () => {}); // a spawn failure shows as a dead pid
    child.unref();
    return { pid: child.pid };
  } finally {
    fs.closeSync(fd);
  }
}

// Ends the build's process tree and waits up to waitMs for it to go; throws when it survives.
export function stopBuild({ pid }, { waitMs = 5000, kill = killTree, alive = processAlive } = {}) {
  kill(pid);
  const until = Date.now() + waitMs;
  while (alive(pid)) {
    if (Date.now() >= until) throw new Error(`build pid ${pid} did not stop`);
    sleepSync(100);
  }
}

// What the supervisor calls for build lanes (lib/supervisor.mjs ctx.deps.build). now, alive, table, end: the tests'.
export function buildLaneDeps(root, config, { now = Date.now, alive: pidLives = processAlive, table, end = (pid) => stopBuild({ pid }) } = {}) {
  const lives = (phase, rec) => runnerLives(runnerFile(root, phase), rec, { now: now(), alive: pidLives });
  return {
    pathFor: (phase) => buildPathFor(root, phase, { config }),
    launch: (o) => launchBuild({ root, ...o }),
    // the runner's beat once it has claimed the phase (another pid's record counts by its own beat), a late one included
    // (runnerLives); before that, a pid launched less than RUNNER_STALE_MS ago
    alive(lane) {
      const rec = runnerOf(root, lane.phase);
      if (rec && lives(lane.phase, rec)) return true;
      if (rec && rec.pid === lane.pid) return false;
      const launched = Date.parse(lane.launchedAt);
      return Number.isInteger(lane.pid) && lane.pid > 0 && Number.isFinite(launched) && now() - launched < RUNNER_STALE_MS && pidLives(lane.pid);
    },
    // only the build's own process: its runner record names the pid and beats, it was launched less than RUNNER_STALE_MS
    // ago, or its command line says so (Windows reuses pids: a lane ended hours ago never names a stranger's process).
    // The last (v0.13.2) is a build that hangs: it goes before the next one starts in its checkout
    stop(lane) {
      if (!Number.isInteger(lane.pid) || lane.pid < 1 || !pidLives(lane.pid)) return;
      const rec = runnerOf(root, lane.phase);
      const launched = Date.parse(lane.launchedAt);
      const ours = (rec?.pid === lane.pid && runnerAlive(rec, { now: now(), alive: pidLives })) || (Number.isFinite(launched) && now() - launched < RUNNER_STALE_MS);
      if (ours || isBuildProcess(lane.pid, lane.phase, table)) end(lane.pid);
    },
    running(phase) {
      const rec = runnerOf(root, phase);
      return rec && lives(phase, rec) ? rec.pid : null;
    },
    // v0.13.2: the last error a build wrote to its log before it ended (near its end, masked), '' without one: why a build
    // that ends at each start makes no progress
    lastError(phase) {
      try {
        const buf = fs.readFileSync(buildLogFile(root, phase));
        const line = buf.subarray(Math.max(0, buf.length - 8192)).toString('utf8').split(/\r?\n/).filter((l) => /^\w*Error(?: \[\w+\])?: /.test(l)).at(-1);
        return line ? maskSecrets(line).slice(0, 200) : '';
      } catch {
        return '';
      }
    },
    // the phase began on the build path (its run/build-p<N>.json exists)
    started: (phase) => fs.existsSync(buildStateFile(runDir(root), phase)),
  };
}

// #57 (v0.13.2): what turbo-run status says when a phase that is on works with other settings than the main checkout has
// now: the ones it keeps until it takes the main branch in, and the ones its running build takes at its next start.
// -> [{ phase, slot, kept, waits }]
export function settingsApart(root, config) {
  const out = [];
  let slots = [];
  try {
    slots = slotPaths(root, config);
  } catch { /* no slots */ }
  for (const slot of slots) {
    const job = readSlotRecord(slot)?.job;
    if (job?.kind !== 'phase' || job.state !== 'active') continue;
    const phase = String(job.phase);
    try {
      const running = runnerAlive(runnerOf(root, phase));
      const gap = phaseGap(slot, config, running ? readJson(buildStateFile(runDir(root), phase), null)?.settings ?? null : null);
      if (gap.kept.length || gap.waits.length) out.push({ phase, slot, ...gap });
    } catch { /* a config that cannot be read: its own command says so */ }
  }
  return out;
}
const APART = {
  en: {
    kept: (p, keys) => `phase ${p} keeps its own ${keys}: the main folder has other values now, and they reach the phase when it takes in the main branch at its end`,
    waits: (p, keys) => `phase ${p} still builds with ${keys}: it takes the main folder's values at its next start`,
    one: (x) => `${x.key} ${x.a ?? 'not set'} (now ${x.b ?? 'not set'})`,
  },
  ru: {
    kept: (p, keys) => `фаза ${p} держит свои ${keys}: в основной папке теперь другие значения, до фазы они дойдут, когда она в конце возьмёт к себе основную ветку`,
    waits: (p, keys) => `фаза ${p} пока собирается с ${keys}: значения из основной папки она возьмёт при следующем запуске`,
    one: (x) => `${x.key} ${x.a ?? 'не задано'} (теперь ${x.b ?? 'не задано'})`,
  },
};
export function apartLines(list, lang) {
  const T = APART[lang === 'ru' ? 'ru' : 'en'];
  return list.flatMap(({ phase, kept, waits }) => [...(waits.length ? [T.waits(phase, waits.map(T.one).join(', '))] : []), ...(kept.length ? [T.kept(phase, kept.join(', '))] : [])]);
}

// attend N of a build phase: waits until no runner of the phase is alive (the build paused: no new dispatch, running
// sessions finished and merged). -> { paused }
export async function waitBuildPaused(root, phase, { timeoutMs, pollMs = 2000, out = () => {} } = {}) {
  const until = Date.now() + timeoutMs;
  let said = false;
  for (;;) {
    if (!runnerLives(runnerFile(root, phase), runnerOf(root, phase))) return { paused: true };
    if (!said) {
      out(`phase ${phase}: the build pauses: it finishes its running sessions first`);
      said = true;
    }
    if (Date.now() >= until) return { paused: false };
    await sleep(pollMs);
  }
}
