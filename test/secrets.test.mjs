import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MASK, SECRET_RULES, maskSecrets } from '../lib/secrets.mjs';
import { scanSecrets } from '../lib/uat.mjs';
import { TEXTS } from '../lib/telegram.mjs';

// One sample per rule, built at run time so the source holds no token-shaped literal.
const SAMPLES = {
  'private key': `-----BEGIN RSA ${'PRIVATE'} KEY-----`,
  'aws access key': `AKIA${'ABCDEFGHIJKLMNOP'}`,
  'github token': `ghp_${'a'.repeat(36)}`,
  'slack token': `xoxb-${'1234567890'}-abc`,
  'api key': `sk-${'A'.repeat(24)}`,
  jwt: `eyJ${'a'.repeat(12)}.${'b'.repeat(12)}.${'c'.repeat(12)}`,
  'bot token': `123456789:${'A'.repeat(35)}`,
  'bearer token': `Bearer ${'x'.repeat(24)}`,
  'credential assignment': `${'pass'}word=${'hunter2'.repeat(2)}`,
};
// v0.13.2; as pairs, so that no line here reads as a token's key and its value
for (const [rule, value] of [
  ['gitlab token', `glpat-${'a1B2'.repeat(5)}`], ['npm token', `npm_${'a1B2'.repeat(9)}`], ['stripe live key', `sk_${'live'}_${'a1B2'.repeat(6)}`],
  ['google api key', `AI${'za'}${'a1B2x'.repeat(7)}`], ['url credentials', `app:${'hunter2'.repeat(2)}`],
  // v0.13.4
  ['azure key', `${'Account'}Key=${'a1B2'.repeat(21)}Qw==`], ['sendgrid key', `SG.${'a1B2x'.repeat(4)}Qw.${'a1B2x'.repeat(8)}Qwe`], ['hugging face token', `hf_${'a1B2x'.repeat(6)}Qwer`],
  ['digitalocean token', `dop_v1_${'0a1b'.repeat(16)}`], ['slack webhook', `hooks.slack${'.com'}/services/T0A1B2C3D/B0A1B2C3D/${'a1B2'.repeat(6)}`],
  ['discord webhook', `discord${'.com'}/api/webhooks/${'123456789'.repeat(2)}/${'a1B2'.repeat(17)}`],
]) SAMPLES[rule] = value;
// a rule that reads its value only where it stands
const AROUND = { 'url credentials': ['postgres://', '@db.internal/app'] };

test('every secret rule has a sample, and maskSecrets replaces each match of each rule', () => {
  assert.deepEqual(SECRET_RULES.map(([rule]) => rule).sort(), Object.keys(SAMPLES).sort());
  for (const [rule, value] of Object.entries(SAMPLES)) {
    const [pre, post] = AROUND[rule] ?? ['', ''];
    const out = maskSecrets(`before ${pre}${value}${post} after ${pre}${value}${post} end`);
    assert.equal(out.includes(value), false, rule);
    assert.equal(out, `before ${pre}${MASK}${post} after ${pre}${MASK}${post} end`, rule);
  }
});

test('v0.13.4: what looks like one of the providers\' tokens and is none: the key of Azure\'s emulator, Slack\'s documentation, names in code', () => {
  for (const text of [
    `Account${'Key'}=Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1${'a1B2'.repeat(13)}Qw==`,
    'https://hooks.slack.com/' + 'services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX',
    'hf_hub_download', 'dop_v1_token', 'SG.name.other', 'https://discord.com/api/webhooks/<id>/<token>', 'SharedAccessKey={key}',
  ]) assert.equal(maskSecrets(text), text, text);
});

test('every secret rule has its words in Russian (the reply to an answer that holds a secret)', () => {
  assert.deepEqual(Object.keys(TEXTS.ru.rules).sort(), SECRET_RULES.map(([rule]) => rule).sort());
});

test('maskSecrets keeps plain text and reads anything but a string as empty', () => {
  assert.equal(maskSecrets('Edit lib/x.mjs'), 'Edit lib/x.mjs');
  assert.equal(maskSecrets(undefined), '');
  assert.equal(maskSecrets(42), '');
});

test('the UAT scan still uses the shared rules', () => {
  const f = scanSecrets(['ok', SAMPLES['github token']].join('\n'));
  assert.deepEqual(f, [{ rule: 'github token', line: 2 }]);
});

// H4-8 of the hunt of 2026-12-24: a file that > of Windows PowerShell 5.1 wrote, read as UTF-8 (the push scan's patch, a
// tool's output in a transcript, UAT evidence), has a NUL beside every letter
test('v0.13.2: a secret in text of UTF-16 read as UTF-8 is masked and found in evidence', () => {
  const token = SAMPLES['github token'];
  for (const [what, buf] of [['little', Buffer.from(`x ${token}\n`, 'utf16le')], ['big', Buffer.from(`x ${token}\n`, 'utf16le').swap16()]]) {
    const raw = buf.toString('utf8');
    assert.equal(maskSecrets(raw).replace(/\0/g, '').includes(token), false, what);
    assert.deepEqual(scanSecrets(raw), [{ rule: 'github token', line: 1 }], what);
    assert.deepEqual(scanSecrets(raw, { known: [`x ${token}`] }).map((f) => f.rule), ['github token', 'one-time credential'], what);
  }
  // text that holds a NUL here and there stays as it is
  assert.equal(maskSecrets('a\0b\0\0c'), 'a\0b\0\0c');
});

const CRED = SECRET_RULES.find(([rule]) => rule === 'credential assignment')[1];

test('credential assignment: prose with pass: or PASS: is not a finding', () => {
  const prose = [
    'prints `PASS: dry-run complete (a -> b-before)`',
    '(third pass: re-review of the fixes)',
    'the targeted tests pass: `node --test test/a.test.mjs`',
    'PASS: 14/14 checks',
    'pass: all-green-today',
    'PASS:14/14',
    'a first-pass: re-review-later',
  ];
  for (const line of prose) assert.equal(CRED.test(line), false, line);
});

test('credential assignment: real assignments still match, identifier-shaped keys included, and the value is masked', () => {
  const v = 'hunter2'.repeat(2);
  const hits = [
    `password=${v}`, `"pass": "${v}"`, `'pass' = '${v}'`, `pass=${v}`, `DB_PASS: ${v}`, `smtp_pass=${v}`,
    `DB_PASSWORD=${v}`, `GITHUB_TOKEN=${v}`, `client.secret: ${v}`, `my-api-key: ${v}`, `api_key: "${v}"`, `secret: ${v}`,
    // a bare pass in config: indented YAML, an object literal, a spaced =, a dotted key, no space after the colon
    `  pass: ${v}`, `auth: { user: 'u', pass: '${v}' }`, `pass = '${v}'`, `PASS = ${v}`, `smtp.pass: ${v}`, `pass:${v}`,
    // a root YAML key: lowercase at the start of a line, the value with a letter and a digit
    `pass: ${v}`, `pass: ${'S3cret9'}`,
  ];
  for (const line of hits) {
    assert.equal(CRED.test(line), true, line);
    assert.equal(maskSecrets(line).includes(v), false, line);
  }
});

// Code in plan files and automated checks: a value that is an identifier or property path, a comparison, or the JS
// variable pass is no credential. Synthetic lines only.
test('credential assignment: identifier values, property paths, comparisons and a JS variable named pass are not findings', () => {
  const code = [
    'proxy: proxyServer ? { server: proxyServer, username: proxyUser, password: proxyPass } : undefined',
    'const pass=at.outcome',
    'let pass = results.filter((r) => r.ok)',
    'var pass = checkAll(items)',
    "if (a.outcome==='PASS') n++",
    "const pass=a.outcome==='PASS'",
    'pass === expectedValue',
    'password !== confirmPassword',
    'pass==a.outcome2x',
    'password: process.env.DB_PASSWORD',
    'secret: config.secretValue,',
    'token = this.authToken;',
    '  pass: opts.smtpPass',
    'api_key: settings.apiKey',
  ];
  for (const line of code) assert.equal(CRED.test(line), false, line);
});

test('credential assignment: quoted literals, entropy-bearing and plain-word values stay findings next to the dropped shapes', () => {
  const v = 'hunter2'.repeat(2);
  const hits = [
    'password: "proxyPass"', "token = 'this.authToken'", `const pass = '${v}'`, `let password = '${v}'`,
    `password: ${v}`, `token=${'Zx9'.repeat(4)}`, `secret: ${'s3cr3tV4lue'}`, 'password=correcthorse', `pass = ${v}`,
    `  pass: ${'S3cret9'}`, `DB_PASSWORD=${'abcDEF123xyz'}`,
    // base64 pads, an identifier-like head with digits after a separator, PascalCase, '$'-led and capitalised paths
    `secret=${'c2VjcmV0dmFsdWUxMjM0NTY3OA=='}`, `token=${'abc==def123'}`, `password: ${'s3cr3t=='}`, `token: myUser:${'s3cr3tP4ss9x'}`,
    `password: abcDef,${'ghi123xyz'}`, 'password=CorrectHorseBattery', 'password: SuperSecret', 'DB_PASSWORD=MyPassWord',
    'password: $ecretValue', 'password: Summer.Time',
  ];
  for (const line of hits) assert.equal(CRED.test(line), true, line);
});

// J4-1 of the hunt of 2026-12-24: a name or a property path ended the reading, so the literal after || or ?? was shown in
// the pane as it stood. A literal that is one plain word (a key, a default such as "postgres") stays no finding.
test('v0.13.2: the literal fallback of a name or a property path is masked with its key', () => {
  const v = 'hunter2'.repeat(2);
  const P = 'pass' + 'word';
  for (const line of [`const ${P} = process.env.PW || "${v}";`, `${P}: env.PW ?? '${v}',`, `${P} = PW ? PW : \`${v}\``, `${P} = settings.pw or "${v}"`, `  pass: opts.smtpPass || '${v}'`]) {
    assert.equal(CRED.test(line), true, line);
    assert.equal(maskSecrets(line).includes(v), false, line);
  }
  for (const line of [`${P}: process.env.PW || "postgres"`, `{ ${P}: proxyPass, name: "${v}" }`, `(${P}) => names[x] || "${v}"`, `${P} === other || "${v}"`]) {
    assert.equal(CRED.test(line), false, line);
  }
});

// J4-2 and H4-9 of the hunt of 2026-12-24: the key was read only after a character that is no letter, so the usual key of
// a JS, JSON or YAML file (accessToken, clientSecret, dbPassword) named nothing, though its snake_case twin did
test('v0.13.2: a camelCase key is a credential key like its snake_case twin, and the value is masked', () => {
  const v = 'hunter2'.repeat(2);
  const lines = [
    `const accessToken = "${v}";`, `"clientSecret": "${v}",`, `dbPassword: ${v}`, `openaiApiKey: '${v}'`, `//registry.host.example/:_authToken=${v}`,
    `"botToken": "${v}"`, `oauth2Token: '${v}'`, `JWTSecret = "${v}"`, `APIToken: "${v}"`, `dbPass: "${v}"`, `smtpPass = '${v}'`,
    `const accessToken = process.env.ACCESS_TOKEN || "${v}";`,
    // a sign inside the word, and digits alone
    `dbPassword: '${'Summer'}!House'`, `"adminPassword": "${'12345'}678"`,
  ];
  for (const line of lines) {
    assert.equal(CRED.test(line), true, line);
    assert.equal(/hunter2|Summer|12345/.test(maskSecrets(line)), false, line);
  }
});

test('v0.13.2: a camelCase key before a word, a sentence, a path, a placeholder, a flag or code is no credential assignment', () => {
  const lines = [
    "accessToken: 'access_token'", 'tokenType = "bearer"', 'clientSecret: config.clientSecret', '"confirmPassword": "Confirm password",',
    '"forgotPassword": "Forgot your password?"', '"newPassword": "Новый пароль"', '"requirePassword": false,', '"nextPageToken": null,', 'maxToken: 1234567,',
    "resetPassword: '/api/v2/password/reset'", 'verifyToken: "https://host.example/v2/verify"', 'clientSecret: ${CLIENT_SECRET2}', 'accessToken: string;',
    'compassPassage: "x9y8z7"', 'bypass: "x9y8z7"', 'inputTokens: 1234567', 'accessTokenExpiry: "2026x12y24"', 'const accessToken = await login2();',
    '$tgToken = $Matches[1].Trim()',
  ];
  for (const line of lines) assert.equal(CRED.test(line), false, line);
});

test('v0.13.2: the common names of a key are credential keys', () => {
  const v = 'hunter2'.repeat(2);
  for (const key of ['SECRET_KEY', 'SECRET_KEY_BASE', 'AWS_SECRET_ACCESS_KEY', 'secretAccessKey', 'jwtSecretKey', 'api_hash', 'apiHash', 'passphrase', 'keyPassphrase']) {
    assert.equal(CRED.test(`${key} = '${v}'`), true, key);
    assert.equal(CRED.test(`${key}=${v}`), true, key);
  }
  for (const line of ['secretKeyRef: my-name-2x', 'SECRET_KEY = config.secretKey', 'tokenHash: abc123def']) assert.equal(CRED.test(line), false, line);
});

test('v0.13.2: the token shapes added, and what only looks like one', () => {
  const rulesOf = (text) => SECRET_RULES.filter(([, re]) => re.test(text)).map(([rule]) => rule);
  assert.deepEqual(rulesOf(`see github_${'pat'}_${'a1B2'.repeat(5)}_${'a1B2'.repeat(14)}`), ['github token']);
  assert.deepEqual(rulesOf(`ASIA${'ABCD'.repeat(4)}`), ['aws access key']);
  assert.deepEqual(rulesOf(`redis://:${'hunter2'}@cache.internal:6379`), ['url credentials']);
  for (const text of [
    'github_pat_rotation_and_storage_policy_of_the_team', 'npm_config_registry_and_a_long_name_here_xx', 'sk_live_mode', 'AIzaShort',
    // a URL with no password a person guards: a variable, a plain word, this machine, a name reserved for examples
    'postgres://app:${DB_PASS2}@db.internal/app', 'postgres://postgres:postgres@db:5432/app', 'postgres://app:pass1234@localhost:5432/app',
    'https://bob:pass1234@example.com/x.git', 'https://bob:pass1234@git.host.example/x.git', 'docker://node:20-alpine@sha256:0a1b2c', 'ssh://git@host.internal:22/x',
    'http://[redacted-user-2]:[redacted-pass-2]@proxy.internal:8080',
  ]) assert.deepEqual(rulesOf(text), [], text);
});

// live run 2026-11-10: the push of phase 33 was refused for a generated test value (a quoted prefix + Date.now()) — a quoted prefix joined to code at run time holds no stored secret.
test('credential assignment: a quoted prefix concatenated with code is not a finding; literals joined to literals stay findings', () => {
  const [S, T, P] = ['sec' + 'ret', 'tok' + 'en', 'pass' + 'word'];
  const generated = [
    `const ${S} = 'pkcs8-' + Date.now().toString(36);`,
    `const ${T} = "session-" + crypto.randomUUID();`,
    `${P}: 'prefix-' + (opts.suffix || '')`,
    `${S} = 'abcdef'+makeId()`,
  ];
  for (const line of generated) assert.equal(CRED.test(line), false, line);
  const v = 'hunter2'.repeat(2);
  const stored = [`const secret = '${v}' + '${v}';`, `password = "${v}" +"x1y2z3"`, `token: '${v}'`, `secret = '${v}' // + later`];
  for (const line of stored) assert.equal(CRED.test(line), true, line);
});
