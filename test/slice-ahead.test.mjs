import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { claudeHome, claudeShim } from './helpers/build-fake.mjs';
import { CONTEXT, PLAN, PLANS, READY_FIELDS, REL, aheadRig, plan } from './helpers/slice-ahead.mjs';
import { gitIn } from './helpers/slots.mjs';
import { tmpDir, tmpGitRepo } from './helpers/tmp.mjs';
// the installed GSD, looked up (at import) before CLAUDE_CONFIG_DIR is redirected
import { NO_REAL_GSD, REAL_CORE } from './helpers/real-gsd.mjs';
import { writeAttend } from '../lib/attend.mjs';
import { RUNNER_BEAT_MS, processAlive } from '../lib/build-lane.mjs';
import { buildStateFile } from '../lib/build-queue.mjs';
import { readJson, writeJsonAtomic } from '../lib/fsx.mjs';
import { sessionSettings } from '../lib/headless.mjs';
import { laneTmpBase } from '../lib/lane-tmp.mjs';
import { runDir } from '../lib/paths.mjs';
import { aheadAlive, aheadFile, aheadKey, aheadNow, aheadRunner, aheadWorktree, dropAhead, filesRead, launchAhead, readAhead, startAhead, sweepAhead } from '../lib/slice-ahead.mjs';

// The plans of the next phase written while the running one is checked, by a process of their own
// (test/helpers/slice-ahead.mjs); what the phase does with them: test/slice-ahead-take.test.mjs, slice-ahead-drop.

const H = claudeHome();
after(() => H.restore());

test('the plans are written on the running phase\'s code with the main branch\'s own planning files, kept beside the run and committed nowhere; the phase takes them without a session', async (t) => {
  const h = await aheadRig(t);
  // on main only: what the phase's prep brought after phase 4 began
  h.write(CONTEXT, `${h.read(CONTEXT)}\nFrom the prep.\n`);
  h.commit('docs(05): prep');
  const seen = [];
  const { runSession } = h.deps;
  h.deps.runSession = (o) => {
    const at = (f) => fs.readFileSync(path.join(o.cwd, ...f.split('/')), 'utf8');
    seen.push({ cwd: o.cwd, code: at('src/n.js'), context: at(CONTEXT), head: gitIn(o.cwd, 'rev-parse', 'HEAD'), branch: gitIn(o.cwd, 'branch', '--show-current'), state: readAhead(h.root, '5').state, now: aheadNow(h.root) });
    return runSession(o);
  };
  await h.ready();
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0].cwd, seen[0].code, seen[0].head, seen[0].branch], [aheadWorktree(h.root, '5'), 'module.exports = 4;\n', h.sha, '']);
  assert.match(seen[0].context, /From the prep\./);
  assert.deepEqual([seen[0].state, seen[0].now], ['running', { phase: '5', asked: false }]);
  const rec = readAhead(h.root, '5');
  assert.deepEqual([rec.state, rec.pid, rec.plans.map((p) => p.file), rec.from], ['ready', null, ['05-01-PLAN.md', '05-02-PLAN.md', '05-03-PLAN.md'], { phase: '4', root: h.lane, sha: h.sha }]);
  assert.deepEqual(Object.keys(rec).sort(), READY_FIELDS);
  assert.equal(aheadNow(h.root), null, 'a ready one says nothing');
  assert.equal(fs.existsSync(aheadWorktree(h.root, '5')), false);
  assert.equal(fs.existsSync(buildStateFile(runDir(h.root), '5')), false, 'phase 5 has not begun');
  assert.equal(h.git('ls-files', '--', REL), CONTEXT, 'no plan on main');
  assert.equal(gitIn(h.lane, 'log', '--all', '--format=%s', '--', `${REL}/*-PLAN.md`), '');
  assert.deepEqual(h.costs(), []);

  h.merge();
  const p = await h.phase5({ k: 2, before: true });
  assert.equal(await p.slice(), 'done');
  assert.equal(h.slicers(), 1, 'no session of its own');
  assert.equal(p.log()[0], 'docs(phase-5): slice plans');
  assert.equal(p.read(PLAN(1)), PLANS[PLAN(1)]);
  assert.equal(h.git('ls-files', '--', REL), CONTEXT, 'still none on main: they are on phase 5\'s own branch');
  assert.deepEqual(Object.keys(p.ctx.state.slices), ['05-01', '05-02', '05-03']);
  assert.deepEqual([p.ctx.state.ahead.sha, p.ctx.state.ahead.changed, p.ctx.state.ahead.revised], [h.sha, {}, []]);
  assert.deepEqual(h.costs(), ['slice'], 'the phase\'s own slice step paid for it');
  assert.match(h.log(), /takes its work plan made ahead on phase 4's code at [0-9a-f]{7}: 3 plans, 0 brought up to date, 0 whose builder is told/);
  assert.equal(gitIn(p.slot, 'status', '--porcelain'), '');
  h.gone();
});

test('the supervisor\'s own child: a detached process that says its pid, writes to a log of its own and leaves the record ready', async (t) => {
  const h = await aheadRig(t, { script: { slicers: [{ delayMs: 500 }] } });
  const key = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const saved = process.env[key];
  process.env[key] = `${claudeShim(path.dirname(h.a.act))}${path.delimiter}${saved}`;
  t.after(() => { process.env[key] = saved; });
  startAhead(h.root, { phase: '5', from: { phase: '4', root: h.lane } }, { log: (l) => h.lines.push(l) });
  assert.equal(aheadAlive(h.root, readAhead(h.root, '5')), true, 'before it says its pid too');
  const log = path.join(h.root, '.planning', 'turbo', 'logs', 'ahead-p5.log');
  h.log = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');
  await h.until(() => Boolean(readAhead(h.root, '5').pid));
  assert.notEqual(readAhead(h.root, '5').pid, process.pid);
  await h.until(() => !['running', 'asked'].includes(readAhead(h.root, '5').state));
  assert.equal(readAhead(h.root, '5').state, 'ready', h.log());
  // the process gives its runner file back first and says its last line after that (runAheadCommand): the line is waited for
  await h.until(() => /phase 5: slicing ahead: ready/.test(h.log()));
  assert.equal(fs.existsSync(aheadRunner(h.root, '5')), false);
  assert.equal(fs.existsSync(aheadWorktree(h.root, '5')), false);
  assert.match(fs.readFileSync(path.join(path.dirname(log), 'supervisor.log'), 'utf8'), /phase 5 ahead: its work plan is ready \(3 plans, on phase 4's code at [0-9a-f]{7}\)/);
});

test('with the installed GSD: its checks read the worktree\'s own planning files, and the plans are taken', { skip: NO_REAL_GSD }, async (t) => {
  const h = await aheadRig(t, { core: REAL_CORE });
  // a check that read the slot instead would find no plans, and other requirements
  h.write('.planning/REQUIREMENTS.md', h.read('.planning/REQUIREMENTS.md').replace('greet works', 'greet works at last'));
  h.commit('docs: requirements');
  await h.ready();
  h.merge({ 'src/x.js': 'module.exports = 41;\n' });
  const p = await h.phase5({ before: true });
  assert.equal(await p.slice(), 'done', h.log());
  assert.equal(h.slicers(), 1, h.log());
  assert.deepEqual(Object.keys(p.ctx.state.slices), ['05-01', '05-02', '05-03']);
});

// #68
test('an API that cannot be reached stops the slicer the same way, and the reason says so', async (t) => {
  const h = await aheadRig(t, { script: { slicers: [{ answer: { result: 'API Error: Unable to connect to API (ENOTFOUND)', isError: true, exitCode: 1 } }] } });
  h.start();
  assert.deepEqual(await h.ahead(), { outcome: 'failed', why: 'its slicer could not reach the API: API Error: Unable to connect to API (ENOTFOUND)' });
});

test('the account\'s limit stops the slicer: it ends at once and never waits; what is left keeps a second try away until the phase begins', async (t) => {
  const h = await aheadRig(t, { script: { slicers: [{ answer: { result: "You've hit your 5-hour limit · resets 1:20am (Asia/Bangkok)", isError: true, exitCode: 1 } }] } });
  h.start();
  assert.deepEqual(await h.ahead(), { outcome: 'failed', why: 'the account\'s usage limit stopped its slicer' });
  assert.equal(readAhead(h.root, '5').state, 'failed');
  assert.equal(aheadNow(h.root), null);
  assert.deepEqual(h.costs(), ['slice-ahead']);
  assert.deepEqual(await h.ahead(), { outcome: 'none', why: 'no record of the supervisor asks for it' });
  h.merge();
  const p = await h.phase5();
  assert.equal(await p.slice(), 'done');
  assert.equal(h.slicers(), 2);
  assert.equal(h.log().match(/thrown away/g).length, 1, 'said once');
  h.gone();
});

test('plans the check refuses after one revision are thrown away; a revision that mends them is not; the owner takes the phase over: nothing is left ready', async (t) => {
  const bad = { ...PLANS, [PLAN(3)]: plan(3, 'c', { tasks: 6 }) };
  const h = await aheadRig(t, { script: { plans: bad } });
  h.start();
  assert.deepEqual(await h.ahead(), { outcome: 'failed', why: 'the code check finds problems in its plans: 05-03 tasks' });
  assert.equal(h.slicers(), 2);
  dropAhead(h.root, '5', 'again');
  h.gone();
  const { resumeSession } = h.deps;
  h.deps.resumeSession = (...a) => {
    h.a.set({ plans: PLANS });
    return resumeSession(...a);
  };
  h.a.set({ plans: bad });
  await h.ready();
  dropAhead(h.root, '5', 'again');
  h.start();
  writeAttend(h.root, '5');
  assert.deepEqual(await h.ahead(), { outcome: 'failed', why: 'the owner took the phase over' });
  assert.equal(h.slicers(), 4, 'no session was begun');
  // thrown away before the process was up: it finds no record of its own
  dropAhead(h.root, '5', 'again');
  h.start();
  dropAhead(h.root, '5', 'the run was stopped');
  assert.deepEqual(await h.ahead(), { outcome: 'none', why: 'no record of the supervisor asks for it' });
  h.gone();
});

// A record of phase 5 at work in a repository, its process as given, its beat this old.
function atWork(root, { pid, beatAgoMs = 0, startedAt = new Date(Date.now() - 20 * 60000).toISOString() }) {
  const beat = new Date(Date.now() - beatAgoMs).toISOString();
  writeJsonAtomic(aheadRunner(root, '5'), { pid, token: 'x', startedAt, beat });
  writeJsonAtomic(aheadFile(root, '5'), { v: 1, phase: '5', from: { phase: '4', sha: 'a'.repeat(40), root }, state: 'running', pid, startedAt, at: startedAt, asked: [], spent: [] });
  return readAhead(root, '5');
}

test('after a sleep of the machine: a live process under an old beat counts as alive until its next beat is due and half of one more; a dead one never', () => {
  const root = tmpGitRepo();
  const rec = atWork(root, { pid: 4242, beatAgoMs: 6 * 60000 });
  const now = Date.now();
  const at = (ms, alive = () => true) => aheadAlive(root, rec, { now: now + ms, alive });
  assert.equal(at(0, () => false), false);
  assert.deepEqual([at(0), at(RUNNER_BEAT_MS), at(1.4 * RUNNER_BEAT_MS), at(1.6 * RUNNER_BEAT_MS)], [true, true, true, false]);
  // its beat came: alive as ever, and a later old one has its own time
  atWork(root, { pid: 4242, beatAgoMs: -2 * RUNNER_BEAT_MS });
  assert.equal(at(2 * RUNNER_BEAT_MS), true);
  atWork(root, { pid: 4242, beatAgoMs: 7 * 60000 });
  assert.equal(at(3 * RUNNER_BEAT_MS), true);
});

test('thrown away under an old beat: its process is ended when it is the very one the record was started with, never another one that has its pid', async (t) => {
  const root = tmpGitRepo();
  const startedAt = new Date(Date.now() - 20 * 60000).toISOString();
  // the command line the supervisor starts it with
  const said = path.join(tmpDir('argv'), 'argv.cjs');
  fs.writeFileSync(said, "require('fs').writeFileSync(__filename + '.json', JSON.stringify(process.argv.slice(2)));\n");
  launchAhead({ root, phase: '5', startedAt, script: said });
  for (let i = 0; i < 500 && !readJson(`${said}.json`, null); i++) await new Promise((resolve) => { setTimeout(resolve, 20); });
  const argv = readJson(`${said}.json`, null);
  assert.deepEqual(argv, ['slice-ahead', '5', '--started', startedAt, '--project', root]);
  const process5 = (args) => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', ...args], { stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32' });
    t.after(() => { try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ } });
    return child.pid;
  };
  const lines = [];
  for (const [args, ended] of [[argv, true], [['slice-ahead', '5', '--started', '2026-01-01T00:00:00.000Z', '--project', root], false], [[], false]]) {
    const pid = process5(args);
    atWork(root, { pid, beatAgoMs: 6 * 60000, startedAt });
    dropAhead(root, '5', 'its process ended before the plans were ready', { keep: true, log: (l) => lines.push(l) });
    assert.equal(processAlive(pid), !ended, args.join(' '));
    assert.equal(readAhead(root, '5').state, 'failed');
  }
  assert.ok(!lines.some((l) => l.startsWith('warn:')), lines.join('\n'));
});

test('the settings and the temporary folder of a session that was killed go with what is thrown away, or with the next sweep; one at work keeps them', () => {
  const root = tmpGitRepo();
  const files = () => fs.readdirSync(laneTmpBase(root)).sort();
  const settings = () => sessionSettings({ root, key: aheadKey('5'), cwd: root, controlRoot: root });
  settings();
  assert.deepEqual(files(), ['p5-slice-ahead', 'p5-slice-ahead.settings.json']);
  atWork(root, { pid: process.pid });
  sweepAhead(root);
  assert.equal(files().length, 2, 'at work');
  atWork(root, { pid: 2 ** 30 });
  dropAhead(root, '5', 'the run was stopped');
  assert.deepEqual(files(), []);
  settings();
  sessionSettings({ root, key: '5-01', cwd: root, controlRoot: root });
  sweepAhead(root);
  assert.deepEqual(files(), ['p5-01', 'p5-01.settings.json'], 'a builder\'s are not the sweep\'s');
});

test('filesRead: the project files a session opened, from its transcript', () => {
  const dir = tmpDir('read');
  const file = path.join(dir, 's.jsonl');
  const use = (name, input) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }, { type: 'tool_use', name, input }] } });
  fs.writeFileSync(file, [use('Read', { file_path: path.join(dir, 'src', 'a.js') }), use('Read', { file_path: 'src/b.js' }), use('Edit', { file_path: 'src/c.js' }), use('Read', { file_path: path.join(dir, '..', 'other.js') }), '{"tool_use" torn', ''].join('\n'));
  assert.deepEqual(filesRead(file, dir), ['src/a.js', 'src/b.js']);
  assert.deepEqual(filesRead(path.join(dir, 'none.jsonl'), dir), []);
});
