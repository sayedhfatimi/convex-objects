import { vOnCompleteArgs } from "@convex-dev/workpool";
import { v } from "convex/values";
import { adapterKindOf } from "../../providers/presets.js";
import { adapterFor } from "../../providers/registry.js";
import { capabilityError } from "../../providers/s3/errors.js";
import type { ObjectMeta } from "../../providers/types.js";
import { keyUnderPrefix, prefixRange } from "../../shared/keys.js";
import {
  type ObjectRef,
  ObjectsError,
  type ObjectsErrorData,
  type RuntimeConfig,
  type StoreConfig,
} from "../../shared/types.js";
import {
  vJobKind,
  vObjectRef,
  vRuntimeConfig,
  vStoreConfig,
} from "../../shared/validators.js";
import { internal } from "../_generated/api.js";
import type { Doc, Id } from "../_generated/dataModel.js";
import {
  type ActionCtx,
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  mutation,
  type QueryCtx,
} from "../_generated/server.js";
import {
  configForRow,
  type NamedStore,
  recordConfig,
  storeOf,
} from "../config.js";
import { scrubError, secretsOf } from "../credentials.js";
import { startDelete } from "../deletes.js";
import { resolveRef } from "../queries.js";
import { addStray, scheduleStrays, syncStrayKeys } from "../strays.js";
import { checkSize } from "../uploadChecks.js";
import { insertPending, type PendingInput } from "../uploads.js";
import { adjust, reserve } from "../usage.js";
import {
  acceptUpload,
  adapterContext,
  isPermanent,
  refusal,
  rejectUpload,
} from "../verify.js";
import {
  addBytes,
  advance,
  createJob,
  enqueueStep,
  insertItem,
  jobConfig,
  settleItem,
} from "./jobs.js";
import {
  getFromUrl,
  putToUrl,
  type Side,
  streamCopy,
  urlSecrets,
} from "./transfer.js";

/**
 * Copy, move and URL transfers as jobs (spec "Cross-store copy and move").
 * A copy registers a new object at the destination (`origin: "copy"`); a
 * move writes the destination as a new row too, verifies it, then repoints
 * the object to it, so its id never changes, and the row left at the old
 * store and key is deleted through the usual delete machinery (late-link
 * strays and key guards included). `copyToUrl`, `restoreFromUrl` and
 * `createFromUrl` stream one object to or from a URL in one request.
 */

/** Rows a paged copy reads per page. */
export const PAGE = 100;

type CopyParams = {
  from: ObjectRef | string | { store: string; prefix: string };
  to: { store: string; keyPrefix?: string };
  owner?: string;
};
type UrlParams = { url: string; headers?: Record<string, string> };

const isPrefix = (
  from: CopyParams["from"],
): from is { store: string; prefix: string } =>
  typeof from === "object" && "prefix" in from;

const describe = (ref: ObjectRef | string) =>
  typeof ref === "string"
    ? `id ${ref}`
    : `key "${ref.key}" in store "${ref.store}"`;

/** The ready object a single-object job starts from, or throws. */
async function readyRow(
  ctx: MutationCtx,
  ref: ObjectRef | string,
): Promise<Doc<"objects"> & { key: string }> {
  const row = await resolveRef(ctx, ref);
  if (row === null) {
    throw new ObjectsError("NOT_FOUND", `no object at ${describe(ref)}`);
  }
  if (row.status !== "ready" || row.key === undefined) {
    throw new ObjectsError(
      "NOT_READY",
      `object ${row._id} is ${row.status}: only a ready object can be transferred`,
    );
  }
  return row as Doc<"objects"> & { key: string };
}

/**
 * Starts copying (`keepSource`) or moving objects to another store (or
 * another key in the same one), as a job; returns its id. `from` is one
 * object (id or `{ store, key, tenant? }`) or every registered object under
 * `{ store, prefix }`, read in pages of 100 over the register. Each object
 * goes to `to.keyPrefix` + its key (a prefix copy swaps `prefix` for
 * `to.keyPrefix`), which needs `appKeys`; without `keyPrefix` the
 * destination chooses the key (`keyPrefix + id`, or a Convex storage id).
 *
 * A copy is a new `ready` object (`origin: "copy"`, owned by `owner` or the
 * source's owner, with its metadata) once its bytes are verified, and runs
 * `onUploaded`. A move keeps the object's id: it is repointed to the new
 * store and key once the destination is verified, then the source is
 * deleted (no `onDeleted`: the object still exists). Each item is checked
 * against the destination's limits, types and quota as an upload is; one
 * that fails is recorded and the job carries on.
 */
export const copy = mutation({
  args: {
    config: vRuntimeConfig,
    from: v.union(
      vObjectRef,
      v.object({ store: v.string(), prefix: v.string() }),
    ),
    to: v.object({ store: v.string(), keyPrefix: v.optional(v.string()) }),
    keepSource: v.boolean(),
    owner: v.optional(v.string()),
  },
  returns: v.string(),
  handler: async (ctx, { config, from, to, keepSource, owner }) => {
    await recordConfig(ctx, config);
    const dest = storeOf(config, to.store);
    if (!keepSource && owner !== undefined) {
      throw new Error("a move keeps the object's owner: pass no owner");
    }
    if (to.keyPrefix !== undefined) {
      if (!dest.caps.appKeys) {
        throw capabilityError("appKeys", "copying to a chosen key prefix");
      }
      if (!keyUnderPrefix(to.keyPrefix, dest.config.keyPrefix)) {
        throw new ObjectsError(
          "KEY_INVALID",
          `invalid key prefix: "${to.keyPrefix}" is not under store "${to.store}"'s prefix "${dest.config.keyPrefix}"`,
        );
      }
    }
    const params: CopyParams = {
      from,
      to,
      ...(owner === undefined ? {} : { owner }),
    };
    const kind = keepSource ? "copy" : "move";
    if (isPrefix(from)) {
      storeOf(config, from.store);
      // Destination keys inside the source range would be read again by a
      // later page, and copied again.
      const destPrefix = to.keyPrefix ?? dest.config.keyPrefix;
      if (
        from.store === to.store &&
        (destPrefix.startsWith(from.prefix) ||
          (to.keyPrefix === undefined && from.prefix.startsWith(destPrefix)))
      ) {
        throw new Error(
          `the destination keys would fall under the source prefix "${from.prefix}"`,
        );
      }
      const jobId = await createJob(ctx, kind, config.hash, params);
      await ctx.scheduler.runAfter(0, internal.jobs.copy.page, { jobId });
      return jobId;
    }
    const row = await readyRow(ctx, from);
    const jobId = await createJob(ctx, kind, config.hash, params);
    const item = await insertItem(ctx, jobId, {
      key: row.key,
      objectId: row._id,
    });
    await enqueueStep(ctx, item);
    return jobId;
  },
});

/**
 * Reads the next page of a prefix copy (100 rows over `by_store_key`) and
 * queues an item for each live object in it; the next page is read once
 * these have settled (`advance`).
 */
export const page = internalMutation({
  args: { jobId: v.id("jobs") },
  returns: v.null(),
  handler: async (ctx, { jobId }) => {
    const job = await ctx.db.get(jobId);
    if (job?.status !== "running") return null;
    const { from } = job.params as CopyParams;
    if (!isPrefix(from)) return null;
    const range = prefixRange(from.prefix);
    const result = await ctx.db
      .query("objects")
      .withIndex("by_store_key", (q) =>
        q.eq("store", from.store).gte("key", range.gte).lt("key", range.lt),
      )
      .paginate({ cursor: job.cursor ?? null, numItems: PAGE });
    await ctx.db.patch(jobId, {
      cursor: result.isDone ? undefined : result.continueCursor,
    });
    let queued = 0;
    for (const row of result.page) {
      if (row.key === undefined) continue;
      if (row.status !== "ready" && row.status !== "replacing") continue;
      const item = await insertItem(ctx, jobId, {
        key: row.key,
        objectId: row._id,
      });
      await enqueueStep(ctx, item);
      queued++;
    }
    if (queued === 0) await advance(ctx, jobId);
    return null;
  },
});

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

const vSide = v.object({
  store: v.string(),
  tenant: v.optional(v.string()),
  storeConfig: vStoreConfig,
  credentialsHandle: v.string(),
});
type SideInfo = typeof vSide.type;

const vMethod = v.union(
  v.literal("server"),
  v.literal("partCopy"),
  v.literal("stream"),
  v.literal("multipart"),
);

function sideOf(
  config: RuntimeConfig | null,
  store: string,
  tenant: string | undefined,
): SideInfo | undefined {
  const storeConfig = config?.stores[store];
  if (config === null || storeConfig === undefined) return undefined;
  return {
    store,
    storeConfig,
    credentialsHandle: config.credentialsHandle,
    ...(tenant === undefined ? {} : { tenant }),
  };
}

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

/** The live item and its job, or `null` once either has settled. */
async function running(
  ctx: Pick<QueryCtx, "db">,
  id: Id<"jobItems">,
): Promise<{ item: Doc<"jobItems">; job: Doc<"jobs"> } | null> {
  const item = await ctx.db.get(id);
  if (item?.status !== "running") return null;
  const job = await ctx.db.get(item.jobId);
  if (job?.status !== "running") return null;
  return { item, job };
}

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
 * A move's destination (`item.destId`, verified at `key`) becomes the
 * object: the object's row takes the destination's store, key, config and
 * etag, keeping its id, metadata and expiry; the destination row takes the
 * object's old store, key, config, strays and last upload link, and is
 * deleted as any object is, so its bytes go and late links are still
 * cleaned. Quota moves with them: the destination's reservation is the
 * object's now, and the old row releases the source's on its tombstone.
 * The source must be unchanged since the item began; the reason otherwise.
 */
async function repoint(
  ctx: MutationCtx,
  item: Doc<"jobItems">,
  key: string,
  size: number,
  etag: string,
): Promise<string | null> {
  const object =
    item.objectId === undefined ? null : await ctx.db.get(item.objectId);
  const dest = item.destId === undefined ? null : await ctx.db.get(item.destId);
  if (
    object === null ||
    object.status !== "ready" ||
    object.replacing !== undefined ||
    object.store !== item.srcStore ||
    object.key !== item.key ||
    object.etag !== item.srcEtag
  ) {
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
  });
  await syncStrayKeys(ctx, object._id);
  await syncStrayKeys(ctx, dest._id);
  const left = await ctx.db.get(dest._id);
  if (left !== null) await startDelete(ctx, left);
  return null;
}

/**
 * A restore's bytes are verified at `key`: the object takes their size
 * (the quota adjusted, unchecked: the object already counted) and etag.
 * On a Convex store `key` is a new storage id: the object moves to it and
 * its old file becomes a stray. The object must still be ready at its key.
 */
async function restored(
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

/** A store and its call's adapter context, as one side of a transfer. */
async function side(
  ctx: ActionCtx,
  info: SideInfo | undefined,
  remember: (secrets: string[]) => void,
): Promise<Side> {
  if (info === undefined) {
    throw new Error("the config the transfer runs under is missing");
  }
  const adapter = adapterFor(info.storeConfig);
  const named: NamedStore = {
    name: info.store,
    config: info.storeConfig,
    adapter,
    caps: adapter.capabilities,
  };
  const actx = await adapterContext(ctx, info, "copy", (c) =>
    remember(secretsOf(c)),
  );
  return { ...named, actx };
}

/** A failure retrying won't fix: anything but a provider or credentials error, or a provider 4xx. */
function permanent(e: ObjectsError): boolean {
  const { code } = e.data;
  return (code !== "PROVIDER" && code !== "CREDENTIALS") || isPermanent(e.data);
}

/** Why the bytes found at the destination aren't the object's, or `null`. */
function mismatch(
  store: StoreConfig,
  name: string,
  meta: ObjectMeta | null,
  size: number,
  contentType: string | undefined,
): string | null {
  if (meta === null) return "nothing was found at the destination";
  if (meta.size !== size) return `${meta.size} bytes arrived, ${size} expected`;
  return contentType === undefined
    ? null
    : refusal(store, name, meta, contentType);
}

/** Writes a URL's body (`size` bytes) to `dst`'s key, or a new Convex file; returns the key written. */
async function writeFromUrl(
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
    !(await ctx.runMutation(internal.jobs.copy.recordKey, { item, key: etag }))
  ) {
    await dst.adapter.delete(dst.actx, etag);
    return null;
  }
  return etag;
}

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
    let job = await ctx.runQuery(internal.jobs.copy.load, { item });
    if (job === null) return null;
    const secrets: string[] =
      job.url === undefined ? [] : urlSecrets(job.url, job.headers);
    const remember = (s: string[]) => {
      secrets.push(...s);
    };
    try {
      if (job.status === "queued") {
        await ctx.runMutation(internal.jobs.copy.begin, { item });
        job = await ctx.runQuery(internal.jobs.copy.load, { item });
        if (job?.status !== "running") return null;
      }
      const finish = (key: string, meta: { size: number; etag: string }) =>
        ctx.runMutation(internal.jobs.copy.finish, {
          item,
          key,
          size: meta.size,
          etag: meta.etag,
        });
      const fail = (reason: string) =>
        ctx.runMutation(internal.jobs.copy.fail, { item, reason });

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
              ctx.runMutation(internal.jobs.copy.chose, {
                item,
                method,
                ...(partSize === undefined ? {} : { partSize }),
              }),
            started: (uploadId) =>
              ctx.runMutation(internal.jobs.copy.started, { item, uploadId }),
            part: (partNumber, etag, bytes, last) =>
              ctx.runMutation(internal.jobs.copy.partDone, {
                item,
                partNumber,
                etag,
                bytes,
                last,
              }),
            written: (key) =>
              ctx.runMutation(internal.jobs.copy.recordKey, { item, key }),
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
          await ctx.runMutation(internal.jobs.copy.sized, { item, size });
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
        await ctx.runMutation(internal.jobs.copy.fail, {
          item,
          reason: error.data.message,
        });
        return null;
      }
      throw error;
    }
  },
});
