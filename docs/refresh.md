# Refresh for Subscriber Goal

Implementation notes for [#589](https://github.com/Alan-Foster/Subscriber-Goal/issues/589). Refresh runs on upgrade and in the existing minute updater. The first tick after a saved setting change rechecks the original publication time.

Refresh gives an unfinished goal another chance to reach readers. A new post might gain impressions and clicks over its first 72 hours. Treat that as a hypothesis. Neither feed distribution nor time to completion is guaranteed.

## Moderator experience

Add **Refresh** to the installation's App Settings, enabled by default on existing and new installations. Keep it independent of AutoGoal and available at every community size. Show the consequence beside the toggle.

> Automatically delete and repost an unfinished goal when it is more than seven days old and needs more than 25 subscribers. The new post keeps the goal settings and progress. It gets a new link. Votes and comments stay with the old post and cannot transfer.

For example, a year-old pinned goal created by a moderator at 1,974/2,000 qualifies immediately on upgrade. At 1,975/2,000 it stays in place indefinitely while it remains that close. The same rule protects 99,975/100,000. If membership later falls to 1,974 and the goal has never completed, it can qualify again. A recorded completion is permanent for Refresh.

## When to check

- On upgrade, evaluate existing goals immediately without a rollout delay. On re-enable, evaluate the actual publication date immediately. A six-day-old post has about one day left. A nine-day-old post is already due.
- Use Reddit creation time in UTC. Require elapsed time strictly greater than 604,800,000 ms. Calculate the next deadline from the replacement's creation time, even if pin verification finished later. Repeat without a lifetime limit.
- Use the existing minute updater in `src/server/triggers/scheduler.ts` for due work and recovery. Read the committed installation setting. A validation request can precede a failed save and must never authorize deletion. The installed schema exposes validation. A post-save callback remains unconfirmed. Without one, check on the first updater tick observing the change and disclose this timing in the implementation PR.
- Prefer a keyed read of the current candidate and deadline. Reuse bounded goal discovery with its continuation when the index needs repair. A protected goal can be reconsidered on a fresh count update. An overdue deadline alone must not cause a new job every minute.
- Give an unfinished replacement priority over new work. Before any delete attempt, disabling cancels the plan. Once deletion may have happened, reconcile it even if disabled. Finish replacing a confirmed deletion, then stop.

## Selecting and protecting the source

Use `selectManagedGoalHighlight` in `src/server/core/managedGoalHighlightSelection.ts` to identify the goal the app would highlight. Manual creation, AutoGoal and completed Onboarding are equally valid origins. Never filter by an automatic creation marker. Tiny and Action Button posts are outside scope.

**Multiple goals.** Refresh only the unfinished goal selected for the single app-managed highlight. Reposting every older secondary goal would make each one newest in turn. Leave secondary goals alone while another wins. Defer ambiguous selection. Preserve normal reconciliation after a manual unhighlight. Never evict a moderator's post to make room.

Under `withCommunityGoalMutationLease`, reload the source immediately before deletion. Pass the inherited lease to nested creation and reconciliation. The existing 60-second lease spans the 30-second request budget. Release through the existing helper. A busy lease defers work. Reacquire and verify ownership on each recovery run.

1. Confirm the installation setting, subreddit, app author, post kind, age, live status and selection. Skip locked, removed, filtered, spammed or deleted posts. The manual form can submit as a user. Devvit's installed `Post.delete()` acts as the app account. Leave a user-authored post intact unless authority is established. Moderator removal is reversible and cannot substitute for deletion.
2. Require a fresh subscriber count, a valid target and more than 25 remaining. Check the completion record, retirement, successor mapping, queued successor work, in-flight creation and Onboarding. Hand a reached goal to normal completion processing. Never alter its 24-hour deadline or cancel a pending successor.
3. Reuse `appAccountHealth.ts` and the creation permission gate. Verify authority for deletion, submission and highlighting. A confirmed missing permission goes through `notifyHighlightPermissionIncident` in `src/server/utils/highlightFailureNotifications.ts`. Deduplicate notices and allow a new incident after recovery. An uncertain answer defers without a permission accusation.
4. Require a complete durable snapshot, unchanged source revision, confirmed ownership and enough remaining request budget to attempt the handoff. Recheck the setting and safety gates after preparation. Abort on stale data, contention or a failed read. No Redis transaction can guarantee a Reddit operation will succeed.

## Preserving the same goal

The installation-local hash `subscriber_goal_refresh_v1` holds one source ID, snapshot and phase under the community mutation lease. Creation uses `refresh-v1:<source ID>` as its operation ID. Persist the source and snapshot together before deletion. Never hold a Redis transaction open across Reddit calls. Older installations start with no pending operation. Existing keys and stored values remain readable.

| Data                    | Transfer rule                                                                                                                                                                                                                                                         |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reddit post             | Preserve title, flair and supported presentation. Generate a new ID, permalink and publication time. Verify actual fidelity in playtest.                                                                                                                              |
| Goal                    | Carry target, original progress inputs, display name, header, language, height, theme, after-subscribe action, preset, button text, URL and colors. Recompute live progress from the community count. Never choose a new target.                                      |
| Lifecycle               | Preserve AutoGoal choice and suppression, applicable history and existing predecessor references. Record the replacement separately from a completion successor. Keep onboarding flags and deadlines unchanged.                                                       |
| Notifications and joins | Keep existing opt-ins and milestone delivery evidence. The milestone sender uses `listOptedInUsers`. Do not enumerate users to clone subscriptions. Preserve bounded recent-join state with existing erasure and retention rules. Never replay a join or a milestone. |
| Distribution            | Pass `crosspost: false` on first submission and recovery. Prevent registration, post-create handling and queued retries from dispatching a Refresh clone to r/SubGoal. Suppress routine announcements and modmail.                                                    |

### Isolate Refresh from normal creation

Add a server-only Refresh mode bound to the saved source and operation ID. Persist it across retries. In `src/server/core/subscriberGoalCreationSteps.ts`, bypass `updateOlderGoalPosts` in this mode. That function can save the clone as successor to every older classic goal and cancel their AutoGoal work even when `cancelPendingAutoCreateGoals` is false. Also keep that flag false to avoid the separate bulk cancellation. Preserve both behaviors for ordinary creation. Never infer Refresh from the crosspost flag.

Do not cache usernames in a recovery snapshot. Keep the source join fields available to erasure until transfer. Use the watched transaction and index patterns in `src/server/data/recentSubscriberErasure.ts` to transfer current, still-eligible entries and update both username and user-ID indexes together. If erasure or a newer join races the transfer, reread current state. Never restore an erased entry from the original snapshot. Replaying a completed transfer must preserve newer joins.

In `src/server/data/goalRegistration.ts`, new registrations initialize recent joins to empty, AutoGoal to true and suppression to empty. Supply clone values during initialization, before tracking or queueing the replacement. A later patch could race the updater. Fence source retirement, deletion cleanup and Onboarding against the pending operation before the first destructive call.

## Delete first and recover safely

The ordering frees the old highlight slot. It also creates a period without a live post. No atomic Reddit operation covers deletion and submission. Persist each intent **before** the external call and its result **before** advancing.

| Last durable evidence                | Next action after interruption                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Snapshot only                        | Repeat eligibility checks. Discard a stale or disabled plan while the source is still intact.                                                                                                                                                                                                                                                                                            |
| Delete attempted                     | Recovery is lookup-only. Require a recorded Refresh attempt and Reddit’s explicit deleted marker, or a durable delete acknowledgement and a fresh lookup classified as missing by `src/server/core/sourcePostDeletion.ts`. A timeout, bare missing result, removal or live source never authorizes submission or a second delete. Log and defer unresolved attempts under the retry cap. |
| Delete confirmed                     | Immediately enter the Refresh mode of `createSubscriberGoal` with the saved clone, stable operation ID and inherited lease. If the request was interrupted, resume from the snapshot without reading deleted content.                                                                                                                                                                    |
| Submission attempted, result unknown | Resume under the creation lock using the original submission marker. Adopt only a unique verified match. Never resubmit on expired, missing or inconclusive evidence.                                                                                                                                                                                                                    |
| New post ID known                    | Resume registration against that ID. Verify the clone and use `ensureExistingSubscriberGoalHighlighted`. If slot release lags or the pin fails, retry only the outstanding step. Never delete a second post.                                                                                                                                                                             |
| Replacement verified                 | Resume only source retirement and recovery-record cleanup. Keep the new canonical pointer. A later moderator action on the replacement must not trigger another approval or pin.                                                                                                                                                                                                         |

### Recovery evidence

Save the Refresh marker and the creation operation’s submitting state together in a watched transaction before contacting Reddit. Recheck the marker against the post data before adopting a recovered ID or transferring joins. When the creation reserve cannot fit, defer without consuming a retry. Only manual-v2 creation records use the 24-hour expiry in `creationOperationRetentionSeconds`. Automatic records use a separate terminal policy. Define explicit cleanup for Refresh records. The Refresh record must outlive unresolved work. A stable operation ID alone cannot prevent resubmission after expiry.

`recoverSubscriberGoalCreation` in `src/server/core/createSubscriberGoalRecovery.ts` returns `unknown` for `submitting`, `submission_unknown` and `post_submitted`. It does not search for a marker. For the first two states, reuse the bounded `reconcileAmbiguousSubmissionUnderLock` path in `src/server/core/createSubscriberGoal.ts`. For a recorded post ID, verify the exact post and resume only unfinished steps. If the ordinary record expired, use the saved evidence in a reconciliation-only path. Never fall through to fresh creation. A retired or superseded replacement requires reconciliation with current moderator intent.

If completion is observed during the gap, carry its first confirmed timestamp to the recovered goal and reconcile completion once. Never start a parallel successor or reset the window. If a moderator creates a conflicting goal during recovery, preserve both pieces of evidence and require reconciliation before another submission.

Keep the existing updater deadline and yield before expensive work. Recovery uses `getJobRetry` with a one-minute initial delay, one-hour maximum and twelve attempts. Bound retries independently from the unlimited weekly cycle. On exhaustion, stop automatic writes, retain the single unresolved record for explicit repair and report the source, phase and known replacement ID. Clear it after verified resolution or installation cleanup. Use `startCronRun` and `logDiagnostic` for actions, skips with reasons, failures with repeat count and first occurrence, and one run summary. Exclude subscriber identities and snapshot contents.

## Verification plan

See the [audit path and test matrix](../audit/reviews/refresh-589.md) for integration coverage and playtest checks.

Use `src/server/testing/faultHarness.ts` and a controlled clock. For each row, show the test fails when its guard or recovery write is removed.

| Exercise                | Must happen                                                                                                                       | Must never happen                                                                        |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Upgrade and re-enable   | Old manual pin refreshes at seven days plus 1 ms, even below 1,000 members with AutoGoal off                                      | No delete at seven days exactly, before it, or while disabled                            |
| Counts and completion   | 26 remaining qualifies, including after a drop from 25                                                                            | No refresh at 25, at target or after recorded completion and a drop                      |
| Permission incident     | Missing rights preserve the source and notify once, recovery permits a later incident                                             | Unknown rights, wrong author or a stale count never allow deletion                       |
| Lifecycle contention    | Existing completion and Onboarding resume on their own deadlines                                                                  | No duplicate successor, changed suppression, secondary repost or displaced moderator pin |
| Clone fidelity          | Compare all stored options, progress and join state before and after two weekly cycles                                            | No reset to registration defaults, duplicate notification or hub queue entry             |
| Interrupt every handoff | Run twice, race two workers, fail before and after each external write, restart and disable mid-run                               | No lost snapshot, blind resubmission, silent exhaustion or second replacement            |
| Other goals             | With another classic goal present, compare successor mappings and AutoGoal deadlines before and after fresh and recovered Refresh | No individual or bulk cancellation, while ordinary creation still updates older goals    |
| Lost delete response    | Simulate the S13 timeout from `audit/error-shapes.md` with live, missing and explicitly deleted lookup results                    | No repeat delete and no clone on an unacknowledged missing result                        |
| Expired creation record | Interrupt after submission, expire the normal record and verify one marker match resumes registration                             | Zero or ambiguous matches never cause a fresh submission                                 |
| Erasure during recovery | Erase a recent join after preparation, then resume twice and check both reverse indexes                                           | No resurrected name or overwritten newer join                                            |
| Delayed events          | Recover a lost submission response and delayed pin against the same ID                                                            | No pin retry creates a post and no stale delete event retires the clone                  |

Extend the creation, highlight reconciliation, completed-goal reconciliation and onboarding suites. Run `npm run verify`. Before enabling the feature, use disposable playtest posts to establish author permissions, setting-save timing, slot release latency, deletion evidence, flair fidelity and post-create event ordering. Block deletion wherever positive verification is unavailable.

## Platform references

[Settings and Secrets](https://developers.reddit.com/docs/capabilities/server/settings-and-secrets), [Scheduler](https://developers.reddit.com/docs/capabilities/server/scheduler), [Reddit API](https://developers.reddit.com/docs/capabilities/server/reddit-api), [Redis 0.15](https://developers.reddit.com/docs/versioned_docs/version-0.15/capabilities/server/redis) and [request limits](https://developers.reddit.com/docs/guides/faq). Check against the pinned Devvit 0.15.9 definitions before implementation.
