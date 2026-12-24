import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { SLOT_TOKEN, laneEnv, lanePreflight, loadConfig } from './config.mjs';
import { dirKey } from './paths.mjs';
import { BUILD_DIR, readSlotRecord, slotsDir } from './slots.mjs';
import { outsideEnv } from './which.mjs';

// #26, #19: what this machine gives the lanes and their tests. lanes.preflight makes the services the tests need ready
// (a start command and a readiness check, lib/config.mjs lanePreflight) before the supervisor starts lanes and before
// every test run (lib/test-changed.mjs); a preflight that fails is a fault of this machine, never a red test.

// Where the preflight's output goes, under the main checkout (the control root) of the checkout it ran for.
export const PREFLIGHT_LOG = '.planning/turbo/logs/preflight.log';
// turbo-run test-changed's exit code when lanes.preflight stopped the run (sysexits' EX_TEMPFAIL: try again later)
export const PREFLIGHT_FAILED = 75;
const MARK = 'preflight failed:';
// The line test-changed prints then (its log prefix first); lib/build.mjs reads a run's log for it.
export const PREFLIGHT_STOP = /^\[turbo-test\] preflight failed: /m;
// Review of 0.11.7: a project's own test output may hold that line (turbo's own tests do), so a run counts as stopped by
// the preflight only with its exit code PREFLIGHT_FAILED too, wherever the caller has the code. code undefined: the line
// alone (a build that went on after a restart reads a kept log whose run's code no record holds).
export function preflightStopped(logFile, code) {
  if (code !== undefined && code !== PREFLIGHT_FAILED) return false;
  try {
    return PREFLIGHT_STOP.test(fs.readFileSync(logFile, 'utf8'));
  } catch {
    return false; // no log: no stop
  }
}

const gitOut = (dir, args) => String(execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 10000, killSignal: 'SIGKILL' })).replace(/\r?\n$/, '');

// Where a checkout is (dir: its project root). A lane slot (<slots>/lane-<k>, its record in its .git) is slot <k> of the
// main checkout its record names; a build worktree (<slots>/b/<name>: a slice, or the phase base, made from a slot or
// from the main checkout) is slot b_<name>, lower-case letters, digits and _; another worktree is the checkout it was
// made from (its slot's number, or none); anything else is no slot and its own control root. Paths compare by their
// real location (a link, an 8.3 short name). -> { control, slot: name | null }
const real = (p) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};
export function checkoutPlace(dir, { git = gitOut } = {}) {
  const abs = path.resolve(dir);
  const rec = readSlotRecord(abs);
  if (rec) return { control: path.resolve(rec.control), slot: String(rec.k) };
  const none = { control: abs, slot: null };
  let owner;
  let below;
  try {
    const common = path.resolve(abs, git(abs, ['rev-parse', '--git-common-dir']));
    // one git directory: no worktree of anything, though the project may lie below the repository's top, which git's
    // directory names (hunt of 2026-12-24: the log went there, untracked, and every later test run was a full one)
    if (dirKey(common) === dirKey(path.resolve(abs, git(abs, ['rev-parse', '--git-dir'])))) return none;
    owner = path.dirname(common);
    below = git(abs, ['rev-parse', '--show-prefix']);
  } catch {
    return none; // not in a repository
  }
  const own = readSlotRecord(owner);
  const control = path.resolve(own?.control ?? path.join(owner, below));
  let base;
  try {
    base = slotsDir(control, loadConfig(control));
  } catch {
    return none;
  }
  const rel = path.relative(real(base), real(abs)).split(path.sep);
  if (rel.length !== 2 || rel[0] !== BUILD_DIR || !rel[1]) return { control, slot: own ? String(own.k) : null };
  return { control, slot: `b_${rel[1].toLowerCase().replace(/[^a-z0-9]+/g, '_')}` };
}

// #19: lanes.env (lib/config.mjs laneEnv) for slot name: {slot} replaced in every value.
export const fillSlot = (templates, slot) => Object.fromEntries(Object.entries(templates).map(([k, v]) => [k, v.split(SLOT_TOKEN).join(slot)]));

// #19: the lanes.env values a test run or a session in dir gets: {} without lanes.env, and outside a slot (the main
// checkout keeps its own environment, as before). Logs name the variables only; lanes.env lives in the committed config,
// so its values are names and ports, never a secret.
// -> { slot, env }
export function slotEnv(config, dir, deps) {
  const templates = laneEnv(config);
  if (!Object.keys(templates).length) return { slot: null, env: {} };
  const { slot } = checkoutPlace(dir, deps);
  return { slot, env: slot ? fillSlot(templates, slot) : {} };
}

// The preflight itself: the readiness check first (ready: done, the start command never runs); else the start command,
// then the check again every pollMs until it passes, all within pf.timeoutSeconds. A start command that fails is tried
// again (a service manager may still be starting after a logon); a step that cannot start at all ends it at once. Before
// the start command has run, a check gets a share of the time only: one that waits by itself (wait-on, a loop) for services
// that are down took it all and left the start command a second (hunt of 2026-12-24).
// once: the check one time only (after a red test run). step(name, command, timeoutMs) runs one step -> { code } |
// { error }. -> { ok: true } | { ok: false, why: { step, code | error, seconds, once } }
export async function runPreflight(pf, { step, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pollMs = 3000, once = false }) {
  const end = now() + pf.timeoutSeconds * 1000;
  const left = () => Math.max(1000, end - now());
  const fail = ([name, r]) => ({ ok: false, why: { step: name, ...(r.error ? { error: String(r.error.code || r.error.message) } : { code: r.code }), seconds: pf.timeoutSeconds, once } });
  let started = !pf.command;
  const checkTime = () => (started || once ? left() : Math.max(1000, Math.min(left(), 15000, pf.timeoutSeconds * 250)));
  for (;;) {
    let last = null;
    if (pf.check) {
      const r = await step('check', pf.check, checkTime());
      if (r.code === 0 && !r.error) return { ok: true };
      last = ['check', r];
      if (r.error || once) return fail(last);
    }
    if (!started) {
      const r = await step('command', pf.command, left());
      last = ['command', r];
      if (r.error) return fail(last);
      if (r.code === 0) {
        if (!pf.check) return { ok: true };
        started = true;
        continue;
      }
    }
    if (now() >= end) return fail(last);
    await sleep(Math.min(pollMs, end - now()));
  }
}

// Why a preflight failed, in the owner's language (exit 124: lib/tree-timeout.mjs ended it at the time limit).
const STEP_WORDS = { en: { check: 'the readiness check', command: 'the start command' }, ru: { check: 'проверка готовности', command: 'команда запуска' } };
export function whyWords(lang, why) {
  const ru = lang === 'ru';
  const s = (ru ? STEP_WORDS.ru : STEP_WORDS.en)[why.step] ?? why.step;
  if (why.error) return ru ? `${s} не запускается: ${why.error}` : `${s} could not start: ${why.error}`;
  if (why.code === 124) return ru ? `${s} не завершилась за ${why.seconds} с` : `${s} did not finish within ${why.seconds} s`;
  if (why.once) return ru ? `${s} завершилась с кодом ${why.code}` : `${s} ended with exit code ${why.code}`;
  return ru ? `${s} всё ещё завершается с кодом ${why.code}, а ${why.seconds} с истекли` : `${s} still ends with exit code ${why.code} after ${why.seconds} s of tries`;
}

// The owner's words for a failed preflight: before a test run (where 'test'), after a red run (where 'during'), or at
// the supervisor's start ('start'); log: where its output is. Starts with a mark lib/build.mjs knows in either language.
export function preflightWords(lang, why, { where = 'test', log = PREFLIGHT_LOG } = {}) {
  const w = whyWords(lang, why);
  if (lang === 'ru') {
    const head = {
      test: `этот компьютер не готов к тестам: нужные им службы не работают (${w}). Ни один тест не запускался.`,
      during: `нужные тестам службы перестали работать во время прогона (${w}), поэтому его красный результат ничего не говорит о коде.`,
      start: `этот компьютер не готов к работе полос: нужные тестам службы не поднялись (${w}). Ни одна полоса не запущена.`,
    }[where];
    return `${MARK} ${head} Это сбой на этом компьютере, а не ошибка в коде, и правкой кода его не исправить: запустите эти службы, затем ${where === 'start' ? 'снова turbo-run start' : 'прогоните тесты снова'}. Вывод: ${log}`;
  }
  const head = {
    test: `this machine is not ready for the tests: the services they need are not running (${w}). No test ran.`,
    during: `the services the tests need stopped during the run (${w}), so its red result says nothing about the code.`,
    start: `this machine is not ready for the lanes: the services the tests need did not come up (${w}). No lane was started.`,
  }[where];
  return `${MARK} ${head} This is a fault of this machine, not of the code, and no code change fixes it: start those services, then ${where === 'start' ? 'run turbo-run start again' : 'run the tests again'}. Output: ${log}`;
}

// lanes.preflight at the supervisor's start (turbo-run start, its autostart at logon, resume --start), before any lane.
// run: lib/test-changed.mjs preflight. tell(why in words): at logon, where nobody reads the output, the notification.
// -> null when the machine is ready or no preflight is configured, else the owner's words (the start stops)
export async function startPreflight({ root, config, logon = false, out = () => {}, run, tell = async () => {} }) {
  const pf = lanePreflight(config);
  if (!pf) return null;
  out('preflight: making the services the tests need ready (lanes.preflight)');
  const r = await run(pf, { cwd: root, env: outsideEnv(), logFile: path.join(root, PREFLIGHT_LOG), label: logon ? 'supervisor autostart' : 'supervisor start', exclude: [root] });
  if (r.ok) {
    out('preflight: ready');
    return null;
  }
  if (logon) {
    try {
      await tell(whyWords(config.lang, r.why));
    } catch { /* best-effort: the supervisor log has it */ }
  }
  return preflightWords(config.lang, r.why, { where: 'start' });
}
