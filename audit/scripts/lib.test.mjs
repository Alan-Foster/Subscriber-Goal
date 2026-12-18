import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

import { load } from "js-yaml";

import { describe, expect, it } from "vitest";
import {
  loadAudit,
  expandBraces,
  globToRegExp,
  mapFilesToCategories,
  validateAudit,
} from "./lib.mjs";
import { renderGridSvg, renderSummary } from "./grid.mjs";
import { renderRecord, renderRecordIndex } from "./records.mjs";

const checklist = {
  sections: [
    { id: 7, title: "Async", owner: "sweep" },
    { id: 13, title: "Observability", owner: "workflow" },
  ],
  areas: [
    {
      id: "7.08",
      section: 7,
      title: "Retry mechanisms",
      definition: "d",
      owner: "sweep",
    },
    {
      id: "13.06",
      section: 13,
      title: "Success-only logging",
      definition: "d",
      owner: "workflow",
    },
  ],
  characteristics: [],
};
const scope = {
  root: "src",
  excluded: ["**/*.test.ts"],
  categories: [
    { id: 1, title: "Loading", yieldsTo: [2], selectors: ["client/**"] },
    {
      id: 2,
      title: "Actions",
      yieldsTo: [],
      selectors: ["client/app/{Join,Leave}.tsx"],
    },
    {
      id: 8,
      title: "Infra",
      yieldsTo: [],
      selectors: ["server/{index,types}.ts"],
    },
  ],
};
const path = {
  id: "C2-join",
  category: 2,
  title: "Join",
  entry: "click",
  outcome: "Redis write",
  steps: [{ at: "src/client/app/Join.tsx:10", handoff: "client_request" }],
};
const problem = {
  id: "R-W2-01",
  type: "problem",
  confidence: "suspected",
  title: "t",
  current: "c",
  location: "src/client/app/Join.tsx:10",
  areas: ["13.06"],
  paths: ["C2-join"],
  evidence: "e",
  investigate: ["i"],
  criticality: { score: 6, why: "w" },
};
const logGap = {
  ...problem,
  id: "R-W2-02",
  type: "log_gap",
  confidence: undefined,
};
delete logGap.confidence;

function fixture(overrides = {}) {
  return {
    checklist,
    scope,
    paths: [path],
    ledgers: [
      {
        file: "audit/ledger/C2-join.json",
        path: "C2-join",
        cells: {
          13.06: {
            tests: "no_test",
            problem: "suspected",
            output: "silent",
            records: ["R-W2-01", "R-W2-02"],
            by: "W2",
          },
        },
      },
    ],
    records: [problem, logGap],
    ...overrides,
  };
}
const files = ["client/app/Join.tsx", "client/app/Main.tsx", "server/index.ts"];
const existing = new Set(["src/client/app/Join.tsx", "src/server/index.ts"]);
const run = (audit, fileList = files) =>
  validateAudit(audit, { files: fileList, fileExists: (f) => existing.has(f) })
    .errors;
const withCell = (cell) =>
  fixture({
    ledgers: [
      {
        file: "audit/ledger/C2-join.json",
        path: "C2-join",
        cells: { 13.06: cell },
      },
    ],
  });

describe("globs", () => {
  it("expands nested braces", () => {
    expect(expandBraces("a/{b,c{d,e}}.ts")).toEqual([
      "a/b.ts",
      "a/cd.ts",
      "a/ce.ts",
    ]);
  });
  it("matches * within a segment and ** across segments", () => {
    expect(
      globToRegExp("server/core/onboarding*.ts").test(
        "server/core/onboardingState.ts",
      ),
    ).toBe(true);
    expect(
      globToRegExp("server/core/onboarding*.ts").test(
        "server/core/x/onboarding.ts",
      ),
    ).toBe(false);
    expect(globToRegExp("client/**").test("client/a/b/c.tsx")).toBe(true);
    expect(globToRegExp("**/*.test.ts").test("a.test.ts")).toBe(true);
    expect(globToRegExp("**/*.test.ts").test("x/y/a.test.ts")).toBe(true);
  });
});

describe("scope mapping", () => {
  it("resolves overlaps with yieldsTo and skips excluded files", () => {
    const result = mapFilesToCategories(scope, [
      ...files,
      "client/app/Join.test.ts",
    ]);
    expect(result.assigned.get("client/app/Join.tsx")).toBe(2);
    expect(result.assigned.get("client/app/Main.tsx")).toBe(1);
    expect(result.assigned.has("client/app/Join.test.ts")).toBe(false);
    expect(result.conflicts).toEqual([]);
  });
  it("reports unmapped and double-mapped files", () => {
    const broken = {
      ...scope,
      categories: [
        ...scope.categories,
        { id: 9, title: "Dup", yieldsTo: [], selectors: ["server/index.ts"] },
      ],
    };
    const errors = run(fixture({ scope: broken }), [...files, "shared/new.ts"]);
    expect(errors).toContain(
      "scope.json: src/shared/new.ts is not mapped to a category",
    );
    expect(errors).toContain(
      "scope.json: src/server/index.ts is mapped to categories 8, 9",
    );
  });
});

describe("validateAudit", () => {
  it("accepts a consistent audit", () => {
    expect(run(fixture())).toEqual([]);
  });
  it("requires a test name for covered cells", () => {
    expect(
      run(
        withCell({
          tests: "covered",
          problem: "none",
          output: "logged",
          evidence: "src/server/index.ts:1",
          by: "W2",
        }),
      ),
    ).toContain(
      'ledger C2-join 13.06: covered needs the failing "test" name(s)',
    );
  });
  it("requires a note and no dot for not_relevant cells, and allows F2 to pre-fill them", () => {
    const errors = run(
      withCell({ tests: "not_relevant", output: "silent", by: "F2" }),
    );
    expect(errors).toContain(
      'ledger C2-join 13.06: not_relevant needs a "note"',
    );
    expect(errors).toContain(
      "ledger C2-join 13.06: not_relevant cells have no output dot",
    );
    expect(errors.some((e) => e.includes("is owned by"))).toBe(false);
  });
  it("requires a problem record behind a badge and a log_gap behind a hollow dot", () => {
    const errors = run(
      withCell({
        tests: "no_test",
        problem: "confirmed",
        output: "partial",
        records: [],
        by: "W2",
      }),
    );
    expect(errors).toContain(
      "ledger C2-join 13.06: a confirmed badge needs a problem record",
    );
    expect(errors).toContain(
      "ledger C2-join 13.06: a partial dot needs a log_gap record",
    );
  });
  it("requires file:line evidence for logged cells", () => {
    expect(
      run(
        withCell({
          tests: "no_test",
          problem: "none",
          output: "logged",
          evidence: "src/missing.ts:3",
          by: "W2",
        }),
      ),
    ).toContain(
      'ledger C2-join 13.06: evidence file "src/missing.ts:3" does not exist',
    );
  });
  it("enforces cell ownership", () => {
    expect(
      run(
        withCell({
          tests: "no_test",
          problem: "none",
          output: "logged",
          evidence: "src/server/index.ts:1",
          by: "S7",
        }),
      ),
    ).toContain('ledger C2-join 13.06: cell is owned by W2 but "by" is "S7"');
  });
  it("validates record fields, criticality and location files", () => {
    const bad = {
      ...problem,
      id: "R-W2-03",
      criticality: { score: 11 },
      location: "nowhere",
      confidence: "maybe",
    };
    const errors = run(fixture({ records: [problem, logGap, bad] }));
    expect(errors).toContain(
      "R-W2-03: criticality.score must be an integer from 1 to 10",
    );
    expect(errors).toContain(
      "R-W2-03: criticality.why must give a one-sentence reason",
    );
    expect(errors).toContain(
      "R-W2-03: location must name at least one repository file",
    );
    expect(errors).toContain(
      "R-W2-03: problem confidence must be one of suspected, confirmed, question",
    );
  });
  it("requires each mapped record to be referenced by its reviewed cells", () => {
    const errors = run(
      withCell({
        tests: "no_test",
        problem: "suspected",
        output: "silent",
        records: ["R-W2-02"],
        by: "W2",
      }),
    );
    expect(errors).toContain(
      "R-W2-01: cell C2-join 13.06 does not reference this record",
    );
  });
  it("requires a ledger file and known handoff types for every path", () => {
    const badPath = {
      ...path,
      steps: [{ at: "src/client/app/Join.tsx:1", handoff: "magic" }],
    };
    const errors = run(fixture({ paths: [badPath], ledgers: [] }));
    expect(errors).toContain(
      'paths.json C2-join: step "src/client/app/Join.tsx:1" has unknown handoff "magic"',
    );
    expect(errors).toContain(
      "paths.json C2-join: no ledger file audit/ledger/C2-join.json",
    );
  });
});

describe("path steps and record mapping", () => {
  const readText = (file) =>
    file === "src/client/app/Join.tsx" ? "export function JoinButton() {}" : "";
  const runWithText = (audit) =>
    validateAudit(audit, {
      files,
      fileExists: (f) => existing.has(f),
      readText,
    }).errors;

  it("checks that each step's symbol exists in its file", () => {
    const steps = [
      { at: "src/client/app/Join.tsx:JoinButton", handoff: "client_request" },
      { at: "src/client/app/Join.tsx:Missing", handoff: "client_request" },
    ];
    const errors = runWithText(fixture({ paths: [{ ...path, steps }] }));
    expect(errors).toContain(
      'paths.json C2-join: symbol "Missing" not found in src/client/app/Join.tsx',
    );
    expect(errors.some((e) => e.includes('"JoinButton"'))).toBe(false);
  });
  it("reports missing test files on a path", () => {
    const errors = run(
      fixture({ paths: [{ ...path, tests: ["src/nope.test.ts"] }] }),
    );
    expect(errors).toContain(
      'paths.json C2-join: test file "src/nope.test.ts" does not exist',
    );
  });
  it("doesn't require a gray cell to reference a record mapped to its path", () => {
    const errors = run(
      withCell({
        tests: "not_relevant",
        problem: "none",
        output: null,
        by: "F2",
        note: "n/a",
      }),
    );
    expect(errors).toEqual([]);
  });
});

describe("rendering", () => {
  it("draws the grid layers and summary", () => {
    const audit = fixture();
    const svg = renderGridSvg(audit, "combined");
    expect(svg).toContain("<svg");
    expect(svg).toContain("C2 C2-join");
    expect(svg).toContain('fill="#f08c00"');
    expect(renderGridSvg(audit, "tests")).not.toContain('fill="#f08c00"');
    const summary = renderSummary(audit);
    expect(summary).toContain("| no_test | 1 |");
    expect(summary).toContain("| silent | 1 |");
  });
  it("exports records with the template headings and flags empty sections", () => {
    const markdown = renderRecord(problem);
    expect(markdown).toContain("## 1. Current Implementation");
    expect(markdown).toContain("## 9. Criticality and Implementation Cost");
    expect(markdown).toContain("_Not yet investigated._");
    expect(renderRecordIndex([logGap, problem])).toContain(
      "| [R-W2-01](R-W2-01.md) | problem (suspected) | 6 | t |",
    );
  });
});
const workflow = ".github/workflows/test.yml";
const script = "audit/scripts/validate.mjs";
const caller = "src/client/app/Join.test.tsx";
const named = caller + ": reports failed delivery";

function repository({ onTestFinished }) {
  const dir = mkdtempSync(join(tmpdir(), "audit-463-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  for (const sub of [
    "src/client/app",
    "audit/ledger",
    "audit/records",
    ".github/workflows",
  ])
    mkdirSync(join(dir, sub), { recursive: true });
  const write = (file, data) =>
    writeFileSync(
      join(dir, file),
      typeof data === "string" ? data : JSON.stringify(data),
    );
  const git = (...args) => execFileSync("git", args, { cwd: dir });
  git("init", "-q");
  write("audit/outstanding.txt", "");
  git("config", "core.autocrlf", "false");
  write(workflow, readFileSync(workflow, "utf8"));
  write("package.json", {
    scripts: {
      "audit:validate": JSON.parse(readFileSync("package.json", "utf8"))
        .scripts["audit:validate"],
      "test:coverage": JSON.parse(readFileSync("package.json", "utf8")).scripts[
        "test:coverage"
      ],
    },
  });
  write(
    "src/client/app/Join.tsx",
    "export function deliver() { throw Error() }",
  );
  write(
    caller,
    `import {deliver} from "./Join";
it("reports failed delivery", () => expect(deliver).toThrow());`,
  );
  git("add", "src");
  write("audit/scope.json", scope);
  write("audit/checklist.json", checklist);
  const scheduled = {
    ...path,
    entry: "cron",
    tests: [caller],
    steps: [
      { at: "src/client/app/Join.tsx:deliver", handoff: "scheduled_action" },
    ],
  };
  const other = {
    ...scheduled,
    id: "C2-preview",
    entry: "click",
    steps: [{ ...scheduled.steps[0], handoff: "internal" }],
  };
  write("audit/paths.json", [scheduled, other]);
  const required = {
    tests: "covered",
    test: named,
    by: "W2",
    problem: "suspected",
    records: [problem.id, logGap.id],
    output: "partial",
    compensation: "Delivery summary identifies the failure",
    evidence: "src/client/app/Join.tsx:1",
  };
  const partial = {
    tests: "partial",
    by: "W2",
    problem: "none",
    output: "logged",
    evidence: required.evidence,
    test: named,
    rationale: "Only the cosmetic label variant is missing",
  };
  const save = () => {
    for (const [item, cell] of [
      [scheduled, required],
      [other, partial],
    ])
      write("audit/ledger/" + item.id + ".json", {
        path: item.id,
        cells: {
          7.08: { tests: "not_relevant", by: "F2", note: "No retry" },
          13.06: cell,
        },
      });
    const audit = loadAudit(dir);
    for (const [name, layer] of [
      ["grid", "combined"],
      ["grid-tests", "tests"],
      ["grid-problems", "problems"],
      ["grid-logging", "logging"],
    ])
      write("audit/" + name + ".svg", renderGridSvg(audit, layer));
    write("audit/summary.md", renderSummary(audit));
    for (const record of audit.records)
      write("audit/records/" + record.id + ".md", renderRecord(record));
    write("audit/records/index.md", renderRecordIndex(audit.records));
  };
  for (const record of [problem, logGap])
    write("audit/records/" + record.id + ".json", record);
  save();
  const check = (...args) =>
    spawnSync(process.execPath, [resolve(script), ...args], {
      cwd: dir,
      env: { ...process.env, AUDIT_BASE: "" },
      encoding: "utf8",
    });
  return { dir, check, required, partial, save, write, git };
}

it("runs the blocking audit command with named caller proof", (ctx) => {
  const { dir, check } = repository(ctx);
  const steps = load(readFileSync(workflow, "utf8")).jobs.test.steps;
  expect(steps).toContainEqual(
    expect.objectContaining({
      run: "npm run audit:validate",
      env: {
        AUDIT_BASE:
          "${{ github.event_name == 'pull_request' && 'HEAD^1' || '' }}",
      },
    }),
  );
  expect(
    JSON.parse(readFileSync("package.json", "utf8")).scripts["audit:validate"],
  ).toBe("node " + script);
  const audit = loadAudit(dir);
  expect(
    audit.ledgers.find((l) => l.path === path.id).cells["13.06"].test,
  ).toBe(named);
  const result = check();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("2 paths, 2 records");
});
function rejects(repo, reason, ...args) {
  const result = repo.check(...args);
  expect(result.status, result.stdout).toBe(1);
  expect(result.stderr).toContain(reason);
}

it.for([
  ["no_test", { tests: "no_test" }],
  ["unreviewed", { tests: "unreviewed" }],
  ["silent", { output: "silent" }],
  [
    "caller",
    { test: "src/client/app/Helper.test.tsx: reports failed delivery" },
  ],
  ["caller", { test: caller + ": made up test" }],
  ["caller", { test: "badge only" }],
  ["compensation", { compensation: " " }],
  ["mandatory", { tests: "partial", rationale: "only a helper" }],
  [
    "mandatory",
    { tests: "partial", limitation: "no timeout", acceptance: "yes" },
  ],
  ["reference", { test: named + "; " + caller + ": made up test" }],
  ["evidence", { evidence: "src/client/app/Gone.tsx:1" }],
  ["evidence", { evidence: "see the handler" }],
])("rejects %s at the scheduled cell (%j)", ([reason, change], ctx) => {
  const repo = repository(ctx);
  repo.write(
    "src/client/app/Helper.test.tsx",
    readFileSync(join(repo.dir, caller), "utf8"),
  );
  Object.assign(repo.required, change);
  repo.save();
  rejects(repo, "C2-join 13.06: " + reason);
});
it("accepts a second reference that names a real helper test", (ctx) => {
  const repo = repository(ctx);
  const helper = "src/client/app/Helper.test.tsx";
  repo.write(helper, readFileSync(join(repo.dir, caller), "utf8"));
  repo.required.test = named + "; " + helper + ": reports failed delivery";
  repo.save();
  expect(repo.check("--final").status).toBe(0);
});
it.for([
  ["blank", "export function deliver() {\n\n throw Error() }"],
  ["past the end", "export function deliver() { throw Error() }"],
])("lets a source edit leave the cited line %s until final", ([, src], ctx) => {
  const repo = repository(ctx);
  const source = "src/client/app/Join.tsx";
  repo.write(source, "export function deliver() {\n  throw Error();\n}");
  repo.required.evidence = repo.partial.evidence = source + ":2";
  repo.save();
  expect(repo.check("--final").status).toBe(0);
  repo.write(source, src);
  const result = repo.check();
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("0 outstanding findings and 2 moved");
  rejects(repo, "C2-join 13.06: line", "--final");
});
it("fails when the base commit cannot be read", (ctx) => {
  const repo = repository(ctx);
  const result = spawnSync(process.execPath, [resolve(script)], {
    cwd: repo.dir,
    encoding: "utf8",
    env: { ...process.env, AUDIT_BASE: "HEAD^1" },
  });
  expect(result.status).not.toBe(0);
});
it("requires a reason for a nonmandatory partial", (ctx) => {
  const repo = repository(ctx);
  delete repo.partial.rationale;
  repo.save();
  rejects(repo, "C2-preview 13.06: rationale");
});
it("detects an orphan even with an existing record location", (ctx) => {
  const repo = repository(ctx);
  repo.write("audit/records/R-W2-03.json", {
    ...problem,
    id: "R-W2-03",
    paths: [],
  });
  repo.save();
  rejects(repo, "R-W2-03: orphan");
});
it("still rejects an unmapped tracked source", (ctx) => {
  const repo = repository(ctx);
  repo.write("src/unmapped.ts", "export {}");
  repo.git("add", "src");
  rejects(repo, "src/unmapped.ts is not mapped");
});
it.for([
  "audit/summary.md",
  "audit/grid.svg",
  "audit/records/R-W2-01.md",
  workflow,
])("detects drift in %s", (file, ctx) => {
  const repo = repository(ctx);
  repo.write(file, "");
  rejects(repo, file);
});
it("requires a runnable test and restores proof on replay", (ctx) => {
  const repo = repository(ctx);
  const before = readFileSync(join(repo.dir, caller), "utf8");
  repo.write(caller, "// " + before.replaceAll("\n", " "));
  rejects(repo, "C2-join 13.06: caller");
  repo.write(caller, before);
  expect(repo.check().status).toBe(0);
});
it.concurrent.for([1, 2])("isolates simultaneous runs %i", async (_, ctx) => {
  const repo = repository(ctx);
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const result = await promisify(execFile)(
    process.execPath,
    [resolve(script)],
    { cwd: repo.dir },
  );
  expect(result.stdout).toContain("2 paths, 2 records");
});

it(
  "keeps unsupported proof red at final sign-off and rejects moving a gap in CI",
  { timeout: 30000 },
  (ctx) => {
    const repo = repository(ctx);
    const report = () => {
      const result = repo.check("--report");
      expect(result.status, result.stderr).toBe(0);
      repo.write("audit/outstanding.txt", result.stdout);
    };
    delete repo.partial.rationale;
    repo.save();
    report();
    expect(repo.check().status).toBe(0);
    rejects(repo, "C2-preview 13.06: rationale", "--final");
    const compare = commitBaseline(repo);
    repo.partial.rationale = "cosmetic only";
    delete repo.required.compensation;
    repo.save();
    report();
    const moved = compare();
    expect(moved.status).toBe(1);
    expect(moved.stderr).toContain("C2-join 13.06: compensation");
    repo.required.compensation = "summary";
    repo.save();
    report();
    expect(compare().status).toBe(0);
    expect(repo.check("--final").status).toBe(0);
  },
);
it("requires the partial harness exception to cite a review for this cell", (ctx) => {
  const repo = repository(ctx);
  Object.assign(repo.required, {
    tests: "partial",
    limitation: "cannot kill host process",
    acceptance:
      "https://github.com/Alan-Foster/Subscriber-Goal/issues/463#issuecomment-123",
  });
  repo.save();
  expect(repo.check("--final").status).toBe(0);
  delete repo.required.limitation;
  repo.save();
  rejects(repo, "C2-join 13.06: mandatory", "--final");
});
it("checks indirect scheduled paths even without a scheduler step", (ctx) => {
  const repo = repository(ctx);
  repo.write(
    "audit/sweep-plan.md",
    "| " +
      String.fromCharCode(96) +
      "C2-preview" +
      String.fromCharCode(96) +
      " | 07 | Scheduled or reachable from a due job. |",
  );
  rejects(repo, "C2-preview 13.06: mandatory");
});
it("rejects silently missing cells", (ctx) => {
  const repo = repository(ctx);
  repo.write("audit/ledger/C2-preview.json", {
    path: "C2-preview",
    cells: { 13.06: repo.partial },
  });
  rejects(repo, "C2-preview 7.08: unreviewed");
});

function commitBaseline(repo) {
  repo.git("add", "audit");
  repo.git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=test@example.org",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "snapshot",
  );
  const base = repo.git("rev-parse", "HEAD").toString().trim();
  return () =>
    spawnSync(process.execPath, [resolve(script)], {
      cwd: repo.dir,
      encoding: "utf8",
      env: { ...process.env, AUDIT_BASE: base },
    });
}
it(
  "rejects a lost declaration even when the same caller gap is already open",
  { timeout: 30000 },
  (ctx) => {
    const repo = repository(ctx);
    const helper = "src/client/app/Helper.test.tsx";
    repo.write(helper, readFileSync(join(repo.dir, caller), "utf8"));
    repo.required.test = named.replace(caller, helper);
    repo.save();
    const report = repo.check("--report");
    expect(report.stdout).toBe("C2-join caller W2:13.06\n");
    repo.write("audit/outstanding.txt", report.stdout);
    const compare = commitBaseline(repo);
    expect(compare().status).toBe(0);
    repo.required.test = "badge only";
    repo.save();
    repo.write("audit/outstanding.txt", repo.check("--report").stdout);
    const result = compare();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("C2-join 13.06: reference");
  },
);

it.for(["describe.skip", "suite.skip", "describe.skip.each([1])"])(
  "ignores tests nested in %s",
  (wrapper, ctx) => {
    const repo = repository(ctx);
    const test = 'describe("inner",()=>{it("reports failed delivery",()=>{})})';
    repo.write(caller, 'describe("outer",()=>{' + test + "})");
    expect(repo.check("--final").status).toBe(0);
    repo.write(caller, wrapper + '("outer",()=>{' + test + "})");
    rejects(repo, "C2-join 13.06: caller", "--final");
  },
);

it(
  "requires an empty inventory to survive the last repair",
  { timeout: 15000 },
  (ctx) => {
    const repo = repository(ctx);
    const compare = commitBaseline(repo);
    expect(compare().status).toBe(0);
    rmSync(join(repo.dir, "audit/outstanding.txt"));
    const result = compare();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("audit/outstanding.txt");
    rejects(repo, "audit/outstanding.txt", "--final");
    repo.write("audit/outstanding.txt", "");
    expect(compare().status).toBe(0);
  },
);

it("rejects an unmapped entry point and accepts when mapped in paths.json", (ctx) => {
  const repo = repository(ctx);
  repo.write("devvit.json", {
    triggers: { onAppInstall: "/internal/triggers/on-app-install" },
  });
  rejects(
    repo,
    'paths.json: entry point "/internal/triggers/on-app-install" is not mapped to a path',
  );
  const paths = JSON.parse(
    readFileSync(join(repo.dir, "audit/paths.json"), "utf8"),
  );
  paths[0].endpoints = ["/internal/triggers/on-app-install"];
  repo.write("audit/paths.json", paths);
  expect(repo.check().status).toBe(0);
  paths[0].endpoints = ["/internal/triggers/removed-trigger"];
  repo.write("audit/paths.json", paths);
  rejects(
    repo,
    'paths.json C2-join: unknown or removed entry point "/internal/triggers/removed-trigger"',
  );
  paths[0].endpoints = ["/internal/triggers/on-app-install"];
  repo.write("audit/paths.json", paths);
  mkdirSync(join(repo.dir, "src/server/routes"), { recursive: true });
  repo.write(
    "src/server/routes/extra.ts",
    'router.post("/api/rogue", () => {});',
  );
  rejects(repo, 'paths.json: entry point "/api/rogue" is not mapped to a path');
});

it("rejects removing blocking test:coverage from the CI workflow", (ctx) => {
  const repo = repository(ctx);
  const ci = readFileSync(join(repo.dir, workflow), "utf8").replace(
    "npm run test:coverage",
    "npm run lint:ci",
  );
  repo.write(workflow, ci);
  rejects(repo, workflow + ": missing blocking npm run test:coverage");
});

it("allows an accepted no_test cell only with both limitation and acceptance URL", (ctx) => {
  const repo = repository(ctx);
  repo.required.tests = "no_test";
  delete repo.required.test;
  repo.save();
  rejects(repo, "C2-join 13.06: no_test", "--final");
  repo.required.limitation = "Live platform cron delivery cannot run in CI";
  repo.required.acceptance = "not-a-url";
  repo.save();
  rejects(repo, "C2-join 13.06: no_test", "--final");
  repo.required.acceptance =
    "https://github.com/Alan-Foster/Subscriber-Goal/issues/234#issuecomment-12345";
  repo.save();
  expect(repo.check("--final").status).toBe(0);
});
