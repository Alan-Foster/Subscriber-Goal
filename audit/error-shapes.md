# Error-shape inventory

Sweep #238 (section 9, area 9.05 Error classification). Every place in `src/`
that decides from an error whether to retry, stop, or end something for good,
checked against the error shapes the app has actually seen. Traced on `main`
at `673a4c1`. S10 and S11 come from the 2026-12-05 production log review
(`audit/reviews/step0-production-logs.md`).

## Where shapes come from

The 0.15 Reddit API reference doesn't say what the Reddit client throws
([RedditClient](https://developers.reddit.com/docs/versioned_docs/version-0.15/api/public-api/classes/RedditClient),
[Reddit API overview](https://developers.reddit.com/docs/versioned_docs/version-0.15/capabilities/server/reddit-api)).
The installed `@devvit/*` 0.15.x packages don't define any error class or
gRPC status names either. Errors come from the runtime as plain `Error`s whose
message starts with the gRPC status (`13 INTERNAL: …`). So the only reliable
shapes are the ones seen in production logs. **Docs gap:** whether a numeric
`code` property is set, and which status Devvit uses for a missing post,
subreddit or user, isn't documented.

## Shapes

| #   | Shape (message)                                                                              | Where seen                                                                | Meaning                                                                                            |
| --- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| S1  | `13 INTERNAL: failed to fetch existing post t3_… from runtime db: post not found`            | Production, `EditCustomPost`, r/SubGoal 2026-11-27 (`R-W6-01`)            | Post gone (deleted by the app)                                                                     |
| S2  | `redis: transaction failed` (logged as `2 UNKNOWN: …`)                                       | Production, r/ReuseOrRecycle 2026-11-26 (#226, `R-S7-03`)                 | Transient: WATCH conflict                                                                          |
| S3  | `transaction not found`                                                                      | Production Redis, 2026-11-23 (AGENTS.md, "Observed platform incidents")   | Transient platform error                                                                           |
| S4  | `7 PERMISSION_DENIED: 403 Forbidden: private`                                                | Test fixtures (`appAccountRecovery.test.ts`, `publicApi.test.ts`)         | Private subreddit, no access                                                                       |
| S5  | `INVALID_CROSSPOST_THING` (`root_post_id`)                                                   | Test fixtures (crosspost)                                                 | Crosspost source unusable                                                                          |
| S6  | HTTP `404`/`410`, or `code` `NOT_FOUND`/`GONE`                                               | Assumed by the core classifier; **never seen in production logs**         | Missing resource                                                                                   |
| S7  | `13 INTERNAL: upstream unavailable`                                                          | Test fixture only                                                         | Transient                                                                                          |
| S8  | `Post is archived` and similar                                                               | Test fixtures; production text unverified                                 | Archived post can't be changed                                                                     |
| S9  | Client: HTTP 5xx/429, `Failed to call devvit application` body, HTML body                    | Client tests                                                              | Transient gateway or server failure                                                                |
| S10 | `5 NOT_FOUND: post t3_… has been deleted` (numeric `code` 5)                                 | Production, `EditCustomPost`, r/SubGoal 2026-12-05, 690 times (`R-W6-01`) | Post gone (deleted)                                                                                |
| S11 | `2 UNKNOWN: Post "https://plugins.devvit.net/…/LinksAndComments/Info": read tcp …`           | Production, r/ReuseOrRecycle 2026-12-05, once                             | Transient network failure                                                                          |
| S12 | `2 UNKNOWN: unable to transform result of command N of M in transaction: valkey nil message` | Playtest 2.9.0.2, r/PythiaSpeaks 2026-12-20, statistics load              | A reply in EXEC was nil, such as `SET NX` on an existing key. Not a conflict, so a retry is no fix |
| S13 | `2 UNKNOWN: grpc invocation failed with status 2; 504 Gateway Timeout`                       | Playtest, r/PythiaSpeaks 2026-12-20, `post.delete()` on Delete a Goal     | Reddit call failed in under 1.7 s; the post was still live. Outcome unknown until a lookup         |

**S12:** the Redis docs don't describe it. The position in the message matched the
first `SET NX` whose key already existed. `exec` reads replies after the commands
run, so the writes have probably been made, but that isn't confirmed in production.
Never use `nx` inside a transaction: read the key first, with WATCH if another
run can create it. The test fakes reject such a transaction the same way
(`src/server/testing/devvitTransaction.ts`).

**S13:** the gateway returned it quickly (the whole form request took 1.7 s), and the post
was still live a minute later. A 504 doesn't prove the call never reached
Reddit, so Delete a Goal looks the post up before answering
(`checkSourceAfterFailedDelete` in `src/server/core/sourcePostDeletion.ts`):
live means not deleted, deleted means done, and only a failed lookup stays
unknown. It never deletes again on its own.

## Classifiers

| Classifier                                                                                    | Decides                                  | S1                                              | S2/S3                    | S4                                          | Other                                                                                                               | Real-shape test                                   |
| --------------------------------------------------------------------------------------------- | ---------------------------------------- | ----------------------------------------------- | ------------------------ | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `classifyPostLookupError` / `isMissingPostError` (`postRetirement.ts:31`, `postStatus.ts:68`) | missing / retryable                      | **retryable (wrong)**: loops forever, `R-W6-01` | retryable (right)        | retryable (right)                           | S6 missing; S7, S11 retryable; **S10 retryable (wrong)**: `code` is numeric and "has been deleted" misses the regex | S7 only (`sourcePostDeletion.test.ts`); **no S1** |
| Crosspost `isMissingSourcePostError` (`pending.ts:47`)                                        | source missing → terminal                | missing (right)                                 | **S3 → missing (wrong)** | not missing                                 | `subreddit not found`, `user … deleted` → missing                                                                   | none with S1–S3                                   |
| Crosspost mirror regex (`moderation.ts:118`)                                                  | crosspost missing → terminal             | missing (right)                                 | **S3 → missing (wrong)** | not missing                                 | same broad match                                                                                                    | none                                              |
| Crosspost delete-marker regex (`ingestion.ts:228`)                                            | mirror missing → mapping removed         | missing (right)                                 | **S3 → missing (wrong)** | not missing                                 | same broad match                                                                                                    | none                                              |
| `isPermanentCrosspostError` (`pending.ts:39`)                                                 | permanent crosspost failure              | no                                              | no                       | permanent (right: `is private`/`FORBIDDEN`) | S5 permanent (right)                                                                                                | S5                                                |
| `isPrivateSubredditAccessError` (`redditPermissionErrors.ts:1`)                               | inaccessible vs unknown                  | no                                              | no                       | yes (right)                                 | a 403 without "private" → unknown (safe)                                                                            | S4                                                |
| `isArchivedPostMutationError` (`communityHighlights.ts:135`)                                  | stop retrying a highlight / flair change | no                                              | no                       | no                                          | S8 → archived                                                                                                       | S8 fixtures only (production text unverified)     |
| `isPermanentOnboardingError` (`onboardingSubscriberGoal.ts:1488`)                             | onboarding retry vs `failed`             | retry                                           | retry                    | retry                                       | only the app's own `ProhibitedSubredditError` is permanent; others stop after 3 attempts                            | app errors only (fine: no external shape decides) |
| `isAutomaticGoalPrerequisiteError` (`automaticGoalRetry.ts:83`)                               | prerequisite wait vs creation attempt    | attempt                                         | attempt                  | attempt                                     | name-based, app's own errors only                                                                                   | app errors only                                   |
| Client `classifyRetryResponse` / `classifyNonJsonBody` (`fetchRetryResponse.ts`)              | retry vs give up                         | n/a                                             | n/a                      | n/a                                         | 5xx/429 retry, others stop; total budget capped                                                                     | S9                                                |

## Wrong "retryable" that can loop forever

- `classifyPostLookupError` with S1 (`R-W6-01`): the post stays in the update queue with no cap, every minute. Confirmed in production.
- The same post with S10 on 2026-12-05: 690 failures in 13 hours. The status really is gRPC `NOT_FOUND`, but grpc-js sets `code` to the number 5 and the classifier only compares string codes.
- Any other path that retries without a cap (`R-S7-06`) inherits the same risk for an unrecognized "gone" shape.

## Wrong "permanent" (ends work on a transient error)

- All three crosspost "missing" regexes run on errors from `try` blocks that also call Redis (`acquireRedisLock`, `scheduleRetry`, `persistCreatedCrosspost` in `pending.ts`; `removeCorrespondingPost` in `moderation.ts` and `ingestion.ts`). The production Redis error S3 contains "not found", so it would end the crosspost, skip the mirror action, or drop the mirror mapping for good. Added to `R-S9-11`.

## Permanent outcomes on one source (confirmation rule)

| Site                                                  | Ends                                        | Second source?                                                             |
| ----------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------------------------- |
| `postsUpdaterQueuedPosts.ts:316` (queued post update) | retires the goal, queues source cleanup     | No: one `missing` error from any call in the per-post `try`                |
| `autoCreateNextGoalPrerequisites.ts:92`               | retires the source goal                     | No                                                                         |
| `goalDiscovery.ts:365`, `:403`                        | retires a discovered goal                   | No                                                                         |
| `createSubscriberGoal.ts:432`                         | retires the just-submitted post             | No                                                                         |
| `sourcePostDeletion.ts:312`                           | accepts the app's own acknowledged deletion | Yes: Reddit acknowledged the delete; without that, `missing` defers (#379) |
| `communityHighlights.ts:717`                          | stops retrying a highlight                  | Yes: `post.archived` and the message must agree                            |
| `postKindMigration.ts:245`, `:302`                    | ends one migration record                   | No, but bounded and only skips a metadata migration                        |
| Crosspost sites above                                 | ends crosspost work                         | No                                                                         |

Recorded as `R-S9-19`. The missing real-shape tests are `R-S9-20`.

## Not covered here

Test fixtures built from these shapes (a sub-task item) would change test
code, so they belong with the Step 2 fixes, not this analytics pass.
