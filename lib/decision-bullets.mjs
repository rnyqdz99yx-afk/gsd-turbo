// #36: GSD's discuss step, run headless by the build path, wrote the CONTEXT.md decisions as `- **D-05-01 Title.** body`
// and `- **D-05-01** body`. GSD's parseDecisions reads only `- **D-01:** text`, `- **D-01 — title** body` and
// `- **D-01: Title.** body`, so its decision-coverage gate answered could-not-parse and the build halted for the owner.
// The repair is mechanical: the colon GSD's own template shows, inserted after the id (and its [tags]), nothing else.
//
// What GSD reads, and where, is GSD 1.24.0's (bin/lib/decisions.cjs, markdown-sectionizer.cjs), copied and never
// widened: the id grammar (DECISION_ID_SOURCE), the three bullet grammars, the parse-miss guard, the fenced-code strip,
// the <decisions> blocks (else the section under a decisions heading), the join of a wrapped bold lead-in and the
// parse loop's fold of a nested bullet. test/slice-gsd-compat.test.mjs runs the repaired text through the installed GSD.

const DECISION_ID_SOURCE = 'D[0-9]*-[A-Za-z0-9][A-Za-z0-9_-]*';
const ID_ATTEMPT_SOURCE = 'D(?:[0-9][A-Za-z0-9]*)?-';
// colon, em-dash and titled-colon forms, in the order GSD tries them; group 1 the id, group 2 the tags
const GRAMMARS = [
  new RegExp(`^\\s*-\\s+\\*\\*(?=(${DECISION_ID_SOURCE}))\\1(?:\\s*\\[([^\\]]+)\\])?(?:\\u0060[^\\u0060]*\\u0060|[^:*\\u0060])*:\\*\\*\\s*(.*)$`),
  new RegExp(`^\\s*-\\s+\\*\\*(?=(${DECISION_ID_SOURCE}))\\1(?:\\s*\\[([^\\]]+)\\])?(?:\\u0060[^\\u0060]*\\u0060|[^*—–\\u0060])*[—–](?:\\u0060[^\\u0060]*\\u0060|[^*\\u0060])*\\*\\*\\s*(.*)$`),
  new RegExp(`^\\s*-\\s+\\*\\*(?=(${DECISION_ID_SOURCE}))\\1(?:\\s*\\[([^\\]]+)\\])?(?:\\u0060[^\\u0060]*\\u0060|:(?=\\s)|[^:*\\u0060])*:(?:\\u0060[^\\u0060]*\\u0060|[^:*\\u0060])*\\*\\*\\s*(.*)$`),
];
// a bold lead-in that attempts an id: GSD's parse-miss guard, and the start of a lead-in that may wrap
const ATTEMPT = new RegExp(`^\\s*-\\s+\\*\\*${ID_ATTEMPT_SOURCE}`);
const BLOCK_CONSTRUCT = /^(?:[-*+]\s|\d+[.)]\s|#{1,6}\s|>\s|\|)/;
const TAG_REGION = /^\s*-\s+\*\*D[0-9]*-[A-Za-z0-9_-]*\s*(?:\[([^\]]*))?$/;
const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const TAGGED_BLOCK = /<decisions>((?:(?!<decisions>)[\s\S])*?)<\/decisions>/g;
const HEADING = /^( {0,3})(#{1,6})([ \t]+.*|[ \t]*)?$/;
// what turbo rewrites: the lead-in up to the id and its tags on the bullet's first line
const LEAD = new RegExp(`^(\\s*-\\s+\\*\\*)(${DECISION_ID_SOURCE})(\\s*\\[([^\\]]+)\\])?`);
// The copied grammar by GSD's names, for the test that holds it against the installed GSD's sources (review of #36:
// a GSD release that changes its parser turns test/slice-gsd-compat.test.mjs red)
export const COPIED_GRAMMAR = Object.freeze({
  DECISION_ID_SOURCE,
  ID_ATTEMPT_SOURCE,
  bulletColonRe: GRAMMARS[0].source,
  bulletEmDashRe: GRAMMARS[1].source,
  bulletTitledColonRe: GRAMMARS[2].source,
  parseMissGuardRe: ATTEMPT.source,
  decisionBulletStartRe: ATTEMPT.source,
  blockConstructRe: BLOCK_CONSTRUCT.source,
  tagRegionRe: TAG_REGION.source,
  FENCE_DELIMITER_RE: FENCE.source,
});

const indentWidth = (line) => /^[ \t]*/.exec(line)[0].length;
const tagList = (raw) => (raw ? raw.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean) : []);
// the decision GSD reads in a logical line -> { id, tags } | null
function readDecision(line) {
  for (const re of GRAMMARS) {
    const m = re.exec(line);
    if (m) return { id: m[1], tags: tagList(m[2]) };
  }
  return null;
}

// Which lines stripFencedCode drops (fence delimiters and fenced content) -> [bool] per line
function fencedLines(lines) {
  const out = [];
  let open = null;
  for (const raw of lines) {
    const m = FENCE.exec(raw.replace(/\r$/, ''));
    if (!m) {
      out.push(open !== null);
      continue;
    }
    const d = { char: m[2][0], len: m[2].length, trailing: m[3] };
    if (open === null) {
      // a backtick fence's info string holds no backtick (CommonMark §4.5): no opener, ordinary content
      if (d.char === '`' && d.trailing.includes('`')) {
        out.push(false);
        continue;
      }
      open = d;
    } else if (d.char === open.char && d.len >= open.len && /^\s*$/.test(d.trailing)) open = null;
    out.push(true);
  }
  return out;
}

// The lines GSD parses as decisions, in its order: [{ text, idx }] (idx: the line's index, null for a part of a line
// that holds a block's tag, which is never rewritten; { text: '' } between two blocks, as GSD joins them).
function decisionLines(lines) {
  const fenced = fencedLines(lines);
  const kept = lines.map((_, i) => i).filter((i) => !fenced[i]);
  const bare = (i) => lines[i].replace(/\r$/, '');
  // the <decisions> blocks of the text without its fences
  const starts = [];
  let at = 0;
  for (const i of kept) {
    starts.push(at);
    at += lines[i].length + 1;
  }
  const stripped = kept.map((i) => lines[i]).join('\n');
  const keptAt = (offset) => {
    let k = 0;
    while (k + 1 < starts.length && starts[k + 1] <= offset) k++;
    return k;
  };
  const blocks = [];
  for (const m of stripped.matchAll(TAGGED_BLOCK)) {
    const k0 = keptAt(m.index + '<decisions>'.length);
    const pieces = m[1].split('\n');
    blocks.push(pieces.map((p, j) => ({ text: p.replace(/\r$/, ''), idx: j > 0 && j < pieces.length - 1 ? kept[k0 + j] : null })));
  }
  if (blocks.length) return blocks.flatMap((b, i) => (i ? [{ text: '', idx: null }, ...b] : b));
  // no block: the section under the first heading that names decisions, to the next heading of its level or above
  const headings = [];
  for (const i of kept) {
    const h = HEADING.exec(bare(i));
    if (!h) continue;
    const text = (h[3] ?? '').replace(/^[ \t]+/, '').replace(/[ \t]+#+[ \t]*$/, '').replace(/^#+[ \t]*$/, '').trim();
    headings.push({ i, level: h[2].length, text });
  }
  const t = headings.findIndex((h) => /decisions?\b/i.test(h.text));
  if (t < 0) return [];
  const end = headings.slice(t + 1).find((h) => h.level <= headings[t].level)?.i ?? lines.length;
  return kept.filter((i) => i > headings[t].i && i < end).map((i) => ({ text: bare(i), idx: i }));
}

// GSD's joinWrappedBoldLeadIns: a decision bullet whose bold lead-in is open at its line's end takes the next lines
// (trimmed, joined by one space) until the line that closes it. -> [{ text, at }] (at: its first entry)
function logicalLines(entries) {
  const out = [];
  for (let i = 0; i < entries.length; i++) {
    const line = entries[i].text;
    const open = line.indexOf('**');
    if (!ATTEMPT.test(line) || open < 0 || line.indexOf('**', open + 2) !== -1) {
      out.push({ text: line, at: i });
      continue;
    }
    const segments = [line];
    let tagTail = null;
    let tagRegion = null;
    const decl = TAG_REGION.exec(line);
    if (decl) {
      if (decl[1] === undefined) tagRegion = line;
      else tagTail = decl[1];
    }
    let scan = i + 1;
    let closed = false;
    while (scan < entries.length) {
      const next = entries[scan].text.trim();
      if (next === '' || BLOCK_CONSTRUCT.test(next)) break;
      if (tagTail !== null) {
        const before = tagTail.trimEnd();
        if (before !== '' && !before.endsWith(',') && !before.endsWith('[') && !(next.startsWith(',') || next.startsWith(']'))) break;
      }
      segments.push(next);
      scan += 1;
      if (tagTail !== null) tagTail = next.indexOf(']') === -1 ? next : null;
      else if (tagRegion !== null) {
        tagRegion = `${tagRegion} ${next}`;
        const opened = TAG_REGION.exec(tagRegion);
        if (opened === null) tagRegion = null;
        else if (opened[1] !== undefined) {
          tagTail = opened[1];
          tagRegion = null;
        }
      }
      if (next.indexOf('**') !== -1) {
        closed = true;
        break;
      }
    }
    out.push({ text: closed ? segments.join(' ') : line, at: i });
    if (closed) i = scan - 1;
  }
  return out;
}

// The bullet's first line with the colon after its id and tags, when the bullet then reads as the same decision;
// else null. Only a title or the closing ** may follow the id: a full stop, a dash or a bracket after it stays. An id
// with no digit is prose (D-Day, D-Bus), never a decision (review of #36). A colon right after the closing ** of a bare
// id (`**D-01**: body`) moves inside it (`**D-01:** body`), never a second one.
function withColon(first, logical) {
  const m = LEAD.exec(first);
  if (!m || !/[0-9]/.test(m[2])) return null;
  const rest = first.slice(m[0].length);
  let line;
  if (rest.startsWith('**:')) line = `${m[0]}:**${rest.slice(3)}`;
  else if (rest.startsWith('**') || /^[ \t]+[^\s[-]/.test(rest)) line = `${m[0]}:${rest}`;
  else return null;
  const read = readDecision(line + logical.slice(first.length));
  return read && read.id === m[2] && JSON.stringify(read.tags) === JSON.stringify(tagList(m[4])) ? line : null;
}

// Whether a deeper decision bullet stands under logical line k while it would be GSD's open decision: GSD folds every
// deeper bullet into an open decision (#3169), so repairing line k would take that decision out of the coverage
// (review of #36). Such a bullet is left to the owner's card. As in GSD's parse loop, the open decision ends only at a
// blank line (a block's end is one), a ### heading, or a bullet as shallow or shallower that is a decision or attempts
// an id; a plain bullet at any depth, prose and continuation lines leave it open.
function holdsDecision(logical, k) {
  const indent = indentWidth(logical[k].text);
  for (let j = k + 1; j < logical.length; j++) {
    const line = logical[j].text;
    const t = line.trim();
    if (t === '' || /^###\s+(.+?)\s*$/.test(t)) return false;
    if (!t.startsWith('-')) continue;
    if (indentWidth(line) > indent) {
      if (ATTEMPT.test(line)) return true;
    } else if (ATTEMPT.test(line)) return false;
  }
  return false;
}

// text (a CONTEXT.md) -> { text, ids }: the decision bullets GSD cannot read, read as GSD reads them (top to bottom,
// with the bullets rewritten so far), get the colon after their id and tags where that makes them read as the same
// decision; every other byte stays, CRLF line ends included. ids: the rewritten bullets' ids, in order.
export function repairDecisionBullets(text) {
  const src = String(text ?? '');
  const lines = src.split('\n');
  const entries = decisionLines(lines);
  const ids = [];
  let current = false;
  let openIndent = null;
  const logical = logicalLines(entries);
  for (let k = 0; k < logical.length; k++) {
    const { text: line, at } = logical[k];
    const trimmed = line.trim();
    if (/^###\s+(.+?)\s*$/.test(trimmed)) {
      current = false;
      openIndent = null;
      continue;
    }
    // a bullet deeper than the open decision's own is its elaboration (GSD folds it in)
    if (current && openIndent !== null && trimmed.startsWith('-') && indentWidth(line) > openIndent) continue;
    if (readDecision(line)) {
      current = true;
      openIndent = indentWidth(line);
      continue;
    }
    if (ATTEMPT.test(line)) {
      const { idx } = entries[at];
      const fixed = idx === null || holdsDecision(logical, k) ? null : withColon(entries[at].text, line);
      current = fixed !== null;
      openIndent = fixed !== null ? indentWidth(line) : null;
      if (fixed !== null) {
        lines[idx] = `${fixed}${lines[idx].endsWith('\r') ? '\r' : ''}`;
        ids.push(LEAD.exec(fixed)[2]);
      }
      continue;
    }
    if (current && trimmed !== '' && !trimmed.startsWith('-') && /^[ \t]/.test(line)) continue;
    if (trimmed === '') {
      current = false;
      openIndent = null;
    }
  }
  return { text: ids.length ? lines.join('\n') : src, ids };
}
