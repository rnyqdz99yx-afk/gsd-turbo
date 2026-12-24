import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { STALE_REPORT, adoptDeps, adoptProject, closedRow, commitAll, MANAGER, WIDE, wideProject, write } from './helpers/adopt.mjs';
import { createGsdConfig } from '../lib/gates.mjs';
import { LEAN_KEYS, leanApply, leanChanges } from '../lib/lean.mjs';
import { setManager } from './helpers/fake-gsd.mjs';
import { jargonIn, plainWords } from '../lib/questions.mjs';
import { analysisFile } from '../lib/annotate.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { ADOPT_REL, AdoptRefused, AdoptUsage, adoptPlan, adoptQuestions, adoptReport, applyAdopt, formatOverview, formatPlan, parseAnswers, readReverified, reverifyResult } from '../lib/adopt.mjs';

const GOOD = {
  phases: { 2: { areas: ['src/api/**'], gates: [], confidence: 'high' }, 3: { areas: ['web/**'], gates: ['owner-live'], confidence: 'high' }, 4: { areas: ['docs/**'], gates: [], confidence: 'high' } },
  pairs: [],
  relax: [{ phase: '4', drop: ['3'], kind: 'prose', reason: 'wording only' }],
};
const GOOD5 = { ...GOOD, phases: { ...GOOD.phases, 5: { areas: ['cli/**'], gates: [], confidence: 'high' }, 6: { areas: ['tools/**'], gates: [], confidence: 'high' } } };
const kinds = (p) => p.changes.map((c) => c.kind);
const record = (o) => JSON.stringify({ v: 1, state: 'applied', at: '2026-10-14T00:00:00.000Z', staleClosed: ['1'], answers: { 'stale-closed': { value: 'keep', set: ['1'] } }, reverified: {}, paths: [ADOPT_REL], ...o });

test('parseAnswers: the A3 syntax, anything else is a usage error', () => {
  assert.deepEqual(parseAnswers('stale-closed=keep,relax=r1+r3'), { 'stale-closed': 'keep', relax: ['r1', 'r3'] });
  assert.deepEqual(parseAnswers('relax=all'), { relax: 'all' });
  assert.deepEqual(parseAnswers(''), {});
  for (const bad of ['stale=keep', 'stale-closed=maybe', 'relax=r1,r2', 'relax=1', 'stale-closed=keep,stale-closed=reverify', 'x']) assert.throws(() => parseAnswers(bad), AdoptUsage, bad);
});

test('closed phases with a stale verification: one question, keep recommended first, no own words; the Russian texts are plain words', () => {
  const { root, deps } = adoptProject({ config: { lang: 'ru' } });
  const p = adoptPlan(root, { deps });
  assert.equal(p.refused, undefined, String(p.refused));
  const [q, ...rest] = p.questions;
  assert.equal(rest.length, 0);
  assert.equal(q.id, 'stale-closed');
  assert.deepEqual(q.options.map((o) => [o.label, o.recommended]), [['Оставить закрытыми', true], ['Перепроверить', false]]);
  assert.equal(q.allowOther, false);
  assert.match(q.question, /^Фаза 1 отмечена сделанной, но её проверка устарела/);
  assert.ok(q.header.length <= 12);
  plainWords([['question', q.question], ['context', q.context], ...q.options.flatMap((o) => [['label', o.label], ['description', o.description]])], { lang: 'ru' });
  for (const t of [q.question, q.context, ...q.options.flatMap((o) => [o.label, o.description])]) assert.equal(jargonIn(t), null, t);
});

test('a question answered for the same set is not asked again; a new closed phase asks again', () => {
  const { root, core, deps } = adoptProject({ files: { [ADOPT_REL]: record() } });
  assert.deepEqual(adoptPlan(root, { deps }).questions, []);
  setManager(core, { ...MANAGER, phases: [...MANAGER.phases.slice(0, 1), closedRow('2', ['1']), ...MANAGER.phases.slice(2)] });
  const q = adoptPlan(root, { deps }).questions;
  assert.deepEqual(q.map((x) => x.id), ['stale-closed']);
  // only the phase the record did not decide on
  assert.match(q[0].question, /^Phase 2 is checked off/);
});

test('a valid analysis with relaxations: the relax card joins the questions at standard; at max no question, the markup change carries the decision record', () => {
  const { root, deps } = wideProject({ files: { [ADOPT_REL]: record() } });
  write(root, path.relative(root, analysisFile(root)).split(path.sep).join('/'), JSON.stringify(GOOD5));
  let p = adoptPlan(root, { deps });
  assert.equal(p.analysis, 'valid');
  const [q] = p.questions;
  assert.deepEqual([q.id, q.allowOther, q.options.map((o) => o.label)], ['relax', true, ['Remove all', 'Leave as is']]);
  assert.deepEqual(q.proposals.map((x) => x.id), ['r1']);
  for (const t of [q.question, q.context]) assert.equal(jargonIn(t), null, t);
  p = adoptPlan(root, { deps, answers: { relax: 'none' } });
  assert.deepEqual(p.changes.find((c) => c.kind === 'markup').paths, ['.planning/ROADMAP.md', '.planning/turbo/lanes.json']);
  // the forecast already schedules with the markup: phase 3 holds owner-live, which the report names
  assert.deepEqual(p.owner.ownerGates, [{ phase: '3', gates: ['owner-live'] }]);

  write(root, '.planning/turbo/config.json', JSON.stringify({ autonomy: 'max' }));
  commitAll(root);
  p = adoptPlan(root, { deps });
  assert.deepEqual(p.questions, []);
  assert.deepEqual(p.changes.find((c) => c.kind === 'markup'), { kind: 'markup', paths: ['.planning/ROADMAP.md', '.planning/turbo/lanes.json', '.planning/turbo/DECISIONS.md'], value: { targets: ['2', '3', '4', '5', '6'], relax: ['r1'] }, text: p.changes.find((c) => c.kind === 'markup').text });
  // relaxed: 4 no longer waits on 3, so 3 and 4 run side by side after 2 (5 and 6 beside 2)
  assert.deepEqual(p.forecast.after.steps, [['2', '5', '6'], ['3', '4']]);
});

test('fewer than three independent phases: no markup, whatever analysis lies there (spec §5.5, the rule of prep, v0.5.1)', () => {
  // phases 2, 3 and 4 wait on each other: one at a time
  const { root, deps } = adoptProject({ files: { [ADOPT_REL]: record() } });
  write(root, path.relative(root, analysisFile(root)).split(path.sep).join('/'), JSON.stringify(GOOD));
  const p = adoptPlan(root, { deps });
  assert.equal(p.overview.markup, 'few');
  assert.equal(p.analysis, 'none');
  assert.ok(!kinds(p).includes('markup'));
  assert.deepEqual(p.questions, []);
  assert.ok(formatOverview(p.overview).includes('markup: few (1 independent phase, needs 3)'), formatOverview(p.overview).join('\n'));
  // two independent phases are still too few
  const two = wideProject({}, WIDE.slice(0, 1));
  const twoPlan = adoptPlan(two.root, { deps: two.deps, answers: { 'stale-closed': 'keep' } });
  assert.equal(twoPlan.overview.markup, 'few');
  assert.ok(formatOverview(twoPlan.overview).includes('markup: few (2 independent phases, needs 3)'), formatOverview(twoPlan.overview).join('\n'));
  // three: the markup is needed
  const w = wideProject();
  assert.equal(adoptPlan(w.root, { deps: w.deps, answers: { 'stale-closed': 'keep' } }).overview.markup, 'needed');
});

test('an invalid analysis is refused with its problems and adds no markup change', () => {
  const { root, deps } = wideProject();
  write(root, '.planning/turbo/run/annotate/analysis.json', JSON.stringify({ phases: { 9: { areas: [], gates: [], confidence: 'x' } } }));
  const p = adoptPlan(root, { deps, answers: { 'stale-closed': 'keep' } });
  assert.equal(p.analysis, 'refused');
  assert.ok(p.problems.length >= 1);
  assert.ok(!kinds(p).includes('markup'));
  assert.match(formatPlan(p).join('\n'), /^markup refused: /m);
});

test('the change list in its fixed order, and the plan digest: stable, and changed by an answer', () => {
  const { root, deps } = adoptProject({ config: null });
  const a = adoptPlan(root, { deps, answers: { 'stale-closed': 'keep' } });
  assert.deepEqual(kinds(a), ['turbo-config', 'test-command', 'context-window', 'chunked', 'record']);
  assert.match(a.plan, /^[0-9a-f]{64}$/);
  assert.equal(adoptPlan(root, { deps, answers: { 'stale-closed': 'keep' } }).plan, a.plan);
  const b = adoptPlan(root, { deps, answers: { 'stale-closed': 'reverify' } });
  assert.notEqual(b.plan, a.plan);
  assert.deepEqual(kinds(b), ['turbo-config', 'test-command', 'context-window', 'chunked', 'reverify', 'record']);
  assert.deepEqual(b.reverify, ['1']);
  assert.deepEqual(b.changes.find((c) => c.kind === 'reverify').paths, ['.planning/phases/01-base/01-VERIFICATION.md', '.planning/turbo/adopt/reverify-p1.md']);
  // a question asked with --answers given but not answered is a usage error
  assert.throws(() => adoptPlan(root, { deps, answers: {} }), AdoptUsage);
  // explicit chunked_parallel false is the project's and stays; GSD's own branching is turned off in slots mode only
  write(root, '.planning/config.json', JSON.stringify({ planning: { chunked_parallel: false }, git: { branching_strategy: 'phase' } }));
  commitAll(root);
  const c = adoptPlan(root, { deps, answers: { 'stale-closed': 'keep' } });
  assert.ok(!kinds(c).includes('chunked'));
  assert.deepEqual(c.changes.find((x) => x.kind === 'branching').value, { from: 'phase', to: 'none' });
});

// a live run: the list of changes began with the question that --answers had just answered, and it was asked again
test('formatPlan prints an answered question as its answer, never as an open question', () => {
  const p = adoptProject();
  const open = formatPlan(adoptPlan(p.root, { deps: p.deps }));
  assert.ok(open.some((l) => l.startsWith('question stale-closed: ')));
  const answered = formatPlan(adoptPlan(p.root, { answers: { 'stale-closed': 'keep' }, deps: p.deps }));
  assert.equal(answered[0], 'answered: stale-closed=keep');
  assert.ok(!answered.some((l) => l.startsWith('question ')), answered.join('\n'));
});

// Hunt of 2026-12-24: a pytest project moved over by /turbo-adopt heard nothing of the missing test command: its phases
// were merged without a test, and the full run at the end was `npm test` in a project without package.json
test('a project without a known test command: the plan and the report say so; one whose GSD names a command is silent', () => {
  const none = adoptProject({ files: { 'package.json': 'no json' } });
  const p = adoptPlan(none.root, { answers: { 'stale-closed': 'keep' }, deps: none.deps });
  assert.equal(p.noTests, 'package.json cannot be parsed');
  const line = 'no full test command is known (package.json cannot be parsed): set `test.full` in `.planning/turbo/config.json` (for example `pytest -q`), then run `turbo-run init` once more; until then turbo cannot test what it merges';
  assert.ok(formatPlan(p).includes(line), formatPlan(p).join('\n'));
  const report = adoptReport(none.root, { plan: p, record: null, commit: null });
  assert.ok(report.indexOf(line) > report.indexOf('## What is left for you'), report.join('\n'));
  const known = adoptProject();
  assert.equal(adoptPlan(known.root, { answers: { 'stale-closed': 'keep' }, deps: known.deps }).noTests, null);
});

// Hunt of 2026-12-24: ten phases not started read as «prepares 10 phases ahead»; the window is prep.lookahead
test('the report promises as many prepared phases as the first run prepares: the window of the config, not every phase', () => {
  for (const [prep, n] of [[undefined, '1 phase'], [{ lookahead: 3 }, '2 phases']]) {
    const x = adoptProject({ config: { lanes: { mode: 'slots', dir: path.join(tmpDir('slots'), 's') }, ...(prep ? { prep } : {}) } });
    const p = adoptPlan(x.root, { answers: { 'stale-closed': 'keep' }, deps: x.deps });
    assert.deepEqual(p.owner.prepPhases, ['2', '4']);
    const line = adoptReport(x.root, { plan: p, record: null, commit: null }).find((l) => l.startsWith('the first run makes '));
    assert.match(line, new RegExp(`prepares ${n} ahead$`), line);
  }
});

// the project's own test.full stays (lib/project-init.mjs fullBesideGsd): the change list names the command left out
test('the change list names GSD\'s test command that a test.full of the project\'s own keeps out', () => {
  const x = adoptProject({ config: { test: { full: 'make check' } }, files: { '.planning/config.json': JSON.stringify({ workflow: { test_command: 'npm run old' } }) } });
  const text = adoptPlan(x.root, { answers: { 'stale-closed': 'keep' }, deps: x.deps }).changes.find((c) => c.kind === 'test-command').text;
  assert.match(text, /the full run stays: `make check` \(GSD's own `npm run old` is not taken over: `test\.full` is set already\)$/);
});

test('adoptQuestions: no closed-stale phase, no question', () => {
  assert.deepEqual(adoptQuestions({ staleClosed: [] }, {}), []);
});

test('reverifyResult: passed keeps the fresh report; gaps_found moves it aside and puts the committed one back byte for byte', () => {
  const { root, deps } = adoptProject();
  const rel = '.planning/phases/01-base/01-VERIFICATION.md';
  write(root, rel, '---\nphase: 01-base\nstatus: passed\n---\n\nfresh\n');
  let r = reverifyResult(root, '1', { deps });
  assert.deepEqual([r.status, r.kept, r.report, r.others], ['passed', true, null, []]);
  assert.deepEqual(readReverified(root)['1'], { status: 'passed', files: [rel] });

  const q = adoptProject();
  write(q.root, rel, '---\nphase: 01-base\nstatus: gaps_found\n---\n\nnew gaps\n');
  write(q.root, 'tmp-artifact.log', 'left by the verifier\n');
  r = reverifyResult(q.root, '01', { deps: q.deps });
  assert.deepEqual([r.status, r.kept, r.report, r.others], ['gaps_found', false, '.planning/turbo/adopt/reverify-p1.md', ['tmp-artifact.log']]);
  assert.equal(fs.readFileSync(path.join(q.root, rel), 'utf8'), STALE_REPORT);
  assert.match(fs.readFileSync(path.join(q.root, '.planning', 'turbo', 'adopt', 'reverify-p1.md'), 'utf8'), /new gaps/);
  // the re-verified phase still counts as closed-stale; a phase that is not one is refused
  assert.throws(() => reverifyResult(q.root, '3', { deps: q.deps }), (e) => e instanceof AdoptRefused && /phase 3 is not a closed phase with a stale verification/.test(e.message));
});

test('reverifyResult: a verifier that wrote nothing new moves nothing', () => {
  const { root, deps } = adoptProject();
  const r = reverifyResult(root, '1', { deps });
  assert.deepEqual([r.status, r.report, r.reason], ['stale', null, 'the verifier wrote no new report']);
  assert.deepEqual(readReverified(root)['1'].files, []);
});

test('with lean on, the context window line shows the value lean leaves in GSD\'s config and the lean line names it; apply writes exactly that (v0.5.1)', () => {
  const { root, core } = adoptProject({ config: null });
  const lean = { changes: () => leanChanges({ cfg: createGsdConfig({ root, core }) }), apply: () => leanApply({ root, core, commit: false }) };
  const deps = adoptDeps(root, core, { lean });
  const answers = { 'stale-closed': 'keep' };
  const p = adoptPlan(root, { deps, answers });
  const cw = p.changes.find((x) => x.kind === 'context-window');
  assert.equal(cw.value, 400000);
  assert.equal(cw.text, "GSD's context window: 400000 tokens (`.planning/config.json`), lean mode's value for sizing GSD's prompts; turbo keeps 1000000 for its pauses (`.planning/turbo/config.json`)");
  assert.match(p.changes.find((x) => x.kind === 'lean').text, /, `context_window` 400000 in `\.planning\/config\.json`/);
  const r = applyAdopt(root, { answers, plan: p.plan, deps });
  assert.equal(r.refused, undefined, String(r.refused));
  assert.equal(createGsdConfig({ root, core }).get('context_window'), '400000');
  // lean off: turbo's window, as before
  const off = adoptProject({ config: { lean: { enabled: false } } });
  const q = adoptPlan(off.root, { deps: adoptDeps(off.root, off.core, { lean: { changes: () => leanChanges({ cfg: createGsdConfig({ root: off.root, core: off.core }) }), apply: () => ({}) } }), answers });
  assert.deepEqual([q.changes.find((x) => x.kind === 'context-window').value, q.changes.find((x) => x.kind === 'context-window').text], [1000000, "GSD's context window: 1000000 tokens (`.planning/config.json`)"]);
  // the Russian text
  const ru = adoptProject({ config: { lang: 'ru' } });
  const s = adoptPlan(ru.root, { deps: adoptDeps(ru.root, ru.core, { lean: { changes: () => leanChanges({ cfg: createGsdConfig({ root: ru.root, core: ru.core }) }), apply: () => ({}) } }), answers });
  assert.equal(s.changes.find((x) => x.kind === 'context-window').text, 'окно контекста GSD: 400000 токенов (`.planning/config.json`) — значение облегчённого режима для размера промптов GSD; паузы turbo считает по 1000000 (`.planning/turbo/config.json`)');
});

test('a lean change is listed when lean is on and GSD\'s keys differ; none when lean is off, already lean, or deps have no lean', () => {
  const { root, core } = adoptProject({ config: null });
  const lean = { changes: () => leanChanges({ cfg: createGsdConfig({ root, core }) }), apply: () => leanApply({ root, core, commit: false }) };
  const deps = adoptDeps(root, core, { lean });
  const p = adoptPlan(root, { deps, answers: { 'stale-closed': 'keep' } });
  assert.deepEqual(kinds(p), ['turbo-config', 'test-command', 'context-window', 'chunked', 'lean', 'record']);
  const c = p.changes.find((x) => x.kind === 'lean');
  assert.deepEqual(c.paths, ['.planning/config.json', '.planning/turbo/lean-prev.json']);
  assert.deepEqual(c.value, LEAN_KEYS.map(([k]) => k));
  assert.match(c.text, /^lean mode: 10 GSD settings for a faster phase \(`workflow\.nyquist_validation`, /);
  assert.match(c.text, /GSD's planner and assumptions analyzer think at effort high, its researcher at medium \(on this machine, for every project; a level you set yourself stays\)$/);
  // deps without lean (every caller before Stage 6): no change
  assert.ok(!kinds(adoptPlan(root, { deps: adoptDeps(root, core), answers: { 'stale-closed': 'keep' } })).includes('lean'));
  // lean off in the turbo config
  write(root, '.planning/turbo/config.json', JSON.stringify({ lean: { enabled: false } }));
  commitAll(root);
  assert.ok(!kinds(adoptPlan(root, { deps, answers: { 'stale-closed': 'keep' } })).includes('lean'));
  // already lean
  write(root, '.planning/turbo/config.json', JSON.stringify({}));
  commitAll(root);
  leanApply({ root, core, commit: false });
  commitAll(root);
  assert.ok(!kinds(adoptPlan(root, { deps, answers: { 'stale-closed': 'keep' } })).includes('lean'));
  // the Russian text
  const ru = adoptProject({ config: { lang: 'ru' } });
  const r = adoptPlan(ru.root, { deps: adoptDeps(ru.root, ru.core, { lean: { changes: () => leanChanges({ cfg: createGsdConfig({ root: ru.root, core: ru.core }) }), apply: () => ({}) } }), answers: { 'stale-closed': 'keep' } });
  assert.match(r.changes.find((x) => x.kind === 'lean').text, /^облегчённый режим: 10 настроек GSD для быстрой фазы/);
});
