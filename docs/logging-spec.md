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
  Browser console output never reaches `devvit logs`, so client `warn` and
  `error` diagnostics are forwarded to the server (see "Client diagnostics"
  below).

## The one logging channel

Use `logDiagnostic(level, event, context, error?)` from
`src/shared/diagnostics.ts`. It prints `[diagnostic] {json}`, sanitizes
usernames, user IDs, tokens and paths, and caps text length and context
fields. Don't change existing event names. Never log usernames or user IDs.

`logDiagnostic` never throws and never drops a line. A context value that
is an object, array or function prints as `[object]`, `[array]` or
`[function]`: it is never serialized, so nested fields can't skip the
redaction rules. A value that can't be turned into text (a null-prototype
object, an error whose `message` getter throws) prints as `[unprintable]`.
If the line still can't be built it prints
`{"event":"<event>","diagnosticFailed":true}` at the same level. A context
key named `event` can't replace the event name.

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

## Post views and refresh

GET /api/refresh returns total duration in Server-Timing. A 1% sample of
successful GET responses emits `refresh_served` with post kind, status and elapsed
milliseconds. This sample shows activity and cannot prove delivery of a
specific poll. Failure diagnostics are independent of success sampling.
An invalid refresh attempt ID returns 400 and logs `api_validation_failed`
with phase `invalid_attempt_id` before any receipt or goal lookup. The
warning omits the query string and user identity.
Client refresh failures keep the validated view and report a warning
through the existing bounded reporter. The server supplies the post ID.
At startup, unavailable icon, username or compact activity data can
degrade with a warning. Init and post-Join response assembly each share 750 ms between the profile lookup and
the fallback username lookup. If either uses the remaining budget,
`username_lookup_failed` reports `profile_timeout` and the phase (`profile`
or `username`). Authentication still comes from the request context.
After an accepted Tiny Join, optional activity has until the later of 50 ms
from its start and the required growth result. A deadline logs
`cta_activity_deferred` at info level. Actual lookup failures still warn.
Refresh rejects failed lookups so polling backs
off and the viewer keeps the validated view.

## Statistics and Journey reporting

- **Statistics events:** an event's claim, counters, labels, coverage and a
  pending record of its visitor and session marks commit in one Redis
  transaction. A failed event counts nothing. It logs
  `statistics_event_failed` (or `subscribe_side_effect_failed` with phase
  `statistics_confirmed_join`) and counts once if the same event ID is
  delivered again. Events aren't retried on their own, so one that is never
  delivered again is lost.
- **Visitor and session marks:** set right after that transaction. If that
  fails, `statistics_marks_deferred` warns and the event still counts. The next
  report finishes it in the event's own hour and logs
  `statistics_marks_recovered` with `recovered` and `dropped` counts (warn when
  damaged or expired records were dropped). A report that can't finish them
  answers 503 instead of showing counters without their sessions.
- **Journey events:** Join waits up to 1.5 seconds for its Journey events, then
  answers either way. A late interaction cannot start a new endJourney call
  after timeout. A rejection, a timeout or a rate-limited, invalid or
  unspecified receipt warns `journey_event_failed` with a `reason`. Duplicate,
  playtest, disabled and not-allowlisted receipts log `journey_event_skipped`
  at info.
- **Daily baseline:** `subscriber_baseline_recovered` (warn) marks a repaired
  malformed baseline. `subscriber_baseline_set` (info) gives `lateByMs` when
  the day's first count arrived more than an hour after UTC midnight.

## Community lease contention

The lock value of `subscriber_goal_community_mutation_v1_lock` is
`<caller>|<acquiredAtMs>|<uuid>`. Taking the lock already reads that value, so
naming the holder costs no extra Redis call. Every caller must pass a label from
`communityLeaseLabels` (`src/server/core/communityGoalLeaseDiagnostics.ts`); an
unlisted one fails the build.

| Event                      | When                                                    | Fields                                                     |
| -------------------------- | ------------------------------------------------------- | ---------------------------------------------------------- |
| `community_lease_busy`     | A caller gave up because the lease was held             | `label` (who waited), `waitedMs`, `holder`, `holderHeldMs` |
| `auto_create_goal_skipped` | AutoGoal found the lease held (`community_lease_busy`)  | `postId`, `holder`, `holderHeldMs`                         |
| `community_lease_timing`   | A caller waited 1 s or more, or held it for 5 s or more | `label`, `waitedMs`, `heldMs`                              |

`holder` is `unknown`, with no `holderHeldMs`, when the lock expired before it
was read or an earlier app version took it. A `holderHeldMs` over 30,000 means
the holder's request was already past its limit, so it was probably killed or
failed to release the lock.

`holderHeldMs` is approximate: it counts from just before the holder wrote the
lock. `heldMs` is exact for the work done, because it starts once the holder has
confirmed it owns the lock. Time spent taking the lock counts only in `waitedMs`.

## Client diagnostics

If startup still fails at the end of the 30-second recovery window,
`client_init_recovery_exhausted` warns once for that window. A manual retry
starts another bounded cycle with the same load ID. A prohibited view
offers no retry. The page limits below also apply to exhaustion, so the
browser may be the only place this warning appears.

Client code calls `logDiagnostic` like server code. Each client root
(`mountClientRoot`) installs a reporter (`src/client/utils/clientDiagnosticReporter.ts`)
that forwards every `warn` and `error` diagnostic to
`POST /api/client-diagnostic`, which re-emits it as `client_diagnostic` with
`clientEvent` set to the original event.

- **What is sent:** only `level`, `event`, `workflow`, `phase`, `reason`,
  `errorName` and `status` (`src/shared/clientDiagnosticReport.ts`).
  `event` and `workflow` must be registered there (a test scans
  `src/client` and fails on a missing name; an API path becomes its route
  name). `errorName` is a standard error name or `other`. `phase` and
  `reason` are short tokens that may not look like an ID. Error messages,
  stacks, URLs, destinations, usernames and user IDs stay in the browser
  console. When you add a client warn/error event, register it.
- **Bounds:** the browser sends each event, workflow and phase once per
  page, and at most 5 reports per page, with the stable visitor ID so
  logged-out viewers get their own allowance. The server counts every
  request before reading its body: 6 per sender and 30 per installation
  each minute, in `client_diagnostic_rate_v1:<scope>:<minute>` counters
  that expire after 2 minutes. The global body parsers (and the telemetry
  router's) skip this route; it reads at most 1 KB itself, so an oversized
  or malformed body is rejected inside the same budget. Drops log one
  `client_diagnostic_dropped` per installation every 10 minutes
  (`client_diagnostic_rate_v1:drop_log:<window>`, 20-minute TTL). If the
  counter can't be written, the route drops the report and warns
  `client_diagnostic_limit_failed`, once a minute per server instance.
- **No recursion:** a failed report is dropped silently, and a diagnostic
  logged while a report is being made is never reported again.
- **Render crashes:** both roots render under `ClientErrorBoundary`, which
  shows the English `post.loadError` message and logs
  `client_render_failed`.

## Public route rejections

A public route that refuses a request with a 4xx calls `rejectRequest` or a
route rejecter from `createRequestRejecter` (`src/server/routes/public/request.ts`).
It logs `api_request_rejected` at `info` with `route`, `workflow`, `status`
and a stable `reason`, and never logs the request body or the user.

## Request errors and scheduler routes

- **Uncaught route errors:** `unhandledRequestErrorHandler`
  (`src/server/utils/requestErrorBoundary.ts`) logs one
  `unhandled_request_error` and answers. If headers were already sent it
  doesn't call `next(error)`: Express 5's final handler would print the raw,
  unsanitized error a second time. Instead it closes a partial response's
  connection and leaves a finished one alone. If writing the error response
  fails, it logs `request_error_response_failed` once and sends an empty 500
  with the route's staged body headers removed (or closes a partial
  response). The handler keeps four parameters, or
  Express won't treat it as error middleware.
- **Install and upgrade setup:** thrown lifecycle operations log a warning
  `app_changed_phase_failed` with the `lifecycleSource` and the failing phase,
  including `lifecycle_repair_schedule`, `onboarding_eligibility`,
  `onboarding_reconciliation`, `onboarding_goal_arm`, and
  `onboarding_reminder_schedule`. The route still logs
  `internal_trigger_failed` and returns 503. The existing due worker can
  recover an onboarding state write after the repair marker is saved.
- **Scheduler job routes** log their result once per run. The app-account
  recovery route logs `app_account_recovery_job_result` with `outcome` (the
  returned status), at `warn` for `missing`, `acceptance_failed` and
  `verification_failed`, and `scheduler_payload_invalid` (warn) for a
  payload it rejects. A thrown job logs only `scheduler_route_failed`.

## Onboarding recovery

When only ambiguous app posts with Post Data and no stored goal configuration
remain, `goal_recovery_review_required` reports `post_data_only` and counts.
A pin confirms placement only. Ask a moderator to open the original posts
and check for a working successor before manually creating a replacement.
Keep uncertain pins in place. Repair uses the existing unknown-identity
counter and a pending creation uses the existing bounded deferral.

An unreadable onboarding goal hash logs `stored_state_conflict` once per
process. The due workflow reports `onboarding_subscriber_goal:state_unparseable`
through the cron failure counter each time it cannot proceed. If the creation
reload cannot confirm the due record, `onboarding_goal_creation_deferred`
identifies the original operation with `state_unparseable`,
`state_missing_on_reload`, or `state_read_failed`. A resumed processing
state logs `onboarding_goal_processing_resumed` with the operation and
saved attempts. Caught reminder and goal execution errors and onboarding
index errors also reach the cron failure counter.

Upgrade reconciliation logs `onboarding_lifecycle_reconciliation_checked` for
legacy migration contention and pending or unrearmable submission
reconciliation. It includes the reason and any readable operation identity
when reconciliation inspects stored state. The legacy migration contention
decision omits goal and reminder state fields.

## Cron jobs: `startCronRun`

AutoGoal logs `auto_goal_worker_index_restored` at `info` when it rebuilds a
missing worker due-index entry from the recorded retry deadline. The event
includes the saved `nextRunAt` and `attempts`. An interrupted processing
record can be reindexed after the source queue head changes. The runner
checks the existing job lock before reclaiming it. Failed index repairs log
`job_runner_job_failed` with `phase: index` and report
`automatic_goal_retry:index` to the cron failure counter.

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
- **A condition that persists across runs** (a post whose stored goal is
  unusable, for example) prints its own error once per item with
  `logDiagnosticOnce`, and reports `fail("<condition>:post:<id>")` on every
  run. The once-line describes the problem; `cron_action_failed` and the run
  summary carry the repeat count and first-seen time. Example: the emergency
  goal fallback reports `goal_unusable:post:<id>`.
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
  the actions ran. Actions that were `idle` in under 1 second are listed by
  name in one `idle` field instead. A field longer than the 300-character
  context limit is printed whole on `cron_run_summary_detail` lines (split at
  commas, `part` of `parts`), and the summary keeps its start, a pointer to
  those lines and the duration. That line also proves the job ran; the
  posts updater prints no start line. It's `warn` when any
  action failed, `info` otherwise.
- **Startup refresh retries.** Each stale refresh checks its own cron failure
  expiry before contacting Reddit. For three minutes after a recorded failure
  it reports `skipped(recent_failure)` without extending the cooldown.
  Budget exhaustion is unusual before queue work and still counts as a failure.
- **Community blacklist.** The posts updater runs `blacklist_refresh` first
  so queued updates cannot consume its budget. A valid saved list less than ten minutes old is
  idle. A successful Wiki refresh reports `acted(updated)`. Budget and
  concurrency skips use `budget_exhausted` and `already_refreshed`.
  Failed refreshes use the standard cron failure history. Invalid stored
  data and failed Wiki reads log `blacklist_check_degraded`.
  Init, creation and destination checks read only the saved list. A missing,
  invalid or unreadable list logs `blacklist_unavailable_allowed` under #344.
  The reasons are `no_last_known_list` for a missing key, `last_known_invalid`
  for malformed JSON or invalid entries, and `last_known_read_failed` for a
  Redis error. Valid reads are quiet, including during a Wiki outage.
- **Community icon.** The posts updater runs `icon_refresh` immediately after
  `blacklist_refresh`, before queued work. It is idle
  for a saved icon less than an hour old. It reports `acted(updated)` or
  `acted(fallback)` after saving, skips for `budget_exhausted` or
  `missing_subreddit`, and uses the standard failure history on errors.
  The saved icon expires after seven days. Optional viewer reads use the
  bundled icon on a miss or invalid record. The scheduled repair logs
  `subreddit_icon_failed` for invalid records. Viewers log only timeouts and
  failed reads. Neither path includes the saved value.
- **Startup refresh budget.** Both refresh actions report `budget_exhausted`
  through cron failure history. The summary retains the skipped reason,
  repeat count and first recorded time when history is available. Fresh data
  remains idle.
- **Typed outcomes.** A posts-updater action returns `acted(detail)`,
  `skipped(reason)` or `idle` instead of `ran`. Gates print
  `acted(open:<reason>)` or `skipped(gate_closed:<reason>)`. Actions that
  dispatch due jobs pass the runner's result map to `dueJobsOutcome`
  (`src/server/jobs/dueJobsOutcome.ts`): each result is listed, a saved
  deferral is `deferred` (not a failure), a job given a new due time while it
  ran is `rescheduled` (not a failure), all-busy is `skipped(lock_busy)`,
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
  still shows what failed or took the time. Sub-steps inside
  `community_activity` and `maintenance_migrations` follow the same rule
  (`step=<sub-step> slow <ms>ms`). `community_activity` reports
  `acted(subscribers=N)`. A maintenance step whose batch had a non-zero count
  prints `scheduler_maintenance_step_result` with those counts as fields, and
  the summary lists its name. A step that reports failed items (`failed`,
  `creationFailed`) logs that line at `warn` and reports
  `fail("<workflow>:items_failed")`, so the run counts it and keeps a repeat
  count. A quiet run therefore prints one line.

## Tests

Each logging change adds a test that the diagnostic fires on the failure
branch. See `src/server/utils/cronRun.test.ts` and the
"keeps running later actions when one throws" case in
`src/server/triggers/scheduler.test.ts`.
