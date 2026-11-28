# S5 review: data storage and retrieval

Sweep #241 (S5, section 5). Reviewed on the `claude/240-s8-cron` tip.

## Key families: expiry or cleanup (5.04, 5.07)

About 129 key names across 46 files. Most keys without a TTL are bounded:

- **Per-installation singletons**: onboarding state, app-account health and recovery state, repair state, display name, migration progress.
- **Locks**: they expire through `acquireRedisLock` (see `audit/lock-map.md`).
- **Per-post fields with a cleanup path**: retirement (`retireSubscriberGoalPost`) clears a goal's fields, queue entries and highlights, and keeps a 30-day retired marker.

Keys with a TTL: statistics hours, CTA activity days, subscription attempts, creation operations (24 h), crosspost processed revisions (30 days), milestone campaigns, the refresh-permission diagnostic, highlight failure incidents.

**Unbounded:** the per-subscriber keys (`subscriber_stats*`,
`subscriber_status_by_user_id`, the username-to-user-id index and
`recent_subscriber_posts_by_username`) grow per unique joiner, with removal
only through erasure: **`R-S5-01`**.

## Read defaults and validation (5.01, 5.09)

Covered in the S9 data review: `R-S9-15` (`completedTime` → `NaN`) and
`R-S9-16` (wrong-shape records treated as absent). The five baseline fallbacks
in the #257 guard:

| Site                                                                                    | Verdict                                                                                                                        |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `core/automaticGoalRetry.ts:75` generation `Number(...) \|\| 0`                         | Acceptable; a corrupt value restarts generations at 1 and could collide with an old generation. Low risk; add a reason comment |
| `data/statisticsAnalytics.ts:471` coverage                                              | OK: validated (`isFinite`, `> 0`) before use                                                                                   |
| `data/subGoalData.ts:1317`, `data/subscriberTracking.ts:173` erasure generation `?? ""` | OK: empty means no erasure yet                                                                                                 |
| `triggers/scheduler.ts:410` recheck time                                                | OK: missing means no recheck pending                                                                                           |

Step 2: add `diagnostic-allow-silent:` reasons at these five sites so the
baseline can drop to zero.

## Isolation (5.10)

Every installation has its own Redis, so data from different subreddits can't
mix. Within an installation, per-post fields are suffixed by post id and
per-user records by user id. No cross-entity key collisions were found.

## Migrations (5.06)

`postKindMigration.ts` and `legacyAfterSubscribeActionMigration.ts` run in
lock-protected batches with saved progress, have their own test files, and
their removal is planned in #139. The always-failing record retry is
`R-S7-06` (#206).

## Counters (5.08)

`R-S7-05` (statistics increments in parallel), `R-S9-15` (corrupt AutoGoal
failure counter). Subscriber totals come from Reddit's `numberOfSubscribers`
(see `R-W5-01`), not from a stored counter.

## Caches (5.05)

| Cache                                                      | Verdict                                                                                        |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Central subreddit blacklist (Devvit cache helper with TTL) | **`R-S5-02`**: fails open when the list can't be loaded                                        |
| Saved subreddit display name                               | OK: seeded on install/upgrade, and overwritten each time a goal is created with a display name |
| Live goal highlights (`liveSubscriberGoalHighlights.ts`)   | OK: reconciled against Reddit by highlight repair                                              |

## Test gaps

**`R-S5-03`**: `recentSubscriberErasure`, `recentSubscriberOrder` and
`appAccountHealthRetry` aren't imported by any test.
