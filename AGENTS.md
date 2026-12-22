# AGENTS.md: Subscriber Goal

Subscriber Goal is a Reddit Developer Platform (Devvit Web) app. It shows subscriber-goal posts with a progress bar, creates follow-up goals automatically (AutoGoal), keeps goals highlighted, crossposts to the hub subreddit, and sends milestone notifications. It runs on thousands of subreddits, so a bug ships to all of them at once. Correctness beats brevity.

This file is the instructions for every coding agent working here (Codex, Claude Code, ChatGPT and others). `CLAUDE.md` only imports it, so put shared rules here, not in a tool-specific file. The procedures in `docs/` ([`test-cards.md`](docs/test-cards.md), [`testing.md`](docs/testing.md), [`pr-audit.md`](docs/pr-audit.md)) say what to do, not which tool to call, so any agent can follow them.

## Platform version: read this first

- This app is pinned to **Devvit 0.15.x**. The exact patch version is in `package.json`, and every `@devvit/*` package uses that same exact version. Docs and audit files say "0.15.x" so a patch bump doesn't require editing them.
- Do not upgrade, add, or remove `@devvit/*` packages, and do not run `npm audit fix --force`, unless the task explicitly asks for it.
- Develop with **Node 26**. Devvit requires **Node 24.18.0+** (and Devvit 0.15.x builds the server with `target: 'node22'` in `@devvit/start`), so keep `@types/node` on 22 and `lib`/`ecmaVersion` on `ES2023`, and don't use Node 26-only APIs in `src/server` or `src/shared`. CI runs on both Node 26 and Node 24.18.0.
- The documentation tools describe the **latest** Devvit release, which may be newer than the installed 0.15.x. If the docs describe an API, option, or behavior that the installed types in `node_modules/@devvit/*` do not have, stop and report the mismatch. Never "upgrade" the code to match the docs.

## Devvit documentation is required

Before you write or change code that touches any Devvit or Reddit capability, check the official documentation at https://developers.reddit.com/docs and follow it. That covers:

- Redis (commands, transactions, limits)
- The scheduler and cron jobs
- Triggers (install, upgrade, mod actions, post events)
- The Reddit API client (posts, highlights, flair, modmail, wiki, users)
- Settings, forms, menu actions, realtime, notifications, analytics
- `devvit.json`, permissions, and request or storage limits

How to check:

1. **Start with the [Devvit docs map](docs/devvit-docs-map.md).** Use both views for behavior changes and the area view for refactors, type or lint changes, and tests that preserve behavior. Read each applicable **Required** page once, including the **Always read** pages. Use the map to prioritize **Recommended** reading.
2. For each specific question the change raises, and for anything the map doesn't cover, use the `devvit_search` tool from the `devvit` MCP server. Ask one question per search, using API names, option names, or error text. For Redis commands, search `redis.<command>`, for example `redis.zRange`. If that tool is unavailable, read the docs index at https://developers.reddit.com/docs/llms.txt and fetch the specific `.md` pages it lists. For production logs, use the `devvit_logs` tool with both `subreddit` and `app` (`subscriber-goal`). On Windows it can fail with `spawn npx ENOENT`; then run `npx devvit logs <subreddit> subscriber-goal --since <window>` with a time limit, since it streams.
3. Confirm signatures against the installed type definitions in `node_modules/@devvit/*`. The installed types win over the docs (see "Platform version").
4. If you find a page the map should have listed, add it to the map in the same PR.

Do not rely on memory for Devvit behavior. If the docs do not answer the question, say so in the PR. Do not guess.

### Known platform limits (confirmed)

- A server request or scheduled job must finish within **30 seconds**. Any loop over posts, users, or Redis keys must be bounded and batched, and must save a cursor to resume on the next run. See **Limits and Policies** in the [Devvit FAQ](https://developers.reddit.com/docs/guides/faq).
- The scheduler allows **10 live recurring actions** per installation. `runJob()` allows up to **60 calls per minute** and **60 deliveries per minute** per installation. See [Scheduler limitations](https://developers.reddit.com/docs/capabilities/server/scheduler#limitations).
- Redis storage is capped at **5 GB** for published apps and **100 MB** for unpublished (playtest) apps. Every new key needs an expiration or a cleanup path.
- Redis transactions have a **5-second execution timeout**. Devvit Redis does not support pipelining. The [Devvit 0.15 Redis reference](https://developers.reddit.com/docs/versioned_docs/version-0.15/capabilities/server/redis) lists 20 concurrent transactions per installation by default. The [current Redis docs](https://developers.reddit.com/docs/capabilities/server/redis) list both 20 and 30, so the current concurrency cap is unresolved.
- `reddit.getPostById` is typed as `Promise<Post>` (never `undefined`). Code must still handle a post that has been deleted or removed. Wrap the call and check the post's status.

Add to this list only from the docs or from a confirmed answer by the Devvit AI assistant, with a link or date.

### Observed platform incidents

- On 2026-11-23, a Redis transaction failed with `transaction not found`. The public Redis docs do not describe this error.

## Project rules

### Redis data safety

- **Never rename, reformat, or change the value of an existing Redis key or field name.** Stored data on live subreddits must stay readable. To move a key constant, move the declaration and re-export it. Keep the string byte-for-byte identical.
- Any change to a stored data format needs a migration plus code that still reads the old format, and must survive running twice (replay-safe).
- Prefer atomic writes (`watch`/`multi`, `SET NX`) over read-then-write when two runs could overlap. Assume every scheduled job and trigger can run twice, run concurrently, or be killed halfway.

### Lookups, not scans

- **Find one user or post with a keyed lookup:** `hGet`, `hMGet`, `zScore`, or an index hash. The 0.15 docs say `hMGet` "may be disabled for your app (allowlisted feature)". Production code already calls it, and no allowlist error appeared in r/SubGoal logs on 2026-12-10, but no successful call has been confirmed (`audit/reviews/second-pass-386.md`). Prefer `hGet` in new code until a successful production path or a Devvit answer confirms availability. Never scan or read a whole collection (`zScan`, `hScan`, `hGetAll`, `zRange(0, -1)`) to find one item. Its cost grows with the community, and large subreddits store 50,000+ subscribers. A full read of the subscriber list during erasure was a critical bug (#357).
- **If no index exists, add one,** with a migration that keeps old data readable, instead of scanning.
- **Whole-collection reads belong only in maintenance jobs** that are bounded and save a cursor to resume.

### Locks, retries, timers

- Release locks only through `releaseOwnedRedisLock` (`src/server/utils/redisOwnedLock.ts`). Never `get` a lock and then `del` it: if the lock expired in between, that deletes another run's lock.
- Do not create a new hand-written lock, backoff formula, or "next run at" state machine when an existing helper or state can be reused. Search for one first and name it in the PR.
- Retries must have a cap and an exhausted state that is logged or reported. Never retry silently forever.
- Size request-scoped lock TTLs from the 30-second request budget with room for cleanup. For leases that span requests, check ownership and recovery across runs. Justify any lock or lease TTL over 2 minutes in the PR. Before shortening one, check whether another worker could start while the first worker's external operation is still unresolved.
- Treat a busy lock as normal contention. Trigger and job callers should skip or defer the work and log the outcome. Throw only when the work cannot safely be deferred.

### Silent failures (from the silent-error audit, #234)

- **Cron rule: nothing repeats silently.** Every action a repeating scheduled job performs must have both a command-line output and error handling. Log an `info` line when it acts, a `warn`/`error` line when it fails (caught, so later actions still run), and an `info` line with a `reason` when it's skipped. A failure that recurs across runs carries a repeat count and first-seen time. Each run prints one summary line, which also shows the job ran at all.
- **Confirmation rule.** A workflow moves to its next step, or ends something permanently (retire a post, cancel a successor, finish onboarding), only when every relevant source has positively confirmed it. A failed, empty, stale or uncertain answer from any source defers and logs. Never treat one source's silence as "done" or "gone".
- **Error shapes.** Before code decides from an error whether to retry, defer or end something for good, check [`audit/error-shapes.md`](audit/error-shapes.md). It lists the error messages the app has actually seen in production and what each means; the Devvit docs don't define them. Match the real shapes, not guessed ones, and add any new production shape to that file in the same PR.
- **No untracked jobs.** Every scheduled job running for an installation must be one the current code knows about. Adding, renaming or removing a scheduler task or a `runJob` name needs a step that finds and cancels the old jobs (`scheduler.listJobs()` / `scheduler.cancelJob()`). Recurring jobs created in code survive upgrades until cancelled. The list of jobs the code expects, and the known legacy names, is in [`audit/scheduled-jobs.md`](audit/scheduled-jobs.md). Update it in the same PR.
- Every location that passes data (client requests, Reddit API calls, Redis reads, writes and transactions, triggers, scheduler entries, job queues, realtime, parsing) must print an error to `devvit logs` when it fails, through `logDiagnostic` (`src/shared/diagnostics.ts`). Follow [`docs/logging-spec.md`](docs/logging-spec.md) for levels, context fields, the `devvit logs` budget, cron runs (`startCronRun`) and `diagnostic-allow-silent` markers.
- The audit's working files are in `audit/` (see `audit/README.md`). Run `npm run audit:validate` after changing them.

### Code size and structure

- Reuse before you write: search `src/` for an existing helper before adding a new one.
- There is no hard file-size limit. `npm run verify` (and CI) prints a warning for each changed source file over 750 lines. Treat it as a prompt to consider a split, not a requirement: put new code where it reads best. Splitting files by length is left to a later refactoring sweep.
- Keep new functions under about 80 lines. Split long flows into named steps.
- Don't make style-only rewrites of code you weren't asked to change.
- Don't add entries to `eslint-suppressions.json`; split the function instead. Run `npx eslint ./src --prune-suppressions` in refactor PRs to remove fixed violations.

### Behavior policies (intended, do not "fix")

- After a moderator unhighlights the canonical goal, the app highlights it again (since commit `d70b036`).
- Reconciliation keeps one app-managed highlight. It prefers the newest unfinished goal, then the newest goal in its 24-hour completion window, then the newest Tiny or Action Button post. The completion window extends by 30 minutes when AutoGoal is enabled and no successor is mapped. Other app-managed highlights are removed after verification, including app posts manually pinned by a moderator. When capacity is full, repair can free one app-managed slot before pinning and attempts to restore it if verification fails. Moderator-owned posts and ambiguous posts are preserved.
- Removed or spam-filtered goal posts are reversible (they may be approved later). Author-deleted posts are permanent.

## Commands

| Purpose                   | Command                 |
| ------------------------- | ----------------------- |
| Install                   | `npm ci`                |
| Unit tests                | `npm run test:unit`     |
| Unit tests in CI          | `npm run test:coverage` |
| Lint (CI runs this)       | `npm run lint:ci`       |
| Required pre-PR check     | `npm run verify`        |
| Local checks and auto-fix | `npm run check`         |
| Build                     | `npm run build`         |
| Playtest                  | `npm run dev`           |
| Mutation tests (local)    | `npm run test:mutation` |

- Run `npm run verify` before opening a PR. It runs the same checks as CI without rewriting tracked files.
- After local verification and a successful push, report completion without checking or waiting for GitHub CI. This applies to PR creation and updates.
- Check GitHub CI only when the user explicitly asks you to merge. At the start of that task, check the current PR head once with `gh pr checks <PR>`. If all checks have passed, proceed with the authorized merge. If any checks have failed, report that and leave the PR open. If none are listed, wait 20 seconds for GitHub to register them and check once more; if there are still none, report that and leave the PR open.
- If checks are listed and pending at that initial merge check, use one silent watch. Allow up to 10 minutes if the tool supports a timeout.

  - Bash: `gh pr checks <PR> --watch --fail-fast > /dev/null 2>&1; echo "ci_exit=$?"`
  - PowerShell: `gh pr checks <PR> --watch --fail-fast *> $null; "ci_exit=$LASTEXITCODE"`

  A `ci_exit=0` result means the checks passed. Confirm the PR head is still the checked commit before merging. For a nonzero result or an interrupted watch, inspect the status once. If the checks have yet to pass, report the blocker and leave the PR open. Avoid repeated status queries.

- Run `npm run test:mutation` locally for mutation analysis of shared code, Redis locks, and the job queue modules using their unit suites. It takes several minutes and is outside CI. The JSON report is written to `reports/mutation/mutation.json`.
- `npm run check` **rewrites files**: it runs `eslint --fix` and `prettier --write .`. Commit only formatting changes to files your task touched. Discard formatting changes to unrelated files.
- Never run `npm run deploy` or `npm run launch`. Never run `devvit upload` or `devvit publish`.
- Regenerate `package-lock.json` only when dependencies change, and confirm the diff has no unrelated changes (an older npm once dropped `libc` fields from it).

### Temporary workspaces

Keep temporary worktrees and files together **outside OneDrive**. On Windows use
`%USERPROFILE%\AppData\Local\Subscriber-Goal\work`. On other systems use
`${XDG_CACHE_HOME:-$HOME/.cache}/Subscriber-Goal/work`. Verify the resolved
root is outside synced folders and the repository. If the sandbox blocks that
location, request access. Never fall back to the app, its parent or a synced Desktop.

Use one unique task directory per PR, issue, card or experiment. For example,
in PowerShell 7, replace `audit-123` with the task name and check the path before creation.

```powershell
$workRoot = Join-Path $env:USERPROFILE 'AppData\Local\Subscriber-Goal\work'
$task = Join-Path $workRoot ("audit-123-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
$headTree = Join-Path $task 'head'
$baseTree = Join-Path $task 'base'
$artifacts = Join-Path $task 'artifacts'
New-Item -ItemType Directory -Path $artifacts -ErrorAction Stop | Out-Null
```

- Use absolute paths for `git worktree add`. Put the working checkout in `head`, any comparison checkout in `base`, and logs, snapshots, probes, scratch scripts and benchmark results in `artifacts`. Run builds and tests inside the task checkout. Keep requested deliverables where the user asked for them.
- Prefer an independent `npm ci` in a fresh checkout. For matching manifests, lockfiles and runtime, a task may reference an existing compatible `node_modules` via a junction or symlink for read-only use. Record the link and target. Redirect tool caches outside shared dependencies. Use an isolated install for dependency changes or tools that write there. Never run an install, prune, clean or recursive delete through a shared link.

#### Safe worktree cleanup

1. On completion or interruption, stop task-owned processes. Check `git worktree list --porcelain`, `git status --short --branch --untracked-files=all` and ignored files in each checkout. Preserve unsaved work, unpushed commits and unique evidence. Keep resumable work and report its path. Recheck retained worktrees when their PR merges or closes.
2. Before **any** removal, including `git worktree remove`, verify the exact registered path belongs to this task and lies under the resolved workspace root. Inspect the path, its ancestors and contents for junctions, symlinks and other reparse points without following them. Git status can hide an ignored `node_modules` link.
3. For a verified task-owned Windows junction, confirm the link path, type and expected target with `Get-Item -Force -LiteralPath $link`, then detach **only the junction** with `[System.IO.Directory]::Delete($link, $false)`. For a symlink, unlink only the link. Verify the link is gone and the target is intact. Stop and report unexpected links, mismatched paths or failed checks. Never recurse through a link or delete its target.
4. From outside the checkout, remove each clean, disposable worktree with `git worktree remove -- "<absolute-path>"`. Never force removal or recursively delete the task root as a shortcut. Remove only verified disposable artifacts and empty task directories. Confirm the result with `git worktree list` and report anything retained. Leave the owner's dependencies, coverage, stashes and unrelated worktrees alone.

### Keep local main current

The **main checkout** is the folder that has `main` checked out (`git worktree list` shows it). The repository owner edits there and expects it to match `origin/main`.

- **After every PR merge,** bring the main checkout up to date. A merge task isn't finished until this is done.

  1. `git fetch origin`
  2. `git status --short --branch`, to find uncommitted files and commits that aren't on `origin/main`.
  3. `git pull --ff-only`
  4. `npm ci`, if the pull changed `package.json` or `package-lock.json`.
  5. Confirm that `git rev-parse HEAD` and `git rev-parse origin/main` print the same commit.

- **Before starting work,** fetch and compare the same way. If local `main` is behind, update it first. Create new branches from `origin/main`, never from a local `main` you haven't checked. Test-card runs don't change the main checkout ([`docs/test-cards.md`](docs/test-cards.md)): they report that it is behind instead of updating it.
- **Always tell the user in chat about unsaved work in the main checkout:** name the modified, staged and untracked files, and any commits that were never pushed. Do this even when the pull succeeds. If there are none, say local `main` matches `origin/main`.
- **Never discard that work to make the pull succeed.** Don't reset, stash, clean, overwrite, commit or push it unless the user asks. If the pull is refused, or another branch is checked out there, leave the folder as it is, say that local `main` is still behind and why, and ask what to do.

## Tests

- Every bug fix adds a test that fails before the fix.
- Every new scheduled job, retry, or lock gets tests for: running twice, two concurrent runs, a failure partway through, and a retry after that failure.
- Don't weaken, skip, or delete an existing test to make a change pass. If a test's expectation is wrong, explain why in the PR.
- Design tests by [`docs/testing.md`](docs/testing.md): propose a test plan from the issue before writing tests, give each test a case where the behavior should happen and one where it must not, use the fakes in `src/server/testing/faultHarness.ts` instead of hand-built Redis or Reddit mocks, and show that each new test fails when the code is broken.

## Issues

- Every issue uses the project issue template in [`audit/issue-template.md`](audit/issue-template.md): its nine numbered sections, from "Current Implementation" to "Criticality and Implementation Cost". [#231](https://github.com/Alan-Foster/Subscriber-Goal/issues/231) is an example.
- This applies to issues written by hand or by an agent, issues split from another issue or a review, and issues made from audit records.
- On GitHub, the **Issue** template (`.github/ISSUE_TEMPLATE/issue.md`) pre-fills these sections. When filing with `gh issue create`, write the body in the same sections.
- **Exception:** test cards keep their own template (`.github/ISSUE_TEMPLATE/test-card.md`, worked through `docs/test-cards.md`).
- Check the code before filing. Cite the verified code path or commit, and flag unverified assumptions.

## Pull requests

Every PR description includes the following sections. GitHub pre-fills them from [`.github/pull_request_template.md`](.github/pull_request_template.md); PRs opened with `gh pr create` use the same sections.

1. **What changed and why**, linking the issue.
2. **Docs consulted**: the Devvit doc pages (URLs, the 0.15 versions where they exist) behind each platform API used or changed, or "No Devvit APIs touched". List every MCP tool you used: each `devvit_search` query with what it answered, and each `devvit_logs` pull (subreddit, window, what it showed). Say "No MCP tools used" when none were.
3. **Data compatibility**: any Redis key, field, or stored format added or changed, and how old data is handled.
4. **Verification**: the result of `npm run verify` and any additional checks you ran.

## Review guidelines

An independent audit of a PR, by a different session or model from the one that wrote it, follows [`docs/pr-audit.md`](docs/pr-audit.md) (including the required `.claude/agents/silent-failure-hunter.md` and `.claude/agents/pr-test-analyzer.md` diff passes). When reviewing a PR in this repository, flag:

- A Devvit or Reddit API used or changed without a docs link in the PR, or used in a way that contradicts the docs or the installed 0.15.x types.
- A loop or job that could exceed the 30-second limit or is not bounded and batched.
- A new Redis key without an expiration or cleanup path, or any change to an existing key's string.
- A read-then-write on shared Redis state where concurrent or repeated runs could corrupt it.
- A scan or whole-collection read (`zScan`, `hScan`, `hGetAll`, `zRange(0, -1)`) used to find one user or post instead of a keyed lookup.
- A lock released without `releaseOwnedRedisLock`, or a new hand-written lock, backoff, or timer state where an existing one could be used.
- When a PR touches a workflow or updates applicable platform guidance, check existing locks and leases in the affected workflows against the execution budget. Trace acquisition, renewal, release, and contention. Flag TTLs over 2 minutes without a justification and record existing findings for follow-up.
- A retry without a cap or an exhausted state.
- A scheduled-job action that doesn't log when it acts, fails or is skipped, or a recurring failure with no repeat count (cron rule).
- A step that advances, or ends something permanently, on a single source's answer or on a failed, empty or uncertain lookup (confirmation rule).
- A scheduler task or `runJob` name added, renamed or removed without a step that cancels the old jobs (no untracked jobs).
- A new data handoff (Reddit call, Redis write or transaction, route, trigger, job) whose failure prints nothing to `devvit logs`.
- An audit ledger cell changed from `●` (`logged`) to `○` (`partial`/`silent`), or from `🟩` (`covered`) to `🟨` (`partial`/`no_test`), without an explanation and supporting record or acceptance.
- New duplicate logic when an existing helper already does the job.
- Missing tests for the cases listed under "Tests".
- Tests that would still pass if the change were broken or reverted, mocks that only test themselves, or assertions on details the contract doesn't promise (`docs/testing.md`).
- Changes to the intended policies above, unless the linked issue asks for them.
