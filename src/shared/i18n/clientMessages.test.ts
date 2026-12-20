import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import catalogData from "./messages.json";
import {
  isServerOnlyMessageKey,
  serverOnlyMessagePrefixes,
  toClientCatalog,
} from "./clientMessages";

const clientCatalog = toClientCatalog(catalogData);
const allKeys = Object.keys(catalogData.definitions);
const languages = Object.keys(catalogData.locales) as Array<
  keyof typeof catalogData.locales
>;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)
      ? [path]
      : [];
  });
}

describe("client message catalog (#534)", () => {
  it("leaves out every server-only key, in definitions and in every language", () => {
    const removed = allKeys.filter(isServerOnlyMessageKey);
    expect(removed.length).toBeGreaterThan(100);
    for (const key of removed) {
      expect(clientCatalog.definitions).not.toHaveProperty(key);
      for (const language of languages) {
        expect(clientCatalog.locales[language].messages).not.toHaveProperty(
          key,
        );
      }
    }
  });

  it("keeps every other key, with the same text in every language", () => {
    const kept = allKeys.filter((key) => !isServerOnlyMessageKey(key));
    expect(kept.length).toBeGreaterThan(50);
    expect(Object.keys(clientCatalog.definitions).sort()).toEqual(kept.sort());
    for (const language of languages) {
      const full = catalogData.locales[language].messages as Record<
        string,
        string
      >;
      const client = clientCatalog.locales[language].messages as Record<
        string,
        string
      >;
      for (const key of kept) expect(client[key]).toBe(full[key]);
    }
  });

  it("keeps what translate() reads and drops the translator notes", () => {
    for (const [key, definition] of Object.entries(clientCatalog.definitions)) {
      const full =
        catalogData.definitions[key as keyof typeof catalogData.definitions];
      expect(definition).toEqual({
        policy: full.policy,
        placeholders: full.placeholders,
      });
    }
    expect(clientCatalog.defaultLanguage).toBe(catalogData.defaultLanguage);
    expect(clientCatalog.languageOrder).toEqual(catalogData.languageOrder);
    for (const language of languages) {
      expect(clientCatalog.locales[language].locale).toBe(
        catalogData.locales[language].locale,
      );
    }
  });

  it("does not change the catalog it is given", () => {
    const before = JSON.stringify(catalogData);
    toClientCatalog(catalogData);
    expect(JSON.stringify(catalogData)).toBe(before);
  });

  it("matches keys by prefix only", () => {
    expect(isServerOnlyMessageKey("moderator.delete.notDeleted")).toBe(true);
    expect(isServerOnlyMessageKey("menu.createGoal")).toBe(true);
    expect(isServerOnlyMessageKey("outbound.anything")).toBe(true);
    expect(isServerOnlyMessageKey("errors.moderator.x")).toBe(false);
    expect(isServerOnlyMessageKey("moderatorish")).toBe(false);
  });

  it("no browser or shared source names a server-only key", () => {
    const pattern = new RegExp(
      `["'\`](?:${serverOnlyMessagePrefixes
        .map((prefix) => prefix.replace(".", "\\."))
        .join("|")})`,
    );
    const offenders = ["src/client", "src/shared"]
      .flatMap(sourceFiles)
      .filter((file) => !file.endsWith("clientMessages.ts"))
      .filter((file) => pattern.test(readFileSync(file, "utf8")));
    expect(offenders).toEqual([]);
  });
});
