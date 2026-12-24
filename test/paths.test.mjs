import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { commitPaths } from '../lib/gates.mjs';
import { dirKey, literalPath } from '../lib/paths.mjs';
import { tmpDir, tmpGitRepo } from './helpers/tmp.mjs';

// A transcript's cwd may name a folder that no longer exists (or never did here). Its key must still match
// the key of the real folder it was in: on a Windows runner the temp path has an 8.3 short name
// (C:\Users\RUNNER~1\…) that realpath expands for existing paths only; a link in the path does the same.
test('dirKey of a missing path keys it under its nearest existing parent, through links and short names', () => {
  const base = tmpDir('dirkey');
  const real = path.join(base, 'real');
  fs.mkdirSync(real);
  const link = path.join(base, 'link');
  fs.symlinkSync(real, link, 'junction');
  assert.equal(dirKey(path.join(link, 'gone', 'deeper')), `${dirKey(real)}/gone/deeper`);
  assert.equal(dirKey(path.join(base, 'missing')), `${dirKey(base)}/missing`);
  assert.equal(dirKey(link), dirKey(real));
});

// v0.13.3: git reads app/[id].js as app/i.js too
test('a file whose name holds pattern signs is given to git as that file alone', () => {
  assert.deepEqual(['src/a.js', 'app/[id]/page.js', 'a*b', 'a?', 'a\\b', ':(exclude)x', 'a:b'].map(literalPath), ['src/a.js', ':(literal)app/[id]/page.js', ':(literal)a*b', ':(literal)a?', ':(literal)a\\b', ':(literal):(exclude)x', 'a:b']);
  const root = tmpGitRepo();
  fs.mkdirSync(path.join(root, 'app'));
  for (const f of ['[id].js', 'i.js', 'd.js']) fs.writeFileSync(path.join(root, 'app', f), 'x\n');
  assert.deepEqual(commitPaths(root, ['app/[id].js'], 'one file'), { committed: true });
  const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' });
  assert.equal(git('show', '--name-only', '--format=', 'HEAD').trim(), 'app/[id].js');
  assert.equal(git('status', '--porcelain'), '?? app/d.js\n?? app/i.js\n');
});
