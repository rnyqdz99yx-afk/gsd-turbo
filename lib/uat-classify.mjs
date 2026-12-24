export const CLASSES = Object.freeze(['A', 'B', 'C', 'D']);
const rank = (c) => CLASSES.indexOf(c);

// The recorder appends the live half of a split test as `### N. <name> (live part, split from test M)`.
export const LIVE_PART_RE = /\(live part, split from test (\d+)\)$/;

// Spec §6.2: first match wins, strictest class first. Russian patterns avoid \b (ASCII-only without the u flag),
// use (?<![а-яё]) / (?![а-яё]) where a short stem needs a word edge, and write a stem that can carry ё as [её].
// The floor is a best-effort pattern list with known word-form gaps; the turbo-uat agent proposes C/D for anything
// live or owner-only, and finalClass keeps the higher class.
// v0.13.2 (live run, twice in one phase: the name of a test file, update-signature, was read as a signature, and a row of
// tests went to the owner to sign; the same for «a webhook request with an invalid signature is answered 401»): the word
// glued into a name (a hyphen, an underscore, a dot, a bracket, a backtick) is no signature, nor is one the phrase itself
// gives to what a machine signs: the request's or token's own (JWT signature, a request with a wrong signature, the cookie is
// signed, a signed URL). In doubt it is a person's: a machine's word that only stands near is not enough, and a row that
// names a person, a role or a paper (PEOPLE, PAPERS), or somebody after «signed by», is the owner's whatever else it says.
// A request is a machine's only bare or as a kind that goes over a wire (REQUEST): people sign purchase and leave requests.
const REQUEST = '(?<=(?:^|[^\\p{L}\\s]\\s*|\\b(?:the|an?|each|every|all|any|no|its|this|that|these|those|one|and|or|of|for|in|from|with|without|when|if|signed|unsigned|valid|invalid|forged|tampered|replayed|repeated|new|next|same|first|second|raw|session|access|refresh|auth|id|api|https?|rest|post|get|put|patch|delete|webhook|callback|download|upload|share|client|server|browser|fetch|outgoing|incoming|two|both|other|old|expired|accepts|refuses|rejects|sends|receives|makes)\\s))requests?';
const THING = "(?:webhooks?|jwts?|jws|tokens?|cookies?|urls?|links?|" + REQUEST + "|payloads?|callbacks?|commits?|hmac|headers?|hash(?:es)?)(?:['’]s)?";
const SIGNER = '(?:(?:the|an?|our|its) )?(?:\\w+ )?(?:servers?|services?|backend|api|app|hub|gateway|worker|hmac|keys?|secret|certificate)(?! (?!(?:and|at|for|has|in|is|on|signed|when|with)\\b|verif|check|validat)\\p{L})\\b';
const OF_WHAT = '(?:(?:session|access|refresh|auth|id|api|http|webhook|download|upload|share|invite|temporary|outgoing|incoming) )?';
const ITS_OWN = `(?:(?:the|an?|each|every|its) )?(?:${OF_WHAT}${THING}|(?:raw )?body)\\b`;
const PEOPLE = '\\b(?:owner|director|(?<!(?:secrets?|session|package|key|task|state|password) )manager|accountant|bookkeeper|lawyer|attorney|counsel|notary|treasurer|secretary|president|chair(?:man|woman|person)|c[efto]o|founder|head of|boss|chief|officer|signator(?:y|ie)|representative|auditor|inspector|landlord|tenant|employe[er]|customer|buyer|seller|parent|guardian|witnesse?|patient|doctor|person|human|colleague|teacher|student|clerk|foreman|staff|somebody|someone)s?\\b|\\b(?:people|by hand|by (?:the |an? |our )?(?:client|user))\\b|\\b(?:your|my|his|her|their) (?=(?:\\w+ )?signature)|(?<![а-яё])(?:владел|директор|бухгалтер|руководител|начальник|менеджер|юрист|адвокат|заказчик|покупател|продавц|подрядчик|исполнител|сотрудник|работник|работодател|арендатор|арендодател|представител|президент|председател|секретар|казначе|учредител|инспектор|аудитор|врач|пациент|родител|свидетел|подписант|преподавател|студент|прораб|человек|люд[ияе]|клиент(?:а|ом|у|ов|ами)|пользовател(?:я|ем|ей|ями)|лично(?![а-яё])|от руки|вручную|собственноручн|(?:ваш|мо[яйеё]|сво[яйеёи])[а-яё]*\\s(?=подпи))';
const PAPERS = '\\b(?:contract|agreement|act|deed|lease|waiver|nda|addendum|offer|invoice|minutes|consent|form|document|paper|letter|docusign)s?\\b|(?<![а-яё])(?:договор|контракт|соглашени|акт(?:а|у|ом|е|ы|ов)?(?![а-яё])|сч[её]т(?:а|у|ом|е|ов)?(?![а-яё])|заявлени|заявк|документ|бланк|форм(?:а|у|ы|е|ой)(?![а-яё])|оферт|доверенност|накладн|приказ|справк|квитанц|расписк|устав|письм|бумаг|анкет)';
const REQUEST_RU = '(?<!(?<![а-яё])(?!кажд|люб|всяк|эт|так|одн|перв|втор|нов|стар|следующ|повторн|поддельн|подписанн|неподписанн|входящ|исходящ|сетев)[а-яё]+(?:[ыио]й|[ыи]е|[ое]го|[ыи]х|[ое]му|[ыи]ми?)\\s)запрос';
const THING_RU = '(?:вебхук|' + REQUEST_RU + '|токен|jwt|cookie|кук|url|ссылк|заголовк|коммит|hmac)[а-яё]*';
const BAD_RU = '(?:неверн|невалидн|недействительн|поддельн)[а-яё]*\\s';
// somebody a Russian phrase gives the signing to: директором, поставщиком; never the machine's key or «при этом». Up to three
// words may stand between (ANY_RU: «главным инженером», «вчера слесарем»), none of them a machine's own or one that takes the case
const BY_RU = '(?<![а-яё])(?!сервер|сервис|ключ|секрет|сертификат|приложени|систем|хаб|алгоритм|этом|потом|каждом|любом)[а-яё]+(?:ом|ем|ём|ой|ей|ами|ями)(?![а-яё])';
const ANY_RU = '(?:(?!(?:и|а|но|с|со|перед|под|над|между|за|при)\\s|(?:сервер|сервис|ключ|секрет|сертификат|приложени|систем|хаб|алгоритм)(?:ом|ем|ой|ами|ями)(?![а-яё]))[а-яё]+\\s){0,3}';
const [WORD, END] = ['(?<![-_.`\\p{L}\\p{N}])', '(?![-_/(`]|\\.\\w|\\p{L}|\\p{N})'];
const ANY_SIGN = `(?:${WORD}(?:signatures?|(?:signed|signing)(?![- ](?:in|into|up|out|on)\\b))${END}|подпи[сш](?!к|чик))`;
const SIGN_WORD = new RegExp(ANY_SIGN, 'iu');
// (the word first: a long text was read whole again at every one of its letters)
const named = (who) => `(?=${ANY_SIGN})(?:(?<=(?:${who})[^]*)|(?=[^]*(?:${who})))`;
const SIGNATURE = new RegExp([
  `${WORD}(?:sign(?:ed|ing|s)?[- ]?off|e-?sign(?:ed|ature|ing)?|(?:co|counter)-?sign(?:s|ed|ature)?|notari[sz](?:e|ed|ation)|signature requests?|signs?(?![- ](?:in|into|up|out|on)\\b))${END}`,
  `${WORD}(?<!\\b(?:${THING}|invalid|wrong|bad|forged|tampered) )(?<!\\b${THING} (?:\\w+ )?(?:with|without|whose|has|have|had|carries) (?:(?:an?|the|its|no|any) )?(?:(?:valid|correct|matching|missing|expired) )?)(?<!\\b(?:${THING}|endpoint|${SIGNER})(?: \\w+)? (?:verif|check|validat)\\w+ (?:the|its) )signatures?${END}(?! (?:in|of|from|for) ${ITS_OWN}| (?:headers?|hash(?:es)?|algorithm|mismatch)\\b)`,
  `${WORD}(?<!\\b${THING} (?:(?:is|are|was|were|be|been|being|gets?|stays?|must|should|not|always|correctly|still) ){0,3})(?<!\\b${SIGNER} (?:has )?)(?:signed|signing)(?![- ](?:in|into|up|out|on)\\b)${END}(?! ${OF_WHAT}${THING}\\b)`,
  `${WORD}(?:signed (?:\\w+ ){0,3}by|signatures? (?:of|by|from)) (?!${SIGNER}|${ITS_OWN})`,
  // "подписка" and "подписчик" are subscriptions, not signatures
  `(?<!(?<![а-яё])(?:сервер|сервис|приложени|систем|хаб)[а-яё]*\\s|(?<![а-яё])${THING_RU}\\s(?=подписыва(?:ет|ют)ся))(?:подпи(?:ш|сыва)|подписа(?:ть|л|в|ни))|нотари|(?:(?:подписан[а-яё]*|подписыва(?:ет|ют)ся)\\s${ANY_RU}|подпись\\s${THING_RU}\\s(?:[а-яё]+(?:[ыи]ми?|[оеё]й|[оеё]м)\\s)?)(?:${BY_RU}|(?:им|ими|ею)(?![а-яё]))|(?<=${BY_RU}\\s(?:[а-яё]+\\s)?${THING_RU}\\s)подписан|подписью\\s(?!сервер|сервис|приложени|${THING_RU}|[а-яё]+ся)[а-яё]+(?:[аяыи]|[оеё]в|[ео]го|ей)(?![а-яё])`,
  `(?<!${BAD_RU})(?<!(?:jwt|hmac|url|cookie)[- ])(?<!${THING_RU}\\s(?:с|со|без)\\s(?:(?:верн|валидн)[а-яё]*\\s)?)(?<!${THING_RU}\\s(?:(?:не|всегда|был[аои]?|должн[аыо]?|быть|правильно)\\s){0,2}(?=подписан))подпи[сш](?!к|чик)(?!(?:(?:ь|и|ью|ей)\\s(?:(?:в|из)\\s)?|анн[а-яё]+\\s)${THING_RU}|ыва|ал)`,
  `${named(PEOPLE)}${ANY_SIGN}`,
  `${named(PAPERS)}(?!signed ${OF_WHAT}${THING}\\b(?! (?:${PAPERS}))|подписанн[а-яё]+\\s${THING_RU}(?!\\s(?:${PAPERS})))${ANY_SIGN}`,
].join('|'), 'iu');
// a name after the word: a person's own (the case of a letter counts here alone)
const SIGNED_NAME = /[Пп]одпи[сш](?!к|чик)[а-яё]*\s+[А-ЯЁ][а-яё]/u;
const D_RULES = [
  ['signature', SIGNATURE],
  ['signature', SIGNED_NAME],
  ['legal', /\blegal (review|approval|sign[- ]?off)\b|\bterms of service acceptance\b|юридическ/i],
  ['owner decision', /\b(owner|stakeholder)s?('s?)? (?:\w+ ){0,2}(decid|decis|approv)\w*|\b(approv|decid|decis)\w* by (?:\w+ ){0,2}(owner|stakeholder)s?\b|владел\S* (?:\S+ )?(реш|одобр|утвержд)|(реш|одобр|утвержд)\S* владел|на правах владельца/i],
  ['keys', /\b(private|signing|offline|master|root) keys?\b|\b(hsm|yubikey|hardware (key|wallet))\b|офлайн[- ]?ключ|приватн\S* ключ|ключ\S* подпис/i],
  ['2fa', /\b(2fa|two[- ]factor|mfa|authenticator app)\b|двухфактор|2фа/i],
  ['money', /\b(real money|real (card )?payments?|live payments?|actual payments?|charges? (a|the) (real )?card|payouts?|withdraw\w*|bank transfers?|wire transfers?)\b|реальн\S* (деньг|плат[её]ж|оплат)|оплата реальн|списани\S* (денег|средств)|выв(од\S*|ести) средств|банковск\S* перевод/i],
];
const DEPLOY = /\b(?:re-?)?deploy(s|ed|ing|ments?)?\b|\brelease to (prod|production)\b|\broll(ing)? ?out to\b|депло|выкат/i;
const C_RULES = [
  ['third-party platform', /\bthird[- ]party\b|\bexternal (service|platform|app|account|provider)\b|\bpartner (platform|site)\b|сторонн\S* (сервис|платформ|сайт)|внешн\S* (сервис|платформ)/i],
  ['physical device', /\b(physical|real) (device|phone|hardware|printer)\b|\b(usb|bluetooth|nfc)\b|\bon (a|the|your) (phone|device|tablet)\b|физическ\S* устройств|на телефоне|реальн\S* устройств/i],
  ['desktop app', /\b(desktop|native|mobile) (app|application|client)\b|\binstaller\b|десктоп|нативн\S* приложени/i],
  ['production', /\b(?:in|on|to|against) (?:the )?prod(?:uction)?\b(?! (?:build|mode|bundle|config))|\bprod(?:uction)? (server|site|environment|env|database|db|host|url|data)\b|(?<![а-яё])(?:на|в|с|из) прод(?:е|а|у|ом)?(?![а-яё])|(?<![а-яё])продов(?!ольств)|(?<![а-яё])прод-|продакш[еэ]?н/i],
  ['live account', /\blive (session|stream|account|site)\b|\bowner'?s (own )?accounts?\b|живая сесси|аккаунт\S* владельца/i],
  // "на почт" needs an ending so that "она почти" stays out
  ['delivery', /\b(sms|push notifications?)\b|\be-?mail (delivery|arrives|is received|inbox)\b|\b(sent|sends?|delivered|pushed) to (a|the|your|my) (phone|device|tablet|mobile)\b|смс|пуш[- ]уведомлен|(?<![а-яё])на телефон|(?<![а-яё])на (?:электронн\S* )?почт(?:у|е|ов)|(?<![а-яё])на e-?mail\b|письм\S* приход/i],
];
const B_RULES = [
  ['authenticated', /\b(log(s|ged|ging)?[- ]?in(s|to)?|sign(s|ed|ing)?[- ]?in(to)?|log(s|ged|ging)?[- ]?out|authenticat\w*|sessions?|admin|roles?|permissions?|accounts?|seed(ed)?|fixtures?)\b|войти|вход|авториз|уч[её]т[нк]|сесси|админ|роль|прав доступа/i],
];
// F1: a property of the code itself, which a search or a diff proves (git grep, git diff) without running the app: GSD's
// MUST NOT prohibitions ("judgment-tier, unverified-prohibition: human review recommended") and items that name the
// source, a source path or the files a change touched. Class A, after the live, owner and seeded rules, so it never
// lowers a floor; it only keeps such an item from reaching the agent unclassified. An explicit search or diff goes before
// the observable rule; every other hint after it, so an item that names what the running app shows or serves stays
// observable (review 1). Upper-case MUST NOT is the plan's prohibition keyword (RFC 2119); a lower-case "must not" is
// ordinary prose.
const SEARCH_RULES = [
  ['static code property', /\b(?:grep(?:s|ped|ping)?|git (?:diff|grep|log|show|ls-files))\b/i],
];
const STATIC_RULES = [
  ['static code property', /\b(?:unverified[- ]prohibitions?|judgment[- ]tier|prohibitions?|source (?:code|files?|changes?|tree)|code ?base|in the (?:source|code)|hard-?coded|hand-?(?:written|rolled|coded)|dead code|(?:files?|changes?) outside|(?:new|added|extra) dependenc(?:y|ies))\b|(?:[\w.-]+\/)+[\w.-]+\.(?:m?[jt]sx?|c[jt]s|py|go|rs|rb|java|kt|cs|php|swift|sh|ps1)\b|исходн\S* (?:код|файл)|(?<![а-яё])в коде(?![а-яё])|кодов\S* баз|(?:изменени|правк)\S* вне|захардкож|(?<![а-яё])запрет(?:а|ы|ов|ом|е|у|ами)?(?![а-яё])/i],
  ['static code property', /\bMUST NOT\b/],
];
const A_RULES = [
  ['observable', /\b(page|screen|browser|ui|button|clicks?|renders?|display(s|ed)?|shows?|visible|modal|form|http|api|endpoints?|status code|responses?|requests?|sockets?|websockets?|events?|redirects?|url|downloads?)\b|страниц|экран|кнопк|отображ|показ|запрос|ответ|сокет|событи/i],
];

export function classifyItem(text, { autonomy = 'standard' } = {}) {
  const t = String(text ?? '');
  const hit = (rules) => rules.find(([, re]) => re.test(t));
  let r = hit(D_RULES);
  if (r) return { class: 'D', rule: r[0] };
  if (DEPLOY.test(t)) return autonomy === 'max' ? { class: 'C', rule: 'deploy (production write)' } : { class: 'D', rule: 'deploy (owner under standard autonomy)' };
  r = hit(C_RULES);
  if (r) return { class: 'C', rule: r[0] };
  r = hit(B_RULES);
  if (r) return { class: 'B', rule: r[0] };
  r = hit(SEARCH_RULES) || hit(A_RULES) || hit(STATIC_RULES);
  if (r) return { class: 'A', rule: r[0] };
  return { class: null, rule: 'unclassified' };
}

// A proposal only raises the floor, C to D included; it never lowers it.
export function finalClass(det, proposed) {
  const p = CLASSES.includes(proposed) ? proposed : null;
  if (!det) return p || 'C';
  return p && rank(p) > rank(det) ? p : det;
}

// The class turbo-uat recorded on a row it wrote, or null. An agent may have raised it above the floor, so a later
// run (a uat-step repeat, a resumed session, an owner resume without signing) must not offer or accept less.
export function recordedClass(row) {
  const c = String(row?.fields?.class ?? '').trim();
  return row?.fields?.source === 'turbo-uat' && CLASSES.includes(c) ? c : null;
}

// The floor of a result on `row`: the deterministic class, raised to the class turbo-uat recorded there.
export function rowFloor(det, row) {
  const rec = recordedClass(row);
  return rec ? finalClass(det, rec) : det;
}

// The text a test is classified by; the recorder joins it the same way.
export function itemText(t) {
  return [t.name, t.expected].filter(Boolean).join('. ');
}

const CLAUSE_RE = /(?<=[.;!?])\s+|\s+(?:and then|then|and|while|и затем|затем|а также|и)\s+/i;
const isLive = (c) => c === 'C' || c === 'D';
const isHermetic = (c) => c === 'A' || c === 'B';
const LIVE_RULES = [...D_RULES, ['deploy', DEPLOY], ...C_RULES];
const liveHits = (t) => LIVE_RULES.filter(([, re]) => re.test(t)).map(([n]) => n);
// true when a match of any live rule contains a clause separator; the scan restarts one character after each
// match start, so a match that overlaps an earlier one is checked too (matchAll would skip it)
const spansClause = (t) => LIVE_RULES.some(([, re]) => {
  const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
  for (let m; (m = g.exec(t)); g.lastIndex = m.index + 1) if (CLAUSE_RE.test(m[0])) return true;
  return false;
});

export function splitItem(text, opts = {}) {
  const whole = classifyItem(text, opts);
  if (!isLive(whole.class)) return [{ text, ...whole }];
  const clauses = String(text).split(CLAUSE_RE).map((s) => s.trim()).filter(Boolean);
  const live = [];
  const hermetic = [];
  // a clause that matches no rule goes live, as an unclassified item defaults to C (finalClass)
  for (const c of clauses) (isHermetic(classifyItem(c, opts).class) ? hermetic : live).push(c);
  const h = hermetic.join('; ');
  const l = live.join('; ');
  const hc = classifyItem(h, opts);
  const lc = classifyItem(l, opts);
  // Split only when the live part is not below the whole item's class, still matches every D/deploy/C rule the
  // whole item matched, and no match of a D/deploy/C rule on the whole text contains a clause separator. A match
  // that spans a separator (the owner-decision gaps) is in no single clause, so splitting could hand part of it to
  // the hermetic half; the span check catches it even when the same rule also matches inside a live clause.
  // Each start position is checked with the match the regex prefers there, not every possible match.
  const kept = liveHits(l);
  // v0.13.2: nor does a signature go to the hermetic half: who gives it may stand in the live one
  if (whole.rule === 'signature' && SIGN_WORD.test(h)) return [{ text, ...whole }];
  if (!isHermetic(hc.class) || !isLive(lc.class) || rank(lc.class) < rank(whole.class)
    || liveHits(String(text)).some((n) => !kept.includes(n)) || spansClause(String(text))) return [{ text, ...whole }];
  return [{ text: h, ...hc, part: 'hermetic' }, { text: l, ...lc, part: 'live' }];
}

// #31: the owner's decision whether to fix the phase's own REVIEW FINDINGS or accept them, which a machine can check
// once the choice was fix (are the named findings still open in the current review?). Once such a row was an issue and a
// gap round built the fix (a retest: line), the decision was taken. The row (name and expected, in clauses as splitItem
// splits them; no live match may span clauses) is one when all hold: (1) it names review findings (an id such as WR-01,
// or review warnings / findings, «предупреждения … ревью», «замечания ревью»); (2) a clause offers fixing as the
// alternative to accepting, in verb or noun form (FIX_OR_ACCEPT); (3) no clause has a D, deploy or C rule hit but the
// owner's decision, and some clause has that; (4) every clause with that hit holds the choice, or is a label clause: the
// bare label (owner decision, «решение владельца») with the review findings; (5) no clause, once the label and the
// choice's own words (CHOICE_WORDS) are taken out of it, has an approval or signing stem (APPROVAL). Anything else, any
// other decision row, stays D (review of 0.11.8: a rule name hid an approval in another clause). What the word list cannot
// catch (a second subject, «choose», a live check no rule knows, «countersign», «refund») stays with the checking agent's
// second line.
const FIX_OR_ACCEPT = /\bfix(?:es|ed|ing)?\b[^.;!?]{0,60}?\bor\b[^.;!?]{0,30}?\baccept|\baccept\w*\b[^.;!?]{0,60}?\bor\b[^.;!?]{0,30}?\bfix|(?<![а-яё])(?:исправ|фикс)\S*[^.;!?]{0,60}?(?<![а-яё])(?:или|либо)(?![а-яё])[^.;!?]{0,30}?(?<![а-яё])прин(?:ять|ят|има)|(?<![а-яё])прин(?:ять|ят|има)\S*[^.;!?]{0,60}?(?<![а-яё])(?:или|либо)(?![а-яё])[^.;!?]{0,30}?(?<![а-яё])(?:исправ|фикс)/i;
const FINDING_ID = /\b(?:CR|WR|IN|BL)-\d+\b/g;
const REVIEW_FINDINGS = /\b(?:CR|WR|IN|BL)-\d+\b|\b(?:re-?)?review\b(?:\W+\w+){0,3}?\W+(?:warnings?|findings?)\b|\b(?:warnings?|findings?)\b(?:\W+\w+){0,3}?\W+(?:re-?)?review\b|(?<![а-яё])(?:предупрежд|замечани)\S*(?:\s+\S+){0,3}?\s+ревью|(?<![а-яё])ревью(?:\s+\S+){0,3}?\s+(?:предупрежд|замечани)/i;
const OWNER_LABEL = /\b(?:owner|stakeholder)(?:'s|s'|s)?\s+decisions?\b|\bdecisions?\s+(?:of|by)\s+(?:the\s+)?(?:owner|stakeholder)s?\b|(?<![а-яё])решени[еяию]\S*\s+владельц\S*/gi;
const APPROVAL = /\b(?:approv|decid|decis|agree|confirm|sign)|утверд|одобр|подпис|соглас|(?<![а-яё])реш/i;
const FIX_OR_ACCEPT_ALL = new RegExp(FIX_OR_ACCEPT.source, 'gi');
// v0.11.9 (a match spans up to 60 characters between the verb and «or»: «Fix WR-01 after the owner approves the budget, or
// accept it» hid its approval from check 5 when the whole match was taken out, and became the fix check after a
// retest): the choice's own words in a FIX_OR_ACCEPT match, the fix and accept verbs or nouns and the conjunction. None
// holds an approval stem; a Russian stem's tail is letters only, so a word joined to it by a slash stays.
const CHOICE_WORDS = /\bfix\w*|\baccept\w*|\bor\b|(?<![а-яё])(?:исправ|фикс|прин(?:ять|ят|има))[а-яё]*|(?<![а-яё])(?:или|либо)(?![а-яё])/gi;
export const FIX_CHOSEN = 'fix chosen on a fix-or-accept row';
const fixOrAccept = (text) => {
  const t = String(text ?? '');
  if (spansClause(t) || !REVIEW_FINDINGS.test(t)) return false;
  const clauses = t.split(CLAUSE_RE).map((s) => s.trim()).filter(Boolean);
  if (!clauses.some((c) => FIX_OR_ACCEPT.test(c))) return false;
  let decision = false;
  for (const c of clauses) {
    // (5) review of 0.11.8: an approval anywhere in the row, the label's and the choice's own words aside
    // v0.11.9: of the choice only its own words (CHOICE_WORDS); an approval between them asks the owner too
    if (APPROVAL.test(c.replace(OWNER_LABEL, ' ').replace(FIX_OR_ACCEPT_ALL, (m) => m.replace(CHOICE_WORDS, ' ')))) return false;
    const hits = liveHits(c);
    if (hits.some((n) => n !== 'owner decision')) return false;
    if (!hits.length) continue;
    decision = true;
    const label = REVIEW_FINDINGS.test(c) && c.match(OWNER_LABEL);
    if (!FIX_OR_ACCEPT.test(c) && !label) return false;
  }
  return decision && liveHits(t).every((n) => n === 'owner decision');
};

// #31: the class of a result on a whole row (never a split part) and its rule, the one floor the plan, the recorder,
// Fix and the sign-off card apply: the class of its text (classifyItem) raised to the class turbo-uat recorded there
// (rowFloor); a fix-or-accept row with a retest line is class A by its own rule, the class recorded on it no floor (the
// agent may still raise it). row: { text (itemText), recorded (recordedClass), retest (true when it has a retest: line) }.
// -> { class, rule, det: the class of the text, or A by the fix rule }
export function rowClass({ text, recorded = null, retest = false }, { autonomy = 'standard' } = {}) {
  if (retest && fixOrAccept(text)) return { class: 'A', rule: FIX_CHOSEN, det: 'A' };
  const det = classifyItem(text, { autonomy });
  const c = recorded ? finalClass(det.class, recorded) : det.class;
  return c === det.class ? { ...det, det: det.class } : { class: c, rule: `class ${c} recorded by turbo-uat`, det: det.class };
}
// rowClass's input for a row of parseUat
export const rowOf = (t) => ({ text: itemText(t), recorded: recordedClass(t), retest: Boolean(String(t?.fields?.retest ?? '').trim()) });
const unq = (s) => String(s ?? '').trim().replace(/^"(.*)"$/, '$1').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
// what turbo-uat checks on such a row: the fix of the review findings it names, as any class A item. Review of 0.11.8:
// the reviewer numbers its findings afresh in every report and the build writes the same file at each re-review, so an id
// alone proves nothing: each finding is told by what it says
const fixCheck = (t) => {
  const ids = [...new Set(itemText(t).match(FINDING_ID) ?? [])];
  return `The fix was chosen: check that none of the review findings this row names (${ids.length ? ids.join(', ') : 'the review warnings it names'}) is still open. Identify each finding by what it says (its title or substance, the file and the behaviour it is about), not by its id: reviewers number findings afresh in every report. Check in the CURRENT review report of the phase (its REVIEW.md as it is now) and in the code that it is no longer open. Evidence: quote that report's counts of findings and, per finding, what shows it fixed or gone; an id alone is no evidence. Any of them still open is an issue again. A row whose findings you cannot identify (no id and no title, or a review other than the phase's code review) is proposed as class D. The row: ${itemText(t)}. Its retest line: ${unq(t.fields.retest)}`;
};

export function uatPlan(tests, { autonomy = 'standard' } = {}) {
  // the row each result lands on, as the recorder picks it: a live part goes to the live row appended for its test
  const liveOf = new Map();
  for (const t of tests) {
    const m = LIVE_PART_RE.exec(t.name);
    if (m) liveOf.set(Number(m[1]), t);
  }
  const floor = (p, row) => {
    const c = rowFloor(p.class, row);
    return c === p.class ? { class: c, rule: p.rule } : { class: c, rule: `class ${c} recorded by turbo-uat` };
  };
  const items = [];
  for (const t of tests) {
    if (t.result !== 'pending') continue;
    const text = itemText(t);
    const whole = rowClass(rowOf(t), { autonomy });
    // #31: the check of a fix the row's own choice asked for, never split
    if (whole.rule === FIX_CHOSEN) {
      items.push({ test: t.number, name: t.name, expected: fixCheck(t), class: whole.class, rule: whole.rule });
      continue;
    }
    // a live part the recorder appended is classified whole and never split again
    const parts = LIVE_PART_RE.test(t.name) ? [classifyItem(text, { autonomy })] : splitItem(text, { autonomy });
    if (parts.length === 1) {
      items.push({ test: t.number, name: t.name, expected: t.expected || '', class: whole.class, rule: whole.rule });
    } else {
      for (const p of parts) items.push({ test: t.number, name: t.name, expected: p.text, ...floor(p, p.part === 'live' ? liveOf.get(t.number) : t), split: p.part });
    }
  }
  return items;
}
