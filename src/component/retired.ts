import type { Doc } from "./_generated/dataModel.js";
import type { MutationCtx, QueryCtx } from "./_generated/server.js";
import type { NamedStore } from "./config.js";

/**
 * Records that a keyed row of an `immutable` store (by the row's own
 * config) leaves the register, so its key stays taken for good once no row
 * is left at it. Does nothing for a row without a key, or of a store that
 * isn't immutable; one entry per key.
 */
export async function retireKey(
  ctx: MutationCtx,
  store: NamedStore,
  row: Pick<Doc<"objects">, "store" | "key">,
): Promise<void> {
  const { key } = row;
  if (key === undefined || !store.config.immutable) return;
  if (await isRetired(ctx, row.store, key)) return;
  await ctx.db.insert("retiredKeys", {
    store: row.store,
    key,
    retiredAt: Date.now(),
  });
}

/** Whether `key` in `store` was retired: an immutable key no row holds any more. */
export async function isRetired(
  ctx: Pick<QueryCtx, "db">,
  store: string,
  key: string,
): Promise<boolean> {
  const entry = await ctx.db
    .query("retiredKeys")
    .withIndex("by_store_key", (q) => q.eq("store", store).eq("key", key))
    .first();
  return entry !== null;
}
