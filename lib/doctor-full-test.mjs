import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS, buildSettings, fullEntries, loadConfig } from './config.mjs';
import { logsDir } from './paths.mjs';
import { buildGit, runBaseTests } from './build-queue.mjs';
import { distinctTests } from './build.mjs';
import { PREFLIGHT_FAILED, PREFLIGHT_STOP, preflightStopped } from './lane-env.mjs';

// #42 (point 3: a project whose test.full is red on this machine before any phase starts cannot pass a phase's full run
// at its end; 0.11.24 says so once a build finds it): `turbo-run doctor --full-test` learns it before a run starts. Only
// that command calls fullTestCheck, after doctor's own checks; doctor() itself, which turbo-run start runs, never does,
// and the bin loads this file only for --full-test.
//
// The run is the phase base's run (lib/build-queue.mjs runBaseTests) at the commit HEAD names: a detached worktree beside
// the slices' (<slots>/b/base-doctor), node_modules linked and the lanes.copy files copied as for a slice, this
// checkout's turbo config copied in, every test.full entry run full (TURBO_FULL=1 turbo-run test-changed), the worktree
// removed after; its log in .planning/turbo/logs/doctor/ (never run/, whose entries say turbo ran in a project). Its time
// limit is the phase's full run's, build.timeout_min. Nothing runs outside a project, without a turbo config, without a
// test.full, or while this project's supervisor is alive (its lanes run their tests now: a run here tells nothing).
//
// -> { ok, lines: [{ name: 'full-test', ok, detail, warn? }] (doctor's check lines), fullTest: { ran, result, ok, detail,
// … } (the same facts for doctor --json) }. ok: false makes doctor --full-test exit 1. result: green | red (named
// tests) | whole (red as a whole, wholeRed) | timeout | cannot-start (exit 127) | preflight (lanes.preflight stopped
// it) | refused (a supervisor is alive) | error (it could not run: the config, no commit, the worktree) | skipped (no
// project, config or test.full: ok).
// deps (tests): baseTests (runBaseTests), supervisorAlive (bin's heartbeat check of supervisor.json), head (root -> the
// sha HEAD names), now (ms), say (the line printed before the run)
export const DOCTOR_WORKTREE = 'base-doctor';
export const DOCTOR_LOG_DIR = 'doctor';
const NAME = 'full-test';
const TIMEOUT_KEY = 'build.timeout_min';

const firstLine = (err) => String(err?.message ?? err).split(/\r?\n/).find((l) => l.trim())?.trim() ?? 'unknown error';
const headOf = (root) => buildGit()(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const took = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} min ${s % 60} s` : `${Math.floor(m / 60)} h ${m % 60} min`;
};
const listed = (ids, n = 3) => `${ids.slice(0, n).join('; ')}${ids.length > n ? `; and ${ids.length - n} more` : ''}`;
// what lib/build.mjs tellBaseRed and the base card say the owner can change, here for every case of a red run
const waysOut = (config, one = false) => `give ${one ? 'the test what it needs' : 'the tests what they need'} on this machine (lanes.preflight, lanes.env, lanes.copy) or set a test.full that can be green (${config})`;

function preflightLine(log) {
  try {
    const line = fs.readFileSync(log, 'utf8').split(/\r?\n/).find((l) => PREFLIGHT_STOP.test(l.trim()));
    return line ? line.trim().replace(PREFLIGHT_STOP, '') : null;
  } catch {
    return null; // no log: the stop is said without its words
  }
}

export async function fullTestCheck({ root, deps = {} } = {}) {
  const d = { baseTests: runBaseTests, supervisorAlive: () => false, head: headOf, now: Date.now, say: () => {}, ...deps };
  const end = (result, ok, detail, facts = {}, extra = []) => ({
    ok,
    lines: [{ name: NAME, ok: result === 'skipped' ? true : ok, detail, ...(result === 'skipped' ? { warn: true } : {}) }, ...extra],
    fullTest: { ran: !['skipped', 'refused', 'error'].includes(result), result, ok, detail, ...facts },
  });
  const skip = (why) => end('skipped', true, `not run: ${why}`);
  if (!root) return skip('no project (.planning directory) found; run it inside a project whose turbo config sets test.full');
  const file = path.join(root, '.planning', 'turbo', 'config.json');
  if (!fs.existsSync(file)) return skip(`no turbo config (${file}); turbo-run init writes one: set test.full there to the command that runs every test, then run doctor --full-test again`);
  let config;
  let entries;
  let timeoutMin;
  try {
    config = loadConfig(root);
    // loadConfig fills a test.full the file does not set with the default: what the file itself says decides here
    const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const full = raw?.test?.full;
    if (full == null) return skip(`${file} sets no test.full (a phase's full run would be the default ${DEFAULTS.test.full}); set test.full to the command that runs every test, then run doctor --full-test again`);
    if (typeof full === 'string' && !full.trim()) return skip(`${file} sets an empty test.full (a phase's full run cannot run with it); set test.full to the command that runs every test, then run doctor --full-test again`);
    entries = fullEntries(config.test.full, root).length;
    timeoutMin = buildSettings(config).timeoutMin;
  } catch (err) {
    return end('error', false, `could not run: ${firstLine(err)}`);
  }
  if (d.supervisorAlive()) return end('refused', false, "not run: this project's supervisor is running, and its lanes run their tests now, so a run here would tell nothing; run it again after turbo-run stop, or once the run is over");
  let sha;
  try {
    sha = String(d.head(root) ?? '').trim();
  } catch {
    sha = '';
  }
  if (!sha) return end('error', false, 'could not run: HEAD names no commit, so there is nothing to check out');
  const at = sha.slice(0, 7);
  d.say(`full-test: every test.full entry (${entries}) runs full at ${at}, the commit HEAD names (uncommitted changes are not in it), in a worktree as a lane's tests get it; it may take up to ${timeoutMin} min (${TIMEOUT_KEY})`);
  const started = d.now();
  let r;
  try {
    r = await d.baseTests(root, logsDir(root), null, { sha, timeoutMin, worktree: DOCTOR_WORKTREE, logDir: DOCTOR_LOG_DIR });
  } catch (err) {
    return end('error', false, `could not run at ${at}: ${firstLine(err)}`, { sha, entries, timeoutMin });
  }
  const seconds = Math.round((d.now() - started) / 1000);
  const facts = { sha, entries, timeoutMin, seconds, log: r.log ?? null, code: r.code, ...(r.leftover ? { leftover: r.leftover } : {}) };
  const extra = r.leftover ? [{ name: NAME, ok: true, warn: true, detail: `its worktree ${r.leftover} could not be removed yet; the next doctor --full-test removes it first` }] : [];
  const log = r.log ?? 'none';
  if (r.green) return end('green', true, `green at ${at}: ${plural(entries, 'test.full entry', 'test.full entries')} ran full in ${took(seconds * 1000)}`, facts, extra);
  // the same order as the full run's (lib/build.mjs fullTests): a stop of lanes.preflight, then the time limit, then the
  // rest; none of the first three names a red test
  if (r.code === PREFLIGHT_FAILED && r.log && preflightStopped(r.log, r.code)) {
    const words = preflightLine(r.log);
    return end('preflight', false, `stopped by lanes.preflight at ${at}${words ? `: ${words}` : ''}; no test result; log: ${log}`, facts, extra);
  }
  if (r.timedOut) {
    const o = r.timedOut;
    return end('timeout', false, `ran out of time at ${at}: the run was ended at its limit of ${o.min ?? timeoutMin} min (${TIMEOUT_KEY}), the limit a phase's full run has; it names no red test${o.started ? `; the test running then: ${o.started}` : ''}; log: ${log}. Make the run shorter or raise ${TIMEOUT_KEY} (${file})`, { ...facts, started: o.started ?? null }, extra);
  }
  // exit 127: a command of the run was not found (bash's code, or the run itself could not be spawned); an entry or a
  // script step before it may have run, so nothing is said of the tests
  if (r.code === 127) {
    const line = String(r.line ?? '').trim();
    return end('cannot-start', false, `a command of the run could not start at ${at} (exit 127: not found${line ? `; ${line}` : ''}); log: ${log}. Check that each test.full command runs on this machine as written (through bash -c, with this PATH)`, facts, extra);
  }
  if (r.whole) return end('whole', false, `red as a whole at ${at} (${r.whole}), so no single red test is named; log: ${log}. A phase's full test run red like this cannot be green either: read the log, then ${waysOut(file)}`, { ...facts, whole: r.whole }, extra);
  const tests = distinctTests(r.tests ?? []);
  const one = tests.length === 1;
  const none = one ? 'does not excuse it: as the test stands that run cannot be green' : 'excuses none of them: as the tests stand it cannot be green';
  return end('red', false, `red at ${at} before any phase started: ${plural(tests.length, 'red test', 'red tests')} (${listed(tests)}); log: ${log}. A phase's full test run at its end (the tests and close steps) ${none}; the ways out: ${waysOut(file, one)}`, { ...facts, tests, count: tests.length }, extra);
}
