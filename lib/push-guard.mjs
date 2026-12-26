import { KEY_FOOTER, KEY_HEADER, MASK, SECRET_RULES, maskSecrets, readWide } from './secrets.mjs';

// What S2 adds to the shared secret rules (spec §6, S2): masking for git and gh output, and the file names never pushed.

// user:password@ inside a URL (git prints remote URLs in its errors)
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;

// a whole private key block, header to footer, or to the end of the text when it is cut off
const KEY_BLOCK = new RegExp(`${KEY_HEADER.source}[\\s\\S]*?(?:${KEY_FOOTER.source}|$)`, 'g');

// git or gh output as it may reach a log, a record, the inbox or a notification: every private key block, every match
// of the shared rules and every URL credential replaced by [secret]; anything else unchanged.
export function maskOutput(text) {
  return maskSecrets(String(text ?? '').replace(KEY_BLOCK, MASK)).replace(URL_USERINFO, `$1${MASK}@`);
}

// v0.13.5: the private keys a text holds over several lines, each from the line after its header to its footer: a key replaced
// under a header that stays is in no added line a rule matches. -> [{ head: the header's line, body: line -> its base64, key:
// header and base64, the same for the same key whatever stands around it (an indent, quotes, CRLF); a line it cannot read is
// in it as it stands, so two keys that begin alike, as all of OpenSSH's do, are never taken for one }]
// Its lines are those that hold base64 and nothing else but the signs a file puts around a line (quotes, commas, \n, a +
// that joins strings, a comment's mark), what names the key's form before them (Proc-Type, DEK-Info, Version) left out, up
// to the first other line; where a footer follows, also every long random run up to it (numbered lines, say). It is a key when
// its longest lines, of 40 characters or more, are half of them at least (a key is wrapped at one width; PGP's checksum line
// does not count), with letters of both cases and a digit: a file that only names the header, in a list of names say, holds
// none.
const KEY_LINE = /^[^A-Za-z0-9+/=]*(?:\/\/+[^A-Za-z0-9+/=]*)?(?:[bruBRU]{1,2}["'`])?(=?[A-Za-z0-9+/]+={0,3})(?:[^A-Za-z0-9+/=]|\s\+)*$/;
const KEY_FIELD = /^[^A-Za-z0-9]*[A-Za-z][A-Za-z0-9-]*:\s/;
const KEY_RUN = /[A-Za-z0-9+/]{40,}={0,3}/g;
const random = (s) => /[a-z]/.test(s) && /[A-Z]/.test(s) && /\d/.test(s);
export function keyBlocks(text) {
  const lines = String(text).split('\n').map((l) => readWide(l).replace(/\0/g, '').replace(/\\[nrt]/g, ' '));
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const at = KEY_HEADER.exec(lines[i]);
    // (a key on one line, in JSON say, is in the header's own line)
    if (!at || KEY_FOOTER.test(lines[i].slice(at.index))) continue;
    let to = i + 1;
    while (to < lines.length && !KEY_HEADER.test(lines[to]) && !KEY_FOOTER.test(lines[to])) to += 1;
    const closed = to < lines.length && KEY_FOOTER.test(lines[to]);
    const body = new Map();
    const key = [at[0]];
    let whole = true;
    for (let n = i + 1; n < to && (whole || closed); n++) {
      const line = whole ? KEY_LINE.exec(lines[n])?.[1] : null;
      if (line) {
        body.set(n + 1, line);
        key.push(line);
      } else if (whole && (!/[A-Za-z0-9]/.test(lines[n]) || (!body.size && KEY_FIELD.test(lines[n])))) continue;
      else {
        whole = false;
        const runs = closed ? (lines[n].match(KEY_RUN) ?? []).filter(random) : [];
        if (runs.length) body.set(n + 1, runs.join(''));
        key.push(lines[n].trim());
      }
    }
    const base64 = [...body.values()];
    const wide = Math.max(0, ...base64.map((l) => l.length));
    const full = base64.filter((l) => l.length === wide).length;
    if (wide >= 40 && 2 * full >= base64.filter((l) => !l.startsWith('=')).length && random(base64.join(''))) out.push({ head: i + 1, body, key: key.join('\n') });
  }
  return out;
}

// File names that are never pushed (spec §6, S2), matched on the base name in any case, each with its class (#43):
// hard, a secret by its name, which the owner may only allow one refusal at a time (turbo-run push-allow); soft,
// evidence a project may keep in git on purpose, which push.allow_names on the remote branch may also let go
// (lib/push.mjs). The content of a soft file is still scanned line by line. When in doubt an entry is hard.
const FORBIDDEN_NAMES = Object.freeze([
  // the project's environment: its secrets live there by convention
  ['.env*', /^\.env/i, 'hard'],
  // v0.13.4: the same under the other spelling (prod.env, docker/app.env)
  ['*.env', /\.env$/i, 'soft'],
  // a login session (a messenger client's, a browser's): a credential in itself
  ['*.session', /\.session$/i, 'hard'],
  // a database: users, password hashes, tokens, in pages the line rules cannot read reliably
  // (v0.13.2: under the other names of one, db.sqlite3 say, and what SQLite writes beside it, which holds its newest pages)
  ['*.db', /\.db3?(?:-(?:wal|shm|journal))?$/i, 'hard'],
  ['*.sqlite', /\.sqlite3?(?:-(?:wal|shm|journal))?$/i, 'hard'],
  // soft: a log is text the line rules read in full, and projects keep run and migration logs as evidence
  ['*.log', /\.log$/i, 'soft'],
  // a credential store
  ['accounts.json', /^accounts\.json$/i, 'hard'],
  // private keys and certificates
  ['*.pem', /\.pem$/i, 'hard'],
  ['*.key', /\.key$/i, 'hard'],
  // v0.13.2: a key store holds the certificate with its key, or every password of a team (debug.keystore is the one every
  // Android project has, its password public: the usual template commits it)
  ['*.p12', /\.p12$/i, 'hard'],
  ['*.pfx', /\.pfx$/i, 'hard'],
  ['*.jks', /\.jks$/i, 'hard'],
  ['*.keystore', /^(?!debug\.keystore$).*\.keystore$/i, 'hard'],
  ['*.kdbx', /\.kdbx$/i, 'hard'],
  // v0.13.4: the keys ssh makes, which have no ending (the public half, .pub, is no secret); the logins of curl, git and ftp;
  // Terraform's state, which holds every password it made in plain text
  ['id_rsa*', /^id_(?:rsa|dsa|ecdsa|ed25519)(?:[_-][\w-]*)?(?:\.(?:bak|old|orig|backup|txt))?$/i, 'hard'],
  ['.netrc', /^[._]netrc$/i, 'hard'],
  // (v0.13.7: s3.tfstate.tf is Terraform's code, which makes the place a state is kept in)
  ['*.tfstate', /\.tfstate(?:\.[\w-]+)*(?<!\.tf)$/i, 'hard'],
]);

// The committed .env templates (#20): exactly these base names, any case. They hold no secrets by convention and are
// pushed like any file: each added line still goes through the secret rules, so a real value in one is refused by its
// line (and a reviewed false alarm there can be allowed with push-allow). Any other .env* name stays forbidden.
// v0.13.4: and the same words before the ending (example.env, app.sample.env).
const ENV_TEMPLATE = /^(?:\.env\.(?:example|sample|template|dist)|(?:.*[._-])?(?:example|sample|template|dist)\.env)$/i;

// "forbidden name <glob>" for a repository path (forward slashes) whose base name is on the list, else null.
export function forbiddenName(file) {
  const base = String(file ?? '').split('/').pop();
  if (ENV_TEMPLATE.test(base)) return null;
  const hit = FORBIDDEN_NAMES.find(([, re]) => re.test(base));
  return hit ? `forbidden name ${hit[0]}` : null;
}

// #43: whether push.allow_names may let a forbidden name go: every entry its base name matches is soft (.env.log is
// hard, as .env*). false for a name that is not forbidden.
export function nameIsSoft(file) {
  if (!forbiddenName(file)) return false;
  const base = String(file ?? '').split('/').pop();
  return FORBIDDEN_NAMES.filter(([, re]) => re.test(base)).every(([, , cls]) => cls === 'soft');
}

// #44: a source file of a programming language, by its extension in any case. There an assignment takes an
// expression, so a bare value after a credential key is mostly code: a constant named in capitals after the key's
// colon, a destructured default whose value is such a constant, a call or a property path (with no quoted literal
// default or argument, codeCredential), or, after an empty
// assignment, the next NAME= of a shell line quoted in the code. Shell scripts, env, ini, yaml, properties, json,
// markdown, extensionless files (.env, Dockerfile) and every other file keep the shared rule, where a bare NAME=value
// or key: value is a value.
const CODE_EXT = new Set([
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'vue', 'svelte',
  'py', 'pyw', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'scala', 'groovy', 'swift', 'dart',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'hxx', 'm', 'mm', 'cs', 'fs', 'vb',
  'php', 'lua', 'pl', 'pm', 'r', 'jl', 'ex', 'exs', 'erl', 'clj', 'cljs', 'hs', 'ml', 'zig', 'nim',
]);
export function isCodeFile(file) {
  const base = String(file ?? '').split('/').pop();
  const dot = base.lastIndexOf('.');
  return dot > 0 && CODE_EXT.has(base.slice(dot + 1).toLowerCase());
}

// #44: in a code file a match of the shared credential rule is a finding only when its value is a quoted literal (",
// ' or `), or holds a long high-entropy bare word: any run of at least 20 characters of a token's alphabet (letters,
// digits, + / _ ~ -, up to two = of padding at the end), not the name of a call right before its (, not mostly a
// repeat of its characters; a word of hex digits of one case (a UUID too) with at least
// ENTROPY_MIN_HEX bits of Shannon entropy per digit, whose alphabet holds at most 4; any other word with a letter, and
// a digit or both cases, not shaped like a name (UPPER_SNAKE or lower_snake words, each word shorter than 20
// characters: a token with a short prefix such as name_v1_<hex> is no name; camelCase or PascalCase words whose
// lowercase runs average three letters or more), and at least ENTROPY_MIN bits per character; or a value that is code
// whose expression carries a quoted literal later on the line that names nothing the code looks up (literalLater).
// Only ever narrower than the shared rule: a line it does not match is no
// finding here either. Each match on the line is read in turn, so a value that is code never hides a later key on the
// same line.
export const CREDENTIAL_RULE = 'credential assignment';

// The controller's ruling on the read of #43: a secret rule whose match is a secret's own exact form (a private key
// block, a cloud, VCS, chat or bot token, an API key, a JWT, a bearer token) is hard, like a file name that is a secret
// by itself: no one-click allow on the push card covers it (turbo-run push-allow at a terminal still does). Only the
// credential assignment, a guess from a key and its value, is soft; so, since v0.13.2, are a URL with a user and a password
// (a guess from the password's shape) and a Google API key, which a web page of Firebase carries openly by design (before,
// it was found only after a key such as apiKey, as a credential assignment). A rule not named here is hard.
const SOFT_LINE_RULES = new Set([CREDENTIAL_RULE, 'url credentials', 'google api key']);
export const lineRuleIsSoft = (rule) => SOFT_LINE_RULES.has(rule);

const CREDENTIAL = SECRET_RULES.find(([rule]) => rule === CREDENTIAL_RULE)[1];
const CREDENTIAL_EACH = new RegExp(CREDENTIAL.source, `${CREDENTIAL.flags.replace('g', '')}g`);
const TOKEN_WORD = /^[A-Za-z0-9+/_~-]{20,}={0,2}$/;
const SNAKE_NAME = /^(?:[A-Z][A-Z0-9]{0,18}(?:_[A-Z0-9]{1,19})+|[a-z][a-z0-9]{0,18}(?:_[a-z0-9]{1,19})+)$/;
const CAMEL_NAME = /^(?:[a-z]{1,19}|[A-Z][a-z]{1,18})(?:[A-Z][a-z]{1,18}|[A-Z]?[0-9]{1,19})+$/;
// The read of 0.11.14 measured random tokens the camel shape took for names (about 3 in 1000 of 20 characters of
// base62): a camel or Pascal name is made of words, so its lowercase letters come in runs of three or more on average,
// where those of a random word of letters and digits average under two.
const wordy = (word) => /[a-z]/.test(word) && word.replace(/[^a-z]/g, '').length >= 3 * word.match(/[a-z]+/g).length;
const nameShaped = (word) => SNAKE_NAME.test(word) || (CAMEL_NAME.test(word) && wordy(word));
// hex digits of one case, in groups joined by - (a UUID); its entropy is read on the digits
const HEX_WORD = /^(?:[0-9a-f]+(?:-[0-9a-f]+)*|[0-9A-F]+(?:-[0-9A-F]+)*)$/;
// The floors are those a random word of 20 characters stays above (measured; the read of 0.11.14 found 3 and 3.5 too
// high for short words: 3 in 100 of 20 hex digits, 1 in 1000 of 20 base62 characters fell under them).
export const ENTROPY_MIN = 3;
export const ENTROPY_MIN_HEX = 2;
// at least half of the characters repeat the one before (aaaa1111bbbb...): a pattern, never a random word
const repeats = (word) => [...word].filter((c, i) => i > 0 && c === word[i - 1]).length * 2 >= word.length;
export function entropy(word) {
  const chars = [...String(word ?? '')];
  const counts = new Map();
  for (const c of chars) counts.set(c, (counts.get(c) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) bits -= (n / chars.length) * Math.log2(n / chars.length);
  return bits;
}
// M1 (a) of the read of 0.11.14: a word ends at the first character outside a token's alphabet (a \n escape, a
// backtick, &&, |, . or a closing ) ] } , ;), never only where a fixed set of closing characters is stripped. M-B of
// the review of ed971e9, the controller's ruling: every such run of the value is read, not only the first, so a token
// behind a prefix and a dot or a colon (SG.<id>.<secret>, sk.<..>.<..>, api:<token>) is one; and a word right before
// ( is a call's name only when it is shaped like one (callName), so <token>(staging) is no call.
const WORD_RUN = /[A-Za-z0-9+/_~-]+={0,2}/g;
const highEntropyWord = (value) => [...value.matchAll(WORD_RUN)].some((m) => tokenWord(m[0], value[m.index + m[0].length]));
// A call's name may hold acronyms (issueOAuth2Token…, getJWTFromHTTPHeader…): camel or Pascal words, runs of capitals
// before a capitalized word, a digit or the end, digits; lowercase runs of three letters on average, as for a name.
// N2 of the re-review of ee5ae0e, the controller's ruling: any number of acronyms. About 11 in 1000 random base62
// words of 20 characters read as one (1 in 2000 as a name), so a token is missed this way only when ( follows it.
const ACRONYM_CAMEL = /^(?:[a-z]+|[A-Z][a-z]+|[A-Z]+(?=[A-Z][a-z]))(?:[A-Z][a-z]+|[A-Z]+(?=[A-Z][a-z]|[0-9]|$)|[A-Z]?[0-9]+)*$/;
const callName = (word) => nameShaped(word) || (ACRONYM_CAMEL.test(word) && wordy(word));
function tokenWord(word, next) {
  if ((next === '(' && callName(word)) || !TOKEN_WORD.test(word) || repeats(word)) return false;
  // N3 of the re-review of ee5ae0e: a run with a / and letters of one case is a path or a URL's tail
  // (internal/v1/secret/data/api-token); a token with a / (base64) has both cases
  if (word.includes('/') && !(/[a-z]/.test(word) && /[A-Z]/.test(word))) return false;
  // a word of hex digits (a UUID too) is judged by its digits alone: never a name, any mix of letters and digits
  if (HEX_WORD.test(word)) return entropy(word.replace(/-/g, '')) >= ENTROPY_MIN_HEX;
  // else a letter, and a digit or both cases (a random word of base62 has no digit 3 times in 100 at 20 characters)
  if (!/[A-Za-z]/.test(word) || !(/\d/.test(word) || (/[a-z]/.test(word) && /[A-Z]/.test(word))) || nameShaped(word)) return false;
  return entropy(word) >= ENTROPY_MIN;
}
// M1 (b) of the read of 0.11.14, M-A of the review of ed971e9: a value that is code may still carry a secret as a
// quoted literal later in its expression on the line (up to a ;): a default or a fallback, positional, a keyword
// argument, in a conditional, a block or an object. Each paired literal is judged by its shape, whatever stands before
// it: one whose first 6 or more characters (up to a space) name what the code looks up is none: a key (letters and
// _ . : / - with no digit, such as DB_PASSWORD, password, x-api-key, token.json; a letter-only default such as postgres
// reads the same), a name, a URL or a path. N1 of the re-review of ee5ae0e: a key of letters is made of parts between
// _ . : / -, each of one case, one capitalized word, or camel case of four capitals at most whose lowercase runs
// average two letters or more (apiKey, userId, ServiceAccount); a random mix of cases (xKqPzRtWmNvBcDfG) is a secret.
// A name is a snake-case one (API_TOKEN_V2) or such a key with digits at its end (sha256, base64); a camel word with
// digits inside reads as a name too often by chance for a literal (TnlnG5U7). Measured on 200000 random defaults of
// a lookup each: base62 of 8, 12, 16 and 24 characters missed 2.9, 0.7, 0.11 and under 0.001 in 100 (the reviewer's
// fix: 3.7, 0.8, 0.2 and 0.01).
const LITERALS = /"([^"]*)"|'([^']*)'|`([^`]*)`/g;
const LOOKUP = /^(?:[a-z][a-z0-9+.-]*:\/\/.*|[/.~].*)$/i;
const KEY_WORD = /^(?:[a-z]+|[A-Z]+|[A-Z][a-z]+)$/;
const KEY_CAMEL = /^(?:[a-z]+|[A-Z][a-z]+)(?:[A-Z][a-z]+)+$/;
const keyPart = (part) => KEY_WORD.test(part) || (KEY_CAMEL.test(part) && part.replace(/[A-Z]/g, '').length >= 2 * part.match(/[a-z]+/g).length && part.match(/[A-Z]/g).length <= 4);
const lookupKey = (lead) => (/^[A-Za-z_.:/-]+$/.test(lead) ? lead.split(/[_.:/-]+/).filter(Boolean).every(keyPart) : LOOKUP.test(lead));
const literalName = (lead) => SNAKE_NAME.test(lead) || (/^[A-Za-z]+[0-9]+$/.test(lead) && keyPart(lead.replace(/[0-9]+$/, '')));
// J4-2 of the hunt of 2026-12-24: a camelCase key names much that is no credential (a route, a storage key
// 'access_token_v2'), and the reading of it is new, so its value is judged by its shape in every kind of file: none for a
// word or a name, a path or a URL, as a later literal; after a token's key also for a snake-case name with digits in it. A
// word with digits at its end counts, unlike there: Summer2024 is a password people choose. camelAt: the match at this index starts inside an identifier.
const camelAt = (text, at) => /[A-Za-z0-9]/.test(text[at - 1] ?? '');
function camelValue(body, key) {
  const lead = /^[^\s"'`<>]{6,}/.exec(body)?.[0].replace(/[,;)\]}]+$/, '') ?? '';
  return lead.length >= 6 && !lookupKey(lead) && !ALGORITHM.test(lead) && !(ISSUED_KEY.test(key) && SNAKE_NAME.test(lead));
}
// The quoted literal that opens text: its body, and what its value goes on with ('' when the literal is the whole value).
function openingLiteral(text) {
  const m = /^(["'`])((?:(?!\1).)*)\1/.exec(text);
  if (!m) return { body: text.slice(1), rest: '' };
  const rest = text.slice(m[0].length);
  return { body: m[2], rest: /^\s*(?:[,;)\]}`#]|\/\/|$)/.test(rest) ? '' : statement(rest, 0) };
}
// Whether the quoted literal that opens text counts after this key: always, but for a camelCase key's by its shape, and in
// a test file for a made-up one.
const quotedCounts = (text, key, { camel, test }) => {
  const { body, rest } = openingLiteral(text);
  return (!(camel && !camelValue(body, key)) && !(test && madeUp(body, key))) || literalLater(rest, test ? key : null);
};
// A file that is neither code nor prose (env, yaml, ini, json, text): the shared rule whole, but for a camelCase key and,
// in a folder of tests, a made-up literal.
export function plainCredential(text, { test = false } = {}) {
  const re = new RegExp(CREDENTIAL_EACH);
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const camel = camelAt(text, m.index);
    const key = /^[^:=]*[:=]\s*/.exec(m[0])[0];
    const from = m.index + key.length;
    if (/^["'`]/.test(text[from]) ? quotedCounts(text.slice(from), key, { camel, test }) : !camel || camelValue(m[0].slice(key.length), key) || literalLater(statement(text, from))) return true;
    re.lastIndex = m.index + 1;
  }
  return false;
}

// 0.11.16: a template literal that code is put into (`${SERVICE_TOKEN}x`, `tok-${id}`, a URL made of two names) is built
// at run time, like the quoted literal the shared rule lets go when code is joined to it with +. It is judged by its
// own text, what is left when every ${…} is taken out (the names inside are code): a credential when that text holds
// a long high-entropy word, or a word of 6 or more characters between its outer letters and digits that names
// nothing the code looks up (a key, a snake-case name, a URL or a path, as lookupKey reads them; never a URL that
// carries a user and a password, and no word for its digits at the end: a quoted literal next to code is a value
// more often than a literal later on the line is). ownText is null for what stays a plain quoted literal: a template
// with no ${…}, and one whose ${…} holds a brace, a backtick or a quote (a fallback value can stand there: it is not
// read, so nothing is taken out of it).
const HOLE = /\$\{[^{}`'"]*\}/g;
const USERINFO = /:\/\/[^/\s]*@/;
function ownText(body) {
  if (!body.includes('${')) return null;
  const own = body.replace(HOLE, ' ');
  return own.includes('${') ? null : own;
}
const ownCredential = (own) => highEntropyWord(own) || own.split(/\s+/).map((w) => w.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '')).some((w) => w.length >= 6 && !(lookupKey(w) && !USERINFO.test(w)) && !SNAKE_NAME.test(w));
// v0.13.2: the names of an encoding, a hash or a cipher hold digits too: the line that makes a secret at run time
// (32 random bytes, then toString('base64url')) was refused for its encoding
const ALGORITHM = /^(?:base64url|utf-?16le|sha-?(?:1|256|384|512)|aes-?(?:128|192|256)-?(?:gcm|cbc|ctr|ccm))$/i;
// made (v0.13.2): the key of the assignment when the line is a test's (madeUp), else null
const literalLater = (expr, made = null) => [...expr.matchAll(LITERALS)].some((m) => {
  const body = m[1] ?? m[2] ?? m[3];
  const own = m[3] === undefined ? null : ownText(m[3]);
  if (own !== null) return ownCredential(own);
  const lead = /^[^\s"'`<>]{6,}/.exec(body)?.[0];
  return Boolean(lead) && !lookupKey(lead) && !literalName(lead) && !ALGORITHM.test(body) && !(made !== null && madeUp(body, made));
});
// J4-8 of the hunt of 2026-12-24: the push of nearly every phase was refused for a value a test makes up (a token
// 'tok-modelA', a secret 'SYNTH-SECRET'), one card each time, and a guard that cries every time is allowed without a look.
// In a test file (lib/push.mjs) a quoted literal is none when it is made only of words joined by - _ or a space, with short
// numbers between or after them, and one of the words says that it is no real value (fake, wrong, synthetic). After a key
// that is issued more often than chosen (a token, an API key), tok and the words of a test say it too. A password or a
// secret of a test account may be such words (a passphrase, test-account-pass), so there they do not count, nor do more
// than three words. The word token itself says nothing: read over a real history, three such words in a test were, by
// the comment beside them, a token of the project's own user store. Everything else stays a finding, "test1234" and
// 'legacy-plain' included.
const NOT_REAL = new Set(['fake', 'dummy', 'mock', 'mocked', 'stub', 'stubbed', 'synth', 'synthetic', 'invented', 'placeholder', 'fixture', 'wrong', 'invalid', 'bogus', 'marker', 'foo', 'foobar']);
const OF_A_TEST = new Set(['tok', 'test', 'tests', 'testing', 'sample', 'example', 'bad', 'expired']);
const ISSUED_KEY = /(?:token|api[_-]?(?:key|hash))["']?\s*[:=]\s*$/i;
function madeUp(body, key) {
  if (!/^[A-Za-z0-9]+(?:[-_ ][A-Za-z0-9]+)*$/.test(body)) return false;
  const parts = body.split(/[-_ ]/);
  // each word without the digits at its end; modelA is one too
  const words = parts.filter((p) => !/^\d{1,4}$/.test(p)).map((p) => p.replace(/\d{1,3}$/, ''));
  if (!words.every((w) => w.length <= 12 && (keyPart(w) || /^[a-z]+[A-Z]$/.test(w)))) return false;
  if (parts.length === 1) return NOT_REAL.has(body.toLowerCase());
  const issued = ISSUED_KEY.test(key);
  return words.length <= (issued ? 5 : 3) && words.some((w) => NOT_REAL.has(w.toLowerCase()) || (issued && OF_A_TEST.has(w.toLowerCase())));
}
// the rest of the statement: from an index up to the next ;
const statement = (text, from) => {
  const end = text.indexOf(';', from);
  return end < 0 ? text.slice(from) : text.slice(from, end);
};
// the template literal that opens the text, when it closes on the line
const TEMPLATE = /^`([^`]*)`/;
export function codeCredential(text, { test = false } = {}) {
  const re = new RegExp(CREDENTIAL_EACH);
  for (let m = re.exec(text); m; m = re.exec(text)) {
    // the value: what follows the first ':' or '=' of the match (a key holds neither) and the spaces after it
    const value = m[0].replace(/^[^:=]*[:=]\s*/, '');
    const from = m.index + m[0].length - value.length;
    const template = TEMPLATE.exec(text.slice(from));
    const own = template ? ownText(template[1]) : null;
    // v0.13.2: a match that reaches into the literal of a fallback (lib/secrets.mjs) is read up to that literal here; the
    // literal is judged by its shape below, like any later one
    const key = text.slice(m.index, from);
    if (own === null && /^["'`]/.test(value)) {
      if (quotedCounts(text.slice(from), key, { camel: camelAt(text, m.index), test })) return true;
      re.lastIndex = m.index + 1;
      continue;
    }
    if (own === null ? highEntropyWord(value.split(/["']/)[0]) : ownCredential(own)) return true;
    // a built template was read above: what follows it is read for a later literal
    if (literalLater(statement(text, own === null ? from : from + template[0].length), test ? key : null)) return true;
    re.lastIndex = m.index + 1;
  }
  return false;
}

// 0.11.16: prose. A commit message and a Markdown file are written for people, and there a credential key followed by
// a plain word is a sentence (the words "this is no secret", a colon, "published in the handbook"; a line of code quoted
// with an ellipsis where its value was), not a value. In
// prose a match of the shared rule is a finding when its value is a quoted literal (" or '), stands right after an =
// with no space on either side (NAME=value: an env line, a URL's query), or is anything but a plain word: a digit, a
// sign, a mix of cases no name has, words joined by hyphens (a passphrase reads like that), a masked value. A plain
// word is one word or name of letters, names joined by _ or . (a constant, a property path), or a path that starts
// with /, ./ or ~/, each part reading as a word or a name (keyPart, the test a looked-up key passes in a code file),
// or one word of another script (Cyrillic, say), whatever marks stand around it (a backtick, a bracket, an ellipsis,
// emphasis, the quotation marks of prose, the sentence's own punctuation). A value that is nothing but a ${…} of
// quoted code is no value either. Only ever narrower than the shared rule, and only here: every other file keeps
// the rule whole, so a bare word after a key in an env, yaml or text file is a value as before. What it lets go: a
// password that is one plain word of letters, written as "password: word" in a message or a Markdown file.
const PROSE_EXT = new Set(['md', 'markdown', 'mdx']);
export function isProseFile(file) {
  const base = String(file ?? '').split('/').pop();
  const dot = base.lastIndexOf('.');
  return dot > 0 && PROSE_EXT.has(base.slice(dot + 1).toLowerCase());
}
const PROSE_PATH = /^[.~]?\/[A-Za-z_./-]+$/;
// one word of another script, cased as a word is
const PROSE_OTHER = /^(?:\p{Lu}?\p{Ll}+|\p{Lu}+|\p{Lo}+)$/u;
// the marks around it: code and emphasis marks, brackets, the quotation marks of prose, the sentence's own punctuation, and
// the = of the next NAME= after an empty assignment
const bareWord = (value) => value.replace(/^[`([{…*_«“„‘]+/, '').replace(/[`)\]}…*_.,;:!?»”’=]+$/, '');
const proseWord = (value) => {
  const word = bareWord(value);
  const joints = PROSE_PATH.test(word) ? /[_./-]+/ : /^[A-Za-z_.]+$/.test(word) ? /[_.]+/ : null;
  const parts = joints ? word.split(joints).filter(Boolean) : [];
  return parts.length > 0 ? parts.every(keyPart) : PROSE_OTHER.test(word);
};
// J4-8 of the hunt of 2026-12-24: a plan quotes code, and two shapes of it are no value. A file (admin-login.test.js, a path
// to one, the lines named after it): words and short numbers, and the extension of a source or a document. A call after an
// = or in backticks (lib.fn(32), randomBytes(32).toString(...)): a path of names, or one name of several words, whose bare
// arguments are names or short numbers and whose quoted ones name nothing secret. One plain word before a bracket is none
// (a password may read hunter(2024)); words joined by hyphens stay a passphrase.
const PROSE_FILE = /^[A-Za-z0-9_./-]+\.([A-Za-z]{1,8})(?::\d+(?:-\d+)?)?$/;
const DOC_EXT = new Set(['md', 'markdown', 'mdx', 'txt', 'json', 'jsonl', 'yml', 'yaml', 'toml', 'ini', 'html', 'css', 'scss', 'sh', 'ps1', 'sql', 'csv', 'svg', 'png']);
const shortNumber = (part) => /^\d{1,4}$/.test(part);
function proseFile(value) {
  const word = bareWord(value);
  const ext = PROSE_FILE.exec(word)?.[1].toLowerCase();
  return Boolean(ext) && (CODE_EXT.has(ext) || DOC_EXT.has(ext)) && word.replace(/:.*$/, '').split(/[_./-]+/).filter(Boolean).every((part) => shortNumber(part) || keyPart(part.replace(/\d{1,3}$/, '')));
}
const PROSE_CALL = /^[`([]*([a-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*)\(/;
const nameOrNumber = (part) => shortNumber(part) || keyPart(part) || callName(part) || SNAKE_NAME.test(part);
function proseCall(value, lead, expr) {
  const name = PROSE_CALL.exec(value)?.[1];
  if (!name || !(/=\s*$/.test(lead) || value.startsWith('`')) || !(name.includes('.') || /[a-z][A-Z]/.test(name))) return false;
  const args = expr.slice(0, expr.lastIndexOf(')') + 1).replace(LITERALS, ' ');
  return (value.match(/[A-Za-z0-9_]+/g) ?? []).every(nameOrNumber) && !highEntropyWord(args || expr) && !literalLater(expr);
}
export function proseCredential(text) {
  const re = new RegExp(CREDENTIAL_EACH);
  for (let m = re.exec(text); m; m = re.exec(text)) {
    // the key up to its ':' or '=' and the spaces after it, then the value, as codeCredential reads them
    const lead = /^[^:=]*[:=]\s*/.exec(m[0])[0];
    let value = m[0].slice(lead.length);
    const camel = camelAt(text, m.index);
    if (/^["']/.test(value) && quotedCounts(text.slice(m.index + lead.length), lead, { camel, test: false })) return true;
    if (camel && !/[\s"']/.test(value.slice(1)) && !camelValue(value.replace(/^["'`([{*_]+/, ''), lead)) {
      re.lastIndex = m.index + 1;
      continue;
    }
    // v0.13.2: a quoted line of code whose value falls back to a literal (lib/secrets.mjs): the literal is judged as in a
    // code file, then what stands before it as any value here
    if (/[\s"']/.test(value)) {
      if (literalLater(statement(text, m.index + lead.length))) return true;
      value = value.split(/[\s"']/)[0];
      if (value.length < 6 || !CREDENTIAL.test(lead + value)) {
        re.lastIndex = m.index + 1;
        continue;
      }
    }
    // a value that is only a ${…} of quoted code (a URL's query built from a variable) names no value: nothing is
    // left of it but marks
    const own = value.replace(HOLE, '');
    if (own === value || /[\p{L}\p{N}]/u.test(own)) {
      if (/\S=$/.test(lead) || !(proseWord(own) || proseFile(own) || proseCall(own, lead, statement(text, m.index + lead.length).replace(/^`/, '')))) return true;
    }
    re.lastIndex = m.index + 1;
  }
  return false;
}
