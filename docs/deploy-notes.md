# Devvit deploy notes for maintainers

## Install the uploaded build in the test subreddit

1. Stop any running `devvit playtest` session with Ctrl+C. Playtest installs new builds when files change.
2. After each successful `devvit upload`, install the latest uploaded version explicitly:

   ```sh
   npx devvit install subscriber_goal_dev subscriber-goal@latest
   ```

3. Compare the version printed by `install` with the version printed by `upload`.

See the official [Devvit CLI reference](https://developers.reddit.com/docs/guides/tools/devvit_cli#devvit-install) and [Playtest guide](https://developers.reddit.com/docs/guides/tools/playtest).

## Upload hangs or reports “must be logged in”

Check your CLI session with `npx devvit whoami`. Follow the [Devvit authentication troubleshooting steps](https://developers.reddit.com/docs/guides/faq#why-does-devvit-upload-say-assets-uploaded-then-you-must-be-logged-in) if the session needs refreshing.

If the session is valid and you suspect a broken IPv6 route, try preferring IPv4 for one upload. In Bash:

```sh
NODE_OPTIONS=--dns-result-order=ipv4first npx devvit upload
```

This is a community-reported network workaround. If the error persists, retry with `--verbose` and follow the FAQ's escalation guidance.
