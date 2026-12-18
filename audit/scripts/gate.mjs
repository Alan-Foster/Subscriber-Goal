import { load } from "js-yaml";
import ts from "typescript";
import { cellFor, expectedOwner } from "./lib.mjs";
import { renderGridSvg, renderSummary } from "./grid.mjs";
import { renderRecord, renderRecordIndex } from "./records.mjs";

const present = (value) => typeof value === "string" && value.trim().length > 0;

// Stop before visiting callbacks of skipped suites, including chained
// modifiers such as describe.concurrent.skip and describe.skip.each(...).
function skippedSuite(expression) {
  let skipped = false;
  while (
    ts.isPropertyAccessExpression(expression) ||
    ts.isCallExpression(expression) ||
    ts.isTaggedTemplateExpression(expression)
  ) {
    if (ts.isTaggedTemplateExpression(expression)) {
      expression = expression.tag;
      continue;
    }
    if (
      ts.isPropertyAccessExpression(expression) &&
      ["skip", "todo"].includes(expression.name.text)
    )
      skipped = true;
    expression = expression.expression;
  }
  return (
    skipped &&
    ts.isIdentifier(expression) &&
    ["describe", "suite"].includes(expression.text)
  );
}

function testNames(file, source) {
  const names = new Set();
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  function visit(node) {
    if (ts.isCallExpression(node)) {
      let fn = node.expression;
      if (skippedSuite(fn)) return;
      if (
        ts.isCallExpression(fn) &&
        ts.isPropertyAccessExpression(fn.expression) &&
        ["each", "for"].includes(fn.expression.name.text)
      )
        fn = fn.expression.expression;
      const [title, body] = node.arguments;
      if (
        ["it", "test", "test.concurrent", "it.concurrent"].includes(
          fn.getText(tree),
        ) &&
        title &&
        ts.isStringLiteralLike(title) &&
        body
      )
        names.add(title.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return names;
}

function proofReader(read) {
  const tests = new Map();
  const lines = new Map();
  // The file a reference names, or undefined when no such test is declared.
  function declared(part) {
    const match = /^(src\/[\w./-]+\.test\.tsx?):\s*(.+)$/u.exec(part);
    if (!match) return undefined;
    const [, file, title] = match;
    if (!tests.has(file)) tests.set(file, testNames(file, read(file) ?? ""));
    return tests.get(file).has(title.trim()) ? file : undefined;
  }
  return {
    // A real helper can be the only proof left for a known caller gap.
    // Losing that declaration must fail independently of the caller check.
    tests(path, reference) {
      const named = present(reference)
        ? reference.split(/;\s*(?=src\/)/u).map(declared)
        : [undefined];
      return {
        hasCaller: named.some((file) => file && path.tests?.includes(file)),
        missingReference: named.includes(undefined),
      };
    },
    // "evidence": no usable file reference. "line": the file exists but the
    // line is blank or past its end, which any edit above it can cause.
    line(reference) {
      const match = /^(src\/[\w./-]+):([1-9]\d*)$/u.exec(reference);
      if (!match) return "evidence";
      const [, file, n] = match;
      if (!lines.has(file)) lines.set(file, read(file)?.trimEnd().split("\n"));
      if (!lines.get(file)) return "evidence";
      return present(lines.get(file)[Number(n) - 1]) ? undefined : "line";
    },
  };
}

function mandatory(cell, area, scheduled) {
  return (
    scheduled ||
    cell.records?.length ||
    cell.problem !== "none" ||
    [5, 6, 8].includes(area.section) ||
    ["1.04", "1.08"].includes(area.id) ||
    cell.dataLossRisk === true
  );
}

function issues(cell, path, area, scheduled, proof) {
  if (cell.tests === "not_relevant") return [];
  if (cell.tests === "unreviewed") return ["unreviewed"];
  const reasons = [];
  const accepted =
    present(cell.limitation) &&
    /^https:\/\/github\.com\/Alan-Foster\/Subscriber-Goal\/(?:issues|pull)\/\d+#issuecomment-\d+$/u.test(
      cell.acceptance,
    );
  if (cell.tests === "no_test") {
    if (!accepted) reasons.push("no_test");
  } else {
    const { hasCaller, missingReference } = proof.tests(path, cell.test);
    if (!hasCaller)
      reasons.push(cell.tests === "partial" ? "caller-partial" : "caller");
    if (missingReference) reasons.push("reference");
  }
  if (cell.tests === "partial") {
    if (mandatory(cell, area, scheduled)) {
      if (!accepted) reasons.push("mandatory");
    } else if (!present(cell.rationale)) reasons.push("rationale");
  }
  if (cell.output === "silent") reasons.push("silent");
  else {
    if (cell.output === "partial" && !present(cell.compensation))
      reasons.push("compensation");
    const gap = proof.line(cell.evidence);
    if (gap) reasons.push(gap);
  }
  return reasons;
}

export function findings(audit, read) {
  const proof = proofReader(read);
  const result = [];
  const scheduledPaths = new Set(
    (read("audit/sweep-plan.md") ?? "")
      .split("\n")
      .filter((row) => row.includes("Scheduled or reachable"))
      .map((row) => row.split("`")[1]),
  );
  for (const path of audit.paths) {
    const scheduled =
      /cron|runJob|scheduled job/iu.test(path.entry) ||
      path.steps.some((step) =>
        ["scheduled_action", "scheduler_entry", "job_queue"].includes(
          step.handoff,
        ),
      ) ||
      scheduledPaths.has(path.id);
    for (const area of audit.checklist.areas) {
      const cell = cellFor(audit, path.id, area.id);
      for (const reason of issues(cell, path, area, scheduled, proof))
        result.push({
          path: path.id,
          area: area.id,
          owner: expectedOwner(area, path),
          reason,
        });
    }
  }
  return result;
}

export function artifacts(audit, read) {
  const errors = [];
  const check = (file, expected) => {
    if (read("audit/" + file) !== expected)
      errors.push("audit/" + file + ": stale or missing generated artifact");
  };
  check("summary.md", renderSummary(audit));
  for (const [name, layer] of Object.entries({
    grid: "combined",
    "grid-tests": "tests",
    "grid-problems": "problems",
    "grid-logging": "logging",
  }))
    check(name + ".svg", renderGridSvg(audit, layer));
  check("records/index.md", renderRecordIndex(audit.records));
  for (const record of audit.records) {
    check("records/" + record.id + ".md", renderRecord(record));
    if (
      !record.paths?.some((id) =>
        record.areas.some((area) => {
          const cell = cellFor(audit, id, area);
          return (
            !["not_relevant", "unreviewed"].includes(cell.tests) &&
            cell.records?.includes(record.id)
          );
        }),
      )
    )
      errors.push(record.id + ": orphan record");
  }
  const workflow = ".github/workflows/test.yml";
  const config = load(read(workflow) ?? "");
  const job = config?.jobs?.test;
  if (
    !config?.on ||
    !Object.hasOwn(config.on, "pull_request") ||
    job?.if !== undefined ||
    job?.["continue-on-error"] ||
    !job?.steps?.some(
      (step) =>
        step.run === "npm run audit:validate" &&
        step.if === undefined &&
        step.env?.AUDIT_BASE ===
          "${{ github.event_name == 'pull_request' && 'HEAD^1' || '' }}" &&
        !step["continue-on-error"],
    ) ||
    JSON.parse(read("package.json")).scripts?.["audit:validate"] !==
      "node audit/scripts/validate.mjs"
  )
    errors.push(workflow + ": missing blocking npm run audit:validate");
  if (
    !job?.steps?.some(
      (step) =>
        step.run === "npm run test:coverage" &&
        step.if === undefined &&
        !step["continue-on-error"],
    ) ||
    !JSON.parse(read("package.json")).scripts?.["test:coverage"]?.startsWith(
      "vitest run",
    )
  )
    errors.push(workflow + ": missing blocking npm run test:coverage");
  return errors;
}

// Keep a row per path and reason. Owners and area IDs make a moved gap
// distinguishable from one that genuinely disappeared.
export function formatFindings(items) {
  const groups = new Map();
  for (const { path, area, owner, reason } of items) {
    const key = [path, reason].join(" ");
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(owner + ":" + area);
  }
  return [...groups]
    .map(([key, areas]) => key + " " + areas.join(" ") + "\n")
    .join("");
}

export function compareFindings(items, previous) {
  const allowed = new Set();
  for (const row of previous.trim().split(/\r?\n/u)) {
    const [path, reason, ...cells] = row.split(" ");
    for (const cell of cells) allowed.add([path, reason, cell].join(" "));
  }
  return items
    .filter(
      ({ path, area, owner, reason }) =>
        !allowed.has([path, reason, owner + ":" + area].join(" ")),
    )
    .map(
      ({ path, area, owner, reason }) =>
        path + " " + area + ": " + reason + " (" + owner + ")",
    );
}
