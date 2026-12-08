import { MASK, SECRET_RULES, maskSecrets } from './secrets.mjs';

// What S2 adds to the shared secret rules (spec §6, S2): masking for git and gh output, and the file names never pushed.

// user:password@ inside a URL (git prints remote URLs in its errors)
const URL_USERINFO = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;

// a whole private key block, header to footer, or to the end of the text when it is cut off
const KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;

// git or gh output as it may reach a log, a record, the inbox or a notification: every private key block, every match
// of the shared rules and every URL credential replaced by [secret]; anything else unchanged.
export function maskOutput(text) {
  return maskSecrets(String(text ?? '').replace(KEY_BLOCK, MASK)).replace(URL_USERINFO, `$1${MASK}@`);
}

// File names that are never pushed (spec §6, S2), matched on the base name in any case, each with its class (#43):
// hard, a secret by its name, which the owner may only allow one refusal at a time (turbo-run push-allow); soft,
// evidence a project may keep in git on purpose, which push.allow_names on the remote branch may also let go
// (lib/push.mjs). The content of a soft file is still scanned line by line. When in doubt an entry is hard.
const FORBIDDEN_NAMES = Object.freeze([
  // the project's environment: its secrets live there by convention
  ['.env*', /^\.env/i, 'hard'],
  // a login session (a messenger client's, a browser's): a credential in itself
  ['*.session', /\.session$/i, 'hard'],
  // a database: users, password hashes, tokens, in pages the line rules cannot read reliably
  ['*.db', /\.db$/i, 'hard'],
  ['*.sqlite', /\.sqlite$/i, 'hard'],
  // soft: a log is text the line rules read in full, and projects keep run and migration logs as evidence
  ['*.log', /\.log$/i, 'soft'],
  // a credential store
  ['accounts.json', /^accounts\.json$/i, 'hard'],
  // private keys and certificates
  ['*.pem', /\.pem$/i, 'hard'],
  ['*.key', /\.key$/i, 'hard'],
]);

// The committed .env templates (#20): exactly these base names, any case. They hold no secrets by convention and are
// pushed like any file: each added line still goes through the secret rules, so a real value in one is refused by its
// line (and a reviewed false alarm there can be allowed with push-allow). Any other .env* name stays forbidden.
const ENV_TEMPLATE = /^\.env\.(?:example|sample|template|dist)$/i;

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
// ' or `), or a long high-entropy bare word: at least 20 characters of a token's alphabet (letters, digits, + / _ ~ -,
// up to two = of padding at the end) up to the first character outside that alphabet, and not right before a call's
// (, a letter and a digit among them, not shaped like a
// name (UPPER_SNAKE, lower_snake, camelCase or PascalCase words, each word shorter than 20 characters: a token with a
// short prefix such as name_v1_<hex> is no name), and at least ENTROPY_MIN bits of Shannon entropy per
// character (ENTROPY_MIN_HEX for a word of hex digits only, whose alphabet holds at most 4); or a value that is code
// whose expression carries a quoted literal later on the line (literalLater: a default, a fallback, a call's first
// argument that names nothing it looks up). Only ever narrower than the shared rule: a line it does not match is no
// finding here either. Each match on the line is read in turn, so a value that is code never hides a later key on the
// same line.
export const CREDENTIAL_RULE = 'credential assignment';

// The controller's ruling on the read of #43: a secret rule whose match is a secret's own exact form (a private key
// block, a cloud, VCS, chat or bot token, an API key, a JWT, a bearer token) is hard, like a file name that is a secret
// by itself: no one-click allow on the push card covers it (turbo-run push-allow at a terminal still does). Only the
// credential assignment, a guess from a key and its value, is soft. A rule not named here is hard.
const SOFT_LINE_RULES = new Set([CREDENTIAL_RULE]);
export const lineRuleIsSoft = (rule) => SOFT_LINE_RULES.has(rule);

const CREDENTIAL = SECRET_RULES.find(([rule]) => rule === CREDENTIAL_RULE)[1];
const CREDENTIAL_EACH = new RegExp(CREDENTIAL.source, `${CREDENTIAL.flags.replace('g', '')}g`);
const TOKEN_WORD = /^[A-Za-z0-9+/_~-]{20,}={0,2}$/;
const NAME_WORD = /^(?:[A-Z][A-Z0-9]{0,18}(?:_[A-Z0-9]{1,19})+|[a-z][a-z0-9]{0,18}(?:_[a-z0-9]{1,19})+|(?:[a-z]{1,19}|[A-Z][a-z]{1,18})(?:[A-Z][a-z]{1,18}|[A-Z]?[0-9]{1,19})+)$/;
const HEX_WORD = /^[0-9a-f]+$/i;
export const ENTROPY_MIN = 3.5;
export const ENTROPY_MIN_HEX = 3;
export function entropy(word) {
  const chars = [...String(word ?? '')];
  const counts = new Map();
  for (const c of chars) counts.set(c, (counts.get(c) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) bits -= (n / chars.length) * Math.log2(n / chars.length);
  return bits;
}
// M1 (a) of the read of 0.11.14: the word ends at the first character outside a token's alphabet (a \n escape, a
// backtick, &&, |, . or a closing ) ] } , ;), never only where a fixed set of closing characters is stripped; a word
// right before ( is a call's name
const WORD_HEAD = /^[A-Za-z0-9+/_~-]+={0,2}/;
function highEntropyWord(value) {
  const word = WORD_HEAD.exec(value)?.[0] ?? '';
  if (value[word.length] === '(') return false;
  if (!TOKEN_WORD.test(word) || !/\d/.test(word) || !/[A-Za-z]/.test(word) || NAME_WORD.test(word)) return false;
  return entropy(word) >= (HEX_WORD.test(word) ? ENTROPY_MIN_HEX : ENTROPY_MIN);
}
// M1 (b) of the read of 0.11.14: a value that is code may still carry a secret as a quoted literal of 6 or more
// characters later in its expression on the line (up to a ;): a default or a fallback after , || ?? ?: or `or`, and
// a call's first argument, unless that argument names what the call looks up: a key (letters and _ . : / - with no
// digit, such as DB_PASSWORD, password or x-api-key), a word shaped like a name, a URL or a path.
const FALLBACK_LITERAL = /(?:,|\|\||\?\?|\?:|\bor\b)\s*["'`][^\s"'`<>]{6,}/;
const FIRST_ARGUMENT = /\(\s*["'`]([^\s"'`<>]{6,})/g;
const LOOKUP = /^(?:[A-Za-z_.:/-]+|[a-z][a-z0-9+.-]*:\/\/.*|[/.~].*)$/i;
const literalLater = (expr) => FALLBACK_LITERAL.test(expr) || [...expr.matchAll(FIRST_ARGUMENT)].some(([, lit]) => !LOOKUP.test(lit) && !NAME_WORD.test(lit));
export function codeCredential(text) {
  const re = new RegExp(CREDENTIAL_EACH);
  for (let m = re.exec(text); m; m = re.exec(text)) {
    // the value: what follows the first ':' or '=' of the match (a key holds neither) and the spaces after it
    const value = m[0].replace(/^[^:=]*[:=]\s*/, '');
    if (/^["'`]/.test(value) || highEntropyWord(value)) return true;
    if (literalLater(text.slice(m.index + m[0].length - value.length).split(';')[0])) return true;
    re.lastIndex = m.index + 1;
  }
  return false;
}
