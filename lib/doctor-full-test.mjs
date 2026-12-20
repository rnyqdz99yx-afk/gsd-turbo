import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS, buildSettings, fullEntries, loadConfig } from './config.mjs';
import { locksDir, logsDir } from './paths.mjs';
import { buildGit, removeSliceWorktree, runBaseTests, sliceWorktreePath } from './build-queue.mjs';
import { claimRunner, runningBuilds } from './build-lane.mjs';
import { distinctTests } from './build.mjs';
import { killTree } from './headless.mjs';
import { PREFLIGHT_FAILED, PREFLIGHT_STOP, preflightStopped } from './lane-env.mjs';

// #42 (point 3: a project whose test.full is red on this machine before a phase adds anything may stop at that phase's
// full test run; 0.11.24 says so once a build finds it): `turbo-run doctor --full-test` runs the tests once before a run
// starts. Only that command calls fullTestCheck, after doctor's own checks; doctor() itself, which turbo-run start runs,
// never does, and the bin loads this file only for --full-test.
//
// What it runs is the build path's phase-base run, called as the build calls it (lib/build.mjs baseRun:
// lib/build-queue.mjs runBaseTests with alone = build.flake_rerun, under build.timeout_min), at the commit HEAD names: a
// fresh detached worktree beside the slices' (<slots>/b/base-doctor), node_modules linked and the lanes.copy files copied
// as for a slice, this checkout's turbo config copied in as it is now, every test.full entry run full (TURBO_FULL=1
// turbo-run test-changed), the red test files once more alone, the worktree removed after; the logs in
// .planning/turbo/logs/doctor/ (never run/, whose entries say turbo ran in a project). So it is the run a build makes
// for its phase base on this commit; what the build does after it is not done here (lib/build.mjs baseRedOf: one run
// more after a fault of the machine, the dependencies made ready; red tests that fail on a package the lockfile names
// dropped). It is not a phase's own full run either, which runs in the lane's checkout
// (other files, in checkout mode no lanes.env) and, on the lean path (/turbo-phase), without build.timeout_min: a red
// here is a warning to look at, a green no promise.
//
// Nothing runs while doctor's mode is unsupported, outside a project, without a turbo config or a test.full, while this
// project's supervisor or a build runner of it is alive (their lanes run tests now: a run here tells nothing), or while
// another doctor --full-test of the project holds its record (locks/doctor-full-test.json, lib/build-lane.mjs
// claimRunner: a dead pid or a beat older than five minutes frees it). Ctrl+C or SIGTERM during the run ends the test
// process tree, removes the worktree, frees the record and exits 130 (143 for SIGTERM) through onInterrupt.
//
// -> { ok, lines: [{ name: 'full-test', ok, detail, warn? }] (doctor's check lines), fullTest: { ran, result, ok, detail,
// … } (the same facts for doctor --json) }. ok: false makes doctor --full-test exit 1. result: green | flaky (red only
// in tests that pass alone: ok) | red (tests that stay red) | whole (red as a whole, wholeRed) | timeout | cannot-start
// (exit 127) | preflight (lanes.preflight stopped it) | refused (a supervisor, a build or another doctor --full-test
// runs) | error (it could not run) | skipped (nothing to run: ok) | interrupted. ran: a test run finished (green, flaky,
// red, whole, timeout).
// deps (tests): baseTests, supervisorAlive (bin's heartbeat check), runningBuilds, claim (root -> claimRunner's answer),
// head (root -> sha | null when HEAD names no commit), now (ms), say (the line before the run), signals (on/off),
// kill (pid), removeWorktree (root -> removeSliceWorktree's answer), onInterrupt (result, exit code)
export const DOCTOR_WORKTREE = 'base-doctor';
export const DOCTOR_LOG_DIR = 'doctor';
export const doctorLockFile = (root) => path.join(locksDir(root), 'doctor-full-test.json');
const NAME = 'full-test';
const TIMEOUT_KEY = 'build.timeout_min';
const RAN = new Set(['green', 'flaky', 'red', 'whole', 'timeout']);
const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143 };

const firstLine = (err) => String(err?.message ?? err).split(/\r?\n/).find((l) => l.trim())?.trim() ?? 'unknown error';
// null: git's documented «no» (exit 1 of rev-parse --verify --quiet), HEAD names no commit; any other failure throws
const headOf = (root) => buildGit()(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { ok: true });
const took = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} min ${s % 60} s` : `${Math.floor(m / 60)} h ${m % 60} min`;
};
const listed = (ids, n = 3) => `${ids.slice(0, n).join('; ')}${ids.length > n ? `; and ${ids.length - n} more` : ''}`;
// what lib/build.mjs tellBaseRed and the base card say the owner can change
const waysOut = (config, one = false) => `give ${one ? 'the test what it needs' : 'the tests what they need'} on this machine (lanes.preflight, lanes.env, lanes.copy) or set a test.full that can be green (${config})`;
export const checkLine = (c) => `${!c.ok ? 'FAIL' : c.warn ? 'warn' : 'ok  '} ${c.name} ${c.detail}`;

function answer(result, ok, detail, facts = {}, extra = []) {
  const warn = result === 'skipped' || result === 'flaky';
  return {
    ok,
    lines: [{ name: NAME, ok, detail, ...(warn ? { warn: true } : {}) }, ...extra],
    fullTest: { ran: RAN.has(result), result, ok, detail, ...facts },
  };
}
const skip = (why) => answer('skipped', true, `not run: ${why}`);
const failed = (why, facts) => answer('error', false, `could not run: ${why}`, facts);

function preflightLine(log) {
  try {
    const line = fs.readFileSync(log, 'utf8').split(/\r?\n/).find((l) => PREFLIGHT_STOP.test(l.trim()));
    return line ? line.trim().replace(PREFLIGHT_STOP, '') : null;
  } catch {
    return null; // no log: the stop is said without its words
  }
}

function defaultInterrupt(res, code) {
  for (const l of res.lines) process.stderr.write(`${checkLine(l)}\n`);
  process.exit(code);
}

export async function fullTestCheck({ root, mode = null, deps = {} } = {}) {
  const d = {
    baseTests: runBaseTests,
    supervisorAlive: () => false,
    runningBuilds,
    claim: (r) => claimRunner(r, 'doctor', { file: doctorLockFile(r) }),
    head: headOf,
    now: Date.now,
    say: () => {},
    signals: process,
    kill: killTree,
    removeWorktree: (r) => removeSliceWorktree(r, { path: sliceWorktreePath(r, DOCTOR_WORKTREE), branch: null, deleteBranch: false }),
    onInterrupt: defaultInterrupt,
    ...deps,
  };
  // every way out is an answer, never a throw: doctor --json prints one JSON document whatever happens here
  try {
    return await check(root, mode, d);
  } catch (err) {
    return failed(firstLine(err));
  }
}

async function check(root, mode, d) {
  if (mode === 'unsupported') return skip('mode unsupported');
  if (!root) return skip('no project (.planning directory) found; run it inside a project whose turbo config sets test.full');
  const file = path.join(root, '.planning', 'turbo', 'config.json');
  if (!fs.existsSync(file)) return skip(`no turbo config (${file}); turbo-run init writes one: set test.full there to the command that runs every test, then run doctor --full-test again`);
  const config = loadConfig(root);
  // loadConfig fills a test.full the file does not set with the default: what the file itself says decides here
  const full = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))?.test?.full;
  if (full == null) return skip(`${file} sets no test.full (a phase's full run would be the default ${DEFAULTS.test.full}); set test.full to the command that runs every test, then run doctor --full-test again`);
  if (typeof full === 'string' && !full.trim()) return skip(`${file} sets an empty test.full (a phase's full run cannot run with it); set test.full to the command that runs every test, then run doctor --full-test again`);
  const entries = fullEntries(config.test.full, root).length;
  const { timeoutMin, flakeRerun } = buildSettings(config);
  // a supervisor's lanes, or a build runner (which outlives a dead supervisor, and a build run by hand has none), run
  // their tests now
  let alive;
  try {
    alive = d.supervisorAlive();
  } catch (err) {
    return failed(`whether this project's supervisor runs cannot be told: ${firstLine(err)}`);
  }
  if (alive) return answer('refused', false, "not run: this project's supervisor is running, and its lanes run their tests now, so a run here would tell nothing; run it again after turbo-run stop, or once the run is over");
  let builds;
  try {
    builds = d.runningBuilds(root);
  } catch (err) {
    return failed(`whether a build of this project runs cannot be told: ${firstLine(err)}`);
  }
  if (builds.length) {
    const one = builds.length === 1;
    return answer('refused', false, `not run: ${one ? 'the build of phase' : 'the builds of phases'} ${builds.map((b) => b.phase).join(', ')} ${one ? 'runs' : 'run'} now (pid ${builds.map((b) => b.pid).join(', ')}) and ${one ? 'runs its' : 'run their'} tests, so a run here would tell nothing; run it again once ${one ? 'it is' : 'they are'} over`, { builds });
  }
  let claim;
  try {
    claim = d.claim(root);
  } catch (err) {
    return failed(`its record ${doctorLockFile(root)} cannot be taken: ${firstLine(err)}`);
  }
  if (claim.busy) return answer('refused', false, `not run: another doctor --full-test of this project runs (pid ${claim.busy.pid}${claim.busy.startedAt ? `, since ${claim.busy.startedAt}` : ''}); two would share one worktree and one log; run it again once it is over`, { busy: claim.busy });
  try {
    return await run(root, d, { file, entries, timeoutMin, flakeRerun, claim });
  } finally {
    claim.release();
  }
}

async function run(root, d, { file, entries, timeoutMin, flakeRerun, claim }) {
  let sha;
  try {
    sha = d.head(root);
  } catch (err) {
    return failed(`HEAD cannot be read: ${firstLine(err)}`);
  }
  sha = String(sha ?? '').trim();
  if (!sha) return failed('HEAD names no commit, so there is nothing to check out');
  const at = sha.slice(0, 7);
  const facts0 = { sha, entries, timeoutMin };
  d.say(`full-test: every test.full entry (${entries}) runs full at ${at}, the commit HEAD names, in a fresh worktree made as the build path makes its phase-base worktree (node_modules linked, lanes.copy copied, the turbo config taken from this checkout as it is now); uncommitted code is not in it; each run may take up to ${timeoutMin} min (${TIMEOUT_KEY})${flakeRerun ? ', and red test files run again alone (build.flake_rerun)' : ''}`);
  // Ctrl+C or SIGTERM: the test tree ended, the worktree removed, the record freed, then onInterrupt (the bin exits)
  const children = new Set();
  let interrupted = null;
  const stop = (signal) => {
    if (interrupted) return;
    for (const c of children) if (c.exitCode === null && c.signalCode === null && c.pid) d.kill(c.pid);
    let left = null;
    try {
      const rm = d.removeWorktree(root);
      if (rm?.leftover) left = rm;
    } catch (err) {
      left = { leftover: sliceWorktreePath(root, DOCTOR_WORKTREE), why: firstLine(err) };
    }
    claim.release();
    interrupted = answer('interrupted', false, `interrupted at ${at} (${signal}): the test run was ended${left ? `; its worktree ${left.leftover} could not be removed (${left.why}): the next doctor --full-test removes it first` : ' and its worktree removed'}`, { ...facts0, ...(left ? { leftover: left.leftover } : {}) });
    d.onInterrupt(interrupted, SIGNAL_EXIT[signal] ?? 130);
  };
  const onInt = () => stop('SIGINT');
  const onTerm = () => stop('SIGTERM');
  d.signals.on('SIGINT', onInt);
  d.signals.on('SIGTERM', onTerm);
  const started = d.now();
  let r;
  try {
    r = await d.baseTests(root, logsDir(root), null, { sha, timeoutMin, alone: flakeRerun, worktree: DOCTOR_WORKTREE, logDir: DOCTOR_LOG_DIR, onChild: (c) => children.add(c) });
  } catch (err) {
    if (!interrupted) return answer('error', false, `could not run at ${at}: ${firstLine(err)}`, facts0);
  } finally {
    d.signals.off('SIGINT', onInt);
    d.signals.off('SIGTERM', onTerm);
  }
  if (interrupted) return interrupted;
  const seconds = Math.round((d.now() - started) / 1000);
  const log = r.log ?? 'none';
  // line (redLine): not for exit 127, where with several entries it may be another entry's
  const facts = { ...facts0, seconds, log: r.log ?? null, code: r.code, ...(r.green || r.code === 127 ? {} : { line: r.line ?? '' }), ...(r.leftover ? { leftover: r.leftover } : {}) };
  const extra = r.leftover ? [{ name: NAME, ok: true, warn: true, detail: `its worktree ${r.leftover} could not be removed yet; the next doctor --full-test removes it first` }] : [];
  const say = (result, ok, detail, more = {}) => answer(result, ok, detail, { ...facts, ...more }, extra);
  if (r.green) return say('green', true, `green at ${at}: ${entries} test.full ${entries === 1 ? 'entry' : 'entries'} ran full in ${took(seconds * 1000)}`);
  // the full run's order (lib/build.mjs fullTests): a stop of lanes.preflight, then the time limit, then the rest
  if (r.code === PREFLIGHT_FAILED && r.log && preflightStopped(r.log, r.code)) {
    const words = preflightLine(r.log);
    return say('preflight', false, `stopped by lanes.preflight on this commit (${at})${words ? `: ${words}` : ''}; no test result; log: ${log}`);
  }
  const named = distinctTests(r.tests ?? []);
  if (r.timedOut) {
    const o = r.timedOut;
    const until = named.length ? `${named.length} ${named.length === 1 ? 'test was' : 'tests were'} red until then (${listed(named)})` : 'it names no red test';
    return say('timeout', false, `ran out of time on this commit (${at}): the run was ended at the limit of the build path's test runs, ${o.min ?? timeoutMin} min (${TIMEOUT_KEY}); ${until}${o.started ? `; the test running then: ${o.started}` : ''}; log: ${log}. Make the run shorter or raise ${TIMEOUT_KEY} (${file})`, { started: o.started ?? null, ...(named.length ? { tests: named, count: named.length } : {}) });
  }
  // exit 127: a command of the run was not found (bash's code, or the run could not be spawned); with several entries
  // another one may have run, so its line is not taken for the cause and nothing is said of the tests
  if (r.code === 127) return say('cannot-start', false, `exit 127 on this commit (${at}): a command of the run was not found, and the log shows which: ${log}; nothing is said about the tests. Check that each test.full command runs on this machine as written (through bash -c, with this PATH)`);
  const passed = distinctTests(r.alone?.passed ?? []);
  if (r.whole || (!named.length && !passed.length)) {
    const why = r.whole ?? 'the output names no failing test';
    return say('whole', false, `red as a whole on this commit (${at}): ${why}; no single red test is named; log: ${log}. If the phase's full test run at its end is red the same way, the phase stops at its tests step: read the log, then ${waysOut(file)}`, { whole: why });
  }
  const aloneLog = r.alone?.log ? `; the run alone: ${r.alone.log}` : '';
  if (!named.length) return say('flaky', true, `red on this commit (${at}) only in tests that pass when run again alone: ${passed.length} red together, green alone (${listed(passed)}); a build counts such a red as a flake, not as red (build.flake_rerun); log: ${log}${aloneLog}`, { flaky: passed });
  const one = named.length === 1;
  const more = passed.length ? ` ${passed.length} more ${passed.length === 1 ? 'was' : 'were'} red too and passed when run again alone: a build counts ${passed.length === 1 ? 'that one' : 'those'} as a flake${aloneLog}.` : '';
  const kept = r.alone?.why ? ` The red test files could not run again alone (${r.alone.why}), so every red test is kept.` : '';
  const stays = one
    ? "A build's merges excuse it while it fails the same way, but the phase's full test run at its end does not: if it is red there too, the phase stops at its tests step"
    : "A build's merges excuse them while they fail the same way, but the phase's full test run at its end excuses none of them: if they are red there too, the phase stops at its tests step";
  return say('red', false, `red on this commit (${at}), before a phase adds anything: ${named.length} ${one ? 'red test' : 'red tests'} (${listed(named)}); log: ${log}.${more}${kept} ${stays}; the ways out: ${waysOut(file, one)}`, { tests: named, count: named.length, ...(passed.length ? { flaky: passed } : {}) });
}
