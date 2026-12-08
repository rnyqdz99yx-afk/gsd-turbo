import { MASK, maskSecrets } from './secrets.mjs';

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
