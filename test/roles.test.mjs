import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROLES, fillTemplate, rolePrompt } from '../lib/roles.mjs';
import { WINDOW_RULE, WINDOW_RULE_LINE, laneSystemPrompt } from '../lib/lane-prompt.mjs';
import { jobSystemPrompt } from '../lib/prep.mjs';
import { slicePhase, compactPlan, writePlan, DEMO_INFO } from './helpers/slices.mjs';
import { tmpDir } from './helpers/tmp.mjs';

const BLOCK = [
  '## OWNER QUESTION',
  'Question: <one line>',
  'Context: <up to 600 characters>',
  'Options:',
  '1. <label> — <description> (recommended)',
  '2. <label> — <description>',
].join('\n');
const PRE = 'x'.repeat(600);
const SLUG = 'telegram-notifications-and-owner-cards';
const BUILDER_FILES = ['lib/notify-telegram.mjs', 'lib/owner-cards.mjs', 'test/notify-telegram.test.mjs', 'test/owner-cards.test.mjs', 'docs/reference.md'];

const phaseDir = (root, slug = SLUG) => path.join(root, '.planning', 'phases', `05-${slug}`);

function builderCtx({ plan = {}, ...over } = {}) {
  const root = slicePhase({ slug: SLUG });
  const planPath = writePlan(root, '05-02', compactPlan({ id: '05-02', files: BUILDER_FILES, ...plan }), SLUG);
  return { root, phase: '5', planPath, contextPath: path.join(phaseDir(root), '05-CONTEXT.md'), lang: 'ru', preanswers: PRE, ...over };
}

const long = (head, n) => `${head} ${'y'.repeat(n)}`.slice(0, n);
const INFO6 = {
  ...DEMO_INFO,
  goal: 'Owner questions from headless sessions reach the owner and come back to the same session',
  requirements: Array.from({ length: 6 }, (_, i) => ({ id: `NOTIF-0${i + 1}`, text: long(`requirement ${i + 1}`, 100) })),
  successCriteria: Array.from({ length: 5 }, (_, i) => long(`criterion ${i + 1}`, 110)),
};
const NO_SIGNALS = { research: { yes: false, why: '' }, security: { yes: false, why: '' } };

function slicerCtx(over = {}) {
  const root = slicePhase({ slug: SLUG });
  const researchPath = path.join(phaseDir(root), '05-RESEARCH.md');
  fs.writeFileSync(researchPath, '# Research\n');
  return {
    root,
    phase: '5',
    contextPath: path.join(phaseDir(root), '05-CONTEXT.md'),
    researchPath,
    info: INFO6,
    signals: { research: { yes: true, why: 'external API: "Telegram Bot API" in the goal' }, security: { yes: false, why: '' } },
    lang: 'ru',
    preanswers: PRE,
    ...over,
  };
}

function fixerCtx(over = {}) {
  const root = slicePhase({ slug: SLUG });
  return {
    root,
    phase: '5',
    contextPath: path.join(phaseDir(root), '05-CONTEXT.md'),
    findingsPath: path.join(phaseDir(root), '05-REVIEW.md'),
    diffRange: '1a2b3c4d5e6f..9f8e7d6c5b4a',
    lang: 'ru',
    preanswers: PRE,
    ...over,
  };
}

// role -> a ctx builder; every role prompt carries the OWNER QUESTION block
const CASES = {
  builder: (over) => builderCtx(over),
  slicer: (over) => slicerCtx(over),
  fixer: (over) => fixerCtx(over),
};

test('ROLES names the three build-path roles', () => {
  assert.deepEqual([...ROLES], ['slicer', 'builder', 'fixer']);
  assert.ok(Object.isFrozen(ROLES));
});

// 2026-12-04: 6656 (the no-window rule, 475 bytes; the builder had 4 bytes left)
// v0.11.19: 7296 (the owner's product-decision rule in the owner-question section); v0.13.1: 144 more here and in every
// budget below (the rule on deletes, 176 bytes); v0.13.2: 7808 (the packages behind the link, 366 bytes)
test('builder prompt: its slice, its files, its SUMMARY, relative paths, within 7808 bytes', () => {
  const p = rolePrompt('builder', builderCtx());
  assert.ok(Buffer.byteLength(p) <= 7808, `${Buffer.byteLength(p)} bytes`);
  for (const s of [
    'node_modules here is a link to the folder every builder and test run of this phase uses. Never install through it',
    `.planning/phases/05-${SLUG}/05-02-PLAN.md`,
    `.planning/phases/05-${SLUG}/05-02-SUMMARY.md`,
    'You may create, change or delete only: lib/notify-telegram.mjs, lib/owner-cards.mjs, test/notify-telegram.test.mjs, test/owner-cards.test.mjs, docs/reference.md;',
    '`<type>(05-02): <what>`',
    `phase: 05-${SLUG}`,
    'plan: 02',
    '## Owner answers given ahead',
    PRE,
    'Владелец читает по-русски: вопрос, контекст и каждый вариант пишите по-русски',
  ]) assert.ok(p.includes(s), s);
  assert.ok(!p.includes('\\'), 'no backslash');
  assert.ok(!p.includes('{{'), 'no unfilled placeholder');
});

test('v0.9.2: builder and fixer are told to build a secret-shaped test value at run time', () => {
  // a live run, phase 36 (2026-11-12): a made-up AWS-key-shaped scrubber vector written whole in a test turned the
  // project's own CI secret scan red after the push; the CI fixer then built it from parts at run time (059a5458)
  const rule = /A secret-shaped test value \(key, token\) is built from parts at run time, never written whole: secret scans flag it\./;
  assert.match(rolePrompt('builder', builderCtx()), rule);
  const root = tmpDir('fixer-root');
  assert.match(rolePrompt('fixer', { root, phase: '5', contextPath: '.planning/phases/05-x/05-CONTEXT.md', findingsPath: '.planning/turbo/run/build-p5/tests-full-1.log', lang: 'en' }), rule);
});

// seen live 2026-12-04: what role sessions started themselves (a research script's headed browser, node.exe consoles
// started through PowerShell) opened windows on the owner's desktop and took the focus from a full-screen application
test('every prompt a background session follows carries the no-window rule verbatim: each role, each agent, the lane skills, the lane and job system prompts, each step prompt', async () => {
  for (const n of ['Open no window on the desktop', 'Run browsers headless', '--window-position=-32000,-32000', 'never bring it to the front', 'windowsHide: true', '-WindowStyle Hidden', 'Start-Process -NoNewWindow', 'Never start desktop applications']) assert.ok(WINDOW_RULE.includes(n), n);
  assert.ok(!/["%<>`]/.test(WINDOW_RULE) && !WINDOW_RULE.startsWith('-'), 'a plain argv value');
  assert.deepEqual(Object.keys(CASES).sort(), [...ROLES].sort(), 'every role is checked');
  for (const [role, ctx] of Object.entries(CASES)) {
    for (const lang of ['en', 'ru']) assert.ok(rolePrompt(role, ctx({ lang })).includes(WINDOW_RULE), `${role} (${lang})`);
  }
  const agents = fs.readdirSync('agents').filter((f) => f.endsWith('.md')).map((f) => `agents/${f}`);
  assert.ok(agents.length >= 2, agents.join(', '));
  // the skills a lane or prep session runs (lib/lane-prompt.mjs, lib/prep.mjs); the owner's own skills are not among them
  const skills = ['turbo-phase', 'turbo-prep'].map((s) => `skills/${s}/SKILL.md`);
  for (const f of [...agents, ...skills]) assert.ok(fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n').includes(WINDOW_RULE), f);
  // subagents never see a skill: the lane skills hand the rule on
  for (const f of skills) assert.ok(fs.readFileSync(f, 'utf8').includes(`${WINDOW_RULE} Subagents do not see this skill: add this rule, from Open no window to desktop applications, unchanged, at the end of every subagent prompt`), f);
  // the other sessions that can start programs, the rule once in each: a lane's and a prep or markup job's system
  // prompt (handed on to every subagent) and the build path's step prompts
  const once = (p, what) => assert.equal(p.split(WINDOW_RULE).length, 2, what);
  assert.ok(WINDOW_RULE_LINE.includes(`${WINDOW_RULE} Add that rule, unchanged, at the end of every subagent prompt`));
  assert.ok(!/["%<>`]/.test(WINDOW_RULE_LINE) && !WINDOW_RULE_LINE.startsWith('-'), 'a plain argv value');
  for (const mode of ['safe', 'full']) {
    const s = laneSystemPrompt({ phase: '3', turboRun: 'node x', contextPct: 55, autonomy: 'standard', mode });
    once(s, `lane (${mode})`);
    assert.ok(s.split('\n').includes(WINDOW_RULE_LINE), `lane (${mode})`);
  }
  for (const job of [{ kind: 'prep', phase: '5' }, { kind: 'annotate', phase: null }]) {
    const s = jobSystemPrompt({ job, turboRun: 'node x', contextPct: 55 });
    once(s, job.kind);
    assert.ok(s.split('\n').includes(WINDOW_RULE_LINE), job.kind);
  }
  const { stepPrompt } = await import('../lib/build.mjs');
  const v = { core: 'C:/gsd', phase: '5', name: 'Demo', phaseDir: '.planning/phases/05-demo', padded: '05', section: 'Ship it', reqIds: ['DEMO-01'], reviewPath: '.planning/phases/05-demo/05-REVIEW.md', base: 'abc1234', files: ['src/a.js'], goal: 'Ship it', asvs: 1, blockOn: 'high', lang: 'en' };
  for (const kind of ['discuss', 'research', 'review', 'verify', 'security', 'uat', 'verify-work', 'integrate']) once(stepPrompt(kind, v), kind);
});

// #55 (a live run of 2026-12-24): Claude Code asks before an rm with a glob under a variable in bypass mode too, and nobody
// answers a background session: two prep sessions stood at such a prompt of a helper, one for 55 minutes
test('every prompt a background session follows carries the rule on deletes: each role, a lane and a job (in the temporary-files rule their helpers get too), each step prompt', async () => {
  const { DELETE_RULE, tmpRule } = await import('../lib/lane-prompt.mjs');
  for (const n of ['never run rm with a glob, braces, a variable or -rf', 'a permission nobody sees', 'Leave temporary files where they are']) assert.ok(DELETE_RULE.includes(n), n);
  assert.ok(!/["%<>`]/.test(DELETE_RULE) && !DELETE_RULE.startsWith('-'), 'a plain argv value');
  const once = (p, what) => assert.equal(p.split(DELETE_RULE).length, 2, what);
  for (const [role, ctx] of Object.entries(CASES)) for (const lang of ['en', 'ru']) once(rolePrompt(role, ctx({ lang })), `${role} (${lang})`);
  const opts = { turboRun: 'node x', contextPct: 55, tmpDir: '/t/p3' };
  assert.ok(tmpRule(opts.tmpDir).endsWith(DELETE_RULE), 'the paragraph every subagent prompt gets');
  for (const mode of ['safe', 'full']) once(laneSystemPrompt({ ...opts, phase: '3', autonomy: 'standard', mode }), `lane (${mode})`);
  for (const job of [{ kind: 'prep', phase: '5' }, { kind: 'annotate', phase: null }]) once(jobSystemPrompt({ ...opts, job }), job.kind);
  const { stepPrompt } = await import('../lib/build.mjs');
  const v = { core: 'C:/gsd', phase: '5', name: 'Demo', phaseDir: '.planning/phases/05-demo', padded: '05', section: 'Ship it', reqIds: ['DEMO-01'], reviewPath: '.planning/phases/05-demo/05-REVIEW.md', base: 'abc1234', files: ['src/a.js'], goal: 'Ship it', asvs: 1, blockOn: 'high', lang: 'en' };
  for (const kind of ['discuss', 'research', 'review', 'verify', 'security', 'uat', 'verify-work', 'integrate']) once(stepPrompt(kind, v), kind);
});

test('builder prompt carries the rules the spec fixes', () => {
  const p = rolePrompt('builder', builderCtx());
  for (const re of [
    /Behaviour is test first/,
    /never git add -A or git add \./,
    /Never run the whole test suite/,
    /nothing else under \.planning\//,
    /status: blocked/,
    /## Self-Check: PASSED/,
    /## Self-Check: FAILED/,
    /Commit the SUMMARY alone: `docs\(05-02\): complete <slice name> plan`/,
  ]) assert.match(p, re);
  assert.match(p, /Прежде чем спросить, закоммитьте готовую работу\./);
  const d = rolePrompt('builder', builderCtx({ plan: { files: ['src/new.js'], deleted: ['old.js'] } }));
  assert.ok(d.includes('You may create, change or delete only: src/new.js, old.js (delete);'), d);
});

// 2026-12-04: 512 bytes more for the no-window rule
// v0.11.19: 9024 for en and 10048 with Russian instructions (the owner's product-decision rule); v0.13.1: 256 more (expected_red)
// v0.13.2: 112 more here and in the worst case below (no task writes a file into the phase's directory)
// v0.13.4: 320 more in both (a question CONTEXT leaves open for the owner is not asked by the slicer)
test('slicer prompt: the phase, the plan files to write, within 9856 bytes (en; 10880 with Russian instructions)', () => {
  const p = rolePrompt('slicer', slicerCtx());
  assert.ok(Buffer.byteLength(p) <= 10880, `${Buffer.byteLength(p)} bytes`);
  const en = rolePrompt('slicer', slicerCtx({ lang: 'en' }));
  assert.ok(Buffer.byteLength(en) <= 9856, `${Buffer.byteLength(en)} bytes`);
  for (const s of [
    'Goal: Owner questions from',
    `1. ${INFO6.successCriteria[0]}`,
    `5. ${INFO6.successCriteria[4]}`,
    ...INFO6.requirements.map((r) => `- ${r.id}: ${r.text}`),
    `- .planning/phases/05-${SLUG}/05-RESEARCH.md: the research; every pitfall it names becomes a task or a spike in some slice.`,
    `Write .planning/phases/05-${SLUG}/05-NN-PLAN.md, NN two digits from 01 up:`,
    `phase: 05-${SLUG}`,
    '## Signals',
    'Research signal: external API: "Telegram Bot API" in the goal. Every assumption about an external system that the research or the code does not prove is a spike slice first.',
  ]) assert.ok(p.includes(s), s);
  for (const s of ['Security:', '## Open questions', '## Gap round', '{{', '\\']) assert.ok(!p.includes(s), s);
});

test('slicer prompt: open questions without research, the security signal, a gap round after the existing plans', () => {
  const info = { ...INFO6, needsResearchItems: ['Does the API rate-limit per chat?'] };
  const open = rolePrompt('slicer', slicerCtx({ info, researchPath: undefined }));
  assert.ok(open.includes('## Open questions\nThe discussion left these unchecked; each becomes a spike slice unless the code answers it:\n- Does the API rate-limit per chat?\n'), open);
  assert.ok(!open.includes('the research; every pitfall'));
  assert.ok(!rolePrompt('slicer', slicerCtx({ info })).includes('## Open questions'), 'research answers them');

  const sec = rolePrompt('slicer', slicerCtx({ signals: { research: { yes: false, why: '' }, security: { yes: true, why: 'it changes files under auth/' } } }));
  assert.ok(sec.includes('## Signals\nSecurity: it changes files under auth/. Keep auth, private data and data routing between users in slices of their own, each protection with a must_haves truth and a test.\n'), sec);
  assert.ok(!sec.includes('Research signal:'));
  assert.ok(!rolePrompt('slicer', slicerCtx({ signals: NO_SIGNALS })).includes('## Signals'));
  // #23: an audit that runs only by default asks for no security slices
  const byDefault = { research: { yes: false, why: '' }, security: { yes: true, byDefault: true, why: 'no planned or changed file to judge: the audit runs' } };
  assert.ok(!rolePrompt('slicer', slicerCtx({ signals: byDefault })).includes('## Signals'));

  const ctx = slicerCtx({ findingsPath: undefined });
  for (const id of ['05-01', '05-02']) writePlan(ctx.root, id, compactPlan({ id }), SLUG);
  const gap = rolePrompt('slicer', { ...ctx, findingsPath: path.join(phaseDir(ctx.root), '05-VERIFICATION.md') });
  assert.ok(gap.includes(`## Gap round\n.planning/phases/05-${SLUG}/05-VERIFICATION.md is the verification report; its gaps are why you run again.`), gap);
  assert.ok(gap.includes('gap_closure: true, numbered from 03'));
  assert.ok(gap.includes(`Write .planning/phases/05-${SLUG}/05-NN-PLAN.md, NN two digits from 03 up:`));
  assert.ok(!gap.includes('(accepts)'), 'a report that cannot be read lists no gaps');
  // v0.11.7: how a gap that needs only the owner's acceptance is asked, when the report lists gaps
  const report = path.join(phaseDir(ctx.root), '05-VERIFICATION.md');
  fs.writeFileSync(report, '---\nstatus: gaps_found\ngaps:\n  - truth: "The greeting speaks the visitor\'s language"\n    status: failed\n    reason: "English only"\n---\n\n# Verification\n');
  const asks = rolePrompt('slicer', { ...ctx, findingsPath: report });
  assert.ok(asks.includes('its gaps are why you run again.') && asks.includes(' A gap only the owner can accept as it is: no slice; ask with "Gaps: <its numbers in the report\'s gaps list>" after Context and "(accepts)" ending the accepting option.'), asks);

  const none = rolePrompt('slicer', slicerCtx({ info: { ...INFO6, requirements: [], successCriteria: [], goal: '' } }));
  assert.ok(none.includes('Requirements (each id goes into the requirements of at least one slice):\n- none mapped to this phase\n'), none);
  assert.ok(none.includes('Success criteria:\n- none listed\n'));
  assert.ok(none.includes('Goal: (none in ROADMAP)\n'));
  assert.ok(rolePrompt('slicer', slicerCtx({ info: { ...INFO6, requirements: [{ id: 'X-01', text: '' }] } })).includes('\n- X-01\n'));
});

// L1's answers (lib/phase-signals.mjs): the discussion log's topics (each up to 300 characters), words, RESEARCH.md
const TOPICS = Array.from({ length: 4 }, (_, i) => long(`Does the API limit ${i + 1}?`, 300));
const L1_TOPICS = { yes: true, why: `the discussion log lists 4 research topics: ${TOPICS.join('; ')}` };
const L1_SECURITY = { yes: true, why: `auth: "login" in the goal ${'z'.repeat(400)}` };

test('slicer prompt: signals in L1\'s words are not repeated, and stay short', () => {
  const info = { ...INFO6, needsResearchItems: TOPICS };
  const open = rolePrompt('slicer', slicerCtx({ info, researchPath: undefined, signals: { research: L1_TOPICS, security: { yes: false, why: '' } } }));
  assert.ok(open.includes(`- ${TOPICS[0].slice(0, 159)}…\n`), 'the topics are open questions, in short');
  const logged = slicerCtx({ info: { ...info, needsResearchItems: [...TOPICS, 'a', 'b', 'c'] }, researchPath: undefined });
  fs.writeFileSync(path.join(phaseDir(logged.root), '05-DISCUSSION-LOG.md'), '# log\n');
  const all = rolePrompt('slicer', logged);
  assert.ok(all.includes(`The discussion left these unchecked (in full in .planning/phases/05-${SLUG}/05-DISCUSSION-LOG.md); each becomes`), all);
  assert.ok(all.includes('\n- a\n- and 2 more\n'), 'at most five topics');
  assert.ok(!open.includes('Research signal:'), 'the topics are not repeated as a signal');
  assert.ok(!open.includes('## Signals'));
  const researched = rolePrompt('slicer', slicerCtx({ info, signals: { research: L1_TOPICS, security: { yes: false, why: '' } } }));
  assert.ok(!researched.includes('## Open questions') && !researched.includes('Research signal:'), 'RESEARCH.md answers the topics');
  const exists = rolePrompt('slicer', slicerCtx({ signals: { research: { yes: true, why: 'RESEARCH.md already exists' }, security: { yes: false, why: '' } } }));
  assert.ok(!exists.includes('## Signals'), 'RESEARCH.md is already in the Read list');
  const sec = rolePrompt('slicer', slicerCtx({ signals: { research: { yes: false, why: '' }, security: L1_SECURITY } }));
  const line = sec.split('\n').find((l) => l.startsWith('Security: '));
  assert.ok(line.startsWith('Security: auth: "login" in the goal z') && line.includes('…. Keep auth, private data'), line);
  assert.ok(line.length < 200 + 'Security: '.length + 160, `${line.length} characters`);
});

// v0.6.1: the decide rule and the language line grew the slicer prompt; Russian instructions take two bytes a letter
// v0.8.1: 9472 for en (two rules more: the pinned files, the owner's live steps)
// 2026-12-04: 9984 for en and 10752 for ru (the no-window rule)
// v0.11.19: 10368 for en and 11392 for ru (the owner's product-decision rule); v0.13.1: 256 more (expected_red)
test('slicer prompt: the worst case stays within 11200 bytes (en) and 12224 (ru)', () => {
  const ctx = slicerCtx({
    info: { ...INFO6, needsResearchItems: TOPICS },
    researchPath: undefined,
    signals: { research: { yes: true, why: `external API: "${'Q'.repeat(300)} API" in the goal` }, security: L1_SECURITY },
  });
  for (const id of ['05-01', '05-02']) writePlan(ctx.root, id, compactPlan({ id }), SLUG);
  // v0.11.7: a report with many long gaps, listed by number in the gap round
  const gaps = Array.from({ length: 12 }, (_, i) => `  - truth: "${long(`gap ${i + 1}`, 400)}"\n    status: failed`).join('\n');
  fs.writeFileSync(path.join(phaseDir(ctx.root), '05-VERIFICATION.md'), `---\nstatus: gaps_found\ngaps:\n${gaps}\n---\n`);
  const p = rolePrompt('slicer', { ...ctx, info: { ...ctx.info, needsResearchItems: [] }, findingsPath: path.join(phaseDir(ctx.root), '05-VERIFICATION.md') });
  const q = rolePrompt('slicer', { ...ctx, findingsPath: path.join(phaseDir(ctx.root), '05-VERIFICATION.md') });
  const e = rolePrompt('slicer', { ...ctx, lang: 'en', findingsPath: path.join(phaseDir(ctx.root), '05-VERIFICATION.md') });
  for (const [x, cap] of [[p, 12224], [q, 12224], [e, 11200]]) {
    assert.ok(x.includes('## Gap round') && x.includes('Security: ') && x.includes('## Owner answers given ahead') && x.includes('"(accepts)"'));
    assert.ok(Buffer.byteLength(x) <= cap, `${Buffer.byteLength(x)} bytes`);
  }
  assert.ok(p.includes('Research signal: ') && q.includes('## Open questions'));
});

test('slicer prompt carries the slicing rules the spec fixes', () => {
  const p = rolePrompt('slicer', slicerCtx());
  for (const re of [
    /at most 5 tasks, its plan at most 8 KB/,
    /spike: true, wave 1, no depends_on/,
    /Cite the decisions a slice implements \(D-NN/,
    /never the whole test suite/,
    /do not commit/,
    /no globs, no directories, nothing GSD or turbo keeps \(the top of \.planning\/, its turbo\/, this phase's directory\)/,
  ]) assert.match(p, re);
  assert.match(p, /Прежде чем спросить, запишите готовые файлы планов; не коммитьте их\./);
  assert.ok(!p.includes('закоммитьте готовую работу'), 'the slicer is never told to commit');
  const en = rolePrompt('slicer', slicerCtx({ lang: 'en' }));
  assert.match(en, /Before you ask, write the plan files that are done; do not commit them\./);
  assert.ok(!en.includes('commit the work that is done'), 'the slicer is never told to commit');
  const bare = rolePrompt('slicer', slicerCtx({ researchPath: undefined }));
  assert.ok(bare.includes('code insights.\n- The code the phase touches'), 'no gap in the Read list without research');
});

// v0.11.19: 6528 (the owner's product-decision rule in the owner-question section)
test('fixer prompt: review findings, the diff in question, within 6672 bytes', () => {
  const p = rolePrompt('fixer', fixerCtx());
  assert.ok(Buffer.byteLength(p) <= 6672, `${Buffer.byteLength(p)} bytes`);
  for (const s of [
    `.planning/phases/05-${SLUG}/05-REVIEW.md is a GSD code review. Fix every Critical (CR-, BL-) and Warning (WR-) finding in it; leave Info (IN-) findings alone.`,
    'The changes in question: git diff 1a2b3c4d5e6f..9f8e7d6c5b4a. Leave code outside them alone unless a fix needs it.',
    '`fix(05): <finding id> <what>`',
    `Read .planning/phases/05-${SLUG}/05-CONTEXT.md only for the decisions a fix touches.`,
    'Прежде чем спросить, закоммитьте готовую работу.',
  ]) assert.ok(p.includes(s), s);
  for (const s of ['{{', '\\']) assert.ok(!p.includes(s), s);
});

test('v0.11.0: the fixer of a red the phase owns works within the files of all its slices, not the first slice\'s', () => {
  const red = { findingsPath: '.planning/turbo/run/tests-retest-1.log', diffRange: undefined, redSlice: '05-01', redTests: ['T1: answers 413 on a big body'], allowedFiles: ['src/a.js', 'src/b.js'] };
  const one = rolePrompt('fixer', fixerCtx(red));
  assert.ok(one.includes('The merge of slice 05-01 turned these tests red: "T1: answers 413 on a big body".'), one);
  assert.ok(one.includes('Change only the files of slice 05-01: src/a.js, src/b.js.'), one);
  assert.ok(one.includes('naming every file outside the slice you would change'), one);
  const all = rolePrompt('fixer', fixerCtx({ ...red, redPhase: true }));
  assert.ok(all.includes('The phase\'s slices, merged together, turned these tests red: "T1: answers 413 on a big body".'), all);
  assert.ok(all.includes('Change only the files of the phase\'s slices: src/a.js, src/b.js.'), all);
  assert.ok(all.includes('naming every file outside that list you would change'), all);
  assert.ok(!all.includes('slice 05-01'), 'the first slice is not named as the red\'s owner');
});

// Round 4 of #38 (the read of round 3, finding 4): a run red as a whole does not tell which failures a merge caused or
// which were red before the phase (a pytest run that stopped early never reached the rest; one whose count is more than
// its lines name holds a red no reader names). The fixer is told the run is red as a whole and why, never that the tests
// it names are the slice's and the rest was red before the phase.
test('#38 round 4: the fixer of a run red as a whole is told so and why, never that the rest was red before the phase', () => {
  const why = 'pytest stopped early (stopping after 1 failures): the tests after the stop did not run';
  const red = { findingsPath: '.planning/turbo/run/tests-retest-1.log', diffRange: undefined, redSlice: '05-01', redTests: ['tests/test_a.py::test_first_red'], allowedFiles: ['src/a.js'], redWhole: why };
  const p = rolePrompt('fixer', fixerCtx(red));
  assert.ok(p.includes(`The test run after the merge of slice 05-01 is red as a whole (${why}), so it does not tell which failures that merge caused or which were red before this phase: look into every failure in the output before you change code. The red tests it names: "tests/test_a.py::test_first_red".`), p);
  assert.ok(!p.includes('turned these tests red'), p);
  assert.ok(!p.includes('were red before this phase: leave them alone'), p);
  assert.ok(p.includes('Change only the files of slice 05-01: src/a.js.'), p);
  const phase = rolePrompt('fixer', fixerCtx({ ...red, redPhase: true, redTests: [], redWhole: 'the output names no failing test' }));
  assert.ok(phase.includes('The test run of the phase\'s slices, merged together, is red as a whole (the output names no failing test), so it does not tell which failures those slices caused or which were red before this phase: look into every failure in the output before you change code.'), phase);
});

// #25: a file outside the slice the owner allowed an earlier fixer of the phase is the next fixer's to change too
test('v0.11.7: the fixer is told the files outside its slice the owner allowed earlier in the phase', () => {
  const red = { findingsPath: '.planning/turbo/run/tests-retest-1.log', diffRange: undefined, redSlice: '05-02', redTests: ['test/registry.test.js > every source is registered'], allowedFiles: ['src/b.js'], ownerFiles: ['test/registry.test.js'] };
  const p = rolePrompt('fixer', fixerCtx(red));
  assert.ok(p.includes('Change only the files of slice 05-02: src/b.js. Changes to these files outside the slice were allowed earlier in this phase; you may change them too: test/registry.test.js. Code checks your commits against these lists and takes back any that change another file'), p);
  const none = rolePrompt('fixer', fixerCtx({ ...red, ownerFiles: [] }));
  assert.ok(none.includes('Change only the files of slice 05-02: src/b.js. Code checks your commits against that list'), none);
});

test('fixer prompt: a security audit, failing tests, named findings', () => {
  const sec = rolePrompt('fixer', fixerCtx({ findingsPath: '.planning/phases/05-x/05-SECURITY.md' }));
  assert.ok(sec.includes('.planning/phases/05-x/05-SECURITY.md is a GSD security audit. Fix every threat in its Threat Register whose Status is open, Severity critical or high, and Disposition mitigate.'), sec);
  const tests = rolePrompt('fixer', fixerCtx({ findingsPath: '.planning/turbo/run/build-tests-05.log' }));
  assert.ok(tests.includes('.planning/turbo/run/build-tests-05.log is the output of tests that failed after a merge. Make them pass by fixing the code; change a test only when it is plainly wrong about the behaviour the decisions or the plan set, and say so in your last message.'), tests);
  const named = rolePrompt('fixer', fixerCtx({ findingIds: ['CR-03', 'WR-01'], diffRange: undefined }));
  assert.ok(named.includes(`.planning/phases/05-${SLUG}/05-REVIEW.md is a GSD code review. Fix exactly these: CR-03, WR-01; leave everything else in it alone.`), named);
  assert.ok(!named.includes('git diff'));
  assert.ok(!named.includes('Fix every Critical'));
});

test('fixer prompt never closes a critical or high finding by documentation', () => {
  const p = rolePrompt('fixer', fixerCtx());
  for (const re of [
    /never by editing the report, a comment or a document, or by calling it accepted/,
    /No refactors, renames, reformatting, cleanups or new features/,
    /Change nothing under \.planning\//,
  ]) assert.match(p, re);
  assert.throws(() => rolePrompt('fixer', fixerCtx({ findingsPath: undefined })), /fixer: findingsPath is required/);
});

test('every role prompt carries the OWNER QUESTION block exactly', () => {
  for (const [role, ctx] of Object.entries(CASES)) {
    const p = rolePrompt(role, ctx());
    assert.ok(p.includes(BLOCK), role);
    const bare = rolePrompt(role, ctx({ preanswers: undefined }));
    assert.ok(bare.includes(BLOCK), role);
    assert.ok(!bare.includes('## Owner answers given ahead'), role);
    assert.ok(!bare.includes('\n\n\n'), role);
  }
});

test('fillTemplate: CRLF, missing values, blank runs', () => {
  assert.equal(fillTemplate('a\r\n{{x}}\r\n\r\n\r\nb', { x: '1' }), 'a\n1\n\nb\n');
  assert.throws(() => fillTemplate('{{nope}}', {}), /no value for \{\{nope\}\}/);
  assert.equal(fillTemplate('{{a}}', { a: '$& {{b}}' }), '$& {{b}}\n', 'values are inserted as they are, never re-read');
  assert.equal(fillTemplate('- a\r\n{{x}}\r\n- b\n', { x: '' }), '- a\n- b\n', 'an empty item leaves no gap in a list');
  assert.equal(fillTemplate('a\n{{x}}\nb', { x: 'one\r\n\r\n\r\ntwo\r' }), 'a\none\n\ntwo\n\nb\n', 'values lose their CRs too');
});

test('rolePrompt refuses what it cannot fill', () => {
  const ctx = builderCtx();
  assert.throws(() => rolePrompt('planner', ctx), /unknown role: planner/);
  assert.throws(() => rolePrompt('builder', { ...ctx, planPath: undefined }), /builder: planPath is required/);
  assert.throws(() => rolePrompt('builder', { ...ctx, contextPath: 'x.md' }), /contextPath must name a <phase>-CONTEXT\.md/);
  assert.throws(() => rolePrompt('slicer', { ...ctx, contextPath: '05-CONTEXT.md' }), /slicer: contextPath must be in the phase directory inside the project/);
  assert.throws(() => rolePrompt('fixer', { ...ctx, findingsPath: 'r-REVIEW.md', contextPath: path.join(ctx.root, '..', '05-CONTEXT.md') }), /fixer: contextPath must be in the phase directory/);
});

// v0.6.1 (live demo: lang en, the slicer's card came in Russian): the OWNER QUESTION instructions follow turbo's lang
test('the owner-question instructions follow the project language: lang en English, lang ru Russian', async () => {
  const { stepPrompt } = await import('../lib/build.mjs');
  const EN = 'The owner reads English: write the question, the context and every option in English, even when CLAUDE.md, your memory or the project\'s files use another language';
  const RU = 'Владелец читает по-русски: вопрос, контекст и каждый вариант пишите по-русски, даже если CLAUDE.md, ваша память или файлы проекта на другом языке';
  for (const [role, ctx] of Object.entries(CASES)) {
    const en = rolePrompt(role, ctx({ lang: 'en' }));
    const ru = rolePrompt(role, ctx({ lang: 'ru' }));
    assert.ok(en.includes(EN) && en.includes('## Asking the owner') && !/[А-Яа-яЁё]/.test(en), role);
    assert.ok(ru.includes(RU) && ru.includes('## Вопрос владельцу') && !ru.includes('## Asking the owner') && !ru.includes('The owner reads'), role);
    for (const p of [en, ru]) assert.ok(p.includes(BLOCK), `${role}: the block keeps its English field names`);
  }
  // no lang in the ctx: the project's config (slicePhase writes none: en by default)
  const plain = builderCtx();
  delete plain.lang;
  assert.ok(rolePrompt('builder', plain).includes(EN));
  // the step prompts with an owner block (discuss, integrate) follow it too
  for (const kind of ['discuss', 'integrate']) {
    const v = { core: 'C:/gsd', phase: '5', files: ['src/a.js'] };
    assert.ok(stepPrompt(kind, { ...v, lang: 'en' }).includes(EN), kind);
    const ru = stepPrompt(kind, { ...v, lang: 'ru' });
    assert.ok(ru.includes(RU) && ru.includes(BLOCK), kind);
  }
  assert.match(stepPrompt('discuss', { core: 'C:/gsd', phase: '5', lang: 'ru' }), /Прежде чем спросить, запишите то, что уже решено\./);
  assert.match(stepPrompt('integrate', { files: ['a'], lang: 'en' }), /Before you ask, leave the files you could not resolve as they are\./);
});

// v0.11.19 (an owner, after a discussion in auto mode decided by default to hide text their users wrote from the
// people the product serves: "such decisions are mine"): a product decision is the owner's in every role and in the headless
// discussion; only technical choices are taken by the recommended option.
test('product decisions: every role and the headless discussion ask the owner, never take a default', async () => {
  const { stepPrompt } = await import('../lib/build.mjs');
  const EN = ['every product decision: what users see, receive or can do, what is shown or hidden, a feature limited or left out, what an item means, which features ship)', 'Never settle a product decision by a default or a recommended option: ask, unless the requirements or the phase\'s decisions record the owner\'s own answer.'];
  const RU = ['любое продуктовое решение: что пользователи видят, получают или могут сделать, что показано или скрыто, урезанная или несделанная функция, что значит пункт, какие функции выходят)', 'Продуктовое решение не принимайте по умолчанию или рекомендованным вариантом: спросите, если требования или решения фазы не записали ответ самого владельца.'];
  for (const [lang, want] of [['en', EN], ['ru', RU]]) {
    for (const role of ['builder', 'fixer']) {
      const p = rolePrompt(role, CASES[role]({ lang }));
      for (const w of want) assert.ok(p.includes(w), `${role} ${lang}: ${w}`);
    }
    const s = rolePrompt('slicer', slicerCtx({ lang }));
    for (const w of want) assert.ok(s.includes(w), `slicer ${lang}: ${w}`);
    const d = stepPrompt('discuss', { core: 'C:/gsd', phase: '5', lang });
    for (const w of want) assert.ok(d.includes(w), `discuss ${lang}: ${w}`);
    assert.ok(d.includes('Wherever the workflow would ask about a technical choice, take its recommended option.'), lang);
    assert.ok(d.includes('A product decision (the owner-question section below says what one is) is never taken by a default: ask the owner with the OWNER QUESTION block'), lang);
    assert.ok(d.includes('end the bullet with (owner\'s answer)'), lang);
    assert.ok(!d.includes('wherever the workflow would ask, take its recommended option'), `${lang}: the old blanket default is gone`);
  }
});

// v0.6.1 (live demo: the slicer asked which language the greeting should use): decide like GSD's auto discussion
test('slicer prompt: decide with the recommended option and record it; ask only owner-level choices', () => {
  for (const lang of ['en', 'ru']) {
    const p = rolePrompt('slicer', slicerCtx({ lang }));
    assert.ok(p.includes('## Decide, do not ask\nLike GSD\'s discussion in auto mode, decide every choice a sensible builder can make'), lang);
    assert.ok(p.includes('take the recommended option and write it into the objective of the plan it shapes as `Decision (slicer): <choice> — <why>`'), lang);
    assert.ok(p.includes('Ask the owner only for what is theirs alone: money, accounts or credentials, a live or physical step, a product decision (see Asking the owner) that the requirements and CONTEXT do not record as the owner\'s own answer.'), lang);
    assert.ok(p.includes('A question CONTEXT gives to a builder stays the builder\'s: put it in that slice\'s tasks.'), lang);
    assert.ok(p.indexOf('## Decide, do not ask') < p.indexOf('## OWNER QUESTION'), lang);
  }
  for (const role of ['builder', 'fixer']) assert.ok(!rolePrompt(role, CASES[role]()).includes('Decision (slicer)'), role);
});

test('test.lists: slicer, builder and fixer get a short block on the pinned lists; without the setting each prompt is what is left with the block out', () => {
  const lists = [
    { tests: ['server/test/routes.test.js'], files: ['server/test/routes.json', 'docs/routes.md'], refresh: 'npm run pin:routes', dir: 'server' },
    { tests: ['test/store.test.js', 'test/my store.test.js'], files: ['test/store.test.js'] },
  ];
  for (const role of ROLES) {
    const ctx = CASES[role]();
    const without = rolePrompt(role, ctx);
    assert.doesNotMatch(without, /pinned list|\{\{/i, role);
    fs.mkdirSync(path.join(ctx.root, '.planning', 'turbo'), { recursive: true });
    fs.writeFileSync(path.join(ctx.root, '.planning', 'turbo', 'config.json'), JSON.stringify({ test: { lists } }));
    const p = rolePrompt(role, ctx);
    const block = /## Pinned lists\n(?:.+\n)+\n/.exec(p)[0];
    assert.equal(p.replace(block, ''), without, role);
    assert.ok(Buffer.byteLength(block) < 1500, `${role}: ${Buffer.byteLength(block)} bytes`);
    assert.ok(block.includes('- server/test/routes.json, docs/routes.md: checked by server/test/routes.test.js; rewritten from the tree by `npm run pin:routes` in server/\n'), block);
    assert.ok(block.includes('- test/store.test.js: checked by test/store.test.js, test/my store.test.js; kept by hand\n'), block);
    assert.match(block, /widens? a list to silence a real finding/, role);
  }
  const of = (role) => {
    const ctx = CASES[role]();
    fs.mkdirSync(path.join(ctx.root, '.planning', 'turbo'), { recursive: true });
    fs.writeFileSync(path.join(ctx.root, '.planning', 'turbo', 'config.json'), JSON.stringify({ test: { lists } }));
    return rolePrompt(role, ctx);
  };
  assert.match(of('slicer'), /leave its files out of files_modified, so that slices stay parallel\. A list kept by hand goes into the files_modified/);
  assert.match(of('builder'), /These files are yours to change too.*run the tests of every list once: `node "[^"]+\/bin\/turbo-run\.mjs" test-changed --only server\/test\/routes\.test\.js --only test\/store\.test\.js --only "test\/my store\.test\.js"`/);
});
