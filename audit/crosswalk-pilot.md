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
  **Confirmed** by #307 case R2 on the baseline, and fixed in #315.
- **Cards:** #307 (slice 1, fixed in #315): discovery reads `getPostData()`
  through `readGoalPostData` and returns `goal`, `not_goal` or `unknown`.
  #310 (slice 2, fixed in #324): when `getPostData` fails, onboarding defers
  instead of submitting a second goal. Before #324, discovery marked the post
  `unknown` but nothing reported it, so reconciliation said `missing`.
- **Still open on #225:** the other callers of
  `ensureExistingSubscriberGoalHighlighted` (`appRepair.ts:386`,
  `autoCreateNextGoal.ts:416`, `onboardingLifecycle.ts:203`,
  `onboardingWarning.ts:787`) still read `missing` when a candidate is
  `unknown`; the dead `postData` reads at `highlightReconciliation.ts:368` and
  `liveSubscriberGoalHighlights.ts:100`; and `postData` on the fault-harness
  fakes.

## 2. #226: transaction conflicts are only detected by `exec()` length

**Pattern:** transaction conflicts. **Severity:** high.

In production a WATCH conflict makes `exec()` throw
`2 UNKNOWN: redis: transaction failed` (error-shapes.md S2). The retry loops
check `(await tx.exec()).length > 0`, so the throw escapes on the first
attempt and the retry never runs. Confirmed in production on the mod-action
path (`internal_trigger_failed`, 503).

| Location (retry loop on `exec()` length)                  | Entry                                         | Status            |
| --------------------------------------------------------- | --------------------------------------------- | ----------------- |
| `src/server/data/scheduledPostDisplacementQueue.ts:30`    | `onModAction` (unsticky) → displacement check | **fixed** in #317 |
| `src/server/jobs/queue.ts:50` `updateJobRecord`           | Every job in the job runner                   | **fixed** in #317 |
| `src/server/core/goalHealth.ts:196`                       | Goal health claim                             | suspected         |
| `src/server/core/milestoneNotifications.ts:263, 356, 835` | Milestone notifications                       | suspected         |
| `src/server/core/appAccountRecoveryState.ts:64`           | App account recovery                          | suspected         |
| `src/server/data/recentSubscriberErasure.ts:108, 217`     | Data removal                                  | suspected         |
| `src/server/data/statisticsAnalytics.ts:126`              | Statistics                                    | suspected         |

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
- **Card:** #308, fixed in #317: `runWatchedTransaction`
  (`src/server/utils/watchedTransaction.ts`) retries a thrown conflict or an
  empty `exec()`, with a cap and an exhausted error, at the confirmed site and
  `queue.ts`. The other sites in the table are still open and use the same
  helper.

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
- **Card:** #309, fixed in #323: a failing queued edit backs off (2, 5, 15
  and 60 minutes, then daily) through `getJobRetry` and the existing recheck
  key, with a counted, logged exhausted state
  (`src/server/triggers/postUpdateFailures.ts`). It doesn't retire posts or
  change the shared classifier.
- **Open decision:** which second signal confirms deletion. The same error on
  a later run is the same source repeating, not a second source, and
  `getPostById` (the other source) showed no deletion, so the sources
  disagree. Candidates: an `onPostDelete` record, or a `getPostById` that
  shows `[deleted]` or a `removedByCategory`. Retirement waits for this.

## Pilot results (2026-12-09)

All four cards are merged: #307 → #315, #308 → #317, #309 → #323,
#310 → #324. Codex agents worked each one from the card and
`docs/test-cards.md`, with the one-sentence prompt.

| Card | Runs | What stopped or failed                                                                           | Fix to the process                                                    |
| ---- | ---- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------- |
| #307 | 3    | Card errors (wrong highlight shape, read-only assumption); git sandbox; agent switched my folder | Author checklist; step 0 permissions; separate worktrees              |
| #308 | 1    | PR CI failed: a new file wasn't in `audit/scope.json`; reported evidence was stale               | Re-run `verify` after every change; wait for PR CI                    |
| #309 | 2    | Card named a "setup to follow" whose mocks contradicted the card                                 | Checklist: open any cited setup; proven fixture                       |
| #310 | 2    | Stale prerequisite ("merged and reviewed"); four harness gaps the card didn't know about         | Prerequisites state facts; proven fixture; card rewritten from probes |

### Answers to the pilot's questions

- **Is one card per contract small enough for a cheaper agent?** Yes. Every
  card ended in a merged fix with baseline and post-fix evidence. But one card
  per PR is too slow for the whole audit (below).
- **Is `@devvit/test` plus named stubs enough?** Yes. The fault harness didn't
  need replacing first. The harness lacks Listings, Moderation, Wiki and Flair,
  a subscriber count, and an app user with mod permissions; each gap was
  covered by a short, named stub.
- **How long does a row take?** Tracing and writing a card took longer than
  the agent's run, and most stops came from card errors, not the agent. The
  card author is the bottleneck.

### What carries forward

- **Proven fixture.** The author runs the positive control on the baseline
  before a card is `agent-ready`. On #310 this found four harness gaps and
  showed the planned regression already held.
- **Baseline probes.** A suspected failure is probed on the baseline before it
  becomes a regression case. A probe that passes becomes a guard or an
  "already holds" note.
- **Positive control and stored-state assertions.** Each test proves it
  reached the branch under test, then asserts on Redis state and side effects.
- **Resume.** After a stop, the maintainer fixes the card and sends "Resume";
  the agent keeps the commits that still match.
- **Skip and report.** An agent finishes what it can and lists the rest; it
  never guesses.

### Next: sweeps instead of single cards

One PR per contract would take too long for 96 records. The next phase groups
records into about 10–20 patterns and works each as one **sweep**: one shared
fixture and fault shape, proven once, and a table of sites (one row per caller,
with its entry point and expected result). The tests are repeated across the
sites. The open work above seeds the first two:

- **Redis transaction conflicts** (#226): the remaining `exec()` sites, using
  `runWatchedTransaction`.
- **An uncertain answer read as "none"** (#225 and the AGENTS.md confirmation
  rule): the other callers that treat `unknown` as `missing`.

Retiring a post that's really deleted (R-W6-01) waits on a decision: which
second signal confirms the deletion.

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
