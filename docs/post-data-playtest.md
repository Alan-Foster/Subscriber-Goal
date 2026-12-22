# Post Data reinstall playtest

Use a disposable subreddit with fewer than 200 members where losing all installation data and settings is acceptable. You need a moderator account with Manage Posts or All permissions. The probe reads one app-authored post at a time and does not need the post to render.

1. From this PR checkout run `npm ci` once, then `node scripts/prepare-post-data-probe.mjs`. The script generates an ignored local copy of devvit.json with the extra menu and form. Run `npx devvit playtest foolstr_dev --config devvit.probe.json` (substitute your test subreddit). Keep the same checkout and config for both runs.
2. Create a regular goal, Tiny Join and Action Button through the app. Save each permalink. Use the post ID immediately after `/comments/`, with or without `t3_`. A share token is not a post ID.
3. Open the **subreddit** menu → **Sub Goal - Inspect Post Data**. Enter one ID, leave the comparison field blank and submit. Copy the returned ID and 16-character code outside Reddit. Repeat for each layout. Check each saved pair again and expect `match`. Stop here if a fresh post cannot give a baseline.
4. Stop the CLI with Ctrl+C, explicitly uninstall Subscriber Goal from that test community, then rerun the same playtest command. Stopping the CLI alone does not uninstall it.
5. Check each original ID with its original code, even if its card is blank. Record the result and whether the old post mounts separately. Create one new post after reinstall and check it twice as a positive control. If the control fails, treat the run as inconclusive.
6. Share the per-layout outcomes and control result. Keep codes and raw content private. To remove the extra menu, stop the playtest and run `npx devvit playtest foolstr_dev` with the normal config.

| Result                                    | Interpretation                                                                                                                                                     |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| baseline / match / changed                | A preview-valid v1 snapshot was read. With a saved code the same ID and public fields matched or differed. Check the ID and code before interpreting a difference. |
| kind_only / missing                       | Recognized top-level kind without a goal, or no returned data. Compare against a successful baseline and fresh control.                                            |
| unsupported / invalid                     | Unrecognized numeric version or invalid data.                                                                                                                      |
| unauthorized / out_of_scope / unavailable | Check moderator permissions, community and author, or removal status.                                                                                              |
| invalid_input / denied / read_failed      | Correct the input or investigate access or service failures. These do not establish loss of data.                                                                  |

The optional server logs use `post_data_probe_result` and `post_data_probe_failed`. The short digest is a diagnostic comparison only. It excludes the submission marker. A match does not authorize recreation, prove a working mount or validate a navigation destination for reuse.
