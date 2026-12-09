/// <reference types="vite/client" />
import workpool from "@convex-dev/workpool/test";
import type { GenericSchema, SchemaDefinition } from "convex/server";
import type { TestConvex } from "convex-test";
import type { ComponentApi } from "./component/_generated/component.js";
import schema from "./component/schema.js";

const modules = import.meta.glob("./component/**/*.ts");

/**
 * Register the component and its four Workpools.
 * @param t - The test convex instance, e.g. from calling `convexTest`.
 * @param name - The name of the component, as registered in convex.config.ts.
 * @returns a component api to test via ctx.runMutation.
 */
export function register(
  t: TestConvex<SchemaDefinition<GenericSchema, boolean>>,
  name: string = "objects",
) {
  workpool.register(t, `${name}/verify`);
  workpool.register(t, `${name}/transfer`);
  workpool.register(t, `${name}/callbacks`);
  workpool.register(t, `${name}/cleanup`);
  return t.registerComponent(name, schema, modules) as unknown as ComponentApi;
}
export default { register, schema, modules };
