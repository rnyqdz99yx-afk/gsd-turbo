<div align="center">

# gsd-turbo

**Say what you want in one Claude Code chat. Claude leads your [GSD](https://github.com/open-gsd/gsd-core) project: the milestone is built in the background, phase by phase, and you are asked only when it really needs you.**

[![CI](https://github.com/rnyqdz99yx-afk/gsd-turbo/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/rnyqdz99yx-afk/gsd-turbo/actions/workflows/ci.yml)
[![Version](https://img.shields.io/github/v/tag/rnyqdz99yx-afk/gsd-turbo?label=version)](https://github.com/rnyqdz99yx-afk/gsd-turbo/tags)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Claude Code ≥ 2.1.290](https://img.shields.io/badge/Claude%20Code-%E2%89%A5%202.1.290-d97757)
![GSD 1.16–1.25](https://img.shields.io/badge/GSD-1.16%E2%80%931.25-6e40c9)

English · [Русский](README.ru.md)

<img src="docs/images/live-view.png" alt="The turbo live view in a Claude Code session: a phase on the build path, its slices as a bar and the ones at work, a question you can answer ahead, what comes next, the phase steps" width="640">

</div>

> [!WARNING]
> **Beta.** gsd-turbo is young. It has been used for real on several projects, mostly on Windows; its tests also run on Linux and macOS. Background sessions work **without asking for permission** (`bypassPermissions`) and use your Claude plan's limits noticeably faster than plain GSD. Read [Before you start](#before-you-start).

## Start

You need Node.js ≥ 20, git, Claude Code ≥ 2.1.290 and GSD core 1.16.x to 1.25.x (`npx @opengsd/gsd-core@1.25`).

**1. Install.** Tell Claude Code (it finds what to do in [AGENTS.md](AGENTS.md)):

```text
Install https://github.com/rnyqdz99yx-afk/gsd-turbo
```

Or do it yourself, in any terminal:

```sh
git clone https://github.com/rnyqdz99yx-afk/gsd-turbo
node gsd-turbo/install.mjs
```

**2. Open your project.** Open a **new** Claude Code session in the folder of your GSD project and confirm that you trust it. Turbo's skills and its view load when a session starts, never into one already open.

**3. Say what you want.**

```text
Run the rest of this milestone with turbo
```

Claude checks the machine, sets turbo up and shows you one screen: what it will do by itself from now on, and what needs your yes. That yes covers sending your code to GitHub after each finished phase, putting the project on a server without asking you each time, and one folder in Claude Code's settings of this project. Without it no code is sent and nothing is deployed. Then the work starts.

**From here on one chat is enough.** Write "how is it going?", "go on" or an idea of yours, and click the answers when Claude asks. You type no turbo command and open no second window. Claude starts and stops the work, answers the technical questions, does the live checks and tells you in plain words what is new after each phase. You may close the chat: the phases go on, a desktop notification says when you are needed, and in a new chat (or after `/clear`) "go on" picks the work up at the same place. [What exactly Claude does when it leads](docs/reference.md#claude-leads-the-project-the-way-full).

- **No GSD project yet?** Ask Claude to start one with GSD (`/gsd-new-project`), then come back to step 3.
- **The milestone already runs on plain GSD?** Say "move this milestone onto turbo": Claude shows where it stands, asks everything at once and changes the settings in a commit you can revert ([how](docs/reference.md#adopting-a-running-milestone)).
- **Turbo was set up here before v0.13.0?** Nothing changes by itself. Say "lead this project yourself" to switch.
- **You would rather give the commands?** See [If you want to drive it yourself](#if-you-want-to-drive-it-yourself).

## What it does

`/gsd-autonomous` runs your milestone inside one Claude Code session: it stops when the context fills up, waits for you at every decision and runs the full test suite again and again. gsd-turbo hands the milestone to a small supervisor process instead:

| | Plain GSD | gsd-turbo |
|---|---|---|
| Where a phase runs | in your session | in background sessions; you can close yours |
| Phases | one after another | up to 3 at the same time when they do not depend on each other, the next ones prepared ahead |
| Context limit | you `/clear` and start again | a fresh session picks up at the same step |
| Decisions | asks you each time | takes the recommended option and records it; what your product does, money, accounts and signatures come to you |
| A plan's checkpoints | wait for you at the stop | clickable questions you can answer **ahead**, in the session, the pane or Telegram |
| Quality checks | one after another | side by side where they can |
| Tests | the full suite after each wave | only the tests your change touches; the full suite at the end of the phase |
| `human_needed` checks | all yours | browser and HTTP checks run by the `turbo-uat` agent; only owner-only items are left |
| Next phase | you start it | starts by itself |

## How it works

```text
your chat: Claude leads (starts, answers, checks, explains; a quiet watch tells it what happened)
 └─ the supervisor, turbo-run (plain Node, no LLM)
     ├─ phase N, in its own copy of the repository
     │    discussion → research → work plan → parts built at the same time, tested at each merge
     │    → code review → goal check → security check → acceptance (UAT) → all tests
     ├─ context full, usage limit reached → goes on at the same step
     ├─ needs you?  → a question to click in your chat, the pane or Telegram; a desktop notification
     └─ phase done  → merged into your branch → push + CI (only if you said yes) → next phase
```

By default code conducts a phase, and the model works only in short sessions, each with one role: planner, builder, fixer, reviewer, verifier ([build path](docs/reference.md#build-path-turbo-run-build)). A phase that path cannot take runs through the same steps in one background session ([/turbo-phase](docs/reference.md#inside-a-phase-turbo-phase)).

It never edits GSD's files: it works through `gsd-tools`, GSD's own skills, agents and workflows, and a [short list of GSD settings](docs/reference.md#gsd-settings-turbo-writes).

## Before you start

- **Permissions.** Background sessions run with `--permission-mode bypassPermissions`, so nobody has to approve tool calls. Your Claude Code hooks still apply. For a stricter first run choose the way `careful` (below), which turns the build path off, and set `lane_permission_mode` in `.planning/turbo/config.json` ([config](docs/reference.md#config)); on the build path the sessions always bypass permissions.
- **Usage.** Several sessions work at once, with helpers and automated acceptance checks. Expect to reach your plan's limits faster than with plain GSD. The sessions of the build path run on Opus, the other background sessions on your default model.
- **Your disk.** Phases work in their own copies of the repository, with their own dependencies, in the folder `<project>.turbo` next to the project. Turbo marks these copies as trusted in Claude Code's global config.
- **GSD's settings.** Turbo makes GSD leaner in this project and lowers the thinking effort of three of GSD's agents, for every project on this machine (a level you set yourself stays); `turbo-run lean off` puts the project's settings back and says how to undo the rest ([lean mode](docs/reference.md#lean-mode)).
- **GSD version.** Tested with GSD core 1.16.x to 1.25.x. On a newer GSD `turbo-run doctor` checks what turbo reads from it and keeps working with a warning when the checks pass; it drops to a safe mode when they do not or when GSD is older, and refuses to start if GSD changed incompatibly.
- **What stays yours.** The product, signatures, your accounts on third-party sites, physical devices, 2FA, money. The run does everything else first, then stops and asks.
- **Questions you leave open.** A safe one, such as a plan's recommended choice or a check its automated evidence decides, is answered by turbo itself after 10 minutes in a new project (an hour in the way `standard`, never in `careful`). You are told, and it can be taken back ([which ones](docs/reference.md#owner-questions)).
- **Safety.** Of turbo's processes only the supervisor pushes, never with force, and it looks for secrets first. The sessions are told never to rewrite published history, never to delete data without a dry run and never to overwrite a running program; these are instructions, not locks. A deploy by Claude needs your yes, a backup before, a health check after and a way back it has seen working. Details in [Safety](docs/reference.md#safety).
- **Update and uninstall.** Ask Claude to update turbo (`/turbo-update`). To remove it, run `node install.mjs --uninstall` in a clone ([what to check first](docs/reference.md#uninstall)).

## If you want to drive it yourself

Tell Claude "I want to lead turbo myself", or run `/turbo-config` and pick **Only turbo's settings**: three sets of them, `orchestrator` (sends your code to GitHub), `standard` and `careful` (send nothing); each change is shown before it is written ([ways of working](docs/reference.md#ways-of-working-turbo-config)). Then these commands are yours, in a Claude Code session in the project:

| Command | What it does |
|---|---|
| `/turbo-autonomous` | start the rest of the milestone (`--only N`, `--from N --to M`, `--all`) |
| `/turbo-autonomous status` | what runs now and what waits for you |
| `/turbo-autonomous answer` | answer the open questions |
| `/turbo-autonomous away` | answer ahead everything that can be, then leave; `back` shows what happened |
| `/turbo-autonomous attend N` | run the rest of phase N here with you (for plans that need a device, a login…) |
| `/turbo-autonomous resume N` | go on with a phase that stopped, after you did what it asked for |
| `/turbo-autonomous stop` | stop the supervisor and its sessions |
| `/turbo-adopt` | move a milestone already running on plain GSD onto turbo: where it stands, the closed phases turbo skips, all questions at once, one commit, and at a first set-up one more for the way of working (to undo both, revert that one first); then `/turbo-autonomous` ([details](docs/reference.md#adopting-a-running-milestone)) |
| `/turbo-config` | choose who leads and how turbo works in this project: how many phases run at once, who answers its questions, whether it sends the code to GitHub ([details](docs/reference.md#ways-of-working-turbo-config)) |
| `/turbo-plan-milestone` | prepare the next phases ahead without running any; `/turbo-new-milestone` starts a new milestone first ([details](docs/reference.md#prep-and-lane-markup)) |
| `/turbo-pause` | stop cleanly before the chat's context runs out, with a journal entry the next chat goes on from ([details](docs/reference.md#the-journal-turbo-run-journal)) |
| `/turbo-update` | install the newest turbo: shows both versions and what changed, never replaces turbo while it runs ([details](docs/reference.md#update-turbo-update)) |
| `/turbo-controller` | how your Claude Code session works with turbo; it loads this by itself |
| `/turbo-view` | open the pane when your window is too narrow for it to open by itself |

`turbo-run` in this page stands for `node ~/.claude/turbo/bin/turbo-run.mjs`; the installer does not put it on your PATH. All its commands are in the [reference](docs/reference.md#use).

Your session still helps: it checks where turbo stands before any phase work, reads the logs behind each question and puts it to you in plain words with a recommendation, writes up turbo's own failures, and says after each phase what was built. It answers technical questions itself only when you told it to, and records them as its own answers, never as yours.

## Optional extras

Ask Claude for any of these, or set it up yourself:

- **Telegram** — get the questions and answer them with buttons away from the computer ([setup](docs/reference.md#telegram-optional)).
- **Push and CI** — the supervisor pushes and watches GitHub Actions; a red run goes back to the phase to fix ([setup](docs/reference.md#push-and-ci-optional)).
- **Targeted tests** — on when a full test command is known at the set-up ([how it decides](docs/reference.md#what-happens)).
- **Services your tests need** — a database or a cache is started before the tests, with its own values in each copy ([setup](docs/reference.md#services-the-tests-need)).
- **Autostart after a reboot** — `turbo-run autostart on` brings this project's supervisor back at logon when a run was going; `off` removes it ([what it sets up](docs/reference.md#after-a-crash-or-a-reboot)).
- **A work plan made ahead** — `prep.slice_ahead` writes the next phase's plans while this one is still being checked; off by default ([how](docs/reference.md#a-work-plan-made-ahead)).

## Troubleshooting

Tell Claude what you see; it knows where to look. By hand:

**No `/turbo-view`, no pane, Claude does not lead.** Open a new Claude Code session: a session that was already open when turbo was installed never gets them. Still missing? Run `node ~/.claude/turbo/bin/turbo-run.mjs doctor` in the project: its `turbo-view-mod` line says why. Claude Code older than 2.1.290 has no mods (update it, then run `node install.mjs` again in a gsd-turbo clone). Missing mod files: `node install.mjs` again. `"turbo-view@skills-dir": false` in `enabledPlugins` of your Claude Code settings turns it off.

**After a crash or a reboot.** Open Claude Code in the project folder and write "go on": the phases whose sessions died with the machine go on where they stopped. To get your old chat back, use `claude -r` and pick it by its title; a bare `claude -c` opens the latest conversation in the folder, which may be another one. When you lead turbo yourself, start the supervisor again with `/turbo-autonomous`, unless autostart is on ([details](docs/reference.md#after-a-crash-or-a-reboot)). A supervisor that dies without a word is told to you once, on the desktop and in Telegram, by the turbo pane in your session or by a running phase. If the crash damaged the supervisor's state file, the pane and the status say so, and the next start keeps the file aside and rebuilds the run from the phases' own records, saying what it recovered and what not.

**When turbo itself fails.** turbo is young, and you should not have to notice or describe its bugs. Your Claude Code agent does it: when it sees turbo misbehave (a crash, a stuck supervisor, a status that contradicts the facts, an empty question card), it checks the facts, writes the failure up and asks you whether to send it to turbo's author. Say yes and it becomes an issue in this repository, filed from your own GitHub account with `gh`; without `gh` you get a link that files the same report from a browser. A report holds turbo's versions, your system, turbo's own error text and code locations and the agent's short description, with paths, names and secrets masked; no project code, file contents or logs, and nothing is sent without your yes ([what exactly](docs/reference.md#failure-reports-turbo-run-report)). A failure that happens while nobody is looking is kept on your machine and offered later.

## Documentation

- [Reference](docs/reference.md): every command, every setting, questions, live sittings, automated UAT, recovery. It is long; its first table leads from a question to the section.
- [AGENTS.md](AGENTS.md): the same for an AI assistant, in one page.
- [docs/specs](docs/specs): design specs (in Russian).

## Roadmap

1. ✅ **Core** — supervisor, automatic continuation, targeted tests, safe mode.
2. ✅ **Faster phases** — `/turbo-phase` with a parallel prologue, gates in parallel, `turbo-uat`.
3. ✅ **The owner in the loop** — question cards answered ahead (session, pane, Telegram), push and CI, the live view, live sittings.
4. ✅ **Parallel phases** — the next phases prepared ahead; several phases running side by side with shared-resource locks and merging.
5. ✅ **Adoption** — `/turbo-adopt`: plug turbo into a milestone that is already in progress.
6. ✅ **Lean turbo** — the lean GSD profile and `turbo-run cost` *(v0.5)*; the build path: code conducts the phase, and each plan starts in its own short session as soon as the plans it needs are merged *(v0.6)*; a parked phase lets the phases after it go on, notes to a running phase *(v0.7)*.
7. ✅ **Ready to share** — turbo's own failures become reports that your agent offers to send; `/turbo-update` *(v0.8)*; a newer GSD is checked instead of being refused by its number, one page for the session that resumes work *(v0.9)*, shown to every new session *(v0.10)*; `/turbo-config` *(v0.12)*.
8. ✅ **One chat** — Claude leads the whole project, the default of a new one; a quiet watch, a journal, live sittings in the same chat *(v0.13)*.

## License

MIT, see [LICENSE](LICENSE). gsd-turbo is an overlay for [GSD](https://github.com/open-gsd/gsd-core) (MIT); it does not copy or edit GSD's files.
