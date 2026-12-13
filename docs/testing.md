# Test design

How to choose and write tests in this repository. It applies to every change
that adds or changes tests, by any coding agent (Claude, Codex, ChatGPT or
another) or by hand. The hard rules are in `AGENTS.md` "Tests". This page
says how to meet them with tests that catch real bugs.

- Test cards follow [`docs/test-cards.md`](test-cards.md), and this page
  applies to them too. Where the card is more specific, the card wins.
- Independent audits of a PR's tests follow [`docs/pr-audit.md`](pr-audit.md).
- The steps say what to do, not which tool to use. If you can't run commands,
  write the command you would run and the result you expect, and say that it
  wasn't run.

## Why this page exists

A test that has never failed hasn't been shown to test anything. When the
same session writes the code and then the tests, the tests tend to assert
what the code does instead of what it should do, so they pass by construction.
Each step below is there to make a test disagree with the code at least once
before it's trusted.

## 1. Propose the tests before writing them

Before writing test code, write a test plan from the issue, card or spec, not
from the diff. List the behaviors the change promises to its callers, in
plain language ("defers retirement when the post lookup fails"), then one row
per test:

| Behavior            | Should trigger         | Must not trigger              | Bug it catches                       | Level              | Dependencies                      |
| ------------------- | ---------------------- | ----------------------------- | ------------------------------------ | ------------------ | --------------------------------- |
| The promise checked | Input where it applies | Nearby input where it doesn't | The specific break that turns it red | unit / integration | real, fake (which), or mock (why) |

- If you can't name the bug a test catches, drop the test.
- Each test should catch a different bug. Two tests that fail on exactly the
  same breaks are one test, so merge them into an `it.each` table.
- When the maintainer is working with you, get the plan approved before you
  write code. When nobody is watching (a test-card run), don't wait. Put the
  plan in the PR's "Verification" section and keep going.

## 2. What to test, and what to skip

Test, in this order:

1. **Regressions.** Every bug fix gets a test that fails before the fix
   (`AGENTS.md`).
2. **Decisions and business rules.** Goal completion, AutoGoal gates,
   highlight selection, retirement, onboarding eligibility.
3. **Failure and uncertainty paths.** Thrown errors, empty or stale lookups,
   the error shapes in `audit/error-shapes.md`, and the confirmation rule:
   an uncertain answer must defer, not end something.
4. **Repeats and overlap.** For jobs, retries and locks: running twice, two
   concurrent runs, a failure partway through, and a retry after that
   failure (`AGENTS.md`).
5. **Boundaries.** Empty, zero, one, the limit, one past the limit, and
   oversized or malformed input.
6. **Contracts at a boundary.** Route responses, stored formats that must
   stay readable, scheduler job names, and log lines the logging spec
   requires.

Skip:

- Constants and plain data passing that a type check already covers.
- Framework, SDK or library behavior. Test how this app uses it, not whether
  it works.
- Message catalog contents, which `npm run i18n:check` already checks.
- Private helpers that the entry point's tests already reach. Call the real
  entry point unless there's a reason not to, and write the reason down.

## 3. What every test needs

- **A title that states the promise**, for example "keeps the goal when the
  warning's delivery is unknown", not "works" or the function name.
- **Both sides.** One case where the behavior should happen and one nearby
  case where it must not. A test with only the happy path still passes when
  the logic is too loose.
- **A positive control.** Something the test checks after the branch under
  test has run, so it can't pass by never reaching that branch.
- **Its own state.** Build state per test, and don't depend on another test
  having run first.

## 4. Dependencies: real, then fake, then mock

Use the most real dependency that's practical:

1. **Real code** for everything inside the app.
2. **The shared fakes** for Redis and Reddit:
   `src/server/testing/faultHarness.ts` (`FakeRedisImpl`, `FakeRedditImpl`,
   `createFaultWorld`). They keep real state, so production modules run
   against them unmodified. Use `FaultPlan` to inject a failure, including
   `commit-then-throw` (the write landed but the response was lost), and
   `Gate` to pause a call so a competing run can go at exactly that point.
   Integration tests can use the `@devvit/test/server/vitest` harness.
3. **A mock** only to check an interaction the contract specifies, for
   example that a lock is released through `releaseOwnedRedisLock` or that a
   legacy scheduler job is cancelled.

Don't:

- Build a `vi.fn()` Redis or Reddit client that returns canned values for the
  path under test. The test then checks the mock, not the code.
- Stub a shape that differs from the installed SDK type. Match the type in
  `node_modules/@devvit/*` (cite the `.d.ts` line when it matters).
- Write a local stub when a fake is missing a method. The fake throws a
  descriptive error for a method it doesn't implement, so add the method to
  the harness, with real state, where every test can use it.

## 5. Don't assert what the contract doesn't promise

A test that pins an incidental detail breaks on every refactor and stops
giving a useful signal. Don't assert:

- **Order** when the result is a set, a hash, or a list the code doesn't sort
  on purpose. Sort both sides or compare as sets.
- **Call counts** the contract doesn't specify. "Called exactly once" belongs
  only where once is the rule, for example a notification that must not be
  sent twice.
- **Full log text.** Assert the level, `event` and `reason` that
  `docs/logging-spec.md` requires, not the wording of the message.
- **Wall-clock time.** Fix "now" or use fake timers.
- **Whole objects or snapshots** when only some fields matter. Assert those
  fields.

## 6. Prove each test can fail

- **Bug fixes:** run the new test against the commit before the fix. It must
  fail for the reason the issue gives. `docs/test-cards.md` step 5 shows how
  to do this in a temporary worktree.
- **New or changed behavior:** break the code on purpose, one change at a
  time, and run the focused tests. Useful breaks are: flip a condition,
  delete a write, return early, swallow an error, and skip a log line. Each
  break must turn at least one test red. A break that turns nothing red is a
  hole, so add or fix a test. Revert every break.
- **Mutation testing:** for code in `stryker.config.json`'s `mutate` list
  (shared code, Redis locks, the job queue), `npm run test:mutation` does this
  automatically. Scope it with `npx stryker run --mutate <file>` for a
  faster run. It takes minutes and isn't in CI, so run it when you change
  those files.
- Record the breaks in the PR's "Verification" section: each break, and the
  test that went red.

## 7. Keep the suite cheap

- While working, run only the focused file: `npx vitest run <path>`. Run
  `npm run verify` once before opening the PR.
- Keep the default reporter. Switch to verbose output only to debug a
  failure, because long output costs time and context.
- A handful of tests that each catch a real break beats many that confirm
  the code does what the code does. Don't add tests just to raise coverage.

## 8. Tests written as an independent check

When you write tests for code you didn't write, or to check a PR, start from
the issue or spec, not the implementation or its tests. Guess the interface
the way a new reader would. Where your tests and the code disagree, decide
which is wrong before changing either. That disagreement is the reason to
run the check. `docs/pr-audit.md` gives the full procedure.
