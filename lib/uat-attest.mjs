import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { SHARED_PLANNING, integrateFile } from './integrate.mjs';
import { gsdCoreDir, isSlot, literalPath, runDir } from './paths.mjs';
import { slotForPhase } from './slots.mjs';
import { loadConfig } from './config.mjs';
import { findPhaseDir, phaseArtifacts } from './phase-files.mjs';
import { attestRows, deferUat, parseUat, scanSecrets, writeTextAtomic } from './uat.mjs';
import { itemText, recordedClass, rowClass, rowOf } from './uat-classify.mjs';
import { readLaneStatus } from './run-status.mjs';
import { claimRunner } from './build-lane.mjs';
import { buildStateFile } from './build-queue.mjs';
import { nextStep, readProgress } from './phase-progress.mjs';
import { evidenceDir } from './uat-stand.mjs';
import { readJson } from './fsx.mjs';
import { gsdText } from './gates.mjs';

// gsd-tools' JSON answer in its text output, or null (lib/build.mjs reads a commit's answer the same way)
const jsonOf = (text) => {
  const s = String(text ?? '');
  const at = s.search(/[{[]/);
  if (at < 0) return null;
  try {
    return JSON.parse(s.slice(at));
  } catch {
    return null;
  }
};

// turbo-run uat attest (live run 2026-12-07: a UAT row whose work was an edit of REQUIREMENTS.md halted the run; the
// lane's copy of that file is the one main had when it started and integrate takes main's, so no lane role could do the
// work, and once the controller did it on main nothing could clear the row). The controller states the check of one
// shared planning file; turbo runs it (git grep, no shell) at the commit of main that holds the work and at the commit
// the lane's job was cut from: each pattern must CHANGE between the two (--grep: absent at the lane's base, present at
// the commit; --grep-absent: the reverse), so a check shows the work, never a tautology. When every pattern does, the
// row is passed: source controller, the check and its output as evidence, committed in the lane through GSD. Nothing is
// guessed: no row is judged against main by itself.
export const ATTEST_USAGE = 'uat attest <phase> <row> --commit <sha> --file <.planning/STATE.md|.planning/ROADMAP.md|.planning/REQUIREMENTS.md> (--grep <pattern> | --grep-absent <pattern>) ... [--regex]';

export class AttestRefused extends Error {}
const refuse = (text) => { throw new AttestRefused(text); };
// an argument as a shell would need it written: bare when it is plain, else a JSON string
export const shownArg = (a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : JSON.stringify(a));
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const rel = (from, p) => path.relative(from, p).split(path.sep).join('/');
const short = (s) => String(s).slice(0, 12);
const SHA = /^[0-9a-f]{40,64}$/;
const one = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// The commit of the UAT file a command of the controller wrote in the lane's checkout (where), that file alone, by GSD's
// own commit as the build commits its UAT writes (gsdCommit: the files named, GSD's commit_docs policy). A commit that
// fails leaves nothing half-done: the file as it was (before), on disk and in the index (GSD stages the file before git
// runs the hooks: a refusing hook left the attested row staged, review of round 2, G-6). -> { committed: sha | null, skipped }
function commitUatFile({ git, gsd, where, uatFile, uatRel, before, message }) {
  try {
    // as the build's gsdCommit: gsd-tools' text answer (never --raw, which prints a bare word or hash), its JSON read
    const run = gsd || ((args, cwd) => jsonOf(gsdText(gsdCoreDir(cwd) || refuse('gsd-core not found (run turbo-run doctor)'), cwd, args)));
    const r = run(['commit', message, '--files', uatRel], where);
    if (!r || (!r.committed && !r.skipped && r.reason !== 'nothing_to_commit')) throw new Error(`gsd-tools commit "${message}": ${r?.reason ?? r?.error ?? 'no answer'}`);
    return { committed: r.committed ? git(where, ['rev-parse', 'HEAD']) : null, skipped: r.committed ? null : (r.reason || 'skipped') };
  } catch (e) {
    writeTextAtomic(uatFile, before);
    try {
      git(where, ['reset', '-q', '--', literalPath(uatRel)]);
    } catch (err) {
      e.message = `${e.message}; the UAT file could not be unstaged (${String(err?.message ?? err).split(/\r?\n/)[0]}): git reset -q -- ${uatRel} in ${where}`;
    }
    throw e;
  }
}

// The lane's UAT file takes the controller's commit alone, as the lane left it: edits nobody committed are never swept in.
function cleanUatFile(git, where, uatRel) {
  if (git(where, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { ok: true })) refuse(`${where} is in the middle of a merge: finish or abort it first; nothing was written`);
  if (git(where, ['diff', '--quiet', 'HEAD', '--', literalPath(uatRel)], { ok: true }) === null) {
    refuse(`the UAT file ${uatRel} has changes nobody committed in ${where}: commit or discard them first; nothing was written`);
  }
}

// turbo-run uat defer from the main checkout, for a phase whose job a lane slot holds (hunt of 2026-12-24: the stop on
// untested rows names this command, and it looked for the UAT file in the main checkout, where an unmerged phase has
// none). Only while the lane stands stopped: failed, or waiting for the owner; never while its build runs. The rows as
// deferUat takes them. -> deferUat's answer with { where, committed, skipped }; null when no slot holds the phase
export function deferInLane({ root, phase, rulings, tests, reason, git, gsd = null, now = () => new Date() }) {
  const slot = isSlot(root) ? null : slotForPhase(root, loadConfig(root), phase);
  if (!slot) return null;
  const where = slot.path;
  const status = readLaneStatus(root, phase)?.status;
  if (!['failed', 'needs-owner'].includes(status)) refuse(`phase ${phase}'s lane is ${status ?? 'without a recorded stop'}: rows are deferred only while it stands stopped (turbo-run status)`);
  const claim = claimRunner(root, phase);
  if (claim.busy) refuse(`phase ${phase}'s build runs (pid ${claim.busy.pid}): defer the rows once it has stopped (turbo-run status)`);
  try {
    const dir = findPhaseDir(where, phase) || refuse(`no directory of phase ${phase} in ${where}`);
    const name = phaseArtifacts(dir).uat || refuse(`no UAT file in ${path.basename(dir)} in ${where} (GSD writes it when verification is human_needed)`);
    const uatFile = path.join(dir, name);
    const uatRel = rel(where, uatFile);
    cleanUatFile(git, where, uatRel);
    const before = fs.readFileSync(uatFile, 'utf8');
    const r = deferUat({ root: where, phaseDir: dir, rulings, tests, reason, now: now() });
    if (!r.deferred.length) return { ...r, where, committed: null, skipped: null };
    return { ...r, where, ...commitUatFile({ git, gsd, where, uatFile, uatRel, before, message: `test(phase-${phase}): UAT rows ${r.deferred.join(', ')} deferred by the owner (turbo-run uat defer)` }) };
  } finally {
    claim.release();
  }
}

// The lane's stop: attest writes into the lane only while it stands stopped at its uat step (a build at step uat, or a
// lean lane whose next step is uat) with status failed, the stop a failed step leaves and the supervisor halts on. A
// lane waiting for the owner (needs-owner) is not stopped: an answer wakes its session. -> null | the reason it may not
function laneStop(root, phase) {
  const status = readLaneStatus(root, phase)?.status;
  if (status !== 'failed') return `phase ${phase}'s lane is ${status ?? 'without a recorded stop'}: attest only while it stands stopped at its uat step (turbo-run status)`;
  const build = readJson(buildStateFile(runDir(root), phase), null);
  const step = build ? build.step : nextStep(readProgress(root, phase));
  if (step !== 'uat') return `phase ${phase}'s lane stands stopped at its ${step ?? 'unknown'} step, not at uat: attest is for a row of its uat step`;
  return null;
}

// git: slotGit's contract (dir, args, { ok }) => output, null for exit 1 under ok, throws otherwise. gsd: (args, cwd) =>
// gsd-tools' JSON answer. present / absent: the patterns that must be there at the commit and were not at the lane's
// base, and the reverse. out: one line of the check as it runs.
// -> { where, file (the UAT file, relative to where), test, commit, base, attestedAt, committed: sha | null, skipped }
export function attestRow({ root, phase, test, commit, file, present = [], absent = [], regex = false, git, gsd = null, now = () => new Date(), out = () => {} }) {
  // the controller's own checkout: a lane never attests its own rows
  if (isSlot(root)) refuse('run turbo-run uat attest from the main checkout, never in a lane\'s slot: the controller attests a row, a lane checks it');
  if (!SHARED_PLANNING.includes(file)) refuse(`--file must be one of ${SHARED_PLANNING.join(', ')}: attest checks main's copy of a shared planning file; a row about the lane's own files is checked by turbo-uat`);
  const patterns = [...present.map((p) => ({ p, there: true })), ...absent.map((p) => ({ p, there: false }))];
  if (patterns.some(({ p }) => /[\r\n]/.test(p))) refuse('--grep must be one line: git grep reads each line of a pattern as one more alternative, and every pattern must hold on its own');
  for (const { p } of regex ? patterns : []) {
    let empty = false;
    try {
      empty = new RegExp(p).test('');
    } catch {
      // not a JavaScript expression: git judges it
    }
    if (empty) refuse(`--regex pattern ${JSON.stringify(p)} matches an empty line: it says nothing of the file`);
  }
  // the phase's lane: attest is for a phase a lane built, in its slot
  const slot = slotForPhase(root, loadConfig(root), phase);
  if (!slot) refuse(`attest is for a phase a lane built: no lane slot holds a job of phase ${phase}`);
  const job = slot.record.job;
  const branch = job?.base?.branch;
  const cut = job?.base?.sha;
  if (!branch || !SHA.test(String(cut ?? ''))) refuse(`the lane slot of phase ${phase} records no base of its job (the branch and the commit of main it was cut from)`);
  const where = slot.path;
  const head = git(root, ['rev-parse', '-q', '--verify', `refs/heads/${branch}^{commit}`], { ok: true });
  if (!head) refuse(`the main checkout has no branch ${branch}`);
  if (git(root, ['merge-base', '--is-ancestor', cut, head], { ok: true }) === null) refuse(`the commit the lane's job was cut from (${short(cut)}) is no longer on the main branch ${branch}`);
  // the before side: the copy the lane had when its UAT ran. Review of round 2 (G-1): a lane that took in main since its
  // job was cut (turbo-run integrate, finished, on this job's branch) holds main's copy of that commit; else the cut
  const took = readJson(integrateFile(root, phase), null);
  const lastIn = took?.state === 'integrated' && took.branch === job.branch && SHA.test(String(took.base ?? ''))
    && git(root, ['merge-base', '--is-ancestor', cut, took.base], { ok: true }) !== null
    && git(root, ['merge-base', '--is-ancestor', took.base, head], { ok: true }) !== null ? took.base : null;
  const base = lastIn || cut;
  const baseWhat = lastIn ? 'the commit of main the lane last took in, turbo-run integrate' : 'the commit of main the lane\'s job was cut from';
  const sha = /^[0-9a-fA-F]{4,64}$/.test(String(commit)) ? git(root, ['rev-parse', '-q', '--verify', `${commit}^{commit}`], { ok: true }) : null;
  if (!sha) refuse(`--commit ${commit} is no commit of this checkout`);
  if (git(root, ['merge-base', '--is-ancestor', sha, head], { ok: true }) === null) {
    refuse(`--commit ${short(sha)} is not on the main branch ${branch} (its head ${short(head)}): attest a commit main holds`);
  }
  if (sha === base || git(root, ['merge-base', '--is-ancestor', base, sha], { ok: true }) === null) {
    refuse(`--commit ${short(sha)} is not after ${baseWhat} (${short(base)}): the work is a change main made after the lane took its copy`);
  }
  if (!git(root, ['rev-parse', '-q', '--verify', `${sha}:${file}`], { ok: true })) refuse(`${file} does not exist at ${short(sha)}`);
  // review of round 2 (G-3): git grep at a commit without the file finds nothing, which would read as «absent at the
  // base» and make every --grep a change
  if (!git(root, ['rev-parse', '-q', '--verify', `${base}:${file}`], { ok: true })) refuse(`${file} did not exist when the lane started (${short(base)}, ${baseWhat}): attest cannot show a change`);

  // never under the lane: only while it stands stopped at its uat step, never while its build runs
  const stop = laneStop(root, phase);
  if (stop) refuse(stop);
  const claim = claimRunner(root, phase);
  if (claim.busy) refuse(`phase ${phase}'s build runs (pid ${claim.busy.pid}): attest once it has stopped (turbo-run status)`);
  try {
    const dir = findPhaseDir(where, phase) || refuse(`no directory of phase ${phase} in ${where}`);
    const name = phaseArtifacts(dir).uat || refuse(`no UAT file in ${path.basename(dir)} in ${where}`);
    const uatFile = path.join(dir, name);
    const uatRel = rel(where, uatFile);
    const before = fs.readFileSync(uatFile, 'utf8');
    const t = parseUat(before).tests.find((x) => x.number === Number(test)) || refuse(`no test ${test} in the UAT file`);
    const n = t.number;
    if (!['issue', 'pending'].includes(t.result)) refuse(`test ${n} is ${t.result}, not an issue or pending: only those are attested`);
    // a row turbo-uat classified (the second line of defence for live and owner rows the pattern list misses), at its
    // floor: an owner row, a live check, or a row it never classified is refused
    const recorded = recordedClass(t);
    const cls = recorded ? rowClass(rowOf(t)).class : null;
    if (cls === 'D') refuse(`test ${n} is a row for the owner (class D): only the owner signs it`);
    if (cls === 'C') refuse(`test ${n} is a live check (class C): attest checks main's copy of a file, never a live system`);
    if (!['A', 'B'].includes(cls)) refuse(`test ${n} was never classified by turbo-uat: attest only a row turbo-uat recorded, class A or B`);
    const fileName = path.posix.basename(file);
    if (!itemText(t).includes(fileName)) refuse(`test ${n} does not name ${fileName}: attest is for a row whose work is in that file`);
    if (t.result === 'issue') {
      const reported = one(String(t.fields.reported ?? '').replace(/^"|"$/g, ''));
      if (!reported.includes(fileName)) refuse(`test ${n}'s issue is not about ${fileName}: what turbo-uat reported (${reported || 'nothing'}) does not name it; attest is for an issue in that file`);
    } else if (String(t.fields.retest ?? '').trim()) {
      // review of round 2 (G-5): a row a gap round put back to pending is judged by the issue its retest line records
      const retest = one(String(t.fields.retest).replace(/^"|"$/g, ''));
      if (!retest.includes(fileName)) refuse(`test ${n}'s recorded issue is not about ${fileName}: its retest line (${retest}) does not name it; attest is for an issue in that file`);
    }
    if (t.result === 'pending' && cls !== 'A') {
      refuse(`test ${n} is pending with class ${cls}: a pending row is attested only as a class A row turbo-uat classified`);
    }
    cleanUatFile(git, where, uatRel);

    // the check: git grep of each pattern in main's copy of the file at the commit and at the lane's base, arguments as
    // an array, the file searched as text even when git takes it for binary
    const at = now().toISOString();
    const checks = [];
    const report = [`turbo-run uat attest ${phase} ${n}`, `at: ${at}`, `main: ${branch} at ${head}`, `commit: ${sha}`, `base: ${base} (${baseWhat})`, `file: ${file}`, `mode: ${regex ? 'extended regular expressions' : 'fixed strings'}`,
      ...patterns.map(({ p, there }) => `${there ? 'present' : 'absent'}: ${JSON.stringify(p)}`)];
    const grep = (p, rev) => {
      const args = ['grep', '-n', '--text', regex ? '-E' : '-F', '-e', p, rev, '--', literalPath(file)];
      const command = `git ${args.map(shownArg).join(' ')}`;
      let found;
      try {
        found = git(root, args, { ok: true });
      } catch (e) {
        refuse(`${command} failed: ${String(e?.message ?? e).split(/\r?\n/)[0]}; nothing was written`);
      }
      out(`$ ${command}`);
      out(found === null ? '(no match)' : found);
      checks.push(command);
      report.push(`$ ${command}`, found === null ? '(no match)' : found, `output sha256: ${sha256(found === null ? '' : `${found}\n`)}`);
      return found !== null;
    };
    for (const { p, there } of patterns) {
      const what = shownArg(p);
      const fail = (why) => { throw new Error(`test ${n} is not attested: ${what} ${why}; nothing was written`); };
      const atCommit = grep(p, sha);
      if (there && !atCommit) fail(`was not found in ${file} at ${short(sha)}`);
      if (!there && atCommit) fail(`is still in ${file} at ${short(sha)}`);
      const atBase = grep(p, base);
      if (there && atBase) fail(`was already in ${file} at the lane's base ${short(base)}: the check does not show the work`);
      if (!there && !atBase) fail(`was not in ${file} at the lane's base ${short(base)} either: the check does not show the work`);
      // review of round 2 (G-10): main's copy now is the one the lane takes in at its close: the work must still be there
      const atHead = head === sha ? atCommit : grep(p, head);
      report.push(`at main's head ${short(head)}: ${atHead ? 'present' : 'absent'}`);
      if (there && !atHead) fail(`is in ${file} at ${short(sha)} but no longer at main's head ${short(head)}: main has lost the work since`);
      if (!there && atHead) fail(`is gone from ${file} at ${short(sha)} but back at main's head ${short(head)}: main has lost the work since`);
    }
    const text = `${report.join('\n')}\n`;
    const findings = scanSecrets(text);
    if (findings.length) refuse(`secret-scan refused the evidence: ${findings.map((f) => `line ${f.line} ${f.rule}`).join(', ')}; nothing was written`);

    // the evidence (turbo's run directory, beside turbo-uat's), the row, and its commit where the UAT file lives
    const evDir = evidenceDir(root, phase);
    fs.mkdirSync(evDir, { recursive: true });
    const evFile = path.join(evDir, `t${n}-attest-${at.replace(/[:.]/g, '-')}.txt`);
    fs.writeFileSync(evFile, text);
    const laneHead = git(where, ['rev-parse', 'HEAD']);
    const after = attestRows(before, { phase, test: n, cls, head: laneHead, main: sha, checks, evidence: { file: rel(root, evFile), sha256: sha256(text) }, at, now: now() });
    writeTextAtomic(uatFile, after);
    const message = `test(phase-${phase}): UAT row ${n} attested by the controller: ${file} at ${short(sha)} (turbo-run uat attest)`;
    let r;
    try {
      r = commitUatFile({ git, gsd, where, uatFile, uatRel, before, message });
    } catch (e) {
      // nothing half-done: no evidence left behind either
      fs.rmSync(evFile, { force: true });
      throw e;
    }
    return { where, file: uatRel, test: n, commit: sha, base, attestedAt: at, ...r };
  } finally {
    claim.release();
  }
}
