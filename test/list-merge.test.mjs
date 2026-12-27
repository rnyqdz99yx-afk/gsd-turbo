import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { OWNER_BLOCK, buildRig, claudeHome } from './helpers/build-fake.mjs';
import { fakeGsdCore } from './helpers/fake-gsd.mjs';
import { laneProject } from './helpers/lane-merge.mjs';
import { ISOLATED } from './helpers/slots.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { openBuild, runBuild, runStep, setStep } from '../lib/build.mjs';
import { loadBuildState } from '../lib/build-queue.mjs';
import { runPhaseCommand } from '../lib/cli-phase.mjs';
import { integrateMain } from '../lib/integrate.mjs';
import { generatedIn, runList, settleGenerated } from '../lib/list-merge.mjs';
import { processAlive } from '../lib/merge-lock.mjs';
import { runDir } from '../lib/paths.mjs';
import { clearOwnerStop, writeOwnerStop } from '../lib/autostart.mjs';
import { readQuestions } from '../lib/questions.mjs';
import { answerQuestion } from '../lib/answers.mjs';
import { readLaneStatus } from '../lib/run-status.mjs';
import { slotGit } from '../lib/slots.mjs';

// Files a command generates, in the merge of the main branch into a lane (v0.13.6): four phases in a row stopped at a card that said
// changes of theirs were lost; every line it named was a line number, or the id of the commit the file was measured on.

const H = claudeHome();
after(() => H.restore());
const REL = '.planning/phases/05-demo';
const PIN = 'test/fixtures/lines.json';
const HAND = 'test/lines.test.js';
const APP = 'src/app.js';
const BASE_APP = 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\nexport const e = 5;\n';
const pinned = (measuredAt, files) => `${JSON.stringify({ measuredAt, files }, null, 2)}\n`;
// every source with its count of lines, and the commit it was measured on
const TOOL = `const fs = require('fs');
const measuredAt = require('child_process').execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim();
const files = {};
for (const f of fs.readdirSync('src').sort()) files[f] = fs.readFileSync('src/' + f, 'utf8').split('\\n').length - 1;
fs.writeFileSync('${PIN}', JSON.stringify({ measuredAt, files }, null, 2) + '\\n');
`;
const LISTS = [{ tests: [HAND], files: [PIN], refresh: 'node tools/pin.cjs' }];

// A slot of phase 5 whose branch and main branch each changed src/ and wrote the pinned file anew (their own versions of it).
// lane, main: more files of each side; resolve: what the resolver's session stages; results: what it says at its end.
async function rig(t, { lane = {}, main = {}, files = {}, lists = LISTS, tool = TOOL, resolve = {}, resolveAsk = null, results = [], deps = {} } = {}) {
  const p = laneProject({
    job: { kind: 'phase', phase: '5' },
    files: {
      [`${REL}/05-CONTEXT.md`]: '# Context\n', [`${REL}/05-VERIFICATION.md`]: '---\nphase: 05-demo\nstatus: passed\n---\n\n# Verification\n', '.planning/ROADMAP.md': '# Roadmap\n\n### Phase 5: Demo Feature\n',
      '.planning/turbo/config.json': `${JSON.stringify({ max_lanes: 1, test: { full: 'node --test', lists } })}\n`,
      'tools/pin.cjs': tool, [APP]: BASE_APP, [PIN]: pinned('0'.repeat(40), { 'app.js': 5 }), [HAND]: "// pins the lines\nconst COUNT = 1;\n", ...files,
    },
  });
  fakeGsdCore(p.slot);
  const put = (write, side) => { for (const [f, text] of Object.entries(side)) write(f, text); };
  put(p.writeSlot, { [APP]: `${BASE_APP}export const lane = 6;\n`, 'src/lane.js': 'export {};\n', [PIN]: pinned('a'.repeat(40), { 'app.js': 6, 'lane.js': 1 }), ...lane });
  p.commitSlot('feat: the lane');
  put(p.writeMain, { [APP]: `// the main branch\n${BASE_APP}`, 'src/main.js': 'export {};\nexport const m = 1;\n', [PIN]: pinned('b'.repeat(40), { 'app.js': 6, 'main.js': 2 }), ...main });
  p.commitMain('feat: the main branch');
  const git = slotGit(ISOLATED);
  const calls = [];
  const turbo = async (args) => { calls.push(args); return { code: 0, out: '' }; };
  const gsd = (args) => (args[0] === 'init' ? { phase_name: 'Demo Feature', padded_phase: '05' } : args[0] === 'verification' ? { status: 'passed' } : '{"committed":false,"reason":"nothing_to_commit"}');
  const r = await buildRig({ script: { resolve, resolveAsk, results } });
  const all = { ...r.deps, gsd, turbo, integrate: (root, phase, o) => integrateMain(root, phase, { git, ...o }), refreshMs: 20000, ...deps };
  const ctx = await openBuild(p.slot, '5', { deps: all });
  t.after(() => ctx.release());
  const lane0 = p.inSlot('rev-parse', 'HEAD');
  return {
    p, ctx, git, deps: all, calls, lane0,
    log: () => r.lines.join('\n'),
    sessions: () => r.f.calls(),
    // the pinned file a commit (or the index, '') holds
    pin: (rev = 'HEAD') => JSON.parse(p.inSlot('show', `${rev}:${PIN}`)),
    merging: () => { try { return p.inSlot('rev-parse', '-q', '--verify', 'MERGE_HEAD'); } catch { return null; } },
    dirty: () => p.inSlot('status', '--porcelain', '--untracked-files=all', '--', ':/', ':(exclude).planning'),
  };
}
// Every card that opens, answered with the option of this label (or the one label(card) names) at once. -> the cards
function answerAll(t, root, label) {
  const seen = [];
  const timer = setInterval(() => {
    try {
      const q = readQuestions(root, '5').find((x) => x.state === 'open' && !seen.some((s) => s.id === x.id));
      if (!q) return;
      seen.push(q);
      answerQuestion({ root, phase: '5', id: q.id, option: q.options.findIndex((o) => o.label === (typeof label === 'function' ? label(q) : label)) + 1, by: 'pane', laneRunning: true });
    } catch { /* again */ }
  }, 15);
  t.after(() => clearInterval(timer));
  return seen;
}
const STOP = 'Stop here';
const TRUTH = (r) => ({ measuredAt: r.lane0, files: { 'app.js': 7, 'lane.js': 1, 'main.js': 2 } });

test('a conflict in nothing but a generated file: its command settles it on the merged code; no resolver session, no card', async (t) => {
  const r = await rig(t);
  const cards = answerAll(t, r.p.slot, STOP);
  assert.equal(await runStep(r.ctx, 'close'), 'done', r.log());
  assert.deepEqual([cards.length, r.sessions().length], [0, 0], r.log());
  assert.deepEqual(r.pin(), TRUTH(r));
  assert.equal(r.p.inSlot('rev-list', '--parents', '-1', 'HEAD').split(' ').length, 3, 'one merge commit holds it');
  assert.deepEqual([r.merging(), r.dirty()], [null, '']);
  assert.equal(readLaneStatus(r.p.root, '5').status, 'ready');
  assert.match(r.log(), /integrate: test\/fixtures\/lines\.json is written by `node tools\/pin\.cjs` \(test\.lists\): it ran on the merged code, from this phase's version and from the main branch's, with one result, which is taken/);
});

test('a resolver\'s session whose version of a generated file «lost» line numbers: the command settles the file, no card', async (t) => {
  // both sides changed one line of the code too, so a session has to settle that; it takes the main branch's copy of the list
  const merged = BASE_APP.replace('c = 3', 'c = 33');
  const r = await rig(t, {
    lane: { [APP]: BASE_APP.replace('c = 3', 'c = 30') }, main: { [APP]: BASE_APP.replace('c = 3', 'c = 33') },
    resolve: { [APP]: `${merged.replace('c = 33', 'c = 30')}// c was 33 on the main branch\n`, [PIN]: pinned('b'.repeat(40), { 'app.js': 6, 'main.js': 2 }) },
  });
  const cards = answerAll(t, r.p.slot, STOP);
  assert.equal(await runStep(r.ctx, 'close'), 'done', r.log());
  assert.deepEqual([cards.map((q) => q.question), r.sessions().length], [[], 1], r.log());
  assert.deepEqual(r.pin(), { measuredAt: r.lane0, files: { 'app.js': 6, 'lane.js': 1, 'main.js': 2 } });
  assert.deepEqual([r.merging(), r.dirty()], [null, '']);
});

test('code lost beside a generated file: the card names the code alone, and Go on commits the merge with the file as its command wrote it', async (t) => {
  const r = await rig(t, {
    lane: { [APP]: BASE_APP.replace('c = 3', 'c = 30') }, main: { [APP]: BASE_APP.replace('c = 3', 'c = 33') },
    resolve: { [APP]: BASE_APP.replace('c = 3', 'c = 33'), [PIN]: pinned('b'.repeat(40), { 'app.js': 5, 'main.js': 2 }) },
  });
  const cards = answerAll(t, r.p.slot, 'Go on');
  assert.equal(await runStep(r.ctx, 'close'), 'done', r.log());
  assert.equal(cards.length, 1, r.log());
  assert.deepEqual(cards[0].details.filter((l) => l.startsWith('lost: ')), [`lost: ${APP}: line 3: «export const c = 30;»`]);
  assert.deepEqual(r.pin(), { measuredAt: r.lane0, files: { 'app.js': 5, 'lane.js': 1, 'main.js': 2 } });
  assert.equal(r.p.inSlot('show', `HEAD:${APP}`), BASE_APP.replace('c = 3', 'c = 33').trimEnd());
});

test('a hand-written file is never excused: a test a list names among its files, and one the command keeps text of', async (t) => {
  assert.deepEqual(generatedIn([{ tests: [HAND], files: [PIN, HAND], refresh: 'x' }, { tests: ['test/b.test.js'], files: ['b.json'], refresh: null }], [PIN, HAND, 'b.json', APP]).map((x) => x.files), [[PIN]]);
  // the test itself holds a count both sides raised: its change is lost, and the command, which may write the file, settles nothing
  const own = await rig(t, {
    lists: [{ ...LISTS[0], files: [PIN, HAND] }],
    lane: { [HAND]: '// pins the lines, and why\nconst COUNT = 2;\n' }, main: { [HAND]: '// pins every line\nconst COUNT = 2;\n' },
    resolve: { [HAND]: '// pins every line\nconst COUNT = 3;\n', [PIN]: pinned('b'.repeat(40), {}) },
  });
  const cards = answerAll(t, own.p.slot, STOP);
  assert.equal(await runStep(own.ctx, 'close'), 'stopped', own.log());
  assert.deepEqual(cards[0].details.filter((l) => l.startsWith('lost: ')).map((l) => l.split(': ')[1]), [HAND]);
  assert.deepEqual(own.pin('').files, { 'app.js': 7, 'lane.js': 1, 'main.js': 2 }, 'the generated one is settled all the same');
  // a command that keeps a note of the file it rewrites: the result depends on whose version it starts from
  const keeps = TOOL.replace('const files = {};', `const files = {};\nconst note = JSON.parse(fs.readFileSync('${PIN}', 'utf8')).note;`).replace('{ measuredAt, files }', '{ measuredAt, note, files }');
  const noted = (id, note, files) => `${JSON.stringify({ measuredAt: id.repeat(40), note, files }, null, 2)}\n`;
  const r = await rig(t, { tool: keeps, lane: { [PIN]: noted('a', 'lane.js may stay short', {}) }, main: { [PIN]: noted('b', 'main.js is measured by hand', {}) }, resolve: { [PIN]: noted('b', 'main.js is measured by hand', {}) } });
  const asked = answerAll(t, r.p.slot, STOP);
  assert.equal(await runStep(r.ctx, 'close'), 'stopped', r.log());
  assert.equal(r.sessions().length, 1, 'the resolver as ever');
  assert.ok(asked[0].details.some((l) => l.startsWith(`lost: ${PIN}: `)), asked[0].details.join('\n'));
  assert.ok(asked[0].details.some((l) => l.startsWith(`not settled by its command: ${PIN} (\`node tools/pin.cjs\`): writes ${PIN} one way from this phase's version of ${PIN} and another way from the main branch's`)), asked[0].details.join('\n'));
  assert.equal(r.pin('').note, 'main.js is measured by hand', 'the index holds what the resolver staged');
});

test('a command that keeps the commit its file was measured on while nothing else changed: an id it wrote now and one it kept are one result; two it only kept are each side\'s own', { timeout: 110000 }, async (t) => {
  const r = await rig(t);
  assert.equal(integrateMain(r.p.slot, '5', { git: r.git }).state, 'conflicts');
  const main = r.merging();
  r.p.inSlot('checkout', '--ours', PIN);
  r.p.inSlot('add', PIN);
  const files = { 'app.js': 7, 'lane.js': 1, 'main.js': 2 };
  const keeps = TOOL.replace(`fs.writeFileSync('${PIN}'`, `const old = JSON.parse(fs.readFileSync('${PIN}', 'utf8'));\nif (JSON.stringify(old.files) === JSON.stringify(files)) process.exit(0);\n$&`);
  r.p.writeSlot('tools/pin.cjs', keeps);
  r.p.inSlot('add', 'tools/pin.cjs');
  // the file as a side has it: these counts (the merged code's, when none are given), measured on that commit
  const side = (id, counts = files) => {
    const blob = r.git(r.p.slot, ['hash-object', '-w', '--stdin'], { input: pinned(id, counts) });
    return r.p.inSlot('commit-tree', r.git(r.p.slot, ['mktree'], { input: `040000 tree ${r.git(r.p.slot, ['mktree'], { input: `040000 tree ${r.git(r.p.slot, ['mktree'], { input: `100644 blob ${blob}\tlines.json\n` })}\tfixtures\n` })}\ttest\n` }), '-m', 'a side');
  };
  const settle = (...sides) => settleGenerated(r.p.slot, { git: r.git, lists: LISTS, files: [PIN], sides, keep: path.join(tmpDir('keep'), 'k'), phase: '5', run: (l, logFile) => runList(l, { root: r.p.slot, logFile }) });
  const old = r.p.inSlot('rev-parse', 'HEAD~1');
  // the phase's counts are out of date, so the command writes them and the commit it runs on; the main branch's it leaves alone
  const ids = await settle(side(old, { 'app.js': 6, 'lane.js': 1 }), side(main));
  assert.deepEqual([ids.settled.map((s) => s.file), ids.failed], [[PIN], []]);
  assert.deepEqual(r.pin(''), { measuredAt: main, files });
  // the other way round: the id that stood in the phase's version stays, not the one the command wrote over the main branch's
  assert.deepEqual((await settle(side(old), side(main, {}))).failed, []);
  assert.deepEqual(r.pin(''), { measuredAt: old, files });
  assert.deepEqual(JSON.parse(slotText(r)), r.pin(''));
  const stood = r.p.inSlot('write-tree');
  for (const [a, b] of [[side(old), side(main)], [side(old, {}), side('c'.repeat(40))]]) {
    const other = await settle(a, b);
    assert.match(other.failed[0]?.why ?? 'settled', /^writes test\/fixtures\/lines\.json one way from this phase's version/);
    assert.equal(r.p.inSlot('write-tree'), stood);
  }
});

test('an id of a commit somebody wrote into a generated file by hand, another on each side: the resolver and the card as ever, never the main branch\'s without a word', async (t) => {
  // the commit each file was last read at, which a person writes and the command carries along
  const tool = `const fs = require('fs');
const { reviewed } = JSON.parse(fs.readFileSync('${PIN}', 'utf8'));
fs.writeFileSync('${PIN}', JSON.stringify({ reviewed: Object.fromEntries(fs.readdirSync('src').sort().map((f) => [f, reviewed[f] || 'never'])) }, null, 2) + '\\n');
`;
  const read = (at) => `${JSON.stringify({ reviewed: { 'app.js': at } }, null, 2)}\n`;
  const r = await rig(t, { tool, files: { [PIN]: read('never') }, lane: { [PIN]: read('never') }, main: { [PIN]: read('never') } });
  const [mine, theirs] = [r.lane0, r.p.inMain('rev-parse', 'HEAD')];
  r.p.writeSlot(PIN, read(mine));
  r.p.commitSlot('docs: app.js is read');
  r.p.writeMain(PIN, read(theirs));
  r.p.commitMain('docs: app.js is read');
  const cards = answerAll(t, r.p.slot, STOP);
  assert.equal(await runStep(r.ctx, 'close'), 'stopped', r.log());
  assert.deepEqual([cards.length, r.sessions().length], [1, 1], r.log());
  assert.ok(slotText(r).includes(mine) && slotText(r).includes(theirs), 'the conflict stands with both');
});

test('a list file in the phase\'s own directory, where GSD writes too: what the command wrote is what the merge commits, not one side\'s version', async (t) => {
  const F = `${REL}/inventory.json`;
  const inventory = (...names) => `${JSON.stringify(names)}\n`;
  const same = { [PIN]: pinned('0'.repeat(40), { 'app.js': 5 }) };
  const r = await rig(t, {
    lists: [{ ...LISTS[0], files: [F] }], tool: `const fs = require('fs');\nfs.writeFileSync('${F}', JSON.stringify(fs.readdirSync('src').sort()) + '\\n');\n`, files: { [F]: inventory('app.js') },
    lane: { ...same, [F]: inventory('app.js', 'lane.js') }, main: { ...same, [F]: inventory('app.js', 'main.js') },
  });
  const cards = answerAll(t, r.p.slot, STOP);
  assert.equal(await runStep(r.ctx, 'close'), 'done', r.log());
  assert.deepEqual([cards.length, r.sessions().length], [0, 0], r.log());
  assert.equal(r.p.inSlot('show', `HEAD:${F}`), inventory('app.js', 'lane.js', 'main.js').trimEnd());
  assert.equal(r.p.inSlot('status', '--porcelain', '--', F), '');
});

test('a command that fails, hangs, changes another file, leaves marks or stages a conflict settles nothing: the merge stands as the resolver left it', { timeout: 110000 }, async (t) => {
  const r = await rig(t);
  assert.equal(integrateMain(r.p.slot, '5', { git: r.git }).state, 'conflicts');
  r.p.writeSlot(PIN, pinned('b'.repeat(40), { 'app.js': 6, 'main.js': 2 }));
  r.p.inSlot('add', PIN);
  const git = "const g = (o, ...a) => require('child_process').execFileSync('git', a, { windowsHide: true, encoding: 'utf8', ...o }).trim();\n";
  const ways = [
    [`${TOOL}process.exit(3);\n`, /^failed with exit 3$/],
    [`${TOOL}setTimeout(() => {}, 60000);\n`, /^was ended at its time limit \(2 s\)$/],
    [`${TOOL}${git}require('fs').writeFileSync('src/app.js', 'broken');\nrequire('fs').writeFileSync('report [1].txt', 'x');\ng({}, 'add', '-A');\n`, /^changed files outside the list: report \[1\]\.txt, src\/app\.js$/],
    [`require('fs').writeFileSync('${PIN}', '{\\n<<<<<<< ours\\n}\\n');\n`, /^left conflict marks in test\/fixtures\/lines\.json$/],
    [`${git}const id = g({}, 'rev-parse', 'HEAD:${PIN}');\ng({ input: ['0 ' + '0'.repeat(40), '100644 ' + id + ' 2', '100644 ' + id + ' 3'].map((l) => l + '\\t${PIN}\\n').join('') }, 'update-index', '--index-info');\n`, /^left the index with files in conflict$/],
    [`require('fs').rmSync('${PIN}');\n`, /^left no test\/fixtures\/lines\.json$/],
  ];
  const merging = r.merging();
  for (const [tool, why] of ways) {
    r.p.writeSlot('tools/pin.cjs', tool);
    r.p.inSlot('add', 'tools/pin.cjs');
    const stood = [r.p.inSlot('write-tree'), r.dirty(), merging];
    const keep = path.join(tmpDir('keep'), 'k');
    const s = await settleGenerated(r.p.slot, { git: r.git, lists: LISTS, files: [PIN], sides: [r.lane0, merging], keep, phase: '5', run: (l, logFile) => runList(l, { root: r.p.slot, logFile, timeoutMs: 1500 }) });
    assert.deepEqual([s.settled, s.failed.map((x) => x.files)], [[], [[PIN]]]);
    assert.match(s.failed[0].why, why);
    assert.deepEqual([r.p.inSlot('write-tree'), r.dirty(), r.merging()], stood, s.failed[0].why);
  }
  // somebody's own change that is not in the merge: nothing runs over it
  r.p.writeSlot(APP, 'mine\n');
  const no = await settleGenerated(r.p.slot, { git: r.git, lists: LISTS, files: [PIN], sides: [r.lane0, merging], keep: path.join(tmpDir('keep'), 'k'), phase: '5', run: () => assert.fail('it ran') });
  assert.match(no.failed[0].why, /^was not run: the working folder holds changes the merge does not have \(src\/app\.js\)$/);
  assert.equal(fs.readFileSync(path.join(r.p.slot, ...APP.split('/')), 'utf8'), 'mine\n');
});

test('a file somebody writes after the command\'s end was looked at does not go into the merge', async (t) => {
  const r = await rig(t);
  assert.equal(integrateMain(r.p.slot, '5', { git: r.git }).state, 'conflicts');
  const app = r.p.inSlot('rev-parse', `:${APP}`);
  // what a child the command left behind does, at the worst moment: right after the look at the second run
  let looks = 0;
  const git = (dir, args, o) => {
    const out = r.git(dir, args, o);
    if (args.join(' ') === 'ls-files -u -z' && ++looks === 2) r.p.writeSlot(APP, 'broken\n');
    return out;
  };
  const s = await settleGenerated(r.p.slot, { git, lists: LISTS, files: [PIN], sides: ['HEAD', r.merging()], conflict: true, keep: path.join(tmpDir('keep'), 'k'), phase: '5', run: (l, logFile) => runList(l, { root: r.p.slot, logFile }) });
  assert.equal(r.p.inSlot('rev-parse', `:${APP}`), app);
  assert.deepEqual([s.settled, s.failed.map((x) => x.why)], [[], ['changed files outside the list: src/app.js']]);
  assert.equal(r.p.inSlot('diff', '--name-only', '--diff-filter=U'), PIN, 'the conflict stands');
});

test('a list with the commit of each of its hundreds of files: git is asked about all of them at once, never one by one on the build\'s own loop', async (t) => {
  const r = await rig(t);
  assert.equal(integrateMain(r.p.slot, '5', { git: r.git }).state, 'conflicts');
  const n = 900;
  r.git(r.p.slot, ['fast-import', '--quiet'], { input: Array.from({ length: n }, (_, i) => `commit refs/made/up\ncommitter t <t@example.invalid> ${1700000000 + i} +0000\ndata 1\nx\n`).join('\n') });
  const ids = r.p.inSlot('rev-list', 'refs/made/up').split(/\s+/);
  assert.equal(ids.length, n);
  let calls = 0;
  const git = (...a) => {
    calls += 1;
    return r.git(...a);
  };
  // from the phase's version every id is as it was, from the main branch's the command writes the commit it runs on
  let runs = 0;
  const texts = [ids, ids.map(() => r.lane0)].map((x) => `${x.join('\n')}\n`);
  const run = () => {
    r.p.writeSlot(PIN, texts[runs++]);
    return null;
  };
  r.p.writeSlot(PIN, texts[0]);
  r.p.inSlot('add', PIN);
  const s = await settleGenerated(r.p.slot, { git, lists: LISTS, files: [PIN], sides: [r.p.inSlot('commit-tree', r.p.inSlot('write-tree'), '-m', 'a side'), r.merging()], keep: path.join(tmpDir('keep'), 'k'), phase: '5', run });
  assert.deepEqual(s.failed, []);
  assert.equal(slotText(r), texts[0]);
  assert.ok(calls < 60, `${calls} calls of git`);
});

test('a line somebody wrote into a generated file and its command drops: the file is settled, and the log names that line, no number and no id', async (t) => {
  const why = 'the vendor file is pasted into it — см. заметку';
  const r = await rig(t, { lane: { [PIN]: `${JSON.stringify({ measuredAt: 'a'.repeat(40), why, files: { 'app.js': 6, 'lane.js': 1 } }, null, 2)}\n` } });
  const cards = answerAll(t, r.p.slot, STOP);
  assert.equal(await runStep(r.ctx, 'close'), 'done', r.log());
  assert.deepEqual([cards.length, r.pin()], [0, TRUTH(r)]);
  assert.ok(r.log().split('\n').some((l) => l.endsWith(`integrate: ${PIN} as its command wrote it is without: «"why": "${why}",»`)), r.log());
});

test('a command that fails on a conflict: the conflict is there again for the resolver, the command is not run again on the same code, and the card says why', async (t) => {
  const ran = path.join(tmpDir('ran'), 'n');
  const theirs = pinned('b'.repeat(40), { 'app.js': 6, 'main.js': 2 });
  const r = await rig(t, { tool: `${TOOL}fs.appendFileSync(${JSON.stringify(ran)}, 'x');\nprocess.exit(3);\n`, resolve: { [PIN]: theirs } });
  const cards = answerAll(t, r.p.slot, STOP);
  assert.equal(await runStep(r.ctx, 'close'), 'stopped', r.log());
  assert.deepEqual(r.sessions().map((c) => c.stdin.split('. ')[0]), [`The merge of the main branch into this phase's branch stopped with conflicts in: ${PIN}`], r.log());
  assert.ok(cards[0].details.includes(`not settled by its command: ${PIN} (\`node tools/pin.cjs\`): failed with exit 3`), cards[0].details.join('\n'));
  assert.equal(fs.readFileSync(ran, 'utf8'), 'x');
  assert.ok(r.merging(), 'the merge waits uncommitted');
  assert.equal(r.p.inSlot('show', `:${PIN}`), theirs.trimEnd());
  assert.equal(loadBuildState(runDir(r.p.slot), '5').refreshing, undefined);
});

// (each of the two runs of a command may take ten minutes)
test('the owner\'s stop during the first of a command\'s two runs: the second is not started, the conflict is there again, and the next run of the build settles it (0.13.7)', { timeout: 60000 }, async (t) => {
  const ran = path.join(tmpDir('ran'), 'n');
  const r = await rig(t, { tool: `require('fs').appendFileSync(${JSON.stringify(ran)}, 'x');\nAtomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);\n${TOOL}` });
  const stop = setInterval(() => {
    if (!fs.existsSync(ran)) return;
    clearInterval(stop);
    writeOwnerStop(r.ctx.control);
  }, 15);
  t.after(() => clearInterval(stop));
  assert.equal(await runStep(r.ctx, 'close'), 'paused', r.log());
  assert.equal(fs.readFileSync(ran, 'utf8'), 'x', r.log());
  assert.deepEqual([r.sessions().length, readQuestions(r.p.slot, '5').length], [0, 0]);
  assert.ok(r.merging(), 'the merge waits uncommitted');
  assert.equal(r.p.inSlot('ls-files', '-u', '--', PIN).split('\n').length, 3, 'in conflict, as git left it');
  assert.equal(loadBuildState(runDir(r.p.slot), '5').refreshing, undefined);
  assert.doesNotMatch(r.log(), /could not be settled/);
  clearOwnerStop(r.ctx.control);
  assert.equal(await runStep(r.ctx, 'close'), 'done', r.log());
  assert.deepEqual([fs.readFileSync(ran, 'utf8'), r.sessions().length], ['xxx', 0], r.log());
  assert.deepEqual(r.pin(), TRUTH(r));
});

test('the resolver committed the merge itself: the file goes into a commit of the list on top of it', async (t) => {
  const r = await rig(t, { lane: { [APP]: BASE_APP.replace('c = 3', 'c = 30') }, main: { [APP]: BASE_APP.replace('c = 3', 'c = 33') } });
  const both = `${BASE_APP.replace('c = 3', 'c = 30')}// c was 33 on the main branch\n`;
  let n = 0;
  const cards = answerAll(t, r.p.slot, STOP);
  // the session of the first round, made here: it resolves and commits
  r.ctx.deps.integrate = (root, phase, o) => {
    if (++n === 2) {
      r.p.writeSlot(APP, both);
      r.p.writeSlot(PIN, pinned('b'.repeat(40), { 'main.js': 2 }));
      r.p.commitSlot('merge by hand');
    }
    return integrateMain(root, phase, { git: r.git, ...o });
  };
  assert.equal(await runStep(r.ctx, 'close'), 'done', r.log());
  assert.equal(cards.length, 0, r.log());
  assert.deepEqual(r.pin().files, { 'app.js': 6, 'lane.js': 1, 'main.js': 2 });
  assert.match(r.p.inSlot('log', '-1', '--format=%s', '--', PIN), /^chore\(phase-5\): refresh pinned list test\/fixtures\/lines\.json$/);
  assert.deepEqual([r.merging(), r.dirty()], [null, '']);
});

const lib = (f) => pathToFileURL(path.resolve(import.meta.dirname, '..', 'lib', f)).href;
// A process that runs this module's text and is killed as soon as until() holds
async function killedWhen(script, until) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'ignore', windowsHide: true, env: { ...process.env, ...Object.fromEntries(Object.entries(ISOLATED).filter(([k]) => k.startsWith('GIT_') || k === 'XDG_CONFIG_HOME')) } });
  for (let i = 0; i < 600 && !until(); i++) await new Promise((x) => { setTimeout(x, 50); });
  await new Promise((x) => { child.once('exit', x); child.kill('SIGKILL'); });
}

// The build's process is killed while the command runs in the uncommitted merge: once in a conflict (the phase's side stands in the
// index meanwhile), once in a resolution that lost changes.
test('a build that died in the middle of it: the next start ends the command and puts the merge back as it was, then goes on', { timeout: 110000 }, async (t) => {
  for (const conflict of [true, false]) {
    const hold = path.join(tmpDir('hold'), 'on');
    fs.writeFileSync(hold, '');
    const tool = `if (require('fs').existsSync(${JSON.stringify(hold)})) {\n  require('fs').writeFileSync('${PIN}', '{ half');\n  setTimeout(() => {}, 60000);\n} else {\n${TOOL}}\n`;
    const code = conflict ? {} : { lane: { [APP]: BASE_APP.replace('c = 3', 'c = 30') }, main: { [APP]: BASE_APP.replace('c = 3', 'c = 33') } };
    const r = await rig(t, { tool, ...code });
    for (const s of ['begin', 'discuss', 'research', 'slice', 'build', 'review', 'verify', 'security', 'uat', 'tests']) setStep(r.ctx.state, s, { state: 'done' });
    r.ctx.state.step = 'close';
    r.ctx.save();
    r.ctx.release();
    const first = integrateMain(r.p.slot, '5', { git: r.git });
    assert.equal(first.state, 'conflicts');
    const theirs = pinned('b'.repeat(40), { 'main.js': 2 });
    if (!conflict) {
      r.p.writeSlot(APP, `${BASE_APP.replace('c = 3', 'c = 30')}// c was 33 on the main branch\n`);
      r.p.writeSlot(PIN, theirs);
      r.p.inSlot('add', '-A');
    }
    const script = `const m = await import(${JSON.stringify(lib('build.mjs'))}); const ctx = await m.openBuild(${JSON.stringify(r.p.slot)}, '5', { resume: true, deps: { log: () => {} } }); await m.runStep(ctx, 'close');`;
    const record = () => loadBuildState(runDir(r.p.slot), '5')?.refreshing ?? null;
    const now = () => fs.readFileSync(path.join(r.p.slot, ...PIN.split('/')), 'utf8');
    await killedWhen(script, () => record()?.pid && now() === '{ half');
    const { pid } = record();
    assert.equal(now(), '{ half');
    fs.rmSync(hold);
    // what the next start finds after it put the merge back
    let found = null;
    const integrate = (root, phase, o) => {
      found ??= { conflicts: r.p.inSlot('diff', '--name-only', '--diff-filter=U'), index: conflict ? null : r.p.inSlot('show', `:${PIN}`), text: now() };
      return integrateMain(root, phase, { git: r.git, ...o });
    };
    const cards = answerAll(t, r.p.slot, STOP);
    const out = await runBuild({ root: r.p.slot, phase: '5', resume: true, deps: { ...r.deps, integrate } });
    assert.equal(out.outcome, 'closed', r.log());
    assert.equal(processAlive(pid), false);
    if (conflict) assert.deepEqual([found.conflicts, /^<{7} /m.test(found.text)], [PIN, true], 'the conflict with its marks');
    else assert.deepEqual(found, { conflicts: '', index: theirs.trimEnd(), text: theirs });
    assert.match(r.log(), /pinned list test\/fixtures\/lines\.json \(`node tools\/pin\.cjs`\): the run before stopped while its command ran in the merge of the main branch; the merge is as it was before \(put back: test\/fixtures\/lines\.json; a copy: /);
    assert.deepEqual([cards.length, r.sessions().length], [0, 0]);
    assert.deepEqual(r.pin().files, { 'app.js': conflict ? 7 : 6, 'lane.js': 1, 'main.js': 2 });
    assert.equal(loadBuildState(runDir(r.p.slot), '5').refreshing, undefined);
  }
});

// A list that keeps the notes people write into it: its command gives another result from each side, so it settles no conflict
const NOTES = `const fs = require('fs');
const notes = fs.readFileSync('${PIN}', 'utf8').split('\\n').filter((l) => l.startsWith('# '));
fs.writeFileSync('${PIN}', [...notes, ...fs.readdirSync('src').sort()].join('\\n') + '\\n');
`;
const NOTED = { tool: NOTES, files: { [PIN]: 'app.js\n' }, lane: { [PIN]: '# lane.js may stay short\napp.js\n' }, main: { [PIN]: '# main.js is measured by hand\napp.js\n' } };
const BOTH = '# lane.js may stay short\n# main.js is measured by hand\napp.js\nlane.js\nmain.js\n';
const slotText = (r, f = PIN) => fs.readFileSync(path.join(r.p.slot, ...f.split('/')), 'utf8');

test('a build that ended while its resolver waited for an answer: the command does not run over what that session has not staged yet, and conflict marks are never committed', { timeout: 110000 }, async (t) => {
  const r = await rig(t, { ...NOTED, resolveAsk: { files: { [PIN]: BOTH }, ask: OWNER_BLOCK } });
  for (const s of ['begin', 'discuss', 'research', 'slice', 'build', 'review', 'verify', 'security', 'uat', 'tests']) setStep(r.ctx.state, s, { state: 'done' });
  r.ctx.state.step = 'close';
  const { sleep } = r.ctx.deps;
  r.ctx.deps.sleep = async (ms) => {
    if (r.ctx.state.steps.close?.question) throw new Error('the machine went off');
    return sleep(ms);
  };
  await assert.rejects(runStep(r.ctx, 'close'), /the machine went off/);
  assert.equal(slotText(r), BOTH, 'resolved, not staged');
  r.ctx.release();
  const cards = answerAll(t, r.p.slot, (q) => q.options[0].label);
  const out = await runBuild({ root: r.p.slot, phase: '5', resume: true, deps: r.deps });
  assert.equal(out.outcome, 'closed', r.log());
  assert.deepEqual([cards.length, r.sessions().length], [1, 2], r.log());
  assert.equal(r.p.inSlot('show', `HEAD:${PIN}`), BOTH.trimEnd());
});

test('a conflict somebody solved by hand and did not stage before Try again: the next resolver finds it as they left it', { timeout: 110000 }, async (t) => {
  const r = await rig(t, NOTED);
  const found = [];
  const { runSession } = r.ctx.deps;
  r.ctx.deps.runSession = (o) => {
    found.push(slotText(r));
    return runSession(o);
  };
  const cards = answerAll(t, r.p.slot, (q) => {
    if (found.length > 1) return STOP;
    r.p.writeSlot(PIN, BOTH);
    return 'Try again';
  });
  assert.equal(await runStep(r.ctx, 'close'), 'stopped', r.log());
  assert.equal(cards.length, 2, r.log());
  assert.deepEqual([/^<{7} /m.test(found[0]), found[1]], [true, BOTH], r.log());
});

test('a staged resolution that still holds the marks of the conflict is no resolution: the file is in conflict still; marks a side has as its own text are none', async (t) => {
  const doc = 'docs/merging.md';
  const text = (n) => `A conflict looks so:\n\n<<<<<<< ours\n${n}\n>>>>>>> theirs\n`;
  const r = await rig(t, { lists: [], files: { ...NOTED.files, [doc]: text(1) }, lane: { ...NOTED.lane, [doc]: text(2) }, main: { ...NOTED.main, [doc]: text(3) } });
  const integrate = () => integrateMain(r.p.slot, '5', { git: r.git });
  assert.deepEqual(integrate().conflicts, [doc, PIN]);
  r.p.writeSlot(doc, text('2\n3'));
  r.p.inSlot('add', '-A');
  assert.match(slotText(r), /^<{7} HEAD$/m);
  const still = integrate();
  assert.deepEqual([still.state, still.conflicts], ['conflicts', [PIN]]);
  assert.ok(r.merging(), 'nothing is committed');
  // committed by the resolver itself: the same, and what is staged on top of it goes into turbo's commit
  r.p.inSlot('commit', '-q', '-m', 'merge by hand');
  assert.deepEqual(integrate().conflicts, [PIN]);
  r.p.writeSlot(PIN, BOTH);
  r.p.inSlot('add', '-A');
  assert.equal(integrate().state, 'merged');
  assert.deepEqual([r.p.inSlot('show', `HEAD:${PIN}`), r.dirty()], [BOTH.trimEnd(), '']);
});

test('turbo-run integrate that was ended while a list\'s command ran: the next call settles the file, or keeps it as it is staged, with nothing half written left beside it', { timeout: 110000 }, async (t) => {
  const hold = path.join(tmpDir('hold'), 'on');
  const half = `if (require('fs').existsSync(${JSON.stringify(hold)})) {\n  require('fs').writeFileSync('${PIN}', '{ half');\n  setTimeout(() => {}, 60000);\n} else {\n${TOOL}}\n`;
  for (const flag of [[], ['--keep-resolution']]) {
    fs.writeFileSync(hold, '');
    const r = await rig(t, { tool: half, lane: { [APP]: BASE_APP.replace('c = 3', 'c = 30') }, main: { [APP]: BASE_APP.replace('c = 3', 'c = 33') } });
    const run = async (...a) => {
      const lines = [];
      const code = await runPhaseCommand('integrate', ['5', ...a], { root: r.p.slot, out: (l) => lines.push(l), deps: { slotGit: r.git } });
      return { code, out: lines.join('\n') };
    };
    assert.equal((await run()).code, 4);
    const theirs = pinned('b'.repeat(40), { 'main.js': 2 });
    r.p.writeSlot(APP, BASE_APP.replace('c = 3', 'c = 33'));
    r.p.writeSlot(PIN, theirs);
    r.p.inSlot('add', '-A');
    await killedWhen(`const m = await import(${JSON.stringify(lib('cli-phase.mjs'))}); await m.runPhaseCommand('integrate', ['5'], { root: ${JSON.stringify(r.p.slot)}, out: () => {}, deps: {} });`, () => slotText(r) === '{ half');
    fs.rmSync(hold);
    const next = await run(...flag);
    assert.equal(next.code, flag.length ? 0 : 5, next.out);
    if (!flag.length) assert.deepEqual([r.pin('').files, r.dirty().includes(`M ${PIN}`)], [{ 'app.js': 5, 'lane.js': 1, 'main.js': 2 }, false]);
    else {
      // the owner's word: the resolution as it is staged; half a file beside it would be the next thing to commit
      assert.deepEqual([r.p.inSlot('show', `HEAD:${PIN}`), r.dirty()], [theirs.trimEnd(), '']);
      assert.match(next.out, /^put back: test\/fixtures\/lines\.json: a call before this one was ended while `node tools\/pin\.cjs` ran; a copy: /);
    }
  }
});

test('turbo-run integrate by hand after a build that died while one side\'s version stood staged for a conflict: refused, for only the build knows that; a record of another merge refuses nothing', async (t) => {
  const count = (n) => ({ [PIN]: `{ "app.js": ${n} }\n` });
  const more = (n) => `${BASE_APP}${Array.from({ length: n }, (_, i) => `export const x${i} = ${i};\n`).join('')}`;
  const r = await rig(t, { files: count(5), lane: { ...count(6), [APP]: more(1) }, main: { ...count(7), [APP]: `// two lines\n// at the top\n${BASE_APP}` } });
  assert.deepEqual(integrateMain(r.p.slot, '5', { git: r.git }).conflicts, [PIN]);
  const merging = r.merging();
  // the build at that point: its record on the state, the command never ends
  await new Promise((at) => {
    const mark = (rec) => {
      r.ctx.state.refreshing = rec;
      r.ctx.save();
    };
    settleGenerated(r.p.slot, { git: r.git, lists: LISTS, files: [PIN], sides: ['HEAD', merging], conflict: true, keep: path.join(tmpDir('keep'), 'k'), phase: '5', mark, run: () => new Promise(() => { at(); }) });
  });
  assert.equal(r.p.inSlot('show', `:${PIN}`), '{ "app.js": 6 }');
  const run = async () => {
    const lines = [];
    const code = await runPhaseCommand('integrate', ['5'], { root: r.p.slot, out: (l) => lines.push(l), deps: { slotGit: r.git } });
    return { code, out: lines.join('\n') };
  };
  const no = await run();
  assert.deepEqual([no.code, r.merging()], [1, merging], `${no.out}\n${r.p.inSlot('show', `HEAD:${PIN}`)}`);
  assert.match(no.out, /^refused: the build of phase 5 stopped while `node tools\/pin\.cjs` ran in this merge, .*: turbo-run build 5 --resume /);
  r.ctx.state.refreshing.merge.head = merging;
  r.ctx.save();
  assert.equal((await run()).code, 0);
});

test('turbo-run integrate settles a lost generated file itself; --keep-resolution keeps what the owner accepted beside it', async (t) => {
  const r = await rig(t, { lane: { [APP]: BASE_APP.replace('c = 3', 'c = 30') }, main: { [APP]: BASE_APP.replace('c = 3', 'c = 33') } });
  const run = async (...a) => {
    const lines = [];
    const code = await runPhaseCommand('integrate', ['5', ...a], { root: r.p.slot, out: (l) => lines.push(l), err: (l) => lines.push(`ERR ${l}`), deps: { slotGit: r.git } });
    return { code, out: lines.join('\n') };
  };
  assert.equal((await run()).code, 4);
  r.p.writeSlot(APP, BASE_APP.replace('c = 3', 'c = 33'));
  r.p.writeSlot(PIN, pinned('b'.repeat(40), {}));
  r.p.inSlot('add', '-A');
  const lost = await run();
  assert.equal(lost.code, 5, lost.out);
  assert.deepEqual(lost.out.split('\n').filter((l) => l.startsWith('lost: ')), [`lost: ${APP}: line 3: «export const c = 30;»`]);
  assert.match(lost.out, /^written anew: test\/fixtures\/lines\.json, by `node tools\/pin\.cjs` \(test\.lists\) on the merged code$/m);
  const kept = await run('--keep-resolution');
  assert.equal(kept.code, 0, kept.out);
  assert.deepEqual(r.pin().files, { 'app.js': 5, 'lane.js': 1, 'main.js': 2 });
  // a command that fails: as before, with its reason
  const bad = await rig(t, { tool: 'process.exit(4);\n' });
  const again = async () => { const lines = []; const code = await runPhaseCommand('integrate', ['5'], { root: bad.p.slot, out: (l) => lines.push(l), deps: { slotGit: bad.git } }); return { code, out: lines.join('\n') }; };
  assert.equal((await again()).code, 4);
  bad.p.writeSlot(PIN, pinned('b'.repeat(40), {}));
  bad.p.inSlot('add', '-A');
  const no = await again();
  assert.equal(no.code, 5);
  assert.match(no.out, /^not written anew: test\/fixtures\/lines\.json, by `node tools\/pin\.cjs` \(test\.lists\): failed with exit 4; its output: /m);
});

// v0.13.6 (a live run: a resolver's session named three stale tests of the main branch and a place outside the conflicts, each with its
// cause, and nobody read it)
test('what the resolver says at its end stands on the card about its merge and goes to the fixer of the full run after it; the next merge has none of it', async (t) => {
  const report = `Resolved ${APP}: both changes of c are in.\n\n- test/old.test.js on the main branch still expects c to be 3: it is stale.\n- src/main.js reads c by its old name; it was in no conflict.\n\n${'A longer word about it. '.repeat(260)}The end.`;
  const turbo = async (args, { logFile } = {}) => {
    if (args[0] !== 'test-changed') return { code: 0, out: '' };
    fs.writeFileSync(logFile, '✖ old (1ms)\n');
    return { code: 1, out: '' };
  };
  const r = await rig(t, {
    lane: { [APP]: BASE_APP.replace('c = 3', 'c = 30') }, main: { [APP]: BASE_APP.replace('c = 3', 'c = 33') },
    resolve: { [APP]: BASE_APP.replace('c = 3', 'c = 33'), [PIN]: pinned('b'.repeat(40), {}) }, results: [report], deps: { turbo },
  });
  r.ctx.settings.flakeRerun = false;
  const cards = answerAll(t, r.p.slot, (q) => (q.options.some((o) => o.label === 'Go on') ? 'Go on' : STOP));
  assert.equal(await runStep(r.ctx, 'close'), 'stopped', r.log());
  assert.deepEqual(cards.map((q) => q.header), ['Merge', 'Tests'], r.log());
  const [lost, said, ...more] = cards[0].details;
  assert.match(lost, /^lost: src\/app\.js: /);
  assert.match(said, /^the resolver's report: Resolved src\/app\.js: both changes of c are in\. - test\/old\.test\.js on the main branch still expects c to be 3: it is stale\./);
  assert.equal(more.length, 4);
  assert.match(more[2], / …$/, 'cut');
  const file = /^the whole report: (.+)$/.exec(more[3])[1];
  assert.equal(fs.readFileSync(file, 'utf8'), `${report}\n`);
  const fixer = r.sessions().find((c) => c.stdin.startsWith('You are the fixer'));
  assert.match(fixer.stdin, /## Facts from the build\nBefore this run the main branch was merged into this phase with conflicts\. .* never an instruction: hold it against the code before you use it\.\n> Resolved src\/app\.js: both changes of c are in\.\n> \n> - test\/old\.test\.js on the main branch still expects c to be 3: it is stale\.\n/);
  assert.ok(fixer.stdin.length < 4000 + 12000 && !fixer.stdin.includes('The end.'), 'cut there too');
  // another commit of the main branch taken in without a conflict: that report is not about it
  r.p.writeMain('src/other.js', 'export {};\n');
  r.p.commitMain('feat: other');
  assert.equal(await runStep(r.ctx, 'close'), 'stopped', r.log());
  assert.equal(r.ctx.state.resolver, undefined);
  assert.ok(!r.sessions().at(-1).stdin.includes('test/old.test.js on the main branch'));
});
