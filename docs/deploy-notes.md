# Devvit deploy notes for maintainers

## Install the uploaded build in the test subreddit

1. Stop any running `devvit playtest` session with Ctrl+C. Playtest installs new builds when files change.
2. After each successful `devvit upload`, install the latest uploaded version explicitly:

   ```sh
   npx devvit install subscriber_goal_dev subscriber-goal@latest
   ```

3. Compare the version printed by `install` with the version printed by `upload`.

See the official [Devvit CLI reference](https://developers.reddit.com/docs/guides/tools/devvit_cli#devvit-install) and [Playtest guide](https://developers.reddit.com/docs/guides/tools/playtest).

## Check the logs after a release

Upgrade the community, then pull its logs soon after, because `devvit logs` keeps at most 5,000 events or seven days. The command streams, so stop it after a minute:

```sh
npx devvit logs <subreddit> subscriber-goal --since 6h
```

- `cron_run_summary` prints once per run, about every minute. Count any `missedRuns`.
- A failure that repeats shows a rising count and `first recorded` time.
- `scheduler_job_cleanup_summary` appears after the upgrade. `uncertain`, `exhausted` and `deferred` are 0. `unexpected` and `unnamed` are 0 too. If it shows `conflicting` instead, the job listings disagreed and the inventory is **unverified**.
- `scheduler_job_remaining` names each job left. Compare them with the [inventory rule](../audit/scheduled-jobs.md#inventory-tracked-in-539). A `warn` line is a job the code doesn't expect.
- `client_diagnostic` lines are readable and contain no usernames or user IDs.
- `community_lease_busy` names the holder. Count how often a moderator form was blocked.
- The number of lines per hour still leaves several days of history.

"Not seen" is not a pass: the action may not have run. The first full check, for 2.9.1, is tracked in #539.

## Upload hangs or reports “must be logged in”

Check your CLI session with `npx devvit whoami`. Follow the [Devvit authentication troubleshooting steps](https://developers.reddit.com/docs/guides/faq#why-does-devvit-upload-say-assets-uploaded-then-you-must-be-logged-in) if the session needs refreshing.

If the session is valid and you suspect a broken IPv6 route, try preferring IPv4 for one upload. In Bash:

```sh
NODE_OPTIONS=--dns-result-order=ipv4first npx devvit upload
```

This is a community-reported network workaround. If the error persists, retry with `--verbose` and follow the FAQ's escalation guidance.
