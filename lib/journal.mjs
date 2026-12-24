// turbo-run journal: the resume point of a project's leading session, a markdown file. Standing rules on top, then the
// entry `- NOW (`, the order of work of the next session, and one `- Earlier (` entry under it. Nothing consumes or
// deletes it, so a session after /clear always finds it; older entries go into an archive beside it, word for word.
//
// Where it lives, the first existing one wins, so the place never changes by itself:
//   <repository>/.planning/CONTROLLER-JOURNAL.md   a project with .planning/
//   <repository>/.claude/CONTROLLER-JOURNAL.md     any other project
//   <Claude Code's config directory>/journals/<slug>/CONTROLLER-JOURNAL.md   OUTSIDE the repository: a PUBLIC one, or one
//       whose visibility cannot be read (no gh, no login, no network, another server). It may hold the user's words, so
//       nothing of it ever reaches a repository anybody can read. The slug is the path of the repository's main
//       directory, so every worktree finds the same journal.
// An existing journal inside a repository that is PUBLIC now is not written: the refusal says where to move it.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createGh, githubRepo, repoReaders } from './ci.mjs';
import { writeTextAtomic } from './fsx.mjs';
import { JOURNAL_PLACES, claudeHome, dirKey, findProjectRoot, isSlot, stateRoot, turboHome } from './paths.mjs';
import { withFileLock } from './questions.mjs';
import { ownSessionId } from './transcripts.mjs';

export const JOURNAL_USAGE = 'usage: turbo-run journal where | journal show | journal entry <file> [--replace-now] [--dry-run] | journal rotate [--dry-run] | journal rule <text>   (each: [--project <dir>])';
export const JOURNAL_BUDGET = 48000;
export const ENTRY_MAX = 8192;
export const RULE_MAX = 2000;
const MARK = '<!-- entries below, newest first -->';
const RULES_HEAD = '# BLOCKING CONSTRAINTS — Read Before Anything Else';
const RULES_RE = /^#{1,6}\s.*\bBLOCKING CONSTRAINTS\b/i;
const NO_RULES = '(none yet)';
const GH_MS = 20000;

const bytesOf = (s) => Buffer.byteLength(s);
const isEntry = (l) => /^- (NOW|Earlier) \(/.test(l);
const isNow = (l) => l.startsWith('- NOW (');
// v0.13.2: where the entry that starts at `at` ends (exclusive), its trailing blank lines left out: turbo's own entries are
// one line, but a journal written by hand before turbo has entries of several. Such an entry was shown by its first line
// alone, and rotate left its other lines under the entry above, as if they were that one's.
const entryEnd = (lines, at) => {
  let i = at + 1;
  while (i < lines.length && !isEntry(lines[i]) && !/^#{1,6}\s/.test(lines[i]) && lines[i].trim() !== '</current_state>') i++;
  while (i > at + 1 && !lines[i - 1].trim()) i--;
  return i;
};
const oneLine = (s) => String(s).split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(' ');

// What the command refuses, with its exit code: 1 (nothing written), 2 (usage).
class Refused extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}

// git's answer in cwd without its last line end; null when it fails or runs out of time.
function gitOut(cwd, args) {
  try {
    return String(execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 15000, killSignal: 'SIGKILL' })).trim();
  } catch {
    return null;
  }
}

// The repository a folder lies in -> { top, common }: its work tree (null in a bare one) and its common git directory. Both
// null: no repository, or, with lost, one git did not answer for (a time limit, a broken or foreign-owned .git): that is
// never read as no repository, or a public one would get the journal inside it.
function repoAt(from) {
  const both = gitOut(from, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'])?.split(/\r?\n/) ?? [];
  if (both.length === 2) return { top: path.resolve(both[0]), common: path.resolve(both[1]), lost: null };
  const common = gitOut(from, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (common && path.isAbsolute(common)) return { top: null, common: path.resolve(common), lost: null };
  for (let d = from; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git'))) return { top: null, common: null, lost: d };
    if (path.dirname(d) === d) return { top: null, common: null, lost: null };
  }
}

// Who can read the repository at root: NONE (no remote), PRIVATE, INTERNAL, PUBLIC or UNKNOWN, over all its remotes: one
// public remote makes it PUBLIC, and one whose answer cannot be read UNKNOWN. gh(args): lib/ci.mjs createGh.
export function repoVisibility(root, { gh = quietGh(root) } = {}) {
  const remotes = gitOut(root, ['remote']);
  if (remotes === null) return 'UNKNOWN';
  if (!remotes) return 'NONE';
  const urls = new Set();
  for (const r of remotes.split(/\r?\n/)) {
    for (const args of [['remote', 'get-url', '--all', r], ['remote', 'get-url', '--push', '--all', r]]) {
      const says = gitOut(root, args);
      if (!says) return 'UNKNOWN';
      for (const u of says.split(/\r?\n/)) urls.add(u);
    }
  }
  // one address: gh reads it from the repository itself, so a short host name of the ssh settings works too
  const says = urls.size === 1 ? [repoReaders(gh)] : [...urls].map((u) => {
    const repo = githubRepo(u);
    return repo ? repoReaders(gh, repo) : 'UNKNOWN';
  });
  return ['PUBLIC', 'UNKNOWN', 'INTERNAL'].find((v) => says.includes(v)) ?? 'PRIVATE';
}
// GH_REPO would answer for another repository than this one
function quietGh(root) {
  const { GH_REPO: _other, ...env } = process.env;
  return createGh(root, { env, timeout: GH_MS });
}

// The project's journal -> { root, journal, archive, existing, outside, isOutside, inGit, gitNote, why, visibility }. start:
// a directory of the project; a lane's slot is its main checkout's. visibility(): asked here only while no journal
// exists. look true: an existing journal only (journal null without one), and nobody is asked.
export function findJournal(start, { env = process.env, visibility = null, look = false } = {}) {
  let from = path.resolve(start);
  if (!fs.existsSync(from)) throw new Refused(`no such directory: ${from}`, 2);
  let repo = repoAt(from);
  if (repo.top && isSlot(repo.top)) {
    from = stateRoot(repo.top, env);
    repo = repoAt(from);
  }
  const { top, common, lost } = repo;
  if (lost && !look) throw new Refused(`git did not answer for the repository at ${lost}, so who can read it is not known: nothing was done; try again (git status there shows why)`);
  const root = top ?? (common ? from : lost ?? findProjectRoot(from) ?? from);
  // the repository's main directory: the same for every worktree, also when the main one is marked bare
  const keyDir = common ? (path.basename(common) === '.git' ? path.dirname(common) : common) : root;
  const inPlanning = path.join(root, JOURNAL_PLACES.planning.journal);
  const inClaude = path.join(root, JOURNAL_PLACES.claude.journal);
  const outside = path.join(claudeHome(env), 'journals', keyDir.replace(/[^A-Za-z0-9]/g, '-'), path.basename(inClaude));
  const existing = [inPlanning, inClaude, outside].filter((p) => fs.existsSync(p));
  let journal = existing[0] ?? null;
  let why = 'it exists';
  if (!journal && look) return { root, journal, existing };
  const who = visibility ?? (() => (common ? repoVisibility(root) : 'NONE'));
  if (!journal) {
    const v = who();
    if (v === 'NONE' || v === 'PRIVATE' || v === 'INTERNAL') {
      journal = fs.existsSync(path.join(root, '.planning')) ? inPlanning : inClaude;
      why = v === 'NONE' ? 'no remote' : `a ${v} repository`;
    } else {
      journal = outside;
      why = v === 'PUBLIC' ? 'a PUBLIC repository: the journal stays outside it' : 'the repository has a remote whose visibility could not be read: the journal stays outside it';
    }
  }
  const isOutside = journal === outside;
  const inside = path.join(root, JOURNAL_PLACES[journal === inPlanning ? 'planning' : 'claude'].archive);
  const archive = isOutside ? path.join(path.dirname(outside), path.basename(inside)) : inside;
  // git check-ignore -q: exit 0 (an empty answer) is ignored, exit 1 (null here) is not. Local only when git ignores the
  // archive too: it takes the same words
  const ignored = !isOutside && Boolean(top) && [journal, archive].every((f) => gitOut(root, ['check-ignore', '-q', f]) !== null);
  const inGit = !isOutside && Boolean(top) && !ignored;
  const gitNote = isOutside ? 'outside the repository' : ignored ? 'ignored by the repository: local only' : top ? 'commit it with the pause' : 'not a git repository';
  return { root, journal, archive, existing, outside, isOutside, inGit, gitNote, why, visibility: who };
}

// What a journal that lies in git means now -> { public, line }: line is a warning, or null.
function exposure(j) {
  if (!j.inGit || !fs.existsSync(j.journal)) return { public: false, line: null };
  const v = j.visibility();
  if (v === 'PUBLIC') return { public: true, line: `this repository is PUBLIC and the journal lies inside it: move ${j.journal} to ${j.outside}${fs.existsSync(j.archive) ? ` (and ${j.archive} beside it)` : ''}, and commit its removal before the next push` };
  return { public: false, line: v === 'UNKNOWN' ? 'who can read this repository could not be told now: check it before the next push, because the journal lies inside it' : null };
}
// Every writing form asks first: a public repository's own journal is never written.
function writable(j, err) {
  const e = exposure(j);
  if (e.public) throw new Refused(`${e.line}; nothing written`);
  if (e.line) err(`warn: ${e.line}`);
  return j;
}

const template = (entry) => [
  '# Controller journal',
  '',
  "The long-lived journal of the Claude Code session that leads this project. A new session goes on from the top `- NOW (`",
  'entry below, checked against measured facts first (`turbo-run brief`): where the two differ, the facts win. Entries are',
  'written at a pause (`turbo-run journal entry`), standing rules the hour they are given (`turbo-run journal rule`).',
  'Nothing consumes or deletes this file. Entries older than the top two are moved word for word into',
  '`controller-journal-archive.md` (`turbo-run journal rotate`).',
  '',
  RULES_HEAD,
  '',
  '> What holds until somebody says otherwise: a ruling of the user, a lesson of a failure in this project, with its date.',
  '> A rule that no longer holds is marked `[x] SUPERSEDED <date>`, never deleted silently.',
  '',
  NO_RULES,
  '',
  '<current_state>',
  entry,
  '</current_state>',
  '',
].join('\n');

// The journal's lines, each with the carriage return its own end has: joined with \n they are the file again, byte for
// byte. cr: what a new line gets there, by the ends most of the lines have.
const readJournal = (file) => {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  const crlf = lines.slice(0, -1).filter((l) => l.endsWith('\r')).length;
  return { text, lines, cr: crlf > lines.length - 1 - crlf ? '\r' : '' };
};
const bare = (l) => l.replace(/\r$/, '');
const endOf = (l) => (l.endsWith('\r') ? '\r' : '');

// The rules' section of the journal's lines -> { from, to } (its lines after the heading, to excluded), or null without
// the heading. It ends at the next heading of its own level or above, the current state or the first entry.
const levelOf = (l) => /^(#{1,6})\s/.exec(l)?.[1].length ?? Infinity;
function rulesSection(lines) {
  const at = lines.findIndex((l) => RULES_RE.test(l));
  if (at < 0) return null;
  const end = lines.findIndex((l, i) => i > at && (levelOf(l) <= levelOf(lines[at]) || l.trim() === '<current_state>' || isEntry(l)));
  return { from: at + 1, to: end < 0 ? lines.length : end };
}
const SUPERSEDED = /^\s*[-*]\s+\[x\]/i;
const TOP_ITEM = /^[-*]\s/;

// The rules that hold: the section without its preamble (quoted lines), its (none yet) and the superseded rules with
// the lines under them.
export function standingRules(lines) {
  const s = rulesSection(lines);
  if (!s) return { rules: [], superseded: 0 };
  const rules = [];
  let superseded = 0;
  let dropping = false;
  for (const l of lines.slice(s.from, s.to)) {
    if (TOP_ITEM.test(l)) {
      dropping = SUPERSEDED.test(l);
      if (dropping) superseded += 1;
    } else if (l.trim() && !/^\s/.test(l)) dropping = false;
    if (dropping || !l.trim() || l.startsWith('>') || l.trim() === NO_RULES) continue;
    rules.push(l.trimEnd());
  }
  return { rules, superseded };
}

// The journal's lines with one more rule: after the last one, in the place of (none yet), or in a section of its own
// before the current state. cr: the end of a new line beside its \n.
export function withRule(lines, rule, cr = '') {
  const out = [...lines];
  const s = rulesSection(out);
  if (!s) {
    const state = out.findIndex((l) => l.trim() === '<current_state>');
    const at = state >= 0 ? state : out.findIndex(isEntry);
    out.splice(at < 0 ? out.length : at, 0, `${RULES_HEAD}${cr}`, cr, `${rule}${cr}`, cr);
    return out;
  }
  const none = out.findIndex((l, i) => i >= s.from && i < s.to && l.trim() === NO_RULES);
  if (none >= 0) {
    out[none] = `${rule}${endOf(out[none])}`;
    return out;
  }
  let last = s.to - 1;
  while (last >= s.from && !out[last].trim()) last -= 1;
  // after a preamble or prose a list begins on a line of its own
  const listed = last >= s.from && (TOP_ITEM.test(out[last]) || /^\s+\S/.test(out[last]));
  out.splice(last + 1, 0, ...(listed ? [] : [cr]), `${rule}${cr}`, ...(last + 1 === s.to && s.to < out.length ? [cr] : []));
  return out;
}

const USAGE_OF = { where: [], show: [], entry: ['--replace-now', '--dry-run'], rotate: ['--dry-run'], rule: [] };
function parse(args) {
  const pos = [];
  const flags = new Set();
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--project') i++;
    else if (args[i].startsWith('--')) flags.add(args[i]);
    else pos.push(args[i]);
  }
  const [sub, ...rest] = pos;
  if (!Object.hasOwn(USAGE_OF, sub ?? '')) return { error: sub === undefined ? '' : `unknown journal command ${JSON.stringify(sub)}` };
  const stray = [...flags].find((f) => !USAGE_OF[sub].includes(f)) ?? (sub === 'entry' ? rest[1] : sub === 'rule' ? undefined : rest[0]);
  if (stray !== undefined) return { error: `journal ${sub} does not take ${stray}` };
  if (sub === 'entry' && !rest[0]) return { error: 'journal entry needs the file that holds the entry' };
  if (sub === 'rule' && !oneLine(rest.join(' '))) return { error: 'journal rule needs the rule in words' };
  return { sub, rest, flags };
}

// What a journal in git asks for after a write: the supervisor merges nothing into a main checkout with uncommitted
// changes of tracked files (lib/merge.mjs mainNotReady).
const commitWord = (j, out) => {
  if (j.inGit) out(fs.existsSync(path.join(j.root, '.planning', 'turbo')) ? 'commit it now: turbo merges no phase while the main checkout has uncommitted changes' : 'commit it');
};
const overBudget = (bytes, out) => {
  if (bytes <= JOURNAL_BUDGET) return 0;
  out(`WARN: the journal is ${bytes} bytes, over its budget of ${JOURNAL_BUDGET}: shorten the NOW entry`);
  return 3;
};

function where(j, { out, env, worker }) {
  out(`session: ${ownSessionId({ env }) ?? 'unknown (not run from a Claude Code session)'}`);
  out(`worker: ${worker ? 'YES, a turbo lane or builder: it neither pauses nor resumes by the journal' : 'no'}`);
  out(`journal: ${j.journal}`);
  out(`exists: ${fs.existsSync(j.journal) ? 'yes' : 'no (the first entry creates it)'}`);
  out(`place: ${j.why}`);
  out(`in git: ${j.inGit ? 'yes' : 'no'} (${j.gitNote})`);
  out(`archive: ${j.archive}`);
  if (j.existing.length > 1) out(`WARN: more than one journal exists (${j.existing.join(' ; ')}): the first one is used, fold the others into it`);
  const e = exposure(j);
  if (e.line) out(`WARN: ${e.line}`);
  return 0;
}

function show(j, { out }) {
  if (!j.journal) {
    out('journal: none yet (the first turbo-run journal entry creates it)');
    return 0;
  }
  const { lines } = readJournal(j.journal);
  const { rules, superseded } = standingRules(lines);
  out(`journal: ${j.journal}`);
  out(`standing rules: ${rules.length ? '' : 'none'}${superseded ? `${rules.length ? '' : ' '}(${superseded} superseded left out)` : ''}`.trimEnd());
  for (const l of rules) out(l);
  out('');
  const at = lines.findIndex(isNow);
  if (at < 0) out('the journal has no `- NOW (` entry');
  else for (const l of lines.slice(at, entryEnd(lines, at))) out(bare(l));
  return 0;
}

function writeEntry(j, file, { out, dry, replace }) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new Refused(`the entry file cannot be read: ${file} (${e.code || e.message}); nothing written`);
  }
  const entry = oneLine(text.replace(/^\uFEFF/, ''));
  const bytes = bytesOf(entry);
  if (!isNow(entry)) throw new Refused('the entry must start with `- NOW (`: nothing written');
  if (bytes > ENTRY_MAX) throw new Refused(`the entry is ${bytes} bytes, over ${ENTRY_MAX}: shorten it (nothing written)`);
  let next;
  if (!fs.existsSync(j.journal)) {
    next = template(entry);
    out(`entry: ${bytes} bytes; no journal yet: it is created, ${bytesOf(next)} bytes: ${j.journal} (${j.why}; in git: ${j.inGit ? 'yes' : 'no'}, ${j.gitNote})`);
  } else {
    const { text: was, lines, cr } = readJournal(j.journal);
    const at = lines.findIndex(isNow);
    if (at < 0) throw new Refused(`the journal has no \`- NOW (\` entry: nothing written (${j.journal})`);
    if (replace) lines.splice(at, entryEnd(lines, at) - at, `${entry}${endOf(lines[at])}`);
    else lines.splice(at, 1, `${entry}${cr}`, `- Earlier (${lines[at].slice('- NOW ('.length)}`);
    next = lines.join('\n');
    out(`entry: ${bytes} bytes; journal: ${bytesOf(was)} -> ${bytesOf(next)} bytes (${replace ? 'the NOW entry replaced' : 'the old NOW entry is now Earlier'}): ${j.journal}`);
  }
  if (dry) {
    out('dry run: nothing written');
    return 0;
  }
  writeTextAtomic(j.journal, next);
  commitWord(j, out);
  return 0;
}

function rotate(j, { out, dry }) {
  if (!fs.existsSync(j.journal)) throw new Refused(`no journal yet: ${j.journal}`);
  const { text, lines } = readJournal(j.journal);
  const idx = lines.map((l, i) => (isEntry(l) ? i : -1)).filter((i) => i >= 0);
  if (idx.length < 3) {
    out(`nothing to move: ${idx.length} entries in the journal (${bytesOf(text)} bytes)`);
    return overBudget(bytesOf(text), out);
  }
  if (!isNow(lines[idx[0]])) throw new Refused('the first entry is not a `- NOW (` entry: nothing moved');
  const from = idx[2];
  const to = entryEnd(lines, idx[idx.length - 1]) - 1;
  const moved = lines.slice(from, to + 1).map(bare);
  const kept = [...lines.slice(0, from), ...lines.slice(to + 1)].join('\n');
  out(`journal: ${bytesOf(text)} bytes, ${idx.length} entries; to move: lines ${from + 1}-${to + 1} (${moved.filter(isEntry).length} entries); journal after: ${bytesOf(kept)} bytes`);
  if (dry) {
    out('dry run: nothing written');
    return overBudget(bytesOf(kept), out);
  }
  const header = [
    '# Controller journal: archive',
    '',
    'Old dated entries of the controller journal (`CONTROLLER-JOURNAL.md`), moved here word for word by `turbo-run journal',
    'rotate`, newest first. History only: the order of work is the top `- NOW (` entry of the journal itself.',
    '',
    MARK,
    '',
  ].join('\n');
  const old = fs.existsSync(j.archive) ? fs.readFileSync(j.archive, 'utf8') : '';
  const at = old.indexOf(MARK);
  // an archive somebody wrote by hand has no mark: all of it stays, under the entries moved now
  const older = at >= 0 ? old.slice(at + MARK.length).replace(/^\r?\n/, '') : old;
  writeTextAtomic(j.archive, `${header}${moved.join('\n')}\n${older}`);
  // the archive holds the entries before the journal loses them
  const check = fs.readFileSync(j.archive, 'utf8');
  if (!moved.every((l) => check.includes(l))) throw new Refused('the archive does not hold every moved entry: the journal is left as it was');
  writeTextAtomic(j.journal, kept);
  out(`moved; archive: ${bytesOf(check)} bytes (${j.archive})`);
  commitWord(j, out);
  return overBudget(bytesOf(kept), out);
}

function addRule(j, text, { out, now }) {
  const words = oneLine(text);
  if (bytesOf(words) > RULE_MAX) throw new Refused(`the rule is ${bytesOf(words)} bytes, over ${RULE_MAX}: shorten it (nothing written)`);
  const d = now();
  const two = (n) => String(n).padStart(2, '0');
  const day = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
  const rule = `- [ ] (${day}) ${words}`;
  if (!fs.existsSync(j.journal)) {
    // a journal always has a NOW entry: every reader and writer of the format looks for it
    const first = template(`- NOW (${d.toISOString().replace(/\.\d+Z$/, 'Z')}): no pause yet; the journal began with a standing rule.`);
    writeTextAtomic(j.journal, withRule(first.split('\n'), rule).join('\n'));
    out(`rule added; no journal yet: it is created: ${j.journal} (${j.why}; in git: ${j.inGit ? 'yes' : 'no'}, ${j.gitNote})`);
    commitWord(j, out);
    return 0;
  }
  const { lines, cr } = readJournal(j.journal);
  if (standingRules(lines).rules.some((l) => l.replace(/^- \[ \] (?:\(\d{4}-\d\d-\d\d\) )?/, '') === words)) {
    out(`this rule stands already: ${j.journal}`);
    return 0;
  }
  const next = withRule(lines, rule, cr).join('\n');
  writeTextAtomic(j.journal, next);
  out(`rule added: ${j.journal} (${bytesOf(next)} bytes)`);
  commitWord(j, out);
  overBudget(bytesOf(next), out);
  return 0;
}

// One writer at a time, or of two rules given at the same moment one is lost while both say «added». The lock file lies
// in turbo's own directory, never in the repository, whose status it would change.
const locked = (j, env, fn) => withFileLock(path.join(turboHome(env), 'locks', `journal-${createHash('sha256').update(dirKey(j.journal)).digest('hex').slice(0, 16)}.lock`), fn, {
  waitMs: 10000, staleMs: 60000, locked: () => new Refused('another turbo-run writes this journal just now; nothing written: try again'),
});

// turbo-run journal. Exit codes: 0; 1 refused (nothing written); 2 usage; 3 (rotate) the journal is still over its budget.
// A turbo worker (a lane, a build role) reads and never writes. deps: visibility(root) and now, for tests.
export function runJournalCommand(args, { start = process.cwd(), out, err, env = process.env, deps = {} }) {
  const p = parse(args);
  if (p.error !== undefined) {
    err(`${p.error ? `${p.error}; nothing was done\n` : ''}${JOURNAL_USAGE}`);
    return 2;
  }
  const worker = Boolean(env.TURBO_LANE || env.TURBO_BUILD_LANE);
  const writes = ['entry', 'rotate', 'rule'].includes(p.sub);
  try {
    if (writes && worker) throw new Refused('refused: a turbo worker session (a lane or a builder) does not write the journal; nothing written');
    const j = findJournal(start, { env, look: p.sub === 'show', ...(deps.visibility ? { visibility: deps.visibility } : {}) });
    const ctx = { out, err, env, worker, now: deps.now ?? (() => new Date()), dry: p.flags.has('--dry-run'), replace: p.flags.has('--replace-now') };
    if (p.sub === 'where') return where(j, ctx);
    if (p.sub === 'show') return show(j, ctx);
    writable(j, err);
    return locked(j, env, () => (p.sub === 'entry' ? writeEntry(j, p.rest[0], ctx) : p.sub === 'rotate' ? rotate(j, ctx) : addRule(j, p.rest.join(' '), ctx)));
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    err(e.message);
    return e.code;
  }
}
