import fs from 'node:fs';
import path from 'node:path';
import { isSlot, stateRoot, turboDir } from './paths.mjs';
import { writeJsonAtomic, ensureDir } from './fsx.mjs';
import { agreed, agreedHere } from './agreed.mjs';

export { agreeHere, agreedHere, disagreeHere } from './agreed.mjs';

export const DEFAULTS = Object.freeze({
  lang: 'en',
  max_lanes: 3,
  // spec §6.1, §10 (Stage 4 L1): prep and annotate jobs at once; null: max_lanes
  max_prep: null,
  // spec §7.2, §10: integrations a phase repeats while main keeps moving before the owner decides (L2 counts them)
  merge_rounds: 3,
  max_executors: 20,
  lane_permission_mode: 'bypassPermissions',
  lane_model: '',
  context_stop_pct: 55,
  // tokens; what turbo-run context measures against, and what init gives GSD when GSD's config sets none
  context_window: 1000000,
  autonomy: 'standard',
  // v0.13.0: the user's own Claude Code session leads the project and the user types no turbo command (/turbo-config, the
  // way full): the one switch of the start page, the texts, the live sittings and the skills (lib/lead.mjs)
  lead: false,
  poll_seconds: 20,
  max_restarts_without_progress: 3,
  // spec §8 (S4): gap-closure rounds a phase may run after verification (execute) and after UAT (uat), each
  gap_rounds: 1,
  blocked_minutes_before_notify: 10,
  // minutes without a transcript write before turbo-run view marks a subagent or a lane quiet (a mark only)
  stall_minutes: 15,
  // seconds between two reads of the live view: the turbo-view mod and turbo-run status --watch (1–60)
  view: { refresh_seconds: 3 },
  // v0.10.0: the turbo-view mod adds turbo-run brief to every new session's context (turbo-run brief --session-start)
  brief: { session_start: true },
  notify: { desktop: true, telegram: false },
  // spec §5.3, §10 (S1b): answer owner questions in Telegram too; needs notify.telegram
  answer: { telegram: false },
  // v0.4.0: minutes an open owner question waits before turbo takes its recommended option itself, for the safe ones
  // only (lib/auto-answer.mjs); 0 is off
  owner: { auto_answer_minutes: 60 },
  // Stage 5 §5, §6 (D4, D5): the lane's plan step drafts the plans of the later Waves of GSD's chunked outline alongside
  // its first Wave when the outline holds at least min_waves Waves of plans not written yet: at most max_parallel
  // drafts, dispatched once; the rest are planned by GSD at their Waves. Off by default until their live check on a long
  // plan chain passes; the owner turns them on per project
  plan_drafts: { enabled: false, min_waves: 3, max_parallel: 8 },
  test: { full: 'npm test', max_targeted: 3, import_graph: false },
  uat: { boot: '', base_url: '', seed: '', forbidden_hosts: [] },
  deploy: { command: '', snapshot: '', health: '', rollback: '' },
  push: { mode: 'off', remote: 'origin', ci: 'github', ci_timeout_minutes: 30, ci_fix_rounds: 2 },
  // spec §4, §10 (Stage 4 L0): where lanes work. slots: one lasting local clone per lane under lanes.dir (empty:
  // <parent>/<repo>.turbo), with the git-ignored files of lanes.copy; checkout: v0.3's single lane in this checkout
  // write_guard (smoke F2): lane sessions get a hook that denies file-tool writes outside their checkout and temp
  // directory (lib/lane-guard.mjs)
  // Stage 6 D9: lanes.effort is the --effort every lane session starts with (claude --bg)
  // #19, #26: lanes.env and lanes.preflight are optional and not here (laneEnv, lanePreflight below)
  lanes: { mode: 'slots', dir: '', copy: ['.env', '*/.env', '.env.local', '*/.env.local'], install: '', trust_write: true, gates: [], write_guard: true, effort: 'high' },
  // Stage 6 §5, §6.10 (D1): lean mode, on in every turbo project; STATE.md kept within state_budget_kb (history trimmed)
  // lean.keep: lean keys (LEAN_KEY_NAMES) that lean mode leaves as the project has them
  lean: { enabled: true, state_budget_kb: 16, keep: [] },
  // Stage 6 §5.5 (D6): how many of the next unfinished phases are prepared ahead. slice_ahead: while the one running phase
  // is checked, the plans of the phase after it are written already (lib/slice-ahead.mjs); off until live runs prove it
  prep: { lookahead: 1, slice_ahead: false },
  // Stage 6 §6.10 (D2): the build path of a phase (v0.6), on since its A/B on a real phase passed the §7 rule;
  // build.enabled: false keeps every phase on the lean path
  // v0.13.1 (#39), the guards of its test runs (lib/tree-timeout.mjs). test_silence_min is off by default: no number is
  // safe for every project. node --test holds a file's results back until the files before it are done, jest prints a file
  // at a time, a compiler or a runner that buffers nothing for minutes, and lanes.preflight alone may take ten.
  // test_memory_pct is on: 100 is all the memory the machine has, and it counts only while the machine is short of memory
  // and the run holds much of it, so a run that fits the machine is never ended by it
  build: { enabled: true, max_builders: 4, max_sessions: 6, effort: { slicer: 'xhigh', builder: 'high', fixer: 'xhigh', researcher: 'high', reviewer: 'xhigh', verifier: 'xhigh' }, stall_min: 15, timeout_min: 120, adopt_plans: false, flake_rerun: true, test_silence_min: 0, test_memory_pct: 100 },
});

// view.refresh_seconds as the live view uses it: a whole number of seconds from 1 to 60, anything else the default.
export function viewRefreshSeconds(config) {
  const n = Number(config?.view?.refresh_seconds);
  return Number.isInteger(n) && n >= 1 && n <= 60 ? n : DEFAULTS.view.refresh_seconds;
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

export function deepMerge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b || {})) out[k] = isObj(v) && isObj(a?.[k]) ? deepMerge(a[k], v) : v;
  return out;
}

const configFile = (root) => path.join(turboDir(root), 'config.json');

// The config file's own content, null when the file is absent; any other problem is a config error.
export function readConfigFile(root) {
  const file = configFile(root);
  const invalid = (reason, cause) => new Error(`invalid turbo config ${file}: ${reason}`, { cause });
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw invalid(err.message, err);
  }
  let parsed;
  try {
    // Windows PowerShell 5.1 `Set-Content -Encoding UTF8` writes a byte order mark.
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch (err) {
    throw invalid(err.message, err);
  }
  if (!isObj(parsed)) throw invalid('top-level value must be a JSON object');
  return parsed;
}

// v0.13.0: who leads the project (lead) and whether they may deploy (way_deploy) are what a person agreed to on this
// computer, and the config travels with git: in a clone, on another computer or in a git worktree nobody has. The yes
// (lib/agreed.mjs) is written by the set-up and by `turbo-run config apply full`. Without it the config counts here as if it
// did not name them. v0.13.3: nor does lanes.dir count where nobody agreed to turbo's work at all: a look at the project
// would open whatever folder it names. (What else the settings switch on runs only after that yes: bin/turbo-run.mjs.)
export function asAgreed(root, config) {
  const at = config.lanes?.dir && !agreed(root) ? { ...config, lanes: { ...config.lanes, dir: '' } } : config;
  if (config.lead !== true) return at;
  const here = agreedHere(root);
  return { ...at, ...(here ? {} : { lead: false }), ...(config.way_deploy === true && !here?.deploy ? { way_deploy: false } : {}) };
}

// Defaults only when the file is absent; any other problem must not silently widen permissions.
export const loadConfig = (root) => asAgreed(root, deepMerge(structuredClone(DEFAULTS), readConfigFile(root)));

// test.full: one command run at the project root, or a list of entries, each a command run at the root (a string)
// or { dir, command } run in that directory. Returns [{ dir, command }], dir '' for the root. A list that is not
// valid throws the same config error as a broken file: a wrong directory must never shrink the full run.
export function fullEntries(full, root) {
  const invalid = (reason) => new Error(`invalid turbo config ${configFile(root)}: ${reason}`);
  if (full == null || typeof full === 'string') return [{ dir: '', command: String(full ?? '').trim() }];
  if (!Array.isArray(full)) throw invalid('test.full must be a command string or a list of entries');
  if (!full.length) throw invalid('test.full is an empty list');
  // directories compare by their real path: a link and a case-insensitive file system give one directory two names
  const base = fs.realpathSync.native(root);
  const seen = new Map();
  return full.map((e, i) => {
    const at = `test.full[${i}]`;
    if (typeof e !== 'string' && !isObj(e)) throw invalid(`${at} must be a command string or { "dir": "<directory>", "command": "<command>" }`);
    const extra = typeof e === 'string' ? undefined : Object.keys(e).find((k) => k !== 'dir' && k !== 'command');
    if (extra !== undefined) throw invalid(`${at} has an unknown key ${JSON.stringify(extra)} (only "dir" and "command")`);
    if (typeof e !== 'string' && typeof e.dir !== 'string') throw invalid(`${at}.dir must be a string`);
    if (typeof e !== 'string' && typeof e.command !== 'string') throw invalid(`${at}.command must be a string`);
    const command = (typeof e === 'string' ? e : e.command).trim();
    if (!command) throw invalid(`${at} has an empty command`);
    const raw = typeof e === 'string' ? '' : e.dir;
    const name = `${at}.dir "${raw}"`;
    if (raw.includes('\\')) throw invalid(`${name} must use forward slashes`);
    if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) throw invalid(`${name} must be relative to the project root`);
    const parts = raw.split('/').filter((p) => p && p !== '.');
    if (parts.includes('..')) throw invalid(`${name} must stay inside the project root (no "..")`);
    const dir = parts.join('/');
    let real = null;
    try { real = fs.realpathSync.native(path.join(root, dir)); } catch { /* missing */ }
    if (!real || !fs.statSync(real).isDirectory()) throw invalid(`${name} is not a directory in the project`);
    const inside = path.relative(base, real);
    if (inside === '..' || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) throw invalid(`${name} leads outside the project root (through a link)`);
    if (seen.has(real)) throw invalid(`${dir ? `${at}.dir "${dir}" is` : `${at} runs at the project root, which is`} listed twice (as test.full[${seen.get(real)}])`);
    seen.set(real, i);
    // v0.13.2 (H6-13): a directory written in another letter case (Windows, macOS) is the one on the disk, as git names it: else no
    // changed file belonged to the entry, so it always ran full and its red tests never ran again alone
    const onDisk = inside.split(path.sep).join('/');
    return { dir: onDisk.toLowerCase() === dir.toLowerCase() ? onDisk : dir, command };
  });
}

export function initConfig(root, overrides = {}) {
  const file = configFile(root);
  ensureDir(turboDir(root));
  const ignore = path.join(turboDir(root), '.gitignore');
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, 'run/\nlogs/\nlocks/\n');
  if (fs.existsSync(file)) return { created: false, file };
  writeJsonAtomic(file, deepMerge(structuredClone(DEFAULTS), overrides));
  return { created: true, file };
}

export const PUSH_MODES = Object.freeze(['off', 'after-wave', 'after-phase']);
// a git remote name as it appears in refs/remotes/<remote>/: never an option ("-…"), a path or a URL
const REMOTE_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

// push.* (spec §6, S2), checked where a run loads its config: a typo must never read as "off" or reach git as an option.
export function pushSettings(raw = DEFAULTS.push) {
  if (!isObj(raw)) throw new Error('invalid turbo config push: must be an object');
  const bad = (key, why) => new Error(`invalid turbo config push.${key}: ${why}`);
  const p = { ...DEFAULTS.push, ...raw };
  if (!PUSH_MODES.includes(p.mode)) throw bad('mode', `must be one of ${PUSH_MODES.join(', ')}`);
  if (typeof p.remote !== 'string' || !REMOTE_RE.test(p.remote) || p.remote.includes('..')) throw bad('remote', 'must be the name of a git remote (letters, digits, . _ -), for example origin');
  if (!['github', 'none'].includes(p.ci)) throw bad('ci', 'must be github or none');
  if (!Number.isInteger(p.ci_timeout_minutes) || p.ci_timeout_minutes < 1) throw bad('ci_timeout_minutes', 'must be a whole number of minutes, at least 1');
  if (!Number.isInteger(p.ci_fix_rounds) || p.ci_fix_rounds < 0) throw bad('ci_fix_rounds', 'must be a whole number, at least 0');
  // #43: checked here so a typo is told where the config is read; never kept: the push work reads it from the remote
  allowNames(p.allow_names);
  return { mode: p.mode, remote: p.remote, ci: p.ci, ci_timeout_minutes: p.ci_timeout_minutes, ci_fix_rounds: p.ci_fix_rounds };
}

// push.allow_names (#43): path masks, from the repository root (* and ? within one segment, ** across segments), of
// files a project keeps in git on purpose under a forbidden name that is evidence, not a secret (lib/push-guard.mjs: a
// soft name). Not in DEFAULTS: absent is none. The push work reads the list from the config on the remote branch the
// range is pushed onto, never from this checkout or from a commit being pushed (lib/push.mjs). -> [mask]
export function allowNames(v) {
  const bad = (why) => new Error(`invalid turbo config push.allow_names: ${why}`);
  if (v === undefined) return [];
  const what = 'must be a list of path masks, for example ["**/*.sql.log"]';
  if (!Array.isArray(v) || v.some((m) => typeof m !== 'string' || !m.trim())) throw bad(what);
  return v.map((raw) => {
    const m = raw.trim();
    if (m.includes('\\')) throw bad(`"${m}" must use forward slashes`);
    if (m.startsWith('/') || /^[A-Za-z]:/.test(m)) throw bad(`"${m}" must be relative to the repository root`);
    if (m.split('/').includes('..')) throw bad(`"${m}" must stay inside the repository (no "..")`);
    return m;
  });
}

export const LANE_MODES = Object.freeze(['slots', 'checkout']);

// lanes.* (spec §4, §10, Stage 4 L0), checked where slots are built or read: a typo must never widen what turbo copies
// or where it clones. Keys of later sub-projects (lanes.gates) pass through unchecked, left to them.
export function lanesSettings(raw = DEFAULTS.lanes) {
  if (!isObj(raw)) throw new Error('invalid turbo config lanes: must be an object');
  const bad = (key, why) => new Error(`invalid turbo config lanes.${key}: ${why}`);
  const l = { ...DEFAULTS.lanes, ...raw };
  if (!LANE_MODES.includes(l.mode)) throw bad('mode', `must be one of ${LANE_MODES.join(', ')}`);
  if (typeof l.dir !== 'string') throw bad('dir', 'must be a path (empty: next to the project, <repo>.turbo)');
  if (!Array.isArray(l.copy) || l.copy.some((m) => typeof m !== 'string' || !m.trim())) throw bad('copy', 'must be a list of path masks');
  const copy = l.copy.map((m) => m.trim());
  for (const m of copy) {
    if (m.includes('\\')) throw bad('copy', `"${m}" must use forward slashes`);
    if (m.startsWith('/') || /^[A-Za-z]:/.test(m)) throw bad('copy', `"${m}" must be relative to the project root`);
    if (m.split('/').includes('..')) throw bad('copy', `"${m}" must stay inside the project (no "..")`);
    if (m.split('/').includes('.git')) throw bad('copy', `"${m}" must not name .git`);
  }
  if (typeof l.install !== 'string') throw bad('install', 'must be a command string (empty: by the lockfile)');
  if (typeof l.trust_write !== 'boolean') throw bad('trust_write', 'must be true or false');
  if (typeof l.write_guard !== 'boolean') throw bad('write_guard', 'must be true or false');
  return { ...raw, mode: l.mode, dir: l.dir.trim(), copy, install: l.install.trim(), trust_write: l.trust_write, write_guard: l.write_guard };
}

// spec §6.2, §10 (Stage 4 L1): the shared resources a phase may hold for its whole run (its ROADMAP Gates line) or for
// one action (turbo-run lock): this dictionary and the project's own lanes.gates.
export const GATE_NAMES = Object.freeze(['prod-deploy', 'owner-live', 'owner-signature', 'packaged-build']);
export const GATE_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

// The dictionary, then the project's own gates, each once. A bad name stops with the key named: it becomes a file name
// in locks/gates/.
export function laneGates(config) {
  const own = config?.lanes?.gates ?? [];
  if (!Array.isArray(own) || own.some((g) => typeof g !== 'string' || !GATE_RE.test(g.trim()))) {
    throw new Error('invalid turbo config lanes.gates: must be a list of names (lower-case letters, digits and -, at most 40, not starting with -)');
  }
  return [...new Set([...GATE_NAMES, ...own.map((g) => g.trim())])];
}

// merge_rounds: a whole number from 1 to 20; a digit string too (the file is edited by hand).
export function mergeRounds(config) {
  const v = config?.merge_rounds ?? DEFAULTS.merge_rounds;
  const n = typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : v;
  if (!Number.isInteger(n) || n < 1 || n > 20) throw new Error('invalid turbo config merge_rounds: must be a whole number from 1 to 20');
  return n;
}

// max_prep: null (the default) is max_lanes (lanes); else a whole number from 0 (no prep) to max_lanes.
export function maxPrep(config, lanes) {
  const v = config?.max_prep ?? null;
  if (v === null) return lanes;
  if (!Number.isInteger(v) || v < 0 || v > lanes) throw new Error(`invalid turbo config max_prep: must be null or a whole number from 0 to max_lanes (${lanes})`);
  return v;
}

// plan_drafts.* (Stage 5 §6, B13), checked where the plan step reads it: a typo must never read as "off" or as more
// drafts at once. Whole numbers may be digit strings (the file is edited by hand).
export function planDraftsSettings(raw = DEFAULTS.plan_drafts) {
  if (!isObj(raw)) throw new Error('invalid turbo config plan_drafts: must be an object');
  const bad = (key, why) => new Error(`invalid turbo config plan_drafts.${key}: ${why}`);
  const d = { ...DEFAULTS.plan_drafts, ...raw };
  const whole = (v) => (typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : v);
  if (typeof d.enabled !== 'boolean') throw bad('enabled', 'must be true or false');
  const minWaves = whole(d.min_waves);
  if (!Number.isInteger(minWaves) || minWaves < 2 || minWaves > 20) throw bad('min_waves', 'must be a whole number from 2 to 20');
  const maxParallel = whole(d.max_parallel);
  if (!Number.isInteger(maxParallel) || maxParallel < 1 || maxParallel > 20) throw bad('max_parallel', 'must be a whole number from 1 to 20');
  return { enabled: d.enabled, min_waves: minWaves, max_parallel: maxParallel };
}

// Stage 6 §6.10: the effort levels Claude Code takes (--effort) and the roles of the build path.
export const EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);
// #56: build.effort as it was before v0.13.2. init writes every default into a new config, so a project set up before
// names these levels without anybody having chosen them; they stay (nobody can tell), and config show says it.
export const EFFORT_BEFORE = Object.freeze({ slicer: 'high', builder: 'high', fixer: 'high', researcher: 'medium', reviewer: 'high', verifier: 'medium' });
export const BUILD_ROLES = Object.freeze(['slicer', 'builder', 'fixer', 'researcher', 'reviewer', 'verifier']);

// The getters below take the whole config (loadConfig's result, or {} / DEFAULTS) and check one section the way
// planDraftsSettings does: a typo must never read as "off" or as a wider value; whole numbers may be digit strings.
const badKey = (key, why) => new Error(`invalid turbo config ${key}: ${why}`);
const wholeNum = (v) => (typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : v);
function sectionOf(cfg, key) {
  const raw = cfg?.[key] ?? DEFAULTS[key];
  if (!isObj(raw)) throw badKey(key, 'must be an object');
  return { ...DEFAULTS[key], ...raw };
}
function wholeIn(v, lo, hi, key, unit = '') {
  const n = wholeNum(v);
  if (!Number.isInteger(n) || n < lo || n > hi) throw badKey(key, `must be a whole number ${unit}from ${lo} to ${hi}`);
  return n;
}
function zeroOrIn(v, lo, hi, key, unit = '') {
  const n = wholeNum(v);
  if (n !== 0 && (!Number.isInteger(n) || n < lo || n > hi)) throw badKey(key, `must be 0 (off) or a whole number ${unit}from ${lo} to ${hi}`);
  return n;
}
function boolOf(v, key) {
  if (typeof v !== 'boolean') throw badKey(key, 'must be true or false');
  return v;
}
function effortOf(v, key) {
  if (!EFFORTS.includes(v)) throw badKey(key, `must be one of ${EFFORTS.join(', ')}`);
  return v;
}

// lead, checked where a run loads its config: a typo must never read as "off".
export const leadSetting = (cfg = DEFAULTS) => boolOf(cfg?.lead ?? DEFAULTS.lead, 'lead');

// The GSD keys lean mode sets, in lib/lean.mjs LEAN_KEYS order (that table holds their lean values).
export const LEAN_KEY_NAMES = Object.freeze([
  'workflow.nyquist_validation', 'workflow.pattern_mapper', 'workflow.ui_review', 'workflow.security_enforcement', 'workflow.auto_prune_state',
  'workflow.compact_content', 'workflow.assumption_delta', 'workflow.auto_advance', 'graphify.auto_update', 'context_window',
]);

// lean.keep: a list of LEAN_KEY_NAMES, each once
function leanKeep(v) {
  const what = `must be a list of lean keys (${LEAN_KEY_NAMES.join(', ')})`;
  if (!Array.isArray(v)) throw badKey('lean.keep', what);
  const unknown = v.find((k) => !LEAN_KEY_NAMES.includes(k));
  if (unknown !== undefined) throw badKey('lean.keep', `names ${JSON.stringify(unknown)}, which is not a lean key; it ${what}`);
  return [...new Set(v)];
}

// lean.* (Stage 6 §5, D1) -> { enabled, stateBudgetKb, keep }
export function leanSettings(cfg = DEFAULTS) {
  const l = sectionOf(cfg, 'lean');
  return { enabled: boolOf(l.enabled, 'lean.enabled'), stateBudgetKb: wholeIn(l.state_budget_kb, 4, 1024, 'lean.state_budget_kb', 'of KB '), keep: leanKeep(l.keep) };
}

// prep.* (Stage 6 §5.5, D6) -> { lookahead, sliceAhead }
export function prepSettings(cfg = DEFAULTS) {
  const p = sectionOf(cfg, 'prep');
  return { lookahead: wholeIn(p.lookahead, 1, 10, 'prep.lookahead'), sliceAhead: boolOf(p.slice_ahead, 'prep.slice_ahead') };
}

// lanes.effort (Stage 6 D9): the --effort of every lane session.
export function laneEffort(cfg = DEFAULTS) {
  return effortOf(sectionOf(cfg, 'lanes').effort ?? DEFAULTS.lanes.effort, 'lanes.effort');
}

// #26: lanes.preflight, what makes this machine ready for the tests (the services they need, such as a database): a
// start command and a readiness check, run before lanes start and before every test run (lib/lane-env.mjs). Not in
// DEFAULTS: without it (or with both commands empty) -> null, nothing runs, as before. -> { command, check,
// timeoutSeconds }. The time limit stays under half of build.timeout_min, the build path's limit on a whole test run.
const PREFLIGHT_KEYS = Object.freeze(['command', 'check', 'timeout_seconds']);
export function lanePreflight(cfg = DEFAULTS) {
  const raw = cfg?.lanes?.preflight;
  if (raw === undefined) return null;
  if (!isObj(raw)) throw badKey('lanes.preflight', 'must be an object: { "command": "<start command>", "check": "<readiness check>", "timeout_seconds": <seconds> }');
  const extra = Object.keys(raw).find((k) => !PREFLIGHT_KEYS.includes(k));
  if (extra !== undefined) throw badKey(`lanes.preflight.${extra}`, `unknown key (only ${PREFLIGHT_KEYS.join(', ')})`);
  const p = { command: '', check: '', timeout_seconds: 120, ...raw };
  for (const k of ['command', 'check']) if (typeof p[k] !== 'string' || p[k].includes('\0')) throw badKey(`lanes.preflight.${k}`, 'must be a command string (empty: none)');
  const timeoutSeconds = wholeIn(p.timeout_seconds, 1, 600, 'lanes.preflight.timeout_seconds', 'of seconds ');
  const t = wholeNum(cfg?.build?.timeout_min);
  const half = (Number.isInteger(t) && t >= 5 ? t : DEFAULTS.build.timeout_min) * 30;
  if (timeoutSeconds >= half) throw badKey('lanes.preflight.timeout_seconds', `must be less than half of build.timeout_min (${half} s)`);
  const command = p.command.trim();
  const check = p.check.trim();
  return command || check ? { command, check, timeoutSeconds } : null;
}

// #19: lanes.env, the variables every test run and every session of a lane slot or build worktree gets, {slot} in a
// value replaced by the slot's name (lib/lane-env.mjs). Not in DEFAULTS: without it -> {}. A name turbo or Claude Code
// set for a lane or a test run is refused (case-insensitive, as Windows reads names), and so is any other placeholder.
// Errors name the variable, never its value (it may be a secret). -> { NAME: template }
export const SLOT_TOKEN = '{slot}';
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_ENV_RE = /^(?:TURBO_|CLAUDE)|^(?:PATH|TMP|TEMP|TMPDIR|HOME|USERPROFILE|NODE_TEST_CONTEXT)$/i;
export function laneEnv(cfg = DEFAULTS) {
  const raw = cfg?.lanes?.env;
  if (raw === undefined) return {};
  if (!isObj(raw)) throw badKey('lanes.env', 'must be an object of variable names and values, for example { "TEST_DB": "app_test_{slot}" }');
  const out = {};
  const seen = new Set();
  for (const [name, value] of Object.entries(raw)) {
    if (!ENV_NAME_RE.test(name)) throw badKey('lanes.env', `${JSON.stringify(name)} is no variable name (letters, digits and _, not starting with a digit)`);
    if (RESERVED_ENV_RE.test(name)) throw badKey(`lanes.env.${name}`, 'is set by turbo or Claude Code itself (TURBO_*, CLAUDE*, PATH, TMP, TEMP, TMPDIR, HOME, USERPROFILE, NODE_TEST_CONTEXT)');
    if (seen.has(name.toUpperCase())) throw badKey(`lanes.env.${name}`, 'is listed twice (names differ only in case, one variable on Windows)');
    seen.add(name.toUpperCase());
    if (typeof value !== 'string' || /[\0\r\n]/.test(value)) throw badKey(`lanes.env.${name}`, 'must be a string on one line');
    const token = (value.match(/\{[^{}]*\}/g) ?? []).find((x) => x !== SLOT_TOKEN);
    if (token !== undefined) throw badKey(`lanes.env.${name}`, `has an unknown placeholder ${token} (only ${SLOT_TOKEN})`);
    out[name] = value;
  }
  return out;
}

// v0.13.4: the names of lanes.env that are the sessions' own, no matter of the code: ANTHROPIC_* says where every session
// of Claude Code goes, with which key and to which model. They are the main folder's alone, for what runs and for what a
// phase's branch brings (lib/main-owns.mjs codeConfig); a project that sets one there keeps it.
const SESSION_ENV_RE = /^ANTHROPIC_/i;
export const ofTheSessions = (name) => SESSION_ENV_RE.test(name);
// A lanes.env with the sessions' own names as from has them, every other as env has it; from's order first, so that a
// file written from it changes nowhere else. Both: an object, or anything else for none. -> object
export function withSessionEnv(env, from) {
  const [has, main] = [env, from].map((o) => (isObj(o) ? o : {}));
  const pick = (o, k) => (Object.hasOwn(o, k) ? [[k, o[k]]] : []);
  return Object.fromEntries([...Object.keys(main).flatMap((k) => pick(ofTheSessions(k) ? main : has, k)), ...Object.entries(has).filter(([k]) => !ofTheSessions(k))]);
}

// A path of the project in its plain form, or why it is none (test.lists, test.merge_skip, test.merge_always)
function projectPath(v, key) {
  if (v.includes('\\')) throw badKey(key, `"${v}" must use forward slashes`);
  if (v.startsWith('/') || /^[A-Za-z]:/.test(v)) throw badKey(key, `"${v}" must be relative to the project root`);
  if (v.split('/').includes('..')) throw badKey(key, `"${v}" must stay inside the project (no "..")`);
  return path.posix.normalize(v);
}

// GitHub #61 (v0.13.2: a merge of a change that nearly everything imports still ran every long end-to-end file, one of them
// for 7 minutes, and merges are tested one at a time). Not in DEFAULTS: without them nothing changes.
// - test.merge_skip: path masks (* and ? within a directory, ** across them) of the tests a merge of the build path leaves to
//   the phase's full run, but for the ones it changed (lib/test-changed.mjs planRun; lib/build.mjs keeps the account);
// - test.merge_always: test files every targeted run holds, whatever changed: what no import leads to (a test that starts a
//   built program, one that reads the source tree by itself), and the few a merge should run in spite of merge_skip.
// -> { skip: [mask], always: [file] }
export function mergeTestSettings(cfg = DEFAULTS) {
  const list = (key, what, one) => {
    const v = cfg?.test?.[key];
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.some((x) => typeof x !== 'string' || !x.trim())) throw badKey(`test.${key}`, `must be ${what}`);
    return [...new Set(v.map((x) => one(projectPath(x.trim(), `test.${key}`), `test.${key}`)))];
  };
  return {
    skip: list('merge_skip', 'a list of path masks, for example ["e2e/**"]', (m, key) => {
      if (m.endsWith('/') || m === '.') throw badKey(key, `"${m}" is a directory: "${m === '.' ? '' : m}**" names the files under it`);
      // taken literally they would name nothing, and nobody would hear of it
      if (m.startsWith('!') || /\{[^}]*,[^}]*\}/.test(m)) throw badKey(key, `"${m}": ! and {a,b} have no meaning here, only *, ? and **; write one mask for each path`);
      return m;
    }),
    always: list('merge_always', 'a list of test files, for example ["e2e/smoke.test.js"]', (f, key) => {
      if (/[*?]/.test(f) || f.endsWith('/') || f === '.') throw badKey(key, `"${f}" must be one exact file, not a pattern or a directory`);
      return f;
    }),
  };
}

// test.lists: the lists a project's tests compare the tree with (a fixture that names every route, scanned file or
// store writer). Measured over seven phases of one project: of 72 red runs after a merge, 50 were red only because a
// slice had added a file and nobody had updated such a list. Not in DEFAULTS: without it -> [], nothing changes. An
// entry: the test files that check the list, the pinned files, and optionally the command that rewrites those files
// from the tree (run in dir, a directory of the project). A path is one exact file, from the project root; a file only
// GSD or turbo writes is refused, since turbo commits what the command changes. -> [{ tests, files, refresh: command |
// null, dir }]
const LIST_KEYS = Object.freeze(['tests', 'files', 'refresh', 'dir']);
const OWN_PLANNING_RE = /^\.planning(?:\/[^/]*$|\/(?:turbo|workstreams)\/|$)/;
export function testLists(cfg = DEFAULTS) {
  const raw = cfg?.test?.lists;
  if (raw === undefined) return [];
  const shape = '{ "tests": ["<test file>"], "files": ["<pinned file>"], "refresh": "<command>", "dir": "<directory>" } (refresh and dir optional)';
  if (!Array.isArray(raw)) throw badKey('test.lists', `must be a list of ${shape}`);
  const seen = new Map(); // a command (and where it runs) -> its entry
  return raw.map((l, i) => {
    const at = `test.lists[${i}]`;
    if (!isObj(l)) throw badKey(at, `must be ${shape}`);
    const extra = Object.keys(l).find((k) => !LIST_KEYS.includes(k));
    if (extra !== undefined) throw badKey(`${at}.${extra}`, `unknown key (only ${LIST_KEYS.join(', ')})`);
    const paths = (k) => {
      if (!Array.isArray(l[k]) || !l[k].length || l[k].some((f) => typeof f !== 'string' || !f.trim())) throw badKey(`${at}.${k}`, 'must be a list of files of the project, at least one');
      return [...new Set(l[k].map((f) => {
        const p = projectPath(f.trim(), `${at}.${k}`);
        if (/[*?]/.test(p) || p.endsWith('/') || p === '.') throw badKey(`${at}.${k}`, `"${p}" must be one exact file, not a pattern or a directory`);
        return p;
      }))];
    };
    const tests = paths('tests');
    const files = paths('files');
    const own = files.find((f) => OWN_PLANNING_RE.test(f) || f.split('/').includes('.git'));
    if (own !== undefined) throw badKey(`${at}.files`, `"${own}" is git's, GSD's or turbo's own file`);
    for (const k of ['refresh', 'dir']) if (l[k] !== undefined && (typeof l[k] !== 'string' || l[k].includes('\0'))) throw badKey(`${at}.${k}`, `must be ${k === 'refresh' ? 'a command string (empty: none)' : 'a directory of the project (empty: its root)'}`);
    const dir = projectPath((l.dir ?? '').trim() || '.', `${at}.dir`).replace(/\/$/, '');
    const refresh = (l.refresh ?? '').trim() || null;
    // one command in two entries: what it changes for the other entry would read as a foreign file, and be undone
    const cmd = refresh && `${dir}\0${refresh}`;
    if (seen.has(cmd)) throw badKey(`${at}.refresh`, `is the command of test.lists[${seen.get(cmd)}] too: put their tests and files into one entry`);
    if (cmd) seen.set(cmd, i);
    return { tests, files, refresh, dir: dir === '.' ? '' : dir };
  });
}

// #57 (v0.13.2: the owner lowered build.max_builders in the main checkout because the machine ran out of memory, committed it
// and restarted turbo; the running phase went on with four builders, and nothing said so): a lane's slot has the config of
// the commit its branch began at. Which of it a phase that runs takes from the main checkout, as the supervisor does:
// - all of build.*, and lanes.effort and lanes.write_guard: how many sessions run, how hard they think, how long anything may
//   take, how a session is guarded. They say how the work is done on this machine, never what it is;
// - not test.*, lanes.install, lanes.env and lanes.preflight: they belong to the code. A test.full, a package manager or a
//   service's name that changed on the main branch goes with a change the phase does not have yet, and what a phase has
//   proved green under one test.full says nothing under another. They reach it when it takes the main branch in;
// - not lanes.dir, lanes.mode and lanes.copy: the slot and its worktrees stand where and as they were made.
// Since v0.13.4 the ANTHROPIC_* names of lanes.env are main's too (ofTheSessions above): they are about the sessions.
const RUN_LANES = Object.freeze(['effort', 'write_guard']);
const runPart = (cfg) => ({ build: cfg.build, lanes: Object.fromEntries(RUN_LANES.map((k) => [k, cfg.lanes?.[k]])) });
const KEPT_LANES = Object.freeze(['install', 'env', 'preflight', 'dir', 'mode', 'copy']);
const keptPart = (cfg) => ({ test: cfg.test, lanes: { ...Object.fromEntries(KEPT_LANES.map((k) => [k, cfg.lanes?.[k]])), env: withSessionEnv(cfg.lanes?.env, null) } });
// (told by name, never by value)
const envGap = (own, main) => configGap(own ?? {}, main ?? {}, 'lanes.env').map(({ key, a, b }) => ({ key, a: a === undefined ? a : 'another value', b: b === undefined ? b : 'as set there' }));
// The keys two configs differ in, down to the last object. -> [{ key: 'build.max_builders', a, b }]
export function configGap(a, b, at = '') {
  if (isObj(a) && isObj(b)) return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((k) => configGap(a[k], b[k], at ? `${at}.${k}` : k));
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null) ? [] : [{ key: at, a, b }];
}
// The config a build in this checkout works with. A main config that cannot be read, or that does not fit the rest of the
// slot's (a limit against another), changes nothing. -> { config, run: what it took (runPart, for status), taken: [{ key, a:
// the slot's, b: the main checkout's }], why: why nothing was taken | null }
export function buildConfig(root) {
  const own = loadConfig(root);
  const as = (config, taken = [], why = null) => ({ config, run: structuredClone(runPart(config)), taken, why });
  if (!isSlot(root)) return as(own);
  try {
    const all = loadConfig(stateRoot(root));
    const main = runPart(all);
    const config = { ...own, build: main.build, lanes: { ...own.lanes, ...main.lanes } };
    // (a lanes.env that is no object is left for laneEnv to refuse)
    const env = [own, all].every((c) => c.lanes?.env === undefined || isObj(c.lanes.env)) ? withSessionEnv(own.lanes?.env, all.lanes?.env) : null;
    if (env && (own.lanes?.env || Object.keys(env).length)) config.lanes.env = env;
    buildSettings(config);
    laneEffort(config);
    return as(config, [...configGap(runPart(own), main), ...(env ? envGap(own.lanes?.env, env) : [])]);
  } catch (err) {
    return as(own, [], String(err?.message ?? err));
  }
}
// What a phase in the slot at root works with that is not what its main checkout has now. run: what its build took when it
// started (buildConfig), null without one. -> { kept: [key], waits: [{ key, a: what it works with, b: the main checkout's }] }
export function phaseGap(root, main, run = null) {
  return { kept: configGap(keptPart(loadConfig(root)), keptPart(main)).map((x) => x.key), waits: run ? configGap(run, runPart(main)) : [] };
}

// build.* (Stage 6 §6.10; adopt_plans §6.8) -> { enabled, maxBuilders, maxSessions, effort: { <role> }, stallMin,
// timeoutMin, adoptPlans, flakeRerun, testSilenceMin, testMemoryPct } (v0.11.7: flake_rerun, the failing test files of a
// red run once more, alone; v0.13.1, #39: the guards of a test run, 0 is off)
export function buildSettings(cfg = DEFAULTS) {
  const b = sectionOf(cfg, 'build');
  if (!isObj(b.effort)) throw badKey('build.effort', `must be an object of roles (${BUILD_ROLES.join(', ')})`);
  const unknown = Object.keys(b.effort).find((r) => !BUILD_ROLES.includes(r));
  if (unknown !== undefined) throw badKey(`build.effort.${unknown}`, `unknown role (one of ${BUILD_ROLES.join(', ')})`);
  const effort = {};
  for (const r of BUILD_ROLES) effort[r] = effortOf(b.effort[r] ?? DEFAULTS.build.effort[r], `build.effort.${r}`);
  const stallMin = wholeIn(b.stall_min, 1, 120, 'build.stall_min', 'of minutes ');
  const timeoutMin = wholeIn(b.timeout_min, 5, 720, 'build.timeout_min', 'of minutes ');
  if (stallMin >= timeoutMin) throw badKey('build.stall_min', 'must be less than build.timeout_min');
  const testSilenceMin = zeroOrIn(b.test_silence_min, 5, 720, 'build.test_silence_min', 'of minutes ');
  if (testSilenceMin >= timeoutMin) throw badKey('build.test_silence_min', 'must be less than build.timeout_min');
  // (a preflight writes to a log of its own: to the test run's log it is silence)
  const preflightSeconds = wholeNum(cfg?.lanes?.preflight?.timeout_seconds);
  if (testSilenceMin && Number.isInteger(preflightSeconds) && preflightSeconds >= testSilenceMin * 60) throw badKey('build.test_silence_min', `must be longer than lanes.preflight.timeout_seconds (${preflightSeconds} s), during which a test run prints nothing`);
  return {
    enabled: boolOf(b.enabled, 'build.enabled'),
    maxBuilders: wholeIn(b.max_builders, 1, 12, 'build.max_builders'),
    maxSessions: wholeIn(b.max_sessions, 1, 20, 'build.max_sessions'),
    effort,
    stallMin,
    timeoutMin,
    adoptPlans: boolOf(b.adopt_plans, 'build.adopt_plans'),
    flakeRerun: boolOf(b.flake_rerun, 'build.flake_rerun'),
    testSilenceMin,
    testMemoryPct: zeroOrIn(b.test_memory_pct, 20, 400, 'build.test_memory_pct', '(percent of the machine\'s memory) '),
  };
}
