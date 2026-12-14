// Warns about changed source files over the line target. Never fails: the
// target is a prompt to consider a split, not a limit (AGENTS.md).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const targetLines = 750;
const sourceFile = /^src\/.*\.(?:ts|tsx|js|jsx|mjs)$/u;
const testFile = /\.test\.(?:ts|tsx|js|jsx|mjs)$/u;
const inCi = process.env.GITHUB_ACTIONS === "true";

function git(...args) {
  try {
    return execFileSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

function lines(output) {
  return output ? output.split("\n").filter(Boolean) : [];
}

// A pull request in CI checks out a merge commit whose tree is the base tip
// plus the PR, so diffing against the base tip gives exactly the PR's files.
// Locally, compare with where the branch left main, plus uncommitted work.
function changedFiles() {
  const baseRef = process.env.GITHUB_BASE_REF;
  if (baseRef) {
    if (git("fetch", "--quiet", "--depth=1", "origin", baseRef) === undefined)
      return undefined;
    return lines(git("diff", "--name-only", "FETCH_HEAD", "HEAD"));
  }
  if (inCi) {
    const previous = git("rev-parse", "--verify", "--quiet", "HEAD~1");
    return previous
      ? lines(git("diff", "--name-only", previous, "HEAD"))
      : undefined;
  }
  const base =
    git("merge-base", "origin/main", "HEAD") ??
    git("merge-base", "main", "HEAD");
  if (!base) return undefined;
  return [
    ...lines(git("diff", "--name-only", base)),
    ...lines(git("ls-files", "--others", "--exclude-standard")),
  ];
}

// Counts lines the way `wc -l` and editors do: a final newline adds none.
function countLines(text) {
  if (text === "") return 0;
  const breaks = text.split("\n").length - 1;
  return text.endsWith("\n") ? breaks : breaks + 1;
}

const files = changedFiles();
if (files === undefined) {
  console.log("file-size: no base commit to compare with; skipped.");
} else {
  const large = [...new Set(files)]
    .filter((file) => sourceFile.test(file) && !testFile.test(file))
    .filter((file) => existsSync(file))
    .map((file) => ({
      file,
      count: countLines(readFileSync(file, "utf8")),
    }))
    .filter(({ count }) => count > targetLines)
    .sort((a, b) => b.count - a.count);

  if (large.length === 0) {
    console.log(
      `file-size: no changed source file is over ${targetLines} lines.`,
    );
  }
  for (const { file, count } of large) {
    const message = `${file} has ${count} lines, over the ${targetLines}-line target. Consider splitting it if the change allows.`;
    console.warn(
      inCi ? `::warning file=${file}::${message}` : `warning: ${message}`,
    );
  }
}
