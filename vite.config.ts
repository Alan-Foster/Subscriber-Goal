import { defineConfig } from "vitest/config";
import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { devvit } from "@devvit/start/vite";
import type { Plugin } from "vite";
import { toClientCatalog } from "./src/shared/i18n/clientMessages";

const messageCatalogPath = /[\\/]src[\\/]shared[\\/]i18n[\\/]messages\.json$/;

/** Ships only the messages the browser uses in the client bundle (#534). */
function clientMessageCatalog(): Plugin {
  return {
    name: "subgoal-client-message-catalog",
    enforce: "pre",
    applyToEnvironment: (environment) => environment.name === "client",
    transform(code, id) {
      if (!messageCatalogPath.test(id)) return null;
      return {
        code: JSON.stringify(toClientCatalog(JSON.parse(code))),
        map: null,
      };
    },
  };
}

export default defineConfig(({ command }) => ({
  plugins: [
    react(),
    tailwind(),
    ...(command === "build" ? [clientMessageCatalog(), devvit()] : []),
  ],
  test: {
    exclude: ["**/node_modules/**", "**/dist/**", "**/.stryker-tmp/**"],
    // Newer Node versions define their own empty localStorage, which hides jsdom's.
    execArgv: ["--no-experimental-webstorage"],
    setupFiles: [
      "src/server/testing/diagnosticFieldCap.setup.ts",
      "src/server/testing/clientMessages.setup.ts",
    ],
    coverage: {
      provider: "v8",
      include: ["src/**/*.{ts,tsx}"],
      exclude: ["**/*.test.{ts,tsx}", "src/server/testing/**", "**/*.d.ts"],
      reporter: ["text-summary", "html", "json", "json-summary"],
      thresholds: { statements: 89, branches: 84, functions: 95, lines: 90 },
    },
  },
}));
