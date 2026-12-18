// npm run audit:validate checks the current map and the evidence behind it.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import {
  listEntryPoints,
  listSourceFiles,
  loadAudit,
  validateAudit,
} from "./lib.mjs";
import {
  artifacts,
  compareFindings,
  findings,
  formatFindings,
} from "./gate.mjs";

const inventory = "audit/outstanding.txt";
const read = (file) =>
  statSync(file, { throwIfNoEntry: false })?.isFile()
    ? readFileSync(file, "utf8").replaceAll("\r\n", "\n")
    : undefined;

// A PR cannot authorize its own new gaps by regenerating the inventory.
function baseline(snapshot) {
  const ref = process.env.AUDIT_BASE;
  if (!ref) return snapshot;
  const base = execFileSync(
    "git",
    ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"],
    { encoding: "utf8" },
  ).trim();
  if (execFileSync("git", ["ls-tree", base, "--", inventory]).length)
    return execFileSync("git", ["show", base + ":" + inventory], {
      encoding: "utf8",
    });
  // Only the first gate PR has no inventory on its base. Pin the exact
  // reviewed inventory derived from 4d78fd4, including its LF line endings.
  if (
    createHash("sha256").update(snapshot).digest("hex") !==
    "cc0040e1c06bc72c859302ad3dd0daeab52fd320001e2abd4a6cae637c4643f6"
  )
    throw Error("Missing audit baseline");
  return snapshot;
}

const rootDir = process.cwd();
const audit = loadAudit(rootDir);
const files = listSourceFiles(rootDir, audit.scope.root);
const entryPoints = listEntryPoints(rootDir);
const { errors, mapping } = validateAudit(audit, {
  files,
  entryPoints,
  fileExists: (file) => statSync(file, { throwIfNoEntry: false })?.isFile(),
  readText: read,
});

const report = process.argv.includes("--report");
const final = process.argv.includes("--final");
if (!errors.length) {
  errors.push(...artifacts(audit, read));
  const all = findings(audit, read);
  // Editing a source file shifts the lines cells cite. That must not fail an
  // unrelated PR, so moved lines block final sign-off only.
  const items = final ? all : all.filter(({ reason }) => reason !== "line");
  const snapshot = read(inventory);
  if (report && !final) {
    if (!errors.length) process.stdout.write(formatFindings(items));
  } else if (snapshot === undefined) {
    errors.push(
      inventory +
        ": missing inventory. Keep the empty file when all findings are resolved.",
    );
  } else {
    errors.push(...compareFindings(items, final ? "" : baseline(snapshot)));
    if (!final && snapshot !== formatFindings(items))
      errors.push(
        inventory +
          ": reconcile changes with node audit/scripts/validate.mjs --report",
      );
    if (!final && all.length)
      console.log(
        `${items.length} outstanding findings and ${all.length - items.length} moved evidence lines. Final sign-off blocked.`,
      );
  }
}
if (errors.length > 0) {
  console.error(`audit:validate found ${errors.length} problem(s):`);
  for (const error of errors) console.error(`  - ${error}`);
  process.exitCode = 1;
} else if (!report)
  console.log(
    `audit:validate ok: ${mapping.assigned.size} source files in ${audit.scope.categories.length} categories, ` +
      `${audit.checklist.areas.length} areas, ${audit.paths.length} paths, ${audit.records.length} records.`,
  );
