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
// "moderator.delete.notDeleted" is a server-only key that must stay there.
const serverOnlyProbe = "moderator.delete.notDeleted";
try {
  const { readdirSync } = await import("node:fs");
  const clientScripts = readdirSync("dist/client").filter((name) =>
    name.endsWith(".js"),
  );
  const inClient = clientScripts.filter((name) =>
    readFileSync(`dist/client/${name}`, "utf8").includes(serverOnlyProbe),
  );
  const inServer = readFileSync("dist/server/index.cjs", "utf8").includes(
    serverOnlyProbe,
  );
  if (inClient.length > 0 || !inServer) {
    console.error(
      `Message catalog split is wrong: client files with server-only messages: [${inClient.join(", ")}]; server has them: ${inServer}.`,
    );
    process.exitCode = 1;
  } else {
    console.log(
      `Client bundle leaves out server-only messages (${clientScripts.length} scripts checked).`,
    );
  }
} catch (error) {
  console.error(
    "Cannot check the message catalog split. Run npm run build first.",
    error.message,
  );
  process.exitCode = 1;
}
