---
name: turbo-pause
description: Stop cleanly before the context runs out — subagents return, work is committed, the project's journal gets the entry the next session starts from (where things stand by measured facts, its first task, what is owed and by whom, what the user must do, their words), then five plain lines to the user. A new chat (/clear, then "go on") picks the work up at the same place. Use it at about 55 to 60 % of the context, before a reboot, or when the user asks to pause; the session that leads a project (the way full) runs it by itself. Works in any project, with gsd-turbo running or not. Not for turbo's own sessions, and not GSD's /gsd-pause-work.
argument-hint: ""
allowed-tools: [Bash, Read, Write, Edit]
---

Reply in the user's language. `turbo-run` means `node "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/turbo/bin/turbo-run.mjs"`; always run that full form, from the project folder.

**Not for workers.** `turbo-run journal where` prints `worker: YES …`, or you are a subagent: stop here. A pause belongs to the user's own session. Take the session id and the worker answer from that command; never print the environment (`env`, `printenv`) to find them: tokens live there.

The points go in this order, none is left out: what is not written down is gone after `/clear`.

1. **Nothing new starts.** No new subagent, no new step. Let each subagent that runs return, or stop it at a clean place, and take its result in: its commits, its branch, its worktree. A worktree with uncommitted work is lost work: commit there first.
2. **Commit the work** by the project's own conventions, unfinished work too when it stands on a branch of its own. While a turbo run goes on (`turbo-run status`), commit in the project folder only its settings and the journal, with everything else clean.
3. **Measure.** `git status -sb`, `git rev-parse --short HEAD`, `turbo-run status` where turbo runs, `gh run list --limit 1` where the project has CI. The entry holds what these print, never what you remember; a commit id is copied from a command.
4. **The entry.** With the Write tool, into a new file outside the project (your scratch folder or the system's temporary one). One text of at most 8 KB that starts with `- NOW (<UTC time>, session <id>)`, in this order:
   - where things stand, by the output of point 3: branch and commit, what is sent and what is not, CI, what turbo runs, what waits;
   - **the first task of the next session**: one exact action or command, so that it starts without asking;
   - what is done; what is owed, and by whom;
   - what the user has to do: only what physically needs them (their account or 2FA, money, a device, a signature, a decision about the product);
   - what the next session starts again: the watch (`turbo-run wait`), anything else you had running;
   - the user's own words, where they decided something.

   No secret goes in: no token, no password, nothing from an `.env`. Details go to the phase's files; the entry points to them.
5. **Write it.** `turbo-run journal entry <file> --dry-run`, read what it says, then without `--dry-run`. A second pause of the same session adds `--replace-now`. A refusal names what to change. Then `turbo-run journal rotate`: exit 3 means that the journal is over its size: shorten the entry and write it again with `--replace-now`.
6. **GSD's own notes** (only with `.planning/STATE.md`, and only while no turbo run goes on: during one the phases write that file, so leave it alone): in its section Session Continuity set `Last session`, `Stopped at` (one line) and `Resume file` with the Edit tool. `Resume file` is the journal's path when `turbo-run journal where` says `in git: yes`, else the words `turbo-run journal show`: a path outside the repository names this computer's user. Never run `/gsd-pause-work`: its files belong to one session, and turbo's lanes read them as a checkpoint.
7. **Commit.** As `docs(pause): …`: STATE.md whenever point 6 changed it, and with `in git: yes` the journal and its archive. `in git: no`: nothing of the journal goes into git, on purpose.
8. **Send**, only where this project sends its code already (`toggles.github` true in `turbo-run config show --json`, or its own rules) and never with force. Do not push, and say why in the summary, when
   - `turbo-run status` shows a refused push: what turbo's scan stopped would go out past it;
   - the branch there has commits this folder lacks;
   - what goes out holds anything like a secret. Look first: `git diff <remote>/<branch>..HEAD --stat`, then the diff itself, for a key, a token, a password, an `.env`, a database, a session file.
9. **Tell the user**, in five plain lines and nothing after them:
   - done: …
   - under way: … (what turbo goes on with by itself, or nothing)
   - waits for you: … (or nothing)
   - to go on: type `/clear`, then write "go on" (in Russian: «продолжай»)
   - sent: <branch, short commit id, where to>, or "saved on this computer only"

Then stop: no new work after the pause.
