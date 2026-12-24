import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SLICE_MAX_BYTES, SLICE_MAX_TASKS, LINT_KINDS, gsdVerdict, lintSlices, formatProblems, slicePathProblem } from '../lib/slice-lint.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { slicePhase, compactPlan, writePlan, fakeLintGsd, DEMO_INFO } from './helpers/slices.mjs';

const PLAN2 = { id: '05-02', wave: 2, deps: ['05-01'], files: ['src/b.js', 'test/b.test.js'], reqs: ['DEMO-02'], decisions: ['D-02'] };

// slicePhase() with plans 05-01 and 05-02; p1/p2 change their compactPlan options (null leaves the plan out)
function phase({ p1 = {}, p2 = {}, ...opts } = {}) {
  const root = slicePhase(opts);
  if (p1) writePlan(root, '05-01', compactPlan(p1));
  if (p2) writePlan(root, '05-02', compactPlan({ ...PLAN2, ...p2 }));
  return root;
}
const lint = (root, gsdOpts = {}, opts = {}) => {
  const { gsd, calls } = fakeLintGsd(root, gsdOpts);
  return { r: lintSlices(root, '5', { gsd, info: DEMO_INFO, ...opts }), calls };
};

test('the limits and the kinds of problem', () => {
  assert.equal(SLICE_MAX_BYTES, 8192);
  assert.equal(SLICE_MAX_TASKS, 5);
  assert.deepEqual([...LINT_KINDS], ['phase', 'empty', 'size', 'structure', 'tasks', 'files', 'depends', 'expected_red', 'coverage', 'decisions', 'cycle', 'gsd']);
});

test('two clean slices pass, and the gsd-tools arguments are relative paths without --raw', () => {
  const { r, calls } = lint(phase());
  assert.deepEqual(r, { ok: true, problems: [], edges: [{ from: '05-01', to: '05-02', kind: 'depends', why: '' }] });
  assert.deepEqual(calls, [
    ['verify', 'plan-structure', '.planning/phases/05-demo/05-01-PLAN.md'],
    ['verify', 'plan-structure', '.planning/phases/05-demo/05-02-PLAN.md'],
    ['check', 'decision-coverage-plan', '.planning/phases/05-demo', '.planning/phases/05-demo/05-CONTEXT.md'],
  ]);
});

test('size, structure and tasks', () => {
  const pad = (bytes) => {
    const base = Buffer.byteLength(compactPlan({ extra: ['# '] }));
    return { extra: [`# ${'p'.repeat(bytes - base)}`] };
  };
  assert.equal(Buffer.byteLength(compactPlan(pad(8193))), 8193);
  assert.deepEqual(lint(phase({ p1: pad(8193) })).r.problems, [{ plan: '05-01', kind: 'size', detail: '8193 bytes, more than 8192' }]);
  assert.deepEqual(lint(phase({ p1: pad(8192) })).r.problems, []);

  const structure = { '05-02': { code: 1, json: { valid: false, errors: ['Missing required frontmatter field: must_haves'], task_count: 1 } } };
  const s = lint(phase(), { structure }).r;
  assert.equal(s.ok, false);
  assert.deepEqual(s.problems, [{ plan: '05-02', kind: 'structure', detail: 'Missing required frontmatter field: must_haves' }]);

  assert.deepEqual(lint(phase({ p1: { tasks: 6 } })).r.problems, [{ plan: '05-01', kind: 'tasks', detail: '6 tasks, more than 5' }]);
  assert.deepEqual(lint(phase({ p1: { tasks: 5 } })).r.problems, []);
  assert.deepEqual(lint(phase({ p1: { tasks: 0 } })).r.problems, [{ plan: '05-01', kind: 'tasks', detail: 'no tasks' }]);
});

test('files are exact paths inside the project, outside GSD\'s and turbo\'s own planning files', () => {
  const files = (p1) => lint(phase({ p1 })).r.problems;
  assert.deepEqual(files({ files: [], deleted: [] }), [{ plan: '05-01', kind: 'files', detail: 'lists no files' }]);
  assert.deepEqual(files({ files: [], deleted: ['old.js'] }), [], 'a slice that only deletes lists its files');
  for (const [p, why] of [
    ['src/*.js', 'a glob or a directory, not an exact path'],
    ['src/', 'a glob or a directory, not an exact path'],
    ['.planning/notes.md', "GSD's or turbo's own planning file"],
    ['.planning', "GSD's or turbo's own planning file"],
    ['.planning/ROADMAP.md', "GSD's or turbo's own planning file"],
    ['.planning/config.json', "GSD's or turbo's own planning file"],
    ['.planning/turbo/config.json', "GSD's or turbo's own planning file"],
    ['.planning/workstreams/a/STATE.md', "GSD's or turbo's own planning file"],
    ['.planning/phases/05-demo/05-01-PLAN.md', "GSD's or turbo's own planning file"],
    ['.planning/phases/05-demo/notes.md', "GSD's or turbo's own planning file"],
    ['../x.js', 'outside the project'],
    ['src/../../x.js', 'outside the project'],
    ['/x.js', 'outside the project'],
    ['C:/x.js', 'outside the project'],
    ['src/../x.js', 'write it as x.js'],
    ['src//b.js', 'write it as src/b.js'],
  ]) assert.deepEqual(files({ files: ['src/a.js', p] }), [{ plan: '05-01', kind: 'files', detail: `${p}: ${why}` }], p);
  assert.deepEqual(files({ files: ['src/a.js'], deleted: ['src/old/'] }), [{ plan: '05-01', kind: 'files', detail: 'src/old/: a glob or a directory, not an exact path' }]);
  // B5 A/B: a phase whose criteria amend a project document under .planning/ (an older phase's UI-SPEC) lists it
  assert.deepEqual(files({ files: ['src/a.js', '.planning/milestones/v2.0-phases/13-catalog/13-UI-SPEC.md', '.planning/phases/04-old/04-UI-SPEC.md', '.planning/codebase/STACK.md'] }), []);
});

// #15: web frameworks name dynamic-route folders and files with brackets ([id], [...slug], [[...slug]], [id=integer]):
// they are exact paths a slice may own. Only * and ? (or a trailing /) make a listed path a glob or a directory.
test('#15: brackets in a listed path are literal; a backslash-escaped bracket is told to drop the backslashes', () => {
  const files = (p1) => lint(phase({ p1 })).r.problems;
  for (const p of [
    'app/admin/profiles/[id]/page.tsx',
    'app/blog/[...slug]/page.tsx',
    'app/shop/[[...slug]]/page.tsx',
    'pages/posts/[id].js',
    'src/routes/[id=integer]/+page.svelte',
    'src/pages/[lang]-[slug].astro',
  ]) assert.deepEqual(files({ files: ['src/a.js', p] }), [], p);
  for (const p of ['app/[id]/*.tsx', 'app/[id]/page?.tsx', 'app/[id]/'])
    assert.deepEqual(files({ files: ['src/a.js', p] }), [{ plan: '05-01', kind: 'files', detail: `${p}: a glob or a directory, not an exact path` }], p);
  assert.deepEqual(files({ files: ['src/a.js', 'app/\\[id\\]/page.tsx'] }),
    [{ plan: '05-01', kind: 'files', detail: 'app/\\[id\\]/page.tsx: write the brackets without backslashes: app/[id]/page.tsx' }]);
  // the build adds a blocked builder's needed file through the same check (lib/build.mjs blockedNeeds)
  assert.equal(slicePathProblem('app/admin/profiles/[id]/page.tsx', '.planning/phases/05-demo'), null);
  assert.equal(slicePathProblem('app/[id]/*.tsx', '.planning/phases/05-demo'), 'a glob or a directory, not an exact path');
});

test('no phase directory, no plans, no GSD', () => {
  const root = phase();
  const { gsd } = fakeLintGsd(root);
  assert.deepEqual(lintSlices(root, '7', { gsd, info: DEMO_INFO }), { ok: false, problems: [{ plan: null, kind: 'phase', detail: 'no directory for phase 7' }], edges: [] });
  assert.deepEqual(lint(phase({ p1: null, p2: null })).r, { ok: false, problems: [{ plan: null, kind: 'empty', detail: 'no slice plans in .planning/phases/05-demo' }], edges: [] });

  const none = lintSlices(root, '5', { core: null, info: DEMO_INFO });
  assert.deepEqual(none.problems, [{ plan: null, kind: 'gsd', detail: 'GSD core not found' }]);
  assert.equal(none.ok, false);

  const r = lint(root, { structure: { '05-01': { code: 69, json: { error: 'File not found' } } } }).r;
  assert.deepEqual(r.problems, [{ plan: '05-01', kind: 'gsd', detail: 'gsd-tools verify plan-structure: exit 69: File not found' }]);
  const silent = lint(root, { structure: { '05-02': { code: 0, json: null } } }).r;
  assert.deepEqual(silent.problems, [{ plan: '05-02', kind: 'gsd', detail: 'gsd-tools verify plan-structure: exit 0' }]);
  const said = lint(root, { structure: { '05-01': { code: 2, json: { message: 'bad\n input' } }, '05-02': { code: -1, json: null, error: 'ETIMEDOUT' } } }).r;
  assert.deepEqual(said.problems, [
    { plan: '05-01', kind: 'gsd', detail: 'gsd-tools verify plan-structure: exit 2: bad input' },
    { plan: '05-02', kind: 'gsd', detail: 'gsd-tools verify plan-structure: exit -1: ETIMEDOUT' },
  ]);
  const early = lint(root, { structure: { '05-01': { code: 1, json: { valid: false, errors: ['Plan file is not valid UTF-8'] } } } }).r;
  assert.deepEqual(early.problems, [{ plan: '05-01', kind: 'structure', detail: 'Plan file is not valid UTF-8' }], 'no task count, no task problem');
});

test('gsdVerdict: exit 0 and 1 are verdicts, any other exit is not', () => {
  const core = tmpDir('core');
  fs.writeFileSync(path.join(core, 'VERSION'), '1.17.0\n');
  fs.mkdirSync(path.join(core, 'bin'));
  fs.writeFileSync(path.join(core, 'bin', 'gsd-tools.cjs'), [
    'if (process.env.STUB_WARN) process.stderr.write(process.env.STUB_WARN);',
    'if (process.env.STUB_SILENT) process.stdout.write("valid\\n");',
    'else process.stdout.write(JSON.stringify({ argv: process.argv.slice(2) }) + "\\n");',
    'process.exit(Number(process.env.STUB_EXIT || 0));',
  ].join('\n'));
  const cwd = tmpDir('cwd');
  const run = (env = {}) => {
    const saved = { ...process.env };
    Object.assign(process.env, env);
    try {
      return gsdVerdict(core, ['verify', 'plan-structure', 'p'], { cwd });
    } finally {
      for (const k of Object.keys(env)) if (saved[k] === undefined) delete process.env[k];
    }
  };
  const argv = ['verify', 'plan-structure', 'p', '--cwd', cwd];
  assert.deepEqual(run(), { code: 0, json: { argv } });
  assert.deepEqual(run({ STUB_EXIT: '1' }), { code: 1, json: { argv } });
  // #36: what a verdict wrote on stderr comes with it (GSD's warnings about decision bullets it could not read)
  assert.deepEqual(run({ STUB_WARN: 'parseDecisions: ignored unparseable decision bullet: - **D-01** x\n' }), { code: 0, json: { argv }, stderr: 'parseDecisions: ignored unparseable decision bullet: - **D-01** x\n' });
  assert.equal(run({ STUB_EXIT: '69' }).code, 69);
  assert.deepEqual(run({ STUB_SILENT: '1' }), { code: 0, json: null });
  const missing = gsdVerdict(tmpDir('nocore'), ['verify', 'plan-structure', 'p'], { cwd });
  assert.equal(missing.json, null);
  assert.match(missing.error, /Cannot find module/, 'the reason it could not run');
});

// #5 (an adopted phase's gap round): plain GSD's executed plans (25-57 KB, globs and planning files in files_modified)
// were linted as slices; the slicer must not rewrite them, so the card's Try again could never pass
test('an executed plan (its SUMMARY written) gets no per-slice check, but still counts for depends_on and coverage', () => {
  const big = { deps: ['04-03'], files: ['src/*.js', '.planning/STATE.md'], extra: [`# ${'p'.repeat(SLICE_MAX_BYTES)}`] };
  const root = phase({ p1: big, p2: { id: '05-02', deps: ['05-01'], extra: ['gap_closure: true'] } });
  fs.writeFileSync(path.join(root, '.planning', 'phases', '05-demo', '05-01-SUMMARY.md'), '# done\n');
  const { r, calls } = lint(root);
  assert.deepEqual(r.problems, []);
  assert.equal(r.ok, true);
  assert.deepEqual(r.edges, [{ from: '05-01', to: '05-02', kind: 'depends', why: '' }]);
  assert.ok(!calls.some((c) => c[2]?.endsWith('05-01-PLAN.md')), 'no plan-structure check of the executed plan');
  // the same plan not executed yet is a slice like any other
  fs.rmSync(path.join(root, '.planning', 'phases', '05-demo', '05-01-SUMMARY.md'));
  assert.deepEqual(lint(root).r.problems.map((p) => `${p.plan} ${p.kind}`), ['05-01 size', '05-01 files', '05-01 files', '05-01 depends']);
});

test('every phase requirement is in some slice\'s requirements', () => {
  const r = lint(phase({ p2: { reqs: ['DEMO-01'] } })).r;
  assert.equal(r.ok, false);
  assert.deepEqual(r.problems, [{ plan: null, kind: 'coverage', detail: "DEMO-02 is in no slice's requirements" }]);
  const root = phase({ p2: { reqs: ['DEMO-01'] } });
  const file = path.join(root, '.planning', 'phases', '05-demo', '05-02-PLAN.md');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('requirements: [DEMO-01]', 'requirements:\n  - DEMO-02'));
  assert.deepEqual(lint(root).r.problems, [], 'a block list counts');
});

test('decisions come from GSD\'s decision-coverage gate', () => {
  const root = phase();
  const uncovered = { passed: false, skipped: false, total: 3, covered: 2, uncovered: [{ id: 'D-03', text: 'logs nothing', category: '' }] };
  assert.deepEqual(lint(root, { decision: uncovered }).r.problems, [{ plan: null, kind: 'decisions', detail: 'D-03 (logs nothing) is cited by no slice' }]);
  const unparsed = { passed: false, reason: 'could-not-parse', message: 'Decision coverage gate: could not parse decisions' };
  assert.deepEqual(lint(root, { decision: unparsed }).r.problems, [{ plan: null, kind: 'decisions', detail: 'Decision coverage gate: could not parse decisions', unreadable: { file: '05-CONTEXT.md', ids: [], bullets: [], message: 'Decision coverage gate: could not parse decisions' } }]);
  const usage = { passed: false, skipped: false, reason: 'missing context path argument', message: 'Decision coverage gate called without a context path argument' };
  assert.deepEqual(lint(root, { decision: usage }).r.problems, [{ plan: null, kind: 'decisions', detail: 'Decision coverage gate called without a context path argument' }]);
  assert.deepEqual(lint(root, { decision: { passed: true, skipped: true } }).r.problems, []);
  assert.deepEqual(lint(root, { decision: { passed: false, skipped: true, reason: 'gate disabled' } }).r.problems, [], 'GSD skipped the gate');
  const { r, calls } = lint(phase({ context: false }));
  assert.equal(r.ok, true);
  assert.ok(!calls.some((c) => c[0] === 'check'), 'no CONTEXT.md, no decision check');
});

// #36: GSD 1.24 names the decision bullets it could not read (its verdict's unreadable ids, a warning line per bullet on
// stderr); the problem leads with their count and ids (a card shows 300 characters a line) and carries all of it
test('decisions GSD cannot read: the problem names them and carries GSD\'s ids, warning lines and message', () => {
  const root = phase();
  const message = 'Decision coverage gate: decisions could not be fully parsed — one or more `- **D-NN ...**` bullets appear malformed. Unreadable ids: D-05-01, D-05-02.';
  const decision = { passed: false, skipped: false, reason: 'could-not-parse', total: null, covered: null, unreadable: ['D-05-01', 'D-05-02'], message };
  const decisionStderr = [
    'parseDecisions: ignored unparseable decision bullet: - **D-05-01 Greet.** greet takes a name',
    'parseDecisions: ignored unparseable decision bullet: - **D-05-02** farewell prints bye',
    '(node:1) ExperimentalWarning: something else', '',
  ].join('\r\n');
  const bullets = ['- **D-05-01 Greet.** greet takes a name', '- **D-05-02** farewell prints bye'];
  assert.deepEqual(lint(root, { decision, decisionStderr }).r.problems, [{
    plan: null, kind: 'decisions', detail: 'GSD cannot read 2 decision bullets of 05-CONTEXT.md: D-05-01, D-05-02',
    unreadable: { file: '05-CONTEXT.md', ids: ['D-05-01', 'D-05-02'], bullets, message },
  }]);
  // an older GSD's verdict without the ids: the warning lines name them
  const older = { passed: false, reason: 'could-not-parse', message: 'Decision coverage gate: decisions could not be fully parsed' };
  const one = 'parseDecisions: ignored unparseable decision bullet: - **D-05-02** farewell prints bye\n';
  assert.deepEqual(lint(root, { decision: older, decisionStderr: one }).r.problems, [{
    plan: null, kind: 'decisions', detail: 'GSD cannot read 1 decision bullet of 05-CONTEXT.md: D-05-02',
    unreadable: { file: '05-CONTEXT.md', ids: ['D-05-02'], bullets: ['- **D-05-02** farewell prints bye'], message: older.message },
  }]);
  // the problem the slicer cannot fix, and never one a decision no slice cites
  assert.doesNotMatch(lint(root, { decision, decisionStderr }).r.problems[0].detail, / is cited by no slice$/);
});

test('depends_on that names no slice, and cycles', () => {
  assert.deepEqual(lint(phase({ p2: { deps: ['05-09'] } })).r.problems, [{ plan: '05-02', kind: 'depends', detail: 'depends_on names 05-09, no slice of phase 5' }]);
  assert.deepEqual(lint(phase({ p1: { deps: ['05-01'] } })).r.problems, [{ plan: '05-01', kind: 'depends', detail: 'depends_on names the slice itself' }]);
  const r = lint(phase({ p1: { deps: ['05-02'] } })).r;
  assert.deepEqual(r, { ok: false, problems: [{ plan: null, kind: 'cycle', detail: 'depends_on cycle among: 05-01, 05-02' }], edges: [] });
});

test('expected_red names a slice built on this one and one exact test file', () => {
  const of = (entry, p2 = { deps: ['05-01'] }) => lint(phase({ p1: { extra: [`expected_red: ["${entry}"]`] }, p2 })).r.problems.map((p) => [p.plan, p.kind, p.detail]);
  assert.deepEqual(of('05-02: test/a.test.js'), []);
  const bad = (why) => [['05-01', 'expected_red', why]];
  assert.deepEqual(of('test/a.test.js'), bad('expected_red test/a.test.js: write each entry as "<slice id>: <test file>"'));
  assert.deepEqual(of('05-09: test/a.test.js'), bad('expected_red 05-09: test/a.test.js: 05-09 is no slice of phase 5'));
  assert.deepEqual(of('05-01: test/a.test.js'), bad('expected_red 05-01: test/a.test.js: names the slice itself'));
  assert.deepEqual(of('05-02: test/a.test.js', { deps: [] }), bad('expected_red 05-02: test/a.test.js: 05-02 does not depend on this slice, so it may be merged before it'));
  assert.deepEqual(of('05-02: test/*.test.js'), bad('expected_red 05-02: test/*.test.js: a glob or a directory, not an exact path'));
});

test('shared files become edges, not problems', () => {
  const root = phase();
  writePlan(root, '05-03', compactPlan({ id: '05-03', files: ['src/a.js', 'test/c.test.js'] }));
  const r = lint(root).r;
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.ok(r.edges.some((e) => e.from === '05-01' && e.to === '05-03' && e.kind === 'files' && e.why === 'src/a.js'), JSON.stringify(r.edges));
});

test('problems come in order: per slice, then depends_on, coverage, decisions, cycle', () => {
  const root = phase({ p1: { tasks: 0 }, p2: { deps: ['05-09'], reqs: ['DEMO-01'] } });
  const decision = { passed: false, skipped: false, total: 3, covered: 2, uncovered: [{ id: 'D-03', text: 'logs nothing', category: '' }] };
  assert.deepEqual(lint(root, { decision }).r.problems.map((p) => p.kind), ['tasks', 'depends', 'coverage', 'decisions']);
});

test('formatProblems', () => {
  assert.equal(formatProblems([
    { plan: '05-01', kind: 'size', detail: '9000 bytes, more than 8192' },
    { plan: null, kind: 'coverage', detail: "DEMO-02 is in no slice's requirements" },
  ]), "The code check of your slice plans found these problems. Fix exactly these in the plan files, change nothing else, and end with your one-line-per-plan list again:\n- 05-01 size: 9000 bytes, more than 8192\n- phase coverage: DEMO-02 is in no slice's requirements\n");
  assert.throws(() => formatProblems([{ plan: null, kind: 'gsd', detail: 'GSD core not found' }]), /never send them to the slicer/);
});
