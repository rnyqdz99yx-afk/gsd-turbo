import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { maskOutput, forbiddenName, nameIsSoft, codeCredential, plainCredential, proseCredential, isCodeFile, isProseFile, entropy, ENTROPY_MIN, ENTROPY_MIN_HEX, CREDENTIAL_RULE, keyBlocks } from '../lib/push-guard.mjs';
import { SECRET_RULES } from '../lib/secrets.mjs';

test('the push and CI sources and tests hold no line the push scan would refuse, so turbo can push gsd-turbo itself', () => {
  const files = [
    'lib/push.mjs', 'lib/ci.mjs', 'lib/push-guard.mjs', 'lib/inbox.mjs', 'lib/tree-timeout.mjs',
    'test/push.test.mjs', 'test/push-cli.test.mjs', 'test/ci.test.mjs', 'test/push-guard.test.mjs', 'test/inbox.test.mjs', 'test/tree-timeout.test.mjs',
  ];
  const hits = [];
  for (const f of files) {
    fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      for (const [rule, re] of SECRET_RULES) if (re.test(line)) hits.push(`${f}:${i + 1} ${rule}`);
    });
  }
  assert.deepEqual(hits, []);
});

// built at run time: no token-shaped literal in this file
const GH = `ghp_${'a1B2'.repeat(9)}`;
const AWS = `AKIA${'Q'.repeat(16)}`;

test('maskOutput masks the shared rules and URL credentials, never keeps the value, and changes nothing twice', () => {
  // the assignment and the URL credentials are joined at run time, so this source holds neither
  const text = [`token ${GH} here`, `aws ${AWS}`, ['password', 'hunter2hunter2'].join('='), `fatal: unable to access 'https://bob:${'s3cretpw'}@example.com/x.git/'`, 'plain line'].join('\n');
  const m = maskOutput(text);
  for (const v of [GH, AWS, 'hunter2hunter2', 's3cretpw', 'bob:']) assert.ok(!m.includes(v), v);
  assert.equal(m, ['token [secret] here', 'aws [secret]', '[secret]', "fatal: unable to access 'https://[secret]@example.com/x.git/'", 'plain line'].join('\n'));
  assert.equal(maskOutput(m), m);
  assert.equal(maskOutput(undefined), '');
  assert.equal(maskOutput(401), '401');
});

test('forbiddenName matches the spec list by base name, any case; ordinary files pass', () => {
  const cases = {
    '.env': '.env*', 'app/.env.local': '.env*', 'x/bot.session': '*.session', 'data/app.DB': '*.db', 'a.sqlite': '*.sqlite',
    'logs/run.log': '*.log', 'cfg/Accounts.json': 'accounts.json', 'certs/site.pem': '*.pem', 'id.key': '*.key',
  };
  for (const [file, glob] of Object.entries(cases)) assert.equal(forbiddenName(file), `forbidden name ${glob}`, file);
  for (const file of ['README.md', 'lib/env.mjs', 'docs/catalog.md', 'src/keyboard.js', 'my-accounts.json.md', 'login.mjs', 'dbutil.js', '']) {
    assert.equal(forbiddenName(file), null, file);
  }
});

// H4-10 of the hunt of 2026-12-24: the usual names of a database and of a key store were not on the list, whose class they are
test('v0.13.2: a database under its other names, its write-ahead files and a key store are forbidden and hard; the Android debug key is not', () => {
  const cases = {
    'db.sqlite3': '*.sqlite', 'data/app.sqlite-wal': '*.sqlite', 'app.sqlite3-journal': '*.sqlite', 'data/app.db3': '*.db', 'app.db-wal': '*.db', 'app.db-shm': '*.db',
    'certs/site.p12': '*.p12', 'certs/site.PFX': '*.pfx', 'app/release.jks': '*.jks', 'app/release.keystore': '*.keystore', 'team.kdbx': '*.kdbx',
  };
  for (const [file, glob] of Object.entries(cases)) assert.deepEqual([forbiddenName(file), nameIsSoft(file)], [`forbidden name ${glob}`, false], file);
  // every Android project has the same one, its password is public, and the usual template commits it
  for (const file of ['android/app/debug.keystore', 'src/keystore.js', 'docs/p12.md', 'src/db-journal.mjs', 'lib/sqlite3.js']) assert.equal(forbiddenName(file), null, file);
});

test('v0.13.4: the keys ssh makes, a .netrc and Terraform\'s state are forbidden and hard, an environment file under its other spelling is forbidden and soft; their templates, public keys and code are not', () => {
  // projects keep docker/dev.env in git on purpose: push.allow_names may let it go, its lines are scanned all the same
  for (const file of ['prod.env', 'docker/App.ENV', 'env/examples.env']) assert.deepEqual([forbiddenName(file), nameIsSoft(file)], ['forbidden name *.env', true], file);
  const cases = {
    id_rsa: 'id_rsa*', '.ssh/id_ed25519': 'id_rsa*', 'deploy/id_rsa_deploy': 'id_rsa*', 'keys/id_ecdsa.bak': 'id_rsa*',
    '.netrc': '.netrc', 'home/_netrc': '.netrc', 'terraform.tfstate': '*.tfstate', 'infra/terraform.tfstate.backup': '*.tfstate', 'x.tfstate.1700000000.backup': '*.tfstate',
  };
  for (const [file, glob] of Object.entries(cases)) assert.deepEqual([forbiddenName(file), nameIsSoft(file)], [`forbidden name ${glob}`, false], file);
  for (const file of ['example.env', 'docker/app.example.env', 'app-sample.env', 'x.template.env', 'id_rsa.pub', '.ssh/id_ed25519.pub', 'src/id_rsa_loader.py', 'src/id_rsa.js', 'docs/netrc.md', 'main.tf', 'src/tfstate.js', 'src/env.js']) assert.equal(forbiddenName(file), null, file);
});

test('v0.13.7: Terraform code named for the state it sets up is no state (its lines are still scanned); a state under any other ending is one', () => {
  for (const file of ['infra/s3.tfstate.tf', 'S3.TFSTATE.TF', 'backend.tfstate.dev.tf']) assert.equal(forbiddenName(file), null, file);
  for (const file of ['s3.tfstate', 's3.tfstate.tf.bak', 's3.tf.tfstate', 's3.tfstate.json']) assert.deepEqual([forbiddenName(file), nameIsSoft(file)], ['forbidden name *.tfstate', false], file);
});

test('#20: the committed .env templates are no forbidden names (their lines are still scanned); every other .env* name is', () => {
  for (const file of ['.env.example', 'app/.env.sample', '.env.template', 'cfg/.env.dist', '.ENV.Example']) assert.equal(forbiddenName(file), null, file);
  for (const file of ['.env', '.env.local', '.env.production', '.env.example.local', '.env.local.example', '.env.examples', '.env.example.bak', '.env-example', '.envrc']) {
    assert.equal(forbiddenName(file), 'forbidden name .env*', file);
  }
});

// #43: push.allow_names may relax only the names that are evidence, never a name that is a secret by itself
test('#43: *.log is a soft forbidden name; a name that also matches a hard entry is hard', () => {
  for (const file of ['logs/run.log', 'evidence/m1.SQL.LOG', 'a.sql.log']) assert.equal(nameIsSoft(file), true, file);
  for (const file of ['.env', '.env.log', 'x/bot.session', 'data/app.db', 'a.sqlite', 'cfg/accounts.json', 'certs/site.pem', 'id.key', 'README.md', 'lib/log.mjs', '']) {
    assert.equal(nameIsSoft(file), false, file);
  }
  // the class leaves the finding as it was: .env.log is still refused as .env*
  assert.equal(forbiddenName('.env.log'), 'forbidden name .env*');
});

// #44: the shared credential rule matched code. In a code file a credential needs a quoted literal or a long
// high-entropy bare word; anywhere else a bare value stays a finding. Every line is joined at run time (this file is
// scanned by the test above), and every value is made up: hashes of fixed text, never a real or real-looking secret.
const kv = (key, value, sep = ' = ') => [key, value].join(sep);
const WORD = createHash('sha256').update('push-guard fixture word').digest('base64').replace(/=+$/, '');
const HEX = createHash('sha256').update('push-guard fixture hex').digest('hex');
const SHARED = SECRET_RULES.find(([rule]) => rule === CREDENTIAL_RULE)[1];

test('#44: in a code file a constant, a destructured default, a call or the next NAME= after an empty assignment is no credential, though the shared rule matches each', () => {
  const lines = [
    kv('password', 'PASSWORD', ': '),
    `const { ${kv('token', 'ADMIN_TOKEN')} } = {};`,
    `run('${kv('API_TOKEN', ' NODE_ENV', '=')}=test node x.js');`,
    kv('password', 'getpass()'),
    kv('token', 'ADMIN_TOKEN_V2_STAGING_2024;'),
    kv('token', 'authTokenV2FromServer;'),
    kv('secret', 'SessionSecretForUser2024'),
    // a long word, but not a high-entropy one
    kv('token', 'aaaa1111bbbb2222cccc3333'),
  ];
  for (const line of lines) {
    assert.ok(SHARED.test(line), `the shared rule matches ${line}`);
    assert.equal(codeCredential(line), false, line);
  }
});

test('#44: in a code file a quoted literal or a long high-entropy bare word stays a credential, also after an empty assignment on the same line', () => {
  const lines = [
    kv('const password', `'${'k9'.repeat(5)}'`),
    kv('token', `"${HEX.slice(0, 12)}"`, ': '),
    kv('secret', `\`${'m4'.repeat(4)}\``),
    kv('api_key', WORD, '='),
    `// ${kv('token', WORD.slice(0, 24))}`,
    kv('secret', `${HEX.slice(0, 20)};`),
    `${kv('TOKEN', '', '=')} ${kv('API_KEY', WORD, '=')}`,
    // a short made-up prefix before hex digits: snake-shaped, but no name (a word of a name is shorter than 20)
    `// ${kv('token', `acme_v1_${HEX.slice(0, 40)}`)}`,
    kv('TOKEN', `ACME_${HEX.slice(0, 40).toUpperCase()}`),
  ];
  for (const line of lines) {
    assert.ok(SHARED.test(line), `the shared rule matches ${line}`);
    assert.equal(codeCredential(line), true, line);
  }
  // the fixtures' own words are as high-entropy as the rule asks
  assert.ok(entropy(WORD.slice(0, 24)) >= ENTROPY_MIN && entropy(HEX.slice(0, 20)) >= ENTROPY_MIN_HEX);
  assert.equal(entropy('aaaa'), 0);
});

// M1 (a) of the read of 0.11.14: the word of a bare value ends at the first character outside a token's alphabet, so
// a long high-entropy token followed by a \n escape, a backtick, &&, | or . is still one
const TOK = createHash('sha256').update('push-guard fixture token').digest('base64url').slice(0, 24);
test('#44, M1: in a code file a long high-entropy word stays a credential whatever character ends it', () => {
  const assign = kv('API_TOKEN', TOK, '=');
  assert.equal(codeCredential(kv('token', TOK)), true, 'the token on its own');
  const lines = [
    `cmd = "x"; s = 'a'+ "${assign}\\nNEXT=1"`,
    `run(\`${assign}\`)`,
    `run("${assign}&&node x.js")`,
    `run("${assign}|sh")`,
    `x = "${assign}.trim"`,
  ];
  for (const line of lines) {
    assert.ok(SHARED.test(line), `the shared rule matches ${line}`);
    assert.equal(codeCredential(line), true, line);
  }
  // a long word right before ( is the name of a call when it is shaped like one, as before
  // N2 of the re-review of ee5ae0e: with any number of acronyms
  const names = ['issueOAuth2TokenForUserId(req);', 'createHTTPClientWithRetries(cfg);', 'getJWTFromHTTPHeader(req);', 'fetchOAuthTokenFromAPI(code);', 'loadAPIKeyFromAWSSecrets();', 'parseJSONWebTokenFromURL(location.href);', 'GenerateJWTFromHTTPRequest(r)', 'CreateJWTForOAuthClient(client);', 'buildJWTWithRSASignature(claims);'];
  for (const call of names.map((n) => kv('token', n))) {
    assert.ok(SHARED.test(call), call);
    assert.equal(codeCredential(call), false, call);
  }
});

// M-B of the review of ed971e9, the controller's ruling: every run of a token's alphabet in the value is read, not
// only the first, so a token behind a prefix and a dot or a colon is one; a token right before ( is no call's name
const b62 = (seed, n) => [...createHash('sha512').update(seed).digest()].slice(0, n).map((b) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'[b % 62]).join('');
test('#44, M-B: in a code file a token after a prefix and a dot or a colon, or right before a (, is a credential', () => {
  const sendgrid = ['SG', b62('sg1', 22), b62('sg2', 43)].join('.');
  const lines = [
    `# ${kv('SENDGRID_API_KEY', sendgrid, '=')}`,
    `run("${kv('SENDGRID_API_KEY', sendgrid, '=')} node x.js");`,
    `# ${kv('MAPBOX_TOKEN', ['sk', `eyJ1Ijoi${b62('mb1', 40)}`, b62('mb2', 22)].join('.'), '=')}`,
    `# ${kv('API_TOKEN', `api:${b62('ap', 32)}`, '=')}`,
    `# ${kv('API_TOKEN', `${TOK}(staging)`, '=')}`,
  ];
  for (const line of lines) {
    assert.ok(SHARED.test(line), `the shared rule matches ${line}`);
    // (v0.13.4: SendGrid's have a rule of their own too)
    assert.equal(SECRET_RULES.filter(([rule, re]) => rule !== 'sendgrid key' && re.test(line)).length, 1, `only the credential rule matches ${line}`);
    assert.equal(codeCredential(line), true, line);
  }
  // N3 of the re-review of ee5ae0e: a run with a / and letters of one case is a path or a URL's tail
  const paths = [
    `# ${kv('API_TOKEN', 'https://vault.internal/v1/secret/data/api-token', '=')}`,
    `# ${kv('API_KEY', '/home/app/.config/service/api-key-v2.txt', '=')}`,
    `# ${kv('DB_PASSWORD', 'secretKeyRef:postgres-credentials-v2/password', '=')}`,
  ];
  for (const line of paths) {
    assert.ok(SHARED.test(line), `the shared rule matches ${line}`);
    assert.equal(codeCredential(line), false, line);
  }
});

// The read of 0.11.14 measured random tokens after a credential key in a code file that were no finding: 59 of 2000
// 20-digit hex, 8 of 24-digit hex, 96 of 20-character base62, 89 UUIDs, 1 of 32-digit hex (the hex entropy floor on
// short words, the entropy floor on a UUID's dashes, a digit asked of a base62 word, the camel name shape). Tokens of a
// deterministic generator (mulberry32), joined at run time: a random hex, base62 or UUID token of 20 characters or more
// that the shared rule matches is a finding, every one. The shared rule itself (lib/secrets.mjs, the same in every file
// and in the old guard) reads a word of letters only that starts in lowercase and has a capital after a lowercase
// letter as a camelCase identifier, so such a token is no finding anywhere; only those are left out.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
test('#44: in a code file a random hex, base62 or UUID token of 20 characters or more after a credential key is a finding, every one of 300 per kind', () => {
  const rnd = mulberry32(0x01114);
  const HEXA = '0123456789abcdef';
  const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const draw = (alphabet, n) => Array.from({ length: n }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join('');
  const uuid = () => {
    const h = draw(HEXA, 32);
    return [h.slice(0, 8), h.slice(8, 12), `4${h.slice(13, 16)}`, `${'89ab'[Math.floor(rnd() * 4)]}${h.slice(17, 20)}`, h.slice(20)].join('-');
  };
  const kinds = {
    'hex 20': () => draw(HEXA, 20), 'hex 24': () => draw(HEXA, 24), 'hex 32': () => draw(HEXA, 32), 'hex 40': () => draw(HEXA, 40),
    'HEX 20': () => draw(HEXA, 20).toUpperCase(), 'base62 20': () => draw(B62, 20), 'base62 24': () => draw(B62, 24),
    'base62 32': () => draw(B62, 32), uuid, UUID: () => uuid().toUpperCase(),
  };
  const missed = {};
  const identifiers = [];
  for (const [kind, make] of Object.entries(kinds)) {
    const words = Array.from({ length: 300 }, make);
    const shared = words.filter((w) => SHARED.test(kv('token', w)));
    identifiers.push(...words.filter((w) => !shared.includes(w)));
    const out = shared.filter((w) => !codeCredential(kv('token', w)));
    if (out.length) missed[kind] = out;
  }
  assert.deepEqual(missed, {});
  for (const w of identifiers) assert.match(w, /^[a-z][A-Za-z]*[a-z][A-Z][A-Za-z]*$/, `only a camelCase-shaped word of letters is left to the shared rule: ${w}`);
});

// M1 (b) of the read of 0.11.14: a value that is code may still carry a quoted literal later in its expression, a
// secret default being a common way one gets committed
test('#44, M1: in a code file a call or an expression with a quoted literal default or argument is a credential; a call that names what it looks up is not', () => {
  const lit = `S3cret-${'x9'.repeat(3)}`;
  const found = [
    kv('DB_PASSWORD', `os.getenv("DB_PASSWORD", "${lit}")`),
    kv('API_TOKEN', `os.environ.get("API_TOKEN") or "${lit}"`),
    kv('DB_PASSWORD', `ENV.fetch('DB_PASSWORD', '${lit}')`),
    `const ${kv('API_KEY', `readEnv('API_KEY') || '${lit}';`)}`,
    `const ${kv('API_KEY', `readEnv('API_KEY') ?? \`${lit}\`;`)}`,
    `$${kv('password', `getenv('DB_PASSWORD') ?: '${lit}';`)}`,
    kv('secret', `base64.b64decode("${lit}")`),
    // M-A of the review of ed971e9: a literal is judged by its shape wherever it stands in the expression, after a
    // keyword argument, in a conditional, a block or an object as much as after , or (
    kv('DB_PASSWORD', `config("DB_PASSWORD", default="${lit}")`),
    kv('DB_PASSWORD', `os.getenv("DB_PASSWORD", default="${lit}")`),
    kv('DB_PASSWORD', `env.str("DB_PASSWORD", default="${lit}")`),
    kv('API_TOKEN', `os.environ.get("API_TOKEN") if USE_ENV else "${lit}"`),
    kv('DB_PASSWORD', `ENV.fetch("DB_PASSWORD") { "${lit}" }`),
    `const ${kv('DB_PASSWORD', `readEnv("DB_PASSWORD", { fallback: "${lit}" });`)}`,
    // N1 of the re-review of ee5ae0e: letters only, but no key: a random mix of cases
    kv('DB_PASSWORD', `os.getenv("DB_PASSWORD", "${['xKqPzRt', 'WmNvBcDfG'].join('')}")`),
    kv('API_TOKEN', `os.environ.get("API_TOKEN") or "${['qWeRtY', 'uIoP'].join('')}"`),
  ];
  for (const line of found) {
    assert.ok(SHARED.test(line), `the shared rule matches ${line}`);
    assert.equal(codeCredential(line), true, line);
  }
  const code = [
    kv('password', 'getpass()'),
    kv('DB_PASSWORD', 'os.getenv("DB_PASSWORD")'),
    kv('password', `request.POST.get('password', '')`),
    kv('token', 'request.headers.get("x-api-key")'),
    kv('password', 'pathlib.Path("/run/secrets/db_password").read_text()'),
    kv('token', 'requests.post("https://auth.example.com/oauth2/token").json()'),
    kv('token', 'hashlib.sha256(raw).hexdigest()'),
    // a literal after the statement ends is not the value's
    `${kv('token', 'getToken();')} log(x, "${lit}")`,
    // M-A: a literal that names what the code looks up, wherever it stands; a letter-only default such as postgres is
    // a name too (the controller's accepted cost)
    kv('token', 'getattr(settings, "GITHUB_TOKEN", None)'),
    `const ${kv('token', '_.get(config, "auth.token");')}`,
    kv('TOKEN', 'os.path.join(BASE_DIR, "token.json")'),
    kv('token', 'cookies.get(req, "session_token");'),
    kv('token', 'localStorage.getItem("token") || "anonymous";'),
    kv('secret', 'fs.readFileSync(path.join(__dirname, "keys", "jwt-secret.pem"), "utf8");'),
    kv('DB_PASSWORD', 'os.getenv("DB_PASSWORD", "postgres")'),
    // N1: a key's parts are each of one case, one capitalized word or camel case
    kv('token', 'headers.get("Authorization", "Bearer")'),
    kv('token', 'config.get("authToken", "ServiceAccount.accessToken")'),
  ];
  for (const line of code) {
    assert.ok(SHARED.test(line), `the shared rule matches ${line}`);
    assert.equal(codeCredential(line), false, line);
  }
});

// N1 of the re-review of ee5ae0e: a random default of a lookup, by its length and alphabet, is missed at most as often
// as the reviewer measured after the fix (of 20000 each, its exp-defaults): a letters-only one only when it reads as a
// key by chance (one case, one capitalized word, camel case)
test('#44, N1: in a code file a random literal default of a lookup is a finding, missed no more often than measured', () => {
  const rnd = mulberry32(0x11140);
  const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const alphabets = { base62: B62, 'password chars': `${B62}!@#$%^&*` };
  const forms = {
    getenv: (l) => kv('DB_PASSWORD', `os.getenv("DB_PASSWORD", "${l}")`),
    or: (l) => kv('API_TOKEN', `os.environ.get("API_TOKEN") or "${l}"`),
  };
  // the reviewer's post-fix misses per 20000: [getenv, or] by alphabet and length
  const bound = {
    base62: { 8: [737, 728], 12: [166, 165], 16: [37, 49], 24: [4, 1] },
    'password chars': { 8: [401, 439], 12: [66, 57], 16: [14, 10], 24: [0, 0] },
  };
  const over = [];
  for (const [alpha, chars] of Object.entries(alphabets)) {
    for (const n of [8, 12, 16, 24]) {
      Object.values(forms).forEach((form, f) => {
        let missed = 0;
        for (let i = 0; i < 20000; i++) {
          const l = Array.from({ length: n }, () => chars[Math.floor(rnd() * chars.length)]).join('');
          if (!codeCredential(form(l))) missed += 1;
        }
        if (missed > bound[alpha][n][f]) over.push(`${Object.keys(forms)[f]} ${alpha} ${n}: ${missed} > ${bound[alpha][n][f]}`);
      });
    }
  }
  assert.deepEqual(over, []);
});

// J4-1 of the hunt of 2026-12-24: a value that is a name or a property path did not match the shared rule at all, so the
// literal after || or ?? was never judged: a password written as the default of an environment variable was pushed.
test('v0.13.2: in a code file a literal fallback of a name or a property path is a credential; a word the code looks up is not', () => {
  const lit = `Made${'up4'.repeat(3)}x`;
  const found = [
    `const ${kv('password', `process.env.DB_PASSWORD || "${lit}";`)}`,
    `const ${kv('DB_PASSWORD', `process.env.DB_PASSWORD ?? '${lit}';`)}`,
    kv('DB_PASSWORD', `env.PW ?? "${lit}"`),
    kv('password', `process.env.PW||\`${lit}\`,`, ': '),
    kv('password', `process.env.PW ? process.env.PW : "${lit}",`, ': '),
    `const ${kv('password', `PW || "${lit}";`)}`,
    `const ${kv('password', `opts.pw || PW || "${lit}";`)}`,
    kv('password', `settings.pw or "${lit}"`),
    kv('password', `settings.pw if settings.pw else "${lit}"`),
    // a mail server's pass, and the end of DB_PASS
    `auth: { user, ${kv('pass', `process.env.SMTP_PASS || "${lit}"`, ': ')} }`,
    kv('DB_PASS', `env.PW || "${lit}"`),
    // letters only, but no key: a random mix of cases
    kv('token', `env.TOKEN || "${['xKqPzRt', 'WmNvBcDfG'].join('')}"`),
  ];
  for (const line of found) {
    assert.ok(SHARED.test(line), `the shared rule matches ${line}`);
    assert.equal(codeCredential(line), true, line);
  }
  const code = [
    kv('host', 'process.env.DB_HOST || "localhost"', ': '),
    kv('token', 'this.authToken || "none";'),
    kv('token', 'this.authToken || "anonymous";'),
    kv('DB_PASSWORD', 'process.env.DB_PASSWORD || "postgres";'),
    kv('token', 'opts.auth ? opts.auth : "access_token_v2"', ': '),
    // another property of the same object, an arrow function's body, a comparison
    `{ ${kv('token', 'authToken', ': ')}, name: "${lit}" }`,
    `list.map((token) => names[token] || "${lit}")`,
    `if (token === other || "${lit}")`,
  ];
  for (const line of code) assert.equal(SHARED.test(line) && codeCredential(line), false, line);
});

test('v0.13.2: in prose a quoted line of code counts by the literal its fallback holds', () => {
  const lit = `Made${'up4'.repeat(3)}x`;
  assert.equal(proseCredential(`\`${kv('password', `process.env.PW || "${lit}"`)}\` is what the file holds`), true);
  assert.equal(proseCredential(`\`${kv('token', 'this.authToken || "anonymous"')}\` stays`), false);
  // a bare value before the fallback is a value as before
  assert.equal(proseCredential(`${kv('TOKEN', `${lit} || "https://host.example/a1"`, '=')}`), true);
});

// J4-2 of the hunt of 2026-12-24. A camelCase key names much that is no credential (a message, a route, a storage key), so
// its literal is judged by its shape in every kind of file, as the literal of a lookup is.
test('v0.13.2: the literal of a camelCase key counts by its shape in code, data and prose', () => {
  const v = `Made${'up4'.repeat(3)}x`;
  const found = [
    kv('const accessToken', `"${v}";`), kv('clientSecret', `"${v}",`, ': '), kv('dbPassword', `'${v}'`, ': '), kv('openaiApiKey', `"${WORD.slice(0, 24)}"`, ': '),
    kv('dbPassword', "'blue-house-77'", ': '), kv('authToken', "'user-auth-token-456'", ': '),
    // the passwords people choose: a word and a year, a snake-case one
    kv('dbPassword', "'Summer2024'", ': '), kv('adminPassword', '"admin123"', ': '), kv('dbPassword', "'summer_2024'", ': '), kv('const accessToken', `process.env.ACCESS_TOKEN || "${v}";`),
    // a key after one whose literal is no value, and a literal joined to it
    `{ ${kv('storeToken', "'access_token_v2'", ': ')}, ${kv('password', `'${v}'`, ': ')} }`,
    kv('accessToken', `'access_token_v2' + "${v}"`),
  ];
  for (const line of found) for (const judge of [codeCredential, plainCredential, proseCredential]) assert.equal(judge(line), true, `${judge.name}: ${line}`);
  const none = [
    kv('accessToken', "'access_token_v2'", ': '), `{ ${kv('storeToken', "'token_v2'", ': ')}, id: "${v}" }`,
    kv('resetPassword', "'/api/v2/password/reset'", ': '),
  ];
  for (const line of none) for (const judge of [codeCredential, plainCredential, proseCredential]) assert.equal(judge(line), false, `${judge.name}: ${line}`);
  // a bare value of such a key in a data file, and code in a code file
  assert.equal(plainCredential(kv('dbPassword', v, ': ')), true);
  assert.equal(codeCredential(kv('accessToken', 'oauth2.getToken();')), false);
  // any other key keeps the shared rule whole in a file that is neither code nor prose
  assert.equal(plainCredential(kv('db_password', "'access_token_v2'", ': ')), true);
});

// J4-8 of the hunt of 2026-12-24: the push of eight of nine phases in a row was refused, most of them for a value a test
// makes up. In a test file a quoted literal of plain words is none when one of them says so.
test('v0.13.2: in a test file a literal whose words say it is made up is no credential; any other literal is, and so is each of them elsewhere', () => {
  const made = [
    kv('token', "'tok-modelA'", ': '), kv('token', "'wrong-token'", ': '), kv('secret', "'SYNTH-SECRET'", ': '), kv('password', "'synthetic-pass'", ': '),
    kv('password', "'invented-password'", ': '), kv('secret', "'MARKER'", ': '), kv('const secret', "'Invented goal one';"), kv('apiKey', "'test-captcha-key-0000'", ': '),
    kv('const TOKEN', "'bad-token';"), kv('api_key', '`fake_key_1`', ': '),
    `hub.push({ id: '96', ${kv('token', "'tok-modelF'", ': ')}, name: 'Model-F1' });`,
    `const ${kv('token', "opts.token || 'tok-b1';")}`,
  ];
  for (const line of made) {
    assert.equal(codeCredential(line, { test: true }), false, line);
    assert.equal(codeCredential(line), true, `in the program: ${line}`);
  }
  assert.equal(plainCredential(kv('"token"', '"tok-modelA"', ': '), { test: true }), false);
  assert.equal(plainCredential(kv('"token"', '"tok-modelA"', ': ')), true);
  const real = [
    kv('password', `'S3cret-${'x9'.repeat(2)}'`, ': '), kv('token', `'${HEX.slice(0, 32)}'`, ': '), kv('token', `'test-${WORD.slice(0, 24)}'`, ': '),
    // a passphrase, also with a word of the list in it; a password chosen for a test account; one word and a number
    kv('password', "'blue-house-garden'", ': '), kv('password', "'wrong-horse-battery-staple'", ': '), kv('password', "'test-account-pass'", ': '), kv('password', "'test1234'", ': '),
    kv('secret', "'my-test-secret'", ': '), kv('token', "'three-plain-words'", ': '), kv('token', "'user-auth-token-456'", ': '), kv('token', "'tok-xKqPzRtWmN'", ': '), kv('token', "'tok-qwzxkvjpqrtwmnv'", ': '),
    // a made-up value never hides what is joined to it, or a later key
    kv('token', `'wrong-token' + '${'m4'.repeat(4)}'`, ': '), `{ ${kv('token', "'wrong-token'", ': ')}, ${kv('password', `'${'k9'.repeat(5)}'`, ': ')} }`,
    // bare: judged as in any code file
    kv('token', WORD.slice(0, 24)),
  ];
  for (const line of real) assert.equal(codeCredential(line, { test: true }), true, line);
});

test('v0.13.2: the name of an encoding or a cipher in an expression is no credential', () => {
  for (const name of ['base64url', 'utf16le', 'aes-256-gcm', 'SHA-256']) {
    assert.equal(codeCredential(`const ${kv('secret', `make(32).toString('${name}');`)}`), false, name);
  }
  assert.equal(codeCredential(`const ${kv('secret', "create('base64url9x');")}`), true);
});

test('v0.13.2: in prose a call of quoted code and a file name are no credential; a word in brackets, a value in a call and hyphened words are', () => {
  const none = [
    kv('`secret', 'lib.fn(32)`'), kv('Token', "`randomBytes(32).toString('base64url')`"), kv('`m.token', "crypto.randomBytes(24).toString('hex')`, then renamed"),
    kv('`const password', "document.getElementById('login-password').value`"),
    kv('secret', 'backend/test/admin-login.test.js', ': '), kv('the token', '`frontend/admin-page.html:898-907`', ': '), kv('pass', '`run-stats.cjs`'),
    kv('password', '46-UAT.md', ': '),
  ];
  for (const line of none) {
    assert.ok(SHARED.test(line), `the shared rule matches ${line}`);
    assert.equal(proseCredential(line), false, line);
  }
  const found = [
    kv('password', 'Summer(2024)'), kv('password', 'hunter(2024)'), kv('password', 'summer.house(2024)', ': '), kv('secret', `lib.fn(${WORD.slice(0, 24)})`), kv('secret', `lib.fn(32, "${'m4'.repeat(4)}")`),
    kv('secret', 'lib.fn(x9k2m4)'), kv('token', `${WORD.slice(0, 24)}.md`, ': '), kv('password', 'x9k2/m4q7.txt', ': '), kv('token', 'rotate-monthly', ': '), kv('SECRET', 'backend/a.js', '='),
  ];
  for (const line of found) assert.equal(proseCredential(line), true, line);
});

test('#44: code files by their extension, any case; env, ini, yaml, properties, shell, json, markdown and extensionless files are not', () => {
  for (const file of ['src/a.mjs', 'A.JS', 'b.ts', 'c.tsx', 'd.py', 'e.go', 'f.rb', 'g.java', 'h.cs', 'i.php', 'j.rs', 'k.kt']) assert.equal(isCodeFile(file), true, file);
  for (const file of ['.env', 'app/.env.local', 'cfg/app.ini', 'k8s/app.yaml', 'x.yml', 'db.properties', 'run.sh', 'a.json', 'README.md', 'Dockerfile', '.dbrc', '.js', 'notes.txt', '']) {
    assert.equal(isCodeFile(file), false, file);
  }
});

test('maskOutput masks a whole private key block, not only its first line, and a block cut off at the end', () => {
  // built at run time: no key header literal in this file
  const begin = `-----BEGIN ${'RSA PRIVATE'} KEY-----`;
  const end = `-----END ${'RSA PRIVATE'} KEY-----`;
  const body = ['MIIEowIBAAKCAQEA1b2c3d4e5f6', 'g7h8i9j0k1l2m3n4o5p6q7r8s9t0'];
  assert.equal(maskOutput(['before', begin, ...body, end, 'after'].join('\n')), ['before', '[secret]', 'after'].join('\n'));
  assert.equal(maskOutput(['before', begin, ...body].join('\n')), ['before', '[secret]'].join('\n'));
  for (const line of body) assert.ok(!maskOutput([begin, ...body].join('\n')).includes(line));
});

test('v0.13.5: keyBlocks: a private key reads the same whatever a file puts around its lines; a list of names, a placeholder or a certificate is none; PGP\'s header counts and is masked', () => {
  const [begin, end] = ['BEGIN', 'END'].map((x) => `-----${x} ${'RSA PRIVATE'} KEY-----`);
  const body = [64, 64, 64, 20].map((n, i) => createHash('sha512').update(String(i)).digest('base64').replace(/=+$/, '').slice(0, n));
  const text = [begin, ...body, end];
  const [{ key }] = keyBlocks(text.join('\n'));
  assert.equal(key, [begin, ...body].join('\n'));
  const dressed = {
    crlf: text.join('\r\n'),
    'cut off': [begin, ...body].join('\n'),
    yaml: ['key: |', ...text.map((l) => `  ${l}`), 'port: 1'].join('\n'),
    strings: text.map((l) => `  "${l}\\n" +`).join('\n'),
    bytes: text.map((l) => `  b'${l}\\n'`).join('\n'),
    list: text.map((l) => `  "${l}",`).join('\n'),
    comment: text.map((l) => `// ${l}`).join('\n'),
    numbered: text.slice(0, 4).concat(end).map((l, i) => `${i + 1}: ${l}`).join('\n'),
    'utf-16': Buffer.from(`\ufeff${text.join('\r\n')}`, 'utf16le').toString('utf8'),
  };
  // (numbered lines count by their long runs, and stand in the key as they are)
  for (const [what, t] of Object.entries(dressed)) assert.deepEqual(keyBlocks(t).map((b) => b.key), [what === 'numbered' ? [begin, ...body.slice(0, 3).map((l, i) => `${i + 2}: ${l}`)].join('\n') : key], what);
  // what names the form of a key is no line of it; the line of the header is counted from 1
  const [form] = keyBlocks(['x', begin, 'Proc-Type: 4,ENCRYPTED', 'DEK-Info: AES-128-CBC,00', '', ...body, end].join('\n'));
  assert.deepEqual([form.head, [...form.body.keys()], form.key], [2, [6, 7, 8, 9], key]);
  // every key of OpenSSH's form begins with the same line: what cannot be read after it still tells two keys apart
  const cutShort = (x) => keyBlocks([begin, body[0], `${x} not one word`, 'the text goes on'].join('\n')).map((b) => b.key);
  assert.equal(cutShort('one').length, 1);
  assert.notDeepEqual(cutShort('one'), cutShort('two'));
  const none = {
    header: `A key starts with ${begin} on its own line.\n\ncontinue\n`,
    placeholder: [begin, '<your key>', end].join('\n'),
    dots: [begin, 'MIIEowIBAAKCAQEA...', '...', end].join('\n'),
    names: [`  '${begin}',`, "  'something',", "  'aNameThatIsLongerThanFortyCharactersInAll12',", "  'other3',", '];'].join('\n'),
    prose: [begin, 'and later in the text', `src/${'a/b/c/'.repeat(12)}file`, end].join('\n'),
    certificate: text.join('\n').replace(/RSA PRIVATE KEY/g, 'CERTIFICATE'),
    'one line': `KEY="${text.join('\\n')}"\n${body[0]}\n`,
  };
  for (const [what, t] of Object.entries(none)) assert.deepEqual(keyBlocks(t), [], what);
  const pgp = text.join('\n').replace(/RSA PRIVATE KEY/g, 'PGP PRIVATE KEY BLOCK');
  assert.equal(keyBlocks(pgp).length, 1);
  assert.equal(maskOutput(`a\n${pgp}\nb`), 'a\n[secret]\nb');
  // a long line costs no time
  const started = Date.now();
  keyBlocks([begin, ' '.repeat(200000) + 'x y', 'A'.repeat(200000) + ' -', `${'/'.repeat(200000)} z`, end].join('\n'));
  assert.ok(Date.now() - started < 2000, `${Date.now() - started} ms`);
});

// 0.11.16: a template literal that code is put into is built at run time. Its own text, what is left when every ${…}
// is taken out, decides; the names inside the ${…} are code. Each line is joined at run time, as above.
test('0.11.16: in a code file a template literal built from code is no credential when its own text names nothing secret', () => {
  const lines = [
    `call(m, p, body, { ${kv('token', '`${SERVICE_TOKEN}x`', ': ')} })`,
    `{ id: 1, ${kv('token', '`tok-m${i}`', ': ')}, platforms: [] }`,
    kv('const API_KEY', ['`${BASE_URL}?tok', 'en=${API_TOKEN}`'].join('')),
    kv('authorization_token', '`Bearer ${sessionToken}`', ': '),
    // a later template is read the same way: its own text is a word the code looks up
    `{ ${kv('token', 'SERVICE_TOKEN', ': ')}, name: \`\${base}-suffix\` }`,
  ];
  for (const line of lines) {
    assert.ok(SHARED.test(line), `the shared rule matches ${line}`);
    assert.equal(codeCredential(line), false, line);
  }
});

test('0.11.16: a built template stays a credential when its own text is one, when it cannot be read, and when a literal follows it', () => {
  const lines = [
    // its own text is a value: a letter and a digit, no name
    kv('password', `\`\${prefix}${['S3cr3t', 'Passw0rd'].join('')}\``),
    // a long high-entropy word beside the code
    kv('token', `\`${WORD.slice(0, 24)}\${suffix}\``, ': '),
    // no ${…} at all: a quoted literal, as before
    kv('secret', `\`${'m4'.repeat(4)}\``),
    // a ${…} that holds a brace or a backtick is not read: the whole stays a quoted literal
    kv('token', '`${pick({ a: 1 })}x`', ': '),
    kv('token', '`${isProd ? `a` : `b`}x`', ': '),
    // a quoted literal inside a ${…} is a fallback value: not read either
    kv('token', "`Bearer ${process.env.API_TOKEN || 'dev-token-12345'}`", ': '),
    kv('const password', '`${env.DB_PASSWORD ?? "k9x2m4q7w3z8p5r1"}`'),
    // its own text is a word with digits at its end, or a URL that carries a user and a password
    kv('password', '`Summer2024${suffix}`', ': '),
    kv('token', '`https://admin:hunter2hunter2@host.example/${path}`', ': '),
    // the template does not close on the line
    kv('token', '`${SERVICE_TOKEN}x', ': '),
    // a computed template, then a literal that is a value
    `{ ${kv('token', '`${A}x`', ': ')}, fallback: '${['k9x2', 'm4q7', 'w3z8', 'p5r1'].join('')}' }`,
  ];
  for (const line of lines) {
    assert.ok(SHARED.test(line), `the shared rule matches ${line}`);
    assert.equal(codeCredential(line), true, line);
  }
});

// 0.11.16: a commit message and a Markdown file are written for people. There a credential key followed by a plain
// word is a sentence; a value is still a value.
test('0.11.16: in prose a credential key followed by a plain word, a name or a path is no credential', () => {
  const lines = [
    kv('This is no secret', 'published in the handbook', ': '),
    kv('(`const password', '…fixture`)'),
    kv('`const password', 'process.platform…`)'),
    kv('Old secret', '`before the rotation`', ': '),
    kv('the token', 'Bearer, then the value', ': '),
    kv('password', 'ADMIN_PASSWORD_FILE', ': '),
    kv('**Token', '**rotated** monthly', ': '),
    kv('the api_key', '/etc/service/key-file', ': '),
    // a value that is only a ${…} of quoted code names no value
    ['open `/page?tok', 'en=${token}` in the browser'].join(''),
    kv('password', '${cfg.password}`', ': '),
    // an empty assignment, then the next NAME= of a command line
    `${kv('SERVICE_TOKEN', '', '= ')}OTHER_SETTING= node server.mjs`,
    // a word of another script, in the quotation marks of its language
    kv('the secret', '«Возьми ключ у владельца»', ': '),
    kv('token', 'значение берётся из настроек', ': '),
  ];
  for (const line of lines) {
    assert.ok(SHARED.test(line), `the shared rule matches ${line}`);
    assert.equal(proseCredential(line), false, line);
  }
});

test('0.11.16: in prose a quoted literal, NAME=value with no space, a value with a digit or a sign, a random word and a masked value stay credentials', () => {
  const lines = [
    kv('password', 'hunter2hunter2', ': '),
    kv('ADMIN_PASSWORD', 'testpassword', '='),
    kv('password', '"correct horse"', ': '),
    kv('password', "'plainword'"),
    kv('secret', 'XkQpZrTwMnVbCdFg', ': '),
    kv('token', 'hunter!@#$', ': '),
    // words joined by hyphens read like a passphrase
    kv('AGENT_SECRET', 'three-plain-words', ': '),
    kv('Token', 'rotate-monthly', ': '),
    // a ${…} with a literal beside it, and a word of another script with a digit
    ['/page?tok', 'en=${prefix}plainletters'].join(''),
    kv('password', '${prefix}hunter2hunter2', ': '),
    kv('password', 'пароль2024', ': '),
    `see https://host.example/cb?${kv('token', 'abcdefgh', '=')}`,
    kv('token', WORD.slice(0, 24), ': '),
    kv('password', '******', ': '),
    // prose first, a value later on the same line
    `${kv('This is no secret', 'published', ': ')}; ${kv('password', 'hunter2hunter2', ': ')}`,
  ];
  for (const line of lines) {
    assert.ok(SHARED.test(line), `the shared rule matches ${line}`);
    assert.equal(proseCredential(line), true, line);
  }
});

test('0.11.16: prose files are Markdown by extension, any case; text, yaml, env and code files are not', () => {
  for (const file of ['README.md', 'docs/A.MD', 'notes/x.markdown', 'site/page.mdx']) assert.equal(isProseFile(file), true, file);
  for (const file of ['notes.txt', 'k8s/app.yaml', '.env', 'Makefile', 'src/a.mjs', '.md', 'md', '']) assert.equal(isProseFile(file), false, file);
});
