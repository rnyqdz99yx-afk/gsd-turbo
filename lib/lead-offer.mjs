// v0.12.3, the way full (lib/lead.mjs): what the user is told before their yes, in both languages, word for word. These
// are the words of a consent, so they stand here and are shown as they are, never left to a translation on the fly
// (`turbo-run config offer`, and the notes of `config apply full`). Pure: lib/cli-config.mjs gathers the facts.
//
// facts: { branch, journal: { file, inGit } | null (not known yet), github: 'on' | 'off' | <a key of NOT_YET>, deploy:
// whether Claude may put the project on a server without asking each time, folder: lib/claude-settings.mjs leaveWords'
// line or '', auto: the minutes a safe question waits, lanes: how many phases run at once, ahead: how many are prepared }.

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

const capital = (s) => (s ? `${s[0].toUpperCase()}${s.slice(1)}.` : '');
const SAYS = {
  en: (f) => ({
    chat: 'One chat: Claude leads the project in the Claude Code session you open in this project folder. You write plain words and click answers; Claude runs every turbo command itself, and you need none.',
    work: `The phases go by themselves${f.lanes > 1 ? `: up to ${f.lanes} at the same time when they do not depend on each other, and the next ${f.ahead} are prepared ahead, so your Claude limits are used faster` : ', one after the other'}.${f.auto ? ` A question turbo takes for safe, left open for ${f.auto} minutes, gets the recommended answer; Claude tells you and takes it back when you say so.` : ''}`,
    decides: 'Claude decides technical questions itself and records them as its own answers, never as yours. Decisions about the product, money, accounts, signatures and sign-offs always come to you, as a choice to click, the recommended one first.',
    checks: 'Claude does the live checks itself, with test accounts it makes. Before it works in an account of yours, it tells you.',
    journal: `Claude keeps a journal, to go on from the same place after a break: ${f.journal ? `${f.journal.file} (${f.journal.inGit ? 'it goes to git with the project' : 'it does not go to git'})` : 'in a private repository a file of the project, which goes to git with it; for a public repository, or one Claude cannot tell about, a file outside the repository, on this computer only'}. It may hold your words as you wrote them in the chat.`,
    github: f.github === 'on'
      ? `GitHub: after each finished phase the branch this folder is on${f.branch ? ` (${f.branch})` : ''} goes to GitHub with everything on it that GitHub does not have yet, your own commits and the planning files too; on a public repository everyone can read it. The finished phase is merged into that branch first, so a failed automatic check shows on GitHub until the phase has fixed it. On a private repository each run of the checks spends CI minutes of your account.`
      : f.github === 'off' ? 'GitHub: nothing is sent there.' : `GitHub: nothing is sent there for now, because ${NOT_YET.en[f.github]}. When you want it, tell Claude: it helps with that and switches GitHub on.`,
    deploy: f.deploy
      ? 'A server: Claude puts the project there by itself, without asking each time, but only when there is a backup before, a check afterwards that everything works and an automatic way back, and it has seen all three work. When one is missing, it builds it first or asks you. It leaves other services on that server alone and never deletes data without a trial run.'
      : 'A server: Claude asks you each time before it puts the project there.',
    folder: capital(f.folder),
  }),
  ru: (f) => ({
    chat: 'Один чат: проект ведёт Claude, в сессии Claude Code, которую вы открываете в папке проекта. Вы пишете обычными словами и нажимаете ответы; все команды turbo Claude выполняет сам, вам не нужна ни одна.',
    work: `Фазы идут сами${f.lanes > 1 ? `: до ${f.lanes} одновременно, если они не зависят друг от друга, и следующие ${f.ahead} готовятся заранее, поэтому лимиты Claude расходуются быстрее` : ', одна за другой'}.${f.auto ? ` Если вопрос, который turbo считает безопасным, открыт ${f.auto} минут, берётся рекомендованный ответ; Claude скажет вам об этом и отменит его, если вы попросите.` : ''}`,
    decides: 'Технические вопросы Claude решает сам и записывает как свои ответы, не как ваши. Решения о продукте, деньгах, аккаунтах, подписях и приёмке всегда приходят к вам: вы выбираете нажатием, рекомендованный вариант стоит первым.',
    checks: 'Живые проверки Claude делает сам, с тестовыми аккаунтами, которые сам и заводит. Прежде чем работать в вашем аккаунте, он скажет вам об этом.',
    journal: `Claude ведёт журнал, чтобы после перерыва продолжить с того же места: ${f.journal ? `${f.journal.file} (${f.journal.inGit ? 'он попадает в git вместе с проектом' : 'в git он не попадает'})` : 'в закрытом репозитории это файл проекта, и он попадает в git вместе с ним; если репозиторий открытый или Claude не может это узнать, файл лежит вне репозитория, только на этом компьютере'}. В журнале могут быть ваши слова так, как вы написали их в чате.`,
    github: f.github === 'on'
      ? `GitHub: после каждой готовой фазы ветка, на которой стоит эта папка${f.branch ? ` (${f.branch})` : ''}, уходит на GitHub со всем, чего там ещё нет: и с вашими коммитами, и с файлами планирования; в открытом репозитории это может прочитать кто угодно. Готовая фаза сначала вливается в эту ветку, поэтому, если автоматическая проверка не прошла, это видно на GitHub, пока фаза её не исправит. В закрытом репозитории каждый запуск проверок тратит минуты CI вашего аккаунта.`
      : f.github === 'off' ? 'GitHub: туда ничего не отправляется.' : `GitHub: пока туда ничего не отправляется, потому что ${NOT_YET.ru[f.github]}. Когда захотите, скажите Claude: он поможет с этим и включит GitHub.`,
    deploy: f.deploy
      ? 'Сервер: Claude сам выкладывает туда проект, не спрашивая каждый раз, но только если есть резервная копия до выкладки, проверка после неё, что всё работает, и автоматический возврат к прежней версии, и он видел, что все три работают. Если чего-то нет, он сначала это сделает или спросит вас. Другие службы на том же сервере он не трогает и никогда не удаляет данные без пробного запуска.'
      : 'Сервер: прежде чем выложить туда проект, Claude каждый раз спрашивает вас.',
    folder: capital(f.folder),
  }),
};
const langOf = (lang) => (lang === 'ru' ? 'ru' : 'en');
// Every sentence of the way as it would be, in its order.
export const leadMeans = (lang, facts = {}) => Object.values(SAYS[langOf(lang)]({ github: 'off', deploy: false, lanes: 3, ahead: 3, ...facts })).filter(Boolean);

// The one screen that asks for the yes: what Claude does by itself, then what needs the yes. facts.github is 'on' or why
// not yet. -> { lang, say: [line], question, options: [{ label, description, apply }] }: apply is what `turbo-run config
// apply` gets for that choice, null for another way. facts.keepFile: the settings file cannot take the folder.
const SCREEN = {
  en: {
    head: 'From now on Claude leads this project. What it does by itself:', needs: 'And what needs your yes, since it leaves this computer or changes its settings:',
    question: 'Shall we work like this?',
    yes: ['Yes, work like this (Recommended)', 'After each finished phase the code goes to GitHub; Claude puts the project on a server by itself under the conditions above.'],
    yesLocal: ['Yes, work like this (Recommended)', 'Claude puts the project on a server by itself under the conditions above; GitHub stays off until you say so.'],
    local: ['The same without GitHub', 'The code stays on this computer; everything else is the same.'],
    other: ['Another way', 'You lead turbo yourself: Claude shows you three sets of settings.'],
  },
  ru: {
    head: 'Дальше этот проект ведёт Claude. Что он делает сам:', needs: 'А на это нужно ваше «да», потому что оно уходит с этого компьютера или меняет его настройки:',
    question: 'Работаем так?',
    yes: ['Да, работаем так (рекомендуется)', 'После каждой готовой фазы код уходит на GitHub; Claude сам выкладывает проект на сервер на условиях выше.'],
    yesLocal: ['Да, работаем так (рекомендуется)', 'Claude сам выкладывает проект на сервер на условиях выше; GitHub выключен, пока вы не скажете.'],
    local: ['То же, но без GitHub', 'Код остаётся на этом компьютере; всё остальное так же.'],
    other: ['Другой способ', 'turbo ведёте вы сами: Claude покажет три набора настроек.'],
  },
};
export function leadOffer(lang, facts) {
  const l = langOf(lang);
  const t = SCREEN[l];
  const s = SAYS[l]({ lanes: 3, ahead: 3, ...facts, deploy: true });
  const can = facts.github === 'on';
  const option = ([label, description], apply) => ({ label, description, apply: apply && [...apply, ...(facts.keepFile ? ['--no-folder'] : [])] });
  const bullets = (list) => list.filter(Boolean).map((x) => `- ${x}`);
  return {
    lang: l,
    say: [t.head, ...bullets([s.chat, s.work, s.decides, s.checks, s.journal]), t.needs, ...bullets([s.github, s.deploy, s.folder])],
    question: t.question,
    options: [
      option(can ? t.yes : t.yesLocal, ['full', can ? '--with' : '--without', 'github', '--deploy']),
      ...(can ? [option(t.local, ['full', '--without', 'github', '--deploy'])] : []),
      option(t.other, null),
    ],
  };
}

// The one sentence a project set up before v0.12.3 hears once (its start page, /turbo-update): for its session to tell.
export const NEW_WAY = 'New since v0.12.3: Claude can lead this whole project in one chat, so that the user writes plain words and types no turbo command. Nothing in this project changes by itself. Tell the user so once, in one sentence of their language, and that one word from them switches it on; then load the turbo-config skill and show what they agree to.';
