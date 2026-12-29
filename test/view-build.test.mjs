import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers/tmp.mjs';
import { entry, usage, writeSession } from './helpers/transcripts.mjs';
import { buildView, formatView, buildRows, WORDS } from '../lib/view.mjs';
import { buildRows as paneBuildRows } from '../mod/hooks/view-model.mjs';
import { writeLaneStatus } from '../lib/run-status.mjs';
import { BUILD_STEPS } from '../lib/build.mjs';
import { SLICE_STATES } from '../lib/build-queue.mjs';

const NOW = new Date('2026-10-17T12:00:00.000Z');
const ago = (min) => new Date(NOW.getTime() - min * 60000).toISOString();
const S2 = 'b4000000-0000-4000-8000-000000000002';
const SR = 'b4000000-0000-4000-8000-000000000009';

// A checkout whose supervisor runs phase 5 on the build path: 05-01 merged, 05-02 building (its session edits
// src/b.js, started 6 min ago), 05-03 waiting for the owner's card ask-1, 05-04 waiting. s2: fields of 05-02's record.
function buildLaneProject({ step = 'build', red = null, baseRun = undefined, pendingRed = null, path: lanePath = 'build', state = true, round = 0, review = {}, limitWaits = undefined, limitUnread = undefined, limitSince = undefined, limitOutage = undefined, s1 = {}, s2 = {}, edges = [], settings = undefined, role = 'reviewer', at = 'review', steps = {} } = {}) {
  const root = tmpDir('view-build');
  const run = path.join(root, '.planning', 'turbo', 'run');
  fs.mkdirSync(run, { recursive: true });
  const home = tmpDir('home');
  const wt = tmpDir('wt');
  const logs = tmpDir('transcripts');
  const t2 = writeSession(logs, S2, [entry.user('You are a builder', ago(6)), entry.assistant({ ts: ago(1), tool: { name: 'Edit', input: { file_path: path.join(wt, 'src', 'b.js') } }, usage: usage(1, 1, 1) })]);
  const tr = writeSession(logs, SR, [entry.user('<config>', ago(3)), entry.assistant({ ts: ago(2), tool: { name: 'Read', input: { file_path: path.join(root, 'src', 'a.js') } }, usage: usage(1, 1, 1) })]);
  const slice = (st, fields = {}) => ({ state: st, plan: '', summary: '', base: null, sessions: [], pid: null, worktree: null, branch: null, links: [], merge: null, tests: null, question: null, ownerQuestion: null, reason: null, retries: 0, rebuilds: 0, salvage: [], leftover: null, at: {}, ...fields });
  if (state) {
    fs.writeFileSync(path.join(run, 'build-p5.json'), JSON.stringify({
      v: 1, phase: '5', round, startedAt: ago(20), head0: null, graphSha: null, maxBuilders: 4, ...(settings ? { settings } : {}), edges, order: ['05-01', '05-02', '05-03', '05-04'], red, baseRun, pendingRed, hold: null, ...(limitWaits ? { limitWaits } : {}), ...(limitUnread ? { limitUnread } : {}), ...(limitSince ? { limitSince } : {}), ...(limitOutage ? { limitOutage } : {}),
      slices: {
        '05-01': slice('merged', { tests: 'green', ...s1 }),
        '05-02': slice('running', { worktree: wt, pid: 777, sessions: [{ id: S2, role: 'builder', at: ago(6), transcript: t2 }], ...s2 }),
        '05-03': slice('owner', { question: 'ask-1' }),
        '05-04': slice('waiting'),
      },
      step, steps: { ...steps, [at]: { state: 'running', at: ago(3), session: { id: SR, role, transcript: tr, cwd: root, pid: 777 }, ...review } }, base: null, roundBase: null, gapRounds: 0, info: { name: 'Demo', padded: '05' },
    }));
  }
  const sup = { pid: 4242, updatedAt: ago(0), finished: false, halted: false, range: { from: '5', to: '5' }, lane: { phase: '5', ...(lanePath ? { path: lanePath, pid: 4242 } : {}), sessionId: null, launchedAt: ago(10), mode: 'full', restarts: 0, notified: {} } };
  return { root, sup, env: { CLAUDE_CONFIG_DIR: home } };
}
const viewOf = (p, over = {}) => ({ ...buildView({ root: p.root, sup: p.sup, running: true, env: p.env, now: NOW, commits: () => [] }), ...over });

test('v0.8.1: a build that is over is worded so, in status and in the pane alike; nothing of it reads as going on', () => {
  // the lane record written since the launch: closed, built and handed to the merge, failed
  const recorded = (status, step = 'close') => {
    const p = buildLaneProject({ step });
    writeLaneStatus(p.root, '5', status, { reason: 'x' });
    return viewOf(p, {}).lanes[0].build;
  };
  const rows = (build, lang) => [buildRows(build, lang), paneBuildRows(build, lang)];
  for (const [status, en, ru] of [
    ['done', 'Build finished: the phase is closed', 'Сборка закончена: фаза закрыта'],
    ['ready', 'Build finished: the phase is built and waits for its merge and close', 'Сборка закончена: фаза собрана, ждёт слияния и закрытия'],
    ['failed', 'Build stopped by a failure at: closing the phase', 'Сборка остановлена сбоем на шаге: закрываю фазу'],
  ]) {
    const build = recorded(status);
    assert.equal(build.over, status);
    for (const r of rows(build, 'en')) assert.equal(r[0].split(' · ')[0], en, status);
    for (const r of rows(build, 'ru')) assert.equal(r[0].split(' · ')[0], ru, status);
    // no slice shown as being built, no «now» row; the slice that waits for the owner stays
    for (const r of rows(build, 'en')) assert.deepEqual(r.slice(1).map((x) => x.trim().split(' · ')[0]), ['05-03'], status);
  }
  // the runner's record is there and its process is gone (a crash, a restart of the machine): dead
  const p = buildLaneProject({ step: 'review' });
  fs.mkdirSync(path.join(p.root, '.planning', 'turbo', 'locks'), { recursive: true });
  fs.writeFileSync(path.join(p.root, '.planning', 'turbo', 'locks', 'build-run-p5.json'), JSON.stringify({ pid: 999999, token: 't', startedAt: ago(600), beat: ago(590) }));
  const dead = viewOf(p).lanes[0].build;
  assert.equal(dead.over, 'dead');
  assert.equal(buildRows(dead, 'ru')[0].split(' · ')[0], 'Сборка не идёт: остановилась на шаге: ревью кода');
  assert.ok(!buildRows(dead, 'en').some((r) => /^Now:/.test(r)) && !paneBuildRows(dead, 'en').some((r) => /^Now:/.test(r)));
  // a lane that waits for the owner's answer, and one whose runner left no record, read as before
  assert.equal(recorded('needs-owner', 'build').over, null);
  assert.equal(viewOf(buildLaneProject()).lanes[0].build.over, null);
});

test('v0.9.2: a build lane merged into the main branch whose close is still owed never reads as waiting for its merge', () => {
  // seen live in a project's phase 37 (2026-11-13 to 2026-11-19): merged (1bf1d899), GSD refused phase.complete, so the
  // lane record stayed `ready` and status and the pane said «фаза собрана, ждёт слияния и закрытия» for days
  const p = buildLaneProject({ step: 'close' });
  writeLaneStatus(p.root, '5', 'ready', { reason: 'integrated' });
  fs.writeFileSync(path.join(p.root, '.planning', 'turbo', 'run', 'p5-merge.json'), JSON.stringify({ phase: '5', state: 'needs-owner', mergeSha: 'abc1234', reason: 'phase.complete failed after the merge of phase 5: verification is incomplete', at: ago(5) }));
  const lane = viewOf(p).lanes[0];
  assert.equal(lane.closeOwed, true);
  assert.equal(lane.build.over, 'merged');
  for (const r of [buildRows(lane.build, 'en'), paneBuildRows(lane.build, 'en')]) assert.equal(r[0].split(' · ')[0], 'Build finished: the phase is merged into the main branch and waits for its close');
  for (const r of [buildRows(lane.build, 'ru'), paneBuildRows(lane.build, 'ru')]) assert.equal(r[0].split(' · ')[0], 'Сборка закончена: фаза влита в основную ветку, ждёт закрытия');
  // closed by hand afterwards (gsd phase.complete: the ROADMAP box ticked, the merge record never learns it): the
  // phase is closed, never «still has to be closed»
  const roadmap = path.join(p.root, '.planning', 'ROADMAP.md');
  const before = fs.existsSync(roadmap) ? fs.readFileSync(roadmap, 'utf8') : null;
  fs.writeFileSync(roadmap, '# Roadmap\n\n- [x] **Phase 5: Demo** - the demo (completed 2026-11-20)\n- [ ] **Phase 6: Next** - x\n');
  const byHand = viewOf(p).lanes[0];
  assert.equal(byHand.closeOwed, false);
  assert.equal(byHand.status, 'done');
  assert.equal(byHand.build.over, 'done');
  fs.writeFileSync(roadmap, '# Roadmap\n\n- [ ] **Phase 5: Demo** - the demo\n- [x] **Phase 50: Other** - x\n');
  assert.equal(viewOf(p).lanes[0].closeOwed, true, 'another phase ticked is not this one');
  if (before === null) fs.rmSync(roadmap);
  else fs.writeFileSync(roadmap, before);
  // merged and closed by turbo: no close owed
  fs.writeFileSync(path.join(p.root, '.planning', 'turbo', 'run', 'p5-merge.json'), JSON.stringify({ phase: '5', state: 'done', mergeSha: 'abc1234', completed: true, at: ago(1) }));
  assert.equal(viewOf(p).lanes[0].closeOwed, false);
  // built, not merged yet: as before
  fs.rmSync(path.join(p.root, '.planning', 'turbo', 'run', 'p5-merge.json'));
  const waiting = viewOf(p).lanes[0];
  assert.equal(waiting.closeOwed, false);
  assert.equal(waiting.build.over, 'ready');
});

test("a build lane's view: step, active slices with their last action, the counts", () => {
  const v = viewOf(buildLaneProject());
  assert.deepEqual(v.lanes[0].build, {
    step: 'build', round: 0, red: false, redOff: 0, limitAt: null, hold: null, merged: 1, total: 4, waiting: 1, fixRound: 0, skipped: [], owner: false,
    slices: [
      { id: '05-02', state: 'running', question: null, action: { tool: 'Edit', detail: 'src/b.js' }, elapsedMs: 360000, lastAt: ago(1) },
      { id: '05-03', state: 'owner', question: 'ask-1', action: null, elapsedMs: null, lastAt: null },
    ],
    session: null,
    over: null,
  });
  const review = viewOf(buildLaneProject({ step: 'review' })).lanes[0].build;
  assert.deepEqual(review.session, { role: 'reviewer', action: { tool: 'Read', detail: 'src/a.js' }, elapsedMs: 180000, lastAt: ago(2) });
  assert.equal(viewOf(buildLaneProject({ path: null, state: false })).lanes[0].build, null);
  assert.equal(viewOf(buildLaneProject({ state: false })).lanes[0].build.step, 'begin');
});

test('#62: a free seat and a ready slice, and no builder starts because a merge is being tested: status and the pane say so', () => {
  const testing = { tests: null, merge: 'abc1234' };
  const build = (o) => viewOf(buildLaneProject({ s1: testing, ...o })).lanes[0].build;
  assert.deepEqual(build().untested, ['05-01']);
  for (const rows of [buildRows, paneBuildRows]) {
    assert.match(rows(build(), 'en')[0], / · 1 waiting · no new one starts until the tests after 05-01 are done · 1 waits for you$/);
    assert.match(rows(build(), 'ru')[0], / · в очереди 1 · новые не запускаются, пока не закончатся тесты после 05-01 · ждут вас 1$/);
  }
  assert.ok(formatView(viewOf(buildLaneProject({ s1: testing }))).split('\n').includes('  Slices   ██░░░░░░░░  1 of 4 · 1 building · 1 waiting · no new one starts until the tests after 05-01 are done · 1 waits for you'));
  // never when something else is the reason: the tests are over, no free seat, a slice that waits for another one, a red, the usage limit,
  // a build that no longer runs
  const none = (o, why) => assert.equal('untested' in build(o), false, why);
  none({ s1: {} }, 'tested');
  none({ settings: { build: { max_builders: 1 } } }, 'the seats as the running build has them');
  none({ edges: [{ from: '05-02', to: '05-04', kind: 'depends', why: '' }] }, 'its predecessor is still built');
  none({ red: { after: '05-01', tries: 1 } }, 'red');
  none({ limitWaits: { 'slice 05-02': new Date(NOW.getTime() + 60000).toISOString() } }, 'the usage limit');
  none({ step: 'review' }, 'past the build step');
  assert.ok('untested' in build({ settings: { build: { max_builders: 1 } }, s2: { built: ago(1) } }), 'a slice that is built has given its seat back');
  const gone = buildLaneProject({ s1: testing });
  writeLaneStatus(gone.root, '5', 'failed', { reason: 'x' });
  assert.equal('untested' in viewOf(gone).lanes[0].build, false);
});

test('the text view and the pane print the same build lines', async () => {
  const pane = await import('../mod/hooks/view-model.mjs');
  const base = viewOf(buildLaneProject());
  const en = formatView(base).split('\n');
  assert.ok(en.some((l) => l.startsWith('Phase 5 — building slices')), en.join('\n'));
  // v0.6.1: one build line first: the step, the slices merged / building / waiting, the current fix round
  // #01122 look (one build lane): the parts as a bar with the count and what they wait for, under a line that names the step once
  assert.deepEqual(en.slice(1, 4), ['  Slices   ██░░░░░░░░  1 of 4 · 1 building · 1 waiting · 1 waits for you', '    05-02 · building · editing src/b.js · 6m', '    05-03 · waits for you'], en.join('\n'));
  assert.equal(en.some((l) => /Now:/.test(l)), false, 'a build lane has no Now row');
  const ru = { ...base, ui: { ...base.ui, lang: 'ru' } };
  const ruLines = formatView(ru).split('\n');
  assert.ok(ruLines.some((l) => l.startsWith('Фаза 5 — собираю куски')), ruLines.join('\n'));
  assert.ok(ruLines.includes('  Части    ██░░░░░░░░  1 из 4 · собираются 1 · в очереди 1 · ждут вас 1'), ruLines.join('\n'));
  assert.ok(ruLines.some((l) => l.startsWith('    05-02 · собирается · ')));
  const red = viewOf(buildLaneProject({ red: { after: '05-01', tries: 1 } }));
  assert.equal(red.lanes[0].build.fixRound, 1);
  assert.deepEqual(formatView(red).split('\n').slice(0, 2), ['Phase 5 — building slices · fix round 1 · 10m · all fine', '  Slices   ██░░░░░░░░  1 of 4 · 1 building · 1 waiting · 1 waits for you · tests red, fixing'], formatView(red));
  assert.deepEqual(buildRows(red.lanes[0].build, 'ru')[0], 'Сборка: собираю куски · куски: слито 1 из 4 · собираются 1 · в очереди 1 · ждут вас 1 · тесты красные, чиню · круг исправлений 1');
  // v0.8.1: a red put off is said in the build line, in the text view and the pane alike
  const off = viewOf(buildLaneProject({ pendingRed: { after: '05-01', fresh: ['test/a.test.js > a', 'a', 'b'], at: '2026-01-05T00:00:00.000Z' } }));
  assert.equal(off.lanes[0].build.redOff, 2);
  assert.ok(formatView(off).split('\n').includes('  Slices   ██░░░░░░░░  1 of 4 · 1 building · 1 waiting · 1 waits for you · 2 tests red on purpose until a later part updates them'), formatView(off));
  assert.deepEqual(buildRows(off.lanes[0].build, 'ru')[0], 'Сборка: собираю куски · куски: слито 1 из 4 · собираются 1 · в очереди 1 · ждут вас 1 · красных по плану тестов: 2 (их обновит одна из следующих частей)');
  assert.deepEqual(pane.buildRows(off.lanes[0].build, 'ru')[0], buildRows(off.lanes[0].build, 'ru')[0]);
  // v0.13.2: what no later part is known to update is said so, never promised
  const loose = (unowned) => viewOf(buildLaneProject({ pendingRed: { after: '05-01', fresh: ['test/a.test.js > a', 'a', 'b'], unowned, at: '2026-01-05T00:00:00.000Z' } })).lanes[0].build;
  assert.deepEqual([loose(['b']).redOffLoose, loose(['a', 'b', 'gone']).redOffLoose, loose([]).redOffLoose], [1, 2, undefined]);
  for (const [b, en, ru] of [[loose(['b']), '1 test red on purpose until a later part updates it, 1 red test put off until the later parts are built', 'красных по плану тестов: 1 (их обновит одна из следующих частей), красных тестов отложено: 1 (до сборки следующих частей)'], [loose(['a', 'b']), '2 red tests put off until the later parts are built', 'красных тестов отложено: 2 (до сборки следующих частей)']]) {
    for (const [lang, words] of [['en', en], ['ru', ru]]) for (const rows of [buildRows, pane.buildRows]) assert.ok(rows(b, lang)[0].endsWith(` · ${words}`), rows(b, lang)[0]);
  }
  // v0.11.0: a session waits out the account's usage limit: the latest reset still ahead, at this machine's clock
  const hhmm = (ms) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const ahead = NOW.getTime() + 90 * 60000;
  const lim = viewOf(buildLaneProject({ limitWaits: { 'slice 05-02': new Date(ahead).toISOString(), 'step review': new Date(NOW.getTime() + 60000).toISOString(), 'slice 05-04': new Date(NOW.getTime() - 60000).toISOString() } }));
  assert.equal(lim.lanes[0].build.limitAt, hhmm(ahead));
  // #35: and how to end the wait when the limit was renewed sooner
  // #01122 look: the wait is the build's, not its parts': a row of its own, amber
  assert.deepEqual(formatView(lim, { color: true }).split('\n').slice(1, 3), ['  Slices   ██░░░░░░░░  1 of 4 · 1 building · 1 waiting · 1 waits for you', `\x1b[33m  waits for the account's usage limit to reset (about ${hhmm(ahead)}; renewed sooner: turbo-run limit-reset)\x1b[0m`], formatView(lim));
  assert.deepEqual(buildRows(lim.lanes[0].build, 'ru')[0], `Сборка: собираю куски · куски: слито 1 из 4 · собираются 1 · в очереди 1 · ждут вас 1 · ждёт сброса лимита подписки (около ${hhmm(ahead)}; если его обновили раньше: turbo-run limit-reset)`);
  assert.deepEqual(pane.buildRows(lim.lanes[0].build, 'ru')[0], buildRows(lim.lanes[0].build, 'ru')[0]);
  assert.deepEqual(pane.buildRows(lim.lanes[0].build, 'en')[0], buildRows(lim.lanes[0].build, 'en')[0]);
  assert.equal(viewOf(buildLaneProject({ limitWaits: { 'slice 05-02': new Date(NOW.getTime() - 1000).toISOString() } })).lanes[0].build.limitAt, null, 'a wait already over is not shown');
  // v0.13.2: a wait whose reset turbo could not read names the next try, never a reset
  const waits = { 'slice 05-02': new Date(ahead).toISOString(), 'step review': new Date(NOW.getTime() + 60000).toISOString() };
  const blind = viewOf(buildLaneProject({ limitWaits: waits, limitUnread: { 'slice 05-02': true } }));
  assert.deepEqual([blind.lanes[0].build.limitAt, blind.lanes[0].build.limitBlind], [hhmm(ahead), true]);
  assert.ok(formatView(blind).split('\n').includes(`  waits for the account's usage limit to reset (turbo could not read when: it tries again about ${hhmm(ahead)}, then every hour; renewed sooner: turbo-run limit-reset)`), formatView(blind));
  assert.match(buildRows(blind.lanes[0].build, 'ru')[0], /ждёт сброса лимита подписки \(когда именно, turbo прочитать не смог: пробует снова около \d\d:\d\d, дальше каждый час; если его обновили раньше: turbo-run limit-reset\)$/);
  for (const lang of ['ru', 'en']) assert.deepEqual(pane.buildRows(blind.lanes[0].build, lang)[0], buildRows(blind.lanes[0].build, lang)[0]);
  assert.equal('limitBlind' in viewOf(buildLaneProject({ limitWaits: waits, limitUnread: { 'step review': true } })).lanes[0].build, false, 'the latest wait is one with a reset');
  // #68: a session that waits for the network says so, and since when
  const net = viewOf(buildLaneProject({ limitWaits: waits, limitUnread: { 'slice 05-02': 'network' }, limitSince: { 'slice 05-02': new Date(NOW.getTime() - 20 * 60000).toISOString() } }));
  const from = hhmm(NOW.getTime() - 20 * 60000);
  assert.deepEqual([net.lanes[0].build.limitBlind, net.lanes[0].build.limitSince], ['network', from]);
  assert.ok(formatView(net).split('\n').includes(`  waits for the network: the API cannot be reached since ${from} (goes on by itself once it can, tried again about ${hhmm(ahead)} at the latest; back already: turbo-run limit-reset)`), formatView(net));
  assert.ok(buildRows(net.lanes[0].build, 'ru')[0].endsWith(` · ждёт сеть: API недоступен с ${from} (продолжит сам, как только связь появится, и не позже ${hhmm(ahead)} попробует снова; если она уже есть: turbo-run limit-reset)`), buildRows(net.lanes[0].build, 'ru')[0]);
  for (const lang of ['ru', 'en']) assert.deepEqual(pane.buildRows(net.lanes[0].build, lang)[0], buildRows(net.lanes[0].build, lang)[0]);
  const goesOn = NOW.getTime() + 30 * 60000;
  const fourth = viewOf(buildLaneProject({ limitWaits: waits, limitUnread: { 'slice 05-02': 'network' }, limitOutage: { 'slice 05-02': { n: 4, goesOn: new Date(goesOn).toISOString() } } }));
  assert.ok(formatView(fourth).split('\n').includes(`  waits for the network: the connection to the API broke off, outage 4 of 8 with no progress between them (goes on by itself about ${hhmm(goesOn)}; at once: turbo-run limit-reset)`), formatView(fourth));
  for (const lang of ['ru', 'en']) assert.deepEqual(pane.buildRows(fourth.lanes[0].build, lang)[0], buildRows(fourth.lanes[0].build, lang)[0]);
  // #35: a build that no longer runs (its runner's record left by turbo-run stop twice) waits for nothing: the build
  // resumed later drops the waits of the run before
  const gone = buildLaneProject({ limitWaits: { 'slice 05-02': new Date(ahead).toISOString() } });
  fs.mkdirSync(path.join(gone.root, '.planning', 'turbo', 'locks'), { recursive: true });
  fs.writeFileSync(path.join(gone.root, '.planning', 'turbo', 'locks', 'build-run-p5.json'), JSON.stringify({ pid: 999999, token: 't', startedAt: ago(600), beat: ago(590) }));
  const goneView = viewOf(gone);
  assert.deepEqual([goneView.lanes[0].build.over, goneView.lanes[0].build.limitAt], ['dead', null]);
  assert.doesNotMatch(formatView(goneView), /usage limit/);
  assert.doesNotMatch(pane.buildRows(goneView.lanes[0].build, 'en').join('\n'), /usage limit/);
  // a step of its own session (review): the build line, then what it does now
  const review = viewOf(buildLaneProject({ step: 'review' }));
  const reviewLines = formatView(review).split('\n');
  assert.ok(reviewLines.includes('  Slices   ██░░░░░░░░  1 of 4 · 1 building · 1 waiting · 1 waits for you'), reviewLines.join('\n'));
  assert.ok(reviewLines.indexOf('  Now      reading src/a.js · session running 3m') === reviewLines.indexOf('  Slices   ██░░░░░░░░  1 of 4 · 1 building · 1 waiting · 1 waits for you') + 1, reviewLines.join('\n'));
  // the review's second fix round, a gap round, a step before any slice
  const fixing = viewOf(buildLaneProject({ step: 'review', review: { phase: 'fix', rounds: 1 } }));
  assert.match(buildRows(fixing.lanes[0].build, 'en')[0], / · fix round 2$/);
  const gap = viewOf(buildLaneProject({ step: 'verify', round: 1 }));
  assert.match(buildRows(gap.lanes[0].build, 'en')[0], /^Build: checking the phase goals · .* · gap round 1$/);
  assert.match(buildRows(gap.lanes[0].build, 'ru')[0], / · круг доработки 1$/);
  const early = viewOf(buildLaneProject({ state: false }));
  assert.deepEqual(buildRows(early.lanes[0].build, 'en'), ['Build: starting the build']);
  for (const v of [base, ru, red, review, fixing, gap, early]) assert.equal(formatView(v), pane.paneLines(pane.render(v)).join('\n'), v.ui.lang);
});

// v0.13.6 (a live run: «tests red, fixing» for 9.5 minutes in which nobody fixed anything)
test('red tests say what is done about them now: run again alone, a fix that waits for the slices being built, a fixer at work', async () => {
  const pane = await import('../mod/hooks/view-model.mjs');
  const words = (o) => {
    const v = viewOf(buildLaneProject(o));
    for (const lang of ['en', 'ru']) {
      const x = { ...v, ui: { ...v.ui, lang } };
      assert.equal(formatView(x), pane.paneLines(pane.render(x)).join('\n'), lang);
      assert.deepEqual(pane.buildRows(v.lanes[0].build, lang), buildRows(v.lanes[0].build, lang));
    }
    return ['en', 'ru'].map((lang) => / · ((?:tests red|тесты красные)[^·]*?)(?: ·|$)/.exec(buildRows(v.lanes[0].build, lang)[0])[1]);
  };
  const red = { after: '05-01' };
  assert.deepEqual(words({ red: { ...red, aloneBeside: true, runsAlone: true } }), ['tests red, running them again alone', 'тесты красные, прогоняю их ещё раз отдельно']);
  // (0.13.10: green there, and every test is run once more: up to the whole time limit, not «alone»)
  assert.deepEqual(words({ red: { ...red, tries: 1, runsAlone: 'full' } }), ['tests red but green alone, running all tests once more', 'тесты красные, а отдельно зелёные, прогоняю все тесты ещё раз']);
  assert.deepEqual(words({ red: { ...red, aloneBeside: true } }), ['tests red, the fix waits for the slices being built', 'тесты красные, починка ждёт, пока соберутся начатые куски']);
  assert.deepEqual(words({ red: { ...red, tries: 1, fixing: true } }), ['tests red, fixing', 'тесты красные, чиню']);
  assert.deepEqual(words({ red, s2: { pid: null, built: ago(4) } }), ['tests red, fixing', 'тесты красные, чиню'], 'no slice is being built: the fixer is next');
});

// #74 (a base run of hours, of which the status said nothing but that no slice starts until the tests of the merge are done)
test('red tests looked for at the phase base: status, its JSON and the pane say how far that is, before and after the merge counts red', async () => {
  const pane = await import('../mod/hooks/view-model.mjs');
  const line = (o, lang) => {
    const v = viewOf(buildLaneProject(o));
    const x = { ...v, ui: { ...v.ui, lang } };
    assert.equal(formatView(x), pane.paneLines(pane.render(x)).join('\n'), lang);
    assert.deepEqual(pane.buildRows(v.lanes[0].build, lang), buildRows(v.lanes[0].build, lang));
    return buildRows(v.lanes[0].build, lang)[0];
  };
  const judged = { s1: { tests: null, merge: 'abc1234' }, baseRun: { done: 1, of: 3 } };
  assert.match(line(judged, 'en'), / · no new one starts until the tests after 05-01 are done · 1 waits for you · tests red, checking whether they were red before the phase \(1 of 3 test files checked\)$/);
  assert.match(line(judged, 'ru'), / · тесты красные, проверяю, были ли они красными до фазы \(проверено файлов с тестами: 1 из 3\)$/);
  // the run alone of a red merge asks the base too, and so does the last full run
  assert.match(line({ red: { after: '05-01', runsAlone: true }, baseRun: { whole: true } }, 'en'), / · tests red, checking whether they were red before the phase \(all tests run on the code from before it\)$/);
  assert.match(line({ step: 'tests', baseRun: { whole: true } }, 'ru'), / · тесты красные, проверяю, были ли они красными до фазы \(идут все тесты на коде до неё\)/);
  assert.deepEqual(viewOf(buildLaneProject(judged)).lanes[0].build.base, { done: 1, of: 3 });
  assert.equal('base' in viewOf(buildLaneProject({ baseRun: { done: 'x' } })).lanes[0].build, false, 'a state of another shape says nothing');
  const gone = buildLaneProject(judged);
  writeLaneStatus(gone.root, '5', 'failed', { reason: 'x' });
  assert.equal('base' in viewOf(gone).lanes[0].build, false, 'a build that no longer runs');
});

test('#34 (v0.11.9): a slice whose builder finished and whose merge waits reads as built, with the time since; red tests are its reason', async () => {
  const pane = await import('../mod/hooks/view-model.mjs');
  const inRu = (v) => ({ ...v, ui: { ...v.ui, lang: 'ru' } });
  const same = (build, lang, want) => {
    assert.deepEqual(buildRows(build, lang).slice(0, 2), want, lang);
    assert.deepEqual(pane.buildRows(build, lang).slice(0, 2), want, `pane ${lang}`);
  };
  // 05-02's session started 6 min ago and its last action is an edit; its builder finished 4 min ago (the build marked
  // it built and queued it for its merge): no action from the transcript, the time since it was built
  const built = viewOf(buildLaneProject({ s2: { pid: null, built: ago(4) } }));
  assert.deepEqual(built.lanes[0].build.slices[0], { id: '05-02', state: 'running', built: true, question: null, action: null, elapsedMs: 240000, lastAt: null });
  same(built.lanes[0].build, 'en', ['Build: building slices · slices 1 of 4 merged · 1 built, waiting to merge · 1 waiting · 1 waits for you', '  05-02 · built, waits for its merge · 4m']);
  same(built.lanes[0].build, 'ru', ['Сборка: собираю куски · куски: слито 1 из 4 · собраны, ждут слияния 1 · в очереди 1 · ждут вас 1', '  05-02 · собран, ждёт слияния · 4 мин']);
  // the phase tests red: the reason its merge waits
  const red = viewOf(buildLaneProject({ red: { after: '05-01', tries: 1 }, s2: { pid: null, built: ago(4) } }));
  same(red.lanes[0].build, 'en', ['Build: building slices · slices 1 of 4 merged · 1 built, waiting to merge · 1 waiting · 1 waits for you · tests red, fixing · fix round 1', '  05-02 · built, waits for its merge · the phase tests are red · 4m']);
  same(red.lanes[0].build, 'ru', ['Сборка: собираю куски · куски: слито 1 из 4 · собраны, ждут слияния 1 · в очереди 1 · ждут вас 1 · тесты красные, чиню · круг исправлений 1', '  05-02 · собран, ждёт слияния · тесты фазы красные · 4 мин']);
  assert.ok(formatView(red).split('\n').includes('    05-02 · built, waits for its merge · the phase tests are red · 4m'), formatView(red));
  for (const v of [built, red, inRu(built), inRu(red)]) assert.equal(formatView(v), pane.paneLines(pane.render(v)).join('\n'), v.ui.lang);
  // a slice still running with no live pid and no mark (its session waits out the account's usage limit) is not built:
  // it reads as building, from its transcript, as before
  const ahead = new Date(NOW.getTime() + 90 * 60000).toISOString();
  const limit = viewOf(buildLaneProject({ s2: { pid: null }, limitWaits: { 'slice 05-02': ahead } }));
  assert.deepEqual(limit.lanes[0].build.slices[0], { id: '05-02', state: 'running', question: null, action: { tool: 'Edit', detail: 'src/b.js' }, elapsedMs: 360000, lastAt: ago(1) });
  same(limit.lanes[0].build, 'en', [buildRows(limit.lanes[0].build, 'en')[0], '  05-02 · building · editing src/b.js · 6m']);
  assert.match(buildRows(limit.lanes[0].build, 'en')[0], / · 1 building · .*usage limit/);
  // a mark on a slice that is not running (the build never writes one: any move takes it away) makes nothing built
  const merged = viewOf(buildLaneProject({ s2: { state: 'merged', pid: null, built: ago(4) } }));
  assert.equal(merged.lanes[0].build.slices.some((s) => s.id === '05-02'), false);
  for (const v of [limit, inRu(limit), merged]) assert.equal(formatView(v), pane.paneLines(pane.render(v)).join('\n'), v.ui.lang);
});

// #01122: the owner saw «Сборка: ревью кода … / Сейчас: запустил тесты · 15 мин … Что дальше: следующая фаза» and no
// steps: since v0.8.1 a build phase listed none, and the minutes were the session's age beside the action of the second
const DONE_BEFORE = { begin: { state: 'done' }, discuss: { state: 'done' }, research: { state: 'skipped', why: 'no research topics' }, slice: { state: 'done' }, build: { state: 'done' } };
test('#01122: a build phase lists its own steps (✓ done, ▶ now, · ahead, a skipped one left out) and what comes next, in the text view and the pane alike', async () => {
  const pane = await import('../mod/hooks/view-model.mjs');
  const v = viewOf(buildLaneProject({ step: 'review', steps: DONE_BEFORE }));
  assert.deepEqual([v.lanes[0].build.skipped, v.lanes[0].build.owner], [['research'], false]);
  const tail = (view) => { const lines = formatView(view).split('\n'); return lines.slice(lines.indexOf(view.ui.lang === 'ru' ? 'Что дальше:' : 'What comes next:')); };
  assert.deepEqual(tail(v), [
    'What comes next:', '  goal check → security check → acceptance → all tests → merge and close → end of the run', '  Nothing needed from you now', '',
    'Phase steps:', '  ✓ start', '  ✓ discussion', '  ✓ work plan', '  ✓ building slices', '  ▶ code review — now', '  · goal check', '  · security check', '  · acceptance', '  · all tests', '  · merge and close', '',
    'Supervisor running · phases 5–5',
  ]);
  const ru = { ...v, ui: { ...v.ui, lang: 'ru' } };
  assert.deepEqual(tail(ru), [
    'Что дальше:', '  сверка с целями → проверка защиты → приёмка → все тесты → слияние и закрытие → конец прогона', '  От вас сейчас ничего не нужно', '',
    'Шаги фазы:', '  ✓ начало', '  ✓ обсуждение', '  ✓ план работ', '  ✓ сборка кусков', '  ▶ ревью кода — сейчас', '  · сверка с целями', '  · проверка защиты', '  · приёмка', '  · все тесты', '  · слияние и закрытие', '',
    'Супервизор работает · фазы 5–5',
  ]);
  // a gap round goes back to build: the later steps' records are gone (lib/build.mjs gapRound), the place decides
  const gap = viewOf(buildLaneProject({ step: 'build', round: 1, steps: { ...DONE_BEFORE, build: { state: 'running' } } }));
  assert.deepEqual(tail(gap).slice(0, 2), ['What comes next:', '  code review → goal check → security check → acceptance → all tests → merge and close → end of the run']);
  // the next phase when the run goes on past this one
  const on = { ...v, range: { from: '5', to: '6' } };
  assert.equal(tail(on)[1], '  goal check → security check → acceptance → all tests → merge and close → next phase');
  // a state file of an older build (no steps record at all) throws nothing: every step listed
  const old = buildLaneProject({ step: 'build' });
  const file = path.join(old.root, '.planning', 'turbo', 'run', 'build-p5.json');
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete json.steps;
  fs.writeFileSync(file, JSON.stringify(json));
  const oldView = viewOf(old);
  assert.deepEqual(oldView.lanes[0].build.skipped, []);
  assert.ok(formatView(oldView).split('\n').includes('  ✓ research'), formatView(oldView));
  // two phase lanes: no list of steps and no chain, as on the older path (each lane's steps are on one line under its own)
  const two = { ...v, lanes: [v.lanes[0], { ...v.lanes[0], key: '6', phase: '6' }] };
  assert.ok(!/steps|→/i.test(formatView(two)), formatView(two));
  for (const x of [v, ru, gap, on, oldView, two, { ...two, ui: ru.ui }]) assert.equal(formatView(x), pane.paneLines(pane.render(x)).join('\n'), x.ui.lang);
});

test('#01122: a build that stopped, is over or waits for the owner marks its step as the older path does (■, red or amber)', async () => {
  const pane = await import('../mod/hooks/view-model.mjs');
  const E = '\x1b';
  const stepLine = (view, lang = 'en') => formatView({ ...view, ui: { ...view.ui, lang } }, { color: true }).split('\n').find((l) => l.includes('■') || l.includes('▶'));
  // the runner is gone (a crash, a restart of the machine) while the supervisor runs: never «now»
  const dead = buildLaneProject({ step: 'review', steps: DONE_BEFORE });
  fs.mkdirSync(path.join(dead.root, '.planning', 'turbo', 'locks'), { recursive: true });
  fs.writeFileSync(path.join(dead.root, '.planning', 'turbo', 'locks', 'build-run-p5.json'), JSON.stringify({ pid: 999999, token: 't', startedAt: ago(600), beat: ago(590) }));
  const deadView = viewOf(dead);
  assert.equal(stepLine(deadView), `${E}[33m  ■ code review — stopped here${E}[0m`);
  assert.equal(stepLine(deadView, 'ru'), `${E}[33m  ■ ревью кода — остановилась здесь${E}[0m`);
  // the step waits for the owner's card (its record says owner; the lane record stays running: keepRunning)
  const asks = viewOf(buildLaneProject({ step: 'review', steps: DONE_BEFORE, review: { state: 'owner', question: 'ask-2', halt: 'review' } }));
  assert.equal(asks.lanes[0].build.owner, true);
  assert.equal(stepLine(asks), `${E}[31m  ■ code review — stopped here${E}[0m`);
  // failed: the lane record says so
  const failed = buildLaneProject({ step: 'review', steps: DONE_BEFORE });
  writeLaneStatus(failed.root, '5', 'failed', { reason: 'x' });
  assert.equal(stepLine(viewOf(failed)), `${E}[31m  ■ code review — stopped here${E}[0m`);
  // built and merged into the main branch, its close owed: amber at its last step
  const owed = buildLaneProject({ step: 'close', steps: { ...DONE_BEFORE, review: { state: 'done' }, verify: { state: 'done' }, security: { state: 'done' }, uat: { state: 'done' }, tests: { state: 'done' } }, at: 'close', review: { state: 'done' } });
  writeLaneStatus(owed.root, '5', 'ready', { reason: 'integrated' });
  fs.writeFileSync(path.join(owed.root, '.planning', 'turbo', 'run', 'p5-merge.json'), JSON.stringify({ phase: '5', state: 'needs-owner', mergeSha: 'abc1234', at: ago(5) }));
  assert.equal(stepLine(viewOf(owed)), `${E}[33m  ■ merge and close — stopped here${E}[0m`);
  // running: bold «now»
  assert.equal(stepLine(viewOf(buildLaneProject({ step: 'review', steps: DONE_BEFORE }))), `${E}[1m  ▶ code review — now${E}[0m`);
  for (const x of [deadView, asks, viewOf(failed), viewOf(owed)]) for (const lang of ['en', 'ru']) {
    const y = { ...x, ui: { ...x.ui, lang } };
    assert.equal(formatView(y), pane.paneLines(pane.render(y)).join('\n'), lang);
  }
});

test("#01122: a build step's session says its time as the session's, and a fixer repairing the review findings says so", async () => {
  const pane = await import('../mod/hooks/view-model.mjs');
  const nowRow = (view, lang = 'en') => [buildRows(view.lanes[0].build, lang), pane.buildRows(view.lanes[0].build, lang)].map((rows) => rows.find((r) => /^(Now|Сейчас):/.test(r)) ?? null);
  const reviewer = viewOf(buildLaneProject({ step: 'review' }));
  assert.equal(reviewer.lanes[0].build.session.after, undefined);
  assert.deepEqual(nowRow(reviewer), Array(2).fill('Now: reading src/a.js · session running 3m'));
  assert.deepEqual(nowRow(reviewer, 'ru'), Array(2).fill('Сейчас: читает src/a.js · сессия идёт 3 мин'));
  // #69: a session in place of one that was ended says so: its short age alone told nobody that two hours had gone before
  const [en, ru] = ['en', 'ru'].map((lang) => ['limit', 'silence', 'stop'].map((after) => nowRow({ lanes: [{ build: { ...reviewer.lanes[0].build, session: { ...reviewer.lanes[0].build.session, after } } }] }, lang)));
  assert.deepEqual(en, ['started anew: the session before it reached its time limit', 'started anew: the session before it had gone silent', 'started anew: the session before it was ended with the build'].map((x) => Array(2).fill(`Now: reading src/a.js · session running 3m · ${x}`)));
  assert.deepEqual(ru, ['начата заново: прошлая сессия упёрлась в свой лимит времени', 'начата заново: прошлая сессия замолчала', 'начата заново: прошлую остановили вместе со сборкой'].map((x) => Array(2).fill(`Сейчас: читает src/a.js · сессия идёт 3 мин · ${x}`)));
  // (0.13.10) so does a builder's: its slice's row had its age alone, and only the log told of the two hours before
  const sliceRow = (view, lang = 'en') => [buildRows(view.lanes[0].build, lang), pane.buildRows(view.lanes[0].build, lang)].map((rows) => rows.find((r) => r.includes('05-02')) ?? null);
  const builder = (more, s2 = {}) => {
    const p = buildLaneProject({ s2 });
    const file = path.join(p.root, '.planning', 'turbo', 'run', 'build-p5.json');
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(state.slices['05-02'].sessions[0], more);
    fs.writeFileSync(file, JSON.stringify(state));
    return viewOf(p);
  };
  assert.deepEqual(sliceRow(builder({ after: 'limit' })), Array(2).fill('  05-02 · building · editing src/b.js · 6m · session started anew: the session before it reached its time limit'));
  assert.deepEqual(sliceRow(builder({ after: 'silence' }), 'ru'), Array(2).fill('  05-02 · собирается · правит src/b.js · 6 мин · сессия начата заново: прошлая сессия замолчала'));
  assert.deepEqual(sliceRow(builder({ after: 'stop' }), 'ru'), Array(2).fill('  05-02 · собирается · правит src/b.js · 6 мин · сессия начата заново: прошлую остановили вместе со сборкой'));
  // a first start says nothing of it, nor one that is over (built), nor one that has not begun
  for (const v of [builder({}), builder({ after: 'limit' }, { pid: null, built: ago(4) }), builder({ after: 'limit' }, { state: 'dispatched' })]) {
    assert.equal(v.lanes[0].build.slices[0].after, undefined);
    assert.ok(sliceRow(v).every((r) => r && !r.includes('anew')), sliceRow(v)[0]);
  }
  // one only dispatched again may wait long for a seat: the last action and the age of the builder before it are not its own
  const again = builder({ after: 'limit' }, { state: 'dispatched', at: { dispatched: ago(2) } });
  assert.deepEqual([sliceRow(again), sliceRow(again, 'ru')], [Array(2).fill('  05-02 · starting'), Array(2).fill('  05-02 · запускается')]);
  assert.deepEqual([again.lanes[0].build.slices[0].action, again.lanes[0].build.slices[0].elapsedMs, again.lanes[0].build.slices[0].lastAt], [null, null, null]);
  // the review's fixer (lib/build.mjs stepReview: role fixer, step review)
  const fixer = viewOf(buildLaneProject({ step: 'review', role: 'fixer', review: { phase: 'fix', rounds: 0 } }));
  assert.equal(fixer.lanes[0].build.session.fixing, 'review');
  assert.deepEqual(nowRow(fixer), Array(2).fill('Now: fixing what the review found · reading src/a.js · session running 3m'));
  assert.deepEqual(nowRow(fixer, 'ru'), Array(2).fill('Сейчас: исправляет найденное ревью · читает src/a.js · сессия идёт 3 мин'));
  // the fixer of a red retest after the review's fixes (redFixer: the same role and step) repairs tests, not findings
  const red = viewOf(buildLaneProject({ step: 'review', role: 'fixer', review: { phase: 'fix', rounds: 1, red: { log: 'x.log', tests: ['a'] } } }));
  assert.equal(red.lanes[0].build.session.fixing, undefined);
  assert.deepEqual(nowRow(red), Array(2).fill('Now: reading src/a.js · session running 3m'));
  // a fixer of another step's findings (security) is no review fixer
  const sec = viewOf(buildLaneProject({ step: 'security', at: 'security', role: 'fixer', review: { phase: 'fix' } }));
  assert.equal(sec.lanes[0].build.session.fixing, undefined);
  assert.deepEqual(nowRow(sec), Array(2).fill('Now: reading src/a.js · session running 3m'));
  for (const x of [reviewer, fixer, red, sec]) for (const lang of ['en', 'ru']) {
    const y = { ...x, ui: { ...x.ui, lang } };
    assert.equal(formatView(y), pane.paneLines(pane.render(y)).join('\n'), lang);
  }
});

// #01122 look: a build lane alone says its step once (no «Build: …» line) and its parts once (no plans count: the
// build path's plans are its parts), as a bar with the count; the bar falls back to the count on a narrow pane
const allMerged = (p) => {
  const file = path.join(p.root, '.planning', 'turbo', 'run', 'build-p5.json');
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const s of Object.values(json.slices)) Object.assign(s, { state: 'merged', pid: null });
  fs.writeFileSync(file, JSON.stringify(json));
  return p;
};
test('#01122 look: one build lane — the step once, the parts as a bar (dim once past build and green), the session row, aligned labels', async () => {
  const pane = await import('../mod/hooks/view-model.mjs');
  const E = '\x1b';
  const p = allMerged(buildLaneProject({ step: 'review', steps: DONE_BEFORE, role: 'fixer', review: { phase: 'fix', rounds: 0 } }));
  const base = viewOf(p);
  // the plans count of the lane line is the parts count again: left out
  const v = { ...base, lanes: [{ ...base.lanes[0], plans: { done: 4, total: 4 } }] };
  assert.deepEqual(formatView(v).split('\n').slice(0, 3), [
    'Phase 5 — reviewing the code · fix round 1 · 10m · all fine',
    '  Slices   ██████████  4 of 4',
    '  Now      fixing what the review found · reading src/a.js · session running 3m',
  ]);
  const ru = { ...v, ui: { ...v.ui, lang: 'ru' } };
  assert.deepEqual(formatView(ru, { color: true }).split('\n').slice(0, 3), [
    `${E}[32mФаза 5 — ревью кода · круг исправлений 1 · 10 мин · всё в порядке${E}[0m`,
    `${E}[2m  Части    ██████████  4 из 4${E}[0m`,
    '  Сейчас   исправляет найденное ревью · читает src/a.js · сессия идёт 3 мин',
  ]);
  // a narrow pane: the count alone where the bar does not fit (the pane's rows: 2 cells of indent, the label column)
  const narrow = (view, columns) => pane.paneLines(pane.render(view, { columns })).find((l) => /^ {2}(Slices|Части) /.test(l));
  assert.equal(narrow(v, 80), '  Slices   ██████████  4 of 4');
  assert.equal(narrow(v, 29), '  Slices   ██████████  4 of 4');
  assert.equal(narrow(v, 28), '  Slices   4 of 4');
  assert.equal(narrow(ru, 28), '  Части    4 из 4');
  // the bar never reads full before every part is merged, and shows one cell for the first
  const bar = (merged, total) => formatView({ ...v, lanes: [{ ...v.lanes[0], build: { ...v.lanes[0].build, merged, total } }] }).split('\n')[1];
  assert.equal(bar(19, 20), '  Slices   █████████░  19 of 20');
  assert.equal(bar(1, 20), '  Slices   █░░░░░░░░░  1 of 20');
  assert.equal(bar(0, 3), '  Slices   ░░░░░░░░░░  0 of 3');
  // before any part: no parts row; a stopped lane names its step and round once, its parts in the bar
  const early = viewOf(buildLaneProject({ state: false }));
  assert.deepEqual(formatView(early).split('\n').slice(0, 2), ['Phase 5 — starting the build · 10m · all fine', '']);
  const asked = buildLaneProject({ step: 'review', steps: DONE_BEFORE, review: { phase: 'fix', rounds: 1 } });
  writeLaneStatus(asked.root, '5', 'needs-owner', { reason: 'the review still finds CR-01' });
  const stopped = viewOf(asked);
  assert.deepEqual(formatView({ ...stopped, lanes: [{ ...stopped.lanes[0], plans: { done: 4, total: 4 } }] }).split('\n').slice(0, 2), ['Phase 5 stopped — waits for your decision · step: reviewing the code · fix round 2', '  Reason: the review still finds CR-01']);
  for (const x of [v, ru, early, stopped, { ...stopped, ui: ru.ui }]) assert.equal(formatView(x), pane.paneLines(pane.render(x)).join('\n'), x.ui.lang);
});

test('#01122 look: a build that is over keeps the build line as before', () => {
  const p = buildLaneProject({ step: 'close' });
  writeLaneStatus(p.root, '5', 'ready', { reason: 'x' });
  assert.ok(formatView(viewOf(p)).split('\n').includes('  Build finished: the phase is built and waits for its merge and close · slices 1 of 4 merged · 1 building · 1 waiting · 1 waits for you'), formatView(viewOf(p)));
});

// A lane that prepares or marks up beside the phase lane, and a second phase lane: the owner asked why the bar, the chain
// and the steps went away the moment a prep started
const PREP = { key: 'prep-6', job: 'prep', slot: 2, phase: '6', step: 'discuss', done: [], notes: {}, status: 'running', reason: '', sessionId: 's6', launchedAt: ago(4), elapsedMs: 240000, lastAt: ago(1), quiet: false, busy: null, wake: null, agents: [], push: null, plans: null, ci: { fixes: 0, rounds: 2 }, held: null, closeOwed: false, halted: null, limitAt: null, sitting: null, build: null };
const MARKUP = { ...PREP, key: 'annotate', job: 'annotate', slot: 3, phase: null, step: null, sessionId: 's7' };
const beside = (v, ...lanes) => ({ ...v, lanes: [{ ...v.lanes[0], slot: 1 }, ...lanes] });
const inLang = (v, lang) => ({ ...v, ui: { ...v.ui, lang } });
const HEAD = { en: { next: 'What comes next:', steps: 'Steps of phase 5:' }, ru: { next: 'Что дальше:', steps: 'Шаги фазы 5:' } };
const paneText = (pane, v, opts) => pane.paneLines(pane.render(v, opts));

test('one phase lane beside a prep keeps the look it has alone: the parts bar, the chain ahead, the steps under a heading that names the phase', async () => {
  const pane = await import('../mod/hooks/view-model.mjs');
  const alone = viewOf(buildLaneProject({ steps: { ...DONE_BEFORE, build: { state: 'running' } } }));
  const v = beside(alone, PREP);
  assert.deepEqual(formatView(v).split('\n'), [
    'Run — all fine',
    '2 lanes',
    'Phase 5 · lane 1 — building slices · 10m',
    '  Slices   ██░░░░░░░░  1 of 4 · 1 building · 1 waiting · 1 waits for you',
    '    05-02 · building · editing src/b.js · 6m',
    '    05-03 · waits for you',
    'Phase 6 · lane 2 — getting ready ahead: discussion · 4m',
    '  Now: thinking the phase through',
    '  last activity 1m ago',
    '',
    'What comes next:',
    '  code review → goal check → security check → acceptance → all tests → merge and close → end of the run',
    '  Nothing needed from you now',
    '',
    'Steps of phase 5:',
    '  ✓ start', '  ✓ discussion', '  ✓ work plan', '  ▶ building slices — now', '  · code review', '  · goal check', '  · security check', '  · acceptance', '  · all tests', '  · merge and close',
    '',
    'Supervisor running · phases 5–5',
  ]);
  assert.deepEqual(formatView(inLang(v, 'ru')).split('\n'), [
    'Прогон — всё в порядке',
    '2 полосы',
    'Фаза 5 · полоса 1 — собираю куски · 10 мин',
    '  Части    ██░░░░░░░░  1 из 4 · собираются 1 · в очереди 1 · ждут вас 1',
    '    05-02 · собирается · правит src/b.js · 6 мин',
    '    05-03 · ждёт вас',
    'Фаза 6 · полоса 2 — готовится заранее: обсуждение · 4 мин',
    '  Сейчас: обдумывает фазу',
    '  последнее действие 1 мин назад',
    '',
    'Что дальше:',
    '  ревью кода → сверка с целями → проверка защиты → приёмка → все тесты → слияние и закрытие → конец прогона',
    '  От вас сейчас ничего не нужно',
    '',
    'Шаги фазы 5:',
    '  ✓ начало', '  ✓ обсуждение', '  ✓ план работ', '  ▶ сборка кусков — сейчас', '  · ревью кода', '  · сверка с целями', '  · проверка защиты', '  · приёмка', '  · все тесты', '  · слияние и закрытие',
    '',
    'Супервизор работает · фазы 5–5',
  ]);
  // past two lanes as well: the phase lane stays open, calm as it is; the calm prep and the markup are one line each
  const three = beside(alone, PREP, MARKUP);
  assert.deepEqual(formatView(three).split('\n').slice(1, 8), ['3 lanes', ...formatView(v).split('\n').slice(2, 7), 'Lane 3 — working out which phases can run together · 4m']);
  for (const x of [v, three, beside(alone, MARKUP)]) for (const lang of ['en', 'ru']) {
    const y = inLang(x, lang);
    const lines = formatView(y).split('\n');
    const tail = (list) => list.slice(list.indexOf(HEAD[lang].next)).filter((l) => !/^(Phase steps|Шаги фазы|Steps of phase)/.test(l));
    assert.deepEqual(tail(lines), tail(formatView(inLang(alone, lang)).split('\n')), 'the chain, the needs and the steps are those of the lane alone');
    assert.ok(lines.includes(HEAD[lang].steps), lines.join('\n'));
    assert.equal(formatView(y), paneText(pane, y).join('\n'), lang);
  }
});

test('one phase lane of the older path beside a prep: its chain and its steps too; a red CI, a stop and the needs of the other lanes are said once', async () => {
  const pane = await import('../mod/hooks/view-model.mjs');
  const older = (over = {}) => { const v = viewOf(buildLaneProject({ path: null, state: false })); return { ...v, range: { from: '5', to: '6' }, lanes: [{ ...v.lanes[0], step: 'fanout', ...over }] }; };
  const v = beside(older(), PREP);
  const lines = formatView(v).split('\n');
  assert.deepEqual(lines.slice(lines.indexOf('What comes next:')), [
    'What comes next:', '  fixes → final check → acceptance → wrap-up → next phase', '  Nothing needed from you now', '',
    'Steps of phase 5:', '  ✓ freshness check', '  ✓ discussion', '  ✓ planning prep', '  ✓ planning', '  ✓ running plans', '  ▶ quality checks — now', '  · fixes', '  · final check', '  · acceptance', '  · wrap-up', '',
    'Supervisor running · phases 5–6',
  ]);
  const red = beside(older({ push: { outcome: 'pushed', sha: 'a1b2c3d', at: null, ci: 'red' }, ci: { fixes: 0, rounds: 0 } }), PREP);
  assert.deepEqual(formatView(red).split('\n').filter((l) => /CI red/.test(l)), ['Run — CI red — needs your decision'], 'the verdict says it, as for a lane alone');
  // the prep stopped: the needs are the run's, beside the chain of the phase lane
  const asks = formatView(beside(older(), { ...PREP, status: 'needs-owner', reason: 'which export format' })).split('\n');
  assert.deepEqual(asks.slice(asks.indexOf('What comes next:') + 1).slice(0, 2), ['  fixes → final check → acceptance → wrap-up → next phase', '  Needed from you: the phase waits for your decision — the reason is above']);
  // the phase stopped: ■ in the list; done: neither a chain nor steps, the needs stay; attended: its sitting says it
  const stopped = formatView(beside(older({ status: 'needs-owner', reason: 'x' }), PREP)).split('\n');
  assert.ok(stopped.includes('  ■ quality checks — stopped here') && !stopped.some((l) => l.includes('▶')), stopped.join('\n'));
  for (const x of [beside(older({ status: 'done', step: null }), PREP), { ...beside(older({ status: 'needs-owner' }), PREP), attended: ['5'] }]) {
    const l = formatView(x).split('\n');
    assert.deepEqual([l.some((y) => /→|[✓▶■]|Steps of phase/.test(y)), l[l.indexOf('What comes next:') + 1]], [false, '  Nothing needed from you now'], l.join('\n'));
  }
  // two preps, and a prep alone: no phase lane, so no chain and no steps
  for (const lanes of [[PREP, { ...PREP, key: 'prep-7', phase: '7', slot: 3 }], [PREP]]) assert.doesNotMatch(formatView({ ...v, lanes }), /→|Steps|steps/);
  for (const x of [v, red]) for (const lang of ['en', 'ru']) assert.equal(formatView(inLang(x, lang)), paneText(pane, inLang(x, lang)).join('\n'), lang);
});

test('two phase lanes: each has its steps on one line under its own, the parts bar only while its build step runs; no list, no chain', async () => {
  const pane = await import('../mod/hooks/view-model.mjs');
  const building = viewOf(buildLaneProject({ steps: { ...DONE_BEFORE, build: { state: 'running' } } }));
  const fixing = viewOf(allMerged(buildLaneProject({ step: 'review', steps: DONE_BEFORE, role: 'fixer', review: { phase: 'fix', rounds: 0 } })));
  const second = { ...fixing.lanes[0], key: '6', phase: '6', slot: 2, plans: { done: 4, total: 4 } };
  const v = { ...beside(building, second), range: { from: '5', to: '7' } };
  assert.deepEqual(formatView(v).split('\n'), [
    'Run — all fine',
    '2 lanes',
    'Phase 5 · lane 1 — building slices · 10m',
    '  ✓ start  ✓ discussion  ✓ work plan  ▶ building slices  · code review  · goal check  · security check  · acceptance  · all tests  · merge and close',
    '  Slices   ██░░░░░░░░  1 of 4 · 1 building · 1 waiting · 1 waits for you',
    '    05-02 · building · editing src/b.js · 6m',
    '    05-03 · waits for you',
    'Phase 6 · lane 2 — reviewing the code · fix round 1 · 10m',
    '  ✓ start  ✓ discussion  ✓ work plan  ✓ building slices  ▶ code review  · goal check  · security check  · acceptance  · all tests  · merge and close',
    '  Now      fixing what the review found · reading src/a.js · session running 3m',
    '',
    'What comes next:',
    '  Nothing needed from you now',
    '',
    'Supervisor running · phases 5–7',
  ]);
  const ru = formatView(inLang(v, 'ru')).split('\n');
  assert.deepEqual([ru[3], ru[4], ru[8]], [
    '  ✓ начало  ✓ обсуждение  ✓ план работ  ▶ сборка кусков  · ревью кода  · сверка с целями  · проверка защиты  · приёмка  · все тесты  · слияние и закрытие',
    '  Части    ██░░░░░░░░  1 из 4 · собираются 1 · в очереди 1 · ждут вас 1',
    '  ✓ начало  ✓ обсуждение  ✓ план работ  ✓ сборка кусков  ▶ ревью кода  · сверка с целями  · проверка защиты  · приёмка  · все тесты  · слияние и закрытие',
  ]);
  // past two lanes a calm lane is the line it was and its steps, nothing more: no bar, the parts counted by its plans
  const calm = { ...v, lanes: [{ ...v.lanes[0], plans: { done: 1, total: 4 } }, second, { ...PREP, key: 'prep-7', phase: '7', slot: 3 }] };
  assert.deepEqual(formatView(calm).split('\n').slice(1, 8), ['3 lanes', 'Phase 5 · lane 1 — building slices · 1 of 4 plans done · 10m', formatView(v).split('\n')[3], 'Phase 6 · lane 2 — reviewing the code · 4 of 4 plans done · 10m', formatView(v).split('\n')[8], 'Phase 7 · lane 3 — getting ready ahead: discussion · 4m', '']);
  for (const x of [v, calm]) for (const lang of ['en', 'ru']) assert.equal(formatView(inLang(x, lang)), paneText(pane, inLang(x, lang)).join('\n'), lang);
});

test('two phase lanes: the marks of a lane\'s one line are those of its list alone, whatever its state; none for an attended lane and one that is done', async () => {
  const pane = await import('../mod/hooks/view-model.mjs');
  const E = '\x1b';
  const other = { ...viewOf(buildLaneProject()).lanes[0], key: '6', phase: '6', slot: 2 };
  const recorded = (status, over = {}) => { const p = buildLaneProject({ step: 'review', steps: DONE_BEFORE, ...over }); writeLaneStatus(p.root, '5', status, { reason: 'x' }); return viewOf(p); };
  const dead = viewOf(buildLaneProject({ step: 'review', steps: DONE_BEFORE }));
  const older = (over) => { const v = viewOf(buildLaneProject({ path: null, state: false })); return { ...v, lanes: [{ ...v.lanes[0], ...over }] }; };
  const states = {
    running: [viewOf(buildLaneProject({ step: 'review', steps: DONE_BEFORE })), '▶ code review', null],
    'waits for the card of its step': [viewOf(buildLaneProject({ step: 'review', steps: DONE_BEFORE, review: { state: 'owner', question: 'ask-2', halt: 'review' } })), '■ code review', '31'],
    'its runner is gone': [{ ...dead, lanes: [{ ...dead.lanes[0], build: { ...dead.lanes[0].build, over: 'dead' } }] }, '■ code review', '33'],
    failed: [recorded('failed'), '■ code review', '31'],
    stopped: [older({ step: 'uat', status: 'needs-owner' }), '■ acceptance', '31'],
    halted: [older({ step: 'uat', halted: { at: ago(1) } }), '■ acceptance', '31'],
    paused: [older({ step: 'uat', status: 'paused-context' }), '■ acceptance', '33'],
    'its merge goes on': [older({ step: 'integrate', status: 'ready' }), '▶ merge into main', null],
    'built, its merge goes on': [recorded('ready', { step: 'close' }), '▶ merge and close', null],
    'its close is owed': [older({ step: 'integrate', status: 'ready', closeOwed: true }), '■ merge into main', '33'],
    done: [older({ step: null, status: 'done' }), null, null],
    attended: [{ ...older({ step: 'uat', status: 'needs-owner' }), attended: ['5'] }, null, null],
  };
  for (const [name, [alone, now, code]] of Object.entries(states)) for (const lang of ['en', 'ru']) {
    const x = inLang({ ...alone, lanes: [{ ...alone.lanes[0], slot: 1 }, other] }, lang);
    const all = formatView(x).split('\n');
    const one = formatView(inLang(alone, lang)).split('\n').filter((l) => /^ {2}[✓▶■·] /.test(l)).map((l) => l.trim().replace(/ — (now|stopped here|сейчас|остановилась здесь)$/, ''));
    const row = all.slice(0, all.findIndex((l) => / 6 · /.test(l))).filter((l) => /^ {2}[✓▶■·] /.test(l));
    assert.deepEqual(row, one.length ? [`  ${one.join('  ')}`] : [], `${name} ${lang}\n${all.join('\n')}`);
    if (lang === 'en') assert.equal(row.length ? /[▶■] [^✓·]+?(?= {2}|$)/.exec(row[0])?.[0] ?? null : null, now, name);
    if (row.length) assert.ok(formatView(x, { color: true }).split('\n').includes(code ? `${E}[${code}m${row[0]}${E}[0m` : row[0]), `${name}: its colour`);
    assert.equal(formatView(x), paneText(pane, x).join('\n'), `${name} ${lang}`);
  }
});

test('a narrow pane: the steps on one line wrap between two steps, each in its colour; the bar gives way to the count', async () => {
  const pane = await import('../mod/hooks/view-model.mjs');
  const alone = viewOf(buildLaneProject({ steps: { ...DONE_BEFORE, build: { state: 'running' } } }));
  const two = beside(alone, { ...alone.lanes[0], key: '6', phase: '6', slot: 2, status: 'failed' });
  const boxes = (n) => (typeof n === 'string' ? [] : [n, ...(n.children ?? []).flatMap(boxes)]);
  const [run, failed] = boxes(pane.render(two, { columns: 28 })).filter((n) => n.type === 'Box' && n.props.flexWrap === 'wrap');
  assert.deepEqual([run.props.flexDirection, run.props.columnGap, run.props.paddingLeft], ['row', 2, 2]);
  assert.deepEqual(run.children.map(pane.spanText), ['✓ start', '✓ discussion', '✓ work plan', '▶ building slices', '· code review', '· goal check', '· security check', '· acceptance', '· all tests', '· merge and close'], 'a step is one piece: a line never ends inside it');
  assert.ok(boxes(run).every((n) => n.props.wrap === undefined), 'nothing cut');
  assert.deepEqual([run.children[0].children[0].props.color, run.children[3].props, run.children[4].props], ['success', { bold: true }, { dimColor: true }]);
  assert.deepEqual([pane.spanText(failed.children[3]), failed.children[3].props], ['■ building slices', { color: 'error', bold: true }]);
  for (const x of [two, beside(alone, PREP)]) for (const [lang, bar, count] of [['en', '  Slices   ██░░░░░░░░  1 of 4 · ', '  Slices   1 of 4 · '], ['ru', '  Части    ██░░░░░░░░  1 из 4 · ', '  Части    1 из 4 · ']]) {
    assert.ok(paneText(pane, inLang(x, lang), { columns: 100 }).some((l) => l.startsWith(bar)), lang);
    const narrow = paneText(pane, inLang(x, lang), { columns: 28 });
    assert.ok(narrow.some((l) => l.startsWith(count)) && !narrow.some((l) => l.includes('█')), narrow.join('\n'));
  }
});

test('#01122 look: the chain of a build phase ends with the next phase the supervisor named, in the text view and the pane alike', async () => {
  const pane = await import('../mod/hooks/view-model.mjs');
  const p = buildLaneProject({ step: 'review', steps: DONE_BEFORE });
  p.sup = { ...p.sup, range: { from: '5', to: '6' }, next: { phase: '6', why: 'deps', waitsFor: ['5'] } };
  const v = viewOf(p);
  for (const [lang, chain] of [['en', '  goal check → security check → acceptance → all tests → merge and close → phase 6'], ['ru', '  сверка с целями → проверка защиты → приёмка → все тесты → слияние и закрытие → фаза 6']]) {
    const x = { ...v, ui: { ...v.ui, lang } };
    const lines = formatView(x).split('\n');
    assert.equal(lines[lines.indexOf(lang === 'ru' ? 'Что дальше:' : 'What comes next:') + 1], chain);
    assert.equal(formatView(x), pane.paneLines(pane.render(x)).join('\n'), lang);
  }
});

// A red CI the phase fixes itself is said by Now on the older path; a build lane has no Now of its own (nowOf), so
// with a question open (the verdict then speaks of the question) the pane said nothing of it but the band's CI ✗
test('a build lane whose red CI the phase fixes itself says so under its line, once, amber', async () => {
  const pane = await import('../mod/hooks/view-model.mjs');
  const E = '\x1b';
  const base = viewOf(buildLaneProject({ step: 'tests', at: 'tests', role: 'fixer', steps: DONE_BEFORE }));
  const red = (over = {}) => ({ ...base, ...over, lanes: [{ ...base.lanes[0], push: { outcome: 'pushed', sha: 'a1b2c3d', at: null, ci: 'red' }, ci: { fixes: 1, rounds: 2 } }] });
  const q = { id: 'q1', phase: '5', plan: '05-04', task: '1', kind: 'decision', header: 'Deploy', question: 'Deploy after green CI?', options: [{ label: 'Yes' }, { label: 'Stop' }], allowOther: true, state: 'open', rev: 1 };
  const asked = red({ questions: [q] });
  const line = (v, lang = 'en') => formatView({ ...v, ui: { ...v.ui, lang } }, { color: true }).split('\n').filter((l) => /CI red|CI красный/.test(l));
  assert.deepEqual(line(asked), [`${E}[33m  CI red — the phase fixes it itself (attempt 1 of 2), nothing needed from you${E}[0m`]);
  assert.deepEqual(line(asked, 'ru'), [`${E}[33m  CI красный — фаза чинит сама (попытка 1 из 2), от вас ничего не нужно${E}[0m`]);
  // with no question the verdict says it: not twice
  assert.equal(line(red()).length, 1);
  assert.match(line(red())[0], /^.*Phase 5 — running all tests .* · CI red — the phase fixes it itself/);
  // the pane draws the card as a card: the lines above it are the text view's
  const above = (lines) => lines.slice(0, lines.findIndex((l) => /^(Needs your answer|Нужен ваш ответ)/.test(l)));
  for (const lang of ['en', 'ru']) {
    const x = { ...asked, ui: { ...asked.ui, lang } };
    assert.deepEqual(above(pane.paneLines(pane.render(x))), above(formatView(x).split('\n')), lang);
    const y = { ...red(), ui: { ...base.ui, lang } };
    assert.equal(formatView(y), pane.paneLines(pane.render(y)).join('\n'), lang);
  }
});

test('the band names the build step', async () => {
  const pane = await import('../mod/hooks/view-model.mjs');
  assert.match(pane.bandLine(viewOf(buildLaneProject())), /phase 5: building slices/);
});

test('the word tables match the steps and the slice states', async () => {
  const pane = await import('../mod/hooks/view-model.mjs');
  // the pane carries the build's steps in order (it imports nothing); the text view uses them as well
  assert.deepEqual([...pane.BUILD_STEPS], [...BUILD_STEPS]);
  for (const words of [WORDS, pane.WORDS]) {
    for (const lang of ['en', 'ru']) {
      assert.deepEqual(Object.keys(words[lang].buildStep), [...BUILD_STEPS]);
      assert.deepEqual(Object.keys(words[lang].buildNoun), [...BUILD_STEPS]);
      assert.deepEqual(Object.keys(words[lang].sliceState), [...SLICE_STATES]);
    }
  }
});

// The goal check and the security audit beside the review's look at its fixes (lib/build.mjs startBeside): both at
// work, one done with its report waiting, the review on its own card, and a build that is gone.
test('several roles at work: the steps beside the review are marked at work or with a report ready, never done; each says what it does', async () => {
  const pane = await import('../mod/hooks/view-model.mjs');
  const session = (p) => JSON.parse(fs.readFileSync(path.join(p.root, '.planning', 'turbo', 'run', 'build-p5.json'), 'utf8')).steps.review.session;
  const project = ({ verify = {}, security = {}, review = {}, pid = 778 } = {}) => {
    const p = buildLaneProject({ step: 'review', steps: DONE_BEFORE, review: { phase: 'rereview', rounds: 1, ...review } });
    const file = path.join(p.root, '.planning', 'turbo', 'run', 'build-p5.json');
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    json.steps.verify = { beside: { code: 'c', before: null, ...verify }, session: { ...session(p), role: 'verifier', pid: verify.ended ? null : pid } };
    json.steps.security = { beside: { code: 'c', before: null, ...security }, session: { ...session(p), role: 'security', pid: security.ended ? null : pid } };
    fs.writeFileSync(file, JSON.stringify(json));
    return p;
  };
  const steps = (v) => formatView(v).split('\n').filter((l) => /^ {2}[✓▶·■] /.test(l)).slice(4, 8);
  const both = viewOf(project());
  assert.deepEqual(steps(both), ['  ▶ code review — now', '  ▶ goal check — now, beside the review', '  ▶ security check — now, beside the review', '  · acceptance']);
  assert.deepEqual(buildRows(both.lanes[0].build, 'en').slice(1, 4), ['Now: reading src/a.js · session running 3m', 'Now: goal check · reading src/a.js · session running 3m', 'Now: security check · reading src/a.js · session running 3m']);
  assert.ok(formatView(both).includes('  acceptance → all tests → merge and close → end of the run'), 'what comes next leaves out what runs');
  const one = viewOf(project({ verify: { ended: true, done: true } }));
  assert.deepEqual(steps(one), ['  ▶ code review — now', '  · goal check — its report is ready', '  ▶ security check — now, beside the review', '  · acceptance']);
  assert.equal(buildRows(one.lanes[0].build, 'en').some((r) => r.includes('goal check')), false);
  // a seat or the usage limit to wait for, a failure, a question: no report, and nobody at work
  for (const verify of [{ ended: true }, { waits: true }]) {
    const other = viewOf(project({ verify, pid: verify.waits ? null : 778 }));
    assert.equal(steps(other)[1], '  · goal check', JSON.stringify(verify));
    assert.equal(buildRows(other.lanes[0].build, 'en').some((r) => r.includes('goal check')), false);
    for (const lang of ['en', 'ru']) assert.equal(formatView({ ...other, ui: { ...other.ui, lang } }), pane.paneLines(pane.render({ ...other, ui: { ...other.ui, lang } })).join('\n'));
  }
  // the look is done, the others are not: the first of them has the label
  const last = project();
  const file = path.join(last.root, '.planning', 'turbo', 'run', 'build-p5.json');
  const json = JSON.parse(fs.readFileSync(file, 'utf8'));
  json.steps.review.session.pid = null;
  fs.writeFileSync(file, JSON.stringify(json));
  const rest = viewOf(last);
  assert.match(formatView(rest), /^ {2}Now {6}goal check · reading src\/a\.js · session running 3m\n {11}security check · reading/m);
  // the review's own card stops the review, not them
  const card = viewOf(project({ review: { state: 'owner', question: 'ask-2', halt: 'review' } }));
  assert.deepEqual(steps(card).slice(0, 3), ['  ■ code review — stopped here', '  ▶ goal check — now, beside the review', '  ▶ security check — now, beside the review']);
  // the build is gone: nothing reads as at work
  const gone = project();
  fs.mkdirSync(path.join(gone.root, '.planning', 'turbo', 'locks'), { recursive: true });
  fs.writeFileSync(path.join(gone.root, '.planning', 'turbo', 'locks', 'build-run-p5.json'), JSON.stringify({ pid: 999999, token: 't', startedAt: ago(600), beat: ago(590) }));
  const dead = viewOf(gone);
  assert.deepEqual(steps(dead).slice(0, 3), ['  ■ code review — stopped here', '  · goal check', '  · security check']);
  assert.equal(buildRows(dead.lanes[0].build, 'en').some((r) => r.startsWith('Now:')), false);
  // held: the supervisor does not run
  const held = { ...both, supervisor: { ...both.supervisor, running: false } };
  assert.deepEqual(steps(held).slice(0, 3), ['  ■ code review — stopped here', '  · goal check', '  · security check']);
  const two = { ...both, lanes: [both.lanes[0], { ...both.lanes[0], key: '6', phase: '6' }] };
  assert.match(formatView(two), /▶ code review {2}▶ goal check {2}▶ security check {2}· acceptance/);
  for (const x of [both, one, rest, card, dead, held, two]) for (const lang of ['en', 'ru']) {
    const y = { ...x, ui: { ...x.ui, lang } };
    assert.equal(formatView(y), pane.paneLines(pane.render(y)).join('\n'), lang);
    assert.deepEqual(buildRows(y.lanes[0].build, lang), pane.buildRows(y.lanes[0].build, lang));
  }
  assert.ok(formatView({ ...both, ui: { ...both.ui, lang: 'ru' } }).includes('▶ сверка с целями — сейчас, вместе с ревью'));
});
