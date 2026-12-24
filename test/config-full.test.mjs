import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runConfigCommand } from '../lib/cli-config.mjs';
import { leavePlan, leaveUndo, leaveWords, writeLeave } from '../lib/claude-settings.mjs';
import { DEFAULTS, deepMerge, initConfig, leadSetting } from '../lib/config.mjs';
import { journalPlace, journalText, leads, leadsAt } from '../lib/lead.mjs';
import { createGit } from '../lib/push.mjs';
import { setupSlots, slotsDir } from '../lib/slots.mjs';
import { agree } from './helpers/agree.mjs';
import { ISOLATED, fakeSlot, gitIn, mainProject, slotFixture } from './helpers/slots.mjs';
import { tmpDir } from './helpers/tmp.mjs';

// v0.13.0, the way full: what `config apply full` shows before the yes and writes after it. The project's own Claude Code
// settings file is somebody's: merged, never replaced; refused when it cannot be read; the way back is always said.
const REL = '.claude/settings.local.json';
const gh = () => { throw Object.assign(new Error('no gh'), { unavailable: true }); };
function project({ ignore = ['node_modules'], config = {}, settings = null } = {}) {
  const p = mainProject({ ignore });
  fs.writeFileSync(path.join(p.root, '.planning', 'turbo', 'config.json'), `${JSON.stringify(config, null, 2)}\n`);
  gitIn(p.root, 'commit', '-qam', 'config');
  const file = path.join(p.root, ...REL.split('/'));
  if (settings !== null) p.write(REL, settings);
  agree(p.root, { lead: config.lead === true, deploy: config.way_deploy === true });
  const git = createGit(p.root, { env: { ...ISOLATED, LC_ALL: 'C' } });
  const run = (args, deps = {}) => {
    const out = [];
    const err = [];
    const code = runConfigCommand(args, { root: p.root, out: (l) => out.push(l), err: (l) => err.push(l), env: ISOLATED, deps: { git, gh, journal: () => null, ...deps } });
    return { code, out: out.join('\n'), err: err.join('\n') };
  };
  return { ...p, git, file, run, dir: slotsDir(p.root, DEFAULTS), config: () => JSON.parse(fs.readFileSync(path.join(p.root, '.planning', 'turbo', 'config.json'), 'utf8')), settings: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}

test('config apply full: the preview says what is agreed to, the folder and the way back included, and writes nothing; the yes writes both files, and git sees neither a new file nor a path of this machine', () => {
  const p = project({ config: { lang: 'ru' } });
  const dry = p.run(['apply', 'full', '--dry-run'], { journal: () => ({ file: '.planning/CONTROLLER-JOURNAL.md', inGit: true, outside: false }) });
  assert.equal(dry.code, 0, dry.err);
  for (const re of [/lead: false → true/, /все команды turbo Claude выполняет сам/, /Claude каждый раз спрашивает вас/, /он лежит в проекте \(\.planning\/CONTROLLER-JOURNAL\.md\) и попадает в git/, /добавится папка с рабочими копиями turbo, .*\. Тогда шаг, которому нужны вы, пройдёт в этом чате.*чтобы вернуть как было, скажите Claude/, /туда уходит вся ветка этой папки \(main\)/]) assert.match(dry.out, re);
  assert.match(p.run(['apply', 'full', '--deploy', '--dry-run']).out, /с резервной копией до выкладки/);
  assert.ok(dry.out.includes(p.dir));
  assert.ok(!fs.existsSync(p.file));
  assert.equal(p.config().lead, undefined);
  const yes = p.run(['apply', 'full', '--yes']);
  assert.equal(yes.code, 0, yes.err);
  assert.deepEqual(p.settings(), { permissions: { additionalDirectories: [p.dir] } });
  assert.ok(fs.statSync(p.dir).isDirectory(), 'the folder it names is there');
  assert.deepEqual([p.config().lead, p.config().way], [true, 'full']);
  assert.match(yes.out, /written: .*settings\.local\.json \(.*\)\. To take it back: remove that folder from permissions\.additionalDirectories in the file/);
  // a file git does not ignore would hold up the next start
  assert.equal(gitIn(p.root, 'status', '--porcelain'), ' M .planning/turbo/config.json');
  // again: nothing to add twice, and nothing left to agree to about the folder
  const again = JSON.parse(p.run(['apply', 'full', '--yes', '--json']).out);
  assert.deepEqual([again.applied, again.folder.state, again.folder.applied], [false, 'has', false]);
  assert.deepEqual(p.settings().permissions.additionalDirectories, [p.dir]);
  assert.ok(!again.notes.some((n) => n.includes('settings.local.json')));
});

test('an existing settings file is merged: every key, the order, the indentation, the line ends and the byte order mark stay', () => {
  const text = '\uFEFF{\r\n\t"env": { "A": "1" },\r\n\t"permissions": {\r\n\t\t"allow": ["Bash(npm test)"],\r\n\t\t"additionalDirectories": ["../docs"]\r\n\t},\r\n\t"model": "x"\r\n}';
  const p = project({ settings: text });
  assert.equal(p.run(['apply', 'full', '--yes']).code, 0);
  const now = fs.readFileSync(p.file, 'utf8');
  assert.ok(now.startsWith('\uFEFF{\r\n\t"env"') && now.endsWith('}') && !/[^\r]\n/.test(now), JSON.stringify(now));
  assert.deepEqual(JSON.parse(now.slice(1)), { env: { A: '1' }, permissions: { allow: ['Bash(npm test)'], additionalDirectories: ['../docs', p.dir] }, model: 'x' });
  assert.deepEqual(Object.keys(JSON.parse(now.slice(1))), ['env', 'permissions', 'model']);
  // a folder above the slots, a relative one too, is leave enough
  const up = project({ settings: JSON.stringify({ permissions: { additionalDirectories: ['..'] } }) });
  const before = fs.readFileSync(up.file, 'utf8');
  assert.equal(JSON.parse(up.run(['apply', 'full', '--yes', '--json']).out).folder.state, 'has');
  assert.equal(fs.readFileSync(up.file, 'utf8'), before);
});

test('a settings file turbo cannot read is refused whole: nothing is written, the config included; --no-folder applies the rest and leaves the file alone', () => {
  for (const [settings, why] of [['{ "permissions": { }, // mine\n}', /is not valid JSON/], ['[]', /holds no JSON object/], ['{ "permissions": { "additionalDirectories": "../x" } }', /additionalDirectories is no list/]]) {
    const p = project({ settings });
    const dry = p.run(['apply', 'full', '--dry-run']);
    assert.equal(dry.code, 0);
    assert.match(dry.out, /The settings file of Claude Code .* is left alone until it is mended: /);
    assert.deepEqual(JSON.parse(p.run(['offer', '--json']).out).options[0].apply, ['full', '--without', 'github', '--deploy', '--no-folder']);
    const yes = p.run(['apply', 'full', '--yes']);
    assert.equal(yes.code, 1);
    assert.match(yes.err, why);
    assert.match(yes.err, /^refused: .*nothing was written: mend the file, or add --no-folder/);
    assert.equal(p.config().lead, undefined);
    const rest = p.run(['apply', 'full', '--no-folder', '--yes', '--json']);
    assert.equal(rest.code, 0, rest.err);
    assert.equal(p.config().lead, true);
    assert.equal(fs.readFileSync(p.file, 'utf8'), settings);
    const j = JSON.parse(rest.out);
    assert.deepEqual([j.folder.state, j.folder.applied], ['left', false]);
    assert.ok(j.notes.some((n) => /stays as it is: when a step needs you, Claude Code will ask you to allow the work in /.test(n)));
  }
});

test('a settings file in git gets no path of this machine; a config that cannot be written takes the folder back; a lane in this checkout needs none', () => {
  const p = project({ settings: '{}\n' });
  gitIn(p.root, 'add', '-f', REL);
  gitIn(p.root, 'commit', '-qm', 'settings');
  const j = JSON.parse(p.run(['apply', 'full', '--yes', '--json']).out);
  assert.deepEqual([j.folder.state, j.folder.applied, p.config().lead], ['tracked', false, true]);
  assert.equal(fs.readFileSync(p.file, 'utf8'), '{}\n');
  assert.ok(j.notes.some((n) => /is in git, so turbo writes nothing into it/.test(n)));
  for (const settings of [null, '{"a":1}']) {
    const q = project({ settings });
    const write = (file, text) => {
      if (file.endsWith('config.json')) throw Object.assign(new Error('no'), { code: 'ENOSPC' });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    const r = q.run(['apply', 'full', '--yes'], { write });
    assert.deepEqual([r.code, /config\.json cannot be written \(ENOSPC\); nothing was changed/.test(r.err)], [1, true]);
    assert.equal(fs.existsSync(q.file) ? fs.readFileSync(q.file, 'utf8') : null, settings);
  }
  const c = project({ config: { lanes: { mode: 'checkout' } } });
  const jc = JSON.parse(c.run(['apply', 'full', '--yes', '--json']).out);
  assert.deepEqual([jc.folder.state, fs.existsSync(c.file)], ['none', false]);
});

test('the other ways say nothing of Claude Code\'s settings and write none; leaving full names the folder that stays; a running turbo refuses both files', () => {
  const p = project();
  for (const w of ['orchestrator', 'standard', 'careful']) {
    const j = JSON.parse(p.run(['apply', w, '--dry-run', '--json']).out);
    assert.equal(j.folder, null, w);
    assert.ok(!j.notes.some((n) => /settings\.local|Claude (?:leads|decides)/.test(n)), w);
    assert.equal(p.run(['apply', w, '--deploy', '--dry-run']).code, 2, 'the leave belongs to full');
  }
  const busy = p.run(['apply', 'full', '--yes'], { busy: () => 'turbo runs here' });
  assert.deepEqual([busy.code, fs.existsSync(p.file), p.config().lead], [3, false, undefined]);
  p.run(['apply', 'full', '--yes']);
  const left = JSON.parse(p.run(['apply', 'standard', '--yes', '--json']).out);
  assert.ok(left.notes.some((n) => n.includes(p.dir) && /still lets Claude Code work in .*To take it back/.test(n)));
  assert.deepEqual([p.config().lead, p.settings().permissions.additionalDirectories], [false, [p.dir]]);
});

test('a lane keeps to its own slot: the slot\'s copy of the settings has the leave of the leading session left out, and only that', () => {
  const p = project({ ignore: ['node_modules', REL] });
  const f = slotFixture(p.root, { max: 1 });
  const dir = slotsDir(p.root, f.config);
  p.write(REL, JSON.stringify({ permissions: { allow: ['Bash(ls)'], additionalDirectories: ['../docs', dir] } }));
  const slotSettings = (config) => {
    setupSlots(p.root, config, f.deps);
    return JSON.parse(fs.readFileSync(path.join(dir, 'lane-1', ...REL.split('/')), 'utf8')).permissions;
  };
  assert.deepEqual(slotSettings({ ...f.config, lead: true }), { allow: ['Bash(ls)'], additionalDirectories: ['../docs'] });
  // without lead the file is copied as it is, as before
  assert.deepEqual(slotSettings(f.config), { allow: ['Bash(ls)'], additionalDirectories: ['../docs', dir] });
});

test('lead: a boolean, off by default; a slot asks its main checkout; the journal is asked through one command, a stand-in here', () => {
  assert.equal(leadSetting(DEFAULTS), false);
  assert.equal(leadSetting({ lead: null }), false);
  for (const lead of ['yes', 1, {}]) assert.throws(() => leadSetting({ lead }), /^Error: invalid turbo config lead: must be true or false$/);
  assert.deepEqual([leads({ lead: true }), leads({ lead: 'yes' }), leads(null)], [true, false, false]);
  const { control, slot } = fakeSlot();
  initConfig(control, { lead: true });
  agree(control, { lead: true });
  fs.mkdirSync(path.join(slot, '.planning', 'turbo'), { recursive: true });
  fs.writeFileSync(path.join(slot, '.planning', 'turbo', 'config.json'), '{}');
  assert.deepEqual([leadsAt(control), leadsAt(slot), leadsAt(tmpDir('none'))], [true, true, false]);
  fs.writeFileSync(path.join(control, '.planning', 'turbo', 'config.json'), '{ broken');
  assert.equal(leadsAt(control), false);
  const calls = [];
  const run = (file, args) => {
    calls.push(args.slice(1));
    return { status: 0, stdout: 'session: x\njournal: C:\\j\\CONTROLLER-JOURNAL.md\nexists: no\nin git: yes (commit it with the pause)\n' };
  };
  assert.equal(journalPlace('/p', { run }).inGit, true);
  assert.deepEqual(journalPlace(control, { run: () => ({ status: 0, stdout: `journal: ${path.join(control, '.planning', 'J.md')}\nin git: no (ignored)\n` }) }), { file: '.planning/J.md', inGit: false, outside: false });
  assert.equal(journalPlace(control, { run: () => ({ status: 0, stdout: `journal: ${path.join(slot, 'J.md')}\nin git: no\n` }) }).outside, true);
  assert.deepEqual(calls, [['journal', 'where', '--project', '/p']]);
  assert.equal(journalPlace('/p', { run: () => ({ status: 2, stdout: 'usage' }) }), null);
  assert.equal(journalText('/p', 'show', { run: () => { throw new Error('x'); } }), '');
  assert.equal(journalText('/p', 'show', { run: () => ({ status: 0, stdout: 'journal: none yet (the first turbo-run journal entry creates it)\n' }) }), '');
});

test('the words about the folder in both languages, each with the way back; writeLeave reads the file again before it writes', () => {
  const p = project();
  const plan = leavePlan(p.root, deepMerge(structuredClone(DEFAULTS), {}), { git: p.git });
  assert.equal(plan.state, 'add');
  for (const lang of ['en', 'ru']) {
    const w = leaveWords(plan, lang);
    assert.ok(w.includes(p.dir) && w.includes(REL) && /Claude$/.test(w), lang);
    assert.ok(leaveUndo(plan, lang).includes('permissions.additionalDirectories'), 'by hand, said once it is written');
    assert.doesNotMatch(w.replaceAll(p.dir, ''), /\/turbo-|turbo-run/); // the test's own folder may be called /tmp/turbo-…
  }
  p.write(REL, '{ "model": "y" }');
  writeLeave(p.root, plan, { git: p.git });
  assert.deepEqual(p.settings(), { model: 'y', permissions: { additionalDirectories: [p.dir] } });
  p.write(REL, '{ broken');
  assert.throws(() => writeLeave(p.root, plan, { git: p.git }), /not valid JSON/);
  assert.equal(fs.readFileSync(p.file, 'utf8'), '{ broken');
});

test('config folder: the leave alone, also while a run goes, for a led project only; refused where the file cannot take it', () => {
  const p = project({ config: { lead: true, way: 'full', max_lanes: 2 }, settings: '{ "model": "y" }' });
  const before = JSON.stringify(p.config());
  assert.deepEqual([p.run(['folder', '--dry-run']).code, p.run(['folder']).code, p.settings()], [0, 1, { model: 'y' }]);
  const r = JSON.parse(p.run(['folder', '--yes', '--json'], { busy: () => 'turbo runs here' }).out);
  assert.deepEqual([r.state, r.applied, r.dir, p.settings()], ['add', true, p.dir, { model: 'y', permissions: { additionalDirectories: [p.dir] } }]);
  assert.match(r.undo, /^To take it back: remove that folder from permissions\.additionalDirectories/);
  assert.equal(JSON.stringify(p.config()), before, 'no setting of turbo changes');
  assert.match(p.run(['folder', '--yes']).out, /^nothing to add: .* names .* already$/);
  p.write(REL, '{ broken');
  assert.deepEqual([p.run(['folder', '--yes']).code, fs.readFileSync(p.file, 'utf8')], [1, '{ broken']);
  assert.equal(project().run(['folder', '--yes']).code, 1);
});

test('config offer: the screen of the first run in the project\'s language, read-only; GitHub is offered only where nothing stops it; the choice applied is what it said', () => {
  const p = project({ config: { lang: 'ru' } });
  const read = () => JSON.parse(p.run(['offer', '--json']).out);
  const none = read();
  assert.match(none.say.find((l) => l.startsWith('- GitHub')), /у проекта ещё нет адреса на GitHub/);
  assert.match(none.checks.find((c) => c.code === 'no-remote').detail, /make an empty PRIVATE repository/);
  assert.deepEqual(none.options.map((o) => o.label), ['Да, работаем так (рекомендуется)', 'Другой способ']);
  assert.ok(none.say.some((l) => l.includes(p.dir) && l.includes(REL)));
  assert.ok(none.checks.some((c) => c.code === 'no-remote' && c.stops));
  // an address, but the branch is not there; then it is
  const origin = tmpDir('origin');
  gitIn(origin, 'init', '-q', '--bare', '-b', 'main');
  gitIn(p.root, 'remote', 'add', 'origin', origin);
  assert.match(read().say.find((l) => l.startsWith('- GitHub')), /ещё нет на GitHub/);
  gitIn(p.root, 'push', '-q', 'origin', 'main');
  const on = read();
  assert.match(on.say.find((l) => l.startsWith('- GitHub')), /Открытый ли это репозиторий, узнать не удалось/);
  assert.match(JSON.parse(p.run(['offer', '--json'], { visibility: () => 'PUBLIC' }).out).say.find((l) => l.startsWith('- GitHub')), /ОТКРЫТЫЙ/);
  assert.deepEqual(on.options.map((o) => o.apply), [['full', '--with', 'github', '--deploy'], ['full', '--without', 'github', '--deploy'], null]);
  assert.ok(!fs.existsSync(p.file) && p.config().lead === undefined, 'a look writes nothing');
  assert.match(p.run(['offer']).out, /^Дальше этот проект ведёт Claude\. Что он делает сам:\n- Один чат: [\s\S]*\nРаботаем так\?\n {2}Да, работаем так \(рекомендуется\): /);
  assert.equal(p.run(['apply', ...on.options[0].apply, '--yes']).code, 0);
  const c = p.config();
  assert.deepEqual([c.lead, c.way, c.way_deploy, c.push.mode, p.settings().permissions.additionalDirectories], [true, 'full', true, 'after-phase', [p.dir]]);
  assert.deepEqual([p.run(['offer', '--yes']).code, runConfigCommand(['offer'], { root: tmpDir('bare'), err: () => {}, out: () => {} })], [2, 1]);
});

test('config offer in a project with settings of its own: the changes it does not name otherwise, and phases that may deploy by themselves today', () => {
  const p = project({ config: { lang: 'ru', max_lanes: 1, build: { enabled: false }, autonomy: 'max' } });
  const o = JSON.parse(p.run(['offer', '--json']).out);
  assert.match(o.say[0], /^Сначала: сейчас фазы этого проекта могут сами выложить его на сервер/);
  assert.ok(o.say.some((l) => /^Ещё в этом проекте изменится: .*фаз одновременно 3, а не 1; .*несколько сессий сразу/.test(l)), JSON.stringify(o.say));
  assert.deepEqual(o.options[0].apply, ['full', '--without', 'github', '--deploy', '--without', 'decide']);
  assert.equal(p.run(['apply', ...o.options[0].apply, '--yes']).code, 0);
  assert.deepEqual([p.config().autonomy, p.config().way_toggles.decide, p.config().max_lanes], ['standard', false, 3]);
});
