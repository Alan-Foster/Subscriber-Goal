# Review of the code PRs merged during the audit

Read-only review, 2026-12-05, of the PRs listed in `codex-review-prompt.md`:
#255, #256, #257, #292, #294, plus the tooling PR #253 and the open
comment-only PR #295. Nothing was changed, reverted or published. An
independent review (Codex, using the prompt) is still worth running: this one
was done by the same agent that wrote the PRs.

## Verdicts

| PR   | Verdict                    | Summary                                                                                                |
| ---- | -------------------------- | ------------------------------------------------------------------------------------------------------ |
| #294 | Keep                       | Matches the R-W5-21 decision; gated, replay-safe; its 8 new or rewritten tests fail on the parent.     |
| #255 | Keep with follow-up checks | Same action order and gates; a thrown action no longer stops the run (intended); see findings.         |
| #256 | Keep                       | Diagnostics only; the holder key expires with the lease and its failures are caught.                   |
| #292 | Keep                       | Log lines only; the new `reason` arguments don't change stored state.                                  |
| #257 | Keep                       | Test only.                                                                                             |
| #253 | Keep                       | Adds `audit:validate` to CI and `verify`; nothing removed (the other `package.json` lines only moved). |
| #295 | Safe to merge after review | A code comment and an audit record; no behavior change.                                                |

## #294: unknown warning keeps the goal (behavior change)

Checked:

- **Restore is gated.** `restoreGoalAfterUnknownWarning`
  (`src/server/core/onboardingLifecycle.ts:635`) runs only when
  `allowOnboardingRearm` is true. `appChanged.ts:127` sets that to
  `automaticOnboardingEnabled && eligibility.eligible`, so an ineligible or
  release-disabled install isn't restored. Creation re-checks eligibility
  later (`onboardingSubscriberGoal.ts:900`).
- **An existing goal wins.** `reconcileLifecycleExistingGoal` runs before the
  restore branch and returns early if a goal post is found.
- **Once.** The restore only applies to `complete / delivery_unknown`. The
  restored state is `pending`, and a created or failed goal has another
  `resultStatus`, so a second upgrade hits the "preserved" branch. The restore
  is a single `saveOnboardingState` write under the community lease, so a
  crash leaves either the old state or the new one.
- **Duplicates.** The operation id is kept, and reconciliation runs under the
  community lease. Whether a post submitted earlier under that operation id,
  but never registered, is always found before creation was **not traced end
  to end**.
- **`cancelled_permission` still cancels** (`onboardingWarning.ts:1350`).
- **Tests.** The 8 new or rewritten tests in `onboardingReminder.test.ts`,
  `onboardingSubscriberGoal.test.ts` and `upgradeReplay.test.ts` all fail when
  run against the parent commit `0a627cd` (142 other tests pass there). The
  rewritten expectations match the new decision; none was loosened to pass.

Findings:

1. **Important, rollout:** on the next publish every eligible install stuck as
   `complete / delivery_unknown` gets a goal post at
   `max(now, anchor + base delay) + stagger`. For old anchors that is "now plus
   the install's stagger", so the whole backlog posts within the stagger
   window, with no fresh warning. This is the recorded decision; the number of
   affected installs is unknown because the app can't list installations.
   Suggested: note it in the release notes.
2. **Minor:** `buildInitialOnboardingGoal` (`onboardingSubscriberGoal.ts:342`)
   now also schedules the goal when the warning is still `dispatching`, not
   only when delivery is known to be unknown. If that dispatch later confirms
   `sent`, the goal is rescheduled from the sent time by
   `scheduleOnboardingSubscriberGoalAfterWarning`. Not covered by a test of
   that exact sequence.

## #255: `cronRun` and the scheduler refactor

Checked:

- **Order and gates unchanged.** Before and after: milestone recovery,
  recovery gate, community activity, health gate (only when the recovery gate
  is open), permission-gated jobs, crosspost dispatch, maintenance
  migrations, onboarding, AutoGoal retry (only with permission), queued post
  updates, goal health.
- **Gates fail closed.** A throwing gate returns `undefined` and becomes
  `false` (`scheduler.ts:766-782`).
- **`logDiagnostic` almost never throws.** Only the console write is inside
  its `try` (`src/shared/diagnostics.ts:114`). `sanitizeContext` and
  `errorDetails` run before it, so an error object or context value with a
  throwing getter could still throw. That's pre-existing and applies to every
  log line, not only the new ones. Minor finding: move the payload build
  inside the `try`.
- **Test changes.** "prints one line per cron step, with its duration, and a run
  total" lost its run-total assertion, but the run summary is now asserted by
  the new "keeps running later actions when one throws, and prints a run
  summary" test. Not a weakening.

Findings:

1. **Important, behavior:** a thrown action used to end the run. Now later
   actions still run. That's the cron rule's intent, but if
   `community_activity` throws, `subreddit` is `null` for migrations, queued
   post updates and goal health. Those functions are typed to accept `null`
   and already received it when the lookup returned nothing, but this path
   wasn't traced end to end.
2. **Minor:** `cron_action_failures_v1:<job>` is read at run start and
   written at the end. Two overlapping runs can lose one increment. It's a
   diagnostic count, so harmless. `hSet` and `expire` aren't atomic: if
   `expire` fails, the key has no TTL until the next failure (the failure is
   logged).
3. **Minor, log volume:** about 12 step lines plus one summary per minute,
   against about 9 step lines before. The increase is small, but it adds to
   `R-W8-04` (log retention).
4. **Known:** most actions catch their own errors, so `fail` rarely fires
   (`R-S8-02`).

## #256: lease diagnostics

Checked:

- `recordLeaseHolder` writes `subscriber_goal_community_mutation_v1_holder`
  with the lease's own expiry, and catches and logs failures. It runs only
  after acquisition succeeds and never touches the lease key.
- Release is unchanged (`releaseCommunityGoalMutationLease` →
  `releaseRedisLock` from `redisOwnedLock.ts`). Retry timing is unchanged:
  the busy-holder read happens once, after the wait has ended.

Findings:

1. **Minor:** the holder key isn't cleared on release. A busy line can name the
   previous holder only if the current holder's write failed, and that
   failure is logged. One extra Redis write per acquisition, including in the
   moderator delete path.

## #292: onboarding decision logs

Checked: every new `reason` argument is a fixed string or
`eligibility_<reason>`. None is stored. The `due_check` pause line is guarded
by `state.pausedAt === undefined`. The two `creation_check` lines are
unguarded, but they're only reachable when automation is turned off between
the due check and creation in the same run.

## Verification

- Ran #294's tests against parent `0a627cd`: 8 failed, 142 passed.
- `npm run verify` on this branch: passed (127 test files, 2,030 tests, lint, type checks and build).

## Not verified

- Duplicate-post safety of the #294 restore against an earlier unregistered
  submission (see above).
- End-to-end `null`-subreddit behavior after a `community_activity` failure (#255).
- Rollout size for #294.

None of these PRs needs a revert. If one is ever reverted: #294 builds on
files #292 changed, and #293 marked audit cells fixed because of #292.
