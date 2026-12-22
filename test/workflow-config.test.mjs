import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, deepMerge } from '../lib/config.mjs';
import { RELAX_KINDS, relaxCard } from '../lib/annotate.mjs';
import { autoChoice } from '../lib/auto-answer.mjs';
import { laneSystemPrompt, lockRule } from '../lib/lane-prompt.mjs';
import { ANNOTATE_PHASE } from '../lib/prep.mjs';
import { askOwner } from '../lib/questions.mjs';
import { classifyItem } from '../lib/uat-classify.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { leadMeans, leadOffer } from '../lib/lead-offer.mjs';
import { DECIDE_MEANS, FULL_RUN, SET_UP, TOGGLES, TOGGLE_NAMES, WAYS, WAY_NAMES, applyChanges, changedSince, chooseToggles, chosenWay, describeConfig, matchWay, notesFor, planChanges, planKeep, runsOnPush, telegramState, toggleWords } from '../lib/workflow-config.mjs';

const cfg = (over = {}) => deepMerge(structuredClone(DEFAULTS), over);
const pairs = (plan) => Object.fromEntries(plan.changes.map((c) => [c.key, [c.from, c.to]]));
const topic = (c, id) => describeConfig(c).find((t) => t.id === id).text;

test('the ways against the defaults: full, orchestrator, standard (the same as the defaults) and careful; none touches autonomy', () => {
  assert.deepEqual(WAY_NAMES, ['full', 'orchestrator', 'standard', 'careful']);
  assert.deepEqual(TOGGLE_NAMES, ['github', 'build', 'prep', 'decide']);
  assert.deepEqual(pairs(planChanges(DEFAULTS, 'orchestrator')), { 'owner.auto_answer_minutes': [60, 10], 'push.mode': ['off', 'after-phase'], 'prep.lookahead': [1, 3] });
  assert.deepEqual(pairs(planChanges(DEFAULTS, 'standard')), {});
  assert.deepEqual(pairs(planChanges(DEFAULTS, 'careful')), { 'owner.auto_answer_minutes': [60, 0], max_lanes: [3, 1], 'build.enabled': [true, false] });
  for (const w of WAY_NAMES) assert.equal(WAYS[w].toggles.decide, false, w);
  // a push per wave costs a CI run per wave: no way sets it
  assert.ok(!JSON.stringify(WAY_NAMES.map((w) => planChanges(DEFAULTS, w, { on: ['github'] }))).includes('after-wave'));
  assert.match(WAYS.orchestrator.text, /SENDS your code to GitHub.*your own commits and the planning files too; on a public repository everyone can read them/);
  // what tells the three apart is said of each
  assert.match(WAYS.orchestrator.text, /Up to 3 phases .* at the same time and the next 3 are prepared ahead, which uses your Claude limits faster/);
  assert.match(WAYS.standard.text, /Up to 3 phases .* at the same time, and the next phase is prepared ahead/);
  assert.ok(!WAY_NAMES.some((w) => /new project starts with/.test(WAYS[w].text)), 'that is the way full now');
  assert.match(WAYS.careful.text, /one phase at a time.*a phase can stand still until you come back/);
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
test('what decide means is true of the lane markup, of the lane prompt and of the UAT classifier', () => {
  // both kinds of wait turbo judges needless: only worded, and written as a dependency
  assert.deepEqual(RELAX_KINDS, ['prose', 'imaginary']);
  assert.match(DECIDE_MEANS[0], /only the wording says so, or the two share no files, data or behaviour.*removes that wait without asking.*recorded with the way back/);
  // the prompt as the supervisor builds it: a full-mode lane works in a slot or, with lanes.mode checkout, in the
  // project folder; safe mode has no slots
  const lane = { phase: '3', turboRun: 'node x', contextPct: 55, tmpDir: 'C:/tmp/p3', pushMode: 'after-phase', lean: true };
  const prompt = (mode, slots, autonomy) => laneSystemPrompt({ ...lane, mode, slots, autonomy });
  const reserved = /deploying to any server or environment outside this machine/;
  for (const [mode, slots] of [['full', true], ['full', false], ['safe', false]]) {
    assert.match(prompt(mode, slots, 'standard'), reserved, mode);
    assert.doesNotMatch(prompt(mode, slots, 'max'), reserved, mode);
  }
  // the words about a backup, a health check and a rollback reach a session in safe mode only; in a slot a session is
  // told to take the lock before a deploy, and nothing else about one
  assert.match(prompt('safe', false, 'max'), /you also deploy yourself .*backup first, health check after, automatic rollback/);
  assert.doesNotMatch(prompt('full', false, 'max'), /deploy|rollback|health check|backup/i);
  const slot = prompt('full', true, 'max');
  assert.ok(slot.includes(lockRule(lane)));
  assert.match(lockRule(lane), /a deploy/);
  assert.doesNotMatch(slot.replace(lockRule(lane), ''), /deploy/i);
  assert.doesNotMatch(slot, /rollback|health check|backup/i);
  assert.doesNotMatch(prompt('safe', false, 'standard'), /deploy yourself/);
  assert.match(DECIDE_MEANS[1], /may put the project on a server by itself, even if you set no deploy commands; turbo does not make sure that there is a backup, that the server works afterwards, or that a bad version is taken back/);
  assert.doesNotMatch(DECIDE_MEANS[1], /mode/);
  // class D stops the phase for the owner, class C is a follow-up
  const item = 'Deploy the new build to the production server';
  assert.deepEqual([classifyItem(item, { autonomy: 'standard' }).class, classifyItem(item, { autonomy: 'max' }).class], ['D', 'C']);
  assert.match(DECIDE_MEANS[2], /no longer stops the phase for your sign-off; it is written down as a follow-up/);
  assert.equal(TOGGLES.decide.means, DECIDE_MEANS);
});

test('without decide turbo asks before it removes a wait, and an open card is answered with yes after the waiting time: said wherever it is told', () => {
  const root = tmpDir('card');
  for (const kind of RELAX_KINDS) {
    const { question, context, options } = relaxCard([{ phase: '4', drop: ['3'], kind }]);
    const { question: card } = askOwner(root, ANNOTATE_PHASE, { question, context, options, recommended: 1, autoOk: true });
    assert.equal(options[autoChoice(card).option - 1]?.label, 'Remove all', kind);
  }
  const why = (c, w, f) => planChanges(c, w, f).changes.find((x) => x.key === 'autonomy').why;
  const max = cfg({ autonomy: 'max' });
  assert.match(why(max, 'orchestrator', { off: ['decide'] }), /^turbo asks before it removes a wait between phases \(no answer in 10 minutes counts as yes\), and deploying is yours again$/);
  assert.match(why(max, 'careful', { off: ['decide'] }), /^turbo asks before it removes a wait between phases, and deploying is yours again$/);
  assert.match(topic(DEFAULTS, 'decides'), /^turbo asks before it removes a wait between phases \(no answer in 60 minutes counts as yes\), and deploying is yours;/);
  assert.doesNotMatch(topic(cfg({ owner: { auto_answer_minutes: 0 } }), 'decides'), /counts as yes/);
});

test('an automatic answer is not promised more than turbo can keep: what it leaves to the user it may miss, and work done stays done', () => {
  const why = planChanges(DEFAULTS, 'orchestrator').changes.find((x) => x.key === 'owner.auto_answer_minutes').why;
  assert.match(why, /left open for 10 minutes, gets the recommended answer\. turbo is told to leave questions about money, accounts, signatures, deploys and deleting data to you, .* but it can miss one\. .*a command that takes it back; work already done with it may have to be redone$/);
  assert.doesNotMatch(why, /never|undo/);
});

test('chooseToggles: the way\'s own, flipped by the user; an unknown way or toggle and one named both ways are refused; telegram is none', () => {
  assert.deepEqual(chooseToggles('orchestrator'), { github: true, build: true, prep: true, decide: false });
  assert.deepEqual(chooseToggles('orchestrator', { on: ['decide'], off: ['github'] }), { github: false, build: true, prep: true, decide: true });
  assert.throws(() => chooseToggles('fast'), /^Error: unknown way of working "fast": one of full, orchestrator, standard, careful$/);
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
  // a value of autonomy turbo does not know runs as standard does
  for (const autonomy of ['MAX', 5, null]) {
    const odd = applyChanges(cfg({ autonomy }), planChanges(cfg({ autonomy }), 'standard'));
    assert.deepEqual([odd.autonomy, matchWay(odd).way, matchWay(odd).toggles.decide, changedSince(odd)], [autonomy, 'standard', false, false], String(autonomy));
  }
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
  assert.deepEqual(describeConfig(DEFAULTS).map((t) => t.id), ['decides', 'lanes', 'build', 'tests', 'push', 'notices', 'prep', 'lead']);
  assert.match(topic(DEFAULTS, 'decides'), /deploying is yours; .*60 minutes/);
  assert.equal(topic(DEFAULTS, 'push'), 'turbo sends nothing there');
  assert.ok(topic(DEFAULTS, 'tests').includes(FULL_RUN));
  const own = cfg({ autonomy: 'max', owner: { auto_answer_minutes: 0 }, lanes: { mode: 'checkout' }, push: { mode: 'after-wave', remote: 'fork', ci: 'none' }, notify: { desktop: false }, test: { full: ['npm test', { dir: 'api', command: 'pytest' }] } });
  assert.match(topic(own, 'decides'), /deploys included .*waits until you answer$/);
  assert.match(topic(own, 'lanes'), /in your own project folder/);
  assert.match(topic(own, 'push'), /^turbo sends the code to fork several times in a phase .*without waiting for checks$/);
  // a lane in its own copy of the repository sends nothing before its phase is merged
  assert.match(topic(cfg({ push: { mode: 'after-wave' } }), 'push'), /^turbo sends the code to origin at the end of each phase and waits/);
  for (const id of ['lanes', 'decides', 'notices']) assert.doesNotMatch(topic(cfg({ autonomy: 'max', notify: { desktop: false } }), id), /turbo-run/, id);
  assert.match(topic(DEFAULTS, 'lanes'), /^up to 3 phases .*only one in turbo's safe mode/);
  assert.match(topic(own, 'notices'), /^off/);
  assert.match(topic(own, 'tests'), /"dir":"api"/);
  for (const test of [null, 'npm test', { full: '' }, { full: null }]) assert.match(topic(cfg({ test }), 'tests'), /^the full test command is not set; /, JSON.stringify(test));
  assert.match(describeConfig(DEFAULTS, { noFull: 'no package.json' }).find((t) => t.id === 'tests').text, /^no full test command is known here \(no package\.json\): .*stays on this machine/);
  assert.throws(() => describeConfig(cfg({ push: { mode: 'on' } })), /^Error: invalid turbo config push\.mode/);
  // the plans of the next phase written ahead: listed always, in words only where it can happen
  assert.equal(describeConfig(DEFAULTS).find((t) => t.id === 'prep').settings['prep.slice_ahead'], false);
  assert.equal(topic(DEFAULTS, 'prep'), 'the next phase');
  assert.equal(topic(cfg({ prep: { slice_ahead: true } }), 'prep'), 'the next phase; while a phase is being checked, the work plan of the one after it is written already');
  assert.equal(topic(cfg({ prep: { slice_ahead: true }, build: { enabled: false } }), 'prep'), 'the next phase');
});

test('prepared ahead is promised only where it happens: not in a checkout, not with max_prep 0, with one lane only while no phase runs', () => {
  assert.equal(topic(cfg({ prep: { lookahead: 3 } }), 'prep'), 'the next 3 phases');
  assert.match(topic(cfg({ prep: { lookahead: 3 }, max_prep: 0 }), 'prep'), /^nothing: max_prep is 0/);
  assert.match(topic(cfg({ lanes: { mode: 'checkout' } }), 'prep'), /^nothing/);
  assert.match(topic(cfg({ max_lanes: 1 }), 'prep'), /^the next phase, but only while no phase runs/);
  const why = (c, w, f) => planChanges(c, w, f).changes.find((x) => x.key === 'prep.lookahead').why;
  assert.match(why(cfg(), 'careful', { on: ['prep'] }), /the next 3 phases, but only while no phase runs/);
  assert.match(why(cfg({ max_prep: 0 }), 'orchestrator'), /nothing: max_prep is 0 in this project$/);
  assert.match(why(cfg(), 'orchestrator'), /the next 3 phases; this uses your Claude limits faster$/);
  // the way asks for it, the project already has the number, and nothing in the list of changes says that it does nothing
  const both = cfg({ max_prep: 0, prep: { lookahead: 3 } });
  assert.match(notesFor(both, planChanges(both, 'orchestrator').toggles).join('\n'), /max_prep is 0 in this project: nothing is prepared ahead/);
});

test('notesFor says what has teeth: decide\'s three consequences, the standing yes to deploys, what goes to GitHub, CI minutes; the local full run in every way', () => {
  const text = (c, t = {}, o) => notesFor(c, t, o).join('\n');
  const max = text(cfg({ autonomy: 'max' }));
  for (const m of DECIDE_MEANS) assert.ok(max.includes(`decide is on: ${m}`), m);
  assert.doesNotMatch(max, /standing yes/);
  assert.match(text(cfg({ autonomy: 'max', deploy: { command: 'a', snapshot: 'b', health: 'c', rollback: 'd' } })), /a standing yes: turbo answers a deploy question itself, at once, and leaves it to the phase session to deploy only when the checks are green/);
  const send = planChanges(DEFAULTS, 'orchestrator').changes.find((c) => c.key === 'push.mode').why;
  assert.equal(send, 'turbo sends the code to GitHub at the end of each phase, and once more each time it repairs a failed check');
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

test('full: the orchestrator\'s keys and lead on; every other way switches lead off; a higher max_lanes stays; the settings alone name the way', () => {
  assert.deepEqual(WAYS.full.toggles, WAYS.orchestrator.toggles);
  assert.deepEqual({ ...WAYS.full.set, lead: false }, WAYS.orchestrator.set);
  const { lead, ...rest } = pairs(planChanges(DEFAULTS, 'full'));
  assert.deepEqual([lead, rest], [[false, true], pairs(planChanges(DEFAULTS, 'orchestrator'))]);
  assert.ok(!('max_lanes' in pairs(planChanges(cfg({ max_lanes: 5 }), 'full'))));
  const led = applyChanges(cfg({ max_lanes: 5 }), planChanges(cfg({ max_lanes: 5 }), 'full'));
  assert.deepEqual([led.lead, led.way, matchWay(led).way, changedSince(led)], [true, 'full', 'full', false]);
  for (const w of WAY_NAMES.filter((x) => x !== 'full')) {
    const left = planChanges(led, w);
    assert.deepEqual(pairs(left).lead, [true, false], w);
    assert.equal(matchWay(applyChanges(led, left)).way, w);
    assert.match(left.changes.find((c) => c.key === 'lead').why, /^you lead turbo yourself again/);
  }
  assert.equal(matchWay(applyChanges(led, { changes: [{ key: 'lead', to: false }], record: {} })).way, 'orchestrator');
  assert.equal(changedSince({ ...led, lead: false }), true);
  // the command that takes an answer back is Claude's to run
  const why = (w) => planChanges(DEFAULTS, w).changes.find((c) => c.key === 'owner.auto_answer_minutes').why;
  assert.match(why('full'), /Claude takes it back when you say so/);
  assert.match(why('orchestrator'), /with a command that takes it back/);
  assert.match(WAYS.full.text, /SENDS your code to GitHub.*on a public repository everyone can read them/);
});

test('full: what the user agrees to, word for word in both languages: who decides, the journal and their words, GitHub, the three conditions of a deploy, the settings file', () => {
  const facts = { branch: 'trunk', github: 'on', deploy: true, folder: 'the file x.', auto: 10 };
  const want = {
    en: [/you write plain words and click answers here; Claude runs every turbo command itself/, /up to 3 at the same time.*limits are used faster.*open for 10 minutes gets the recommended answer.*takes it back when you say so/, /decides technical questions itself.*its answers, not yours.*product, money, accounts, signatures and sign-offs always stay with you/, /with test accounts; before it works in an account of yours, it tells you/, /keeps a journal.*may hold your words from the chat.*outside the repository, on this computer only, when it is public or Claude cannot tell/, /\(trunk\) goes there with everything.*your own commits and the planning files too; in a public repository everyone can read it.*CI minutes/, /by itself, without asking each time.*a backup before, a check after.*an automatic way back.*seen all three work.*builds it first or asks you.*deletes no data without a trial run/, /^The file x\.\.$/],
    ru: [/вы пишете здесь обычными словами и нажимаете ответы, все команды turbo Claude выполняет сам/, /до 3 одновременно.*расходуются быстрее.*открыт 10 минут, берётся рекомендованный ответ.*отменит его, если попросите/, /Технические вопросы Claude решает сам.*его ответы, не ваши.*Продукт, деньги, аккаунты, подписи и приёмка всегда за вами/, /тестовыми аккаунтами/, /ведёт журнал.*могут быть ваши слова из чата.*вне репозитория, только на этом компьютере, если он открытый или Claude не может это узнать/, /туда уходит ветка этой папки \(trunk\) со всем.*ваши коммиты, и файлы планирования; в открытом репозитории это может прочитать кто угодно.*минуты CI/, /сам выкладывает туда проект, не спрашивая каждый раз.*резервная копия до выкладки, проверка после неё.*автоматический возврат.*он видел, что все три работают.*спросит вас.*не удаляет данные без пробного запуска/, /^The file x\.\.$/],
  };
  for (const lang of ['en', 'ru']) {
    const list = leadMeans(lang, facts);
    assert.equal(list.length, want[lang].length, lang);
    want[lang].forEach((re, i) => assert.match(list[i], re));
    assert.match(leadMeans(lang, { ...facts, journal: { file: '/home/me/.claude/journals/demo/J.md', inGit: false } })[4], lang === 'ru' ? /J\.md \(в git не попадает\)/ : /J\.md \(it does not go to git\)/);
    // without the leave Claude asks, and nothing is said to go where it does not
    const none = leadMeans(lang, {});
    assert.match(none.at(-1), lang === 'ru' ? /каждый раз спрашивает вас/ : /asks you each time/);
    assert.match(none.at(-2), lang === 'ru' ? /ничего не отправляется/ : /nothing is sent there/);
    assert.match(leadMeans(lang, { lanes: 1 })[1], lang === 'ru' ? /^Фазы идут сами, одна за другой\./ : /^The phases go by themselves, one after the other\./);
    for (const l of [...list, ...none]) assert.doesNotMatch(l, /\/turbo-|turbo-run/);
  }
  const led = applyChanges(cfg({ lang: 'ru', max_lanes: 5 }), planChanges(cfg({ lang: 'ru', max_lanes: 5 }), 'full', { deploy: true }));
  const notes = notesFor(led, WAYS.full.toggles, { branch: 'trunk' });
  assert.match(notes[1], /до 5 одновременно/);
  // the sentence about GitHub stands once
  assert.equal(notes.filter((n) => n.includes('GitHub')).length, 1);
  for (const w of WAY_NAMES.filter((x) => x !== 'full')) assert.ok(!notesFor(cfg(), WAYS[w].toggles).some((l) => /Claude decides|Claude keeps/.test(l)), w);
  for (const id of ['notices', 'decides', 'lead']) assert.doesNotMatch(topic(cfg({ lead: true, autonomy: 'max', notify: { desktop: false } }), id), /\/turbo-|turbo-run/, id);
});

test('the screen that asks for the yes: what Claude does by itself, then what needs it; GitHub only where it can work, and why not where it cannot; another way is always there', () => {
  const on = leadOffer('ru', { branch: 'main', github: 'on', folder: 'x', auto: 10 });
  assert.deepEqual(on.options.map((o) => [o.label, o.apply]), [['Да, работаем так (рекомендуется)', ['full', '--with', 'github', '--deploy']], ['То же, но без GitHub', ['full', '--without', 'github', '--deploy']], ['Другой способ', null]]);
  assert.equal(on.question, 'Работаем так?');
  const at = (re, o = on) => o.say.findIndex((l) => re.test(l));
  const needs = at(/нужно ваше «да»/);
  assert.ok(at(/ведёт журнал/) < needs && [/^- GitHub: после каждой/, /^- Сервер: Claude сам/, /^- X\.$/].every((re) => at(re) > needs), JSON.stringify(on.say));
  for (const [github, ru, en] of [['no-remote', /ещё нет адреса на GitHub/, /has no address on GitHub/], ['behind', /есть коммиты, которых нет/, /has commits that this folder lacks/], ['no-branch', /ещё нет на GitHub/, /is not on GitHub yet/], ['old-git', /слишком старый/, /older than 2\.31/], ['mirror', /зеркало/, /mirror/], ['detached', /ни на одной ветке/, /on no branch/], ['cannot-run', /не может работать с git/, /cannot work with git/]]) {
    for (const [lang, re] of [['ru', ru], ['en', en]]) {
      const o = leadOffer(lang, { github });
      assert.match(o.say[at(/^- GitHub/, o)], re);
      assert.deepEqual(o.options.map((x) => x.apply), [['full', '--without', 'github', '--deploy'], null], `${lang} ${github}`);
    }
  }
  assert.equal(leadOffer('de', { github: 'on' }).lang, 'en');
  for (const lang of ['ru', 'en']) for (const l of leadOffer(lang, { github: 'on' }).say) assert.doesNotMatch(l, /\/turbo-|turbo-run/);
});

test('the leave to deploy: recorded beside the way by the yes alone, kept by a later choice of full, gone with the way; a new project starts without it and without GitHub', () => {
  const at = (c, w, f) => applyChanges(c, planChanges(c, w, f));
  const start = at(cfg(), SET_UP.way, { off: SET_UP.off });
  assert.deepEqual([start.lead, start.way, start.push.mode, start.way_toggles.github, start.way_deploy, matchWay(start).flipped], [true, 'full', 'off', false, undefined, ['github']]);
  const yes = at(start, 'full', { on: ['github'], deploy: true });
  assert.deepEqual([yes.way_deploy, yes.push.mode], [true, 'after-phase']);
  assert.equal(planChanges(yes, 'full').record.way_deploy, true, 'the way chosen again without a word about it');
  assert.equal(planChanges(start, 'full', { off: ['github'] }).recordChanged, false);
  assert.equal(planChanges(start, 'full', { off: ['github'], deploy: true }).recordChanged, true);
  assert.equal(at(yes, 'full', { deploy: false }).way_deploy, undefined);
  assert.equal(at(yes, 'orchestrator').way_deploy, undefined);
  assert.equal(planChanges(cfg(), 'standard', { deploy: true }).record.way_deploy, undefined, 'no other way has it');
  assert.equal(applyChanges(yes, planKeep(yes)).way_deploy, true, 'keeping the settings keeps it');
  // a record without the way is no leave
  assert.match(topic(cfg({ way_deploy: true }), 'lead'), /^you: /);
  assert.match(topic(yes, 'lead'), /puts the project on a server by itself, with a backup, a check and a way back/);
  assert.match(topic(start, 'lead'), /asks you before it puts the project on a server/);
});
