import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { agreeHere, agreedHere, loadConfig } from '../lib/config.mjs';
import { yesFile } from '../lib/agreed.mjs';
import { asksHere, deploysItself, leads } from '../lib/lead.mjs';
import './helpers/agree.mjs'; // a throwaway Claude home, this process's and the commands'
import { ISOLATED, gitIn, mainProject } from './helpers/slots.mjs';
import { tmpDir } from './helpers/tmp.mjs';

// v0.13.0: who leads a project and whether they may deploy is a person's yes on their computer. The config travels with
// git, the yes does not: a clone, another computer and a git worktree of the project have none.
const BIN = path.resolve('bin/turbo-run.mjs');
const cli = (cwd, args, env = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: 120000, env: { ...ISOLATED, TURBO_LANE: '', TURBO_BUILD_LANE: '', CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, HOME: tmpDir('h'), ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const config = (root) => JSON.parse(fs.readFileSync(path.join(root, '.planning', 'turbo', 'config.json'), 'utf8'));
const marked = (root) => agreedHere(root);

// A project somebody set up and said yes to, deploys included, and a clone of it as another person has it.
function yesAndClone() {
  const p = mainProject({ ignore: ['node_modules'] });
  const yes = cli(p.root, ['config', 'apply', 'full', '--without', 'github', '--deploy', '--yes']);
  assert.equal(yes.code, 0, yes.err);
  gitIn(p.root, 'add', '-A');
  gitIn(p.root, 'commit', '-qm', 'turbo');
  const clone = path.join(tmpDir('clone'), 'app');
  gitIn(p.root, 'clone', '-q', p.root, clone);
  return { ...p, clone };
}

test('the yes stays on the computer it was given on: a clone and a git worktree have the same config and no leader, no leave to deploy and a silent session start', () => {
  const { root, clone } = yesAndClone();
  assert.deepEqual([config(root).lead, config(root).way_deploy, marked(root)], [true, true, { deploy: true }]);
  assert.deepEqual([leads(loadConfig(root)), deploysItself(loadConfig(root)), asksHere(root)], [true, true, false]);
  assert.match(cli(root, ['brief', '--session-start']).out, /YOU LEAD THIS PROJECT[\s\S]*Deploys are yours/);
  assert.deepEqual([config(clone).lead, config(clone).way_deploy, marked(clone)], [true, true, null]);
  assert.deepEqual([leads(loadConfig(clone)), deploysItself(loadConfig(clone)), asksHere(clone)], [false, false, true]);
  const tree = path.join(tmpDir('tree'), 'wt');
  gitIn(root, 'worktree', 'add', '-q', tree, '-b', 'side');
  for (const at of [clone, tree]) {
    const r = cli(at, ['brief', '--session-start']);
    assert.deepEqual([r.code, r.out], [0, ''], at);
  }
  const shown = JSON.parse(cli(clone, ['config', 'show', '--json']).out);
  assert.deepEqual([shown.lead, shown.asksHere, shown.deploysItself, shown.way], [false, true, false, 'full']);
  assert.match(cli(clone, ['config', 'show']).out, /nobody has agreed to that on this computer yet/);
  // a run of the project here, without the yes to being led, has the page of a project nobody leads
  fs.mkdirSync(path.join(clone, '.planning', 'turbo', 'run'), { recursive: true });
  fs.writeFileSync(path.join(clone, '.planning', 'turbo', 'run', 'supervisor.json'), '{}');
  assert.match(cli(clone, ['brief', '--session-start']).out, /^gsd-turbo shows this page at each session start: .*information, not a request/);
});

test('in a clone nothing starts before the person there has seen the screen; their own yes, without a leave to deploy, is theirs alone and changes no file of the project', () => {
  const { clone } = yesAndClone();
  const refused = cli(clone, ['start']);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /^nothing was started: .*nobody has agreed to that on this computer yet\. Show the user the screen first/);
  const keep = cli(clone, ['config', 'keep', '--yes']);
  assert.deepEqual([keep.code, /show the screen first/.test(keep.err)], [1, true]);
  assert.equal(cli(clone, ['config', 'folder', '--yes']).code, 1, 'no leave for the folder before the yes');
  assert.equal(cli(clone, ['config', 'offer']).code, 0);
  assert.equal(marked(clone), null, 'a look is no yes');
  // the way as the project has it, said yes to without a word about deploys: the other person's leave is not taken over
  const yes = cli(clone, ['config', 'apply', 'full', '--without', 'github', '--no-folder', '--yes']);
  assert.equal(yes.code, 0, yes.err);
  assert.deepEqual(marked(clone), { deploy: false });
  assert.match(yes.out, /asks you each time before it puts the project there/);
  assert.deepEqual([leads(loadConfig(clone)), deploysItself(loadConfig(clone))], [true, false]);
  assert.equal(gitIn(clone, 'status', '--porcelain'), '');
  assert.equal(cli(clone, ['config', 'apply', 'full', '--without', 'github', '--deploy', '--no-folder', '--yes']).code, 0);
  assert.equal(deploysItself(loadConfig(clone)), true);
  assert.equal(cli(clone, ['config', 'apply', 'standard', '--yes']).code, 0);
  assert.deepEqual([marked(clone), config(clone).lead], [null, false], 'another way ends the yes');
});

test('the set-up of a new project is a yes to being led and to nothing else; a damaged mark is none; no lane writes any of it', () => {
  const root = mainProject({ ignore: ['node_modules'] }).root;
  fs.rmSync(path.join(root, '.planning', 'turbo'), { recursive: true });
  const r = cli(root, ['init']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([marked(root), leads(loadConfig(root)), deploysItself(loadConfig(root))], [{ deploy: false }, true, false]);
  const file = yesFile(root);
  assert.ok(path.relative(root, file).startsWith('..') || path.isAbsolute(path.relative(root, file)), 'outside the project');
  for (const text of ['', '\0\0\0', '[]', JSON.stringify({ root, lead: { deploy: 'yes' } })]) {
    fs.writeFileSync(file, text);
    assert.equal(deploysItself(loadConfig(root)), false, JSON.stringify(text));
  }
  fs.writeFileSync(file, '');
  assert.equal(asksHere(root), false, 'the one the project keeps still holds');
  fs.writeFileSync(path.join(root, '.planning', 'turbo', 'run', 'lead.json'), '\0\0');
  assert.equal(asksHere(root), true, 'both damaged');
  agreeHere(root);
  for (const env of [{ TURBO_LANE: '1' }, { TURBO_BUILD_LANE: '1' }]) {
    const lane = cli(root, ['config', 'folder', '--yes'], env);
    assert.notEqual(lane.code, 0);
    assert.match(lane.err, /refused: config folder/);
  }
  assert.ok(!fs.existsSync(path.join(root, '.claude', 'settings.local.json')));
});
