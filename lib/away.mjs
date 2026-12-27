import fs from 'node:fs';
import path from 'node:path';
import { readJson } from './fsx.mjs';
import { questionsFile, refreshQuestions } from './questions.mjs';
import { clean, openQuestions, plansOf, recentCommits } from './view.mjs';
import { comparePhase, isFinished, inRange } from './scheduler.mjs';
import { supervisorLanes } from './lanes-state.mjs';
import { leads, overlay, withoutCommands } from './lead.mjs';
import { autoAnswerMinutes } from './auto-answer.mjs';
import { ownerNeededPreps, readLaneStatus } from './run-status.mjs';
import { findPhaseDir, phaseArtifacts } from './phase-files.mjs';
import { autoAnswers, readAway, writeAway } from './away-state.mjs';
import { refusedToLanes } from './owner-only.mjs';
import { stopWords } from './messages.mjs';

// v0.4.0 sleep mode (/turbo-autonomous away, turbo-run away | away --set | back): the owner answers ahead what can be
// answered, leaves, and gets a morning summary on return. Auto answers keep their limit (owner.auto_answer_minutes).

// The run's range while it is not finished (null: every phase), as start keeps it.
const rangeOf = (sup) => (sup && !sup.finished && sup.range ? sup.range : null);

// Every open question the owner can answer now, after the questions of every unfinished phase of the range that no
// lane runs and that has no questions yet were built from its plans (asked ahead, spec §5.1). A running lane's plans
// live in its slot and its questions file is its own; a file with questions is the lane's too: neither is rebuilt.
export function gatherAhead({ root, phases = [], sup = null, lang = 'en', now = new Date(), warn = () => {} }) {
  const range = rangeOf(sup);
  const running = new Set(supervisorLanes(sup, root).filter((l) => l.job === 'phase').map((l) => String(l.phase)));
  for (const p of phases) {
    const n = String(p.number);
    if (isFinished(p) || !inRange(n, range) || running.has(n) || !findPhaseDir(root, n)) continue;
    const had = readJson(questionsFile(root, n), null);
    if (Array.isArray(had) && had.length) continue;
    refreshQuestions(root, n, { lang, warn, now });
  }
  return openQuestions(root);
}

// Journal 2026-12-15 01:10Z: the owner went to sleep while phase 47's CONTEXT.md had carried its owner checkpoint since
// the prep; its lane raised it only at 19:59Z and the milestone stood 5 hours on it, and phases 49–52 carried more. The
// owner questions already known for the phases ahead that no card carries yet, so the controller asks them all in one
// batch before the owner leaves (turbo-run away, brief):
// - kind prep: a phase whose prep stopped for the owner (lib/run-status.mjs ownerNeededPreps; journal 2026-12-14 13:10Z),
//   with its questions file, until the owner's answers are in (turbo-run prep-answer);
// - kind checkpoints: an unfinished phase of the run's range whose CONTEXT.md has a section whose heading names «Owner
//   checkpoints» (any case) with no line that starts with **Owner's answer: the decision ids (D-NN) of that section.
// A section runs to the next heading of its level or above. phases: GSD's (none: the prep stops only, every one listed).
// -> [{ phase, kind: 'prep', reason, questions } | { phase, kind: 'checkpoints', decisions, context }], in phase order.
const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const ANSWERED_RE = /^\s*(?:[-*+]\s+|>\s*)?\*\*Owner['’]s answer/i;
// A CONTEXT.md's text -> the D-NN ids of its «Owner checkpoints» sections that carry no owner's answer (in order, each
// once; empty when such a section names none), or null when it has no such section.
export function openCheckpoints(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  let ids = null;
  for (let i = 0; i < lines.length; i++) {
    const h = HEADING_RE.exec(lines[i]);
    if (!h || !/owner checkpoints/i.test(h[2])) continue;
    let end = i + 1;
    while (end < lines.length && !((HEADING_RE.exec(lines[end])?.[1].length ?? 7) <= h[1].length)) end++;
    const body = lines.slice(i + 1, end);
    if (!body.some((l) => ANSWERED_RE.test(l))) (ids ??= []).push(...(body.join('\n').match(/\bD-\d+\b/g) ?? []));
    i = end - 1;
  }
  return ids && [...new Set(ids)];
}
export function knownAhead({ root, phases = [], sup = null }) {
  const finished = new Set(phases.filter(isFinished).map((p) => String(p.number)));
  const out = ownerNeededPreps(root).filter((x) => !x.answers && !finished.has(x.phase)).map((x) => ({ phase: x.phase, kind: 'prep', reason: x.reason, questions: x.questions }));
  const range = rangeOf(sup);
  for (const p of phases) {
    const n = String(p.number);
    if (isFinished(p) || !inRange(n, range)) continue;
    const dir = findPhaseDir(root, n);
    const ctx = dir ? phaseArtifacts(dir).context : null;
    if (!ctx) continue;
    let text = '';
    try {
      text = fs.readFileSync(path.join(dir, ctx), 'utf8');
    } catch {
      continue;
    }
    const decisions = openCheckpoints(text);
    if (decisions) out.push({ phase: n, kind: 'checkpoints', decisions, context: path.relative(root, path.join(dir, ctx)).replace(/\\/g, '/') });
  }
  return out.sort((a, b) => comparePhase(a.phase, b.phase));
}

// One line of knownAhead, in the owner's language (status, away) or English (brief). The prefix starts every such line,
// so the brief can tell the ones status printed (KNOWN_PREFIXES).
export const KNOWN_PREFIXES = Object.freeze({ en: 'owner questions ahead: ', ru: 'вопросы владельцу наперёд: ' });
export function knownLine(k, lang = 'en') {
  const ru = lang === 'ru';
  const head = `${KNOWN_PREFIXES[ru ? 'ru' : 'en']}${ru ? 'фаза' : 'phase'} ${k.phase} — `;
  if (k.kind === 'prep') {
    const why = one(k.reason, 200) || (ru ? 'причина не записана' : 'no reason recorded');
    const file = k.questions ?? (ru ? 'файла вопросов нет' : 'no questions file');
    return ru
      ? `${head}подготовка остановилась ради владельца (owner-needed): ${why}; вопросы: ${file}; заново не готовится, пока нет ответов владельца (turbo-run prep-answer ${k.phase} --file <ответы> --by session); без них вопросы задаст полоса самой фазы`
      : `${head}its prep stopped for the owner (owner-needed): ${why}; questions: ${file}; not prepared again until the owner's answers are in (turbo-run prep-answer ${k.phase} --file <answers> --by session); without them the phase's own lane asks them`;
  }
  const ids = k.decisions.length ? k.decisions.join(', ') : ru ? 'решения без номеров' : 'decisions without D-NN ids';
  return ru
    ? `${head}в ${k.context} раздел «Owner checkpoints» без ответа владельца: ${ids}`
    : `${head}${k.context} has «Owner checkpoints» without the owner's answer: ${ids}`;
}

// Status's line for a stopped prep whose answers are in and that has not run again yet (p: ownerNeededPreps): no question
// any more, so its prefix is none of KNOWN_PREFIXES.
export function answersInLine({ phase, answers }, lang = 'en') {
  return lang === 'ru'
    ? `ответы владельца приняты: фаза ${phase} — на вопросы, из-за которых остановилась подготовка (${answers.by}, ${answers.at}); они в ${answers.file}, подготовка пойдёт снова в свою очередь`
    : `owner's answers in: phase ${phase} — to what its prep stopped for (${answers.by}, ${answers.at}); they are in ${answers.file}, and the phase is prepared again in its turn`;
}

// turbo-run away --set: the owner leaves now; the snapshot is each phase's progress, for the morning summary.
export function setAway(root, { phases = [], now = new Date() } = {}) {
  const prev = readAway(root);
  const snapshot = { phases: Object.fromEntries(phases.map((p) => [String(p.number), { done: isFinished(p), plans: plansOf(root, p.number)?.done ?? 0 }])) };
  const rec = { since: now.toISOString(), ackAt: prev.ackAt, snapshot };
  writeAway(root, rec);
  return rec;
}

// turbo-run back: what happened while the owner was away (the auto answers: every one since they last came back, the
// ones the pane listed), and the mode off (ackAt now: the pane stops listing the
// auto answers they saw here). Phases are GSD's (loadPhases), sup the supervisor's record, commits the reader of the
// last commits (view's recentCommits).
export function backSummary({ root, phases = [], sup = null, now = new Date(), commits = recentCommits }) {
  const away = readAway(root);
  const since = away.since;
  const from = since ? Date.parse(since) : away.ackAt ? Date.parse(away.ackAt) : -Infinity;
  const snap = away.snapshot?.phases ?? {};
  const progressed = [];
  if (since) {
    for (const p of phases) {
      const n = String(p.number);
      const before = snap[n];
      if (!before || before.done) continue;
      const plans = plansOf(root, n);
      const finished = isFinished(p);
      const done = plans?.done ?? 0;
      if (finished || done > (before.plans ?? 0)) progressed.push({ phase: n, finished, before: before.plans ?? 0, done, total: plans?.total ?? 0 });
    }
  }
  const changes = since ? commits(root, 50).filter((c) => Date.parse(c.at) >= from) : [];
  // review I5: a lane the supervisor stopped alone (slots: lane.halted) or whose session failed; a lane waiting for an
  // answer is no failure (its question is in waiting)
  const failures = supervisorLanes(sup, root).map((l) => {
    const key = l.job === 'annotate' ? 'annotate' : String(l.phase);
    if (l.halted && typeof l.halted === 'object') return { phase: key, status: 'stopped', reason: clean(String(l.halted.why ?? '')) };
    const rec = readLaneStatus(root, key);
    return rec?.status === 'failed' ? { phase: key, status: rec.status, reason: clean(String(rec.reason ?? '')) } : null;
  }).filter(Boolean);
  if (sup?.halted) failures.push({ phase: null, status: 'halted', reason: '' });
  const summary = { wasAway: Boolean(since), since, progressed, commits: changes, autoAnswered: autoAnswers(root, { after: away.ackAt }), waiting: openQuestions(root), failures };
  writeAway(root, { since: null, ackAt: now.toISOString(), snapshot: null });
  return summary;
}

const T = {
  en: {
    off: 'Away mode was not on (turbo-run away --set turns it on).',
    head: (t) => `Welcome back. You were away since ${t}.`,
    phases: 'Phases:', none: 'No phase moved on.',
    finished: (p) => `  Phase ${p}: done`, plans: (p, d, n, b) => `  Phase ${p}: ${d} of ${n} plans done (was ${b})`,
    commits: (n) => `Commits: ${n}`,
    auto: (n) => `Accepted automatically (${n}):`, undo: 'undo',
    waiting: (n) => `Waiting for your answer (${n}) — /turbo-autonomous answer:`,
    failures: 'Failures:', phase: (p) => `phase ${p}`, halted: 'the supervisor stopped',
  },
  ru: {
    off: 'Режим «ушёл» не был включён (включить: turbo-run away --set).',
    head: (t) => `С возвращением! Вас не было с ${t}.`,
    phases: 'Фазы:', none: 'Ни одна фаза не продвинулась.',
    finished: (p) => `  Фаза ${p}: готова`, plans: (p, d, n, b) => `  Фаза ${p}: планов готово ${d} из ${n} (было ${b})`,
    commits: (n) => `Коммитов: ${n}`,
    auto: (n) => `Принято автоматически (${n}):`, undo: 'отменить',
    waiting: (n) => `Ждут вашего ответа (${n}) — /turbo-autonomous answer:`,
    failures: 'Сбои:', phase: (p) => `фаза ${p}`, halted: 'супервизор остановился',
  },
};
// v0.13.0 (lib/lead.mjs): the same where Claude leads the project: no command to type.
const LEAD_T = {
  en: overlay(T.en, { off: 'Away mode was not on.', undoHow: "say so in the project's chat with Claude", waiting: (n) => `Waiting for your answer (${n}), on the cards or in the project's chat with Claude:`, back: "when you are back, write in the project's chat" }),
  ru: overlay(T.ru, { off: 'Режим «ушёл» не был включён.', undoHow: 'скажите об этом в чате проекта с Claude', waiting: (n) => `Ждут вашего ответа (${n}), на карточках или в чате проекта с Claude:`, back: 'когда вернётесь, напишите в чат проекта' }),
};
const pad = (n) => String(n).padStart(2, '0');
// a time as the owner's own clock shows it, never the UTC of the record
export const clock = (iso) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const one = (s, n = 200) => {
  const t = clean(String(s ?? '')).replace(/\s+/g, ' ').trim();
  return [...t].length > n ? `${[...t].slice(0, n - 1).join('')}…` : t;
};

// The morning summary in the owner's language: plain lines, commands as written.
export function formatBack(s, lang = 'en', { lead = false } = {}) {
  const t = (lead ? LEAD_T : T)[Object.hasOwn(T, lang) ? lang : 'en'];
  const lines = [];
  if (!s.wasAway) lines.push(t.off);
  else {
    lines.push(t.head(clock(s.since)));
    if (s.progressed.length) {
      lines.push(t.phases);
      for (const p of s.progressed) lines.push(p.finished ? t.finished(p.phase) : t.plans(p.phase, p.done, p.total, p.before));
    } else lines.push(t.none);
    lines.push(t.commits(s.commits.length));
    for (const c of s.commits.slice(0, 3)) lines.push(`  ${one(c.subject, 120)}`);
  }
  if (s.autoAnswered.length) {
    lines.push(t.auto(s.autoAnswered.length));
    for (const a of s.autoAnswered) {
      lines.push(`  ${one(a.question, 300)} → ${one(a.option, 80)}`);
      lines.push(`    ${t.undo}: ${t.undoHow ?? a.undo}`);
    }
  }
  // not away: the line and the automatic answers, which are news; the questions waiting are the pane's and status's
  if (s.wasAway && s.waiting.length) {
    lines.push(t.waiting(s.waiting.length));
    for (const q of s.waiting) lines.push(`  ${t.phase(q.phase)}: ${one(q.question || q.header, 200)}`);
  }
  // (v0.13.10: a lane the supervisor stopped was named with its bare word for why, «network»)
  const why = (f) => (f.status === 'stopped' ? stopWords(lang, f.reason, { lead }) : f.reason) || f.status;
  if (s.failures.length) lines.push(`${t.failures} ${s.failures.map((f) => (f.status === 'halted' ? t.halted : `${t.phase(f.phase)} — ${one(why(f), 160)}`)).join('; ')}`);
  return lines.join('\n');
}

// turbo-run away [--json] | away --set | back [--json] (the owner's commands). deps: loadPhases() -> GSD's phases
// (none when gsd-core is missing: only the questions already built are listed), sup (supervisor.json or null),
// config, now(), commits.
export function runAwayCommand(cmd, args, { root, out, deps }) {
  const json = args.includes('--json');
  // the owner's commands: a lane never leaves or comes back for the owner
  // (v0.13.4: by the four signs of lib/owner-only.mjs; folder: the one the command was run in, where it is a slot)
  const lane = refusedToLanes(deps.folder ?? root, deps.env || process.env, { never: "away and back are the owner's commands; a lane never runs them", owners: "away and back are the owner's commands" }, deps);
  if (lane) {
    out(`refused: ${lane}`);
    return 1;
  }
  const now = deps.now ? deps.now() : new Date();
  const lang = deps.config?.lang === 'ru' ? 'ru' : 'en';
  const lead = leads(deps.config);
  if (cmd === 'back') {
    const s = backSummary({ root, phases: deps.loadPhases(), sup: deps.sup, now, ...(deps.commits ? { commits: deps.commits } : {}) });
    out(json ? JSON.stringify(s) : formatBack(s, lang, { lead }));
    return 0;
  }
  if (args.includes('--set')) {
    const rec = setAway(root, { phases: deps.loadPhases(), now });
    let minutes = 0;
    try {
      minutes = autoAnswerMinutes(deps.config);
    } catch (err) {
      out(`warn: ${String(err?.message ?? err)}`);
    }
    const auto = minutes > 0;
    const back = lead ? LEAD_T[lang].back : null;
    const say = lang === 'ru'
      ? [`ушли с ${clock(rec.since)}`, auto ? `безопасные вопросы turbo решит сам через ${minutes} мин` : 'автоответы выключены (owner.auto_answer_minutes = 0): вопросы будут ждать вас', back ?? 'когда вернётесь: turbo-run back']
      : [`away since ${clock(rec.since)}`, auto ? `turbo takes the safe questions itself after ${minutes} min` : 'automatic answers are off (owner.auto_answer_minutes is 0): questions wait for you', back ?? 'when you are back: turbo-run back'];
    out(json ? JSON.stringify({ ...rec, autoAnswerMinutes: auto ? minutes : 0 }) : say.join('; '));
    return 0;
  }
  const phases = deps.loadPhases();
  const list = gatherAhead({ root, phases, sup: deps.sup, lang, now, warn: (l) => out(`warn: ${l}`) });
  // --json stays the array of answerable questions (/turbo-autonomous away answers them through turbo-run answer); the
  // owner questions known ahead are no cards, so they come in the text form, after the questions (journal 2026-12-15
  // 01:10Z)
  if (json) out(JSON.stringify(list));
  else if (!list.length) out('no open questions');
  else for (const q of list) out(`p${q.phase} ${q.id} · ${q.kind}${q.stopped ? ' (stopped)' : ''} · ${one(q.question || q.header, 200)}`);
  if (!json) for (const k of knownAhead({ root, phases, sup: deps.sup })) out(lead ? withoutCommands(knownLine(k, lang)) : knownLine(k, lang));
  return 0;
}
