import {
  paginationOptsValidator,
  paginationResultValidator,
} from "convex/server";
import { v } from "convex/values";
import { filesOf } from "../providers/presets.js";
import { capabilityError } from "../providers/s3/errors.js";
import { prefixRange } from "../shared/keys.js";
import {
  type ObjectId,
  type ObjectInfo,
  type ObjectRef,
  type ObjectStatus,
  ObjectsError,
} from "../shared/types.js";
import {
  vObjectInfo,
  vObjectRef,
  vQuotaUsage,
  vRuntimeConfig,
} from "../shared/validators.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import { type QueryCtx, query } from "./_generated/server.js";
import {
  appStores,
  assertPrefix,
  configForRow,
  type NamedStore,
  storeOf,
} from "./config.js";
import { isRetired } from "./retired.js";
import { usageOf } from "./usage.js";

export const ping = query({
  args: {},
  returns: v.literal("ok"),
  handler: async () => "ok" as const,
});

/** A row in one of these holds its key: no other upload may take it. */
export const LIVE: ReadonlySet<ObjectStatus> = new Set([
  "pending",
  "ready",
  "replacing",
  "deleting",
]);

/**
 * Every row ever registered at `(store, key)`, oldest first, across tenants:
 * a live one, plus tombstones and failures. Reads filter by tenant
 * (`resolveRef`); the key-taken check deliberately does not.
 */
export async function rowsAtKey(
  ctx: Pick<QueryCtx, "db">,
  store: string,
  key: string,
): Promise<Doc<"objects">[]> {
  return await ctx.db
    .query("objects")
    .withIndex("by_store_key", (q) => q.eq("store", store).eq("key", key))
    .collect();
}

/**
 * Whether a row other than `except` holds `key` in `store`: as the key of a
 * live row (a `deleting` one included), as the key an open replacement
 * writes to, or as a key it still owes a provider delete: the key of a
 * failed row not yet cleaned up, or one of its `strays` (late-link strays
 * included).
 *
 * A key owed a delete stays taken until the delete has run, so no new
 * owner can appear between the cleanup's load and its provider delete and
 * lose its bytes to it. An app key can therefore not be reused until its
 * cleanup ran (for a late-link stray, up to the store's `uploadTtl`): the
 * old upload link can still write it until then.
 */
export async function keyHeld(
  ctx: Pick<QueryCtx, "db">,
  store: string,
  key: string,
  except?: Id<"objects">,
): Promise<boolean> {
  const rows = await rowsAtKey(ctx, store, key);
  const owes = (r: Doc<"objects">) =>
    LIVE.has(r.status) || (r.status === "failed" && r.purgeAt === undefined);
  if (rows.some((r) => r._id !== except && owes(r))) return true;
  const replacing = await ctx.db
    .query("objects")
    .withIndex("by_store_replacing_key", (q) =>
      q.eq("store", store).eq("replacing.key", key),
    )
    .collect();
  if (replacing.some((r) => r._id !== except)) return true;
  const strays = await ctx.db
    .query("strayKeys")
    .withIndex("by_store_key", (q) => q.eq("store", store).eq("key", key))
    .collect();
  return strays.some((s) => s.object !== except);
}

/**
 * The stores whose keys share `store`'s key space: for an app store, every
 * app store any recorded config declares (`appStores`), since they all
 * hold the app's storage ids; for any other store, the store alone.
 */
export async function appKeySpace(
  ctx: Pick<QueryCtx, "db">,
  store: Pick<NamedStore, "name" | "config">,
): Promise<string[]> {
  if (filesOf(store.config) !== "app") return [store.name];
  return [...new Set([store.name, ...(await appStores(ctx)).keys()])];
}

/**
 * The key space a row's key lives in: `appKeySpace` of its store, per the
 * config it was created under (`store`, from `configForRow`); with that
 * config missing, the row's store alone.
 */
export async function rowKeySpace(
  ctx: Pick<QueryCtx, "db">,
  row: Pick<Doc<"objects">, "store">,
  store: Pick<NamedStore, "name" | "config"> | null,
): Promise<string[]> {
  return store === null ? [row.store] : await appKeySpace(ctx, store);
}

/** `keyHeld` in any of `stores` (a key space, `appKeySpace`). */
export async function keyHeldIn(
  ctx: Pick<QueryCtx, "db">,
  stores: string[],
  key: string,
  except?: Id<"objects">,
): Promise<boolean> {
  for (const name of stores) {
    if (await keyHeld(ctx, name, key, except)) return true;
  }
  return false;
}

/**
 * `keyHeld` over the key space `key` lives in (`appKeySpace`): for an app
 * store a key any app store holds is held; for any other store, its own.
 */
export async function keyHeldInFiles(
  ctx: Pick<QueryCtx, "db">,
  store: Pick<NamedStore, "name" | "config">,
  key: string,
  except?: Id<"objects">,
): Promise<boolean> {
  return await keyHeldIn(ctx, await appKeySpace(ctx, store), key, except);
}

/**
 * Whether an `immutable` store keeps `key` taken for good: a row of any
 * status is at it in the store (`rows`, read here when not given), or it was
 * retired once none was left (`retiredKeys`). Never on any other store.
 */
export async function immutableKeyTaken(
  ctx: Pick<QueryCtx, "db">,
  store: Pick<NamedStore, "name" | "config">,
  key: string,
  rows?: readonly Doc<"objects">[],
): Promise<boolean> {
  if (!store.config.immutable) return false;
  const at = rows ?? (await rowsAtKey(ctx, store.name, key));
  return at.length > 0 || (await isRetired(ctx, store.name, key));
}

/**
 * Refuses, with `KEY_TAKEN`, to register the app's file `key` in the app
 * store `store` (`register`, `completeUpload`) when adoption would skip it
 * as held: another object of any app store holds it (`keyHeldInFiles`), or
 * the store is `immutable` and one of its objects ever held it
 * (`immutableKeyTaken`).
 */
export async function assertAppFileFree(
  ctx: Pick<QueryCtx, "db">,
  store: Pick<NamedStore, "name" | "config">,
  key: string,
): Promise<void> {
  if (
    (await keyHeldInFiles(ctx, store, key)) ||
    (await immutableKeyTaken(ctx, store, key))
  ) {
    throw new ObjectsError(
      "KEY_TAKEN",
      `the app's file ${key} is already registered in an app store`,
    );
  }
}

/**
 * Whether the file at a row's own key (`own`) or at its open replacement's
 * key (`replacement`) is one a caller named and nobody verified: on an app
 * store, a storage id an upload or a replacement got from `completeUpload`
 * (an upload's row keeps `origin: "upload"` and has never been ready; a
 * replacement is marked `callerNamed`). It may be any file of the app's,
 * so the component never deletes it. `store` is the row's, from the config
 * it was created under (`null` when that is missing: then nothing is
 * deleted anyway).
 */
export function namedByCaller(
  store: Pick<NamedStore, "config"> | null,
  row: Pick<Doc<"objects">, "key" | "origin" | "readyAt" | "replacing">,
  which: "own" | "replacement",
): boolean {
  if (store === null || filesOf(store.config) !== "app") return false;
  if (which === "replacement") {
    return (
      row.replacing?.key !== undefined && row.replacing.callerNamed === true
    );
  }
  return (
    row.key !== undefined &&
    row.origin === "upload" &&
    row.readyAt === undefined
  );
}

/**
 * Refuses, with `KEY_TAKEN`, to record `key` on an app store's `row` as the
 * key of a file the component just wrote while another row of any app store
 * holds it. Convex never reuses a storage id, so only a claim racing the
 * write can hold it: the file is that claim's, left to it and never deleted
 * (the refusal fails the write before anything is recorded). Any other
 * store records the key as it always has.
 */
export async function assertWrittenKeyFree(
  ctx: Pick<QueryCtx, "db">,
  row: Doc<"objects">,
  key: string,
): Promise<void> {
  const found = await configForRow(ctx, row);
  if (found === null || filesOf(found.store.config) !== "app") return;
  if (await keyHeldInFiles(ctx, found.store, key, row._id)) {
    throw new ObjectsError(
      "KEY_TAKEN",
      `key "${key}" is held by another object`,
    );
  }
}

/**
 * The row a ref names: by id, or by `(store, key)` within the ref's tenant
 * (the live row, else the newest tombstone or failure). A key-form ref sees
 * only rows whose `tenant` equals its own, so no tenant sees only tenantless
 * rows. `null` for anything unregistered there. A row a move left behind
 * (`movedTo`) is the register's own, never the app's: no ref names it.
 */
export async function resolveRef(
  ctx: Pick<QueryCtx, "db">,
  ref: ObjectRef | string,
): Promise<Doc<"objects"> | null> {
  if (typeof ref === "string") {
    const id = ctx.db.normalizeId("objects", ref);
    const row = id === null ? null : await ctx.db.get(id);
    return row?.movedTo === undefined ? row : null;
  }
  const rows = (await rowsAtKey(ctx, ref.store, ref.key)).filter(
    (r) => r.tenant === ref.tenant && r.movedTo === undefined,
  );
  return rows.find((r) => LIVE.has(r.status)) ?? rows.at(-1) ?? null;
}

/** What the app sees of a row; never a link. */
export function toInfo(row: Doc<"objects">): ObjectInfo {
  const info: ObjectInfo = {
    id: row._id as unknown as ObjectId,
    store: row.store,
    owner: row.owner,
    status: row.status,
    origin: row.origin,
    createdAt: row.createdAt,
  };
  const optional = [
    "key",
    "tenant",
    "size",
    "contentType",
    "etag",
    "metadata",
    "readyAt",
    "expiresAt",
    "deletedAt",
    "failure",
    "forgotten",
  ] as const;
  for (const field of optional) {
    if (row[field] !== undefined) {
      (info as Record<string, unknown>)[field] = row[field];
    }
  }
  // The row keeps `declaredSize` after verification, failure and deletion:
  // the app sees it only while the object is pending.
  if (row.status === "pending" && row.declaredSize !== undefined) {
    info.declaredSize = row.declaredSize;
  }
  return info;
}

/** An object by id or `{ store, key }`; `null` when unregistered. */
export const get = query({
  args: { ref: vObjectRef },
  returns: v.union(v.null(), vObjectInfo),
  handler: async (ctx, { ref }) => {
    const row = await resolveRef(ctx, ref);
    return row === null ? null : toInfo(row);
  },
});

/**
 * An owner's objects, every status; optionally in one store. In one store
 * oldest first; without `store`, by store name, then oldest first. Never a
 * row a move left behind.
 */
export const list = query({
  args: {
    owner: v.string(),
    tenant: v.optional(v.string()),
    store: v.optional(v.string()),
    paginationOpts: paginationOptsValidator,
  },
  returns: paginationResultValidator(vObjectInfo),
  handler: async (ctx, { owner, tenant, store, paginationOpts }) => {
    const result = await ctx.db
      .query("objects")
      .withIndex("by_owner", (q) => {
        const byOwner = q.eq("tenant", tenant).eq("owner", owner);
        return store === undefined ? byOwner : byOwner.eq("store", store);
      })
      .filter((q) => q.eq(q.field("movedTo"), undefined))
      .paginate(paginationOpts);
    return { ...result, page: result.page.map(toInfo) };
  },
});

/**
 * The registered objects of one tenant whose key starts with `prefix`, in
 * key order, every status, never a row a move left behind.
 */
export const listPrefix = query({
  args: {
    config: vRuntimeConfig,
    store: v.string(),
    prefix: v.string(),
    tenant: v.optional(v.string()),
    paginationOpts: paginationOptsValidator,
  },
  returns: paginationResultValidator(vObjectInfo),
  handler: async (
    ctx,
    { config, store: name, prefix, tenant, paginationOpts },
  ) => {
    const store = storeOf(config, name);
    // A Convex store's keys are storage ids: no prefix means anything.
    if (!store.caps.appKeys) {
      throw capabilityError("appKeys", "listing a key prefix");
    }
    if (prefix !== "") assertPrefix(store, prefix);
    const range = prefixRange(prefix);
    // One tenant's range of its own index: other tenants' rows are never
    // read. A move's leftovers are read and left out, so a page may hold
    // fewer than `numItems`.
    const result = await ctx.db
      .query("objects")
      .withIndex("by_store_tenant_key", (q) => {
        const from = q
          .eq("store", name)
          .eq("tenant", tenant)
          .gte("key", range.gte);
        return range.lt === undefined ? from : from.lt("key", range.lt);
      })
      .filter((q) => q.eq(q.field("movedTo"), undefined))
      .paginate(paginationOpts);
    return { ...result, page: result.page.map(toInfo) };
  },
});

/**
 * An owner's quota totals in a store (and its tenant's), pending uploads
 * included, with the limits of the config the caller passes; `null` for a
 * store with no quota. Reads the counters, so it stays reactive and costs
 * one index read per scope.
 */
export const usage = query({
  args: {
    config: vRuntimeConfig,
    store: v.string(),
    owner: v.string(),
    tenant: v.optional(v.string()),
  },
  returns: vQuotaUsage,
  handler: async (ctx, { config, store, owner, tenant }) =>
    await usageOf(ctx, storeOf(config, store), tenant, owner),
});
