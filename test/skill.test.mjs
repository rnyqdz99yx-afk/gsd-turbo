import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { RELEASE_RULE } from '../lib/lane-prompt.mjs';

test('turbo-autonomous skill frontmatter and required steps', () => {
  const s = fs.readFileSync('skills/turbo-autonomous/SKILL.md', 'utf8');
  assert.match(s, /^---\nname: turbo-autonomous\ndescription: .+\n/);
  for (const needle of ['turbo-run.mjs" doctor', 'turbo-run.mjs" init', 'turbo-run.mjs" start', 'turbo-run.mjs" status', 'claude attach', 'git status --porcelain']) assert.ok(s.includes(needle), needle);
  assert.ok(!/gsd-turbo-/.test(s));
});

test('turbo-autonomous start tells the owner once, in plain words, where to watch: the pane in this session, /turbo-view, Telegram when away, status --watch without the mod (w2)', () => {
  const s = fs.readFileSync('skills/turbo-autonomous/SKILL.md', 'utf8');
  const report = s.slice(s.indexOf('7. **Report to the user, briefly:**'), s.indexOf('Do not run GSD phase commands'));
  assert.ok(report.length > 0, 'the start report');
  const where = report.split('\n').find((l) => l.includes('where to look'));
  assert.ok(where, 'one bullet says where to look');
  for (const needle of ['this session', 'pane', 'above the prompt', '/turbo-view', 'Telegram', 'turbo-run.mjs" status --watch', 'plain words', 'once']) assert.ok(where.includes(needle), needle);
  assert.equal(report.split('\n').filter((l) => l.includes('/turbo-view')).length, 1, 'said once');
});

test('turbo-autonomous start report passes on how to come back to this chat after a crash, from status\'s line, and never suggests a bare claude -c (Gap 1)', () => {
  const s = fs.readFileSync('skills/turbo-autonomous/SKILL.md', 'utf8');
  const report = s.slice(s.indexOf('7. **Report to the user, briefly:**'), s.indexOf('Do not run GSD phase commands'));
  const back = report.split('\n').find((l) => l.includes('come back to this chat'));
  assert.ok(back, 'one bullet says how to come back');
  for (const needle of ['`back to this chat:`', '`вернуться в этот чат:`', '`claude -r`', '`claude --resume <id>`', 'Never suggest a bare `claude -c`', "a lane's conversation"]) assert.ok(back.includes(needle), needle);
});

test('turbo-autonomous skill honours CLAUDE_CONFIG_DIR and resumes with one command', () => {
  const s = fs.readFileSync('skills/turbo-autonomous/SKILL.md', 'utf8');
  assert.ok(s.includes('node "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/turbo/bin/turbo-run.mjs"'), 'CLAUDE_CONFIG_DIR path form');
  assert.ok(!s.includes('"$HOME/.claude/turbo'), 'no bare $HOME/.claude/turbo path');
  assert.ok(s.includes('turbo-run.mjs" resume <phase> --start'), 'resume <phase> --start');
  assert.ok(!s.includes('`TURBO`'), 'no unused TURBO alias');
});

test('turbo-autonomous skill never commits during a run and commits only the setup files', () => {
  const s = fs.readFileSync('skills/turbo-autonomous/SKILL.md', 'utf8');
  const start = s.slice(s.indexOf('## Otherwise'));
  const status = start.indexOf('turbo-run.mjs" status');
  const porcelain = start.indexOf('git status --porcelain');
  assert.ok(status >= 0 && porcelain > status, 'the running check comes before any commit step');
  assert.ok(start.includes('supervisor: running'), 'stops when the supervisor is already running');
  const commit = start.slice(porcelain);
  // Stage 6: init's lean apply writes lean-prev.json (lean off reads it) and commits nothing
  for (const f of ['`.planning/turbo/config.json`', '`.planning/turbo/.gitignore`', '`.planning/config.json`', '`.planning/turbo/lean-prev.json`']) assert.ok(commit.includes(f), `setup file ${f}`);
  assert.ok(commit.indexOf('git status --porcelain', 1) > 0, 'a final clean-tree check after the commit');
});

test('turbo-autonomous skill passes the range flags to start and stops a lane on an unexpected phase', () => {
  const s = fs.readFileSync('skills/turbo-autonomous/SKILL.md', 'utf8');
  const hint = /^argument-hint: (.+)$/m.exec(s)[1];
  for (const f of ['--from <N>', '--to <N>', '--only <N>', '--all']) assert.ok(hint.includes(f), f);
  const at = s.indexOf('turbo-run.mjs" start <range flags>');
  assert.ok(at > s.indexOf('## Otherwise'), 'start gets the range flags');
  assert.match(s.slice(at), /not the phase the user expected[^\n]*turbo-run\.mjs" stop` at once/);
});

test('turbo-autonomous skill never sleeps and covers "no lane yet" and "not running" after start', () => {
  const s = fs.readFileSync('skills/turbo-autonomous/SKILL.md', 'utf8');
  assert.ok(!/\bwait\b[^.\n]*\bseconds\b/i.test(s), 'no foreground wait');
  const after = s.slice(s.indexOf('turbo-run.mjs" start'));
  assert.ok(after.includes('`lane:`') && after.includes('poll_seconds'), 'no lane yet: first phase starts within poll_seconds');
  assert.ok(after.includes('not running') && after.includes('.planning/turbo/logs/supervisor.log'), 'not running: show the log tail');
  assert.ok(s.includes('how to enable targeted tests'), 'init output: test command set, or how to enable targeted tests');
});

test('turbo-autonomous skill answers the open questions (S1): AskUserQuestion in batches of 4, recommended first, turbo-run answer --by session --rev; at start and while a run goes', () => {
  const s = fs.readFileSync('skills/turbo-autonomous/SKILL.md', 'utf8');
  assert.match(s, /^allowed-tools: \[Bash, Read, AskUserQuestion, Skill\]$/m);
  assert.match(s, /^argument-hint: ".*\| answer \| away \| back"$/m);
  const needles = [
    '## If the arguments are `answer`', '## Answer the open questions', 'turbo-run.mjs" questions --open --json', 'up to 4 questions per call', ' (Recommended)', 'Not now',
    'turbo-run.mjs" answer <phase> <id> --option <k> --by session --rev <rev>', "--text '<the words>' --by session --rev <rev>",
    '`already answered: …`', '`changed: …`', '`refused: …`', '`stopped: true` first', '`.planning/turbo/answers/`',
  ];
  for (const n of needles) assert.ok(s.includes(n), n);
  // review of 2026-12-24: the chat showed the first 600 characters of a sign-off card and its Accept signed every row
  assert.match(s, /a question with `sign` is a sign-off card: .*Before the click write the whole `context` in the chat, however long, each row on a line of its own/);
  const start = s.slice(s.indexOf('## Otherwise'), s.indexOf('## Answer the open questions'));
  assert.ok(start.includes('**Answer the open questions**'), 'the start flow asks the open questions');
  const running = start.slice(start.indexOf('supervisor: running'));
  assert.ok(running.indexOf('**Answer the open questions**') < running.indexOf('**Compatibility.**'), 'also while a run goes');
});

test('turbo-autonomous attend <phase> (S4): take over the lane, questions up front, GSD execute-phase one plan at a time in this checkout, hand back', () => {
  const s = fs.readFileSync('skills/turbo-autonomous/SKILL.md', 'utf8');
  assert.match(s, /^argument-hint: ".*\| resume <phase> \| attend <phase> \| answer \| away \| back"$/m);
  const at = s.indexOf('## If the arguments are `attend <phase>`');
  assert.ok(at > s.indexOf('## If the arguments are `answer`') && at < s.indexOf('## Otherwise'), 'its own section before the start flow');
  const a = s.slice(at, s.indexOf('## Otherwise'));
  const order = [
    'turbo-run.mjs" attend <phase>', 'turbo-run.mjs" doctor', 'git worktree list --porcelain', 'turbo-run.mjs" questions <N>',
    '**Answer the open questions**', 'turbo-run.mjs" gates off <N>', 'Skill(skill="gsd-execute-phase", args="<N> --no-transition")',
    'turbo-run.mjs" state-sync <N>', 'turbo-run.mjs" attend <N> --done',
  ];
  let last = -1;
  for (const n of order) {
    const i = a.indexOf(n);
    assert.ok(i > last, `in order: ${n}`);
    last = i;
  }
  const needles = [
    'isolation="worktree"', 'query dispatch-isolation --raw --phase', '--plan <the plan id> --force-isolation none', 'before each retry',
    'questions <N> --preanswers <plan id>', '`human-action`', RELEASE_RULE, 'never kill or stop that process', '`gap_rounds`',
    'resume <N> --start', 'Commit nothing and remove no worktree on your own',
  ];
  for (const n of needles) assert.ok(a.includes(n), n);
});

test('turbo-autonomous attend: GSD\'s gates follow the gates: line of turbo-run attend, never the session\'s judgment (F1)', () => {
  const s = fs.readFileSync('skills/turbo-autonomous/SKILL.md', 'utf8');
  const a = s.slice(s.indexOf('## If the arguments are `attend <phase>`'), s.indexOf('## Otherwise'));
  const five = a.slice(a.indexOf('5. **GSD\'s gates.**'), a.indexOf('6. **Execute.**'));
  for (const n of ['`gates: turn off`', '`gates: keep on`', 'gates off <N>', 'never decide this yourself']) assert.ok(five.includes(n), n);
  // keep on: the idempotent restore puts back gates an earlier crash left off
  const keep = five.slice(five.indexOf('`gates: keep on`'));
  for (const n of ['turbo-run.mjs" gates restore <N>', '`nothing to do`', 'an earlier crash left them off']) assert.ok(keep.includes(n), `keep on: ${n}`);
  assert.ok(five.indexOf('`gates: turn off`') < five.indexOf('gates off <N>') && five.indexOf('gates off <N>') < five.indexOf('`gates: keep on`'), 'gates off only under turn off');
  assert.ok(!a.includes('as a lane does before it executes; the lane runs those gates in parallel after the hand-back'), 'no unconditional claim');
});

test('turbo-autonomous attend: a released stop with an interim commit is the checkpoint\'s continuation, not GSD\'s recovery menu; a task the plan gives the orchestrator runs in this session', () => {
  const s = fs.readFileSync('skills/turbo-autonomous/SKILL.md', 'utf8');
  const a = s.slice(s.indexOf('## If the arguments are `attend <phase>`'), s.indexOf('## Otherwise'));
  const six = a.slice(a.indexOf('6. **Execute.**'), a.indexOf('7. **Hand back.**'));
  const gate = six.slice(six.indexOf('`safe_resume_gate`'));
  for (const n of ['production commits exist and SUMMARY.md is missing', '`released stops:` or `already delivered:`', '`<plan id>-t<task>`', 'interim commit', 'recovery menu', 'at the task of its stop', 'completed tasks you take from the commits the gate listed', 'every other point of this list applies to it']) assert.ok(gate.includes(n), n);
  for (const n of ['conducts itself', 'with the plan\'s scripts, never in an executor', 'take only the plan\'s other tasks']) assert.ok(six.includes(n), n);
});

test('turbo-autonomous start flow: an attended: line means no lane runs; the user hears how to hand the phase back (F5)', () => {
  const s = fs.readFileSync('skills/turbo-autonomous/SKILL.md', 'utf8');
  const start = s.slice(s.indexOf('## Otherwise'), s.indexOf('## Answer the open questions'));
  const one = start.slice(start.indexOf('1. **Already running?**'), start.indexOf('2. **Compatibility.**'));
  const five = start.slice(start.indexOf('5. **Start.**'), start.indexOf('6. **Open questions.**'));
  for (const part of [one, five]) {
    for (const n of ['`attended:`', '/turbo-autonomous attend <N>', 'turbo-run attend <N> --done']) assert.ok(part.includes(n), n);
  }
});

test('v0.4.0: /turbo-autonomous away asks everything answerable ahead, then turns away mode on; every other call shows the morning summary first', () => {
  const s = fs.readFileSync('skills/turbo-autonomous/SKILL.md', 'utf8');
  const first = s.indexOf('## First: back from away mode?');
  const away = s.indexOf('## If the arguments are `away`');
  assert.ok(first > 0 && first < away && away < s.indexOf('## If the arguments are `status`'), 'before every other section');
  const sec = s.slice(away, s.indexOf('## If the arguments are `status`'));
  for (const n of ['turbo-run.mjs" away --json', '**Answer the open questions** from its point 2', 'turbo-run.mjs" away --set', 'owner.auto_answer_minutes']) assert.ok(sec.includes(n), n);
  assert.ok(sec.indexOf('away --json') < sec.indexOf('Answer the open questions') && sec.indexOf('Answer the open questions') < sec.indexOf('away --set'), 'gather, ask, then leave');
  // journal 2026-12-15 01:10Z: the owner questions known ahead (no cards) are read from the text form and asked in the
  // same batch, before away --set
  const known = sec.indexOf('turbo-run.mjs" away` (without `--json`)');
  assert.ok(sec.indexOf('Answer the open questions') < known && known < sec.indexOf('away --set'), 'after the cards, before leaving');
  for (const n of ['owner questions ahead: …', 'вопросы владельцу наперёд: …', 'Owner checkpoints', "**Owner's answer", 'in the same batch']) assert.ok(sec.includes(n), n);
  assert.ok(s.slice(first, away).includes('turbo-run.mjs" back`'));
  const phase = fs.readFileSync('skills/turbo-phase/SKILL.md', 'utf8');
  assert.ok(phase.includes('`owner-correction` messages'), 'the lane reads an undo of an automatic answer');
  assert.ok(phase.includes('Add `--auto-ok` only when'), 'and marks only safe questions of its own');
  // v0.11.19: a product decision is never marked for an automatic answer, nor taken by the lane's discussion
  assert.ok(phase.includes('and the question is not a product decision (step **discuss** says what one is)'), 'no --auto-ok on a product decision');
  const disc = phase.slice(phase.indexOf('### discuss'), phase.indexOf('### prologue'));
  assert.ok(disc.includes('recommended answers for technical choices, no questions about them (G5). A product decision is never taken by its recommended option or a default'), 'discuss: technical choices only');
  assert.ok(disc.includes('**stop for the owner** (a product decision) with a decision card without `--auto-ok`'), 'discuss: a product decision stops for the owner');
  assert.ok(disc.includes('end the bullet with (owner\'s answer)'), 'discuss: the answer is marked as the owner\'s');
  const ctl = fs.readFileSync('skills/turbo-controller/SKILL.md', 'utf8');
  assert.ok(ctl.includes('A product decision is always the user\'s'), 'controller: a product decision is the user\'s');
  assert.ok(ctl.includes('never answer turbo\'s card about one on your own judgment, even when the user said to decide routine questions'), 'controller: never answered by the assistant');
  assert.ok(ctl.includes('a physical action or a product decision.'), 'controller: never taken by turbo after an hour');
});

test('turbo-autonomous attend: GSD\'s executor references are listed to read, not inlined; the missing continuation template is composed from the commits and the stop; dropped done answers are named (journal 2026-10-14)', () => {
  const s = fs.readFileSync('skills/turbo-autonomous/SKILL.md', 'utf8');
  const a = s.slice(s.indexOf('## If the arguments are `attend <phase>`'), s.indexOf('## Otherwise'));
  const six = a.slice(a.indexOf('6. **Execute.**'), a.indexOf('7. **Hand back.**'));
  const refs = six.slice(six.indexOf('reference files'));
  for (const n of ['`execute-plan.md`', 'the summary template', '`checkpoints.md`', '`tdd.md`', '`worktree-path-safety.md`', '`executor-examples.md`', 'about 145 KB', '"Read these first"', 'instead (same effect, no huge output)', '`continuation-prompt.md`', 'GSD does not ship', "from the plan's commits so far and the stop"]) assert.ok(refs.includes(n), n);
  const one = a.slice(a.indexOf('1. **Take over the lane.**'), a.indexOf('2. **GSD core.**'));
  for (const n of ['`dropped done answers: …`', 'never answered done', 'the sitting runs here']) assert.ok(one.includes(n), n);
});

test('Answer the open questions: a live sitting (sitting: true) is never answered done; at its stop the session shows the way in instead of asking (journal 2026-10-14)', () => {
  const s = fs.readFileSync('skills/turbo-autonomous/SKILL.md', 'utf8');
  const answer = s.slice(s.indexOf('## Answer the open questions'));
  const three = answer.slice(answer.indexOf('3. Ask them'), answer.indexOf('4. For each answer'));
  for (const n of ['`sitting: true`', 'never answered done', '`turbo-run answer` refuses it', 'do not ask it: show its `question`', '`/turbo-autonomous attend <phase>` in a new Claude Code window']) assert.ok(three.includes(n), n);
});

test('turbo-controller: the user\'s session is the controller and turbo the worker; workers skip it; the brief, /turbo-autonomous and the installer lead to it', async () => {
  const s = fs.readFileSync('skills/turbo-controller/SKILL.md', 'utf8');
  assert.match(s, /^---\nname: turbo-controller\ndescription: .+\n---\n/);
  for (const n of ['`TURBO_LANE`', '`TURBO_BUILD_LANE`', 'ignore this skill', '`--by agent`', '`--by session`', 'Never record your choice as the user\'s', 'signs nothing', 'turbo-run note', 'turbo-run report', "turbo's own developer", 'AskUserQuestion', '(Recommended)', 'gh run list --commit', 'turbo-run context', 'claude -r', 'Never a bare `claude -c`', '`turbo-view-mod`']) assert.ok(s.includes(n), n);
  const { SESSION_START_HEAD } = await import('../lib/brief.mjs');
  assert.ok(SESSION_START_HEAD.includes('load the turbo-controller skill'));
  const a = fs.readFileSync('skills/turbo-autonomous/SKILL.md', 'utf8');
  assert.ok(a.slice(0, a.indexOf('## First: back from away mode?')).includes('The `turbo-controller` skill'));
  const { install } = await import('../install.mjs');
  assert.ok(install({ repoDir: '.', claudeHome: '/nonexistent-claude-home', dryRun: true }).files.includes('skills/turbo-controller/SKILL.md'));
});
