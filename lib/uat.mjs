import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { finalClass, recordedClass, rowClass, rowFloor, rowOf, splitItem, itemText, CLASSES, LIVE_PART_RE } from './uat-classify.mjs';
import { phaseArtifacts } from './phase-files.mjs';
import { runDir, stateRoot } from './paths.mjs';
import { SECRET_RULES, readWide } from './secrets.mjs';
import { writeFileDurable } from './fsx.mjs';
import { overlay } from './lead.mjs';
import { liveAnswer, readAnswers, readQuestions } from './questions.mjs';
import { phaseNotes } from './inbox.mjs';

const HEADING_RE = /^###\s*(\d+)\.\s*(.+)$/;
const FIELD_RE = /^([a-z_]+):[ \t]*(.*)$/;
const SEVERITIES = ['blocker', 'major', 'minor', 'cosmetic'];
const RECORD_KEYS = new Set(['result', 'reason', 'reported', 'severity', 'source', 'class', 'checks', 'harness', 'head', 'main', 'attested', 'evidence', 'blocked_by', 'signed', 'retest', 'owner_report']);
// #30: an issue takes a row of any class: finding a defect signs nothing, so anyone may report one (the owner's
// controller session included); a pass on a C or D row stays the owner's (an owner report, uat sign)
const RESULT_CLASS = { pass: ['A', 'B'], issue: CLASSES, deferred: ['C'], owner: ['D'] };
// how turbo-uat checks an item (spec §6.3); a browser MCP tool is never one of them. static (F1): a search or a diff of
// the tracked code (git grep, git diff), for an item about the code itself
const HARNESSES = ['playwright-script', 'http', 'socket', 'static'];
// marks the rows and the Gaps / Deferred Follow-Ups entries turbo wrote
const OWN = 'source: turbo-uat';
const HEX_SHA256 = /^[0-9a-f]{64}$/;
const HEX_HEAD = /^[0-9a-f]{7,64}$/;
// One evidence line of a UAT row. The digest goes in brackets after a space, never as `sha256:<hex>`: a file name
// with a key-like word (`t1-viewer-card-auth.txt sha256:<64 hex>`) is gitleaks' generic-api-key shape (a keyword, up
// to 20 word characters, `:`, a long value), so every such row turned a project's history scan red (demo-app 38, 44.5
// and 46 UAT). With no `:`, `=` or `,` before the value the rule has no assignment to match.
const evidenceLine = (e) => `  - ${e.file} (sha256 ${e.sha256})`;
// control characters plus U+2028/U+2029, which GSD's heading scan treats as line breaks (built, not written, so
// no tool turns the escapes into the raw separators)
const CONTROL_RE = new RegExp(`[\x00-\x1f\x7f${String.fromCharCode(0x2028, 0x2029)}]`);
export const DEFERRED_PREFIX = 'Deferred follow-up: ';
// the deferral GSD's UAT predicate accepts on a skipped row's first reason line (uat-predicate.cjs, G12)
const DEFERRED_REASON_RE = /^["']?deferred follow-up\b/i;
const EVIDENCE_DIR = '.planning/turbo/run/evidence';

// one line: a line break and every other control character (a lone CR, U+2028 and U+2029 too) become a space
const CONTROL_ALL = new RegExp(CONTROL_RE.source, 'g');
const one = (s) => String(s ?? '').replace(/\s*\r?\n\s*/g, ' ').replace(CONTROL_ALL, ' ').trim();
const quote = (s) => `"${one(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

// A field's whole value: a block scalar's lines, or the first line with every indented continuation line after it
// (a plain or quoted value that spans lines), joined by spaces.
function fieldText(lines, t, key) {
  if (!Object.hasOwn(t.fields, key)) return '';
  const v = t.fields[key].trim();
  const out = [];
  for (let i = t.fieldLine[key] + 1; i < t.end && /^\s+\S/.test(lines[i]); i++) out.push(lines[i].trim());
  return (/^[|>][-+]?$/.test(v) ? out : [v, ...out]).filter(Boolean).join(' ');
}

export function parseUat(text) {
  const lines = String(text).split(/\r?\n/);
  const tests = [];
  let section = '';
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^## /.test(line)) {
      section = line.slice(3).trim();
      cur = null;
      continue;
    }
    if (section !== 'Tests') continue;
    const h = HEADING_RE.exec(line);
    if (h) {
      // trimmed: LIVE_PART_RE is anchored at the end of the name
      cur = { number: Number(h[1]), name: h[2].trim(), start: i, end: i + 1, fields: {}, fieldLine: {} };
      tests.push(cur);
      continue;
    }
    if (!cur) continue;
    cur.end = i + 1;
    const f = FIELD_RE.exec(line);
    if (f && !Object.hasOwn(cur.fields, f[1])) {
      cur.fields[f[1]] = f[2];
      cur.fieldLine[f[1]] = i;
    }
  }
  for (const t of tests) {
    const m = /^\[?([\w-]+)\]?/.exec(t.fields.result || '');
    t.result = m ? m[1].toLowerCase() : 'missing';
    t.expected = fieldText(lines, t, 'expected');
    t.reason = fieldText(lines, t, 'reason');
  }
  return { lines, tests };
}

function recordLines(r, head) {
  const out = [];
  if (r.result === 'pass') out.push('result: pass');
  else if (r.result === 'issue') out.push('result: issue', `reported: ${quote(r.reported)}`, `severity: ${SEVERITIES.includes(r.severity) ? r.severity : 'major'}`);
  else if (r.result === 'deferred') out.push('result: skipped', `reason: ${quote(DEFERRED_PREFIX + one(r.reason))}`);
  else out.push('result: [pending]');
  // #7: a pass the owner reported is the owner's row (as a signed one), never turbo-uat's to record again
  out.push(r.ownerReport ? 'source: owner' : OWN, `class: ${r.class}`);
  if (Array.isArray(r.checks) && r.checks.length) out.push(`checks: ${r.checks.map(one).join('; ')}`);
  if (r.harness) out.push(`harness: ${one(r.harness)}`);
  if (r.ownerReport) out.push(`owner_report: ${r.ownerReport}`);
  out.push(`head: ${head}`);
  if (Array.isArray(r.evidence) && r.evidence.length) {
    out.push('evidence:');
    for (const e of r.evidence) out.push(evidenceLine(e));
  }
  return out;
}

// The block's own lines without earlier record fields (and their indented continuations).
function keptLines(block, keys = RECORD_KEYS) {
  const kept = [];
  let dropping = false;
  for (const line of block) {
    const k = FIELD_RE.exec(line)?.[1];
    if (k) dropping = keys.has(k);
    else if (line.trim() && !/^\s/.test(line)) dropping = false;
    if (!dropping) kept.push(line);
  }
  while (kept.length && !kept.at(-1).trim()) kept.pop();
  return kept;
}

function insertSectionEnd(lines, title, add) {
  const start = lines.findIndex((l) => l.trim() === `## ${title}`);
  if (start < 0) {
    const out = [...lines];
    while (out.length && !out.at(-1).trim()) out.pop();
    return [...out, '', `## ${title}`, '', ...add, ''];
  }
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  if (end < 0) end = lines.length;
  let at = end;
  while (at > start + 1 && !lines[at - 1].trim()) at--;
  return [...lines.slice(0, at), '', ...add, '', ...lines.slice(end)];
}

// The entries of a `## <title>` list: a column-0 "- " line and the indented lines after it.
function listEntries(lines, title) {
  const start = lines.findIndex((l) => l.trim() === `## ${title}`);
  const entries = [];
  if (start < 0) return entries;
  for (let i = start + 1; i < lines.length && !/^## /.test(lines[i]); i++) {
    if (/^- /.test(lines[i])) entries.push({ from: i, to: i + 1 });
    else if (entries.at(-1)?.to === i && /^\s+\S/.test(lines[i])) entries.at(-1).to = i + 1;
  }
  return entries.map((e) => ({ ...e, body: lines.slice(e.from, e.to) }));
}

const entryField = (body, key) => {
  const re = new RegExp(`^(?:- | {2})${key}:[ \\t]*(.*)$`);
  for (const l of body) {
    const m = re.exec(l);
    if (m) return m[1].trim().replace(/^["'[]+|["'\]]+$/g, '');
  }
  return null;
};

// ops: key -> {write: lines} (turbo's entry for that key) or {resolve: (body) => lines} (what becomes of turbo's
// own entry when the test no longer needs one). Entries turbo did not write are never changed; writing next to one
// with the same key is refused.
function rewriteEntries(lines, title, keyOf, ops) {
  const out = [...lines];
  const done = new Set();
  for (const e of listEntries(lines, title).reverse()) {
    const key = keyOf(e.body);
    const op = ops.get(key);
    if (!op) continue;
    if (!e.body.some((l) => l.trim() === OWN)) {
      if (op.write) throw new Error(`## ${title} already has an entry ${key} that turbo-uat did not write; left alone`);
      continue;
    }
    // from the end: the last of turbo's entries for a key is rewritten, every earlier duplicate is dropped
    const repl = done.has(key) ? [] : (op.write || op.resolve(e.body));
    done.add(key);
    out.splice(e.from, e.to - e.from, ...repl);
    if (!repl.length && !out[e.from]?.trim() && !out[e.from - 1]?.trim()) out.splice(e.from, 1);
  }
  const add = [...ops].filter(([k, op]) => op.write && !done.has(k)).flatMap(([, op]) => op.write);
  return add.length ? insertSectionEnd(out, title, add) : out;
}

const countsOf = (text) => {
  const { tests } = parseUat(text);
  const n = (rs) => tests.filter((t) => rs.includes(t.result)).length;
  return { total: tests.length, passed: n(['pass', 'passed']), issues: n(['issue']), pending: n(['pending']), skipped: n(['skipped']), blocked: n(['blocked']) };
};

function recount(lines) {
  const counts = countsOf(lines.join('\n'));
  const start = lines.findIndex((l) => l.trim() === '## Summary');
  if (start < 0) return insertSectionEnd(lines, 'Summary', Object.entries(counts).map(([k, v]) => `${k}: ${v}`));
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  if (end < 0) end = lines.length;
  return lines.map((l, i) => {
    const m = i > start && i < end ? /^(total|passed|issues|pending|skipped|blocked):/.exec(l) : null;
    return m ? `${m[1]}: ${counts[m[1]]}` : l;
  });
}

function touchUpdated(lines, now) {
  if (lines[0] !== '---') return lines;
  const end = lines.indexOf('---', 1);
  return lines.map((l, i) => (i > 0 && i < end && /^updated:/.test(l) ? `updated: ${now.toISOString()}` : l));
}

const gapLines = (phase, number, expected, r) => [
  `- gap_id: G-${phase}-${number}`,
  `  truth: ${quote(expected)}`,
  '  status: failed',
  `  reason: ${quote(`turbo-uat reported: ${one(r.reported)}`)}`,
  `  severity: ${SEVERITIES.includes(r.severity) ? r.severity : 'major'}`,
  `  test: ${number}`,
  '  artifacts: []',
  '  missing: []',
  `  ${OWN}`,
];

// turbo's own gap after the test is no longer an issue (GSD lists every entry that is not resolved as open)
const resolvedGap = (body, head, by = 'turbo-uat') => [
  ...body.filter((l) => !/^ {2}(resolved_by|resolved_at):/.test(l)).map((l) => (/^ {2}status:/.test(l) ? '  status: resolved' : l)),
  `  resolved_by: ${by}`,
  `  resolved_at: ${head}`,
];

// #7 (live run: the owner answered «All clean» to a card of the phase about the phone, and a note said the same; turbo-uat
// deferred both device rows as live checks and the owner's result was lost): the owner's own word on the phase, for
// turbo-uat (turbo-run uat plan) and the recorder. answers: the live answers to the phase's cards given on an owner
// channel (never the assistant's, turbo's automatic or a standing rule's, nor a preference), each with its card's
// question when the questions file still has it; notes: the phase's notes from the owner (turbo-run note), never turbo's.
const OWNER_CHANNELS = new Set(['session', 'pane', 'telegram']);
export function ownerReports(root, phase) {
  const records = readAnswers(root, phase);
  const cards = new Map(readQuestions(root, phase).map((q) => [q.id, q]));
  const answers = [...new Set(records.map((r) => r.id))].map((id) => liveAnswer(records, id))
    .filter((a) => a && OWNER_CHANNELS.has(a.by) && !a.defer)
    .map((a) => ({ id: a.id, question: cards.get(a.id)?.question ?? null, context: cards.get(a.id)?.context ?? '', answer: a.label ?? a.answer ?? '', by: a.by, at: a.at }));
  const notes = phaseNotes(root, phase).filter((n) => n.by === 'owner').map((n) => ({ note: n.seq, text: n.text, at: n.at }));
  return { answers, notes };
}

// The owner's answer or note a result cites, as its row names it (as a signed row names its answer). Throws when the
// citation names none of reports.
function ownerCitation(r, reports, phase) {
  if (r.answer !== undefined) {
    const a = (reports?.answers ?? []).find((x) => x.id === String(r.answer));
    if (!a) throw new Error(`test ${r.test}: ${one(r.answer)} is no answer of the owner in phase ${phase}`);
    return one(`answer ${a.id} (${a.by}, ${a.at})`);
  }
  const n = (reports?.notes ?? []).find((x) => x.note === Number(r.note));
  if (!n) throw new Error(`test ${r.test}: ${one(r.note)} is no note of the owner in phase ${phase}`);
  return one(`note ${n.note} (turbo-run note, ${n.at})`);
}

function checkEvidence(r) {
  for (const e of Array.isArray(r.evidence) ? r.evidence : []) {
    if (typeof e?.file !== 'string' || !e.file.trim() || CONTROL_RE.test(e.file)) {
      throw new Error(`test ${r.test}: an evidence file name must be non-empty and free of control characters`);
    }
    if (!HEX_SHA256.test(String(e.sha256))) throw new Error(`test ${r.test}: evidence sha256 must be 64 lower-case hex characters`);
  }
}

// reports (#7): ownerReports of the phase, the answers and notes an owner-reported pass may cite.
export function applyUatResults(text, results, { head, phase, now = new Date(), autonomy = 'standard', reports = null }) {
  if (!HEX_HEAD.test(String(head ?? ''))) throw new Error('head must be a hex commit id');
  const eol = String(text).includes('\r\n') ? '\r\n' : '\n';
  const { lines, tests } = parseUat(text);
  const byNum = new Map(tests.map((t) => [t.number, t]));
  const liveOf = new Map();
  for (const t of tests) {
    const m = LIVE_PART_RE.exec(t.name);
    if (m) liveOf.set(Number(m[1]), t);
  }
  let next = tests.reduce((m, t) => Math.max(m, t.number), 0) + 1;
  const replaced = new Map();
  const added = [];
  const gapOps = new Map();
  const deferOps = new Map();
  const seen = new Set();
  const liveHalves = new Map();
  for (const r of results) {
    const src = byNum.get(Number(r.test));
    if (!src) throw new Error(`no test ${r.test} in the UAT file`);
    if (!CLASSES.includes(r.class)) throw new Error(`test ${r.test}: class must be one of ${CLASSES.join(', ')}`);
    if (!Object.hasOwn(RESULT_CLASS, r.result)) throw new Error(`test ${r.test}: result must be pass, issue, deferred or owner`);
    // GSD's predicate passes any "Deferred follow-up" reason, an empty one too
    if (r.result === 'deferred' && !one(r.reason)) throw new Error(`test ${r.test}: a deferred result needs a reason`);
    if (r.result === 'issue' && !one(r.reported)) throw new Error(`test ${r.test}: an issue result needs what was reported`);
    // #7: a live check the owner did and reported passed in this phase is the owner's pass, citing their answer or note
    const cited = r.answer !== undefined || r.note !== undefined;
    let ownerReport = null;
    if (cited) {
      if (r.answer !== undefined && r.note !== undefined) throw new Error(`test ${r.test}: cite one owner answer or note, not both`);
      if (r.result !== 'pass') throw new Error(`test ${r.test}: an owner answer or note is cited on a pass only`);
      if (r.class !== 'C') throw new Error(`test ${r.test}: an owner-reported pass is for a class C item (a live check the owner did); an owner item keeps its sign-off card, an A or B item is checked here`);
      ownerReport = ownerCitation(r, reports, phase);
    }
    // spec §6.3: a pass proves what was observed
    if (r.result === 'pass' && !cited && !(Array.isArray(r.evidence) && r.evidence.length)) throw new Error(`test ${r.test}: a pass result needs at least one evidence file`);
    if (r.harness !== undefined && r.harness !== null && r.harness !== '' && !HARNESSES.includes(r.harness)) {
      throw new Error(`test ${r.test}: harness must be one of ${HARNESSES.join(', ')}`);
    }
    checkEvidence(r);
    let det;
    let floor;
    let parts = null;
    let part = null;
    if (r.split) {
      // a live part the recorder appended is classified whole and never split again (as uatPlan does)
      const live = LIVE_PART_RE.exec(src.name);
      if (live) throw new Error(`test ${src.number} is the live part of test ${live[1]} and is never split again`);
      // the floor of a split part comes from turbo's own split of the test, never from the agent's text
      parts = splitItem(itemText(src), { autonomy });
      part = parts.find((p) => p.part === r.split && one(p.text) === one(r.expected));
      if (!part) throw new Error(`test ${r.test}: the ${r.split} part does not match the deterministic split of the test`);
      det = part.class;
    } else {
      // #31: the whole row's floor as the plan has it (rowClass): its text's class raised to the class turbo-uat
      // recorded there, or A for a fix-or-accept row re-tested after its fix
      ({ det, class: floor } = rowClass(rowOf(src), { autonomy }));
    }
    const target = r.split === 'live' ? liveOf.get(src.number) : src;
    // a class turbo-uat recorded on the row raises its floor: a later run never lowers what an agent raised (C1)
    if (r.split) floor = target ? rowFloor(det, target) : det;
    if (finalClass(floor, r.class) !== r.class) {
      throw new Error(`test ${r.test}: class ${r.class} is below ${floor === det ? `the deterministic class ${det}` : `the class ${floor} turbo-uat recorded for this test`}`);
    }
    if (!ownerReport && !RESULT_CLASS[r.result].includes(r.class)) throw new Error(`test ${r.test}: ${/^[aeiou]/.test(r.result) ? 'an' : 'a'} ${r.result} result cannot have class ${r.class}`);
    // the recorded text of a split part is turbo's own part, never the agent's copy of it
    const expected = part ? one(part.text) : src.expected;
    if (r.split === 'hermetic' && !liveHalves.has(src.number)) liveHalves.set(src.number, { src, live: parts.find((p) => p.part === 'live') });
    if (r.split === 'live') liveHalves.set(src.number, null);
    if (target && target.result !== 'pending' && target.fields.source !== 'turbo-uat') {
      throw new Error(`test ${target.number} already has a result that turbo-uat did not write (${target.result}); left alone`);
    }
    let number;
    if (r.split === 'live' && !target) {
      if (seen.has(`live:${src.number}`)) throw new Error(`test ${src.number} has two results for its live part`);
      seen.add(`live:${src.number}`);
      number = next++;
      added.push(`### ${number}. ${one(src.name)} (live part, split from test ${src.number})`, `expected: ${expected}`, ...recordLines({ ...r, ownerReport }, head), '');
    } else {
      number = target.number;
      if (seen.has(number)) throw new Error(`test ${number} has two results`);
      seen.add(number);
      const body = [lines[target.start], ...keptLines(lines.slice(target.start + 1, target.end)), ...recordLines({ ...r, ownerReport }, head), ''];
      replaced.set(target.start, { end: target.end, body });
    }
    // one Gaps / Deferred Follow-Ups entry per test; a re-record rewrites turbo's own entry
    gapOps.set(`G-${phase}-${number}`, r.result === 'issue' ? { write: gapLines(phase, number, expected, r) } : { resolve: (b) => resolvedGap(b, head, ownerReport ? 'owner' : 'turbo-uat') });
    deferOps.set(String(number), r.result === 'deferred'
      ? { write: [`- test: ${number}`, `  idea: ${quote(r.reason)}`, `  deferred_at: ${now.toISOString().slice(0, 10)}`, `  ${OWN}`] }
      : { resolve: () => [] });
  }
  // a hermetic result never closes a split test alone: without a live result or an earlier live row, the live half
  // is appended as a pending row with turbo's own text and class
  for (const [n, half] of liveHalves) {
    if (!half || liveOf.has(n)) continue;
    const number = next++;
    added.push(`### ${number}. ${one(half.src.name)} (live part, split from test ${n})`, `expected: ${one(half.live.text)}`,
      ...recordLines({ result: 'pending', class: half.live.class }, head), '');
  }
  let out = [];
  for (let i = 0; i < lines.length; i++) {
    const rep = replaced.get(i);
    if (rep) {
      out.push(...rep.body);
      i = rep.end - 1;
    } else {
      out.push(lines[i]);
    }
  }
  if (added.length) out = insertSectionEnd(out, 'Tests', added.slice(0, -1));
  out = rewriteEntries(out, 'Gaps', (b) => entryField(b, 'gap_id'), gapOps);
  out = rewriteEntries(out, 'Deferred Follow-Ups', (b) => entryField(b, 'test'), deferOps);
  return touchUpdated(recount(out), now).join(eol);
}

const isUp = (rel) => rel === '..' || rel.startsWith('../') || rel.startsWith('..\\');

// Each evidence file is read once; the manifest hashes and the scan reads the same bytes. Evidence lives in the run
// directory of the state root (for a slot its control root, where uat stand prepare puts evidenceDir and a slot clean
// never reaches): names resolve against it.
function readEvidence(root, files) {
  if (!files.length) return [];
  const realRoot = fs.realpathSync(stateRoot(root));
  let dir = null;
  try {
    dir = fs.realpathSync(path.join(realRoot, ...EVIDENCE_DIR.split('/')));
  } catch {
    // no evidence directory: nothing is inside it
  }
  return files.map((f) => {
    const refuse = () => new Error(`evidence must be an existing file inside ${EVIDENCE_DIR}/: ${typeof f === 'string' && !CONTROL_RE.test(f) ? f : '(invalid name)'}`);
    if (typeof f !== 'string' || !f.trim() || CONTROL_RE.test(f) || !dir) throw refuse();
    let real;
    try {
      real = fs.realpathSync(path.resolve(realRoot, f));
    } catch {
      throw refuse();
    }
    const inDir = path.relative(dir, real);
    if (!inDir || isUp(inDir) || path.isAbsolute(inDir) || !fs.statSync(real).isFile()) throw refuse();
    const buf = fs.readFileSync(real);
    return { file: path.relative(realRoot, real).split(path.sep).join('/'), sha256: createHash('sha256').update(buf).digest('hex'), bytes: buf.length, buf };
  });
}

export function evidenceManifest(root, files) {
  return readEvidence(root, files).map(({ buf, ...m }) => m);
}

// a known value as written raw, URL-encoded, JSON-escaped and base64-encoded
function knownForms(known) {
  const forms = new Set();
  for (const v of known.map(String)) {
    if (v.length < 6) throw new Error('a known credential is shorter than 6 characters; the scan cannot match it safely');
    forms.add(v);
    forms.add(encodeURIComponent(v));
    forms.add(JSON.stringify(v).slice(1, -1));
    forms.add(Buffer.from(v, 'utf8').toString('base64').replace(/=+$/, ''));
  }
  return [...forms];
}

export function scanSecrets(text, { known = [] } = {}) {
  const values = knownForms(known);
  const findings = [];
  // readWide (v0.13.2): evidence that Windows PowerShell wrote with > is UTF-16
  String(text ?? '').split(/\r?\n/).map(readWide).forEach((line, i) => {
    for (const [rule, re] of SECRET_RULES) if (re.test(line)) findings.push({ rule, line: i + 1 });
    if (values.some((v) => line.includes(v))) findings.push({ rule: 'one-time credential', line: i + 1 });
  });
  return findings;
}

// binary evidence is hashed, never scanned; everything else is read as text
const BINARY_EVIDENCE = /\.(png|jpe?g|gif|webp|webm|mp4|zip)$/i;

const scanRead = (items, opts) => items.filter((e) => !BINARY_EVIDENCE.test(e.file))
  .flatMap((e) => scanSecrets(e.buf.toString('utf8'), opts).map((x) => ({ file: e.file, ...x })));

export function scanEvidence(root, files, opts = {}) {
  return scanRead(readEvidence(root, files), opts);
}

export function writeTextAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  try {
    writeFileDurable(tmp, text);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

export function recordUat({ root, phaseDir, phase, results, head, known = [], autonomy = 'standard', now = new Date(), reports = ownerReports(root, phase) }) {
  const name = phaseArtifacts(phaseDir).uat;
  if (!name) throw new Error(`no UAT file in ${phaseDir}`);
  const file = path.join(phaseDir, name);
  const rel = path.relative(root, file).split(path.sep).join('/');
  const before = fs.readFileSync(file, 'utf8');
  // nothing to record (a uat step run again after every row was closed): no write, so no new updated: line
  if (!results.length) return { file: rel, counts: countsOf(before) };
  const read = results.map((r) => readEvidence(root, Array.isArray(r.evidence) ? r.evidence : []));
  const withManifest = results.map((r, i) => ({ ...r, evidence: read[i].map(({ buf, ...m }) => m) }));
  const text = applyUatResults(before, withManifest, { head, phase, now, autonomy, reports });
  // findings that were already in the file are the owner's business, not this record's
  const oldLines = before.split(/\r?\n/);
  const preexisting = new Set(scanSecrets(before, { known }).map((f) => oldLines[f.line - 1]));
  const newLines = text.split(/\r?\n/);
  const findings = [
    ...scanRead(read.flat(), { known }).map((f) => `${f.file}:${f.line} ${f.rule}`),
    // the new text is not on disk, so its line numbers are labelled as such
    ...scanSecrets(text, { known }).filter((f) => !preexisting.has(newLines[f.line - 1])).map((f) => `${rel} new record line ${f.line} ${f.rule}`),
  ];
  if (findings.length) throw new Error(`secret-scan refused the record: ${findings.join(', ')}`);
  writeTextAtomic(file, text);
  return { file: rel, counts: countsOf(text) };
}

// Only the unambiguous form defers a row by itself; a miss is cheap (the owner confirms the row with one
// `turbo-run uat defer N <numbers>`), a false hit would close an untested row. All of these must hold:
// - one clause (split on ; . ! ? — ,) holds a DATED ruling ("owner ruling 2026-01-08", "решение владельца (от)
//   2026-01-08", "по решению владельца 2026-01-08", the date right after the marker) and a deferral to a numbered
//   phase ("defer… to Phase 9", "DEFERRED → Phase 9" / "-> Phase 9", "Отложить … на фазу 9 / на Phase 9");
// - no question mark anywhere;
// - no stop word from that clause to the end, nor in a clause before it, except a clause before it that is only the
//   plain precondition "no <noun> …" / "нет <noun> …" ("no test account; owner ruling 2026-01-08: defer to Phase 9").
// A Russian word uses (?<![а-яё]) / (?![а-яё]) for its edges (\b is ASCII-only without the u flag).
const DATED_RULING = /\bowner(?:'s)?\s+ruling\s+\d{4}-\d{2}-\d{2}\b|(?<![а-яё])(?:по\s+решению|решение)\s+владельца\s+(?:от\s+)?\d{4}-\d{2}-\d{2}/i;
const PHASE_DEFERRAL = /\bdefer\w*\s+(?:\S+\s+){0,4}?to\s+phase\s*\d+|\bdeferred\s*(?:→|->)\s*phase\s*\d+|(?<![а-яё])отложить\s+(?:\S+\s+){0,3}?на\s+(?:phase|фазу)\s*\d+/i;
const STOP = /\b(?:pending|awaiting|required|needs?|wait\w*|ask|expected|tbd|until|never|now|not|no|without|revoked|overturned|superseded|against|rather|instead|unless|if|only|draft|maybe|reject\w*|rescind\w*|cancel\w*|withdraw\w*|revers\w*|retract\w*|replac\w*|propos\w*|would|decision)\b|n't\b|\btest in this phase\b|(?<![а-яё])(?:ждём|ждем|нужно|требуется|пока|нельзя|нет|без|не|сейчас|отмен[а-яё]*|если|проверить|отозван[а-яё]*|предлага[а-яё]*|пересмотр[а-яё]*|отклон[а-яё]*)(?![а-яё])|(?<![а-яё])под\s+вопросом(?![а-яё])/i;
// the precondition names what is missing, never a way, a deferral, a ruling or a decision
const PRECONDITION = /^\s*(?:no|нет)\s+(?!(?:way|deferral|ruling|decision)\b|(?:решени|отсрочк|способ))(?=\S)/i;
const CLAUSES = /[;.!?—,]+/;

export function ownerRuling(reason) {
  const s = String(reason ?? '');
  if (s.includes('?')) return false;
  const clauses = s.split(CLAUSES);
  // exactly one dated ruling: a second one may replace or reverse the first
  if ((s.match(new RegExp(DATED_RULING.source, 'gi')) || []).length !== 1) return false;
  const at = clauses.findIndex((c) => DATED_RULING.test(c) && PHASE_DEFERRAL.test(c));
  if (at < 0 || STOP.test(clauses.slice(at).join(' '))) return false;
  return clauses.slice(0, at).every((c) => !STOP.test(c) || (PRECONDITION.test(c) && !STOP.test(c.replace(PRECONDITION, ''))));
}

const DEFERRABLE = ['skipped', 'blocked'];
// a deferral drops what made the row wait: its result, its reason (kept inside the new one) and who blocked it
const DEFER_KEYS = new Set(['result', 'reason', 'blocked_by']);
const isDeferred = (t) => t.result === 'skipped' && DEFERRED_REASON_RE.test(String(t.fields.reason ?? '').trim());

// A reason as one line, without the quotes of a YAML scalar.
function unquote(v) {
  const s = one(v);
  const dq = /^"(.*)"$/.exec(s);
  if (dq) return dq[1].replace(/\\(["\\])/g, '$1');
  const sq = /^'(.*)'$/.exec(s);
  return sq ? sq[1].replace(/''/g, "'") : s;
}
const reasonOf = (lines, t) => unquote(fieldText(lines, t, 'reason'));

// The checks by hand a verification report asks for (GSD's gsd-verifier: frontmatter human_verification, a list of
// { test, expected, why_human }). v0.13.2: every entry of the list is one, whatever its form (a value over several lines,
// another first key, plain text, a list that starts at the first column): an entry nobody could read was a check nobody
// made. #65: GSD lists a behaviour that is there and that no test exercises under behavior_unverified_items ({ truth, test,
// expected, why_human }) whatever the status, and under human_verification as well only once the report reads human_needed:
// beside gaps those entries are checks by hand too, each once. A human_needed report is taken at its own list, which
// may word them otherwise; it is read for them only when that list is empty. -> [{ test, expected }]
export function humanChecks(report) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(report ?? ''))?.[1] ?? '';
  const asked = checksUnder(fm, 'human_verification');
  if (asked.length && /^status:\s*["']?human_needed\b/m.test(fm)) return asked;
  const have = new Set(asked.map((c) => checkKey(c.test)));
  return [...asked, ...checksUnder(fm, 'behavior_unverified_items').filter((c) => !have.has(checkKey(c.test)) && have.add(checkKey(c.test)))];
}
// The entries of one list of a report's frontmatter. -> [{ test, expected }]
function checksUnder(fm, list) {
  const plain = (s) => {
    const v = one(s);
    return /^".*"$|^'.*'$/.test(v) ? unquote(v) : v.replace(/^["']|["']$/g, '');
  };
  const entries = [];
  let inside = false;
  let dash = -1;
  let cur = null; // the entry being read: its keys in order, each with its lines
  for (const line of fm.split(/\r?\n/)) {
    if (line.startsWith(`${list}:`)) {
      inside = true;
      continue;
    }
    if (inside && /^[^\s#-]/.test(line)) inside = false;
    if (!inside || !line.trim()) continue;
    const item = /^(\s*)-\s+(.*)$/.exec(line);
    const starts = item && (dash < 0 || item[1].length <= dash);
    if (starts) {
      dash = item[1].length;
      cur = { col: line.length - item[2].length, keys: [] };
      entries.push(cur);
    } else if (!cur) continue;
    const body = starts ? item[2] : line.trim();
    const key = starts || line.length - line.trimStart().length <= cur.col ? /^([A-Za-z_][\w-]*):(?:\s+(.*))?$/.exec(body) : null;
    if (key) cur.keys.push({ name: key[1], lines: /^[|>][-+\d]*$/.test((key[2] ?? '').trim()) ? [] : [key[2] ?? ''] });
    else if (cur.keys.length) cur.keys.at(-1).lines.push(body);
    else cur.keys.push({ name: '', lines: [body] });
  }
  const value = (e, name) => {
    const k = e.keys.find((x) => x.name === name);
    return k ? plain(k.lines.join(' ')) : '';
  };
  return entries.map((e) => ({ test: value(e, 'test') || plain(e.keys.find((k) => plain(k.lines.join(' ')))?.lines.join(' ') ?? ''), expected: value(e, 'expected') })).filter((x) => x.test);
}

// The checks of a report the UAT file has no row for: a row is the check it is named after (case, punctuation and
// spacing aside, as GSD's execute-phase compares them).
const checkKey = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
export function checksWithoutRow(text, checks) {
  const have = new Set(parseUat(text).tests.map((t) => checkKey(t.name)));
  return checks.filter((c) => !have.has(checkKey(c.test)) && have.add(checkKey(c.test)));
}

// v0.13.2 (GSD's execute-phase, «Merge or skip», #5845, which the build path runs without: a later verification asked for
// a check by hand the first one had not, the UAT file kept its old rows, all closed, and the report was set to passed
// with a check nobody made): those checks as new `[pending]` rows; every recorded row stays as it is. -> { text, added }
export function addCheckRows(text, checks, { now = new Date() } = {}) {
  const eol = String(text).includes('\r\n') ? '\r\n' : '\n';
  const { lines, tests } = parseUat(text);
  const fresh = checksWithoutRow(text, checks);
  if (!fresh.length) return { text: String(text), added: [] };
  const first = tests.reduce((m, t) => Math.max(m, t.number), 0) + 1;
  const rows = fresh.flatMap((c, i) => [`### ${first + i}. ${one(c.test)}`, `expected: ${one(c.expected)}`, 'result: [pending]', '']);
  return { text: touchUpdated(recount(insertSectionEnd(lines, 'Tests', rows.slice(0, -1))), now).join(eol), added: fresh.map((_, i) => first + i) };
}

// GSD's deferral template (verify-work process_response) on skipped or blocked rows: `result: skipped`, `reason:
// "Deferred follow-up: <the reason, unchanged>"` and one `## Deferred Follow-Ups` entry per row, so GSD's UAT predicate
// passes them. `rulings`: the rows whose reason carries an owner ruling (ownerRuling); `tests`: the rows the owner
// names, skipped or blocked ones only. An entry turbo did not write for the same test is kept, and none is added.
// reason (v0.8.1): the owner's reason for rows they name; with it a pending row can be deferred too (a row that waits
// for the merged phase or a live step: the sign-off card's Defer), and the reason written is that one.
// issues (v0.13.2): an issue row too, the owner's Go on at the card of failed checks (lib/build.mjs acceptIssues), never a
// command's: what was reported stays on the row, and its Gaps entry stays open.
export function deferRows(text, { rulings = false, tests: numbers = [], now = new Date(), reason: given = '', issues = false } = {}) {
  const eol = String(text).includes('\r\n') ? '\r\n' : '\n';
  const { lines, tests } = parseUat(text);
  const byNum = new Map(tests.map((t) => [t.number, t]));
  const why = one(given);
  const picked = rulings
    ? tests.filter((t) => DEFERRABLE.includes(t.result) && !isDeferred(t) && ownerRuling(reasonOf(lines, t)))
    : numbers.map((n) => {
      const t = byNum.get(Number(n));
      if (!t) throw new Error(`no test ${n} in the UAT file`);
      if (!DEFERRABLE.includes(t.result) && !(why && (t.result === 'pending' || (issues && t.result === 'issue')))) throw new Error(`test ${n}: only a skipped or blocked row can be deferred (it is ${t.result})${t.result === 'pending' ? '; a pending row needs --reason <why it waits>' : ''}`);
      return t;
    });
  const already = [...new Set(picked.filter(isDeferred).map((t) => t.number))].sort((a, b) => a - b);
  const todo = [...new Map(picked.filter((t) => !isDeferred(t)).map((t) => [t.number, t])).values()].sort((a, b) => a.number - b.number);
  if (!todo.length) return { text: String(text), deferred: [], already };
  const foreign = new Set(listEntries(lines, 'Deferred Follow-Ups').filter((e) => !e.body.some((l) => l.trim() === OWN)).map((e) => entryField(e.body, 'test')));
  const replaced = new Map();
  const ops = new Map();
  const day = now.toISOString().slice(0, 10);
  for (const t of todo) {
    // a reason already worded as a deferral (on a blocked row) keeps a single prefix
    const reason = (!rulings && why) || reasonOf(lines, t).replace(/^deferred follow-up:\s*/i, '') || 'confirmed by the owner';
    replaced.set(t.start, { end: t.end, body: [lines[t.start], ...keptLines(lines.slice(t.start + 1, t.end), DEFER_KEYS), 'result: skipped', `reason: ${quote(DEFERRED_PREFIX + reason)}`, ''] });
    if (!foreign.has(String(t.number))) ops.set(String(t.number), { write: [`- test: ${t.number}`, `  idea: ${quote(`${one(t.name)} — ${reason}`)}`, `  deferred_at: ${day}`, `  ${OWN}`] });
  }
  let out = [];
  for (let i = 0; i < lines.length; i++) {
    const rep = replaced.get(i);
    if (rep) {
      out.push(...rep.body);
      i = rep.end - 1;
    } else {
      out.push(lines[i]);
    }
  }
  out = rewriteEntries(out, 'Deferred Follow-Ups', (b) => entryField(b, 'test'), ops);
  return { text: touchUpdated(recount(out), now).join(eol), deferred: todo.map((t) => t.number), already };
}

// B5 (A/B on a real phase): uatPlan re-tests only pending rows, so an issue row stayed an issue after the gap round
// that fixed it, and every later UAT step found it again. After a gap round's slices are written, its issue rows go
// back to pending, the issue kept in one `retest:` line (a record field, replaced by the next record). why (#5): what the
// line names in place of the gap round (issue rows whose gap plans ran before the build). #30: the row keeps the class
// turbo-uat recorded on it, so the re-test never offers less: an issue on a D row is no way to a pass without the owner,
// for every D row but the owner's fix-or-accept decision about the phase's review findings (#31, uat-classify
// rowClass). Its one owner choice was fix or accept; whoever made it an issue (the owner's or the assistant's Fix,
// turbo-uat's own issue, one from before the build), choosing fix signs nothing, and once the re-test proves the fix
// nothing is left to accept, so that re-test is a class A check.
// only: those rows alone (retestUat). accepted (v0.13.2): the issues the owner's Go on took on record as open follow-ups
// (acceptedReason) too: a gap round after it changes the code their old result was about.
export const acceptedReason = (card) => `accepted as it is by the owner's Go on at ${card}: the check failed and nothing was fixed since; it stays open`;
const ACCEPTED_ISSUE = /^["']?deferred follow-up: accepted as it is by the owner's Go on at ask-\d+: the check failed\b/i;
export function retestRows(text, { round, why = `gap round ${round}`, only = null, accepted = false, now = new Date() } = {}) {
  const eol = String(text).includes('\r\n') ? '\r\n' : '\n';
  const { lines, tests } = parseUat(text);
  const issue = (t) => t.result === 'issue' || (accepted && t.result === 'skipped' && ACCEPTED_ISSUE.test(String(t.fields.reason ?? '').trim()));
  const todo = tests.filter((t) => issue(t) && (!only || only.includes(t.number)));
  if (!todo.length) return { text: String(text), retest: [] };
  const replaced = new Map();
  for (const t of todo) {
    const was = one(unquote(fieldText(lines, t, 'reported'))) || 'an issue';
    const cls = recordedClass(t);
    replaced.set(t.start, { end: t.end, body: [lines[t.start], ...keptLines(lines.slice(t.start + 1, t.end)), 'result: [pending]', `retest: ${quote(`${why}: was an issue: ${was}`)}`, ...(cls ? [OWN, `class: ${cls}`] : []), ''] });
  }
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const rep = replaced.get(i);
    if (rep) {
      out.push(...rep.body);
      i = rep.end - 1;
    } else {
      out.push(lines[i]);
    }
  }
  return { text: touchUpdated(recount(out), now).join(eol), retest: todo.map((t) => t.number) };
}

// v0.13.2 (the lane session's uat step repeated its points after a gap round, but uat plan lists pending rows only, so
// turbo-uat had nothing to check; GSD then closed the row as a resolved gap because its gap plan had a SUMMARY, and a fix
// that did not work passed as UAT): turbo-run uat retest N does for that session what retestRows does in the build. An
// issue row is due when a gap plan has a SUMMARY now that was not there when the row was checked (its head); a row
// checked after it stays an issue, so the command is safe at every start of the step. git: gitRunner's contract.
// -> { file, retest: [numbers] }; written only when a row is due.
export function retestUat({ root, phaseDir, git, now = new Date() }) {
  const art = phaseArtifacts(phaseDir);
  if (!art.uat) throw new Error(`no UAT file in ${phaseDir}`);
  const file = path.join(phaseDir, art.uat);
  const rel = path.relative(root, file).split(path.sep).join('/');
  const text = fs.readFileSync(file, 'utf8');
  const gapPlans = art.plans.filter((p) => p.hasSummary && /^gap_closure:\s*true\s*$/m.test(fs.readFileSync(path.join(phaseDir, `${p.id}-PLAN.md`), 'utf8')));
  const thereAt = (head, id) => {
    try {
      return String(git(['ls-tree', '--name-only', head, '--', `${path.posix.dirname(rel)}/${id}-SUMMARY.md`])).trim() !== '';
    } catch {
      return false; // the head is gone, so nothing shows that the check saw the fix: tested again
    }
  };
  const due = parseUat(text).tests.filter((t) => t.result === 'issue').filter((t) => {
    const head = String(t.fields.head ?? '').trim();
    return gapPlans.some((p) => !HEX_HEAD.test(head) || !thereAt(head, p.id));
  }).map((t) => t.number);
  if (!due.length) return { file: rel, retest: [] };
  const r = retestRows(text, { why: 'gap plans executed since the check', only: due, now });
  writeTextAtomic(file, r.text);
  return { file: rel, retest: r.retest };
}

// The controller's attestation (turbo-run uat attest, lib/uat-attest.mjs): a row whose work is an edit of a shared
// planning file passed by a check turbo ran against main's copy of it. `result: pass`, `source: controller` (never the
// owner's, never turbo-uat's to record over), the row's class, the commands as checks, the lane's head, the main commit,
// when, and the evidence file with its sha256. turbo's own Gaps entry of the row is resolved by the controller and its
// Deferred Follow-Ups entry goes, as for an ordinary pass. row: { test, cls, head, main, checks, evidence: { file,
// sha256 }, at (ISO) }.
export function attestRows(text, { phase, test, cls, head, main, checks, evidence, at, now = new Date() }) {
  const eol = String(text).includes('\r\n') ? '\r\n' : '\n';
  const { lines, tests } = parseUat(text);
  const t = tests.find((x) => x.number === Number(test));
  if (!t) throw new Error(`no test ${test} in the UAT file`);
  const body = [lines[t.start], ...keptLines(lines.slice(t.start + 1, t.end)), 'result: pass', 'source: controller', `class: ${cls}`,
    `checks: ${checks.map(one).join('; ')}`, 'harness: static', `head: ${head}`, `main: ${main}`, `attested: ${at} by the controller (turbo-run uat attest)`,
    'evidence:', evidenceLine(evidence), ''];
  let out = [...lines.slice(0, t.start), ...body, ...lines.slice(t.end)];
  out = rewriteEntries(out, 'Gaps', (b) => entryField(b, 'gap_id'), new Map([[`G-${phase}-${t.number}`, { resolve: (b) => resolvedGap(b, head, 'controller') }]]));
  out = rewriteEntries(out, 'Deferred Follow-Ups', (b) => entryField(b, 'test'), new Map([[String(t.number), { resolve: () => [] }]]));
  return touchUpdated(recount(out), now).join(eol);
}

// deferRows on the phase's UAT file; written only when a row changed.
export function deferUat({ root, phaseDir, rulings = false, tests = [], now = new Date(), reason = '', issues = false }) {
  const name = phaseArtifacts(phaseDir).uat;
  if (!name) throw new Error(`no UAT file in ${phaseDir}`);
  const file = path.join(phaseDir, name);
  const r = deferRows(fs.readFileSync(file, 'utf8'), { rulings, tests, now, reason, issues });
  if (r.deferred.length) writeTextAtomic(file, r.text);
  return { file: path.relative(root, file).split(path.sep).join('/'), deferred: r.deferred, already: r.already };
}

const OWNER_TEXT = {
  en: {
    title: 'Phase {phase}: turbo-uat results',
    passed: 'Passed',
    failed: 'Failed (the lane closes these through GSD gap closure)',
    checklist: 'Your checklist (live checks; they do not block the phase):',
    signoff: 'Needs your signature or decision (the phase waits):',
    how: 'Accept them on the question card of the phase (it then goes on by itself), or close them with /gsd-verify-work {phase} and then run /turbo-autonomous resume {phase}.',
    none: 'Nothing is left for you.',
    reason: '{n} item(s) need your sign-off; see {file}',
    confirm: 'These items were not tested: they were skipped or blocked. If they stay for later, confirm it; or test them with /gsd-verify-work {phase}:',
    confirmHow: 'To confirm: turbo-run uat defer {phase} {csv}, save the UAT file in git (commit), then /turbo-autonomous resume {phase}.',
    confirmReason: 'items {list} were not tested; if they stay for later, confirm: turbo-run uat defer {phase} {csv}; or test them with /gsd-verify-work {phase}',
  },
  ru: {
    title: 'Фаза {phase}: итоги turbo-uat',
    passed: 'Прошло',
    failed: 'Упало (полоса закроет это через gap closure GSD)',
    checklist: 'Твой чек-лист (живые проверки, фазу не блокируют):',
    signoff: 'Нужна твоя подпись или решение (фаза ждёт):',
    how: 'Прими их на карточке вопроса фазы (она продолжит сама) или закрой через /gsd-verify-work {phase} и затем запусти /turbo-autonomous resume {phase}.',
    none: 'Для тебя ничего не осталось.',
    reason: 'Пунктов на подпись: {n}; подробности в {file}',
    confirm: 'Эти пункты не проверялись: они пропущены или заблокированы. Если они остаются на потом — подтверди это; или проверь их через /gsd-verify-work {phase}:',
    confirmHow: 'Подтвердить: turbo-run uat defer {phase} {csv}, сохрани файл UAT в git (commit), затем /turbo-autonomous resume {phase}.',
    confirmReason: 'пункты {list} не проверялись; если они остаются на потом — подтверди: turbo-run uat defer {phase} {csv}; или проверь их через /gsd-verify-work {phase}',
  },
};

// v0.13.0 (lib/lead.mjs): where Claude leads the project, the user answers on the card or in the project's chat and Claude
// records it; the commands are its own (the turbo-controller skill).
const LEAD_OWNER_TEXT = {
  en: overlay(OWNER_TEXT.en, {
    how: "Accept them on the question card of the phase, or go through them with Claude in the project's chat; the phase then goes on by itself.",
    confirm: 'These items were not tested: they were skipped or blocked. If they stay for later, confirm it; or test them together with Claude:',
    confirmHow: "Say which in the project's chat with Claude: it records it, and the phase goes on.",
    confirmReason: "items {list} were not tested; say in the project's chat with Claude whether they stay for later or are tested now",
  }),
  ru: overlay(OWNER_TEXT.ru, {
    how: 'Прими их на карточке вопроса фазы или пройди их вместе с Claude в чате проекта; дальше фаза продолжит сама.',
    confirm: 'Эти пункты не проверялись: они пропущены или заблокированы. Если они остаются на потом, подтверди это; или проверь их вместе с Claude:',
    confirmHow: 'Скажи об этом в чате проекта с Claude: он запишет, и фаза продолжит.',
    confirmReason: 'пункты {list} не проверялись; скажи в чате проекта с Claude, остаются они на потом или их проверить сейчас',
  }),
};

export function ownerRequest({ phase, tests, lang = 'en', lead = false, file = '' }) {
  const t = (lead ? LEAD_OWNER_TEXT : OWNER_TEXT)[Object.hasOwn(OWNER_TEXT, lang) ? lang : 'en'];
  const fill = (s, v) => s.replace(/\{(\w+)\}/g, (_, k) => String(v[k] ?? ''));
  const mine = tests.filter((x) => x.fields.source === 'turbo-uat');
  const passed = mine.filter((x) => x.result === 'pass');
  const failed = mine.filter((x) => x.result === 'issue');
  const checklist = mine.filter((x) => isDeferred(x) && x.fields.class === 'C');
  // GSD's UAT predicate closes a row only with pass or a deferred skip (G12), so the phase waits on every other row
  // that is not an issue (issues go through gap closure), whoever wrote it: turbo's D items, a live half the
  // recorder appended as pending, and rows turbo never recorded (the stand failed, the agent stopped or skipped one)
  const waiting = tests.filter((x) => !['pass', 'passed', 'issue'].includes(x.result) && !isDeferred(x));
  // a skipped or blocked row was already looked at: the owner confirms its deferral, and never tests it again
  const confirm = waiting.filter((x) => DEFERRABLE.includes(x.result));
  const signoff = waiting.filter((x) => !confirm.includes(x));
  const nums = confirm.map((x) => x.number);
  const cv = { phase, list: nums.join(', '), csv: nums.join(',') };
  const line = (x) => `${x.number}. ${x.name}${x.expected ? ` — ${x.expected}` : ''}`;
  // the whole reason, a block scalar's text included
  const confirmLine = (x) => {
    const why = unquote(x.reason ?? x.fields.reason ?? '');
    return `${x.number}. ${x.name}${why ? ` — ${why}` : ''}`;
  };
  const out = [`# ${fill(t.title, { phase })}`, '', `${t.passed}: ${passed.length}`, ...passed.map((x) => `- ${line(x)}`), ''];
  if (failed.length) out.push(`${t.failed}: ${failed.length}`, ...failed.map((x) => `- ${line(x)}`), '');
  if (checklist.length) out.push(t.checklist, ...checklist.map((x) => `- [ ] ${line(x)}`), '');
  if (signoff.length) out.push(t.signoff, ...signoff.map((x) => `- ${line(x)}`), '', fill(t.how, { phase }), '');
  if (confirm.length) out.push(fill(t.confirm, cv), ...confirm.map((x) => `- ${confirmLine(x)}`), '', fill(t.confirmHow, cv), '');
  if (!checklist.length && !waiting.length) out.push(t.none, '');
  const reason = [signoff.length ? fill(t.reason, { n: signoff.length, file }) : '', confirm.length ? fill(t.confirmReason, cv) : ''].filter(Boolean).join('; ');
  return {
    text: out.join('\n'),
    needsOwner: waiting.length > 0,
    reason,
    // signoff counts every row the phase waits on; confirm names the skipped or blocked ones among them
    counts: { passed: passed.length, failed: failed.length, checklist: checklist.length, signoff: waiting.length },
    confirm: nums,
    // F1: the rows a sign-off card asks the owner to accept (turbo-run ask N --sign); never a skipped or blocked one
    sign: signoff.map((x) => x.number),
  };
}

// F1: the owner's Accept on a sign-off card (turbo-run ask N --sign, then turbo-run uat sign N --answer <id>) signs the
// card's rows: GSD's `result: pass`, `source: owner` (so turbo-uat never records over it) and the answer that signed it.
// A row closed meanwhile (pass, an issue, a deferred skip) is left alone; a skipped or blocked row is the owner's to
// confirm (turbo-run uat defer) or test, never to sign here. answer: { id, by, at } of the owner's live answer. seen
// (review 1), when given: each row's text as the card showed it (itemText); a row that reads otherwise now (the file
// was rewritten or renumbered since) is never signed. The row keeps its class: what was signed, an owner item or one
// nobody checked.
export function signRows(text, { tests: numbers = [], seen = null, answer, now = new Date() }) {
  const eol = String(text).includes('\r\n') ? '\r\n' : '\n';
  const { lines, tests } = parseUat(text);
  const byNum = new Map(tests.map((t) => [t.number, t]));
  const picked = [...new Set(numbers.map(Number))].sort((a, b) => a - b).map((n) => {
    const t = byNum.get(n);
    if (!t) throw new Error(`no test ${n} in the UAT file`);
    return t;
  });
  const closed = (t) => ['pass', 'passed', 'issue'].includes(t.result) || isDeferred(t);
  for (const t of picked) {
    if (!closed(t) && DEFERRABLE.includes(t.result)) {
      throw new Error(`test ${t.number}: a skipped or blocked row is not signed: the owner confirms it with turbo-run uat defer or tests it with verify-work`);
    }
  }
  const already = picked.filter(closed).map((t) => t.number);
  const todo = picked.filter((t) => !closed(t));
  if (!todo.length) return { text: String(text), signed: [], already };
  if (seen) {
    for (const t of todo) {
      if (seen[t.number] !== itemText(t)) throw new Error(`test ${t.number} changed since the owner was asked: nothing signed; ask again`);
    }
  }
  const signed = `signed: ${one(`owner answer ${answer.id} (${answer.by}, ${answer.at})`)}`;
  const cls = (t) => (CLASSES.includes(String(t.fields.class ?? '').trim()) ? [`class: ${String(t.fields.class).trim()}`] : []);
  const replaced = new Map(todo.map((t) => [t.start, { end: t.end, body: [lines[t.start], ...keptLines(lines.slice(t.start + 1, t.end)), 'result: pass', 'source: owner', ...cls(t), signed, ''] }]));
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const rep = replaced.get(i);
    if (rep) {
      out.push(...rep.body);
      i = rep.end - 1;
    } else {
      out.push(lines[i]);
    }
  }
  return { text: touchUpdated(recount(out), now).join(eol), signed: todo.map((t) => t.number), already };
}

// signRows on the phase's UAT file; written only when a row changed.
export function signUat({ root, phaseDir, tests, seen = null, answer, now = new Date() }) {
  const name = phaseArtifacts(phaseDir).uat;
  if (!name) throw new Error(`no UAT file in ${phaseDir}`);
  const file = path.join(phaseDir, name);
  const r = signRows(fs.readFileSync(file, 'utf8'), { tests, seen, answer, now });
  if (r.signed.length) writeTextAtomic(file, r.text);
  return { file: path.relative(root, file).split(path.sep).join('/'), signed: r.signed, already: r.already };
}

// #30: Fix on a sign-off card (turbo-run uat fix N --answer <id>): the card's rows become issues, recorded as turbo-uat
// records one (recordUat: result: issue and turbo's open Gaps entry), so the phase goes into a gap round as for an issue
// on an A or B row. Nothing is signed. Each row is recorded at its floor (the class turbo-uat recorded raised to its
// text's; C when neither classes it, as finalClass does). A row closed meanwhile is left alone (already); seen as for
// signRows. answer: { id, by, at } of the answer that chose Fix.
export function fixUat({ root, phaseDir, phase, tests: numbers = [], seen = null, answer, head, autonomy = 'standard', now = new Date() }) {
  const name = phaseArtifacts(phaseDir).uat;
  if (!name) throw new Error(`no UAT file in ${phaseDir}`);
  const { tests } = parseUat(fs.readFileSync(path.join(phaseDir, name), 'utf8'));
  const picked = [...new Set(numbers.map(Number))].sort((a, b) => a - b).map((n) => {
    const t = tests.find((x) => x.number === n);
    if (!t) throw new Error(`no test ${n} in the UAT file`);
    return t;
  });
  const closed = (t) => ['pass', 'passed', 'issue'].includes(t.result) || isDeferred(t);
  const todo = picked.filter((t) => !closed(t));
  for (const t of seen ? todo : []) {
    if (seen[t.number] !== itemText(t)) throw new Error(`test ${t.number} changed since the card was asked: nothing recorded; ask again`);
  }
  const who = OWNER_CHANNELS.has(answer.by) ? 'the owner' : answer.by === 'agent' ? "the owner's assistant" : answer.by;
  const reported = `${who} chose Fix at the sign-off card ${answer.id} (${answer.by}, ${answer.at}): fix what this item names rather than accept it as it is`;
  const results = todo.map((t) => ({ test: t.number, result: 'issue', class: finalClass(rowClass(rowOf(t), { autonomy }).class, null), reported, severity: 'major' }));
  const r = recordUat({ root, phaseDir, phase, results, head, autonomy, now });
  return { file: r.file, fixed: todo.map((t) => t.number), already: picked.filter(closed).map((t) => t.number) };
}

export function ownerRequestFiles(root) {
  let names = [];
  try {
    names = fs.readdirSync(runDir(root));
  } catch {
    return [];
  }
  // relative to the checkout; for a slot the absolute path in its control root (the slot has no such file)
  const inSlot = stateRoot(root) !== root;
  return names.filter((n) => /^p.+-owner\.md$/.test(n)).sort().map((n) => (inSlot ? path.join(runDir(root), n) : `.planning/turbo/run/${n}`));
}

// GSD's uat.complete-session compares the working UAT file with its blob at HEAD byte for byte, `updated:` aside. In a
// checkout with core.autocrlf=true the working copy has CRLF and the blob LF, so every call counts as a change: it
// writes a new `updated:`, commits, and makes VERIFICATION.md stale again (the lane's call, then verify-work's own).
// settle gives a CRLF working copy of an LF blob LF line endings; clean says it then equals the blob. It never touches
// git's index: `git diff` shows nothing, though `git status` may list the file until git next refreshes its index
// (with core.autocrlf=true it expects CRLF in the working copy). A file not committed yet, an LF working copy
// or a blob committed with CRLF is left alone. git: gitRunner's contract (args, encoding) => output, throws on failure.
export function settleUat({ root, file, git }) {
  const rel = path.relative(root, file).split(path.sep).join('/');
  let blob;
  try {
    blob = git(['show', `HEAD:./${rel}`], 'buffer');
  } catch {
    return { file: rel, settled: false, clean: false };
  }
  const work = fs.readFileSync(file);
  if (blob.includes('\r\n') || !work.includes('\r\n')) return { file: rel, settled: false, clean: false };
  // latin1 maps every byte to itself: only the CR of each CRLF goes
  const lf = Buffer.from(work.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
  fs.writeFileSync(file, lf);
  const clean = lf.equals(blob);
  return { file: rel, settled: true, clean };
}
