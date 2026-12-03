import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpDir } from './helpers/tmp.mjs';
import { ISOLATED } from './helpers/slots.mjs';

// #19, #26: lanes.env (per slot) and lanes.preflight (the services the tests need), and where they reach.

const CLI = path.resolve('bin/turbo-run.mjs');

// A project with only a turbo config (no git, no GSD): enough for the commands that check the config first.
function bare(config) {
  const root = tmpDir('lane-env');
  fs.mkdirSync(path.join(root, '.planning', 'turbo'), { recursive: true });
  fs.writeFileSync(path.join(root, '.planning', 'turbo', 'config.json'), JSON.stringify(config));
  return root;
}
const cli = (root, ...args) => spawnSync(process.execPath, [CLI, ...args], { cwd: root, env: { ...ISOLATED, CLAUDE_CONFIG_DIR: tmpDir('lane-env-home') }, encoding: 'utf8', windowsHide: true });

test('start and status stop with one line on a malformed lanes.env or lanes.preflight; nothing is started', () => {
  for (const [lanes, line] of [
    [{ env: { TURBO_LANE: '0' } }, /^invalid turbo config lanes\.env\.TURBO_LANE: is set by turbo or Claude Code itself/],
    [{ preflight: { command: 'x', timeout: 5 } }, /^invalid turbo config lanes\.preflight\.timeout: unknown key/],
  ]) {
    const root = bare({ lanes });
    for (const cmd of ['start', 'status']) {
      const r = cli(root, cmd);
      assert.equal(r.status, 1, `${cmd}: ${r.stdout}`);
      assert.match(r.stderr, line, cmd);
      assert.equal(r.stderr.trim().split(/\r?\n/).length, 1, r.stderr);
    }
    assert.equal(fs.existsSync(path.join(root, '.planning', 'turbo', 'logs')), false, 'no daemon was spawned');
  }
});
