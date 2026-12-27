import fs from 'node:fs';
import path from 'node:path';
import { JOURNAL_FILES, gsdCoreDir, isGsdRuntimeFile, literalPath, runDir } from './paths.mjs';
import { dirNameMatchesPhase, findPhaseDir, phaseArtifacts } from './phase-files.mjs';
import { gsdText } from './gates.mjs';
import { stateSync } from './state-sync.mjs';
import { describeRecord, recordFile, requestPush, retrying, stuckLine } from './push.mjs';
import { readJson, writeJsonAtomic } from './fsx.mjs';
import { MergeLocked, withMergeLock } from './merge-lock.mjs';
import { commitPendingAnswers } from './answers.mjs';
import { SlotRefused, mainBranch, readSlotRecord, releaseSlot, slotGit } from './slots.mjs';
import { completeStep, nextStep, readProgress } from './phase-progress.mjs';
import { readLaneStatus, writeLaneStatus } from './run-status.mjs';
import { appendInbox } from './inbox.mjs';
import { askOwner } from './questions.mjs';
import { SHARED_PLANNING, holdFile, integrateFile, trackedChanges } from './integrate.mjs';
import { joinMains, mainsChanged, mainsOwn, mainsWords, withoutMains } from './main-owns.mjs';
import { mergeRounds } from './config.mjs';
import { dropMerge } from './git-lock.mjs';
import { keepRequirementNotes, keptLine, openChecks, openLine } from './req-notes.mjs';

// Stage 4 §7.2: the supervisor merges a lane's verified phase into the main branch, without an LLM, one writer at a time
// (locks/merge). Its record per phase, written only here: run/p<N>-merge.json in the control root. merge_rounds is
// read through lib/config.mjs mergeRounds (reconcile R6).
export const mergeFile = (root, phase) => path.join(runDir(root), `p${phase}-merge.json`);
export const mergeState = (root, phase) => readJson(mergeFile(root, phase), null);

// v0.11.4 (#12, seen live twice): a merge record that waits on the owner after the lane's head went into
// main (phase.complete, the fingerprint or the push request failed after the merge; or a redo of that a crash cut
// short). Nothing of the lane is left to run: the owner's resume redoes the merge's last part (mergeReady with again)
// and never relaunches the lane. afterMerge is decided by git inside the merge lock; a record 0.11.3 wrote has none,
// and its post-merge reasons all end in «the merge stays». lib/supervisor.mjs repeats this test (it never imports the
// merge, a plugin).
export const heldAfterMerge = (mr) => (mr?.state === 'needs-owner' || mr?.state === 'merging')
  && (mr.afterMerge ?? (mr.state === 'needs-owner' && /; the merge stays$/.test(String(mr.reason ?? '')))) === true;

// v0.13.2 (the hunt of 2026-12-24): #12's loop on the other side of the merge. A merge git refused before anything reached
// main (a file of the user's in the way, a hook, a file a program keeps open) also leaves nothing of the lane to run: the
// owner's resume took the ready record away and relaunched the build, which found its close done and ended at once, three
// times, and the run halted; the finished phase never reached main. The resume merges the same ready record again
// (mergeReady with again). lib/supervisor.mjs repeats this test.
export const failedBeforeMain = (mr) => mr?.state === 'needs-owner' && mr.afterMerge === false && /; nothing was merged$/.test(String(mr.reason ?? ''));
// Nothing of the lane's ready record can be merged any more (relaunch: mergeLocked), or its merge failed and the resume
// took the record away: lib/build.mjs opens a finished close again, which gives a new one.
export const needsNewReady = (mr) => failedBeforeMain(mr) || mr?.state === 'relaunch';
// What the owner's resume redoes from the merge record; merging: a merge or a redo a stop cut short, or one a held git
// lock put off (the resume took its ready record away as well).
const redoable = (mr) => heldAfterMerge(mr) || failedBeforeMain(mr) || mr?.state === 'merging';
// v0.13.2: a merge that failed before it reached main leaves its record behind when its phase is then merged and closed by
// hand, and a later milestone may count its phases from 1 again. What was merged once steps aside for the new lane
// (lib/supervisor.mjs dropOldRound); this record did not, and the new lane's first resume redid that old merge: its head is
// in main, so the new phase read as merged, and GSD's refusal to complete it held it there. A record older than the job the
// slot holds is no merge of this lane.
const ofEarlierJob = (mr, lane) => !heldAfterMerge(mr) && Date.parse(mr.readyAt) < Date.parse(readSlotRecord(lane?.slotPath ?? '')?.job?.startedAt);

// v0.11.5: a merge held after it went into main because GSD would not complete the phase (phase.complete refused it,
// or the owner's redo found its verification not passed): GSD's words as this module recorded them, else null. Status
// and the brief say so in plain words with the next step.
const CLOSE_REFUSED = [
  /^phase\.complete failed after the merge of phase \S+: (.+); the merge stays$/s,
  /^phase \S+ is merged into main, but GSD does not complete it yet: (.+); the merge stays$/s,
];
export function closeRefused(mr) {
  if (!heldAfterMerge(mr) || mr.state !== 'needs-owner') return null;
  for (const re of CLOSE_REFUSED) {
    const m = re.exec(String(mr.reason ?? ''));
    if (m) return m[1].replace(/\s+/g, ' ').trim();
  }
  return null;
}

// v0.11.5: the phase's merge is over for good, so its build's salvage branches may leave their slot (lib/slots.mjs
// prepareSlot): released after push and CI, merged with its complete commit, or held after the merge while GSD lists
// the phase finished (completed by hand; seen live 2026-12-03, closed with turbo-run lane-status N done). v0.13.2: or,
// with no merge record at all, GSD lists it finished: a phase closed outside turbo left eight such branches in its slot,
// and the slot refused every later phase, with nothing but git by hand to mend it. finished: asked only in those two cases.
export const mergeSettled = (mr, finished = () => false) => mr?.state === 'released'
  || (mr?.state === 'merged' && mr.completed === true)
  || ((!mr || heldAfterMerge(mr)) && finished() === true);

const SHA = /^[0-9a-f]{40}$/;
const HOLD_RE = /^p(.+)-merge-hold\.json$/;
const ANSWERS_DIR = '.planning/turbo/answers/';
// v0.13.2: a merge on a busy disk is given longer than slotGit's 120 s: one killed there leaves its lock and half its files
const MERGE_TIMEOUT_MS = 5 * 60 * 1000;
// v0.13.2: a wait is told once it has stood this long (lib/wait.mjs STUCK_MS)
const WAIT_TOLD_MS = 3 * 60 * 1000;
const short = (s) => String(s ?? '').slice(0, 12);
const firstLine = (e) => String(e?.message ?? e).split(/\r?\n/)[0].slice(0, 300);
// git -z output as names
const zList = (s) => String(s ?? '').split('\0').map((x) => x.replace(/^\n+/, '')).filter(Boolean);
const gitOf = (deps) => deps.gitAt || slotGit(deps.env || process.env);
// 0 yes, 1 no; a missing object (128) reads as no
function isAncestor(git, root, a, b) {
  try {
    return git(root, ['merge-base', '--is-ancestor', a, b], { ok: true }) !== null;
  } catch {
    return false;
  }
}
function tryGit(git, root, args) {
  try {
    git(root, args);
    return true;
  } catch {
    return false;
  }
}

// a merge git refused, taken back
function undoMerge(git, root) {
  try {
    dropMerge(git, root);
  } catch { /* the index is held: the next check takes its own merge back */ }
}

const listed = (names, max = 5) => `${names.slice(0, max).join(', ')}${names.length > max ? ` and ${names.length - max} more` : ''}`;
// v0.13.2: another git command holds the index or a ref of the main checkout: the leading session commits there often, an
// editor or a status line refreshes the index. The merge of a slice waits such a lock out (lib/build-queue.mjs lockRetry);
// here every tick is a try, so the merge just waits for the next one, and turbo never removes a lock.
// (a yarn.lock among the files in a merge's way is no lock)
const GIT_LOCK = /Unable to create '[^'\r\n]*\.lock'|\b(?:index|HEAD|config|packed-refs)\.lock\b|Unable to write (?:new )?index|fatal: stash failed/i;
const lockHeld = (e) => GIT_LOCK.test(`${e?.message ?? ''}\n${e?.stderr ?? ''}`);
// (an old git names no lock: lib/git-lock.mjs dropMerge)
const lockReason = (git, root, e) => {
  const index = path.resolve(root, tryRead(git, root, ['rev-parse', '--git-path', 'index.lock']) || '.git/index.lock');
  const file = /'([^'\r\n]+\.lock)'/.exec(String(e?.stderr ?? ''))?.[1] ?? (fs.existsSync(index) ? index.split(path.sep).join('/') : null);
  return `another git command holds the main checkout${file ? ` (${file})` : ''}; when none runs, that lock file is a leftover to delete`;
};
// What stood in the way of a merge git refused, in one line. Seen on the owner's card until v0.13.2: «Merge with strategy
// ort failed.», the last line git prints; the names stand above it, each behind a tab, and a conflict's go to stdout.
function refusalOf(git, root, e) {
  const conflicts = zList(tryRead(git, root, ['diff', '--name-only', '-z', '--diff-filter=U']));
  if (conflicts.length) return `the two sides changed the same places in ${listed(conflicts)}`;
  const err = String(e?.stderr ?? '');
  const names = err.split(/\r?\n/).filter((l) => l.startsWith('\t')).map((l) => l.trim());
  if (names.length) return /untracked/.test(err) ? `files that git does not track lie in the main folder where the phase has its own: ${listed(names)} (move them away or delete them)` : `changed files are in the way: ${listed(names)}`;
  return err.split(/\r?\n/).find((l) => /^(?:error|fatal): /.test(l))?.slice(0, 300) ?? firstLine(e);
}
function tryRead(git, root, args) {
  try {
    return git(root, args);
  } catch {
    return '';
  }
}


// The phases whose owner chose to wait while main moves too fast (decision D16): L1 starts no new phase while any.
export function mergeHolds(root) {
  let names = [];
  try {
    names = fs.readdirSync(runDir(root));
  } catch {
    return [];
  }
  return names.map((n) => HOLD_RE.exec(n)?.[1]).filter(Boolean).sort();
}

// The owner's card when main moves faster than the phase can merge (spec §7.2 p.3): plain words, the recommended first.
const MERGE_CARD = {
  en: (phase, n) => ({
    question: `Phase ${phase} cannot be merged: the main branch keeps changing before the phase catches up with it`,
    context: `Turbo asked the phase to catch up ${n} times in a row, and each time another merge came first.`,
    options: [
      { label: 'Wait', description: 'Turbo starts no new phases until this one is merged, and the phase catches up once more.' },
      { label: 'I will merge it myself', description: 'The phase stops here; you merge it into the main branch yourself and then resume it.' },
    ],
    recommended: 1,
  }),
  ru: (phase, n) => ({
    question: `Фазу ${phase} не удаётся влить: основная ветка меняется быстрее, чем фаза успевает её догнать`,
    context: `Turbo ${n} раз подряд просил фазу догнать основную ветку, и каждый раз раньше вливалось что-то другое.`,
    options: [
      { label: 'Подождать', description: 'Turbo не запускает новые фазы, пока эта не вольётся, а фаза догоняет основную ветку ещё раз.' },
      { label: 'Волью сам', description: 'Фаза останавливается; вы сами вливаете её в основную ветку и затем возобновляете её.' },
    ],
    recommended: 1,
  }),
};

// Why the main checkout cannot take a merge now, or null (decision D7): on the job's main branch, no merge in progress,
// no tracked change except the owner's answers (committed after the merge, decision D6) and, since v0.13.2, GSD's own
// runtime files (nobodysWork).
export function mainNotReady(git, root, want) {
  let branch;
  try {
    branch = mainBranch(root, { git });
  } catch (e) {
    if (e instanceof SlotRefused) return e.message;
    throw e;
  }
  if (branch !== want) return `the main checkout is on ${branch}, not on ${want}`;
  if (git(root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { ok: true }) !== null) return 'a merge is in progress in the main checkout';
  const dirty = trackedChanges(git, root, { look: true }).filter((c) => !c.path.startsWith(ANSWERS_DIR) && !nobodysWork(c)).map((c) => c.path);
  if (dirty.length) return `the main checkout has uncommitted changes: ${listed(dirty)}`;
  return null;
}
// v0.13.2 (the hunt of 2026-12-24): a project that has GSD's .planning/state.json in git: GSD rewrites it at every step
// anyone runs in main and never commits it, so every finished phase waited until a person committed a file no person had
// changed. As in a slot (issue #6, lib/integrate.mjs realChanges) it goes back to HEAD right before the merge.
const nobodysWork = (c) => c.xy === ' M' && isGsdRuntimeFile(c.path);
function dropNobodysWork(git, root) {
  const files = trackedChanges(git, root, { look: true }).filter(nobodysWork).map((c) => c.path);
  if (files.length) git(root, ['checkout', '-q', 'HEAD', '--', ...files.map((f) => `:(literal)${f}`)]);
}
// The kind of such a wait: the owner is told once per kind.
const waitKind = (why) => (/ uncommitted changes: /.test(why) ? 'dirty' : /^a merge is in progress/.test(why) ? 'merge' : 'branch');

const DIGEST = /^v\d+:sha256:[0-9a-f]{64}$/;
// GSD 1.16 isSharedPlanningDoc: a direct child of .planning/ never enters a phase's digest
const SHARED_DOC = /^\.planning\/[^/]+$/;

// covered_files and covered_digest of a *-VERIFICATION.md frontmatter (GSD 1.16 #4155): a block or a flow list, quoted
// or plain values. null for a report without both (GSD's legacy mtime check).
export function verificationFingerprint(text) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(String(text ?? '').replace(/^\uFEFF/, ''));
  if (!fm) return null;
  const lines = fm[1].split(/\r?\n/);
  const unquote = (s) => s.trim().replace(/^(["'])(.*)\1$/, '$2');
  let files = null;
  let digest = null;
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([\w-]+):[ \t]*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    if (kv[1] === 'covered_digest') digest = unquote(kv[2]);
    if (kv[1] !== 'covered_files') continue;
    const flow = /^\[(.*)\]$/.exec(kv[2].trim());
    if (flow) files = flow[1].split(',').map(unquote).filter(Boolean);
    else {
      files = [];
      while (i + 1 < lines.length && /^\s*-\s+/.test(lines[i + 1])) files.push(unquote(lines[++i].replace(/^\s*-\s+/, '')));
    }
  }
  return files?.length && digest ? { files, digest } : null;
}

// The report with its one covered_digest line carrying digest, its quotes and line ending kept; null unless the
// frontmatter has exactly one such line (decision D11).
export function restampDigest(text, digest) {
  let n = 0;
  const out = String(text).replace(/^(---\r?\n[\s\S]*?\r?\n---)/, (fm) => fm.replace(/^(covered_digest:[ \t]*)(["']?)[^\r\n"']*\2([ \t]*)$/gm, (_, key, q, tail) => {
    n += 1;
    return `${key}${q}${digest}${q}${tail}`;
  }));
  return n === 1 ? out : null;
}

// The report without these of its covered_files, its line ends and the rest kept (v0.13.3: a file of turbo's own the
// lane's branch had and the main branch has not, lib/main-owns.mjs: GSD can take no fingerprint over a file that is not
// there, so the merged phase was held by a report that named it).
export function dropCovered(text, files) {
  const kept = (v) => !files.includes(v.trim().replace(/^(["'])(.*)\1$/, '$2'));
  return String(text).replace(/^(\uFEFF?---\r?\n[\s\S]*?\r?\n---)/, (fm) => {
    let inside = false;
    return fm.split(/(?<=\n)/).flatMap((line) => {
      const flow = /^(covered_files:[ \t]*\[)(.*)(\][ \t]*\r?\n?)$/.exec(line);
      if (flow) return [`${flow[1]}${flow[2].split(',').filter(kept).join(',').trimStart()}${flow[3]}`];
      if (/^[\w-]+:/.test(line)) inside = /^covered_files:/.test(line);
      const item = inside ? /^\s*-\s+(.*?)\r?\n?$/.exec(line) : null;
      return item && !kept(item[1]) ? [] : [line];
    }).join('');
  });
}

// decision D13: state-sync's own commit is folded into the merge's one commit
export function quietCommits(gsd) {
  return (args) => (args[0] === 'commit' ? { committed: false, skipped: true, reason: 'the turbo merge commits it' } : gsd(args));
}

function gsdOf(root, deps) {
  if (deps.gsd) return deps.gsd;
  return (args, { cwd }) => {
    const core = gsdCoreDir(root);
    if (!core) throw new Error('gsd-core not found (run turbo-run doctor)');
    return gsdText(core, cwd, args);
  };
}
const jsonOf = (text) => {
  const s = String(text ?? '');
  const at = s.indexOf('{');
  try {
    return at < 0 ? null : JSON.parse(s.slice(at));
  } catch {
    return null;
  }
};
function syncState(root, phase, deps) {
  if (deps.stateSync) return deps.stateSync(root, phase);
  const gsd = gsdOf(root, deps);
  return stateSync({ root, phase, gsd: quietCommits((args) => jsonOf(gsd(args, { cwd: root }))) });
}

// Every tracked change under .planning/ in one commit (decision D13); the new head, or null when nothing changed. Owner
// answers are left out (review M10): they go in their own commit (commitPendingAnswers).
const PLANNING_SPEC = ['--', '.planning', ':(exclude).planning/turbo/answers'];
// #45: the archive of STATE.md, which GSD's state pruning in phase.complete and turbo's own state-sync write. The first
// time it is a new file, and add -u alone leaves it untracked in the main checkout: the complete commit takes it in
// (archive). No other commit does: after a failed phase.complete it holds half a step.
const STATE_ARCHIVE = '.planning/STATE-ARCHIVE.md';
function commitPlanning(git, root, message, { archive = false } = {}) {
  if (archive && zList(git(root, ['ls-files', '--others', '--exclude-standard', '-z', '--', STATE_ARCHIVE])).length) git(root, ['add', '--', STATE_ARCHIVE]);
  if (!zList(git(root, ['diff', '--name-only', '-z', 'HEAD', ...PLANNING_SPEC])).length) return null;
  // v0.13.2: these paths alone, never the whole index: what somebody staged in main meanwhile stays staged, for their commit
  git(root, ['commit', '-q', '-m', message, ...PLANNING_SPEC]);
  return git(root, ['rev-parse', 'HEAD']);
}

const relOf = (root, file) => path.relative(root, file).split(path.sep).join('/');
// The phase's verification report, repository-relative, or null.
function reportOf(root, phase) {
  const dir = findPhaseDir(root, phase);
  const name = dir ? phaseArtifacts(dir).verification : null;
  return name ? relOf(root, path.join(dir, name)) : null;
}

// Review I3: the files the supervisor itself edits after a merge (phase.complete, state-sync, the re-stamp). Their
// uncommitted edits, left by a crash or a failed step, are put back to HEAD so main stays clean for the other lanes and
// a restart redoes them; keep names those to leave alone. Never a reset: only these paths. only: which of the changed
// ones; before: called with them ahead of the put-back.
function restoreOwn(git, root, phase, { keep = [], only = (files) => files, before = () => {} } = {}) {
  const report = reportOf(root, phase);
  const own = [...SHARED_PLANNING, STATE_ARCHIVE, '.planning/state.json', ...(report ? [report] : [])].filter((f) => !keep.includes(f));
  const dirty = only(zList(git(root, ['diff', '--name-only', '-z', 'HEAD', '--', ...own.map(literalPath)])));
  if (!dirty.length) return dirty;
  before(dirty);
  git(root, ['checkout', 'HEAD', '--', ...dirty.map(literalPath)]);
  return dirty;
}

// v0.13.2 (the hunt of 2026-12-24): what a stop in the middle of a merge leaves in those files may be the user's as well: a
// phase they added to ROADMAP.md before the next start was put back to HEAD, at every check, with one line in the log.
// The merge record says since when the supervisor itself writes there (writing: null before its first write and once its
// leftovers went back; none in a record of an older turbo). Without that mark nothing is put back: main waits, as for any
// uncommitted change. With it, a file written longer after it than one step takes is the user's too; what goes back is
// kept in git first (KEPT_MAIN), for the two cannot be told apart in one file.
const OWN_WRITE_MS = 5 * 60 * 1000;
function halfWritten(root, mr, files) {
  if (mr.writing === null) return [];
  if (mr.writing === undefined) return files;
  return files.filter((f) => !((fs.statSync(path.join(root, ...f.split('/')), { throwIfNoEntry: false })?.mtimeMs ?? 0) > Date.parse(mr.writing) + OWN_WRITE_MS));
}
const KEPT_MAIN = 'refs/turbo/kept/main';
function keepChanges(git, root, now) {
  const sha = git(root, ['stash', 'create']);
  if (!sha) throw new Error('git stash create kept nothing');
  const ref = `${KEPT_MAIN}-${now.toISOString().replace(/[-:]|\.\d+/g, '')}`;
  git(root, ['update-ref', ref, sha]);
  return ref;
}

// Smoke F6: GSD 1.16 publishes .planning/state.json, its machine-readable state, after every phase.* and state.* step
// that wrote planning files (state-contract.cjs), and neither commits nor ignores it. The supervisor's phase.complete
// and state-sync would leave one in the main checkout for good: one main did not have before (before: false) goes
// again unless git tracks it; the owner's own (their GSD keeps one there) stays, updated. A removal that failed (a
// scanner holding the file) leaves a mark in the run directory, so the next merge still counts the file as turbo's.
const GSD_STATE = '.planning/state.json';
const gsdStateFile = (root) => path.join(root, ...GSD_STATE.split('/'));
const gsdStateMark = (root) => path.join(runDir(root), 'gsd-state-left');
const mainHadGsdState = (root) => fs.existsSync(gsdStateFile(root)) && !fs.existsSync(gsdStateMark(root));
function dropGsdState(git, root, before) {
  const file = gsdStateFile(root);
  if (before !== false || !fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return false;
  if (git(root, ['ls-files', '--', GSD_STATE])) return false;
  try {
    // maxRetries (EBUSY, EPERM) needs recursive; the path is a plain file
    fs.rmSync(file, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
  } catch (e) {
    fs.writeFileSync(gsdStateMark(root), `${new Date().toISOString()}\n`);
    throw e;
  }
  fs.rmSync(gsdStateMark(root), { force: true });
  return true;
}

// Review I4: the report in main and in the lane differ only in the covered_digest line the supervisor re-stamped.
function sameButDigest(git, root, a, b, rel) {
  const norm = (sha) => String(git(root, ['show', `${sha}:${rel}`], { ok: true }) ?? '').replace(/\r\n/g, '\n').replace(/^covered_digest:.*$/m, '');
  try {
    return norm(a) === norm(b);
  } catch {
    return false;
  }
}

// #18 (prep merges while a finished phase waited for its merge: each one cost a reintegrate round, a full test run):
// main moved past the lane's base only inside other phases' directories under .planning/phases (what prep jobs merge),
// in files the lane did not change, so the merge cannot conflict and nothing the lane built or tested differs.
// #32 (v0.11.9: an answer given while a phase waited for its merge is committed on main at once, «docs(turbo): …
// answer …», and each one cost the closing phase a round and a full run; three in a row used the rounds up, so no
// card could be answered during any close): the same holds for turbo's own tracked records under .planning/turbo
// (the answers, the lane markup, the settings), the answers of the closing phase's own cards included. And for the
// leading session's journal and its archive (lib/journal.mjs): it is committed the hour something is decided.
// -> { files, where } | null (main moved otherwise, or git cannot tell: a round as before)
function quietMove(git, root, phase, rec, lane, head) {
  if (!isAncestor(git, root, rec.base, head)) return null;
  try {
    const moved = zList(git(root, ['diff', '--name-only', '-z', '--no-renames', rec.base, head]));
    // the lane's own changes, read in its slot (main has not fetched its head yet)
    const own = new Set(zList(git(lane.slotPath, ['diff', '--name-only', '-z', '--no-renames', rec.base, rec.head])));
    // (v0.13.3: but for what the merge does not take from the lane: main's copy of those files stands whatever it is)
    for (const f of mainsChanged(git, lane.slotPath, { fork: rec.base, head: rec.head, phase })) if (f.text === undefined) own.delete(f.file);
    const other = (f) => {
      const parts = f.split('/');
      return parts.length >= 4 && parts[0] === '.planning' && parts[1] === 'phases' && !dirNameMatchesPhase(parts[2], phase) && !own.has(f);
    };
    const record = (f) => f.startsWith('.planning/turbo/') && !own.has(f);
    const journal = (f) => JOURNAL_FILES.has(f) && !own.has(f);
    if (!moved.length || !moved.every((f) => other(f) || record(f) || journal(f))) return null;
    const where = [moved.some(record) ? 'turbo\'s own records' : null, moved.some(other) ? 'other phases\' directories' : null, moved.some(journal) ? 'the journal' : null].filter(Boolean).join(' and ');
    return { files: moved.length, where };
  } catch {
    return null;
  }
}

// Inside the merge lock, synchronous (withFileLock releases when fn returns): every git and gsd-tools call is sync, and
// the notifications are returned for mergeReady to send after the lock. again: the redo of a merge held after it went
// into main (heldAfterMerge), rec rebuilt from the merge record.
function mergeLocked(ctx, lane, rec, { again = false } = {}) {
  const { root, config, deps } = ctx;
  const git = gitOf(deps);
  const phase = String(lane.phase);
  const nowDate = deps.now ? deps.now() : new Date();
  const now = nowDate.toISOString();
  const notes = [];
  // (never the record of an earlier phase of the same number, ofEarlierJob: its completed made this one's phase.complete
  // look done, so the phase was merged and stayed open in ROADMAP.md, and its rounds counted as this one's)
  const last = mergeState(root, phase);
  const mr = last && !ofEarlierJob(last, lane) ? last : { v: 1, phase, rounds: 0 };
  const save = (fields) => writeJsonAtomic(mergeFile(root, phase), Object.assign(mr, fields, { at: now }));
  const wait = (reason) => ({ result: { outcome: 'wait', reason }, notes });
  // a wait the owner may have to end, told once per ready record and kind, when it lasts (WAIT_TOLD_MS). Until v0.13.2 a
  // notification went out at once, for a change committed half a minute later, and again for every further file the owner
  // touched while they worked on. waitNotified keeps its newest words, which lib/wait.mjs reads.
  const waits = (kind, why) => {
    const mine = mr.waitFor === rec.at;
    const since = mine && mr.waitKind === kind ? mr.waitSince : now;
    const told = mine && Array.isArray(mr.waitTold) ? mr.waitTold : [];
    const tell = !told.includes(kind) && nowDate - Date.parse(since) >= WAIT_TOLD_MS;
    if (tell) notes.push(['mergeWaiting', { phase, why }]);
    if (tell || !mine || mr.waitKind !== kind || mr.waitNotified !== why) save({ waitFor: rec.at, waitKind: kind, waitSince: since, waitTold: tell ? [...told, kind] : told, waitNotified: why });
    return wait(why);
  };
  // a held git lock: the record stays merging, so the next check goes on with this same ready record
  const locked = (e) => {
    try {
      if (mr.writing) restoreOwn(git, root, phase);
      save({ writing: null });
    } catch { /* the index is held: the next check puts them back */ }
    return waits('lock', lockReason(git, root, e));
  };
  const done = (result, fields) => {
    save({ writing: null, ...fields, readyAt: rec.at, outcome: result.outcome, reason: result.reason ?? null });
    return { result, notes };
  };
  // before each step that writes main's planning files (halfWritten); the clock the files' own times come from
  const writes = () => save({ writing: new Date().toISOString() });
  // L1's mergeStep tells the owner about a needs-owner outcome (laneNeedsOwner, once per lane). Review I1: the lane
  // record stays ready (a needs-owner record would make L1's lane status tell the owner again); D5 makes later calls
  // wait, and the owner's resume relaunches the lane, or (afterMerge, #12) redoes the merge's last part. The
  // supervisor's own half-done planning edits are put back (I3). extra: what the result carries besides (GSD's verdict).
  const owner = (reason, fields = {}, extra = {}) => {
    try {
      restoreOwn(git, root, phase);
    } catch (e) {
      deps.log(`merge p${phase}: planning files not restored: ${firstLine(e)}`);
    }
    return done({ outcome: 'needs-owner', reason, ...extra }, { state: 'needs-owner', afterMerge: isAncestor(git, root, rec.head, 'HEAD'), ...fields });
  };
  // decision D5: one decision per ready record; only a merge a crash interrupted is taken up again, and (#12) the
  // owner's redo of one held after it went into main
  if (!again && mr.readyAt === rec.at && mr.state !== 'merging') return wait(`phase ${phase}'s ready record was handled already (${mr.state})`);
  if (again && !redoable(mr)) return wait(`phase ${phase}'s merge holds no more (${mr.state ?? 'no merge record'})`);
  const wasInMain = heldAfterMerge(mr);
  const want = readSlotRecord(lane.slotPath)?.job?.base?.branch;
  if (!want) return wait(`slot ${lane.slot} holds no job record for phase ${phase}`);
  // review I3, M8: a merge this record started and a crash interrupted: its own conflicted merge is aborted, and its own
  // uncommitted planning edits after the merge are redone from HEAD
  if (mr.state === 'merging' && mr.readyAt === rec.at) {
    if (git(root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { ok: true }) === rec.head) tryGit(git, root, ['merge', '--abort']);
    if (isAncestor(git, root, rec.head, 'HEAD')) {
      try {
        let ref = null;
        const put = restoreOwn(git, root, phase, { only: (files) => halfWritten(root, mr, files), before: () => { ref = keepChanges(git, root, nowDate); } });
        if (put.length) deps.log(`merge p${phase}: redoing after a restart: ${put.join(', ')} put back to HEAD; what they held is kept (git show ${ref}:${put[0]})`);
        if (mr.writing !== null) save({ writing: null });
      } catch (e) {
        deps.log(`merge p${phase}: planning files not put back after a restart: ${firstLine(e)}`);
      }
    }
  }
  const why = mainNotReady(git, root, want);
  if (why) return waits(waitKind(why), why);
  const head = git(root, ['rev-parse', 'HEAD']);
  // F6: whether main had GSD's state.json before this ready record's first try; a restart keeps the first try's answer
  const resumed = mr.state === 'merging' && mr.readyAt === rec.at;
  const gsdStateBefore = resumed && typeof mr.gsdStateBefore === 'boolean' ? mr.gsdStateBefore : mainHadGsdState(root);
  // decision D9: the lane's head already in main (a restart after a crash, a repeat after needs-owner): no second merge
  const inMain = isAncestor(git, root, rec.head, 'HEAD');
  // #12, v0.13.2: nothing of this ready record can be merged any more: the lane runs again, and its close gives a new one
  // (needsNewReady)
  const relaunch = (reason) => {
    save({ state: 'relaunch', outcome: 'relaunch', reason, afterMerge: false });
    return { result: { outcome: 'relaunch', reason }, notes };
  };
  if (again && wasInMain && !inMain) return relaunch(`main no longer holds the lane's head ${short(rec.head)} of phase ${phase}`);
  if (again && readLaneStatus(root, phase)?.status !== 'ready') {
    // #12: the owner's resume removed the lane's ready record (handBack); it goes back as it was, so the lane reads as
    // merged and waiting (status, view) and, once merged, waits for push and CI on it as after any merge
    writeLaneStatus(root, phase, 'ready', { reason: inMain ? 'merged into main; its close waited for the owner' : 'its merge waited for the owner', at: rec.at, fields: { base: rec.base, head: rec.head, branch: rec.branch, slot: lane.slot } });
  }
  let mergeSha = inMain ? (mr.mergeSha ?? null) : null;
  if (!inMain) {
    const quiet = head === rec.base ? null : quietMove(git, root, phase, rec, lane, head);
    if (head !== rec.base && !quiet) {
      // spec §7.2 p.3: main moved since the lane's integrate; up to merge_rounds in a row, then the owner (D16)
      const max = mergeRounds(config);
      const hold = readJson(holdFile(root, phase), null);
      const fresh = typeof hold?.at === 'string' && hold.at !== mr.holdAt;
      const round = (fresh ? 0 : Number(mr.rounds) || 0) + 1;
      const holdFields = fresh ? { holdAt: hold.at } : {};
      if (round > max) {
        const lang = config.lang === 'ru' ? 'ru' : 'en';
        const asked = askOwner(root, phase, MERGE_CARD[lang](phase, max), { lang, now: nowDate });
        // review I2: the card reaches the owner through the question channel (askOwner recorded needs-owner); L1 gets
        // wait, so it sends no laneNeedsOwner on top of it
        const reason = `the main branch moved ${max} times in a row before phase ${phase} could be merged; owner question ${asked.question.id}`;
        // #12: no hold after the merge: the lane is relaunched to read the card's answer (lib/build.mjs mergeRoundsCard)
        save({ state: 'needs-owner', rounds: max, ...holdFields, readyAt: rec.at, outcome: 'needs-owner', reason, afterMerge: false });
        return { result: { outcome: 'wait', reason, card: asked.question.id }, notes };
      }
      appendInbox(root, phase, { kind: 'reintegrate', base: head, was: rec.base, round, of: max }, { now: nowDate });
      return done({ outcome: 'reintegrate', reason: `main is at ${short(head)}, the lane integrated ${short(rec.base)} (round ${round} of ${max})` }, { state: 'reintegrate', rounds: round, ...holdFields, afterMerge: false });
    }
    // spec §7.2 p.2 (D8): exactly the tip the lane verified and reported ready
    git(root, ['fetch', '--quiet', '--no-tags', lane.slotPath, `refs/heads/${lane.branch}`]);
    const tip = git(root, ['rev-parse', 'FETCH_HEAD']);
    if (tip !== rec.head) {
      const moved = `the lane's branch ${lane.branch} is at ${short(tip)}, not at the ${short(rec.head)} it reported ready`;
      return again ? relaunch(moved) : wait(`${moved}; waiting for its next ready`);
    }
    // v0.13.3 (lib/main-owns.mjs): the owner's answers, turbo's settings and records are the main branch's own. What of them the
    // lane's branch changed and turbo-run integrate did not put back (a commit after it, a lane that reported ready under
    // an older turbo) stays out: merged is the lane's head with those files as main has them. The phase never waits for it
    let without = null;
    save({ state: 'merging', readyAt: rec.at, laneHead: rec.head, base: rec.base, slot: lane.slot, branch: lane.branch, mergeSha: null, waitNotified: null, gsdStateBefore, afterMerge: false, writing: null });
    try {
      // (in here: a branch git cannot write out so, a path it calls invalid, is the owner's card as any refused merge is)
      without = withoutMains(git, root, { fork: git(root, ['merge-base', 'HEAD', rec.head]), head: rec.head, main: head, phase });
      dropNobodysWork(git, root);
      git(root, ['merge', '--no-ff', '--no-edit', '-m', `Merge phase ${phase} (turbo lane ${lane.slot})`, without?.sha ?? rec.head], { timeout: MERGE_TIMEOUT_MS });
    } catch (e) {
      const why = refusalOf(git, root, e);
      undoMerge(git, root);
      if (lockHeld(e)) return locked(e);
      return owner(`merging phase ${phase} into ${want} failed: ${why}; nothing was merged`);
    }
    mergeSha = git(root, ['rev-parse', 'HEAD']);
    save({ mergeSha });
    if (without) deps.log(`merge p${phase}: ${mainsWords(without.files)}: ${want}'s copy stands, the branch's change is not merged (only the main folder changes the owner's answers, the settings and turbo's own files); what the branch had: ${without.files.map((f) => `git show ${short(rec.head)}:${f.file}`).join(' · ')}`);
    // told once per phase and change, those that turbo-run integrate put back in the lane included
    const mains = joinMains(readJson(integrateFile(root, phase), null)?.mains ?? [], (without?.files ?? []).map((f) => ({ ...f, from: rec.head })));
    const files = mainsWords(mains);
    if (mains.length && mr.mainsTold !== files) {
      save({ mainsTold: files });
      notes.push(['mainsKept', { phase, files, see: mains.map((f) => `git show ${short(f.from)}:${f.file}`).join(' ; ') }]);
    }
    if (quiet) deps.log(`merge p${phase}: main moved to ${short(head)} after the lane's base ${short(rec.base)} only in ${quiet.where} (${quiet.files} file${quiet.files === 1 ? '' : 's'}): merged without another round`);
  } else if (mr.state !== 'merging') {
    // #12: a redo a crash cuts short still holds after the merge (heldAfterMerge)
    save({ state: 'merging', readyAt: rec.at, laneHead: rec.head, base: rec.base, slot: lane.slot, branch: lane.branch, waitNotified: null, gsdStateBefore, afterMerge: again, writing: null });
  }
  // decision D6: the owner's answers that came in meanwhile go on top of the merge
  try {
    commitPendingAnswers(root);
  } catch (e) {
    deps.log(`merge p${phase}: owner answers not committed: ${firstLine(e)}`);
  }
  // spec §7.2 p.4 (S3, D10, D11): the covered files are the lane's blobs; this checkout's bytes may differ (core.autocrlf),
  // so the fingerprint is taken again here and written into the report
  const gsd = gsdOf(root, deps);
  let stage = 'the verification fingerprint';
  let stamped = false;
  try {
    const dir = findPhaseDir(root, phase);
    const name = dir ? phaseArtifacts(dir).verification : null;
    const file = name ? path.join(dir, name) : null;
    // GSD's verdict on the phase's current report, asked at most once: { status, next_action }
    let verdict;
    const verification = () => {
      verdict ??= (dir && jsonOf(gsd(['verification', 'status', dir], { cwd: root }))) || {};
      return verdict;
    };
    // review I4: a restart after the complete commit and before the record said so finds that commit after the lane's
    // head; so does the redo (#12) after the owner ran phase.complete and committed it by hand under this subject
    stage = 'reading the main branch\'s log';
    const completeSubject = `docs(phase-${phase}): complete phase (turbo merge)`;
    const completed = mr.completed || String(git(root, ['log', '--format=%s', `${rec.head}..HEAD`])).split(/\r?\n/).includes(completeSubject);
    if (again && !completed) {
      // #12: the redo completes the phase only once GSD's verification passes (fixed on main by hand or by a gap
      // round); until then the hold stays, with what GSD says is missing, and nothing is written
      stage = 'gsd-tools verification status';
      const v = verification();
      if (v.status !== 'passed') {
        const action = String(v.next_action ?? '').replace(/\s+/g, ' ').trim();
        return owner(`phase ${phase} is merged into main, but GSD does not complete it yet: its verification is ${v.status || 'unknown'}${action ? ` (${action.replace(/\.$/, '')})` : ''}; the merge stays`, { mergeSha }, { verification: v.status ?? null, action });
      }
    }
    stage = 'the verification fingerprint';
    const fp = file ? verificationFingerprint(fs.readFileSync(file, 'utf8')) : null;
    if (fp) {
      const ofMain = mainsOwn(root, phase);
      const gone = fp.files.filter((f) => ofMain(f) && !fs.existsSync(path.join(root, ...f.split('/'))));
      if (gone.length === fp.files.length) gone.length = 0; // a report over nothing else says nothing: GSD answers for it
      fp.files = fp.files.filter((f) => !gone.includes(f));
      const relDir = relOf(root, dir);
      const report = relOf(root, file);
      // (v0.13.3: turbo's own files are main's whatever the lane had: no part of what it built)
      const differ = zList(git(root, ['diff', '--name-only', '-z', '--no-renames', rec.head, 'HEAD', '--', ...fp.files.map(literalPath), relDir]))
        .filter((f) => !SHARED_DOC.test(f) && !ofMain(f) && !(f === report && sameButDigest(git, root, rec.head, 'HEAD', report)));
      const digest = String(gsd(['query', 'verification.fingerprint', dir, ...fp.files, '--raw'], { cwd: root })).trim();
      if (!DIGEST.test(digest)) return owner(`gsd-tools verification.fingerprint gave no digest for phase ${phase} (${digest.slice(0, 80)}); the merge stays`, { mergeSha });
      if (differ.length) {
        // #12: a fix on main after the merge (a missing file written, the verifier run again) leaves the phase's files
        // apart from the lane's head. The current report's covered set decides then: its digest over today's bytes, and
        // GSD's passed. Anything else (a covered file changed with no new verification) stays the owner's.
        const list = `${differ.slice(0, 10).join(', ')}${differ.length > 10 ? ` and ${differ.length - 10} more` : ''}`;
        stage = 'gsd-tools verification status';
        if (digest !== fp.digest || verification().status !== 'passed') return owner(`the merged tree differs from what phase ${phase}'s verification covered: ${list}; the merge stays`, { mergeSha });
        deps.log(`merge p${phase}: the merged tree differs from the lane's head (${list}) and GSD's current verification passed over it`);
        stage = 'the verification fingerprint';
      }
      if (digest !== fp.digest || gone.length) {
        const now = fs.readFileSync(file, 'utf8');
        const text = restampDigest(gone.length ? dropCovered(now, gone) : now, digest);
        if (text === null) return owner(`phase ${phase}'s verification report has no single covered_digest line to re-stamp; the merge stays`, { mergeSha });
        writes();
        fs.writeFileSync(file, text);
        stamped = true;
      }
    }
    if (!completed) {
      // spec §7.2 p.5 (G6, D12, D13): GSD marks the phase in ROADMAP, REQUIREMENTS and STATE; turbo commits once
      stage = 'gsd-tools query phase.complete';
      // GSD 1.22 ticks a requirement row whose Status carries a note and drops the note: such rows go back as written
      let kept = [];
      let ticked = [];
      const archiveFile = path.join(root, ...STATE_ARCHIVE.split('/'));
      const hadArchive = fs.existsSync(archiveFile);
      writes();
      try {
        ({ kept, ticked } = keepRequirementNotes(root, () => gsd(['query', 'phase.complete', phase], { cwd: root })));
      } catch (e) {
        // review I3: what phase.complete half wrote goes back first, so the re-stamp is committed alone (D12)
        restoreOwn(git, root, phase, { keep: [relOf(root, file ?? root)] });
        // #45: an archive this failed step wrote as a new file holds rows that are back in STATE.md now
        if (!hadArchive) fs.rmSync(archiveFile, { force: true });
        const stampSha = stamped ? commitPlanning(git, root, `docs(phase-${phase}): re-stamp verification after the merge (turbo merge)`) : null;
        return owner(`phase.complete failed after the merge of phase ${phase}: ${firstLine(e)}; the merge stays`, { mergeSha, stampSha });
      }
      if (kept.length) deps.log(`merge p${phase}: ${keptLine(kept)}`);
      const open = openLine(ticked, dir ? openChecks(dir) : 0);
      if (open) deps.log(`merge p${phase}: ${open}`);
      stage = 'state-sync';
      writes();
      try {
        syncState(root, phase, deps);
      } catch (e) {
        deps.log(`merge p${phase}: state-sync: ${firstLine(e)}`);
      }
      stage = 'the commit';
      writes();
      save({ completed: true, completeSha: commitPlanning(git, root, completeSubject, { archive: true }), writing: null, ...(kept.length ? { keptRequirements: kept } : {}) });
    } else if (stamped) {
      // a fix merged after the phase was completed (red CI): only the fingerprint
      stage = 'the commit';
      commitPlanning(git, root, `docs(phase-${phase}): re-stamp verification (turbo merge)`);
    }
  } catch (e) {
    if (lockHeld(e)) return locked(e);
    return owner(`${stage} failed after the merge of phase ${phase}: ${firstLine(e)}; the merge stays`, { mergeSha });
  } finally {
    try {
      dropGsdState(git, root, gsdStateBefore);
    } catch (e) {
      deps.log(`merge p${phase}: ${GSD_STATE} not removed: ${firstLine(e)}`);
    }
  }
  // spec §7.2 p.6 (D14): main goes to the remote through the supervisor's push work; red CI reaches this phase's inbox
  const finalSha = git(root, ['rev-parse', 'HEAD']);
  let pushRequestId = null;
  if (config.push?.mode && config.push.mode !== 'off') {
    try {
      pushRequestId = requestPush({ root, phase, point: 'phase', settings: config.push, git: deps.git, now: nowDate }).request?.id ?? null;
    } catch (e) {
      return owner(`the push request for main after phase ${phase} failed: ${firstLine(e)}; the merge stays`, { mergeSha });
    }
  }
  return done({ outcome: 'merged', sha: finalSha }, { state: 'merged', rounds: 0, mergeSha, finalSha, pushRequestId, completed: true, ciRed: null, ownerNotified: null, afterMerge: false });
}

// Stage 4 §7.2, called by L1 for a lane whose record says ready. At most one decision per ready record (D5); every
// other call waits. Notifications go out after the lock (D19): only mergeWaiting, since L1 notifies needs-owner itself.
// v0.11.4 (#12): again, called by L1 at the owner's resume of a merge held after it went into main (heldAfterMerge):
// its last part again (GSD's verification, phase.complete, the complete commit, the push request), never a second
// merge (D9). The resume removed the ready record: the merge record's copy of it is taken. -> also 'relaunch' (the lane's
// head is not in main, or nothing holds): L1 relaunches the lane as before. v0.13.2: also at the owner's resume of a merge
// that failed before it reached main (failedBeforeMain) or that a stop cut short: the same ready record merged again.
export async function mergeReady(ctx, lane, { again = false } = {}) {
  const { root, deps } = ctx;
  const phase = String(lane?.phase ?? '');
  let rec;
  if (again) {
    const mr = mergeState(root, phase);
    if (!redoable(mr) || ofEarlierJob(mr, lane) || !SHA.test(String(mr.base ?? '')) || !SHA.test(String(mr.laneHead ?? '')) || (mr.branch && mr.branch !== lane?.branch)) {
      return { outcome: 'relaunch', reason: `phase ${phase} has no merge to redo (${mr?.state ?? 'no merge record'})` };
    }
    rec = { status: 'ready', at: mr.readyAt, base: mr.base, head: mr.laneHead, branch: lane.branch };
  } else {
    rec = readLaneStatus(root, phase);
    if (rec?.status !== 'ready' || !SHA.test(String(rec.base ?? '')) || !SHA.test(String(rec.head ?? '')) || rec.branch !== lane?.branch) {
      return { outcome: 'wait', reason: `phase ${phase} has no ready record for ${lane?.branch}` };
    }
  }
  let r;
  try {
    r = withMergeLock(root, () => mergeLocked(ctx, lane, rec, { again }), { waitMs: deps.mergeLockWaitMs ?? 2000 });
  } catch (e) {
    if (e instanceof MergeLocked) return { outcome: 'wait', reason: e.message };
    deps.log(`merge p${phase}: ${firstLine(e)}`);
    return { outcome: 'wait', reason: `the merge stopped: ${firstLine(e)}` };
  }
  for (const [key, vars] of r.notes) {
    try {
      await deps.notify(key, vars);
    } catch (e) {
      deps.log(`merge p${phase}: notify ${key}: ${firstLine(e)}`);
    }
  }
  const { outcome, reason, sha } = r.result;
  if (outcome !== 'wait') deps.log(`merge p${phase}: ${outcome}${sha ? ` ${short(sha)}` : ''}${reason ? `: ${reason}` : ''}`);
  return r.result;
}

const RECORD_RE = /^p(.+)-push\.json$/;
// CI verdicts that free the slot (decision D15): cancelled ran nothing, as S2's lanes treat it
const RELEASE_CI = new Set(['green', 'none', 'cancelled']);

// A later push of main superseded this merge's CI watch: the newest push whose commit holds the merge decides. v0.13.2: one
// whose CI did not end in time holds this phase as it holds its own (it waited without a word before), and a later
// request that found its commit on the remote already lets it go as it lets its own phase go.
function coveringPush(root, git, mr) {
  let names = [];
  try {
    names = fs.readdirSync(runDir(root));
  } catch {
    // no run directory: nothing pushed
  }
  const later = names.map((n) => RECORD_RE.exec(n)?.[1]).filter(Boolean)
    .map((p) => readJson(recordFile(root, p), null))
    .flatMap((rec) => [rec?.lastPush, rec?.outcome === 'pushed' && rec.already ? { sha: rec.sha, at: rec.at, ci: { state: 'none' } } : null])
    .filter((lp) => lp && SHA.test(String(lp.sha)) && lp.ci?.state !== 'superseded' && isAncestor(git, root, mr.finalSha, lp.sha))
    .sort((a, b) => String(b.at).localeCompare(String(a.at)));
  const lp = later[0];
  if (!lp) return { state: 'wait', reason: `a later push superseded the CI of ${short(mr.finalSha)}, and no push that holds it has a result yet` };
  if (RELEASE_CI.has(lp.ci?.state)) return { state: lp.ci.state };
  if (lp.ci?.state === 'timeout') return { state: 'owner', reason: `the CI of the later push ${short(lp.sha)}, which holds this merge, did not end in time`, key: `${lp.requestId}:timeout` };
  return { state: 'wait', reason: `the CI of the later push ${short(lp.sha)} that holds this merge is ${lp.ci?.state ?? 'unknown'}` };
}

// What S2's push work made of this merge's push request. lang: the owner's, for a reason in words (#01123).
function pushVerdict(root, git, mr, lang = 'en') {
  const rec = readJson(recordFile(root, mr.phase), null);
  // review I5: a later request of this phase (the owner's retry after a failed push or a CI timeout) whose push holds
  // the merge decides as well. #01123 (seen live 2026-12-17): so does one that found its commit on the remote already
  // (already, with no lastPush when the request before it failed): that commit is on the remote
  const held = (s) => SHA.test(String(s ?? '')) && isAncestor(git, root, mr.finalSha, s);
  const later = rec?.outcome === 'pushed' && ((rec.already && held(rec.sha)) || held(rec.lastPush?.sha));
  if (rec?.requestId !== mr.pushRequestId && !later) return { state: 'wait', reason: `the supervisor has not pushed main at ${short(mr.finalSha)} yet` };
  // #01123 (seen live 2026-12-17): a push the network cut short is the supervisor's to try again; the phase waits, and
  // waits for the owner only once the push work told them, with a reason in words (stuckLine), never git's
  if (retrying(rec) && rec.retry.told !== true) return { state: 'wait', reason: `the push of main at ${short(mr.finalSha)} failed on the network; the supervisor tries again at ${rec.retry.next}` };
  if (retrying(rec)) return { state: 'owner', reason: stuckLine(rec, lang), key: `${rec.requestId}:stuck` };
  if (rec.outcome !== 'pushed') return { state: 'owner', reason: describeRecord(rec).line, key: `${rec.requestId}:${rec.outcome}` };
  const lp = rec.lastPush?.requestId === rec.requestId ? rec.lastPush : null;
  if (rec.already || !lp) return { state: 'none' };
  const s = lp.ci?.state;
  if (s === 'pending') return { state: 'wait', reason: `CI on ${short(lp.sha)} is still running` };
  if (s === 'red') return { state: 'red', sha: lp.sha };
  if (s === 'timeout') return { state: 'owner', reason: describeRecord(rec).line, key: `${rec.requestId}:timeout` };
  if (s === 'superseded') return coveringPush(root, git, mr);
  return { state: RELEASE_CI.has(s) ? s : 'none' };
}

// The lane's ready record as the merge took it (its own time, base and head), written back over what a stop or the owner's
// resume left. v0.13.2 (five sightings in live runs to 2026-12-17): a bare one with a new time read as a new ready: «merge
// waits: no ready record» at every check until CI ended.
const readyBack = (root, mr, reason) => writeLaneStatus(root, mr.phase, 'ready', { reason, at: mr.readyAt, fields: { base: mr.base, head: mr.laneHead, branch: mr.branch, slot: mr.slot } });

// v0.13.2 (the hunt of 2026-12-24): a merged phase asks for no push again by itself, so one whose push diverged or failed
// for good, or whose CI did not end in time, held its slot and the run for good, whatever the owner mended: resume only
// said that nothing is relaunched. Their resume asks for the push of the main branch anew, as the merge did: the push
// work scans and pushes what is not on the remote yet, or watches the CI of a commit that is. -> why it cannot, or null
function askPushAgain(ctx, git, lane, mr, now) {
  const want = readSlotRecord(lane.slotPath)?.job?.base?.branch;
  let branch;
  try {
    branch = mainBranch(ctx.root, { git });
  } catch (e) {
    if (e instanceof SlotRefused) return e.message;
    throw e;
  }
  if (want && branch !== want) return `the main checkout is on ${branch}, not on ${want}: nothing was asked to be pushed; switch it back and resume again`;
  if (!isAncestor(git, ctx.root, mr.finalSha, 'HEAD')) return `${branch} no longer holds the merge ${short(mr.finalSha)} of phase ${mr.phase}: nothing was asked to be pushed`;
  mr.pushRequestId = requestPush({ root: ctx.root, phase: mr.phase, settings: ctx.config.push, git: ctx.deps.git, now, again: true }).request?.id ?? mr.pushRequestId;
  return null;
}

// Stage 4 §7.2 p.6–7, called by L1 every tick while mergeState(root, N).state is 'merged': the slot stays held until
// main's CI is green (or at once with push.mode off); red CI goes back to the lane, once per red commit.
// again (v0.13.2): the owner's resume of the merged phase (askPushAgain when it waits for them; else only its lane record,
// which the resume removed, goes back).
export async function mergeFollowUp(ctx, lane, { again = false } = {}) {
  const { root, config, deps } = ctx;
  const phase = String(lane?.phase ?? '');
  const mr = mergeState(root, phase);
  if (mr?.state !== 'merged') return { outcome: 'wait', reason: `phase ${phase} has nothing merged to follow (${mr?.state ?? 'no merge record'})` };
  const git = gitOf(deps);
  const nowDate = deps.now ? deps.now() : new Date();
  const now = nowDate.toISOString();
  const save = (fields) => writeJsonAtomic(mergeFile(root, phase), { ...mr, ...fields, at: now });
  let ci = 'off';
  if (config.push?.mode && config.push.mode !== 'off' && mr.pushRequestId) {
    let v = pushVerdict(root, git, mr, config.lang);
    // the resume took the ready record away, and without it the lane's finished build was relaunched until noProgress; a
    // red CI is the lane's to fix: that one is relaunched
    if (again && v.state !== 'red' && !readLaneStatus(root, phase)) readyBack(root, mr, 'merged into main; its push and CI follow');
    if (again && v.state === 'owner') {
      const why = askPushAgain(ctx, git, lane, mr, nowDate);
      if (why) {
        // the stop stands, and the resume took the record that says so: the next check writes it again
        save({ ownerNotified: null, ownerReason: null });
        return { outcome: 'needs-owner', reason: why };
      }
      Object.assign(mr, { ownerNotified: null, ownerReason: null });
      save({});
      deps.log(`merge p${phase}: the owner resumed it: the push of the main branch is asked for again`);
      v = { state: 'wait', reason: `the push of the main branch is asked for again after the owner's resume` };
    }
    // v0.9.2: what stopped the push is over (the owner's push-allow, a retry that went through): the lane record this
    // follow-up wrote at the stop is the merged lane's again, or the supervisor reads it at once and tells the owner of a
    // stop that is over (a live run, phase 36, 2026-11-12: «needs the owner» with the refused text 7 s after «pushed»). A
    // lane record written by anyone else (the lane's own question) is left as it is.
    if (v.state !== 'owner' && mr.ownerNotified) {
      const lr = readLaneStatus(root, phase);
      if (lr?.status === 'needs-owner' && mr.ownerReason && lr.reason === mr.ownerReason) {
        readyBack(root, mr, 'the push of the merge went through; its CI follows');
        deps.log(`merge p${phase}: the push went through; the lane waits for its CI again`);
      }
      Object.assign(mr, { ownerNotified: null, ownerReason: null });
      save({});
    }
    if (v.state === 'wait') return { outcome: 'wait', reason: v.reason };
    if (v.state === 'red') {
      if (mr.ciRed === v.sha) return { outcome: 'wait', reason: `CI is red on ${short(v.sha)}; phase ${phase} fixes it` };
      save({ ciRed: v.sha });
      deps.log(`merge p${phase}: CI red on ${short(v.sha)}; the lane fixes it`);
      return { outcome: 'ci-red', reason: `CI is red on main at ${short(v.sha)} after the merge of phase ${phase}`, sha: v.sha };
    }
    if (v.state === 'owner') {
      // L1's followUpStep holds the lane while this lasts; the lane record once. notified: the push work told the owner
      // already (pushFailed, pushStuck, pushDiverged, pushRefused, ciTimeout), so L1 does not notify again
      if (mr.ownerNotified !== v.key) {
        save({ ownerNotified: v.key, ownerReason: v.reason });
        writeLaneStatus(root, phase, 'needs-owner', { reason: v.reason, at: now });
      }
      return { outcome: 'needs-owner', reason: v.reason, notified: true };
    }
    ci = v.state;
  }
  const note = `merged into main at ${short(mr.finalSha)}; CI ${ci}`;
  // review I7: the phase's own bookkeeping first; a stop before the release then leaves no hold behind, and one after it
  // is what L1 finishes when the merge record says released
  if (nextStep(readProgress(root, phase)) === 'integrate') completeStep(root, phase, 'integrate', { note, now: nowDate });
  writeLaneStatus(root, phase, 'done', { reason: note, at: now });
  fs.rmSync(holdFile(root, phase), { force: true });
  (deps.releaseSlot || releaseSlot)(root, lane.slot, { outcome: 'merged', now: () => nowDate, config });
  save({ state: 'released', released: { ci, at: now } });
  deps.log(`merge p${phase}: released slot ${lane.slot} (CI ${ci})`);
  return { outcome: 'released', sha: mr.finalSha };
}

// Stage 4 §6.1, §6.2, §7.2 p.1–2 for L3 (decision D17): a prep or annotate branch that may change only planning files
// (allowed(path) for every path it changed since its merge base) merges under the same lock and main checks. No base
// equality (it merges three-way; a conflict goes to the owner), no lane or merge record, no push, no release.
export async function mergePlanningOnly(ctx, lane, { allowed }) {
  const { root, deps } = ctx;
  const git = gitOf(deps);
  const label = `${lane.job}${lane.phase ? ` ${lane.phase}` : ''}`;
  let r;
  try {
    r = withMergeLock(root, () => {
      const want = readSlotRecord(lane.slotPath)?.job?.base?.branch;
      if (!want) return { outcome: 'wait', reason: `slot ${lane.slot} holds no job record for ${label}` };
      const why = mainNotReady(git, root, want);
      if (why) return { outcome: 'wait', reason: why };
      git(root, ['fetch', '--quiet', '--no-tags', lane.slotPath, `refs/heads/${lane.branch}`]);
      const tip = git(root, ['rev-parse', 'FETCH_HEAD']);
      if (isAncestor(git, root, tip, 'HEAD')) return { outcome: 'merged', reason: 'already in main', sha: git(root, ['rev-parse', 'HEAD']) };
      const fork = git(root, ['merge-base', 'HEAD', tip]);
      const bad = zList(git(root, ['diff', '--name-only', '-z', '--no-renames', fork, tip])).filter((f) => !allowed(f));
      if (bad.length) return { outcome: 'refused', reason: `the branch ${lane.branch} changes files it may not: ${bad.slice(0, 10).join(', ')}${bad.length > 10 ? ` and ${bad.length - 10} more` : ''}; nothing was merged` };
      try {
        dropNobodysWork(git, root);
        git(root, ['merge', '--no-ff', '--no-edit', '-m', `Merge ${label} (turbo lane ${lane.slot})`, tip], { timeout: MERGE_TIMEOUT_MS });
      } catch (e) {
        const refused = refusalOf(git, root, e);
        undoMerge(git, root);
        if (lockHeld(e)) return { outcome: 'wait', reason: lockReason(git, root, e) };
        return { outcome: 'needs-owner', reason: `merging ${lane.branch} into ${want} failed: ${refused}; nothing was merged` };
      }
      return { outcome: 'merged', sha: git(root, ['rev-parse', 'HEAD']) };
    }, { waitMs: deps.mergeLockWaitMs ?? 2000 });
  } catch (e) {
    if (e instanceof MergeLocked) return { outcome: 'wait', reason: e.message };
    deps.log(`merge ${label}: ${firstLine(e)}`);
    return { outcome: 'wait', reason: `the merge stopped: ${firstLine(e)}` };
  }
  if (r.outcome !== 'wait') deps.log(`merge ${label}: ${r.outcome}${r.sha ? ` ${short(r.sha)}` : ''}${r.reason ? `: ${r.reason}` : ''}`);
  return r;
}
