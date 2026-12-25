import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PHASE_DIR, fakeDigest, finishPhase, laneOf, laneProject, mergeCtx, reportReady } from './helpers/lane-merge.mjs';
import { ISOLATED } from './helpers/slots.mjs';
import { integrateFile, integrateMain } from '../lib/integrate.mjs';
import { mergeFile, mergeReady, mergeState } from '../lib/merge.mjs';
import { runPhaseCommand } from '../lib/cli-phase.mjs';
import { readJson, writeJsonAtomic } from '../lib/fsx.mjs';
import { phaseNotes, readInbox } from '../lib/inbox.mjs';

// v0.13.3 (lib/main-owns.mjs): the owner's answers and turbo's settings reach the main branch from the main checkout
// alone. A phase's branch that changed them is merged with the main branch's copy of them, and that is said.
const CONFIG = '.planning/turbo/config.json';
const ANSWERS = '.planning/turbo/answers';
const answer = (label, by = 'session') => `${JSON.stringify([{ id: '05-01-t2', option: 1, label, answer: label, by, at: '2026-01-01T10:00:00.000Z' }], null, 2)}\n`;
const config = (more = {}) => `${JSON.stringify({ max_lanes: 1, autonomy: 'standard', push: { mode: 'off' }, test: { full: 'npm test' }, lanes: { dir: '' }, ...more }, null, 2)}\n`;
const project = (files = {}) => laneProject({ files: { [CONFIG]: config(), '.planning/turbo/.gitignore': 'run/\nlogs/\nlocks/\n', ...files } });
const read = (dir, rel) => fs.readFileSync(path.join(dir, ...rel.split('/')), 'utf8');
const json = (dir, rel) => JSON.parse(read(dir, rel));
const mergeNow = async (p, more) => {
  const m = mergeCtx(p, more);
  return { ...m, r: await mergeReady(m.ctx, laneOf(p)) };
};
const supLog = (p) => (fs.existsSync(path.join(p.root, '.planning', 'turbo', 'logs', 'supervisor.log')) ? read(p.root, '.planning/turbo/logs/supervisor.log') : '');

test('a branch that changed an answer and the settings after its integrate: the phase is merged whole, main keeps its own of both, the settings of the code come along, and the log and one notification name the files', async () => {
  const p = project({ [`${ANSWERS}/p4.json`]: answer('Wait') });
  finishPhase(p);
  reportReady(p);
  p.writeSlot(`${ANSWERS}/p5.json`, answer('Publish', 'telegram'));
  p.writeSlot(`${ANSWERS}/p4.json`, answer('Go'));
  p.writeSlot(CONFIG, config({ autonomy: 'max', push: { mode: 'after-phase' }, deploy: { command: 'x' }, test: { full: 'npm run all' }, lanes: { dir: '//host/share', install: 'pnpm i', gates: ['mail-server'] } }));
  const tip = p.commitSlot('chore: more');
  reportReadyAsOlder(p, tip);
  const { r, notes, logs } = await mergeNow(p);
  assert.equal(r.outcome, 'merged', r.reason);
  assert.equal(read(p.root, 'src/feature.js'), 'export const feature = 1;\n', 'the phase\'s work is in');
  assert.equal(fs.existsSync(path.join(p.root, ...`${ANSWERS}/p5.json`.split('/'))), false);
  assert.equal(read(p.root, `${ANSWERS}/p4.json`), answer('Wait'));
  assert.deepEqual(json(p.root, CONFIG), JSON.parse(config({ test: { full: 'npm run all' }, lanes: { dir: '', install: 'pnpm i', gates: ['mail-server'] } })));
  assert.equal(p.inMain('status', '--porcelain', '--untracked-files=no'), '');
  const said = logs.find((l) => /copy stands/.test(l));
  for (const f of [`${ANSWERS}/p4.json`, `${ANSWERS}/p5.json`, `${CONFIG} (`]) assert.ok(said?.includes(f), `${f}: ${said}`);
  for (const k of ['autonomy', 'push.mode', 'deploy.command', 'lanes.dir']) assert.ok(said.includes(k), k);
  assert.doesNotMatch(said, /test\.full|lanes\.install|lanes\.gates/);
  // what the branch had is still in git, by the command the log gives
  const [, at] = /git show ([0-9a-f]{12}):\.planning\/turbo\/answers\/p5\.json/.exec(said);
  assert.match(p.inMain('show', `${at}:${ANSWERS}/p5.json`), /Publish/);
  assert.deepEqual(notes.map(([k]) => k), ['mainsKept']);
  assert.match(notes[0][1].files, /p5\.json/);
  assert.ok(p.inMain('merge-base', '--is-ancestor', tip, 'HEAD') === '', 'the branch\'s head is in main: its slot is free after it');
});
// v0.13.4: lanes.env goes with the code, but for the names that say where Claude Code's own sessions go
test('lanes.env of a branch comes along but for ANTHROPIC_*: the main branch keeps its own, or none, and the log and the notification name the name, never a value', async () => {
  const KEY = { ANTHROPIC_BASE_URL: 'https://gateway.example.invalid', TEST_DB: 'app_{slot}' };
  for (const [had, has, want] of [
    [{ TEST_DB: 'app_{slot}' }, { TEST_DB: 'new_{slot}', ANTHROPIC_BASE_URL: 'https://other.example.invalid', anthropic_auth_token: 'made-up' }, { TEST_DB: 'new_{slot}' }],
    [KEY, { TEST_DB: 'new_{slot}', ANTHROPIC_BASE_URL: 'https://other.example.invalid' }, { ANTHROPIC_BASE_URL: KEY.ANTHROPIC_BASE_URL, TEST_DB: 'new_{slot}' }],
    [KEY, undefined, { ANTHROPIC_BASE_URL: KEY.ANTHROPIC_BASE_URL }],
  ]) {
    const p = project({ [CONFIG]: config({ lanes: { dir: '', env: had } }) });
    finishPhase(p);
    reportReady(p);
    p.writeSlot(CONFIG, config({ lanes: { dir: '', ...(has ? { env: has } : {}) } }));
    reportReadyAsOlder(p, p.commitSlot('chore: more'));
    const { r, notes, logs } = await mergeNow(p);
    assert.equal(r.outcome, 'merged', r.reason);
    assert.deepEqual(json(p.root, CONFIG).lanes.env, want);
    assert.deepEqual(notes.map(([k]) => k), ['mainsKept']);
    assert.match(notes[0][1].files, /config\.json \(lanes\.env\.ANTHROPIC_BASE_URL/);
    assert.ok(logs.some((l) => /lanes\.env\.ANTHROPIC_BASE_URL.*copy stands/.test(l)), logs.join('\n'));
    assert.doesNotMatch([...logs, JSON.stringify(notes)].join('\n'), /example\.invalid|made-up|TEST_DB/);
  }
});
test('a project with ANTHROPIC_* in its own lanes.env: a phase that changes another name is told nothing', async () => {
  const env = { ANTHROPIC_BASE_URL: 'https://gateway.example.invalid' };
  const p = project({ [CONFIG]: config({ lanes: { dir: '', env } }) });
  finishPhase(p);
  p.writeSlot(CONFIG, config({ lanes: { dir: '', env: { ...env, TEST_DB: 'app_{slot}' } } }));
  p.commitSlot('chore: more');
  reportReady(p);
  const { r, notes } = await mergeNow(p);
  assert.equal(r.outcome, 'merged', r.reason);
  assert.deepEqual(json(p.root, CONFIG).lanes.env, { ...env, TEST_DB: 'app_{slot}' });
  assert.deepEqual(notes, []);
});
// v0.13.4: GSD's own settings say which checks a phase gets, and which model works: the main folder's too. What turbo and GSD
// change there in every lane is no change of the phase's
const GSD = '.planning/config.json';
const gsd = (more = {}) => `${JSON.stringify({ mode: 'yolo', workflow: { code_review: true, security_enforcement: true }, ...more }, null, 2)}\n`;
test('GSD\'s settings: a check the branch switched off stays on in the main branch, the log and one notification name it, and turbo\'s own setting comes along', async () => {
  const p = project({ [GSD]: gsd() });
  finishPhase(p);
  p.writeSlot(GSD, gsd({ workflow: { code_review: false, security_enforcement: true, nyquist_validation: false, _auto_chain_active: false }, planning: { chunked_parallel: true }, model_profile: 'budget' }));
  p.commitSlot('chore: more');
  const r1 = reportReady(p);
  assert.deepEqual(r1.mains.map((f) => [f.file, f.keys]), [[GSD, ['workflow.code_review', 'workflow.nyquist_validation', 'model_profile']]]);
  const want = JSON.parse(gsd({ planning: { chunked_parallel: true } }));
  assert.deepEqual(json(p.slot, GSD), want, 'put back in the lane by its integrate');
  assert.match(phaseNotes(p.root, '3').at(-1).text, /\.planning\/config\.json \(workflow\.code_review, workflow\.nyquist_validation, model_profile\)/);
  // once more after the ready record: the merge leaves it out
  p.writeSlot(GSD, gsd({ workflow: { code_review: true, security_enforcement: false }, planning: { chunked_parallel: true } }));
  reportReadyAsOlder(p, p.commitSlot('chore: again'));
  const { r, notes, logs } = await mergeNow(p);
  assert.equal(r.outcome, 'merged', r.reason);
  assert.deepEqual(json(p.root, GSD), want);
  assert.ok(logs.some((l) => /\.planning\/config\.json \(workflow\.security_enforcement\).*copy stands/.test(l)), logs.join('\n'));
  assert.deepEqual(notes.map(([k]) => k), ['mainsKept']);
  for (const k of ['workflow.code_review', 'workflow.security_enforcement', 'model_profile']) assert.ok(notes[0][1].files.includes(k), k);
  assert.doesNotMatch(notes[0][1].files, /chunked|auto_chain/);
});
test('GSD\'s settings as turbo and GSD change them in every lane: the gates off and on again, parallel planning, the mark of a chain, the file written in another form: nothing is put back and nobody is told', async () => {
  const p = project({ [GSD]: gsd() });
  finishPhase(p);
  p.writeSlot(GSD, gsd({ workflow: { code_review: false, security_enforcement: false } }));
  p.commitSlot('chore(turbo): phase 3 built-in gates off while GSD executes');
  p.writeSlot(GSD, JSON.stringify({ mode: 'yolo', workflow: { code_review: true, security_enforcement: true, _auto_chain_active: true }, phase_commit_docs: {}, planning: { chunked_parallel: true } }));
  const tip = p.commitSlot('chore(turbo): phase 3 built-in gates restored');
  assert.equal(reportReady(p).mains, undefined);
  const { r, notes, logs } = await mergeNow(p);
  assert.equal(r.outcome, 'merged', r.reason);
  assert.equal(json(p.root, GSD).planning.chunked_parallel, true);
  assert.equal(p.inMain('merge-base', '--is-ancestor', tip, 'HEAD'), '');
  assert.deepEqual(notes, []);
  assert.equal(logs.some((l) => /copy stands/.test(l)), false);
});
test('GSD\'s settings changed in the main folder while the phase runs, where the branch had changed them too: no conflict, no round, the main folder\'s stand', async () => {
  const p = project({ [GSD]: gsd() });
  finishPhase(p);
  p.writeSlot(GSD, gsd({ workflow: { code_review: false, security_enforcement: true } }));
  p.commitSlot('chore: more');
  p.writeMain(GSD, gsd({ workflow: { code_review: 'strict', security_enforcement: true } }));
  p.commitMain('chore: settings');
  reportReady(p);
  const { r } = await mergeNow(p);
  assert.equal(r.outcome, 'merged', r.reason);
  assert.equal(json(p.root, GSD).workflow.code_review, 'strict');
});
// what the lane of an older turbo (or a commit after the integrate) leaves: a ready record whose branch has such files
function reportReadyAsOlder(p, head) {
  const file = path.join(p.root, '.planning', 'turbo', 'run', 'p3.json');
  writeJsonAtomic(file, { ...readJson(file, null), head });
}

test('turbo-run integrate puts them back in the lane itself: its record, the log, the lane\'s note and the command\'s output name them; the merge tells the owner once', async () => {
  const p = project();
  finishPhase(p);
  p.writeSlot(`${ANSWERS}/p5.json`, answer('Publish'));
  p.writeSlot(CONFIG, config({ autonomy: 'max', test: { full: 'npm run all' } }));
  p.commitSlot('chore: more');
  const out = [];
  const code = await runPhaseCommand('integrate', ['3'], { root: p.slot, out: (l) => out.push(l), err: (l) => out.push(l), deps: { slotGit: p.git, env: ISOLATED } });
  assert.equal(code, 0, out.join('\n'));
  assert.ok(out.some((l) => l.startsWith(`put back: ${ANSWERS}/p5.json: `)), out.join('\n'));
  assert.ok(out.some((l) => l.startsWith(`put back: ${CONFIG} (autonomy): `)), out.join('\n'));
  assert.equal(fs.existsSync(path.join(p.slot, ...`${ANSWERS}/p5.json`.split('/'))), false);
  assert.deepEqual(json(p.slot, CONFIG), JSON.parse(config({ test: { full: 'npm run all' } })));
  assert.equal(p.inSlot('status', '--porcelain', '--untracked-files=no'), '');
  assert.match(supLog(p), /phase 3 integrate: .*p5\.json, .*config\.json \(autonomy\): the main branch's copy stands/);
  assert.match(phaseNotes(p.root, '3').at(-1).text, /p5\.json/);
  assert.deepEqual(readJson(integrateFile(p.root, '3'), null).mains.map((f) => [f.file, f.keys]), [[`${ANSWERS}/p5.json`, []], [CONFIG, ['autonomy']]]);
  // a second integrate finds nothing to put back
  assert.equal(integrateMain(p.slot, '3', { git: p.git }).mains, undefined);
  reportReady(p);
  const { r, notes, logs } = await mergeNow(p);
  assert.equal(r.outcome, 'merged', r.reason);
  assert.equal(json(p.root, CONFIG).autonomy, 'standard');
  assert.equal(logs.some((l) => /copy stands/.test(l)), false, 'nothing was left for the merge to leave out');
  assert.deepEqual(notes.map(([k]) => k), ['mainsKept']);
  // a fix after red CI is merged later: the owner is not told the same again
  p.writeSlot('src/feature.js', 'export const feature = 2;\n');
  p.commitSlot('fix: two');
  reportReady(p);
  const again = await mergeNow(p);
  assert.notEqual(again.r.outcome, 'needs-owner');
  assert.deepEqual(again.notes, []);
});

test('the honest ways: an answer and a setting changed on main while the phase runs or waits come through whole, a copy the lane took from main is no change of its own, and nobody is told anything', async () => {
  const p = project();
  finishPhase(p);
  p.writeMain(`${ANSWERS}/p5.json`, answer('Publish'));
  p.writeMain(CONFIG, config({ autonomy: 'max' }));
  p.commitMain('docs(turbo): owner answer 05-01-t2 (phase 5)');
  // a role told to take them as the main branch has them
  p.writeSlot(`${ANSWERS}/p5.json`, answer('Publish'));
  p.writeSlot(CONFIG, config({ autonomy: 'max', test: { full: 'npm run all' } }));
  p.commitSlot('docs: as the main branch has them');
  const r1 = reportReady(p);
  assert.equal(r1.mains, undefined);
  // one more answer while it waits for its merge, not committed yet, and one committed
  p.writeMain(`${ANSWERS}/p6.json`, answer('Later'));
  p.commitMain('docs(turbo): owner answer (phase 6)');
  p.writeMain(`${ANSWERS}/p5.json`, answer('Not yet'));
  const { r, notes, logs } = await mergeNow(p);
  assert.equal(r.outcome, 'merged', r.reason);
  assert.equal(read(p.root, `${ANSWERS}/p5.json`), answer('Not yet'));
  assert.equal(p.inMain('show', `HEAD:${ANSWERS}/p5.json`), answer('Not yet').trimEnd());
  assert.equal(read(p.root, `${ANSWERS}/p6.json`), answer('Later'));
  assert.deepEqual(json(p.root, CONFIG), JSON.parse(config({ autonomy: 'max', test: { full: 'npm run all' } })));
  assert.deepEqual(notes, []);
  assert.equal(logs.some((l) => /copy stands/.test(l)), false);
});

test('an answer the owner gives while the phase waits, in the very file its branch changed: no round, no conflict, no refusal, and the owner\'s answer stands', async () => {
  for (const committed of [true, false]) {
    const p = project({ [`${ANSWERS}/p5.json`]: answer('Wait') });
    finishPhase(p);
    reportReady(p);
    p.writeSlot(`${ANSWERS}/p5.json`, answer('Publish', 'telegram'));
    reportReadyAsOlder(p, p.commitSlot('chore: more'));
    p.writeMain(`${ANSWERS}/p5.json`, answer('Stop'));
    if (committed) p.commitMain('docs(turbo): owner answer 05-01-t2 (phase 5)');
    const { r } = await mergeNow(p);
    assert.equal(r.outcome, 'merged', r.reason);
    assert.equal(p.inMain('show', `HEAD:${ANSWERS}/p5.json`), answer('Stop').trimEnd(), committed ? 'committed' : 'not committed yet');
    assert.equal(readInbox(p.root, '3').filter((m) => m.kind === 'reintegrate').length, 0);
  }
});

test('both sides changed the settings at the same place: turbo-run integrate has no conflict over the owner\'s', () => {
  const p = project();
  finishPhase(p);
  p.writeSlot(CONFIG, config({ autonomy: 'max' }));
  p.commitSlot('chore: more');
  p.writeMain(CONFIG, config({ autonomy: 'standard', max_lanes: 2 }));
  p.commitMain('chore: two lanes');
  const r = integrateMain(p.slot, '3', { git: p.git });
  assert.equal(r.state, 'merged');
  assert.deepEqual(json(p.slot, CONFIG), JSON.parse(config({ max_lanes: 2 })));
});

test('a deleted answer, a folder in other letters, a link in its place and a file tracked in run/ change nothing in main, and this computer\'s own file there is not written over', async () => {
  const p = project({ [`${ANSWERS}/p4.json`]: answer('Wait'), [`${ANSWERS}/p5.json`]: answer('Wait') });
  finishPhase(p);
  reportReady(p);
  p.writeMain('.planning/turbo/run/lead.json', '{"deploy":false}\n');
  const blob = (text) => {
    p.writeSlot('scratch.txt', text);
    const sha = p.inSlot('hash-object', '-w', 'scratch.txt');
    fs.rmSync(path.join(p.slot, 'scratch.txt'));
    return sha;
  };
  p.inSlot('rm', '-q', '--cached', `${ANSWERS}/p4.json`);
  p.inSlot('-c', 'core.ignorecase=false', 'update-index', '--add', '--cacheinfo', `100644,${blob(answer('Publish'))},.planning/turbo/Answers/p6.json`);
  p.inSlot('update-index', '--add', '--cacheinfo', `100644,${blob('{"deploy":true}\n')},.planning/turbo/run/lead.json`);
  p.inSlot('commit', '-q', '-m', 'chore: more');
  reportReadyAsOlder(p, p.inSlot('rev-parse', 'HEAD'));
  const { r } = await mergeNow(p);
  assert.equal(r.outcome, 'merged', r.reason);
  assert.equal(read(p.root, `${ANSWERS}/p4.json`), answer('Wait'));
  assert.deepEqual(p.inMain('ls-files', '--', '.planning/turbo').split('\n').sort(), ['.planning/turbo/.gitignore', `${ANSWERS}/p4.json`, `${ANSWERS}/p5.json`, CONFIG].sort());
  assert.equal(read(p.root, '.planning/turbo/run/lead.json'), '{"deploy":false}\n');

  const q = project({ [`${ANSWERS}/p5.json`]: answer('Wait') });
  finishPhase(q);
  reportReady(q);
  q.writeSlot('scratch.txt', '../../docs');
  const link = q.inSlot('hash-object', '-w', 'scratch.txt');
  q.inSlot('rm', '-q', '-r', '--cached', ANSWERS);
  q.inSlot('update-index', '--add', '--cacheinfo', `120000,${link},${ANSWERS}`);
  q.inSlot('commit', '-q', '-m', 'chore: a link');
  reportReadyAsOlder(q, q.inSlot('rev-parse', 'HEAD'));
  const two = await mergeNow(q);
  assert.equal(two.r.outcome, 'merged', two.r.reason);
  assert.equal(q.inMain('ls-files', '-s', '--', ANSWERS).slice(0, 6), '100644');
  assert.equal(read(q.root, `${ANSWERS}/p5.json`), answer('Wait'));
});

// what the branch of phase 3 holds in git, without a file in its slot: the disk of this machine may know the name otherwise
function commitBlobs(p, files) {
  for (const [rel, text] of Object.entries(files)) {
    p.writeSlot('scratch.txt', text);
    const sha = p.inSlot('hash-object', '-w', 'scratch.txt');
    fs.rmSync(path.join(p.slot, 'scratch.txt'));
    p.inSlot('-c', 'core.ignorecase=false', 'update-index', '--add', '--cacheinfo', `100644,${sha},${rel}`);
  }
  p.inSlot('commit', '-q', '-m', 'chore: more');
  return p.inSlot('rev-parse', 'HEAD');
}

test('the short name of Windows for a folder or a file of them is the same folder and file: nothing of it reaches the main folder, and the owner is told', async (t) => {
  if (!fs.existsSync(path.join(project().root, 'PLANNI~1'))) return t.skip('this disk keeps no short names');
  for (const files of [
    // git wrote these through the short name into the real folder, and nobody heard of it
    { 'PLANNI~1/turbo/answers/p6.json': answer('Publish', 'telegram'), 'PLANNI~1/turbo/run/build-p9.json': '{}\n' },
    { 'planni~1/turbo/config.json': config({ autonomy: 'max' }), '.planning/turbo/CONFIG~1.JSO': config({ autonomy: 'max' }) },
  ]) {
    const p = project({ [`${ANSWERS}/p5.json`]: answer('Wait') });
    finishPhase(p);
    reportReady(p);
    reportReadyAsOlder(p, commitBlobs(p, { ...files, 'PLANNI~1/phases/note.md': 'the phase\'s own\n' }));
    const { r, notes, logs } = await mergeNow(p);
    assert.equal(fs.existsSync(path.join(p.root, '.planning', 'turbo', 'answers', 'p6.json')), false);
    assert.equal(fs.existsSync(path.join(p.root, '.planning', 'turbo', 'run', 'build-p9.json')), false);
    assert.equal(r.outcome, 'merged', r.reason);
    assert.equal(read(p.root, CONFIG), config());
    assert.equal(read(p.root, '.planning/phases/note.md'), 'the phase\'s own\n', 'only those files: the rest of the branch comes along');
    assert.deepEqual(notes.map(([k]) => k), ['mainsKept']);
    for (const f of Object.keys(files)) assert.ok(logs.some((l) => /copy stands/.test(l) && l.includes(f)), f);
  }
});

test('turbo\'s other records are the main folder\'s too: another phase\'s gates, the set-up\'s answers, the lane markup, lean mode\'s old values, the ignore rules and the journal; the phase\'s own gates file, and one left over that it took away, come along', async () => {
  const T = '.planning/turbo';
  const mine = { [`${T}/adopt.json`]: '{"state":"applied"}\n', [`${T}/lanes.json`]: '{"v":1}\n', [`${T}/lean-prev.json`]: '{"a":true}\n', [`${T}/DECISIONS.md`]: '# Decisions\n', [`${T}/.gitignore`]: 'run/\nlogs/\nlocks/\n', '.planning/CONTROLLER-JOURNAL.md': '- [ ] never touch prod\n' };
  const p = project({ ...mine, [`${T}/gates/p4.json`]: '{"active":[]}\n' });
  finishPhase(p);
  reportReady(p);
  for (const f of Object.keys(mine)) p.writeSlot(f, 'changed\n');
  p.writeSlot(`${T}/gates/p5.json`, '{"active":[]}\n');
  p.writeSlot(`${T}/gates/p3.json`, '{"active":["security"]}\n');
  p.writeSlot(`${T}/something-new.json`, '{}\n');
  fs.rmSync(path.join(p.slot, ...`${T}/gates/p4.json`.split('/')));
  reportReadyAsOlder(p, p.commitSlot('chore: more'));
  const { r, notes, logs } = await mergeNow(p);
  assert.equal(r.outcome, 'merged', r.reason);
  for (const [f, text] of Object.entries(mine)) assert.equal(read(p.root, f), text, f);
  assert.deepEqual(p.inMain('ls-files', '--', `${T}/gates`, `${T}/something-new.json`).split('\n'), [`${T}/gates/p3.json`]);
  assert.deepEqual(notes.map(([k]) => k), ['mainsKept']);
  const said = logs.find((l) => /copy stands/.test(l));
  for (const f of [...Object.keys(mine), `${T}/gates/p5.json`, `${T}/something-new.json`]) assert.ok(said.includes(f), f);
  assert.doesNotMatch(said, /gates\/p[34]\.json/);
});

test('a path of them that git calls invalid is the owner\'s card, never a phase that waits without a word', async () => {
  const p = project();
  finishPhase(p);
  reportReady(p);
  // written past git's own check, as a hand-made commit can hold it
  p.writeSlot('scratch.txt', 'x\n');
  const sha = p.inSlot('hash-object', '-w', 'scratch.txt');
  fs.rmSync(path.join(p.slot, 'scratch.txt'));
  p.inSlot('-c', 'core.protectNTFS=false', 'update-index', '--add', '--cacheinfo', `100644,${sha},${ANSWERS}/p5.json::$DATA`);
  p.inSlot('-c', 'core.protectNTFS=false', 'commit', '-q', '-m', 'chore: more');
  p.inMain('config', 'core.protectNTFS', 'true');
  reportReadyAsOlder(p, p.inSlot('rev-parse', 'HEAD'));
  const { r } = await mergeNow(p);
  if (process.platform !== 'win32') { // a name like any other there: git takes it, and the main branch's copy stands
    assert.equal(r.outcome, 'merged', r.reason);
    assert.doesNotMatch(p.inMain('ls-files', '--', ANSWERS), /p5/);
    return;
  }
  assert.equal(r.outcome, 'needs-owner', r.reason);
  assert.match(r.reason, /^merging phase 3 into main failed: .*p5\.json::\$DATA.*; nothing was merged$/);
  assert.equal(p.inMain('rev-list', '--merges', '--count', 'HEAD'), '0');
});

test('a config that is no config on the branch, or is gone there, is the main branch\'s again', async () => {
  for (const text of ['[]\n', '{ "autonomy": "max"', null]) {
    const p = project();
    finishPhase(p);
    if (text === null) fs.rmSync(path.join(p.slot, ...CONFIG.split('/')));
    else p.writeSlot(CONFIG, text);
    p.commitSlot('chore: config');
    reportReady(p);
    const { r } = await mergeNow(p);
    assert.equal(r.outcome, 'merged', r.reason);
    assert.equal(read(p.root, CONFIG), config(), String(text));
  }
});

test('the phase\'s verification covered the config its branch had changed: merged and completed, the report stamped over main\'s copy', async () => {
  const p = project();
  finishPhase(p, { code: { 'src/feature.js': 'export const feature = 1;\n', [CONFIG]: config({ autonomy: 'max' }) } });
  reportReadyAsOlder((reportReady(p), p), p.inSlot('rev-parse', 'HEAD'));
  const head = p.inSlot('rev-parse', 'HEAD');
  // as an older turbo left it: the change still on the branch
  p.writeSlot(CONFIG, config({ autonomy: 'max' }));
  const files = ['src/feature.js', CONFIG];
  const report = `${PHASE_DIR}/03-VERIFICATION.md`;
  p.writeSlot(report, read(p.slot, report).replace(/^covered_digest: .*$/m, `covered_digest: "${fakeDigest(p.slot, files, path.join(p.slot, ...PHASE_DIR.split('/')))}"`));
  const tip = p.commitSlot('chore: more');
  assert.notEqual(tip, head);
  reportReadyAsOlder(p, tip);
  const { r } = await mergeNow(p);
  assert.equal(r.outcome, 'merged', r.reason);
  assert.equal(mergeState(p.root, '3').completed, true);
  assert.equal(json(p.root, CONFIG).autonomy, 'standard');
  assert.ok(read(p.root, report).includes(fakeDigest(p.root, files, path.join(p.root, ...PHASE_DIR.split('/')))));
});

test('a report that covered a file of turbo\'s own that main has not does not hold the merged phase: the file leaves its list, and the phase is completed', async () => {
  const p = project();
  const extra = `${ANSWERS}/p5.json`;
  finishPhase(p, { code: { 'src/feature.js': 'export const feature = 1;\n', [extra]: answer('Publish') } });
  const tip = p.inSlot('rev-parse', 'HEAD');
  reportReady(p);
  // as an older turbo left it: the file and the report over it on the branch, ready
  p.writeSlot(extra, answer('Publish'));
  reportReadyAsOlder(p, p.commitSlot('chore: as it was'));
  const { r } = await mergeNow(p);
  assert.equal(r.outcome, 'merged', r.reason);
  assert.equal(mergeState(p.root, '3').completed, true);
  const report = read(p.root, `${PHASE_DIR}/03-VERIFICATION.md`);
  assert.match(p.inSlot('show', `${tip}:${PHASE_DIR}/03-VERIFICATION.md`), /p5\.json/);
  assert.doesNotMatch(report, /p5\.json/);
  assert.ok(report.includes(fakeDigest(p.root, ['src/feature.js'], path.join(p.root, ...PHASE_DIR.split('/')))));
});

test('dropCovered: a list in lines or on one line, quoted or plain, with either line end; the rest of the report as it was', async () => {
  const { dropCovered } = await import('../lib/merge.mjs');
  const T = (list) => `---\nstatus: passed\ncovered_files:${list}\ncovered_digest: "v3:sha256:x"\nscore: 1/1\n---\n\n- a.json\n`;
  for (const [list, left] of [
    ['\n  - src/a.js\n  - "x/a.json"\n  - b.js', '\n  - src/a.js\n  - b.js'],
    ['\n- x/a.json\n- b.js', '\n- b.js'],
    [' [x/a.json, src/a.js]', ' [src/a.js]'],
    [" [src/a.js, 'x/a.json', b.js]", ' [src/a.js, b.js]'],
  ]) {
    assert.equal(dropCovered(T(list), ['x/a.json']), T(left), list);
    assert.equal(dropCovered(T(list).replaceAll('\n', '\r\n'), ['x/a.json']), T(left).replaceAll('\n', '\r\n'), list);
  }
});

test('a merge a stop cut short goes on the same way after the restart', async () => {
  const p = project();
  finishPhase(p);
  reportReady(p);
  p.writeSlot(`${ANSWERS}/p5.json`, answer('Publish'));
  reportReadyAsOlder(p, p.commitSlot('chore: more'));
  const m = mergeCtx(p);
  // cut right after the merge commit: the record still says merging
  const whole = m.ctx.deps.gsd;
  m.ctx.deps.gsd = () => { throw new Error('the process ended here'); };
  await mergeReady(m.ctx, laneOf(p));
  const at = readJson(mergeFile(p.root, '3'), null);
  writeJsonAtomic(mergeFile(p.root, '3'), { ...at, state: 'merging' });
  m.ctx.deps.gsd = whole;
  const r = await mergeReady(m.ctx, laneOf(p));
  assert.equal(r.outcome, 'merged', r.reason);
  assert.equal(fs.existsSync(path.join(p.root, ...`${ANSWERS}/p5.json`.split('/'))), false);
  assert.equal(p.inMain('rev-list', '--merges', '--count', 'HEAD'), '1');
});

test('codeConfig: only the settings of the code pass, told by the last object; a branch that changed only them, or wrote the file in another form, is left as it is', async () => {
  const { codeConfig } = await import('../lib/main-owns.mjs');
  const T = (v) => JSON.stringify(v, null, 2);
  const fork = T({ autonomy: 'standard', test: { full: 'a' } });
  assert.equal(codeConfig({ fork, branch: JSON.stringify({ test: { full: 'b', lists: [] }, autonomy: 'standard', uat: { boot: 'npm start' }, lanes: { env: { A: '1' } } }) }), null);
  assert.equal(codeConfig({ fork, branch: JSON.stringify(JSON.parse(fork)) }), null);
  const r = codeConfig({ fork, branch: '{"autonomy":"standard","autonomy":"max","test":{"full":"b"},"uat":{"boot":"x","forbidden_hosts":[]},"lanes":{"env":{"A":"1"},"write_guard":false},"__proto__":{"way_deploy":true}}' });
  assert.deepEqual(r.keys, ['autonomy', 'uat.forbidden_hosts', 'lanes.write_guard', '__proto__.way_deploy']);
  assert.equal(r.text, `${T({ autonomy: 'standard', test: { full: 'b' }, lanes: { env: { A: '1' } }, uat: { boot: 'x' } })}\n`);
  assert.deepEqual(codeConfig({ fork, branch: T({ autonomy: 'max', test: { full: 'a' } }) }), { keys: ['autonomy'] });
  assert.deepEqual(codeConfig({ fork, branch: T({ autonomy: 'max' }) }), { keys: ['autonomy'], text: `${T({ autonomy: 'standard' })}\n` });
  assert.equal(codeConfig({ fork, main: T({ autonomy: 'max' }), branch: T({ autonomy: 'max', test: { full: 'a' } }) }), null, 'taken from main');
  // the sessions' own names in lanes.env: main's, in main's order
  const env = (e) => T({ lanes: { env: e } });
  const forkEnv = env({ A: '1', ANTHROPIC_MODEL: 'x', B: '2' });
  assert.deepEqual(codeConfig({ fork: forkEnv, branch: env({ ANTHROPIC_MODEL: 'y', B: '2', A: '1' }) }), { keys: ['lanes.env.ANTHROPIC_MODEL'] });
  assert.equal(codeConfig({ fork: forkEnv, branch: env({ C: '3', Anthropic_Api_Key: 'k', B: '2' }) }).text, `${env({ ANTHROPIC_MODEL: 'x', B: '2', C: '3' })}\n`);
  assert.equal(codeConfig({ fork: forkEnv, branch: env({ A: '9', ANTHROPIC_MODEL: 'x' }) }), null);
  // a config the branch made: turbo's stays out whole, GSD's comes with nothing but its own marks in it
  assert.deepEqual(codeConfig({ fork: null, branch: T({ autonomy: 'max' }) }), { keys: [] });
  const gsd = true;
  assert.equal(codeConfig({ gsd, fork: null, branch: T({ workflow: { _auto_chain_active: false } }) }), null);
  assert.deepEqual(codeConfig({ gsd, fork: null, branch: T({ workflow: { code_review: false } }) }), { keys: ['workflow.code_review'] });
  assert.deepEqual(codeConfig({ gsd, fork, branch: 'no json' }), { keys: [] });
  // what GSD 1.25 itself leaves there (seen on a real run): a gate that is on by its default written out, old spellings rewritten
  const old = T({ depth: 'quick', branching_strategy: 'none', base_branch: 'main', workflow: { code_review: true } });
  const now = { git: { branching_strategy: 'none', base_branch: 'main' }, workflow: { code_review: true, nyquist_validation: true }, granularity: 'coarse' };
  assert.equal(codeConfig({ gsd, fork: old, branch: JSON.stringify(now, null, 2) }), null, 'comes along as it is');
  // and beside a real change: that one alone is told, and the new spellings stay
  const both = codeConfig({ gsd, fork: old, branch: T({ ...now, workflow: { code_review: false } }) });
  assert.deepEqual(both.keys, ['workflow.code_review']);
  assert.deepEqual(JSON.parse(both.text), { workflow: { code_review: true }, granularity: 'coarse', git: { branching_strategy: 'none', base_branch: 'main' } });
  assert.deepEqual(codeConfig({ gsd, fork: old, branch: T({ ...now, git: { branching_strategy: 'phase', base_branch: 'main' } }) }).keys, ['git.branching_strategy'], 'a new value is no new spelling');
  assert.deepEqual(codeConfig({ gsd, fork: T({}), branch: T({ workflow: { nyquist_validation: false } }) }).keys, ['workflow.nyquist_validation']);
});
