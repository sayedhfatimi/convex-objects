import type { Doc } from "./_generated/dataModel.js";
import type { MutationCtx, QueryCtx } from "./_generated/server.js";
import type { NamedStore } from "./config.js";

/**
 * Records that a keyed row leaves the register from an `immutable` store,
 * so its key stays taken for good once no row is left at it. The store is
 * immutable by the row's own config (`own`; `null` if that config is gone)
 * or by the newest one, so a store made immutable later keeps the keys its
 * older rows held too. Nothing for a row without a key, or of a store
 * without `appKeys` (its keys are never chosen, so never checked). One
 * entry per key.
 */
export async function retireKey(
  ctx: MutationCtx,
  own: NamedStore | null,
  row: Pick<Doc<"objects">, "store" | "key">,
): Promise<void> {
  const { key } = row;
  if (key === undefined) return;
  const newest = await ctx.db
    .query("config")
    .withIndex("by_updatedAt")
    .order("desc")
    .first();
  const current = newest?.config.stores[row.store];
  const immutable =
    own?.config.immutable === true || current?.immutable === true;
  if (!immutable || (own !== null && !own.caps.appKeys)) return;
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
