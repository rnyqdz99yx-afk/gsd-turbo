import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpDir, tmpGitRepo } from './helpers/tmp.mjs';
import { DEFAULTS, initConfig } from '../lib/config.mjs';
import { githubChecks, remoteRepo, runConfigCommand } from '../lib/cli-config.mjs';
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

test('init without new flags writes exactly the defaults: no way of working, no new key', () => {
  const p = project(null);
  const r = spawnSync(process.execPath, [CLI, 'init'], { cwd: p.root, env: { ...p.env, HOME: p.env.CLAUDE_CONFIG_DIR, USERPROFILE: p.env.CLAUDE_CONFIG_DIR }, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(p.text(), `${JSON.stringify(DEFAULTS, null, 2)}\n`);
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
  assert.deepEqual([j.configured, j.way, j.chosen, j.changedSince, j.toggles.github, j.busy, j.telegram.state, j.topics.length], [true, 'custom', 'careful', true, null, null, 'off', 7]);
  assert.deepEqual(j.topics.find((t) => t.id === 'push').settings, { 'push.mode': 'after-wave', 'push.remote': 'origin', 'push.ci': 'github' });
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
  const none = project(null);
  assert.match(none.run(['show']).out, /^no \.planning\/turbo\/config\.json yet/);
  assert.ok(!fs.existsSync(none.file), 'show writes nothing');
});

test('config ways lists the three ways and the toggles with what decide means, outside a project too', () => {
  const p = project();
  const r = p.run(['ways']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^orchestrator: .*\n {2}toggles: github on, build on, prep on, decide off\n {2}owner\.auto_answer_minutes: 60 → 10\n/);
  assert.match(r.out, /\nstandard: .*\n.*\n {2}the same as the defaults\n/);
  assert.match(r.out, /\n {2}decide: .*\n(?: {4}- .*\n){3}/);
  const j = JSON.parse(p.run(['ways', '--json']).out);
  assert.deepEqual([j.ways.map((w) => w.name), j.toggles.map((t) => t.name), j.toggles.at(-1).means.length], [['orchestrator', 'standard', 'careful'], ['github', 'build', 'prep', 'decide'], 3]);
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
  for (const re of [/push\.mode: "off" → "after-phase"/, /missing +git: /, /missing +remote: /, /missing +gh: /, /missing +checks on GitHub: /, /decide stays off/, /everyone can read it/, /CI minutes/, /the full test run at the end of each phase stays on this machine/]) assert.match(dry.out, re);
  assert.doesNotMatch(dry.out, /autonomy/);
  const j = JSON.parse(p.run(['apply', 'careful', '--dry-run', '--json']).out);
  assert.deepEqual([j.applied, j.busy, j.changes.map((c) => c.key), j.checks, j.telegram.state, j.git], [false, null, ['owner.auto_answer_minutes', 'max_lanes', 'build.enabled'], [], 'off', null]);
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
  assert.equal(p.text(), `${JSON.stringify(expected, null, 2)}\n`, 'the same keys in the same order');
  const after = p.text();
  const again = p.run(['apply', 'orchestrator', '--without', 'prep', '--yes']);
  assert.equal(again.code, 0);
  assert.match(again.out, /nothing to change/);
  assert.doesNotMatch(again.out, /uncommitted/);
  assert.equal(p.text(), after);
  assert.match(p.run(['show']).out, /^way of working: orchestrator, with prep off\nchosen: orchestrator\n/);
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
  for (const [start, re] of [[sup, /refused: the supervisor of this project is running; .*stop it at a pause .* then start it again; nothing was written/], [build, /refused: the build of phase 5 is running/]]) {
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
const fail = (status, text = LEAK) => { throw Object.assign(new Error(text), { status }); };
const fakeGit = ({ version = 'git version 2.31.0', url = `https://user:${LEAK}@github.com/acme/app.git`, top = '', branch = 'main', heads = ['main'], tracked = true } = {}) => (args) => {
  const [cmd] = args;
  if (cmd === '--version') return `${version}\n`;
  if (cmd === 'rev-parse') return `${top}\n`;
  if (cmd === 'symbolic-ref') return branch === null ? fail(1, '') : branch === undefined ? fail(128) : `refs/heads/${branch}\n`;
  if (cmd === 'ls-remote') return heads === null ? fail(128) : heads.filter((h) => args.at(-1) === `refs/heads/${h}`).map((h) => `${'a'.repeat(40)}\trefs/heads/${h}\n`).join('');
  if (cmd === 'ls-files') return tracked === true ? 'x\n' : fail(1);
  if (cmd === 'check-ignore') return tracked === 'ignored' ? '' : fail(1);
  assert.deepEqual(args, ['remote', 'get-url', '--push', 'origin']);
  return url ? `${url}\n` : fail(2);
};
const fakeGh = ({ installed = true, hosts = ['github.com'], calls = [] } = {}) => (args) => {
  calls.push(args.join(' '));
  if (!installed) fail(null);
  if (args[0] === 'auth' && !hosts.includes(args[3])) fail(1);
  return `Token: ${LEAK}`;
};

test('remoteRepo reads only an address it can split safely; a password with an @ or a / never leaves a part of itself', () => {
  assert.deepEqual(remoteRepo('git@github.com:acme/app.git'), { repo: 'acme/app', host: 'github.com' });
  assert.deepEqual(remoteRepo(`https://user:${LEAK}@github.com/acme/app.git`), { repo: 'acme/app', host: 'github.com' });
  assert.deepEqual(remoteRepo('ssh://git@git.example.com:22/acme/app'), { repo: 'git.example.com/acme/app', host: 'git.example.com' });
  for (const url of [`https://user:x@${LEAK}@github.com/acme/app.git`, `https://user:12/${LEAK}@github.com/acme/app.git`, `git@${LEAK}@github.com:acme/app.git`]) assert.deepEqual(remoteRepo(url), { why: 'unreadable' }, url);
  assert.deepEqual(remoteRepo('git@github-work:acme/app.git'), { why: 'alias' });
  for (const url of ['https://gitlab.com/acme/app.git', '../other', '']) assert.deepEqual(remoteRepo(url), { why: 'other' }, url);
});

test('githubChecks: ok, missing and could-not-tell for git, the branch, the remote, gh and the workflows; nothing git or gh printed is shown', () => {
  const root = tmpDir('checks');
  const top = tmpDir('checks-top');
  const flows = path.join(top, '.github', 'workflows');
  fs.mkdirSync(flows, { recursive: true });
  fs.writeFileSync(path.join(flows, 'ci.yml'), 'on:\n  push:\n    branches: [main]\n');
  fs.writeFileSync(path.join(flows, 'release.yml'), "on:\n  push:\n    tags: ['v*']\n");
  const check = (git, gh) => {
    const { branch, checks } = githubChecks({ root, config: DEFAULTS, git: fakeGit({ top, ...git }), gh: fakeGh(gh) });
    assert.ok(!JSON.stringify(checks).includes(LEAK), JSON.stringify(checks));
    return { on: branch, ...Object.fromEntries(checks.map((c) => [c.name, c])) };
  };
  const is = (c, state, stops, re) => {
    assert.deepEqual([c.state, c.stops], [state, stops], c.detail);
    if (stops) assert.match(c.detail, /the first finished phase stops and waits for you/);
    assert.match(c.detail, re);
  };
  const good = check();
  const names = ['git', 'branch', 'remote', 'branch on the remote', 'gh', 'checks on GitHub'];
  assert.deepEqual(names.map((n) => good[n].state), names.map(() => 'ok'));
  assert.equal(good.on, 'main');
  assert.equal(good.remote.detail, 'origin is acme/app');
  is(good['checks on GitHub'], 'ok', false, /^ci\.yml runs when main is sent$/);
  is(check({ version: 'git version 2.30.9' }).git, 'missing', true, /2\.30\.9 is too old/);

  const detached = check({ branch: null });
  is(detached.branch, 'missing', true, /on no branch .*fix: git switch/);
  assert.equal(detached['branch on the remote'], undefined);
  is(check({ branch: 'turbo/p3' }).branch, 'missing', true, /a working branch of turbo's own/);

  is(check({ heads: [] })['branch on the remote'], 'missing', true, /main is not on origin yet: .*fix: git push -u origin HEAD/);
  is(check({ heads: ['other/main'] })['branch on the remote'], 'missing', true, /main is not on origin/);
  is(check({ heads: null })['branch on the remote'], 'unsure', false, /origin did not answer/);

  const none = check({ url: null });
  is(none.remote, 'missing', true, /no git remote origin.*fix: git remote add origin/);
  assert.equal(none['branch on the remote'], undefined);
  is(none.gh, 'unsure', false, /login was not asked/);
  is(check({ url: 'https://gitlab.com/acme/app.git' }).remote, 'missing', false, /not a GitHub repository/);

  is(check({}, { installed: false }).gh, 'missing', false, /not installed/);
  is(check({}, { hosts: [] }).gh, 'missing', false, /no working login for github\.com: gh auth login;/);
  // GitHub Enterprise: the login is asked for the remote's own host
  is(check({ url: 'git@git.example.com:acme/app.git' }).gh, 'missing', false, /gh auth login --hostname git\.example\.com/);
  assert.equal(check({ url: 'git@git.example.com:acme/app.git' }, { hosts: ['git.example.com'] }).gh.state, 'ok');
  // an ssh alias or an address with an @ in its password: told, never echoed, never handed to gh
  for (const [url, re] of [['git@github-work:acme/app.git', /short host name/], [`https://user:x@${LEAK}@github.com/acme/app.git`, /cannot be read safely/]]) {
    const calls = [];
    const c = check({ url }, { calls });
    is(c.remote, 'unsure', false, re);
    assert.doesNotMatch(JSON.stringify(c), /github-work|gh auth login/);
    assert.deepEqual(calls, ['--version']);
  }

  is(check({ top: root })['checks on GitHub'], 'missing', false, /no file in \.github\/workflows runs when main is sent/);
  is(check({ branch: 'dev', heads: ['dev'] })['checks on GitHub'], 'missing', false, /runs when dev is sent/);
  fs.writeFileSync(path.join(flows, 'ci.yml'), 'on: {push: {branches: [main]}}\n');
  is(check()['checks on GitHub'], 'unsure', false, /could not tell whether ci\.yml runs when main is sent/);
});

function inProcess(root, args, deps = {}) {
  const lines = [];
  const errors = [];
  const code = runConfigCommand(args, { root, out: (l) => lines.push(l), err: (l) => errors.push(l), env: { ...process.env, TURBO_TELEGRAM_TOKEN: '', TURBO_TELEGRAM_CHAT: '' }, deps: { gh: fakeGh(), ...deps } });
  return { code, out: lines.join('\n'), err: errors.join('\n') };
}

test('a real repository through turbo\'s own git: a branch the remote lacks, then has; a detached HEAD; the commit that is owed after --yes', () => {
  const root = tmpGitRepo();
  const git = (...a) => execFileSync('git', a, { cwd: root, stdio: 'pipe' });
  const bare = tmpDir('bare');
  execFileSync('git', ['init', '-q', '--bare', bare], { stdio: 'pipe' });
  git('remote', 'add', 'origin', bare);
  initConfig(root);
  const dry = () => inProcess(root, ['apply', 'orchestrator', '--dry-run']).out;
  assert.match(dry(), /missing +branch on the remote: main is not on origin yet/);
  git('push', '-q', 'origin', 'main');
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
  const ignored = inProcess(root, ['apply', 'standard', '--yes', '--json'], { git: fakeGit({ tracked: 'ignored' }) });
  assert.equal(JSON.parse(ignored.out).git.state, 'ignored');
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
