# Crosswalk pilot: #225, #226, R-W6-01

A crosswalk joins three views of the same failure: the code location, the audit
cells and records, and the GitHub issue. Each row also says whether the
failure is confirmed (seen in production or proven by a failing test) or only
suspected (read from the code). This pilot covers three items, one per
pattern, to test the format before it's used for the rest of the audit.

Each item has one **test card**: a GitHub issue filed from
`.github/ISSUE_TEMPLATE/test-card.md`. A card is one failure contract, written
so a cheaper agent can prove it with a test and, if the test fails, fix it.

Baseline: `main` at `51803de`. Line numbers are from that commit.

## How to read a row

| Column             | Meaning                                                                        |
| ------------------ | ------------------------------------------------------------------------------ |
| Location           | `file:line` and function                                                       |
| Entry              | The trigger, job or route that reaches it                                      |
| Observed / expects | What happens on the fault today, and what should happen                        |
| Cells / records    | Audit ledger cells (path × area) and `audit/records/` ids                      |
| Existing test      | The test that covers it today, and why it doesn't catch the fault              |
| Status             | **confirmed** (production log or failing test) or **suspected** (code reading) |

## 1. #225: legacy goal metadata read from a field the SDK never sets

**Pattern:** test fakes differ from the SDK. **Severity:** high.

The SDK's `Post` has no `postData` or `customPostData` field. Post data comes
from `post.getPostData()`. The code reads the field, gets `undefined`, and
falls back to Redis. When Redis has no record (legacy goals, or data lost),
an app-owned goal isn't recognized, so it can be treated as missing and
replaced. `src/server/testing/faultHarness.ts:553` gives fake posts a
`postData` field, which is why the existing tests pass.

| Location                                                                   | Entry                                        | Observed / expects                                                                                                  | Status    |
| -------------------------------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | --------- |
| `src/server/core/goalDiscovery.ts:546` `isSubscriberGoalCandidate`         | AutoGoal, onboarding, upgrade, app repair    | Reads `post.postData` (always `undefined`), then Redis only. Expects: read `getPostData()` when Redis has no record | suspected |
| `src/server/core/goalDiscovery.ts:299` (inside `findValidSubscriberGoals`) | same                                         | Same dead read                                                                                                      | suspected |
| `src/server/core/goalDiscovery.ts:448` `getGoalCandidateMetadata`          | same                                         | Same dead read                                                                                                      | suspected |
| `src/server/core/highlightReconciliation.ts:368`                           | Highlight reconciliation (cron, mod actions) | Same dead read                                                                                                      | suspected |
| `src/server/data/liveSubscriberGoalHighlights.ts:100`                      | Highlight reconciliation                     | Same dead read                                                                                                      | suspected |

- **Cells / records:** no ledger cell names #225 yet. Closest record:
  `R-W5-04` (duplicate-goal check can report "no goal" from an incomplete
  search; paths C5-onboarding-goal, C5-upgrade, C5-autogoal-successor,
  C6-highlight-reconciliation, C6-app-repair). Areas 1.03 and 10.10 on these
  paths are in the `devvit-test-reanalysis.md` re-check list.
- **Existing tests:** `goalDiscovery` tests use `faultHarness` posts that carry
  `postData`, so they pass against code that would fail in production.
- **Decision (taken with the pilot):** a positively identified app-owned legacy
  goal whose target or completion state can't be recovered is preserved,
  replacement is deferred, and the missing evidence is logged.
- **Found during the first handoff (2026-12-07):** the known-posts pass
  (`inspectKnownGoalPosts`, `pruneInvalid = true`) retires any post that fails
  the candidate check (`goalDiscovery.ts:319` → `pruneStaleCandidate`). So a
  registered app goal with no Redis record is retired today, not just missed.
  Suspected; #307 case R2 proves or disproves it.
- **Cards:** #307 (slice 1): a discovery test with `@devvit/test`, a real post and
  empty Redis, and the fix at the `goalDiscovery.ts` sites. #310 (slice 2, after
  #307): the onboarding lifecycle case, a failed `getPostData`, and the two
  highlight sites. Removing `postData` from the fault-harness fakes is a later
  card.

## 2. #226: transaction conflicts are only detected by `exec()` length

**Pattern:** transaction conflicts. **Severity:** high.

In production a WATCH conflict makes `exec()` throw
`2 UNKNOWN: redis: transaction failed` (error-shapes.md S2). The retry loops
check `(await tx.exec()).length > 0`, so the throw escapes on the first
attempt and the retry never runs. Confirmed in production on the mod-action
path (`internal_trigger_failed`, 503).

| Location (retry loop on `exec()` length)                  | Entry                                         | Status                     |
| --------------------------------------------------------- | --------------------------------------------- | -------------------------- |
| `src/server/data/scheduledPostDisplacementQueue.ts:30`    | `onModAction` (unsticky) → displacement check | **confirmed** (production) |
| `src/server/jobs/queue.ts:50` `updateJobRecord`           | Every job in the job runner                   | suspected                  |
| `src/server/core/goalHealth.ts:196`                       | Goal health claim                             | suspected                  |
| `src/server/core/milestoneNotifications.ts:263, 356, 835` | Milestone notifications                       | suspected                  |
| `src/server/core/appAccountRecoveryState.ts:64`           | App account recovery                          | suspected                  |
| `src/server/data/recentSubscriberErasure.ts:108, 217`     | Data removal                                  | suspected                  |
| `src/server/data/statisticsAnalytics.ts:126`              | Statistics                                    | suspected                  |

Other `exec()` sites (`subscriberTracking.ts`, `subGoalData.ts`,
`crosspostMappings.ts`, `postKindMigration.ts`, `redisOwnedLock.ts`,
`milestoneNotifications.ts:978, 1006`) must be checked in the same sweep:
each either already catches the throw or needs the shared helper.
`cronRun.ts:309` already treats a throw as a failure and logs it (#301).

- **Cells / records:** `R-S7-03` (areas 7.03, 7.08, 9.05, 10.10, 1.04, 6.07;
  paths C6-mod-action, C8-job-runner, C8-community-mutation-lease,
  C2-join-goal, C5-completion-detection, C2-join-tiny). Related: `R-S7-04`,
  `R-W8-05`.
- **Existing tests:** `queue.test.ts:101` and `bookkeeping.test.ts:427` fake a
  conflict as `exec: async () => []`, the shape production never returns.
  `@devvit/test` never reports a WATCH conflict, so the card uses explicit
  fault injection.
- **Card:** #308, the first slice: one shared helper, used at the confirmed site and
  `queue.ts`. The other sites follow once the helper is merged.

## 3. R-W6-01: a deleted post is retried every minute, forever

**Pattern:** post-gone classification. **Severity:** high.

`classifyPostLookupError` compares `code` only as a string and matches only
"was deleted". grpc-js sets `code` to the number 5 and the message says "has
been deleted" (S10), and S1 is a gRPC 13 with "post not found". Both come out
`retryable`, so the post stays in the update queue with no cap.

| Location                                                            | Entry                              | Observed / expects                                                                                                                                                    | Status        |
| ------------------------------------------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `src/server/core/postRetirement.ts:31` `classifyPostLookupError`    | All post lookups                   | S10 and S1 → `retryable`. Expects: S10 → `missing`; S1 → `missing` candidate                                                                                          | **confirmed** |
| `src/server/triggers/scheduler.ts:584` (catch in the queued update) | `posts-updater-job` (every minute) | 690 failures in 13 h on r/SubGoal (t3_1xstm2j, 2026-12-05). Expects: retire only after a second source confirms; otherwise defer with a capped, counted, logged retry | **confirmed** |
| `src/server/triggers/scheduler.ts:483` (`getPostAvailability`)      | same                               | `getPostById` returned the deleted post with no removal signal, so it was read as active                                                                              | suspected     |
| `src/server/core/sourcePostDeletion.ts:233` (deletion verification) | Source-post deletion               | Depends on the same signals                                                                                                                                           | suspected     |

- **Cells / records:** `R-W6-01` on C5-queued-post-update, C5-retirement and
  C6-deletion-verification × areas 1.03, 3.05, 6.06, 6.08, 7.08, 9.05,
  10.10, 13.08.
- **Existing tests:** `postRetirement.test.ts:104` uses string-code shapes;
  `sourcePostDeletion.test.ts` covers S7 only. No test uses S10 or S1.
- **Confirmation rule:** the catch at `scheduler.ts:584` retires on one
  `isMissingPostError` answer. Fixing only the classifier would make that one
  answer retire the post. The card requires a second source first.
- **Card:** #309 (slice 1) only caps the retry loop with a backoff and a
  logged exhausted state. It doesn't retire posts or change the shared
  classifier.
- **Open decision:** which second signal confirms deletion. The same error on
  a later run is the same source repeating, not a second source, and
  `getPostById` (the other source) showed no deletion, so the sources
  disagree. Candidates: an `onPostDelete` record, or a `getPostById` that
  shows `[deleted]` or a `removedByCategory`. Retirement waits for this.

## What the pilot should tell us

- Whether one card per contract is small enough for a cheaper agent.
- Whether `@devvit/test` plus named stubs is enough, or the fault harness
  needs SDK-accurate shapes first (#225 says the fake is part of the bug).
- How long a crosswalk row takes, before doing the remaining records.

## Review notes (2026-12-07)

An independent review of the first cards led to these changes, now in the
template:

- Every assertion must be observable from the card's entry point. A
  discovery test can't prove onboarding doesn't submit a replacement, so
  #225 was split.
- Each card names a positive control (proof the fixture reaches the branch
  under test), regression versus guard cases, the mock boundary, and the
  stored state before, after and on replay.
- A ledger cell is `covered` only by a test at that cell's own caller and
  failure mode. A shared helper's test is supporting evidence.
