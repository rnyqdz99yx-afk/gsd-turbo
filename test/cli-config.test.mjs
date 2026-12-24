import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { agree } from './helpers/agree.mjs';
import { tmpDir, tmpGitRepo } from './helpers/tmp.mjs';
import { DEFAULTS, deepMerge, initConfig } from '../lib/config.mjs';
import { projectChecks, remoteRepo, runConfigCommand } from '../lib/cli-config.mjs';
import { createGit } from '../lib/push.mjs';
import { WAYS } from '../lib/workflow-config.mjs';

// turbo-run config (v0.12.0). The spawned commands get an empty PATH: neither git nor gh of this machine is ever asked;
// what a ready repository prints is checked in this process, with a fake git and gh.
const CLI = path.resolve('bin/turbo-run.mjs');
const PATH_KEY = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
function project(content) {
  const root = tmpDir('config');
  fs.mkdirSync(path.join(root, '.planning'));
  const file = path.join(root, '.planning', 'turbo', 'config.json');
  if (content !== null) initConfig(root);
  if (typeof content === 'string') fs.writeFileSync(file, content);
  else if (content) fs.writeFileSync(file, JSON.stringify(content));
  const home = tmpDir('config-home');
  if (content !== null) for (const h of [home, undefined]) agree(root, { home: h }); // set up here; the commands' home, and this process's
  const env = { ...process.env, [PATH_KEY]: tmpDir('no-path'), CLAUDE_CONFIG_DIR: home, TURBO_LANE: '', TURBO_BUILD_LANE: '', TURBO_TELEGRAM_TOKEN: '', TURBO_TELEGRAM_CHAT: '' };
  const run = (args, extra = {}) => {
    const r = spawnSync(process.execPath, [CLI, 'config', ...args], { cwd: root, env: { ...env, ...extra }, encoding: 'utf8', windowsHide: true, timeout: 60000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { root, file, env, run, text: () => fs.readFileSync(file, 'utf8'), json: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}

// Far above any real pid limit
const DEAD_PID = 2147483644;
function writeSup(p, record) {
  const dir = path.join(p.root, '.planning', 'turbo', 'run');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'supervisor.json'), JSON.stringify(record));
}

test('init of a new project writes the defaults and, on top, the way full with GitHub off and no leave to deploy; the defaults themselves know no way', () => {
  const p = project(null);
  const r = spawnSync(process.execPath, [CLI, 'init'], { cwd: p.root, env: { ...p.env, HOME: p.env.CLAUDE_CONFIG_DIR, USERPROFILE: p.env.CLAUDE_CONFIG_DIR }, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  const { way, way_toggles: toggles, ...rest } = p.json();
  assert.deepEqual([way, toggles], ['full', { github: false, build: true, prep: true, decide: false }]);
  assert.deepEqual(rest, deepMerge(structuredClone(DEFAULTS), { lead: true, owner: { auto_answer_minutes: 10 }, prep: { lookahead: 3 } }));
  assert.deepEqual([rest.push.mode, 'way_deploy' in p.json(), DEFAULTS.lead], ['off', false, false]);
  assert.deepEqual(['way', 'way_toggles'].filter((k) => k in DEFAULTS), []);
});

test('config show: a project just set up is standard and not chosen; an own set-up; settings changed since; --json has the topics', () => {
  const p = project();
  const r = p.run(['show']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^way of working: standard\nchosen: not yet \(\/turbo-config\)\nwho decides: /);
  assert.match(r.out, /\nTelegram messages: off \(how to set them up: turbo's reference, section Telegram\)\n$/);
  const own = project({ max_lanes: 2, way: 'careful', push: { mode: 'after-wave' } });
  assert.match(own.run(['show']).out, /^way of working: your own settings \(.*\)\nchosen: careful \(the settings were changed since\)\n/);
  const j = JSON.parse(own.run(['show', '--json']).out);
  assert.deepEqual([j.configured, j.way, j.chosen, j.changedSince, j.toggles.github, j.busy, j.telegram.state, j.topics.length], [true, 'custom', 'careful', true, null, null, 'off', 9]);
  assert.deepEqual(j.topics.find((t) => t.id === 'push').settings, { 'push.mode': 'after-wave', 'push.remote': 'origin', 'push.ci': 'github' });
  // #56: the model and the level of every role in one line, in the project's language; the levels an old set-up wrote
  assert.match(r.out, /\nhow hard turbo's sessions think: .*: xhigh; .*: high\. Turbo's settings decide this; your own \/effort does not reach these sessions\n {2}slicer opus xhigh · builder opus high · fixer opus xhigh · researcher opus high · reviewer opus xhigh · verifier opus xhigh · lanes your default model high\n/);
  const old = project({ lang: 'ru', lane_model: 'sonnet', build: { effort: { slicer: 'high', builder: 'high', fixer: 'high', researcher: 'medium', reviewer: 'high', verifier: 'medium' } } });
  assert.match(old.run(['show']).out, /\nнасколько глубоко думают сессии turbo: .*ваш собственный \/effort на эти сессии не действует\n {2}slicer opus high · .* · verifier opus medium · lanes sonnet high\n {2}эти уровни записаны в \.planning\/turbo\/config\.json при настройке проекта; с v0\.13\.2 свои уровни у turbo выше \(slicer xhigh, /);
  assert.deepEqual([JSON.parse(old.run(['show', '--json']).out).oldEffort, j.oldEffort], [true, false]);
  // one level of the owner's own among them: a choice, nothing to say
  assert.ok(!project({ build: { effort: { slicer: 'max', builder: 'high', fixer: 'high', researcher: 'medium', reviewer: 'high', verifier: 'medium' } } }).run(['show']).out.includes('were written into'));
  // a toggle switched by hand after the choice is a change too
  const flipped = project({ way: 'standard', way_toggles: WAYS.standard.toggles, prep: { lookahead: 3 } });
  assert.match(flipped.run(['show']).out, /^way of working: standard, with prep on\nchosen: standard \(the settings were changed since\)\n/);
  assert.match(project({ way: 'custom' }).run(['show']).out, /^way of working: standard\nchosen: to keep the settings of this project as they are\n/);
  // a value that is no known way is no choice and is never printed
  for (const way of [{ a: 1 }, 'something-odd', 7]) {
    const { out } = project({ way }).run(['show']);
    assert.match(out, /\nchosen: not yet/);
    assert.doesNotMatch(out, /\[object|something-odd/);
  }
  // init says the same: npm test is no full run of a project without a package.json
  const tests = (q) => JSON.parse(q.run(['show', '--json']).out).topics.find((t) => t.id === 'tests').text;
  assert.match(tests(p), /^no full test command is known here \(no package\.json\)/);
  fs.writeFileSync(path.join(p.root, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  assert.match(tests(p), /^the full test command is npm test;/);
  assert.match(tests(project({ test: { full: ['npm test', { dir: 'gone', command: 'pytest' }] } })), /^the full test command is \["npm test"/);
  const none = project(null);
  assert.match(none.run(['show']).out, /^no \.planning\/turbo\/config\.json yet/);
  assert.ok(!fs.existsSync(none.file), 'show writes nothing');
});

test('config ways lists the ways and the toggles with what decide means, outside a project too', () => {
  const p = project();
  const r = p.run(['ways']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^full: .*\n {2}toggles: github on, build on, prep on, decide off\n {2}lead: false → true\n/);
  assert.match(r.out, /\norchestrator: .*\n {2}toggles: github on, build on, prep on, decide off\n {2}owner\.auto_answer_minutes: 60 → 10\n/);
  assert.match(r.out, /\nstandard: .*\n.*\n {2}the same as the defaults\n/);
  assert.match(r.out, /\n {2}decide: .*\n(?: {4}- .*\n){3}/);
  const j = JSON.parse(p.run(['ways', '--json']).out);
  assert.deepEqual([j.ways.map((w) => w.name), j.toggles.map((t) => t.name), j.toggles.at(-1).means.length], [['full', 'orchestrator', 'standard', 'careful'], ['github', 'build', 'prep', 'decide'], 3]);
  const lines = [];
  assert.equal(runConfigCommand(['ways'], { root: null, out: (l) => lines.push(l) }), 0);
  assert.ok(lines.length > 5);
});

test('config apply with neither flag prints the list, writes nothing and exits 1; --dry-run the same with exit 0', () => {
  const p = project();
  const before = p.text();
  const bare = p.run(['apply', 'orchestrator']);
  assert.equal(bare.code, 1);
  assert.equal(bare.err, 'nothing was written: add --yes to write this, or --dry-run to only look\n');
  const dry = p.run(['apply', 'orchestrator', '--dry-run']);
  assert.equal(dry.code, 0, dry.err);
  assert.equal(dry.out, `${bare.out}dry run: nothing was written\n`);
  for (const re of [/push\.mode: "off" → "after-phase"/, /missing +git: git cannot be run: turbo cannot run phases from here/, /missing +gh: /, /missing +checks on GitHub: /, /decide stays off/, /everyone can read it/, /CI minutes/, /the full test run at the end of each phase stays on this machine/]) assert.match(dry.out, re);
  assert.doesNotMatch(dry.out, /autonomy/);
  const j = JSON.parse(p.run(['apply', 'careful', '--dry-run', '--json']).out);
  // a way that sends nothing is told only what keeps turbo from running here: no git on this PATH
  assert.deepEqual([j.applied, j.busy, j.changes.map((c) => c.key), j.checks.map((c) => [c.name, c.noStart]), j.telegram.state, j.git], [false, null, ['owner.auto_answer_minutes', 'max_lanes', 'build.enabled'], [['git', true]], 'off', null]);
  assert.equal(p.text(), before);
});

test('config apply: decide on request says its consequences and writes autonomy; a project that has it keeps it', () => {
  const p = project();
  const dry = p.run(['apply', 'standard', '--with', 'decide', '--dry-run']).out;
  assert.match(dry, /\n {2}autonomy: "standard" → "max"\n/);
  assert.equal(dry.match(/decide is on: /g).length, 3);
  assert.equal(p.run(['apply', 'standard', '--with', 'decide', '--yes']).code, 0);
  assert.equal(p.json().autonomy, 'max');
  const kept = p.run(['apply', 'careful', '--yes']);
  assert.match(kept.out, /decide stays on, as this project has it/);
  assert.deepEqual([p.json().autonomy, p.json().way_toggles.decide], ['max', true]);
  p.run(['apply', 'careful', '--without', 'decide', '--yes']);
  assert.equal(p.json().autonomy, 'standard');
});

test('config apply --yes writes exactly the listed keys and the choice; every other key keeps its value, its place and, when it was unwritten, stays so', () => {
  const own = { lang: 'ru', max_lanes: 5, test: { full: ['npm test', { dir: 'api', command: 'pytest' }] }, deploy: { command: 'ship' }, uat: { boot: 'npm start' }, lanes: { env: { DB: 'app_{slot}' }, gates: ['stage'] }, notify: { telegram: true }, answer: { telegram: true }, push: { remote: 'fork', allow_names: ['**/*.sql.log'] }, own_key: { a: [null, 1.5] } };
  // as Windows PowerShell writes it: a byte order mark and CRLF
  const p = project(`\uFEFF${JSON.stringify(own, null, 2).replace(/\n/g, '\r\n')}`);
  const r = p.run(['apply', 'orchestrator', '--without', 'prep', '--yes']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\nwritten: .*config\.json\n/);
  assert.match(r.out, /\nTelegram messages: switched on, but TURBO_TELEGRAM_TOKEN and TURBO_TELEGRAM_CHAT are not set/);
  const expected = { ...own, push: { ...own.push, mode: 'after-phase' }, owner: { auto_answer_minutes: 10 }, way: 'orchestrator', way_toggles: { github: true, build: true, prep: false, decide: false } };
  assert.equal(p.text(), `\uFEFF${JSON.stringify(expected, null, 2).replace(/\n/g, '\r\n')}`, 'the same keys in the same order, in the form the file had');
  const after = p.text();
  const again = p.run(['apply', 'orchestrator', '--without', 'prep', '--yes']);
  assert.equal(again.code, 0);
  assert.match(again.out, /nothing to change/);
  assert.doesNotMatch(again.out, /uncommitted/);
  assert.equal(p.text(), after);
  assert.match(p.run(['show']).out, /^way of working: orchestrator, with prep off\nchosen: orchestrator\n/);
});

test('the file keeps its form: indentation, line ends and the last one; one without any gets turbo\'s own', () => {
  const own = { max_lanes: 2, push: { remote: 'fork' } };
  const written = { ...own, way: 'custom' };
  for (const [name, form] of [
    ['tabs', (o) => `${JSON.stringify(o, null, '\t')}\n`],
    ['four spaces and CRLF', (o) => `${JSON.stringify(o, null, 4)}\n`.replace(/\n/g, '\r\n')],
    ['no last line end', (o) => JSON.stringify(o, null, 2)],
  ]) {
    const p = project(form(own));
    assert.equal(inProcess(p.root, ['keep', '--yes'], { git: fakeGit() }).code, 0);
    assert.equal(p.text(), form(written), name);
  }
  const line = project(own);
  assert.equal(inProcess(line.root, ['keep', '--yes'], { git: fakeGit() }).code, 0);
  assert.equal(line.text(), `${JSON.stringify(written, null, 2)}\n`);
});

test('a config that is a link stays one: the file it names is written', (t) => {
  const p = project();
  const real = path.join(tmpDir('dotfiles'), 'turbo.json');
  fs.renameSync(p.file, real);
  try {
    fs.symlinkSync(real, p.file, 'file');
  } catch (e) {
    return t.skip(`this machine makes no file link (${e.code})`);
  }
  assert.equal(inProcess(p.root, ['apply', 'careful', '--yes'], { git: fakeGit() }).code, 0);
  assert.ok(fs.lstatSync(p.file).isSymbolicLink());
  assert.equal(JSON.parse(fs.readFileSync(real, 'utf8')).way, 'careful');
  assert.deepEqual(fs.readdirSync(path.dirname(real)), ['turbo.json'], 'no temp file left there');
});

test('config keep records the choice alone, with the same refusals as apply', () => {
  const own = { max_lanes: 2, own_key: 1 };
  const p = project(own);
  const before = p.text();
  assert.equal(p.run(['keep']).code, 1);
  assert.equal(p.run(['keep', '--dry-run']).code, 0);
  assert.equal(p.text(), before);
  assert.equal(p.run(['keep', '--yes']).code, 0);
  assert.deepEqual(p.json(), { ...own, way: 'custom' });
  assert.match(p.run(['keep', '--yes']).out, /nothing to change/);
  assert.equal(p.run(['keep', '--with', 'prep', '--yes']).code, 2);
  assert.equal(p.run(['keep', '--yes'], { TURBO_LANE: '1' }).err, "refused: config keep is the owner's: a lane never runs it\n");
  assert.equal(project(null).run(['keep', '--yes']).code, 1);
  assert.equal(project('{').run(['keep', '--yes']).code, 1);
});

test('a null section is taken as the defaults, by show and by apply', () => {
  const p = project({ prep: null, owner: null });
  assert.match(p.run(['show']).out, /^way of working: standard\n/);
  assert.equal(p.run(['apply', 'orchestrator', '--without', 'github', '--yes']).code, 0);
  assert.deepEqual([p.json().prep, p.json().owner], [{ lookahead: 3 }, { auto_answer_minutes: 10 }]);
});

test('an unknown way or toggle, a wrong flag, both flags: exit 2 with the usage; no config: exit 1; nothing written', () => {
  const p = project();
  const before = p.text();
  for (const [args, re] of [
    [['apply', 'fast', '--yes'], /^unknown way of working "fast"/], [['apply', 'careful', '--with', 'ci', '--yes'], /^unknown toggle "ci"/], [['apply', 'careful', '--with', '--yes'], /^--with needs a toggle/],
    [['apply', 'careful', '--with', 'prep', '--without', 'prep', '--yes'], /^prep is named by/], [['apply', '--yes'], /^config apply needs a way/], [['apply', 'careful', '--force'], /^config apply does not take --force/],
    [['apply', 'careful', 'standard', '--yes'], /^config apply does not take standard/], [['apply', 'careful', '--yes', '--dry-run'], /^give --dry-run or --yes/], [['show', '--yes'], /^config show does not take --yes/], [['set'], /^unknown config command "set"/], [[], /^usage: /],
  ]) {
    const r = p.run(args);
    assert.equal(r.code, 2, `${args.join(' ')}: ${r.out}${r.err}`);
    assert.match(r.err, re);
    assert.match(r.err, /usage: turbo-run config show/);
    assert.equal(r.out, '');
  }
  assert.equal(p.text(), before);
  const none = project(null);
  const r = none.run(['apply', 'careful', '--yes']);
  assert.deepEqual([r.code, r.err], [1, 'no .planning/turbo/config.json yet: run turbo-run init first; nothing was written\n']);
  assert.ok(!fs.existsSync(none.file));
});

test('a broken config file, or one turbo would refuse at its start, is one plain line, exit 1, and stays as it is', () => {
  for (const content of ['{ "max_lanes": 3,', '[]', '{ "push": "off" }', '{ "lanes": { "gates": "x" } }']) {
    const p = project(content);
    for (const args of [['show'], ['apply', 'orchestrator', '--yes']]) {
      const r = p.run(args);
      assert.equal(r.code, 1, `${content} ${args[0]}: ${r.out}`);
      assert.match(r.err, /^invalid turbo config .*\n$/);
      assert.equal(p.text(), content);
    }
  }
});

test('config apply refuses while the supervisor or a build of the project runs (exit 3), and in a lane; --dry-run still looks', () => {
  const now = new Date().toISOString();
  const sup = (p) => writeSup(p, { pid: process.pid, updatedAt: now });
  const build = (p) => {
    const dir = path.join(p.root, '.planning', 'turbo', 'locks');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'build-run-p5.json'), JSON.stringify({ pid: process.pid, token: 'x', startedAt: now, beat: now }));
  };
  for (const [start, re] of [[sup, /refused: the supervisor of this project is running; .*stop it at a pause .*a phase being built finishes its running parts first.* then start it again the way it was started .*\/turbo-plan-milestone.*; nothing was written/], [build, /refused: the build of phase 5 is running/]]) {
    const p = project();
    start(p);
    const before = p.text();
    const r = p.run(['apply', 'careful', '--yes']);
    assert.equal(r.code, 3, r.err);
    assert.match(r.err, re);
    const j = p.run(['apply', 'careful', '--yes', '--json']);
    assert.deepEqual([j.code, JSON.parse(j.out).applied], [3, false]);
    const dry = p.run(['apply', 'careful', '--dry-run']);
    assert.equal(dry.code, 0);
    assert.match(dry.out, /--yes refuses until it is stopped/);
    assert.equal(p.run(['keep', '--yes']).code, 3);
    assert.match(p.run(['show']).out, /\nnow: the (?:supervisor|build) .* is running\n$/);
    assert.equal(p.text(), before);
  }
  // the settings and the choice are already so: nothing to write, so nothing to stop turbo for
  const same = project();
  assert.equal(same.run(['apply', 'careful', '--yes']).code, 0);
  sup(same);
  const r = same.run(['apply', 'careful', '--yes']);
  assert.deepEqual([r.code, r.err], [0, '']);
  assert.match(r.out, /nothing to change/);
  assert.doesNotMatch(same.run(['apply', 'careful', '--dry-run']).out, /refuses/);
  // a record left by a supervisor that is gone: a dead pid, or a live one (reused) with an old heartbeat
  for (const record of [{ pid: DEAD_PID, updatedAt: now }, { pid: process.pid, updatedAt: new Date(Date.now() - 3 * 3600 * 1000).toISOString() }]) {
    const stale = project();
    writeSup(stale, record);
    assert.equal(stale.run(['apply', 'careful', '--yes']).code, 0, JSON.stringify(record));
  }
  const p = project();
  const before = p.text();
  const lane = p.run(['apply', 'careful', '--yes'], { TURBO_LANE: '1' });
  assert.deepEqual([lane.code, lane.err], [1, "refused: config apply is the owner's: a lane never runs it\n"]);
  assert.equal(p.text(), before);
});

// What must never be shown, in everything git and gh print.
const LEAK = 'sample-not-a-real-value';
const fail = (status, text = LEAK, extra = {}) => { throw Object.assign(new Error(text), { status, ...extra }); };
// A state the tool gives no answer about: a time limit, or a failure that is no clear «no».
const SILENT = Symbol('silent');
const TIP = 'a'.repeat(40);
// heads: the branches the remote has, all of them printed as git prints them, whatever was asked for. tip: whether this
// folder has the last commit of the branch there: 'held', 'lacks' (it does not know it) or 'apart' (known, not in HEAD).
const fakeGit = (state = {}) => (given) => {
  const s = { version: 'git version 2.31.0', url: `https://user:${LEAK}@github.com/acme/app.git`, from: state.url, repo: true, top: '', branch: 'main', heads: ['main'], tip: 'held', mirror: null, tracked: true, ...state };
  const args = given[0] === '-c' ? given.slice(2) : given;
  const say = (v, text) => (v === SILENT ? fail(null) : text);
  const [cmd, sub] = args;
  if (cmd === '--version') return s.version === null ? fail(null, 'ENOENT') : say(s.version, `${String(s.version)}\n`);
  if (cmd === 'rev-parse') return s.repo === false ? fail(128, 'fatal: not a git repository (or any of the parent directories): .git') : say(s.repo, `${s.top}\n`);
  if (cmd === 'symbolic-ref') return s.branch === null ? fail(1, '') : say(s.branch, `refs/heads/${String(s.branch)}\n`);
  if (cmd === 'ls-remote') return s.heads === 'login' ? fail(128, `fatal: could not read Username for 'https://${LEAK}@github.com': terminal prompts disabled`) : say(s.heads, s.heads === SILENT ? '' : s.heads.map((h) => `${TIP}\trefs/heads/${h}\n`).join(''));
  if (cmd === 'cat-file') return assert.deepEqual(args, ['cat-file', '-e', TIP]) ?? (s.tip === 'lacks' ? fail(1) : say(s.tip, ''));
  if (cmd === 'merge-base') return assert.deepEqual(args, ['merge-base', '--is-ancestor', TIP, 'HEAD']) ?? (s.tip === 'apart' ? fail(1) : '');
  if (cmd === 'config') return s.mirror === null ? fail(1, '') : say(s.mirror, `${String(s.mirror)}\n`);
  if (cmd === 'ls-files') return s.tracked === true ? 'x\n' : s.tracked === SILENT ? fail(128) : fail(1);
  if (cmd === 'check-ignore') return s.tracked === 'ignored' ? '' : fail(1);
  assert.deepEqual([cmd, sub, args.at(-1)], ['remote', 'get-url', 'origin']);
  const url = args.includes('--push') ? s.url : s.from ?? s.url;
  return url === null ? fail(2) : say(url, `${String(url)}\n`);
};
const fakeGh = ({ installed = true, hosts = ['github.com'], calls = [] } = {}) => (args) => {
  calls.push(args.join(' '));
  if (installed === SILENT) fail(null);
  if (!installed) fail(null, LEAK, { unavailable: true });
  if (args[0] === 'auth' && hosts === SILENT) fail(1, `X Failed to log in: the token in ${LEAK} is invalid`);
  if (args[0] === 'auth' && !hosts.includes(args[3])) fail(1, `You are not logged into any accounts on ${args[3]}. To log in, run: gh auth login`, { unavailable: true });
  return `Token: ${LEAK}`;
};

test('remoteRepo reads only an address it can split safely; a password with an @ or a / never leaves a part of itself', () => {
  assert.deepEqual(remoteRepo('git@github.com:acme/app.git'), { repo: 'acme/app', host: 'github.com' });
  assert.deepEqual(remoteRepo(`https://user:${LEAK}@github.com/acme/app.git`), { repo: 'acme/app', host: 'github.com' });
  assert.deepEqual(remoteRepo('ssh://git@git.example.com:22/acme/app'), { repo: 'git.example.com/acme/app', host: 'git.example.com' });
  for (const url of [`https://user:x@${LEAK}@github.com/acme/app.git`, `https://user:12/${LEAK}@github.com/acme/app.git`, `git@${LEAK}@github.com:acme/app.git`]) assert.deepEqual(remoteRepo(url), { why: 'unreadable' }, url);
  for (const url of ['git@github-work:acme/app.git', 'ssh://git@github-work/acme/app.git']) assert.deepEqual(remoteRepo(url), { why: 'alias' }, url);
  // a web address names its server itself, in one word too
  assert.deepEqual(remoteRepo('https://gitserver/acme/app.git'), { repo: 'gitserver/acme/app', host: 'gitserver' });
  for (const url of ['https://gitlab.com/acme/app.git', '../other', '', 'github.com:acme/app.git', 'git@github.com:/acme/app.git']) assert.deepEqual(remoteRepo(url), { why: 'other' }, url);
});

// The checks of one state by their name, with the branch they saw; nothing git or gh printed is ever in them.
const check = (git, gh, { root = tmpDir('checks'), config = {}, github = true } = {}) => {
  const { branch, checks } = projectChecks({ root, config: deepMerge(structuredClone(DEFAULTS), config), git: fakeGit(git), gh: fakeGh(gh), github });
  assert.ok(!JSON.stringify(checks).includes(LEAK), JSON.stringify(checks));
  return { on: branch, names: checks.map((c) => c.name), ...Object.fromEntries(checks.map((c) => [c.name, c])) };
};
// kind: 'stops' (the first finished phase would stop), 'noStart' (nothing runs here at all) or null
const is = (c, state, kind, re) => {
  assert.deepEqual([c.state, c.stops, c.noStart], [state, kind === 'stops', kind === 'noStart'], c.detail);
  if (kind) assert.match(c.detail, kind === 'stops' ? /the first finished phase stops and waits for you/ : /turbo cannot run phases from here, with GitHub or without/);
  assert.match(c.detail, re);
};
const REMOTE = 'branch on the remote';
const FLOWS = 'checks on GitHub';

test('projectChecks: ok, missing and could-not-tell for git, the branch, the remote, gh and the workflows; nothing git or gh printed is shown', () => {
  const top = tmpDir('checks-top');
  const flows = path.join(top, '.github', 'workflows');
  fs.mkdirSync(flows, { recursive: true });
  fs.writeFileSync(path.join(flows, 'ci.yml'), 'on:\n  push:\n    branches: [main]\n');
  fs.writeFileSync(path.join(flows, 'release.yml'), "on:\n  push:\n    tags: ['v*']\n");
  const at = (git, gh) => check({ top, ...git }, gh, { root: top });
  const good = at();
  assert.deepEqual(good.names, ['git', 'branch', 'remote', REMOTE, 'gh', FLOWS]);
  assert.deepEqual(good.names.map((n) => good[n].state), good.names.map(() => 'ok'));
  assert.equal(good.on, 'main');
  assert.equal(good.remote.detail, 'origin is acme/app');
  is(good[REMOTE], 'ok', null, /^origin has main; whether you may write there was not checked$/);
  is(good[FLOWS], 'ok', null, /^ci\.yml runs when main is sent$/);
  is(at({ version: 'git version 2.30.9' }).git, 'missing', 'stops', /2\.30\.9 is too old/);

  // the remote has no such branch, only one whose name ends the same; turbo reads it at the fetch address
  for (const heads of [[], ['other/main'], ['main-2']]) is(at({ heads })[REMOTE], 'missing', 'stops', /main is not on origin yet: .*fix: git push origin HEAD \(this sends the branch there now\)/);
  is(at({ heads: [], from: 'https://github.com/upstream/app.git' })[REMOTE], 'missing', 'stops', /at the address origin is read from, and git push sends to another one/);
  // the last commit of the branch there is not in this folder: turbo would refuse to send (lib/push.mjs diverged)
  for (const tip of ['lacks', 'apart']) is(at({ tip })[REMOTE], 'missing', 'stops', /origin has commits on main that this folder lacks: .*fix: git pull --no-rebase origin main$/);
  is(at({ tip: SILENT })[REMOTE], 'unsure', null, /git did not say whether everything on it is in this folder too/);
  is(at({ heads: SILENT })[REMOTE], 'unsure', null, /origin did not answer/);
  is(at({ heads: 'login' })[REMOTE], 'unsure', null, /^could not look without a login: origin asks for one/);
  // a look at the network answers soon or not at all, and asks nobody for a password
  let how;
  const git = fakeGit();
  projectChecks({ root: top, config: DEFAULTS, git: (args, opts) => { if (args[0] === 'ls-remote') how = opts; return git(args); }, gh: fakeGh() });
  assert.deepEqual(how, { timeout: 15000, askpass: false });

  const none = at({ url: null });
  is(none.remote, 'missing', 'stops', /no git remote origin.*fix: make an empty PRIVATE repository on GitHub, then git remote add origin <its address> and git push origin HEAD/);
  assert.equal(none[REMOTE], undefined);
  is(none.gh, 'unsure', null, /login was not asked/);
  is(at({ url: SILENT }).remote, 'unsure', null, /git did not say whether this project has a remote origin/);
  is(at({ url: 'github.com:acme/app.git' }).remote, 'missing', null, /does not read the address of origin as one of a GitHub repository/);
  // lib/push.mjs never pushes to a mirror
  is(at({ mirror: true }).remote, 'missing', 'stops', /origin is set up as a mirror, and turbo never sends to one/);
  assert.equal(at({ mirror: false }).remote.state, 'ok');
  is(at({ mirror: SILENT }).remote, 'unsure', null, /git did not say whether origin is set up as a mirror/);

  is(at({}, { installed: false }).gh, 'missing', null, /not installed/);
  is(at({}, { installed: SILENT }).gh, 'unsure', null, /did not answer/);
  is(at({}, { hosts: [] }).gh, 'missing', null, /gh has no login for github\.com: gh auth login;/);
  // gh says «invalid» without a network too
  is(at({}, { hosts: SILENT }).gh, 'unsure', null, /could not use its login for github\.com: no network, or a login that is no longer good/);
  // GitHub Enterprise: the login is asked for the remote's own host
  is(at({ url: 'git@git.example.com:acme/app.git' }).gh, 'missing', null, /gh auth login --hostname git\.example\.com/);
  assert.equal(at({ url: 'git@git.example.com:acme/app.git' }, { hosts: ['git.example.com'] }).gh.state, 'ok');
  // an ssh alias or an address with an @ in its password: told, never echoed, never handed to gh
  for (const [url, re] of [['git@github-work:acme/app.git', /short host name/], [`https://user:x@${LEAK}@github.com/acme/app.git`, /cannot be read safely/]]) {
    const calls = [];
    const c = at({ url }, { calls });
    is(c.remote, 'unsure', null, re);
    assert.doesNotMatch(JSON.stringify(c), /github-work|gh auth login/);
    assert.deepEqual(calls, ['--version']);
  }

  is(check()[FLOWS], 'missing', null, /no file in \.github\/workflows runs when main is sent/);
  is(at({ branch: 'dev', heads: ['dev'] })[FLOWS], 'missing', null, /runs when dev is sent/);
  fs.writeFileSync(path.join(flows, 'ci.yml'), 'on: {push: {branches: [main]}}\n');
  is(at()[FLOWS], 'unsure', null, /could not tell whether ci\.yml runs when main is sent/);
  // a workflows folder that cannot be read is not one without a workflow
  const odd = tmpDir('checks-odd');
  fs.mkdirSync(path.join(odd, '.github'));
  fs.writeFileSync(path.join(odd, '.github', 'workflows'), 'a file');
  is(check({ top: odd }, {}, { root: odd })[FLOWS], 'unsure', null, /could not tell whether a file in \.github\/workflows runs/);
});

test('projectChecks: what keeps turbo from running here at all is told with GitHub or without; the rest only when code is sent', () => {
  const root = tmpDir('checks');
  const checkout = { lanes: { mode: 'checkout' } };
  for (const [git, name, re] of [
    [{ version: null }, 'git', /git cannot be run/],
    [{ repo: false }, 'repository', /this folder is no git repository.*fix: git init/],
    [{ top: tmpDir('bigger') }, 'repository', /a folder inside a bigger repository .*unless lanes\.mode is checkout/],
    [{ branch: null }, 'branch', /on no branch .*fix: git switch <your main branch>/],
    [{ branch: 'turbo/p3' }, 'branch', /a working branch of turbo's own/],
  ]) {
    is(check(git, {}, { root })[name], 'missing', 'noStart', re);
    const local = check(git, {}, { root, github: false });
    assert.deepEqual(local.names, [name]);
    is(local[name], 'missing', 'noStart', re);
  }
  // what cannot be asked is not claimed: no address, no branch
  assert.deepEqual(check({ repo: false }).names, ['git', 'repository', 'gh', FLOWS]);
  assert.deepEqual(check({ version: null }).names, ['git', 'gh', FLOWS]);
  assert.equal(check({ branch: null })[REMOTE], undefined);
  // git gives no clear answer: could not tell, never ok and never missing
  for (const [git, name, re] of [[{ version: SILENT }, 'git', /did not say its version/], [{ repo: SILENT }, 'repository', /did not say which repository/], [{ branch: SILENT }, 'branch', /git did not say which branch/]]) is(check(git)[name], 'unsure', null, re);
  // one phase at a time in this very folder: no copy of a repository is made, so a phase does run, and its push fails
  is(check({ branch: null }, {}, { config: checkout }).branch, 'missing', 'stops', /on no branch/);
  assert.equal(check({ top: tmpDir('bigger') }, {}, { root, config: checkout }).repository, undefined);
  for (const config of [{}, checkout]) assert.deepEqual(check({}, {}, { root, config, github: false }).names, []);
});

function inProcess(root, args, deps = {}, env = {}) {
  const lines = [];
  const errors = [];
  const code = runConfigCommand(args, { root, out: (l) => lines.push(l), err: (l) => errors.push(l), env: { ...process.env, TURBO_TELEGRAM_TOKEN: '', TURBO_TELEGRAM_CHAT: '', ...env }, deps: { gh: fakeGh(), ...deps } });
  return { code, out: lines.join('\n'), err: errors.join('\n') };
}

test('a real repository through turbo\'s own git: a branch the remote lacks, then has; a detached HEAD; the commit that is owed after --yes', () => {
  const root = tmpGitRepo();
  const git = (...a) => execFileSync('git', a, { cwd: root, stdio: 'pipe' });
  const bare = tmpDir('bare');
  execFileSync('git', ['init', '-q', '--bare', bare], { stdio: 'pipe' });
  git('remote', 'add', 'origin', bare);
  initConfig(root);
  agree(root);
  const dry = (deps) => inProcess(root, ['apply', 'orchestrator', '--dry-run'], deps).out;
  assert.match(dry(), /missing +branch on the remote: main is not on origin yet/);
  git('push', '-q', 'origin', 'main');
  assert.match(dry(), /ok +branch on the remote: origin has main/);
  // a commit pushed there from elsewhere: first unknown here, then fetched and not merged, then merged
  const other = tmpDir('other');
  const there = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: other, stdio: 'pipe' });
  there('clone', '-q', '-b', 'main', bare, '.');
  there('commit', '-q', '--allow-empty', '-m', 'from elsewhere');
  there('push', '-q', 'origin', 'main');
  assert.match(dry(), /missing +branch on the remote: origin has commits on main that this folder lacks/);
  git('fetch', '-q', 'origin');
  assert.match(dry(), /missing +branch on the remote: origin has commits on main that this folder lacks/);
  git('merge', '-q', '--ff-only', 'origin/main');
  assert.match(dry(), /ok +branch on the remote: origin has main/);
  const first = inProcess(root, ['apply', 'orchestrator', '--yes']);
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /config\.json is not in git yet: commit it before the first run$/);
  git('add', '-A');
  git('commit', '-q', '-m', 'setup');
  assert.match(inProcess(root, ['apply', 'careful', '--yes']).out, /commit \.planning\/turbo\/config\.json now: turbo merges no finished phase while this change is uncommitted$/);
  git('commit', '-q', '-a', '-m', 'careful');
  git('checkout', '-q', '--detach');
  assert.match(dry(), /missing +branch: this project folder is on no branch/);
});

test('what is owed to git after a write: a phase in its own copy of the repository never sees an ignored config; git that does not say is told as that', () => {
  const duty = (tracked, content) => JSON.parse(inProcess(project(content).root, ['apply', 'careful', '--yes', '--json'], { git: fakeGit({ tracked }) }).out).git;
  assert.deepEqual([true, false, 'ignored', SILENT].map((x) => duty(x).state), ['tracked', 'untracked', 'ignored', 'unknown']);
  assert.match(duty('ignored').text, /nothing to commit; but phases work in their own copies of the repository.* will not see these settings: let git keep the file .* and commit it$/);
  assert.match(duty('ignored', { lanes: { mode: 'checkout' } }).text, /nothing to commit$/);
  assert.match(duty(SILENT).text, /git did not say whether .* is in the repository; if it is, commit it/);
});

test('the preview asks no askpass program and opens no password window: a remote that wants a login could not be told; the push still asks one', async (t) => {
  // a server that wants a login, in a process of its own: the calls below hold this one
  const server = spawn(process.execPath, ['-e', "require('node:http').createServer((q, r) => { r.writeHead(401, { 'WWW-Authenticate': 'Basic realm=\"x\"' }); r.end(); }).listen(0, '127.0.0.1', function () { console.log(this.address().port); })"], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  t.after(() => server.kill());
  const port = await new Promise((resolve) => server.stdout.once('data', (d) => resolve(String(d).trim())));
  const root = tmpGitRepo();
  initConfig(root);
  agree(root);
  const git = (...a) => execFileSync('git', a, { cwd: root, stdio: 'pipe' });
  git('remote', 'add', 'origin', `http://127.0.0.1:${port}/acme/app.git`);
  const dir = tmpDir('askpass');
  const mark = path.join(dir, 'asked');
  const askpass = path.join(dir, 'askpass.sh');
  fs.writeFileSync(askpass, `#!/bin/sh\necho "$1" >> "${mark.replaceAll('\\', '/')}"\necho nobody\n`, { mode: 0o755 });
  const program = askpass.replaceAll('\\', '/');
  // no credential helper of this machine, no proxy
  const env = { GIT_CONFIG_GLOBAL: path.join(dir, 'no-global-config'), GIT_CONFIG_NOSYSTEM: '1', GIT_ASKPASS: undefined, SSH_ASKPASS: undefined, http_proxy: '', no_proxy: '127.0.0.1' };
  for (const [name, set, clear] of [['GIT_ASKPASS'], ['SSH_ASKPASS'], ['core.askPass', () => git('config', 'core.askPass', program), () => git('config', '--unset', 'core.askPass')]]) {
    set?.();
    const e = { ...env, ...(set ? {} : { [name]: program }) };
    const { code, out } = inProcess(root, ['apply', 'orchestrator', '--dry-run'], {}, e);
    assert.equal(code, 0);
    assert.match(out, /could not tell branch on the remote: could not look without a login/, name);
    assert.ok(!fs.existsSync(mark), `${name} was asked: ${fs.existsSync(mark) && fs.readFileSync(mark, 'utf8')}`);
    // the same remote through the supervisor's git: the program is asked, so one that answers by itself goes on working
    assert.throws(() => createGit(root, { env: { ...process.env, ...e } })(['ls-remote', 'origin']));
    assert.match(fs.readFileSync(mark, 'utf8'), /Username/, name);
    fs.rmSync(mark);
    clear?.();
  }
});

test('a setting changed while the checks run is kept: the write is computed from the file as it is then', () => {
  const p = project({ lang: 'ru' });
  const git = fakeGit();
  const slow = (args) => {
    if (args[0] === 'ls-remote') fs.writeFileSync(p.file, JSON.stringify({ lang: 'ru', test: { full: 'make test' }, owner: { auto_answer_minutes: 5 } }));
    return git(args);
  };
  const r = inProcess(p.root, ['apply', 'orchestrator', '--yes'], { git: slow });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([p.json().test, p.json().owner, p.json().way], [{ full: 'make test' }, { auto_answer_minutes: 10 }, 'orchestrator']);
  assert.match(r.out, /auto_answer_minutes: 5 → 10/, 'the list shows what was really changed');
});

test('turbo that starts while the checks run is seen before the write; a config gone meanwhile is not made again', () => {
  const during = (then, deps) => {
    const git = fakeGit();
    return { ...deps, git: (args) => { if (args[0] === 'ls-remote') then(); return git(args); } };
  };
  const p = project();
  const before = p.text();
  let started = false;
  const r = inProcess(p.root, ['apply', 'orchestrator', '--yes'], during(() => { started = true; }, { busy: () => (started ? 'the supervisor of this project is running' : null) }));
  assert.equal(r.code, 3, r.out);
  assert.match(r.err, /^refused: the supervisor of this project is running;/);
  assert.equal(p.text(), before);
  const gone = inProcess(p.root, ['apply', 'orchestrator', '--yes'], during(() => fs.renameSync(p.file, `${p.file}.aside`)));
  assert.deepEqual([gone.code, gone.err], [1, 'no .planning/turbo/config.json yet: run turbo-run init first; nothing was written']);
  assert.ok(!fs.existsSync(p.file));
});

test('the write is atomic: when the new file cannot take the old one\'s place, the old one is whole and no other is left', (t) => {
  const p = project();
  const before = p.text();
  t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); });
  const r = inProcess(p.root, ['apply', 'careful', '--yes'], { git: fakeGit() });
  assert.deepEqual([r.code, r.err], [1, '.planning/turbo/config.json cannot be written (ENOSPC); nothing was changed']);
  assert.equal(p.text(), before);
  assert.deepEqual(fs.readdirSync(path.dirname(p.file)).sort(), ['.gitignore', 'config.json']);
});

test('a write that fails is one plain line, exit 1, and the file stays as it was', () => {
  const p = project();
  const before = p.text();
  const r = inProcess(p.root, ['apply', 'careful', '--yes'], { git: fakeGit(), write: () => { throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); } });
  assert.deepEqual([r.code, r.err, r.out], [1, '.planning/turbo/config.json cannot be written (EPERM); nothing was changed', '']);
  assert.equal(p.text(), before);
});

test('turbo-run update goes through the same check: refused while this project\'s supervisor runs, not for a stale record', () => {
  const repo = tmpGitRepo();
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'gsd-turbo', version: '99.0.0' }));
  // an installer that installs nothing
  fs.writeFileSync(path.join(repo, 'install.mjs'), "process.stdout.write('would install nothing\\n');\n");
  for (const a of [['add', '-A'], ['commit', '-q', '-m', 'v99'], ['tag', 'v99.0.0']]) execFileSync('git', a, { cwd: repo, stdio: 'pipe' });
  const p = project();
  const update = () => spawnSync(process.execPath, [CLI, 'update', '--dry-run'], { cwd: p.root, env: { ...p.env, [PATH_KEY]: process.env[PATH_KEY], TURBO_UPDATE_REPO: repo }, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  writeSup(p, { pid: process.pid, updatedAt: new Date().toISOString() });
  const busy = update();
  assert.equal(busy.status, 3, busy.stdout + busy.stderr);
  assert.match(busy.stdout, /refused: the supervisor of this project is running/);
  writeSup(p, { pid: DEAD_PID, updatedAt: new Date().toISOString() });
  const free = update();
  assert.equal(free.status, 0, free.stdout + free.stderr);
  assert.match(free.stdout, /dry run: nothing changed/);
});
