import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { stateRoot } from './paths.mjs';

// v0.12.3, the way of working `full` (config key lead): the user's own Claude Code session leads the project, runs every
// turbo command itself, and the user writes plain words and clicks answers. Whatever a person reads then (cards,
// refusals, Telegram, the pane, status) names no turbo command and no window to open: it says what is needed and that
// Claude does the rest in the project's chat. test/lead-texts.test.mjs walks those texts in both languages.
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

const TURBO_RUN = fileURLToPath(new URL('../bin/turbo-run.mjs', import.meta.url));

// The one place that calls the journal of the leading session (turbo-run journal where | show) -> its text, '' when
// there is none to show (no journal yet, a failure). run: a stand-in's spawnSync.
export function journalText(root, what, { run = spawnSync, env = process.env } = {}) {
  try {
    const r = run(process.execPath, [TURBO_RUN, 'journal', what, '--project', root], { cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    return r?.status === 0 ? String(r.stdout ?? '').trim() : '';
  } catch {
    return '';
  }
}

// Where the journal lies or will lie, as `journal where` prints it -> { file, inGit }, or null when it does not say.
export function journalPlace(root, deps = {}) {
  const text = journalText(root, 'where', deps);
  const file = /^journal: (.+)$/m.exec(text)?.[1].trim();
  return file ? { file, inGit: /^in git: yes\b/m.test(text) } : null;
}
