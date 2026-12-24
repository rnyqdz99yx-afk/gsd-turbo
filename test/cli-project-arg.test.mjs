import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { agree } from './helpers/agree.mjs';
import { tmpDir, tmpGitRepo } from './helpers/tmp.mjs';
import { readLaneStatus } from '../lib/run-status.mjs';
import { readProgress } from '../lib/phase-progress.mjs';
import { PHASE_COMMANDS, VALUE_FLAGS as PHASE_VALUE_FLAGS } from '../lib/cli-phase.mjs';
import { FLAGS, positional, projectNamed, valueFlags } from '../lib/cli-flags.mjs';
import { readAnswers } from '../lib/questions.mjs';
import { DECISION_PLAN, writePhase } from './helpers/plans.mjs';
import { fakeGsdCore } from './helpers/fake-gsd.mjs';

const CLI = path.resolve('bin/turbo-run.mjs');
const run = (args, cwd) => execFileSync(process.execPath, [CLI, ...args], { cwd, env: { ...process.env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// Two projects: the one named with --project draws in Russian, the one the command runs in in English.
function projects() {
  const named = tmpDir('named');
  fs.mkdirSync(path.join(named, '.planning', 'turbo', 'run'), { recursive: true });
  fs.writeFileSync(path.join(named, '.planning', 'turbo', 'config.json'), JSON.stringify({ lang: 'ru' }));
  const here = tmpDir('here');
  fs.mkdirSync(path.join(here, '.planning', 'turbo', 'run'), { recursive: true });
  return { named: agree(named), here: agree(here) };
}

test('a flag value is never read as a flag: an answer text that says --project, --by, --rev or -x leaves the project named by --project', () => {
  const { named, here } = projects();
  for (const text of ['--project', '--by', '--rev', '-x']) {
    assert.equal(projectNamed('answer', ['3', 'q1', '--text', text, '--project', named, '--by', 'session']), named, text);
  }
  assert.equal(projectNamed('answer', ['3', 'q1', '--text', '--project', '--by', 'session']), '', 'a --project that is a value names no project: the one the command runs in');
  assert.equal(JSON.parse(run(['view', '--project', named, '--json'], here)).ui.lang, 'ru');
  assert.equal(JSON.parse(run(['view', '--json'], here)).ui.lang, 'en');
});

test('every value flag of every command keeps a --project text as its value; the parser of the phase commands reads the same flags with a value', () => {
  const { named, here } = projects();
  for (const cmd of Object.keys(FLAGS)) {
    for (const f of [...valueFlags(cmd)].filter((x) => x !== '--project')) assert.equal(projectNamed(cmd, [f, '--project', '--project', named]), named, `${cmd} ${f}`);
  }
  const phase = new Set([...PHASE_COMMANDS].flatMap((cmd) => [...valueFlags(cmd)]));
  assert.deepEqual([...phase].sort(), [...PHASE_VALUE_FLAGS].sort());
  // (note --gap says what the note is, owner-gaps --gap <n> names one: note reads its own arguments, lib/cli-phase.mjs noteCommand)
  const own = { note: ['--gap'] };
  for (const cmd of PHASE_COMMANDS) assert.deepEqual(FLAGS[cmd].filter((f) => f.endsWith('=') !== PHASE_VALUE_FLAGS.has(f.replace(/=$/, ''))), own[cmd] ?? [], cmd);
  assert.deepEqual(positional('note', ['3', '--gap', 'a fault', '--project', named]), ['3', 'a fault']);
  run(['phase-step', '3', '--done', 'freshness', '--note', '--project', '--project', named], here);
  const progress = readProgress(named, '3');
  assert.deepEqual([progress.done, progress.notes.freshness], [['freshness'], '--project']);
});

test('a lane-status reason that reads --project is the reason, not the project', () => {
  const { named, here } = projects();
  run(['lane-status', '3', 'needs-owner', '--reason', '--project', '--project', named], here);
  assert.deepEqual([readLaneStatus(named, '3')?.status, readLaneStatus(named, '3')?.reason], ['needs-owner', '--project']);
  assert.equal(readLaneStatus(here, '3'), null);
});

// Hunt of 2026-12-24: --project took any folder for the project: `stop --project <a subfolder>` said «stopped» while the
// supervisor ran on, and `status` made a second .planning/ there, which every later command in that folder then took for
// the project
const files = (dir) => fs.readdirSync(dir, { recursive: true }).map((f) => String(f).split(path.sep).join('/')).sort();
const any = (args, cwd, extra = {}) => spawnSync(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, TURBO_LANE: '', TURBO_BUILD_LANE: '', TURBO_UPDATE_CHECK: 'off', ...extra }, encoding: 'utf8', windowsHide: true, timeout: 60000 });

test('--project names the project a folder lies in; a folder in none, or one that is not there, is refused and gets nothing written', () => {
  const { named } = projects();
  const sub = path.join(named, 'backend', 'src');
  fs.mkdirSync(sub, { recursive: true });
  const elsewhere = tmpDir('elsewhere');
  assert.equal(JSON.parse(any(['view', '--project', sub, '--json'], elsewhere).stdout).ui.lang, 'ru');
  let r = any(['stop', '--project', sub], elsewhere);
  assert.ok(fs.existsSync(path.join(named, '.planning', 'turbo', 'run', 'owner-stop.json')), `the stop is the project's: ${r.stdout}${r.stderr}`);
  assert.deepEqual(files(path.join(named, 'backend')), ['src']);
  const none = tmpDir('none');
  for (const at of [none, path.join(none, 'typo')]) {
    for (const cmd of [['stop'], ['status'], ['park', '3'], ['init'], ['questions', '--open']]) {
      r = any([...cmd, '--project', at], elsewhere);
      assert.equal(r.status, 1, `${cmd.join(' ')}: ${r.stdout}${r.stderr}`);
      assert.equal(r.stderr, `no .planning directory found at ${at} or above it; nothing was done\n`, cmd.join(' '));
      assert.equal(r.stdout, '', cmd.join(' '));
    }
  }
  assert.deepEqual([files(none), files(elsewhere)], [[], []]);
});

// Hunt of 2026-12-24: `note 44.1` for 44.10 and `resume 4 --start` for 41 said that it was done
test('park, note and resume refuse a phase the milestone does not have, naming the open ones; one that is there passes', () => {
  const root = tmpDir('no-such-phase');
  fs.mkdirSync(path.join(root, '.planning', 'turbo', 'run'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), '# Roadmap\n\n### Phase 2: Api\n**Goal**: x\n');
  const row = (number, o = {}) => ({ number, name: `P${number}`, dep_phases: [], phase_complete: false, roadmap_complete: false, implementation_complete: false, plan_count: 0, summary_count: 0, has_context: false, is_active: false, verification_status: null, disk_status: 'empty', ...o });
  fakeGsdCore(root, { manager: { milestone_version: 'v1', phases: [row('1', { phase_complete: true, verification_status: 'passed' }), row('2'), row('44.10')] } });
  const before = files(root);
  for (const cmd of [['park', '44.1'], ['note', '44.1', 'the fix is in'], ['resume', '44.1'], ['resume', '4', '--start']]) {
    const r = any(cmd, root);
    assert.equal(r.status, 1, `${cmd.join(' ')}: ${r.stdout}${r.stderr}`);
    assert.equal(r.stderr, `turbo-run ${cmd[0]}: there is no phase ${cmd[1]} in this milestone (open: 2, 44.10); nothing was done\n`);
    assert.deepEqual([r.stdout, files(root)], ['', before], cmd.join(' '));
  }
  // a phase turbo has a record of, though GSD does not list it now
  fs.writeFileSync(path.join(root, '.planning', 'turbo', 'run', 'p7.json'), '{"status":"failed","reason":"x"}');
  assert.equal(any(['note', '7', 'the fix is in'], root).status, 0);
  // by GSD's list, and by the ROADMAP alone
  for (const phase of ['44.10', '2']) assert.equal(any(['note', phase, 'the fix is in'], root).status, 0, phase);
});

test('status, brief and view leave no file in a GSD project that never used turbo', () => {
  const root = tmpDir('plain-gsd');
  fs.mkdirSync(path.join(root, '.planning'));
  fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), '# Roadmap\n');
  fakeGsdCore(root);
  const before = files(root);
  for (const cmd of ['status', 'brief', 'view']) {
    const r = any([cmd], root);
    assert.equal(r.status, 0, `${cmd}: ${r.stderr}`);
    assert.deepEqual(files(root), before, cmd);
  }
});

test('--project after the positional arguments still names the project; arguments after -- are never flags', () => {
  const { named, here } = projects();
  run(['lane-status', '3', 'done', '--project', named], here);
  assert.equal(readLaneStatus(named, '3')?.status, 'done');
  assert.equal(projectNamed('view', ['--json', '--', '--project', named]), '');
});

test('turbo-run questions and answer take their values through cli-phase VALUE_FLAGS: the pane\'s argv with a text that reads --project answers the named project', () => {
  for (const f of ['--class', '--preanswers', '--stop', '--agent', '--kind', '--question', '--delivered', '--path', '--option', '--text', '--by', '--rev']) assert.ok(PHASE_VALUE_FLAGS.has(f), f);
  const { here } = projects();
  // a git repository: with no lane running, turbo-run answer commits the answers file
  const named = tmpGitRepo();
  writePhase(named, '32-auth', { '32-09-PLAN.md': DECISION_PLAN });
  const env = { ...process.env, CLAUDE_CONFIG_DIR: tmpDir('home'), TURBO_LANE: '', TURBO_BUILD_LANE: '' };
  const cli = (args) => execFileSync(process.execPath, [CLI, ...args], { cwd: here, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  cli(['questions', '--project', named, '32']);
  // the argv the turbo-view pane builds (mod/hooks/view-model.mjs answerArgv): the text last, after every real flag
  assert.match(cli(['answer', '--project', named, '32', '32-09-t2', '--by', 'pane', '--rev', '1', '--text', '--project']), /^answered 32-09-t2: --project \(condition: the checkpoint offers the options the plan lists\), pane, \S+ · committed\n$/);
  assert.deepEqual(readAnswers(named, '32').map((r) => [r.answer, r.by]), [['--project', 'pane']]);
  assert.deepEqual(readAnswers(here, '32'), []);
});
