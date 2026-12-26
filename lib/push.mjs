import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { JOURNAL_FILES, runDir, turboHome } from './paths.mjs';
import { projectHash } from './claude.mjs';
import { readJson, writeJsonAtomic } from './fsx.mjs';
import { KEY_HEADER, KEY_RULE, SECRET_RULES, readWide } from './secrets.mjs';
import { CREDENTIAL_RULE, codeCredential, forbiddenName, isCodeFile, isProseFile, keyBlocks, lineRuleIsSoft, maskOutput, nameIsSoft, plainCredential, proseCredential } from './push-guard.mjs';
import { isTestFile, splitZ } from './test-changed.mjs';
import { allowNames as checkAllowNames } from './config.mjs';
import { maskRegExp } from './slots.mjs';
import { appendInbox } from './inbox.mjs';
import { leadsAt, overlay } from './lead.mjs';
import { askOwner, dropLaneQuestions, readQuestions } from './questions.mjs';
import { CI_START_GRACE_MINUTES, ciVerdict, commitRuns, failedLogTail, githubRepo, isRed, repoReaders } from './ci.mjs';

// Push and CI (spec §6, S2). A lane asks with turbo-run push-request (p<N>-push-request.json, written only by the
// lane); the supervisor, the only process that pushes, answers in p<N>-push.json (written only by the supervisor).
export const requestFile = (root, phase) => path.join(runDir(root), `p${phase}-push-request.json`);
export const recordFile = (root, phase) => path.join(runDir(root), `p${phase}-push.json`);

// log.showSignature off: a signature check would print its verdict into the output turbo parses
const GIT_BASE = ['-c', 'core.quotepath=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'log.showSignature=false'];
const GIT_TIMEOUT_MS = 60000;
// git never waits for a password at a terminal, and Git Credential Manager opens no window. An askpass program the
// environment or git's settings name (GIT_ASKPASS, SSH_ASKPASS, core.askPass) is still asked: some answer by themselves
// (an editor's), and a push that works through one goes on working; one that opens a window waits for the user until
// the command's time limit. A mere look switches them off too (askpass: false below).
const NO_PROMPT = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
const NO_ASKPASS = { GIT_ASKPASS: '', SSH_ASKPASS: '' };
// #21: every look of git at a commit goes through the replace refs (git replace; git filter-repo leaves such refs behind),
// a push sends the objects as they are: the scan reads those (asSent below), or it judged the clean commit that stands in
// for the one that goes out.
const AS_SENT = { GIT_NO_REPLACE_OBJECTS: '1' };
const REQUEST_ID = /^[A-Za-z0-9-]{1,64}$/;
const SHA_RE = /^[0-9a-f]{40,64}$/;
const UNREADABLE = { file: '(a file name that is not UTF-8)', kind: 'unreadable file name' };
// the version or oid line a Git LFS pointer file adds (https://git-lfs.github.com/spec/v1)
const LFS_POINTER_RE = /^(version https:\/\/git-lfs\.github\.com\/spec\/v1|oid sha256:[0-9a-f]{64})$/;
const LFS_KIND = 'lfs-content-not-scanned';
const TEST_FOLDER = /(?:^|\/)(?:tests?|__tests__|fixtures|__fixtures__|__mocks__)\//;
// B1 of the read of 0.11.14: a merge's version of a file git calls binary that the scan could not read as text
const BINARY_MERGE = { file: '(a file git calls binary)', kind: 'binary-merge-not-scanned' };

export const short = (sha) => String(sha ?? '').slice(0, 7);
const tailLines = (s, n) => String(s ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-n).join(' / ');

// git commands that may reach a remote over ssh
const NETWORK = new Set(['fetch', 'push', 'ls-remote']);
const TREE_TIMEOUT = fileURLToPath(new URL('./tree-timeout.mjs', import.meta.url));
const TREE_TIMED_OUT = 'turbo: timed out';
const TREE_BACKSTOP_MS = 15000;
// the subcommand of a git argument list, after any -c <key=value> pairs
const subcommand = (args) => args[args.findIndex((a, i) => !a.startsWith('-') && args[i - 1] !== '-c')];

// The ssh command git would use (GIT_SSH_COMMAND, then core.sshCommand, then plain ssh) with -o BatchMode=yes appended,
// so a key that needs a passphrase fails at once instead of waiting for the time limit; null leaves git's choice as it
// is. Only for OpenSSH: GIT_SSH (a program, no arguments), another program (plink) or another GIT_SSH_VARIANT stay as
// configured.
function batchSsh(env, configured) {
  const cmd = String(env.GIT_SSH_COMMAND || configured || (env.GIT_SSH ? '' : 'ssh')).trim();
  if (!cmd || !['', 'auto', 'ssh'].includes(String(env.GIT_SSH_VARIANT ?? '').toLowerCase())) return null;
  const first = /^(["'])(.*?)\1/.exec(cmd)?.[2] ?? cmd.split(/\s+/)[0];
  return /^ssh(\.exe)?$/i.test(first.split(/[\\/]/).pop()) ? `${cmd} -o BatchMode=yes` : null;
}

// #01123 (seen live 2026-12-17: «error: RPC failed; HTTP 408 curl 22 … send-pack: unexpected disconnect … the remote end
// hung up unexpectedly»): git's words for a fetch or a push the network cut short, which the same call may get past
// later (curl, ssh, the remote's HTTP front, a name lookup), and the words that make a failure the owner's whatever else
// git said (credentials, a refusal or a protected branch, a missing repository or ref, a host key or a certificate).
// Read in git's whole stderr: the reason keeps only its last lines, and an ssh line comes before git's own «Could not
// read from remote repository». «unable to access» alone is neither: a pre-push hook may print it.
const NETWORK_WORDS = /RPC failed|unexpected disconnect|the remote end hung up|early EOF|unexpected eof|Could not resolve (?:host|hostname|proxy)|Temporary failure in name resolution|Name or service not known|Failed to connect|Couldn't connect to server|Connection (?:reset|refused|timed out|closed|aborted|was reset)|Operation (?:timed out|too slow)|Network is unreachable|No route to host|Recv failure|Send failure|(?:returned error:|HTTP) (?:408|429|5\d\d)\b|\b50[234] (?:Bad Gateway|Service Unavailable|Gateway Time-?out)/i;
const OWNER_WORDS = /Authentication failed|Permission denied|\bdenied\b|could not read (?:Username|Password)|terminal prompts disabled|(?:returned error:|HTTP) 4(?!08|29)\d\d\b|Repository not found|does not appear to be a git repository|couldn't find remote ref|\[(?:remote )?rejected\]|non-fast-forward|protected branch|\bGH0\d\d\b|hook declined|Host key verification failed|REMOTE HOST IDENTIFICATION|certificate/i;
const networkFailure = (stderr) => NETWORK_WORDS.test(String(stderr ?? '')) && !OWNER_WORDS.test(String(stderr ?? ''));

// (args, { timeout, encoding, askpass, asSent }) => stdout of git in the project; encoding 'buffer' returns the bytes;
// askpass false: no askpass program either, so a remote that wants a login fails at once and no window opens; asSent: the
// objects a push sends, never what a replace ref puts in their place. A failure throws
// the last stderr lines, masked, as one line (never Node's "Command failed: <argv>"), with git's exit status; a fetch or
// a push the network cut short (a fetch's time limit included) is marked transient (#01123).
export function createGit(root, { exec = execFileSync, env = process.env } = {}) {
  const opts = (timeout, encoding, extra = {}) => ({
    cwd: root, encoding, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout, killSignal: 'SIGKILL',
    maxBuffer: 256 * 1024 * 1024, env: { ...env, ...NO_PROMPT, ...extra },
  });
  // read once, at the first command that may use ssh
  let ssh;
  const sshEnv = () => {
    if (ssh === undefined) {
      let configured = '';
      if (!env.GIT_SSH_COMMAND) {
        try {
          const out = exec('git', [...GIT_BASE, 'config', '--get', 'core.sshCommand'], opts(10000, 'utf8'));
          configured = typeof out === 'string' ? out.trim() : '';
        } catch {
          // unset (exit 1) or unreadable: git falls back the same way
        }
      }
      ssh = batchSsh(env, configured);
    }
    return ssh ? { GIT_SSH_COMMAND: ssh } : {};
  };
  return (args, { timeout = GIT_TIMEOUT_MS, encoding = 'utf8', askpass = true, asSent = false } = {}) => {
    const cmd = subcommand(args);
    const network = NETWORK.has(cmd);
    const base = askpass ? GIT_BASE : [...GIT_BASE, '-c', 'core.askPass='];
    const quiet = { ...(askpass ? {} : NO_ASKPASS), ...(asSent ? AS_SENT : {}) };
    try {
      // fetch and push start hooks, ssh and remote helpers: their time limit ends the whole tree (lib/tree-timeout.mjs);
      // the wrapper's own limit, a little later, is only a backstop
      if (network) return exec(process.execPath, [TREE_TIMEOUT, String(timeout), 'git', ...base, ...args], opts(timeout + TREE_BACKSTOP_MS, encoding, { ...sshEnv(), ...quiet }));
      return exec('git', [...base, ...args], opts(timeout, encoding, quiet));
    } catch (err) {
      const treeTimedOut = network && err?.status === 124 && String(err?.stderr ?? '').includes(TREE_TIMED_OUT);
      const timedOut = err?.code === 'ETIMEDOUT' || treeTimedOut;
      const why = timedOut ? `timed out after ${timeout / 1000} s` : tailLines(err?.stderr, 3) || (typeof err?.status === 'number' ? `exit status ${err.status}` : err?.code || 'failed');
      // a push's own time limit is never transient: it may be a slow pre-push hook, which fails the push as before
      const transient = network && ((timedOut && cmd !== 'push') || networkFailure(err?.stderr));
      throw Object.assign(new Error([...maskOutput(why)].slice(0, 300).join('')), { status: typeof err?.status === 'number' && !treeTimedOut ? err.status : null, ...(transient ? { transient: true } : {}) });
    }
  };
}

// A boolean git setting; unset (exit 1) reads as false.
export function configBool(git, key) {
  try {
    return String(git(['config', '--get', '--bool', key])).trim() === 'true';
  } catch (e) {
    if (e.status === 1) return false;
    throw e;
  }
}

// A sha of rev, or null when it names no commit (an unborn branch exits 1 under --verify -q).
function commitOf(git, rev) {
  try {
    return String(git(['rev-parse', '--verify', '-q', `${rev}^{commit}`])).trim() || null;
  } catch (e) {
    if (e.status === 1) return null;
    throw e;
  }
}

// The branch HEAD is on, or null when it is detached. symbolic-ref without --short: a tag of the same name would turn
// "main" into "heads/main".
export function currentBranch(git) {
  let ref;
  try {
    ref = String(git(['symbolic-ref', '-q', 'HEAD'])).trim();
  } catch (e) {
    if (e.status === 1) return null;
    throw e;
  }
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null;
}

// a branch name git could write, and nothing a refspec or an option could read otherwise
const validBranch = (b) => typeof b === 'string' && b.length > 0 && b.length <= 255 && !/[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{|\/\/|^[-/.]|[/.]$|\.lock$/.test(b);
export const validRequest = (r) => Boolean(r) && typeof r.id === 'string' && REQUEST_ID.test(r.id) && typeof r.head === 'string' && SHA_RE.test(r.head)
  && (r.branch === null || validBranch(r.branch));

const C_ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
// A path as git C-quotes it in a diff header ("…" with \t, \", \\ and octal byte escapes) back to the path; an unquoted
// path unchanged.
function unquotePath(s) {
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) return s;
  const parts = [];
  for (const [tok, esc] of s.slice(1, -1).matchAll(/\\([0-7]{3}|.)|[^\\]+/gs)) {
    if (esc === undefined) parts.push(Buffer.from(tok, 'utf8'));
    else parts.push(Buffer.from([/^[0-7]{3}$/.test(esc) ? parseInt(esc, 8) : (C_ESCAPES[esc] ?? esc.charCodeAt(0) & 0xff)]));
  }
  return Buffer.concat(parts).toString('utf8');
}

// The owner's reviewed false alarms: one fingerprint per line in turbo's own directory, outside the checkout
// (<turbo home>/allow/<project key>.txt; turbo-run push-allow writes it, a lane never does). A fingerprint ties a
// clearance to one exact line: the file, the rule and the added text (a commit message line counts as file
// "(commit message)", so a rewritten commit keeps it); since 0.11.14 (#43) also to one version of a file whose name is
// forbidden: the path, the rule and the version's blob id. An unreadable name, an LFS pointer and a binary merge the
// scan could not read have none.
export const allowFile = (root) => path.join(turboHome(), 'allow', `${projectHash(root, 16)}.txt`);
const FINGERPRINT_RE = /^[0-9a-f]{16}$/;
export const scanFingerprint = (file, rule, text) => createHash('sha256').update(`${file}\0${rule}\0${String(text).replace(/\r$/, '')}`).digest('hex').slice(0, 16);

// The hits of a refused record that have a fingerprint (its lines, and since 0.11.14 its forbidden names, #43), and
// how one is named: file:line for a line, the path for a name.
export const allowableHits = (rec) => (Array.isArray(rec?.lines) ? rec.lines : []).filter((l) => FINGERPRINT_RE.test(String(l?.fp)));
export const hitName = (l) => (Number.isInteger(l.line) ? `${l.file}:${l.line}` : l.file);

// The owner's allow of one refusal: turbo-run push-allow <phase> <refusal>, or the refusal's card answered with its
// allow option (lib/answers.mjs). The fingerprints of exactly the hits the refused record lists go into the allow file;
// the caller has checked that rec is the refusal the owner named. Returns the hits added (none: all were allowed).
// card: the one-click allow of the card, which never covers a file named as a secret or a line in a secret's exact
// form (hardHits): such a refusal throws and nothing is written. m1 of the read of 0.11.14: the record a lane's file
// tools can write is no proof of a hit's class, so a card's fingerprints go under a "# card" header, and the scan
// honours them for a soft hit only, by the rule and the path it finds (scanRange cardOnly); an allow at a terminal
// writes again what only a card listed.
export function allowRefusal(root, phase, rec, { now = new Date(), card = false } = {}) {
  if (card && hardHits(rec).length) throw new Error(`refusal ${rec.refusal} holds a file named as a secret or a line in a secret's exact form, which no card allows; nothing was allowed (turbo-run push-allow ${phase} at a terminal)`);
  const { allowed, cardOnly } = readAllowed(root);
  const fresh = allowableHits(rec).filter((l) => !allowed.has(l.fp) || (!card && cardOnly.has(l.fp)));
  if (!fresh.length) return fresh;
  fs.mkdirSync(path.dirname(allowFile(root)), { recursive: true });
  const header = `# ${card ? 'card, ' : ''}phase ${phase}, refusal ${rec.refusal}, ${now.toISOString()}: ${fresh.map(hitName).join(', ')}`;
  // m-A of the review of ed971e9: a file whose last line has no newline (edited by hand) would glue the header to it
  let text = '';
  try {
    text = fs.readFileSync(allowFile(root), 'utf8');
  } catch {
    // no allow file yet
  }
  const open = text && !text.endsWith('\n') ? '\n' : '';
  fs.appendFileSync(allowFile(root), `${open}${header.replace(/[\r\n]+/g, ' ')}\n${fresh.map((l) => l.fp).join('\n')}\n`);
  return fresh;
}

// "1 line and 2 file names": what an allow covers, a name counted once whatever its versions
export function hitCount(hits) {
  const lines = hits.filter((l) => Number.isInteger(l.line)).length;
  const names = new Set(hits.filter((l) => !Number.isInteger(l.line)).map((l) => l.file)).size;
  const part = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;
  return [lines && part(lines, 'line'), names && part(names, 'file name')].filter(Boolean).join(' and ') || 'nothing';
}

// The allowed fingerprints, those of them only a card's allow lists (under a "# card" header; m1 of the read of
// 0.11.14), and a stamp of the file as read ('' when there is none): a refused request is scanned again once the stamp
// changed.
const CARD_HEADER = /^#\s*card\b/;
export function readAllowed(root) {
  let text;
  try {
    text = fs.readFileSync(allowFile(root), 'utf8');
  } catch {
    return { allowed: new Set(), cardOnly: new Set(), stamp: '' };
  }
  const allowed = new Set();
  const terminal = new Set();
  let card = false;
  for (const line of text.split(/\r?\n/).map((l) => l.trim().toLowerCase())) {
    if (line.startsWith('#')) card = CARD_HEADER.test(line);
    else if (FINGERPRINT_RE.test(line)) {
      allowed.add(line);
      if (!card) terminal.add(line);
    }
  }
  return { allowed, cardOnly: new Set([...allowed].filter((fp) => !terminal.has(fp))), stamp: createHash('sha256').update(text).digest('hex').slice(0, 16) };
}

// Every finding in the commits <base>..<sha>, merges included, as { file, kind }: a forbidden name among the files
// they add or change, and a secret rule on any line they add. Never the value. A hit whose fingerprints are all in
// allowed is no finding; each fingerprint it reports goes into fingerprints (a Map, when given) as fingerprint ->
// { commit, file, line, kind } for a line, { commit, file, kind } for a version of a forbidden name (#43): where the
// owner finds it, never the value.
// base (#44): the remote branch's tip as fetched, a commit id (handleRequest pins it right after the fetch), never the
// local main branch: what it holds is on the remote already, so it is no finding of this push (see below).
// allowNames (#43): () => [{ mask, re }], push.allow_names as the remote branch has it (baseAllowNames), asked once and
// only when a forbidden name is found. A soft name a mask matches is no finding (its lines are still scanned); a hard
// one a mask matches stays a finding with a note that says why the mask does not apply.
// cardOnly (m1 of the read of 0.11.14): the allowed fingerprints only a card's allow lists, which cover a hit the scan
// itself classes soft (a credential assignment, a soft name, a widened config), never a hard one. honoured (m-D of the
// review of ed971e9, a Set when given): each allowed fingerprint the scan honoured goes into it.
// isPublic (v0.13.0): () => whether everybody can read the repository this push goes to, asked once and only when the range
// holds the leading session's journal or its archive (lib/paths.mjs JOURNAL_FILES): there their names are forbidden like a
// secret's (never soft), since they may hold the user's words.
export function scanRange(gitCall, base, sha, { allowed = new Set(), cardOnly = new Set(), fingerprints = null, allowNames = null, honoured = null, isPublic = () => false } = {}) {
  const range = `${base}..${sha}`;
  const isAllowed = (fp, soft) => {
    const yes = allowed.has(fp) && (soft || !cardOnly.has(fp));
    if (yes) honoured?.add(fp);
    return yes;
  };
  // --diff-merges needs git 2.31: an older git fails the scan with both versions named
  const git = (args, opts) => {
    try {
      return gitCall(args, { ...opts, asSent: true });
    } catch (e) {
      if (!/diff-merges/.test(e.message)) throw e;
      let installed = 'this git';
      try {
        installed = String(gitCall(['version'])).trim() || installed;
      } catch {
        // the version stays unnamed
      }
      throw Object.assign(new Error(`${installed}: turbo's push scan needs git 2.31 or newer (--diff-merges); ${e.message}`), { status: e.status });
    }
  };
  const found = new Map();
  // a file name is shown, so it is masked like any other text from git
  const add = (file, kind, note = null) => {
    const shown = maskOutput(file);
    found.set(`${shown}\0${kind}`, { file: shown, kind, ...(note ? { note: maskOutput(note) } : {}) });
  };
  let masks = null;
  const maskOf = (file) => {
    masks ??= allowNames ? allowNames() : [];
    return masks.find((m) => m.re.test(file))?.mask ?? null;
  };
  // #44: what the remote branch already holds is not disclosed by this push, so it is no finding: a version of a file
  // the base's tree has at the same path (the same blob), and a credential assignment the base's version of its file
  // has word for word. B2 of the read of 0.11.14: never a line a hard rule matches (lineRuleIsSoft), which a commit of
  // the range adds again: the private-key rule matches a key's header line only, the same for every key of its type,
  // so a held header would hide a new key under it. Each read once, and only when a hit needs it.
  let baseTree = null;
  const baseBlob = (file) => (baseTree ??= treeBlobs(git, base)).get(file);
  const baseLines = new Map();
  const remoteHas = (file, text) => {
    if (!baseLines.has(file)) baseLines.set(file, linesAt(git, base, file));
    return baseLines.get(file).has(String(text).replace(/\r$/, ''));
  };
  // file: the path the fingerprint is built from; shown: the name the finding carries; inTree: a line of a file (a
  // commit message is in no tree)
  const secrets = (file, shown, raw, commit, line, inTree = true) => {
    // v0.13.2: a line of a UTF-16 file is read without its NULs (readWide); its fingerprint and the tip's lines keep it as it is
    const text = readWide(raw);
    const code = inTree && isCodeFile(file);
    // 0.11.16: a commit message and a Markdown file are prose
    const prose = !inTree || isProseFile(file);
    // v0.13.2: a test, or a file in a folder of tests (madeUp in lib/push-guard.mjs)
    const test = inTree && (isTestFile(file) || TEST_FOLDER.test(file));
    for (const [rule, re] of SECRET_RULES) {
      // v0.13.5: a key in a file is judged by what stands under its header (privateKeys)
      if (rule === KEY_RULE && inTree) continue;
      if (!re.test(text)) continue;
      // #44: in a code file only a quoted literal or a long high-entropy bare word is a credential's value
      if (rule === CREDENTIAL_RULE && code && !codeCredential(text, { test })) continue;
      // 0.11.16: in prose a key followed by a plain word is a sentence; a value is still a finding (proseCredential)
      if (rule === CREDENTIAL_RULE && prose && !proseCredential(text)) continue;
      // v0.13.2: any other file keeps the rule whole but for the value of a camelCase key, judged by its shape
      if (rule === CREDENTIAL_RULE && !code && !prose && !plainCredential(text, { test })) continue;
      const fp = scanFingerprint(file, rule, raw);
      if (isAllowed(fp, lineRuleIsSoft(rule))) continue;
      if (inTree && lineRuleIsSoft(rule) && remoteHas(file, raw)) continue;
      if (fingerprints && !fingerprints.has(fp)) fingerprints.set(fp, { commit, file: maskOutput(shown), line, kind: rule });
      add(shown, rule);
    }
  };
  // v0.13.5: what the range adds to each version of a file, for its private keys: the rule matches a header line, so a key
  // replaced under a header that stays was no finding. key: commit and path -> { commit, file, blob, lines: line -> text }
  const versionsRead = new Map();
  const parents = new Map();
  const parentsOf = (id) => {
    if (!parents.has(id)) parents.set(id, String(git(['rev-parse', `${id}^@`])).split(/\r?\n/).filter((p) => SHA_RE.test(p)));
    return parents.get(id);
  };
  const added = (commit, file, blob, line, raw) => {
    // (a submodule's commit is no blob of this repository)
    if (/^Subproject commit [0-9a-f]{40,64}\r?$/.test(raw)) return;
    const id = `${commit}\0${file}`;
    if (!versionsRead.has(id)) versionsRead.set(id, { commit, file, blob, lines: new Map() });
    versionsRead.get(id).lines.set(line, raw);
  };
  // A version is read only when it holds a header (git looks through all of them at once) and the range adds lines to it. A
  // key is a finding when a line of it is added, its header or its body, unless a parent's version of the file holds the same
  // key: that parent is on the remote or scanned itself. Its fingerprint is the key's, so an allow of one never covers the
  // next one under the same header. A header with no key under it is judged by its own line.
  const privateKeys = () => {
    const blobs = new Set();
    for (const v of versionsRead.values()) if (v.blob) blobs.add(v.blob);
    const holds = headerBlobs(git, [...blobs]);
    for (const { commit, file, blob, lines } of versionsRead.values()) {
      const heads = [...lines].filter(([, raw]) => KEY_HEADER.test(readWide(raw)));
      // (text in UTF-16 hides the header from that look: such a version is read when a line of it is one of a key's)
      const wide = () => [...lines.values()].some((raw) => raw.includes('\0') && /[A-Za-z0-9+/]{40}/.test(readWide(raw)));
      const blocks = blob && (holds.has(blob) || wide()) ? keyBlocks(git(['cat-file', 'blob', blob])) : [];
      const hit = (text, line) => {
        const fp = scanFingerprint(file, KEY_RULE, text);
        if (isAllowed(fp, false)) return;
        if (fingerprints && !fingerprints.has(fp)) fingerprints.set(fp, { commit, file: maskOutput(file), line, kind: KEY_RULE });
        add(file, KEY_RULE);
      };
      let before = null;
      for (const b of blocks) {
        const line = [b.head, ...b.body.keys()].find((n) => lines.has(n));
        if (line === undefined) continue;
        before ??= new Set(parentsOf(commit).flatMap((p) => keyBlocks([...linesAt(git, p, file, true)].join('\n')).map((x) => x.key)));
        if (!before.has(b.key)) hit(b.key, line);
      }
      for (const [line, raw] of heads) if (!blocks.some((b) => b.head === line)) hit(raw, line);
    }
  };
  // #44: every commit of the range against all of its parents (a combined diff), whatever log.diffMerges says: a
  // commit with one parent shows what it changes; a merge only what differs from every parent (a file it adds or
  // resolves, a line no parent has). Each parent is a commit of the range, scanned with its own parents, or reachable
  // from the remote tip, so on the remote already, so nothing a merge takes over from a parent goes unscanned. Until
  // 0.11.14 a merge was read against its first parent (#21), and a lane's integrate merge (the main branch merged into
  // the phase branch, first parent the phase branch) listed everything the main branch brought in, files and lines the
  // remote had long held. --root: a root commit is scanned whole whatever log.showRoot says; --no-relative: every path
  // from the repository root whatever diff.relative says.
  const LOG = ['--root', '--no-relative', '--no-show-signature', '--no-renames', '--diff-merges=combined'];
  const z = splitZ(git(['log', '--format=', '--name-only', '-z', ...LOG, '--diff-filter=d', range], { encoding: 'buffer' }));
  // a name that is not UTF-8 cannot be checked: refused, never skipped
  if (z.bad) add(UNREADABLE.file, UNREADABLE.kind);
  // #43: a forbidden name is one finding per path, bound like a line to what the owner saw: each version of the file the
  // range pushes (its blob) has a fingerprint, and a path whose every version is allowed is no finding. A version git
  // does not list cannot be bound: the path stays a finding.
  const named = new Map();
  let everybody = null;
  for (const raw of z.names) {
    const file = raw.replace(/^\n+/, '');
    const kind = file && (forbiddenName(file) ?? (JOURNAL_FILES.has(file) && (everybody ??= isPublic()) ? JOURNAL_KIND : null));
    if (kind) named.set(file, kind);
  }
  // B: a soft name push.allow_names matches is no finding; a hard one stays, and says the mask cannot apply
  const notes = new Map();
  for (const [file] of named) {
    const mask = maskOf(file);
    if (mask && nameIsSoft(file)) named.delete(file);
    else if (mask) notes.set(file, `push.allow_names ${mask} never allows a name that is a secret by itself`);
    if (named.get(file) === JOURNAL_KIND) notes.set(file, JOURNAL_NOTE);
  }
  const versions = named.size ? rangeVersions(git, range, LOG) : new Map();
  for (const [file, kind] of named) {
    // #44: a version the remote tip holds at that path is on the remote already
    const open = (versions.get(file) ?? []).filter((v) => v.blob !== baseBlob(file)).map((v) => ({ ...v, fp: scanFingerprint(file, kind, v.blob) })).filter((v) => !isAllowed(v.fp, nameIsSoft(file)));
    if (versions.has(file) && !open.length) continue;
    for (const v of open) if (fingerprints && !fingerprints.has(v.fp)) fingerprints.set(v.fp, { commit: v.commit, file: maskOutput(file), kind });
    add(file, kind, notes.get(file));
  }
  // #43: the masks are read from the remote branch, so a clean push that adds one would hand it to the next push: a
  // range whose turbo config, as the remote branch will have it after this push, adds a mask to push.allow_names is a
  // finding of its own until the owner allows it or pushes it, bound to the masks it adds and to the remote branch's
  // commit it adds them to: an allow covers that one push, never a mask the owner dropped since and a lane adds again.
  // Dropping masks adds nothing. The candidates are every path whose content differs between the remote tip and sha
  // (one tree diff; F2 of the read of #43): a merge can take an older config from a parent without any commit of the
  // range showing that file, and the next push would read the masks from it.
  const changed = splitZ(git(['diff', '--name-only', '-z', '--no-renames', '--no-relative', '--no-ext-diff', base, sha], { encoding: 'buffer' }));
  for (const file of new Set(changed.names)) {
    if (!TURBO_CONFIG_RE.test(file)) continue;
    const before = masksAt(git, base, file);
    const added = masksAt(git, sha, file).filter((m) => !before.includes(m));
    if (!added.length) continue;
    const fp = scanFingerprint(file, WIDENED, `${commitOf(git, base) ?? base}\n${added.join('\n')}`);
    if (isAllowed(fp, true)) continue;
    if (fingerprints && !fingerprints.has(fp)) fingerprints.set(fp, { commit: sha, file: maskOutput(file), kind: WIDENED });
    add(file, WIDENED, `adds ${added.join(', ')}`);
  }
  // --text: a file git calls binary (a NUL byte, a -diff or binary attribute) is scanned as text, never skipped
  // each commit's patch starts with its sha on a line of its own (no hunk line starts with a hex digit)
  const patch = String(git(['log', '--format=%H', '-p', '--full-index', '--text', ...LOG, '--no-color', '--no-ext-diff', '--no-textconv', '--unified=0', '--src-prefix=a/', '--dst-prefix=b/', range]));
  // B1 of the read of 0.11.14: a merge's combined diff of such a file says only "Binary files differ", --text or not.
  // The file is read again against each parent with a diff of two trees, which honours --text: a line of the merge's
  // version is added when every parent's diff adds it, and goes through the rules like any added line. A merge git
  // cannot show that way (no two parents, or still binary) is refused with no fingerprint: pushed by hand.
  const binaryMerge = (id, name, blob) => {
    const sides = id && name ? parentsOf(id) : [];
    let own = null;
    for (const p of sides) {
      const lines = addedLines(String(git(['diff', '--text', '--no-color', '--no-ext-diff', '--no-textconv', '--unified=0', '--no-renames', '--no-relative', '--src-prefix=a/', '--dst-prefix=b/', p, id, '--', `:(top,literal)${name}`])));
      if (!lines) return add(name, BINARY_MERGE.kind);
      own = own ? new Map([...own].filter(([n, text]) => lines.get(n) === text)) : lines;
    }
    if (sides.length < 2) return add(name ?? BINARY_MERGE.file, BINARY_MERGE.kind);
    for (const [n, text] of own) {
      secrets(name, name, text, id, n);
      added(id, name, blob, n, text);
      if (LFS_POINTER_RE.test(text.replace(/\r$/, ''))) add(name, LFS_KIND);
    }
  };
  let file = null;
  let inHunk = false;
  let commit = null;
  let lineNo = 0;
  // the path of a combined diff's header (diff --cc <path>, diff --combined <path>), null under any other header
  let combined = null;
  // #44: a hunk line starts with one mark per parent (@@ for one parent, @@@ for two): + not in that parent, - in it
  // but not in the commit, a space in both
  let marks = 1;
  // the version of the file the commit makes: the last id of its index line (one id per parent before it)
  let blob = null;
  for (const line of patch.split('\n')) {
    if (SHA_RE.test(line)) {
      commit = line;
      file = null;
      inHunk = false;
      combined = null;
    } else if (line.startsWith('diff ')) {
      // any header form (diff --git, diff --cc, diff --combined) starts a new file
      file = null;
      inHunk = false;
      blob = null;
      const cc = /^diff --(?:cc|combined) (.+)$/.exec(line.replace(/\r$/, ''));
      combined = cc ? unquotePath(cc[1]) : null;
    } else if (!inHunk && line.startsWith('index ')) {
      blob = /\.\.([0-9a-f]{40,64})(?: |$)/.exec(line.trimEnd())?.[1] ?? null;
    } else if (!inHunk && line.startsWith('Binary files ')) {
      // B1: a merge's file git calls binary; under any other header (--text should never let one through) it cannot
      // be read at all
      binaryMerge(combined ? commit : null, combined, blob);
    } else if (!inHunk && line.startsWith('+++ ')) {
      // git ends an unquoted path that holds a space with a tab; a real trailing tab would have been quoted
      const name = line.slice(4).replace(/\r$/, '').replace(/\t$/, '');
      file = name === '/dev/null' ? null : unquotePath(name).replace(/^b\//, '');
    } else if (line.startsWith('@@')) {
      inHunk = true;
      // the first line of the new side (@@ -a,b +c,d @@; @@@ -a,b -c,d +e,f @@@ for a merge of two)
      const head = /^(@{2,}) .*?\+(\d+)(?:,\d+)? @{2,}/.exec(line);
      marks = head ? head[1].length - 1 : 1;
      lineNo = Number(head?.[2] ?? 0);
    } else if (inHunk && file) {
      // (an empty line of both sides, which diff.suppressBlankEmpty writes without its marks)
      if (!line) lineNo += 1;
      const mark = line.slice(0, marks);
      // a removed line, or none at all ("\ No newline at end of file")
      if (mark.length < marks || /[^ +]/.test(mark)) continue;
      // a line of the commit, added when no parent has it
      if (/^\++$/.test(mark)) {
        const text = line.slice(marks);
        secrets(file, file, text, commit, lineNo);
        added(commit, file, blob, lineNo, text);
        // a Git LFS pointer: the content it stands for is not in the range, so it cannot be scanned
        if (LFS_POINTER_RE.test(text.replace(/\r$/, ''))) add(file, LFS_KIND);
      }
      lineNo += 1;
    }
  }
  privateKeys();
  // commit messages are pushed too: each one against the same rules, named by its commit
  for (const entry of String(git(['log', '-z', '--no-show-signature', '--format=%H%n%B', range])).split('\0')) {
    const [id, ...body] = entry.replace(/^\n+/, '').split('\n');
    if (!SHA_RE.test(id)) continue;
    body.forEach((text, i) => secrets('(commit message)', `(commit message ${short(id)})`, text, id, i + 1, false));
  }
  const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return [...found.values()].sort((a, b) => order(a.file, b.file) || order(a.kind, b.kind));
}

// v0.13.0: a journal of the leading session on its way into a repository everybody can read.
const JOURNAL_KIND = 'forbidden name in a public repository';
const JOURNAL_NOTE = "the repository is public and the journal may hold the user's words; the commits keep it even after it is moved out, so make the repository private, or let the user decide to publish it";

// B1 of the read of 0.11.14: the lines a diff of two trees adds to its one file, as new-side line number -> text;
// null when git shows the file as binary even so.
function addedLines(patch) {
  const out = new Map();
  let inHunk = false;
  let n = 0;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff ')) inHunk = false;
    else if (!inHunk && line.startsWith('Binary files ')) return null;
    else if (line.startsWith('@@')) {
      inHunk = true;
      n = Number(/^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line)?.[1] ?? 0);
    } else if (inHunk && line.startsWith('+')) out.set(n++, line.slice(1));
    else if (inHunk && line.startsWith(' ')) n += 1;
  }
  return out;
}

// #43: each version of each file the commits of range add or change, as the scan reads them (log: its flags, #44 a
// combined diff): path -> [{ commit, blob }], a blob once (the newest commit that has it, as git log lists them first).
function rangeVersions(git, range, log) {
  const out = new Map();
  let commit = null;
  for (const line of String(git(['log', '--format=%H', '--raw', '--no-abbrev', ...log, '--diff-filter=d', range])).split('\n')) {
    if (SHA_RE.test(line)) commit = line;
    // :<old mode> <new mode> <old blob> <new blob> <status>\t<path, C-quoted when it must be>; a merge's line has one
    // more colon, mode, blob and status letter per parent, the commit's own blob last (#44)
    const m = /^:+(?:[0-7]{6} )+(?:[0-9a-f]+ )*([0-9a-f]+) [A-Z]+\d*\t(.+)$/.exec(line);
    if (!m || !commit) continue;
    const file = unquotePath(m[2]);
    const list = out.get(file) ?? [];
    if (!list.some((v) => v.blob === m[1])) list.push({ commit, blob: m[1] });
    out.set(file, list);
  }
  return out;
}

// #44: path -> blob id of every file in rev's tree, by the path from the repository root (a submodule is no blob; a
// path that is not UTF-8 is left out, so a version of it is never taken for one the remote holds).
function treeBlobs(git, rev) {
  const out = new Map();
  for (const entry of splitZ(git(['ls-tree', '-r', '-z', '--full-tree', rev], { encoding: 'buffer' })).names) {
    const m = /^[0-7]{6} blob ([0-9a-f]+)\t([\s\S]+)$/.exec(entry);
    if (m) out.set(m[2], m[1]);
  }
  return out;
}

// v0.13.5: those of the blobs that hold what every private key's header does; git reads them all in a few calls, as many ids in
// each as a command line of Windows takes.
const GREP_IDS = 400;
function headerBlobs(git, blobs) {
  const out = new Set();
  for (let i = 0; i < blobs.length; i += GREP_IDS) {
    try {
      for (const id of String(git(['grep', '-l', '-a', '-F', '--full-name', '--no-color', '--no-recurse-submodules', '-e', 'PRIVATE KEY-----', '-e', 'PRIVATE KEY BLOCK-----', ...blobs.slice(i, i + GREP_IDS)])).split(/\r?\n/)) out.add(id.trim());
    } catch (e) {
      // 1: none of them
      if (e.status !== 1) throw e;
    }
  }
  return out;
}

// #44: the lines of file as rev has it (a trailing \r dropped, as a fingerprint drops it); none when rev has no such
// file. every (v0.13.5): all of them in their order, not each once.
function linesAt(git, rev, file, every = false) {
  let text;
  try {
    text = String(git(['cat-file', 'blob', `${rev}:${file}`]));
  } catch (e) {
    if (e.status === 128) return every ? [] : new Set();
    throw e;
  }
  const lines = text.split('\n').map((l) => l.replace(/\r$/, ''));
  return every ? lines : new Set(lines);
}

// #43, B: push.allow_names as the remote branch has it before the range (base: its tip as just fetched, pinned to a
// commit), never as this checkout or a commit of the range has it, so a lane that edits the config gains nothing from
// its own commits. -> { masks: [{ mask, re }], note }: none when the branch has no turbo config or no key; none, with
// the reason in note, when the file or the key cannot be read as a list of masks.
const CONFIG_REL = '.planning/turbo/config.json';
export function baseAllowNames(git, base) {
  let text;
  try {
    // ./ : the project's own config, relative to the project root git runs in
    text = String(git(['cat-file', 'blob', `${base}:./${CONFIG_REL}`], { asSent: true }));
  } catch (e) {
    // 128: no such file on the branch
    if (e.status === 128) return { masks: [], note: null };
    throw e;
  }
  try {
    const list = checkAllowNames(JSON.parse(text.replace(/^﻿/, ''))?.push?.allow_names);
    return { masks: list.map((mask) => ({ mask, re: maskRegExp(mask) })), note: null };
  } catch (e) {
    return { masks: [], note: `push.allow_names on the remote branch is not used: ${firstLine(e)}` };
  }
}

// #43: a turbo config anywhere in the repository (the project's own, or a nested project's), and the masks of its
// push.allow_names at rev, by the path from the repository root: none when the file is missing at rev or holds no list
// of masks (then it hands no mask to a later push either).
const TURBO_CONFIG_RE = /(?:^|\/)\.planning\/turbo\/config\.json$/;
const WIDENED = 'push.allow_names widened';
function masksAt(git, rev, file) {
  let text;
  try {
    text = String(git(['cat-file', 'blob', `${rev}:${file}`]));
  } catch (e) {
    if (e.status === 128) return [];
    throw e;
  }
  try {
    return checkAllowNames(JSON.parse(text.replace(/^﻿/, ''))?.push?.allow_names);
  } catch {
    return [];
  }
}

// "a.log (forbidden name *.log), c.mjs (github token)": at most five, then how many more; a finding's note after its
// kind
export function listFindings(findings) {
  const shown = findings.slice(0, 5).map((f) => `${f.file} (${f.kind}${f.note ? `; ${f.note}` : ''})`).join(', ');
  return findings.length > 5 ? `${shown} and ${findings.length - 5} more` : shown;
}

// #43, C: a refused push held its phase (after a merge: the slot, and every phase waiting for it) with only a log line
// and a notification. The owner's card for one refusal, in the run's language: plain words in the question, the context
// and the options; where each hit is (names, line numbers, counts, the refusal id) and the commands in details, never a
// value. Held (keepRunning): it writes no lane status and holds nothing itself; the push record names it (card) until
// the refusal ends.
// The read of #43 (F1, F4, F5) and the owner's rulings on it: the pane and Telegram show the question, the context and
// the options, never the details, so the context names the first paths and kinds itself (in backticks: a path is the
// owner's to open, never jargon) and says that turbo-run push-allow lists them all. The hand push is the recommended
// option: publication cannot be undone, and the card exists because something looks like a secret. The allow option
// (allow: true, acted on at the answer by lib/answers.mjs) is there only when the allow clears the whole refusal (F4:
// else it promised a push that did not come): every finding has a fingerprint, and no hit is a file named as a secret
// or a line in a secret's exact form, which no one-click allow ever covers (hardHits: turbo-run push-allow at a
// terminal, or the hand push).
// Otherwise the card is the owner's own action, the hand push. When it holds a soft name (a log, *.env), the allow option names
// push.allow_names, so a project that keeps them on purpose is not asked again at every phase (F5).
const PUSH_CARD = {
  en: {
    header: 'Push',
    question: (phase) => `Turbo did not push the work of phase ${phase}: the commits hold files or lines its secret scan stops`,
    counts: { names: (n) => `${n} file${n === 1 ? '' : 's'} with a name turbo never pushes itself`, lines: (n) => `${n} line${n === 1 ? '' : 's'} that look${n === 1 ? 's' : ''} like a secret`, widened: () => 'a change of the settings that would let more files through by their name', others: (n) => `${n} other finding${n === 1 ? '' : 's'} only a push by hand can clear` },
    // a dash before the paths, never a colon: "a token: <path>" would read as a credential and be masked
    context: (phase, counts, where, more) => `Nothing was pushed, so the phases waiting for this one wait too. The scan found ${counts}${where ? ` — ${where}` : ''}${more ? ` and ${more} more` : ''}. \`turbo-run push-allow ${phase}\` lists them all, never their content.`,
    hard: ' Nothing named or shaped like a secret is allowed from this card: check it, then use that command at a terminal, or push by hand.',
    allow: { label: 'Allow these and push', description: (phase) => `I checked every file and line the scan found (\`turbo-run push-allow ${phase}\` lists them) and they may go out: turbo allows exactly these and pushes at its next check.` },
    allowNames: ' A project that keeps such files in git on purpose lists them in `push.allow_names` of `.planning/turbo/config.json` on the remote branch, and turbo stops asking for them.',
    hand: { label: 'I will push it myself', description: 'I clean what needs it and push by hand; turbo notices the push and goes on.' },
    action: 'check the files the scan names, clean them, and push the branch by hand; turbo notices the push and goes on',
    journal: ' The repository is public and the journal may hold your words; the commits keep it even after it is moved out.',
    journalAction: 'make the repository private, or decide to publish the journal of this project, then push the branch by hand; turbo notices the push and goes on',
  },
  ru: {
    header: 'Отправка',
    question: (phase) => `Turbo не отправил работу фазы ${phase}: в коммитах есть файлы или строки, которые останавливает проверка на секреты`,
    counts: { names: (n) => `файлов с именем, которое turbo сам не отправляет: ${n}`, lines: (n) => `строк, похожих на секрет: ${n}`, widened: () => 'изменение настроек, которое пропустило бы больше файлов по имени', others: (n) => `других находок, которые снимает только ручная отправка: ${n}` },
    context: (phase, counts, where, more) => `Ничего не отправлено, и фазы, которые ждут эту, тоже ждут. Проверка нашла: ${counts}${where ? ` — ${where}` : ''}${more ? ` и ещё ${more}` : ''}. \`turbo-run push-allow ${phase}\` покажет их все, без содержимого.`,
    hard: ' Секрет по имени или по виду с этой карточки не разрешается: проверьте и разрешите этой командой в терминале или отправьте вручную.',
    allow: { label: 'Разрешить и отправить', description: (phase) => `Я проверил каждый файл и строку, которые нашла проверка (\`turbo-run push-allow ${phase}\` покажет их все), их можно отправлять: turbo разрешит именно их и отправит при следующей проверке.` },
    allowNames: ' Если проект намеренно хранит такие файлы в git, перечислите их в `push.allow_names` файла `.planning/turbo/config.json` на удалённой ветке, и turbo перестанет о них спрашивать.',
    hand: { label: 'Отправлю сам', description: 'Я исправлю что нужно и отправлю вручную; turbo заметит отправку и продолжит.' },
    action: 'проверьте файлы, которые назвала проверка, исправьте их и отправьте ветку вручную; turbo заметит отправку и продолжит',
    journal: ' Репозиторий открыт всем, а в журнале могут быть ваши слова; в коммитах он останется, даже если его убрать.',
    journalAction: 'сделайте репозиторий закрытым или решите опубликовать журнал проекта, затем отправьте ветку вручную; turbo заметит отправку и продолжит',
  },
};
// v0.13.0 (lib/lead.mjs): the card where Claude leads the project: what the scan found is looked at together in the
// project's chat, no command named. The details below the card keep the commands: only Claude reads those.
const LEAD_PUSH_CARD = {
  en: overlay(PUSH_CARD.en, {
    context: (phase, counts, where, more) => `Nothing was pushed, so the phases waiting for this one wait too. The scan found ${counts}${where ? ` — ${where}` : ''}${more ? ` and ${more} more` : ''}. Claude shows you the whole list in the project's chat.`,
    hard: ' Nothing named or shaped like a secret is allowed from this card: look at it together with Claude, or push by hand.',
    allow: { description: () => 'I checked every file and line the scan found and they may go out: turbo allows exactly these and pushes at its next check.' },
    allowNames: " A project that keeps such files in git on purpose: tell Claude in the project's chat, and turbo stops asking for them.",
  }),
  ru: overlay(PUSH_CARD.ru, {
    context: (phase, counts, where, more) => `Ничего не отправлено, и фазы, которые ждут эту, тоже ждут. Проверка нашла: ${counts}${where ? ` — ${where}` : ''}${more ? ` и ещё ${more}` : ''}. Весь список Claude покажет в чате проекта.`,
    hard: ' Секрет по имени или по виду с этой карточки не разрешается: посмотрите на него вместе с Claude или отправьте вручную.',
    allow: { description: () => 'Я проверил каждый файл и строку, которые нашла проверка, их можно отправлять: turbo разрешит именно их и отправит при следующей проверке.' },
    allowNames: ' Если проект намеренно хранит такие файлы в git, скажите об этом Claude в чате проекта, и turbo перестанет о них спрашивать.',
  }),
};
const CARD_NAMES = 4;
// the context's room, and the room of one path in it: the pane draws a card's context up to 400 characters
// (mod/hooks/view-model.mjs CARD_TEXT_MAX; lib/questions.mjs keeps 600, Telegram up to its 4000)
const CARD_CONTEXT_MAX = 400;
const CARD_PATH_MAX = 120;

// #43: the hits of a refused record that no one-click allow covers (the rulings on the read of #43): a file whose name
// marks it as a secret (the guard's hard names: an environment file, a session, a database, a credential store, a key
// or a certificate), and a line a hard secret rule matched (lineRuleIsSoft: every rule but the credential assignment).
// Only turbo-run push-allow at a terminal, which lists them first, allows them.
export const hardHits = (rec) => allowableHits(rec).filter((l) => (Number.isInteger(l.line) ? !lineRuleIsSoft(l.kind) : String(l.kind).startsWith('forbidden name ') && !nameIsSoft(l.file)));

// #43, C: writes the card for the refused record rec of phase (askOwner) -> its id. Throws what askOwner throws.
export function raisePushCard(root, phase, rec, { lang = 'en', lead = leadsAt(root), now = new Date() } = {}) {
  const L = (lead ? LEAD_PUSH_CARD : PUSH_CARD)[lang === 'ru' ? 'ru' : 'en'];
  const hits = allowableHits(rec);
  const findings = Array.isArray(rec.findings) ? rec.findings : [];
  const others = findings.filter((f) => !hits.some((l) => l.file === f.file && l.kind === f.kind));
  const lineHits = hits.filter((l) => Number.isInteger(l.line));
  const names = new Set(findings.filter((f) => String(f.kind).startsWith('forbidden name ') && !others.includes(f)).map((f) => f.file)).size;
  const widened = findings.some((f) => f.kind === WIDENED);
  const counts = [names && L.counts.names(names), lineHits.length && L.counts.lines(lineHits.length), widened && L.counts.widened(), others.length && L.counts.others(others.length)].filter(Boolean).join('; ');
  // the technical lines: per kind the paths (and line numbers) it was found at, the first CARD_NAMES, then how many
  // more; the kind after them in brackets ("token: <path>" would read as a credential and be masked)
  const byKind = new Map();
  for (const l of hits) byKind.set(l.kind, [...new Set([...(byKind.get(l.kind) ?? []), hitName(l)])]);
  const listed = (where) => `${where.slice(0, CARD_NAMES).join(', ')}${where.length > CARD_NAMES ? ` and ${where.length - CARD_NAMES} more` : ''}`;
  const hard = hardHits(rec);
  const allow = hits.length > 0 && !others.length && !hard.length;
  // F1: the visible paths, grouped by kind as in the details, the findings no fingerprint covers included; a widened
  // config with the masks it adds. As many as the context's room takes, the first always (cut to CARD_PATH_MAX).
  // a path and a kind are the owner's to read as they are (accounts.json is a kind), so both go in backticks
  const tick = (s) => `\`${String(s).replace(/[`\r\n]/g, '?')}\``;
  const groups = new Map(byKind);
  for (const f of others) groups.set(f.kind, [...new Set([...(groups.get(f.kind) ?? []), f.file])]);
  const entries = [...groups].flatMap(([kind, where]) => where.map((name) => ({ kind, name })));
  const masks = findings.find((f) => f.kind === WIDENED && f.note)?.note.replace(/^adds /, '');
  const render = (list) => {
    const byShownKind = new Map();
    for (const e of list) byShownKind.set(e.kind, [...(byShownKind.get(e.kind) ?? []), tick(e.name)]);
    return [...byShownKind].map(([kind, where]) => `${where.join(', ')} (${tick(kind)}${kind === WIDENED && masks ? `: ${tick(masks)}` : ''})`).join('; ');
  };
  const journals = hits.filter((l) => l.kind === JOURNAL_KIND).length;
  const tail = `${journals ? L.journal : ''}${hard.length > journals ? L.hard : ''}`;
  const contextOf = (n) => `${L.context(phase, counts, render(entries.slice(0, n)), entries.length - n)}${tail}`;
  if (entries.length) entries[0] = { ...entries[0], name: [...entries[0].name].length > CARD_PATH_MAX ? `${[...entries[0].name].slice(0, CARD_PATH_MAX - 1).join('')}…` : entries[0].name };
  let shown = Math.min(1, entries.length);
  while (shown < entries.length && [...contextOf(shown + 1)].length <= CARD_CONTEXT_MAX) shown += 1;
  // the commands first: a card keeps at most 12 lines of details
  const details = [
    `refusal ${rec.refusal}: commit ${short(rec.sha)} to ${rec.remote}/${rec.branch}`,
    ...(hits.length ? [`allow exactly these: turbo-run push-allow ${phase} ${rec.refusal}`] : []),
    `push by hand: git push ${rec.remote} ${rec.branch}`,
    ...(others.length ? [`by hand only: ${listFindings(others)}`] : []),
    ...[...byKind].map(([kind, where]) => `${listed(where)} (${kind}${where.length > 1 ? `, ${where.length}` : ''})`),
    ...findings.filter((f) => f.note).map((f) => `${f.file}: ${f.note}`),
  ];
  const push = { refusal: rec.refusal };
  const context = contextOf(shown);
  // F5: the standing way out for files kept on purpose under a soft name (logs; since v0.13.4 *.env)
  const kept = hits.some((l) => !Number.isInteger(l.line) && nameIsSoft(l.file));
  const allowOption = { label: L.allow.label, description: `${L.allow.description(phase)}${kept ? L.allowNames : ''}`, allow: true };
  const input = allow
    ? { question: L.question(phase), context, options: [L.hand, allowOption], recommended: 1, header: L.header, details, push }
    : { action: journals && journals === hits.length && !others.length ? L.journalAction : L.action, context, header: L.header, details, push };
  return askOwner(root, phase, input, { lang, now, keepRunning: true }).question.id;
}

// #01123 (seen live 2026-12-17: one HTTP 408 held a merged phase «waiting for the owner» for good): a fetch or a push the
// network cut short (createGit's transient) is tried again by the supervisor itself, RETRY_MINUTES after each failure
// (then every RETRY_EVERY_MINUTES), within each tick's budget like any request. The owner is told once, in words, at the
// first failed try that is RETRY_TELL_MINUTES or more after the first failure and the RETRY_TELL_TRIES-th try or later
// (the sixth, at 33 min): a network blip or a short outage of the remote is over by then, and the minimum of tries keeps
// a machine that slept through the pauses from telling after two tries. turbo goes on trying after that. The record
// keeps git's words (reason) and the retry: { tries, since (the first failure), next, told }.
const RETRY_MINUTES = [1, 2, 5, 10];
export const RETRY_EVERY_MINUTES = 15;
const RETRY_TELL_MINUTES = 30;
const RETRY_TELL_TRIES = 5;
const retryDelayMs = (tries) => (RETRY_MINUTES[tries - 1] ?? RETRY_EVERY_MINUTES) * 60000;
// a failed request the supervisor tries again by itself
export const retrying = (rec) => rec?.outcome === 'failed' && rec.retry !== null && typeof rec.retry === 'object';
// The lane's needs-owner reason once the owner was told (lib/merge.mjs; the pane draws it): what failed, that turbo
// keeps trying, what to do; never git's words, which stay in the record, the log and turbo-run view --json.
const STUCK_LINE = {
  en: (r) => `the push of phase ${r.phase} to ${r.remote} keeps failing on the network; turbo keeps trying every ${RETRY_EVERY_MINUTES} min. Check the network, or push by hand: git push ${r.remote} ${r.branch}; turbo notices it`,
  ru: (r) => `отправка фазы ${r.phase} в ${r.remote} не проходит из-за сети; turbo продолжает пробовать каждые ${RETRY_EVERY_MINUTES} мин. Проверьте сеть или отправьте вручную: git push ${r.remote} ${r.branch}; turbo это заметит`,
};
export const stuckLine = (rec, lang = 'en') => STUCK_LINE[lang === 'ru' ? 'ru' : 'en']({ phase: rec.phase, remote: rec.remote || 'origin', branch: rec.branch || '<branch>' });

// The lane's ask (spec §6, S2). point: 'wave' (after a wave; after-wave mode only), 'phase' (the end of a phase) or
// null (after a CI fix, a plan that pushes). The same head asked again keeps its request, unless that request
// ended without a push (a request the supervisor tries again, #01123, has not ended) or, since v0.13.2, its CI ended
// without a verdict in time: asked again, it was «already requested» for good. again (lib/merge.mjs, the owner's resume of
// a merged phase): a new request whatever became of the last one.
export function requestPush({ root, phase, point = null, settings, git, now = new Date(), newId = randomUUID, again = false }) {
  if (settings.mode === 'off') return { code: 0, line: 'push off: nothing requested (push.mode in .planning/turbo/config.json)' };
  if (point === 'wave' && settings.mode !== 'after-wave') return { code: 0, line: `push ${settings.mode}: nothing requested at a wave` };
  // the branch and its tip, pinned now: the supervisor pushes exactly this commit to exactly this branch (a detached
  // HEAD is asked for too, and refused by the supervisor with its reason)
  const branch = currentBranch(git);
  const head = commitOf(git, branch ? `refs/heads/${branch}` : 'HEAD');
  if (!head) return { code: 0, line: 'nothing to push: no commit yet' };
  const prev = readJson(requestFile(root, phase), null);
  const rec = readJson(recordFile(root, phase), null);
  const timedOut = rec?.lastPush?.requestId === rec?.requestId && rec?.lastPush?.ci?.state === 'timeout';
  if (!again && validRequest(prev) && prev.head === head && prev.branch === branch && (rec?.requestId !== prev.id || (rec.outcome === 'pushed' && !timedOut) || retrying(rec))) {
    return { code: 0, request: prev, line: `push already requested: ${short(head)}` };
  }
  // the owner's resume after «I will push it myself»: a card already answered asks nothing more, so the same refusal is
  // asked on a new one; the waves of a phase, which push again by themselves, leave the answer alone. The card may be the
  // one of another phase refused for the same (sameAs)
  if (again) {
    const at = rec?.sameAs ?? phase;
    const holder = at === phase ? rec : readJson(recordFile(root, at), null);
    if (holder?.card && !readQuestions(root, at).some((q) => q.id === holder.card && q.state === 'open')) writeJsonAtomic(recordFile(root, at), { ...holder, card: undefined });
  }
  const request = { id: newId(), phase: String(phase), branch, head, at: now.toISOString() };
  writeJsonAtomic(requestFile(root, phase), request);
  return { code: 0, request, line: `push requested: ${short(head)} (the supervisor pushes it at its next check)` };
}

const FETCH_TIMEOUT_MS = 120000;
// checks a request waits while the checkout is on a detached HEAD (a rebase) before it fails
const DETACHED_CHECKS = 5;
// a pre-push hook slower than this fails the push; with the fetch, a tick stays inside the daemon's heartbeat window
const PUSH_TIMEOUT_MS = 300000;
const PHASE_ID = /^[A-Za-z0-9._-]+$/;
const REQUEST_RE = /^p(.+)-push-request\.json$/;
const RECORD_RE = /^p(.+)-push\.json$/;
const firstLine = (e) => String(e?.message ?? e).split(/\r?\n/)[0].slice(0, 300);

// The phases that have a run file matching re.
function phasesWith(root, re) {
  let names = [];
  try {
    names = fs.readdirSync(runDir(root));
  } catch {
    return [];
  }
  return names.map((n) => re.exec(n)?.[1]).filter((p) => p && PHASE_ID.test(p)).sort();
}

// turbo's own push of this very commit, whichever phase asked for it (its lastPush), or null.
const pushOf = (root, sha) => phasesWith(root, RECORD_RE).map((p) => readJson(recordFile(root, p), null)?.lastPush).find((lp) => lp?.sha === sha && lp.repo) ?? null;

// #22: a refusal tells the owner to push by hand once the files are clean. Whether the remote branch holds the refused
// commit since is read at every check from this checkout's remote-tracking branch (a hand push from here moves it), and
// fetched at most every HAND_FETCH_MS per phase (a push from elsewhere). Nothing is scanned, pushed or recorded here: a
// failed fetch is logged and the refusal stays as it is.
const HAND_FETCH_MS = 2 * 60 * 1000;
// The version of the scan rules a refusal records (scan): 2 since 0.11.7 (#20 .env templates, #21 merges against their
// first parent), 3 since 0.11.14 (#43: forbidden names have fingerprints and push.allow_names; #44: merges against
// every parent, what the remote tip holds is no finding, a credential in a code file needs a literal), 4 since v0.13.2
// (what 0.11.16 changed for prose and built templates, which kept the number, and the hunt of 2026-12-24: fallbacks,
// camelCase keys, more key names and token shapes, UTF-16, made-up test values), 5 since v0.13.5 (a private key is named by
// its body, no more by its header line, and found when the body alone is new); none is 1. A refusal under an older version is
// scanned again, never only checked for a hand push.
const SCAN_RULES = 5;
// H4-11 of the hunt of 2026-12-24: phases merged one after another push the same commits, so one line the scan stopped gave a
// card and a notice per phase, all of one refusal id. The phase that asks already: another one refused for the same findings
// on the same branch, whose record names its card (also once that card is answered: the refusal stands until it is pushed);
// null when there is none. The one allow lets go of the finding for every phase, since each is scanned again after it.
function cardHolder(root, phase, rec) {
  const same = (x) => JSON.stringify([x.refusal, x.remote, x.branch, x.findings]);
  return phasesWith(root, RECORD_RE).find((p) => {
    const other = p === String(phase) ? null : readJson(recordFile(root, p), null);
    return other?.outcome === 'refused' && Boolean(other.card) && same(other) === same(rec);
  }) ?? null;
}
// #01123: a failed request is checked the same way; one the supervisor tries again (fetch false) only by this checkout's
// remote-tracking branch, since its next try fetches anyway.
const handFetched = new WeakMap();
const handFetchTold = new WeakMap();
function pushedByHand(ctx, git, phase, req, now, pace, { fetch = true } = {}) {
  const { remote } = ctx.config.push;
  if (req.branch === null) return false;
  const base = `refs/remotes/${remote}/${req.branch}`;
  const holds = () => {
    try {
      git(['merge-base', '--is-ancestor', req.head, base]);
      return true;
    } catch (e) {
      // 1: not on it; 128: no such ref or commit here
      if (e.status !== 1 && e.status !== 128) throw e;
      return false;
    }
  };
  if (holds()) return true;
  if (!fetch) return false;
  let last = handFetched.get(ctx);
  if (!last) handFetched.set(ctx, (last = new Map()));
  if (now.getTime() - (last.get(String(phase)) ?? -Infinity) < HAND_FETCH_MS || !pace.beat()) return false;
  last.set(String(phase), now.getTime());
  // #01123: a failed request is checked for good, and its fetch may fail for the same reason every time (credentials, a
  // missing ref): each reason is logged once per phase while it lasts
  let told = handFetchTold.get(ctx);
  if (!told) handFetchTold.set(ctx, (told = new Map()));
  try {
    git(['fetch', '--quiet', '--no-tags', remote, `+refs/heads/${req.branch}:${base}`], { timeout: FETCH_TIMEOUT_MS });
  } catch (e) {
    const why = firstLine(e);
    if (told.get(String(phase)) !== why) ctx.deps.log(`push p${phase}: checking for a hand push of ${short(req.head)}: git fetch ${remote} ${maskOutput(req.branch)} failed: ${why}`);
    told.set(String(phase), why);
    return false;
  }
  told.delete(String(phase));
  return holds();
}

// One request: branch, the pinned sha, fetch, ancestor check, scan, push. Every failure is recorded on the request and
// notified once: a git call that timed out or a broken repository included, so a waiting lane reads the real cause
// and the request is never retried silently every tick (the lane's next request tries again). #01123: a fetch or a
// push the network cut short is the exception: tried again on a schedule and told only past a bound (RETRY_MINUTES);
// until a try is due, and for any other failure, the request is only checked for a push by hand, as a refusal is.
// pace: the tick's budget, its heartbeat and the time left in the heartbeat window (pushTick). A request that finds
// the budget used before its scan or its push waits for the next tick, where it goes first and is not stopped again.
async function handleRequest(ctx, phase, now, pace = FREE_PACE) {
  const { root, deps } = ctx;
  const { remote, ci } = ctx.config.push;
  const req = readJson(requestFile(root, phase), null);
  const prev = readJson(recordFile(root, phase), null);
  // a refused request is scanned again once the owner's allow file changed (turbo-run push-allow), and when its refusal
  // was made under older scan rules (SCAN_RULES)
  const allow = readAllowed(root);
  const older = prev?.outcome === 'refused' && !((prev.scan ?? 1) >= SCAN_RULES);
  // v0.13.2: a refusal asked on another phase's card (sameAs) is scanned again once no phase holds such a card any more
  const orphan = prev?.outcome === 'refused' && prev.sameAs !== undefined && cardHolder(root, phase, prev) === null;
  const rescan = prev?.outcome === 'refused' && ((prev.allowSeen ?? '') !== allow.stamp || older || orphan);
  if (!validRequest(req)) return;
  // #01123: a request the network failed, tried again once its next try is due (a try the budget deferred too)
  const mine = prev?.requestId === req.id;
  const retry = mine && retrying(prev) ? prev.retry : null;
  const due = retry !== null && !(now.getTime() < Date.parse(retry.next));
  // #22: a refusal the allow file did not touch is only checked for the owner's hand push; #01123: so is a failed
  // request, until its next try is due; v0.13.2: so is a diverged one (the owner merged the remote branch and pushed, as
  // they are told: the phase stayed held for good)
  const handCheck = mine && ((prev.outcome === 'refused' && !rescan) || prev.outcome === 'diverged' || (prev.outcome === 'failed' && !due));
  if (mine && !rescan && !handCheck && !due) return;
  // every git call ends inside the heartbeat window
  const git = (args, opts = {}) => deps.git(args, { ...opts, timeout: pace.limit(opts.timeout ?? GIT_TIMEOUT_MS) });
  const at = now.toISOString();
  // the latest request's outcome; lastPush (the last push and its CI watch) is carried over until the next push
  const record = (outcome, fields, lastPush = prev?.lastPush) => {
    writeJsonAtomic(recordFile(root, phase), { requestId: req.id, phase: String(phase), remote, at, outcome, ...fields, ...(lastPush ? { lastPush } : {}) });
    deps.log(`push p${phase}: ${fields.already ? 'already pushed' : outcome}${fields.sha ? ` ${short(fields.sha)}` : ''}${fields.reason ? `: ${fields.reason}` : ''}`);
    // #43: the last refusal's card goes once that refusal is over (pushed, failed, diverged, or another refusal)
    if (prev?.card && fields.card !== prev.card) closeCard(prev.card);
  };
  const closeCard = (id) => {
    try {
      dropLaneQuestions(root, phase, { ids: [id] });
    } catch (e) {
      deps.log(`push p${phase}: the owner's card ${id} of an earlier refusal was not closed: ${firstLine(e)}`);
    }
  };
  // #43: the card of a refusal ({ card } or, when it could not be written, { cardError }, told once per reason); v0.13.2:
  // { sameAs } when another phase's card asks about the same one
  const pushCard = (rec) => {
    const holder = cardHolder(root, phase, rec);
    if (holder !== null) return { sameAs: holder };
    try {
      return { card: raisePushCard(root, phase, rec, { lang: ctx.config.lang, now }) };
    } catch (e) {
      const why = firstLine(e);
      if (why !== prev?.cardError) deps.log(`push p${phase}: the owner's card for refusal ${rec.refusal} was not written: ${why}`);
      return { cardError: why };
    }
  };
  if (handCheck) {
    if (pushedByHand(ctx, git, phase, req, now, pace, { fetch: retry === null })) record('pushed', { branch: maskOutput(req.branch), sha: req.head, already: true });
    // a card that could not be written at the refusal (its phase's questions were locked, say) is tried again
    else if (prev.outcome === 'refused' && !prev.card && prev.sameAs === undefined) writeJsonAtomic(recordFile(root, phase), { ...prev, cardError: undefined, ...pushCard(prev) });
    return;
  }
  const resumed = prev?.deferred?.requestId === req.id;
  // the owner's push-allow since the refusal: told once its scan ran (below), also after a tick that deferred it before
  // the scan; N4 of the re-review of ee5ae0e: a tick that told it and then deferred the push marks the deferral told,
  // and the resumed tick tells nothing again
  const allowChanged = prev?.requestId === req.id && prev.outcome === 'refused' && (prev.allowSeen ?? '') !== allow.stamp;
  if (prev?.requestId === req.id && !resumed && older && !allowChanged) {
    deps.log(`push p${phase}: the refusal of ${short(req.head)} was made under older scan rules; scanning it again`);
  }
  let told = resumed && prev.deferred.told === true;
  const waits = (before) => {
    if (resumed || pace.budgetLeft()) return false;
    writeJsonAtomic(recordFile(root, phase), { ...(prev || {}), deferred: { requestId: req.id, at, ...(told ? { told: true } : {}) } });
    deps.log(`push p${phase}: ${short(req.head)} waits for the next tick before ${before}`);
    return true;
  };
  // transient (#01123): a fetch or a push the network cut short, tried again at the next due time; told once, in words
  // (pushStuck), past the bound. Any other failure is told at once, with git's words, and waits for the owner.
  const failed = (reason, fields = {}, transient = false) => {
    if (!transient) {
      record('failed', { ...fields, reason });
      return deps.notify('pushFailed', { phase: String(phase), error: reason, ...(mergeWaits(root, phase) ? { remote, branch: maskOutput(req.branch ?? ''), held: 'yes' } : {}) });
    }
    const tries = (Number(retry?.tries) || 0) + 1;
    const since = Number.isFinite(Date.parse(retry?.since)) ? retry.since : at;
    const minutes = Math.floor((now.getTime() - Date.parse(since)) / 60000);
    const tell = retry?.told !== true && tries >= RETRY_TELL_TRIES && minutes >= RETRY_TELL_MINUTES;
    // the pause counts from the end of this try (the tick's whole minutes so far): a fetch that hung to its time limit
    // is never tried again at once
    const next = new Date(now.getTime() + Math.floor((pace.spent?.() ?? 0) / 60000) * 60000 + retryDelayMs(tries)).toISOString();
    record('failed', { ...fields, reason, retry: { tries, since, next, ...(tell || retry?.told === true ? { told: true } : {}) } });
    deps.log(`push p${phase}: the network failed (try ${tries}, failing for ${minutes} min); the supervisor tries again at ${next}${tell ? '; the owner is told' : ''}`);
    return tell ? deps.notify('pushStuck', { phase: String(phase), remote, branch: fields.branch, minutes, tries }) : undefined;
  };
  // exactly the commit and the branch the lane asked for: a later HEAD (the next wave, untested) is never pushed
  const ref = req.branch;
  const sha = req.head;
  if (ref === null) return failed('HEAD is detached; turbo pushes a branch only');
  // git gets the branch as it is; records, logs and notifications get it masked like any other text from git
  const branch = maskOutput(ref);
  let step = 'reading the branch';
  let repo = null;
  try {
    const current = currentBranch(git);
    if (current === null) {
      // a lane in the middle of a rebase: the pinned sha and the ancestor check keep the push safe, so the request
      // waits a few checks for the branch to come back before it fails
      const checks = (prev?.detached?.requestId === req.id ? prev.detached.checks : 0) + 1;
      if (checks < DETACHED_CHECKS) {
        writeJsonAtomic(recordFile(root, phase), { ...(prev || {}), detached: { requestId: req.id, checks } });
        deps.log(`push p${phase}: ${short(sha)} waits, the checkout is on a detached HEAD (check ${checks} of ${DETACHED_CHECKS})`);
        return;
      }
      return failed(`the checkout stayed on a detached HEAD for ${DETACHED_CHECKS} checks; nothing was pushed`, { branch, sha });
    }
    if (current !== ref) return failed(`the request is for branch ${branch}, but the checkout is on ${current === null ? 'a detached HEAD' : maskOutput(current)} now; nothing was pushed`, { branch, sha });
    step = 'checking the requested commit';
    try {
      git(['merge-base', '--is-ancestor', sha, `refs/heads/${ref}`]);
    } catch (e) {
      // 1: not an ancestor; 128: no such commit any more (the branch was reset or rewritten)
      if (e.status !== 1 && e.status !== 128) throw e;
      return failed(`${short(sha)} is no longer on branch ${branch}; nothing was pushed`, { branch, sha });
    }
    step = 'reading the remote settings';
    // a mirror remote would push every ref and delete the remote's others
    if (configBool(git, `remote.${remote}.mirror`)) return failed(`remote.${remote}.mirror is true: turbo never pushes to a mirror remote; nothing was pushed`, { branch, sha });
    const base = `refs/remotes/${remote}/${ref}`;
    if (!pace.beat()) return;
    try {
      git(['fetch', '--quiet', '--no-tags', remote, `+refs/heads/${ref}:${base}`], { timeout: FETCH_TIMEOUT_MS });
    } catch (e) {
      return failed(`git fetch ${remote} ${branch} failed: ${firstLine(e)}`, { branch, sha }, e?.transient === true);
    }
    step = 'reading the remote branch';
    // F8 of the read of #43, #44: the remote tip as fetched, pinned once, so nothing that moves the remote-tracking ref
    // after the fetch moves the scanned range, the masks or what counts as on the remote already
    const tip = commitOf(git, base);
    if (!tip) return failed(`${remote}/${branch} names no commit after the fetch; nothing was pushed`, { branch, sha });
    step = 'the ancestor check';
    // 0 yes, 1 no; anything else (a broken repository) fails the request with its step
    const isAncestor = (x, y) => {
      try {
        git(['merge-base', '--is-ancestor', x, y]);
        return true;
      } catch (e) {
        if (e.status !== 1) throw e;
        return false;
      }
    };
    // the remote branch already holds the commit, at its tip or behind it (pushed by hand since the request): nothing
    // to scan or push, no owner notification, no CI watch, no other phase's watch superseded; turbo's own last push
    // and its watch carry over. v0.13.2: a commit turbo itself pushed, asked for again after its CI had no verdict in time:
    // that CI is watched anew
    if (isAncestor(sha, tip)) {
      const watched = ci === 'github' && ['timeout', 'superseded'].includes(prev?.lastPush?.ci?.state) ? pushOf(root, sha) : null;
      if (!watched?.repo) return record('pushed', { branch, sha, already: true });
      return record('pushed', { branch, sha }, { requestId: req.id, sha, branch, remote, repo: watched.repo, at, ci: { state: 'pending', since: at, runs: [] } });
    }
    if (!isAncestor(tip, sha)) {
      record('diverged', { branch, sha });
      return deps.notify('pushDiverged', { phase: String(phase), remote, branch, ...(mergeWaits(root, phase) ? { held: 'yes' } : {}) });
    }
    step = 'the secret scan';
    if (waits('the secret scan')) return;
    if (!pace.beat()) return;
    const where = new Map();
    // #43: the remote branch's own push.allow_names, read only when a forbidden name is found
    const allowNames = () => {
      const r = baseAllowNames(git, tip);
      if (r.note) deps.log(`push p${phase}: ${r.note}`);
      return r.masks;
    };
    const honoured = new Set();
    // a journal that began in a private repository, or before there was one, goes out with the first push once the
    // repository is public: who can read the one this push goes to is asked then, and only then
    const isPublic = () => {
      const says = readersOf(ctx, git, remote);
      if (says === 'UNKNOWN') deps.log(`push p${phase}: the commits hold the journal of the leading session, and who can read ${remote} could not be told; the push goes on`);
      return says === 'PUBLIC';
    };
    const findings = scanRange(git, tip, sha, { allowed: allow.allowed, cardOnly: allow.cardOnly, fingerprints: where, allowNames, honoured, isPublic });
    if (allowChanged && !told) {
      // by the count of the last refusal's fingerprints the scan honoured (lines and versions of forbidden names); m-D
      // of the review of ed971e9: a card's allow of a hard hit is honoured by none, so it counts none
      const count = (Array.isArray(prev.allowable) ? prev.allowable : []).filter((fp) => honoured.has(fp)).length;
      deps.log(`push p${phase}: the allow file changed: ${count} finding${count === 1 ? '' : 's'} of the last refusal allowed; scanned ${short(req.head)} again`);
      // the phase whose card was answered tells it for every phase the same finding held (sameAs)
      if (count && prev.sameAs === undefined) await deps.notify('pushAllowed', { phase: String(phase), count });
      told = true;
    }
    if (findings.length) {
      const allowable = [...where.keys()].sort();
      const lines = [...where].map(([fp, w]) => ({ fp, ...w }));
      // the id push-allow must name: this refusal's fingerprints only, lines and versions of forbidden names (a clean
      // wave keeps it), so an allow never covers a hit the owner did not see
      const refusal = createHash('sha256').update(allowable.join(',')).digest('hex').slice(0, 8);
      // the same findings and lines as this phase's last refusal (a false alarm every wave carries along) are not
      // notified again; a new line, even in a file and kind already named, is
      const again = prev?.outcome === 'refused' && !orphan && JSON.stringify(prev.findings) === JSON.stringify(findings) && JSON.stringify(prev.allowable ?? []) === JSON.stringify(allowable);
      const fields = { branch, sha, findings, refusal, allowable, lines, allowSeen: allow.stamp, scan: SCAN_RULES };
      // #43: one card per refusal; the same refusal keeps the card it has
      const card = again && prev.card ? { card: prev.card } : pushCard({ ...fields, remote });
      record('refused', { ...fields, ...card });
      return again || card.sameAs !== undefined ? undefined : deps.notify('pushRefused', { phase: String(phase), remote, branch, findings: listFindings(findings), refusal });
    }
    // the CI to watch, decided before the push: gh reads the runs of push.remote's repository, never one it picks
    if (ci === 'github') {
      step = 'reading the remote URL';
      // the push URL (pushurl, pushInsteadOf): a checkout may fetch from upstream and push to a fork
      repo = githubRepo(String(git(['remote', 'get-url', '--push', remote])));
    }
    // a daemon whose lease went during the fetch leaves the request to the new owner
    if (deps.leaseHeld && !deps.leaseHeld()) return;
    if (waits('the push')) return;
    if (!pace.beat()) return;
    try {
      // nothing from the git config widens it: no mirror, no tags that follow, no submodule pushes
      git(['-c', `remote.${remote}.mirror=false`, 'push', '--quiet', '--no-follow-tags', '--no-recurse-submodules', remote, `${sha}:refs/heads/${ref}`], { timeout: PUSH_TIMEOUT_MS });
    } catch (e) {
      // v0.13.5 (a live run: the owner allowed a finding and pushed by hand at the same moment): refused because somebody else
      // pushed this very commit meanwhile, which is what was asked for: nothing to tell anybody. One look, whenever the last
      // one was (HAND_FETCH_MS)
      handFetched.get(ctx)?.delete(String(phase));
      if (e?.transient !== true && pushedByHand(ctx, git, phase, req, now, pace)) return record('pushed', { branch, sha, already: true });
      return failed(`git push to ${remote}/${branch} failed: ${firstLine(e)}`, { branch, sha }, e?.transient === true);
    }
  } catch (e) {
    // git's messages are masked by createGit; the reason names the step that failed
    return failed(`${step} failed: ${firstLine(e)}`, { branch, sha });
  }
  const notGithub = `remote ${remote} is not a GitHub repository, so CI is not watched`;
  const watch = ci !== 'github' ? { state: 'none', reason: 'push.ci is none' } : repo ? { state: 'pending', since: at, runs: [] } : { state: 'none', reason: notGithub };
  record('pushed', { branch, sha }, { requestId: req.id, sha, branch, remote, ...(repo ? { repo } : {}), at, ci: watch });
  supersede(root, phase, sha, at);
  if (ci === 'github' && !repo) await tellUnavailable(ctx, phase, notGithub, at);
}

// CI that cannot be watched (gh missing or not logged in, a remote not on GitHub): the owner is told once per reason;
// a later gh call that works clears it, so the next outage is told again.
const unavailableFile = (root) => path.join(runDir(root), 'ci-unavailable.json');
async function tellUnavailable(ctx, phase, reason, at) {
  if (readJson(unavailableFile(ctx.root), null)?.reason === reason) return;
  writeJsonAtomic(unavailableFile(ctx.root), { reason, at });
  await ctx.deps.notify('ciUnavailable', { phase: String(phase), reason });
}

// A newer push ends the CI watch of every other phase's earlier push: that result no longer says anything about HEAD.
function supersede(root, phase, sha, at) {
  for (const p of phasesWith(root, RECORD_RE)) {
    if (p === String(phase)) continue;
    const rec = readJson(recordFile(root, p), null);
    const lp = rec?.lastPush;
    if (lp?.ci?.state === 'pending' && lp.sha !== sha) writeJsonAtomic(recordFile(root, p), { ...rec, lastPush: { ...lp, ci: { ...lp.ci, state: 'superseded', doneAt: at } } });
  }
}

// Whether gh is logged in to host (gh auth status --hostname), asked once per host for this daemon's run.
const ghHostsKnown = new WeakMap();
function ghKnowsHost(ctx, host) {
  let known = ghHostsKnown.get(ctx);
  if (!known) ghHostsKnown.set(ctx, (known = new Map()));
  if (!known.has(host)) {
    let ok = false;
    try {
      ctx.deps.gh(['auth', 'status', '--hostname', host]);
      ok = true;
    } catch {
      // not logged in to that host, or no gh
    }
    known.set(host, ok);
  }
  return known.get(host);
}

// Who can read the repository a push to remote reaches (lib/ci.mjs repoReaders); UNKNOWN for one that is not on GitHub or
// whose address cannot be read. A host gh is not logged in to is not asked.
function readersOf(ctx, git, remote) {
  try {
    const repo = githubRepo(String(git(['remote', 'get-url', '--push', remote])));
    if (!repo || (repo.split('/').length === 3 && !ghKnowsHost(ctx, repo.split('/')[0]))) return 'UNKNOWN';
    return repoReaders(ctx.deps.gh, repo);
  } catch {
    return 'UNKNOWN';
  }
}

// gh -R owner/repo of the pushed remote, so gh never picks another remote of the checkout (upstream before origin)
const repoArgs = (lastPush) => (lastPush.repo ? ['-R', lastPush.repo] : []);

// Each red run's failed log tail, masked, goes into the lane's inbox; the owner is told once.
async function reportRed(ctx, phase, rec, runs, save, at) {
  const { root, deps } = ctx;
  const red = runs.filter(isRed);
  for (const run of red) {
    let log = { job: '', step: '', tail: [] };
    let logError = '';
    try {
      log = failedLogTail(deps.gh(['run', 'view', String(run.id), '--log-failed', ...repoArgs(rec)]));
    } catch (e) {
      logError = firstLine(e);
    }
    appendInbox(root, phase, { kind: 'ci-red', sha: rec.sha, run: run.id, workflow: maskOutput(run.name).slice(0, 100), conclusion: run.conclusion, ...log, ...(logError ? { logError } : {}) }, { now: new Date(at) });
  }
  save({ state: 'red', runs, doneAt: at });
  deps.log(`ci p${phase}: red on ${short(rec.sha)}: ${red.map((r) => r.name).join(', ')}`);
  await deps.notify('ciRed', { phase: String(phase), sha: short(rec.sha), runs: red.map((r) => `${r.name} (${r.conclusion})`).join(', '), rounds: ctx.config.push.ci_fix_rounds });
}

// The CI runs of this phase's last push (spec §6, S2: record.lastPush, whatever later requests ended in), once per
// tick, until all completed or push.ci_timeout_minutes passed (then ciTimeout; the lane is left alone). No run listed
// after CI_START_GRACE_MINUTES, by the commit filter nor among the newest runs (commitRuns): no CI for this commit.
// v0.13.2 (the hunt of 2026-12-24): a merged phase waits for that word (lib/merge.mjs), so while it does, a push past its
// time is still looked at, every LATE_CI_MS: a suite of 40 minutes held its phase, and the run, for good.
const LATE_CI_MS = 5 * 60 * 1000;
// (lib/merge.mjs, which this module cannot import: it imports this one)
const mergeWaits = (root, phase) => readJson(path.join(runDir(root), `p${phase}-merge.json`), null)?.state === 'merged';
async function checkCi(ctx, phase, now) {
  const { root, deps } = ctx;
  const limit = ctx.config.push.ci_timeout_minutes;
  const full = readJson(recordFile(root, phase), null);
  const rec = full?.lastPush;
  const late = rec?.ci?.state === 'timeout';
  if (late ? !mergeWaits(root, phase) || now.getTime() - Date.parse(rec.ci.checkedAt ?? rec.ci.since) < LATE_CI_MS : rec?.ci?.state !== 'pending') return;
  const at = now.toISOString();
  const minutes = (now.getTime() - Date.parse(rec.ci.since)) / 60000;
  let runs = null;
  let error = '';
  const save = (ci) => writeJsonAtomic(recordFile(root, phase), { ...full, lastPush: { ...rec, ci: { ...rec.ci, ...ci, checkedAt: at } } });
  // a host other than github.com hears from turbo only once gh is logged in to it (no token reaches a stranger)
  const host = String(rec.repo ?? '').split('/').length === 3 ? rec.repo.split('/')[0] : null;
  if (host && !ghKnowsHost(ctx, host)) {
    const reason = `CI not watched: gh is not logged in to ${host}, so turbo sends it no request`;
    save({ state: 'none', reason, doneAt: at });
    deps.log(`ci p${phase}: ${reason}`);
    return tellUnavailable(ctx, phase, reason, at);
  }
  try {
    runs = commitRuns(deps.gh, rec.sha, repoArgs(rec));
    fs.rmSync(unavailableFile(root), { force: true });
  } catch (e) {
    error = firstLine(e);
    if (e.unavailable) {
      // no gh or no login: waiting would only end in ciTimeout, so this push counts as having no CI
      const reason = `CI not watched: ${error}`;
      save({ state: 'none', reason, doneAt: at });
      deps.log(`ci p${phase}: ${reason}`);
      return tellUnavailable(ctx, phase, reason, at);
    }
  }
  const seen = runs ?? (Array.isArray(rec.ci.runs) ? rec.ci.runs : []);
  const verdict = runs ? ciVerdict(runs) : 'pending';
  if (verdict === 'red' || (minutes >= limit && seen.some(isRed))) return reportRed(ctx, phase, rec, seen, save, at);
  if (verdict === 'green' || verdict === 'cancelled') {
    save({ state: verdict, runs, doneAt: at });
    return deps.log(`ci p${phase}: ${verdict} on ${short(rec.sha)}`);
  }
  // (another workflow may still be on its way: the same grace)
  if (verdict === 'none' && minutes >= CI_START_GRACE_MINUTES) {
    save({ state: 'none', reason: `no CI run tested it: ${[...new Set(runs.map((r) => r.conclusion || 'no conclusion'))].join(', ')}`, runs, doneAt: at });
    return deps.log(`ci p${phase}: no CI run tested ${short(rec.sha)}`);
  }
  if (runs && !runs.length && minutes >= CI_START_GRACE_MINUTES) {
    save({ state: 'none', reason: `no CI run appeared within ${CI_START_GRACE_MINUTES} min`, runs, doneAt: at });
    return deps.log(`ci p${phase}: no CI run for ${short(rec.sha)}`);
  }
  if (minutes >= limit && !late) {
    save({ state: 'timeout', runs: seen, error, doneAt: at });
    deps.log(`ci p${phase}: no result on ${short(rec.sha)} after ${limit} min`);
    return deps.notify('ciTimeout', { phase: String(phase), sha: short(rec.sha), commit: rec.sha, repo: rec.repo ? ` -R ${rec.repo}` : '', minutes: limit, error: error ? `; last gh error: ${error}` : '', ...(mergeWaits(root, phase) ? { held: 'yes' } : {}) });
  }
  save({ runs: seen, error });
}

// The daemon counts as alive while its heartbeat is at most 10 minutes old (bin/turbo-run.mjs HEARTBEAT_MIN_MS, the
// shortest window). The push work refreshes it between its steps (deps.heartbeat, lent by runDaemon), bounds every git
// call by the time left in the window, and starts no new work after TICK_BUDGET_MS; the rest waits for the next tick.
export const TICK_BUDGET_MS = 2 * 60 * 1000;
const HEARTBEAT_WINDOW_MS = 10 * 60 * 1000;
const CALL_MARGIN_MS = 30 * 1000;
// outside a tick (tests, a direct call): no budget, no heartbeat, the calls' own limits
// spent: the tick's time so far (#01123: a retry's pause counts from the end of the try, not the tick's start)
const FREE_PACE = Object.freeze({ budgetLeft: () => true, beat: () => true, limit: (ms) => ms, spent: () => 0 });

// Least recently checked first (never checked before all), then by phase: a CI watch the budget skipped goes first
// in the next tick.
function byLastCheck(root, phases) {
  const last = (p) => {
    const t = Date.parse(readJson(recordFile(root, p), null)?.lastPush?.ci?.checkedAt ?? '');
    return Number.isFinite(t) ? t : -Infinity;
  };
  return phases.map((p) => [p, last(p)]).sort((a, b) => (a[1] - b[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([p]) => p);
}

// The supervisor's push work in one tick (spec §6, S2). Nothing with push off, or once this daemon lost its lease.
// CI first: a run that finished before a newer push replaces the record is still reported. Each phase separately:
// an error is logged and the work stays for the next tick. Nothing new starts once TICK_BUDGET_MS is used.
export async function pushTick(ctx, now) {
  const settings = ctx.config.push;
  const { root, deps } = ctx;
  if (!settings || settings.mode === 'off' || (deps.leaseHeld && !deps.leaseHeld())) return;
  const clock = deps.now || (() => new Date());
  const start = clock().getTime();
  let over = false;
  const budgetLeft = () => {
    if (!over && clock().getTime() - start >= TICK_BUDGET_MS) {
      over = true;
      deps.log(`push: this tick used its ${TICK_BUDGET_MS / 60000} min budget for push and CI work; the rest waits for the next tick`);
    }
    return !over;
  };
  let lastBeat = start;
  // false once the daemon lost its lease (its heartbeat writes nothing then): every push step stops there
  let lost = false;
  const beat = () => {
    if (lost) return false;
    if (!deps.heartbeat) return true;
    if (deps.heartbeat() === false) {
      lost = true;
      deps.log('push: this daemon lost its lease; its push work stops');
      return false;
    }
    lastBeat = clock().getTime();
    return true;
  };
  const limit = (ms) => Math.max(1000, Math.min(ms, HEARTBEAT_WINDOW_MS - (clock().getTime() - lastBeat) - CALL_MARGIN_MS));
  const pace = { budgetLeft, beat, limit, spent: () => clock().getTime() - start };
  const request = async (phase) => {
    if (!beat()) return;
    try {
      await handleRequest(ctx, phase, now, pace);
    } catch (err) {
      deps.log(`push p${phase}: ${firstLine(err)}`);
    }
  };
  // a request an earlier tick stopped for its budget goes first, budget or not: it is never stopped twice
  const resumed = phasesWith(root, REQUEST_RE).filter((p) => {
    const id = readJson(requestFile(root, p), null)?.id;
    return id && readJson(recordFile(root, p), null)?.deferred?.requestId === id;
  });
  for (const phase of resumed) await request(phase);
  for (const phase of byLastCheck(root, phasesWith(root, RECORD_RE))) {
    if (!budgetLeft() || !beat()) break;
    try {
      await checkCi(ctx, phase, now);
    } catch (err) {
      deps.log(`ci p${phase}: ${firstLine(err)}`);
    }
  }
  for (const phase of phasesWith(root, REQUEST_RE)) {
    if (resumed.includes(phase)) continue;
    if (!budgetLeft()) break;
    await request(phase);
  }
}

// Claude Code's Bash tool stops a command after at most 10 minutes: --wait returns "waiting:" (exit 3) before that
const WAIT_SLICE_MS = 9 * 60 * 1000;
const WAIT_POLL_MS = 5000;
// a request no supervisor took for this long (a supervisor started with push off ignores requests) fails
export const UNHANDLED_MS = 10 * 60 * 1000;

const runNames = (runs) => (Array.isArray(runs) ? runs : []).map((r) => `${r.name} ${r.conclusion || r.status}`).join(', ');

// The controller's ruling on the read of #43: a refused push stands, and holds its phase (after a merge, its slot),
// until the phase's push record says pushed, whatever became of its card (the hand-push answer closes the card). The
// standing refusals for turbo-run status and the brief, phase by phase: { phase, first (the first finding, where and
// what kind, never a value), more (how many others), remote, branch, refusal, same (v0.13.2: the phase whose card asks about
// the same finding, or null) }.
export function standingRefusals(root) {
  return phasesWith(root, RECORD_RE).map((phase) => {
    const rec = readJson(recordFile(root, phase), null);
    if (rec?.outcome !== 'refused') return null;
    const findings = Array.isArray(rec.findings) ? rec.findings : [];
    const f = findings[0];
    return { phase, first: f ? `${f.file} (${f.kind})` : 'no finding recorded', more: Math.max(0, findings.length - 1), remote: rec.remote || 'origin', branch: rec.branch || 'the branch', refusal: rec.refusal ?? null, same: rec.sameAs ?? null };
  }).filter(Boolean);
}
// One standing refusal as status and the brief print it: the phase, the first finding, and the two ways out.
const STANDING_LINE = {
  en: (r) => `push refused: phase ${r.phase} · nothing was pushed: ${r.first}${r.more ? ` and ${r.more} more` : ''} · push by hand (git push ${r.remote} ${r.branch}) or check and allow at a terminal (turbo-run push-allow ${r.phase})`,
  ru: (r) => `отправка отклонена: фаза ${r.phase} · ничего не отправлено: ${r.first}${r.more ? ` и ещё ${r.more}` : ''} · отправьте вручную (git push ${r.remote} ${r.branch}) или проверьте и разрешите в терминале (turbo-run push-allow ${r.phase})`,
};
// lead: where Claude leads the project (lib/lead.mjs): what was found and who looks at it with the user.
const LEAD_STANDING = {
  en: (r) => `push refused: phase ${r.phase} · nothing was pushed: ${r.first}${r.more ? ` and ${r.more} more` : ''} · Claude looks at it with you in the project's chat; it goes out only on your word`,
  ru: (r) => `отправка отклонена: фаза ${r.phase} · ничего не отправлено: ${r.first}${r.more ? ` и ещё ${r.more}` : ''} · Claude посмотрит на это вместе с вами в чате проекта; уйдёт только по вашему слову`,
};
export const refusalLine = (r, lang = 'en', { lead = false } = {}) => (lead ? LEAD_STANDING : STANDING_LINE)[lang === 'ru' ? 'ru' : 'en'](r);

// The one line a lane acts on, with its exit code: 0 pushed and CI green or none, 3 still going, 1 anything else.
export function describeRecord(rec) {
  if (rec.outcome === 'refused') return { code: 1, line: `refused: ${listFindings(rec.findings || [])}; nothing was pushed` };
  if (rec.outcome === 'diverged') return { code: 1, line: `diverged: ${rec.remote}/${rec.branch} has commits this checkout does not have; nothing was pushed` };
  // #01123: a push the network cut short is tried again by the supervisor: the lane waits for it until the owner is told
  if (retrying(rec) && rec.retry.told !== true) return { code: 3, line: `retrying: ${rec.reason || 'no reason recorded'}; the supervisor tries again at ${rec.retry.next}` };
  if (retrying(rec)) return { code: 1, line: `failed: ${rec.reason || 'no reason recorded'}; the supervisor keeps trying every ${RETRY_EVERY_MINUTES} min, and the owner was told` };
  if (rec.outcome !== 'pushed') return { code: 1, line: `failed: ${rec.reason || 'no reason recorded'}` };
  if (rec.already) return { code: 0, line: `already pushed: ${short(rec.sha)} is on ${rec.remote}/${rec.branch}; nothing to push` };
  // the CI watch of this push, when this record's request is the one that pushed
  const ci = (rec.lastPush?.requestId === rec.requestId ? rec.lastPush.ci : null) || {};
  const head = `pushed ${short(rec.sha)} to ${rec.remote}/${rec.branch} · CI`;
  if (ci.state === 'pending') return { code: 3, line: `${head} pending` };
  if (ci.state === 'green') return { code: 0, line: `${head} green (${runNames(ci.runs)})` };
  if (ci.state === 'none') return { code: 0, line: `${head} none (${ci.reason})` };
  if (ci.state === 'red') return { code: 1, line: `${head} red (${runNames((ci.runs || []).filter(isRed))}); read it with turbo-run inbox ${rec.phase}` };
  if (ci.state === 'timeout') return { code: 1, line: `${head} timeout: no result within push.ci_timeout_minutes` };
  if (ci.state === 'cancelled') return { code: 1, line: `${head} cancelled (${runNames(ci.runs)}): nothing was tested` };
  return { code: 1, line: `${head} superseded by a later push` };
}

// Waits for the supervisor's answer to request id (spec §6, S2: a plan that pushes, and the phase end), at most one
// slice per call.
export async function waitPush({ root, phase, id, supervisorAlive, now = () => new Date(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), sliceMs = WAIT_SLICE_MS, pollMs = WAIT_POLL_MS, unhandledMs = UNHANDLED_MS }) {
  const start = now().getTime();
  // "not taken" counts from the first wait on this request, not from its asking: a request asked long ago without
  // --wait (no supervisor then) gets its full time once a lane waits for it; running the command again keeps the count
  const first = readJson(requestFile(root, phase), null);
  if (first?.id === id && !first.waitFrom) writeJsonAtomic(requestFile(root, phase), { ...first, waitFrom: new Date(start).toISOString() });
  for (;;) {
    const req = readJson(requestFile(root, phase), null);
    if (req?.id !== id) return { code: 1, line: 'superseded: a newer push request for this phase replaced this one' };
    const rec = readJson(recordFile(root, phase), null);
    const mine = rec?.requestId === id;
    if (mine) {
      const d = describeRecord(rec);
      if (d.code !== 3) return d;
    } else if (now().getTime() - Math.max(Date.parse(req.at), Date.parse(req.waitFrom ?? '') || 0) >= unhandledMs) {
      return { code: 1, line: `failed: the supervisor has not taken this request for ${Math.round(unhandledMs / 60000)} min; check turbo-run status and .planning/turbo/logs/supervisor.log (a supervisor started while push.mode was off ignores requests: stop it and start it again)` };
    }
    if (!supervisorAlive()) return { code: 1, line: 'failed: no supervisor is running, so nothing pushes this request or watches its CI; start one (turbo-run start) or push by hand' };
    const why = !mine ? 'the supervisor has not pushed yet' : retrying(rec) ? `the push failed on the network; the supervisor tries again at ${rec.retry.next}` : `CI on ${short(rec.sha)} is still running`;
    if (now().getTime() - start >= sliceMs) return { code: 3, line: `waiting: ${why}; run the same command again` };
    await sleep(pollMs);
  }
}
