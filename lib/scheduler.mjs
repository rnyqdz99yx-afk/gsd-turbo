// One dot-segment of a normalized GSD phase id ("2", "2A"): [integer part, letter suffix].
// The regex always matches, so any other text still yields a total order instead of NaN.
function segment(s) {
  const [, digits, rest] = /^(\d*)(.*)$/s.exec(s);
  return [digits ? Number(digits) : -1, rest.toUpperCase()];
}

// Per dot-segment: integer part numerically, then letter suffix (none first); a missing
// segment sorts first. So "2" < "2.1" < "2A" < "2B" < "3", matching GSD's comparePhaseNum.
export function comparePhase(a, b) {
  const pa = String(a).split('.');
  const pb = String(b).split('.');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    const [na, sa] = segment(pa[i]);
    const [nb, sb] = segment(pb[i]);
    if (na !== nb) return na - nb;
    if (sa !== sb) return sa < sb ? -1 : 1;
  }
  return 0;
}

// Scheduling only: a closed phase is never started again and satisfies the deps on it.
export const isFinished = (p) => Boolean(p.complete || p.closed);

// A run's range { from, to } (turbo-run start --from/--to/--only), inclusive; a null end is open
// and no range is the whole milestone.
export function inRange(number, range) {
  return (range?.from == null || comparePhase(number, range.from) >= 0) && (range?.to == null || comparePhase(number, range.to) <= 0);
}
export const rangeLabel = (range) => `${range.from ?? 'start'}–${range.to ?? 'end'}`;

// A dep outside the milestone counts as satisfied; a dep of the milestone (inside the range or
// outside it) only once it is finished: the run never starts it outside its range.
export function nextPhase(phases, { exclude = [], range = null } = {}) {
  const byNum = new Map(phases.map((p) => [p.number, p]));
  const ready = phases
    .filter((p) => !isFinished(p) && inRange(p.number, range) && !exclude.includes(p.number))
    .filter((p) => p.deps.every((d) => !byNum.has(d) || isFinished(byNum.get(d))))
    .sort((a, b) => comparePhase(a.number, b.number));
  return ready[0] || null;
}

// The first unfinished phase of the range that waits on an unfinished phase of the milestone outside
// the range ({ phase, dep }, the lowest such dep), or null. Such a phase never starts in this run.
export function rangeBlocker(phases, range) {
  if (!range) return null;
  const byNum = new Map(phases.map((p) => [p.number, p]));
  const held = phases
    .filter((p) => !isFinished(p) && inRange(p.number, range))
    .sort((a, b) => comparePhase(a.number, b.number))
    .map((p) => ({ phase: p.number, dep: p.deps.filter((d) => byNum.has(d) && !inRange(d, range) && !isFinished(byNum.get(d))).sort(comparePhase)[0] }))
    .find((x) => x.dep !== undefined);
  return held || null;
}

// A missing or invalid count starts at 0; a missing or invalid limit halts (NaN compares false).
export function relaunchDecision({ restarts, progressed, maxRestarts }) {
  if (progressed) return { action: 'relaunch', restarts: 0 };
  const n = Number(restarts);
  const next = (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0) + 1;
  return { action: next <= Number(maxRestarts) ? 'relaunch' : 'halt', restarts: next };
}

// spec §6.2, §6.3 (Stage 4 L1): a phase without annotation may touch any path.
export const ANY_AREA = Object.freeze(['**']);

// Brace and extglob openers count too: everything after them is not static.
// Extglob groups (@( !( +( and the like) too: review I5.
const GLOB_META = /[*?[{(]|[@+!](?=\()/;

// spec §6.3: the static part of a path mask, up to its first wildcard: whole segments, then the start of the next one
// (partial: '' when the wildcard starts the segment; null for a mask without wildcards, one exact path). Lower case:
// Windows and macOS do not tell File.ts from file.ts, and a false overlap only costs parallelism. An empty or negated
// mask (!x) is everything; a trailing / is the directory and everything in it.
export function maskPrefix(mask) {
  let m = String(mask ?? '').trim().replace(/\\/g, '/').toLowerCase();
  while (m.startsWith('./')) m = m.slice(2);
  m = m.replace(/^\/+/, '').replace(/\/{2,}/g, '/');
  // a .. segment may lead anywhere (review I5): everything
  if (!m || m.startsWith('!') || m.split('/').includes('..')) return { segs: [], partial: '' };
  const i = m.search(GLOB_META);
  if (i < 0) return m.endsWith('/') ? { segs: m.slice(0, -1).split('/'), partial: '' } : { segs: m.split('/'), partial: null };
  const parts = m.slice(0, i).split('/');
  const partial = parts.pop();
  return { segs: parts, partial };
}

// v0.11.5: a mask as path segments, as glob reads it: '**' is any number of segments (none too); any other segment is
// one segment's pattern (* and ? never cross /, [..] is a class). Normalized as maskPrefix does. An exact path (no
// wildcard) may be a directory, and a trailing / is one: both are followed by **. Braces and extglob groups (a group
// may hold a /) keep their static start, then cover everything below it, as before 0.11.5. An empty or negated mask,
// or one with a .. segment, is everything.
const SEG_META = /[*?[]/;
function maskSegs(mask) {
  let m = String(mask ?? '').trim().replace(/\\/g, '/').toLowerCase();
  while (m.startsWith('./')) m = m.slice(2);
  m = m.replace(/^\/+/, '').replace(/\/{2,}/g, '/');
  if (!m || m.startsWith('!') || m.split('/').includes('..')) return ['**'];
  if (/[{(]|[@+!](?=\()/.test(m)) {
    const { segs, partial } = maskPrefix(m);
    return [...segs, `${partial}*`, '**'];
  }
  if (m.endsWith('/')) return [...m.slice(0, -1).split('/'), '**'];
  const segs = m.split('/');
  return SEG_META.test(m) ? segs : [...segs, '**'];
}

const escapeRe = (s) => s.replace(/[.+^${}()|[\]\\]/g, '\\$&');
// Whether two one-segment patterns may name the same segment. A name against a pattern without a class is matched
// exactly; otherwise conservative: the static starts (up to the first wildcard) and ends (after the last) must agree.
function segOverlap(a, b) {
  if (a === b) return true;
  const la = !SEG_META.test(a);
  const lb = !SEG_META.test(b);
  if (la && lb) return false;
  if ((la || lb) && !(la ? b : a).includes('[')) {
    const [name, pat] = la ? [a, b] : [b, a];
    return new RegExp(`^${escapeRe(pat).replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 's').test(name);
  }
  const head = (p) => (p.search(SEG_META) < 0 ? p : p.slice(0, p.search(SEG_META)));
  const tail = (p) => p.slice(Math.max(...['*', '?', '[', ']'].map((c) => p.lastIndexOf(c))) + 1);
  const [ha, hb, ta, tb] = [head(a), head(b), tail(a), tail(b)];
  return (ha.startsWith(hb) || hb.startsWith(ha)) && (ta.endsWith(tb) || tb.endsWith(ta));
}

// Whether some path matches both segment lists: each ** may take any run of the other's segments (another ** too).
function segsOverlap(a, b) {
  const memo = new Map();
  const go = (i, j) => {
    const key = `${i},${j}`;
    if (memo.has(key)) return memo.get(key);
    let r;
    if (i === a.length && j === b.length) r = true;
    else if (a[i] === '**') r = go(i + 1, j) || (j < b.length && go(i, j + 1));
    else if (b[j] === '**') r = go(i, j + 1) || (i < a.length && go(i + 1, j));
    else r = i < a.length && j < b.length && segOverlap(a[i], b[j]) && go(i + 1, j + 1);
    memo.set(key, r);
    return r;
  };
  return go(0, 0);
}

// spec §6.3, v0.11.5: the pairs of masks of two phases' Areas that may touch one path, [maskOfA, maskOfB] in list
// order. A non-array is everything (**), [] is nothing. annotate apply names them when it refuses an ok pair.
export function areaClashes(a, b) {
  const list = (x) => (Array.isArray(x) ? x : ANY_AREA).map((m) => [m, maskSegs(m)]);
  const pb = list(b);
  return list(a).flatMap(([m, x]) => pb.filter(([, y]) => segsOverlap(x, y)).map(([n]) => [m, n]));
}

// spec §6.3: whether two phases' Areas may touch one path. Conservative where the masks cannot be told apart.
export const areasOverlap = (a, b) => areaClashes(a, b).length > 0;

// spec §6.2–§6.4 (D5): one phase's areas and gates from lanes.json (L3's readLanesFile); a phase missing from it, with
// confidence low or without a list of masks is ** (it overlaps every phase). Its gates count whatever its confidence.
export function annotationOf(lanesFile, number) {
  const e = lanesFile?.phases?.[String(number)];
  const gates = Array.isArray(e?.gates) ? e.gates.filter((g) => typeof g === 'string' && g) : [];
  // an empty list says nothing about the paths the phase touches (review I5): everything, like no list
  const ok = Boolean(e) && e.confidence !== 'low' && Array.isArray(e.areas) && e.areas.length > 0 && e.areas.every((m) => typeof m === 'string');
  return { areas: ok ? [...e.areas] : [...ANY_AREA], gates };
}

// spec §5 (D4): per unfinished phase, 1 + the longest chain of unfinished phases that wait on it. A dependency cycle
// is cut where it closes.
export function criticalPath(phases) {
  const open = phases.filter((p) => !isFinished(p));
  const waiting = new Map(open.map((p) => [p.number, []]));
  for (const p of open) for (const d of p.deps) if (waiting.has(d)) waiting.get(d).push(p.number);
  const memo = new Map();
  const len = (n, stack) => {
    if (memo.has(n)) return memo.get(n);
    if (stack.has(n)) return 0;
    stack.add(n);
    const v = 1 + Math.max(0, ...waiting.get(n).map((m) => len(m, stack)));
    stack.delete(n);
    memo.set(n, v);
    return v;
  };
  return new Map(open.map((p) => [p.number, len(p.number, new Set())]));
}

// v0.13.2: the unfinished phases that wait on each other in a loop (each one comes back to itself over unfinished
// dependencies), in phase order; one that only waits behind the loop is none of them.
export function cycleOf(phases) {
  const deps = new Map(phases.filter((p) => !isFinished(p)).map((p) => [String(p.number), (p.deps ?? []).map(String)]));
  const back = (n) => {
    const seen = new Set();
    for (const todo = [...deps.get(n)]; todo.length;) {
      const d = todo.pop();
      if (d === n) return true;
      if (seen.has(d) || !deps.has(d)) continue;
      seen.add(d);
      todo.push(...deps.get(d));
    }
    return false;
  };
  return [...deps.keys()].filter(back).sort(comparePhase);
}

const EVERYWHERE = () => ({ areas: [...ANY_AREA], gates: [] });

// spec §5: the phases to launch now, at most `slots`, in critical-path order: unfinished, in the range, not running or
// excluded, every dependency of the milestone finished, Areas disjoint from every running and picked phase, no Gates
// entry held by one of them or by a lock (heldGates), and with oneLane (no fresh annotation) only while no phase lane
// runs. next: the first ready phase left out and why, else the first one waiting on its dependencies, else null.
// parked (lib/park.mjs): phases the owner parked: never launched here, and no dependency of the phases after them.
export function pickPhases(phases, { range = null, running = [], exclude = [], annotation = EVERYWHERE, heldGates = [], slots = 0, oneLane = false, parked = [] } = {}) {
  const byNum = new Map(phases.map((p) => [p.number, p]));
  const held = new Set(parked.map(String));
  const skip = new Set([...exclude.map(String), ...running.map((r) => String(r.phase)), ...held]);
  const open = phases.filter((p) => !isFinished(p) && inRange(p.number, range) && !skip.has(p.number));
  const depsOf = (p) => p.deps.filter((d) => byNum.has(d) && !isFinished(byNum.get(d)) && !held.has(d));
  const cp = criticalPath(phases);
  const order = (a, b) => (cp.get(b.number) ?? 1) - (cp.get(a.number) ?? 1) || comparePhase(a.number, b.number);
  const taken = running.map((r) => ({ phase: String(r.phase), areas: Array.isArray(r.areas) ? r.areas : ANY_AREA, gates: Array.isArray(r.gates) ? r.gates : [] }));
  const picked = [];
  let next = null;
  const miss = (p, why, waitsFor, gate) => { next ??= { phase: p.number, why, waitsFor, ...(gate ? { gate } : {}) }; };
  for (const p of open.filter((x) => !depsOf(x).length).sort(order)) {
    const a = annotation(p.number);
    if (oneLane && taken.length) { miss(p, 'annotation', taken.map((t) => t.phase)); continue; }
    const clash = taken.find((t) => areasOverlap(a.areas, t.areas));
    if (clash) { miss(p, 'areas', [clash.phase]); continue; }
    const holder = taken.find((t) => t.gates.some((g) => a.gates.includes(g)));
    if (holder) { miss(p, 'gates', [holder.phase], holder.gates.find((g) => a.gates.includes(g))); continue; }
    const lock = heldGates.find((h) => a.gates.includes(h.gate));
    if (lock) { miss(p, 'gates', lock.phase ? [String(lock.phase)] : [], lock.gate); continue; }
    if (picked.length >= slots) { miss(p, 'slots', []); continue; }
    picked.push(p);
    taken.push({ phase: p.number, areas: a.areas, gates: a.gates });
  }
  if (!next) {
    const waiting = open.filter((p) => depsOf(p).length).sort(order)[0];
    if (waiting) next = { phase: waiting.number, why: 'deps', waitsFor: depsOf(waiting).sort(comparePhase) };
  }
  return { picked, next };
}
