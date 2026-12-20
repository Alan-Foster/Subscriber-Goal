import { readFileSync } from "node:fs";

const mapPath = "dist/server/index.cjs.map";

try {
  const { sources } = JSON.parse(readFileSync(mapPath, "utf8"));
  if (
    !Array.isArray(sources) ||
    sources.some((source) => typeof source !== "string")
  ) {
    throw new Error("expected a sources array of paths");
  }

  // Devvit 0.15.x creates its request AsyncLocalStorage in context.js.
  const contextSources = sources.filter((source) =>
    /(?:^|\/)@devvit\/server\/context\.js$/u.test(source.replaceAll("\\", "/")),
  );

  if (contextSources.length !== 1) {
    console.error(
      `${mapPath}: expected one @devvit/server/context.js source, found ${contextSources.length}.`,
    );
    for (const source of contextSources) console.error(`  ${source}`);
    process.exitCode = 1;
  } else {
    console.log(
      `Devvit server bundle has one context source: ${contextSources[0]}`,
    );
  }
} catch (error) {
  console.error(
    `Cannot check ${mapPath}. Run npm run build first.`,
    error.message,
  );
  process.exitCode = 1;
}

// #534: the browser bundle ships only client messages; the server keeps all.
// Every server-only message key must be missing from the client scripts and
// present in the server bundle.
try {
  const { readdirSync } = await import("node:fs");
  const { isServerOnlyMessageKey } =
    await import("../src/shared/i18n/clientMessages.ts");
  const catalog = JSON.parse(
    readFileSync("src/shared/i18n/messages.json", "utf8"),
  );
  const serverOnlyKeys = Object.keys(catalog.definitions).filter(
    isServerOnlyMessageKey,
  );
  if (serverOnlyKeys.length === 0) {
    throw new Error("found no server-only message keys");
  }
  const clientScripts = readdirSync("dist/client").filter((name) =>
    name.endsWith(".js"),
  );
  const leaked = clientScripts.flatMap((name) => {
    const code = readFileSync(`dist/client/${name}`, "utf8");
    return serverOnlyKeys
      .filter((key) => code.includes(`"${key}"`))
      .map((key) => `${name}: ${key}`);
  });
  const server = readFileSync("dist/server/index.cjs", "utf8");
  const missing = serverOnlyKeys.filter((key) => !server.includes(`"${key}"`));
  if (leaked.length > 0 || missing.length > 0) {
    console.error(
      `Message catalog split is wrong. In the client: [${leaked.slice(0, 5).join(", ")}] (${leaked.length}). Missing from the server: [${missing.slice(0, 5).join(", ")}] (${missing.length}).`,
    );
    process.exitCode = 1;
  } else {
    console.log(
      `Client bundle leaves out all ${serverOnlyKeys.length} server-only messages; the server has them (${clientScripts.length} scripts checked).`,
    );
  }
} catch (error) {
  console.error(
    "Cannot check the message catalog split. Run npm run build first.",
    error.message,
  );
  process.exitCode = 1;
}
