import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const s = fs.readFileSync('skills/turbo-update/SKILL.md', 'utf8').replace(/\r\n/g, '\n');
const inOrder = (text, list) => {
  let last = -1;
  for (const n of list) {
    const i = text.indexOf(n, last + 1);
    assert.ok(i > last, `in order: ${n}`);
    last = i;
  }
};
const point = (n) => s.slice(s.indexOf(`\n${n}. **`), s.indexOf(`\n${n + 1}. **`));

// Hunt of 2026-12-24: a running phase is nearly always a build, and the first stop only pauses it: it ends after its
// sessions, up to an hour later. The skill ran `update` again at once, took the refusal for another project's turbo and
// ended there: the run stood still, nothing was updated, and in a led project the stop counted as the user's own.
test('turbo-update: a stop lets a build finish its sessions first: the skill waits for it, never stops twice unasked, then updates', () => {
  const two = point(2);
  inOrder(two, ['Never stop it on your own', '`Stop it now, update, start it again`', 'stop`, once', 'Where Claude leads the project `stop --by agent`', '`the build stops after its running sessions`', '`busy` is null', 'a few minutes apart', 'Never run a second `stop` without asking', 'Only then the update command again']);
  // only what names another project or role sessions, with nothing of this project running, is another project's turbo
  inOrder(two, ['`refused: the build of phase', 'is still this project', "another project's supervisor", "another project's turbo is working"]);
});

test('turbo-update: every end after its own stop starts the run again, an update that did not come about included', () => {
  const two = point(2);
  assert.ok(!/another project's turbo[^\n]*and stop here/.test(two), 'a refusal after the stop is no end');
  inOrder(two, ['remember that you stopped the run', 'whatever becomes of the update', 'point 4 starts it again', 'go to point 4']);
  inOrder(point(4), ['Whenever you stopped the run in point 2', 'updated or not', 'the installer failed twice']);
});

// Hunt of 2026-12-24: /turbo-plan-milestone's run prepares phases and builds none; started again with a bare `start` it
// ran them for real, which nobody had asked for.
test('turbo-update: a plan-only run is started again plan-only', () => {
  inOrder(point(2), ['first line of', '`status`', '`plan only`', 'stop`, once']);
  assert.match(point(4), /`plan only`[^\n]*`start --plan-only`[^\n]*would run the phases for real/);
});
