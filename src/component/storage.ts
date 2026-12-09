import { v } from "convex/values";
import { internalQuery } from "./_generated/server.js";

/**
 * A Convex file's `_storage` row, or `null`. Actions can't read system tables,
 * so the Convex-storage adapter reaches it through this query (`head`).
 */
export const storageMeta = internalQuery({
  args: { storageId: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      size: v.number(),
      contentType: v.optional(v.string()),
      sha256: v.string(),
      creationTime: v.number(),
    }),
  ),
  handler: async (ctx, { storageId }) => {
    const id = ctx.db.system.normalizeId("_storage", storageId);
    if (id === null) return null;
    const row = await ctx.db.system.get("_storage", id);
    if (row === null) return null;
    return {
      size: row.size,
      ...(row.contentType === undefined
        ? {}
        : { contentType: row.contentType }),
      sha256: row.sha256,
      creationTime: row._creationTime,
    };
  },
});
