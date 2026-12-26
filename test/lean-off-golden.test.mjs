import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DELETE_RULE, WINDOW_RULE, WINDOW_RULE_LINE, laneSystemPrompt } from '../lib/lane-prompt.mjs';
import { fanoutJobs, prologueJobs } from '../lib/phase-jobs.mjs';
import { sha256, stripLean } from './helpers/lean.mjs';

// Stage 6 L2, Review Focus 1: with lean off every skill line, lane prompt and job list stays stage-5's. The fixture was
// written once on the stage-5 code (GOLDEN_WRITE=1); every later change must keep it.
const FIXTURE = 'test/fixtures/lean-off-golden.json';
const step = (capId, ref = {}) => ({ kind: 'step', capId, ref });
const safe = { phase: '3', turboRun: 'node /t/turbo-run.mjs', contextPct: 55, autonomy: 'standard' };
const PROMPTS = {
  safe,
  full: { ...safe, mode: 'full', tmpDir: '/tmp/lane-3', pushMode: 'after-wave', slots: true },
  max: { ...safe, mode: 'full', autonomy: 'max' },
};
const P = { phase: '3', hooks: [step('research'), step('ui'), step('ai-integration'), step('intel', { command: 'intel api-surface' })], artifacts: { plans: [] }, frontend: true, goal: 'an LLM agent' };
const F = { phase: '3', active: ['security', 'ui', 'code-review', 'nyquist'], artifacts: { uiSpec: '03-UI-SPEC.md' } };

// Deliberate changes of the lean-off text since stage 5, per skill [now, stage-5's]: each is put back before the hash,
// so the fixture stays stage-5's and every other line stays pinned. v0.5.1: the fan-out commit names the gates that ran;
// v0.7.0: the inbox's note messages.
// The no-window rule (seen live 2026-12-04), a Conventions line of both lane skills, handed on to every subagent.
const WINDOW_LINE = `\n- ${WINDOW_RULE} Subagents do not see this skill: add this rule, from Open no window to desktop applications, unchanged, at the end of every subagent prompt you send or a GSD workflow builds, next to the temporary-files paragraph.`;
const SINCE_STAGE5 = {
  'turbo-phase': [[
    '`gsd-tools commit "docs(phase-N): gate fan-out (<gates>)" --files <each of the phase\'s SECURITY.md, UI-REVIEW.md and REVIEW.md that exists>`, where `<gates>` names only the read-only gates point 3 ran, in this order: `security`, `UI review`, `code review`, comma-separated (only the code review ran: `docs(phase-N): gate fan-out (code review)`).',
    '`gsd-tools commit "docs(phase-N): gate fan-out (security, UI review, code review)" --files <each of the phase\'s SECURITY.md, UI-REVIEW.md and REVIEW.md that exists>`.',
  ], [
    // v0.7.0: note messages in the inbox (turbo-run note, a parked phase, the main branch moved)
    " `note` messages → information for this phase, from the owner (`turbo-run note`) or from turbo (a phase this one depends on is parked: it started without that phase's work). Take each into account in every later step, and put it in the prompt of every subagent you dispatch after it (planner, checker, executors, fixer) under a heading \"Notes for this phase\"; the plan and the owner's answers still decide. A note that says the main branch already holds a fix or a change: run step **integrate** before acting on anything it touches.",
    '',
  ], [
    // v0.8.1: the phase's name in single quotes (a ROADMAP name with `$`, a backtick or `"` broke the command)
    "--name '<phase_name from init phase-op>' --plans <the plan count>",
    '--name "<phase_name from init phase-op>" --plans <the plan count>',
  ], [
    // v0.11.0: the TDD RED evidence record goes where GSD's tdd.md says (GSD 1.22 #5879 names .gsd/tdd-evidence/)
    "and that GSD's TDD RED evidence record goes where GSD's `references/tdd.md` says (`.gsd/tdd-evidence/` from GSD 1.22 on; only when it names no place, `.planning/turbo/run/tdd/` in the checkout).",
    "and that GSD's TDD RED evidence record goes under `.planning/turbo/run/tdd/` in the checkout.",
  ], [
    // v0.11.0: the lane skips verify-work's deep-verify step (GSD 1.23 #3858; its browser is denied in a lane)
    ' Of its verify:pre steps, skip the `deep-verify` step (on only when the project sets `workflow.deep_verify`, GSD 1.23 and later): its gsd-behavior-verifier drives a browser, which the lane guard denies, and turbo-uat has already run the browser checks on the loopback stand.',
    '',
  ], [
    // v0.11.0: the prologue's own §5.5 only on a GSD core older than 1.21 (GSD 1.21 #5982)
    '6. Validation strategy, on a GSD core older than 1.21 only (read `<gsd-core>/VERSION`; from 1.21 plan-phase runs its §5.5 itself even when research exists: skip this point): plan-phase',
    '6. Validation strategy: plan-phase',
  ], [
    // v0.11.0: the context pause names its role on GSD 1.24 and later (#6796/#6798)
    "run the `gsd-pause-work` skill (on a GSD core 1.24 or later, `<gsd-core>/VERSION`, with the argument `--role turbo-pN`: its pause files are then the lane's own, `HANDOFF.latest.turbo-pN.json` and `.continue-here.latest.turbo-pN.md`, never the project's `.continue-here.md`), run",
    'run the `gsd-pause-work` skill, run',
  ], [
    'run `gsd-pause-work` (`--role turbo-pN` as above), `turbo-run state-sync N`',
    'run `gsd-pause-work`, `turbo-run state-sync N`',
  ], [
    // v0.11.14 (#50): what integrate took from the lane's own edits of the shared planning files, and its lost state
    " Lines `dropped: <file>: …` after them name this phase's own edits of those three files that main's copy replaced (the phase's inbox gets the same as a note): they are gone from this branch, so never count on them later; this phase's results belong in its phase directory, and an edit of those files that must reach the main branch is not this lane's.",
    '',
  ], [
    "\n   - exit 5 with `lost: <file>: <hunks>` lines: the resolution you staged left out changes this phase made there; integrate commits nothing (a merge you committed yourself is checked the same). Put each back on top of the main branch's change, `git add` the file and run `turbo-run integrate N` again. When one cannot be kept that way (you redid it in another form on top of main's change, or it no longer fits), **stop for the owner** with a decision (`turbo-run ask N`): the file and the change, in plain words; the options: keep the merge as it is resolved (then `turbo-run integrate N --keep-resolution`, which commits that same resolution only), or stop the phase here.",
    '',
  ], [
    // v0.11.19: a product decision is the owner's — the lane's discussion stops for it, --auto-ok never marks it
    "with the arguments `N --auto`: assumptions mode, recommended answers for technical choices, no questions about them (G5). A product decision is never taken by its recommended option or a default, unless the requirements or the owner's answers already record the owner's own word on it. A product decision is anything that changes what the people who use the product see, receive or can do: what is shown or hidden, what a message says, a feature limited or left out (for privacy or safety too), what an item or a setting means, which features ship. For one, **stop for the owner** (a product decision) with a decision card without `--auto-ok`; with their answer, write it into CONTEXT.md as that decision's bullet and end the bullet with (owner's answer). When it",
    'with the arguments `N --auto`: assumptions mode, recommended answers, no questions (G5). When it',
  ], [
    'Add `--auto-ok` only when every option can be undone later, none touches money, accounts or logins, a deploy or production, deleting data, a signature, passwords or a live check, and the question is not a product decision (step **discuss** says what one is):',
    'Add `--auto-ok` only when every option can be undone later and none touches money, accounts or logins, a deploy or production, deleting data, a signature, passwords or a live check:',
  ], [
    // the class of a question follows what its answer would do (the word list of the automatic answers is a net only)
    ' Judge what the answer would do, not the words you use: an option that removes data that cannot be made again, puts something on a server, spends or commits to spending money, or accepts terms never gets `--auto-ok`; when unsure, leave it out.',
    '',
  ], [
    ' The class follows what the answer would do, not the words used: removing data that cannot be made again, putting something on a server, spending or committing to spend money, or accepting terms is never a plain `decision`; when unsure, `consent`.',
    '',
  ], [
    // v0.13.2: a fan-out that starts again takes the gates its commit does not cover
    " When this step ran before (`git log --format=%s` has the phase's `docs(phase-N): gate fan-out` commit of point 5), take `turbo-run jobs N regate --json` instead: only the gates without a committed report, or whose inputs changed since it (add a job's `paragraph` to its prompt); an empty list → point 7.",
    '',
  ], [
    // v0.13.2: the re-test of a UAT gap round's rows (turbo-run uat retest)
    " Then, when `<phase dir>` has a UAT file, `turbo-run uat retest N` (a session may have ended between a gap round and its re-test): it puts each `issue` row whose gap plans ran after its check back to `[pending]` and names them; commit the UAT file when it named any: `gsd-tools commit \"test(phase-N): UAT issues back to pending for the re-test\" --files <the UAT file>`.",
    '',
  ], [
    '`passed` → done, unless a row of the UAT file is `[pending]` (`turbo-run uat plan N` lists items): then point 2;',
    '`passed` → done;',
  ], [
    // v0.13.2: a sign-off card signs only the rows it shows whole
    " A card signs only the rows it shows whole: `not on this card: …` names the others, which wait in `sign` again when this step starts again; exit 1 saying that no card can show a row whole → `turbo-run lane-status N needs-owner --reason \"<that some items are too long for a card, and the owner request file that has them>\"`. The owner's Accept signs exactly the card's rows",
    " The owner's Accept signs exactly those rows",
  ], [
    // v0.13.3: a change of the owner's answers or of turbo's own files is put back on the branch
    " A line `put back: <file>: …` names a change of the owner's answers, of turbo's own files under `.planning/turbo/` (its `config.json` outside `test.*`, `lanes.install`, `lanes.env` but for `ANTHROPIC_*`, `lanes.preflight`, `lanes.gates`, `uat.boot`, `uat.base_url` and `uat.seed`) or of GSD's settings in `.planning/config.json`, which only the main folder changes: never make it again; when the phase needs it, ask the owner.",
    '',
  ], [
    ', then `turbo-run uat retest N`, and commit the UAT file as in point 0: a gap plan\'s SUMMARY alone proves no fix, and only a `[pending]` row is checked again. Then repeat points 1–5;',
    ', then repeat points 1–5;',
  ], [
    // v0.13.6: research left in a sentence was read as none
    " Under External Research in the discussion log, write each topic left to the phase's research as a list item of its own (`- <topic>`), never as a sentence; leave the section out when no research was made and none is left.",
    '',
  ], [WINDOW_LINE, '']],
  'turbo-prep': [[WINDOW_LINE, ''], [
    // v0.11.20 (journal 2026-12-14 13:10Z): a stop for the owner ends owner-needed with its questions kept, never failed
    '4. Every **stop for the owner** of those sections (a product decision discuss may not settle, a question no option qualifies for) goes to **Stop for the owner** below; every **fail**, and every other way into their **Stopping early**, goes to **Stop**.',
    '4. Every **stop for the owner** and every **fail** of those sections, and every way into their **Stopping early**, goes to **Stop** below instead.',
  ], [
    `## Stop for the owner

A decision only the owner takes is no failure. The phase's own lane asks the owner when it runs discuss, and turbo shows your questions to the owner's session now, so they can be answered ahead. Turbo prepares this phase again only when the owner's answers are in (\`turbo-run prep-answer\`, which is never yours to run); that prep starts from the main branch, and its rules hold a paragraph that starts with \`The owner's answers:\`.

1. Wait until every subagent you started has finished and its result has arrived. List every decision of the phase that needs the owner, not only the first one you met, and none that the file of the owner's answers settles (when your rules name one).
2. With the Write tool, write the file \`owner-questions.md\` into your temporary directory (the lane rules name it; when you run by hand, the system's temporary directory): plain text, one block per question, each with the decision it settles (its D-NN when the discussion numbered it), what the requirements, the design and the code already say about it, and its options as you found them, the one you recommend first and marked so.
3. Run \`turbo-run gates docs-restore N\` and do point 1 of **Finish**, so that this slot can take its next job (turbo keeps your commits aside), then run \`turbo-run lane-status N owner-needed --job prep --reason "<one line: the decisions that need the owner>" --questions <the full path of that file>\`, and end your turn. Exit 1 with \`refused: …\`: correct what it names and run it once more; refused again → **Stop** with its line.

`,
    '',
  ]],
};
// The same for the lane prompts (rule 7, the temporary-files rule), [now, stage-5's].
const PROMPT_SINCE_STAGE5 = [[
  // v0.11.0: as the turbo-phase pair above
  "GSD's TDD RED evidence record goes where GSD's references/tdd.md says (from GSD 1.22 on: under .gsd/tdd-evidence/ at the root of the checkout you work in, a folder that ignores itself, and nowhere else); only when tdd.md names no place for it, under .planning/turbo/run/tdd/ in the checkout (git ignores that folder);",
  "GSD's TDD RED evidence record, which its classifier reads only from inside the project, goes under .planning/turbo/run/tdd/ in the checkout (git ignores that folder);",
], [
  // v0.11.7: the no-window rule, a line of its own, handed on to every subagent (as the WINDOW_LINE of the skills)
  `\n${WINDOW_RULE_LINE}`,
  '',
], [
  // v0.13.1 (#55): the rule on deletes ends the temporary-files rule
  ` ${DELETE_RULE}`,
  '',
]];
const promptText = (opts) => PROMPT_SINCE_STAGE5.reduce((s, [now, was]) => s.split(now).join(was), laneSystemPrompt(opts));
const skill = (name) => {
  let text = stripLean(fs.readFileSync(`skills/${name}/SKILL.md`, 'utf8'));
  for (const [now, was] of SINCE_STAGE5[name] ?? []) {
    assert.equal(text.split(now).length, 2, `${name}: the v0.5.1 line appears once`);
    text = text.replace(now, () => was);
  }
  return sha256(text);
};
const prompts = (extra) => Object.fromEntries(Object.entries(PROMPTS).map(([k, v]) => [k, sha256(promptText({ ...v, ...extra }))]));
const current = () => ({ turboPhase: skill('turbo-phase'), turboPrep: skill('turbo-prep'), lanePrompts: prompts({}), prologue: prologueJobs(P), fanout: fanoutJobs(F) });

test('lean-off golden: the skills without their Lean text, the lane prompts and the job lists are stage-5 byte for byte', () => {
  if (process.env.GOLDEN_WRITE === '1') {
    if (fs.existsSync(FIXTURE)) throw new Error(`${FIXTURE} exists: the golden is written once, on the stage-5 code`);
    fs.writeFileSync(FIXTURE, `${JSON.stringify(current(), null, 2)}\n`);
  }
  const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  assert.deepEqual(current(), fixture);
  assert.deepEqual(prompts({ lean: false }), fixture.lanePrompts);
});
