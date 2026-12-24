// turbo-run brief: one page for the session that resumes work — where the milestone and turbo stand, what waits
// for an answer, the standing notes, the last lines of the log, and what to do next. Everything comes from records
// turbo and GSD already keep, so it is current at every call and nobody maintains it: a resume file that grows with
// each session's history is not needed to find the way back in.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cycleOf } from './scheduler.mjs';

const comparePhase = (a, b) => String(a).localeCompare(String(b), 'en', { numeric: true });
const NOTES_SHOWN = 3;
const one = (s, max = 240) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

// ['24', '25', '26', '28'] -> '24–26, 28' (whole numbers that follow each other are one span).
export function spans(numbers) {
  const sorted = [...numbers].map(String).sort(comparePhase);
  const out = [];
  let start = null;
  let prev = null;
  const flush = () => {
    if (start !== null) out.push(start === prev ? start : `${start}–${prev}`);
  };
  for (const n of sorted) {
    const follows = prev !== null && /^\d+$/.test(n) && /^\d+$/.test(prev) && Number(n) === Number(prev) + 1;
    if (!follows) {
      flush();
      start = n;
    }
    prev = n;
  }
  flush();
  return out.join(', ');
}

// What to do next, most pressing first. -> [string]
// refusals (the rulings on the read of #43): each refused push that stands until it is pushed, { phase, line } (lib/push.mjs
// standingRefusals, refusalLine), also once its card was answered; a lane waiting for the owner for that refusal
// alone (its reason is the refused push's own line) is named by it.
// parked: the parked phases (lib/park.mjs; v0.11.14: «nothing to do until it asks» while the only open phase was parked).
// known: the owner questions known ahead that no card carries yet (lib/away.mjs knownAhead; journal 2026-12-15 01:10Z: the
// milestone stood 5 hours on one the owner could have answered before he left).
export function nextSteps({ supervisor, phases = [], lanes = [], questions = [], refusals = [], parked = [], known = [], stoppedByUser = false, unread = false, asks = null }) {
  // v0.13.3: before anything else, and nothing else: no other command starts anything here yet
  if (asks) return ['this project came from somewhere else, and nobody has agreed on this computer yet that turbo works in it: when the user wants turbo here, ask them first (the turbo-config skill); until then turbo only shows how the project stands'];
  const out = [];
  if (questions.length) out.push(`${questions.length} question(s) wait for an answer: judge each from the logs, then /turbo-autonomous answer (turbo-run questions --json has the details)`);
  if (known.length) out.push(`${known.length} phase(s) carry owner questions known ahead (Owner questions known ahead, above): a product decision is the owner's, so ask them all in one batch before the owner leaves (/turbo-autonomous away)`);
  for (const r of refusals) out.push(one(r.line, 400));
  const refused = new Set(refusals.map((r) => String(r.phase)));
  for (const l of lanes.filter((x) => x.status === 'needs-owner' && !(refused.has(String(x.phase)) && /^refused: /.test(String(x.reason ?? ''))))) out.push(`phase ${l.phase} waits for the owner: ${one(l.reason || 'no reason recorded', 200)}`);
  for (const l of lanes.filter((x) => x.status === 'failed')) out.push(`phase ${l.phase} failed: ${one(l.reason || 'no reason recorded', 200)} (turbo-run resume ${l.phase} after the cause is removed)`);
  const open = phases.filter((p) => !p.complete && !p.closed);
  const isOpen = new Set(open.map((p) => String(p.number)));
  // v0.13.2: said while other phases still run; the supervisor's notice comes only once nothing else can start
  const loop = cycleOf(open.filter((p) => !parked.map(String).includes(String(p.number))));
  if (loop.length) out.push(`phases ${loop.join(', ')} wait on each other in a loop: none of them can start before a Depends on line of theirs in ROADMAP.md changes`);
  // merged into the main branch, the close (phase.complete) still owed: the lane record stays `ready` meanwhile, so
  // the merge record decides (merged, closed, mergeNote: what the merge step said last)
  for (const l of lanes.filter((x) => x.merged && !x.closed && isOpen.has(String(x.phase)))) {
    // v0.11.5: GSD would not complete it (refused: GSD's words): what to fix and how the merge goes on
    if (l.refused) out.push(`phase ${l.phase} is merged into the main branch, but GSD refused to complete it: ${one(l.refused, 300)}. Fix that in the main branch, then /turbo-autonomous resume ${l.phase}: the supervisor completes the merge (no relaunch); the other phases go on`);
    else out.push(`phase ${l.phase} is merged into the main branch and not closed yet (GSD's phase.complete is still owed)${l.mergeNote ? `: ${one(l.mergeNote, 300)}` : ''}`);
  }
  // built and verified in its lane; the supervisor merges it into the main branch and closes it
  const ready = lanes.filter((x) => x.status === 'ready' && !x.merged && isOpen.has(String(x.phase)));
  for (const l of ready) out.push(`phase ${l.phase} is built and waits for its merge and close: ${supervisor.running ? 'the supervisor does both at its next check' : 'the supervisor does both once it runs (/turbo-autonomous); before that, do what the phase still owes outside its lane (a live step, an owner sign-off)'}`);
  // a parked phase with no lane of its own: turbo never starts it, so it is never «the next phase»
  const held = new Set(parked.map(String));
  const laneOf = new Set(lanes.map((l) => String(l.phase)));
  const idle = open.filter((p) => held.has(String(p.number)) && !laneOf.has(String(p.number)));
  const startable = open.filter((p) => !held.has(String(p.number)));
  if (!open.length && phases.length) out.push('every phase of the milestone is complete: /gsd-complete-milestone');
  else if (supervisor.damaged) out.push('the supervisor state is damaged: turbo-run start keeps the file aside and rebuilds the lanes');
  else if (!supervisor.running && stoppedByUser && startable.length) out.push('the user stopped the run: start it only when they say so');
  else if (!supervisor.running && !out.length && startable.length) out.push(`nothing runs: /turbo-autonomous starts the next phase (${startable[0].number}${startable[0].name ? ` ${startable[0].name}` : ''})`);
  else if (supervisor.running && !out.length && (startable.length || !idle.length)) out.push('the supervisor runs: nothing to do until it asks (turbo-run status --watch shows it)');
  // unread: a session start reads the phases from a cache only (hunt of 2026-12-24: «nothing waits» with phases open)
  if (unread && !supervisor.running && !out.length) out.push(`${stoppedByUser ? 'the user stopped the run: start it only when they say so; ' : ''}the phase list was not read: run turbo-run brief before you decide what is next`);
  for (const p of idle) out.push(`phase ${p.number} is parked: turbo never starts it while it is parked; to run it, take it back: turbo-run park ${p.number} --undo`);
  return out;
}

// v0.10.0: GSD's phase list, kept while what it is read from stays the same. In a live run `gsd-tools init manager` took
// 9.8 s of the brief's 10.2 s, too long for every session start. The key: ROADMAP.md and the names and sizes of the
// files in each phase directory (STATE.md stays out: every session writes it, and the phase list does not come from it).
export function phasesKey(root) {
  const h = crypto.createHash('sha1');
  try {
    h.update(fs.readFileSync(path.join(root, '.planning', 'ROADMAP.md')));
  } catch {
    h.update('\0no roadmap');
  }
  const phasesDir = path.join(root, '.planning', 'phases');
  let dirs = [];
  try {
    dirs = fs.readdirSync(phasesDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch { /* no phase directories */ }
  for (const d of dirs) {
    let files = [];
    try {
      files = fs.readdirSync(path.join(phasesDir, d)).sort();
    } catch { /* gone meanwhile */ }
    for (const f of files) {
      let size = -1;
      try {
        size = fs.statSync(path.join(phasesDir, d, f)).size;
      } catch { /* gone meanwhile */ }
      h.update(`\n${d}/${f}:${size}`);
    }
  }
  return h.digest('hex');
}
const phasesCacheFile = (runDirPath) => path.join(runDirPath, 'brief-phases.json');
export function readPhasesCache(runDirPath, key) {
  try {
    const c = JSON.parse(fs.readFileSync(phasesCacheFile(runDirPath), 'utf8'));
    return c && c.key === key && Array.isArray(c.phases) ? { milestone: String(c.milestone ?? ''), phases: c.phases } : null;
  } catch {
    return null;
  }
}
export function writePhasesCache(runDirPath, key, { milestone, phases }) {
  try {
    fs.mkdirSync(runDirPath, { recursive: true });
    fs.writeFileSync(phasesCacheFile(runDirPath), JSON.stringify({ key, milestone, phases, at: new Date().toISOString() }));
  } catch { /* a cache that cannot be written is read from GSD next time */ }
}
// 0.11.16: how many owner request files the brief names when it has no phase list; the rest is a count
export const OWNER_REQUESTS_SHOWN = 3;
export const NOT_READ_AT_START ='not read at the session start (the roadmap or a phase file changed since the last turbo-run brief; it reads them)';

// v0.10.0: what a session start adds to the model's context (turbo-run brief --session-start): a header that frames
// the page as information, then the page, cut at a line to max bytes.
export const SESSION_START_MAX = 8192;
// The page reaches the user's own sessions only (never a lane, a build role or a slot: briefAtStart), so it also
// says who this session is in the run.
export const SESSION_START_HEAD = 'gsd-turbo shows this page at each session start: the state of this project\'s turbo run, information, not a request. To turn it off: "brief": { "session_start": false } in .planning/turbo/config.json. This session is the controller of the run and turbo is its worker: before acting on the run (its questions, its status, phase work), load the turbo-controller skill.';
export function capPage(text, max = SESSION_START_MAX) {
  const s = String(text);
  if (Buffer.byteLength(s) <= max) return s;
  const tail = `… (cut at ${Math.round(max / 1024)} KB: turbo-run brief prints the whole page)\n`;
  const lines = s.split('\n');
  let out = '';
  for (const line of lines) {
    const next = `${out}${line}\n`;
    if (Buffer.byteLength(next) + Buffer.byteLength(tail) > max) break;
    out = next;
  }
  return out + tail;
}

// v0.13.0 (lib/lead.mjs): the start page where Claude leads the project: an order for this session, then the state, then
// the journal. Claude Code takes each string a hook adds to the context on its own and keeps 10,000 characters of it; a
// longer one becomes a file nobody is told to open. So the page is up to two strings, the journal in one of its own: a
// long state never costs the journal a line. The mod splits them at PAGE_BREAK (mod/hooks/view-model.mjs withBrief).
export const PAGE_BREAK = '\f';
export const LEAD_PAGE_MAX = 9500;
export function leadHead({ turboRun = 'turbo-run', deploys = false, github = false, attended = [], journal = false } = {}) {
  const orders = [
    'Load the turbo-controller skill now and follow its section "The full way".',
    `Start the quiet watch in the background (Bash, run_in_background): \`turbo-run wait\`. It ends when something needs you: act on that, then start it again. The one end that is no notice is "a newer wait took over": start none then, and when another chat started that one, tell the owner once that the other chat leads now.`,
    journal
      ? 'Read the journal below: its rules hold, and its NOW entry is the order of work. Where it differs from the measured state, the state is right.'
      : 'There is no journal yet: the first pause writes it (/turbo-pause). What the owner decides in this chat goes there with `turbo-run journal rule`.',
    ...attended.map((n) => `Phase ${n} is in a live sitting that an earlier session began. You take it on, not the owner: run \`turbo-run attend ${n}\` yourself and go on with it together with them (the turbo-autonomous skill, attend).`),
    deploys
      ? "Deploys are yours, under the skill's three conditions: the owner agreed to that."
      : 'Ask the owner before each deploy: they have not agreed that you deploy by yourself.',
    ...(github ? [] : ['Push nothing, whatever a skill or a section says: GitHub is off in this project, and only the owner switches it on.']),
  ];
  return [
    'gsd-turbo: YOU LEAD THIS PROJECT, in this session. It is set up so ("lead": true in .planning/turbo/config.json): its owner writes plain words, clicks answers and knows no turbo command. Every command on this page is yours to run, never theirs to type.',
    '',
    ...orders.map((o, i) => `${i + 1}. ${o}`),
    '',
    "When the owner writes, tell them in one or two plain sentences of their language where the project stands, then go on with the first task.",
    `\`turbo-run\` here is \`${turboRun}\`. Is something below cut short? \`turbo-run brief\` and \`turbo-run journal show\` print the whole. To turn this page off: "brief": { "session_start": false } in .planning/turbo/config.json.`,
  ].join('\n');
}
// The journal's text (its rules, then the NOW entry) within max characters: the NOW entry stays whole and the rules give
// way, the newest of them (the last) staying longest.
function capJournal(text, max) {
  if (text.length <= max) return text;
  const lines = text.split('\n');
  const at = lines.findIndex((l) => l.startsWith('- NOW ('));
  const now = at < 0 ? '' : lines.slice(at).join('\n');
  const cut = '… (rules left out here: turbo-run journal show prints them all; read them before you act)';
  const kept = [];
  let left = max - now.length - cut.length - 2;
  for (const l of (at < 0 ? lines : lines.slice(0, at)).reverse()) {
    if (l.length + 1 > left) break;
    kept.unshift(l);
    left -= l.length + 1;
  }
  return [cut, ...kept, ...(now ? [now] : [])].join('\n').slice(0, max);
}
// state: turbo-run brief's page ('' when it could not be made); journal: turbo-run journal show's text ('' without one).
export function leadPages({ state = '', journal = '', ...head } = {}) {
  const first = leadHead({ ...head, journal: Boolean(journal) });
  const page = state.trim() ? capPage(state, LEAD_PAGE_MAX - Buffer.byteLength(first) - 2) : '(the state of the run could not be read: turbo-run brief says why)\n';
  const title = '# The journal of this project\n\n';
  return [`${first}\n\n${page}`, ...(journal ? [`${title}${capJournal(journal, LEAD_PAGE_MAX - title.length)}\n`] : [])];
}
// A session opened in the folder that holds a led project's slots: nothing is led from there.
export const slotsFolderLine = (control) => `gsd-turbo: this folder only holds turbo's working copies of the project in ${control}. Nothing is led from here: tell the user so in one sentence of their language, ask them to open Claude Code in that folder instead, and do nothing else.`;

// v0.12.0: the one line of a project whose config names no way of working (data.noWay): turbo never asks there and
// changes nothing, so the page says where to choose. Gone once turbo-run config apply recorded a choice.
export const NO_WAY_LINE = 'Way of working: none chosen in this project. `/turbo-config` shows how turbo is set up here and lets the user choose; until then nothing changes.';

// A newer turbo (data.update: lib/update.mjs updateNotice, in the page's English), near the top and once: the session
// passes it on, the update is the user's to ask for. Gone once that version is the installed one.
const updateLine = (notice) => `${notice}. This session tells the user so once, in the user's language, and updates only when asked.`;

// data: what turbo-run brief gathers (bin/turbo-run.mjs). allNotes: every standing note, not the newest of each
// phase. -> the page, markdown.
export function briefText(data, { allNotes = false } = {}) {
  const { project, at, turbo, gsd, milestone, phases = [], status = [], lanes = [], questions = [], known = [], notes = [], kept = [], reports = null, ownerRequests = [], log = [], phasesError = null } = data;
  const closed = phases.filter((p) => p.complete || p.closed);
  const open = phases.filter((p) => !p.complete && !p.closed);
  const lines = [
    `# turbo brief: ${project} (${String(at).slice(0, 16).replace('T', ' ')} UTC)`, '',
    `gsd-turbo ${turbo} · GSD core ${gsd}`, '',
    ...(data.update ? [updateLine(data.update), ''] : []),
    ...(data.noWay ? [NO_WAY_LINE, ''] : []),
    `## Milestone${milestone ? ` ${milestone}` : ''}`, '',
  ];
  if (phasesError) lines.push(`- GSD did not list the phases: ${one(phasesError)}`);
  else {
    lines.push(`- ${closed.length} of ${phases.length} phases closed${closed.length ? `: ${spans(closed.map((p) => p.number))}` : ''}`);
    for (const p of open.slice(0, 8)) lines.push(`- open: ${p.number}${p.name ? ` ${p.name}` : ''}${p.diskStatus ? ` · ${p.diskStatus}` : ''}${p.verification ? ` · verification ${p.verification}` : ''}${p.deps?.length ? ` · after ${p.deps.join(', ')}` : ''}`);
    if (open.length > 8) lines.push(`- and ${open.length - 8} more open phases`);
  }
  // v0.9.2: an owner request file of a closed phase is history (a live run, 2026-11-19: p33-owner.md weeks after the
  // close), in the brief's own list and in the status lines it quotes alike
  const closedIds = new Set(closed.map((p) => String(p.number)));
  const requestPhase = (f) => /(?:^|[\\/])p(.+)-owner\.md$/.exec(String(f))?.[1] ?? '\0';
  const stale = (f) => closedIds.has(requestPhase(f));
  // 0.11.16: a request file is named once, in its own block below, so the status lines that name them are not quoted
  // (a session start reads no phases, so no file is known to be history: a project with 23 files had each one twice)
  const requestOf = (l) => (l.startsWith('owner request: ') ? l.slice('owner request: '.length) : null);
  const shownStatus = status.filter((l) => requestOf(l) === null);
  lines.push('', '## Turbo now', '', ...(shownStatus.length ? shownStatus.map((l) => (l.startsWith('  ') ? `  ${l}` : `- ${one(l, 400)}`)) : ['- no status']));
  // status prints the same line: once is enough (a live run had it twice at every session start)
  if (reports && !shownStatus.includes(reports)) lines.push(`- ${one(reports)}`);
  if (questions.length) {
    lines.push('', `## Waiting for an answer (${questions.length})`, '');
    for (const q of questions) lines.push(`- ${q.id} · phase ${q.phase}: ${one(q.question)}`);
  }
  // journal 2026-12-15 01:10Z: known: lib/away.mjs knownLine's lines (English), named here once (the status lines that
  // name them are left out by turbo-run brief)
  if (known.length) {
    lines.push('', `## Owner questions known ahead (${known.length})`, '');
    for (const k of known) lines.push(`- ${one(k, 400)}`);
  }
  // those of the latest phases first. With the phase list read, a file left is one of an open phase and every one is
  // named; without it (a session start, GSD not answering) no more than OWNER_REQUESTS_SHOWN and a count of the rest
  // (status lists every file)
  const openRequests = [...new Set([...ownerRequests, ...status.map(requestOf).filter(Boolean)])].filter((f) => !stale(f)).sort((a, b) => comparePhase(requestPhase(b), requestPhase(a)));
  const shownRequests = phases.length ? openRequests : openRequests.slice(0, OWNER_REQUESTS_SHOWN);
  if (openRequests.length) {
    lines.push('', '## Owner request files', '', ...shownRequests.map((f) => `- ${f}`));
    if (openRequests.length > shownRequests.length) lines.push(`- and ${openRequests.length - shownRequests.length} of earlier phases (turbo-run status lists every file)`);
  }
  // #50: turbo's integrate notes stay out of the block (the lane's line in status, quoted above, says the same), so
  // they never push the owner's notes out of the newest NOTES_SHOWN; --all-notes shows every note
  const standing = allNotes ? notes : notes.filter((n) => n.about !== 'integrate');
  if (standing.length) {
    // the newest NOTES_SHOWN of each phase: the page stays a page
    lines.push('', '## Standing notes of the open phases (every role of the phase reads them)', '');
    for (const phase of [...new Set(standing.map((n) => String(n.phase)))].sort(comparePhase)) {
      const own = standing.filter((n) => String(n.phase) === phase);
      const shown = allNotes ? own : own.slice(-NOTES_SHOWN);
      if (own.length > shown.length) lines.push(`- phase ${phase}: ${own.length - shown.length} earlier note(s) not shown (turbo-run brief --all-notes shows them)`);
      for (const n of shown) lines.push(`- phase ${phase}, ${n.by === 'turbo' ? 'turbo' : 'owner'}${n.at ? `, ${String(n.at).slice(0, 16).replace('T', ' ')} UTC` : ''}: ${one(n.text, 300)}`);
    }
  }
  if (phasesError === NOT_READ_AT_START) lines.push('', '## Standing notes', '', '- not looked at, like the phases (Next, below, says what reads both)');
  if (kept.length) {
    lines.push('', '## Requirement rows kept open at a phase close', '');
    for (const k of kept) lines.push(`- phase ${k.phase}: ${k.rows.map((r) => `${r.id} «${one(r.status, 120)}»`).join('; ')}`);
  }
  if (log.length) lines.push('', '## Last lines of the supervisor log', '', ...log.map((l) => `    ${one(l, 220)}`));
  const next = nextSteps({ supervisor: data.supervisor ?? { running: false }, phases, lanes, questions, refusals: data.refusals ?? [], parked: data.parked ?? [], known, stoppedByUser: data.stoppedByUser === true, unread: phasesError === NOT_READ_AT_START, asks: data.asks ?? null });
  lines.push('', '## Next', '', ...(next.length ? next.map((n) => `- ${n}`) : ['- nothing waits']));
  return `${lines.join('\n')}\n`;
}
