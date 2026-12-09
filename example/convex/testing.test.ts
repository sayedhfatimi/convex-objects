/// <reference types="vite/client" />
import { register } from "@sayedhfatimi/convex-objects/test";
import { defineSchema } from "convex/server";
import { convexTest } from "convex-test";
import { expect, test } from "vitest";

const modules = import.meta.glob(["./**/*.*s", "!./**/*.test.ts"]);

test("register mounts the component in a convex-test instance", () => {
  const t = convexTest(defineSchema({}), modules);
  const component = register(t);
  expect(component).toBeDefined();
});
