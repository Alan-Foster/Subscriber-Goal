# S8 review: cron rule, one-off jobs, time math and limits

Sweep #240 (S8). Reviewed on `main` code (the audit branches don't include
#255). Where #255 changes the answer, the table says so.

## Cron rule audit: every action of `posts-updater-job`

The cron rule: when it acts, log `info`; when it fails, log `warn`/`error`
with a repeat count, caught so the next action runs; when it's skipped, log
`info` with a reason; plus one summary line per run.

| Action                                                                | Acts → logged?                                                          | Fails → logged?                  | Repeat count?                                   | Skips → logged?                                            |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------- | -------------------------------- | ----------------------------------------------- | ---------------------------------------------------------- |
| Milestone recovery                                                    | No                                                                      | Yes (`scheduler_task_failed`)    | No                                              | —                                                          |
| Recovery gate                                                         | —                                                                       | Yes                              | No                                              | Gate closed: not on main; `skipped(gate_closed)` with #255 |
| Community activity (daily count, backfill)                            | No (backfill busy lock silent, `R-S7-02`)                               | Yes                              | No                                              | —                                                          |
| Health gate                                                           | —                                                                       | Yes                              | No                                              | As recovery gate                                           |
| Permission-gated jobs (app repair, source deletion, displacement)     | Job results discarded (`R-S9-08`)                                       | Yes; runner logs exhaustion      | No                                              | Budget deferral logged; busy worker lock silent            |
| Crosspost dispatch                                                    | Yes (ingestion summary)                                                 | Yes                              | No                                              | Lock held: logged                                          |
| Maintenance migrations (post kind, after-subscribe, tracking repairs) | Partly (progress logs)                                                  | Yes                              | No                                              | Busy locks silent (`R-S7-02`)                              |
| Onboarding                                                            | Yes (core logs)                                                         | Yes                              | No                                              | Busy locks silent (`R-W5-03`, `R-S9-18`)                   |
| AutoGoal retry                                                        | Yes (scheduler summary)                                                 | Yes                              | No                                              | Several silent skips (`R-W5-08`)                           |
| Queued post updates                                                   | Yes (`Updating N posts`, cleanup lines)                                 | Yes, per post                    | **No, per post** (`R-S8-03`, seen in `R-W6-01`) | —                                                          |
| Goal health                                                           | Findings logged                                                         | Yes (`goal_health_check_failed`) | No                                              | Throttled run: silent                                      |
| **Run summary**                                                       | On main: only `postsUpdaterJob ran at …`. With #255: `cron_run_summary` |                                  |                                                 |                                                            |

**Every action catches its own errors and returns normally**, so #255's
`run.action` almost never sees a throw. Its repeat counts and `failed(xN)`
summary would rarely fire: **`R-S8-02`** (found in my own #255; fix
proposed in the record).

## One-off jobs

| Job                          | Scheduled from                                  | Cancelled?                              | Verdict                                                                                                                                         |
| ---------------------------- | ----------------------------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `app-account-recovery-job`   | 3 `runJob` calls in `appAccountRecovery.ts`     | Never (`cancelJob` isn't used anywhere) | The handler checks the stored incident token, so a stale job exits. `runJob` failures propagate to logged callers. Retry caps: `R-S7-06` (#206) |
| `milestone-notification-job` | 3 `runJob` calls in `milestoneNotifications.ts` | Never                                   | Continuation failures are caught and logged; recovery runs every minute through milestone recovery                                              |

## Time math (8.04, 8.05)

- AutoGoal 24 h window, 30-minute successor grace and 48 h prerequisite window: assessed in #245 deep dive B (`R-W5-07` to `R-W5-09`).
- Daily stats and CTA activity use UTC day boundaries (`utcDayMs` in `subscriberDailyStats.ts` and `ctaActivity.ts`), so they don't depend on the server's time zone.
- Retry delays come from `getJobRetry` / `getJobBackoffDelay` (`jobs/backoff.ts`) and the AutoGoal delay table (`subGoalData.ts:94`).

## Cooldowns and "next run at" state (8.06)

Next-run state lives in the job records (`jobs/record.ts`, `nextRunAt`) and
the due-jobs index. Unknown members of that index are never cleared:
**`R-S9-07`**. Throttles such as goal health's `goalHealthThrottleKey` expire
through Redis TTLs.

## Platform limits

The app declares one recurring task (`posts-updater-job`), well under the
10-recurring-action limit, unless legacy jobs still exist (**`R-S8-01`**).
`runJob` calls are one per incident or per continuation batch, far below 60
per minute; a rate-limit error would propagate to a logged caller.
