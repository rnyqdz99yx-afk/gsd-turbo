import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CONFIG_USAGE } from '../lib/cli-config.mjs';
import { leadOffer } from '../lib/lead-offer.mjs';

// v0.13.0, the way full in the skills: what the leading session is told, and that no skill sends the user of a led
// project to type a command.
const read = (name) => fs.readFileSync(`skills/${name}/SKILL.md`, 'utf8').replace(/\r\n/g, '\n');
const section = (s, from, to) => {
  const a = s.indexOf(from);
  assert.ok(a >= 0, from);
  const b = to === undefined ? s.length : s.indexOf(to, a + from.length);
  assert.ok(b > a, to);
  return s.slice(a, b);
};
const inOrder = (s, list) => {
  let last = -1;
  for (const n of list) {
    const i = s.indexOf(n, last + 1);
    assert.ok(i > last, `in order: ${n}`);
    last = i;
  }
};

test('turbo-controller, The full way: before the other sections, only with lead, its orders and what each word of turbo asks for; the skill stays within 16 KB', () => {
  const s = read('turbo-controller');
  const full = section(s, '## The full way (only with `lead: true`)', '## 1. Turbo first');
  inOrder(full, ['this one holds', '1. **You run every command.**', 'A login only they can do', '2. **Questions are clicks:**', '`--by agent`', 'Never yours: the product', 'money, accounts, signatures, sign-offs', '3. **Live checks are yours:**', '4. **Deploys:**', 'a backup before, a health check after and an automatic way back, each seen working', '`deploysItself`', 'ask before each one', 'Delete no data without a dry run', '5. **A live sitting is held here**', '6. **After each merged phase**', '7. **Small fixes**', '8. **GitHub off**', 'push nothing, whatever a section below says', 'A new repository there is private', '9. **The watch:**', '`turbo-run wait`', 'read `turbo-run status`, tell the user each automatic answer there once', '"a newer wait took over" is no notice: start none', 'no message', '10. **The run is the user\'s to stop.**', 'start nothing before they say so', '`turbo-run stop --by agent`', '11. **Settings are yours to make:**', 'Tokens stay theirs', '12. **What the user decides here**', 'never a secret', "turbo-run journal rule '<text>'", '13. **Your context**', '55 to 60 %', '`turbo-pause`']);
  assert.ok(Buffer.byteLength(s) <= 16 * 1024, String(Buffer.byteLength(s)));
  // the state words that name no command there have theirs here
  for (const n of ['resume <N> --start', 'attend <N>', 'park <N> --undo', 'answer <N> <id> --undo', 'turbo-run back', 'push-allow <N> <refusal>', 'uat defer <N> <rows>', 'limit-reset', 'gates restore <N>', 'gates docs-restore <N>', '`turbo-adopt`', '`turbo-update`']) assert.ok(full.includes(n), n);
  // the orders of a worker do not change
  assert.ok(s.indexOf('**Not for workers.**') < s.indexOf('## The full way'));
});

test('turbo-autonomous: a led project\'s user gets nothing to type; a slot\'s sitting runs in this chat, with an honest way out when Claude Code refuses the folder', () => {
  const s = read('turbo-autonomous');
  const lead = section(s, '**Where Claude leads the project**', '## First: back from away mode?');
  inOrder(lead, ['Whatever a point below gives the user to type, start, stop or open, you do', 'starting again after a restart of the computer stays', "Start no run that the user stopped (`stopped at the user's word`", 'or put off (a rule in the journal)', '**`asksHere` is true**', 'before anything else run `Skill(skill="turbo-config", args="first-run")`']);
  assert.match(section(s, '## First: back from away mode?', "## turbo's own failures"), /^## First: back from away mode\?\n\nWhere Claude leads the project, only when the user has written since they left: a notice of the watch is not the user/);
  const attend = section(s, '## If the arguments are `attend <phase>`', '## Otherwise');
  inOrder(attend, ['`open: cd "<slot>" && claude`', '`work in: <slot>` and a `leave:` line instead of `open:`', '2. **GSD core.**', '7. **Hand back.**', '**A sitting in a slot from this chat**']);
  const slot = section(attend, '**A sitting in a slot from this chat**');
  inOrder(slot, ['Run `cd "<slot>"`, then `pwd` in a call of its own', 'back to the project folder after the hand-back', 'Claude Code put the shell back', 'start every command of the sitting with `cd "<slot>" && `', 'absolute paths under `<slot>`', 'add this to the prompt of every subagent', 'Claude Code may ask the user to allow', 'work around it with nothing', '`Give Claude this folder (Recommended)`', 'config folder --yes', 'nothing is lost', '`turbo-pause`', 'open Claude Code in the same project folder and write "go on"', 'hand the phase back', 'never a command to try']);
  const three = section(section(s, '## Answer the open questions'), '- a question with `sitting: true`', '4. For each answer');
  assert.match(three, /Where Claude leads the project ask it as a click instead: .*`Now \(Recommended\)` or `Later`/);
  const setup = section(s, '3. **Project setup (first run only).**', '4. **Clean tree.**');
  inOrder(setup, ['`init` gave the new project the way full', 'nothing goes to GitHub and nothing is deployed without asking', 'also when they gave no answer', '**The full way**']);
});

test('turbo-config: who leads comes first, the first run goes straight to the screen, whose words are shown as they stand; the second question has the three other ways', () => {
  const s = read('turbo-config');
  const two = section(s, '2. **The way.**', '\n3. **The preview.**');
  inOrder(two, ['With `first-run` ask nothing here: go to **Claude leads: the screen**', 'who leads the work in this project?', '«Кто ведёт работу в этом проекте?»', '`Claude leads everything` («Всё ведёт Claude»)', "`Only turbo's settings` («Только настройки turbo»)", '`Keep it as it is` («Оставить как есть»)', '**The second question**', 'each entry of `ways` but `full`', '`Back`', '`Keep it as it is`']);
  assert.ok(!s.includes('Decide later'), 'a new project works one way already');
  const screen = section(s, '**Claude leads: the screen.**', '**What this skill does not set.**');
  inOrder(screen, ['nothing of it is written before their yes', '`turbo-run config offer --json`', 'Show every line of `say`, in order, word for word', '`noStart: true`', 'with `question` and `options`, labels and descriptions as they are', '`turbo-run config apply <its apply, in order> --yes --json`', '`record.way_deploy`', '`folder.applied`', '`apply` is null: the second question', 'as the last line of the screen offers', '`--no-deploy` for `--deploy`', '`--no-folder`', 'drop `--without decide`', 'No answer: write nothing and end', '`folder.undo`', '**The full way**']);
  // a clone asks its own person; another way at the first run leads back; the settings Claude makes itself, never a token
  assert.match(s, /`asksHere` is true: .*Go to \*\*Claude leads: the screen\*\* at once, as with `first-run`, and offer no "keep"/);
  assert.match(s, /With `first-run` this option is `Back` \(«Назад»\) instead: the screen again/);
  assert.match(s, /made PRIVATE unless they want it public\. .*`turbo-run journal where`.*`Make the repository private \(Recommended\)` or `Stop`: push nothing/);
  assert.match(section(s, '**What this skill does not set.**'), /Claude leads: do not send the user there\. Set such a key yourself.*tell the user in one sentence what it does\. Only a token stays theirs/s);
  // the flags the screen's options carry are the command's
  for (const o of leadOffer('en', { github: 'on', keepFile: true }).options.filter((x) => x.apply)) for (const f of o.apply.filter((x) => x.startsWith('--'))) assert.ok(CONFIG_USAGE.includes(f), f);
  for (const c of ['config offer [--json]', 'config folder (--dry-run | --yes)', 'config told']) assert.ok(CONFIG_USAGE.includes(c), c);
  assert.match(section(s, '**Stop and start again.**', '**Claude leads: the screen.**'), /Claude leads: do it yourself: read .*turbo-autonomous\/SKILL\.md/);
});

test('turbo-pause: the order of a pause, by measured facts, with no secret and no pause file of GSD\'s; it works without lead and never for a worker', () => {
  const s = read('turbo-pause');
  assert.match(s, /^---\nname: turbo-pause\ndescription: .+\nargument-hint: ""\nallowed-tools: \[Bash, Read, Write, Edit\]\n---\n/);
  inOrder(s, ['**Not for workers.**', 'never print the environment', '1. **Nothing new starts.**', '2. **Commit the work**', '3. **Measure.**', 'never what you remember', '4. **The entry.**', '- NOW (<UTC time>, session <id>)', '**the first task of the next session**', "the user's own words", 'No secret goes in', '5. **Write it.**', 'journal entry <file> --dry-run', '`--replace-now`', 'journal rotate', '6. **GSD\'s own notes**', 'only while no turbo run goes on', 'leave it alone', 'else the words `turbo-run journal show`', 'Never run `/gsd-pause-work`', '7. **Commit.**', 'STATE.md whenever point 6 changed it', '`in git: no`: nothing of the journal goes into git', '8. **Send**', 'never with force', 'shows a refused push', '`git diff <remote>/<branch>..HEAD', '9. **Tell the user**', 'done:', 'under way:', 'waits for you:', 'type `/clear`, then write "go on"', '«продолжай»', 'sent:', 'no new work after the pause']);
  assert.ok(!s.includes('lead: true'), 'any project can pause');
});

test('the other skills name the way: adopt starts a led run on a yes of its own, update tells an older project once, the milestones give nothing to type', () => {
  const adopt = section(read('turbo-adopt'), '7. **Way of working**');
  inOrder(adopt, ['on the way full now', '**Claude leads: the screen**', '`Start the phases now (Recommended)`', "turbo-run journal rule 'the user put the start of the phases off", 'the one exception to the rule at the top', 'On another way remind the user of the command']);
  inOrder(read('turbo-update'), ['Where Claude leads the project', '`untold` true', 'Say it once, in one sentence', 'until then the project works as before', '`config told`']);
  for (const n of ['turbo-new-milestone', 'turbo-plan-milestone']) assert.match(read(n), /Where Claude leads the project .*name no command to the user/, n);
});
