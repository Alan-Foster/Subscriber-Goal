# Parity review: 2.8.2 compared with the 2.9.1 candidate

Issue [#506](https://github.com/Alan-Foster/Subscriber-Goal/issues/506). Run on 2026-12-22.

## Result

- **27 of 27 tasks ran on both versions**, as 55 scenarios and 521 HTTP requests per version. One part of task 26 couldn't be compared: milestone delivery is switched off in both versions.
- **No user-facing regression was found.** Data written by 2.8.2 is read correctly by 2.9.1.
- **One unexpected difference was found and fixed in this PR.** 2.9.1 logged a cron failure when nothing had failed ([below](#unexpected-difference)).
- Only one HTTP status changed, and it is an improvement: a goal whose community icon can't be read now loads instead of returning 503.

## What was compared

| Side            | Commit                                             | Devvit SDK |
| --------------- | -------------------------------------------------- | ---------- |
| 2.8.2           | `2c7e89a` ("Added new version 2.8.2 to changelog") | 0.15.4     |
| 2.9.1 candidate | `42349cf` (`main`) plus the logging fix in this PR | 0.15.8     |

**Baseline.** `src/` and `devvit.json` are identical from `2c7e89a` through `0195523`. Only `package.json` changed in between (SDK 0.15.4 to 0.15.6, the version the README lists for 2.8.2). There is no release tag, so the repository can't prove which commit was uploaded. Two commits from the same evening may have been in the build: `16af7f8` (lock expiries) and `3ad8827` (form wording). If they were, a few differences below were already live.

**Method.** Each version's real server was bundled with the Devvit packages replaced by one shared fake built on `src/server/testing/faultHarness.ts`. The 2.8.2 server created the starting state. Both versions then received the same requests, triggers and cron ticks from that state, with the same clock and random numbers. Every response, Redis value, Reddit call, realtime message, notification, telemetry call and log line was recorded and compared. Timestamps and generated IDs were normalised. Lifecycle scenarios include the upgrade event and eight cron ticks before the action.

A second pass counted the real work in each scenario, because two runs that do nothing also match. That pass exposed several empty scenarios, which were corrected and rerun.

**Limits.** The fakes aren't Reddit. This doesn't cover the client UI, SDK behavior, production Redis limits or timing. Hosted playtests remain the check for those.

## Results by task

"Expected" letters refer to the next section. Everything not listed as a difference matched.

| #   | Task                               | Scenarios                                                                              | Classification                                                                                    |
| --- | ---------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 1   | Classic load                       | Logged out, member, moderator, completed, short, NSFW, icon read fails                 | Expected A, B, C                                                                                  |
| 2   | Tiny and Action Button load        | Logged out, member                                                                     | Expected D                                                                                        |
| 3   | Refresh                            | Poll, completion, permission denied (503 in both)                                      | Expected A, B                                                                                     |
| 4   | Join                               | First, repeat, lost response, lost response then retry, Tiny, logged out (401 in both) | Expected A, B, D, E, F                                                                            |
| 5   | Post-join and Action Button clicks | Joined, not joined, logged out, repeated, unsupported preset (400 in both)             | Responses matched. Expected A, B, D from the page loads. Access without joining (#222) preserved  |
| 6   | Notification settings              | On, off, invalid, logged out                                                           | Matched                                                                                           |
| 7   | Statistics                         | Allowed and refused viewers, events                                                    | Expected F, G                                                                                     |
| 8   | Username sharing                   | On, off, order, realtime                                                               | Expected A, B, E, F                                                                               |
| 9   | Display name                       | Cold, cached, changed while creating a new goal                                        | Expected A, B, P. The new name reaches older Classic posts                                        |
| 10  | Pending subscriber repair          | Failed write repaired by cron                                                          | Expected A, B, E, H                                                                               |
| 11  | Daily baseline                     | First and later ticks                                                                  | Baseline matched. Expected A, B, H                                                                |
| 12  | Journey analytics                  | View, join, click                                                                      | Events matched. Expected A, B, E, F                                                               |
| 13  | Create menu                        | Setup, details, validation, non-moderator                                              | Expected I, J                                                                                     |
| 14  | Create each post type              | Crosspost on and off, short, Tiny, Action Button                                       | Expected I, J, K                                                                                  |
| 15  | Lost creation response             | Lost, retried                                                                          | Expected K, L. One post in both                                                                   |
| 16  | Moderator deletes a goal           | Confirmed, then two days of cron                                                       | Expected H, M                                                                                     |
| 17  | Erasure of 2.8.2 records           | Self, moderator, refused, before and after the first cron runs                         | Expected E, N                                                                                     |
| 18  | Moderator actions                  | Unhighlight, remove and approve, lock, archive                                         | Expected A, B, H. Re-highlight policy preserved                                                   |
| 19  | Highlights                         | Priority, slots full of moderator pins, scheduled-post displacement                    | Expected H. Moderator pins preserved                                                              |
| 20  | App account and goal health        | Healthy for two days, removed then restored                                            | Expected H, O                                                                                     |
| 21  | Fresh install                      | Large and small community                                                              | Expected H, J, K                                                                                  |
| 22  | Upgrade                            | 2.8.2 install, older posts without kind or height                                      | Expected A, B, H. No duplicate goal                                                               |
| 23  | Posts updater on 2.8.2 state       | Idle ticks                                                                             | Expected H                                                                                        |
| 24  | Text update and queue cleanup      | Count change, completion                                                               | Expected H. Text matched                                                                          |
| 25  | AutoGoal after 24 hours            | One successor, old highlight removed                                                   | Expected H, J, K, P. **One unexpected difference, fixed**                                         |
| 26  | Milestone notifications            | Completion, opt-out, direct job call                                                   | Matched, but sends nothing: `MILESTONE_NOTIFICATION_DELIVERY_ENABLED` is `false` in both versions |
| 27  | Hub crossposts                     | Dispatch, ingestion, mirrored removal and approval                                     | Reddit calls matched. Expected H, Q                                                               |

## Expected changes

Changes marked #427 landed in that combined audit PR.

| Key | Change in 2.9.1                                                                                                                                                    | Source                                           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ |
| A   | `state.authenticated` and `subscriberCountReadAtMs` added to responses and realtime messages. No field was removed                                                 | #464 for `authenticated`, #447 for the read time |
| B   | The icon shows the placeholder until the cron caches the real one                                                                                                  | #536, #556                                       |
| C   | A goal loads when the icon can't be read (2.8.2 returned 503)                                                                                                      | #464, #556                                       |
| D   | Loading a Tiny or Action Button post reads growth without writing the daily count. The posts updater writes it every minute                                        | #537, #550                                       |
| E   | The old `subscriber_stats` log and its member index are no longer written. An index of recent-subscriber posts by user replaces the scan                           | #357, #427                                       |
| F   | Post-join button tracking keys and report fields                                                                                                                   | #221, #538                                       |
| G   | A rejected click event says "This CTA does not use click activity" instead of "The request was invalid". Still 400                                                 | #427                                             |
| H   | Cron run marks, failure counters, caches and backfill cursors, plus new diagnostic lines (`onboarding_ended`, `scheduler_job_remaining`)                           | #234, #427, #543                                 |
| I   | Shorter form wording. The Custom Developer Field is hidden                                                                                                         | #233                                             |
| J   | New posts carry a goal snapshot in Post Data                                                                                                                       | #535, #553                                       |
| K   | Finished creation records expire (2.8.2 kept them forever)                                                                                                         | #515, #520                                       |
| L   | A post whose creation response was lost is found, approved and highlighted in the background, and the form reopens. 2.8.2 waited for the moderator to submit again | #208, #510, #526                                 |
| M   | A deleted goal is retired at once with the reason `app_menu_deletion`. The retirement is tracked to completion                                                     | #354, #427                                       |
| N   | Erasing data before the old log is cleared says that some data may remain and to try again. 2.8.2 reported success                                                 | #357, #427                                       |
| O   | The recovery record notes whether the removal notice was delivered                                                                                                 | #204, #531                                       |
| P   | Creating a goal refreshes older posts only if the display name changed. 2.8.2 refreshed them every time                                                            | #410                                             |
| Q   | The hub remembers how far it has read, the latest action for each post and any mirror still to do                                                                  | #451, #455, #516, #521                           |

**N in practice.** The message appears only if someone erases data in the first minutes after the update. With the test data, erasure reported full success once the cron had run for 10 minutes. Very large communities take longer, because the cron clears at most 10,000 log entries each run.

## Unexpected difference

**2.9.1 logged a cron failure when AutoGoal was working normally.** While a completed goal is on display, the highlight repair schedules its own next check. The job runner saw that the saved record had changed and returned `retry`. 2.8.2 did the same without logging it. 2.9.1 passes that result to `dueJobsOutcome`, so it printed `cron_action_failed` with `app_repair:retry` and raised the failure counter on each check. Nothing was lost: the next goal was created on time.

This would have added false failures to the production logs for every community with a completed goal.

**Fix:** the runner now returns `rescheduled` when its own run still owns the record and a new due time was saved. The cron summary lists it without counting a failure. If another run took over the record, the result is still `retry`. The app account gates and `processDueAppRepair` treat `rescheduled` as they treated `retry`, so no behavior changed.

## Permanent tests

`src/server/upgradeFrom282.test.ts` loads Redis state written by the real 2.8.2 server (`src/server/testing/fixtures/redis-2.8.2.json`) and drives the current server through its routes:

- An active goal loads with its saved values, and an existing subscriber isn't counted twice.
- The upgrade runs twice without losing a saved goal field, posting again or logging a cron failure.
- One subscriber is erased from every 2.8.2 record, including the old log. The other subscriber's data stays.
- A goal completed on 2.8.2 gets one successor, not before 24 hours, without a false cron failure.

Changing the stored name of the subscriber rows, the old log, the goal hash or the completion time makes these tests fail. Changing the AutoGoal queue's name doesn't, because the app rebuilds a missing queue entry from the saved completion time.
