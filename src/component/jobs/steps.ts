import { vOnCompleteArgs } from "@convex-dev/workpool";
import { v } from "convex/values";
import { adapterKindOf } from "../../providers/presets.js";
import { ObjectsError, type ObjectsErrorData } from "../../shared/types.js";
import { vJobKind } from "../../shared/validators.js";
import { internal } from "../_generated/api.js";
import type { Id } from "../_generated/dataModel.js";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
} from "../_generated/server.js";
import { configForRow, storeOf } from "../config.js";
import { scrubError } from "../credentials.js";
import { addStray, scheduleStrays, syncStrayKeys } from "../strays.js";
import { insertPending, type PendingInput } from "../uploads.js";
import { reserve } from "../usage.js";
import { acceptUpload, rejectUpload } from "../verify.js";
import { type CopyParams, isPrefix } from "./copy.js";
import { addBytes, enqueueStep, jobConfig, settleItem } from "./jobs.js";
import { repoint } from "./move.js";
import {
  mismatch,
  permanent,
  running,
  type SideInfo,
  side,
  sideOf,
  vMethod,
  vSide,
} from "./sides.js";
import { getFromUrl, putToUrl, streamCopy, urlSecrets } from "./transfer.js";
import { restored, type UrlParams, writeFromUrl } from "./urls.js";

/**
 * A job's pool steps on the `transfer` pool and their settlement: loading
 * an item, its first step (`begin`), saving a transfer's progress, failing
 * or finishing it, and the step action itself.
 */

/**
 * What a step needs: the item's state, its job's URL (if any), the object's
 * type and disposition, and both sides' stores (the source from the config
 * its row was created under, the destination from the job's). `null` once
 * the item has settled or its job has finished.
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
      url: v.optional(v.string()),
      headers: v.optional(v.record(v.string(), v.string())),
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
    const params = job.params as Partial<CopyParams & UrlParams>;
    const object =
      item.objectId === undefined ? null : await ctx.db.get(item.objectId);
    const own = object === null ? null : await configForRow(ctx, object);
    let source: SideInfo | undefined;
    let dest: SideInfo | undefined;
    if (object !== null && job.kind !== "createFromUrl") {
      source = sideOf(own?.config ?? null, object.store, object.tenant);
    }
    if ((job.kind === "copy" || job.kind === "move") && params.to) {
      dest = sideOf(config, params.to.store, object?.tenant);
    } else if (job.kind === "restore") {
      dest = source;
    } else if (job.kind === "createFromUrl" && object !== null) {
      dest = sideOf(own?.config ?? null, object.store, object.tenant);
    }
    const { size, destKey, method, partSize, uploadId, nextPart } = item;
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
      ...(params.url === undefined ? {} : { url: params.url }),
      ...(params.headers === undefined ? {} : { headers: params.headers }),
      ...(object?.contentType === undefined
        ? {}
        : { contentType: object.contentType }),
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
 * then marks it `running`. A copy or move inserts the destination row as a
 * pending upload would be (the destination's limits, types, key rules and
 * quota; the source's size, type and disposition), held by the job
 * (`completedBy: "app"`) so the sweep leaves it to the job. An object gone
 * meanwhile settles the item as `missing`; anything the destination
 * refuses throws (nothing is written), for the step to fail the item.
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
    if (job.kind === "createFromUrl") {
      if (row?.status !== "pending") {
        await settleItem(ctx, id, {
          status: "missing",
          error: "the object is no longer pending",
        });
        return null;
      }
      await ctx.db.patch(id, { status: "running" });
      return null;
    }
    if (
      row === null ||
      row.key === undefined ||
      (row.status !== "ready" && row.status !== "replacing")
    ) {
      await settleItem(ctx, id, {
        status: "missing",
        error: "the object is gone",
      });
      return null;
    }
    // An in-place overwrite is in progress: its bytes are neither version.
    // A move or restore also waits for any open replacement to settle.
    if (
      row.status === "replacing" ||
      ((job.kind === "move" || job.kind === "restore") &&
        row.replacing !== undefined)
    ) {
      throw new ObjectsError(
        "NOT_READY",
        `object ${row._id} is being replaced`,
      );
    }
    const base = {
      status: "running" as const,
      key: row.key,
      srcStore: row.store,
      ...(row.etag === undefined ? {} : { srcEtag: row.etag }),
      ...(row.size === undefined ? {} : { size: row.size }),
    };
    if (job.kind !== "copy" && job.kind !== "move") {
      await ctx.db.patch(id, base);
      return null;
    }
    const config = await jobConfig(ctx, job);
    if (config === null) {
      throw new Error(
        `job ${job._id}: the config it was started under is missing`,
      );
    }
    const { from, to, owner } = job.params as CopyParams;
    const dest = storeOf(config, to.store);
    const rest =
      isPrefix(from) && row.key.startsWith(from.prefix)
        ? row.key.slice(from.prefix.length)
        : row.key;
    const input: PendingInput = {
      owner: job.kind === "copy" ? (owner ?? row.owner) : row.owner,
      contentType: row.contentType ?? "application/octet-stream",
      ...(row.size === undefined ? {} : { size: row.size }),
      ...(row.tenant === undefined ? {} : { tenant: row.tenant }),
      ...(to.keyPrefix === undefined ? {} : { key: to.keyPrefix + rest }),
      ...(job.kind === "copy" && row.metadata !== undefined
        ? { metadata: row.metadata }
        : {}),
      ...(row.contentDisposition === undefined
        ? {}
        : { contentDisposition: row.contentDisposition }),
    };
    const { id: destId, key } = await insertPending(
      ctx,
      job.configHash,
      dest,
      input,
    );
    await reserve(ctx, dest, input.tenant, input.owner, row.size ?? 0, 1);
    await ctx.db.patch(destId, { origin: "copy", completedBy: "app" });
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
 * the destination row (a copy, move or created object; as its key) or on
 * the item (a restore, until it is verified), so a failure cleans it up.
 */
export const recordKey = internalMutation({
  args: { item: v.id("jobItems"), key: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { item: id, key }) => {
    const live = await running(ctx, id);
    if (live === null) return false;
    const { item, job } = live;
    if (job.kind === "restore") {
      await ctx.db.patch(id, { destKey: key });
      return true;
    }
    const dest =
      item.destId === undefined ? null : await ctx.db.get(item.destId);
    if (dest?.status !== "pending" || dest.key !== undefined) return false;
    await ctx.db.patch(dest._id, { key });
    await ctx.db.patch(id, {
      destKey: key,
      ...(job.kind === "createFromUrl" ? { key } : {}),
    });
    return true;
  },
});

/**
 * Cleans up what a failing item wrote: a destination row still pending
 * fails (its quota released, its bytes deleted and any open multipart
 * aborted by its cleanup, now); one deleted meanwhile gets the written key
 * as a stray. A restore's unrecorded Convex file becomes a stray of the
 * object. Then the item settles as `failed`.
 */
async function failItem(
  ctx: MutationCtx,
  id: Id<"jobItems">,
  reason: string,
): Promise<void> {
  const item = await ctx.db.get(id);
  if (
    item === null ||
    (item.status !== "queued" && item.status !== "running")
  ) {
    return;
  }
  const job = await ctx.db.get(item.jobId);
  const stray = async (rowId: Id<"objects">, key: string) => {
    const row = await ctx.db.get(rowId);
    if (row === null) return;
    const s = { key };
    await ctx.db.patch(rowId, { strays: addStray(row.strays, s) });
    await syncStrayKeys(ctx, rowId);
    await scheduleStrays(ctx, rowId, [s], Date.now());
  };
  if (item.destId !== undefined) {
    const dest = await ctx.db.get(item.destId);
    if (dest?.status === "pending") {
      await rejectUpload(ctx, { id: dest._id, reason, uploadOpen: true });
    } else if (
      (dest?.status === "deleting" || dest?.status === "deleted") &&
      item.destKey !== undefined &&
      item.destKey !== dest.key
    ) {
      await stray(dest._id, item.destKey);
    }
  } else if (
    job?.kind === "restore" &&
    item.objectId !== undefined &&
    item.destKey !== undefined
  ) {
    await stray(item.objectId, item.destKey);
  }
  await settleItem(ctx, id, { status: "failed", error: reason });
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
 * real size and etag). A copy or created object is accepted as an upload
 * is (`ready`, expiry, `onUploaded`; or refused on the quota, and failed).
 * A move repoints the object to the destination, then deletes the source
 * (`repoint`). A restore takes the new size and etag (and, on Convex, the
 * new storage id). A URL copy has nothing to record. Then the item is done.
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
    if (job.kind === "copy" || job.kind === "createFromUrl") {
      if (item.destId === undefined) reason = "the item has no destination";
      else
        reason = await acceptUpload(ctx, { id: item.destId, key, size, etag });
    } else if (job.kind === "move") {
      reason = await repoint(ctx, item, key, size, etag);
    } else if (job.kind === "restore") {
      reason = await restored(ctx, item, key, size, etag);
    }
    if (reason !== null) await failItem(ctx, id, reason);
    else await settleItem(ctx, id, { status: "done", bytes: size });
    return null;
  },
});

/**
 * One pool step of an item: its first registers what it writes (`begin`);
 * then, by the job's kind, a copy or move moves its bytes (`streamCopy`:
 * the whole object, or one multipart part), a URL copy streams the object
 * to its URL, and a restore or created object streams the URL's body into
 * its key. Once the bytes are all there they are verified by a HEAD and
 * the item finishes (`finish`). A failure retrying won't fix fails the item
 * at once; any other throws, scrubbed of every credential and of the URL,
 * for the pool to retry.
 */
export const step = internalAction({
  args: { item: v.id("jobItems") },
  returns: v.null(),
  handler: async (ctx, { item }) => {
    let job = await ctx.runQuery(internal.jobs.steps.load, { item });
    if (job === null) return null;
    const secrets: string[] =
      job.url === undefined ? [] : urlSecrets(job.url, job.headers);
    const remember = (s: string[]) => {
      secrets.push(...s);
    };
    try {
      if (job.status === "queued") {
        await ctx.runMutation(internal.jobs.steps.begin, { item });
        job = await ctx.runQuery(internal.jobs.steps.load, { item });
        if (job?.status !== "running") return null;
      }
      const finish = (key: string, meta: { size: number; etag: string }) =>
        ctx.runMutation(internal.jobs.steps.finish, {
          item,
          key,
          size: meta.size,
          etag: meta.etag,
        });
      const fail = (reason: string) =>
        ctx.runMutation(internal.jobs.steps.fail, { item, reason });

      if (job.kind === "copy" || job.kind === "move") {
        const src = await side(ctx, job.source, remember);
        const dst = await side(ctx, job.dest, remember);
        const size = job.size ?? 0;
        const contentType = job.contentType ?? "application/octet-stream";
        const { cacheControl } = dst.config;
        const outcome = await streamCopy(
          src,
          dst,
          {
            fromKey: job.key,
            ...(job.destKey === undefined ? {} : { toKey: job.destKey }),
            size,
            headers: {
              contentType,
              ...(cacheControl === undefined ? {} : { cacheControl }),
              ...(job.contentDisposition === undefined
                ? {}
                : { contentDisposition: job.contentDisposition }),
            },
            // A REPLACE would drop the object's own Content-Disposition:
            // then the source's metadata is copied as it is.
            ...(cacheControl !== undefined &&
            job.contentDisposition === undefined
              ? { copyHeaders: { contentType, cacheControl } }
              : {}),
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
          await fail(wrong ?? "nothing was found at the destination");
          return null;
        }
        await finish(outcome.key, outcome.meta);
        return null;
      }

      if (job.kind === "copyToUrl") {
        if (job.url === undefined) throw new Error("the job has no URL");
        const src = await side(ctx, job.source, remember);
        const size = job.size ?? 0;
        const res = await src.adapter.get(src.actx, job.key);
        const declared = res.headers.get("content-length");
        if (declared !== null && Number(declared) !== size) {
          await res.body?.cancel();
          throw new ObjectsError(
            "PROVIDER",
            `the source answered ${declared} bytes, ${size} expected`,
          );
        }
        await putToUrl(
          job.url,
          job.headers ?? {},
          res.body ?? new Blob([]).stream(),
          size,
        );
        await finish(job.key, { size, etag: "" });
        return null;
      }

      // restore and createFromUrl: the URL's body into the object's key.
      if (job.url === undefined) throw new Error("the job has no URL");
      const dst = await side(ctx, job.dest, remember);
      const { body, size } = await getFromUrl(job.url);
      const convex = adapterKindOf(dst.config) === "convex";
      if (job.kind === "createFromUrl") {
        try {
          await ctx.runMutation(internal.jobs.urls.sized, { item, size });
        } catch (e) {
          await body.cancel();
          throw e;
        }
      } else if (
        dst.config.maxSize !== undefined &&
        size > dst.config.maxSize
      ) {
        await body.cancel();
        throw new ObjectsError(
          "TOO_LARGE",
          `${size} bytes is over store "${dst.name}"'s limit of ${dst.config.maxSize}`,
        );
      }
      const target = convex
        ? undefined
        : job.kind === "restore"
          ? job.key
          : job.destKey;
      if (!convex && target === undefined) {
        await body.cancel();
        throw new Error("the object has no key to write to");
      }
      const key = await writeFromUrl(ctx, item, dst, target, body, size, {
        ...(job.contentType === undefined
          ? {}
          : { contentType: job.contentType }),
        ...(job.contentDisposition === undefined
          ? {}
          : { contentDisposition: job.contentDisposition }),
      });
      if (key === null) return null;
      const meta = await dst.adapter.head(dst.actx, key);
      const wrong = mismatch(dst.config, dst.name, meta, size, job.contentType);
      if (wrong !== null || meta === null) {
        await fail(wrong ?? "nothing was found at the destination");
        return null;
      }
      await finish(key, meta);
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
