import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { tmpDir, tmpGitRepo } from './helpers/tmp.mjs';
import { ENTRY_MAX, JOURNAL_BUDGET, RULE_MAX, repoVisibility, runJournalCommand, standingRules } from '../lib/journal.mjs';

// turbo-run journal: the resume point of the leading session. The format is older than this command: a journal written by
// hand or by another tool of the same form goes on here, byte for byte what it was where nothing is added.
const CLI = path.resolve('bin/turbo-run.mjs');
const NOW = new Date(2026, 0, 5, 12, 0, 0);
const DAY = '2026-01-05';
const git = (dir, ...a) => String(execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })).trim();
const same = (a, b) => fs.realpathSync.native(path.dirname(a)).toLowerCase() === fs.realpathSync.native(path.dirname(b)).toLowerCase() && path.basename(a) === path.basename(b);
const field = (text, key) => (text.split('\n').find((l) => l.startsWith(`${key}: `)) ?? '').slice(key.length + 2);
const entriesOf = (file) => fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => /^- (NOW|Earlier) \(/.test(l));

// The command in a project: journal(...args) -> { code, text (stdout and stderr) }. visibility: what the repository is.
function kit(root, { visibility = 'NONE', env = {} } = {}) {
  const home = tmpDir('journal-home');
  let asked = 0;
  const k = {
    root, home, visibility,
    asked: () => asked,
    run(...args) {
      const lines = [];
      const put = (l) => lines.push(l);
      const code = runJournalCommand(args, { start: root, out: put, err: put, env: { CLAUDE_CONFIG_DIR: home, ...env, ...k.env }, deps: { now: () => NOW, visibility: () => { asked += 1; return k.visibility; } } });
      return { code, text: lines.join('\n') };
    },
    env: {},
    entry(text, ...flags) {
      const file = path.join(home, 'entry.md');
      fs.writeFileSync(file, text);
      return k.run('entry', file, ...flags);
    },
  };
  return k;
}

test('the first entry makes the journal, the next one moves the old entry to Earlier, --replace-now writes it again', () => {
  const root = tmpGitRepo();
  const k = kit(root);
  const file = path.join(root, '.claude', 'CONTROLLER-JOURNAL.md');
  let r = k.run('where');
  assert.equal(r.code, 0);
  assert.ok(same(path.join(root, 'x'), path.join(path.dirname(path.dirname(field(r.text, 'journal'))), 'x')));
  assert.match(r.text, /\nexists: no \(the first entry creates it\)\nplace: no remote\nin git: yes \(commit it with the pause\)\n/);
  r = k.entry('- NOW (t1, session one): first\n\n  second line of it\n', '--dry-run');
  assert.deepEqual([r.code, fs.existsSync(file)], [0, false]);
  assert.match(r.text, /dry run: nothing written$/);
  assert.equal(k.entry('- NOW (t1, session one): first\n\n  second line of it\n').code, 0);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /\n# BLOCKING CONSTRAINTS — Read Before Anything Else\n/);
  assert.match(text, /\n<current_state>\n- NOW \(t1, session one\): first second line of it\n<\/current_state>\n$/);
  k.entry('- NOW (t2): second');
  assert.deepEqual(entriesOf(file), ['- NOW (t2): second', '- Earlier (t1, session one): first second line of it']);
  k.entry('- NOW (t2b): second again', '--replace-now');
  assert.deepEqual(entriesOf(file), ['- NOW (t2b): second again', '- Earlier (t1, session one): first second line of it']);
});

test('an entry that is none, too long, or a file that is not there is refused, and nothing is written', () => {
  const k = kit(tmpGitRepo());
  const file = path.join(k.root, '.claude', 'CONTROLLER-JOURNAL.md');
  k.entry('- NOW (t1): first');
  const before = fs.readFileSync(file, 'utf8');
  for (const [text, re] of [['NOW without the dash', /must start with/], [`- NOW (t2): ${'x'.repeat(ENTRY_MAX)}`, /over 8192: shorten it/]]) {
    const r = k.entry(text);
    assert.equal(r.code, 1);
    assert.match(r.text, re);
  }
  assert.equal(k.run('entry', path.join(k.home, 'none.md')).code, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  fs.writeFileSync(file, '# somebody\'s file\n');
  assert.match(k.entry('- NOW (t2): second').text, /has no `- NOW \(` entry: nothing written/);
  assert.equal(fs.readFileSync(file, 'utf8'), '# somebody\'s file\n');
});

test('rotate keeps the top two entries and moves the others word for word, newest first; over the budget it ends with 3', () => {
  const root = tmpGitRepo();
  fs.mkdirSync(path.join(root, '.planning'));
  const k = kit(root);
  const file = path.join(root, '.planning', 'CONTROLLER-JOURNAL.md');
  const archive = path.join(root, '.planning', 'milestones', 'controller-journal-archive.md');
  assert.equal(k.run('rotate').code, 1, 'no journal yet');
  k.entry('- NOW (t1): first');
  k.entry('- NOW (t2): second');
  assert.deepEqual([k.run('rotate').code, fs.existsSync(archive)], [0, false]);
  k.entry('- NOW (t3): third');
  const before = fs.readFileSync(file, 'utf8');
  assert.equal(k.run('rotate', '--dry-run').code, 0);
  assert.deepEqual([fs.readFileSync(file, 'utf8'), fs.existsSync(archive)], [before, false]);
  assert.equal(k.run('rotate').code, 0);
  assert.deepEqual([entriesOf(file).length, entriesOf(archive)], [2, ['- Earlier (t1): first']]);
  assert.match(k.entry('- NOW (t4): fourth').text, /\ncommit it$/);
  fs.mkdirSync(path.join(root, '.planning', 'turbo'));
  assert.match(k.run('rotate').text, /\ncommit it now: turbo merges no phase while the main checkout has uncommitted changes$/);
  assert.deepEqual(entriesOf(archive), ['- Earlier (t2): second', '- Earlier (t1): first']);
  assert.match(fs.readFileSync(file, 'utf8'), /\n<\/current_state>\n$/);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('(none yet)', `- [ ] ${'y'.repeat(JOURNAL_BUDGET)}`));
  const r = k.run('rotate');
  assert.equal(r.code, 3);
  assert.match(r.text, /over its budget of 48000/);
});

test('rule adds a standing rule with today\'s date; show prints the rules that hold and the NOW entry', () => {
  const k = kit(tmpGitRepo());
  const file = path.join(k.root, '.claude', 'CONTROLLER-JOURNAL.md');
  assert.deepEqual(k.run('show'), { code: 0, text: 'journal: none yet (the first turbo-run journal entry creates it)' });
  let r = k.run('rule', 'ask', 'before', 'anything', 'that costs money');
  assert.equal(r.code, 0);
  // a journal of any age has a NOW entry: the format's readers look for it
  assert.deepEqual(entriesOf(file), [`- NOW (${NOW.toISOString().replace('.000Z', 'Z')}): no pause yet; the journal began with a standing rule.`]);
  assert.match(fs.readFileSync(file, 'utf8'), new RegExp(`\\n\\n- \\[ \\] \\(${DAY}\\) ask before anything that costs money\\n\\n<current_state>\\n`));
  k.run('rule', 'deploy only\nafter a backup');
  assert.match(k.run('rule', 'deploy only after a backup').text, /^this rule stands already/);
  k.entry('- NOW (t1): the order of work');
  r = k.run('show');
  assert.equal(r.text.split('\n').slice(1).join('\n'), [
    'standing rules:',
    `- [ ] (${DAY}) ask before anything that costs money`,
    `- [ ] (${DAY}) deploy only after a backup`,
    '',
    '- NOW (t1): the order of work',
  ].join('\n'));
  assert.equal(k.run('rule', 'x'.repeat(RULE_MAX + 1)).code, 1);
  assert.equal(k.run('rule').code, 2);
  assert.equal(k.run('rule', '  ').code, 2);
});

// A journal kept before this command was there, with a longer preamble, sub-headings, a superseded rule, CRLF line ends
const FOREIGN = [
  '# Controller journal', '', 'What this file is.', '',
  '# BLOCKING CONSTRAINTS — Read Before Anything Else', '',
  '> Each constraint is learned from a failure.', '',
  '- [ ] CONSTRAINT (2025-11-02): never push on a Friday.', '  Why: the release of October.',
  '- [x] SUPERSEDED 2025-12-01: ask before every commit.', '  It was too slow.',
  '## About the shop', '- [ ] Prices are the user\'s.', '',
  '<current_state>', '- NOW (t9, session nine): ninth', '- Earlier (t8): eighth', '</current_state>', '',
];

test('a journal kept before this command is read and written in its own form: line ends, sub-headings and superseded rules kept', () => {
  for (const eol of ['\n', '\r\n']) {
    const root = tmpGitRepo();
    fs.mkdirSync(path.join(root, '.planning'));
    const file = path.join(root, '.planning', 'CONTROLLER-JOURNAL.md');
    fs.writeFileSync(file, FOREIGN.join(eol));
    const k = kit(root);
    let r = k.run('show');
    assert.equal(r.text.split('\n').slice(1).join('\n'), [
      'standing rules: (1 superseded left out)',
      '- [ ] CONSTRAINT (2025-11-02): never push on a Friday.', '  Why: the release of October.',
      '## About the shop', '- [ ] Prices are the user\'s.', '',
      '- NOW (t9, session nine): ninth',
    ].join('\n'));
    assert.equal(k.entry('- NOW (t10): tenth').code, 0);
    assert.equal(k.run('rule', 'one more').code, 0);
    const want = [...FOREIGN];
    want.splice(want.indexOf('- NOW (t9, session nine): ninth'), 1, '- NOW (t10): tenth', '- Earlier (t9, session nine): ninth');
    want.splice(want.indexOf('- [ ] Prices are the user\'s.') + 1, 0, `- [ ] (${DAY}) one more`);
    assert.equal(fs.readFileSync(file, 'utf8'), want.join(eol));
    r = k.run('rotate');
    assert.equal(r.code, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), want.filter((l) => l !== '- Earlier (t8): eighth').join(eol));
  }
});

// v0.13.2: entries of several lines, as a journal written by hand has them: show gave the first line of the NOW entry, without
// its order of work, and rotate archived first lines and left the rest under the entry above
test('an entry of several lines is shown, replaced and moved whole', () => {
  for (const eol of ['\n', '\r\n']) {
    const root = tmpGitRepo();
    fs.mkdirSync(path.join(root, '.planning'));
    const file = path.join(root, '.planning', 'CONTROLLER-JOURNAL.md');
    const archive = path.join(root, '.planning', 'milestones', 'controller-journal-archive.md');
    const entry = (head, n) => [`- ${head} (t${n}): entry ${n}`, `  1. first job of ${n}`, '', `  2. second job of ${n}`];
    const top = ['# Journal', '', '<current_state>', ''];
    const tail = ['', '</current_state>', '', '# Notes', '', 'kept as it is', ''];
    fs.writeFileSync(file, [...top, ...entry('NOW', 4), ...entry('Earlier', 3), '', ...entry('Earlier', 2), ...entry('Earlier', 1), ...tail].join(eol));
    const k = kit(root);
    assert.deepEqual(k.run('show').text.split('\n').slice(-4), entry('NOW', 4));
    assert.equal(k.run('rotate').code, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), [...top, ...entry('NOW', 4), ...entry('Earlier', 3), '', ...tail].join(eol));
    assert.ok(fs.readFileSync(archive, 'utf8').endsWith(`\n${[...entry('Earlier', 2), ...entry('Earlier', 1)].join('\n')}\n`), fs.readFileSync(archive, 'utf8'));
    assert.equal(k.entry('- NOW (t4b): again', '--replace-now').code, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), [...top, '- NOW (t4b): again', ...entry('Earlier', 3), '', ...tail].join(eol));
    assert.equal(k.entry('- NOW (t5): next').code, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), [...top, '- NOW (t5): next', '- Earlier (t4b): again', ...entry('Earlier', 3), '', ...tail].join(eol));
  }
});

// the read of 0.13.0: one CRLF line in an LF journal, and the whole of it was one line: no rule, no NOW entry
test('a journal with mixed line ends is read line by line; a new line gets the end most lines have, every other line keeps its own', () => {
  const root = tmpGitRepo();
  fs.mkdirSync(path.join(root, '.claude'));
  const file = path.join(root, '.claude', 'CONTROLLER-JOURNAL.md');
  const k = kit(root);
  const text = (ends) => ['# J', '', '# BLOCKING CONSTRAINTS', '', '- [ ] never touch prod', '', '<current_state>', '- NOW (a): one', '- Earlier (b): two', '</current_state>'].map((l, i) => `${l}${ends(i)}`).join('');
  for (const [most, odd] of [['\n', '\r\n'], ['\r\n', '\n']]) {
    const ends = (i) => (i === 4 || i === 7 ? odd : most);
    fs.writeFileSync(file, text(ends));
    assert.match(k.run('show').text, /\nstanding rules:\n- \[ \] never touch prod\n\n- NOW \(a\): one$/);
    assert.equal(k.entry('- NOW (c): three').code, 0);
    assert.equal(k.run('rule', 'a new rule').code, 0);
    const want = text(ends).replace(`- NOW (a): one${odd}`, `- NOW (c): three${most}- Earlier (a): one${odd}`).replace(`never touch prod${odd}`, `never touch prod${odd}- [ ] (${DAY}) a new rule${most}`);
    assert.equal(fs.readFileSync(file, 'utf8'), want);
    k.entry('- NOW (d): four', '--replace-now');
    assert.equal(k.run('rotate').code, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), want.replace('(c): three', '(d): four').replace(`- Earlier (b): two${most}`, ''));
    assert.doesNotMatch(fs.readFileSync(path.join(root, '.claude', 'controller-journal-archive.md'), 'utf8'), /\r/);
  }
});

test('rules given at the same moment are all kept; the lock file never lies in the repository and is gone afterwards', async () => {
  const root = tmpGitRepo();
  const home = tmpDir('journal-home');
  const env = { ...process.env, CLAUDE_CONFIG_DIR: home, TURBO_LANE: '', TURBO_BUILD_LANE: '' };
  const add = (text) => new Promise((resolve) => {
    const c = spawn(process.execPath, [CLI, 'journal', 'rule', text], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let said = '';
    for (const s of [c.stdout, c.stderr]) s.on('data', (d) => { said += d; });
    c.on('close', (code) => resolve({ code, said }));
  });
  // the first of them makes the journal
  const names = ['one', 'two', 'three', 'four', 'five', 'six'];
  for (const r of await Promise.all(names.map((n) => add(`rule number ${n}`)))) assert.equal(r.code, 0, r.said);
  const text = fs.readFileSync(path.join(root, '.claude', 'CONTROLLER-JOURNAL.md'), 'utf8');
  assert.deepEqual(names.filter((n) => !text.includes(`rule number ${n}\n`)), []);
  assert.deepEqual(git(root, 'status', '--porcelain', '--untracked-files=all').split('\n'), ['?? .claude/CONTROLLER-JOURNAL.md']);
  assert.deepEqual(fs.readdirSync(path.join(home, 'turbo', 'locks')), []);
});

test('rules without a section of their own get one before the entries; one with prose alone keeps it', () => {
  const root = tmpGitRepo();
  fs.mkdirSync(path.join(root, '.claude'));
  const file = path.join(root, '.claude', 'CONTROLLER-JOURNAL.md');
  const k = kit(root);
  fs.writeFileSync(file, '# Journal\n\n- NOW (t1): one\n');
  k.run('rule', 'first');
  assert.equal(fs.readFileSync(file, 'utf8'), `# Journal\n\n# BLOCKING CONSTRAINTS — Read Before Anything Else\n\n- [ ] (${DAY}) first\n\n- NOW (t1): one\n`);
  fs.writeFileSync(file, '# BLOCKING CONSTRAINTS\n> a preamble\n<current_state>\n- NOW (t1): one\n</current_state>\n');
  k.run('rule', 'first');
  assert.equal(fs.readFileSync(file, 'utf8'), `# BLOCKING CONSTRAINTS\n> a preamble\n\n- [ ] (${DAY}) first\n\n<current_state>\n- NOW (t1): one\n</current_state>\n`);
  assert.deepEqual(standingRules([]), { rules: [], superseded: 0 });
});

test('a PUBLIC repository, or one whose visibility cannot be read: the journal and its archive stay outside, and every worktree finds the same one', () => {
  for (const visibility of ['PUBLIC', 'UNKNOWN', 'SOMETHING NEW']) {
    const root = tmpGitRepo();
    fs.mkdirSync(path.join(root, '.planning'));
    const k = kit(root, { visibility });
    const at = field(k.run('where').text, 'journal');
    assert.ok(at.startsWith(path.join(k.home, 'journals')), `${visibility}: ${at}`);
    assert.match(k.run('where').text, /\nin git: no \(outside the repository\)\n/);
    for (const n of [1, 2, 3]) assert.doesNotMatch(k.entry(`- NOW (t${n}): the user said so`).text, /commit/);
    assert.equal(k.run('rule', 'a rule').code, 0);
    assert.equal(k.run('rotate').code, 0);
    assert.equal(git(root, 'status', '--porcelain', '--untracked-files=all'), '', `${visibility}: nothing in the repository`);
    assert.deepEqual(entriesOf(path.join(path.dirname(at), 'controller-journal-archive.md')), ['- Earlier (t1): the user said so']);
    // it stays there, whatever the repository becomes
    k.visibility = 'PRIVATE';
    assert.equal(field(k.run('where').text, 'journal'), at);
    if (visibility !== 'PUBLIC') continue;
    const tree = path.join(tmpDir('journal-tree'), 'side');
    git(root, 'worktree', 'add', '-q', tree, '-b', 'side');
    const lines = [];
    runJournalCommand(['where'], { start: tree, out: (l) => lines.push(l), err: (l) => lines.push(l), env: { CLAUDE_CONFIG_DIR: k.home }, deps: { visibility: () => 'PUBLIC' } });
    assert.equal(field(lines.join('\n'), 'journal'), at);
  }
});

test('a journal inside a repository that is PUBLIC now is never written: the refusal says where to move it; an ignored one is local', () => {
  const root = tmpGitRepo();
  const k = kit(root, { visibility: 'PRIVATE' });
  const file = path.join(root, '.claude', 'CONTROLLER-JOURNAL.md');
  k.entry('- NOW (t1): one');
  const before = fs.readFileSync(file, 'utf8');
  k.visibility = 'PUBLIC';
  for (const r of [k.entry('- NOW (t2): two'), k.run('rule', 'a rule'), k.run('rotate')]) {
    assert.equal(r.code, 1);
    assert.match(r.text, /this repository is PUBLIC and the journal lies inside it: move .*CONTROLLER-JOURNAL\.md to .*journals.*, and commit its removal before the next push; nothing written$/);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.match(k.run('where').text, /\nWARN: this repository is PUBLIC/);
  // offline: the journal the project has goes on, with a word
  k.visibility = 'UNKNOWN';
  const r = k.entry('- NOW (t2): two');
  assert.equal(r.code, 0);
  assert.match(r.text, /^warn: who can read this repository could not be told now/);
  k.visibility = 'PUBLIC';
  fs.writeFileSync(path.join(root, '.gitignore'), '.claude/CONTROLLER-JOURNAL.md\n');
  assert.equal(k.entry('- NOW (t3): three').code, 1, 'its archive would go into git');
  fs.writeFileSync(path.join(root, '.gitignore'), '.claude/\n');
  assert.equal(k.entry('- NOW (t3): three').code, 0);
  assert.match(k.run('where').text, /in git: no \(ignored by the repository: local only\)/);
});

test('a repository git does not answer for is never taken for a folder without one: nothing is written', () => {
  const root = tmpDir('journal-lost');
  fs.mkdirSync(path.join(root, '.claude'));
  fs.writeFileSync(path.join(root, '.git'), 'gitdir: /nowhere/at/all\n');
  const k = kit(root);
  for (const r of [k.entry('- NOW (t1): one'), k.run('rule', 'a rule'), k.run('where')]) {
    assert.equal(r.code, 1);
    assert.match(r.text, /^git did not answer for the repository at .*: nothing was done; try again/);
  }
  assert.deepEqual(fs.readdirSync(path.join(root, '.claude')), []);
  fs.writeFileSync(path.join(root, '.claude', 'CONTROLLER-JOURNAL.md'), '- NOW (t1): one\n');
  assert.match(k.run('show').text, /- NOW \(t1\): one$/, 'reading needs no answer');
});

test('a turbo worker reads and never writes; where prints the session and the worker, and no other variable', () => {
  const k = kit(tmpGitRepo());
  k.entry('- NOW (t1): one');
  const file = path.join(k.root, '.claude', 'CONTROLLER-JOURNAL.md');
  const before = fs.readFileSync(file, 'utf8');
  for (const env of [{ TURBO_LANE: '1' }, { TURBO_BUILD_LANE: '1' }]) {
    k.env = env;
    for (const r of [k.entry('- NOW (t2): two'), k.run('rule', 'a rule'), k.run('rotate')]) {
      assert.equal(r.code, 1);
      assert.match(r.text, /^refused: a turbo worker session/);
    }
    assert.match(k.run('where').text, /\nworker: YES/);
    assert.match(k.run('show').text, /- NOW \(t1\): one$/);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  k.env = { CLAUDE_CODE_SESSION_ID: '0a1b2c3d-0000-4000-8000-000000000000', SOME_TOKEN: 'not-to-be-seen', GITHUB_TOKEN: 'nor-this' };
  const { text } = k.run('where');
  assert.match(text, /^session: 0a1b2c3d-0000-4000-8000-000000000000\nworker: no\n/);
  assert.doesNotMatch(text, /not-to-be-seen|nor-this/);
  k.env = {};
  assert.match(k.run('where').text, /^session: unknown \(not run from a Claude Code session\)\n/);
});

test('usage: an unknown command, a flag or an argument it does not take ends with 2 and does nothing', () => {
  const k = kit(tmpGitRepo());
  const cases = [[], ['write'], ['where', '--json'], ['show', 'all'], ['entry'], ['entry', 'a', 'b'], ['entry', 'a', '--force'], ['rotate', '--replace-now'], ['rotate', 'now'], ['rule', '--dry-run', 'x']];
  for (const args of cases) {
    const r = k.run(...args);
    assert.equal(r.code, 2, args.join(' '));
    assert.match(r.text, /usage: turbo-run journal where \| journal show \| journal entry/, args.join(' '));
  }
  assert.equal(git(k.root, 'status', '--porcelain'), '');
  assert.equal(k.asked(), 0);
});

test('show asks nobody about the repository: a session start never waits for the network', () => {
  const k = kit(tmpGitRepo(), { visibility: 'PRIVATE' });
  k.run('show');
  assert.equal(k.asked(), 0);
  k.entry('- NOW (t1): one');
  const n = k.asked();
  k.run('show');
  assert.equal(k.asked(), n);
});

// ---- who can read the repository ----

test('visibility: one public remote makes it PUBLIC, one unreadable UNKNOWN; no remote is NONE; a server that is no GitHub is never asked for a guess', () => {
  const root = tmpGitRepo();
  const calls = [];
  const says = { '': 'PRIVATE', 'acme/open': 'PUBLIC', 'acme/shop': 'PRIVATE', 'acme/inner': 'INTERNAL' };
  const gh = (args) => {
    calls.push(args);
    const repo = args[2].startsWith('--') ? '' : args[2];
    if (!Object.hasOwn(says, repo)) throw new Error('HTTP 404');
    return `${says[repo]}\n`;
  };
  assert.equal(repoVisibility(root, { gh }), 'NONE');
  git(root, 'remote', 'add', 'origin', 'https://github.com/acme/shop.git');
  assert.equal(repoVisibility(root, { gh }), 'PRIVATE');
  assert.deepEqual(calls, [['repo', 'view', '--json', 'visibility', '--jq', '.visibility']]);
  git(root, 'remote', 'add', 'inner', 'git@github.com:acme/inner.git');
  assert.equal(repoVisibility(root, { gh }), 'INTERNAL');
  git(root, 'remote', 'add', 'backup', 'https://gitlab.com/acme/shop.git');
  assert.equal(repoVisibility(root, { gh }), 'UNKNOWN');
  git(root, 'remote', 'add', 'open', 'https://github.com/acme/open.git');
  assert.equal(repoVisibility(root, { gh }), 'PUBLIC');
  // an address only pushes go to counts too
  const pushed = tmpGitRepo();
  git(pushed, 'remote', 'add', 'origin', 'https://github.com/acme/shop.git');
  git(pushed, 'remote', 'set-url', '--push', 'origin', 'https://github.com/acme/open.git');
  assert.equal(repoVisibility(pushed, { gh }), 'PUBLIC');
  assert.equal(repoVisibility(pushed, { gh: () => { throw new Error('no gh'); } }), 'UNKNOWN');
  assert.equal(repoVisibility(pushed, { gh: () => 'MAYBE' }), 'UNKNOWN');
});

// ---- the command line ----

test('turbo-run journal: a folder without .planning and without git, --project, and a remote with no gh to ask', () => {
  const home = tmpDir('journal-home');
  const PATH_KEY = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const gitDir = path.dirname(String(execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' })).split(/\r?\n/)[0]);
  const env = { ...process.env, [PATH_KEY]: gitDir, CLAUDE_CONFIG_DIR: home, TURBO_LANE: '', TURBO_BUILD_LANE: '', GIT_CEILING_DIRECTORIES: path.dirname(home) };
  const cli = (cwd, ...args) => spawnSync(process.execPath, [CLI, 'journal', ...args], { cwd, env, encoding: 'utf8', windowsHide: true });
  const plain = tmpDir('journal-plain');
  fs.writeFileSync(path.join(plain, 'e.md'), '- NOW (t1): no git here\n');
  let r = cli(plain, 'entry', 'e.md');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(entriesOf(path.join(plain, '.claude', 'CONTROLLER-JOURNAL.md')), ['- NOW (t1): no git here']);
  r = cli(home, 'where', '--project', plain);
  assert.match(r.stdout, /\nexists: yes\nplace: it exists\nin git: no \(not a git repository\)\n/);
  assert.equal(cli(home, 'where', '--project', path.join(plain, 'none')).status, 2);
  assert.equal(cli(plain, 'nope').status, 2);
  const repo = tmpGitRepo();
  git(repo, 'remote', 'add', 'origin', 'https://example.invalid/acme/shop.git');
  r = cli(repo, 'where');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(field(r.stdout, 'journal').startsWith(path.join(home, 'journals')), r.stdout);
});

test('turbo-run journal in a lane slot of a sitting is the main checkout\'s journal', () => {
  const root = tmpGitRepo();
  fs.mkdirSync(path.join(root, '.planning', 'turbo'), { recursive: true });
  const slot = tmpGitRepo();
  fs.writeFileSync(path.join(slot, '.git', 'turbo-lane.json'), JSON.stringify({ k: 1, control: root }));
  const lines = [];
  runJournalCommand(['where'], { start: slot, out: (l) => lines.push(l), err: (l) => lines.push(l), env: { CLAUDE_CONFIG_DIR: tmpDir('home'), TURBO_CONTROL_ROOT: root }, deps: { visibility: () => 'NONE' } });
  assert.ok(same(field(lines.join('\n'), 'journal'), path.join(root, '.planning', 'CONTROLLER-JOURNAL.md')), lines.join('\n'));
});
