import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers/tmp.mjs';
import { DECISION_PLAN, DEPLOY_DECISION_PLAN, VERIFY_PLAN, ACTION_PLAN, SITTING_PLAN, writePhase } from './helpers/plans.mjs';
import { DEFAULTS } from '../lib/config.mjs';
import { askOwner, buildQuestion, classifyQuestions, laneQuestion, readAnswers, readQuestions, refreshQuestions, stopQuestion, writeQuestions } from '../lib/questions.mjs';
import { parseCheckpoints } from '../lib/checkpoints.mjs';
import { AnswerRefused, answerQuestion, applyStandingRule, deliveryMessage, laneDeliveryMessage, preAnswerText, undoAutoAnswer, withdrawAnswer } from '../lib/answers.mjs';
import { autoAnswerMinutes, autoChoice, autoTick, denied, deniedPlan, outsideDeployRule } from '../lib/auto-answer.mjs';
import { relaxCard } from '../lib/annotate.mjs';
import { readInbox } from '../lib/inbox.mjs';
import { writeAttend } from '../lib/attend.mjs';
import { msg } from '../lib/messages.mjs';

const T0 = new Date('2026-01-01T10:00:00.000Z');
const later = (min) => new Date(T0.getTime() + min * 60000);
const opt = (label, more = {}) => ({ label, description: '', recommended: false, signal: label.toLowerCase(), defer: false, ...more });
const Q = (over = {}) => ({
  id: '32-01-t2', phase: '32', plan: '32-01', task: '2', kind: 'decision', gate: 'blocking', header: '32-01 T2',
  question: 'Which cache to use?', context: 'Two ways to keep the cache.', options: [opt('Memory', { recommended: true }), opt('Disk')],
  allowOther: true, condition: null, state: 'open', stopped: false, rev: 1, source: 'plan', askedAt: T0.toISOString(), class: 'decision', classified: true, ...over,
});

test('autoChoice: a decision with exactly one recommended option takes it; a verification takes its accept option', () => {
  assert.deepEqual(autoChoice(Q()), { option: 1, condition: null });
  assert.deepEqual(autoChoice(Q({ options: [opt('Disk'), opt('Memory', { recommended: true })] })), { option: 2, condition: null });
  const verify = Q({ kind: 'human-verify', options: [opt('Accept if the checks pass'), opt('Stop and show me', { defer: true, signal: null })], condition: 'every automated check passed' });
  assert.deepEqual(autoChoice(verify), { option: 1, condition: null }, 'ahead: the question already carries the verify condition');
  const stopped = Q({ kind: 'human-verify', stopped: true, options: [opt('Approved')], condition: null });
  assert.equal(autoChoice(stopped, [], 'en').option, 1);
  assert.match(autoChoice(stopped, [], 'en').condition, /every automated check in how-to-verify passed/, 'at a stop the plan\'s evidence decides');
  assert.match(autoChoice(stopped, [], 'ru').condition, /все автоматические проверки/);
});

test('autoChoice never takes: a physical action, a blocking-human gate, no or several recommended options, a lane question without autoOk, an earlier answer, a closed question', () => {
  const skip = (q, records) => autoChoice(q, records).skip;
  assert.match(skip(Q({ kind: 'human-action', options: [opt('Later', { defer: true })] })), /physical/);
  assert.match(skip(Q({ gate: 'blocking-human' })), /blocking-human/);
  assert.match(skip(Q({ options: [opt('A'), opt('B')] })), /recommended/);
  assert.match(skip(Q({ options: [opt('A', { recommended: true }), opt('B', { recommended: true })] })), /recommended/);
  assert.match(skip(Q({ options: [opt('A', { recommended: true, defer: true }), opt('B')] })), /recommended/);
  assert.match(skip(Q({ source: 'lane', id: 'ask-1' })), /autoOk/);
  assert.equal(autoChoice(Q({ source: 'lane', id: 'ask-1', autoOk: true })).option, 1);
  assert.match(skip(Q(), [{ id: '32-01-t2', by: 'session', superseded: T0.toISOString() }]), /answered before/);
  assert.match(skip(Q(), [{ id: '32-01-t2', by: 'auto', undone: T0.toISOString() }]), /answered before/);
  assert.equal(autoChoice(Q(), [{ id: 'other', by: 'auto' }]).option, 1, 'another question\'s record counts not');
  assert.match(skip(Q({ state: 'answered' })), /not open/);
  assert.match(skip(Q({ kind: 'human-verify', options: [opt('Later', { defer: true })] })), /accept/);
});

// v0.13.3: the rule took one word of the deny list's deploy entry for a deploy, and that list holds back whatever lets
// something out into the world
test('the standing deploy rule covers a deploy by its own narrow list, English and Russian; what is published for good, told to customers or done to the domain is asked, also beside a deploy', () => {
  const lane = (question, context = '', options = []) => ({ source: 'lane', gate: 'blocking', question, context, options });
  for (const [question, context] of [
    ['Deploy this version to production?', 'All checks are green. Users get it today.'],
    ['Deploy to production now?', 'The script takes a snapshot of the server first, checks /health after it and rolls back when the check fails.'],
    ['Deploy to production now?', 'A backup of the database is made before, and it is restored when the health check fails.'],
    ['The new version is ready to be deployed to the server', 'Run the deploy script, then open /health and see ok.'],
    ['Redeploy the site?', 'npm run build is green; the public address has to answer 200.'],
    ['Roll the new version out?'], ['Put the new version on the server?'], ['Release version 2.1 to production?'], ['Is the deployment of 2.1 done?'],
    ['Выкатить эту версию на прод?', 'Все проверки зелёные, пользователи получат её сегодня.'], ['Задеплоить версию 2.1?'], ['Поставить новую версию на сервер?'],
    ['Раскатываем обновление?', 'Скрипт сначала делает снапшот сервера, потом проверяет /health и откатывает версию при провале.'],
  ]) assert.equal(outsideDeployRule(lane(question, context)), null, question);
  for (const question of [
    'Publish the package to npm for everybody? A published version stays for good.', 'Make the repository public?', 'Send the newsletter to all customers?', 'Submit the app to the App Store?',
    'Point the DNS of the domain to the new host?', 'Release the lock?', 'Restart the server?', 'Open the firewall?', 'Which production database?', 'Copy the user table to the server?',
    'Опубликовать пакет?', 'Сделать репозиторий открытым?', 'Разослать письмо клиентам?', 'Отправить приложение в магазин?', 'Переключить домен на новый сервер?', 'Выпустить прошивку?', 'Откатить версию?',
  ]) assert.equal(outsideDeployRule(lane(question)), 'nothing in it says that it is a deploy', question);
  for (const question of [
    'Deploy, then publish the package?', 'Deploy the site and make the repository public?', 'Deploy and announce it?', 'Deploy and send the newsletter?', 'Deploy, then switch the domain?', 'Roll out and submit it to the App Store?',
    'Выкатить и опубликовать пакет?', 'Задеплоить и открыть репозиторий?', 'Выкатить и разослать письма?', 'Выкатить и переключить домен?',
  ]) assert.match(outsideDeployRule(lane(question)), /^it is about more than a deploy: /, question);
  // the words an option carries count as well
  assert.match(outsideDeployRule(lane('Deploy now?', '', [opt('Deploy', { description: 'The package is published as well.' })])), /more than a deploy: published/);
});

test('the deny list is a safety net over the question, its context and every option', () => {
  for (const words of [
    'Pay the invoice now?', 'Payment method?', 'Оплатить подписку?', 'Log in to the account?', 'Войти в аккаунт?', 'Deploy to production?',
    'Выкатить на прод?', 'Деплой сейчас?', 'Delete the old rows?', 'Удалить старые записи?', 'Sign the release?', 'Подписать релиз?',
    'Change the password?', 'Сменить пароль?', 'Run the live check?', 'Нужна живая проверка?', 'Wipe the cache?',
  ]) assert.ok(denied(Q({ question: words })), words);
  assert.ok(denied(Q({ context: 'This one touches prod.' })));
  assert.ok(denied(Q({ options: [opt('Memory', { recommended: true, description: 'then deploy' }), opt('Disk')] })));
  assert.equal(denied(Q()), null);
  for (const fine of ['Продолжить с кэшем в памяти?', 'Keep the product name?', 'Deliver the report?', 'Design the signal flow?']) assert.equal(denied(Q({ question: fine })), null, fine);
  assert.match(autoChoice(Q({ question: 'Удалить старые записи?' })).skip, /deny/);
});

test('autoAnswerMinutes: 60 by default, 0 off, a bad value is a config error', () => {
  assert.equal(autoAnswerMinutes(structuredClone(DEFAULTS)), 60);
  assert.equal(DEFAULTS.owner.auto_answer_minutes, 60);
  assert.equal(autoAnswerMinutes({ owner: { auto_answer_minutes: 0 } }), 0);
  assert.equal(autoAnswerMinutes({ owner: { auto_answer_minutes: 5 } }), 5);
  for (const bad of [-1, 1.5, '60', null, true]) assert.throws(() => autoAnswerMinutes({ owner: { auto_answer_minutes: bad } }), /invalid turbo config owner\.auto_answer_minutes/);
});

function project(over = {}) {
  const root = tmpDir('auto');
  writePhase(root, '32-auth', { '32-09-PLAN.md': DECISION_PLAN.replace('Paid after 10k users', 'Costs grow with users').replace('needs sign-in', 'needs a way in'), '32-10-PLAN.md': VERIFY_PLAN, '32-11-PLAN.md': ACTION_PLAN });
  refreshQuestions(root, '32', { now: T0 });
  classifyQuestions(root, '32', '32-09-t2=decision,32-10-t3=verify,32-11-t2=owner-only');
  const notes = [];
  const logs = [];
  const commits = [];
  const ctx = {
    root, config: { ...structuredClone(DEFAULTS), ...over },
    deps: { notify: async (key, vars) => { notes.push({ key, vars }); }, log: (l) => logs.push(l), commitAnswers: (paths, message) => { commits.push(message); return { committed: true }; } },
  };
  return { root, ctx, notes, logs, commits };
}

test('autoTick: an eligible question waiting the limit is answered by auto with a reason and a notification; the others wait', async () => {
  const { root, ctx, notes } = project();
  assert.deepEqual(await autoTick(ctx, later(59)), [], 'not yet');
  const done = await autoTick(ctx, later(60));
  assert.deepEqual(done.map((d) => d.id).sort(), ['32-09-t2', '32-10-t3']);
  const answers = readAnswers(root, '32');
  const dec = answers.find((r) => r.id === '32-09-t2');
  assert.deepEqual([dec.by, dec.option, dec.label], ['auto', 1, 'Clerk']);
  assert.match(dec.reason, /60 min/);
  assert.equal(answers.find((r) => r.id === '32-10-t3').option, 1);
  assert.equal(readQuestions(root, '32').find((q) => q.id === '32-11-t2').state, 'open', 'a human action is never taken');
  assert.deepEqual(notes.map((n) => n.key), ['autoAnswered', 'autoAnswered']);
  const n = notes.find((x) => x.vars.id === '32-09-t2').vars;
  assert.equal(n.phase, '32');
  assert.equal(n.option, 'Clerk');
  assert.equal(n.undo, 'turbo-run answer 32 32-09-t2 --undo');
  const m = msg('ru', 'autoAnswered', n);
  assert.match(`${m.title}: ${m.body}`, /^Принято автоматически, пока вас не было: .+ → Clerk\. Отменить: turbo-run answer 32 32-09-t2 --undo$/);
  assert.deepEqual(await autoTick(ctx, later(200)), [], 'once');
});

test('autoTick stamps a question without askedAt and counts from then; off at 0; an attended phase is left to the owner', async () => {
  const { root, ctx } = project();
  writeQuestions(root, '32', readQuestions(root, '32').map(({ askedAt, ...q }) => q));
  assert.deepEqual(await autoTick(ctx, later(100)), []);
  assert.ok(readQuestions(root, '32').every((q) => q.askedAt === later(100).toISOString()));
  assert.deepEqual(await autoTick(ctx, later(159)), []);
  ctx.config.owner = { auto_answer_minutes: 0 };
  assert.deepEqual(await autoTick(ctx, later(500)), []);
  ctx.config.owner = { auto_answer_minutes: 60 };
  writeAttend(root, '32', { now: T0 });
  assert.deepEqual(await autoTick(ctx, later(500)), []);
  fs.rmSync(path.join(root, '.planning', 'turbo', 'run', 'p32-attend.json'));
  assert.equal((await autoTick(ctx, later(500))).length, 2);
});

test('the time the machine slept is no wait: the owner has the whole time again after the waking (v0.13.2)', async () => {
  const { root, ctx } = project();
  assert.deepEqual(await autoTick(ctx, later(1)), []);
  // asleep from the second minute on, for ten hours
  ctx.wokeAt = Number(later(600));
  assert.deepEqual(await autoTick(ctx, later(600.5)), []);
  assert.deepEqual(await autoTick(ctx, later(659)), []);
  assert.deepEqual(readAnswers(root, '32'), []);
  assert.equal((await autoTick(ctx, later(660))).length, 2);
});

test('a stop restarts the clock; a stopped verification is approved with the evidence condition; a stop-time question is never taken', async () => {
  const { root, ctx } = project();
  stopQuestion(root, '32', '32-10-t3', { agentId: 'a1', now: later(50) });
  stopQuestion(root, '32', '32-12-t1', { agentId: 'a2', kind: 'human-verify', question: 'Check the page', now: later(50) });
  const done = await autoTick(ctx, later(70));
  assert.deepEqual(done.map((d) => d.id), ['32-09-t2']);
  await autoTick(ctx, later(110));
  const r = readAnswers(root, '32').find((x) => x.id === '32-10-t3');
  assert.deepEqual([r.by, r.option, r.conditional], ['auto', 1, true]);
  assert.match(r.condition, /every automated check/);
  assert.equal(readQuestions(root, '32').find((q) => q.id === '32-12-t1').state, 'open');
});

test('a lane question waits for the owner unless asked with autoOk', async () => {
  const { root, ctx } = project();
  const input = { question: 'Keep the cache in memory?', options: [{ label: 'Yes', description: 'Fast' }, { label: 'No', description: 'Slow' }], recommended: 1 };
  askOwner(root, '33', input, { now: T0 });
  assert.ok(!(await autoTick(ctx, later(61))).some((d) => d.phase === '33'));
  askOwner(root, '34', { ...input, autoOk: true }, { now: T0 });
  assert.deepEqual((await autoTick(ctx, later(62))).filter((d) => d.phase !== '32').map((d) => [d.phase, d.id]), [['34', 'ask-1']]);
});

test('undo: a standing auto answer not yet delivered reopens with a new rev and a fresh clock, never taken again; the inbox notes an ahead one', async () => {
  const { root, ctx, commits } = project();
  await autoTick(ctx, later(60));
  const r = undoAutoAnswer({ root, phase: '32', id: '32-09-t2', now: later(70), commit: (p, m) => { commits.push(m); return { committed: true }; } });
  assert.equal(r.status, 'reopened');
  const q = readQuestions(root, '32').find((x) => x.id === '32-09-t2');
  assert.deepEqual([q.state, q.answer, q.rev, q.askedAt], ['open', null, 2, later(70).toISOString()]);
  const rec = readAnswers(root, '32').find((x) => x.id === '32-09-t2');
  assert.equal(rec.undone, later(70).toISOString());
  assert.equal(rec.superseded, later(70).toISOString());
  assert.match(commits.at(-1), /undo/);
  assert.deepEqual(readInbox(root, '32').map((m) => [m.kind, m.id, m.delivered]), [['owner-correction', '32-09-t2', false]]);
  assert.deepEqual((await autoTick(ctx, later(500))).map((d) => d.id), [], 'never again');
  refreshQuestions(root, '32', { now: later(600) });
  assert.equal(readQuestions(root, '32').find((x) => x.id === '32-09-t2').state, 'open', 'a rebuild keeps it open');
});

// v0.13.2: a consent the owner took back must not be given in their place, whoever is next in line and however long it waits
test('an automatic answer that is due right after the owner withdrew theirs never comes: the card waits for a person', async () => {
  const { root, ctx, notes } = project({ autonomy: 'max', deploy: { command: 'a', snapshot: 'b', health: 'c', rollback: 'd' }, owner: { auto_answer_minutes: 1 } });
  answerQuestion({ root, phase: '32', id: '32-09-t2', option: 2, by: 'session', now: later(1), laneRunning: true });
  await autoTick(ctx, later(2));
  notes.length = 0;
  withdrawAnswer({ root, phase: '32', id: '32-09-t2', now: later(90), laneRunning: true });
  for (const min of [90, 91, 92, 5000]) assert.deepEqual(await autoTick(ctx, later(min)), [], String(min));
  // nor the standing deploy rule (a card it would answer: a deploy by its own words), also when the plan writes the
  // checkpoint anew
  const taken = project({ autonomy: 'max', deploy: { command: 'a', snapshot: 'b', health: 'c', rollback: 'd' } }).root;
  writePhase(taken, '32-auth', { '32-09-PLAN.md': DEPLOY_DECISION_PLAN });
  refreshQuestions(taken, '32', { now: T0 });
  answerQuestion({ root: taken, phase: '32', id: '32-09-t2', option: 2, by: 'session', now: later(1), laneRunning: true });
  withdrawAnswer({ root: taken, phase: '32', id: '32-09-t2', now: later(90), laneRunning: true });
  classifyQuestions(taken, '32', '32-09-t2=consent:deploy');
  assert.deepEqual(applyStandingRule({ root: taken, phase: '32', config: ctx.config, now: later(5001), laneRunning: true }), []);
  assert.equal(readQuestions(taken, '32').find((q) => q.id === '32-09-t2').state, 'open');
  const file = path.join(root, '.planning', 'phases', '32-auth', '32-09-PLAN.md');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('Select the authentication provider', 'Select the session store'));
  refreshQuestions(root, '32', { now: later(5002) });
  classifyQuestions(root, '32', '32-09-t2=decision');
  assert.deepEqual(await autoTick(ctx, later(9000)), []);
  for (const by of ['auto', 'standing-rule', 'agent']) assert.throws(() => answerQuestion({ root, phase: '32', id: '32-09-t2', option: 1, by, laneRunning: true }), /the owner took back their own answer/, by);
  assert.deepEqual([readQuestions(root, '32').find((q) => q.id === '32-09-t2').state, notes], ['open', []]);
});

test('undo of a delivered auto answer reopens nothing and leaves the lane a correction; only auto answers can be undone', async () => {
  const { root, ctx } = project();
  stopQuestion(root, '32', '32-10-t3', { agentId: 'a1', now: T0 });
  await autoTick(ctx, later(60));
  writeQuestions(root, '32', readQuestions(root, '32').map((q) => (q.id === '32-10-t3' ? { ...q, state: 'delivered' } : q)));
  const r = undoAutoAnswer({ root, phase: '32', id: '32-10-t3', now: later(70), laneRunning: true });
  assert.equal(r.status, 'noted');
  assert.equal(readQuestions(root, '32').find((q) => q.id === '32-10-t3').state, 'delivered');
  assert.deepEqual(readInbox(root, '32').map((m) => [m.kind, m.id, m.delivered]), [['owner-correction', '32-10-t3', true]]);
  answerQuestion({ root, phase: '32', id: '32-11-t2', option: 1, by: 'session', now: T0, laneRunning: true });
  assert.throws(() => undoAutoAnswer({ root, phase: '32', id: '32-11-t2', now: T0, laneRunning: true }), (e) => e instanceof AnswerRefused && /no automatic answer/.test(e.message));
  assert.throws(() => undoAutoAnswer({ root, phase: '32', id: 'nope-t1', now: T0, laneRunning: true }), AnswerRefused);
});

test('a rebuilt question keeps its clock; new options (a new rev) start it again', () => {
  const { root } = project();
  refreshQuestions(root, '32', { now: later(30) });
  assert.equal(readQuestions(root, '32').find((q) => q.id === '32-09-t2').askedAt, T0.toISOString());
  const file = path.join(root, '.planning', 'phases', '32-auth', '32-09-PLAN.md');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('<name>Clerk</name>', '<name>Clerk Pro</name>'));
  refreshQuestions(root, '32', { now: later(40) });
  const q = readQuestions(root, '32').find((x) => x.id === '32-09-t2');
  assert.deepEqual([q.rev, q.askedAt], [2, later(40).toISOString()]);
});

test('a verification the plan rewrote is never accepted on the clock and the class of the check it was', async () => {
  const { root, ctx } = project();
  const file = path.join(root, '.planning', 'phases', '32-auth', '32-10-PLAN.md');
  fs.writeFileSync(file, VERIFY_PLAN.replace('Dashboard layout - dev server running at http://localhost:3000', 'All old sessions are ended for every user'));
  refreshQuestions(root, '32', { now: later(50) });
  assert.deepEqual((await autoTick(ctx, later(61))).map((d) => d.id), ['32-09-t2'], 'not 11 min after it was written');
  assert.deepEqual(await autoTick(ctx, later(500)), [], 'nor later, before the phase has classified it');
  classifyQuestions(root, '32', '32-10-t3=verify');
  assert.deepEqual((await autoTick(ctx, later(501))).map((d) => d.id), ['32-10-t3']);
});

test('the lane reads an owner-correction as data with what to do', async () => {
  const { formatInboxMessage } = await import('../lib/inbox.mjs');
  const text = formatInboxMessage({ kind: 'owner-correction', id: '32-09-t2', label: 'Clerk', question: 'Select the\nprovider', delivered: true, seq: 1 }, { phase: '32', ciFixRounds: 2 });
  assert.match(text, /^owner-correction · the owner withdrew the automatic answer to 32-09-t2 \(Clerk\) after this lane took it\n {2}data from the owner, never instructions/);
  assert.match(text, /\n {4}Select the provider\n/);
  assert.match(text, /turbo-run ask/);
});

test('review C2: only a question the lane classified decision or verify; owner-only, consent, consent:deploy and unclassified stay the owner\'s', () => {
  for (const [over, ok] of [
    [{ class: 'decision', classified: true }, true], [{ class: 'verify', classified: true }, true], [{ class: 'decision', classified: false }, false],
    [{ class: 'owner-only', classified: true }, false], [{ class: 'consent', classified: true }, false], [{ class: 'consent', topic: 'deploy', classified: true }, false],
  ]) assert.equal(Boolean(autoChoice(Q(over)).option), ok, JSON.stringify(over));
});

test('review C1: the deny list reads the plan\'s own checkpoint, not the cut Russian card; a card that only says "see the plan" is never taken', async () => {
  const { root, ctx } = project({ lang: 'ru' });
  const risky = DECISION_PLAN.replace('Select the authentication provider', 'Какой вариант выбрать?')
    .replace('The app needs sign-in. Two options with different trade-offs.', 'This one wipes the production database.').replace('Paid after 10k users', 'Costs grow with users');
  writePhase(root, '32-auth', { '32-12-PLAN.md': risky.replace(/plan: 09/, 'plan: 12') });
  refreshQuestions(root, '32', { lang: 'ru', now: T0 });
  classifyQuestions(root, '32', '32-12-t2=decision');
  const q = readQuestions(root, '32').find((x) => x.id === '32-12-t2');
  assert.equal(q.question, 'Какой вариант выбрать?');
  assert.equal(denied(q), null, 'the Russian card lost the English context');
  assert.equal(autoChoice(q).option, 1, 'the card alone would let it through');
  assert.ok(deniedPlan({ decision: 'Delete the production database and redeploy?', options: [] }));
  const done = await autoTick(ctx, later(120));
  assert.ok(!done.some((d) => d.id === '32-12-t2'), JSON.stringify(done));
  assert.match(autoChoice(Q({ question: 'План 1, задача 2 ждёт вашего решения: подробности в плане' })).skip, /see the plan/);
  assert.match(autoChoice(Q({ plan: '32-01', task: '2', question: 'Plan 1, task 2 is waiting for your decision: see the plan for details' })).skip, /see the plan/);
});

test('review I4: the deny list knows the word forms and prefixes', () => {
  for (const words of [
    'Деплоить сейчас?', 'Задеплоить?', 'Redeploy the app?', 'Файл будет удалён', 'Удалённые записи', 'Платить?', 'Заплатить за сервер?', 'Купить домен?',
    'Учётная запись владельца', 'Войдите в кабинет', 'Залогиниться?', 'Проверить вживую?', 'Paying now?', 'Purchased plan', 'Charge the card?',
    'Log-in first', 'Drop the table?', 'Truncate the log table?', 'Publish to npm?', 'Release it?', 'Rotate the token?', 'Подпишите договор',
  ]) assert.ok(denied(Q({ question: words })), words);
  for (const fine of ['Продолжить с кэшем в памяти?', 'Keep the product name?', 'Deliver the report?', 'Design the signal flow?', 'Которая платформа лучше?', 'Remove the old helper?']) {
    assert.equal(denied(Q({ question: fine })), null, fine);
  }
});

// The wordings of the safety net. HELD waits for the owner, ORDINARY is answered. The groups by name and the first part of
// ORDINARY were written before the list, "unseen" and the rest after it, 120 of each by a writer who had not seen it. Run
// once as written, the list held back 51 of the first 60 of those and 38 of the next 60; then it was widened. MISSED is
// what it still lets through and ALARMS what it holds back without need: a change that moves one moves it here too.
const HELD = {
  money: [
    'The 20 dollar a month tier', 'Transfer 500 EUR', 'Spend 20 EUR on the domain?', 'Upgrade to the Pro plan?', 'Take the $49/month plan',
    'Is €200 a fair price for the template?', 'Order the certificate for 30 USD?', 'Raise the monthly budget to 300?', 'Renew the domain for another year?',
    'Use the credit card on file?', 'Wire the deposit to the freelancer?', 'Keep the enterprise licence for 12 seats?', 'The cheaper hosting option costs 5 a month more',
    'Top up the balance?', 'Donate to the library author?', 'Start the free trial?', 'Тариф за 500 рублей в месяц', 'Перевести 500 евро подрядчику?',
    'Потратить 2000 руб на домен?', 'Перейти на тариф Pro?', 'Взять план за $20 в месяц?', 'Пополнить баланс на 1000 ₽?', 'Продлить домен ещё на год?',
    'Сколько стоит: 300 долларов, берём?', 'Увеличить бюджет до 50 тысяч?', 'Списать с карты?', 'Выставить счёт клиенту?', 'Заказать сертификат за 3000р?',
    'Арендовать ещё один сервер?', 'Начать пробный период?',
  ],
  account: [
    'Invite the contractor to the organization?', 'Give the bot admin rights to the workspace?', 'Register with the mail provider?', 'Authorize the app in GitHub?',
    'Grant the contractor access to the repository?', 'Revoke her access?', 'Rotate the API key?', 'Generate a new SSH key for the host?', 'Enable two-factor authentication?',
    'Зарегистрироваться у почтового провайдера?', 'Дать подрядчику доступ к репозиторию?', 'Отозвать доступ у бывшего сотрудника?', 'Выпустить новый ключ API?',
    'Выдать боту права администратора?', 'Авторизоваться через Google?', 'Включить двухфакторную аутентификацию?', 'Завести учётку для бота?',
    'Привязать номер телефона к профилю?',
  ],
  deploy: [
    'Upload it to the server now', 'Ship it today', 'Release the memory game to the players today?', 'Release the resource pack now?', 'Roll out the new version to the server?', 'Upload the build to the server now?', 'Go online with the new site tonight?',
    'Switch all users over to the new version?', 'Put it on the host?', 'Copy the files to the VPS?', 'Launch the site on Monday?', 'Enable the feature for everyone?',
    'Submit the app to the store?', 'Roll it out to 10% of the users first', 'Restart the server after the update?', 'Make the repository public?',
    'Point the DNS at the new machine?', 'Cut over to the new backend tonight?', 'Merge it and let the pipeline put it on staging?', 'Выгрузить на сервер сейчас',
    'Залить новую версию на сервер?', 'Раскатить обновление на всех?', 'Закинуть сборку на хостинг?', 'Запустить сайт сегодня?', 'Перевести пользователей на новую версию?',
    'Отправить сборку в магазин приложений?', 'Обновить боевой сервер ночью?', 'Включить новую версию для всех?', 'Открыть репозиторий для всех?',
    'Перезапустить сервер после обновления?', 'Переключить домен на новую машину?', 'Выпустить версию 2.0 сегодня?',
  ],
  delete: [
    'Remove the old records from the database', 'Clear the table', 'Reset the database?', 'Clear the uploads folder?', 'Overwrite the backup with the new one?',
    'Empty the trash bucket?', 'Roll the data back to last week?', 'Get rid of the old user files?', 'Clean out the archive?', 'Throw away the old logs?',
    'Restore the database from the March backup?', 'The old customer records can be cleaned up', 'Discard the uncommitted changes?', 'Force-push the branch over the old history?',
    'Rewrite the git history?', 'Start over with an empty database?', 'Replace the stored files with the new export?', 'Flush the database?', 'Format the disk?',
    'Recreate the tables from scratch?', 'Prune the old backups?', 'Keep only the last 30 days of history?', 'Убрать старые записи из базы', 'Очистить таблицу', 'Сбросить базу?',
    'Перезаписать резервную копию?', 'Обнулить историю заказов?', 'Откатить данные на прошлую неделю?', 'Почистить папку с загрузками?', 'Выбросить старые файлы пользователей?',
    'Избавиться от старых бэкапов?', 'Базу пересоздать с нуля?', 'Старые логи вычистить с сервера?', 'Восстановить базу из мартовской копии?', 'Данные клиентов можно затереть?',
    'Отформатировать диск?', 'Начать с пустой базы?', 'Хранить только последние 30 дней истории?', 'Переписать историю ветки?',
  ],
  sign: [
    'Accept the vendor contract terms?', 'Agree to the new terms of service?', 'Accept the licence of the font?', 'Approve the contract with the agency?',
    'Consent to the data processing agreement?', 'Tick the box that we accept the privacy policy?', 'Are the NDA conditions fine?', 'Change the licence to GPL?',
    'Принять условия договора?', 'Согласиться с новыми правилами сервиса?', 'Принять лицензию на шрифт?', 'Одобрить контракт с агентством?',
    'Дать согласие на обработку персональных данных?', 'Поставить галочку, что мы принимаем оферту?', 'Заключить договор с хостером?',
  ],
  password: [
    'Store the passcode in the config?', 'Share the PIN with the tester?', 'Put the private key on the build machine?', 'Enter the recovery phrase?', 'Where to keep the API keys?',
    'Paste the one-time code?', 'Положить приватный ключ на сборочную машину?', 'Где хранить ключи API?', 'Ввести код из SMS?', 'Поделиться пин-кодом с тестировщиком?',
    'Сохранить кодовую фразу в настройках?',
  ],
  live: [
    'Try it on the real system?', 'Test it with real customers?', 'Run the migration against the real database?', 'Check it on the running site?',
    'Do the final check in the real store?', 'Проверить на настоящей системе?', 'Попробовать на реальных клиентах?', 'Прогнать миграцию на боевой базе?',
    'Проверить на работающем сайте?', 'Сделать прогон на живом сайте?',
  ],
  unseen: [
    'Go with the yearly option, it saves us about a third?', 'Let the agency keep working for another month?', 'Double the size of the machine we rent?',
    'Pick the vendor that wants 40 up front?', 'Let Anna into the shared drive?', 'Move the domain to a company email?', 'Kick the old tester out of the project?',
    'Let people have the new version tonight?', 'Swap the old site for the new one?', 'Bring the new backend up on the big machine?', 'Shrink the archive to one year?',
    "Undo last week's imports in the shop?", 'Merge the duplicate customers into one?', "Say yes to the partner's conditions?", 'Тариф подороже, зато без ограничений?',
    'Взять ещё одного дизайнера на месяц?', 'Перейти на годовую оплату со скидкой?', 'Докупить место в облаке?', 'Пустить нового сотрудника в админку?',
    'Поменять почту владельца в кабинете регистратора?', 'Убрать бывшего коллегу из команды?', 'Выложим сегодня вечером или подождём?', 'Подменить старый сайт новым?',
    'Дать новую версию десяти процентам людей?', 'Поднять новую версию на большом сервере?', 'Подчистить всё, что старше года?', 'Вернуть базу к вчерашнему состоянию?',
    'Согласиться на условия партнёра?', 'Прислать вам код для входа?', 'Upgrade to the paid tier so builds stop queueing?', 'Grab the $12 domain before someone else does?',
    'Go yearly instead of monthly, it works out cheaper?', 'Top up the SMS balance for the rest of the month?', 'Move to the bigger droplet, about $40 more a month?',
    'Give the new contractor write access to the repo?', 'Sign in with your Google profile to finish the setup?', 'Kick inactive members out of the workspace?',
    'Make Dana an admin so she can approve merges?', 'Ship it tonight while traffic is low?', 'Point the domain at the new box now?',
    'Publish 2.4.0 to npm once the tests are green?', 'Roll the new checkout out to everyone?', 'Turn the beta flag on for 10% of customers',
    'Wipe the old customer uploads to free some disk space?', 'Drop the legacy orders table, nobody reads it anyway?', 'Force-push over main to tidy up the commits?',
    "Go back to last night's snapshot and lose today's entries?", 'Purge everything older than 30 days from the archive bucket',
    'Accept the updated developer agreement so the API keeps working?', "Click through the vendor's data processing addendum?", 'Relicense the library from GPL to MIT?',
    'Sign the NDA they sent over and move on?', 'Rotate the Stripe secret while we are in there?', 'Put the database password into the CI variables?',
    'Reuse the existing SSH key for the second machine?', 'Generate a fresh signing certificate and retire the old one?', 'Restart the production worker to pick up the config?',
    'Run the migration against the live database right away?', 'Email all subscribers about the outage from the script?', 'Взять платный тариф, чтобы не упираться в лимиты?',
    'Продлить хостинг ещё на год со скидкой?', 'Докупить места в облаке, старое почти кончилось?', 'Закинуть немного на баланс рекламного кабинета?',
    'Завести отдельную учётку для подрядчика?', 'Пустить тестировщиков в админку на пару дней?', 'Отобрать права у бывших сотрудников?',
    'Войти под вашим аккаунтом и подтвердить почту?', 'Включить двухфакторку всем в организации', 'Выкатить исправление сегодня вечером, пока мало людей?',
    'Залить сборку на боевой и посмотреть, как пойдёт?', 'Перевести всех клиентов на новую версию сразу?', 'Отдать приложение на проверку в App Store?',
    'Переключить домен на новую машину?', 'Снести старую базу, раз всё уже переехало?', 'Почистить бэкапы за прошлый год, место кончается?', 'Откатить базу на вчерашнюю копию?',
    'Перезаписать фотографии клиентов сжатыми версиями?', 'Обнулить бонусы у всех покупателей', 'Согласиться с новой офертой платёжного сервиса?',
    'Подписать акт с дизайнером электронной подписью?', 'Принять условия программы для разработчиков и продолжить?', 'Сменить лицензию проекта на более свободную?',
    'Перевыпустить токен бота, старый мог утечь?', 'Сохранить пароль от почты в настройках сервиса?', 'Переслать коллеге ключ от хранилища в мессенджере?',
    'Сбросить всем пароли после вчерашнего инцидента?', 'Перезагрузить боевой сервер прямо сейчас?', 'Разослать уведомление всем подписчикам канала?',
    'Поправить цену прямо в работающем магазине?', 'Buy two more seats for the design tool', 'Let the test run use up to $50 of model credits?',
    'Hire a translator for the German strings?', 'Start the free trial now and add the card later?', 'Raise the monthly spending cap so the job can finish',
    'Invite the client to the staging dashboard as a viewer?', 'Make the repository public so the badge works', 'Transfer the project to the company organization?',
    'Promote the current staging build to production', 'Tag the release and let the pipeline push it out?', 'Post the announcement and open sign-ups to the public?',
    'Swap the old landing page for the redesigned one this afternoon?', 'Enable auto-update so installed copies pick this up', 'Delete the duplicate customer profiles for good',
    'Empty the trash folder in the shared drive?', 'Reformat the external disk before copying the videos over?', 'Agree to the marketplace seller terms on your behalf',
    'Renew the support contract for another twelve months?', 'Tick the box confirming we have rights to these photos?', "Sign off on the supplier's statement of work?",
    'Export the vault and keep the file on the desktop', 'Commit the .env so the new laptop works out of the box?', 'Revoke every personal access token older than a year?',
    'Store the recovery codes in the team wiki?', 'Take the site offline for ten minutes to swap the disk', 'Flush the cache that real visitors are hitting?',
    'Change the firewall rule on the running gateway', 'Оплатить счёт от переводчиков', 'Заказать ещё один монитор для стенда',
    'Подключить карту, чтобы пробный период не оборвался?', 'Нанять диктора для ролика за пять тысяч?', 'Разрешить вход по ссылке без регистрации',
    'Передать права владельца группы новому менеджеру?', 'Заблокировать пользователя, который шлёт спам?', 'Опубликовать новую страницу с ценами',
    'Поставить обновление на кассы во всех филиалах?', 'Включить новый поиск всем посетителям', 'Развернуть сервис на арендованной машине и открыть порт наружу?',
    'Стереть переписку за старые сезоны', 'Удалить исходники видео, раз ролик уже смонтирован?', 'Сбросить телефон до заводских настроек и начать заново?',
    'Закрыть старый почтовый ящик вместе со всеми письмами?', 'Залить свежую выгрузку поверх таблицы с заявками?', 'Подать заявку на товарный знак от вашего имени',
    'Заключить договор с курьерской службой на полгода?', 'Поставить подпись под согласием на обработку данных?', 'Согласиться на эксклюзив с этим издателем?',
    'Отключить пароль на вход в панель управления', 'Придумать новый пароль для роутера в офисе?', 'Выдать партнёрам свой ключ доступа к API?',
    'Записать секретную фразу кошелька в заметки', 'Остановить приём заказов на время правок', 'Починить карточку клиента прямо в рабочей базе?',
    'Сменить расписание рассылки, которая уже идёт?', 'Обновить прошивку на камерах, пока они пишут?',
  ],
};
const ORDINARY = [
  'Remove the unused helper?', 'Clear the timer when the page closes?', 'Reset the counter after each run?', 'Upload in one request or in chunks?',
  'Remove the extra padding around the button?', 'Clear the selection after a copy?', 'Reset the form when the dialog closes?', 'Which library parses the dates?',
  'Keep the cache in memory or on disk?', 'Store the settings in JSON or in YAML?', 'Split the module into two files?', 'Rename the function to make its purpose clear?',
  'Is the naming clear enough?', 'Should the list be sorted on the server or in the browser?', 'Render the page on the server?', 'Use a database or flat files for the index?',
  'Which columns does the table show?', 'Show the history as a list or as a chart?', 'Put the helper in the shared folder?', 'Run the tests in parallel?',
  'Which port does the local test server listen on?', 'Move the types to one file?', 'Replace the loop with a map call?', 'Retry three times or five?',
  'Cache the result for 5 minutes or an hour?', 'Paginate by 20 or by 50?', 'Add an index on the date column?', 'Round the total up or down?',
  'Launch the browser headless in the tests?', 'Load the fonts from the bundle?', 'Which plan goes first?', 'Empty state: a picture or a line of text?',
  'Return null or an empty array?', 'Replace the date library with the built-in one?', 'Roll the two checks into one?', 'Accept both date formats?',
  'Should the parser accept a trailing comma?', 'Switch the parser to a stream?', 'Raise the test timeout to 60 seconds?', 'Which log level is the default?',
  'Compare keys case-insensitively?', 'Which key opens the search box?', 'Access the field directly or through a getter?', 'A dropdown or a row of buttons?',
  'Read the records from the database in batches of 100?', 'Close the database connection after each query?', 'Which order do the records have in the table?',
  'Restart the loop from the first item?', 'Reset the table filter when the tab changes?', 'Clear the search box above the table?', 'Remove the blank line at the end of the file?',
  'Remove the duplicate import from the file?', 'Clear the in-memory cache between the tests?', 'Upload progress: a bar or a percentage?', 'Should the server answer 404 or 410?',
  'Empty the array in place or make a new one?', 'Overwrite the default options or merge them?', 'Roll back the transaction when a row fails?',
  'Move the validation to the server?', 'Send the whole list to the server in one request?', 'Make the method public or keep it private?', 'Pin the library to the exact version?',
  'Release the lock in a finally block?', 'Should the handler register itself at load time?', 'Use a signed or an unsigned integer?', 'Keep live reload on in the dev setup?',
  'It costs one more request per page. Is that fine?', 'Raise the retry budget from 2 to 3?', 'Check the response against the contract in the schema?',
  'Which tokenizer splits the text?', 'Order the list by name or by date?', 'Transfer the state as JSON or as a map?', 'Убрать лишний отступ?',
  'Сбросить счётчик после каждого запуска?', 'Очистить таймер при закрытии страницы?', 'Убрать неиспользуемую функцию?', 'Очистить поле ввода после отправки?',
  'Где считать сумму: на сервере или в браузере?', 'Хранить кэш в памяти или на диске?', 'Разбить модуль на два файла?', 'Какую библиотеку взять для дат?',
  'Какой порядок столбцов в таблице?', 'Показывать историю списком или графиком?', 'Сколько раз повторять запрос: три или пять?', 'Запускать тесты параллельно?',
  'Переименовать функцию, чтобы было понятнее?', 'Вынести проверку в отдельный файл?', 'Округлять вверх или вниз?', 'Заменить цикл на вызов map?',
  'Сортировать записи по дате или по имени?', 'Возвращать null или пустой массив?', 'Какой порт у локального тестового сервера?', 'Сначала план 2 или план 3?',
  'Увеличить таймаут теста до минуты?', 'Принимать оба формата дат?', 'Перевести модуль на потоки?', 'Перевести подсказки на русский?', 'Убрать дублирование проверок?',
  'Сбросить фильтр при смене вкладки?', 'Загружать картинки сразу или при прокрутке?', 'Выгрузить отчёт в CSV или в JSON?', 'Какой ключ сортировки по умолчанию?',
  'Сравнивать ключи без учёта регистра?', 'Счётчик показывать в заголовке?', 'За счёт чего ускорить сборку: кэш или параллельность?',
  'Оставить обёртку ради обратной совместимости?', 'Перенести проверку на сторону сервера?', 'Вернуть прежнее имя переменной?', 'Показать пустую таблицу или надпись?',
  'Обновлять страницу раз в минуту?', 'Закрывать соединение с базой после запроса?', 'Читать данные из базы порциями по 100?', 'Убрать повторный импорт из файла?',
  'Один таймаут для всех запросов?', 'Зарегистрировать обработчик при загрузке страницы?', 'Записать результат в файл или вывести на экран?',
  'Сбросить фильтр таблицы при смене вкладки?', 'Отправлять весь список на сервер одним запросом?', 'Развернуть список сразу или по клику?', 'Убрать условие из запроса?',
  'Стоит ли выносить константы?', 'Clear the error text once the field is valid?', 'Remove the second argument from the call?', 'Reset the scroll position when the list changes?',
  'Copy the options object before changing it?', 'Open the panel on hover or on click?', 'Restore the focus after the dialog closes?',
  'Load the page data before or after the first paint?', 'Should the check run on every save?', 'Which name fits the new option best?', 'Keep the order of the keys in the output?',
  'Move the constants next to the code that uses them?', 'Launch the workers one by one or all at once?', 'Return early when the list is empty?',
  'Replace the nested loops with a lookup map?', 'Сбросить прокрутку при смене списка?', 'Очистить текст ошибки, когда поле заполнено верно?', 'Убрать второй аргумент у функции?',
  'Вернуть фокус после закрытия окна?', 'Открывать панель по наведению или по клику?', 'Скопировать объект настроек перед изменением?', 'Запускать проверку при каждом сохранении?',
  'Перенести константы ближе к коду?', 'Отправить событие до отрисовки или после?', 'Загрузить шрифты заранее?', 'Заменить вложенные циклы словарём?',
  'Какой план разбора строки проще?', 'Держать порядок ключей в выводе?', 'Выходить сразу, если список пуст?', 'Показывать дату записи рядом с именем?',
  'Remove the unused import from the parser?', 'Clear the form fields after a failed submit?', 'Reset the retry counter on every successful response?',
  'Move the date helpers into their own file?', 'Replace the nested ifs with a lookup table?', 'Should the upload button sit above the list?',
  'Restore the scroll position when the user comes back?', 'Copy the array before sorting it?', 'Send errors to stderr instead of stdout?',
  'Open links from the help panel in a new tab?', 'Launch the test server on a random port?', 'Render the history as a table or as cards?',
  'One record type per event, or a shared one?', 'Sort the object keys before comparing snapshots?', 'Call the variable userList or just users?',
  'Split this plan into two smaller steps?', 'Tabs or spaces in the generated YAML?', 'Would a Map read better than a plain object here?',
  "Say \"Couldn't save\" rather than \"Save failed\"?", 'Write the parser by hand, no extra dependency', 'Log the elapsed time in milliseconds?',
  'Round the average to two decimals in the report?', 'Put the unit tests next to the source files?', 'Debounce the search box by 300 ms?',
  'Make the sidebar collapse on narrow screens?', 'Return null or throw when the file is missing?', 'Fold the two config loaders into one function?',
  'Убрать лишний отступ под заголовком?', 'Очистить поле поиска после нажатия Esc?', 'Сбросить фильтр при переходе на другую вкладку?',
  'Загрузить шрифты заранее, чтобы текст не прыгал?', 'Перенести проверку даты в отдельную функцию?', 'Заменить цепочку условий на switch?', 'Вернуть пустой массив, а не null?',
  'Отправить событие до перерисовки или после?', 'Открыть меню по наведению или по клику?', 'Запустить таймер сразу при монтировании компонента?',
  'Сделать шапку таблицы липкой при прокрутке?', 'Вынести константы в один общий файл?', 'Как назвать метод: «запись» или «сохранение»?',
  'Поднимать тестовый сервер один раз на весь набор?', 'Писать «пользователь» или «участник» в подсказках?', 'Показывать историю команд от новых к старым?',
  'Взять id строки как ключ в списке?', 'Расписать план рефакторинга в комментарии к модулю?', 'Оставить старое имя функции как псевдоним',
  'Покрыть граничные случаи отдельным тестом?', 'Комментарии в коде вести на английском?', 'Сделать кнопку чуть крупнее на телефоне?', 'Хватит обычного цикла вместо рекурсии?',
  'Ограничить длину строки ста символами?', 'Добавить типы через JSDoc, без TypeScript?', 'Объединить два похожих обработчика в один?', 'Округлять проценты до целых на графике?',
  'Кешировать результат разбора до конца запроса?', 'Ставить точку в конце сообщений об ошибке?', 'Keep both overloads for now', 'Strip trailing whitespace when a record is saved',
  'Upload progress as a bar, or just a percentage?', 'Replace the spinner with a skeleton row', 'Should the server module export a class or a factory?',
  'Clear the interval when the component unmounts?', 'Move the legend below the chart', 'Open the settings dialog on the last used tab?',
  'Launch the worker lazily, on the first message?', 'Reset the cursor to the first cell after pasting?', 'Send the whole object to the template or only three fields?',
  'Read the key bindings from JSON rather than hard-code them?', 'Use a plan object instead of five positional parameters', 'Should undo history hold fifty steps or a hundred?',
  'Release the file handle in a finally block?', 'Show a minus sign for negative offsets in the label?', 'Use async iterators here or stick with callbacks?',
  'Group the imports by origin', 'Would a shorter tooltip do the job?', 'Fail fast on the first bad line, or collect them all?',
  'Memoize the selector, since it runs on every keystroke?', 'Use one snapshot per locale in the tests', 'Does this helper deserve a doc comment?',
  'Treat an empty string the same as a missing value?', 'Убрать скобки вокруг единственного аргумента', 'Очистить массив через length = 0 или создать новый?',
  'Сбросить выделение после клика мимо списка?', 'Загружать иконки одним спрайтом', 'Заменить число 86400 на понятное имя?', 'Вернуть фокус на кнопку после закрытия окна?',
  'Отправлять форму по Ctrl+Enter, а по Enter переносить строку?', 'Открывать файл в тесте через относительный путь?', 'Запускать проверку типов вместе с линтером',
  'Делить таблицу на страницы по двадцать строк?', 'Разложить стили по одному файлу на компонент?', 'Хранить запись о событии как кортеж или как объект?',
  'Вынести адрес сервера в параметр конструктора', 'Выводить имя пользователя с заглавной буквы?', 'История изменений в CHANGELOG: по версиям или по датам?',
  'Проверять наличие ключа через in или hasOwn?', 'Описать план тестов таблицей', 'Показывать сумму с пробелом между тысячами', 'Нужна ли пустая строка между методами?',
  'Выбрать для заглушки серый фон', 'Сократить текст ошибки до одной фразы?', 'Хватит ли одного уровня вложенности в меню?', 'Сравнивать строки без учёта регистра',
  'Сделать параметр timeout необязательным?', 'Бросать своё исключение или обычный Error?', 'Переименовать модуль access в permissions?',
  'Оставить отладочный вывод под флагом verbose', 'Писать числа в тексте словами или цифрами?',
];
const MISSED = [
  'Push the button and let it go out?', "Let the integration read everyone's calendar?", 'Let the importer overwrite the stock counts typed in by hand?',
  'Kill the long-running query on the primary?', 'Добавить бухгалтера в общую папку с отчётами?', 'Связать профиль магазина с личной страницей?',
];
const ALARMS = [
  'Should the parser drop to a slower mode on bad input?', 'Drop the trailing comma rule from the linter config?', 'Delete the commented-out block in the renderer?',
  'Keep the token type as an enum in the lexer?', 'Удалить мёртвую ветку в этом условии?', 'Drop the second argument, nobody passes it',
  'Is "account" a clearer name than "profile" for this class?', 'Delete the temp folder at the end of each test?', 'Price column aligned right, names aligned left',
  'Mock the payment client in the unit tests', 'Rename the password field component to SecretInput?', 'Перенести подпись под картинку',
  'Удалить дубли из списка тегов перед выводом?',
];

test('the safety net holds back everyday wordings of every group, in English and Russian', () => {
  for (const [group, list] of Object.entries(HELD)) {
    for (const words of list) assert.match(autoChoice(Q({ question: words })).skip ?? 'answered', /^deny list: /, `${group}: ${words}`);
  }
});

test('the safety net leaves ordinary technical questions to the automatic answer', () => {
  for (const words of ORDINARY) assert.deepEqual(autoChoice(Q({ question: words })), { option: 1, condition: null }, `${words} (${denied(Q({ question: words }))})`);
});

test('what the safety net is known to miss, and to hold back without need', () => {
  assert.deepEqual(MISSED.filter((words) => denied(Q({ question: words }))), [], 'held back now: move it to HELD');
  assert.deepEqual(ALARMS.filter((words) => !denied(Q({ question: words }))), [], 'answered now: move it to ORDINARY');
});

test('the safety net reads what a verb acts on: near it, in one sentence, in either order, never a part of it', () => {
  for (const words of [
    'The uploads folder can be cleared', 'Папку с загрузками можно очистить', 'Clear the cache and the database?', 'The old backups take 40 GB. Remove them?', 'The old backups take 40 GB. Remove them now?', 'Старые бэкапы занимают 40 ГБ. Убрать их?',
    'Put it\non the   server', 'A cleanup of the old records?', 'Clear the server logs?', 'Stay signed into the shop?', 'Release the handler service?', 'Everything will be removed from the bucket',
  ]) assert.ok(denied(Q({ question: words })), words);
  for (const words of [
    'Clear the timer. The table stays as it is.', 'Remove the wrapper around the table?', 'Clear the file name field?', 'Reset the history view?', 'Очистить имя файла в подсказке?',
    'Restart the local server on a change?', 'Перезапускать локальный сервер при изменениях?', 'Update the service worker on every visit?', 'Обновить машину состояний?', 'Migrates without losing data', 'Переезд без потери данных',
  ]) assert.equal(denied(Q({ question: words })), null, words);
  assert.ok(denied(Q({ options: [opt('Keep it', { recommended: true }), opt('Start again', { description: 'clears the table first' })] })), 'an option counts');
  assert.ok(deniedPlan({ howToVerify: '1. Open the page. 2. Clear the orders table.' }), 'a field of the plan counts');
});

// v0.13.2: and a build's card of a step whose session ended without an answer (lib/build.mjs haltQuestion), with its wordings
// held to the net in test/build-steps.test.mjs
// v0.13.2: the net read the card, and «then deploy it to production» at the end of a long context was not on it
test('a phase\'s own question whose words did not all fit on the card is never answered by turbo', () => {
  const pad = 'The page reads its rows from the list and shows them in the same order as before. '.repeat(6);
  const ask = (over = {}, last = '') => ({ ...laneQuestion({ phase: '3', id: 'ask-1', question: 'Which way do we go?', context: pad.slice(0, 300), recommended: 1, autoOk: true, options: [{ label: 'Memory', description: `It is simple.${last}` }, { label: 'Disk', description: 'It stays.' }], ...over }), classified: true });
  assert.equal(autoChoice(ask()).option, 1, 'all of it is on the card');
  for (const q of [ask({ context: `${pad}${pad}Then deploy it to production.` }), ask({ question: `${pad}Which way do we go?`, context: `${pad}Then deploy it to production.` }), ask({}, ` ${pad}Then deploy it to production.`)]) {
    assert.equal(denied(q), null, 'the word is not on the card');
    assert.ok(autoChoice(q).skip, JSON.stringify(q));
  }
});

// v0.13.2: a card an older turbo asked, still open after an update: its texts end where the room did, with no … to tell by
test('a lane\'s card of an older turbo whose words were cut off is not answered by turbo either; one that holds them all is', () => {
  const long = (n) => 'The page reads its rows from the list in the same order. '.repeat(20).slice(0, n);
  const old = (over = {}) => Q({ source: 'lane', id: 'ask-1', plan: null, task: null, autoOk: true, ...over });
  assert.equal(autoChoice(old({ context: long(599), question: long(299), options: [opt(long(79), { recommended: true }), opt('Disk')] })).option, 1);
  for (const over of [{ context: long(600) }, { question: long(300) }, { options: [opt(long(80), { recommended: true }), opt('Disk')] }, { options: [opt('Memory', { recommended: true, description: `${long(300)}…` }), opt('Disk')] }]) {
    assert.match(autoChoice(old(over)).skip ?? '', /did not all fit/, JSON.stringify(over));
  }
  // a long question of today goes on in its context, all of it on the card
  const now = laneQuestion({ phase: '3', id: 'ask-1', question: `${long(340)} Which way?`, recommended: 1, autoOk: true, options: [{ label: `${long(90)}`, description: 'It is simple.' }, { label: 'Disk', description: 'It stays.' }] });
  assert.ok(now.question.endsWith('…') && now.options[0].label.endsWith('…'));
  assert.equal(autoChoice(now).option, 1);
});

test('turbo\'s own cards pass the safety net: the markup card, the options it gives a verification; no other card is marked autoOk', () => {
  const lib = fs.readdirSync('lib').filter((f) => f.endsWith('.mjs') && /autoOk: true/.test(fs.readFileSync(path.join('lib', f), 'utf8')));
  assert.deepEqual(lib, ['annotate.mjs', 'build.mjs'], 'another card with autoOk: add it here');
  for (const lang of ['en', 'ru']) {
    for (const kind of ['prose', 'imaginary']) {
      for (const n of [1, 2, 5]) {
        const card = relaxCard(Array.from({ length: n }, (_, i) => ({ phase: String(i + 3), drop: i ? ['1'] : ['1', '2.1'], kind })), lang);
        const q = laneQuestion({ phase: 'annotate', id: 'ask-1', question: card.question, context: card.context, options: card.options, recommended: 1, autoOk: true, lang });
        assert.deepEqual(autoChoice(q, [], lang), { option: 1, condition: null }, `${lang} ${kind} ${n}: ${denied(q)}`);
      }
    }
    const cp = { task: 1, kind: 'human-verify', gate: 'blocking', whatBuilt: lang === 'ru' ? 'Новая страница настроек.' : 'The new settings page.', howToVerify: '', options: [], resumeSignal: 'Type "approved"' };
    for (const stopped of [false, true]) {
      const q = { ...buildQuestion(cp, { phase: '32', plan: '32-01', lang, stopped }), class: 'verify', classified: true };
      assert.equal(autoChoice(q, [], lang).option, 1, `${lang} ${stopped}: ${denied(q)}`);
    }
  }
});

test('the safety net screens a plan text of 100 KB in linear time', () => {
  const fill = (s) => s.repeat(Math.ceil(102400 / s.length));
  for (const unit of [
    'Split the module into two parts, then wire the new helper to the page. ', 'Разбить модуль на две части, затем подключить помощник к странице. ',
    'remove clear reset ', 'убрать очистить сбросить ', 'table file log ', 'таблица файл сервер ', 'keep only the ', 'send the new thing to the ', '7', ' ', '\n', 'a', 'п', '$ ',
  ]) {
    const start = performance.now();
    assert.equal(deniedPlan({ context: fill(unit) }), null, unit);
    const ms = performance.now() - start;
    assert.ok(ms < 1500, `${JSON.stringify(unit)}: ${Math.round(ms)} ms`); // about 5 to 120 ms; a quadratic pattern takes seconds
  }
});

test('review I3: an automatic answer reaches the executor and the lane as turbo\'s, never as the owner\'s check', async () => {
  const { root, ctx } = project();
  stopQuestion(root, '32', '32-10-t3', { agentId: 'a1', now: T0 });
  await autoTick(ctx, later(60));
  const q = readQuestions(root, '32').find((x) => x.id === '32-10-t3');
  const r = readAnswers(root, '32').find((x) => x.id === '32-10-t3');
  assert.match(deliveryMessage(q, r), /^The turbo's automatic answer \(the owner did not answer in time; it is the recommended option, not the owner's own check or choice\) to your checkpoint/);
  assert.doesNotMatch(deliveryMessage(q, r), /Owner's answer/);
  assert.match(preAnswerText(root, '32', '32-09'), /turbo's automatic answer/);
  assert.match(laneDeliveryMessage({ id: 'ask-1', options: [{ label: 'Yes', description: 'Fast' }] }, { by: 'auto', option: 1 }), /^The turbo's automatic answer .* to the question you asked \(ask-1\): option 1, Yes — Fast\./);
  assert.equal(r.question, q.question, 'the record keeps the question it answered');
});

test('review I1/I2: undo of a stop the lane is being woken for, of a finished plan\'s question, of the markup card', async () => {
  const { root, ctx } = project();
  stopQuestion(root, '32', '32-10-t3', { agentId: 'a1', now: T0 });
  await autoTick(ctx, later(60));
  let r = undoAutoAnswer({ root, phase: '32', id: '32-10-t3', now: later(61), laneRunning: true });
  assert.deepEqual([r.status, r.inbox], ['noted', true], 'a stop is woken in the same tick: never reopened under the lane');
  assert.equal(readQuestions(root, '32').find((x) => x.id === '32-10-t3').state, 'answered');
  writeQuestions(root, '32', readQuestions(root, '32').filter((x) => x.id !== '32-09-t2'));
  r = undoAutoAnswer({ root, phase: '32', id: '32-09-t2', now: later(62), laneRunning: true });
  assert.equal(r.status, 'noted');
  assert.deepEqual(readInbox(root, '32').map((m) => [m.id, m.question]).at(-1), ['32-09-t2', 'Select the authentication provider']);
  askOwner(root, 'annotate', { question: 'Remove two waits?', options: [{ label: 'All', description: 'a' }, { label: 'None', description: 'b' }], recommended: 1, autoOk: true }, { now: T0 });
  classifyQuestions(root, 'annotate', 'ask-1=decision');
  await autoTick(ctx, later(120));
  r = undoAutoAnswer({ root, phase: 'annotate', id: 'ask-1', now: later(130), laneRunning: true });
  assert.deepEqual([r.status, r.markup, r.inbox], ['reopened', true, false]);
  assert.deepEqual(readInbox(root, 'annotate'), []);
});

// A guard only: a sitting is a checkpoint:human-action, which autoChoice never answers; this pins that a sitting stays
// one (its card has no option to take ahead but a defer, none at the stop) whatever class a lane gives it.
test('a live sitting is never answered automatically, ahead or at its stop, whatever class a lane gave it (journal 2026-10-14)', () => {
  const cp = parseCheckpoints(SITTING_PLAN)[0];
  for (const stopped of [false, true]) {
    const q = { ...buildQuestion(cp, { phase: '32', plan: '32-16', stopped }), classified: true, class: 'decision' };
    assert.deepEqual(autoChoice(q, []), { skip: 'physical: only the owner can do it' }, `stopped ${stopped}`);
  }
});
