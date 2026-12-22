import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpDir } from './helpers/tmp.mjs';
import { PROBE, demoView, fakeTurboRun, instructions, setupDemo } from '../scripts/turbo-view-demo.mjs';
import { answerArgv, bandLine, paneLines, parseView, render, toastsFor } from '../mod/hooks/view-model.mjs';

const DEMO = path.resolve('scripts/turbo-view-demo.mjs');

test('the demo builds a project with .planning/turbo/ and a test-free copy of the mod, and prints the command that opens them', () => {
  const dir = tmpDir('demo');
  const { project, mod } = setupDemo({ dir, lang: 'ru' });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(project, '.planning', 'turbo', 'config.json'), 'utf8')), { lang: 'ru', view: { refresh_seconds: 3 } });
  assert.ok(fs.existsSync(path.join(mod, 'hooks', 'register.mjs')));
  assert.ok(fs.existsSync(path.join(mod, '.claude-plugin', 'plugin.json')));
  assert.equal(fs.existsSync(path.join(mod, 'hooks', 'register.test.tsx')), false);
  const text = instructions({ dir, project, mod, lang: 'ru' });
  // TURBO_VIEW_BIN lives only as long as that one claude: a later claude in the same window runs the real turbo-run
  assert.ok(text.includes(`(cd "${project}" && TURBO_VIEW_BIN="${DEMO}" claude --plugin-dir "${mod}")`), text);
  const win = (p) => p.replace(/\//g, '\\');
  assert.ok(text.includes(`Push-Location "${win(project)}"; try { $env:TURBO_VIEW_BIN = "${win(DEMO)}"; claude --plugin-dir "${win(mod)}" } finally { Remove-Item Env:TURBO_VIEW_BIN; Pop-Location }`), text);
  assert.ok(text.includes(`node "${DEMO}" check "${project}"`), text);
  assert.ok(text.includes(PROBE), text);
  // the checklist quotes the pane, the band and the toasts as the mod draws them
  assert.ok(text.includes('\n       Фаза 32 — собираю куски · 1 ч 12 мин · нужен ваш ответ (1)\n         Части    ██████░░░░  6 из 9 · собираются 2 · в очереди 1\n           32-07 · собирается · правит lib/export.mjs · 6 мин\n           32-08 · собирается · запустил тесты · 2 мин\n'), text);
  assert.ok(text.includes('\n         ревью кода → сверка с целями → проверка защиты → приёмка → все тесты → слияние и закрытие → фаза 33\n'), text);
  assert.ok(text.includes('\n       Последние изменения в этой папке (не в полосах): 1 новая возможность, 1 исправление, 1 правка документов · последнее 12 мин назад\n'), text);
  assert.ok(text.includes('"откройте панель: /turbo-view"'), text);
  assert.ok(text.includes('       │   [1. Да, по гейту ★]  [2. Стоп]\n       │   [Свой ответ…]\n'), text);
  assert.ok(text.includes('[Свой ответ…] on it'), text);
  assert.ok(text.includes('"turbo · фаза 32: собираю куски 6/9 · ❓ 1 вопрос ждёт вас · CI ✓"'), text);
  assert.ok(text.includes('read 7: "CI красный: фаза 32 — чинит сама (попытка 1 из 2)"'), text);
  assert.ok(text.includes('read 4: "Новый вопрос (фаза 32): «Страница экспорта выглядит верно?»"') && text.includes('read 10: "Фаза 32 остановилась — нужен ваш ответ"'), text);
  assert.ok(text.includes('"Ответ принят: «Стоп» · <local time HH:MM>"') && text.includes('"Демо, круг 2: Деплой фазы 32 после зелёного CI?"'), text);
  assert.doesNotMatch(text, / +\n/, 'no trailing blanks');
});

// #01122: a fresh install runs eligible phases on the build path (config build.enabled), so the demo's phase is a
// build phase in the middle of its build step: parts merged, two at work, one waiting, a question to answer ahead
test("the demo's phase is a build phase in the middle of its build step, drawn as the pane draws one build lane", () => {
  const v = demoView({ tick: 1, lang: 'en', startedAt: 0, now: 0 });
  const b = v.lanes[0].build;
  assert.deepEqual([b.step, b.merged, b.total, b.waiting, b.slices.filter((s) => s.state === 'running').length, b.over], ['build', 6, 9, 1, 2, null]);
  assert.deepEqual([v.lanes[0].agents, v.lanes[0].sessionId], [[], null], 'a build lane has no session of its own');
  assert.equal(v.questions.length, 1);
  assert.notEqual(v.questions[0].stopped, true, 'the question can be answered ahead');
  assert.deepEqual(paneLines(render(v)), [
    'Phase 32 — building slices · 1h 12m · needs your answer (1)',
    '  Slices   ██████░░░░  6 of 9 · 2 building · 1 waiting',
    '    32-07 · building · editing lib/export.mjs · 6m',
    '    32-08 · building · running tests · 2m',
    '',
    'Needs your answer (1):',
    '│ you can answer ahead — the phase is not waiting',
    '│ Deploy phase 32 after green CI? (plan 32-09, task 3)',
    '│ Users see the change once it is deployed; Stop keeps the phase waiting.',
    '│   [1. Yes, by the gate ★]  [2. Stop]',
    '│   [Your own answer…]',
    '',
    'What comes next:',
    '  code review → goal check → security check → acceptance → all tests → merge and close → phase 33',
    '  You can answer the question above ahead',
    '',
    'Phase steps:',
    '  ✓ start',
    '  ✓ discussion',
    '  ✓ work plan',
    '  ▶ building slices — now',
    '  · code review',
    '  · goal check',
    '  · security check',
    '  · acceptance',
    '  · all tests',
    '  · merge and close',
    '',
    'Latest changes in this folder (not in the lanes): 1 new feature, 1 fix, 1 docs change · latest 12m ago',
    '',
    'Supervisor running · phases 32–34',
  ]);
  // read 4: a part merged, the waiting one at work
  const r4 = demoView({ tick: 4, lang: 'en', startedAt: 0, now: 9000 }).lanes[0].build;
  assert.deepEqual([r4.merged, r4.waiting, r4.slices.map((s) => s.id)], [7, 0, ['32-08', '32-09']]);
});

test('the Russian demo is Russian: the only Latin in its pane and band is a path, a sha, CI and turbo', () => {
  for (let tick = 1; tick <= 20; tick++) {
    const v = demoView({ tick, lang: 'ru', startedAt: 0, now: tick * 3000 });
    const drawn = paneLines(render(v)).join('\n').replace(/lib\/export\.mjs/g, '').replace(/\b[0-9a-f]{7}\b/g, '').replace(/CI/g, '');
    assert.doesNotMatch(drawn, /[A-Za-z]/, `read ${tick}:\n${drawn}`);
    assert.doesNotMatch(bandLine(v).replace(/^turbo/, '').replace(/CI/g, ''), /[A-Za-z]/, `read ${tick}`);
  }
});

test('when the script repeats it says so: an answered question back in round 2 carries the round in its text and its context, and so does its toast', () => {
  const { project } = setupDemo({ dir: tmpDir('demo'), lang: 'ru', now: 0 });
  const read = (n) => parseView(fakeTurboRun(['view', '--json'], project, n * 3000).stdout);
  let prev = read(1);
  assert.equal(fakeTurboRun(['answer', '32', 'q1', '--option', '2', '--by', 'pane', '--rev', '1'], project, 3000).code, 0);
  const toasts = [];
  for (let n = 2; n <= 17; n++) {
    const v = read(n);
    toasts.push(...toastsFor(prev, v));
    prev = v;
  }
  assert.equal(toasts.at(-1), 'Новый вопрос (фаза 32): «Демо, круг 2: Деплой фазы 32 после зелёного CI?»');
  const [q] = prev.questions;
  assert.match(q.context, /^Вопросы снова открыты, прежние ответы записаны\. /);
  const card = paneLines(render(prev));
  assert.ok(card.includes('│ Демо, круг 2: Деплой фазы 32 после зелёного CI? (план 32-09, задача 3)'), card.join('\n'));
  assert.ok(card.includes('│ Вопросы снова открыты, прежние ответы записаны. После деплоя изменения увидят пользователи; «Стоп» оставит фазу ждать.'), card.join('\n'));
});

test('the scripted run, read the way the mod reads it, raises the four toasts in order and keeps the band current', () => {
  const { project } = setupDemo({ dir: tmpDir('demo'), now: 0 });
  let prev = null;
  const toasts = [];
  const bands = [];
  for (let read = 1; read <= 13; read++) {
    const r = fakeTurboRun(['view', '--json'], project, read * 3000);
    assert.equal(r.code, 0);
    const v = parseView(r.stdout);
    assert.ok(paneLines(render(v)).length > 3);
    for (const t of toastsFor(prev, v)) toasts.push(`${read}: ${t}`);
    bands.push(bandLine(v));
    prev = v;
  }
  assert.deepEqual(toasts, ['4: New question (phase 32): “Does the export page look right?”', '7: CI red: phase 32 — fixing it itself (attempt 1 of 2)', '10: Phase 32 stopped — needs your answer', '13: Phase 32 done']);
  assert.equal(bands[0], 'turbo · phase 32: building slices 6/9 · ❓ 1 question waits for you · CI ✓');
  assert.equal(bands[3], 'turbo · phase 32: building slices 7/9 · ❓ 2 questions wait for you · CI ✓');
  assert.equal(bands[6], 'turbo · phase 32: running all tests 9/9 · ❓ 2 questions wait for you · CI ✗');
  assert.equal(bands[9], 'turbo · phase 32 stopped — waits for your answer · ❓ 2 questions wait for you · CI ✗');
  assert.equal(bands[12], 'turbo · phase 32 done · ❓ 2 questions wait for you · CI ✓');
  // what the scripted run shows on its way: the fixing CI under the line (a build lane has no Now of its own), once,
  // the step's fixer session, the question the phase waits for marked
  const at = (tick) => paneLines(render(demoView({ tick, startedAt: 0, now: tick * 3000 })));
  assert.deepEqual(at(8).slice(0, 4), ['Phase 32 — running all tests · fix round 1 · 1h 12m · needs your answer (2)', '  CI red — the phase fixes it itself (attempt 1 of 2), nothing needed from you', '  Slices   ██████████  9 of 9', '  Now      running tests · session running 1m']);
  assert.equal(at(8).filter((l) => l.includes('CI red')).length, 1);
  assert.equal(at(11).find((l) => l.startsWith('│ ')), '│ The phase waits for this answer');
  assert.equal(at(14)[0], 'Phase 32 done · 9 of 9 plans done · needs your answer (2)');
  assert.equal(at(14)[1], '  Build finished: the phase is closed · slices 9 of 9 merged');
});

test('answers from the pane are recorded once; the answered question leaves the next view; the real script speaks the same (Review Focus 3)', () => {
  const { project } = setupDemo({ dir: tmpDir('demo'), now: 0 });
  // as the mod runs it: in turbo's directory (here the clone), the project named with --project
  const run = (cmd, ...args) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [DEMO, cmd, '--project', project, ...args], { cwd: path.dirname(path.dirname(DEMO)), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
    } catch (e) {
      return { code: e.status, out: e.stdout || e.stderr };
    }
  };
  assert.deepEqual(parseView(run('view', '--json').out).questions.map((q) => [q.id, q.rev]), [['q1', 1]]);
  assert.deepEqual(run('answer', '32', 'q1', '--option', '2', '--by', 'pane', '--rev', '2'), { code: 4, out: 'changed: question q1 changed since it was shown (now rev 1, shown rev 2); read it again and answer the new version\n' });
  assert.deepEqual(run('answer', '32', 'q9', '--option', '1', '--by', 'pane', '--rev', '1'), { code: 1, out: 'refused: no question q9\n' });
  const first = run('answer', '32', 'q1', '--option', '2', '--by', 'pane', '--rev', '1');
  assert.equal(first.code, 0);
  assert.match(first.out, /^answered q1: Stop, pane, \d{4}-\d\d-\d\dT[\d:.]+Z\n$/);
  const again = run('answer', '32', 'q1', '--text', 'x', '--by', 'pane', '--rev', '2');
  assert.equal(again.code, 3, 'already answered is checked before the rev');
  assert.match(again.out, /^already answered: Stop, pane, \d{4}-/);
  assert.deepEqual(parseView(run('view', '--json').out).questions, []);
  const lines = fs.readFileSync(path.join(project, '.planning', 'turbo', 'demo-answers.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => [l.id, l.option, l.text, l.by]), [['q1', '2', null, 'pane']]);
});

test('answered questions come back when the scripted run repeats, so the owner can answer again', () => {
  const { project } = setupDemo({ dir: tmpDir('demo'), now: 0 });
  fakeTurboRun(['view', '--json'], project, 3000);
  assert.equal(fakeTurboRun(['answer', '32', 'q1', '--option', '1', '--by', 'pane', '--rev', '1'], project, 3000).code, 0);
  const ids = (read) => JSON.parse(fakeTurboRun(['view', '--json'], project, read * 3000).stdout).questions.map((q) => q.id);
  assert.deepEqual(ids(2), []);
  for (let read = 3; read <= 16; read++) ids(read);
  assert.deepEqual(ids(17), ['q1'], 'read 17 starts the script again');
});

test('the argument check: an Other… text of quotes, flags and a backslash reaches turbo-run as one argument, by pane, and check says so (Review Focus 2)', () => {
  const { project } = setupDemo({ dir: tmpDir('demo'), now: 0 });
  const check = () => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [DEMO, 'check', project], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
    } catch (e) {
      return { code: e.status, out: e.stdout };
    }
  };
  assert.equal(check().code, 1, 'nothing recorded yet');
  assert.equal(PROBE, 'a" --by telegram "b \\');
  // the argv the pane builds, through a real process boundary as $.process.run starts it
  const argv = answerArgv({ node: process.execPath, turboRun: DEMO, root: project, question: { phase: '32', id: 'q1', rev: 1 }, text: PROBE });
  fakeTurboRun(['view', '--json'], project);
  assert.match(execFileSync(argv[0], argv.slice(1), { cwd: path.dirname(path.dirname(DEMO)), encoding: 'utf8' }), /^answered q1: /);
  const r = check();
  assert.equal(r.code, 0, r.out);
  assert.equal(r.out, `ok: the answer arrived as one argument, by pane: ${JSON.stringify(PROBE)}\n`);
});

test('the three-lane demo (--lanes 3): the verdict, the summary line, the lane with the question open, the calm ones closed, the steps of both phase lanes on one line; the band counts lanes', () => {
  const v = demoView({ tick: 1, lang: 'ru', startedAt: 0, now: 0, lanes: 3 });
  assert.deepEqual(v.lanes.map((l) => [l.key, l.job, l.slot]), [['32', 'phase', 1], ['33', 'phase', 2], ['prep-35', 'prep', 3]]);
  const pane = paneLines(render(v));
  assert.deepEqual(pane.slice(0, 9), ['Прогон — нужен ваш ответ (1)', '3 полосы · 1 вопрос · следующая: фаза 34 ждёт фазу 32 — они меняют одни и те же файлы', 'Фаза 32 · полоса 1 — собираю куски · 1 ч 12 мин',
    '  ✓ начало  ✓ обсуждение  ✓ план работ  ▶ сборка кусков  · ревью кода  · сверка с целями  · проверка защиты  · приёмка  · все тесты  · слияние и закрытие',
    '  Части    ██████░░░░  6 из 9 · собираются 2 · в очереди 1', '    32-07 · собирается · правит lib/export.mjs · 6 мин', '    32-08 · собирается · запустил тесты · 2 мин',
    'Фаза 33 · полоса 2 — проверки качества · 2 из 4 планов готово · 25 мин',
    '  ✓ проверка актуальности  ✓ обсуждение  ✓ подготовка к планированию  ✓ планирование  ✓ выполняются планы  ▶ проверки качества  · исправления  · финальная проверка  · приёмка  · завершение']);
  assert.equal(pane[9], 'Фаза 35 · полоса 3 — готовится заранее: обсуждение · 4 мин', pane.join('\n'));
  assert.ok(!pane.some((l) => /Шаги фазы|→/.test(l)), pane.join('\n'));
  assert.equal(bandLine(v), 'turbo · 3 полосы · ❓ 1 вопрос ждёт вас · CI ✓');
  assert.equal(bandLine(demoView({ tick: 1, lang: 'en', startedAt: 0, now: 0, lanes: 3 })), 'turbo · 3 lanes · ❓ 1 question waits for you · CI ✓');
  const dir = tmpDir('demo');
  const { project, mod } = setupDemo({ dir, lang: 'en', lanes: 3 });
  const read = parseView(fakeTurboRun(['view', '--json'], project, 3000).stdout);
  assert.equal(read.lanes.length, 3);
  const text = instructions({ dir, project, mod, lang: 'en', lanes: 3 });
  assert.ok(text.includes('\n       3 lanes · 1 question · next: phase 34 waits for phase 32 — they change the same files\n'), text);
  assert.ok(text.includes('\n       Phase 33 · lane 2 — quality checks · 2 of 4 plans done · 25m\n'), text);
  assert.ok(text.includes('"turbo · 3 lanes · ❓ 1 question waits for you · CI ✓"'), text);
  assert.ok(text.includes('(3 lanes)'), text);
  assert.doesNotMatch(text, / +\n/, 'no trailing blanks');
  // the one-lane demo is as it was, and says how to see three
  assert.ok(instructions({ dir, project, mod, lang: 'en' }).includes('--lanes 3'));
});

test('the Russian three-lane demo is Russian: the only Latin in its pane and band is a path, a sha, CI and turbo', () => {
  for (let tick = 1; tick <= 20; tick++) {
    const v = demoView({ tick, lang: 'ru', startedAt: 0, now: tick * 3000, lanes: 3 });
    const drawn = paneLines(render(v)).join('\n').replace(/lib\/export\.mjs/g, '').replace(/\b[0-9a-f]{7}\b/g, '').replace(/CI/g, '');
    assert.doesNotMatch(drawn, /[A-Za-z]/, `read ${tick}:\n${drawn}`);
    assert.doesNotMatch(bandLine(v).replace(/^turbo/, '').replace(/CI/g, ''), /[A-Za-z]/, `read ${tick}`);
  }
});

test('the three-lane demo raises the same toasts as the one-lane demo: the prep lane says nothing', () => {
  const reads = (lanes) => Array.from({ length: 16 }, (_, i) => demoView({ tick: i + 1, lang: 'en', startedAt: 0, now: (i + 1) * 3000, lanes }));
  const toasts = (vs) => vs.flatMap((v, i) => toastsFor(vs[i - 1] ?? null, v));
  assert.deepEqual(toasts(reads(3)), toasts(reads(1)));
});
