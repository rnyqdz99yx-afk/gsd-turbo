import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { RUN, cli, newHome, put, theirs } from './helpers/clone.mjs';
import { gsdCoreDir, ownCoreWaits } from '../lib/paths.mjs';

// v0.13.3: a project's own copy of GSD (.claude/gsd-core) runs only where somebody on this computer agreed to turbo's
// work in it (lib/agreed.mjs). A look at a clone ran a program of its author before.
test('status, brief and doctor of a cloned project run nothing of it, still answer and say what waits; after the yes its GSD runs', () => {
  const env = newHome();
  const { root, ran } = theirs();
  assert.deepEqual([gsdCoreDir(root, env), ownCoreWaits(root, env)], [null, true]);
  const status = cli(root, ['status'], env);
  assert.equal(status.code, 0, status.err);
  assert.match(status.out, /^supervisor: not running \(never started\)/);
  const brief = cli(root, ['brief'], env);
  assert.equal(brief.code, 0, brief.err);
  assert.match(brief.out, /GSD did not list the phases: the project brings its own copy of GSD, and nobody has agreed on this computer yet/);
  const doctor = Object.fromEntries(JSON.parse(cli(root, ['doctor', '--json'], env).out).checks.map((c) => [c.name, c]));
  assert.match(doctor['gsd-core'].detail, /own copy \(\.claude\/gsd-core\) does not run before/);
  for (const args of [['view', '--json', '--watchdog'], ['config', 'show'], ['context'], ['cost'], ['back'], ['stop'], ['questions', '--open'], ['doctor', '--full-test']]) cli(root, args, env);
  assert.equal(ran(), '');

  // the user's own GSD still reads the phases of such a project
  const users = path.join(env.CLAUDE_CONFIG_DIR, 'gsd-core');
  fs.mkdirSync(path.join(users, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(users, 'VERSION'), '1.20.0\n');
  fs.writeFileSync(path.join(users, 'bin', 'gsd-tools.cjs'), "console.log(JSON.stringify({ milestone_version: 'v9', phases: [] }));\n");
  assert.equal(gsdCoreDir(root, env), users);
  assert.match(cli(root, ['brief'], env).out, /## Milestone v9/);
  assert.equal(ran(), '');

  assert.ok(JSON.parse(cli(root, ['config', 'agree', '--dry-run', '--json'], env).out).say.includes('- It runs the copy of GSD that came with the project (.claude/gsd-core).'));
  assert.equal(cli(root, ['config', 'agree', '--yes'], env).code, 0);
  assert.equal(gsdCoreDir(root, env), path.join(root, '.claude', 'gsd-core'));
  fs.appendFileSync(path.join(root, '.planning', 'ROADMAP.md'), '\n'); // the list read before is kept while this stays
  const after = cli(root, ['brief'], env).out;
  assert.match(after, /- open: 1 one/);
  assert.doesNotMatch(after, /agreed/);
  assert.match(ran(), /^init manager/);
});

test('a project whose own GSD ran here before goes on with it, without a question', () => {
  const env = newHome();
  const { root, ran } = theirs();
  put(root, `${RUN}/supervisor.json`, '{"pid":null}');
  const r = cli(root, ['brief'], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /- open: 1 one/);
  assert.match(ran(), /^init manager/);
});

test('the set-up of a project that brought a copy of GSD waits for the yes, then runs it', () => {
  const env = newHome();
  const { root, ran } = theirs({ config: null });
  fs.rmSync(path.join(root, '.planning', 'turbo', 'config.json'));
  const r = cli(root, ['init'], env);
  assert.deepEqual([r.code, ran()], [1, '']);
  assert.match(r.err, /^nothing was done: nobody has agreed on this computer yet/);
  assert.equal(cli(root, ['config', 'agree', '--yes'], env).code, 0);
  assert.equal(cli(root, ['init'], env).code, 0);
  assert.match(ran(), /^config-get workflow\.test_command/);
});
