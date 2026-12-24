import { test } from 'node:test';
import assert from 'node:assert/strict';
import { leaveWords } from '../lib/claude-settings.mjs';
import { DEFAULTS, deepMerge } from '../lib/config.mjs';
import { leadMeans, leadOffer } from '../lib/lead-offer.mjs';
import { WAYS, WAY_NAMES, applyChanges, notesFor, planChanges, workFacts } from '../lib/workflow-config.mjs';

// v0.13.0: the words the user says yes to, in both languages. One reads them who reads no code: the screen may lose a
// line for a new one, it does not grow.
const LANGS = ['ru', 'en'];
const cfg = (over = {}) => deepMerge(structuredClone(DEFAULTS), over);
const journal = { file: '.planning/CONTROLLER-JOURNAL.md', inGit: true, outside: false };
const folder = (lang) => leaveWords({ state: 'add', dir: 'D:\\Projects\\shop.turbo' }, lang);
const effort = workFacts(cfg()).effort;
const full = (lang, over = {}) => leadOffer(lang, { effort, branch: 'main', github: 'on', seen: 'PRIVATE', journal, folder: folder(lang), auto: 10, ...over });
const one = (o, re) => {
  const hit = o.say.filter((l) => re.test(l));
  assert.equal(hit.length, 1, `${re}: ${JSON.stringify(o.say)}`);
  return hit[0];
};

test('the screen is no longer than the first one was, and its last part, what needs the yes, holds the three things and the way to leave one out', () => {
  for (const [lang, max] of [['ru', 2148], ['en', 2210]]) {
    for (const seen of ['PRIVATE', 'PUBLIC', 'UNKNOWN']) {
      const o = full(lang, { seen });
      assert.ok(o.say.join('\n').length <= max, `${lang} ${seen}: ${o.say.join('\n').length}`);
      assert.ok(o.say.length <= 11, String(o.say.length));
    }
    const o = full(lang);
    const at = o.say.findIndex((l) => (lang === 'ru' ? /^А на это нужно ваше «да»:$/ : /^And this needs your yes:$/).test(l));
    assert.deepEqual(o.say.slice(at + 1, -1).map((l) => l.slice(2, 9)), lang === 'ru' ? ['GitHub:', 'Сервер:', 'Настрой'] : ['GitHub:', 'A serve', 'Claude ']);
    assert.match(o.say.at(-1), lang === 'ru' ? /не нужно\? Напишите своими словами, например «без сервера»/ : /Write it in your own words, for example "no server"/);
    for (const l of [...o.say, o.question, ...o.options.flatMap((x) => [x.label, x.description])]) assert.doesNotMatch(l, /\/turbo-|turbo-run|undefined|null/, l);
  }
});

test('what is said by itself: the commands on this computer without asking, whose questions stay whose, that turbo can mistake one, the computer that stays on, the journal and where it lies', () => {
  const ru = full('ru');
  one(ru, /до 3 сразу, следующие 3 готовятся заранее: лимиты Claude расходуются быстрее\. Их сессии выполняют команды на этом компьютере, не спрашивая/);
  one(ru, /Продукт, деньги, аккаунты, подписи и приёмка всегда за вами/);
  one(ru, /открытый 10 минут, turbo берёт рекомендованный ответ\. Он может принять за безопасный и ваш вопрос: Claude скажет о каждом таком ответе и отменит его/);
  one(ru, /Компьютер и этот чат остаются включёнными; иногда Claude попросит набрать \/clear.*ваши слова из чата; он лежит в проекте \(\.planning\/CONTROLLER-JOURNAL\.md\) и попадает в git/);
  one(full('en'), /run commands on this computer without asking/);
  one(full('en'), /It can take a question of yours for a safe one/);
  one(full('ru', { journal: { file: 'C:/x/J.md', inGit: false, outside: true } }), /он лежит вне репозитория, только на этом компьютере\./);
  one(full('ru', { journal: null }), /если репозиторий закрытый, а иначе только на этом компьютере/);
  // what does not hold in a project is not said there
  assert.ok(!full('ru', { free: false }).say.some((l) => /не спрашивая\./.test(l)));
  assert.ok(!full('ru', { auto: 0 }).say.some((l) => /безопасный/.test(l)));
  one(full('ru', { lanes: 1 }), /^- Фазы идут сами, одна за другой\./);
  one(full('ru', { lanes: 5 }), /до 5 сразу/);
});

// #56: people expect their /effort to reach turbo's sessions
test('how hard the sessions think is said in words, by level, and that the user\'s own /effort does not reach them', () => {
  one(full('en'), /How hard they think turbo sets \(the work plan, fixes, code review, the final check: xhigh; research, building, sessions that lead a phase: high\); your own \/effort does not reach them\./);
  one(full('ru'), /Насколько глубоко они думают, задаёт turbo \(план работ, исправления, ревью кода, итоговая проверка: xhigh; исследование, сборка, сессии, которые ведут фазу: high\); ваш \/effort на них не действует\./);
  // without the build path only the sessions that lead a phase are there
  one(full('en', { effort: workFacts(cfg({ build: { enabled: false } })).effort }), /turbo sets \(sessions that lead a phase: high\)/);
});

test('who can read the repository on GitHub is said where it can be read; why nothing goes there yet where it cannot be sent', () => {
  one(full('ru', { seen: 'PUBLIC' }), /Этот репозиторий ОТКРЫТЫЙ: прочитать его может кто угодно/);
  one(full('ru'), /Этот репозиторий закрытый; проверки там тратят минуты CI/);
  one(full('ru', { seen: 'UNKNOWN' }), /узнать не удалось: открытый может прочитать кто угодно/);
  one(full('en', { seen: 'PUBLIC' }), /PUBLIC: everyone can read it/);
  for (const [github, ru, en] of [['no-remote', /ещё нет адреса на GitHub/, /has no address on GitHub/], ['behind', /есть коммиты, которых нет/, /has commits that this folder lacks/], ['no-branch', /ещё нет на GitHub/, /is not on GitHub yet/], ['old-git', /слишком старый/, /older than 2\.31/], ['mirror', /зеркало/, /mirror/], ['detached', /ни на одной ветке/, /on no branch/], ['cannot-run', /не может работать с git/, /cannot work with git/]]) {
    for (const [lang, re] of [['ru', ru], ['en', en]]) {
      const o = full(lang, { github });
      assert.match(one(o, /^- GitHub/), re);
      assert.deepEqual(o.options.map((x) => x.apply), [['full', '--without', 'github', '--deploy'], null], `${lang} ${github}`);
    }
  }
});

test('the options say what they do; the one without GitHub still deploys and says so', () => {
  const o = full('ru');
  assert.deepEqual(o.options, [
    { label: 'Да, работаем так (рекомендуется)', description: 'После каждой готовой фазы код уходит на GitHub; на сервер Claude выкладывает проект сам, на условиях выше.', apply: ['full', '--with', 'github', '--deploy'] },
    { label: 'То же, но без GitHub', description: 'На GitHub ничего не уходит; на сервер Claude выкладывает проект сам, на условиях выше.', apply: ['full', '--without', 'github', '--deploy'] },
    { label: 'Другой способ', description: 'turbo ведёте вы сами: Claude покажет три набора настроек.', apply: null },
  ]);
  assert.equal(full('ru', { github: 'no-remote' }).options[0].description, o.options[1].description);
  assert.equal(o.question, 'Работаем так?');
  assert.deepEqual(full('en', { keepFile: true }).options[0].apply, ['full', '--with', 'github', '--deploy', '--no-folder']);
  assert.equal(leadOffer('de', { github: 'on' }).lang, 'en');
});

test('a project with settings of its own hears every change the lines do not name; phases that may deploy by themselves come first, and the yes ends that', () => {
  const own = cfg({ max_lanes: 1, max_prep: null, owner: { auto_answer_minutes: 0 }, build: { enabled: false }, push: { mode: 'after-wave', ci: 'none' }, prep: { lookahead: 5 }, autonomy: 'max' });
  const { changes } = planChanges(own, 'full', { on: ['github'], off: ['decide'], deploy: true });
  assert.deepEqual(changes.map((c) => c.key).sort(), ['autonomy', 'build.enabled', 'lead', 'max_lanes', 'owner.auto_answer_minutes', 'prep.lookahead', 'push.ci', 'push.mode']);
  const line = one(full('ru', { changes }), /^Ещё в этом проекте изменится: /);
  for (const w of ['через 10 минут, сейчас они ждут вас', 'фаз одновременно 3, а не 1', 'собирают по частям несколько сессий сразу', 'раз за фазу', 'ждёт проверок на GitHub', 'готовится фаз: 3, а не 5']) assert.ok(line.includes(w), w);
  assert.match(one(full('en', { changes }), /^It also changes in this project: /), /3 phases at once, not 1; .*once per phase/);
  // only lead is said by the screen itself, decide by its own line: nothing else may be missing
  for (const lang of LANGS) assert.equal(one(full(lang, { changes }), lang === 'ru' ? /^Ещё/ : /^It also/).split('; ').length, 6);
  assert.match(one(full('ru', { changes: [{ key: 'push.mode', from: 'after-phase', to: 'off' }] }), /^Ещё/), /на GitHub больше ничего не уходит/);
  const o = full('ru', { decide: true, changes });
  assert.match(o.say[0], /^Сначала: сейчас фазы этого проекта могут сами выложить его на сервер, без копии и без проверки.*С вашим «да» это выключается; если оставить, напишите\.$/);
  assert.deepEqual(o.options[1].apply, ['full', '--without', 'github', '--deploy', '--without', 'decide']);
  assert.ok(!full('ru', { changes: planChanges(cfg(), 'full').changes.filter((c) => ['lead', 'push.mode'].includes(c.key)) }).say.some((l) => l.startsWith('Ещё')), 'nothing to add in a new project');
});

test('the notes of config apply full are the same sentences, each once; no other way has them', () => {
  const led = applyChanges(cfg({ lang: 'ru', max_lanes: 5 }), planChanges(cfg({ lang: 'ru', max_lanes: 5 }), 'full', { deploy: true }));
  const notes = notesFor(led, WAYS.full.toggles, { branch: 'trunk', journal });
  assert.ok(leadMeans('ru', { branch: 'trunk', github: 'on', deploy: true, auto: 10, lanes: 5, ahead: 3, journal, effort }).every((l) => notes.includes(l)), JSON.stringify(notes));
  assert.equal(notes.filter((n) => n.includes('GitHub')).length, 1);
  const none = leadMeans('ru', {});
  assert.ok(none.includes('Сервер: прежде чем выложить туда проект, Claude каждый раз спрашивает вас.') && none.includes('GitHub: туда ничего не отправляется.'));
  for (const w of WAY_NAMES.filter((x) => x !== 'full')) assert.ok(!notesFor(cfg(), WAYS[w].toggles).some((l) => /Claude (?:decides|puts)/.test(l)), w);
});
