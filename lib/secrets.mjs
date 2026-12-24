// Secret patterns shared by every scan and mask: the UAT evidence and record scans (lib/uat.mjs) and the
// masking of what turbo-run view shows from transcripts (lib/transcripts.mjs).
export const SECRET_RULES = [
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['aws access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['github token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ['slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['api key', /\bsk-[A-Za-z0-9_-]{20,}/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ['bot token', /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/],
  ['bearer token', /\bbearer\s+[A-Za-z0-9._~+/-]{20,}=*/i],
  ['credential assignment', credentialRule()],
];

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
  const odd = `(?=${chars}*?(?:[^\\sA-Za-z_.:/<>"'\`-]|[a-z][A-Z]|[A-Z]{2}[a-z]))`;
  const fallback = `(?![\\s"'\`=>])${gap}{1,200}?(?:\\|\\||\\?\\??|\\?:|\\?${gap}{0,200}?:|\\s(?:or|else))\\s*["'\`]${odd}${value}`;
  const either = `(?:${quoted}|${fallback}|${unquoted})`;
  // ':' or '=', never the start of a comparison
  const sep = '(?::|=(?!=))';
  const key = `(?:${ci('pass')}(?:${ci('word')}|${ci('wd')})|${ci('secret')}|${ci('token')}|${ci('api')}[_-]?${ci('key')})`;
  const pass = ci('pass');
  const secretish = `(?=[^\\s"'<>]*\\d)(?=[^\\s"'<>]*[A-Za-z])`;
  return new RegExp([
    `(?<![A-Za-z0-9])(?:`,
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

export const MASK = '[secret]';
// replace() with a non-global pattern replaces only the first match: global copies, built once.
const GLOBAL_RULES = SECRET_RULES.map(([, re]) => new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`));

// The text with every match of every rule replaced by [secret]; anything but a string reads as ''.
export function maskSecrets(text) {
  let s = typeof text === 'string' ? text : '';
  for (const re of GLOBAL_RULES) s = s.replace(re, MASK);
  return s;
}
