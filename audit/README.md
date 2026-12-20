# Silent-error audit

Working files for the silent-error audit (tracking issue #234). The audit checks
every inspection area of the Silent Error Assessment Framework against every
workflow path, and makes every failure point print an error to `devvit logs`.

## Files

| File                                  | What it holds                                                                                         | Written by                |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------- |
| `checklist.json`                      | The 114 inspection areas, their sections, and who owns them (`sweep` or `workflow`)                   | #235                      |
| `scope.json`                          | The 8 code categories and their file patterns. Every source file maps to exactly one category         | #235                      |
| `paths.json`                          | Workflow paths, the grid's columns, each step tagged with its handoff type                            | #236                      |
| `ledger/<pathId>.json`                | One file per path: `{ "path": "<id>", "cells": { "<area id>": cell } }`. A missing cell is unreviewed | sweep and workflow issues |
| `records/<id>.json`                   | Problems, test gaps and log gaps (`records/schema.json`)                                              | all audit issues          |
| `records/<id>.md`, `records/index.md` | AI-ready exports that follow `issue-template.md`                                                      | `npm run audit:records`   |
| `grid*.svg`, `summary.md`             | The coverage grids and counts                                                                         | `npm run audit:grid`      |
| `issue-template.md`                   | The project-wide issue template (AGENTS.md "Issues"), also used for records                           | #235                      |
| `recheck-2026-12-20.md`               | Verdict for each problem record: cleared or still open                                                | #234                      |
| `crosswalk-pilot.md`                  | Code location ↔ audit cells ↔ issue, for #225, #226 and R-W6-01, with one test card each              | pilot                     |

## Cell format

```json
{
  "tests": "no_test",
  "problem": "none",
  "output": "silent",
  "records": ["R-S9-04"],
  "by": "S9",
  "test": "optional: names of tests that fail when the fault is injected",
  "note": "required when tests is not_relevant",
  "evidence": "required when output is logged: file:line of the logDiagnostic call"
}
```

- `tests`: `unreviewed` (white), `not_relevant` (gray), `no_test` (yellow),
  `partial` (blue: at least one relevant test, not every case), `covered`
  (green: all relevant tests exist and fail when the fault is injected).
- `problem`: `none`, `suspected` (orange corner), `confirmed` (red corner).
- `output`: `logged` (●), `partial` (◐), `silent` (○). Gray cells have none.
- `by`: the owning issue key. Pattern-based sections (3, 5, 7, 8, 9, 12)
  belong to `S<section>`; flow-based sections belong to `W<category>`. #236 may
  pre-fill gray cells with `by: "F2"`.

## Commands

- `npm run audit:validate`: checks everything above (also part of `npm run verify`).
- `npm run audit:grid`: regenerates the grids and `summary.md`.
- `npm run audit:records`: regenerates the record exports.

Work one path or sub-task per session, commit the ledger and records, and never
mark a cell you didn't check.

## Evidence gate

See [the 16A review](sweep-16a.md) for the baseline and issue owners.
`npm run audit:validate` verifies structure, mappings, generated outputs,
the blocking workflow step and the exact [open evidence list](outstanding.txt).
PR CI compares each path, reason and owner/area pair against the merge
commit's first parent. It permits removing gaps. Adding or moving one
fails even if totals fall. The first PR pins the inventory digest from
the 16A review. Later PRs use the file from that parent.

Run `npm run audit:validate -- --final` for every unresolved cell. This
command exits nonzero while any finding remains. Local success still needs
independent caller review, approval checks and production observation.

- Cite a literal `src/...test.ts: test title` or TSX equivalent in
  `test`. At least one named test must be declared in a file listed in
  the path's `tests`. Use a semicolon between references.
  The gate checks every declaration independently of caller coverage.
  Losing a helper test adds a `reference` finding even when the caller
  gap was already open. It recognizes literal Vitest titles including
  `each` and `for`, excluding tests under explicitly skipped suites.
  Reviewers must prove the test reaches the caller, fails on the fault
  and checks durable outcomes.
- Supply `rationale` for incidental partials. Scheduled and indirect work,
  records, problems, storage, transitions, scheduling, Redis, serialization
  and other `dataLossRisk: true` cells need full proof or a named partial
  test with a specific `limitation` and `acceptance` linking the maintainer's
  GitHub issue or PR comment. Verify the decision covers this exact cell.
  The gate checks link syntax only.
- Cite a nonblank source line in `evidence` for logged and partial
  output. Explain the compensating diagnostic in `compensation` for
  partial output. Confirm the cited line still reports the failure. A
  missing file fails CI. A cited line that is now blank or past the end
  of its file blocks `--final` only, because any edit above it can move
  it. Never use an exception for a missing test, unreviewed cell or
  silent output.
- After repairs regenerate records and grids, then run
  `node audit/scripts/validate.mjs --report` and review its output before
  replacing `audit/outstanding.txt` in UTF-8. Keep the empty file at zero.
  Check removed paths, retired code and changed relevance individually.
