# A test suite that can be trusted

Make Dispatch's tests trustworthy: fix the one flaky unit test, then let GitHub run the unit tests and the Playwright tests on every pull request (today only CodeQL runs there, by GitHub's default setup — the repo has no `.github/workflows`).

**Phase 1 cause.** `Workspaces.contentTree` (`src/worker/workspace.ts:733`) copies the git index to a temp file and runs `git add -A` + `write-tree` on it. `copyFile` gives the copy a fresh mtime, which breaks git's racy-git guard: git rehashes an entry only when the file's mtime is not older than the index file's mtime. The test rewrites `a.txt` from `one\n` to `two\n` (same size, same inode) in the same second as the checkout; the copy, made a second later, looks newer, so git trusts the stat data, keeps the old blob, the tree equals the passed one, and the check is reused with code 0. Reproduced with plain git 2.47: a copy without the mtime gives the stale tree; `cp -p` sees the change.

**Decision:** keep the index's mtime on the copy (stat the source, `utimes` the copy), so the copy behaves exactly as git's own index. This is the real bug, not only a test bug: a reused check could pass on a changed file.

## Why

A test suite only helps when a red run means a real fault and a green run means no fault. Two things stop Dispatch's tests from meeting that bar today:

- `test/turn-check.test.ts` ("runs the check command in the session worktree") fails about one run in 25. The cause is a real bug, not a test bug.
- Only CodeQL runs on GitHub (GitHub's default setup; the repo has no `.github/workflows`). Unit tests and Playwright tests run only where someone runs them by hand.

## The flaky test: cause

`Workspaces.contentTree` (`src/worker/workspace.ts`) builds the tree of a worktree's files as they are: it copies the git index to a temp file, then runs `git add -A` and `write-tree` with `GIT_INDEX_FILE` set to the copy. `copyFile` gives the copy a fresh mtime. That breaks git's racy-git guard: git hashes a file again only when the file's mtime is not older than the index file's mtime; otherwise it trusts the size and timestamps saved in the index.

The test rewrites `a.txt` from `one\n` to `two\n` (same size, same inode) in the same second as the checkout. The copy made for the next check is a second newer, so git trusts the stat data and keeps the old blob. The tree is the one that already passed, so the check is reused and answers 0.

This was reproduced with plain git 2.47: a copy without the index's mtime gives the stale tree; a copy with it (`cp -p`) sees the change.

### What it affects

`contentTree` is the only index copy in `src`, but three places skip a check because of the tree it gives:

- `sessionCheck`: the tree before and after the run; a pass is remembered only when they match.
- `serverLink.watchAgentCheck`: the agent's own check run, via `sessionTree` before and after.
- The merge: the tree of a fresh merge checkout right after setup and generate, matched against remembered passes and the PR head's tree. Files written in the same second are the normal case there.

In all three, a check could be skipped on files it never passed on.

### A file changed while a check runs

`sessionCheck` takes the tree before and after the run and remembers the pass only when both match. Today, a same-size change in the same second can be missed by the second tree, so the pass is remembered for files it did not fully test, and the next check is skipped wrongly. After the fix the second tree differs, nothing is remembered, and the next check runs. The run's own result is still reported; it tested what was on disk while it ran, which no tree can change.

## Decisions

- **Fix in `contentTree`:** give the index copy the source's atime and mtime (`stat` + `utimes`). The copy then behaves exactly as git's own index, so git's own racy-git rules hold. One change covers all three reuse paths. Building the tree without the index would also work, but it hashes every file on every check.
- **Tests that hit the case every time:** set file and index mtimes on purpose instead of hoping for timing. 50 runs in a row of the test file then show that the flake is gone.
- **CI on GitHub:** unit tests in their own workflow (`test.yml`) on every pull request and push to main; CodeQL's default setup stays. The owner can make that check required in the repo's ruleset.
- **Playwright tests report only:** they are slow, so they must not hold up a merge. A separate workflow (`e2e.yml`), not a required check on GitHub. Dispatch's auto-merge today waits for every check run and stops on any red one, and the merge skips its worker check only when every check on the PR head is green. So Dispatch must also leave report-only checks out. The owner decided that Dispatch follows GitHub's required checks (DISP-329): a check the default branch does not require is report only.

## Phases

> Dispatch keeps this list. A change made here is lost the next time the plan is finished.

### 1. Fix the stale file tree behind reused checks

contentTree always sees a changed file, so no check is skipped on files it did not pass on, whichever path asks (turn check, agent's own check, merge). The turn-check test is no longer flaky.

- `contentTree` in `src/worker/workspace.ts`: after copying the index, give the copy the source's atime/mtime (`stat` + `utimes`). It is the only index copy in `src`; all three reuse paths go through it:
  - `sessionCheck`: tree before and after the run; a pass is remembered only when they match
  - `serverLink.watchAgentCheck`: the agent's own check run, via `sessionTree` before and after
  - the merge (`workspace.ts` ~933): the tree of the fresh merge checkout after setup and generate, matched against remembered passes and the PR head's tree
- New test that hits the racy case every time: set the index file's mtime back, rewrite a file with the same size, expect a new tree from `sessionTree` and no reuse from `sessionCheck`
- New test: a check command that rewrites a tracked file with the same size while it runs: its pass is not remembered, and the next check runs again
- No change to the existing tests' assertions

**Done when:** Both new tests fail without the fix and pass with it; `npx vitest run test/turn-check.test.ts` passes 50 runs in a row.

### 2. Unit tests on GitHub for every pull request

Every pull request shows a unit-test check that runs `npm ci` and `npm test`, and it can be made a required check.

- `.github/workflows/test.yml`: on `pull_request` and push to main; Node from `engines` in package.json; `npm ci`, `npm test`
- Git user name/email set in the job (the tests commit)
- CodeQL's default setup stays as it is
- The owner marks the check as required in the repo's ruleset (a GitHub setting, not code)

**Done when:** A test PR shows the unit-test check green; a PR with a broken test shows it red.

### 3. Playwright tests on GitHub, report only

The e2e tests run on every pull request and report, but neither GitHub nor Dispatch's auto-merge waits for them or stops on them.

- `.github/workflows/e2e.yml`, its own workflow: `npm ci`, `npx playwright install --with-deps chromium`, `npm run build` if the tests need it, `npm run e2e`
- Upload the Playwright report as an artifact when it fails
- Not a required check on GitHub
- Dispatch's auto-merge today waits for every check run and stops on any red one (`github.ts` ~1006), and the merge skips its worker check only when *all* checks on the PR head are green (`github.ts` ~1296). Both must leave report-only checks out.
- **Decided (DISP-329): follow GitHub's required checks.** If the default branch has required checks, Dispatch waits only for those (one with no run yet is waited for, up to 30 minutes) and GitHub's `unstable` state no longer stops it; with none, it waits for all, as before. `BranchRules.required_checks` holds the names. A branch that requires checks sends every merge to GitHub (DISP-285), so the worker check is not run there anyway; the worker's skip follows the same rule all the same.

**Done when:** A test PR shows the e2e check; Dispatch auto-merges a PR while e2e still runs, and also when e2e is red; a failing run leaves a downloadable report.
