import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyItem, finalClass, splitItem, uatPlan, itemText, LIVE_PART_RE } from '../lib/uat-classify.mjs';

const cls = (t, autonomy = 'standard') => classifyItem(t, { autonomy }).class;

test('classifyItem: first match wins, strictest first, English and Russian', () => {
  const table = [
    ['Owner signs the release', 'D'],
    ['Подпись владельца на акте приёмки', 'D'],
    ['Владелец подписался под актом', 'D'],
    ['Владелец подписывается на последней странице акта', 'D'],
    ['Владелец подписался на странице акта', 'D'],
    ['Владелец подписывается на экране', 'D'],
    ['Владелец подпишет акт на странице', 'D'],
    ['Подпишите акт на странице', 'D'],
    // the reflexive verb cannot tell signing from subscribing; a false D costs the owner one checklist line
    ['Пользователь подписывается на канал и кнопка отображается', 'D'],
    ['Rotate the offline keys', 'D'],
    ['Login with the 2FA code from the owner phone', 'D'],
    ['A real payment of 10 USD goes through', 'D'],
    ['Оплата реальными деньгами проходит', 'D'],
    ['Реальный платёж проходит', 'D'],
    ['Withdraw 10 USD and the balance page updates', 'D'],
    ['Вывести средства и страница баланса обновляется', 'D'],
    ['После вывода средств страница баланса обновляется', 'D'],
    ['Owner approves the release on the page', 'D'],
    ['The owner must approve the release on the page', 'D'],
    ['Owner has approved the release and the page shows it', 'D'],
    ['Release approved by the product owner shows on the page', 'D'],
    ['Владелец одобряет релиз на странице', 'D'],
    ['Владелец должен одобрить релиз на странице', 'D'],
    ['Задеплоить на сервер и проверить, что страница открывается', 'D'],
    ['После деплоя страница открывается', 'D'],
    ['Деплоить на сервер', 'D'],
    ['Redeploy the hub and the page loads', 'D'],
    ['Message appears on the partner platform via a third-party API', 'C'],
    ['Notification arrives on a physical device', 'C'],
    ['Works in the production environment', 'C'],
    ['Отправить на прод и страница открывается', 'C'],
    ['Страница открывается на продакшене', 'C'],
    ['Данные с прода видны на странице', 'C'],
    ['Работает в продакшене', 'C'],
    ['Лог из прода показывает ошибку', 'C'],
    ['Страница на продовом сервере открывается', 'C'],
    ['Прод-сервер отдаёт страницу', 'C'],
    ['Production build serves the settings page', 'A'],
    ['Продукт отображается на странице', 'A'],
    ['Продовольственный раздел отображается на странице', 'A'],
    ['An SMS arrives with the code', 'C'],
    ['A code is sent to the phone and the page shows a field', 'C'],
    ['Уведомление приходит на телефон', 'C'],
    ['Письмо с кодом приходит на почту', 'C'],
    ['Ссылка приходит на электронную почту', 'C'],
    ['Код приходит на email', 'C'],
    ['Admin sees the moderation queue after login', 'B'],
    ['Войти под тестовой учётной записью', 'B'],
    ['Тестовая учётная запись видит очередь модерации', 'B'],
    ['Тестовая учётка видит страницу очереди', 'B'],
    ['User signs in and sees the dashboard', 'B'],
    ['User signs into the dashboard', 'B'],
    ['User logs in and the page shows the dashboard', 'B'],
    ['After logging in the page shows the dashboard', 'B'],
    ['Logs indicate the page loaded', 'A'],
    ['Page /settings shows the saved value', 'A'],
    ['GET /api/health returns 200', 'A'],
    ['Кнопка экспорта отображается', 'A'],
    // the subscription nouns are not signatures
    ['Подписка на канал отображается на странице', 'A'],
    ['Подписчик видит страницу', 'A'],
    // "она почти" must not read as "на почту"
    ['Она почти сразу показывает страницу', 'A'],
    ['Everything feels fast', null],
  ];
  for (const [text, want] of table) assert.equal(cls(text), want, text);
});

test('deploy is owner-only under standard and a production write (C) under max', () => {
  assert.equal(cls('Deploy to the server and check health'), 'D');
  assert.equal(cls('Deploy to the server and check health', 'max'), 'C');
});

test('finalClass never lowers the deterministic class', () => {
  assert.equal(finalClass('D', 'A'), 'D');
  assert.equal(finalClass('C', 'B'), 'C');
  assert.equal(finalClass('A', 'B'), 'B');
  assert.equal(finalClass('B', 'A'), 'B');
  assert.equal(finalClass(null, 'A'), 'A');
  assert.equal(finalClass(null, 'Z'), 'C');
  assert.equal(finalClass(null, undefined), 'C');
});

test('finalClass lets a proposal raise a C floor to D, and still never lowers D', () => {
  assert.equal(finalClass('C', 'D'), 'D');
  assert.equal(finalClass('D', 'C'), 'D');
  assert.equal(finalClass('C', 'C'), 'C');
  assert.equal(finalClass('C', undefined), 'C');
  assert.equal(finalClass('D', 'Z'), 'D');
});

test('splitItem: hermetic and live halves become two items', () => {
  const parts = splitItem('Settings page shows the saved value and an SMS arrives on the phone');
  assert.deepEqual(parts.map((p) => [p.part, p.class]), [['hermetic', 'A'], ['live', 'C']]);
  assert.match(parts[1].text, /SMS/);
  assert.equal(splitItem('An SMS arrives on the phone').length, 1);
  assert.equal(splitItem('Page shows the value').length, 1);
});

test('splitItem: a clause that matches no rule goes to the live half', () => {
  const parts = splitItem('Page shows the code and the courier delivers the parcel and an SMS arrives');
  assert.deepEqual(parts.map((p) => [p.part, p.class, p.text]), [
    ['hermetic', 'A', 'Page shows the code'],
    ['live', 'C', 'the courier delivers the parcel; an SMS arrives'],
  ]);
});

test('splitItem: owner-only and live word forms split off their observable clause', () => {
  const shape = (t) => splitItem(t).map((p) => [p.part, p.class, p.text]);
  assert.deepEqual(shape('Задеплоить на сервер и проверить, что страница открывается'), [
    ['hermetic', 'A', 'проверить, что страница открывается'],
    ['live', 'D', 'Задеплоить на сервер'],
  ]);
  assert.deepEqual(shape('Withdraw 10 USD and the balance page updates'), [
    ['hermetic', 'A', 'the balance page updates'],
    ['live', 'D', 'Withdraw 10 USD'],
  ]);
  assert.deepEqual(shape('Отправить на прод и страница открывается'), [
    ['hermetic', 'A', 'страница открывается'],
    ['live', 'C', 'Отправить на прод'],
  ]);
});

test('splitItem never lowers the live part below the whole item\'s class', () => {
  const shape = (t, autonomy) => splitItem(t, { autonomy }).map((p) => [p.part ?? 'whole', p.class]);
  // the owner-decision match spans a clause separator, so no single clause carries the D
  for (const t of [
    'The owner reviews and approves the release on the page and an SMS arrives',
    'Owner then approves the release on the page and a push notification arrives',
    'Владелец затем одобряет релиз на странице и смс приходит',
  ]) assert.deepEqual(shape(t), [['whole', 'D']], t);
  assert.deepEqual(
    uatPlan([{ number: 1, name: 'Release approval', expected: 'The owner reviews and approves the release on the page and an SMS arrives', result: 'pending' }])
      .map((i) => [i.test, i.class, i.split ?? '']),
    [[1, 'D', '']],
  );
  assert.deepEqual(shape('Owner signs the release and the page shows the badge'), [['hermetic', 'A'], ['live', 'D']]);
  assert.deepEqual(shape('Deploy the hub and the page loads'), [['hermetic', 'A'], ['live', 'D']]);
  assert.deepEqual(shape('Deploy the hub and the page loads', 'max'), [['hermetic', 'A'], ['live', 'C']]);
});

test('splitItem: the live part keeps every live rule the whole item matched', () => {
  const shape = (t, autonomy) => splitItem(t, { autonomy }).map((p) => [p.part ?? 'whole', p.class]);
  // the owner-decision match spans a clause separator, and the live part reaches D only through another rule
  for (const t of [
    'The owner reviews and approves the release on the page and signs the contract',
    'The owner reviews and approves the release on the page and then deploys it',
    'Владелец затем одобряет релиз на странице и подписывает акт',
    'Release approved by admin and owner shows on the page and the hub is redeployed',
    // the same rule also matches inside a live clause on its own; the cross-clause match still keeps the item whole
    'The owner reviews and approves the release on the page and the owner\'s decision is final',
    'The owner\'s decision is final and the owner reviews and approves the release on the page',
  ]) assert.deepEqual(shape(t), [['whole', 'D']], t);
  assert.deepEqual(shape('The owner reviews and approves the release on the page and then deploys it', 'max'), [['whole', 'D']]);
  assert.deepEqual(
    uatPlan([{ number: 1, name: 'Release approval', expected: 'The owner reviews and approves the release on the page and signs the contract', result: 'pending' }])
      .map((i) => [i.test, i.class, i.split ?? '']),
    [[1, 'D', '']],
  );
});

test('uatPlan covers pending tests only and splits mixed ones', () => {
  const tests = [
    { number: 1, name: 'Page shows the value', expected: 'value visible', result: 'pending' },
    { number: 2, name: 'Already passed', expected: 'x', result: 'pass' },
    { number: 3, name: 'Page shows the code and an SMS arrives on the phone', expected: '', result: 'pending' },
  ];
  const items = uatPlan(tests);
  assert.deepEqual(items.map((i) => [i.test, i.class, i.split ?? '']), [[1, 'A', ''], [3, 'A', 'hermetic'], [3, 'C', 'live']]);
});

test('itemText joins name and expected the way uatPlan reads a test', () => {
  assert.equal(itemText({ name: 'Page shows the value', expected: 'value visible' }), 'Page shows the value. value visible');
  assert.equal(itemText({ name: 'Page shows the value', expected: '' }), 'Page shows the value');
});

test('split items carry the deterministic part text as expected and that part\'s class (F3)', () => {
  const t = { number: 3, name: 'Owner signs the release and the page shows the badge', expected: '', result: 'pending' };
  const items = uatPlan([t]);
  const parts = splitItem(itemText(t));
  assert.deepEqual(items.map((i) => [i.split, i.class]), [['hermetic', 'A'], ['live', 'D']]);
  for (const [n, i] of items.entries()) {
    assert.equal(i.expected, parts[n].text);
    assert.equal(classifyItem(i.expected).class, i.class);
  }
});

test('uatPlan classifies a live part appended by the recorder whole and never splits it again', () => {
  const name = 'Owner signs the release and the page shows the badge';
  const liveName = `${name} (live part, split from test 3)`;
  assert.equal(LIVE_PART_RE.exec(liveName)?.[1], '3');
  const items = uatPlan([
    { number: 3, name, expected: '', result: 'pass' },
    { number: 6, name: liveName, expected: 'Owner signs the release', result: 'pending' },
  ]);
  assert.deepEqual(items.map((i) => [i.test, i.class, i.split ?? '', i.expected]), [[6, 'D', '', 'Owner signs the release']]);
});

test('autonomy max: a deploy-plus-page item splits into a hermetic half and a live C half', () => {
  const t = { number: 4, name: 'Deploy to the server and the page shows the new version', expected: '', result: 'pending' };
  assert.deepEqual(uatPlan([t], { autonomy: 'max' }).map((i) => [i.split, i.class]), [['hermetic', 'A'], ['live', 'C']]);
  assert.deepEqual(splitItem(itemText(t), { autonomy: 'max' }).map((p) => p.text), ['the page shows the new version', 'Deploy to the server']);
  assert.deepEqual(uatPlan([t]).map((i) => [i.split, i.class]), [['hermetic', 'A'], ['live', 'D']]);
});

test('F1: a static code property is class A with its own rule, never left to the agent; live and owner rules still win', () => {
  const rule = (t) => { const r = classifyItem(t); return [r.class, r.rule]; };
  const STATIC = ['A', 'static code property'];
  for (const t of [
    // GSD's judgment-tier prohibitions, as its verifier flags them for human review
    'Prohibition 1: no hand-written number validation in lib/a.mjs. Judgment-tier, unverified-prohibition: human review recommended, accept or reject',
    'No source changes outside lib/a.mjs and test/a.test.mjs',
    'MUST NOT store the raw card number in plaintext',
    'git grep finds no TODO left in the parser',
    'The config loader has no hard-coded fallback address',
    'No new dependency is added for the date math',
    'По запрету 2 модуль расчёта не трогают',
    'В исходном коде нет захардкоженного адреса',
    'Запрет 2: правки вне модуля расчёта не нужны',
  ]) assert.deepEqual(rule(t), STATIC, t);
  // a stricter class still wins, and a seeded state stays B: the static rule never lowers a floor
  assert.deepEqual(rule('MUST NOT commit private keys to the repository'), ['D', 'keys']);
  assert.deepEqual(rule('MUST NOT query the production database from the job'), ['C', 'production']);
  assert.deepEqual(rule('Message appears on the partner platform via a third-party API'), ['C', 'third-party platform']);
  // review 1: anything third-party stays live, a dependency too (a checklist line, never a stop)
  for (const t of ['The third-party package uploads the clip and the page shows its link', 'The third-party library posts the chat message to the streaming site', 'MUST NOT add a third-party dependency for the date math']) {
    assert.deepEqual(rule(t), ['C', 'third-party platform'], t);
  }
  assert.deepEqual(rule('MUST NOT log the session token'), ['B', 'authenticated']);
  // review 1: an item that names what the running app shows or serves stays observable, static hints and MUST NOT
  // included; only an explicit search or diff of the code goes before it
  for (const t of [
    'The settings page must not show the password', 'The page MUST NOT show the password',
    'Files outside the upload limit show an error toast', 'The browser loads /static/app.js with status 200',
    'The source code viewer page renders', 'The page shows a prohibition notice',
    'Prohibition 3 (unverified-prohibition): the receipt page MUST NOT show the full card number',
  ]) assert.deepEqual(rule(t), ['A', 'observable'], t);
  assert.deepEqual(rule('git grep finds no TODO in the response handler'), STATIC);
  assert.equal(cls('Everything feels fast'), null);
  assert.deepEqual(uatPlan([{ number: 1, name: 'Prohibition 2: no source changes outside lib/a.mjs', expected: 'accept or reject', result: 'pending' }])
    .map((i) => [i.test, i.class, i.rule]), [[1, 'A', 'static code property']]);
});

// v0.13.2 (live run, twice in one phase): the name of a test file with the word in it, and the commonest checks of an API,
// went to the owner as rows to sign
test('classifyItem: a signature is a person\'s act; a name that holds the word and what a machine signs are not (v0.13.2)', () => {
  const rule = (s) => classifyItem(s).rule;
  for (const s of [
    'Afterwards update-signature, update-idle-gate and update-restart pass',
    'The tests of lib/signature.js pass', 'The page shows the value of `signature`', 'verify_signature() is called once per request',
    'A webhook request with an invalid signature is answered 401', 'The JWT signature is checked: a changed token is answered 401',
    'The session cookie is signed', 'A signed URL opens the file and an expired one answers 403', 'The request with a wrong signature is refused',
    'Вебхук с неверной подписью получает ответ 401', 'Подпись запроса проверяется',
  ]) assert.notEqual(rule(s), 'signature', s);
  for (const s of [
    'The owner signs the release', 'sign-off by legal', 'The contract is signed by the director', 'Check the signature on the contract',
    'The token page works. Signature of the owner under the report', 'The release notes are signed', 'The owner signs the webhook contract', 'A notarized copy is there',
    'подпись владельца', 'Владелец подписывает релиз', 'Акт подписан',
  ]) assert.equal(rule(s), 'signature', s);
  // signing in and a subscription, as before
  for (const s of ['Sign in with the seeded user', 'The user signed in', 'Подписка оформлена', 'She is signed out']) assert.notEqual(rule(s), 'signature', s);
});

// v0.13.2 (the read before the release): a machine's word anywhere near let a signature go, so turbo-uat could pass «the
// payment request was signed by the accountant» by itself. In doubt a signature is the owner's: the phrase itself has to
// say that a machine signs, and a person, a role or a paper in the row makes it theirs in any order and case
test('classifyItem: a signature somebody gives is the owner\'s, whatever a machine signs beside it; what the phrase gives to a machine stays testable (v0.13.2)', () => {
  const rule = (s) => classifyItem(s).rule;
  const people = [
    'The payment request was signed by the accountant', 'The request is signed by the director', 'Signed by the director: the request', 'By the director the request was signed',
    'The director signed the request', 'Get the director\'s signature on the request', 'The signed link is opened, then the owner looks at it',
    // a role or a name no list knows
    'The request is signed by the plumber', 'The plumber signed the request', 'The request has the signature of the plumber', 'The plumber\'s signature is on the link', 'The request is signed by both parties',
    'The request needs a signature', 'Put your signature on the request', 'The token is signed by the service clerk', 'A valid signature is on the page', 'The act (signed) is uploaded',
    // a paper beside a machine's word
    'The offer is signed and the link is sent back', 'Signed links agreement with the vendor', 'Token purchase contract is signed', 'The hash and the contract are signed', 'The signed request form is returned',
    'DocuSign signature request is completed', 'The request is countersigned', 'The release is signed-off',
    'Запрос подписан директором', 'Директором подписан запрос', 'Запрос директором подписан', 'Директор ставит подпись на запросе', 'Запрос подписан слесарем', 'Слесарем запрос подписан', 'Запрос с подписью слесаря',
    'Запрос подписан Петровым', 'Запрос с подписью Петрова', 'Подпись под запросом', 'Подпись запроса слесарем', 'Подписать запрос в банк', 'Подпишите запрос', 'Ссылка на договор подписана', 'Токен и договор подписаны',
    'Заявка подписана, ссылка отправлена', 'Подписанный запрос лежит в бухгалтерии', 'Запрос подписывает слесарь', 'Запрос подписывается слесарем', 'Сервер отправляет запрос, его подпишет слесарь', 'Подпись клиента на запросе',
  ];
  for (const s of people) for (const text of [s, s.toUpperCase(), s.toLowerCase()]) if (text === s || !s.includes('Петров')) assert.equal(rule(text), 'signature', text);
  for (const s of [
    'An invalid signature is answered 401', 'A request without a signature gets 401', 'Webhook signature verification refuses a changed payload', 'The webhook endpoint verifies the signature and answers 401',
    'The signature of the request is checked', 'The signature of the raw body matches the header', 'The signature header is missing: 401', 'Every request must be signed', 'The commit is signed',
    'The token is signed by the server', 'The token is signed with the server secret', 'The server signed the token', 'A signed session cookie is set', 'A signed link to the invoice opens the PDF', 'The download links are signed',
    'The client sends a request with a wrong signature and gets 401', 'A token whose signature is changed is refused',
    'Запрос без подписи получает 401', 'Запрос с подписью проходит', 'Токен подписан', 'Токен подписан ключом сервера', 'Ссылка подписана и открывает файл', 'Подписанная ссылка на договор открывается', 'Cookie не подписана: ответ 401',
    'Клиент отправляет запрос с неверной подписью и получает 401', 'JWT-подпись проверяется', 'Недействительная подпись: ответ 401',
    'Сервер подписывает ссылку', 'Запросы подписываются HMAC', 'Подпись в заголовке не совпадает: 403',
  ]) for (const text of [s, s.toUpperCase()]) assert.notEqual(rule(text), 'signature', text);
  // one half of a row never hides whose signature the other half is about
  assert.deepEqual(splitItem('The page shows the request and the request is signed by the accountant').map((p) => p.class), ['A', 'D']);
  assert.deepEqual(splitItem('The accountant opens the page and the request is signed').map((p) => p.class), ['D']);
});

// v0.13.2 (a second read before the release): the rule above still let these go. Who signs may stand behind an adjective or a
// word more, be a word that only begins like a machine's («investor» as «in»), or be nobody at all beside a kind of request
// that people sign; and a row split in two gave its second signature to the machine
test('classifyItem: a signature is the owner\'s behind an adjective, on a request people sign, and in the other half of a row; a subscription is none (v0.13.2)', () => {
  const rule = (s) => classifyItem(s).rule;
  for (const s of [
    'Запрос подписан главным инженером', 'Запрос подписан обеими сторонами', 'The request is signed by the key investor', 'The payment request is signed',
    'Запрос подписан ключевым партнёром', 'Запрос подписан системным администратором', 'Токен подписан старшим мастером', 'Запрос подписан вчера слесарем', 'Запрос подписан им', 'Запрос подписан вручную',
    'Платёжный запрос подписан', 'Верная подпись стоит на странице',
    'The request is signed by the service attendant', 'The request is signed by the API integrator', 'The purchase request is signed and filed', 'Leave requests are signed before the first day off', 'The change request has a signature',
  ]) assert.equal(rule(s), 'signature', s);
  for (const s of [
    'Two requests are signed', 'The server rejects requests whose signature is expired', 'Outgoing requests are signed', 'A POST request without a signature gets 401', 'The token is signed by the server at login',
    'Токен подписан секретным ключом', 'Токен подписан новым ключом сервера', 'Каждый запрос подписан', 'Запрос с верной подписью проходит', 'Токен подписан перед отправкой', 'Подпись запроса сверяется с телом',
    'Подписка Премиум показывается на странице', 'Подписчик Иван видит кнопку',
  ]) assert.notEqual(rule(s), 'signature', s);
  const split = (s) => splitItem(s).map((p) => [p.class, p.text]);
  for (const s of ['The accountant signs the act and the request is signed', 'Директор подписывает договор, затем запрос подписан и отправлен в банк']) assert.deepEqual(split(s), [['D', s]]);
  assert.deepEqual(split('The owner signs the contract, then the payment request is signed and the page shows it'), [['A', 'the page shows it'], ['D', 'The owner signs the contract,; the payment request is signed']]);
});

test('classifyItem and splitItem read a row of 20 KB in a moment', () => {
  for (const s of [
    'The page lists the entries and the server answers with the count the filter asked for. ', 'The request signature is checked by the server and the token is signed with the server secret. ',
    'Страница показывает список записей, и сервер отвечает числом, о котором просил фильтр. ', 'Подпись запроса проверяется на сервере, а токен подписан ключом сервера и проходит. ',
  ]) {
    const text = s.repeat(Math.ceil(20480 / Buffer.byteLength(s)));
    const at = performance.now();
    classifyItem(text);
    splitItem(`${text}The owner signs the act.`);
    const ms = performance.now() - at;
    // (well under a second each; the limit leaves room for a machine at work)
    assert.ok(ms < 5000, `${Math.round(ms)} ms: ${s}`);
  }
});
