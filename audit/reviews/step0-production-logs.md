# Step 0: production log review (2026-12-05)

Epic #234 Step 0, sub-tasks of #237 "Production log review" and "Scheduled-job
inventory". Read-only: logs were pulled with `npx devvit logs <subreddit>
subscriber-goal --since 1d`, stopped after 90 s each. Nothing was deployed,
uploaded or published. The installed version predates #255, so no
`cron_run_summary` lines exist yet.

## Installations read

| Installation     | Window (UTC)                         | Lines | Run lines | Minutes with no run |
| ---------------- | ------------------------------------ | ----: | --------: | ------------------: |
| r/SubGoal (hub)  | 2026-12-05 08:54 to 21:57            | 5,025 |       693 |   91 of 784 (11.6%) |
| r/ReuseOrRecycle | 2026-12-04 22:00 to 2026-12-05 22:00 | 2,881 |     1,436 |   5 of 1,441 (0.3%) |

Only two installations were read: these are the two named in earlier records.
The sub-task asks for at least three; a third needs the maintainer to name one.

## Events, grouped

**r/SubGoal**

| Count | Event                                                  | Posts | Assessment                                                  |
| ----: | ------------------------------------------------------ | ----: | ----------------------------------------------------------- |
|   690 | `scheduler_post_update_failed` (error)                 |     1 | **Repeats every run** for `t3_1xstm2j`. `R-W6-01` recurred. |
|   689 | `subscriber_goal_emergency_fallback`                   |     1 | Same post, every run.                                       |
|    38 | `auto_create_goal_suppressed` (`subreddit_not_public`) |    19 | Expected: r/SubGoal is restricted. Logged with a reason.    |
|    28 | `subscriber_goal_post_archived` (`render_skipped`)     |     7 | Expected skip, logged with a reason.                        |
|     3 | `onboarding_goal_highlight_ensurance_completed`        |     0 | Expected.                                                   |
|     1 | `app_repair_phase_failed` (`13 INTERNAL … 500`)        |     0 | One-off transient; logged.                                  |
|     1 | `crosspost_phase_failed` (`13 INTERNAL … 500`)         |     1 | One-off transient; logged.                                  |

Untagged lines: `Updating 1 posts` 685 times (the deleted post above),
crosspost ingestion summaries every run (400 revisions fetched each time),
10 `crosspost_retry_skipped` with `lock_held` (normal contention, logged).

**r/ReuseOrRecycle**

| Count | Event                                           | Posts | Assessment                                     |
| ----: | ----------------------------------------------- | ----: | ---------------------------------------------- |
|     4 | `onboarding_goal_highlight_ensurance_completed` |     0 | Expected.                                      |
|     1 | `scheduler_post_update_failed` (S11)            |     1 | One-off network failure; logged, not repeated. |

## Findings

1. **`R-W6-01` recurred (confirmed, updated).** The deleted post `t3_1xstm2j`
   fails on every run again, now with a new error shape:
   `5 NOT_FOUND: post t3_1xstm2j has been deleted` (S10 in
   `audit/error-shapes.md`). `classifyPostLookupError`
   (`src/server/core/postRetirement.ts:30`) returns `retryable` because grpc-js
   sets `code` to the number 5 and the classifier only reads string codes; the
   message says "has been deleted", which its regex ("was deleted") misses. The
   maintainer reported the logs clean on 2026-11-28, so this either came back
   or the earlier check missed it.
2. **Missed cron minutes on the hub (new, `R-S8-04`, suspected).** The run line
   prints first thing in `onPostsUpdaterJob` (`scheduler.ts:674`), so 91 missing
   minutes on r/SubGoal are runs that never started or whose output was lost.
   r/ReuseOrRecycle, with far less work per run, misses 5 of 1,441 (three of them on the hour: 09:00, 11:00, 16:00).
3. **New error shapes.** S10 (above) and S11, a transient
   `2 UNKNOWN … LinksAndComments/Info: read tcp` network error.
4. **Expected periodic events present:** every observed run printed its run
   line and the crosspost ingestion summary; no other missing periodic event.

## Scheduled-job inventory

**Not run.** `scheduler.listJobs()` only runs inside app code on an
installation, and the Devvit 0.15.x CLI has no listing command
(`audit/scheduled-jobs.md`). Getting the inventory needs the logging change
planned there (a `scheduled_job_inventory` line on install, upgrade and
repair), which is a code change and belongs with the fixes. `R-S8-01` stays
suspected until then.

## Repeat at the end

The last sub-task (repeat this review after the logging patch ships) stays
open: no logging patch has been published yet.
