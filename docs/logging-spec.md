# Logging spec: no silent failures

This spec comes from the silent-error audit (#234, #237). Every audit issue's
"Patch command-line error output" step follows it. The goal: every location
that passes data prints an error to `devvit logs` when it fails, and nothing a
cron job does repeats silently.

## Platform limits

- `devvit logs` keeps at most **5,000 events or seven days**, whichever comes
  first ([Devvit FAQ](https://developers.reddit.com/docs/versioned_docs/version-0.15/guides/faq),
  "Building and Testing"). `posts-updater-job` runs every minute (1,440 runs a
  day), so each line it prints on every run uses about 29% of that budget for
  one day. Log failures and actions taken on their own lines; put
  deliberate skips and no-op outcomes in the run summary.
- Server code logs with `console.info` / `console.warn` / `console.error`.
  Client code only reaches the browser console. Client failures need the
  client error route (to be added under #237) before they show in
  `devvit logs`.

## The one logging channel

Use `logDiagnostic(level, event, context, error?)` from
`src/shared/diagnostics.ts`. It prints `[diagnostic] {json}`, sanitizes
usernames, user IDs, tokens and paths, and caps text length and context
fields. Don't change existing event names. Never log usernames or user IDs.

### Context fields

| Field                   | Meaning                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------------- |
| `workflow`              | The workflow, ideally the audit path id from `audit/paths.json` (e.g. `C5-queued-post-update`) |
| `phase`                 | The step within the workflow                                                                   |
| `area`                  | Optional: the inspection area id a log exists to cover (e.g. `"7.08"`)                         |
| `reason`                | Why something was skipped, deferred or rejected                                                |
| `operationId`, `postId` | Correlation ids when known                                                                     |

## Handoff points

Each of these must print a `warn` or `error` line with context when it fails:

- client → server request, and the client's handling of the response
- Reddit API call
- Redis read, write or transaction (including `exec()` returning `null`)
- trigger and scheduler entry
- job enqueue, dequeue and `runJob`
- realtime publish
- parse, serialize and validate
- every action a repeating cron job performs

Internal function-to-function calls are excluded unless they cross a category
boundary.

## Levels

| Outcome                                          | Level                                                     | Notes                                                                                                |
| ------------------------------------------------ | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Failure                                          | `error` (or `warn` when it will be retried automatically) | Include the error object                                                                             |
| Deliberate skip, deferral, busy lock, ineligible | `info` with `reason`                                      | In a cron job, record it with `run.skip()` so it appears in the summary instead                      |
| Success of a request-driven workflow             | `info`, only at the final outcome                         | Not at every step                                                                                    |
| A location that genuinely can't log              | none                                                      | Add a `diagnostic-allow-silent: <reason>` comment; `src/shared/diagnosticsAudit.test.ts` enforces it |

## Cron jobs: `startCronRun`

`src/server/utils/cronRun.ts` implements the cron rule. `onPostsUpdaterJob`
(`src/server/triggers/scheduler.ts`) is the reference implementation.

```ts
const run = await startCronRun(redis, "posts_updater");
await run.action("queued_post_updates", (fail) =>
  updateQueuedPosts(appSettings, subreddit, fail),
);
if (!allowed) run.skip("automatic_goal_retry", "permission_work_paused");
await run.finish();
```

- `run.action(name, fn, outcomeOf?)` runs one action. If it throws, the error is
  logged as `cron_action_failed` (error) at once, with no Redis call, and
  the run continues with the next action. The repeat count is in the
  summary. `outcomeOf` can
  map the result to `acted` / `skipped` / `idle`. A failed gate counts as
  closed (confirmation rule).
- **Actions that catch their own errors must report them.** `fn` receives
  `fail(reason)`. Call it from the catch, after the action's own diagnostic,
  with a short, stable reason (a workflow name, or `post:<id>` for a per-item
  failure). The run then counts the failure like a throw and logs
  `cron_action_failed` at `warn` with the `reason` (the action already logged
  the error itself). Without this, a caught failure would show as `ran`.
  Functions that take `fail` default it to `ignoreCronFailure` so they still
  work outside a cron run.
- **Failure history** is saved only in `run.finish()`, never while actions run.
  For each failed action, one MULTI on
  `cron_action_failures_v2:<job>:<action>` runs `hIncrBy count`,
  `hSetNX firstRecordedMs`, `hGet firstRecordedMs` and a one-day `expire`,
  so the count, timestamp and expiry commit together or not at all.
  - **Count:** failures in a streak with no full day between them. A success
    leaves it alone; the key expires a day after the last recorded failure.
  - **First recorded:** the failure time saved by the first run to save in
    the streak. With overlapping runs that can be a later failure than the
    earliest one.
  - **Limits:** every save call must finish by run start + 25 seconds. A WATCH
    conflict is retried once. A transaction still in flight when the limit
    passes is discarded instead of sending EXEC. If time runs out, Redis fails or retries run
    out, the action shows `failed(history unavailable)` and one of
    `cron_failure_state_skipped`, `cron_failure_state_unavailable` or
    `cron_failure_state_conflict` is logged.
- `run.finish()` prints one `cron_run_summary` line per run, even if saving
  failed: duration, failure counts, and `a_<action>` = `ran` / `acted(...)`
  / `skipped(reason)` / `failed(xN first recorded <time>)` /
  `failed(history unavailable)` with each action's duration, in the order
  the actions ran. That line also proves the job ran. It's `warn` when any
  action failed, `info` otherwise.
- **Typed outcomes.** A posts-updater action returns `acted(detail)`,
  `skipped(reason)` or `idle` instead of `ran`. Gates print
  `acted(open:<reason>)` or `skipped(gate_closed:<reason>)`. Actions that
  dispatch due jobs pass the runner's result map to `dueJobsOutcome`
  (`src/server/jobs/dueJobsOutcome.ts`): each result is listed, a saved
  deferral is `deferred` (not a failure), all-busy is `skipped(lock_busy)`,
  a deadline before any job finished is `skipped(budget_exhausted)`, and
  `retry` or `exhausted` calls `fail`. When an action reports a failure, its
  typed detail stays in the summary:
  `failed(x2 first recorded <time>; <detail>)`.
- **Run marks (observational).** `run.annotate(fields)` adds fields to the
  summary. The posts updater passes `observeCronRunStart` and calls
  `recordCronRunFinish` before `run.finish()`
  (`src/server/utils/cronRunMarks.ts`). The hash
  `cron_run_marks_v1:<job>` holds `startedMs` and `finishedStartedMs` with a
  7-day TTL set in the same MULTI as each write. Writes are WATCH/MULTI
  guarded: a start never replaces a newer start, a finish is saved only
  while its own start is the latest, and nothing is written after the
  2-second mark deadline. The next summary reports `previousRun` (`none`,
  `finished`, `unfinished`, `overlapping` or `unknown`) and, after a gap over
  90 seconds, `previousRunGapMs` and `missedRuns`. A failed mark logs
  `cron_run_marks_unavailable` at `warn` and never stops the run. A cron that
  stops entirely still shows only as missing summary lines.
- **Step lines** (`[posts-updater] step=<action> ...`) print only for failed
  steps and steps that took 1 second or more, so a run cut off at 30 seconds
  still shows what failed or took the time.

## Tests

Each logging change adds a test that the diagnostic fires on the failure
branch. See `src/server/utils/cronRun.test.ts` and the
"keeps running later actions when one throws" case in
`src/server/triggers/scheduler.test.ts`.
