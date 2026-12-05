# S7 review: watch/multi transactions

Sweep #239 (S7), sub-task "`watch`/`multi` transactions (12 files): is a
failed `exec` (null) detected, retried with a cap, and logged?"

| File                                            | Retry cap      | Exhausted state                              | Conflict detection                              |
| ----------------------------------------------- | -------------- | -------------------------------------------- | ----------------------------------------------- |
| `jobs/queue.ts` (`updateJobRecord`)             | 5              | throws "changed during every update attempt" | `exec().length > 0`                             |
| `data/scheduledPostDisplacementQueue.ts`        | 5              | throws                                       | `exec().length > 0`                             |
| `data/statisticsAnalytics.ts`                   | 3              | throws                                       | `exec().length > 0`                             |
| `data/subGoalData.ts` (recent-subscriber index) | 3              | throws `…_conflict`                          | `result.length > 0`                             |
| `data/subscriberTracking.ts`                    | 3              | throws `…_conflict`                          | `result.length > 0`                             |
| `data/recentSubscriberErasure.ts`               | 3              | throws `…_conflict`                          | `exec().length > 0`                             |
| `core/milestoneNotifications.ts`                | 5              | throws                                       | `exec().length > 0`                             |
| `data/crosspostMappings.ts`                     | none (one try) | throws `CrosspostMappingConflict`            | `result.length === 0`                           |
| `data/postKindMigration.ts`                     | none (one try) | throws                                       | `result.length === 0`                           |
| `core/appAccountRecoveryState.ts`               | none           | returns `false` to the caller                | `exec().length > 0`                             |
| `core/goalHealth.ts`                            | none           | returns `undefined` (claim not taken)        | `exec().length > 0`                             |
| `utils/redisOwnedLock.ts` (release)             | none           | returns `false`                              | `!Array.isArray(result) \|\| result.length > 0` |

**Caps and exhausted states are in place**, and exhaustion throws to logged
callers. But **every site assumes a conflict returns `[]`**, and in
production a conflict throws (#226). So none of these loops ever retries:
**`R-S7-03`** (confirmed). The lock release also treats `null` as success,
which #226 doesn't mention.
