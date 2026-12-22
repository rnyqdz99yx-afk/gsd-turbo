import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from './helpers/tmp.mjs';
import { install, uninstall } from '../install.mjs';

const read = (name) => fs.readFileSync(`skills/${name}/SKILL.md`, 'utf8').replace(/\r\n/g, '\n');
const inOrder = (s, list) => {
  let last = -1;
  for (const n of list) {
    const i = s.indexOf(n, last + 1);
    assert.ok(i > last, `in order: ${n}`);
    last = i;
  }
};

test('turbo-config: frontmatter; it looks, asks the way, previews, confirms once, then writes through the command only', () => {
  const s = read('turbo-config');
  assert.match(s, /^---\nname: turbo-config\ndescription: .+\nargument-hint: "\[first-run\]"\nallowed-tools: \[Bash, Read, AskUserQuestion\]\n---\n/);
  assert.ok(s.includes('`turbo-run` means `node "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/turbo/bin/turbo-run.mjs"`; always run that full form'));
  inOrder(s, ['1. **Look.**', 'config show --json', 'config ways --json', '2. **The way.**', '`(Recommended)`', '3. **The preview.**', '--dry-run --json`', '4. **Confirm.**', '`stops: true`', '`Apply without GitHub for now`', '5. **The switches**', 'which of these should be ON?', '6. **Apply.**', '`--yes`', '`nothing to change`', 'Exit 3', '7. **Commit**', '8. **Report, briefly:**', '**Stop and start again.**', '`plan only`', 'Never run a second `stop` without asking', 'never with a bare `turbo-run start`', '`/turbo-plan-milestone`']);
  // turbo running is said before any question; the first run can put the choice off, elsewhere keeping is recorded
  inOrder(s, ['`busy` is not null', '2. **The way.**', '`Decide later`', '`Keep it as it is`', 'turbo-run config keep --yes']);
  assert.ok(s.includes('"Other" (the user\'s own words) is never a choice'));
  for (const n of ["Reply in the user's language", 'Never edit `.planning/turbo/config.json` by hand', 'Never stop it on your own', 'docs/reference.md#config', '`test.full`', '`lanes.env`', 'never write one']) assert.ok(s.includes(n), n);
});

test('the first run asks for the way of working right after init, before the clean tree and the start; an existing config is never asked', () => {
  const s = read('turbo-autonomous');
  const three = s.slice(s.indexOf('3. **Project setup (first run only).**'), s.indexOf('4. **Clean tree.**'));
  inOrder(three, ['config.json` does not exist', 'turbo-run.mjs" init', 'only when you just ran `init`', 'Skill(skill="turbo-config", args="first-run")', 'never asked here']);
  // /turbo-plan-milestone (and /turbo-new-milestone through it) runs point 3 of that flow
  assert.ok(read('turbo-plan-milestone').includes('Run points 3 and 4 of the start flow of the turbo-autonomous skill'));
  inOrder(read('turbo-adopt'), ['1. **Check.** First note whether `.planning/turbo/config.json` exists', '6. **Apply.**', '7. **Way of working** (only when the project had no', 'skills/turbo-config/SKILL.md']);
});

test("turbo-controller: the orchestrator's habits that are no settings: tests, CI, the hourly look, the handover", () => {
  const s = read('turbo-controller');
  const part = s.slice(s.indexOf('## 7. Habits that are not settings'), s.indexOf('## 8. Your own context'));
  for (const n of ['/turbo-config', '**Tests.**', '**CI.**', 'never once per fix commit', '**While the user is away.**', 'once an hour', '**The handover.**', 'while the supervisor runs, commit nothing in this checkout']) assert.ok(part.includes(n), n);
});

test('install ships skills/turbo-config and its libraries; uninstall removes them', () => {
  const home = tmpDir('home');
  const m = install({ repoDir: path.resolve('.'), claudeHome: home });
  const files = ['skills/turbo-config/SKILL.md', 'turbo/lib/workflow-config.mjs', 'turbo/lib/cli-config.mjs'];
  for (const f of files) assert.ok(m.files.includes(f) && fs.existsSync(path.join(home, f)), f);
  // every skill of the checkout is installed, each by its one file
  assert.deepEqual(m.files.filter((f) => f.startsWith('skills/')).sort(), fs.readdirSync('skills').filter((d) => d.startsWith('turbo-')).map((d) => `skills/${d}/SKILL.md`).sort());
  assert.equal(uninstall({ claudeHome: home }), m.files.length);
  for (const f of files) assert.ok(!fs.existsSync(path.join(home, f)), f);
});
