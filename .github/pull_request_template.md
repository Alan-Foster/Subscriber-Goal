<!--
Project PR template (AGENTS.md "Pull requests"). Fill every section.
Open as a draft. Run `npm run verify` before opening.
-->

## What changed and why

<!--
Link the issue (Closes #N / Refs #N). Say what changed and why.
Explain any changed test expectation (AGENTS.md "Tests").
-->

## Docs consulted

<!--
The Devvit doc page URLs (0.15 versions where they exist) behind each
platform API used or changed. Or: "No Devvit APIs touched".

MCP tools used: each `devvit_search` query and what it answered, and each
`devvit_logs` pull (subreddit, window, what it showed).
Or: "No MCP tools used".
-->

## Data compatibility

<!--
Any Redis key, field, or stored format added or changed, and how old data is
handled (migration, replay safety). Or: "No Redis keys, fields or stored
formats changed".
-->

## Verification

<!--
The result of `npm run verify` and any additional checks you ran (focused
tests, tests that fail before the fix, mutation runs, audit:validate).
For new or changed tests (docs/testing.md): the test plan, and each
deliberate break you ran with the test that went red.
-->

## Audit evidence

<!--
- Which workflow paths does this touch? If a step fails, times out, or never
  runs, which diagnostic fires?
- Did you find a suspected problem or a test gap? Add an `audit/records` entry.
- Check caller evidence and review any change to `audit/outstanding.txt`.
-->
