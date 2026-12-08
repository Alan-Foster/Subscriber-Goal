# Working a test card

A test card is a GitHub issue with the `test-card` label, filed from
`.github/ISSUE_TEMPLATE/test-card.md`. It describes one failure to prove with
tests and, if the tests fail on the baseline commit, to fix. This page is the
whole procedure. The request is one sentence:

> Follow `docs/test-cards.md` for issue #N.

## Rules

- Follow `AGENTS.md`. It overrides this page.
- The card is your specification. Use the card, `AGENTS.md`, and the code,
  types and docs the card points to. Don't read other issues, audit files or
  past PRs unless the card links them.
- **Ask for permissions first, then never ask again.** Step 0 is the only
  time you may ask the maintainer for anything, because they're watching
  when the session starts. After step 0 nobody is watching, and a question
  that isn't answered within a few minutes times out. Put every later
  question in your final report (see "When something is unclear").
- Never run `npm run deploy`, `npm run launch`, `devvit upload` or
  `devvit publish`. Don't change Redis key strings or `@devvit/*` versions.
- Don't merge your PR.
- **Never change the folder you were started in.** Don't switch its branch,
  stash, commit or edit files there: the maintainer and other sessions use
  it. Do all work in your own worktree (step 0), and run the baseline in a
  second, temporary worktree (step 5).

## Steps

0. **Get every permission up front.** Run each check below. If one is
   refused by the sandbox, request the permission it needs right away (for
   example, approve running outside the sandbox or with write access), then
   run it again. Do all of these before step 1:
   - Fetch: `git fetch origin`.
   - Create your worktree and branch from the latest `main`, next to the
     starting folder:
     `git worktree add ../card-<N> -b agent/card-<N> origin/main`. If the
     branch or folder already exists, stop and report: a previous run left
     it, and the maintainer decides whether to reuse or delete it.
   - Reach GitHub: `gh auth status` and `gh issue view <N>`.
   - Push, from the worktree: `git push --dry-run origin agent/card-<N>`.
   - Install and run, in the worktree: `npm ci`, then
     `npx vitest --version`. (Optional on Windows, to skip `npm ci`: link
     the starting folder's modules with
     `cmd /c mklink /J ..\card-<N>\node_modules <starting folder>\node_modules`.
     Remove a link only with `cmd /c rmdir`, never `rm -rf`, which would
     delete the real folder's contents.)

   From here on, run every command in `../card-<N>`.

   If a permission is still refused after you've asked, stop and report which
   check failed and the exact error.

1. **Read the card** with `gh issue view <N>`. Read `AGENTS.md`. If the card
   has the `needs-decision` label or its "Open decisions" section isn't
   "None", stop and report.
2. **Confirm where you are:** `git branch --show-current` in your worktree
   prints `agent/card-<N>`, and the starting folder's branch is unchanged.
3. **Check the card against the code** before writing anything. Open each
   `file:line` the card cites and each type it names. Note anything that
   doesn't match: a line that moved is fine (use the new line); a different
   shape, a missing function, or a write the card didn't list is a
   discrepancy (see "When something is unclear").
4. **Write the tests** in the card's cases or "Regression and guard cases".
   Stub only what "May be stubbed" lists. Include the positive control and
   the replay case.
5. **Run them on the baseline** in a separate, temporary worktree. Never
   check out the baseline in your own worktree or the starting folder.
   - `git worktree add --detach ../card-<N>-baseline <baseline>`
   - Copy only your new test files into it (no fix code), give it
     `node_modules` the same way as in step 0, and run the focused command
     there.
   - Every regression case must fail for the reason the card gives, and
     every guard must pass. Save the output.
   - Remove it: remove a `node_modules` link with `cmd /c rmdir` first, then
     `git worktree remove --force ../card-<N>-baseline`.
   - If a regression passes on the baseline, the behavior already holds:
     don't fix anything for it, and say so in the report.
   - If it fails for a different reason, that's a discrepancy.
6. **Fix** within "Fix scope" only. Reuse the helpers it names.
7. **Run again** in your worktree. Run the focused command, then
   `npm run verify`. All cases must pass. Your worktree has no untracked
   files from other work, so `verify` runs clean there. If you change any
   file after this, including the ledger in step 8 or a new source file,
   run `npm run verify` again. The result you report must come from the
   last commit.
8. **Update the audit ledger** only as "Audit scope" allows, then run
   `npm run verify` again (it includes `audit:validate`).
9. **Open a pull request**, but don't merge it. Use the sections `AGENTS.md`
   requires (what changed and why with the issue link, docs consulted, data
   compatibility, verification). Paste the card's "Review evidence": the
   focused command, the baseline output, the post-fix output, and the
   `verify` result.

   Then wait for the PR's CI: `gh pr checks <PR> --watch`. If it fails,
   read the log (`gh run view <run id> --log-failed`), fix it within "Fix
   scope", push, and wait again. After two failed fixes, stop and report the
   failing check and its log lines. The CI result goes in the report.

10. **Leave your worktree in place** with everything committed and pushed,
    so the maintainer can inspect it. Make sure the baseline worktree is
    gone.
11. **Write the final report** (below).

## When something is unclear

A discrepancy is anything where the card and the code disagree, the card
leaves out something you need, or the card allows more than one reasonable
choice.

- **It blocks every remaining test**, for example the entry point doesn't
  exist, the fixture can't work, or the card has only one test: stop. Don't
  write a fix. Report it.
- **It blocks only some tests:** skip those tests, finish the rest (steps
  4–9 for what's left), and report the skipped ones.
- **There's more than one reasonable choice:** don't pick one. Skip what
  depends on it and list the options in the report, each with what it would
  change.
- Never fill a gap with a guess, and never change the card's expected
  results to match what the code does.

If you stopped before step 9, open no PR. Commit any test files written so
far on your branch in your worktree, and say so. Remove the baseline
worktree if it exists.

## Final report

End with these sections, in this order. Write "None" where empty.

1. **Result:** done / partly done / stopped, the PR link if any, and the
   PR's CI result (pass, or the failing check).
2. **Evidence:** for each case, whether it failed on the baseline (and why)
   and whether it passes now.
3. **Questions for the maintainer:** each skipped or blocked item. Give the
   card section, what's unclear, the options, and what each would change.
4. **Card problems:** every place the card was wrong, unclear or missing
   something, with `file:line`.
5. **Decisions you made** that the card didn't cover.
6. **Folders and branches:** every worktree and branch you created, and
   which still exist. Confirm the starting folder's branch is unchanged.

## Cleanup (maintainer, after the PR is merged or closed)

From the starting folder: remove a `node_modules` link with
`cmd /c rmdir ..\card-<N>\node_modules` if one was made, then
`git worktree remove ../card-<N>` and `git branch -D agent/card-<N>`.
