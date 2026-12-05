import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { rolePrompt } from '../lib/roles.mjs';
import { lintSlices } from '../lib/slice-lint.mjs';
import { COPIED_GRAMMAR, repairDecisionBullets } from '../lib/decision-bullets.mjs';
import { slicePhase, compactPlan, DEMO_INFO } from './helpers/slices.mjs';
import { REAL_CORE as core, NO_REAL_GSD } from './helpers/real-gsd.mjs';

// spec §6.9: the plans and summaries the build path's prompts show are files the installed GSD reads as planned,
// executed and complete. The format is cut out of the rendered prompts, never retyped: a failure here means the role
// copy drifted from GSD — fix the copy (roles/*.md), not this test.
const SKIP = { skip: NO_REAL_GSD, timeout: 300000 };

const REL = '.planning/phases/05-demo';
const NO_SIGNALS = { research: { yes: false, why: '' }, security: { yes: false, why: '' } };

function project(opts) {
  const root = slicePhase(opts);
  const dir = path.join(root, ...REL.split('/'));
  const tool = (...args) => {
    const r = spawnSync(process.execPath, [path.join(core, 'bin', 'gsd-tools.cjs'), ...args, '--cwd', root], { encoding: 'utf8', windowsHide: true });
    const at = r.stdout.search(/[{[]/);
    assert.ok(at >= 0, `gsd-tools ${args.join(' ')}: exit ${r.status}, no JSON: ${r.stdout}${r.stderr}`);
    return JSON.parse(r.stdout.slice(at));
  };
  const commit = (msg) => {
    execFileSync('git', ['add', '-A'], { cwd: root, stdio: 'pipe' });
    execFileSync('git', ['commit', '-q', '-m', msg], { cwd: root, stdio: 'pipe' });
  };
  const contextPath = path.join(dir, '05-CONTEXT.md');
  return { root, dir, tool, commit, contextPath };
}

// The text between the first two ``` lines of a prompt.
function block(p) {
  const lines = p.split('\n');
  const a = lines.indexOf('```');
  const b = lines.indexOf('```', a + 1);
  assert.ok(a >= 0 && b > a, 'the prompt shows a fenced format');
  return `${lines.slice(a + 1, b).join('\n')}\n`;
}

// The slicer's plan format as two slices: 05-01, and 05-02 depending on it.
function slicePlans({ root, contextPath }) {
  const t = block(rolePrompt('slicer', { root, phase: '5', contextPath, info: DEMO_INFO, signals: NO_SIGNALS, lang: 'en' }));
  assert.ok(t.includes('pattern: "./b.js"') && t.includes('autonomous: true\n'), 'the slicer format has a key link pattern');
  // 05-01 is a spike slice (spike: true, a key GSD ignores)
  const one = t.replace('plan: NN', 'plan: 01').replace('REQ-01', 'DEMO-01').replace('autonomous: true\n', 'autonomous: true\nspike: true\n');
  const two = t.replace('plan: NN', 'plan: 02').replace('REQ-01', 'DEMO-02').replace('wave: 1', 'wave: 2').replace('depends_on: []', 'depends_on: ["05-01"]')
    .replaceAll('src/a.js', 'src/b.js').replaceAll('test/a.test.js', 'test/b.test.js').replaceAll('D-01', 'D-02')
    .replace('to: "src/b.js"', 'to: "src/a.js"').replace('pattern: "./b.js"', 'pattern: "./a.js"').replace('a.js imports greet from b.js', 'b.js imports hi from a.js');
  assert.notEqual(one, t, 'the slicer format has plan: NN and REQ-01');
  assert.match(two, /^plan: 02$/m);
  return [one, two];
}

// The code the two slices' key links describe: a.js imports b.js, b.js imports a.js.
function writeSources(root) {
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.js'), "import { greet } from './b.js';\nexport const hi = () => greet();\n");
  fs.writeFileSync(path.join(root, 'src', 'b.js'), "import { hi } from './a.js';\nexport const greet = () => 'hi';\nexport const again = () => hi();\n");
}

// The builder's SUMMARY format filled for a plan: the requirements, x for every other placeholder.
function summary({ root, contextPath, dir }, id, req, { status = 'complete', check = 'PASSED' } = {}) {
  const t = block(rolePrompt('builder', { root, phase: '5', contextPath, planPath: path.join(dir, `${id}-PLAN.md`), lang: 'en' }));
  assert.ok(t.includes("<every id of the plan's requirements>"));
  assert.ok(t.includes('status: complete'));
  const text = t.replace("<every id of the plan's requirements>", req).replace(/<[^>\n]*>/g, 'x').replace('status: complete', `status: ${status}`);
  return `${text}\n## Self-Check: ${check}\n`;
}

test('slices and summaries in the prompts\' format read as planned, executed and complete in the installed GSD', SKIP, () => {
  const p = project();
  const { root, dir, tool, commit } = p;
  const [one, two] = slicePlans(p);
  fs.writeFileSync(path.join(dir, '05-01-PLAN.md'), one);
  fs.writeFileSync(path.join(dir, '05-02-PLAN.md'), two);
  commit('docs(05): slice plans');

  for (const id of ['05-01', '05-02']) {
    const s = tool('verify', 'plan-structure', `${REL}/${id}-PLAN.md`);
    assert.deepEqual([s.valid, s.task_count, s.errors], [true, 1, []], `${id}: ${JSON.stringify(s)}`);
    const v = tool('frontmatter', 'validate', `${REL}/${id}-PLAN.md`, '--schema', 'plan');
    assert.equal(v.valid, true, `${id}: ${JSON.stringify(v)}`);
  }
  const d = tool('check', 'decision-coverage-plan', REL, `${REL}/05-CONTEXT.md`);
  assert.deepEqual([d.passed, d.covered], [true, 2], JSON.stringify(d));
  assert.deepEqual(lintSlices(root, '5', { info: DEMO_INFO }), { ok: true, problems: [], edges: [{ from: '05-01', to: '05-02', kind: 'depends', why: '' }] });

  const L = () => [tool('init', 'manager').phases[0].disk_status, tool('progress').phases[0].status, tool('verification', 'status', REL).status];
  assert.deepEqual(L(), ['planned', 'Planned', 'missing']);

  // the verifier's checks of must_haves pass on code that does what the slices say
  writeSources(root);
  commit('feat(05): sources');
  for (const id of ['05-01', '05-02']) {
    const k = tool('verify', 'key-links', `${REL}/${id}-PLAN.md`);
    assert.deepEqual([k.all_verified, k.total], [true, 1], `${id}: ${JSON.stringify(k)}`);
    const a = tool('verify', 'artifacts', `${REL}/${id}-PLAN.md`);
    assert.deepEqual([a.all_passed, a.total], [true, 1], `${id}: ${JSON.stringify(a)}`);
  }

  const s1 = summary(p, '05-01', 'DEMO-01');
  fs.writeFileSync(path.join(dir, '05-01-SUMMARY.md'), s1);
  const sv = tool('frontmatter', 'validate', `${REL}/05-01-SUMMARY.md`, '--schema', 'summary');
  assert.equal(sv.valid, true, JSON.stringify(sv));
  commit('docs(05-01): complete plan');
  const up = tool('roadmap', 'update-plan-progress', '5');
  assert.deepEqual([up.updated, up.summary_count], [true, 1], JSON.stringify(up));
  assert.deepEqual(L(), ['partial', 'In Progress', 'missing']);

  fs.writeFileSync(path.join(dir, '05-02-SUMMARY.md'), summary(p, '05-02', 'DEMO-02', { status: 'blocked', check: 'FAILED' }));
  commit('docs(05-02): blocked');
  assert.equal(L()[0], 'partial', 'a blocked SUMMARY is not counted');
  fs.writeFileSync(path.join(dir, '05-02-SUMMARY.md'), summary(p, '05-02', 'DEMO-02'));
  commit('docs(05-02): complete plan');
  assert.deepEqual(L(), ['executed', 'Executed', 'missing']);
  assert.equal(tool('init', 'progress').phases[0].status, 'executed');

  fs.writeFileSync(path.join(dir, '05-VERIFICATION.md'), ['---', 'phase: 05-demo', 'verified: 2026-01-02T00:00:00Z', 'status: passed', 'score: 2/2 must-haves verified', '---', '', '# Phase 5: Verification', ''].join('\n'));
  commit('docs(05): verification');
  assert.deepEqual(L(), ['complete', 'Complete', 'passed']);
  assert.equal(tool('phase', 'complete', '5').roadmap_updated, true);
  assert.equal(tool('init', 'manager').phases[0].roadmap_complete, true);
  assert.match(fs.readFileSync(path.join(root, '.planning', 'ROADMAP.md'), 'utf8'), /^- \[x\] \*\*Phase 5: Demo Feature\*\*/m);
  // GSD's own phase complete leaves STATE.md at "All phases complete" for the last phase, which its drift guard cannot
  // rank; what matters is that STATE.md and ROADMAP.md never contradict each other
  const drift = tool('drift-guard', 'phase-status', '--phase', '5');
  assert.ok(['consistent', 'uncheckable'].includes(drift.verdict) && drift.roadmapStatus === 'Complete', JSON.stringify(drift));
});

test('lintSlices with the installed GSD names an uncited decision and a plan GSD rejects', SKIP, () => {
  const p = project({ decisions: ['D-01: greet takes a name', 'D-02: farewell prints bye', 'D-03: logs nothing'] });
  const [one, two] = slicePlans(p);
  const noMustHaves = two.replace(/^must_haves:\n[\s\S]*?\n(?=---\n)/m, '');
  assert.ok(!noMustHaves.includes('key_links') && !noMustHaves.includes('must_haves'), noMustHaves);
  fs.writeFileSync(path.join(p.dir, '05-01-PLAN.md'), one);
  fs.writeFileSync(path.join(p.dir, '05-02-PLAN.md'), noMustHaves);
  // a gap round's slice (gap_closure: true, a key GSD reads) after them
  const gap = one.replace('plan: 01', 'plan: 03').replace('spike: true\n', 'gap_closure: true\n').replaceAll('src/a.js', 'src/c.js').replaceAll('test/a.test.js', 'test/c.test.js');
  fs.writeFileSync(path.join(p.dir, '05-03-PLAN.md'), gap);
  const r = lintSlices(p.root, '5', { info: DEMO_INFO });
  assert.equal(r.ok, false);
  assert.deepEqual(r.problems.filter((x) => x.plan === '05-01' || x.plan === '05-03'), [], JSON.stringify(r.problems));
  assert.deepEqual(r.problems.filter((x) => x.kind === 'gsd'), [], JSON.stringify(r.problems));
  assert.ok(r.problems.some((x) => x.plan === null && x.kind === 'decisions' && x.detail === 'D-03 (logs nothing) is cited by no slice'), JSON.stringify(r.problems));
  assert.ok(r.problems.some((x) => x.plan === '05-02' && x.kind === 'structure' && x.detail === 'Missing required frontmatter field: must_haves'), JSON.stringify(r.problems));
});

// #36: CONTEXT.md decisions GSD's discuss step wrote as `- **D-NN-MM Title.** body` and `- **D-NN-MM** body`, and the
// shapes around them. Per row: the installed GSD names the bullets it cannot read (lintSlices carries its ids and
// warning lines), turbo's repair rewrites exactly those, and GSD's own gate then passes with the decisions the row
// expects (total: the trackable ones; a tag the repair kept keeps its decision out of the total).
const REPORTED = ['- **D-05-01 Greet takes a name.** greet() returns Hello, <name>', '- **D-05-02** farewell prints bye', '- **D-05-03:** logs nothing'];
const DECISION_ROWS = [
  { name: 'the reported shapes', bullets: REPORTED, cite: ['D-05-01', 'D-05-02', 'D-05-03'], unreadable: ['D-05-01', 'D-05-02'], total: 3 },
  { name: 'CRLF line ends', crlf: true, bullets: REPORTED, cite: ['D-05-01', 'D-05-02', 'D-05-03'], unreadable: ['D-05-01', 'D-05-02'], total: 3 },
  { name: 'a tagged id', bullets: ['- **D-01 [informational] Background.** the old API stays', '- **D-02 Greet.** greet takes a name'], cite: ['D-02'], unreadable: ['D-01', 'D-02'], total: 1 },
  { name: 'a wrapped lead-in', bullets: ['- **D-01 A long title that', '  wraps.** greet takes a name', '- **D-02:** farewell prints bye'], cite: ['D-01', 'D-02'], unreadable: ['D-01'], total: 2 },
  { name: 'a bullet in a code fence', bullets: ['- **D-01:** greet takes a name', '```md', '- **D-09 Example.** not a decision', '```', '- **D-02:** farewell prints bye'], cite: ['D-01', 'D-02'], unreadable: [], total: 2 },
  // review of #36, finding 2: repaired, D-01 would fold D-02 (which GSD reads) into its text (#3169) and the gate would
  // pass without D-02; the repair leaves it, and GSD still names D-01 for the owner's card
  { name: 'a deeper decision under an unreadable one', bullets: ['- **D-01 Title.** body', '  - **D-02:** sub'], cite: ['D-01', 'D-02'], unreadable: ['D-01'], repaired: [], stays: ['D-01'] },
  // second review: a plain bullet does not end GSD's open decision, so D-02 would still be folded into a repaired D-01
  { name: 'a deeper decision after a plain bullet', bullets: ['- **D-01 Title.** body', '- plain note', '  - **D-02:** sub'], cite: ['D-01', 'D-02'], unreadable: ['D-01'], repaired: [], stays: ['D-01'] },
];

for (const row of DECISION_ROWS) {
  test(`#36 ${row.name}: GSD names the decision bullets it cannot read, and its own gate passes after turbo's repair`, SKIP, () => {
    const { root, dir, tool, contextPath } = project();
    const eol = (t) => (row.crlf ? t.replace(/\n/g, '\r\n') : t);
    const text = eol([
      '# Phase 5: Demo Feature - Context', '', '<domain>', '## Phase Boundary', '', 'Ship the demo.', '', '</domain>', '',
      '<decisions>', '## Implementation Decisions', '', '### Demo', ...row.bullets, '', "### Claude's Discretion", 'Naming.', '', '</decisions>', '',
    ].join('\n'));
    fs.writeFileSync(contextPath, text);
    fs.writeFileSync(path.join(dir, '05-01-PLAN.md'), compactPlan({ id: '05-01', decisions: row.cite }));
    fs.writeFileSync(path.join(dir, '05-02-PLAN.md'), compactPlan({ id: '05-02', files: ['src/b.js', 'test/b.test.js'], reqs: ['DEMO-02'], decisions: row.cite }));

    const before = lintSlices(root, '5', { info: DEMO_INFO });
    if (row.unreadable.length) {
      const p = before.problems.find((x) => x.kind === 'decisions');
      assert.deepEqual(before.problems.filter((x) => x !== p), [], JSON.stringify(before.problems));
      assert.equal(p.detail, `GSD cannot read ${row.unreadable.length} decision bullet${row.unreadable.length === 1 ? '' : 's'} of 05-CONTEXT.md: ${row.unreadable.join(', ')}`);
      assert.deepEqual(p.unreadable.ids, row.unreadable);
      assert.equal(p.unreadable.bullets.length, row.unreadable.length, JSON.stringify(p.unreadable));
      assert.match(p.unreadable.message, /could not be fully parsed|could not parse decisions/);
    } else assert.equal(before.ok, true, JSON.stringify(before.problems));

    const r = repairDecisionBullets(text);
    assert.deepEqual(r.ids, row.repaired ?? row.unreadable);
    if (!r.ids.length) assert.equal(r.text, text);
    if (row.crlf) assert.equal(/[^\r]\n/.test(r.text), false, 'CRLF kept');
    fs.writeFileSync(contextPath, r.text);
    const d = tool('check', 'decision-coverage-plan', REL, `${REL}/05-CONTEXT.md`);
    if (row.stays) {
      assert.deepEqual([d.passed, d.reason, d.unreadable], [false, 'could-not-parse', row.stays], JSON.stringify(d));
      assert.deepEqual(lintSlices(root, '5', { info: DEMO_INFO }).problems.find((x) => x.kind === 'decisions')?.unreadable?.ids, row.stays);
      return;
    }
    assert.deepEqual([d.passed, d.total, d.covered], [true, row.total, row.total], JSON.stringify(d));
    assert.deepEqual(lintSlices(root, '5', { info: DEMO_INFO }).problems, []);
  });
}

// Review of #36, finding 13: the grammar lib/decision-bullets.mjs copied is the installed GSD's, source for source, so a
// GSD release that changes its decision parser turns this red (then copy the new grammar and check the repair again).
// The id grammars are GSD's string constants; the built ones are GSD's own template text, evaluated as GSD evaluates
// it; the literals are the text between their slashes.
test('#36 the decision grammar turbo copied is the installed GSD\'s, source for source', SKIP, () => {
  const src = fs.readFileSync(path.join(core, 'bin', 'lib', 'decisions.cjs'), 'utf8');
  const sectionizer = fs.readFileSync(path.join(core, 'bin', 'lib', 'markdown-sectionizer.cjs'), 'utf8');
  const constant = (name) => {
    const m = new RegExp(`const ${name} = '([^']*)';`).exec(src);
    assert.ok(m, `${name} in decisions.cjs`);
    return m[1];
  };
  const DECISION_ID_SOURCE = constant('DECISION_ID_SOURCE');
  const ID_ATTEMPT_SOURCE = constant('ID_ATTEMPT_SOURCE');
  const built = (name) => {
    const m = new RegExp(`const ${name} = new RegExp\\(\`([^\`]*)\`\\);`).exec(src);
    assert.ok(m, `${name} in decisions.cjs`);
    return new RegExp(new Function('DECISION_ID_SOURCE', 'ID_ATTEMPT_SOURCE', `return \`${m[1]}\`;`)(DECISION_ID_SOURCE, ID_ATTEMPT_SOURCE)).source;
  };
  const literal = (name, file) => {
    const m = new RegExp(`const ${name} = \\/(.+)\\/[a-z]*;`).exec(file);
    assert.ok(m, name);
    return new RegExp(m[1]).source;
  };
  assert.deepEqual({ ...COPIED_GRAMMAR }, {
    DECISION_ID_SOURCE,
    ID_ATTEMPT_SOURCE,
    bulletColonRe: built('bulletColonRe'),
    bulletEmDashRe: built('bulletEmDashRe'),
    bulletTitledColonRe: built('bulletTitledColonRe'),
    parseMissGuardRe: built('parseMissGuardRe'),
    decisionBulletStartRe: built('decisionBulletStartRe'),
    blockConstructRe: literal('blockConstructRe', src),
    tagRegionRe: built('tagRegionRe'),
    FENCE_DELIMITER_RE: literal('FENCE_DELIMITER_RE', sectionizer),
  });
});
