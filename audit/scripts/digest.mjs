// Prints a compact digest of audit/records and audit/ledger (one line per
// record, one line per path) so a reader doesn't have to open every file.
// Usage: node audit/scripts/digest.mjs
import fs from "node:fs";
const R = "audit/records",
  L = "audit/ledger";
console.log(
  "# Records: id | type | confidence | criticality (0-10) | paths | first location | related | title",
);
for (const f of fs
  .readdirSync(R)
  .filter((f) => f.endsWith(".json"))
  .sort()) {
  const r = JSON.parse(fs.readFileSync(`${R}/${f}`, "utf8"));
  const loc = String(r.location ?? "")
    .split(";")[0]
    .trim();
  console.log(
    [
      r.id,
      r.type,
      r.confidence ?? "-",
      r.criticality?.score ?? "-",
      (r.paths ?? []).length,
      loc,
      (r.related ?? []).join(","),
      r.title,
    ].join(" | "),
  );
}
console.log(
  "\n# Cells per path: path | no_test | partial | partial_needing_work | silent | output_partial | problem_cells",
);
for (const f of fs
  .readdirSync(L)
  .filter((f) => f.endsWith(".json"))
  .sort()) {
  const { path, cells } = JSON.parse(fs.readFileSync(`${L}/${f}`, "utf8"));
  const c = { no: 0, part: 0, partWork: 0, silent: 0, outPart: 0, prob: 0 };
  for (const cell of Object.values(cells)) {
    if (cell.tests === "not_relevant") continue;
    const hasProblem = cell.problem !== "none";
    if (cell.tests === "no_test") c.no++;
    if (cell.tests === "partial") {
      c.part++;
      if (hasProblem || (cell.records ?? []).length) c.partWork++;
    }
    if (cell.output === "silent") c.silent++;
    if (cell.output === "partial") c.outPart++;
    if (hasProblem) c.prob++;
  }
  console.log(
    [path, c.no, c.part, c.partWork, c.silent, c.outPart, c.prob].join(" | "),
  );
}
