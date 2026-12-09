import { v } from "convex/values";
import { internalMutation } from "./_generated/server.js";

/**
 * A row's scheduled check, run at its `pendingExpiresAt` (and, later, its
 * expiry and tombstone retention). Scheduled per row, so nothing scans the
 * register. The dispatch on status (sweep, expiry, purge, delete retry)
 * arrives with deletes and housekeeping (Task 9); until then it does nothing.
 */
export const due = internalMutation({
  args: { id: v.id("objects") },
  returns: v.null(),
  handler: async () => null,
});
