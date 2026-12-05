import { test } from 'node:test';
import assert from 'node:assert/strict';
import { repairDecisionBullets } from '../lib/decision-bullets.mjs';

// #36: GSD's discuss step wrote the CONTEXT.md decisions as `- **D-NN-MM Title.** body` and `- **D-NN-MM** body`;
// GSD's parseDecisions reads neither, so its decision-coverage gate answered could-not-parse and the build halted.

// A CONTEXT.md as GSD's template lays it out, with these lines in its <decisions> block.
const context = (...bullets) => [
  '# Phase 5: Demo Feature - Context', '', '<domain>', '## Phase Boundary', '', 'Ship the demo.', '', '</domain>', '',
  '<decisions>', '## Implementation Decisions', '', '### Demo', ...bullets, '', "### Claude's Discretion", 'Naming.', '', '</decisions>', '',
].join('\n');

test('the two reported shapes get the colon GSD reads, and nothing else changes', () => {
  const r = repairDecisionBullets(context('- **D-05-01 Greet takes a name.** greet() returns Hello, <name>', '- **D-05-02** farewell prints bye', '- **D-05-03:** logs nothing'));
  assert.deepEqual(r.ids, ['D-05-01', 'D-05-02']);
  assert.equal(r.text, context('- **D-05-01: Greet takes a name.** greet() returns Hello, <name>', '- **D-05-02:** farewell prints bye', '- **D-05-03:** logs nothing'));
});

test('bullets GSD already reads stay as they are', () => {
  const good = context(
    '- **D-01:** greet takes a name',
    '- **D-02 — Farewell** prints bye',
    '- **D-03 – Logs** nothing',
    '- **D-04: Title.** body',
    '- **D4-05:** a phase-prefixed id',
    '- **D-06 [informational]:** background',
    '- **D-07 Title: with a colon.** body',
    '- **D-08:** text with **bold** in it',
  );
  assert.deepEqual(repairDecisionBullets(good), { text: good, ids: [] });
});

test('idempotent: a repaired text is left as it is', () => {
  const once = repairDecisionBullets(context('- **D-01 Greet.** greet takes a name', '- **D-02** farewell prints bye'));
  assert.deepEqual(once.ids, ['D-01', 'D-02']);
  assert.deepEqual(repairDecisionBullets(once.text), { text: once.text, ids: [] });
});

test('CRLF line ends are kept', () => {
  const crlf = (t) => t.replace(/\n/g, '\r\n');
  const r = repairDecisionBullets(crlf(context('- **D-01 Greet.** greet takes a name', '- **D-02** farewell prints bye')));
  assert.deepEqual(r.ids, ['D-01', 'D-02']);
  assert.equal(r.text, crlf(context('- **D-01: Greet.** greet takes a name', '- **D-02:** farewell prints bye')));
  assert.equal(/[^\r]\n/.test(r.text), false, 'no bare LF');
});

test('text inside a code fence stays as it is, as GSD skips it', () => {
  const fenced = context('- **D-01:** greet takes a name', '```md', '- **D-09 Example.** not a decision', '```', '~~~', '- **D-08** nor this', '~~~', '- **D-02 Farewell.** prints bye');
  const r = repairDecisionBullets(fenced);
  assert.deepEqual(r.ids, ['D-02']);
  assert.equal(r.text, fenced.replace('- **D-02 Farewell.**', '- **D-02: Farewell.**'));
});

test('tagged ids keep their tags: the colon goes after the bracket', () => {
  const r = repairDecisionBullets(context('- **D-01 [informational] Background.** the old API stays', '- **D-02 [deferred, folded]** later', '- **D-03[informational] Tight.** no space'));
  assert.deepEqual(r.ids, ['D-01', 'D-02', 'D-03']);
  assert.equal(r.text, context('- **D-01 [informational]: Background.** the old API stays', '- **D-02 [deferred, folded]:** later', '- **D-03[informational]: Tight.** no space'));
});

test('GSD\'s id grammar, never a looser one: phase prefixes and alphanumeric tails, not DEC-01 or D4x-01', () => {
  const r = repairDecisionBullets(context('- **D4-01 Prefixed.** body', '- **D-INFRA-02 Infra.** body', '- **DEC-03 Other grammar.** body', '- **D4x-04 Typo.** body', '- **D- Empty.** body'));
  assert.deepEqual(r.ids, ['D4-01', 'D-INFRA-02']);
  assert.equal(r.text, context('- **D4-01: Prefixed.** body', '- **D-INFRA-02: Infra.** body', '- **DEC-03 Other grammar.** body', '- **D4x-04 Typo.** body', '- **D- Empty.** body'));
});

test('bold bullets that are no decisions stay as they are, and so do decision-shaped bullets outside the decisions', () => {
  const text = [
    '# Phase 5: Demo Feature - Context', '', '<domain>', '- **Scope** the demo only', '- **D-Day plan** ship on Friday', '</domain>', '',
    '<decisions>', '## Implementation Decisions', '', '- **Scope:** the greeting', '- **Note** a remark', '- **D-01 Greet.** greet takes a name', '</decisions>', '',
    '<specifics>', '- **D-02 Later.** outside the block', '</specifics>', '',
  ].join('\n');
  const r = repairDecisionBullets(text);
  assert.deepEqual(r.ids, ['D-01']);
  assert.equal(r.text, text.replace('- **D-01 Greet.**', '- **D-01: Greet.**'));
});

test('without a <decisions> block, the section under a decisions heading is read, as GSD reads it', () => {
  const text = ['# Context', '', '## Implementation Decisions', '', '- **D-01 Greet.** greet takes a name', '', '## Specifics', '', '- **D-02 Later.** not a decision section', ''].join('\n');
  const r = repairDecisionBullets(text);
  assert.deepEqual(r.ids, ['D-01']);
  assert.equal(r.text, text.replace('- **D-01 Greet.**', '- **D-01: Greet.**'));
  const none = '# Context\n\n- **D-01 Greet.** greet takes a name\n';
  assert.deepEqual(repairDecisionBullets(none), { text: none, ids: [] }, 'no block and no heading: GSD reads no bullet');
});

test('a lead-in that wraps onto the next line gets its colon on the first line', () => {
  const r = repairDecisionBullets(context('- **D-01 A long title that', '  wraps.** greet takes a name', '- **D-02:** farewell prints bye'));
  assert.deepEqual(r.ids, ['D-01']);
  assert.equal(r.text, context('- **D-01: A long title that', '  wraps.** greet takes a name', '- **D-02:** farewell prints bye'));
});

test('a bullet the colon alone does not make readable stays as it is', () => {
  const bad = context('- **D-01 Use *x* here.** a star in the title', '- **D-02.** a full stop after the id', '- **D-03 - Dash.** a hyphen first', '- **D-04', '  [informational] Split.** a tag on the next line', '- **D-05 never closes');
  assert.deepEqual(repairDecisionBullets(bad), { text: bad, ids: [] });
});

test('a nested decision-shaped bullet under a decision GSD reads stays: GSD folds it into that decision', () => {
  const text = context('- **D-01:** greet takes a name', '  - **D-02 see D-01** an elaboration');
  assert.deepEqual(repairDecisionBullets(text), { text, ids: [] });
});

test('an empty or decision-less text is returned as it is', () => {
  assert.deepEqual(repairDecisionBullets(''), { text: '', ids: [] });
  const plain = context('Nothing decided yet.');
  assert.deepEqual(repairDecisionBullets(plain), { text: plain, ids: [] });
});
