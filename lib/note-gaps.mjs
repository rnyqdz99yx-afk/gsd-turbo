import { verificationGaps } from './gap-rounds.mjs';

// #59 (v0.13.2, seen live: an audit's list of confirmed faults, sent as notes while a phase was reviewed; the reviewer never
// saw them, the fixer may only fix what the review lists, the verifier could say passed; about half were still open after
// the first round): a note that holds gaps (turbo-run note <phase> --gap). Each of its points has to be confirmed closed by
// the phase's verification. The verifier is given them and answers point by point in its report; a point it does not call
// closed becomes a gap of that report, in GSD's own form (lib/build.mjs settlePoints), so it goes the way of every gap: a gap
// round, the next verification, the owner's card once the rounds are used up. There is no second list and no second loop.

// The points of a note's text: the items of its list (- * + 1. 1)), a line under an item with it, else the whole text as
// one; what stands above the list is no point. -> [text], each on one line
const ITEM = /^\s*(?:[-*+]|\d{1,3}[.)])\s+(\S.*)$/;
const TITLE = /^\s*#{1,6}\s/;
export function splitPoints(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const flat = (s) => s.replace(/\s+/g, ' ').trim();
  if (!lines.some((l) => ITEM.test(l))) return flat(lines.join(' ')) ? [flat(lines.join(' '))] : [];
  // items deeper than the first one are parts of the one above them
  const indent = (l) => /^\s*/.exec(l)[0].length;
  const top = indent(lines.find((l) => ITEM.test(l)));
  const out = [];
  let open = false; // a blank line or a title ends what goes on under an item
  for (const line of lines) {
    const item = ITEM.exec(line);
    if (item && indent(line) <= top) {
      out.push(item[1]);
      open = true;
    } else if (!line.trim() || TITLE.test(line)) open = false;
    else if (open || (out.length && indent(line) > top)) out[out.length - 1] += ` ${item ? item[1] : line}`;
  }
  return out.map(flat).filter(Boolean);
}

// The points of a phase's notes (lib/inbox.mjs phaseNotes), each with an id that never changes: N<note>.<place>.
// -> [{ id, text, at }]
export const gapPoints = (notes) => notes.flatMap((n) => (n.points ?? []).map((text, i) => ({ id: `N${n.seq}.${i + 1}`, text, at: n.at })));
// Whether a gap's truth (or an override's) is the one of this point.
export const isPoint = (truth, id) => new RegExp(`^${id.replace('.', '\\.')}(?!\\d)`).test(String(truth ?? '').trim());

// The section a report answers the points in, and what the verifier is told, at the end of its prompt.
export const POINTS_TITLE = '## Points of the notes';
export function pointsText(points) {
  if (!points.length) return '';
  return `## Points to confirm closed
The owner named these faults of the phase. Whatever else you find, check each one in the code as it is now, and answer every one of them in VERIFICATION.md, in a section of its own titled "${POINTS_TITLE.slice(3)}", one line each, exactly in this form:
- N1.1: CLOSED - <evidence: file and line, the test that holds it>
- N1.2: OPEN - <what still holds>
CLOSED only on evidence you looked at; one you cannot check is OPEN; one that an override of the frontmatter accepts is CLOSED. An OPEN point is a gap of the report as well: status gaps_found, and an entry of gaps whose truth is the point's line below, word for word.
${points.map((p) => `- ${p.id}: ${p.text}`).join('\n')}`;
}

// What a report says of the points: the line that starts with the id and goes on with the verdict (with other words between
// them it is no verdict: a point's own text may hold either word); OPEN where both stand. -> Map id -> 'closed' | 'open'
const VERDICT = /^[^\p{L}\p{N}\n]*(N\d+\.\d+)[^\p{L}\p{N}\n]*(CLOSED|OPEN)\b/gmu;
export function pointVerdicts(report) {
  const out = new Map();
  for (const [, id, word] of String(report ?? '').matchAll(VERDICT)) if (out.get(id) !== 'open') out.set(id, word.toLowerCase());
  for (const g of verificationGaps(report)?.gaps ?? []) {
    const id = /^(N\d+\.\d+)(?!\d)/.exec(g.truth)?.[1];
    if (id) out.set(id, 'open');
  }
  return out;
}

// The report with these points among its gaps and the status gaps_found, its line ends kept; an entry that is there already
// stays as it is. -> the text | null (no frontmatter, no status, or gaps in a form no entry can be added to)
export function withPointGaps(report, points) {
  const eol = String(report).includes('\r\n') ? '\r\n' : '\n';
  const lines = String(report).split(/\r?\n/);
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  if (lines[0]?.trim() !== '---' || end < 0) return null;
  const status = lines.findIndex((l, i) => i > 0 && i < end && /^status:/.test(l));
  if (status < 0) return null;
  const have = verificationGaps(report)?.gaps ?? [];
  const add = points.filter((p) => !have.some((g) => isPoint(g.truth, p.id)));
  let at = lines.findIndex((l, i) => i > 0 && i < end && /^gaps:/.test(l));
  let to;
  let ind = '  ';
  if (at < 0) {
    lines.splice(end, 0, 'gaps:');
    at = end;
    to = end + 1;
  } else {
    const rest = lines[at].slice('gaps:'.length).replace(/\s+#.*$/, '').trim();
    if (rest && rest !== '[]') return null;
    lines[at] = 'gaps:';
    to = at + 1;
    while (to < end && (!lines[to].trim() || /^[\s#-]/.test(lines[to]))) to++;
    while (to > at + 1 && !lines[to - 1].trim()) to--;
    ind = /^(\s*)-/.exec(lines.slice(at + 1, to).find((l) => /^\s*-/.test(l)) ?? '')?.[1] ?? ind;
  }
  const q = (s) => JSON.stringify(String(s).replace(/\s+/g, ' ').trim());
  // (before the entries go in, which move the lines after them)
  lines[status] = 'status: gaps_found';
  lines.splice(to, 0, ...add.flatMap((p) => [`${ind}- truth: ${q(`${p.id}: ${p.text}`)}`, `${ind}  status: failed`, `${ind}  reason: "named in a note of the owner and not confirmed closed by this verification"`]));
  return lines.join(eol);
}
