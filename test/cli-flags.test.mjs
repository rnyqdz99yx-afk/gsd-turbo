import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FLAGS, flagUsage, positional, unknownFlag } from '../lib/cli-flags.mjs';
import { PHASE_COMMANDS, PHASE_USAGE } from '../lib/cli-phase.mjs';
import { ADOPT_USAGE } from '../lib/cli-adopt.mjs';
import { ANNOTATE_USAGE, JOB_USAGE } from '../lib/cli-jobs.mjs';
import { CONFIG_USAGE } from '../lib/cli-config.mjs';
import { LANES_USAGE } from '../lib/cli-lanes.mjs';
import { COST_USAGE } from '../lib/cost.mjs';
import { WHATIF_USAGE } from '../lib/exec-whatif.mjs';
import { JOURNAL_USAGE } from '../lib/journal.mjs';
import { LEAN_USAGE } from '../lib/lean.mjs';
import { REPORT_USAGE } from '../lib/report.mjs';
import { ATTEST_USAGE } from '../lib/uat-attest.mjs';
import { UPDATE_USAGE } from '../lib/update.mjs';
import { WAIT_USAGE } from '../lib/wait.mjs';
import { WORKTREES_USAGE } from '../lib/worktrees.mjs';
import { logonCommand } from '../lib/autostart.mjs';
import { laneSystemPrompt, laneUserPrompt } from '../lib/lane-prompt.mjs';
import { jobSystemPrompt, jobUserPrompt } from '../lib/prep.mjs';
import { answerWakePrompt, inboxWakePrompt, stallWakePrompt } from '../lib/wake.mjs';
import { answerArgv, briefArgv, viewArgv } from '../mod/hooks/view-model.mjs';

// Hunt of 2026-12-24: bin/turbo-run.mjs refuses a flag that is not in lib/cli-flags.mjs, so a flag missing there breaks
// whoever passes it: a lane, the supervisor, the pane, a skill. These tests hold the table against all of them.
const read = (rel) => fs.readFileSync(path.resolve(rel), 'utf8');
const rows = (cmd) => (Array.isArray(FLAGS[cmd]) ? FLAGS[cmd] : Object.values(FLAGS[cmd]).flat()).map((f) => f.replace(/=$/, ''));

test('every command of the CLI has its row, and no row is of a command that is gone', () => {
  const src = read('bin/turbo-run.mjs');
  const cases = [...src.slice(src.indexOf('switch (cmd)')).matchAll(/^ {4}case '([a-z-]+)':/gm)].map((m) => m[1]);
  assert.ok(cases.length > 25, String(cases.length));
  assert.deepEqual(Object.keys(FLAGS).sort(), [...new Set([...cases, ...PHASE_COMMANDS])].sort());
});

test('every flag of a usage line is in the command\'s row', () => {
  const usage = { ...PHASE_USAGE, adopt: ADOPT_USAGE, annotate: ANNOTATE_USAGE, 'lane-status': JOB_USAGE, config: CONFIG_USAGE, lanes: LANES_USAGE, cost: COST_USAGE, 'exec-whatif': WHATIF_USAGE, journal: JOURNAL_USAGE, lean: LEAN_USAGE, report: REPORT_USAGE, update: UPDATE_USAGE, wait: WAIT_USAGE, worktrees: WORKTREES_USAGE };
  usage.uat = `${usage.uat} ${ATTEST_USAGE}`;
  for (const [cmd, line] of Object.entries(usage)) {
    for (const [f] of line.matchAll(/(?<![\w-])--[a-z][a-z-]*/g)) assert.ok(f === '--project' || rows(cmd).includes(f), `${cmd} ${f}`);
  }
});

test('every flag a parser asks for by name is in a row: the phase commands\' handlers', () => {
  const src = read('lib/cli-phase.mjs');
  const known = new Set([...PHASE_COMMANDS].flatMap(rows));
  const asked = new Set([...src.matchAll(/(?:flags|values)\.(?:has|get)\('(--[a-z-]+)'\)/g)].map((m) => m[1]));
  assert.ok(asked.size > 40, String(asked.size));
  assert.deepEqual([...asked].filter((f) => !known.has(f)), []);
});

// Every command turbo's texts give, with its arguments: a code span or a line of a code block that calls turbo-run.
const TEXTS = ['skills', 'agents', 'roles'].flatMap((dir) => fs.readdirSync(path.resolve(dir), { recursive: true }).map((f) => `${dir}/${String(f).split(path.sep).join('/')}`)).filter((f) => f.endsWith('.md')).concat('docs/reference.md', 'AGENTS.md', 'README.md', 'README.ru.md');
function calls(text) {
  const out = [];
  for (const m of text.matchAll(/turbo-run(?:\.mjs")? ([a-z][a-z-]*)((?:(?!turbo-run)[^`\n#»])*)/g)) {
    if (!Object.hasOwn(FLAGS, m[1])) continue;
    out.push([m[1], (m[2].match(/"[^"]*"|'[^']*'|[^\s[\]()|]+/g) ?? []).map((a) => a.replace(/[,.;:]+$/, ''))]);
  }
  return out;
}

test('no command that turbo\'s own skills, agents, roles and pages give is refused for its flags', () => {
  let n = 0;
  for (const file of TEXTS) {
    for (const [cmd, args] of calls(read(file))) {
      n++;
      assert.equal(unknownFlag(cmd, args), null, `${file}: turbo-run ${cmd} ${args.join(' ')}`);
    }
  }
  assert.ok(n > 300, `${n} calls read`);
});

test('no command the prompts of the lanes and jobs give is refused for its flags', () => {
  const t = 'turbo-run';
  const texts = [];
  for (const mode of ['full', 'safe']) {
    for (const pushMode of ['off', 'after-wave', 'after-phase']) texts.push(laneSystemPrompt({ phase: '3', turboRun: t, contextPct: 55, autonomy: 'standard', mode, tmpDir: '/tmp/x', pushMode, slots: true, lean: true }));
    texts.push(laneUserPrompt({ phase: '3', resume: true, mode, turboRun: t, answered: ['03-01-t1'], laneAnswered: ['ask-1'] }), answerWakePrompt({ phase: '3', turboRun: t, ids: ['03-01-t1'], lane: ['ask-1'], mode, moved: 2 }), stallWakePrompt({ phase: '3', turboRun: t, mode, minutes: 20 }));
  }
  texts.push(inboxWakePrompt({ phase: '3', turboRun: t, kind: 'note' }));
  for (const job of [{ kind: 'prep', phase: '3' }, { kind: 'annotate' }]) texts.push(jobSystemPrompt({ job, turboRun: t, contextPct: 55, tmpDir: '/tmp/x' }), jobUserPrompt(job, { turboRun: t }));
  // a command in a sentence ends where the sentence goes on
  const found = texts.flatMap((x) => calls(x.replace(/, (?:or|then|do|and) |\. |; | and | a (?=--wait line)/g, '\n')));
  assert.ok(found.length > 60, `${found.length} calls read`);
  for (const [cmd, args] of found) assert.equal(unknownFlag(cmd, args), null, `turbo-run ${cmd} ${args.join(' ')}`);
});

test('no call turbo makes by itself is refused: the pane, the logon launcher, start\'s daemon, the build\'s test runs', () => {
  const at = { node: 'node', turboRun: 'turbo-run.mjs', root: '/p' };
  const q = { phase: '3', id: '03-01-t1', rev: 2 };
  const argvs = [
    viewArgv(at), briefArgv(at), logonCommand(at), answerArgv({ ...at, question: q, option: 1 }), answerArgv({ ...at, question: q, text: '--dry-run' }),
    ...[
      ['daemon', '--project', '/p', '--mode', 'full', '--from', '3', '--to', '4', '--plan-only', '--autostart'],
      ['brief', '--cached-only'],
      ['test-changed', '--project', '/p', '--only', 'test/a.test.js', '--only', 'test/b.test.js'],
      ['test-changed', '--project', '/p', '--merge', 'f'.repeat(40)],
      ['push-request', '3', '--at', 'phase', '--wait', '--project', '/p'],
      ['lane-status', '3', 'owner-needed', '--job', 'prep', '--reason', 'two decisions', '--questions', '/tmp/q.md'],
      ['install-host', '1', '--project', '/p'],
    ].map((a) => ['node', 'turbo-run.mjs', ...a]),
  ];
  for (const [, , cmd, ...args] of argvs) assert.equal(unknownFlag(cmd, args), null, `${cmd} ${args.join(' ')}`);
});

test('unknownFlag: the first flag the command, or its subcommand, does not know; a value is never a flag', () => {
  assert.equal(unknownFlag('park', ['3', '--undoo']), '--undoo');
  assert.equal(unknownFlag('park', ['3', '--undo', '--project', '--dry-run']), null);
  assert.equal(unknownFlag('answer', ['3', 'q1', '--text', '--dry-run', '--by', 'session']), null);
  assert.equal(unknownFlag('answer', ['3', 'q1', '--text', 'x', '--dry-run']), '--dry-run');
  // lean apply has --dry-run, lean off has none, wherever it stands
  assert.equal(unknownFlag('lean', ['apply', '--dry-run']), null);
  assert.equal(unknownFlag('lean', ['--dry-run', 'off']), '--dry-run');
  assert.equal(unknownFlag('report', ['--summary', 'send', '--title', 'it broke']), null);
  assert.equal(unknownFlag('report', ['send', 'id', '--title', 'x']), '--title');
  // no command reads --, so what follows it would be lost
  assert.equal(unknownFlag('note', ['3', '--', '--force', 'is gone']), '--');
  // an unknown command or subcommand is that command's own usage error
  assert.equal(unknownFlag('nope', ['--x']), null);
  assert.equal(unknownFlag('lean', ['of', '--json']), null);
  assert.deepEqual(positional('lane-status', ['3', 'owner-needed', '--questions', 'q.md', '--job', 'prep']), ['3', 'owner-needed']);
  assert.equal(flagUsage('away'), 'away [--set] [--json]');
});
