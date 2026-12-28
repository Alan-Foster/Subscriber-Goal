# Refresh for Subscriber Goal

Design for [#589](https://github.com/Alan-Foster/Subscriber-Goal/issues/589). This proposal makes no changes to installed communities.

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

**Proposed rule for multiple goals.** Refresh only the unfinished goal selected for the single app-managed highlight. Reposting every older secondary goal would make each one newest in turn. Leave secondary goals alone while another wins. Defer ambiguous selection. Preserve normal reconciliation after a manual unhighlight. Never evict a moderator's post to make room.

Under `withCommunityGoalMutationLease`, reload the source immediately before deletion. Pass the inherited lease to nested creation and reconciliation. The existing 60-second lease spans the 30-second request budget. Release through the existing helper. A busy lease defers work. Reacquire and verify ownership on each recovery run.

1. Confirm the installation setting, subreddit, app author, post kind, age, live status and selection. Skip locked, removed, filtered, spammed or deleted posts. The manual form can submit as a user. Devvit's installed `Post.delete()` acts as the app account. Leave a user-authored post intact unless authority is established. Moderator removal is reversible and cannot substitute for deletion.
2. Require a fresh subscriber count, a valid target and more than 25 remaining. Check the completion record, retirement, successor mapping, queued successor work, in-flight creation and Onboarding. Hand a reached goal to normal completion processing. Never alter its 24-hour deadline or cancel a pending successor.
3. Reuse `appAccountHealth.ts` and the creation permission gate. Verify authority for deletion, submission and highlighting. A confirmed missing permission goes through `notifyHighlightPermissionIncident` in `src/server/utils/highlightFailureNotifications.ts`. Deduplicate notices and allow a new incident after recovery. An uncertain answer defers without a permission accusation.
4. Require a complete durable snapshot, unchanged source revision, confirmed ownership and enough remaining request budget to attempt the handoff. Recheck the setting and safety gates after preparation. Abort on stale data, contention or a failed read. No Redis transaction can guarantee a Reddit operation will succeed.

## Preserving the same goal

Use a versioned, installation-local recovery record keyed by source ID and an active-operation pointer. Bind a deterministic creation operation ID to that source. Update the pointer, phase and revision atomically. Compare expected values on every transition. Never hold a Redis transaction open across Reddit calls. Older installations start with no pending operation. Existing keys and stored values remain readable.

| Data                    | Transfer rule                                                                                                                                                                                                                                                         |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reddit post             | Preserve title, flair and supported presentation. Generate a new ID, permalink and publication time. Verify actual fidelity in playtest.                                                                                                                              |
| Goal                    | Carry target, original progress inputs, display name, header, language, height, theme, after-subscribe action, preset, button text, URL and colors. Recompute live progress from the community count. Never choose a new target.                                      |
| Lifecycle               | Preserve AutoGoal choice and suppression, applicable history and existing predecessor references. Record the replacement separately from a completion successor. Keep onboarding flags and deadlines unchanged.                                                       |
| Notifications and joins | Keep existing opt-ins and milestone delivery evidence. The milestone sender uses `listOptedInUsers`. Do not enumerate users to clone subscriptions. Preserve bounded recent-join state with existing erasure and retention rules. Never replay a join or a milestone. |
| Distribution            | Pass `crosspost: false` on first submission and recovery. Prevent registration, post-create handling and queued retries from dispatching a Refresh clone to r/SubGoal. Suppress routine announcements and modmail.                                                    |

In `src/server/data/goalRegistration.ts`, new registrations initialize recent joins to empty, AutoGoal to true and suppression to empty. Supply clone values during initialization, before tracking or queueing the replacement. A later patch could race the updater. Fence source retirement, deletion cleanup and Onboarding against the pending operation before the first destructive call.

## Delete first and recover safely

The ordering frees the old highlight slot. It also creates a period without a live post. No atomic Reddit operation covers deletion and submission. Persist each intent **before** the external call and its result **before** advancing.

| Last durable evidence                | Next action after interruption                                                                                                                                                                                                                                                        |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Snapshot only                        | Repeat eligibility checks. Discard a stale or disabled plan while the source is still intact.                                                                                                                                                                                         |
| Delete attempted                     | Use acknowledgement and confirmation rules from `src/server/core/sourcePostDeletion.ts`. A timeout, empty lookup, removal or generic error proves nothing. Do not blindly delete again or submit a duplicate. A moderator deletion outside the operation never authorizes recreation. |
| Delete confirmed                     | Immediately call `createSubscriberGoal` with the saved clone, stable operation ID and inherited lease. If the request was interrupted, resume from the snapshot without reading deleted content.                                                                                      |
| Submission attempted, result unknown | Use `recoverSubscriberGoalCreation` and its submission marker. Adopt a verified match. Never resubmit on an inconclusive result or simply because the normal creation record expired.                                                                                                 |
| New post ID known                    | Resume registration against that ID. Verify the clone and use `ensureExistingSubscriberGoalHighlighted`. If slot release lags or the pin fails, retry only the outstanding step. Never delete a second post.                                                                          |
| Replacement verified                 | Move active references once, verify tracking and next due time, then allow source cleanup. Clear the active pointer and expire redundant evidence after the replay window. A late source event must never retire the replacement.                                                     |

If completion is observed during the gap, carry its first confirmed timestamp to the recovered goal and reconcile completion once. Never start a parallel successor or reset the window. If a moderator creates a conflicting goal during recovery, preserve both pieces of evidence and require reconciliation before another submission.

Keep the existing updater deadline and yield before expensive work. Use capped retries with existing backoff helpers. Bound retries independently from the unlimited weekly cycle. On exhaustion, stop automatic writes, retain the single unresolved record for explicit repair and report the source, phase and known replacement ID. Clear it after verified resolution or installation cleanup. Use `startCronRun` and `logDiagnostic` for actions, skips with reasons, failures with repeat count and first occurrence, and one run summary. Exclude subscriber identities and snapshot contents.

## Verification plan

Use `src/server/testing/faultHarness.ts` and a controlled clock. For each row, show the test fails when its guard or recovery write is removed.

| Exercise                | Must happen                                                                                         | Must never happen                                                                        |
| ----------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Upgrade and re-enable   | Old manual pin refreshes at seven days plus 1 ms, even below 1,000 members with AutoGoal off        | No delete at seven days exactly, before it, or while disabled                            |
| Counts and completion   | 26 remaining qualifies, including after a drop from 25                                              | No refresh at 25, at target or after recorded completion and a drop                      |
| Permission incident     | Missing rights preserve the source and notify once, recovery permits a later incident               | Unknown rights, wrong author or a stale count never allow deletion                       |
| Lifecycle contention    | Existing completion and Onboarding resume on their own deadlines                                    | No duplicate successor, changed suppression, secondary repost or displaced moderator pin |
| Clone fidelity          | Compare all stored options, progress and join state before and after two weekly cycles              | No reset to registration defaults, duplicate notification or hub queue entry             |
| Interrupt every handoff | Run twice, race two workers, fail before and after each external write, restart and disable mid-run | No lost snapshot, blind resubmission, silent exhaustion or second replacement            |
| Delayed events          | Recover a lost submission response and delayed pin against the same ID                              | No pin retry creates a post and no stale delete event retires the clone                  |

Extend the creation, highlight reconciliation, completed-goal reconciliation and onboarding suites. Run `npm run verify`. Before enabling the feature, use disposable playtest posts to establish author permissions, setting-save timing, slot release latency, deletion evidence, flair fidelity and post-create event ordering. Block deletion wherever positive verification is unavailable.

## Platform references

[Settings and Secrets](https://developers.reddit.com/docs/capabilities/server/settings-and-secrets), [Scheduler](https://developers.reddit.com/docs/capabilities/server/scheduler), [Reddit API](https://developers.reddit.com/docs/capabilities/server/reddit-api), [Redis 0.15](https://developers.reddit.com/docs/versioned_docs/version-0.15/capabilities/server/redis) and [request limits](https://developers.reddit.com/docs/guides/faq). Check against the pinned Devvit 0.15.9 definitions before implementation.
