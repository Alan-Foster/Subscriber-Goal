# Remaining silent-error audit sweep plan

Planning baseline `origin/main` at `8f982d8`. Line citations were refreshed on 2026-12-10 after the #360 file splits. A quoted line that no longer appears at its cited function shows the code at the baseline, before a later sweep changed it. The plan assigns 96 records, 57 paths and all open issues from the GitHub inventory. The [pilot](crosswalk-pilot.md), [test-card runbook](../docs/test-cards.md), [template](../.github/ISSUE_TEMPLATE/test-card.md) and [fault shapes](error-shapes.md) inform the cards. Proof fixtures are intentionally empty at planning time.

## Execution and acceptance

1. Retain all upgrade compatibility under D1–D8. Each numbered sweep merges before the next starts. Each lettered part merges in order. Parallel eligibility refers to independent read-only evidence and fixture preparation. Never edit the same source, test or ledger file in parallel. Later sweeps use earlier contracts and change only their distinct site behavior.
2. Trace the real caller, confirm installed 0.15.x types and follow the [Devvit docs map](../docs/devvit-docs-map.md) before implementing. Refresh the baseline after prerequisite merges. At each named entry, use real app/Redis orchestration and stub only unsupported external SDK, HTTP or scheduler boundaries. Prove the positive control and paste the working fixture before filing a card as agent-ready.
3. Probe every suspected record first. A passing contract becomes **already holds** with its assertion and baseline command. A failing probe becomes a failing-before/passing-after regression and is fixed in its sweep. Confirmed problems receive regressions for outstanding behavior and a recheck of merged fixes. Platform questions need independent evidence or a written harness limitation.
4. Require **covered** or a per-cell written harness limitation for every cell with a record or problem, possible loss/corruption of stored data, or execution on a scheduled job path. The named caller test proves a failure injection breaks an invariant without the fix. Assert durable state and side effects; test replay, overlap, partial failure and retry for new jobs, locks and retries. Other applicable cells reach covered or partial with the path rationale below. No white cells.
5. Reach zero ○. Every ◐ upgrades to ● or carries a per-cell reason and compensating evidence. Use `logDiagnostic` for failed handoffs, preserve event names and redact user identity. Every scheduled action records acted info, caught warn/error that leaves other actions running, or skipped info with reason; recurrent failures carry count and first-seen. Every invocation that reaches completion prints one summary, including empty runs. Observe absent deliveries and killed invocations independently.
6. Keep Redis key strings, field names and compatible formats. Specify migration, expiration/cleanup and replay. Run focused before/after tests, `npm run verify`, audit validation where applicable, and review PR CI. No deployment commands.

Parts include source and caller tests plus their audit evidence. Budget about 25 files and 1,500 changed lines per part. If the proved scope exceeds either estimate, cut another ordered part at a caller boundary before coding. Each site belongs to one part of its sweep. A later sweep may edit the same file for a distinct branch after the earlier merge.

For each suspected contract, run the caller probe on the baseline. Capture passes as **already holds**. Keep passing guards and replay the exact injected fault after the fix. Where a caller only renders or logs, assert unrelated persisted and external state stays intact. Apply test, output and problem changes independently. Supply supporting earlier evidence to the final ledger owner; helper coverage cannot substitute for caller evidence.

**Review evidence for every PR**

- [ ] Positive control, baseline failure and post-fix output for the same named caller, including regression, guard and replay.
- [ ] Stored state, external side effects and diagnostic assertions at the named entry.
- [ ] Already-holds evidence or a precise harness exception.
- [ ] npm run verify, applicable audit validation and PR CI.

**Function ownership.** In every entry table a later **guard** exercises an earlier implementation without source edits there. A later **branch** names the only new change at that function. The owner handles any failing shared contract in its own sweep. Sweep 06 consumes earlier outcomes and edits its own run-level reporter, detector and previously untouched boundaries. Production evidence never blocks unrelated local work.

## Decision sheet

**Maintainer answers recorded 2026-12-09.** D1–D8 resolved as retain (old versions still installed). D9–D25 below show the approved answer; "Approved" means the recommended default was accepted unchanged. D26 answered: no replacement while paused. **Blocking** applies only to the named live or irreversible slice. Other parts continue using the indicated safe behavior.

<!-- prettier-ignore -->
| ID | Question | Recommended default or resolved decision | If overridden | Parts affected or blocked |
| --- | --- | --- | --- | --- |
| D1 | Remove the post-kind migration? | **Resolved: retain.** | Future removal needs verified deployed versions and drained due state. | 02A, 04B, 05A. |
| D2 | Remove after-subscribe v2/v3 migration? | **Resolved: retain** markers, queue and readers. | Future removal needs proof old actions and due work drained. | 05A and 13A. |
| D3 | Remove actionless rendering fallback? | **Resolved: retain** for viewable old posts. | Future removal needs old-post evidence. | 13A. |
| D4 | Retire v1/v2/v3 onboarding goal and v1/v2 reminder readers? | **Resolved: retain** formats, attempts, operation IDs and historical dispositions. | Future removal needs a direct-upgrade migration. | 03A–B, 07A–B. |
| D5 | Remove the old AutoGoal source lock check? | **Resolved: retain** and preserve other owners' locks. | Future removal requires evidence that no old worker can resume. | 05A, 07A. |
| D6 | Retire legacy NSFW and unknown-warning dispositions? | **Resolved: retain** with replay-safe reconciliation. | Future migration must preserve intended NSFW eligibility and prevent resend. | 03A–B, 07A. |
| D7 | Retire old submission, subscriber identity and erasure formats? | **Resolved: retain**, including old drafts, markers and stats. | Future removal requires proof there is no data to recover or erase. | 09A, 10A. |
| D8 | Remove hub mirroring, milestones, Journeys, CTA activity or warnings? | **Resolved: retain** current features and stored formats. | Future feature retirement needs its own data wind-down plan. | 03, 05–09, 11–14. |
| D9 | Which jobs may the upgraded app cancel? | **Manager comes from the listing filter.** In 0.15.7, `ScheduledJob`/`ScheduledCronJob` have no `manager` field, but `listJobs(managers?: ScheduledActionManager[])` filters by manager (`@devvit/scheduler/SchedulerClient.d.ts`). Call `listJobs` once each with `[DEVVIT_JSON]`, `[USER]` and `[MANAGER_UNSPECIFIED]`; a job's manager is the call that returned it. Also call it unfiltered: an ID returned only there has an unknown manager and is logged and kept. Cancel only a job that is on the code allowlist **and** came from the `USER` or `MANAGER_UNSPECIFIED` call. Never cancel a `DEVVIT_JSON` job (Devvit keeps those in sync with config). A `USER` job sharing a current `devvit.json` task name is cancelled only if that exact duplicate is allowlisted. `cancelJob` returns `void` and its behavior on an absent ID is undocumented: a cancellation counts only when a fresh listing shows the ID gone; a throw is uncertain, logged, and rechecked next run. Any failed listing cancels nothing. **Approved (maintainer: A, then C).** The maintainer doesn't know the old job names, so the allowlist comes from git history: a name is obsolete only if an earlier commit registered it as a scheduler job and current code doesn't (start from the Blocks writer `4783d61^` and the 2.4.x invite jobs `32c29d7`, removed in `b6a12c4`; cite the commit for each name). Every other job is logged and kept. | Any added allowlist entry needs provenance and targeted tests. Whether production files Blocks-era jobs under `MANAGER_UNSPECIFIED` or `USER` is live evidence for 01B (D10). | 01A. |
| D10 | Which installations provide live inventory and rollout evidence? | **Answered: no older installation is available.** All the maintainer's subreddits run 2.8.2. Live evidence comes from r/SubGoal (the hub) and one other 2.8.2 subreddit of the maintainer's, and shows current-version jobs only. Upgrade-from-old-version behavior is proven only by the Upgrade fixtures; each 01B/06A/16A claim that would need an old installation is recorded as a harness limitation for D25. | If an old installation upgrades later and its logs become available, add it as evidence. | 01B live inventory, 06A live cadence and 16A production closure. 01A and all local implementation proceed. |
| D11 | Is the result a WATCH conflict or ambiguous commit? | **Approved.** Retry S2 only where a fresh WATCH is safe. Defer and reconcile unknown commits. Preserve other owners' locks. | Alternate retry policy requires positive commit and ownership evidence. | 02A–B, 05C. |
| D12 | What passes the completeness and freshness checks? | **Approved.** Verified positive evidence only. An uncertain, stale, contradictory or failed answer defers and logs. Apply a known cached blacklist fact only while valid. | Alternate sources and clocks need their own positive controls. | 03A–B, 06A, 07A, 11A, 12A, 13A. |
| D13 | What independently confirms R-W6-01 deletion? | **Answered: S1/S10 edit failures mean "unavailable", never "deleted".** The maintainer's evidence: the post was most likely filtered into the mod queue, and a filtered post can be approved months later (AGENTS.md: removed or spam-filtered goals are reversible). So a goal whose edits fail with S1/S10 while `getPostById` shows no author deletion is **paused**: keep goal data, registry, highlight state and queue entry; stop editing inside the #323 backoff (2, 5, 15, 60 minutes), then recheck once a day for 30 days; log each check with count and first-seen. After 30 days the pause is **exhausted**: all data is kept, one `exhausted` line is logged with count and first-seen (AGENTS.md retry cap), and rechecks drop to one per 30-day window so the pause keys can still expire (decided in #361 item 12; the updater logs one `recheck_not_due` summary per run instead of a line per paused post). A successful edit resumes normal updates at any point. An `approvelink` mod action on the goal post (`onModAction`, `src/server/triggers/modAction.ts`) clears the failure record and re-queues the update, so an approval resumes the goal even after exhaustion. The app already approves goals at creation (`subscriberGoalCreationSteps.ts`), but whether a report rule can still filter an approved post is unverified, so this path stays. Retirement stays only on the existing terminal path (the post's own data shows author deletion, `removedByCategory: deleted`). No new deletion trigger. | Retiring on S1/S10 would break goals that are approved later; any future terminal rule needs a signal that distinguishes author deletion from filtering. | 04A–B ship candidate detection, deferral and verified-deletion replay. New terminal paths and their 15A/16A closure wait. |
| D14 | How does a missed lifecycle delivery recover? | **Approved.** Reuse existing durable job/operation state. Treat contention as defer and assume no non-2xx redelivery. Report and keep unknown due IDs. | A new marker needs ownership/TTL proof; redelivery assumptions need evidence. | 05A–C, 07A–B. |
| D15 | What logging volume and client context are acceptable? | **Approved.** Preserve event names, redact identities, allow bounded context, and summarize no-op volume. Keep missing-tick detection observational. | Sampling/retention and heartbeat changes need measured evidence. | 06A–C, 08A–B, 13A. |
| D16 | Can fallback data set a goal or reset an AutoGoal window? | **Approved.** Defer and log until authoritative durable state is available. Reset only on verified stored progress. | A different authoritative source or progress event needs proof. | 07A–B. |
| D17 | What follows uncertain moderator identity, a missing goal or restored health? | **Approved.** Keep canonical and moderator policy. Defer uncertain writes and retain repair work. Report bounded transition context within existing field limits. | New re-pin, notice or permission policy requires separate approval and evidence. | 08A–B. |
| D18 | What retention and incomplete erasure policy applies? | **Approved.** Preserve storage formats and retention. Show incomplete when any store is unverified. | New retention or removal requires migration and erasure evidence. | 09A–C. |
| D19 | What can a conflicting marker or expired draft authorize? | **Approved.** Adopt one uniquely verified post. Keep unresolved operations due under existing bounds. Report conflicting matches and missing users. | Different lifetime/search policy requires replay and exhaustion evidence. | 10A. |
| D20 | How do Wiki gaps and unresolved mirror state recover? | **Approved.** Preserve cursor and pending work. Page within budget if supported and report gaps. | Alternate paging/retention requires SDK and replay proof. | 11A. |
| D21 | Can an unacknowledged milestone be resent? | **Approved.** Defer uncertain acceptance and log it. Recover schedule intent separately from delivery. | Resend needs independent acceptance/deduplication evidence. | 12A. |
| D22 | How should stale views and successful timing appear? | **Answered (changed from the default):** show the last validated state with **no** visible stale or error warning, and log the failure (`logDiagnostic` warn with the post and the failed source). No new UI text. | Alternate UX or sampling needs all view fixtures. | 13A. |
| D23 | Does Journey telemetry need durable storage? | **Approved.** Await bounded reporting and log failures within the existing request budget. | Durable telemetry needs cleanup and duplicate prevention. | 14A. |
| D24 | Change trigger wiring or dependency automation? | **Approved.** Keep installed trigger inventory and exact pinned Devvit versions. A new deletion trigger waits on D13. | Future platform changes require documented types and authorization. | 15A. |
| D25 | Who accepts harness and closure exceptions? | **Approved.** **Blocking for final sign-off.** Owners document limits. Maintainer accepts only supported exceptions for mandatory coverage or production completeness. | Obtain proof or keep the affected claim open. | 16A sign-off only. |
| D26 | While a goal is paused under D13 (for example filtered in the mod queue), may AutoGoal or repair create a replacement goal? | **Answered: no replacement.** The paused goal stays the incumbent: AutoGoal, onboarding and repair create no replacement while it is paused, and each daily check logs that the subreddit has no visible goal. If it is approved, it resumes. | Allowing replacement means a later approval leaves two goals; the plan would need a rule for which one keeps the highlight. | 04A–B, 07A. |

Installed cohorts are 2.0.1 (12), 2.1.x (52), 2.2.1 (17), 2.3.x (20), 2.5.x (425), 2.8.1 (6) and 2.8.2 (3,965), spanning Devvit 0.14.3 through 0.15.6. Each can upgrade directly. Keep all migrations, legacy readers, fallbacks and compatibility checks. No removal option inside this plan changes that resolved decision. Scheduler inventory and cancellation apply only after the installation has upgraded. See the [job inventory](scheduled-jobs.md).

## Upgrade fixtures

Implement each raw fixture in its first listed part and reuse it thereafter. Seed the exact fields and types written by the historical implementation. Run the registered app upgrade or posts-updater entry. For public/form-only readers, run that reader through its real route after upgrade. Assert migrated state and replay, including retained old fields and safe behavior if upgrade or cron is interrupted. These stored-data paths must reach **covered**. The local Git history has no release tags for these versions. Writer commits are fixture anchors. Where an exact published version is unverified, the table names the history and release-mapping gap rather than attributing a format to a release without evidence.

<!-- prettier-ignore -->
| Fixture / stored format | Writer version and Git anchor | First use → reuse | Fixture home and required assertion |
| --- | --- | --- | --- |
| Blocks cron and obsolete invite jobs | Blocks writer 4783d61^; 2.4.x invite experiment 32c29d7, removed in 2.5.1 b6a12c4 | 01A → 06A, 16A | Upgrade-trigger suite. Assert after upgrade only verified obsolete IDs are cancelled; replay preserves current and unknown jobs. |
| Height-only old post and persisted kind | Height writer f548e03 predates 2.0.1 release anchor 8207e66. Tiny/CTA kind writer 0c66d01 predates the same cohort. | 02A → 04B, 05A, 13A | src/server/data/postKindMigration.test.ts. Upgrade then cron fills missing kind from height and preserves explicit kind. |
| Post-kind queue and retry formats | Initial queue 0c66d01 and bounded 2.8.1-lineage writers 9f69128 and 888c338 | 02A → 04B, 05A | Same suite; seed versions separately. Resume the same due/terminal entry after interrupted cron without overwriting the migrated kind. |
| Actionless rendering and explicit old preset | Actionless writer before 39be7a0; action writer 39be7a0 predates 2.0.1 release anchor 8207e66 | 05A → 13A | Historical goal seeds in src/server/data/legacyAfterSubscribeActionMigration.test.ts. Preserve fallback for legitimate absence and explicit presets after upgrade/cron and replay. |
| After-subscribe migration v2 | f456f48, pre-2.1.1 writer, exact deployed version unverified | 05A → 13A | Same suite, separate v2 marker/queue seed. Assert v3 requeues eligible old posts and leaves v2 data readable on replay. |
| After-subscribe migration v3 | 70b4082, pre-2.1.1 writer, exact deployed version unverified | 05A → 13A | Same suite, separate due v3 seed. Match raw queue/state from 70b4082 and terminal format from c13b1e7, and verify deferral, completion and replay without changing custom targets. |
| Onboarding v1 goal JSON | e79740d, pre-2.1.1 writer, exact deployed version unverified | 03A → 07A–B | src/server/testing/onboardingLifecycleFixtures.ts. Terminal remains terminal; eligible pending/processing JSON rearms once with the historical identity. |
| Onboarding v2 goal hash | 76d5114, pre-2.1.1 writer, exact deployed version unverified | 03A → 05C, 07A–B | Same module. Preserve raw armed/attempt fields and original operation ID across upgrade and replay. |
| Onboarding v1 reminder hash | 76d5114, pre-2.1.1 writer, exact deployed version unverified | 03A → 07A–B | Same module, separate seed. Sent, processing and failed dispositions cannot cause a repeat send. |
| Onboarding v3 goal hash | 2.1.1 rollout writer 0a49789 and release anchor 7b0b472 | 03A → 05C, 07A–B | Same module. Migrate the eligible operation once and preserve processing evidence. |
| Onboarding v2 reminder hash | 2.1.1 rollout writer 0a49789 and release anchor 7b0b472 | 03A → 07A–B | Same module, separate reminder seed. A confirmed send and uncertain delivery both preserve the no-resend guard. |
| Legacy reminder v3 and goal v4 before the unified writer | Pre-unification writer 8678904, 2.1.x lineage; unified bridge 1b6da60 | 03A → 07A–B | src/server/testing/onboardingLifecycleFixtures.ts. Seed each old hash separately and verify direct upgrade preserves due state, prior warning and operation identity. |
| Historical NSFW and unknown-warning dispositions | 2.1.3 NSFW writer d7d5a87; unknown-warning writer dd595b3 (2.1.1 lineage, README temporarily says 2.0.3) | 03B → 07A–B | Same module, separate disposition cases. Current eligibility may rearm when verified; no second warning. |
| Old AutoGoal source lock | First writer f3308b3 in 2.0.1 lineage (release anchor 8207e66); ownership changes in da8a09f | 05A → 07A | Existing AutoGoal suite. Due cron preserves old owner, defers while live and resumes eligible work once after expiry. |
| Username-only stats | Confirmed 2.0.1 writer at 8207e66, old stats format already present | 02A → 09A | Existing subscriber tracking/erasure suites; clear the exact matching historical member after direct upgrade and verified erasure. |
| Recent-subscriber field without current ownership metadata | Writer baa9ddc, retained through 2.0.1 anchor 8207e66 | 02A → 09A–B | Existing subscriber tracking/erasure suites; preserve a newer field when replaying old cleanup. |
| User ID index and legacy member/ID bridge | ID index writer 507160f; old-member bridge writer 05bab8d, both retained in 2.0.1 anchor 8207e66 | 02A → 09A | Existing subscriber tracking/erasure suites; handle legacy and indexed entries and preserve new generations on replay. |
| Legacy crosspost source/target mapping | Confirmed in 2.0.1 writer tree 8207e66, crosspostList | 02A → 04A, 11A | Existing bookkeeping suite; preserve the existing target across upgrade and complete mirror cleanup only from verified evidence. |
| Historical v5 create-goal draft | 2.5.3 writer d90c3ef; retained pre-v54 autoCreateNextGoal reader in 8cfb47a | 05B → 10A | Existing draft suite; direct upgrade followed by original form callback preserves old draft fields without enabling deprecated behavior. |
| Historical submission marker/operation | First durable marker writer 7c10d07, before 2.8.1 release anchor 2b7e653 | 05B → 10A | Existing submission recovery suite; direct upgrade plus original callback and cron recover only one verified post with unresolved evidence retained. |

A verified writer snapshot is sufficient to run the local regression. The maintainer supplies release mappings where rollout history is needed. Add a distinct fixture wherever a cohort wrote a different persisted encoding.

## Ordered sweeps

### 01. Inventory and wind down obsolete scheduled jobs (L)

Inventory and cancel code-verified obsolete scheduler jobs only after upgrade. Keep all compatibility code.

First because upgraded installations need a trusted scheduler inventory before other work relies on job cadence. Retained data compatibility passes to its earliest runtime owner.

#### Source

- **Issue / record** [R-S8-01](records/R-S8-01.md)
- **Issue disposition** Partly closes #240. #139 stays open because versions 2.0.1–2.5.x are still installed.
- **Crosswalk row** [Job inventory](scheduled-jobs.md).
- **Baseline commit** `8f982d8` for verification of sites. Refresh before running the implementation probe.
- **Audit cells** 43 distinct. **Tests** 43 mandatory upgrades (20 no test, 23 partial), 0 covered cells to verify. **Output** 0 ○ and 0 ◐. **Problems** 0 confirmed and 1 suspected.

#### Entry point

<!-- prettier-ignore -->
| File:function at HEAD | Entry point | Today | Expected | Probe first? |
| --- | --- | --- | --- | --- |
| A · `devvit.json:scheduler.tasks` R-S8-01 | Upgrade inventory/manifest guard | `"posts-updater-job": {` (L111). | Allowlist the manifest cron and both endpoint-backed one-off jobs; leave their schedule and wiring unchanged. Retained guard; no sweep 01 source edit. | Baseline reference; runtime proof in Upgrade fixtures |
| A · `src/server/triggers/appChanged.ts:recordLifecycleAndScheduleRepairs` R-S8-01 | Upgrade trigger | `await scheduleAppRepair(redis, Date.now(), undefined, {` (L101). This schedules repair without an inventory call. | Invoke bounded upgraded-install inventory from lifecycle without skipping or duplicating existing repair scheduling. | Local fixture first |
| A · `src/server/core/appRepair.ts:runRepairPhases` R-S8-01 | Due app-repair worker | `if (progress.budgetDeferred) return deferRepairForBudget(nowMs);` (L258). Budget exhaustion defers the repair; no job inventory is currently read. | Report job inventory when the permitted repair slice reaches the check; budget defer preserves existing repair phases. | Local fixture first |
| A · `src/server/data/postKindMigration.ts:processPostKindMigrationBatch` | Posts-updater cron | `return lock.acquired ? lock.result : emptySummary();` (L108). | Keep the historical queue reader, and preserve the due item and current lock on a busy replay. Retained guard; no sweep 01 source edit. | Baseline reference; runtime proof in Upgrade fixtures |
| A · `src/server/data/legacyAfterSubscribeActionMigration.ts:processLegacyAfterSubscribeActionMigrationBatch` | Posts-updater cron | `if (!lockToken) {` (L158). | Keep preexisting queue/state and explicit presets on fault; record deferral at the retry owner. Retained guard; no sweep 01 source edit. | Baseline reference; runtime proof in Upgrade fixtures |
| A · `src/server/data/subGoalStorage.ts:resolveStoredAfterSubscribeAction` | Init or target route after upgrade | `return isActionlessLegacySubscriberGoal` (L356). | Keep the actionless fallback on legitimate absence and honor an explicit historically stored action. Retained guard; no sweep 01 source edit. | Baseline reference; runtime proof in Upgrade fixtures |
| A · `src/server/core/onboardingLegacyState.ts:findPendingLegacyOnboardingWork` | Upgrade, then due onboarding | `if (hasTerminalLegacyGoal) return undefined;` (L61). | Preserve legacy terminal and pending precedence; malformed evidence defers without enqueuing a new goal. Retained guard; no sweep 01 source edit. | Baseline reference; runtime proof in Upgrade fixtures |
| A · `src/server/core/onboardingLegacyState.ts:findLegacyReminderDisposition` | Upgrade, then due onboarding | `return { deliveryUnknown: true };` (L123). | Preserve confirmed-send and uncertain-send distinctions without sending a second warning. Retained guard; no sweep 01 source edit. | Baseline reference; runtime proof in Upgrade fixtures |
| A · `src/server/core/autoCreateNextGoal.ts:processDueSource` | Posts-updater cron | `if (await redis.get(lockKey)) {` (L153). The historical token makes this due source skip. | Keep a live legacy token; report defer, then resume once after expiry without deleting another owner. Retained guard; no sweep 01 source edit. | Baseline reference; runtime proof in Upgrade fixtures |
| A · `src/server/triggers/scheduler.ts:runMaintenanceMigrations` | Posts-updater cron | `const summary = await processLegacyAfterSubscribeActionMigrationBatch(` (L239). | Keep both migration calls wired; their due/skip diagnostics belong to 05A. Retained guard; no sweep 01 source edit. | Baseline reference; runtime proof in Upgrade fixtures |

#### Fixture and mock boundary

<!-- prettier-ignore -->
| Part | Entry point and positive control |
| --- | --- |
| 01A | Trigger: POST /internal/triggers/on-app-upgrade; also prove due app repair's inventory call. Positive control: the run calls `listJobs` with each of the three manager filters and unfiltered, and records each job's manager from the filter that returned it. If `@devvit/test` doesn't honor the filter, stub `listJobs` with a fake that filters by manager, using installed types. Seed a `DEVVIT_JSON` posts-updater-job cron, a `MANAGER_UNSPECIFIED` Blocks `postsUpdaterJob`, a `USER` old invite job, an allowlisted duplicate `USER` posts-updater-job, a `USER` job not on the allowlist, and an ID returned only unfiltered. |
| 01B | Maintainer only: live log inventory after upgrade on selected installations. Capture before/after live lists and prove current manifest tick via independent timestamp; if unavailable carry D10 pending |

#### Proven fixture

#### Injected fault

<!-- prettier-ignore -->
| Part | Fault shape, boundary and control |
| --- | --- |
| 01A | Same seeded inventory as the fixture. Inject S7 on each filtered `listJobs` call in turn (nothing is cancelled), then on one eligible `cancelJob` (the ID stays listed, the outcome is logged as uncertain and retried next run), then a `cancelJob` that resolves but leaves the ID listed (not counted as cancelled). |
| 01B | Capture before/after live lists and prove current manifest tick via independent timestamp; if unavailable carry D10 pending. Local agent runs 01A and hands off query/checklist. |

#### Regression and guard cases

An upgraded install lists jobs per manager filter (`DEVVIT_JSON`, `USER`, `MANAGER_UNSPECIFIED`) and unfiltered, and takes each job's manager from the filter that returned it. Allowlisted obsolete `USER`/`MANAGER_UNSPECIFIED` IDs are cancelled with bounded retries and counted only after a fresh listing confirms they are gone. `DEVVIT_JSON` jobs, non-allowlisted jobs, unknown-manager IDs and valid one-off work survive. The agent verifies local stubs and hands off a query for scheduled_job_inventory, verified cancellation outcomes and the next cron run summary. Log job name, manager (from the filter, or `unknown`), cron or runAt, prior/post-upgrade ID, cancellation attempt and confirmed outcome, and preserve unknowns. Live inventory and acceptance of post-upgrade cancellation evidence belong to the maintainer under D10.

#### Stored state

<!-- prettier-ignore -->
| Part | Before | After injected fault | After replay | Forbidden side effect |
| --- | --- | --- | --- | --- |
| 01A | Scheduler IDs per manager filter (cron or runAt), existing lifecycle/repair state. | Failed list cancels none. Failed or unconfirmed cancel keeps the ID as retry-eligible under a capped outcome; no Redis migration keys touched. | A fresh listing shows the obsolete ID absent; `DEVVIT_JSON`, non-allowlisted and unknown-manager jobs and their schedules unchanged. | Cancelling a `DEVVIT_JSON`, non-allowlisted or unknown-manager job; counting a cancel without a confirming listing; cancelling before upgrade. |
| 01B | Deployed current/legacy runtime jobs and latest upgrade evidence. | Record unavailable inventory without inferring a clean install. | Compare same manager/name/ID across post-upgrade re-observation. | Agent accessing production or treating stub evidence as live proof. |

#### Fix scope (if the regression fails)

Implement scheduler inventory and cancellation only in the upgraded-install path. Keep existing lifecycle/repair scheduling, manifest wiring and compatibility formats. 01B is maintainer evidence and has no implementation files.

- **01A changes or probes** `src/server/triggers/appChanged.ts`, `src/server/core/appRepair.ts`, and a scheduler inventory helper if existing scheduling code cannot host the allowlist; focused suites `src/server/triggers/appChanged.test.ts`, `src/server/core/appRepair.test.ts`.
- **01B** Maintainer evidence only.
- **Parallel eligibility** Serial implementation within and between sweeps.

#### Decision IDs

D1–D10. Sweep 01 proceeds on the defaults unless overridden. 01A proceeds with local evidence. 01B production acceptance waits for D10.

#### Audit scope

The retained migration paths below keep their ledger owners. Use caller evidence from 02A, 04B, 05A and 13A, then reconcile it in 16A. Sweep 01 performs no migration source edits.

- `C8-after-subscribe-migration` `3.02`, `3.07`, `3.09`, `5.03`, `5.04`, `5.06`, `5.07`, `5.09`, `5.10`, `7.02`, `7.03`, `7.05`, `7.07`, `7.09`, `8.01`, `8.02`, `8.04`, `8.05`, `8.07`, `12.01`, `12.03`, `12.04`.
- `C8-post-kind-migration` `3.02`, `3.07`, `3.09`, `5.03`, `5.04`, `5.06`, `5.10`, `7.02`, `7.06`, `7.09`, `8.01`, `8.02`, `8.04`, `8.05`, `8.07`, `8.08`, `9.05`, `12.01`, `12.03`, `12.04`.
- `C8-posts-updater-run` `12.03`.

### 02. Redis WATCH conflicts (XL)

Use runWatchedTransaction for retryable WATCH conflicts and preserve operation-specific recovery for other failures.

After the scheduler inventory contract and before workflows depend on reliable writes.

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
| A · `src/server/core/appAccountRecoveryState.ts:updateRecoveryState` R-S7-03 | account recovery or app lifecycle | `return (await tx.exec()).length > 0;` (L64). | Reread the incident before committing an outcome, preserving a newer recovery state. | Yes, remaining caller |
| A · `src/server/core/goalHealth.ts:claimHealthCheck` R-S7-03 | hourly goal health | `if ((await tx.exec()).length > 0) return claimed;` (L196). | Only the winning hourly claim may advance the observation marker; re-read the stored time after conflict. | Yes, remaining caller |
| A · `src/server/core/milestoneNotificationState.ts:replaceState` R-S7-03 | completion, batch delivery or continuation recovery | `return (await tx.exec()).length > 0;` (L263). | Reread page ownership after conflict before replacing the expected phase. | Yes, remaining caller |
| A · `src/server/core/milestoneNotificationState.ts:saveDecision` R-S7-03 | completion, batch delivery or continuation recovery | `if ((await tx.exec()).length > 0) return true;` (L356). | Recheck the page owner and recipient decision; preserve newer acceptance. | Yes, remaining caller |
| A · `src/server/core/milestoneNotificationState.ts:markContinuationScheduled` R-S7-03 | completion, batch delivery or continuation recovery | `if ((await tx.exec()).length) return;` (L835). | Mark only the same continuation scheduled after fresh page evidence. | Yes, remaining caller |
| A · `src/server/core/milestoneNotificationRecovery.ts:rescheduleRecovery` R-S7-03 | completion, batch delivery or continuation recovery | `await tx.exec();` (L978). | Retain the page and due marker until both are moved coherently. | Yes, remaining caller |
| A · `src/server/core/milestoneNotificationRecovery.ts:terminalRecovery` R-S7-03 | completion, batch delivery or continuation recovery | `await tx.exec();` (L1006). | Preserve a newer page/index when expected-version terminal cleanup loses the watch. | Yes, remaining caller |
| A · `src/server/data/crosspostMappings.ts:updateCrosspostMappings` R-S7-03 | hub crosspost and mapping rebuild | `const result = await tx.exec();` (L39). | Replay both source/target mapping and time-index updates together. | Yes, remaining caller |
| A · `src/server/data/postKindMigration.ts:schedulePostKindMigrationRetry` R-S7-03 | post-kind batch | `const result = await transaction.exec();` (L179). | On S2 reread due/attempt evidence; preserve newer scores and explicit kinds. | Yes, remaining caller |
| A · `src/server/data/recentSubscriberErasure.ts:eraseOrderPage` R-S7-03 | moderator and self-erasure | `if ((await tx.exec()).length > 0) return page.cursor;` (L108). | Keep the cursor at the failed page and recheck the erasure generation before scrubbing. | Yes, remaining caller |
| A · `src/server/data/recentSubscriberErasure.ts:pruneRetiredRecentSubscriber` R-S7-03 | moderator and self-erasure | `if ((await tx.exec()).length > 0) return;` (L217). | Remove only the still-retired post's verified fields; preserve concurrent new ownership. | Yes, remaining caller |
| A · `src/server/data/scheduledPostDisplacementQueue.ts:updateChecks` R-S7-03 | onModAction unsticky | `return runWatchedTransaction({` (L13). | Guard the existing idempotent displacement transaction and preserve a concurrent newer check. Guard or registration evidence only. | Existing pilot guard |
| A · `src/server/data/statisticsAnalytics.ts:claim` R-S7-03 | statistics event | `if ((await transaction.exec()).length > 0) return true;` (L126). | Give one event worker the statistics claim; a conflict cannot grant two claims. | Yes, remaining caller |
| A · `src/server/data/recentSubscribers.ts:addRecentSubscriberPostIndex` R-S7-03 | subscribe, goal registration and erasure | `const result = await tx.exec();` (L236). | Only index a still-matching recent subscriber generation, retaining concurrent updates. | Yes, remaining caller |
| A · `src/server/data/recentSubscribers.ts:eraseFromRecentSubscribers` R-S7-03 | subscribe, goal registration and erasure | `const result = await tx.exec();` (L1312). | Replay scoped erasure only after re-reading matching index and entry fields. | Yes, remaining caller |
| A · `src/server/data/subscriberTracking.ts:persistAcceptedSubscriberTracking` R-S7-03 | subscribe, tracking repair and erasure | `const result = await tx.exec();` (L327). | Retain exactly one acceptance evidence and queued generation; never lose a newer erasure fence. | Yes, remaining caller |
| A · `src/server/data/subscriberTracking.ts:applySubscriberTracking` R-S7-03 | subscribe, tracking repair and erasure | `const result = await tx.exec();` (L398). | Apply accepted tracking once to the still-current operation and data generation. | Yes, remaining caller |
| A · `src/server/data/subscriberTracking.ts:commitSubscriberTracking` R-S7-03 | subscribe, tracking repair and erasure | `const result = await tx.exec();` (L554). | Only commit the expected pending operation; keep the newer queue member. | Yes, remaining caller |
| A · `src/server/data/subscriberTracking.ts:cleanupSubscriberTracking` R-S7-03 | subscribe, tracking repair and erasure | `const result = await tx.exec();` (L604). | Remove only the known operation and associated verified index ownership. | Yes, remaining caller |
| A · `src/server/data/subscriberTrackingRepair.ts:removeUnusableQueueEntry` R-S7-03 | subscribe, tracking repair and erasure | `const result = await tx.exec();` (L640). | Drop only the same invalid entry; retain a concurrent valid replacement. | Yes, remaining caller |
| A · `src/server/data/subscriberTrackingRepair.ts:rescheduleSubscriberTracking` R-S7-03 | subscribe, tracking repair and erasure | `const result = await tx.exec();` (L687). | Preserve newer due/ownership state and report acted, skipped or failed with an item-scoped repeat count and first-seen time. Supports 06 evidence for R-S8-03. | Yes, remaining caller |
| A · `src/server/data/subscriberTrackingErasure.ts:writeErasureFence` R-S7-03 | subscribe, tracking repair and erasure | `const result = await tx.exec();` (L911). | Write a new fence only against fresh generation evidence and do not reopen stale joins. | Yes, remaining caller |
| A · `src/server/data/subscriberTrackingErasure.ts:clearPendingUsernameOwnership` R-S7-03 | subscribe, tracking repair and erasure | `const result = await tx.exec();` (L961). | Clear only the matching username ownership generation; preserve concurrent changes. | Yes, remaining caller |
| B · `src/server/jobs/queue.ts:updateJobRecord` R-S7-03 | scheduled due-worker claims and outcomes | `return runWatchedTransaction({` (L30). | Guard the existing shared retry, including same job version, activeRunId and due-index consistency. Guard or registration evidence only. | Existing pilot guard |
| B · `src/server/utils/cronRun.ts:commitFailureHistory` R-S7-03 | cron failure history | `const results = (await tx.exec()) as unknown[] \| null \| undefined;` (L309). | Reread history on bounded conflicts, preserve the newer count and reserve the deadline. Report unavailable history without changing job outcomes. Maintain first-seen and repeat count on run-end history conflicts within the deadline. Supports 06 evidence. | Yes, remaining caller |
| B · `src/server/utils/redisOwnedLock.ts:releaseOwnedRedisLock` R-S7-03 | owning request/job lock release | `const result = await transaction.exec();` (L98). | Guard: a token replaced between WATCH and EXEC survives with its TTL; no blind retry. The release wrapper logs a thrown conflict. Guard or registration evidence only. | Owner-rotation guard |

Shared evidence only: `src/server/utils/watchedTransaction.ts:runWatchedTransaction` and its helper test. The callers above supply coverage. `releaseOwnedRedisLock` checks the stored token under WATCH, queues DEL, and a conflict exits via discard/throw. Its wrapper logs the failure. Test the successor token and TTL from the real caller.

#### Fixture and mock boundary

<!-- prettier-ignore -->
| Part | Entry point and positive control |
| --- | --- |
| 02A | Cron/posts-updater and recovery route, subscribe or erase form, hub dispatch, and milestone delivery route. Use one real caller per transaction family. |
| 02B | Due-worker claim exercised by posts-updater, run-end cron history, and an actual held-lock caller. For lock guard rotate owner between WATCH and EXEC; prove old owner reached DEL staging and release wrapper catches thrown conflict. |

#### Proven fixture

#### Injected fault

<!-- prettier-ignore -->
| Part | Fault shape, boundary and control |
| --- | --- |
| 02A | Set verifier on first EXEC and inject S2 once. S3 or ambiguous acknowledgement checks caller-specific recovery. Use post-kind and subscriber raw fixtures. |
| 02B | Inject S2 at queue/history EXEC separately. For lock guard rotate owner between WATCH and EXEC; prove old owner reached DEL staging and release wrapper catches thrown conflict. |

#### Regression and guard cases

Seed watched records, scores or owner tokens. Observe fresh WATCH after conflict, capped exhaustion and no loss of another owner's token. Verify normal replay and S3 policy.

#### Stored state

<!-- prettier-ignore -->
| Part | Before | After injected fault | After replay | Forbidden side effect |
| --- | --- | --- | --- | --- |
| 02A | app_account_recovery_v1_state, goal_health_check_v1, milestoneNotificationPageKey and milestone_notification_continuations_v2, crosspostList and crosspostListByTime, post_kind_migration_v1_queue, subscriber_goals, erasure generation and statistics claim. | Aborted EXEC leaves record/index unchanged and preserves a concurrent commit; ambiguous response keeps pending evidence. | Fresh read applies one logical change; queue score, map pairs and flags agree. | Blind retry of unknown commit or overwriting newer data. |
| 02B | server_due_jobs_v1, job state and claim ID, cron_action_failures_v2 hash, old lock token. | Conflict leaves newer job/history generation and new lock token/TTL intact. | Safe job/history retry rereads under deadline; replay of old token returns false or logs on conflict and leaves successor locked. | Any deletion using the old token or history EXEC after deadline. |

#### Fix scope (if the regression fails)

Review every direct EXEC; #317 callers already use the helper. Keep cron's deadline guard and verify existing conflict semantics.

- **02A changes or probes** `src/server/core/appAccountRecoveryState.ts`, `src/server/core/goalHealth.ts`, `src/server/core/milestoneNotifications.ts`, `src/server/data/crosspostMappings.ts`, `src/server/data/postKindMigration.ts`, `src/server/data/recentSubscriberErasure.ts`, `src/server/data/statisticsAnalytics.ts`, `src/server/data/subGoalData.ts`, `src/server/data/subscriberTracking.ts`; focused suites `src/server/core/goalHealth.test.ts`, `src/server/core/milestoneNotifications.test.ts`, `src/server/data/postKindMigration.test.ts`, `src/server/data/scheduledPostDisplacementQueue.test.ts`, `src/server/data/statisticsAnalytics.test.ts`, `src/server/data/subscriberTracking.test.ts`.
- **02B changes or probes** `src/server/utils/cronRun.ts`; focused suites `src/server/jobs/queue.test.ts`, `src/server/utils/cronRun.test.ts`, `src/server/utils/redisOwnedLock.test.ts`, `src/server/utils/watchedTransaction.test.ts`.
- **Parallel eligibility** Serial implementation within and between sweeps.

#### Decision IDs

D1, D7, D11. Sweep 02 proceeds on the defaults unless overridden.

#### Audit scope

- `C2-join-goal` `6.07`, `7.03`, `10.10`.
- `C2-join-tiny` `6.07`, `7.03`, `10.10`.
- `C5-completion-detection` `7.03`, `7.08`, `9.05`.
- `C6-mod-action` `1.04`, `6.07`, `7.03`, `7.08`, `10.10`.
- `C8-community-mutation-lease` `1.04`, `7.03`, `7.08`, `10.10`.
- `C8-job-runner` `1.04`, `6.07`, `7.03`, `9.05`, `10.10`.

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
| A · `src/server/utils/subredditBlacklist.ts:isSubredditBlacklisted` R-S5-02 | form: createSubscriberGoalForm / cron: posts-updater-job → onboarding job / cron: posts-updater-job → automatic goal retry job / client startup (app.html) / click: post-join action / client startup (subscribe-only.html) / client startup (app.html, CTA post kind) | `return false;` (L55). | Distinguish a confirmed absent blacklist entry from an unavailable list; defer affected actions on uncertainty. | Yes |
| A · `src/server/core/onboardingEligibility.ts:getOnboardingEligibility` R-W5-01, R-W5-22 | cron: posts-updater-job → onboarding job | `if (!(subreddit.numberOfSubscribers >= onboardingMinimumSubscriberCount)) {` (L30). | Return an uncertain eligibility outcome for missing or stale counts and preserve confirmed threshold handling. | Yes |
| A · `src/server/core/onboardingGoalCreation.ts:runOnboardingCreation` R-W5-01, R-W5-22 | cron: posts-updater-job → onboarding job / trigger: onAppInstall / trigger: onAppUpgrade | `let subreddit = await reddit.getCurrentSubreddit();` (L119). | Leave onboarding due on uncertain evidence, log the reason and do not submit or mark terminal. | Yes |
| A · `src/server/core/goalDiscovery.ts:findValidSubscriberGoals` R-W5-04 | onboarding, AutoGoal, repair | `return { ...diagnostics, candidates, removedActiveGoals, unknownPostIds };` (L251). | Propagate completeness of inventory when absence cannot be established. | Yes |
| A · `src/server/core/goalPostData.ts:readGoalPostData` R-W5-04 | cron: posts-updater-job → onboarding job / onboarding, AutoGoal, repair / trigger: onAppUpgrade / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job → scheduled jobs | `postData: await post.getPostData(),` (L69). | Preserve known evidence and return unknown when SDK metadata cannot be recovered. | Yes |
| A · `src/server/core/highlightReconciliation.ts:ensureExistingSubscriberGoalHighlightedUnderLease` R-W5-04 | cron: posts-updater-job → onboarding job / onboarding, AutoGoal, repair / trigger: onAppUpgrade / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job → scheduled jobs | `const discovery = await findValidSubscriberGoals(reddit, redis, nowMs);` (L123). | Keep an incumbent when discovery is incomplete; report uncertainty without selecting a replacement. | Yes |
| A · `src/server/data/liveSubscriberGoalHighlights.ts:readLiveGoalMetadata` R-W5-04 | cron: posts-updater-job → onboarding job / onboarding, AutoGoal, repair / trigger: onAppUpgrade / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job → scheduled jobs | `const data = post.postData ?? post.customPostData;` (L100). | Read the SDK metadata boundary on missing Redis evidence and distinguish unknown from absent. | Yes |
| A · `src/server/core/appRepair.ts:reconcileRepairHighlights` R-W5-04 | cron: posts-updater-job → onboarding job / onboarding, AutoGoal, repair / trigger: onAppUpgrade / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job → scheduled jobs | `ensureExistingSubscriberGoalHighlighted({` (L427). | Record an uncertain inventory outcome during repair instead of confirming no goal. | Yes |
| A · `src/server/core/autoCreateNextGoalPrerequisites.ts:checkSuccessorInventory` R-W5-04 | cron: posts-updater-job → onboarding job / onboarding, AutoGoal, repair / trigger: onAppUpgrade / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job → scheduled jobs | `activeInventory = await ensureExistingSubscriberGoalHighlighted({` (L161). | Defer successor submit whenever existing inventory could not be confirmed. | Yes |
| A · `src/server/core/onboardingLifecycle.ts:reconcileOnboardingForLifecycleUnderLease` R-W5-04 | cron: posts-updater-job → onboarding job / onboarding, AutoGoal, repair / trigger: onAppUpgrade / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job → scheduled jobs | `const highlighted = await ensureExistingSubscriberGoalHighlighted({` (L221). | Defer rearm on unknown goal inventory; preserve history and operation identity. | Yes |
| B · `src/server/core/onboardingWarningRun.ts:reconcileWarningExistingGoal` R-W5-04 | cron: posts-updater-job → onboarding job / onboarding, AutoGoal, repair / trigger: onAppUpgrade / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job → scheduled jobs | `const existing = await ensureExistingSubscriberGoalHighlighted({` (L306). | Preserve warning/goal state when inventory is uncertain and record the skip. | Yes |
| A · `src/server/core/onboardingGoalCreation.ts:checkOnboardingCreationHighlights` R-W5-04 | cron: posts-updater-job → onboarding job / onboarding, AutoGoal, repair / trigger: onAppUpgrade / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job → scheduled jobs | `: await ensureExistingSubscriberGoalHighlighted({` (L258). | Keep the pilot deferral on unknown; only verified inventory permits creating one goal. | Yes |
| B · `src/server/testing/faultHarness.ts:module` R-W5-04 | cron: posts-updater-job → onboarding job / onboarding, AutoGoal, repair / trigger: onAppUpgrade / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job → scheduled jobs | `overrides: Partial<FakePost> & { postData?: Record<string, unknown> } = {},` (L559). | Model the installed SDK metadata method and unavailable result, keeping older test fixtures readable during handoff. Guard or registration evidence only. | Yes |
| A · `src/server/core/autoCreateNextGoal.ts:loadCompletedSourceGoal` R-W5-07 | cron: posts-updater-job → automatic goal retry job | `logDiagnostic("warn", "auto_create_goal_cancelled", {` (L259). | Keep the AutoGoal due item when the source goal record is missing or invalid and confirmation is unavailable. | Yes |
| A · `src/server/core/autoCreateNextGoal.ts:createSuccessor` R-W5-09 | cron: posts-updater-job → automatic goal retry job | `goal: getDefaultSubscriberGoal(subreddit.numberOfSubscribers),` (L319). | Defer target calculation on unverified counts and do not persist a guessed target. | Yes |
| B · `src/server/triggers/appChanged.ts:checkLifecycleOnboardingEligibility` R-W5-12 | trigger: onAppInstall / trigger: onAppUpgrade | `const eligibility = getOnboardingEligibility(currentSubreddit);` (L190). | Carry uncertain eligibility to the lifecycle caller without treating it as a prohibition verdict. | Yes |
| B · `src/server/triggers/appChanged.ts:initializeLifecycleOnboarding` R-W5-12 | trigger: onAppInstall / trigger: onAppUpgrade | `await markOnboardingReminderIneligible(` (L257). | Leave prior onboarding state intact on uncertain eligibility and record bounded recheck. | Yes |
| B · `src/server/core/onboardingWarningFailure.ts:handleOnboardingWarningFailure` R-W5-21 | cron: posts-updater-job → onboarding job | `"onboarding_modmail_delivery_unknown",` (L297). | Guard the already-shipped no-resend path and keep creation armed when the prior send may have succeeded. | Recheck then regression |
| A · `src/server/core/onboardingLifecycle.ts:restoreGoalAfterUnknownWarning` R-W5-21 | cron: posts-updater-job → onboarding job | `await saveOnboardingState(redis, restored);` (L697). | Restore eligible historical state once without overwriting a later goal. | Recheck then regression |
| A · `src/server/core/onboardingSubscriberGoal.ts:buildInitialOnboardingGoal` R-W5-21 | cron: posts-updater-job → onboarding job | `...(migration?.deliveryUnknown \|\|` (L343). | Preserve legacy attempt and send state while scheduling at most one goal. | Recheck then regression |
| B · `src/server/crosspost/pending.ts:findExistingTargetCrosspost` R-W7-02 | cron: posts-updater-job | `"crosspost_phase_failed",` (L107). | Defer the pending mirror when the hub scan failed; only a complete miss permits a submit. | Yes |
| B · `src/server/crosspost/pending.ts:processPendingCrosspost` R-W7-02 | cron: posts-updater-job | `const existingCrosspostId = await findExistingTargetCrosspost(` (L186). | Keep pending work on incomplete duplicate scan without issuing a duplicate hub post. | Yes |
| B · `src/server/routes/internalSystem.ts:registerMilestoneNotificationJobRoute` R-W7-11 | runJob: milestone-notification-job / cron: posts-updater-job | `res.status(410).json({` (L280). | Defer when the stored goal/campaign could not be verified; log failure/skip/acted outcomes at this route and preserve the prior page. Report rejected, deferred and completed one-off job outcomes at the route boundary. Supports 06 evidence. | Yes |
| B · `src/server/jobs/milestoneNotificationRecovery.ts:dispatchMilestoneNotificationRecovery` R-W7-11 | cron: posts-updater-job | `const goal = await getSubGoalData(redis, postId);` (L103). | Propagate unavailable goal/campaign evidence into deferred recovery and bounded cron reporting. Report skip/acted/failure and propagate exhausted/repeated recovery outcome to the cron summary. Supports 06 evidence for R-S8-02, R-W8-02. | Yes |
| A · `src/server/utils/subredditBlacklist.ts:fetchBlacklistNames` | creation prerequisite / onboarding recovery | `return [];` (L144). | Keep fetch/parse failure distinct from an actually valid empty blacklist. | Baseline evidence check |
| B · `src/server/core/onboardingUnknownWarning.ts:module` | creation prerequisite / onboarding recovery | `resultStatus: _resultStatus,` (L34). | Restore the exact eligible historical state once and retain the no-resend guard. | Baseline evidence check |

#### Fixture and mock boundary

<!-- prettier-ignore -->
| Part | Real entry point | Positive control |
| --- | --- | --- |
| 03A | POST on-app-upgrade with historical goal/reminder fixture | Prove both legacy hash read and existing highlight lookup. |
| 03A | POST posts-updater with due onboarding and, in a separate case, due AutoGoal | Observe onboarding eligibility evaluation or AutoGoal loadCompletedSourceGoal. Fail count/Redis evidence at that caller. |
| 03A | POST posts-updater with due app repair | Observe due repair selecting legacy incumbent. |
| 03A | GET /api/init or real create form invoking blacklist check | Observe Wiki/cache boundary. |
| 03B | POST on-app-install and POST on-app-upgrade in separate cases | Observe eligibility check and historical recovery before invalid/failed subreddit lookup. Replays share operation ID. |
| 03B | POST posts-updater with due onboarding warning | Observe prior warning disposition read and no-resend guard. |
| 03B | POST posts-updater in the hub with pending delivery | Observe hub duplicate scan on the original revision. |
| 03B | POST milestone-notification-job and POST posts-updater with campaign recovery due | Assert the existing page is read at each entry. Inject S7 or malformed goal/campaign evidence and verify due defer and repeat reporting. |

#### Proven fixture

#### Injected fault

<!-- prettier-ignore -->
| Part | Entry fixture | Injection and expected boundary behavior |
| --- | --- | --- |
| 03A | POST on-app-upgrade with historical goal/reminder fixture | Prove both legacy hash read and existing highlight lookup before failing getPostData (S7). Unknown inventory leaves historical operation pending. |
| 03A | POST posts-updater with due onboarding and, in a separate case, due AutoGoal | Observe onboarding eligibility evaluation or AutoGoal loadCompletedSourceGoal. Fail count/Redis evidence at that caller, then verify no terminal state. |
| 03A | POST posts-updater with due app repair | Observe due repair selecting legacy incumbent; return incomplete listing or throw S7 from metadata. Preserve repair and incumbent. |
| 03A | GET /api/init or real create form invoking blacklist check | Observe Wiki/cache boundary; fail fetch/parse S7 separately from a verified empty list. Keep the current allow/deny policy with unknown returned explicitly. |
| 03B | POST on-app-install and POST on-app-upgrade in separate cases | Observe eligibility check and historical recovery before invalid/failed subreddit lookup. Replays share operation ID. |
| 03B | POST posts-updater with due onboarding warning | Observe prior warning disposition read and no-resend guard; inject S7 in prerequisite or warning's metadata lookup. |
| 03B | POST posts-updater in the hub with pending delivery | Observe hub duplicate scan on the original revision; fail listing with S7 before submit. |
| 03B | POST milestone-notification-job and POST posts-updater with campaign recovery due | Assert the existing page is read at each entry. Inject S7 or malformed goal/campaign evidence and verify due defer and repeat reporting. |

#### Regression and guard cases

Seed old goal and pending operation. Prove lookup ran. Unknown defers with reason; only verified absence permits one create. Preserve #324 and #294 guards and no warning resend.

#### Stored state

<!-- prettier-ignore -->
| Part | Before | After injected fault | After replay | Forbidden side effect |
| --- | --- | --- | --- | --- |
| 03A | Historical onboarding JSON/hashes plus onboarding_subscriber_goal_v4_state, subscriber_goals, subscriber_goal_post_registry_v1, auto_create_next_goal_queue and app_repair_community_highlights_v3_state. | Leave goal identities and old state unchanged; pending/retry evidence persists instead of recording absence/terminal eligibility. | Known evidence resumes existing operation or selects one incumbent. | Duplicate goal, terminal ineligibility or cancellation from unknown evidence. |
| 03B | onboarding_reminder_v3_state and historical reminder hashes, crosspostPendingByRevision/crosspostPendingByTime, crosspostList, milestoneNotificationPageKey and milestone_notification_continuations_v2. | Keep unknown operation pending; preserve historical dispatch and prior IDs. | Verified data resumes one operation. Warning remains no-resend. | Advance cursor, create duplicate mirror, resend warning or terminalize existing page on failed lookup. |

#### Fix scope (if the regression fails)

Metadata and inventory first, then eligibility and external recipients. Reuse readGoalPostData; convert SDK-shaped fakes before dropping legacy fake fields.

- **03A changes or probes** `src/server/utils/subredditBlacklist.ts`, `src/server/core/onboardingEligibility.ts`, `src/server/core/onboardingSubscriberGoal.ts`, `src/server/core/goalDiscovery.ts`, `src/server/core/goalPostData.ts`, `src/server/core/highlightReconciliation.ts`, `src/server/data/liveSubscriberGoalHighlights.ts`, `src/server/core/appRepair.ts`, `src/server/core/autoCreateNextGoal.ts`, `src/server/core/onboardingLifecycle.ts`, `src/server/testing/onboardingLifecycleFixtures.ts`; focused suites `src/server/utils/subredditBlacklist.test.ts`, `src/server/core/onboardingSubscriberGoal.test.ts`, `src/server/core/highlightReconciliation.test.ts`, `src/server/data/liveSubscriberGoalHighlights.test.ts`, `src/server/core/appRepair.test.ts`, `src/server/core/autoCreateNextGoal.test.ts`, `src/server/core/onboardingLifecycle.test.ts`.
- **03B changes or probes** `src/server/core/onboardingWarning.ts`, `src/server/triggers/appChanged.ts`, `src/server/crosspost/pending.ts`, `src/server/routes/internalSystem.ts`, `src/server/jobs/milestoneNotificationRecovery.ts`, `src/server/core/onboardingUnknownWarning.ts`; focused suites `src/server/triggers/appChanged.test.ts`.
- **Parallel eligibility** Serial implementation within and between sweeps.

#### Decision IDs

D4, D6, D8, D12. Sweep 03 proceeds on the defaults unless overridden.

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

### 04. Post identity, deletion and retirement (XL)

Classify post-specific failures at their own API boundary. Per D13, S1/S10 edit failures pause the goal (daily recheck capped at 30 days, resumed by a successful edit or an `approvelink` mod action) and never retire it; retirement stays on the existing author-deletion path.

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
| A · `devvit.json:triggers` R-S3-03 | cron: posts-updater-job → scheduled jobs / cron: posts-updater-job / menu: Delete This Goal → form / posts-updater / discovery | `"onPostCreate": "/internal/triggers/on-post-create"` (L107). | Preserve existing manifest triggers. Add a verified post-delete trigger only under D13; an unsupported account-delete endpoint is excluded. Guard or registration evidence only. | Yes |
| A · `src/server/triggers/postsUpdaterQueuedPosts.ts:loadQueuedPost` R-S3-03, R-S9-19, R-W5-20, R-W6-01 | cron: posts-updater-job / posts-updater / discovery | `const post = await reddit.getPostById(postId);` (L261). | Keep tracking when the lookup is unreliable; distinguish inactive/archived from candidate deletion, log aggregate item disposition at this owner. Report reason and aggregated item disposition when load skips, defers or fails. Supports 06 evidence for R-W5-18. | Yes |
| A · `src/server/core/sourcePostDeletion.ts:processOneDueIntent` R-S3-03, R-S9-01, R-W6-01 | cron: posts-updater-job → scheduled jobs / cron: posts-updater-job / menu: Delete This Goal → form / posts-updater / discovery / cron: posts-updater-job → scheduled jobs / menu: Delete This Goal → form | `if (intent.status === "dispatch_pending") {` (L348). | Continue a previously verified deletion intent; otherwise defer and count transient or contradictory evidence. | Yes |
| A · `src/server/core/sourcePostDeletion.ts:reschedule` R-S9-01 | cron: posts-updater-job → scheduled jobs / menu: Delete This Goal → form | `status: retry.exhausted ? "terminal_failed" : intent.status,` (L204). | Persist one bounded retry/exhaustion outcome and keep reason and due index aligned. | Baseline evidence check |
| A · `src/server/core/sourcePostDeletion.ts:logRescheduleOutcome` R-S9-01 | cron: posts-updater-job → scheduled jobs / menu: Delete This Goal → form | `: "source_post_deletion_retry_scheduled",` (L234). | A reschedule reports attempt and first failure; exhaustion reports terminal reason once. | Baseline evidence check |
| A · `src/server/core/postRetirement.ts:classifyPostLookupError` R-S9-11, R-S9-20, R-W6-01 | cron: posts-updater-job → scheduled jobs | `code === "NOT_FOUND" \|\|` (L53). | Classify S1/S10 as post-specific candidate evidence and leave S3/S7/S11 unrelated faults retryable. | Yes |
| A · `src/server/crosspost/pending.ts:isMissingSourcePostError` R-S9-11, R-S9-20 | cron: posts-updater-job / mod action / deletion cleanup / cron: posts-updater-job → scheduled jobs / cron: posts-updater-job → automatic goal retry job / posts-updater / discovery / onboarding, AutoGoal, repair / form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm / cron in the hub installation | `/(no post\s+t3_\|not[\s-]?found\|does not exist\|deleted\|no longer exists)/i.test(` (L45). | Classify only positively matched source-post evidence as absence; Redis/key failures must defer. | Yes |
| A · `src/server/crosspost/moderation.ts:mirrorPostAction` R-S9-11, R-S9-20 | mod action / deletion cleanup | `if (missingCrosspost \|\| permanentMirrorFailure) {` (L120). | Keep mirror action pending on unknown absence; confirm deletion before destructive cleanup. | Yes |
| A · `src/server/crosspost/ingestion.ts:replayDeletionMarkers` R-S9-11, R-S9-20 | cron: posts-updater-job / mod action / deletion cleanup / cron: posts-updater-job → scheduled jobs / cron: posts-updater-job → automatic goal retry job / posts-updater / discovery / onboarding, AutoGoal, repair / form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm / cron in the hub installation | `/not[\s-]?found\|does not exist\|deleted\|no longer exists/i.test(message)` (L228). | Retain the marker and mapping when hub deletion is uncertain; reread verified evidence on replay. | Yes |
| A · `src/server/triggers/postsUpdaterQueuedPosts.ts:updateQueuedPost` R-S9-19, R-W5-20, R-W6-01 | cron: posts-updater-job / cron: posts-updater-job → automatic goal retry job / onboarding, AutoGoal, repair / form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm | `if (isLinkId(postId) && isMissingPostError(e, postId)) {` (L600). | A single edit/lookup miss defers with a logged reason. Report acted, skipped or failed for the item; do not retire without independent confirmation. Propagate item disposition; log first-seen and repeat count for caught edit failures. Supports 06 evidence for R-S8-03. | Yes |
| A · `src/server/core/autoCreateNextGoalPrerequisites.ts:checkSourcePostAvailability` R-S9-19 | cron: posts-updater-job / cron: posts-updater-job → automatic goal retry job / onboarding, AutoGoal, repair / form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm | `await retireSubscriberGoalPost(` (L108). | Keep source and successor due on uncertainty; retire only using independently verified evidence. | Yes |
| A · `src/server/core/goalDiscovery.ts:inspectKnownGoalPosts` R-S9-19 | cron: posts-updater-job / cron: posts-updater-job → automatic goal retry job / onboarding, AutoGoal, repair / form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm | `if (isMissingPostError(error, postId)) {` (L373). | Keep an existing registered candidate when its lookup is inconclusive. | Yes |
| A · `src/server/core/goalDiscovery.ts:inspectHighlightedGoalPosts` R-S9-19 | cron: posts-updater-job / cron: posts-updater-job → automatic goal retry job / onboarding, AutoGoal, repair / form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm | `if (isMissingPostError(error, postId) && isLinkId(postId)) {` (L411). | Preserve a highlighted candidate on unverified absence and do not delete its registration. | Yes |
| A · `src/server/core/createSubscriberGoal.ts:recoverSubmittedPost` R-S9-19 | cron: posts-updater-job / cron: posts-updater-job → automatic goal retry job / onboarding, AutoGoal, repair / form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm | `await retireSubscriberGoalPost(` (L458). | Retain the submitted operation and post ID until authoritative positive removal proof. | Yes |
| A · `src/server/core/createSubscriberGoalRecovery.ts:recoverCompletedCreation` R-S9-19 | cron: posts-updater-job / cron: posts-updater-job → automatic goal retry job / onboarding, AutoGoal, repair / form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm | `if (!isMissingPostError(error, postId)) throw error;` (L119). | Keep a completed operation recoverable if a post read is inconclusive. | Yes |
| B · `src/server/routes/internalUi.deleteGoal.ts:deleteGoalUnderLease` R-S9-19 | cron: posts-updater-job / cron: posts-updater-job → automatic goal retry job / onboarding, AutoGoal, repair / form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm | `await post.delete();` (L360). | Keep a staged intent on lost delete acknowledgement and clean up only the independently confirmed target. | Yes |
| B · `src/server/utils/communityHighlights.ts:isArchivedPostMutationError` R-S9-20 | cron: posts-updater-job / posts-updater / discovery / cron: posts-updater-job → scheduled jobs / mod action / deletion cleanup / cron in the hub installation | `return /(?:post\|thing).*(?:is\|was) archived\|archived posts? (?:cannot\|can(?:not\|'t))\|cannot .* archived post/i.test(` (L137). | Guard archive classification with matching archive evidence; generic API/Redis failure defers. | Baseline evidence check |
| A · `src/server/core/postRetirement.ts:retireSubscriberGoalPost` R-W5-19, R-W5-20 | posts-updater / discovery | ``throw new Error(`Post retirement incomplete: ${failures.join(", ")}`);`` (L178). | Keep incomplete cleanup durable after queue removal and log final retirement only when all phases are confirmed. | Yes |
| A · `src/server/core/postRetirement.ts:attempt` R-W5-19 | posts-updater / discovery | `"subscriber_goal_retirement_phase_failed",` (L124). | Log the specific failing cleanup phase and continue independent phases. | Yes |
| B · `src/server/utils/postStatus.ts:getPostAvailability` R-W6-01 | cron: posts-updater-job | `return { status: "active" };` (L47). | Do not infer deletion from absence of metadata; distinguish reversible removal and contradictory evidence. | Recheck then regression |
| B · `src/server/triggers/postUpdateFailures.ts:recordPostEditFailure` R-W6-01 | cron: posts-updater-job / cron: posts-updater-job → scheduled jobs / posts-updater / discovery | `const nextRunAt = nowMs + (retry.exhausted ? dayMs : retry.delayMs);` (L58). | Keep recheck backoff and attempts, log first-seen/count and exhaustion without retiring on the edit error. Keep persisted streak and first-seen/exhaustion visible; 06 consumes this outcome. Supports 06 evidence for R-S8-03. | Recheck then regression |
| B · `src/server/core/scheduledPostDisplacement.ts:repinGoal` | post lookup at app entry | `if (!isMissingPostError(error, postId)) throw error;` (L70). | Delay re-pin on a candidate miss; do not cancel the queued check unless verified. | Baseline evidence check |
| B · `src/server/routes/public/subscribe.ts:isJoinGoalUnavailable` | post lookup at app entry | `if (isMissingPostError(error, goalPostId)) return true;` (L238). | Return a retryable join outcome for unverified post absence and preserve subscription state. | Baseline evidence check |
| B · `src/server/routes/public/afterSubscribeTarget.ts:resolveDynamicPostDestination` | post lookup at app entry | `isMissingPostError(error, candidateId) \|\|` (L210). | Do not mark a target gone from an ambiguous error; keep fallback and log the uncertainty. | Baseline evidence check |
| B · `src/server/data/postKindMigration.ts:migratePendingPostKinds` | post lookup at app entry | `if (isMissingPostError(error, postId)) return null;` (L245). | Keep the historical queue member due across an uncertain post lookup. | Baseline evidence check |
| B · `src/server/core/completedGoalReconciliation.ts:reconcileCompletedGoal` | C5-retirement · posts-updater / discovery | `if (lifecycleSource !== "upgrade" && lifecycleSource !== "install") {` (L53). | Preserve active and moderator-owned state when removal is unverified; complete/repair only verified retirement. | If cell evidence is missing |
| B · `src/server/routes/internalUi.deleteGoal.ts:registerDeleteGoalRoutes` | C6-delete-goal · menu: Delete This Goal → form | `registerDeleteGoalFormRoute(router);` (L45). | Reach the real form handler with a valid payload and keep durable state on malformed input. | If cell evidence is missing |
| A · `src/server/core/sourcePostDeletion.ts:prepareSourcePostDeletionIntent` | C6-delete-goal · menu: Delete This Goal → form | `const existing = await getSourcePostDeletionIntent(redis, id);` (L52). | Stage one target-specific intent and preserve a newer disposition on replay. | If cell evidence is missing |
| A · `src/server/core/sourcePostDeletion.ts:createSourcePostDeletionJob` | C6-deletion-verification · cron: posts-updater-job → scheduled jobs | `return defineDueJob({` (L406). | Keep per-intent retry state due on partial failure while unrelated intents still execute. | If cell evidence is missing |

#### Fixture and mock boundary

<!-- prettier-ignore -->
| Part | Entry point and positive control |
| --- | --- |
| 04A | posts-updater queued edit, AutoGoal due retry, discovery through real onboarding/repair, source verification and hub drain. Assert attempted edit or lookup and positively identified target before failure |
| 04B | Delete-goal form, subscribe/after-subscribe routes, post-kind/displacement cron and completed-goal reconciliation. Verify the form stages intent, join targets the correct goal, or cron attempts its post read. |

#### Proven fixture

#### Injected fault

<!-- prettier-ignore -->
| Part | Fault shape, boundary and control |
| --- | --- |
| 04A | S10 numeric code at edit, S1 at Reddit post boundary, S3 at Redis boundary. Assert attempted edit or lookup and positively identified target before failure. Flip one signal at a time. |
| 04B | S7 on DELETE response, S8 archive or S10 lookup. Verify the form stages intent, join targets the correct goal, or cron attempts its post read. |

#### Regression and guard cases

Seed active-looking post, queue, goal registry, mirror and intent. See edit attempted. Single miss, repeated S1/S10 and reversible moderation preserve state and pause updates (D13) with a 30-day daily-recheck cap; a later successful edit or an `approvelink` mod action resumes them. Only the existing author-deletion signal permits cleanup; partial retire replays after queue removal.

#### Stored state

<!-- prettier-ignore -->
| Part | Before | After injected fault | After replay | Forbidden side effect |
| --- | --- | --- | --- | --- |
| 04A | posts, updater, subscriber_goals, subscriber_goal_post_registry_v1, retired_subscriber_goal_v1:<post>, source_post_deletion_intents_v1 and source_post_deletion_due_v1, post_update_failures_v1:<post> and crosspost deletion marker/due keys. | Candidate misses preserve active tracking and pending removal evidence. Retry score/counter records defer. Verified prior retirement can leave recoverable partial cleanup. | Unknown or reversible state persists; canonical cleanup converges once only after approved evidence, or resumes after previous verification. | Retire on a single unrelated failure or delete live/mismatched mirror. |
| 04B | source_post_deletion_intents_v1 and source_post_deletion_due_v1, retired_subscriber_goal_v1:<post>, post_kind_migration_v1_queue, scheduled_post_displacement_v1 and canonical highlight pointer. | Unknown deletion retains due intent; transient lookup preserves queue and highlight, with no fabricated permanent status. | Confirmed existing intent dispatched once; reapproval or expiry sees proper eligible state. | Duplicate deletion or misclassifying a reversible removal. |

#### Fix scope (if the regression fails)

Classifier plus terminal callers, then durable retirement and deletion replay. Reuse #323 backoff and cover terminal caller and confirmation paths.

- **04A changes or probes** `src/server/triggers/scheduler.ts`, `src/server/core/sourcePostDeletion.ts`, `src/server/core/postRetirement.ts`, `src/server/crosspost/pending.ts`, `src/server/crosspost/moderation.ts`, `src/server/crosspost/ingestion.ts`, `src/server/core/autoCreateNextGoal.ts`, `src/server/core/goalDiscovery.ts`, `src/server/core/createSubscriberGoal.ts`; focused suites `src/server/triggers/scheduler.test.ts`, `src/server/core/sourcePostDeletion.test.ts`, `src/server/routes/internalUi.deleteGoal.test.ts`, `src/server/core/postRetirement.test.ts`, `src/server/core/autoCreateNextGoal.test.ts`, `src/server/core/createSubscriberGoal.test.ts`.
- **04B changes or probes** `src/server/routes/internalUi.deleteGoal.ts`, `src/server/utils/communityHighlights.ts`, `src/server/utils/postStatus.ts`, `src/server/triggers/postUpdateFailures.ts`, `src/server/core/scheduledPostDisplacement.ts`, `src/server/routes/public/subscribe.ts`, `src/server/routes/public/afterSubscribeTarget.ts`, `src/server/data/postKindMigration.ts`, `src/server/core/completedGoalReconciliation.ts`; focused suites `src/server/utils/communityHighlights.test.ts`, `src/server/utils/postStatus.test.ts`, `src/server/core/scheduledPostDisplacement.test.ts`, `src/server/data/postKindMigration.test.ts`, `src/server/core/completedGoalReconciliation.test.ts`, `src/server/core/postRetirement.test.ts`.
- **Parallel eligibility** Serial implementation within and between sweeps.

#### Decision IDs

D1, D12, D13. Sweep 04 proceeds on the defaults unless overridden. 04A–B implement the D13 pause: S1/S10 edit failures pause the goal with a daily recheck capped at 30 days, resumed by a successful edit or an `approvelink` mod action; retirement stays on the existing author-deletion path. Per D26, no replacement goal is created while a goal is paused.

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
| A · `src/server/core/communityGoalMutation.ts:withCommunityGoalMutationLease` R-S7-01 | any goal mutation | `await releaseCommunityGoalMutationLease(redis, lease);` (L83). | Respect the caller deadline and release only this lease; log busy versus failure explicitly. | Yes |
| A · `src/server/core/createSubscriberGoal.ts:createSubscriberGoal` R-S7-01, R-W4-01 | form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm | `return await withCommunityGoalMutationLease(` (L124). | Leave existing operation pending on busy/deadline and return an observable defer. | Yes |
| A · `src/server/routes/internalUi.deleteGoal.ts:deleteGoalWithLease` R-S7-01 | any goal mutation / form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm | `(await redis.get(communityGoalMutationLockKey)) ===` (L272). | Return a bounded delay/defer and keep the post and next cleanup evidence intact. | Yes |
| A · `src/server/triggers/postsUpdaterQueuedPosts.ts:prepareCompletedUpdateCleanup` R-S7-01 | any goal mutation / form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm | `return withCommunityGoalMutationLease(` (L76). | Preserve the queued completion when the lease is busy or evidence is incomplete. | Yes |
| A · `src/server/core/appAccountRecovery.ts:processAppAccountRecovery` R-S7-02, R-S7-06 | runJob: app-account-recovery-job | `await releaseRedisLock(redis, appAccountRecoveryLockKey, lockToken);` (L341). | Report busy or recovery outcomes; retain recoverable due incident and bounded attempts. | Baseline evidence check |
| A · `src/server/data/ctaActivity.ts:getRecentCommunityPostIds` R-S7-02 | runJob: app-account-recovery-job / cron: posts-updater-job / subscribe, refresh or posts-updater / onboarding, AutoGoal, repair / cron: posts-updater-job → scheduled jobs / any goal mutation | `if (ids.size === recentPostCandidateLimit) return [...ids];` (L90). | Bound the listing within budget, preserve partial-scan observability and resume without inventing posts. | Baseline evidence check |
| A · `src/server/data/postKindMigration.ts:processPostKindMigrationBatch` R-S7-02 | cron: posts-updater-job | `return lock.acquired ? lock.result : emptySummary();` (L108). | Keep the historical queue reader, and preserve the due item and current lock on a busy replay. | Baseline evidence check |
| A · `src/server/data/legacyAfterSubscribeActionMigration.ts:processLegacyAfterSubscribeActionMigrationBatch` R-S7-02, R-S7-06 | cron: posts-updater-job | `if (!lockToken) {` (L158). | Keep preexisting queue/state and explicit presets on fault; record deferral at the retry owner. Log busy, applied or failed for each due item, with bounded repeated failure count and first-seen time. Supports 06 evidence for R-S8-03. | Baseline evidence check |
| A · `src/server/data/goalCompletionStatus.ts:checkCompletionStatusUnderLease` R-S7-02, R-W5-16 | runJob: app-account-recovery-job / cron: posts-updater-job / subscribe, refresh or posts-updater / onboarding, AutoGoal, repair / cron: posts-updater-job → scheduled jobs / any goal mutation | `maybeScheduleMilestoneNotification` (L166). | Persist completion once, preserving stored goal state and reporting the action; delivery follows existing campaign ownership. | Baseline evidence check |
| A · `src/server/utils/highlightFailureNotifications.ts:notifyHighlightFailureIncident` R-S7-02 | runJob: app-account-recovery-job / cron: posts-updater-job / subscribe, refresh or posts-updater / onboarding, AutoGoal, repair / cron: posts-updater-job → scheduled jobs / any goal mutation | `return "skipped_duplicate";` (L346). | Report a busy lock distinctly and preserve pending incident/notice evidence. | Baseline evidence check |
| B · `src/server/jobs/runner.ts:runDueJob` R-S7-06 | scheduled job dispatch / runJob: app-account-recovery-job / cron: posts-updater-job / mod action / deletion cleanup / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job → scheduled jobs / click: Join button / click: Tiny join button | `const locked = await withRedisLock(` (L173). | Distinguish not due from contention, count interrupted claims with existing retry limits and retain other owners' work. Report busy, complete, deferred or failure with reason and bounded attempts; propagate the job outcome. Supports 06 evidence for R-S9-08. | Recheck then regression |
| B · `src/server/data/subscriberTrackingRepair.ts:rescheduleSubscriberTracking` R-S7-06 | scheduled job dispatch / runJob: app-account-recovery-job / cron: posts-updater-job / mod action / deletion cleanup / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job → scheduled jobs / click: Join button / click: Tiny join button | `const result = await tx.exec();` (L687). | Increment the same item's capped retry attempt after verification and record exhaustion once; use 02A's transactional and diagnostic outcome. Later edit is limited to the branch listed in Fix scope. | Recheck then regression |
| B · `src/server/crosspost/moderation.ts:mirrorPostAction` R-S7-06 | mod action / deletion cleanup | `if (postAction.action === "delete") {` (L28). | Retry only transient unresolved mirror work under a cap; terminal and candidate decisions stay with 04A. Later edit is limited to the branch listed in Fix scope. | Recheck then regression |
| A · `src/server/triggers/scheduler.ts:onPostsUpdaterJob` R-S7-07 | cron: posts-updater-job (*/1 * * * *) | `updateQueuedPosts(appSettings, subreddit, fail),` (L761). | Stop before the budget expires, propagate worker outcomes and always call the shared run-summary finish path once on reachable exit. Wire the summary finish and run-start observation seams once, using the shared outcome contract. 06 changes the run-level reporter and detector, not this function. Supports 06 evidence for R-S8-04, R-W8-01, R-W8-04. | Recheck then regression |
| A · `src/server/triggers/postsUpdaterQueuedPosts.ts:updateQueuedPosts` R-S7-07 | cron: posts-updater-job | `for (const postId of postIds) {` (L212). | Process within cursor/deadline bounds and report attempted, skipped/deferred and failed counts without dropping later items. Return actual acted/skipped/deferred/failed outcomes to the cron reporter, including empty and budget branches. Supports 06 evidence for R-S8-02, R-W5-18. | Recheck then regression |
| A · `src/server/triggers/scheduler.ts:runMaintenanceMigrations` R-S7-07 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job / form: createSubscriberGoalForm / onboarding, AutoGoal, repair / any goal mutation | `const summary = await processLegacyAfterSubscribeActionMigrationBatch(` (L239). | Retain both migration calls and surface each acted, skipped or failed outcome; inventory does not edit this function. Emit each migration's acted/skip/failure outcome and propagate it to the run; isolate a failed item. Supports 06 evidence for R-S8-02. | Recheck then regression |
| B · `src/server/core/subscriberGoalCreationSteps.ts:approveAndHighlightGoal` R-S7-07, R-W4-02 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job / form: createSubscriberGoalForm / onboarding, AutoGoal, repair / any goal mutation | `await post.approve();` (L525). | Treat approval and highlight as separately verified steps; preserve recoverable operation on deadline/failure. | Recheck then regression |
| B · `src/server/routes/internalUi.eraseData.ts:registerEraseDataFormRoute` R-S7-07 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job / form: createSubscriberGoalForm / onboarding, AutoGoal, repair / any goal mutation | `await untrackSubscriberById(redis, resolvedUserId, resolvedUsername);` (L167). | Bound the erasure request and keep matching cleanup pending at the first unconfirmed step. | Recheck then regression |
| B · `src/server/jobs/submissionReconciliation.ts:findSubmissionMarkerMatch` R-S7-07, R-W4-02 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job / form: createSubscriberGoalForm / onboarding, AutoGoal, repair / any goal mutation | `for (const post of posts) {` (L245). The marker search walks candidates inside the form's bounded request. | Stop the bounded marker scan at the deadline and retain the original due operation and next scan position. | Recheck then regression |
| B · `src/server/jobs/runner.ts:dispatchDueJobs` R-S9-07 | scheduled job dispatch / worker or request with lock/budget contention | `if (!job) continue;` (L109). | Log/keep unknown and other dispatcher-owned IDs; continue with known eligible work inside the budget. | Yes |
| B · `src/server/jobs/runner.ts:module` R-S9-07 | scheduled job dispatch / cron: posts-updater-job → scheduled jobs | `const batchSize = 25;` (L21). | Prove bounded dispatch does not let an unknown due ID block work owned by another dispatcher. Guard or registration evidence only. | Yes |
| B · `src/server/core/onboardingLifecycle.ts:reconcileOnboardingForLifecycle` R-S9-17 | trigger: onAppUpgrade / trigger: onAppInstall | `return await withCommunityGoalMutationLease(redis, (mutationLease) =>` (L113). | On lease contention leave durable lifecycle work due and classify the defer. | Yes |
| B · `src/server/triggers/appChanged.ts:setUpLifecycleOnboarding` R-S9-17 | trigger: onAppUpgrade / trigger: onAppInstall | `const reconciliation = await reconcileOnboardingForLifecycle(reddit, redis, {` (L134). | Surface the stored reason and leave an observable recovery path for deferred lifecycle. | Yes |
| B · `src/server/core/onboardingWarning.ts:processDueOnboardingReminder` R-S9-18 | cron: posts-updater-job → onboarding job | `return await withCommunityGoalMutationLease(` (L285). | Record distinct skips for community/workflow contention, preserving warning state and due time. | Baseline evidence check |
| B · `src/server/routes/internalUi.createGoalFollowUp.ts:submitCreateGoalFollowUp` R-W4-01 | form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm / menu: Create a New Goal / Create an Action Button / form: *FollowUpForm | `await withCreateGoalDraftLease(` (L90). | Return a bounded pending outcome when the form's lease/recovery budget is exhausted. | Baseline evidence check |
| A · `src/server/core/createSubscriberGoal.ts:createSubscriberGoalUnderCommunityLease` R-W4-01 | form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm / menu: Create a New Goal / Create an Action Button / form: *FollowUpForm | `const existing = await redis.hGetAll(operationKey);` (L184). | Persist the original operation before external submit and retain resumable evidence on interruption. | Baseline evidence check |
| B · `src/server/core/subscriberGoalCreationSteps.ts:updateOlderGoalPosts` R-W4-02 | form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm / creation retry / cron | `for (const olderPostId of existingClassicGoalPostIds) {` (L459). | Bound the old-post scan and leave work discoverable when the deadline is consumed. | Yes |
| C · `src/server/core/onboardingSubscriberGoal.ts:processDueOnboardingSubscriberGoal` R-W5-03 | cron: posts-updater-job → onboarding job | `return await withCommunityGoalMutationLease(` (L345). | Record busy and keep workflow due without rearming it twice. | Baseline evidence check |
| C · `src/server/routes/internalSystem.ts:registerAppInstallRoute` R-W5-13 | trigger: onAppInstall / trigger: onAppUpgrade | `"internal_trigger_failed",` (L52). | Expose trigger failure while keeping durable recovery replayable without assuming platform retry. | Baseline and platform evidence |
| B · `src/server/triggers/appChanged.ts:recordLifecycleAndScheduleRepairs` R-W5-13 | trigger: onAppInstall / trigger: onAppUpgrade | `await scheduleAppRepair(redis, Date.now(), undefined, {` (L101). | Preserve the 01A inventory hook while testing phase-specific recovery of lifecycle setup and repair persistence. Guard only; implementation 01A. | Baseline and platform evidence |
| B · `src/server/triggers/appChanged.ts:initializeLifecycleOnboarding` R-W5-13 | trigger: onAppInstall / trigger: onAppUpgrade | `await initializeOnboardingSubscriberGoal(redis, { lifecycleSource });` (L214). A failed trigger-side write propagates; durable recovery cannot assume redelivery. | Use durable setup evidence to resume the same operation after a failed arm write and missed trigger delivery. Later edit is limited to the branch listed in Fix scope. | Baseline and platform evidence |
| B · `src/server/core/onboardingLifecycle.ts:reconcileOnboardingForLifecycleUnderLease` R-W5-13 | trigger: onAppInstall / trigger: onAppUpgrade | `if (!goalLockToken) {` (L172). Workflow lock denial exits before checking inventory. | Retain deferred lifecycle work when the workflow lock is occupied; expose a busy skip instead of a lost upgrade. Later edit is limited to the branch listed in Fix scope. | Baseline and platform evidence |
| A · `src/server/data/goalCompletionStatus.ts:checkCompletionStatus` R-W5-16 | subscribe, refresh or posts-updater | `globalThis.setTimeout(resolve, delayMs),` (L76). | Bound the public/cron completion wait, report defer, and keep existing completion until a verified write. | Yes |
| B · `src/server/routes/internalUi.eraseData.ts:registerEraseMyDataFormRoute` | worker or request with lock/budget contention | `currentUsername = await reddit.getCurrentUsername();` (L260). | Bound the request and preserve erasure progress on lost identity evidence. | Baseline evidence check |
| C · `src/server/utils/redisOwnedLock.ts:releaseOwnedRedisLock` | worker or request with lock/budget contention | `const result = await transaction.exec();` (L98). | Guard: a token replaced between WATCH and EXEC survives with its TTL; no blind retry. The release wrapper logs a thrown conflict. Guard or registration evidence only. | Owner-rotation guard |
| C · `src/server/jobs/queue.ts:updateJobRecord` | C8-job-runner · scheduled job dispatch | `return runWatchedTransaction({` (L30). | Guard the existing shared retry, including same job version, activeRunId and due-index consistency. Guard or registration evidence only. | If cell evidence is missing |

#### Fixture and mock boundary

<!-- prettier-ignore -->
| Part | Real entry point | Positive control |
| --- | --- | --- |
| 05A | POST posts-updater with old post-kind/after-subscribe fixtures, completion and activity backfill in separate cases | Observe the first due item or leased work. Hold historical token or advance clock at the first long boundary. |
| 05A | POST app-account-recovery-job route | Observe incident claim and attempt. Hold current owner or inject S7 after acquisition. |
| 05A | POST Classic/Tiny/CTA create form and POST delete-goal form | Observe owned lease or busy acquisition before advancing clock. Assert request returns with the same creation/deletion record and no duplicate external write. |
| 05B | POST create-goal follow-up forms with matching historical marker and draft | Assert marked search began and first page was consumed. |
| 05B | POST erase-data and POST erase-my-data in separate cases | Assert cursor/fence and targeted identity matched prior to page failure or deadline. |
| 05B | POST posts-updater with due workers, subscriber repair or hub moderation pending | Verify durable claim or existing due member. |
| 05C | POST on-app-install or on-app-upgrade | Assert the lifecycle marker was written. |
| 05C | POST posts-updater for due onboarding, then a competing lease release | Observe actual workflow lock acquisition and activeRunId. |

#### Proven fixture

#### Injected fault

<!-- prettier-ignore -->
| Part | Entry fixture | Injection and expected boundary behavior |
| --- | --- | --- |
| 05A | POST posts-updater with old post-kind/after-subscribe fixtures, completion and activity backfill in separate cases | Observe the first due item or leased work. Hold historical token or advance clock at the first long boundary; inject S7 for one item to verify other work can run. |
| 05A | POST app-account-recovery-job route | Observe incident claim and attempt. Hold current owner or inject S7 after acquisition; attempt and next due evidence survive. |
| 05A | POST Classic/Tiny/CTA create form and POST delete-goal form | Observe owned lease or busy acquisition before advancing clock. Assert request returns with the same creation/deletion record and no duplicate external write. |
| 05B | POST create-goal follow-up forms with matching historical marker and draft | Assert marked search began and first page was consumed before fake time exhausts or Listing throws S7. |
| 05B | POST erase-data and POST erase-my-data in separate cases | Assert cursor/fence and targeted identity matched prior to page failure or deadline. |
| 05B | POST posts-updater with due workers, subscriber repair or hub moderation pending | Verify durable claim or existing due member, then kill after claim or inject item S7; include an unknown/shared dispatcher ID plus a later valid one. Ensure repeat count and skip reason propagate. |
| 05C | POST on-app-install or on-app-upgrade | Assert the lifecycle marker was written, then inject S7 on a later durable arm/repair stage. Never redeliver the trigger; use real due worker recovery. |
| 05C | POST posts-updater for due onboarding, then a competing lease release | Observe actual workflow lock acquisition and activeRunId; rotate ownership and inject S2, guarding the successor token. |

#### Regression and guard cases

Seed due score, activeRunId, attempt and another lock owner. First work ran; later work remains discoverable. Count killed attempts, cap failures, log contention and preserve separately dispatched known members.

#### Stored state

<!-- prettier-ignore -->
| Part | Before | After injected fault | After replay | Forbidden side effect |
| --- | --- | --- | --- | --- |
| 05A | post_kind_migration_v1_queue and legacy_after_subscribe_action_migration_v3_queue plus their state hashes, updater score, community lease, app_account_recovery_v1_state and auto_create_next_goal_v1_lock:<post>. | Work remains discoverable from previous committed cursor and lock owner remains intact. Account retries retain attempts and reason. | Next run resumes saved position; terminal counters and elapsed work stabilize without duplicate writes. | Release another lease or silently advance beyond unprocessed entries. |
| 05B | create_goal_draft_v5:<user>:<attempt>, subscriber_goal_creation_v1:<operation>, subscriber_tracking_erasure_generation_v1:<user>, server_due_jobs_v1 score, activeRunId and pending subscriber/mirror entries. | In-flight work retains operation/page/due state. Safe killed-attempt claim is counted; skip has reason and no completed state. | Resume after lease expiry and finish one logical erase/creation; queue no longer starves valid worker IDs. | Duplicate post, erased data resurrection or dequeue unverified worker. |
| 05C | app_account_recovery_v1_installation generation, onboarding_subscriber_goal_v4_state, onboarding_reminder_v3_state, server_due_jobs_v1 score, onboarding_subscriber_goal_v4_lock and claim activeRunId. | Repair state stays resumable and uncertain report is deferred; trigger failure never marks complete. | Independent due recovery resumes once; new owner survives old release attempt. | Depend on an assumed redelivery or erase another token. |

#### Fix scope (if the regression fails)

Runner and retries, then cron scan/cursor deadlines, then manual create/delete/erase and lifecycle deferral. Reuse deadlineFrom, getJobRetry and releaseOwnedRedisLock.

- **05A changes or probes** `src/server/core/communityGoalMutation.ts`, `src/server/core/createSubscriberGoal.ts`, `src/server/routes/internalUi.deleteGoal.ts`, `src/server/triggers/scheduler.ts`, `src/server/core/appAccountRecovery.ts`, `src/server/data/ctaActivity.ts`, `src/server/data/postKindMigration.ts`, `src/server/data/legacyAfterSubscribeActionMigration.ts`, `src/server/data/subGoalData.ts`, `src/server/utils/highlightFailureNotifications.ts`; focused suites `src/server/core/createSubscriberGoal.test.ts`, `src/server/routes/internalUi.deleteGoal.test.ts`, `src/server/triggers/scheduler.test.ts`, `src/server/core/appAccountRecovery.test.ts`, `src/server/data/ctaActivity.test.ts`, `src/server/data/postKindMigration.test.ts`, `src/server/data/legacyAfterSubscribeActionMigration.test.ts`, `src/server/utils/highlightFailureNotifications.test.ts`.
- **05B changes or probes** `src/server/jobs/runner.ts`, `src/server/data/subscriberTracking.ts`, `src/server/crosspost/moderation.ts`, `src/server/core/subscriberGoalCreationSteps.ts`, `src/server/routes/internalUi.eraseData.ts`, `src/server/jobs/submissionReconciliation.ts`, `src/server/core/onboardingLifecycle.ts`, `src/server/triggers/appChanged.ts`, `src/server/core/onboardingWarning.ts`, `src/server/routes/internalUi.createGoal.ts`; focused suites `src/server/jobs/runner.test.ts`, `src/server/data/subscriberTracking.test.ts`, `src/server/routes/internalUi.eraseData.test.ts`, `src/server/core/onboardingLifecycle.test.ts`, `src/server/triggers/appChanged.test.ts`.
- **05C changes or probes** `src/server/core/onboardingSubscriberGoal.ts`, `src/server/routes/internalSystem.ts`; focused suites `src/server/core/onboardingSubscriberGoal.test.ts`, `src/server/utils/redisOwnedLock.test.ts`, `src/server/jobs/queue.test.ts`, `src/server/jobs/runner.test.ts`.

<!-- prettier-ignore -->
| Shared function | Sweep order | Later edit boundary |
| --- | --- | --- |
| `src/server/data/subscriberTrackingRepair.ts:rescheduleSubscriberTracking` | 02A → 05B | per-item attempt cap and exhaustion while lease or tracking repair remains unresolved; 02A owns EXEC retry and diagnostics |
| `src/server/crosspost/moderation.ts:mirrorPostAction` | 04A → 05B | bounded retry and exhaustion after a transient mirror attempt; 04A owns missing-post classification |
| `src/server/triggers/appChanged.ts:initializeLifecycleOnboarding` | 03B → 05B | failed durable arm/repair write and trigger recovery, before the eligibility decision |
| `src/server/core/onboardingLifecycle.ts:reconcileOnboardingForLifecycleUnderLease` | 03A → 05B | workflow lock or deadline contention before goal inventory |

- **Parallel eligibility** Serial implementation within and between sweeps.

#### Decision IDs

D1, D2, D5, D7, D11, D14. Sweep 05 proceeds on the defaults unless overridden.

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
| A · `src/server/triggers/scheduler.ts:appAccountRecoveryAllowsPermissionWork` R-S8-02 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job | `return false;` (L52). | Close only the gate for unresolved recovery; report failed or skipped with a stable reason. | Recheck then regression |
| A · `src/server/triggers/scheduler.ts:appAccountHealthAllowsPermissionWork` R-S8-02, R-W8-03 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job | `return health?.healthy ?? true;` (L66). | Unknown health defers permission work and logs the reason; verified healthy state opens the gate. | Recheck then regression |
| A · `src/server/triggers/scheduler.ts:observeCommunityActivity` R-S8-02 | cron: posts-updater-job | `subreddit = await reddit.getCurrentSubreddit();` (L86). | Report statistics and activity failures independently so either good action can still run. | Recheck then regression |
| A · `src/server/triggers/scheduler.ts:runPermissionGatedJobs` R-S8-02 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job | `await dispatchScheduledJobs(` (L137). | Carry per-worker acted/skipped/failed classification into the run summary; gated workers remain due. | Recheck then regression |
| A · `src/server/triggers/scheduler.ts:runCrosspostDispatch` R-S8-02, R-W8-04 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job | `const ingestionSummary = await processCrosspostDispatchQueue(` (L175). | Use the actual crosspost action outcome in the summary and keep deferred items pending. | Recheck then regression |
| A · `src/server/jobs/onboarding.ts:dispatchOnboardingJob` R-S8-02, R-S9-08 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job / cron: posts-updater-job → onboarding job | `await processDueOnboarding({ ...options, nowMs, canStart });` (L84). | Surface schedule result and skipped reason from the current due workflow. | Recheck then regression |
| A · `src/server/jobs/automaticGoalRetry.ts:runAutoGoalSuccessorQueue` R-S8-02 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job | `summary = await processDueAutoCreateNextGoals({` (L75). | Export bounded successor outcome and repeat counters without resetting due item state. | Recheck then regression |
| A · `src/server/core/goalHealth.ts:runGoalHealthCheck` R-S8-02 | cron: posts-updater-job (*/1 * * * *) / cron: posts-updater-job | `await Promise.race([checkGoalHealth({ ...options, now }), timeout]);` (L112). | Report a partial/failed goal-health scan distinctly and preserve due repair evidence. | Recheck then regression |
| A · `src/server/jobs/scheduled.ts:dispatchScheduledJobs` R-S9-08 | cron: posts-updater-job → scheduled jobs | `await dispatchDueJobs(` (L17). | Return dispatched outcomes to the cron reporter rather than silently dropping the result map. | Baseline evidence check |
| B · `src/client/app/index.tsx:module` R-W1-03 | client startup (app.html) / client startup (subscribe-only.html) / client startup (app.html, CTA post kind) / client timer / visibility change / click: Join button / click: Tiny join button / client after a lost subscribe response / server realtime publish after a join / click: post-join action / click: CTA button / click: notification switch / client: Statistics page | `createRoot(document.getElementById("root")!).render(` (L7). | Catch root App rendering failure and emit a bounded diagnostic with a visible localized fallback. | Baseline evidence check |
| B · `src/client/subscribe-only/index.tsx:module` R-W1-03 | client startup (app.html) / client startup (subscribe-only.html) / client startup (app.html, CTA post kind) / client timer / visibility change / click: Join button / click: Tiny join button / client after a lost subscribe response / server realtime publish after a join / click: post-join action / click: CTA button / click: notification switch / client: Statistics page | `createRoot(document.getElementById("root")!).render(` (L7). | Catch SubscribeOnlyApp rendering failure and emit a bounded diagnostic with a visible Tiny fallback. | Baseline evidence check |
| B · `src/client/hooks/subGoal/subscriptionRequests.ts:requestSubscribeJson` R-W2-01 | click: Join button | `logDiagnostic("warn", "subscribe_api_error", {` (L93). | Emit one sanitized client failure event for the app route while retaining the same accepted attempt. | Baseline evidence check |
| B · `src/client/hooks/subGoal/useSubGoalRealtime.ts:useSubGoalRealtime` R-W2-01 | server realtime publish after a join | `logDiagnostic(` (L84). | Report client subscription/refresh error with bounded context and preserve previous good state. | Baseline evidence check |
| B · `src/client/app/components/AfterSubscribeButton.tsx:recordCtaActivation` R-W2-01 | click: Join button / click: Tiny join button / client after a lost subscribe response / server realtime publish after a join / click: post-join action / click: CTA button / click: notification switch / client startup (app.html) / client startup (subscribe-only.html) / client startup (app.html, CTA post kind) / client timer / visibility change / client page load / click / client: Statistics page / client interactions | `logDiagnostic(` (L54). | Report telemetry transport failure without blocking legitimate CTA navigation or exposing destination data. | Baseline evidence check |
| B · `src/shared/routes.ts:module` R-W2-01 | click: Join button / click: Tiny join button / client after a lost subscribe response / server realtime publish after a join / click: post-join action / click: CTA button / click: notification switch / client startup (app.html) / client startup (subscribe-only.html) / client startup (app.html, CTA post kind) / client timer / visibility change / client page load / click / client: Statistics page / client interactions | `subscribe: "/api/subscribe",` (L4). | Wire the bounded client report endpoint through shared route constants and prove its actual dispatch. | Baseline evidence check |
| B · `src/server/routes/public/subscribe.ts:registerSubscribeRoutes` R-W2-02 | click: Join button / click: Tiny join button | `res.status(400).json(localizedError("errors.api.postIdMissing"));` (L53). | Report rejected/failed subscription once with a safe reason and preserve the accepted state model. | Baseline evidence check |
| B · `src/server/routes/public/afterSubscribeTarget.ts:registerAfterSubscribeTargetRoutes` R-W2-02 | click: post-join action | `res.status(400).json(localizedError("errors.api.invalidRequest"));` (L40). | Log rejected target lookup while preserving known safe fallback and not recording a click. | Baseline evidence check |
| B · `src/server/routes/public/ctaClick.ts:registerCtaClickRoutes` R-W2-02 | click: CTA button | `res.status(400).json(localizedError("errors.api.postIdRequired"));` (L14). | Return a safe rejection and diagnostic; record no click for malformed or ineligible input. | Baseline evidence check |
| B · `src/server/routes/public/notificationSettings.ts:registerNotificationSettingsRoutes` R-W2-02 | click: notification switch | `apiRoutes.notificationSettings,` (L14). | Expose rejected/failed preference update while preserving the previous stored preference. | Baseline evidence check |
| A · `src/server/triggers/postsUpdaterQueuedPosts.ts:recordQueuedPostOperationalState` R-W5-18 | cron: posts-updater-job | `if (archived) {` (L470). | Report actual updater outcome for archived/paused/retired branch, with no unnecessary work. | Baseline evidence check |
| C · `src/server/utils/cronRun.ts:startCronRun` R-W8-01, R-W8-04 | cron: posts-updater-job (*/1 * * * *) | `return Promise.resolve(createCronRun(redis, job, nowMs));` (L103). | Keep bounded run setup and produce one stable summary of successful, skipped and failed actions. | Baseline evidence check |
| C · `devvit.json:scheduler.tasks` R-W8-01 | cron: posts-updater-job (*/1 * * * *) | `"posts-updater-job": {` (L111). | Allowlist the manifest cron and both endpoint-backed one-off jobs; leave their schedule and wiring unchanged. Guard or registration evidence only. | Baseline evidence check |
| A · `src/server/triggers/scheduler.ts:runPermissionGates` R-W8-02 | cron: posts-updater-job (*/1 * * * *) | `return { subreddit, permissionWorkAllowed: recoveryAllows && healthAllows };` (L391). | Propagate the verified permission/work condition and classify failed and disabled outcomes separately. | Baseline evidence check |
| A · `src/server/utils/cronRun.ts:createCronRun` | POST posts-updater → reporter | `outcomes.set(name, { outcome: { status: "skipped", reason }, ms: 0 });` (L183). The reporter stores skips independently of failures. | Aggregate actual typed outcomes into one summary per eligible run, keep unrelated actions running, and consume (without rewriting) the earlier run-entry wiring. | Baseline evidence check |
| C · `src/server/jobs/appAccountHealth.ts:resolveAppAccountHealthGate` R-W8-03 | cron: posts-updater-job (*/1 * * * *) | `if (dueAt === undefined \|\| !retry.subredditName)` (L67). | Distinguish missing/due work from an affirmative healthy account check. | Yes |
| C · `src/shared/diagnostics.ts:logDiagnostic` | scheduler route or diagnostic boundary | `if (level === "error") globalThis.console.error(line);` (L116). | Preserve level/event and sanitize context; oversize/unknown input cannot break the caller. | Baseline evidence check |
| C · `src/server/routes/internalSystem.ts:registerAppAccountRecoveryJobRoute` | scheduler route or diagnostic boundary | `const result = await processAppAccountRecovery({` (L197). | Record bounded returned outcome or caught route failure without reporting success prematurely. | Baseline evidence check |
| C · `src/server/routes/internalSystem.ts:registerInternalSystemRoutes` | C8-posts-updater-run · cron: posts-updater-job (*/1 * * * *) | `registerAppInstallRoute(router);` (L28). | Use only as real router harness; registered paths preserve existing scheduler and trigger delivery. Guard or registration evidence only. | If cell evidence is missing |
| C · `src/server/utils/requestErrorBoundary.ts:unhandledRequestErrorHandler` | C8-request-error-boundary · any route that throws | `if (res.headersSent) {` (L34). | Emit one safe failure and send a response only when headers permit it. | If cell evidence is missing |

<!-- prettier-ignore -->
| Logging moved out of sweep 06 | Implementation owner | Required reporting in that earlier part |
| --- | --- | --- |
| `src/server/triggers/scheduler.ts:runMaintenanceMigrations` | 05A | Emit each migration's acted/skip/failure outcome and propagate it to the run; isolate a failed item. |
| `src/server/triggers/postsUpdaterQueuedPosts.ts:updateQueuedPosts` | 05A | Return actual acted/skipped/deferred/failed outcomes to the cron reporter, including empty and budget branches. |
| `src/server/jobs/milestoneNotificationRecovery.ts:dispatchMilestoneNotificationRecovery` | 03B | Report skip/acted/failure and propagate exhausted/repeated recovery outcome to the cron summary. |
| `src/server/triggers/postsUpdaterQueuedPosts.ts:updateQueuedPost` | 04A | Propagate item disposition; log first-seen and repeat count for caught edit failures. |
| `src/server/triggers/postUpdateFailures.ts:recordPostEditFailure` | 04B | Keep persisted streak and first-seen/exhaustion visible; 06 consumes this outcome. |
| `src/server/data/subscriberTrackingRepair.ts:rescheduleSubscriberTracking` | 02A | Report item-scoped recurring failure and due/outcome at the watched transaction owner. |
| `src/server/data/legacyAfterSubscribeActionMigration.ts:processLegacyAfterSubscribeActionMigrationBatch` | 05A | Log busy, applied or failed for each due item, with bounded repeated failure count and first-seen time. |
| `src/server/triggers/scheduler.ts:onPostsUpdaterJob` | 05A | Wire the summary finish and run-start observation seams once, using the shared outcome contract. 06 changes the run-level reporter and detector, not this function. |
| `src/server/jobs/runner.ts:runDueJob` | 05B | Report busy, complete, deferred or failure with reason and bounded attempts; propagate the job outcome. |
| `src/server/triggers/postsUpdaterQueuedPosts.ts:loadQueuedPost` | 04A | Report reason and aggregated item disposition when load skips, defers or fails. |
| `src/server/utils/cronRun.ts:commitFailureHistory` | 02B | Maintain first-seen and repeat count on run-end history conflicts within the deadline. |
| `src/server/routes/internalSystem.ts:registerMilestoneNotificationJobRoute` | 03B | Report rejected, deferred and completed one-off job outcomes at the route boundary. |

#### Fixture and mock boundary

<!-- prettier-ignore -->
| Part | Real entry point | Positive control |
| --- | --- | --- |
| 06A | POST posts-updater with recovery and health gates planned separately | Inject S7 or unknown health after verified gate call and assert gating does not block independent maintenance. |
| 06A | POST posts-updater with permission-gated job, onboarding, AutoGoal, hub, goal health and activity phase variants | For each variant observe the real scheduled worker due or gate-disabled evidence. Inject S7 twice, leave a separate action healthy, and assert summary/first-seen/count exactly once per run. |
| 06A | Independent missing-tick report fixture with fake observation times | Supply completed, killed and undelivered variants. Assert observer sampled a known timestamp stream before missing data. |
| 06B | Mount App and SubscribeOnlyApp in independent client fixtures | Observe each DOM root mounted. |
| 06B | Client Classic/Tiny join, realtime reconnect and AfterSubscribeButton | Prove fetch/channel/activation reached. Inject S9 HTML/429/503 or channel failure, using the same acceptance evidence. |
| 06B | POST /api/subscribe, GET /api/after-subscribe-target, POST /api/cta-click and GET/POST notification settings routes in independent requests | Run a successful valid request per route. |
| 06C | POST app-account-recovery-job and real request error middleware | Observe a due incident attempt or handler invocation. Inject S7 or thrown handler error once and confirm one classified response. |

#### Proven fixture

#### Injected fault

<!-- prettier-ignore -->
| Part | Entry fixture | Injection and expected boundary behavior |
| --- | --- | --- |
| 06A | POST posts-updater with recovery and health gates planned separately | Inject S7 or unknown health after verified gate call and assert gating does not block independent maintenance. |
| 06A | POST posts-updater with permission-gated job, onboarding, AutoGoal, hub, goal health and activity phase variants | For each variant observe the real scheduled worker due or gate-disabled evidence. Inject S7 twice, leave a separate action healthy, and assert summary/first-seen/count exactly once per run. |
| 06A | Independent missing-tick report fixture with fake observation times | Supply completed, killed and undelivered variants. Assert observer sampled a known timestamp stream before missing data; live proof requires D10. |
| 06B | Mount App and SubscribeOnlyApp in independent client fixtures | Observe each DOM root mounted; throw during rendering then assert localized fallback and bounded reporting. |
| 06B | Client Classic/Tiny join, realtime reconnect and AfterSubscribeButton | Prove fetch/channel/activation reached. Inject S9 HTML/429/503 or channel failure, using the same acceptance evidence. |
| 06B | POST /api/subscribe, GET /api/after-subscribe-target, POST /api/cta-click and GET/POST notification settings routes in independent requests | Run a successful valid request per route, then use malformed evidence or S7. Assert rejection/diagnostic with no body or identity disclosure. |
| 06C | POST app-account-recovery-job and real request error middleware | Observe a due incident attempt or handler invocation. Inject S7 or thrown handler error once and confirm one classified response. |

#### Regression and guard cases

Seed prior failure history and unrelated active incident. Assert acted/skipped/failed, first-seen/count, recovery clears only matching history, one summary and later actions still run. Redact client data and avoid reporter recursion.

#### Stored state

<!-- prettier-ignore -->
| Part | Before | After injected fault | After replay | Forbidden side effect |
| --- | --- | --- | --- | --- |
| 06A | Existing cron_action_failures_v2:<job>:<action> hashes and expire windows; optional observational timestamps if approved; active work records. | Record failed outcome, preserve unrelated counts and state, distinguish gate skips. Missing delivery evidence stays unknown. | Matching action repeat count increases and independent successful action remains stable. | Diagnostic history rewrites job ownership, fake heartbeat, or a second summary. |
| 06B | Existing subscribe/CTA/settings records; telemetry has no authority to write subscriber state. | Report redacted bounded event; failed telemetry or validation leaves stored actions unchanged. | A reconnect or re-render reports once within bounds and valid commands follow normal logic. | Logging identity/body, recursive reporting or duplicate join. |
| 06C | app_account_recovery_v1_state and queued incident steps; no persistent request-error business records. | Preserve due state and classify failure; response error handled once. | Recovery replays from actual incident state. | Treat thrown worker as success or send duplicate response. |

#### Fix scope (if the regression fails)

Own run-level summaries, the independent missing-tick observer, client reporting and boundary functions without an earlier owner. The edit sites moved above emit the outcome contract in their first owning sweep. 06A builds the run-level adapter against those results.

- **06A changes or probes** `src/server/triggers/scheduler.ts`, `src/server/jobs/onboarding.ts`, `src/server/jobs/automaticGoalRetry.ts`, `src/server/core/goalHealth.ts`, `src/server/jobs/scheduled.ts`, `src/server/utils/cronRun.ts`; focused suites `src/server/triggers/scheduler.test.ts`, `src/server/core/goalHealth.test.ts`, `src/server/data/subscriberTracking.test.ts`, `src/server/data/legacyAfterSubscribeActionMigration.test.ts`, `src/server/jobs/runner.test.ts`.
- **06B changes or probes** `src/client/app/index.tsx`, `src/client/subscribe-only/index.tsx`, `src/client/hooks/subGoal/subscriptionRequests.ts`, `src/client/hooks/subGoal/useSubGoalRealtime.ts`, `src/client/app/components/AfterSubscribeButton.tsx`, `src/shared/routes.ts`, `src/server/routes/public/subscribe.ts`, `src/server/routes/public/afterSubscribeTarget.ts`, `src/server/routes/public/ctaClick.ts`, `src/server/routes/public/notificationSettings.ts`; focused suites `src/client/app/components/AfterSubscribeButton.test.tsx`.
- **06C changes or probes** `src/server/utils/cronRun.ts`, `src/server/jobs/appAccountHealth.ts`, `src/shared/diagnostics.ts`, `src/server/routes/internalSystem.ts`, `src/server/utils/requestErrorBoundary.ts`; focused suites `src/server/utils/cronRun.test.ts`, `src/shared/diagnostics.test.ts`, `src/server/triggers/scheduler.test.ts`, `src/server/utils/requestErrorBoundary.test.ts`.
- **06B conditional source** Client diagnostic route, report client and render boundary, plus scope mapping if new source modules are needed. The run-level reporter and detector belong to 06A.
- **Parallel eligibility** Serial implementation within and between sweeps.

#### Decision IDs

D8, D10, D12, D15. Sweep 06 proceeds on the defaults unless overridden. 06A local summary and detector fixture proceed; D10 blocks live cadence acceptance.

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
| A · `src/server/data/autoCreateNextGoalSchedule.ts:scheduleAutoCreateNextGoal` R-S7-04 | subscribe, refresh or posts-updater | `redis.zAdd(autoCreateNextGoalQueueKey, {` (L39). | Persist the due score and reset only the matching successor state atomically. | Yes |
| A · `src/server/data/autoCreateNextGoalSchedule.ts:markAutoCreateNextGoalExhausted` R-S7-04 | cron: posts-updater-job → automatic goal retry job / subscribe, refresh or posts-updater | `redis.zRem(autoCreateNextGoalQueueKey, [postId]),` (L168). | Keep exhaustion and due removal coherent on a partial write or replay. | Yes |
| A · `src/server/data/autoCreateNextGoalSchedule.ts:markAutoCreateNextGoalReconciliationExhausted` R-S7-04 | cron: posts-updater-job → automatic goal retry job / subscribe, refresh or posts-updater | `redis.zRem(autoCreateNextGoalQueueKey, [postId]),` (L155). | Record terminal reconciliation only for the verified same source and remove its due entry coherently. | Yes |
| A · `src/server/data/autoCreateNextGoalSchedule.ts:cancelAutoCreateNextGoal` R-S7-04 | cron: posts-updater-job → automatic goal retry job / subscribe, refresh or posts-updater | `redis.zRem(autoCreateNextGoalQueueKey, [postId]),` (L203). | Cancel only the verified source with state and due index updated together. | Yes |
| A · `src/server/utils/emergencyGoalRecovery.ts:recoverEmergencySubscriberGoal` R-S9-12 | cron: posts-updater-job | `return { goal, subscribers, subscriberCountSource };` (L68). | Use fallback only for safe display and avoid writing a guessed goal when durable state is unavailable. | Yes |
| A · `src/server/triggers/postsUpdaterQueuedPosts.ts:updateQueuedPost` R-S9-12 | cron: posts-updater-job | `const recovery = await recoverEmergencySubscriberGoal({` (L318). An invalid goal can enter emergency fallback before the Reddit edit. | Render an explicitly provisional fallback for an unreadable goal; persist neither guessed target nor fake completion. Later edit is limited to the branch listed in Fix scope. | Yes |
| A · `src/server/data/subGoalStorage.ts:getSubGoalData` R-S9-15 | subscribe, refresh or posts-updater / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job | `if (stored.completedTime && !Number.isFinite(completedTime)) {` (L165). | Differentiate invalid stored numeric fields from legitimate absence and expose the recoverable reason. | Yes |
| A · `src/server/data/autoCreateNextGoalSchedule.ts:repairAutoCreateNextGoal` R-S9-15 | subscribe, refresh or posts-updater / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job | `await redis.zAdd(autoCreateNextGoalQueueKey, {` (L117). | Preserve durable retry/exhaustion evidence and restore a missing due entry only once. | Yes |
| A · `src/server/data/autoCreateNextGoalSchedule.ts:recordAutoCreateNextGoalFailure` R-S9-15 | subscribe, refresh or posts-updater / cron: posts-updater-job → automatic goal retry job / cron: posts-updater-job | `await redis.zAdd(autoCreateNextGoalQueueKey, {` (L190). | Advance attempts and due score consistently without resetting the failure window on uncertainty. | Yes |
| A · `src/server/core/onboardingSubscriberGoal.ts:processDueOnboardingSubscriberGoalUnderLease` R-W5-02, R-W5-05, R-W5-10, R-W5-11 | cron: posts-updater-job → onboarding job / trigger: onAppUpgrade / cron: posts-updater-job → onboarding job / trigger: onAppInstall / trigger: onAppUpgrade | `return handleOnboardingCreationFailure(work, progress, error);` (L485). | Keep processing recoverable when load or later step fails and report paused, deferred or exhausted precisely. | Yes |
| A · `src/server/core/onboardingGoalState.ts:module` R-W5-02 | cron: posts-updater-job → onboarding job / trigger: onAppUpgrade | `if (legacyAttempts !== undefined) state.legacyAttempts = legacyAttempts;` (L157). | Decode historical attempts and preserve malformed-state distinction without fabricating an operation. | Yes |
| A · `src/server/core/onboardingEligibility.ts:module` R-W5-06 | cron: posts-updater-job → onboarding job | `"subscriber_count" \| "subreddit_not_sfw" \| AutomaticGoalIneligibilityReason;` (L13). | Recognize stored legacy reason during upgrade and keep current NSFW eligibility policy. | Recheck then regression |
| A · `src/server/core/automaticGoalEligibility.ts:getAutomaticGoalEligibility` R-W5-06 | cron: posts-updater-job → onboarding job | `return { eligible: true, subredditType, isSfw, safetyStatus };` (L40). | Keep current NSFW behavior while accepting legacy reason only during state recovery. | Recheck then regression |
| A · `src/server/core/autoCreateNextGoal.ts:processDueSource` R-W5-08 | cron: posts-updater-job → automatic goal retry job | `await cancelAutoCreateNextGoal(redis, sourcePostId);` (L125). | Keep a live legacy token; report defer, then resume once after expiry without deleting another owner. | Baseline evidence check |
| A · `src/server/core/autoCreateNextGoal.ts:loadCompletedSourceGoal` R-W5-08 | cron: posts-updater-job → automatic goal retry job | `logDiagnostic("warn", "auto_create_goal_cancelled", {` (L259). | Preserve verified goal fields and completion time on partial reconciliation; give 03A's uncertain branch its existing defer. Later edit is limited to the branch listed in Fix scope. | Baseline evidence check |
| A · `src/server/core/autoCreateNextGoalPrerequisites.ts:checkSourcePostAvailability` R-W5-08 | cron: posts-updater-job → automatic goal retry job | `const sourcePost = await reddit.getPostById(sourcePostId);` (L97). | Keep source and successor due on uncertainty; retire only using independently verified evidence. Guard only; implementation 04A. | Baseline evidence check |
| A · `src/server/core/onboardingGoalCreation.ts:runOnboardingCreation` R-W5-10, R-W5-11 | cron: posts-updater-job → onboarding job / cron: posts-updater-job → onboarding job / trigger: onAppInstall / trigger: onAppUpgrade | `const existing = await checkOnboardingCreationHighlights(` (L148). The processing path still requires a check before issuing a create. | Resume the known eligible processing operation on the next due run without submitting it twice. Later edit is limited to the branch listed in Fix scope. | Baseline evidence check |
| A · `src/server/core/onboardingGoalCreation.ts:recordOnboardingCreation` R-W5-10 | cron: posts-updater-job → onboarding job | `await resetAutomaticGoalPrerequisiteRetry(redis, reloaded.operationId);` (L472). | Persist verified creation once and log its original operation or partial failure. | Baseline evidence check |
| A · `src/server/core/onboardingGoalCreation.ts:report` R-W5-11 | cron: posts-updater-job → onboarding job / trigger: onAppInstall / trigger: onAppUpgrade | `logDiagnostic("info", "onboarding_eligibility_checked", {` (L189). | Use the caller's exact onboarding decision reason without masking transient state. | Baseline evidence check |
| A · `src/server/core/onboardingGoalCreation.ts:checkOnboardingCreationHighlights` R-W5-11 | cron: posts-updater-job → onboarding job / trigger: onAppInstall / trigger: onAppUpgrade | `logDiagnostic("info", "onboarding_goal_creation_suppressed", {` (L362). The known-existing path already logs that creation was suppressed. | Emit the existing/created result only after the recognized canonical goal is verified, retaining old operation identity. Later edit is limited to the branch listed in Fix scope. | Baseline evidence check |
| A · `src/server/core/onboardingGoalMarks.ts:markOnboardingSubscriberGoalIneligible` R-W5-11 | cron: posts-updater-job → onboarding job / trigger: onAppInstall / trigger: onAppUpgrade | `await mutateGoalTerminalOrSchedule(` (L93). | Only mark terminal after verified ineligibility and preserve pending progression otherwise. | Baseline evidence check |
| A · `src/server/core/onboardingWarningRun.ts:checkWarningEligibility` R-W5-11 | cron: posts-updater-job → onboarding job / trigger: onAppInstall / trigger: onAppUpgrade | `return await deferWarningPrerequisite(` (L226). | Distinguish permission uncertainty from confirmed eligibility; keep historical send evidence. | Baseline evidence check |
| A · `src/server/core/onboardingLifecycle.ts:reconcileOnboardingForLifecycleUnderLease` R-W5-14 | trigger: onAppUpgrade | `if (previousReminder?.result === "delivery_unknown") {` (L271). Historical warning ambiguity has a separate restore path after candidate reconciliation. | Migrate verified legacy inputs once, preserving the historical attempt and warning disposition in the recovered state. Later edit is limited to the branch listed in Fix scope. | Baseline evidence check |
| A · `src/server/core/onboardingLifecycle.ts:reconcileLifecycleSubmission` R-W5-14 | trigger: onAppUpgrade | `return { status: "rearmed", operationId: previousGoal.operationId };` (L331). | Log the already-submitted/uncertain outcome with the operation ID unchanged. | Baseline evidence check |
| A · `src/server/core/onboardingWarning.ts:processDueOnboardingReminder` R-W5-15 | cron: posts-updater-job → onboarding job | `return await processOnboardingWarning({` (L300). Once both leases are acquired, the warning-specific state machine handles the due work. | After lease acquisition, record warning-specific pause or settled delivery without resetting attempt state. Later edit is limited to the branch listed in Fix scope. | Baseline evidence check |
| A · `src/server/core/onboardingWarning.ts:processOnboardingWarning` R-W5-15 | cron: posts-updater-job → onboarding job | `return await runOnboardingWarning(work, progress);` (L581). | Preserve warning due state on a failed prerequisite and log what deferred. | Baseline evidence check |
| A · `src/server/core/onboardingWarningRun.ts:runOnboardingWarning` R-W5-15 | cron: posts-updater-job → onboarding job | `await readOnboardingWarningFields(redis),` (L101). | Keep single-send behavior and distinguish attempt, confirmed send, deferred, and exhaustion. | Baseline evidence check |
| A · `src/server/core/onboardingWarningRun.ts:resumeOnboardingWarning` R-W5-15 | cron: posts-updater-job → onboarding job | `return { status: "not_due", ...progress.inspected };` (L502). | Resume the same warning state after verified recovery without repeating a historical send. | Baseline evidence check |
| A · `src/server/data/goalCompletionStatus.ts:checkCompletionStatus` R-W5-17 | subscribe, refresh or posts-updater | `globalThis.setTimeout(resolve, delayMs),` (L76). | Bound the public/cron completion wait, report defer, and keep existing completion until a verified write. Guard only; implementation 05A. | Baseline evidence check |
| A · `src/server/data/goalCompletionStatus.ts:checkCompletionStatusUnderLease` R-W5-17 | subscribe, refresh or posts-updater / cron: posts-updater-job → automatic goal retry job | `autoCreateNextGoalSuccessorsKey,` (L190). Verified completion inspects successor evidence before changing the due plan. | Keep verified completion and the successor due index coherent if the verified transition is interrupted. Later edit is limited to the branch listed in Fix scope. | Baseline evidence check |
| B · `src/server/routes/internalSystem.ts:registerInternalSystemRoutes` | C5-install · trigger: onAppInstall | `registerAppInstallRoute(router);` (L28). | Use only as real router harness; registered paths preserve existing scheduler and trigger delivery. Guard or registration evidence only. | If cell evidence is missing |
| B · `src/server/triggers/appChanged.ts:onAppChanged` | C5-install · trigger: onAppInstall | `await setUpLifecycleOnboarding(` (L50). | Keep lifecycle stage outcomes recoverable on failure and preserve durable onboarding intent. | If cell evidence is missing |
| A · `src/server/core/onboardingLifecycle.ts:reconcileOnboardingForLifecycle` | C5-install · trigger: onAppInstall | `return await withCommunityGoalMutationLease(redis, (mutationLease) =>` (L113). | On lease contention leave durable lifecycle work due and classify the defer. Guard only; implementation 05B. | If cell evidence is missing |
| B · `src/server/jobs/onboarding.ts:dispatchOnboardingJob` | C5-onboarding-goal · cron: posts-updater-job → onboarding job | `await processDueOnboarding({ ...options, nowMs, canStart });` (L84). | Surface schedule result and skipped reason from the current due workflow. Guard only; implementation 06A. | If cell evidence is missing |
| A · `src/server/core/onboardingSubscriberGoal.ts:processDueOnboardingSubscriberGoal` | C5-onboarding-goal · cron: posts-updater-job → onboarding job | `return await processDueOnboardingSubscriberGoalUnderLease({` (L362). The leased path hands control to the stored workflow processor. | Retain the due operation if malformed stored state prevents starting its leased work. Later edit is limited to the branch listed in Fix scope. | If cell evidence is missing |
| A · `src/server/core/onboardingEligibility.ts:getOnboardingEligibility` | C5-onboarding-goal · cron: posts-updater-job → onboarding job | `if (!(subreddit.numberOfSubscribers >= onboardingMinimumSubscriberCount)) {` (L30). | Return an uncertain eligibility outcome for missing or stale counts and preserve confirmed threshold handling. Guard only; implementation 03A. | If cell evidence is missing |
| A · `src/server/triggers/postsUpdaterQueuedPosts.ts:updateQueuedPosts` | C5-queued-post-update · cron: posts-updater-job | `for (const postId of postIds) {` (L212). | Process within cursor/deadline bounds and report attempted, skipped/deferred and failed counts without dropping later items. Guard only; implementation 05A. | If cell evidence is missing |
| A · `src/server/triggers/postsUpdaterQueuedPosts.ts:loadQueuedPost` | C5-queued-post-update · cron: posts-updater-job | `const subGoalData = await getSubGoalData(redis, postId);` (L243). The queued reader decodes persisted goal data before checking Reddit. | Distinguish malformed goal/kind fields from absent legacy data before post lookup. Later edit is limited to the branch listed in Fix scope. | If cell evidence is missing |
| B · `src/server/utils/postStatus.ts:getPostAvailability` | C5-queued-post-update · cron: posts-updater-job | `return { status: "active" };` (L47). | Do not infer deletion from absence of metadata; distinguish reversible removal and contradictory evidence. Guard only; implementation 04B. | If cell evidence is missing |
| B · `src/server/jobs/automaticGoalRetry.ts:dispatchAutomaticGoalRetryJob` | C5-autogoal-successor · cron: posts-updater-job → automatic goal retry job | `const summary = await runAutoGoalSuccessorQueue({` (L112). | Recover the existing eligible due worker without resetting a recorded attempt. | If cell evidence is missing |
| A · `src/server/core/autoCreateNextGoal.ts:processDueAutoCreateNextGoals` | C5-autogoal-successor · cron: posts-updater-job → automatic goal retry job | `const outcome = await processDueSource(` (L96). | Continue due items independently and preserve unresolved source work. | If cell evidence is missing |

#### Fixture and mock boundary

<!-- prettier-ignore -->
| Part | Entry point and positive control |
| --- | --- |
| 07A | posts-updater due onboarding/AutoGoal, also completion via subscribe and refresh route. S7 or malformed goal/attempt fields after processing starts; prove due operation or completion read |
| 07B | Install/upgrade real trigger followed by scheduled onboarding warning or AutoGoal due dispatch. Verify old source state was read and scoped migration attempted. |

#### Proven fixture

#### Injected fault

<!-- prettier-ignore -->
| Part | Fault shape, boundary and control |
| --- | --- |
| 07A | S7 or malformed goal/attempt fields after processing starts; prove due operation or completion read. Use retained legacy lock and lifecycle fixtures. |
| 07B | Inject S7 around stored progress/arming and replay old goal/reminder fixture. Verify old source state was read and scoped migration attempted. |

#### Regression and guard cases

Seed old parseable and corrupt inputs, pending operation and due index. Prove progress writes happened. Replay converges without duplicate posts, silent permanence or invented targets.

#### Stored state

<!-- prettier-ignore -->
| Part | Before | After injected fault | After replay | Forbidden side effect |
| --- | --- | --- | --- | --- |
| 07A | subscriber_goals, auto_create_next_goal_queue and retry/exhaustion hashes, onboarding v4 hash and historical formats. | Maintain operation IDs, mark recoverable outcome and keep due work indexed; no guessed target persists. | One successor/goal converges and obsolete due state clears only after confirmation. | Premature terminal or processing state stranded after kill. |
| 07B | Historical onboarding hashes and JSON from Upgrade fixtures, onboarding_reminder_v3_state, onboarding_subscriber_goal_v4_state and app_repair_community_highlights_v3_state. | Retain legacy state and preserve prior warning/operation evidence. | One migration/arm transition; historical send never repeated. | Resetting a completed old install or issuing another warning. |

#### Fix scope (if the regression fails)

Install/upgrade and onboarding first, AutoGoal/completion and due state next. Preserve NSFW policy and warning recovery evidence.

- **07A split (#420).** The 07A rows exceeded the part budget, so the part was cut at the onboarding caller boundary before coding. 07A keeps AutoGoal state, completion and the emergency goal fallback (R-S7-04, R-S9-12, R-S9-15, R-W5-08, R-W5-17). Onboarding (`onboardingSubscriberGoal.ts`, `onboardingGoalState.ts`, `onboardingEligibility.ts`, `onboardingWarning.ts`, `onboardingLifecycle.ts`, `onboardingGoalCreation.ts`; R-W5-02, R-W5-05, R-W5-11, R-W5-14) moves to a new part, **07C**, run after 07B. In the shared-function table below, the onboarding rows that say "→ 07A" now mean 07C.
- **07A changes or probes** `src/server/data/subGoalData.ts`, `src/server/utils/emergencyGoalRecovery.ts`, `src/server/triggers/scheduler.ts`, `src/server/core/onboardingSubscriberGoal.ts`, `src/server/core/onboardingGoalState.ts`, `src/server/core/onboardingEligibility.ts`, `src/server/core/automaticGoalEligibility.ts`, `src/server/core/autoCreateNextGoal.ts`, `src/server/core/onboardingWarning.ts`, `src/server/core/onboardingLifecycle.ts`; focused suites `src/server/utils/emergencyGoalRecovery.test.ts`, `src/server/triggers/scheduler.test.ts`, `src/server/core/onboardingSubscriberGoal.test.ts`, `src/server/core/onboardingLifecycle.test.ts`, `src/server/core/automaticGoalEligibility.test.ts`, `src/server/core/autoCreateNextGoal.test.ts`, `src/server/core/automaticGoalRetry.test.ts`, `src/server/triggers/appChanged.test.ts`.
- **07B changes or probes** `src/server/triggers/appChanged.ts`, `src/server/jobs/automaticGoalRetry.ts`; focused suites `src/server/triggers/appChanged.test.ts`, `src/server/core/onboardingLifecycle.test.ts`, `src/server/core/onboardingSubscriberGoal.test.ts`, `src/server/utils/postStatus.test.ts`, `src/server/triggers/scheduler.test.ts`, `src/server/utils/emergencyGoalRecovery.test.ts`, `src/server/core/autoCreateNextGoal.test.ts`, `src/server/core/automaticGoalRetry.test.ts`.

<!-- prettier-ignore -->
| Shared function | Sweep order | Later edit boundary |
| --- | --- | --- |
| `src/server/triggers/postsUpdaterQueuedPosts.ts:updateQueuedPost` | 04A → 07A | unusable-goal emergency fallback rendering before edit; 04A owns deletion-related catch and item reporting |
| `src/server/core/autoCreateNextGoal.ts:loadCompletedSourceGoal` | 03A → 07A | repair of parseable, persisted goal fields after verification; 03A owns missing/invalid evidence decision |
| `src/server/core/onboardingGoalCreation.ts:runOnboardingCreation` | 03A → 07A | known eligible operation left in processing by a failed transition; 03A owns uncertainty |
| `src/server/core/onboardingGoalCreation.ts:checkOnboardingCreationHighlights` | 03A → 07A | verified created/existing outcome reporting, separate from unknown metadata deferral |
| `src/server/core/onboardingLifecycle.ts:reconcileOnboardingForLifecycleUnderLease` | 03A → 07A | confirmed historical upgrade migration and marker reconciliation after the eligibility check |
| `src/server/core/onboardingWarning.ts:processDueOnboardingReminder` | 05B → 07A | paused/disabled or settled delivery outcome under an acquired lease |
| `src/server/data/goalCompletionStatus.ts:checkCompletionStatusUnderLease` | 05A → 07A | durable completion result and successor status after a verified completion; 05A owns lease/deadline/contention |
| `src/server/core/onboardingSubscriberGoal.ts:processDueOnboardingSubscriberGoal` | 05C → 07A | invalid stored state after acquiring the lease |
| `src/server/triggers/postsUpdaterQueuedPosts.ts:loadQueuedPost` | 04A → 07A | stored post-kind or goal field decoding before the Reddit lookup; 04A owns availability and item reporting |

- **Parallel eligibility** Serial implementation within and between sweeps.

#### Decision IDs

D4–D6, D12, D14, D16. Sweep 07 proceeds on the defaults unless overridden.

#### Audit scope

- `C5-autogoal-successor` `1.04`, `1.08`, `3.05`, `3.07`, `4.02`, `4.06`, `4.07`, `4.10`, `5.01`, `5.02`, `5.03`, `5.04`, `5.08`, `5.09`, `5.10`, `6.04`, `6.06`, `6.07`, `7.02`, `7.04`, `7.05`, `7.07`, `7.09`, `8.01`, `8.02`, `8.03`, `8.04`, `8.05`, `8.07`, `9.03`, `9.05`, `9.07`, `10.03`, `10.10`, `12.04`, `13.01`, `13.02`, `13.03`, `13.05`, `13.06`, `13.09`.
- `C5-completion-detection` `1.03`, `1.04`, `1.08`, `3.07`, `4.07`, `4.09`, `5.01`, `5.02`, `5.03`, `5.04`, `5.07`, `5.08`, `5.09`, `5.10`, `6.03`, `6.04`, `6.07`, `7.05`, `7.06`, `7.07`, `8.01`, `8.02`, `8.04`, `8.06`, `8.07`, `8.08`, `9.03`, `9.07`, `10.08`, `10.09`, `10.10`, `12.04`, `13.03`, `13.05`, `13.06`, `13.09`.
- `C5-install` `1.04`, `1.08`, `4.01`, `4.03`, `4.04`, `4.09`, `5.01`, `5.02`, `5.03`, `5.04`, `5.06`, `5.07`, `5.08`, `5.09`, `5.10`, `6.05`, `6.06`, `6.07`, `6.08`, `9.03`, `9.05`, `9.06`, `9.07`, `9.08`, `10.04`, `10.09`, `10.10`, `13.03`, `13.05`, `13.08`.
- `C5-onboarding-goal` `1.04`, `1.06`, `1.08`, `3.07`, `4.01`, `4.03`, `4.04`, `4.05`, `4.06`, `4.07`, `4.09`, `5.01`, `5.02`, `5.03`, `5.04`, `5.07`, `5.08`, `5.09`, `5.10`, `6.05`, `6.06`, `6.07`, `6.08`, `7.02`, `7.03`, `7.05`, `7.06`, `7.09`, `8.02`, `8.03`, `8.04`, `8.05`, `8.06`, `8.07`, `8.08`, `9.02`, `9.03`, `9.05`, `9.06`, `9.07`, `10.01`, `10.02`, `10.04`, `10.06`, `10.07`, `10.08`, `10.09`, `10.10`, `12.03`, `12.04`, `12.06`, `13.02`, `13.03`, `13.05`, `13.06`, `13.07`, `13.08`.
- `C5-onboarding-warning` `1.04`, `1.06`, `1.08`, `4.01`, `4.02`, `4.03`, `4.04`, `4.05`, `4.06`, `4.07`, `4.09`, `4.10`, `5.01`, `5.03`, `5.04`, `5.06`, `5.07`, `5.10`, `6.05`, `6.06`, `6.07`, `6.08`, `7.02`, `7.05`, `7.06`, `7.08`, `7.09`, `8.01`, `8.03`, `8.04`, `8.05`, `8.06`, `8.07`, `8.08`, `9.03`, `9.05`, `9.06`, `9.07`, `10.01`, `10.02`, `10.04`, `10.06`, `10.08`, `10.09`, `10.10`, `12.03`, `12.04`, `12.06`, `13.01`, `13.02`, `13.03`, `13.05`, `13.06`, `13.08`, `13.09`.
- `C5-queued-post-update` `1.06`, `1.08`, `4.07`, `4.10`, `5.01`, `5.02`, `5.03`, `5.04`, `5.07`, `5.08`, `5.09`, `5.10`, `6.03`, `7.02`, `7.03`, `7.04`, `7.05`, `7.09`, `8.01`, `8.04`, `8.07`, `9.03`, `9.04`, `9.06`, `10.04`, `10.05`, `10.09`, `10.10`, `12.04`, `13.01`, `13.06`, `13.07`.
- `C5-upgrade` `1.04`, `1.08`, `4.01`, `4.02`, `4.03`, `4.04`, `4.09`, `5.01`, `5.02`, `5.03`, `5.04`, `5.06`, `5.07`, `5.08`, `5.10`, `6.05`, `6.06`, `6.07`, `6.08`, `9.03`, `9.05`, `9.06`, `9.07`, `9.08`, `10.01`, `10.02`, `10.04`, `10.09`, `10.10`, `13.02`, `13.03`, `13.05`, `13.08`.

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
| A · `src/server/triggers/modAction.ts:handleManagedPostModAction` R-S9-10 | trigger: onModAction / cron: posts-updater-job → scheduled jobs | `if (!event.targetPost) {` (L117). | Log unavailable moderator and preserve queued/verified displacement without making destructive assumptions. | Yes |
| A · `src/server/core/highlightReconciliation.ts:logHighlightEnsurance` R-W6-02 | onboarding, AutoGoal, repair / repair and lifecycle reconciliation | `logDiagnostic("info", "onboarding_goal_highlight_ensurance_completed", {` (L591). | Report verified re-pin versus already pinned and unavailable evidence distinctly. | Baseline evidence check |
| A · `src/server/core/goalHealth.ts:runGoalHealthCheck` R-W6-03 | cron: posts-updater-job | `await Promise.race([checkGoalHealth({ ...options, now }), timeout]);` (L112). Health scan outcome comes from the downstream inventory checker. | Queue repair only from a verified missing-goal observation and keep interest due after a partial scan. Later edit is limited to the branch listed in Fix scope. | Baseline evidence check |
| A · `src/server/core/goalHealth.ts:canRead` R-W6-03 | cron: posts-updater-job | `const canRead = () => remainingMs(deadlineMs, saveReserveMs, now()) > 0;` (L135). | Advance the scan only within budget and report a distinguishable truncated result. | Baseline evidence check |
| A · `src/server/core/goalHealth.ts:checkGoalHealth` R-W6-03 | cron: posts-updater-job | `const state = await claimHealthCheck(redis, deadlineMs, now);` (L133). | Queue or retain repair only when inspection can positively identify the eligible missing goal. | Baseline evidence check |
| A · `src/server/core/goalHealth.ts:inspectMissingGoal` R-W6-03 | cron: posts-updater-job | `if (queueTruncated \|\| !canRead()) return;` (L464). | Return explicit incomplete or absent evidence without treating an unobserved goal as deleted. | Baseline evidence check |
| A · `src/server/core/goalHealth.ts:readState` R-W6-04 | cron: posts-updater-job | `if (raw === undefined) return;` (L145). | Distinguish invalid observation from absent observation and retain recoverable health checks. | Yes |
| A · `src/server/core/goalHealth.ts:saveObservation` R-W6-04 | cron: posts-updater-job | `if (warn && missing) logDiagnostic("warn", "goal_missing", missing);` (L238). | Persist a verified observation without advancing after failed or incomplete inventory. | Yes |
| A · `src/server/core/appAccountHealth.ts:checkAppAccountHealth` R-W6-05 | cron gates, creation preflight | `return recordUnhealthyAppAccount(check, inspection, previousRetry, notify);` (L145). | Preserve prior health and due recovery when permission lookup is uncertain. | Baseline evidence check |
| A · `src/server/core/appAccountHealth.ts:recordHealthyAppAccount` R-W6-05 | cron gates, creation preflight | `!(await updateRecoveryState(redis, recovery, {` (L205). | Report one verified restoration transition and preserve identity of concurrent incident. | Baseline evidence check |
| A · `src/server/data/appAccountHealthRetry.ts:scheduleAppAccountHealthRetry` R-W6-05 | cron gates, creation preflight | `await redis.hSet(` (L41). | Round-trip pending retry fields and keep due time and attempts on failed reads. | Baseline evidence check |
| A · `src/server/core/appAccountRecovery.ts:processAppAccountRecovery` R-W6-06 | runJob: app-account-recovery-job | `return await recoverAppAccount({` (L332). After claim succeeds, the dispatcher returns the recovery result. | Distinguish a verified restored account from a deferred incident and log the transition once. Later edit is limited to the branch listed in Fix scope. | Baseline evidence check |
| A · `src/server/core/appAccountRecovery.ts:retryOrExhaust` R-W6-06 | runJob: app-account-recovery-job | `return { status: terminalStatus, incidentToken: state.incidentToken };` (L705). | Persist bounded attempt/exhaustion and report reason while retaining other incident work. | Baseline evidence check |
| A · `src/server/routes/internalSystem.ts:registerAppAccountRecoveryJobRoute` R-W6-06 | runJob: app-account-recovery-job | `const result = await processAppAccountRecovery({` (L197). The scheduler route calls the worker for matching current incident. | Expose the verified restoration or notice outcome returned by the worker without sending a second notice on replay. Later edit is limited to the branch listed in Fix scope. | Baseline evidence check |
| A · `src/server/core/scheduledPostDisplacement.ts:checkScheduledDisplacement` R-W6-07 | cron: posts-updater-job → scheduled jobs | `return true;` (L276). | Keep a deferred check due with a reason; expired or confirmed invalid checks log once. | Baseline evidence check |
| A · `src/server/core/scheduledPostDisplacement.ts:repinGoal` R-W6-07 | cron: posts-updater-job → scheduled jobs | `if (!isMissingPostError(error, postId)) throw error;` (L70). | Log verified re-pin success versus skipped outcome and clear only the verified item's due entry. Later edit is limited to the branch listed in Fix scope. | Baseline evidence check |
| A · `src/server/core/appRepair.ts:reconcileRepairHighlights` | repair and lifecycle reconciliation | `ensureExistingSubscriberGoalHighlighted({` (L423). | Report the verified re-pin with the existing stored repair reason; outcome uses the 03A unknown-inventory distinction. Later edit is limited to the branch listed in Fix scope. | Baseline evidence check |
| B · `src/server/core/onboardingLifecycle.ts:reconcileLifecycleExistingGoal` | repair and lifecycle reconciliation | `await reconcileProtectedUpgrade(work, highlighted, highlighted.postId);` (L450). | Attach persisted repair reason/actual verified re-pin without overriding decision state. | Baseline evidence check |
| A · `src/server/routes/internalSystem.ts:registerInternalSystemRoutes` | C6-mod-action · trigger: onModAction | `registerAppInstallRoute(router);` (L28). | Use only as real router harness; registered paths preserve existing scheduler and trigger delivery. Guard or registration evidence only. | If cell evidence is missing |
| A · `src/server/triggers/modAction.ts:onModAction` | C6-mod-action · trigger: onModAction | `await handleManagedPostModAction(event, appSettings, isAuthority);` (L41). | Malformed/unresolved moderator events log with no mutation; eligible events still enter displacement. | If cell evidence is missing |
| B · `src/server/core/goalDiscovery.ts:findValidSubscriberGoals` | C6-highlight-reconciliation · onboarding, AutoGoal, repair | `return { ...diagnostics, candidates, removedActiveGoals, unknownPostIds };` (L251). | Propagate completeness of inventory when absence cannot be established. Guard only; implementation 03A. | If cell evidence is missing |
| A · `src/server/core/highlightReconciliation.ts:ensureExistingSubscriberGoalHighlighted` | C6-highlight-reconciliation · onboarding, AutoGoal, repair | `return withCommunityGoalMutationLease(` (L85). | Preserve active canonical ownership on uncertain evidence and keep caller-observable repair result. | If cell evidence is missing |
| B · `src/server/utils/communityHighlights.ts:highlightAndVerifyPost` | C6-highlight-reconciliation · onboarding, AutoGoal, repair | `return createFailedHighlightResult(post.id, "verification", budgetError);` (L109). | Treat a Reddit highlight acknowledgement as provisional until the matching post is verified. | If cell evidence is missing |
| B · `src/server/jobs/scheduled.ts:dispatchScheduledJobs` | C6-app-repair · cron: posts-updater-job → scheduled jobs | `await dispatchDueJobs(` (L17). | Return dispatched outcomes to the cron reporter rather than silently dropping the result map. Guard only; implementation 06A. | If cell evidence is missing |
| A · `src/server/core/appRepair.ts:processDueAppRepair` | C6-app-repair · cron: posts-updater-job → scheduled jobs | `if (outcome === "complete" \|\| outcome === "retry") return outcome;` (L73). | Expose the due repair outcome and keep its pending job on uncertain phase failure. | If cell evidence is missing |
| B · `src/server/data/updaterData.ts:queueUpdates` | C6-app-repair · cron: posts-updater-job → scheduled jobs | `await redis.zAdd(updatesKey, ...members);` (L72). | Ensure persistent queue entries only for verified due targets, keeping members on a failed batch. | If cell evidence is missing |
| A · `src/server/core/scheduledPostDisplacement.ts:createScheduledPostDisplacementJob` | C6-scheduled-post-displacement · cron: posts-updater-job → scheduled jobs | `return defineDueJob({` (L143). | Return explicit acted, skipped or deferred status for a displacement job and preserve pending work. | If cell evidence is missing |
| B · `src/server/triggers/scheduler.ts:appAccountHealthAllowsPermissionWork` | C6-app-account-health · cron gates, creation preflight | `return health?.healthy ?? true;` (L66). | Unknown health defers permission work and logs the reason; verified healthy state opens the gate. Guard only; implementation 06A. | If cell evidence is missing |
| A · `src/server/core/appAccountRecovery.ts:scheduleAppAccountRecovery` | C6-app-account-recovery · runJob: app-account-recovery-job | `const jobId = await scheduler.runJob({` (L198). | Keep incident retry evidence on failed scheduler delivery and report outcome. | If cell evidence is missing |

#### Fixture and mock boundary

<!-- prettier-ignore -->
| Part | Entry point and positive control |
| --- | --- |
| 08A | onModAction, app-account-recovery route and due scheduled displacement. |
| 08B | posts-updater invokes goal-health and app-repair; include lifecycle highlight fixture. Return partial listing/S7 after first candidate; assert read budget consumed and existing owner still present. |

#### Proven fixture

#### Injected fault

<!-- prettier-ignore -->
| Part | Fault shape, boundary and control |
| --- | --- |
| 08A | Inject missing moderator or S4 vs S7 at permission/re-pin; positive control is stored scheduled displacement or verified preexisting incident. |
| 08B | Return partial listing/S7 after first candidate; assert read budget consumed and existing owner still present. |

#### Regression and guard cases

Seed incident, repair reason and mixed highlighted inventory. Verify real repin versus already-pinned, one restoration event, retry after truncated check and no removal of ambiguous/moderator highlights.

#### Stored state

<!-- prettier-ignore -->
| Part | Before | After injected fault | After replay | Forbidden side effect |
| --- | --- | --- | --- | --- |
| 08A | scheduled_post_displacement_v1, pending index, app_account_recovery_v1_state, app_account_health_v1_state. | Preserve repair and disposition under uncertain identity/permission. Retry remains indexed. | Verified recovery reports one transition; later stable health stays quiet. | Removing ambiguous/moderator highlight or double notices. |
| 08B | goal_health_check_v1, app_repair_community_highlights_v3_state and highlight/canonical record. | Partial result preserves credible old observation and future repair. No health false positive. | Repair replays once and reports persisted reason/outcome. | Treat a truncated inventory as missing or healthy. |

#### Fix scope (if the regression fails)

Health/account recovery, then displacement, mod action and repair context. Carry repair reason and target from the stored job.

- **08A changes or probes** `src/server/triggers/modAction.ts`, `src/server/core/highlightReconciliation.ts`, `src/server/core/goalHealth.ts`, `src/server/core/appAccountHealth.ts`, `src/server/data/appAccountHealthRetry.ts`, `src/server/core/appAccountRecovery.ts`, `src/server/routes/internalSystem.ts`, `src/server/core/scheduledPostDisplacement.ts`, `src/server/core/appRepair.ts`; focused suites `src/server/core/raceConditions.test.ts`, `src/server/core/highlightReconciliation.test.ts`, `src/server/utils/communityHighlights.test.ts`, `src/server/core/goalHealth.test.ts`, `src/server/core/appAccountHealth.test.ts`, `src/server/core/appAccountRecovery.test.ts`, `src/server/core/scheduledPostDisplacement.test.ts`, `src/server/core/appRepair.test.ts`, `src/server/jobs/runner.test.ts`.
- **08B changes or probes** `src/server/core/onboardingLifecycle.ts`, `src/server/utils/communityHighlights.ts`, `src/server/data/updaterData.ts`; focused suites `src/server/core/onboardingLifecycle.test.ts`, `src/server/core/highlightReconciliation.test.ts`, `src/server/utils/communityHighlights.test.ts`, `src/server/core/appRepair.test.ts`, `src/server/jobs/runner.test.ts`, `src/server/triggers/scheduler.test.ts`, `src/server/core/appAccountHealth.test.ts`.

<!-- prettier-ignore -->
| Shared function | Sweep order | Later edit boundary |
| --- | --- | --- |
| `src/server/core/goalHealth.ts:runGoalHealthCheck` | 06A → 08A | verified observation and repair scheduling after a completed scan; 06A owns run-level outcome |
| `src/server/core/appAccountRecovery.ts:processAppAccountRecovery` | 05A → 08A | confirmed healthy transition and incident status reporting, after the 05A claim/budget branch |
| `src/server/routes/internalSystem.ts:registerAppAccountRecoveryJobRoute` | 06C → 08A | confirmed restoration or notice outcome payload; 06C owns route failure classification |
| `src/server/core/scheduledPostDisplacement.ts:repinGoal` | 04B → 08A | verified successful re-pin logging, separate from missing/uncertain lookup |
| `src/server/core/appRepair.ts:reconcileRepairHighlights` | 03A → 08A | verified re-pin result and persisted repair reason, separate from unknown inventory |

- **Parallel eligibility** Serial implementation within and between sweeps.

#### Decision IDs

D8, D15, D17. Sweep 08 proceeds on the defaults unless overridden.

#### Audit scope

- `C6-app-account-health` `3.07`, `3.09`, `4.02`, `4.07`, `5.02`, `5.03`, `5.04`, `5.08`, `5.10`, `6.05`, `6.06`, `6.08`, `7.02`, `7.03`, `7.04`, `7.05`, `7.06`, `7.07`, `8.01`, `8.02`, `8.04`, `8.05`, `8.07`, `8.08`, `9.03`, `9.05`, `9.06`, `10.05`, `12.01`, `12.04`, `13.01`, `13.02`, `13.03`, `13.05`, `13.06`, `13.09`.
- `C6-app-account-recovery` `1.08`, `3.06`, `3.07`, `3.09`, `4.01`, `4.02`, `4.03`, `4.07`, `4.10`, `5.01`, `5.03`, `5.04`, `5.08`, `5.10`, `6.05`, `6.06`, `6.08`, `7.02`, `7.05`, `7.09`, `8.01`, `8.02`, `8.03`, `8.04`, `8.07`, `9.03`, `9.05`, `9.06`, `12.01`, `12.04`, `13.01`, `13.02`, `13.03`, `13.05`, `13.06`, `13.09`.
- `C6-app-repair` `1.08`, `4.04`, `4.05`, `4.07`, `4.10`, `5.03`, `5.04`, `5.09`, `5.10`, `7.02`, `7.03`, `7.05`, `8.04`, `8.05`, `8.07`, `9.03`, `10.06`, `10.07`, `10.10`, `12.04`, `13.05`.
- `C6-goal-health` `3.05`, `4.04`, `4.07`, `4.10`, `5.03`, `5.04`, `5.10`, `6.05`, `6.07`, `7.02`, `7.06`, `7.08`, `7.09`, `8.01`, `8.04`, `8.05`, `8.07`, `8.08`, `9.06`, `9.07`, `9.08`, `10.01`, `10.02`, `10.04`, `10.05`, `10.07`, `10.09`, `13.01`, `13.02`, `13.06`, `13.08`.
- `C6-highlight-reconciliation` `1.04`, `1.08`, `3.05`, `3.06`, `4.06`, `4.07`, `4.10`, `5.01`, `5.02`, `5.03`, `5.04`, `5.05`, `5.07`, `5.09`, `5.10`, `6.03`, `6.04`, `7.02`, `7.03`, `7.05`, `7.07`, `8.04`, `8.05`, `9.03`, `9.08`, `10.08`, `12.04`, `13.02`, `13.05`, `13.09`.
- `C6-mod-action` `1.05`, `3.06`, `3.08`, `4.02`, `4.10`, `5.01`, `5.03`, `5.04`, `5.08`, `5.10`, `6.05`, `6.08`, `10.05`.
- `C6-scheduled-post-displacement` `1.05`, `3.06`, `3.07`, `3.08`, `4.02`, `4.04`, `4.10`, `5.01`, `5.03`, `5.04`, `5.06`, `5.07`, `5.10`, `6.06`, `7.05`, `7.06`, `7.08`, `8.04`, `8.05`, `8.06`, `8.07`, `8.08`, `9.05`, `10.05`, `10.06`, `10.09`, `12.03`, `12.04`, `13.02`, `13.03`, `13.05`, `13.08`.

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
| A · `devvit.json:triggers` R-S3-02 | click: Join button / menu: Erase Another User's Data → form / menu: Remove My Own Data → form | `"onPostCreate": "/internal/triggers/on-post-create"` (L107). | Guard against unsupported account-deletion trigger assumptions. Erasure and retention work through supported entries. | Yes |
| A · `src/server/data/subscriberTracking.ts:persistAcceptedSubscriberTracking` R-S3-02, R-S5-01 | click: Join button / click: Join button / click: Tiny join button | `if (currentGeneration !== input.erasureGeneration) {` (L114). Existing fence check compares generation before the operation write. | Reject incompatible legacy generation input before mutation and keep matching acceptance recoverable. Later edit is limited to the branch listed in Fix scope. | Yes |
| A · `src/server/data/recentSubscribers.ts:addRecentSubscriberPostIndex` R-S5-01 | click: Join button / click: Tiny join button / menu: Erase Another User's Data → form / menu: Remove My Own Data → form | `if (normalizeUsername(displayedUsername ?? "") !== normalized) {` (L75). The branch validates the current displayed username before touching the index. | Honor compatible legacy order/username on confirmed ownership; do not attach a post to a stale owner. Later edit is limited to the branch listed in Fix scope. | Yes |
| A · `src/server/data/appAccountHealthRetry.ts:scheduleAppAccountHealthRetry` R-S5-03 | cron gates, creation preflight / menu: Erase Another User's Data → form / menu: Remove My Own Data → form / click: Join button | `await redis.hSet(` (L41). | Round-trip pending retry fields and keep due time and attempts on failed reads. Guard only; implementation 08A. | Baseline evidence check |
| A · `src/server/data/recentSubscriberErasure.ts:eraseSubscriberOrdersById` R-S5-03 | menu: Erase Another User's Data → form / menu: Remove My Own Data → form | `const current = await redis.get(generationKey);` (L38). | Resume at the last verified cursor and keep another user's/newer generation untouched. | Baseline evidence check |
| A · `src/server/data/recentSubscriberOrder.ts:parseRecentSubscriberOrder` R-S5-03, R-S9-02 | cron gates, creation preflight / menu: Erase Another User's Data → form / menu: Remove My Own Data → form / click: Join button | `return value as RecentSubscriberOrder;` (L36). | Distinguish malformed raw order evidence from a legitimately absent field; sanitize reason. | Baseline evidence check |
| A · `src/server/routes/internalUi.eraseData.ts:registerEraseDataFormRoute` R-S9-04 | menu: Erase Another User's Data → form | `await untrackSubscriberById(redis, resolvedUserId, resolvedUsername);` (L167). | Report full success only after every matching store, including the legacy username index, is confirmed clear. Later edit is limited to the branch listed in Fix scope. | Yes |
| A · `src/server/data/recentSubscribers.ts:eraseFromRecentSubscribers` R-S9-04 | menu: Erase Another User's Data → form | `const [value, orderRaw, currentIndexRaw] = await Promise.all([` (L156). The erasure uses stored username/order/index to establish the applicable references. | Use only matching legacy order/index evidence to scope recent-subscriber cleanup. Later edit is limited to the branch listed in Fix scope. | Yes |
| A · `src/server/data/subscriberStats.ts:untrackSubscriberById` R-S9-04 | menu: Erase Another User's Data → form | `await eraseFromRecentSubscribers(redis, username, userId);` (L216). | Confirm all targeted stores cleared before reporting full erasure, retaining unresolved legacy index cleanup. | Yes |
| A · `src/server/routes/internalUi.eraseData.ts:registerEraseMyDataFormRoute` R-S9-05 | menu: Remove My Own Data → form | `currentUsername = await reddit.getCurrentUsername();` (L260). | Map unresolved username/recent-index cleanup to an explicit partial result and retain pending cleanup. Later edit is limited to the branch listed in Fix scope. | Yes |
| A · `src/server/data/sourcePostDeletion.ts:parseIntent` R-S9-16 | cron: posts-updater-job → scheduled jobs / menu: Delete This Goal → form / click: Join button / cron: posts-updater-job / client after a lost subscribe response / mod action / deletion cleanup / click: Tiny join button | `const value = JSON.parse(raw) as Partial<SourcePostDeletionIntent>;` (L44). | Treat malformed deletion intent as invalid evidence and preserve a repair opportunity instead of returning a proof of absence. | Baseline evidence check |
| A · `src/server/data/subscriberTrackingRecord.ts:decodePendingUsernameOwnership` R-S9-16 | cron: posts-updater-job → scheduled jobs / menu: Delete This Goal → form / click: Join button / cron: posts-updater-job / client after a lost subscribe response / mod action / deletion cleanup / click: Tiny join button | `const value = JSON.parse(raw) as Partial<PendingUsernameOwnership>;` (L62). | Reject mismatched/malformed ownership without adopting a different subscriber generation. | Baseline evidence check |
| A · `src/server/data/subscriptionAttempt.ts:hasAcceptanceEvidenceShape` R-S9-16 | cron: posts-updater-job → scheduled jobs / menu: Delete This Goal → form / click: Join button / cron: posts-updater-job / client after a lost subscribe response / mod action / deletion cleanup / click: Tiny join button | `if (!value \|\| typeof value !== "object") return false;` (L76). | Require a matching well-formed post/user/attempt before treating acceptance as confirmed. | Baseline evidence check |
| B · `src/server/data/crosspostData.ts:getCrosspostDeletionMarker` R-S9-16 | cron: posts-updater-job → scheduled jobs / menu: Delete This Goal → form / click: Join button / cron: posts-updater-job / client after a lost subscribe response / mod action / deletion cleanup / click: Tiny join button | `const value = JSON.parse(raw) as Partial<CrosspostDeletionMarker>;` (L474). | Log invalid marker as uncertain, preserving unreadable or unreconciled cleanup work. | Baseline evidence check |
| B · `src/server/data/ctaActivity.ts:recordCtaClick` R-W2-03 | click: CTA button | `if (!viewerIdentity) return;` (L161). | Record one eligible click and report why an invalid or untracked click did not count. | Baseline evidence check |
| B · `src/client/app/hooks/useGoalAppSubscription.ts:useGoalAppSubscription` | C2-join-goal · click: Join button | `void performSubscribe().catch((error: unknown) => {` (L130). | Keep current joined state truthful on request failure and permit the same attempt to reconcile. | If cell evidence is missing |
| B · `src/client/hooks/subGoal/subscriptionRequests.ts:requestSubscribeJson` | C2-join-goal · click: Join button | `if (validate && !validate(payload)) {` (L111). Even a successful fetch returns a failure on invalid response shape. | Unvalidated post/user/attempt response is not a successful join; keep the same attempt pending. Later edit is limited to the branch listed in Fix scope. | If cell evidence is missing |
| B · `src/server/routes/public/subscribe.ts:registerSubscribeRoutes` | C2-join-goal · click: Join button | `const subscriberCreated = await completeSubscribeTracking({` (L141). The authorized handler calls completion/tracking after it reads attempt evidence. | Reconcile the acknowledged attempt to the verified post/user; do not claim success from a partial response. Later edit is limited to the branch listed in Fix scope. | If cell evidence is missing |
| B · `src/client/subscribe-only/useTinySubscription.ts:useTinySubscription` | C2-join-tiny · click: Tiny join button | `void performSubscribe().catch((error: unknown) => {` (L68). | Report failed Tiny join and avoid a false joined animation or duplicate attempt. | If cell evidence is missing |
| B · `src/client/hooks/subGoal/subscriptionRequests.ts:reconcileSubscriptionStatus` | C2-subscription-reconcile · client after a lost subscribe response | `return { outcome: "confirmed", state: refreshedState };` (L292). | Reflect acknowledged post/user/attempt only; unresolved stays pending with reason. | If cell evidence is missing |
| A · `src/server/data/subscriptionAttempt.ts:getSubscriptionAcceptanceEvidence` | C2-subscription-reconcile · client after a lost subscribe response | `if (!raw) return;` (L104). | Distinguish missing acceptance from malformed or mismatched evidence; do not infer a successful join. | If cell evidence is missing |
| B · `src/client/hooks/subGoal/useSubGoalRealtime.ts:useSubGoalRealtime` | C2-realtime-updates · server realtime publish after a join | `if (!prev \|\| prev.postHeight === "tiny" \|\| prev.postHeight === "cta") {` (L42). The payload patch depends on previous view state and excludes Tiny/CTA for this branch. | Wrong-generation or invalid event payload cannot change the currently accepted view state. Later edit is limited to the branch listed in Fix scope. | If cell evidence is missing |
| B · `src/client/app/components/AfterSubscribeButton.tsx:AfterSubscribeButton` | C2-after-subscribe-target · click: post-join action | `void handleClick().catch((error: unknown) => {` (L224). | If destination resolution fails, keep the validated fallback or show a safe localized error. | If cell evidence is missing |
| B · `src/server/routes/public/afterSubscribeTarget.ts:registerAfterSubscribeTargetRoutes` | C2-after-subscribe-target · click: post-join action | `if (!actions.secondary \|\| actions.secondary.type !== selector) {` (L66). The target handler rejects the missing or wrong validated selector before generating a response. | Only a positively validated target is exposed for navigation; missing or mismatched selector remains safe. Later edit is limited to the branch listed in Fix scope. | If cell evidence is missing |
| B · `src/client/app/components/afterSubscribeTargetValidation.ts:isAfterSubscribeTargetResponse` | C2-after-subscribe-target · click: post-join action | `return Boolean(` (L9). | Reject malformed destination payload without navigation. | If cell evidence is missing |
| C · `src/client/app/hooks/useGoalPageActions.ts:useGoalPageActions` | C2-cta-click · click: CTA button | `if (returnNoticeTimeoutRef.current) {` (L74). | Surface CTA action failure without losing the last safe displayed state. | If cell evidence is missing |
| C · `src/server/routes/public/ctaClick.ts:registerCtaClickRoutes` | C2-cta-click · click: CTA button | `await recordCtaClick(` (L30). The handler records only after request validation. | An authorized and eligible click increments its intended counter once; ineligible inputs record no click. Later edit is limited to the branch listed in Fix scope. | If cell evidence is missing |
| C · `src/client/app/hooks/useNotificationSettings.ts:useNotificationSettings` | C2-notification-settings · click: notification switch | `const result = await requestJsonWithRetry<NotificationSettingsResponse>(` (L43). | Roll back optimistic preference to the last confirmed saved state on failure. | If cell evidence is missing |
| C · `src/server/routes/public/notificationSettings.ts:registerNotificationSettingsRoutes` | C2-notification-settings · click: notification switch | `if (enabled !== body.enabled) {` (L83). The write path reads back preference and checks it against the requested value. | Use the verified read-back only, keeping the prior UI state when the persisted update is unknown. Later edit is limited to the branch listed in Fix scope. | If cell evidence is missing |
| C · `src/server/triggers/scheduler.ts:runMaintenanceMigrations` | C2-tracking-repair · cron: posts-updater-job | `const summary = await processLegacyAfterSubscribeActionMigrationBatch(` (L239). | Retain both migration calls and surface each acted, skipped or failed outcome; inventory does not edit this function. Guard only; implementation 05A. | If cell evidence is missing |
| A · `src/server/data/subscriberTrackingRepair.ts:processSubscriberTrackingRepairs` | C2-tracking-repair · cron: posts-updater-job | `for (const entry of entries) {` (L146). | Give each attempted repair an isolated outcome and retain never-attempted work with next cursor. | If cell evidence is missing |
| A · `src/server/routes/internalUi.eraseData.ts:registerEraseDataRoutes` | C2-erase-other-user · menu: Erase Another User's Data → form | `registerEraseMyDataMenuRoute(router);` (L29). | Exercise both registered self/mod erase entry points with separate scoped stores. | If cell evidence is missing |
| A · `src/server/data/subscriberTrackingErasure.ts:findPendingSubscriberUserIdByUsername` | C2-erase-other-user · menu: Erase Another User's Data → form | `return decodePendingUsernameOwnership(` (L120). | Fail closed on invalid pending ownership and keep scoped erasure recoverable when lookup is inconclusive. | If cell evidence is missing |

#### Fixture and mock boundary

<!-- prettier-ignore -->
| Part | Real entry point | Positive control |
| --- | --- | --- |
| 09A | POST /internal/form/erase-data and POST /internal/form/erase-my-data | Each fixture includes old and current stores/fences. Assert matching username/ID branch executed. |
| 09A | POST posts-updater with due tracking repair | Observe indexed accepted op and erasure generation checked. Inject malformed Redis tracking/ownership value and replay another valid operation independently. |
| 09B | Mount Classic App and Tiny App, then invoke /api/subscribe through their real client handling | Observe join attempt/acceptance. |
| 09B | Drive realtime update and /api/after-subscribe-target through real client/route in separate fixtures | Observe subscription update or target read. |
| 09B | GET acceptance status through /api/refresh or its actual client reconciliation request | Assert persisted post/user/attempt match. |
| 09C | Activate CTA through /api/cta-click and change notification preferences through their client and route | Observe eligible click/setting while remote store works. |

#### Proven fixture

#### Injected fault

<!-- prettier-ignore -->
| Part | Entry fixture | Injection and expected boundary behavior |
| --- | --- | --- |
| 09A | POST /internal/form/erase-data and POST /internal/form/erase-my-data | Each fixture includes old and current stores/fences. Assert matching username/ID branch executed, then fail lookup or a specific Redis cleanup. |
| 09A | POST posts-updater with due tracking repair | Observe indexed accepted op and erasure generation checked. Inject malformed Redis tracking/ownership value and replay another valid operation independently. |
| 09B | Mount Classic App and Tiny App, then invoke /api/subscribe through their real client handling | Observe join attempt/acceptance before S9 lost response; reuse the original attempt ID on replay. |
| 09B | Drive realtime update and /api/after-subscribe-target through real client/route in separate fixtures | Observe subscription update or target read; inject bad response or S7. Existing validated view/URL stays safe. |
| 09B | GET acceptance status through /api/refresh or its actual client reconciliation request | Assert persisted post/user/attempt match before switching to malformed acceptance. No joining based on wrong attempt. |
| 09C | Activate CTA through /api/cta-click and change notification preferences through their client and route | Observe eligible click/setting while remote store works, then inject S7 write or S9 transport independently. Verify no double increment or fabricated preference. |

#### Regression and guard cases

Seed stats, username/ID indexes, order fields and fences; demonstrate original join and cleanup. Failed lookup cannot produce full-success erasure, delete other data or resurrect a subscriber on retry.

#### Stored state

<!-- prettier-ignore -->
| Part | Before | After injected fault | After replay | Forbidden side effect |
| --- | --- | --- | --- | --- |
| 09A | subscriber_stats, subscriber_stats_by_user_id, username and recent-post indexes, subscriber_tracking_queue_v1 and erasure fence. | Any unverified store prevents full-success; concurrent newer generation and unrelated rows remain. | Resume outstanding scoped cleanup across all known stores, consume correct fence. | Wrong-user erasure or resurrecting data from accepted join replay. |
| 09B | subscription_acceptance:<attempt>, subscription_attempt:<attempt>, subscriber_tracking_pending_by_operation_v1 and subscriber_goals recent fields. | Accepted op remains due and no second acceptance is implied by unknown response. Target and UI use validated state. | Same attempt reconciles once and keeps the current generation. | Duplicate subscription event or stale destination navigation. |
| 09C | cta_click_activity:<post>:<day>, cta_click_claim_v1:<digest> or anonymous claim, Reddit notification preference and subscriber_tracking_queue_v1. | Rejected click does not increment; failed persist leaves previous preference. Deferred repair stays due. | Valid retry counts or saves once and shows real server state. | Count rejected click, displays false saved state or clears other user's repair. |

#### Fix scope (if the regression fails)

Tracking and repair, then both erasure entry points and parser round trips, then CTA/settings/live state. Check parser behavior at each owning path.

- **09A changes or probes** `src/server/data/subscriberTracking.ts`, `src/server/data/subGoalData.ts`, `src/server/data/recentSubscriberErasure.ts`, `src/server/data/recentSubscriberOrder.ts`, `src/server/routes/internalUi.eraseData.ts`, `src/server/data/subscriberStats.ts`, `src/server/data/sourcePostDeletion.ts`, `src/server/data/subscriptionAttempt.ts`; focused suites `src/server/data/subscriberTracking.test.ts`, `src/server/triggers/scheduler.test.ts`, `src/server/routes/internalUi.eraseData.test.ts`, `src/server/data/recentSubscriberOrder.test.ts`, `src/server/data/subscriberStats.test.ts`, `src/server/data/subscriptionAttempt.test.ts`, `src/client/hooks/useSubGoal.test.tsx`.
- **09B changes or probes** `src/server/data/crosspostData.ts`, `src/server/data/ctaActivity.ts`, `src/client/app/hooks/useGoalAppSubscription.ts`, `src/client/hooks/subGoal/subscriptionRequests.ts`, `src/server/routes/public/subscribe.ts`, `src/client/subscribe-only/useTinySubscription.ts`, `src/client/hooks/subGoal/useSubGoalRealtime.ts`, `src/client/app/components/AfterSubscribeButton.tsx`, `src/server/routes/public/afterSubscribeTarget.ts`, `src/client/app/components/afterSubscribeTargetValidation.ts`; focused suites `src/server/data/crosspostData.test.ts`, `src/server/data/ctaActivity.test.ts`, `src/server/routes/publicApi.test.ts`, `src/server/data/subscriberTracking.test.ts`, `src/server/data/subscriptionAttempt.test.ts`, `src/client/hooks/useSubGoal.test.tsx`, `src/client/subscribe-only/SubscribeOnlyApp.test.tsx`, `src/client/app/components/AfterSubscribeButton.test.tsx`, `src/client/app/components/afterSubscribeTargetValidation.test.ts`.
- **09C changes or probes** `src/client/app/hooks/useGoalPageActions.ts`, `src/server/routes/public/ctaClick.ts`, `src/client/app/hooks/useNotificationSettings.ts`, `src/server/routes/public/notificationSettings.ts`; focused suites `src/server/data/ctaActivity.test.ts`, `src/server/routes/publicApi.test.ts`, `src/client/app/hooks/useNotificationSettings.test.tsx`, `src/client/app/pages/NotificationSettingsPage.test.tsx`, `src/server/triggers/scheduler.test.ts`, `src/server/data/subscriberTracking.test.ts`.

<!-- prettier-ignore -->
| Shared function | Sweep order | Later edit boundary |
| --- | --- | --- |
| `src/server/data/subscriberTracking.ts:persistAcceptedSubscriberTracking` | 02A → 09A | validation of old acceptance/ownership and erasure-fence inputs before WATCH |
| `src/server/data/recentSubscribers.ts:addRecentSubscriberPostIndex` | 02A → 09A | legacy username/recent-order validation before WATCH |
| `src/server/routes/internalUi.eraseData.ts:registerEraseDataFormRoute` | 05B → 09A | partial-versus-full success response after verified erasure; 05B owns deadline defer |
| `src/server/data/recentSubscribers.ts:eraseFromRecentSubscribers` | 02A → 09A | legacy username-index resolution before the existing transaction |
| `src/server/routes/internalUi.eraseData.ts:registerEraseMyDataFormRoute` | 05B → 09A | partial-versus-full success response after evidence; 05B owns deadline defer |
| `src/client/hooks/subGoal/subscriptionRequests.ts:requestSubscribeJson` | 06B → 09B | response acceptance mapping after successful fetch; 06B owns transport diagnostic |
| `src/server/routes/public/subscribe.ts:registerSubscribeRoutes` | 06B → 09B | acceptance verification after authorized and validated request; 06B owns rejection logging |
| `src/client/hooks/subGoal/useSubGoalRealtime.ts:useSubGoalRealtime` | 06B → 09B | payload generation validation after a successful event; 06B owns transport diagnostic |
| `src/server/routes/public/afterSubscribeTarget.ts:registerAfterSubscribeTargetRoutes` | 06B → 09B | validated destination response after successful request; 06B owns rejection logging |
| `src/server/routes/public/ctaClick.ts:registerCtaClickRoutes` | 06B → 09C | eligible click persistence after input validation; 06B owns malformed request reporting |
| `src/server/routes/public/notificationSettings.ts:registerNotificationSettingsRoutes` | 06B → 09C | confirmed preference update after validation; 06B owns transport/rejection diagnostics |

- **Parallel eligibility** Serial implementation within and between sweeps.

#### Decision IDs

D7, D8, D18. Sweep 09 proceeds on the defaults unless overridden.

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
| A · `src/server/routes/internalUi.createGoalFollowUp.ts:respondToMissingFollowUpDraft` R-S9-06, R-W4-04 | form: *FollowUpForm / creation retry / cron | `const recovery = await recoverSubscriberGoalCreation({` (L338). | Map successfully recovered Classic/Tiny/CTA type to the proper response; unresolved does not claim success. | Recheck then regression |
| A · `src/server/jobs/submissionReconciliation.ts:reconcileAmbiguousSubmissionUnderLock` R-W4-03, R-W4-04 | creation retry / cron | `match = await findSubmissionMarkerMatch({` (L73). | Keep the unresolved operation scheduled until a single matching marker can be recovered. | Baseline evidence check |
| A · `src/server/jobs/submissionReconciliation.ts:findSubmissionMarkerMatch` R-W4-03 | creation retry / cron | `return matches.length === 1 ? matches[0] : undefined;` (L274). | Once the bounded scan was complete, surface multiple marker matches as ambiguous and adopt none. Later edit is limited to the branch listed in Fix scope. | Baseline evidence check |
| A · `src/server/routes/internalUi.createGoalFollowUp.ts:submitCreateGoalFollowUp` R-W4-03 | creation retry / cron | `await withCreateGoalDraftLease(` (L90). | Return the recovered operation's exact Classic/Tiny/CTA kind with the existing post ID. Later edit is limited to the branch listed in Fix scope. | Baseline evidence check |
| A · `src/server/core/createSubscriberGoal.ts:recoverUncertainSubmission` R-W4-04 | form: createSubscriberGoalForm / form: createSubscribeOnlyForm / form: createCtaOnlyForm / form: *FollowUpForm / creation retry / cron | `return recoveredPost;` (L424). | Recover the existing durable operation even when the draft expires without making another post. | Yes |
| A · `src/server/routes/internalUi.createGoal.ts:registerCreateGoalMenuRoute` R-W4-05 | menu: Create a New Goal / Create an Action Button | `await saveCreateGoalDraft(redis, context.userId, {` (L135). | Explain unavailable identity and avoid creating a user-scoped draft without the user. | Baseline evidence check |
| A · `src/server/routes/internalUi.createGoal.ts:registerCreateGoalRoutes` | C4-create-menu-setup · menu: Create a New Goal / Create an Action Button | `registerCreateGoalMenuRoute(` (L49). | Prove menu/setup/follow-up callbacks reach each supported post-kind path with authentic form shape. | If cell evidence is missing |
| A · `src/server/routes/internalUi.createGoalForms.ts:buildCreateGoalSetupForm` | C4-create-menu-setup · menu: Create a New Goal / Create an Action Button | `const savedDisplayName = await getSavedSubredditDisplayName(redis);` (L40). | Create a setup callback preserving the verified attempt identifier across replay. | If cell evidence is missing |
| A · `src/server/routes/internalUi.createGoal.ts:submitCreateGoalSetup` | C4-create-menu-setup · menu: Create a New Goal / Create an Action Button | `if (existingDraft.stage === "details") {` (L224). | Keep original draft/attempt scope when validation or follow-up handoff fails. | If cell evidence is missing |
| A · `src/server/utils/developerCommands.ts:parseDeveloperCommands` | C4-create-classic · form: createSubscriberGoalForm | `return emptyResult();` (L51). | Reject invalid moderator commands with the correct localized form result and no stored draft write. | If cell evidence is missing |
| A · `src/server/core/createSubscriberGoal.ts:createSubscriberGoal` | C4-create-classic · form: createSubscriberGoalForm | `return await withCommunityGoalMutationLease(` (L124). | Leave existing operation pending on busy/deadline and return an observable defer. Guard only; implementation 05A. | If cell evidence is missing |
| A · `src/server/routes/internalUi.createGoalForms.ts:buildCreateGoalFollowUpForm` | C4-create-follow-up · form: *FollowUpForm | `if (draft.details.kind === "subscribe-only") {` (L307). | Carry the same verified attempt into the proper Classic/Tiny/CTA callback. | If cell evidence is missing |
| A · `src/server/routes/internalUi.createGoalFields.ts:readCreationAttemptCallback` | C4-create-follow-up · form: *FollowUpForm | `if (matches.length !== 1) return undefined;` (L21). | Reject malformed callback and recover only a verified original operation. | If cell evidence is missing |
| A · `src/server/core/createSubscriberGoalRecovery.ts:recoverSubscriberGoalCreation` | C4-submission-recovery · creation retry / cron | `return { status: "missing" };` (L219). | Return the previously recorded kind/post for the same operation or leave it recoverably pending. | If cell evidence is missing |

#### Fixture and mock boundary

<!-- prettier-ignore -->
| Part | Entry point and positive control |
| --- | --- |
| 10A | Create menu plus setup, Classic, Tiny and CTA forms/follow-up and cron submission recovery. Assert operation and actual marker are recorded by the worker. |

#### Proven fixture

#### Injected fault

<!-- prettier-ignore -->
| Part | Fault shape, boundary and control |
| --- | --- |
| 10A | S7 after Reddit has submitted one marked post, plus expired draft and duplicate search match. Assert operation and actual marker are recorded by the worker. |

#### Regression and guard cases

Seed draft and operation. Prove one submit was attempted, then expire the draft and adopt unique post. Multiple matches and exhaustion must remain visible. Replay makes no duplicate.

#### Stored state

<!-- prettier-ignore -->
| Part | Before | After injected fault | After replay | Forbidden side effect |
| --- | --- | --- | --- | --- |
| 10A | create_goal_draft_v5:<user>:<attempt>, subscriber_goal_creation_v1:<operation> and submitted post metadata. | Unknown operation remains recoverable when draft expires; changing view kind uses recovered data. | One verified post adopted; response matches kind and duplicate search defers. | Duplicate outgoing submit or adoption of ambiguous post. |

#### Fix scope (if the regression fails)

Menu, follow-up and submission recovery. Keep marker scan bounded and case-cover Classic, Tiny and Action Button.

- **10A changes or probes** `src/server/routes/internalUi.createGoal.ts`, `src/server/jobs/submissionReconciliation.ts`, `src/server/core/createSubscriberGoal.ts`, `src/server/routes/internalUi.createGoalForms.ts`, `src/server/utils/developerCommands.ts`, `src/server/routes/internalUi.createGoalFields.ts`; focused suites `src/server/routes/internalUi.color-theme.test.ts`, `src/server/data/createGoalDraft.test.ts`, `src/server/core/createSubscriberGoal.test.ts`, `src/server/core/faultInjection.test.ts`, `src/server/utils/developerCommands.test.ts`.

<!-- prettier-ignore -->
| Shared function | Sweep order | Later edit boundary |
| --- | --- | --- |
| `src/server/jobs/submissionReconciliation.ts:findSubmissionMarkerMatch` | 05B → 10A | result handling for multiple positively matched posts after a complete scan |
| `src/server/routes/internalUi.createGoalFollowUp.ts:submitCreateGoalFollowUp` | 05B → 10A | verified replayed post-kind response after recovering operation; 05B owns lease/deadline defer |

- **Parallel eligibility** Serial implementation within and between sweeps.

#### Decision IDs

D7, D19. Sweep 10 proceeds on the defaults unless overridden.

#### Audit scope

- `C4-create-classic` `5.01`, `5.03`, `5.04`, `5.07`, `5.08`, `5.10`, `6.05`, `6.06`, `9.04`, `9.05`, `9.06`, `13.08`, `13.09`.
- `C4-create-cta` `5.01`, `5.03`, `5.04`, `5.10`, `6.05`, `6.06`, `9.04`, `9.05`, `9.06`, `13.08`, `13.09`.
- `C4-create-follow-up` `5.01`, `5.10`, `6.05`, `6.06`, `9.04`, `9.05`, `9.06`, `9.08`, `13.08`, `13.09`.
- `C4-create-menu-setup` `3.09`, `4.05`, `5.01`, `5.04`, `5.10`, `12.01`, `13.01`.
- `C4-create-tiny` `5.01`, `5.03`, `5.04`, `5.10`, `6.05`, `6.06`, `9.04`, `9.05`, `9.06`, `13.08`, `13.09`.
- `C4-submission-recovery` `1.05`, `3.07`, `4.01`, `4.02`, `4.04`, `4.09`, `5.01`, `5.03`, `5.04`, `5.07`, `5.09`, `5.10`, `6.05`, `6.06`, `7.02`, `7.03`, `7.04`, `7.05`, `7.06`, `7.08`, `8.01`, `8.02`, `8.04`, `8.07`, `9.04`, `9.05`, `9.06`, `9.08`, `10.02`, `12.01`, `12.04`, `13.01`, `13.03`, `13.05`, `13.06`, `13.08`, `13.09`.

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
| A · `src/server/crosspost/pendingRetry.ts:scheduleRetry` R-W7-01 | cron: posts-updater-job | `await removePendingCrosspost(` (L74). | Retain durable pending hub work and cap failures across resolved/uncertain responses. | Yes |
| A · `src/server/crosspost/pending.ts:reconcilePendingCrosspost` R-W7-01, R-W7-06 | cron: posts-updater-job / mod action / deletion cleanup | `if (await hasCrosspostDeletionMarker(redis, pending.postId)) {` (L425). | Match verified source/target evidence and retain unresolved mapping work. | Yes |
| A · `src/server/crosspost/pending.ts:shouldProcessPendingRevision` R-W7-03 | cron: posts-updater-job / cron in the hub installation | `return false;` (L322). | Defer a partial or invalid revision without marking it processed. | Baseline evidence check |
| A · `src/server/crosspost/ingestion.ts:updateFromWikis` R-W7-03 | cron in the hub installation | `const newPostBatch = await getNewPosts(appSettings);` (L106). | Advance only over fully verified pages; report a gap with original cursor preserved. | Baseline evidence check |
| A · `src/server/crosspost/pending.ts:processPendingCrosspost` R-W7-03 | cron: posts-updater-job / cron in the hub installation | `if (reconciliationCrosspostId) {` (L198). The verified-existing path enters mapping reconciliation without calling create. | Keep the original pending revision until verified mapping reconciliation finishes and never recreate its confirmed target. Later edit is limited to the branch listed in Fix scope. | Baseline evidence check |
| A · `src/server/utils/redditUtils.ts:safeGetWikiPageRevisions` R-W7-04 | cron in the hub installation / mod action / deletion cleanup | `listing.get(WIKI_REVISION_FETCH_LIMIT),` (L88). | Propagate unavailable or incomplete Wiki history separately from a verified empty page. | Yes |
| A · `src/server/crosspost/wikiRevisions.ts:getNewPosts` R-W7-04, R-W7-05 | cron in the hub installation / mod action / deletion cleanup | `const result = await safeGetWikiPageRevisions(` (L37). | Report incomplete post revisions and retain last verified position. | Yes |
| A · `src/server/crosspost/wikiRevisions.ts:getNewPostActions` R-W7-04, R-W7-05 | cron in the hub installation / mod action / deletion cleanup | `const result = await safeGetWikiPageRevisions(` (L122). | Preserve pending moderation and deletion order when action revision range is incomplete. | Yes |
| A · `src/server/crosspost/moderation.ts:mirrorPostAction` R-W7-06, R-W7-07 | mod action / deletion cleanup | `` `[crosspost] no mapping found for action; marking processed: revisionId=${postAction.revisionId} action=${postAction.action} sourcePostId=${postAction.postId}`, `` (L59). | Order confirmed moderation against the persisted target mapping and retain operations when mapping is still pending. Later edit is limited to the branch listed in Fix scope. | Yes |
| A · `src/server/triggers/scheduler.ts:runCrosspostDispatch` | C7-crosspost-dispatch · cron: posts-updater-job | `const ingestionSummary = await processCrosspostDispatchQueue(` (L175). | Use the actual crosspost action outcome in the summary and keep deferred items pending. Guard only; implementation 06A. | If cell evidence is missing |
| A · `src/server/crosspost/dispatch.ts:processCrosspostDispatchQueue` | C7-crosspost-dispatch · cron: posts-updater-job | `if (!crosspostIngestionEnabled) {` (L105). | Resume eligible due subset and carry each uncertain mirror separately. | If cell evidence is missing |
| A · `src/server/crosspost/pending.ts:processPendingCrossposts` | C7-crosspost-dispatch · cron: posts-updater-job | `for (const pending of [...reconciliationFirstPending, ...normalPending]) {` (L138). | Keep failed work scheduled while unrelated verified revisions proceed within budget. | If cell evidence is missing |
| A · `src/server/data/crosspostData.ts:upsertPendingCrosspost` | C7-crosspost-ingestion · cron in the hub installation | `await redis.hSet(byRevisionKey, {` (L316). | Persist matching pending metadata and due score together; preserve subsequent revision on replay. | If cell evidence is missing |

#### Fixture and mock boundary

<!-- prettier-ignore -->
| Part | Entry point and positive control |
| --- | --- |
| 11A | Hub posts-updater dispatch and Wiki ingestion; onModAction mirror delivery. S3 during crosspostList write or S7 full Wiki page; assert pending source and matching target seen or cursor reached. |

#### Proven fixture

#### Injected fault

<!-- prettier-ignore -->
| Part | Fault shape, boundary and control |
| --- | --- |
| 11A | S3 during crosspostList write or S7 full Wiki page; assert pending source and matching target seen or cursor reached. |

#### Regression and guard cases

Seed revisions, pending crosspost and action, tombstone and indexes; assert mirror exists when mapping fails. Replay once without clearing the only mirror reference or skipping earlier work.

#### Stored state

<!-- prettier-ignore -->
| Part | Before | After injected fault | After replay | Forbidden side effect |
| --- | --- | --- | --- | --- |
| 11A | crosspostList, pending by time/revision, processedRevisions and deletion markers/due index. | Retain pending mirror/action ordering and last confirmed cursor. | Resume from durable cursor and complete one mapping/mirror action. | Skip Wiki range or drop only mirror evidence. |

#### Fix scope (if the regression fails)

Pending and action replay, then Wiki cursor/gap behavior and retained tombstone policy.

- **11A changes or probes** `src/server/crosspost/pending.ts`, `src/server/crosspost/ingestion.ts`, `src/server/utils/redditUtils.ts`, `src/server/crosspost/wikiRevisions.ts`, `src/server/crosspost/moderation.ts`, `src/server/crosspost/dispatch.ts`, `src/server/data/crosspostData.ts`; focused suites `src/server/crosspost/pending.missing-source.test.ts`, `src/server/crosspost/bookkeeping.test.ts`, `src/server/utils/redditUtils.test.ts`, `src/server/triggers/scheduler.test.ts`, `src/server/data/crosspostData.test.ts`, `src/server/crosspost/ingestion-guards.test.ts`.

<!-- prettier-ignore -->
| Shared function | Sweep order | Later edit boundary |
| --- | --- | --- |
| `src/server/crosspost/pending.ts:processPendingCrosspost` | 03B → 11A | known pending revision lifecycle after verified duplicate check; 03B owns unknown scan deferral |
| `src/server/crosspost/moderation.ts:mirrorPostAction` | 04A → 11A | verified pending mapping/moderation ordering before external mutation; 04A owns deletion evidence and 05B owns retry cap |

- **Parallel eligibility** Serial implementation within and between sweeps.

#### Decision IDs

D8, D12, D20. Sweep 11 proceeds on the defaults unless overridden.

#### Audit scope

- `C7-crosspost-dispatch` `3.05`, `3.09`, `4.02`, `4.07`, `5.01`, `5.03`, `5.04`, `5.07`, `5.08`, `5.09`, `5.10`, `6.06`, `6.08`, `7.02`, `7.03`, `7.04`, `7.05`, `7.06`, `7.09`, `8.01`, `8.04`, `8.05`, `8.06`, `8.07`, `8.08`, `9.03`, `9.05`, `9.08`, `10.04`, `10.06`, `10.07`, `12.01`, `12.04`, `13.03`, `13.06`, `13.07`, `13.08`.
- `C7-crosspost-ingestion` `1.04`, `1.06`, `1.08`, `4.02`, `4.04`, `5.01`, `5.02`, `5.03`, `5.04`, `5.07`, `5.08`, `5.09`, `5.10`, `6.07`, `6.08`, `7.02`, `7.03`, `7.04`, `7.05`, `7.06`, `7.07`, `7.09`, `8.04`, `8.05`, `8.06`, `9.03`, `9.07`, `9.08`, `10.01`, `10.02`, `10.06`, `10.08`, `12.04`, `13.02`, `13.03`, `13.06`, `13.07`, `13.08`.
- `C7-moderation-mirror` `3.05`, `4.02`, `5.02`, `5.03`, `5.07`, `5.10`, `6.06`, `6.07`, `6.08`, `7.02`, `7.03`, `7.05`, `8.04`, `9.03`, `9.05`, `9.06`, `9.07`, `9.08`, `10.02`, `12.04`, `13.05`, `13.06`, `13.07`, `13.08`.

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
| A · `src/server/data/goalCompletionStatus.ts:checkCompletionStatusUnderLease` R-W7-08, R-W7-10 | goal milestone reached | `maybeScheduleMilestoneNotification` (L166). Existing completion path attempts the campaign scheduling handoff. | Keep verified completion committed and make the milestone campaign/dispatch recoverable when scheduling fails. Later edit is limited to the branch listed in Fix scope. | Yes |
| A · `src/server/core/milestoneNotifications.ts:maybeScheduleMilestoneNotification` R-W7-08, R-W7-10 | goal milestone reached | `await (options.schedulerClient ?? scheduler).runJob({` (L138). | Persist campaign continuation before scheduling, retaining recoverable due work when runJob fails. | Yes |
| A · `src/server/routes/internalSystem.ts:registerMilestoneNotificationJobRoute` R-W7-09 | runJob: milestone-notification-job / cron: posts-updater-job | `res.status(410).json({` (L280). | Report verified delivery progress and pending recipient counts without claiming unknown acceptance. Later edit is limited to the branch listed in Fix scope. | Baseline evidence check |
| A · `src/server/core/milestoneNotifications.ts:processMilestoneNotificationBatch` R-W7-09 | runJob: milestone-notification-job | `if (!refunded) return stoppedPage("unresolved", job.cursor);` (L245). | Expose verified recipient progress and preserve unknown acceptance for recovery without blind resend. | Baseline evidence check |
| A · `src/server/core/milestoneNotificationRecovery.ts:recoverMilestoneNotificationContinuations` R-W7-09 | cron: posts-updater-job | `for (const { member: key } of due) {` (L56). | Resume a witnessed outstanding page within its budget and keep ambiguous delivery pending. | Baseline evidence check |
| A · `src/server/core/milestoneNotificationRecovery.ts:terminalRecovery` R-W7-09 | runJob: milestone-notification-job / cron: posts-updater-job | `if ((await client.get(key)) !== JSON.stringify(state)) {` (L187). Terminal cleanup has an expected-state ownership check before the transaction. | Only eligibility of the same finalized recipient/campaign can authorize terminal cleanup; unknown acceptance remains pending. Later edit is limited to the branch listed in Fix scope. | Baseline evidence check |
| A · `src/server/routes/internalSystem.ts:registerInternalSystemRoutes` | C7-milestone-batch · runJob: milestone-notification-job | `registerAppInstallRoute(router);` (L28). | Use only as real router harness; registered paths preserve existing scheduler and trigger delivery. Guard or registration evidence only. | If cell evidence is missing |
| A · `src/server/jobs/milestoneNotificationRecovery.ts:dispatchMilestoneNotificationRecovery` | C7-milestone-recovery · cron: posts-updater-job | `const goal = await getSubGoalData(redis, postId);` (L103). | Schedule a verified outstanding continuation once and preserve successfully accepted pages. Later edit is limited to the branch listed in Fix scope. | If cell evidence is missing |

#### Fixture and mock boundary

<!-- prettier-ignore -->
| Part | Entry point and positive control |
| --- | --- |
| 12A | Completion through /api/subscribe or updater, milestone delivery route and due continuation cron. Assert page/intent exists and scheduler or send reached. |

#### Proven fixture

#### Injected fault

<!-- prettier-ignore -->
| Part | Fault shape, boundary and control |
| --- | --- |
| 12A | S7 on runJob after campaign persisted, or ACK loss after acceptance. Assert page/intent exists and scheduler or send reached. |

#### Regression and guard cases

Seed completed goal, due campaign, recipients and continuation. Prove failed scheduling is durable and retryable; never notify twice on replay under approved policy.

#### Stored state

<!-- prettier-ignore -->
| Part | Before | After injected fault | After replay | Forbidden side effect |
| --- | --- | --- | --- | --- |
| 12A | milestoneNotificationPageKey, milestone_notification_continuations_v2, milestone_notification_daily_budget_v1:<day> and subscriber_goals completion time. | Keep same recovery identity/page. Unknown send acceptance defers with successful recipients preserved. | Schedules one due page; sends only with approved evidence and skips confirmed recipients. | Duplicate page/notification or debit for wrong campaign. |

#### Fix scope (if the regression fails)

Completion tail, campaign, batch route and recovery worker.

- **12A changes or probes** `src/server/data/subGoalData.ts`, `src/server/core/milestoneNotifications.ts`, `src/server/routes/internalSystem.ts`, `src/server/jobs/milestoneNotificationRecovery.ts`; focused suites `src/server/core/milestoneNotifications.test.ts`, `src/server/routes/internalSystem.notifications.test.ts`, `src/server/core/milestoneNotifications.recovery.test.ts`.

<!-- prettier-ignore -->
| Shared function | Sweep order | Later edit boundary |
| --- | --- | --- |
| `src/server/data/goalCompletionStatus.ts:checkCompletionStatusUnderLease` | 05A → 12A | verified completion's milestone intent/scheduler handoff; 05A owns lease and 07A owns successor state |
| `src/server/routes/internalSystem.ts:registerMilestoneNotificationJobRoute` | 03B → 12A | verified campaign/recipient response and outcome after the availability gate; 03B owns unknown stored goal / cron reporting |
| `src/server/core/milestoneNotificationRecovery.ts:terminalRecovery` | 02A → 12A | recipient/campaign terminal eligibility before expected-version cleanup; 02A owns EXEC conflict |
| `src/server/jobs/milestoneNotificationRecovery.ts:dispatchMilestoneNotificationRecovery` | 03B → 12A | confirmed due continuation scheduling after a verified campaign read |

- **Parallel eligibility** Serial implementation within and between sweeps.

#### Decision IDs

D8, D12, D21. Sweep 12 proceeds on the defaults unless overridden.

#### Audit scope

- `C7-milestone-batch` `1.03`, `1.05`, `1.08`, `3.07`, `3.09`, `4.01`, `4.02`, `4.03`, `4.04`, `4.09`, `4.10`, `5.01`, `5.02`, `5.03`, `5.04`, `5.08`, `5.10`, `6.05`, `6.06`, `7.03`, `7.04`, `7.05`, `7.06`, `7.09`, `8.01`, `8.02`, `8.03`, `8.04`, `8.05`, `8.07`, `8.08`, `9.05`, `9.06`, `9.08`, `10.01`, `10.08`, `10.10`, `12.01`, `12.04`, `12.06`, `13.01`, `13.03`, `13.05`, `13.06`, `13.09`.
- `C7-milestone-recovery` `1.03`, `1.08`, `3.07`, `4.01`, `4.02`, `4.03`, `4.04`, `4.06`, `4.09`, `4.10`, `5.01`, `5.03`, `5.04`, `5.08`, `5.10`, `6.05`, `6.06`, `7.04`, `7.05`, `7.06`, `7.09`, `8.01`, `8.02`, `8.03`, `8.04`, `8.05`, `8.07`, `9.05`, `9.06`, `9.08`, `10.02`, `10.08`, `12.01`, `12.04`, `12.06`, `13.01`, `13.03`, `13.05`, `13.06`, `13.09`.
- `C7-milestone-schedule` `1.06`, `3.07`, `4.04`, `5.01`, `5.02`, `5.03`, `5.04`, `5.08`, `5.10`, `6.05`, `6.07`, `7.02`, `7.03`, `7.05`, `7.06`, `7.08`, `7.09`, `8.01`, `8.02`, `8.04`, `8.07`, `9.06`, `9.07`, `10.08`, `12.01`, `12.04`, `12.06`, `13.01`, `13.03`, `13.06`, `13.08`, `13.09`.

### 13. Post views and refresh (M)

Keep usable state and log failures. Per D22 a failed refresh keeps showing the last validated state with no visible warning; a startup failure with no state to show still gets the localized error.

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
| A · `src/client/hooks/subGoal/useSubGoalRefresh.ts:scheduleNext` R-S9-13 | client timer / visibility change | `.catch((error: unknown) => {` (L86). Refresh failures go through the catch and backoff. | On failed refresh schedule bounded backoff and keep the last validated snapshot marked stale. | Yes |
| A · `src/client/hooks/subGoal/useSubGoalRefresh.ts:useSubGoalRefresh` R-S9-13 | client timer / visibility change | `return { state: null, succeeded: false };` (L36). A failed refresh reports no new state; it has no durable success to display. | Keep stale indicator until a validated refresh succeeds; clear pending timers on unmount. | Yes |
| A · `src/client/hooks/subGoal/useSubGoalLoading.ts:useSubGoalLoading` R-S9-14 | client startup (app.html) | `void runInit().catch((error: unknown) => {` (L78). The outer loader catches and logs an initialization failure. | Exit the loading state to a localized error for thrown initialization or invalid response. | Yes |
| A · `src/server/routes/public/init.ts:handleInit` R-W1-01 | client startup (app.html) | `if (userContextResult.status === "rejected") {` (L129). Optional identity failure is handled as a rejected settled result. | Use a safe context fallback on optional failure; required goal/authorization failures stay explicit. | Yes |
| A · `src/server/utils/redditUtils.ts:getSubredditIcon` R-W1-01 | client startup (app.html) | `const subredditStyles = await reddit.getSubredditStyles(subredditId);` (L64). The optional styles read can reject from inside the cache callback. | Catch unavailable optional styles and return the default icon with a bounded diagnostic. | Yes |
| A · `src/server/routes/public/state.ts:loadCurrentUser` R-W1-01 | client startup (app.html) | `const username = await reddit.getCurrentUsername();` (L147). A failure in the fallback username lookup can still reject the user context. | Fall back to unknown identity on lookup error; never infer eligibility or membership. | Yes |
| A · `src/server/routes/public/refresh.ts:registerRefreshRoutes` R-W1-02 | client timer / visibility change | `.status(503)` (L116). The catch sends a service error response for a failed refresh. | Report actual refresh failure and avoid delivering a successful empty state. | Baseline evidence check |
| A · `src/server/utils/requestErrorBoundary.ts:userActionTimingLogger` R-W1-02 | client timer / visibility change | `if (!isUiRoute && req.path !== apiRoutes.subscribe) {` (L82). The route filter omits refresh success timing. | Make public refresh timing observable without altering response or sampling required failures. | Baseline evidence check |
| A · `src/client/utils/fetchWithRetry.ts:requestJsonWithRetry` | C1-init-goal-view · client startup (app.html) | `const result = await runRequestAttempt<T>(` (L429). The retry loop hands the transport response/failure to its request-attempt helper. | Report exhaustion after validated S9 retry handling; never parse gateway HTML as app state. | If cell evidence is missing |
| A · `src/server/routes/public/state.ts:buildCtaOnlyState` | C1-init-cta-view · client startup (app.html, CTA post kind) | `const [dailySubscribers, ctaActivity] = await Promise.all([` (L326). A rejection in the parallel optional CTA data reads can reject state assembly. | Serve a valid CTA state only from confirmed required facts and use optional activity defaults where allowed. | If cell evidence is missing |
| A · `src/server/routes/public/state.ts:buildState` | C1-refresh · client timer / visibility change | `(await getSubGoalData(redis, postId, context.postData));` (L167). The main state assembler depends on required stored goal data before optional response fields. | Retain only validated state fields when an optional lookup fails; named required failure returns explicit error. | If cell evidence is missing |
| A · `src/server/utils/subredditDisplayName.ts:validateSubredditDisplayName` | C1-display-name · init/refresh state build | `return translate(language, "moderator.validation.displayNameRequired");` (L10). A missing display-name value returns localized validation text. | Reject invalid display text and preserve previous verified name. | If cell evidence is missing |
| A · `src/server/data/subredditDisplayNameData.ts:ensureSavedSubredditDisplayName` | C1-display-name · init/refresh state build | `const existing = await getSavedSubredditDisplayName(redis);` (L26). A failed saved-name lookup rejects before default is written. | Only write the default after a verified absent name; read failure preserves stored value. | If cell evidence is missing |

#### Fixture and mock boundary

<!-- prettier-ignore -->
| Part | Entry point and positive control |
| --- | --- |
| 13A | App and SubscribeOnlyApp, /api/init, /api/refresh and old actionless after-subscribe post through real API. Assert loaded last good view or optional lookup attempted, then fail. |

#### Proven fixture

#### Injected fault

<!-- prettier-ignore -->
| Part | Fault shape, boundary and control |
| --- | --- |
| 13A | S9 bad Gateway body and render failure; S7 icon/identity/display-name read on server. Assert loaded last good view or optional lookup attempted, then fail. |

#### Regression and guard cases

Seed prior good state; observe request/render, fallback optional fields, or a localized error only when there is no validated state. A failed refresh keeps the last validated state with no warning and logs; replay writes no bad data.

#### Stored state

<!-- prettier-ignore -->
| Part | Before | After injected fault | After replay | Forbidden side effect |
| --- | --- | --- | --- | --- |
| 13A | subscriber_goals and subreddit_display_name; client last validated state and refresh timer. | Durable goal/preset unchanged; optional fallback or localized error; keep showing valid old state and log the failure (D22). | Validated response clears stale, authoritative name written once; actionless e2e fixture still reads after upgrade. | Fabricate joined state/count or overwrite historical action. |

#### Fix scope (if the regression fails)

Init and refresh routes, state builder, loading/refresh hooks and view tests.

- **13A changes or probes** `src/client/hooks/subGoal/useSubGoalRefresh.ts`, `src/client/hooks/subGoal/useSubGoalLoading.ts`, `src/server/routes/public/init.ts`, `src/server/utils/redditUtils.ts`, `src/server/routes/public/state.ts`, `src/server/routes/public/refresh.ts`, `src/server/utils/requestErrorBoundary.ts`, `src/client/utils/fetchWithRetry.ts`, `src/server/utils/subredditDisplayName.ts`, `src/server/data/subredditDisplayNameData.ts`; focused suites `src/server/utils/redditUtils.test.ts`, `src/client/app/App.test.tsx`, `src/server/routes/publicApi.test.ts`, `src/client/hooks/useSubGoal.test.tsx`, `src/server/utils/requestErrorBoundary.test.ts`, `src/client/utils/fetchWithRetry.test.ts`, `src/server/utils/subredditDisplayName.test.ts`, `src/server/data/subredditDisplayNameData.test.ts`.
- **Parallel eligibility** Serial implementation within and between sweeps.

#### Decision IDs

D2, D3, D12, D15, D22. Sweep 13 proceeds on the defaults unless overridden.

#### Audit scope

- `C1-display-name` `5.01`, `5.05`, `5.09`, `5.10`.
- `C1-init-cta-view` `5.02`, `5.03`, `5.04`, `5.10`, `6.01`, `9.07`, `11.03`, `13.04`.
- `C1-init-goal-view` `1.03`, `5.02`, `5.03`, `5.04`, `5.10`, `6.01`, `9.02`, `9.07`, `10.08`, `11.03`, `13.04`.
- `C1-init-tiny-view` `5.02`, `5.03`, `5.04`, `5.10`, `6.01`, `9.07`, `11.03`, `13.04`.
- `C1-refresh` `5.03`, `5.04`, `5.10`, `6.05`, `9.03`, `10.09`, `11.04`, `13.04`, `13.09`.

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
| A · `src/server/data/statisticsAnalytics.ts:increment` R-S7-05 | client page load / click / server: accepted subscribe | `await Promise.all(fields.map((field) => redis.hIncrBy(key, field, 1)));` (L108). Counters are issued in parallel, so any one rejection can leave some counters already incremented. | Commit counters and associated claim consistently or leave one recoverable event. | Yes |
| A · `src/server/analytics/goalJourneyAnalytics.ts:recordServerSubscribeSuccess` R-S7-08 | client interactions / click: Join button | `void (async () => {` (L39). The analytics task is detached from the accepted response path. | Observe a bounded telemetry attempt and log rejected transport rather than losing its promise. | Yes |
| A · `src/server/data/subscriberDailyStats.ts:observeDailySubscriberCount` R-W3-01 | cron: posts-updater-job | `await redis.hSetNX(` (L164). The initial daily baseline uses a conditional write before later observation work. | Record a usable baseline atomically with its observation and preserve prior date bucket on fault. | Baseline evidence check |
| A · `src/server/routes/public/subscribe.ts:registerSubscribeRoutes` | C3-confirmed-join-stat · server: accepted subscribe | `const subscriberCreated = await completeSubscribeTracking({` (L141). This route enters tracking, whose accepted path owns statistics. Exercise the route as a guard. | Trigger existing tracking on a positively accepted join and verify the count at the tracking helper. Route guard only; 06B and 09B own its branches. Later edit is limited to the branch listed in Fix scope. | If cell evidence is missing |
| A · `src/server/routes/public/subscribe.ts:completeSubscribeTracking` | POST /api/subscribe after a verified acceptance | `if (attemptId && !acceptance) {` (L289). The first accepted operation enters the confirmed-join statistics side effect. | Keep the accepted join replay-safe and resolve a failed count through its event claim. | Baseline evidence check |
| A · `src/server/data/statisticsAnalytics.ts:recordStatisticsConfirmedJoin` | C3-confirmed-join-stat · server: accepted subscribe | `if (!(await claim(redis, "join_confirmed", options.attemptId, now)))` (L214). | Count one positively accepted join and preserve replay claim across a failed counter write. | If cell evidence is missing |
| A · `src/server/triggers/scheduler.ts:observeCommunityActivity` | C3-daily-baseline · cron: posts-updater-job | `await observeDailySubscriberCount(redis, subreddit.numberOfSubscribers);` (L87). | Report statistics and activity failures independently so either good action can still run. Guard only; implementation 06A. | If cell evidence is missing |
| A · `src/client/analytics/statisticsAnalytics.ts:recordStatisticsEvent` | C3-statistics-event · client page load / click | `fetch(apiRoutes.statisticsEvent, {` (L55). | Report rejected event transport without displaying fabricated counts. | If cell evidence is missing |
| A · `src/server/routes/public/statistics.ts:registerStatisticsRoutes` | C3-statistics-event · client page load / click | `res.status(503).json(localizedError("errors.api.requestFailed"));` (L91). | Return failure for unavailable report/counter reads and keep authorization/error distinctions. | If cell evidence is missing |
| A · `src/server/data/statisticsAnalytics.ts:recordStatisticsLoad` | C3-statistics-event · client page load / click | `if (!(await claim(redis, "load", options.eventId, now))) return false;` (L137). | Deduplicate the verified report load and keep counters coherent across partial persistence. | If cell evidence is missing |
| A · `src/client/app/pages/StatisticsPage.tsx:StatisticsPage` | C3-statistics-report · client: Statistics page | `useStatisticsReport(language);` (L103). The page delegates load/error state to its report hook. | Show localized error instead of fabricated empty success when report fetch fails. | If cell evidence is missing |
| A · `src/server/utils/statisticsAuthorization.ts:canViewCurrentSubredditStatistics` | C3-statistics-report · client: Statistics page | `const viewer = viewerHint ?? (await reddit.getCurrentUser());` (L21). Failed viewer lookup can reject the permission check. | A failed permission lookup defers/denies report without exposing protected data. | If cell evidence is missing |

#### Fixture and mock boundary

<!-- prettier-ignore -->
| Part | Entry point and positive control |
| --- | --- |
| 14A | Subscribe and statistics report/event routes, Journey acceptance, posts-updater daily baseline. S7 analytics transport and Redis increment failure; assert accepted attempt or a known baseline/count existed. |

#### Proven fixture

#### Injected fault

<!-- prettier-ignore -->
| Part | Fault shape, boundary and control |
| --- | --- |
| 14A | S7 analytics transport and Redis increment failure; assert accepted attempt or a known baseline/count existed. |

#### Regression and guard cases

Seed per-day baseline, event claim and TTL. See accepted event; all counters advance once or remain recoverable together. Show daily repair and analytics failures.

#### Stored state

<!-- prettier-ignore -->
| Part | Before | After injected fault | After replay | Forbidden side effect |
| --- | --- | --- | --- | --- |
| 14A | statistics:v1 counts/claim, subscriber_daily_stats_v1, acceptance evidence. | Counters stay consistent or recoverable with claim; telemetry logs bounded failure. | Exact-once event count after guard/retry; daily baseline remains canonical. | Partial counter update hidden as success or double counting. |

#### Fix scope (if the regression fails)

Statistics helpers, report/accepted-join caller, server/client journeys and daily baseline.

- **14A changes or probes** `src/server/data/statisticsAnalytics.ts`, `src/server/analytics/goalJourneyAnalytics.ts`, `src/server/data/subscriberDailyStats.ts`, `src/server/routes/public/subscribe.ts`, `src/client/analytics/statisticsAnalytics.ts`, `src/server/routes/public/statistics.ts`, `src/client/app/pages/StatisticsPage.tsx`, `src/server/utils/statisticsAuthorization.ts`; focused suites `src/server/data/statisticsAnalytics.test.ts`, `src/client/analytics/statisticsAnalytics.test.ts`, `src/server/data/subscriberDailyStats.test.ts`, `src/server/triggers/scheduler.test.ts`, `src/client/app/pages/StatisticsPage.test.tsx`, `src/server/utils/statisticsAuthorization.test.ts`.

<!-- prettier-ignore -->
| Shared function | Sweep order | Later edit boundary |
| --- | --- | --- |

- **Parallel eligibility** Independent fixture preparation can overlap for 14 and 15; merge in order.

#### Decision IDs

D8, D23. Sweep 14 proceeds on the defaults unless overridden.

#### Audit scope

- `C2-join-goal` `1.06`, `6.08`, `7.01`, `7.09`, `13.09`.
- `C3-confirmed-join-stat` `1.04`, `5.01`, `5.02`, `5.03`, `5.04`, `5.08`, `5.09`, `5.10`, `6.07`, `7.07`, `9.07`.
- `C3-daily-baseline` `1.08`, `3.07`, `3.09`, `4.07`, `5.01`, `5.02`, `5.03`, `5.04`, `5.07`, `5.08`, `5.10`, `6.05`, `7.03`, `7.05`, `7.06`, `7.09`, `8.01`, `8.02`, `8.04`, `8.05`, `8.07`, `9.03`, `9.06`, `12.01`, `12.03`, `12.04`, `13.03`.
- `C3-journey-analytics` `1.06`, `6.08`, `7.01`, `7.09`, `13.09`.
- `C3-statistics-event` `1.04`, `5.01`, `5.02`, `5.03`, `5.04`, `5.08`, `5.10`, `6.07`, `7.07`, `9.07`.
- `C3-statistics-report` `5.01`, `5.02`, `5.03`, `5.04`, `5.06`, `5.08`, `5.09`, `5.10`.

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
| A · `.github/dependabot.yml:npm-updates` R-S12-01 | server startup | `update-types: ["version-update:semver-major"]` (L22). | Pin automation to the authorized Devvit package policy; a minor platform bump cannot silently replace the installed version. | Recheck then regression |
| A · `src/server/routes.config.test.ts:module` R-S3-01 | server startup | `it("maps triggers to the same internal endpoints", () => {` (L76). | Check real routed requests for every supported manifest endpoint and report deliberately omitted registrations. | Baseline evidence check |
| A · `src/server/app.ts:createApp` R-S3-01, R-W8-05 | server startup | `registerInternalSystemRoutes(router);` (L32). Moved from `src/server/index.ts` in 06B (#415). | Mount internal route contracts and log unmatched internal requests without dispatching a valid handler. | Baseline evidence check |
| A · `src/server/routes/internalUi.common.ts:resolveCurrentSubredditLanguage` R-S9-03 | menu: Create a New Goal / Create an Action Button / menu: Delete This Goal → form / menu: Erase Another User's Data → form / menu: Remove My Own Data → form | `(await reddit.getCurrentSubreddit()).language,` (L17). The locale read falls through to the catch and default on failure. | Keep the existing logged default locale when Reddit lookup is unavailable. | Baseline evidence check |
| A · `src/server/routes/internalSystem.ts:registerPostCreateRoute` R-S9-09 | trigger: onPostCreate | `res.status(400).json({` (L157). Bad post-create payload returns 400 before activity recording. | Keep existing safe malformed-payload diagnostic and no CTA mutation; valid trigger creates one record. | Baseline evidence check |
| A · `src/server/data/ctaActivity.ts:recordCommunityPostCreated` R-S9-09 | trigger: onPostCreate | `if (!postId \|\| createdAtMs === null \|\| !Number.isFinite(createdAtMs)) {` (L51). Rejected keys/timestamps skip activity. | Skip invalid activity evidence with its existing diagnostic; never insert invalid ZSET member. | Baseline evidence check |
| A · `src/server/routes/internalUi.ts:registerInternalUiRoutes` R-W8-05 | server startup / app registration | `registerCreateGoalRoutes(router);` (L7). | Test real menu/form coverage and preserve registration of every supported endpoint. | Baseline evidence check |
| A · `devvit.json:manifest-endpoints` | app registration | `"onAppUpgrade": "/internal/triggers/on-app-upgrade",` (L105). | Assert the configured path and method resolve to the actual upgrade handler in the router. Guard or registration evidence only. | Baseline evidence check |
| A · `src/server/routes/internalSystem.ts:registerInternalSystemRoutes` | C5-post-create-activity · trigger: onPostCreate | `registerPostCreateRoute(router);` (L31). The trigger contract is installed via the runtime route registration. | Use only as real router harness; registered paths preserve existing scheduler and trigger delivery. Guard or registration evidence only. | If cell evidence is missing |

#### Fixture and mock boundary

<!-- prettier-ignore -->
| Part | Entry point and positive control |
| --- | --- |
| 15A | Load app router and run eligible manifest trigger, malformed post-create, locale menu and unknown internal route. |

#### Proven fixture

#### Injected fault

<!-- prettier-ignore -->
| Part | Fault shape, boundary and control |
| --- | --- |
| 15A | S7 subreddit language lookup, missing handler and bad payload. Positive control invokes every supported registration with valid method/payload. |

#### Regression and guard cases

Check registered route positive control and safe diagnostics for malformed or unregistered entries. No persistent writes on bad input. Verify existing valid behavior and pin consistency.

#### Stored state

<!-- prettier-ignore -->
| Part | Before | After injected fault | After replay | Forbidden side effect |
| --- | --- | --- | --- | --- |
| 15A | devvit.json, exact package pins and community_post_activity:<day>. | Bad trigger or missing route writes no activity; locale fallback preserves request; package pins stay exact. | Valid route or trigger still reaches expected store/native behavior once. | Accidental API/version upgrade or activity on rejected payload. |

#### Fix scope (if the regression fails)

Route registration tests, internal trigger and language branches, Dependabot policy.

- **15A changes or probes** `.github/dependabot.yml`, `src/server/routes.config.test.ts`, `src/server/app.ts`, `src/server/index.ts`, `src/server/routes/internalUi.common.ts`, `src/server/routes/internalSystem.ts`, `src/server/data/ctaActivity.ts`, `src/server/routes/internalUi.ts`; focused suites `src/server/routes.config.test.ts`, `src/server/routes/internalUi.common.test.ts`, `src/server/data/ctaActivity.test.ts`.
- **Parallel eligibility** Independent fixture preparation can overlap for 14 and 15; merge in order.

#### Decision IDs

D13, D24. Sweep 15 proceeds on the defaults unless overridden. Route and dependency checks proceed; per D13 no deletion trigger is added.

#### Audit scope

- `C2-erase-my-data` `1.03`, `9.03`, `13.03`.
- `C2-erase-other-user` `1.03`, `1.05`, `3.05`, `9.03`, `13.03`.
- `C4-create-menu-setup` `1.03`, `1.05`, `4.07`, `9.03`, `13.03`.
- `C5-post-create-activity` `1.04`, `1.05`, `1.08`, `3.08`, `4.03`, `4.10`, `5.01`, `5.02`, `5.03`, `5.04`, `5.08`, `5.09`, `5.10`, `6.07`, `10.10`, `13.02`.
- `C6-delete-goal` `1.03`, `1.05`, `4.07`, `9.03`, `13.03`.
- `C8-route-registration` `1.06`, `3.09`, `12.01`, `12.03`, `12.04`, `13.01`.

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
| A · `audit/scripts/validate.mjs:ledger-validation` | CI scope and audit checks | `const audit = loadAudit(rootDir);` (L7). CI reads the actual ledger before validating it. | Reject missing mandatory evidence or invalid final ledger states at the audit gate. | Baseline evidence check |
| A · `.github/workflows/test.yml:checks` | CI scope and audit checks | `run: npm run audit:validate` (L23). | Run the audit evidence gate in PR CI and fail for the invalid evidence fixture. | Baseline evidence check |

#### Fixture and mock boundary

<!-- prettier-ignore -->
| Part | Entry point and positive control |
| --- | --- |
| 16A | CI invokes audit validation with sample named caller proof, then maintainer compares approved production output. Verify gate sees the changed cell |

#### Proven fixture

#### Injected fault

<!-- prettier-ignore -->
| Part | Fault shape, boundary and control |
| --- | --- |
| 16A | Remove required evidence or introduce silent cell in a test copy. Verify gate sees the changed cell. S11 representative canary supplements independent observation. |

#### Regression and guard cases

Check every record and cell, route inventory, job actions and production exceptions. Gate rejects missing evidence, silent or unreviewed cells and unjustified partial claims.

#### Stored state

<!-- prettier-ignore -->
| Part | Before | After injected fault | After replay | Forbidden side effect |
| --- | --- | --- | --- | --- |
| 16A | Ledger, records, grid and PR evidence; prior production status. | Gate reports missing proof; original tracked records unchanged by fixture. | Passing recheck consumes the documented evidence and closes only supported issues. | Waive a mandatory gap or claim an unseen live delivery. |

#### Fix scope (if the regression fails)

Audit validation, gate/checklist and evidence reconciliations. Return an unfinished fix to its owner.

- **16A changes or probes** `audit/scripts/validate.mjs`, `.github/workflows/test.yml`.
- **16A evidence and gate** Audit validator, PR workflow, evidence/readme and regenerated grid only where required.
- **Parallel eligibility** Serial implementation within and between sweeps.

#### Decision IDs

D10, D13, D25. Sweep 16 proceeds on the defaults unless overridden. Gate implementation proceeds; production closure or an exception waits for applicable D10, D13 and D25.

#### Audit scope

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
| [#139](https://github.com/Alan-Foster/Subscriber-Goal/issues/139) | Leave open. Reason: versions 2.0.1–2.5.x still installed. Retain the migrations, legacy readers and fallbacks. |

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
| R-W5-06 | Code already marks the old NSFW reason legacy-only. Intended NSFW eligibility and the stored compatibility guard both remain. |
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

None. Each of the 96 records has one primary owner. Passing probes have dispositions within their assigned sweeps. Retained upgrade paths require caller-level coverage.
