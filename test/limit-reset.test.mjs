import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers/tmp.mjs';
import { limitResetAfter, limitResetAt, limitResetFile, limitWaiting, runLimitResetCommand, writeLimitReset } from '../lib/limit-reset.mjs';
import { runDir, locksDir } from '../lib/paths.mjs';

// #35 (turbo 0.11.10; journal 2026-12-05 02:55Z): a usage-limit wait could not be ended before the time Claude Code
// named, though the owner had renewed the limit. turbo-run limit-reset is the owner's word: run/limit-reset.json { at }.
const T0 = Date.parse('2026-12-05T02:43:00.000Z');
const iso = (ms) => new Date(ms).toISOString();

function project() {
  const root = tmpDir('limit-reset');
  fs.mkdirSync(runDir(root), { recursive: true });
  return root;
}
// A build of phase <phase> whose runner runs (this process, a fresh beat) or ran (a pid that is gone), with its waits.
function build(root, phase, limitWaits, { alive = true } = {}) {
  fs.writeFileSync(path.join(runDir(root), `build-p${phase}.json`), JSON.stringify({ v: 1, phase, slices: {}, order: [], edges: [], steps: {}, step: 'build', limitWaits }));
  fs.mkdirSync(locksDir(root), { recursive: true });
  const stamp = new Date().toISOString();
  fs.writeFileSync(path.join(locksDir(root), `build-run-p${phase}.json`), JSON.stringify({ pid: alive ? process.pid : 999999, token: 't', startedAt: stamp, beat: stamp }));
}
const writeSup = (root, sup) => fs.writeFileSync(path.join(runDir(root), 'supervisor.json'), JSON.stringify(sup));

test('the owner\'s word ends only a wait that began before it: a word from before the wait, from the future, or unreadable is none', () => {
  const root = project();
  assert.equal(limitResetAt(root), null);
  assert.equal(limitResetAfter(root, T0, T0 + 60000), null, 'no word');
  assert.deepEqual(writeLimitReset(root, new Date(T0 + 30000)), { at: iso(T0 + 30000) });
  assert.equal(path.basename(limitResetFile(root)), 'limit-reset.json');
  assert.equal(limitResetAt(root), T0 + 30000);
  assert.equal(limitResetAfter(root, T0, T0 + 60000), T0 + 30000, 'the wait began before the word');
  assert.equal(limitResetAfter(root, T0 + 30000, T0 + 60000), null, 'a word at the same moment as the wait is not after it');
  assert.equal(limitResetAfter(root, T0 + 45000, T0 + 60000), null, 'a word from before the wait began cancels nothing');
  assert.equal(limitResetAfter(root, T0, T0 + 10000), null, 'a word dated after now (a clock moved) is none yet');
  fs.writeFileSync(limitResetFile(root), '{"at": "not a time"}');
  assert.equal(limitResetAfter(root, T0, T0 + 60000), null, 'no time');
  fs.writeFileSync(limitResetFile(root), '\0\0\0');
  assert.equal(limitResetAfter(root, T0, T0 + 60000), null, 'unreadable');
});

test('what waits: the build waits of a build that runs, the lane waits of a supervisor that runs; ended waits and dead processes are none', () => {
  const root = project();
  const now = Date.now();
  const ahead = iso(now + 3600000);
  assert.deepEqual(limitWaiting(root, { now: new Date(now) }), []);
  build(root, '5', { 'slice 05-02': ahead, 'step review': iso(now - 1000) });
  build(root, '6', { 'slice 06-01': ahead }, { alive: false });
  const lane = (key, phase, job, sessionId, limit) => ({ key, job, phase, slot: 1, slotPath: root, sessionId, launchedAt: iso(now - 60000), restarts: 0, notified: {}, ...(limit ? { limit } : {}) });
  writeSup(root, {
    pid: process.pid, updatedAt: iso(now), lanes: {
      7: lane('7', '7', 'phase', 'abc777', { id: 'abc777', waits: 1, resets: '11am (UTC)', until: ahead, at: iso(now - 60000) }),
      8: lane('8', '8', 'phase', 'abc888', { id: 'abc000', waits: 1, resets: '11am (UTC)', until: ahead, at: iso(now - 60000) }),
      'prep-9': lane('prep-9', '9', 'prep', 'abc999', { id: 'abc999', waits: 1, resets: null, until: iso(now - 1000), at: iso(now - 60000) }),
    },
  });
  const waits = limitWaiting(root, { now: new Date(now), supervisorAlive: () => true });
  assert.deepEqual(waits.map((w) => [w.kind, w.what, w.until]), [
    ['build', 'phase 5 build, slice 05-02', ahead],
    ['lane', 'lane 7 (phase 7), session abc777', ahead],
  ], 'a build that is gone waits for nothing (its resume drops the waits), nor a wait of another session or one over');
  assert.deepEqual(limitWaiting(root, { now: new Date(now), supervisorAlive: () => false }).map((w) => w.kind), ['build'], 'no supervisor runs: no lane waits (a start relaunches its session)');
});

test('limit-reset with nothing waiting says so and writes no word; with waits it names each, records the word and says what follows', () => {
  const root = project();
  const now = Date.now();
  const lines = [];
  const out = (l) => lines.push(l);
  assert.equal(runLimitResetCommand({ root, out, now: new Date(now), supervisorAlive: () => true }), 0);
  assert.deepEqual(lines, ['no session waits for the usage limit']);
  assert.equal(fs.existsSync(limitResetFile(root)), false, 'no word');
  const ahead = iso(now + 3600000);
  build(root, '5', { 'slice 05-02': ahead });
  writeSup(root, { pid: process.pid, updatedAt: iso(now), lane: { phase: '7', sessionId: 'abc777', launchedAt: iso(now - 60000), limit: { id: 'abc777', waits: 2, resets: 'Dec 5, 11am (UTC)', until: ahead, at: iso(now - 60000) } } });
  lines.length = 0;
  assert.equal(runLimitResetCommand({ root, out, now: new Date(now), supervisorAlive: () => true }), 0);
  assert.equal(limitResetAt(root), now);
  assert.deepEqual(lines, [
    `phase 5 build, slice 05-02: waited until ${ahead}; its session goes on within a few seconds`,
    `lane 7 (phase 7), session abc777: waited until ${ahead}; its session goes on at the supervisor's next check`,
    "recorded: the account's usage limit has reset. A session the limit still stops waits again.",
  ]);
});
