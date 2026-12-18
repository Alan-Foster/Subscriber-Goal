---
name: Test card
about: One failure contract to prove with a test (and fix, if the test fails on main). Written so a cheaper agent can do it without re-reading the audit.
title: "Test card: <behavior that must hold>"
labels: ["test-card"]
---

<!--
A test card is one failure contract, small enough to review in one sitting.
An agent works it with docs/test-cards.md ("Follow docs/test-cards.md for
issue #N."), so the card must stand on its own.
Fill every section. Add `agent-ready` only when nothing below says "unknown"
or "decide", and "Proven fixture" holds a test that passed on the baseline
(sweep cards filed ahead of time may leave it empty: the implementing agent
writes and posts it first, per docs/test-cards.md step 4). If a decision is open, add `needs-decision` and say what it is
under "Open decisions". Every assertion must be observable from the entry
point this card names: if it isn't, name a different entry point or split
the card.

Before filing, the card author traces the entry point end to end and checks:
- Every stub returns the installed SDK type (cite the .d.ts line), not a
  convenient shape.
- Every write the entry point already makes is listed under "Stored state",
  so "read-only" is never assumed.
- The positive control is set after the branch under test runs, not a
  counter computed before it.
- If the fix adds an outcome (e.g. unknown), the card says what each branch
  that sees it must do.
- "On replay" names which fields must match and which may change.
- Every cited file, test and line exists at the baseline commit. A test
  file the agent must create is labeled "new".
- Any existing test the card says to "follow" or "copy" has been opened and
  matches the card's mock boundary: same harness, same entry point, and it
  doesn't mock anything the card says runs for real. Name the test, not
  just the file.
- The positive control has been written and run on the baseline commit, and
  the passing test is pasted under "Proven fixture". Writing it is how the
  author finds a mock boundary that doesn't work before the agent does.
- Prerequisites state what is true now ("#307's fix merged in #315 at
  `a84f8bb`"), not a condition the agent must check ("after #307 is merged
  and reviewed"). Re-read the card when a prerequisite lands.
- A guard passes on the baseline. Before calling a case a guard, check it
  against the baseline code: a case that uses the new fault shape, or a
  result the old code can't handle (e.g. `null` where it reads `.length`),
  is a regression, not a guard.
- Every file in "Fix scope" belongs to one of the card's callers. Don't list
  tests or fakes for code the card doesn't change.
- A new source file needs a category in `audit/scope.json`. Say so in
  "Fix scope".
- "Docs and evidence plan" names each question the work depends on and the
  tool that answers it, and says what result would change the fix. Run the
  ones you can answer now and paste the answers; leave the rest for the
  agent.
- "Edge cases" lists the inputs and conditions that could change the fix,
  each with its expected outcome: repeated and concurrent runs, logged-out
  or anonymous callers, middleware or platform code that runs before the
  entry point, empty, oversized or malformed input, and partial failure.
- "Size" is checked against the budget in `audit/sweep-plan.md` (about 25
  files and 1,500 lines a part). Split the card before filing if it's over.

A sweep part is a test card that covers several entry points. It uses this
same template, with one row per site in "Entry point" and one "Proven
fixture" per entry point.
-->

## Source

- **Issue / record:** <!-- #225, R-W6-01, ... -->
- **Crosswalk row:** <!-- audit/crosswalk-pilot.md#... -->
- **Audit cells:** <!-- path × area, e.g. C5-queued-post-update × 3.05 -->
- **Baseline commit:** <!-- the main commit the test must fail on -->
- **Size:** <!-- estimated files and lines changed (source, tests, audit), and
  whether it fits the part budget -->

## Entry point

<!-- The exported function, route, trigger or job the test calls, with file:line.
Call the real entry point, not an inner helper, unless the card says why.
A sweep part lists one row per site:

| File:function | Entry point | Today | Expected |
| ------------- | ----------- | ----- | -------- |
-->

## Docs and evidence plan

<!-- What must be confirmed before or during the work, by purpose. Write
"None" for a purpose that doesn't apply. Paste an answer when the card
author already has it; otherwise the agent runs it and reports it under
"Docs consulted" in the PR.

- Docs map: the Required pages from docs/devvit-docs-map.md for the areas
  this card touches.
- `devvit_search`: one question per query, by API, option or error text
  (e.g. `redis.incrBy`), and what the answer decides.
- `devvit_logs`: subreddit, app `subscriber-goal`, time window and the event
  or error to look for, and what result would change the fix (e.g. "an
  error shape not in audit/error-shapes.md"). On Windows, fall back to
  `npx devvit logs <subreddit> subscriber-goal --since <window>`.
- Installed types: the `node_modules/@devvit/*` declarations to check
  against the docs (they win; report a mismatch).
- Community sources (r/Devvit, Discord): only where the docs are silent,
  with the date and Devvit version. -->

- **Docs map:**
- **`devvit_search`:**
- **`devvit_logs`:**
- **Installed types:**
- **Community sources:**

## Fixture and mock boundary

- **Harness:** <!-- `createDevvitTest` (@devvit/test) or a hand-written fake, and why -->
- **Runs for real:** <!-- the code under test and everything it calls that the harness supports -->
- **May be stubbed:** <!-- only what the harness can't do; each stubbed method and its return value. Nothing else. -->
- **Starting state:** <!-- Redis keys and posts that exist before the call -->
- **Positive control:** <!-- one assertion proving the fixture reaches the branch under test,
  e.g. "the onboarding run reports it inspected the post". A "nothing happened"
  assertion can pass because the path never ran. -->

## Proven fixture

<!-- The positive-control test, run by the card author on the baseline commit
before the card is marked agent-ready. Paste:
- the test code (setup, the entry-point call, the positive-control assertion),
- the file it goes in, labeled "new" or naming the existing file,
- the command, and the passing line of its output on the baseline.
The agent starts from this code and adds the fault and the other cases. If
the fixture can't be made to pass, the card isn't ready: change the entry
point or the mock boundary, or split the card. -->

```ts

```

- **File:** <!-- path, "new" or existing -->
- **Command and baseline result:** <!-- e.g. `npx vitest run <file> -t "<name>"` → 1 passed on `<sha>` -->

## Injected fault

<!-- The exact shape, copied from audit/error-shapes.md where one exists:
the thrown value (class, message, numeric/string code) or the returned value
(null, [], undefined). Say which call returns it, on which attempt, and the
order of events if two calls interleave. -->

## Regression and guard cases

- **Regression (fails on baseline):** <!-- the exact assertion, and the line or branch that makes it fail today -->
- **Guards (pass before and after):** <!-- existing behavior the fix must keep, e.g. "an unrelated error stops on attempt 1" -->
- **Edge cases:** <!-- each condition that could change the fix and its expected
  outcome, e.g. "two runs at once: exactly one acts", "logged-out caller:
  own allowance", "body over the limit: rejected before parsing". Each one
  is a test case or says why it isn't. -->

If the regression test passes on baseline, stop: report it and close the card as "already holds".

## Stored state

- **Before:** <!-- durable records, index entries -->
- **After the call:** <!-- the same records, plus the diagnostic event logged -->
- **On replay (the same call again):** <!-- unchanged or converged; no duplicate side effects -->
- **Forbidden side effect:** <!-- e.g. a second post submitted, a goal retired, a lock left held -->

Assert on stored state and side effects. Call counts may show a path ran, but not that it worked.

## Fix scope (if the regression fails)

<!-- Files that may change, the helper to reuse, and what must stay the same
(Redis key strings, intended policies in AGENTS.md). Fixture changes only
where this card's tests need them. "Test only" if no fix. -->

## Open decisions

<!-- "None", or each decision the maintainer must make before work starts. -->

## Review evidence (paste in the PR)

- [ ] The "Docs and evidence plan" results, under "Docs consulted".
- [ ] The focused command, e.g. `npx vitest run <file>`.
- [ ] Its output on the baseline commit, showing the regression assertion failing for the reason above.
- [ ] Its output with the fix: regression, guards and replay pass.
- [ ] `npm run verify` passes.

## Audit scope

Update `audit/ledger/` only for the cells this test actually exercises: the
same workflow path and the same failure mode, called through that path's
entry point. A shared helper's unit test can support several cells, but a
cell is `covered` only with a test at its own caller. Name the test in each
cell's `test` field.

- Never add a test file to `audit/paths.json` if it mocks the path's own core
  code (`vi.mock(...)`) or only calls lower-level storage/utility helpers
  without invoking the path's entry or core function.
- For failure-oriented cells, cite the `logDiagnostic` line that reports that
  specific failure in `evidence`, not a success or completion summary log.
- After closing cells, regenerate `audit/records`, grids, and
  `audit/outstanding.txt` (`node audit/scripts/validate.mjs --report`) so the
  CI evidence gate stays green.
