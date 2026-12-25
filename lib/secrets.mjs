// Secret patterns shared by every scan and mask: the UAT evidence and record scans (lib/uat.mjs) and the
// masking of what turbo-run view shows from transcripts (lib/transcripts.mjs).
export const KEY_RULE = 'private key';
// (v0.13.5: PGP's too, which ends its lines with BLOCK)
export const KEY_HEADER = /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/;
export const KEY_FOOTER = /-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/;
export const SECRET_RULES = [
  [KEY_RULE, KEY_HEADER],
  ['aws access key', /\bA[KS]IA[0-9A-Z]{16}\b/],
  ['github token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_(?=[A-Za-z_]*\d)[A-Za-z0-9_]{36,})\b/],
  ['gitlab token', /\bglpat-[A-Za-z0-9_-]{20,}/],
  ['npm token', /\bnpm_[A-Za-z0-9]{36}\b/],
  ['stripe live key', /\b[rs]k_live_[A-Za-z0-9]{16,}/],
  ['google api key', /\bAIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/],
  ['slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['api key', /\bsk-[A-Za-z0-9_-]{20,}/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['bot token', /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/],
  ['bearer token', /\bbearer\s+[A-Za-z0-9._~+/-]{20,}=*/i],
  // v0.13.4: more providers' tokens in their own exact form. Azure's storage emulator has one key for everybody, written in its
  // documentation; Slack's documentation writes an address of X
  ['azure key', /\b(?:AccountKey=(?!Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1)[A-Za-z0-9+/]{86}==|SharedAccessKey=[A-Za-z0-9+/]{43}=)/],
  ['sendgrid key', /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/],
  ['hugging face token', /\bhf_[A-Za-z0-9]{34}\b/],
  ['digitalocean token', /\bdo[opr]_v1_[0-9a-f]{64}\b/],
  ['slack webhook', /\bhooks\.slack\.com\/services\/T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/(?!X+(?![A-Za-z0-9]))[A-Za-z0-9]{20,}/i],
  ['discord webhook', /\bdiscord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d{17,20}\/[A-Za-z0-9_-]{60,}/],
  ['url credentials', urlRule()],
  ['credential assignment', credentialRule()],
];

// v0.13.2: user:password@ in a URL (a database's address, say): the user and the password, one of 6 characters or more with
// a letter and a digit. A variable or a placeholder, a password that is a plain word (postgres:postgres), this machine
// and the names reserved for examples are no finding: docs and test set-ups are full of those. sha256: ends an image's name.
function urlRule() {
  const chars = `[^\\s/@"'\`<>{}]`;
  const reserved = 'localhost|127\\.|\\[?::1|0\\.0\\.0\\.0|sha256:|(?:[\\w-]+\\.)*(?:example\\.(?:com|org|net)|example|test|invalid|localhost)(?![\\w.-])';
  return new RegExp(`(?<=:\\/\\/)[^\\s/@:"'\`<>]*:(?!\\$|%\\(|\\[)(?=${chars}*\\d)(?=${chars}*[A-Za-z])${chars}{6,}(?=@(?!${reserved}))`, 'i');
}

// A key (quoted or not, alone or the end of an identifier such as DB_PASSWORD), ':' or '=', a value of 6+
// characters. A bare "pass" counts only where config puts it: a quoted key or value ("pass": x, pass: 'x'), before
// '=' (pass = x), after '_' (DB_PASS:), lowercase after indentation, '.', '{', ',' or a YAML '- ' (smtp.pass: x),
// or lowercase with no space, or at the start of a line (a root YAML key), before a value with a letter and a
// digit (pass:x1y2z3, pass: S3cret9). Prose such as
// "PASS: dry-run complete", "PASS: 14/14" or "the tests pass: ..." is no finding.
// Code is no finding either (plan files and automated checks): an unquoted value that is an identifier or a property
// path without digits (camelCase or dotted: proxyPass, at.outcome, process.env.DB_PASS), a comparison (==, ===, !==,
// or a value holding one), and the JS variable pass (const, let or var pass = <unquoted>). A quoted literal stays a
// finding, whatever its shape.
// v0.13.2: a literal such code falls back to (process.env.DB_PASS || "...", ?? '...', x ? y : "...", Python's or and else)
// is a value, and the match reaches into it, so it is masked too: the property path before it used to end the reading, and
// the most common way a JS project hardcodes a password went to the remote. Not one of plain letters and _ . : / - in one
// case or capitalized words ("postgres", "x-api-key"): that is a name or a default nobody guards.
// v0.13.2: a camelCase key (accessToken, clientSecret, dbPassword, JWTSecret; Pass after db, smtp and the like) is one as its
// snake_case twin is. Such keys name many things that hold no secret (a message, a flag, a route, a number), so their value
// must hold a digit or a sign inside it, and be no number, path, URL, lone ${...} or bare $variable.
function credentialRule() {
  const ci = (w) => w.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`);
  const chars = `[^\\s"'<>]`;
  const value = `${chars}{6,}`;
  // code starts lowercase (or '_'): PascalCase, '$'-led or capitalised values stay findings
  const seg = '[A-Za-z_$]+';
  const head = '[a-z_][A-Za-z_$]*';
  const ident = `(?:${head}(?:\\.${seg})+|${head}[a-z][A-Z][A-Za-z_$]*)`;
  // an unquoted value that is not code: not an identifier or path that ends the value (only closing ')', ']', '}', ','
  // or ';' may follow it), not one compared (===, !==, != or == before a quote, '(' or a space: never a base64 '=='
  // pad), and no leading '='
  const unquoted = `(?!${ident}[)\\]},;]*(?:[\\s"'<>]|$)|${head}(?:\\.${seg})*\\s*(?:[=!]==|!=|==(?=[\\s"'(]))|=)${value}`;
  // a quoted literal is a finding, unless code is joined to it at run time ('pkcs8-' + Date.now(): a generated value)
  const quoted = `["'](?![^"'\\n]*["']\\s*\\+\\s*[A-Za-z_$(])${value}`;
  // the code before a fallback on the line: no quote, no ',' or ';' (another property, another statement), and never the
  // '>' of an arrow; then ||, ??, ?:, a conditional's ':', or a word or, else
  const gap = '[^"\'`;,\\n]';
  const odd = `(?=${chars}{0,200}?(?:[0-9!#$%&*+=?@^~{}|()\\[\\]\\\\]|[a-z][A-Z]|[A-Z]{2}[a-z]))`;
  const fallback = `(?![\\s"'\`=>])${gap}{1,200}?(?:\\|\\||\\?\\??|\\?:|\\?${gap}{0,200}?:|\\s(?:or|else))\\s*["'\`]${odd}${value}`;
  const either = `(?:${quoted}|${fallback}|${unquoted})`;
  // ':' or '=', never the start of a comparison
  const sep = '(?::|=(?!=))';
  // v0.13.2: also a passphrase, a secret key (SECRET_KEY, SECRET_KEY_BASE, AWS_SECRET_ACCESS_KEY) and an api hash
  const secretName = `${ci('secret')}(?:[_-]?(?:${ci('access')}[_-]?)?${ci('key')}(?:[_-]?${ci('base')})?)?`;
  const key = `(?:${ci('pass')}(?:${ci('word')}|${ci('wd')}|${ci('phrase')})|${secretName}|${ci('token')}|${ci('api')}[_-]?(?:${ci('key')}|${ci('hash')}))`;
  // the start of a camelCase word inside an identifier
  const camel = '(?:(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z]))';
  const camelKey = `(?:${key}|(?<=[Dd]b|[Ss]mtp|[Mm]ail|[Uu]ser|[Aa]dmin|[Rr]oot|[Ll]ogin)Pass)`;
  const telling = `(?!["']?(?:[a-z][a-z0-9+.-]*:\\/\\/|\\.{0,2}\\/|~\\/|\\$?\\{\\{?[\\w.]*\\}))(?!\\d+[,;)\\]}]*(?:\\s|$))(?=["']?${chars}{0,200}?(?:\\d|[!@#%^&*]${chars}))`;
  const pass = ci('pass');
  const secretish = `(?=[^\\s"'<>]*\\d)(?=[^\\s"'<>]*[A-Za-z])`;
  return new RegExp([
    `${camel}${camelKey}["']?\\s*${sep}\\s*(?:${telling}${quoted}|${fallback}|(?!\\$[A-Za-z_(])${telling}${unquoted})`,
    `|(?<![A-Za-z0-9])(?:`,
    `${key}["']?\\s*${sep}\\s*${either}`,
    `|["']${pass}["']\\s*${sep}\\s*${either}`,
    `|${pass}\\s*${sep}\\s*${quoted}`,
    `|(?<!\\b(?:const|let|var)\\s+)${pass}\\s*=(?!=)\\s*${unquoted}`,
    `|(?<=_)${pass}["']?\\s*${sep}\\s*${either}`,
    `|(?<=^\\s+|[.{,]\\s*|^\\s*-\\s+)pass\\s*:\\s*(?:${fallback}|${unquoted})`,
    `|pass:${secretish}${value}`,
    `|(?<=^)pass\\s*:\\s*${secretish}${value}`,
    ')',
  ].join(''), 'm');
}

// H4-8 of the hunt of 2026-12-24: text in UTF-16 read as UTF-8 (a file that > or Out-File of Windows PowerShell 5.1 wrote)
// has a NUL beside every letter, so no rule matched. A run of 6 or more printable characters, each with its NUL (either
// byte order), is read without them; any other NUL stays, so the strings of a binary file are never joined to one another.
const WIDE_RUN = /(?:[\t\r\x20-\x7e]\0){6,}[\t\r\x20-\x7e]?/g;
export const readWide = (text) => (text.includes('\0') ? text.replace(WIDE_RUN, (run) => run.replace(/\0/g, '')) : text);

export const MASK = '[secret]';
// replace() with a non-global pattern replaces only the first match: global copies, built once.
const GLOBAL_RULES = SECRET_RULES.map(([, re]) => new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`));

// The text with every match of every rule replaced by [secret]; anything but a string reads as ''.
export function maskSecrets(text) {
  let s = typeof text === 'string' ? readWide(text) : '';
  for (const re of GLOBAL_RULES) s = s.replace(re, MASK);
  return s;
}
