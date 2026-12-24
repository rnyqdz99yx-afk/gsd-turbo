import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpDir, tmpGitRepo } from './helpers/tmp.mjs';
import { PHASE_COMMANDS, PHASE_USAGE } from '../lib/cli-phase.mjs';
import { JOB_USAGE } from '../lib/cli-jobs.mjs';
import { LANE_STATUSES } from '../lib/run-status.mjs';

// Seen live 2026-12-04: turbo-run start --help started the supervisor and a whole multi-phase run. --help and -h now
// print the usage and do nothing else, whatever the command: checked on a temporary project and Claude config directory,
// with only node on PATH, so a command that ran anyway would find no claude to start.
const CLI = path.resolve('bin/turbo-run.mjs');
const PATH_KEY = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
const GENERAL = /^usage: turbo-run <doctor\|init\|start\|status\|[a-z|-]+> \[args\]\n$/;

function setup() {
  const root = tmpDir('help');
  fs.mkdirSync(path.join(root, '.planning'));
  fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), '# Roadmap\n');
  const home = tmpDir('help-home');
  const env = { ...process.env, [PATH_KEY]: path.dirname(process.execPath), CLAUDE_CONFIG_DIR: home, HOME: home, USERPROFILE: home, TURBO_LANE: '', TURBO_BUILD_LANE: '' };
  return { root, home, env };
}

// Every directory and file under dir, with its content.
function tree(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const rel = path.relative(dir, p).split(path.sep).join('/');
      if (e.isDirectory()) {
        out[`${rel}/`] = '';
        walk(p);
      } else out[rel] = fs.readFileSync(p, 'utf8');
    }
  };
  walk(dir);
  return out;
}

// Runs turbo-run with args in the project; asserts exit 0, nothing on stderr, nothing changed. -> stdout
function help(s, args, env = s.env) {
  const before = [tree(s.root), tree(s.home)];
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: s.root, env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  const what = args.join(' ');
  assert.equal(r.status, 0, `${what}: ${r.stderr}`);
  assert.equal(r.stderr, '', what);
  assert.deepEqual([tree(s.root), tree(s.home)], before, `${what}: nothing written`);
  return r.stdout;
}

test('start --help and -h print start\'s usage, exit 0 and start nothing', () => {
  const s = setup();
  const line = 'usage: turbo-run start [--from <phase>] [--to <phase>] | start --only <phase> | start --all\n';
  for (const args of [['start', '--help'], ['start', '-h'], ['start', '--only', '3', '--help'], ['start', '--all', '-h'], ['start', '--autostart', '--help']]) {
    assert.equal(help(s, args), line, args.join(' '));
  }
  assert.ok(!fs.existsSync(path.join(s.root, '.planning', 'turbo')), 'no supervisor state, log or lock');
});

test('commands that write state print their usage line with --help and write nothing: init, lane-status, note, phase-step', () => {
  const s = setup();
  assert.equal(help(s, ['init', '--lang', 'ru', '--help']), 'usage: turbo-run init [--lang en|ru] [--autonomy standard|max]\n');
  assert.equal(help(s, ['lane-status', '3', 'done', '--help']), `usage: turbo-run lane-status <phase> <${LANE_STATUSES.join('|')}> [--reason <text>] [--base <sha>] | ${JOB_USAGE}\n`);
  assert.equal(help(s, ['note', '3', 'the', 'main', 'branch', 'has', 'it', '-h']), `usage: turbo-run ${PHASE_USAGE.note}\n`);
  assert.equal(help(s, ['phase-step', '3', '--done', 'freshness', '--help']), `usage: turbo-run ${PHASE_USAGE['phase-step']}\n`);
  // a lane's command looks after the supervisor first (it may start one): never with --help
  assert.equal(help(s, ['lane-status', '3', 'needs-owner', '--help'], { ...s.env, TURBO_LANE: '1' }), `usage: turbo-run lane-status <phase> <${LANE_STATUSES.join('|')}> [--reason <text>] [--base <sha>] | ${JOB_USAGE}\n`);
});

test('a flag that takes no value in its own command never hides --help after it; the value of a flag that takes one is its value', () => {
  const s = setup();
  // --log (cost), --done (attend) take a value in the phase commands, none here
  assert.match(help(s, ['cost', '3', '--log', '--help']), /^usage: turbo-run cost <phase> /);
  assert.equal(help(s, ['attend', '3', '--done', '-h']), 'usage: turbo-run attend <phase> [--done]\n');
  // the reason is --help: the command runs and records it
  const r = spawnSync(process.execPath, [CLI, 'lane-status', '3', 'needs-owner', '--reason', '--help'], { cwd: s.root, env: s.env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.root, '.planning', 'turbo', 'run', 'p3.json'), 'utf8')).reason, '--help');
});

test('--help with no command, or with one that has no usage line of its own, prints the general usage', () => {
  const s = setup();
  for (const args of [['--help'], ['-h'], ['status', '--help'], ['stop', '-h']]) assert.match(help(s, args), GENERAL, args.join(' '));
});

// #42: doctor's own line names --full-test; with --help nothing runs, the tests least of all
test('doctor --help prints doctor\'s usage with --full-test and runs nothing', () => {
  const s = setup();
  for (const args of [['doctor', '--help'], ['doctor', '--full-test', '-h'], ['doctor', '--json', '--full-test', '--help']]) assert.equal(help(s, args), 'usage: turbo-run doctor [--json] [--full-test]\n', args.join(' '));
});

// v0.11.10 (live run 2026-12-04: a controller probed four commands for their usage in one shell line; on an older turbo
// stop --help stopped a live run's supervisor and start --help started a new one): every command of the CLI, from its
// own general usage line and the phase commands, answers --help with a usage line in a git project with turbo's
// directories and changes nothing: no file (the .git directory included), no commit, ref, index or worktree change, no
// supervisor state or lock (a process a command started would have to write them).
function gitProject() {
  const root = tmpGitRepo();
  const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
  fs.mkdirSync(path.join(root, '.planning'));
  fs.writeFileSync(path.join(root, '.planning', 'ROADMAP.md'), '# Roadmap\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'docs: roadmap');
  // turbo's directories, so a command that ran would find where it writes (the owner-stop mark, supervisor.json)
  fs.mkdirSync(path.join(root, '.planning', 'turbo', 'run'), { recursive: true });
  const home = tmpDir('help-home');
  const env = { ...process.env, [PATH_KEY]: path.dirname(process.execPath), CLAUDE_CONFIG_DIR: home, HOME: home, USERPROFILE: home, TURBO_LANE: '', TURBO_BUILD_LANE: '' };
  const state = () => ['rev-parse HEAD', 'for-each-ref', 'status --porcelain --untracked-files=all', 'worktree list --porcelain', 'stash list'].map((c) => git(...c.split(' ')));
  return { root, home, env, state };
}
const COMMANDS = () => {
  const general = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', windowsHide: true, timeout: 30000 }).stdout;
  const listed = /<([a-z|-]+)>/.exec(general)[1].split('|');
  return [...new Set([...listed, ...PHASE_COMMANDS, 'daemon', 'build', 'install-host', 'slice-ahead'])].sort();
};

test('every command answers --help with a usage line and changes nothing in a git project: stop and start included', () => {
  const s = gitProject();
  const before = [tree(s.root), tree(s.home), s.state()];
  const commands = COMMANDS();
  for (const c of ['start', 'stop', 'resume', 'attend', 'answer', 'park', 'note', 'build', 'update', 'lock']) assert.ok(commands.includes(c), c);
  const runs = [...commands.map((c) => [c, '--help']), ['start', '-h'], ['stop', '-h'], ['stop', '--project', s.root, '--help'], ['start', '--from', '3', '--to', '4', '-h']];
  for (const args of runs) {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: s.root, env: s.env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    const what = args.join(' ');
    assert.equal(r.status, 0, `${what}: ${r.stderr}`);
    assert.equal(r.stderr, '', what);
    assert.match(r.stdout, /^usage: turbo-run /, what);
    assert.deepEqual([tree(s.root), tree(s.home), s.state()], before, `${what}: nothing changed`);
  }
  assert.deepEqual(fs.readdirSync(path.join(s.root, '.planning', 'turbo', 'run')), [], 'no supervisor state, lock or stop mark');
});

// v0.11.10: start and stop take no argument and only their own flags; anything else is an error, and nothing is done
test('an unknown flag or a stray argument on stop, start or doctor is an error: exit 1, the usage, nothing done', () => {
  const s = gitProject();
  const before = [tree(s.root), tree(s.home), s.state()];
  const cases = [
    [['stop', '--force'], /^turbo-run stop: unknown flag --force; nothing was done\nusage: turbo-run stop \[--by agent\] \[--project <root>\]\n$/],
    [['stop', '12.3'], /^turbo-run stop: it takes no argument \(got "12\.3"\); nothing was done\nusage: turbo-run stop/],
    [['stop', '--project', s.root, '--now'], /^turbo-run stop: unknown flag --now; nothing was done/],
    [['start', '--frm', '3'], /^turbo-run start: unknown flag --frm; nothing was done\nusage: turbo-run start \[--from <phase>\] \[--to <phase>\] \| start --only <phase> \| start --all\n$/],
    [['start', '3'], /^turbo-run start: it takes no argument \(got "3"\); nothing was done/],
    [['start', '--from', '3', '--wait'], /^turbo-run start: unknown flag --wait; nothing was done/],
    // #42: a mistyped --full-test once ran plain doctor and exited 0, which read as green
    [['doctor', '--full-tests'], /^turbo-run doctor: unknown flag --full-tests; nothing was done\nusage: turbo-run doctor \[--json\] \[--full-test\]\n$/],
    [['doctor', '--json', 'full'], /^turbo-run doctor: it takes no argument \(got "full"\); nothing was done/],
  ];
  for (const [args, re] of cases) {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: s.root, env: s.env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    const what = args.join(' ');
    assert.equal(r.status, 1, `${what}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, re, what);
    assert.equal(r.stdout, '', what);
    assert.deepEqual([tree(s.root), tree(s.home), s.state()], before, `${what}: nothing changed`);
  }
});

// Hunt of 2026-12-24: every other command dropped a flag it did not know and did the real thing with exit 0: a session
// that tried a deleting command with --dry-run first removed the slots, committed, filed a public issue. (autostart off
// and an id that names no report stand for their dangerous sisters, so a broken refusal harms nothing here either.)
test('an unknown flag is refused by every command that writes: the flag named, the usage, nothing done', () => {
  const s = gitProject();
  const before = [tree(s.root), tree(s.home), s.state()];
  const sha = 'f'.repeat(64);
  const cases = [
    [['park', '3', '--undoo'], 2, /^turbo-run park: unknown flag --undoo; nothing was done\nusage: turbo-run park <phase> \[--undo\]\n$/],
    [['park', '3', '--dry-run'], 2, /^turbo-run park: unknown flag --dry-run; nothing was done\n/],
    [['note', '3', 'main', 'has', 'it', '--dry-run'], 2, /^turbo-run note: unknown flag --dry-run; nothing was done\n/],
    [['lanes', 'remove', '--dry-run'], 2, /^turbo-run lanes: unknown flag --dry-run; nothing was done\nusage: turbo-run lanes setup /],
    [['lean', 'off', '--dry-run'], 2, /^turbo-run lean: unknown flag --dry-run; nothing was done\nusage: turbo-run lean status /],
    [['adopt', 'apply', '--answers', '', '--plan-sha', sha, '--dry-run'], 2, /^turbo-run adopt: unknown flag --dry-run; nothing was done\n/],
    [['report', 'send', 'no-such-report', '--dry-run'], 2, /^turbo-run report: unknown flag --dry-run; nothing was done\nusage: turbo-run report --summary /],
    [['autostart', 'off', '--dry-run'], 2, /^turbo-run autostart: unknown flag --dry-run; nothing was done\nusage: turbo-run autostart on\|off\|status/],
    [['init', '--dry-run'], 1, /^turbo-run init: unknown flag --dry-run; nothing was done\nusage: turbo-run init \[--lang en\|ru\]/],
    [['init', '--lang=ru'], 1, /^turbo-run init: unknown flag "--lang=ru"; nothing was done\n/],
    [['init', 'ru'], 1, /^turbo-run init: it takes no argument \(got "ru"\); nothing was done\n/],
    [['resume', '3', '--dry-run'], 2, /^turbo-run resume: unknown flag --dry-run; nothing was done\n/],
    [['attend', '3', '--dry-run'], 2, /^turbo-run attend: unknown flag --dry-run; nothing was done\n/],
    [['away', '--set', '--dry-run'], 2, /^turbo-run away: unknown flag --dry-run; nothing was done\nusage: turbo-run away \[--set\] \[--json\]\n$/],
    [['gates', 'off', '3', '--dry-run'], 2, /^turbo-run gates: unknown flag --dry-run; nothing was done\n/],
    [['push-allow', '3', 'r1', '--dry-run'], 2, /^turbo-run push-allow: unknown flag --dry-run; nothing was done\n/],
    [['lane-status', '3', 'done', '--dry-run'], 2, /^turbo-run lane-status: unknown flag --dry-run; nothing was done\n/],
    [['lane-status', '3', 'done', '-n'], 2, /^turbo-run lane-status: unknown flag -n; nothing was done\n/],
    // 1 would read as red tests
    [['test-changed', '--dry-run'], 2, /^turbo-run test-changed: unknown flag --dry-run; nothing was done\n/],
  ];
  for (const [args, code, re] of cases) {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: s.root, env: s.env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    const what = args.join(' ');
    assert.equal(r.status, code, `${what}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, re, what);
    assert.equal(r.stdout, '', what);
    assert.deepEqual([tree(s.root), tree(s.home), s.state()], before, `${what}: nothing changed`);
  }
});

// Hunt of 2026-12-24: daemon stood in the usage between start and status and took any words: `daemon status` started a
// supervisor over the whole milestone, in safe mode, without doctor. And a lane's `turbo-run stop` ended the whole run as
// the user's own stop, after which a led project starts nothing by itself.
test('daemon is start\'s own: no word after it, never in a lane, nor where nobody agreed to a led project; it is in no usage line', () => {
  const s = gitProject();
  const before = [tree(s.root), tree(s.home), s.state()];
  const go = (args, env = s.env) => spawnSync(process.execPath, [CLI, ...args], { cwd: s.root, env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  for (const word of ['status', 'stop']) {
    const r = go(['daemon', word]);
    assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
    assert.equal(r.stderr, `turbo-run daemon: it takes no argument (got "${word}"); nothing was done\nusage: turbo-run start [--from <phase>] [--to <phase>] | start --only <phase> | start --all (it starts the supervisor, turbo-run daemon, by itself)\n`);
  }
  for (const cmd of ['daemon', 'stop']) {
    const r = go([cmd], { ...s.env, TURBO_LANE: '1' });
    assert.equal(r.status, 1, `${cmd}: ${r.stdout}${r.stderr}`);
    assert.equal(r.stderr, `refused: ${cmd} is the owner's: a lane never runs it\n`);
  }
  assert.deepEqual([tree(s.root), tree(s.home), s.state()], before, 'no supervisor state, no stop mark');
  // a clone of a led project: the yes is asked of the person here (start's rule)
  fs.writeFileSync(path.join(s.root, '.planning', 'turbo', 'config.json'), '{"lead":true}');
  const r = go(['daemon']);
  assert.equal(r.status, 1, `${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /^nothing was started: this project is set up for Claude to lead it, and nobody has agreed to that on this computer yet\./);
  assert.deepEqual(fs.readdirSync(path.join(s.root, '.planning', 'turbo', 'run')), []);
  assert.ok(!go(['--help']).stdout.includes('daemon'));
});

test('every phase command has its usage line for --help', () => {
  assert.deepEqual(Object.keys(PHASE_USAGE).sort(), [...PHASE_COMMANDS].sort());
  for (const [cmd, line] of Object.entries(PHASE_USAGE)) assert.ok(line.startsWith(`${cmd} `), cmd);
});
