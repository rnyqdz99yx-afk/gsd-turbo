import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { finishPhase, laneOf, laneProject, mergeCtx, reportReady } from './helpers/lane-merge.mjs';
import * as merge from '../lib/merge.mjs';
import { mergeHolds, mergeReady, mergeState } from '../lib/merge.mjs';
import { mergeRounds } from '../lib/config.mjs';
import { mergeLockFile } from '../lib/merge-lock.mjs';
import { setMergeHold } from '../lib/integrate.mjs';
import { readLaneStatus } from '../lib/run-status.mjs';
import { readInbox } from '../lib/inbox.mjs';
import { readQuestions } from '../lib/questions.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { oldGit } from './helpers/old-git.mjs';
import { ISOLATED, gitIn } from './helpers/slots.mjs';
import { PHASE_DIR, fakeDigest, fakeGsd } from './helpers/lane-merge.mjs';
import { quietCommits, restampDigest, verificationFingerprint, mergeFile } from '../lib/merge.mjs';
import { readJson, writeJsonAtomic } from '../lib/fsx.mjs';
import { requestFile } from '../lib/push.mjs';
import { JOURNAL_PLACES } from '../lib/paths.mjs';

const mergeOf = (p) => p.inMain('rev-list', '--merges', '-n', '1', 'HEAD');
// the supervisor's messages to the lane; the lane's own integrate can leave turbo notes in the same inbox (#50: what
// it took from the lane's edits of ROADMAP.md or REQUIREMENTS.md beyond the phase's own)
const supervisorMessages = (p) => readInbox(p.root, '3').filter((m) => m.kind !== 'note');

// reconcile R6: merge_rounds is read through L1's mergeRounds (lib/config.mjs); lib/merge.mjs defines none of its own
test('merge rounds come from lib/config.mjs: 3 by default, and lib/merge.mjs has no copy of its own', () => {
  assert.equal(mergeRounds({}), 3);
  assert.equal(merge.mergeRounds, undefined);
  assert.equal(merge.MERGE_ROUNDS_DEFAULT, undefined);
});

test('HEAD == base: the verified tip merges with --no-ff and the spec\'s message; the merge tree is the lane\'s tree; the same ready record is decided once', async () => {
  const p = laneProject();
  finishPhase(p);
  reportReady(p);
  const rec = readLaneStatus(p.root, '3');
  const m = mergeCtx(p);
  const r = await mergeReady(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'merged', r.reason);
  const merge = mergeOf(p);
  assert.equal(p.inMain('log', '-1', '--format=%s', merge), 'Merge phase 3 (turbo lane 1)');
  assert.deepEqual([p.inMain('rev-parse', `${merge}^1`), p.inMain('rev-parse', `${merge}^2`)], [rec.base, rec.head]);
  assert.equal(p.inMain('rev-parse', `${merge}^{tree}`), p.inMain('rev-parse', `${rec.head}^{tree}`));
  assert.equal(r.sha, p.inMain('rev-parse', 'HEAD'));
  const st = mergeState(p.root, '3');
  assert.deepEqual([st.state, st.readyAt, st.laneHead, st.mergeSha, st.rounds], ['merged', rec.at, rec.head, merge, 0]);
  const again = await mergeReady(m.ctx, laneOf(p));
  assert.deepEqual([again.outcome, again.reason], ['wait', 'phase 3\'s ready record was handled already (merged)']);
  assert.equal(p.inMain('rev-list', '--merges', '--count', 'HEAD'), '1');
});

test('HEAD != base: a reintegrate message in the lane\'s inbox, once per ready record; after it integrates again the merge goes through and the rounds reset', async () => {
  const p = laneProject();
  finishPhase(p);
  reportReady(p);
  p.writeMain('src/other.js', 'export const other = 2;\n');
  const moved = p.commitMain('feat: another phase merged first');
  const m = mergeCtx(p);
  const r = await mergeReady(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'reintegrate');
  assert.match(r.reason, /^main is at [0-9a-f]{12}, the lane integrated [0-9a-f]{12} \(round 1 of 3\)$/);
  const msg = readInbox(p.root, '3').at(-1);
  assert.deepEqual([msg.kind, msg.base, msg.round, msg.of], ['reintegrate', moved, 1, 3]);
  assert.equal((await mergeReady(m.ctx, laneOf(p))).outcome, 'wait');
  assert.equal(supervisorMessages(p).length, 1, 'no second message for the same ready record');
  reportReady(p);
  assert.equal((await mergeReady(m.ctx, laneOf(p))).outcome, 'merged');
  assert.equal(mergeState(p.root, '3').rounds, 0);
});

// #18: prep jobs merging other phases' planning files while a phase waits for its merge cost it no reintegrate round
test('HEAD != base only by other phases\' planning files (prep merges): merged at once, no round; a move into the phase\'s own directory still reintegrates', async () => {
  const p = laneProject();
  finishPhase(p);
  const rec = reportReady(p) && readLaneStatus(p.root, '3');
  p.writeMain('.planning/phases/04-next/04-CONTEXT.md', '# Phase 4 context\n');
  p.commitMain('docs(04): context (prep)');
  p.writeMain('.planning/phases/05-later/05-RESEARCH.md', '# Phase 5 research\n');
  const moved = p.commitMain('docs(05): research (prep)');
  const m = mergeCtx(p);
  const r = await mergeReady(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'merged', r.reason);
  const merge = mergeOf(p);
  assert.deepEqual([p.inMain('rev-parse', `${merge}^1`), p.inMain('rev-parse', `${merge}^2`)], [moved, rec.head]);
  assert.equal(supervisorMessages(p).length, 0, 'no reintegrate message');
  assert.equal(mergeState(p.root, '3').rounds, 0);
  assert.ok(m.logs.some((l) => /^merge p3: main moved to [0-9a-f]{12} after the lane's base [0-9a-f]{12} only in other phases' directories \(2 files\): merged without another round$/.test(l)), m.logs.join('\n'));

  const own = laneProject();
  finishPhase(own);
  reportReady(own);
  own.writeMain(`${PHASE_DIR}/03-NOTE.md`, '# a note on phase 3\n');
  own.writeMain('.planning/phases/04-next/04-CONTEXT.md', '# Phase 4 context\n');
  own.commitMain('docs(03): a note in the phase\'s own directory');
  assert.equal((await mergeReady(mergeCtx(own).ctx, laneOf(own))).outcome, 'reintegrate');
});

// the leading session commits its journal the hour something is decided, also while a phase waits for its merge
test('HEAD != base only by the journal and its archive: merged at once, no round, and the merge holds main\'s journal as it was; beside a code file it still reintegrates; changed by the lane too, it is main\'s', async () => {
  const files = Object.values(JOURNAL_PLACES).flatMap((x) => [x.journal, x.archive]);
  assert.deepEqual(files, ['.planning/CONTROLLER-JOURNAL.md', '.planning/milestones/controller-journal-archive.md', '.claude/CONTROLLER-JOURNAL.md', '.claude/controller-journal-archive.md']);
  const p = laneProject({ files: { [files[0]]: '- NOW (t1): one\n' } });
  finishPhase(p);
  const rec = reportReady(p) && readLaneStatus(p.root, '3');
  for (const f of files) p.writeMain(f, `- NOW (t2): the words of main in ${f}\n`);
  const moved = p.commitMain('docs: the journal');
  const m = mergeCtx(p);
  const r = await mergeReady(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'merged', r.reason);
  const merge = mergeOf(p);
  assert.deepEqual([p.inMain('rev-parse', `${merge}^1`), p.inMain('rev-parse', `${merge}^2`)], [moved, rec.head]);
  for (const f of files) for (const at of [merge, 'HEAD']) assert.equal(p.inMain('show', `${at}:${f}`), `- NOW (t2): the words of main in ${f}`);
  assert.equal(p.inMain('show', 'HEAD:src/feature.js'), 'export const feature = 1;');
  assert.equal(supervisorMessages(p).length, 0, 'no reintegrate message');
  assert.equal(mergeState(p.root, '3').rounds, 0);
  assert.ok(m.logs.some((l) => / only in the journal \(4 files\): merged without another round$/.test(l)), m.logs.join('\n'));

  const code = laneProject();
  finishPhase(code);
  reportReady(code);
  code.writeMain(files[0], '- NOW (t2): two\n');
  code.writeMain('src/other.js', 'export const other = 2;\n');
  code.commitMain('feat: a small fix, with the journal');
  assert.equal((await mergeReady(mergeCtx(code).ctx, laneOf(code))).outcome, 'reintegrate');

  // the lane changed it too: main's stands all the same (v0.13.3, lib/main-owns.mjs)
  const own = laneProject({ files: { [files[2]]: '- NOW (t1): one\n' } });
  finishPhase(own, { code: { 'src/feature.js': 'export const feature = 1;\n', [files[2]]: '- NOW (lane): mine\n' } });
  reportReady(own);
  own.writeMain(files[2], '- NOW (t2): two\n');
  own.commitMain('docs: the journal');
  assert.equal((await mergeReady(mergeCtx(own).ctx, laneOf(own))).outcome, 'merged');
  assert.equal(own.inMain('show', `HEAD:${files[2]}`), '- NOW (t2): two');
});

// #32: an answer given while a phase waits for its merge is committed on main as turbo's own record («docs(turbo): …
// answer …»); each one cost the closing phase a reintegrate round and a full test run, three used the rounds up
test('HEAD != base only by turbo\'s own records under .planning/turbo (answer commits): merged at once, no round; beside a code file, or in a record the lane changed too, it still reintegrates; the others the lane changed are main\'s', async () => {
  const p = laneProject({ files: { '.planning/turbo/answers/p3.json': '[]\n' } });
  finishPhase(p);
  const rec = reportReady(p) && readLaneStatus(p.root, '3');
  p.writeMain('.planning/turbo/answers/p9.json', '[{"id":"ask-1"}]\n');
  p.commitMain('docs(turbo): assistant\'s answer ask-1 (phase 9)');
  // the closing phase's own card answered meanwhile, and a prep merge beside it (#18)
  p.writeMain('.planning/turbo/answers/p3.json', '[{"id":"ask-2"}]\n');
  p.writeMain('.planning/phases/04-next/04-CONTEXT.md', '# Phase 4 context\n');
  const moved = p.commitMain('docs(turbo): assistant\'s answer ask-2 (phase 3)');
  const m = mergeCtx(p);
  const r = await mergeReady(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'merged', r.reason);
  const merge = mergeOf(p);
  assert.deepEqual([p.inMain('rev-parse', `${merge}^1`), p.inMain('rev-parse', `${merge}^2`)], [moved, rec.head]);
  assert.equal(p.inMain('show', `${merge}:.planning/turbo/answers/p3.json`), '[{"id":"ask-2"}]');
  assert.equal(supervisorMessages(p).length, 0, 'no reintegrate message');
  assert.equal(mergeState(p.root, '3').rounds, 0);
  assert.ok(m.logs.some((l) => /^merge p3: main moved to [0-9a-f]{12} after the lane's base [0-9a-f]{12} only in turbo's own records and other phases' directories \(3 files\): merged without another round$/.test(l)), m.logs.join('\n'));

  const only = laneProject();
  finishPhase(only);
  reportReady(only);
  only.writeMain('.planning/turbo/answers/p9.json', '[{"id":"ask-1"}]\n');
  only.commitMain('docs(turbo): assistant\'s answer ask-1 (phase 9)');
  const mo = mergeCtx(only);
  assert.equal((await mergeReady(mo.ctx, laneOf(only))).outcome, 'merged');
  assert.ok(mo.logs.some((l) => / only in turbo's own records \(1 file\): merged without another round$/.test(l)), mo.logs.join('\n'));

  const code = laneProject();
  finishPhase(code);
  reportReady(code);
  code.writeMain('.planning/turbo/answers/p9.json', '[{"id":"ask-1"}]\n');
  code.writeMain('src/other.js', 'export const other = 2;\n');
  code.commitMain('feat: another phase merged first, with an answer');
  assert.equal((await mergeReady(mergeCtx(code).ctx, laneOf(code))).outcome, 'reintegrate');

  // the one record that is the lane's own, changed on both sides, could conflict: a round as before. The others never do
  // (v0.13.3): main's copy stands
  for (const [record, outcome] of [['.planning/turbo/gates/p3.json', 'reintegrate'], ['.planning/turbo/DECISIONS.md', 'merged'], ['.planning/turbo/answers/p3.json', 'merged']]) {
    const own = laneProject({ files: { [record]: '[]\n' } });
    finishPhase(own, { code: { 'src/feature.js': 'export const feature = 1;\n', [record]: '[{"id":"ask-0"}]\n' } });
    reportReady(own);
    own.writeMain(record, '[{"id":"ask-2"}]\n');
    own.commitMain('docs(turbo): assistant\'s answer ask-2 (phase 3)');
    const r = await mergeReady(mergeCtx(own).ctx, laneOf(own));
    assert.equal(r.outcome, outcome, r.reason);
    assert.equal(own.inMain('show', `HEAD:${record}`), '[{"id":"ask-2"}]');
  }
});

test('more than merge_rounds in a row: a card for the owner instead; the owner\'s wait (a hold) gives a fresh budget', async () => {
  const p = laneProject();
  finishPhase(p);
  const m = mergeCtx(p, { merge_rounds: 1, lang: 'ru' });
  const move = (n) => { p.writeMain(`src/m${n}.js`, `export const m = ${n};\n`); p.commitMain(`feat: m${n}`); };
  reportReady(p);
  move(1);
  assert.equal((await mergeReady(m.ctx, laneOf(p))).outcome, 'reintegrate');
  reportReady(p);
  move(2);
  const r = await mergeReady(m.ctx, laneOf(p));
  // review I2: the card reaches the owner through the question channel; needs-owner would make L1 notify again
  assert.equal(r.outcome, 'wait');
  assert.equal(mergeState(p.root, '3').state, 'needs-owner');
  assert.match(r.reason, /^the main branch moved 1 times in a row before phase 3 could be merged; owner question ask-1$/);
  const q = readQuestions(p.root, '3').find((x) => x.id === 'ask-1');
  assert.equal(q.options.length, 2);
  assert.match(q.question, /^Фазу 3 не удаётся влить/);
  assert.equal(readLaneStatus(p.root, '3').status, 'needs-owner');
  assert.equal(m.notes.length, 0, 'the card reaches the owner through the question channel, not a second notification');
  // the owner chose to wait: the lane sets the hold and integrates again; main moves once more
  setMergeHold(p.slot, '3', { now: new Date('2026-10-13T14:00:00.000Z') });
  assert.deepEqual(mergeHolds(p.root), ['3']);
  reportReady(p);
  move(3);
  const after = await mergeReady(m.ctx, laneOf(p));
  assert.equal(after.outcome, 'reintegrate');
  assert.match(after.reason, /\(round 1 of 1\)$/);
});

test('the main checkout dirty or on another branch: wait, the owner told once per kind of reason, when it lasts; nothing merged', async () => {
  const p = laneProject({ files: { 'src/b.js': 'b\n' } });
  finishPhase(p);
  reportReady(p);
  const m = mergeCtx(p);
  let min = 0;
  m.ctx.deps.now = () => new Date(Date.parse('2026-10-13T13:00:00.000Z') + min * 60000);
  p.writeMain('src/app.js', 'export const app = 5;\n');
  let r = await mergeReady(m.ctx, laneOf(p));
  assert.deepEqual([r.outcome, r.reason], ['wait', 'the main checkout has uncommitted changes: src/app.js']);
  min = 2;
  await mergeReady(m.ctx, laneOf(p));
  assert.deepEqual(m.notes, [], 'a change committed after two minutes is nobody\'s business');
  // v0.13.2: the owner works on: another file is no new reason
  p.writeMain('src/b.js', 'b2\n');
  for (min of [3, 4, 30]) await mergeReady(m.ctx, laneOf(p));
  const why = 'the main checkout has uncommitted changes: src/app.js, src/b.js';
  assert.deepEqual(m.notes, [['mergeWaiting', { phase: '3', why }]]);
  assert.equal(mergeState(p.root, '3').waitNotified, why, 'status names the files as they are now');
  p.inMain('checkout', '--', 'src/app.js', 'src/b.js');
  p.inMain('checkout', '-q', '-b', 'side');
  r = await mergeReady(m.ctx, laneOf(p));
  assert.deepEqual([r.outcome, r.reason], ['wait', 'the main checkout is on side, not on main']);
  min = 40;
  await mergeReady(m.ctx, laneOf(p));
  assert.equal(m.notes.length, 2);
  p.inMain('checkout', '-q', 'main');
  assert.equal(p.inMain('rev-list', '--merges', '--count', 'HEAD'), '0');
  assert.equal((await mergeReady(m.ctx, laneOf(p))).outcome, 'merged');
});

test('an uncommitted owner answer neither blocks the merge nor costs a round; it is committed after the merge (Review Focus 1)', async () => {
  const p = laneProject({ files: { '.planning/turbo/answers/p9.json': '[]\n' } });
  finishPhase(p);
  reportReady(p);
  p.writeMain('.planning/turbo/answers/p9.json', '[{"id":"9-01-t1"}]\n');
  const m = mergeCtx(p);
  const r = await mergeReady(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'merged', r.reason);
  assert.equal(p.inMain('status', '--porcelain', '--untracked-files=no'), '');
  assert.equal(p.inMain('show', 'HEAD:.planning/turbo/answers/p9.json'), '[{"id":"9-01-t1"}]');
  assert.equal(supervisorMessages(p).length, 0);
});

test('a lane tip that moved after ready is never merged (Review Focus 4)', async () => {
  const p = laneProject();
  finishPhase(p);
  reportReady(p);
  p.writeSlot('src/late.js', 'export const late = 1;\n');
  p.commitSlot('feat: after ready');
  const m = mergeCtx(p);
  const r = await mergeReady(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'wait');
  assert.match(r.reason, /^the lane's branch turbo\/p3 is at [0-9a-f]{12}, not at the [0-9a-f]{12} it reported ready; waiting for its next ready$/);
  assert.equal(p.inMain('rev-list', '--merges', '--count', 'HEAD'), '0');
});

test('a held merge lock or no ready record: wait, nothing changes', async () => {
  const p = laneProject();
  finishPhase(p);
  const m = mergeCtx(p);
  let r = await mergeReady(m.ctx, laneOf(p));
  assert.deepEqual([r.outcome, r.reason], ['wait', 'phase 3 has no ready record for turbo/p3']);
  reportReady(p);
  fs.mkdirSync(path.dirname(mergeLockFile(p.root)), { recursive: true });
  fs.writeFileSync(mergeLockFile(p.root), 'other-process');
  r = await mergeReady(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'wait');
  assert.match(r.reason, /^main is busy: another turbo-run holds the merge lock/);
  fs.rmSync(mergeLockFile(p.root));
  assert.equal(mergeState(p.root, '3'), null);
});

const VERIFICATION = `${PHASE_DIR}/03-VERIFICATION.md`;
const readMain = (p, rel) => fs.readFileSync(path.join(p.root, ...rel.split('/')), 'utf8');

test('verificationFingerprint reads a block or a flow list, quoted or not, LF or CRLF; restampDigest rewrites exactly one line', () => {
  const block = '---\nstatus: passed\ncovered_files:\n  - src/a.js\n  - ".planning/phases/03-demo/03-01-SUMMARY.md"\ncovered_digest: "v3:sha256:old"\n---\n# body\ncovered_digest: not frontmatter\n';
  assert.deepEqual(verificationFingerprint(block), { files: ['src/a.js', '.planning/phases/03-demo/03-01-SUMMARY.md'], digest: 'v3:sha256:old' });
  assert.deepEqual(verificationFingerprint(block.replace(/\n/g, '\r\n')), { files: ['src/a.js', '.planning/phases/03-demo/03-01-SUMMARY.md'], digest: 'v3:sha256:old' });
  assert.deepEqual(verificationFingerprint("---\ncovered_files: [src/a.js, 'src/b.js']\ncovered_digest: v3:sha256:x\n---\n"), { files: ['src/a.js', 'src/b.js'], digest: 'v3:sha256:x' });
  assert.equal(verificationFingerprint('---\nstatus: passed\n---\n'), null, 'a legacy report without a fingerprint');
  assert.equal(verificationFingerprint('# no frontmatter\n'), null);
  assert.equal(restampDigest(block, 'v3:sha256:new'), block.replace('"v3:sha256:old"', '"v3:sha256:new"'));
  const crlf = block.replace(/\n/g, '\r\n');
  assert.equal(restampDigest(crlf, 'v3:sha256:new'), crlf.replace('"v3:sha256:old"', '"v3:sha256:new"'));
  assert.equal(restampDigest('---\ncovered_digest: a\ncovered_digest: b\n---\n', 'v3:sha256:n'), null);
  assert.equal(restampDigest('---\nstatus: passed\n---\n', 'v3:sha256:n'), null);
});

test('quietCommits answers state-sync\'s commit itself and passes every other call on', () => {
  const seen = [];
  const gsd = quietCommits((args) => { seen.push(args[0]); return { ok: true }; });
  assert.deepEqual(gsd(['commit', 'docs: x', '--files', '.planning/STATE.md']), { committed: false, skipped: true, reason: 'the turbo merge commits it' });
  assert.deepEqual(gsd(['state', 'patch', '{}']), { ok: true });
  assert.deepEqual(seen, ['state']);
});

test('after the merge: phase.complete in main and one commit with ROADMAP and STATE; nothing re-stamped when the bytes agree', async () => {
  const p = laneProject();
  finishPhase(p);
  reportReady(p);
  const m = mergeCtx(p);
  const before = fs.readFileSync(path.join(p.slot, ...VERIFICATION.split('/')), 'utf8');
  const r = await mergeReady(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'merged', r.reason);
  assert.equal(p.inMain('log', '-1', '--format=%s'), 'docs(phase-3): complete phase (turbo merge)');
  assert.equal(p.inMain('rev-parse', 'HEAD^'), mergeOf(p), 'one commit after the merge');
  assert.deepEqual(p.inMain('show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean).sort(), ['.planning/ROADMAP.md', '.planning/STATE.md']);
  assert.match(readMain(p, '.planning/ROADMAP.md'), /- \[x\] Phase 3 complete/);
  assert.equal(readMain(p, VERIFICATION), before);
  assert.deepEqual(m.calls.filter((c) => !c.startsWith('query verification.fingerprint')), ['query phase.complete 3']);
  assert.equal(p.inMain('status', '--porcelain', '--untracked-files=no'), '');
  const st = mergeState(p.root, '3');
  assert.deepEqual([st.completed, st.completeSha, st.finalSha, st.pushRequestId], [true, r.sha, r.sha, null]);
});

// GSD 1.22 (#6293) ticks a row whose Status carries a note and drops the note: the merge puts it back and says so
test('after the merge: a requirement row with a note in its Status stays as written; the bare one is ticked; the log names the row', async () => {
  const NOTE = 'Pending (waits for a live check)';
  const req = (one, two, box1, box2) => `# Requirements\n\n- [${box1}] **REQ-1**: one\n- [${box2}] **REQ-2**: two\n\n| Requirement | Phase | Status |\n|---|---|---|\n| REQ-1 | Phase 3 | ${one} |\n| REQ-2 | Phase 3 | ${two} |\n`;
  const p = laneProject({ files: { '.planning/REQUIREMENTS.md': req(NOTE, 'Pending', ' ', ' ') } });
  finishPhase(p);
  reportReady(p);
  const base = fakeGsd();
  const gsd = (args, o) => {
    const out = base(args, o);
    if (args[1] === 'phase.complete') fs.writeFileSync(path.join(o.cwd, '.planning', 'REQUIREMENTS.md'), req('Complete', 'Complete', 'x', 'x'));
    return out;
  };
  const m = mergeCtx(p, { gsd });
  const r = await mergeReady(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'merged', r.reason);
  assert.equal(p.inMain('show', 'HEAD:.planning/REQUIREMENTS.md'), req(NOTE, 'Complete', ' ', 'x').trimEnd());
  assert.equal(p.inMain('status', '--porcelain', '--untracked-files=no'), '');
  assert.ok(m.logs.includes(`merge p3: 1 requirement row(s) kept as written (GSD would mark them Complete and drop the note): REQ-1 «${NOTE}»`), m.logs.join('\n'));
  assert.deepEqual(mergeState(p.root, '3').keptRequirements, [{ id: 'REQ-1', status: NOTE }]);
});

test('S3: core.autocrlf=true in main, LF in the slot: equal blobs, the digest re-stamped over main\'s bytes, phase.complete passes, one commit (Review Focus 3)', async () => {
  const p = laneProject();
  finishPhase(p);
  p.inMain('config', 'core.autocrlf', 'true');
  reportReady(p);
  const m = mergeCtx(p);
  const r = await mergeReady(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'merged', r.reason);
  assert.match(readMain(p, 'src/feature.js'), /\r\n$/, 'the main checkout wrote CRLF');
  const fp = verificationFingerprint(readMain(p, VERIFICATION));
  assert.equal(fp.digest, fakeDigest(p.root, fp.files, path.join(p.root, ...PHASE_DIR.split('/'))));
  assert.deepEqual(p.inMain('show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean).sort(), ['.planning/ROADMAP.md', '.planning/STATE.md', VERIFICATION]);
  assert.equal(p.inMain('status', '--porcelain', '--untracked-files=no'), '');
});

test('phase.complete fails: the merge stays, a re-stamp is committed alone, the phase waits for the owner with GSD\'s error', async () => {
  const p = laneProject();
  finishPhase(p);
  p.inMain('config', 'core.autocrlf', 'true');
  reportReady(p);
  const calls = [];
  const m = mergeCtx(p, { gsd: fakeGsd({ calls, fail: { 'query phase.complete': 'Error: Phase 3 cannot be completed: 1 plan(s) have no completion record' } }) });
  const r = await mergeReady(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'needs-owner');
  assert.equal(r.reason, 'phase.complete failed after the merge of phase 3: gsd-tools query phase.complete failed: Error: Phase 3 cannot be completed: 1 plan(s) have no completion record; the merge stays');
  assert.equal(p.inMain('rev-list', '--merges', '--count', 'HEAD'), '1');
  assert.equal(p.inMain('log', '-1', '--format=%s'), 'docs(phase-3): re-stamp verification after the merge (turbo merge)');
  assert.equal(p.inMain('status', '--porcelain', '--untracked-files=no'), '');
  // L1's mergeStep notifies the owner of a needs-owner outcome; L2 sends nothing itself, and (review I1) keeps the ready
  // record, so L1's lane status does not tell the owner a second time; the next call waits
  assert.deepEqual([readLaneStatus(p.root, '3').status, m.notes.length], ['ready', 0]);
  assert.equal((await mergeReady(m.ctx, laneOf(p))).outcome, 'wait');
  assert.equal(mergeState(p.root, '3').completed, undefined);
});

test('a restart after the merge: no second merge commit; a covered file changed in main meanwhile goes to the owner (Review Focus 2)', async () => {
  const crashAfterMerge = (p) => {
    const rec = readLaneStatus(p.root, '3');
    p.inMain('fetch', '-q', p.slot, 'refs/heads/turbo/p3');
    p.inMain('merge', '--no-ff', '-q', '-m', 'Merge phase 3 (turbo lane 1)', rec.head);
    writeJsonAtomic(mergeFile(p.root, '3'), { v: 1, phase: '3', state: 'merging', readyAt: rec.at, laneHead: rec.head, base: rec.base, slot: 1, branch: 'turbo/p3', mergeSha: p.inMain('rev-parse', 'HEAD'), rounds: 0 });
  };
  const clean = laneProject();
  finishPhase(clean);
  reportReady(clean);
  crashAfterMerge(clean);
  const r = await mergeReady(mergeCtx(clean).ctx, laneOf(clean));
  assert.equal(r.outcome, 'merged', r.reason);
  assert.equal(clean.inMain('rev-list', '--merges', '--count', 'HEAD'), '1');
  assert.equal(clean.inMain('log', '-1', '--format=%s'), 'docs(phase-3): complete phase (turbo merge)');

  const p = laneProject();
  finishPhase(p);
  reportReady(p);
  crashAfterMerge(p);
  p.writeMain('src/feature.js', 'export const feature = 2;\n');
  p.commitMain('fix: by hand in main');
  const m = mergeCtx(p);
  const owner = await mergeReady(m.ctx, laneOf(p));
  assert.equal(owner.outcome, 'needs-owner');
  assert.equal(owner.reason, 'the merged tree differs from what phase 3\'s verification covered: src/feature.js; the merge stays');
  assert.equal(p.inMain('rev-list', '--merges', '--count', 'HEAD'), '1');
  assert.ok(!m.calls.includes('query phase.complete 3'));
});

test('push on: the supervisor files the push request for main at the head after the complete commit', async () => {
  process.env.CLAUDE_CONFIG_DIR = tmpDir('home');
  const p = laneProject();
  finishPhase(p);
  reportReady(p);
  const m = mergeCtx(p, { push: { mode: 'after-phase', ci: 'none' } });
  const r = await mergeReady(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'merged', r.reason);
  const req = readJson(requestFile(p.root, '3'), null);
  assert.deepEqual([req.branch, req.head, req.phase], ['main', r.sha, '3']);
  assert.equal(mergeState(p.root, '3').pushRequestId, req.id);
});

// review I3: a crash after phase.complete wrote its files and before the commit; or phase.complete failing half-way
test('a restart finds the supervisor\'s own uncommitted planning edits: they are redone, not a dirty main; a half-written phase.complete is undone', async () => {
  const p = laneProject();
  finishPhase(p);
  reportReady(p);
  const rec = readLaneStatus(p.root, '3');
  p.inMain('fetch', '-q', p.slot, 'refs/heads/turbo/p3');
  p.inMain('merge', '--no-ff', '-q', '-m', 'Merge phase 3 (turbo lane 1)', rec.head);
  writeJsonAtomic(mergeFile(p.root, '3'), { v: 1, phase: '3', state: 'merging', readyAt: rec.at, laneHead: rec.head, base: rec.base, slot: 1, branch: 'turbo/p3', mergeSha: p.inMain('rev-parse', 'HEAD'), rounds: 0 });
  p.writeMain('.planning/ROADMAP.md', '# Roadmap\n- [x] Phase 3 complete\n');
  p.writeMain('.planning/STATE.md', '# State\n\nStatus: Phase 3 complete\n');
  const m = mergeCtx(p);
  const r = await mergeReady(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'merged', r.reason);
  assert.equal(p.inMain('log', '-1', '--format=%s'), 'docs(phase-3): complete phase (turbo merge)');
  assert.equal((readMain(p, '.planning/ROADMAP.md').match(/Phase 3 complete/g) || []).length, 1);
  assert.equal(p.inMain('status', '--porcelain', '--untracked-files=no'), '');

  const q = laneProject();
  finishPhase(q);
  reportReady(q);
  const half = fakeGsd();
  const gsd = (args, o) => {
    if (args[1] === 'phase.complete') {
      fs.writeFileSync(path.join(o.cwd, '.planning', 'STATE.md'), 'half written\n');
      throw new Error('gsd-tools query phase.complete failed: Error: disk full');
    }
    return half(args, o);
  };
  const out = await mergeReady(mergeCtx(q, { gsd }).ctx, laneOf(q));
  assert.equal(out.outcome, 'needs-owner');
  assert.equal(q.inMain('status', '--porcelain', '--untracked-files=no'), '', 'the main checkout stays clean for the other lanes');
});

// #45: GSD's state pruning (and turbo's own state-sync) writes .planning/STATE-ARCHIVE.md, new the first time
test('#45: STATE-ARCHIVE.md written for the first time by the close step is in the complete commit, so nothing of it is left untracked in main', async () => {
  const ARCHIVE = '.planning/STATE-ARCHIVE.md';
  const pruning = () => {
    const base = fakeGsd();
    return (args, o) => {
      const out = base(args, o);
      if (args[1] === 'phase.complete') fs.appendFileSync(path.join(o.cwd, '.planning', 'STATE-ARCHIVE.md'), '- one pruned row\n');
      return out;
    };
  };
  const p = laneProject();
  finishPhase(p);
  reportReady(p);
  const r = await mergeReady(mergeCtx(p, { gsd: pruning() }).ctx, laneOf(p));
  assert.equal(r.outcome, 'merged', r.reason);
  assert.equal(p.inMain('log', '-1', '--format=%s'), 'docs(phase-3): complete phase (turbo merge)');
  assert.equal(p.inMain('show', `HEAD:${ARCHIVE}`), '- one pruned row');
  assert.equal(p.inMain('status', '--porcelain', '--', ARCHIVE), '');
  // one a version before this fix left untracked is taken in with the rows the close adds to it
  const old = laneProject();
  finishPhase(old);
  reportReady(old);
  fs.writeFileSync(path.join(old.root, ...ARCHIVE.split('/')), '- an earlier row\n');
  const again = await mergeReady(mergeCtx(old, { gsd: pruning() }).ctx, laneOf(old));
  assert.equal(again.outcome, 'merged', again.reason);
  assert.equal(old.inMain('show', `HEAD:${ARCHIVE}`), '- an earlier row\n- one pruned row');
  assert.equal(old.inMain('status', '--porcelain', '--', ARCHIVE), '');
});

test('#45: a phase.complete that fails after writing STATE-ARCHIVE.md leaves no half of it: a new file is removed, a tracked one goes back, neither is committed', async () => {
  const ARCHIVE = '.planning/STATE-ARCHIVE.md';
  for (const tracked of [false, true]) {
    const p = laneProject(tracked ? { files: { [ARCHIVE]: '- an earlier row\n' } } : {});
    finishPhase(p);
    reportReady(p);
    const half = fakeGsd();
    const gsd = (args, o) => {
      if (args[1] === 'phase.complete') {
        fs.appendFileSync(path.join(o.cwd, '.planning', 'STATE-ARCHIVE.md'), '- half a row\n');
        throw new Error('gsd-tools query phase.complete failed: Error: disk full');
      }
      return half(args, o);
    };
    const out = await mergeReady(mergeCtx(p, { gsd }).ctx, laneOf(p));
    assert.equal(out.outcome, 'needs-owner', `tracked ${tracked}`);
    assert.equal(p.inMain('status', '--porcelain', '--', ARCHIVE), '', `tracked ${tracked}`);
    const file = path.join(p.root, ...ARCHIVE.split('/'));
    assert.equal(fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : null, tracked ? '- an earlier row\n' : null, `tracked ${tracked}`);
  }
});

// review I4: the D9 path after the supervisor's own re-stamp was committed (S3) is not a verification mismatch
test('a restart after the complete commit with a re-stamped report: no mismatch, no second phase.complete', async () => {
  const p = laneProject();
  finishPhase(p);
  p.inMain('config', 'core.autocrlf', 'true');
  reportReady(p);
  const m = mergeCtx(p);
  const first = await mergeReady(m.ctx, laneOf(p));
  assert.equal(first.outcome, 'merged', first.reason);
  // the crash came between the complete commit and the merge record's last save
  const st = mergeState(p.root, '3');
  writeJsonAtomic(mergeFile(p.root, '3'), { ...st, state: 'merging', completed: undefined, completeSha: undefined });
  const again = await mergeReady(m.ctx, laneOf(p));
  assert.equal(again.outcome, 'merged', again.reason);
  assert.equal(again.sha, first.sha);
  assert.equal(m.calls.filter((c) => c === 'query phase.complete 3').length, 1);
});

// review M10: an owner answer that lands while the phase completes is not folded into the complete commit
test('the complete commit holds only the phase\'s planning files, never owner answers', async () => {
  const p = laneProject({ files: { '.planning/turbo/answers/p9.json': '[]\n' } });
  finishPhase(p);
  reportReady(p);
  const base = fakeGsd();
  const gsd = (args, o) => {
    if (args[1] === 'phase.complete') fs.writeFileSync(path.join(o.cwd, '.planning', 'turbo', 'answers', 'p9.json'), '[{"id":"late"}]\n');
    return base(args, o);
  };
  const r = await mergeReady(mergeCtx(p, { gsd }).ctx, laneOf(p));
  assert.equal(r.outcome, 'merged', r.reason);
  assert.ok(!p.inMain('show', '--name-only', '--format=', 'HEAD').includes('answers'));
});

// smoke F6: GSD 1.16 publishes .planning/state.json (never committed, never ignored by GSD) after every phase.* and state.*
// step that wrote planning files (state-contract.cjs publishStateContract), so the supervisor's phase.complete and
// state-sync in the main checkout left an untracked one behind
const publishing = (base) => (args, o) => {
  const out = base(args, o);
  if (args[1] === 'phase.complete') {
    fs.writeFileSync(path.join(o.cwd, '.planning', 'state.json'), `{"completed":"${args[2]}"}\n`);
  }
  return out;
};

test('the GSD state.json the supervisor\'s phase.complete publishes in the main checkout goes again when main had none; the owner\'s own and a tracked one stay', async () => {
  const p = laneProject();
  finishPhase(p);
  reportReady(p);
  const r = await mergeReady(mergeCtx(p, { gsd: publishing(fakeGsd()) }).ctx, laneOf(p));
  assert.equal(r.outcome, 'merged', r.reason);
  assert.equal(fs.existsSync(path.join(p.root, '.planning', 'state.json')), false);
  assert.equal(p.inMain('status', '--porcelain', '--untracked-files=all', '--', '.planning'), '', 'no untracked leftover in main');

  // the owner's GSD keeps one in the main checkout: GSD updates it and it stays, untracked
  const q = laneProject();
  finishPhase(q);
  reportReady(q);
  q.writeMain('.planning/state.json', '{"owner":true}\n');
  assert.equal((await mergeReady(mergeCtx(q, { gsd: publishing(fakeGsd()) }).ctx, laneOf(q))).outcome, 'merged');
  assert.equal(readMain(q, '.planning/state.json'), '{"completed":"3"}\n');

  // a project that tracks it: the complete commit takes GSD's update, as with ROADMAP and STATE
  const t = laneProject({ files: { '.planning/state.json': '{}\n' } });
  finishPhase(t);
  reportReady(t);
  assert.equal((await mergeReady(mergeCtx(t, { gsd: publishing(fakeGsd()) }).ctx, laneOf(t))).outcome, 'merged');
  assert.equal(t.inMain('show', 'HEAD:.planning/state.json'), '{"completed":"3"}');
  assert.equal(t.inMain('status', '--porcelain'), '');
});

test('a restart after a crash that left the published state.json: main\'s record from the first try decides, so it still goes', async () => {
  const p = laneProject();
  finishPhase(p);
  reportReady(p);
  const rec = readLaneStatus(p.root, '3');
  // the first try recorded that main had no state.json, merged, and crashed right after phase.complete published one
  p.inMain('fetch', '-q', p.slot, 'refs/heads/turbo/p3');
  p.inMain('merge', '--no-ff', '-q', '-m', 'Merge phase 3 (turbo lane 1)', rec.head);
  writeJsonAtomic(mergeFile(p.root, '3'), { v: 1, phase: '3', state: 'merging', readyAt: rec.at, laneHead: rec.head, base: rec.base, slot: 1, branch: 'turbo/p3', mergeSha: p.inMain('rev-parse', 'HEAD'), rounds: 0, gsdStateBefore: false });
  p.writeMain('.planning/state.json', '{"crashed":true}\n');
  const r = await mergeReady(mergeCtx(p, { gsd: publishing(fakeGsd()) }).ctx, laneOf(p));
  assert.equal(r.outcome, 'merged', r.reason);
  assert.equal(fs.existsSync(path.join(p.root, '.planning', 'state.json')), false);
});

test('review: the published state.json goes on every way out of the complete stage (a failure for the owner too), and also when the project ignores it', async () => {
  const p = laneProject();
  finishPhase(p);
  reportReady(p);
  const base = publishing(fakeGsd());
  const failing = (args, o) => {
    const out = base(args, o);
    if (args[1] === 'phase.complete') throw new Error('gsd-tools query phase.complete failed: Error: disk full');
    return out;
  };
  const r = await mergeReady(mergeCtx(p, { gsd: failing }).ctx, laneOf(p));
  assert.equal(r.outcome, 'needs-owner');
  assert.equal(fs.existsSync(path.join(p.root, '.planning', 'state.json')), false);

  const q = laneProject({ files: { '.planning/.gitignore': 'state.json\n' } });
  finishPhase(q);
  reportReady(q);
  assert.equal((await mergeReady(mergeCtx(q, { gsd: publishing(fakeGsd()) }).ctx, laneOf(q))).outcome, 'merged');
  assert.equal(fs.existsSync(path.join(q.root, '.planning', 'state.json')), false, 'ignored, but main had none before');
});

test('review: a removal that failed leaves a mark and is logged (POSIX); the next merge counts that state.json as turbo\'s, removes it and clears the mark', async (t) => {
  const p = laneProject();
  finishPhase(p);
  reportReady(p);
  const file = path.join(p.root, '.planning', 'state.json');
  const mark = path.join(p.root, '.planning', 'turbo', 'run', 'gsd-state-left');
  // a read-only file on Windows, a read-only folder elsewhere: the removal fails (unless this runs as root)
  const lock = process.platform === 'win32' ? file : path.dirname(file);
  const base = publishing(fakeGsd());
  const locking = (args, o) => {
    const out = base(args, o);
    if (args[1] === 'phase.complete') fs.chmodSync(lock, process.platform === 'win32' ? 0o444 : 0o555);
    return out;
  };
  const m = mergeCtx(p, { gsd: locking });
  try {
    assert.equal((await mergeReady(m.ctx, laneOf(p))).outcome, 'merged');
  } finally {
    if (fs.existsSync(lock)) fs.chmodSync(lock, process.platform === 'win32' ? 0o666 : 0o755);
  }
  if (fs.existsSync(file)) {
    assert.ok(fs.existsSync(mark), 'the failed removal is marked');
    assert.ok(m.logs.some((l) => l.startsWith('merge p3: .planning/state.json not removed: ')), m.logs.join('\n'));
  } else t.diagnostic('the removal did not fail here: Node removes a read-only file on Windows, and root may remove anything');

  // the next merge: main seems to have a state.json of its own, but the mark says it is the one turbo left
  const q = laneProject();
  finishPhase(q);
  reportReady(q);
  q.writeMain('.planning/state.json', '{"left":true}\n');
  fs.mkdirSync(path.dirname(path.join(q.root, '.planning', 'turbo', 'run', 'gsd-state-left')), { recursive: true });
  fs.writeFileSync(path.join(q.root, '.planning', 'turbo', 'run', 'gsd-state-left'), 'earlier\n');
  assert.equal((await mergeReady(mergeCtx(q, { gsd: publishing(fakeGsd()) }).ctx, laneOf(q))).outcome, 'merged');
  assert.equal(fs.existsSync(path.join(q.root, '.planning', 'state.json')), false);
  assert.equal(fs.existsSync(path.join(q.root, '.planning', 'turbo', 'run', 'gsd-state-left')), false, 'the mark goes with it');
});

// v0.13.2 (the hunt of 2026-12-24): the leading session commits in the main folder often, and an editor's git status
// writes the index: a lock held for a moment read as «Unable to write index», a stop for the owner and a session more
test('a git lock held in the main checkout: the merge waits for the next check, never for the owner; one that stays is told once, with its file', async () => {
  const p = laneProject();
  finishPhase(p);
  reportReady(p);
  const lock = path.join(p.root, '.git', 'index.lock');
  fs.writeFileSync(lock, '');
  const at = (min) => ({ now: new Date(Date.parse('2026-10-13T13:00:00.000Z') + min * 60000).toISOString() });
  let m = mergeCtx(p, at(0));
  let r = await mergeReady(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'wait', r.reason);
  assert.match(r.reason, /index\.lock/);
  assert.notEqual(mergeState(p.root, '3').state, 'needs-owner');
  assert.deepEqual(m.notes, [], 'a lock of a moment is nobody\'s business');
  m = mergeCtx(p, at(1));
  await mergeReady(m.ctx, laneOf(p));
  assert.deepEqual(m.notes, []);
  for (const min of [4, 5]) {
    m = mergeCtx(p, at(min));
    r = await mergeReady(m.ctx, laneOf(p));
    assert.deepEqual(m.notes.map(([k]) => k), min === 4 ? ['mergeWaiting'] : [], `at ${min} min`);
  }
  assert.equal(p.inMain('rev-list', '--merges', '--count', 'HEAD'), '0');
  fs.rmSync(lock);
  assert.equal((await mergeReady(mergeCtx(p, at(6)).ctx, laneOf(p))).outcome, 'merged');
});

// (an old git leaves MERGE_HEAD there, which its merge --abort cannot take back under that lock; with a file of the main branch's own left
// out of the merge it is no commit the record knows, and every later check waited for a merge nobody had begun)
test('the same with an old git, which names no lock: the wait names it, and no merge stands in the main checkout', async () => {
  for (const stash of [false, true]) {
    const p = laneProject();
    finishPhase(p, { code: { 'src/feature.js': 'export const feature = 1;\n', '.planning/turbo/answers/p1.md': 'not the lane\'s\n' } });
    reportReady(p);
    const lock = path.join(p.root, '.git', 'index.lock');
    fs.writeFileSync(lock, '');
    const m = mergeCtx(p);
    m.ctx.deps.gitAt = oldGit(p.git, { stash });
    const r = await mergeReady(m.ctx, laneOf(p));
    assert.deepEqual([r.outcome, /\.git\/index\.lock/.test(r.reason)], ['wait', true], r.reason);
    assert.equal(fs.existsSync(path.join(p.root, '.git', 'MERGE_HEAD')), false);
    fs.rmSync(lock);
    const done = await mergeReady(m.ctx, laneOf(p));
    assert.equal(done.outcome, 'merged', done.reason);
    assert.equal(readMain(p, 'src/feature.js'), 'export const feature = 1;\n');
  }
});

test('a merge git refuses names what is in the way: the untracked files, at most five, or the files in conflict', async () => {
  const p = laneProject();
  const code = Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f'].map((n) => [`src/new-${n}.js`, `export const ${n} = 1;\n`]));
  finishPhase(p, { code });
  reportReady(p);
  for (const f of Object.keys(code)) p.writeMain(f, 'mine\n');
  const r = await mergeReady(mergeCtx(p).ctx, laneOf(p));
  assert.equal(r.outcome, 'needs-owner');
  assert.match(r.reason, /^merging phase 3 into main failed: .*src\/new-a\.js, src\/new-b\.js, src\/new-c\.js, src\/new-d\.js, src\/new-e\.js and 1 more.*; nothing was merged$/);
  assert.equal(p.inMain('status', '--porcelain', '--untracked-files=no'), '');
});

// v0.13.2 (the hunt of 2026-12-24): the supervisor ended between the merge and its last record; the user added a phase to
// ROADMAP.md before the next start, and every check put the file back to HEAD
const ADDED = '\n### Phase 9: added by the user\n';
const cutShort = (p, fields = {}) => {
  const rec = readLaneStatus(p.root, '3');
  p.inMain('fetch', '-q', p.slot, 'refs/heads/turbo/p3');
  p.inMain('merge', '--no-ff', '-q', '-m', 'Merge phase 3 (turbo lane 1)', rec.head);
  writeJsonAtomic(mergeFile(p.root, '3'), { v: 1, phase: '3', state: 'merging', readyAt: rec.at, laneHead: rec.head, base: rec.base, slot: 1, branch: 'turbo/p3', mergeSha: p.inMain('rev-parse', 'HEAD'), rounds: 0, ...fields });
};
const roadmap = (p) => path.join(p.root, '.planning', 'ROADMAP.md');

test('a stop in the middle of a merge: the user\'s uncommitted edit of ROADMAP.md stays, the merge waits for it and then goes on', async () => {
  // no write of the supervisor's had begun; or it had, and the file was written long after one step of it takes
  for (const writing of [null, new Date(Date.now() - 20 * 60000).toISOString()]) {
    const p = laneProject();
    finishPhase(p);
    reportReady(p);
    cutShort(p, { writing });
    fs.appendFileSync(roadmap(p), ADDED);
    const m = mergeCtx(p);
    for (let i = 0; i < 2; i++) {
      const r = await mergeReady(m.ctx, laneOf(p));
      assert.deepEqual([r.outcome, r.reason], ['wait', 'the main checkout has uncommitted changes: .planning/ROADMAP.md']);
      assert.ok(fs.readFileSync(roadmap(p), 'utf8').endsWith(ADDED), `check ${i + 1}, writing ${writing}`);
    }
    p.commitMain('docs: phase 9');
    assert.equal((await mergeReady(m.ctx, laneOf(p))).outcome, 'merged');
    assert.match(readMain(p, '.planning/ROADMAP.md'), /Phase 9[\s\S]*Phase 3 complete/);
  }
});

test('a stop while the supervisor itself wrote the planning files: they go back to HEAD once, and what they held is kept in git', async () => {
  const p = laneProject();
  finishPhase(p);
  reportReady(p);
  // the record as a process killed inside phase.complete left it
  let left = null;
  const base = fakeGsd();
  const gsd = (args, o) => {
    if (args[1] !== 'phase.complete') return base(args, o);
    left = fs.readFileSync(mergeFile(p.root, '3'));
    throw new Error('killed');
  };
  await mergeReady(mergeCtx(p, { gsd }).ctx, laneOf(p));
  fs.writeFileSync(mergeFile(p.root, '3'), left);
  assert.equal(typeof mergeState(p.root, '3').writing, 'string');
  p.writeMain('.planning/STATE.md', '# State\n\nhalf written\n');
  fs.appendFileSync(roadmap(p), ADDED);
  p.writeMain('src/app.js', 'export const app = 2; // the user works here\n');
  const m = mergeCtx(p);
  assert.equal((await mergeReady(m.ctx, laneOf(p))).outcome, 'wait', 'src/app.js is the user\'s');
  assert.doesNotMatch(readMain(p, '.planning/STATE.md'), /half written/);
  const line = m.logs.find((l) => /put back to HEAD/.test(l));
  const ref = /git show (refs\/turbo\/kept\/main-[0-9TZ]+):/.exec(line ?? '')?.[1];
  assert.ok(ref, m.logs.join('\n'));
  assert.match(p.inMain('show', `${ref}:.planning/ROADMAP.md`), /Phase 9: added by the user/);
  // from now on every change there is the user's
  fs.appendFileSync(roadmap(p), ADDED);
  await mergeReady(m.ctx, laneOf(p));
  assert.ok(fs.readFileSync(roadmap(p), 'utf8').endsWith(ADDED));
  p.commitMain('docs: phase 9');
  assert.equal((await mergeReady(m.ctx, laneOf(p))).outcome, 'merged');
});

test('a git lock held at the complete commit: the next check redoes the end of the merge, nobody is asked', async () => {
  const p = laneProject();
  finishPhase(p);
  reportReady(p);
  const lock = path.join(p.root, '.git', 'index.lock');
  const base = fakeGsd();
  let hold = true;
  const gsd = (args, o) => {
    const out = base(args, o);
    if (args[1] === 'phase.complete' && hold) fs.writeFileSync(lock, '');
    return out;
  };
  const m = mergeCtx(p, { gsd });
  const r = await mergeReady(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'wait', r.reason);
  hold = false;
  fs.rmSync(lock);
  assert.equal((await mergeReady(m.ctx, laneOf(p))).outcome, 'merged');
  assert.equal(p.inMain('rev-list', '--merges', '--count', 'HEAD'), '1');
  assert.equal((readMain(p, '.planning/ROADMAP.md').match(/Phase 3 complete/g) || []).length, 1);
  assert.equal(p.inMain('status', '--porcelain', '--untracked-files=no'), '');
});

// v0.13.2 (the hunt of 2026-12-24)
test('GSD\'s state.json in git, rewritten in main by a GSD step nobody committed, holds up no merge; a change of it that is staged does', async () => {
  const STATE = '.planning/state.json';
  const p = laneProject({ files: { [STATE]: '{"v":1}\n', 'src/план.js': '1\n' } });
  finishPhase(p);
  reportReady(p);
  p.writeMain(STATE, '{"v":2}\n');
  p.inMain('add', STATE);
  const m = mergeCtx(p);
  assert.equal((await mergeReady(m.ctx, laneOf(p))).reason, `the main checkout has uncommitted changes: ${STATE}`);
  p.inMain('reset', '-q');
  p.writeMain('src/план.js', '2\n');
  assert.equal((await mergeReady(m.ctx, laneOf(p))).reason, 'the main checkout has uncommitted changes: src/план.js', 'the owner\'s file, by its name');
  p.inMain('checkout', '--', 'src/план.js');
  const r = await mergeReady(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'merged', r.reason);
  assert.equal(p.inMain('status', '--porcelain', '--untracked-files=no'), '');
});

test('what somebody stages in main while the merge completes the phase stays theirs: not in the complete commit, still staged', async () => {
  const p = laneProject();
  finishPhase(p);
  reportReady(p);
  const base = fakeGsd();
  const gsd = (args, o) => {
    const out = base(args, o);
    if (args[1] === 'phase.complete') {
      p.writeMain('src/theirs.js', 'export const theirs = 1;\n');
      p.inMain('add', 'src/theirs.js');
    }
    return out;
  };
  const r = await mergeReady(mergeCtx(p, { gsd }).ctx, laneOf(p));
  assert.equal(r.outcome, 'merged', r.reason);
  assert.deepEqual(p.inMain('show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean).sort(), ['.planning/ROADMAP.md', '.planning/STATE.md']);
  assert.equal(p.inMain('diff', '--cached', '--name-only'), 'src/theirs.js');
});
