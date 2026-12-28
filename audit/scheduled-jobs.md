# Scheduled jobs: allowlist, inventory and wind-down design

Sweep #240 (S8), "Scheduled-job inventory and legacy wind-down". Record
`R-S8-01`.

## Allowlist (what the current code expects)

| Job name                     | Created by                                                                       | Manager       | Kind      | Endpoint                                         |
| ---------------------------- | -------------------------------------------------------------------------------- | ------------- | --------- | ------------------------------------------------ |
| `posts-updater-job`          | `devvit.json` `scheduler.tasks` (`cron: */1 * * * *`)                            | `DEVVIT_JSON` | recurring | `/internal/scheduler/posts-updater-job`          |
| `app-account-recovery-job`   | `scheduler.runJob` in `src/server/core/appAccountRecovery.ts` (3 call sites)     | `USER`        | one-off   | `/internal/scheduler/app-account-recovery-job`   |
| `milestone-notification-job` | `scheduler.runJob` in `src/server/core/milestoneNotifications.ts` (3 call sites) | `USER`        | one-off   | `/internal/scheduler/milestone-notification-job` |

The `goal_refresh` action runs inside `posts-updater-job` and checks due age from the publication timestamp. It adds no recurring task or one-off job.

No `runJob` call passes `cron`, so the current code never creates a recurring
runtime job. **Any recurring job other than `posts-updater-job` is unknown.**

The `post_retirement` action runs inside `posts-updater-job` (#394). The
`post_retirement_due_v1` sorted set indexes pending records in Redis. Enqueue commits the due entry and
tombstone together. The updater processes due posts under 45-second per-post locks. Each claim scans up
to eight successor pages with a count of 500, checks its deadline between pages,
and commits the cursor with each page's deletions. Completion or retry exhaustion removes the due entry.
The terminal record expires after 30 days.

The `manual_goal_creation_recovery` action also runs inside `posts-updater-job` via `dispatchScheduledJobs` (#208). The
`manual_goal_creation_recovery_due_v1` sorted set indexes pending manual creation operations whose submission outcome is
unknown or whose post-submit steps have not yet finished, with a 24-hour payload TTL (`manual_goal_creation_recovery_v1:<operationId>`).
The updater processes up to five due operations per tick under the shared job-runner lock (`manual_goal_creation_recovery_job_v1_lock`),
checks the request deadline reserve before scanning, and removes the due entry on completion, skip, or capped retry/deferral exhaustion.

## Known legacy names

| Name                                                                                                                      | Origin                                                                                                                                                   | Expected state                                                                        |
| ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `postsUpdaterJob`                                                                                                         | Devvit Blocks version: `startSingletonJob(context.scheduler, 'postsUpdaterJob', '* * * * *')` in `_original/src/triggers/appChanged.ts:19` at `4783d61^` | May still exist on installations upgraded from before 2026-01-26 (`R-S8-01`)          |
| `invite-new-subs-poll-job` (`*/5 * * * *`), `invite-new-subs-report-job` (`0 */12 * * *`), `invite-new-subs-delivery-job` | `devvit.json`, 2026-10-22 to 2026-11-06 (`32c29d7` → `b6a12c4`)                                                                                          | Should have been replaced on upgrade (Devvit re-syncs `DEVVIT_JSON` jobs); unverified |

## Inventory (tracked in #539)

The Devvit 0.15.x CLI has no command for this. `scheduler.listJobs()` only runs
inside app code on the installation. `src/server/core/schedulerJobCleanup.ts`
calls it at the end of an app repair and logs `scheduler_job_cleanup_summary`.

In the summary, `DEVVIT_JSON`, `USER`, `MANAGER_UNSPECIFIED` and `unknown` count
jobs by **manager**, before any are cancelled. `unknown` means that the manager
could not be determined, not that the name is unfamiliar.

Each job left after the cleanup is named by a `scheduler_job_remaining` line, one
per name, schedule and manager, with a `count`. The line is `info` for a job on
the allowlist above and `warn` for any other, including `posts-updater-job` with
another schedule or manager, or a second copy of it. A job whose cancel could not
be confirmed is still listed. At most 20 lines print, unexpected jobs first. The summary
adds `remaining`, `unexpected` and `unnamed` (jobs past that limit). When the jobs
can't be listed, the summary has none of the three.

The cleanup compares its listings with each other, including the one it takes
after cancelling. If they disagree, for example because a job was added in
between, the summary has `conflicting` instead of those three totals. A
`scheduler_job_list_conflict` line names each such job, at most 20: `warn` for a
recurring job, `info` for a one-off.

Judge the inventory separately from the cleanup, by comparing each job's name
and schedule with the allowlist above:

| Result         | When                                                                                                                                                                                                                              |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Pass**       | The summary has `unexpected` 0 and `unnamed` 0, and `cron_run_summary` shows that `posts-updater-job` runs.                                                                                                                       |
| **Fail**       | A `warn` `scheduler_job_remaining` line for a job whose manager is known, and whose cancel is not `uncertain`: an unfamiliar name, a wrong schedule, a wrong manager, or a second copy of a recurring job.                        |
| **Unverified** | Anything else: a summary without `remaining` (no listing, or `conflicting` jobs), `unnamed` above 0, a job whose manager is `unknown`, or a job listed only because its cancel is `uncertain`. Check again after the next repair. |

Live evidence comes from r/SubGoal and r/ReuseOrRecycle, and covers jobs of the
current version only. No installation from before 2026-01-26 is available (D10),
so removal of the old jobs after an upgrade is proven only by the fixtures in
`src/server/core/schedulerJobCleanup.integration.test.ts`. If such an
installation upgrades later, add its logs as evidence.

## Wind-down rule (as implemented)

| Case                                                                                                                               | Action                                                  | Log                                                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `postsUpdaterJob` with cron `* * * * *`, or a one-off `invite-new-subs-delivery-job`, with manager `USER` or `MANAGER_UNSPECIFIED` | `cancelJob(id)`, then confirm that it is gone           | `info` `scheduler_job_cleanup_cancelled` with name and schedule                                                        |
| Job whose manager is unknown                                                                                                       | Keep                                                    | `info` `scheduler_job_cleanup_kept` with name and schedule                                                             |
| `invite-new-subs-poll-job`                                                                                                         | Keep                                                    | `info` `scheduler_job_cleanup_kept` with name and schedule                                                             |
| Any other job with a known manager, including an unfamiliar name or an extra `posts-updater-job`                                   | Keep                                                    | `warn` `scheduler_job_remaining` with name, schedule and count                                                         |
| A cancel that fails or can't be confirmed                                                                                          | Retry on the next repair, at most 5 times, then keep it | `warn` `scheduler_job_cleanup_uncertain` with attempt count; then `info` `scheduler_job_cleanup_kept` with `exhausted` |

**Requirements:**

- **Safe to run twice:** cancelling an already-cancelled id is treated as done.
- **Safe across concurrent upgrade runs:** the app-repair worker holds its lease while this runs.
- **Budget:** four `listJobs` calls, at most 10 cancels and one confirming `listJobs` call, well inside 30 s.

## Tests

`src/server/core/schedulerJobCleanup.integration.test.ts` covers cancelling only
the verified old jobs, replay, failed and unconfirmed cancels, the five-attempt
cap, two repairs at once, and naming every remaining job. It also checks that the
jobs the code expects match the allowlist above.
