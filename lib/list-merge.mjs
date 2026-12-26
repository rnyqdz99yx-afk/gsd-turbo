import fs from 'node:fs';
import path from 'node:path';
import { ensureDir } from './fsx.mjs';
import { ownPlanningFile } from './slice-lint.mjs';
import { TREE_TIMEOUT_EXIT } from './build-queue.mjs';
import { runRefresh } from './test-changed.mjs';

// v0.13.6 (a live run: four phases in a row stopped at a card over two files a command generates; every line named as lost was a
// line number or a measured commit id): a file in conflict, or one whose resolution lost changes (lib/integrate.mjs), that a refresh
// command of test.lists writes from the tree is settled by that command on the merged code.
// That the command writes the whole file is not taken on trust: it runs from this phase's version of the file and from the main
// branch's, and only the same result both times holds nothing somebody wrote by hand on either side. (The commit a file was measured
// on is nobody's text: a command may keep the old one while nothing else changed, oneResult.) A file a list names as a test too is
// never settled so.
// The merge is not committed meanwhile. So nothing here goes back to HEAD: what a run that did not end well goes back to is the
// index as it stood, kept as a tree; the versions the command starts from go into the working folder only.

const REFRESH_MS = 10 * 60000;
const MARKS = /^(?:<{7}|>{7})(?: |\r?$)/m;
const literal = (files) => files.map((f) => `:(literal)${f}`);
const zList = (out) => String(out ?? '').split('\0').filter(Boolean);
const at = (root, f) => path.join(root, ...f.split('/'));
const some = (files) => `${files.slice(0, 4).join(', ')}${files.length > 4 ? ` and ${files.length - 4} more` : ''}`;
const firstLine = (err) => String(err?.message ?? err).split(/\r?\n/)[0];

export const listSubject = (phase) => `chore(phase-${phase}): refresh pinned list`;

// One refresh command to its end, its output in logFile. -> why it did not end well | null
export async function runList(l, { root, logFile, timeoutMs = REFRESH_MS, onChild = null }) {
  const r = await runRefresh(l.refresh, { root, dir: l.dir, timeoutMs, logFile, onChild });
  if (r.error) return `could not start: ${r.error.code || r.error.message}`;
  if (r.code === TREE_TIMEOUT_EXIT) return `was ended at its time limit (${Math.round(timeoutMs / 1000)} s)`;
  return r.code === 0 ? null : `failed with exit ${r.code}`;
}

// The files among these that a list's command writes. -> [{ list, files }]
export function generatedIn(lists, files) {
  const byHand = new Set(lists.flatMap((l) => l.tests));
  return lists.filter((l) => l.refresh).map((list) => ({ list, files: files.filter((f) => list.files.includes(f) && !byHand.has(f)) })).filter((x) => x.files.length);
}

const untrackedIn = (git, root) => zList(git(root, ['ls-files', '-o', '--exclude-standard', '-z']));
const mergeHead = (git, root) => {
  try {
    return git(root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']) || null;
  } catch {
    return null;
  }
};
// Whether the checkout still is in the merge a record of settleGenerated (mark) was made in
export const sameMerge = (git, root, m) => git(root, ['rev-parse', 'HEAD']) === m.head && mergeHead(git, root) === m.merging;

// What the checkout or its index holds otherwise than `tree`, and the untracked files that were not there before; GSD's and
// turbo's own planning files aside (others write those meanwhile), but for `files`, the list's: one of them may lie in the phase's directory
export function changedSince(git, root, { tree, before, phaseDir, files }) {
  const diff = (...a) => zList(git(root, ['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', ...a, tree, '--']));
  return [...new Set([...diff(), ...diff('--cached'), ...untrackedIn(git, root).filter((f) => !before.includes(f))])].filter((f) => files.includes(f) || !ownPlanningFile(f, phaseDir));
}

// The one result two runs of a command gave, or null when they gave two. a, b: { was: the file as the run found it, is: as it left it },
// null: no file. They may differ in ids of commits of this repository alone. There the id a run had found in its file stays, for a person
// may have written it, and only one the command wrote itself goes; where both runs had found theirs, it is two results.
// -> { text } | null
const ID = /\b[0-9a-f]{7,40}\b/g;
function oneResult(git, root, a, b) {
  if (a.is === b.is) return { text: b.is };
  if (a.is === null || b.is === null) return null;
  const [x, y] = [a.is.split('\n'), b.is.split('\n')];
  if (x.length !== y.length) return null;
  const ids = new Set();
  for (const [i, l] of x.entries()) {
    if (l === y[i]) continue;
    if (l.replace(ID, '\0') !== y[i].replace(ID, '\0')) return null;
    const others = l.match(ID) ?? [];
    let n = 0;
    let two = false;
    y[i] = y[i].replace(ID, (own) => {
      const other = others[n++];
      if (other === own) return own;
      ids.add(own).add(other);
      const found = Boolean(a.was?.includes(other));
      two ||= found && Boolean(b.was?.includes(own));
      return found ? other : own;
    });
    if (two) return null;
  }
  return allCommits(git, root, [...ids]) ? { text: y.join('\n') } : null;
}
// Whether each of these is a commit's id. Many a call, as many as a command line of Windows holds: a call for each held the build's own
// loop, its heartbeat with it, for minutes over a file with a thousand of them.
function allCommits(git, root, ids) {
  try {
    for (let i = 0; i < ids.length; i += 500) git(root, ['rev-list', '--no-walk', ...ids.slice(i, i + 500).map((id) => `${id}^{commit}`), '--']);
    return true;
  } catch {
    return false;
  }
}

// The lines of these texts that `text` has not, but for numbers, ids and a comma at the end (all are read as latin1)
function without(text, others) {
  const plain = (t) => t.split('\n').map((l) => l.trim()).filter(Boolean);
  const bare = (l) => l.replace(ID, '#').replace(/\d+/g, '#').replace(/,$/, '');
  const has = new Set(plain(text).map(bare));
  return [...new Set(others.flatMap(plain).filter((l) => !has.has(bare(l))))].map((l) => Buffer.from(l, 'latin1').toString('utf8'));
}

function copyTo(root, files, keep) {
  for (const f of files) {
    if (!fs.existsSync(at(root, f))) continue;
    const to = path.join(keep, ...f.split('/'));
    ensureDir(path.dirname(to));
    fs.copyFileSync(at(root, f), to);
  }
}
// These files as `tree` has them again, in the checkout and in the index; a copy of each as it is goes to `keep` first
export function putBack(git, root, files, { tree, keep }) {
  copyTo(root, files, keep);
  for (let i = 0; i < files.length; i += 100) {
    const part = files.slice(i, i + 100);
    const known = new Set([...zList(git(root, ['ls-tree', '-r', '-z', '--name-only', tree, '--', ...part])), ...zList(git(root, ['ls-files', '-z', '--', ...literal(part)]))]);
    const tracked = part.filter((f) => known.has(f));
    if (tracked.length) git(root, ['restore', '-q', `--source=${tree}`, '--staged', '--worktree', '--', ...literal(tracked)]);
    for (const f of part) if (!known.has(f)) fs.rmSync(at(root, f), { force: true });
  }
}
// What a run that was ended in the middle of a command (rec: its mark) left of the list's files in the checkout: as they are staged again,
// which whoever goes on with the merge may have changed since; a copy goes to the record's stem. -> the files
export function undoCut(git, root, rec) {
  const left = sameMerge(git, root, rec.merge) ? zList(git(root, ['diff', '--name-only', '-z', '--', ...literal(rec.files)])) : [];
  copyTo(root, left, rec.stem);
  if (left.length) git(root, ['restore', '-q', '--worktree', '--', ...literal(left)]);
  return left;
}
// A conflict git had left in these files, made again (from what the index keeps of a resolved one), with its marks
export const conflictAgain = (git, root, files) => git(root, ['checkout', '-q', '-m', '--', ...literal(files)]);

// The generated files among `files` settled in the merge that stands in the checkout: staged as their commands write them on the
// merged code (committed, where the resolver committed the merge itself). sides: the phase's commit and the main branch's; conflict:
// the files are in conflict still (all of them, or none is touched): the phase's side stands while the commands run, and the
// conflict is there again for each that could not be settled. run(list, logFile) -> why it did not end well | null; keep: where
// copies and output go; mark(record | null): told before anything changes and once nothing is half done any more, for a caller
// that can die in between (lib/build.mjs recoverRefresh; undoCut).
// gone: lines a side had in the file and the command dropped, whichever version it began from.
// -> { settled: [{ file, blob, gone }], failed: [{ files, refresh, why, log }] }
export async function settleGenerated(root, { git, lists, files, sides, run, keep, phase, phaseDir = null, conflict = false, mark = () => {} }) {
  const found = generatedIn(lists, files);
  const has = (rev, f) => {
    try {
      git(root, ['cat-file', '-e', `${rev}:${f}`]);
      return true;
    } catch {
      return false;
    }
  };
  const oneSided = (list) => list.find((f) => !sides.every((rev) => has(rev, f)));
  const notRun = (x, why) => ({ files: x.files, refresh: x.list.refresh, why: `was not run: ${why}`, log: null });
  if (conflict && oneSided(files)) return { settled: [], failed: found.map((x) => notRun(x, `only one side has ${oneSided(files)}`)) };
  // (a file two commands write is settled only when both end well)
  let settled = [];
  const failed = [];
  const merge = { head: git(root, ['rev-parse', 'HEAD']), merging: mergeHead(git, root) };
  const before = untrackedIn(git, root);
  const open = () => (conflict ? files.filter((f) => !settled.some((s) => s.file === f)) : []);
  if (conflict) {
    mark({ files, refresh: found.map((x) => x.list.refresh).join('; '), before, stem: keep, merge: { ...merge, tree: null, conflict: files } });
    copyTo(root, files, keep);
    git(root, ['checkout', '-q', '--ours', '--', ...literal(files)]);
    git(root, ['add', '--', ...literal(files)]);
  }
  for (const [n, x] of found.entries()) {
    const { list, files: mine } = x;
    const stem = `${keep}-${n + 1}`;
    const now = { tree: git(root, ['write-tree']), before, phaseDir, files: list.files };
    const changed = () => changedSince(git, root, now);
    const odd = changed().filter((f) => !mine.includes(f));
    const one = conflict ? undefined : oneSided(mine);
    if (odd.length || one) {
      failed.push(notRun(x, one ? `only one side has ${one}` : `the working folder holds changes the merge does not have (${some(odd)})`));
      continue;
    }
    mark({ files: list.files, refresh: list.refresh, before, stem, merge: { ...merge, tree: now.tree, conflict: open() } });
    let why = null;
    let log = null;
    try {
      copyTo(root, changed(), stem);
      const results = [];
      const texts = () => list.files.map((f) => (fs.existsSync(at(root, f)) ? fs.readFileSync(at(root, f), 'latin1') : null));
      for (const [side, rev] of [['phase', sides[0]], ['main', sides[1]]]) {
        git(root, ['restore', '-q', `--source=${rev}`, '--worktree', '--', ...literal(mine)]);
        const was = texts();
        log = `${stem}-${side}.log`;
        why = (await run(list, log)) ?? wrong(list, mine, changed());
        if (why) break;
        results.push(texts().map((is, i) => ({ was: was[i], is })));
      }
      const taken = why ? [] : list.files.map((f, i) => oneResult(git, root, results[0][i], results[1][i]));
      const differs = taken.indexOf(null);
      if (differs >= 0) why = `writes ${list.files[differs]} one way from this phase's version of ${some(mine)} and another way from the main branch's, so what somebody wrote there may be lost`;
      if (!why) for (const [i, f] of list.files.entries()) if (taken[i].text !== results[1][i].is) fs.writeFileSync(at(root, f), taken[i].text, 'latin1');
      // (looked at once more: a child the command left behind, or anybody, may have written since)
      const wrote = why ? [] : changed();
      why ??= wrong(list, mine, wrote);
      if (!why) {
        if (wrote.length) git(root, ['add', '-A', '--', ...literal(wrote)]);
        if (wrote.length && !merge.merging) {
          git(root, ['commit', '-q', '-m', `${listSubject(phase)} ${wrote[0]}${wrote.length > 1 ? ` and ${wrote.length - 1} more` : ''}`, '--', ...literal(wrote)]);
          merge.head = git(root, ['rev-parse', 'HEAD']);
        }
        const refused = failed.flatMap((o) => o.files);
        const goneFrom = (f, i = list.files.indexOf(f)) => without(taken[i].text, results.map((x) => x[i].was));
        settled = [...settled.filter((s) => !mine.includes(s.file)), ...mine.filter((f) => !refused.includes(f)).map((file) => ({ file, blob: git(root, ['rev-parse', `:${file}`]), gone: goneFrom(file) }))];
      }
    } catch (err) {
      why = `its result could not be taken (${firstLine(err)})`;
    }
    if (why) {
      putBack(git, root, changed(), { tree: now.tree, keep: stem });
      failed.push({ files: mine, refresh: list.refresh, why, log });
      settled = settled.filter((s) => !mine.includes(s.file));
    }
  }
  if (open().length) conflictAgain(git, root, open());
  mark(null);
  return { settled, failed };

  // What a command that ended well did beside its work
  function wrong(list, mine, changed) {
    const foreign = changed.filter((f) => !list.files.includes(f));
    if (git(root, ['rev-parse', 'HEAD']) !== merge.head) return 'made a commit of its own';
    if (git(root, ['ls-files', '-u', '-z'])) return 'left the index with files in conflict';
    if (foreign.length) return `changed files outside the list: ${some(foreign)}`;
    const gone = mine.find((f) => !fs.existsSync(at(root, f)));
    if (gone) return `left no ${gone}`;
    const marked = list.files.find((f) => fs.existsSync(at(root, f)) && MARKS.test(fs.readFileSync(at(root, f), 'latin1')));
    return marked ? `left conflict marks in ${marked}` : null;
  }
}
