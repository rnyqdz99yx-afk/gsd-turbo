import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { LEAD_PAGE_MAX, PAGE_BREAK, SESSION_START_HEAD, leadHead, leadPages, nextSteps } from '../lib/brief.mjs';
import { agreeHere, initConfig } from '../lib/config.mjs';
import { NEW_WAY } from '../lib/lead-offer.mjs';
import { journalText, untoldOfFull } from '../lib/lead.mjs';
import { slotRecordFile } from '../lib/paths.mjs';
import { controlProject, gitIn } from './helpers/slots.mjs';
import { tmpDir } from './helpers/tmp.mjs';

// v0.13.0: the page a session starts with where Claude leads the project: its orders, the measured state, the journal.
const BIN = path.resolve('bin/turbo-run.mjs');
const start = (cwd, env = {}, args = []) => {
  const r = spawnSync(process.execPath, [BIN, 'brief', '--session-start', ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: 120000, env: { ...process.env, TURBO_LANE: '', TURBO_BUILD_LANE: '', CLAUDE_CONFIG_DIR: tmpDir('home'), ...env } });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
function led(over = { lead: true }) {
  const root = controlProject();
  initConfig(root, over);
  if (over.lead) agreeHere(root, { deploy: over.way_deploy === true });
  gitIn(root, 'add', '-A');
  gitIn(root, 'commit', '-qm', 'config');
  return root;
}

test('a led project gets the page from its first session on: the orders, no journal yet, who may deploy; its own sessions, a slot and a page turned off stay silent', () => {
  const root = led();
  const page = start(root);
  assert.match(page, /^gsd-turbo: YOU LEAD THIS PROJECT, in this session\. .*knows no turbo command\. Every command on this page is yours to run, never theirs to type\.\n\n1\. Load the turbo-controller skill now and follow its section "The full way"\.\n2\. Start the quiet watch in the background \(Bash, run_in_background\): `turbo-run wait`/);
  assert.match(page, /3\. There is no journal yet: the first pause writes it/);
  assert.match(page, /4\. Ask the owner before each deploy: they have not agreed/);
  assert.match(page, /5\. Push nothing, whatever a skill or a section says: GitHub is off in this project/);
  assert.match(page, /The one end that is no notice is "a newer wait took over": start none then/);
  assert.doesNotMatch(start(led({ lead: true, push: { mode: 'after-phase' } })), /Push nothing/);
  assert.match(page, /`turbo-run` here is `node ".*\/bin\/turbo-run\.mjs"`/);
  assert.match(page, /\n\n# turbo brief: .*\n[\s\S]*## Turbo now\n\n- supervisor: not running \(never started\)/);
  assert.doesNotMatch(page, /information, not a request/);
  const agreed = led({ lead: true, way_deploy: true });
  assert.match(start(agreed), /\n4\. Deploys are yours, under the skill's three conditions: the owner agreed to that\.\n/);
  for (const env of [{ TURBO_LANE: '1' }, { TURBO_BUILD_LANE: '1' }]) assert.equal(start(root, env), '');
  assert.equal(start(led({ lead: true, brief: { session_start: false } })), '');
  // without lead a project turbo never ran in says nothing, as before
  assert.equal(start(led({})), '');
});

test('a phase in an earlier sitting is this session\'s to take on, not the owner\'s; the state below names no command for them', () => {
  const root = led();
  const run = path.join(root, '.planning', 'turbo', 'run');
  fs.mkdirSync(run, { recursive: true });
  fs.writeFileSync(path.join(run, 'p93-attend.json'), JSON.stringify({ phase: '93', at: '2026-01-01T10:00:00Z', sessionId: 's', owner: null }));
  const page = start(root);
  assert.match(page, /\n4\. Phase 93 is in a live sitting that an earlier session began\. You take it on, not the owner: run `turbo-run attend 93` yourself/);
  assert.match(page, /- attended: phase 93 since 2026-01-01T10:00:00Z: its live sitting is Claude's to go on with, in the project's chat/);
  const now = page.slice(page.indexOf('## Turbo now'), page.indexOf('## Next'));
  assert.doesNotMatch(now, /\/turbo-|turbo-run/);
});

test('the page is up to two strings, each within what Claude Code keeps of one; a long state is cut, never the journal; of a long journal the NOW entry stays whole and the rules give way', () => {
  const state = `# turbo brief: x\n\n${Array.from({ length: 400 }, (_, i) => `- line ${i} ${'x'.repeat(40)}`).join('\n')}\n`;
  const rules = Array.from({ length: 300 }, (_, i) => `- rule ${i} ${'слово '.repeat(8)}`);
  const now = `- NOW (2026-01-01 10:00Z, session a) ${'работа '.repeat(500)}end`;
  const small = `# Rules\n${rules.slice(0, 3).join('\n')}\n\n${now}`;
  const [first, second] = leadPages({ state, journal: small, turboRun: 'node "x"' });
  assert.ok(first.length <= LEAD_PAGE_MAX && LEAD_PAGE_MAX < 10000, String(first.length));
  assert.match(first, /3\. Read the journal below: its rules hold, and its NOW entry is the order of work/);
  assert.match(first, /\(cut at \d+ KB: turbo-run brief prints the whole page\)\n$/);
  assert.equal(second, `# The journal of this project\n\n${small}\n`);
  const long = leadPages({ state: 'x', journal: `# Rules\n${rules.join('\n')}\n\n${now}` })[1];
  assert.ok(long.length <= LEAD_PAGE_MAX + 2, String(long.length));
  assert.ok(long.includes(now) && long.includes('- rule 299 ') && !long.includes('- rule 0 ') && /rules left out here: turbo-run journal show prints them all/.test(long));
  assert.equal(leadPages({ state: 'x' }).length, 1);
  assert.match(leadPages({ state: '', journal: 'j' })[0], /the state of the run could not be read/);
  assert.equal(PAGE_BREAK.length, 1);
  // the journal is asked with one command form
  assert.equal(journalText('/p', 'show', { run: (_, args) => ({ status: 0, stdout: `${args.slice(1).join(' ')}\n` }) }), 'journal show --project /p');
});

test('the orders are for the session: each command stands in an order to run it, none is handed to the owner', () => {
  const head = leadHead({ attended: ['3'], deploys: true, journal: true });
  for (const l of head.split('\n').filter((x) => /\/turbo-|turbo-run/.test(x))) assert.doesNotMatch(l, /(?:the owner|the user|they|them) (?:to )?(?:types?|runs?)\b(?! no)/i, l);
  assert.match(head, /never theirs to type/);
});

test('a session opened in the folder of a led project\'s slots gets one line with the folder to open; a slot, another project\'s slots and any other folder get none', () => {
  const root = led();
  const dir = tmpDir('app.turbo');
  const slot = path.join(dir, 'lane-1');
  fs.mkdirSync(path.join(slot, '.git'), { recursive: true });
  fs.writeFileSync(slotRecordFile(slot), JSON.stringify({ v: 1, k: 1, path: slot, control: root, job: null }));
  const line = `gsd-turbo: this folder only holds turbo's working copies of the project in ${root}. Nothing is led from here: tell the user so in one sentence of their language, ask them to open Claude Code in that folder instead, and do nothing else.\n`;
  assert.equal(start(dir), line);
  assert.equal(start(tmpDir('elsewhere'), {}, ['--project', dir]), line, 'as the mod calls it');
  assert.equal(start(dir, { TURBO_LANE: '1' }), '');
  fs.mkdirSync(path.join(slot, '.planning'), { recursive: true });
  assert.equal(start(slot), '', 'a slot itself stays silent');
  fs.writeFileSync(path.join(root, '.planning', 'turbo', 'config.json'), '{}');
  assert.equal(start(dir), '', 'the project is not led');
  assert.equal(start(tmpDir('plain')), '');
});

test('a project set up before the way full hears of it once, changes nothing by itself, and not at all once somebody chose there', () => {
  const root = led({});
  const cfg = path.join(root, '.planning', 'turbo', 'config.json');
  const before = '{\n  "max_lanes": 2\n}\n';
  fs.writeFileSync(cfg, before);
  const run = path.join(root, '.planning', 'turbo', 'run');
  fs.mkdirSync(run, { recursive: true });
  fs.writeFileSync(path.join(run, 'p1.json'), '{}');
  assert.equal(untoldOfFull(root), true);
  const first = start(root);
  assert.ok(first.startsWith(`${SESSION_START_HEAD}\n\n${NEW_WAY}\n\n# turbo brief: `), first.slice(0, 900));
  const second = start(root);
  assert.ok(second.startsWith(`${SESSION_START_HEAD}\n\n# turbo brief: `));
  assert.equal(fs.readFileSync(cfg, 'utf8'), before);
  assert.equal(untoldOfFull(root), false);
  // a config that names lead is no old one; neither is a project where turbo never ran
  const now = led({});
  fs.mkdirSync(path.join(now, '.planning', 'turbo', 'run'), { recursive: true });
  assert.equal(untoldOfFull(now), false);
  const bare = led({});
  fs.writeFileSync(path.join(bare, '.planning', 'turbo', 'config.json'), before);
  assert.equal(untoldOfFull(bare), false);
  // whoever kept or chose a way with this version has seen it
  fs.mkdirSync(path.join(bare, '.planning', 'turbo', 'run'), { recursive: true });
  assert.equal(untoldOfFull(bare), true);
  const keep = spawnSync(process.execPath, [BIN, 'config', 'keep', '--yes'], { cwd: bare, encoding: 'utf8', windowsHide: true, env: { ...process.env, TURBO_LANE: '', TURBO_BUILD_LANE: '' } });
  assert.equal(keep.status, 0, keep.stderr);
  assert.equal(untoldOfFull(bare), false);
  // /turbo-update told of it and notes that
  fs.rmSync(path.join(bare, '.planning', 'turbo', 'run', 'full-told.json'));
  const told = () => spawnSync(process.execPath, [BIN, 'config', 'told'], { cwd: bare, encoding: 'utf8', windowsHide: true, env: { ...process.env, TURBO_LANE: '', TURBO_BUILD_LANE: '' } }).stdout;
  assert.match(told(), /^noted: /);
  assert.equal(untoldOfFull(bare), false);
  assert.match(told(), /^nothing to note: /);
});

test('whose stop it was: the user\'s is said in status and on the page, and nobody is told to start again; the leading session\'s own stop says that; without lead nothing of it', () => {
  // a claude with no session, first on the PATH: stop asks it, and a machine may have none
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const bin = tmpDir('bin');
  const none = "console.log(process.argv[2] === 'agents' ? '[]' : '2.1.291 (Claude Code)');\n";
  fs.writeFileSync(path.join(bin, 'claude-fake.cjs'), none);
  fs.writeFileSync(path.join(bin, 'claude.cmd'), '@"%dp0%\\claude-fake.cjs" %*\r\n');
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node\n${none}`, { mode: 0o755 });
  const run = (root, args) => {
    const r = spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 120000, env: { ...process.env, TURBO_LANE: '', TURBO_BUILD_LANE: '', CLAUDE_CONFIG_DIR: tmpDir('home'), [pathKey]: `${bin}${path.delimiter}${process.env[pathKey]}` } });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const stopped = (over, args) => {
    const root = led(over);
    const dir = path.join(root, '.planning', 'turbo', 'run');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'supervisor.json'), JSON.stringify({ pid: null, updatedAt: '2026-01-05T10:00:00.000Z', lane: null }));
    const r = run(root, ['stop', ...args]);
    assert.equal(r.code, 0, r.err);
    return root;
  };
  const user = stopped({ lead: true }, []);
  assert.match(run(user, ['status']).out, /^stopped at the user's word at \d{4}-.*: it starts again when the user says so$/m);
  assert.equal(JSON.parse(run(user, ['brief', '--json']).out).stoppedByUser, true);
  assert.deepEqual(nextSteps({ supervisor: { running: false }, phases: [{ number: '3' }], stoppedByUser: true }), ['the user stopped the run: start it only when they say so']);
  const agent = stopped({ lead: true, lang: 'ru' }, ['--by', 'agent']);
  assert.match(run(agent, ['status']).out, /^остановлено Claude в .* для своей работы: он сам запустит снова$/m);
  assert.equal(JSON.parse(run(agent, ['brief', '--json']).out).stoppedByUser, undefined);
  assert.doesNotMatch(run(stopped({}, []), ['status']).out, /stopped/);
  assert.equal(run(agent, ['stop', '--by', 'me']).code, 2);
});
