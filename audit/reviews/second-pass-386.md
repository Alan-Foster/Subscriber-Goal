# Second-pass review: #345, #358, #378, #380, #383 (#386)

Read-only review on 2026-12-10 of five PRs merged from issues that predate the project issue template. Code read at `main` `4b00440`. No `src/` changes. Claude wrote #378 and #380 and reviewed #383 before merge, so those three are a self-review. A finding there carries less weight than one from an independent reviewer.

**Result: no major problem inside any single PR, but not every acceptance criterion is met.** #358 (erasure completeness) and #378 (repeat count) each have one unmet criterion. Both come from the cross-PR problem F1 (#387). An independent review then found F3 in #380 (#389); see "Independent review" below. The other functional criteria were verified against `main`. Two checks stay incomplete: a positively confirmed successful `hMGet` call, and an independent check of the versioned docs (the independent reviewer's `devvit_search` failed).

## MCP resources used

| Tool            | Query or call                                              | What it answered                                                                                                                                                                                                                                                            |
| --------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `devvit_search` | `redis.hMGet`                                              | [Redis (0.15)](https://developers.reddit.com/docs/versioned_docs/version-0.15/capabilities/server/redis) hash table: `hMGet` "May be disabled for your app (allowlisted feature)"; `hGet` and `hDel` have no limits. The `TxClientLike` page lists `hMGet` on transactions. |
| `devvit_search` | `redis.hDel`                                               | Same table and `TxClientLike.hDel`: returns the number of fields removed. No limit.                                                                                                                                                                                         |
| `devvit_search` | `cache helper ttl key loader`                              | [Cache Helper (0.15)](https://developers.reddit.com/docs/versioned_docs/version-0.15/capabilities/server/cache-helper) exists in 0.15. It takes `key` and `ttl` in seconds and picks one caller to run the loader. Not for personalized data.                               |
| `devvit_search` | `redis transactions watch multi exec`                      | 0.15 transactions section: `incrBy` and `expire` are queued inside `multi`/`exec`; `exec` timeout 5 s; 20 concurrent transactions by default.                                                                                                                               |
| `devvit_search` | `scheduler job endpoint returns error status retry runJob` | Only the `RunJob` and `ScheduledJob` types. **The docs don't say whether a non-2xx response from a scheduled job is retried.**                                                                                                                                              |
| `devvit_logs`   | `subreddit: SubGoal`, `app: subscriber-goal`, `since: 2d`  | **Failed:** `spawn npx ENOENT` (the MCP tool can't start `npx` on Windows). Without `app` it errors outside a workspace. The same read was run as `npx devvit logs SubGoal subscriber-goal --since 3d` (90 s, 5,000 lines).                                                 |

Installed types checked: `node_modules/@devvit/redis/RedisClient.d.ts`:

- `watch(...keys)`, `exec(): Promise<any[]>`, and transaction `incrBy`/`expire`;
- `exists(...keys): Promise<number>` and `del(...keys): Promise<void>`.

`node_modules/@devvit/cache/PromiseCache.d.ts` and `.js`: `ttl` is "Time to live in seconds" and the code multiplies it by 1000. Its own JSDoc example (`ttl: 24 * 60 * 60 * 1000 // expire after one day`) is wrong; it would mean 1,000 days.

### `hMGet` availability (issue #386, item 5)

**Answer: probably available, not confirmed.** Evidence (indirect):

- Production code has called `hMGet` since 2025 (`cd162c2`). `managedGoalHighlightSelection.ts:42` (added `f1c553d`, 2026-11-21) calls it. The deployed revision was not established, and no log line shows that call running.
- Three days of r/SubGoal logs (5,000 lines) contain no allowlist, "disabled" or unsupported-command error.

This shows no failure, but not a success: no log line was positively traced to a successful `hMGet` call in the deployed build. The closest candidate, `readGoalPostData` (`core/goalPostData.ts:31`, added 2026-12-07), may not be deployed. AGENTS.md "Lookups, not scans" keeps the allowlist caveat until a successful production path or a Devvit answer confirms availability.

Not verified: whether the allowlist could be withdrawn. If an `hMGet` call ever fails with an allowlist error, replace it with `hGet` calls.

## Findings

### F1 (cross-PR, #358 + #378): un-indexed `subscriber_stats` entries can't be erased and are never removed

- **#358**, `untrackSubscriberById` (`data/subscriberStats.ts:164`): finds a user's join-log members only through `subscriber_stats_by_user_id` and the legacy-members index. Its comment assumes "the user_id_hash_v1 migration indexed every earlier record before it was retired (f82c0e0)".
- **#378**, `removeRetiredSubscriberStatsLog`: keeps the log unless this install's `subscriber_stats_migration_state` reads `version=user_id_hash_v1, status=complete`. It exists because that assumption is only proven per install.
- **On an install whose migration never completed** (state missing or not `complete`, e.g. an install that skipped every version between the migration's introduction and `f82c0e0`):
  - a user whose only record is a `subscriber_stats` member can't be found by erasure. The route still reports success (`moderator.data.eraseSuccess` / `selfSuccess`), and the username and user ID stay in the sorted set;
  - #378 defers the deletion on every app-repair run. The migration code is gone, so the state can never become `complete`: the log is kept forever.
  - The deferral warning (`subscriber_stats_removal_deferred`) repeats on every repair run (every 6 hours with the recurring highlight check) without a repeat count, against the cron rule.
- **Unverified:** how many installs have an incomplete state. #378 is not deployed yet. After deploy, `subscriber_stats_removal_deferred` lines will show it.
- **Who it affects:** users of those installs who ask to be erased (Devvit rule: respect user deletions). The app reads nothing from un-indexed entries (`subscriberStats.test.ts`: "does not scan legacy subscriber_stats when the hash is missing"), so deleting them loses nothing the app uses.
- **Decision needed:**
  - (a) a bounded, cursor-saving maintenance job that indexes or erases the remaining entries, then marks the state complete; or
  - (b) treat a missing or incomplete state as safe to delete, because no reader remains.

Filed as #387.

### F2 (latent, from #343, not #345): a failed milestone page deferral ends the campaign (tracked as #361 item 11)

`deferMilestoneNotificationPage` (`core/milestoneNotificationDefer.ts:31`) returns `failed` when its counter transaction or `runJob` throws. The route answers 503. The page already left `milestone_notification_continuations_v2` when it was scheduled (`milestoneNotificationState.ts:295`), so nothing re-queues it unless the platform redelivers a 503'd job, which the docs don't describe.

- That ends the campaign on a failed write (confirmation rule). It is logged (`milestone_notification_page_defer_failed`, error).
- **Latent:** `MILESTONE_NOTIFICATION_DELIVERY_ENABLED = false` (`milestoneNotificationCampaign.ts:6`). Fix before enabling delivery: put the page back into the recovery index on `failed`. Already tracked as #361 item 11. Its existing retry test calls the helper again itself, so it doesn't prove the production route recovers.

### Minor (no issue filed)

- **#358:** each erasure route starts its 5 s deadline before `resolveCurrentSubredditLanguage`, the moderator authority check and identity resolution (Reddit calls). Those use part of the erasure budget. A timeout is safe (indexes kept; the next submission finishes), so this only affects how often a second submission is needed.
- **#383:** when `errorDetails` throws inside `logDiagnostic`, nothing at all is printed. A fallback line with the event name would keep the signal.
- **#383:** a due-score read that fails on every run logs `job_runner_job_failed` each time without a repeat count. The existing `index` phase does the same.
- **#345:** `recordUnknownGoalIdentitySkip` is a get-then-set. Two overlapping repair runs could count one skip. The app-repair job lock makes that unlikely, and the effect is only a low count.

## Independent review (ChatGPT, after merge)

The maintainer ran an independent review of #386 on `main` at `c7f4694`. Checked against the code:

- **F1, High:** agreed. It added a requirement to #387: until cleanup finishes, or after it fails, erasure must not report success on an affected install, with tests for both cases.
- **F3, Medium, new:** a pre-#380 `dispatch_pending` intent bypasses the #380 check. Before #380, a bare 404 moved an intent to `dispatch_pending` (`94e2779`, `sourcePostDeletion.ts` ~L276–312). Today's worker dispatches that state without checking again (`core/sourcePostDeletion.ts:348`). Every current writer of `dispatch_pending` has positive evidence, so only records from before the upgrade are affected. Confirmed; filed as #389. This review missed it.
- **F2:** agreed; it is #361 item 11.
- **#383 logging gaps:** agreed (the minor notes below).
- **Corrections to this file:** the summary claimed every criterion met (fixed above), and the `hMGet` evidence was overstated (fixed above and in AGENTS.md).
- **Its MCP record:** `devvit_search` failed for all 14 of its queries with a SQLite index error on its side. `devvit_logs` failed with `spawn npx ENOENT`; its CLI fallback (20 s, about 5,000 lines) showed no `subscriber_stats_removal_deferred` lines. That shows only that no matching warning appeared in the sample. Whether #378 is deployed, and whether any install has an incomplete migration, was not verified.

## Per-PR sections 6, 8 and 9

### #345 (follow-ups from the 01A–03B review, #344)

**Docs check:**

- No `devvit_search` queries were recorded.
- Redone above: the cache helper exists in 0.15 with `ttl` in seconds, and the blacklist passes 300. Transaction `incrBy`/`expire` match the 0.15 docs and installed types.
- Caching the fallback list is allowed: it is not personalized data.

**6. Edge cases:**

- Wiki read fails with no last-known list: allowed (owner decision), logged `blacklist_unavailable_allowed`. The fallback is cached for the 5-minute TTL.
- A malformed cleanup-history entry: that job is kept, the others proceed.
- Unknown subreddit type at install: prior onboarding state kept.
- A lost WATCH race in milestone recovery: logged, the other run owns the outcome.
- `expire` failing alone: impossible now, written in the same transaction.

**8. Acceptance criteria** (all met):

- [x] Item 1: lifecycle keeps prior state on unknown subreddit type (`appChanged.ts:216`, `uncertainReason`).
- [x] Item 2: unknown identity no longer throws. The 6-hour recurring check runs, with a repeat count and first-seen time (`unknownGoalIdentityStreak.ts`).
- [x] Item 3: last-known blacklist, otherwise allowed, on every path. Automated creation no longer defers (`subscriberGoalCreationSteps.ts:92`). `subredditBlacklist.test.ts` covers this (8 tests).
- [x] Item 4: milestone deferral covers runs twice, two concurrent runs, a failure partway and a retry (`milestoneNotificationDefer.test.ts`, 4 tests).
- [x] Item 5: count and expiry in one transaction (`countDeferral`).
- [x] Item 6: the warning logs `onboarding_warning_suppressed` under `onboarding_reminder`.
- [x] Item 7: `logRecoveryRaceLost` on both recovery writes.
- [x] Item 8: unreadable history keeps the job and logs `scheduler_job_cleanup_kept` (`schedulerJobCleanup.ts:233`).

**9. Criticality: 4/10.** Diagnostics and fallbacks around flows that already deferred safely. Cost about 400 lines, 21 files.

### #358 (erasure with keyed lookups, #357)

**Docs check:**

- No `devvit_search` queries were recorded.
- Redone above: `hGet`, `hDel` and `zRem` have no limits; the 5 s budget sits inside the 30 s request limit.
- The erasure itself uses no `hMGet`. The AGENTS.md rule it added names `hMGet`, which is now resolved.

**6. Edge cases:**

- Timeout partway: lookup indexes kept, the next submission finishes (tested).
- A username missing from the index: found through the recent-subscriber index, otherwise `partial` (tested).
- An old-format subscriber with only a legacy member entry: erased (tested).
- **An entry in `subscriber_stats` with no per-user index: not found (F1).**
- Fence and username-loss ordering, separate `hDel`s, order-sweep budget: tracked in #382.

**8. Acceptance criteria:**

- [x] No whole-collection read on erasure paths ("erases one user among 50,000 subscribers without reading the whole lists").
- [x] Bounded by 5 s with a resumable stop (tested).
- [x] Timeouts logged apart from failures (`erase_user_data_timed_out`).
- [ ] Every stored record of the user is erased: **not met on installs with an incomplete migration (F1).**

**9. Criticality: 7/10.** User erasure is a platform rule, and the pre-fix version could time out on large communities. Cost about 330 lines.

### #378 (retire the `subscriber_stats` join log, #361 item 1)

**Docs check:**

- Recorded queries: `redis.del`, `redis.exists`, `onAppUpgrade`, `redis.hMGet`, all against 0.15 pages.
- `exists` and `del` signatures match the installed types.

**6. Edge cases:**

- Runs twice: skipped with a reason (tested).
- Two overlapping runs: deleted once (tested).
- `del` fails: surfaced, finishes on retry (tested).
- State missing, wrong version, or not `complete`: kept and logged (tested).
- **State that can never complete: kept forever, and the warning repeats with no count (F1).**

**8. Acceptance criteria:**

- [x] No new writes to the join log.
- [x] Deleted only on a confirmed, complete migration (tested).
- [x] Every outcome logged.
- [ ] Repeating deferral carries a repeat count: **not met (F1).**

**9. Criticality: 5/10.** Storage and privacy cleanup. Its gate is correct, but it has no exit for installs that can never complete. Cost about 120 lines.

### #380 (acknowledged source delete, #379)

**Docs check:**

- Recorded queries against 0.15 pages. The open question (does `getPostById` throw or return for a deleted post?) is documented, and the code doesn't depend on it.
- Re-read the `Post.removedByCategory` docs through the earlier query: `"deleted"` is listed separately from the removal categories.

**6. Edge cases:**

- A lost delete response: the acknowledgement is kept apart from the attempt, so recovery only verifies (tested).
- Removed or filtered post reading as missing without an acknowledgement: defers (tested).
- Malformed acknowledgement: treated as absent, logged `invalid`.
- A Redis write failing during the check: not read as a missing post (tested).
- Retry cap: `terminal_failed` with the exhausted warning (tested).
- Hub (promo) subreddit: no mirror action dispatched (unchanged).

**8. Acceptance criteria:**

- [x] A 404 alone never confirms deletion, for new intents.
- [ ] A pre-#380 `dispatch_pending` intent (written on a bare 404) is re-verified before dispatch: **not met (F3, #389).**
- [x] `removedByCategory === "deleted"` or a valid acknowledgement confirms.
- [x] Every other outcome reschedules with a reason (`confirmSourceDeleted`, `core/sourcePostDeletion.ts:280`).
- [x] Concurrent runs dispatch once (tested).

**9. Criticality: 6/10.** Prevents permanent cleanup of a post that is only removed or filtered. Cost about 250 lines.

### #383 (due-job score reads and diagnostics guard, #381)

**Docs check:**

- One recorded query (`redis.zScore`). Its other links are current pages.
- Nothing version-specific: `zScore` and the 30 s limit are the same in 0.15.

**6. Edge cases:**

- One score read fails: that job stays queued, the others run, and it runs next time (tested).
- Budget used up mid-discovery: stops before the next read, leaves the jobs queued (tested).
- A throwing error getter: `logDiagnostic` doesn't throw (tested), but prints nothing (minor).

**8. Acceptance criteria** (all met):

- [x] A failed read is isolated and logged with the job ID.
- [x] The deadline is checked before each read.
- [x] `logDiagnostic` never throws.

**9. Criticality: 4/10.** Isolates a rare Redis failure in the shared job runner. Cost about 100 lines.

## Follow-ups

- F1: #387.
- F2: #361 item 11. Fix before enabling milestone delivery.
- F3: #389.
- The `devvit_logs` MCP tool fails on Windows (`spawn npx ENOENT`). Use `npx devvit logs <subreddit> <app> --since <window>` with a time limit instead.
