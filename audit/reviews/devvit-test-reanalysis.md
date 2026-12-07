# Re-analysis needed for the Devvit test harness (`@devvit/test`)

The audit (epic #234) judged test coverage against the repository's hand-written
Devvit fakes. `@devvit/test` (integrated in #303, now at 0.15.x) runs the real
SDK clients against in-process plugin mocks, so a cell whose verdict depends on
**how the SDK behaves**, rather than on the app's own logic, needs to be
re-checked with it. Cells that depend only on app logic keep their verdicts.

Generated on 2026-12-07 from `audit/ledger`, `audit/paths.json` and a probe of
`@devvit/test` 0.15.7. The selection is by file: a path counts as calling a
method if any file in its steps does.

## What the 0.15.7 harness supports

Probed by calling each SDK method the app uses inside `createDevvitTest()`.

| Capability                        | Supported                                                                                | Not supported (keep hand fakes)                                                                                             |
| --------------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Posts                             | `submitCustomPost`, `getPostById`, `getPostData`, `setPostData`, `crosspost`             | `post.delete` of a post the test app didn't author, `sticky`                                                                |
| Subreddit                         | `getCurrentSubreddit`                                                                    | `getSubredditInfoById`, `getSubredditStyles`, `getModerators`, highlights (`getHighlightedPosts`, `highlight`, unhighlight) |
| Users                             | `getAppUser`, `getCurrentUser`, `getCurrentUsername`, `getUserByUsername`, `getUserById` | `subscribeToCurrentSubreddit` (needs an `asUser` permission in the test config)                                             |
| Listings                          | none                                                                                     | `getNewPosts`, `getTopPosts`                                                                                                |
| Flair, wiki, messages             | none                                                                                     | post flair, wiki pages and revisions, `sendPrivateMessage`, `modMail.createModNotification`                                 |
| Redis                             | every command the app uses, including `expire`/`expireTime` and MULTI/EXEC result shapes | **WATCH conflicts**: EXEC still runs after a watched key changes                                                            |
| Scheduler                         | `runJob`, `listJobs`, `cancelJob`                                                        |                                                                                                                             |
| Realtime, settings, notifications | `realtime.send`, settings, notifications                                                 |                                                                                                                             |
| Errors                            |                                                                                          | Production gRPC error shapes (`5 NOT_FOUND`, `13 INTERNAL`) aren't reproduced                                               |

## Cells to re-analyze (272 cells: 269 below plus 3 scheduler cells)

### 1.03 Devvit to Reddit API (39 cells)

The cell was judged against hand-written Reddit fakes. Re-check with the harness for the supported calls the path makes (see the capability table); the unsupported calls in "mixed" paths keep their current verdict.

- **covered** (35): `C1-init-cta-view`, `C1-init-tiny-view`, `C1-refresh`, `C2-after-subscribe-target`, `C2-erase-my-data`, `C2-erase-other-user`, `C2-join-goal`, `C2-join-tiny`, `C3-daily-baseline`, `C3-statistics-report`, `C4-create-classic`, `C4-create-cta`, `C4-create-follow-up`, `C4-create-menu-setup`, `C4-create-tiny`, `C4-submission-recovery`, `C5-autogoal-successor`, `C5-install`, `C5-onboarding-goal`, `C5-onboarding-warning`, `C5-queued-post-update`, `C6-app-account-health`, `C6-app-account-recovery`, `C6-app-repair`, `C6-delete-goal`, `C6-deletion-verification`, `C6-goal-health`, `C6-highlight-reconciliation`, `C6-scheduled-post-displacement`, `C7-crosspost-dispatch`, `C7-crosspost-ingestion`, `C7-milestone-batch`, `C7-milestone-recovery`, `C7-moderation-mirror`, `C8-post-kind-migration`
- **partial** (3): `C5-completion-detection`, `C5-upgrade`, `C6-mod-action`
- **no_test** (1): `C1-init-goal-view`

### 10.10 API response changes (35 cells)

Same paths as 1.03. A harness test fails when the SDK changes the shape a supported call returns; hand fakes never do (the #225 `postData` vs `getPostData()` mismatch is this case).

- **covered** (25): `C1-init-cta-view`, `C1-init-goal-view`, `C1-init-tiny-view`, `C1-refresh`, `C2-after-subscribe-target`, `C2-join-goal`, `C2-join-tiny`, `C3-statistics-report`, `C4-create-classic`, `C4-create-cta`, `C4-create-follow-up`, `C4-create-menu-setup`, `C4-create-tiny`, `C4-submission-recovery`, `C6-app-account-health`, `C6-app-account-recovery`, `C6-delete-goal`, `C6-deletion-verification`, `C6-goal-health`, `C6-highlight-reconciliation`, `C6-mod-action`, `C6-scheduled-post-displacement`, `C7-crosspost-dispatch`, `C7-crosspost-ingestion`, `C7-moderation-mirror`
- **partial** (5): `C5-autogoal-successor`, `C5-post-create-activity`, `C5-queued-post-update`, `C6-app-repair`, `C7-milestone-batch`
- **no_test** (5): `C5-completion-detection`, `C5-install`, `C5-onboarding-goal`, `C5-onboarding-warning`, `C5-upgrade`

### 1.04 Devvit to Redis (51 cells)

Every Redis command the app uses is in the harness. Re-check reads of missing keys, return types (`hGetAll` on a missing hash, `zRange` options, `exec` result shape) against the harness instead of the local fakes. WATCH conflicts are excluded (see below).

- **covered** (40): `C1-display-name`, `C1-init-cta-view`, `C1-init-goal-view`, `C1-init-tiny-view`, `C1-refresh`, `C2-after-subscribe-target`, `C2-cta-click`, `C2-erase-my-data`, `C2-erase-other-user`, `C2-join-goal`, `C2-join-tiny`, `C2-subscription-reconcile`, `C2-tracking-repair`, `C3-confirmed-join-stat`, `C3-daily-baseline`, `C3-statistics-event`, `C3-statistics-report`, `C4-create-classic`, `C4-create-cta`, `C4-create-follow-up`, `C4-create-menu-setup`, `C4-create-tiny`, `C4-submission-recovery`, `C5-completion-detection`, `C5-onboarding-warning`, `C6-app-account-health`, `C6-app-account-recovery`, `C6-app-repair`, `C6-delete-goal`, `C6-deletion-verification`, `C6-goal-health`, `C6-scheduled-post-displacement`, `C7-crosspost-dispatch`, `C7-milestone-batch`, `C7-milestone-recovery`, `C7-milestone-schedule`, `C8-after-subscribe-migration`, `C8-community-mutation-lease`, `C8-job-runner`, `C8-post-kind-migration`
- **partial** (11): `C5-autogoal-successor`, `C5-install`, `C5-onboarding-goal`, `C5-post-create-activity`, `C5-queued-post-update`, `C5-retirement`, `C5-upgrade`, `C6-highlight-reconciliation`, `C6-mod-action`, `C7-crosspost-ingestion`, `C7-moderation-mirror`

### 1.08 Data serialization (45 cells)

Post developer data and Redis string round-trips go through the real SDK serialization in the harness.

- **covered** (32): `C1-init-cta-view`, `C1-init-goal-view`, `C1-init-tiny-view`, `C1-refresh`, `C2-after-subscribe-target`, `C2-erase-other-user`, `C2-join-goal`, `C2-join-tiny`, `C2-realtime-updates`, `C2-subscription-reconcile`, `C2-tracking-repair`, `C3-daily-baseline`, `C3-statistics-event`, `C3-statistics-report`, `C4-create-classic`, `C4-create-cta`, `C4-create-follow-up`, `C4-create-menu-setup`, `C4-create-tiny`, `C4-submission-recovery`, `C5-post-create-activity`, `C5-queued-post-update`, `C5-upgrade`, `C6-delete-goal`, `C6-mod-action`, `C6-scheduled-post-displacement`, `C7-crosspost-dispatch`, `C7-milestone-batch`, `C7-milestone-recovery`, `C7-milestone-schedule`, `C7-moderation-mirror`, `C8-request-error-boundary`
- **partial** (13): `C5-autogoal-successor`, `C5-completion-detection`, `C5-install`, `C5-onboarding-goal`, `C5-onboarding-warning`, `C5-retirement`, `C6-app-account-health`, `C6-app-account-recovery`, `C6-app-repair`, `C6-deletion-verification`, `C6-goal-health`, `C6-highlight-reconciliation`, `C7-crosspost-ingestion`

### 5.04 Key expiration (47 cells)

The harness implements `expire` and `expireTime`; most local fakes ignore TTLs, so "has an expiry" was checked by reading code, not by a test.

- **partial** (38): `C1-init-cta-view`, `C1-init-goal-view`, `C1-init-tiny-view`, `C1-refresh`, `C2-cta-click`, `C2-erase-my-data`, `C2-erase-other-user`, `C2-join-goal`, `C2-join-tiny`, `C2-subscription-reconcile`, `C2-tracking-repair`, `C3-confirmed-join-stat`, `C3-daily-baseline`, `C3-statistics-event`, `C3-statistics-report`, `C4-create-classic`, `C4-create-cta`, `C4-create-menu-setup`, `C4-create-tiny`, `C4-submission-recovery`, `C5-autogoal-successor`, `C5-completion-detection`, `C5-onboarding-goal`, `C5-onboarding-warning`, `C5-post-create-activity`, `C5-queued-post-update`, `C5-retirement`, `C6-app-account-recovery`, `C6-delete-goal`, `C6-deletion-verification`, `C6-goal-health`, `C6-highlight-reconciliation`, `C6-mod-action`, `C6-scheduled-post-displacement`, `C7-crosspost-dispatch`, `C7-crosspost-ingestion`, `C8-after-subscribe-migration`, `C8-community-mutation-lease`
- **no_test** (9): `C5-install`, `C5-upgrade`, `C6-app-account-health`, `C6-app-repair`, `C7-milestone-batch`, `C7-milestone-recovery`, `C7-milestone-schedule`, `C8-job-runner`, `C8-post-kind-migration`

### 12.04 Dependency updates (49 cells)

All 49 cells are `no_test`: nothing fails when `@devvit/*` changes. Harness tests on the supported calls become the dependency-update check, so these cells move once those tests exist.

- **no_test** (49): `C1-display-name`, `C1-init-cta-view`, `C1-init-goal-view`, `C1-init-tiny-view`, `C1-refresh`, `C2-cta-click`, `C2-erase-my-data`, `C2-erase-other-user`, `C2-join-goal`, `C2-join-tiny`, `C2-realtime-updates`, `C2-subscription-reconcile`, `C2-tracking-repair`, `C3-confirmed-join-stat`, `C3-daily-baseline`, `C3-statistics-event`, `C3-statistics-report`, `C4-create-classic`, `C4-create-cta`, `C4-create-menu-setup`, `C4-create-tiny`, `C4-submission-recovery`, `C5-autogoal-successor`, `C5-completion-detection`, `C5-install`, `C5-onboarding-goal`, `C5-onboarding-warning`, `C5-post-create-activity`, `C5-queued-post-update`, `C5-retirement`, `C5-upgrade`, `C6-app-account-health`, `C6-app-account-recovery`, `C6-app-repair`, `C6-delete-goal`, `C6-highlight-reconciliation`, `C6-scheduled-post-displacement`, `C7-crosspost-dispatch`, `C7-crosspost-ingestion`, `C7-milestone-batch`, `C7-milestone-recovery`, `C7-milestone-schedule`, `C7-moderation-mirror`, `C8-after-subscribe-migration`, `C8-community-mutation-lease`, `C8-job-runner`, `C8-post-kind-migration`, `C8-posts-updater-run`, `C8-route-registration`

### 8.01, 8.03, 8.08 Scheduler (3 cells, plus one record)

- `C6-app-account-recovery` 8.01, 8.03 and 8.08: the only code that calls `scheduler.runJob`/`cancelJob` directly (`src/server/core/appAccountRecovery.ts`). Every other job goes through the app's own Redis queue, which is covered under 1.04.
- `R-S8-01` (legacy cron jobs may still fire): `scheduler.listJobs()` works in the harness, so the planned `scheduled_job_inventory` log can now be tested before it ships.

## Paths and calls the harness can't help with

Keep the current verdicts and hand fakes for these. Re-check them when a later `@devvit/test` implements the call.

| Path                             | Calls the harness doesn't support                  |
| -------------------------------- | -------------------------------------------------- |
| `C2-after-subscribe-target`      | `getTopPosts`, `getNewPosts`                       |
| `C2-cta-click`                   | `getNewPosts`                                      |
| `C3-statistics-report`           | `getModerators`                                    |
| `C4-create-classic`              | `PostFlair`                                        |
| `C4-submission-recovery`         | `getNewPosts`                                      |
| `C5-post-create-activity`        | `getNewPosts`                                      |
| `C5-onboarding-warning`          | `modMail.`                                         |
| `C5-onboarding-goal`             | `unhighlight`                                      |
| `C6-highlight-reconciliation`    | `unhighlight`, `getHighlightedPosts`, `.highlight` |
| `C6-app-repair`                  | `PostFlair`, `unhighlight`                         |
| `C6-scheduled-post-displacement` | `.highlight`, `getModerationLog`                   |
| `C6-app-account-health`          | `modMail.`, `sendPrivateMessage`                   |
| `C6-app-account-recovery`        | `getModerators`, `sendPrivateMessage`              |
| `C7-crosspost-dispatch`          | `getNewPosts`, `getSubredditInfoById`              |
| `C7-crosspost-ingestion`         | `getNewPosts`, `WikiPage`                          |

Areas excluded on purpose:

- **7.03 Concurrent writes, 7.05 Idempotency checks:** the harness never reports a WATCH conflict, so conflict handling (for example `R-S7-03`) still needs the local WATCH mocks.
- **9.05 Error classification:** the harness doesn't produce production error shapes (`audit/error-shapes.md` S1, S10), so `R-W6-01` and `R-S9-11` still need fixtures built from the logged messages.
- **10.05 Highlight management:** highlights aren't implemented in the harness.

## How to re-analyze a cell

1. Write or move the cell's test to `createDevvitTest()` (see `src/server/core/post.integration.test.ts`), using only the supported calls above.
2. If the harness disagrees with a local fake, the fake was wrong: record it as a problem record and fix the fake.
3. Update the cell's `tests` value and `test` name, and add `"note": "re-checked with @devvit/test"`.
