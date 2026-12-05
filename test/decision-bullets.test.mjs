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

// review of #36, finding 2: GSD folds a deeper bullet into the open decision (#3169), so a repaired bullet would take a
// decision GSD reads today (or one repaired after it) out of the coverage: such a bullet goes to the owner's card
test('a bullet with a deeper decision bullet under it stays as it is: the repair would fold that decision into it', () => {
  const read = context('- **D-01 Title.** body', '  - **D-02:** sub');
  assert.deepEqual(repairDecisionBullets(read), { text: read, ids: [] });
  const both = context('- **D-01 Title.** body', '  - a note', '  continued', '  - **D-02 Sub.** sub');
  const r = repairDecisionBullets(both);
  assert.deepEqual(r.ids, ['D-02'], 'the deeper one, with nothing under it, is repaired');
  assert.equal(r.text, both.replace('- **D-02 Sub.**', '- **D-02: Sub.**'));
  // a deeper bullet that is no decision is folded as GSD means it: the repair goes on
  const note = context('- **D-01 Title.** body', '  - see D-02 in the notes', '- **D-02:** next');
  assert.deepEqual(repairDecisionBullets(note).ids, ['D-01']);
  // a decision bullet at the same depth, or after a blank line, is no deeper one
  const flat = context('- **D-01 Title.** body', '- **D-02:** next', '', '  - **D-03:** after a blank line');
  assert.deepEqual(repairDecisionBullets(flat).ids, ['D-01']);
});

// second review of #36: GSD keeps a decision open past a plain bullet at any depth (only a blank line, a ### heading or
// a bullet as shallow that is a decision or attempts an id ends it), so a deeper decision after such a bullet is folded
test('a plain bullet does not end the bullet\'s scope: a deeper decision after it still keeps the bullet as it is', () => {
  const reader = context('- **D-01 Title.** body', '- plain note', '  - **D-02:** sub');
  assert.deepEqual(repairDecisionBullets(reader), { text: reader, ids: [] });
  const shallower = context('  - **D-01 Title.** body', '- plain shallower', '    - **D-02:** deep');
  assert.deepEqual(repairDecisionBullets(shallower), { text: shallower, ids: [] });
  // the scope does end at a blank line, a ### heading, or a decision (or an id attempt) as shallow
  for (const [name, between] of [['blank line', ''], ['heading', '### Other'], ['decision', '- **D-03:** next'], ['id attempt', '- **D-04 Other.** next']]) {
    assert.ok(repairDecisionBullets(context('- **D-01 Title.** body', '- plain note', between, '  - **D-02:** sub')).ids.includes('D-01'), name);
  }
  // the issue's shapes followed by plain bullets and prose, with no decision id below: still repaired
  const issue = context('- **D-05-01 Greet takes a name.** greet() returns Hello', '- **D-05-02** farewell prints bye', '- plain note', '  - nested plain', '- another note', 'prose', '- **D-05-03:** logs nothing');
  const r = repairDecisionBullets(issue);
  assert.deepEqual(r.ids, ['D-05-01', 'D-05-02']);
  assert.equal(r.text, issue.replace('- **D-05-01 Greet', '- **D-05-01: Greet').replace('- **D-05-02**', '- **D-05-02:**'));
});

// finding 5: an id without a digit is prose (D-Day, D-Bus), never a decision turbo makes
test('an id with no digit is prose, never repaired', () => {
  const text = context('- **D-Day planning** ship on Friday', '- **D-Bus integration** over the session bus', '- **D-INFRA-02 Infra.** body');
  const r = repairDecisionBullets(text);
  assert.deepEqual(r.ids, ['D-INFRA-02']);
  assert.equal(r.text, text.replace('- **D-INFRA-02 Infra.**', '- **D-INFRA-02: Infra.**'));
});

// finding 6: `**D-01**: body` -> `**D-01:** body`, never a double colon
test('a colon after the closing ** of a bare id moves inside it', () => {
  const r = repairDecisionBullets(context('- **D-01**: greet takes a name', '- **D-02 [deferred]**: later', '- **D-03**:tight'));
  assert.deepEqual(r.ids, ['D-01', 'D-02', 'D-03']);
  assert.equal(r.text, context('- **D-01:** greet takes a name', '- **D-02 [deferred]:** later', '- **D-03:**tight'));
});

test('an empty or decision-less text is returned as it is', () => {
  assert.deepEqual(repairDecisionBullets(''), { text: '', ids: [] });
  const plain = context('Nothing decided yet.');
  assert.deepEqual(repairDecisionBullets(plain), { text: plain, ids: [] });
});
