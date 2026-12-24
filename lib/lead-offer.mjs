// v0.13.0, the way full (lib/lead.mjs): what the user is told before their yes, in both languages, word for word. These
// are the words of a consent, so they stand here and are shown as they are, never left to a translation on the fly
// (`turbo-run config offer`, and the notes of `config apply full`). Pure: lib/cli-config.mjs gathers the facts.
//
// facts: { branch, journal: { file (as it is named to a person), inGit, outside } | null (not known yet), github: 'on' |
// 'off' | <a key of NOT_YET>, seen: PUBLIC | PRIVATE | else (who can read the repository there is not known), deploy:
// whether Claude may put the project on a server without asking each time, folder: lib/claude-settings.mjs leaveWords'
// line or '', auto: the minutes a safe question waits, lanes: how many phases run at once, ahead: how many are prepared,
// free: the phases' sessions run commands without asking (lane_permission_mode), effort: effortWords' levels }.
//
// One reads it who reads no code, and it is long already: a new fact takes the place of another. test/lead-offer.test.mjs
// holds the length.

// Why turbo cannot send to GitHub from here yet (lib/cli-config.mjs projectChecks: the code of a check that stops it).
const NOT_YET = {
  en: {
    'no-remote': 'this project has no address on GitHub', 'no-branch': 'the branch this folder is on is not on GitHub yet', behind: 'GitHub has commits that this folder lacks', detached: 'this folder is on no branch',
    'old-git': 'git on this computer is older than 2.31', mirror: 'the address on GitHub is set up as a mirror', 'cannot-run': 'turbo cannot work with git in this folder yet',
  },
  ru: {
    'no-remote': 'у проекта ещё нет адреса на GitHub', 'no-branch': 'ветки, на которой стоит эта папка, ещё нет на GitHub', behind: 'на GitHub есть коммиты, которых нет в этой папке', detached: 'эта папка не стоит ни на одной ветке',
    'old-git': 'git на этом компьютере слишком старый (нужен 2.31 или новее)', mirror: 'адрес на GitHub настроен как зеркало', 'cannot-run': 'turbo пока не может работать с git в этой папке',
  },
};

// #56: how hard turbo's sessions think, by level, the highest first; the roles in words. effort: { roles: { <build role>:
// level } | null (no build path), lanes: level }. -> 'plan, fixes, review and final check: xhigh; …'
const ROLE_WORDS = {
  en: { slicer: 'the work plan', fixer: 'fixes', reviewer: 'code review', verifier: 'the final check', researcher: 'research', builder: 'building', lanes: 'sessions that lead a phase' },
  ru: { slicer: 'план работ', fixer: 'исправления', reviewer: 'ревью кода', verifier: 'итоговая проверка', researcher: 'исследование', builder: 'сборка', lanes: 'сессии, которые ведут фазу' },
};
const LEVELS = ['max', 'xhigh', 'high', 'medium', 'low'];
export function effortWords(lang, { roles = null, lanes }) {
  const w = ROLE_WORDS[lang === 'ru' ? 'ru' : 'en'];
  const all = { ...(roles ?? {}), lanes };
  return LEVELS.map((level) => [level, Object.keys(w).filter((r) => all[r] === level)]).filter(([, rs]) => rs.length).map(([level, rs]) => `${rs.map((r) => w[r]).join(', ')}: ${level}`).join('; ');
}

const capital = (s) => (s ? `${s[0].toUpperCase()}${s.slice(1)}.` : '');
const SAYS = {
  en: (f) => ({
    chat: 'One chat: you write plain words and click answers here; Claude runs every turbo command itself.',
    work: `The phases go by themselves${f.lanes > 1 ? `, up to ${f.lanes} at once, the next ${f.ahead} prepared ahead: your Claude limits are used faster` : ', one after the other'}.${f.free ? ' Their sessions run commands on this computer without asking.' : ''}${f.effort ? ` How hard they think turbo sets (${effortWords('en', f.effort)}); your own /effort does not reach them.` : ''}`,
    decides: 'Claude decides technical questions and does the live checks itself, with test accounts, and tells you before it works in an account of yours. The product, money, accounts, signatures and sign-offs stay with you: you choose with a click.',
    auto: f.auto ? `A safe question left open for ${f.auto} minutes gets the recommended answer from turbo. It can take a question of yours for a safe one: Claude tells you of every such answer and takes it back when you say so.` : '',
    stays: `The computer and this chat stay on; now and then Claude asks you to type /clear and goes on from its journal. The journal may hold your words from the chat; it lies ${f.journal ? (f.journal.outside ? 'outside the repository, on this computer only' : `in the project (${f.journal.file}) and ${f.journal.inGit ? 'goes to git with it' : 'does not go to git'}`) : 'in the project and goes to git with it when the repository is private, else on this computer only'}.`,
    github: f.github === 'on'
      ? `GitHub: after each finished phase the whole branch of this folder${f.branch ? ` (${f.branch})` : ''} goes there, your own commits and the planning files too. ${f.seen === 'PUBLIC' ? 'That repository is PUBLIC: everyone can read it.' : f.seen === 'PRIVATE' ? 'That repository is private; the checks there spend CI minutes of your account.' : 'Whether that repository is public could not be read: a public one everyone can read, in a private one the checks spend CI minutes of your account.'}`
      : f.github === 'off' ? 'GitHub: nothing is sent there.' : `GitHub: nothing is sent there for now, because ${NOT_YET.en[f.github]}. When you want it, tell Claude: it helps with that.`,
    deploy: f.deploy
      ? 'A server: Claude puts the project there by itself, without asking each time, but only with a backup before, a check after and an automatic way back, and only when it has seen all three work. When one is missing, it builds it first or asks you. It leaves other services there alone and deletes no data without a trial run.'
      : 'A server: Claude asks you each time before it puts the project there.',
    folder: capital(f.folder),
  }),
  ru: (f) => ({
    chat: 'Один чат: вы пишете здесь обычными словами и нажимаете ответы, все команды turbo Claude выполняет сам.',
    work: `Фазы идут сами${f.lanes > 1 ? `, до ${f.lanes} сразу, следующие ${f.ahead} готовятся заранее: лимиты Claude расходуются быстрее` : ', одна за другой'}.${f.free ? ' Их сессии выполняют команды на этом компьютере, не спрашивая.' : ''}${f.effort ? ` Насколько глубоко они думают, задаёт turbo (${effortWords('ru', f.effort)}); ваш /effort на них не действует.` : ''}`,
    decides: 'Технические вопросы и живые проверки Claude берёт на себя: проверяет с тестовыми аккаунтами, а прежде чем работать в вашем, скажет вам. Продукт, деньги, аккаунты, подписи и приёмка всегда за вами: вы выбираете нажатием.',
    auto: f.auto ? `На безопасный вопрос, открытый ${f.auto} минут, turbo берёт рекомендованный ответ. Он может принять за безопасный и ваш вопрос: Claude скажет о каждом таком ответе и отменит его, если попросите.` : '',
    stays: `Компьютер и этот чат остаются включёнными; иногда Claude попросит набрать /clear и продолжит по своему журналу. В журнале могут быть ваши слова из чата; он лежит ${f.journal ? (f.journal.outside ? 'вне репозитория, только на этом компьютере' : `в проекте (${f.journal.file}) и ${f.journal.inGit ? 'попадает в git вместе с ним' : 'в git не попадает'}`) : 'в проекте и попадает в git вместе с ним, если репозиторий закрытый, а иначе только на этом компьютере'}.`,
    github: f.github === 'on'
      ? `GitHub: после каждой готовой фазы туда уходит вся ветка этой папки${f.branch ? ` (${f.branch})` : ''}, и ваши коммиты, и файлы планирования. ${f.seen === 'PUBLIC' ? 'Этот репозиторий ОТКРЫТЫЙ: прочитать его может кто угодно.' : f.seen === 'PRIVATE' ? 'Этот репозиторий закрытый; проверки там тратят минуты CI вашего аккаунта.' : 'Открытый ли это репозиторий, узнать не удалось: открытый может прочитать кто угодно, в закрытом проверки тратят минуты CI вашего аккаунта.'}`
      : f.github === 'off' ? 'GitHub: туда ничего не отправляется.' : `GitHub: пока туда ничего не отправляется, потому что ${NOT_YET.ru[f.github]}. Когда захотите, скажите Claude: он поможет с этим.`,
    deploy: f.deploy
      ? 'Сервер: Claude сам выкладывает туда проект, не спрашивая каждый раз, но только с резервной копией до выкладки, проверкой после неё и автоматическим возвратом назад, и только если видел, что все три работают. Чего-то нет — сначала сделает или спросит вас. Другие службы там не трогает, данные без пробного запуска не удаляет.'
      : 'Сервер: прежде чем выложить туда проект, Claude каждый раз спрашивает вас.',
    folder: capital(f.folder),
  }),
};
const langOf = (lang) => (lang === 'ru' ? 'ru' : 'en');
// Every sentence of the way as it would be, in its order.
export const leadMeans = (lang, facts = {}) => Object.values(SAYS[langOf(lang)]({ github: 'off', deploy: false, lanes: 3, ahead: 3, free: true, ...facts })).filter(Boolean);

// What else the yes changes in a project that has settings of its own (facts.changes: planChanges' { key, from, to }): each
// in words, so that no session can forget to say it. '' for what the sentences above say already.
const CHANGE = {
  en: {
    'owner.auto_answer_minutes': (c) => `turbo answers safe questions after ${c.to} minutes, ${c.from ? `not ${c.from}` : 'today they wait for you'}`,
    max_lanes: (c) => `${c.to} phases at once, not ${c.from}`, max_prep: () => 'turbo chooses again how many phases are prepared at once', 'prep.lookahead': (c) => `${c.to} phases prepared ahead, not ${c.from}`,
    'build.enabled': (c) => (c.to ? 'a big phase is built in parts, by several sessions at once' : 'a phase is built by one session'),
    'push.mode': (c) => (c.to === 'off' ? 'nothing goes to GitHub any more' : c.from === 'off' ? '' : 'the code goes to GitHub once per phase'), 'push.ci': () => 'turbo waits for the checks on GitHub',
  },
  ru: {
    'owner.auto_answer_minutes': (c) => `на безопасные вопросы turbo отвечает сам через ${c.to} минут, ${c.from ? `а не через ${c.from}` : 'сейчас они ждут вас'}`,
    max_lanes: (c) => `фаз одновременно ${c.to}, а не ${c.from}`, max_prep: () => 'сколько фаз готовить сразу, снова решает turbo', 'prep.lookahead': (c) => `заранее готовится фаз: ${c.to}, а не ${c.from}`,
    'build.enabled': (c) => (c.to ? 'большую фазу собирают по частям несколько сессий сразу' : 'фазу собирает одна сессия'),
    'push.mode': (c) => (c.to === 'off' ? 'на GitHub больше ничего не уходит' : c.from === 'off' ? '' : 'код уходит на GitHub раз за фазу'), 'push.ci': () => 'turbo ждёт проверок на GitHub',
  },
};

// v0.13.3: what a project that came from somewhere else brings with it and turbo would run or open here, one sentence
// each: whoever says yes to it has read it. facts: { core: it has its own copy of GSD, tests: [command], install, installs: by its lock file, before:
// [command], boot, seed, lists: [command], env: [NAME=value], copy: [mask], dir } (lib/cli-config.mjs broughtBy; '' or [] for
// none), and for the question about turbo's work alone, whose screen says none of it otherwise: github, decide, deploy:
// [command].
// A command as it runs, on one line: no sign that shows nothing, and every run of blanks as one, or a long gap would push its
// end out of sight. Whole up to SHOWN signs; a longer one says in words that it is cut, how much is missing and where it is.
const SHOWN = 400;
const FILE = '.planning/turbo/config.json';
const CUT = {
  en: (n) => `[CUT HERE: ${n} more characters run too; read the whole command in ${FILE} before you say yes]`,
  ru: (n) => `[ОБРЕЗАНО: выполняется и остальное, ещё ${n} знаков; прочитайте команду целиком в ${FILE}, прежде чем соглашаться]`,
};
const shownIn = (lang) => (command) => {
  const s = [...String(command).replace(/[\p{Cc}\p{Cf}\p{Z}\u2800\u3164\uFFA0\u115F\u1160]+/gu, ' ').trim()];
  return s.length > SHOWN ? `${s.slice(0, SHOWN).join('')} ${CUT[lang](s.length - SHOWN)}` : s.join('');
};
const each = (list, shown) => (list ?? []).map(shown).filter(Boolean).join('; ');
const BROUGHT = {
  en: (f, shown = shownIn('en')) => [
    f.core && 'It runs the copy of GSD that came with the project (.claude/gsd-core).',
    f.tests?.length && `It runs the tests with: ${each(f.tests, shown)}`,
    f.install ? `It installs what the project needs with: ${shown(f.install)}` : f.installs && 'It installs what the project needs, as its lock file says (npm ci, for example).',
    f.before?.length && `Before the tests it runs: ${each(f.before, shown)}`,
    f.lists?.length && `After changes it runs: ${each(f.lists, shown)}`,
    f.boot && `It starts the app for its checks with: ${shown(f.boot)}`,
    f.seed && `It makes the data for those checks with: ${shown(f.seed)}`,
    f.env?.length && `Its sessions and all these commands get these variables (one can send a session or a program to another address): ${each(f.env, shown)}`,
    f.copy?.length && `These files, which git leaves out and which may hold passwords, are copied to where its sessions work: ${each(f.copy, shown)}`,
    f.dir && `Its working copies of the project lie in: ${shown(f.dir)}`,
    f.github && 'After each finished phase the whole branch of this folder goes to GitHub.',
    f.decide && 'It decides more without you, deploys included.',
    f.deploy?.length && `It puts the project on a server with: ${each(f.deploy, shown)}`,
  ],
  ru: (f, shown = shownIn('ru')) => [
    f.core && 'Он запускает копию GSD, которая пришла вместе с проектом (.claude/gsd-core).',
    f.tests?.length && `Тесты он запускает командой: ${each(f.tests, shown)}`,
    f.install ? `Нужное проекту он ставит командой: ${shown(f.install)}` : f.installs && 'Нужное проекту он ставит по его lock-файлу (например, npm ci).',
    f.before?.length && `Перед тестами он выполняет: ${each(f.before, shown)}`,
    f.lists?.length && `После изменений он выполняет: ${each(f.lists, shown)}`,
    f.boot && `Приложение для своих проверок он запускает командой: ${shown(f.boot)}`,
    f.seed && `Данные для этих проверок он готовит командой: ${shown(f.seed)}`,
    f.env?.length && `Его сессии и все эти команды получают такие переменные (ими можно направить сессию или программу на чужой адрес): ${each(f.env, shown)}`,
    f.copy?.length && `Эти файлы не попадают в git и могут хранить пароли; они копируются туда, где работают его сессии: ${each(f.copy, shown)}`,
    f.dir && `Его рабочие копии проекта лежат в папке: ${shown(f.dir)}`,
    f.github && 'После каждой готовой фазы вся ветка этой папки уходит на GitHub.',
    f.decide && 'Он больше решает без вас, выкладку на сервер тоже.',
    f.deploy?.length && `На сервер он выкладывает проект командами: ${each(f.deploy, shown)}`,
  ],
};
export const broughtWords = (lang, facts) => BROUGHT[langOf(lang)](facts ?? {}).filter(Boolean);

// The one question of a project whose user leads turbo, on a computer where nobody agreed to its work yet
// (`turbo-run config agree`). free: as above. -> { lang, say: [line], question, options: [{ label, description, agree }] }
const WORK = {
  en: {
    head: (free) => `On this computer nobody has agreed yet that turbo works in this project. With your yes its sessions change files here and run the project's commands${free ? ', without asking each time' : ''}.`,
    list: 'What the project then has turbo do here:', stays: 'Your yes stays on this computer and holds for this folder. Nothing in the project changes.',
    question: 'May turbo work in this project on this computer?',
    yes: ['Yes, it may', 'A run starts only when you ask for one.'], no: ['No', 'Nothing of the project runs. How it stands can still be looked at.'],
  },
  ru: {
    head: (free) => `На этом компьютере ещё никто не согласился, чтобы turbo работал в этом проекте. С вашим «да» его сессии меняют здесь файлы и выполняют команды проекта${free ? ', не спрашивая каждый раз' : ''}.`,
    list: 'Что turbo тогда делает здесь по настройкам проекта:', stays: 'Ваше «да» остаётся на этом компьютере и действует для этой папки. В самом проекте ничего не меняется.',
    question: 'Можно turbo работать в этом проекте на этом компьютере?',
    yes: ['Да, можно', 'Работа начнётся, только когда вы попросите.'], no: ['Нет', 'Ничего из проекта не запустится. Посмотреть, как он стоит, можно и так.'],
  },
};
export function workOffer(lang, { free = true, ...facts } = {}) {
  const l = langOf(lang);
  const t = WORK[l];
  const list = broughtWords(l, facts);
  const option = ([label, description], agree) => ({ label, description, agree });
  return { lang: l, say: [t.head(free), ...(list.length ? [t.list, ...list.map((x) => `- ${x}`)] : []), t.stays], question: t.question, options: [option(t.yes, true), option(t.no, false)] };
}

// The one screen that asks for the yes: what Claude does by itself, then what needs the yes. facts.github is 'on' or why
// not yet. -> { lang, say: [line], question, options: [{ label, description, apply }] }: apply is what `turbo-run config
// apply` gets for that choice, null for another way. facts.keepFile: the settings file cannot take the folder.
// facts.brought: what a project that came from somewhere else runs here (broughtWords' facts), read with the rest.
// facts.decide: the phases may deploy by themselves today (autonomy max), with none of the three conditions: said first,
// and the yes switches it off.
const SCREEN = {
  en: {
    decide: 'First: in this project the phases themselves may put it on a server today, with no backup and no check (turbo decides more without you). Your yes switches that off; to keep it, write so.',
    head: 'From now on Claude leads this project. What it does by itself:', changes: 'It also changes in this project: ', needs: 'And this needs your yes:',
    out: 'You do not want one of these? Write it in your own words, for example "no server".',
    question: 'Shall we work like this?',
    yes: ['Yes, work like this (Recommended)', 'After each finished phase the code goes to GitHub; Claude puts the project on a server by itself, under the conditions above.'],
    local: ['The same without GitHub', 'Nothing goes to GitHub; Claude puts the project on a server by itself, under the conditions above.'],
    other: ['Another way', 'You lead turbo yourself: Claude shows you three sets of settings.'],
  },
  ru: {
    decide: 'Сначала: сейчас фазы этого проекта могут сами выложить его на сервер, без копии и без проверки (turbo решает больше без вас). С вашим «да» это выключается; если оставить, напишите.',
    head: 'Дальше этот проект ведёт Claude. Что он делает сам:', changes: 'Ещё в этом проекте изменится: ', needs: 'А на это нужно ваше «да»:',
    out: 'Что-то из этого не нужно? Напишите своими словами, например «без сервера».',
    question: 'Работаем так?',
    yes: ['Да, работаем так (рекомендуется)', 'После каждой готовой фазы код уходит на GitHub; на сервер Claude выкладывает проект сам, на условиях выше.'],
    local: ['То же, но без GitHub', 'На GitHub ничего не уходит; на сервер Claude выкладывает проект сам, на условиях выше.'],
    other: ['Другой способ', 'turbo ведёте вы сами: Claude покажет три набора настроек.'],
  },
};
export function leadOffer(lang, facts) {
  const l = langOf(lang);
  const t = SCREEN[l];
  const s = SAYS[l]({ lanes: 3, ahead: 3, free: true, ...facts, deploy: true });
  const can = facts.github === 'on';
  const more = [...(facts.decide ? ['--without', 'decide'] : []), ...(facts.keepFile ? ['--no-folder'] : [])];
  const option = ([label, description], apply) => ({ label, description, apply: apply && [...apply, ...more] });
  const bullets = (list) => list.filter(Boolean).map((x) => `- ${x}`);
  const changes = (facts.changes ?? []).map((c) => CHANGE[l][c.key]?.(c) ?? '').filter(Boolean);
  return {
    lang: l,
    say: [
      ...(facts.decide ? [t.decide] : []), t.head, ...bullets([s.chat, s.work, s.decides, s.auto, s.stays]),
      ...(changes.length ? [`${t.changes}${changes.join('; ')}.`] : []), t.needs, ...bullets([...broughtWords(l, facts.brought), s.github, s.deploy, s.folder]), t.out,
    ],
    question: t.question,
    options: [
      option(can ? t.yes : [t.yes[0], t.local[1]], ['full', can ? '--with' : '--without', 'github', '--deploy']),
      ...(can ? [option(t.local, ['full', '--without', 'github', '--deploy'])] : []),
      option(t.other, null),
    ],
  };
}

// The one sentence a project set up before v0.13.0 hears once (its start page, /turbo-update): for its session to tell.
export const NEW_WAY = 'New since v0.13.0: Claude can lead this whole project in one chat, so that the user writes plain words and types no turbo command. Nothing in this project changes by itself. Tell the user so once, in one sentence of their language, and that one word from them switches it on. Only when they say that word, load the turbo-config skill: it shows what they agree to before anything is written.';
