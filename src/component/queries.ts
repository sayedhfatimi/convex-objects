import {
  paginationOptsValidator,
  paginationResultValidator,
} from "convex/server";
import { v } from "convex/values";
import type {
  ObjectId,
  ObjectInfo,
  ObjectRef,
  ObjectStatus,
} from "../shared/types.js";
import { vObjectInfo, vObjectRef } from "../shared/validators.js";
import type { Doc } from "./_generated/dataModel.js";
import { type QueryCtx, query } from "./_generated/server.js";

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

/** Every row ever registered at `(store, key)`, oldest first: a live one, plus tombstones and failures. */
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
 * The row a ref names: by id, or by `(store, key)` (the live row, else the
 * newest tombstone or failure). `null` for anything unregistered.
 */
export async function resolveRef(
  ctx: Pick<QueryCtx, "db">,
  ref: ObjectRef | string,
): Promise<Doc<"objects"> | null> {
  if (typeof ref === "string") {
    const id = ctx.db.normalizeId("objects", ref);
    return id === null ? null : await ctx.db.get(id);
  }
  const rows = await rowsAtKey(ctx, ref.store, ref.key);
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
  ] as const;
  for (const field of optional) {
    if (row[field] !== undefined) {
      (info as Record<string, unknown>)[field] = row[field];
    }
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

/** An owner's objects, every status, oldest first; optionally in one store. */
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
      .paginate(paginationOpts);
    return { ...result, page: result.page.map(toInfo) };
  },
});
