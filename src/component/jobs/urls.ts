import { v } from "convex/values";
import { ObjectsError } from "../../shared/types.js";
import { vObjectRef, vRuntimeConfig } from "../../shared/validators.js";
import { internal } from "../_generated/api.js";
import type { Doc, Id } from "../_generated/dataModel.js";
import {
  type ActionCtx,
  internalMutation,
  type MutationCtx,
  mutation,
} from "../_generated/server.js";
import { configForRow, recordConfig, storeOf } from "../config.js";
import { addStray, scheduleStrays, syncStrayKeys } from "../strays.js";
import { checkSize } from "../uploadChecks.js";
import { insertPending } from "../uploads.js";
import { adjust, reserve } from "../usage.js";
import { readyRow } from "./copy.js";
import { createJob, enqueueStep, insertItem } from "./jobs.js";
import { running } from "./sides.js";
import type { Side } from "./transfer.js";

/**
 * URL transfers (`copyToUrl`, `restoreFromUrl`, `createFromUrl`): one
 * object streamed to or from a URL in one request.
 */

export type UrlParams = { url: string; headers?: Record<string, string> };

/**
 * Streams a registered object to a URL someone else signed (Publish's
 * backups: the instance never holds a backup credential), in one PUT with
 * `headers` and `content-length`, as a job; returns its id. One request
 * can't resume, so the object must stream within one action's run time.
 * The URL and headers are dropped from the job once it finishes.
 */
export const copyToUrl = mutation({
  args: {
    config: vRuntimeConfig,
    ref: vObjectRef,
    url: v.string(),
    headers: v.optional(v.record(v.string(), v.string())),
  },
  returns: v.string(),
  handler: async (ctx, { config, ref, url, headers }) => {
    await recordConfig(ctx, config);
    const row = await readyRow(ctx, ref);
    const params: UrlParams = {
      url,
      ...(headers === undefined ? {} : { headers }),
    };
    const jobId = await createJob(ctx, "copyToUrl", config.hash, params);
    const item = await insertItem(ctx, jobId, {
      key: row.key,
      objectId: row._id,
    });
    await enqueueStep(ctx, item);
    return jobId;
  },
});

/**
 * Refills a registered object's bytes from a URL (a signed GET on a
 * backup), keeping its id, as a job; returns its id. The body streams into
 * the object's own key (a new storage id on a Convex store, the old one
 * deleted), then is verified (its length and type, the store's `maxSize`)
 * and the row takes the new size and etag. The URL must answer with
 * `content-length`, else the item fails with "source has no length". No
 * hook runs: the object is the same object.
 */
export const restoreFromUrl = mutation({
  args: { config: vRuntimeConfig, ref: vObjectRef, url: v.string() },
  returns: v.string(),
  handler: async (ctx, { config, ref, url }) => {
    await recordConfig(ctx, config);
    const row = await readyRow(ctx, ref);
    if (row.replacing !== undefined) {
      throw new ObjectsError(
        "NOT_READY",
        `object ${row._id} is being replaced`,
      );
    }
    const jobId = await createJob(ctx, "restore", config.hash, { url });
    const item = await insertItem(ctx, jobId, {
      key: row.key,
      objectId: row._id,
    });
    await enqueueStep(ctx, item);
    return jobId;
  },
});

/**
 * Registers a new object as `pending` (`origin: "url"`, checked as an
 * upload is) and fills it from a URL in one streamed request, as a job;
 * returns the job and the object's id. The URL must answer with
 * `content-length` ("source has no length" otherwise); its length is
 * checked against `maxSize` and the quota before a byte is written. Once
 * verified the object is `ready` and `onUploaded` runs; if the transfer
 * fails the object is `failed` with the reason.
 */
export const createFromUrl = mutation({
  args: {
    config: vRuntimeConfig,
    store: v.string(),
    owner: v.string(),
    tenant: v.optional(v.string()),
    key: v.optional(v.string()),
    url: v.string(),
    contentType: v.string(),
  },
  returns: v.object({ jobId: v.string(), id: v.string() }),
  handler: async (ctx, { config, store: name, url, ...input }) => {
    await recordConfig(ctx, config);
    const store = storeOf(config, name);
    const { id, key } = await insertPending(ctx, config.hash, store, input);
    await reserve(ctx, store, input.tenant, input.owner, 0, 1);
    await ctx.db.patch(id, { origin: "url", completedBy: "app" });
    const jobId = await createJob(ctx, "createFromUrl", config.hash, {
      url,
      store: name,
    });
    const item = await insertItem(ctx, jobId, {
      key: key ?? "",
      objectId: id,
      destId: id,
      ...(key === undefined ? {} : { destKey: key }),
    });
    await enqueueStep(ctx, item);
    return { jobId, id };
  },
});

/**
 * A URL's length is known (`createFromUrl`): it is checked against the
 * store's `maxSize` and reserved in the quota before a byte is written.
 */
export const sized = internalMutation({
  args: { item: v.id("jobItems"), size: v.number() },
  returns: v.boolean(),
  handler: async (ctx, { item: id, size }) => {
    const live = await running(ctx, id);
    if (live === null) return false;
    const { destId } = live.item;
    const dest = destId === undefined ? null : await ctx.db.get(destId);
    if (dest?.status !== "pending") return false;
    const found = await configForRow(ctx, dest);
    if (found === null) {
      throw new Error(`object ${dest._id}: its config is missing`);
    }
    checkSize(found.store, size);
    const held = dest.declaredSize ?? 0;
    await reserve(
      ctx,
      found.store,
      dest.tenant,
      dest.owner,
      size - held,
      0,
      "bytes",
    );
    await ctx.db.patch(dest._id, { declaredSize: size });
    await ctx.db.patch(id, { size });
    return true;
  },
});

/**
 * A restore's bytes are verified at `key`: the object takes their size
 * (the quota adjusted, unchecked: the object already counted) and etag.
 * On a Convex store `key` is a new storage id: the object moves to it and
 * its old file becomes a stray. The object must still be ready at its key.
 */
export async function restored(
  ctx: MutationCtx,
  item: Doc<"jobItems">,
  key: string,
  size: number,
  etag: string,
): Promise<string | null> {
  const row =
    item.objectId === undefined ? null : await ctx.db.get(item.objectId);
  const moved = item.destKey !== undefined && item.destKey === key;
  if (
    row === null ||
    row.status !== "ready" ||
    row.replacing !== undefined ||
    row.key !== item.key ||
    (!moved && row.key !== key)
  ) {
    return "the object changed while it was restored";
  }
  const found = await configForRow(ctx, row);
  if (found !== null && size !== row.size) {
    await adjust(ctx, found.store, row.tenant, row.owner, {
      bytes: size - (row.size ?? 0),
    });
  }
  const old = { key: item.key };
  await ctx.db.patch(row._id, {
    key,
    size,
    etag,
    failure: undefined,
    ...(moved ? { strays: addStray(row.strays, old) } : {}),
  });
  await ctx.db.patch(item._id, { destKey: undefined });
  if (moved) {
    await syncStrayKeys(ctx, row._id);
    await scheduleStrays(ctx, row._id, [old], Date.now());
  }
  return null;
}

/** Writes a URL's body (`size` bytes) to `dst`'s key, or a new Convex file; returns the key written. */
export async function writeFromUrl(
  ctx: ActionCtx,
  item: Id<"jobItems">,
  dst: Side,
  key: string | undefined,
  body: ReadableStream,
  size: number,
  headers: { contentType?: string; contentDisposition?: string },
): Promise<string | null> {
  if (size > dst.caps.maxSinglePut) {
    await body.cancel();
    throw new ObjectsError(
      "TOO_LARGE",
      `${size} bytes is over store "${dst.name}"'s single-upload limit of ${dst.caps.maxSinglePut}`,
    );
  }
  const { cacheControl } = dst.config;
  const { etag } = await dst.adapter.put(dst.actx, key ?? "", body, {
    contentLength: size,
    ...headers,
    ...(cacheControl === undefined ? {} : { cacheControl }),
  });
  if (key !== undefined) return key;
  if (
    !(await ctx.runMutation(internal.jobs.steps.recordKey, { item, key: etag }))
  ) {
    await dst.adapter.delete(dst.actx, etag);
    return null;
  }
  return etag;
}
