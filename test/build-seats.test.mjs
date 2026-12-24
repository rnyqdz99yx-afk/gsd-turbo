import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildRig, claudeHome, sliceFiles, summaryText } from './helpers/build-fake.mjs';
import { compactPlan } from './helpers/slices.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { adoptRound, openBuild, runBuild, runStep, setStep } from '../lib/build.mjs';
import { readQuestions } from '../lib/questions.mjs';
import { writeOwnerStop } from '../lib/autostart.mjs';
import { loadBuildState } from '../lib/build-queue.mjs';
import { runDir } from '../lib/paths.mjs';

// The builder seats while merges are tested (#62, reported on 0.13.1: five seats, three slices finished at once; for their
// three merges and test runs two builders worked, and five slices whose only predecessor was tested long before stood ready).
const H = claudeHome();
after(() => H.restore());
const REL = '.planning/phases/05-demo';
const plan = (id, name, o = {}) => compactPlan({ id, files: [`src/${name}.js`, `test/${name}.test.js`], ...o });
const LIMIT = { timeout: 180000 };

// A build in its build step with these plans; every builder session with its slice, start and end (ms) in r.sessions, the
// fixers' in r.fixers. onEnd(id), onStart(id): called as a builder's session ends or begins.
async function rig(t, { plans, slices, config = {}, script = {}, before = null, onStart = () => {}, onEnd = () => {} }) {
  const r = await buildRig({ project: { config }, script: { slices, ...script } });
  const sessions = [];
  const fixers = [];
  const { runSession } = r.deps;
  r.deps.runSession = async (o) => {
    const one = { id: path.basename(o.cwd), at: Date.now(), end: null };
    (o.role === 'builder' ? sessions : fixers).push(one);
    if (o.role === 'builder') onStart(one.id);
    try {
      return await runSession(o);
    } finally {
      one.end = Date.now();
      if (o.role === 'builder') onEnd(one.id);
    }
  };
  for (const [id, text] of Object.entries(plans)) r.write(`${REL}/${id}-PLAN.md`, text);
  if (before) before(r);
  r.commit('docs: plans');
  const ctx = await openBuild(r.root, '5', { deps: r.deps });
  t.after(() => ctx.release());
  ctx.state.base = r.git('rev-parse', 'HEAD');
  adoptRound(ctx, { round: 0 });
  for (const s of ['begin', 'discuss', 'research', 'slice']) setStep(ctx.state, s, { state: 'done' });
  setStep(ctx.state, 'build', { state: 'running' });
  ctx.save();
  return { ...r, ctx, sessions, fixers };
}
// A slice whose own test waits until `file` is there (then it is as fast as any), at most cap ms: <file>.capped tells it gave
// up. So the tests after its merge run as long as the test needs them to.
const slowTest = (name, file, { value = 1, expect = 1, cap = 15000 } = {}) => ({
  [`src/${name}.js`]: `module.exports = () => ${value};\n`,
  [`test/${name}.test.js`]: [
    "const test = require('node:test');", "const assert = require('node:assert');", "const fs = require('node:fs');", `const file = ${JSON.stringify(file)};`,
    `test('${name}', async () => {`, `  const until = Date.now() + ${cap};`,
    '  while (!fs.existsSync(file) && Date.now() < until) await new Promise((ok) => setTimeout(ok, 30));',
    "  if (!fs.existsSync(file)) fs.writeFileSync(`${file}.capped`, '');", `  assert.equal(require('../src/${name}.js')(), ${expect});`, '});', '',
  ].join('\n'),
});
// One builder until slice <id> is merged, two from then on: the ready slices wait for a seat, and have one while that merge is
// tested. at(): called at that merge
function secondSeatAt(r, id, at = () => {}) {
  r.ctx.settings.maxBuilders = 1;
  r.ctx.deps.checkpoint = (n) => {
    if (n !== `merged:${id}`) return;
    r.ctx.settings.maxBuilders = 2;
    at();
  };
}
const mark = (name) => path.join(tmpDir('mark'), name);
const put = (file) => fs.writeFileSync(file, '');
const capped = (file) => fs.existsSync(`${file}.capped`);
const holds = (r, commit, sha) => {
  try {
    r.git('merge-base', '--is-ancestor', commit, sha);
    return true;
  } catch {
    return false;
  }
};
const times = (r, id) => r.sessions.filter((s) => s.id === id).length;
const allGreen = (r) => Object.values(r.ctx.state.slices).every((s) => (s.state === 'merged' && s.tests === 'green') || s.state === 'done-before');
// slice <id> built in the phase before this build: its files and its SUMMARY are in the base
const doneBefore = (id, name) => (r) => {
  for (const [f, text] of Object.entries(sliceFiles(name))) r.write(f, text);
  r.write(`${REL}/${id}-SUMMARY.md`, summaryText({ phaseSlug: '05-demo', plan: id }));
};
function every(t, fn) {
  const timer = setInterval(() => {
    try {
      if (fn()) clearInterval(timer);
    } catch { /* a file being written: again */ }
  }, 15);
  t.after(() => clearInterval(timer));
}

test('#62: after a green merge the slices it made ready start before the next finished slice is merged', LIMIT, async (t) => {
  const merged = mark('merged-01');
  const ended = mark('ended');
  const left = new Set(['05-02', '05-03']);
  const r = await rig(t, {
    plans: { '05-01': plan('05-01', 'a'), '05-02': plan('05-02', 'b'), '05-03': plan('05-03', 'c'), '05-04': plan('05-04', 'd', { deps: ['05-02'] }), '05-05': plan('05-05', 'e', { deps: ['05-03'] }) },
    config: { build: { max_builders: 3 } },
    // 05-02 and 05-03 end while the merge of 05-01 is tested: both stand in the merge queue
    slices: { '05-01': { files: slowTest('a', ended) }, '05-02': { files: sliceFiles('b'), waitFor: merged }, '05-03': { files: sliceFiles('c'), waitFor: merged }, '05-04': { files: sliceFiles('d') }, '05-05': { files: sliceFiles('e') } },
    onEnd: (id) => left.delete(id) && !left.size && put(ended),
  });
  r.ctx.deps.checkpoint = (n) => n === 'merged:05-01' && put(merged);
  assert.equal(await runStep(r.ctx, 'build'), 'done');
  const s = r.ctx.state.slices;
  assert.ok(allGreen(r) && !capped(ended), JSON.stringify(s));
  const [first, second] = ['05-02', '05-03'].sort((a, b) => s[a].at.merged.localeCompare(s[b].at.merged));
  const next = first === '05-02' ? '05-04' : '05-05';
  assert.ok(holds(r, s[first].merge, s[next].base), `${next} starts from the tested merge it needs`);
  assert.equal(holds(r, s[second].merge, s[next].base), false, `${next} started before ${second} was merged`);
});
