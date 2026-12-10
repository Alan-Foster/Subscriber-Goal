import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

describe("transaction EXEC call sites", () => {
  // Devvit 0.15.7 throws on a WATCH conflict. Production code must reach EXEC
  // through execWatchedTransaction or runWatchedTransaction (#226).
  const allowed = new Map([
    ["utils/watchedTransaction.ts", "the shared helpers"],
    ["utils/cronRun.ts", "sweep 02B converts commitFailureHistory"],
    ["utils/redisOwnedLock.ts", "lock release must not retry (guarded)"],
  ]);

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sourceFiles(path);
      return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
    });
  }

  it("routes every production EXEC through a watched-transaction helper", () => {
    const root = join(__dirname, "..");
    const direct = sourceFiles(root).flatMap((path) => {
      const file = relative(root, path).replaceAll("\\", "/");
      if (allowed.has(file) || file.startsWith("testing/")) return [];
      return readFileSync(path, "utf8")
        .split("\n")
        .flatMap((line, index) =>
          /\.exec\(\)/.test(line) && !/execWatchedTransaction/.test(line)
            ? [`${file}:${index + 1}`]
            : [],
        );
    });
    expect(direct).toEqual([]);
  });
});
