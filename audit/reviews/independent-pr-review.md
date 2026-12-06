# Independent review of the code PRs merged during the audit

The maintainer ran an independent review (Codex, using `codex-review-prompt.md`)
and pasted its preliminary verdicts on 2026-12-05. This file records them and
the result of checking each finding against `main` at `1f67276`. Read-only:
no code was changed.

## Verdicts

| PR   | Independent verdict | Checked against the code                                                               | Agreed verdict                |
| ---- | ------------------- | -------------------------------------------------------------------------------------- | ----------------------------- |
| #294 | Keep with follow-up | Claimed two-write gap **not found** (see below)                                        | Keep; gap needs a trace       |
| #255 | Revert as written   | Findings hold, but all are diagnostic-only                                             | Keep with follow-up fixes     |
| #256 | Revert as written   | Findings hold; the cost is one awaited, caught Redis call on each path                 | Keep with follow-up fixes     |
| #257 | Keep with follow-up | Not checked                                                                            | Keep with follow-up (pending) |
| #292 | Keep with follow-up | Agrees with `code-pr-review.md` (`logDiagnostic` payload build sits outside its `try`) | Keep with follow-up           |
| #253 | Keep                | Agrees                                                                                 | Keep                          |

## Findings checked

**#255 (`src/server/utils/cronRun.ts`)**

- `startCronRun` awaits `hGetAll(cron_action_failures_v1:<job>)` before any
  action (line 94). Confirmed: one Redis read of the 30-second budget is spent
  on diagnostics first. A failure is caught and logged.
- Overlapping runs: run A loads a failure record, its action then succeeds,
  and `persistFailureState` calls `hDel` on that field (line 252). If run B
  wrote a newer failure in between, A deletes it. Confirmed, and it's worse
  than the lost increment noted in `code-pr-review.md`. The impact stays
  diagnostic: a repeat count resets.
- `hSet` then `expire` (lines 243-250) aren't atomic. Confirmed (already noted).
- Suggested fix: load lazily (only when an action fails or to report
  recovery), write each field with its own TTL'd key or a `multi`, and fold the
  per-step lines into the run summary. Doesn't need a revert.

**#256 (`src/server/core/communityGoalMutation.ts`)**

- `acquireCommunityGoalMutationLease` awaits `recordLeaseHolder` after the lock
  is taken and before the caller's `try/finally` (line 41). Confirmed. It
  can't throw (caught), so it can't leak the lease through an exception. A
  slow write delays the protected work, and a request killed during it leaves
  the lease to its 60-second TTL, the same as a kill during the operation.
- The busy path awaits `logLeaseBusy` (one `get`) before throwing
  `CommunityGoalMutationInProgressError` (line 77). Confirmed; it adds one
  Redis round trip to the moderator-facing "already in progress" path.
- Suggested fix: write the holder inside the `try`, and read it on the busy
  path only with a short timeout, or drop the read and log the waiter only.
  Doesn't need a revert.

**#294 (`src/server/core/onboardingLifecycle.ts`)**

- Claim: upgrade reconciliation can write `complete / delivery_unknown` and
  then `pending` in separate writes, and an interruption between them leaves
  a complete goal the minute worker ignores (`src/server/jobs/onboarding.ts:39`
  does skip complete goals).
- Not reproduced. The lifecycle restore is one `saveOnboardingState` call
  (`restoreGoalAfterUnknownWarning`, line 662), and the warning-settled path
  goes straight to `scheduleOnboardingSubscriberGoalAfterWarning`
  (`onboardingWarning.ts:1283`) without writing a terminal state first.
  Needs the reviewer's exact sequence (file and line) to confirm or close.
- Rollout correction, accepted: `onAppUpgrade` fires when an installation
  changes version, not on publish, so stuck installs are restored as each one
  upgrades, each spread over its stored stagger of up to 1,000 minutes
  (`onboardingConfig.ts:15`). This replaces finding 1 of `code-pr-review.md`,
  which said the whole backlog would post within one stagger window.

## Revert order (if ever needed)

From the independent review: #256 also edits `scheduler.ts` and landed after
#255, so revert #256 first. Keep #292 for #294. Reverting #292 would also mean
revisiting the cells #293 marked fixed.

## Not verified

- The independent reviewer couldn't run `npm ci` (registry DNS) or the full
  `npm run verify`, and didn't rerun #294's tests on the parent. Those were run
  in `code-pr-review.md` (verify passed; 8 of #294's tests fail on `0a627cd`).
- #257 findings (multiline fallbacks, per-file baseline) weren't checked.
