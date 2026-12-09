# Remaining silent-error audit sweep plan

Planning baseline `origin/main` at `8f982d8`. The plan assigns 96 records, 57 paths and all open issues from the GitHub inventory. The [pilot](crosswalk-pilot.md), [test-card runbook](../docs/test-cards.md), [template](../.github/ISSUE_TEMPLATE/test-card.md) and [fault shapes](error-shapes.md) inform the cards. Proof fixtures are intentionally empty at planning time.

## Execution and acceptance

1. Resolve removals first. Drop approved deletions from subsequent code/test scopes. Each numbered sweep merges before the next starts. Each lettered part merges in order. Parallel eligibility refers to independent read-only evidence and fixture preparation. Never edit the same source, test or ledger file in parallel. Later sweeps use earlier contracts and change only their distinct site behavior.
2. Trace the real caller, confirm installed 0.15.7 types and follow the [Devvit docs map](../docs/devvit-docs-map.md) before implementing. Refresh the baseline after prerequisite merges. Prove the fixture's positive control at the app entry and paste the working fixture before filing a card as agent-ready.
3. Probe every suspected record first. A passing contract becomes **already holds** with its assertion and baseline command. A failing probe becomes a failing-before/passing-after regression and is fixed in its sweep. Confirmed problems receive regressions for outstanding behavior and a recheck of merged fixes. Platform questions need independent evidence or a written harness limitation.
4. Require **covered** or a per-cell written harness limitation for every cell with a record or problem, possible loss/corruption of stored data, or execution on a scheduled job path. The named caller test proves a failure injection breaks an invariant without the fix. Assert durable state and side effects; test replay, overlap, partial failure and retry for new jobs, locks and retries. Other applicable cells reach covered or partial with the path rationale below. No white cells.
5. Reach zero ○. Every ◐ upgrades to ● or carries a per-cell reason and compensating evidence. Use `logDiagnostic` for failed handoffs, preserve event names and redact user identity. Every scheduled action records acted info, caught warn/error that leaves other actions running, or skipped info with reason; recurrent failures carry count and first-seen. Every invocation that reaches completion prints one summary, including empty runs. Observe absent deliveries and killed invocations independently.
6. Keep Redis key strings, field names and compatible formats. Specify migration, expiration/cleanup and replay. Run focused before/after tests, `npm run verify`, audit validation where applicable, and review PR CI. No deployment commands.

Parts include source and caller tests plus their audit evidence. Budget about 25 files and 1,500 changed lines per part. If the proved scope exceeds either estimate, cut another ordered part at a caller boundary before coding. Each site belongs to one part of its sweep. A later sweep may edit the same file for a distinct branch after the earlier merge.

## Removal decisions

Each row is a maintainer decision. Resolve them before any affected fix part starts. If retirement is approved, sweep 1 owns removal, verification of retained behavior, and closure of affected ledger cells as no longer applicable with evidence. Later parts drop those source sites and their tests. If retained, the fallback owner covers the reachable branches, including missing evidence and upgrades. No test should be added to a branch scheduled for removal.

<!-- prettier-ignore -->
| Candidate | Decision and evidence needed | Retained scope |
| --- | --- | --- |
| #139 post-kind migration | Confirm oldest installed version contains the archived-post fixes and that due, backed-off and exhausted work has drained across representative old installs. Approve winding down the batch, initialization and old queue state. | Sweep 2 transaction behavior, sweep 5 bounded retry, sweep 6 actions and the migration path. |
| #139 legacy after-subscribe migration | Confirm old stored actions migrated and verify completion on old installs. Approve removal of cron/repair wiring and queue cleanup. | Sweeps 5–6 own surviving migration retry/log/test evidence. |
| #139 legacy actionless rendering fallback | Decide separately whether old posts still viewable on Reddit require `resolveStoredAfterSubscribeAction`'s fallback. | Sweep 13 preserves usable views and legacy rendering; sweep 9 preserves erasure for any surviving data. |
| #139 2.1.x onboarding readers | Inspect oldest installations and pending reminders, `legacyAttempts`, `findLegacyReminderDisposition` and `findPendingLegacyOnboardingWork`. Approve reader/bridge retirement only with an upgrade story for stored state. | Sweep 7 includes legacy input and replay. |
| Old AutoGoal lock reader | Determine whether an old worker can still own `auto_create_next_goal_v1_lock:<post>` or resume across an upgrade. Decide whether the compatibility check may be deleted. | Sweeps 5 and 7 retain contention and skip handling. |
| Legacy `subreddit_not_sfw` reason and historical warning dispositions | Decide if all historical states have been migrated and upgrade guards can retire. Existing policy allows NSFW onboarding. Ambiguous historical sends must never be replayed as a second warning. | Sweeps 3 and 7 keep the approved recovery and compatibility behavior. |
| Devvit Blocks `postsUpdaterJob`, invite-new-subs poll/report/delivery, duplicate current USER cron | Inventory by manager, job ID and kind. Decide which known obsolete runtime IDs to cancel and how to handle unknown entries. Preserve the valid manifest cron. | Sweep 1 inventories and records the exceptions; sweep 6 owns telemetry for jobs that remain. |
| Older submission marker formats and legacy identity/erasure readers | Verify no unresolved operation or old persisted identity format remains reachable. Decide whether to keep the readers; preserve moderator and self-erasure for any data still retained. | Sweeps 9–10 cover surviving readers and replay. |
| Optional products or features with their own work | Decide whether the hub crosspost/mirror, milestone notifications, journeys, CTA activity tracking or onboarding warning remains a product commitment. Removal requires confirming real users, queued work and data wind-down. Default plan is conditional on scope selection. | Retained behavior proceeds through sweeps 3, 5–9, 11–12 and 14 as applicable. |

The worktree baseline has three configured scheduler endpoint names. `posts-updater-job` is the manifest's recurring job. `app-account-recovery-job` and `milestone-notification-job` are run-once deliveries, with distinct scheduled follow-ups. The Redis due-worker index is a separate inventory. Read [the audit's scheduler inventory design](scheduled-jobs.md) and reconcile actual jobs on approved older and current installs before cancellation.

## Ordered sweeps

### 01. Retire obsolete features and jobs (L)

Inventory compatibility work and wind down only approved features and obsolete jobs.

First because retirement drops affected sites from every subsequent test and fix.

#### Source

- **Issue / record** [R-S8-01](records/R-S8-01.md)
- **Issue disposition** Closes #139 under the conditions in the issue table. Partly closes #240.
- **Crosswalk row** [Job inventory](scheduled-jobs.md).
- **Baseline commit** `8f982d8` for verification of sites. Refresh before running the implementation probe.
- **Audit cells** 43 distinct. **Tests** 43 mandatory upgrades (20 no test, 23 partial), 0 covered cells to verify. **Output** 0 ○ and 0 ◐. **Problems** 0 confirmed and 1 suspected.

#### Entry point

<!-- prettier-ignore -->
| File:function at HEAD | Entry point | Today | Expected | Probe first? |
| --- | --- | --- | --- | --- |
| `devvit.json:scheduler.tasks` R-S8-01 | cron: posts-updater-job (*/1 * * * *) | The app never lists or cancels scheduled jobs. Installations that ran the pre-Devvit Web version may still have a runtime cron named postsUpdaterJob firing every minute with no matching task, so nothing appears in the app's logs. | Inventory compatibility work and wind down only approved features and obsolete jobs. | Inventory first |
| `src/server/triggers/appChanged.ts:recordLifecycleAndScheduleRepairs` (L80) R-S8-01 | cron: posts-updater-job (*/1 * * * *) | The app never lists or cancels scheduled jobs. Installations that ran the pre-Devvit Web version may still have a runtime cron named postsUpdaterJob firing every minute with no matching task, so nothing appears in the app's logs. | Inventory compatibility work and wind down only approved features and obsolete jobs. | Inventory first |
| `src/server/core/appRepair.ts:runRepairPhases` (L140) R-S8-01 | cron: posts-updater-job (*/1 * * * *) | The app never lists or cancels scheduled jobs. Installations that ran the pre-Devvit Web version may still have a runtime cron named postsUpdaterJob firing every minute with no matching task, so nothing appears in the app's logs. | Inventory compatibility work and wind down only approved features and obsolete jobs. | Inventory first |
| `src/server/data/postKindMigration.ts:processPostKindMigrationBatch` (L84) | upgrade, repair and maintenance | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Inventory compatibility work and wind down only approved features and obsolete jobs. | Inventory first |
| `src/server/data/legacyAfterSubscribeActionMigration.ts:processLegacyAfterSubscribeActionMigrationBatch` (L110) | upgrade, repair and maintenance | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Inventory compatibility work and wind down only approved features and obsolete jobs. | Inventory first |
| `src/server/data/subGoalData.ts:resolveStoredAfterSubscribeAction` (L457) | upgrade, repair and maintenance | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Inventory compatibility work and wind down only approved features and obsolete jobs. | Inventory first |
| `src/server/core/onboardingLegacyState.ts:findPendingLegacyOnboardingWork` (L15) | upgrade, repair and maintenance | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Inventory compatibility work and wind down only approved features and obsolete jobs. | Inventory first |
| `src/server/core/onboardingLegacyState.ts:findLegacyReminderDisposition` (L103) | upgrade, repair and maintenance | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Inventory compatibility work and wind down only approved features and obsolete jobs. | Inventory first |
| `src/server/core/autoCreateNextGoal.ts:processDueSource` (L139) | upgrade, repair and maintenance | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Inventory compatibility work and wind down only approved features and obsolete jobs. | Inventory first |
| `src/server/triggers/scheduler.ts:runMaintenanceMigrations` (L366) | C8-after-subscribe-migration · cron: posts-updater-job | scheduler entry in this path. Trace result and any stored effects at the fault boundary. | Legacy settings migrated, replay-safe | Inventory first |

#### Fixture and mock boundary

- **Harness / mock boundary** Use real Redis and app dispatch; stub scheduler responses and manager metadata. Live rollout and delivery need installation evidence.
- **Starting state and positive control** Seed old queue/state and scheduled IDs. Assert the listed entry reached the target boundary and captured pre-fault durable state.

#### Proven fixture

#### Injected fault

S7 on listJobs or cancelJob; a mixed current, legacy, duplicate and unknown job inventory is the positive control.

#### Regression and guard cases

Seed old queue/state and scheduled IDs. Cancel approved obsolete entries with a capped retry, preserve current and unknown jobs, prove replay.

For each suspected contract, run the caller probe on the baseline. Capture passes as **already holds**. Keep passing guards for ordinary success, legitimate skips and shipped compatibility behavior. Re-run the exact injection after the fix and on replay.

#### Stored state

Seed old queue/state and scheduled IDs. Cancel approved obsolete entries with a capped retry, preserve current and unknown jobs, prove replay.

Where the caller only renders or logs, assert that unrelated persisted or external state stays intact during failure and replay.

#### Fix scope (if the regression fails)

Inventory and wind-down, then retire each approved migration with compatible replay and storage evidence.

- **Files for conflict checks** `devvit.json`, `src/server/triggers/appChanged.ts`, `src/server/triggers/appChanged.test.ts`, `src/server/core/appRepair.ts`, `src/server/core/appRepair.test.ts`, `src/server/data/postKindMigration.ts`, `src/server/data/postKindMigration.test.ts`, `src/server/data/legacyAfterSubscribeActionMigration.ts`, `src/server/data/legacyAfterSubscribeActionMigration.test.ts`, `src/server/data/subGoalData.ts`, `src/server/core/onboardingLegacyState.ts`, `src/server/core/autoCreateNextGoal.ts`, `src/server/core/autoCreateNextGoal.test.ts`, `src/server/triggers/scheduler.ts`, `src/server/triggers/scheduler.test.ts`. Estimate 15 listed files plus focused caller tests and audit evidence, with up to 1,000 changed lines in this part.
- **Retained paths** Migration ledger cells are conditional. If retired, record no-longer-applicable evidence here. If kept, sweeps 2, 5 and 6 cover storage, retry and diagnostics respectively, and sweep 16 verifies their final bar.
- **Parallel eligibility** Serial after the preceding sweep and ordered parts.

#### Open decisions

Resolve every removal decision above and approve handling of unknown scheduler IDs.

#### Review evidence (paste in the PR)

- [ ] Baseline positive control and failure output, then post-fix regression, guard and replay output.
- [ ] Stored state, external side effects and diagnostic assertions anchored at the named entries.
- [ ] Any already-holds disposition and precise harness limitations.
- [ ] `npm run verify`, applicable audit validation and PR CI.

#### Audit scope

- `C8-after-subscribe-migration` `3.02`, `3.07`, `3.09`, `5.03`, `5.04`, `5.06`, `5.07`, `5.09`, `5.10`, `7.02`, `7.03`, `7.05`, `7.07`, `7.09`, `8.01`, `8.02`, `8.04`, `8.05`, `8.07`, `12.01`, `12.03`, `12.04`.
- `C8-post-kind-migration` `3.02`, `3.07`, `3.09`, `5.03`, `5.04`, `5.06`, `5.10`, `7.02`, `7.06`, `7.09`, `8.01`, `8.02`, `8.04`, `8.05`, `8.07`, `8.08`, `9.05`, `12.01`, `12.03`, `12.04`.
- `C8-posts-updater-run` `12.03`.

Apply the test, output and problem changes independently. Supply shared-cell evidence to the final owner. For a removed branch, document why the cell became inapplicable. Supporting helper tests require caller evidence before claiming coverage.

### 02. Redis WATCH conflicts (XL)

Use runWatchedTransaction for retryable WATCH conflicts and preserve operation-specific recovery for other failures.

After removals and before workflows depend on reliable writes.

#### Source

- **Issue / record** [R-S7-03](records/R-S7-03.md)
- **Issue disposition** Closes #226 under the conditions in the issue table. Partly closes #239.
- **Crosswalk row** [Redis transactions](crosswalk-pilot.md#2-226-transaction-conflicts-are-only-detected-by-exec-length).
- **Baseline commit** `8f982d8` for verification of sites. Refresh before running the implementation probe.
- **Audit cells** 23 distinct. **Tests** 11 mandatory upgrades (1 no test, 10 partial), 12 covered cells to verify. **Output** 0 ○ and 0 ◐. **Problems** 12 confirmed and 3 suspected.

#### Entry point

<!-- prettier-ignore -->
| File:function at HEAD | Entry point | Today | Expected | Probe first? |
| --- | --- | --- | --- | --- |
| A · `src/server/core/appAccountRecoveryState.ts:updateRecoveryState` (L44) R-S7-03 | account recovery or app lifecycle | `return (await tx.exec()).length > 0;` at L64. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| A · `src/server/core/goalHealth.ts:claimHealthCheck` (L162) R-S7-03 | hourly goal health | `if ((await tx.exec()).length > 0) return claimed;` at L196. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| A · `src/server/core/milestoneNotifications.ts:replaceState` (L248) R-S7-03 | completion, batch delivery or continuation recovery | `return (await tx.exec()).length > 0;` at L263. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| A · `src/server/core/milestoneNotifications.ts:saveDecision` (L330) R-S7-03 | completion, batch delivery or continuation recovery | `if ((await tx.exec()).length > 0) return true;` at L356. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| A · `src/server/core/milestoneNotifications.ts:markContinuationScheduled` (L814) R-S7-03 | completion, batch delivery or continuation recovery | `if ((await tx.exec()).length) return;` at L835. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| A · `src/server/core/milestoneNotifications.ts:rescheduleRecovery` (L953) R-S7-03 | completion, batch delivery or continuation recovery | `await tx.exec();` at L978. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| A · `src/server/core/milestoneNotifications.ts:terminalRecovery` (L981) R-S7-03 | completion, batch delivery or continuation recovery | `await tx.exec();` at L1006. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| A · `src/server/data/crosspostMappings.ts:updateCrosspostMappings` (L18) R-S7-03 | hub crosspost and mapping rebuild | `const result = await tx.exec();` at L39. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| A · `src/server/data/postKindMigration.ts:schedulePostKindMigrationRetry` (L136) R-S7-03 | post-kind batch if retained | `const result = await transaction.exec();` at L179. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| A · `src/server/data/recentSubscriberErasure.ts:eraseOrderPage` (L55) R-S7-03 | moderator and self-erasure | `if ((await tx.exec()).length > 0) return page.cursor;` at L108. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| A · `src/server/data/recentSubscriberErasure.ts:pruneRetiredRecentSubscriber` (L190) R-S7-03 | moderator and self-erasure | `if ((await tx.exec()).length > 0) return;` at L217. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| A · `src/server/data/scheduledPostDisplacementQueue.ts:updateChecks` (L9) R-S7-03 | onModAction unsticky | `return runWatchedTransaction({` at L13. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Existing pilot guard |
| A · `src/server/data/statisticsAnalytics.ts:claim` (L88) R-S7-03 | statistics event | `if ((await transaction.exec()).length > 0) return true;` at L126. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| A · `src/server/data/subGoalData.ts:addRecentSubscriberPostIndex` (L201) R-S7-03 | subscribe, goal registration and erasure | `const result = await tx.exec();` at L236. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| A · `src/server/data/subGoalData.ts:eraseFromRecentSubscribers` (L1248) R-S7-03 | subscribe, goal registration and erasure | `const result = await tx.exec();` at L1312. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| A · `src/server/data/subscriberTracking.ts:persistAcceptedSubscriberTracking` (L217) R-S7-03 | subscribe, tracking repair and erasure | `const result = await tx.exec();` at L327. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| A · `src/server/data/subscriberTracking.ts:applySubscriberTracking` (L338) R-S7-03 | subscribe, tracking repair and erasure | `const result = await tx.exec();` at L398. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| A · `src/server/data/subscriberTracking.ts:commitSubscriberTracking` (L490) R-S7-03 | subscribe, tracking repair and erasure | `const result = await tx.exec();` at L554. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| A · `src/server/data/subscriberTracking.ts:cleanupSubscriberTracking` (L560) R-S7-03 | subscribe, tracking repair and erasure | `const result = await tx.exec();` at L604. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| A · `src/server/data/subscriberTracking.ts:removeUnusableQueueEntry` (L620) R-S7-03 | subscribe, tracking repair and erasure | `const result = await tx.exec();` at L640. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| A · `src/server/data/subscriberTracking.ts:rescheduleSubscriberTracking` (L646) R-S7-03 | subscribe, tracking repair and erasure | `const result = await tx.exec();` at L687. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| A · `src/server/data/subscriberTracking.ts:writeErasureFence` (L887) R-S7-03 | subscribe, tracking repair and erasure | `const result = await tx.exec();` at L911. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| A · `src/server/data/subscriberTracking.ts:clearPendingUsernameOwnership` (L917) R-S7-03 | subscribe, tracking repair and erasure | `const result = await tx.exec();` at L961. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| B · `src/server/jobs/queue.ts:updateJobRecord` (L23) R-S7-03 | scheduled due-worker claims and outcomes | `return runWatchedTransaction({` at L30. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Existing pilot guard |
| B · `src/server/utils/cronRun.ts:commitFailureHistory` (L287) R-S7-03 | cron failure history | `const results = (await tx.exec()) as unknown[] \| null \| undefined;` at L309. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| B · `src/server/utils/redisOwnedLock.ts:releaseOwnedRedisLock` (L74) R-S7-03 | owning request/job lock release | `const result = await transaction.exec();` at L98. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |
| B · `src/server/utils/watchedTransaction.ts:runWatchedTransaction` (L32) R-S7-03 | shared helper through adapted caller | `execution = await tx.exec();` at L53. | Retry S2 after a fresh WATCH with a bound. Preserve caller recovery for unrelated failures and uncertain results. | Yes, remaining caller |

#### Fixture and mock boundary

- **Harness / mock boundary** Real Redis and callers with one explicit EXEC fault. The harness never generates a real WATCH conflict or ACK-loss ambiguity.
- **Starting state and positive control** Seed watched records, scores or owner tokens. Assert the listed entry reached the target boundary and captured pre-fault durable state.

#### Proven fixture

#### Injected fault

S2 Error('2 UNKNOWN: redis: transaction failed') from first EXEC; S3 and unrelated errors are guards against blind retry.

#### Regression and guard cases

Seed watched records, scores or owner tokens. Observe fresh WATCH after conflict, capped exhaustion and no loss of another owner's token. Verify normal replay and S3 policy.

For each suspected contract, run the caller probe on the baseline. Capture passes as **already holds**. Keep passing guards for ordinary success, legitimate skips and shipped compatibility behavior. Re-run the exact injection after the fix and on replay.

#### Stored state

Seed watched records, scores or owner tokens. Observe fresh WATCH after conflict, capped exhaustion and no loss of another owner's token. Verify normal replay and S3 policy.

Where the caller only renders or logs, assert that unrelated persisted or external state stays intact during failure and replay.

#### Fix scope (if the regression fails)

Review every direct EXEC; #317 callers already use the helper. Keep cron's deadline guard and verify existing conflict semantics.

- **Part A files** `src/server/core/appAccountRecoveryState.ts`, `src/server/core/goalHealth.ts`, `src/server/core/goalHealth.test.ts`, `src/server/core/milestoneNotifications.ts`, `src/server/core/milestoneNotifications.test.ts`, `src/server/data/crosspostMappings.ts`, `src/server/data/postKindMigration.ts`, `src/server/data/postKindMigration.test.ts`, `src/server/data/recentSubscriberErasure.ts`, `src/server/data/scheduledPostDisplacementQueue.ts`, `src/server/data/scheduledPostDisplacementQueue.test.ts`, `src/server/data/statisticsAnalytics.ts`, `src/server/data/statisticsAnalytics.test.ts`, `src/server/data/subGoalData.ts`, `src/server/data/subscriberTracking.ts`, `src/server/data/subscriberTracking.test.ts`. Estimate 16 listed files plus focused caller tests and audit evidence, with up to 1,300 changed lines in this part.
- **Part B files** `src/server/jobs/queue.ts`, `src/server/jobs/queue.test.ts`, `src/server/utils/cronRun.ts`, `src/server/utils/cronRun.test.ts`, `src/server/utils/redisOwnedLock.ts`, `src/server/utils/redisOwnedLock.test.ts`, `src/server/utils/watchedTransaction.ts`, `src/server/utils/watchedTransaction.test.ts`. Estimate 8 listed files plus focused caller tests and audit evidence, with up to 1,300 changed lines in this part.
- **Parallel eligibility** Serial after the preceding sweep and ordered parts.

#### Open decisions

Confirm how to handle any ambiguous commit and which old migration callers survive.

#### Review evidence (paste in the PR)

- [ ] Baseline positive control and failure output, then post-fix regression, guard and replay output.
- [ ] Stored state, external side effects and diagnostic assertions anchored at the named entries.
- [ ] Any already-holds disposition and precise harness limitations.
- [ ] `npm run verify`, applicable audit validation and PR CI.

#### Audit scope

- `C2-join-goal` `6.07`, `7.03`, `10.10`.
- `C2-join-tiny` `6.07`, `7.03`, `10.10`.
- `C5-completion-detection` `7.03`, `7.08`, `9.05`.
- `C6-mod-action` `1.04`, `6.07`, `7.03`, `7.08`, `10.10`.
- `C8-community-mutation-lease` `1.04`, `7.03`, `7.08`, `10.10`.
- `C8-job-runner` `1.04`, `6.07`, `7.03`, `9.05`, `10.10`.

Apply the test, output and problem changes independently. Supply shared-cell evidence to the final owner. For a removed branch, document why the cell became inapplicable. Supporting helper tests require caller evidence before claiming coverage.

### 03. Unknown is a workflow outcome (XL)

Carry uncertain evidence to callers before creating, cancelling, sending or closing work permanently.

After reliable transactions and before downstream workflows encode their own uncertainty logic.

#### Source

- **Issue / record** [R-S5-02](records/R-S5-02.md), [R-W5-01](records/R-W5-01.md), [R-W5-04](records/R-W5-04.md), [R-W5-07](records/R-W5-07.md), [R-W5-09](records/R-W5-09.md), [R-W5-12](records/R-W5-12.md), [R-W5-21](records/R-W5-21.md), [R-W5-22](records/R-W5-22.md), [R-W7-02](records/R-W7-02.md), [R-W7-11](records/R-W7-11.md)
- **Issue disposition** Closes #225, #224 under the conditions in the issue table. Partly closes #238, #245, #248.
- **Crosswalk row** [Legacy post metadata](crosswalk-pilot.md#1-225-legacy-goal-metadata-read-from-a-field-the-sdk-never-sets).
- **Baseline commit** `8f982d8` for verification of sites. Refresh before running the implementation probe.
- **Audit cells** 26 distinct. **Tests** 13 mandatory upgrades (2 no test, 11 partial), 13 covered cells to verify. **Output** 0 ○ and 0 ◐. **Problems** 0 confirmed and 16 suspected.

#### Entry point

<!-- prettier-ignore -->
| File:function at HEAD | Entry point | Today | Expected | Probe first? |
| --- | --- | --- | --- | --- |
| A · `src/server/utils/subredditBlacklist.ts:isSubredditBlacklisted` (L29) R-S5-02 | form: createSubscriberGoalForm / cron: posts-updater-job → onboarding job / cron: posts-updater-job → automatic goal retry job / client startup (app.html) / click: post-join action / client startup (subscribe-only.html) / client startup (app.html, CTA post kind) | isSubredditBlacklisted reads the central blacklist through the Devvit cache helper. If loading or parsing fails, it logs blacklist_check_degraded and returns false, so the subreddit is treated as allowed. | Carry uncertain evidence to callers before creating, cancelling, sending or closing work permanently. | Yes |
| A · `src/server/core/onboardingEligibility.ts:getOnboardingEligibility` (L24) R-W5-01 | cron: posts-updater-job → onboarding job | If getCurrentSubreddit() returns fewer than 1,000 subscribers (or a stale, zero or missing count), onboarding saves itself as complete/ineligible and is not retried until the next install or upgrade. | Carry uncertain evidence to callers before creating, cancelling, sending or closing work permanently. | Yes |
| A · `src/server/core/onboardingSubscriberGoal.ts:runOnboardingCreation` (L778) R-W5-01 | cron: posts-updater-job → onboarding job / trigger: onAppInstall / trigger: onAppUpgrade | If getCurrentSubreddit() returns fewer than 1,000 subscribers (or a stale, zero or missing count), onboarding saves itself as complete/ineligible and is not retried until the next install or upgrade. | Carry uncertain evidence to callers before creating, cancelling, sending or closing work permanently. | Yes |
| A · `src/server/core/goalDiscovery.ts:findValidSubscriberGoals` (L166) R-W5-04 | onboarding, AutoGoal, repair | #315 reads SDK metadata and #324 defers onboarding on unknown. Other callers, direct fields, SDK-inaccurate fakes and incomplete scans remain. | A partial search or unknown SDK metadata preserves the incumbent and defers replacement; confirmed absence allows one submit. | Yes |
| A · `src/server/core/goalPostData.ts:readGoalPostData` (L25) R-W5-04 | cron: posts-updater-job → onboarding job / onboarding, AutoGoal, repair / trigger: onAppUpgrade / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job → scheduled jobs | #315 reads SDK metadata and #324 defers onboarding on unknown. Other callers, direct fields, SDK-inaccurate fakes and incomplete scans remain. | A partial search or unknown SDK metadata preserves the incumbent and defers replacement; confirmed absence allows one submit. | Yes |
| A · `src/server/core/highlightReconciliation.ts:ensureExistingSubscriberGoalHighlightedUnderLease` (L114) R-W5-04 | cron: posts-updater-job → onboarding job / onboarding, AutoGoal, repair / trigger: onAppUpgrade / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job → scheduled jobs | #315 reads SDK metadata and #324 defers onboarding on unknown. Other callers, direct fields, SDK-inaccurate fakes and incomplete scans remain. | A partial search or unknown SDK metadata preserves the incumbent and defers replacement; confirmed absence allows one submit. | Yes |
| A · `src/server/data/liveSubscriberGoalHighlights.ts:readLiveGoalMetadata` (L96) R-W5-04 | cron: posts-updater-job → onboarding job / onboarding, AutoGoal, repair / trigger: onAppUpgrade / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job → scheduled jobs | #315 reads SDK metadata and #324 defers onboarding on unknown. Other callers, direct fields, SDK-inaccurate fakes and incomplete scans remain. | A partial search or unknown SDK metadata preserves the incumbent and defers replacement; confirmed absence allows one submit. | Yes |
| A · `src/server/core/appRepair.ts:reconcileRepairHighlights` (L379) R-W5-04 | cron: posts-updater-job → onboarding job / onboarding, AutoGoal, repair / trigger: onAppUpgrade / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job → scheduled jobs | #315 reads SDK metadata and #324 defers onboarding on unknown. Other callers, direct fields, SDK-inaccurate fakes and incomplete scans remain. | A partial search or unknown SDK metadata preserves the incumbent and defers replacement; confirmed absence allows one submit. | Yes |
| A · `src/server/core/autoCreateNextGoal.ts:checkSuccessorInventory` (L403) R-W5-04 | cron: posts-updater-job → onboarding job / onboarding, AutoGoal, repair / trigger: onAppUpgrade / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job → scheduled jobs | #315 reads SDK metadata and #324 defers onboarding on unknown. Other callers, direct fields, SDK-inaccurate fakes and incomplete scans remain. | A partial search or unknown SDK metadata preserves the incumbent and defers replacement; confirmed absence allows one submit. | Yes |
| A · `src/server/core/onboardingLifecycle.ts:reconcileOnboardingForLifecycleUnderLease` (L130) R-W5-04 | cron: posts-updater-job → onboarding job / onboarding, AutoGoal, repair / trigger: onAppUpgrade / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job → scheduled jobs | #315 reads SDK metadata and #324 defers onboarding on unknown. Other callers, direct fields, SDK-inaccurate fakes and incomplete scans remain. | A partial search or unknown SDK metadata preserves the incumbent and defers replacement; confirmed absence allows one submit. | Yes |
| B · `src/server/core/onboardingWarning.ts:reconcileWarningExistingGoal` (L779) R-W5-04 | cron: posts-updater-job → onboarding job / onboarding, AutoGoal, repair / trigger: onAppUpgrade / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job → scheduled jobs | #315 reads SDK metadata and #324 defers onboarding on unknown. Other callers, direct fields, SDK-inaccurate fakes and incomplete scans remain. | A partial search or unknown SDK metadata preserves the incumbent and defers replacement; confirmed absence allows one submit. | Yes |
| A · `src/server/core/onboardingSubscriberGoal.ts:checkOnboardingCreationHighlights` (L942) R-W5-04 | cron: posts-updater-job → onboarding job / onboarding, AutoGoal, repair / trigger: onAppUpgrade / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job → scheduled jobs | #315 reads SDK metadata and #324 defers onboarding on unknown. Other callers, direct fields, SDK-inaccurate fakes and incomplete scans remain. | A partial search or unknown SDK metadata preserves the incumbent and defers replacement; confirmed absence allows one submit. | Yes |
| B · `src/server/testing/faultHarness.ts:module` R-W5-04 | cron: posts-updater-job → onboarding job / onboarding, AutoGoal, repair / trigger: onAppUpgrade / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job → scheduled jobs | #315 reads SDK metadata and #324 defers onboarding on unknown. Other callers, direct fields, SDK-inaccurate fakes and incomplete scans remain. | A partial search or unknown SDK metadata preserves the incumbent and defers replacement; confirmed absence allows one submit. | Yes |
| A · `src/server/core/autoCreateNextGoal.ts:loadCompletedSourceGoal` (L248) R-W5-07 | cron: posts-updater-job → automatic goal retry job | Cancellation already emits its warn diagnostic. One-source permanence remains a concern. | Carry uncertain evidence to callers before creating, cancelling, sending or closing work permanently. | Yes |
| A · `src/server/core/autoCreateNextGoal.ts:createSuccessor` (L513) R-W5-09 | cron: posts-updater-job → automatic goal retry job | The successor's goal target comes from one numberOfSubscribers read; a stale or zero count produces a wrong target with no warning. | Carry uncertain evidence to callers before creating, cancelling, sending or closing work permanently. | Yes |
| B · `src/server/triggers/appChanged.ts:checkLifecycleOnboardingEligibility` (L157) R-W5-12 | trigger: onAppInstall / trigger: onAppUpgrade | At install or upgrade, any ineligible result marks onboarding complete/ineligible. The cron path defers when subredditType is 'unknown' (isAutomaticGoalEligibilityUncertain), but the lifecycle path has no such check. | Carry uncertain evidence to callers before creating, cancelling, sending or closing work permanently. | Yes |
| B · `src/server/triggers/appChanged.ts:initializeLifecycleOnboarding` (L195) R-W5-12 | trigger: onAppInstall / trigger: onAppUpgrade | At install or upgrade, any ineligible result marks onboarding complete/ineligible. The cron path defers when subredditType is 'unknown' (isAutomaticGoalEligibilityUncertain), but the lifecycle path has no such check. | Carry uncertain evidence to callers before creating, cancelling, sending or closing work permanently. | Yes |
| B · `src/server/core/onboardingWarning.ts:handleOnboardingWarningFailure` (L1117) R-W5-21 | cron: posts-updater-job → onboarding job | #294 already arms creation after an unknown send and restores eligible historical state on upgrade. Prove restart and no resend. | Guard existing replay-safe rearming for an unknown warning and prevent any second send. | Recheck then regression |
| A · `src/server/core/onboardingLifecycle.ts:restoreGoalAfterUnknownWarning` (L635) R-W5-21 | cron: posts-updater-job → onboarding job | #294 already arms creation after an unknown send and restores eligible historical state on upgrade. Prove restart and no resend. | Guard existing replay-safe rearming for an unknown warning and prevent any second send. | Recheck then regression |
| A · `src/server/core/onboardingSubscriberGoal.ts:buildInitialOnboardingGoal` (L306) R-W5-21 | cron: posts-updater-job → onboarding job | #294 already arms creation after an unknown send and restores eligible historical state on upgrade. Prove restart and no resend. | Guard existing replay-safe rearming for an unknown warning and prevent any second send. | Recheck then regression |
| A · `src/server/core/onboardingEligibility.ts:getOnboardingEligibility` (L24) R-W5-22 | cron: posts-updater-job → onboarding job | getOnboardingEligibility treats !(numberOfSubscribers >= 1000) as ineligible, and checkOnboardingCreationEligibility saves that as the terminal complete / ineligible. The eligibility tests use real counts above and below the threshold. None passes 0, undefined or NaN, so nothing pins down what a bad platform read does to onboarding. | A test in src/server/core/onboardingSubscriberGoal.test.ts: a due pending state, getCurrentSubreddit returning numberOfSubscribers 0 (then undefined), and an assertion on the stored onboarding state. Today it would show complete / ineligible. The fix for R-W5-01 would change it to pending with a later nextRunAt. | Baseline evidence check |
| A · `src/server/core/onboardingSubscriberGoal.ts:runOnboardingCreation` (L778) R-W5-22 | cron: posts-updater-job → onboarding job | getOnboardingEligibility treats !(numberOfSubscribers >= 1000) as ineligible, and checkOnboardingCreationEligibility saves that as the terminal complete / ineligible. The eligibility tests use real counts above and below the threshold. None passes 0, undefined or NaN, so nothing pins down what a bad platform read does to onboarding. | A test in src/server/core/onboardingSubscriberGoal.test.ts: a due pending state, getCurrentSubreddit returning numberOfSubscribers 0 (then undefined), and an assertion on the stored onboarding state. Today it would show complete / ineligible. The fix for R-W5-01 would change it to pending with a later nextRunAt. | Baseline evidence check |
| B · `src/server/crosspost/pending.ts:findExistingTargetCrosspost` (L90) R-W7-02 | cron: posts-updater-job | findExistingTargetCrosspost catches a getNewPosts failure, logs crosspost_phase_failed and returns undefined (:117-130). processPendingCrosspost then creates a crosspost. If an earlier run created one but died before the cooldown (:594) and mapping were written, a second crosspost is posted. | On a failed scan, defer with scheduleRetry(reason existing_target_detection_failed) instead of creating (confirmation rule). | Yes |
| B · `src/server/crosspost/pending.ts:processPendingCrosspost` (L167) R-W7-02 | cron: posts-updater-job | findExistingTargetCrosspost catches a getNewPosts failure, logs crosspost_phase_failed and returns undefined (:117-130). processPendingCrosspost then creates a crosspost. If an earlier run created one but died before the cooldown (:594) and mapping were written, a second crosspost is posted. | On a failed scan, defer with scheduleRetry(reason existing_target_detection_failed) instead of creating (confirmation rule). | Yes |
| B · `src/server/routes/internalSystem.ts:registerMilestoneNotificationJobRoute` (L244) R-W7-11 | runJob: milestone-notification-job / cron: posts-updater-job | The batch route returns 409 when getSubGoalData's completedTime or goal doesn't match the job (:286-296), and recovery's getCampaign ends the continuation as expired_or_ineligible on the same check (milestoneNotificationRecovery.ts:97). A stale or default read ends the campaign permanently. | Treat a mismatch as final only when the goal record is present and parses; defer and log otherwise. | Yes |
| B · `src/server/jobs/milestoneNotificationRecovery.ts:dispatchMilestoneNotificationRecovery` (L87) R-W7-11 | cron: posts-updater-job | The batch route returns 409 when getSubGoalData's completedTime or goal doesn't match the job (:286-296), and recovery's getCampaign ends the continuation as expired_or_ineligible on the same check (milestoneNotificationRecovery.ts:97). A stale or default read ends the campaign permanently. | Treat a mismatch as final only when the goal record is present and parses; defer and log otherwise. | Yes |
| A · `src/server/utils/subredditBlacklist.ts:fetchBlacklistNames` (L59) | creation prerequisite / onboarding recovery | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Carry uncertain evidence to callers before creating, cancelling, sending or closing work permanently. | Baseline evidence check |
| B · `src/server/core/onboardingUnknownWarning.ts:module` | creation prerequisite / onboarding recovery | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Carry uncertain evidence to callers before creating, cancelling, sending or closing work permanently. | Baseline evidence check |

#### Fixture and mock boundary

- **Harness / mock boundary** Real entry and incumbent state; stub Listings, Wiki, Moderation, subscriber counts and SDK Post#getPostData where needed.
- **Starting state and positive control** Seed old goal and pending operation. Assert the listed entry reached the target boundary and captured pre-fault durable state.

#### Proven fixture

#### Injected fault

S7 upstream unavailable at the authoritative lookup; also return incomplete, stale or empty data at that same boundary.

#### Regression and guard cases

Seed old goal and pending operation. Prove lookup ran. Unknown defers with reason; only verified absence permits one create. Preserve #324 and #294 guards and no warning resend.

For each suspected contract, run the caller probe on the baseline. Capture passes as **already holds**. Keep passing guards for ordinary success, legitimate skips and shipped compatibility behavior. Re-run the exact injection after the fix and on replay.

#### Stored state

Seed old goal and pending operation. Prove lookup ran. Unknown defers with reason; only verified absence permits one create. Preserve #324 and #294 guards and no warning resend.

Where the caller only renders or logs, assert that unrelated persisted or external state stays intact during failure and replay.

#### Fix scope (if the regression fails)

Metadata and inventory first, then eligibility and external recipients. Reuse readGoalPostData; convert SDK-shaped fakes before dropping legacy fake fields.

- **Part A files** `src/server/utils/subredditBlacklist.ts`, `src/server/utils/subredditBlacklist.test.ts`, `src/server/core/onboardingEligibility.ts`, `src/server/core/onboardingSubscriberGoal.ts`, `src/server/core/onboardingSubscriberGoal.test.ts`, `src/server/core/goalDiscovery.ts`, `src/server/core/goalPostData.ts`, `src/server/core/highlightReconciliation.ts`, `src/server/core/highlightReconciliation.test.ts`, `src/server/data/liveSubscriberGoalHighlights.ts`, `src/server/data/liveSubscriberGoalHighlights.test.ts`, `src/server/core/appRepair.ts`, `src/server/core/appRepair.test.ts`, `src/server/core/autoCreateNextGoal.ts`, `src/server/core/autoCreateNextGoal.test.ts`, `src/server/core/onboardingLifecycle.ts`, `src/server/core/onboardingLifecycle.test.ts`. Estimate 17 listed files plus focused caller tests and audit evidence, with up to 1,300 changed lines in this part.
- **Part B files** `src/server/core/onboardingWarning.ts`, `src/server/testing/faultHarness.ts`, `src/server/triggers/appChanged.ts`, `src/server/triggers/appChanged.test.ts`, `src/server/crosspost/pending.ts`, `src/server/routes/internalSystem.ts`, `src/server/jobs/milestoneNotificationRecovery.ts`, `src/server/core/onboardingUnknownWarning.ts`. Estimate 8 listed files plus focused caller tests and audit evidence, with up to 1,300 changed lines in this part.
- **Parallel eligibility** Serial after the preceding sweep and ordered parts.

#### Open decisions

What proves freshness/completeness for counts and scans? What is the fallback for a failed blacklist? Confirm #294's ambiguous-warning policy across old and current state.

#### Review evidence (paste in the PR)

- [ ] Baseline positive control and failure output, then post-fix regression, guard and replay output.
- [ ] Stored state, external side effects and diagnostic assertions anchored at the named entries.
- [ ] Any already-holds disposition and precise harness limitations.
- [ ] `npm run verify`, applicable audit validation and PR CI.

#### Audit scope

- `C1-init-cta-view` `5.05`.
- `C1-init-goal-view` `5.05`.
- `C1-init-tiny-view` `5.05`.
- `C2-after-subscribe-target` `5.05`.
- `C4-create-classic` `4.04`, `5.05`, `9.03`, `10.04`.
- `C5-autogoal-successor` `4.03`, `4.04`, `5.05`, `6.08`, `10.01`, `10.02`, `10.04`, `10.09`.
- `C5-onboarding-goal` `5.05`, `9.04`.
- `C6-app-repair` `4.03`, `6.08`, `10.01`, `10.02`.
- `C6-highlight-reconciliation` `4.03`, `6.08`, `9.04`.
- `C7-crosspost-dispatch` `10.01`.

Apply the test, output and problem changes independently. Supply shared-cell evidence to the final owner. For a removed branch, document why the cell became inapplicable. Supporting helper tests require caller evidence before claiming coverage.

### 04. Post identity, deletion and retirement (XL)

Classify post-specific failures at their own API boundary and require independent deletion confirmation before retirement.

Builds on uncertain-outcome contract. Gate classifier widening and retire changes together to avoid false removal.

#### Source

- **Issue / record** [R-S3-03](records/R-S3-03.md), [R-S9-01](records/R-S9-01.md), [R-S9-11](records/R-S9-11.md), [R-S9-19](records/R-S9-19.md), [R-S9-20](records/R-S9-20.md), [R-W5-19](records/R-W5-19.md), [R-W5-20](records/R-W5-20.md), [R-W6-01](records/R-W6-01.md)
- **Issue disposition** Supplies evidence for closure by the owners below. Partly closes #208, #238, #242, #245, #246, #248.
- **Crosswalk row** [Deleted posts](crosswalk-pilot.md#3-r-w6-01-a-deleted-post-is-retried-every-minute-forever).
- **Baseline commit** `8f982d8` for verification of sites. Refresh before running the implementation probe.
- **Audit cells** 130 distinct. **Tests** 92 mandatory upgrades (16 no test, 76 partial), 38 covered cells to verify. **Output** 0 ○ and 5 ◐. **Problems** 7 confirmed and 40 suspected.

#### Entry point

<!-- prettier-ignore -->
| File:function at HEAD | Entry point | Today | Expected | Probe first? |
| --- | --- | --- | --- | --- |
| A · `devvit.json:triggers` R-S3-03 | cron: posts-updater-job → scheduled jobs / cron: posts-updater-job / menu: Delete This Goal → form / posts-updater / discovery | Deleted goal posts are detected only when the updater or deletion verification happens to read them, and that read can miss the deletion (R-W6-01). The PostDelete trigger, which reports postId, deletedAt, source and reason, isn't registered. | Classify post-specific failures at their own API boundary and require independent deletion confirmation before retirement. | Yes |
| A · `src/server/triggers/scheduler.ts:loadQueuedPost` (L460) R-S3-03 | cron: posts-updater-job | Deleted goal posts are detected only when the updater or deletion verification happens to read them, and that read can miss the deletion (R-W6-01). The PostDelete trigger, which reports postId, deletedAt, source and reason, isn't registered. | Classify post-specific failures at their own API boundary and require independent deletion confirmation before retirement. | Yes |
| A · `src/server/core/sourcePostDeletion.ts:processOneDueIntent` (L226) R-S3-03 | cron: posts-updater-job → scheduled jobs / cron: posts-updater-job / menu: Delete This Goal → form / posts-updater / discovery | Deleted goal posts are detected only when the updater or deletion verification happens to read them, and that read can miss the deletion (R-W6-01). The PostDelete trigger, which reports postId, deletedAt, source and reason, isn't registered. | Classify post-specific failures at their own API boundary and require independent deletion confirmation before retirement. | Yes |
| A · `src/server/core/sourcePostDeletion.ts:reschedule` (L171) R-S9-01 | cron: posts-updater-job → scheduled jobs / menu: Delete This Goal → form | reschedule and dispatch retries already emit diagnostics. Verify terminal and cron-accounting cases. | An info line per reschedule with the reason and attempt count (or the cron run summary), and a warn line when the intent becomes terminal_failed that names the post and the last reason. | Baseline evidence check |
| A · `src/server/core/sourcePostDeletion.ts:logRescheduleOutcome` (L198) R-S9-01 | cron: posts-updater-job → scheduled jobs / menu: Delete This Goal → form | reschedule and dispatch retries already emit diagnostics. Verify terminal and cron-accounting cases. | An info line per reschedule with the reason and attempt count (or the cron run summary), and a warn line when the intent becomes terminal_failed that names the post and the last reason. | Baseline evidence check |
| A · `src/server/core/sourcePostDeletion.ts:processOneDueIntent` (L226) R-S9-01 | cron: posts-updater-job → scheduled jobs / menu: Delete This Goal → form | reschedule and dispatch retries already emit diagnostics. Verify terminal and cron-accounting cases. | An info line per reschedule with the reason and attempt count (or the cron run summary), and a warn line when the intent becomes terminal_failed that names the post and the last reason. | Baseline evidence check |
| A · `src/server/core/postRetirement.ts:classifyPostLookupError` (L31) R-S9-11 | cron: posts-updater-job → scheduled jobs | Core code treats only HTTP 404/410, NOT_FOUND/GONE codes and two exact messages as 'missing', so Devvit's gRPC 13 'post not found' is retried forever (R-W6-01). Crosspost code treats any message containing 'not found', 'does not exist', 'deleted' or 'no longer exists' as permanent, so an unrelated transient error with one of those words ends a crosspost action for good. | Classify post-specific failures at their own API boundary and require independent deletion confirmation before retirement. | Yes |
| A · `src/server/crosspost/pending.ts:isMissingSourcePostError` (L44) R-S9-11 | cron: posts-updater-job / mod action / deletion cleanup / cron: posts-updater-job → scheduled jobs / cron: posts-updater-job → automatic goal retry job / posts-updater / discovery / onboarding, AutoGoal, repair / form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm / cron in the hub installation | Core code treats only HTTP 404/410, NOT_FOUND/GONE codes and two exact messages as 'missing', so Devvit's gRPC 13 'post not found' is retried forever (R-W6-01). Crosspost code treats any message containing 'not found', 'does not exist', 'deleted' or 'no longer exists' as permanent, so an unrelated transient error with one of those words ends a crosspost action for good. | Classify post-specific failures at their own API boundary and require independent deletion confirmation before retirement. | Yes |
| A · `src/server/crosspost/moderation.ts:mirrorPostAction` (L17) R-S9-11 | mod action / deletion cleanup | Core code treats only HTTP 404/410, NOT_FOUND/GONE codes and two exact messages as 'missing', so Devvit's gRPC 13 'post not found' is retried forever (R-W6-01). Crosspost code treats any message containing 'not found', 'does not exist', 'deleted' or 'no longer exists' as permanent, so an unrelated transient error with one of those words ends a crosspost action for good. | Classify post-specific failures at their own API boundary and require independent deletion confirmation before retirement. | Yes |
| A · `src/server/crosspost/ingestion.ts:replayDeletionMarkers` (L170) R-S9-11 | cron: posts-updater-job / mod action / deletion cleanup / cron: posts-updater-job → scheduled jobs / cron: posts-updater-job → automatic goal retry job / posts-updater / discovery / onboarding, AutoGoal, repair / form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm / cron in the hub installation | Core code treats only HTTP 404/410, NOT_FOUND/GONE codes and two exact messages as 'missing', so Devvit's gRPC 13 'post not found' is retried forever (R-W6-01). Crosspost code treats any message containing 'not found', 'does not exist', 'deleted' or 'no longer exists' as permanent, so an unrelated transient error with one of those words ends a crosspost action for good. | Classify post-specific failures at their own API boundary and require independent deletion confirmation before retirement. | Yes |
| A · `src/server/triggers/scheduler.ts:updateQueuedPost` (L533) R-S9-19 | cron: posts-updater-job / cron: posts-updater-job → automatic goal retry job / onboarding, AutoGoal, repair / form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm | The queued check still retires inside a broad per-post catch. The confirmation choices in the old record include repeated misses, which cannot supply independent evidence. | Require a verified post-specific result plus the approved independent signal before retiring. Faults from another resource and contradictory evidence defer. | Yes |
| A · `src/server/triggers/scheduler.ts:loadQueuedPost` (L460) R-S9-19 | cron: posts-updater-job | The queued check still retires inside a broad per-post catch. The confirmation choices in the old record include repeated misses, which cannot supply independent evidence. | Require a verified post-specific result plus the approved independent signal before retiring. Faults from another resource and contradictory evidence defer. | Yes |
| A · `src/server/core/autoCreateNextGoal.ts:checkSourcePostAvailability` (L356) R-S9-19 | cron: posts-updater-job / cron: posts-updater-job → automatic goal retry job / onboarding, AutoGoal, repair / form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm | The queued check still retires inside a broad per-post catch. The confirmation choices in the old record include repeated misses, which cannot supply independent evidence. | Require a verified post-specific result plus the approved independent signal before retiring. Faults from another resource and contradictory evidence defer. | Yes |
| A · `src/server/core/goalDiscovery.ts:inspectKnownGoalPosts` (L355) R-S9-19 | cron: posts-updater-job / cron: posts-updater-job → automatic goal retry job / onboarding, AutoGoal, repair / form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm | The queued check still retires inside a broad per-post catch. The confirmation choices in the old record include repeated misses, which cannot supply independent evidence. | Require a verified post-specific result plus the approved independent signal before retiring. Faults from another resource and contradictory evidence defer. | Yes |
| A · `src/server/core/goalDiscovery.ts:inspectHighlightedGoalPosts` (L392) R-S9-19 | cron: posts-updater-job / cron: posts-updater-job → automatic goal retry job / onboarding, AutoGoal, repair / form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm | The queued check still retires inside a broad per-post catch. The confirmation choices in the old record include repeated misses, which cannot supply independent evidence. | Require a verified post-specific result plus the approved independent signal before retiring. Faults from another resource and contradictory evidence defer. | Yes |
| A · `src/server/core/createSubscriberGoal.ts:recoverSubmittedPost` (L635) R-S9-19 | cron: posts-updater-job / cron: posts-updater-job → automatic goal retry job / onboarding, AutoGoal, repair / form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm | The queued check still retires inside a broad per-post catch. The confirmation choices in the old record include repeated misses, which cannot supply independent evidence. | Require a verified post-specific result plus the approved independent signal before retiring. Faults from another resource and contradictory evidence defer. | Yes |
| A · `src/server/core/createSubscriberGoal.ts:recoverCompletedCreation` (L96) R-S9-19 | cron: posts-updater-job / cron: posts-updater-job → automatic goal retry job / onboarding, AutoGoal, repair / form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm | The queued check still retires inside a broad per-post catch. The confirmation choices in the old record include repeated misses, which cannot supply independent evidence. | Require a verified post-specific result plus the approved independent signal before retiring. Faults from another resource and contradictory evidence defer. | Yes |
| B · `src/server/routes/internalUi.deleteGoal.ts:deleteGoalUnderLease` (L307) R-S9-19 | cron: posts-updater-job / cron: posts-updater-job → automatic goal retry job / onboarding, AutoGoal, repair / form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm | The queued check still retires inside a broad per-post catch. The confirmation choices in the old record include repeated misses, which cannot supply independent evidence. | Require a verified post-specific result plus the approved independent signal before retiring. Faults from another resource and contradictory evidence defer. | Yes |
| A · `src/server/core/postRetirement.ts:classifyPostLookupError` (L31) R-S9-20 | cron: posts-updater-job → scheduled jobs | classifyPostLookupError has no test with the production gRPC 13 'post not found' message (S1 in audit/error-shapes.md). The three crosspost 'missing' regexes have no test with a Redis error such as 'transaction not found' (S3). isArchivedPostMutationError is tested only with invented messages. | Test S1, S3, S4 and S10 through caller boundaries; retain S8 agreement guard for archived posts. | Baseline evidence check |
| A · `src/server/crosspost/pending.ts:isMissingSourcePostError` (L44) R-S9-20 | cron: posts-updater-job / posts-updater / discovery / cron: posts-updater-job → scheduled jobs / mod action / deletion cleanup / cron in the hub installation | classifyPostLookupError has no test with the production gRPC 13 'post not found' message (S1 in audit/error-shapes.md). The three crosspost 'missing' regexes have no test with a Redis error such as 'transaction not found' (S3). isArchivedPostMutationError is tested only with invented messages. | Test S1, S3, S4 and S10 through caller boundaries; retain S8 agreement guard for archived posts. | Baseline evidence check |
| A · `src/server/crosspost/moderation.ts:mirrorPostAction` (L17) R-S9-20 | mod action / deletion cleanup | classifyPostLookupError has no test with the production gRPC 13 'post not found' message (S1 in audit/error-shapes.md). The three crosspost 'missing' regexes have no test with a Redis error such as 'transaction not found' (S3). isArchivedPostMutationError is tested only with invented messages. | Test S1, S3, S4 and S10 through caller boundaries; retain S8 agreement guard for archived posts. | Baseline evidence check |
| A · `src/server/crosspost/ingestion.ts:replayDeletionMarkers` (L170) R-S9-20 | cron: posts-updater-job / posts-updater / discovery / cron: posts-updater-job → scheduled jobs / mod action / deletion cleanup / cron in the hub installation | classifyPostLookupError has no test with the production gRPC 13 'post not found' message (S1 in audit/error-shapes.md). The three crosspost 'missing' regexes have no test with a Redis error such as 'transaction not found' (S3). isArchivedPostMutationError is tested only with invented messages. | Test S1, S3, S4 and S10 through caller boundaries; retain S8 agreement guard for archived posts. | Baseline evidence check |
| B · `src/server/utils/communityHighlights.ts:isArchivedPostMutationError` (L135) R-S9-20 | cron: posts-updater-job / posts-updater / discovery / cron: posts-updater-job → scheduled jobs / mod action / deletion cleanup / cron in the hub installation | classifyPostLookupError has no test with the production gRPC 13 'post not found' message (S1 in audit/error-shapes.md). The three crosspost 'missing' regexes have no test with a Redis error such as 'transaction not found' (S3). isArchivedPostMutationError is tested only with invented messages. | Test S1, S3, S4 and S10 through caller boundaries; retain S8 agreement guard for archived posts. | Baseline evidence check |
| A · `src/server/core/postRetirement.ts:retireSubscriberGoalPost` (L81) R-W5-19 | posts-updater / discovery | retireSubscriberGoalPost writes the tombstone, then runs 14 cleanup phases, logs each failure and throws 'Post retirement incomplete'. Only callers that still find the post queued (the minute updater) will run it again. If the update-queue phase succeeded and another phase failed, the leftover keys (registry entry, successor maps, goal fields, highlight pointer) have no cleanup path, and a successful retirement prints only console.info at the caller. | Classify post-specific failures at their own API boundary and require independent deletion confirmation before retirement. | Yes |
| A · `src/server/core/postRetirement.ts:attempt` (L90) R-W5-19 | posts-updater / discovery | retireSubscriberGoalPost writes the tombstone, then runs 14 cleanup phases, logs each failure and throws 'Post retirement incomplete'. Only callers that still find the post queued (the minute updater) will run it again. If the update-queue phase succeeded and another phase failed, the leftover keys (registry entry, successor maps, goal fields, highlight pointer) have no cleanup path, and a successful retirement prints only console.info at the caller. | Classify post-specific failures at their own API boundary and require independent deletion confirmation before retirement. | Yes |
| A · `src/server/core/postRetirement.ts:retireSubscriberGoalPost` (L81) R-W5-20 | posts-updater / discovery | retireSubscriberGoalPost logs only phase failures. A successful retirement, which permanently ends a goal, is reported by callers with console.info (scheduler.ts:478, :556; autoCreateNextGoal.ts:379, :393) or not at all. | One info subscriber_goal_retired {postId, reason, wasCanonical} inside retireSubscriberGoalPost, so every caller gets it. | Baseline evidence check |
| A · `src/server/triggers/scheduler.ts:loadQueuedPost` (L460) R-W5-20 | posts-updater / discovery | retireSubscriberGoalPost logs only phase failures. A successful retirement, which permanently ends a goal, is reported by callers with console.info (scheduler.ts:478, :556; autoCreateNextGoal.ts:379, :393) or not at all. | One info subscriber_goal_retired {postId, reason, wasCanonical} inside retireSubscriberGoalPost, so every caller gets it. | Baseline evidence check |
| A · `src/server/triggers/scheduler.ts:updateQueuedPost` (L533) R-W5-20 | posts-updater / discovery | retireSubscriberGoalPost logs only phase failures. A successful retirement, which permanently ends a goal, is reported by callers with console.info (scheduler.ts:478, :556; autoCreateNextGoal.ts:379, :393) or not at all. | One info subscriber_goal_retired {postId, reason, wasCanonical} inside retireSubscriberGoalPost, so every caller gets it. | Baseline evidence check |
| A · `src/server/triggers/scheduler.ts:loadQueuedPost` (L460) R-W6-01 | cron: posts-updater-job | #323 backs off queued edits (2, 5, 15, 60 minutes, then daily), with a counted exhaustion event. S1/S10 classification and independent retirement confirmation remain. | Preserve existing backoff, distinguish S1/S10 evidence from infrastructure failures, and finish retirement only after independent confirmation. | Recheck then regression |
| A · `src/server/triggers/scheduler.ts:updateQueuedPost` (L533) R-W6-01 | cron: posts-updater-job / cron: posts-updater-job → scheduled jobs / posts-updater / discovery | #323 backs off queued edits (2, 5, 15, 60 minutes, then daily), with a counted exhaustion event. S1/S10 classification and independent retirement confirmation remain. | Preserve existing backoff, distinguish S1/S10 evidence from infrastructure failures, and finish retirement only after independent confirmation. | Recheck then regression |
| B · `src/server/utils/postStatus.ts:getPostAvailability` (L18) R-W6-01 | cron: posts-updater-job | #323 backs off queued edits (2, 5, 15, 60 minutes, then daily), with a counted exhaustion event. S1/S10 classification and independent retirement confirmation remain. | Preserve existing backoff, distinguish S1/S10 evidence from infrastructure failures, and finish retirement only after independent confirmation. | Recheck then regression |
| A · `src/server/core/postRetirement.ts:classifyPostLookupError` (L31) R-W6-01 | cron: posts-updater-job → scheduled jobs | #323 backs off queued edits (2, 5, 15, 60 minutes, then daily), with a counted exhaustion event. S1/S10 classification and independent retirement confirmation remain. | Preserve existing backoff, distinguish S1/S10 evidence from infrastructure failures, and finish retirement only after independent confirmation. | Recheck then regression |
| A · `src/server/core/sourcePostDeletion.ts:processOneDueIntent` (L226) R-W6-01 | cron: posts-updater-job / cron: posts-updater-job → scheduled jobs / posts-updater / discovery | #323 backs off queued edits (2, 5, 15, 60 minutes, then daily), with a counted exhaustion event. S1/S10 classification and independent retirement confirmation remain. | Preserve existing backoff, distinguish S1/S10 evidence from infrastructure failures, and finish retirement only after independent confirmation. | Recheck then regression |
| B · `src/server/triggers/postUpdateFailures.ts:recordPostEditFailure` (L31) R-W6-01 | cron: posts-updater-job / cron: posts-updater-job → scheduled jobs / posts-updater / discovery | #323 backs off queued edits (2, 5, 15, 60 minutes, then daily), with a counted exhaustion event. S1/S10 classification and independent retirement confirmation remain. | Preserve existing backoff, distinguish S1/S10 evidence from infrastructure failures, and finish retirement only after independent confirmation. | Recheck then regression |
| B · `src/server/core/scheduledPostDisplacement.ts:repinGoal` (L63) | post lookup at app entry | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Classify post-specific failures at their own API boundary and require independent deletion confirmation before retirement. | Baseline evidence check |
| B · `src/server/routes/public/subscribe.ts:isJoinGoalUnavailable` (L226) | post lookup at app entry | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Classify post-specific failures at their own API boundary and require independent deletion confirmation before retirement. | Baseline evidence check |
| B · `src/server/routes/public/afterSubscribeTarget.ts:resolveDynamicPostDestination` (L139) | post lookup at app entry | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Classify post-specific failures at their own API boundary and require independent deletion confirmation before retirement. | Baseline evidence check |
| B · `src/server/data/postKindMigration.ts:migratePendingPostKinds` (L207) | post lookup at app entry | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Classify post-specific failures at their own API boundary and require independent deletion confirmation before retirement. | Baseline evidence check |
| B · `src/server/core/completedGoalReconciliation.ts:reconcileCompletedGoal` (L32) | C5-retirement · posts-updater / discovery | redis txn in this path. Trace result and any stored effects at the fault boundary. | Goal removed from active tracking; history kept | If cell evidence is missing |
| B · `src/server/routes/internalUi.deleteGoal.ts:registerDeleteGoalRoutes` (L41) | C6-delete-goal · menu: Delete This Goal → form | trigger entry in this path. Trace result and any stored effects at the fault boundary. | Post deleted on Reddit; registration and crosspost cleaned up | If cell evidence is missing |
| A · `src/server/core/sourcePostDeletion.ts:prepareSourcePostDeletionIntent` (L39) | C6-delete-goal · menu: Delete This Goal → form | redis write in this path. Trace result and any stored effects at the fault boundary. | Post deleted on Reddit; registration and crosspost cleaned up | If cell evidence is missing |
| A · `src/server/core/sourcePostDeletion.ts:createSourcePostDeletionJob` (L313) | C6-deletion-verification · cron: posts-updater-job → scheduled jobs | scheduled action in this path. Trace result and any stored effects at the fault boundary. | Deletion confirmed by more than one source, or a capped, logged retry | If cell evidence is missing |

#### Fixture and mock boundary

- **Harness / mock boundary** Real queues, Redis and retirement; stub SDK Post lookup and edit separately with fake time. Harness cannot deliver Reddit events or recreate production contradiction.
- **Starting state and positive control** Seed active-looking post, queue, goal registry, mirror and intent. Assert the listed entry reached the target boundary and captured pre-fault durable state.

#### Proven fixture

#### Injected fault

S10 Error('5 NOT_FOUND: post t3_… has been deleted') with numeric code 5 from EditCustomPost; matrix S1, S3, S4, S6–S8 and S11 at proper boundaries.

#### Regression and guard cases

Seed active-looking post, queue, goal registry, mirror and intent. See edit attempted. Single miss and reversible moderation preserve state. Approved independent confirmation permits cleanup; partial retire replays after queue removal.

For each suspected contract, run the caller probe on the baseline. Capture passes as **already holds**. Keep passing guards for ordinary success, legitimate skips and shipped compatibility behavior. Re-run the exact injection after the fix and on replay.

#### Stored state

Seed active-looking post, queue, goal registry, mirror and intent. See edit attempted. Single miss and reversible moderation preserve state. Approved independent confirmation permits cleanup; partial retire replays after queue removal.

Where the caller only renders or logs, assert that unrelated persisted or external state stays intact during failure and replay.

#### Fix scope (if the regression fails)

Classifier plus terminal callers, then durable retirement and deletion replay. Reuse #323 backoff and cover terminal caller and confirmation paths.

- **Part A files** `devvit.json`, `src/server/triggers/scheduler.ts`, `src/server/triggers/scheduler.test.ts`, `src/server/core/sourcePostDeletion.ts`, `src/server/core/sourcePostDeletion.test.ts`, `src/server/routes/internalUi.deleteGoal.test.ts`, `src/server/core/postRetirement.test.ts`, `src/server/core/postRetirement.ts`, `src/server/crosspost/pending.ts`, `src/server/crosspost/moderation.ts`, `src/server/crosspost/ingestion.ts`, `src/server/core/autoCreateNextGoal.ts`, `src/server/core/autoCreateNextGoal.test.ts`, `src/server/core/goalDiscovery.ts`, `src/server/core/createSubscriberGoal.ts`, `src/server/core/createSubscriberGoal.test.ts`. Estimate 16 listed files plus focused caller tests and audit evidence, with up to 1,300 changed lines in this part.
- **Part B files** `src/server/routes/internalUi.deleteGoal.ts`, `src/server/utils/communityHighlights.ts`, `src/server/utils/communityHighlights.test.ts`, `src/server/utils/postStatus.ts`, `src/server/utils/postStatus.test.ts`, `src/server/triggers/postUpdateFailures.ts`, `src/server/core/scheduledPostDisplacement.ts`, `src/server/core/scheduledPostDisplacement.test.ts`, `src/server/routes/public/subscribe.ts`, `src/server/routes/public/afterSubscribeTarget.ts`, `src/server/data/postKindMigration.ts`, `src/server/data/postKindMigration.test.ts`, `src/server/core/completedGoalReconciliation.ts`, `src/server/core/completedGoalReconciliation.test.ts`, `src/server/core/postRetirement.test.ts`. Estimate 15 listed files plus focused caller tests and audit evidence, with up to 1,300 changed lines in this part.
- **Parallel eligibility** Serial after the preceding sweep and ordered parts.

#### Open decisions

R-W6-01 needs an independent second signal. Decide whether supported onPostDelete evidence or an independently observed deletion field suffices. Another miss from the same source is insufficient. Decide how contradictory evidence exhausts safely.

#### Review evidence (paste in the PR)

- [ ] Baseline positive control and failure output, then post-fix regression, guard and replay output.
- [ ] Stored state, external side effects and diagnostic assertions anchored at the named entries.
- [ ] Any already-holds disposition and precise harness limitations.
- [ ] `npm run verify`, applicable audit validation and PR CI.

#### Audit scope

- `C4-create-classic` `1.03`, `4.09`, `9.02`, `10.10`.
- `C4-create-cta` `1.03`, `4.09`, `9.02`, `10.10`.
- `C4-create-tiny` `1.03`, `9.02`, `10.10`.
- `C5-autogoal-successor` `4.09`, `9.02`.
- `C5-queued-post-update` `1.05`, `3.05`, `4.09`, `6.06`, `6.08`, `9.02`, `9.05`, `13.08`.
- `C5-retirement` `1.03`, `1.04`, `1.05`, `1.06`, `1.08`, `3.05`, `3.07`, `4.02`, `4.09`, `4.10`, `5.01`, `5.02`, `5.03`, `5.04`, `5.06`, `5.07`, `5.09`, `5.10`, `6.05`, `6.06`, `6.07`, `6.08`, `7.02`, `7.03`, `7.04`, `7.05`, `7.06`, `7.08`, `7.09`, `8.01`, `8.02`, `8.04`, `8.05`, `8.06`, `8.07`, `8.08`, `9.02`, `9.05`, `9.06`, `9.07`, `9.08`, `10.02`, `10.10`, `12.03`, `12.04`, `13.01`, `13.02`, `13.03`, `13.05`, `13.06`, `13.07`, `13.08`.
- `C6-delete-goal` `3.05`, `5.03`, `5.04`, `5.08`, `5.10`, `6.06`, `6.08`, `7.08`, `9.05`, `13.06`, `13.08`.
- `C6-deletion-verification` `1.03`, `1.05`, `3.05`, `3.07`, `4.09`, `4.10`, `5.03`, `5.04`, `5.10`, `6.06`, `6.08`, `7.06`, `7.09`, `8.02`, `8.04`, `8.05`, `8.06`, `8.07`, `8.08`, `9.02`, `9.05`, `10.10`, `12.03`, `13.02`, `13.05`, `13.08`, `13.09`.
- `C6-highlight-reconciliation` `1.03`, `4.09`, `6.06`, `9.02`, `9.05`, `10.10`.
- `C7-crosspost-dispatch` `1.03`, `4.09`, `9.02`, `10.10`.
- `C7-crosspost-ingestion` `1.03`, `4.09`, `6.06`, `9.02`, `9.05`, `10.10`.
- `C7-moderation-mirror` `4.09`, `9.02`, `10.10`.

Apply the test, output and problem changes independently. Supply shared-cell evidence to the final owner. For a removed branch, document why the cell became inapplicable. Supporting helper tests require caller evidence before claiming coverage.

### 05. Execution budgets, leases and retries (XL)

Bound each request and scheduled phase, including contention, killed claims and per-item retries.

After semantics and before logging outcomes and later fixes depend on stable worker results.

#### Source

- **Issue / record** [R-S7-01](records/R-S7-01.md), [R-S7-02](records/R-S7-02.md), [R-S7-06](records/R-S7-06.md), [R-S7-07](records/R-S7-07.md), [R-S9-07](records/R-S9-07.md), [R-S9-17](records/R-S9-17.md), [R-S9-18](records/R-S9-18.md), [R-W4-01](records/R-W4-01.md), [R-W4-02](records/R-W4-02.md), [R-W5-03](records/R-W5-03.md), [R-W5-13](records/R-W5-13.md), [R-W5-16](records/R-W5-16.md)
- **Issue disposition** Closes #207, #209 under the conditions in the issue table. Partly closes #206, #239, #240, #244.
- **Crosswalk row** [Pilot results](crosswalk-pilot.md#pilot-results).
- **Baseline commit** `8f982d8` for verification of sites. Refresh before running the implementation probe.
- **Audit cells** 178 distinct. **Tests** 123 mandatory upgrades (21 no test, 102 partial), 55 covered cells to verify. **Output** 15 ○ and 21 ◐. **Problems** 33 confirmed and 49 suspected.

#### Entry point

<!-- prettier-ignore -->
| File:function at HEAD | Entry point | Today | Expected | Probe first? |
| --- | --- | --- | --- | --- |
| A · `src/server/core/communityGoalMutation.ts:withCommunityGoalMutationLease` (L49) R-S7-01 | any goal mutation | When a moderator submits the create-goal form while posts-updater work holds the community-wide lock, creation fails immediately with an 'already in progress' message. Deletion waits up to 4 s, then fails the same way. | Bound each request and scheduled phase, including contention, killed claims and per-item retries. | Yes |
| A · `src/server/core/createSubscriberGoal.ts:createSubscriberGoal` (L328) R-S7-01 | form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm | When a moderator submits the create-goal form while posts-updater work holds the community-wide lock, creation fails immediately with an 'already in progress' message. Deletion waits up to 4 s, then fails the same way. | Bound each request and scheduled phase, including contention, killed claims and per-item retries. | Yes |
| A · `src/server/routes/internalUi.deleteGoal.ts:deleteGoalWithLease` (L259) R-S7-01 | any goal mutation / form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm | When a moderator submits the create-goal form while posts-updater work holds the community-wide lock, creation fails immediately with an 'already in progress' message. Deletion waits up to 4 s, then fails the same way. | Bound each request and scheduled phase, including contention, killed claims and per-item retries. | Yes |
| A · `src/server/triggers/scheduler.ts:prepareCompletedUpdateCleanup` (L82) R-S7-01 | any goal mutation / form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm | When a moderator submits the create-goal form while posts-updater work holds the community-wide lock, creation fails immediately with an 'already in progress' message. Deletion waits up to 4 s, then fails the same way. | Bound each request and scheduled phase, including contention, killed claims and per-item retries. | Yes |
| A · `src/server/core/appAccountRecovery.ts:processAppAccountRecovery` (L550) R-S7-02 | runJob: app-account-recovery-job | The runner prints some results and lease/onboarding paths already log some skips. Verify remaining paths and distinguish a busy notification lock from a duplicate. | An info line with reason lock_busy for each skip (in cron paths, through the #255 run summary); report a busy notification lock as 'busy', not 'skipped_duplicate'. | Baseline evidence check |
| A · `src/server/data/ctaActivity.ts:getRecentCommunityPostIds` (L70) R-S7-02 | runJob: app-account-recovery-job / cron: posts-updater-job / subscribe, refresh or posts-updater / onboarding, AutoGoal, repair / cron: posts-updater-job → scheduled jobs / any goal mutation | The runner prints some results and lease/onboarding paths already log some skips. Verify remaining paths and distinguish a busy notification lock from a duplicate. | An info line with reason lock_busy for each skip (in cron paths, through the #255 run summary); report a busy notification lock as 'busy', not 'skipped_duplicate'. | Baseline evidence check |
| A · `src/server/data/postKindMigration.ts:processPostKindMigrationBatch` (L84) R-S7-02 | cron: posts-updater-job | The runner prints some results and lease/onboarding paths already log some skips. Verify remaining paths and distinguish a busy notification lock from a duplicate. | An info line with reason lock_busy for each skip (in cron paths, through the #255 run summary); report a busy notification lock as 'busy', not 'skipped_duplicate'. | Baseline evidence check |
| A · `src/server/data/legacyAfterSubscribeActionMigration.ts:processLegacyAfterSubscribeActionMigrationBatch` (L110) R-S7-02 | cron: posts-updater-job | The runner prints some results and lease/onboarding paths already log some skips. Verify remaining paths and distinguish a busy notification lock from a duplicate. | An info line with reason lock_busy for each skip (in cron paths, through the #255 run summary); report a busy notification lock as 'busy', not 'skipped_duplicate'. | Baseline evidence check |
| A · `src/server/data/subGoalData.ts:checkCompletionStatusUnderLease` (L867) R-S7-02 | runJob: app-account-recovery-job / cron: posts-updater-job / subscribe, refresh or posts-updater / onboarding, AutoGoal, repair / cron: posts-updater-job → scheduled jobs / any goal mutation | The runner prints some results and lease/onboarding paths already log some skips. Verify remaining paths and distinguish a busy notification lock from a duplicate. | An info line with reason lock_busy for each skip (in cron paths, through the #255 run summary); report a busy notification lock as 'busy', not 'skipped_duplicate'. | Baseline evidence check |
| A · `src/server/utils/highlightFailureNotifications.ts:notifyHighlightFailureIncident` (L291) R-S7-02 | runJob: app-account-recovery-job / cron: posts-updater-job / subscribe, refresh or posts-updater / onboarding, AutoGoal, repair / cron: posts-updater-job → scheduled jobs / any goal mutation | The runner prints some results and lease/onboarding paths already log some skips. Verify remaining paths and distinguish a busy notification lock from a duplicate. | An info line with reason lock_busy for each skip (in cron paths, through the #255 run summary); report a busy notification lock as 'busy', not 'skipped_duplicate'. | Baseline evidence check |
| B · `src/server/jobs/runner.ts:runDueJob` (L144) R-S7-06 | scheduled job dispatch / runJob: app-account-recovery-job / cron: posts-updater-job / mod action / deletion cleanup / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job → scheduled jobs / click: Join button / click: Tiny join button | A background job killed mid-run (30 s limit or a hung call) restarts from the same attempt count, so it never backs off or reports failing repeatedly. Legacy after-subscribe migration, subscriber-tracking repair and hub action mirroring retry an always-failing record forever. AutoGoal can be exhausted by one hiccup after a 48 h wait. | Bound each request and scheduled phase, including contention, killed claims and per-item retries. | Recheck then regression |
| A · `src/server/core/appAccountRecovery.ts:processAppAccountRecovery` (L550) R-S7-06 | runJob: app-account-recovery-job | A background job killed mid-run (30 s limit or a hung call) restarts from the same attempt count, so it never backs off or reports failing repeatedly. Legacy after-subscribe migration, subscriber-tracking repair and hub action mirroring retry an always-failing record forever. AutoGoal can be exhausted by one hiccup after a 48 h wait. | Bound each request and scheduled phase, including contention, killed claims and per-item retries. | Recheck then regression |
| A · `src/server/data/legacyAfterSubscribeActionMigration.ts:processLegacyAfterSubscribeActionMigrationBatch` (L110) R-S7-06 | cron: posts-updater-job | A background job killed mid-run (30 s limit or a hung call) restarts from the same attempt count, so it never backs off or reports failing repeatedly. Legacy after-subscribe migration, subscriber-tracking repair and hub action mirroring retry an always-failing record forever. AutoGoal can be exhausted by one hiccup after a 48 h wait. | Bound each request and scheduled phase, including contention, killed claims and per-item retries. | Recheck then regression |
| B · `src/server/data/subscriberTracking.ts:rescheduleSubscriberTracking` (L646) R-S7-06 | scheduled job dispatch / runJob: app-account-recovery-job / cron: posts-updater-job / mod action / deletion cleanup / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job → scheduled jobs / click: Join button / click: Tiny join button | A background job killed mid-run (30 s limit or a hung call) restarts from the same attempt count, so it never backs off or reports failing repeatedly. Legacy after-subscribe migration, subscriber-tracking repair and hub action mirroring retry an always-failing record forever. AutoGoal can be exhausted by one hiccup after a 48 h wait. | Bound each request and scheduled phase, including contention, killed claims and per-item retries. | Recheck then regression |
| B · `src/server/crosspost/moderation.ts:mirrorPostAction` (L17) R-S7-06 | mod action / deletion cleanup | A background job killed mid-run (30 s limit or a hung call) restarts from the same attempt count, so it never backs off or reports failing repeatedly. Legacy after-subscribe migration, subscriber-tracking repair and hub action mirroring retry an always-failing record forever. AutoGoal can be exhausted by one hiccup after a 48 h wait. | Bound each request and scheduled phase, including contention, killed claims and per-item retries. | Recheck then regression |
| A · `src/server/triggers/scheduler.ts:onPostsUpdaterJob` (L691) R-S7-07 | cron: posts-updater-job (*/1 * * * *) | Several phases receive a deadline. Queued updates and maintenance still lack an enclosing deadline argument. | Reserve cleanup time, enforce a deadline inside loops and preserve a resumable durable cursor. | Recheck then regression |
| A · `src/server/triggers/scheduler.ts:updateQueuedPosts` (L429) R-S7-07 | cron: posts-updater-job | Several phases receive a deadline. Queued updates and maintenance still lack an enclosing deadline argument. | Reserve cleanup time, enforce a deadline inside loops and preserve a resumable durable cursor. | Recheck then regression |
| A · `src/server/triggers/scheduler.ts:runMaintenanceMigrations` (L366) R-S7-07 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job / form: createSubscriberGoalForm / onboarding, AutoGoal, repair / any goal mutation | Several phases receive a deadline. Queued updates and maintenance still lack an enclosing deadline argument. | Reserve cleanup time, enforce a deadline inside loops and preserve a resumable durable cursor. | Recheck then regression |
| B · `src/server/core/subscriberGoalCreationSteps.ts:approveAndHighlightGoal` (L499) R-S7-07 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job / form: createSubscriberGoalForm / onboarding, AutoGoal, repair / any goal mutation | Several phases receive a deadline. Queued updates and maintenance still lack an enclosing deadline argument. | Reserve cleanup time, enforce a deadline inside loops and preserve a resumable durable cursor. | Recheck then regression |
| B · `src/server/routes/internalUi.eraseData.ts:registerEraseDataFormRoute` (L102) R-S7-07 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job / form: createSubscriberGoalForm / onboarding, AutoGoal, repair / any goal mutation | Several phases receive a deadline. Queued updates and maintenance still lack an enclosing deadline argument. | Reserve cleanup time, enforce a deadline inside loops and preserve a resumable durable cursor. | Recheck then regression |
| B · `src/server/jobs/submissionReconciliation.ts:findSubmissionMarkerMatch` (L226) R-S7-07 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job / form: createSubscriberGoalForm / onboarding, AutoGoal, repair / any goal mutation | Several phases receive a deadline. Queued updates and maintenance still lack an enclosing deadline argument. | Reserve cleanup time, enforce a deadline inside loops and preserve a resumable durable cursor. | Recheck then regression |
| B · `src/server/jobs/runner.ts:dispatchDueJobs` (L58) R-S9-07 | scheduled job dispatch | dispatchDueJobs reads up to 25 due members from the shared due-jobs index. A member whose job id isn't in the current run's worker list is skipped with `continue` and no log, and stays in the index. | Verify the ID is obsolete before removing it; worker lists differ across legitimate dispatches. Prevent a stale earliest member from starving eligible work. | Yes |
| B · `src/server/jobs/runner.ts:module` (L21) R-S9-07 | scheduled job dispatch / cron: posts-updater-job → scheduled jobs | dispatchDueJobs reads up to 25 due members from the shared due-jobs index. A member whose job id isn't in the current run's worker list is skipped with `continue` and no log, and stays in the index. | Verify the ID is obsolete before removing it; worker lists differ across legitimate dispatches. Prevent a stale earliest member from starving eligible work. | Yes |
| B · `src/server/core/onboardingLifecycle.ts:reconcileOnboardingForLifecycle` (L78) R-S9-17 | trigger: onAppUpgrade / trigger: onAppInstall | The trigger now emits the reconciliation reason. Durable recovery remains to be probed. | Bound each request and scheduled phase, including contention, killed claims and per-item retries. | Yes |
| B · `src/server/triggers/appChanged.ts:setUpLifecycleOnboarding` (L115) R-S9-17 | trigger: onAppUpgrade / trigger: onAppInstall | The trigger now emits the reconciliation reason. Durable recovery remains to be probed. | Bound each request and scheduled phase, including contention, killed claims and per-item retries. | Yes |
| B · `src/server/core/onboardingWarning.ts:processDueOnboardingReminder` (L418) R-S9-18 | cron: posts-updater-job → onboarding job | Warning has skip diagnostics and lease timing exists. Check both lock scopes and downstream accounting. | An info skip line with reason lock_busy (the #237 lease logs will also name the holder). | Baseline evidence check |
| B · `src/server/routes/internalUi.createGoal.ts:submitCreateGoalFollowUp` (L439) R-W4-01 | form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm / menu: Create a New Goal / Create an Action Button / form: *FollowUpForm | Lease timing already reports the waiter label. #301 removed the separate holder key and its reads/writes. | warn create_goal_busy {lock: community\|operation\|draft, phase}; store a holder tag (workflow, acquiredAt) with the community lease and log it with the rejection (#237 timing diagnostics). | Baseline evidence check |
| A · `src/server/core/createSubscriberGoal.ts:createSubscriberGoal` (L328) R-W4-01 | form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm | Lease timing already reports the waiter label. #301 removed the separate holder key and its reads/writes. | warn create_goal_busy {lock: community\|operation\|draft, phase}; store a holder tag (workflow, acquiredAt) with the community lease and log it with the rejection (#237 timing diagnostics). | Baseline evidence check |
| A · `src/server/core/createSubscriberGoal.ts:createSubscriberGoalUnderCommunityLease` (L373) R-W4-01 | form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm / menu: Create a New Goal / Create an Action Button / form: *FollowUpForm | Lease timing already reports the waiter label. #301 removed the separate holder key and its reads/writes. | warn create_goal_busy {lock: community\|operation\|draft, phase}; store a holder tag (workflow, acquiredAt) with the community lease and log it with the rejection (#237 timing diagnostics). | Baseline evidence check |
| B · `src/server/core/subscriberGoalCreationSteps.ts:updateOlderGoalPosts` (L444) R-W4-02 | form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm / creation retry / cron | createSubscriberGoalInternal runs, in one request and under the community lease: subreddit, blacklist, permission and flair checks, the submit, registration, a backfill loop that calls getPostById for every tracked and queued post (subscriberGoalCreationSteps.ts:444, unbounded), and highlight verification for up to 8 s. Submission reconciliation adds up to 100 sequential getPostData calls (submissionReconciliation.ts:241). A request killed at 30 s leaves the community lease held for up to 60 s, so the next attempt is refused. | Pass a request deadline; cap the backfill (or move it to the posts-updater queue) and stop reconciliation scans before the budget. | Yes |
| B · `src/server/core/subscriberGoalCreationSteps.ts:approveAndHighlightGoal` (L499) R-W4-02 | form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm / creation retry / cron | createSubscriberGoalInternal runs, in one request and under the community lease: subreddit, blacklist, permission and flair checks, the submit, registration, a backfill loop that calls getPostById for every tracked and queued post (subscriberGoalCreationSteps.ts:444, unbounded), and highlight verification for up to 8 s. Submission reconciliation adds up to 100 sequential getPostData calls (submissionReconciliation.ts:241). A request killed at 30 s leaves the community lease held for up to 60 s, so the next attempt is refused. | Pass a request deadline; cap the backfill (or move it to the posts-updater queue) and stop reconciliation scans before the budget. | Yes |
| B · `src/server/jobs/submissionReconciliation.ts:findSubmissionMarkerMatch` (L226) R-W4-02 | form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm / creation retry / cron | createSubscriberGoalInternal runs, in one request and under the community lease: subreddit, blacklist, permission and flair checks, the submit, registration, a backfill loop that calls getPostById for every tracked and queued post (subscriberGoalCreationSteps.ts:444, unbounded), and highlight verification for up to 8 s. Submission reconciliation adds up to 100 sequential getPostData calls (submissionReconciliation.ts:241). A request killed at 30 s leaves the community lease held for up to 60 s, so the next attempt is refused. | Pass a request deadline; cap the backfill (or move it to the posts-updater queue) and stop reconciliation scans before the budget. | Yes |
| C · `src/server/core/onboardingSubscriberGoal.ts:processDueOnboardingSubscriberGoal` (L598) R-W5-03 | cron: posts-updater-job → onboarding job | Onboarding has decision diagnostics and shared lease timing. Verify which contention branches emit a reason. | An info skip line with a reason and the lock holder's workflow (via the #237 lock timing). | Baseline evidence check |
| C · `src/server/routes/internalSystem.ts:registerAppInstallRoute` (L33) R-W5-13 | trigger: onAppInstall / trigger: onAppUpgrade | Any throw in the install setup (installer record, lifecycle recovery, repair marker, subreddit lookup, onboarding lock busy) returns 503 and logs internal_trigger_failed. The code and tests assume Reddit redelivers the trigger. The Devvit docs say only that the event 'can be delivered more than once'; they do not say a failed delivery is retried. | Bound each request and scheduled phase, including contention, killed claims and per-item retries. | Baseline and platform evidence |
| B · `src/server/triggers/appChanged.ts:recordLifecycleAndScheduleRepairs` (L80) R-W5-13 | trigger: onAppInstall / trigger: onAppUpgrade | Any throw in the install setup (installer record, lifecycle recovery, repair marker, subreddit lookup, onboarding lock busy) returns 503 and logs internal_trigger_failed. The code and tests assume Reddit redelivers the trigger. The Devvit docs say only that the event 'can be delivered more than once'; they do not say a failed delivery is retried. | Bound each request and scheduled phase, including contention, killed claims and per-item retries. | Baseline and platform evidence |
| B · `src/server/triggers/appChanged.ts:initializeLifecycleOnboarding` (L195) R-W5-13 | trigger: onAppInstall / trigger: onAppUpgrade | Any throw in the install setup (installer record, lifecycle recovery, repair marker, subreddit lookup, onboarding lock busy) returns 503 and logs internal_trigger_failed. The code and tests assume Reddit redelivers the trigger. The Devvit docs say only that the event 'can be delivered more than once'; they do not say a failed delivery is retried. | Bound each request and scheduled phase, including contention, killed claims and per-item retries. | Baseline and platform evidence |
| B · `src/server/core/onboardingLifecycle.ts:reconcileOnboardingForLifecycleUnderLease` (L130) R-W5-13 | trigger: onAppInstall / trigger: onAppUpgrade | Any throw in the install setup (installer record, lifecycle recovery, repair marker, subreddit lookup, onboarding lock busy) returns 503 and logs internal_trigger_failed. The code and tests assume Reddit redelivers the trigger. The Devvit docs say only that the event 'can be delivered more than once'; they do not say a failed delivery is retried. | Bound each request and scheduled phase, including contention, killed claims and per-item retries. | Baseline and platform evidence |
| A · `src/server/data/subGoalData.ts:checkCompletionStatus` (L832) R-W5-16 | subscribe, refresh or posts-updater | If the community-wide lease is held, checkCompletionStatus polls the goal 20 times with growing waits (25 ms to 500 ms, about 5.25 s total) inside the subscribe, refresh or updater request, then throws. Nothing is logged during the wait. A successful completion (completedTime set) prints no info line either. | Bound each request and scheduled phase, including contention, killed claims and per-item retries. | Yes |
| A · `src/server/data/subGoalData.ts:checkCompletionStatusUnderLease` (L867) R-W5-16 | subscribe, refresh or posts-updater | If the community-wide lease is held, checkCompletionStatus polls the goal 20 times with growing waits (25 ms to 500 ms, about 5.25 s total) inside the subscribe, refresh or updater request, then throws. Nothing is logged during the wait. A successful completion (completedTime set) prints no info line either. | Bound each request and scheduled phase, including contention, killed claims and per-item retries. | Yes |
| B · `src/server/routes/internalUi.eraseData.ts:registerEraseMyDataFormRoute` (L217) | worker or request with lock/budget contention | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Bound each request and scheduled phase, including contention, killed claims and per-item retries. | Baseline evidence check |
| B · `src/server/jobs/runner.ts:dispatchDueJobs` (L58) | worker or request with lock/budget contention | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Bound each request and scheduled phase, including contention, killed claims and per-item retries. | Baseline evidence check |
| C · `src/server/utils/redisOwnedLock.ts:releaseOwnedRedisLock` (L74) | worker or request with lock/budget contention | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Bound each request and scheduled phase, including contention, killed claims and per-item retries. | Baseline evidence check |
| C · `src/server/jobs/queue.ts:updateJobRecord` (L23) | C8-job-runner · scheduled job dispatch | redis txn in this path. Trace result and any stored effects at the fault boundary. | Each due job runs once, with capped retries | If cell evidence is missing |

#### Fixture and mock boundary

- **Harness / mock boundary** Real claims, queue, Redis and owner tokens; fake time and Listings/Moderation. True process termination and failed trigger redelivery need production evidence.
- **Starting state and positive control** Seed due score, activeRunId, attempt and another lock owner. Assert the listed entry reached the target boundary and captured pre-fault durable state.

#### Proven fixture

#### Injected fault

S7 on an external call after fake time crosses the deadline, with a held lease and crash-after-claim variants.

#### Regression and guard cases

Seed due score, activeRunId, attempt and another lock owner. First work ran; later work remains discoverable. Count killed attempts, cap failures, log contention and preserve separately dispatched known members.

For each suspected contract, run the caller probe on the baseline. Capture passes as **already holds**. Keep passing guards for ordinary success, legitimate skips and shipped compatibility behavior. Re-run the exact injection after the fix and on replay.

#### Stored state

Seed due score, activeRunId, attempt and another lock owner. First work ran; later work remains discoverable. Count killed attempts, cap failures, log contention and preserve separately dispatched known members.

Where the caller only renders or logs, assert that unrelated persisted or external state stays intact during failure and replay.

#### Fix scope (if the regression fails)

Runner and retries, then cron scan/cursor deadlines, then manual create/delete/erase and lifecycle deferral. Reuse deadlineFrom, getJobRetry and releaseOwnedRedisLock.

- **Part A files** `src/server/core/communityGoalMutation.ts`, `src/server/core/createSubscriberGoal.ts`, `src/server/core/createSubscriberGoal.test.ts`, `src/server/routes/internalUi.deleteGoal.ts`, `src/server/routes/internalUi.deleteGoal.test.ts`, `src/server/triggers/scheduler.ts`, `src/server/triggers/scheduler.test.ts`, `src/server/core/appAccountRecovery.ts`, `src/server/core/appAccountRecovery.test.ts`, `src/server/data/ctaActivity.ts`, `src/server/data/ctaActivity.test.ts`, `src/server/data/postKindMigration.ts`, `src/server/data/postKindMigration.test.ts`, `src/server/data/legacyAfterSubscribeActionMigration.ts`, `src/server/data/legacyAfterSubscribeActionMigration.test.ts`, `src/server/data/subGoalData.ts`, `src/server/utils/highlightFailureNotifications.ts`, `src/server/utils/highlightFailureNotifications.test.ts`. Estimate 18 listed files plus focused caller tests and audit evidence, with up to 1,300 changed lines in this part.
- **Part B files** `src/server/jobs/runner.ts`, `src/server/jobs/runner.test.ts`, `src/server/data/subscriberTracking.ts`, `src/server/data/subscriberTracking.test.ts`, `src/server/crosspost/moderation.ts`, `src/server/core/subscriberGoalCreationSteps.ts`, `src/server/routes/internalUi.eraseData.ts`, `src/server/routes/internalUi.eraseData.test.ts`, `src/server/jobs/submissionReconciliation.ts`, `src/server/core/onboardingLifecycle.ts`, `src/server/core/onboardingLifecycle.test.ts`, `src/server/triggers/appChanged.ts`, `src/server/triggers/appChanged.test.ts`, `src/server/core/onboardingWarning.ts`, `src/server/routes/internalUi.createGoal.ts`. Estimate 15 listed files plus focused caller tests and audit evidence, with up to 1,300 changed lines in this part.
- **Part C files** `src/server/core/onboardingSubscriberGoal.ts`, `src/server/core/onboardingSubscriberGoal.test.ts`, `src/server/routes/internalSystem.ts`, `src/server/utils/redisOwnedLock.ts`, `src/server/utils/redisOwnedLock.test.ts`, `src/server/jobs/queue.ts`, `src/server/jobs/queue.test.ts`, `src/server/jobs/runner.test.ts`. Estimate 8 listed files plus focused caller tests and audit evidence, with up to 1,300 changed lines in this part.
- **Parallel eligibility** Serial after the preceding sweep and ordered parts.

#### Open decisions

What durably recovers a skipped upgrade? Is non-2xx redelivery evidenced? Which stale queue IDs are known obsolete? Justify any cross-request lease or marker above two minutes.

#### Review evidence (paste in the PR)

- [ ] Baseline positive control and failure output, then post-fix regression, guard and replay output.
- [ ] Stored state, external side effects and diagnostic assertions anchored at the named entries.
- [ ] Any already-holds disposition and precise harness limitations.
- [ ] `npm run verify`, applicable audit validation and PR CI.

#### Audit scope

- `C2-join-goal` `1.03`, `7.06`, `7.08`, `8.08`, `10.08`, `13.06`.
- `C2-join-tiny` `1.03`, `7.06`, `7.08`, `8.08`, `10.08`, `13.06`.
- `C2-tracking-repair` `7.06`, `8.08`, `13.08`.
- `C3-daily-baseline` `4.02`, `7.04`.
- `C4-create-classic` `1.06`, `2.03`, `4.03`, `6.07`, `7.02`, `7.04`, `7.06`, `8.07`, `8.08`, `9.07`, `10.08`, `13.03`, `13.05`.
- `C4-create-cta` `1.06`, `2.03`, `4.03`, `7.02`, `7.04`, `8.07`, `10.08`, `13.03`, `13.05`.
- `C4-create-follow-up` `1.06`, `4.03`, `13.03`, `13.05`.
- `C4-create-menu-setup` `1.06`, `4.03`, `13.05`.
- `C4-create-tiny` `1.06`, `2.03`, `4.03`, `7.02`, `7.04`, `8.07`, `10.08`, `13.03`, `13.05`.
- `C4-submission-recovery` `10.01`, `10.08`.
- `C5-autogoal-successor` `1.03`, `6.05`, `7.06`, `7.08`, `8.08`, `9.06`, `10.08`, `13.08`.
- `C5-completion-detection` `1.06`, `4.02`, `7.04`, `13.01`.
- `C5-install` `1.05`, `3.02`, `6.01`, `7.04`, `10.08`, `13.01`, `13.09`.
- `C5-onboarding-goal` `4.02`, `13.09`.
- `C5-onboarding-warning` `7.04`.
- `C5-queued-post-update` `6.07`, `7.06`, `9.07`.
- `C5-upgrade` `1.05`, `3.02`, `6.01`, `7.04`, `10.08`, `13.01`, `13.09`.
- `C6-app-account-recovery` `1.03`, `1.06`, `7.04`, `7.06`, `7.08`, `8.08`, `9.07`, `9.08`, `10.08`, `13.08`.
- `C6-app-repair` `7.06`, `7.09`, `13.03`, `13.08`.
- `C6-deletion-verification` `1.06`.
- `C6-highlight-reconciliation` `1.06`, `4.02`, `6.07`, `7.04`, `7.06`, `8.08`, `9.07`, `10.01`, `10.02`, `13.01`, `13.03`, `13.06`.
- `C6-scheduled-post-displacement` `1.06`, `7.04`, `7.09`, `8.01`, `8.02`, `9.07`, `9.08`, `13.01`, `13.06`, `13.09`.
- `C7-moderation-mirror` `1.03`, `6.05`, `7.06`, `7.08`, `8.08`, `10.08`.
- `C8-after-subscribe-migration` `7.04`, `7.06`, `8.08`, `9.07`.
- `C8-community-mutation-lease` `4.03`, `5.01`, `5.02`, `5.03`, `5.04`, `5.09`, `5.10`, `6.07`, `7.02`, `7.04`, `7.05`, `7.06`, `8.07`, `8.08`, `9.07`, `9.08`, `12.04`, `13.06`, `13.09`.
- `C8-job-runner` `1.06`, `5.01`, `5.03`, `5.04`, `5.08`, `5.09`, `5.10`, `7.02`, `7.05`, `7.06`, `7.09`, `8.01`, `8.03`, `8.04`, `8.05`, `8.07`, `12.01`, `12.03`, `12.04`.
- `C8-post-kind-migration` `7.04`, `9.07`, `13.06`.
- `C8-posts-updater-run` `7.06`.

Apply the test, output and problem changes independently. Supply shared-cell evidence to the final owner. For a removed branch, document why the cell became inapplicable. Supporting helper tests require caller evidence before claiming coverage.

### 06. Diagnostics and scheduled outcomes (XL)

Report action results, skips, recurring failures and client-to-server diagnostics under one contract.

Follow worker outcome and budget changes to avoid instrumenting throw/return behavior twice.

#### Source

- **Issue / record** [R-S8-02](records/R-S8-02.md), [R-S8-03](records/R-S8-03.md), [R-S8-04](records/R-S8-04.md), [R-S9-08](records/R-S9-08.md), [R-W1-03](records/R-W1-03.md), [R-W2-01](records/R-W2-01.md), [R-W2-02](records/R-W2-02.md), [R-W5-18](records/R-W5-18.md), [R-W8-01](records/R-W8-01.md), [R-W8-02](records/R-W8-02.md), [R-W8-03](records/R-W8-03.md), [R-W8-04](records/R-W8-04.md)
- **Issue disposition** Supplies evidence for closure by the owners below. Partly closes #237, #238, #240, #244, #250.
- **Crosswalk row** [Pilot results](crosswalk-pilot.md#pilot-results).
- **Baseline commit** `8f982d8` for verification of sites. Refresh before running the implementation probe.
- **Audit cells** 451 distinct. **Tests** 188 mandatory upgrades (58 no test, 130 partial), 263 covered cells to verify. **Output** 57 ○ and 298 ◐. **Problems** 25 confirmed and 34 suspected.

#### Entry point

<!-- prettier-ignore -->
| File:function at HEAD | Entry point | Today | Expected | Probe first? |
| --- | --- | --- | --- | --- |
| A · `src/server/triggers/scheduler.ts:appAccountRecoveryAllowsPermissionWork` (L179) R-S8-02 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job | Cron supports fail callbacks and some captured errors are already aggregated. Check absorbed and void worker outcomes individually. | Propagate item/action failures and skips to the cron summary even when the worker catches them. An independent later action still runs. | Recheck then regression |
| A · `src/server/triggers/scheduler.ts:appAccountHealthAllowsPermissionWork` (L203) R-S8-02 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job | Cron supports fail callbacks and some captured errors are already aggregated. Check absorbed and void worker outcomes individually. | Propagate item/action failures and skips to the cron summary even when the worker catches them. An independent later action still runs. | Recheck then regression |
| A · `src/server/triggers/scheduler.ts:observeCommunityActivity` (L228) R-S8-02 | cron: posts-updater-job | Cron supports fail callbacks and some captured errors are already aggregated. Check absorbed and void worker outcomes individually. | Propagate item/action failures and skips to the cron summary even when the worker catches them. An independent later action still runs. | Recheck then regression |
| A · `src/server/triggers/scheduler.ts:runPermissionGatedJobs` (L269) R-S8-02 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job | Cron supports fail callbacks and some captured errors are already aggregated. Check absorbed and void worker outcomes individually. | Propagate item/action failures and skips to the cron summary even when the worker catches them. An independent later action still runs. | Recheck then regression |
| A · `src/server/triggers/scheduler.ts:runCrosspostDispatch` (L311) R-S8-02 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job | Cron supports fail callbacks and some captured errors are already aggregated. Check absorbed and void worker outcomes individually. | Propagate item/action failures and skips to the cron summary even when the worker catches them. An independent later action still runs. | Recheck then regression |
| A · `src/server/triggers/scheduler.ts:runMaintenanceMigrations` (L366) R-S8-02 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job | Cron supports fail callbacks and some captured errors are already aggregated. Check absorbed and void worker outcomes individually. | Propagate item/action failures and skips to the cron summary even when the worker catches them. An independent later action still runs. | Recheck then regression |
| A · `src/server/triggers/scheduler.ts:updateQueuedPosts` (L429) R-S8-02 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job | Cron supports fail callbacks and some captured errors are already aggregated. Check absorbed and void worker outcomes individually. | Propagate item/action failures and skips to the cron summary even when the worker catches them. An independent later action still runs. | Recheck then regression |
| A · `src/server/jobs/onboarding.ts:dispatchOnboardingJob` (L70) R-S8-02 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job | Cron supports fail callbacks and some captured errors are already aggregated. Check absorbed and void worker outcomes individually. | Propagate item/action failures and skips to the cron summary even when the worker catches them. An independent later action still runs. | Recheck then regression |
| A · `src/server/jobs/automaticGoalRetry.ts:runAutoGoalSuccessorQueue` (L46) R-S8-02 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job | Cron supports fail callbacks and some captured errors are already aggregated. Check absorbed and void worker outcomes individually. | Propagate item/action failures and skips to the cron summary even when the worker catches them. An independent later action still runs. | Recheck then regression |
| A · `src/server/jobs/milestoneNotificationRecovery.ts:dispatchMilestoneNotificationRecovery` (L87) R-S8-02 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job | Cron supports fail callbacks and some captured errors are already aggregated. Check absorbed and void worker outcomes individually. | Propagate item/action failures and skips to the cron summary even when the worker catches them. An independent later action still runs. | Recheck then regression |
| A · `src/server/core/goalHealth.ts:runGoalHealthCheck` (L96) R-S8-02 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job | Cron supports fail callbacks and some captured errors are already aggregated. Check absorbed and void worker outcomes individually. | Propagate item/action failures and skips to the cron summary even when the worker catches them. An independent later action still runs. | Recheck then regression |
| A · `src/server/triggers/scheduler.ts:updateQueuedPost` (L533) R-S8-03 | cron: posts-updater-job / cron: posts-updater-job → scheduled jobs / cron gates, creation preflight | Queued edit failures already carry a streak and call fail with the post ID; other item and non-edit failures need caller probes. | Per-item repeat tracking (for example the same failure hash keyed by action and item id, capped and expiring), so recurring item errors show a count and first-seen time and can feed a per-item cap (#206). | Baseline evidence check |
| A · `src/server/triggers/postUpdateFailures.ts:recordPostEditFailure` (L31) R-S8-03 | cron: posts-updater-job / cron: posts-updater-job → scheduled jobs / cron gates, creation preflight | Queued edit failures already carry a streak and call fail with the post ID; other item and non-edit failures need caller probes. | Per-item repeat tracking (for example the same failure hash keyed by action and item id, capped and expiring), so recurring item errors show a count and first-seen time and can feed a per-item cap (#206). | Baseline evidence check |
| A · `src/server/data/subscriberTracking.ts:rescheduleSubscriberTracking` (L646) R-S8-03 | cron: posts-updater-job / cron: posts-updater-job → scheduled jobs / cron gates, creation preflight | Queued edit failures already carry a streak and call fail with the post ID; other item and non-edit failures need caller probes. | Per-item repeat tracking (for example the same failure hash keyed by action and item id, capped and expiring), so recurring item errors show a count and first-seen time and can feed a per-item cap (#206). | Baseline evidence check |
| A · `src/server/data/legacyAfterSubscribeActionMigration.ts:processLegacyAfterSubscribeActionMigrationBatch` (L110) R-S8-03 | cron: posts-updater-job | Queued edit failures already carry a streak and call fail with the post ID; other item and non-edit failures need caller probes. | Per-item repeat tracking (for example the same failure hash keyed by action and item id, capped and expiring), so recurring item errors show a count and first-seen time and can feed a per-item cap (#206). | Baseline evidence check |
| A · `src/server/triggers/scheduler.ts:onPostsUpdaterJob` (L691) R-S8-04 | cron: posts-updater-job (*/1 * * * *) | posts-updater-job is a */1 cron. onPostsUpdaterJob prints 'postsUpdaterJob ran at' as its first statement (src/server/triggers/scheduler.ts:674), so a minute with no line is a run that never started or whose output never reached devvit logs. In r/SubGoal (the hub, which also ingests 400 wiki revisions per run) 91 of 784 minutes on 2026-12-05 had no run line. In r/ReuseOrRecycle over the same day 5 of 1,441 minutes were missing. No minute had two runs. | Corroborate suspected missing ticks independently and implement the approved heartbeat policy. | Yes |
| A · `src/server/jobs/scheduled.ts:dispatchScheduledJobs` (L8) R-S9-08 | cron: posts-updater-job → scheduled jobs | The runner prints due-worker result/duration; dispatchScheduledJobs still discards the map and not_due can hide contention. | Feed the per-job results into the cron run summary (for example permission_gated_jobs=acted(app_repair:complete,source_deletion:retry)), and log busy worker locks with a reason. | Baseline evidence check |
| A · `src/server/jobs/runner.ts:runDueJob` (L144) R-S9-08 | scheduled job dispatch / cron: posts-updater-job → scheduled jobs / cron: posts-updater-job → onboarding job | The runner prints due-worker result/duration; dispatchScheduledJobs still discards the map and not_due can hide contention. | Feed the per-job results into the cron run summary (for example permission_gated_jobs=acted(app_repair:complete,source_deletion:retry)), and log busy worker locks with a reason. | Baseline evidence check |
| A · `src/server/jobs/onboarding.ts:dispatchOnboardingJob` (L70) R-S9-08 | cron: posts-updater-job → onboarding job | The runner prints due-worker result/duration; dispatchScheduledJobs still discards the map and not_due can hide contention. | Feed the per-job results into the cron run summary (for example permission_gated_jobs=acted(app_repair:complete,source_deletion:retry)), and log busy worker locks with a reason. | Baseline evidence check |
| B · `src/client/app/index.tsx:module` (L7) R-W1-03 | client startup (app.html) / client startup (subscribe-only.html) / client startup (app.html, CTA post kind) / client timer / visibility change / click: Join button / click: Tiny join button / client after a lost subscribe response / server realtime publish after a join / click: post-join action / click: CTA button / click: notification switch / client: Statistics page | Both client entry points render the app under StrictMode with no error boundary (src/client/app/index.tsx:7, src/client/subscribe-only/index.tsx:7), and no window error or unhandledrejection handler exists in src/client. If a component throws while rendering (for example on an unexpected state shape that passed validation), React unmounts the tree: the viewer sees an empty post and the only trace is the browser console. | Wrap both roots in an error boundary that renders a short localized fallback and reports client_render_failed {workflow, component, errorName} through the planned client diagnostic route (R-W2-01). | Baseline evidence check |
| B · `src/client/subscribe-only/index.tsx:module` (L7) R-W1-03 | client startup (app.html) / client startup (subscribe-only.html) / client startup (app.html, CTA post kind) / client timer / visibility change / click: Join button / click: Tiny join button / client after a lost subscribe response / server realtime publish after a join / click: post-join action / click: CTA button / click: notification switch / client: Statistics page | Both client entry points render the app under StrictMode with no error boundary (src/client/app/index.tsx:7, src/client/subscribe-only/index.tsx:7), and no window error or unhandledrejection handler exists in src/client. If a component throws while rendering (for example on an unexpected state shape that passed validation), React unmounts the tree: the viewer sees an empty post and the only trace is the browser console. | Wrap both roots in an error boundary that renders a short localized fallback and reports client_render_failed {workflow, component, errorName} through the planned client diagnostic route (R-W2-01). | Baseline evidence check |
| B · `src/client/hooks/subGoal/subscriptionRequests.ts:requestSubscribeJson` (L43) R-W2-01 | click: Join button | Browser code calls logDiagnostic, which writes to the browser console. Subscribe timeouts and reconciliation results (subscriptionRequests.ts:136, :274, :318), realtime connection errors (useSubGoalRealtime.ts:83, :94), after-join target and CTA-click failures (AfterSubscribeButton.tsx:54, :88, :160, :198), and malformed responses never reach the server. There is no client error route (src/shared/routes.ts). | POST /api/client-diagnostic accepting {event, level, workflow, phase, errorName} (sanitized, rate-limited), called for warn and error client diagnostics. | Baseline evidence check |
| B · `src/client/hooks/subGoal/useSubGoalRealtime.ts:useSubGoalRealtime` (L14) R-W2-01 | server realtime publish after a join | Browser code calls logDiagnostic, which writes to the browser console. Subscribe timeouts and reconciliation results (subscriptionRequests.ts:136, :274, :318), realtime connection errors (useSubGoalRealtime.ts:83, :94), after-join target and CTA-click failures (AfterSubscribeButton.tsx:54, :88, :160, :198), and malformed responses never reach the server. There is no client error route (src/shared/routes.ts). | POST /api/client-diagnostic accepting {event, level, workflow, phase, errorName} (sanitized, rate-limited), called for warn and error client diagnostics. | Baseline evidence check |
| B · `src/client/app/components/AfterSubscribeButton.tsx:recordCtaActivation` (L45) R-W2-01 | click: Join button / click: Tiny join button / client after a lost subscribe response / server realtime publish after a join / click: post-join action / click: CTA button / click: notification switch / client startup (app.html) / client startup (subscribe-only.html) / client startup (app.html, CTA post kind) / client timer / visibility change / client page load / click / client: Statistics page / client interactions | Browser code calls logDiagnostic, which writes to the browser console. Subscribe timeouts and reconciliation results (subscriptionRequests.ts:136, :274, :318), realtime connection errors (useSubGoalRealtime.ts:83, :94), after-join target and CTA-click failures (AfterSubscribeButton.tsx:54, :88, :160, :198), and malformed responses never reach the server. There is no client error route (src/shared/routes.ts). | POST /api/client-diagnostic accepting {event, level, workflow, phase, errorName} (sanitized, rate-limited), called for warn and error client diagnostics. | Baseline evidence check |
| B · `src/shared/routes.ts:module` (L1) R-W2-01 | click: Join button / click: Tiny join button / client after a lost subscribe response / server realtime publish after a join / click: post-join action / click: CTA button / click: notification switch / client startup (app.html) / client startup (subscribe-only.html) / client startup (app.html, CTA post kind) / client timer / visibility change / client page load / click / client: Statistics page / client interactions | Browser code calls logDiagnostic, which writes to the browser console. Subscribe timeouts and reconciliation results (subscriptionRequests.ts:136, :274, :318), realtime connection errors (useSubGoalRealtime.ts:83, :94), after-join target and CTA-click failures (AfterSubscribeButton.tsx:54, :88, :160, :198), and malformed responses never reach the server. There is no client error route (src/shared/routes.ts). | POST /api/client-diagnostic accepting {event, level, workflow, phase, errorName} (sanitized, rate-limited), called for warn and error client diagnostics. | Baseline evidence check |
| B · `src/server/routes/public/subscribe.ts:registerSubscribeRoutes` (L46) R-W2-02 | click: Join button / click: Tiny join button | subscribe (:54, :64, :73, :77, :86, :114), after-subscribe-target (:42, :46, :63, :68, :76, :81), cta-click (:14, :24) and notification-settings (:58, :65) return 400/401/403 with no diagnostic. Subscribe gets a [timing] line with the status only; the other routes get nothing. | info api_request_rejected {route, status, reason} for each 4xx. | Baseline evidence check |
| B · `src/server/routes/public/afterSubscribeTarget.ts:registerAfterSubscribeTargetRoutes` (L30) R-W2-02 | click: post-join action | subscribe (:54, :64, :73, :77, :86, :114), after-subscribe-target (:42, :46, :63, :68, :76, :81), cta-click (:14, :24) and notification-settings (:58, :65) return 400/401/403 with no diagnostic. Subscribe gets a [timing] line with the status only; the other routes get nothing. | info api_request_rejected {route, status, reason} for each 4xx. | Baseline evidence check |
| B · `src/server/routes/public/ctaClick.ts:registerCtaClickRoutes` (L10) R-W2-02 | click: CTA button | subscribe (:54, :64, :73, :77, :86, :114), after-subscribe-target (:42, :46, :63, :68, :76, :81), cta-click (:14, :24) and notification-settings (:58, :65) return 400/401/403 with no diagnostic. Subscribe gets a [timing] line with the status only; the other routes get nothing. | info api_request_rejected {route, status, reason} for each 4xx. | Baseline evidence check |
| B · `src/server/routes/public/notificationSettings.ts:registerNotificationSettingsRoutes` (L12) R-W2-02 | click: notification switch | subscribe (:54, :64, :73, :77, :86, :114), after-subscribe-target (:42, :46, :63, :68, :76, :81), cta-click (:14, :24) and notification-settings (:58, :65) return 400/401/403 with no diagnostic. Subscribe gets a [timing] line with the status only; the other routes get nothing. | info api_request_rejected {route, status, reason} for each 4xx. | Baseline evidence check |
| A · `src/server/triggers/scheduler.ts:updateQueuedPosts` (L429) R-W5-18 | cron: posts-updater-job | Every queued post is processed every minute. A post in its removed-recheck window, or a CTA/Tiny post without a usable goal, returns with no line, every minute. The run prints 'Updating N posts' before the loop, but nothing after it says how many were updated, skipped, retired or failed. Retirement is console.info only. | One info line after the loop: updater_posts_summary {queued, updated, completed, skippedRecheck, skippedNonGoal, retired, failed}. Warn when a post has been skipped as non-goal for more than a day. | Baseline evidence check |
| A · `src/server/triggers/scheduler.ts:loadQueuedPost` (L460) R-W5-18 | cron: posts-updater-job | Every queued post is processed every minute. A post in its removed-recheck window, or a CTA/Tiny post without a usable goal, returns with no line, every minute. The run prints 'Updating N posts' before the loop, but nothing after it says how many were updated, skipped, retired or failed. Retirement is console.info only. | One info line after the loop: updater_posts_summary {queued, updated, completed, skippedRecheck, skippedNonGoal, retired, failed}. Warn when a post has been skipped as non-goal for more than a day. | Baseline evidence check |
| A · `src/server/triggers/scheduler.ts:recordQueuedPostOperationalState` (L637) R-W5-18 | cron: posts-updater-job | Every queued post is processed every minute. A post in its removed-recheck window, or a CTA/Tiny post without a usable goal, returns with no line, every minute. The run prints 'Updating N posts' before the loop, but nothing after it says how many were updated, skipped, retired or failed. Retirement is console.info only. | One info line after the loop: updater_posts_summary {queued, updated, completed, skippedRecheck, skippedNonGoal, retired, failed}. Warn when a post has been skipped as non-goal for more than a day. | Baseline evidence check |
| A · `src/server/triggers/scheduler.ts:onPostsUpdaterJob` (L691) R-W8-01 | cron: posts-updater-job (*/1 * * * *) | The start and finish summary exist. Missing delivery or a killed run cannot log its own completion. | Record the last completed run time (one small Redis value per run, or reuse the cron summary) and have goal health warn when it's older than a few minutes. | Baseline evidence check |
| C · `src/server/utils/cronRun.ts:startCronRun` (L97) R-W8-01 | cron: posts-updater-job (*/1 * * * *) | The start and finish summary exist. Missing delivery or a killed run cannot log its own completion. | Record the last completed run time (one small Redis value per run, or reuse the cron summary) and have goal health warn when it's older than a few minutes. | Baseline evidence check |
| C · `devvit.json:scheduler.tasks` R-W8-01 | cron: posts-updater-job (*/1 * * * *) | The start and finish summary exist. Missing delivery or a killed run cannot log its own completion. | Record the last completed run time (one small Redis value per run, or reuse the cron summary) and have goal health warn when it's older than a few minutes. | Baseline evidence check |
| A · `src/server/triggers/scheduler.ts:runPermissionGates` (L779) R-W8-02 | cron: posts-updater-job (*/1 * * * *) | Recovery/health gates and permission skips already use cron outcomes; remaining disabled/no-due and absorbed failure branches need tests. | The #255 run summary covers this (skipped(gate_closed), skipped(permission_work_paused)); add the milestone flag as a skip reason too. | Baseline evidence check |
| A · `src/server/jobs/milestoneNotificationRecovery.ts:dispatchMilestoneNotificationRecovery` (L87) R-W8-02 | cron: posts-updater-job (*/1 * * * *) | Recovery/health gates and permission skips already use cron outcomes; remaining disabled/no-due and absorbed failure branches need tests. | The #255 run summary covers this (skipped(gate_closed), skipped(permission_work_paused)); add the milestone flag as a skip reason too. | Baseline evidence check |
| A · `src/server/triggers/scheduler.ts:appAccountHealthAllowsPermissionWork` (L203) R-W8-03 | cron: posts-updater-job (*/1 * * * *) | appAccountHealthAllowsPermissionWork returns health?.healthy ?? true. resolveAppAccountHealthGate returns undefined when no health retry is due, but also when its worker lock is busy or the run hits its budget. | Report action results, skips, recurring failures and client-to-server diagnostics under one contract. | Yes |
| C · `src/server/jobs/appAccountHealth.ts:resolveAppAccountHealthGate` (L46) R-W8-03 | cron: posts-updater-job (*/1 * * * *) | appAccountHealthAllowsPermissionWork returns health?.healthy ?? true. resolveAppAccountHealthGate returns undefined when no health retry is due, but also when its worker lock is busy or the run hits its budget. | Report action results, skips, recurring failures and client-to-server diagnostics under one contract. | Yes |
| A · `src/server/triggers/scheduler.ts:onPostsUpdaterJob` (L691) R-W8-04 | cron: posts-updater-job (*/1 * * * *) | Summary coexists with the run-start marker, updater progress and crosspost summaries. Actual hosted log retention still needs evidence. | Maintainer decision (raised on #255): fold the per-run lines into the cron summary, or keep them and accept a shorter log window. | Baseline evidence check |
| A · `src/server/triggers/scheduler.ts:runCrosspostDispatch` (L311) R-W8-04 | cron: posts-updater-job (*/1 * * * *) | Summary coexists with the run-start marker, updater progress and crosspost summaries. Actual hosted log retention still needs evidence. | Maintainer decision (raised on #255): fold the per-run lines into the cron summary, or keep them and accept a shorter log window. | Baseline evidence check |
| C · `src/server/utils/cronRun.ts:startCronRun` (L97) R-W8-04 | cron: posts-updater-job (*/1 * * * *) | Summary coexists with the run-start marker, updater progress and crosspost summaries. Actual hosted log retention still needs evidence. | Maintainer decision (raised on #255): fold the per-run lines into the cron summary, or keep them and accept a shorter log window. | Baseline evidence check |
| C · `src/server/utils/cronRun.ts:commitFailureHistory` (L287) | scheduler route or diagnostic boundary | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Report action results, skips, recurring failures and client-to-server diagnostics under one contract. | Baseline evidence check |
| C · `src/shared/diagnostics.ts:logDiagnostic` (L103) | scheduler route or diagnostic boundary | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Report action results, skips, recurring failures and client-to-server diagnostics under one contract. | Baseline evidence check |
| C · `src/server/routes/internalSystem.ts:registerAppAccountRecoveryJobRoute` (L180) | scheduler route or diagnostic boundary | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Report action results, skips, recurring failures and client-to-server diagnostics under one contract. | Baseline evidence check |
| C · `src/server/routes/internalSystem.ts:registerMilestoneNotificationJobRoute` (L244) | scheduler route or diagnostic boundary | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Report action results, skips, recurring failures and client-to-server diagnostics under one contract. | Baseline evidence check |
| C · `src/server/routes/internalSystem.ts:registerInternalSystemRoutes` (L23) | C8-posts-updater-run · cron: posts-updater-job (*/1 * * * *) | scheduler entry in this path. Trace result and any stored effects at the fault boundary. | Every action runs or logs why not; one summary line per run | If cell evidence is missing |
| C · `src/server/utils/requestErrorBoundary.ts:unhandledRequestErrorHandler` (L13) | C8-request-error-boundary · any route that throws | internal in this path. Trace result and any stored effects at the fault boundary. | Logged with operationId; user sees a localized error | If cell evidence is missing |

#### Fixture and mock boundary

- **Harness / mock boundary** Real cronRun, router and workers; stub Reddit, scheduler and client transport. Production retention and absent ticks need independent evidence.
- **Starting state and positive control** Seed prior failure history and unrelated active incident. Assert the listed entry reached the target boundary and captured pre-fault durable state.

#### Proven fixture

#### Injected fault

S7 twice on one action/item with an independent action in between; S9 for client gateway/reporting transport.

#### Regression and guard cases

Seed prior failure history and unrelated active incident. Assert acted/skipped/failed, first-seen/count, recovery clears only matching history, one summary and later actions still run. Redact client data and avoid reporter recursion.

For each suspected contract, run the caller probe on the baseline. Capture passes as **already holds**. Keep passing guards for ordinary success, legitimate skips and shipped compatibility behavior. Re-run the exact injection after the fix and on replay.

#### Stored state

Seed prior failure history and unrelated active incident. Assert acted/skipped/failed, first-seen/count, recovery clears only matching history, one summary and later actions still run. Redact client data and avoid reporter recursion.

Where the caller only renders or logs, assert that unrelated persisted or external state stays intact during failure and replay.

#### Fix scope (if the regression fails)

Cron adapter and heartbeat, then request and client telemetry. Reuse logDiagnostic and existing allow-silent audit; preserve event names.

- **Part A files** `src/server/triggers/scheduler.ts`, `src/server/triggers/scheduler.test.ts`, `src/server/jobs/onboarding.ts`, `src/server/jobs/automaticGoalRetry.ts`, `src/server/jobs/milestoneNotificationRecovery.ts`, `src/server/core/goalHealth.ts`, `src/server/core/goalHealth.test.ts`, `src/server/triggers/postUpdateFailures.ts`, `src/server/data/subscriberTracking.ts`, `src/server/data/subscriberTracking.test.ts`, `src/server/data/legacyAfterSubscribeActionMigration.ts`, `src/server/data/legacyAfterSubscribeActionMigration.test.ts`, `src/server/jobs/scheduled.ts`, `src/server/jobs/runner.ts`, `src/server/jobs/runner.test.ts`. Estimate 15 listed files plus focused caller tests and audit evidence, with up to 1,300 changed lines in this part.
- **Part B files** `src/client/app/index.tsx`, `src/client/subscribe-only/index.tsx`, `src/client/hooks/subGoal/subscriptionRequests.ts`, `src/client/hooks/subGoal/useSubGoalRealtime.ts`, `src/client/app/components/AfterSubscribeButton.tsx`, `src/client/app/components/AfterSubscribeButton.test.tsx`, `src/shared/routes.ts`, `src/server/routes/public/subscribe.ts`, `src/server/routes/public/afterSubscribeTarget.ts`, `src/server/routes/public/ctaClick.ts`, `src/server/routes/public/notificationSettings.ts`. Estimate 11 listed files plus focused caller tests and audit evidence, with up to 1,300 changed lines in this part.
- **Part C files** `src/server/utils/cronRun.ts`, `src/server/utils/cronRun.test.ts`, `devvit.json`, `src/server/jobs/appAccountHealth.ts`, `src/shared/diagnostics.ts`, `src/shared/diagnostics.test.ts`, `src/server/routes/internalSystem.ts`, `src/server/triggers/scheduler.test.ts`, `src/server/utils/requestErrorBoundary.ts`, `src/server/utils/requestErrorBoundary.test.ts`. Estimate 10 listed files plus focused caller tests and audit evidence, with up to 1,300 changed lines in this part.
- **Conditional new files** `src/server/routes/public/clientDiagnostic.ts`, `src/client/utils/reportClientDiagnostic.ts`, `src/client/components/PostErrorBoundary.tsx` and required scope mapping if those modules are added.
- **Parallel eligibility** Serial after the preceding sweep and ordered parts.

#### Open decisions

Decide log volume/retention, missing-tick response and independent detector, third production installation, allowed fields/rate limits for client reporting, and handling of unknown health evidence.

#### Review evidence (paste in the PR)

- [ ] Baseline positive control and failure output, then post-fix regression, guard and replay output.
- [ ] Stored state, external side effects and diagnostic assertions anchored at the named entries.
- [ ] Any already-holds disposition and precise harness limitations.
- [ ] `npm run verify`, applicable audit validation and PR CI.

#### Audit scope

- `C1-init-cta-view` `1.01`, `1.02`, `1.06`, `1.08`, `4.01`, `4.02`, `4.03`, `6.05`, `6.06`, `6.08`, `9.01`, `9.03`, `9.04`, `9.05`, `9.06`, `10.04`, `11.01`, `11.02`, `11.04`, `11.05`, `11.06`, `11.07`, `11.09`, `13.01`, `13.03`.
- `C1-init-goal-view` `1.01`, `1.02`, `1.06`, `1.08`, `2.01`, `2.02`, `4.01`, `4.02`, `4.03`, `4.04`, `6.05`, `6.06`, `6.08`, `9.01`, `9.03`, `9.04`, `9.05`, `9.06`, `10.04`, `11.01`, `11.02`, `11.04`, `11.05`, `11.06`, `11.07`, `11.09`, `13.01`, `13.03`.
- `C1-init-tiny-view` `1.01`, `1.02`, `1.06`, `1.08`, `4.01`, `4.02`, `4.03`, `6.05`, `6.06`, `6.08`, `9.01`, `9.03`, `9.04`, `9.05`, `9.06`, `10.04`, `11.01`, `11.02`, `11.04`, `11.05`, `11.06`, `11.07`, `11.09`, `13.01`, `13.03`.
- `C1-refresh` `1.01`, `1.02`, `1.06`, `1.08`, `4.01`, `4.02`, `4.03`, `6.08`, `9.01`, `9.04`, `9.06`, `10.04`, `11.01`, `11.05`, `11.07`, `11.09`, `13.01`, `13.03`.
- `C2-after-subscribe-target` `1.01`, `1.02`, `1.08`, `2.01`, `2.02`, `2.05`, `2.08`, `2.09`, `3.09`, `4.01`, `4.02`, `4.03`, `4.04`, `4.05`, `9.01`, `9.03`, `9.04`, `9.07`, `9.08`, `10.04`, `11.01`, `11.02`, `11.03`, `11.04`, `11.05`, `11.06`, `11.07`, `11.08`, `11.09`, `12.01`, `13.01`, `13.03`, `13.04`.
- `C2-cta-click` `1.01`, `1.06`, `2.01`, `2.02`, `2.05`, `2.08`, `2.09`, `3.09`, `4.01`, `6.08`, `9.01`, `9.07`, `11.01`, `11.02`, `11.05`, `11.06`, `11.07`, `11.09`, `12.01`, `13.01`, `13.04`.
- `C2-join-goal` `1.01`, `1.02`, `2.01`, `2.02`, `2.04`, `2.08`, `2.09`, `3.09`, `4.01`, `4.03`, `4.04`, `4.05`, `6.01`, `6.05`, `9.01`, `9.04`, `9.05`, `9.06`, `9.07`, `9.08`, `10.04`, `11.01`, `11.02`, `11.03`, `11.04`, `11.05`, `11.06`, `11.07`, `11.08`, `11.09`, `13.01`, `13.04`, `13.08`.
- `C2-join-tiny` `1.01`, `1.02`, `1.06`, `2.01`, `2.02`, `2.04`, `2.08`, `3.09`, `4.01`, `4.03`, `4.04`, `4.05`, `6.01`, `6.05`, `6.08`, `9.01`, `9.04`, `9.05`, `9.06`, `9.07`, `9.08`, `10.04`, `11.01`, `11.02`, `11.03`, `11.04`, `11.05`, `11.06`, `11.07`, `11.08`, `11.09`, `12.01`, `13.01`, `13.04`, `13.08`, `13.09`.
- `C2-notification-settings` `1.01`, `1.02`, `1.06`, `2.01`, `2.02`, `2.07`, `2.08`, `2.09`, `3.09`, `4.02`, `4.05`, `6.08`, `9.01`, `9.08`, `11.01`, `11.02`, `11.03`, `11.04`, `11.05`, `11.06`, `11.07`, `11.08`, `11.09`, `12.01`, `13.01`, `13.04`.
- `C2-realtime-updates` `1.02`, `1.06`, `1.08`, `6.01`, `6.05`, `6.08`, `9.01`, `9.04`, `9.06`, `11.01`, `11.04`, `11.05`, `11.07`, `11.09`, `13.04`, `13.09`.
- `C2-subscription-reconcile` `1.01`, `1.02`, `1.06`, `2.04`, `2.08`, `4.01`, `6.05`, `6.06`, `6.08`, `9.01`, `9.04`, `9.05`, `9.06`, `9.08`, `11.01`, `11.03`, `11.04`, `11.05`, `11.07`, `11.08`, `11.09`, `13.04`, `13.08`.
- `C2-tracking-repair` `6.05`, `7.08`, `9.06`, `13.06`.
- `C3-daily-baseline` `1.03`, `1.04`, `7.08`, `8.08`, `9.08`, `13.06`.
- `C3-journey-analytics` `1.01`, `1.07`, `4.01`, `4.04`, `6.01`, `6.06`, `7.06`, `7.08`, `9.01`, `12.05`, `13.04`.
- `C3-statistics-event` `1.01`, `1.06`, `1.08`, `3.09`, `4.01`, `4.04`, `6.08`, `9.01`, `9.03`, `9.08`, `12.01`, `13.01`, `13.03`, `13.04`.
- `C3-statistics-report` `1.01`, `1.02`, `1.06`, `1.08`, `2.01`, `2.02`, `2.08`, `2.09`, `3.09`, `4.01`, `4.02`, `4.05`, `9.01`, `9.03`, `9.04`, `11.01`, `11.02`, `11.03`, `11.04`, `11.05`, `11.06`, `11.07`, `11.08`, `11.09`, `12.01`, `13.01`, `13.03`, `13.04`.
- `C5-onboarding-goal` `7.04`, `7.08`, `8.01`, `9.08`, `13.01`.
- `C5-queued-post-update` `1.03`, `1.04`, `3.07`, `4.02`, `6.05`, `7.08`, `8.02`, `8.08`, `9.08`, `10.01`, `10.02`, `10.08`, `13.02`, `13.03`, `13.05`, `13.09`.
- `C6-app-account-health` `1.03`, `1.04`, `7.08`, `10.08`.
- `C6-app-repair` `1.03`, `1.04`, `3.07`, `4.02`, `6.05`, `7.04`, `7.08`, `8.01`, `8.02`, `8.08`, `9.06`, `9.07`, `9.08`, `10.08`, `13.01`, `13.06`, `13.09`.
- `C6-deletion-verification` `7.04`, `7.08`, `8.01`, `9.06`, `9.07`, `9.08`, `13.01`, `13.06`.
- `C8-after-subscribe-migration` `1.04`, `6.05`, `7.08`, `9.06`, `13.06`.
- `C8-job-runner` `3.07`, `4.02`, `6.05`, `7.04`, `7.08`, `8.02`, `8.08`, `9.06`, `9.07`, `9.08`, `13.03`, `13.06`, `13.09`.
- `C8-posts-updater-run` `1.05`, `1.06`, `3.07`, `3.09`, `4.01`, `4.03`, `4.05`, `4.06`, `4.07`, `4.09`, `4.10`, `5.08`, `6.05`, `6.07`, `7.05`, `7.08`, `8.01`, `8.02`, `8.04`, `8.05`, `8.07`, `8.08`, `9.03`, `9.07`, `9.08`, `10.06`, `10.07`, `12.01`, `12.04`, `13.01`, `13.02`, `13.03`, `13.05`, `13.06`, `13.07`, `13.09`.

Apply the test, output and problem changes independently. Supply shared-cell evidence to the final owner. For a removed branch, document why the cell became inapplicable. Supporting helper tests require caller evidence before claiming coverage.

### 07. Automatic goal lifecycle (L)

Keep automatic goal state recoverable after malformed records, partial writes, processing interruption and pauses.

Uses confirmation, deletion, execution and diagnostics contracts before health checks consume lifecycle results.

#### Source

- **Issue / record** [R-S7-04](records/R-S7-04.md), [R-S9-12](records/R-S9-12.md), [R-S9-15](records/R-S9-15.md), [R-W5-02](records/R-W5-02.md), [R-W5-05](records/R-W5-05.md), [R-W5-06](records/R-W5-06.md), [R-W5-08](records/R-W5-08.md), [R-W5-10](records/R-W5-10.md), [R-W5-11](records/R-W5-11.md), [R-W5-14](records/R-W5-14.md), [R-W5-15](records/R-W5-15.md), [R-W5-17](records/R-W5-17.md)
- **Issue disposition** Closes #206 under the conditions in the issue table. Partly closes #241, #245.
- **Crosswalk row** [Pilot results](crosswalk-pilot.md#pilot-results).
- **Baseline commit** `8f982d8` for verification of sites. Refresh before running the implementation probe.
- **Audit cells** 284 distinct. **Tests** 249 mandatory upgrades (26 no test, 223 partial), 35 covered cells to verify. **Output** 14 ○ and 67 ◐. **Problems** 3 confirmed and 109 suspected.

#### Entry point

<!-- prettier-ignore -->
| File:function at HEAD | Entry point | Today | Expected | Probe first? |
| --- | --- | --- | --- | --- |
| A · `src/server/data/subGoalData.ts:scheduleAutoCreateNextGoal` (L578) R-S7-04 | subscribe, refresh or posts-updater | Scheduling, marking exhausted, marking reconciliation-exhausted and cancelling an AutoGoal source each update the due queue and one or more state hashes with Promise.all. If one write fails, the others may already have landed: Promise.all rejects on the first failure and the rest keep running. | Keep automatic goal state recoverable after malformed records, partial writes, processing interruption and pauses. | Yes |
| A · `src/server/data/subGoalData.ts:markAutoCreateNextGoalExhausted` (L708) R-S7-04 | cron: posts-updater-job → automatic goal retry job / subscribe, refresh or posts-updater | Scheduling, marking exhausted, marking reconciliation-exhausted and cancelling an AutoGoal source each update the due queue and one or more state hashes with Promise.all. If one write fails, the others may already have landed: Promise.all rejects on the first failure and the rest keep running. | Keep automatic goal state recoverable after malformed records, partial writes, processing interruption and pauses. | Yes |
| A · `src/server/data/subGoalData.ts:markAutoCreateNextGoalReconciliationExhausted` (L695) R-S7-04 | cron: posts-updater-job → automatic goal retry job / subscribe, refresh or posts-updater | Scheduling, marking exhausted, marking reconciliation-exhausted and cancelling an AutoGoal source each update the due queue and one or more state hashes with Promise.all. If one write fails, the others may already have landed: Promise.all rejects on the first failure and the rest keep running. | Keep automatic goal state recoverable after malformed records, partial writes, processing interruption and pauses. | Yes |
| A · `src/server/data/subGoalData.ts:cancelAutoCreateNextGoal` (L743) R-S7-04 | cron: posts-updater-job → automatic goal retry job / subscribe, refresh or posts-updater | Scheduling, marking exhausted, marking reconciliation-exhausted and cancelling an AutoGoal source each update the due queue and one or more state hashes with Promise.all. If one write fails, the others may already have landed: Promise.all rejects on the first failure and the rest keep running. | Keep automatic goal state recoverable after malformed records, partial writes, processing interruption and pauses. | Yes |
| A · `src/server/utils/emergencyGoalRecovery.ts:recoverEmergencySubscriberGoal` (L21) R-S9-12 | cron: posts-updater-job | When a queued goal post has no usable goal in Redis, the updater computes an emergency goal from the subscriber count, renders the post with it, and logs subscriber_goal_emergency_fallback at error. Nothing persists the recovered goal or stops the cycle. | Keep automatic goal state recoverable after malformed records, partial writes, processing interruption and pauses. | Yes |
| A · `src/server/triggers/scheduler.ts:updateQueuedPost` (L533) R-S9-12 | cron: posts-updater-job | When a queued goal post has no usable goal in Redis, the updater computes an emergency goal from the subscriber count, renders the post with it, and logs subscriber_goal_emergency_fallback at error. Nothing persists the recovered goal or stops the cycle. | Keep automatic goal state recoverable after malformed records, partial writes, processing interruption and pauses. | Yes |
| A · `src/server/data/subGoalData.ts:getSubGoalData` (L254) R-S9-15 | subscribe, refresh or posts-updater / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job | Bad completedTime already logs; verify downstream recovery and other numeric fields. | Keep automatic goal state recoverable after malformed records, partial writes, processing interruption and pauses. | Yes |
| A · `src/server/data/subGoalData.ts:repairAutoCreateNextGoal` (L600) R-S9-15 | subscribe, refresh or posts-updater / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job | Bad completedTime already logs; verify downstream recovery and other numeric fields. | Keep automatic goal state recoverable after malformed records, partial writes, processing interruption and pauses. | Yes |
| A · `src/server/data/subGoalData.ts:recordAutoCreateNextGoalFailure` (L721) R-S9-15 | subscribe, refresh or posts-updater / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job | Bad completedTime already logs; verify downstream recovery and other numeric fields. | Keep automatic goal state recoverable after malformed records, partial writes, processing interruption and pauses. | Yes |
| A · `src/server/core/onboardingSubscriberGoal.ts:processDueOnboardingSubscriberGoalUnderLease` (L678) R-W5-02 | cron: posts-updater-job → onboarding job / trigger: onAppUpgrade | The state loader reports unreadable data. Probe whether a later run can safely recover it. | Corrupt state logs at error and is repaired or re-armed. | Yes |
| A · `src/server/core/onboardingGoalState.ts:module` R-W5-02 | cron: posts-updater-job → onboarding job / trigger: onAppUpgrade | The state loader reports unreadable data. Probe whether a later run can safely recover it. | Corrupt state logs at error and is repaired or re-armed. | Yes |
| A · `src/server/core/onboardingSubscriberGoal.ts:processDueOnboardingSubscriberGoalUnderLease` (L678) R-W5-05 | cron: posts-updater-job → onboarding job | status: processing is saved before eligibility, health and discovery run, so a run killed at 30 s leaves 'processing'. | Keep automatic goal state recoverable after malformed records, partial writes, processing interruption and pauses. | Yes |
| A · `src/server/core/onboardingEligibility.ts:module` (L8) R-W5-06 | cron: posts-updater-job → onboarding job | Code already marks the old NSFW reason legacy-only. Intended NSFW eligibility stays, and the stored compatibility guard remains if retained. | Guard the intended NSFW policy and old stored reason until retirement is approved. Record the already-landed change. | Recheck then regression |
| A · `src/server/core/automaticGoalEligibility.ts:getAutomaticGoalEligibility` (L20) R-W5-06 | cron: posts-updater-job → onboarding job | Code already marks the old NSFW reason legacy-only. Intended NSFW eligibility stays, and the stored compatibility guard remains if retained. | Guard the intended NSFW policy and old stored reason until retirement is approved. Record the already-landed change. | Recheck then regression |
| A · `src/server/core/autoCreateNextGoal.ts:processDueSource` (L139) R-W5-08 | cron: posts-updater-job → automatic goal retry job | In the AutoGoal cron path, a busy community lock, a stale due snapshot, an old per-source lock and an already-mapped successor all skip or cancel silently. | info lines with a reason via the #237 cron action helper. | Baseline evidence check |
| A · `src/server/core/autoCreateNextGoal.ts:loadCompletedSourceGoal` (L248) R-W5-08 | cron: posts-updater-job → automatic goal retry job | In the AutoGoal cron path, a busy community lock, a stale due snapshot, an old per-source lock and an already-mapped successor all skip or cancel silently. | info lines with a reason via the #237 cron action helper. | Baseline evidence check |
| A · `src/server/core/autoCreateNextGoal.ts:checkSourcePostAvailability` (L356) R-W5-08 | cron: posts-updater-job → automatic goal retry job | In the AutoGoal cron path, a busy community lock, a stale due snapshot, an old per-source lock and an already-mapped successor all skip or cancel silently. | info lines with a reason via the #237 cron action helper. | Baseline evidence check |
| A · `src/server/core/onboardingSubscriberGoal.ts:processDueOnboardingSubscriberGoalUnderLease` (L678) R-W5-10 | cron: posts-updater-job → onboarding job | Shared decision logs cover some pause, defer and exhaustion outcomes; verify caller-level and repeated evidence. | info onboarding_paused {reason:'automation_disabled'}; info onboarding_prerequisite_deferred {reason, attempts, nextRunAt}; warn onboarding_prerequisite_exhausted {operationId, reason}. Reuse the onboarding_prerequisite_retry_scheduled event names where they fit. | Baseline evidence check |
| A · `src/server/core/onboardingSubscriberGoal.ts:runOnboardingCreation` (L778) R-W5-10 | cron: posts-updater-job → onboarding job | Shared decision logs cover some pause, defer and exhaustion outcomes; verify caller-level and repeated evidence. | info onboarding_paused {reason:'automation_disabled'}; info onboarding_prerequisite_deferred {reason, attempts, nextRunAt}; warn onboarding_prerequisite_exhausted {operationId, reason}. Reuse the onboarding_prerequisite_retry_scheduled event names where they fit. | Baseline evidence check |
| A · `src/server/core/onboardingSubscriberGoal.ts:recordOnboardingCreation` (L1159) R-W5-10 | cron: posts-updater-job → onboarding job | Shared decision logs cover some pause, defer and exhaustion outcomes; verify caller-level and repeated evidence. | info onboarding_paused {reason:'automation_disabled'}; info onboarding_prerequisite_deferred {reason, attempts, nextRunAt}; warn onboarding_prerequisite_exhausted {operationId, reason}. Reuse the onboarding_prerequisite_retry_scheduled event names where they fit. | Baseline evidence check |
| A · `src/server/core/onboardingSubscriberGoal.ts:runOnboardingCreation` (L778) R-W5-11 | cron: posts-updater-job → onboarding job / trigger: onAppInstall / trigger: onAppUpgrade | The decisions that end or stall onboarding print at most an info line: the ineligible terminal (info onboarding_eligibility_checked), an unparseable state (one stored_state_conflict warn per warm process, then nothing), a 'processing' state reused after a killed run (nothing), and duplicate-goal discovery that ends onboarding as existing or completed_no_recovery (info or console.info). | warn onboarding_ended {resultStatus, reason, subscriberCount} for every permanent terminal other than created; warn onboarding_state_unreadable on each run that skips because of it (with a repeat count, per the cron rule); info onboarding_processing_resumed when a run starts from an existing processing state. | Baseline evidence check |
| A · `src/server/core/onboardingSubscriberGoal.ts:report` (L886) R-W5-11 | cron: posts-updater-job → onboarding job / trigger: onAppInstall / trigger: onAppUpgrade | The decisions that end or stall onboarding print at most an info line: the ineligible terminal (info onboarding_eligibility_checked), an unparseable state (one stored_state_conflict warn per warm process, then nothing), a 'processing' state reused after a killed run (nothing), and duplicate-goal discovery that ends onboarding as existing or completed_no_recovery (info or console.info). | warn onboarding_ended {resultStatus, reason, subscriberCount} for every permanent terminal other than created; warn onboarding_state_unreadable on each run that skips because of it (with a repeat count, per the cron rule); info onboarding_processing_resumed when a run starts from an existing processing state. | Baseline evidence check |
| A · `src/server/core/onboardingSubscriberGoal.ts:processDueOnboardingSubscriberGoalUnderLease` (L678) R-W5-11 | cron: posts-updater-job → onboarding job / trigger: onAppInstall / trigger: onAppUpgrade | The decisions that end or stall onboarding print at most an info line: the ineligible terminal (info onboarding_eligibility_checked), an unparseable state (one stored_state_conflict warn per warm process, then nothing), a 'processing' state reused after a killed run (nothing), and duplicate-goal discovery that ends onboarding as existing or completed_no_recovery (info or console.info). | warn onboarding_ended {resultStatus, reason, subscriberCount} for every permanent terminal other than created; warn onboarding_state_unreadable on each run that skips because of it (with a repeat count, per the cron rule); info onboarding_processing_resumed when a run starts from an existing processing state. | Baseline evidence check |
| A · `src/server/core/onboardingSubscriberGoal.ts:checkOnboardingCreationHighlights` (L942) R-W5-11 | cron: posts-updater-job → onboarding job / trigger: onAppInstall / trigger: onAppUpgrade | The decisions that end or stall onboarding print at most an info line: the ineligible terminal (info onboarding_eligibility_checked), an unparseable state (one stored_state_conflict warn per warm process, then nothing), a 'processing' state reused after a killed run (nothing), and duplicate-goal discovery that ends onboarding as existing or completed_no_recovery (info or console.info). | warn onboarding_ended {resultStatus, reason, subscriberCount} for every permanent terminal other than created; warn onboarding_state_unreadable on each run that skips because of it (with a repeat count, per the cron rule); info onboarding_processing_resumed when a run starts from an existing processing state. | Baseline evidence check |
| A · `src/server/core/onboardingSubscriberGoal.ts:markOnboardingSubscriberGoalIneligible` (L543) R-W5-11 | cron: posts-updater-job → onboarding job / trigger: onAppInstall / trigger: onAppUpgrade | The decisions that end or stall onboarding print at most an info line: the ineligible terminal (info onboarding_eligibility_checked), an unparseable state (one stored_state_conflict warn per warm process, then nothing), a 'processing' state reused after a killed run (nothing), and duplicate-goal discovery that ends onboarding as existing or completed_no_recovery (info or console.info). | warn onboarding_ended {resultStatus, reason, subscriberCount} for every permanent terminal other than created; warn onboarding_state_unreadable on each run that skips because of it (with a repeat count, per the cron rule); info onboarding_processing_resumed when a run starts from an existing processing state. | Baseline evidence check |
| A · `src/server/core/onboardingWarning.ts:checkWarningEligibility` (L682) R-W5-11 | cron: posts-updater-job → onboarding job / trigger: onAppInstall / trigger: onAppUpgrade | The decisions that end or stall onboarding print at most an info line: the ineligible terminal (info onboarding_eligibility_checked), an unparseable state (one stored_state_conflict warn per warm process, then nothing), a 'processing' state reused after a killed run (nothing), and duplicate-goal discovery that ends onboarding as existing or completed_no_recovery (info or console.info). | warn onboarding_ended {resultStatus, reason, subscriberCount} for every permanent terminal other than created; warn onboarding_state_unreadable on each run that skips because of it (with a repeat count, per the cron rule); info onboarding_processing_resumed when a run starts from an existing processing state. | Baseline evidence check |
| A · `src/server/core/onboardingLifecycle.ts:reconcileOnboardingForLifecycleUnderLease` (L130) R-W5-14 | trigger: onAppUpgrade | Lifecycle emits some reconciliation decisions and the trigger captures the reason. Probe all four early returns. | Call logReconciliationDecision (info) with the reason at each of the four returns, or add the reason to onboarding_lifecycle_setup_complete. | Baseline evidence check |
| A · `src/server/core/onboardingLifecycle.ts:reconcileLifecycleSubmission` (L273) R-W5-14 | trigger: onAppUpgrade | Lifecycle emits some reconciliation decisions and the trigger captures the reason. Probe all four early returns. | Call logReconciliationDecision (info) with the reason at each of the four returns, or add the reason to onboarding_lifecycle_setup_complete. | Baseline evidence check |
| A · `src/server/core/onboardingWarning.ts:processDueOnboardingReminder` (L418) R-W5-15 | cron: posts-updater-job → onboarding job | Warning uses shared decision logs for some outcomes. Verify pause, deferral, exhaustion and contention through the job. | info onboarding_reminder_skipped {reason:'lock_busy'\|'automation_disabled'}; info onboarding_reminder_prerequisite_deferred {reason, nextRunAt}; warn onboarding_reminder_prerequisite_exhausted. Share event names with R-W5-10 where possible. | Baseline evidence check |
| A · `src/server/core/onboardingWarning.ts:processOnboardingWarning` (L506) R-W5-15 | cron: posts-updater-job → onboarding job | Warning uses shared decision logs for some outcomes. Verify pause, deferral, exhaustion and contention through the job. | info onboarding_reminder_skipped {reason:'lock_busy'\|'automation_disabled'}; info onboarding_reminder_prerequisite_deferred {reason, nextRunAt}; warn onboarding_reminder_prerequisite_exhausted. Share event names with R-W5-10 where possible. | Baseline evidence check |
| A · `src/server/core/onboardingWarning.ts:runOnboardingWarning` (L588) R-W5-15 | cron: posts-updater-job → onboarding job | Warning uses shared decision logs for some outcomes. Verify pause, deferral, exhaustion and contention through the job. | info onboarding_reminder_skipped {reason:'lock_busy'\|'automation_disabled'}; info onboarding_reminder_prerequisite_deferred {reason, nextRunAt}; warn onboarding_reminder_prerequisite_exhausted. Share event names with R-W5-10 where possible. | Baseline evidence check |
| A · `src/server/core/onboardingWarning.ts:resumeOnboardingWarning` (L930) R-W5-15 | cron: posts-updater-job → onboarding job | Warning uses shared decision logs for some outcomes. Verify pause, deferral, exhaustion and contention through the job. | info onboarding_reminder_skipped {reason:'lock_busy'\|'automation_disabled'}; info onboarding_reminder_prerequisite_deferred {reason, nextRunAt}; warn onboarding_reminder_prerequisite_exhausted. Share event names with R-W5-10 where possible. | Baseline evidence check |
| A · `src/server/data/subGoalData.ts:checkCompletionStatus` (L832) R-W5-17 | subscribe, refresh or posts-updater | Setting completedTime prints no line; the lease-busy wait loop prints nothing; a corrupt goal field (R-S9-15) is parsed and compared with no log. | info goal_completed {postId, goal, subscribers, completedTime}; info completion_waiting_for_lease {waitedMs, outcome}; warn goal_field_unparseable from the R-S9-15 parser. | Baseline evidence check |
| A · `src/server/data/subGoalData.ts:checkCompletionStatusUnderLease` (L867) R-W5-17 | subscribe, refresh or posts-updater / cron: posts-updater-job → automatic goal retry job | Setting completedTime prints no line; the lease-busy wait loop prints nothing; a corrupt goal field (R-S9-15) is parsed and compared with no log. | info goal_completed {postId, goal, subscribers, completedTime}; info completion_waiting_for_lease {waitedMs, outcome}; warn goal_field_unparseable from the R-S9-15 parser. | Baseline evidence check |
| B · `src/server/routes/internalSystem.ts:registerInternalSystemRoutes` (L23) | C5-install · trigger: onAppInstall | trigger entry in this path. Trace result and any stored effects at the fault boundary. | Onboarding armed; account recorded; repair scheduled | If cell evidence is missing |
| B · `src/server/triggers/appChanged.ts:onAppChanged` (L28) | C5-install · trigger: onAppInstall | internal in this path. Trace result and any stored effects at the fault boundary. | Onboarding armed; account recorded; repair scheduled | If cell evidence is missing |
| A · `src/server/core/onboardingLifecycle.ts:reconcileOnboardingForLifecycle` (L78) | C5-install · trigger: onAppInstall | redis txn in this path. Trace result and any stored effects at the fault boundary. | Onboarding armed; account recorded; repair scheduled | If cell evidence is missing |
| B · `src/server/jobs/onboarding.ts:dispatchOnboardingJob` (L70) | C5-onboarding-goal · cron: posts-updater-job → onboarding job | scheduled action in this path. Trace result and any stored effects at the fault boundary. | Exactly one highlighted goal, or a logged terminal reason | If cell evidence is missing |
| A · `src/server/core/onboardingSubscriberGoal.ts:processDueOnboardingSubscriberGoal` (L598) | C5-onboarding-goal · cron: posts-updater-job → onboarding job | redis txn in this path. Trace result and any stored effects at the fault boundary. | Exactly one highlighted goal, or a logged terminal reason | If cell evidence is missing |
| A · `src/server/core/onboardingEligibility.ts:getOnboardingEligibility` (L24) | C5-onboarding-goal · cron: posts-updater-job → onboarding job | reddit api in this path. Trace result and any stored effects at the fault boundary. | Exactly one highlighted goal, or a logged terminal reason | If cell evidence is missing |
| A · `src/server/triggers/scheduler.ts:updateQueuedPosts` (L429) | C5-queued-post-update · cron: posts-updater-job | scheduled action in this path. Trace result and any stored effects at the fault boundary. | Post text updated; queue entry kept, retired or capped | If cell evidence is missing |
| A · `src/server/triggers/scheduler.ts:loadQueuedPost` (L460) | C5-queued-post-update · cron: posts-updater-job | reddit api in this path. Trace result and any stored effects at the fault boundary. | Post text updated; queue entry kept, retired or capped | If cell evidence is missing |
| B · `src/server/utils/postStatus.ts:getPostAvailability` (L18) | C5-queued-post-update · cron: posts-updater-job | parse validate in this path. Trace result and any stored effects at the fault boundary. | Post text updated; queue entry kept, retired or capped | If cell evidence is missing |
| B · `src/server/jobs/automaticGoalRetry.ts:dispatchAutomaticGoalRetryJob` (L104) | C5-autogoal-successor · cron: posts-updater-job → automatic goal retry job | scheduled action in this path. Trace result and any stored effects at the fault boundary. | Successor created and mapped, or a logged deferral | If cell evidence is missing |
| A · `src/server/core/autoCreateNextGoal.ts:processDueAutoCreateNextGoals` (L76) | C5-autogoal-successor · cron: posts-updater-job → automatic goal retry job | redis read in this path. Trace result and any stored effects at the fault boundary. | Successor created and mapped, or a logged deferral | If cell evidence is missing |

#### Fixture and mock boundary

- **Harness / mock boundary** Real route/job/Redis; stub subscriber counts, app permissions, Listings, Flair and warning transport where SDK support is missing.
- **Starting state and positive control** Seed old parseable and corrupt inputs, pending operation and due index. Assert the listed entry reached the target boundary and captured pre-fault durable state.

#### Proven fixture

#### Injected fault

S7 after the processing state is persisted, with malformed stored numeric/state data and failed second write as companion faults.

#### Regression and guard cases

Seed old parseable and corrupt inputs, pending operation and due index. Prove progress writes happened. Replay converges without duplicate posts, silent permanence or invented targets.

For each suspected contract, run the caller probe on the baseline. Capture passes as **already holds**. Keep passing guards for ordinary success, legitimate skips and shipped compatibility behavior. Re-run the exact injection after the fix and on replay.

#### Stored state

Seed old parseable and corrupt inputs, pending operation and due index. Prove progress writes happened. Replay converges without duplicate posts, silent permanence or invented targets.

Where the caller only renders or logs, assert that unrelated persisted or external state stays intact during failure and replay.

#### Fix scope (if the regression fails)

Install/upgrade and onboarding first, AutoGoal/completion and due state next. Preserve NSFW policy and warning recovery evidence.

- **Part A files** `src/server/data/subGoalData.ts`, `src/server/utils/emergencyGoalRecovery.ts`, `src/server/utils/emergencyGoalRecovery.test.ts`, `src/server/triggers/scheduler.ts`, `src/server/triggers/scheduler.test.ts`, `src/server/core/onboardingSubscriberGoal.ts`, `src/server/core/onboardingSubscriberGoal.test.ts`, `src/server/core/onboardingLifecycle.test.ts`, `src/server/core/onboardingGoalState.ts`, `src/server/core/onboardingEligibility.ts`, `src/server/core/automaticGoalEligibility.ts`, `src/server/core/automaticGoalEligibility.test.ts`, `src/server/core/autoCreateNextGoal.ts`, `src/server/core/autoCreateNextGoal.test.ts`, `src/server/core/automaticGoalRetry.test.ts`, `src/server/core/onboardingWarning.ts`, `src/server/core/onboardingLifecycle.ts`, `src/server/triggers/appChanged.test.ts`. Estimate 18 listed files plus focused caller tests and audit evidence, with up to 1,300 changed lines in this part.
- **Part B files** `src/server/routes/internalSystem.ts`, `src/server/triggers/appChanged.ts`, `src/server/triggers/appChanged.test.ts`, `src/server/core/onboardingLifecycle.test.ts`, `src/server/jobs/onboarding.ts`, `src/server/core/onboardingSubscriberGoal.test.ts`, `src/server/utils/postStatus.ts`, `src/server/utils/postStatus.test.ts`, `src/server/triggers/scheduler.test.ts`, `src/server/utils/emergencyGoalRecovery.test.ts`, `src/server/jobs/automaticGoalRetry.ts`, `src/server/core/autoCreateNextGoal.test.ts`, `src/server/core/automaticGoalRetry.test.ts`. Estimate 13 listed files plus focused caller tests and audit evidence, with up to 1,300 changed lines in this part.
- **Parallel eligibility** Serial after the preceding sweep and ordered parts.

#### Open decisions

Which authoritative data may repair an unusable goal target? What counts as progress for resetting the AutoGoal window?

#### Review evidence (paste in the PR)

- [ ] Baseline positive control and failure output, then post-fix regression, guard and replay output.
- [ ] Stored state, external side effects and diagnostic assertions anchored at the named entries.
- [ ] Any already-holds disposition and precise harness limitations.
- [ ] `npm run verify`, applicable audit validation and PR CI.

#### Audit scope

- `C5-autogoal-successor` `1.04`, `1.08`, `3.05`, `3.07`, `4.02`, `4.06`, `4.07`, `4.10`, `5.01`, `5.02`, `5.03`, `5.04`, `5.08`, `5.09`, `5.10`, `6.04`, `6.06`, `6.07`, `7.02`, `7.04`, `7.05`, `7.07`, `7.09`, `8.01`, `8.02`, `8.03`, `8.04`, `8.05`, `8.07`, `9.03`, `9.05`, `9.07`, `10.03`, `10.10`, `12.04`, `13.01`, `13.02`, `13.03`, `13.05`, `13.06`, `13.09`.
- `C5-completion-detection` `1.03`, `1.04`, `1.08`, `3.07`, `4.07`, `4.09`, `5.01`, `5.02`, `5.03`, `5.04`, `5.07`, `5.08`, `5.09`, `5.10`, `6.03`, `6.04`, `6.07`, `7.05`, `7.06`, `7.07`, `8.01`, `8.02`, `8.04`, `8.06`, `8.07`, `8.08`, `9.03`, `9.07`, `10.08`, `10.09`, `10.10`, `12.04`, `13.03`, `13.05`, `13.06`, `13.09`.
- `C5-install` `1.04`, `1.08`, `4.01`, `4.03`, `4.04`, `4.09`, `5.01`, `5.02`, `5.03`, `5.04`, `5.06`, `5.07`, `5.08`, `5.09`, `5.10`, `6.05`, `6.06`, `6.07`, `6.08`, `9.03`, `9.05`, `9.06`, `9.07`, `9.08`, `10.04`, `10.09`, `10.10`, `13.03`, `13.05`, `13.08`.
- `C5-onboarding-goal` `1.04`, `1.06`, `1.08`, `3.07`, `4.01`, `4.03`, `4.04`, `4.05`, `4.06`, `4.07`, `4.09`, `5.01`, `5.02`, `5.03`, `5.04`, `5.07`, `5.08`, `5.09`, `5.10`, `6.05`, `6.06`, `6.07`, `6.08`, `7.02`, `7.03`, `7.05`, `7.06`, `7.09`, `8.02`, `8.03`, `8.04`, `8.05`, `8.06`, `8.07`, `8.08`, `9.02`, `9.03`, `9.05`, `9.06`, `9.07`, `10.01`, `10.02`, `10.04`, `10.06`, `10.07`, `10.08`, `10.09`, `10.10`, `12.03`, `12.04`, `12.06`, `13.02`, `13.03`, `13.05`, `13.06`, `13.07`, `13.08`.
- `C5-onboarding-warning` `1.04`, `1.06`, `1.08`, `4.01`, `4.02`, `4.03`, `4.04`, `4.05`, `4.06`, `4.07`, `4.09`, `4.10`, `5.01`, `5.03`, `5.04`, `5.06`, `5.07`, `5.10`, `6.05`, `6.06`, `6.07`, `6.08`, `7.02`, `7.05`, `7.06`, `7.08`, `7.09`, `8.01`, `8.03`, `8.04`, `8.05`, `8.06`, `8.07`, `8.08`, `9.03`, `9.05`, `9.06`, `9.07`, `10.01`, `10.02`, `10.04`, `10.06`, `10.08`, `10.09`, `10.10`, `12.03`, `12.04`, `12.06`, `13.01`, `13.02`, `13.03`, `13.05`, `13.06`, `13.08`, `13.09`.
- `C5-queued-post-update` `1.06`, `1.08`, `4.07`, `4.10`, `5.01`, `5.02`, `5.03`, `5.04`, `5.07`, `5.08`, `5.09`, `5.10`, `6.03`, `7.02`, `7.03`, `7.04`, `7.05`, `7.09`, `8.01`, `8.04`, `8.07`, `9.03`, `9.04`, `9.06`, `10.04`, `10.05`, `10.09`, `10.10`, `12.04`, `13.01`, `13.06`, `13.07`.
- `C5-upgrade` `1.04`, `1.08`, `4.01`, `4.02`, `4.03`, `4.04`, `4.09`, `5.01`, `5.02`, `5.03`, `5.04`, `5.06`, `5.07`, `5.08`, `5.10`, `6.05`, `6.06`, `6.07`, `6.08`, `9.03`, `9.05`, `9.06`, `9.07`, `9.08`, `10.01`, `10.02`, `10.04`, `10.09`, `10.10`, `13.02`, `13.03`, `13.05`, `13.08`.

Apply the test, output and problem changes independently. Supply shared-cell evidence to the final owner. For a removed branch, document why the cell became inapplicable. Supporting helper tests require caller evidence before claiming coverage.

### 08. Post integrity and account repair (L)

Preserve canonical and moderator-owned highlights and expose results of health, repair and recovery work.

After classification and worker plumbing so recovery and health use consistent outcomes.

#### Source

- **Issue / record** [R-S9-10](records/R-S9-10.md), [R-W6-02](records/R-W6-02.md), [R-W6-03](records/R-W6-03.md), [R-W6-04](records/R-W6-04.md), [R-W6-05](records/R-W6-05.md), [R-W6-06](records/R-W6-06.md), [R-W6-07](records/R-W6-07.md)
- **Issue disposition** Closes #227 under the conditions in the issue table. Partly closes #204, #246.
- **Crosswalk row** [Pilot results](crosswalk-pilot.md#pilot-results).
- **Baseline commit** `8f982d8` for verification of sites. Refresh before running the implementation probe.
- **Audit cells** 199 distinct. **Tests** 170 mandatory upgrades (18 no test, 152 partial), 29 covered cells to verify. **Output** 44 ○ and 5 ◐. **Problems** 1 confirmed and 12 suspected.

#### Entry point

<!-- prettier-ignore -->
| File:function at HEAD | Entry point | Today | Expected | Probe first? |
| --- | --- | --- | --- | --- |
| A · `src/server/triggers/modAction.ts:handleManagedPostModAction` (L95) R-S9-10 | trigger: onModAction / cron: posts-updater-job → scheduled jobs | The missing-moderator branch now logs; the displacement step is still skipped. | Preserve canonical and moderator-owned highlights and expose results of health, repair and recovery work. | Yes |
| A · `src/server/core/highlightReconciliation.ts:logHighlightEnsurance` (L769) R-W6-02 | onboarding, AutoGoal, repair | logHighlightEnsurance prints onboarding_goal_highlight_ensurance_completed at info for every outcome, including reconciliationOutcome degraded or failed. Individual Reddit failures warn from communityHighlights, but the overall 'goal left unhighlighted' result does not reach warn. | Log at warn when reconciliationOutcome is degraded or failed, or when status is existing_not_highlighted after a write was attempted. | Baseline evidence check |
| A · `src/server/core/goalHealth.ts:runGoalHealthCheck` (L96) R-W6-03 | cron: posts-updater-job | The hourly check returns with no line when the budget is short (:101), when another run holds the claim, when the community is ineligible (:134), when a read deadline passes (:132-:136, :250-:461), or when the scan is truncated. A clean result prints nothing either, so 'healthy' and 'never ran' look the same in devvit logs. | One info goal_health_checked {outcome: healthy\|missing\|skipped, reason, scanned, truncated} per claimed check (at most hourly). | Baseline evidence check |
| A · `src/server/core/goalHealth.ts:canRead` (L134) R-W6-03 | cron: posts-updater-job | The hourly check returns with no line when the budget is short (:101), when another run holds the claim, when the community is ineligible (:134), when a read deadline passes (:132-:136, :250-:461), or when the scan is truncated. A clean result prints nothing either, so 'healthy' and 'never ran' look the same in devvit logs. | One info goal_health_checked {outcome: healthy\|missing\|skipped, reason, scanned, truncated} per claimed check (at most hourly). | Baseline evidence check |
| A · `src/server/core/goalHealth.ts:checkGoalHealth` (L125) R-W6-03 | cron: posts-updater-job | The hourly check returns with no line when the budget is short (:101), when another run holds the claim, when the community is ineligible (:134), when a read deadline passes (:132-:136, :250-:461), or when the scan is truncated. A clean result prints nothing either, so 'healthy' and 'never ran' look the same in devvit logs. | One info goal_health_checked {outcome: healthy\|missing\|skipped, reason, scanned, truncated} per claimed check (at most hourly). | Baseline evidence check |
| A · `src/server/core/goalHealth.ts:inspectMissingGoal` (L425) R-W6-03 | cron: posts-updater-job | The hourly check returns with no line when the budget is short (:101), when another run holds the claim, when the community is ineligible (:134), when a read deadline passes (:132-:136, :250-:461), or when the scan is truncated. A clean result prints nothing either, so 'healthy' and 'never ran' look the same in devvit logs. | One info goal_health_checked {outcome: healthy\|missing\|skipped, reason, scanned, truncated} per claimed check (at most hourly). | Baseline evidence check |
| A · `src/server/core/goalHealth.ts:readState` (L143) R-W6-04 | cron: posts-updater-job | claimHealthCheck saves checkedAt before the inspection, so a run that runs out of budget mid-check waits a full hour to retry. When a goal is missing, goal health logs goal_missing (deduplicated for 24 h) but does not schedule app repair or notify moderators. | Preserve canonical and moderator-owned highlights and expose results of health, repair and recovery work. | Yes |
| A · `src/server/core/goalHealth.ts:saveObservation` (L207) R-W6-04 | cron: posts-updater-job | claimHealthCheck saves checkedAt before the inspection, so a run that runs out of budget mid-check waits a full hour to retry. When a goal is missing, goal health logs goal_missing (deduplicated for 24 h) but does not schedule app repair or notify moderators. | Preserve canonical and moderator-owned highlights and expose results of health, repair and recovery work. | Yes |
| A · `src/server/core/appAccountHealth.ts:checkAppAccountHealth` (L89) R-W6-05 | cron gates, creation preflight | The retry state reaching 'exhausted' after 3 unknown lookups, a restore from unhealthy to healthy, and the two 'recovery state changed mid-check' returns (status unknown) write no diagnostic. Only failed lookups (warn :174) and unhealthy results (warn :355) log. | warn app_account_health_retry_exhausted {attempts}; info app_account_health_restored {previousStatus}; info app_account_health_check_superseded {reason:'recovery_state_changed'}. | Baseline evidence check |
| A · `src/server/core/appAccountHealth.ts:recordHealthyAppAccount` (L195) R-W6-05 | cron gates, creation preflight | The retry state reaching 'exhausted' after 3 unknown lookups, a restore from unhealthy to healthy, and the two 'recovery state changed mid-check' returns (status unknown) write no diagnostic. Only failed lookups (warn :174) and unhealthy results (warn :355) log. | warn app_account_health_retry_exhausted {attempts}; info app_account_health_restored {previousStatus}; info app_account_health_check_superseded {reason:'recovery_state_changed'}. | Baseline evidence check |
| A · `src/server/data/appAccountHealthRetry.ts:scheduleAppAccountHealthRetry` (L26) R-W6-05 | cron gates, creation preflight | The retry state reaching 'exhausted' after 3 unknown lookups, a restore from unhealthy to healthy, and the two 'recovery state changed mid-check' returns (status unknown) write no diagnostic. Only failed lookups (warn :174) and unhealthy results (warn :355) log. | warn app_account_health_retry_exhausted {attempts}; info app_account_health_restored {previousStatus}; info app_account_health_check_superseded {reason:'recovery_state_changed'}. | Baseline evidence check |
| A · `src/server/core/appAccountRecovery.ts:processAppAccountRecovery` (L550) R-W6-06 | runJob: app-account-recovery-job | processAppAccountRecovery returns stale, not_due, locked, pending (retry scheduled), healthy, missing, insufficient_permissions, acceptance_failed or verification_failed. The job route sends the result as JSON and logs only thrown errors. A retry being scheduled, a lock collision and the terminal failure states write no diagnostic. | One info app_account_recovery_job_result {status, attempts, nextRunAt?} per run, at warn for acceptance_failed, verification_failed and missing. | Baseline evidence check |
| A · `src/server/core/appAccountRecovery.ts:retryOrExhaust` (L933) R-W6-06 | runJob: app-account-recovery-job | processAppAccountRecovery returns stale, not_due, locked, pending (retry scheduled), healthy, missing, insufficient_permissions, acceptance_failed or verification_failed. The job route sends the result as JSON and logs only thrown errors. A retry being scheduled, a lock collision and the terminal failure states write no diagnostic. | One info app_account_recovery_job_result {status, attempts, nextRunAt?} per run, at warn for acceptance_failed, verification_failed and missing. | Baseline evidence check |
| A · `src/server/routes/internalSystem.ts:registerAppAccountRecoveryJobRoute` (L180) R-W6-06 | runJob: app-account-recovery-job | processAppAccountRecovery returns stale, not_due, locked, pending (retry scheduled), healthy, missing, insufficient_permissions, acceptance_failed or verification_failed. The job route sends the result as JSON and logs only thrown errors. A retry being scheduled, a lock collision and the terminal failure states write no diagnostic. | One info app_account_recovery_job_result {status, attempts, nextRunAt?} per run, at warn for acceptance_failed, verification_failed and missing. | Baseline evidence check |
| A · `src/server/core/scheduledPostDisplacement.ts:checkScheduledDisplacement` (L226) R-W6-07 | cron: posts-updater-job → scheduled jobs | A check older than its retry window is removed (:241) with no log, so a repin that never happened is silent. After a matching scheduled post is found, repinGoal returns without a line when the post is gone, archived, retired, completed, already reached its goal, or when highlights are full (:79, :95, :102). | info scheduled_post_displacement_repin_skipped {reason}; warn scheduled_post_displacement_expired {unpinnedAt, dueAt} when a check is dropped without having run. | Baseline evidence check |
| A · `src/server/core/scheduledPostDisplacement.ts:repinGoal` (L63) R-W6-07 | cron: posts-updater-job → scheduled jobs | A check older than its retry window is removed (:241) with no log, so a repin that never happened is silent. After a matching scheduled post is found, repinGoal returns without a line when the post is gone, archived, retired, completed, already reached its goal, or when highlights are full (:79, :95, :102). | info scheduled_post_displacement_repin_skipped {reason}; warn scheduled_post_displacement_expired {unpinnedAt, dueAt} when a check is dropped without having run. | Baseline evidence check |
| A · `src/server/core/appRepair.ts:reconcileRepairHighlights` (L379) | repair and lifecycle reconciliation | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Preserve canonical and moderator-owned highlights and expose results of health, repair and recovery work. | Baseline evidence check |
| B · `src/server/core/onboardingLifecycle.ts:reconcileLifecycleExistingGoal` (L403) | repair and lifecycle reconciliation | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Preserve canonical and moderator-owned highlights and expose results of health, repair and recovery work. | Baseline evidence check |
| A · `src/server/core/highlightReconciliation.ts:logHighlightEnsurance` (L769) | repair and lifecycle reconciliation | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Preserve canonical and moderator-owned highlights and expose results of health, repair and recovery work. | Baseline evidence check |
| A · `src/server/routes/internalSystem.ts:registerInternalSystemRoutes` (L23) | C6-mod-action · trigger: onModAction | trigger entry in this path. Trace result and any stored effects at the fault boundary. | Highlight repaired / post state updated, or filtered with a log | If cell evidence is missing |
| A · `src/server/triggers/modAction.ts:onModAction` (L22) | C6-mod-action · trigger: onModAction | parse validate in this path. Trace result and any stored effects at the fault boundary. | Highlight repaired / post state updated, or filtered with a log | If cell evidence is missing |
| B · `src/server/core/goalDiscovery.ts:findValidSubscriberGoals` (L166) | C6-highlight-reconciliation · onboarding, AutoGoal, repair | reddit api in this path. Trace result and any stored effects at the fault boundary. | Reddit highlights match the selection policy | If cell evidence is missing |
| A · `src/server/core/highlightReconciliation.ts:ensureExistingSubscriberGoalHighlighted` (L76) | C6-highlight-reconciliation · onboarding, AutoGoal, repair | reddit api in this path. Trace result and any stored effects at the fault boundary. | Reddit highlights match the selection policy | If cell evidence is missing |
| B · `src/server/utils/communityHighlights.ts:highlightAndVerifyPost` (L374) | C6-highlight-reconciliation · onboarding, AutoGoal, repair | reddit api in this path. Trace result and any stored effects at the fault boundary. | Reddit highlights match the selection policy | If cell evidence is missing |
| B · `src/server/jobs/scheduled.ts:dispatchScheduledJobs` (L8) | C6-app-repair · cron: posts-updater-job → scheduled jobs | scheduled action in this path. Trace result and any stored effects at the fault boundary. | Highlights, flair and queues repaired | If cell evidence is missing |
| A · `src/server/core/appRepair.ts:processDueAppRepair` (L56) | C6-app-repair · cron: posts-updater-job → scheduled jobs | redis txn in this path. Trace result and any stored effects at the fault boundary. | Highlights, flair and queues repaired | If cell evidence is missing |
| B · `src/server/data/updaterData.ts:queueUpdates` (L64) | C6-app-repair · cron: posts-updater-job → scheduled jobs | redis write in this path. Trace result and any stored effects at the fault boundary. | Highlights, flair and queues repaired | If cell evidence is missing |
| A · `src/server/core/scheduledPostDisplacement.ts:createScheduledPostDisplacementJob` (L122) | C6-scheduled-post-displacement · cron: posts-updater-job → scheduled jobs | reddit api in this path. Trace result and any stored effects at the fault boundary. | Goal re-pinned after displacement | If cell evidence is missing |
| B · `src/server/triggers/scheduler.ts:appAccountHealthAllowsPermissionWork` (L203) | C6-app-account-health · cron gates, creation preflight | scheduler entry in this path. Trace result and any stored effects at the fault boundary. | Permission work allowed or paused with a notice | If cell evidence is missing |
| A · `src/server/core/appAccountRecovery.ts:scheduleAppAccountRecovery` (L156) | C6-app-account-recovery · runJob: app-account-recovery-job | job queue in this path. Trace result and any stored effects at the fault boundary. | Moderator invite restored or a capped, logged retry | If cell evidence is missing |

#### Fixture and mock boundary

- **Harness / mock boundary** Stub Moderation, Listings, Flair, permissions and scheduler delivery. Keep real Redis, due worker and event route.
- **Starting state and positive control** Seed incident, repair reason and mixed highlighted inventory. Assert the listed entry reached the target boundary and captured pre-fault durable state.

#### Proven fixture

#### Injected fault

S4 private permission fault after a check starts; compare S7, restored permissions and missing moderator payload.

#### Regression and guard cases

Seed incident, repair reason and mixed highlighted inventory. Verify real repin versus already-pinned, one restoration event, retry after truncated check and no removal of ambiguous/moderator highlights.

For each suspected contract, run the caller probe on the baseline. Capture passes as **already holds**. Keep passing guards for ordinary success, legitimate skips and shipped compatibility behavior. Re-run the exact injection after the fix and on replay.

#### Stored state

Seed incident, repair reason and mixed highlighted inventory. Verify real repin versus already-pinned, one restoration event, retry after truncated check and no removal of ambiguous/moderator highlights.

Where the caller only renders or logs, assert that unrelated persisted or external state stays intact during failure and replay.

#### Fix scope (if the regression fails)

Health/account recovery, then displacement, mod action and repair context. Carry repair reason and target from the stored job.

- **Part A files** `src/server/triggers/modAction.ts`, `src/server/core/raceConditions.test.ts`, `src/server/core/highlightReconciliation.ts`, `src/server/core/highlightReconciliation.test.ts`, `src/server/utils/communityHighlights.test.ts`, `src/server/core/goalHealth.ts`, `src/server/core/goalHealth.test.ts`, `src/server/core/appAccountHealth.ts`, `src/server/core/appAccountHealth.test.ts`, `src/server/data/appAccountHealthRetry.ts`, `src/server/core/appAccountRecovery.ts`, `src/server/core/appAccountRecovery.test.ts`, `src/server/routes/internalSystem.ts`, `src/server/core/scheduledPostDisplacement.ts`, `src/server/core/scheduledPostDisplacement.test.ts`, `src/server/core/appRepair.ts`, `src/server/core/appRepair.test.ts`, `src/server/jobs/runner.test.ts`. Estimate 18 listed files plus focused caller tests and audit evidence, with up to 1,300 changed lines in this part.
- **Part B files** `src/server/core/onboardingLifecycle.ts`, `src/server/core/onboardingLifecycle.test.ts`, `src/server/core/goalDiscovery.ts`, `src/server/core/highlightReconciliation.test.ts`, `src/server/utils/communityHighlights.test.ts`, `src/server/utils/communityHighlights.ts`, `src/server/jobs/scheduled.ts`, `src/server/core/appRepair.test.ts`, `src/server/jobs/runner.test.ts`, `src/server/data/updaterData.ts`, `src/server/triggers/scheduler.ts`, `src/server/triggers/scheduler.test.ts`, `src/server/core/appAccountHealth.test.ts`. Estimate 13 listed files plus focused caller tests and audit evidence, with up to 1,300 changed lines in this part.
- **Parallel eligibility** Serial after the preceding sweep and ordered parts.

#### Open decisions

Choose missing-goal remedy, missing-moderator evidence, notices policy and how to fit #227 under the diagnostic field cap.

#### Review evidence (paste in the PR)

- [ ] Baseline positive control and failure output, then post-fix regression, guard and replay output.
- [ ] Stored state, external side effects and diagnostic assertions anchored at the named entries.
- [ ] Any already-holds disposition and precise harness limitations.
- [ ] `npm run verify`, applicable audit validation and PR CI.

#### Audit scope

- `C6-app-account-health` `3.07`, `3.09`, `4.02`, `4.07`, `5.02`, `5.03`, `5.04`, `5.08`, `5.10`, `6.05`, `6.06`, `6.08`, `7.02`, `7.03`, `7.04`, `7.05`, `7.06`, `7.07`, `8.01`, `8.02`, `8.04`, `8.05`, `8.07`, `8.08`, `9.03`, `9.05`, `9.06`, `10.05`, `12.01`, `12.04`, `13.01`, `13.02`, `13.03`, `13.05`, `13.06`, `13.09`.
- `C6-app-account-recovery` `1.08`, `3.06`, `3.07`, `3.09`, `4.01`, `4.02`, `4.03`, `4.07`, `4.10`, `5.01`, `5.03`, `5.04`, `5.08`, `5.10`, `6.05`, `6.06`, `6.08`, `7.02`, `7.05`, `7.09`, `8.01`, `8.02`, `8.03`, `8.04`, `8.07`, `9.03`, `9.05`, `9.06`, `12.01`, `12.04`, `13.01`, `13.02`, `13.03`, `13.05`, `13.06`, `13.09`.
- `C6-app-repair` `1.08`, `4.04`, `4.05`, `4.07`, `4.10`, `5.03`, `5.04`, `5.09`, `5.10`, `7.02`, `7.03`, `7.05`, `8.04`, `8.05`, `8.07`, `9.03`, `10.06`, `10.07`, `10.10`, `12.04`, `13.05`.
- `C6-goal-health` `3.05`, `4.04`, `4.07`, `4.10`, `5.03`, `5.04`, `5.10`, `6.05`, `6.07`, `7.02`, `7.06`, `7.08`, `7.09`, `8.01`, `8.04`, `8.05`, `8.07`, `8.08`, `9.06`, `9.07`, `9.08`, `10.01`, `10.02`, `10.04`, `10.05`, `10.07`, `10.09`, `13.01`, `13.02`, `13.06`, `13.08`.
- `C6-highlight-reconciliation` `1.04`, `1.08`, `3.05`, `3.06`, `4.06`, `4.07`, `4.10`, `5.01`, `5.02`, `5.03`, `5.04`, `5.05`, `5.07`, `5.09`, `5.10`, `6.03`, `6.04`, `7.02`, `7.03`, `7.05`, `7.07`, `8.04`, `8.05`, `9.03`, `9.08`, `10.08`, `12.04`, `13.02`, `13.05`, `13.09`.
- `C6-mod-action` `1.05`, `3.06`, `3.08`, `4.02`, `4.10`, `5.01`, `5.03`, `5.04`, `5.08`, `5.10`, `6.05`, `6.08`, `10.05`.
- `C6-scheduled-post-displacement` `1.05`, `3.06`, `3.07`, `3.08`, `4.02`, `4.04`, `4.10`, `5.01`, `5.03`, `5.04`, `5.06`, `5.07`, `5.10`, `6.06`, `7.05`, `7.06`, `7.08`, `8.04`, `8.05`, `8.06`, `8.07`, `8.08`, `9.05`, `10.05`, `10.06`, `10.09`, `12.03`, `12.04`, `13.02`, `13.03`, `13.05`, `13.08`.

Apply the test, output and problem changes independently. Supply shared-cell evidence to the final owner. For a removed branch, document why the cell became inapplicable. Supporting helper tests require caller evidence before claiming coverage.

### 09. Subscriber actions and data erasure (L)

Complete subscriber writes and erasure consistently across identity failures and replay.

Depends on safe transactions, job retry and diagnostics; retention precedes data deletion.

#### Source

- **Issue / record** [R-S3-02](records/R-S3-02.md), [R-S5-01](records/R-S5-01.md), [R-S5-03](records/R-S5-03.md), [R-S9-02](records/R-S9-02.md), [R-S9-04](records/R-S9-04.md), [R-S9-05](records/R-S9-05.md), [R-S9-16](records/R-S9-16.md), [R-W2-03](records/R-W2-03.md)
- **Issue disposition** Supplies evidence for closure by the owners below. Partly closes #238, #241, #247.
- **Crosswalk row** [Pilot results](crosswalk-pilot.md#pilot-results).
- **Baseline commit** `8f982d8` for verification of sites. Refresh before running the implementation probe.
- **Audit cells** 146 distinct. **Tests** 101 mandatory upgrades (21 no test, 80 partial), 45 covered cells to verify. **Output** 14 ○ and 30 ◐. **Problems** 0 confirmed and 33 suspected.

#### Entry point

<!-- prettier-ignore -->
| File:function at HEAD | Entry point | Today | Expected | Probe first? |
| --- | --- | --- | --- | --- |
| A · `devvit.json:triggers` R-S3-02 | click: Join button / menu: Erase Another User's Data → form / menu: Remove My Own Data → form | The app stores subscriber user IDs and usernames (subscriber stats, status, username index, recent-subscriber display and order) with no expiry. It registers no account-deletion trigger, and the installed 0.15.x devvit.json schema doesn't offer one. These records are removed only when a moderator or the user asks for erasure. | Complete subscriber writes and erasure consistently across identity failures and replay. | Yes |
| A · `src/server/data/subscriberTracking.ts:persistAcceptedSubscriberTracking` (L217) R-S3-02 | click: Join button | The app stores subscriber user IDs and usernames (subscriber stats, status, username index, recent-subscriber display and order) with no expiry. It registers no account-deletion trigger, and the installed 0.15.x devvit.json schema doesn't offer one. These records are removed only when a moderator or the user asks for erasure. | Complete subscriber writes and erasure consistently across identity failures and replay. | Yes |
| A · `src/server/data/subscriberTracking.ts:persistAcceptedSubscriberTracking` (L217) R-S5-01 | click: Join button / click: Tiny join button | Every subscriber the app has ever tracked keeps entries in subscriber_stats, subscriber_stats_by_user_id, subscriber_status_by_user_id and the username-to-user-id index, plus the recent-subscriber index by username. None has a TTL; they are removed only when someone asks for erasure. | Complete subscriber writes and erasure consistently across identity failures and replay. | Yes |
| A · `src/server/data/subGoalData.ts:addRecentSubscriberPostIndex` (L201) R-S5-01 | click: Join button / click: Tiny join button / menu: Erase Another User's Data → form / menu: Remove My Own Data → form | Every subscriber the app has ever tracked keeps entries in subscriber_stats, subscriber_stats_by_user_id, subscriber_status_by_user_id and the username-to-user-id index, plus the recent-subscriber index by username. None has a TTL; they are removed only when someone asks for erasure. | Complete subscriber writes and erasure consistently across identity failures and replay. | Yes |
| A · `src/server/data/appAccountHealthRetry.ts:scheduleAppAccountHealthRetry` (L26) R-S5-03 | cron gates, creation preflight / menu: Erase Another User's Data → form / menu: Remove My Own Data → form / click: Join button | Several data modules have no test file of their own, and three are not imported by any test at all. | For each untested module, a test that writes a record, reads it back, and checks that a malformed stored value is reported rather than silently treated as absent. | Baseline evidence check |
| A · `src/server/data/recentSubscriberErasure.ts:eraseSubscriberOrdersById` (L29) R-S5-03 | menu: Erase Another User's Data → form / menu: Remove My Own Data → form | Several data modules have no test file of their own, and three are not imported by any test at all. | For each untested module, a test that writes a record, reads it back, and checks that a malformed stored value is reported rather than silently treated as absent. | Baseline evidence check |
| A · `src/server/data/recentSubscriberOrder.ts:parseRecentSubscriberOrder` (L23) R-S5-03 | cron gates, creation preflight / menu: Erase Another User's Data → form / menu: Remove My Own Data → form / click: Join button | Several data modules have no test file of their own, and three are not imported by any test at all. | For each untested module, a test that writes a record, reads it back, and checks that a malformed stored value is reported rather than silently treated as absent. | Baseline evidence check |
| A · `src/server/data/recentSubscriberOrder.ts:parseRecentSubscriberOrder` (L23) R-S9-02 | click: Join button | The parser already warns once on corrupt JSON or shape at HEAD; malformed data is still treated as absent. | Keep the silent path for a missing value; log a warn (without user data) when a value exists but can't be parsed. | Baseline evidence check |
| A · `src/server/routes/internalUi.eraseData.ts:registerEraseDataFormRoute` (L102) R-S9-04 | menu: Erase Another User's Data → form | ID erasure now logs a skipped username cleanup. Success semantics and residual stored data still need a probe. | An erase-success response requires confirmation that all the user's stores were cleared. | Yes |
| A · `src/server/data/subGoalData.ts:eraseFromRecentSubscribers` (L1248) R-S9-04 | menu: Erase Another User's Data → form | ID erasure now logs a skipped username cleanup. Success semantics and residual stored data still need a probe. | An erase-success response requires confirmation that all the user's stores were cleared. | Yes |
| A · `src/server/data/subscriberStats.ts:untrackSubscriberById` (L157) R-S9-04 | menu: Erase Another User's Data → form | ID erasure now logs a skipped username cleanup. Success semantics and residual stored data still need a probe. | An erase-success response requires confirmation that all the user's stores were cleared. | Yes |
| A · `src/server/routes/internalUi.eraseData.ts:registerEraseMyDataFormRoute` (L217) R-S9-05 | menu: Remove My Own Data → form | Self-erasure logs the failed identity lookup but can still report success. | Confirm cleanup across all stores before success; report partial on failed identity evidence. | Yes |
| A · `src/server/data/sourcePostDeletion.ts:parseIntent` (L37) R-S9-16 | cron: posts-updater-job → scheduled jobs / menu: Delete This Goal → form / click: Join button / cron: posts-updater-job / client after a lost subscribe response / mod action / deletion cleanup / click: Tiny join button | Some invalid readers already warn once, including recent orders and crosspost/deletion/acceptance data. Absence semantics and recurring reports need checking. | Keep returning undefined, but log a warn (no user data) when a value exists and fails validation, naming the record type and which check failed. | Baseline evidence check |
| A · `src/server/data/subscriberTracking.ts:decodePendingUsernameOwnership` (L93) R-S9-16 | cron: posts-updater-job → scheduled jobs / menu: Delete This Goal → form / click: Join button / cron: posts-updater-job / client after a lost subscribe response / mod action / deletion cleanup / click: Tiny join button | Some invalid readers already warn once, including recent orders and crosspost/deletion/acceptance data. Absence semantics and recurring reports need checking. | Keep returning undefined, but log a warn (no user data) when a value exists and fails validation, naming the record type and which check failed. | Baseline evidence check |
| A · `src/server/data/subscriptionAttempt.ts:hasAcceptanceEvidenceShape` (L75) R-S9-16 | cron: posts-updater-job → scheduled jobs / menu: Delete This Goal → form / click: Join button / cron: posts-updater-job / client after a lost subscribe response / mod action / deletion cleanup / click: Tiny join button | Some invalid readers already warn once, including recent orders and crosspost/deletion/acceptance data. Absence semantics and recurring reports need checking. | Keep returning undefined, but log a warn (no user data) when a value exists and fails validation, naming the record type and which check failed. | Baseline evidence check |
| B · `src/server/data/crosspostData.ts:getCrosspostDeletionMarker` (L464) R-S9-16 | cron: posts-updater-job → scheduled jobs / menu: Delete This Goal → form / click: Join button / cron: posts-updater-job / client after a lost subscribe response / mod action / deletion cleanup / click: Tiny join button | Some invalid readers already warn once, including recent orders and crosspost/deletion/acceptance data. Absence semantics and recurring reports need checking. | Keep returning undefined, but log a warn (no user data) when a value exists and fails validation, naming the record type and which check failed. | Baseline evidence check |
| B · `src/server/data/ctaActivity.ts:recordCtaClick` (L147) R-W2-03 | click: CTA button | recordCtaClick returns without counting when the viewer identity is missing, the viewer already has a slot today, or anonymous slots are used up (ctaActivity.ts:153, :179, :182). The route still answers ok and prints nothing, so a count that stops rising can't be explained from logs. | Return the reason from recordCtaClick and log info cta_click_not_counted {reason} (sampled or once per post and day). | Baseline evidence check |
| B · `src/client/app/hooks/useGoalAppSubscription.ts:useGoalAppSubscription` (L16) | C2-join-goal · click: Join button | internal in this path. Trace result and any stored effects at the fault boundary. | Reddit subscription + Redis tracking + UI shows joined only after confirmation | If cell evidence is missing |
| B · `src/client/hooks/subGoal/subscriptionRequests.ts:requestSubscribeJson` (L43) | C2-join-goal · click: Join button | client request in this path. Trace result and any stored effects at the fault boundary. | Reddit subscription + Redis tracking + UI shows joined only after confirmation | If cell evidence is missing |
| B · `src/server/routes/public/subscribe.ts:registerSubscribeRoutes` (L46) | C2-join-goal · click: Join button | trigger entry in this path. Trace result and any stored effects at the fault boundary. | Reddit subscription + Redis tracking + UI shows joined only after confirmation | If cell evidence is missing |
| B · `src/client/subscribe-only/useTinySubscription.ts:useTinySubscription` (L16) | C2-join-tiny · click: Tiny join button | client request in this path. Trace result and any stored effects at the fault boundary. | Reddit subscription + tracking + Tiny confirmation | If cell evidence is missing |
| B · `src/client/hooks/subGoal/subscriptionRequests.ts:reconcileSubscriptionStatus` (L222) | C2-subscription-reconcile · client after a lost subscribe response | client request in this path. Trace result and any stored effects at the fault boundary. | UI shows the confirmed join state | If cell evidence is missing |
| A · `src/server/data/subscriptionAttempt.ts:getSubscriptionAcceptanceEvidence` (L96) | C2-subscription-reconcile · client after a lost subscribe response | redis read in this path. Trace result and any stored effects at the fault boundary. | UI shows the confirmed join state | If cell evidence is missing |
| B · `src/client/hooks/subGoal/useSubGoalRealtime.ts:useSubGoalRealtime` (L14) | C2-realtime-updates · server realtime publish after a join | realtime in this path. Trace result and any stored effects at the fault boundary. | UI state: other viewers see the new count | If cell evidence is missing |
| B · `src/client/app/components/AfterSubscribeButton.tsx:AfterSubscribeButton` (L120) | C2-after-subscribe-target · click: post-join action | client request in this path. Trace result and any stored effects at the fault boundary. | Navigation to the right destination or a fallback | If cell evidence is missing |
| B · `src/server/routes/public/afterSubscribeTarget.ts:registerAfterSubscribeTargetRoutes` (L30) | C2-after-subscribe-target · click: post-join action | trigger entry in this path. Trace result and any stored effects at the fault boundary. | Navigation to the right destination or a fallback | If cell evidence is missing |
| B · `src/client/app/components/afterSubscribeTargetValidation.ts:isAfterSubscribeTargetResponse` (L6) | C2-after-subscribe-target · click: post-join action | parse validate in this path. Trace result and any stored effects at the fault boundary. | Navigation to the right destination or a fallback | If cell evidence is missing |
| C · `src/client/app/hooks/useGoalPageActions.ts:useGoalPageActions` (L54) | C2-cta-click · click: CTA button | client request in this path. Trace result and any stored effects at the fault boundary. | Redis click record + navigation | If cell evidence is missing |
| C · `src/server/routes/public/ctaClick.ts:registerCtaClickRoutes` (L10) | C2-cta-click · click: CTA button | trigger entry in this path. Trace result and any stored effects at the fault boundary. | Redis click record + navigation | If cell evidence is missing |
| C · `src/client/app/hooks/useNotificationSettings.ts:useNotificationSettings` (L25) | C2-notification-settings · click: notification switch | client request in this path. Trace result and any stored effects at the fault boundary. | Devvit notification opt-in state + UI | If cell evidence is missing |
| C · `src/server/routes/public/notificationSettings.ts:registerNotificationSettingsRoutes` (L12) | C2-notification-settings · click: notification switch | trigger entry in this path. Trace result and any stored effects at the fault boundary. | Devvit notification opt-in state + UI | If cell evidence is missing |
| C · `src/server/triggers/scheduler.ts:runMaintenanceMigrations` (L366) | C2-tracking-repair · cron: posts-updater-job | scheduler entry in this path. Trace result and any stored effects at the fault boundary. | Redis tracking consistent with accepted joins | If cell evidence is missing |
| A · `src/server/data/subscriberTracking.ts:processSubscriberTrackingRepairs` (L699) | C2-tracking-repair · cron: posts-updater-job | scheduled action in this path. Trace result and any stored effects at the fault boundary. | Redis tracking consistent with accepted joins | If cell evidence is missing |
| A · `src/server/routes/internalUi.eraseData.ts:registerEraseDataRoutes` (L23) | C2-erase-other-user · menu: Erase Another User's Data → form | trigger entry in this path. Trace result and any stored effects at the fault boundary. | User's data removed from Redis + moderator toast | If cell evidence is missing |
| A · `src/server/data/subscriberTracking.ts:findPendingSubscriberUserIdByUsername` (L969) | C2-erase-other-user · menu: Erase Another User's Data → form | redis read in this path. Trace result and any stored effects at the fault boundary. | User's data removed from Redis + moderator toast | If cell evidence is missing |

#### Fixture and mock boundary

- **Harness / mock boundary** Real routes and Redis; stub identity and realtime delivery. Installed schema lacks account deletion delivery.
- **Starting state and positive control** Seed stats, username/ID indexes, order fields and fences; demonstrate original join and cleanup. Assert the listed entry reached the target boundary and captured pre-fault durable state.

#### Proven fixture

#### Injected fault

S7 from identity lookup during erasure or join replay, plus malformed persisted values.

#### Regression and guard cases

Seed stats, username/ID indexes, order fields and fences; demonstrate original join and cleanup. Failed lookup cannot produce full-success erasure, delete other data or resurrect a subscriber on retry.

For each suspected contract, run the caller probe on the baseline. Capture passes as **already holds**. Keep passing guards for ordinary success, legitimate skips and shipped compatibility behavior. Re-run the exact injection after the fix and on replay.

#### Stored state

Seed stats, username/ID indexes, order fields and fences; demonstrate original join and cleanup. Failed lookup cannot produce full-success erasure, delete other data or resurrect a subscriber on retry.

Where the caller only renders or logs, assert that unrelated persisted or external state stays intact during failure and replay.

#### Fix scope (if the regression fails)

Tracking and repair, then both erasure entry points and parser round trips, then CTA/settings/live state. Check parser behavior at each owning path.

- **Part A files** `devvit.json`, `src/server/data/subscriberTracking.ts`, `src/server/data/subscriberTracking.test.ts`, `src/server/triggers/scheduler.test.ts`, `src/server/routes/internalUi.eraseData.test.ts`, `src/server/data/subGoalData.ts`, `src/server/data/appAccountHealthRetry.ts`, `src/server/data/recentSubscriberErasure.ts`, `src/server/data/recentSubscriberOrder.ts`, `src/server/data/recentSubscriberOrder.test.ts`, `src/server/routes/internalUi.eraseData.ts`, `src/server/data/subscriberStats.ts`, `src/server/data/subscriberStats.test.ts`, `src/server/data/sourcePostDeletion.ts`, `src/server/data/subscriptionAttempt.ts`, `src/server/data/subscriptionAttempt.test.ts`, `src/client/hooks/useSubGoal.test.tsx`. Estimate 17 listed files plus focused caller tests and audit evidence, with up to 1,300 changed lines in this part.
- **Part B files** `src/server/data/crosspostData.ts`, `src/server/data/crosspostData.test.ts`, `src/server/data/ctaActivity.ts`, `src/server/data/ctaActivity.test.ts`, `src/client/app/hooks/useGoalAppSubscription.ts`, `src/server/routes/publicApi.test.ts`, `src/server/data/subscriberTracking.test.ts`, `src/client/hooks/subGoal/subscriptionRequests.ts`, `src/server/data/subscriptionAttempt.test.ts`, `src/client/hooks/useSubGoal.test.tsx`, `src/server/routes/public/subscribe.ts`, `src/client/subscribe-only/useTinySubscription.ts`, `src/client/subscribe-only/SubscribeOnlyApp.test.tsx`, `src/client/hooks/subGoal/useSubGoalRealtime.ts`, `src/client/app/components/AfterSubscribeButton.tsx`, `src/client/app/components/AfterSubscribeButton.test.tsx`, `src/client/app/components/afterSubscribeTargetValidation.test.ts`, `src/server/routes/public/afterSubscribeTarget.ts`, `src/client/app/components/afterSubscribeTargetValidation.ts`. Estimate 19 listed files plus focused caller tests and audit evidence, with up to 1,300 changed lines in this part.
- **Part C files** `src/client/app/hooks/useGoalPageActions.ts`, `src/server/routes/public/ctaClick.ts`, `src/server/data/ctaActivity.test.ts`, `src/server/routes/publicApi.test.ts`, `src/client/app/hooks/useNotificationSettings.ts`, `src/client/app/hooks/useNotificationSettings.test.tsx`, `src/client/app/pages/NotificationSettingsPage.test.tsx`, `src/server/routes/public/notificationSettings.ts`, `src/server/triggers/scheduler.ts`, `src/server/triggers/scheduler.test.ts`, `src/server/data/subscriberTracking.test.ts`. Estimate 11 listed files plus focused caller tests and audit evidence, with up to 1,300 changed lines in this part.
- **Parallel eligibility** Serial after the preceding sweep and ordered parts.

#### Open decisions

What retention policy applies to stored usernames and IDs? What does the UI report on incomplete erasure?

#### Review evidence (paste in the PR)

- [ ] Baseline positive control and failure output, then post-fix regression, guard and replay output.
- [ ] Stored state, external side effects and diagnostic assertions anchored at the named entries.
- [ ] Any already-holds disposition and precise harness limitations.
- [ ] `npm run verify`, applicable audit validation and PR CI.

#### Audit scope

- `C2-after-subscribe-target` `5.03`, `5.10`.
- `C2-cta-click` `4.02`, `4.03`, `5.01`, `5.02`, `5.03`, `5.04`, `5.08`, `5.09`, `5.10`, `9.08`, `10.08`, `13.03`.
- `C2-erase-my-data` `1.06`, `3.05`, `4.09`, `5.01`, `5.02`, `5.03`, `5.04`, `5.06`, `5.07`, `5.09`, `5.10`, `6.06`, `6.07`, `9.02`, `9.08`, `12.01`, `12.03`, `12.07`, `13.06`.
- `C2-erase-other-user` `1.06`, `1.08`, `4.09`, `5.01`, `5.02`, `5.03`, `5.04`, `5.06`, `5.07`, `5.09`, `5.10`, `6.06`, `6.07`, `9.08`, `12.01`, `12.03`, `12.07`, `13.06`.
- `C2-join-goal` `1.04`, `1.08`, `3.05`, `4.02`, `5.01`, `5.03`, `5.04`, `5.06`, `5.07`, `5.08`, `5.09`, `5.10`, `9.03`, `12.01`, `12.03`, `12.07`, `13.03`.
- `C2-join-tiny` `1.04`, `1.08`, `4.02`, `5.01`, `5.03`, `5.04`, `5.06`, `5.07`, `5.08`, `5.09`, `5.10`, `9.03`, `12.07`, `13.03`.
- `C2-realtime-updates` `5.08`.
- `C2-subscription-reconcile` `1.04`, `1.08`, `4.02`, `5.01`, `5.02`, `5.03`, `5.04`, `5.09`, `5.10`, `9.03`.
- `C2-tracking-repair` `1.04`, `1.08`, `3.07`, `3.09`, `4.02`, `5.01`, `5.02`, `5.03`, `5.04`, `5.06`, `5.08`, `5.09`, `5.10`, `7.03`, `7.05`, `7.09`, `8.01`, `8.02`, `8.04`, `8.07`, `9.03`, `12.01`, `12.03`, `12.04`, `13.01`.
- `C6-app-account-health` `1.08`, `5.01`, `5.06`, `5.09`.
- `C6-delete-goal` `1.04`, `1.08`, `4.02`, `5.01`, `5.09`.
- `C6-deletion-verification` `1.04`, `1.08`, `4.02`, `5.01`, `5.09`, `9.03`, `13.03`.
- `C6-goal-health` `1.04`, `1.08`, `4.02`, `5.01`, `5.09`, `9.03`, `13.03`.
- `C7-moderation-mirror` `1.04`, `1.08`, `5.01`, `5.09`, `13.03`.

Apply the test, output and problem changes independently. Supply shared-cell evidence to the final owner. For a removed branch, document why the cell became inapplicable. Supporting helper tests require caller evidence before claiming coverage.

### 10. Manual creation and submission recovery (M)

Recover ambiguous manual submissions and report the actual recovered post kind.

After leases, deadlines and post confirmation so the retry and marker scan can use them.

#### Source

- **Issue / record** [R-S9-06](records/R-S9-06.md), [R-W4-03](records/R-W4-03.md), [R-W4-04](records/R-W4-04.md), [R-W4-05](records/R-W4-05.md)
- **Issue disposition** Closes #208 under the conditions in the issue table. Partly closes #249.
- **Crosswalk row** [Pilot results](crosswalk-pilot.md#pilot-results).
- **Baseline commit** `8f982d8` for verification of sites. Refresh before running the implementation probe.
- **Audit cells** 89 distinct. **Tests** 57 mandatory upgrades (3 no test, 54 partial), 32 covered cells to verify. **Output** 11 ○ and 10 ◐. **Problems** 2 confirmed and 24 suspected.

#### Entry point

<!-- prettier-ignore -->
| File:function at HEAD | Entry point | Today | Expected | Probe first? |
| --- | --- | --- | --- | --- |
| `src/server/routes/internalUi.createGoal.ts:respondToMissingFollowUpDraft` (L758) R-S9-06 | form: *FollowUpForm / creation retry / cron | When a follow-up form's draft has expired but the creation is recovered as complete, the success toast always uses the 'goal' label. | Use the recovered post's kind (goal, Tiny, Action Button) for the toast label, as the normal path does. | Recheck then regression |
| `src/server/jobs/submissionReconciliation.ts:reconcileAmbiguousSubmissionUnderLock` (L15) R-W4-03 | creation retry / cron | Every reconciliation outcome surfaces as SubscriberGoalCreationOutcomeUnknownError. The route logs create_goal_failed with only the translated message, so reconciliationStatus, attempts and nextAt are lost (internalUi.createGoal.ts:505). Reaching exhausted (:48, :221) has no line of its own. findSubmissionMarkerMatch returns nothing for several matches or a match older than the newest 100 posts (:226-255), the same as no match. A successful adoption prints nothing. | info goal_creation_reconciliation {status, attempts, nextAt, matches}; warn goal_creation_reconciliation_exhausted {attempts}; info goal_creation_submission_adopted {postId}. | Baseline evidence check |
| `src/server/jobs/submissionReconciliation.ts:findSubmissionMarkerMatch` (L226) R-W4-03 | creation retry / cron | Every reconciliation outcome surfaces as SubscriberGoalCreationOutcomeUnknownError. The route logs create_goal_failed with only the translated message, so reconciliationStatus, attempts and nextAt are lost (internalUi.createGoal.ts:505). Reaching exhausted (:48, :221) has no line of its own. findSubmissionMarkerMatch returns nothing for several matches or a match older than the newest 100 posts (:226-255), the same as no match. A successful adoption prints nothing. | info goal_creation_reconciliation {status, attempts, nextAt, matches}; warn goal_creation_reconciliation_exhausted {attempts}; info goal_creation_submission_adopted {postId}. | Baseline evidence check |
| `src/server/routes/internalUi.createGoal.ts:submitCreateGoalFollowUp` (L439) R-W4-03 | creation retry / cron | Every reconciliation outcome surfaces as SubscriberGoalCreationOutcomeUnknownError. The route logs create_goal_failed with only the translated message, so reconciliationStatus, attempts and nextAt are lost (internalUi.createGoal.ts:505). Reaching exhausted (:48, :221) has no line of its own. findSubmissionMarkerMatch returns nothing for several matches or a match older than the newest 100 posts (:226-255), the same as no match. A successful adoption prints nothing. | info goal_creation_reconciliation {status, attempts, nextAt, matches}; warn goal_creation_reconciliation_exhausted {attempts}; info goal_creation_submission_adopted {postId}. | Baseline evidence check |
| `src/server/core/createSubscriberGoal.ts:recoverUncertainSubmission` (L586) R-W4-04 | form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm / form: *FollowUpForm / creation retry / cron | When the submit response is lost, the operation is saved as submission_unknown and reconciled only when the moderator resubmits the same draft (createSubscriberGoal.ts:591). Drafts expire after 30 minutes (createGoalDraft.ts:18), but reconciliation waits 1, 5, 15, 30, 60 and 120 minutes (subscriberGoalCreationModel.ts:119). After expiry, recoverSubscriberGoalCreation only reports unknown (:305) and goal health reads only auto-next and onboarding operations (goalHealth.ts:620). A post Reddit did create stays live and unregistered. | Index manual submission_unknown operations and reconcile them from a background job on the existing schedule, or extend the draft for unresolved attempts. | Yes |
| `src/server/routes/internalUi.createGoal.ts:respondToMissingFollowUpDraft` (L758) R-W4-04 | form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm / form: *FollowUpForm / creation retry / cron | When the submit response is lost, the operation is saved as submission_unknown and reconciled only when the moderator resubmits the same draft (createSubscriberGoal.ts:591). Drafts expire after 30 minutes (createGoalDraft.ts:18), but reconciliation waits 1, 5, 15, 30, 60 and 120 minutes (subscriberGoalCreationModel.ts:119). After expiry, recoverSubscriberGoalCreation only reports unknown (:305) and goal health reads only auto-next and onboarding operations (goalHealth.ts:620). A post Reddit did create stays live and unregistered. | Index manual submission_unknown operations and reconcile them from a background job on the existing schedule, or extend the draft for unresolved attempts. | Yes |
| `src/server/jobs/submissionReconciliation.ts:reconcileAmbiguousSubmissionUnderLock` (L15) R-W4-04 | creation retry / cron | When the submit response is lost, the operation is saved as submission_unknown and reconciled only when the moderator resubmits the same draft (createSubscriberGoal.ts:591). Drafts expire after 30 minutes (createGoalDraft.ts:18), but reconciliation waits 1, 5, 15, 30, 60 and 120 minutes (subscriberGoalCreationModel.ts:119). After expiry, recoverSubscriberGoalCreation only reports unknown (:305) and goal health reads only auto-next and onboarding operations (goalHealth.ts:620). A post Reddit did create stays live and unregistered. | Index manual submission_unknown operations and reconcile them from a background job on the existing schedule, or extend the draft for unresolved attempts. | Yes |
| `src/server/routes/internalUi.createGoal.ts:registerCreateGoalMenuRoute` (L150) R-W4-05 | menu: Create a New Goal / Create an Action Button | registerCreateGoalMenuRoute saves the setup draft only when context.userId is set (internalUi.createGoal.ts:158). Without it the setup form still opens, and the next submit reports the form expired. No line records the skipped draft. | info create_goal_setup_skipped {reason: missing_user}; or return the login-required toast at menu open. | Baseline evidence check |
| `src/server/routes/internalUi.createGoal.ts:registerCreateGoalRoutes` (L72) | C4-create-menu-setup · menu: Create a New Goal / Create an Action Button | trigger entry in this path. Trace result and any stored effects at the fault boundary. | Details form shown with a saved draft | If cell evidence is missing |
| `src/server/routes/internalUi.createGoalForms.ts:buildCreateGoalSetupForm` (L34) | C4-create-menu-setup · menu: Create a New Goal / Create an Action Button | internal in this path. Trace result and any stored effects at the fault boundary. | Details form shown with a saved draft | If cell evidence is missing |
| `src/server/routes/internalUi.createGoal.ts:submitCreateGoalSetup` (L187) | C4-create-menu-setup · menu: Create a New Goal / Create an Action Button | parse validate in this path. Trace result and any stored effects at the fault boundary. | Details form shown with a saved draft | If cell evidence is missing |
| `src/server/utils/developerCommands.ts:parseDeveloperCommands` (L46) | C4-create-classic · form: createSubscriberGoalForm | parse validate in this path. Trace result and any stored effects at the fault boundary. | Reddit post + Redis registration + highlight + toast | If cell evidence is missing |
| `src/server/core/createSubscriberGoal.ts:createSubscriberGoal` (L328) | C4-create-classic · form: createSubscriberGoalForm | internal in this path. Trace result and any stored effects at the fault boundary. | Reddit post + Redis registration + highlight + toast | If cell evidence is missing |
| `src/server/routes/internalUi.createGoalForms.ts:buildCreateGoalFollowUpForm` (L252) | C4-create-follow-up · form: *FollowUpForm | internal in this path. Trace result and any stored effects at the fault boundary. | Corrected submission or clear error | If cell evidence is missing |
| `src/server/routes/internalUi.createGoalFields.ts:readCreationAttemptCallback` (L13) | C4-create-follow-up · form: *FollowUpForm | parse validate in this path. Trace result and any stored effects at the fault boundary. | Corrected submission or clear error | If cell evidence is missing |
| `src/server/core/createSubscriberGoal.ts:recoverSubscriberGoalCreation` (L261) | C4-submission-recovery · creation retry / cron | redis read in this path. Trace result and any stored effects at the fault boundary. | Exactly one post registered, or a logged exhausted state | If cell evidence is missing |

#### Fixture and mock boundary

- **Harness / mock boundary** Real form route, Redis state and marker matcher; stub SDK Listings, approval, current user and Flair.
- **Starting state and positive control** Seed draft and operation. Assert the listed entry reached the target boundary and captured pre-fault durable state.

#### Proven fixture

#### Injected fault

S7 on submit response after a marked post was created.

#### Regression and guard cases

Seed draft and operation. Prove one submit was attempted, then expire the draft and adopt unique post. Multiple matches and exhaustion must remain visible. Replay makes no duplicate.

For each suspected contract, run the caller probe on the baseline. Capture passes as **already holds**. Keep passing guards for ordinary success, legitimate skips and shipped compatibility behavior. Re-run the exact injection after the fix and on replay.

#### Stored state

Seed draft and operation. Prove one submit was attempted, then expire the draft and adopt unique post. Multiple matches and exhaustion must remain visible. Replay makes no duplicate.

Where the caller only renders or logs, assert that unrelated persisted or external state stays intact during failure and replay.

#### Fix scope (if the regression fails)

Menu, follow-up and submission recovery. Keep marker scan bounded and case-cover Classic, Tiny and Action Button.

- **Files for conflict checks** `src/server/routes/internalUi.createGoal.ts`, `src/server/routes/internalUi.color-theme.test.ts`, `src/server/data/createGoalDraft.test.ts`, `src/server/jobs/submissionReconciliation.ts`, `src/server/core/createSubscriberGoal.ts`, `src/server/core/createSubscriberGoal.test.ts`, `src/server/core/faultInjection.test.ts`, `src/server/routes/internalUi.createGoalForms.ts`, `src/server/utils/developerCommands.ts`, `src/server/utils/developerCommands.test.ts`, `src/server/routes/internalUi.createGoalFields.ts`. Estimate 11 listed files plus focused caller tests and audit evidence, with up to 1,000 changed lines in this part.
- **Parallel eligibility** Serial after the preceding sweep and ordered parts.

#### Open decisions

Use a durable operation index or extend unresolved draft lifetime? Decide conflicting matches and missing-user behavior.

#### Review evidence (paste in the PR)

- [ ] Baseline positive control and failure output, then post-fix regression, guard and replay output.
- [ ] Stored state, external side effects and diagnostic assertions anchored at the named entries.
- [ ] Any already-holds disposition and precise harness limitations.
- [ ] `npm run verify`, applicable audit validation and PR CI.

#### Audit scope

- `C4-create-classic` `5.01`, `5.03`, `5.04`, `5.07`, `5.08`, `5.10`, `6.05`, `6.06`, `9.04`, `9.05`, `9.06`, `13.08`, `13.09`.
- `C4-create-cta` `5.01`, `5.03`, `5.04`, `5.10`, `6.05`, `6.06`, `9.04`, `9.05`, `9.06`, `13.08`, `13.09`.
- `C4-create-follow-up` `5.01`, `5.10`, `6.05`, `6.06`, `9.04`, `9.05`, `9.06`, `9.08`, `13.08`, `13.09`.
- `C4-create-menu-setup` `3.09`, `4.05`, `5.01`, `5.04`, `5.10`, `12.01`, `13.01`.
- `C4-create-tiny` `5.01`, `5.03`, `5.04`, `5.10`, `6.05`, `6.06`, `9.04`, `9.05`, `9.06`, `13.08`, `13.09`.
- `C4-submission-recovery` `1.05`, `3.07`, `4.01`, `4.02`, `4.04`, `4.09`, `5.01`, `5.03`, `5.04`, `5.07`, `5.09`, `5.10`, `6.05`, `6.06`, `7.02`, `7.03`, `7.04`, `7.05`, `7.06`, `7.08`, `8.01`, `8.02`, `8.04`, `8.07`, `9.04`, `9.05`, `9.06`, `9.08`, `10.02`, `12.01`, `12.04`, `13.01`, `13.03`, `13.05`, `13.06`, `13.08`, `13.09`.

Apply the test, output and problem changes independently. Supply shared-cell evidence to the final owner. For a removed branch, document why the cell became inapplicable. Supporting helper tests require caller evidence before claiming coverage.

### 11. Hub delivery and moderation (M)

Keep hub delivery state, wiki cursors and moderation order until the mirror outcome is known.

After shared classifiers, retry limits and unknown duplicate scan handling.

#### Source

- **Issue / record** [R-W7-01](records/R-W7-01.md), [R-W7-03](records/R-W7-03.md), [R-W7-04](records/R-W7-04.md), [R-W7-05](records/R-W7-05.md), [R-W7-06](records/R-W7-06.md), [R-W7-07](records/R-W7-07.md)
- **Issue disposition** Supplies evidence for closure by the owners below. Partly closes #205, #248.
- **Crosswalk row** [Pilot results](crosswalk-pilot.md#pilot-results).
- **Baseline commit** `8f982d8` for verification of sites. Refresh before running the implementation probe.
- **Audit cells** 99 distinct. **Tests** 93 mandatory upgrades (7 no test, 86 partial), 6 covered cells to verify. **Output** 7 ○ and 9 ◐. **Problems** 1 confirmed and 14 suspected.

#### Entry point

<!-- prettier-ignore -->
| File:function at HEAD | Entry point | Today | Expected | Probe first? |
| --- | --- | --- | --- | --- |
| `src/server/crosspost/pending.ts:scheduleRetry` (L689) R-W7-01 | cron: posts-updater-job | scheduleRetry removes any pending entry once its retry window (default 24 h from firstSeenMs) has passed, including entries in crosspost_reconciliation_pending that hold a createdCrosspostId. The hub crosspost then stays live with no source-to-hub mapping, so moderation mirroring and deletion replay can't find it. | Keep reconciliation entries (createdCrosspostId set) past the window, or write the mapping before dropping, and log error crosspost_reconciliation_abandoned with crosspostId and attempt count. | Yes |
| `src/server/crosspost/pending.ts:reconcilePendingCrosspost` (L423) R-W7-01 | cron: posts-updater-job | scheduleRetry removes any pending entry once its retry window (default 24 h from firstSeenMs) has passed, including entries in crosspost_reconciliation_pending that hold a createdCrosspostId. The hub crosspost then stays live with no source-to-hub mapping, so moderation mirroring and deletion replay can't find it. | Keep reconciliation entries (createdCrosspostId set) past the window, or write the mapping before dropping, and log error crosspost_reconciliation_abandoned with crosspostId and attempt count. | Yes |
| `src/server/crosspost/pending.ts:shouldProcessPendingRevision` (L296) R-W7-03 | cron: posts-updater-job / cron in the hub installation | shouldProcessPendingRevision's deletion-marker branch (:308-331) removes or hands off a pending crosspost with no line. summary.status is set only from wiki reads (ingestion.ts:156-162), so crosspost_retry_degraded never fires when every create fails. crosspost_attempt_failed lines carry no attempt count or first-seen time; the attempt number is only on the separate info line (:772). | info crosspost_attempt_skipped {reason: deletion_marker_pending}; add attemptCount and firstSeenMs to crosspost_attempt_failed; set status partial when crosspostsFailed > 0. | Baseline evidence check |
| `src/server/crosspost/ingestion.ts:updateFromWikis` (L75) R-W7-03 | cron in the hub installation | shouldProcessPendingRevision's deletion-marker branch (:308-331) removes or hands off a pending crosspost with no line. summary.status is set only from wiki reads (ingestion.ts:156-162), so crosspost_retry_degraded never fires when every create fails. crosspost_attempt_failed lines carry no attempt count or first-seen time; the attempt number is only on the separate info line (:772). | info crosspost_attempt_skipped {reason: deletion_marker_pending}; add attemptCount and firstSeenMs to crosspost_attempt_failed; set status partial when crosspostsFailed > 0. | Baseline evidence check |
| `src/server/crosspost/pending.ts:processPendingCrosspost` (L167) R-W7-03 | cron: posts-updater-job / cron in the hub installation | shouldProcessPendingRevision's deletion-marker branch (:308-331) removes or hands off a pending crosspost with no line. summary.status is set only from wiki reads (ingestion.ts:156-162), so crosspost_retry_degraded never fires when every create fails. crosspost_attempt_failed lines carry no attempt count or first-seen time; the attempt number is only on the separate info line (:772). | info crosspost_attempt_skipped {reason: deletion_marker_pending}; add attemptCount and firstSeenMs to crosspost_attempt_failed; set status partial when crosspostsFailed > 0. | Baseline evidence check |
| `src/server/utils/redditUtils.ts:safeGetWikiPageRevisions` (L74) R-W7-04 | cron in the hub installation / mod action / deletion cleanup | safeGetWikiPageRevisions reads one page of WIKI_REVISION_FETCH_LIMIT = 100 revisions. If more than 100 dispatch revisions land on a hub wiki page between authority runs (or while dispatch is disabled, locked or failing), the older ones are never seen, and no line says the oldest fetched revision was unprocessed. | Page with the listing cursor until a processed revision is reached (bounded per run), or log warn crosspost_revision_gap {page, oldestFetchedRevisionId} when the oldest fetched revision is unprocessed. | Yes |
| `src/server/crosspost/wikiRevisions.ts:getNewPosts` (L31) R-W7-04 | cron in the hub installation / mod action / deletion cleanup | safeGetWikiPageRevisions reads one page of WIKI_REVISION_FETCH_LIMIT = 100 revisions. If more than 100 dispatch revisions land on a hub wiki page between authority runs (or while dispatch is disabled, locked or failing), the older ones are never seen, and no line says the oldest fetched revision was unprocessed. | Page with the listing cursor until a processed revision is reached (bounded per run), or log warn crosspost_revision_gap {page, oldestFetchedRevisionId} when the oldest fetched revision is unprocessed. | Yes |
| `src/server/crosspost/wikiRevisions.ts:getNewPostActions` (L113) R-W7-04 | cron in the hub installation / mod action / deletion cleanup | safeGetWikiPageRevisions reads one page of WIKI_REVISION_FETCH_LIMIT = 100 revisions. If more than 100 dispatch revisions land on a hub wiki page between authority runs (or while dispatch is disabled, locked or failing), the older ones are never seen, and no line says the oldest fetched revision was unprocessed. | Page with the listing cursor until a processed revision is reached (bounded per run), or log warn crosspost_revision_gap {page, oldestFetchedRevisionId} when the oldest fetched revision is unprocessed. | Yes |
| `src/server/crosspost/wikiRevisions.ts:getNewPosts` (L31) R-W7-05 | cron in the hub installation / mod action / deletion cleanup | getNewPosts and getNewPostActions stop at the first 100 revisions and print nothing when the oldest one fetched is still unprocessed, so a backlog that overflows the page is invisible. | warn crosspost_revision_gap {page, oldestFetchedRevisionId, fetched} with a repeat count when the oldest fetched revision is unprocessed. | Baseline evidence check |
| `src/server/crosspost/wikiRevisions.ts:getNewPostActions` (L113) R-W7-05 | cron in the hub installation / mod action / deletion cleanup | getNewPosts and getNewPostActions stop at the first 100 revisions and print nothing when the oldest one fetched is still unprocessed, so a backlog that overflows the page is invisible. | warn crosspost_revision_gap {page, oldestFetchedRevisionId, fetched} with a repeat count when the oldest fetched revision is unprocessed. | Baseline evidence check |
| `src/server/crosspost/moderation.ts:mirrorPostAction` (L17) R-W7-06 | mod action / deletion cleanup | mirrorPostAction reads only the source-to-hub mapping. When a hub crosspost exists but its mapping is still pending (crosspost_reconciliation_pending with createdCrosspostId), a remove action finds no mapping, is marked processed (:48-67), and never runs again. Reconciliation later saves the mapping, and the hub crosspost stays live for a removed goal. | Before marking a missing-mapping action done, check the pending store for a createdCrosspostId for that source, and defer (leave unprocessed) while one exists. | Yes |
| `src/server/crosspost/pending.ts:reconcilePendingCrosspost` (L423) R-W7-06 | mod action / deletion cleanup | mirrorPostAction reads only the source-to-hub mapping. When a hub crosspost exists but its mapping is still pending (crosspost_reconciliation_pending with createdCrosspostId), a remove action finds no mapping, is marked processed (:48-67), and never runs again. Reconciliation later saves the mapping, and the hub crosspost stays live for a removed goal. | Before marking a missing-mapping action done, check the pending store for a createdCrosspostId for that source, and defer (leave unprocessed) while one exists. | Yes |
| `src/server/crosspost/moderation.ts:mirrorPostAction` (L17) R-W7-07 | mod action / deletion cleanup | A remove or approve with no mapping is marked processed with info crosspost_attempt_skipped plus a console.info line (:52, :58), hidden by a warn filter. A transient mirror failure logs error crosspost_attempt_failed (:143) every run with no attempt count or first-seen time. | warn for action_*_missing_mapping; add attemptCount and firstSeenMs to action_*_mirror_failed (cron rule). | Baseline evidence check |
| `src/server/triggers/scheduler.ts:runCrosspostDispatch` (L311) | C7-crosspost-dispatch · cron: posts-updater-job | scheduler entry in this path. Trace result and any stored effects at the fault boundary. | Crosspost created and mapped once | If cell evidence is missing |
| `src/server/crosspost/dispatch.ts:processCrosspostDispatchQueue` (L72) | C7-crosspost-dispatch · cron: posts-updater-job | scheduled action in this path. Trace result and any stored effects at the fault boundary. | Crosspost created and mapped once | If cell evidence is missing |
| `src/server/crosspost/pending.ts:processPendingCrossposts` (L147) | C7-crosspost-dispatch · cron: posts-updater-job | reddit api in this path. Trace result and any stored effects at the fault boundary. | Crosspost created and mapped once | If cell evidence is missing |
| `src/server/data/crosspostData.ts:upsertPendingCrosspost` (L297) | C7-crosspost-ingestion · cron in the hub installation | redis write in this path. Trace result and any stored effects at the fault boundary. | Requests validated and queued | If cell evidence is missing |

#### Fixture and mock boundary

- **Harness / mock boundary** Real dispatch, ingestion and Redis; stub Wiki listings/cursors, crosspost and Moderation.
- **Starting state and positive control** Seed revisions, pending crosspost and action, tombstone and indexes; assert mirror exists when mapping fails. Assert the listed entry reached the target boundary and captured pre-fault durable state.

#### Proven fixture

#### Injected fault

S3 during mapping persistence after an acknowledged crosspost; companion full Wiki page and moderation action before mapping.

#### Regression and guard cases

Seed revisions, pending crosspost and action, tombstone and indexes; assert mirror exists when mapping fails. Replay once without clearing the only mirror reference or skipping earlier work.

For each suspected contract, run the caller probe on the baseline. Capture passes as **already holds**. Keep passing guards for ordinary success, legitimate skips and shipped compatibility behavior. Re-run the exact injection after the fix and on replay.

#### Stored state

Seed revisions, pending crosspost and action, tombstone and indexes; assert mirror exists when mapping fails. Replay once without clearing the only mirror reference or skipping earlier work.

Where the caller only renders or logs, assert that unrelated persisted or external state stays intact during failure and replay.

#### Fix scope (if the regression fails)

Pending and action replay, then Wiki cursor/gap behavior and retained tombstone policy.

- **Files for conflict checks** `src/server/crosspost/pending.ts`, `src/server/crosspost/pending.missing-source.test.ts`, `src/server/crosspost/bookkeeping.test.ts`, `src/server/crosspost/ingestion.ts`, `src/server/utils/redditUtils.ts`, `src/server/utils/redditUtils.test.ts`, `src/server/crosspost/wikiRevisions.ts`, `src/server/crosspost/moderation.ts`, `src/server/triggers/scheduler.ts`, `src/server/triggers/scheduler.test.ts`, `src/server/crosspost/dispatch.ts`, `src/server/data/crosspostData.ts`, `src/server/data/crosspostData.test.ts`, `src/server/crosspost/ingestion-guards.test.ts`. Estimate 14 listed files plus focused caller tests and audit evidence, with up to 1,000 changed lines in this part.
- **Parallel eligibility** Serial after the preceding sweep and ordered parts.

#### Open decisions

Approve bounded paging or explicit gap handling, and retention of unresolved mapping and tombstone work.

#### Review evidence (paste in the PR)

- [ ] Baseline positive control and failure output, then post-fix regression, guard and replay output.
- [ ] Stored state, external side effects and diagnostic assertions anchored at the named entries.
- [ ] Any already-holds disposition and precise harness limitations.
- [ ] `npm run verify`, applicable audit validation and PR CI.

#### Audit scope

- `C7-crosspost-dispatch` `3.05`, `3.09`, `4.02`, `4.07`, `5.01`, `5.03`, `5.04`, `5.07`, `5.08`, `5.09`, `5.10`, `6.06`, `6.08`, `7.02`, `7.03`, `7.04`, `7.05`, `7.06`, `7.09`, `8.01`, `8.04`, `8.05`, `8.06`, `8.07`, `8.08`, `9.03`, `9.05`, `9.08`, `10.04`, `10.06`, `10.07`, `12.01`, `12.04`, `13.03`, `13.06`, `13.07`, `13.08`.
- `C7-crosspost-ingestion` `1.04`, `1.06`, `1.08`, `4.02`, `4.04`, `5.01`, `5.02`, `5.03`, `5.04`, `5.07`, `5.08`, `5.09`, `5.10`, `6.07`, `6.08`, `7.02`, `7.03`, `7.04`, `7.05`, `7.06`, `7.07`, `7.09`, `8.04`, `8.05`, `8.06`, `9.03`, `9.07`, `9.08`, `10.01`, `10.02`, `10.06`, `10.08`, `12.04`, `13.02`, `13.03`, `13.06`, `13.07`, `13.08`.
- `C7-moderation-mirror` `3.05`, `4.02`, `5.02`, `5.03`, `5.07`, `5.10`, `6.06`, `6.07`, `6.08`, `7.02`, `7.03`, `7.05`, `8.04`, `9.03`, `9.05`, `9.06`, `9.07`, `9.08`, `10.02`, `12.04`, `13.05`, `13.06`, `13.07`, `13.08`.

Apply the test, output and problem changes independently. Supply shared-cell evidence to the final owner. For a removed branch, document why the cell became inapplicable. Supporting helper tests require caller evidence before claiming coverage.

### 12. Milestone deliveries (M)

Recover missed deliveries from durable campaign state and report batch and recovery outcomes.

After proof of transaction, eligibility and scheduled outcomes contracts.

#### Source

- **Issue / record** [R-W7-08](records/R-W7-08.md), [R-W7-09](records/R-W7-09.md), [R-W7-10](records/R-W7-10.md)
- **Issue disposition** Supplies evidence for closure by the owners below. Partly closes #248.
- **Crosswalk row** [Pilot results](crosswalk-pilot.md#pilot-results).
- **Baseline commit** `8f982d8` for verification of sites. Refresh before running the implementation probe.
- **Audit cells** 117 distinct. **Tests** 85 mandatory upgrades (17 no test, 68 partial), 32 covered cells to verify. **Output** 40 ○ and 6 ◐. **Problems** 0 confirmed and 12 suspected.

#### Entry point

<!-- prettier-ignore -->
| File:function at HEAD | Entry point | Today | Expected | Probe first? |
| --- | --- | --- | --- | --- |
| `src/server/data/subGoalData.ts:checkCompletionStatusUnderLease` (L867) R-W7-08 | goal milestone reached | markGoalCompleted saves completedTime, then calls maybeScheduleMilestoneNotification. If runJob throws (including the 60-calls-per-minute limit), the error is logged as milestone_notification_schedule_failed and the campaign is lost; nothing re-schedules it. | Before enabling delivery, queue the campaign in Redis (or the due-job queue) atomically with completion and let recovery schedule it. | Yes |
| `src/server/core/milestoneNotifications.ts:maybeScheduleMilestoneNotification` (L361) R-W7-08 | goal milestone reached | markGoalCompleted saves completedTime, then calls maybeScheduleMilestoneNotification. If runJob throws (including the 60-calls-per-minute limit), the error is logged as milestone_notification_schedule_failed and the campaign is lost; nothing re-schedules it. | Before enabling delivery, queue the campaign in Redis (or the due-job queue) atomically with completion and let recovery schedule it. | Yes |
| `src/server/routes/internalSystem.ts:registerMilestoneNotificationJobRoute` (L244) R-W7-09 | runJob: milestone-notification-job / cron: posts-updater-job | processMilestoneNotificationBatch returns processed, duplicate, unresolved, expired, ineligible or campaign_cap results, and the route sends them as JSON with no line. 400, 409 and 410 returns print nothing, and scheduler routes get no [timing] line. recoverMilestoneNotificationContinuations builds {due, scheduled, failed, expired} and the job discards it. terminalRecovery ends a continuation silently, and milestone_notification_recovery_failed carries no attempt count. | info milestone_notification_batch {status, recipients, successCount, failureCount} (warn when failureCount > 0 or status unresolved); warn on 409/410; info milestone_notification_recovery_summary; add recoveryAttempts to the recovery warn. | Baseline evidence check |
| `src/server/core/milestoneNotifications.ts:processMilestoneNotificationBatch` (L418) R-W7-09 | runJob: milestone-notification-job | processMilestoneNotificationBatch returns processed, duplicate, unresolved, expired, ineligible or campaign_cap results, and the route sends them as JSON with no line. 400, 409 and 410 returns print nothing, and scheduler routes get no [timing] line. recoverMilestoneNotificationContinuations builds {due, scheduled, failed, expired} and the job discards it. terminalRecovery ends a continuation silently, and milestone_notification_recovery_failed carries no attempt count. | info milestone_notification_batch {status, recipients, successCount, failureCount} (warn when failureCount > 0 or status unresolved); warn on 409/410; info milestone_notification_recovery_summary; add recoveryAttempts to the recovery warn. | Baseline evidence check |
| `src/server/core/milestoneNotifications.ts:recoverMilestoneNotificationContinuations` (L850) R-W7-09 | cron: posts-updater-job | processMilestoneNotificationBatch returns processed, duplicate, unresolved, expired, ineligible or campaign_cap results, and the route sends them as JSON with no line. 400, 409 and 410 returns print nothing, and scheduler routes get no [timing] line. recoverMilestoneNotificationContinuations builds {due, scheduled, failed, expired} and the job discards it. terminalRecovery ends a continuation silently, and milestone_notification_recovery_failed carries no attempt count. | info milestone_notification_batch {status, recipients, successCount, failureCount} (warn when failureCount > 0 or status unresolved); warn on 409/410; info milestone_notification_recovery_summary; add recoveryAttempts to the recovery warn. | Baseline evidence check |
| `src/server/core/milestoneNotifications.ts:terminalRecovery` (L981) R-W7-09 | runJob: milestone-notification-job / cron: posts-updater-job | processMilestoneNotificationBatch returns processed, duplicate, unresolved, expired, ineligible or campaign_cap results, and the route sends them as JSON with no line. 400, 409 and 410 returns print nothing, and scheduler routes get no [timing] line. recoverMilestoneNotificationContinuations builds {due, scheduled, failed, expired} and the job discards it. terminalRecovery ends a continuation silently, and milestone_notification_recovery_failed carries no attempt count. | info milestone_notification_batch {status, recipients, successCount, failureCount} (warn when failureCount > 0 or status unresolved); warn on 409/410; info milestone_notification_recovery_summary; add recoveryAttempts to the recovery warn. | Baseline evidence check |
| `src/server/data/subGoalData.ts:checkCompletionStatusUnderLease` (L867) R-W7-10 | goal milestone reached | A scheduled campaign prints no line, and a completion on a non-link id (:929) skips scheduling silently. Only suppression (info) and runJob failure (warn) are logged. | info milestone_notification_scheduled {postId, completedTime}; info milestone_notification_suppressed {reason: invalid_post_id}. | Baseline evidence check |
| `src/server/core/milestoneNotifications.ts:maybeScheduleMilestoneNotification` (L361) R-W7-10 | goal milestone reached | A scheduled campaign prints no line, and a completion on a non-link id (:929) skips scheduling silently. Only suppression (info) and runJob failure (warn) are logged. | info milestone_notification_scheduled {postId, completedTime}; info milestone_notification_suppressed {reason: invalid_post_id}. | Baseline evidence check |
| `src/server/routes/internalSystem.ts:registerInternalSystemRoutes` (L23) | C7-milestone-batch · runJob: milestone-notification-job | scheduler entry in this path. Trace result and any stored effects at the fault boundary. | Notifications sent within daily limits; continuation scheduled | If cell evidence is missing |
| `src/server/jobs/milestoneNotificationRecovery.ts:dispatchMilestoneNotificationRecovery` (L87) | C7-milestone-recovery · cron: posts-updater-job | scheduled action in this path. Trace result and any stored effects at the fault boundary. | Continuations rescheduled or exhausted with a log | If cell evidence is missing |

#### Fixture and mock boundary

- **Harness / mock boundary** Real Redis and route; stub scheduler acceptance, notifications and delivery. Hosted job delivery remains external evidence.
- **Starting state and positive control** Seed completed goal, due campaign, recipients and continuation. Assert the listed entry reached the target boundary and captured pre-fault durable state.

#### Proven fixture

#### Injected fault

S7 from scheduler.runJob after campaign persistence, with missing delivery and stale goal evidence variants.

#### Regression and guard cases

Seed completed goal, due campaign, recipients and continuation. Prove failed scheduling is durable and retryable; never notify twice on replay under approved policy.

For each suspected contract, run the caller probe on the baseline. Capture passes as **already holds**. Keep passing guards for ordinary success, legitimate skips and shipped compatibility behavior. Re-run the exact injection after the fix and on replay.

#### Stored state

Seed completed goal, due campaign, recipients and continuation. Prove failed scheduling is durable and retryable; never notify twice on replay under approved policy.

Where the caller only renders or logs, assert that unrelated persisted or external state stays intact during failure and replay.

#### Fix scope (if the regression fails)

Completion tail, campaign, batch route and recovery worker.

- **Files for conflict checks** `src/server/data/subGoalData.ts`, `src/server/core/milestoneNotifications.ts`, `src/server/core/milestoneNotifications.test.ts`, `src/server/routes/internalSystem.ts`, `src/server/routes/internalSystem.notifications.test.ts`, `src/server/jobs/milestoneNotificationRecovery.ts`, `src/server/core/milestoneNotifications.recovery.test.ts`. Estimate 7 listed files plus focused caller tests and audit evidence, with up to 1,000 changed lines in this part.
- **Parallel eligibility** Serial after the preceding sweep and ordered parts.

#### Open decisions

What evidence permits replay after ambiguous notification acceptance?

#### Review evidence (paste in the PR)

- [ ] Baseline positive control and failure output, then post-fix regression, guard and replay output.
- [ ] Stored state, external side effects and diagnostic assertions anchored at the named entries.
- [ ] Any already-holds disposition and precise harness limitations.
- [ ] `npm run verify`, applicable audit validation and PR CI.

#### Audit scope

- `C7-milestone-batch` `1.03`, `1.05`, `1.08`, `3.07`, `3.09`, `4.01`, `4.02`, `4.03`, `4.04`, `4.09`, `4.10`, `5.01`, `5.02`, `5.03`, `5.04`, `5.08`, `5.10`, `6.05`, `6.06`, `7.03`, `7.04`, `7.05`, `7.06`, `7.09`, `8.01`, `8.02`, `8.03`, `8.04`, `8.05`, `8.07`, `8.08`, `9.05`, `9.06`, `9.08`, `10.01`, `10.08`, `10.10`, `12.01`, `12.04`, `12.06`, `13.01`, `13.03`, `13.05`, `13.06`, `13.09`.
- `C7-milestone-recovery` `1.03`, `1.08`, `3.07`, `4.01`, `4.02`, `4.03`, `4.04`, `4.06`, `4.09`, `4.10`, `5.01`, `5.03`, `5.04`, `5.08`, `5.10`, `6.05`, `6.06`, `7.04`, `7.05`, `7.06`, `7.09`, `8.01`, `8.02`, `8.03`, `8.04`, `8.05`, `8.07`, `9.05`, `9.06`, `9.08`, `10.02`, `10.08`, `12.01`, `12.04`, `12.06`, `13.01`, `13.03`, `13.05`, `13.06`, `13.09`.
- `C7-milestone-schedule` `1.06`, `3.07`, `4.04`, `5.01`, `5.02`, `5.03`, `5.04`, `5.08`, `5.10`, `6.05`, `6.07`, `7.02`, `7.03`, `7.05`, `7.06`, `7.08`, `7.09`, `8.01`, `8.02`, `8.04`, `8.07`, `9.06`, `9.07`, `10.08`, `12.01`, `12.04`, `12.06`, `13.01`, `13.03`, `13.06`, `13.08`, `13.09`.

Apply the test, output and problem changes independently. Supply shared-cell evidence to the final owner. For a removed branch, document why the cell became inapplicable. Supporting helper tests require caller evidence before claiming coverage.

### 13. Post views and refresh (M)

Make startup errors and stale views visible while preserving usable state.

After diagnostic transport, so browser state does not add its own reporter.

#### Source

- **Issue / record** [R-S9-13](records/R-S9-13.md), [R-S9-14](records/R-S9-14.md), [R-W1-01](records/R-W1-01.md), [R-W1-02](records/R-W1-02.md)
- **Issue disposition** Supplies evidence for closure by the owners below. Partly closes #250.
- **Crosswalk row** [Pilot results](crosswalk-pilot.md#pilot-results).
- **Baseline commit** `8f982d8` for verification of sites. Refresh before running the implementation probe.
- **Audit cells** 40 distinct. **Tests** 30 mandatory upgrades (7 no test, 23 partial), 10 covered cells to verify. **Output** 1 ○ and 17 ◐. **Problems** 0 confirmed and 20 suspected.

#### Entry point

<!-- prettier-ignore -->
| File:function at HEAD | Entry point | Today | Expected | Probe first? |
| --- | --- | --- | --- | --- |
| `src/client/hooks/subGoal/useSubGoalRefresh.ts:scheduleNext` (L72) R-S9-13 | client timer / visibility change | useSubGoalRefresh backs off exponentially on failure (up to 15 minutes between attempts) and keeps the last state on screen. Nothing tells the viewer the numbers are stale, and the failure is logged only to the browser console. | Make startup errors and stale views visible while preserving usable state. | Yes |
| `src/client/hooks/subGoal/useSubGoalRefresh.ts:useSubGoalRefresh` (L16) R-S9-13 | client timer / visibility change | useSubGoalRefresh backs off exponentially on failure (up to 15 minutes between attempts) and keeps the last state on screen. Nothing tells the viewer the numbers are stale, and the failure is logged only to the browser console. | Make startup errors and stale views visible while preserving usable state. | Yes |
| `src/client/hooks/subGoal/useSubGoalLoading.ts:useSubGoalLoading` (L30) R-S9-14 | client startup (app.html) | useSubGoalLoading turns request failures into an error state, but if runInit throws unexpectedly, the outer catch only logs to the browser console. loading stays true and no error is set, so the skeleton never goes away. | Make startup errors and stale views visible while preserving usable state. | Yes |
| `src/server/routes/public/init.ts:handleInit` (L31) R-W1-01 | client startup (app.html) | handleInit gathers six lookups with Promise.allSettled and then rethrows any rejection (:122-141). The subreddit icon (getSubredditStyles via cache, redditUtils.ts:62) and the username fallback (state.ts:148) are optional, yet their failure returns 503 and the post shows an error instead of loading. | Treat icon and user-context failures as degraded: log warn init_optional_lookup_failed {phase} and continue with the default icon and a null user. | Yes |
| `src/server/utils/redditUtils.ts:getSubredditIcon` (L47) R-W1-01 | client startup (app.html) | handleInit gathers six lookups with Promise.allSettled and then rethrows any rejection (:122-141). The subreddit icon (getSubredditStyles via cache, redditUtils.ts:62) and the username fallback (state.ts:148) are optional, yet their failure returns 503 and the post shows an error instead of loading. | Treat icon and user-context failures as degraded: log warn init_optional_lookup_failed {phase} and continue with the default icon and a null user. | Yes |
| `src/server/routes/public/state.ts:loadCurrentUser` (L103) R-W1-01 | client startup (app.html) | handleInit gathers six lookups with Promise.allSettled and then rethrows any rejection (:122-141). The subreddit icon (getSubredditStyles via cache, redditUtils.ts:62) and the username fallback (state.ts:148) are optional, yet their failure returns 503 and the post shows an error instead of loading. | Treat icon and user-context failures as degraded: log warn init_optional_lookup_failed {phase} and continue with the default icon and a null user. | Yes |
| `src/server/routes/public/refresh.ts:registerRefreshRoutes` (L23) R-W1-02 | client timer / visibility change | GET /api/refresh logs only failures (:102). Refreshes are not covered by the [timing] line (requestErrorBoundary.ts:82), so logs can't show whether open posts are polling, how often, or how long refresh takes. | A sampled info refresh_served {ms, postKind} (for example 1 in 100), or a per-minute counter in Redis surfaced by the posts-updater summary. | Baseline evidence check |
| `src/server/utils/requestErrorBoundary.ts:userActionTimingLogger` (L78) R-W1-02 | client timer / visibility change | GET /api/refresh logs only failures (:102). Refreshes are not covered by the [timing] line (requestErrorBoundary.ts:82), so logs can't show whether open posts are polling, how often, or how long refresh takes. | A sampled info refresh_served {ms, postKind} (for example 1 in 100), or a per-minute counter in Redis surfaced by the posts-updater summary. | Baseline evidence check |
| `src/client/utils/fetchWithRetry.ts:requestJsonWithRetry` (L394) | C1-init-goal-view · client startup (app.html) | client request in this path. Trace result and any stored effects at the fault boundary. | UI state: the goal page renders with correct counts, or a visible error | If cell evidence is missing |
| `src/server/routes/public/state.ts:buildCtaOnlyState` (L320) | C1-init-cta-view · client startup (app.html, CTA post kind) | redis read in this path. Trace result and any stored effects at the fault boundary. | UI state: the action button renders with its destination | If cell evidence is missing |
| `src/server/routes/public/state.ts:buildState` (L157) | C1-refresh · client timer / visibility change | redis read in this path. Trace result and any stored effects at the fault boundary. | UI state: counts and completion state update, or a stale-state notice | If cell evidence is missing |
| `src/server/utils/subredditDisplayName.ts:validateSubredditDisplayName` (L3) | C1-display-name · init/refresh state build | parse validate in this path. Trace result and any stored effects at the fault boundary. | Redis cache + UI header text | If cell evidence is missing |
| `src/server/data/subredditDisplayNameData.ts:ensureSavedSubredditDisplayName` (L22) | C1-display-name · init/refresh state build | redis write in this path. Trace result and any stored effects at the fault boundary. | Redis cache + UI header text | If cell evidence is missing |

#### Fixture and mock boundary

- **Harness / mock boundary** React entry bundles, fake time and actual validation; stub transport, optional Reddit APIs and client runtime hooks.
- **Starting state and positive control** Seed prior good state; observe request/render, fallback optional fields or leave loading with visible error. Assert the listed entry reached the target boundary and captured pre-fault durable state.

#### Proven fixture

#### Injected fault

S9 503/429 or HTML gateway body; companion S7 from optional Reddit lookup.

#### Regression and guard cases

Seed prior good state; observe request/render, fallback optional fields or leave loading with visible error. Stale clears only after valid refresh; replay writes no bad data.

For each suspected contract, run the caller probe on the baseline. Capture passes as **already holds**. Keep passing guards for ordinary success, legitimate skips and shipped compatibility behavior. Re-run the exact injection after the fix and on replay.

#### Stored state

Seed prior good state; observe request/render, fallback optional fields or leave loading with visible error. Stale clears only after valid refresh; replay writes no bad data.

Where the caller only renders or logs, assert that unrelated persisted or external state stays intact during failure and replay.

#### Fix scope (if the regression fails)

Init and refresh routes, state builder, loading/refresh hooks and view tests.

- **Files for conflict checks** `src/client/hooks/subGoal/useSubGoalRefresh.ts`, `src/client/hooks/subGoal/useSubGoalLoading.ts`, `src/server/routes/public/init.ts`, `src/server/utils/redditUtils.ts`, `src/server/utils/redditUtils.test.ts`, `src/server/routes/public/state.ts`, `src/client/app/App.test.tsx`, `src/server/routes/publicApi.test.ts`, `src/client/hooks/useSubGoal.test.tsx`, `src/server/routes/public/refresh.ts`, `src/server/utils/requestErrorBoundary.ts`, `src/server/utils/requestErrorBoundary.test.ts`, `src/client/utils/fetchWithRetry.ts`, `src/client/utils/fetchWithRetry.test.ts`, `src/server/utils/subredditDisplayName.ts`, `src/server/utils/subredditDisplayName.test.ts`, `src/server/data/subredditDisplayNameData.test.ts`, `src/server/data/subredditDisplayNameData.ts`. Estimate 18 listed files plus focused caller tests and audit evidence, with up to 1,000 changed lines in this part.
- **Parallel eligibility** Serial after the preceding sweep and ordered parts.

#### Open decisions

Decide visible stale state and success sampling.

#### Review evidence (paste in the PR)

- [ ] Baseline positive control and failure output, then post-fix regression, guard and replay output.
- [ ] Stored state, external side effects and diagnostic assertions anchored at the named entries.
- [ ] Any already-holds disposition and precise harness limitations.
- [ ] `npm run verify`, applicable audit validation and PR CI.

#### Audit scope

- `C1-display-name` `5.01`, `5.05`, `5.09`, `5.10`.
- `C1-init-cta-view` `5.02`, `5.03`, `5.04`, `5.10`, `6.01`, `9.07`, `11.03`, `13.04`.
- `C1-init-goal-view` `1.03`, `5.02`, `5.03`, `5.04`, `5.10`, `6.01`, `9.02`, `9.07`, `10.08`, `11.03`, `13.04`.
- `C1-init-tiny-view` `5.02`, `5.03`, `5.04`, `5.10`, `6.01`, `9.07`, `11.03`, `13.04`.
- `C1-refresh` `5.03`, `5.04`, `5.10`, `6.05`, `9.03`, `10.09`, `11.04`, `13.04`, `13.09`.

Apply the test, output and problem changes independently. Supply shared-cell evidence to the final owner. For a removed branch, document why the cell became inapplicable. Supporting helper tests require caller evidence before claiming coverage.

### 14. Statistics integrity (M)

Preserve consistent counters and observable telemetry across handoff failures.

Follows subscriber writes and scheduler reporting, then completes narrower statistics paths.

#### Source

- **Issue / record** [R-S7-05](records/R-S7-05.md), [R-S7-08](records/R-S7-08.md), [R-W3-01](records/R-W3-01.md)
- **Issue disposition** Closes #251 under the conditions in the issue table.
- **Crosswalk row** [Pilot results](crosswalk-pilot.md#pilot-results).
- **Baseline commit** `8f982d8` for verification of sites. Refresh before running the implementation probe.
- **Audit cells** 66 distinct. **Tests** 49 mandatory upgrades (6 no test, 43 partial), 17 covered cells to verify. **Output** 6 ○ and 6 ◐. **Problems** 0 confirmed and 16 suspected.

#### Entry point

<!-- prettier-ignore -->
| File:function at HEAD | Entry point | Today | Expected | Probe first? |
| --- | --- | --- | --- | --- |
| `src/server/data/statisticsAnalytics.ts:increment` (L138) R-S7-05 | client page load / click / server: accepted subscribe | increment() runs hIncrBy for every field in parallel, then sets the expiry. If one increment fails, the others still count, and the expiry may not be refreshed. | Preserve consistent counters and observable telemetry across handoff failures. | Yes |
| `src/server/analytics/goalJourneyAnalytics.ts:recordServerSubscribeSuccess` (L18) R-S7-08 | client interactions / click: Join button | After a successful subscribe, the server starts the journey telemetry calls with `void (async () => {...})()` and returns. Failures are caught and logged, but if the runtime stops the request after the response is sent, the work never finishes and nothing is logged. | Preserve consistent counters and observable telemetry across handoff failures. | Yes |
| `src/server/data/subscriberDailyStats.ts:observeDailySubscriberCount` (L145) R-W3-01 | cron: posts-updater-job | observeDailySubscriberCount replaces a malformed baseline with a recovery field (:162) and sets the day's baseline from whichever run lands first (:171). Neither is logged, so a late or repaired baseline (which understates 'new today') can't be seen in logs. | warn subscriber_baseline_recovered {day}; info subscriber_baseline_set {day, lateByMs} when the first observation is more than an hour after midnight. | Baseline evidence check |
| `src/server/routes/public/subscribe.ts:registerSubscribeRoutes` (L46) | C3-confirmed-join-stat · server: accepted subscribe | internal in this path. Trace result and any stored effects at the fault boundary. | Redis confirmed-join counter | If cell evidence is missing |
| `src/server/data/statisticsAnalytics.ts:recordStatisticsConfirmedJoin` (L231) | C3-confirmed-join-stat · server: accepted subscribe | redis write in this path. Trace result and any stored effects at the fault boundary. | Redis confirmed-join counter | If cell evidence is missing |
| `src/server/triggers/scheduler.ts:observeCommunityActivity` (L228) | C3-daily-baseline · cron: posts-updater-job | scheduler entry in this path. Trace result and any stored effects at the fault boundary. | Redis daily stats | If cell evidence is missing |
| `src/client/analytics/statisticsAnalytics.ts:recordStatisticsEvent` (L46) | C3-statistics-event · client page load / click | client request in this path. Trace result and any stored effects at the fault boundary. | Redis statistics counters | If cell evidence is missing |
| `src/server/routes/public/statistics.ts:registerStatisticsRoutes` (L24) | C3-statistics-event · client page load / click | trigger entry in this path. Trace result and any stored effects at the fault boundary. | Redis statistics counters | If cell evidence is missing |
| `src/server/data/statisticsAnalytics.ts:recordStatisticsLoad` (L161) | C3-statistics-event · client page load / click | redis write in this path. Trace result and any stored effects at the fault boundary. | Redis statistics counters | If cell evidence is missing |
| `src/client/app/pages/StatisticsPage.tsx:StatisticsPage` (L101) | C3-statistics-report · client: Statistics page | client request in this path. Trace result and any stored effects at the fault boundary. | UI report with real values; missing data shown as missing, not zero | If cell evidence is missing |
| `src/server/utils/statisticsAuthorization.ts:canViewCurrentSubredditStatistics` (L13) | C3-statistics-report · client: Statistics page | internal in this path. Trace result and any stored effects at the fault boundary. | UI report with real values; missing data shown as missing, not zero | If cell evidence is missing |

#### Fixture and mock boundary

- **Harness / mock boundary** Real Redis and event routes with frozen time; stub analytics sink and model request completion.
- **Starting state and positive control** Seed per-day baseline, event claim and TTL. Assert the listed entry reached the target boundary and captured pre-fault durable state.

#### Proven fixture

#### Injected fault

S7 in telemetry transport or one injected Redis counter failure after an earlier increment.

#### Regression and guard cases

Seed per-day baseline, event claim and TTL. See accepted event; all counters advance once or remain recoverable together. Show daily repair and analytics failures.

For each suspected contract, run the caller probe on the baseline. Capture passes as **already holds**. Keep passing guards for ordinary success, legitimate skips and shipped compatibility behavior. Re-run the exact injection after the fix and on replay.

#### Stored state

Seed per-day baseline, event claim and TTL. See accepted event; all counters advance once or remain recoverable together. Show daily repair and analytics failures.

Where the caller only renders or logs, assert that unrelated persisted or external state stays intact during failure and replay.

#### Fix scope (if the regression fails)

Statistics helpers, report/accepted-join caller, server/client journeys and daily baseline.

- **Files for conflict checks** `src/server/data/statisticsAnalytics.ts`, `src/server/data/statisticsAnalytics.test.ts`, `src/client/analytics/statisticsAnalytics.test.ts`, `src/server/analytics/goalJourneyAnalytics.ts`, `src/server/data/subscriberDailyStats.ts`, `src/server/data/subscriberDailyStats.test.ts`, `src/server/routes/public/subscribe.ts`, `src/server/triggers/scheduler.ts`, `src/server/triggers/scheduler.test.ts`, `src/client/analytics/statisticsAnalytics.ts`, `src/server/routes/public/statistics.ts`, `src/client/app/pages/StatisticsPage.tsx`, `src/client/app/pages/StatisticsPage.test.tsx`, `src/server/utils/statisticsAuthorization.test.ts`, `src/server/utils/statisticsAuthorization.ts`. Estimate 15 listed files plus focused caller tests and audit evidence, with up to 1,000 changed lines in this part.
- **Parallel eligibility** Sweeps 14 and 15 can prepare independent probes or fixtures in parallel. Implementation still merges in order.

#### Open decisions

Which journey telemetry deserves durable delivery versus an awaited bounded operation?

#### Review evidence (paste in the PR)

- [ ] Baseline positive control and failure output, then post-fix regression, guard and replay output.
- [ ] Stored state, external side effects and diagnostic assertions anchored at the named entries.
- [ ] Any already-holds disposition and precise harness limitations.
- [ ] `npm run verify`, applicable audit validation and PR CI.

#### Audit scope

- `C2-join-goal` `1.06`, `6.08`, `7.01`, `7.09`, `13.09`.
- `C3-confirmed-join-stat` `1.04`, `5.01`, `5.02`, `5.03`, `5.04`, `5.08`, `5.09`, `5.10`, `6.07`, `7.07`, `9.07`.
- `C3-daily-baseline` `1.08`, `3.07`, `3.09`, `4.07`, `5.01`, `5.02`, `5.03`, `5.04`, `5.07`, `5.08`, `5.10`, `6.05`, `7.03`, `7.05`, `7.06`, `7.09`, `8.01`, `8.02`, `8.04`, `8.05`, `8.07`, `9.03`, `9.06`, `12.01`, `12.03`, `12.04`, `13.03`.
- `C3-journey-analytics` `1.06`, `6.08`, `7.01`, `7.09`, `13.09`.
- `C3-statistics-event` `1.04`, `5.01`, `5.02`, `5.03`, `5.04`, `5.08`, `5.10`, `6.07`, `7.07`, `9.07`.
- `C3-statistics-report` `5.01`, `5.02`, `5.03`, `5.04`, `5.06`, `5.08`, `5.09`, `5.10`.

Apply the test, output and problem changes independently. Supply shared-cell evidence to the final owner. For a removed branch, document why the cell became inapplicable. Supporting helper tests require caller evidence before claiming coverage.

### 15. Manifest, trigger and dependency contracts (S)

Prove manifest entry points reach handlers and keep dependency automation inside the pinned platform version.

After decisions about new routes, triggers and retired jobs so endpoint contract is checked once.

#### Source

- **Issue / record** [R-S12-01](records/R-S12-01.md), [R-S3-01](records/R-S3-01.md), [R-S9-03](records/R-S9-03.md), [R-S9-09](records/R-S9-09.md), [R-W8-05](records/R-W8-05.md)
- **Issue disposition** Closes #243 under the conditions in the issue table. Partly closes #242, #244, #252.
- **Crosswalk row** [Pilot results](crosswalk-pilot.md#pilot-results).
- **Baseline commit** `8f982d8` for verification of sites. Refresh before running the implementation probe.
- **Audit cells** 40 distinct. **Tests** 29 mandatory upgrades (6 no test, 23 partial), 11 covered cells to verify. **Output** 4 ○ and 11 ◐. **Problems** 2 confirmed and 4 suspected.

#### Entry point

<!-- prettier-ignore -->
| File:function at HEAD | Entry point | Today | Expected | Probe first? |
| --- | --- | --- | --- | --- |
| `.github/dependabot.yml:npm-updates` R-S12-01 | server startup | The npm rule in .github/dependabot.yml ignores only semver-major updates. For 0.x packages, a move like 0.15.x → 0.16.0 is a semver minor, so Dependabot proposes it. It has already opened @devvit bump PRs (#18, #24, both closed). | Prove manifest entry points reach handlers and keep dependency automation inside the pinned platform version. | Recheck then regression |
| `src/server/routes.config.test.ts:module` (L76) R-S3-01 | server startup | routes.config.test.ts checks that devvit.json endpoints equal the route constants in src/shared/routes.ts. Nothing checks that each constant is actually registered on the Express router, so a manifest entry whose handler registration was dropped would still pass. | A test that builds the server's router and asserts every devvit.json endpoint (triggers, scheduler tasks, menu items, forms) has a POST handler. | Baseline evidence check |
| `src/server/index.ts:module` R-S3-01 | server startup | routes.config.test.ts checks that devvit.json endpoints equal the route constants in src/shared/routes.ts. Nothing checks that each constant is actually registered on the Express router, so a manifest entry whose handler registration was dropped would still pass. | A test that builds the server's router and asserts every devvit.json endpoint (triggers, scheduler tasks, menu items, forms) has a POST handler. | Baseline evidence check |
| `src/server/routes/internalUi.common.ts:resolveCurrentSubredditLanguage` (L14) R-S9-03 | menu: Create a New Goal / Create an Action Button / menu: Delete This Goal → form / menu: Erase Another User's Data → form / menu: Remove My Own Data → form | The fallback already logs the Reddit failure. | Keep the fallback; add an info or warn diagnostic with the error so the failure is visible. | Baseline evidence check |
| `src/server/routes/internalSystem.ts:registerPostCreateRoute` (L135) R-S9-09 | trigger: onPostCreate | Malformed post-create and invalid post identity already have diagnostics in the route and activity writer. | A warn diagnostic on the 400 branch naming the payload keys that were present (no content). | Baseline evidence check |
| `src/server/data/ctaActivity.ts:recordCommunityPostCreated` (L45) R-S9-09 | trigger: onPostCreate | Malformed post-create and invalid post identity already have diagnostics in the route and activity writer. | A warn diagnostic on the 400 branch naming the payload keys that were present (no content). | Baseline evidence check |
| `src/server/index.ts:module` (L1) R-W8-05 | server startup | If a devvit.json trigger, scheduler, menu or form endpoint has no Express handler, the platform's call gets a 404 and no app code runs. The only trace is the platform's own 'Failed to POST' line, which has no app context. | The handler-registration test from R-S3-01, plus a catch-all 404 handler for /internal/* that logs the unknown path. | Baseline evidence check |
| `src/server/routes/internalUi.ts:registerInternalUiRoutes` (L6) R-W8-05 | server startup | If a devvit.json trigger, scheduler, menu or form endpoint has no Express handler, the platform's call gets a 404 and no app code runs. The only trace is the platform's own 'Failed to POST' line, which has no app context. | The handler-registration test from R-S3-01, plus a catch-all 404 handler for /internal/* that logs the unknown path. | Baseline evidence check |
| `devvit.json:manifest-endpoints` | app registration | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Prove manifest entry points reach handlers and keep dependency automation inside the pinned platform version. | Baseline evidence check |
| `src/server/routes/internalUi.ts:registerInternalUiRoutes` (L6) | app registration | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Prove manifest entry points reach handlers and keep dependency automation inside the pinned platform version. | Baseline evidence check |
| `src/server/routes/internalSystem.ts:registerInternalSystemRoutes` (L23) | C5-post-create-activity · trigger: onPostCreate | trigger entry in this path. Trace result and any stored effects at the fault boundary. | Redis community activity | If cell evidence is missing |

#### Fixture and mock boundary

- **Harness / mock boundary** Real Express routing and manifest. Synthetic events and installed schema, no SDK fake required for registration.
- **Starting state and positive control** Check registered route positive control and safe diagnostics for malformed or unregistered entries. Assert the listed entry reached the target boundary and captured pre-fault durable state.

#### Proven fixture

#### Injected fault

S7 on optional moderator language lookup; companion malformed event and omitted handler.

#### Regression and guard cases

Check registered route positive control and safe diagnostics for malformed or unregistered entries. No persistent writes on bad input. Verify existing valid behavior and pin consistency.

For each suspected contract, run the caller probe on the baseline. Capture passes as **already holds**. Keep passing guards for ordinary success, legitimate skips and shipped compatibility behavior. Re-run the exact injection after the fix and on replay.

#### Stored state

Check registered route positive control and safe diagnostics for malformed or unregistered entries. No persistent writes on bad input. Verify existing valid behavior and pin consistency.

Where the caller only renders or logs, assert that unrelated persisted or external state stays intact during failure and replay.

#### Fix scope (if the regression fails)

Route registration tests, internal trigger and language branches, Dependabot policy.

- **Files for conflict checks** `.github/dependabot.yml`, `src/server/routes.config.test.ts`, `src/server/index.ts`, `src/server/routes/internalUi.common.ts`, `src/server/routes/internalUi.common.test.ts`, `src/server/routes/internalSystem.ts`, `src/server/data/ctaActivity.test.ts`, `src/server/data/ctaActivity.ts`, `src/server/routes/internalUi.ts`, `devvit.json`. Estimate 10 listed files plus focused caller tests and audit evidence, with up to 1,000 changed lines in this part.
- **Parallel eligibility** Sweeps 14 and 15 can prepare independent probes or fixtures in parallel. Implementation still merges in order.

#### Open decisions

Confirm chosen trigger inventory and compatible Dependabot policy.

#### Review evidence (paste in the PR)

- [ ] Baseline positive control and failure output, then post-fix regression, guard and replay output.
- [ ] Stored state, external side effects and diagnostic assertions anchored at the named entries.
- [ ] Any already-holds disposition and precise harness limitations.
- [ ] `npm run verify`, applicable audit validation and PR CI.

#### Audit scope

- `C2-erase-my-data` `1.03`, `9.03`, `13.03`.
- `C2-erase-other-user` `1.03`, `1.05`, `3.05`, `9.03`, `13.03`.
- `C4-create-menu-setup` `1.03`, `1.05`, `4.07`, `9.03`, `13.03`.
- `C5-post-create-activity` `1.04`, `1.05`, `1.08`, `3.08`, `4.03`, `4.10`, `5.01`, `5.02`, `5.03`, `5.04`, `5.08`, `5.09`, `5.10`, `6.07`, `10.10`, `13.02`.
- `C6-delete-goal` `1.03`, `1.05`, `4.07`, `9.03`, `13.03`.
- `C8-route-registration` `1.06`, `3.09`, `12.01`, `12.03`, `12.04`, `13.01`.

Apply the test, output and problem changes independently. Supply shared-cell evidence to the final owner. For a removed branch, document why the cell became inapplicable. Supporting helper tests require caller evidence before claiming coverage.

### 16. Audit close-out and PR gate (S)

Reconcile caller evidence, verify the runtime results and add the ongoing audit gate.

Last, because it depends on every earlier sweep and independent live evidence.

#### Source

- **Issue / record** Evidence from all 96 records.
- **Issue disposition** Closes #234, #237, #238, #239, #240, #241, #242, #244, #245, #246, #247, #248, #249, #250, #252 under the conditions in the issue table.
- **Crosswalk row** [Pilot results](crosswalk-pilot.md#pilot-results).
- **Baseline commit** `8f982d8` for verification of sites. Refresh before running the implementation probe.
- **Audit cells** 0 distinct. **Tests** 0 mandatory upgrades (0 no test, 0 partial), 0 covered cells to verify. **Output** 0 ○ and 0 ◐. **Problems** 0 confirmed and 0 suspected.

#### Entry point

<!-- prettier-ignore -->
| File:function at HEAD | Entry point | Today | Expected | Probe first? |
| --- | --- | --- | --- | --- |
| `audit/scripts/validate.mjs:ledger-validation` | CI scope and audit checks | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Reconcile caller evidence, verify the runtime results and add the ongoing audit gate. | Baseline evidence check |
| `.github/workflows/test.yml:checks` | CI scope and audit checks | Existing caller crosses this boundary; check the assigned cell's result and writes on HEAD. | Reconcile caller evidence, verify the runtime results and add the ongoing audit gate. | Baseline evidence check |

#### Fixture and mock boundary

- **Harness / mock boundary** Replay locally through a real entry; compare approved live logs and job inventory separately. Local tests cannot prove delivery or retention.
- **Starting state and positive control** Check every record and cell, route inventory, job actions and production exceptions. Assert the listed entry reached the target boundary and captured pre-fault durable state.

#### Proven fixture

#### Injected fault

S11 TCP LinksAndComments/Info error as a representative hosted diagnostic canary.

#### Regression and guard cases

Check every record and cell, route inventory, job actions and production exceptions. Gate rejects missing evidence, silent or unreviewed cells and unjustified partial claims.

For each suspected contract, run the caller probe on the baseline. Capture passes as **already holds**. Keep passing guards for ordinary success, legitimate skips and shipped compatibility behavior. Re-run the exact injection after the fix and on replay.

#### Stored state

Check every record and cell, route inventory, job actions and production exceptions. Gate rejects missing evidence, silent or unreviewed cells and unjustified partial claims.

Where the caller only renders or logs, assert that unrelated persisted or external state stays intact during failure and replay.

#### Fix scope (if the regression fails)

Audit validation, gate/checklist and evidence reconciliations. Return an unfinished fix to its owner.

- **Files for conflict checks** `audit/scripts/validate.mjs`, `.github/workflows/test.yml`. Estimate 2 listed files plus focused caller tests and audit evidence, with up to 1,000 changed lines in this part.
- **Close-out files** `audit/README.md`, `audit/scripts/lib.test.mjs`, ledger/record evidence and regenerated grid artifacts as needed.
- **Parallel eligibility** Serial after the preceding sweep and ordered parts.

#### Open decisions

Confirm close-out authority and each remaining harness exception.

#### Review evidence (paste in the PR)

- [ ] Baseline positive control and failure output, then post-fix regression, guard and replay output.
- [ ] Stored state, external side effects and diagnostic assertions anchored at the named entries.
- [ ] Any already-holds disposition and precise harness limitations.
- [ ] `npm run verify`, applicable audit validation and PR CI.

#### Audit scope

Apply the test, output and problem changes independently. Supply shared-cell evidence to the final owner. For a removed branch, document why the cell became inapplicable. Supporting helper tests require caller evidence before claiming coverage.

## Coverage by path

Counts use ledger cell values at the pinned baseline. For overlapping records the last linked sweep owns final reconciliation, while earlier sweeps supply caller evidence as they merge. Unlinked cells go to the workflow owner below. The mandatory delta conservatively includes Redis/serialization and durable transition areas. Check indirect scheduled calls and stored-data risks before accepting a partial. Other applicable no-test cells need at least partial evidence. Close-out does a second pass across all sections and all scheduled actions.

<!-- prettier-ignore -->
| Path | Unlinked cell owner | One-line coverage rationale |
| --- | --- | --- |
| `C1-init-goal-view` | 13 | Only incidental variants without stored-data or essential outcome impact can stay partial for classic goal post loads its first screen. |
| `C1-init-tiny-view` | 13 | Only incidental variants without stored-data or essential outcome impact can stay partial for tiny (subscribe-only) post loads. |
| `C1-init-cta-view` | 13 | Only incidental variants without stored-data or essential outcome impact can stay partial for action button (cta) post loads. |
| `C1-refresh` | 13 | Only incidental variants without stored-data or essential outcome impact can stay partial for open post refreshes its counts. |
| `C1-display-name` | 13 | Only incidental variants without stored-data or essential outcome impact can stay partial for subreddit display name resolved and cached. |
| `C2-join-goal` | 09 | Only incidental variants without stored-data or essential outcome impact can stay partial for user joins from a classic goal post. |
| `C2-join-tiny` | 09 | Only incidental variants without stored-data or essential outcome impact can stay partial for user joins from a tiny post. |
| `C2-subscription-reconcile` | 09 | Only incidental variants without stored-data or essential outcome impact can stay partial for uncertain join result is reconciled. |
| `C2-realtime-updates` | 09 | Only incidental variants without stored-data or essential outcome impact can stay partial for live subscriber updates reach open posts. |
| `C2-after-subscribe-target` | 09 | Only incidental variants without stored-data or essential outcome impact can stay partial for post-join button resolves its destination. |
| `C2-cta-click` | 09 | Only incidental variants without stored-data or essential outcome impact can stay partial for action button click is recorded and navigates. |
| `C2-notification-settings` | 09 | Only incidental variants without stored-data or essential outcome impact can stay partial for user changes milestone notification preference. |
| `C2-tracking-repair` | 09 | Scheduled or reachable from a due job. Cover applicable faults when pending subscriber tracking is repaired by the cron, or name the specific harness limit. |
| `C2-erase-other-user` | 09 | Only incidental variants without stored-data or essential outcome impact can stay partial for moderator erases another user's data. |
| `C2-erase-my-data` | 09 | Only incidental variants without stored-data or essential outcome impact can stay partial for user erases their own data. |
| `C3-statistics-event` | 14 | Only incidental variants without stored-data or essential outcome impact can stay partial for page load and click statistics are recorded. |
| `C3-confirmed-join-stat` | 14 | Only incidental variants without stored-data or essential outcome impact can stay partial for confirmed joins are counted. |
| `C3-statistics-report` | 14 | Only incidental variants without stored-data or essential outcome impact can stay partial for moderator opens the statistics report. |
| `C3-journey-analytics` | 14 | Only incidental variants without stored-data or essential outcome impact can stay partial for goal journey analytics events are sent. |
| `C3-daily-baseline` | 14 | Scheduled or reachable from a due job. Cover applicable faults when daily subscriber baseline is recorded by the cron, or name the specific harness limit. |
| `C4-create-menu-setup` | 10 | Only incidental variants without stored-data or essential outcome impact can stay partial for moderator opens create a new goal / action button. |
| `C4-create-classic` | 10 | Only incidental variants without stored-data or essential outcome impact can stay partial for moderator creates a classic goal post. |
| `C4-create-tiny` | 10 | Only incidental variants without stored-data or essential outcome impact can stay partial for moderator creates a tiny post. |
| `C4-create-cta` | 10 | Only incidental variants without stored-data or essential outcome impact can stay partial for moderator creates an action button post. |
| `C4-create-follow-up` | 10 | Only incidental variants without stored-data or essential outcome impact can stay partial for follow-up form after a validation problem. |
| `C4-submission-recovery` | 10 | Scheduled or reachable from a due job. Cover applicable faults when lost submission result is reconciled, or name the specific harness limit. |
| `C5-install` | 07 | Only incidental variants without stored-data or essential outcome impact can stay partial for app install initializes the community. |
| `C5-upgrade` | 07 | Only incidental variants without stored-data or essential outcome impact can stay partial for app upgrade reconciles state. |
| `C5-post-create-activity` | 15 | Only incidental variants without stored-data or essential outcome impact can stay partial for new community posts are recorded for onboarding. |
| `C5-onboarding-warning` | 07 | Scheduled or reachable from a due job. Cover applicable faults when onboarding warning modmail is sent, or name the specific harness limit. |
| `C5-onboarding-goal` | 07 | Scheduled or reachable from a due job. Cover applicable faults when onboarding finds, adopts or creates the first goal, or name the specific harness limit. |
| `C5-completion-detection` | 07 | Scheduled or reachable from a due job. Cover applicable faults when goal completion is detected, or name the specific harness limit. |
| `C5-queued-post-update` | 07 | Scheduled or reachable from a due job. Cover applicable faults when queued goal posts are refreshed each minute, or name the specific harness limit. |
| `C5-autogoal-successor` | 07 | Scheduled or reachable from a due job. Cover applicable faults when autogoal creates the next goal after 24 h, or name the specific harness limit. |
| `C5-retirement` | 04 | Scheduled or reachable from a due job. Cover applicable faults when completed or missing goals are retired, or name the specific harness limit. |
| `C6-mod-action` | 08 | Only incidental variants without stored-data or essential outcome impact can stay partial for moderator actions on goal posts are handled. |
| `C6-highlight-reconciliation` | 08 | Scheduled or reachable from a due job. Cover applicable faults when one app-managed highlight is kept, or name the specific harness limit. |
| `C6-app-repair` | 08 | Scheduled or reachable from a due job. Cover applicable faults when app repair job runs, or name the specific harness limit. |
| `C6-scheduled-post-displacement` | 08 | Scheduled or reachable from a due job. Cover applicable faults when recurring scheduled posts that displace the goal are handled, or name the specific harness limit. |
| `C6-app-account-health` | 08 | Scheduled or reachable from a due job. Cover applicable faults when app account permissions are checked, or name the specific harness limit. |
| `C6-app-account-recovery` | 08 | Scheduled or reachable from a due job. Cover applicable faults when app account recovery job, or name the specific harness limit. |
| `C6-delete-goal` | 04 | Only incidental variants without stored-data or essential outcome impact can stay partial for moderator deletes a goal. |
| `C6-deletion-verification` | 04 | Scheduled or reachable from a due job. Cover applicable faults when uncertain deletions are verified and cleaned up, or name the specific harness limit. |
| `C6-goal-health` | 08 | Scheduled or reachable from a due job. Cover applicable faults when goal health check, or name the specific harness limit. |
| `C7-crosspost-dispatch` | 11 | Scheduled or reachable from a due job. Cover applicable faults when goal posts are crossposted to the hub, or name the specific harness limit. |
| `C7-crosspost-ingestion` | 11 | Scheduled or reachable from a due job. Cover applicable faults when hub ingests crosspost requests from wiki revisions, or name the specific harness limit. |
| `C7-moderation-mirror` | 11 | Scheduled or reachable from a due job. Cover applicable faults when source moderation is mirrored to hub crossposts, or name the specific harness limit. |
| `C7-milestone-schedule` | 12 | Scheduled or reachable from a due job. Cover applicable faults when milestone notification campaign is scheduled, or name the specific harness limit. |
| `C7-milestone-batch` | 12 | Scheduled or reachable from a due job. Cover applicable faults when milestone notification batch is delivered, or name the specific harness limit. |
| `C7-milestone-recovery` | 12 | Scheduled or reachable from a due job. Cover applicable faults when stalled milestone campaigns are resumed, or name the specific harness limit. |
| `C8-posts-updater-run` | 06 | Scheduled or reachable from a due job. Cover applicable faults when posts-updater-job run orchestration, or name the specific harness limit. |
| `C8-job-runner` | 05 | Scheduled or reachable from a due job. Cover applicable faults when due-job runner and queue, or name the specific harness limit. |
| `C8-request-error-boundary` | 06 | Only incidental variants without stored-data or essential outcome impact can stay partial for unhandled request errors. |
| `C8-post-kind-migration` | 01 | Scheduled or reachable from a due job. Cover applicable faults when post-kind migration batches, or name the specific harness limit. |
| `C8-after-subscribe-migration` | 01 | Scheduled or reachable from a due job. Cover applicable faults when legacy after-subscribe action migration, or name the specific harness limit. |
| `C8-community-mutation-lease` | 05 | Scheduled or reachable from a due job. Cover applicable faults when community-wide mutation lease, or name the specific harness limit. |
| `C8-route-registration` | 15 | Only incidental variants without stored-data or essential outcome impact can stay partial for server routes and manifest registration. |

## Open GitHub issues

Each row gives the proposed closing sweep or reason to keep the issue open.

<!-- prettier-ignore -->
| Issue | Disposition |
| --- | --- |
| [#252](https://github.com/Alan-Foster/Subscriber-Goal/issues/252) | 16 closes when the maintenance gate is in place; 15 supplies the wiring check. |
| [#251](https://github.com/Alan-Foster/Subscriber-Goal/issues/251) | 14 closes after 2 and 9 supply dependency evidence and all statistics path cells are reconciled. |
| [#250](https://github.com/Alan-Foster/Subscriber-Goal/issues/250) | 16 closes after 6 and 13 finish the view and refresh evidence. |
| [#249](https://github.com/Alan-Foster/Subscriber-Goal/issues/249) | 16 closes after 4–5 and 10 close manual creation path evidence. |
| [#248](https://github.com/Alan-Foster/Subscriber-Goal/issues/248) | 16 closes after 3–6 and 11–12 prove outbound delivery paths. |
| [#247](https://github.com/Alan-Foster/Subscriber-Goal/issues/247) | 16 closes after 6 and 9 prove the subscriber action paths. |
| [#246](https://github.com/Alan-Foster/Subscriber-Goal/issues/246) | 16 closes after 3 and 8 plus the scheduled-path evidence from 5–6. |
| [#245](https://github.com/Alan-Foster/Subscriber-Goal/issues/245) | 16 closes after 3–7 and 15 finish the lifecycle-path evidence. |
| [#244](https://github.com/Alan-Foster/Subscriber-Goal/issues/244) | 16 closes after 1, 5, 6 and 15 validate the category-8 paths. |
| [#243](https://github.com/Alan-Foster/Subscriber-Goal/issues/243) | 15 closes after sweep 1 confirms retained configuration and scheduled entries. |
| [#242](https://github.com/Alan-Foster/Subscriber-Goal/issues/242) | 16 closes after 3, 9 and 15 cover trigger decisions and registered handlers. |
| [#241](https://github.com/Alan-Foster/Subscriber-Goal/issues/241) | 16 closes after 7, 9 and 11 provide parser, erasure and retained data-format evidence. |
| [#240](https://github.com/Alan-Foster/Subscriber-Goal/issues/240) | 16 closes after 1, 5 and 6 prove actual job inventory, retries and delivery/heartbeat behavior. |
| [#239](https://github.com/Alan-Foster/Subscriber-Goal/issues/239) | 16 closes after 2 and 5 plus the per-workflow state and replay evidence from 7, 9 and 14. |
| [#238](https://github.com/Alan-Foster/Subscriber-Goal/issues/238) | 16 closes after 3–9 and 15 resolve the section-9 evidenced branches. |
| [#237](https://github.com/Alan-Foster/Subscriber-Goal/issues/237) | 6 implements the logging contract; 16 closes after the independent log/inventory follow-up. |
| [#234](https://github.com/Alan-Foster/Subscriber-Goal/issues/234) | 16 closes after every exit criterion and production follow-up is evidenced. |
| [#227](https://github.com/Alan-Foster/Subscriber-Goal/issues/227) | 8 closes re-pin versus already-highlighted, one restoration event and repair trigger reason, after sweep 6. |
| [#226](https://github.com/Alan-Foster/Subscriber-Goal/issues/226) | 2 closes after every surviving EXEC site is reviewed, adapted or proved safe. |
| [#225](https://github.com/Alan-Foster/Subscriber-Goal/issues/225) | 3 closes when supported metadata replaces fake-only fields and all inventory consumers respect unknown, including the four remaining #324 callers. |
| [#224](https://github.com/Alan-Foster/Subscriber-Goal/issues/224) | 3 closes after proving #294 handles both a fresh unknown send and persisted historical state with no resend. |
| [#221](https://github.com/Alan-Foster/Subscriber-Goal/issues/221) | Leave open. The audit covers integrity of existing statistics; the additional buttons and journey definitions are product work. |
| [#209](https://github.com/Alan-Foster/Subscriber-Goal/issues/209) | 5 closes if both busy lifecycle routes return an appropriate result, continue setup and demonstrate durable deferred reconciliation. |
| [#208](https://github.com/Alan-Foster/Subscriber-Goal/issues/208) | 10 closes after 4 verifies lost delete response and partial retirement, and manual ambiguous submission is proven recoverable. |
| [#207](https://github.com/Alan-Foster/Subscriber-Goal/issues/207) | 5 closes after the scheduled updater, manual approval/list scan and erasure have replayable budget paths. |
| [#206](https://github.com/Alan-Foster/Subscriber-Goal/issues/206) | 7 closes after 5 covers killed runs and remaining per-item caps, and the progress-window rule is verified on AutoGoal. |
| [#205](https://github.com/Alan-Foster/Subscriber-Goal/issues/205) | Leave open. 4, 5 and 11 cover attributable ordering, transient classification and cursor/tombstone faults. Separately scope any remaining revision-author policy and preservation of hub-side moderation. |
| [#204](https://github.com/Alan-Foster/Subscriber-Goal/issues/204) | Leave open. 8 audits and probes current notices and moderation behavior. Independent notice-product changes can close when the maintainer defines deduplication, delivery and missing-actor policies. |
| [#195](https://github.com/Alan-Foster/Subscriber-Goal/issues/195) | Leave open. Stabilization release tracking depends on release and rollout authorization. |
| [#182](https://github.com/Alan-Foster/Subscriber-Goal/issues/182) | Leave open. Complexity debt outside the touched functions has its own scope. |
| [#139](https://github.com/Alan-Foster/Subscriber-Goal/issues/139) | 1 closes only if all requested removals are approved and evidenced. Otherwise leave open with what is still installed or stored. |

## Audit discrepancies at HEAD

The audit files capture earlier assessments. Preserve the findings as evidence, then narrow follow-up at the verified baseline.

<!-- prettier-ignore -->
| Record or audit reference | HEAD difference |
| --- | --- |
| R-S7-02 | The runner prints some results and lease/onboarding paths already log some skips. Verify remaining paths and distinguish a busy notification lock from a duplicate. |
| R-S7-03 | The two #317 callers already use runWatchedTransaction. Other callers have distinct direct EXEC handling; the inventory expands the record's original count. |
| R-S7-07 | Several phases receive a deadline. Queued updates and maintenance still lack an enclosing deadline argument. |
| R-S8-02 | Cron supports fail callbacks and some captured errors are already aggregated. Check absorbed and void worker outcomes individually. |
| R-S8-03 | Queued edit failures already carry a streak and call fail with the post ID; other item and non-edit failures need caller probes. |
| R-S9-01 | reschedule and dispatch retries already emit diagnostics. Verify terminal and cron-accounting cases. |
| R-S9-02 | The parser already warns once on corrupt JSON or shape at HEAD; malformed data is still treated as absent. |
| R-S9-03 | The fallback already logs the Reddit failure. |
| R-S9-04 | ID erasure now logs a skipped username cleanup. Success semantics and residual stored data still need a probe. |
| R-S9-05 | Self-erasure logs the failed identity lookup but can still report success. |
| R-S9-08 | The runner prints due-worker result/duration; dispatchScheduledJobs still discards the map and not_due can hide contention. |
| R-S9-09 | Malformed post-create and invalid post identity already have diagnostics in the route and activity writer. |
| R-S9-10 | The missing-moderator branch now logs; the displacement step is still skipped. |
| R-S9-15 | Bad completedTime already logs; verify downstream recovery and other numeric fields. |
| R-S9-16 | Some invalid readers already warn once, including recent orders and crosspost/deletion/acceptance data. Absence semantics and recurring reports need checking. |
| R-S9-17 | The trigger now emits the reconciliation reason. Durable recovery remains to be probed. |
| R-S9-18 | Warning has skip diagnostics and lease timing exists. Check both lock scopes and downstream accounting. |
| R-S9-19 | The queued check still retires inside a broad per-post catch. The confirmation choices in the old record include repeated misses, which cannot supply independent evidence. |
| R-W4-01 | Lease timing already reports the waiter label. #301 removed the separate holder key and its reads/writes. |
| R-W5-02 | The state loader reports unreadable data. Probe whether a later run can safely recover it. |
| R-W5-03 | Onboarding has decision diagnostics and shared lease timing. Verify which contention branches emit a reason. |
| R-W5-04 | #315 reads SDK metadata and #324 defers onboarding on unknown. Other callers, direct fields, SDK-inaccurate fakes and incomplete scans remain. |
| R-W5-06 | Code already marks the old NSFW reason legacy-only. Intended NSFW eligibility stays, and the stored compatibility guard remains if retained. |
| R-W5-07 | Cancellation already emits its warn diagnostic. One-source permanence remains a concern. |
| R-W5-10 | Shared decision logs cover some pause, defer and exhaustion outcomes; verify caller-level and repeated evidence. |
| R-W5-14 | Lifecycle emits some reconciliation decisions and the trigger captures the reason. Probe all four early returns. |
| R-W5-15 | Warning uses shared decision logs for some outcomes. Verify pause, deferral, exhaustion and contention through the job. |
| R-W5-21 | #294 already arms creation after an unknown send and restores eligible historical state on upgrade. Prove restart and no resend. |
| R-W6-01 | #323 backs off queued edits (2, 5, 15, 60 minutes, then daily), with a counted exhaustion event. S1/S10 classification and independent retirement confirmation remain. |
| R-W8-01 | The start and finish summary exist. Missing delivery or a killed run cannot log its own completion. |
| R-W8-02 | Recovery/health gates and permission skips already use cron outcomes; remaining disabled/no-due and absorbed failure branches need tests. |
| R-W8-04 | Summary coexists with the run-start marker, updater progress and crosspost summaries. Actual hosted log retention still needs evidence. |
| Pilot location anchors | Scheduler entry and lookup anchors moved (for example the one-error catch is now at L600 and the job entry at L691), and discovery terminal catches moved to L373/L411. The sweep tables use symbols and replacement HEAD anchors. |
| Error-shapes S2/S10 and pilot | Error inventory predates callers migrated in #317 and queued edit backoff in #323. The original observed production shapes still stand; unit fixtures cannot establish current hosted frequency. |
| Independent PR review and lock map | #301 removed the lease-holder side key and added a deadline guard on cron history writes. Historical timing/holder behavior needs updated evidence. |
| Scheduled-job inventory and production review | The code has three configured job names. The audit's proposed live per-installation inventory and third production log sample are still unverified. |
| Digest | It prints a metadata row with a blank ID after the 96 real records. That row has no workflow site. |

## Records outside sweep scope

None. Each of the 96 records has one primary owner. Passing probes and approved removals have dispositions within their assigned sweeps.
