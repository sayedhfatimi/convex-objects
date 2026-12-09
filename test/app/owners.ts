import { internalQueryGeneric } from "convex/server";
import { v } from "convex/values";
import { script } from "./script.js";

/** Stands in for the app's owner query for adoption: answers from `script`, recording each batch. */
export const get = internalQueryGeneric({
  args: { store: v.string(), keys: v.array(v.string()) },
  handler: async (_ctx, args) => {
    script.ownerCalls.push(args);
    return script.owners(args.keys);
  },
});
