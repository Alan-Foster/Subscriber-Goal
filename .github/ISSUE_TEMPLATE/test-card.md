---
name: Test card
about: One failure contract to prove with a test (and fix, if the test fails on main). Written so a cheaper agent can do it without re-reading the audit.
title: "Test card: <behavior that must hold>"
labels: ["test-card"]
---

<!--
A test card is one failure contract. Fill every section. Add `agent-ready`
only when nothing below says "unknown" or "decide". If a decision is still
open, add `needs-decision` and say what it is under "Open decisions".
-->

## Source

- **Issue / record:** <!-- #225, R-W6-01, ... -->
- **Crosswalk row:** <!-- audit/crosswalk-pilot.md#... -->
- **Audit cells:** <!-- path × area, e.g. C5-queued-post-update × 3.05 -->
- **Baseline commit:** <!-- the main commit the test must fail on -->

## Entry point

<!-- The exported function, route, trigger or job the test calls, with file:line.
Call the real entry point, not an inner helper, unless the card says why. -->

## Fixture

- **Harness:** <!-- `createDevvitTest` (@devvit/test) or a hand-written fake, and why -->
- **Real:** <!-- what runs for real (Redis, posts, scheduler...) -->
- **Mocked:** <!-- only what the harness can't do; list each stubbed method and its return value -->
- **Starting state:** <!-- Redis keys and posts that exist before the call -->

## Injected fault

<!-- The exact shape, copied from audit/error-shapes.md where one exists:
the thrown value (class, message, numeric/string code) or the returned value
(null, [], undefined). Say which call returns it and on which attempt. -->

## Expected result

- **After the call:** <!-- stored state (Redis keys/fields, posts, scheduled jobs) and the diagnostic event logged -->
- **After the same call runs again (replay):** <!-- state must be unchanged or converge; no duplicate side effects -->
- **Must not happen:** <!-- e.g. a second post submitted, a goal retired, a lock left held -->

## Fails on baseline because

<!-- The specific line or branch that makes the test fail today. If the test
passes on baseline, stop: report it and close the card as "already holds". -->

## Fix scope (if the test fails)

<!-- Files that may change, the helper to reuse, and what must stay the same
(Redis key strings, intended policies in AGENTS.md). "Test only" if no fix. -->

## Open decisions

<!-- "None", or each decision the maintainer must make before work starts. -->

## Done when

- [ ] The new test fails on the baseline commit for the reason above.
- [ ] The test passes with the fix, and the replay case passes.
- [ ] `npm run verify` passes.
- [ ] The audit cells listed above are updated in `audit/ledger/` (tests layer, and the `test` field names the new test).
