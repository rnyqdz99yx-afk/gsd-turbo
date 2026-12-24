import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpDir } from './helpers/tmp.mjs';
import { bashCheck, doctor, supportsMods } from '../lib/doctor.mjs';
import { agree } from './helpers/agree.mjs';
import { mainProject, slotFixture } from './helpers/slots.mjs';
import { setupSlots, slotPath } from '../lib/slots.mjs';
import { trustLine, untrustSlot } from '../lib/trust.mjs';
import { GSD_FILES } from '../lib/contract.mjs';

function env() {
  const home = tmpDir('home');
  const core = path.join(home, 'gsd-core');
  fs.mkdirSync(path.join(core, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(core, 'VERSION'), '1.16.0');
  const root = tmpDir('proj');
  fs.mkdirSync(path.join(root, '.planning'));
  // stage 2: full mode also needs the installed turbo-phase skill and turbo-uat agent
  fs.mkdirSync(path.join(home, 'skills', 'turbo-phase'), { recursive: true });
  fs.writeFileSync(path.join(home, 'skills', 'turbo-phase', 'SKILL.md'), 'x');
  fs.mkdirSync(path.join(home, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(home, 'agents', 'turbo-uat.md'), 'x');
  return { home, core, root };
}

const execOk = (version) => (cmd, args) => {
  if (cmd === 'git') return 'git version 2.45.0';
  if (args.includes('manager')) return '{"phases":[]}';
  if (args.includes('render-hooks')) return '{"activeHooks":[]}';
  if (args.includes('agents')) return '[]';
  if (args.includes('--version')) return `${version} (Claude Code)`;
  return '';
};

const BIN = { cmd: 'claude', prefix: [], shell: false };

test('full mode when everything is in range', () => {
  const e = env();
  const r = doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home }, exec: execOk('2.1.291'), claudeBin: BIN });
  assert.equal(r.mode, 'full', JSON.stringify(r.checks));
  assert.deepEqual(r.warnings, []);
});

// #27: a supervisor autostart starts at logon has the logon PATH, whose bash is WSL's launcher
test('#27 bash: doctor names the bash turbo runs commands through; on Windows only WSL\'s launcher fails with what to do; never part of the mode', () => {
  const SYS = 'C:\\Windows\\System32';
  const GIT = 'C:\\Program Files\\Git';
  const logon = { PATH: `${SYS};${GIT}\\cmd` };
  const files = (...f) => (x) => f.includes(x);
  assert.deepEqual(bashCheck({ platform: 'win32', env: logon, exists: files(`${SYS}\\bash.exe`, `${GIT}\\cmd\\git.exe`, `${GIT}\\bin\\bash.exe`) }), { ok: true, detail: `${GIT}\\bin\\bash.exe` });
  assert.deepEqual(bashCheck({ platform: 'win32', env: logon, exists: files(`${SYS}\\bash.exe`) }), { ok: false, detail: `${SYS}\\bash.exe is WSL's launcher, and no Git Bash was found: turbo runs commands through Git Bash; install Git for Windows, or start turbo from Git Bash` });
  assert.deepEqual(bashCheck({ platform: 'win32', env: logon, exists: () => false }), { ok: true, warn: true, detail: 'no bash found: test.full runs through the system shell, and a targeted jest or vitest run cannot run' });
  for (const platform of ['linux', 'darwin']) {
    assert.deepEqual(bashCheck({ platform, env: { PATH: '/proj/bin:/usr/local/bin:/bin' }, root: '/proj', exists: files('/proj/bin/bash', '/bin/bash') }), { ok: true, detail: '/bin/bash' }, platform);
    assert.equal(bashCheck({ platform, env: { PATH: '/usr/bin' }, exists: () => false }).warn, true, platform);
  }
  // in doctor: a FAIL line of its own; the mode stays full (start still starts; the test run says it again)
  const e = env();
  const r = doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home }, exec: execOk('2.1.291'), claudeBin: BIN, bashFrom: { platform: 'win32', env: logon, exists: files(`${SYS}\\bash.exe`) } });
  assert.equal(r.mode, 'full', JSON.stringify(r.checks));
  assert.deepEqual(r.checks.find((c) => c.name === 'bash'), { name: 'bash', ok: false, detail: `${SYS}\\bash.exe is WSL's launcher, and no Git Bash was found: turbo runs commands through Git Bash; install Git for Windows, or start turbo from Git Bash` });
  assert.deepEqual(r.warnings, []);
});

// GitHub #58: 50 full runs of one phase, and doctor said nothing
test('a warning where targeted tests are off for good, with the reason', () => {
  const e = env();
  fs.writeFileSync(path.join(e.root, 'package.json'), JSON.stringify({ scripts: { test: 'jest' }, jest: { collectCoverage: true, coverageThreshold: {} } }));
  const exec = (cmd, args, opts) => (cmd === 'git' && args[0] === 'ls-files' ? 'package.json\0' : execOk('2.1.291')(cmd, args, opts));
  assert.deepEqual(doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home }, exec, claudeBin: BIN }).warnings, ['targeted tests are off in (root): jest config sets coverageThreshold; every merge of a build runs all of its tests']);
});

// GitHub #61
test('test.merge_skip and test.merge_always: no line without them; what they come to in this project; a warning where they do nothing', () => {
  const e = env();
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(e.root, f)), { recursive: true }); fs.writeFileSync(path.join(e.root, f), s); };
  const files = { 'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }), 'src/a.test.ts': '', 'e2e/buy.test.ts': '', 'e2e/tour.test.ts': '', 'e2e/helper.ts': '' };
  for (const [f, s] of Object.entries(files)) w(f, s);
  const exec = (cmd, args, opts) => (cmd === 'git' && args[0] === 'ls-files' ? Object.keys(files).join('\0') : execOk('2.1.291')(cmd, args, opts));
  const line = (test, more = {}) => {
    w('.planning/turbo/config.json', JSON.stringify({ test: { full: 'npm test', ...test }, ...more }));
    const r = doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home }, exec, claudeBin: BIN });
    assert.equal(r.mode, 'full', JSON.stringify(r.checks));
    return r.checks.find((c) => c.name === 'merge-tests') ?? r.warnings;
  };
  assert.deepEqual(line({}), []);
  assert.deepEqual(line({ merge_skip: ['e2e/**'], merge_always: ['e2e/buy.test.ts'] }), { name: 'merge-tests', ok: true, detail: "a merge of a build leaves out 1 of 3 test files unless it changed them, and the phase's full run holds them; 1 runs with every targeted run" });
  const wrong = line({ merge_skip: ['e2e/**', 'e2e'], merge_always: ['e2e/gone.test.ts'] }, { build: { enabled: false } });
  assert.equal(wrong.warn, true);
  assert.match(wrong.detail, /But the mask e2e fits no test file that test\.full holds; git does not track e2e\/gone\.test\.ts, so it does not run; the build path is off \(build\.enabled\), and only its merges leave tests out: every run holds them$/);
  w('package.json', JSON.stringify({ scripts: { test: 'jest' }, jest: { collectCoverage: true, coverageThreshold: {} } }));
  assert.match(line({ merge_skip: ['e2e/**'] }).detail, /But in \(root\) targeted tests are off, so nothing is left out there$/);
  assert.deepEqual(line({ merge_skip: 'e2e/**' }).filter((x) => /merge_skip/.test(x)), ['invalid turbo config test.merge_skip: must be a list of path masks, for example ["e2e/**"]']);
});

test('tests a phase\'s merges left out and no full run ever held (a phase completed by hand) are told until one has', () => {
  const e = env();
  const git = (...a) => execFileSync('git', a, { cwd: e.root, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(e.root, f)), { recursive: true }); fs.writeFileSync(path.join(e.root, f), s); };
  const commit = (n) => { w('src/a.js', `${n}\n`); git('add', '-A'); git('commit', '-q', '-m', `c${n}`); return git('rev-parse', 'HEAD'); };
  w('package.json', JSON.stringify({ scripts: { test: 'node --test' } }));
  w('.gitignore', '.planning/turbo/run/\n');
  w('.planning/turbo/config.json', JSON.stringify({ test: { full: 'npm test' } }));
  git('init', '-q', '-b', 'main');
  const base = commit(1);
  const merged = commit(2);
  const exec = (cmd, args, opts) => (cmd === 'git' && args[0] !== '--version' ? execFileSync(cmd, args, opts) : execOk('2.1.291')(cmd, args, opts));
  const told = () => doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home }, exec, claudeBin: BIN }).warnings.filter((x) => /merge_skip/.test(x));
  const state = (leftOut) => w('.planning/turbo/run/build-p5.json', JSON.stringify({ v: 1, phase: '5', leftOut }));
  const green = (sha) => fs.writeFileSync(path.resolve(e.root, git('rev-parse', '--git-path', 'turbo-last-green')), JSON.stringify({ fullSha: sha, targetedSince: 0 }));
  state({ files: ['e2e/buy.test.js', 'e2e/tour.test.js'], at: merged });
  green(base);
  assert.deepEqual(told(), ["phase 5: 2 test file(s) its merges left out (test.merge_skip) have run in no full run since: e2e/buy.test.js, e2e/tour.test.js. The phase's own full run holds them; if its build does not go on, run TURBO_FULL=1 turbo-run test-changed"]);
  // a phase in a slot, its commits not here yet: its build goes on
  state({ files: ['e2e/buy.test.js'], at: 'a'.repeat(40) });
  assert.deepEqual(told(), []);
  // a full run by hand, on that code or later: held
  state({ files: ['e2e/buy.test.js'], at: merged });
  green(commit(3));
  assert.deepEqual(told(), []);
  state(undefined);
  green(base);
  assert.deepEqual(told(), []);
});

test('a warning per nested package with its own test script that test.full does not run; an invalid test.full is reported', () => {
  const e = env();
  const w = (f, s) => { fs.mkdirSync(path.dirname(path.join(e.root, f)), { recursive: true }); fs.writeFileSync(path.join(e.root, f), s); };
  const pkg = (test) => JSON.stringify({ scripts: { test } });
  w('package.json', pkg('node --test'));
  w('server/package.json', pkg('node --test'));
  w('app/package.json', pkg('vitest run'));
  w('tools/package.json', pkg('echo "Error: no test specified" && exit 1'));
  w('docs/site/package.json', JSON.stringify({ scripts: { build: 'site' } }));
  w('node_modules/dep/package.json', pkg('mocha'));
  w('untracked/package.json', pkg('node --test'));
  // review 7d: test data, not packages of the project
  w('test/fixtures/demo/package.json', pkg('node --test'));
  w('src/__fixtures__/sample/package.json', pkg('jest'));
  w('.planning/turbo/config.json', JSON.stringify({ test: { full: ['npm test', { dir: 'app', command: 'npm test' }] } }));
  const tracked = ['package.json', 'server/package.json', 'app/package.json', 'tools/package.json', 'docs/site/package.json', 'node_modules/dep/package.json', 'test/fixtures/demo/package.json', 'src/__fixtures__/sample/package.json'];
  const lsCwd = [];
  const exec = (cmd, args, opts) => {
    if (cmd === 'git' && args[0] === 'ls-files') { lsCwd.push(opts.cwd); return `${tracked.join('\0')}\0`; }
    return execOk('2.1.291')(cmd, args);
  };
  const run = () => doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home }, exec, claudeBin: BIN });
  const r = run();
  assert.equal(r.mode, 'full', 'a warning, not a failed check');
  assert.deepEqual(r.warnings, ['nested package server has its own test script that test.full does not run']);
  assert.deepEqual(lsCwd, [e.root]);
  w('.planning/turbo/config.json', JSON.stringify({ test: { full: 'npm test' } }));
  assert.deepEqual(run().warnings, ['app', 'server'].map((d) => `nested package ${d} has its own test script that test.full does not run`));
  w('.planning/turbo/config.json', JSON.stringify({ test: { full: ['npm test', { dir: 'missing', command: 'npm test' }] } }));
  const bad = run();
  assert.equal(bad.mode, 'full');
  assert.equal(bad.warnings.length, 1);
  assert.match(bad.warnings[0], /^invalid turbo config .*test\.full\[1\]\.dir "missing" is not a directory in the project$/);
});

test('context-window: a warning when GSD\'s effective context_window differs from turbo\'s, ok when they agree, nothing when GSD says nothing', () => {
  const e = env();
  const execWindow = (gsd) => (cmd, args) => (args.includes('config-get') ? gsd : execOk('2.1.291')(cmd, args));
  const check = (r) => r.checks.find((c) => c.name === 'context-window');
  let r = doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home }, exec: execWindow('200000\n'), claudeBin: BIN });
  assert.deepEqual([check(r).ok, check(r).warn], [true, true]);
  assert.match(check(r).detail, /^GSD's context_window is 200000, turbo's is 1000000/);
  assert.equal(r.mode, 'full', 'a warning, never a failure');
  fs.mkdirSync(path.join(e.root, '.planning', 'turbo'));
  fs.writeFileSync(path.join(e.root, '.planning', 'turbo', 'config.json'), JSON.stringify({ context_window: 200000 }));
  r = doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home }, exec: execWindow('200000'), claudeBin: BIN });
  assert.deepEqual(check(r), { name: 'context-window', ok: true, detail: '200000' });
  r = doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home }, exec: execWindow(''), claudeBin: BIN });
  assert.equal(check(r), undefined);
});

test('context-window: the lean split is ok with the lean line; equal values stay ok; anything else warns, with the lean hint while lean is on', () => {
  const e = env();
  const execWindow = (gsd) => (cmd, args) => (args.includes('config-get') ? gsd : execOk('2.1.291')(cmd, args));
  const check = (r) => r.checks.find((c) => c.name === 'context-window');
  const run = (gsd) => doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home }, exec: execWindow(gsd), claudeBin: BIN });
  assert.deepEqual(check(run('400000\n')), { name: 'context-window', ok: true, detail: 'lean: GSD 400000 for prompt sizing, turbo 1000000 for pauses' });
  const warned = check(run('200000'));
  assert.equal(warned.warn, true);
  assert.match(warned.detail, /^GSD's context_window is 200000, turbo's is 1000000/);
  assert.ok(warned.detail.endsWith('; lean mode gives GSD 400000: turbo-run lean apply'), warned.detail);
  assert.deepEqual(check(run('1000000')), { name: 'context-window', ok: true, detail: '1000000' });
  // lean off: GSD 400000 is a difference like any other, without the lean hint
  fs.mkdirSync(path.join(e.root, '.planning', 'turbo'));
  fs.writeFileSync(path.join(e.root, '.planning', 'turbo', 'config.json'), JSON.stringify({ lean: { enabled: false } }));
  const off = check(run('400000'));
  assert.equal(off.warn, true);
  assert.match(off.detail, /^GSD's context_window is 400000, turbo's is 1000000/);
  assert.ok(!off.detail.includes('lean'), off.detail);
  // lean on with lean.keep naming context_window: the project's own value stands, as with lean off
  fs.writeFileSync(path.join(e.root, '.planning', 'turbo', 'config.json'), JSON.stringify({ lean: { keep: ['context_window'] } }));
  assert.deepEqual(check(run('1000000')), { name: 'context-window', ok: true, detail: '1000000' });
  const kept = check(run('400000'));
  assert.equal(kept.warn, true);
  assert.ok(!kept.detail.includes('lean'), kept.detail);
});

test('gsd-effort: not checked without GSD agents; a warning naming the values when they differ from lean; ok when they match; the mode stays full', () => {
  const e = env();
  const check = (r) => r.checks.find((c) => c.name === 'gsd-effort');
  const home = tmpDir('effort-user');
  const run = () => doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home, HOME: home, USERPROFILE: home }, exec: execOk('2.1.291'), claudeBin: BIN });
  assert.deepEqual(check(run()), { name: 'gsd-effort', ok: true, detail: `GSD agents not found in ${path.join(e.home, 'agents')}: not checked` });
  const agents = (planner, analyzer, researcher) => {
    for (const [a, v] of [['gsd-planner', planner], ['gsd-assumptions-analyzer', analyzer], ['gsd-phase-researcher', researcher]]) fs.writeFileSync(path.join(e.home, 'agents', `${a}.md`), `---\nname: ${a}\neffort: ${v}\n---\n`);
  };
  agents('xhigh', 'xhigh', 'high');
  let r = run();
  assert.deepEqual(check(r), { name: 'gsd-effort', ok: true, warn: true, detail: "gsd-planner xhigh, gsd-assumptions-analyzer xhigh, gsd-phase-researcher high; lean wants high, high, medium: turbo-run lean apply (GSD's effort sync, every project on this machine)" });
  assert.equal(r.mode, 'full');
  agents('high', 'high', 'medium');
  assert.deepEqual(check(run()), { name: 'gsd-effort', ok: true, detail: 'gsd-planner high, gsd-assumptions-analyzer high, gsd-phase-researcher medium (lean)' });
  // #56: a level the user set for one of them is what lean wants there
  fs.mkdirSync(path.join(home, '.gsd'));
  fs.writeFileSync(path.join(home, '.gsd', 'defaults.json'), JSON.stringify({ effort: { agent_overrides: { 'gsd-planner': 'max' } } }));
  agents('max', 'high', 'medium');
  assert.deepEqual(check(run()), { name: 'gsd-effort', ok: true, detail: 'gsd-planner max, gsd-assumptions-analyzer high, gsd-phase-researcher medium (lean; your own: gsd-planner)' });
  // lean off: the values, never a warning
  agents('xhigh', 'xhigh', 'high');
  fs.mkdirSync(path.join(e.root, '.planning', 'turbo'));
  fs.writeFileSync(path.join(e.root, '.planning', 'turbo', 'config.json'), JSON.stringify({ lean: { enabled: false } }));
  assert.deepEqual(check(run()), { name: 'gsd-effort', ok: true, detail: 'gsd-planner xhigh, gsd-assumptions-analyzer xhigh, gsd-phase-researcher high' });
  // outside a project: the values only
  r = doctor({ root: null, env: { CLAUDE_CONFIG_DIR: e.home }, exec: execOk('2.1.291'), claudeBin: BIN });
  assert.deepEqual(check(r), { name: 'gsd-effort', ok: true, detail: 'gsd-planner xhigh, gsd-assumptions-analyzer xhigh, gsd-phase-researcher high' });
});

test('unsupported when claude too old', () => {
  const e = env();
  const r = doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home }, exec: execOk('2.1.100'), claudeBin: BIN });
  assert.equal(r.mode, 'unsupported');
  assert.ok(r.checks.some((c) => c.name === 'claude-version' && !c.ok));
});

test('safe mode when the GSD version is older than the tested range or of another major: the number decides, nothing is asked', () => {
  for (const version of ['1.15.9', '2.0.0']) {
    const e = env();
    fs.writeFileSync(path.join(e.core, 'VERSION'), version);
    const asked = [];
    const exec = (cmd, args) => { asked.push(args.join(' ')); return execOk('2.1.291')(cmd, args); };
    const r = doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home }, exec, claudeBin: BIN });
    assert.equal(r.mode, 'safe', version);
    assert.deepEqual(r.checks.find((c) => c.name === 'gsd-version'), { name: 'gsd-version', ok: false, detail: `${version} (tested >=1.16.0 <1.26.0)` });
    assert.ok(!asked.some((a) => a.includes('config-get workflow.no_such_key_turbo')), 'no read checks on a version that is not newer');
  }
});

// A GSD newer than the tested range: the read checks of what turbo uses decide (lib/contract.mjs).
test('a GSD newer than the tested range: full mode with a warning when the read checks pass, safe mode naming the check that fails', () => {
  const newer = () => {
    const e = env();
    fs.writeFileSync(path.join(e.core, 'VERSION'), '1.26.0');
    for (const f of GSD_FILES.agents) fs.writeFileSync(path.join(e.home, 'agents', f), 'x');
    for (const f of GSD_FILES.core) {
      fs.mkdirSync(path.dirname(path.join(e.core, ...f.split('/'))), { recursive: true });
      fs.writeFileSync(path.join(e.core, ...f.split('/')), 'x');
    }
    return e;
  };
  // gsd-tools of a 1.23 that still answers what turbo reads; absent: what a key that is not set prints with --default
  const exec = (absent) => (cmd, args) => {
    if (args.includes('workflow.no_such_key_turbo')) return absent;
    if (args.includes('workflow.security_enforcement')) return 'false\n';
    return execOk('2.1.291')(cmd, args);
  };
  const e = newer();
  const r = doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home }, exec: exec('__turbo_absent__\n'), claudeBin: BIN });
  assert.equal(r.mode, 'full', JSON.stringify(r.checks));
  assert.deepEqual(r.checks.find((c) => c.name === 'gsd-version'), {
    name: 'gsd-version', ok: true, warn: true,
    detail: '1.26.0 is newer than the tested range (>=1.16.0 <1.26.0): 5 read checks of what turbo uses passed; what turbo writes through GSD is not checked on this version; turbo-run update brings a release tested with it',
  });
  const b = newer();
  const bad = doctor({ root: b.root, env: { CLAUDE_CONFIG_DIR: b.home }, exec: exec('null\n'), claudeBin: BIN });
  assert.equal(bad.mode, 'safe');
  assert.deepEqual(bad.checks.find((c) => c.name === 'gsd-version'), {
    name: 'gsd-version', ok: false,
    detail: '1.26.0 (tested >=1.16.0 <1.26.0); on this version: config-get --default --raw: a key that is not set printed "null", not the default',
  });
  // a GSD file turbo's prompts name is gone in the newer version
  const g = newer();
  fs.rmSync(path.join(g.core, 'workflows', 'plan-phase.md'));
  const gone = doctor({ root: g.root, env: { CLAUDE_CONFIG_DIR: g.home }, exec: exec('__turbo_absent__\n'), claudeBin: BIN });
  assert.equal(gone.mode, 'safe');
  assert.match(gone.checks.find((c) => c.name === 'gsd-version').detail, /on this version: gsd files: missing: workflows\/plan-phase\.md$/);
});

test('unsupported without a .planning project', () => {
  const e = env();
  const r = doctor({ root: null, env: { CLAUDE_CONFIG_DIR: e.home }, exec: execOk('2.1.291'), claudeBin: BIN });
  assert.equal(r.mode, 'unsupported');
  // outside a project only the project check fails: the installed gsd-core and its version are still found
  const by = Object.fromEntries(r.checks.map((c) => [c.name, c]));
  assert.deepEqual([by.project.ok, by.project.detail], [false, 'no .planning directory found']);
  assert.deepEqual([by['gsd-core'].ok, by['gsd-core'].detail], [true, e.core]);
  assert.equal(by['gsd-version'].ok, true, by['gsd-version'].detail);
  assert.equal(by['gsd-init-manager'], undefined, 'nothing to init without a project');
  // no gsd-core installed: that one fails too
  fs.rmSync(e.core, { recursive: true });
  const none = doctor({ root: null, env: { CLAUDE_CONFIG_DIR: e.home }, exec: execOk('2.1.291'), claudeBin: BIN });
  assert.deepEqual(none.checks.filter((c) => c.name === 'gsd-core').map((c) => [c.ok, c.detail]), [[false, 'gsd-core not found']]);
});

test('claude runs as cmd + prefix args without a shell', () => {
  const e = env();
  const calls = [];
  const exec = (cmd, args, opts) => {
    calls.push({ cmd, args, shell: opts?.shell });
    return execOk('2.1.291')(cmd, args);
  };
  const bin = { cmd: '/opt/node', prefix: ['/opt/claude/cli.js'], shell: false };
  const r = doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home }, exec, claudeBin: bin });
  assert.equal(r.mode, 'full', JSON.stringify(r.checks));
  const claudeCalls = calls.filter((c) => c.cmd === '/opt/node');
  assert.deepEqual(claudeCalls.map((c) => c.args), [['/opt/claude/cli.js', '--version'], ['/opt/claude/cli.js', 'agents', '--json', '--all']]);
  assert.ok(claudeCalls.every((c) => c.shell === false));
});

test('failure details carry the spawn code, exit status and signal', () => {
  const e = env();
  const fail = (props) => Object.assign(new Error('Command failed'), props);
  const exec = (cmd, args) => {
    if (cmd === 'git') throw fail({ status: null, signal: 'SIGTERM', code: 'ETIMEDOUT' });
    if (args.includes('--version')) throw fail({ code: 'ENOENT' });
    if (args.includes('agents')) throw fail({ status: 3, stderr: 'not logged in\n' });
    return execOk('2.1.291')(cmd, args);
  };
  const r = doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home }, exec, claudeBin: BIN });
  const detail = (name) => r.checks.find((c) => c.name === name).detail;
  assert.equal(r.mode, 'unsupported');
  assert.match(detail('git'), /ETIMEDOUT/);
  assert.match(detail('git'), /signal SIGTERM/);
  assert.match(detail('claude-version'), /ENOENT/);
  assert.match(detail('claude-agents'), /exit status 3/);
  assert.match(detail('claude-agents'), /not logged in/);
});

test('unsupported claude shim fails claude-version with the shim message and never runs it', () => {
  const e = env();
  const calls = [];
  const exec = (cmd, args) => {
    calls.push(cmd);
    return execOk('2.1.291')(cmd, args);
  };
  const reason = 'claude is installed as an unrecognized .cmd shim; install the native Claude Code build';
  const bin = { cmd: 'C:/tools/claude.cmd', prefix: [], shell: false, unsupported: reason };
  const r = doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home }, exec, claudeBin: bin });
  assert.equal(r.mode, 'unsupported');
  const check = r.checks.find((c) => c.name === 'claude-version');
  assert.equal(check.ok, false);
  assert.equal(check.detail, reason);
  assert.ok(!calls.includes('C:/tools/claude.cmd'));
});

test('claude-agents fails when the agents output is not a JSON array', () => {
  const e = env();
  for (const out of ['{"agents":[]}', 'no sessions', 'null']) {
    const exec = (cmd, args) => (args.includes('agents') ? out : execOk('2.1.291')(cmd, args));
    const r = doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home }, exec, claudeBin: BIN });
    assert.equal(r.mode, 'unsupported', out);
    const check = r.checks.find((c) => c.name === 'claude-agents');
    assert.equal(check.ok, false, out);
    assert.match(check.detail, /^claude agents --json --all: claude agents output is not a JSON array/, out);
  }
});

// The same parser as the supervisor: a format change it cannot read makes `start` refuse,
// instead of every tick failing after start.
test('claude-agents validates entries like the supervisor: renamed fields fail, interactive sessions pass', () => {
  const e = env();
  const run = (entries) => {
    const exec = (cmd, args) => (args.includes('agents') ? JSON.stringify(entries) : execOk('2.1.291')(cmd, args));
    const r = doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home }, exec, claudeBin: BIN });
    return { mode: r.mode, check: r.checks.find((c) => c.name === 'claude-agents') };
  };
  const live = [
    { kind: 'background', id: 'b1a2c3d4', name: 'turbo-app-1a2b3c-p1', cwd: '/w/app', startedAt: 1, sessionId: 's-1', state: 'done' },
    { kind: 'interactive', pid: 4101, name: 'chat', cwd: '/w/app', startedAt: 2, sessionId: 's-2', status: 'busy' },
  ];
  assert.deepEqual(run(live), { mode: 'full', check: { name: 'claude-agents', ok: true, detail: '' } });
  const secret = 'SECRET-SESSION-TITLE';
  for (const entries of [[{ kind: 'background', id: 'b1', name: secret, phase: 'working' }], [{ kind: 'bg', pid: 1, name: secret, status: 'busy' }]]) {
    const { mode, check } = run(entries);
    assert.equal(mode, 'unsupported');
    assert.equal(check.ok, false);
    assert.match(check.detail, /^claude agents --json --all: claude agents entry 0 has no string (id|state or status)$/);
    assert.ok(!check.detail.includes(secret));
  }
});

test('unsupported when gsd-tools init manager fails', () => {
  const e = env();
  const exec = (cmd, args) => {
    if (args.includes('manager')) throw Object.assign(new Error('Command failed'), { status: 1, stderr: 'init broke' });
    return execOk('2.1.291')(cmd, args);
  };
  const r = doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home }, exec, claudeBin: BIN });
  assert.equal(r.mode, 'unsupported');
  assert.equal(r.checks.find((c) => c.name === 'gsd-init-manager').ok, false);
});

test('supportsMods reads the version out of claude --version: 2.1.290 and newer load mods', () => {
  for (const [text, ok] of [['2.1.290 (Claude Code)', true], ['2.1.296', true], ['2.2.0', true], ['3.0.0 (Claude Code)', true], ['2.1.289 (Claude Code)', false], ['', false], [null, false], ['garbage', false]]) assert.equal(supportsMods(text), ok, String(text));
});

test('turbo-view-mod: the installed mod passes, a missing one says how to install it, an older Claude Code points to status --watch; never part of the mode', () => {
  const e = env();
  const check = (version) => {
    const r = doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home }, exec: execOk(version), claudeBin: BIN });
    assert.equal(r.mode, 'full', JSON.stringify(r.checks));
    const c = r.checks.find((x) => x.name === 'turbo-view-mod');
    return [c.ok, c.detail];
  };
  const hooks = path.join(e.home, 'skills', 'turbo-view', 'hooks', 'hooks.json');
  assert.deepEqual(check('2.1.291'), [false, `${hooks} missing: no /turbo-view and no turbo pane (while no run is on: git pull and node install.mjs in the gsd-turbo clone, then open a new Claude Code session)`]);
  fs.mkdirSync(path.dirname(hooks), { recursive: true });
  fs.writeFileSync(hooks, '{ "modules": ["./register.mjs"] }');
  assert.deepEqual(check('2.1.291'), [true, '']);
  assert.deepEqual(check('2.1.250'), [true, 'Claude Code 2.1.250 (Claude Code) has no mods (need >=2.1.290): turbo-run status --watch shows the run']);
});

test('git below 2.31 fails the push check while push.mode is on, and is a warning while it is off (S2)', () => {
  const run = (git, mode) => {
    const e = env();
    if (mode) {
      fs.mkdirSync(path.join(e.root, '.planning', 'turbo'), { recursive: true });
      fs.writeFileSync(path.join(e.root, '.planning', 'turbo', 'config.json'), JSON.stringify({ push: { mode } }));
    }
    const exec = (cmd, args) => (cmd === 'git' && args[0] === '--version' ? `git version ${git}` : execOk('2.1.291')(cmd, args));
    return doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home }, exec, claudeBin: BIN });
  };
  const on = run('2.30.2', 'after-wave');
  assert.deepEqual(on.checks.find((c) => c.name === 'git-push-scan'), { name: 'git-push-scan', ok: false, detail: 'git 2.30.2; push.mode after-wave needs git 2.31 or newer (the push scan uses --diff-merges)' });
  assert.equal(on.mode, 'full', 'the push check does not change the mode');
  const off = run('2.30.2', null);
  assert.equal(off.checks.some((c) => c.name === 'git-push-scan'), false);
  assert.deepEqual(off.warnings, ['git 2.30.2 is older than 2.31: push.mode other than off would not work (the push scan uses --diff-merges)']);
  assert.deepEqual(run('2.31.0.windows.1', 'after-phase').checks.find((c) => c.name === 'git-push-scan'), { name: 'git-push-scan', ok: true, detail: 'git 2.31.0' });
  assert.deepEqual(run('2.45.0', null).warnings, []);
});

test('answer.telegram on while Telegram answers cannot work is a warning naming why, never the values (S1b)', () => {
  const e = env();
  fs.mkdirSync(path.join(e.root, '.planning', 'turbo'), { recursive: true });
  fs.writeFileSync(path.join(e.root, '.planning', 'turbo', 'config.json'), JSON.stringify({ notify: { telegram: true }, answer: { telegram: true } }));
  const run = (more) => doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home, ...more }, exec: execOk('2.1.291'), claudeBin: BIN });
  const none = run({});
  assert.deepEqual(none.warnings, ['answer.telegram is on, but Telegram answers are off: TURBO_TELEGRAM_TOKEN is not set']);
  assert.equal(none.mode, 'full', 'a warning only');
  // a bot token's shape, built at run time; the chat ids are made up
  const token = `${'123456789'}:${'A'.repeat(35)}`;
  const group = run({ TURBO_TELEGRAM_TOKEN: token, TURBO_TELEGRAM_CHAT: '@owner' });
  assert.deepEqual(group.warnings, ['answer.telegram is on, but Telegram answers are off: TURBO_TELEGRAM_CHAT is not the id of a private chat (a positive number without a leading zero; a group or an @name cannot answer)']);
  assert.ok(!JSON.stringify(group).includes(token) && !JSON.stringify(group).includes('@owner'));
  assert.deepEqual(run({ TURBO_TELEGRAM_TOKEN: token, TURBO_TELEGRAM_CHAT: '4242' }).warnings, []);
});

test('doctor: lane slots, their trust and dependencies, and GSD\'s branching strategy (Stage 4); none of them changes the mode', () => {
  const e = env();
  const check = (r, name) => r.checks.find((c) => c.name === name);
  // a project without slots: a passing check that says so; GSD's value unreadable: a warning
  const plain = doctor({ root: e.root, env: { CLAUDE_CONFIG_DIR: e.home }, exec: execOk('2.1.291'), claudeBin: BIN });
  assert.equal(plain.mode, 'full');
  assert.deepEqual([check(plain, 'lane-slots').ok, check(plain, 'lane-slots').warn], [true, true]);
  assert.match(check(plain, 'lane-slots').detail, /^no slots yet in .*: turbo-run lanes setup \(start creates them\)$/);
  assert.deepEqual([check(plain, 'git-branching').ok, check(plain, 'git-branching').warn], [true, true]);

  const p = mainProject({ files: { 'package.json': '{"name":"app","private":true}\n', 'package-lock.json': '{"lockfileVersion":3}\n' } });
  const t = slotFixture(p.root);
  fs.writeFileSync(path.join(p.root, '.planning', 'turbo', 'config.json'), JSON.stringify({ max_lanes: 2, lanes: { dir: t.dir } }));
  agree(p.root, { home: e.home });
  agree(p.root);
  setupSlots(p.root, t.config, t.deps);
  const branching = (v) => (cmd, args) => (args.includes('git.branching_strategy') ? `${v}\n` : execOk('2.1.291')(cmd, args));
  const run = (v = 'none') => doctor({ root: p.root, env: { CLAUDE_CONFIG_DIR: e.home }, exec: branching(v), claudeBin: BIN, claudeJson: t.claudeJson, slotDeps: t.deps });
  let r = run();
  assert.equal(r.mode, 'full', JSON.stringify(r.checks));
  assert.deepEqual([check(r, 'git-branching').ok, check(r, 'git-branching').detail], [true, 'none']);
  assert.deepEqual([check(r, 'lane-slots').ok, check(r, 'lane-slots').detail], [true, `2 slot(s) in ${t.dir}`]);
  assert.deepEqual([check(r, 'lane-trust').ok, check(r, 'lane-trust').detail], [true, '2 slot(s) trusted']);
  assert.deepEqual([check(r, 'lane-deps').ok, check(r, 'lane-deps').warn, check(r, 'lane-deps').detail], [true, true, 'installs at the next job: lane-1 ., lane-2 .']);
  // lanes.copy names a file that is not there: a warning with its name, never part of the mode
  assert.equal(check(r, 'lane-copy'), undefined, 'the default masks find nothing here, and that is no news');
  const config = (lanes) => fs.writeFileSync(path.join(p.root, '.planning', 'turbo', 'config.json'), JSON.stringify({ max_lanes: 2, lanes: { dir: t.dir, ...lanes } }));
  p.write('.env', 'A=1\n');
  config({ copy: ['.env', 'private/terms.txt', 'private/*.key'] });
  r = run();
  assert.deepEqual([check(r, 'lane-copy').ok, check(r, 'lane-copy').warn, check(r, 'lane-copy').detail, r.mode], [true, true, 'lanes.copy names 1 file that is not in this checkout, so no lane gets it: private/terms.txt (a whole folder is named with /**)', 'full']);
  config({});
  r = run('phase');
  assert.equal(check(r, 'git-branching').ok, false);
  assert.match(check(r, 'git-branching').detail, /^git\.branching_strategy is phase: .*gsd-tools config-set git\.branching_strategy none$/);
  assert.equal(r.mode, 'full');
  const s1 = slotPath(p.root, t.config, 1);
  untrustSlot(s1, { file: t.claudeJson });
  fs.appendFileSync(path.join(s1, 'README.md'), 'x\n');
  r = run();
  assert.deepEqual([check(r, 'lane-slots').ok, check(r, 'lane-slots').detail], [false, 'lane-1 dirty (1 changed path)']);
  assert.deepEqual([check(r, 'lane-trust').ok, check(r, 'lane-trust').detail], [false, trustLine(s1)]);
  assert.equal(r.mode, 'full');
  fs.writeFileSync(path.join(p.root, '.planning', 'turbo', 'config.json'), JSON.stringify({ lanes: { mode: 'checkout' } }));
  r = run('phase');
  assert.deepEqual([check(r, 'lane-slots').ok, check(r, 'lane-slots').detail], [true, 'lanes.mode checkout: one lane in this checkout, no slots']);
  assert.deepEqual([check(r, 'git-branching'), check(r, 'lane-trust'), check(r, 'lane-deps')], [undefined, undefined, undefined]);
});
