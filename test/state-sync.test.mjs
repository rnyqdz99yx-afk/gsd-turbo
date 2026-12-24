import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpGitRepo } from './helpers/tmp.mjs';
import { runPhaseCommand } from '../lib/cli-phase.mjs';
import { REAL_CORE as core, NO_REAL_GSD } from './helpers/real-gsd.mjs';
import { readVersion, versionInRange } from '../lib/gsd.mjs';
import { stateSync, trimStateHistory } from '../lib/state-sync.mjs';

const PHASE_REL = '.planning/phases/05-demo';

// A project in the middle of phase 5: four plans, the first two with a SUMMARY.
// before/after: STATE.md lines around the Current Position section (archives, for example); status, activity:
// the values of its Status and Last activity lines.
function fixture({ summaries = 2, plans = 4, before = [], after = [], status = 'Ready to execute', activity = '2026-01-01 — planned' } = {}) {
  const root = tmpGitRepo();
  const dir = path.join(root, PHASE_REL);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'config.json'), '{}\n');
  fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), [
    '# Roadmap: Demo', '', '## Phases', '', '- [ ] **Phase 5: Demo Feature** - the demo', '', '## Phase Details', '',
    '### Phase 5: Demo Feature', '**Goal**: ship the demo', '**Depends on**: Nothing (first phase)', 'Plans:',
    ...Array.from({ length: plans }, (_, i) => `- [ ] 05-0${i + 1}-PLAN.md`), '',
  ].join('\n'));
  fs.writeFileSync(path.join(root, '.planning', 'STATE.md'), [
    '---', "gsd_state_version: '1.0'", 'status: planning', '---', '', '# Project State', '', ...before, '## Current Position', '',
    'Phase: 5 of 5 (Demo Feature)', `Plan: 0 of ${plans} in current phase`, `Status: ${status}`.trimEnd(), `Last activity: ${activity}`, '',
    ...after, '## Session Continuity', '', 'Last session: 2026-01-01', 'Stopped at: planned', 'Resume file: None', '',
  ].join('\n'));
  for (let i = 1; i <= plans; i++) {
    fs.writeFileSync(path.join(dir, `05-0${i}-PLAN.md`), `---\nphase: 05-demo\nplan: 0${i}\nwave: ${i}\ndepends_on: []\nfiles_modified: [src/f${i}.js]\nautonomous: true\n---\n\n# Plan 0${i}\n`);
    if (i <= summaries) fs.writeFileSync(path.join(dir, `05-0${i}-SUMMARY.md`), `---\nphase: 05-demo\nplan: 0${i}\nstatus: complete\n---\n\n# Summary\n`);
  }
  return root;
}

// Answers like gsd-tools 1.16 for the fixture and records every call.
// waves: { planId: wave } (GSD's topological wave; 1 when not given).
function fakeGsd(root, { found = true, waves = {} } = {}) {
  const calls = [];
  const gsd = (args) => {
    calls.push(args);
    const [cmd, sub] = args;
    if (cmd === 'init') return found ? { phase_found: true, phase_dir: `${root.replace(/\\/g, '/')}/${PHASE_REL}`, phase_number: '05', phase_name: 'Demo Feature' } : { phase_found: false, phase_dir: null, phase_number: null };
    if (cmd === 'phase-plan-index') {
      const files = fs.readdirSync(path.join(root, PHASE_REL));
      const plans = files.filter((f) => f.endsWith('-PLAN.md')).sort().map((f) => ({ id: f.slice(0, -8), wave: waves[f.slice(0, -8)] ?? 1, has_summary: files.includes(f.replace('-PLAN.md', '-SUMMARY.md')) }));
      return { phase: sub, plans, incomplete: plans.filter((p) => !p.has_summary).map((p) => p.id) };
    }
    if (cmd === 'state' && sub === 'patch') {
      fs.appendFileSync(path.join(root, '.planning', 'STATE.md'), '<!-- patched -->\n'); // what a real patch would change
      return { updated: ['Plan'], failed: [] };
    }
    if (cmd === 'state') return { recorded: true };
    if (cmd === 'commit') return { committed: true, hash: 'abc1234', reason: 'committed' };
    throw new Error(`unexpected gsd-tools ${args.join(' ')}`);
  };
  return { gsd, calls };
}

async function sync(root, deps, phase = '05') {
  const lines = [];
  const code = await runPhaseCommand('state-sync', [phase], { root, out: (l) => lines.push(l), err: (l) => lines.push(l), deps });
  return { code, lines };
}

test('state-sync names the real position through GSD\'s own state commands: phase, executing, the first plan without a SUMMARY', async () => {
  const root = fixture();
  const { gsd, calls } = fakeGsd(root);
  const r = await sync(root, { gsd, now: new Date(2026, 9, 10, 12) });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [['init', 'execute-phase'], ['phase-plan-index', '05'], ['state', 'patch'], ['state', 'record-session'], ['commit', 'docs(phase-05): record the resume position in STATE.md']]);
  assert.equal(calls[0][2], '5', 'init gets the phase as given; GSD answers with its own token');
  // only the fields STATE.md has (no Current Plan / Total Plans in Phase lines here)
  assert.deepEqual(JSON.parse(calls[2][2]), {
    Phase: '05 (Demo Feature) — EXECUTING',
    Plan: '3 of 4',
    Status: 'Executing Phase 05',
  });
  assert.deepEqual(calls[3].slice(2), ['--stopped-at', 'Phase 05: 2 of 4 plans done; next plan 05-03', '--resume-file', `${PHASE_REL}/05-03-PLAN.md`]);
  assert.deepEqual(calls[4].slice(2), ['--files', '.planning/STATE.md']);
  assert.deepEqual(r.lines, ['STATE.md: phase 05 executing, next plan 05-03 (3 of 4); committed']);
  assert.ok(!calls.some((c) => c[0] === 'state' && ['begin-phase', 'planned-phase', 'advance-plan', 'sync'].includes(c[1])));
});

const resumeFileOf = async (root) => {
  const { gsd, calls } = fakeGsd(root);
  await sync(root, { gsd });
  return calls.find((c) => c[1] === 'record-session').at(-1);
};
const touch = (file, iso) => fs.utimesSync(file, new Date(iso), new Date(iso));

test('state-sync points the resume file at the handoff gsd-pause-work wrote only when it is newer than the newest SUMMARY', async () => {
  const root = fixture();
  const handoff = path.join(root, PHASE_REL, '.continue-here.md');
  fs.writeFileSync(handoff, '# handoff\n');
  for (const s of ['05-01-SUMMARY.md', '05-02-SUMMARY.md']) touch(path.join(root, PHASE_REL, s), '2026-01-02T00:00:00Z');
  touch(handoff, '2026-01-03T00:00:00Z');
  assert.equal(await resumeFileOf(root), `${PHASE_REL}/.continue-here.md`);
  touch(handoff, '2026-01-01T00:00:00Z'); // left over from an earlier pause: plans were summarized since
  assert.equal(await resumeFileOf(root), `${PHASE_REL}/05-03-PLAN.md`);
});

test('state-sync judges committed files by their commit time, not their mtime', async () => {
  const root = fixture();
  const handoff = path.join(root, PHASE_REL, '.continue-here.md');
  fs.writeFileSync(handoff, '# handoff\n');
  const commitAt = (iso, files) => {
    const env = { ...process.env, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso };
    execFileSync('git', ['add', '--', ...files], { cwd: root, env });
    execFileSync('git', ['commit', '-q', '-m', 'x', '--', ...files], { cwd: root, env });
  };
  commitAt('2026-01-01T00:00:00Z', [`${PHASE_REL}/.continue-here.md`]);
  commitAt('2026-01-02T00:00:00Z', [`${PHASE_REL}/05-01-SUMMARY.md`, `${PHASE_REL}/05-02-SUMMARY.md`]);
  touch(handoff, '2026-02-01T00:00:00Z'); // a checkout or an editor touched it later
  assert.equal(await resumeFileOf(root), `${PHASE_REL}/05-03-PLAN.md`);
});

test('state-sync leaves STATE.md alone without plans, with every plan summarized, or without a phase directory', async () => {
  for (const [opts, why] of [[{ plans: 0, summaries: 0 }, 'no plans yet'], [{ summaries: 4 }, 'every plan has a summary'], [{ found: false }, 'phase 5 has no phase directory']]) {
    const root = fixture(opts);
    const { gsd, calls } = fakeGsd(root, opts);
    const r = await sync(root, { gsd }, '5');
    assert.equal(r.code, 0);
    assert.deepEqual(r.lines, [`STATE.md: left as it is (${why})`]);
    assert.ok(!calls.some((c) => c[0] === 'state' || c[0] === 'commit'), why);
  }
});

// GSD's state patch rewrites the first bold field anywhere, else the first plain `Field:` line, else a two-cell
// table row: a field whose first match lies outside Current Position is not sent, and the output names it.
const ARCHIVE_BEFORE = ['## Milestone v1', '', 'Status: shipped', '| Current Plan | 7 |', ''];
const ARCHIVE_AFTER = ['## Archive', '', '**Phase:** 3 — COMPLETE', '```', 'Last activity: 2025-01-01', '```', ''];

test('state-sync sends only the fields whose first match (bold, then plain, then a table row) lies inside Current Position', async () => {
  const root = fixture({ before: ARCHIVE_BEFORE, after: ARCHIVE_AFTER });
  const { gsd, calls } = fakeGsd(root);
  const r = await sync(root, { gsd, now: new Date(2026, 9, 10, 12) });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.deepEqual(JSON.parse(calls.find((c) => c[1] === 'patch')[2]), { Plan: '3 of 4' });
  assert.deepEqual(r.lines, ['STATE.md: phase 05 executing, next plan 05-03 (3 of 4); committed; not written, their first match lies outside Current Position: Phase, Current Plan, Status']);
});

// begin-phase must take its first-run branch for a phase whose execution never started
test('state-sync does nothing before execution started (no SUMMARY, step gates-off not done); gates-off done is enough', async () => {
  const root = fixture({ summaries: 0 });
  let { gsd, calls } = fakeGsd(root);
  let r = await sync(root, { gsd });
  assert.equal(r.code, 0);
  assert.deepEqual(r.lines, ['STATE.md: left as it is (execution of phase 05 has not started: no plan has a SUMMARY and step gates-off is not done)']);
  assert.ok(!calls.some((c) => c[0] === 'state' || c[0] === 'commit'));
  fs.mkdirSync(path.join(root, '.planning', 'turbo', 'run'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'turbo', 'run', 'phase-p5.json'), JSON.stringify({ phase: '5', done: ['freshness', 'discuss', 'prologue', 'plan', 'gates-off'] }));
  ({ gsd, calls } = fakeGsd(root));
  r = await sync(root, { gsd });
  assert.deepEqual(r.lines, ['STATE.md: phase 05 executing, next plan 05-01 (1 of 4); committed']);
});

// A stop must never turn into a failure, nor leave a dirty tree that blocks the next /turbo-autonomous.
test('state-sync is best effort: a failing GSD command or commit is a warning with exit 0, and STATE.md gets its bytes back', async () => {
  const cases = [
    ['a failed commit', (args, gsd) => (args[0] === 'commit' ? { committed: false, hash: null, reason: 'staging_failed' } : gsd(args)), /^warn: state-sync: gsd-tools commit: staging_failed; STATE\.md was put back as it was$/],
    ['a throwing record-session', (args, gsd) => { if (args[1] === 'record-session') throw new Error('gsd-tools state record-session failed: boom'); return gsd(args); }, /^warn: state-sync: gsd-tools state record-session failed: boom; STATE\.md was put back as it was$/],
    ['a patch error', (args, gsd) => (args[1] === 'patch' ? { error: 'STATE.md not found' } : gsd(args)), /^warn: state-sync: gsd-tools state patch: STATE\.md not found; STATE\.md was put back as it was$/],
    ['a failing init', (args, gsd) => (args[0] === 'init' ? { error: 'no roadmap' } : gsd(args)), /^warn: state-sync: gsd-tools init execute-phase: no roadmap$/],
  ];
  for (const [name, wrap, line] of cases) {
    const root = fixture();
    const before = fs.readFileSync(path.join(root, '.planning', 'STATE.md'));
    const { gsd } = fakeGsd(root);
    const r = await sync(root, { gsd: (args) => wrap(args, gsd) });
    assert.equal(r.code, 0, name);
    assert.match(r.lines.at(-1), line, name);
    assert.ok(fs.readFileSync(path.join(root, '.planning', 'STATE.md')).equals(before), name);
  }
  // commit_docs off: GSD skips the commit on purpose; the synced STATE.md stays
  const root = fixture();
  const { gsd } = fakeGsd(root);
  const r = await sync(root, { gsd: (args) => (args[0] === 'commit' ? { committed: false, skipped: true, reason: 'skipped_commit_docs_false' } : gsd(args)) });
  assert.deepEqual(r.lines, ['STATE.md: phase 05 executing, next plan 05-03 (3 of 4); skipped_commit_docs_false']);
  assert.match(fs.readFileSync(path.join(root, '.planning', 'STATE.md'), 'utf8'), /<!-- patched -->/);
});

// Stage 6 L2 (spec §5.4): one records commit per turbo step; state-sync then leaves its write to that commit.
test('state-sync --no-commit writes STATE.md through GSD\'s state commands and leaves the commit to the step\'s records commit', async () => {
  const root = fixture();
  const { gsd, calls } = fakeGsd(root);
  const lines = [];
  const run = (args, deps) => runPhaseCommand('state-sync', args, { root, out: (l) => lines.push(l), err: (l) => lines.push(l), deps });
  assert.equal(await run(['05', '--no-commit'], { gsd }), 0);
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [['init', 'execute-phase'], ['phase-plan-index', '05'], ['state', 'patch'], ['state', 'record-session']]);
  assert.equal(lines.at(-1), 'STATE.md: phase 05 executing, next plan 05-03 (3 of 4); not committed (--no-commit)');
  assert.match(fs.readFileSync(path.join(root, '.planning', 'STATE.md'), 'utf8'), /<!-- patched -->/, 'the written STATE.md stays for the records commit');
  // a failing state command still puts STATE.md's bytes back
  const again = fixture();
  const before = fs.readFileSync(path.join(again, '.planning', 'STATE.md'));
  const fake = fakeGsd(again);
  const out = [];
  const code = await runPhaseCommand('state-sync', ['05', '--no-commit'], { root: again, out: (l) => out.push(l), err: (l) => out.push(l), deps: { gsd: (args) => { if (args[1] === 'record-session') throw new Error('boom'); return fake.gsd(args); } } });
  assert.equal(code, 0);
  assert.match(out.at(-1), /^warn: state-sync: boom; STATE\.md was put back as it was$/);
  assert.ok(fs.readFileSync(path.join(again, '.planning', 'STATE.md')).equals(before));
});

// Against the installed GSD core when it is the tested version (skipped elsewhere): the position state-sync
// writes survives the begin-phase call every execute-phase run starts with, and undoes planned-phase's flip.
const SKIP = { skip: NO_REAL_GSD };
const stateOf = (root) => fs.readFileSync(path.join(root, '.planning', 'STATE.md'), 'utf8');
function committedFixture(opts) {
  const root = fixture(opts);
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', ['commit', '-q', '-m', 'fixture'], { cwd: root });
  return {
    root,
    tool: (...args) => execFileSync(process.execPath, [path.join(core, 'bin', 'gsd-tools.cjs'), ...args, '--cwd', root], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
    position: () => /## Current Position\r?\n\r?\n([\s\S]*?)\r?\n\r?\n/.exec(stateOf(root))[1].split(/\r?\n/),
  };
}

test('state-sync with the installed GSD 1.16 and a held index.lock: a warning, exit 0, STATE.md and the tree as they were', SKIP, async () => {
  const { root } = committedFixture();
  const before = fs.readFileSync(path.join(root, '.planning', 'STATE.md'));
  const lock = path.join(root, '.git', 'index.lock');
  fs.writeFileSync(lock, '');
  let r;
  try {
    r = await sync(root, {});
  } finally {
    fs.rmSync(lock, { force: true });
  }
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.match(r.lines.at(-1), /^warn: state-sync: .*STATE\.md was put back as it was$/);
  assert.ok(fs.readFileSync(path.join(root, '.planning', 'STATE.md')).equals(before));
  assert.equal(execFileSync('git', ['status', '--porcelain', '--', '.planning/STATE.md'], { cwd: root, encoding: 'utf8' }), '');
});

test('state-sync with the installed GSD 1.16 leaves archive lines outside Current Position alone', SKIP, async () => {
  const { root, position } = committedFixture({ before: ARCHIVE_BEFORE, after: ARCHIVE_AFTER });
  const r = await sync(root, {});
  assert.equal(r.code, 0, r.lines.join('\n'));
  const state = stateOf(root);
  for (const line of [...ARCHIVE_BEFORE, ...ARCHIVE_AFTER].filter(Boolean)) assert.ok(state.split(/\r?\n/).includes(line), line);
  assert.deepEqual(position().slice(0, 3), ['Phase: 5 of 5 (Demo Feature)', 'Plan: 3 of 4', 'Status: Ready to execute']);
});

test('state-sync with the installed GSD 1.16: begin-phase keeps the synced plan; planned-phase\'s flip is undone', SKIP, async () => {
  const { root, tool, position } = committedFixture();
  tool('state', 'begin-phase', '--phase', '05', '--name', 'Demo Feature', '--plans', '4');
  // GSD before 1.18 resets a mid-phase begin-phase to plan 1; 1.18 (#4945) starts at the first plan without a summary
  const firstPlan = versionInRange(readVersion(core) || '', '>=1.18.0') ? 'Plan: 3 of 4' : 'Plan: 1 of 4';
  assert.equal(position()[1], firstPlan, 'what a first begin-phase leaves mid-phase');
  let r = await sync(root, {});
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.deepEqual(position().slice(0, 3), ['Phase: 05 (Demo Feature) — EXECUTING', 'Plan: 3 of 4', 'Status: Executing Phase 05']);
  const state = fs.readFileSync(path.join(root, '.planning', 'STATE.md'), 'utf8');
  assert.match(state, /^status: executing$/m);
  assert.match(state, /^Stopped at: Phase 05: 2 of 4 plans done; next plan 05-03$/m);
  assert.match(state, /^Resume file: \.planning\/phases\/05-demo\/05-03-PLAN\.md$/m);
  assert.equal(execFileSync('git', ['status', '--porcelain', '--', '.planning/STATE.md'], { cwd: root, encoding: 'utf8' }), '', 'committed');
  tool('state', 'begin-phase', '--phase', '05', '--name', 'Demo Feature', '--plans', '4');
  assert.deepEqual(position().slice(0, 3), ['Phase: 05 (Demo Feature) — EXECUTING', 'Plan: 3 of 4', 'Status: Executing Phase 05'], 'the resume branch keeps the plan');
  tool('state', 'planned-phase', '--phase', '05', '--name', 'Demo Feature', '--plans', '4');
  assert.equal(position()[0], 'Phase: 05 (Demo Feature) — READY TO EXECUTE');
  r = await sync(root, {});
  assert.deepEqual(position().slice(0, 3), ['Phase: 05 (Demo Feature) — EXECUTING', 'Plan: 3 of 4', 'Status: Executing Phase 05']);
});

// The owner's (or a controller's) words in Status and Last activity are not state-sync's to replace: it sends
// no Last activity, and keeps a Status text first with GSD's resume marker at its end, where advance-plan and
// planned-phase leave the text alone and begin-phase still finds the marker.
const OWNER_STATUS = 'Owner ruling: hold the release until the review; build 5 is the one to ship';
const OWNER_ACTIVITY = '2026-01-02 — plan 05-02 done; the release waits for the review';
const patchOf = (calls) => JSON.parse(calls.find((c) => c[1] === 'patch')[2]);

test('state-sync never sends Last activity, and keeps the owner\'s Status text with the marker at its end', async () => {
  for (const [status, want] of [
    ['Ready to execute', 'Executing Phase 05'],
    ['', 'Executing Phase 05'],
    ['Phase complete — ready for verification', 'Executing Phase 05'],
    [OWNER_STATUS, `${OWNER_STATUS} (Executing Phase 05)`],
    [`${OWNER_STATUS} (Executing Phase 04)`, `${OWNER_STATUS} (Executing Phase 05)`],
    [`${OWNER_STATUS} (Executing Phase 05)`, undefined],
    [`Executing Phase 05 — ${OWNER_STATUS}`, `${OWNER_STATUS} (Executing Phase 05)`],
    ['Paused', 'Executing Phase 05'],
    ['Active', 'Executing Phase 05'],
    ['unknown', 'Executing Phase 05'],
    ['All phases complete', 'Executing Phase 05'],
    ['v1.0 milestone complete', 'Executing Phase 05'],
    ['Paused (Executing Phase 04)', 'Executing Phase 05'],
    ['Executing Phase 05', undefined],
  ]) {
    const root = fixture({ status, activity: OWNER_ACTIVITY });
    const { gsd, calls } = fakeGsd(root);
    const r = await sync(root, { gsd });
    assert.equal(r.code, 0, r.lines.join('\n'));
    const patch = patchOf(calls);
    assert.equal(patch.Status, want, status);
    assert.ok(!('Last activity' in patch), status);
    assert.deepEqual(patch.Plan, '3 of 4', status);
  }
});

test('state-sync with the installed GSD 1.16 keeps the owner\'s Status and Last activity text, and begin-phase still keeps the plan', SKIP, async () => {
  const { root, tool, position } = committedFixture({ status: OWNER_STATUS, activity: OWNER_ACTIVITY });
  const r = await sync(root, {});
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.deepEqual(position().slice(0, 4), ['Phase: 05 (Demo Feature) — EXECUTING', 'Plan: 3 of 4', `Status: ${OWNER_STATUS} (Executing Phase 05)`, `Last activity: ${OWNER_ACTIVITY}`]);
  tool('state', 'begin-phase', '--phase', '05', '--name', 'Demo Feature', '--plans', '4');
  assert.equal(position()[1], 'Plan: 3 of 4', 'the resume branch keeps the plan');
});

// GSD's begin-phase writes `Status: Executing Phase <N>` and `Last activity: <date> — Phase <N> execution
// started|resumed (wave continue)` on every run, over the owner's text (state-sync up to 0.3.1 wrote
// `… stopped; next plan <id>`). state-sync takes the text back from the newest commit of STATE.md without them.
const setLines = (root, lines) => {
  const file = path.join(root, '.planning', 'STATE.md');
  let s = fs.readFileSync(file, 'utf8');
  for (const [field, value] of Object.entries(lines)) s = s.replace(new RegExp(`^${field}:.*$`, 'm'), `${field}: ${value}`);
  fs.writeFileSync(file, s);
};
const commitAll = (root, msg) => {
  execFileSync('git', ['add', '-A'], { cwd: root });
  execFileSync('git', ['commit', '-q', '-m', msg], { cwd: root });
};
const BEGUN = { Status: 'Executing Phase 05', 'Last activity': '2026-01-03 — Phase 05 execution resumed (wave continue)' };

test('state-sync takes the owner\'s Status and Last activity text back from the newest commit without begin-phase\'s lines', async () => {
  for (const shape of ['uncommitted', 'committed', 'old state-sync']) {
    const root = fixture({ status: OWNER_STATUS, activity: OWNER_ACTIVITY });
    commitAll(root, 'owner text');
    if (shape === 'old state-sync') {
      setLines(root, { Status: 'Executing Phase 05', 'Last activity': '2026-01-02 — Phase 05 stopped; next plan 05-03' });
      commitAll(root, 'state-sync 0.3.1');
    }
    setLines(root, BEGUN);
    if (shape !== 'uncommitted') commitAll(root, 'begin-phase, then a plan');
    const { gsd, calls } = fakeGsd(root);
    const r = await sync(root, { gsd });
    assert.equal(r.code, 0, r.lines.join('\n'));
    const patch = patchOf(calls);
    assert.equal(patch.Status, `${OWNER_STATUS} (Executing Phase 05)`, shape);
    assert.equal(patch['Last activity'], OWNER_ACTIVITY, shape);
    assert.deepEqual(r.lines, ['STATE.md: phase 05 executing, next plan 05-03 (3 of 4); committed; put back the text begin-phase replaced: Status, Last activity'], shape);
  }
});

test('state-sync without a commit of the owner\'s text leaves begin-phase\'s lines as they are', async () => {
  const root = fixture({ status: BEGUN.Status, activity: BEGUN['Last activity'] });
  commitAll(root, 'begun');
  const { gsd, calls } = fakeGsd(root);
  const r = await sync(root, { gsd });
  assert.equal(r.code, 0, r.lines.join('\n'));
  const patch = patchOf(calls);
  assert.ok(!('Status' in patch) && !('Last activity' in patch), JSON.stringify(patch));
  assert.deepEqual(r.lines, ['STATE.md: phase 05 executing, next plan 05-03 (3 of 4); committed']);
});

test('state-sync with the installed GSD 1.16 puts back the owner\'s text after begin-phase replaced it, and keeps the plan', SKIP, async () => {
  const { root, tool, position } = committedFixture({ status: OWNER_STATUS, activity: OWNER_ACTIVITY });
  let r = await sync(root, {});
  assert.equal(r.code, 0, r.lines.join('\n'));
  tool('state', 'begin-phase', '--phase', '05', '--name', 'Demo Feature', '--plans', '4');
  assert.equal(position()[2], 'Status: Executing Phase 05', 'begin-phase replaced the text');
  r = await sync(root, {});
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.deepEqual(position().slice(0, 4), ['Phase: 05 (Demo Feature) — EXECUTING', 'Plan: 3 of 4', `Status: ${OWNER_STATUS} (Executing Phase 05)`, `Last activity: ${OWNER_ACTIVITY}`]);
  assert.equal(execFileSync('git', ['status', '--porcelain', '--', '.planning/STATE.md'], { cwd: root, encoding: 'utf8' }), '', 'committed');
});

// A re-run of execute-phase on a phase whose plans all have a SUMMARY (final-gate's re-verification, for
// example) runs begin-phase's first-run branch: Plan 1 of N, the phase EXECUTING, begin-phase's Status and
// Last activity. state-sync puts the position and the owner's text back.
const FIRST_RUN = { Phase: '05 (Demo Feature) — EXECUTING', Plan: '1 of 4', Status: 'Executing Phase 05', 'Last activity': '2026-01-03 — Phase 05 execution started' };
function summarizedFixture() {
  const root = fixture({ summaries: 4, status: OWNER_STATUS, activity: OWNER_ACTIVITY });
  setLines(root, { Plan: '4 of 4' });
  commitAll(root, 'every plan summarized');
  return root;
}

test('state-sync with every plan summarized puts back the position and the text begin-phase reset, without a session record', async () => {
  const root = summarizedFixture();
  setLines(root, FIRST_RUN);
  const { gsd, calls } = fakeGsd(root);
  const r = await sync(root, { gsd });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.deepEqual(calls.map((c) => c.slice(0, 2)), [['init', 'execute-phase'], ['phase-plan-index', '05'], ['state', 'patch'], ['commit', 'docs(phase-05): put back the STATE.md position that begin-phase reset']]);
  assert.deepEqual(patchOf(calls), { Plan: '4 of 4', Status: OWNER_STATUS, 'Last activity': OWNER_ACTIVITY });
  assert.deepEqual(r.lines, ['STATE.md: every plan of phase 05 has a summary; put back what begin-phase reset: Plan, Status, Last activity; committed']);
});

test('state-sync with every plan summarized and begin-phase\'s Status but no earlier commit puts the plan back and reads ready for verification', async () => {
  const root = fixture({ summaries: 4, status: FIRST_RUN.Status, activity: FIRST_RUN['Last activity'] });
  setLines(root, { Plan: FIRST_RUN.Plan });
  const { gsd, calls } = fakeGsd(root);
  const r = await sync(root, { gsd });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.deepEqual(patchOf(calls), { Plan: '4 of 4', Status: 'Phase complete — ready for verification' });
  assert.deepEqual(r.lines, ['STATE.md: every plan of phase 05 has a summary; put back what begin-phase reset: Plan, Status; committed']);
});

test('state-sync with the installed GSD 1.16 puts back the position after begin-phase ran on a phase with every plan summarized', SKIP, async () => {
  const root = summarizedFixture();
  const tool = (...args) => execFileSync(process.execPath, [path.join(core, 'bin', 'gsd-tools.cjs'), ...args, '--cwd', root], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const position = () => /## Current Position\r?\n\r?\n([\s\S]*?)\r?\n\r?\n/.exec(stateOf(root))[1].split(/\r?\n/);
  const was = position();
  tool('state', 'begin-phase', '--phase', '05', '--name', 'Demo Feature', '--plans', '4');
  assert.equal(position()[1], 'Plan: 1 of 4', 'begin-phase reset the plan');
  const r = await sync(root, {});
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.deepEqual(position().slice(1), was.slice(1));
  assert.equal(position()[0], 'Phase: 05 (Demo Feature) — EXECUTING', 'the phase line stays as begin-phase wrote it');
  assert.doesNotMatch(stateOf(root), /^current_plan: 1$/m, 'begin-phase\'s plan is gone from the frontmatter too');
  assert.equal(execFileSync('git', ['status', '--porcelain', '--', '.planning/STATE.md'], { cwd: root, encoding: 'utf8' }), '', 'committed');
});

// The next plan is the open plan of the lowest wave (GSD's waves follow depends_on), not the lowest number;
// its place is the count of plans done plus one.
test('state-sync names the open plan of the lowest wave as the next plan, at the count of plans done plus one', async () => {
  const root = fixture();
  const { gsd, calls } = fakeGsd(root, { waves: { '05-03': 3, '05-04': 2 } });
  const r = await sync(root, { gsd });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.equal(patchOf(calls).Plan, '3 of 4');
  assert.deepEqual(calls.find((c) => c[1] === 'record-session').slice(2), ['--stopped-at', 'Phase 05: 2 of 4 plans done; next plan 05-04', '--resume-file', `${PHASE_REL}/05-04-PLAN.md`]);
  assert.deepEqual(r.lines, ['STATE.md: phase 05 executing, next plan 05-04 (3 of 4); committed']);
});

test('state-sync does not put back a Last activity that GSD wrote itself', async () => {
  const root = fixture({ status: OWNER_STATUS, activity: '2026-01-01 — Phase 04 marked complete' });
  commitAll(root, 'phase 4 closed by GSD');
  setLines(root, BEGUN);
  const { gsd, calls } = fakeGsd(root);
  const r = await sync(root, { gsd });
  assert.ok(!('Last activity' in patchOf(calls)), JSON.stringify(patchOf(calls)));
  assert.deepEqual(r.lines, ['STATE.md: phase 05 executing, next plan 05-03 (3 of 4); committed; put back the text begin-phase replaced: Status']);
});

test('state-sync takes each field from the newest commit where that field is not begin-phase\'s: newer owner text wins', async () => {
  const root = fixture({ status: OWNER_STATUS, activity: OWNER_ACTIVITY });
  commitAll(root, 'owner text before the phase');
  setLines(root, BEGUN);
  commitAll(root, 'begin-phase');
  setLines(root, { Status: 'Owner: ship after the review' }); // Last activity still begin-phase's
  commitAll(root, 'the owner writes a new Status');
  setLines(root, { Status: BEGUN.Status });
  const { gsd, calls } = fakeGsd(root);
  const r = await sync(root, { gsd });
  assert.equal(r.code, 0, r.lines.join('\n'));
  const patch = patchOf(calls);
  assert.equal(patch.Status, 'Owner: ship after the review (Executing Phase 05)');
  assert.equal(patch['Last activity'], OWNER_ACTIVITY);
});

// The real lifecycle with the installed GSD 1.16: planned-phase's text, begin-phase's first run, a SUMMARY and
// advance-plan per plan (the last sets `Phase complete — ready for verification`), then a re-run of
// execute-phase (final-gate's) runs begin-phase again on the summarized phase.
function lifecycle({ ownerAfter } = {}) {
  const { root, tool, position } = committedFixture({ summaries: 0, status: OWNER_STATUS, activity: OWNER_ACTIVITY });
  tool('state', 'begin-phase', '--phase', '05', '--name', 'Demo Feature', '--plans', '4');
  commitAll(root, 'begin-phase');
  for (let i = 1; i <= 4; i++) {
    fs.writeFileSync(path.join(root, PHASE_REL, `05-0${i}-SUMMARY.md`), `---\nphase: 05-demo\nplan: 0${i}\nstatus: complete\n---\n\n# Summary\n`);
    tool('state', 'advance-plan');
    commitAll(root, `plan ${i}`);
  }
  if (ownerAfter) {
    setLines(root, { Status: ownerAfter });
    commitAll(root, 'the owner writes a new Status');
  }
  tool('state', 'begin-phase', '--phase', '05', '--name', 'Demo Feature', '--plans', '4');
  return { root, position };
}

test('state-sync with the installed GSD 1.16 after a re-run of begin-phase on a summarized phase: ready for verification, never back to before execution', SKIP, async () => {
  const { root, position } = lifecycle();
  assert.equal(position()[1], 'Plan: 1 of 4', 'begin-phase reset the plan');
  let r = await sync(root, {});
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.deepEqual(position().slice(0, 4), ['Phase: 05 (Demo Feature) — EXECUTING', 'Plan: 4 of 4', 'Status: Phase complete — ready for verification', `Last activity: ${OWNER_ACTIVITY}`]);
  assert.match(stateOf(root), /^status: verifying$/m);
  assert.equal(execFileSync('git', ['status', '--porcelain', '--', '.planning/STATE.md'], { cwd: root, encoding: 'utf8' }), '', 'committed');
  r = await sync(root, {});
  assert.deepEqual(r.lines, ['STATE.md: left as it is (every plan has a summary)']);
});

test('state-sync with the installed GSD 1.16 keeps the Status the owner wrote after execution when begin-phase ran again', SKIP, async () => {
  const { root, position } = lifecycle({ ownerAfter: 'Owner: ship after the review' });
  const r = await sync(root, {});
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.deepEqual(position().slice(1, 3), ['Plan: 4 of 4', 'Status: Owner: ship after the review']);
});

test('state-sync names only the fields it changed: a GSD Status in the older commit is nothing to put back', async () => {
  const root = fixture({ activity: OWNER_ACTIVITY }); // Status: Ready to execute
  commitAll(root, 'planned');
  setLines(root, { Status: BEGUN.Status });
  const { gsd, calls } = fakeGsd(root);
  const r = await sync(root, { gsd });
  assert.ok(!('Status' in patchOf(calls)), JSON.stringify(patchOf(calls)));
  assert.deepEqual(r.lines, ['STATE.md: phase 05 executing, next plan 05-03 (3 of 4); committed']);
});

test('state-sync with every plan summarized keeps the Status HEAD had when begin-phase had not written it, even one GSD wrote', async () => {
  const root = fixture({ summaries: 4, status: 'Verifying Phase 05', activity: OWNER_ACTIVITY });
  setLines(root, { Plan: '4 of 4' });
  commitAll(root, 'verifying');
  setLines(root, FIRST_RUN);
  const { gsd, calls } = fakeGsd(root);
  const r = await sync(root, { gsd });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.equal(patchOf(calls).Status, 'Verifying Phase 05');
});

test('state-sync puts back an owner\'s Last activity that only starts like GSD\'s phase-complete note', async () => {
  for (const [activity, back] of [['2026-01-01 — Phase 5 complete, waiting for the partner', true], ['2026-01-01 — Phase 4 complete, transitioned to Phase 5', false], ['2026-01-01 — Phase 4 complete', false]]) {
    const root = fixture({ status: OWNER_STATUS, activity });
    commitAll(root, 'before');
    setLines(root, BEGUN);
    const { gsd, calls } = fakeGsd(root);
    await sync(root, { gsd });
    assert.equal(patchOf(calls)['Last activity'], back ? activity : undefined, activity);
  }
});

// --- Stage 6 §5.4: the STATE.md budget ---
const rowsOf = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const HISTORY_SUB = ['### ▶ Resume point 2026-01-02 — history', '', ...rowsOf(30, (i) => `- 2026-01-02 step ${i}: ${'x'.repeat(80)}`), ''];
const PROTECTED_PARTS = {
  reference: ['## Project Reference', '', 'See: .planning/PROJECT.md (updated 2026-01-01)', '', '**Core value:** the demo works', ''],
  position: ['## Current Position', '', 'Phase: 5 of 5 (Demo Feature)', 'Plan: 0 of 4 in current phase', 'Status: Ready to execute', 'Last activity: 2026-01-01 — planned', ''],
  resume: ['### ▶ Resume point 2026-01-03', '', 'Next: plan 05-03', ''],
  decisions: ['### Decisions', '', ...rowsOf(20, (i) => `- D-${i}: decided ${'y'.repeat(80)}`), ''],
  todos: ['### Pending Todos', '', '- none', ''],
  blockers: ['### Blockers/Concerns', '', '- none', ''],
  session: ['## Session Continuity', '', 'Last session: 2026-01-01', 'Stopped at: planned', 'Resume file: None', ''],
};
// A big STATE.md of GSD's template shape with hand-written history under Current Position.
function bigState({ metrics = 150, quick = 100 } = {}) {
  return [
    '---', "gsd_state_version: '1.0'", 'status: executing', '---', '', '# Project State', '',
    ...PROTECTED_PARTS.reference, ...PROTECTED_PARTS.position, ...HISTORY_SUB, ...PROTECTED_PARTS.resume,
    '## Performance Metrics', '', '**Velocity:**', '- Total plans completed: 150', '- Average duration: 12 min', '',
    '| Phase | Plans | Total | Avg/Plan |', '|-------|-------|-------|----------|', ...rowsOf(metrics, (i) => `| Phase ${i} | 4 plans | 48 min | 12 min |`), '',
    '## Accumulated Context', '', ...PROTECTED_PARTS.decisions,
    '### Quick Tasks Completed', '', '| # | Description | Date |', '|---|-------------|------|', ...rowsOf(quick, (i) => `| ${i} | quick task number ${i} | 2026-01-01 |`), '',
    ...PROTECTED_PARTS.todos, ...PROTECTED_PARTS.blockers, ...PROTECTED_PARTS.session,
  ].join('\n');
}
const KB = 1024;
const POINTER = '_Older entries moved to STATE-ARCHIVE.md by turbo state-sync (2026-01-05)._';
// a part of the text, from its first line up to the next h2/h3 heading
const part = (text, first) => {
  const lines = text.split('\n');
  const at = lines.indexOf(first);
  if (at < 0) return null;
  let end = at + 1;
  while (end < lines.length && !/^#{2,3} /.test(lines[end])) end++;
  return lines.slice(at, end).join('\n');
};
const protectedOf = (text) => [...Object.values(PROTECTED_PARTS).map((p) => part(text, p[0])), text.slice(0, text.indexOf('### ▶ Resume point 2026-01-02'))];

test('trimStateHistory leaves a STATE.md within its budget untouched', () => {
  const text = bigState();
  const r = trimStateHistory(text, { budgetKb: Math.ceil(Buffer.byteLength(text) / KB), date: '2026-01-05' });
  assert.deepEqual([r.moved, r.text, r.over, r.archive], [[], text, false, '']);
});

// a Windows checkout: CR LF on disk, LF in the commit
test('a CRLF checkout is within the budget when its committed bytes are', () => {
  const text = bigState();
  const crlf = text.replace(/\n/g, '\r\n');
  const budgetKb = Math.ceil(Buffer.byteLength(text) / KB);
  assert.ok(Buffer.byteLength(crlf) > budgetKb * KB, 'over it on disk');
  const r = trimStateHistory(crlf, { budgetKb, date: '2026-01-05' });
  assert.deepEqual([r.moved, r.text === crlf, r.over, r.before], [[], true, false, Buffer.byteLength(text)]);
});

test('over budget: history sections trimmed largest first until within budget; protected sections byte-identical; table headers and Velocity lines kept', () => {
  const text = bigState();
  const size = Buffer.byteLength(text);
  const r = trimStateHistory(text, { budgetKb: 9, date: '2026-01-05' });
  assert.ok(size > 9 * KB, String(size));
  assert.deepEqual(r.moved, ['Performance Metrics', 'Quick Tasks Completed']);
  assert.ok(r.after <= 9 * KB && r.after === Buffer.byteLength(r.text), String(r.after));
  assert.equal(r.before, size);
  assert.equal(r.over, false);
  assert.equal(part(r.text, HISTORY_SUB[0]), part(text, HISTORY_SUB[0]), 'the history subsection is not needed yet');
  assert.deepEqual(protectedOf(r.text), protectedOf(text));
  for (const keep of ['**Velocity:**', '- Total plans completed: 150', '| Phase | Plans | Total | Avg/Plan |', '|-------|-------|-------|----------|', '| # | Description | Date |', '|---|-------------|------|']) assert.ok(r.text.split('\n').includes(keep), keep);
  assert.ok(!r.text.includes('| Phase 3 | 4 plans'));
  assert.equal(r.text.split('\n').filter((l) => l === POINTER).length, 2);
  // a smaller budget: the history subsection goes too, still one pointer per heading
  const small = trimStateHistory(text, { budgetKb: 4, date: '2026-01-05' });
  assert.deepEqual(small.moved, ['Performance Metrics', 'Quick Tasks Completed', '▶ Resume point 2026-01-02 — history']);
  assert.deepEqual(part(small.text, HISTORY_SUB[0]).split('\n'), [HISTORY_SUB[0], '', POINTER, '']);
  assert.deepEqual(protectedOf(small.text), protectedOf(text));
  assert.equal(small.text.split('\n').filter((l) => l === POINTER).length, 3);
});

test('a second trim changes nothing; protected content alone over budget leaves over true and changes nothing protected', () => {
  const text = bigState();
  const once = trimStateHistory(text, { budgetKb: 9, date: '2026-01-05' });
  const twice = trimStateHistory(once.text, { budgetKb: 9, date: '2026-01-06', archiveText: once.archive });
  assert.deepEqual([twice.text, twice.moved, twice.archive], [once.text, [], once.archive]);
  // a budget the protected sections alone exceed: every history section goes, over stays true
  const tiny = trimStateHistory(text, { budgetKb: 2, date: '2026-01-05' });
  assert.equal(tiny.over, true);
  assert.equal(tiny.moved.length, 3);
  assert.deepEqual(protectedOf(tiny.text), protectedOf(text));
  const again = trimStateHistory(tiny.text, { budgetKb: 2, date: '2026-01-06', archiveText: tiny.archive });
  assert.deepEqual([again.text, again.moved, again.over], [tiny.text, [], true]);
});

test('a heading that starts with a protected name or speaks of decisions is never trimmed, whatever words follow', () => {
  const rows = (n) => rowsOf(n, (i) => `- entry ${i}: ${'w'.repeat(90)}`);
  const kept = [
    ['## Current Position — history', '', ...rows(20), ''],
    ['### Decisions (archived 2026-01)', '', ...rows(20), ''],
    ['## Журнал решений', '', ...rows(20), ''],
  ];
  const text = ['# Project State', '', ...kept.flat(), '## Session Log', '', ...rows(40), ''].join('\n');
  const r = trimStateHistory(text, { budgetKb: 4, date: '2026-01-05' });
  assert.deepEqual(r.moved, ['Session Log']);
  for (const k of kept) assert.equal(part(r.text, k[0]), part(text, k[0]), k[0]);
});

test('the archive: GSD\'s header once, then one dated block per trim with each moved section', () => {
  const text = bigState();
  const r = trimStateHistory(text, { budgetKb: 9, date: '2026-01-05' });
  const head = '# STATE Archive\n\nPruned entries from STATE.md. Recoverable but no longer loaded into agent context.\n\n';
  assert.ok(r.archive.startsWith(head + '## Trimmed 2026-01-05 by turbo state-sync (STATE.md budget 9 KB)\n\n### Performance Metrics\n\n| Phase | Plans | Total | Avg/Plan |\n|-------|-------|-------|----------|\n| Phase 0 | 4 plans'), r.archive.slice(0, 400));
  assert.ok(r.archive.includes('\n### Quick Tasks Completed\n\n| # | Description | Date |\n'));
  // a later trim appends its block under the same header
  const grown = bigState().replace('| Phase 0 | 4 plans', '| Phase 0 | 4 plans');
  const later = trimStateHistory(grown, { budgetKb: 9, date: '2026-01-07', archiveText: r.archive });
  assert.ok(later.archive.startsWith(r.archive));
  assert.equal(later.archive.split(head).length, 2, 'the header once');
  assert.ok(later.archive.includes('## Trimmed 2026-01-07 by turbo state-sync (STATE.md budget 9 KB)'));
});

// the fixture's STATE.md with a Performance Metrics table that puts it over 16 KB
const overBudget = () => ['## Performance Metrics', '', '| Phase | Plans | Total | Avg/Plan |', '|-------|-------|-------|----------|', ...rowsOf(600, (i) => `| Phase ${i} | 4 plans | 48 min | 12 min |`), ''];

test('state-sync with a budget trims STATE.md in the same GSD commit as the position, with STATE-ARCHIVE.md', async () => {
  const root = fixture({ after: overBudget() });
  const stateFile = path.join(root, '.planning', 'STATE.md');
  assert.ok(fs.statSync(stateFile).size > 16 * KB);
  const { gsd, calls } = fakeGsd(root);
  const r = await sync(root, { gsd, now: new Date(2026, 0, 5, 12) });
  assert.equal(r.code, 0, r.lines.join('\n'));
  assert.deepEqual(calls.at(-1), ['commit', 'docs(phase-05): record the resume position in STATE.md', '--files', '.planning/STATE.md', '.planning/STATE-ARCHIVE.md']);
  assert.ok(fs.statSync(stateFile).size <= 16 * KB);
  assert.match(fs.readFileSync(path.join(root, '.planning', 'STATE-ARCHIVE.md'), 'utf8'), /^# STATE Archive\n/);
  assert.ok(r.lines.some((l) => /^STATE\.md: history trimmed to stay within 16 KB \(Performance Metrics\): \d+ → \d+ KB$/.test(l)), r.lines.join('\n'));
  // nothing to sync (no plans yet): a commit of its own
  const lone = fixture({ plans: 0, after: overBudget() });
  const g2 = fakeGsd(lone);
  await sync(lone, { gsd: g2.gsd, now: new Date(2026, 0, 5, 12) });
  assert.deepEqual(g2.calls.at(-1), ['commit', 'docs(state): keep STATE.md within its 16 KB budget', '--files', '.planning/STATE.md', '.planning/STATE-ARCHIVE.md']);
  // a failing commit puts both files' bytes back
  const bad = fixture({ after: overBudget() });
  const badState = fs.readFileSync(path.join(bad, '.planning', 'STATE.md'));
  const g3 = fakeGsd(bad);
  const failing = (args) => (args[0] === 'commit' ? { committed: false, reason: 'hook refused' } : g3.gsd(args));
  const r3 = await sync(bad, { gsd: failing, now: new Date(2026, 0, 5, 12) });
  assert.equal(r3.code, 0);
  assert.ok(r3.lines.some((l) => /^warn: state-sync: gsd-tools commit: hook refused; STATE\.md was put back as it was$/.test(l)), r3.lines.join('\n'));
  assert.deepEqual(fs.readFileSync(path.join(bad, '.planning', 'STATE.md')), badState);
  assert.equal(fs.existsSync(path.join(bad, '.planning', 'STATE-ARCHIVE.md')), false);
  const lone2 = fixture({ plans: 0, after: overBudget() });
  const lone2State = fs.readFileSync(path.join(lone2, '.planning', 'STATE.md'));
  const g4 = fakeGsd(lone2);
  await sync(lone2, { gsd: (args) => (args[0] === 'commit' ? { committed: false, reason: 'hook refused' } : g4.gsd(args)), now: new Date(2026, 0, 5, 12) });
  assert.deepEqual(fs.readFileSync(path.join(lone2, '.planning', 'STATE.md')), lone2State);
  assert.equal(fs.existsSync(path.join(lone2, '.planning', 'STATE-ARCHIVE.md')), false);
});

// Stage 6 integration (L1 budget + L2 --no-commit): the budget's own commit is skipped too; both files stay written
// for the step's records commit (it names STATE.md and STATE-ARCHIVE.md).
test('state-sync --no-commit with a budget trims STATE.md in place and commits nothing, with or without a position to sync', async () => {
  for (const plans of [4, 0]) {
    const root = fixture({ plans, after: overBudget() });
    const stateFile = path.join(root, '.planning', 'STATE.md');
    const { gsd, calls } = fakeGsd(root);
    const lines = [];
    const code = await runPhaseCommand('state-sync', ['05', '--no-commit'], { root, out: (l) => lines.push(l), err: (l) => lines.push(l), deps: { gsd, now: new Date(2026, 0, 5, 12) } });
    assert.equal(code, 0, lines.join('\n'));
    assert.deepEqual(calls.filter((c) => c[0] === 'commit'), [], `plans ${plans}: no GSD commit`);
    assert.ok(fs.statSync(stateFile).size <= 16 * KB, `plans ${plans}: trimmed in place`);
    assert.match(fs.readFileSync(path.join(root, '.planning', 'STATE-ARCHIVE.md'), 'utf8'), /^# STATE Archive\n/);
    assert.ok(lines.some((l) => /^STATE\.md: history trimmed to stay within 16 KB \(Performance Metrics\): \d+ → \d+ KB$/.test(l)), lines.join('\n'));
    if (plans) assert.ok(lines.some((l) => l.endsWith('; not committed (--no-commit)')), lines.join('\n'));
  }
});

test('state-sync without a budget never trims (the supervisor\'s merge path); turbo-run state-sync prints the over-budget warning', async () => {
  const root = fixture({ after: overBudget() });
  const stateFile = path.join(root, '.planning', 'STATE.md');
  const { gsd, calls } = fakeGsd(root);
  const r = stateSync({ root, phase: '05', gsd });
  assert.equal(r.trimmed, undefined);
  assert.deepEqual(calls.at(-1), ['commit', 'docs(phase-05): record the resume position in STATE.md', '--files', '.planning/STATE.md']);
  assert.ok(fs.statSync(stateFile).size > 16 * KB);
  assert.equal(fs.existsSync(path.join(root, '.planning', 'STATE-ARCHIVE.md')), false);
  // lean off in the turbo config: turbo-run state-sync has no budget either
  const off = fixture({ after: overBudget() });
  fs.mkdirSync(path.join(off, '.planning', 'turbo'), { recursive: true });
  fs.writeFileSync(path.join(off, '.planning', 'turbo', 'config.json'), JSON.stringify({ lean: { enabled: false } }));
  const g2 = fakeGsd(off);
  await sync(off, { gsd: g2.gsd });
  assert.equal(g2.calls.at(-1).length, 4);
  // protected text alone over the budget: the warning
  const big = fixture({ before: ['## Decisions', '', ...rowsOf(200, (i) => `- D-${i}: ${'z'.repeat(100)}`), ''] });
  const g3 = fakeGsd(big);
  const r3 = await sync(big, { gsd: g3.gsd });
  assert.ok(r3.lines.some((l) => /^warn: STATE\.md is \d+ KB, over its 16 KB budget after trimming history: the rest is the current position and decisions$/.test(l)), r3.lines.join('\n'));
});
