import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS, EFFORT_BEFORE, agreeHere, agreedHere, asAgreed, deepMerge, disagreeHere, laneEnv, lanePreflight, pushSettings, readConfigFile, testLists } from './config.mjs';
import { agreeToWork, agreed, trackedRecords, yesFile } from './agreed.mjs';
import { createGh, githubRepo } from './ci.mjs';
import { gitScans } from './doctor.mjs';
import { jsonInForm, writeTextAtomic } from './fsx.mjs';
import { leavePlan, leaveUndo, leaveWords, writeLeave } from './claude-settings.mjs';
import { broughtWords, leadOffer, workOffer } from './lead-offer.mjs';
import { repoVisibility } from './journal.mjs';
import { asks, asksHere, deploysItself, journalPlace, leads, toldOfFull, untoldOfFull } from './lead.mjs';
import { dirKey, ownCoreWaits } from './paths.mjs';
import { TURBO_CONFIG_REL, knownFullCommand } from './project-init.mjs';
import { configBool, createGit, currentBranch } from './push.mjs';
import { maskSecrets } from './secrets.mjs';
import { SETTINGS_LOCAL } from './slots.mjs';
import { OWN_WAY, TOGGLES, TOGGLE_NAMES, WAYS, WAY_NAMES, applyChanges, changedSince, chooseToggles, chosenWay, describeConfig, matchWay, notesFor, planChanges, planKeep, runsOnPush, telegramState, toggleWords, workFacts } from './workflow-config.mjs';

// v0.12.0: turbo-run config, the command behind /turbo-config (lib/workflow-config.mjs holds the ways of working).
export const CONFIG_USAGE = `usage: turbo-run config show [--json] | config ways [--json] | config offer [--json] | config folder (--dry-run | --yes) [--json] | config apply <${WAY_NAMES.join('|')}> [--with <${TOGGLE_NAMES.join('|')}>]... [--without <toggle>]... [--deploy | --no-deploy] [--no-folder] (--dry-run | --yes) [--json] | config keep (--dry-run | --yes) [--json] | config agree (--dry-run | --yes) [--json] | config told`;

// The GitHub repository of a remote's address, for printing and for gh -> { repo, host } or { why }. An address may carry
// a password, and one with an unescaped @, : or / in it splits in the wrong place: only an address with at most one @,
// before the host, and a readable host name is read; anything else is told without a word of it. A host name of one word
// is a server's own in a web address, and may be a short name of the ssh settings in an ssh one.
export function remoteRepo(url) {
  const s = String(url ?? '').trim();
  const rest = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const ats = rest.split('@').length - 1;
  if (ats > 1 || (ats === 1 && rest.indexOf('@') > rest.search(/[/]|$/))) return { why: 'unreadable' };
  const repo = githubRepo(s);
  if (!repo) return { why: 'other' };
  const parts = repo.split('/');
  const host = parts.length === 3 ? parts[0] : 'github.com';
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(host)) return { why: 'unreadable' };
  if (!host.includes('.') && !/^(?:https?|git):/i.test(s)) return { why: 'alias' };
  return { repo, host };
}

const WAITS = 'the first finished phase stops and waits for you';
const STOPS = `without it ${WAITS}`;
const NO_RUN = 'turbo cannot run phases from here, with GitHub or without';
// The time limit of each look at the network: a preview answers soon, or says that it could not tell.
const LOOK_MS = 15000;
// git's words when a remote wants a login nobody gives
const WANTS_LOGIN = /could not read (?:Username|Password)|terminal prompts disabled|Authentication failed|Permission denied/i;

// What turbo needs of this machine and this repository -> { branch, checks: [{ name, state: 'ok' | 'missing' | 'unsure',
// detail, stops, noStart }] } in turbo's own words: nothing git or gh printed is shown. missing: the tool or the files say
// so; a look that failed or timed out is unsure. noStart: no phase can run here at all, with GitHub or without; stops:
// the phases run, and the first finished one would stop for the user, because its code cannot be sent (code: which piece
// is missing, for lib/lead-offer.mjs). github false (a
// way that sends nothing): only what keeps turbo from running here, if anything does.
export function projectChecks({ root, config, git, gh, github = true }) {
  const checks = [];
  const add = (name, state, detail, { stops = false, noStart = false, code = null } = {}) => checks.push({ name, state, detail, stops, noStart, ...(code ? { code } : {}) });
  // { out } or, when the call failed, { out: null, e }: each check tells a clear «no» by the tool's exit code or words
  const look = (fn) => {
    try {
      return { out: String(fn() ?? '').trim() };
    } catch (e) {
      return { out: null, e };
    }
  };
  const slots = config.lanes?.mode !== 'checkout';

  const says = look(() => git(['--version']));
  const version = /\d+\.\d+\.\d+/.exec(says.out ?? '')?.[0];
  const noGit = says.out === null && (says.e?.message === 'ENOENT' || typeof says.e?.status === 'number');
  if (noGit) add('git', 'missing', `git cannot be run: ${NO_RUN}; install git 2.31 or newer`, { noStart: true });
  else if (!version) add('git', 'unsure', 'git did not say its version; turbo needs 2.31 or newer to send code');
  else if (github && !gitScans(version)) add('git', 'missing', `git ${version} is too old: update to 2.31 or newer (turbo looks for secrets with it before it sends anything); ${STOPS}`, { stops: true, code: 'old-git' });
  else add('git', 'ok', version);

  // the top of the repository: slots clone it whole (lib/slots.mjs setupSlots), and GitHub reads the workflows there
  const top = noGit ? { out: null } : look(() => git(['rev-parse', '--show-toplevel']));
  const noRepo = /not a git repository/i.test(top.e?.message ?? '');
  if (noRepo) add('repository', 'missing', `this folder is no git repository, and turbo keeps its work in git: ${NO_RUN}; fix: git init, then commit what is in the folder`, { noStart: true });
  else if (top.e) add('repository', 'unsure', 'git did not say which repository this folder belongs to; git status here shows why');
  else if (slots && top.out && dirKey(top.out) !== dirKey(root)) add('repository', 'missing', `this project is a folder inside a bigger repository (${top.out}), and turbo gives each phase its own copy of a whole repository: ${NO_RUN}, unless lanes.mode is checkout (one phase at a time, in this folder)`, { noStart: true });

  let branch = null;
  if (top.out !== null) {
    // a branch turbo merges phases into: never none (detached HEAD) and never a lane's (lib/slots.mjs mainBranch)
    const at = look(() => currentBranch(git) ?? '');
    branch = at.out || null;
    const fix = 'fix: git switch <your main branch>';
    if (at.e) add('branch', 'unsure', 'git did not say which branch this project folder is on');
    else if (!branch && slots) add('branch', 'missing', `this project folder is on no branch (git calls it a detached HEAD): ${NO_RUN}; ${fix}`, { noStart: true });
    else if (!branch) add('branch', 'missing', `this project folder is on no branch (git calls it a detached HEAD): ${STOPS}; ${fix}`, { stops: true, code: 'detached' });
    else if (slots && branch.startsWith('turbo/')) add('branch', 'missing', `this project folder is on ${branch}, a working branch of turbo's own: ${NO_RUN}; ${fix}`, { noStart: true });
    else add('branch', 'ok', `this project folder is on ${branch}`);
  }
  if (!github) return { branch, checks: checks.filter((c) => c.noStart || (c.state === 'unsure' && c.name !== 'git')) };

  const { remote } = pushSettings(config.push);
  let host = null;
  if (top.out !== null) {
    const url = look(() => git(['remote', 'get-url', '--push', remote]));
    const at = url.out ? remoteRepo(url.out) : null;
    host = at?.host ?? null;
    const mirror = url.out ? look(() => configBool(git, `remote.${remote}.mirror`)) : { out: 'false' };
    if (url.e && url.e.status !== 2) add('remote', 'unsure', `git did not say whether this project has a remote ${remote}; git remote -v shows what it has`);
    else if (!url.out) add('remote', 'missing', `this project has no address on GitHub yet (no git remote ${remote}): ${STOPS}; fix: make an empty PRIVATE repository on GitHub, then git remote add ${remote} <its address> and git push ${remote} HEAD (this sends the branch there now, with its whole history)`, { stops: true, code: 'no-remote' });
    else if (mirror.out === 'true') add('remote', 'missing', `${remote} is set up as a mirror, and turbo never sends to one: ${WAITS}; fix, when it need not be one: git config remote.${remote}.mirror false`, { stops: true, code: 'mirror' });
    else if (mirror.e) add('remote', 'unsure', `git did not say whether ${remote} is set up as a mirror (remote.${remote}.mirror); turbo never sends to one`);
    else if (at.why === 'other') add('remote', 'missing', `turbo does not read the address of ${remote} as one of a GitHub repository (https://github.com/<owner>/<repository> and git@github.com:<owner>/<repository> are): it would send the code there, but sees no checks`);
    else if (at.why === 'alias') add('remote', 'unsure', `the address of ${remote} uses a short host name from your ssh settings, so turbo cannot tell which server it is and would see no checks; with the full host name in the address (git remote set-url ${remote} <address>) it can`);
    else if (at.why) add('remote', 'unsure', `the address of ${remote} cannot be read safely (an @ or a / in its user name or password, most likely); keep the login out of the address: git remote set-url ${remote} <address without a login>`);
    else add('remote', 'ok', `${remote} is ${at.repo}`);

    if (url.out && branch) {
      const name = 'branch on the remote';
      // asked of the remote itself: a branch deleted there still has its local copy (refs/remotes)
      const refs = look(() => git(['ls-remote', '--heads', remote, `refs/heads/${branch}`], { timeout: LOOK_MS, askpass: false }));
      const tip = refs.out?.split(/\r?\n/).find((l) => l.endsWith(`\trefs/heads/${branch}`))?.split('\t')[0];
      // turbo sends only what builds on the branch there: its last commit must be in the branch here (lib/push.mjs)
      const has = tip ? look(() => git(['cat-file', '-e', tip], { timeout: LOOK_MS, askpass: false })) : {};
      const held = has.out === undefined || has.e ? has : look(() => git(['merge-base', '--is-ancestor', tip, 'HEAD']));
      const shows = `git ls-remote --heads ${remote} shows more`;
      if (refs.e && WANTS_LOGIN.test(refs.e.message)) add(name, 'unsure', `could not look without a login: ${remote} asks for one, and this look opens no password window; turbo sends only to a branch that is there already; ${shows}`);
      else if (refs.e) add(name, 'unsure', `${remote} did not answer (the network, or its login): turbo sends only to a branch that is there already; ${shows}`);
      else if (!tip) {
        // a separate push address: turbo reads the branch at the other one, where git push does not send
        const from = look(() => git(['remote', 'get-url', remote]));
        const fix = from.out && from.out !== url.out ? `it has to be at the address ${remote} is read from, and git push sends to another one (git remote -v shows both)` : `git push ${remote} HEAD (this sends the branch there now)`;
        add(name, 'missing', `${branch} is not on ${remote} yet: ${STOPS}; fix: ${fix}`, { stops: true, code: 'no-branch' });
      } else if (held.out !== null) add(name, 'ok', `${remote} has ${branch}; whether you may write there was not checked`);
      else if (held.e.status === 1) add(name, 'missing', `${remote} has commits on ${branch} that this folder lacks: until you bring them in, ${WAITS}; fix: git pull --no-rebase ${remote} ${branch}`, { stops: true, code: 'behind' });
      else add(name, 'unsure', `${remote} has ${branch}, but git did not say whether everything on it is in this folder too; if not, ${WAITS}`);
    }
  }

  const without = 'without it turbo sends the code but sees no result of the checks';
  const on = host && host !== 'github.com' ? ` --hostname ${host}` : '';
  const tool = look(() => gh(['--version']));
  const auth = host && !tool.e ? look(() => gh(['auth', 'status', '--hostname', host])) : {};
  if (tool.e?.unavailable) add('gh', 'missing', `the GitHub command line tool (gh) is not installed or not on PATH: install it, then gh auth login${on}; ${without}`);
  else if (tool.e) add('gh', 'unsure', `the GitHub command line tool (gh) did not answer; ${without}`);
  else if (!host) add('gh', 'unsure', 'installed; its login was not asked, because the server is not known');
  else if (!auth.e) add('gh', 'ok', `logged in to ${host}`);
  else if (/not logged in/i.test(auth.e.message)) add('gh', 'missing', `gh has no login for ${host}: gh auth login${on}; ${without}`);
  // gh says «the token is invalid» without a network too
  else add('gh', 'unsure', `gh could not use its login for ${host}: no network, or a login that is no longer good; gh auth status --hostname ${host} shows more, gh auth login${on} makes a new one; ${without}`);

  const dir = path.join(top.out || root, '.github', 'workflows');
  let files = [];
  let readable = true;
  try {
    files = fs.readdirSync(dir).filter((f) => /\.ya?ml$/i.test(f)).sort();
  } catch (e) {
    readable = e.code === 'ENOENT';
  }
  const runs = files.map((f) => ({ f, says: look(() => runsOnPush(fs.readFileSync(path.join(dir, f), 'utf8'), branch)).out ?? 'unsure' }));
  const named = (word) => runs.filter((r) => r.says === word).map((r) => r.f).join(', ');
  const none = 'turbo then waits a few minutes, finds no checks and goes on without their result';
  if (named('yes')) add('checks on GitHub', 'ok', `${named('yes')} runs when ${branch ?? 'a branch'} is sent`);
  else if (named('unsure') || !readable) add('checks on GitHub', 'unsure', `could not tell whether ${named('unsure') || 'a file in .github/workflows'} runs when ${branch ?? 'this branch'} is sent; look at its "on:" part. If nothing runs: ${none}`);
  else add('checks on GitHub', 'missing', `no file in .github/workflows runs when ${branch ?? 'a branch'} is sent: ${none}; to have checks, add a workflow with "on: push"`);
  return { branch, checks };
}

// #56: the levels init wrote into configs before v0.13.2, all six as they were: nobody chose them, and they stay
const oldEffort = (raw) => Object.entries(EFFORT_BEFORE).every(([r, level]) => raw?.build?.effort?.[r] === level);
const own = Object.entries(DEFAULTS.build.effort).map(([r, level]) => `${r} ${level}`).join(', ');
const OLD_EFFORT = {
  en: `these levels were written into ${TURBO_CONFIG_REL} when the project was set up; turbo's own are higher since v0.13.2 (${own}): take build.effort out of that file to get them (it uses more tokens)`,
  ru: `эти уровни записаны в ${TURBO_CONFIG_REL} при настройке проекта; с v0.13.2 свои уровни у turbo выше (${own}): уберите build.effort из этого файла, чтобы они действовали (токенов уйдёт больше)`,
};
const show = (v) => (v === undefined ? 'not set' : JSON.stringify(v));
const OWN_WORDS = 'your own settings';
const wayLine = ({ way, flipped, toggles }) => (way === OWN_WAY ? `${OWN_WORDS} (they match none of the ways /turbo-config offers)` : `${way}${flipped.length ? `, with ${toggleWords(Object.fromEntries(flipped.map((t) => [t, toggles[t]])))}` : ''}`);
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
  const allowed = { show: ['--json'], ways: ['--json'], offer: ['--json'], folder: writes, apply: [...writes, '--deploy', '--no-deploy', '--no-folder'], keep: writes, agree: writes, told: [] };
  if (!Object.hasOwn(allowed, sub ?? '')) return { error: sub === undefined ? '' : `unknown config command ${JSON.stringify(sub)}` };
  const stray = [...r.flags].find((f) => !allowed[sub].includes(f)) ?? (sub === 'apply' ? rest[1] : rest[0] ?? (r.on.length || r.off.length ? '--with or --without' : undefined));
  if (stray !== undefined) return { error: `config ${sub} does not take ${stray}` };
  if (sub === 'apply' && !rest.length) return { error: 'config apply needs a way of working' };
  if (r.flags.has('--dry-run') && r.flags.has('--yes')) return { error: 'give --dry-run or --yes, not both' };
  if (r.flags.has('--deploy') && r.flags.has('--no-deploy')) return { error: 'give --deploy or --no-deploy, not both' };
  const own = ['--deploy', '--no-deploy', '--no-folder'].find((f) => r.flags.has(f));
  if (own && Object.hasOwn(WAYS, rest[0]) && rest[0] !== 'full') return { error: `${own} belongs to the way full` };
  return { ...r, sub, way: rest[0], deploy: r.flags.has('--deploy') ? true : r.flags.has('--no-deploy') ? false : undefined };
}

const NOT_SET_UP = `no ${TURBO_CONFIG_REL} yet: run turbo-run init first; nothing was written`;
const oneLine = (e) => String(e?.code ?? e?.message ?? e).split(/\r?\n/)[0];

// v0.13.3: what of a project that came from somewhere else turbo would run or open here, for whoever is asked for the
// yes (lib/lead-offer.mjs broughtWords). work: the question about turbo's work alone, which says GitHub and deploys too.
function broughtBy(root, config, { work = false } = {}) {
  const full = config.test?.full;
  const entries = Array.isArray(full) ? full.map((e) => (typeof e === 'string' ? e : `${e?.command} (${e?.dir || '.'})`)) : full ? [full] : [];
  const before = lanePreflight(config);
  const copy = config.lanes?.copy;
  const usual = JSON.stringify(copy) === JSON.stringify(DEFAULTS.lanes.copy);
  return {
    core: ownCoreWaits(root), tests: entries, install: config.lanes?.install ?? '', installs: config.lanes?.mode !== 'checkout', before: before ? [before.command, before.check].filter(Boolean) : [],
    lists: testLists(config).map((l) => l.refresh).filter(Boolean), boot: config.uat?.boot ?? '', seed: config.uat?.seed ?? '',
    env: Object.entries(laneEnv(config)).map(([k, v]) => (maskSecrets(`${k}=${v}`) === `${k}=${v}` ? `${k}=${v}` : `${k}=[secret]`)), copy: usual || !Array.isArray(copy) || config.lanes?.mode === 'checkout' ? [] : copy, dir: config.lanes?.dir ?? '',
    ...(work ? { github: pushSettings(config.push).mode !== 'off', decide: config.autonomy === 'max', deploy: ['snapshot', 'command', 'health', 'rollback'].map((k) => config.deploy?.[k]).filter((c) => typeof c === 'string' && c.trim()) } : {}),
  };
}
// A yes is not taken while git tracks turbo's own records of a run: they came with the project, and turbo would read them as
// this computer's (notes "from the owner", locks that name a process).
function foreignRecords(root) {
  const list = agreed(root) ? [] : trackedRecords(root);
  if (!list.length) return null;
  return `git keeps ${list.length} of turbo's own records in this project (${list.slice(0, 3).join(', ')}${list.length > 3 ? ', …' : ''}): they belong to the computer that wrote them, and here turbo would take them for its own. Take them out first: git rm -r --ignore-unmatch -- .planning/turbo/run .planning/turbo/logs .planning/turbo/locks, then commit; nothing was written`;
}

// What the user owes git after a write: turbo merges no phase while a tracked file has uncommitted changes
// (lib/merge.mjs mainNotReady). -> { state: 'tracked' | 'untracked' | 'ignored' | 'unknown', text }
function gitDuty(git, config) {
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
  if (says(['check-ignore', '-q', '--', TURBO_CONFIG_REL])) return { state: 'ignored', text: `${TURBO_CONFIG_REL} is kept out of git in this project, so there is nothing to commit${config.lanes?.mode === 'checkout' ? '' : '; but phases work in their own copies of the repository, made from what is in git, and will not see these settings: let git keep the file (take it out of .gitignore) and commit it'}` };
  return { state: 'untracked', text: `${TURBO_CONFIG_REL} is not in git yet: commit it before the first run` };
}

// turbo-run config ... -> exit code: 0 done, 1 nothing written (neither --dry-run nor --yes, no config, a write that
// failed), 2 usage (an unknown way or toggle too), 3 refused (turbo runs). A broken config throws the config error (bin:
// exit 1). deps: { busy: () => why | null, validate: (config) throws a config error, git, gh, write: (file, text), journal:
// (root) => lib/lead.mjs journalPlace's, visibility: (root) => lib/journal.mjs repoVisibility's }.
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
  // the session told the user of the way full (/turbo-update; the start page marks it itself): not told again
  if (a.sub === 'told') {
    const was = untoldOfFull(root);
    toldOfFull(root);
    out(was ? 'noted: this project was told of the way full' : 'nothing to note: this project was told already, or knows the way');
    return 0;
  }
  const file = path.join(root, ...TURBO_CONFIG_REL.split('/'));
  const merged = (raw) => deepMerge(structuredClone(DEFAULTS), raw);
  const raw = readConfigFile(root); // a broken file stops here
  if (a.sub === 'show') {
    const config = merged(raw);
    deps.validate?.(config);
    const match = matchWay(config);
    // a list is the owner's own; a wrong entry in it is the test run's to refuse, not this look's
    const here = asAgreed(root, config);
    const open = asksHere(root) ? asks(root) : null;
    const topics = describeConfig(here, { noFull: Array.isArray(config.test?.full) ? null : knownFullCommand(root, config).why ?? null });
    const chosen = chosenWay(config);
    const changed = changedSince(config, match);
    const telegram = telegramState(config, env);
    const busy = deps.busy?.() ?? null;
    if (json) {
      out(JSON.stringify({ configured: raw !== null, lead: leads(here), asksHere: open !== null, asks: open, deploysItself: deploysItself(here), untold: untoldOfFull(root), oldEffort: oldEffort(raw), ...match, chosen, changedSince: changed, busy, telegram, topics }, null, 2));
      return 0;
    }
    if (raw === null) out(`no ${TURBO_CONFIG_REL} yet (turbo-run init creates it): these are the defaults`);
    out(`way of working: ${wayLine(match)}`);
    if (open === 'lead') out('  nobody has agreed to that on this computer yet: until somebody does (turbo-run config offer), nobody leads here and no run starts');
    if (open === 'work') out('  nobody has agreed on this computer yet that turbo works in this project: until somebody does (turbo-run config agree), nothing of it runs');
    out(`chosen: ${chosen === null ? 'not yet (/turbo-config)' : chosen === OWN_WAY ? 'to keep the settings of this project as they are' : `${chosen}${changed ? ' (the settings were changed since)' : ''}`}`);
    for (const t of topics) {
      out(`${t.title}: ${t.text}`);
      out(`  ${t.line ?? Object.entries(t.settings).map(([k, v]) => `${k} ${show(v)}`).join(' · ')}`);
      if (t.id === 'effort' && oldEffort(raw)) out(`  ${OLD_EFFORT[here.lang === 'ru' ? 'ru' : 'en']}`);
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
  // v0.13.3: the yes to turbo's work here, where its user leads it: one question, and no file of the project changes
  if (a.sub === 'agree') {
    const config = merged(raw);
    deps.validate?.(config);
    const open = asks(root);
    if (open === 'lead') {
      err('this project is set up for Claude to lead it: show that screen instead, its yes covers this one (turbo-run config offer); nothing was written');
      return 1;
    }
    const offer = workOffer(config.lang, { free: config.lane_permission_mode === 'bypassPermissions', ...broughtBy(root, config, { work: true }) });
    const yes = a.flags.has('--yes');
    const foreign = open && foreignRecords(root);
    if (open && yes && !foreign) {
      try {
        agreeToWork(root, env);
      } catch (e) {
        err(`the yes could not be written down on this computer (${oneLine(e)}): do this again`);
        return 1;
      }
    }
    if (json) out(JSON.stringify({ open: open !== null, ...offer, ...(foreign ? { first: foreign } : {}), applied: Boolean(open && yes && !foreign) }, null, 2));
    else if (!open) out('nothing to ask: turbo works in this project on this computer already');
    else if (!yes) for (const l of [...offer.say, offer.question, ...offer.options.map((o) => `  ${o.label}: ${o.description}`)]) out(l);
    else if (!foreign) out(`written: ${yesFile(root, env)} (this computer's, for this folder; no file of the project changed)`);
    if (foreign) err(foreign);
    if (foreign && yes) return 1;
    if (!open || yes || a.flags.has('--dry-run')) return 0;
    err('nothing was written: add --yes once the user said yes, or --dry-run to only look');
    return 1;
  }
  // init sets up more than this file (GSD's test command, lean mode): apply never stands in for it
  if (raw === null) {
    err(NOT_SET_UP);
    return 1;
  }
  // v0.13.0: the one screen that asks for the yes to the way full, in the project's language, read-only
  if (a.sub === 'offer') {
    const config = merged(raw);
    deps.validate?.(config);
    const git = deps.git ?? createGit(root, { env: { ...env, LC_ALL: 'C' } });
    const gh = deps.gh ?? createGh(root, { env, timeout: LOOK_MS });
    const { branch, checks } = projectChecks({ root, config: merged(applyChanges(raw, planChanges(config, 'full'))), git, gh });
    const stop = checks.find((c) => c.stops || c.noStart);
    // the changes of the first option, the way as it would be with it
    const decide = config.autonomy === 'max';
    const plan = planChanges(config, 'full', { deploy: true, ...(stop ? { off: ['github', ...(decide ? ['decide'] : [])] } : decide ? { off: ['decide'] } : {}) });
    const after = merged(applyChanges(raw, plan));
    const leave = leavePlan(root, after, { git });
    const offer = leadOffer(after.lang, { branch, github: !stop ? 'on' : stop.code ?? 'cannot-run', seen: stop ? null : (deps.visibility ?? ((r) => repoVisibility(r, { gh })))(root), decide, changes: plan.changes, journal: (deps.journal ?? journalPlace)(root), folder: leaveWords(leave, after.lang), keepFile: leave.state === 'invalid', ...(agreed(root) ? {} : { brought: broughtBy(root, after) }), ...workFacts(after) });
    if (json) out(JSON.stringify({ ...offer, checks, busy: deps.busy?.() ?? null }, null, 2));
    else for (const l of [...offer.say, offer.question, ...offer.options.map((o) => `  ${o.label}: ${o.description}`)]) out(l);
    return 0;
  }
  const yes = a.flags.has('--yes');
  // v0.13.0: the slots folder alone, for a sitting whose session has no leave for it yet (the user said yes to that one
  // question): no setting of turbo changes, so a run goes on meanwhile
  if (a.sub === 'folder') {
    const config = merged(raw);
    const git = deps.git ?? createGit(root, { env: { ...env, LC_ALL: 'C' } });
    const plan = leavePlan(root, config, { git });
    const lang = config.lang === 'ru' ? 'ru' : 'en';
    const text = leaveWords(plan, lang);
    if (!leads(asAgreed(root, config))) {
      err('config folder is for a project that Claude leads on this computer; nothing was written');
      return 1;
    }
    if (yes && ['invalid', 'tracked'].includes(plan.state)) {
      err(`refused: ${text}; nothing was written`);
      return 1;
    }
    let applied = false;
    if (yes && plan.state === 'add') {
      try {
        writeLeave(root, plan, { git, ...(deps.write ? { write: deps.write } : {}) });
        applied = true;
      } catch (e) {
        err(`${SETTINGS_LOCAL} cannot be written (${oneLine(e)}); nothing was changed`);
        return 1;
      }
    }
    if (json) out(JSON.stringify({ state: plan.state, dir: plan.dir, file: plan.file, text, undo: plan.dir ? leaveUndo(plan, lang) : null, applied }, null, 2));
    else out(applied ? `written: ${plan.file} (${plan.dir}). ${leaveUndo(plan)}` : text || (plan.state === 'none' ? 'nothing to add: the phases work in the project folder itself' : `nothing to add: ${SETTINGS_LOCAL} names ${plan.dir} already`));
    if (yes || a.flags.has('--dry-run')) return 0;
    err('nothing was written: add --yes to write this, or --dry-run to only look');
    return 1;
  }
  // next: the file's own content with the plan's keys (writing the merged config would turn every default into a setting
  // of the project); after: the same as the run will read it
  const work = (content) => {
    const file = merged(content);
    // a leave to deploy that somebody gave on another computer is none here
    const config = file.way_deploy === true && !agreedHere(root)?.deploy ? { ...file, way_deploy: false } : file;
    const plan = a.sub === 'keep' ? planKeep(config) : planChanges(config, a.way, a);
    const next = applyChanges(content, plan);
    const after = merged(next);
    deps.validate?.(after);
    return { plan, next, after };
  };
  const open = asks(root);
  if (a.sub === 'keep' && open) {
    err(open === 'lead' ? 'this project is set up for Claude to lead it, and nobody has agreed to that on this computer yet: show the screen first (turbo-run config offer); nothing was written' : 'nobody has agreed on this computer yet that turbo works in this project: ask that first (turbo-run config agree); nothing was written');
    return 1;
  }
  const foreign = open && foreignRecords(root);
  if (foreign && yes) {
    err(`refused: ${foreign}`);
    return 1;
  }
  const brought = open && !agreed(root) ? broughtBy(root, merged(raw)) : null;
  let w = work(raw);
  // the checks read git's words, so in English
  const git = deps.git ?? createGit(root, { env: { ...env, LC_ALL: 'C' } });
  const github = Boolean(w.plan.toggles?.github);
  const { branch, checks } = a.sub === 'keep' ? { branch: null, checks: [] } : projectChecks({ root, config: w.after, git, gh: deps.gh ?? createGh(root, { env, timeout: LOOK_MS }), github });
  // the checks may take half a minute (git and gh ask the network): what is written is computed from the file as it is now
  const busy = deps.busy?.() ?? null;
  const fresh = readConfigFile(root);
  if (fresh === null) {
    err(NOT_SET_UP);
    return 1;
  }
  w = work(fresh);
  const { plan, next, after } = w;
  const writes = plan.changes.length > 0 || plan.recordChanged;
  const refused = yes && busy && writes;
  // v0.13.0, the way full: the leave of the leading session (lib/claude-settings.mjs), before the config: a file that
  // cannot take it stops the whole change, so that what the user agreed to is written whole or not at all
  const lang = after.lang === 'ru' ? 'ru' : 'en';
  const skip = a.flags.has('--no-folder');
  const leave = a.sub === 'apply' && (leads(after) || leads(merged(fresh))) ? leavePlan(root, after, { git }) : null;
  const adds = Boolean(leave) && leads(after) && !skip && leave.state === 'add';
  let takeBack = null;
  if (yes && !refused && leave && leads(after) && !skip && leave.state === 'invalid') {
    err(`refused: ${SETTINGS_LOCAL} of this project: ${leave.why}; nothing was written: mend the file, or add --no-folder to leave it as it is`);
    return 1;
  }
  if (yes && !refused && adds) {
    try {
      takeBack = writeLeave(root, leave, { git, ...(deps.write ? { write: deps.write } : {}) });
    } catch (e) {
      err(`${SETTINGS_LOCAL} cannot be written (${oneLine(e)}); nothing was changed`);
      return 1;
    }
  }
  const applied = yes && !busy && writes;
  if (applied) {
    try {
      // a link stays one: the file it names is written
      const target = fs.realpathSync(file);
      (deps.write ?? writeTextAtomic)(target, jsonInForm(fs.readFileSync(target, 'utf8'), next));
    } catch (e) {
      try {
        takeBack?.();
      } catch (e2) {
        err(`${SETTINGS_LOCAL} was changed and could not be put back (${oneLine(e2)}). ${leaveUndo(leave)}`);
      }
      err(`${TURBO_CONFIG_REL} cannot be written (${oneLine(e)}); nothing was changed`);
      return 1;
    }
  }
  // the yes itself, or the end of it, on this computer: also when the config said the same already
  if (yes && !refused && a.sub === 'apply') {
    try {
      if (leads(after)) agreeHere(root, { deploy: plan.record.way_deploy === true });
      else disagreeHere(root);
    } catch (e) {
      err(`the choice could not be recorded for this computer (${oneLine(e)}): do this again`);
      return 1;
    }
  }
  const duty = applied ? gitDuty(git, after) : null;
  // whoever chose here has seen the way full
  if (yes && !refused) toldOfFull(root);
  const notes = a.sub === 'keep' ? [] : [...(foreign ? [foreign] : []), ...broughtWords(lang, brought)].concat(notesFor(after, plan.toggles, { branch, ...(leads(after) ? { journal: (deps.journal ?? journalPlace)(root), folder: leaveWords(leave, lang, { skip }) } : {}) }));
  // leaving the way: the folder may be the user's own entry, so it is named, never removed
  if (leave?.state === 'has' && !leads(after)) notes.push(`${SETTINGS_LOCAL} of this project still lets Claude Code work in ${leave.dir}. ${leaveUndo(leave)}`);
  const folder = leave && leads(after) ? { state: skip && leave.state !== 'has' && leave.state !== 'none' ? 'left' : leave.state, dir: leave.dir, file: leave.file, applied: takeBack !== null, undo: leave.dir ? leaveUndo(leave, lang) : null } : null;
  const telegram = telegramState(after, env);

  if (json) out(JSON.stringify({ way: plan.way, toggles: plan.toggles, decideKept: plan.decideKept ?? null, changes: plan.changes.map((c) => ({ ...c, from: c.from ?? null })), record: plan.record, recordChanged: plan.recordChanged, checks, telegram, notes, busy, applied, folder, git: duty }, null, 2));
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
    if (checks.length) out(`what turbo needs here${github ? ', and to send to GitHub' : ''}:`);
    for (const c of checks) out(`  ${STATE_WORDS[c.state].padEnd(14)} ${c.name}: ${c.detail}`);
    out(`Telegram messages: ${telegram.text}`);
    out('good to know:');
    for (const n of notes) out(`  - ${n}`);
  }
  const how = 'turbo reads its settings when it starts: stop it at a pause (/turbo-autonomous stop; a phase being built finishes its running parts first), write this, then start it again the way it was started (/turbo-autonomous, or /turbo-plan-milestone when it only prepared phases)';
  if (refused) {
    err(`refused: ${busy}; ${how}; nothing was written`);
    return 3;
  }
  if (yes) {
    if (!json) {
      out(applied ? `written: ${file}` : 'nothing to change: the settings and the choice are already so');
      if (takeBack) out(`written: ${leave.file} (${leave.dir}). ${leaveUndo(leave)}`);
      if (duty) out(duty.text);
    }
    return 0;
  }
  if (!json && busy && writes) out(`${busy}: --yes refuses until it is stopped; ${how}`);
  if (a.flags.has('--dry-run')) {
    if (!json) out('dry run: nothing was written');
    return 0;
  }
  err('nothing was written: add --yes to write this, or --dry-run to only look');
  return 1;
}
