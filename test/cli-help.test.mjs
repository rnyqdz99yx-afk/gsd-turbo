import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpDir } from './helpers/tmp.mjs';
import { PHASE_COMMANDS, PHASE_USAGE } from '../lib/cli-phase.mjs';
import { JOB_USAGE } from '../lib/cli-jobs.mjs';
import { LANE_STATUSES } from '../lib/run-status.mjs';

// Seen live 2026-12-04: turbo-run start --help started the supervisor and a whole multi-phase run. --help and -h now
// print the usage and do nothing else, whatever the command: checked on a temporary project and Claude config directory,
// with only node on PATH, so a command that ran anyway would find no claude to start.
const CLI = path.resolve('bin/turbo-run.mjs');
const PATH_KEY = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
const GENERAL = /^usage: turbo-run <doctor\|init\|start\|daemon\|status\|[a-z|-]+> \[args\]\n$/;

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
  for (const args of [['--help'], ['-h'], ['status', '--help'], ['stop', '-h'], ['doctor', '--help']]) assert.match(help(s, args), GENERAL, args.join(' '));
});

test('every phase command has its usage line for --help', () => {
  assert.deepEqual(Object.keys(PHASE_USAGE).sort(), [...PHASE_COMMANDS].sort());
  for (const [cmd, line] of Object.entries(PHASE_USAGE)) assert.ok(line.startsWith(`${cmd} `), cmd);
});
