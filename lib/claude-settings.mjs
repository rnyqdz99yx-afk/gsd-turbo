import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureDir, jsonInForm, writeTextAtomic } from './fsx.mjs';
import { dirKey, writeExcludeBlock } from './paths.mjs';
import { SETTINGS_LOCAL, slotsDir } from './slots.mjs';

// v0.13.0, the way full: a phase's live sitting runs in its lane's slot, another folder than the one the leading session
// is open in. Claude Code lets a session work in a folder named by permissions.additionalDirectories of its settings; the
// project's own file for this person is .claude/settings.local.json. `turbo-run config apply full` names the slots folder
// there, after the user's yes. Everything else in the file is the user's and stays as it is.
const KEY = 'permissions.additionalDirectories';
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const errLine = (err) => String(err?.message ?? err).split(/\r?\n/)[0];
const fileOf = (root) => path.join(root, ...SETTINGS_LOCAL.split('/'));

// The file's text and its content -> { text, data }, text null without a file; { why } when turbo must not write it.
function readSettings(root) {
  let text;
  try {
    text = fs.readFileSync(fileOf(root), 'utf8');
  } catch (err) {
    return err.code === 'ENOENT' ? { text: null, data: {} } : { why: `it cannot be read (${err.code || errLine(err)})` };
  }
  let data;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return { why: 'it is not valid JSON' };
  }
  if (!isObj(data)) return { why: 'it holds no JSON object' };
  if (data.permissions !== undefined && !isObj(data.permissions)) return { why: 'its permissions are no JSON object' };
  if (data.permissions?.additionalDirectories !== undefined && !Array.isArray(data.permissions.additionalDirectories)) return { why: `its ${KEY} is no list` };
  return { text, data };
}

// Whether an entry of the list names dir or a folder above it (a relative one counts from the project, ~ is the home).
function covers(root, entry, dir) {
  if (typeof entry !== 'string' || !entry.trim()) return false;
  const e = entry.trim();
  const at = dirKey(/^~(?=$|[\\/])/.test(e) ? path.join(os.homedir(), e.slice(1)) : path.resolve(root, e));
  const key = dirKey(dir);
  return key === at || key.startsWith(at.endsWith('/') ? at : `${at}/`);
}

// What the leave of the leading session needs here -> { state, dir, file, why }. state: none (lanes.mode checkout: a
// sitting runs in the project folder itself), has (the file names the folder already), add, tracked (the file is in git:
// a path of this machine must not go there), invalid (turbo does not write it; why). git: lib/push.mjs createGit's.
export function leavePlan(root, config, { git } = {}) {
  const file = fileOf(root);
  if (config?.lanes?.mode === 'checkout') return { state: 'none', dir: null, file, why: null };
  const dir = slotsDir(root, config);
  const plan = (state, why = null) => ({ state, dir, file, why });
  const r = readSettings(root);
  if (r.why) return plan('invalid', r.why);
  if ((r.data.permissions?.additionalDirectories ?? []).some((e) => covers(root, e, dir))) return plan('has');
  try {
    git?.(['ls-files', '--error-unmatch', '--', SETTINGS_LOCAL]);
    if (git) return plan('tracked');
  } catch { /* not in git, or git does not answer: the file is this machine's */ }
  return plan('add');
}

const EXCLUDE_BEGIN = '# gsd-turbo: Claude Code settings of this machine: begin';
const EXCLUDE_END = '# gsd-turbo: Claude Code settings of this machine: end';
// Claude Code keeps the file out of git when it makes it itself; one that turbo makes gets a line in .git/info/exclude,
// or it would show as a change of the project and hold up the next start.
function keepOutOfGit(root, git) {
  try {
    git(['check-ignore', '-q', '--', SETTINGS_LOCAL]);
  } catch (err) {
    if (err?.status !== 1) return;
    try {
      const file = path.resolve(root, String(git(['rev-parse', '--git-path', 'info/exclude'])).trim());
      const prefix = String(git(['rev-parse', '--show-prefix'])).trim();
      writeExcludeBlock(file, EXCLUDE_BEGIN, EXCLUDE_END, [`/${prefix}${SETTINGS_LOCAL}`]);
    } catch { /* git status then shows the file: seen, never lost */ }
  }
}

// Adds plan.dir to the file as it is now -> takeBack(), which puts the file back as it was. Throws, with nothing
// written, when the file cannot take it.
export function writeLeave(root, plan, { git, write = writeTextAtomic } = {}) {
  const now = readSettings(root);
  if (now.why) throw new Error(`${SETTINGS_LOCAL}: ${now.why}`);
  const list = now.data.permissions?.additionalDirectories ?? [];
  const next = { ...now.data, permissions: { ...now.data.permissions, additionalDirectories: [...list, plan.dir] } };
  // a link stays one: the file it names is written
  const target = now.text === null ? plan.file : fs.realpathSync(plan.file);
  // the slots are built at the first start; a folder that is not there yet when Claude Code reads its settings may count
  // for nothing until it reads them again
  ensureDir(plan.dir);
  write(target, jsonInForm(now.text ?? '', next));
  if (git) keepOutOfGit(root, git);
  return () => (now.text === null ? fs.rmSync(target, { force: true }) : write(target, now.text));
}

// The plan in words, for the preview ('' when there is nothing to say); how to take it back by hand is leaveUndo's, said
// once it is written. skip: the user does not want the file touched.
export function leaveWords(plan, lang = 'en', { skip = false } = {}) {
  const ru = lang === 'ru';
  if (!plan || plan.state === 'none' || plan.state === 'has') return '';
  const asks = ru
    ? `когда какому-то шагу понадобитесь вы, Claude Code спросит у вас разрешение работать в папке ${plan.dir}`
    : `when a step needs you, Claude Code will ask you to allow the work in ${plan.dir}`;
  if (skip) return ru ? `файл настроек Claude Code этого проекта (${SETTINGS_LOCAL}) не меняется: ${asks}` : `the settings file of Claude Code for this project (${SETTINGS_LOCAL}) stays as it is: ${asks}`;
  if (plan.state === 'tracked') return ru ? `файл настроек Claude Code этого проекта (${SETTINGS_LOCAL}) хранится в git, поэтому turbo ничего в него не пишет: ${asks}` : `the settings file of Claude Code for this project (${SETTINGS_LOCAL}) is in git, so turbo writes nothing into it: ${asks}`;
  if (plan.state === 'invalid') return ru ? `файл настроек Claude Code этого проекта (${SETTINGS_LOCAL}) turbo не меняет, пока он не исправлен: ${RU_WHY[plan.why] ?? plan.why}` : `the settings file of Claude Code for this project (${SETTINGS_LOCAL}) is left alone until it is mended: ${plan.why}`;
  return ru
    ? `настройки Claude Code этого проекта (${SETTINGS_LOCAL}): добавится папка с рабочими копиями turbo, ${plan.dir}. Тогда шаг, которому нужны вы, пройдёт в этом чате. Остальное в файле останется, в git он не попадёт; чтобы вернуть как было, скажите Claude`
    : `Claude Code's settings of this project (${SETTINGS_LOCAL}) get the folder with turbo's working copies, ${plan.dir}. A step that needs you is then done in this chat. Everything else in the file stays, it does not go to git; to take it back, tell Claude`;
}
const RU_WHY = {
  'it is not valid JSON': 'это не правильный JSON', 'it holds no JSON object': 'в нём нет объекта JSON', 'its permissions are no JSON object': 'permissions в нём не объект JSON', [`its ${KEY} is no list`]: `${KEY} в нём не список`,
};
export const leaveUndo = (plan, lang = 'en') => (lang === 'ru' ? `Вернуть как было: убрать эту папку из ${KEY} в этом файле (или попросить об этом Claude)` : `To take it back: remove that folder from ${KEY} in the file (or ask Claude to)`);
