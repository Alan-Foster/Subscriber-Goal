# S7 review: retries, time budget and background work

Sweep #239 (S7), sub-tasks "Retry and backoff", "Time budget" and
"Fire-and-forget work and `runJob` hand-offs".

## Retry and backoff (7.08)

The runner caps and logs retries (`job_runner_attempts_exhausted`), and every
transaction loop has a cap (see `s7-transactions.md`). The gaps are already
verified in code and planned in **#206**, recorded as **`R-S7-06`**:
killed runs don't count as attempts, and three per-item retries have no
cap. Two retry problems recorded elsewhere also belong here: transaction loops
never actually retry in production (**`R-S7-03`**, #226), and a corrupt
AutoGoal failure counter restarts at 0 (**`R-S9-15`**).

## Time budget (7.06)

`src/server/utils/timeBudget.ts` exists, and the job runner stops and logs
`job_runner_budget_deferred` at its deadline. Phases outside the runner don't
all check the budget. This is planned in **#207**, which depends on **#201**,
and recorded as **`R-S7-07`**. With #255 deployed, a killed posts-updater run
shows up as a missing `cron_run_summary` line, and each phase's duration is in
the summary.

## Fire-and-forget and `runJob` (7.09)

- The only server-side fire-and-forget is the journey telemetry after a join:
  **`R-S7-08`** (low).
- `scheduler.runJob` calls in `appAccountRecovery.ts` (3) and
  `milestoneNotifications.ts` (3) are awaited. A failure either propagates to
  a logged caller or, for milestone continuations, is caught and logged.
- `setTimeout` uses are awaited sleeps and timeouts, not detached work.
- ESLint `no-floating-promises` blocks new unawaited promises.
