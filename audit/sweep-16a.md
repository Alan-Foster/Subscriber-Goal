# Sweep 16A evidence review

At main `4d78fd4` on 2026-12-16, [#463](https://github.com/Alan-Foster/Subscriber-Goal/issues/463)
is **open**. This is a dated inventory. Use [outstanding.txt](outstanding.txt)
for the current cells and [the record index](records/index.md) for evidence.
No owner or production exception is signed off by this review.

## Full map

All 290 tracked application sources map to eight categories. The 57 paths ×
114 areas contain 3,552 irrelevant and 2,946 applicable cells. All 97 record
files link back to applicable cells, including R-W7-12. Zero cells are
unreviewed. Of the 1,052 cells without full test ratings, 333 carry a
record or problem. Counts overlap across columns and records span paths.

After adding the two missing route suites to the path inventory, 1,982
distinct cells have 3,112 outstanding checks. These are review leads.
They include 688 covered and 278 partial cells without a recognized path
test, 674 mandatory and 190 other partials without the required
justification, 188 missing tests, 65 silent outputs, 379 partial outputs
without explicit compensation, 360 missing or malformed line references,
75 moved lines and 215 cells with missing or unrecognized references.
Of those 215, 182 also lack caller proof.
The moved lines appear only in `--final`, so the pinned list holds
3,037. Existing notes may already explain some cases. Review the actual
caller and fault before changing code or carrying a note into a
structured field.

In the table, **Open** counts distinct cells with at least one finding.
**Records** counts records naming the path. The path ID maps to the steps
in [paths.json](paths.json) and the last applicable sweep in
[Coverage by path](sweep-plan.md#coverage-by-path).

<!-- prettier-ignore -->
| Path | Applicable | No test | Partial test | Silent | Partial output | Records | Open |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| C1-init-goal-view | 68 | 3 | 13 | 0 | 18 | 6 | 45 |
| C1-init-tiny-view | 62 | 4 | 10 | 0 | 16 | 5 | 42 |
| C1-init-cta-view | 59 | 3 | 11 | 0 | 16 | 5 | 43 |
| C1-refresh | 51 | 4 | 12 | 0 | 9 | 5 | 34 |
| C1-display-name | 24 | 6 | 1 | 0 | 0 | 0 | 13 |
| C2-join-goal | 84 | 8 | 15 | 1 | 23 | 11 | 43 |
| C2-join-tiny | 81 | 8 | 19 | 1 | 21 | 7 | 50 |
| C2-subscription-reconcile | 45 | 5 | 10 | 2 | 20 | 3 | 37 |
| C2-realtime-updates | 29 | 2 | 9 | 0 | 12 | 2 | 26 |
| C2-after-subscribe-target | 53 | 5 | 8 | 0 | 24 | 4 | 34 |
| C2-cta-click | 48 | 5 | 21 | 0 | 15 | 4 | 35 |
| C2-notification-settings | 37 | 3 | 13 | 0 | 21 | 3 | 29 |
| C2-tracking-repair | 47 | 2 | 18 | 0 | 6 | 3 | 28 |
| C2-erase-other-user | 50 | 5 | 18 | 0 | 1 | 5 | 39 |
| C2-erase-my-data | 47 | 6 | 18 | 0 | 0 | 5 | 40 |
| C3-statistics-event | 37 | 3 | 15 | 0 | 11 | 3 | 33 |
| C3-confirmed-join-stat | 25 | 2 | 11 | 0 | 0 | 1 | 21 |
| C3-statistics-report | 59 | 8 | 22 | 0 | 23 | 3 | 46 |
| C3-journey-analytics | 16 | 3 | 1 | 0 | 9 | 2 | 15 |
| C3-daily-baseline | 46 | 2 | 21 | 1 | 2 | 4 | 34 |
| C4-create-menu-setup | 49 | 2 | 14 | 2 | 2 | 3 | 22 |
| C4-create-classic | 75 | 2 | 15 | 0 | 4 | 8 | 29 |
| C4-create-tiny | 60 | 3 | 13 | 0 | 4 | 6 | 24 |
| C4-create-cta | 61 | 3 | 12 | 0 | 4 | 6 | 22 |
| C4-create-follow-up | 48 | 1 | 7 | 0 | 3 | 3 | 16 |
| C4-submission-recovery | 57 | 1 | 4 | 1 | 1 | 4 | 16 |
| C5-install | 60 | 4 | 32 | 0 | 11 | 5 | 41 |
| C5-upgrade | 67 | 5 | 34 | 0 | 16 | 8 | 53 |
| C5-post-create-activity | 36 | 2 | 13 | 0 | 0 | 1 | 30 |
| C5-onboarding-warning | 68 | 5 | 33 | 3 | 6 | 7 | 48 |
| C5-onboarding-goal | 73 | 3 | 60 | 8 | 15 | 11 | 68 |
| C5-completion-detection | 56 | 2 | 26 | 1 | 0 | 6 | 56 |
| C5-queued-post-update | 64 | 5 | 35 | 3 | 8 | 10 | 47 |
| C5-autogoal-successor | 70 | 2 | 20 | 0 | 5 | 11 | 46 |
| C5-retirement | 59 | 1 | 5 | 0 | 4 | 6 | 51 |
| C6-mod-action | 44 | 4 | 31 | 0 | 0 | 2 | 44 |
| C6-highlight-reconciliation | 64 | 4 | 29 | 1 | 2 | 6 | 41 |
| C6-app-repair | 60 | 2 | 28 | 1 | 9 | 5 | 34 |
| C6-scheduled-post-displacement | 62 | 3 | 26 | 1 | 2 | 4 | 40 |
| C6-app-account-health | 61 | 6 | 29 | 0 | 1 | 3 | 43 |
| C6-app-account-recovery | 61 | 2 | 24 | 1 | 0 | 3 | 34 |
| C6-delete-goal | 64 | 2 | 19 | 0 | 4 | 4 | 28 |
| C6-deletion-verification | 55 | 1 | 9 | 1 | 9 | 8 | 14 |
| C6-goal-health | 56 | 2 | 24 | 17 | 3 | 3 | 39 |
| C7-crosspost-dispatch | 71 | 0 | 1 | 0 | 0 | 5 | 65 |
| C7-crosspost-ingestion | 61 | 0 | 1 | 0 | 0 | 5 | 38 |
| C7-moderation-mirror | 54 | 0 | 1 | 0 | 0 | 8 | 54 |
| C7-milestone-schedule | 47 | 0 | 1 | 1 | 0 | 2 | 37 |
| C7-milestone-batch | 65 | 0 | 2 | 0 | 0 | 3 | 39 |
| C7-milestone-recovery | 56 | 0 | 1 | 0 | 0 | 2 | 49 |
| C8-posts-updater-run | 41 | 6 | 13 | 0 | 12 | 8 | 29 |
| C8-job-runner | 42 | 5 | 4 | 10 | 1 | 4 | 22 |
| C8-request-error-boundary | 9 | 1 | 1 | 0 | 0 | 0 | 3 |
| C8-post-kind-migration | 34 | 7 | 12 | 2 | 0 | 1 | 26 |
| C8-after-subscribe-migration | 37 | 13 | 13 | 1 | 4 | 3 | 29 |
| C8-community-mutation-lease | 25 | 2 | 4 | 6 | 0 | 4 | 16 |
| C8-route-registration | 6 | 0 | 2 | 0 | 2 | 3 | 2 |

## Handoff by owner

Use each `path reason owner:area` entry to reproduce the exact gap with
`npm run audit:validate -- --final`. Match its path steps to the current
caller. Check the named fault and nearby success, the resulting writes and
the diagnostic. Reconcile overlapping sweeps together. Keep retired code's
last writer, compatibility decision and replay proof in the record. Separate
evidence corrections from runtime fixes. Keep outstanding work in an open
workflow issue even when the original section issue is closed.

| Owner       | Open GitHub issue and scope                                                       |
| ----------- | --------------------------------------------------------------------------------- |
| W1          | #250 loading and refresh                                                          |
| W2          | #247 user actions, repair and erasure                                             |
| W3          | #251 analytics and daily baseline                                                 |
| W4          | #249 creation and submission recovery                                             |
| W5          | #245 lifecycle and AutoGoal                                                       |
| W6          | #246 integrity, highlights and recovery                                           |
| W7          | #248 crossposts and milestones                                                    |
| W8          | #244 shared infrastructure, leases and retained migrations                        |
| S7, S8, S12 | #239 concurrency, #240 scheduling, #243 configuration                             |
| S3, S5, S9  | #242, #241 and #238 closed. Route findings to the W owner above by path category. |

At review time #234, #237 and #252 remain open. #252 also asks for
handoff, allowlist, cron-action and new entry-point enforcement beyond
this evidence check. #458 is the open known issue for deleted-account
identifiers. #459 is an open checklist, including the pre-send failure
in [R-W7-12](records/R-W7-12.md) under #248. Delivery being disabled
does not repair a lost page. Open follow-ups include #205, #206, #208,
#221 and #224. Closed #204, #207, #209, #225, #226 and #227 are historical
references. Issue state alone proves no test or deployed outcome.

## Independent source checks

- `src/server/manifestDispatch.test.ts` accounts for every callback,
  exercises the updater and detects missing upgrade registration even with
  unchanged constants. `dependencyPolicy.test.ts` checks all three update
  classes. Adding both to C8-route-registration resolves six reference
  mismatches without changing a rating. Its two partial outputs still need
  compensation and line evidence.
- `src/server/triggers/scheduler.ts` wraps milestone recovery, retirement,
  permission-gated jobs, crosspost dispatch and maintenance. Nested actions
  include recovery and health gates, community activity, onboarding,
  automatic retry, queued updates and goal health. Check the permission
  skips and worker outcomes in `scheduler.test.ts`, including the typed
  maintenance outcome and S11 transport fault. Revisit both retained C8
  migration paths with #244. A batch summary cannot establish every
  per-record failure was handled.
- `src/server/utils/cronRun.test.ts` checks later actions after a throw,
  repeat counts with first-seen time and summary skip reasons.
  `cronRunMarks.test.ts` checks killed and missed invocations and overlap.
  A next-run mark cannot detect permanent loss of delivery on its own.
- The historic premise in [R-S8-01](records/R-S8-01.md) predates
  `core/schedulerJobCleanup.ts`. Its integration suite now checks targeted
  cancellation, absence and replay. Installed 0.15.7
  `SchedulerClient.d.ts` returns scheduled and cron jobs filtered by
  manager. Local fixtures cannot prove which jobs exist on an installation.
  D13 still requires verified author deletion. S1, S10 or the S11 network
  failure alone provide no such evidence.

## Production remains open under D10 and D25

The [allowlist](scheduled-jobs.md) expects one posts-updater start per
minute and one-offs for account recovery and milestone notifications only
when scheduled. The plan names 2.8.2. The observed lines did not confirm
the installed version. Three read-only 24-hour CLI samples of
`subscriber-goal` on r/SubGoal on 2026-12-16 began at 17:07:46,
17:08:47 and 17:13:15 UTC. The first checked access. The second contained
957 starts and zero summaries. These overlapping samples cannot be added.

The last request covered 2026-12-15 17:13:15 to 2026-12-16 17:13:15 UTC
plus a 40-second stream. Returned start timestamps ran from 01:09:51 to
17:13:51 UTC on Dec 16. Of 965 inclusive minute slots, 957 distinct
minutes had a start, leaving eight without a visible start. Zero
`cron_run_summary` lines or cleanup summary, kept or list-failure events
were visible. One S11-shaped network line is a canary only. The
[log budget](../docs/logging-spec.md#platform-limits) of 5,000 events
or seven days and the incomplete window preclude delivery conclusions.

The [prior sample](reviews/step0-production-logs.md) for r/ReuseOrRecycle
covered Dec 4 22:00 to Dec 5 22:00 UTC with 1,436 starts, five missing
minutes and no new summary instrumentation. It predates this build. A
second current installation has not been designated for this run.
Obtain two approved, version-confirmed windows and independent job
inventories, compare expected starts to summaries and explain every gap.
Keep old-version upgrade claims fixture-only and obtain specific
maintainer decisions for any remaining exceptions before closing #234.
