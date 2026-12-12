import { adapterKindOf } from "../providers/presets.js";
import { adapterFor } from "../providers/registry.js";
import type { ObjectAdapter } from "../providers/types.js";
import { assertWellFormedPrefix, keyUnderPrefix } from "../shared/keys.js";
import { storeNamed } from "../shared/linkStore.js";
import {
  type Capabilities,
  ObjectsError,
  type RuntimeConfig,
  type StoreConfig,
} from "../shared/types.js";
import type { Doc } from "./_generated/dataModel.js";
import type { MutationCtx, QueryCtx } from "./_generated/server.js";

/**
 * Records the config the app passed, keyed by its hash (the client's SHA-256
 * of the canonical JSON). A known hash that is already the newest costs one
 * read; a known older one is touched so it becomes the newest again; only a
 * new hash inserts a row.
 */
export async function recordConfig(
  ctx: MutationCtx,
  config: RuntimeConfig,
): Promise<void> {
  const newest = await ctx.db
    .query("config")
    .withIndex("by_updatedAt")
    .order("desc")
    .first();
  if (newest?.hash === config.hash) return;
  const now = Date.now();
  const known = await ctx.db
    .query("config")
    .withIndex("by_hash", (q) => q.eq("hash", config.hash))
    .first();
  if (known) {
    await ctx.db.patch(known._id, { updatedAt: now });
  } else {
    await ctx.db.insert("config", {
      hash: config.hash,
      config,
      updatedAt: now,
    });
  }
}

/**
 * Every Convex store any recorded config declares, by name, with its
 * settings in each config that declares it. The config table holds one row
 * per distinct config, so this reads a handful of rows.
 */
export async function convexStores(
  ctx: Pick<QueryCtx, "db">,
): Promise<Map<string, StoreConfig[]>> {
  const stores = new Map<string, StoreConfig[]>();
  for (const { config } of await ctx.db.query("config").collect()) {
    for (const [name, store] of Object.entries(config.stores)) {
      if (adapterKindOf(store) !== "convex") continue;
      stores.set(name, [...(stores.get(name) ?? []), store]);
    }
  }
  return stores;
}

/** A store resolved from the config, with the adapter that serves it and that adapter's capabilities. */
export type NamedStore = {
  name: string;
  config: StoreConfig;
  adapter: ObjectAdapter;
  caps: Capabilities;
};

export function storeOf(config: RuntimeConfig, name: string): NamedStore {
  const store = storeNamed(config, name);
  const adapter = adapterFor(store);
  return { name, config: store, adapter, caps: adapter.capabilities };
}

/**
 * The config a row was created under, by its `configHash`, with the row's
 * store resolved from it; `null` if that config row is somehow gone. Work on
 * an existing row (verification, expiry, deletes, copies) reads limits,
 * quota scopes and hooks from here, so a second `Objects` instance or a
 * later config never changes how a row is treated.
 */
export async function configForRow(
  ctx: Pick<QueryCtx, "db">,
  row: Pick<Doc<"objects">, "configHash" | "store">,
): Promise<{ config: RuntimeConfig; store: NamedStore } | null> {
  const found = await ctx.db
    .query("config")
    .withIndex("by_hash", (q) => q.eq("hash", row.configHash))
    .first();
  if (!found?.config.stores[row.store]) return null;
  return { config: found.config, store: storeOf(found.config, row.store) };
}

/**
 * Throws `KEY_INVALID` unless `prefix` is well-formed Unicode (no lone
 * surrogate, as in a key) and under the store's `keyPrefix`.
 */
export function assertPrefix(store: NamedStore, prefix: string): void {
  assertWellFormedPrefix(prefix);
  if (!keyUnderPrefix(prefix, store.config.keyPrefix)) {
    throw new ObjectsError(
      "KEY_INVALID",
      `invalid prefix: "${prefix}" is not under store "${store.name}"'s prefix "${store.config.keyPrefix}"`,
    );
  }
}
