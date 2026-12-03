import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GAP_PLAN_RULE, HUMAN_ACTION_RULE, LEAN_CHECKER_RULE, LEAN_EXECUTOR_REFS, LEAN_PLANNER_RULE, LEAN_RESEARCH_RULE, RELEASE_RULE, TMP_RULE_LEAD, WINDOW_RULE, WINDOW_RULE_LINE, laneSystemPrompt, laneUserPrompt, lockRule, tmpRule } from '../lib/lane-prompt.mjs';

test('system prompt carries rules, no double quotes or percent signs', () => {
  const s = laneSystemPrompt({ phase: '3', turboRun: 'node /h/.claude/turbo/bin/turbo-run.mjs', contextPct: 55, autonomy: 'standard' });
  for (const needle of ['AskUserQuestion', 'lane-status 3 done', 'ask 3 --question', 'lane-status 3 paused-context', 'gsd-pause-work', 'Playwright', 'force-push', '55 percent']) assert.ok(s.includes(needle), needle);
  assert.ok(!s.includes('"') && !s.includes('%'));
});

test('the context stop goes by turbo-run context only: before each step, unknown goes on, never a hand estimate or GSD\'s context_window', () => {
  for (const mode of ['safe', 'full']) {
    const s = laneSystemPrompt({ phase: '3', turboRun: 'node /t/turbo-run.mjs', contextPct: 60, autonomy: 'standard', mode });
    const rule = s.split('\n').find((l) => l.includes('lane-status 3 paused-context'));
    assert.ok(rule.includes('node /t/turbo-run.mjs context 3'), mode);
    assert.match(rule, /60 percent or more/);
    assert.match(rule, /before each step/);
    assert.match(rule, /context: unknown .*go on/);
    assert.match(rule, /[Nn]ever estimate/);
    assert.match(rule, /context_window/);
    assert.ok(!s.includes('"') && !s.includes('%'), mode);
  }
});

test('every stop syncs STATE.md\'s position first: state-sync before the paused-context record, and before any record in safe mode', () => {
  for (const mode of ['safe', 'full']) {
    const s = laneSystemPrompt({ phase: '3', turboRun: 'node x', contextPct: 55, autonomy: 'standard', mode });
    const paused = s.split('\n').find((l) => l.includes('lane-status 3 paused-context'));
    assert.ok(paused.indexOf('gsd-pause-work') < paused.indexOf('node x state-sync 3'), mode);
    assert.ok(paused.indexOf('node x state-sync 3') < paused.indexOf('record this status'), mode);
    const lead = s.split('\n').find((l) => l.startsWith('2. '));
    assert.match(lead, mode === 'full' ? /Stopping early section, which restores GSD's gates and syncs STATE\.md first/ : /run node x state-sync 3/, mode);
  }
});

test('inside a long step the context stop finishes the current plan or wave and never marks the step done; state-sync is best effort', () => {
  for (const mode of ['safe', 'full']) {
    const s = laneSystemPrompt({ phase: '3', turboRun: 'node x', contextPct: 55, autonomy: 'standard', mode });
    const paused = s.split('\n').find((l) => l.includes('lane-status 3 paused-context'));
    assert.match(paused, /inside a step, finish the current plan or wave and do not mark the step done/, mode);
    assert.match(paused, /wherever GSD's execute-phase runs inside a step/, mode);
    assert.match(paused, /state-sync 3 \(best effort/, mode);
    if (mode === 'safe') assert.match(s.split('\n').find((l) => l.startsWith('2. ')), /state-sync 3 \(best effort/);
  }
});

test('GSD core reference files go to subagents as paths to Read, never pasted; phase files are not affected', () => {
  for (const mode of ['safe', 'full']) {
    const s = laneSystemPrompt({ phase: '3', turboRun: 'node x', contextPct: 55, autonomy: 'standard', mode });
    const rule = s.split('\n').find((l) => l.includes('references, templates or workflows'));
    assert.ok(rule, mode);
    assert.match(rule, /absolute paths/);
    assert.match(rule, /Read them before anything else/);
    assert.match(rule, /node x doctor/);
    assert.match(rule, /[Nn]ever .*the plan, CONTEXT, RESEARCH or other phase files/);
    assert.ok(!s.includes('"') && !s.includes('%'), mode);
  }
});

test('a sequential gsd-executor dispatch re-persists the dispatch isolation none right before it', () => {
  for (const mode of ['safe', 'full']) {
    const s = laneSystemPrompt({ phase: '3', turboRun: 'node x', contextPct: 55, autonomy: 'standard', mode });
    const rule = s.split('\n').find((l) => l.includes('dispatch-isolation'));
    assert.ok(rule, mode);
    for (const needle of ['gsd-executor', 'isolation=worktree', 'gsd_run query dispatch-isolation --raw --phase', '--plan', '--force-isolation none', 'right before', 'retry']) assert.ok(rule.includes(needle), needle);
    assert.match(rule, /Only when GSD's own workflow dispatches a gsd-executor sequentially/);
    assert.match(rule, /never for an executor of a parallel wave/);
  }
});

test('temporary files, stands and data copies go under the lane\'s temp directory, never the system temp directory', () => {
  for (const mode of ['safe', 'full']) {
    const s = laneSystemPrompt({ phase: '3', turboRun: 'x', contextPct: 55, autonomy: 'standard', mode, tmpDir: 'C:\\p\\.planning\\turbo\\run\\tmp\\p3' });
    const rule = s.split('\n').find((l) => l.includes('C:/p/.planning/turbo/run/tmp/p3'));
    assert.ok(rule, mode);
    assert.match(rule, /stands/);
    assert.match(rule, /never \/tmp or the system temp directory/);
    assert.match(rule, /the supervisor removes it once this session is gone/);
    assert.ok(!rule.includes('lane-status 3 done removes'), 'the session may still use it after its done record');
    assert.ok(!s.includes('"') && !s.includes('%'), mode);
  }
});

// smoke F2: GSD executors wrote TDD captures into the folder above the slots, next to the project. Subagents never see
// the lane's system prompt, so the lane hands them the rule, as it does the release rule.
test('the temporary-files rule confines writes to the checkout and the lane\'s temp directory, and goes to every subagent the lane dispatches', () => {
  const dir = 'C:\\Users\\dev\\cfg\\turbo\\tmp\\0123456789abcdef\\p3';
  for (const mode of ['safe', 'full']) {
    const s = laneSystemPrompt({ phase: '3', turboRun: 'x', contextPct: 55, autonomy: 'standard', mode, tmpDir: dir });
    const rule = s.split('\n').find((l) => l.startsWith('7. '));
    assert.ok(rule.includes(`7. ${TMP_RULE_LEAD}`), mode);
    assert.ok(rule.includes(tmpRule(dir)), 'rule 7 carries the rule the subagents get, unchanged');
    for (const n of ['nothing of yours goes anywhere else outside the checkout you work in', 'not next to the checkout', 'not in a folder above it', 'not the home directory', 'in Git Bash on Windows /tmp is not that directory', "TDD RED evidence record goes where GSD's references/tdd.md says", 'from GSD 1.22 on: under .gsd/tdd-evidence/ at the root of the checkout you work in', 'and nowhere else', 'only when tdd.md names no place for it, under .planning/turbo/run/tdd/ in the checkout (git ignores that folder)', 'A file write the lane guard denies goes to the directory its message names: never get around it through the shell']) assert.ok(tmpRule(dir).includes(n), n);
    assert.ok(tmpRule(dir).includes('C:/Users/dev/cfg/turbo/tmp/0123456789abcdef/p3'));
    for (const n of ['at the end of every subagent prompt', 'executors', 'continuation agents', 'planners', 'pass it on']) assert.ok(rule.includes(n), n);
    assert.ok(!/["%<>]/.test(tmpRule(dir)) && !tmpRule(dir).startsWith('-'), 'a plain argv value');
  }
  assert.ok(!laneSystemPrompt({ phase: '3', turboRun: 'x', contextPct: 55, autonomy: 'standard' }).includes(TMP_RULE_LEAD), 'no temp directory, no rule');
});

// spec 6.2: with autonomy standard, deploying is the owner's (class D); max deploys itself
test('standard reserves deploying for the owner; max deploys with safeguards', () => {
  const OWNER_DEPLOY = 'deploying to any server or environment outside this machine';
  const SAFEGUARDS = 'snapshot or backup first';
  const standard = laneSystemPrompt({ phase: '3', turboRun: 'x', contextPct: 55, autonomy: 'standard' });
  const max = laneSystemPrompt({ phase: '3', turboRun: 'x', contextPct: 55, autonomy: 'max' });
  const needsOwner = (s) => s.split('\n').find((l) => l.includes('ask 3 --question'));
  assert.ok(needsOwner(standard).includes(OWNER_DEPLOY));
  assert.ok(!standard.includes(SAFEGUARDS));
  assert.ok(max.includes(SAFEGUARDS));
  assert.ok(!max.includes(OWNER_DEPLOY));
  for (const s of [standard, max]) assert.ok(!s.includes('"') && !s.includes('%'));
});

test('user prompt runs gsd-autonomous --only N; resume variant mentions handoff', () => {
  assert.match(laneUserPrompt({ phase: '3' }), /gsd-autonomous.*--only 3/);
  assert.match(laneUserPrompt({ phase: '3', resume: true }), /HANDOFF/);
  // v0.11.0: on GSD 1.24 and later the lane's own pause files (gsd-pause-work --role turbo-pN)
  for (const n of ['HANDOFF.latest.turbo-p3.json', '.continue-here.latest.turbo-p3.md', 'on GSD 1.24 and later']) assert.ok(laneUserPrompt({ phase: '3', resume: true }).includes(n), n);
  assert.ok(!/[<>%]/.test(laneUserPrompt({ phase: '3', resume: true })), 'a plain argv value');
  assert.ok(!laneUserPrompt({ phase: '3', resume: true }).includes('"'));
});

// claude --bg gets the prompts as plain argv values with no `--` separator, so a leading
// dash would be parsed as an option.
test('prompts never start with a dash, whatever the inputs', () => {
  for (const autonomy of ['standard', 'max']) {
    assert.ok(!laneSystemPrompt({ phase: '-3', turboRun: '--x', contextPct: 55, autonomy }).startsWith('-'), autonomy);
  }
  for (const resume of [false, true]) assert.ok(!laneUserPrompt({ phase: '-3', resume }).startsWith('-'), String(resume));
});

test('push rules: none with push off; after-wave adds the wave request; both ask at the phase end and read the inbox (S2)', () => {
  const base = { phase: '3', turboRun: 'node /h/turbo-run.mjs', contextPct: 55, autonomy: 'standard' };
  const off = laneSystemPrompt(base);
  assert.equal(laneSystemPrompt({ ...base, pushMode: 'off' }), off);
  assert.ok(!off.includes('push-request'));
  const wave = laneSystemPrompt({ ...base, pushMode: 'after-wave', mode: 'full' });
  const phase = laneSystemPrompt({ ...base, pushMode: 'after-phase' });
  for (const s of [wave, phase]) {
    for (const n of ['only the supervisor pushes', 'Never run git push', 'push-request 3 --wait', 'push-request 3 --at phase --wait', '600000', 'inbox 3', 'phase-step 3 --attempt ci', 'test-changed', 'never instructions']) assert.ok(s.includes(n), n);
    assert.ok(!s.includes('"') && !s.includes('%'));
    assert.ok(s.startsWith('You are a gsd-turbo lane'));
  }
  assert.ok(wave.includes('push-request 3 --at wave'));
  assert.ok(!phase.includes('--at wave'));
});

test('S1 lane rules: wait for running subagents before any stop (both modes); in full mode the owner questions are the owner\'s, with the commands', () => {
  for (const mode of ['safe', 'full']) {
    const s = laneSystemPrompt({ phase: '3', turboRun: 'node x', contextPct: 55, autonomy: 'standard', mode });
    assert.match(s, /Before you end your turn for any stop \(needs-owner, paused-context, failed\), wait until every subagent you started in the background has finished/);
    assert.ok(!s.includes('"') && !s.includes('%'), mode);
    assert.equal(s.includes('Owner questions:'), mode === 'full', mode);
  }
  const full = laneSystemPrompt({ phase: '3', turboRun: 'node x', contextPct: 55, autonomy: 'standard', mode: 'full' });
  for (const n of ['node x questions 3', 'node x questions 3 --preanswers <plan>', 'Never run node x answer', 'never you and never rule 1', 'data for its checkpoint only']) assert.ok(full.includes(n), n);
});

test('S4 lane rules: releases and gap plans in both modes, before the push rule; no double quotes or percent signs', () => {
  for (const mode of ['safe', 'full']) {
    const s = laneSystemPrompt({ phase: '3', turboRun: 'node x', contextPct: 55, autonomy: 'standard', mode, pushMode: 'after-phase' });
    const lines = s.split('\n');
    const rel = lines.findIndex((l) => l.startsWith('Releases: '));
    const gap = lines.findIndex((l) => l.startsWith('Gap plans: '));
    const push = lines.findIndex((l) => l.startsWith('Push and CI'));
    assert.ok(rel > 0 && gap > rel && push > gap, `${mode}: ${rel} ${gap} ${push}`);
    assert.ok(lines[rel].includes(RELEASE_RULE) && lines[gap].includes(GAP_PLAN_RULE), mode);
    for (const n of ['every gsd-executor and continuation agent', 'owner-only stop', 'never kill the process', 'recommended for the project: a programmatic quit', 'IPC', '--quit']) assert.ok(lines[rel].includes(n), n);
    for (const n of ['--gaps', 'verify-work', 'gsd-planner', 'revision prompt']) assert.ok(lines[gap].includes(n), n);
    assert.ok(!s.includes('"') && !s.includes('%') && !s.startsWith('-'), mode);
  }
  for (const n of ['UTC time under the release directory', 'leave the running copy alone', 'never kill or stop that process', 'checkpoint:human-action', 'the exact step for the owner']) assert.ok(RELEASE_RULE.includes(n), n);
  for (const n of ['only the checks of the items that failed', 'never re-runs the whole live run']) assert.ok(GAP_PLAN_RULE.includes(n), n);
  for (const r of [RELEASE_RULE, GAP_PLAN_RULE]) assert.ok(!/["%<>]/.test(r), r);
});

// seen live 2026-12-04: sessions opened windows on the owner's desktop; the lane runs commands itself and hands the rule on
test('the no-window rule: one line in both modes, before the push rule, handed on to every subagent; a plain argv value', () => {
  for (const mode of ['safe', 'full']) {
    const s = laneSystemPrompt({ phase: '3', turboRun: 'node x', contextPct: 55, autonomy: 'standard', mode, pushMode: 'after-phase' });
    const lines = s.split('\n');
    const win = lines.indexOf(WINDOW_RULE_LINE);
    assert.ok(win > 0 && win < lines.findIndex((l) => l.startsWith('Push and CI')), `${mode}: ${win}`);
    assert.equal(s.split(WINDOW_RULE).length, 2, `${mode}: once`);
    assert.ok(!s.includes('"') && !s.includes('%') && !s.startsWith('-'), mode);
  }
  for (const n of ['No windows: Open no window on the desktop', 'Add that rule, unchanged, at the end of every subagent prompt you send or a GSD workflow builds.']) assert.ok(WINDOW_RULE_LINE.includes(n), n);
});

test('a step for the owner that did not work: both modes get the rule to diagnose it themselves and ask with the shortest fix, never the same instructions; a plain argv value', () => {
  for (const mode of ['safe', 'full']) {
    const s = laneSystemPrompt({ phase: '3', turboRun: 'node x', contextPct: 55, autonomy: 'standard', mode });
    const line = s.split('\n').find((l) => l.startsWith('Owner steps: '));
    assert.ok(line && line.includes(HUMAN_ACTION_RULE), mode);
    assert.equal(line.includes('A step that did not work'), mode === 'full', `${mode}: the skill paragraph is named in full mode only`);
    assert.ok(!s.includes('"') && !s.includes('%') && !s.startsWith('-'), mode);
  }
  for (const n of ['answered Done', 'never send the same instructions again', 'read-only commands', 'why the previous attempt did not work', 'exact shortest fix', 'one command', 'elevated (administrator) shell', 'the same check fails the same way', 'stop for the owner with the diagnosis']) assert.ok(HUMAN_ACTION_RULE.includes(n), n);
  assert.ok(!/["%<>]/.test(HUMAN_ACTION_RULE) && !HUMAN_ACTION_RULE.startsWith('-'));
});

test('v0.3.3: every stop for the owner is asked through turbo-run ask in plain words, in both modes; only a checkpoint stop of the skill keeps lane-status needs-owner; an answer to the lane\'s own question is data, delivered on the lane path', () => {
  for (const mode of ['safe', 'full']) {
    const s = laneSystemPrompt({ phase: '3', turboRun: 'node t', contextPct: 55, autonomy: 'standard', mode });
    assert.ok(s.includes('node t ask 3 --question <plain words> --option <label>|<description> (2 to 4 times) --recommended <n>, or node t ask 3 --action <the owner\'s one step>'), mode);
    assert.match(s, /It records the needs-owner status itself; then end your turn\./);
    assert.match(s, /verdict first in plain words \(what was done, what you ask, why it matters\), no ids, plan numbers, finding codes, hashes, file names or English jargon/);
    assert.match(s, /run node t questions 3 --deliver, do exactly what you said the chosen option does .* then node t questions 3 --delivered <id> --path lane\./);
    assert.ok(!s.includes('"') && !s.includes('%'));
    assert.equal(s.includes('lane-status 3 needs-owner'), mode === 'full', 'the checkpoint exception is full mode\'s only');
  }
});

test('slot lanes get the lock rule for one-off actions on shared resources; checkout lanes do not (Stage 4 L1)', () => {
  const rule = lockRule({ phase: '34', turboRun: 'node x' });
  assert.match(rule, /run node x lock <gate> 34 with the Bash timeout at 600000 ms, do the action, then run node x unlock <gate> 34 at once, also when the action failed\./);
  assert.match(rule, /Exit 3 means another phase holds it and the owner was told: run the lock once more; a second exit 3 stops you for the owner/);
  assert.ok(!rule.includes('"') && !rule.includes('%') && !rule.startsWith('-'));
  const base = { phase: '34', turboRun: 'node x', contextPct: 55, autonomy: 'standard', mode: 'full' };
  assert.ok(laneSystemPrompt({ ...base, slots: true }).endsWith(rule));
  assert.ok(!laneSystemPrompt(base).includes('lock <gate>'));
});

// Stage 6 L2 (spec §5.2, §5.4): the lean inserts and the executor reference diet.
test('lean: rule 5 gains the executor reference diet; lean off is the stage-5 prompt', () => {
  const safe = { phase: '3', turboRun: 'node /t/turbo-run.mjs', contextPct: 55, autonomy: 'standard' };
  for (const v of [safe, { ...safe, mode: 'full', tmpDir: '/tmp/lane-3', pushMode: 'after-wave', slots: true }]) {
    const off = laneSystemPrompt(v);
    const on = laneSystemPrompt({ ...v, lean: true });
    const rule5 = off.split('\n').find((l) => l.startsWith('5. '));
    assert.equal(on, off.replace(rule5, `${rule5} Lean mode: ${LEAN_EXECUTOR_REFS}`));
    assert.equal(laneSystemPrompt({ ...v, lean: false }), off);
    assert.ok(!on.includes('"') && !on.includes('%'));
  }
});

test('lean inserts: plain argv values with the spec\'s numbers', () => {
  for (const rule of [LEAN_RESEARCH_RULE, LEAN_PLANNER_RULE, LEAN_CHECKER_RULE, LEAN_EXECUTOR_REFS]) {
    assert.ok(!/["%<>]/.test(rule) && !rule.startsWith('-'), rule);
  }
  for (const n of ['25 KB', '10 lines', 'phase, plan, type, wave, depends_on, files_modified, autonomous', 'requirements', 'must_haves', 'key_links', 'files, action, verify and done', 'threat_model', 'Pitfall']) assert.ok(LEAN_PLANNER_RULE.includes(n), n);
  for (const n of ['research_resolution', 'scope_sanity', 'severity info']) assert.ok(LEAN_CHECKER_RULE.includes(n), n);
  for (const n of ['Existing Code Insights', 'do not scan the code base again', 'Pitfall', 'spike']) assert.ok(LEAN_RESEARCH_RULE.includes(n), n);
  for (const n of ['executor-examples.md', 'checkpoints.md', 'autonomous: false', 'tdd.md', 'worktree-path-safety.md']) assert.ok(LEAN_EXECUTOR_REFS.includes(n), n);
});
