# S7 review: parallel operations (`Promise.all` / `Promise.allSettled`)

Sweep #239 (S7), sub-task "`Promise.all` / `Promise.allSettled`: is each
partial failure logged? (7.07)".

57 sites in production code. Most are parallel **reads**, where a rejection
fails the whole operation and the caller's error handling applies. That's
correct and is not listed further.

**Parallel writes** are where partial failure matters: `Promise.all` rejects
on the first failure while the other writes keep going.

| Location                                                                                                | Writes                   | Verdict                                                                                      |
| ------------------------------------------------------------------------------------------------------- | ------------------------ | -------------------------------------------------------------------------------------------- |
| `subGoalData.ts` AutoGoal schedule, exhaust, reconciliation-exhaust, cancel, cancel-all (lines 562–745) | due queue + state hashes | **`R-S7-04`**: non-atomic; a partial failure can leave a source neither queued nor exhausted |
| `subGoalData.ts:633` (rearm: clear exhausted + attempts)                                                | two hDel                 | Low risk: both clear; a partial failure leaves a stale marker that the next repair clears    |
| `statisticsAnalytics.ts:144` (`increment`)                                                              | parallel `hIncrBy`       | **`R-S7-05`**: counters can drift apart                                                      |
| `statisticsAnalytics.ts:156` (`markSessions`)                                                           | parallel session marks   | Same pattern, statistics only (covered by `R-S7-05`)                                         |

`Promise.allSettled` is used once (`routes/public/init.ts:104`), and the blacklist, goal-data and subreddit results each check `status === "rejected"`.
