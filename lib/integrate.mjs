import fs from 'node:fs';
import path from 'node:path';
import { isSlot, logsDir, runDir } from './paths.mjs';
import { ensureDir, readJson, writeJsonAtomic } from './fsx.mjs';
import { readSlotRecord, slotGit } from './slots.mjs';
import { appendInbox } from './inbox.mjs';
import { loadConfig } from './config.mjs';
import { findPhaseDir } from './phase-files.mjs';

// Stage 4 §7.1 p.1: the files whose main-branch version a lane always takes; the supervisor marks the phase in them
// after the merge (gsd-tools phase.complete in main).
export const SHARED_PLANNING = Object.freeze(['.planning/STATE.md', '.planning/ROADMAP.md', '.planning/REQUIREMENTS.md']);
// run files of the lane (stateRoot: they land in the control root)
export const integrateFile = (root, phase) => path.join(runDir(root), `p${phase}-integrate.json`);
export const holdFile = (root, phase) => path.join(runDir(root), `p${phase}-merge-hold.json`);

export class IntegrateRefused extends Error {}
const refuse = (text) => { throw new IntegrateRefused(text); };
const lines = (s) => String(s ?? '').split(/\r?\n/).filter(Boolean);
const inMerge = (git, root) => git(root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { ok: true }) !== null;

// git status -z of the tracked files: "XY path", a rename or a copy followed by its old path.
function trackedChanges(git, root) {
  const parts = String(git(root, ['status', '--porcelain', '-z', '--untracked-files=no']) ?? '').split('\0');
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
export function laneHunks(git, root, from, to, rel) {
  // --inter-hunk-context=0: a user's diff.interHunkContext would fuse hunks and print context lines
  const out = git(root, ['diff', '-U0', '--inter-hunk-context=0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', from, to, '--', `:(literal)${rel}`]);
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

// The hunks a result does not hold (blank lines and trailing spaces aside): one that added lines, when those lines are
// not in the result together and in order; one that only removed lines, when the result holds them more often than the
// lane's version does. A change of blank lines only is never missing. result, lane: texts, null for no file.
export function missingHunks(hunks, result, lane) {
  const res = joined(splitLines(result));
  const own = joined(splitLines(lane));
  return hunks.filter((h) => {
    const add = nonBlank(h.add);
    if (add.length) return !res.includes(`\n${add.join('\n')}\n`);
    const del = nonBlank(h.del);
    if (!del.length) return false;
    const needle = `\n${del.join('\n')}\n`;
    return occurrences(res, needle) > occurrences(own, needle);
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

// A hunk of a file other than markdown, in words: where it starts in the lane's version and its first line.
const hunkLabel = (h) => {
  const add = nonBlank(h.add);
  const first = (add[0] ?? nonBlank(h.del)[0] ?? '').trim();
  return `line ${h.at}: ${add.length ? '' : 'removed '}«${first.length > 80 ? `${first.slice(0, 79)}…` : first}»`;
};

// The lane's hunks of rel since mergeBase that result (a text, null for no file) does not hold:
// { file, hunks, entries } | null. A binary file cannot be checked: null.
function lostOf(git, root, rel, mergeBase, result) {
  const hunks = laneHunks(git, root, mergeBase, 'HEAD', rel);
  if (!hunks?.length) return null;
  const lane = blobText(git, root, `HEAD:${rel}`);
  const miss = missingHunks(hunks, result, lane);
  if (!miss.length) return null;
  const entries = rel.endsWith('.md') ? hunkEntries(miss, blobText(git, root, `${mergeBase}:${rel}`), lane) : miss.map(hunkLabel);
  return { file: rel, hunks: miss.length, entries };
}

// (a) §7.1 p.1's rule took main's copy of the shared planning files: what the lane had changed in each since the merge
// base and main's copy does not hold. ROADMAP.md by its entries, the others by a hunk count.
function droppedShared(git, root, base, mergeBase) {
  const out = [];
  for (const f of SHARED_PLANNING) {
    const d = lostOf(git, root, f, mergeBase, blobText(git, root, `${base}:${f}`));
    if (d) out.push(f === ROADMAP ? d : { file: d.file, hunks: d.hunks });
  }
  return out;
}

// (b) the conflicted files as they are staged after the resolution: what of the lane's changes the resolution left out,
// with the staged blob (an acceptance holds for that resolution only).
function lostInResolution(git, root, files, mergeBase) {
  const out = [];
  for (const f of files) {
    if (SHARED_PLANNING.includes(f)) continue;
    const d = lostOf(git, root, f, mergeBase, blobText(git, root, `:${f}`));
    if (d) out.push({ ...d, blob: git(root, ['ls-files', '-s', '--', `:(literal)${f}`]).split(/\s+/)[1] ?? null });
  }
  return out;
}

const fileName = (f) => path.posix.basename(f);
const listed = (xs, max) => `${xs.slice(0, max).map((x) => `«${x}»`).join(', ')}${xs.length > max ? `, +${xs.length - max} more` : ''}`;
// What a dropped file lost, in a few words: the entries of ROADMAP.md, else the hunk count.
export function droppedWords(d, max = 10) {
  if (Array.isArray(d.entries) && d.entries.length) return `${d.entries.length} entr${d.entries.length === 1 ? 'y' : 'ies'} ${listed(d.entries, max)}`;
  return `${d.hunks} hunk${d.hunks === 1 ? '' : 's'}`;
}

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
    appendInbox(root, phase, { kind: 'note', by: 'turbo', text: DROPPED_NOTE[lang](files, dir) }, { now });
  } catch (err) {
    try {
      fs.appendFileSync(path.join(logsDir(root), 'supervisor.log'), `${now.toISOString()} phase ${phase} integrate: warn: the note about the dropped edits did not reach the inbox: ${String(err?.message ?? err).split(/\r?\n/)[0]}\n`);
    } catch { /* best-effort */ }
  }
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
// staged blobs the lost state recorded).
export function integrateMain(root, phase, { git = slotGit(), now = new Date(), keepResolution = false } = {}) {
  if (!isSlot(root)) return { state: 'not-slot' };
  const job = phaseJob(root, phase);
  const main = job.base.branch;
  onJobBranch(git, root, job);
  const prev = readJson(integrateFile(root, phase), null);
  // #50: the drops of the earlier rounds stay on the record while the phase lives
  let dropped = Array.isArray(prev?.dropped) ? prev.dropped : [];
  const record = (fields) => writeJsonAtomic(integrateFile(root, phase), { phase: String(phase), main, branch: job.branch, ...(dropped.length ? { dropped } : {}), ...fields, at: now.toISOString() });
  let base;
  // #50: every file that conflicted in this merge (the first call lists them; a later call sees only those left)
  let conflicted = [];
  if (inMerge(git, root)) {
    base = git(root, ['rev-parse', 'MERGE_HEAD']);
    if (prev?.base !== base) refuse(`a merge of ${base.slice(0, 12)} is in progress that turbo-run integrate did not start: finish it or abort it (git merge --abort) first`);
    conflicted = Array.isArray(prev.conflicted) ? prev.conflicted : Array.isArray(prev.conflicts) ? prev.conflicts : [];
  } else {
    const dirty = realChanges(git, root);
    if (dirty.length) refuse(`uncommitted changes: ${dirty.slice(0, 5).join(', ')}; commit or discard them first`);
    git(root, ['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${main}:refs/remotes/origin/${main}`]);
    base = git(root, ['rev-parse', '--verify', `refs/remotes/origin/${main}^{commit}`]);
    record({ base, state: 'merging' });
    try {
      git(root, ['merge', '--no-ff', '--no-commit', '--no-edit', base]);
    } catch (e) {
      // exit 1 with MERGE_HEAD: conflicts, handled below; anything else never started a merge
      if (!inMerge(git, root)) refuse(`git merge ${base.slice(0, 12)} did not start: ${String(e?.message ?? e).split(/\r?\n/)[0]}`);
    }
  }
  // §7.1 p.1: main's version of the three files, at a conflict and always after the merge (decision D3)
  for (const f of SHARED_PLANNING) {
    if (git(root, ['ls-tree', '--name-only', base, '--', f])) git(root, ['checkout', base, '--', f]);
    else git(root, ['rm', '-q', '-f', '--ignore-unmatch', '--', f]);
  }
  const conflicts = lines(git(root, ['diff', '--name-only', '--diff-filter=U']));
  if (conflicts.length) {
    if (!conflicted.length) conflicted = conflicts;
    record({ base, state: 'conflicts', conflicts, conflicted });
    return { state: 'conflicts', base, main, conflicts };
  }
  // the lane's tip is still HEAD here: the merge is not committed yet
  const mergeBase = git(root, ['merge-base', 'HEAD', base], { ok: true });
  if (mergeBase && conflicted.length && inMerge(git, root)) {
    let lost;
    try {
      lost = lostInResolution(git, root, conflicted, mergeBase);
    } catch (err) {
      refuse(`the check that the resolution kept this phase's changes could not run: ${String(err?.message ?? err).split(/\r?\n/)[0]}`);
    }
    const kept = keepResolution && prev?.state === 'lost' && Array.isArray(prev.lost) ? prev.lost : [];
    // the same staged blob, or the file removed both times (no blob)
    const open = lost.filter((l) => !kept.some((k) => k.file === l.file && (k.blob ?? null) === (l.blob ?? null)));
    if (open.length) {
      record({ base, state: 'lost', conflicted, lost: open });
      return { state: 'lost', base, main, lost: open };
    }
  }
  let shared = [];
  if (mergeBase) {
    try {
      shared = droppedShared(git, root, base, mergeBase);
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
  } else if (git(root, ['diff', '--cached', '--quiet'], { ok: true }) === null) {
    git(root, ['commit', '-q', '-m', `chore(phase-${phase}): take ${SHARED_PLANNING.map((f) => path.posix.basename(f)).join(', ')} from ${main} (turbo integrate)`]);
    state = 'shared';
  }
  const head = git(root, ['rev-parse', 'HEAD']);
  if (shared.length) dropped = mergeDropped(dropped, shared, now.toISOString());
  record({ base, state: 'integrated', head });
  if (shared.length) tellDropped(root, phase, { files: shared, base, mergeBase, main, now });
  return { state, base, main, head, ...(shared.length ? { dropped: shared } : {}) };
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
