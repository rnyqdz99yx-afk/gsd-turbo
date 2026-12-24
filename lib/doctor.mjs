import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claudeHome, gsdCoreDir, ownCoreWaits, runDir, stateRoot } from './paths.mjs';
import { trackedRecords } from './agreed.mjs';
import { asks, asksHere } from './lead.mjs';
import { readVersion, versionClass, versionInRange, runGsdJson, GSD_TESTED_RANGE } from './gsd.mjs';
import { gsdUsable } from './contract.mjs';
import { parseAgents, resolveBin } from './claude.mjs';
import { buildSettings, loadConfig, fullEntries, lanesSettings, leanSettings, mergeTestSettings, pushSettings } from './config.mjs';
import { readJson } from './fsx.mjs';
import { LEAN_CONTEXT_WINDOW, LEAN_EFFORT, agentEffort, effortPaths, effortWanted } from './lean.mjs';
import { isTestFile, nestedTestPackages, targetingOffIn } from './test-changed.mjs';
import { telegramOff } from './telegram.mjs';
import { copiesMissing, depsPlan, listSlots, maskRegExp, slotsDir } from './slots.mjs';
import { claudeJsonPath, trustLine, trustState } from './trust.mjs';
import { readSupervisor } from './sup-state.mjs';
import { resolveBash, whichAbsolute, wslOnly } from './which.mjs';

const MIN_CLAUDE = '2.1.234';
// the first Claude Code that loads mods; the turbo-view live view (spec §7) needs it
export const MIN_CLAUDE_MODS = '2.1.290';
const CLAUDE_TIMEOUT_MS = 30000;
const AGENTS_ARGS = ['agents', '--json', '--all'];
const v = (s) => (/(\d+)\.(\d+)\.(\d+)/.exec(String(s)) || []).slice(1).map(Number);
const gte = (a, b) => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
};
// Whether a `git --version` output names a git the push scan works with (--diff-merges); false when it names no version.
export const gitScans = (text) => v(text).length === 3 && gte(v(text), [2, 31, 0]);
// Whether a `claude --version` output names a Claude Code that loads mods; false when it names no version.
export const supportsMods = (text) => v(text).length === 3 && gte(v(text), v(MIN_CLAUDE_MODS));

// `claude --version` output, trimmed; null when claude cannot be run.
export function claudeVersionText({ claudeBin = resolveBin(), exec = execFileSync } = {}) {
  if (claudeBin.unsupported) return null;
  try {
    return String(exec(claudeBin.cmd, [...(claudeBin.prefix || []), '--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false, timeout: CLAUDE_TIMEOUT_MS })).trim() || null;
  } catch {
    return null;
  }
}

const oneLine = (s) => String(s ?? '').replace(/\s*\r?\n\s*/g, ' ').trim().slice(0, 500);
// Why a command failed: spawn code (ENOENT, ETIMEDOUT, …), exit status, signal, stderr tail.
function failure(err) {
  const parts = [];
  if (typeof err?.code === 'string') parts.push(err.code === 'ENOENT' ? 'not found (ENOENT)' : err.code);
  if (typeof err?.status === 'number') parts.push(`exit status ${err.status}`);
  if (err?.signal) parts.push(`signal ${err.signal}`);
  const tail = oneLine(err?.stderr).slice(-200);
  if (tail) parts.push(tail);
  return parts.length ? parts.join(', ') : oneLine(err?.message) || 'unknown error';
}

// GSD's adaptive prompts key on GSD's own context_window (its workflows read it with config-get, 200000 when
// unset). Different from turbo's: a warning only, never part of the mode; nothing when either cannot be read.
function contextWindowCheck({ core, root, sh, add }) {
  let gsd;
  let turbo;
  try {
    gsd = sh(process.execPath, [path.join(core, 'bin', 'gsd-tools.cjs'), 'config-get', 'context_window', '--raw', '--cwd', root], { timeout: CLAUDE_TIMEOUT_MS }).trim();
    turbo = String(loadConfig(root).context_window);
  } catch {
    return;
  }
  if (!gsd) return;
  // Stage 6 §5.1: lean mode gives GSD 400000 for prompt sizing on purpose while turbo's real window decides pauses
  // (unless lean.keep names context_window: then the project's own value stands)
  let lean = false;
  try {
    const l = leanSettings(loadConfig(root));
    lean = l.enabled && !l.keep.includes('context_window');
  } catch {
    // a config error counts as lean off
  }
  if (gsd === turbo) add('context-window', true, gsd);
  else if (lean && gsd === String(LEAN_CONTEXT_WINDOW)) add('context-window', true, `lean: GSD ${gsd} for prompt sizing, turbo ${turbo} for pauses`);
  else add('context-window', true, `GSD's context_window is ${gsd}, turbo's is ${turbo}; GSD sizes its prompts by its own value (500000 or more gives executors the larger reads): make them agree with gsd-tools config-set context_window <tokens> or context_window in .planning/turbo/config.json${lean ? `; lean mode gives GSD ${LEAN_CONTEXT_WINDOW}: turbo-run lean apply` : ''}`, { warn: true });
}

// Stage 6 D8: the effort GSD's planner, assumptions analyzer and researcher run at (their frontmatter, machine-wide).
// Compared with lean mode's only in a project with lean on; a warning at most, never part of the mode.
function effortCheck({ root, env, add }) {
  const { agentsDir } = effortPaths({ env });
  const values = Object.keys(LEAN_EFFORT).map((a) => [a, agentEffort(agentsDir, a)]);
  if (values.every(([, x]) => x === null)) {
    add('gsd-effort', true, `GSD agents not found in ${agentsDir}: not checked`);
    return;
  }
  const shown = values.map(([a, x]) => `${a} ${x ?? 'missing'}`).join(', ');
  let lean = false;
  try {
    lean = Boolean(root) && leanSettings(loadConfig(root)).enabled;
  } catch {
    // a config error counts as lean off
  }
  if (!lean) {
    add('gsd-effort', true, shown);
    return;
  }
  // #56: a level of the user's own in ~/.gsd/defaults.json is what lean wants for that agent
  const { want, kept } = effortWanted({ env, home: env.USERPROFILE || env.HOME || os.homedir() });
  if (values.every(([a, x]) => x === want[a])) add('gsd-effort', true, `${shown} (lean${kept.length ? `; your own: ${kept.map((k) => k.agent).join(', ')}` : ''})`);
  else add('gsd-effort', true, `${shown}; lean wants ${Object.values(want).join(', ')}: turbo-run lean apply (GSD's effort sync, every project on this machine)`, { warn: true });
}

// v0.11.7 (#27): the bash turbo runs test.full, targeted jest and vitest runs and installs through (lib/which.mjs
// resolveBash), for this PATH. On Windows a bash that is only WSL's launcher fails, saying what to do; no bash at all
// passes with a warning (test.full falls back to the system shell). Never part of the mode. -> { ok, detail, warn? }
export function bashCheck({ root = null, env = process.env, platform = process.platform, exists } = {}) {
  const look = { env, platform, exclude: root ? [root] : [], ...(exists ? { exists } : {}) };
  const { bash, wsl } = resolveBash(look);
  if (wsl) return { ok: false, detail: wslOnly(wsl) };
  // elsewhere than Windows bash runs by its name: the one PATH names
  const at = platform === 'win32' ? bash : whichAbsolute('bash', look);
  return at ? { ok: true, detail: at } : { ok: true, detail: 'no bash found: test.full runs through the system shell, and a targeted jest or vitest run cannot run', warn: true };
}

const isLink = (p) => {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

// Stage 4 (spec §10): the lanes' slots, their trust and dependencies, and GSD's branching in them. Only in lanes.mode
// slots; never part of the mode (v0.3's single lane runs without slots). claude.json is read only when slots exist.
function laneChecks({ root, core, initOk, sh, add, claudeJson, slotDeps }) {
  let control;
  let config;
  let lanes;
  try {
    control = stateRoot(root);
    config = loadConfig(control);
    lanes = lanesSettings(config.lanes);
  } catch (e) {
    add('lane-slots', false, oneLine(e.message));
    return;
  }
  if (lanes.mode !== 'slots') {
    add('lane-slots', true, 'lanes.mode checkout: one lane in this checkout, no slots');
    return;
  }
  if (core && initOk) {
    let v = '';
    try {
      v = sh(process.execPath, [path.join(core, 'bin', 'gsd-tools.cjs'), 'config-get', 'git.branching_strategy', '--default', 'none', '--raw', '--cwd', control], { timeout: CLAUDE_TIMEOUT_MS }).trim();
    } catch {
      v = '';
    }
    if (!v) add('git-branching', true, 'git.branching_strategy cannot be read', { warn: true });
    else if (v === 'none') add('git-branching', true, 'none');
    else add('git-branching', false, `git.branching_strategy is ${v}: GSD would switch a slot's branch from origin/<default>; set it with gsd-tools config-set git.branching_strategy none`);
  }
  try {
    const gone = copiesMissing(control, config, slotDeps);
    const one = gone.length === 1;
    if (gone.length) add('lane-copy', true, `lanes.copy names ${gone.length} ${one ? 'file that is' : 'files that are'} not in this checkout, so no lane gets ${one ? 'it' : 'them'}: ${gone.join(', ')} (a whole folder is named with /**)`, { warn: true });
  } catch { /* git cannot be asked: lane-slots says so */ }
  let slots;
  try {
    slots = listSlots(control, config, slotDeps).filter((s) => s.state !== 'missing');
  } catch (e) {
    add('lane-slots', false, oneLine(e.message));
    return;
  }
  const dir = slotsDir(control, config);
  if (!slots.length) {
    add('lane-slots', true, `no slots yet in ${dir}: turbo-run lanes setup (start creates them)`, { warn: true });
    return;
  }
  const paths = (n) => `${n} changed path${n === 1 ? '' : 's'}`;
  const bad = slots.filter((s) => s.state !== 'free' && s.state !== 'busy');
  add('lane-slots', !bad.length, bad.length ? bad.map((s) => `lane-${s.k} ${s.state}${s.dirty.length ? ` (${paths(s.dirty.length)})` : ''}`).join('; ') : `${slots.length} slot(s) in ${dir}`);
  const ours = slots.filter((s) => s.state !== 'foreign');
  const untrusted = ours.filter((s) => trustState(s.path, { file: claudeJson }) !== 'trusted');
  add('lane-trust', !untrusted.length, untrusted.length ? untrusted.map((s) => trustLine(s.path, config.lang)).join('; ') : `${ours.length} slot(s) trusted`);
  const pending = [];
  const links = [];
  for (const s of ours) {
    try {
      for (const p of depsPlan(s.path, config)) {
        if (p.lockfile && isLink(path.join(p.cwd, 'node_modules'))) links.push(`lane-${s.k} ${p.dir || '.'}`);
        else if (p.action === 'install') pending.push(`lane-${s.k} ${p.dir || '.'}`);
      }
    } catch (e) {
      pending.push(`lane-${s.k} (${oneLine(e.message)})`);
    }
  }
  if (links.length) add('lane-deps', false, `node_modules is a link in ${links.join(', ')}: a slot installs its own dependencies (remove the link, not its target)`);
  else if (pending.length) add('lane-deps', true, `installs at the next job: ${pending.join(', ')}`, { warn: true });
  else add('lane-deps', true, 'up to date');
}

// GitHub #61: what test.merge_skip and test.merge_always come to in this project, a warning where they do not do what they
// say. No line without them. off: targetingOffIn's entries, where every merge runs everything whatever they name.
function mergeTestsCheck({ config, entries, files, off, add }) {
  const { skip, always } = mergeTestSettings(config);
  if (!skip.length && !always.length) return;
  const held = (f) => entries.some((e) => !e.dir || f.startsWith(`${e.dir}/`));
  const tests = files.filter((f) => isTestFile(f) && held(f));
  const masks = skip.map((m) => [m, maskRegExp(m)]);
  const left = tests.filter((f) => !always.includes(f) && masks.some(([, re]) => re.test(f)));
  const wrong = [
    ...masks.filter(([, re]) => !tests.some((f) => re.test(f))).map(([m]) => `the mask ${m} fits no test file that test.full holds`),
    ...always.filter((f) => !files.includes(f)).map((f) => `git does not track ${f}, so it does not run`),
    ...always.filter((f) => files.includes(f) && !held(f)).map((f) => `${f} is in no directory of test.full, so it does not run`),
    ...(skip.length && !buildSettings(config).enabled ? ['the build path is off (build.enabled), and only its merges leave tests out: every run holds them'] : []),
    ...(skip.length ? off.map(({ label }) => `in ${label} targeted tests are off, so nothing is left out there`) : []),
  ];
  const what = [
    ...(skip.length ? [`a merge of a build leaves out ${left.length} of ${tests.length} test files unless it changed them, and the phase's full run holds them`] : []),
    ...(always.length ? [`${always.length} run${always.length === 1 ? 's' : ''} with every targeted run`] : []),
  ].join('; ');
  add('merge-tests', true, wrong.length ? `${what}. But ${wrong.join('; ')}` : what, wrong.length ? { warn: true } : {});
}

// #61: a phase's build keeps the account of what its merges left out until its full run has held them (lib/build.mjs leftOut).
// One that ended another way (completed by hand, its branch merged by hand) left them untested: told while its code is in this
// checkout and no green full run on record covers it. -> [warning]
function neverRan(root, entries, sh) {
  const git = (...args) => {
    try {
      return sh('git', args, { cwd: root }).trim();
    } catch {
      return null; // no such commit here, or it is no ancestor
    }
  };
  let names = [];
  try {
    names = fs.readdirSync(runDir(root));
  } catch { /* no run yet */ }
  return names.flatMap((n) => {
    const phase = /^build-p(.+)\.json$/.exec(n)?.[1];
    const { files, at } = (phase && readJson(path.join(runDir(root), n), null)?.leftOut) || {};
    if (!Array.isArray(files) || !files.length || !/^[0-9a-f]{40,64}$/.test(at) || git('merge-base', '--is-ancestor', at, 'HEAD') === null) return [];
    const place = git('rev-parse', '--git-path', 'turbo-last-green');
    const green = place ? readJson(path.resolve(root, place), null) : null;
    const covers = (e) => /^[0-9a-f]{40,64}$/.test((e.dir ? green?.entries?.[e.dir] : green)?.fullSha) && git('merge-base', '--is-ancestor', at, (e.dir ? green.entries[e.dir] : green).fullSha) !== null;
    if (entries.every(covers)) return [];
    const shown = files.length > 5 ? `${files.slice(0, 5).join(', ')} and ${files.length - 5} more` : files.join(', ');
    return [`phase ${phase}: ${files.length} test file(s) its merges left out (test.merge_skip) have run in no full run since: ${shown}. The phase's own full run holds them; if its build does not go on, run TURBO_FULL=1 turbo-run test-changed`];
  });
}

// `bashFrom` (tests): what the bash check looks bash up with (platform, env, exists); by default this machine's.
export function doctor({ root, env = process.env, exec = execFileSync, claudeBin = resolveBin('claude', { env, root }), claudeJson = claudeJsonPath(env), slotDeps = {}, bashFrom = {} } = {}) {
  const checks = [];
  // warn: true marks a check that passes with a warning (it never changes the mode)
  const add = (name, ok, detail = '', extra = {}) => checks.push({ name, ok, detail, ...extra });
  const sh = (cmd, args, opts = {}) => String(exec(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false, ...opts }));
  // claude never runs through a shell: the resolved binary plus its prefix args (e.g. node + cli.js).
  const claude = (args) => sh(claudeBin.cmd, [...(claudeBin.prefix || []), ...args], { timeout: CLAUDE_TIMEOUT_MS });

  add('node', gte(v(process.versions.node), [20, 0, 0]), process.versions.node);
  let claudeOut = null; // claude --version output, for the turbo-view-mod check
  let gitVersion = null;
  try {
    const out = sh('git', ['--version']);
    add('git', /git version/.test(out));
    gitVersion = v(out);
  } catch (e) { add('git', false, `git --version failed: ${failure(e)}`); }
  const bash = bashCheck({ root, env, ...bashFrom });
  add('bash', bash.ok, bash.detail, bash.warn ? { warn: true } : {});
  if (claudeBin.unsupported) {
    add('claude-version', false, claudeBin.unsupported);
    add('claude-agents', false, 'skipped: claude cannot be run');
  } else {
    try {
      const out = claude(['--version']);
      claudeOut = out.trim();
      add('claude-version', gte(v(out), v(MIN_CLAUDE)), `${out.trim()} (need >=${MIN_CLAUDE})`);
    } catch (e) { add('claude-version', false, `claude --version failed: ${failure(e)}`); }
    // The exact call the supervisor makes; an output format it cannot read makes `start` refuse.
    let agents = null;
    try { agents = claude(AGENTS_ARGS); } catch (e) { add('claude-agents', false, `claude ${AGENTS_ARGS.join(' ')} failed: ${failure(e)}`); }
    if (agents !== null) {
      // the supervisor's own parser; its messages never contain the CLI output
      try { parseAgents(agents); add('claude-agents', true); } catch (e) { add('claude-agents', false, `claude ${AGENTS_ARGS.join(' ')}: ${oneLine(e.message)}`); }
    }
  }
  add('project', !!root, root || 'no .planning directory found');
  // outside a project the installed gsd-core (the config directory's) is still found and reported
  const core = gsdCoreDir(root, env);
  const ver = core ? readVersion(core) : null;
  // v0.13.3: not agreed to on this computer yet; never part of the mode, said where the project came with something to agree to
  if (root && asksHere(root)) add('agreed', true, asks(root) === 'lead' ? "the settings say that Claude leads this project, and nobody has agreed to that on this computer yet: no run starts (turbo-run config offer, the turbo-config skill)" : 'nobody has agreed on this computer yet that turbo works in this project: nothing of it runs (turbo-run config agree, the turbo-config skill)', { warn: true });
  add('gsd-core', !!core, core || (ownCoreWaits(root, env) ? "gsd-core not found: the project's own copy (.claude/gsd-core) does not run before somebody on this computer agreed to turbo's work here (turbo-run config agree)" : 'gsd-core not found'));
  // A GSD newer than the tested range (the same major) is not judged by its number: what turbo reads from it is
  // checked on this project, read-only (lib/contract.mjs), once init manager answers.
  const newer = !!ver && !!root && versionClass(ver) === 'newer';
  let gsdOk = !!ver && versionInRange(ver);
  if (!newer) add('gsd-version', gsdOk, `${ver || '?'} (tested ${GSD_TESTED_RANGE})`);
  let initOk = false;
  if (core && root) {
    try { runGsdJson(core, ['init', 'manager'], { cwd: root, exec }); initOk = true; } catch (e) { add('gsd-init-manager', false, oneLine(e.message)); }
    if (initOk) add('gsd-init-manager', true);
  }
  if (newer) {
    const usable = initOk ? gsdUsable(core, root, { exec }) : { ok: false, detail: `${ver} (tested ${GSD_TESTED_RANGE})` };
    gsdOk = usable.ok;
    add('gsd-version', usable.ok, usable.ok ? `${usable.detail}; turbo-run update brings a release tested with it` : usable.detail, usable.ok ? { warn: true } : {});
  }
  // Stage 2: /turbo-phase needs its skill, the turbo-uat agent and GSD's hook listing (G6).
  const home = claudeHome(env);
  for (const [name, file] of [['turbo-phase-skill', path.join(home, 'skills', 'turbo-phase', 'SKILL.md')], ['turbo-uat-agent', path.join(home, 'agents', 'turbo-uat.md')]]) {
    const ok = fs.existsSync(file);
    add(name, ok, ok ? '' : `${file} missing (run node install.mjs)`);
  }
  // Stage 3: the turbo-view mod (spec §7) loads on Claude Code >= 2.1.290 only; this check never changes the mode.
  const modFile = path.join(home, 'skills', 'turbo-view', 'hooks', 'hooks.json');
  if (!supportsMods(claudeOut)) add('turbo-view-mod', true, `${claudeOut ? `Claude Code ${claudeOut} has no mods (need >=${MIN_CLAUDE_MODS})` : 'Claude Code version unknown'}: turbo-run status --watch shows the run`);
  else if (fs.existsSync(modFile)) add('turbo-view-mod', true);
  else add('turbo-view-mod', false, `${modFile} missing: no /turbo-view and no turbo pane (while no run is on: git pull and node install.mjs in the gsd-turbo clone, then open a new Claude Code session)`);
  if (core && root && initOk) {
    try {
      const listed = Array.isArray(runGsdJson(core, ['loop', 'render-hooks', 'verify:post'], { cwd: root, exec }).activeHooks);
      add('gsd-render-hooks', listed, listed ? '' : 'loop render-hooks verify:post returned no activeHooks list');
    } catch (e) {
      add('gsd-render-hooks', false, oneLine(e.message));
    }
  }
  if (core && root && initOk) contextWindowCheck({ core, root, sh, add });
  effortCheck({ root, env, add });
  // test.full: a list that is not valid, and each nested package with its own test script that no entry runs, are
  // warnings; they do not change the mode
  const warnings = [];
  if (root) {
    try {
      const entries = fullEntries(loadConfig(root).test?.full, root);
      let files = [];
      try { files = sh('git', ['ls-files', '-z'], { cwd: root, maxBuffer: 256 * 1024 * 1024 }).split('\0').filter(Boolean); } catch { /* not a git repository: nothing is tracked */ }
      const records = trackedRecords(root);
      if (records.length) warnings.push(`git keeps ${records.length} of turbo's own records (${records.slice(0, 3).join(', ')}${records.length > 3 ? ', …' : ''}): they are one computer's, and every other one that gets them reads them as its own; take them out of git with git rm -r --cached --ignore-unmatch -- .planning/turbo/run .planning/turbo/logs .planning/turbo/locks`);
      for (const p of nestedTestPackages(root, files)) {
        if (!entries.some((e) => e.dir === p.dir)) warnings.push(`nested package ${p.dir} has its own test script that test.full does not run`);
      }
      // v0.13.2 (GitHub #58): a project's config that switches targeted tests off was told nowhere but in each run's own log
      const off = files.length ? targetingOffIn(root, entries, files) : [];
      for (const { label, why } of off) warnings.push(`targeted tests are off in ${label}: ${why}; every merge of a build runs all of its tests`);
      mergeTestsCheck({ config: loadConfig(root), entries, files, off, add });
      warnings.push(...neverRan(root, entries, sh));
    } catch (e) {
      warnings.push(oneLine(e.message));
    }
  }
  // push (spec §6, S2): the scan shows merges with --diff-merges, git 2.31 and newer. A failed check while push.mode is
  // on, a warning while it is off; never part of the mode
  if (root && gitVersion?.length === 3) {
    let mode = 'off';
    try {
      mode = pushSettings(loadConfig(root).push).mode;
    } catch {
      // a broken push setting is reported by start and status
    }
    const shown = gitVersion.join('.');
    const scanOk = gitScans(shown);
    if (mode !== 'off') add('git-push-scan', scanOk, scanOk ? `git ${shown}` : `git ${shown}; push.mode ${mode} needs git 2.31 or newer (the push scan uses --diff-merges)`);
    else if (!scanOk) warnings.push(`git ${shown} is older than 2.31: push.mode other than off would not work (the push scan uses --diff-merges)`);
  }
  // Telegram answers (S1b): answer.telegram on while the channel cannot work is a warning naming why, never a value
  if (root) {
    let why = null;
    try {
      why = telegramOff(loadConfig(root), env);
    } catch {
      // a broken config is reported above
    }
    if (why) warnings.push(`answer.telegram is on, but Telegram answers are off: ${why}`);
  }
  // Stage 4 (spec §10): lane slots; never part of the mode
  if (root) laneChecks({ root, core, initOk, sh, add, claudeJson, slotDeps });
  // a supervisor.json a crash damaged (lib/sup-state.mjs): a warning with what to do; never part of the mode
  if (root) {
    let damaged = null;
    try {
      damaged = readSupervisor(root).damaged;
    } catch { /* a slot whose control root cannot be named: reported by the lane checks */ }
    if (damaged?.unreadable) add('supervisor-state', true, `supervisor.json cannot be read (${damaged.why}): check the file and the disk; start refuses until it reads again`, { warn: true });
    else if (damaged) add('supervisor-state', true, `supervisor.json is damaged (${damaged.why}), most likely by a machine crash: turbo-run start keeps it aside and rebuilds the lanes`, { warn: true });
  }
  const stage2 = ['turbo-phase-skill', 'turbo-uat-agent', 'gsd-render-hooks'].every((n) => checks.some((c) => c.name === n && c.ok));
  const hard = ['node', 'git', 'claude-version', 'claude-agents', 'project', 'gsd-core', 'gsd-init-manager'];
  const failedHard = checks.some((c) => hard.includes(c.name) && !c.ok) || !initOk;
  return { mode: failedHard ? 'unsupported' : gsdOk && stage2 ? 'full' : 'safe', checks, warnings };
}
