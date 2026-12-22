# Independent PR audit

An independent audit checks a pull request for two things the author missed:
problems in the code, and holes in the tests. Any coding agent can run it
(Claude, Codex, ChatGPT or another). The request is one sentence:

> Follow `docs/pr-audit.md` for PR #N.

For several PRs at once:

> Follow `docs/pr-audit.md` for PRs #A, #B and #C, and write the report to
> `audit/reviews/<name>.md`.

An audit is worth most when it's independent. If the auditing agent or
model also wrote or reviewed the PR, the audit is a self-review: say so in
the report, because its findings carry less weight (see
`audit/reviews/second-pass-386.md`). Where possible, use a different vendor's
model from the one that wrote the PR.

## Rules

- Follow `AGENTS.md`. It overrides this page. Its "Review guidelines" are the
  checklist for the code pass, and [`docs/testing.md`](testing.md) is the
  standard for the test pass.
- **Read-only.** Don't commit or push to the PR's branch, approve, request
  changes, merge, or file issues. Don't run deploy, upload or publish
  commands. Suggest follow-up issues in the report. The maintainer decides.
- **Never change the folder you were started in.** Do the work in a
  temporary worktree (step 0) and remove it at the end.
- **Spec first, explanation last.** The spec is the linked issue or test
  card. Read it before the diff. Don't read the PR description's
  explanation, the author's comments, review threads, or the "Agent defaults"
  section until step 5. The author's reasoning carries the author's blind
  spots.
- **Confirm before reporting.** Check every finding against the code at the
  PR's head commit and cite `file:line`. Mark anything you couldn't confirm
  as **suspected** and say what would confirm it.
- **If you can't run commands** (for example, the diff was pasted into a
  chat), do the reading steps, mark every run step "not run", and list the
  commands and breaks you would have run.

## Steps

0. **Set up.** Record the PR number, the base commit and the head commit
   (`gh pr view <N> --json baseRefOid,headRefOid,files`). Follow
   [Temporary workspaces](../AGENTS.md#temporary-workspaces) to create one
   `audit-<N>-<unique-id>` directory outside OneDrive. Keep both checkouts and
   all temporary output there. The commands below use that guide's PowerShell variables.
   Run `git fetch origin pull/<N>/head`, then
   `git worktree add --detach "$headTree" <head-commit>`. Verify the checked-out
   commit matches the recorded head. Set up dependencies per the guide.
   Run checks in the head checkout and save logs in `$artifacts`.

1. **Read the spec.** Open the linked issue or card, and any issue it links.
   List each behavior it promises, including edge cases and acceptance
   criteria, as numbered lines. Write this list before reading the diff. If
   the PR links no issue, use its title, and note in the report that there
   was no spec.

2. **Code pass.** Read the diff (`gh pr diff <N>`), then the changed files in
   full, then the callers of every changed function.
   - For each behavior in the step 1 list: does the code do it? Cite where.
   - Go through each item in `AGENTS.md` "Review guidelines" for the changed
     code.
   - Trace the paths a diff hides: failure and uncertain answers
     (confirmation rule), repeated, concurrent and half-finished runs, stored
     data written by older versions, and the 30-second budget.
   - Look for behavior the spec didn't ask for, especially any change to a
     policy in `AGENTS.md` "Behavior policies".
   - Run the `.claude/agents/silent-failure-hunter.md` checklist against the PR
     diff and include any confirmed findings in section 3 (**Findings**).

3. **Test pass.**
   1. **Coverage map.** For each behavior from step 1, list the tests that
      check it and mark it covered, partial (some cases missing, such as the
      must-not side) or none.
   2. **Break the code.** For each changed behavior, make one deliberate
      break in the worktree: flip a condition, delete a write, return early,
      swallow an error, skip a log line. Run the focused tests
      (`npx vitest run <paths>`). Record which tests went red, then revert.
      A break that turns nothing red is a test hole. For changed files in
      `stryker.config.json`'s `mutate` list, also run
      `npx stryker run --mutate <file>` and list mutants that survived on
      changed lines.
   3. **Bug fixes.** Run `git worktree add --detach "$baseTree" <base-commit>`.
      Set up dependencies for that revision, copy the PR's new tests into
      the base checkout and run them there. Each regression test must
      fail there for the reason the issue gives. One that passes doesn't test
      the fix.
   4. **Test quality.** Check the PR's tests against `docs/testing.md`. Look
      for hand-built mocks that test the mock, assertions on details the
      contract doesn't promise (order, call counts, log wording), missing
      must-not cases, and tests with no positive control.
   5. **Weakened tests.** In existing test files the PR changed, look for
      loosened expectations, removed assertions, and new `skip` or
      `it.fails`. `AGENTS.md` allows these only with an explanation in the
      PR.
   6. **PR test analyzer pass.** Run the `.claude/agents/pr-test-analyzer.md`
      checklist against the PR diff and include any confirmed gaps in section 3
      (**Findings**).

4. **Run the checks.** Run `npm run verify` at the head commit and record the
   result.

5. **Check the PR's claims.** Now read the PR description, its "Agent
   defaults" section and its comments. Check each claim against what you
   found: the "Data compatibility" statement, the "Verification" results,
   and each agent default. If a claim changes a finding, update the finding
   and say why.

6. **Report and clean up.** Save the findings and evidence for the report below.
   Undo only your deliberate breaks and remove only the test copies you added.
   Follow [Safe worktree cleanup](../AGENTS.md#safe-worktree-cleanup) for both
   checkouts, including on early exit. Detach verified shared dependency links
   before invoking Git removal. Report any retained paths and the reason.

## Report

For one PR, post the report as a PR comment (`gh pr comment <N> --body-file
<file>`). For several PRs, write it to `audit/reviews/<name>.md` and open a
docs-only PR for it, the same way as the existing files in `audit/reviews/`.

Use these sections, in this order. Write "None" where a section is empty.

1. **Audit details:** PR, base and head commits, the agent and model that
   ran the audit, whether it's a self-review, and which steps couldn't run.
2. **Verdict:** merge / merge with follow-ups / changes needed, in one line,
   with the blocking findings named.
3. **Findings:** one entry each, most severe first:
   - **ID:** F1, F2, and so on.
   - **Severity:** blocking (wrong behavior, data loss, or a broken
     `AGENTS.md` rule), important (a real risk or a test hole on a changed
     behavior), or minor.
   - **Kind:** code, test hole, or test quality.
   - **Where:** `file:line` at the head commit.
   - **Failure scenario:** the input or state, and the wrong result.
   - **Evidence:** confirmed by a test run, confirmed by reading, or
     suspected (and what would confirm it).
   - **Test that would catch it:** the case to add, with its should and
     must-not sides.
4. **Coverage map:** from step 3.1.
5. **Breaks run:** each break, and the tests that went red or "none".
6. **Claims checked:** each claim from step 5, and whether it held.
7. **Not verified:** everything you couldn't check, and why.
8. **Suggested follow-up issues:** a title and one line each, for the
   maintainer to file using `audit/issue-template.md`.
