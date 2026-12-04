export const CLASSES = Object.freeze(['A', 'B', 'C', 'D']);
const rank = (c) => CLASSES.indexOf(c);

// The recorder appends the live half of a split test as `### N. <name> (live part, split from test M)`.
export const LIVE_PART_RE = /\(live part, split from test (\d+)\)$/;

// Spec §6.2: first match wins, strictest class first. Russian patterns avoid \b (ASCII-only without the u flag),
// use (?<![а-яё]) / (?![а-яё]) where a short stem needs a word edge, and write a stem that can carry ё as [её].
// The floor is a best-effort pattern list with known word-form gaps; the turbo-uat agent proposes C/D for anything
// live or owner-only, and finalClass keeps the higher class.
const D_RULES = [
  // "подписка" and "подписчик" are subscriptions, not signatures
  ['signature', /\b(signatures?|sign[- ]?off|e-?sign(ature|ing)?|notari[sz](e|ed|ation))\b|\bsign(s|ed|ing)?\b(?![- ](in|into|up|out|on)\b)|подпи[сш](?!к|чик)|нотари/i],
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
  if (!isHermetic(hc.class) || !isLive(lc.class) || rank(lc.class) < rank(whole.class)
    || liveHits(String(text)).some((n) => !kept.includes(n)) || spansClause(String(text))) return [{ text, ...whole }];
  return [{ text: h, ...hc, part: 'hermetic' }, { text: l, ...lc, part: 'live' }];
}

// #31: a row that asks the owner to fix something or accept it as it is («fix … or accept», «accept … or fix»,
// «исправить … или принять», «принять … или исправить»), and nothing else only the owner may give. Once it was an issue
// and a gap round built the fix (a retest: line), the decision was taken: fix. Review of 0.11.8: liveHits names rules,
// so an approval in another clause hid behind the same rule name; the row's clauses (as splitItem splits them) are read
// one by one: exactly one clause has any live rule hit, that one is the fix-or-accept clause and its one hit the owner's
// decision, and no live match spans clauses. Anything else stays D.
const FIX_OR_ACCEPT = /\bfix(?:es|ed|ing)?\b[^.;!?]{0,80}?\bor\b[^.;!?]{0,40}?\baccept|\baccept\w*\b[^.;!?]{0,80}?\bor\b[^.;!?]{0,40}?\bfix|исправ\S*[^.;!?]{0,80}?(?<![а-яё])или(?![а-яё])[^.;!?]{0,40}?(?<![а-яё])прин(?:ять|ят|има)|(?<![а-яё])прин(?:ять|ят|има)[^.;!?]{0,80}?(?<![а-яё])или(?![а-яё])[^.;!?]{0,40}?исправ/i;
export const FIX_CHOSEN = 'fix chosen on a fix-or-accept row';
const fixOrAccept = (text) => {
  const t = String(text ?? '');
  if (spansClause(t)) return false;
  const hit = t.split(CLAUSE_RE).map((s) => s.trim()).filter(Boolean).map((c) => ({ c, hits: liveHits(c) })).filter((x) => x.hits.length);
  return hit.length === 1 && FIX_OR_ACCEPT.test(hit[0].c) && hit[0].hits.length === 1 && hit[0].hits[0] === 'owner decision'
    && liveHits(t).every((n) => n === 'owner decision');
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
// what turbo-uat checks on such a row: the fix, as any class A item
const fixCheck = (t) => `The fix was chosen: check that what this row and its retest line name is fixed, with evidence as for any class A item. Its findings must be gone from the CURRENT review and verification reports (not the report the row names); one still there is an issue again. The row: ${itemText(t)}. Its retest line: ${unq(t.fields.retest)}`;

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
