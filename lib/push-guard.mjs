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

// File names that are never pushed (spec §6, S2), matched on the base name in any case.
const FORBIDDEN_NAMES = Object.freeze([
  ['.env*', /^\.env/i],
  ['*.session', /\.session$/i],
  ['*.db', /\.db$/i],
  ['*.sqlite', /\.sqlite$/i],
  ['*.log', /\.log$/i],
  ['accounts.json', /^accounts\.json$/i],
  ['*.pem', /\.pem$/i],
  ['*.key', /\.key$/i],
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
