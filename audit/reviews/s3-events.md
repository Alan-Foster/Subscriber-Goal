# S3 review: event detection and triggers

Sweep #242 (S3, section 3). Reviewed on the `claude/241-s5-keys` tip.

**Triggers the installed 0.15.x `devvit.json` schema accepts:** `onAppInstall`,
`onAppUpgrade`, `onModAction`, `onPostCreate`, `onPostDelete`, `onPostSubmit`,
`onPostUpdate`, `onPostReport`, `onPostFlairUpdate`, `onPostNsfwUpdate`,
`onPostSpoilerUpdate`, `onCommentCreate`, `onCommentDelete`, `onCommentReport`,
`onCommentSubmit`, `onCommentUpdate`, `onModMail`,
`onAutomoderatorFilterPost`, `onAutomoderatorFilterComment` and
`onMentionInCommentCreate`. **There is no `onAppUninstall` and no
`onAccountDelete`.**

| Sub-task                            | Verdict                                                                                                                                                                           |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `onAppInstall` (3.01)               | Handler logs and returns 503 on failure. Lifecycle reconciliation is skipped for good when the community lease is busy: **`R-S9-17`**. Whether Devvit retries a 503 is unverified |
| `onAppUpgrade` (3.02)               | Same handler; busy onboarding lock → 503 (#209); busy community lease → skipped silently (`R-S9-17`)                                                                              |
| Uninstall (3.03)                    | No trigger exists in 0.15.x, so cleanup can't run at uninstall. Redis is per-installation; what happens to it after uninstall isn't documented. Reinstall reconciliation is #225  |
| `onPostCreate` (3.04)               | Records community activity; an unexpected payload returns 400 with no log: **`R-S9-09`**                                                                                          |
| Post deletion (3.05)                | **`R-S3-03`**: `onPostDelete` is available but not registered; deletions are found only by polling, which misses them (`R-W6-01`, `R-S9-01`)                                      |
| Account deletion (3.05, policy)     | **`R-S3-02`**: the Devvit Rules require removing a deleted account's ID and name; 0.15.x offers no trigger, and subscriber records have no expiry (`R-S5-01`)                     |
| `onModAction` (3.06, 3.08)          | Filters are intended; an unpin with no moderator name skips silently: **`R-S9-10`**. Validation stricter than the payload type: #204                                              |
| Scheduler registration (3.07, 3.09) | `devvit.json` tasks match the route constants (`routes.config.test.ts`); legacy runtime jobs: **`R-S8-01`**                                                                       |
| Menus (5) and forms (10) (3.09)     | Match the route constants; nothing tests that the router registers each one: **`R-S3-01`**                                                                                        |

## Docs/types mismatch (AGENTS.md "Platform version")

The 0.15 docs define an `AccountDelete` event (public-api types) and the Devvit
Rules require handling account deletions, but the installed
`@devvit/shared-types` 0.15.x config schema has no `onAccountDelete` trigger.
Reported in `R-S3-02`; no code was changed to work around it.
