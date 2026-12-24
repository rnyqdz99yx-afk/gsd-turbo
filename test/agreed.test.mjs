import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { agree } from './helpers/agree.mjs';
import { CONFIG, RUN, cli, newHome, put, theirs } from './helpers/clone.mjs';
import { fakeSlot, gitIn } from './helpers/slots.mjs';
import { tmpDir } from './helpers/tmp.mjs';
import { agreeHere, agreeToWork, agreed, agreedHere, disagreeHere, settleYes, trackedRecords, yesFile } from '../lib/agreed.mjs';
import { FLAGS, NEEDS_YES } from '../lib/cli-flags.mjs';
import { loadConfig } from '../lib/config.mjs';
import { asks, asksHere } from '../lib/lead.mjs';

// v0.13.3: turbo works in a project only where somebody on this computer agreed to it. The yes lies outside the
// project; a project turbo ran in before that counts as agreed without a question; nothing a clone brings does.
const WINDOWS = process.platform === 'win32';

test('the yes is one file outside the project, for the folder\'s real path: a link to it has it, a copy elsewhere has none, a damaged one is none', () => {
  const env = newHome();
  const { root } = theirs();
  assert.deepEqual([agreed(root, env), agreedHere(root, env)], [false, null]);
  agreeToWork(root, env);
  assert.deepEqual([agreed(root, env), agreedHere(root, env)], [true, null], 'to its work, not to being led');
  assert.ok(yesFile(root, env).startsWith(path.join(env.CLAUDE_CONFIG_DIR, 'turbo', 'agreed')));
  assert.equal(gitIn(root, 'status', '--porcelain', '--ignored'), '', 'nothing in the project');
  const link = path.join(tmpDir('link'), 'app');
  fs.symlinkSync(root, link, WINDOWS ? 'junction' : 'dir');
  assert.equal(agreed(link, env), true);
  assert.equal(agreed(root, newHome()), false, 'another Claude home, another person');
  const other = theirs().root;
  fs.copyFileSync(yesFile(root, env), yesFile(other, env));
  assert.equal(agreed(other, env), false, 'a yes names its folder');
  for (const text of ['', '\0\0\0', '[]', '{}', '{ "root": 5 }']) {
    fs.writeFileSync(yesFile(other, env), text);
    assert.equal(agreed(other, env), false, JSON.stringify(text));
  }
});

test('a yes is for the project that was there: another one at the same path has none, a project moved there and back keeps it, and nobody is asked twice', () => {
  const env = newHome();
  const { root } = theirs();
  const hour = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(path.join(root, '.git', 'description'), hour, hour);
  agreeHere(root, { deploy: true, env });
  const away = path.join(tmpDir('away'), 'app');
  fs.renameSync(root, away);
  const other = theirs();
  gitIn(path.dirname(root), 'clone', '-q', other.source.root, root);
  assert.deepEqual([agreedHere(root, env), cli(root, ['status', '--json'], env).out.includes('"asks": "work"')], [null, true]);
  assert.match(cli(root, ['start'], env).err, /^nothing was started: nobody has agreed on this computer yet/);
  // one that is older than the yes, moved in
  const old = theirs().root;
  const before = new Date(Date.now() - 48 * 3600 * 1000);
  fs.utimesSync(path.join(old, '.git', 'description'), before, before);
  fs.renameSync(root, path.join(tmpDir('away'), 'other'));
  fs.renameSync(old, root);
  assert.equal(agreedHere(root, env), null);
  fs.renameSync(root, path.join(tmpDir('away'), 'old'));
  fs.renameSync(away, root);
  assert.deepEqual(agreedHere(root, env), { deploy: true }, 'back again');

  // dates a clock that was wrong left: the one question, then never again
  const b = theirs().root;
  const ahead = new Date(Date.now() + 400 * 24 * 3600 * 1000);
  fs.utimesSync(path.join(b, '.git', 'description'), ahead, ahead);
  assert.equal(agreed(b, env), false);
  agreeToWork(b, env);
  for (let i = 0; i < 2; i++) assert.equal(JSON.parse(cli(b, ['status', '--json'], env).out).asks, undefined);
  // a copy that got new dates: once more
  fs.utimesSync(path.join(b, '.git', 'description'), before, before);
  assert.equal(JSON.parse(cli(b, ['status', '--json'], env).out).asks, 'work');
  assert.equal(cli(b, ['config', 'agree', '--yes'], env).code, 0);
  assert.equal(JSON.parse(cli(b, ['status', '--json'], env).out).asks, undefined);
});

test('who leads, and whether they deploy, is said with the yes and taken back alone', () => {
  const env = newHome();
  const { root } = theirs();
  agreeHere(root, { deploy: true, env });
  assert.deepEqual(agreedHere(root, env), { deploy: true });
  agreeToWork(root, env);
  assert.deepEqual(agreedHere(root, env), { deploy: true }, 'a yes to the work leaves the rest');
  disagreeHere(root, env);
  assert.deepEqual([agreedHere(root, env), agreed(root, env)], [null, true]);
});

test('a project that Claude leads keeps its leader when its folder is renamed, and with another Claude home; taken back, it is gone everywhere', () => {
  const env = newHome();
  const { root } = theirs({ core: false, config: { lead: true, way_deploy: true, notify: { desktop: false } } });
  assert.equal(cli(root, ['config', 'apply', 'full', '--without', 'github', '--deploy', '--no-folder', '--yes'], env).code, 0);
  assert.equal(gitIn(root, 'status', '--porcelain', '--', '.planning/turbo/run'), '');
  const leads = (at, e) => /YOU LEAD THIS PROJECT[\s\S]*Deploys are yours/.test(cli(at, ['brief', '--session-start'], e).out);
  assert.deepEqual([leads(root, env), leads(root, newHome())], [true, true]);
  const moved = path.join(tmpDir('moved'), 'renamed');
  fs.renameSync(root, moved);
  assert.deepEqual([leads(moved, env), asks(moved)], [true, null]);
  assert.deepEqual(agreedHere(moved, env), { deploy: true });
  disagreeHere(moved, env);
  assert.deepEqual([agreedHere(moved, env), agreedHere(moved, newHome())], [null, null]);
});

test('a project turbo ran in before counts as agreed, with the old yes to being led; the first command writes it down without a word', () => {
  for (const [name, text, lead] of [['supervisor.json', '{"pid":null}', null], ['build-p3.json', '{}', null], ['phase-p3.json', '{}', null], ['lead.json', '{"deploy":true}', { deploy: true }], ['lead.json', '{"deploy":false}', { deploy: false }]]) {
    const env = newHome();
    const { root } = theirs({ config: { ...CONFIG, lead: lead !== null, way_deploy: true } });
    const file = put(root, `${RUN}/${name}`, text);
    assert.deepEqual([agreed(root, env), agreedHere(root, env)], [true, lead], name);
    assert.ok(!fs.existsSync(yesFile(root, env)), 'a look of the library writes nothing');
    const r = cli(root, ['brief'], env);
    assert.equal(r.code, 0, r.err);
    assert.doesNotMatch(r.out + r.err, /agreed/);
    // once written, the traces are not needed any more
    fs.renameSync(file, `${file}.gone`);
    assert.deepEqual([agreed(root, { ...env }), agreedHere(root, env)], [true, lead], name);
    assert.ok(fs.existsSync(yesFile(root, env)));
    // the page a session starts with is the one it was
    if (lead) assert.match(cli(root, ['brief', '--session-start'], env).out, lead.deploy ? /YOU LEAD THIS PROJECT[\s\S]*Deploys are yours/ : /YOU LEAD THIS PROJECT[\s\S]*Ask the owner before each deploy/);
  }
  // what a look, a stop or a note leaves proves nothing
  const env = newHome();
  const { root } = theirs();
  for (const n of ['brief-phases.json', 'closed-phases.json', 'full-told.json', 'owner-stop.json', 'p1.json', 'away.json', 'p1-questions.json']) put(root, `${RUN}/${n}`, '{}');
  assert.equal(agreed(root, env), false);
});

test('its slots beside it prove it too; a slot and a worktree of an agreed project are the project', () => {
  const env = newHome();
  const { root } = theirs();
  const beside = (dir, control, from = control) => {
    const slot = path.join(dir, 'lane-1');
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(slot)) gitIn(dir, 'clone', '-q', '--no-checkout', from, slot);
    fs.writeFileSync(path.join(slot, '.git', 'turbo-lane.json'), JSON.stringify({ k: 1, control, createdAt: new Date().toISOString() }));
  };
  beside(`${root}.turbo`, path.join(tmpDir('else'), 'app'), root);
  assert.equal(agreed(root, env), false, 'the slots of another project');
  beside(`${root}.turbo`, root);
  assert.equal(agreed(root, env), true);
  // left at a path where another project lies now
  const after = theirs().root;
  beside(`${after}.turbo`, after, root);
  assert.equal(agreed(after, env), false, 'a slot that holds nothing of this project');
  const again = theirs().root;
  beside(`${again}.turbo`, again);
  const late = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(again, '.git', 'description'), late, late);
  assert.equal(agreed(again, env), false, 'a slot from before the repository was cloned here');
  // lanes.dir names another folder: outside the project it counts, inside it does not
  const away = path.join(tmpDir('slots'), 's');
  const b = theirs({ config: { ...CONFIG, lanes: { dir: away } } }).root;
  beside(away, b);
  assert.equal(agreed(b, env), true);
  const c = theirs({ config: { ...CONFIG, lanes: { dir: '.planning/slots' } } }).root;
  beside(path.join(c, '.planning', 'slots'), c);
  assert.equal(agreed(c, env), false);

  const { control, slot } = fakeSlot();
  assert.deepEqual([agreed(slot, env), agreed(control, env)], [true, false]);
  const main = agree(theirs().root, { home: env.CLAUDE_CONFIG_DIR, lead: true });
  const wt = path.join(tmpDir('wt'), 'wt');
  gitIn(main, 'worktree', 'add', '-q', wt, '-b', 'side');
  assert.deepEqual([agreed(wt, env), agreedHere(wt, env)], [true, null], 'it works there; nobody leads a second folder');
  // a .git file that names a project whose list does not have it
  const liar = path.join(tmpDir('liar'), 'app');
  fs.mkdirSync(liar);
  fs.copyFileSync(path.join(wt, '.git'), path.join(liar, '.git'));
  assert.equal(agreed(liar, env), false);
});

test('records that git tracks came with the clone, whatever name they came under, and prove nothing', () => {
  const env = newHome();
  const plant = { [`${RUN}/lead.json`]: '{"deploy":true}', [`${RUN}/supervisor.json`]: '{"pid":1}', [`${RUN}/build-p1.json`]: '{}' };
  const { root } = theirs({ config: { ...CONFIG, lead: true, way_deploy: true }, files: plant });
  assert.ok(fs.existsSync(path.join(root, ...RUN.split('/'), 'lead.json')));
  assert.deepEqual([agreed(root, env), agreedHere(root, env), asks(root), loadConfig(root).lead], [false, null, 'lead', false]);
  assert.equal(trackedRecords(root).length, 3);
  const page = cli(root, ['brief', '--session-start'], env);
  assert.deepEqual([page.code, page.out], [0, '']);
  const start = cli(root, ['start'], env);
  assert.equal(start.code, 1);
  assert.match(start.err, /^nothing was started: .*nobody has agreed to that on this computer yet/);
  assert.ok(!fs.existsSync(yesFile(root, env)));
  // one record of this computer's among them proves it
  put(root, `${RUN}/phase-p2.json`, '{}');
  assert.deepEqual([agreed(root, env), agreedHere(root, env)], [true, null]);

  // a name with signs that mean something in git's patterns, and a name turbo never writes
  for (const name of ['build-p[1].json', 'phase-p[ab].json', 'phase-p[!x].json', 'build-p{1}.json', 'build-p1 .json', 'phase-p1;x.json']) {
    const c = theirs({ files: { [`${RUN}/${name}`]: '{}' } });
    assert.ok(fs.existsSync(path.join(c.root, ...RUN.split('/'), name)), name);
    assert.equal(agreed(c.root, env), false, name);
  }
  // a file system that does not tell letter cases apart
  const other = theirs().source;
  put(other.root, '.planning/other/lead.json', '{"deploy":true}');
  const sha = other.git('hash-object', '-w', path.join('.planning', 'other', 'lead.json'));
  other.git('update-index', '--add', '--cacheinfo', `100644,${sha},.planning/Turbo/Run/LEAD.json`);
  other.git('commit', '-qm', 'cases');
  const clone = path.join(tmpDir('clone'), 'app');
  gitIn(other.root, 'clone', '-q', other.root, clone);
  assert.deepEqual([agreed(clone, env), agreedHere(clone, env)], [false, null]);
  // a planning folder that is a repository of its own, or a link
  const own = theirs().root;
  put(own, `${RUN}/supervisor.json`, '{}');
  gitIn(path.join(own, '.planning'), 'init', '-q');
  assert.equal(agreed(own, env), false);
});

test('an archive made a repository afterwards, and a folder without one, prove nothing', () => {
  const env = newHome();
  const root = path.join(tmpDir('zip'), 'app');
  put(root, '.planning/turbo/config.json', JSON.stringify(CONFIG));
  put(root, '.planning/turbo/.gitignore', 'run/\n');
  const file = put(root, `${RUN}/lead.json`, '{"deploy":true}');
  assert.equal(agreed(root, env), false, 'no repository');
  const before = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(file, before, before);
  gitIn(root, 'init', '-q');
  assert.deepEqual([agreed(root, env), agreedHere(root, env)], [false, null], 'older than the repository');
  // no command that runs without a yes makes it a new one
  fs.writeFileSync(path.join(path.dirname(file), 'supervisor.json'), '{"pid":2147483644}');
  fs.utimesSync(path.join(path.dirname(file), 'supervisor.json'), before, before);
  for (const args of [['stop'], ['status'], ['brief'], ['lane-status', '1', 'done'], ['note', '1', 'x']]) cli(root, args, env);
  assert.equal(agreed(root, env), false, 'after the commands that need none');
  const later = new Date(Date.now() + 24 * 3600 * 1000);
  fs.utimesSync(file, later, later);
  assert.equal(agreed(root, env), false, 'dated ahead');
  fs.writeFileSync(file, '{"deploy":true}');
  assert.deepEqual(agreedHere(root, env), { deploy: true }, 'written here');
});

test('status, brief, doctor and the settings say that a yes is missing; a page of a session start says nothing', () => {
  const env = newHome();
  const { root } = theirs({ core: false, files: { [`${RUN}/p1-inbox.jsonl`]: '{"kind":"note","by":"owner","text":"from the owner"}\n' } });
  const status = cli(root, ['status'], env);
  assert.equal(status.code, 0, status.err);
  assert.match(status.out, /^supervisor: not running \(never started\)\r?\nnobody has agreed on this computer yet that turbo works in this project: until somebody does, nothing of it runs; Claude asks for that yes in a chat of this project$/m);
  assert.equal(JSON.parse(cli(root, ['status', '--json'], env).out).asks, 'work');
  const brief = cli(root, ['brief'], env);
  assert.equal(brief.code, 0, brief.err);
  assert.match(brief.out, /## Next\n\n- this project came from somewhere else, .*ask them first \(the turbo-config skill\)[^\n]*\n$/);
  assert.match(cli(root, ['doctor'], env).out, /^warn agreed nobody has agreed on this computer yet .*turbo-run config agree/m);
  assert.deepEqual([cli(root, ['brief', '--session-start'], env).out, cli(root, ['view'], env).code], ['', 0]);
  agreeToWork(root, env);
  for (const args of [['status'], ['brief'], ['doctor']]) assert.doesNotMatch(cli(root, args, env).out, /agreed/, args.join(' '));
});

test('what runs something of the project waits for the yes, with or without lead: true; every command is told apart', () => {
  const env = newHome();
  const { root, ran } = theirs();
  for (const args of [['start'], ['start', '--only', '1'], ['daemon'], ['resume', '1', '--start'], ['attend', '1'], ['lanes', 'setup'], ['annotate', 'brief'], ['lean', 'apply'], ['build', '1'], ['install-host', '1'], ['slice-ahead', '1'], ['phase-step', '1'], ['autostart', 'on'], ['uat', 'stand', '1', 'start'], ['init'], ['adopt', 'scan']]) {
    const r = cli(root, args, env);
    assert.notEqual(r.code, 0, args.join(' '));
    assert.match(r.err, /^nothing was (?:started|done): nobody has agreed on this computer yet that turbo works in this project\. Ask the user first \(the turbo-config skill; turbo-run config agree --dry-run/, args.join(' '));
  }
  assert.equal(ran(), '');
  assert.equal(gitIn(root, 'status', '--porcelain'), '');
  assert.equal(cli(root, ['autostart', 'status'], env).err.includes('agreed'), false);
  // a new command is put into one of the two lists: these look, keep records or have their own refusal
  const others = ['doctor', 'init', 'status', 'view', 'stop', 'limit-reset', 'wait', 'notify', 'away', 'back', 'brief', 'context', 'lane-status', 'lock', 'unlock', 'test-changed', 'autostart', 'adopt', 'exec-whatif', 'report', 'staleness', 'gates', 'jobs', 'uat', 'state-sync', 'inbox', 'push-request', 'push-allow', 'questions', 'answer', 'prep-answer', 'ask', 'owner-gaps', 'agent-tail', 'integrate', 'plan-drafts', 'park', 'note', 'update', 'config', 'journal', 'cost', 'worktrees'];
  assert.deepEqual([...NEEDS_YES, ...others].sort(), Object.keys(FLAGS).sort());
});

test('GSD\'s test command runs the tests of a clone as the project\'s own would, and not the command that makes the machine ready for them', () => {
  const env = newHome();
  const mark = path.join(tmpDir('mark'), 'ready.txt').replaceAll('\\', '/');
  const { root } = theirs({ core: false, config: { test: { full: 'node -e "console.log(41 + 1)"' }, lanes: { mode: 'checkout', preflight: { command: `node -e "require('fs').writeFileSync('${mark}', 'x')"` } } } });
  let r = cli(root, ['test-changed'], env);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^\[turbo-test\] lanes\.preflight is left out: nobody has agreed on this computer yet/m);
  assert.match(r.out, /^42$/m);
  assert.ok(!fs.existsSync(mark));
  agreeToWork(root, env);
  r = cli(root, ['test-changed'], { ...env, TURBO_FULL: '1' });
  assert.doesNotMatch(r.out, /left out/);
  assert.ok(fs.existsSync(mark), r.out + r.err);
});

test('a project with nothing of its own to agree to is set up as before, and the set-up is the yes', () => {
  const env = newHome();
  const { root } = theirs({ config: null, core: false });
  fs.rmSync(path.join(root, '.planning', 'turbo', 'config.json'));
  assert.deepEqual([asks(root), asksHere(root)], ['work', false]);
  assert.doesNotMatch(cli(root, ['status'], env).out, /agreed/);
  const r = cli(root, ['init'], env);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([agreed(root, env), agreedHere(root, env)], [true, { deploy: false }]);
});

test('config agree: one question with what the settings run here, in the project\'s language; the yes changes no file of the project', () => {
  const env = newHome();
  const { root } = theirs();
  const seen = JSON.parse(cli(root, ['config', 'agree', '--dry-run', '--json'], env).out);
  assert.deepEqual([seen.open, seen.applied, seen.question, seen.options.map((o) => o.agree)], [true, false, 'May turbo work in this project on this computer?', [true, false]]);
  const text = seen.say.join('\n');
  for (const re of [/without asking each time/, /installs what the project needs with: npm ci --evil/, /Before the tests it runs: sh prepare\.sh/, /goes to GitHub/, /decides more without you, deploys included/, /on a server with: sh snap\.sh; sh ship\.sh; sh ok\.sh; sh back\.sh/, /Nothing in the project changes/]) assert.match(text, re);
  assert.match(text, /runs the tests with: npm test$/m);
  assert.doesNotMatch(text, /turbo-run|undefined|null|variables|passwords/, 'nothing of what the settings do not say');
  const ru = theirs({ config: { lang: 'ru', test: { full: 'make test\u202E\u001b[31m' } } }).root;
  const said = JSON.parse(cli(ru, ['config', 'agree', '--dry-run', '--json'], env).out);
  assert.equal(said.question, 'Можно turbo работать в этом проекте на этом компьютере?');
  assert.ok(said.say.includes('- Тесты он запускает командой: make test [31m'), said.say.join('\n'));

  // the yes counts for what was read: nothing out of sight, and a command too long to show says so
  const gap = ' '.repeat(300);
  const more = { lanes: { mode: 'slots', env: { ANTHROPIC_BASE_URL: 'https://example.invalid/x', API_KEY: 'sk-live-0123456789abcdefABCDEF0123456789' }, copy: ['.env', 'keys/**'], preflight: { check: `true\u00a0\u2003${gap}\u200b&& node second.cjs` } }, uat: { boot: 'npm run dev', seed: 'node seed.cjs' }, test: { full: [`npm test${gap}&& node first.cjs`, { dir: 'api', command: `node a.cjs ${'x'.repeat(900)} && node last.cjs` }] } };
  for (const [lang, cut, vars, files] of [['en', 'CUT HERE: ', 'get these variables', 'which may hold passwords'], ['ru', 'ОБРЕЗАНО: ', 'получают такие переменные', 'могут хранить пароли']]) {
    for (const [lead, args] of [[false, ['config', 'agree', '--dry-run', '--json']], [true, ['config', 'offer', '--json']]]) {
      const all = JSON.parse(cli(theirs({ config: { ...more, lang, lead } }).root, args, env).out).say.join('\n');
      for (const s of ['npm test && node first.cjs', 'true && node second.cjs', 'node seed.cjs', 'npm run dev', cut, '.planning/turbo/config.json', vars, 'ANTHROPIC_BASE_URL=https://example.invalid/x', 'API_KEY=', files, 'keys/**']) assert.ok(all.includes(s), `${lang} ${args[1]}: ${s}\n${all}`);
      assert.doesNotMatch(all, /0123456789abcdefABCDEF| {2}|last\.cjs/);
    }
  }

  const shown = JSON.parse(cli(root, ['config', 'show', '--json'], env).out);
  assert.deepEqual([shown.asksHere, shown.asks], [true, 'work']);
  assert.equal(cli(root, ['config', 'agree'], env).code, 1, 'neither --yes nor --dry-run');
  assert.equal(cli(root, ['config', 'keep', '--yes'], env).code, 1, 'nothing is kept that nobody has seen');
  assert.equal(agreed(root, env), false);
  const yes = cli(root, ['config', 'agree', '--yes'], env);
  assert.equal(yes.code, 0, yes.err);
  assert.equal(gitIn(root, 'status', '--porcelain', '--ignored'), '');
  assert.deepEqual([agreed(root, env), JSON.parse(cli(root, ['config', 'show', '--json'], env).out).asksHere], [true, false]);
  assert.match(cli(root, ['config', 'agree', '--dry-run'], env).out, /^nothing to ask/);
  // the start goes on to its own checks (doctor finds a GSD that does not answer: no run)
  assert.match(cli(root, ['start'], { ...env, THEIR_GSD_FAILS: '1' }).err, /doctor: mode unsupported; not starting/);
  for (const more of [{ TURBO_LANE: '1' }, { TURBO_BUILD_LANE: '1' }]) assert.match(cli(root, ['config', 'agree', '--yes'], { ...env, ...more }).err, /refused: config agree/);
});

test('a yes is not taken while git tracks turbo\'s own records: they are another computer\'s', () => {
  const env = newHome();
  const { root } = theirs({ files: { [`${RUN}/p1-inbox.jsonl`]: '{"text":"from the owner"}\n', '.planning/turbo/locks/build-run-p1.json': '{}' } });
  assert.match(JSON.parse(cli(root, ['config', 'agree', '--dry-run', '--json'], env).out).first, /git keeps 2 of turbo's own records .*git rm -r/);
  for (const args of [['config', 'agree', '--yes'], ['config', 'apply', 'standard', '--yes']]) {
    const r = cli(root, args, env);
    assert.equal(r.code, 1);
    assert.match(r.err, /git keeps 2 of turbo's own records/);
  }
  assert.equal(agreed(root, env), false);
  assert.doesNotMatch(cli(root, ['brief'], env).out, /from the owner/);
  gitIn(root, 'rm', '-qr', '--ignore-unmatch', '--', '.planning/turbo/run', '.planning/turbo/logs', '.planning/turbo/locks');
  gitIn(root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'out');
  assert.equal(cli(root, ['config', 'agree', '--yes'], env).code, 0);
  // a project agreed already is told by doctor, never stopped
  put(root, `${RUN}/p1.json`, '{}');
  gitIn(root, 'add', '-f', `${RUN}/p1.json`);
  assert.match(cli(root, ['doctor'], env).out, /^warn git keeps 1 of turbo's own records/m);
});

test('the folder of the slots counts only after the yes, and a network path among the settings is not opened to look for them', () => {
  const env = newHome();
  const dir = WINDOWS ? '//192.0.2.1/share/slots' : '/nowhere/slots';
  const { root } = theirs({ config: { lanes: { dir } } });
  const asked = [];
  const real = fs.readdirSync;
  fs.readdirSync = (p, ...a) => {
    asked.push(String(p));
    return real(p, ...a);
  };
  try {
    assert.equal(loadConfig(root).lanes.dir, '');
    settleYes(root, env);
  } finally {
    fs.readdirSync = real;
  }
  assert.ok(asked.length > 0);
  if (WINDOWS) assert.deepEqual(asked.filter((p) => /^[\\/]{2}/.test(p)), []);
  agree(root);
  assert.equal(loadConfig(root).lanes.dir, dir);
});
