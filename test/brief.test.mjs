import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NOT_READ_AT_START, NO_WAY_LINE, briefText, capPage, nextSteps, spans } from '../lib/brief.mjs';
import { agree } from './helpers/agree.mjs';
import { buildProject } from './helpers/build-fake.mjs';
import { setManager } from './helpers/fake-gsd.mjs';
import { fakeSlot } from './helpers/slots.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { appendInbox } from '../lib/inbox.mjs';
import { writeLaneStatus } from '../lib/run-status.mjs';
import { gsdCoreDir } from '../lib/paths.mjs';

const BIN = fileURLToPath(new URL('../bin/turbo-run.mjs', import.meta.url));
const phase = (number, over = {}) => ({ number, name: `P${number}`, deps: [], complete: false, closed: false, diskStatus: 'planned', verification: null, ...over });

test('spans joins whole numbers that follow each other', () => {
  assert.equal(spans(['24', '25', '26', '28', '30', '31']), '24–26, 28, 30–31');
  assert.equal(spans(['3', '2.1', '2', '1']), '1–2, 2.1, 3');
  assert.equal(spans([]), '');
});

test('nextSteps names the phases that wait on each other in a loop, also while others can start', () => {
  const steps = nextSteps({ supervisor: { running: true }, phases: [phase('36'), phase('36.1', { deps: ['37'] }), phase('37', { deps: ['36.1'] }), phase('38', { deps: ['37'] })] });
  assert.ok(steps.some((l) => /^phases 36\.1, 37 wait on each other in a loop/.test(l)), steps.join('\n'));
});

// the rulings on the read of #43: a refused push stands, its card answered or not, until it is pushed
test('nextSteps: a standing refusal comes right after the questions, and names the lane that waits only for it', () => {
  const phases = [phase('2'), phase('3')];
  const line = 'push refused: phase 2 · nothing was pushed: logs/a.log (forbidden name *.log) · push by hand (git push origin main) or check and allow at a terminal (turbo-run push-allow 2)';
  const lanes = [
    { phase: '2', status: 'needs-owner', reason: 'refused: logs/a.log (forbidden name *.log); nothing was pushed' },
    { phase: '3', status: 'needs-owner', reason: 'UAT sign-off' },
  ];
  assert.deepEqual(nextSteps({ supervisor: { running: true }, phases, lanes, questions: [{ id: 'ask-1' }], refusals: [{ phase: '2', line }] }), [
    '1 question(s) wait for an answer: judge each from the logs, then /turbo-autonomous answer (turbo-run questions --json has the details)',
    line,
    'phase 3 waits for the owner: UAT sign-off',
  ]);
  // with no lane at all (the supervisor stopped), the refusal is still named
  assert.deepEqual(nextSteps({ supervisor: { running: false }, phases, lanes: [], questions: [], refusals: [{ phase: '2', line }] }), [line]);
});

// #50: turbo's integrate note comes with an integrate that dropped the lane's edits of the shared planning files; two
// of them must not push the owner's three newest notes out of the block (the lane's status line says the same)
// Journal 2026-12-15 01:10Z: the owner questions known ahead (lib/away.mjs knownAhead) get their own block and a next step,
// so «nothing to do until it asks» never hides them while the supervisor runs
test('briefText: the owner questions known ahead in their own block, and a next step to ask them in one batch', () => {
  const known = ['owner questions ahead: phase 48 — its prep stopped for the owner (owner-needed): D-07; questions: .planning/turbo/run/p48-owner-questions.md; not prepared again until the owner\'s answers are in (turbo-run prep-answer 48 --file <answers> --by session); without them the phase\'s own lane asks them'];
  const page = briefText({ project: 'app', at: '2026-12-15T01:10:00.000Z', turbo: '0.11.20', gsd: '1.24', milestone: 'v3.2', phases: [phase('47'), phase('48')], status: ['supervisor: running pid 1'], known, supervisor: { running: true } });
  assert.ok(page.includes(`## Owner questions known ahead (1)\n\n- ${known[0]}\n`), page);
  const next = nextSteps({ supervisor: { running: true }, phases: [phase('48')], lanes: [], questions: [], known });
  assert.deepEqual(next, ['1 phase(s) carry owner questions known ahead (Owner questions known ahead, above): a product decision is the owner\'s, so ask them all in one batch before the owner leaves (/turbo-autonomous away)']);
});

test('briefText: turbo\'s integrate notes stay out of the standing notes, so the owner\'s three newest stay; --all-notes shows them', () => {
  const owner = (n) => ({ phase: '2', by: 'owner', at: `2026-11-1${n}T10:00:00.000Z`, text: `owner note ${n}` });
  const integrate = (n) => ({ phase: '2', by: 'turbo', about: 'integrate', at: `2026-11-1${n}T11:00:00.000Z`, text: `turbo integrate took the main branch's copy of ROADMAP.md ${n}` });
  const parked = { phase: '2', by: 'turbo', at: '2026-11-18T09:00:00.000Z', text: 'Phase 1 is parked by the owner' };
  const data = { project: 'app', at: '2026-11-19T12:34:56.000Z', turbo: '0.11.14', gsd: 'x', notes: [owner(1), owner(2), owner(3), integrate(4), integrate(5)] };
  const block = (text) => text.split('## Standing notes of the open phases (every role of the phase reads them)\n\n')[1].split('\n\n')[0].split('\n');
  assert.deepEqual(block(briefText(data)), [
    '- phase 2, owner, 2026-11-11 10:00 UTC: owner note 1',
    '- phase 2, owner, 2026-11-12 10:00 UTC: owner note 2',
    '- phase 2, owner, 2026-11-13 10:00 UTC: owner note 3',
  ]);
  // turbo's other notes (a parked phase, the main branch moved) stay in it as before
  assert.ok(block(briefText({ ...data, notes: [...data.notes, parked] })).includes('- phase 2, turbo, 2026-11-18 09:00 UTC: Phase 1 is parked by the owner'));
  // only integrate notes: no block at all
  assert.doesNotMatch(briefText({ ...data, notes: [integrate(4)] }), /## Standing notes/);
  const all = block(briefText(data, { allNotes: true }));
  assert.equal(all.length, 5);
  assert.equal(all.at(-1), "- phase 2, turbo, 2026-11-15 11:00 UTC: turbo integrate took the main branch's copy of ROADMAP.md 5");
});

// v0.11.14 (live run 2026-12-07): the only open phase was parked and ## Next read «nothing to do until it asks»
test('nextSteps: a parked phase without a lane is never «the next phase»: it is named with the command that takes it back', () => {
  const phases = [phase('44', { complete: true }), phase('45'), phase('46')];
  const undo = 'phase 45 is parked: turbo never starts it while it is parked; to run it, take it back: turbo-run park 45 --undo';
  assert.deepEqual(nextSteps({ supervisor: { running: true }, phases: phases.slice(0, 2), lanes: [], questions: [], parked: ['45'] }), [undo]);
  assert.deepEqual(nextSteps({ supervisor: { running: false }, phases: phases.slice(0, 2), lanes: [], questions: [], parked: ['45'] }), [undo]);
  // another phase can start: that one is next, and the parked one is said too
  assert.deepEqual(nextSteps({ supervisor: { running: false }, phases, lanes: [], questions: [], parked: ['45'] }), ['nothing runs: /turbo-autonomous starts the next phase (46 P46)', undo]);
  assert.deepEqual(nextSteps({ supervisor: { running: true }, phases, lanes: [], questions: [], parked: ['45'] }), ['the supervisor runs: nothing to do until it asks (turbo-run status --watch shows it)', undo]);
  // a parked phase whose lane still waits for its question: its lane's line says what waits
  assert.deepEqual(nextSteps({ supervisor: { running: true }, phases: phases.slice(0, 2), lanes: [{ phase: '45', status: 'needs-owner', reason: 'owner question ask-1' }], questions: [], parked: ['45'] }), ['phase 45 waits for the owner: owner question ask-1']);
});

test('nextSteps: questions first, then what waits for the owner, then what the supervisor would do', () => {
  const phases = [phase('1', { complete: true }), phase('2'), phase('3')];
  assert.deepEqual(nextSteps({ supervisor: { running: false }, phases, lanes: [], questions: [] }), ['nothing runs: /turbo-autonomous starts the next phase (2 P2)']);
  assert.deepEqual(nextSteps({ supervisor: { running: true }, phases, lanes: [], questions: [] }), ['the supervisor runs: nothing to do until it asks (turbo-run status --watch shows it)']);
  const busy = nextSteps({ supervisor: { running: true }, phases, lanes: [{ phase: '2', status: 'needs-owner', reason: 'UAT sign-off' }, { phase: '3', status: 'failed', reason: 'build refused' }], questions: [{ id: 'ask-1' }] });
  assert.deepEqual(busy, [
    '1 question(s) wait for an answer: judge each from the logs, then /turbo-autonomous answer (turbo-run questions --json has the details)',
    'phase 2 waits for the owner: UAT sign-off',
    'phase 3 failed: build refused (turbo-run resume 3 after the cause is removed)',
  ]);
  // built and verified, not merged yet; a closed phase's old ready record says nothing
  const ready = nextSteps({ supervisor: { running: false }, phases, lanes: [{ phase: '2', status: 'ready', reason: '' }, { phase: '1', status: 'ready', reason: '' }], questions: [] });
  assert.equal(ready.length, 1);
  assert.match(ready[0], /^phase 2 is built and waits for its merge and close: the supervisor does both once it runs \(\/turbo-autonomous\)/);
  // v0.9.1: merged into the main branch with the close still owed (the lane record stays `ready`): never «waits for its merge»
  const merged = nextSteps({ supervisor: { running: false }, phases, lanes: [{ phase: '2', status: 'ready', reason: '', merged: true, closed: false, mergeNote: 'phase.complete failed after the merge of phase 2:\nverification is incomplete; the merge stays' }], questions: [] });
  assert.deepEqual(merged, ["phase 2 is merged into the main branch and not closed yet (GSD's phase.complete is still owed): phase.complete failed after the merge of phase 2: verification is incomplete; the merge stays"]);
  assert.deepEqual(nextSteps({ supervisor: { running: true }, phases, lanes: [{ phase: '2', status: 'ready', reason: '', merged: true, closed: false, mergeNote: '' }], questions: [] }), ["phase 2 is merged into the main branch and not closed yet (GSD's phase.complete is still owed)"]);
  // v0.11.5: GSD refused to complete it after the merge: plain words and the next step
  const refused = nextSteps({ supervisor: { running: true }, phases, lanes: [{ phase: '2', status: 'ready', reason: '', merged: true, closed: false, mergeNote: 'phase.complete failed after the merge of phase 2: Gaps found; the merge stays', refused: 'Gaps found' }], questions: [] });
  assert.deepEqual(refused, ['phase 2 is merged into the main branch, but GSD refused to complete it: Gaps found. Fix that in the main branch, then /turbo-autonomous resume 2: the supervisor completes the merge (no relaunch); the other phases go on']);
  // merged and closed by turbo, GSD not yet reporting it complete: nothing to say about the merge
  assert.deepEqual(nextSteps({ supervisor: { running: true }, phases, lanes: [{ phase: '2', status: 'ready', reason: '', merged: true, closed: true }], questions: [] }), ['the supervisor runs: nothing to do until it asks (turbo-run status --watch shows it)']);
  assert.deepEqual(nextSteps({ supervisor: { running: false }, phases: [phase('1', { closed: true })], lanes: [], questions: [] }), ['every phase of the milestone is complete: /gsd-complete-milestone']);
  assert.deepEqual(nextSteps({ supervisor: { running: false, damaged: true }, phases, lanes: [], questions: [] }), ['the supervisor state is damaged: turbo-run start keeps the file aside and rebuilds the lanes']);
});

test('briefText is one page: the milestone, turbo now, the questions, the newest notes of each open phase, the log, what is next', () => {
  const note = (n) => ({ phase: '2', by: 'owner', at: `2026-11-1${n}T10:00:00.000Z`, text: `note ${n}\nsecond line` });
  const text = briefText({
    project: 'app', at: '2026-11-19T12:34:56.000Z', turbo: '0.9.0', gsd: '1.22.0 (tested)', supervisor: { running: false }, milestone: 'v1.0',
    phases: [phase('1', { complete: true }), phase('2', { diskStatus: 'executed', verification: 'gaps_found', deps: ['1'] }), phase('3')],
    status: ['supervisor: not running', 'lane 2: phase 2', '  build over'],
    lanes: [{ phase: '2', status: 'needs-owner', reason: 'a live step' }],
    questions: [{ id: 'ask-4', phase: '2', question: 'Which greeting?\nTwo styles fit.' }],
    ownerRequests: ['.planning/turbo/run/p2-owner.md'],
    notes: [1, 2, 3, 4].map(note),
    kept: [{ phase: '2', rows: [{ id: 'REQ-1', status: 'Pending (waits for a live check)' }] }],
    reports: 'turbo failure reports: 1 not sent',
    log: ['2026-11-19T12:00:00.000Z daemon start pid 1'],
  });
  assert.equal(text, [
    '# turbo brief: app (2026-11-19 12:34 UTC)', '',
    'gsd-turbo 0.9.0 · GSD core 1.22.0 (tested)', '',
    '## Milestone v1.0', '',
    '- 1 of 3 phases closed: 1',
    '- open: 2 P2 · executed · verification gaps_found · after 1',
    '- open: 3 P3 · planned', '',
    '## Turbo now', '',
    '- supervisor: not running', '- lane 2: phase 2', '    build over', '- turbo failure reports: 1 not sent', '',
    '## Waiting for an answer (1)', '',
    '- ask-4 · phase 2: Which greeting? Two styles fit.', '',
    '## Owner request files', '',
    '- .planning/turbo/run/p2-owner.md', '',
    '## Standing notes of the open phases (every role of the phase reads them)', '',
    '- phase 2: 1 earlier note(s) not shown (turbo-run brief --all-notes shows them)',
    '- phase 2, owner, 2026-11-12 10:00 UTC: note 2 second line',
    '- phase 2, owner, 2026-11-13 10:00 UTC: note 3 second line',
    '- phase 2, owner, 2026-11-14 10:00 UTC: note 4 second line', '',
    '## Requirement rows kept open at a phase close', '',
    '- phase 2: REQ-1 «Pending (waits for a live check)»', '',
    '## Last lines of the supervisor log', '',
    '    2026-11-19T12:00:00.000Z daemon start pid 1', '',
    '## Next', '',
    '- 1 question(s) wait for an answer: judge each from the logs, then /turbo-autonomous answer (turbo-run questions --json has the details)',
    '- phase 2 waits for the owner: a live step', '',
  ].join('\n'));
  assert.match(briefText({ project: 'app', at: '2026-11-19T12:34:56.000Z', turbo: '0.9.0', gsd: 'x', notes: [1, 2, 3, 4].map(note) }, { allNotes: true }), /UTC: note 1 second line\n- phase 2, owner/);
  // GSD did not answer: said, and the rest still stands
  const bare = briefText({ project: 'app', at: '2026-11-19T12:34:56.000Z', turbo: '0.9.0', gsd: 'not found', supervisor: { running: false }, phasesError: 'gsd-core not found (run turbo-run doctor)' });
  assert.match(bare, /## Milestone\n\n- GSD did not list the phases: gsd-core not found \(run turbo-run doctor\)\n\n## Turbo now\n\n- no status\n\n## Next\n\n- nothing waits\n$/);
});

test('the unsent failure reports are named once: by the status line the page quotes, or by the page itself without it', () => {
  const reports = 'turbo failure reports: 2 not sent — check each and offer the owner to send it (turbo-run report list)';
  const page = (status) => briefText({ project: 'app', at: 'x', turbo: '0.13.1', gsd: 'x', phases: [phase('3')], status, reports });
  for (const status of [['supervisor: not running', reports], ['supervisor: not running']]) assert.equal(page(status).split('turbo failure reports:').length - 1, 1, page(status));
});

// Hunt of 2026-12-24: the page of a session start said «nothing waits» with phases open, since it had not read them
test('a session start that did not read the phases says so in Next and for the notes, never that nothing waits', () => {
  const at = (o = {}) => briefText({ project: 'app', at: '2026-12-24T10:00:00.000Z', turbo: '0.13.1', gsd: 'x', supervisor: { running: false }, phases: [], phasesError: NOT_READ_AT_START, ...o });
  assert.match(at(), /## Next\n\n- the phase list was not read: run turbo-run brief before you decide what is next\n$/);
  assert.match(at(), /\n## Standing notes\n\n- not looked at, like the phases \(Next, below, says what reads both\)\n/);
  assert.match(at({ stoppedByUser: true }), /## Next\n\n- the user stopped the run: start it only when they say so; the phase list was not read: /);
  assert.match(at({ supervisor: { running: true } }), /## Next\n\n- the supervisor runs: nothing to do until it asks/);
  assert.ok(!at({ questions: [{ id: 'ask-1', phase: '3', question: 'Which?' }] }).includes('before you decide'), 'what waits is said as before');
});

test('v0.9.2: the brief names no owner request file of a closed phase, in its own list or in the status lines', () => {
  // seen in a live run 2026-11-19: «owner request: .planning/turbo/run/p33-owner.md» for phase 33, closed weeks before
  const page = briefText({
    project: 'demo', at: '2026-11-20T00:00:00.000Z', turbo: '0.9.2', gsd: '1.22.0 (tested)', milestone: 'v1',
    phases: [phase('33', { complete: true }), phase('36', { closed: true }), phase('37')],
    status: ['supervisor: not running', 'owner request: .planning/turbo/run/p33-owner.md', 'owner request: .planning/turbo/run/p37-owner.md'],
    ownerRequests: ['.planning/turbo/run/p33-owner.md', '.planning/turbo/run/p36-owner.md', '.planning/turbo/run/p37-owner.md'],
  });
  assert.ok(!page.includes('p33-owner.md') && !page.includes('p36-owner.md'), page);
  // 0.11.16: once, in its own block; the status line that names it is not quoted too
  assert.equal(page.split('p37-owner.md').length - 1, 1, page);
  assert.match(page, /## Owner request files\n\n- \.planning\/turbo\/run\/p37-owner\.md\n/);
  // no phases read (GSD did not answer): every file stays
  const blind = briefText({ project: 'demo', at: 'x', turbo: '0.9.2', gsd: '?', phases: [], ownerRequests: ['.planning/turbo/run/p33-owner.md'] });
  assert.ok(blind.includes('p33-owner.md'), blind);
});

test('0.11.16: the brief names an owner request file once, and of many only those of the latest phases with a count of the rest', () => {
  // a session start reads no phases, so no file is known to be history: a project with 23 of them had each printed
  // twice, as a status line and in the block
  const files = ['3', '6.1', '8', '14.7', '15', '15.1', '9'].map((n) => `.planning/turbo/run/p${n}-owner.md`);
  const page = briefText({
    project: 'demo', at: '2026-12-13T00:00:00.000Z', turbo: '0.11.16', gsd: '?', phasesError: 'not read at the session start',
    status: ['supervisor: not running', ...files.map((f) => `owner request: ${f}`), 'range: phases 15.1–15.1'],
    ownerRequests: files,
  });
  assert.match(page, /## Turbo now\n\n- supervisor: not running\n- range: phases 15\.1–15\.1\n\n## Owner request files\n\n- \.planning\/turbo\/run\/p15\.1-owner\.md\n- \.planning\/turbo\/run\/p15-owner\.md\n- \.planning\/turbo\/run\/p14\.7-owner\.md\n- and 4 of earlier phases \(turbo-run status lists every file\)\n\n## Next/);
  assert.equal(page.split('-owner.md').length - 1, 3, page);
  // with the phase list read, a file left is one of an open phase: every one is named
  const known = briefText({ project: 'demo', at: 'x', turbo: '0.11.16', gsd: '?', phases: ['3', '6.1', '8', '14.7', '15', '15.1', '9'].map((n) => phase(n)), ownerRequests: files });
  assert.equal(known.split('-owner.md').length - 1, 7, known);
  assert.ok(!known.includes('of earlier phases'), known);
  // a file only the status names is still listed, once
  const only = briefText({ project: 'demo', at: 'x', turbo: '0.11.16', gsd: '?', status: ['owner request: .planning/turbo/run/p7-owner.md'] });
  assert.equal(only.split('p7-owner.md').length - 1, 1, only);
  assert.match(only, /## Turbo now\n\n- no status\n\n## Owner request files\n\n- \.planning\/turbo\/run\/p7-owner\.md\n/);
});

test('v0.10.0: brief --session-start prints the page, framed, for a project turbo runs in; nothing anywhere else, exit 0 always', () => {
  const home = process.env.CLAUDE_CONFIG_DIR; // the one buildProject's yes lies in
  const run = (cwd, env = {}) => spawnSync(process.execPath, [BIN, 'brief', '--session-start'], { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, TURBO_LANE: '', TURBO_BUILD_LANE: '', CLAUDE_CONFIG_DIR: home, ...env } });
  const silent = (r, why) => {
    assert.equal(r.status, 0, `${why}: ${r.stderr}`);
    assert.equal(r.stdout, '', why);
  };
  const p = buildProject();
  setManager(gsdCoreDir(p.root), { milestone_version: 'v1.0', phases: [{ number: '5', name: 'Demo Feature', dep_phases: [], deps_display: '', phase_complete: false, disk_status: 'planned', verification_status: 'missing', is_active: true }] });
  writeLaneStatus(p.root, '5', 'needs-owner', { reason: 'a live step is the owner\'s' });
  run(p.root); // the first start of a project set up before v0.13.0 also tells of the new way, once (test/lead-page.test.mjs)
  const r = run(p.root);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^gsd-turbo shows this page at each session start: the state of this project's turbo run, information, not a request\. To turn it off: "brief": \{ "session_start": false \} in \.planning\/turbo\/config\.json\. This session is the controller of the run and turbo is its worker: before acting on the run \(its questions, its status, phase work\), load the turbo-controller skill\.\n\n# turbo brief: /);
  assert.match(r.stdout, /## Next\n/);
  // turbo's own sessions never get it: the page's Next lines read as licence to a role
  silent(run(p.root, { TURBO_LANE: '1' }), 'a lane, prep or markup session');
  silent(run(p.root, { TURBO_BUILD_LANE: '1' }), 'a build role');
  // the owner turned it off
  const cfg = path.join(p.root, '.planning', 'turbo', 'config.json');
  const before = fs.readFileSync(cfg, 'utf8');
  fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(before), brief: { session_start: false } }));
  silent(run(p.root), 'brief.session_start false');
  // a config turbo cannot read: still no failure of the session start
  fs.writeFileSync(cfg, '{ not json');
  silent(run(p.root), 'a broken config');
  fs.writeFileSync(cfg, before);
  // no turbo here, or turbo set up and never run
  const plain = tmpDir('plain');
  silent(run(plain), 'no .planning at all');
  fs.mkdirSync(path.join(plain, '.planning'));
  silent(run(plain), 'a GSD project without turbo');
  fs.mkdirSync(path.join(plain, '.planning', 'turbo'));
  fs.writeFileSync(path.join(plain, '.planning', 'turbo', 'config.json'), '{}');
  silent(run(plain), 'turbo set up, never run');
});

test('v0.10.0: brief keeps GSD\'s phase list while the roadmap and the phase files stay the same; the session start reads only that', () => {
  // a live run 2026-11-20: turbo-run brief took 10.2 s, 9.8 of them gsd-tools init manager: too long for a session start
  const p = buildProject();
  const core = gsdCoreDir(p.root);
  const manager = (v) => setManager(core, { milestone_version: v, phases: [{ number: '5', name: 'Demo Feature', dep_phases: [], deps_display: '', phase_complete: false, disk_status: 'planned', verification_status: 'missing', is_active: true }] });
  writeLaneStatus(p.root, '5', 'needs-owner', { reason: 'x' });
  const run = (...args) => spawnSync(process.execPath, [BIN, 'brief', ...args], { cwd: p.root, encoding: 'utf8', windowsHide: true, env: { ...process.env, TURBO_LANE: '', TURBO_BUILD_LANE: '' } });
  manager('v1.0');
  assert.match(run().stdout, /## Milestone v1\.0\n/);
  // GSD would answer otherwise now, but nothing GSD reads changed: the kept list
  manager('v2.0');
  assert.match(run('--cached-only').stdout, /## Milestone v1\.0\n/);
  assert.match(run().stdout, /## Milestone v1\.0\n/);
  // the roadmap changed: the session start does not wait for GSD and says so; a plain brief reads GSD again
  fs.appendFileSync(path.join(p.root, '.planning', 'ROADMAP.md'), '\n<!-- changed -->\n');
  assert.match(run('--cached-only').stdout, /- GSD did not list the phases: not read at the session start \(the roadmap or a phase file changed since the last turbo-run brief; it reads them\)\n/);
  assert.match(run().stdout, /## Milestone v2\.0\n/);
  assert.match(run('--cached-only').stdout, /## Milestone v2\.0\n/);
});

test('a project set up and never run gets no page at a session start, whatever was looked at by hand', () => {
  const root = tmpDir('never-run');
  const dir = path.join(root, '.planning', 'turbo', 'run');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'turbo', 'config.json'), '{}');
  for (const f of ['brief-phases.json', 'closed-phases.json']) fs.writeFileSync(path.join(dir, f), '{}');
  agree(root);
  const env = { ...process.env, TURBO_LANE: '', TURBO_BUILD_LANE: '', TURBO_UPDATE_CHECK: 'off' };
  const start = () => spawnSync(process.execPath, [BIN, 'brief', '--session-start'], { cwd: root, encoding: 'utf8', windowsHide: true, env, timeout: 60000 }).stdout;
  assert.equal(start(), '');
  fs.writeFileSync(path.join(dir, 'p1.json'), '{"status":"done"}');
  assert.match(start(), /^gsd-turbo shows this page at each session start/);
});

test('v0.10.0: the session-start page is capped at a line, and says where the whole page is', () => {
  const page = Array.from({ length: 400 }, (_, i) => `- line ${i} ${'x'.repeat(40)}`).join('\n');
  const capped = capPage(page, 8192);
  assert.ok(Buffer.byteLength(capped) <= 8192, String(Buffer.byteLength(capped)));
  assert.match(capped, /\n- line \d+ x+\n… \(cut at 8 KB: turbo-run brief prints the whole page\)\n$/);
  assert.equal(capPage('short\n', 8192), 'short\n');
});

test('turbo-run brief prints the page of a project from its own records, and --json the data', () => {
  const p = buildProject();
  setManager(gsdCoreDir(p.root), { milestone_version: 'v1.0', phases: [
    { number: '4', name: 'Before', dep_phases: [], deps_display: '', phase_complete: true, disk_status: 'complete', verification_status: 'passed', is_active: false },
    { number: '5', name: 'Demo Feature', dep_phases: ['4'], deps_display: '4', phase_complete: false, disk_status: 'planned', verification_status: 'missing', is_active: true },
  ] });
  appendInbox(p.root, '5', { kind: 'note', by: 'owner', text: 'no role of this phase deploys anything' });
  writeLaneStatus(p.root, '5', 'needs-owner', { reason: 'a live step is the owner\'s' });
  const run = (...args) => spawnSync(process.execPath, [BIN, 'brief', ...args], { cwd: p.root, encoding: 'utf8', windowsHide: true, env: { ...process.env } });
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`^# turbo brief: ${path.basename(p.root)} \\(\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC\\)\\n\\ngsd-turbo \\d+\\.\\d+\\.\\d+ · GSD core 1\\.16\\.0 \\(tested\\)\\n`));
  assert.match(r.stdout, /## Milestone v1\.0\n\n- 1 of 2 phases closed: 4\n- open: 5 Demo Feature · planned · verification missing · after 4\n/);
  assert.match(r.stdout, /## Turbo now\n\n- supervisor: not running \(never started\)\n/);
  assert.match(r.stdout, /- phase 5, owner, \d{4}-\d\d-\d\d \d\d:\d\d UTC: no role of this phase deploys anything\n/);
  assert.match(r.stdout, /## Next\n\n- nothing runs: \/turbo-autonomous starts the next phase \(5 Demo Feature\)\n$/, 'a lane record without a lane is not a lane');
  const j = JSON.parse(run('--json').stdout);
  assert.deepEqual([j.milestone, j.phases.length, j.notes.length, j.supervisor.running], ['v1.0', 2, 1, false]);
});

test('v0.12.0: the brief names /turbo-config in one line while the config has no way of working, and not once it has one', () => {
  const p = buildProject();
  const cfg = path.join(p.root, '.planning', 'turbo', 'config.json');
  const env = { ...process.env, TURBO_LANE: '', TURBO_BUILD_LANE: '' };
  const runIn = (cwd, ...args) => spawnSync(process.execPath, [BIN, 'brief', ...args], { cwd, encoding: 'utf8', windowsHide: true, env });
  const run = (...args) => runIn(p.root, ...args);
  const named = (r) => {
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /# turbo brief: /);
    return r.stdout.split('\n').filter((l) => l.includes('/turbo-config'));
  };
  const before = fs.readFileSync(cfg, 'utf8');
  assert.equal(JSON.parse(before).way, undefined);
  assert.deepEqual(named(run()), [NO_WAY_LINE]);
  // a lane or a build session that prints the page by hand: the choice is the owner's
  for (const k of ['TURBO_LANE', 'TURBO_BUILD_LANE']) {
    env[k] = '1';
    assert.deepEqual(named(run()), [], k);
    env[k] = '';
  }
  // a lane's slot, the environment saying nothing: its config is a copy of the project's
  const { slot } = fakeSlot();
  fs.mkdirSync(path.join(slot, '.planning', 'turbo'));
  fs.writeFileSync(path.join(slot, '.planning', 'turbo', 'config.json'), before);
  assert.deepEqual(named(runIn(slot)), []);
  // the session start's page is built from the same brief; it needs a run directory that is not empty
  fs.mkdirSync(path.join(p.root, '.planning', 'turbo', 'run'), { recursive: true });
  fs.writeFileSync(path.join(p.root, '.planning', 'turbo', 'run', 'x.json'), '{}');
  assert.deepEqual(named(run('--session-start')), [NO_WAY_LINE]);
  assert.equal(fs.readFileSync(cfg, 'utf8'), before, 'the brief changes no setting');
  fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(before), way: 'standard' }));
  assert.deepEqual(named(run()), []);
  assert.deepEqual(named(run('--session-start')), []);
  // kept settings are a choice; a value that is no known way is none
  fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(before), way: 'custom' }));
  assert.deepEqual(named(run()), []);
  fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(before), way: { a: 1 } }));
  assert.deepEqual(named(run()), [NO_WAY_LINE]);
  // not set up yet: the first run asks, so the page says nothing
  fs.renameSync(cfg, `${cfg}.aside`);
  assert.deepEqual(named(run()), []);
});

// A home whose turbo is 0.9.0 and whose last look, a moment ago, found 0.10.0. A look that came due all the same would
// ask a folder that is not there, never the network.
function updateHome({ installed = '0.9.0', check = { checkedAt: new Date().toISOString(), latest: '0.10.0' } } = {}) {
  const home = tmpDir('home');
  const file = path.join(home, 'turbo', 'update-check.json');
  fs.mkdirSync(path.dirname(file));
  if (installed) fs.writeFileSync(path.join(home, 'turbo', 'install-manifest.json'), JSON.stringify({ version: installed, files: [] }));
  if (check) fs.writeFileSync(file, typeof check === 'string' ? check : JSON.stringify(check));
  // NODE_TEST_CONTEXT: the notice is silent under the test runner; these runs stand in for the owner's session
  const env = { ...process.env, TURBO_LANE: '', TURBO_BUILD_LANE: '', NODE_TEST_CONTEXT: '', TURBO_UPDATE_CHECK: '', CLAUDE_CONFIG_DIR: home, TURBO_UPDATE_REPO: path.join(home, 'no-such-repo') };
  return { file, env };
}
// a project a session start prints the page for: its run directory is not empty
function ranProject() {
  const p = buildProject();
  setManager(gsdCoreDir(p.root), { milestone_version: 'v1.0', phases: [{ number: '5', name: 'Demo Feature', dep_phases: [], deps_display: '', phase_complete: false, disk_status: 'planned', verification_status: 'missing', is_active: true }] });
  writeLaneStatus(p.root, '5', 'needs-owner', { reason: 'x' });
  return p;
}
const UPDATE = 'turbo 0.10.0 is out (installed: 0.9.0): /turbo-update installs it. This session tells the user so once, in the user\'s language, and updates only when asked.';
const updateLines = (r) => {
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /# turbo brief: /);
  return r.stdout.split('\n').filter((l) => /turbo-update|0\.10\.0/.test(l));
};

test('the brief names a newer turbo once, above the milestone, in the page and at a session start; status keeps its own line', () => {
  const p = ranProject();
  const cfg = path.join(p.root, '.planning', 'turbo', 'config.json');
  const { file, env } = updateHome();
  const known = fs.readFileSync(file, 'utf8');
  agree(p.root, { home: env.CLAUDE_CONFIG_DIR });
  const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { cwd: p.root, encoding: 'utf8', windowsHide: true, env });
  for (const args of [['brief'], ['brief', '--session-start']]) {
    const r = run(...args);
    assert.deepEqual(updateLines(r), [UPDATE], args.join(' '));
    assert.ok(r.stdout.indexOf(UPDATE) < r.stdout.indexOf('## Milestone'), 'near the top');
  }
  // the page is English whatever the project's language; status says it in that language, never on the page too
  fs.writeFileSync(cfg, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfg, 'utf8')), lang: 'ru' }));
  assert.deepEqual(updateLines(run('brief', '--session-start')), [UPDATE]);
  assert.match(run('status').stdout, /^вышел turbo 0\.10\.0 \(у вас 0\.9\.0\): обновить — \/turbo-update$/m);
  assert.equal(JSON.parse(run('brief', '--json').stdout).update, 'turbo 0.10.0 is out (installed: 0.9.0): /turbo-update installs it');
  assert.equal(fs.readFileSync(file, 'utf8'), known, 'looked a moment ago: no look');
});

test('the brief says nothing of an update when none is known, when turbo is up to date, in a lane, switched off, or when a record cannot be read', () => {
  const p = ranProject();
  const run = (env, ...args) => {
    agree(p.root, { home: env.CLAUDE_CONFIG_DIR });
    return spawnSync(process.execPath, [BIN, 'brief', ...args], { cwd: p.root, encoding: 'utf8', windowsHide: true, env });
  };
  const now = new Date().toISOString();
  // the pair the other cases take one thing away from
  assert.deepEqual(updateLines(run(updateHome().env)), [UPDATE]);
  for (const [why, over] of Object.entries({
    'no look yet': { check: null },
    'a look that found nothing': { check: { checkedAt: now } },
    'the newest is installed': { installed: '0.10.0' },
    'a later one is installed': { installed: '0.11.0' },
    'a file that is no JSON': { check: '{ "latest": "0.10.0"' },
    'a file that is no object': { check: '"0.10.0"' },
    'a latest that is no X.Y.Z': { check: { checkedAt: now, latest: '0.10' } },
    'an installed version that is no X.Y.Z': { installed: 'unknown' },
  })) assert.deepEqual(updateLines(run(updateHome(over).env, '--session-start')), [], why);
  // a look is due in each: none is made
  for (const off of [{ TURBO_LANE: '1' }, { TURBO_BUILD_LANE: '1' }, { TURBO_UPDATE_CHECK: 'off' }, { NODE_TEST_CONTEXT: 'child-v8' }]) {
    const { file, env } = updateHome({ check: { checkedAt: '2026-01-01T00:00:00.000Z', latest: '0.10.0' } });
    const before = fs.readFileSync(file, 'utf8');
    assert.deepEqual(updateLines(run({ ...env, ...off })), [], JSON.stringify(off));
    assert.equal(fs.readFileSync(file, 'utf8'), before, JSON.stringify(off));
  }
});

test('a session start makes the daily look once, detached: the page is there while the look still waits for its answer', async (t) => {
  const p = ranProject();
  const asked = [];
  const server = net.createServer((s) => { asked.push(s); s.on('error', () => {}); });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { for (const s of asked) s.destroy(); server.close(); });
  const { file, env } = updateHome({ check: null });
  agree(p.root, { home: env.CLAUDE_CONFIG_DIR });
  env.TURBO_UPDATE_REPO = `git://127.0.0.1:${server.address().port}/turbo`;
  // this process answers nobody while spawnSync blocks it: a page that waited for the look would never come
  const start = () => spawnSync(process.execPath, [BIN, 'brief', '--session-start'], { cwd: p.root, encoding: 'utf8', windowsHide: true, env, timeout: 60000 });
  assert.deepEqual(updateLines(start()), []);
  const looked = fs.readFileSync(file, 'utf8');
  assert.ok(Date.parse(JSON.parse(looked).checkedAt), looked);
  for (let i = 0; i < 200 && !asked.length; i++) await new Promise((resolve) => { setTimeout(resolve, 100); });
  assert.equal(asked.length, 1, 'the look asks the repository after the page is out');
  start();
  assert.equal(fs.readFileSync(file, 'utf8'), looked, 'the second session of the day makes none');
});
