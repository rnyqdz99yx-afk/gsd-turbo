# gsd-turbo, for an AI assistant

gsd-turbo runs a milestone of [GSD](https://github.com/open-gsd/gsd-core) (a project with `.planning/`) phase by phase in background Claude Code sessions.
A small Node process, the supervisor, starts them, tests and merges their work, and stops only for what a person must decide.
In a project it sets up now, Claude leads: the user writes plain words in one chat, and that chat's Claude runs every turbo command.

## Needed first

| What | Check |
|---|---|
| Node.js ≥ 20 | `node --version` |
| git (≥ 2.31 to send code to GitHub); on Windows Git for Windows, whose bash turbo uses | `git --version` |
| Claude Code ≥ 2.1.290 (phases run from 2.1.234 on, but without the live view and the start page that lets Claude lead) | `claude --version` |
| GSD core 1.16.x to 1.25.x | `gsd-core/VERSION` in `~/.claude` or the project's `.claude`. Missing: `npx --yes @opengsd/gsd-core@1.25 --claude --global` |
| The project: a git repository with a commit, opened at its top, on a branch, with `.planning/ROADMAP.md` | No roadmap yet: `/gsd-new-project` with the user first |

## Install and check

Is `turbo/install-manifest.json` in `~/.claude` already? Then run `turbo-run update` (the call below with `update`) instead: it refuses while a run is on, the installer does not.

In a folder outside the user's project, in any shell:

```sh
git clone https://github.com/rnyqdz99yx-afk/gsd-turbo
node gsd-turbo/install.mjs
```

Good: `installed gsd-turbo <version>: <n> files into <folder>`. It copies files into `~/.claude` (or `$CLAUDE_CONFIG_DIR`) and starts nothing. Only the uninstaller needs a clone again.

Then, in the project folder:

```sh
# macOS, Linux, Git Bash
node "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/turbo/bin/turbo-run.mjs" doctor
# PowerShell (with CLAUDE_CONFIG_DIR set: that folder instead)
node "$HOME\.claude\turbo\bin\turbo-run.mjs" doctor
```

Good: the last line is `mode: full`; `warn lane-slots no slots yet` is normal before the first run. `mode: safe` works with less of turbo, `mode: unsupported` (exit 2) cannot run: the `FAIL` lines say why. Outside a GSD project it always ends with `FAIL project` and `unsupported`; that says nothing about the install.

Stop here: your session was open before the install and has none of turbo's skills. The set-up belongs to a new one.

## Tell the user, in plain words of their language

- Turbo is installed. Open a new Claude Code session in the project folder, confirm that you trust it, and write what you want, for example "run the rest of this milestone with turbo".
- You talk to Claude and click answers. You need no turbo command. Ask "how is it going?" at any time; after a break or `/clear` write "go on".
- Before the first run one screen says what Claude will do by itself and asks for your yes to two things: sending the code to GitHub after each phase, and putting the project on a server without asking each time (and it adds turbo's folder to Claude Code's settings of this project). Without that yes none of it happens.
- The price: the background sessions work without asking for permission, and your Claude limits are used faster.

## In a project that has turbo

`.planning/turbo/` exists. `turbo-run` below is the `node …/turbo-run.mjs` call above; it is not on the PATH.

- The page your session started with says whether you lead (`"lead": true`). Load the `turbo-controller` skill; when you lead, follow its section "The full way". Otherwise the user leads turbo; one word from them changes that (`turbo-config`).
- Where things stand: `turbo-run brief`, `turbo-run status`. Settings: `turbo-run config show`. `turbo-run <command> --help` only prints the usage.
- Skills: `turbo-autonomous` starts and runs, `turbo-adopt` takes over a milestone that already runs on plain GSD, `turbo-config` changes who leads, GitHub and deploys, `turbo-pause` stops cleanly, `turbo-update` updates.

## Never

- Never edit `.planning/turbo/config.json` by hand for what `turbo-run config` sets. A key it does not set (`test.full`, `lanes.env`): with the user, while no run is on, then commit the file.
- Never send the user to type a turbo command or to open a second window, unless they chose to lead turbo themselves. A login only they can do is theirs.
- Never open a session in the slots folder (`<project>.turbo` beside the project) and never clean it up: unmerged work lies there.
- Never update, reinstall or remove turbo while a run is on, and never stop a run without the user's word.
- While a run is on, run no GSD phase command in the project folder and leave no uncommitted change there: nothing is merged until it is clean.
- Never publish anything without the user's yes: no first push, no failure report, no repository made public.
- Never record your own answer as the user's: yours is `--by agent`, a choice they clicked is `--by session`.

## When something is wrong

| Seen | Do |
|---|---|
| No turbo skills, no pane, no start page | Open a new session. Still none: doctor's `turbo-view-mod` line; update Claude Code, then run `install.mjs` again |
| `FAIL gsd-core`, `FAIL gsd-version` | GSD is missing: the `npx` line above. Too old: `/gsd-update`. Too new: `turbo-run update` |
| `FAIL bash` | Only WSL's bash was found: install Git for Windows |
| `nobody has agreed on this computer yet` | The project came from somewhere else. The `turbo-config` skill asks the user once; the yes is theirs, never yours |
| A folder is not trusted | The user opens Claude Code there once and confirms |
| `supervisor: not running` or `state damaged` after a crash | Start again with `turbo-autonomous`: the phases go on where they stood |
| Waits for the usage limit | Nothing: it goes on by itself. Renewed sooner: `turbo-run limit-reset` |
| A phase stopped | `turbo-run questions --open`; remove the cause, then `turbo-run resume <N> --start` |
| `refused:` with exit 3 | A run is on: wait until it stands still, or ask the user |
| `push refused` | `turbo-run push-allow <N>` lists what looked like a secret: look at it with the user |
| turbo itself crashes or says what is not so | `turbo-run report` writes it up; `report send` only on the user's yes |

## Where the answer is

[docs/reference.md](docs/reference.md) is too long to read whole. Search it for the heading, then read from there to the next one.

| Question | Heading |
|---|---|
| Commands, ranges of phases | Use |
| Who leads, what the yes covers | Claude leads the project (the way `full`) |
| The other three ways, GitHub, `config` | You lead turbo: `orchestrator`, `standard`, `careful` |
| Every setting | Config |
| Tests, limits, notifications | What happens |
| `mode: safe`, versions | Full and safe mode |
| Watch, journal | The quiet watch (`turbo-run wait`); The journal (`turbo-run journal`) |
| Crash, restart, autostart | After a crash or a reboot |
| Questions and who answers | Owner questions |
| A step with the user | Live sittings |
| Several phases, merges | Several lanes; Merging lanes (slots) |
| How a phase is built | Build path (`turbo-run build`) |
| Tests need a service | Services the tests need |
| GitHub | Push and CI (optional) |
| What turbo changes in GSD | GSD settings turbo writes; Lean mode |
| Update, remove | Update (`/turbo-update`); Uninstall |
| What sessions may do | Safety |

To change turbo itself: run only the tests you touch (`node --test test/<name>.test.mjs`).
