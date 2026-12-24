import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MASK, SECRET_RULES, maskSecrets } from '../lib/secrets.mjs';
import { scanSecrets } from '../lib/uat.mjs';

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

test('every secret rule has a sample, and maskSecrets replaces each match of each rule', () => {
  assert.deepEqual(SECRET_RULES.map(([rule]) => rule).sort(), Object.keys(SAMPLES).sort());
  for (const [rule, value] of Object.entries(SAMPLES)) {
    const out = maskSecrets(`before ${value} after ${value} end`);
    assert.equal(out.includes(value), false, rule);
    assert.equal(out, `before ${MASK} after ${MASK} end`, rule);
  }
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
