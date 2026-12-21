import {
  paginationOptsValidator,
  paginationResultValidator,
} from "convex/server";
import { v } from "convex/values";
import { filesOf } from "../providers/presets.js";
import { capabilityError } from "../providers/s3/errors.js";
import { prefixRange } from "../shared/keys.js";
import type {
  ObjectId,
  ObjectInfo,
  ObjectRef,
  ObjectStatus,
} from "../shared/types.js";
import {
  vObjectInfo,
  vObjectRef,
  vQuotaUsage,
  vRuntimeConfig,
} from "../shared/validators.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import { type QueryCtx, query } from "./_generated/server.js";
import { appStores, assertPrefix, type NamedStore, storeOf } from "./config.js";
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
 * `keyHeld` over the key space `key` lives in: every app store shares the
 * app's storage ids (`appStores`), so for an app store a key any app store
 * holds is held; for any other store, its own.
 */
export async function keyHeldInFiles(
  ctx: Pick<QueryCtx, "db">,
  store: Pick<NamedStore, "name" | "config">,
  key: string,
  except?: Id<"objects">,
): Promise<boolean> {
  if (filesOf(store.config) !== "app") {
    return await keyHeld(ctx, store.name, key, except);
  }
  const names = new Set([store.name, ...(await appStores(ctx)).keys()]);
  for (const name of names) {
    if (await keyHeld(ctx, name, key, except)) return true;
  }
  return false;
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
