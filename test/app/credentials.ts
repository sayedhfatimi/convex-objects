import { internalQueryGeneric } from "convex/server";
import { v } from "convex/values";
import { script } from "./script.js";

/** Stands in for the app's `credentials` query; behaviour comes from `script`. */
export const get = internalQueryGeneric({
  args: {
    store: v.string(),
    tenant: v.union(v.string(), v.null()),
    purpose: v.string(),
  },
  handler: async (_ctx, args) => {
    script.calls.push(args);
    return script.respond(args);
  },
});
