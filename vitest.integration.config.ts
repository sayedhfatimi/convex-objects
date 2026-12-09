import { configDefaults, defineConfig } from "vitest/config";

// Provider integration tests: each file skips itself when S3_TEST_TARGETS is
// unset (scripts/s3-up.sh starts local MinIO and MaxIO and prints it).
export default defineConfig({
  test: {
    include: ["src/**/*.integration.test.ts"],
    exclude: [...configDefaults.exclude, ".claude/**"],
    environment: "edge-runtime",
    server: { deps: { inline: ["convex-test"] } },
    typecheck: { tsconfig: "./tsconfig.json" },
    testTimeout: 60_000,
  },
});
