import { DEFAULTS, buildSettings, prepSettings, pushSettings } from './config.mjs';
import { autoAnswerMinutes } from './auto-answer.mjs';
import { deployReady } from './answers.mjs';
import { maxLanes } from './slots.mjs';
import { telegramOff } from './telegram.mjs';

// v0.12.0: the ways of working (/turbo-config): what turbo-run config shows, lists and applies. Pure functions over a
// config object; lib/cli-config.mjs reads, checks this machine and writes. A way is a set of existing config keys and
// nothing else: DEFAULTS stay as they are, and a project whose owner never chose one is never changed.

// What each toggle writes when it is on or off. github off leaves push.ci alone: with push.mode off nothing reads it.
// telegram writes nothing: a token is the owner's to set, so the toggle only tells what is still missing.
export const TOGGLES = Object.freeze({
  github: { text: 'push the finished phase to GitHub and wait for its CI once, at the end of the phase', on: { 'push.mode': 'after-phase', 'push.ci': 'github' }, off: { 'push.mode': 'off' } },
  telegram: { text: 'check what Telegram messages still need and say how to set it up (changes no setting)', on: {}, off: {} },
  build: { text: 'the build path: code runs an eligible phase, with short sessions side by side', on: { 'build.enabled': true }, off: { 'build.enabled': false } },
  prep: { text: 'prepare the next 3 phases ahead instead of 1', on: { 'prep.lookahead': 3 }, off: { 'prep.lookahead': 1 } },
});

export const WAYS = Object.freeze({
  orchestrator: {
    text: 'your Claude Code session leads, turbo asks less and takes safe questions itself after 10 minutes, phases are prepared ahead and run side by side, GitHub checks each finished phase',
    set: { autonomy: 'max', 'owner.auto_answer_minutes': 10, max_lanes: 3 },
    toggles: { github: true, telegram: false, build: true, prep: true },
  },
  standard: {
    text: "turbo's defaults, what turbo-run init sets up: it asks before it removes a phase dependency, answers a safe question itself after an hour, pushes nothing",
    set: { autonomy: DEFAULTS.autonomy, 'owner.auto_answer_minutes': DEFAULTS.owner.auto_answer_minutes, max_lanes: DEFAULTS.max_lanes },
    toggles: { github: false, telegram: false, build: true, prep: false },
  },
  careful: {
    text: 'one phase at a time, and every question turbo asks waits for you: nothing is answered for you, no build path, nothing pushed',
    set: { autonomy: 'standard', 'owner.auto_answer_minutes': 0, max_lanes: 1 },
    toggles: { github: false, telegram: false, build: false, prep: false },
  },
});
export const WAY_NAMES = Object.freeze(Object.keys(WAYS));
export const TOGGLE_NAMES = Object.freeze(Object.keys(TOGGLES));

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const getKey = (obj, key) => key.split('.').reduce((o, k) => (isObj(o) ? o[k] : undefined), obj);
const onOff = (b) => (b ? 'on' : 'off');
export const toggleWords = (toggles) => TOGGLE_NAMES.filter((t) => typeof toggles?.[t] === 'boolean').map((t) => `${t} ${onOff(toggles[t])}`).join(', ');

// The way's toggles with the user's flips. Throws one plain line for an unknown way or toggle, or one named both ways.
export function chooseToggles(way, { on = [], off = [] } = {}) {
  if (!Object.hasOwn(WAYS, way)) throw new Error(`unknown way of working ${JSON.stringify(way)}: one of ${WAY_NAMES.join(', ')}`);
  const unknown = [...on, ...off].find((t) => !Object.hasOwn(TOGGLES, t));
  if (unknown !== undefined) throw new Error(`unknown toggle ${JSON.stringify(unknown)}: one of ${TOGGLE_NAMES.join(', ')}`);
  const both = on.find((t) => off.includes(t));
  if (both) throw new Error(`${both} is named by --with and --without: give one of them`);
  return { ...WAYS[way].toggles, ...Object.fromEntries(on.map((t) => [t, true])), ...Object.fromEntries(off.map((t) => [t, false])) };
}

// Every key the way sets with these toggles -> { key: value }
function wayValues(way, toggles) {
  return Object.assign({ ...WAYS[way].set }, ...TOGGLE_NAMES.map((t) => TOGGLES[t][onOff(toggles[t])]));
}

// orchestrator never lowers a higher max_lanes the owner set
const keepsLanes = (way, key, now) => way === 'orchestrator' && key === 'max_lanes' && Number.isInteger(now) && now > WAYS.orchestrator.set.max_lanes;

// What a change means, in plain words.
const WHY = {
  autonomy: (v) => (v === 'max'
    ? 'turbo decides more itself: it removes phase dependencies it finds to be only wording, and its sessions may deploy (see below)'
    : 'turbo asks you before it removes a phase dependency, and deploying stays yours'),
  'owner.auto_answer_minutes': (v) => (v ? `a safe question you leave open for ${v} minutes takes its recommended option (you can undo it); never one about money, accounts, signatures, a deploy or a deletion` : 'no question is ever answered for you: a phase that asks waits until you answer'),
  max_lanes: (v) => (v > 1 ? `up to ${v} independent phases run at the same time; this uses your Claude limits faster` : 'one phase at a time'),
  max_prep: () => 'it may not be more than max_lanes; null means the same number as max_lanes',
  'build.enabled': (v) => (v ? 'eligible phases run on the build path: code leads the phase and starts short sessions side by side' : 'every phase runs in one background session, without the build path'),
  'prep.lookahead': (v) => (v > 1 ? `the next ${v} phases are discussed and researched ahead, with the recommended answers` : 'only the next phase is prepared ahead'),
  'push.mode': (v) => (v === 'off' ? 'turbo pushes nothing' : 'turbo pushes at the end of each phase, and again only after a fix of a red CI run or for a plan that pushes itself'),
  'push.ci': () => 'turbo waits for the GitHub Actions run of that push; a red run goes back to the phase to fix',
};

// The changes the way makes to this config (merged with the defaults) -> { way, toggles, changes: [{ key, from, to, why }],
// record: { way, way_toggles }, recordChanged }. from is undefined for a key that holds nothing.
export function planChanges(config, way, flips) {
  const toggles = chooseToggles(way, flips);
  const changes = [];
  const add = (key, to) => {
    const from = getKey(config, key);
    if (from !== to && !keepsLanes(way, key, from)) changes.push({ key, from, to, why: WHY[key](to) });
  };
  for (const [key, to] of Object.entries(wayValues(way, toggles))) add(key, to);
  // max_prep above the new max_lanes would stop the next start (lib/config.mjs maxPrep)
  const lanes = changes.find((c) => c.key === 'max_lanes')?.to;
  if (lanes !== undefined && Number.isInteger(config.max_prep) && config.max_prep > lanes) add('max_prep', null);
  const recordChanged = config.way !== way || TOGGLE_NAMES.some((t) => config.way_toggles?.[t] !== toggles[t]);
  return { way, toggles, changes, record: { way, way_toggles: toggles }, recordChanged };
}

// The config file's own content (never the merged one: a default stays unwritten) with the plan's keys set, every other
// key as it is. A section that is no object is a config error: nothing may be lost under it.
export function applyChanges(raw, plan) {
  const next = structuredClone(raw);
  for (const { key, to } of plan.changes) {
    const parts = key.split('.');
    let at = next;
    for (const p of parts.slice(0, -1)) {
      if (at[p] === undefined) at[p] = {};
      if (!isObj(at[p])) throw new Error(`invalid turbo config ${p}: must be an object`);
      at = at[p];
    }
    at[parts.at(-1)] = to;
  }
  return Object.assign(next, plan.record);
}

// The way the settings themselves match, whatever was chosen before: { way, toggles, flipped: [toggle] }, way 'custom'
// when none does. A toggle whose keys are neither its on nor its off values is null (telegram has no keys: never here).
export function matchWay(config) {
  const holds = (values) => Object.entries(values).every(([k, v]) => getKey(config, k) === v);
  const toggles = {};
  for (const t of TOGGLE_NAMES.filter((n) => Object.keys(TOGGLES[n].on).length)) toggles[t] = holds(TOGGLES[t].on) ? true : holds(TOGGLES[t].off) ? false : null;
  const way = Object.values(toggles).includes(null) ? undefined
    : WAY_NAMES.find((w) => Object.entries(WAYS[w].set).every(([k, v]) => getKey(config, k) === v || keepsLanes(w, k, getKey(config, k))));
  if (!way) return { way: 'custom', toggles, flipped: [] };
  return { way, toggles, flipped: Object.keys(toggles).filter((t) => toggles[t] !== WAYS[way].toggles[t]) };
}

const DEPLOY_KEYS = ['command', 'snapshot', 'health', 'rollback'];
export const FULL_RUN = 'the full test run at the end of each phase stays on this machine in every way of working';

// The settings by topic, in plain words: [{ id, title, text, settings: { key: value } }]. A setting turbo would refuse at
// its start throws the same config error here.
export function describeConfig(config) {
  const minutes = autoAnswerMinutes(config);
  const lanes = maxLanes(config);
  const checkout = config.lanes?.mode === 'checkout';
  const build = buildSettings(config).enabled;
  const push = pushSettings(config.push);
  const { lookahead } = prepSettings(config);
  const max = config.autonomy === 'max';
  const full = config.test?.full;
  const desktop = config.notify?.desktop === true;
  const telegram = config.notify?.telegram === true;
  const when = push.mode === 'after-wave' ? 'after each wave of a phase and at its end (a CI run each time)' : 'at the end of each phase';
  return [
    { id: 'decides', title: 'who decides', settings: { autonomy: config.autonomy, 'owner.auto_answer_minutes': minutes },
      text: `${max ? 'turbo removes phase dependencies that are only wording by itself, and its sessions may deploy' : 'turbo asks you before it removes a phase dependency, and deploying is yours'}; ${minutes ? `a safe question left open for ${minutes} minutes takes its recommended option` : 'no question is answered for you'}` },
    { id: 'lanes', title: 'phases at once', settings: { max_lanes: lanes, 'lanes.mode': config.lanes?.mode },
      text: checkout ? 'one phase at a time, in your own checkout (lanes.mode checkout)' : lanes > 1 ? `up to ${lanes} independent phases at the same time, each in its own copy of the repository` : 'one phase at a time, in its own copy of the repository' },
    { id: 'build', title: 'build path', settings: { 'build.enabled': build }, text: build ? 'eligible phases are led by code, with short sessions side by side' : 'off: every phase runs in one background session' },
    { id: 'tests', title: 'tests', settings: { 'test.full': full },
      text: `the full test command is ${typeof full === 'string' ? full || 'not set' : JSON.stringify(full)}; ${FULL_RUN}` },
    { id: 'push', title: 'push and CI', settings: { 'push.mode': push.mode, 'push.remote': push.remote, 'push.ci': push.ci },
      text: push.mode === 'off' ? 'turbo pushes nothing' : `turbo pushes to ${push.remote} ${when}${push.ci === 'github' ? ' and waits for the GitHub Actions run' : ', without waiting for CI'}` },
    { id: 'notices', title: 'notices', settings: { 'notify.desktop': desktop, 'notify.telegram': telegram, 'answer.telegram': config.answer?.telegram === true },
      text: `${[desktop && 'on the desktop', telegram && 'in Telegram'].filter(Boolean).join(' and ') || 'none: you look yourself (turbo-run status)'}${config.answer?.telegram === true ? '; questions can be answered in Telegram' : ''}` },
    { id: 'prep', title: 'prepared ahead', settings: { 'prep.lookahead': lookahead }, text: checkout ? 'nothing: phases are prepared ahead only in lane slots' : lookahead > 1 ? `the next ${lookahead} phases` : 'the next phase' },
  ];
}

// What the chosen way does that a list of keys does not say; config: the config as it would be after the change.
export function notesFor(config, toggles) {
  const notes = [];
  if (config.autonomy === 'max') {
    notes.push('autonomy max removes ROADMAP dependencies that its analysis finds to be only wording or imaginary, without asking; each one is recorded with the way back');
    notes.push("autonomy max no longer keeps deploying for you: a background session may deploy by the project's own deploy procedure (a backup first, a health check after, a rollback on failure)");
    const empty = DEPLOY_KEYS.filter((k) => !String(config.deploy?.[k] ?? '').trim());
    notes.push(deployReady(config)
      ? 'all four deploy.* commands are set, so autonomy max is a standing yes to deploys: turbo answers a deploy question itself once the checks are green'
      : `turbo answers a deploy question itself only when all four deploy.* commands are set; not set now: ${empty.map((k) => `deploy.${k}`).join(', ')}. This command never fills them`);
  }
  if (toggles.github) {
    notes.push(config.lanes?.mode === 'checkout'
      ? 'turbo pushes the branch your checkout is on, once at the end of the phase; a red CI run goes back to the phase; the branch must already be on the remote'
      : 'turbo merges a finished phase into the main branch and pushes that branch, once per phase; a red CI run goes back to the phase, and until it is fixed that branch is red on GitHub too; the branch must already be on the remote');
    notes.push('on a private repository each of these runs spends CI minutes of the account');
  }
  if (config.lanes?.mode === 'checkout') notes.push('lanes.mode is checkout: one phase at a time and nothing prepared ahead, whatever max_lanes and prep.lookahead say');
  notes.push(FULL_RUN);
  return notes;
}

// Whether a GitHub Actions workflow file runs when a branch is pushed. A small reader of the `on:` block, not a YAML
// parser: `on: push`, a list, or a map; a push trigger for tags alone does not count. Branch and path filters are left
// to the owner.
export function runsOnPush(text) {
  const lines = String(text ?? '').split(/\r?\n/).map((l) => l.replace(/(^|\s)#.*$/, '').trimEnd()).filter(Boolean);
  const at = lines.findIndex((l) => /^(?:on|"on"|'on')\s*:/.test(l));
  if (at < 0) return false;
  const inline = lines[at].replace(/^[^:]*:\s*/, '');
  const block = [];
  for (const l of lines.slice(at + 1)) {
    if (!/^(?:\s|-)/.test(l)) break;
    block.push(l);
  }
  if (inline) return /(?:^|[\s[{,'"])push(?=$|[\s\]},:'"])/.test([inline, ...block].join(' '));
  const indent = (l) => /^\s*/.exec(l)[0].length;
  const first = block.length ? indent(block[0]) : 0;
  const i = block.findIndex((l) => indent(l) === first && /^\s*(?:-\s*)?["']?push["']?\s*(?::|$)/.test(l));
  if (i < 0) return false;
  const end = block.findIndex((l, k) => k > i && indent(l) <= first);
  const body = block.slice(i, end < 0 ? undefined : end).join('\n');
  return !(/\btags(?:-ignore)?\s*:/.test(body) && !/\bbranches(?:-ignore)?\s*:/.test(body));
}

// What Telegram still needs, never a value of it -> { name, ok, detail }
export function telegramCheck(config, env) {
  const missing = ['TURBO_TELEGRAM_TOKEN', 'TURBO_TELEGRAM_CHAT'].filter((k) => !String(env[k] ?? '').trim());
  if (missing.length) return { name: 'telegram', ok: false, detail: `${missing.join(' and ')} not set where this command runs: set both where Claude Code starts, then "notify": { "telegram": true } in .planning/turbo/config.json (reference: Telegram)` };
  if (config.notify?.telegram !== true) return { name: 'telegram', ok: false, detail: 'the token and the chat are set, but notify.telegram is not true in .planning/turbo/config.json (reference: Telegram)' };
  const why = telegramOff(config, env);
  return why ? { name: 'telegram', ok: false, detail: why } : { name: 'telegram', ok: true, detail: `messages are on${config.answer?.telegram === true ? ', answers too' : ''}` };
}
