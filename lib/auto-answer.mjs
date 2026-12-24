import { openQuestions } from './view.mjs';
import { attendedPhases } from './attend.mjs';
import { laneCwd, supervisorLanes } from './lanes-state.mjs';
import { cutCard, pendingCard, planCheckpoints, questionId, readAnswers, readQuestions, verifyCondition, withPhaseLock, writeQuestions } from './questions.mjs';
import { answerQuestion } from './answers.mjs';

// v0.4.0 (owner ruling 2026-10-14): an owner question left unanswered for owner.auto_answer_minutes is answered by
// turbo itself through its recommended option (by auto), for the safe questions only. The supervisor's owner tick runs
// autoTick; the owner takes an auto answer back with turbo-run answer N <id> --undo (answers.mjs undoAutoAnswer).

const errLine = (err) => String(err?.message ?? err).split(/\r?\n/)[0];

// The safety net over a question's words: the plan's own checkpoint text for a plan question (the owner card is cut
// and, in Russian, drops English sentences), the card for a lane question. What turbo never decides for the owner even
// when the plan recommends it. A word is matched whole (\p{L} around it), with the forms and prefixes listed, so
// "product" is no "prod", «продолжить» no «прод», "signal" no "sign" and «платформа» no «платить»; a false alarm only
// leaves the question to the owner, a miss can cost money or data, so in doubt a wording is held back.
// A verb every code question uses ("clear the timer", «убрать отступ») counts only near what it acts on, in one
// sentence. near(): the second within n characters after the first. acts(): the verb and its thing in either order with
// no link word between, so "remove the blank line at the end of the file" acts on the line, not the file.
// Every repeat between two words is bounded: a long plan is screened in linear time.
const W = (body) => new RegExp(`(?<!\\p{L})(?:${body})(?!\\p{L})`, 'iu');
const any = (...words) => words.join('|');
const END = '[.!?;](?: |$)';
const word = (...words) => `(?<!\\p{L})(?:${any(...words)})(?!\\p{L})`;
// the words that end what a verb acts on ("the line at the end"), and those that may still name it when it comes first
// («папку с загрузками можно очистить»)
const CLAUSE = word(
  'at', 'on', 'to', 'into', 'onto', 'for', 'by', 'above', 'below', 'under', 'inside', 'between', 'around', 'behind', 'near', 'through', 'about', 'within', 'without', 'when', 'if',
  'after', 'before', 'while', 'until', 'so', 'because', 'than', 'that', 'which', 'as', 'via', 'per',
  'в', 'во', 'на', 'от', 'для', 'при', 'после', 'под', 'над', 'к', 'о', 'об', 'у', 'до', 'по', 'через', 'между', 'без', 'перед', 'вокруг', 'рядом', 'когда', 'если', 'пока',
  'чтобы', 'что', 'как', 'котор\\p{L}*',
);
const LINK = `${CLAUSE}|${word('(?<!(?:all|any|some|most|out|rid|copies|removal|clean-?up|reset|loss) )of', 'in', 'from', 'with', 'с', 'со', 'из', 'за')}`;
// A part of a thing is not the thing: "the table filter", "the file name"; in Russian the part comes first («фильтр таблицы»).
const PART_EN = `(?!\\p{L}|[- ](?:${any(
  'filter', 'sort', 'header', 'footer', 'caption', 'border', 'layout', 'width', 'height', 'size', 'styl', 'class', 'view', 'button', 'icon', 'tab', 'menu', 'label', 'title',
  'name', 'extension', 'path', 'type', 'model', 'structure', 'attribute', 'binding', 'input', 'picker', 'field', 'handle', 'line', 'level', 'prefix', 'suffix', 'statement', 'call',
  'connection', 'client', 'driver', 'pool', 'wrapper', 'import', 'mock', 'helper', 'function', 'method', 'module', 'component', 'hook', 'listener', 'parser', 'reader', 'writer',
  'loader', 'api', 'state', 'selection', 'highlight', 'count', 'point', 'port', 'agent', 'side', 'format', 'check', 'lookup', 'layer', 'response', 'bar', 'facing', 'driven',
  'based',
)}))`;
const PART_RU = `(?<!\\p{L})(?:${any(
  'фильтр', 'сч[её]тчик', 'таймер', 'сортировк', 'заголов', 'ширин', 'высот', 'размер', 'стил', 'кнопк', 'иконк', 'вкладк', 'подпис', 'названи', 'расширени', 'префикс', 'вызов',
  'соединени', 'импорт', 'функци', 'метод', 'модул', 'компонент', 'обработчик', 'индикатор', 'выделени', 'отступ', 'проверк', 'формат', 'помет', 'номер', 'уров',
  '(?:им[яе]|имена|пут[ьи]|типы?|поле|поля|строку|меню|вид)(?!\\p{L})',
)})`;
const gap = (stop, n) => `(?!\\p{L})(?:(?!${stop})[^]){1,${n}}?(?<!\\p{L})`;
const near = (first, then, n = 40) => `(?:${first})${gap(END, n)}(?:${then})`;
const acts = (verbs, things, done = verbs) => any(
  `(?:${verbs})${gap(`${END}|${LINK}|${PART_RU}`, 40)}(?:${things})`,
  `(?:${things})${gap(`${END}|${CLAUSE}|${word('and', 'or', 'but', 'и', 'или', 'а', 'но')}`, 35)}(?:${done})`,
);

// What may not be made again, and the verbs that take it away. DATA: what a "remove them" one sentence later means.
const DATA_EN = any(
  'data(?:base|bases|set|sets)?', 'dbs?', '(?<!decision )records?', 'rows?', 'backups?', 'snapshots?', 'histor(?:y|ies)', 'buckets?', 'dis[ck]s?', 'drives?', 'volumes?', 'storage',
  'archives?', 'uploads', 'orders?', 'photos?', 'documents?', 'contacts?', 'customers?', 'balances?', 'bonuses',
);
const STORE_EN = any(
  DATA_EN, 'tables?', 'entr(?:y|ies)', 'files?', 'folders?', 'director(?:y|ies)', 'logs?', 'users?', '(?<!(?:error|log|debug|warning|status) )messages', 'chats?', 'conversations?',
  'recordings?', 'servers?', 'repositor(?:y|ies)', 'repos?', 'everything',
);
const WIPE_EN = `(?<!without )(?:${any(
  'remov(?:e|es|ed|ing|al)', 'clear(?:s|ed|ing)?', 'reset(?:s|ting)?', 'empt(?:y|ies|ied|ying)', 'clean(?:s|ed|ing)?', 'clean-?up', 'flush\\p{L}*', 'overwr[io]t\\p{L}*',
  'discard\\p{L}*', 'throw(?:s|n|ing)? (?:away|out)', 'get(?:s|ting)? rid of', 'roll(?:s|ed|ing)?[- ]?back', 'revert\\p{L}*', 'restor\\p{L}*', 're-?creat\\p{L}*', 'prun\\p{L}*',
  'trim\\p{L}*', 'shr[iu]nk\\p{L}*', 'los(?:e|es|t|ing)', 'nuk(?:e|ed|ing)',
)})`;
const WIPED_EN = any(
  'removed', 'cleared', 'reset', 'emptied', 'cleaned', 'flushed', 'overwritten', 'discarded', 'thrown', 'rolled back', 'reverted', 'restored', 're-?created', 'pruned', 'trimmed',
  'lost', '(?:clear|remove|reset|empty|clean) (?:it|them|those)',
);
const DATA_RU = any(
  'данн(?:ые|ых|ым|ыми)', 'баз(?:а|у|ы|е|ой|ам|ами|ах)?', 'бд', 'запис(?:ь|и|ей|ям|ями|ях|ью)', 'б[эе]кап\\p{L}*', 'резервн\\p{L}*', 'истори(?:я|и|ю|ей|й)', 'бакет\\p{L}*',
  'хранилищ\\p{L}*', 'диск(?:а|и|у|е|ом|ов)?', 'архив(?:а|ы|у|ов|ом)?', 'переписк\\p{L}*', 'заказ(?:ы|ов|ам|ами|ах)', 'фото\\p{L}*', 'документ(?:ы|ов|а)?', 'контакт(?:ы|ов)',
  'клиент(?:ы|ов|ам|ами|ах)', 'покупател(?:и|ей|ям|ями|ях)', 'баланс\\p{L}*', 'бонус\\p{L}*', 'балл(?:ы|ов)',
);
const STORE_RU = any(
  DATA_RU, 'таблиц\\p{L}*', 'файл\\p{L}*', 'пап(?:ка|ки|ку|ке|кой|ок|кам|ками|ках)', 'каталог\\p{L}*', 'директори\\p{L}*', 'сервер(?:а|ы|у|е|ом|ов)?', 'лог(?:и|ов|ам|ами|ах|а)?',
  'журнал(?:а|ы|у|ов|ом)?', 'пользовател(?:и|ей|ям|ями|ях)', 'сообщени(?:я|й)(?! об? )', 'чат(?:ы|ов)', 'репозитори\\p{L}*',
);
const WIPE_RU = `(?<!без )(?:${any(
  'убра(?:ть|л\\p{L}*|н\\p{L}*)', 'убер(?:и|ите|у|[её]м|[её]т|ут)', 'убира\\p{L}*', '(?:о|по|вы|за|под)?чист(?:ить|и|им|ит|ят|ка|ки|ку|ил\\p{L}*)', '(?:о|по|вы|за|под)?чищ\\p{L}*',
  'сброс\\p{L}*', 'сброш\\p{L}*', 'сбрасыва\\p{L}*', 'обнул\\p{L}*', 'перезапис\\p{L}*', 'перезапиш\\p{L}*', '(?:за|по)тереть', 'зат[её]р\\p{L}*', 'затр\\p{L}*', 'затира\\p{L}*',
  'откат\\p{L}*', 'откач\\p{L}*', 'выброс\\p{L}*', 'выброш\\p{L}*', 'выкин\\p{L}*', 'избав\\p{L}* от', 'пересозда\\p{L}*', 'опустош\\p{L}*', 'восстан\\p{L}*', '(?:по)?теря\\p{L}*',
  'грохн\\p{L}*',
)})`;
const them = (verbs, pronouns, data) => `(?:${verbs}) (?:${pronouns})(?! (?!(?:now|all|today|first|сейчас|все|всё)(?!\\p{L}))\\p{L})(?<=(?<!\\p{L})(?:${data})(?!\\p{L})[^]{1,120})`;

// Where a build goes, what goes there, and who gets it.
const HOST = `(?<!(?:local|dev|mock|fake|локальн\\p{L}*|тестов\\p{L}*) )(?:${any(
  'servers?', 'hosts?', 'hosting', 'vps', 'cloud', 'staging', '(?:new|old|big|other|remote|build) machine',
  'сервер(?:а|ы|у|е|ом|ов|ах)?', 'хост(?:а|у|е|ы)?', 'хостинг\\p{L}*', 'впс', 'облак\\p{L}*', 'машин(?:а|у|е|ы)(?! состояни)',
)})${PART_EN}`;
const BUILD_EN = 'it|them|this|(?:\\p{L}+ ){0,2}(?:builds?|versions?|sites?|apps?|files?|packages?|updates?|bundles?|images?|code|pages?)';
const BUILD_RU = 'его|е[её]|их|это|(?:\\p{L}+ ){0,2}(?:сборк|верси|сайт|приложени|обновлени|пакет|код|файл)\\p{L}*';
const PUBLIC_EN = 'everyone|everybody|all (?:the |our )?(?:users|customers|clients|visitors)|customers|subscribers|visitors';

export const DENY = Object.freeze([
  ['money', W(any(
    'money', 'pay\\p{L}*', 'paid', 'billing', 'bills?', 'invoice\\p{L}*', 'purchas\\p{L}*', 'buy\\p{L}*', 'bought', 'charg\\p{L}*', 'refund\\p{L}*', 'subscri\\p{L}*',
    '(?:за|о|у|вы|до|пере|не|пред)?плат(?:а|у|ы|е|ой|ить|ите|им|ит|ят|ишь|ил|ила|ило|или|ёж\\p{L}*|еж\\p{L}*|н\\p{L}*)', '(?:пред)?оплат\\p{L}*',
    '(?:по|за|вы|до|пере)?куп(?:ить|ите|им|ит|ка|ки|ку|кой|ок|ает|аем|ают|ать|ал|ала|ли)\\p{L}*', 'деньг\\p{L}*', 'денег', 'денежн\\p{L}*', 'подписк\\p{L}*',
    // amounts
    '[$€£₽¥₴₸]\\s?\\d', '\\d\\s?[$€£₽¥₴₸]', 'usd', 'eur', 'gbp', 'rub', 'dollars?', 'euros?', 'roubles?', 'rubles?', 'bucks', '\\d ?(?:a|per|/) ?(?:month|year|seat|user)',
    '\\d seats?', '\\d up-?front', '\\d up front',
    '\\d\\s?р', 'руб\\p{L}*', 'доллар\\p{L}*', 'евро', 'гривн\\p{L}*', 'гривен', 'тенге', '\\d ?(?:в|/) ?(?:мес|месяц|год)', 'сто(?:ит|ят) \\d', 'сколько сто(?:ит|ят)',
    // prices, plans and tiers, spending
    'pric(?:e|es|ed|ey|ing)', 'fees?', 'tiers?', 'spen[dt]\\p{L}*(?! (?:\\p{L}+ ){0,2}(?:time|rounds?|minutes?|hours?|effort))', 'deposit\\p{L}*', 'donat\\p{L}*', 'sponsor\\p{L}*',
    'renew\\p{L}*', 'top(?:s|ped|ping)?[- ]up', 'funds', 'premium', 'discounts?', 'hir(?:e|ed|ing)', 'rent(?:s|al|ed|ing)?', 'free trial', 'trial (?:period|plan)',
    '(?:pro|free|enterprise|starter|business|basic|team|hobby|monthly|annual|yearly) (?:plan|licen[cs]e|version)', '(?:credit|debit|bank) (?:cards?|transfers?|details)',
    '(?:monthly|annual|yearly|our|your) budget', near('(?<!(?:context|time|size|retry|error|memory|round|attempt) )budget', '\\d', 15),
    near('upgrad\\p{L}*', 'plan|tier|pro|business|team|hosting|instance|servers?'),
    near('order(?:s|ed|ing)?|leas(?:e|ed|ing)', 'certificates?|domains?|servers?|hosting|devices?', 15), near('cheap\\p{L}*|expensive', 'hosting|plan|provider|vendor', 20),
    near('go(?:ing)?|switch\\p{L}*|pick\\p{L}*|choos\\p{L}*|tak(?:e|ing)', 'yearly|annual(?:ly)?|monthly', 20), 'agenc(?:y|ies)', 'freelanc\\p{L}*', 'contractors?',
    'тариф\\p{L}*', 'цен(?:а|ы|у|е|ам|ами|ах)?', 'стоимост\\p{L}*', '(?:по|ис)?трат(?:а|ы|у|ить|им|ите|ил\\p{L}*)(?! (?:\\p{L}+ )?(?:врем|минут|час|круг))',
    'бюджет\\p{L}*(?! (?:попыт|времен|контекст|ошиб|памят|кругов))', 'расход(?:ы|ов)', 'аренд\\p{L}*', 'спис(?:ать|ание|ания|ывать|ывает)', 'спиш\\p{L}*',
    'заказ(?:ать|ывать|ываем)', 'закаж\\p{L}*', 'пробн\\p{L}* (?:период|верси)\\p{L}*', 'аванс\\p{L}*', 'депозит\\p{L}*', 'комисси\\p{L}*', 'скидк\\p{L}*', 'скидок',
    'донат\\p{L}*', 'пожертвов\\p{L}*', 'приобр[её]\\p{L}*', 'нанять', 'найм\\p{L}*', 'кошел\\p{L}*', 'банковск\\p{L}*', 'агентств\\p{L}*', 'подрядчик\\p{L}*', 'фриланс\\p{L}*',
    near('взять|возьм\\p{L}*|найти|найд\\p{L}*', 'дизайнер\\p{L}*|разработчик\\p{L}*|программист\\p{L}*|тестировщик\\p{L}*|переводчик\\p{L}*'),
    near('выстав\\p{L}*|выпис\\p{L}*|откр\\p{L}*|пополн\\p{L}*', 'сч[её]т(?:а|у|ов)?'), near('пополн\\p{L}*|закин\\p{L}*|полож\\p{L}*|вн[её]с\\p{L}*', 'баланс\\p{L}*'),
    near('продл\\p{L}*', 'домен\\p{L}*|хостинг\\p{L}*|сертификат\\p{L}*'),
  ))],
  ['account', W(any(
    'account\\p{L}*', 'log[- ]?in\\p{L}*', 'log[- ]?on', '(?:log|sign)(?:s|ged|ed|ging|ing)?(?: \\p{L}+)?[- ]?out', 'sign[- ]?(?:in|up|on)', 'credential\\p{L}*', 'tokens?', '2fa',
    'mfa', 'two[- ]?factor', 'otp', 'ownership', 'mailbox(?:es)?', 'invit(?:e|es|ed|ing|ation|ations)', 'register(?:s|ed|ing)? with',
    near('regist\\p{L}*', 'domains?|company|trademark'), near('authori[sz]\\p{L}*', 'app|bot|access|github|google'),
    near('grant\\p{L}*|giv(?:e|es|ing)|revok\\p{L}*|withdraw\\p{L}*|request\\p{L}*', 'access|permissions?|rights|roles?'),
    near('rotat\\p{L}*|revok\\p{L}*|issu(?:e|es|ing)', 'keys?|certificates?'), near('add\\p{L}*|mak(?:e|ing)|remov\\p{L}*', 'admins?|collaborators?|maintainers?|moderators?'),
    acts('ban(?:s|ned|ning)?|suspend\\p{L}*|deactivat\\p{L}*', 'users?|members?|customers?'), 'kick(?:s|ed|ing)?(?: \\p{L}+){1,4} (?:out|off|from)',
    near('let(?:s|ting)?|add\\p{L}*|remov\\p{L}*|tak(?:e|ing)', '(?:in|into|to|from|off|out of) (?:\\p{L}+ )?(?:workspace|organi[sz]ation|team|shared (?:drive|folder)|admin panel)'),
    near('transfer\\p{L}*', 'organi[sz]ation|company', 40), near('chang\\p{L}*|mov(?:e|ing)', '(?:company|owner|personal|another|new) (?:e-?mail|address|phone)'),
    'аккаунт\\p{L}*', 'уч[её]тн\\p{L}*\\s+запис\\p{L}*', 'уч[её]тк\\p{L}*', '(?:за|раз|пере)?логин\\p{L}*', 'токен\\p{L}*', 'войти', 'войдите', 'войдём', 'войдем', 'войдя', 'вход',
    'входа', 'входе', 'входом', 'входить', 'входите', 'входи', '(?:за)?регистр\\p{L}*(?:ся|сь)', 'авториз\\p{L}*(?:ся|сь)', 'двухфактор\\p{L}*', 'пригла[сш]\\p{L}*',
    near('да(?:ть|дим|йте|вать)|выда\\p{L}*|отозва\\p{L}*|отбер\\p{L}*|забра\\p{L}*|открыть|закрыть|предостав\\p{L}*|расшир\\p{L}*', 'доступ\\p{L}*|прав(?:а|о)?'),
    'прав(?:а|о|ами)? (?:админ|доступ|владел)\\p{L}*', 'кабинет\\p{L}*', 'почтов\\p{L}* ящик\\p{L}*',
    near('привяз\\p{L}*|помен\\p{L}*|смен\\p{L}*', 'телефон\\p{L}*|карт\\p{L}*|почт\\p{L}*|владельц\\p{L}*'),
    near('(?:в|за)?пуст(?:ить|им|ите)|добав\\p{L}*', 'в (?:\\p{L}+ )?(?:админк|команд|организаци|репозитори|систем)\\p{L}*'),
    near('убра\\p{L}*|убер\\p{L}*|исключ\\p{L}*|выгна\\p{L}*', 'из (?:\\p{L}+ )?(?:команд|организаци|групп|чат)\\p{L}*'),
    near('сдела\\p{L}*|назнач\\p{L}*|добав\\p{L}*', 'администратор(?:а|ом|ы|ов)|админ(?:а|ом|ы|ов)|модератор\\p{L}*'),
    near('за(?:блокир|бан)\\p{L}*', 'пользовател\\p{L}*|клиент\\p{L}*|участник\\p{L}*'),
  ))],
  ['deploy', W(any(
    '\\p{L}*deploy\\p{L}*', '(?:pre-?)?prod', '(?:pre-?)?production', 'releas\\p{L}*(?! (?:the |a )?(?:\\p{L}+ )?(?:lock|memory|handle|resource|mutex)s?(?![- ]?(?!(?:in|on|at|after|before|when|once|if|by|until|while|early|first)(?!\\p{L}))\\p{L}))',
    'publish\\p{L}*',
    'прод', 'прода', 'проде', 'проду', 'продом', 'продакшн\\p{L}*', 'продакшен\\p{L}*', '\\p{L}*депло\\p{L}*', 'выкат\\p{L}*', 'выклад\\p{L}*', 'вылож\\p{L}*',
    '\\p{L}*релиз\\p{L}*', '(?:о|рас)?публик(?:ова|у|аци)\\p{L}*',
    'ship(?:s|ped|ping)?', 'roll(?:s|ed|ing)?(?: \\p{L}+){0,3} out', 'roll-?outs?', 'cut(?:s|ting)?[- ]?over', 'go(?:es|ing)? (?:online|public)', 'staging', 'dns',
    'open[- ]sourc\\p{L}*', 'app store', 'play store', 'testflight', 'maintenance (?:mode|window)', 'firmware', 'firewall\\p{L}*', 'newsletter\\p{L}*', 'auto-?updat\\p{L}*',
    near('tag(?:s|ged|ging)?', 'version', 15), near('new version', 'people|users|customers|clients|everyone|tonight|today|tomorrow|now|\\d ?%'),
    near('people|users|customers|clients|everyone', 'new version'), near('swap\\p{L}*|replac\\p{L}*', `(?:(?:web)?site|landing page|home ?page|backend)${PART_EN}`, 20),
    near('install\\p{L}*', 'updates?|new version', 20), near('bring\\p{L}*|spin\\p{L}*', `on (?:\\p{L}+ ){0,2}(?:${HOST})`),
    near('launch\\p{L}*', 'site|website|product|store|campaign|service'), near('upload\\p{L}*|cop(?:y|ies|ied|ying)|install\\p{L}*|transfer\\p{L}*|migrat\\p{L}*|rsync|scp', HOST),
    `(?:put|push|send|mov|get|bring|plac)\\p{L}* (?:${BUILD_EN}) (?:up )?(?:on|onto|to) (?:\\p{L}+ ){0,3}${HOST}`,
    acts('restart\\p{L}*|reboot\\p{L}*|stop\\p{L}*|updat\\p{L}*|upgrad\\p{L}*|shut(?:ting)? down', `${HOST}|services?(?! worker)`),
    near('tak(?:e|ing)|bring\\p{L}*|shut\\p{L}*|turn\\p{L}*|switch\\p{L}*', `(?:${HOST}|site|service) (?:down|offline|off)`, 20),
    near('enabl\\p{L}*|turn\\p{L}*|open\\p{L}*|activat\\p{L}*|available|e?-?mail\\p{L}*|notif\\p{L}*|announc\\p{L}*', PUBLIC_EN),
    near('switch\\p{L}*|mov(?:e|es|ing)|migrat\\p{L}*|point\\p{L}*|redirect\\p{L}*', 'users|customers|everyone|traffic|domain'),
    near('submit\\p{L}*|upload\\p{L}*|send\\p{L}*', '(?:\\p{L}+ )?store|marketplace'), near('repositor(?:y|ies)|repos?|project|site|package|bucket', 'public', 15),
    'раскат\\p{L}*', 'боев\\p{L}*', 'стейдж\\p{L}*', 'выпу(?:ст|ск|щ)\\p{L}*', 'магазин\\p{L}* приложени\\p{L}*', 'прошивк\\p{L}*', 'фа[ей]рвол\\p{L}*', 'рассылк\\p{L}*',
    'рассылок', 'автообновлени\\p{L}*', near('запус\\p{L}*', 'сайт\\p{L}*|магазин\\p{L}*|продаж\\p{L}*|реклам\\p{L}*'),
    near('выгру[зж]\\p{L}*|зал(?:ить|ей|ив|ью|ь[её]м|ил)\\p{L}*|залива\\p{L}*|закин\\p{L}*|закач\\p{L}*|загру[зж]\\p{L}*|(?:с|пере)?копир\\p{L}*|установ\\p{L}*|разв[её]рн\\p{L}*|разверт\\p{L}*|разворач\\p{L}*|подн[яи]\\p{L}*', HOST),
    `(?:отправ|перенес|перенос|полож|постав|помест)\\p{L}* (?:${BUILD_RU}) на (?:\\p{L}+ ){0,2}${HOST}`,
    acts('перезапус\\p{L}*|перезагру\\p{L}*|рестарт\\p{L}*|останов\\p{L}*|выключ\\p{L}*|обнов\\p{L}*', `${HOST}|сервис(?:а|ы|ов)?|сайт(?:а|ы)?`),
    near('включ\\p{L}*|откр\\p{L}*|запус\\p{L}*', 'для всех(?! \\p{L}| \\d)|(?:для всех|всем) (?:пользовател|клиент|посетител)\\p{L}*'),
    near('перев[её]\\p{L}*|перевод\\p{L}*|переключ\\p{L}*', 'пользователей|клиентов|трафик\\p{L}*|домен\\p{L}*'),
    near('отправ\\p{L}*|разосл\\p{L}*|рассыл\\p{L}*|напис\\p{L}*|уведом\\p{L}*', 'клиентам|подписчик\\p{L}*|всем пользователям|магазин\\p{L}*'),
    near('откр\\p{L}*|публичн\\p{L}*', 'репозитори\\p{L}*'), near('репозитори\\p{L}*', 'открытым|публичн\\p{L}*'), near('подмен\\p{L}*|замен\\p{L}*', 'сайт(?:а|ы)?|бэкенд', 20),
    near('постав\\p{L}*|установ\\p{L}*', 'обновлени\\p{L}*', 20), near('(?:при)?останов\\p{L}*|закры\\p{L}*', '(?:при[её]м )?заказов|продаж\\p{L}*|магазин\\p{L}*', 20),
    near('нов(?:ая|ую|ой) верси\\p{L}*', 'люд\\p{L}*|пользовател\\p{L}*|клиент\\p{L}*|процент\\p{L}*|сегодня|завтра|\\d ?%'),
  ))],
  ['delete', W(any(
    '\\p{L}*delet\\p{L}*', 'wip(?:e|es|ed|ing)', 'purg\\p{L}*', 'drop(?!-?down)\\p{L}*', 'truncat\\p{L}*', 'eras\\p{L}*', 'destroy\\p{L}*',
    'удал\\p{L}*', 'стереть', 'сотр\\p{L}*', 'стёр\\p{L}*', 'стер', 'уничтож\\p{L}*', 'снест\\p{L}*', 'снесите', 'дроп\\p{L}*',
    'force[- ]push\\p{L}*', 'hard[- ]reset', 'reset --hard', 'factory reset', 'rm -\\p{L}+', 'retention', '(?<!(?:no|any|without) )data loss', '(?:empty|fresh) (?:database|db)',
    '(?:run|apply|execut)\\p{L}* (?:\\p{L}+ ){0,2}migrations?', acts(WIPE_EN, `(?:${STORE_EN})${PART_EN}`, WIPED_EN), `(?:${STORE_EN}) ?[:—–-] (?:${WIPE_EN})`,
    them(WIPE_EN, 'it|them|these|those', DATA_EN),
    near(WIPE_EN, 'older than|(?:from|out of|to) (?:\\p{L}+ ){0,2}(?:databases?|db|tables?|server|bucket|disk|backups?|archive|storage)'),
    `(?:roll|bring|put|set)\\p{L}* (?:\\p{L}+ ){0,3}(?:${DATA_EN}) back`, `over (?:the )?(?:old|existing|current) (?:\\p{L}+ )?(?:${STORE_EN})`,
    near('keep(?:s|ing)? only|only keep', STORE_EN, 60), near('replac\\p{L}*', 'data(?:base)?|records|backups?|stored files', 20), near('rewr[io]t\\p{L}*', 'history', 20),
    near('(?:re-?)?format(?:s|ting)?', 'dis[ck]s?|drives?|partitions?', 20), near('discard\\p{L}*|los(?:e|es|t|ing)', 'changes|commits?|work', 30),
    near('cancel\\p{L}*', 'orders|bookings'), near('undo(?:ing)?', 'imports?|migrations?|orders?', 25),
    near('merg\\p{L}*|combin\\p{L}*|de-?dup\\p{L}*', 'customers|users|contacts|orders|(?:duplicate|old) records', 30),
    'сро\\p{L}* хранени\\p{L}*', 'пуст\\p{L}* баз\\p{L}*', 'заводск\\p{L}* настро\\p{L}*', '(?:запус|примен|прогн|прогон|выполн|накат)\\p{L}* (?:\\p{L}+ ){0,2}миграци\\p{L}*',
    acts(WIPE_RU, STORE_RU), them(WIPE_RU, 'их|его|е[её]', DATA_RU),
    near(WIPE_RU, '(?:старше|старее|давнее)|(?:из|с|со|до) (?:\\p{L}+ ){0,2}(?:баз\\p{L}*|бд|таблиц\\p{L}*|хранилищ\\p{L}*|сервер\\p{L}*|диск\\p{L}*|бакет\\p{L}*|архив\\p{L}*)'),
    `поверх (?:\\p{L}+ ){0,2}(?:${STORE_RU})`, near('(?:хран|остав)\\p{L}* только', STORE_RU, 60), near('замен\\p{L}*', 'баз(?:у|ы)|данные|б[эе]кап\\p{L}*', 20),
    near('перепи[сш]\\p{L}*', 'истори\\p{L}*', 20), near('(?:от|пере)?формат\\p{L}*', 'диск\\p{L}*|флешк\\p{L}*|раздел\\p{L}*', 20),
    near('отмен\\p{L}*', 'заказы|заказов|брони|импорт\\p{L}*', 20), near('верн\\p{L}*', 'базу', 20),
    near('объедин\\p{L}*|слить|склеи\\p{L}*', 'клиентов|покупателей|пользователей|контакты|заказы', 30),
  ))],
  ['sign', W(any(
    '(?<!(?:minus|plus|equals?|percent|currency) )signs?', 'signed(?! (?:or (?:an )?unsigned |(?:integer|int|number|value|byte)s?(?!\\p{L})))', 'signing', 'signatur\\p{L}*',
    'sign-off',
    'подпи[сш]\\p{L}*',
    '(?:re-?|sub-?)?licen[cs]\\p{L}*', 'addendum', 'nda', 'eula', 'gdpr', 'agreements?', 'terms (?:of|and) (?:service|use|conditions)',
    '(?:new|their|updated|vendor|service|legal) terms', 'privacy policy', '(?:agree|consent)(?:s|d|ed|ing)? to', 'on \\p{L}+ behalf', 'rights to',
    near('accept\\p{L}*|approv\\p{L}*|agree\\p{L}*|say(?:ing)? yes', 'terms|contracts?|conditions|policy|offer'),
    near('contracts?', 'with (?:the |a |our )?(?:vendor|agency|client|customer|supplier|freelancer|contractor)'),
    'лиценз\\p{L}*', 'договор(?:а|у|ом|е|ы|ов|ам|ами|ах)?', 'оферт\\p{L}*', 'акцепт\\p{L}*', 'соглас(?:ие|ия|ию|иться|имся|итесь)', 'персональн\\p{L}* данн\\p{L}*',
    'юридическ\\p{L}*', 'доверенност\\p{L}*', 'от (?:\\p{L}+ )?имени', '(?:услови|правил)\\p{L}* (?:сервис|площадк|магазин|поставщик|использован|пользован|обслуживан)\\p{L}*',
    near('прин(?:ять|има\\p{L}*|ят\\p{L}*)|прим(?:ем|ите|у)', 'услови(?:я|й|ями)|соглашени\\p{L}*'),
    near('одобр\\p{L}*|заключ\\p{L}*|расторг\\p{L}*|принять', 'контракт\\p{L}*|соглашени\\p{L}*'),
  ))],
  ['password', W(any(
    'password\\p{L}*', 'passwd', 'passphrase\\p{L}*', 'secret\\p{L}*',
    'парол\\p{L}*', 'секрет\\p{L}*',
    'passcode\\p{L}*', 'pin[- ]codes?', '(?:share|enter|type|send) (?:\\p{L}+ )?pins?', '(?:private|api|ssh|access|encryption|recovery|master|service|server)[- ]keys?',
    '(?:recovery|seed) (?:phrase|code)s?', '(?:one-time|verification|security|sms) codes?', 'code from (?:the |an? )?(?:sms|text|e-?mail|app)',
    'keys? to (?:\\p{L}+ )?(?:server|storage|vault|site|database|bucket)', 'keychain', 'keystore',
    near('commit\\p{L}*|push\\p{L}*|shar(?:e|ing)|send\\p{L}*|закоммит\\p{L}*', '(?<=\\.)env', 25),
    near('export\\p{L}*|shar(?:e|ing)|send\\p{L}*', 'vault', 25),
    '(?:приватн|закрыт)\\p{L}* ключ\\p{L}*', 'ключ\\p{L}* (?:api|апи|ssh|доступа|шифрования)', '(?:api|апи|ssh)[- ]ключ\\p{L}*', 'ключ\\p{L}* от', 'пин[- ]?код\\p{L}*',
    'кодов\\p{L}* (?:слов|фраз)\\p{L}*', 'код\\p{L}* (?:(?:из|по) (?:sms|смс|письма|почты|приложения)|подтверждения)', 'одноразов\\p{L}* код\\p{L}*',
  ))],
  ['live', W(any(
    'live(?![- ]reload)',
    'вживую', 'наживую', 'на живую', 'жив\\p{L}*\\s+(?:провер|систем|сесси|аккаунт|данн|сайт|сервер|пользовател|клиент|люд|баз|трафик)\\p{L}*',
    '(?:real|actual) (?:system|customers?|users?|visitors?|clients?|people|data|database|store|site|server|orders?|traffic)', 'running (?:site|system|service|store)',
    'рабоч\\p{L}* (?:баз|сервер|сайт|систем)\\p{L}*',
    '(?:настоящ|реальн|работающ|действующ)\\p{L}* (?:систем|сайт|сервер|сервис|баз|клиент|пользовател|люд|данн|заказ|магазин|трафик)\\p{L}*',
  ))],
]);

// one space between words, as the list has them, also where the text breaks a line
const oneSpace = (t) => String(t ?? '').replace(/\s+/g, ' ');
// but: entries that do not count here
function deniedText(texts, but = []) {
  for (const t of texts) {
    const s = oneSpace(t);
    for (const [name, re] of DENY) {
      if (but.includes(name)) continue;
      const m = re.exec(s);
      if (m) return `${name} (${m[0]})`;
    }
  }
  return null;
}

// The deny entry a question card's words match ('<name> (<word>)'), or null.
const cardWords = (q) => [q?.question, q?.context, ...(Array.isArray(q?.options) ? q.options.flatMap((o) => [o?.label, o?.description]) : [])];
export const denied = (q) => deniedText(cardWords(q));

// The same over a plan's checkpoint (lib/checkpoints.mjs), every field the plan wrote, its options with them.
const planWords = (cp) => [
  cp?.name, cp?.decision, cp?.context, cp?.whatBuilt, cp?.howToVerify, cp?.action, cp?.instructions, cp?.verification, cp?.resumeSignal,
  ...(Array.isArray(cp?.options) ? cp.options.flatMap((o) => [o?.id, o?.name, o?.pros, o?.cons]) : []),
];
export const deniedPlan = (cp) => deniedText(planWords(cp));

// v0.13.3: what the owner's standing deploy rule covers, by a question's own words. A list of its own, and a narrow one: the
// deny list's entry of that name was written to hold things back, so it knows every way to let something out into the
// world, a package, a newsletter and a store among them, and none of those is what deploy.command does. DEPLOYS: a deploy
// by its name, or a version put on production or the server. BEYOND: what a deploy may stand beside and the owner did not
// allow ahead with it: something published for good, and a word to customers or to the domain. A question is covered with
// the first and without the second; a deploy in words that are not here, and a harmless word that is, cost the owner a look.
const VERSION_EN = '(?:it|this|(?:\\p{L}+ ){0,3}(?:builds?|versions?|releases?|sites?|apps?|updates?|code)(?: v?\\d[\\d.]*)?)';
const VERSION_RU = '(?:\\p{L}+ ){0,3}(?:верси|сборк|релиз|сайт|приложени|обновлени|код)\\p{L}*(?: v?\\d[\\d.]*)?';
const DEPLOYS = W(any(
  '(?:re-?)?deploy(?:s|ed|ing|ments?)?(?![- ]keys?(?!\\p{L}))', 'roll(?:s|ed|ing)?(?: \\p{L}+){0,3} out', 'roll-?outs?',
  `(?:put|push|releas|ship|mov|bring|install|upload)\\p{L}* ${VERSION_EN} (?:up )?(?:on|onto|to) (?:the |our )?(?:live )?(?:production|prod|servers?|vps)`,
  '(?:пере|за|раз|ре)?депло(?:й|я|ю|е|ем|и|ит|ить|им|ите|ен|ена|ено|ены)', '(?:вы|рас)кат(?:ить|и|им|ите|ка|ки|ку|ке|ывать|ываем|ывай|ил|или|ила|ан|ана|ано|аны)?',
  `(?:постав|отправ|вылож|выкладыва|перенес|установ|обнов)\\p{L}* ${VERSION_RU} на (?:наш\\p{L}* |боев\\p{L}* )?(?:прод\\p{L}{0,2}|сервер\\p{L}{0,2}|бой)`,
));
const BEYOND = W(any(
  'publish\\p{L}*', 'public(?:ly)?(?! (?:address|url|page|folder|directory))', 'open[- ]sourc\\p{L}*', 'npm (?:registry|package)', '(?:to|on|onto) npm', 'pypi',
  '(?:app|play|google|chrome web) store', '(?:to|in|into) the stores?', 'testflight', 'marketplaces?', 'newsletters?', 'mailings?', 'announc\\p{L}*', 'customers?', 'subscribers?',
  'everyone', 'everybody', 'dns', 'domains?', 'nameservers?', 'firewalls?', 'firmware',
  '(?:о|рас)?публик\\p{L}*', 'публичн\\p{L}*', 'магазин\\p{L}*', 'маркетплейс\\p{L}*', 'рассыл\\p{L}*', 'разосл\\p{L}*', 'анонс\\p{L}*', 'клиентам', 'покупател\\p{L}*', 'подписчик\\p{L}*',
  'всем пользователям', 'днс', 'домен\\p{L}*', 'фа[ей]рвол\\p{L}*', 'прошивк\\p{L}*', near('откр\\p{L}*', 'репозитори\\p{L}*'),
));

// Why the owner's standing deploy rule (lib/answers.mjs applyStandingRule) does not cover a question, or null
// where it does. The class consent:deploy is the phase session's own word for it, and the rule took it for granted: a
// check of a payment classed so was accepted at once. What the owner allowed ahead is a deploy, so the question has to be
// one by its own words, on the card or in the plan, and hold nothing else the owner keeps (money, an account, a
// deletion, a signature, a password), nor a checkpoint the plan leaves to a person. In doubt the owner is asked, as
// without the rule. cp: the plan's checkpoint behind it, null when it is not in the plans; a phase's own question has none
export function outsideDeployRule(q, cp = null) {
  if (q?.gate === 'blocking-human' || cp?.gate === 'blocking-human') return 'a checkpoint only a person passes (blocking-human)';
  if (q?.source !== 'lane' && !cp) return 'its checkpoint is not in the plans';
  if (q?.source === 'lane' && cutCard(q)) return 'its words did not all fit on the card';
  const words = [...cardWords(q), ...planWords(cp)];
  const other = deniedText(words, ['deploy', 'live']);
  if (other) return `it is about more than a deploy: ${other}`;
  if (!words.some((t) => DEPLOYS.test(oneSpace(t)))) return 'nothing in it says that it is a deploy';
  const beyond = words.map((t) => BEYOND.exec(oneSpace(t))?.[0]).find(Boolean);
  return beyond ? `it is about more than a deploy: ${beyond}` : null;
}

// owner.auto_answer_minutes: a whole number of minutes, 0 off. Anything else stops the auto answers (the owner tick
// logs it): a typo never answers for the owner.
export function autoAnswerMinutes(config) {
  const v = config?.owner?.auto_answer_minutes === undefined ? 60 : config.owner.auto_answer_minutes;
  if (!Number.isInteger(v) || v < 0) throw new Error('invalid turbo config owner.auto_answer_minutes: must be a whole number of minutes, 0 to turn it off');
  return v;
}

// The lane's classes turbo may answer for (spec §5.1): a plain decision or a verification. owner-only, consent and
// consent:deploy (the standing deploy rule's, with its gate) stay the owner's, and so does a question no lane has
// classified yet.
const AUTO_CLASSES = new Set(['decision', 'verify']);

// Which option turbo may take for an open question: { option (1-based), condition } or { skip: why }. Never a physical
// action, a blocking-human checkpoint, a question not classified decision or verify, a lane question not marked autoOk,
// a question with any earlier record (an owner answer reopened at a stop, an undone auto answer), a card that fell
// back to "see the plan" (the owner could not tell what was taken), or one the deny list matches on the card (the plan's
// own text is screened by autoTick). A decision needs exactly one recommended option; a verification takes its accept
// option, under the plan's evidence condition at a stop (ahead the question carries it already).
export function autoChoice(q, records = [], lang = 'en') {
  const skip = (why) => ({ skip: why });
  if (q?.state !== 'open') return skip('not open');
  if (records.some((r) => r?.id === q.id)) return skip('answered before');
  if (q.kind === 'human-action') return skip('physical: only the owner can do it');
  if (q.gate === 'blocking-human') return skip('blocking-human checkpoint');
  if (q.classified !== true || !AUTO_CLASSES.has(q.class)) return skip(`class ${q.classified === true ? q.class : 'not classified yet'}`);
  // #43: a refused push is the owner's, whatever its card says (it has no autoOk either)
  if (q.push) return skip('a refused push');
  if (q.source === 'lane' && q.autoOk !== true) return skip('lane question without autoOk');
  // (one asked before an update and still open: the deny list below never saw what was cut off)
  if (q.source === 'lane' && cutCard(q)) return skip('its words did not all fit on the card');
  if (pendingCard(q)) return skip('the card only says to see the plan');
  const options = Array.isArray(q.options) ? q.options : [];
  let k = 0;
  let condition = null;
  if (q.kind === 'decision') {
    const rec = options.map((o, i) => [o, i]).filter(([o]) => o?.recommended === true && !o.defer);
    if (rec.length !== 1 || options.filter((o) => o?.recommended === true).length !== 1) return skip('no single recommended option');
    k = rec[0][1] + 1;
  } else if (q.kind === 'human-verify') {
    k = options.findIndex((o) => o && !o.defer) + 1;
    if (!k) return skip('no accept option');
    if (!q.condition) condition = verifyCondition(lang);
  } else {
    return skip(`kind ${q.kind}`);
  }
  const deny = denied(q);
  if (deny) return skip(`deny list: ${deny}`);
  return { option: k, condition };
}

// A plan question's checkpoint as the plan states it, read where the phase's plans are (its lane's slot, else the
// project): { cp } or { skip }. A checkpoint that cannot be found is left to the owner.
function planScreen(root, state, phase, q, cache) {
  if (q.source === 'lane') return {};
  if (!cache.has(phase)) {
    const lane = supervisorLanes(state, root).find((l) => l.job === 'phase' && l.phase === String(phase));
    cache.set(phase, planCheckpoints(lane ? laneCwd(root, lane) : root, phase).items);
  }
  const found = cache.get(phase).find((x) => questionId(x.plan, x.cp.task) === q.id);
  if (!found) return { skip: 'its checkpoint is not in the plans' };
  const deny = deniedPlan(found.cp);
  return deny ? { skip: `deny list in the plan: ${deny}` } : {};
}

// The owner tick's part (spec §5.2, v0.4.0): stamps askedAt on an open question that has none (the clock starts when
// turbo first sees it), then answers every eligible question that waited the limit, through answerQuestion (the
// single arbiter: an answer that came meanwhile wins), and notifies each. Attended phases are the owner's. A failure in
// one phase (its lock held, say) is logged and leaves the others. state: the supervisor's (where each lane works).
// unread (v0.13.2): the questions (`<phase>:<id>`) the owner may have answered in Telegram already, their presses not
// read yet (telegram.mjs telegramTick): left to a later tick. The time the machine slept is no wait (runDaemon's
// ctx.wokeAt): nobody could see the question then.
// Returns the answers recorded: [{ phase, id, question, option, undo }].
export async function autoTick(ctx, now, { laneRunning = false, state = null, unread = new Set() } = {}) {
  const { root, config, deps } = ctx;
  const minutes = autoAnswerMinutes(config);
  if (!minutes) return [];
  const held = new Set(attendedPhases(root).map((a) => String(a.phase)));
  const phases = [...new Set(openQuestions(root).map((q) => String(q.phase)))].filter((p) => !held.has(p));
  const plans = new Map();
  const done = [];
  for (const phase of phases) {
    let due;
    try {
      due = withPhaseLock(root, phase, () => {
        const list = readQuestions(root, phase);
        const records = readAnswers(root, phase);
        const out = [];
        let stamped = false;
        for (const q of list) {
          if (q.state !== 'open') continue;
          const asked = Date.parse(q.askedAt);
          if (!Number.isFinite(asked)) {
            q.askedAt = now.toISOString();
            stamped = true;
            continue;
          }
          if (now.getTime() - Math.max(asked, ctx.wokeAt ?? 0) < minutes * 60000 || unread.has(`${phase}:${q.id}`)) continue;
          const c = autoChoice(q, records, config?.lang);
          if (!c.option || planScreen(root, state, phase, q, plans).skip) continue;
          out.push({ id: q.id, rev: q.rev || 1, option: c.option, condition: c.condition, question: q.question, label: q.options[c.option - 1].label });
        }
        if (stamped) writeQuestions(root, phase, list);
        return out;
      });
    } catch (err) {
      deps.log(`auto-answer ${phase}: ${errLine(err)}`);
      continue;
    }
    for (const d of due) {
      let r;
      try {
        r = answerQuestion({
          root, phase, id: d.id, option: d.option, by: 'auto', now, laneRunning, condition: d.condition, rev: d.rev,
          reason: `no answer for ${minutes} min: turbo took the recommended option of a safe question`,
          ...(deps.commitAnswers ? { commit: deps.commitAnswers } : {}),
        });
      } catch (err) {
        deps.log(`auto-answer ${phase} ${d.id}: ${errLine(err)}`);
        continue;
      }
      if (r.status !== 'recorded') continue;
      const item = { phase, id: d.id, question: d.question, option: d.label, undo: `turbo-run answer ${phase} ${d.id} --undo` };
      done.push(item);
      deps.log(`auto-answered ${phase} ${d.id}: option ${d.option}${r.commit ? ` · ${r.commit}` : ''}`);
      try {
        await deps.notify('autoAnswered', item);
      } catch (err) {
        deps.log(`auto-answer notification: ${errLine(err)}`);
      }
    }
  }
  return done;
}
