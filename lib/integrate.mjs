import fs from 'node:fs';
import path from 'node:path';
import { isSlot, logsDir, runDir } from './paths.mjs';
import { ensureDir, readJson, writeJsonAtomic } from './fsx.mjs';
import { readSlotRecord, slotGit } from './slots.mjs';
import { appendInbox } from './inbox.mjs';
import { loadConfig } from './config.mjs';
import { findPhaseDir } from './phase-files.mjs';
import { CODE_SETTINGS, joinMains, mainsWords, withoutMains } from './main-owns.mjs';
import { dropMerge, mergedNothing } from './git-lock.mjs';

// Stage 4 §7.1 p.1: the files whose main-branch version a lane always takes; the supervisor marks the phase in them
// after the merge (gsd-tools phase.complete in main).
export const SHARED_PLANNING = Object.freeze(['.planning/STATE.md', '.planning/ROADMAP.md', '.planning/REQUIREMENTS.md']);
// run files of the lane (stateRoot: they land in the control root)
export const integrateFile = (root, phase) => path.join(runDir(root), `p${phase}-integrate.json`);
export const holdFile = (root, phase) => path.join(runDir(root), `p${phase}-merge-hold.json`);

export class IntegrateRefused extends Error {}
const refuse = (text) => { throw new IntegrateRefused(text); };
const lines = (s) => String(s ?? '').split(/\r?\n/).filter(Boolean);
// The files in conflict. v0.13.2: read with -z: git quotes a name with a letter outside ASCII ("docs/\320\277.md"), and the
// check of the resolution (lostInResolution) asked git for that name, found no such file and let a dropped change through.
const unmerged = (git, root) => String(git(root, ['diff', '--name-only', '-z', '--diff-filter=U']) ?? '').split('\0').filter(Boolean);
const inMerge = (git, root) => git(root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { ok: true }) !== null;

// git status -z of the tracked files: "XY path", a rename or a copy followed by its old path.
// look (v0.13.2): in the main checkout git status writes no refreshed index: its lock is in the way of somebody's commit
// there, and a status killed at its time limit leaves it behind.
export function trackedChanges(git, root, { look = false } = {}) {
  const parts = String(git(root, [...(look ? ['--no-optional-locks'] : []), 'status', '--porcelain', '-z', '--untracked-files=no']) ?? '').split('\0');
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].length < 4) continue;
    out.push({ xy: parts[i].slice(0, 2), path: parts[i].slice(3) });
    if (/[RC]/.test(parts[i][0])) i += 1;
  }
  return out;
}

// GSD's published state (lib/paths.mjs GSD_RUNTIME_FILES), at the planning root or a workstream's: GSD rewrites it
// after its steps and never commits it; lib/merge.mjs restoreOwn puts it back in main the same way.
const GSD_STATE_RE = /^\.planning\/(?:workstreams\/[^/]+\/)?state\.json$/;
const noCr = (s) => s.replace(/\r+\n/g, '\n');

// The index's text of a file; git's output loses its last line break, the blob's size puts it back. null when the
// bytes do not read back as text.
function indexText(git, root, rel) {
  const size = Number(git(root, ['cat-file', '-s', `:${rel}`]));
  const text = git(root, ['cat-file', 'blob', `:${rel}`]);
  const lost = size - Buffer.byteLength(text);
  if (text.includes('\0') || /\uFFFD/.test(text) || lost < 0 || lost > 2) return null;
  return text + ['', '\n', '\r\n'][lost];
}

// The working file and the index's version differ in carriage returns before line ends only (core.autocrlf, a tool
// that rewrote the file).
function eolOnly(git, root, rel) {
  let work;
  try {
    work = fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');
  } catch {
    return false;
  }
  const index = indexText(git, root, rel);
  return index !== null && !work.includes('\0') && noCr(work) === noCr(index);
}

// Issue #6: the clean-tree check of integrate and ready. Changes that are nobody's work: GSD's state.json and a file
// whose only difference is line endings, each changed in the working tree only (index as HEAD). They are put back to
// the index's version, and only when nothing else is changed: a refusal changes nothing. -> the other changed paths
function realChanges(git, root) {
  const changes = trackedChanges(git, root);
  const own = changes.filter((c) => c.xy === ' M' && (GSD_STATE_RE.test(c.path) || eolOnly(git, root, c.path))).map((c) => c.path);
  const real = changes.map((c) => c.path).filter((p) => !own.includes(p));
  if (!real.length && own.length) git(root, ['checkout', '-q', '--', ...own.map((p) => `:(literal)${p}`)]);
  return real;
}

// --- issue #50: what a merge kept of the lane's own changes ---------------------------------------------------------

const ROADMAP = '.planning/ROADMAP.md';
const HEADING = /^#{1,6}\s+\S/;
const splitLines = (text) => (text === null || text === undefined ? [] : noCr(String(text)).split('\n'));
const nonBlank = (lines) => lines.map((l) => l.replace(/\s+$/, '')).filter(Boolean);
const joined = (lines) => `\n${nonBlank(lines).join('\n')}\n`;
function occurrences(hay, needle) {
  let n = 0;
  for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)) n += 1;
  return n;
}

// A blob's text (rev:path, or :path for the index), null when there is none.
function blobText(git, root, spec) {
  try {
    return git(root, ['cat-file', 'blob', spec]);
  } catch {
    return null;
  }
}

// The hunks a file changed between two commits, from their blobs (git diff -U0 without external diff or text
// conversion: a working file's line endings never count, issue #6). [{ old, at, del: [lines], add: [lines] }] (old,
// at: the hunk's first line in the from and the to version, as git's @@ line has them); null for a binary file.
// fromRel: the file's path in from when it was renamed to rel (the two blobs are compared).
export function laneHunks(git, root, from, to, rel, fromRel = rel) {
  const pair = fromRel === rel ? [from, to, '--', `:(literal)${rel}`] : [`${from}:${fromRel}`, `${to}:${rel}`];
  // --inter-hunk-context=0: a user's diff.interHunkContext would fuse hunks and print context lines
  const out = git(root, ['diff', '-U0', '--inter-hunk-context=0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', ...pair]);
  const hunks = [];
  let h = null;
  for (const raw of String(out ?? '').split('\n')) {
    const line = raw.replace(/\r$/, '');
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (m) {
      h = { old: Number(m[1]), at: Number(m[2]), del: [], add: [] };
      hunks.push(h);
    } else if (!h) {
      if (/^Binary files /.test(line)) return null;
    } else if (line.startsWith('-')) h.del.push(line.slice(1));
    else if (line.startsWith('+')) h.add.push(line.slice(1));
  }
  return hunks;
}

// A line as the check of added lines compares it: trimmed at both ends, a trailing comma aside (the last item of a
// list or an object takes one when the other side appends after it); one left blank does not count.
const check = (l) => l.trim().replace(/,$/, '').trimEnd();
const checked = (lines) => lines.map(check).filter(Boolean);
// A hunk's lines that are the lane's own change, checked: { added: [{ text, raw, at: its line in the lane's version }],
// removed: [text] }. An added line equal to a removed line of the same hunk (each removed line once) only re-indents it
// or gives it a comma, so main's edit of that line does not make the hunk lost (the review of f05243c: the mirror forms
// of C and D, a key appended after the last one, a block wrapped in an if); removed: the removed lines no added line
// repeats (the re-review of e38b626: a wrapper the lane removed around lines it kept).
function ownLines(h) {
  const removed = checked(h.del);
  const added = [];
  h.add.forEach((raw, k) => {
    const text = check(raw);
    if (!text) return;
    const i = removed.indexOf(text);
    if (i >= 0) removed.splice(i, 1);
    else added.push({ text, raw, at: h.at + k });
  });
  return { added, removed };
}
const count = (lines, l) => lines.filter((x) => x === l).length;
// What the check holds a hunk against, checked: the result's lines, the lane's, and per line how many more of it
// main's copy holds than the merge base's (main's own new blocks: their } and their try count for the result too, the
// final re-review of d5c62cc). main, base: texts, null for none.
function checkContext(result, lane, main = null, base = null) {
  const mainLines = checked(splitLines(main));
  const baseLines = checked(splitLines(base));
  const inBase = new Set(baseLines);
  const laneLines = checked(splitLines(lane));
  return { resLines: checked(splitLines(result)), laneLines, laneSet: new Set(laneLines), baseLines, mainLines: new Set(mainLines), mainOnly: [...new Set(mainLines)].filter((l) => !inBase.has(l)), mainAdded: (l) => Math.max(0, count(mainLines, l) - count(baseLines, l)), missing: new Map() };
}
// The first of a wrapper hunk's removed lines (ownLines) the result holds more often than the lane's file and main's
// additions together: the wrapper kept; undefined when none is.
const keptWrapper = (removed, c) => removed.find((l) => count(c.resLines, l) > count(c.laneLines, l) + c.mainAdded(l));
// v0.13.2 (journal of live runs, «integrate M1»): whether the result still holds most of the lines a hunk removed, counted
// one by one beyond the lane's file and main's additions. Such a removal conflicts because main edited inside it, so a
// resolution that kept main's part never holds the removed lines as they were: the removed code was back beside its
// replacement, without a word.
function keptMost(removed, c) {
  let kept = 0;
  for (const l of new Set(removed)) kept += Math.min(count(removed, l), Math.max(0, count(c.resLines, l) - count(c.laneLines, l) - c.mainAdded(l)));
  return kept * 2 > removed.length;
}
// The first of want's lines that lines (checked) do not hold in want's order, not necessarily together, after the
// ones they do hold; null when they hold them all. also(line, wanted, i: the line's place): what holds a wanted line but the
// line itself.
function firstMissing(lines, want, also = () => false) {
  let k = 0;
  for (let i = 0; i < lines.length && k < want.length; i++) if (lines[i] === want[k].text || also(lines[i], want[k].text, i)) k += 1;
  return want[k] ?? null;
}

// v0.13.1 (live run 2026-12-23, a phase of a real project: five files named as lost where every line carried BOTH sides: one line
// both had changed, an import with two more names, a count each had raised): a line of the result holds a lane's line that
// is not there word for word when it is exactly the two sides' edits of one line put together. B: a line the hunk removed;
// L: the lane's line; M: main's line, which its copy has and the merge base has not; R: the result's line, in neither
// side's file. Joined: the tokens of R are those of L and M less those of B, each as often (commas, semicolons and quotes
// aside); the numbers, when the four lines hold equally many, by their place: the side that changed one gives it, both
// changed: both changes together. And both sides made the same kind of edit: each only added to B, or each only changed
// numbers in it. Any other mix stays lost by the controller's ruling on #50 (A and EXP4 by design, test/integrate.test.mjs:
// a word one side replaced, a note beside a value the other side changed): the full run of 0.13.1 showed that the first
// form of this rule had taken those too. In R each side's tokens stand in that side's order (the independent read of
// 0.13.1: `if (!ready)` of the lane was held by `if (ready && !ok)`). A comment needs neither: its words mean the same in
// another order (one that main had rewrapped took the lane's words at another place, on the real merges). A line whose words the
// lane left alone (it changed numbers only) says little of which line it is (a fixture of hundreds of `33,`: any two sums
// met somewhere, 2026-12-24 on the real merges): it has to hold a word and be the only one of its kind in the base, in
// main's copy and in the result. Any other line stays lost: a false alarm costs a look, a miss loses work.
const TOKEN = /[A-Za-z_$][\w$]*|\d+(?:\.\d+)?|[^\s\w,;'"`]/g;
const NUMBER = /^\d/;
const COMMENT = /^(?:\/\/|\/\*|\* |# |<!--)/;
const tokensOf = (l) => {
  const all = l.match(TOKEN) ?? [];
  const words = all.filter((x) => !NUMBER.test(x));
  const numbers = all.filter((x) => NUMBER.test(x)).map(Number);
  // shape: the words and where a number stands; kind: which lines are of one kind (alone, below)
  return { all, words, numbers, comment: COMMENT.test(l), shape: all.map((x) => (NUMBER.test(x) ? '#' : x)), kind: `${words.join(' ')}\0${numbers.length}`, bag: { all: bagOf(all), words: bagOf(words) } };
};
// A bag of tokens as a number that adds up: two bags together have the sum of their numbers (mod 2^32).
const bagOf = (list) => list.reduce((sum, x) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < x.length; i++) h = Math.imul(h ^ x.charCodeAt(i), 0x01000193);
  return (sum + h) >>> 0;
}, 0);
const tally = (...lists) => {
  const m = new Map();
  for (const [sign, list] of lists) for (const x of list) m.set(x, (m.get(x) ?? 0) + sign);
  return m;
};
// Whether one line holds all tokens of another in the same order. v0.13.2 (RR-7): one walk; the longest common part, as before,
// took 21 s for a file kept on one line of 126 KB, in the process of the build itself.
function holdsInOrder(line, side) {
  let k = 0;
  for (const x of line) if (k < side.length && x === side[k]) k += 1;
  return k === side.length;
}
// v0.13.2 (RR-9): the tokens a sign stands before, with it: `f(a, !b, c)` held the lane's `f(a, b)` and main's `f(a, !c)`, whose «not»
// had gone to the lane's word
const signed = (list) => list.flatMap((x, i) => (x === '!' || x === '-' ? [`${x} ${list[i + 1] ?? ''}`] : []));
const byPlaceOf = (...lines) => lines.every((x) => x.numbers.length === lines[0].numbers.length);
function joinedOf(b, l, m, r) {
  const byPlace = byPlaceOf(b, l, m, r);
  const part = byPlace ? 'words' : 'all';
  if ([...tally([1, l[part]], [1, m[part]], [-1, b[part]], [-1, r[part]]).values()].some((n) => n !== 0)) return false;
  if (byPlace && !r.numbers.every((n, i) => n === (l.numbers[i] === b.numbers[i] ? m.numbers[i] : m.numbers[i] === b.numbers[i] ? l.numbers[i] : l.numbers[i] + m.numbers[i] - b.numbers[i]))) return false;
  if (l.comment && r.comment) return true;
  const kept = (seq) => [l, m].every((side) => ![...tally([1, b[seq]], [-1, side[seq]]).values()].some((n) => n > 0));
  const added = kept('all');
  const counted = byPlace && kept('words') && [l, m].every((side) => side.words.length === b.words.length);
  const seq = byPlace ? 'shape' : 'all';
  if ([...tally([1, signed(l[seq])], [1, signed(m[seq])], [-1, signed(b[seq])], [-1, signed(r[seq])]).values()].some((n) => n !== 0)) return false;
  return (added || counted) && [l, m].every((side) => holdsInOrder(r[seq], side[seq]));
}
// v0.13.1 (the same read: a file each side regenerated, 400 rows, held every line of the result against every pair of a
// removed line and a line of main's, 46 s in the process of the build itself): b, the wanted line and the result's line tell
// what main's line has to be (the bag of its tokens, and its numbers by their place), so main's lines are looked up by
// that. What a file may cost is bounded too: past JOIN_TRIES pairs its lines count as lost, as before 0.13.1.
const JOIN_TRIES = 2e6;
const joinKey = (sum, numbers = null) => (numbers ? `${sum >>> 0} ${numbers.map((n) => Math.round(n * 1e6) / 1e6).join(' ')}` : `${sum >>> 0}`);
function joinIndex(c) {
  if (c.join) return c.join;
  const kept = new Map();
  const read = (l) => kept.get(l) ?? kept.set(l, tokensOf(l)).get(l);
  const mains = new Map();
  for (const m of c.mainOnly.map(read)) for (const k of [joinKey(m.bag.all), joinKey(m.bag.words, m.numbers)]) if (!mains.get(k)?.push(m)) mains.set(k, [m]);
  const kinds = [c.baseLines, [...c.mainLines], c.resLines].map((lines) => tally([1, lines.map((l) => read(l).kind)]));
  c.join = { read, mains, alone: (b) => /[A-Za-z_$]/.test(b) && kinds.every((n) => n.get(read(b).kind) === 1), tries: JOIN_TRIES };
  return c.join;
}
// Whether a line of the result holds a wanted line of hunk h as the two sides' edits together (above); c: checkContext's.
function joinedIn(h, c) {
  const gone = c.mainOnly.length ? [...new Set(checked(h.del))].filter((b) => !c.mainLines.has(b)) : [];
  if (!gone.length) return () => false;
  const { read, mains, alone } = joinIndex(c);
  return (line, wanted) => {
    if (c.laneSet.has(line) || c.mainLines.has(line)) return false;
    if ((c.join.tries -= gone.length) < 0) return false;
    const [l, r] = [read(wanted), read(line)];
    return gone.some((was) => {
      const b = read(was);
      if (b.kind === l.kind && !alone(was)) return false;
      const key = byPlaceOf(b, l, r) ? joinKey(r.bag.words + b.bag.words - l.bag.words, r.numbers.map((n, i) => n - l.numbers[i] + b.numbers[i])) : joinKey(r.bag.all + b.bag.all - l.bag.all);
      return (mains.get(key) ?? []).some((m) => joinedOf(b, l, m, r));
    });
  };
}

// The hunks a result does not hold: one that added lines of its own (ownLines), when those lines (checked) are not in
// the result in their order, line by line (a resolution may put main's lines between them, reindent them, or give the
// last one a comma: the 0.11.14 read's B1); one whose added lines all repeat removed ones but that removed others too
// (a wrapper), when the result holds one of those others more often than the lane's version does; one that only
// removed lines, or only re-indented or re-commaed them, when the result holds the removed lines together more often
// than the lane's version does (trailing spaces aside) or, since v0.13.2, most of them (keptMost). A change of blank lines only is never missing. result, lane:
// texts, null for no file. together: added lines count only together, verbatim but for trailing spaces, as before
// 0.11.14's fix (a's report: a false alarm costs nothing there, a miss repeats #50). main, base: main's copy and the
// merge base's, for the wrapper count (checkContext, c). c.missing: the added line each lost hunk misses (hunkLabel).
export function missingHunks(hunks, result, lane, { together = false, main = null, base = null, c = checkContext(result, lane, main, base) } = {}) {
  const res = joined(splitLines(result));
  const own = joined(splitLines(lane));
  // v0.13.2 (RR-6): the joined lines a hunk of this check took. Of two equal lines both sides had changed, a resolution joined the
  // first and took main's for the second: that one line passed for both, and the lane's second change was gone unsaid
  const used = new Set();
  return hunks.filter((h) => {
    if (together) {
      const add = nonBlank(h.add);
      if (add.length) return !res.includes(`\n${add.join('\n')}\n`);
    } else {
      const { added, removed } = ownLines(h);
      if (added.length) {
        const taken = [];
        const join = joinedIn(h, c);
        const gone = firstMissing(c.resLines, added) && firstMissing(c.resLines, added, (l, w, i) => !used.has(i) && join(l, w) && Boolean(taken.push(i)));
        if (!gone) for (const i of taken) used.add(i);
        c.missing.set(h, gone);
        return gone !== null;
      }
      // the wrapper it removed, by count: the lane's file may hold such a line elsewhere (a second try in the file)
      if (removed.length && checked(h.add).length) return keptWrapper(removed, c) !== undefined;
    }
    const del = nonBlank(h.del);
    if (!del.length) return false;
    const needle = `\n${del.join('\n')}\n`;
    return occurrences(res, needle) > occurrences(own, needle) || (!together && keptMost(checked(h.del), c));
  });
}

// The entries of a markdown file that hunks touch, by their headings: a heading the hunk removed or rewrote (as the
// merge base had it, so it can be found in main's copy), else the headings it added (new entries, in the lane's words),
// else the heading above it in the merge base (in the lane's version when the base had no such file).
export function hunkEntries(hunks, baseText, laneText) {
  const base = splitLines(baseText);
  const lane = splitLines(laneText);
  const names = [];
  for (const h of hunks) {
    let found = h.del.filter((l) => HEADING.test(l));
    if (!found.length) found = h.add.filter((l) => HEADING.test(l));
    if (!found.length) {
      const [lines, start] = base.length ? [base, h.old] : [lane, h.at];
      for (let i = Math.min(start, lines.length) - 1; i >= 0; i--) {
        if (HEADING.test(lines[i])) {
          found = [lines[i]];
          break;
        }
      }
    }
    for (const l of found.length ? found : [null]) {
      const name = l === null ? '(above the first heading)' : l.replace(/^#{1,6}\s+/, '').trim();
      if (!names.includes(name)) names.push(name);
    }
  }
  return names;
}

// A lost hunk of a file other than markdown, in words: a line number in the lane's version and that line.
// c: checkContext's, as missingHunks left it. The line named is the first of the hunk's own added lines the result does not hold (the line the
// check could not find), at its line in the lane's version; for a wrapper hunk, the first removed line the result holds
// too often (keptWrapper); for a hunk lost by its removed lines, its first removed line.
const hunkLabel = (h, c) => {
  const { removed } = ownLines(h);
  const gone = c.missing.get(h) ?? null;
  const kept = !gone && removed.length && checked(h.add).length ? keptWrapper(removed, c) : undefined;
  const del = kept === undefined ? nonBlank(h.del)[0] : h.del.find((l) => check(l) === kept);
  const [at, what, first] = gone ? [gone.at, '', gone.raw.trim()] : [h.at, 'removed ', (del ?? '').trim()];
  return `line ${at}: ${what}«${first.length > 80 ? `${first.slice(0, 79)}…` : first}»`;
};

// The lane's hunks of rel since mergeBase (its version: laneRev) that result (a text, null for no file) does not hold:
// { hunks: [the hunks], lane: the lane's text, c: checkContext's } | null. A binary file cannot be checked: null. from: its path at
// mergeBase when the lane renamed it; together: missingHunks's; main: main's copy (a text), for the wrapper count.
function missingOf(git, root, rel, mergeBase, laneRev, result, { from = rel, together = false, main = null } = {}) {
  const hunks = laneHunks(git, root, mergeBase, laneRev, rel, from);
  if (!hunks?.length) return null;
  const lane = blobText(git, root, `${laneRev}:${rel}`);
  const c = checkContext(result, lane, main, main === null ? null : blobText(git, root, `${mergeBase}:${from}`));
  const miss = missingHunks(hunks, result, lane, { together, c });
  return miss.length ? { hunks: miss, lane, c } : null;
}

// --- the phase's own changes of the shared planning files: expected, never reported (the controller's ruling) --------

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A phase number in ROADMAP.md's words: leading zeros allowed, never the start of a longer number (45 is not 45.1).
const phaseNumberSrc = (phase) => `0*${escapeRe(String(phase).replace(/^0+(?=\d)/, ''))}(?!\\d|\\.\\d)`;
// The phase's heading in ROADMAP.md (### Phase 45: …), and a line of its own anywhere: its line in the phase list
// (- [x] **Phase 45: …**), its row of the progress table (| 45. … |).
function ownRoadmap(phase) {
  const n = phaseNumberSrc(phase);
  return {
    heading: new RegExp(`^(#{1,6})\\s*Phase\\s+${n}`, 'i'),
    line: new RegExp(`^\\s*(?:[-*]\\s+\\[[ xX]\\]\\s+(?:\\*\\*)?Phase\\s+${n}|\\|\\s*(?:Phase\\s+)?${n})`, 'i'),
  };
}
const ANY_PHASE_HEADING = /^#{1,6}\s*Phase\s+\d/i;
// The phase's section of ROADMAP.md, as GSD's phase.complete reads it: [first, end) line indexes, from its heading to
// the next heading of its level or above, or to the next phase's heading; null without a heading.
function phaseSection(lines, heading) {
  const start = lines.findIndex((l) => heading.test(l));
  if (start < 0) return null;
  const level = heading.exec(lines[start])[1].length;
  let end = start + 1;
  for (; end < lines.length; end++) {
    const m = /^(#{1,6})\s/.exec(lines[end]);
    if (m && (m[1].length <= level || ANY_PHASE_HEADING.test(lines[end]))) break;
  }
  return [start, end];
}
const within = (range, line) => Boolean(range) && line - 1 >= range[0] && line - 1 < range[1];

// (a) the lost hunks of ROADMAP.md without the phase's own entry (its section, its phase-list line, its progress row:
// the supervisor marks those at the merge), named by their entries: { hunks, entries } | null when nothing else is left.
export function roadmapLost(hunks, baseText, laneText, phase) {
  const own = ownRoadmap(phase);
  const base = splitLines(baseText);
  const lane = splitLines(laneText);
  const inBase = phaseSection(base, own.heading);
  const inLane = phaseSection(lane, own.heading);
  const left = [];
  for (const h of hunks) {
    const del = h.del.map((l, k) => [l, h.old + k]).filter(([l, at]) => l.trim() && !within(inBase, at) && !own.line.test(l));
    const add = h.add.map((l, k) => [l, h.at + k]).filter(([l, at]) => l.trim() && !within(inLane, at) && !own.line.test(l));
    if (del.length || add.length) left.push({ old: del.length ? del[0][1] : h.old, at: add.length ? add[0][1] : h.at, del: del.map(([l]) => l), add: add.map(([l]) => l) });
  }
  return left.length ? { hunks: left.length, entries: hunkEntries(left, baseText, laneText) } : null;
}

// The phase's own requirement ids, from the Requirements field of its ROADMAP.md section (GSD's phase.complete ticks
// exactly those); null when the section or the field cannot be read.
export function phaseRequirementIds(roadmapText, phase) {
  const lines = splitLines(roadmapText);
  const sec = phaseSection(lines, ownRoadmap(phase).heading);
  if (!sec) return null;
  for (let i = sec[0] + 1; i < sec[1]; i++) {
    const m = /^\s*(?:[-*]\s+)?\**Requirements\**\s*:\s*\**\s*(.*)$/i.exec(lines[i]);
    if (!m) continue;
    // a hard-wrapped field goes on until a blank line, a heading, a table row, a list item or the next field
    let text = m[1];
    for (let j = i + 1; j < sec[1] && lines[j].trim() && !/^\s*(?:#|\||[-*]\s|\*\*)/.test(lines[j]); j++) text += ` ${lines[j]}`;
    return [...new Set([...text.matchAll(/\b[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)*[-_]\d+[A-Za-z0-9]*\b/g)].map((x) => x[0]))];
  }
  return null;
}

// (a) the lost hunks of REQUIREMENTS.md with a changed line that names none of the phase's own requirement ids (the
// supervisor ticks those at the merge): their count, 0 when none is left. ids null: every lost hunk counts.
export function requirementsLost(hunks, ids) {
  if (ids === null) return hunks.length;
  const res = ids.map((id) => new RegExp(`(?<![\\w-])${escapeRe(id)}(?![\\w-])`, 'i'));
  return hunks.filter((h) => [...h.del, ...h.add].some((l) => l.trim() && !res.some((re) => re.test(l)))).length;
}

// (a) §7.1 p.1's rule took main's copy of the shared planning files: what the lane had changed in each since the merge
// base, main's copy does not hold and is not expected to go (the controller's ruling): STATE.md never (GSD rewrites it
// at every step, the merge derives it again); ROADMAP.md the entries other than the phase's own; REQUIREMENTS.md the
// hunks with a line that names none of the phase's own requirement ids.
function droppedShared(git, root, base, mergeBase, phase, laneRev = 'HEAD') {
  const out = [];
  const roadmapOf = () => blobText(git, root, `${base}:${ROADMAP}`) ?? blobText(git, root, `${laneRev}:${ROADMAP}`);
  for (const f of SHARED_PLANNING) {
    if (f === '.planning/STATE.md') continue;
    // a report, not a refusal: the lane's added lines count as held only together, as before 0.11.14's fix
    const miss = missingOf(git, root, f, mergeBase, laneRev, blobText(git, root, `${base}:${f}`), { together: true });
    if (!miss) continue;
    if (f === ROADMAP) {
      const d = roadmapLost(miss.hunks, blobText(git, root, `${mergeBase}:${f}`), miss.lane, phase);
      if (d) out.push({ file: f, ...d });
    } else {
      const n = requirementsLost(miss.hunks, phaseRequirementIds(roadmapOf(), phase));
      if (n) out.push({ file: f, hunks: n });
    }
  }
  return out;
}

// The files the lane renamed between two commits, as git's rename detection finds them (a merge finds them the same
// way): Map(new path -> old path).
function renamesOf(git, root, from, to) {
  const parts = String(git(root, ['diff', '--name-status', '-z', '-M', '--diff-filter=R', '--no-color', from, to]) ?? '').split('\0');
  const out = new Map();
  for (let i = 0; i + 2 < parts.length; i += 3) if (/^R/.test(parts[i])) out.set(parts[i + 2], parts[i + 1]);
  return out;
}

// (b) the conflicted files as they are staged after the resolution: what of the lane's changes the resolution left out,
// with the staged blob (an acceptance holds for that resolution only). laneRev: the lane's tip; base: main's. A file
// the merge base lacks, that the lane renamed to it while main still has the old path and no file of its own at the new
// one (rename/modify), or while main renamed the same old path to it (rename/rename to one path), is compared from the
// old path, so a renamed and edited file gives its edits, not one hunk of its whole text. Any other such file is that one hunk, held line by line: a file the lane created (main created it too:
// add/add), and one the lane moved where main created its own file or deleted the old one (the review of f05243c:
// there the moved text is the lane's change).
function lostInResolution(git, root, files, mergeBase, laneRev = 'HEAD', base = null) {
  const out = [];
  let renames = null;
  let mainRenames = null;
  for (const f of files) {
    if (SHARED_PLANNING.includes(f)) continue;
    let from = f;
    if (blobText(git, root, `${mergeBase}:${f}`) === null) {
      renames ??= renamesOf(git, root, mergeBase, laneRev);
      const old = renames.get(f);
      // rename/modify; or main renamed that same old path to f too (rename/rename to one path: the re-review of e38b626)
      const mainHasOld = () => blobText(git, root, `${base}:${f}`) === null && blobText(git, root, `${base}:${old}`) !== null;
      if (old && base && (mainHasOld() || (mainRenames ??= renamesOf(git, root, mergeBase, base)).get(f) === old)) from = old;
    }
    const result = blobText(git, root, `:${f}`);
    // main's copy: at the conflicted path, else at the old one (rename/modify)
    const main = base ? blobText(git, root, `${base}:${f}`) ?? blobText(git, root, `${base}:${from}`) : null;
    const baseText = blobText(git, root, `${mergeBase}:${from}`);
    const lost = (hunks, entries, more = {}) => out.push({ file: f, hunks, entries, blob: git(root, ['ls-files', '-s', '--', `:(literal)${f}`]).split(/\s+/)[1] ?? null, ...more });
    // v0.13.2: the lane deleted the file, main edited it, the resolution keeps it (keptMost's loss, of a whole file)
    if (result !== null && main !== null && blobText(git, root, `${mergeBase}:${f}`) !== null && blobText(git, root, `${laneRev}:${f}`) === null) {
      lost(1, ['the whole file, which the phase deleted']);
      continue;
    }
    const miss = missingOf(git, root, f, mergeBase, laneRev, result, { from, main });
    if (miss) {
      lost(miss.hunks.length, f.endsWith('.md') ? hunkEntries(miss.hunks, baseText, miss.lane) : miss.hunks.map((h) => hunkLabel(h, miss.c)));
    } else if (base) {
      const theirs = mainLost(git, root, f, { mergeBase, laneRev, base, from, result, main, baseText });
      if (theirs) lost(theirs.hunks, theirs.entries, { side: 'main' });
    }
  }
  return out;
}

// v0.13.2 (the hunt of 2026-12-24): the other side of #50. Where the lane and main changed the same place, a resolver that
// kept the lane's lines as they were dropped main's edit: the merged work of another phase was undone in the lane, and
// the lane went into main. Asked only where that is plain, for each needless card costs the owner a look: main's edit adds
// a line the result has nowhere (missingHunks with the sides changed over); the lane's own change of that very place adds
// lines too (a removal of the lane's takes main's edit along) and stands in the result word for word, with nothing between
// (a line redone in another form is the resolver's work); the lane did not rewrite more than REWRITE lines around it; the
// two lines differ in more than their numbers (a version both raised, a count: one of the two is the choice to make); and
// main's line did not go along to another file (a function the lane moved out).
const REWRITE = 10;
const touches = (a, b) => {
  const range = (h) => (h.del.length ? [h.old - 1, h.old - 1 + h.del.length] : [h.old, h.old]);
  const [[a0, a1], [b0, b1]] = [range(a), range(b)];
  return Math.max(a0, b0) <= Math.min(a1, b1);
};
const butNumbers = (l) => l.replace(/\d+(?:\.\d+)*/g, '#');
function mainLost(git, root, rel, { mergeBase, laneRev, base, from, result, main, baseText }) {
  const lane = blobText(git, root, `${laneRev}:${rel}`);
  if (result === null || main === null || lane === null || baseText === null) return null;
  const theirs = laneHunks(git, root, mergeBase, base, blobText(git, root, `${base}:${rel}`) === null ? from : rel, from);
  const ours = laneHunks(git, root, mergeBase, laneRev, rel, from);
  if (!theirs?.length || !ours?.length) return null;
  const res = joined(splitLines(result));
  const c = checkContext(result, main, lane, baseText);
  const lost = missingHunks(theirs, result, main, { c }).filter((h) => {
    const { added } = ownLines(h);
    const gone = added.filter((x) => !c.resLines.includes(x.text));
    if (!gone.length) return false;
    const near = ours.filter((o) => touches(o, h));
    const kept = near.flatMap((o) => nonBlank(o.add));
    if (!kept.length || near.reduce((n, o) => n + o.del.length, 0) > h.del.length + REWRITE) return false;
    if (!near.every((o) => !nonBlank(o.add).length || res.includes(joined(o.add)))) return false;
    const chosen = new Set(kept.filter((l) => /\d/.test(l)).map((l) => butNumbers(check(l))));
    if (gone.every((x) => /\d/.test(x.text) && chosen.has(butNumbers(x.text)))) return false;
    return !wentAlong(git, root, gone[0].raw.trim(), rel, base);
  });
  if (!lost.length) return null;
  const entries = rel.endsWith('.md') ? hunkEntries(lost, baseText, main).map((e) => `the main branch's: ${e}`) : lost.map((h) => `the main branch's ${hunkLabel(h, c)}`);
  return { hunks: lost.length, entries };
}
// Whether the staged result has the line in another file that main does not have it in.
function wentAlong(git, root, line, rel, base) {
  const holding = (opts, revs) => String(git(root, ['grep', '-l', '-z', '-F', ...opts, '-e', line, ...revs], { ok: true }) ?? '').split('\0').filter(Boolean);
  const inMain = new Set(holding([], [base]).map((f) => f.slice(base.length + 1)));
  return holding(['--cached'], []).some((f) => f !== rel && !inMain.has(f));
}

// v0.13.6: the files whose resolution as it is staged still holds a mark git writes at the edges of a conflict. The check above has
// nothing to say of such a file: both sides' lines are in it. A mark one of the sides (revs) has as its own text is none.
const MARK = /^(?:<{7}|>{7})(?: |$)/;
function stillMarked(git, root, files, revs) {
  const marks = (rev, f) => (blobText(git, root, `${rev}:${f}`) ?? '').split(/\r?\n/).filter((l) => MARK.test(l));
  return files.filter((f) => {
    const found = marks('', f);
    return found.length > 0 && !found.every((l) => revs.some((rev) => marks(rev, f).includes(l)));
  });
}

// #50 (b): the merge of the round in progress, committed by its resolver itself (no MERGE_HEAD left): the record's round
// is conflicts or lost, and HEAD holds that merge (a merge whose second parent is the recorded base on HEAD's line of
// first parents: HEAD itself or one below more commits, the 0.11.14 read's m1; a round's base was not in HEAD when the
// round began, so such a merge is this round's; first parents only, so a record an earlier job of the phase left never
// takes another lane's merge of that base that came in with main), or the one a lost state recorded.
// -> { sha, laneTip } | null
function resolverCommit(git, root, prev) {
  if (!['conflicts', 'lost'].includes(prev?.state) || !SHA.test(String(prev.base ?? ''))) return null;
  // a commit this clone no longer has (git exits 128 on it); any other failure (a timeout, a locked file) is no answer
  // and stops integrate: passed over, it would make a fresh round that integrates the loss (the review of f05243c, X1)
  const gone = (sha) => git(root, ['rev-parse', '-q', '--verify', `${sha}^{commit}`], { ok: true }) === null;
  // the merge a lost state recorded, when HEAD still holds it (a fallback beside the search below); one gone from this
  // clone is a merge HEAD does not hold
  const holds = (sha) => {
    try {
      return git(root, ['merge-base', '--is-ancestor', sha, 'HEAD'], { ok: true }) !== null;
    } catch (err) {
      if (!gone(sha)) throw err;
      return false;
    }
  };
  if (SHA.test(String(prev.committed ?? '')) && SHA.test(String(prev.laneTip ?? '')) && holds(prev.committed)) return { sha: prev.committed, laneTip: prev.laneTip };
  const firstParentMerges = (...range) => lines(git(root, ['rev-list', '--first-parent', '--merges', '--parents', 'HEAD', ...range])).map((l) => l.trim().split(/\s+/));
  const ofBase = (parents) => parents.length === 3 && parents[2] === prev.base;
  let merges;
  try {
    merges = firstParentMerges(`^${prev.base}`);
  } catch (err) {
    if (!gone(prev.base)) throw err;
    // rev-parse also says «no such commit» for an object it cannot read (a locked pack: the re-review of e38b626, G2):
    // the same search without the base; a merge of it there means it is not gone. A failure again throws too.
    if (firstParentMerges().some(ofBase)) throw err;
    return null; // the base is gone from this clone: a fresh round, as before
  }
  const m = merges.find(ofBase);
  return m ? { sha: m[0], laneTip: m[1] } : null;
}

const fileName = (f) => path.posix.basename(f);
const listed = (xs, max) => `${xs.slice(0, max).map((x) => `«${x}»`).join(', ')}${xs.length > max ? `, +${xs.length - max} more` : ''}`;
// What a dropped file lost, in a few words: the entries of ROADMAP.md, else the hunk count.
export function droppedWords(d, max = 10) {
  if (Array.isArray(d.entries) && d.entries.length) return `${d.entries.length} entr${d.entries.length === 1 ? 'y' : 'ies'} ${listed(d.entries, max)}`;
  return `${d.hunks} hunk${d.hunks === 1 ? '' : 's'}`;
}

// #50 (b): a lost file's entries in one line (turbo-run integrate's output, the build log, the resolver's prompt): the
// first max, then how many more; a regenerated file has hundreds. The result and the record keep them all.
export const lostWords = (entries, max = 10) => `${entries.slice(0, max).join('; ')}${entries.length > max ? `; and ${entries.length - max} more` : ''}`;

// The earlier rounds' drops of this phase and this round's, one item per file: hunks added up, entries joined.
function mergeDropped(prev, now, at) {
  const all = prev.map((d) => ({ ...d }));
  for (const d of now) {
    const had = all.find((x) => x.file === d.file);
    if (!had) all.push({ ...d, at });
    else Object.assign(had, { hunks: (had.hunks ?? 0) + d.hunks, at, ...(d.entries ? { entries: [...new Set([...(had.entries ?? []), ...d.entries])] } : {}) });
  }
  return all;
}

const DROPPED_NOTE = {
  en: (files, dir) => `turbo integrate took the main branch's copy of ${files.map((d) => fileName(d.file)).join(', ')} (turbo's rule: a lane always takes main's STATE.md, ROADMAP.md and REQUIREMENTS.md). This phase's edits of them since the merge base are gone from its branch: ${files.map((d) => `${fileName(d.file)}: ${droppedWords(d, 8)}`).join('; ')}. Do not count on them in later steps: this phase's results live in its directory ${dir}; the supervisor marks this phase in these files on the main branch when it merges the phase, and any other edit of them that must reach the main branch is made there, outside this lane. Information only: no step runs again for it.`,
  ru: (files, dir) => `turbo integrate взял копию ${files.map((d) => fileName(d.file)).join(', ')} из основной ветки (правило turbo: полоса всегда берёт STATE.md, ROADMAP.md и REQUIREMENTS.md основной ветки). Правки этой фазы в них с базы слияния из её ветки ушли: ${files.map((d) => `${fileName(d.file)}: ${droppedWords(d, 8)}`).join('; ')}. Не рассчитывайте на них в следующих шагах: результаты этой фазы — в её каталоге ${dir}; супервизор отметит эту фазу в этих файлах в основной ветке, когда вольёт её, а любая другая их правка, которая должна попасть в основную ветку, делается там, вне этой полосы. Это только сведения: ни один шаг из-за них не повторяется.`,
};

// (a)'s report: a supervisor.log line per file, and one note for the phase's later roles (its inbox: turbo-run inbox,
// the build path's prompts). Best-effort: a report that fails never fails the integrate.
function tellDropped(root, phase, { files, base, mergeBase, main, now }) {
  const lines = files.map((d) => `${now.toISOString()} phase ${phase} integrate: took ${main}'s ${fileName(d.file)} at ${base.slice(0, 12)} (turbo's rule for the shared planning files); the lane's edits of it since ${mergeBase.slice(0, 12)} are dropped: ${droppedWords(d, 20)}`);
  try {
    ensureDir(logsDir(root));
    fs.appendFileSync(path.join(logsDir(root), 'supervisor.log'), `${lines.join('\n')}\n`);
  } catch { /* the log is best-effort */ }
  try {
    let lang = 'en';
    try {
      lang = loadConfig(root).lang === 'ru' ? 'ru' : 'en';
    } catch { /* the default language */ }
    const found = findPhaseDir(root, phase);
    const dir = found ? path.relative(root, found).split(path.sep).join('/') : `.planning/phases/${phase}-*`;
    // about: the brief keeps it out of its few standing notes (lib/brief.mjs); status names the same under the lane
    appendInbox(root, phase, { kind: 'note', by: 'turbo', about: 'integrate', text: DROPPED_NOTE[lang](files, dir) }, { now });
  } catch (err) {
    try {
      fs.appendFileSync(path.join(logsDir(root), 'supervisor.log'), `${now.toISOString()} phase ${phase} integrate: warn: the note about the dropped edits did not reach the inbox: ${String(err?.message ?? err).split(/\r?\n/)[0]}\n`);
    } catch { /* best-effort */ }
  }
}

const MAINS_NOTE = {
  en: (files) => `turbo integrate took the main branch's copy of ${mainsWords(files)}: the owner's answers, the settings of turbo and GSD and turbo's own files are changed in the main folder only, never by a phase's branch, so this branch's own change of them is gone. What a phase may change in turbo's config.json is what belongs to the code: ${CODE_SETTINGS.join(', ')}. GSD's settings (.planning/config.json) it does not change. When this phase needs more, ask the owner (turbo-run ask). Information only: no step runs again for it.`,
  ru: (files) => `turbo integrate взял копию ${mainsWords(files)} из основной ветки: ответы владельца, настройки turbo и GSD и собственные файлы turbo меняются только в основной папке, а не веткой фазы, поэтому собственной правки этой ветки в них больше нет. Что фаза может менять в config.json turbo — то, что относится к коду: ${CODE_SETTINGS.join(', ')}. Настройки GSD (.planning/config.json) она не меняет. Если фазе нужно больше, спросите владельца (turbo-run ask). Это только сведения: ни один шаг из-за них не повторяется.`,
};
// v0.13.3 (lib/main-owns.mjs): what this branch changed of the main branch's own files goes back before the main branch
// is merged in, so the merge has no conflict over them either. Never a refusal: what cannot be put back here (an
// untracked file in the way) is left to the supervisor's merge, which takes nothing of it. -> [{ file, keys, from }]
function putMainsBack(git, root, phase, { base, now }) {
  const log = (line) => {
    try {
      ensureDir(logsDir(root));
      fs.appendFileSync(path.join(logsDir(root), 'supervisor.log'), `${now.toISOString()} phase ${phase} integrate: ${line}\n`);
    } catch { /* the log is best-effort */ }
  };
  let r;
  try {
    const fork = git(root, ['merge-base', 'HEAD', base], { ok: true });
    r = fork && withoutMains(git, root, { fork, head: git(root, ['rev-parse', 'HEAD']), main: base, phase });
    if (!r) return [];
    git(root, ['merge', '-q', '--ff-only', r.sha]);
  } catch (err) {
    log(`warn: turbo's own files in this branch could not be put back as the main branch has them (${String(err?.message ?? err).split(/\r?\n/)[0]}); the merge into the main branch leaves them out`);
    return [];
  }
  log(`${mainsWords(r.files)}: the main branch's copy stands, the branch's change is not taken (only the main folder changes the owner's answers, the settings and turbo's own files); what the branch had: ${r.files.map((f) => `git show ${r.from.slice(0, 12)}:${f.file}`).join(' · ')}`);
  try {
    let lang = 'en';
    try {
      lang = loadConfig(root).lang === 'ru' ? 'ru' : 'en';
    } catch { /* the default language */ }
    appendInbox(root, phase, { kind: 'note', by: 'turbo', about: 'integrate', text: MAINS_NOTE[lang](r.files) }, { now });
  } catch (err) {
    log(`warn: the note about it did not reach the inbox: ${String(err?.message ?? err).split(/\r?\n/)[0]}`);
  }
  return r.files.map((f) => ({ ...f, from: r.from }));
}

// v0.13.2 (the hunt of 2026-12-24): turbo's STATE.md budget and GSD's pruning append to .planning/STATE-ARCHIVE.md, so two
// phases at the same time both did, and the second one's integrate stopped in a conflict over it: a resolver session, or
// the owner's card, for a file nobody reads. git keeps both sides' lines there (its union merge), by a rule in the slot's
// own git directory, which the project never sees.
const ARCHIVE_RULE = '/.planning/STATE-ARCHIVE.md merge=union';
function archiveUnion(git, root) {
  const file = path.resolve(root, git(root, ['rev-parse', '--git-path', 'info/attributes']));
  const had = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (lines(had).includes(ARCHIVE_RULE)) return;
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, `${had}${had && !had.endsWith('\n') ? '\n' : ''}${ARCHIVE_RULE}\n`);
}

// The slot's active job for this phase, or a refusal.
function phaseJob(root, phase) {
  const job = readSlotRecord(root)?.job;
  if (!job || job.kind !== 'phase' || String(job.phase) !== String(phase) || job.state !== 'active') refuse(`this slot holds no active job of phase ${phase}`);
  return job;
}

function onJobBranch(git, root, job) {
  const current = git(root, ['symbolic-ref', '-q', '--short', 'HEAD'], { ok: true });
  if (current !== job.branch) refuse(`the slot is on ${current || 'a detached HEAD'}, not on ${job.branch}`);
}

// Stage 4 §7.1 p.1, in the lane's slot: fetch the main branch, merge it into the phase branch, take main's three shared
// planning files, and commit at once when nothing conflicts (decision D2). A conflicted merge stays in progress for the
// lane; the next call, after the lane staged its resolutions, takes the three files again and commits. Before the merge
// the tree must be clean but for nobody's changes, which are put back (realChanges, issue #6).
// Issue #50: (a) what the rule took from the lane's own edits of the three files is said (dropped: the log, a note for
// the phase's later roles, the record that status shows); (b) before the commit of a merge that had conflicts, every
// conflicted file must still hold each hunk the lane changed since the merge base, else state lost (nothing committed,
// the merge stays in progress) until the resolution holds them or keepResolution accepts that same resolution (the
// staged blobs the lost state recorded). A merge its resolver committed itself is checked the same, against its first
// parent (resolverCommit); what is put back on top of it is staged, and this call commits it. Since v0.13.2 state lost
// also names main's edits a resolution dropped (mainLost; side: 'main').
// settled (v0.13.6): the files a command of the project wrote anew on the merged code ([{ file, blob }], lib/list-merge.mjs): nothing
// of theirs is lost while the index holds that blob.
// A resolution that still holds conflict marks (v0.13.6) is state conflicts too, with those files and marked: they are staged, or
// committed, and nothing of theirs is unmerged; keepResolution takes such a file as it is.
export function integrateMain(root, phase, { git = slotGit(), now = new Date(), keepResolution = false, settled = [] } = {}) {
  if (!isSlot(root)) return { state: 'not-slot' };
  const job = phaseJob(root, phase);
  const main = job.base.branch;
  onJobBranch(git, root, job);
  const prev = readJson(integrateFile(root, phase), null);
  // #50: the drops of the earlier rounds stay on the record while the phase lives
  let dropped = Array.isArray(prev?.dropped) ? prev.dropped : [];
  // v0.13.3: and so do the main branch's own files this branch had changed: the owner is told once, at the merge
  let mains = Array.isArray(prev?.mains) ? prev.mains : [];
  let putBack = [];
  const record = (fields) => writeJsonAtomic(integrateFile(root, phase), { phase: String(phase), main, branch: job.branch, ...(dropped.length ? { dropped } : {}), ...(mains.length ? { mains } : {}), ...fields, at: now.toISOString() });
  let base;
  // #50: every file that conflicted in this merge (the first call lists them; a later call sees only those left)
  let conflicted = [];
  const conflictedOf = (rec) => (Array.isArray(rec.conflicted) ? rec.conflicted : Array.isArray(rec.conflicts) ? rec.conflicts : []);
  // #50 (b): the lane's version of the round (its tip before the merge), and the merge its resolver committed itself
  let laneRev = 'HEAD';
  let committed = null;
  // v0.13.7: a merge this record began and git never made (below; left so by 0.13.6, or by a process that ended at that moment) is no merge
  // to go on with: committed, it would say that the main branch is in, without one of its changes. It goes, and is made anew
  if (prev?.state === 'merging' && mergedNothing(git, root, SHARED_PLANNING) && git(root, ['rev-parse', 'MERGE_HEAD']) === prev.base) dropMerge(git, root);
  if (inMerge(git, root)) {
    base = git(root, ['rev-parse', 'MERGE_HEAD']);
    if (prev?.base !== base) refuse(`a merge of ${base.slice(0, 12)} is in progress that turbo-run integrate did not start: finish it or abort it (git merge --abort) first`);
    conflicted = conflictedOf(prev);
  } else if ((committed = resolverCommit(git, root, prev))) {
    // the round goes on from that commit, as from a merge in progress: the check, then turbo's own commit of what is
    // staged (put-back changes, main's shared files), never a new fetch in this call
    base = prev.base;
    laneRev = committed.laneTip;
    conflicted = conflictedOf(prev);
    // what this round staged itself: the resolution put back, main's shared files (taken again below)
    const dirty = realChanges(git, root).filter((p) => !conflicted.includes(p) && !SHARED_PLANNING.includes(p));
    if (dirty.length) refuse(`uncommitted changes: ${dirty.slice(0, 5).join(', ')}; commit or discard them first`);
  } else {
    const dirty = realChanges(git, root);
    if (dirty.length) refuse(`uncommitted changes: ${dirty.slice(0, 5).join(', ')}; commit or discard them first`);
    base = mainTip(git, root, phase);
    putBack = putMainsBack(git, root, phase, { base, now });
    if (putBack.length) mains = joinMains(mains, putBack);
    record({ base, state: 'merging' });
    try {
      archiveUnion(git, root);
    } catch { /* then a conflict there goes to the resolver, as any */ }
    try {
      git(root, ['merge', '--no-ff', '--no-commit', '--no-edit', base]);
    } catch (e) {
      // exit 1 with MERGE_HEAD: conflicts, handled below; anything else never started a merge. v0.13.7: MERGE_HEAD of a merge that never
      // was goes first (an old git at a held index.lock): the next call took it for one with no conflict and committed it, so the
      // branch held the main branch's commit without a single change of it
      if (mergedNothing(git, root)) dropMerge(git, root);
      if (!inMerge(git, root)) refuse(`git merge ${base.slice(0, 12)} did not start: ${String(e?.stderr ?? '').split(/\r?\n/).find((l) => /^(?:error|fatal): /.test(l)) ?? String(e?.message ?? e).split(/\r?\n/)[0]}`);
    }
    // #50 (b): the conflicted files on the record before anything else can fail (the review of f05243c, X3): a call that
    // stops below leaves the next one, after the resolution, a list to check
    conflicted = unmerged(git, root).filter((x) => !SHARED_PLANNING.includes(x));
    if (conflicted.length) record({ base, state: 'conflicts', conflicts: conflicted, conflicted });
  }
  // §7.1 p.1: main's version of the three files, at a conflict and always after the merge (decision D3)
  for (const f of SHARED_PLANNING) {
    if (git(root, ['ls-tree', '--name-only', base, '--', f])) git(root, ['checkout', base, '--', f]);
    else git(root, ['rm', '-q', '-f', '--ignore-unmatch', '--', f]);
  }
  const conflicts = unmerged(git, root);
  if (conflicts.length) {
    if (!conflicted.length) conflicted = conflicts;
    record({ base, state: 'conflicts', conflicts, conflicted });
    return { state: 'conflicts', base, main, conflicts };
  }
  // the lane's tip: HEAD while the merge is not committed, the merge's first parent when its resolver committed it
  const mergeBase = git(root, ['merge-base', laneRev, base], { ok: true });
  if (mergeBase && conflicted.length && (committed || inMerge(git, root))) {
    const marked = keepResolution ? [] : stillMarked(git, root, conflicted, [laneRev, base]);
    if (marked.length) {
      record({ base, state: 'conflicts', conflicts: marked, conflicted });
      return { state: 'conflicts', base, main, conflicts: marked, marked: true };
    }
    let lost;
    try {
      lost = lostInResolution(git, root, conflicted, mergeBase, laneRev, base);
    } catch (err) {
      refuse(`the check that the resolution kept this phase's changes could not run: ${String(err?.message ?? err).split(/\r?\n/)[0]}`);
    }
    // (v0.13.6: settled, and what stood beside the lost ones as settled or accepted: the record's kept)
    const kept = [...settled, ...(keepResolution && prev?.state === 'lost' ? [prev.lost, prev.kept].flatMap((x) => (Array.isArray(x) ? x : [])) : [])];
    // the same staged blob, or the file removed both times (no blob)
    const open = lost.filter((l) => !kept.some((k) => k.file === l.file && (k.blob ?? null) === (l.blob ?? null)));
    if (open.length) {
      record({ base, state: 'lost', conflicted, lost: open, ...(kept.length ? { kept: kept.map(({ file, blob }) => ({ file, blob })) } : {}), ...(committed ? { committed: committed.sha, laneTip: committed.laneTip } : {}) });
      // mergeBase, laneTip: git diff <mergeBase> <laneTip> -- <file> shows the lane's changes (the resolver's prompt)
      return { state: 'lost', base, main, lost: open, mergeBase, laneTip: committed ? committed.laneTip : git(root, ['rev-parse', 'HEAD']) };
    }
  }
  let shared = [];
  if (mergeBase) {
    try {
      shared = droppedShared(git, root, base, mergeBase, phase, laneRev);
    } catch (err) {
      try {
        ensureDir(logsDir(root));
        fs.appendFileSync(path.join(logsDir(root), 'supervisor.log'), `${now.toISOString()} phase ${phase} integrate: warn: what the shared planning files took from the lane could not be read: ${String(err?.message ?? err).split(/\r?\n/)[0]}\n`);
      } catch { /* best-effort */ }
    }
  }
  let state = 'up-to-date';
  if (inMerge(git, root)) {
    git(root, ['commit', '-q', '-m', `Merge ${main} into ${job.branch} (turbo integrate)`]);
    state = 'merged';
  } else if (committed) {
    // the resolver's merge stands; what is staged on top of it (put back, main's shared files) is turbo's commit
    if (git(root, ['diff', '--cached', '--quiet'], { ok: true }) === null) git(root, ['commit', '-q', '-m', `chore(phase-${phase}): finish the merge of ${main} its resolver committed (turbo integrate)`]);
    state = 'merged';
  } else if (git(root, ['diff', '--cached', '--quiet'], { ok: true }) === null) {
    git(root, ['commit', '-q', '-m', `chore(phase-${phase}): take ${SHARED_PLANNING.map((f) => path.posix.basename(f)).join(', ')} from ${main} (turbo integrate)`]);
    state = 'shared';
  }
  const head = git(root, ['rev-parse', 'HEAD']);
  if (shared.length) dropped = mergeDropped(dropped, shared, now.toISOString());
  record({ base, state: 'integrated', head });
  if (shared.length) tellDropped(root, phase, { files: shared, base, mergeBase, main, now });
  return { state, base, main, head, ...(shared.length ? { dropped: shared } : {}), ...(putBack.length ? { mains: putBack } : {}) };
}

// The main branch as the lane's slot sees it now, fetched as integrateMain fetches it. -> its commit. v0.13.2: a branch that
// is gone (merged and deleted since the phase was started on it) is a refusal, which the owner reads on a card; as git's
// error it ended the build, and each relaunch in the same error.
function mainTip(git, root, phase) {
  const main = phaseJob(root, phase).base.branch;
  try {
    git(root, ['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${main}:refs/remotes/origin/${main}`]);
  } catch (err) {
    if (git(root, ['ls-remote', 'origin', `refs/heads/${main}`])) throw err;
    refuse(`the branch ${main}, on which this phase was started, is not in the main folder any more (merged and deleted?). Make it again there where the phase belongs (git branch ${main}), and this step goes on; the phase is then merged into it`);
  }
  return git(root, ['rev-parse', '--verify', `refs/remotes/origin/${main}^{commit}`]);
}

// Which of these files hold in this slot, byte for byte as git would store them, the main branch's version. [] outside a slot
export function asMainHas(root, phase, files, { git = slotGit() } = {}) {
  if (!files.length || !isSlot(root)) return [];
  const tip = mainTip(git, root, phase);
  return files.filter((f) => {
    const blob = git(root, ['rev-parse', '-q', '--verify', `${tip}:${f}`], { ok: true });
    return blob !== null && fs.existsSync(path.join(root, ...f.split('/'))) && git(root, ['hash-object', '--', f]) === blob;
  });
}

// Whether the main branch, fetched as integrateMain fetches it, has code this lane's branch lacks: a net change since
// their merge base outside the project's .planning/. -> the main branch's tip | null (no slot, or nothing but planning)
export function codeAhead(root, phase, { git = slotGit() } = {}) {
  if (!isSlot(root)) return null;
  const tip = mainTip(git, root, phase);
  return git(root, ['diff', '--quiet', `HEAD...${tip}`, '--', ':/', ':(exclude).planning'], { ok: true }) === null ? tip : null;
}

// #50: what turbo-run status says of a phase lane whose integrate took main's copy over the lane's own edits of the
// shared planning files (the record's dropped, every round of the phase), or null.
export function droppedLine(root, phase) {
  const rec = readJson(integrateFile(root, phase), null);
  const d = Array.isArray(rec?.dropped) ? rec.dropped.filter((x) => x && typeof x.file === 'string') : [];
  if (!d.length) return null;
  return `  integrate took main's copy of ${d.map((x) => `${fileName(x.file)} (${droppedWords(x, 5)})`).join(', ')}: the lane's own edits of them are dropped (turbo's rule); the phase's results stay in its directory`;
}

// Decision D16: the owner chose to wait while main moves faster than this phase merges; L1 starts no new phase while a
// hold exists, and the supervisor's merge gives the phase a fresh round budget. Removed at the slot's release.
export function setMergeHold(root, phase, { now = new Date() } = {}) {
  if (!isSlot(root)) throw new IntegrateRefused('--hold is for a lane in a slot (lanes.mode slots)');
  const rec = { phase: String(phase), at: now.toISOString() };
  writeJsonAtomic(holdFile(root, phase), rec);
  return rec;
}

const SHA = /^[0-9a-f]{40}$/;

// Stage 4 §7.1 p.4 (decision D1): what turbo-run lane-status N ready --base <sha> records for the supervisor. Refuses
// anything the supervisor must not merge: another base than the last finished integrate, another branch, uncommitted
// tracked changes (nobody's changes put back as integrate does: realChanges), a merge in progress, a head that does not
// hold the base.
export function readyRecord(root, phase, { base, git = slotGit() } = {}) {
  if (!isSlot(root)) refuse('lane-status ready is for a lane in a slot (lanes.mode slots); outside a slot the close step records done');
  if (!SHA.test(String(base ?? ''))) refuse('--base needs the full 40-hex sha that turbo-run integrate printed on its base line');
  const job = phaseJob(root, phase);
  const rec = readJson(integrateFile(root, phase), null);
  if (rec?.state !== 'integrated' || rec.base !== base) {
    refuse(`--base ${base.slice(0, 12)} is not the base of the last finished turbo-run integrate ${phase}${rec?.base ? ` (that is ${rec.base.slice(0, 12)}, ${rec.state})` : ''}: run turbo-run integrate ${phase} first`);
  }
  onJobBranch(git, root, job);
  if (inMerge(git, root)) refuse(`a merge is still in progress: finish it with turbo-run integrate ${phase}`);
  const dirty = realChanges(git, root);
  if (dirty.length) refuse(`uncommitted changes: ${dirty.slice(0, 5).join(', ')}; commit them first`);
  if (git(root, ['merge-base', '--is-ancestor', base, 'HEAD'], { ok: true }) === null) refuse(`HEAD does not hold the base ${base.slice(0, 12)}: run turbo-run integrate ${phase} again`);
  return { base, head: git(root, ['rev-parse', 'HEAD']), branch: job.branch, slot: readSlotRecord(root).k };
}
