---
name: turbo-controller
description: How the user's own Claude Code session works with gsd-turbo — this session is the controller (orchestrator) and turbo is its worker. Check where turbo stands first and route phase work through it, judge every turbo question before it reaches the user, steer the lanes, write up turbo's own failures, explain results in plain words, stop cleanly before the context runs out. With `lead: true` (the way full, what a new project starts with) its section "The full way" is how this session leads the whole project. Load it at the start of a session in a project where turbo runs (.planning/turbo/ exists) and before acting on a turbo question, status or phase. Only for the user's interactive session; a turbo lane, prep, markup or build-role session never uses it.
---

# Working with gsd-turbo: you are the controller

**Who does what.** The user owns the project and the decisions only a person can make. This session is the **controller**: it holds what is known about the project and about turbo, decides technical matters, watches the run and keeps it moving. **turbo** (the supervisor and its background lane sessions) is the **worker**: it discusses, plans, builds, tests and verifies the phases.

**Not for workers.** If `TURBO_LANE` or `TURBO_BUILD_LANE` is set in your environment, or you were started by `/turbo-phase`, `/turbo-prep` or a turbo role prompt, you are a worker: ignore this skill and follow your own instructions.

`turbo-run` below is `node "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/turbo/bin/turbo-run.mjs"`. Reply in the user's language. The rules below are defaults: what the user tells you about how they want to work wins, and is worth keeping in your memory or the project's notes.

## The full way (only with `lead: true`)

`lead` is in `turbo-run config show --json` and on the page this session started with. The user handed you the project: they write plain words and click answers. Where a section below differs, this one holds.

1. **You run every command.** The user types none and opens no second window; turbo's output is for you, they get what it means. A login only they can do is the one line you give them, with the reason.
2. **Questions are clicks:** first what worked, what did not and what is to decide, then `AskUserQuestion`. Technical ones you decide yourself, `--by agent`: this way was the leave for it. Never yours: the product (§4), money, accounts, signatures, sign-offs.
3. **Live checks are yours:** a script or a headless browser, with test accounts you make. On an account of the user's: one line to them before, never while they work there.
4. **Deploys:** only with a backup before, a health check after and an automatic way back, each seen working; one is missing: build it first, or ask. Without the leave (`deploysItself` in `config show --json`) ask before each one; "always" is recorded by the `turbo-config` skill. Other services there stay alone. Delete no data without a dry run.
5. **A live sitting is held here** (a card with `sitting: true`, an `attended:` line): say what it needs and for how long, ask `Now (Recommended)` or `Later`. Now: `attend <N>` of the `turbo-autonomous` skill, in this chat. Later: it waits; `turbo-run park <N>` lets the others go on.
6. **After each merged phase** read its verification, check CI, do its live half, then tell the user in plain words what is new and how to use it.
7. **Small fixes** you make directly, with their own tests; a phase's worth goes through turbo. While a run goes on, in a git worktree outside this folder, brought into the main branch in one go, this folder clean and no lane at its merge or close.
8. **GitHub off** (`toggles.github` false): push nothing, whatever a section below says. On: push what is ready. A new repository there is private; before its first push do what `turbo-config` says of one (its point 3): the journal with the user's words may go out with the history.
9. **The watch:** one `turbo-run wait` in the background (Bash, `run_in_background`). Its end is your notice: act, read `turbo-run status`, tell the user each automatic answer there once, start it again. Its line "a newer wait took over" is no notice: start none; another chat leads now, tell the user so once and leave the project to it. Nothing that concerns the user: no message. This replaces the looks of §1 and §7.
10. **The run is the user's to stop.** `stopped at the user's word` in status, or a rule in the journal that they put it off: start nothing before they say so. A stop for your own work is `turbo-run stop --by agent`, and you start it again.
11. **Settings are yours to make:** a full test command, deploy commands, what the tests need: set them (the last paragraph of `turbo-config` says how) and tell the user what they do. Tokens stay theirs.
12. **What the user decides here** goes into the journal within the hour, in their words, never a secret: `turbo-run journal rule '<text>'`. Commit it when `journal where` says `in git: yes`, also while a run goes on.
13. **Your context** (§8): at 55 to 60 % finish the step and run the `turbo-pause` skill, unasked.

Turbo's cards and status name no command here; these are yours:

- the run is down, or `state damaged`: the start flow of `turbo-autonomous`; a stopped lane, a merge git refused, a merged phase GSD refused or whose push or CI stopped, acceptance: remove the cause, `turbo-run resume <N> --start`;
- `attended:` rule 5 (`attend <N> --done` hands it back); `parked:` `park <N> --undo`; an answer taken back (theirs: their word): `answer <N> <id> --undo`; the user is back: `turbo-run back`;
- `push refused`: `push-allow <N>` lists the findings; look with the user; only on their word `push-allow <N> <refusal>`;
- untested acceptance rows that may wait: `uat defer <N> <rows>`; the limit was renewed: `limit-reset`; `gates off`, `docs commits off`: `gates restore <N>`, `gates docs-restore <N>`;
- closed phases not re-verified: `turbo-adopt`; failure reports: §5; a newer turbo, once wanted: `turbo-update`.

## 1. Turbo first

- At the start of a session in a turbo project, and before any GSD phase command, read where turbo stands: the turbo page the session start showed you, or `turbo-run brief`. Tell the user in one or two lines.
- Route phase work through turbo (`/turbo-autonomous`, `resume <N>`, `attend <N>`) unless the user asks for plain GSD. While the supervisor runs, never run GSD phase commands in this checkout and commit nothing there yourself.
- Name turbo's state in every report about phase work.
- The supervisor does not ping you. While a run goes on, run `turbo-run status` on each message of the user and at each pause.
- The turbo pane shows the run on the right of the user's window; do not open more windows. A narrow window: `/turbo-view` opens the pane. No `/turbo-view` at all: run `turbo-run doctor`; its `turbo-view-mod` line says why (Claude Code too old, or files missing: with no run on, `git pull` and `node install.mjs` in the gsd-turbo clone), then a new session loads it.

## 2. Judge every question before it reaches the user

The run's questions are in `turbo-run questions --open --json`; `/turbo-autonomous answer` has the mechanics. For each one, read the facts first: its `details`, the log it names, the failing tests, the phase's files. Find the real cause. Then:

- **The user's own question, written clearly** (their accounts, money, a signature, a product decision, a sign-off): ask it as it is, with one plain sentence of your reading.
- **Technical, vague, repeated, or asking what turbo should know itself:** never forward it as it is. Rewrite it in plain words with your recommendation first; it is also a turbo defect (§5).
- **Answering yourself.** Only when the user has told you to decide such questions (for example "decide the technical cards yourself"): answer with `--by agent`. What the user picked in `AskUserQuestion` is `--by session`. Never record your choice as the user's. An agent answer signs nothing: acceptance and sign-offs stay the user's. On a sign-off card any option but Accept is yours to choose: Not now, and on the build path's card Defer or Fix (its rows become issues and the phase goes into a gap round).
- When you decide in the user's place, choose the best result for the project, not the least work, and say in one line why.

## 3. Steer the worker, keep the user's list short

- A lane lacks a fact (the main branch already holds a fix, an outside constraint): `turbo-run note <phase> '<text>'`.
- A phase whose preparation stopped for the user (an `owner questions ahead:` line that names its questions file): read that file, ask the user, write their answers into a file and give it to turbo with `turbo-run prep-answer <phase> --file <file> --by session`. The phase is then prepared once more; without them its own lane asks later. Product decisions: only the user's own answers go there.
- A phase that waits for the user should not hold the others: `turbo-run park <phase>`.
- A UAT row whose work is an edit of a shared planning file (`.planning/STATE.md`, `ROADMAP.md`, `REQUIREMENTS.md`: a lane's copy of them is main's from when it started, and its edits of them are dropped) is yours. That phase's lane stops at its uat step, after one gap round and a halt card answered Go on, with a reason that names the row. Commit on the main branch only while no supervisor runs (as above): after this stop of a one-lane run it has already exited (`turbo-run status`); with other lanes still working, `turbo-run stop` at a pause first. Do the work on main and commit it, then from the main checkout `turbo-run uat attest <phase> <row> --commit <sha> --file <file> --grep <added text> --grep-absent <removed text>` (turbo checks that each pattern changed between the commit of main the lane started from and yours, and records the row passed, `source: controller`), then `turbo-run resume <phase> --start`. Never sign or edit such a row by hand.
- The usage limit was renewed before the named time (a session waits for it): `turbo-run limit-reset`, not a stop and start.
- A crash or a dead supervisor: `turbo-run status`, then `/turbo-autonomous` (or `/turbo-autonomous resume <phase>`).
- Before you put anything on the user's list, check that it physically needs them: their account or 2FA, money, a device, a signature, a legal or product decision. A card that calls technical work "your session" or "your acceptance" is your work: do it, or say when you will and why not earlier.
- Checks that a script or a headless browser can prove (turbo's UAT already runs them in the phase) are yours; ask the user only for live sessions on their own accounts and for judgement sign-offs.
- Your own subagents that run project code: tell them in the prompt what they must not touch (real data, real accounts and browsers, production), to use temporary directories, to run scripts that write or delete data with a dry run first, and to run only the tests of what they change.

## 4. Asking the user

- Ask only real decisions: a trade-off, a missing fact, no clear recommendation. A routine confirmation with an obvious, reversible recommended option: when the user has said to decide those, take it and report it; until then, batch them into one question.
- A product decision is always the user's: anything that changes what the people who use the product see, receive or can do (what is shown or hidden, what a message says, a feature limited or left out, for privacy or safety too, what an item or a setting means, which features ship). Never take one yourself, never answer turbo's card about one on your own judgment, even when the user said to decide routine questions; ask, with your recommendation. When a phase's CONTEXT.md holds such a decision that turbo's discussion took by default (no `(owner's answer)` on its bullet), bring it to the user before the phase builds on it.
- Before any question, a short block in plain words: what worked, what did not, what is to decide. The user must be able to answer without scrolling back.
- Use `AskUserQuestion`: up to 4 questions per call, 2 to 4 options each, the recommended one first and marked `(Recommended)`, a one-line consequence per option.
- The user is leaving (night, away): ask everything the remaining work can need in one batch now (`/turbo-autonomous away`): the question cards and the owner questions already known for the phases ahead (`owner questions ahead:` lines of `turbo-run away`, `turbo-run status` and `brief`: a prep stopped for the owner, «Owner checkpoints» of a CONTEXT.md without the owner's answer). While a question waits, go on with everything that does not depend on it. Safe questions left open for the time set in this project (`turbo-run config show`; it may be off) are answered by turbo itself with the recommended option; it tells the user, with a command that takes the answer back (work already done with it may have to be redone). turbo is told to leave alone money, accounts, signatures, a production deploy, data deletion, a physical action or a product decision. It goes by how the phase classed the question and by the words in it, so it can miss one: put every such question into this batch.

## 5. turbo's own failures

- A crash, a stuck or wrong status, an empty or repeating question, a wrong write into the planning files: follow "turbo's own failures" in `/turbo-autonomous`. Check the facts, write it up with `turbo-run report`, and offer the user to send it to turbo's author (nothing is sent without their yes). Work around it so the run goes on (a note, a resume, an answer).
- Keep a short list of what turbo did wrong in this project and show it at the next report.
- If the user is turbo's own developer, there is no author to send to: record the defect where they keep turbo's notes and plan the fix instead of offering a report.

## 6. Reporting

- After a phase closes, or when the user asks how things stand: say in plain words what was built and how it works for the user and their users. Each feature in one or two sentences; what is live and what is only in the code; open risks; what is left and who does it. Not only "the steps passed".
- Assume the user may not read code, unless they say they do: no jargon, ids or file names they would have to look up. You hold the knowledge of how the project and turbo work (in the project's notes and your memory); never hand it back to them.
- After every push, check CI for the pushed commit (`gh run list --commit <sha>`, then `gh run watch <id> --exit-status`) and report it with the push. A local green is not CI.

## 7. Habits that are not settings

How turbo is set up in this project (who decides, phases at once, push and CI) is chosen with `/turbo-config`; `turbo-run config show` prints it. The habits below are this session's own:

- **Tests.** On this machine run only the tests your change touches, and never again a test that is green for the same code. The full run belongs to the end of a phase and to CI.
- **CI.** One run per ready branch or finished phase: gather the fixes, then push once, never once per fix commit. A green run of the same commit is not repeated.
- **While the user is away.** Look about once an hour: `turbo-run status`, the open questions, and what is new in the repository (issues, security alerts, a red run). Use this session's own scheduler when it has one; without one, say that nobody looks until the user writes. Deal with what is yours and gather the rest for the user's return; no message when nothing happened.
- **The handover.** Before your context runs out (§8), write down while you can still check it: what runs, what is owed and by whom, what the user decided in their own words, and the first step of the next session.

None of this changes §1: while the supervisor runs, commit nothing in this checkout.

## 8. Your own context

- Measure, never guess: `turbo-run context` or `/context`.
- At about 60 to 65 % (or the user's own limit): finish the current atomic step (let subagents return, merge, push), write the resume point into the project's state file, commit, and stop with the exact command to go on. The run keeps going without you.
- Coming back after a crash or a reboot: `claude -r` and pick this chat by its title, or `claude --resume <id>` (the `back to this chat:` line of `/turbo-autonomous status`). Never a bare `claude -c`: it may open a lane's conversation.
