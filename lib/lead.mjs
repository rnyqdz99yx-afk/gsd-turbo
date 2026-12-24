import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agreed } from './agreed.mjs';
import { agreedHere, loadConfig, readConfigFile } from './config.mjs';
import { dirKey, ownCoreWaits, runDir, slotRecordFile, stateRoot, turboDir } from './paths.mjs';
import { readJson } from './fsx.mjs';

// v0.13.0, the way of working `full` (config key lead): the user's own Claude Code session leads the project, runs every
// turbo command itself, and the user writes plain words and clicks answers. Whatever a person reads then (cards,
// refusals, Telegram, the pane, status) names no turbo command and no window to open: it says what is needed and that
// Claude does the rest in the project's chat. test/lead-texts.test.mjs walks those texts in both languages. A config of
// loadConfig names it only where somebody agreed to it on this computer (lib/config.mjs asAgreed).
export const leads = (config) => config?.lead === true;

// The user's leave for Claude to put the project on a server without asking each time (way_deploy, beside the way): only
// their yes to the way full writes it, and without it the leading session asks before each deploy.
export const deploysItself = (config) => leads(config) && config.way_deploy === true;

// Whether the project at root is led so. A lane's slot asks its main checkout: the switch is about the person there, and
// a slot's copy of the config is as old as its job. A config that cannot be read is told where the run loads it.
export function leadsAt(root, env = process.env) {
  try {
    return leads(loadConfig(stateRoot(root, env)));
  } catch {
    return false;
  }
}

// A table of words with the lead mode's own laid over it, one level deep for a group of words.
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const overlay = (base, over) => Object.fromEntries(Object.entries({ ...base, ...over }).map(([k, v]) => [k, isObj(v) && isObj(base[k]) ? { ...base[k], ...v } : v]));

// A recorded text that a person reads there (why a lane stopped, why a slot is refused) without its parts that name a
// command: turbo writes such a reason for whoever acts on it, and that is Claude now. The record itself keeps every word.
const COMMAND = /\/(?:turbo|gsd)-[a-z]|\bturbo-run\b|\bclaude (?:attach|stop|--resume)\b|&& claude\b/;
export function withoutCommands(text) {
  const s = String(text ?? '').replace(/\s*\([^()]*\)/g, (p) => (COMMAND.test(p) ? '' : p));
  if (!COMMAND.test(s)) return s;
  return s.split(/(?<=[;:.,])\s+/).filter((p) => !COMMAND.test(p)).join(' ').replace(/[\s;:,]+$/, '');
}

const TURBO_RUN = fileURLToPath(new URL('../bin/turbo-run.mjs', import.meta.url));

// The one place that calls the journal of the leading session (turbo-run journal where | show) -> its text, '' when
// there is none to show (no journal yet, a failure). run: a stand-in's spawnSync.
export function journalText(root, what, { run = spawnSync, env = process.env } = {}) {
  try {
    const r = run(process.execPath, [TURBO_RUN, 'journal', what, '--project', root], { cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    const text = r?.status === 0 ? String(r.stdout ?? '').trim() : '';
    return /^journal: none yet\b/.test(text) ? '' : text;
  } catch {
    return '';
  }
}

// Where the journal lies or will lie, as `journal where` prints it -> { file (from the project when it lies there), inGit,
// outside }, or null when it does not say.
export function journalPlace(root, deps = {}) {
  const text = journalText(root, 'where', deps);
  const file = /^journal: (.+)$/m.exec(text)?.[1].trim();
  if (!file) return null;
  const rel = path.relative(root, file).replace(/\\/g, '/');
  const outside = rel.startsWith('../') || path.isAbsolute(rel);
  return { file: outside ? file : rel, inGit: /^in git: yes\b/m.test(text), outside };
}

// What a person on this computer has to say yes to before turbo does anything in the project: 'lead', when its config says
// that Claude leads it and nobody here agreed to that (a clone, another person's computer): the screen; 'work', when nobody
// here agreed to turbo working in it at all (v0.13.3): one question (turbo-run config agree); null when nothing is open.
export function asks(root) {
  let lead = false;
  try {
    lead = readConfigFile(root)?.lead === true;
  } catch { /* a config that cannot be read: the command says so itself */ }
  if (lead && agreedHere(root) === null) return 'lead';
  return agreed(root) ? null : 'work';
}
// Whether that is about something the project came with, its settings or its own copy of GSD: a project turbo has never been
// set up in has nothing to show, and its set-up is the yes.
export const asksHere = (root) => asks(root) !== null && (fs.existsSync(path.join(turboDir(root), 'config.json')) || ownCoreWaits(root));

// A project set up before v0.13.0 keeps its way and hears once that there is a new one (lib/lead-offer.mjs NEW_WAY): its
// config has no key lead, and no mark in run/ says that it was told. Only where turbo ran already (run/ is there).
const toldFile = (root) => path.join(runDir(root), 'full-told.json');
export function untoldOfFull(root) {
  try {
    const raw = readConfigFile(root);
    return raw !== null && raw.lead === undefined && fs.existsSync(runDir(root)) && !fs.existsSync(toldFile(root));
  } catch {
    return false;
  }
}
export function toldOfFull(root) {
  try {
    if (fs.existsSync(runDir(root))) fs.writeFileSync(toldFile(root), `${JSON.stringify({ at: new Date().toISOString() })}\n`);
  } catch { /* told again next time */ }
}

// The led project whose slots lie right in dir, or null: a session opened there by mistake is sent to it.
export function slotsFolderOf(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => /^lane-[1-9]\d*$/.test(n));
  } catch {
    return null;
  }
  for (const n of names) {
    const rec = readJson(slotRecordFile(path.join(dir, n)), null);
    if (typeof rec?.control === 'string' && rec.control && dirKey(rec.control) !== dirKey(dir) && leadsAt(rec.control)) return path.resolve(rec.control);
  }
  return null;
}
