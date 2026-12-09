import { internalMutationGeneric } from "convex/server";
import { vUploadedEvent } from "../../src/shared/validators.js";
import { script } from "./script.js";

/** Stands in for the app's `onUploaded` hook: records each event it receives. */
export const uploaded = internalMutationGeneric({
  args: vUploadedEvent,
  handler: async (_ctx, event) => {
    script.uploaded.push(event);
    return null;
  },
});
