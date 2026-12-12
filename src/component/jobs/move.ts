import type { Doc } from "../_generated/dataModel.js";
import type { MutationCtx } from "../_generated/server.js";
import { cleanupPool, startDelete } from "../deletes.js";
import { scheduleStrays, syncStrayKeys } from "../strays.js";
import { sourceUnchanged } from "./sides.js";

/**
 * A move's last step: the object is repointed to its verified destination,
 * keeping its id, and the row left at the old store and key is deleted.
 */

/**
 * A move's destination (`item.destId`, verified at `key`) becomes the
 * object: the object's row takes the destination's store, key, config and
 * etag (and its type, when the move named one), keeping its id, metadata
 * and expiry; the destination row takes the
 * object's old store, key, config, strays and last upload link, and is
 * deleted as any object is, so its bytes go and late links are still
 * cleaned (its strays' cleanups scheduled again under its own id). It is
 * marked `movedTo` the object: hidden from the app, no `onDeleted`, purged
 * once its strays are cleaned. Quota moves with them: the destination's
 * reservation is the object's now, and the old row releases the source's
 * once cleaned. The source must be unchanged since the item began; the
 * reason otherwise.
 */
export async function repoint(
  ctx: MutationCtx,
  item: Doc<"jobItems">,
  key: string,
  size: number,
  etag: string,
  /** The move named the object's new type (`to.contentType`): it takes it. */
  retype = false,
): Promise<string | null> {
  const object =
    item.objectId === undefined ? null : await ctx.db.get(item.objectId);
  const dest = item.destId === undefined ? null : await ctx.db.get(item.destId);
  if (object === null || !sourceUnchanged(object, item, dest?.contentType)) {
    return "the object changed while it was moved";
  }
  if (dest?.status !== "pending" || dest.key !== key) {
    return "the destination was removed while it was written";
  }
  if (size !== object.size) {
    return `${size} bytes arrived, ${object.size} expected`;
  }
  await ctx.db.patch(object._id, {
    store: dest.store,
    key,
    configHash: dest.configHash,
    componentKey: dest.componentKey,
    cacheControl: dest.cacheControl,
    // Only a type the move named: a prefix move of a type-less object
    // registers `application/octet-stream`, which the object never had.
    ...(retype ? { contentType: dest.contentType } : {}),
    etag,
    size,
    linkIssuedAt: undefined,
    strays: undefined,
    failure: undefined,
  });
  await ctx.db.patch(dest._id, {
    store: object.store,
    key: object.key,
    configHash: object.configHash,
    componentKey: object.componentKey,
    cacheControl: object.cacheControl,
    linkIssuedAt: object.linkIssuedAt,
    strays: object.strays,
    etag: object.etag,
    size: object.size,
    declaredSize: object.size,
    uploadId: undefined,
    completedBy: undefined,
    pendingExpiresAt: undefined,
    movedTo: object._id,
  });
  await syncStrayKeys(ctx, object._id);
  await syncStrayKeys(ctx, dest._id);
  // The strays' cleanups were scheduled for the object's id: again for this one.
  await scheduleStrays(ctx, dest._id, object.strays ?? [], Date.now());
  const left = await ctx.db.get(dest._id);
  // A background delete, not one the app asked for.
  if (left !== null) await startDelete(ctx, left, cleanupPool);
  return null;
}
