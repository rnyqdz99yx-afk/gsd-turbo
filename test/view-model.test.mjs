import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CHANNELS } from '../lib/answers.mjs';
import { BACKGROUND_MS, BUILD_STEPS, LEAD_TEXT, NO_FIELD, PANE_ID, STEPS, TEXT, TONES, WORDS, runSummary, afterAnswer, commitSummary, currentAction, phaseSteps, whatNext, ancestorDirs, answerArgv, answerToast, bandLine, bandStyle, clean, clockText, cut, errorWords, notSentToast, turboDir, viewArgv, diffViews, firstLine, isWindowsPath, joinPath, keepDraft, nodeCandidates, openField, paneLines, parseView, refreshMs, render, shouldAutoOpen, spanText, textWidth, toastsFor, turboRunPath, verdict, briefArgv, withBrief } from '../mod/hooks/view-model.mjs';

const AT = '2026-01-01T11:00:00.000Z';
const agent = (over) => ({ agentId: 'a1', type: 'gsd-executor', description: '', plan: '32-07', task: '2', model: 'opus', worktreeBranch: null, state: 'running', action: { tool: 'Edit', detail: 'lib/x.mjs' }, startedAt: '2026-01-01T10:54:00.000Z', lastAt: '2026-01-01T10:59:50.000Z', elapsedMs: 360000, tokens: 166000, sessionId: 's', transcript: 't', ...over });
// The S0 contract's example (docs/plans/2026-10-10-stage-3-s0-transcripts.md) plus the keys S3 and later add: lane
// push, plans and ci, commit times, ui.
function view(over = {}, lane = {}) {
  return {
    v: 1,
    at: AT,
    supervisor: { running: true, pid: 4242, finished: false, halted: false, failingSince: null, updatedAt: '2026-01-01T10:59:40.000Z' },
    range: { from: '32', to: '34' },
    lanes: [{
      phase: '32', step: 'execute', done: [], notes: {}, status: 'running', reason: '', sessionId: '1a2b3c4d', mode: 'full', launchedAt: '2026-01-01T09:48:00.000Z', elapsedMs: 72 * 60000, transcript: null, lastAt: '2026-01-01T10:59:40.000Z', quiet: false,
      agents: [
        agent(),
        agent({ agentId: 'a2', plan: '32-08', task: null, action: { tool: 'Bash', detail: 'node --test test/view-model.test.mjs' }, elapsedMs: 120000, tokens: 41000 }),
        agent({ agentId: 'a3', type: 'gsd-verifier', plan: null, task: null, state: 'quiet', lastAt: '2026-01-01T10:44:00.000Z', tokens: null }),
        agent({ agentId: 'a4', plan: '32-06', task: null, state: 'completed', elapsedMs: 45000, tokens: 950 }),
      ],
      push: { outcome: 'pushed', sha: 'a1b2c3d', at: AT, ci: 'green' },
      plans: { done: 5, total: 9 },
      ci: { fixes: 0, rounds: 2 },
      ...lane,
    }],
    questions: [{ id: 'q1', phase: '32', plan: '32-09', task: '3', kind: 'decision', header: 'Deploy', question: 'Deploy after green CI?', options: [{ label: 'Yes, by the gate' }, { label: 'Stop' }], allowOther: true, state: 'open', rev: 1 }],
    commits: [{ sha: 'a1b2c3d', at: '2026-01-01T10:48:00.000Z', subject: 'fix: lane record keeps the reason' }, { sha: 'd4e5f6a', at: '2026-01-01T08:00:00.000Z', subject: 'test: quiet agents' }],
    ui: { lang: 'en', refreshSeconds: 3 },
    ...over,
  };
}
const RU = { ui: { lang: 'ru', refreshSeconds: 3 } };
// a run with nothing to report: no question, no silent helper
const calm = (over = {}, lane = {}) => view({ questions: [], ...over }, { agents: [agent()], ...lane });
// what `turbo-run stop` (and attend) leave: the lane kept, the pid gone, the lane record still `running`
const STOPPED_SUP = { running: false, pid: null, finished: false, halted: false, failingSince: null };
// Every node of a pane tree, depth first; the first Text node whose text starts with a prefix.
const nodes = (n) => (typeof n === 'string' ? [] : [n, ...(n.children ?? []).flatMap(nodes)]);
const textNode = (tree, prefix) => nodes(tree).find((n) => n.type === 'Text' && spanText(n).startsWith(prefix));
const controls = (tree) => nodes(tree).filter((n) => n.type === 'Button' || n.type === 'Input');
const lines = (v, opts) => paneLines(render(v, opts));
// the first helper row (the sign of life comes before the helpers)
const helperRow = (v, opts) => lines(v, opts).find((l) => /^ {2}\S/.test(l) && !/last activity|последнее действие|^ {2}(?:Now|Сейчас): /.test(l));

test('render draws the run in plain words, in sections a blank line apart: verdict line with progress, what it does now, sign of life, helpers, questions as cards, what comes next, the phase steps, latest changes by kind, supervisor', () => {
  assert.deepEqual(lines(view()), [
    'Phase 32 — running plans · 5 of 9 plans done · 1h 12m · needs your answer (1)',
    '  Now: writing code for 2 plans at once',
    '  last activity 10s ago',
    '  Executor · plan 32-07, task 2 · editing lib/x.mjs · 6m',
    '  Executor · plan 32-08 · running tests · 2m',
    '  ⚠️ Verifier silent for 16m',
    '  1 more helper finished',
    '',
    'Needs your answer (1):',
    '│ you can answer ahead — the phase is not waiting',
    '│ Deploy after green CI? (plan 32-09, task 3)',
    '│   [1. Yes, by the gate]  [2. Stop]',
    '│   [Your own answer…]',
    '',
    'What comes next:',
    '  quality checks → fixes → final check → acceptance → wrap-up → next phase',
    '  You can answer the question above ahead',
    '',
    'Phase steps:',
    '  ✓ freshness check',
    '  ✓ discussion',
    '  ✓ planning prep',
    '  ✓ planning',
    '  ▶ running plans — now',
    '  · quality checks',
    '  · fixes',
    '  · final check',
    '  · acceptance',
    '  · wrap-up',
    '',
    'Latest changes in this folder (not in the lanes): 1 fix, 1 test change · latest 12m ago',
    '',
    'Supervisor running · phases 32–34',
  ]);
});

test('render in Russian is Russian throughout, no English but paths and commands; commit subjects are counted, not drawn', () => {
  const ru = view({ ...RU, questions: [{ ...view().questions[0], question: 'Деплой фазы 32 после зелёного CI?', options: [{ label: 'Да, по гейту' }, { label: 'Стоп' }] }], commits: [{ sha: 'a1b2c3d', at: '2026-01-01T10:59:30.000Z', subject: 'fix: the stop reason is kept' }, { sha: 'b2c3d4e', at: '2025-12-29T09:00:00.000Z', subject: 'test(32): WR-15 empty export' }] });
  assert.deepEqual(lines(ru), [
    'Фаза 32 — выполняются планы · 5 из 9 планов готово · 1 ч 12 мин · нужен ваш ответ (1)',
    '  Сейчас: пишет код по 2 планам сразу',
    '  последнее действие 10 с назад',
    '  Исполнитель · план 32-07, задача 2 · правит lib/x.mjs · 6 мин',
    '  Исполнитель · план 32-08 · запустил тесты · 2 мин',
    '  ⚠️ Проверяющий молчит 16 мин',
    '  ещё 1 помощник закончил',
    '',
    'Нужен ваш ответ (1):',
    '│ можно ответить заранее — фаза не стоит',
    '│ Деплой фазы 32 после зелёного CI? (план 32-09, задача 3)',
    '│   [1. Да, по гейту]  [2. Стоп]',
    '│   [Свой ответ…]',
    '',
    'Что дальше:',
    '  проверки качества → исправления → финальная проверка → приёмка → завершение → следующая фаза',
    '  На вопрос выше можно ответить заранее',
    '',
    'Шаги фазы:',
    '  ✓ проверка актуальности',
    '  ✓ обсуждение',
    '  ✓ подготовка к планированию',
    '  ✓ планирование',
    '  ▶ выполняются планы — сейчас',
    '  · проверки качества',
    '  · исправления',
    '  · финальная проверка',
    '  · приёмка',
    '  · завершение',
    '',
    'Последние изменения в этой папке (не в полосах): 1 исправление, 1 правка тестов · последнее только что',
    '',
    'Супервизор работает · фазы 32–34',
  ]);
  // the only Latin left: the file path and CI in the owner's own question
  assert.doesNotMatch(lines(ru).join('\n').replace('lib/x.mjs', '').replace('CI?', ''), /[A-Za-z]/);
  assert.doesNotMatch(bandLine(ru).replace(/^turbo/, '').replace('CI', ''), /[A-Za-z]/);
  assert.equal(lines(view(RU, { agents: [agent(), agent({ state: 'completed' }), agent({ state: 'completed' })] }))[4], '  ещё 2 помощника закончили');
  assert.equal(lines(view(RU, { agents: [agent({ state: 'completed' }), agent({ state: 'failed' })] }))[3], '  2 помощника закончили', 'no "ещё" without a helper at work');
});

test('the pane is coloured by state with real element props: verdict, sign of life, silent helper, headings, the question cards and the recommended option', () => {
  const tree = render(view({ questions: [{ ...view().questions[0], options: [{ label: 'Yes, by the gate', recommended: true }, { label: 'Stop' }] }] }));
  const head = textNode(tree, 'Phase 32');
  assert.deepEqual(head.props, { wrap: 'wrap' }, 'the verdict line wraps rather than lose its verdict');
  assert.deepEqual(head.children[0], { type: 'Text', props: { bold: true }, children: ['Phase 32'] }, 'the phase in bold');
  assert.deepEqual(head.children.at(-1), { type: 'Text', props: { color: 'warning', bold: true }, children: ['needs your answer (1)'] }, 'the verdict in its colour');
  assert.deepEqual(head.children[2], { type: 'Text', props: { dimColor: true }, children: [' · 5 of 9 plans done · 1h 12m'] }, 'progress and time dim');
  assert.equal(textNode(tree, 'last activity').props.dimColor, true);
  assert.equal(textNode(tree, '⚠️ Verifier').props.color, 'warning');
  assert.equal(textNode(tree, '1 more helper').props.dimColor, true);
  const running = textNode(tree, 'Executor · plan 32-07');
  assert.deepEqual(running.children.filter((c) => c.props?.dimColor).map(spanText), [' · plan 32-07, task 2', ' · 6m'], 'plan ids and times dim');
  assert.deepEqual(textNode(tree, 'Needs your answer').props, { color: 'warning', bold: true });
  assert.deepEqual(textNode(tree, 'Latest changes').children[0].props, { bold: true });
  assert.equal(textNode(tree, 'Latest changes').children.at(-1).props.dimColor, true, 'the age of the last commit dim');
  const card = nodes(tree).find((n) => n.props?.borderStyle);
  assert.deepEqual(card.props, { flexDirection: 'column', borderStyle: 'round', borderColor: 'warning', paddingX: 1 }, 'each question its own bordered card');
  assert.equal(textNode(card, 'you can answer ahead').props.dimColor, true);
  const ask = textNode(card, 'Deploy after green CI?');
  assert.deepEqual([ask.props.bold, ask.children[1].props], [true, { dimColor: true }], 'the question bold, where it comes from dim');
  const [optionsRow, otherRow] = card.children.slice(-2);
  assert.deepEqual(optionsRow.props, { flexDirection: 'row', columnGap: 2, flexWrap: 'wrap', paddingLeft: 2 }, 'option buttons on their own indented row');
  assert.deepEqual([otherRow.props, otherRow.children.map((c) => c.props.key)], [{ flexDirection: 'row', paddingLeft: 2 }, ['q:32:q1:1:other']], 'Other… on a row of its own');
  assert.deepEqual(controls(tree).map((c) => [c.props.label, c.props.variant]), [['1. Yes, by the gate ★', 'primary'], ['2. Stop', undefined], ['Your own answer…', undefined]]);
  assert.equal(textNode(tree, 'Supervisor running').props.dimColor, true);
  assert.deepEqual(TONES, { ok: { color: 'success' }, warn: { color: 'warning' }, bad: { color: 'error' }, dim: { dimColor: true }, plain: {} }, 'theme keys: the colours follow the theme');
});

test('the question the phase waits at comes first, in a red card that says so; the others can be answered ahead', () => {
  const ahead = view().questions[0];
  const held = { ...ahead, id: 'q2', plan: '32-10', task: '1', question: 'Does the export page look right?', stopped: true };
  const tree = render(view({ questions: [ahead, held] }, { status: 'needs-owner', reason: 'owner question 32-10-t1' }));
  const cards = nodes(tree).filter((n) => n.props?.borderStyle);
  assert.deepEqual(cards.map((c) => [spanText(c.children[0]), c.props.borderColor]), [['The phase waits for this answer', 'error'], ['you can answer ahead', 'warning']], 'a stopped phase: "not waiting" would be untrue');
  assert.deepEqual(textNode(cards[0], 'The phase waits').props, { color: 'error', bold: true });
  assert.equal(spanText(cards[0].children[1]), 'Does the export page look right? (plan 32-10, task 1)');
  assert.equal(spanText(render(view(RU, {}), {}).children[1].children[1].children[0]), 'можно ответить заранее — фаза не стоит');
});

test('one verdict, first match, that says whether the owner has to step in: the supervisor first, then the phase, CI, questions, silence', () => {
  const offset = { ui: { lang: 'en', refreshSeconds: 3, utcOffsetMinutes: 420 } };
  const cases = [
    [calm(), 'fine', 'success', 'all fine'],
    [view(), 'answer', 'warning', 'needs your answer (1)'],
    [calm({}, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, ci: { fixes: 1, rounds: 2 } }), 'ciFixing', 'warning', 'CI red — the phase fixes it itself (attempt 1 of 2), nothing needed from you'],
    [calm({}, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, ci: { fixes: 0, rounds: 2 } }), 'ciFixing', 'warning', 'CI red — the phase fixes it itself (attempt 1 of 2), nothing needed from you'],
    // the last attempt or beyond (review n1): never "nothing needed from you"
    [calm({}, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, ci: { fixes: 2, rounds: 2 } }), 'ciFixing', 'warning', "CI red — the phase's last attempt; if it fails, it will ask you"],
    [calm({}, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, ci: { fixes: 3, rounds: 2 } }), 'ciFixing', 'warning', "CI red — the phase's last attempt; if it fails, it will ask you"],
    // nothing to answer (review n7): a decision, not an answer
    [calm({}, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, ci: { fixes: 0, rounds: 0 } }), 'ciRed', 'error', 'CI red — needs your decision'],
    [calm({}, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, ci: undefined }), 'ciRed', 'error', 'CI red — needs your decision'],
    [view({}, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, ci: { fixes: 0, rounds: 0 } }), 'ciRed', 'error', 'CI red — needs your answer'],
    // a lane the supervisor holds until full mode is back (holdDowngradedLane, review n8)
    [calm({}, { status: 'paused-context', held: 'fullMode' }), 'fullMode', 'error', 'waits for you: its final checks need full mode'],
    [view({}, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' } }), 'answer', 'warning', 'needs your answer (1)'],
    [view({}, { status: 'needs-owner', reason: 'owner question 32-09-t3' }), 'needsOwner', 'error', 'stopped — waits for your answer'],
    [calm({}, { status: 'needs-owner', reason: 'a live check' }), 'needsOwner', 'error', 'stopped — waits for your decision'],
    [view({}, { status: 'failed' }), 'failed', 'error', 'stopped by a failure'],
    [view({ supervisor: { running: false, halted: true } }), 'halted', 'error', 'supervisor stopped'],
    [calm({ ...offset, supervisor: { ...view().supervisor, failingSince: '2026-01-01T01:10:00.000Z' } }), 'failing', 'error', 'supervisor failing since 08:10'],
    [calm({}, { quiet: true, lastAt: '2026-01-01T10:40:00.000Z' }), 'quiet', 'warning', 'silent for 20m — turbo is waking the session'],
    // liveness: a silent lane says what the supervisor did about it, never a bare guess that it hangs
    [calm({}, { quiet: true, lastAt: '2026-01-01T10:40:00.000Z', wake: { count: 1, how: 'woke', told: false } }), 'quiet', 'warning', 'silent for 20m — woke the session, waking it again'],
    [calm({}, { quiet: true, lastAt: '2026-01-01T10:40:00.000Z', wake: { count: 1, how: 'restarted', told: false } }), 'quiet', 'warning', 'silent for 20m — restarted the session, waking it again'],
    [calm({}, { quiet: true, lastAt: '2026-01-01T10:40:00.000Z', wake: { count: 1, how: 'tried', told: false } }), 'quiet', 'warning', 'silent for 20m — could not wake the session, waking it again'],
    [calm({}, { quiet: true, lastAt: '2026-01-01T10:40:00.000Z', wake: { count: 2, how: 'woke', told: true } }), 'quiet', 'warning', 'silent for 20m — waking the session did not help: needs you'],
    // a long command in flight is busy: all fine, no warning colour
    [calm({}, { lastAt: '2026-01-01T10:40:00.000Z', busy: { since: '2026-01-01T10:40:00.000Z' } }), 'fine', 'success', 'all fine'],
    [calm({}, { agents: [agent(), agent({ agentId: 'a3', type: 'gsd-verifier', state: 'quiet', lastAt: '2026-01-01T10:44:00.000Z' })] }), 'quietHelper', 'warning', 'running, but ⚠️ Verifier silent for 16m'],
    [calm({}, { agents: [agent({ state: 'quiet', lastAt: '2026-01-01T10:50:00.000Z' }), agent({ agentId: 'a3', type: 'gsd-verifier', state: 'quiet', lastAt: '2026-01-01T10:44:00.000Z' })] }), 'quietHelper', 'warning', 'running, but ⚠️ Verifier silent for 16m (and 1 more)'],
    [calm({}, { status: 'done', step: null }), 'done', 'success', 'done'],
    [calm({}, { status: 'paused-context' }), 'paused', 'warning', 'paused: needs a fresh context'],
    [calm({ supervisor: { running: false, finished: true }, lanes: [] }), 'finished', 'success', 'all phases done'],
    [calm({ supervisor: STOPPED_SUP }), 'supStopped', 'warning', 'supervisor not running'],
    [calm({ supervisor: STOPPED_SUP }, { quiet: true, lastAt: '2026-01-01T07:00:00.000Z' }), 'supStopped', 'warning', 'supervisor not running'],
    [calm({ supervisor: null, lanes: [] }), 'never', undefined, 'supervisor never started'],
  ];
  for (const [v, kind, color, words] of cases) {
    const got = verdict(v);
    assert.deepEqual([got.kind, got.text], [kind, words], kind);
    const line = render(v).children[0].children[0];
    // a running phase ends its line with the verdict; one that is not running starts with it (`Phase 32 done`)
    const said = line.children.find((c) => typeof c !== 'string' && spanText(c).endsWith(words));
    assert.equal(said?.props.color, color, kind);
    assert.equal(said.props.bold, true, kind);
    assert.equal(bandStyle(v).color, color, `${kind}: the band takes the verdict's colour`);
  }
  // a red CI the verdict does not speak of is said under it: amber while the phase fixes it, red when it needs the owner
  // review r1 M5: a red CI the phase fixes itself is said once, by Now; no second line under it
  const fixingUnder = render(view({}, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, ci: { fixes: 1, rounds: 2 } }));
  assert.equal(paneLines(fixingUnder)[1], '  Now: fixing the red CI — attempt 1 of 2');
  assert.equal(paneLines(fixingUnder).filter((l) => /CI red|red CI/.test(l)).length, 1, 'said once, by Now');
  // no supervisor: nobody claims the phase fixes it (review r1 M6): Now tells what it does, the red CI needs the owner
  const unsupervised = paneLines(render(view({ supervisor: null }, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, ci: { fixes: 1, rounds: 2 } })));
  assert.equal(unsupervised[1], '  Now: writing code for 2 plans at once');
  assert.ok(!unsupervised.some((l) => l.includes('fixes it itself') || l.includes('fixing the red CI')), unsupervised.join('\n'));
  assert.equal(textNode(render(view({}, { status: 'needs-owner', push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' } })), 'CI red').props.color, 'error');
  assert.equal(paneLines(render(calm({}, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, ci: { fixes: 1, rounds: 2 } }))).filter((l) => l.includes('CI red')).length, 1, 'said once: the verdict says it');
  assert.equal(verdict(view(RU, { status: 'needs-owner' })).text, 'остановилась — ждёт вашего ответа');
  assert.equal(verdict(calm(RU, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, ci: { fixes: 2, rounds: 2 } })).text, 'CI красный — последняя попытка фазы; если не выйдет, она спросит вас');
  assert.equal(verdict(calm(RU, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, ci: { fixes: 1, rounds: 2 } })).text, 'CI красный — фаза чинит сама (попытка 1 из 2), от вас ничего не нужно');
  assert.equal(verdict(calm(RU, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, ci: { fixes: 0, rounds: 0 } })).text, 'CI красный — нужно ваше решение');
  // a finished phase with a red CI and nothing to answer
  assert.equal(lines(calm(RU, { status: 'done', step: null, push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' } }))[0], 'Фаза 32 готова · 5 из 9 планов готово · заняла 1 ч 11 мин · CI красный — нужно ваше решение');
  const held = calm(RU, { status: 'paused-context', held: 'fullMode' });
  assert.equal(lines(held)[0], 'Фаза 32 ждёт вас: для финальных проверок нужен полный режим · шаг: выполнение планов · 5 из 9 планов готово · 1 ч 11 мин');
  assert.equal(bandLine(held), 'turbo · фаза 32 ждёт вас: для финальных проверок нужен полный режим · CI ✓');
  assert.equal(textNode(render(held), 'Фаза 32').children[0].props.color, 'error');
  assert.equal(verdict(calm(RU, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, status: 'needs-owner' })).text, 'остановилась — ждёт вашего решения', 'stopped on red CI: the phase waits, red');
  assert.equal(verdict(calm({ ...RU, supervisor: STOPPED_SUP, attended: ['32'] })).text, 'фаза 32 идёт у вас в этой сессии');
  // the owner's sitting with nothing else running (checkout mode: attend stopped the supervisor): neutral, its lane line says it
  assert.deepEqual(['kind', 'tone', 'text'].map((k) => verdict(calm({ supervisor: STOPPED_SUP, attended: ['32'] }))[k]), ['attended', 'plain', 'phase 32 is running in your session']);
  assert.deepEqual(lines(calm({ supervisor: { running: false, finished: true }, lanes: [] }, {})).slice(0, 1), ['Run — all phases done']);
  assert.deepEqual(lines(calm({ ...RU, supervisor: null, lanes: [], commits: [] })), ['Прогон — супервизор не запускался']);
  assert.deepEqual(bandStyle(view(), { error: 'x' }), { color: 'error' });
});

test('a supervisor that does not run never leaves a phase "running": the step as a fact, the time frozen, nobody called stuck (review M1, M2)', () => {
  // turbo-run stop: the lane stays in supervisor.json with its record `running`; 5 h later it is not "running" nor "stuck"
  const stopped = (at, elapsedMs, over = {}, lane = {}) => calm({ ...RU, at, supervisor: STOPPED_SUP, ...over }, { quiet: true, lastAt: '2026-01-01T10:59:40.000Z', elapsedMs, agents: [agent({ state: 'quiet' })], ...lane });
  const later = lines(stopped('2026-01-01T15:00:00.000Z', 5 * 3600000));
  assert.deepEqual(later.slice(0, 3), [
    'Фаза 32 остановлена на шаге: выполнение планов · 5 из 9 планов готово · 1 ч 11 мин · супервизор не работает',
    '  последнее действие 4 ч 0 мин назад',
    '  Исполнитель · план 32-07, задача 2 · тишина 4 ч 0 мин',
  ]);
  assert.equal(lines(stopped('2026-01-02T15:00:00.000Z', 29 * 3600000))[0], later[0], 'the time does not keep growing');
  assert.doesNotMatch(later.join('\n'), /идёт|завис|тишина 4 ч 0 мин —/);
  assert.equal(bandLine(stopped('2026-01-01T15:00:00.000Z', 5 * 3600000)), 'turbo · фаза 32 остановлена · супервизор не работает · CI ✓');
  // halted after an inferred failure: the same, red
  const halted = stopped(AT, 72 * 60000, { supervisor: { ...STOPPED_SUP, halted: true } });
  assert.equal(lines(halted)[0], 'Фаза 32 остановлена на шаге: выполнение планов · 5 из 9 планов готово · 1 ч 11 мин · супервизор остановился');
  assert.equal(bandStyle(halted).color, 'error');
  // a lane paused for its context outlives a supervisor that went down: never green "restarting"
  const paused = stopped(AT, 72 * 60000, {}, { status: 'paused-context', quiet: false });
  assert.equal(lines(paused)[0], 'Фаза 32 на паузе: нужен новый контекст · шаг: выполнение планов · 5 из 9 планов готово · 1 ч 11 мин · супервизор не работает');
  assert.equal(bandLine(paused), 'turbo · фаза 32 на паузе: нужен новый контекст · супервизор не работает · CI ✓');
  assert.equal(bandStyle(paused).color, 'warning');
  const pausedHalted = stopped(AT, 72 * 60000, { supervisor: { ...STOPPED_SUP, halted: true } }, { status: 'paused-context', quiet: false });
  assert.match(lines(pausedHalted)[0], /на паузе: нужен новый контекст .* супервизор остановился$/);
  const pauseLine = textNode(render(pausedHalted), 'Фаза 32');
  assert.deepEqual([pauseLine.children[0].props.color, pauseLine.children.at(-1).props.color], ['warning', 'error'], 'the pause amber, beside the red verdict');
});

test('a phase that is not running says what happened first, in its colour; where it was, dim; the reason under it in red', () => {
  const tree = render(view({ questions: [] }, { status: 'needs-owner', reason: 'checkpoint 32-09 Task 3', agents: [agent({ state: 'completed' })] }));
  assert.deepEqual(paneLines(tree).slice(0, 4), [
    'Phase 32 stopped — waits for your decision · step: plan execution · 5 of 9 plans done · 1h 11m',
    '  last activity 10s ago',
    '  Reason: checkpoint 32-09 Task 3',
    '  1 helper finished',
  ]);
  assert.equal(textNode(tree, 'Reason').props.color, 'error');
  const head = textNode(tree, 'Phase 32');
  assert.deepEqual(head.children.map((c) => [spanText(c), c.props]), [['Phase 32 stopped — waits for your decision', { color: 'error', bold: true }], [' · step: plan execution · 5 of 9 plans done · 1h 11m', { dimColor: true }]]);
  assert.equal(lines(view(RU, { status: 'needs-owner', reason: '' }))[0], 'Фаза 32 остановилась — ждёт вашего ответа · шаг: выполнение планов · 5 из 9 планов готово · 1 ч 11 мин');
  assert.equal(lines(view(RU, { status: 'paused-context', step: 'uat' }))[0], 'Фаза 32 на паузе: нужен новый контекст · шаг: приёмка · 5 из 9 планов готово · 1 ч 11 мин · нужен ваш ответ (1)');
  assert.equal(lines(view({ supervisor: { running: false, halted: true } }, { status: 'failed' }))[0], 'Phase 32 stopped by a failure · step: plan execution · 5 of 9 plans done · 1h 11m · supervisor stopped');
  assert.equal(lines(view(RU, { step: null, status: 'done' }))[0], 'Фаза 32 готова · 5 из 9 планов готово · заняла 1 ч 11 мин · нужен ваш ответ (1)');
  assert.equal(lines(view(RU, { plans: null }))[0], 'Фаза 32 — выполняются планы · 1 ч 12 мин · нужен ваш ответ (1)', 'no plans yet: no count');
});

test("a phase stopped for a question: the reason loses /turbo-phase's `owner question <plan>-t<task>` and keeps what follows; other reasons stay whole", () => {
  const stopped = (reason) => view({}, { status: 'needs-owner', reason, agents: [] });
  assert.deepEqual(lines(stopped('owner question 32-09-t3')).slice(1, 3), ['  last activity 20s ago', '']);
  assert.deepEqual(toastsFor(view(), stopped('owner question 32-09-t3')), ['Phase 32 stopped — needs your answer']);
  assert.deepEqual(lines(stopped('owner question ask-3')).slice(1, 3), ['  last activity 20s ago', ''], 'a lane question (v0.3.3)');
  assert.deepEqual(toastsFor(view(), stopped('owner question ask-3')), ['Phase 32 stopped — needs your answer']);
  const locked = 'owner question 32-09-t3: app.exe holds release/app.exe; quit the app';
  assert.equal(lines(stopped(locked))[2], '  Reason: app.exe holds release/app.exe; quit the app');
  assert.deepEqual(toastsFor(view(RU), view(RU, { status: 'needs-owner', reason: locked })), ['Фаза 32 остановилась — нужен ваш ответ: app.exe holds release/app.exe; quit the app']);
  for (const reason of ['tests fail after 3 fix rounds', 'owner question is unclear', 'owner questions everywhere']) assert.equal(lines(stopped(reason))[2], `  Reason: ${reason}`, reason);
});

test('every /turbo-phase step and the usual helper types are named in words in both languages; an unknown one shows as written', () => {
  const steps = ['freshness', 'discuss', 'prologue', 'plan', 'gates-off', 'execute', 'restore', 'fanout', 'fix', 'final-gate', 'uat', 'close', 'integrate', 'ci'];
  for (const lang of ['en', 'ru']) {
    assert.deepEqual(Object.keys(WORDS[lang].step), steps, lang);
    for (const s of steps) assert.ok(bandLine(view({ ui: { lang } }, { step: s })).includes(`: ${WORDS[lang].step[s]} 5/9`), `${lang} ${s}`);
  }
  assert.equal(WORDS.ru.step.fanout, 'проверки качества');
  assert.equal(WORDS.ru.step.uat, 'приёмка');
  assert.equal(lines(view(RU, { step: 'gates-off' }))[0].split(' · ')[0], 'Фаза 32 — подготовка к выполнению');
  assert.equal(lines(view({}, { step: 'odd-step' }))[0].split(' · ')[0], 'Phase 32 — odd-step');
  assert.equal(lines(view(RU, { step: null }))[0], 'Фаза 32 — все шаги пройдены · 5 из 9 планов готово · 1 ч 12 мин · нужен ваш ответ (1)');
  const types = { 'gsd-executor': 'Исполнитель', 'gsd-verifier': 'Проверяющий', 'gsd-code-reviewer': 'Ревьюер', 'gsd-planner': 'Планировщик', 'gsd-plan-checker': 'Контролёр плана', 'gsd-security-auditor': 'Аудитор безопасности', 'gsd-nyquist-auditor': 'Аудитор тестов', 'turbo-uat': 'Приёмщик', 'general-purpose': 'Помощник', 'my-agent': 'my-agent' };
  for (const [type, word] of Object.entries(types)) assert.equal(helperRow(view(RU, { agents: [agent({ type, plan: null })] })), `  ${word} · правит lib/x.mjs · 6 мин`, type);
  assert.equal(helperRow(view({}, { agents: [agent({ type: null, plan: null })] })), '  Helper · editing lib/x.mjs · 6m');
  assert.deepEqual(Object.keys(WORDS.en.agent), Object.keys(WORDS.ru.agent));
});

test("a helper's last tool call reads as what it does: editing, writing, reading, searching, running tests, committing, a command, a helper, a skill", () => {
  const doing = (action, lang = 'ru') => helperRow(view({ ui: { lang } }, { agents: [agent({ plan: null, action })] })).replace(/^ {2}\S+ · /, '').replace(/ · \S+( \S+)?$/, '');
  const cases = [
    [{ tool: 'Edit', detail: 'lib/export.mjs' }, 'правит lib/export.mjs', 'editing lib/export.mjs'],
    [{ tool: 'MultiEdit', detail: 'a.mjs' }, 'правит a.mjs', 'editing a.mjs'],
    [{ tool: 'Write', detail: 'test/new.test.mjs' }, 'создаёт test/new.test.mjs', 'writing test/new.test.mjs'],
    [{ tool: 'Read', detail: 'README.md' }, 'читает README.md', 'reading README.md'],
    [{ tool: 'Grep', detail: 'function\\s+x' }, 'ищет в коде', 'searching the code'],
    [{ tool: 'Glob', detail: '**/*.mjs' }, 'ищет файлы', 'looking for files'],
    [{ tool: 'Bash', detail: 'node --test test/export.test.mjs' }, 'запустил тесты', 'running tests'],
    [{ tool: 'Bash', detail: 'cd backend && npm test' }, 'запустил тесты', 'running tests'],
    [{ tool: 'Bash', detail: 'npx vitest run src' }, 'запустил тесты', 'running tests'],
    [{ tool: 'Bash', detail: 'turbo-run test-changed' }, 'запустил тесты', 'running tests'],
    [{ tool: 'Bash', detail: 'git commit -m "feat: x"' }, 'делает коммит', 'committing'],
    [{ tool: 'Bash', detail: 'git status' }, 'выполняет команду: git status', 'running a command: git status'],
    [{ tool: 'Agent', detail: 'Execute plan 32-07' }, 'запустил помощника', 'started a helper'],
    [{ tool: 'Skill', detail: 'gsd-execute-phase' }, 'запустил навык', 'using a skill'],
    [{ tool: 'WebSearch', detail: 'x' }, 'ищет в интернете', 'searching the web'],
    [{ tool: 'TodoWrite', detail: '' }, 'обновляет список дел', 'updating its to-do list'],
    [{ tool: 'mcp__playwright__browser_click', detail: '' }, 'работает в браузере', 'using the browser'],
    [{ tool: 'Frobnicate', detail: 'x' }, 'Frobnicate x', 'Frobnicate x'],
    [null, 'работает', 'working'],
  ];
  for (const [action, ru, en] of cases) assert.deepEqual([doing(action), doing(action, 'en')], [ru, en], JSON.stringify(action));
  const long = doing({ tool: 'Bash', detail: `echo ${'x'.repeat(200)}` });
  assert.ok(textWidth(long) <= 'выполняет команду: '.length + 50, long);
});

test('the pane width cuts what a helper does, never its time (review nit: a 131-cell row lost its duration)', () => {
  const v = view(RU, { agents: [agent({ action: { tool: 'Bash', detail: `docker compose -f deploy/compose.prod.yml run --rm migrate ${'x'.repeat(80)}` } })] });
  const row = helperRow(v, { columns: 80 });
  assert.ok(row.endsWith(' · 6 мин'), row);
  assert.ok(textWidth(row) <= 80, `${textWidth(row)}: ${row}`);
  assert.match(row, /^ {2}Исполнитель · план 32-07, задача 2 · выполняет команду: docker comp\S*… · 6 мин$/);
  assert.ok(textWidth(helperRow(v)) > 80, 'no width known: cut only to the usual 50');
});

test('question cards: the press carries the phase, the id, the rev drawn and the 1-based option; keys stay unique per question', () => {
  const tree = render(view());
  const [one, two, other] = controls(tree);
  assert.deepEqual(one, { type: 'Button', props: { key: 'q:32:q1:1:1', label: '1. Yes, by the gate' }, press: { question: { id: 'q1', phase: '32', rev: 1 }, option: 1, label: 'Yes, by the gate' } });
  assert.deepEqual([two.props.key, two.press.option], ['q:32:q1:1:2', 2]);
  assert.deepEqual(other, { type: 'Button', props: { key: 'q:32:q1:1:other', label: 'Your own answer…' }, press: { question: { id: 'q1', phase: '32', rev: 1 }, other: true } });
  assert.equal(controls(render(view({ questions: [{ ...view().questions[0], rev: 3 }] })))[0].press.question.rev, 3);
  const noOther = render(view({ questions: [{ id: 'q9', phase: '7', question: 'Plug in the device', options: [{ label: 'I will when asked' }], allowOther: false, state: 'open' }] }));
  assert.deepEqual(controls(noOther).map((c) => c.props.label), ['1. I will when asked']);
  assert.equal(controls(noOther)[0].press.question.rev, 1, 'a question without a rev is drawn as rev 1, where S1 starts');
  assert.ok(paneLines(noOther).includes('│ Plug in the device (phase 7)'), 'no plan: the phase says where it comes from');
  assert.ok(paneLines(noOther).includes('│ you can answer ahead'), 'phase 7 does not run: no claim about it');
});

test('a long option is cut on its button with … and its number, and listed in full above the buttons; descriptions, the recommended one and the context are shown too', () => {
  // two long options that share their first 50 characters stay told apart: the owner never clicks blind
  const same = 'Deploy to production after the green CI run and then ';
  const q = { id: 'q5', phase: '32', plan: '32-09', task: '3', question: 'Which?', context: 'The deploy reaches every user; Stop leaves the phase waiting.', options: [{ label: `${same}notify`, recommended: true }, { label: `${same}wait`, description: 'nothing ships until you say so' }], state: 'open' };
  const tree = render(view({ questions: [q] }));
  const card = paneLines(tree).filter((l) => l.startsWith('│'));
  assert.deepEqual(card, [
    '│ you can answer ahead — the phase is not waiting',
    '│ Which? (plan 32-09, task 3)',
    '│ The deploy reaches every user; Stop leaves the phase waiting.',
    `│   1. ${same}notify ★ recommended`,
    `│   2. ${same}wait — nothing ships until you say so`,
    '│   [1. Deploy to production after th… ★]  [2. Deploy to production after th…]',
    '│   [Your own answer…]',
  ]);
  for (const c of controls(tree).slice(0, 2)) assert.ok(textWidth(c.props.label) <= 3 + 30 + 2, c.props.label);
  assert.equal(textNode(tree, 'The deploy').props.dimColor, true);
  assert.equal(textNode(tree, '1. Deploy').children[1].props.color, 'success');
  // short options and no descriptions: the buttons say it all, no list
  assert.equal(paneLines(render(view())).filter((l) => /^│ {3}\d\./.test(l)).length, 0);
});

// #17: a sign-off card lists every row its Accept signs, each whole. Review of 2026-12-24: the end of any other card's
// context, what each choice does to the work kept so far, stood nowhere in the pane
test('a card shows its whole context, a sign-off card\'s and any other\'s: the card itself holds the limit', () => {
  const context = `To sign: 2. [only you can do it] ${'word '.repeat(100)}end of row two; 3. [a live check] the last row`;
  const q = { id: 'ask-1', phase: '32', question: 'Phase 32: please check these items yourself and accept them.', context, options: [{ label: 'Accept' }, { label: 'Not now' }], state: 'open' };
  const shownContext = (x) => spanText(textNode(render(view({ questions: [x] })), 'To sign'));
  assert.equal(shownContext({ ...q, sign: [2, 3] }), context);
  assert.equal(shownContext(q), context);
});

// review of 2026-12-24: a phase's own questions are numbered within the phase, so with two lanes both first ones are
// ask-1. By the id alone «Your own answer…» opened a field in both cards (the first drawn took the keyboard, so the words
// went to the other phase), their buttons had one key, and the second question raised no toast.
test('two phases that each ask ask-1: every control has its own key, one field opens, on the card it was pressed on, and the second question has its toast', () => {
  const ask = (phase) => ({ id: 'ask-1', phase, plan: null, task: null, kind: 'decision', header: '', question: `Phase ${phase}: which one?`, options: [{ label: 'Yes' }, { label: 'No' }], allowOther: true, state: 'open', rev: 1 });
  const one = view({ questions: [ask('34')] });
  const both = view({ questions: [ask('34'), ask('36')] });
  assert.deepEqual(toastsFor(one, both), ['New question (phase 36): “Phase 36: which one?”']);
  const keys = controls(render(both)).map((c) => c.props.key);
  assert.equal(new Set(keys).size, 6, keys.join(' '));
  const press = controls(render(both)).filter((c) => c.press?.other)[1].press;
  assert.equal(press.question.phase, '36');
  const field = { ...openField(NO_FIELD, press.question), draft: 'only for signed-in people' };
  const inputs = (f, v = both) => controls(render(v, { field: f })).filter((c) => c.type === 'Input');
  assert.deepEqual(inputs(field).map((c) => [c.input.question.phase, c.props.value]), [['36', 'only for signed-in people']]);
  // an answer to the other phase's ask-1 leaves the field, and what is typed in it, alone
  assert.deepEqual(afterAnswer(field, { id: 'ask-1', phase: '34', rev: 1 }, 0), field);
  assert.deepEqual(keepDraft(field, one), NO_FIELD, 'its own question left the view');
  assert.equal(keepDraft(field, both), field);
  // the question changed while the owner types: the field closes over the new text, the draft waits for them
  const moved = view({ questions: [ask('34'), { ...ask('36'), question: 'Phase 36: another one?', rev: 2 }] });
  assert.deepEqual(inputs(field, moved), []);
  const again = controls(render(moved, { field })).filter((c) => c.press?.other)[1].press.question;
  assert.deepEqual(inputs(openField(field, again), moved).map((c) => [c.input.question.rev, c.props.value]), [[2, 'only for signed-in people']]);
  // nor does a button pressed under the old text reach the new one: its key is gone with the revision
  const at = (v) => controls(render(v)).filter((c) => c.press?.question.phase === '36').map((c) => c.props.key);
  assert.equal(at(moved).some((k) => at(both).includes(k)), false);
});

// a live run's owner read «Причина: verification gaps_found after UAT: UAT rows still open: 3» and could tell neither what
// had happened nor whether they are needed
test('the reason of a failed build says first, in the owner\'s words, what it failed in; the technical text stays behind it', () => {
  const failed = (step, reason, over = {}) => calm(over, { status: 'failed', reason, agents: [], build: { step, round: 0, merged: 1, total: 4, skipped: [], over: 'failed' } });
  const why = (v) => lines(v).find((l) => /^ {2}(?:Reason|Причина): /.test(l));
  const text = 'verification gaps_found after UAT: UAT rows still open: 3 (pending).';
  assert.equal(why(failed('uat', text, RU)), `  Причина: проверка готовой работы не прошла — ${text}`);
  assert.equal(why(failed('uat', text)), `  Reason: the check of the finished work did not pass — ${text}`);
  for (const lang of ['en', 'ru']) for (const step of BUILD_STEPS) assert.ok(TEXT[lang].buildFailed[step], `${lang} ${step}`);
  // a stop somebody chose is no failure of the work, and a refused build has no step of its own
  assert.equal(why(failed('uat', 'phase 32 build stopped at step uat: the owner checks these items later', RU)), '  Причина: остановлена на шаге «приёмка» — phase 32 build stopped at step uat: the owner checks these items later');
  assert.equal(why(failed('build', 'build refused: doctor reports safe mode')), '  Reason: build refused: doctor reports safe mode');
  // a lane of the older path writes its reason in its own words
  assert.equal(why(calm(RU, { status: 'failed', reason: 'приложение занято' })), '  Причина: приложение занято');
  assert.match(toastsFor(calm(RU, { build: { step: 'uat' } }), failed('uat', text, RU)).join(), /остановилась из-за сбоя: проверка готовой работы не прошла — /);
});

test('the Other… field is drawn open, with what was typed, for the question it belongs to', () => {
  const typing = { inputFor: '32:q1:1', draft: 'go on', draftFor: '32:q1' };
  const field = controls(render(view(), { field: typing })).at(-1);
  assert.deepEqual(field, { type: 'Input', props: { key: 'q:32:q1:1:text', label: 'Your answer', placeholder: 'type and press Enter', value: 'go on', submitLabel: 'send', autoFocus: true }, input: { question: { id: 'q1', phase: '32', rev: 1 } } });
  assert.deepEqual(controls(render(view(RU), { field: typing })).at(-1).props.label, 'Ваш ответ');
  assert.equal(controls(render(view(), { field: { ...typing, inputFor: '32:q7:1' } })).at(-1).props.key, 'q:32:q1:1:other');
});

test('render before the first read, after a failed read (the last good view below the error), and without a supervisor; the mod\'s own errors in the view\'s language', () => {
  const bare = { v: 1, at: AT, supervisor: null, range: null, lanes: [], questions: [], commits: [] };
  assert.deepEqual(lines(bare), ['Run — supervisor never started']);
  assert.deepEqual(lines(null), ['reading the run…']);
  const failed = render(view(), { error: 'invalid turbo config /p/.planning/turbo/config.json: Unexpected end of JSON input' });
  assert.deepEqual(failed.children[0], { type: 'Text', props: { color: 'error', wrap: 'truncate-end' }, children: ['⚠️ Could not read the run: invalid turbo config /p/.planning/turbo/config.json: Unexpected end of JSON input'] });
  assert.equal(paneLines(failed)[1], 'Phase 32 — running plans · 5 of 9 plans done · 1h 12m · needs your answer (1)', 'the last good view stays below the error');
  assert.deepEqual(lines(null, { error: 'node: not found' }), ['⚠️ Could not read the run: node: not found']);
  assert.deepEqual(lines(view(RU), { error: 'node not found in PATH' })[0], '⚠️ Не удалось прочитать прогон: node не найден в PATH');
  assert.equal(bandLine(view(RU), { error: 'turbo-run not found at /h/turbo/bin/turbo-run.mjs' }), 'turbo · ⚠️ turbo-run не найден: /h/turbo/bin/turbo-run.mjs');
  assert.equal(errorWords(view(RU), 'no .planning/turbo/ in this directory or above it'), 'ни здесь, ни выше нет .planning/turbo/');
  assert.equal(errorWords(view(RU), 'cannot find turbo-run: neither CLAUDE_CONFIG_DIR nor a home directory is set'), 'turbo-run не найден: не задан ни CLAUDE_CONFIG_DIR, ни домашний каталог');
  assert.equal(errorWords(view(RU), 'spawn EACCES'), 'spawn EACCES', 'an unknown error stays as it came');
  assert.equal(errorWords(view(), 'node not found in PATH'), 'node not found in PATH');
  assert.equal(notSentToast(view(RU), 'node not found in PATH'), 'Ответ не отправлен: node не найден в PATH');
});

test('long and multi-code-point text is cut by grapheme clusters to a cell width with an ellipsis, never splitting an emoji (Review Focus 4)', () => {
  assert.equal(cut('a'.repeat(10), 5), 'aaaa…');
  assert.equal(cut('👍'.repeat(10), 3), '👍…', 'an emoji takes two cells');
  assert.equal(cut('line one\n  line two', 100), 'line one line two');
  const family = '👨‍👩‍👧';
  assert.equal(cut(family.repeat(5), 5), `${family}${family}…`, 'a ZWJ sequence is one cluster of two cells');
  assert.equal(cut('🇺🇸🇩🇪🇫🇷', 4), '🇺🇸…', 'a flag is never cut into regional indicators');
  assert.equal(cut('👍🏽👍🏽👍🏽', 4), '👍🏽…', 'a skin tone stays on its emoji');
  assert.equal(cut('日本語テキスト', 6), '日本…', 'East Asian wide characters take two cells');
  assert.equal(cut('日本', 4), '日本');
  assert.equal(cut('é'.repeat(6), 4), 'ééé…', 'a combining mark stays on its letter');
  const long = render(view({ questions: [{ id: 'q1', phase: '32', plan: '32-09', task: '3', question: 'Ж'.repeat(500), options: [{ label: 'x'.repeat(90) }], state: 'open' }], commits: [{ sha: 'a1b2c3d', subject: `fix: ${'😀'.repeat(200)}` }] }));
  assert.equal(Array.from(spanText(textNode(long, 'Ж'))).length, 300 + ' (plan 32-09, task 3)'.length, 'the question up to 300 characters (S1 QUESTION_MAX), wrapped by the pane');
  assert.equal(Array.from(paneLines(long).find((l) => l.startsWith('│   1. '))).length, '│   1. '.length + 80, 'an option label up to 80 (S1 LABEL_MAX) in the list');
  assert.ok(!paneLines(long).some((l) => l.includes('😀')), 'a commit subject is counted by its kind, never drawn');
});

test('textWidth counts terminal cells, so wide text and emoji are cut by what the terminal draws', () => {
  for (const [s, w] of [['ab', 2], ['Ж', 1], ['日本', 4], ['ＡＢ', 4], ['한', 2], ['👍', 2], ['👍🏽', 2], ['👨‍👩‍👧', 2], ['🇺🇸', 2], ['❤️', 2], ['⚠', 1], ['⚠️', 2], ['é', 1], ['…·▸—', 4]]) assert.equal(textWidth(s), w, s);
  const row = helperRow(view({}, { agents: [agent({ plan: null, action: { tool: 'Edit', detail: `日本語のファイル名がとても長いです${'👨‍👩‍👧'.repeat(30)}.mjs` } })] }));
  const detail = row.slice('  Executor · editing '.length, row.lastIndexOf(' · '));
  assert.ok(textWidth(detail) <= 60 && detail.endsWith('…'), detail);
  assert.ok(Array.from(row).every((ch) => ch.codePointAt(0) < 0xd800 || ch.codePointAt(0) > 0xdfff), 'no lone surrogate');
});

// Repository data as an attacker would write it (built at run time): OSC 52 (clipboard), ESC[2J (clear), colors, a C1
// CSI, a carriage return, NUL and bidi overrides and isolates.
const E = String.fromCharCode(27);
const EVIL = `${E}]52;c;SGVsbG8=${String.fromCharCode(7)}${E}[2J${E}[31mred${E}[0m‮evil⁦x⁩\r${String.fromCharCode(0x9b)}2J\u0000`;
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f‪-‮⁦-⁩]/;

test('clean drops terminal escape sequences, control characters and bidi overrides', () => {
  assert.equal(clean(EVIL), 'redevilx2J');
  assert.equal(clean(`a${E}[31mb${E}[0mc`), 'abc');
  assert.equal(clean(`${E}]52;c;SGVsbG8=${E}\\ok`), 'ok', 'OSC ended by ST');
  assert.equal(clean(`${E}]0;title`), '', 'an unterminated OSC is dropped to its end');
  assert.equal(clean('a‮b⁧c'), 'abc');
  assert.equal(clean('tab\tand\nnewline stay; Ж 👍 日本'), 'tab\tand\nnewline stay; Ж 👍 日本');
});

test('no drawn string carries an escape or a bidi override: every text, label and prop, the band, the toasts and the answer toasts (OSC 52 would rewrite the clipboard every read)', () => {
  const v = view({ range: { from: `32${EVIL}`, to: '34' }, attended: [`32${EVIL}`], supervisor: { ...view().supervisor, failingSince: `x${EVIL}` }, questions: [{ id: 'q1', phase: `32${EVIL}`, plan: `32-09${EVIL}`, task: `3${EVIL}`, header: `H${EVIL}`, question: `Deploy?${EVIL}`, context: `ctx${EVIL}`, stopped: true, options: [{ label: `Yes${EVIL}`, description: `d${EVIL}`, recommended: true }, { label: `${'L'.repeat(40)}${EVIL}` }], state: 'open' }], commits: [{ sha: `a1b2c3d${EVIL}`, at: `x${EVIL}`, subject: `fix: ${EVIL}` }, { sha: 'b', at: '2026-01-01T10:00:00.000Z', subject: `feat: ${EVIL}` }] }, { phase: `32${EVIL}`, step: `execute${EVIL}`, status: `needs-owner${EVIL}`, reason: `checkpoint${EVIL}`, push: { outcome: 'pushed', sha: `b2c3d4e${EVIL}`, ci: 'red' }, agents: [agent({ type: `gsd${EVIL}`, plan: `32-07${EVIL}`, task: `2${EVIL}`, action: { tool: `Bash${EVIL}`, detail: `rm${EVIL}` } }), agent({ agentId: 'a9', type: `v${EVIL}`, state: `odd${EVIL}` }), agent({ agentId: 'a8', state: 'quiet', type: `q${EVIL}` })] });
  const strings = (n) => (typeof n === 'string' ? [n] : [...Object.values(n.props ?? {}).filter((x) => typeof x === 'string'), ...(n.children ?? []).flatMap(strings)]);
  const drawn = [...strings(render(v)), ...strings(render(v, { columns: 60 })), ...strings(render({ ...v, attended: [] }))];
  const answers = [
    answerToast(v, { code: 0, stdout: `answered q1: x, pane, 2026-01-01T10:00:00Z · not committed: ${EVIL}`, sent: `s${EVIL}`, nowMs: 0 }),
    answerToast(v, { code: 1, stdout: `refused: ${EVIL}` }),
    answerToast(v, { code: 3, stdout: `already answered: x${EVIL}, telegram, 2026-01-01T10:00:00Z` }),
  ];
  // review m2: the exit-3 case reaches the parse, through the escapes, the lone CR and the NUL
  assert.match(answers[2], /^Already answered \(in Telegram, \d\d:\d\d\): “x/, answers[2]);
  for (const s of [...drawn, ...paneLines(render(v)), bandLine(v), bandLine({ ...v, attended: [] }), ...toastsFor(view({ questions: [] }, { status: 'running', push: null }), v), ...answers]) assert.ok(!UNSAFE.test(s), JSON.stringify(s));
  assert.ok(drawn.some((s) => s.includes('checkpointredevilx2J')));
});

test('bandLine is one line in words: each phase (running: step and plans done; otherwise what happened), the verdict, the questions waiting, CI; absent where turbo never ran (Review Focus 1)', () => {
  assert.equal(bandLine(view()), 'turbo · phase 32: running plans 5/9 · ❓ 1 question waits for you · CI ✓');
  assert.equal(bandLine(view(RU)), 'turbo · фаза 32: выполняются планы 5/9 · ❓ 1 вопрос ждёт вас · CI ✓');
  assert.equal(bandLine(view({ ...RU, questions: [view().questions[0], { ...view().questions[0], id: 'q2' }] })), 'turbo · фаза 32: выполняются планы 5/9 · ❓ 2 вопроса ждут вас · CI ✓');
  assert.equal(bandLine(calm(RU)), 'turbo · фаза 32: выполняются планы 5/9 · всё в порядке · CI ✓');
  assert.equal(bandLine(calm(RU, { plans: null })), 'turbo · фаза 32: выполняются планы · всё в порядке · CI ✓');
  assert.equal(bandLine(view({ supervisor: { running: false, halted: true } }, { status: 'needs-owner', agents: [], push: { outcome: 'pushed', sha: 'a1b2c3d', ci: 'red' } })), 'turbo · phase 32 stopped — waits for your answer · supervisor stopped · ❓ 1 question waits for you · CI ✗');
  // a phase that is not running says what happened, never its step beside "stopped"
  assert.equal(bandLine(view(RU, { status: 'needs-owner' })), 'turbo · фаза 32 остановилась — ждёт вашего ответа · ❓ 1 вопрос ждёт вас · CI ✓');
  assert.equal(bandLine(calm(RU, { status: 'done', step: null })), 'turbo · фаза 32 готова · CI ✓');
  assert.equal(bandLine(calm({}, { push: { outcome: 'pushed', sha: 'a1b2c3d', ci: 'red' }, ci: { fixes: 1, rounds: 2 } })), 'turbo · phase 32: running plans 5/9 · CI red — the phase fixes it itself (attempt 1 of 2), nothing needed from you', 'CI red in words once');
  assert.equal(bandLine(calm({}, { push: { outcome: 'pushed', sha: 'a1b2c3d', ci: 'red' }, ci: { fixes: 3, rounds: 2 } })), "turbo · phase 32: running plans 5/9 · CI red — the phase's last attempt; if it fails, it will ask you");
  assert.equal(bandLine(calm({}, { push: { outcome: 'pushed', sha: 'a1b2c3d', ci: 'red' }, ci: { fixes: 0, rounds: 0 } })), 'turbo · phase 32: running plans 5/9 · CI red — needs your decision');
  assert.equal(bandLine(view({}, { push: { outcome: 'refused', sha: null, ci: null } })), 'turbo · phase 32: running plans 5/9 · ❓ 1 question waits for you · push ✗');
  assert.equal(bandLine(view(RU, { push: { outcome: 'refused', sha: null, ci: null } })), 'turbo · фаза 32: выполняются планы 5/9 · ❓ 1 вопрос ждёт вас · отправка ✗');
  assert.equal(bandLine(view({}, { push: null })), 'turbo · phase 32: running plans 5/9 · ❓ 1 question waits for you');
  // #01123: a push the network cut short, which turbo tries again by itself, is no ✗ until the owner was told
  const retry = (told) => ({ push: { outcome: 'failed', sha: null, ci: null, reason: 'git push to origin/main failed: fatal: early EOF', retry: { tries: 2, next: '2026-01-01T00:03:00.000Z', told } } });
  assert.equal(bandLine(view({}, retry(false))), 'turbo · phase 32: running plans 5/9 · ❓ 1 question waits for you');
  assert.equal(bandLine(view(RU, retry(true))), 'turbo · фаза 32: выполняются планы 5/9 · ❓ 1 вопрос ждёт вас · отправка ✗');
  // S2 keeps the latest request apart from the last push: a refused request beside the last push's red CI shows both
  assert.equal(bandLine(view({}, { push: { outcome: 'refused', sha: 'a1b2c3d', ci: 'red' }, ci: { fixes: 0, rounds: 0 } })), 'turbo · phase 32: running plans 5/9 · CI red — needs your answer · ❓ 1 question waits for you · push ✗');
  assert.equal(bandLine(view({}, { push: { outcome: 'pushed', sha: 'a1b2c3d', ci: 'cancelled' } })), 'turbo · phase 32: running plans 5/9 · ❓ 1 question waits for you · CI ?');
  assert.equal(bandLine(calm({ supervisor: { running: false, finished: true }, lanes: [] })), 'turbo · all phases done');
  assert.equal(bandLine({ v: 1, at: AT, supervisor: null, range: null, lanes: [], questions: [], commits: [] }), null);
  assert.equal(bandLine(null), null);
  assert.equal(bandLine(view(), { error: 'invalid turbo config x: y' }), 'turbo · ⚠️ invalid turbo config x: y');
});

test('toastsFor: nothing on the first view; a new question, phase done, red CI (whether the phase fixes it), a stopped phase and a stopped supervisor once each, in words', () => {
  const v1 = view();
  assert.deepEqual(toastsFor(null, v1), []);
  assert.deepEqual(toastsFor(v1, view()), []);
  const q2 = { id: 'q2', phase: '32', plan: '32-10', task: '1', question: 'Looks right?', options: [], state: 'open' };
  assert.deepEqual(toastsFor(v1, view({ questions: [...v1.questions, q2] })), ['New question (phase 32): “Looks right?”']);
  assert.deepEqual(toastsFor(v1, view({ questions: [q2, { ...q2, id: 'q3' }] })), ['2 new questions']);
  assert.deepEqual(toastsFor(v1, view({}, { status: 'done' })), ['Phase 32 done']);
  const red = view({}, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, ci: { fixes: 0, rounds: 2 } });
  assert.deepEqual(toastsFor(v1, red), ['CI red: phase 32 — fixing it itself (attempt 1 of 2)']);
  assert.deepEqual(toastsFor(red, view({}, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' } })), [], 'the same red run toasts once');
  assert.deepEqual(toastsFor(v1, view({}, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, ci: { fixes: 2, rounds: 2 }, status: 'needs-owner' })), ['Phase 32 stopped — needs your answer', 'CI red: phase 32 — needs your answer']);
  assert.deepEqual(toastsFor(v1, view({}, { status: 'needs-owner', reason: 'checkpoint 32-09' })), ['Phase 32 stopped — needs your answer: checkpoint 32-09']);
  assert.deepEqual(toastsFor(v1, view({}, { status: 'failed' })), ['Phase 32 stopped by a failure']);
  assert.deepEqual(toastsFor(v1, view({ supervisor: { ...v1.supervisor, running: false, halted: true } })), ['The supervisor stopped']);
  const ru = (over, lane) => view({ ...RU, ...over }, lane);
  assert.deepEqual(toastsFor(ru(), ru({}, { status: 'done' })), ['Фаза 32 готова']);
  assert.deepEqual(toastsFor(ru(), ru({ questions: [...v1.questions, { ...q2, question: 'Страница выглядит верно?' }] })), ['Новый вопрос (фаза 32): «Страница выглядит верно?»']);
  assert.deepEqual(toastsFor(ru(), ru({}, { status: 'needs-owner' })), ['Фаза 32 остановилась — нужен ваш ответ']);
  assert.deepEqual(toastsFor(ru(), ru({}, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, ci: { fixes: 1, rounds: 2 } })), ['CI красный: фаза 32 — чинит сама (попытка 1 из 2)']);
  assert.deepEqual(toastsFor(ru(), ru({}, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, ci: { fixes: 0, rounds: 0 } })), ['CI красный: фаза 32 — нужен ваш ответ']);
  assert.deepEqual(toastsFor(ru(), ru({ questions: [] }, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, ci: { fixes: 0, rounds: 0 } })), ['CI красный: фаза 32 — нужно ваше решение']);
  assert.deepEqual(toastsFor(ru(), ru({}, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, ci: { fixes: 2, rounds: 2 } })), ['CI красный: фаза 32 — последняя попытка; если не выйдет, спросит вас']);
  assert.deepEqual(toastsFor(ru(), ru({ supervisor: { ...v1.supervisor, running: false, halted: true } })), ['Супервизор остановился']);
});

test('toasts diff against the last-seen lanes: a lane the same supervisor cleared is done, a lane that arrives stopped or done says so, each once', () => {
  const v1 = view();
  // the supervisor clears a lane without halting only when its phase is done (it then takes the next phase or finishes)
  const moved = view({}, { phase: '33', status: 'running', push: null });
  assert.deepEqual(toastsFor(v1, moved), ['Phase 32 done']);
  assert.deepEqual(toastsFor(v1, view({ supervisor: { running: false, pid: null, finished: true, halted: false }, lanes: [] })), ['Phase 32 done']);
  assert.deepEqual(toastsFor(v1, view({ supervisor: { ...v1.supervisor, pid: 5151 } }, { phase: '40', push: null })), [], 'a new supervisor (another start): phase 32 did not finish');
  assert.deepEqual(toastsFor(v1, view({ supervisor: { ...v1.supervisor, running: false, halted: true }, lanes: [] })), ['The supervisor stopped']);
  assert.deepEqual(toastsFor(view({}, { status: 'done' }), moved), [], 'a lane seen done had its toast');
  assert.deepEqual(toastsFor(view({}, { status: 'needs-owner' }), moved), ['Phase 32 done'], 'a lane last seen stopped that the supervisor cleared finished meanwhile');
  assert.deepEqual(toastsFor(v1, view({}, { phase: '33', status: 'needs-owner', reason: 'checkpoint 33-01', push: null })), ['Phase 32 done', 'Phase 33 stopped — needs your answer: checkpoint 33-01']);
  assert.deepEqual(toastsFor(v1, view({}, { phase: '33', status: 'done', step: null, push: null })), ['Phase 32 done', 'Phase 33 done']);
  assert.deepEqual(toastsFor(v1, view({}, { phase: '33', status: 'failed', push: { outcome: 'pushed', sha: 'c3d4e5f', ci: 'red' } })), ['Phase 32 done', 'Phase 33 stopped by a failure', 'CI red: phase 33 — needs your answer']);
  // the memory carries over reads: a cleared lane toasts once, and one that comes back is compared with what was last seen of it
  let d = diffViews(null, v1, {});
  assert.deepEqual(d.toasts, []);
  d = diffViews(v1, moved, d.seen);
  assert.deepEqual(d.toasts, ['Phase 32 done']);
  d = diffViews(moved, moved, d.seen);
  assert.deepEqual(d.toasts, []);
  const red = view({}, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' } });
  d = diffViews(null, red, {});
  d = diffViews(red, view({ supervisor: { ...v1.supervisor, pid: 5151 } }, { phase: '40', push: null }), d.seen);
  assert.deepEqual(d.toasts, []);
  d = diffViews(view({ supervisor: { ...v1.supervisor, pid: 5151 } }, { phase: '40', push: null }), view({ supervisor: { ...v1.supervisor, pid: 5151 } }, { status: 'needs-owner', push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' } }), d.seen);
  assert.deepEqual(d.toasts, ['Phase 40 done', 'Phase 32 stopped — needs your answer'], 'the red run of phase 32 was toasted before it left');
});

test("the answer toast is built from turbo-run answer's exit code and what was sent: words, local HH:MM, no question id, no channel code", () => {
  // 08:18 in a zone 7 hours east of UTC; the view carries the owner's offset (lib/view.mjs ui.utcOffsetMinutes)
  const nowMs = Date.parse('2026-01-01T01:18:16.769Z');
  const en = view({ ui: { lang: 'en', refreshSeconds: 3, utcOffsetMinutes: 420 } });
  const ru = view({ ui: { lang: 'ru', refreshSeconds: 3, utcOffsetMinutes: 420 } });
  const stdout = (line) => `${line}\n`;
  assert.equal(answerToast(ru, { code: 0, stdout: stdout('answered q1: Стоп, pane, 2026-01-01T01:18:16.769Z · committed'), sent: 'Стоп', nowMs }), 'Ответ принят: «Стоп» · 08:18');
  assert.equal(answerToast(en, { code: 0, stdout: stdout('answered q1: Stop, pane, 2026-01-01T01:18:16.769Z'), sent: 'Stop', nowMs }), 'Answer recorded: “Stop” · 08:18');
  // review m6: an answer recorded but not committed says so
  assert.equal(answerToast(ru, { code: 0, stdout: stdout('answered q1: Стоп, pane, 2026-01-01T01:18:16.769Z · not committed: index.lock is held'), sent: 'Стоп', nowMs }), 'Ответ принят: «Стоп» · 08:18 · не сохранён в git: index.lock is held');
  assert.equal(answerToast(en, { code: 0, stdout: stdout('answered q1: go\non, pane, 2026-01-01T01:18:16.769Z · not committed: unknown reason'), sent: 'go\non', nowMs }), 'Answer recorded: “go on” · 08:18 · not committed to git: unknown reason');
  assert.equal(answerToast(ru, { code: 0, sent: `проверка 👍 ${'длинно '.repeat(20)}`, nowMs }).length <= 'Ответ принят: «» · 08:18'.length + 60, true, 'own words are cut');
  assert.equal(answerToast(ru, { code: 0, sent: 'Стоп' }), 'Ответ принят: «Стоп»', 'no time known: none shown');
  const already = stdout('already answered: Да, по гейту, telegram, 2026-01-01T01:15:00.000Z');
  assert.equal(answerToast(ru, { code: 3, stdout: already }), 'Уже отвечено (в Telegram, 08:15): «Да, по гейту»', 'an answer holding a comma stays whole');
  assert.equal(answerToast(en, { code: 3, stdout: stdout('already answered: Stop, session, 2026-01-01T01:15:00.000Z') }), 'Already answered (in a session, 08:15): “Stop”');
  assert.equal(answerToast(ru, { code: 3, stdout: stdout('already answered: Стоп, standing-rule, 2026-01-01T01:15:00.000Z') }), 'Уже отвечено (по постоянному правилу, 08:15): «Стоп»');
  assert.equal(answerToast(ru, { code: 3, stdout: stdout('already answered: unknown') }), 'Уже отвечено');
  // review of 2026-12-24: turbo's own answer and the assistant's read «Already answered» alone, not by whom nor what stands
  assert.equal(answerToast(ru, { code: 3, stdout: stdout('already answered: Память, auto, 2026-01-01T01:15:00.000Z') }), 'Уже отвечено (самим turbo, 08:15): «Память»');
  for (const v of [en, ru]) for (const by of CHANNELS) assert.match(answerToast(v, { code: 3, stdout: stdout(`already answered: Stop, ${by}, 2026-01-01T01:15:00.000Z`) }), /\(\S.*, 08:15\): .Stop.$/, by);
  // review m1: own words with a line break that reads like a channel and a time: the channel and time are the last ones
  assert.equal(answerToast(ru, { code: 3, stdout: stdout('already answered: ok, telegram, 1999-12-31T21:00:00Z\nrest, pane, 2026-01-01T01:15:00.000Z') }), 'Уже отвечено (в панели, 08:15): «ok, telegram, 1999-12-31T21:00:00Z rest»');
  const changed = 'changed: question q1 changed since it was shown (now rev 2, shown rev 1); read it again and answer the new version';
  assert.equal(answerToast(ru, { code: 4, stdout: stdout(changed) }), 'Вопрос изменился — панель показала новый, ответьте ещё раз');
  assert.equal(answerToast(en, { code: 4, stdout: stdout(changed) }), 'The question changed — the pane now shows the new one; answer again');
  const refusals = [
    ['refused: the answer looks like it contains a secret (GitHub token); nothing was recorded: rephrase it without the secret', 'Не принято: похоже, в ответе секрет — напишите без него', 'Not recorded: the answer looks like it holds a secret — say it without'],
    ['refused: the answer is longer than 2000 characters', 'Не принято: ответ длиннее 2000 символов', 'Not recorded: the answer is longer than 2000 characters'],
    ['refused: the answer is empty', 'Не принято: пустой ответ', 'Not recorded: the answer is empty'],
    ['refused: no question q1 in phase 32', 'Не принято: вопрос уже закрыт', 'Not recorded: the question is closed'],
    ['refused: question q1 has no option 5; its options are 1 to 2', 'Не принято: такого варианта нет', 'Not recorded: no such option'],
    ['refused: question q1 takes one of its options only, no own words', 'Не принято: этот вопрос принимает только варианты из списка', 'Not recorded: this question takes one of its options only'],
    ["refused: a lane never answers the owner's questions; the owner answers them (/turbo-autonomous answer, the turbo-view pane or Telegram)", 'Не принято: из сессии самой фазы отвечать нельзя', "Not recorded: a phase's own session cannot answer"],
    ['refused: question 33-16-t2 is a live sitting: the phase conducts this step together with you, so it is never answered done. Run /turbo-autonomous attend 33 in a new Claude Code window; nothing was recorded', 'Не принято: это живой сеанс, «сделано» здесь не ответ: запустите /turbo-autonomous attend 33 в новом окне Claude Code', 'Not recorded: this is a live sitting, never answered done: run /turbo-autonomous attend 33 in a new Claude Code window'],
  ];
  for (const [line, r, e] of refusals) assert.deepEqual([answerToast(ru, { code: 1, stdout: stdout(line) }), answerToast(en, { code: 1, stdout: stdout(line) })], [r, e], line);
  assert.equal(answerToast(ru, { code: 2, stdout: '', stderr: 'usage: answer …' }), 'Ответ не отправлен: turbo-run не принял команду (код 2)');
  assert.equal(answerToast(en, { code: 9 }), 'Answer not sent: turbo-run exited with 9');
  for (const code of [0, 3, 4]) {
    const s = answerToast(en, { code, stdout: code === 3 ? stdout('already answered: Stop, pane, 2026-01-01T01:15:00.000Z') : stdout('answered q1: Stop, pane, 2026-01-01T01:18:16.769Z'), sent: 'Stop', nowMs });
    assert.doesNotMatch(s, /\bq1\b|, pane\b|T\d\d:\d\d|Z\b/, s);
  }
});

test('clockText is HH:MM in the owner zone the view names, else the runtime zone; null for an unknown time', () => {
  const ms = Date.parse('2026-01-01T23:05:00.000Z');
  assert.equal(clockText(ms, 0), '23:05');
  assert.equal(clockText(ms, 180), '02:05');
  assert.equal(clockText(ms, -330), '17:35');
  const local = new Date(ms);
  assert.equal(clockText(ms), `${String(local.getHours()).padStart(2, '0')}:${String(local.getMinutes()).padStart(2, '0')}`);
  assert.equal(clockText(NaN, 0), null);
});

test('parseView accepts v1 and rejects other output with one line (Review Focus 1)', () => {
  assert.deepEqual(parseView(JSON.stringify(view())), view());
  assert.throws(() => parseView('Error: boom\n    at x'), { message: 'turbo-run view --json printed no JSON' });
  assert.throws(() => parseView('{"v":1}'), { message: 'turbo-run view --json printed an object this mod cannot read' });
  assert.throws(() => parseView(JSON.stringify(view({ v: 2 }))), { message: 'turbo-run view --json is v2; this mod reads v1: run node install.mjs again' });
});

test('refreshMs: view.refresh_seconds in the foreground (1–60, else 3), at least 15 s in the background (Review Focus 5)', () => {
  assert.equal(refreshMs(view(), true), 3000);
  assert.equal(refreshMs(view({ ui: { lang: 'en', refreshSeconds: 10 } }), true), 10000);
  assert.equal(refreshMs(view({ ui: { lang: 'en', refreshSeconds: 0 } }), true), 3000);
  assert.equal(refreshMs(null, true), 3000);
  assert.equal(refreshMs(view(), false), BACKGROUND_MS);
  assert.equal(refreshMs(view({ ui: { lang: 'en', refreshSeconds: 30 } }), false), 30000);
});

test('the pane opens by itself only while the supervisor runs, a lane is open or a question is open', () => {
  assert.equal(shouldAutoOpen(view()), true);
  assert.equal(shouldAutoOpen(view({ supervisor: STOPPED_SUP, questions: [], lanes: [] })), false);
  assert.equal(shouldAutoOpen(view({ supervisor: null })), true);
  assert.equal(shouldAutoOpen(null), false);
  assert.equal(PANE_ID, 'turbo-view');
});

test('after a crash (no supervisor runs, the lane recorded running) the pane still opens by itself; a finished lane or an owner stop does not open it', () => {
  // the machine went down: the supervisor is dead, its lane is still recorded and no question is open
  assert.equal(shouldAutoOpen(calm({ supervisor: STOPPED_SUP })), true);
  assert.equal(shouldAutoOpen(calm({ supervisor: STOPPED_SUP }, { status: 'paused-context' })), true);
  assert.equal(shouldAutoOpen(calm({ supervisor: STOPPED_SUP }, { status: 'ready' })), true, 'a phase waiting for its merge needs the supervisor');
  assert.equal(shouldAutoOpen(calm({ supervisor: { ...STOPPED_SUP, finished: true } }, { status: 'done' })), false);
  // turbo-run stop is the owner's own: the stopped run's lanes do not open the pane, an open question still does
  const stopped = { ...STOPPED_SUP, stoppedByOwner: true };
  assert.equal(shouldAutoOpen(calm({ supervisor: stopped })), false);
  assert.equal(shouldAutoOpen(view({ supervisor: stopped })), true);
});

test('answerArgv names the project first, then the option number or, last, the free text as one argument whatever it holds, and always the drawn rev (Review Focus 2)', () => {
  const question = { phase: '32', id: 'q1', rev: 2 };
  const run = { node: '/usr/bin/node', turboRun: '/h/turbo/bin/turbo-run.mjs', root: '/work' };
  const head = ['/usr/bin/node', '/h/turbo/bin/turbo-run.mjs', 'answer', '--project', '/work', '32', 'q1'];
  assert.deepEqual(answerArgv({ ...run, question, option: 2 }), [...head, '--option', '2', '--by', 'pane', '--rev', '2']);
  // a text that reads like a flag comes after every real flag, so no parser takes it for --project, --by or --rev
  for (const text of ['--project', '--by', '--rev', '-x', '--by telegram "x"; $(rm -rf /) да 👍', 'a" --by telegram "b \\']) {
    assert.deepEqual(answerArgv({ ...run, question, text }), [...head, '--by', 'pane', '--rev', '2', '--text', text], text);
  }
  // --watchdog: the owner's view on the mod's clock looks after the supervisor too (lib/watchdog.mjs)
  assert.deepEqual(viewArgv(run), ['/usr/bin/node', '/h/turbo/bin/turbo-run.mjs', 'view', '--project', '/work', '--json', '--watchdog']);
});

test('turbo-run runs in its install directory, never in the project: a version manager pins nothing there', () => {
  assert.equal(turboDir('/home/dev/.claude/turbo/bin/turbo-run.mjs'), '/home/dev/.claude/turbo');
  assert.equal(turboDir('C:\\Users\\dev\\.claude/turbo/bin/turbo-run.mjs'), 'C:/Users/dev/.claude/turbo');
  assert.equal(turboDir('C:\\dev\\gsd-turbo\\scripts\\turbo-view-demo.mjs'), 'C:/dev/gsd-turbo');
  assert.equal(turboDir('/bin/x.mjs'), '/');
  assert.equal(turboDir('x.mjs'), null);
  // a config directory on a network share keeps its \\server\share prefix (as ancestorDirs does)
  assert.equal(turboDir('\\\\srv\\share\\cfg\\turbo\\bin\\turbo-run.mjs'), '//srv/share/cfg/turbo');
  assert.equal(turboDir('\\\\srv\\share\\cfg/turbo/bin/turbo-run.mjs'), '//srv/share/cfg/turbo');
  assert.equal(turboDir('\\\\srv\\share\\bin\\turbo-run.mjs'), '//srv/share');
  assert.equal(turboDir('\\\\?\\UNC\\srv\\share\\cfg\\turbo\\bin\\turbo-run.mjs'), '//srv/share/cfg/turbo');
  assert.equal(turboDir('\\\\?\\C:\\cfg\\turbo\\bin\\turbo-run.mjs'), 'C:/cfg/turbo');
  assert.equal(turboDir('\\\\srv\\bin\\turbo-run.mjs'), null, 'a server without a share is no directory');
});

test('node is looked for in absolute PATH directories only: a node.exe in the project (the child cwd) or under a relative entry never runs', () => {
  assert.deepEqual(nodeCandidates({ pathVar: '.;C:\\Program Files\\nodejs\\;"C:\\tools\\node";;relative\\bin;\\\\srv\\share\\bin;C:\\Program Files\\nodejs', windows: true }), ['C:\\Program Files\\nodejs/node.exe', 'C:\\tools\\node/node.exe', '\\\\srv\\share\\bin/node.exe']);
  assert.deepEqual(nodeCandidates({ pathVar: ':/usr/local/bin::.:bin:/usr/bin/', windows: false }), ['/usr/local/bin/node', '/usr/bin/node']);
  assert.deepEqual(nodeCandidates({ pathVar: undefined, windows: false }), []);
  for (const [p, w] of [['C:\\work', true], ['c:/work', true], ['//srv/share/work', true], ['/home/dev/work', false]]) assert.equal(isWindowsPath(p), w, p);
});

test('the Other… field after an answer: 0 and 3 close it and drop the draft, 4 closes it and keeps the draft, 1 and 2 leave both; a draft dies with its question (Review Focus 3)', () => {
  const [q1, q2] = ['q1', 'q2'].map((id) => ({ id, phase: '32', rev: 1 }));
  const typing = { inputFor: '32:q1:1', draft: 'go on', draftFor: '32:q1' };
  assert.deepEqual(openField(NO_FIELD, q1), { inputFor: '32:q1:1', draft: '', draftFor: '32:q1' });
  for (const code of [0, 3]) assert.deepEqual(afterAnswer(typing, q1, code), NO_FIELD, String(code));
  const changed = afterAnswer(typing, q1, 4);
  assert.deepEqual(changed, { inputFor: null, draft: 'go on', draftFor: '32:q1' });
  assert.deepEqual(openField(changed, q1), typing, 'reopened with the kept text');
  assert.deepEqual(openField(changed, q2), { inputFor: '32:q2:1', draft: '', draftFor: '32:q2' });
  for (const code of [1, 2]) assert.deepEqual(afterAnswer(typing, q1, code), typing, String(code));
  assert.deepEqual(afterAnswer(typing, q2, 0), typing, 'an answer to another question leaves the field alone');
  assert.equal(keepDraft(changed, view()), changed);
  assert.deepEqual(keepDraft(changed, view({ questions: [] })), NO_FIELD);
  assert.deepEqual(keepDraft(typing, view({ questions: [] })), NO_FIELD);
});

test('paths: ancestors on Windows and POSIX, the turbo-run location from CLAUDE_CONFIG_DIR or the home directory', () => {
  assert.deepEqual(ancestorDirs('C:\\Users\\dev\\app'), ['C:/Users/dev/app', 'C:/Users/dev', 'C:/Users', 'C:/']);
  assert.deepEqual(ancestorDirs('/home/dev/app/'), ['/home/dev/app', '/home/dev', '/home', '/']);
  // a network directory climbs to its share, never to the current drive's root
  assert.deepEqual(ancestorDirs('\\\\server\\share\\dev\\app'), ['//server/share/dev/app', '//server/share/dev', '//server/share']);
  assert.deepEqual(ancestorDirs('\\\\server\\share\\'), ['//server/share']);
  assert.deepEqual(ancestorDirs('//server/share/app'), ['//server/share/app', '//server/share']);
  assert.deepEqual(ancestorDirs('\\\\?\\UNC\\server\\share\\app'), ['//server/share/app', '//server/share']);
  assert.deepEqual(ancestorDirs('\\\\?\\C:\\dev\\app'), ['C:/dev/app', 'C:/dev', 'C:/']);
  assert.deepEqual(ancestorDirs('\\\\server'), [], 'a server without a share has nothing to climb');
  assert.equal(joinPath('C:/', '.planning'), 'C:/.planning');
  assert.equal(joinPath('/', '.planning', 'turbo'), '/.planning/turbo');
  assert.equal(turboRunPath({ configDir: 'D:\\cfg\\' }), 'D:\\cfg/turbo/bin/turbo-run.mjs');
  assert.equal(turboRunPath({ home: '/home/dev' }), '/home/dev/.claude/turbo/bin/turbo-run.mjs');
  assert.equal(turboRunPath({ bin: '/tmp/fake.mjs', home: '/home/dev' }), '/tmp/fake.mjs');
  assert.equal(turboRunPath({}), null);
  assert.equal(firstLine('\n  invalid turbo config x\n    at y'), 'invalid turbo config x');
});

test('the mod is a plugin whose hooks module loads in plain Node and registers its seven hooks; its version follows package.json', async () => {
  const plugin = JSON.parse(fs.readFileSync('mod/.claude-plugin/plugin.json', 'utf8'));
  const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  assert.deepEqual([plugin.name, plugin.version], ['turbo-view', pkg.version]);
  assert.deepEqual(JSON.parse(fs.readFileSync('mod/hooks/hooks.json', 'utf8')), { modules: ['./register.mjs'] });
  const { register } = await import('../mod/hooks/register.mjs');
  const hooks = [];
  register((event, matcher) => {
    hooks.push([event, typeof matcher === 'function' ? null : matcher]);
    return { catch() {} };
  });
  assert.deepEqual(hooks, [['session.start', null], ['classic.SessionStart', null], ['command.run', { command: 'turbo-view' }],['ui.render', { component: 'AbovePrompt' }], ['prompt.submit', null], ['ui.close', { id: PANE_ID }], ['ui.render', { component: 'Pane', requestId: PANE_ID }]]);
});

// The mod shell driven in plain Node through a fake $, for what the claude plugin test kit cannot stub: a $.clock.every
// that fails (mock.clock owns clock.every). Each call loads a fresh copy of the module (its state is module-level).
async function shell(name, { placed = [true] } = {}) {
  const { register } = await import(`../mod/hooks/register.mjs?${name}`);
  const hooks = {};
  register((event, a, b) => {
    hooks[typeof a === 'function' ? event : `${event}:${Object.values(a).join(':')}`] = typeof a === 'function' ? a : b;
    return { catch() {} };
  });
  const BIN = '/home/dev/.claude/turbo/bin/turbo-run.mjs';
  const timers = [];
  const runs = [];
  let starts = 0;
  const opens = [];
  const $ = {
    session: { cwd: async () => '/work', surfaces: async () => ['terminal'] },
    fs: { exists: async (p) => ['/work/.planning', '/work/.planning/turbo', BIN, '/usr/bin/node'].includes(p) },
    env: { get: async (name) => ({ CLAUDE_CONFIG_DIR: '/home/dev/.claude', PATH: '/usr/bin' })[name] },
    process: { run: async (argv) => (runs.push(argv), { exitCode: 0, stdout: JSON.stringify(view()), stderr: '' }) },
    clock: {
      // the prompt's bounded wait for an open (review r1 m3): never ends unless a test says so
      sleep: () => new Promise(() => {}),
      every: (ms, fn) => {
        if (++starts === 1) throw new Error('clock unavailable');
        const t = { ms, fn, cancelled: false, cancel: () => { t.cancelled = true; } };
        timers.push(t);
        return t;
      },
    },
    ui: { open: async (o) => (opens.push(o), { isPlaced: placed[Math.min(opens.length - 1, placed.length - 1)] }), panes: async () => (opens.length ? [{ id: 'turbo-view', isPlaced: placed[Math.min(opens.length - 1, placed.length - 1)] }] : []), toast() {}, log() {}, invalidate() {}, resolve: () => ({ Box: (p) => p, Text: (p) => p }) },
    command: { register: async () => {} },
  };
  const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
  await hooks['session.start']($, { isInteractive: true }, (e) => e);
  // the first band draw starts the reads (session.start alone spawns nothing)
  await hooks['ui.render:AbovePrompt']($, { component: 'AbovePrompt' }, async () => null);
  await settle();
  return { hooks, $, timers, runs, opens, settle, live: () => timers.filter((t) => !t.cancelled) };
}

test('a clock that failed to start at the first read is started by the next band draw, and the view keeps reading', async () => {
  const s = await shell('band');
  assert.deepEqual([s.runs.length, s.timers.length], [1, 0], 'one read, no clock');
  await s.hooks['ui.render:AbovePrompt'](s.$, { component: 'AbovePrompt' }, async () => null);
  await s.settle();
  assert.deepEqual(s.live().map((t) => t.ms), [3000]);
  await s.live()[0].fn();
  await s.settle();
  assert.equal(s.runs.length, 2);
  await s.hooks['ui.render:AbovePrompt'](s.$, { component: 'AbovePrompt' }, async () => null);
  await s.settle();
  assert.equal(s.live().length, 1, 'never a second clock');
});

test('a clock that failed to start at the first read is started by /turbo-view', async () => {
  const s = await shell('command');
  assert.equal(s.timers.length, 0);
  assert.deepEqual(await s.hooks['command.run:turbo-view'](s.$, { command: 'turbo-view', args: '' }), {});
  await s.settle();
  assert.deepEqual(s.live().map((t) => t.ms), [3000]);
});

// Gap 1 (v0.4.0): the pane comes back by itself when a session starts or resumes (claude --resume after a crash). A
// fresh copy of the module per test, a fake $ whose clock works; nothing is drawn unless the test draws it.
const CRASHED = () => calm({ supervisor: STOPPED_SUP }); // the machine went down: no supervisor, its lane recorded running
async function session(name, { surfaces = ['terminal'], placed = [true], read = CRASHED(), cwd = '/work', files = ['/work/.planning', '/work/.planning/turbo'], brief = '# turbo brief: work\n' } = {}) {
  const { register } = await import(`../mod/hooks/register.mjs?${name}`);
  const hooks = {};
  register((event, a, b) => {
    hooks[typeof a === 'function' ? event : `${event}:${Object.values(a).join(':')}`] = typeof a === 'function' ? a : b;
    return { catch() {} };
  });
  const BIN = '/home/dev/.claude/turbo/bin/turbo-run.mjs';
  const runs = [];
  // v0.10.0: the brief a classic SessionStart asks for, kept apart from the view reads
  const briefs = [];
  const opens = [];
  const asked = [];
  const $ = {
    session: { cwd: async () => cwd, surfaces: async () => surfaces },
    fs: { exists: async (p) => [...files, BIN, '/usr/bin/node'].includes(p) },
    env: { get: async (n) => ({ CLAUDE_CONFIG_DIR: '/home/dev/.claude', PATH: '/usr/bin' })[n] },
    process: { run: async (argv) => (argv[2] === 'brief' ? (briefs.push(argv), { exitCode: 0, stdout: brief, stderr: '' }) : (runs.push(argv), { exitCode: 0, stdout: JSON.stringify(read), stderr: '' })) },
    clock: { sleep: () => new Promise(() => {}), every: (ms) => ({ ms, cancel() {} }) },
    ui: {
      open: async (o) => (opens.push(o), { isPlaced: placed[Math.min(opens.length - 1, placed.length - 1)] }),
      panes: async () => (opens.length ? [{ id: PANE_ID, isPlaced: placed[Math.min(opens.length - 1, placed.length - 1)] }] : []),
      toast() {}, log() {}, invalidate: (what) => asked.push(what), resolve: () => ({ Box: (p) => p, Text: (p) => p }),
    },
    command: { register: async () => {} },
  };
  const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
  const start = (isInteractive = true) => hooks['session.start']($, { cwd: '/work', surface: isInteractive && surfaces.length ? 'terminal' : null, isInteractive }, (e) => ({ cwd: e.cwd }));
  const classic = (source) => hooks['classic.SessionStart']($, { hook_event_name: 'SessionStart', source }, () => ({}));
  const band = async () => spanText(await hooks['ui.render:AbovePrompt']($, { component: 'AbovePrompt' }, async () => null) ?? '');
  return { hooks, runs, briefs, opens, asked, settle, start, classic, band };
}

test('v0.10.0: every classic SessionStart hands the brief to the model in a turbo project, also where no terminal is attached', async () => {
  for (const [name, surfaces] of [['brief-terminal', ['terminal']], ['brief-background', []]]) {
    const s = await session(name, { surfaces });
    await s.start();
    const r = await s.classic('startup');
    assert.deepEqual(r, { additionalContext: ['# turbo brief: work'] }, name);
    assert.deepEqual(s.briefs, [['/usr/bin/node', '/home/dev/.claude/turbo/bin/turbo-run.mjs', 'brief', '--session-start', '--project', '/work']], name);
  }
});

test('v0.13.0: a led project\'s page reaches the model as strings of their own, the journal in one; in the folder of a project\'s slots turbo-run is asked too, elsewhere never', async () => {
  const led = await session('brief-led', { brief: 'the orders\n\nthe state\n\f# The journal\n- NOW (x)\n' });
  await led.start();
  assert.deepEqual(await led.classic('startup'), { additionalContext: ['the orders\n\nthe state', '# The journal\n- NOW (x)'] });
  const slots = await session('brief-slots', { cwd: '/app.turbo', files: ['/app.turbo/lane-2/.git/turbo-lane.json'], brief: 'open /app instead\n' });
  await slots.start();
  assert.deepEqual(await slots.classic('startup'), { additionalContext: ['open /app instead'] });
  assert.deepEqual(slots.briefs, [['/usr/bin/node', '/home/dev/.claude/turbo/bin/turbo-run.mjs', 'brief', '--session-start', '--project', '/app.turbo']]);
  assert.deepEqual([slots.runs, slots.opens], [[], []], 'no live view there');
  const none = await session('brief-none', { cwd: '/plain', files: [] });
  await none.start();
  assert.deepEqual([await none.classic('startup'), none.briefs], [{}, []]);
});

test('a session that resumes in a terminal reads the run and opens the pane by itself, before any band draw or /turbo-view (Gap 1)', async () => {
  for (const [name, order] of [['resume', ['start', 'resume']], ['resume-first', ['resume', 'start']], ['startup', ['start', 'startup']]]) {
    const s = await session(name);
    for (const step of order) await (step === 'start' ? s.start() : s.classic(step));
    await s.settle();
    assert.deepEqual([s.runs.length, s.runs[0]?.[2]], [1, 'view'], name);
    assert.deepEqual(s.opens, [{ id: PANE_ID, title: 'turbo' }], `${name}: opened by itself, unasked (no focus)`);
    // a later SessionStart (/clear, a compaction) reads nothing more and never opens twice
    await s.classic('clear');
    await s.settle();
    assert.deepEqual([s.runs.length, s.opens.length], [1, 1], name);
  }
});

test('the session start alone reads nothing (the folder may not be trusted yet) and asks the band again, whose draw starts the reads (Gap 1)', async () => {
  const s = await session('untrusted');
  await s.start();
  await s.settle();
  assert.deepEqual([s.runs, s.opens], [[], []]);
  assert.ok(s.asked.includes('ui.render'), 'a band drawn before the session started is drawn again');
  await s.band();
  await s.settle();
  assert.deepEqual([s.runs.length, s.opens.length], [1, 1], 'the first band draw reads and opens');
});

test('never in a background session no terminal is attached to, nor in claude -p (Gap 1)', async () => {
  const bg = await session('background', { surfaces: [] });
  await bg.start();
  await bg.classic('resume');
  await bg.settle();
  assert.deepEqual([bg.runs, bg.opens], [[], []]);
  const p = await session('print');
  await p.start(false);
  await p.classic('startup');
  await p.settle();
  assert.deepEqual([p.runs, p.opens], [[], []]);
});

test('a narrow terminal: the pane opened at the start waits undrawn and the band says how to open it (Gap 1, the 144-column rule)', async () => {
  const s = await session('narrow', { placed: [false] });
  await s.start();
  await s.classic('resume');
  await s.settle();
  assert.equal(s.opens.length, 1);
  assert.match(await s.band(), /open the pane: \/turbo-view$/);
});

test('a run the owner stopped, or one that finished, opens no pane at the start (Gap 1)', async () => {
  for (const [name, read] of [['owner-stop', calm({ supervisor: { ...STOPPED_SUP, stoppedByOwner: true } })], ['finished', calm({ supervisor: { ...STOPPED_SUP, finished: true }, lanes: [] })]]) {
    const s = await session(name, { read });
    await s.start();
    await s.classic('resume');
    await s.settle();
    assert.deepEqual([s.runs.length, s.opens], [1, []], name);
  }
});

// v0.3.3: what the lane does now, its steps, what comes next and when the owner is needed, the commits by kind
// (docs/plans/2026-10-13-v0.3.3-pane.md D2–D5).
test('STEPS is the /turbo-phase pipeline of lib/phase-progress.mjs, carried by the mod on its own', async () => {
  const { STEPS: lib } = await import('../lib/phase-progress.mjs');
  assert.deepEqual(STEPS, lib);
});

test('currentAction says what the running phase does now: a red CI it fixes first, then its helpers by what they do, a pending CI, else the step', () => {
  const red = { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' } };
  const now = (v) => currentAction(v, v.lanes[0]);
  const at = (type, over = {}) => agent({ type, plan: null, task: null, ...over });
  assert.deepEqual(now(calm({}, { ...red, ci: { fixes: 1, rounds: 2 }, step: 'uat', agents: [at('turbo-uat')] })), { tone: 'warn', text: 'fixing the red CI — attempt 1 of 2' });
  assert.deepEqual(now(calm(RU, { ...red, ci: { fixes: 1, rounds: 2 } })), { tone: 'warn', text: 'чинит красный CI — попытка 1 из 2' });
  assert.deepEqual(now(calm(RU, { ...red, ci: { fixes: 2, rounds: 2 } })), { tone: 'warn', text: 'чинит красный CI — последняя попытка' });
  // only while the supervisor runs (the one condition of the red-CI line, review r1 M6)
  assert.equal(now(calm({ supervisor: null }, { ...red, ci: { fixes: 1, rounds: 2 } })).text, 'writing code for a plan');
  // a red CI the phase does not fix (no rounds): the verdict asks the owner; the phase goes on with what it does
  assert.equal(now(calm({}, { ...red, ci: { fixes: 0, rounds: 0 } })).text, 'writing code for a plan');
  const cases = [
    [[at('gsd-code-fixer'), at('gsd-code-reviewer'), agent()], 'fixing what the review found', 'исправляет найденное ревью'],
    [[at('gsd-debugger'), agent()], 'looking for the cause of a failure', 'ищет причину сбоя'],
    [[at('gsd-code-reviewer'), at('gsd-security-auditor')], 'reviewing the code', 'идёт ревью кода'],
    [[at('gsd-security-auditor'), at('gsd-nyquist-auditor')], 'checking security', 'проверяет безопасность'],
    [[at('gsd-nyquist-auditor')], 'checking the tests cover the work', 'проверяет, хватает ли тестов'],
    [[at('gsd-integration-checker')], 'checking the parts fit together', 'проверяет, как части работают вместе'],
    [[at('gsd-verifier'), agent()], 'checking the phase reached its goal', 'проверяет, достигнута ли цель фазы'],
    [[at('turbo-uat')], 'acceptance: checking the items itself', 'приёмка: проверяет пункты сама'],
    [[agent()], 'writing code for a plan', 'пишет код по плану'],
    [[agent(), agent({ agentId: 'a2', plan: '32-08' }), agent({ agentId: 'a5', state: 'completed' })], 'writing code for 2 plans at once', 'пишет код по 2 планам сразу'],
    // at the plan step (past it, a planner plans gap closure: see the gap planning test)
    [[at('gsd-planner'), at('gsd-plan-checker')], 'writing the plans', 'пишет планы', { step: 'plan' }],
    [[at('gsd-plan-checker')], 'checking the plans', 'проверяет планы'],
    [[at('gsd-phase-researcher')], 'researching how to build the phase', 'изучает, как сделать фазу'],
    [[at('general-purpose'), at('Explore')], '2 helpers at work', 'работают помощники: 2'],
    [[at(null)], '1 helper at work', 'работают помощники: 1'],
  ];
  for (const [agents, en, ru, lane = {}] of cases) {
    assert.deepEqual(now(calm({}, { agents, ...lane })), { tone: 'plain', text: en }, en);
    assert.equal(now(calm(RU, { agents, ...lane })).text, ru, ru);
  }
  // a silent helper is not what the phase does now; with none at work: a pending CI, else the step in an active form
  assert.equal(now(calm({}, { agents: [at('gsd-verifier', { state: 'quiet' })], step: 'final-gate' })).text, 'running the final tests');
  assert.equal(now(calm(RU, { agents: [], push: { outcome: 'pushed', sha: 'a1b2c3d', ci: 'pending' } })).text, 'ждёт результат CI');
  const steps = {
    freshness: ['checking the plans are still current', 'проверяет, не устарели ли планы'], discuss: ['thinking the phase through', 'обдумывает фазу'], prologue: ['preparing the planning', 'готовит планирование'], plan: ['planning', 'планирует'],
    'gates-off': ['preparing to run the plans', 'готовится выполнять планы'], execute: ['running the plans', 'выполняет планы'], restore: ['restoring settings', 'возвращает настройки'], fanout: ['starting the quality checks', 'запускает проверки качества'],
    fix: ['fixing what the checks found', 'исправляет найденное проверками'], 'final-gate': ['running the final tests', 'гоняет финальные тесты'], uat: ['acceptance', 'приёмка'], close: ['wrapping up the phase', 'завершает фазу'], integrate: ['merging the phase into the main branch', 'вливает фазу в основную ветку'],
  };
  for (const s of STEPS) {
    assert.equal(now(calm({}, { agents: [], step: s })).text, steps[s][0], s);
    assert.equal(now(calm(RU, { agents: [], step: s })).text, steps[s][1], s);
  }
  assert.equal(now(calm({}, { agents: [], step: null })).text, 'all steps done');
  assert.equal(now(calm({}, { agents: [], step: 'odd-step' })).text, 'odd-step');
  // not running: the lane line says what happened; nothing "now"
  for (const lane of [{ status: 'needs-owner' }, { status: 'failed' }, { status: 'done', step: null }, { status: 'paused-context' }, { held: 'fullMode' }]) assert.equal(now(calm({}, lane)), null, JSON.stringify(lane));
  assert.equal(now(calm({ supervisor: STOPPED_SUP })), null, 'a supervisor that does not run: nothing is happening');
  assert.equal(currentAction(calm(), null), null);
});

test('phaseSteps: the /turbo-phase steps done, now and ahead; turbo switching GSD gates left out unless the lane is at it; none for a phase done', () => {
  const states = (lane) => phaseSteps(lane).map((s) => `${s.state}:${s.step}`);
  assert.deepEqual(states({ status: 'running', step: 'fanout' }), ['done:freshness', 'done:discuss', 'done:prologue', 'done:plan', 'done:execute', 'now:fanout', 'ahead:fix', 'ahead:final-gate', 'ahead:uat', 'ahead:close']);
  assert.deepEqual(states({ status: 'running', step: 'restore' }).slice(4, 7), ['done:execute', 'now:restore', 'ahead:fanout']);
  assert.deepEqual(states({ status: 'running', step: 'freshness' })[0], 'now:freshness');
  assert.deepEqual(states({ status: 'running', step: null }).at(-1), 'done:close');
  assert.deepEqual(states({ status: 'running', step: 'odd' }), ['now:odd']);
  assert.deepEqual(states({ status: 'done', step: null }), []);
  assert.deepEqual(phaseSteps(null), []);
});

test('phaseSteps of a build phase: its own steps by their place against the build step; a skipped step left out unless it is the current one; an older view without skipped', () => {
  const states = (build, lane = {}) => phaseSteps({ status: 'running', step: 'freshness', build: { step: 'review', ...build }, ...lane }).map((s) => `${s.state}:${s.step}`);
  assert.deepEqual(states({ skipped: ['research'] }), ['done:begin', 'done:discuss', 'done:slice', 'done:build', 'now:review', 'ahead:verify', 'ahead:security', 'ahead:uat', 'ahead:tests', 'ahead:close']);
  // a later step the build will skip (its record says so: lib/build.mjs runStep honours it) is left out ahead too
  assert.deepEqual(states({ skipped: ['research', 'security'] }).slice(4), ['now:review', 'ahead:verify', 'ahead:uat', 'ahead:tests', 'ahead:close']);
  // a view from an older turbo-run (no skipped) lists every step; the build step itself is never left out
  assert.deepEqual(states({ step: 'slice' }), ['done:begin', 'done:discuss', 'done:research', 'now:slice', 'ahead:build', 'ahead:review', 'ahead:verify', 'ahead:security', 'ahead:uat', 'ahead:tests', 'ahead:close']);
  assert.deepEqual(states({ step: 'research', skipped: ['research'] }).slice(0, 4), ['done:begin', 'done:discuss', 'now:research', 'ahead:slice']);
  assert.deepEqual(states({ step: 'odd', skipped: null }), ['now:odd']);
  assert.deepEqual(states({}, { status: 'done' }), []);
  assert.deepEqual(states({ skipped: 'research' }).length, 11, 'skipped that is not a list is no skip');
});

// review of 2026-12-24: «the supervisor's state is damaged — start it again» in red, and under it «Nothing needed from you now»
// in green: whoever reads the last line waits for a run nobody carries on
test('whatNext never says that nothing is needed while the supervisor halted, crashed, fails or lost its state; a stop of the owner\'s, an end and a sitting keep it', () => {
  const sup = view().supervisor;
  const text = (v) => paneLines(render(v)).join('\n');
  const down = { ...STOPPED_SUP };
  for (const [name, s, word] of [['halted', { ...down, halted: true }, 'down'], ['crashed', down, 'down'], ['damaged', { ...down, damaged: { why: 'cut short', at: null } }, 'down'], ['failing', { ...sup, failingSince: '2026-01-01T10:10:00.000Z' }, 'failing']]) {
    for (const lang of ['en', 'ru']) for (const lead of [false, true]) {
      const over = { supervisor: s, questions: [], ui: { ...view().ui, lang, lead } };
      const say = (lead ? LEAD_TEXT : TEXT)[lang].need;
      for (const v of [calm(over), lanes3(over, { agents: [agent()] })]) {
        assert.ok(text(v).includes(say[word]), `${name} ${lang} ${lead}\n${text(v)}`);
        assert.ok(!text(v).includes(say.none), `${name} ${lang}`);
      }
    }
    // a phase that stopped says already why nothing goes on
    assert.deepEqual(whatNext(calm({ supervisor: s }, { status: 'failed' }), calm({}, { status: 'failed' }).lanes[0]).needs.length, 1, name);
  }
  for (const over of [{ supervisor: { ...down, stoppedByOwner: true } }, { supervisor: { ...down, finished: true } }, {}]) {
    const v = calm(over);
    assert.deepEqual(whatNext(v, v.lanes[0]).needs.map((n) => n.tone), ['ok'], JSON.stringify(over));
  }
});

test('whatNext: the steps ahead to the next phase or the end of the run, and when the owner is needed, from what turbo knows', () => {
  const next = (v) => whatNext(v, v.lanes[0]);
  const none = { tone: 'ok', text: 'Nothing needed from you now' };
  // review r1 M7: no "you may be needed at acceptance" guess beside a green "nothing needed": the view does not know of owner-only items
  assert.deepEqual(next(calm({}, { step: 'fanout' })), { chain: 'fixes → final check → acceptance → wrap-up → next phase', needs: [none] });
  assert.deepEqual(next(calm({ range: { from: '32', to: '32' } }, { step: 'close' })), { chain: 'end of the run', needs: [none] });
  assert.equal(next(calm({ range: { from: '30', to: null } }, { step: 'close' })).chain, 'next phase');
  assert.equal(next(calm({}, { step: 'gates-off' })).chain, 'running plans → quality checks → fixes → final check → acceptance → wrap-up → next phase');
  assert.deepEqual(next(calm(RU, { step: 'final-gate' })), { chain: 'приёмка → завершение → следующая фаза', needs: [{ tone: 'ok', text: 'От вас сейчас ничего не нужно' }] });
  // the owner's touchpoints: a held question, questions ahead, a stop without a question, a failure, full mode, the last CI attempt
  const q = view().questions[0];
  const needs = (v) => next(v).needs;
  assert.deepEqual(needs(view({}, { step: 'close' })), [{ tone: 'warn', text: 'You can answer the question above ahead' }]);
  assert.deepEqual(needs(view({ questions: [q, { ...q, id: 'q2' }] }, { step: 'close' })), [{ tone: 'warn', text: 'You can answer the 2 questions above ahead' }]);
  assert.deepEqual(needs(view({ questions: [{ ...q, stopped: true }, { ...q, id: 'q2' }] }, { status: 'needs-owner', step: 'close' })), [{ tone: 'bad', text: 'Needed from you: answer the question above — the phase waits for it' }, { tone: 'warn', text: 'You can answer the question above ahead' }]);
  assert.deepEqual(needs(calm({}, { status: 'needs-owner', step: 'close' })), [{ tone: 'bad', text: 'Needed from you: the phase waits for your decision — the reason is above' }]);
  assert.deepEqual(needs(calm({}, { status: 'failed', step: 'close' })), [{ tone: 'bad', text: 'Needed from you: the phase stopped by a failure and will not go on by itself' }]);
  assert.deepEqual(needs(calm({}, { status: 'paused-context', held: 'fullMode', step: 'close' })), [{ tone: 'bad', text: 'Needed from you: its final checks need full mode' }]);
  assert.deepEqual(needs(calm({}, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, ci: { fixes: 2, rounds: 2 }, step: 'close' })), [{ tone: 'warn', text: 'If the last CI attempt fails, the phase will ask you' }]);
  assert.deepEqual(needs(calm(RU, { status: 'needs-owner', step: 'close' })), [{ tone: 'bad', text: 'Нужны вы: фаза ждёт вашего решения — причина выше' }]);
  assert.deepEqual(needs(view({ ...RU, questions: [{ ...q, stopped: true }] }, { status: 'needs-owner', step: 'close' })), [{ tone: 'bad', text: 'Нужны вы: ответить на вопрос выше — фаза ждёт его' }]);
  assert.deepEqual(needs(view({ ...RU, questions: [q, { ...q, id: 'q2' }] }, { step: 'close' })), [{ tone: 'warn', text: 'На вопросы выше (2) можно ответить заранее' }]);
  assert.deepEqual(needs(calm(RU, { status: 'failed', step: 'close' })), [{ tone: 'bad', text: 'Нужны вы: фаза остановилась из-за сбоя и сама не продолжит' }]);
  assert.deepEqual(needs(calm(RU, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, ci: { fixes: 2, rounds: 2 }, step: 'close' })), [{ tone: 'warn', text: 'Если последняя попытка починить CI не выйдет, фаза спросит вас' }]);
  // a phase done has nothing ahead
  assert.equal(next(calm({}, { status: 'done', step: null })), null);
  assert.equal(whatNext(calm(), null), null);
  // a build phase: its own steps ahead, in its own words, a skipped one left out
  const build = (b, over = {}) => calm(over, { agents: [], build: { step: 'review', skipped: ['research', 'security'], ...b } });
  assert.deepEqual(next(build({})), { chain: 'goal check → acceptance → all tests → merge and close → next phase', needs: [none] });
  assert.equal(next(build({ step: 'build', skipped: [] }, RU)).chain, 'ревью кода → сверка с целями → проверка защиты → приёмка → все тесты → слияние и закрытие → следующая фаза');
  assert.equal(next(build({ step: 'close' }, { range: { from: '32', to: '32' } })).chain, 'end of the run');
  assert.equal(next(build({ step: 'close' }, { ...RU, range: { from: '32', to: '32' } })).chain, 'конец прогона');
  // #01122 look: the chain of a build phase ends with the next phase by its number when the view knows it (the
  // scheduler's next); the older path keeps «next phase»
  const after = { next: { phase: '33', why: 'deps', waitsFor: ['32'], gate: null } };
  assert.equal(next(build({}, after)).chain, 'goal check → acceptance → all tests → merge and close → phase 33');
  assert.equal(next(build({ step: 'close' }, { ...RU, ...after })).chain, 'фаза 33');
  assert.equal(next(build({ step: 'close' }, { ...after, range: { from: '32', to: '32' } })).chain, 'end of the run', 'the last phase of the run');
  assert.equal(next(build({ step: 'close' }, { next: { ...after.next, phase: '32' } })).chain, 'next phase', 'never its own number');
  assert.equal(next(calm(after, { step: 'close' })).chain, 'next phase', 'the older path as before');
});

test('commitSummary counts the latest commits by kind in plain words, the largest first, and says how long ago the last was; never a subject', () => {
  const c = (subject, at = '2026-01-01T10:48:00.000Z') => ({ sha: 'a1b2c3d', at, subject });
  const commits = [c('fix(32): WR-15 keep the reason'), c('docs(phase-32): disposition ledger', '2026-01-01T10:00:00.000Z'), c('fix: two'), c('feat!: export'), c('Merge branch x'), c('chore: release'), c('test: quiet'), c('refactor: lanes')];
  assert.deepEqual(commitSummary(view({ commits })), { kinds: '2 fixes, 2 other changes, 1 new feature, 1 code rework, 1 test change, 1 docs change', last: 'latest 12m ago' });
  assert.deepEqual(commitSummary(view({ ...RU, commits })), { kinds: '2 исправления, 2 служебных изменения, 1 новая возможность, 1 переделка кода, 1 правка тестов, 1 правка документов', last: 'последнее 12 мин назад' });
  assert.deepEqual(commitSummary(view({ ...RU, commits: Array.from({ length: 5 }, () => c('fix: x', '2026-01-01T10:59:30.000Z')) })), { kinds: '5 исправлений', last: 'последнее только что' });
  assert.deepEqual(commitSummary(view({ commits: [{ sha: 'a1b2c3d', subject: 'old view' }] })), { kinds: '1 other change', last: null }, 'no commit time: no age');
  assert.equal(commitSummary(view({ commits: [] })), null);
});

test('the pane draws now, the next steps and the owner, the phase steps and the commits by kind, each in its colour', () => {
  const v = calm({}, { step: 'fanout', agents: [agent({ type: 'gsd-code-reviewer', plan: null, task: null, action: { tool: 'Grep', detail: 'x' } })], push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, ci: { fixes: 1, rounds: 2 } });
  const tree = render(v);
  assert.deepEqual(paneLines(tree), [
    'Phase 32 — quality checks · 5 of 9 plans done · 1h 12m · CI red — the phase fixes it itself (attempt 1 of 2), nothing needed from you',
    '  Now: fixing the red CI — attempt 1 of 2',
    '  last activity 10s ago',
    '  Reviewer · searching the code · 6m',
    '',
    'What comes next:',
    '  fixes → final check → acceptance → wrap-up → next phase',
    '  Nothing needed from you now',
    '',
    'Phase steps:',
    '  ✓ freshness check',
    '  ✓ discussion',
    '  ✓ planning prep',
    '  ✓ planning',
    '  ✓ running plans',
    '  ▶ quality checks — now',
    '  · fixes',
    '  · final check',
    '  · acceptance',
    '  · wrap-up',
    '',
    'Latest changes in this folder (not in the lanes): 1 fix, 1 test change · latest 12m ago',
    '',
    'Supervisor running · phases 32–34',
  ]);
  const now = textNode(tree, 'Now:');
  assert.deepEqual(now.children.map((x) => [spanText(x), x.props]), [['Now: ', { bold: true }], ['fixing the red CI — attempt 1 of 2', { color: 'warning' }]]);
  assert.deepEqual(textNode(tree, 'What comes next').props, { bold: true });
  assert.equal(textNode(tree, 'Nothing needed').props.color, 'success');
  assert.equal(textNode(tree, 'fixes →').props.wrap, 'wrap');
  assert.deepEqual(textNode(tree, '✓ discussion').children.map((x) => x.props), [{ color: 'success' }, { dimColor: true }]);
  assert.deepEqual(textNode(tree, '▶ quality').props, { bold: true });
  assert.equal(textNode(tree, '· fixes').props.dimColor, true);
  const changes = textNode(tree, 'Latest changes');
  assert.deepEqual(changes.children.map((x) => (typeof x === 'string' ? x : x.props)), [{ bold: true }, ' 1 fix, 1 test change', { dimColor: true }]);
  // stopped: the step where it stopped, red; paused or held: amber
  const stopped = render(calm(RU, { status: 'needs-owner', step: 'uat', agents: [] }));
  assert.deepEqual([spanText(textNode(stopped, '■')), textNode(stopped, '■').props], ['■ приёмка — остановилась здесь', { color: 'error', bold: true }]);
  assert.equal(textNode(render(calm({}, { status: 'paused-context', step: 'uat' })), '■').props.color, 'warning');
  assert.equal(textNode(render(calm({ supervisor: STOPPED_SUP }, { step: 'uat' })), '■').props.color, 'warning', 'held by a supervisor that does not run');
  // done: no steps, nothing next
  assert.deepEqual(lines(calm({ commits: [] }, { status: 'done', step: null, agents: [] })), ['Phase 32 done · 5 of 9 plans done · took 1h 11m', '  last activity 20s ago', '', 'Supervisor running · phases 32–34']);
});

test('the band says how to open the pane while it waits undrawn (a terminal under 144 columns)', () => {
  assert.equal(bandLine(view(), { paneWaiting: true }), 'turbo · phase 32: running plans 5/9 · ❓ 1 question waits for you · CI ✓ · open the pane: /turbo-view');
  assert.equal(bandLine(view(RU), { paneWaiting: true }), 'turbo · фаза 32: выполняются планы 5/9 · ❓ 1 вопрос ждёт вас · CI ✓ · откройте панель: /turbo-view');
  assert.equal(bandLine(view(), { paneWaiting: false }), bandLine(view()));
  assert.equal(bandLine(view(), { error: 'x', paneWaiting: true }), 'turbo · ⚠️ x');
  assert.equal(bandLine(null, { paneWaiting: true }), null);
});

test('w1: a pane the owner closed by hand is never opened again by a prompt; /turbo-view opens it; only the owner\'s own prompt asks, once', async () => {
  const s = await shell('closed', { placed: [false, false] });
  const prompt = async (text, kind = 'composer') => s.hooks['prompt.submit'](s.$, { text, origin: { kind } }, async (e) => ({ text: e.text }));
  const band = async () => spanText(await s.hooks['ui.render:AbovePrompt'](s.$, { component: 'AbovePrompt' }, async () => null));
  // the first read opened the pane by itself, and it waits undrawn
  assert.equal(s.opens.length, 1);
  assert.match(await band(), /open the pane: \/turbo-view$/);
  const closed = await s.hooks['ui.close:turbo-view'](s.$, { id: PANE_ID, origin: { kind: 'person' } }, async () => undefined);
  assert.equal(closed, undefined);
  assert.doesNotMatch(await band(), /open the pane/, 'a pane closed by hand: no hint');
  assert.deepEqual(await prompt('hello'), { text: 'hello' }, 'the prompt goes on unchanged');
  assert.equal(s.opens.length, 1, 'never reopened unasked');
  await s.hooks['command.run:turbo-view'](s.$, { command: 'turbo-view', args: '' });
  await s.settle();
  assert.equal(s.opens.length, 2, '/turbo-view opens it');
  assert.match(await band(), /open the pane/, 'still waiting (a host that places nothing): the hint is back');
  // only the owner's own prompt asks (review r1 m1): a task notification, a peer or a scheduled prompt never opens it
  for (const kind of ['task-notification', 'peer', 'scheduled-trigger', 'sdk']) await prompt('note', kind);
  assert.equal(s.opens.length, 2);
  await prompt('again');
  assert.equal(s.opens.length, 3, 'opened by the owner again: the first prompt asks');
  // once per module life (review r1 m2): a requested open that still waits is not retried on every prompt
  await prompt('and again');
  assert.equal(s.opens.length, 3);
  assert.match(await band(), /open the pane/, 'the hint stays: /turbo-view is the way');
});

test('the active form of every step is there for every /turbo-phase step, in both copies (the pane and lib/view.mjs) and both languages (review r1 m8)', async () => {
  const { TEXT: pane } = await import('../mod/hooks/view-model.mjs');
  const { TEXT: lib } = await import('../lib/view.mjs');
  for (const lang of ['en', 'ru']) {
    assert.deepEqual(Object.keys(pane[lang].now.step), [...STEPS], `pane ${lang}`);
    assert.deepEqual(Object.keys(lib[lang].now.step), [...STEPS], `lib ${lang}`);
  }
});

test('a close during the open is not overwritten, and a hung open never holds the prompt (review r1 m3, m4)', async () => {
  // the open resolves only after the owner closed the pane: still closed, no hint
  let release;
  const s = await shell('race', { placed: [false] });
  s.$.ui.open = () => new Promise((r) => { release = () => r({ isPlaced: false }); });
  s.$.clock.sleep = () => new Promise(() => {});
  const sent = s.hooks['prompt.submit'](s.$, { text: 'hi', origin: { kind: 'composer' } }, async (e) => ({ text: e.text }));
  await s.settle();
  await s.hooks['ui.close:turbo-view'](s.$, { id: PANE_ID, origin: { kind: 'person' } }, async () => undefined);
  release();
  assert.deepEqual(await sent, { text: 'hi' });
  const band = spanText(await s.hooks['ui.render:AbovePrompt'](s.$, { component: 'AbovePrompt' }, async () => null));
  assert.doesNotMatch(band, /open the pane/);
  // an open that never settles: the prompt goes on after the clock's short wait
  const t = await shell('hung', { placed: [false] });
  t.$.ui.open = () => new Promise(() => {});
  t.$.clock.sleep = async () => {};
  assert.deepEqual(await t.hooks['prompt.submit'](t.$, { text: 'go', origin: { kind: 'composer' } }, async (e) => ({ text: e.text })), { text: 'go' });
});

// Stage 4: three lanes in slots: phase 32 in lane 1 (the question is its), phase 33 in lane 2 (calm), the prep of
// phase 35 in lane 3; the next phase 34 waits for 32 (the same files), as the scheduler wrote it.
function lanes3(over = {}, l32 = {}, l33 = {}, l35 = {}) {
  const base = view(over);
  const [first] = base.lanes;
  return {
    ...base,
    lanes: [
      { ...first, key: '32', job: 'phase', slot: 1, ...l32 },
      { ...first, key: '33', job: 'phase', slot: 2, phase: '33', step: 'fanout', launchedAt: '2026-01-01T10:35:00.000Z', elapsedMs: 25 * 60000, plans: { done: 2, total: 4 }, push: null, agents: [agent({ agentId: 'b1', type: 'gsd-code-reviewer', plan: null, task: null, action: { tool: 'Grep', detail: 'x' }, elapsedMs: 180000 })], ...l33 },
      { ...first, key: 'prep-35', job: 'prep', slot: 3, phase: '35', step: 'discuss', launchedAt: '2026-01-01T10:56:00.000Z', elapsedMs: 4 * 60000, plans: null, push: null, agents: [], ...l35 },
    ],
    next: { phase: '34', why: 'areas', waitsFor: ['32'], gate: null },
    ...(Object.hasOwn(over, 'next') ? { next: over.next } : {}),
  };
}

test('the summary line of a run with lanes: lanes, questions, the next phase and why it waits, in words, in both languages', () => {
  const s = (next, over = {}) => runSummary(lanes3({ ...over, next }));
  const ru = (next) => s(next, RU);
  const N = (why, waitsFor = [], gate = null) => ({ phase: '36', why, waitsFor, gate });
  assert.equal(s(N('deps', ['34'])), '3 lanes · 1 question · next: phase 36 waits for phase 34');
  assert.equal(ru(N('deps', ['34'])), '3 полосы · 1 вопрос · следующая: фаза 36 ждёт фазу 34');
  assert.equal(s(N('deps', ['33', '34'])), '3 lanes · 1 question · next: phase 36 waits for phases 33, 34');
  assert.equal(ru(N('deps', ['33', '34'])), '3 полосы · 1 вопрос · следующая: фаза 36 ждёт фазы 33, 34');
  assert.equal(s(N('areas', ['32'])), '3 lanes · 1 question · next: phase 36 waits for phase 32 — they change the same files');
  assert.equal(ru(N('areas', ['32'])), '3 полосы · 1 вопрос · следующая: фаза 36 ждёт фазу 32 — они меняют одни и те же файлы');
  assert.equal(s(N('gates', ['33'], 'prod-deploy')), '3 lanes · 1 question · next: phase 36 waits for phase 33 — both need the deploy');
  assert.equal(ru(N('gates', ['33'], 'owner-signature')), '3 полосы · 1 вопрос · следующая: фаза 36 ждёт фазу 33 — обе используют вашу подпись');
  assert.equal(s(N('gates', ['33'], 'lab-printer')), '3 lanes · 1 question · next: phase 36 waits for phase 33 — both need lab-printer', 'a project gate as written');
  assert.equal(s(N('gates', [], 'owner-live')), '3 lanes · 1 question · next: phase 36 waits its turn for your live check', 'a gate locked by hand: no phase holds it');
  assert.equal(ru(N('gates', [], 'packaged-build')), '3 полосы · 1 вопрос · следующая: фаза 36 ждёт своей очереди на сборку пакета');
  assert.equal(s(N('slots')), '3 lanes · 1 question · next: phase 36 waits for a free lane');
  assert.equal(ru(N('slots')), '3 полосы · 1 вопрос · следующая: фаза 36 ждёт свободную полосу');
  assert.equal(s(N('annotation', ['32'])), '3 lanes · 1 question · next: phase 36 waits until turbo knows which phases can run together');
  assert.equal(ru(N('annotation')), '3 полосы · 1 вопрос · следующая: фаза 36 ждёт, пока turbo разберёт, какие фазы могут идти вместе');
  assert.equal(s(N('merge', ['34'])), '3 lanes · 1 question · next: phase 36 waits for phase 34 to be merged');
  assert.equal(ru(N('merge', ['33', '34'])), '3 полосы · 1 вопрос · следующая: фаза 36 ждёт слияния фаз 33, 34');
  assert.equal(ru(N('merge', ['34'])), '3 полосы · 1 вопрос · следующая: фаза 36 ждёт слияния фазы 34');
  assert.equal(s(N('deps')), '3 lanes · 1 question', 'waiting for nobody named says nothing');
  assert.equal(s(N('mystery', ['34'])), '3 lanes · 1 question', 'a reason this mod does not know says nothing');
  assert.equal(s(null, { questions: [] }), '3 lanes');
  assert.deepEqual([TEXT.ru.lanesCount(2), TEXT.ru.lanesCount(5), TEXT.ru.lanesCount(21), TEXT.ru.questionsCount(3), TEXT.en.lanesCount(1), TEXT.en.questionsCount(2)], ['2 полосы', '5 полос', '21 полоса', '3 вопроса', '1 lane', '2 questions']);
  assert.deepEqual([TEXT.en.lane(2), TEXT.en.laneHead(2), TEXT.ru.lane(2), TEXT.ru.laneHead(2), TEXT.en.job.prep('discussion'), TEXT.ru.job.annotate], ['lane 2', 'Lane 2', 'полоса 2', 'Полоса 2', 'getting ready ahead: discussion', 'разбирает, какие фазы могут идти вместе']);
});

const CARD = (where) => ['│ you can answer ahead — the phase is not waiting', `│ Deploy after green CI? (${where})`, '│   [1. Yes, by the gate]  [2. Stop]', '│   [Your own answer…]'];
const LANE32 = ['  Now: writing code for 2 plans at once', '  last activity 10s ago', '  Executor · plan 32-07, task 2 · editing lib/x.mjs · 6m', '  Executor · plan 32-08 · running tests · 2m', '  ⚠️ Verifier silent for 16m', '  1 more helper finished'];

// two or more phase lanes: each lane's steps on one line under its own
const AT_EXECUTE = '  ✓ freshness check  ✓ discussion  ✓ planning prep  ✓ planning  ▶ running plans  · quality checks  · fixes  · final check  · acceptance  · wrap-up';
const AT_FANOUT = '  ✓ freshness check  ✓ discussion  ✓ planning prep  ✓ planning  ✓ running plans  ▶ quality checks  · fixes  · final check  · acceptance  · wrap-up';

test('two lanes: the verdict, the summary line, a block per lane with its steps on one line, the questions with their lane, the owner\'s needs; no list of steps', () => {
  const two = { ...lanes3(), lanes: lanes3().lanes.slice(0, 2) };
  assert.deepEqual(lines(two), [
    'Run — needs your answer (1)',
    '2 lanes · 1 question · next: phase 34 waits for phase 32 — they change the same files',
    'Phase 32 · lane 1 — running plans · 5 of 9 plans done · 1h 12m',
    AT_EXECUTE,
    ...LANE32,
    'Phase 33 · lane 2 — quality checks · 2 of 4 plans done · 25m',
    AT_FANOUT,
    '  Now: reviewing the code',
    '  last activity 10s ago',
    '  Reviewer · searching the code · 3m',
    '',
    'Needs your answer (1):',
    ...CARD('plan 32-09, task 3 · lane 1'),
    '',
    'What comes next:',
    '  You can answer the question above ahead',
    '',
    'Latest changes in this folder (not in the lanes): 1 fix, 1 test change · latest 12m ago',
    '',
    'Supervisor running · phases 32–34',
  ]);
});

test('more than two lanes: a calm lane is its line and its steps, a calm prep its line, the lane with the question is open; in Russian too (Review Focus 5)', () => {
  assert.deepEqual(lines(lanes3()), [
    'Run — needs your answer (1)',
    '3 lanes · 1 question · next: phase 34 waits for phase 32 — they change the same files',
    'Phase 32 · lane 1 — running plans · 5 of 9 plans done · 1h 12m',
    AT_EXECUTE,
    ...LANE32,
    'Phase 33 · lane 2 — quality checks · 2 of 4 plans done · 25m',
    AT_FANOUT,
    'Phase 35 · lane 3 — getting ready ahead: discussion · 4m',
    '',
    'Needs your answer (1):',
    ...CARD('plan 32-09, task 3 · lane 1'),
    '',
    'What comes next:',
    '  You can answer the question above ahead',
    '',
    'Latest changes in this folder (not in the lanes): 1 fix, 1 test change · latest 12m ago',
    '',
    'Supervisor running · phases 32–34',
  ]);
  assert.deepEqual(lines(lanes3(RU)), [
    'Прогон — нужен ваш ответ (1)',
    '3 полосы · 1 вопрос · следующая: фаза 34 ждёт фазу 32 — они меняют одни и те же файлы',
    'Фаза 32 · полоса 1 — выполняются планы · 5 из 9 планов готово · 1 ч 12 мин',
    '  ✓ проверка актуальности  ✓ обсуждение  ✓ подготовка к планированию  ✓ планирование  ▶ выполняются планы  · проверки качества  · исправления  · финальная проверка  · приёмка  · завершение',
    '  Сейчас: пишет код по 2 планам сразу',
    '  последнее действие 10 с назад',
    '  Исполнитель · план 32-07, задача 2 · правит lib/x.mjs · 6 мин',
    '  Исполнитель · план 32-08 · запустил тесты · 2 мин',
    '  ⚠️ Проверяющий молчит 16 мин',
    '  ещё 1 помощник закончил',
    'Фаза 33 · полоса 2 — проверки качества · 2 из 4 планов готово · 25 мин',
    '  ✓ проверка актуальности  ✓ обсуждение  ✓ подготовка к планированию  ✓ планирование  ✓ выполняются планы  ▶ проверки качества  · исправления  · финальная проверка  · приёмка  · завершение',
    'Фаза 35 · полоса 3 — готовится заранее: обсуждение · 4 мин',
    '',
    'Нужен ваш ответ (1):',
    '│ можно ответить заранее — фаза не стоит',
    '│ Deploy after green CI? (план 32-09, задача 3 · полоса 1)',
    '│   [1. Yes, by the gate]  [2. Stop]',
    '│   [Свой ответ…]',
    '',
    'Что дальше:',
    '  На вопрос выше можно ответить заранее',
    '',
    'Последние изменения в этой папке (не в полосах): 1 исправление, 1 правка тестов · последнее 12 мин назад',
    '',
    'Супервизор работает · фазы 32–34',
  ]);
  const calm3 = lanes3({ questions: [] }, { agents: [agent()] });
  assert.deepEqual(lines(calm3), [
    'Run — all fine',
    '3 lanes · next: phase 34 waits for phase 32 — they change the same files',
    'Phase 32 · lane 1 — running plans · 5 of 9 plans done · 1h 12m',
    AT_EXECUTE,
    'Phase 33 · lane 2 — quality checks · 2 of 4 plans done · 25m',
    AT_FANOUT,
    'Phase 35 · lane 3 — getting ready ahead: discussion · 4m',
    '',
    'What comes next:',
    '  Nothing needed from you now',
    '',
    'Latest changes in this folder (not in the lanes): 1 fix, 1 test change · latest 12m ago',
    '',
    'Supervisor running · phases 32–34',
  ]);
});

test('a lane opens where a warning is: red CI, a stop, a silent lane while the supervisor runs; a done lane stays one line, a held one its line and its steps, ■ where it waits', () => {
  const after = (v, head, n) => { const l = lines(v); const i = l.indexOf(head); assert.ok(i >= 0, `${head}\n${l.join('\n')}`); return l.slice(i + 1, i + 1 + n); };
  const red = lanes3({ questions: [] }, { agents: [agent()] }, { push: { outcome: 'pushed', sha: 'b2c3d4e', ci: 'red' }, ci: { fixes: 1, rounds: 2 } });
  assert.deepEqual(after(red, 'Phase 33 · lane 2 — quality checks · 2 of 4 plans done · 25m', 4), [AT_FANOUT, '  Now: fixing the red CI — attempt 1 of 2', '  last activity 10s ago', '  Reviewer · searching the code · 3m']);
  const stopped = lanes3({ questions: [] }, { agents: [agent()] }, { status: 'needs-owner', reason: 'tests fail after 3 fix rounds' });
  assert.deepEqual(after(stopped, 'Phase 33 · lane 2 stopped — waits for your decision · step: quality checks · 2 of 4 plans done · 24m', 4), [AT_FANOUT.replace('▶', '■'), '  last activity 10s ago', '  Reason: tests fail after 3 fix rounds', '  Reviewer · searching the code · 3m']);
  const quiet = lanes3({ questions: [] }, { agents: [agent()] }, { quiet: true });
  assert.deepEqual(after(quiet, 'Phase 33 · lane 2 — quality checks · 2 of 4 plans done · 25m', 2), [AT_FANOUT, '  Now: reviewing the code']);
  const held = lanes3({ questions: [], supervisor: STOPPED_SUP }, { agents: [agent()] }, { quiet: true });
  assert.deepEqual(lines(held).slice(0, 7), ['Run — supervisor not running', '3 lanes · next: phase 34 waits for phase 32 — they change the same files', 'Phase 32 · lane 1 stopped at step: plan execution · 5 of 9 plans done · 1h 11m', AT_EXECUTE.replace('▶', '■'), 'Phase 33 · lane 2 stopped at step: quality checks · 2 of 4 plans done · 24m', AT_FANOUT.replace('▶', '■'), 'Phase 35 · lane 3 stopped at step: discussion · 3m']);
  const done = lanes3({ questions: [] }, { agents: [agent()], status: 'done', step: null });
  assert.equal(lines(done)[2], 'Phase 32 · lane 1 done · 5 of 9 plans done · took 1h 11m');
  assert.equal(lines(done)[3], 'Phase 33 · lane 2 — quality checks · 2 of 4 plans done · 25m', 'a done lane is one line');
});

test('an annotate lane has a lane head, no phase, no steps; a single lane in a slot names its lane; a v0.3 lane draws as before', () => {
  const ann = lanes3({ questions: [] }, { agents: [agent()] }, {}, { key: 'annotate', job: 'annotate', phase: null, step: null });
  assert.equal(lines(ann)[6], 'Lane 3 — working out which phases can run together · 4m');
  assert.ok(!lines(ann).join('\n').includes('null'));
  assert.equal(lines(lanes3(RU, {}, {}, { key: 'annotate', job: 'annotate', phase: null, step: null }))[12], 'Полоса 3 — разбирает, какие фазы могут идти вместе · 4 мин');
  assert.equal(currentAction(ann, ann.lanes[2]), null, 'an annotate lane says what it does in its line');
  assert.deepEqual(phaseSteps(ann.lanes[2]), []);
  assert.equal(whatNext(ann, ann.lanes[2]), null);
  const single = view({}, { key: '32', job: 'phase', slot: 2 });
  assert.equal(lines(single)[0], 'Phase 32 · lane 2 — running plans · 5 of 9 plans done · 1h 12m · needs your answer (1)');
  assert.ok(lines(single).includes('│ Deploy after green CI? (plan 32-09, task 3 · lane 2)'));
  assert.ok(lines(single).includes('Phase steps:'), 'one lane keeps its steps');
  assert.equal(lines(view())[0], 'Phase 32 — running plans · 5 of 9 plans done · 1h 12m · needs your answer (1)');
});

test('a checkout lane (slot 0, L1 reconcile R1) draws exactly as v0.3: no lane named, its card neither', () => {
  assert.deepEqual(lines(view({}, { key: '32', job: 'phase', slot: 0 })), lines(view()));
});

test('the band lists up to two lanes and counts them past two; a prep or annotate lane says what it does; a lane in a slot reads as before (Review Focus 5)', () => {
  const l3 = lanes3();
  assert.equal(bandLine({ ...l3, lanes: l3.lanes.slice(0, 2) }), 'turbo · phase 32: running plans 5/9 · phase 33: quality checks 2/4 · ❓ 1 question waits for you · CI ✓');
  assert.equal(bandLine(l3), 'turbo · 3 lanes · ❓ 1 question waits for you · CI ✓');
  assert.equal(bandLine(lanes3({ questions: [] }, { agents: [agent()] })), 'turbo · 3 lanes · all fine · CI ✓');
  assert.equal(bandLine(lanes3(RU)), 'turbo · 3 полосы · ❓ 1 вопрос ждёт вас · CI ✓');
  assert.equal(bandLine({ ...l3, lanes: [l3.lanes[0], l3.lanes[2]] }), 'turbo · phase 32: running plans 5/9 · phase 35: getting ready ahead: discussion · ❓ 1 question waits for you · CI ✓');
  const ann = { ...l3, lanes: [l3.lanes[0], { ...l3.lanes[2], key: 'annotate', job: 'annotate', phase: null, step: null }] };
  assert.equal(bandLine(ann), 'turbo · phase 32: running plans 5/9 · lane 3: working out which phases can run together · ❓ 1 question waits for you · CI ✓');
  assert.ok(!bandLine({ ...ann, supervisor: STOPPED_SUP }).includes('null'), bandLine({ ...ann, supervisor: STOPPED_SUP }));
  assert.equal(bandLine(view({}, { slot: 1, job: 'phase', key: '32' })), 'turbo · phase 32: running plans 5/9 · ❓ 1 question waits for you · CI ✓');
});

test('toasts with lanes: only phase lanes speak; a slot lane that left is done only after it said ready; never "Phase null" (Review Focus 1, 4)', () => {
  const p3 = lanes3({ questions: [] }, { agents: [agent()] });
  const [l32, l33, prep] = p3.lanes;
  assert.deepEqual(toastsFor(p3, { ...p3, lanes: [l32, l33] }), [], 'a prep lane that ends says nothing');
  assert.deepEqual(toastsFor(p3, { ...p3, lanes: [l32, l33, { ...prep, status: 'done' }] }), []);
  assert.deepEqual(toastsFor(p3, { ...p3, lanes: [l32, prep] }), [], 'released while running (failed, abandoned): not done');
  const ready = { ...p3, lanes: [l32, { ...l33, status: 'ready' }, prep] };
  assert.deepEqual(toastsFor(p3, ready), [], 'ready: its merge goes on');
  assert.deepEqual(toastsFor(ready, { ...p3, lanes: [l32, prep] }), ['Phase 33 done'], 'merged and released after ready');
  const both = { ...p3, lanes: [{ ...l32, status: 'ready' }, { ...l33, status: 'ready' }, prep] };
  assert.deepEqual(toastsFor(both, { ...p3, lanes: [prep] }), ['Phase 32 done', 'Phase 33 done'], 'two in one read, once each');
  const seen = diffViews(both, { ...p3, lanes: [prep] }).seen;
  assert.deepEqual(diffViews({ ...p3, lanes: [prep] }, { ...p3, lanes: [prep] }, seen).toasts, [], 'and never again');
  // v0.3 and the main checkout (slot 0): a lane the same supervisor cleared is a phase done, as before
  const legacy = view({ questions: [] }, { agents: [agent()] });
  assert.deepEqual(toastsFor(legacy, { ...legacy, lanes: [] }), ['Phase 32 done']);
  const checkout = view({ questions: [] }, { agents: [agent()], key: '32', job: 'phase', slot: 0 });
  assert.deepEqual(toastsFor(checkout, { ...checkout, lanes: [] }), ['Phase 32 done']);
  const ann = { ...p3, lanes: [l32, { ...prep, key: 'annotate', job: 'annotate', phase: null, step: null }] };
  assert.deepEqual(toastsFor(ann, { ...ann, lanes: [l32, { ...ann.lanes[1], status: 'failed' }] }), []);
  assert.deepEqual(toastsFor(p3, { ...p3, lanes: [l32, { ...l33, status: 'needs-owner', reason: 'a live check' }, prep] }), ['Phase 33 stopped — needs your answer: a live check']);
  const all = toastsFor(p3, { ...p3, lanes: [] }).concat(toastsFor(ann, { ...ann, lanes: [] }));
  assert.ok(!all.join('\n').includes('null'), all.join('\n'));
});

// Review fixes (L4 final review)
test('review C1: a slot lane released while running says nothing, also when seen is carried across reads as register.mjs carries it', () => {
  const p3 = lanes3({ questions: [] }, { agents: [agent()] });
  const [l32, l33, prep] = p3.lanes;
  const carry = (...views) => views.reduce((acc, v) => { const r = diffViews(acc.prev, v, acc.seen); return { prev: v, seen: r.seen, toasts: r.toasts }; }, { prev: null, seen: undefined, toasts: [] });
  assert.deepEqual(carry(p3, p3, { ...p3, lanes: [l32, prep] }).toasts, []);
  const ready = { ...p3, lanes: [l32, { ...l33, status: 'ready' }, prep] };
  assert.deepEqual(carry(p3, p3, ready, { ...p3, lanes: [l32, prep] }).toasts, ['Phase 33 done']);
});

test('review I1 (reconcile R12): the annotate card is "lane markup", in the pane, the toast and both languages; its lane opens', () => {
  const ann = { key: 'annotate', job: 'annotate', phase: null, step: null };
  const q = { id: 'm1', phase: 'annotate', plan: null, task: null, kind: 'decision', question: 'Remove the relaxed dependencies?', options: [{ label: 'Remove all', recommended: true }, { label: 'Leave as is' }], allowOther: true, state: 'open', rev: 1 };
  const v = lanes3({ questions: [q] }, { agents: [agent()] }, {}, ann);
  const l = lines(v);
  assert.ok(l.includes('│ Remove the relaxed dependencies? (lane markup)'), l.join('\n'));
  assert.ok(!l.join('\n').includes('annotate'), l.join('\n'));
  const i = l.indexOf('Lane 3 — working out which phases can run together · 4m');
  assert.ok(i > 0 && l[i + 1].startsWith('  '), 'the markup lane opens where its question is');
  assert.ok(lines({ ...v, ...RU }).includes('│ Remove the relaxed dependencies? (разметка полос)'));
  assert.deepEqual(toastsFor({ ...v, questions: [] }, v), ['New question (lane markup): “Remove the relaxed dependencies?”']);
  assert.deepEqual(toastsFor({ ...v, ...RU, questions: [] }, { ...v, ...RU }), ['Новый вопрос (разметка полос): «Remove the relaxed dependencies?»']);
});

test('review I2: a lane the supervisor stopped alone says so, opens, sets the verdict and what is needed', () => {
  const v = lanes3({ questions: [] }, { agents: [agent()] }, { halted: { why: 'missing', at: '2026-01-01T10:50:00.000Z' } });
  const l = lines(v);
  assert.equal(l[0], 'Run — a lane stopped — the other lanes go on');
  const i = l.indexOf('Phase 33 · lane 2 stopped — the other lanes go on · step: quality checks · 2 of 4 plans done · 24m');
  assert.ok(i > 0 && l[i + 1].startsWith('  '), l.join('\n'));
  assert.ok(l.includes('  Needed from you: a stopped lane waits for you to resume it'), l.join('\n'));
  assert.ok(lines({ ...v, ...RU }).includes('Фаза 33 · полоса 2 остановилась — остальные полосы идут дальше · шаг: проверки качества · 2 из 4 планов готово · 24 мин'));
  assert.equal(bandLine({ ...v, lanes: v.lanes.slice(0, 2) }), 'turbo · phase 32: running plans 5/9 · phase 33 stopped — the other lanes go on · CI ✓');
});

test('review I3: a lane that finished and is being merged is calm: its own words, its line and its steps, never silent', () => {
  const v = lanes3({ questions: [] }, { agents: [agent()] }, { status: 'ready', step: null, quiet: true, agents: [] });
  const l = lines(v);
  assert.equal(l[0], 'Run — all fine');
  const i = l.indexOf('Phase 33 · lane 2 done — being merged into the main branch · 2 of 4 plans done · 24m');
  assert.ok(i > 0, l.join('\n'));
  assert.deepEqual(l.slice(i + 1, i + 3), [AT_FANOUT.replace(/[▶·]/g, '✓'), 'Phase 35 · lane 3 — getting ready ahead: discussion · 4m']);
  assert.ok(lines({ ...v, ...RU }).includes('Фаза 33 · полоса 2 готова — вливается в основную ветку · 2 из 4 планов готово · 24 мин'));
  const prepped = lanes3({ questions: [] }, { agents: [agent()] }, {}, { status: 'prepped', step: null });
  assert.ok(lines(prepped).includes('Phase 35 · lane 3 done — being merged into the main branch · 3m'), lines(prepped).join('\n'));
});

test('v0.9.2: a lane merged into the main branch whose close is still owed says so, never «being merged»', () => {
  // a live run, phase 37: merged, GSD refused phase.complete, the lane record stayed `ready` (closeOwed from the merge record)
  const v = lanes3({ questions: [] }, { agents: [agent()] }, { status: 'ready', closeOwed: true, step: null, quiet: true, agents: [] });
  const l = lines(v);
  assert.ok(l.includes('Phase 33 · lane 2 merged into the main branch — the phase still has to be closed · 2 of 4 plans done · 24m'), l.join('\n'));
  assert.ok(!l.some((x) => /being merged/.test(x)), l.join('\n'));
  assert.ok(lines({ ...v, ...RU }).includes('Фаза 33 · полоса 2 влита в основную ветку — осталось закрыть фазу · 2 из 4 планов готово · 24 мин'), lines({ ...v, ...RU }).join('\n'));
});

test('review M8: a lone prep lane draws no phase chain and no phase steps, only what is needed from the owner', () => {
  const l = lines(view({}, { key: 'prep-35', job: 'prep', slot: 1, phase: '35', step: 'discuss', plans: null }));
  assert.equal(l[0], 'Phase 35 · lane 1 — getting ready ahead: discussion · 1h 12m · needs your answer (1)');
  assert.ok(!l.includes('Phase steps:'), l.join('\n'));
  const i = l.indexOf('What comes next:');
  assert.deepEqual(l.slice(i, i + 3), ['What comes next:', '  You can answer the question above ahead', '']);
});

test('review M3: more than three phases waited for end with …; a gate wait without a gate says nothing', () => {
  const s = (next) => runSummary(lanes3({ questions: [], next }));
  assert.equal(s({ phase: '36', why: 'deps', waitsFor: ['31', '32', '33', '34'] }), '3 lanes · next: phase 36 waits for phases 31, 32, 33, …');
  assert.equal(s({ phase: '36', why: 'gates', waitsFor: [], gate: null }), '3 lanes');
});

test('F4: a lane being merged shows its merge step as now, never "stopped here"; one the supervisor does not merge (not running) waits there', () => {
  const ready = calm({}, { key: '32', job: 'phase', slot: 1, status: 'ready', step: 'integrate', plans: { done: 9, total: 9 }, agents: [] });
  const l = lines(ready);
  assert.ok(l.includes('  ▶ merge into main — now'), l.join('\n'));
  assert.ok(!l.some((x) => x.includes('stopped here')), l.join('\n'));
  assert.ok(lines({ ...ready, ...RU }).includes('  ▶ слияние с основной веткой — сейчас'));
  assert.equal(textNode(render(ready), '▶ merge into main').props.bold, true);
  const away = lines({ ...ready, supervisor: STOPPED_SUP });
  assert.ok(away.includes('  ■ merge into main — stopped here'), away.join('\n'));
  assert.equal(textNode(render({ ...ready, supervisor: STOPPED_SUP }), '■ merge into main').props.color, 'warning');
});

test('the last phase of a run without a range ends the chain with the end of the run (supervisor.json remaining), else the next phase', () => {
  const next = (v) => whatNext(v, v.lanes[0]).chain;
  const open = { range: null };
  assert.equal(next(calm({ ...open, remaining: ['32'] }, { step: 'close' })), 'end of the run');
  assert.equal(next(calm({ ...open, remaining: ['32'], ...RU }, { step: 'uat' })), 'завершение → конец прогона');
  assert.equal(next(calm({ ...open, remaining: ['32', '33'] }, { step: 'close' })), 'next phase');
  assert.equal(next(calm(open, { step: 'close' })), 'next phase', 'a view without remaining (an older supervisor) says what it did');
  assert.equal(next(calm({ range: { from: '30', to: null }, remaining: ['32'] }, { step: 'close' })), 'end of the run');
});

test('an attended phase (turbo-run attend N) is in the owner\'s session: a neutral line wins over its lane\'s stop, silence and age; no "needed from you", no red', () => {
  const lane = { status: 'needs-owner', reason: 'checkpoint 32-10 Task 2', quiet: true, lastAt: '2026-01-01T10:01:00.000Z', agents: [agent({ state: 'quiet', lastAt: '2026-01-01T10:01:00.000Z' })] };
  const v = calm({ supervisor: STOPPED_SUP, attended: ['32'] }, lane);
  const l = lines(v);
  assert.equal(l[0], 'Phase 32 is running in your session · 5 of 9 plans done', 'the step is the stopped lane\'s: no step on the line');
  assert.ok(!l.some((x) => /last activity|silent|Reason|Executor|stopped|Needed from you/.test(x)), l.join('\n'));
  assert.ok(l.includes('  Nothing needed from you now'), l.join('\n'));
  assert.ok(!l.some((x) => /Phase steps|— now|→/.test(x)), 'no steps or chain from the stopped lane\'s step');
  assert.deepEqual([verdict(v).kind, verdict(v).tone], ['attended', 'plain']);
  assert.deepEqual(bandStyle(v), {});
  assert.equal(textNode(render(v), 'Phase 32').children[0].props.color, undefined);
  assert.equal(bandLine(v), 'turbo · phase 32 is running in your session · CI ✓');
  const ru = lines({ ...v, ...RU });
  assert.equal(ru[0], 'Фаза 32 идёт у вас в этой сессии · 5 из 9 планов готово');
  assert.ok(!ru.some((x) => /Нужны вы|остановилась|последнее действие|тишина|молчит|не работает/.test(x)), ru.join('\n'));
  assert.equal(bandLine({ ...v, ...RU }), 'turbo · фаза 32 идёт у вас в этой сессии · CI ✓');
  // attend stopped the supervisor (checkout mode): paused for the sitting, not down
  assert.equal(l.at(-1), 'Supervisor paused: phase 32 is running in your session · phases 32–34');
  assert.equal(ru.at(-1), 'Супервизор на паузе: фаза 32 идёт у вас в сессии · фазы 32–34');
  assert.equal(textNode(render(v), 'Supervisor paused').props.color, undefined);
  // its own questions are the sitting's, asked in the owner's session: not in the pane, the band or the count
  assert.equal(bandLine({ ...v, ...RU, questions: view().questions }), 'turbo · фаза 32 идёт у вас в этой сессии · CI ✓');
  // slots mode: the other lanes are judged as ever; the attended one neither alarms nor hides them
  const two = { ...lanes3({ questions: [], attended: ['33'] }, { agents: [agent()] }, lane), lanes: lanes3({}, { agents: [agent()] }, lane).lanes.slice(0, 2) };
  assert.equal(verdict(two).kind, 'fine');
  const tl = lines(two);
  assert.ok(tl.includes('Phase 33 · lane 2 is running in your session · 2 of 4 plans done'), tl.join('\n'));
  // another lane goes on: a supervisor that does not run is down, whatever the sitting
  assert.equal(lines({ ...two, supervisor: STOPPED_SUP }).at(-1), 'Supervisor not running · phases 32–34');
  assert.ok(!tl.some((x) => /Needed from you/.test(x)), tl.join('\n'));
  assert.equal(bandLine(two), 'turbo · phase 32: running plans 5/9 · phase 33 is running in your session · all fine · CI ✓');
  const failed = { ...two, lanes: [{ ...two.lanes[0], status: 'failed' }, two.lanes[1]] };
  assert.equal(verdict(failed).kind, 'failed', 'an attended phase never hides another lane\'s failure');
  // three lanes: the attended lane is calm, one line
  const three = lanes3({ questions: [], attended: ['33'] }, { agents: [agent()] }, lane);
  const i = lines(three).findIndex((x) => x.startsWith('Phase 33 · lane 2 is running in your session'));
  assert.ok(i > 0 && !lines(three)[i + 1].startsWith('  '), lines(three).join('\n'));
});

test('gap planning: a lane past its planning whose planner works again says so in its line, the band and Now; planning itself stays planning', () => {
  const planner = agent({ agentId: 'p1', type: 'gsd-planner', plan: null, task: null, description: 'Plan Phase 32 gap closure', action: { tool: 'Write', detail: '32-10-PLAN.md' } });
  const v = calm({}, { step: 'execute', plans: { done: 9, total: 9 }, agents: [planner] });
  assert.equal(lines(v)[0], 'Phase 32 — planning gap fixes · 9 of 9 plans done · 1h 12m · all fine');
  assert.equal(lines(v)[1], '  Now: writing plans to close the gaps the checks found');
  assert.equal(bandLine(v), 'turbo · phase 32: planning gap fixes 9/9 · all fine · CI ✓');
  assert.equal(bandLine({ ...v, ...RU }), 'turbo · фаза 32: планирование доработок 9/9 · всё в порядке · CI ✓');
  assert.equal(currentAction({ ...v, ...RU }, v.lanes[0]).text, 'пишет планы доработок по итогам проверки');
  // the plan checker of the gap plans: still gap planning; Now says what it does
  const checker = calm({}, { step: 'uat', agents: [agent({ agentId: 'c1', type: 'gsd-plan-checker', plan: null, task: null })] });
  assert.equal(bandLine(checker), 'turbo · phase 32: planning gap fixes 5/9 · all fine · CI ✓');
  assert.equal(currentAction(checker, checker.lanes[0]).text, 'checking the plans');
  // the plan step, a finished planner, a prep lane: as before
  assert.equal(bandLine(calm({}, { step: 'plan', agents: [planner] })), 'turbo · phase 32: planning 5/9 · all fine · CI ✓');
  assert.equal(bandLine(calm({}, { step: 'execute', agents: [{ ...planner, state: 'completed' }] })), 'turbo · phase 32: running plans 5/9 · all fine · CI ✓');
});

test('an attended phase\'s questions are the sitting\'s (journal 15:34Z): hidden in the pane, its count, the band and the toasts until attend N --done; never "the phase waits"; beside finished lanes it is not "done"', () => {
  const ask = { id: 'ask-2', phase: '32', kind: 'decision', question: 'Run the live check now?', options: [{ label: 'Yes' }, { label: 'Later' }], stopped: true, state: 'open', rev: 1 };
  const v = calm({ supervisor: STOPPED_SUP, attended: ['32'], questions: [ask] }, { status: 'needs-owner', reason: 'owner question ask-2' });
  const l = lines(v);
  assert.ok(!l.some((x) => /waits for this answer|Needed from you|Needs your answer|Run the live check|answer ahead/.test(x)), l.join('\n'));
  assert.ok(l.includes('  Nothing needed from you now'), l.join('\n'));
  assert.equal(controls(render(v)).length, 0, 'no buttons');
  assert.equal(verdict(v).kind, 'attended');
  // another phase's question stays, and counts
  const other = { ...ask, id: 'q9', phase: '34', stopped: false };
  const both = calm({ supervisor: STOPPED_SUP, attended: ['32'], questions: [ask, other] }, { status: 'needs-owner' });
  assert.ok(lines(both).includes('Needs your answer (1):'), lines(both).join('\n'));
  assert.equal(bandLine(both), 'turbo · phase 32 is running in your session · ❓ 1 question waits for you · CI ✓');
  // the hand-back brings the question back (a toast says so); while attended it raises none
  assert.deepEqual(toastsFor(calm({ attended: ['32'], questions: [] }), calm({ attended: ['32'], questions: [ask] })), []);
  assert.deepEqual(toastsFor(calm({ attended: ['32'], questions: [ask] }), calm({ attended: [], questions: [ask] })), ['New question (phase 32): “Run the live check now?”']);
  // the stopped lane's record raises no "stopped — needs your answer" toast for an attended phase
  assert.deepEqual(toastsFor(calm({ attended: ['32'] }), calm({ attended: ['32'] }, { status: 'needs-owner', reason: 'checkpoint 32-13 Task 2' })), []);
  assert.equal(toastsFor(calm({}), calm({}, { status: 'needs-owner', reason: 'x' })).length, 1);
  const two = { ...lanes3({ attended: ['33'], questions: [{ ...ask, phase: '33' }] }, { status: 'done', step: null }, { status: 'needs-owner' }), lanes: lanes3({}, { status: 'done', step: null }, { status: 'needs-owner' }).lanes.slice(0, 2) };
  assert.ok(!lines(two).some((x) => /waits for this answer|Needed from you|Needs your answer/.test(x)), lines(two).join('\n'));
  assert.deepEqual([verdict(two).kind, verdict(two).text], ['attended', 'phase 33 is running in your session']);
  assert.equal(verdict({ ...two, ...RU }).text, 'фаза 33 идёт у вас в этой сессии');
});

test('an attended phase shows its sitting (lane.sitting, the owner\'s session): what it does now, its last activity and helpers at work, calm whatever the silence; nothing of the stopped lane; no sitting known: the neutral line alone', () => {
  const stopped = { status: 'needs-owner', reason: 'checkpoint 32-10 Task 2', quiet: true, step: 'fix', lastAt: '2026-01-01T10:01:00.000Z', agents: [agent({ state: 'quiet', lastAt: '2026-01-01T10:01:00.000Z' })] };
  const sit = (over) => calm({ supervisor: STOPPED_SUP, attended: ['32'] }, { ...stopped, ...over });
  // its executor at work: Now counts it, the helper row is drawn, the last activity is the session's
  const exec = sit({ lastAt: '2026-01-01T10:59:30.000Z', sitting: { sessionId: 'owner-1', action: { tool: 'Agent', detail: 'Execute plan 13 of phase 32' } }, agents: [agent({ plan: '32-13', task: '1' })] });
  assert.deepEqual(lines(exec).slice(0, 4), [
    'Phase 32 is running in your session · 5 of 9 plans done',
    '  Now: writing code for a plan',
    '  last activity 10s ago',
    '  Executor · plan 32-13, task 1 · editing lib/x.mjs · 6m',
  ]);
  assert.equal(textNode(render(exec), 'last activity').props.dimColor, true);
  // its own last action while it works; a silent sitting (the owner thinks, or is away): its age alone, dim, no alarm
  const own = sit({ lastAt: '2026-01-01T10:59:00.000Z', sitting: { sessionId: 'owner-1', action: { tool: 'Bash', detail: 'node scripts/live-check.mjs' } }, agents: [] });
  assert.deepEqual(lines({ ...own, ...RU }).slice(1, 3), ['  Сейчас: выполняет команду: node scripts/live-check.mjs', '  последнее действие 1 мин назад']);
  const idle = sit({ lastAt: '2026-01-01T10:20:00.000Z', sitting: { sessionId: 'owner-1', action: null }, agents: [agent({ state: 'completed', lastAt: '2026-01-01T10:15:00.000Z' })] });
  assert.deepEqual(lines({ ...idle, ...RU }).slice(1, 2), ['  последнее действие 40 мин назад']);
  assert.ok(!lines({ ...idle, ...RU }).some((x) => /тишина|молчит|Нужны вы|Сейчас|закончил/.test(x)), lines({ ...idle, ...RU }).join('\n'));
  assert.equal(textNode(render({ ...idle, ...RU }), 'последнее действие').props.dimColor, true);
  assert.deepEqual([verdict(idle).kind, bandStyle(idle)], ['attended', {}]);
  // the sitting's gap planner: Now names it; the band stays neutral
  const gap = sit({ step: 'uat', sitting: { sessionId: 'owner-1', action: null }, agents: [agent({ type: 'gsd-planner', plan: null, task: null })] });
  assert.equal(lines(gap)[1], '  Now: writing plans to close the gaps the checks found');
  assert.equal(bandLine(gap), 'turbo · phase 32 is running in your session · CI ✓');
  // no sitting in the view (an older turbo-run, or a session not known): the stopped lane's life is never drawn
  assert.ok(!lines(sit({})).some((x) => x.startsWith('  ')  && !/Nothing needed|→|✓|▶|·/.test(x)), lines(sit({})).join('\n'));
  assert.equal(lines(sit({}))[1], '');
});

test('review: a paused or cut-off sitting keeps its hidden questions in sight (lane.sitting.questions): a dim line with how to go on, never a green "nothing needed"; its question to the owner in flight says so; unknown tools read as working', () => {
  const paused = calm({ supervisor: STOPPED_SUP, attended: ['32'] }, { status: 'needs-owner', lastAt: null, agents: [], sitting: { sessionId: null, action: null, questions: 2 } });
  const ru = lines({ ...paused, ...RU });
  assert.equal(ru[1], '  2 вопроса фазы — в вашей сессии · продолжить: /turbo-autonomous attend 32 · вернуть фазу: turbo-run attend 32 --done');
  assert.equal(textNode(render({ ...paused, ...RU }), '2 вопроса фазы').props.dimColor, true);
  assert.ok(ru.includes('  Вопросы фазы (2) ждут вас в вашей сессии') && !ru.some((x) => /ничего не нужно|Нужны вы/.test(x)), ru.join('\n'));
  assert.equal(textNode(render({ ...paused, ...RU }), 'Вопросы фазы (2)').props.color, undefined, 'plain, not red, not green');
  assert.equal(whatNext(paused, paused.lanes[0]).chain, null);
  // its session asks the owner now
  const asking = calm({ supervisor: STOPPED_SUP, attended: ['32'] }, { status: 'needs-owner', lastAt: '2026-01-01T10:59:00.000Z', agents: [], sitting: { sessionId: 'o1', action: { tool: 'AskUserQuestion', detail: 'Go?' }, questions: 0 } });
  const ra = lines({ ...asking, ...RU });
  assert.equal(ra[1], '  Сейчас: ждёт вашего ответа в сессии');
  assert.ok(ra.includes('  Ваша сессия ждёт вашего ответа') && !ra.some((x) => /ничего не нужно|AskUserQuestion/.test(x)), ra.join('\n'));
  // a tool without words (an MCP tool, say): the generic word, never its raw name
  const mcp = calm({ supervisor: STOPPED_SUP, attended: ['32'] }, { status: 'needs-owner', lastAt: '2026-01-01T10:59:00.000Z', agents: [], sitting: { sessionId: 'o1', action: { tool: 'mcp__db__query', detail: 'select 1' }, questions: 0 } });
  assert.equal(lines(mcp)[1], '  Now: working');
  assert.ok(lines(mcp).includes('  Nothing needed from you now'));
  // slots mode: the run's needs say it too
  const two = { ...lanes3({ questions: [], attended: ['33'] }, { agents: [agent()] }, { sitting: { sessionId: null, action: null, questions: 1 } }), lanes: lanes3({}, { agents: [agent()] }, { sitting: { sessionId: null, action: null, questions: 1 } }).lanes.slice(0, 2) };
  assert.ok(lines(two).includes("  The phase's questions (1) wait for you in your session"), lines(two).join('\n'));
  // the supervisor line: an annotate lane or a finished lane beside the sitting does not make the supervisor "not running"
  const withDone = { ...paused, lanes: [paused.lanes[0], { ...paused.lanes[0], phase: '31', status: 'done' }, { ...paused.lanes[0], job: 'annotate', phase: null, key: 'annotate' }] };
  assert.ok(lines(withDone).includes('Supervisor paused: phase 32 is running in your session · phases 32–34'), lines(withDone).join('\n'));
});

test('review: remaining [] says nothing about the end of the run; a lane being merged while its phase asks the owner waits there', () => {
  const none = calm({ range: null, remaining: [] }, { step: 'close' });
  assert.equal(whatNext(none, none.lanes[0]).chain, 'next phase');
  const held = calm({ questions: [{ ...view().questions[0], id: 'merge-hold', phase: '32' }] }, { key: '32', job: 'phase', slot: 1, status: 'ready', step: 'integrate', agents: [] });
  assert.ok(lines(held).includes('  ■ merge into main — stopped here'), lines(held).join('\n'));
});

test('a live sitting\'s stop card has no Done button: the way in as its question and only the own-words field (journal 2026-10-14)', () => {
  const q = { id: '33-16-t2', phase: '33', plan: '33-16', task: '2', kind: 'human-action', sitting: true, stopped: true, question: 'A live sitting with you: run /turbo-autonomous attend 33 in a new Claude Code window, and the phase conducts this step there together with you.', context: 'The step: Live check of the tray app.', options: [], allowOther: true, state: 'open', rev: 3 };
  const tree = render(view({ questions: [q] }));
  assert.deepEqual(controls(tree).map((c) => c.props.key), ['q:33:33-16-t2:3:other']);
  assert.ok(paneLines(tree).some((l) => l.includes('/turbo-autonomous attend 33')), paneLines(tree).join('\n'));
});

// A supervisor.json a crash damaged (turbo-run view's supervisor.damaged): the pane, the band and the verdict say so with
// what to do, the pane opens by itself, and nothing reads as «never started».
test('a damaged supervisor state: a red verdict with the command, the band says it, the pane opens by itself', () => {
  const damaged = view({ supervisor: { ...STOPPED_SUP, damaged: { why: '526 zero bytes', at: '2026-01-01T10:20:00.000Z' } }, questions: [], lanes: [], range: null, commits: [] });
  assert.deepEqual(verdict(damaged), { kind: 'damaged', tone: 'bad', text: 'supervisor state damaged (likely a machine crash) — run turbo-run start, it rebuilds the lanes' });
  assert.equal(verdict({ ...damaged, ...RU }).text, 'состояние супервизора повреждено (вероятно, сбой машины) — запустите turbo-run start, он восстановит полосы');
  assert.deepEqual(paneLines(render(damaged)), ['Run — supervisor state damaged (likely a machine crash) — run turbo-run start, it rebuilds the lanes', '', 'Supervisor state damaged']);
  assert.equal(bandLine({ ...damaged, ...RU }), 'turbo · состояние супервизора повреждено (вероятно, сбой машины) — запустите turbo-run start, он восстановит полосы');
  assert.deepEqual(bandStyle(damaged), TONES.bad);
  assert.equal(shouldAutoOpen(damaged), true);
  // a run the owner stopped opens the pane only for a question, damaged or not
  const stopped = { ...damaged, supervisor: { ...damaged.supervisor, stoppedByOwner: true } };
  assert.equal(shouldAutoOpen(stopped), false);
  assert.equal(verdict(stopped).kind, 'damaged', 'the pane still says it when opened');
  // a question still waits: the verdict stays the damaged state (nothing takes the answer to its lane)
  assert.equal(verdict({ ...damaged, questions: view().questions }).kind, 'damaged');
  // a later view without the damage raises no toast of its own
  assert.deepEqual(toastsFor(damaged, view({ questions: [] })), []);
});

// live run 2026-11-11: lane 34 stopped for two owner questions while lane 35 kept running; the pane said the whole run
// had stopped and its reason line read «; owner question 34-06-t3».
test('one lane waits for the owner while another runs: the run goes on, amber, naming the waiting phase; every owner-question id leaves the reason', () => {
  const waiting = { status: 'needs-owner', reason: 'owner question 32-09-t3; owner question 32-10-t1' };
  const two = (over = {}) => ({ ...lanes3(over, waiting), lanes: lanes3(over, waiting).lanes.slice(0, 2) });
  assert.deepEqual(verdict(two()), { kind: 'ownerOthersRun', tone: 'warn', text: 'going on — phase 32 waits for your answer' });
  assert.equal(lines(two())[0], 'Run — going on — phase 32 waits for your answer');
  assert.equal(lines(two(RU))[0], 'Прогон — идёт — фаза 32 ждёт вашего ответа');
  assert.equal(verdict(two({ questions: [] })).text, 'going on — phase 32 waits for your decision');
  const both = { ...lanes3({}, waiting, { status: 'needs-owner', reason: 'owner question 33-01-t1' }) };
  assert.equal(verdict(both).text, 'going on — phases 32, 33 wait for your answer');
  assert.equal(verdict({ ...lanes3(RU, waiting, { status: 'needs-owner' }) }).text, 'идёт — фазы 32, 33 ждут вашего ответа');
  // nothing else runs: the run has stopped, as before
  const alone = { ...lanes3({}, waiting), lanes: lanes3({}, waiting).lanes.slice(0, 1) };
  assert.equal(verdict(alone).kind, 'needsOwner');
  // the supervisor does not run: no lane goes on
  assert.equal(verdict(two({ supervisor: { running: false, pid: null, finished: false, halted: false, failingSince: null } })).kind, 'supStopped');
  assert.ok(!lines(two()).some((l) => /Reason: ;|owner question/.test(l)), lines(two()).join('\n'));
});

test('v0.10.0: the session start asks turbo-run for the brief and hands the page to the model with what other hooks gave', () => {
  assert.deepEqual(briefArgv({ node: 'C:/nodejs/node.exe', turboRun: 'C:/home/.claude/turbo/bin/turbo-run.mjs', root: 'D:/proj' }), ['C:/nodejs/node.exe', 'C:/home/.claude/turbo/bin/turbo-run.mjs', 'brief', '--session-start', '--project', 'D:/proj']);
  assert.deepEqual(withBrief({ additionalContext: ['from GSD'], sessionTitle: 't' }, 'page'), { additionalContext: ['from GSD', 'page'], sessionTitle: 't' });
  assert.deepEqual(withBrief(undefined, 'page'), { additionalContext: ['page'] });
  // nothing printed (turbo's own session, turned off, a failure): the result as it was
  const r = { additionalContext: ['x'] };
  assert.equal(withBrief(r, ''), r);
  assert.equal(withBrief(r, '   '), r);
  assert.equal(withBrief(r, null), r);
});

test('a newer turbo is one quiet line at the foot of the pane, whole in a narrow pane too: nothing above it moves', () => {
  const said = {
    en: 'turbo 0.10.0 is out (installed: 0.9.0): /turbo-update installs it',
    ru: 'вышел turbo 0.10.0 (у вас 0.9.0): обновить — /turbo-update',
  };
  for (const [lang, update] of Object.entries(said)) {
    // a question waits; the build path's block is the part whose form follows the width
    for (const v of [view({ ui: { lang, refreshSeconds: 3 } }), view({ ui: { lang, refreshSeconds: 3 }, supervisor: null, commits: [] })]) {
      for (const columns of [null, 30]) {
        const tree = render({ ...v, update }, { columns });
        assert.deepEqual(paneLines(tree), [...lines(v, { columns }), '', update], `${lang}, ${columns} columns`);
        assert.deepEqual(textNode(tree, update).props, { ...TONES.dim, wrap: 'wrap' }, 'dim, and wrapped, so a narrow pane never cuts the command off');
      }
    }
    // the band, the toasts and the pane's own opening are for the run alone
    const v = calm({ ui: { lang, refreshSeconds: 3 } });
    assert.equal(bandLine({ ...v, update }), bandLine(v));
    assert.deepEqual(toastsFor(v, { ...v, update }), []);
    assert.equal(shouldAutoOpen({ ...v, supervisor: STOPPED_SUP, lanes: [], update }), false);
  }
  // none known (null), or a turbo-run older than the pane (no such key)
  assert.deepEqual(lines(view({ update: null })), lines(view()));
});
