# Working a test card

A test card is a GitHub issue with the `test-card` label, filed from
`.github/ISSUE_TEMPLATE/test-card.md`. It describes one failure to prove with
tests and, if the tests fail on the baseline commit, to fix. This page is the
whole procedure. The request is one sentence:

> Follow `docs/test-cards.md` for issue #N.

After a run stops and the maintainer has fixed the card or answered its
questions, the request is:

> Resume `docs/test-cards.md` for issue #N.

A resumed run follows the same steps, with the changes in "Resuming".

## Rules

- Follow `AGENTS.md`. It overrides this page.
- Design the tests by `docs/testing.md`. Where the card is more specific,
  the card wins.
- The card is your specification. Use the card, `AGENTS.md`,
  `docs/testing.md`, and the code,
  types and docs the card points to. Don't read other issues, audit files or
  past PRs unless the card links them.
- **Ask for permissions first, then never ask again.** Step 0 is the only
  time you may ask the maintainer for anything, because they're watching
  when the session starts. After step 0 nobody is watching, and a question
  that isn't answered within a few minutes times out. Instead of asking
  later, pick a default and record it (see "When something is unclear").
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
     branch or folder already exists and the request didn't say "Resume",
     stop and report: a previous run left it, and the maintainer decides
     whether to resume it or delete it. When resuming, don't create
     anything: see "Resuming".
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
   has the `needs-decision` label, or its "Open decisions" section lists a
   decision that is still open or blocking for this card, stop and report.
   Decisions listed with an approved answer aren't open: follow the answer.
   An empty "Proven fixture" is allowed (sweep cards are filed before their
   code is ready); step 4 says what to do.
2. **Confirm where you are:** `git branch --show-current` in your worktree
   prints `agent/card-<N>`, and the starting folder's branch is unchanged.
3. **Check the card against the code** before writing anything. Open each
   `file:line` the card cites and each type it names. Note anything that
   doesn't match: a line that moved is fine (use the new line); a different
   shape, a missing function, or a write the card didn't list is a
   discrepancy (see "When something is unclear").
   Then work the card's "Docs and evidence plan": run each `devvit_search`
   query and `devvit_logs` pull it lists that has no pasted answer, and
   check the installed types it names. Keep each query or pull and what it
   showed for the PR's "Docs consulted". A result the card says would change
   the fix is a discrepancy.
4. **Write the tests** in the card's cases or "Regression and guard cases",
   including each of its "Edge cases".
   Start from the code in "Proven fixture": put it in the file it names and
   run it before you change anything. If the section is empty, write it
   first: a test at the card's entry point that reaches the branch under
   test, with the card's positive control and no fault yet, stubbing only
   what "May be stubbed" lists. Run it until it passes, then post it as a
   comment on the issue (test code, file, command, passing output). If it
   can't be made to pass with the listed stubs, add the smallest extra stub
   that gets it to the branch under test (for example an empty listing for
   a harness capability that's missing) and record it as an agent default
   (see "When something is unclear").
   Then add the fault and the other cases to it. Stub only what "May be
   stubbed" lists. Include the positive control and the replay case.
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
   - If it fails for a different reason, that's a discrepancy: handle it
     as an agent default.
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

   After pushing a PR, give GitHub 20 seconds to register the checks, then
   wait for CI with one silent command. Allow up to 10 minutes if the tool
   supports a timeout.

   - Bash: `sleep 20; gh pr checks <PR> --watch --fail-fast > /dev/null 2>&1; echo "ci_exit=$?"`
   - PowerShell: `Start-Sleep 20; gh pr checks <PR> --watch --fail-fast *> $null; "ci_exit=$LASTEXITCODE"`

   A `ci_exit=0` result means the checks passed. For a nonzero result or an
   interrupted watch, run `gh pr checks <PR>` once to see the current
   status. If no checks appear, report that GitHub hasn't listed any checks
   yet. Never poll CI with repeated commands.

   If the status shows a failing check, read its log
   (`gh run view <run id> --log-failed`), fix it within "Fix scope", push,
   and use one silent watch for the new commit. After two failed fixes,
   stop and report the failing check and its log lines. Include the CI
   result in the report.

10. **Leave your worktree in place** with everything committed and pushed,
    so the maintainer can inspect it. Make sure the baseline worktree is
    gone.
11. **Write the final report** (below).

## When something is unclear

A discrepancy is anything where the card and the code disagree, the card
leaves out something you need, or the card allows more than one reasonable
choice.

**Don't stop for a discrepancy. Pick a default, keep going, and record it
for review.** The maintainer reviews every default in the PR, which is
cheaper than a stopped run.

How to pick the default, in order:

1. The choice that follows `AGENTS.md` (confirmation rule, cron rule,
   capped retries, no Redis key changes, logging through `logDiagnostic`).
2. The choice that changes the least existing behavior: keep current
   scheduling, outcomes and policies for everything outside the card.
3. When an outcome is unknown, the safe side: defer, keep data, log, and
   never cancel, delete or retire on an uncertain answer.
4. For a test fixture, the smallest extra stub that reaches the branch
   under test (an empty result over a fabricated one), named in the test
   with a comment.

Every default goes in the PR under **"Agent defaults (review required)"**,
one entry each:

- **Encountered:** what the card said, what the code or harness did, with
  `file:line`.
- **Default chosen:** what you did.
- **Alternatives:** the other reasonable choices and what each would
  change.
- **Where:** the files and tests the default affects, so a reviewer can
  revert it.

Add the label `agent-defaults` to the PR when the section isn't empty.

Never change the card's expected results to match what the code does; if
an expected result is wrong, keep the test, mark it `it.fails` or skip it
with a comment naming the default entry, and record it.

**Stop only** when continuing would break a hard rule: a Redis key or
stored format change without a migration, a `@devvit/*` version change,
deploy or publish commands, an edit to the starting folder, a
permission that's still refused, or one of the stops already named in
steps 0, 1 and 9 (an existing branch without "Resume", a decision the card
marks open or blocking, CI still failing after two fixes). If you stop, open no PR. Commit any test
files written so far on your branch in your worktree, and say so. Remove
the baseline worktree if it exists. Leave your worktree and branch in
place: the maintainer sends "Resume", which continues from them.

## Resuming

Use this only when the request says "Resume". The card may have changed
since the last run, so treat it as new.

- **Step 0:** find the existing worktree with `git worktree list` (the one on
  `agent/card-<N>`; it may not be at `../card-<N>`). Don't create a new one.
  If none exists, stop and report. In it, confirm `git status` is clean and
  the branch is pushed or can be (`git push --dry-run`). Run the other step 0
  checks as usual. Don't rebase or merge `main`: the card's baseline commit
  still applies.
- **Find what's done:** `git log origin/main..HEAD` for your commits, and
  `gh pr list --head agent/card-<N>` for a PR.
- **Steps 1–3:** do them in full against the current card. Compare it with
  what the commits contain, and list every card change that affects them.
- **Step 4:** keep committed tests that still match the card; change or
  remove the ones that don't. Write the tests the last run skipped.
- **Step 5:** re-run the baseline for every test that is new or changed
  since the last run. Report earlier baseline results only for tests that
  didn't change.
- **Steps 6–11:** as usual. If a PR already exists, push to it instead of
  opening another, and update its description.
- **Report:** say it was resumed, and which earlier commits were kept,
  changed or removed.

## Final report

End with these sections, in this order. Write "None" where empty.

1. **Result:** done / partly done / stopped, the PR link if any, and the
   PR's CI result (pass, or the failing check).
2. **Evidence:** for each case, whether it failed on the baseline (and why)
   and whether it passes now.
3. **Agent defaults:** the same entries as the PR's "Agent defaults
   (review required)" section, or "None".
4. **Card problems:** every place the card was wrong, unclear or missing
   something, with `file:line`.
5. **Stop reason:** the hard rule that stopped the run, or "None".
6. **Folders and branches:** every worktree and branch you created, and
   which still exist. Confirm the starting folder's branch is unchanged.

## Cleanup (maintainer, after the PR is merged or closed)

Don't clean up after a stop you plan to resume. From the starting folder: remove a `node_modules` link with
`cmd /c rmdir ..\card-<N>\node_modules` if one was made, then
`git worktree remove ../card-<N>` and `git branch -D agent/card-<N>`.
