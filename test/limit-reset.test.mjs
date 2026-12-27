import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers/tmp.mjs';
import { limitResetAfter, limitResetAt, limitResetFile, limitWaiting, runLimitResetCommand, writeLimitReset } from '../lib/limit-reset.mjs';
import { runDir, locksDir } from '../lib/paths.mjs';
import { requestResume, writeAttend } from '../lib/attend.mjs';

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
function build(root, phase, limitWaits, { alive = true, limitUnread } = {}) {
  fs.writeFileSync(path.join(runDir(root), `build-p${phase}.json`), JSON.stringify({ v: 1, phase, slices: {}, order: [], edges: [], steps: {}, step: 'build', limitWaits, limitUnread }));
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

test('what waits: the build waits of a build that runs and the lane waits of supervisor.json; ended waits, dead builds and lanes that wait for the owner are none', () => {
  const root = project();
  const now = Date.now();
  const ahead = iso(now + 3600000);
  assert.deepEqual(limitWaiting(root, { now: new Date(now) }), []);
  build(root, '5', { 'slice 05-02': ahead, 'step review': iso(now - 1000) });
  build(root, '6', { 'slice 06-01': ahead }, { alive: false });
  const wait = (id) => ({ id, waits: 1, resets: '11am (UTC)', until: ahead, at: iso(now - 60000), since: iso(now - 60000) });
  const lane = (key, phase, job, sessionId, limit, extra = {}) => ({ key, job, phase, slot: 1, slotPath: root, sessionId, launchedAt: iso(now - 60000), restarts: 0, notified: {}, ...(limit ? { limit } : {}), ...extra });
  writeSup(root, {
    pid: process.pid, updatedAt: iso(now), lanes: {
      7: lane('7', '7', 'phase', 'abc777', wait('abc777')),
      8: lane('8', '8', 'phase', 'abc888', wait('abc000')),
      'prep-9': lane('prep-9', '9', 'prep', 'abc999', { ...wait('abc999'), until: iso(now - 1000) }),
      // review of #35: lanes the supervisor never resumes for the limit; each waits for the owner
      10: lane('10', '10', 'phase', 'abc010', wait('abc010'), { halted: { why: 'failed', at: iso(now) } }),
      11: lane('11', '11', 'phase', 'abc011', wait('abc011'), { forceRelaunch: true }),
      12: lane('12', '12', 'phase', 'abc012', wait('abc012')),
      13: lane('13', '13', 'phase', 'abc013', wait('abc013')),
    },
  });
  writeAttend(root, '12');
  requestResume(root, '13');
  const waits = limitWaiting(root, { now: new Date(now), supervisorAlive: () => true });
  assert.deepEqual(waits.map((w) => [w.kind, w.what, w.until, w.running]), [
    ['build', 'phase 5 build, slice 05-02', ahead, true],
    ['lane', 'lane 7 (phase 7), session abc777', ahead, true],
  ], 'a build that is gone waits for nothing (its resume drops the waits), nor a wait of another session, one over, or a lane stopped, resumed or attended');
  // review of #35: no supervisor runs: the lane's wait is still there for the next one (a session the stop could not end keeps it)
  assert.deepEqual(limitWaiting(root, { now: new Date(now), supervisorAlive: () => false }).map((w) => [w.kind, w.running]), [['build', true], ['lane', false]]);
});

// the hostile read of 0.13.7: who ended a wait for the network read that the account's usage limit had reset
test('#68: limit-reset names a wait for the network as one, and its last line says which waits it ended', () => {
  const now = Date.now();
  const ahead = iso(now + 3600000);
  const said = ({ net, limit }) => {
    const root = project();
    const waits = { ...(net ? { 'step review': ahead } : {}), ...(limit ? { 'slice 05-02': ahead } : {}) };
    build(root, '5', waits, { limitUnread: { 'step review': 'network', 'slice 05-02': true } });
    const lane = (phase, more) => ({ phase, sessionId: `abc${phase}`, launchedAt: iso(now - 60000), limit: { id: `abc${phase}`, waits: 1, until: ahead, at: iso(now - 60000), ...more } });
    writeSup(root, { pid: process.pid, updatedAt: iso(now), lane: net ? lane('7', { kind: 'network', unread: true, from: iso(now - 60000) }) : lane('7', {}) });
    const lines = [];
    assert.equal(runLimitResetCommand({ root, out: (l) => lines.push(l), now: () => new Date(now), supervisorAlive: () => true }), 0);
    return lines;
  };
  const NET = [`phase 5 build, step review: waited for the network, until ${ahead} at the latest; its session goes on within a few seconds`, `lane 7 (phase 7), session abc7: waited for the network, until ${ahead} at the latest; its session goes on at the supervisor's next check`];
  assert.deepEqual(said({ net: true }), [...NET, 'recorded: the wait for the network is over. A session that still cannot reach the API waits again.']);
  assert.deepEqual(said({ net: true, limit: true }), [NET[0], `phase 5 build, slice 05-02: waited until ${ahead}; its session goes on within a few seconds`, NET[1], "recorded: the account's usage limit has reset, and the wait for the network is over. A session that either still stops waits again."]);
  assert.equal(said({ limit: true }).at(-1), "recorded: the account's usage limit has reset. A session the limit still stops waits again.");
});

test('limit-reset with nothing waiting says so and writes no word; with waits it names each, records the word and says what follows', () => {
  const root = project();
  const now = Date.now();
  const lines = [];
  const out = (l) => lines.push(l);
  assert.equal(runLimitResetCommand({ root, out, now: () => new Date(now), supervisorAlive: () => true }), 0);
  assert.deepEqual(lines, ['no session waits for the usage limit or for the network']);
  assert.equal(fs.existsSync(limitResetFile(root)), false, 'no word');
  const ahead = iso(now + 3600000);
  build(root, '5', { 'slice 05-02': ahead });
  writeSup(root, { pid: process.pid, updatedAt: iso(now), lane: { phase: '7', sessionId: 'abc777', launchedAt: iso(now - 60000), limit: { id: 'abc777', waits: 2, resets: 'Dec 5, 11am (UTC)', until: ahead, at: iso(now - 60000) } } });
  // review of #35: the clock is read for the waits, then again for the word, which is later than both readings: a
  // wait that began in the millisecond of the read is still before the word
  const clock = [now, now + 5];
  lines.length = 0;
  assert.equal(runLimitResetCommand({ root, out, now: () => new Date(clock.shift() ?? now + 5), supervisorAlive: () => true }), 0);
  assert.equal(limitResetAt(root), now + 6);
  assert.deepEqual(lines, [
    `phase 5 build, slice 05-02: waited until ${ahead}; its session goes on within a few seconds`,
    `lane 7 (phase 7), session abc777: waited until ${ahead}; its session goes on at the supervisor's next check`,
    "recorded: the account's usage limit has reset. A session the limit still stops waits again.",
  ]);
  // review of #35: no supervisor runs: the word is recorded for the lane all the same, for when one runs again
  fs.rmSync(path.join(runDir(root), `build-p5.json`));
  fs.rmSync(limitResetFile(root));
  lines.length = 0;
  assert.equal(runLimitResetCommand({ root, out, now: () => new Date(now), supervisorAlive: () => false }), 0);
  assert.equal(limitResetAt(root), now + 1);
  assert.deepEqual(lines, [
    `lane 7 (phase 7), session abc777: waited until ${ahead}; no supervisor runs: the wait ends when one runs again (turbo-run start)`,
    "recorded: the account's usage limit has reset. A session the limit still stops waits again.",
  ]);
});
