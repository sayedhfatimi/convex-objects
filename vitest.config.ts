import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    exclude: [...configDefaults.exclude, ".claude/**"],
    environment: "edge-runtime",
    server: { deps: { inline: ["convex-test"] } },
    typecheck: { tsconfig: "./tsconfig.json" },
  },
});
