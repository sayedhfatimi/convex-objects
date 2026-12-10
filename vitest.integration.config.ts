import { configDefaults, defineConfig } from "vitest/config";

// Node 25 and later turn Web Storage on, and the edge-runtime environment
// reads every global, so each test worker warned that `localStorage` has no
// `--localstorage-file`. Nothing here uses Web Storage: it is turned off
// where Node knows the flag.
const NO_WEBSTORAGE = "--no-experimental-webstorage";
const execArgv = process.allowedNodeEnvironmentFlags.has(NO_WEBSTORAGE)
  ? [NO_WEBSTORAGE]
  : [];

// Provider integration tests: each file skips itself when S3_TEST_TARGETS is
// unset (scripts/s3-up.sh starts local MinIO and MaxIO and prints it).
export default defineConfig({
  test: {
    include: ["src/**/*.integration.test.ts"],
    exclude: [...configDefaults.exclude, ".claude/**"],
    environment: "edge-runtime",
    execArgv,
    server: { deps: { inline: ["convex-test"] } },
    typecheck: { tsconfig: "./tsconfig.json" },
    testTimeout: 60_000,
  },
});
