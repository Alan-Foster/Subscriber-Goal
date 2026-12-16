import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { expect, it } from "vitest";

const { load } = createRequire(import.meta.url)("js-yaml") as {
  load: (s: string) => unknown;
};
type Ignore = {
  "dependency-name": string;
  "update-types"?: string[];
  versions?: string[];
};
const config = load(readFileSync(".github/dependabot.yml", "utf8")) as {
  updates: {
    "package-ecosystem": string;
    directory: string;
    ignore: Ignore[];
  }[];
};
const npm = config.updates.find(
  (entry) => entry["package-ecosystem"] === "npm" && entry.directory === "/",
)!;
type Packages = Record<string, string>;
const pkg = JSON.parse(readFileSync("package.json", "utf8")) as {
  dependencies: Packages;
  devDependencies: Packages;
};
const lock = JSON.parse(readFileSync("package-lock.json", "utf8")) as {
  packages: Record<
    string,
    { version: string; dependencies?: Packages; devDependencies?: Packages }
  >;
};
const isPlatform = (name: string) =>
  name === "devvit" || name.startsWith("@devvit/");
const all = { ...pkg.dependencies, ...pkg.devDependencies };
const names = Object.keys(all).filter(isPlatform);

function checkPins(deps: Packages) {
  expect(names).toContain("devvit");
  expect(deps.devvit).toMatch(/^0\.15\.\d+$/);
  const root = lock.packages[""]!;
  const declared = { ...root.dependencies, ...root.devDependencies };
  expect(Object.keys(declared).filter(isPlatform).sort()).toEqual(
    [...names].sort(),
  );
  for (const name of names) {
    expect(deps[name], name).toBe(deps.devvit);
    expect(declared[name], name).toBe(deps[name]);
    expect(lock.packages["node_modules/" + name]?.version, name).toBe(
      deps[name],
    );
  }
}

// Only the full-name and trailing wildcard rules used in this file.
function ignores(name: string, level: string, rules = npm.ignore) {
  return rules.some((rule) => {
    const pattern = rule["dependency-name"];
    const matches = pattern.endsWith("*")
      ? name.startsWith(pattern.slice(0, -1))
      : name === pattern;
    return (
      matches &&
      !rule.versions &&
      (!rule["update-types"] ||
        rule["update-types"].includes("version-update:semver-" + level))
    );
  });
}
it("keeps exact Devvit pins aligned with the lockfile", () => checkPins(all));
it("preserves unrelated npm minor proposals and filters majors", () => {
  expect(ignores("express", "minor")).toBe(false);
  expect(ignores("express", "major")).toBe(true);
});

it.each(["minor", "patch", "major"])(
  "prevents Devvit %s version proposals",
  (level) => {
    for (const name of names) expect(ignores(name, level), name).toBe(true);
  },
);
it("detects a removed Devvit rule and a single mismatched pin in copies", () => {
  const copy = npm.ignore.filter((rule) => rule["dependency-name"] === "*");
  expect(ignores("@devvit/web", "minor", copy)).toBe(false);
  expect(() => checkPins({ ...all, "@devvit/web": "0.16.0" })).toThrow();
});
