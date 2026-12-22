---
name: turbo-release
description: Release a new gsd-turbo version from fixed branches — base on main, targeted tests, branch CI, merge, main CI, tag, GitHub release, journal entry, install only when no supervisor runs. For turbo's own developer session; not shipped (install.mjs copies skills/, not .claude/).
---

# Releasing gsd-turbo

The order every release follows. Each step was learned from a release that skipped it.

## 1. Base and branches

- The repository's main checkout may sit on an old branch (and even read as bare). Never work there: one worktree
  per fix, created from `main` named explicitly, then check the base is the last release tag:
  `git worktree add -b fix-<ver>-<topic> ../gsd-turbo-<ver>-<topic> main` and
  `git rev-parse main` = `git rev-parse v<last>^{commit}`.
- A fix a subagent builds gets its own worktree and branch from the release branch, a failing test first, targeted
  tests only. Read its diff yourself before the merge: a subagent's «done» is no review. Check its doubts against the
  real project data it could not read (a build state, a CONTEXT file), read-only.
- Rules that read free text as a permission: bound both sides before the first push, write the refusals first, prefer
  a miss (one more card) to a wrong grant (0.11.17 → 0.11.18).

## 2. Tests

- Only the test files of the modules changed; never the whole suite locally, never a green file twice without a change.
- Any role, skill or prompt text changed: also `node --test test/lean-off-golden.test.mjs` (0.11.19's CI went red on
  the golden alone).
- The version bump touches exactly four files: `package.json`, `mod/.claude-plugin/plugin.json`,
  `test/install-stage2.test.mjs` (its pinned version) and the «This is v<ver>» line of `docs/reference.md`; run
  `node --test test/install-stage2.test.mjs test/docs.test.mjs` (the second keeps the README, AGENTS.md and the
  reference equal to the code: commands, settings, versions, links).

## 3. Commits

- Every commit message ends with the `Co-Authored-By:` line (0.11.19 shipped two without it; a pushed branch is never
  amended). `git merge -F <file>` reads no stdin: write merge messages to a temp file.
- Release commit: `release: v<ver> — <one line of what it fixes>`.

## 4. CI, merge, tag, release

1. Push the release branch; its CI run (all OS jobs) must be green: `gh run watch <id> --exit-status`.
2. Merge `--no-ff` into `main` in the worktree that has `main` checked out (`git worktree list` names it; check it is
   clean), message `Merge branch '<branch>': v<ver> — <the same line>`; push.
3. Wait for the push CI on `main` green, then tag: `git tag -a v<ver> <merge sha> -m v<ver>`, push the tag.
4. `gh release create v<ver> --title v<ver> --notes-file <file>`. Notes: «## What this release fixes», one bold
   heading per fix, plain words (what happened, what turbo does now, known limits), «Tests: …», «## Update».
5. Close the issues it fixes with one line naming the version and the function.

## 5. Journal and install

- One journal entry: branch and commits, each fix with its proof (test counts, a real-data check), the trade-offs, what
  stays open, CI run ids, tag.
- Install with `turbo-run update` only when no supervisor and no role session uses this install (`update` refuses
  otherwise). With a run going on: `turbo-run stop` once (the supervisor ends, a running build pauses after its running
  sessions), wait for the build process to exit, `turbo-run update`, `turbo-run doctor` (mode full), then start the
  run again the way its project starts it. Then confirm the installed files carry the fix (a grep).
