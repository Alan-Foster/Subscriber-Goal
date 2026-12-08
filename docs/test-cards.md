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
- **Never ask a question while you work.** Nobody is watching, and a question
  that isn't answered within a few minutes times out. Put every question in
  your final report instead (see "When something is unclear").
- Never run `npm run deploy`, `npm run launch`, `devvit upload` or
  `devvit publish`. Don't change Redis key strings or `@devvit/*` versions.
- Don't merge your PR.

## Steps

1. **Read the card** with `gh issue view <N>`. Read `AGENTS.md`. If the card
   has the `needs-decision` label or its "Open decisions" section isn't
   "None", stop and report.
2. **Check you can write.** Create a branch from `main` named
   `agent/card-<N>`. If git refuses (for example a permission error on
   `.git/index.lock`), stop and report: the session needs write access.
3. **Check the card against the code** before writing anything. Open each
   `file:line` the card cites and each type it names. Note anything that
   doesn't match: a line that moved is fine (use the new line); a different
   shape, a missing function, or a write the card didn't list is a
   discrepancy (see "When something is unclear").
4. **Write the tests** in the card's cases or "Regression and guard cases".
   Stub only what "May be stubbed" lists. Include the positive control and
   the replay case.
5. **Run them on the baseline.** Check out the card's baseline commit with
   your test files on top (`git stash`, `git checkout <baseline>`,
   `git stash pop`, or copy the files), and run the focused command. Every
   regression case must fail for the reason the card gives, and every guard
   must pass. Save the output. Then return to your branch.
   - If a regression passes on the baseline, the behavior already holds:
     don't fix anything for it, and say so in the report.
   - If it fails for a different reason, that's a discrepancy.
6. **Fix** within "Fix scope" only. Reuse the helpers it names.
7. **Run again.** Run the focused command, then `npm run verify`. All cases
   must pass.
8. **Update the audit ledger** only as "Audit scope" allows, then run
   `npm run audit:validate`.
9. **Open a pull request**, but don't merge it. Use the sections `AGENTS.md`
   requires (what changed and why with the issue link, docs consulted, data
   compatibility, verification). Paste the card's "Review evidence": the
   focused command, the baseline output, the post-fix output, and the
   `verify` result.
10. **Write the final report** (below).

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

If you stopped before step 9, open no PR. Leave your branch with any test
files written so far, committed, and say so.

## Final report

End with these sections, in this order. Write "None" where empty.

1. **Result:** done / partly done / stopped, and the PR link if any.
2. **Evidence:** for each case, whether it failed on the baseline (and why)
   and whether it passes now.
3. **Questions for the maintainer:** each skipped or blocked item. Give the
   card section, what's unclear, the options, and what each would change.
4. **Card problems:** every place the card was wrong, unclear or missing
   something, with `file:line`.
5. **Decisions you made** that the card didn't cover.
