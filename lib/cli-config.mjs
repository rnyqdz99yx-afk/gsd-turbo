import fs from 'node:fs';
import path from 'node:path';
import { DEFAULTS, loadConfig, pushSettings } from './config.mjs';
import { createGh, githubRepo } from './ci.mjs';
import { gitScans } from './doctor.mjs';
import { writeJsonAtomic } from './fsx.mjs';
import { TURBO_CONFIG_REL } from './project-init.mjs';
import { createGit } from './push.mjs';
import { TOGGLES, TOGGLE_NAMES, WAYS, WAY_NAMES, applyChanges, chooseToggles, describeConfig, matchWay, notesFor, planChanges, runsOnPush, telegramCheck, toggleWords } from './workflow-config.mjs';

// v0.12.0: turbo-run config, the command behind /turbo-config (lib/workflow-config.mjs holds the ways of working).
export const CONFIG_USAGE = `usage: turbo-run config show [--json] | config ways [--json] | config apply <${WAY_NAMES.join('|')}> [--with <${TOGGLE_NAMES.join('|')}>]... [--without <toggle>]... (--dry-run | --yes) [--json]`;

// What the github toggle needs on this machine and in this repository, each { name, ok, detail } in turbo's own words:
// neither the remote's URL nor anything git or gh printed is shown (either may carry a token).
export function githubChecks({ root, config, git, gh }) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });
  const ask = (fn) => {
    try {
      return fn();
    } catch {
      return null;
    }
  };
  const version = /\d+\.\d+\.\d+/.exec(String(ask(() => git(['--version'])) ?? ''))?.[0];
  if (!version) add('git', false, 'git cannot be run: install git 2.31 or newer');
  else add('git', gitScans(version), gitScans(version) ? version : `git ${version} is too old: update to 2.31 or newer (the check for secrets before a push needs it)`);

  const { remote } = pushSettings(config.push);
  const url = ask(() => String(git(['remote', 'get-url', '--push', remote])).trim());
  const repo = url ? githubRepo(url) : null;
  if (!url) add('remote', false, `there is no git remote ${remote}: add it (git remote add ${remote} <url>), or name yours in push.remote`);
  else if (!repo) add('remote', false, `the remote ${remote} is no GitHub repository: turbo would push there, but no CI is watched`);
  else add('remote', true, `${remote} is ${repo}`);

  const host = repo && repo.split('/').length === 3 ? repo.split('/')[0] : 'github.com';
  const login = `gh auth login${host === 'github.com' ? '' : ` --hostname ${host}`}`;
  if (ask(() => gh(['--version'])) === null) add('gh', false, `the GitHub CLI (gh) is not installed or not on PATH: install it, then ${login}; without it turbo pushes but sees no CI result`);
  else if (ask(() => gh(['auth', 'status', '--hostname', host])) === null) add('gh', false, `gh has no working login for ${host}: ${login}; without it turbo pushes but sees no CI result`);
  else add('gh', true, `logged in to ${host}`);

  // GitHub reads the workflows at the top of the repository, which may be above the project
  const top = String(ask(() => git(['rev-parse', '--show-toplevel'])) ?? '').trim() || root;
  const dir = path.join(top, '.github', 'workflows');
  const files = (ask(() => fs.readdirSync(dir)) ?? []).filter((f) => /\.ya?ml$/i.test(f)).sort();
  const onPush = files.filter((f) => runsOnPush(ask(() => fs.readFileSync(path.join(dir, f), 'utf8'))));
  if (onPush.length) add('workflow', true, `${onPush.join(', ')} runs on a push (its branch and path filters are not checked)`);
  else add('workflow', false, `no file in .github/workflows runs on a push: CI will find no run, and the phase goes on without a CI result; add a workflow with "on: push"`);
  return checks;
}

const show = (v) => (v === undefined ? 'not set' : JSON.stringify(v));
const wayLine = ({ way, flipped, toggles }) => (way === 'custom' ? 'custom (the settings match no way turbo knows: turbo-run config ways)' : `${way}${flipped.length ? `, with ${toggleWords(Object.fromEntries(flipped.map((t) => [t, toggles[t]])))}` : ''}`);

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
  const allowed = { show: ['--json'], ways: ['--json'], apply: ['--json', '--dry-run', '--yes'] };
  if (!Object.hasOwn(allowed, sub ?? '')) return { error: sub === undefined ? '' : `unknown config command ${JSON.stringify(sub)}` };
  const stray = [...r.flags].find((f) => !allowed[sub].includes(f)) ?? (sub === 'apply' ? rest[1] : rest[0] ?? (r.on.length || r.off.length ? '--with' : undefined));
  if (stray !== undefined) return { error: `config ${sub} does not take ${stray}` };
  if (sub === 'apply' && !rest.length) return { error: 'config apply needs a way of working' };
  if (r.flags.has('--dry-run') && r.flags.has('--yes')) return { error: 'give --dry-run or --yes, not both' };
  return { ...r, sub, way: rest[0] };
}

// turbo-run config ... -> exit code: 0 done, 1 nothing written (neither --dry-run nor --yes, no config), 2 usage (an
// unknown way or toggle too), 3 refused (turbo runs). A broken config throws the config error (bin: exit 1).
// deps: { busy: () => why | null, validate: (config) throws a config error, git, gh }.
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
    const toggles = TOGGLE_NAMES.map((name) => ({ name, text: TOGGLES[name].text }));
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
    for (const t of toggles) out(`  ${t.name}: ${t.text}`);
    return 0;
  }

  if (!root) {
    err('no .planning directory found');
    return 1;
  }
  const file = path.join(root, ...TURBO_CONFIG_REL.split('/'));
  const configured = fs.existsSync(file);
  const config = loadConfig(root); // a broken file stops here
  if (a.sub === 'show') {
    deps.validate?.(config);
    const match = matchWay(config);
    const topics = describeConfig(config);
    const chosen = config.way ?? null;
    if (json) {
      out(JSON.stringify({ configured, ...match, chosen, chosenToggles: config.way_toggles ?? null, topics }, null, 2));
      return 0;
    }
    if (!configured) out(`no ${TURBO_CONFIG_REL} yet (turbo-run init creates it): these are the defaults`);
    out(`way of working: ${wayLine(match)}`);
    out(chosen === null ? 'chosen: not yet (/turbo-config)' : `chosen: ${chosen}${chosen === match.way ? '' : ' (the settings were changed since)'}`);
    for (const t of topics) {
      out(`${t.title}: ${t.text}`);
      out(`  ${Object.entries(t.settings).map(([k, v]) => `${k} ${show(v)}`).join(' · ')}`);
    }
    return 0;
  }

  try {
    chooseToggles(a.way, a);
  } catch (e) {
    err(e.message);
    err(CONFIG_USAGE);
    return 2;
  }
  // init sets up more than this file (GSD's test command, lean mode): apply never stands in for it
  if (!configured) {
    err(`no ${TURBO_CONFIG_REL} yet: run turbo-run init first; nothing was written`);
    return 1;
  }
  const plan = planChanges(config, a.way, a);
  // the file's own content: writing the merged config would turn every default into a setting of the project
  const next = applyChanges(JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')), plan);
  const after = applyChanges(config, plan);
  deps.validate?.(after);
  const checks = [
    ...(plan.toggles.github ? githubChecks({ root, config: after, git: deps.git ?? createGit(root, { env }), gh: deps.gh ?? createGh(root, { env }) }) : []),
    ...(plan.toggles.telegram ? [telegramCheck(after, env)] : []),
  ];
  const notes = notesFor(after, plan.toggles);
  const busy = deps.busy?.() ?? null;
  const yes = a.flags.has('--yes');
  const applied = yes && !busy && (plan.changes.length > 0 || plan.recordChanged);
  if (applied) writeJsonAtomic(file, next);

  if (json) out(JSON.stringify({ way: plan.way, toggles: plan.toggles, changes: plan.changes.map((c) => ({ ...c, from: c.from ?? null })), record: plan.record, checks, notes, busy, applied }, null, 2));
  else {
    out(`way of working: ${plan.way} (${toggleWords(plan.toggles)})`);
    out(plan.changes.length ? `changes in ${TURBO_CONFIG_REL}:` : 'no setting changes');
    for (const c of plan.changes) {
      out(`  ${c.key}: ${show(c.from)} → ${show(c.to)}`);
      out(`    ${c.why}`);
    }
    if (plan.recordChanged) out(`  way, way_toggles: the choice itself, ${plan.way} (${toggleWords(plan.toggles)})`);
    if (checks.length) out('what it needs:');
    for (const c of checks) out(`  ${c.ok ? 'ok     ' : 'missing'} ${c.name}: ${c.detail}`);
    out('good to know:');
    for (const n of notes) out(`  - ${n}`);
  }
  const how = 'turbo reads some of these settings only when it starts: stop it at a pause (/turbo-autonomous stop), apply, then start it again';
  if (yes && busy) {
    err(`refused: ${busy}; ${how}; nothing was written`);
    return 3;
  }
  if (yes) {
    if (!json) out(applied ? `written: ${file}` : 'nothing to change: the settings and the choice are already so');
    return 0;
  }
  if (!json && busy) out(`${busy}: --yes refuses until it is stopped; ${how}`);
  if (a.flags.has('--dry-run')) {
    if (!json) out('dry run: nothing was written');
    return 0;
  }
  err('nothing was written: add --yes to write these changes, or --dry-run to only look');
  return 1;
}
