import { configDefaults, defineConfig } from "vitest/config";

// Node 25 and later turn Web Storage on, and the edge-runtime environment
// reads every global, so each test worker warned that `localStorage` has no
// `--localstorage-file`. Nothing here uses Web Storage: it is turned off
// where Node knows the flag.
const NO_WEBSTORAGE = "--no-experimental-webstorage";
const execArgv = process.allowedNodeEnvironmentFlags.has(NO_WEBSTORAGE)
  ? [NO_WEBSTORAGE]
  : [];

export default defineConfig({
  test: {
    // Provider integration tests run only through vitest.integration.config.ts.
    exclude: [
      ...configDefaults.exclude,
      ".claude/**",
      "**/*.integration.test.ts",
    ],
    environment: "edge-runtime",
    execArgv,
    server: { deps: { inline: ["convex-test"] } },
    typecheck: { tsconfig: "./tsconfig.json" },
  },
});
