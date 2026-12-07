import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { SHARED_PLANNING } from './integrate.mjs';
import { isSlot } from './paths.mjs';
import { mainBranch, slotForPhase } from './slots.mjs';
import { loadConfig } from './config.mjs';
import { findPhaseDir, phaseArtifacts } from './phase-files.mjs';
import { attestRows, parseUat, scanSecrets, writeTextAtomic } from './uat.mjs';
import { itemText, rowClass, rowOf } from './uat-classify.mjs';
import { readLaneStatus } from './run-status.mjs';
import { claimRunner } from './build-lane.mjs';
import { evidenceDir } from './uat-stand.mjs';

// turbo-run uat attest (live run 2026-12-07: a UAT row whose work was an edit of REQUIREMENTS.md halted the run; the
// lane's copy of that file is the one main had when it started and integrate takes main's, so no lane role could do the
// work, and once the controller did it on main nothing could clear the row). The controller states a check of one shared
// planning file at a commit of the main branch; turbo runs it (git grep, no shell) and, when it holds, records the row
// passed: source controller, the check and its output as evidence, committed where the phase's UAT file lives. Nothing
// is guessed: no row is judged against main by itself.
export const ATTEST_USAGE = 'uat attest <phase> <row> --commit <sha> --file <.planning/STATE.md|.planning/ROADMAP.md|.planning/REQUIREMENTS.md> --grep <pattern> [--grep <pattern> ...] [--absent] [--regex]';

export class AttestRefused extends Error {}
const refuse = (text) => { throw new AttestRefused(text); };
// an argument as a shell would need it written: bare when it is plain, else a JSON string
export const shownArg = (a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : JSON.stringify(a));
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const rel = (from, p) => path.relative(from, p).split(path.sep).join('/');

// git: slotGit's contract (dir, args, { ok }) => output, null for exit 1 under ok, throws otherwise. out: one line of the
// check as it runs. -> { where, file (the UAT file, relative to where), test, commit, attestedAt, committed }
export function attestRow({ root, phase, test, commit, file, patterns, absent = false, regex = false, git, now = () => new Date(), out = () => {} }) {
  // the controller's own checkout: a lane never attests its own rows
  if (isSlot(root)) refuse('run turbo-run uat attest from the main checkout, never in a lane\'s slot: the controller attests a row, a lane checks it');
  if (!SHARED_PLANNING.includes(file)) refuse(`--file must be one of ${SHARED_PLANNING.join(', ')}: attest checks main's copy of a shared planning file; a row about the lane's own files is checked by turbo-uat`);
  if (patterns.some((p) => /[\r\n]/.test(p))) refuse('--grep must be one line: git grep reads each line of a pattern as one more alternative, and every pattern must hold on its own');
  const n = Number(test);
  const config = loadConfig(root);
  const slot = slotForPhase(root, config, phase);
  // where the phase's UAT file lives: its lane's slot, or this checkout (lanes.mode checkout)
  const where = slot ? slot.path : root;
  let branch = slot?.record?.job?.base?.branch;
  if (!branch) {
    try {
      branch = mainBranch(root, { git });
    } catch (e) {
      refuse(String(e?.message ?? e));
    }
  }
  const head = git(root, ['rev-parse', '-q', '--verify', `refs/heads/${branch}^{commit}`], { ok: true });
  if (!head) refuse(`the main checkout has no branch ${branch}`);
  const sha = /^[0-9a-fA-F]{4,64}$/.test(String(commit)) ? git(root, ['rev-parse', '-q', '--verify', `${commit}^{commit}`], { ok: true }) : null;
  if (!sha) refuse(`--commit ${commit} is no commit of this checkout`);
  if (git(root, ['merge-base', '--is-ancestor', sha, head], { ok: true }) === null) {
    refuse(`--commit ${sha.slice(0, 12)} is not on the main branch ${branch} (its head ${head.slice(0, 12)}): attest a commit main holds`);
  }
  if (!git(root, ['rev-parse', '-q', '--verify', `${sha}:${file}`], { ok: true })) refuse(`${file} does not exist at ${sha.slice(0, 12)}`);

  // never under the lane: while it works, or its build runs, the UAT file is its own
  const status = readLaneStatus(root, phase)?.status;
  if (['running', 'paused-context'].includes(status)) refuse(`phase ${phase}'s lane is ${status}: attest once it has stopped (turbo-run status)`);
  const claim = claimRunner(root, phase);
  if (claim.busy) refuse(`phase ${phase}'s build runs (pid ${claim.busy.pid}): attest once it has stopped (turbo-run status)`);
  try {
    // with no lane slot of the phase found, the main checkout is searched: a refusal says so
    const searched = slot ? '' : ` (no lane slot holds an active job of phase ${phase}, so the main checkout was searched)`;
    const dir = findPhaseDir(where, phase) || refuse(`no directory of phase ${phase} in ${where}${searched}`);
    const name = phaseArtifacts(dir).uat || refuse(`no UAT file in ${path.basename(dir)} in ${where}${searched}`);
    const uatFile = path.join(dir, name);
    const uatRel = rel(where, uatFile);
    const before = fs.readFileSync(uatFile, 'utf8');
    const t = parseUat(before).tests.find((x) => x.number === n) || refuse(`no test ${test} in the UAT file`);
    if (!['issue', 'pending'].includes(t.result)) refuse(`test ${n} is ${t.result}, not an issue or pending: only those are attested`);
    const cls = rowClass(rowOf(t)).class;
    if (cls === 'D') refuse(`test ${n} is a row for the owner (class D): only the owner signs it`);
    if (cls === 'C') refuse(`test ${n} is a live check (class C): attest checks main's copy of a file, never a live system`);
    const base = path.posix.basename(file);
    if (!itemText(t).includes(base)) refuse(`test ${n} does not name ${base}: attest is for a row whose work is in that file`);
    // the controller's commit takes the UAT file alone, as the lane left it: edits nobody committed are never swept in
    if (git(where, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { ok: true })) refuse(`${where} is in the middle of a merge: finish or abort it first; nothing was written`);
    if (git(where, ['diff', '--quiet', 'HEAD', '--', uatRel], { ok: true }) === null) {
      refuse(`the UAT file ${uatRel} has changes nobody committed in ${where}: commit or discard them first; nothing was written`);
    }

    // the check: git grep of each pattern in main's copy of the file at the commit, arguments as an array
    const at = now().toISOString();
    const checks = [];
    const report = [`turbo-run uat attest ${phase} ${n}`, `at: ${at}`, `main: ${branch} at ${head}`, `commit: ${sha}`, `file: ${file}`, `expect: ${absent ? 'absent' : 'present'} (${regex ? 'extended regular expressions' : 'fixed strings'})`];
    for (const p of patterns) {
      const args = ['grep', '-n', '-I', regex ? '-E' : '-F', '-e', p, sha, '--', file];
      const command = `git ${args.map(shownArg).join(' ')}`;
      let found;
      try {
        found = git(root, args, { ok: true });
      } catch (e) {
        refuse(`${command} failed: ${String(e?.message ?? e).split(/\r?\n/)[0]}; nothing was written`);
      }
      const output = found === null ? '' : `${found}\n`;
      out(`$ ${command}`);
      out(found === null ? '(no match)' : found);
      checks.push(command);
      report.push(`$ ${command}`, found === null ? '(no match)' : found, `output sha256: ${sha256(output)}`);
      if ((found !== null) === absent) {
        const what = shownArg(p);
        throw new Error(`test ${n} is not attested: ${what} was ${absent ? 'found' : 'not found'} in ${file} at ${sha.slice(0, 12)}${absent ? ' (--absent)' : ''}; nothing was written`);
      }
    }
    const text = `${report.join('\n')}\n`;
    const findings = scanSecrets(text);
    if (findings.length) refuse(`secret-scan refused the evidence: ${findings.map((f) => `line ${f.line} ${f.rule}`).join(', ')}; nothing was written`);

    // the evidence (turbo's run directory, beside turbo-uat's), the row, one commit where the UAT file lives
    const evDir = evidenceDir(root, phase);
    fs.mkdirSync(evDir, { recursive: true });
    const evFile = path.join(evDir, `t${n}-attest-${at.replace(/[:.]/g, '-')}.txt`);
    fs.writeFileSync(evFile, text);
    const laneHead = git(where, ['rev-parse', 'HEAD']);
    const after = attestRows(before, { phase, test: n, cls: cls === 'B' ? 'B' : 'A', head: laneHead, main: sha, checks, evidence: { file: rel(root, evFile), sha256: sha256(text) }, at, now: now() });
    writeTextAtomic(uatFile, after);
    try {
      git(where, ['commit', '-q', '-m', `test(phase-${phase}): UAT row ${n} attested by the controller: ${file} at ${sha.slice(0, 12)} (turbo-run uat attest)`, '--', uatRel]);
    } catch (e) {
      // nothing half-done: the row as it was, no evidence left behind
      writeTextAtomic(uatFile, before);
      fs.rmSync(evFile, { force: true });
      throw e;
    }
    return { where, file: uatRel, test: n, commit: sha, attestedAt: at, committed: git(where, ['rev-parse', 'HEAD']) };
  } finally {
    claim.release();
  }
}
