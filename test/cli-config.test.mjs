import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpDir, tmpGitRepo } from './helpers/tmp.mjs';
import { DEFAULTS, initConfig } from '../lib/config.mjs';
import { githubChecks, runConfigCommand } from '../lib/cli-config.mjs';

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

test('init without new flags writes exactly the defaults: no way of working, no new key', () => {
  const p = project(null);
  const r = spawnSync(process.execPath, [CLI, 'init'], { cwd: p.root, env: { ...p.env, HOME: p.env.CLAUDE_CONFIG_DIR, USERPROFILE: p.env.CLAUDE_CONFIG_DIR }, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(p.text(), `${JSON.stringify(DEFAULTS, null, 2)}\n`);
  assert.deepEqual(['way', 'way_toggles'].filter((k) => k in DEFAULTS), []);
});

test('config show: a project just set up is standard and not chosen; an own set-up is custom; --json has the topics', () => {
  const p = project();
  const r = p.run(['show']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^way of working: standard\nchosen: not yet \(\/turbo-config\)\nwho decides: /);
  const own = project({ max_lanes: 2, way: 'careful', push: { mode: 'after-wave' } });
  assert.match(own.run(['show']).out, /^way of working: custom \(.*\)\nchosen: careful \(the settings were changed since\)\n/);
  const j = JSON.parse(own.run(['show', '--json']).out);
  assert.deepEqual([j.configured, j.way, j.chosen, j.toggles.github, j.topics.length], [true, 'custom', 'careful', null, 7]);
  assert.deepEqual(j.topics.find((t) => t.id === 'push').settings, { 'push.mode': 'after-wave', 'push.remote': 'origin', 'push.ci': 'github' });
  const none = project(null);
  assert.match(none.run(['show']).out, /^no \.planning\/turbo\/config\.json yet/);
  assert.ok(!fs.existsSync(none.file), 'show writes nothing');
});

test('config ways lists the three ways and the toggles, outside a project too', () => {
  const p = project();
  const r = p.run(['ways']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^orchestrator: .*\n {2}toggles: github on, telegram off, build on, prep on\n {2}autonomy: "standard" → "max"\n/);
  assert.match(r.out, /\nstandard: .*\n.*\n {2}the same as the defaults\n/);
  const j = JSON.parse(p.run(['ways', '--json']).out);
  assert.deepEqual([j.ways.map((w) => w.name), j.toggles.map((t) => t.name)], [['orchestrator', 'standard', 'careful'], ['github', 'telegram', 'build', 'prep']]);
  const lines = [];
  assert.equal(runConfigCommand(['ways'], { root: null, out: (l) => lines.push(l) }), 0);
  assert.ok(lines.length > 5);
});

test('config apply with neither flag prints the list, writes nothing and exits 1; --dry-run the same with exit 0', () => {
  const p = project();
  const before = p.text();
  const bare = p.run(['apply', 'orchestrator']);
  assert.equal(bare.code, 1);
  assert.equal(bare.err, 'nothing was written: add --yes to write these changes, or --dry-run to only look\n');
  const dry = p.run(['apply', 'orchestrator', '--dry-run']);
  assert.equal(dry.code, 0, dry.err);
  assert.equal(dry.out, `${bare.out}dry run: nothing was written\n`);
  for (const s of ['autonomy: "standard" → "max"', 'push.mode: "off" → "after-phase"', 'missing git:', 'missing remote:', 'missing gh:', 'missing workflow:', 'without asking', 'CI minutes', 'the full test run at the end of each phase stays on this machine']) assert.ok(dry.out.includes(s), s);
  const j = JSON.parse(p.run(['apply', 'careful', '--dry-run', '--json']).out);
  assert.deepEqual([j.applied, j.busy, j.changes.map((c) => c.key), j.checks], [false, null, ['owner.auto_answer_minutes', 'max_lanes', 'build.enabled'], []]);
  assert.equal(p.text(), before);
});

test('config apply --yes writes exactly the listed keys and the choice; every other key keeps its value and stays unwritten when it was', () => {
  const own = { lang: 'ru', max_lanes: 5, test: { full: ['npm test', { dir: 'api', command: 'pytest' }] }, deploy: { command: 'ship' }, uat: { boot: 'npm start' }, lanes: { env: { DB: 'app_{slot}' }, gates: ['stage'] }, notify: { telegram: true }, answer: { telegram: true }, push: { remote: 'fork', allow_names: ['**/*.sql.log'] }, own_key: { a: [null, 1.5] } };
  const p = project(own);
  const r = p.run(['apply', 'orchestrator', '--with', 'telegram', '--without', 'prep', '--yes']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\nwritten: .*config\.json\n$/);
  assert.match(r.out, /missing telegram: TURBO_TELEGRAM_TOKEN and TURBO_TELEGRAM_CHAT not set/);
  const toggles = { github: true, telegram: true, build: true, prep: false };
  assert.deepEqual(p.json(), { ...own, push: { ...own.push, mode: 'after-phase' }, autonomy: 'max', owner: { auto_answer_minutes: 10 }, way: 'orchestrator', way_toggles: toggles });
  const after = p.text();
  const again = p.run(['apply', 'orchestrator', '--with', 'telegram', '--without', 'prep', '--yes']);
  assert.equal(again.code, 0);
  assert.match(again.out, /nothing to change/);
  assert.equal(p.text(), after);
  assert.match(p.run(['show']).out, /^way of working: orchestrator, with prep off\nchosen: orchestrator\n/);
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
  const sup = (p) => {
    const dir = path.join(p.root, '.planning', 'turbo', 'run');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'supervisor.json'), JSON.stringify({ pid: process.pid, updatedAt: now }));
  };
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
    assert.equal(p.text(), before);
  }
  const p = project();
  const before = p.text();
  const lane = p.run(['apply', 'careful', '--yes'], { TURBO_LANE: '1' });
  assert.deepEqual([lane.code, lane.err], [1, "refused: config apply is the owner's: a lane never runs it\n"]);
  assert.equal(p.text(), before);
});

// A fake token in everything git and gh print: none of it may be shown.
const LEAK = 'sample-not-a-real-token';
const fakeGit = ({ version = 'git version 2.31.0', url = `https://user:${LEAK}@github.com/acme/app.git`, top = '' } = {}) => (args) => {
  if (args[0] === '--version') return `${version}\n`;
  if (args[0] === 'rev-parse') return `${top}\n`;
  assert.deepEqual(args, ['remote', 'get-url', '--push', 'origin']);
  if (!url) throw new Error(`no such remote ${LEAK}`);
  return `${url}\n`;
};
const fakeGh = ({ installed = true, hosts = ['github.com'] } = {}) => (args) => {
  if (!installed) throw new Error(`gh missing ${LEAK}`);
  if (args[0] === 'auth' && !hosts.includes(args[3])) throw new Error(`not logged in ${LEAK}`);
  return `Token: ${LEAK}`;
};

test('githubChecks: ok and missing for git, the remote, gh and a workflow that runs on a push; no token in any line', () => {
  const root = tmpDir('checks');
  const top = tmpDir('checks-top');
  fs.mkdirSync(path.join(top, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(top, '.github', 'workflows', 'ci.yml'), 'on:\n  push:\n');
  fs.writeFileSync(path.join(top, '.github', 'workflows', 'release.yml'), "on:\n  push:\n    tags: ['v*']\n");
  const check = (git, gh) => {
    const list = githubChecks({ root, config: DEFAULTS, git: fakeGit({ top, ...git }), gh: fakeGh(gh) });
    assert.deepEqual(list.map((c) => c.name), ['git', 'remote', 'gh', 'workflow']);
    assert.ok(!JSON.stringify(list).includes(LEAK));
    return Object.fromEntries(list.map((c) => [c.name, c]));
  };
  const good = check();
  assert.ok(Object.values(good).every((c) => c.ok), JSON.stringify(good));
  assert.equal(good.remote.detail, 'origin is acme/app');
  assert.match(good.workflow.detail, /^ci\.yml runs on a push/);
  assert.match(check({ version: 'git version 2.30.9' }).git.detail, /2\.30\.9 is too old/);
  assert.match(check({ url: null }).remote.detail, /no git remote origin/);
  assert.match(check({ url: 'https://gitlab.com/acme/app.git' }).remote.detail, /no GitHub repository/);
  assert.match(check({}, { installed: false }).gh.detail, /not installed/);
  assert.match(check({}, { hosts: [] }).gh.detail, /no working login for github\.com: gh auth login;/);
  // GitHub Enterprise: the login is asked for the remote's own host
  assert.match(check({ url: 'git@git.example.com:acme/app.git' }).gh.detail, /no working login for git\.example\.com: gh auth login --hostname git\.example\.com/);
  assert.equal(check({ url: 'git@git.example.com:acme/app.git' }, { hosts: ['git.example.com'] }).gh.ok, true);
  assert.match(check({ top: root }).workflow.detail, /^no file in \.github\/workflows runs on a push: CI will find no run/);
});

test('githubChecks reads a real repository through turbo\'s own git; --yes writes with the checks shown', () => {
  const root = tmpGitRepo();
  execFileSync('git', ['remote', 'add', 'origin', `https://user:${LEAK}@github.com/acme/app.git`], { cwd: root });
  initConfig(root);
  const lines = [];
  const code = runConfigCommand(['apply', 'orchestrator', '--yes'], { root, out: (l) => lines.push(l), err: (l) => lines.push(l), deps: { gh: fakeGh() } });
  assert.equal(code, 0, lines.join('\n'));
  assert.ok(lines.includes('  ok      remote: origin is acme/app'), lines.join('\n'));
  assert.ok(lines.includes('  ok      gh: logged in to github.com'));
  assert.ok(!lines.join('\n').includes(LEAK));
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, '.planning', 'turbo', 'config.json'), 'utf8')).push.mode, 'after-phase');
});
