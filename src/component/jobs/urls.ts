import { v } from "convex/values";
import { filesOf } from "../../providers/presets.js";
import { ObjectsError } from "../../shared/types.js";
import { checkSize } from "../../shared/uploadRules.js";
import { vObjectRef, vRuntimeConfig } from "../../shared/validators.js";
import { internal } from "../_generated/api.js";
import type { Doc, Id } from "../_generated/dataModel.js";
import {
  type ActionCtx,
  action,
  internalMutation,
  type MutationCtx,
} from "../_generated/server.js";
import { configForRow, recordConfig, storeOf } from "../config.js";
import { scrubError } from "../credentials.js";
import { sweepConvexWrites } from "../orphans.js";
import { assertWrittenKeyFree } from "../queries.js";
import { failReplacement } from "../replace.js";
import { addStray, scheduleStrays, syncStrayKeys } from "../strays.js";
import { refuseWhileRetyping } from "../uploadChecks.js";
import { insertPending } from "../uploads.js";
import { adjust, heldBytes, reserve, versionBytes } from "../usage.js";
import { acceptUpload, rejectUpload, stillHolds } from "../verify.js";
import { readyRow } from "./copy.js";
import { createJob, insertItem, settleItem } from "./jobs.js";
import { mismatch, running, side, sideOf, vSide } from "./sides.js";
import { getFromUrl, putToUrl, type Side, urlSecrets } from "./transfer.js";
import { checkUrl, type UrlPolicy } from "./urlGuard.js";

/**
 * URL transfers (`copyToUrl`, `restoreFromUrl`, `createFromUrl`): one
 * object streamed to or from a URL the app passes, in one request, inline
 * in the caller's action (a single URL can't resume, so one action's run
 * time bounds it anyway). The URL and its headers are only ever arguments
 * of that action: never in a job row, a pool's work or an error. Every URL
 * goes through the SSRF guard (`urlGuard.ts`) unless the call opts out
 * with `allowPrivateNetwork`. Each transfer has a job row (its status and
 * progress); one whose action dies without reporting is failed, and what
 * it wrote cleaned up, once `URL_DEADLINE_MS` has passed.
 */

/** After this, an inline transfer that never reported is failed: an action runs 10 minutes at most. */
export const URL_DEADLINE_MS = 15 * 60_000;

const vPolicy = { allowPrivateNetwork: v.optional(v.boolean()) };

/** Starts an inline transfer's job, with its one item `running`, and its deadline. */
async function startJob(
  ctx: MutationCtx,
  kind: "copyToUrl" | "restore" | "createFromUrl",
  configHash: string,
  params: Record<string, unknown>,
  item: Parameters<typeof insertItem>[2],
): Promise<{ jobId: Id<"jobs">; item: Id<"jobItems"> }> {
  const jobId = await createJob(ctx, kind, configHash, params);
  const id = await insertItem(ctx, jobId, { ...item, status: "running" });
  await ctx.scheduler.runAfter(URL_DEADLINE_MS, internal.jobs.urls.expire, {
    item: id,
  });
  return { jobId, item: id };
}

/**
 * Fails an inline transfer's item and cleans up what it wrote: a created
 * object still pending fails (its quota released, its bytes deleted). A
 * restore's open replacement fails as a replace's would: in place, the
 * object is `failed`, its previous version overwritten, unless no write
 * was started (`item.written`) or the caller found the old version still
 * there (`intact`), when it is `ready` on that version; on Convex the new
 * file is deleted and the object keeps its old one. A restore whose object
 * was deleted under it leaves the bytes it wrote as a stray of the
 * tombstone. An item already settled is left alone, so usage is released
 * once.
 */
async function failUrlItem(
  ctx: MutationCtx,
  id: Id<"jobItems">,
  reason: string,
  intact?: boolean,
): Promise<void> {
  const live = await running(ctx, id);
  if (live === null) return;
  const { item, job } = live;
  if (job.kind === "createFromUrl" && item.destId !== undefined) {
    const dest = await ctx.db.get(item.destId);
    if (dest?.status === "pending") {
      await rejectUpload(ctx, { id: dest._id, reason, uploadOpen: true });
    }
  } else if (job.kind === "restore" && item.objectId !== undefined) {
    const row = await ctx.db.get(item.objectId);
    if (
      row !== null &&
      item.attempt !== undefined &&
      row.replacing?.attempt === item.attempt
    ) {
      const untouched =
        row.status === "replacing" && (intact ?? item.written !== true);
      await failReplacement(
        ctx,
        row,
        reason,
        untouched,
        untouched ? { intact: true } : {},
      );
    } else if (
      row !== null &&
      item.written === true &&
      (row.status === "deleting" || row.status === "deleted")
    ) {
      // The delete's cleanup ran before the write landed: it is a stray.
      const s = { key: item.destKey ?? item.key };
      await ctx.db.patch(row._id, { strays: addStray(row.strays, s) });
      await syncStrayKeys(ctx, row._id);
      await scheduleStrays(ctx, row._id, [s], Date.now());
    }
  }
  await settleItem(ctx, id, { status: "failed", error: reason });
}

/** An inline transfer failed in its action: the item fails, its writes cleaned up. */
export const fail = internalMutation({
  args: {
    item: v.id("jobItems"),
    reason: v.string(),
    /** A restore's HEAD after a failed write still showed the old etag. */
    intact: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, { item, reason, intact }) => {
    await failUrlItem(ctx, item, reason, intact);
    return null;
  },
});

/** The deadline: an item still running has an action that died without reporting. */
export const expire = internalMutation({
  args: { item: v.id("jobItems") },
  returns: v.null(),
  handler: async (ctx, { item }) => {
    await failUrlItem(
      ctx,
      item,
      "the transfer did not finish within an action's run time",
    );
    return null;
  },
});

/** A URL copy landed: the item is done. */
export const done = internalMutation({
  args: { item: v.id("jobItems"), bytes: v.number() },
  returns: v.null(),
  handler: async (ctx, { item, bytes }) => {
    if ((await running(ctx, item)) === null) return null;
    await settleItem(ctx, item, { status: "done", bytes });
    return null;
  },
});

/** Fails the item with the scrubbed error, which the action then throws. */
async function failed(
  ctx: ActionCtx,
  item: Id<"jobItems">,
  e: unknown,
  secrets: string[],
  intact?: boolean,
): Promise<ObjectsError> {
  const error = scrubError(e, secrets);
  await ctx.runMutation(internal.jobs.urls.fail, {
    item,
    reason: error.data.message,
    ...(intact === undefined ? {} : { intact }),
  });
  return error;
}

/** `copyToUrl`'s transaction: the object must be ready; its job starts. */
export const startCopyToUrl = internalMutation({
  args: { config: vRuntimeConfig, ref: vObjectRef },
  returns: v.object({
    jobId: v.id("jobs"),
    item: v.id("jobItems"),
    key: v.string(),
    size: v.number(),
    srcEtag: v.optional(v.string()),
    source: vSide,
  }),
  handler: async (ctx, { config, ref }) => {
    await recordConfig(ctx, config);
    const row = await readyRow(ctx, ref);
    const found = await configForRow(ctx, row);
    const source = sideOf(found?.config ?? null, row.store, row.tenant);
    if (source === undefined) {
      throw new Error(`object ${row._id}: its config is missing`);
    }
    const size = row.size ?? 0;
    const { jobId, item } = await startJob(
      ctx,
      "copyToUrl",
      config.hash,
      {},
      {
        key: row.key,
        objectId: row._id,
        size,
        srcStore: row.store,
        ...(row.etag === undefined ? {} : { srcEtag: row.etag }),
      },
    );
    return {
      jobId,
      item,
      key: row.key,
      size,
      source,
      ...(row.etag === undefined ? {} : { srcEtag: row.etag }),
    };
  },
});

/**
 * Streams a registered object to a URL someone else signed (Publish's
 * backups: the instance never holds a backup credential), in one PUT with
 * `headers` and `content-length`, inline; returns the job's id once it is
 * done, or throws (the job then `failed`). Each read of an S3 source is
 * conditional on the etag it had at the start, so a redirect's second
 * read can't send another version.
 */
export const copyToUrl = action({
  args: {
    config: vRuntimeConfig,
    ref: vObjectRef,
    url: v.string(),
    headers: v.optional(v.record(v.string(), v.string())),
    ...vPolicy,
  },
  returns: v.string(),
  handler: async (
    ctx,
    { config, ref, url, headers, ...policy },
  ): Promise<string> => {
    checkUrl(url, policy);
    const s = await ctx.runMutation(internal.jobs.urls.startCopyToUrl, {
      config,
      ref,
    });
    const secrets = urlSecrets(url, headers);
    try {
      const src = await side(ctx, s.source, (x) => secrets.push(...x), "read");
      const ifMatch =
        s.srcEtag === undefined || filesOf(src.config) !== "s3"
          ? {}
          : { ifMatch: s.srcEtag };
      const open = async () => {
        const res = await src.adapter.get(src.actx, s.key, ifMatch);
        const declared = res.headers.get("content-length");
        if (declared !== null && Number(declared) !== s.size) {
          await res.body?.cancel();
          throw new ObjectsError(
            "PROVIDER",
            `the source answered ${declared} bytes, ${s.size} expected`,
          );
        }
        return res.body ?? new Blob([]).stream();
      };
      await putToUrl(url, headers ?? {}, open, s.size, policy);
      await ctx.runMutation(internal.jobs.urls.done, {
        item: s.item,
        bytes: s.size,
      });
      return s.jobId;
    } catch (e) {
      throw await failed(ctx, s.item, e, secrets);
    }
  },
});

/** `restoreFromUrl`'s first transaction: the object must be ready, with no replacement open. */
export const startRestore = internalMutation({
  args: { config: vRuntimeConfig, ref: vObjectRef },
  returns: v.object({
    jobId: v.id("jobs"),
    item: v.id("jobItems"),
    contentType: v.optional(v.string()),
    contentDisposition: v.optional(v.string()),
    /** The version the restore may overwrite, to tell after a failed write whether it did. */
    etag: v.optional(v.string()),
    dest: vSide,
  }),
  handler: async (ctx, { config, ref }) => {
    await recordConfig(ctx, config);
    const row = await readyRow(ctx, ref);
    if (row.replacing !== undefined) {
      throw new ObjectsError(
        "NOT_READY",
        `object ${row._id} is being replaced`,
      );
    }
    refuseWhileRetyping(row);
    const found = await configForRow(ctx, row);
    const dest = sideOf(found?.config ?? null, row.store, row.tenant);
    if (dest === undefined) {
      throw new Error(`object ${row._id}: its config is missing`);
    }
    const { jobId, item } = await startJob(
      ctx,
      "restore",
      config.hash,
      {},
      {
        key: row.key,
        objectId: row._id,
        srcStore: row.store,
      },
    );
    return {
      jobId,
      item,
      dest,
      ...(row.etag === undefined ? {} : { etag: row.etag }),
      ...(row.contentType === undefined
        ? {}
        : { contentType: row.contentType }),
      ...(row.contentDisposition === undefined
        ? {}
        : { contentDisposition: row.contentDisposition }),
    };
  },
});

/**
 * The URL's length is known: the restore is opened as a replace is, before
 * a byte is written. The size is checked against `maxSize` and the
 * provider's single write, and what it adds is reserved in the quota
 * (`QUOTA` refuses it, the object untouched). On S3 the bytes overwrite
 * the object's own key: it is `replacing` meanwhile (in place). On Convex
 * they go to a new file: the object keeps serving its old one. The
 * replacement is held by the transfer (`completedBy: "app"`), so neither a
 * replace nor the sweep can take it over.
 */
export const openRestore = internalMutation({
  args: {
    item: v.id("jobItems"),
    size: v.number(),
    /** The type `startRestore` read, which the write sends and checks. */
    contentType: v.optional(v.string()),
  },
  returns: v.object({ key: v.optional(v.string()) }),
  handler: async (ctx, { item: id, size, contentType }) => {
    const live = await running(ctx, id);
    if (live === null) throw new Error("the restore is no longer running");
    const { item } = live;
    const row =
      item.objectId === undefined ? null : await ctx.db.get(item.objectId);
    if (
      row === null ||
      row.status !== "ready" ||
      row.replacing !== undefined ||
      row.key !== item.key ||
      // A type change that completed since `startRestore` (same bytes, so
      // the same etag): the write would carry the type it replaced.
      row.contentType !== contentType
    ) {
      throw new ObjectsError(
        "NOT_READY",
        "the object changed while it was restored",
      );
    }
    // One still queued or running.
    refuseWhileRetyping(row);
    const found = await configForRow(ctx, row);
    if (found === null) {
      throw new Error(`object ${row._id}: its config is missing`);
    }
    const { store } = found;
    checkSize(store, size);
    if (size > store.caps.maxSinglePut) {
      throw new ObjectsError(
        "TOO_LARGE",
        `${size} bytes is over store "${store.name}"'s single-upload limit of ${store.caps.maxSinglePut}`,
      );
    }
    const delta =
      heldBytes({ ...row, replacing: { declaredSize: size } }) - heldBytes(row);
    if (delta > 0) {
      await reserve(ctx, store, row.tenant, row.owner, delta, 0, "bytes");
    }
    const convex = store.adapter.uploadUrl !== undefined;
    // A restore into Convex storage.
    await sweepConvexWrites(ctx, store.config);
    const now = Date.now();
    const pendingExpiresAt = now + store.config.pendingTtl * 1000;
    const attempt = `${now.toString(36)}.${Math.random().toString(36).slice(2, 10)}`;
    await ctx.db.patch(row._id, {
      ...(convex ? {} : { status: "replacing" as const }),
      failure: undefined,
      replacing: {
        declaredSize: size,
        startedAt: now,
        pendingExpiresAt,
        attempt,
        completedBy: "app",
        ...(row.contentType === undefined
          ? {}
          : { contentType: row.contentType }),
        ...(convex ? {} : { key: row.key }),
      },
    });
    await ctx.scheduler.runAt(pendingExpiresAt, internal.housekeeping.due, {
      id: row._id,
    });
    await ctx.db.patch(id, { size, attempt });
    return convex ? {} : { key: row.key };
  },
});

/** Why a restore's object no longer takes its bytes, or `null`. */
function restoreRefusal(
  row: Doc<"objects"> | null,
  attempt: string | undefined,
): string | null {
  if (row === null) return "the object was deleted during the restore";
  // A delete (or expiry) moves the row on, leaving its replacement behind.
  if (row.status !== "ready" && row.status !== "replacing") {
    return "the object was deleted during the restore";
  }
  if (row.replacing?.attempt !== attempt) {
    return "the object changed while it was restored";
  }
  return null;
}

/** A restore's write is about to start: from now on the key may hold its bytes. */
export const writing = internalMutation({
  args: { item: v.id("jobItems") },
  returns: v.null(),
  handler: async (ctx, { item: id }) => {
    const live = await running(ctx, id);
    if (live === null) throw new Error("the restore is no longer running");
    const row =
      live.item.objectId === undefined
        ? null
        : await ctx.db.get(live.item.objectId);
    const refused = restoreRefusal(row, live.item.attempt);
    if (refused !== null) throw new ObjectsError("NOT_READY", refused);
    await ctx.db.patch(id, { written: true });
    return null;
  },
});

/**
 * A Convex restore's new file: recorded on the replacement (and the item),
 * so a failure deletes it; why it can't be, for the action to delete it.
 * One another row holds is refused (`assertWrittenKeyFree`), failing the
 * restore and leaving the file to that row.
 */
export const restoreKey = internalMutation({
  args: { item: v.id("jobItems"), key: v.string() },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { item: id, key }) => {
    const live = await running(ctx, id);
    if (live === null) return "the restore is no longer running";
    const { item } = live;
    const row =
      item.objectId === undefined ? null : await ctx.db.get(item.objectId);
    const refused = restoreRefusal(row, item.attempt);
    if (refused !== null || row === null) return refused;
    const r = row.replacing;
    if (r === undefined || r.key !== undefined) {
      return "the object changed while it was restored";
    }
    await assertWrittenKeyFree(ctx, row, key);
    await ctx.db.patch(row._id, { replacing: { ...r, key } });
    await ctx.db.patch(id, { destKey: key });
    return null;
  },
});

/**
 * A restore's bytes are verified at `key`: the object takes them (its
 * size and etag, `ready`), releasing what the replacement held beyond them
 * (the quota was checked when it opened). On Convex `key` is a new file:
 * the object moves to it and its old file becomes a stray. No hook runs:
 * the object is the same object, and keeps its expiry. Returns why it
 * can't, for the action to fail it.
 */
export const restored = internalMutation({
  args: {
    item: v.id("jobItems"),
    key: v.string(),
    size: v.number(),
    etag: v.string(),
  },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { item: id, key, size, etag }) => {
    const live = await running(ctx, id);
    if (live === null) return "the restore is no longer running";
    const { item } = live;
    const row =
      item.objectId === undefined ? null : await ctx.db.get(item.objectId);
    const refused = restoreRefusal(row, item.attempt);
    if (refused !== null || row === null) return refused;
    const r = row.replacing;
    if (r === undefined || r.key !== key) {
      return "the object changed while it was restored";
    }
    const found = await configForRow(ctx, row);
    const release = size - versionBytes(row);
    if (found !== null && release !== 0) {
      await adjust(ctx, found.store, row.tenant, row.owner, {
        bytes: release,
      });
    }
    const old = row.key !== undefined && row.key !== key ? row.key : undefined;
    await ctx.db.patch(row._id, {
      status: "ready",
      replacing: undefined,
      key,
      size,
      etag,
      failure: undefined,
      ...(old === undefined
        ? {}
        : { strays: addStray(row.strays, { key: old }) }),
    });
    if (old !== undefined) {
      await syncStrayKeys(ctx, row._id);
      await scheduleStrays(ctx, row._id, [{ key: old }], Date.now());
    }
    await settleItem(ctx, id, { status: "done", bytes: size });
    return null;
  },
});

/**
 * Refills a registered object's bytes from a URL (a signed GET on a
 * backup), keeping its id, inline; returns the job's id once done, or
 * throws (the job then `failed`). The URL must answer with
 * `content-length` ("source has no length"). The restore is opened as a
 * replace (`openRestore`: limits and quota checked first), the body
 * streamed into the object's key (a new file on Convex), verified (length,
 * type, `maxSize`) and taken (`restored`). If verification fails in place,
 * the object is `failed`, its previous version overwritten.
 */
export const restoreFromUrl = action({
  args: {
    config: vRuntimeConfig,
    ref: vObjectRef,
    url: v.string(),
    ...vPolicy,
  },
  returns: v.string(),
  handler: async (ctx, { config, ref, url, ...policy }): Promise<string> => {
    checkUrl(url, policy);
    const s = await ctx.runMutation(internal.jobs.urls.startRestore, {
      config,
      ref,
    });
    const secrets = urlSecrets(url);
    // Set once a write to the object's own key (S3) may have started: a
    // failure after it overwrote the previous version, unless a HEAD
    // still finds that version.
    let wrote: { dst: Side; key: string } | undefined;
    // Set once that write returned, so its bytes are known to be at the
    // key. A write that threw may have stored them too: false means "not
    // known".
    let landed = false;
    try {
      const { body, size, ...fetched } = await getFromUrl(url, policy);
      // An error reading the body may name the final hop's URL.
      secrets.push(...fetched.secrets);
      let target: { key?: string };
      let dst: Side;
      try {
        target = await ctx.runMutation(internal.jobs.urls.openRestore, {
          item: s.item,
          size,
          ...(s.contentType === undefined
            ? {}
            : { contentType: s.contentType }),
        });
        dst = await side(ctx, s.dest, (x) => secrets.push(...x), "write");
        await ctx.runMutation(internal.jobs.urls.writing, { item: s.item });
      } catch (e) {
        await body.cancel();
        throw e;
      }
      if (target.key !== undefined) wrote = { dst, key: target.key };
      const { cacheControl } = dst.config;
      const { etag } = await dst.adapter.put(dst.actx, target.key ?? "", body, {
        contentLength: size,
        ...(s.contentType === undefined ? {} : { contentType: s.contentType }),
        ...(cacheControl === undefined ? {} : { cacheControl }),
        ...(s.contentDisposition === undefined
          ? {}
          : { contentDisposition: s.contentDisposition }),
      });
      landed = true;
      // A Convex write allocates the key: its storage id comes back as the etag.
      const key = target.key ?? etag;
      if (target.key === undefined) {
        const refused = await ctx.runMutation(internal.jobs.urls.restoreKey, {
          item: s.item,
          key,
        });
        if (refused !== null) {
          await dst.adapter.delete(dst.actx, key);
          throw new ObjectsError("NOT_READY", refused);
        }
      }
      const meta = await dst.adapter.head(dst.actx, key);
      const wrong = mismatch(dst.config, dst.name, meta, size, s.contentType);
      if (wrong !== null || meta === null) {
        throw new ObjectsError(
          "PROVIDER",
          wrong ?? "nothing was found at the destination",
        );
      }
      const reason = await ctx.runMutation(internal.jobs.urls.restored, {
        item: s.item,
        key,
        size: meta.size,
        etag: meta.etag,
      });
      if (reason !== null) throw new ObjectsError("NOT_READY", reason);
      return s.jobId;
    } catch (e) {
      let intact: boolean | undefined;
      if (wrote !== undefined && s.etag !== undefined) {
        intact = await stillHolds(
          wrote.dst.adapter,
          wrote.dst.actx,
          wrote.key,
          s.etag,
          { landed },
        );
      }
      throw await failed(ctx, s.item, e, secrets, intact);
    }
  },
});

/** `createFromUrl`'s first transaction: the pending object (checked as an upload is) and its job. */
export const startCreate = internalMutation({
  args: {
    config: vRuntimeConfig,
    store: v.string(),
    owner: v.string(),
    tenant: v.optional(v.string()),
    key: v.optional(v.string()),
    contentType: v.string(),
  },
  returns: v.object({
    jobId: v.id("jobs"),
    item: v.id("jobItems"),
    id: v.id("objects"),
    key: v.optional(v.string()),
    dest: vSide,
  }),
  handler: async (ctx, { config, store: name, ...input }) => {
    await recordConfig(ctx, config);
    const store = storeOf(config, name);
    const { id, key } = await insertPending(ctx, config.hash, store, input);
    await reserve(ctx, store, input.tenant, input.owner, 0, 1);
    // Held by the transfer: an app's completeUpload and the sweep leave it be.
    await ctx.db.patch(id, { origin: "url", completedBy: "app" });
    const dest = sideOf(config, name, input.tenant);
    if (dest === undefined) throw new Error(`unknown store "${name}"`);
    const { jobId, item } = await startJob(
      ctx,
      "createFromUrl",
      config.hash,
      { store: name },
      {
        key: key ?? "",
        objectId: id,
        destId: id,
        ...(key === undefined ? {} : { destKey: key }),
      },
    );
    return { jobId, item, id, dest, ...(key === undefined ? {} : { key }) };
  },
});

/**
 * The URL's length is known (`createFromUrl`): it is checked against the
 * store's `maxSize` and single write, and reserved in the quota, before a
 * byte is written.
 */
export const sized = internalMutation({
  args: { item: v.id("jobItems"), size: v.number() },
  returns: v.null(),
  handler: async (ctx, { item: id, size }) => {
    const live = await running(ctx, id);
    if (live === null) throw new Error("the transfer is no longer running");
    const { destId } = live.item;
    const dest = destId === undefined ? null : await ctx.db.get(destId);
    if (dest?.status !== "pending") {
      throw new ObjectsError("NOT_FOUND", "the object is no longer pending");
    }
    const found = await configForRow(ctx, dest);
    if (found === null) {
      throw new Error(`object ${dest._id}: its config is missing`);
    }
    checkSize(found.store, size);
    if (size > found.store.caps.maxSinglePut) {
      throw new ObjectsError(
        "TOO_LARGE",
        `${size} bytes is over store "${found.store.name}"'s single-upload limit of ${found.store.caps.maxSinglePut}`,
      );
    }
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
    return null;
  },
});

/**
 * A Convex destination chose the new object's storage id: it becomes the
 * object's key; one another row holds is refused (`assertWrittenKeyFree`).
 */
export const createdKey = internalMutation({
  args: { item: v.id("jobItems"), key: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { item: id, key }) => {
    const live = await running(ctx, id);
    if (live === null) return false;
    const { destId } = live.item;
    const dest = destId === undefined ? null : await ctx.db.get(destId);
    if (dest?.status !== "pending" || dest.key !== undefined) return false;
    await assertWrittenKeyFree(ctx, dest, key);
    await ctx.db.patch(dest._id, { key });
    await ctx.db.patch(id, { key, destKey: key });
    return true;
  },
});

/**
 * The created object's bytes are verified at `key`: it is accepted as an
 * upload is (`ready`, expiry, `onUploaded`) and the item is done. Returns
 * why it can't be, for the action to fail it.
 */
export const created = internalMutation({
  args: {
    item: v.id("jobItems"),
    key: v.string(),
    size: v.number(),
    etag: v.string(),
  },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { item: id, key, size, etag }) => {
    const live = await running(ctx, id);
    if (live === null) return "the transfer is no longer running";
    const { destId } = live.item;
    if (destId === undefined) return "the item has no destination";
    const reason = await acceptUpload(ctx, { id: destId, key, size, etag });
    if (reason !== null) return reason;
    const dest = await ctx.db.get(destId);
    if (dest?.status !== "ready" || dest.key !== key) {
      return dest?.failure ?? "the object was removed while it was written";
    }
    await settleItem(ctx, id, { status: "done", bytes: size });
    return null;
  },
});

/**
 * Registers a new object as `pending` (`origin: "url"`, checked as an
 * upload is) and fills it from a URL in one streamed request, inline;
 * returns the job's and the object's ids once it is `ready` (and
 * `onUploaded` queued), or throws (the object `failed`, the job too). The
 * URL must answer with `content-length` ("source has no length"); its
 * length is checked against `maxSize` and the quota before a byte is
 * written.
 */
export const createFromUrl = action({
  args: {
    config: vRuntimeConfig,
    store: v.string(),
    owner: v.string(),
    tenant: v.optional(v.string()),
    key: v.optional(v.string()),
    url: v.string(),
    contentType: v.string(),
    ...vPolicy,
  },
  returns: v.object({ jobId: v.string(), id: v.string() }),
  handler: async (
    ctx,
    { url, allowPrivateNetwork, ...args },
  ): Promise<{ jobId: string; id: string }> => {
    const policy: UrlPolicy =
      allowPrivateNetwork === undefined ? {} : { allowPrivateNetwork };
    checkUrl(url, policy);
    const s = await ctx.runMutation(internal.jobs.urls.startCreate, args);
    const secrets = urlSecrets(url);
    try {
      const dst = await side(ctx, s.dest, (x) => secrets.push(...x), "write");
      const { body, size, ...fetched } = await getFromUrl(url, policy);
      // An error reading the body may name the final hop's URL.
      secrets.push(...fetched.secrets);
      try {
        await ctx.runMutation(internal.jobs.urls.sized, { item: s.item, size });
      } catch (e) {
        await body.cancel();
        throw e;
      }
      const { cacheControl } = dst.config;
      const { etag } = await dst.adapter.put(dst.actx, s.key ?? "", body, {
        contentLength: size,
        contentType: args.contentType,
        ...(cacheControl === undefined ? {} : { cacheControl }),
      });
      // A Convex write allocates the key: its storage id comes back as the etag.
      const key = s.key ?? etag;
      if (
        s.key === undefined &&
        !(await ctx.runMutation(internal.jobs.urls.createdKey, {
          item: s.item,
          key,
        }))
      ) {
        await dst.adapter.delete(dst.actx, key);
        throw new ObjectsError("NOT_FOUND", "the object is no longer pending");
      }
      const meta = await dst.adapter.head(dst.actx, key);
      const wrong = mismatch(
        dst.config,
        dst.name,
        meta,
        size,
        args.contentType,
      );
      if (wrong !== null || meta === null) {
        throw new ObjectsError(
          "PROVIDER",
          wrong ?? "nothing was found at the destination",
        );
      }
      const reason = await ctx.runMutation(internal.jobs.urls.created, {
        item: s.item,
        key,
        size: meta.size,
        etag: meta.etag,
      });
      if (reason !== null) throw new ObjectsError("PROVIDER", reason);
      return { jobId: s.jobId, id: s.id };
    } catch (e) {
      throw await failed(ctx, s.item, e, secrets);
    }
  },
});
