import { test } from 'node:test';
import assert from 'node:assert/strict';
import { indexRepairHint } from '../lib/git-repair.mjs';

// v0.10.2 item 4: a reboot left the main checkout's .git/index as zeros; autostart refused with «index file corrupt;
// nothing was started» and never said how to repair it. Every refusal that carries git's damaged-index text now does.
test('a damaged git index gets the repair in the refusal', () => {
  for (const text of [
    'git ls-files -z failed: error: bad signature 0x00000000 fatal: index file corrupt; nothing was started',
    'fatal: index file smaller than expected',
    'error: bad index file sha1 signature',
  ]) {
    const h = indexRepairHint(text);
    assert.match(h, /git index is damaged/, text);
    assert.match(h, /mv \.git\/index \.git\/index\.bad && git reset -q/, text);
    assert.match(h, /your files stay as they are/, text);
  }
  for (const text of ['fatal: not a git repository', 'npm ci failed (exit 127)', '']) assert.equal(indexRepairHint(text), '', text);
});
