import { type PaginationResult, paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import type {
  ObjectId,
  ObjectInfo,
  UploadTarget,
} from "../../src/client/index.js";
import { action, mutation, type QueryCtx, query } from "./_generated/server";
import { fileNameStoreNames, objects, storeNames } from "./objects";

/**
 * What the example page calls. Every function takes the owner from
 * `ctx.auth`, never from its arguments, and reaches only the caller's own
 * objects: someone else's id reads as `null`, or throws `not found`.
 */

/** The caller's user id: the identity's `subject`. */
async function callerOf(ctx: { auth: QueryCtx["auth"] }): Promise<string> {
  const identity = await ctx.auth.getUserIdentity();
  if (identity === null) throw new Error("sign in first");
  return identity.subject;
}

/** The object `id` if the caller owns it, else `null` (unknown ids too). */
async function ownObject(
  ctx: Pick<QueryCtx, "auth" | "runQuery">,
  id: string,
): Promise<ObjectInfo | null> {
  const owner = await callerOf(ctx);
  const info = await objects.get(ctx, id as ObjectId);
  return info?.owner === owner ? info : null;
}

/** As `ownObject`, throwing for an object the caller can't reach. */
async function requireOwn(
  ctx: Pick<QueryCtx, "auth" | "runQuery">,
  id: string,
): Promise<ObjectInfo> {
  const info = await ownObject(ctx, id);
  if (info === null) throw new Error("not found");
  return info;
}

/** The stores this deployment declares (no secrets: names only). */
export const stores = query({
  args: {},
  handler: async (): Promise<string[]> => storeNames,
});

/** The declared stores whose download links can carry a file name (`responseOverrides`). */
export const fileNameStores = query({
  args: {},
  handler: async (): Promise<string[]> => fileNameStoreNames,
});

/**
 * Registers an upload for the caller and returns where its bytes go. An
 * action, so a file past the store's multipart threshold gets a URL per
 * part (from a mutation it would throw `CAPABILITY`).
 */
export const startUpload = action({
  args: {
    store: v.string(),
    contentType: v.string(),
    size: v.number(),
    filename: v.optional(v.string()),
  },
  handler: async (
    ctx,
    { store, contentType, size, filename },
  ): Promise<{ id: string; target: UploadTarget }> => {
    const owner = await callerOf(ctx);
    return await objects.createUpload(ctx, {
      store,
      owner,
      contentType,
      size,
      ...(filename === undefined ? {} : { metadata: { filename } }),
    });
  },
});

/** Reports the caller's upload sent: with its parts (multipart) or storage id (Convex). */
export const finishUpload = mutation({
  args: {
    id: v.string(),
    parts: v.optional(
      v.array(v.object({ partNumber: v.number(), etag: v.string() })),
    ),
    storageId: v.optional(v.string()),
  },
  handler: async (ctx, { id, parts, storageId }): Promise<null> => {
    await requireOwn(ctx, id);
    await objects.completeUpload(ctx, {
      id: id as ObjectId,
      ...(parts === undefined ? {} : { parts }),
      ...(storageId === undefined ? {} : { storageId }),
    });
    return null;
  },
});

/**
 * A download link for the caller's object, `null` for anyone else's. `at`
 * is the page's `useTimeBucket()`: it ticks every five minutes, so the
 * subscription re-runs and a long-open page always holds a valid link.
 * `filename` needs a store with `responseOverrides`.
 */
export const downloadUrl = query({
  args: { id: v.string(), at: v.number(), filename: v.optional(v.string()) },
  handler: async (ctx, { id, at, filename }): Promise<string | null> => {
    if ((await ownObject(ctx, id)) === null) return null;
    return await objects.downloadUrl(ctx, id as ObjectId, {
      at,
      ...(filename === undefined ? {} : { filename }),
    });
  },
});

/** The caller's objects, tombstones included: by store, then oldest first. */
export const listMine = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (
    ctx,
    { paginationOpts },
  ): Promise<PaginationResult<ObjectInfo>> =>
    await objects.list(ctx, { owner: await callerOf(ctx), paginationOpts }),
});

/** Deletes the caller's object. */
export const remove = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<null> => {
    await requireOwn(ctx, id);
    await objects.delete(ctx, id as ObjectId);
    return null;
  },
});

/**
 * Moves the caller's object to another store, keeping its id; returns the
 * move's job id. The object is repointed once its bytes there are verified.
 */
export const moveTo = mutation({
  args: { id: v.string(), store: v.string() },
  handler: async (ctx, { id, store }): Promise<string> => {
    await requireOwn(ctx, id);
    return await objects.move(ctx, { from: id as ObjectId, to: { store } });
  },
});
