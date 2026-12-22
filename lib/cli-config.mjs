import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS, deepMerge, pushSettings, readConfigFile } from './config.mjs';
import { createGh, githubRepo } from './ci.mjs';
import { gitScans } from './doctor.mjs';
import { writeJsonAtomic } from './fsx.mjs';
import { TURBO_CONFIG_REL } from './project-init.mjs';
import { createGit, currentBranch } from './push.mjs';
import { OWN_WAY, TOGGLES, TOGGLE_NAMES, WAYS, WAY_NAMES, applyChanges, changedSince, chooseToggles, chosenWay, describeConfig, matchWay, notesFor, planChanges, planKeep, runsOnPush, telegramState, toggleWords } from './workflow-config.mjs';

// v0.12.0: turbo-run config, the command behind /turbo-config (lib/workflow-config.mjs holds the ways of working).
export const CONFIG_USAGE = `usage: turbo-run config show [--json] | config ways [--json] | config apply <${WAY_NAMES.join('|')}> [--with <${TOGGLE_NAMES.join('|')}>]... [--without <toggle>]... (--dry-run | --yes) [--json] | config keep (--dry-run | --yes) [--json]`;

// The GitHub repository of a remote's address, for printing and for gh -> { repo, host } or { why }. An address may carry
// a password, and one with an unescaped @, : or / in it splits in the wrong place: only an address with at most one @,
// before the host, and a full host name is read; anything else is told without a word of it.
export function remoteRepo(url) {
  const s = String(url ?? '').trim();
  const rest = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const ats = rest.split('@').length - 1;
  if (ats > 1 || (ats === 1 && rest.indexOf('@') > rest.search(/[/]|$/))) return { why: 'unreadable' };
  const repo = githubRepo(s);
  if (!repo) return { why: 'other' };
  const parts = repo.split('/');
  const host = parts.length === 3 ? parts[0] : 'github.com';
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host)) return { why: 'alias' };
  return { repo, host };
}

const STOPS = 'without it the first finished phase stops and waits for you';
// What sending to GitHub needs on this machine and in this repository -> { branch, checks: [{ name, state: 'ok' |
// 'missing' | 'unsure', detail, stops }] } in turbo's own words: nothing git or gh printed is shown. stops: true when the
// first finished phase would stop for the user.
export function githubChecks({ root, config, git, gh }) {
  const checks = [];
  const add = (name, state, detail, stops = false) => checks.push({ name, state, detail, stops });
  const ask = (fn) => {
    try {
      return fn();
    } catch {
      return null;
    }
  };
  const version = /\d+\.\d+\.\d+/.exec(String(ask(() => git(['--version'])) ?? ''))?.[0];
  if (!version) add('git', 'missing', `git cannot be run: install git 2.31 or newer; ${STOPS}`, true);
  else if (!gitScans(version)) add('git', 'missing', `git ${version} is too old: update to 2.31 or newer (turbo looks for secrets with it before it sends anything); ${STOPS}`, true);
  else add('git', 'ok', version);

  // a branch turbo merges phases into: never none (detached HEAD) and never a lane's (lib/slots.mjs mainBranch)
  let branch = null;
  let known = true;
  try {
    branch = currentBranch(git);
  } catch {
    known = false;
  }
  if (!known) add('branch', 'unsure', 'git did not say which branch this project folder is on');
  else if (!branch) add('branch', 'missing', `this project folder is on no branch (git calls it a detached HEAD): ${STOPS}; fix: git switch <your main branch>`, true);
  else if (branch.startsWith('turbo/')) add('branch', 'missing', `this project folder is on ${branch}, a working branch of turbo's own: ${STOPS}; fix: git switch <your main branch>`, true);
  else add('branch', 'ok', `this project folder is on ${branch}`);

  const { remote } = pushSettings(config.push);
  const url = ask(() => String(git(['remote', 'get-url', '--push', remote])).trim());
  const at = url ? remoteRepo(url) : null;
  if (!url) add('remote', 'missing', `this project has no address on GitHub yet (no git remote ${remote}): ${STOPS}; fix: git remote add ${remote} <address of the repository>`, true);
  else if (at.why === 'other') add('remote', 'missing', `${remote} is not a GitHub repository: turbo would send the code there, but sees no checks`);
  else if (at.why === 'alias') add('remote', 'unsure', `the address of ${remote} uses a short host name from your ssh settings, so turbo cannot tell which server it is and would see no checks; with the full host name in the address (git remote set-url ${remote} <address>) it can`);
  else if (at.why) add('remote', 'unsure', `the address of ${remote} cannot be read safely (an @ or a / in its user name or password, most likely); keep the login out of the address: git remote set-url ${remote} <address without a login>`);
  else add('remote', 'ok', `${remote} is ${at.repo}`);

  if (url && branch && !branch.startsWith('turbo/')) {
    // asked of the remote itself: a branch deleted there still has its local copy (refs/remotes)
    const refs = ask(() => String(git(['ls-remote', '--heads', remote, `refs/heads/${branch}`])));
    if (refs === null) add('branch on the remote', 'unsure', `${remote} did not answer (the network, or its login): turbo sends only to a branch that is there already; git ls-remote --heads ${remote} shows why`);
    else if (!refs.split(/\r?\n/).some((l) => l.endsWith(`\trefs/heads/${branch}`))) add('branch on the remote', 'missing', `${branch} is not on ${remote} yet: ${STOPS}; fix: git push -u ${remote} HEAD (this sends the branch there now)`, true);
    else add('branch on the remote', 'ok', `${remote} has ${branch}`);
  }

  const without = 'without it turbo sends the code but sees no result of the checks';
  const host = at?.host ?? null;
  const login = `gh auth login${host && host !== 'github.com' ? ` --hostname ${host}` : ''}`;
  if (ask(() => gh(['--version'])) === null) add('gh', 'missing', `the GitHub command line tool (gh) is not installed or not on PATH: install it, then ${login}; ${without}`);
  else if (!host) add('gh', 'unsure', 'installed; its login was not asked, because the server is not known');
  else if (ask(() => gh(['auth', 'status', '--hostname', host])) === null) add('gh', 'missing', `gh has no working login for ${host}: ${login}; ${without}`);
  else add('gh', 'ok', `logged in to ${host}`);

  // GitHub reads the workflows at the top of the repository, which may be above the project
  const top = String(ask(() => git(['rev-parse', '--show-toplevel'])) ?? '').trim() || root;
  const dir = path.join(top, '.github', 'workflows');
  let files = [];
  let readable = true;
  try {
    files = fs.readdirSync(dir).filter((f) => /\.ya?ml$/i.test(f)).sort();
  } catch (e) {
    readable = e.code === 'ENOENT';
  }
  const runs = files.map((f) => ({ f, says: ask(() => runsOnPush(fs.readFileSync(path.join(dir, f), 'utf8'), branch)) ?? 'unsure' }));
  const named = (says) => runs.filter((r) => r.says === says).map((r) => r.f).join(', ');
  const none = 'turbo then waits a few minutes, finds no checks and goes on without their result';
  if (named('yes')) add('checks on GitHub', 'ok', `${named('yes')} runs when ${branch ?? 'a branch'} is sent`);
  else if (named('unsure') || !readable) add('checks on GitHub', 'unsure', `could not tell whether ${named('unsure') || 'a file in .github/workflows'} runs when ${branch ?? 'this branch'} is sent; look at its "on:" part. If nothing runs: ${none}`);
  else add('checks on GitHub', 'missing', `no file in .github/workflows runs when ${branch ?? 'a branch'} is sent: ${none}; to have checks, add a workflow with "on: push"`);
  return { branch, checks };
}

const show = (v) => (v === undefined ? 'not set' : JSON.stringify(v));
const OWN_WORDS = 'your own settings';
const wayLine = ({ way, flipped, toggles }) => (way === OWN_WAY ? `${OWN_WORDS} (they match none of the ways: turbo-run config ways)` : `${way}${flipped.length ? `, with ${toggleWords(Object.fromEntries(flipped.map((t) => [t, toggles[t]])))}` : ''}`);
const STATE_WORDS = { ok: 'ok', missing: 'missing', unsure: 'could not tell' };

function parse(args) {
  const r = { pos: [], on: [], off: [], flags: new Set() };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--project') i++;
    else if (a === '--with' || a === '--without') {
      const v = args[++i];
      if (!v || v.startsWith('-')) return { error: `${a} needs a toggle: ${TOGGLE_NAMES.join(', ')}` };
      (a === '--with' ? r.on : r.off).push(v);
    } else if (a.startsWith('-')) r.flags.add(a);
    else r.pos.push(a);
  }
  const [sub, ...rest] = r.pos;
  const writes = ['--json', '--dry-run', '--yes'];
  const allowed = { show: ['--json'], ways: ['--json'], apply: writes, keep: writes };
  if (!Object.hasOwn(allowed, sub ?? '')) return { error: sub === undefined ? '' : `unknown config command ${JSON.stringify(sub)}` };
  const stray = [...r.flags].find((f) => !allowed[sub].includes(f)) ?? (sub === 'apply' ? rest[1] : rest[0] ?? (r.on.length || r.off.length ? '--with or --without' : undefined));
  if (stray !== undefined) return { error: `config ${sub} does not take ${stray}` };
  if (sub === 'apply' && !rest.length) return { error: 'config apply needs a way of working' };
  if (r.flags.has('--dry-run') && r.flags.has('--yes')) return { error: 'give --dry-run or --yes, not both' };
  return { ...r, sub, way: rest[0] };
}

const NOT_SET_UP = `no ${TURBO_CONFIG_REL} yet: run turbo-run init first; nothing was written`;
const oneLine = (e) => String(e?.code ?? e?.message ?? e).split(/\r?\n/)[0];

// What the user owes git after a write: turbo merges no phase while a tracked file has uncommitted changes
// (lib/merge.mjs mainNotReady). -> { state: 'tracked' | 'untracked' | 'ignored' | 'unknown', text }
function gitDuty(git) {
  const says = (args) => {
    try {
      git(args);
      return true;
    } catch (e) {
      return e?.status === 1 ? false : null;
    }
  };
  const tracked = says(['ls-files', '--error-unmatch', '--', TURBO_CONFIG_REL]);
  if (tracked) return { state: 'tracked', text: `commit ${TURBO_CONFIG_REL} now: turbo merges no finished phase while this change is uncommitted` };
  if (tracked === null) return { state: 'unknown', text: `git did not say whether ${TURBO_CONFIG_REL} is in the repository; if it is, commit it: turbo merges no finished phase while the change is uncommitted` };
  if (says(['check-ignore', '-q', '--', TURBO_CONFIG_REL])) return { state: 'ignored', text: `${TURBO_CONFIG_REL} is kept out of git in this project: nothing to commit` };
  return { state: 'untracked', text: `${TURBO_CONFIG_REL} is not in git yet: commit it before the first run` };
}

// turbo-run config ... -> exit code: 0 done, 1 nothing written (neither --dry-run nor --yes, no config, a write that
// failed), 2 usage (an unknown way or toggle too), 3 refused (turbo runs). A broken config throws the config error (bin:
// exit 1). deps: { busy: () => why | null, validate: (config) throws a config error, git, gh, write }.
export function runConfigCommand(args, { root = null, out = (l) => process.stdout.write(`${l}\n`), err = (l) => process.stderr.write(`${l}\n`), env = process.env, deps = {} } = {}) {
  const a = parse(args);
  if (a.error !== undefined) {
    if (a.error) err(a.error);
    err(CONFIG_USAGE);
    return 2;
  }
  const json = a.flags.has('--json');
  if (a.sub === 'ways') {
    const ways = WAY_NAMES.map((name) => ({ name, text: WAYS[name].text, toggles: WAYS[name].toggles, changes: planChanges(DEFAULTS, name).changes }));
    const toggles = TOGGLE_NAMES.map((name) => ({ name, text: TOGGLES[name].text, means: TOGGLES[name].means ?? [] }));
    if (json) {
      out(JSON.stringify({ ways, toggles }, null, 2));
      return 0;
    }
    for (const w of ways) {
      out(`${w.name}: ${w.text}`);
      out(`  toggles: ${toggleWords(w.toggles)}`);
      if (!w.changes.length) out('  the same as the defaults');
      for (const c of w.changes) out(`  ${c.key}: ${show(c.from)} → ${show(c.to)}`);
      out('');
    }
    out('toggles, each on with --with <name> and off with --without <name>:');
    for (const t of toggles) {
      out(`  ${t.name}: ${t.text}`);
      for (const m of t.means) out(`    - ${m}`);
    }
    out('decide is off in every way; a project where it is on keeps it until you switch it off yourself');
    return 0;
  }

  if (!root) {
    err('no .planning directory found');
    return 1;
  }
  const file = path.join(root, ...TURBO_CONFIG_REL.split('/'));
  const merged = (raw) => deepMerge(structuredClone(DEFAULTS), raw);
  const raw = readConfigFile(root); // a broken file stops here
  if (a.sub === 'show') {
    const config = merged(raw);
    deps.validate?.(config);
    const match = matchWay(config);
    const topics = describeConfig(config);
    const chosen = chosenWay(config);
    const changed = changedSince(config, match);
    const telegram = telegramState(config, env);
    const busy = deps.busy?.() ?? null;
    if (json) {
      out(JSON.stringify({ configured: raw !== null, ...match, chosen, changedSince: changed, busy, telegram, topics }, null, 2));
      return 0;
    }
    if (raw === null) out(`no ${TURBO_CONFIG_REL} yet (turbo-run init creates it): these are the defaults`);
    out(`way of working: ${wayLine(match)}`);
    out(`chosen: ${chosen === null ? 'not yet (/turbo-config)' : chosen === OWN_WAY ? 'to keep the settings of this project as they are' : `${chosen}${changed ? ' (the settings were changed since)' : ''}`}`);
    for (const t of topics) {
      out(`${t.title}: ${t.text}`);
      out(`  ${Object.entries(t.settings).map(([k, v]) => `${k} ${show(v)}`).join(' · ')}`);
    }
    out(`Telegram messages: ${telegram.text}`);
    if (busy) out(`now: ${busy}`);
    return 0;
  }

  if (a.sub === 'apply') {
    try {
      chooseToggles(a.way, a);
    } catch (e) {
      err(e.message);
      err(CONFIG_USAGE);
      return 2;
    }
  }
  // init sets up more than this file (GSD's test command, lean mode): apply never stands in for it
  if (raw === null) {
    err(NOT_SET_UP);
    return 1;
  }
  const yes = a.flags.has('--yes');
  // next: the file's own content with the plan's keys (writing the merged config would turn every default into a setting
  // of the project); after: the same as the run will read it
  const work = (content) => {
    const config = merged(content);
    const plan = a.sub === 'keep' ? planKeep(config) : planChanges(config, a.way, a);
    const next = applyChanges(content, plan);
    const after = merged(next);
    deps.validate?.(after);
    return { plan, next, after };
  };
  let w = work(raw);
  const git = deps.git ?? createGit(root, { env });
  const { branch, checks } = w.plan.toggles?.github ? githubChecks({ root, config: w.after, git, gh: deps.gh ?? createGh(root, { env }) }) : { branch: null, checks: [] };
  // the checks may take a minute (git and gh ask the network): what is written is computed from the file as it is now
  const busy = deps.busy?.() ?? null;
  const fresh = readConfigFile(root);
  if (fresh === null) {
    err(NOT_SET_UP);
    return 1;
  }
  w = work(fresh);
  const { plan, next, after } = w;
  const applied = yes && !busy && (plan.changes.length > 0 || plan.recordChanged);
  if (applied) {
    try {
      (deps.write ?? writeJsonAtomic)(file, next);
    } catch (e) {
      err(`${TURBO_CONFIG_REL} cannot be written (${oneLine(e)}); nothing was changed`);
      return 1;
    }
  }
  const duty = applied ? gitDuty(git) : null;
  const notes = a.sub === 'keep' ? [] : notesFor(after, plan.toggles, { branch });
  const telegram = telegramState(after, env);

  if (json) out(JSON.stringify({ way: plan.way, toggles: plan.toggles, decideKept: plan.decideKept ?? null, changes: plan.changes.map((c) => ({ ...c, from: c.from ?? null })), record: plan.record, recordChanged: plan.recordChanged, checks, telegram, notes, busy, applied, git: duty }, null, 2));
  else if (a.sub === 'keep') out('the settings of this project stay as they are; only this choice is recorded (way "custom")');
  else {
    out(`way of working: ${plan.way} (${toggleWords(plan.toggles)})`);
    out(plan.changes.length ? `changes in ${TURBO_CONFIG_REL}:` : 'no setting changes');
    for (const c of plan.changes) {
      out(`  ${c.key}: ${show(c.from)} → ${show(c.to)}`);
      out(`    ${c.why}`);
    }
    if (plan.decideKept) out(`  decide stays ${plan.toggles.decide ? 'on, as this project has it (off with --without decide)' : 'off (on with --with decide)'}`);
    if (plan.recordChanged) out(`  way, way_toggles: the choice itself, ${plan.way}`);
    if (checks.length) out('what sending to GitHub needs:');
    for (const c of checks) out(`  ${STATE_WORDS[c.state].padEnd(14)} ${c.name}: ${c.detail}`);
    out(`Telegram messages: ${telegram.text}`);
    out('good to know:');
    for (const n of notes) out(`  - ${n}`);
  }
  const how = 'turbo reads its settings when it starts: stop it at a pause (/turbo-autonomous stop), write this, then start it again';
  if (yes && busy) {
    err(`refused: ${busy}; ${how}; nothing was written`);
    return 3;
  }
  if (yes) {
    if (!json) {
      out(applied ? `written: ${file}` : 'nothing to change: the settings and the choice are already so');
      if (duty) out(duty.text);
    }
    return 0;
  }
  if (!json && busy) out(`${busy}: --yes refuses until it is stopped; ${how}`);
  if (a.flags.has('--dry-run')) {
    if (!json) out('dry run: nothing was written');
    return 0;
  }
  err('nothing was written: add --yes to write this, or --dry-run to only look');
  return 1;
}
