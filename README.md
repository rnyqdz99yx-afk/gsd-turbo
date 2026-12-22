<div align="center">

# gsd-turbo

**Run a whole [GSD](https://github.com/open-gsd/gsd-core) milestone in the background with Claude Code — and get asked only when it really needs you.**

[![CI](https://github.com/rnyqdz99yx-afk/gsd-turbo/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/rnyqdz99yx-afk/gsd-turbo/actions/workflows/ci.yml)
[![Version](https://img.shields.io/github/v/tag/rnyqdz99yx-afk/gsd-turbo?label=version)](https://github.com/rnyqdz99yx-afk/gsd-turbo/tags)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Claude Code ≥ 2.1.290](https://img.shields.io/badge/Claude%20Code-%E2%89%A5%202.1.290-d97757)
![GSD 1.16–1.25](https://img.shields.io/badge/GSD-1.16%E2%80%931.25-6e40c9)

English · [Русский](README.ru.md)

<img src="docs/images/live-view.png" alt="The turbo live view in a Claude Code session: a phase on the build path, its slices as a bar and the ones at work, a question you can answer ahead, what comes next, the phase steps" width="640">

</div>

> [!WARNING]
> **Beta.** gsd-turbo is young and has been run for real on one project, on Windows. Background sessions work **without asking for permission** (`bypassPermissions`) and use your Claude plan's limits noticeably faster than plain GSD. Read [Before you start](#before-you-start).

## What it does

`/gsd-autonomous` runs your milestone inside one Claude Code session: it stops when the context fills up, waits for you at every decision and runs the full test suite again and again. gsd-turbo hands the milestone to a small supervisor process instead:

| | Plain GSD | gsd-turbo |
|---|---|---|
| Where a phase runs | in your session | in a background session; you can close yours |
| Context limit | you `/clear` and start again | a fresh session picks up at the same step |
| Decisions | asks you each time | takes the recommended option and records it |
| A plan's checkpoints | wait for you at the stop | clickable questions you can answer **ahead**, in the session, the pane or Telegram |
| Quality gates | one after another | in parallel |
| Tests | the full suite after each wave | only the tests your change touches; one full run per phase |
| `human_needed` checks | all yours | browser and HTTP checks run by the `turbo-uat` agent; only owner-only items are left |
| Next phase | you start it | starts by itself |

## How it works

```text
turbo-run supervisor (plain Node, no LLM)
 ├─ phase N  → background Claude Code session running /turbo-phase
 │              freshness → discuss → plan → execute → gates ∥ → fixes → full tests → UAT → done
 ├─ context full?  → new session resumes at the same step
 ├─ needs you?     → a question card in your session, the pane, Telegram; a desktop notification
 └─ phase done     → push + CI (optional) → next phase
```

It never modifies GSD itself: it talks to GSD only through `gsd-tools` and GSD's own skills, agents and workflows.

## Quick start

You need Node.js ≥ 20, git, Claude Code ≥ 2.1.290 and GSD core 1.16.x to 1.25.x (`npx @opengsd/gsd-core@1.25`).

```bash
# 1. Install (copies files into ~/.claude; --dry-run shows what it would do)
git clone https://github.com/rnyqdz99yx-afk/gsd-turbo && cd gsd-turbo && node install.mjs

# 2. Open your GSD project in a NEW Claude Code session and accept the trust prompt
#    (turbo's skills, /turbo-view and its pane load when a session starts, never into one already open)
cd /path/to/your-gsd-project && claude
```

```text
# 3. In that Claude Code session
/turbo-autonomous
```

That's it. The run shows up on the right of any Claude Code session in the project (type `/turbo-view` if your window is too narrow for the pane). You can close the session: the supervisor keeps going and sends a desktop notification when it needs you or the milestone is done.

| Command | What it does |
|---|---|
| `/turbo-autonomous` | start the rest of the milestone (`--only N`, `--from N --to M`, `--all`) |
| `/turbo-autonomous status` | what runs now and what waits for you |
| `/turbo-autonomous answer` | answer the open questions |
| `/turbo-autonomous away` | answer ahead everything that can be, then leave; `back` shows what happened |
| `/turbo-autonomous attend N` | run the rest of phase N here with you (for plans that need a device, a login…) |
| `/turbo-autonomous stop` | stop the supervisor and its sessions |
| `/turbo-adopt` | move a milestone already running on plain GSD onto turbo: where it stands, the closed phases turbo skips, all questions at once, one commit, and at a first set-up one more for the way of working (to undo both, revert that one first); then `/turbo-autonomous` ([details](docs/reference.md#adopting-a-running-milestone)) |
| `/turbo-config` | choose how turbo works in this project (how many phases run at once, who answers its questions, whether it sends the code to GitHub and waits for the automatic checks there): three ways of working, every change shown before it is written; the first run asks it too ([details](docs/reference.md#ways-of-working-turbo-config)) |
| `/turbo-update` | install the newest turbo: shows both versions and what changed, never replaces turbo while it runs ([details](docs/reference.md#update-turbo-update)) |
| `/turbo-controller` | how your Claude Code session works with turbo (below); your session loads it when it works with turbo |

## Your session is the controller, turbo is the worker

turbo does the phase work in the background; your own Claude Code session runs it. The `turbo-controller` skill, installed with turbo, tells that session how; `/turbo-autonomous` and the turbo page a new session gets in a turbo project point to it:

- **Turbo first.** It checks where turbo stands before any phase work, routes phase work through turbo and names turbo's state in every report.
- **Every question judged.** It reads the logs and tests behind each turbo question before you see it, rewrites vague or technical ones in plain words with a recommendation, and asks you only what needs you, as click choices with a short "what worked / what did not / what to decide" first. It answers technical questions itself only when you told it to, and records them as its own answers, never as yours.
- **Steering.** It gives a lane a missing fact (`turbo-run note`), lets other phases go on past one that waits for you (`park`), ends a usage-limit wait when you renewed the limit before its named time (`limit-reset`), restarts after a crash, and keeps your to-do list to what physically needs you.
- **turbo's own failures** are written up and offered to you for sending to turbo's author (see Troubleshooting).
- **Plain reports.** After a phase: what was built and how it works for you, what is live and what is only in code, what is left and who does it; CI checked after every push.
- **Clean stops.** At about 60–65 % of its context it finishes the step, saves where it stands and stops with the command to go on; the run keeps going.

Tell your session how you want to work differently (for example "decide the technical questions yourself"); what you say wins over these defaults.

## Before you start

- **Permissions.** Background sessions run with `--permission-mode bypassPermissions` so nobody has to approve tool calls. Your Claude Code hooks still apply. For a stricter first run, set `lane_permission_mode` in `.planning/turbo/config.json` ([config](docs/reference.md#config)).
- **Usage.** Phases run on your model in the background with parallel helpers and automated UAT. Expect to hit your plan's limits faster than with plain GSD.
- **GSD version.** Tested with GSD core 1.16.x to 1.25.x. On a newer GSD `turbo-run doctor` checks what turbo reads from it and keeps working with a warning when the checks pass; it drops to a safe mode when they do not or when GSD is older, and refuses to start if GSD changed incompatibly.
- **What stays yours.** Signatures, your accounts on third-party sites, physical devices, 2FA, money. The run does everything else first, then stops and asks. A safe question you leave open for an hour, or for the time set in your project (`/turbo-config` shows it; its way `careful` turns this off), such as a plan's recommended choice or a check its automated evidence decides, is taken by turbo itself and notified, with an undo command ([which ones](docs/reference.md#owner-questions)).
- **Safety rails.** No force-push, no rewriting published history, no data deletion without a dry run, no overwriting a running executable. Details in [Safety](docs/reference.md#safety).
- **Update** with `/turbo-update`; **uninstall** with `node install.mjs --uninstall` ([what to check first](docs/reference.md#uninstall)).

## Optional extras

- **Telegram** — get the questions and answer them with buttons away from the computer ([setup](docs/reference.md#telegram-optional)).
- **Push and CI** — the supervisor pushes and watches GitHub Actions; a red run goes back to the phase to fix ([setup](docs/reference.md#push-and-ci-optional)).
- **Targeted tests** — set up by `turbo-run init` when a full test command is known ([how it decides](docs/reference.md#what-happens)).
- **Autostart after a reboot** — `turbo-run autostart on` brings this project's supervisor back at logon when a run was going; `off` removes it ([what it sets up](docs/reference.md#after-a-crash-or-a-reboot)).
- **Lean mode** — on by default (`lean.enabled`): leaner GSD settings, less effort for GSD's planner and the lane sessions, a STATE.md budget; `turbo-run lean status` shows it, `turbo-run lean off` restores GSD's settings ([what it changes](docs/reference.md#lean-mode)).
- **Build path (v0.6)** — on by default (`build.enabled`): eligible phases run by code — parallel slices in their own worktrees, short headless sessions per role, the same GSD files; `build.enabled: false` keeps the lean path, and a project set up with v0.5.x has `false` in its config until you change it ([how](docs/reference.md#build-path-turbo-run-build)).

## Troubleshooting

**No `/turbo-view`, no pane.** Open a new Claude Code session: a session that was already open when turbo was installed never gets them. Still missing? Run `node ~/.claude/turbo/bin/turbo-run.mjs doctor` in the project: its `turbo-view-mod` line says why. Claude Code older than 2.1.290 has no mods (update it, then `node install.mjs` again in the gsd-turbo checkout). Missing mod files: `node install.mjs` again (the installer of v0.11.0 and older left the mod out when it could not run `claude --version`, for example from a terminal where `claude` is not on the PATH). `"turbo-view@skills-dir": false` in `enabledPlugins` of your Claude Code settings turns it off.

**After a crash or a reboot.** Come back to your chat with `claude -r` (pick it by its title) or `claude --resume <id>`: `/turbo-autonomous status` prints that line with the id. A bare `claude -c` opens the latest conversation in the folder, which in checkout mode may be a lane's own. The turbo pane comes back by itself. Unless autostart is on, start the supervisor again with `/turbo-autonomous`: lanes whose sessions died with the machine go on where they stopped ([details](docs/reference.md#after-a-crash-or-a-reboot)). A supervisor that dies without a word while you are away is told to you once, on the desktop and in Telegram, by the turbo pane in your session or by a running lane. If the crash left the supervisor's state file damaged, the pane and `/turbo-autonomous status` say so, and `/turbo-autonomous` keeps the file aside and rebuilds the lanes from the slots and their sessions, saying what it recovered and what not.

**When turbo itself fails.** turbo is young, and you should not have to notice or describe its bugs. Your Claude Code agent does it: when it sees turbo misbehave (a crash, a stuck supervisor, a status that contradicts the facts, an empty question card), it checks the facts, writes the failure up and asks you whether to send it to turbo's author. Say yes and it becomes an issue in this repository, filed from your own GitHub account with `gh`; without `gh` you get a link that files the same report from a browser. A report holds turbo's versions, your system, turbo's own error text and code locations and the agent's short description, with paths, names and secrets masked; no project code, file contents or logs, and nothing is sent without your yes ([what exactly](docs/reference.md#failure-reports-turbo-run-report)). A failure that happens while nobody is looking is kept on your machine and offered the next time you call `/turbo-autonomous`.

## Documentation

The [full reference](docs/reference.md) covers every command, the config, owner questions, live sittings, automated UAT, the GSD settings turbo writes and recovery. Design specs are in [docs/specs](docs/specs).

## Roadmap

1. ✅ **Core** — supervisor, automatic continuation, targeted tests, safe mode.
2. ✅ **Faster phases** — `/turbo-phase` with a parallel prologue, gates in parallel, `turbo-uat`.
3. ✅ **The owner in the loop** — question cards answered ahead (session, pane, Telegram), push and CI, the live view, live sittings.
4. ✅ **Parallel phases** — `/turbo-plan-milestone`: every future phase prepared ahead at once; several phases running side by side with shared-resource locks and merging.
5. ✅ **Adoption** — `/turbo-adopt`: plug turbo into a milestone that is already in progress — where it stands, what was skipped, all questions up front, a plan for the rest.
6. ✅ **Lean turbo** — ✅ the lean GSD profile: no gates that catch nothing, less thinking and reading, one fixer pass, one full test run per phase, `turbo-run cost` *(v0.5)*; ✅ the build path: code conducts the phase, and each plan starts in its own short session as soon as the plans it needs are merged *(v0.6)*; ✅ park a phase so the phases after it go on, and notes to a running phase *(v0.7)*.
7. ✅ **Ready to share** — turbo's own failures become reports that your Claude Code agent checks, writes up and offers to send (nothing of your project in them, nothing sent without your yes); `/turbo-update` installs the newest version *(v0.8)*; a GSD newer than the tested versions is checked instead of being refused by its number, a note in a requirement's status survives the phase close, and `turbo-run brief` gives the session that resumes work one page *(v0.9, current)*.

## License

MIT, see [LICENSE](LICENSE). gsd-turbo is an overlay for [GSD](https://github.com/open-gsd/gsd-core) (MIT); it does not copy or modify GSD files.
