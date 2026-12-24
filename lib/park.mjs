import fs from 'node:fs';
import path from 'node:path';
import { runDir } from './paths.mjs';
import { readJson, writeJsonAtomic } from './fsx.mjs';
import { inRange, isFinished, rangeLabel } from './scheduler.mjs';
import { phasesKey, readPhasesCache } from './brief.mjs';
import { normalizePhaseId } from './gsd.mjs';
import { findPhaseDir } from './phase-files.mjs';
import { parseRoadmapPhases } from './roadmap-lanes.mjs';
import { supervisorLanes } from './lanes-state.mjs';
import { readLaneStatus } from './run-status.mjs';

// A parked phase (live run 2026-11-11): the owner lets the phases that wait for it go on while it waits for them (an
// offline sitting, a decision for another day). Its own lane keeps waiting for its question; the scheduler stops
// counting it as a dependency of the phases after it, and its lane's areas and gates hold no other lane back. The
// owner accepts that the phases after it run without its work (they get a note in their inbox: plan what needs it
// last). run/parked.json in the control root, { "<phase>": { at, by, question? } }; never in git.
export const parkedFile = (root) => path.join(runDir(root), 'parked.json');

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function readParked(root) {
  const v = readJson(parkedFile(root), {});
  return isObj(v) ? Object.fromEntries(Object.entries(v).filter(([, e]) => isObj(e))) : {};
}

// Returns { parked: true } when the mark is new, { parked: false } when the phase was parked already.
export function parkPhase(root, phase, { by = 'cli', now = new Date(), question = null } = {}) {
  const all = readParked(root);
  const key = String(phase);
  if (Object.hasOwn(all, key)) return { parked: false, mark: all[key] };
  all[key] = { at: now.toISOString(), by: String(by), ...(question ? { question: String(question) } : {}) };
  writeJsonAtomic(parkedFile(root), all);
  return { parked: true, mark: all[key] };
}

// Returns { unparked: true } when a mark went, false when the phase was not parked.
export function unparkPhase(root, phase) {
  const all = readParked(root);
  const key = String(phase);
  if (!Object.hasOwn(all, key)) return { unparked: false };
  delete all[key];
  writeJsonAtomic(parkedFile(root), all);
  return { unparked: true };
}

// v0.11.14 (live run 2026-12-07: `start --only 45` with 45 parked since days before; the supervisor then called it a
// dependency loop): turbo-run start's warning when every unfinished phase of its range (the milestone without one) is
// parked, so the supervisor would start none of them; null otherwise. parked: readParked's record.
export function allParkedWarning(phases, parked, range = null) {
  const left = (phases ?? []).filter((p) => inRange(p.number, range) && !isFinished(p)).map((p) => String(p.number));
  if (!left.length || !left.every((n) => Object.hasOwn(parked ?? {}, n))) return null;
  const what = range ? `phases ${rangeLabel(range)}` : 'the milestone';
  return `warn every unfinished phase of ${what} is parked (${left.join(', ')}): the supervisor starts none of them; take one back first: ${left.slice(0, 3).map((n) => `turbo-run park ${n} --undo`).join(', ')}`;
}

// turbo-run start's side of it: GSD's phase list is read only when something is parked, from turbo-run brief's cache
// first (lib/brief.mjs), else by loadPhases (GSD, seconds); a list that cannot be read warns of nothing. -> line | null
export function startParkedWarning(root, range, { loadPhases }) {
  let parked;
  try {
    parked = readParked(root);
  } catch {
    return null;
  }
  if (!Object.keys(parked).length) return null;
  let phases = readPhasesCache(runDir(root), phasesKey(root))?.phases;
  if (!phases) {
    try {
      phases = loadPhases();
    } catch {
      return null;
    }
  }
  return allParkedWarning(phases, parked, range);
}

// Hunt of 2026-12-24: park, note and resume took any number and said that it was done. Null when the project has the
// phase, turbo has a lane or a record of it, or nobody can tell (GSD does not list the phases); else the words of the
// refusal. GSD is asked only for a number that none of these names: its list may take seconds. loadPhases() → its phases.
export function noSuchPhase(root, phase, { loadPhases }) {
  if (readLaneStatus(root, phase) || supervisorLanes(readJson(path.join(runDir(root), 'supervisor.json'), null)).some((l) => l.phase !== null && normalizePhaseId(l.phase) === phase)) return null;
  try {
    if (findPhaseDir(root, phase)) return null;
    if (parseRoadmapPhases(fs.readFileSync(path.join(root, '.planning', 'ROADMAP.md'), 'utf8')).some((p) => p.number === phase)) return null;
  } catch {
    // no roadmap or no phase directories: GSD decides
  }
  let phases = readPhasesCache(runDir(root), phasesKey(root))?.phases;
  try {
    phases ??= loadPhases();
  } catch {
    return null;
  }
  if (!phases?.length || phases.some((p) => normalizePhaseId(String(p.number)) === phase)) return null;
  const open = phases.filter((p) => !p.complete && !p.closed).map((p) => p.number);
  return `there is no phase ${phase} in this milestone (${open.length ? `open: ${open.join(', ')}` : 'every phase is closed'}); nothing was done`;
}

// The note a phase gets when it starts while a phase it depends on is parked: information for its planning, in the
// project's language.
export function parkedNote(parked, lang = 'en') {
  const list = parked.map(String).join(', ');
  if (parked.length > 1) {
    return lang === 'ru'
      ? `Фазы ${list} отложены владельцем: они ждут его и ещё не влиты в основную ветку. Эта фаза начата без них. Не рассчитывайте, что их работа уже есть в коде; то, что без них не сделать, планируйте последним, за вопросом владельцу.`
      : `Phases ${list} are parked by the owner: they wait for the owner and are not merged yet. This phase started without them. Do not count on their work being in the code; plan what cannot be done without them last, behind a question to the owner.`;
  }
  return lang === 'ru'
    ? `Фаза ${list} отложена владельцем: она ждёт его и ещё не влита в основную ветку. Эта фаза начата без неё. Не рассчитывайте, что её работа уже есть в коде; то, что без неё не сделать, планируйте последним, за вопросом владельцу.`
    : `Phase ${list} is parked by the owner: it waits for the owner and is not merged yet. This phase started without it. Do not count on its work being in the code; plan what cannot be done without it last, behind a question to the owner.`;
}
