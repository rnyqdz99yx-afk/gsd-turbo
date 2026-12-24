import { BUILD_ROLES, DEFAULTS, buildSettings, laneEffort, prepSettings, pushSettings } from './config.mjs';
import { HEADLESS } from './headless.mjs';
import { autoAnswerMinutes } from './auto-answer.mjs';
import { deployReady } from './answers.mjs';
import { effortWords, leadMeans } from './lead-offer.mjs';
import { deploysItself, leads } from './lead.mjs';
import { maxLanes } from './slots.mjs';
import { telegramOff } from './telegram.mjs';
import { TELEGRAM_VARS, telegramVars } from './telegram-env.mjs';

// v0.12.0: the ways of working (/turbo-config): what turbo-run config shows, lists and applies. Pure functions over a
// config object; lib/cli-config.mjs reads, checks this machine and writes. A way is a set of config keys: DEFAULTS stay
// as they are, and a project whose owner never chose one is never changed. v0.13.0: full also sets lead, which hands the
// project to the user's own session (what they agree to: lib/lead-offer.mjs); a project turbo sets up now starts with it,
// GitHub off and without the leave to deploy (SET_UP).

// What autonomy max does beyond its name, said wherever it can be switched on or is on, for a person who reads no code
// (docs/reference.md, Ways of working, says it to the letter, mode by mode). Pinned against the lane markup, the lane
// prompt and the UAT classifier by test/workflow-config.test.mjs, not only against these words.
export const DECIDE_MEANS = Object.freeze([
  'when turbo judges that a phase does not really need the one it waits for (only the wording says so, or the two share no files, data or behaviour), it removes that wait without asking; each one is recorded with the way back',
  'a phase session may put the project on a server by itself, even if you set no deploy commands; turbo does not make sure that there is a backup, that the server works afterwards, or that a bad version is taken back',
  'a deploy check among the acceptance checks of a phase no longer stops the phase for your sign-off; it is written down as a follow-up',
]);

// What each toggle writes when it is on or off. github off leaves push.ci alone: with push.mode off nothing reads it.
export const TOGGLES = Object.freeze({
  github: { text: 'after each finished phase, send the branch this project folder is on to GitHub and wait for the automatic checks there (CI)', on: { 'push.mode': 'after-phase', 'push.ci': 'github' }, off: { 'push.mode': 'off' } },
  build: { text: 'faster phases: a phase that allows it is split into parts that several short sessions build at the same time (the build path)', on: { 'build.enabled': true }, off: { 'build.enabled': false } },
  prep: { text: 'prepare the next 3 phases ahead instead of 1 (discussion and research, with the recommended answers); this uses your Claude limits faster', on: { 'prep.lookahead': 3 }, off: { 'prep.lookahead': 1 } },
  // off in every way, and never touched unless the user names it: a project that already runs autonomy max keeps it
  decide: { text: 'turbo decides more without you, deploys included (autonomy max)', means: DECIDE_MEANS, on: { autonomy: 'max' }, off: { autonomy: 'standard' } },
});

export const WAYS = Object.freeze({
  full: {
    text: 'Claude leads the whole project in one chat: you write plain words and click answers, and need no turbo command. It starts, stops and answers turbo itself, decides technical questions, does the live checks, puts the project on a server itself under the conditions named before you agree, and brings you the decisions about the product, money, accounts and signatures. turbo works as in orchestrator: it SENDS your code to GitHub after each finished phase (the branch this project folder is on, with everything on it that GitHub does not have yet: your own commits and the planning files too; on a public repository everyone can read them). Up to 3 phases that do not depend on each other run at the same time and the next 3 are prepared ahead, which uses your Claude limits faster. A question turbo takes for safe, left open for 10 minutes, gets the recommended answer',
    set: { lead: true, 'owner.auto_answer_minutes': 10, max_lanes: 3 },
    toggles: { github: true, build: true, prep: true, decide: false },
  },
  orchestrator: {
    text: 'turbo works ahead and SENDS your code to GitHub: after each finished phase it sends the branch this project folder is on, with everything on it that GitHub does not have yet (your own commits and the planning files too; on a public repository everyone can read them), and waits for the automatic checks there. Up to 3 phases that do not depend on each other run at the same time and the next 3 are prepared ahead, which uses your Claude limits faster. A question turbo takes for safe, left open for 10 minutes, gets the recommended answer',
    set: { lead: false, 'owner.auto_answer_minutes': 10, max_lanes: 3 },
    toggles: { github: true, build: true, prep: true, decide: false },
  },
  standard: {
    text: "turbo's defaults: nothing is sent to GitHub. Up to 3 phases that do not depend on each other run at the same time, and the next phase is prepared ahead. A question turbo takes for safe, left open for an hour, gets the recommended answer",
    set: { lead: DEFAULTS.lead, 'owner.auto_answer_minutes': DEFAULTS.owner.auto_answer_minutes, max_lanes: DEFAULTS.max_lanes },
    toggles: { github: false, build: true, prep: false, decide: false },
  },
  careful: {
    text: 'one phase at a time, and nothing is sent to GitHub. A question turbo puts to you waits until you answer, so a phase can stand still until you come back. Small technical choices inside a phase are still made without you and written down',
    set: { lead: false, 'owner.auto_answer_minutes': 0, max_lanes: 1 },
    toggles: { github: false, build: false, prep: false, decide: false },
  },
});
export const WAY_NAMES = Object.freeze(Object.keys(WAYS));
// What a new project's config gets from its set-up (lib/project-init.mjs): what leaves the machine still needs a yes.
export const SET_UP = Object.freeze({ way: 'full', off: ['github'] });
export const TOGGLE_NAMES = Object.freeze(Object.keys(TOGGLES));
// config keep: the user keeps the settings as they are
export const OWN_WAY = 'custom';

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
// A key's value as the run reads it: a section (or a plain key) that is null or missing counts as the defaults.
function getKey(config, key) {
  const parts = key.split('.');
  return parts.reduce((o, k) => (isObj(o) ? o[k] : undefined), (config?.[parts[0]] ?? null) === null ? DEFAULTS : config);
}
const onOff = (b) => (b ? 'on' : 'off');
export const toggleWords = (toggles) => TOGGLE_NAMES.filter((t) => typeof toggles?.[t] === 'boolean').map((t) => `${t} ${onOff(toggles[t])}`).join(', ');
const decidesNow = (config) => getKey(config, 'autonomy') === 'max';

// The choice recorded in the config: a way turbo knows or OWN_WAY; null for none and for anything else in the key.
export const chosenWay = (config) => (typeof config?.way === 'string' && [...WAY_NAMES, OWN_WAY].includes(config.way) ? config.way : null);

// The way's toggles with the user's flips. Throws one plain line for an unknown way or toggle, or one named both ways.
export function chooseToggles(way, { on = [], off = [] } = {}) {
  if (!Object.hasOwn(WAYS, way)) throw new Error(`unknown way of working ${JSON.stringify(way)}: one of ${WAY_NAMES.join(', ')}`);
  const unknown = [...on, ...off].find((t) => !Object.hasOwn(TOGGLES, t));
  if (unknown !== undefined) throw new Error(`unknown toggle ${JSON.stringify(unknown)}: one of ${TOGGLE_NAMES.join(', ')}`);
  const both = on.find((t) => off.includes(t));
  if (both) throw new Error(`${both} is named by --with and --without: give one of them`);
  return { ...WAYS[way].toggles, ...Object.fromEntries(on.map((t) => [t, true])), ...Object.fromEntries(off.map((t) => [t, false])) };
}

// orchestrator and full never lower a higher max_lanes the owner set
const keepsLanes = (way, key, now) => ['orchestrator', 'full'].includes(way) && key === 'max_lanes' && Number.isInteger(now) && now > WAYS[way].set.max_lanes;

// How far ahead phases are really prepared: a prep needs a lane slot no phase holds, and max_prep above 0.
function prepWords(config) {
  const n = getKey(config, 'prep.lookahead');
  const what = n > 1 ? `the next ${n} phases` : 'the next phase';
  if (getKey(config, 'lanes.mode') === 'checkout') return 'nothing: phases are prepared ahead only when they work in their own copies of the repository (lanes.mode is checkout)';
  if (config?.max_prep === 0) return 'nothing: max_prep is 0 in this project';
  return maxLanes(config) === 1 ? `${what}, but only while no phase runs: with one phase at a time there is no free place beside it` : what;
}

// Who decides about a wait between phases without autonomy max: a card whose recommended option turbo takes itself after
// the waiting time (lib/annotate.mjs askCard).
const asksFirst = (minutes) => `turbo asks before it removes a wait between phases${minutes ? ` (no answer in ${minutes} minutes counts as yes)` : ''}`;
const answered = (minutes) => `a question turbo takes for safe, left open for ${minutes} minutes, gets the recommended answer`;
const WAITS = 'a question turbo puts to you waits until you answer';
// start says it when it happens (bin/turbo-run.mjs); whether it will is doctor's to know
const SAFE_ONE = "only one in turbo's safe mode, which it names when it starts";

// What a change means, in plain words; c: the config as it would be after the change.
const WHY = {
  lead: (v) => (v ? 'Claude leads the project in the chat you open in this folder and runs every turbo command itself; what you agree to with that is said below' : 'you lead turbo yourself again: its messages name the commands you type'),
  autonomy: (v, c) => (v === 'max' ? 'turbo decides more without you, deploys included; what that means is said below' : `${asksFirst(autoAnswerMinutes(c))}, and deploying is yours again`),
  'owner.auto_answer_minutes': (v, c) => (v ? `${answered(v)}. turbo is told to leave questions about money, accounts, signatures, deploys and deleting data to you, and looks for such words, but it can miss one. It tells you each answer it gave, ${leads(c) ? 'and Claude takes it back when you say so' : 'with a command that takes it back'}; work already done with it may have to be redone` : WAITS),
  max_lanes: (v) => (v > 1 ? `up to ${v} phases that do not depend on each other run at the same time (${SAFE_ONE}); this uses your Claude limits faster` : 'one phase at a time'),
  max_prep: () => 'the number of phases prepared at once goes back to automatic: the old number is higher than the number of phases at once now, and turbo would refuse to start',
  'build.enabled': (v) => (v ? 'a phase that allows it is split into parts that several short sessions build at the same time (the build path)' : 'no phase is split into parts: one background session at a time builds it'),
  'prep.lookahead': (v, c) => `prepared ahead (discussion and research, with the recommended answers): ${prepWords(c)}${v > 1 && !prepWords(c).startsWith('nothing') ? '; this uses your Claude limits faster' : ''}`,
  'push.mode': (v) => (v === 'off' ? 'turbo sends nothing to GitHub any more' : 'turbo sends the code to GitHub at the end of each phase, and once more each time it repairs a failed check'),
  'push.ci': () => 'turbo waits for the automatic checks on GitHub (CI) after it sent the code; a red check goes back to the phase to fix',
};

// The changes the way makes to this config (merged with the defaults) -> { way, toggles, decideKept, changes: [{ key,
// from, to, why }], record: { way, way_toggles, way_deploy? }, recordChanged }. The decide toggle is as it is now unless
// the user named it (decideKept): autonomy is neither given nor taken away unasked. flips.deploy: the user's leave (true)
// or refusal (false) for Claude to deploy by itself, recorded beside the way full; not given: as it is now.
export function planChanges(config, way, flips = {}) {
  const toggles = chooseToggles(way, flips);
  const decideKept = ![...(flips.on ?? []), ...(flips.off ?? [])].includes('decide');
  if (decideKept) toggles.decide = decidesNow(config);
  const values = Object.assign({ ...WAYS[way].set }, ...TOGGLE_NAMES.filter((t) => t !== 'decide' || !decideKept).map((t) => TOGGLES[t][onOff(toggles[t])]));
  const changes = [];
  const add = (key, to) => {
    const from = getKey(config, key);
    if (from !== to && !keepsLanes(way, key, from)) changes.push({ key, from, to });
  };
  for (const [key, to] of Object.entries(values)) add(key, to);
  // max_prep above the new max_lanes would stop the next start (lib/config.mjs maxPrep)
  const lanes = changes.find((c) => c.key === 'max_lanes')?.to;
  if (lanes !== undefined && Number.isInteger(config.max_prep) && config.max_prep > lanes) add('max_prep', null);
  const deploy = way === 'full' && (flips.deploy ?? deploysItself(config));
  const recordChanged = config.way !== way || TOGGLE_NAMES.some((t) => config.way_toggles?.[t] !== toggles[t]) || (config.way_deploy === true) !== deploy;
  const plan = { way, toggles, decideKept, changes, record: { way, way_toggles: toggles, ...(deploy ? { way_deploy: true } : {}) }, recordChanged };
  const after = applyChanges(config, plan);
  for (const c of changes) c.why = WHY[c.key](c.to, after);
  return plan;
}

// The plan of config keep: no setting changes, only the choice is recorded.
export function planKeep(config) {
  return { way: OWN_WAY, toggles: null, changes: [], record: { way: OWN_WAY, ...(deploysItself(config) ? { way_deploy: true } : {}) }, recordChanged: config.way !== OWN_WAY || config.way_toggles !== undefined };
}

// The config file's own content (never the merged one: a default stays unwritten) with the plan's keys set, every other
// key as it is and in its place. A section that is null reads as the defaults, so it becomes an object; one that is
// anything else is a config error: nothing may be lost under it.
export function applyChanges(raw, plan) {
  const next = structuredClone(raw);
  for (const { key, to } of plan.changes) {
    const parts = key.split('.');
    let at = next;
    for (const p of parts.slice(0, -1)) {
      at[p] ??= {};
      if (!isObj(at[p])) throw new Error(`invalid turbo config ${p}: must be an object`);
      at = at[p];
    }
    at[parts.at(-1)] = to;
  }
  Object.assign(next, plan.record);
  for (const k of ['way_toggles', 'way_deploy']) if (!plan.record[k]) delete next[k];
  return next;
}

// The way the settings themselves match, whatever was chosen before: { way, toggles, flipped: [toggle] }, way OWN_WAY
// when none does. A toggle whose keys are neither its on nor its off values is null.
export function matchWay(config) {
  const holds = (values) => Object.entries(values).every(([k, v]) => getKey(config, k) === v);
  // any autonomy but max runs as standard does
  const toggles = { ...Object.fromEntries(TOGGLE_NAMES.map((t) => [t, holds(TOGGLES[t].on) ? true : holds(TOGGLES[t].off) ? false : null])), decide: decidesNow(config) };
  const way = Object.values(toggles).includes(null) ? undefined
    : WAY_NAMES.find((w) => Object.entries(WAYS[w].set).every(([k, v]) => getKey(config, k) === v || keepsLanes(w, k, getKey(config, k))));
  if (!way) return { way: OWN_WAY, toggles, flipped: [] };
  return { way, toggles, flipped: TOGGLE_NAMES.filter((t) => toggles[t] !== WAYS[way].toggles[t]) };
}

// Whether the settings moved away from the recorded choice since it was made, a toggle changed by hand included.
export function changedSince(config, match = matchWay(config)) {
  const chosen = chosenWay(config);
  if (chosen === null || chosen === OWN_WAY) return false;
  return match.way !== chosen || TOGGLE_NAMES.some((t) => typeof config.way_toggles?.[t] === 'boolean' && config.way_toggles[t] !== match.toggles[t]);
}

// #56: how hard turbo's sessions think: the build path's roles (null without it) and the sessions that lead a phase.
const effortFacts = (config) => {
  const b = buildSettings(config);
  return { roles: b.enabled ? b.effort : null, lanes: laneEffort(config) };
};
// The topic of it, in the project's language, and one line with the model and the level of every role.
function effortTopic(config) {
  const facts = effortFacts(config);
  const ru = config.lang === 'ru';
  const lane = config.lane_model || (ru ? 'ваша модель по умолчанию' : 'your default model');
  return {
    id: 'effort', title: ru ? 'насколько глубоко думают сессии turbo' : "how hard turbo's sessions think", settings: { lane_model: config.lane_model ?? '', 'lanes.effort': facts.lanes, 'build.effort': buildSettings(config).effort },
    text: `${effortWords(config.lang, facts)}. ${ru ? 'Это задают настройки turbo, ваш собственный /effort на эти сессии не действует' : 'Turbo\'s settings decide this; your own /effort does not reach these sessions'}`,
    line: [...(facts.roles ? BUILD_ROLES.map((r) => `${r} ${HEADLESS.model} ${facts.roles[r]}`) : []), `lanes ${lane} ${facts.lanes}`].join(' · '),
  };
}

export const FULL_RUN = 'the full test run at the end of each phase stays on this machine in every way of working';

// The settings by topic, in plain words: [{ id, title, text, settings: { key: value } }]. noFull: why this project has no
// full test command that works here (lib/project-init.mjs knownFullCommand), null when it has one. line: printed in
// place of the settings. A setting turbo would
// refuse at its start throws the same config error here.
export function describeConfig(config, { noFull = null } = {}) {
  const minutes = autoAnswerMinutes(config);
  const lanes = maxLanes(config);
  const checkout = config.lanes?.mode === 'checkout';
  const build = buildSettings(config).enabled;
  const push = pushSettings(config.push);
  const { lookahead, sliceAhead } = prepSettings(config);
  const full = config.test?.full;
  const desktop = config.notify?.desktop === true;
  // lanes in their own copies send nothing but the merged phase (lib/cli-phase.mjs pushRequest)
  const when = push.mode === 'after-wave' && checkout ? 'several times in a phase and at its end (a run of the checks each time)' : 'at the end of each phase';
  return [
    { id: 'decides', title: 'who decides', settings: { autonomy: config.autonomy, 'owner.auto_answer_minutes': minutes },
      text: `${decidesNow(config) ? `turbo decides more without you, deploys included (the switch decide${leads(config) ? '' : ' of /turbo-config'})` : `${asksFirst(minutes)}, and ${leads(config) ? 'no phase deploys by itself' : 'deploying is yours'}`}; ${minutes ? answered(minutes) : WAITS}` },
    { id: 'lanes', title: 'phases at once', settings: { max_lanes: lanes, 'lanes.mode': config.lanes?.mode },
      text: checkout ? 'one phase at a time, in your own project folder (lanes.mode is checkout)' : lanes > 1 ? `up to ${lanes} phases that do not depend on each other, each in its own copy of the repository (${SAFE_ONE})` : 'one phase at a time, in its own copy of the repository' },
    { id: 'build', title: 'build path', settings: { 'build.enabled': build }, text: build ? 'on: a phase that allows it is split into parts that several short sessions build at the same time' : 'off: one background session at a time builds a phase' },
    { id: 'tests', title: 'tests', settings: { 'test.full': full },
      text: `${noFull ? `no full test command is known here (${noFull}): set test.full to name one` : `the full test command is ${typeof full === 'string' && full ? full : (full ?? '') === '' ? 'not set' : JSON.stringify(full)}`}; ${FULL_RUN}` },
    { id: 'push', title: 'GitHub', settings: { 'push.mode': push.mode, 'push.remote': push.remote, 'push.ci': push.ci },
      text: push.mode === 'off' ? 'turbo sends nothing there' : `turbo sends the code to ${push.remote} ${when}${push.ci === 'github' ? ' and waits for the automatic checks (CI)' : ', without waiting for checks'}` },
    { id: 'notices', title: 'notices on this computer', settings: { 'notify.desktop': desktop }, text: desktop ? 'on' : leads(config) ? 'off: ask Claude in the project\'s chat how things stand' : 'off: /turbo-autonomous status tells how things stand' },
    { id: 'prep', title: 'prepared ahead', settings: { 'prep.lookahead': lookahead, 'prep.slice_ahead': sliceAhead, max_prep: config.max_prep ?? null },
      text: `${prepWords(config)}${sliceAhead && build && !checkout ? '; while a phase is being checked, the work plan of the one after it is written already' : ''}` },
    effortTopic(config),
    { id: 'lead', title: 'who leads', settings: { lead: leads(config), way_deploy: deploysItself(config) }, text: leads(config) ? `Claude, in the chat you open in this project folder: it runs every turbo command itself and ${deploysItself(config) ? 'puts the project on a server by itself, with a backup, a check and a way back' : 'asks you before it puts the project on a server'}` : 'you: turbo names the commands you type' },
  ];
}

// The numbers of the way full's sentences (lib/lead-offer.mjs) as this project has them.
export const workFacts = (config) => ({ auto: autoAnswerMinutes(config), lanes: getKey(config, 'lanes.mode') === 'checkout' ? 1 : maxLanes(config), ahead: getKey(config, 'prep.lookahead'), free: config.lane_permission_mode === 'bypassPermissions', effort: effortFacts(config) });

// What the settings do that a list of changes does not say; config: as it would be after the change. branch: the one the
// project folder is on, null when unknown. journal, folder: lib/lead-offer.mjs's, whose sentences come first with lead,
// the one about GitHub in the place of the three below.
export function notesFor(config, toggles, { branch = null, journal = null, folder = '' } = {}) {
  const led = leads(config);
  const notes = led ? leadMeans(config.lang, { branch, journal, folder, github: toggles?.github ? 'on' : 'off', deploy: deploysItself(config), ...workFacts(config) }) : [];
  if (decidesNow(config)) {
    notes.push(...DECIDE_MEANS.map((m) => `decide is on: ${m}`));
    if (deployReady(config)) notes.push('decide is on and all four deploy.* commands are set: that is a standing yes: turbo answers a deploy question itself, at once, and leaves it to the phase session to deploy only when the checks are green');
  }
  if (toggles?.github && !led) {
    const what = `the branch this project folder is on${branch ? ` (${branch})` : ''}`;
    notes.push(`turbo sends ${what} to GitHub: everything on it that GitHub does not have yet, your own commits and the planning files (.planning) included; on a public repository everyone can read it`);
    if (getKey(config, 'lanes.mode') !== 'checkout') notes.push('a finished phase is first merged into that branch, so a red check shows on it on GitHub too until the phase has fixed it');
    notes.push('on a private repository each run of the checks spends CI minutes of the account');
  }
  if (getKey(config, 'lanes.mode') === 'checkout') notes.push('lanes.mode is checkout: one phase at a time and nothing prepared ahead, whatever the other numbers say');
  else if (toggles?.prep && config.max_prep === 0) notes.push('max_prep is 0 in this project: nothing is prepared ahead, although the way asks for it');
  notes.push(FULL_RUN);
  return notes;
}

const unquote = (s) => s.trim().replace(/^(["'])(.*)\1$/, '$2');
const PLAIN = /^[\w./*-]+$/;
// The items of a YAML list or single value, or null when it is written in a form this reader does not know.
function listOf(inline, block) {
  const text = [inline, ...block.map((l) => l.trim())].join(' ').trim();
  const flow = /^\[([^[\]{}]*)\]$/.exec(text);
  const raw = flow ? flow[1].split(',').map((i) => i.trim()).filter(Boolean)
    : inline ? [text]
      : block.every((l) => /^\s*-\s/.test(l)) ? block.map((l) => l.replace(/^\s*-\s/, '').trim()) : [];
  // an unquoted * starts a YAML alias, never a pattern
  const items = raw.map(unquote);
  return raw.length && !raw.some((i) => i.startsWith('*')) && items.every((i) => PLAIN.test(i)) ? items : null;
}

// Whether a GitHub Actions workflow file runs when `branch` is pushed: 'yes', 'no' or 'unsure'. A small reader of the
// `on:` block, not a YAML parser: any form or filter it does not read for certain is 'unsure', never 'yes'.
export function runsOnPush(text, branch = null) {
  const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/).map((l) => l.replace(/(^|\s)#.*$/, '').trimEnd()).filter(Boolean);
  const at = lines.findIndex((l) => /^(?:on|"on"|'on')\s*:/.test(l));
  if (at < 0) return /^\s*\{/.test(lines[0] ?? '') ? 'unsure' : 'no';
  const inline = lines[at].replace(/^[^:]*:\s*/, '');
  const block = [];
  for (const l of lines.slice(at + 1)) {
    if (!/^(?:\s|-|\])/.test(l)) break;
    block.push(l);
  }
  if (inline || !block.length || /^\s*-/.test(block[0])) {
    const items = listOf(inline, block);
    return !items ? 'unsure' : items.includes('push') ? 'yes' : 'no';
  }
  // a map: its keys at the first indent, each with the lines below it
  const maps = (rows) => {
    const indent = /^\s*/.exec(rows[0])[0];
    const out = [];
    for (const l of rows) {
      const m = l.startsWith(indent) && !/^\s/.test(l.slice(indent.length)) ? /^\s*(["']?)([\w-]+)\1\s*:(?:\s+(.*))?$/.exec(l) : null;
      if (m) out.push({ key: m[2], inline: m[3] ?? '', rows: [] });
      else if (/^\s/.test(l.slice(indent.length)) || /^\s*[-\]]/.test(l)) out.at(-1)?.rows.push(l);
      else return null;
    }
    return out;
  };
  const events = maps(block);
  if (!events) return 'unsure';
  const push = events.find((e) => e.key === 'push');
  if (!push) return 'no';
  if (push.inline) return /^(?:null|~)$/.test(push.inline) && !push.rows.length ? 'yes' : 'unsure';
  if (!push.rows.length) return 'yes';
  const filters = maps(push.rows);
  if (!filters?.length || filters.some((f) => !['branches', 'tags', 'tags-ignore'].includes(f.key))) return 'unsure';
  const only = filters.find((f) => f.key === 'branches');
  if (!only) return 'no'; // a filter on tags alone: a branch starts nothing
  const names = listOf(only.inline, only.rows);
  if (!names) return 'unsure';
  if (names.includes('**') || (branch && names.includes(branch))) return 'yes';
  return branch && names.every((n) => !n.includes('*')) ? 'no' : 'unsure';
}

// Whether Telegram messages work, never a value of them -> { state: 'on' | 'off' | 'missing', text }. Only told: the
// token is the owner's to set, and no way of working touches Telegram.
export function telegramState(config, env) {
  const where = "turbo's reference, section Telegram";
  if (config.notify?.telegram !== true) return { state: 'off', text: `off (how to set them up: ${where})` };
  const bot = telegramVars(env);
  const missing = TELEGRAM_VARS.filter((k) => !bot[k]);
  if (missing.length) return { state: 'missing', text: `switched on, but ${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not set where this command runs (${where})` };
  const why = telegramOff(config, env);
  if (why) return { state: 'missing', text: `messages are on, answers do not work: ${why} (${where})` };
  return { state: 'on', text: `on${config.answer?.telegram === true ? ', and questions can be answered there' : ''}` };
}
