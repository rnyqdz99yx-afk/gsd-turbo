import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, deepMerge } from '../lib/config.mjs';
import { FULL_RUN, TOGGLE_NAMES, WAYS, WAY_NAMES, applyChanges, chooseToggles, describeConfig, matchWay, notesFor, planChanges, runsOnPush, telegramCheck, toggleWords } from '../lib/workflow-config.mjs';

const cfg = (over = {}) => deepMerge(structuredClone(DEFAULTS), over);
const pairs = (plan) => Object.fromEntries(plan.changes.map((c) => [c.key, [c.from, c.to]]));

test('the ways against the defaults: orchestrator, standard (the same as the defaults) and careful; every change says what it means', () => {
  assert.deepEqual(WAY_NAMES, ['orchestrator', 'standard', 'careful']);
  assert.deepEqual(pairs(planChanges(DEFAULTS, 'orchestrator')), { autonomy: ['standard', 'max'], 'owner.auto_answer_minutes': [60, 10], 'push.mode': ['off', 'after-phase'], 'prep.lookahead': [1, 3] });
  assert.deepEqual(pairs(planChanges(DEFAULTS, 'standard')), {});
  assert.deepEqual(pairs(planChanges(DEFAULTS, 'careful')), { 'owner.auto_answer_minutes': [60, 0], max_lanes: [3, 1], 'build.enabled': [true, false] });
  for (const w of WAY_NAMES) for (const c of planChanges(cfg({ autonomy: 'x', max_lanes: 2, owner: { auto_answer_minutes: 7 }, push: { mode: 'after-wave', ci: 'none' }, prep: { lookahead: 9 } }), w).changes) assert.ok(c.why.length > 5, `${w} ${c.key}`);
  // a push per wave costs a CI run per wave: no way sets it
  assert.ok(!JSON.stringify(WAY_NAMES.map((w) => planChanges(DEFAULTS, w, { on: ['github'] }))).includes('after-wave'));
});

test('chooseToggles: the way\'s own, flipped by the user; an unknown way or toggle and one named both ways are refused', () => {
  assert.deepEqual(chooseToggles('orchestrator'), { github: true, telegram: false, build: true, prep: true });
  assert.deepEqual(chooseToggles('orchestrator', { on: ['telegram'], off: ['github'] }), { github: false, telegram: true, build: true, prep: true });
  assert.throws(() => chooseToggles('fast'), /^Error: unknown way of working "fast": one of orchestrator, standard, careful$/);
  assert.throws(() => chooseToggles('constructor'), /unknown way of working/);
  assert.throws(() => chooseToggles('careful', { on: ['ci'] }), /unknown toggle "ci": one of github, telegram, build, prep/);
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
  assert.deepEqual(plan.record, { way: 'standard', way_toggles: { github: false, telegram: false, build: true, prep: true } });
  assert.equal(plan.recordChanged, true);
  const after = applyChanges(cfg(), plan);
  const again = planChanges(after, 'standard', { on: ['prep'] });
  assert.deepEqual([again.changes, again.recordChanged], [[], false]);
});

test('applyChanges sets the plan\'s keys in the file\'s own content and nothing else; a section that is no object is a config error', () => {
  const raw = { lang: 'ru', push: { remote: 'fork' }, mine: [1, { a: null }] };
  const before = structuredClone(raw);
  const next = applyChanges(raw, planChanges(cfg(raw), 'orchestrator'));
  assert.deepEqual(raw, before, 'the input is not touched');
  assert.deepEqual(next, { lang: 'ru', push: { remote: 'fork', mode: 'after-phase' }, mine: [1, { a: null }], autonomy: 'max', owner: { auto_answer_minutes: 10 }, prep: { lookahead: 3 }, way: 'orchestrator', way_toggles: WAYS.orchestrator.toggles });
  assert.throws(() => applyChanges({ push: 'off' }, planChanges(cfg({ push: 'off' }), 'orchestrator')), /^Error: invalid turbo config push: must be an object$/);
});

test('matchWay reads the settings, not the recorded name: each way with each flip, a higher max_lanes, custom', () => {
  assert.deepEqual(matchWay(DEFAULTS), { way: 'standard', toggles: { github: false, build: true, prep: false }, flipped: [] });
  for (const w of WAY_NAMES) {
    for (const t of TOGGLE_NAMES.filter((x) => x !== 'telegram')) {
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

test('describeConfig: the seven topics in plain words, for the defaults and a project of its own; a wrong value is a config error', () => {
  const by = (c) => Object.fromEntries(describeConfig(c).map((t) => [t.id, t.text]));
  const d = by(DEFAULTS);
  assert.deepEqual(Object.keys(d), ['decides', 'lanes', 'build', 'tests', 'push', 'notices', 'prep']);
  assert.match(d.decides, /60 minutes/);
  assert.equal(d.push, 'turbo pushes nothing');
  assert.ok(d.tests.includes(FULL_RUN));
  const own = by(cfg({ autonomy: 'max', owner: { auto_answer_minutes: 0 }, lanes: { mode: 'checkout' }, push: { mode: 'after-wave', remote: 'fork', ci: 'none' }, notify: { desktop: false }, test: { full: ['npm test', { dir: 'api', command: 'pytest' }] }, prep: { lookahead: 4 } }));
  assert.match(own.decides, /may deploy; no question is answered for you/);
  assert.match(own.lanes, /in your own checkout/);
  assert.match(own.push, /^turbo pushes to fork after each wave .*without waiting for CI$/);
  assert.match(own.notices, /^none/);
  assert.match(own.tests, /"dir":"api"/);
  assert.match(own.prep, /^nothing/);
  assert.throws(() => describeConfig(cfg({ push: { mode: 'on' } })), /^Error: invalid turbo config push\.mode/);
});

test('notesFor says what has teeth: relaxed dependencies, deploys, the standing deploy rule, main pushed, CI minutes; the local full run in every way', () => {
  const text = (c, t = {}) => notesFor(c, t).join('\n');
  const max = text(cfg({ autonomy: 'max', deploy: { command: 'x', health: 'h' } }), { github: true });
  for (const re of [/removes ROADMAP dependencies .* without asking/, /a background session may deploy/, /not set now: deploy\.snapshot, deploy\.rollback\. This command never fills them/, /merges a finished phase into the main branch and pushes that branch/, /CI minutes/]) assert.match(max, re);
  assert.match(text(cfg({ autonomy: 'max', deploy: { command: 'a', snapshot: 'b', health: 'c', rollback: 'd' } })), /a standing yes to deploys/);
  assert.match(text(cfg({ lanes: { mode: 'checkout' } }), { github: true }), /pushes the branch your checkout is on/);
  assert.equal(text(DEFAULTS), FULL_RUN);
  for (const w of WAY_NAMES) assert.ok(text(applyChanges(cfg(), planChanges(DEFAULTS, w)), chooseToggles(w)).includes(FULL_RUN), w);
});

test('runsOnPush reads the forms of a workflow\'s on: block; tags alone, a comment or a branch named push do not count', () => {
  const yes = ['on: push', 'on: [push, pull_request]', 'on:\n  - pull_request\n  - push', 'on:\n- push\njobs:', '"on":\n  push:\n    branches: [main]', 'name: x\non:\n  # why\n  push:\n    branches: ["**"]\n  pull_request:\n', 'on:\r\n  push:\r\n', 'on: { push: { branches: [main] } }', 'on: [\n  pull_request,\n  push\n]', 'on:\n  push:\n    branches: [main]\n    tags: [v1]', 'on:\n  push:\n  release:\n    tags: [x]'];
  const no = ['', 'name: push\njobs:\n  push:\n    steps: []', 'on: pull_request', 'on:\n  pull_request:\n    branches: [push]\n', 'on:\n  workflow_dispatch: # push\n', "on:\n  push:\n    tags: ['v*']\n", 'on:\n  # push:\n  schedule:\n    - cron: x'];
  for (const t of yes) assert.equal(runsOnPush(t), true, t);
  for (const t of no) assert.equal(runsOnPush(t), false, t);
});

test('telegramCheck names what is missing, never a value', () => {
  const env = { TURBO_TELEGRAM_TOKEN: 'sample-token', TURBO_TELEGRAM_CHAT: '12' };
  assert.match(telegramCheck(DEFAULTS, {}).detail, /^TURBO_TELEGRAM_TOKEN and TURBO_TELEGRAM_CHAT not set/);
  assert.match(telegramCheck(DEFAULTS, { TURBO_TELEGRAM_TOKEN: 'sample-token' }).detail, /^TURBO_TELEGRAM_CHAT not set/);
  assert.match(telegramCheck(DEFAULTS, env).detail, /notify\.telegram is not true/);
  assert.deepEqual(telegramCheck(cfg({ notify: { telegram: true } }), env), { name: 'telegram', ok: true, detail: 'messages are on' });
  const group = telegramCheck(cfg({ notify: { telegram: true }, answer: { telegram: true } }), { ...env, TURBO_TELEGRAM_CHAT: '-5' });
  assert.equal(group.ok, false);
  for (const c of [telegramCheck(DEFAULTS, env), group]) assert.ok(!c.detail.includes('sample-token'));
});
