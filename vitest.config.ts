import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Provider integration tests run only through vitest.integration.config.ts.
    exclude: [
      ...configDefaults.exclude,
      ".claude/**",
      "**/*.integration.test.ts",
    ],
    environment: "edge-runtime",
    server: { deps: { inline: ["convex-test"] } },
    typecheck: { tsconfig: "./tsconfig.json" },
  },
});
