import { vOnCompleteArgs } from "@convex-dev/workpool";
import { v } from "convex/values";
import { filesOf } from "../../providers/presets.js";
import type { ObjectsErrorData } from "../../shared/types.js";
import { vJobKind } from "../../shared/validators.js";
import { internal } from "../_generated/api.js";
import type { Doc, Id } from "../_generated/dataModel.js";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
} from "../_generated/server.js";
import { configForRow, storeOf } from "../config.js";
import { scrubError } from "../credentials.js";
import { assertWrittenKeyFree } from "../queries.js";
import { addStray, scheduleStrays, syncStrayKeys } from "../strays.js";
import { acceptUpload, rejectUpload } from "../verify.js";
import {
  type CopyParams,
  destInput,
  refuseChanging,
  registerDest,
} from "./copy.js";
import { addBytes, enqueueStep, jobConfig, settleItem } from "./jobs.js";
import { repoint } from "./move.js";
import {
  mismatch,
  permanent,
  running,
  type SideInfo,
  side,
  sideOf,
  sourceUnchanged,
  vMethod,
  vSide,
} from "./sides.js";
import { streamCopy } from "./transfer.js";

/**
 * A job's pool steps on the `transfer` pool and their settlement: loading
 * an item, its first step (`begin`), saving a transfer's progress, failing
 * or finishing it, and the step action itself.
 */

/**
 * What a copy or move step needs: the item's state, the object's type and
 * disposition, and both sides' stores (the source from the config its row
 * was created under, the destination from the job's). `null` once the item
 * has settled or its job has finished.
 */
export const load = internalQuery({
  args: { item: v.id("jobItems") },
  returns: v.union(
    v.null(),
    v.object({
      kind: vJobKind,
      status: v.union(v.literal("queued"), v.literal("running")),
      key: v.string(),
      size: v.optional(v.number()),
      destKey: v.optional(v.string()),
      method: v.optional(vMethod),
      partSize: v.optional(v.number()),
      uploadId: v.optional(v.string()),
      nextPart: v.optional(v.number()),
      etags: v.array(v.string()),
      srcEtag: v.optional(v.string()),
      contentType: v.optional(v.string()),
      contentDisposition: v.optional(v.string()),
      source: v.optional(vSide),
      dest: v.optional(vSide),
    }),
  ),
  handler: async (ctx, { item: id }) => {
    const item = await ctx.db.get(id);
    if (item === null) return null;
    if (item.status !== "queued" && item.status !== "running") return null;
    const job = await ctx.db.get(item.jobId);
    if (job?.status !== "running") return null;
    const config = await jobConfig(ctx, job);
    const params = job.params as Partial<CopyParams>;
    const object =
      item.objectId === undefined ? null : await ctx.db.get(item.objectId);
    // Once begun, every step writes the type the destination row was
    // registered with (none for a type-less key copy), not the source's
    // current one (a type change may complete meanwhile; `sourceUnchanged`
    // then fails the item).
    const destRow =
      item.destId === undefined ? null : await ctx.db.get(item.destId);
    const contentType =
      destRow === null ? object?.contentType : destRow.contentType;
    const own = object === null ? null : await configForRow(ctx, object);
    let source: SideInfo | undefined;
    let dest: SideInfo | undefined;
    if (object !== null) {
      source = sideOf(own?.config ?? null, object.store, object.tenant);
    }
    if (params.to) dest = sideOf(config, params.to.store, object?.tenant);
    const { size, destKey, method, partSize, uploadId, nextPart, srcEtag } =
      item;
    return {
      kind: job.kind,
      status: item.status,
      key: item.key,
      etags: item.etags,
      ...(size === undefined ? {} : { size }),
      ...(destKey === undefined ? {} : { destKey }),
      ...(method === undefined ? {} : { method }),
      ...(partSize === undefined ? {} : { partSize }),
      ...(uploadId === undefined ? {} : { uploadId }),
      ...(nextPart === undefined ? {} : { nextPart }),
      ...(srcEtag === undefined ? {} : { srcEtag }),
      ...(contentType === undefined ? {} : { contentType }),
      ...(object?.contentDisposition === undefined
        ? {}
        : { contentDisposition: object.contentDisposition }),
      ...(source === undefined ? {} : { source }),
      ...(dest === undefined ? {} : { dest }),
    };
  },
});

/**
 * An item's first step: checks its object and registers what it writes,
 * then marks it `running`. The destination row is inserted as a pending
 * upload would be (the destination's limits, types, key rules and quota;
 * the source's size, type and disposition), held by the job
 * (`completedBy: "app"`) so the sweep leaves it to the job (`registerDest`).
 * A key copy registered it at the call: its source must be as it was then.
 * An object gone meanwhile settles the item as `missing`. One being
 * replaced, or anything the destination refuses, throws (nothing is
 * written): the step then fails the item at once (`NOT_READY`,
 * `KEY_TAKEN`, `QUOTA` and the rest are permanent), cleaning up a
 * destination registered at the call.
 */
export const begin = internalMutation({
  args: { item: v.id("jobItems") },
  returns: v.null(),
  handler: async (ctx, { item: id }) => {
    const item = await ctx.db.get(id);
    if (item?.status !== "queued") return null;
    const job = await ctx.db.get(item.jobId);
    if (job?.status !== "running") return null;
    const row =
      item.objectId === undefined ? null : await ctx.db.get(item.objectId);
    if (
      row === null ||
      row.key === undefined ||
      (row.status !== "ready" && row.status !== "replacing")
    ) {
      await failItem(ctx, id, "the object is gone", "missing");
      return null;
    }
    // A replacement is open (in place, its bytes are neither version):
    // the transfer waits for it to settle, as `finish` would refuse it.
    refuseChanging(row);
    const base = {
      status: "running" as const,
      key: row.key,
      srcStore: row.store,
      ...(row.etag === undefined ? {} : { srcEtag: row.etag }),
      ...(row.size === undefined ? {} : { size: row.size }),
      srcType: row.contentType ?? null,
    };
    if (item.destId !== undefined) {
      // Registered at the call with the source's size and type then. A
      // copy reads the object wherever it is now (as in 0.2.1); a move
      // repoints the object, so it must still be where the call saw it.
      const moved =
        job.kind === "move" &&
        ((item.srcStore !== undefined && row.store !== item.srcStore) ||
          row.key !== item.key);
      if (
        moved ||
        row.etag !== item.srcEtag ||
        row.size !== item.size ||
        (row.contentType ?? null) !== item.srcType
      ) {
        await failItem(
          ctx,
          id,
          `the source changed before the ${job.kind === "move" ? "move" : "copy"} began`,
        );
        return null;
      }
      await ctx.db.patch(id, base);
      return null;
    }
    const config = await jobConfig(ctx, job);
    if (config === null) {
      throw new Error(
        `job ${job._id}: the config it was started under is missing`,
      );
    }
    const params = job.params as CopyParams;
    const dest = storeOf(config, params.to.store);
    const { id: destId, key } = await registerDest(
      ctx,
      job.configHash,
      dest,
      destInput(
        job.kind === "copy" ? "copy" : "move",
        row as typeof row & { key: string },
        params,
      ),
    );
    await ctx.db.patch(id, {
      ...base,
      destId,
      ...(key === undefined ? {} : { destKey: key }),
    });
    return null;
  },
});

/** The first step chose how the item's bytes move. */
export const chose = internalMutation({
  args: {
    item: v.id("jobItems"),
    method: vMethod,
    partSize: v.optional(v.number()),
  },
  returns: v.boolean(),
  handler: async (ctx, { item: id, method, partSize }) => {
    const live = await running(ctx, id);
    if (live === null) return false;
    await ctx.db.patch(id, {
      method,
      ...(partSize === undefined ? {} : { partSize }),
    });
    return true;
  },
});

/**
 * The destination's multipart upload was created: recorded on the item
 * (for later steps) and on the destination row (for its cleanup, if the
 * item fails).
 */
export const started = internalMutation({
  args: { item: v.id("jobItems"), uploadId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { item: id, uploadId }) => {
    const live = await running(ctx, id);
    if (live === null || live.item.uploadId !== undefined) return false;
    const { destId } = live.item;
    const dest = destId === undefined ? null : await ctx.db.get(destId);
    if (dest?.status !== "pending") return false;
    await ctx.db.patch(id, { uploadId, nextPart: 1, etags: [] });
    await ctx.db.patch(dest._id, { uploadId });
    return true;
  },
});

/**
 * Part `partNumber` landed: its etag is kept and its bytes counted (item
 * and job, readable mid-run), and unless it was the last the next step is
 * queued. A part reported twice (a retried step) counts once.
 */
export const partDone = internalMutation({
  args: {
    item: v.id("jobItems"),
    partNumber: v.number(),
    etag: v.string(),
    bytes: v.number(),
    last: v.boolean(),
  },
  returns: v.boolean(),
  handler: async (ctx, { item: id, partNumber, etag, bytes, last }) => {
    const live = await running(ctx, id);
    if (live === null || live.item.nextPart !== partNumber) return false;
    const { item } = live;
    await ctx.db.patch(id, {
      etags: [...item.etags, etag],
      nextPart: partNumber + 1,
      bytesDone: item.bytesDone + bytes,
    });
    await addBytes(ctx, item, bytes);
    if (!last) await enqueueStep(ctx, id);
    return true;
  },
});

/**
 * A Convex destination chose the storage id the bytes went to: recorded on
 * the destination row as its key, so a failure cleans it up. One another
 * row holds is refused (`assertWrittenKeyFree`), failing the item.
 */
export const recordKey = internalMutation({
  args: { item: v.id("jobItems"), key: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { item: id, key }) => {
    const live = await running(ctx, id);
    if (live === null) return false;
    const { item } = live;
    const dest =
      item.destId === undefined ? null : await ctx.db.get(item.destId);
    if (dest?.status !== "pending" || dest.key !== undefined) return false;
    await assertWrittenKeyFree(ctx, dest, key);
    await ctx.db.patch(dest._id, { key });
    await ctx.db.patch(id, { destKey: key });
    return true;
  },
});

/**
 * Cleans up what a failing item wrote: a destination row still pending
 * fails (its quota released, its bytes deleted and any open multipart
 * aborted by its cleanup, now); one deleted meanwhile gets the written key
 * as a stray. Then the item settles as `failed` (`missing` for an object
 * gone before the item began).
 */
async function failItem(
  ctx: MutationCtx,
  id: Id<"jobItems">,
  reason: string,
  status: "failed" | "missing" = "failed",
): Promise<void> {
  const item = await ctx.db.get(id);
  if (
    item === null ||
    (item.status !== "queued" && item.status !== "running")
  ) {
    return;
  }
  if (item.destId !== undefined) {
    const dest = await ctx.db.get(item.destId);
    if (dest?.status === "pending") {
      await rejectUpload(ctx, { id: dest._id, reason, uploadOpen: true });
    } else if (
      (dest?.status === "deleting" || dest?.status === "deleted") &&
      item.destKey !== undefined &&
      item.destKey !== dest.key
    ) {
      const s = { key: item.destKey };
      await ctx.db.patch(dest._id, { strays: addStray(dest.strays, s) });
      await syncStrayKeys(ctx, dest._id);
      await scheduleStrays(ctx, dest._id, [s], Date.now());
    }
  }
  await settleItem(ctx, id, { status, error: reason });
}

/** A step met a failure retrying won't fix: the item fails with the reason. */
export const fail = internalMutation({
  args: { item: v.id("jobItems"), reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { item, reason }) => {
    await failItem(ctx, item, reason);
    return null;
  },
});

/**
 * The pool's verdict on a step. One whose retries ran out (or that was
 * canceled) fails its item with the scrubbed reason; the job carries on
 * with the rest.
 */
export const stepFinished = internalMutation({
  args: vOnCompleteArgs(v.object({ item: v.id("jobItems") })),
  returns: v.null(),
  handler: async (ctx, { context, result }) => {
    if (result.kind === "success") return null;
    let reason = "the transfer was canceled";
    if (result.kind === "failed") {
      const data = result.errorData as Partial<ObjectsErrorData> | undefined;
      reason = `the transfer failed: ${typeof data?.message === "string" ? data.message : result.error}`;
    }
    await failItem(ctx, context.item, reason);
    return null;
  },
});

/**
 * The item's bytes are at the destination and verified (`key`, with the
 * real size and etag), from a source unchanged since the item began. A
 * copy is accepted as an upload is (`ready`, expiry, `onUploaded`); a move
 * repoints the object to the destination, then deletes the source
 * (`repoint`). Then the item is done; if the destination is refused
 * (quota, a key another object now holds) or the source changed, it fails
 * and the destination is cleaned up.
 */
export const finish = internalMutation({
  args: {
    item: v.id("jobItems"),
    key: v.string(),
    size: v.number(),
    etag: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, { item: id, key, size, etag }) => {
    const live = await running(ctx, id);
    if (live === null) return null;
    const { item, job } = live;
    let reason: string | null = null;
    if (job.kind === "move") {
      const { to } = job.params as CopyParams;
      reason = await repoint(
        ctx,
        item,
        key,
        size,
        etag,
        to.contentType !== undefined,
      );
    } else {
      reason = await accepted(ctx, item, key, size, etag);
    }
    if (reason !== null) await failItem(ctx, id, reason);
    else await settleItem(ctx, id, { status: "done", bytes: size });
    return null;
  },
});

/**
 * A copy's destination accepted as an upload is, if its source is
 * unchanged since the item began; the reason otherwise, including a
 * refusal `acceptUpload` settled itself (another object holds the key).
 */
async function accepted(
  ctx: MutationCtx,
  item: Doc<"jobItems">,
  key: string,
  size: number,
  etag: string,
): Promise<string | null> {
  if (item.destId === undefined) return "the item has no destination";
  const object =
    item.objectId === undefined ? null : await ctx.db.get(item.objectId);
  const pinned = await ctx.db.get(item.destId);
  if (object === null || !sourceUnchanged(object, item, pinned?.contentType)) {
    return "the source changed during the copy";
  }
  const reason = await acceptUpload(ctx, { id: item.destId, key, size, etag });
  if (reason !== null) return reason;
  const dest = await ctx.db.get(item.destId);
  if (dest?.status === "ready" && dest.key === key) return null;
  return dest?.failure ?? "the destination was removed while it was written";
}

/**
 * One pool step of a copy or move item: its first registers what it writes
 * (`begin`); then its bytes move (`streamCopy`: the whole object, or one
 * multipart part), every read of an S3 source conditional on the etag it
 * had when the item began. Once the bytes are all there they are verified
 * by a HEAD and the item finishes (`finish`). A failure retrying won't fix
 * fails the item at once; any other throws, scrubbed of every credential,
 * for the pool to retry.
 */
export const step = internalAction({
  args: { item: v.id("jobItems") },
  returns: v.null(),
  handler: async (ctx, { item }) => {
    let job = await ctx.runQuery(internal.jobs.steps.load, { item });
    if (job === null) return null;
    const secrets: string[] = [];
    const remember = (s: string[]) => {
      secrets.push(...s);
    };
    try {
      if (job.status === "queued") {
        await ctx.runMutation(internal.jobs.steps.begin, { item });
        job = await ctx.runQuery(internal.jobs.steps.load, { item });
        if (job?.status !== "running") return null;
      }
      const src = await side(ctx, job.source, remember);
      const dst = await side(ctx, job.dest, remember);
      const size = job.size ?? 0;
      const { contentType } = job;
      const { cacheControl } = dst.config;
      const headers = {
        ...(contentType === undefined ? {} : { contentType }),
        ...(cacheControl === undefined ? {} : { cacheControl }),
        ...(job.contentDisposition === undefined
          ? {}
          : { contentDisposition: job.contentDisposition }),
      };
      // A typed copy replaces the metadata with what the register says;
      // a type-less one (a key copy of a source without a type, refused
      // where a store or the object needs headers written) copies it.
      const copyHeaders = contentType === undefined ? {} : headers;
      const outcome = await streamCopy(
        src,
        dst,
        {
          kind: job.kind === "move" ? "move" : "copy",
          fromKey: job.key,
          ...(job.destKey === undefined ? {} : { toKey: job.destKey }),
          size,
          headers,
          copyHeaders,
          // A Convex file never changes under its id (its etag is a sha256).
          ...(job.srcEtag === undefined || filesOf(src.config) !== "s3"
            ? {}
            : { ifMatch: job.srcEtag }),
        },
        {
          ...(job.method === undefined ? {} : { method: job.method }),
          ...(job.partSize === undefined ? {} : { partSize: job.partSize }),
          ...(job.uploadId === undefined ? {} : { uploadId: job.uploadId }),
          ...(job.nextPart === undefined ? {} : { nextPart: job.nextPart }),
          etags: job.etags,
        },
        {
          chose: (method, partSize) =>
            ctx.runMutation(internal.jobs.steps.chose, {
              item,
              method,
              ...(partSize === undefined ? {} : { partSize }),
            }),
          started: (uploadId) =>
            ctx.runMutation(internal.jobs.steps.started, { item, uploadId }),
          part: (partNumber, etag, bytes, last) =>
            ctx.runMutation(internal.jobs.steps.partDone, {
              item,
              partNumber,
              etag,
              bytes,
              last,
            }),
          written: (key) =>
            ctx.runMutation(internal.jobs.steps.recordKey, { item, key }),
        },
      );
      if (outcome.kind === "continue") return null;
      const wrong = mismatch(
        dst.config,
        dst.name,
        outcome.meta,
        size,
        undefined,
      );
      if (wrong !== null || outcome.meta === null) {
        await ctx.runMutation(internal.jobs.steps.fail, {
          item,
          reason: wrong ?? "nothing was found at the destination",
        });
        return null;
      }
      await ctx.runMutation(internal.jobs.steps.finish, {
        item,
        key: outcome.key,
        size: outcome.meta.size,
        etag: outcome.meta.etag,
      });
      return null;
    } catch (e) {
      const error = scrubError(e, secrets);
      if (permanent(error)) {
        await ctx.runMutation(internal.jobs.steps.fail, {
          item,
          reason: error.data.message,
        });
        return null;
      }
      throw error;
    }
  },
});
