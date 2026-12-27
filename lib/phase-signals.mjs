import fs from 'node:fs';
import path from 'node:path';
import { normalizePhaseId } from './gsd.mjs';
import { parseRoadmapPhases } from './roadmap-lanes.mjs';
import { findPhaseDir, phaseArtifacts, planFileNames } from './phase-files.mjs';
import { frontList } from './plan-drafts.mjs';

// Stage 6 §5.2: whether a phase needs GSD's researcher and turbo's security audit, read from the phase's own GSD files
// (ROADMAP section, REQUIREMENTS.md, CONTEXT.md, DISCUSSION-LOG.md, PLAN frontmatter). Read-only, no gsd-tools; every
// answer carries a why that quotes what it matched (or lists what it looked at).

const read = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};
const lines = (text) => String(text).split(/\r?\n/);

// GSD's requirement ids (REQUIREMENTS.md **AUTH-01**, ROADMAP **Requirements**: [AUTH-01, PAY-02a]).
const REQ_ID_RE = /\b[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d+[A-Za-z]?\b/g;
const REQ_LINE_RE = /^\s*-\s*\[[ xX]\]\s*\*\*([^*]+?):?\*\*:?\s*(.*)$/;
const ITEM_RE = /^\s*(?:\d+[.)]|[-*+])\s+(.*)$/;
const CRITERIA_RE = /^(\s*)([-*+]\s+)?\*\*Success Criteria\b/i;
const LOG_RE = /^\d+[A-Z]?(?:\.\d+)*-DISCUSSION-LOG\.md$/i;
const RESEARCH_HEAD_RE = /^(#{2,3})\s+External Research\s*$/i;

// The success criteria of a phase section: the list items after its **Success Criteria** line, up to the first line
// that is neither blank nor an item nor the indented rest of the item before it.
function criteriaOf(body) {
  const at = body.findIndex((l) => CRITERIA_RE.test(l));
  if (at < 0) return [];
  // the fields as a list: the next item of that list is the next field, no criterion
  const head = CRITERIA_RE.exec(body[at]);
  const listed = head[2] ? head[1].length : -1;
  const out = [];
  for (const l of body.slice(at + 1)) {
    if (!l.trim()) continue;
    if (/^\s*/.exec(l)[0].length <= listed) break;
    const m = ITEM_RE.exec(l);
    if (!m && out.length && /^\s+[^\s*]/.test(l)) out[out.length - 1] += ` ${l.trim()}`;
    else if (!m) break;
    else out.push(m[1].trim());
  }
  return out;
}

// The topics under an h2/h3 "External Research" of GSD's discussion log (assumptions mode records the analyzer's
// needs_research findings there), up to the next heading of the same or a higher level.
function researchItems(text) {
  const all = lines(text);
  const i = all.findIndex((l) => RESEARCH_HEAD_RE.test(l));
  return i < 0 ? [] : topicsAt(all, i);
}

// The topics a heading's section names: each item of a list, and each paragraph. v0.13.6 (a live run: «Not done here. Left to the
// phase's research: …», five topics in one sentence, was read as none, for only list items were read): what somebody wrote there
// counts unless it says that there is nothing (saysNone). A false topic costs one session, a false «none» the phase its research.
// A paragraph that only leads in the list below it is none of its own.
function topicsAt(all, i) {
  const level = /^#+/.exec(all[i])[0].length;
  const blocks = [];
  let open = null; // the block the next line goes on
  for (const l of all.slice(i + 1)) {
    const h = /^(#{1,6})\s/.exec(l);
    if (h && h[1].length <= level) break;
    const m = ITEM_RE.exec(l);
    // (a rule, a comment or a tag alone on its line)
    if (h || !l.trim() || /^(?:[-*_](?:\s*[-*_]){2,}|<[!/]?[\w-][^>]*>)$/.test(l.trim())) open = null;
    else if (m) blocks.push(open = { item: true, text: m[1].trim() });
    else if (open) open.text += ` ${l.trim()}`;
    else blocks.push(open = { item: false, text: l.trim() });
  }
  return blocks.filter((b, k) => b.text && !(!b.item && b.text.endsWith(':') && blocks[k + 1]?.item) && !saysNone(b.text)).map((b) => b.text.slice(0, 1000));
}

// Whether a text says that there is nothing to research: it begins with one of these, whole («None needed: …», not «None of the
// documents says …»), and nothing after it leaves something open: a word for it, what nobody knows, a question.
const NONE_RE = new RegExp(String.raw`^(?:none|n/a|nothing|not\s+(?:needed|required|necessary|applicable)|no\s+(?:(?:external|further|additional|open|web)\s+)*(?:research|topics?|questions?|items?)|нет|ничего|не\s+(?:требуется|требовалось|нужн\p{L}*|понадобил\p{L}*|проводилось)|(?:внешн\p{L}*\s+)?исследовани\p{L}*\s+не\s+(?:требуется|требовалось|нужно|понадобилось|проводилось))`
  + String.raw`(?:\s+(?:topics?|questions?|items?|was|were|is|are|has|have|been|needed|required|necessary|performed|done|flagged|identified|left|here|at|all|to|for|this|phase|research|тем|вопросов))*\s*(?=$|[.;:,(—–-]|(?:because|since|as|так\s+как)(?!\p{L}))`, 'iu');
const OPEN_RE = new RegExp(String.raw`(?<!\p{L})(?:left|leaves?|open|remain\w*|still|later|yet|but|except|however|unless|until|whether|topics?|stands?|must|should|to\s+be|tbd\s+(?:by|in|during)|could\s+not|unavailable|phase['’]s|оста\p{L}*|открыт\p{L}*|позже|пока|но|кроме|однако|тем[аыу]?|нужн\p{L}*|надо|должн\p{L}*)(?!\p{L})`
  + String.raw`|\?|(?<!\p{L})(?:unknown|unclear|unsure|find\s+out|ha(?:s|ve)\s+to|researcher|неизвестн?\p{L}*|неясн?\p{L}*|выяснить|узнать|исследовател\p{L}*)(?!\p{L})`, 'iu');
// v0.13.7: the words for «this needs no research», which hold the ones for «this does»: «does not need to be researched». The «not» of
// «whether it pages or not needs research» and of «why not» is none of them
const NO_NEED = /(?:\bnot(?<!\b(?:or|why)\s+not)|n['’]t|\bnothing|\bnone)(?:\s+(?:here|else|more))?\s+(?:(?:need|require)s?\s+(?:(?:to\s+be|any|more|further|external)\s+)*|(?:(?:ha(?:ve|s|d)|is)\s+)?to\s+be\s+)research(?:ed)?(?!\p{L})|(?<!\p{L})не\s+(?:нужн\p{L}*|надо|предстоит|необходимо|требу[ею]т)\s+исследова\p{L}*/giu;
// v0.13.10: one sentence, the only one, that names what needs none («The layout does not need research.», here «The layout does none.»).
// A second clause, a word that makes it a guess, one that means another thing does need it («only the layout», «the rest»), and it is
// a topic as before: that costs one session, a false «none» the research.
const ONE_NONE = /^(?:(?!(?:and|or|nor|while|though|although|because|since|if|when|where|which|who|that|what|how|as|so|doubt\p{L}*|assum\p{L}*|probably|maybe|perhaps|likely|seems?|might|may|only|just|alone|rest|others?|else|parts?|first|no|not|none|nothing|nobody|и|а|или|хотя|если|когда|где|что|чтобы|как|сомн\p{L}*|возможно|вероятно|наверно\p{L}*|кажется|похоже|только|лишь|остальн\p{L}*|друг\p{L}*|проч\p{L}*|част\p{L}*|перв\p{L}*|не|ни|нет|ничего|ничто)(?!\p{L}))[\p{L}\p{N}'’-]+\s+){1,7}none(?:\s+(?:here|at|all|for|this|phase))*\s*\.?\s*$/iu;
function saysNone(text) {
  const said = text.replace(/[*_`]/g, '').replace(NO_NEED, ' none').trim(); // (a blank: «doesn't need research»)
  if (ONE_NONE.test(said) && !OPEN_RE.test(said)) return true;
  const m = NONE_RE.exec(said);
  return Boolean(m) && !OPEN_RE.test(said.slice(m[0].length));
}

// v0.13.6: what CONTEXT.md itself hands to the phase's research: a section whose heading does («For the phase's research», «Research
// needed»), and a decision (a `- **D-…` bullet) that puts something to it. The word alone says nothing (a product may have a research tab,
// a decision may rest on research that was made), so only a decision that leaves a thing to the research, or tells what the research is
// to do, counts; one that tells what it found does not. The researcher, as GSD calls the one who makes it, is as good a word. A deferred
// idea is another phase's.
const ASK_HEAD_RE = /^#{2,4}\s+(?:(?:open|left|topics?|questions?|points?)\s+)?(?:for|to)\s+(?:the\s+)?(?:phase['’]s\s+)?research\s*$|^#{2,4}\s+(?:needs?\s+)?(?:external\s+)?research\s+(?:needed|topics|questions)\s*$|^#{2,4}\s+(?:needs\s+)?external\s+research\s*$/i;
const TELLS = 'settles?|decides?|finds?|looks?|checks?|answers?|determines?|picks?|chooses?|measures?|clarif(?:y|ies)|confirms?|verif(?:y|ies)';
const ASKS = [
  /\bphase['’]s\s+(?:own\s+)?research\b/i,
  /\b(?:left|open|up)\s+(?:to|for)\s+(?:the\s+)?research(?:er)?\b/i,
  /\b(?:needs?|requires?|awaits?|pending|subject\s+to)\s+(?:(?:some|more|further|external|the)\s+)?research\b(?!\s+(?:tab|page|notes?|tool|data|view|screen))/i,
  /\bto\s+be\s+researched\b/i,
  /\btbd\s+(?:by|in|during)\s+(?:the\s+)?(?:phase['’]s\s+)?research(?:er)?\b/i,
  /\b(?:is|are|be|gets?)\s+(?:checked|settled|decided|answered|determined|clarified|measured|found\s+out|picked|chosen|resolved)\s+(?:in|by|during)\s+(?:the\s+)?research\b/i,
  /\bis\s+research\s*[:;.]/i,
  new RegExp(String.raw`\bresearch(?:er)?\s+(?:(?:must|should|will|shall|has\s+to|needs\s+to|is\s+to)\s+)?(?:${TELLS})\b`, 'i'),
  /\bresearch(?:er)?\s+(?:(?:must|should|will|shall|has\s+to|needs\s+to|is\s+to)\s+)?(?:says?|tells?|shows?|names?)\s+(?:whether|which|what|how|if|when|where)\b/i,
  /(?<!\p{L})исследовани\p{L}*\s+(?:этой\s+)?фазы/iu,
  /(?<!\p{L})(?:остав\p{L}*|отда\p{L}*|открыт\p{L}*)\s+(?:на\s+|для\s+)?исследова(?:ни|тел)\p{L}*/iu,
  /(?<!\p{L})(?:нужно|требует\p{L}*|требуют|жд[её]т)\s+исследовани\p{L}*/iu,
  // (v0.13.10: not «пользователю нужно исследовать карту», which is what the product has its user do)
  /(?<!\p{L})(?<!(?<!\p{L})(?:пользовател|игрок|посетител|покупател|зрител|читател)\p{L}{1,2}\s+)(?:нужно|надо|предстоит|необходимо)\s+исследовать(?!\p{L})/iu,
  /(?<!\p{L})исследова(?:ни|тел)\p{L}*\s+(?:выяснит|решит|решает|выберет|покажет|найд[её]т|ответит|проверит|определит|установит|подтвердит|скажет)(?!\p{L})/iu,
  /(?<!\p{L})(?:выяснит|решит|решает|выберет|покажет|найд[её]т|ответит|проверит|определит|установит|подтвердит|скажет)\s+исследова(?:ни|тел)\p{L}*/iu,
];
const DECISION_RE = /^(\s*)-\s+\*\*(D[0-9]*-[A-Za-z0-9][A-Za-z0-9_-]*)/;
function researchAsked(contextText) {
  const all = lines(String(contextText ?? '').replace(/<deferred>[\s\S]*?(?:<\/deferred>|$)/gi, ''));
  const out = [];
  for (const [i, l] of all.entries()) {
    if (ASK_HEAD_RE.test(l)) out.push(...topicsAt(all, i).map((x) => `«${l.replace(/^#+\s+/, '').trim()}»: ${x}`));
    const d = DECISION_RE.exec(l);
    if (!d) continue;
    // the bullet with the lines that go on in it
    let end = i + 1;
    while (end < all.length && all[end].trim() && !/^\s*(?:#{1,6}\s|<)/.test(all[end]) && !(ITEM_RE.test(all[end]) && /^\s*/.exec(all[end])[0].length <= d[1].length)) end += 1;
    const text = all.slice(i, end).map((x) => x.trim()).join(' ').replace(/^-\s+/, '').replace(/\*\*/g, '');
    const said = text.replace(/`[^`]*`/g, ' ').replace(NO_NEED, ' ');
    if (ASKS.some((re) => re.test(said))) out.push(text.slice(0, 300));
  }
  return out;
}

const normFile = (p) => String(p).trim().replace(/\\/g, '/').replace(/^\.\//, '');

// The section of a phase as the ROADMAP has it, for a reader that finds no goal in it: any heading level, inside a
// <details> block too, up to the next heading of its level or above.
const SECTION_MAX = 3000;
function rawSection(all, id) {
  const head = (l) => /^ {0,3}(#{1,6})\s*Phase\s+([A-Za-z]?\d+[A-Z]?(?:[.-]\d+)*)(?![\w.-])/i.exec(l);
  const at = all.findIndex((l) => { const m = head(l); return m && normalizePhaseId(m[2]) === id; });
  if (at < 0) return '';
  const level = head(all[at])[1].length;
  let end = at + 1;
  while (end < all.length && !(head(all[end]) || (/^ {0,3}(#{1,6})\s/.exec(all[end])?.[1].length ?? 7) <= level)) end++;
  return all.slice(at, end).join('\n').trim().slice(0, SECTION_MAX);
}

// section: the phase's section as it stands, only when no goal was found in it.
// -> { phase, goal, section, successCriteria, requirements: [{ id, text }], contextText, discussionLogText, needsResearchItems,
//      plannedFiles, hasResearch }; a missing phase or file leaves its fields empty.
export function readPhaseInfo(root, phase) {
  const id = normalizePhaseId(String(phase));
  const planning = path.join(root, '.planning');
  const roadmap = read(path.join(planning, 'ROADMAP.md'));
  const section = parseRoadmapPhases(roadmap).find((s) => s.number === id);
  const body = section ? lines(roadmap).slice(section.start + 1, section.end) : [];
  const ids = [...new Set(String(section?.requirements ?? '').match(REQ_ID_RE) ?? [])];
  const texts = new Map();
  for (const l of lines(read(path.join(planning, 'REQUIREMENTS.md')))) {
    const m = REQ_LINE_RE.exec(l);
    if (m && !texts.has(m[1].trim())) texts.set(m[1].trim(), m[2].trim());
  }
  const info = {
    phase: id,
    goal: section?.goal ?? '',
    section: section?.goal ? '' : rawSection(lines(roadmap), id),
    successCriteria: criteriaOf(body),
    requirements: ids.map((r) => ({ id: r, text: texts.get(r) ?? '' })),
    contextText: '',
    discussionLogText: '',
    needsResearchItems: [],
    plannedFiles: [],
    hasResearch: false,
  };
  let dir = null;
  try {
    dir = findPhaseDir(root, id);
  } catch {
    // an unreadable phases directory reads as none
  }
  if (!dir) return info;
  let names = [];
  try {
    names = fs.readdirSync(dir).sort();
  } catch {
    return info;
  }
  const art = phaseArtifacts(dir);
  if (art.context) info.contextText = read(path.join(dir, art.context));
  info.hasResearch = Boolean(art.research);
  const log = names.find((f) => LOG_RE.test(f));
  if (log) info.discussionLogText = read(path.join(dir, log));
  info.needsResearchItems = researchItems(info.discussionLogText);
  const files = new Set();
  for (const f of planFileNames(dir)) {
    const text = read(path.join(dir, ...f.split('/')));
    for (const key of ['files_modified', 'files_deleted']) for (const p of frontList(text, key) ?? []) if (normFile(p)) files.add(normFile(p));
  }
  info.plannedFiles = [...files].sort();
  return info;
}

// Cyrillic stems start a word ((?<!\p{L}); \b is ASCII-only) and run to its end (\p{L}*), so a why quotes whole words.
const ru = (src) => new RegExp(`(?<!\\p{L})${src}`, 'iu');
const en = (src) => new RegExp(src, 'iu');
const AUTH = [
  en(String.raw`\b(?:auth|authentication|authori[sz]ation|login|log\s+in|logout|sign[- ]?in|sign[- ]?up|passwords?|2fa|mfa|otp|jwt|sso|(?:session|access|refresh|bearer)\s+tokens?|api\s+keys?|credentials?|permissions?|rbac|acl)\b`),
  ru(String.raw`(?:авториз|аутентиф|парол|логин|токен|учётн\p{L}*\s+запис|учетн\p{L}*\s+запис|прав\p{L}*\s+доступ|двухфактор)\p{L}*`),
];
export const SIGNALS = Object.freeze({
  externalApi: Object.freeze([
    en(String.raw`\bthird[- ]party\b`),
    en(String.raw`\b3rd[- ]party\b`),
    en(String.raw`\bexternal\s+(?:api|service|provider|system|platform)s?\b`),
    en(String.raw`\b(?:sdk|webhooks?|oauth2?|openid)\b`),
    en(String.raw`\bintegrat(?:e|es|ed|ing|ion|ions)\s+(?:with|into)\b`),
    // a named API (Stripe API, Telegram Bot API): case-sensitive, generic words excluded
    new RegExp(String.raw`\b(?!(?:REST|HTTP|JSON|GraphQL|Internal|Public|Admin|Our|The|An?)\b)[A-Z][\w.-]*\s+(?:Bot\s+)?API\b`, 'u'),
    ru(String.raw`внешн\p{L}*\s+(?:api|сервис|систем|провайдер|платформ)\p{L}*`),
    ru(String.raw`сторонн\p{L}*`),
    ru(String.raw`вебхук\p{L}*`),
    ru(String.raw`интеграци\p{L}*\s+с(?!\p{L})`),
    ru(String.raw`интегрир\p{L}*`),
  ]),
  dependencyUpgrade: Object.freeze([
    en(String.raw`\b(?:upgrade|upgrading|bump)\b`),
    en(String.raw`\bmigrat(?:e|ion|ing)\s+to\b`),
    en(String.raw`\b(?:new|next|latest)\s+major\s+version\b`),
    en(String.raw`\bdependenc(?:y|ies)\s+(?:update|upgrade)s?\b`),
    ru(String.raw`обнов\p{L}*\s+(?:зависимост|библиотек|пакет|верси|фреймворк|sdk)\p{L}*`),
    ru(String.raw`(?:миграци|переход)\p{L}*\s+на(?!\p{L})`),
    ru(String.raw`апгрейд\p{L}*`),
  ]),
  securityResearch: Object.freeze([
    ...AUTH,
    en(String.raw`\b(?:security|vulnerabilit\w*|cve)\b`),
    ru(String.raw`(?:безопасн|уязвим)\p{L}*`),
  ]),
  auth: Object.freeze(AUTH),
  privateData: Object.freeze([
    en(String.raw`\b(?:personal|private|sensitive)\s+data\b`),
    en(String.raw`\b(?:pii|gdpr|payments?|billing|credit\s+cards?|encrypt\w*|secrets?)\b`),
    ru(String.raw`(?:персональн\p{L}*\s+данн|личн\p{L}*\s+данн|приватн|конфиденц|платеж|платёж|оплат|шифров|секрет)\p{L}*`),
  ]),
  crossUser: Object.freeze([
    en(String.raw`\b(?:multi[- ]?tenant|tenants?|per[- ]user|other\s+users?|between\s+users|cross[- ]user|(?:user|data)\s+isolation|access\s+control)\b`),
    en(String.raw`\bshar(?:e|ed|ing)\s+(?:with|between)\b`),
    ru(String.raw`(?:между\s+пользовател|друг\p{L}*\s+пользовател|чуж\p{L}*\s+(?:данн|аккаунт|сообщени|чат)|изоляци\p{L}*\s+(?:данн|пользовател)|арендатор|тенант)\p{L}*`),
  ]),
  // tested on the lower-cased path
  securityPath: /(?:^|[/._-])(?:auth|authn|authz|login|logout|session|sessions|security|crypto|permissions?|acl|rbac|oauth|tokens?|secrets?|passwords?|credentials?|accounts?|billing|payments?)(?:[/._-]|$)/,
});

// The texts the words are looked for in, each with the name a why gives it, in this order.
const corpus = (info) => [
  { name: 'the goal', text: info.goal ?? '' },
  { name: 'the success criteria', text: (info.successCriteria ?? []).join('\n') },
  ...(info.requirements ?? []).map((r) => ({ name: `requirement ${r.id}`, text: `${r.id} ${r.text ?? ''}` })),
];

// The first match of a signal set: field by field in corpus order, each field against every expression.
function firstMatch(set, fields) {
  for (const f of fields) {
    for (const re of set) {
      const m = re.exec(f.text);
      if (m) return `"${m[0].replace(/\s+/g, ' ').trim()}" in ${f.name}`;
    }
  }
  return null;
}

// §5.2 (a) the discussion log's research topics, and what CONTEXT.md leaves to the research, (b) external API, dependency upgrade or
// security words, (c) an existing RESEARCH.md.
export function needsResearch(info) {
  const items = info?.needsResearchItems ?? [];
  if (items.length) return { yes: true, why: `the discussion log lists ${items.length} research topic${items.length === 1 ? '' : 's'}: ${items.map((x) => x.slice(0, 300)).join('; ')}` };
  const asked = researchAsked(info?.contextText);
  if (asked.length) return { yes: true, why: `CONTEXT.md leaves ${asked.length} point${asked.length === 1 ? '' : 's'} to the phase's research: ${asked.join('; ')}` };
  const fields = corpus(info ?? {});
  for (const [label, set] of [['external API', SIGNALS.externalApi], ['dependency upgrade', SIGNALS.dependencyUpgrade], ['security', SIGNALS.securityResearch]]) {
    const hit = firstMatch(set, fields);
    if (hit) return { yes: true, why: `${label}: ${hit}` };
  }
  if (info?.hasResearch) return { yes: true, why: 'RESEARCH.md already exists' };
  return { yes: false, why: 'no research topics in the discussion log, no external API, dependency upgrade or security words in the goal, requirements or success criteria, no RESEARCH.md' };
}

// #23: files with no attack surface of their own: documentation, tests, styles and static assets (tested on the
// lower-cased path).
const NO_SURFACE = [
  /^\.planning\//,
  /(?:^|\/)(?:docs?|tests?|__tests__|__mocks__|__snapshots__|spec|specs|fixtures)\//,
  /\.(?:test|spec)\.[a-z0-9]+$/,
  /(?:_test\.(?:go|py)|(?:^|\/)test_[^/]*\.py)$/,
  /\.(?:md|mdx|markdown|txt|rst|adoc)$/,
  /(?:^|\/)(?:license|licence|changelog|authors|notice)(?:\.[^/]*)?$/,
  /\.(?:css|scss|sass|less|styl|png|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|eot|mp3|mp4|wav|ogg|webm)$/,
];
const DEFAULT_WHY = 'the audit runs unless every planned or changed file is documentation, a test, a style or an asset';

// §5.2: the phase touches authorization, private data or the routing of data between users (words), or plans or
// changes a file on such a path. #23 (a phase serving other people's private media through new routes, worded in
// Russian about tabs, media and counters, matched no word): failing that, the audit runs by default (byDefault: no
// signal matched, so the slicer is not told to split security work) unless every planned or changed file is clearly
// no attack surface (NO_SURFACE); no file to judge runs it too. files: the code the phase changed (the build path).
export function needsSecurity(info, { files = [] } = {}) {
  const fields = corpus(info ?? {});
  for (const [label, set] of [['auth', SIGNALS.auth], ['private data', SIGNALS.privateData], ['cross-user data', SIGNALS.crossUser]]) {
    const hit = firstMatch(set, fields);
    if (hit) return { yes: true, why: `${label}: ${hit}` };
  }
  const planned = (info?.plannedFiles ?? []).map(normFile).filter(Boolean);
  const changed = files.map(normFile).filter(Boolean);
  const authPath = (p) => SIGNALS.securityPath.test(p.toLowerCase());
  const file = planned.find(authPath);
  if (file) return { yes: true, why: `planned file "${file}" (auth path)` };
  const touched = changed.find(authPath);
  if (touched) return { yes: true, why: `changed file "${touched}" (auth path)` };
  const all = [...new Set([...planned, ...changed])];
  if (!all.length) return { yes: true, byDefault: true, why: 'no planned or changed file to judge: the audit runs' };
  const code = all.find((p) => !NO_SURFACE.some((re) => re.test(p.toLowerCase())));
  if (code) return { yes: true, byDefault: true, why: `code file "${code}": ${DEFAULT_WHY}` };
  return { yes: false, why: 'no auth, private data or cross-user words in the goal, requirements or success criteria, and every planned or changed file is documentation, a test, a style or an asset' };
}
