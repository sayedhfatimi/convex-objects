/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { register } from "../test.js";
import { api } from "./_generated/api.js";
import schema from "./schema.js";

const modules = import.meta.glob("./**/*.ts");

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

test('ping returns "ok"', async () => {
  const t = convexTest(schema, modules);
  register(t, "objects");
  expect(await t.query(api.queries.ping, {})).toBe("ok");
  await t.finishAllScheduledFunctions(vi.runAllTimers);
});
