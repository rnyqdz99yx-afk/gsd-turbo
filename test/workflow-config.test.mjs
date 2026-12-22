import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, deepMerge } from '../lib/config.mjs';
import { laneSystemPrompt } from '../lib/lane-prompt.mjs';
import { classifyItem } from '../lib/uat-classify.mjs';
import { DECIDE_MEANS, FULL_RUN, TOGGLES, TOGGLE_NAMES, WAYS, WAY_NAMES, applyChanges, changedSince, chooseToggles, chosenWay, describeConfig, matchWay, notesFor, planChanges, planKeep, runsOnPush, telegramState, toggleWords } from '../lib/workflow-config.mjs';

const cfg = (over = {}) => deepMerge(structuredClone(DEFAULTS), over);
const pairs = (plan) => Object.fromEntries(plan.changes.map((c) => [c.key, [c.from, c.to]]));
const topic = (c, id) => describeConfig(c).find((t) => t.id === id).text;

test('the ways against the defaults: orchestrator, standard (the same as the defaults) and careful; none touches autonomy', () => {
  assert.deepEqual(WAY_NAMES, ['orchestrator', 'standard', 'careful']);
  assert.deepEqual(TOGGLE_NAMES, ['github', 'build', 'prep', 'decide']);
  assert.deepEqual(pairs(planChanges(DEFAULTS, 'orchestrator')), { 'owner.auto_answer_minutes': [60, 10], 'push.mode': ['off', 'after-phase'], 'prep.lookahead': [1, 3] });
  assert.deepEqual(pairs(planChanges(DEFAULTS, 'standard')), {});
  assert.deepEqual(pairs(planChanges(DEFAULTS, 'careful')), { 'owner.auto_answer_minutes': [60, 0], max_lanes: [3, 1], 'build.enabled': [true, false] });
  for (const w of WAY_NAMES) assert.equal(WAYS[w].toggles.decide, false, w);
  // a push per wave costs a CI run per wave: no way sets it
  assert.ok(!JSON.stringify(WAY_NAMES.map((w) => planChanges(DEFAULTS, w, { on: ['github'] }))).includes('after-wave'));
  assert.match(WAYS.orchestrator.text, /SENDS your code to GitHub.*your own commits and the planning files too; on a public repository everyone can read them/);
});

test('decide: autonomy changes only when the user names the toggle; a project that runs max keeps it and the plan says so', () => {
  for (const w of WAY_NAMES) {
    for (const [autonomy, on] of [['max', true], ['standard', false]]) {
      const plan = planChanges(cfg({ autonomy }), w);
      assert.ok(!('autonomy' in pairs(plan)), `${w} ${autonomy}`);
      assert.deepEqual([plan.decideKept, plan.toggles.decide], [true, on]);
    }
    assert.deepEqual(pairs(planChanges(cfg(), w, { on: ['decide'] })).autonomy, ['standard', 'max']);
    const off = planChanges(cfg({ autonomy: 'max' }), w, { off: ['decide'] });
    assert.deepEqual([pairs(off).autonomy, off.decideKept], [['max', 'standard'], false]);
  }
});

// The three consequences the user is told, held against the code that brings them about.
test('what decide means is true of the lane prompt and of the UAT classifier', () => {
  const prompt = (mode, autonomy) => laneSystemPrompt({ phase: '3', turboRun: 'node x', contextPct: 55, autonomy, mode });
  const reserved = /deploying to any server or environment outside this machine/;
  for (const mode of ['full', 'safe']) {
    assert.match(prompt(mode, 'standard'), reserved, mode);
    assert.doesNotMatch(prompt(mode, 'max'), reserved, mode);
  }
  // the words about a backup, a health check and a rollback reach a session in safe mode only
  assert.match(prompt('safe', 'max'), /you also deploy yourself .*backup first, health check after, automatic rollback/);
  assert.doesNotMatch(prompt('full', 'max'), /deploy|rollback|health check/i);
  assert.doesNotMatch(prompt('safe', 'standard'), /deploy yourself/);
  assert.match(DECIDE_MEANS[1], /no longer told that deploying is yours alone.*deploy\.\* commands empty.*enforces no backup, no health check and no rollback.*safe mode a session is told to deploy.*in full mode it reads nothing/);
  // class D stops the phase for the owner, class C is a follow-up
  const item = 'Deploy the new build to the production server';
  assert.deepEqual([classifyItem(item, { autonomy: 'standard' }).class, classifyItem(item, { autonomy: 'max' }).class], ['D', 'C']);
  assert.match(DECIDE_MEANS[2], /no longer stops the phase for your sign-off; it is written down as a follow-up/);
  assert.equal(TOGGLES.decide.means, DECIDE_MEANS);
});

test('chooseToggles: the way\'s own, flipped by the user; an unknown way or toggle and one named both ways are refused; telegram is none', () => {
  assert.deepEqual(chooseToggles('orchestrator'), { github: true, build: true, prep: true, decide: false });
  assert.deepEqual(chooseToggles('orchestrator', { on: ['decide'], off: ['github'] }), { github: false, build: true, prep: true, decide: true });
  assert.throws(() => chooseToggles('fast'), /^Error: unknown way of working "fast": one of orchestrator, standard, careful$/);
  assert.throws(() => chooseToggles('constructor'), /unknown way of working/);
  assert.throws(() => chooseToggles('careful', { on: ['telegram'] }), /unknown toggle "telegram": one of github, build, prep, decide/);
  assert.throws(() => chooseToggles('careful', { on: ['prep'], off: ['prep'] }), /prep is named by --with and --without/);
  assert.equal(toggleWords({ github: true, build: null, prep: false }), 'github on, prep off');
});

test('planChanges: orchestrator keeps a higher max_lanes; careful clears a max_prep that would stop the next start; the choice is recorded', () => {
  assert.ok(!('max_lanes' in pairs(planChanges(cfg({ max_lanes: 5 }), 'orchestrator'))));
  assert.deepEqual(pairs(planChanges(cfg({ max_lanes: 2 }), 'orchestrator')).max_lanes, [2, 3]);
  assert.deepEqual(pairs(planChanges(cfg({ max_lanes: 5 }), 'standard')).max_lanes, [5, 3]);
  assert.deepEqual(pairs(planChanges(cfg({ max_prep: 2 }), 'careful')).max_prep, [2, null]);
  assert.ok(!('max_prep' in pairs(planChanges(cfg({ max_prep: 1 }), 'careful'))));
  const plan = planChanges(DEFAULTS, 'standard', { on: ['prep'] });
  assert.deepEqual(plan.record, { way: 'standard', way_toggles: { github: false, build: true, prep: true, decide: false } });
  const again = planChanges(applyChanges(cfg(), plan), 'standard', { on: ['prep'] });
  assert.deepEqual([plan.recordChanged, again.changes, again.recordChanged], [true, [], false]);
});

test('planKeep records that the settings stay and takes the toggles of an earlier choice away; nothing else', () => {
  const before = { max_lanes: 2, way: 'careful', way_toggles: { github: false } };
  assert.deepEqual(applyChanges(before, planKeep(before)), { max_lanes: 2, way: 'custom' });
  assert.equal(planKeep({ way: 'custom' }).recordChanged, false);
});

test('applyChanges sets the plan\'s keys in the file\'s own content and nothing else; a null section reads as the defaults, any other is a config error', () => {
  const raw = { lang: 'ru', push: { remote: 'fork' }, mine: [1, { a: null }] };
  const before = structuredClone(raw);
  const next = applyChanges(raw, planChanges(cfg(raw), 'orchestrator'));
  assert.deepEqual(raw, before, 'the input is not touched');
  assert.deepEqual(next, { lang: 'ru', push: { remote: 'fork', mode: 'after-phase' }, mine: [1, { a: null }], owner: { auto_answer_minutes: 10 }, prep: { lookahead: 3 }, way: 'orchestrator', way_toggles: WAYS.orchestrator.toggles });
  const none = { prep: null, owner: null, build: null };
  assert.deepEqual(pairs(planChanges(cfg(none), 'orchestrator')), pairs(planChanges(DEFAULTS, 'orchestrator')));
  const filled = applyChanges(none, planChanges(cfg(none), 'orchestrator'));
  assert.deepEqual([filled.prep, filled.owner, filled.build], [{ lookahead: 3 }, { auto_answer_minutes: 10 }, null]);
  assert.equal(matchWay(cfg(none)).way, 'standard');
  assert.throws(() => applyChanges({ push: 'off' }, planChanges(cfg({ push: 'off' }), 'orchestrator')), /^Error: invalid turbo config push: must be an object$/);
});

test('matchWay reads the settings, not the recorded name: each way with each flip, a higher max_lanes, custom', () => {
  assert.deepEqual(matchWay(DEFAULTS), { way: 'standard', toggles: WAYS.standard.toggles, flipped: [] });
  for (const w of WAY_NAMES) {
    for (const t of TOGGLE_NAMES) {
      const on = !WAYS[w].toggles[t];
      const m = matchWay(applyChanges(cfg(), planChanges(DEFAULTS, w, on ? { on: [t] } : { off: [t] })));
      assert.deepEqual([m.way, m.flipped, m.toggles[t]], [w, [t], on], `${w} ${t}`);
    }
  }
  assert.equal(matchWay(applyChanges(cfg({ max_lanes: 6 }), planChanges(cfg({ max_lanes: 6 }), 'orchestrator'))).way, 'orchestrator');
  assert.equal(matchWay(cfg({ way: 'standard', max_lanes: 2 })).way, 'custom');
  const wave = matchWay(cfg({ push: { mode: 'after-wave' } }));
  assert.deepEqual([wave.way, wave.toggles.github], ['custom', null]);
});

test('chosenWay and changedSince: only a known name is a choice; a toggle changed by hand counts as changed; kept settings never do', () => {
  for (const way of [undefined, null, 'fast', { a: 1 }, 3, ['standard']]) assert.equal(chosenWay({ way }), null, JSON.stringify(way));
  assert.deepEqual([chosenWay({ way: 'careful' }), chosenWay({ way: 'custom' })], ['careful', 'custom']);
  const now = applyChanges(cfg(), planChanges(DEFAULTS, 'orchestrator'));
  assert.equal(changedSince(now), false);
  assert.equal(changedSince(deepMerge(now, { push: { mode: 'off' } })), true);
  assert.equal(changedSince(deepMerge(now, { autonomy: 'max' })), true);
  assert.equal(changedSince(deepMerge(now, { max_lanes: 2 })), true);
  assert.equal(changedSince(cfg({ way: 'custom' })), false);
});

test('describeConfig: the topics in plain words, for the defaults and a project of its own; a wrong value is a config error', () => {
  assert.deepEqual(describeConfig(DEFAULTS).map((t) => t.id), ['decides', 'lanes', 'build', 'tests', 'push', 'notices', 'prep']);
  assert.match(topic(DEFAULTS, 'decides'), /deploying is yours; .*60 minutes/);
  assert.equal(topic(DEFAULTS, 'push'), 'turbo sends nothing there');
  assert.ok(topic(DEFAULTS, 'tests').includes(FULL_RUN));
  const own = cfg({ autonomy: 'max', owner: { auto_answer_minutes: 0 }, lanes: { mode: 'checkout' }, push: { mode: 'after-wave', remote: 'fork', ci: 'none' }, notify: { desktop: false }, test: { full: ['npm test', { dir: 'api', command: 'pytest' }] } });
  assert.match(topic(own, 'decides'), /deploys included .*waits until you answer$/);
  assert.match(topic(own, 'lanes'), /in your own project folder/);
  assert.match(topic(own, 'push'), /^turbo sends the code to fork several times in a phase .*without waiting for checks$/);
  assert.match(topic(own, 'notices'), /^off/);
  assert.match(topic(own, 'tests'), /"dir":"api"/);
  assert.throws(() => describeConfig(cfg({ push: { mode: 'on' } })), /^Error: invalid turbo config push\.mode/);
});

test('prepared ahead is promised only where it happens: not in a checkout, not with max_prep 0, with one lane only while no phase runs', () => {
  assert.equal(topic(cfg({ prep: { lookahead: 3 } }), 'prep'), 'the next 3 phases');
  assert.match(topic(cfg({ prep: { lookahead: 3 }, max_prep: 0 }), 'prep'), /^nothing: max_prep is 0/);
  assert.match(topic(cfg({ lanes: { mode: 'checkout' } }), 'prep'), /^nothing/);
  assert.match(topic(cfg({ max_lanes: 1 }), 'prep'), /^the next phase, but only while no phase runs/);
  const why = (c, w, f) => planChanges(c, w, f).changes.find((x) => x.key === 'prep.lookahead').why;
  assert.match(why(cfg(), 'careful', { on: ['prep'] }), /the next 3 phases, but only while no phase runs/);
  assert.match(why(cfg({ max_prep: 0 }), 'orchestrator'), /nothing: max_prep is 0/);
});

test('notesFor says what has teeth: decide\'s three consequences, the standing yes to deploys, what goes to GitHub, CI minutes; the local full run in every way', () => {
  const text = (c, t = {}, o) => notesFor(c, t, o).join('\n');
  const max = text(cfg({ autonomy: 'max' }));
  for (const m of DECIDE_MEANS) assert.ok(max.includes(`decide is on: ${m}`), m);
  assert.doesNotMatch(max, /standing yes/);
  assert.match(text(cfg({ autonomy: 'max', deploy: { command: 'a', snapshot: 'b', health: 'c', rollback: 'd' } })), /a standing yes/);
  const github = text(cfg(), { github: true }, { branch: 'trunk' });
  for (const re of [/sends the branch this project folder is on \(trunk\) to GitHub: everything on it that GitHub does not have yet, your own commits and the planning files \(\.planning\) included; on a public repository everyone can read it/, /first merged into that branch/, /CI minutes/]) assert.match(github, re);
  assert.doesNotMatch(text(cfg({ lanes: { mode: 'checkout' } }), { github: true }), /first merged/);
  assert.equal(text(DEFAULTS), FULL_RUN);
  for (const w of WAY_NAMES) assert.ok(text(applyChanges(cfg(), planChanges(DEFAULTS, w)), chooseToggles(w)).includes(FULL_RUN), w);
});

test('runsOnPush: yes only when it is certain, for the branch that is sent; inline maps, unknown forms and other filters are unsure', () => {
  const on = (body) => `name: x\n${body}\njobs:\n  push:\n    steps: []\n`;
  const cases = {
    yes: ['on: push', "on: 'push'", 'on: [push, pull_request]', 'on:\n  - pull_request\n  - push', 'on:\n- push', '"on":\n  push:\n    branches: [main]', 'on:\n  # why\n  push:\n    branches: ["**"]\n  pull_request:', 'on:\r\n  push:\r', 'on:\n  push: null', 'on: [\n  pull_request,\n  push\n]', 'on:\n  push:\n    branches:\n      - main\n    tags: [v1]', 'on:\n  push:\n  release:\n    tags: [x]', 'on:\n  push:\n    branches: main'],
    no: ['', 'on: pull_request', 'on:\n  pull_request:\n    branches: [push]', 'on:\n  workflow_dispatch: # push', "on:\n  push:\n    tags: ['v*']", 'on:\n  # push:\n  schedule:\n    - cron: x', 'on:\n  push:\n    branches: [release]'],
    unsure: ["on: {push: {tags: ['v*']}}", 'on: {pull_request: {branches: [push]}}', 'on: { push: { branches: [main] } }', 'on:\n  push: {tags: [v1]}', 'on:\n  push:\n    paths: [src/**]', 'on:\n  push:\n    branches-ignore: [main]', "on:\n  push:\n    branches: ['rel/*']", "on:\n  push:\n    branches: ['**', '!main']", 'on: *events', 'on:\n  <<: *base'],
  };
  for (const [says, list] of Object.entries(cases)) for (const t of list) assert.equal(runsOnPush(on(t), 'main'), says, t);
  assert.equal(runsOnPush(on('on:\n  push:\n    branches: [main]'), null), 'unsure', 'the branch is not known');
  assert.equal(runsOnPush('{on: push}', 'main'), 'unsure');
});

test('telegramState: on, off or what is missing, never a value and never an edit by hand', () => {
  const env = { TURBO_TELEGRAM_TOKEN: 'tok-1', TURBO_TELEGRAM_CHAT: '12' };
  const on = cfg({ notify: { telegram: true } });
  assert.deepEqual(telegramState(DEFAULTS, env).state, 'off');
  assert.deepEqual(telegramState(on, env), { state: 'on', text: 'on' });
  assert.match(telegramState(on, {}).text, /TURBO_TELEGRAM_TOKEN and TURBO_TELEGRAM_CHAT are not set where this command runs/);
  const group = telegramState(cfg({ notify: { telegram: true }, answer: { telegram: true } }), { ...env, TURBO_TELEGRAM_CHAT: '-5' });
  assert.equal(group.state, 'missing');
  for (const t of [telegramState(DEFAULTS, env), telegramState(on, {}), group]) {
    assert.match(t.text, /reference, section Telegram/);
    assert.ok(!t.text.includes('tok-1') && !t.text.includes('config.json'));
  }
});
