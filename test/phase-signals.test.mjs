import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers/tmp.mjs';
import { readPhaseInfo, needsResearch, needsSecurity, SIGNALS } from '../lib/phase-signals.mjs';

// A project with a ROADMAP of GSD's shape (templates/roadmap.md), REQUIREMENTS.md and the given .planning files.
function project({ phases, requirements = '', files = {} }) {
  const root = tmpDir('signals');
  const sections = phases.map((p) => [
    `### Phase ${p.n}: ${p.name ?? 'Work'}`,
    `**Goal**: ${p.goal}`,
    '**Depends on**: Nothing',
    `**Requirements**: ${p.reqs ?? 'None'}`,
    '**Success Criteria** (what must be TRUE):',
    ...(p.criteria ?? []).map((c, i) => `  ${i + 1}. ${c}`),
    '**Plans**: TBD',
    '',
  ].join('\n'));
  const all = { 'ROADMAP.md': `# Roadmap\n\n## Phase Details\n\n${sections.join('\n')}`, 'REQUIREMENTS.md': requirements, ...files };
  for (const [rel, text] of Object.entries(all)) {
    const file = path.join(root, '.planning', ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  return root;
}

const REQS = '# Requirements\n\n## v1\n\n- [ ] **PAY-01**: Buyer pays by card\n- [x] **PAY-02**: Seller sees the payout\n- [ ] **UI-01**: Page has a header\n';
const STRIPE = { n: 7, name: 'Payments', goal: 'Accept card payments through the Stripe API', reqs: 'PAY-01, PAY-02', criteria: ['A buyer pays by card and sees a receipt', 'A failed charge shows a retry button'] };
const LOG = [
  '# Phase 7: Payments - Discussion Log',
  '',
  '## Assumptions Presented',
  '',
  '- something',
  '',
  '## External Research',
  '',
  '- Stripe idempotency keys: retries reuse the key (Source: https://docs.stripe.com/api/idempotent_requests)',
  '- Webhook retries: Stripe retries for three days (Source: https://docs.stripe.com/webhooks)',
  '',
  '## Other',
  '',
  '- not a topic',
  '',
].join('\n');
const DIR = 'phases/07-payments';

test('readPhaseInfo reads goal, success criteria, requirement texts, CONTEXT, the discussion log\'s research topics and the planned files', () => {
  const root = project({
    phases: [{ n: 6, goal: 'Earlier work' }, STRIPE],
    requirements: REQS,
    files: {
      [`${DIR}/07-CONTEXT.md`]: '# Phase 7 context\n\nD-01 use Stripe Checkout\n',
      [`${DIR}/07-DISCUSSION-LOG.md`]: LOG,
      [`${DIR}/07-01-PLAN.md`]: '---\nphase: 07\nplan: 01\nfiles_modified: [src/billing/charge.js, "src/ui/pay.js"]\n---\n# Plan\n',
      [`${DIR}/07-02-PLAN.md`]: '---\nphase: 07\nfiles_modified:\n  - src/api/pay.js\nfiles_deleted: [src/old.js]\n---\n# Plan\n',
    },
  });
  const info = readPhaseInfo(root, '07');
  assert.equal(info.phase, '7');
  assert.equal(info.goal, 'Accept card payments through the Stripe API');
  assert.deepEqual(info.successCriteria, ['A buyer pays by card and sees a receipt', 'A failed charge shows a retry button']);
  assert.deepEqual(info.requirements, [{ id: 'PAY-01', text: 'Buyer pays by card' }, { id: 'PAY-02', text: 'Seller sees the payout' }]);
  assert.match(info.contextText, /D-01 use Stripe Checkout/);
  assert.equal(info.discussionLogText, LOG);
  assert.deepEqual(info.needsResearchItems, [
    'Stripe idempotency keys: retries reuse the key (Source: https://docs.stripe.com/api/idempotent_requests)',
    'Webhook retries: Stripe retries for three days (Source: https://docs.stripe.com/webhooks)',
  ]);
  assert.deepEqual(info.plannedFiles, ['src/api/pay.js', 'src/billing/charge.js', 'src/old.js', 'src/ui/pay.js']);
  assert.equal(info.hasResearch, false);
});

// Hunt of 2026-12-24: a formatter wraps long lines; turbo read the first line, GSD the whole field
test('readPhaseInfo reads wrapped fields whole: the goal, five requirement ids, three criteria', () => {
  const root = tmpDir('wrapped');
  fs.mkdirSync(path.join(root, '.planning'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), ['# Roadmap', '', '### Phase 3: Accounts', '**Goal**: A person has an account', 'and signs in with it.', '**Depends on**: Nothing',
    '**Requirements**: AUTH-01, AUTH-02, AUTH-03,', 'AUTH-04, AUTH-05', '**Success Criteria** (what must be TRUE):', '  1. A person signs in and is still signed in', '     after the browser was closed', '  2. A wrong password is refused', '', '  3. A session ends', '**Plans**: TBD', ''].join('\n'));
  const info = readPhaseInfo(root, '3');
  assert.equal(info.goal, 'A person has an account and signs in with it.');
  assert.deepEqual(info.requirements.map((r) => r.id), ['AUTH-01', 'AUTH-02', 'AUTH-03', 'AUTH-04', 'AUTH-05']);
  assert.deepEqual(info.successCriteria, ['A person signs in and is still signed in after the browser was closed', 'A wrong password is refused', 'A session ends']);
});

test('readPhaseInfo: fields as a list are read; a section without a goal it knows comes as it stands', () => {
  const root = tmpDir('forms');
  fs.mkdirSync(path.join(root, '.planning'), { recursive: true });
  const at = (text) => {
    fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), text);
    return readPhaseInfo(root, '3');
  };
  const list = at('### Phase 3: Export\n\n- **Goal**: A file to send\n- **Requirements**: EXP-01\n- **Success Criteria**:\n  1. The file opens\n  2. **Speed**: it takes a second\n- **Plans**: TBD\n');
  assert.deepEqual([list.goal, list.requirements.map((r) => r.id), list.successCriteria, list.section], ['A file to send', ['EXP-01'], ['The file opens', '**Speed**: it takes a second'], '']);
  const own = at('##### Phase 3: Export\n**Цель**: файл для отправки\n\n| Критерий |\n|---|\n| файл открывается |\n\n##### Phase 4: Next\n**Goal**: x\n');
  assert.deepEqual([own.goal, own.section], ['', '##### Phase 3: Export\n**Цель**: файл для отправки\n\n| Критерий |\n|---|\n| файл открывается |']);
});

test('readPhaseInfo of a missing phase or missing files returns empty fields and never throws', () => {
  const empty = { goal: '', section: '', successCriteria: [], requirements: [], contextText: '', discussionLogText: '', needsResearchItems: [], plannedFiles: [], hasResearch: false };
  const bare = tmpDir('signals-bare');
  assert.deepEqual(readPhaseInfo(bare, 3), { phase: '3', ...empty });
  const root = project({ phases: [{ n: 2, goal: 'Something', reqs: 'X-01' }] });
  assert.deepEqual(readPhaseInfo(root, 9), { phase: '9', ...empty });
  // a requirement id without a REQUIREMENTS.md line keeps an empty text; no phase directory: no files
  assert.deepEqual(readPhaseInfo(root, 2), { phase: '2', ...empty, goal: 'Something', requirements: [{ id: 'X-01', text: '' }] });
  // a log without External Research and an n/a bullet list: no topics
  const na = project({ phases: [STRIPE], files: { [`${DIR}/07-DISCUSSION-LOG.md`]: '## External Research\n\n- none\n- n/a\n' } });
  assert.deepEqual(readPhaseInfo(na, 7).needsResearchItems, []);
});

test('needsResearch: research topics in the discussion log first', () => {
  const root = project({ phases: [STRIPE], requirements: REQS, files: { [`${DIR}/07-DISCUSSION-LOG.md`]: LOG } });
  const r = needsResearch(readPhaseInfo(root, 7));
  assert.equal(r.yes, true);
  assert.match(r.why, /^the discussion log lists 2 research topics: Stripe idempotency keys/);
});

test('needsResearch: external API, dependency upgrade and security words in the goal, requirements or success criteria; RESEARCH.md', () => {
  const at = (phase, files = {}) => needsResearch(readPhaseInfo(project({ phases: [phase], requirements: REQS, files }), phase.n));
  assert.deepEqual(at(STRIPE), { yes: true, why: 'external API: "Stripe API" in the goal' });
  assert.deepEqual(at({ n: 3, goal: 'Upgrade aiogram to 3.31' }), { yes: true, why: 'dependency upgrade: "Upgrade" in the goal' });
  assert.deepEqual(at({ n: 3, goal: 'Обновить зависимости бота до новой версии' }), { yes: true, why: 'dependency upgrade: "Обновить зависимости" in the goal' });
  assert.deepEqual(at({ n: 3, goal: 'Tidy the page', criteria: ['Пользователь входит по паролю'] }), { yes: true, why: 'security: "паролю" in the success criteria' });
  assert.deepEqual(at({ n: 3, goal: 'Tidy the page', reqs: 'PAY-01' }), { yes: false, why: 'no research topics in the discussion log, no external API, dependency upgrade or security words in the goal, requirements or success criteria, no RESEARCH.md' });
  assert.deepEqual(at({ n: 3, goal: 'Tidy the page', reqs: 'UI-01' }, { 'phases/03-tidy/03-RESEARCH.md': '# Research\n' }), { yes: true, why: 'RESEARCH.md already exists' });
  // a requirement's text counts, with its id named
  const reqs = '- [ ] **INT-02**: Orders sync with an external service\n';
  assert.deepEqual(needsResearch(readPhaseInfo(project({ phases: [{ n: 4, goal: 'Tidy', reqs: 'INT-02' }], requirements: reqs }), 4)), { yes: true, why: 'external API: "external service" in requirement INT-02' });
});

test('needsResearch no: the why lists what was looked at', () => {
  const root = project({ phases: [{ n: 5, goal: 'Rename the settings page and tidy its layout', criteria: ['The page reads Settings'] }] });
  assert.deepEqual(needsResearch(readPhaseInfo(root, 5)), { yes: false, why: 'no research topics in the discussion log, no external API, dependency upgrade or security words in the goal, requirements or success criteria, no RESEARCH.md' });
});

test('needsSecurity: auth, private data and cross-user routing words, then planned file paths', () => {
  const at = (goal, files = {}) => needsSecurity(readPhaseInfo(project({ phases: [{ n: 4, goal }], files }), 4));
  assert.deepEqual(at('Вход по паролю и сброс пароля'), { yes: true, why: 'auth: "паролю" in the goal' });
  assert.deepEqual(at('Store personal data of buyers'), { yes: true, why: 'private data: "personal data" in the goal' });
  assert.deepEqual(at('Messages go to the right chat between users'), { yes: true, why: 'cross-user data: "between users" in the goal' });
  assert.deepEqual(at('Tidy the page', { 'phases/04-tidy/04-01-PLAN.md': '---\nfiles_modified: [src/auth/session.js]\n---\n' }), { yes: true, why: 'planned file "src/auth/session.js" (auth path)' });
});

// #23: a phase serving other people's private media through new routes, its goal in Russian and about tabs, media and
// counters, matched no word: the audit now runs unless every planned or changed file is clearly no attack surface
test('needsSecurity runs by default: any code file, or no file to judge; only documentation, tests, styles and assets skip it (#23)', () => {
  const at = (goal, planned, opts) => needsSecurity(readPhaseInfo(project({ phases: [{ n: 4, goal }], files: planned ? { 'phases/04-x/04-01-PLAN.md': `---\nfiles_modified: [${planned.join(', ')}]\n---\n` } : {} }), 4), opts);
  const DEFAULT = 'the audit runs unless every planned or changed file is documentation, a test, a style or an asset';
  assert.deepEqual(at('Вкладки медиа и счётчики', ['server/routes/media.js', 'web/tabs.css']), { yes: true, byDefault: true, why: `code file "server/routes/media.js": ${DEFAULT}` });
  assert.deepEqual(at('Tidy the page', ['src/ui/page.js', 'src/author.js']), { yes: true, byDefault: true, why: `code file "src/author.js": ${DEFAULT}` });
  assert.deepEqual(at('Tidy the page'), { yes: true, byDefault: true, why: 'no planned or changed file to judge: the audit runs' });
  const quiet = ['README.md', 'docs/guide.md', 'test/page.test.js', 'src/ui/page.spec.ts', 'web/tabs.css', 'public/logo.png', 'tests/fixtures/data.json'];
  assert.deepEqual(at('Tidy the page', quiet), { yes: false, why: 'no auth, private data or cross-user words in the goal, requirements or success criteria, and every planned or changed file is documentation, a test, a style or an asset' });
  // the build's changed files count too
  assert.deepEqual(at('Tidy the page', quiet, { files: ['src/api/media.js'] }), { yes: true, byDefault: true, why: `code file "src/api/media.js": ${DEFAULT}` });
  assert.deepEqual(at('Tidy the page', quiet, { files: ['src/auth/session.js'] }), { yes: true, why: 'changed file "src/auth/session.js" (auth path)' });
});

test('SIGNALS: frozen sets of regular expressions; a Cyrillic stem never matches inside a word', () => {
  assert.ok(Object.isFrozen(SIGNALS));
  for (const k of ['externalApi', 'dependencyUpgrade', 'securityResearch', 'auth', 'privateData', 'crossUser']) assert.ok(SIGNALS[k].every((re) => re instanceof RegExp), k);
  assert.ok(SIGNALS.securityPath instanceof RegExp);
  // "непароль"-like words: the stem must start a word
  assert.equal(SIGNALS.auth.some((re) => re.test('запаролированный')), false);
  assert.equal(SIGNALS.externalApi.some((re) => re.test('the REST API stays')), false);
  assert.equal(SIGNALS.externalApi.some((re) => re.test('call the Telegram Bot API')), true);
});

// v0.13.6 (a live run): the discussion had left five topics to the phase's research, in one paragraph under External Research; only list
// items were read, the step said «no research topics», and the phase would have been planned without its research.
const logWith = (body) => readPhaseInfo(project({ phases: [{ n: 5, goal: 'Tidy the page' }], files: { 'phases/05-tidy/05-DISCUSSION-LOG.md': `# Log\n\n## External Research\n\n${body}\n\n## Other\n\nNot a topic.\n` } }), 5);
test('research topics written as a sentence count: a paragraph is one topic, a wrapped item is one, a lead-in to a list is none', () => {
  const left = 'Not done here. Left to the phase\'s research: how the printer names a paper size, what it answers with no ink.';
  const info = logWith(left);
  assert.deepEqual(info.needsResearchItems, [left]);
  assert.deepEqual(needsResearch(info), { yes: true, why: `the discussion log lists 1 research topic: ${left}` });
  assert.deepEqual(logWith('Two things are open,\nboth about the quota.\n\nAnd the retry header.').needsResearchItems, ['Two things are open, both about the quota.', 'And the retry header.']);
  assert.deepEqual(logWith('Left to the research:\n\n- the quota of the export,\n  per key and per day\n- the retry header\n\n1. what the export does with an empty name\n\n---\n<!-- end -->').needsResearchItems, ['the quota of the export, per key and per day', 'the retry header', 'what the export does with an empty name']);
  assert.deepEqual(logWith('None done here; the topics stand in CONTEXT.md.').needsResearchItems, ['None done here; the topics stand in CONTEXT.md.']);
  assert.deepEqual(logWith('Внешнее исследование не проводилось; темы оставлены исследованию фазы.').needsResearchItems.length, 1);
});

test('what says that there is nothing to research is no topic, a sentence or an item; what only begins that way is one', () => {
  for (const none of ['None.', '_No external research performed._', '**None** — the code answers it.', 'n/a', '- None needed', 'None needed: the codebase answers it.', 'No external research was performed — all assumptions were answered from the codebase.', 'No research topics were flagged.', 'Not required.', 'Nothing to research.', 'Topics:\n\n- none', 'Не требуется.', 'Внешнее исследование не проводилось: всё видно по коду.', 'Нет.']) assert.deepEqual(logWith(none).needsResearchItems, [], none);
  // (it says none, and then what nobody knows yet)
  for (const topic of [
    'No external research was performed. The limits of the export are unknown.', 'None done: what the tray answers when it is empty is unclear.', 'None. Which size does the tray take?', 'None performed here; find out how the tray is told.',
    'None: the researcher looks at the tray.', 'No research was done, the phase has to look at the tray.', 'Не проводилось. Выяснить: какой у принтера лоток.', 'Не проводилось: предел неизвестен.', 'Нет. Какой у принтера лоток?',
  ]) assert.equal(logWith(topic).needsResearchItems.length, 1, topic);
  for (const topic of ['None of the documents says what the limit is.', '- Nothing says what the service answers past its limit', 'No external research was possible (the site was unavailable).', 'No research was needed, except for the retry header.', 'None yet.', 'Not done here.', '- No limit is documented for the export']) assert.equal(logWith(topic).needsResearchItems.length, 1, topic);
});

test('research a decision of CONTEXT.md hands to the phase\'s research counts; the word in any other use does not', () => {
  const ask = (context) => needsResearch(readPhaseInfo(project({ phases: [{ n: 5, goal: 'Tidy the page' }], files: { 'phases/05-tidy/05-CONTEXT.md': `# Context\n\n<decisions>\n${context}\n</decisions>\n` } }), 5));
  assert.deepEqual(ask('- **D-09:** Labels are printed two to a page. The means is research: whether the driver takes a page of\n  its own size.\n- **D-10:** One line.'), { yes: true, why: 'CONTEXT.md leaves 1 point to the phase\'s research: D-09: Labels are printed two to a page. The means is research: whether the driver takes a page of its own size.' });
  for (const yes of [
    'How a torn label is told from an empty roll is the phase\'s research.', 'How the roll behaves in the cold is checked in research.', 'Two copies, unless the research finds a better number.', 'The research looks for a smaller font.',
    'Research settles the order of the columns.', 'Research says whether the old printer takes the new roll.', 'The limit is left to research.', 'The retry needs further research.', 'The header is to be researched.', 'Research must confirm the quota first.',
    'Предел оставлен исследованию фазы.', 'Причину выяснит исследование.', 'Нужно исследование заголовков.',
    'The size is left to the researcher.', 'The researcher picks the size, A4 or letter.', 'Размер оставлен исследователю.', 'Размер выберет исследователь.',
  ]) assert.equal(ask(`- **D-01:** ${yes}`).yes, true, yes);
  for (const no of [
    'The measures stand in `.planning/research/PAPER.md`.', 'The research found that two copies are enough, so two it is.', 'The user opens the research tab and shares a research note.', 'Research notes must stay exportable.', 'As the research of the milestone showed, one key serves all.',
    'Confirmed by research on 2026-01-05.', 'The researcher found that two copies are enough.', 'The page «Research» is renamed.', 'Исследование показало, что предела нет.', 'Экран «Исследования» получает поиск.',
  ]) assert.equal(ask(`- **D-01:** ${no}`).yes, false, no);
  // a section that hands topics over, a list or a sentence; what is deferred is another phase's
  assert.match(ask('- **D-01:** One line.\n\n### For the phase\'s research\n\n- the quota\n- the header').why, /^CONTEXT\.md leaves 2 points to the phase's research: «For the phase's research»: the quota; «For the phase's research»: the header$/);
  assert.equal(ask('### Research needed\n\nNone.').yes, false);
  assert.equal(ask('### Research findings\n\n- the quota is 100').yes, false);
  assert.equal(ask('</decisions>\n<deferred>\n- **D-20:** The export needs research.\n\n### Open for research\n\n- later things\n</deferred>\n<decisions>').yes, false);
});

test('«TBD by research» and «needs to be researched» ask for research, in the log and in a decision; the same words with a «not» or a «none» do not (0.13.7)', () => {
  const ask = (text) => needsResearch(readPhaseInfo(project({ phases: [{ n: 5, goal: 'Tidy the page' }], files: { 'phases/05-tidy/05-CONTEXT.md': `# Context\n\n<decisions>\n- **D-01:** ${text}\n</decisions>\n` } }), 5)).yes;
  const open = ['Quotas: TBD by research.', 'The quota is tbd in the research.', 'Quotas: TBD by the phase\'s research.', 'The quota needs to be researched.', 'Квоты нужно исследовать.', 'Предел предстоит исследовать.', 'The page does not need research; the quota needs to be researched.', 'Шрифт не нужно исследовать, а квоты нужно исследовать.'];
  for (const yes of open) assert.deepEqual([ask(yes), logWith(yes).needsResearchItems.length], [true, 1], yes);
  for (const yes of ['None here: the quota is TBD by research.', 'None. The quota needs to be researched.', 'Нет. Квоты нужно исследовать.']) assert.equal(logWith(yes).needsResearchItems.length, 1, yes);
  for (const no of ['The layout does not need to be researched.', 'The layout doesn\'t need research.', 'The layout does not need any further research.', 'Nothing needs to be researched.', 'No research needed.', 'The price is TBD.', 'Шрифт не нужно исследовать.', 'Шрифт исследовать не нужно.', 'Не нужно исследование заголовков.']) assert.equal(ask(no), false, no);
  for (const no of ['Nothing needs to be researched.', 'None needs to be researched.', 'None. The layout does not need to be researched.', 'No research needed: the layout does not need it.', 'None: nothing here needs to be researched.', 'Нет: шрифт не нужно исследовать.']) assert.deepEqual(logWith(no).needsResearchItems, [], no);
  // («or not» and «why not» end what is asked about; the «not» is none of the need)
  for (const yes of ['Whether the vendor pages its list or not needs research.', 'Whether the vendor pages its list or not is to be researched.', 'Whether the API keeps a cursor or not has to be researched.', 'The cache does not work offline; why not needs to be researched.']) assert.equal(ask(yes), true, yes);
  for (const no of ['Whether or not it pages, the list does not need research.', 'There is no need to research the layout.', 'No need for research here.', 'The layout or the font does not need to be researched.', 'It is not to be researched.', 'It pages its list or not, and that need not be researched.']) assert.equal(ask(no), false, no);
  // (nobody has looked: that is no «none»)
  for (const yes of ['None has been researched.', 'Nothing has been researched yet.']) assert.equal(logWith(yes).needsResearchItems.length, 1, yes);
});

// The product's user who explores a map was read as research somebody asked for. Only the one whose need it is, in the dative: whatever
// else the sentence says of users is a question like any other. A false «none» costs the phase its research, a false topic one session.
test('«пользователю нужно исследовать карту» is what the product has its user do; everything else that is to be researched still is (0.13.10)', () => {
  const ask = (text) => needsResearch({ goal: '', successCriteria: [], requirements: [], contextText: `# Phase\n\n<decisions>\n- **D-01:** ${text}\n</decisions>\n` }).yes;
  for (const no of ['Пользователю нужно исследовать карту, прежде чем откроется уровень.', 'Пользователям необходимо исследовать карту.', 'Игрокам надо исследовать остров.', 'На втором уровне игроку предстоит исследовать пещеру.']) assert.equal(ask(no), false, no);
  for (const yes of [
    'Квоты нужно исследовать.', 'Нам нужно исследовать карту запросов.', 'Пользователю нужно исследовать карту, а нам нужно исследовать её формат.', 'Пользователю видна карта, её формат нужно исследовать.', 'Клиенту нужно исследовать ответ API.',
    'Квоты пользователя нужно исследовать.', 'Лимиты пользователей нужно исследовать.', 'Сессии игроков нужно исследовать.', 'Лимит сообщений на игрока надо исследовать.', 'Поведение плеера у зрителя нужно исследовать.', 'Путь покупателя необходимо исследовать.',
    'Лимиты на загрузку пользователем нужно исследовать.', 'Права читателей предстоит исследовать.', 'Как провайдер считает посетителей, нужно исследовать.', 'Роли, доступные пользователю, надо исследовать.', 'Пользователю API нужно исследовать лимиты.',
    'Неясно, требует или не требует исследования формат карты.', 'Почему квоты не требуют исследования?', 'Никто не проверял, что квоты не требуют исследования.',
  ]) assert.equal(ask(yes), true, yes);
  // the section of the discussion log: a sentence that names one thing that needs none stays a topic, for what else it means no list of
  // words can tell
  for (const yes of [
    'Paging needs research - the font does not need research.', 'Everything besides paging does not need research.', 'Anything beyond paging does not need research.', 'Some endpoints do not need research.', 'Only the layout does not need research.',
    'Check the API does not need research.', 'Presumably the API does not need research.', 'With paging solved the phase does not need research.', 'The API does not need research for phase 4.', 'The layout does not need research.',
    'Помимо квот фаза не требует исследования.', 'За исключением квот фаза не требует исследования.', 'Большинство эндпоинтов не требуют исследования.', 'Проверить API вёрстка не требует исследования.', 'Квоты не нужно исследовать вручную.',
  ]) assert.equal(logWith(yes).needsResearchItems.length, 1, yes);
});

test('one line of 200 KB takes no time, a rule with blanks behind it and a word without an end among them', () => {
  const long = (x) => x.repeat(Math.ceil(2e5 / x.length));
  const at = Date.now();
  for (const line of [`---${long(' ')}x`, `${long('- ')}x`, `<${long('a')}`, `None${long(' ')}x`, `none ${long('to ')}x`, `none yet${long(' ')}not x`]) assert.equal(logWith(line).needsResearchItems.length, 1);
  for (const word of ['исследовани', 'исследование ', "phase's ", 'research ', 'left to the ', 'решит ', 'tbd by ', 'or   not ', 'why ', 'not need to be ', 'not need any more ', 'nothing needs ', 'не нужно ', 'пользователю ', 'пользователю нужно ']) assert.equal(needsResearch({ contextText: `- **D-01:** ${long(word)}` }).yes, false, word);
  assert.ok(Date.now() - at < 5000, `${Date.now() - at} ms`);
});
