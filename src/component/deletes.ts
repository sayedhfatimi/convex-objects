import { vOnCompleteArgs, type WorkId, Workpool } from "@convex-dev/workpool";
import { v } from "convex/values";
import { filesOf } from "../providers/presets.js";
import { adapterFor } from "../providers/registry.js";
import {
  MAX_BATCH,
  type ObjectId,
  ObjectsError,
  type ObjectsErrorData,
} from "../shared/types.js";
import {
  vObjectRef,
  vRuntimeConfig,
  vStoreConfig,
} from "../shared/validators.js";
import { components, internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  mutation,
  type QueryCtx,
} from "./_generated/server.js";
import { logCleaned } from "./cleaned.js";
import { configForRow, type NamedStore, recordConfig } from "./config.js";
import { scrubError, secretsOf } from "./credentials.js";
import { enqueueDeleted } from "./hooks.js";
import {
  appKeySpace,
  keyHeldIn,
  namedByCaller,
  resolveRef,
} from "./queries.js";
import {
  addStray,
  keyStrays,
  type Stray,
  scheduleStrays,
  strayDue,
  syncStrayKeys,
} from "./strays.js";
import { abortUpload, refuseWhileRetyping } from "./uploadChecks.js";
import { adjust, heldBytes, unreserved } from "./usage.js";
import { adapterContext, joinEvidence, RETRY, verifyPool } from "./verify.js";

/** A failed provider delete is tried again this long after the pool gives up. */
export const RETRY_LATER_MS = 3_600_000;

/** The statuses `delete` (and expiry) moves to `deleting`. */
export const DELETABLE: ReadonlySet<Doc<"objects">["status"]> = new Set([
  "pending",
  "ready",
  "replacing",
]);

/**
 * Every cleanup that runs in the background goes on this pool, so it never
 * holds up upload verification: a prefix delete's per-object deletes, a
 * move's source delete, late-link and previous-version strays, a failed
 * upload's cleanup, work a clean left owed, and every hourly retry of a
 * delete that ran out of retries. Only upload verification and the deletes
 * the app asked for (`delete`, and expiry) run on the `verify` pool, and so
 * does a delete that waited for a content type change, a prefix delete's
 * included (`objects.retypeFinished` queues it: rare enough not to track).
 */
export const cleanupPool = new Workpool(components.cleanup, {
  maxParallelism: 4,
});

/**
 * Queues the provider work a row is owed (`work`) on `pool`, with retries;
 * `finished` re-schedules it an hour later if they run out. The default,
 * `verify`, is only for the deletes the app asked for (`delete`, expiry);
 * every background cleanup passes `cleanupPool`.
 */
export async function enqueueClean(
  ctx: MutationCtx,
  id: Id<"objects">,
  pool: Workpool = verifyPool,
): Promise<void> {
  await pool.enqueueAction(
    ctx,
    internal.deletes.clean,
    { id },
    { retry: RETRY, onComplete: internal.deletes.finished, context: { id } },
  );
}

/**
 * Whether a `deleting` row's provider delete must wait for a content type
 * change: its self-copy is still queued or running on the pool, and could
 * write the key again after the delete. `objects.retypeFinished` queues the
 * delete once the change has finished; a marker whose work has finished
 * (its completion never cleared it) holds nothing up.
 */
export async function waitsForRetype(
  ctx: Pick<QueryCtx, "runQuery">,
  row: Pick<Doc<"objects">, "status" | "retyping">,
): Promise<boolean> {
  if (row.status !== "deleting" || row.retyping === undefined) return false;
  const { state } = await verifyPool.status(ctx, row.retyping.workId as WorkId);
  return state !== "finished";
}

/**
 * Whether a row being deleted must wait for its content type change
 * (`waitsForRetype`). A marker whose work has finished is cleared here,
 * before the caller queues the delete: the change's completion may still be
 * scheduled (the pool finishes the work and schedules it in one
 * transaction), and must no longer find its marker and queue the delete a
 * second time.
 */
export async function holdForRetype(
  ctx: MutationCtx,
  row: Doc<"objects">,
): Promise<boolean> {
  if (row.retyping === undefined) return false;
  if (await waitsForRetype(ctx, { ...row, status: "deleting" })) return true;
  await ctx.db.patch(row._id, { retyping: undefined });
  return false;
}

/**
 * Starts deleting an object, as `delete` does and as expiry does: a
 * `pending`, `ready` or `replacing` row becomes `deleting` and its provider
 * delete is queued (its key, an open replacement's, any open multipart and
 * any strays). It becomes a tombstone once that succeeds (`cleaned`). Rows
 * already deleting or deleted, and failed rows (housekeeping cleans those),
 * are left alone. While a content type change is queued or running
 * (`waitsForRetype`), the row becomes `deleting` at once and its provider
 * delete is queued when the change has finished, on the `verify` pool
 * whatever `pool` says (`objects.retypeFinished`); housekeeping looks again
 * in an hour, in case that completion never clears the marker.
 */
export async function startDelete(
  ctx: MutationCtx,
  row: Doc<"objects">,
  pool?: Workpool,
): Promise<void> {
  if (!DELETABLE.has(row.status)) return;
  await ctx.db.patch(row._id, { status: "deleting", failure: undefined });
  if (await holdForRetype(ctx, row)) {
    await ctx.scheduler.runAfter(RETRY_LATER_MS, internal.housekeeping.due, {
      id: row._id,
    });
    return;
  }
  await enqueueClean(ctx, row._id, pool);
}

/**
 * Deletes objects by id or `{ store, key, tenant? }` (at most 500): each
 * becomes `deleting` until its provider delete succeeds, retried until it
 * does, then a tombstone (`deleted`) kept for the store's
 * `tombstoneRetention`, with its quota released and the app's `onDeleted`
 * queued. An unregistered ref, or one already deleting, deleted or failed,
 * is left alone, so a retried delete is harmless.
 */
export const remove = mutation({
  args: { config: vRuntimeConfig, refs: v.array(vObjectRef) },
  returns: v.null(),
  handler: async (ctx, { config, refs }) => {
    if (refs.length > MAX_BATCH) {
      throw new Error(
        `delete takes at most ${MAX_BATCH} refs, got ${refs.length}: call deleteMany from an action to split a longer list`,
      );
    }
    await recordConfig(ctx, config);
    for (const ref of refs) {
      const row = await resolveRef(ctx, ref);
      if (row !== null) await startDelete(ctx, row);
    }
    return null;
  },
});

/**
 * Lets the register go of an object without touching its bytes: it becomes
 * a tombstone (`deleted`, `forgotten: true`) kept for the store's
 * `tombstoneRetention`, and its file stays where it is. A `ready` row's
 * quota is released as a finished delete releases it (its strays' too, and
 * they stay owed); nothing is queued at the provider, nothing is logged as
 * cleaned and no `onDeleted` runs. An unregistered ref is `NOT_FOUND`; a
 * tombstone is left alone. A `pending`, `replacing` or `deleting` row, one with an open
 * replacement or a content type change in progress, and a failed row whose
 * cleanup is still owed are refused with `NOT_READY`; a failed row whose
 * cleanup ran (it released its quota when it failed) becomes the tombstone.
 */
export const forget = mutation({
  args: { config: vRuntimeConfig, ref: vObjectRef },
  returns: v.null(),
  handler: async (ctx, { config, ref }) => {
    await recordConfig(ctx, config);
    const row = await resolveRef(ctx, ref);
    if (row === null) {
      throw new ObjectsError("NOT_FOUND", "no object registered there");
    }
    if (row.status === "deleted") return null;
    refuseWhileRetyping(row);
    if (row.status === "failed" && row.purgeAt === undefined) {
      throw new ObjectsError(
        "NOT_READY",
        `object ${row._id} is failed: its cleanup is still owed`,
      );
    }
    if (
      row.status !== "failed" &&
      (row.status !== "ready" || row.replacing !== undefined)
    ) {
      throw new ObjectsError(
        "NOT_READY",
        `object ${row._id} is ${row.replacing === undefined ? row.status : "being replaced"}: only a ready object can be forgotten`,
      );
    }
    const found = await configForRow(ctx, row);
    const now = Date.now();
    const purgeAt = now + (found?.store.config.tombstoneRetention ?? 0) * 1000;
    const strays = row.strays ?? [];
    const release = row.status === "ready";
    await ctx.db.patch(row._id, {
      status: "deleted",
      deletedAt: now,
      purgeAt,
      forgotten: true,
      failure: undefined,
      pendingExpiresAt: undefined,
      ...(release
        ? { strays: strays.length > 0 ? unreserved(strays) : undefined }
        : {}),
    });
    await syncStrayKeys(ctx, row._id);
    await ctx.scheduler.runAt(purgeAt, internal.housekeeping.due, {
      id: row._id,
    });
    if (release && found !== null) {
      await adjust(ctx, found.store, row.tenant, row.owner, {
        bytes: -heldBytes({ ...row, strays }),
        count: -1,
      });
    }
    return null;
  },
});

export const vWork = v.object({
  key: v.string(),
  uploadId: v.optional(v.string()),
  keep: v.optional(v.boolean()),
  deleteIfGone: v.optional(v.boolean()),
  startedAt: v.optional(v.number()),
});
/**
 * Abort `uploadId` if set, and delete what is at `key` unless it is kept
 * (`keep`: another row holds it, or the stray only needs aborting). A kept
 * key whose multipart may have been joined there before the abort: with
 * `deleteIfGone` (a key no other row holds, not the row's own) it is
 * deleted after all when what is there shows the join (`joinEvidence`
 * against `startedAt`, the multipart's start).
 */
export type Work = {
  key: string;
  uploadId?: string;
  keep?: boolean;
  deleteIfGone?: boolean;
  startedAt?: number;
};

/**
 * What the provider must still do for a row: everything a `deleting` row
 * points at (its key, an open replacement's key, open multiparts); a failed
 * row's key and open multipart; and every row's due `strays` (one with an
 * `uploadId` is an abandoned multipart, which only needs aborting). Bytes at
 * a key another live row holds (for an app key, in any app store), or an
 * open replacement writes to, are kept (an app key reused after a
 * failure); an open multipart there is still aborted. A file a caller named
 * on an app store and nobody verified (`namedByCaller`), the row's own or
 * its open replacement's, is never owed a delete: it may be any file of
 * the app's.
 */
export async function workOf(
  ctx: Pick<QueryCtx, "db">,
  row: Doc<"objects">,
): Promise<Work[]> {
  const now = Date.now();
  const store = (await configForRow(ctx, row))?.store ?? null;
  const space = store === null ? [row.store] : await appKeySpace(ctx, store);
  const ownKey = namedByCaller(store, row, "own") ? undefined : row.key;
  const work: {
    key?: string;
    uploadId?: string;
    keep?: boolean;
    startedAt?: number;
  }[] = [];
  if (row.status === "deleting") {
    work.push({ key: ownKey, uploadId: row.uploadId });
    if (row.replacing !== undefined) {
      work.push({
        key: namedByCaller(store, row, "replacement")
          ? undefined
          : row.replacing.key,
        uploadId: row.replacing.uploadId,
      });
    }
  } else if (row.status === "failed" && row.purgeAt === undefined) {
    work.push({ key: ownKey, uploadId: row.uploadId });
  }
  for (const s of row.strays ?? []) {
    if (!strayDue(s, now)) continue;
    work.push(
      s.uploadId === undefined
        ? { key: s.key }
        : {
            key: s.key,
            uploadId: s.uploadId,
            keep: true,
            ...(s.startedAt === undefined ? {} : { startedAt: s.startedAt }),
          },
    );
  }
  const owed: Work[] = [];
  for (const { key, uploadId, keep: abortOnly, startedAt } of work) {
    // A Convex upload never completed has no key, and nothing to delete;
    // nor has a file a caller named (left out above).
    if (key === undefined) continue;
    const held = await keyHeldIn(ctx, space, key, row._id);
    const keep = abortOnly === true || held;
    if (keep && uploadId === undefined) continue;
    const own = key === row.key || key === row.replacing?.key;
    const deleteIfGone = abortOnly === true && !held && !own;
    owed.push({
      key,
      ...(uploadId === undefined ? {} : { uploadId }),
      ...(keep ? { keep } : {}),
      ...(deleteIfGone ? { deleteIfGone } : {}),
      ...(deleteIfGone && startedAt !== undefined ? { startedAt } : {}),
    });
  }
  return owed;
}

/**
 * A row's owed provider work, with its store's config (`null` if that
 * config is missing); `null` while the row's delete waits for a content
 * type change (`waitsForRetype`): the delete queued when it finishes does
 * the work.
 */
export const load = internalQuery({
  args: { id: v.id("objects") },
  returns: v.union(
    v.null(),
    v.object({
      store: v.string(),
      tenant: v.optional(v.string()),
      work: v.array(vWork),
      storeConfig: v.union(v.null(), vStoreConfig),
      credentialsHandle: v.optional(v.string()),
    }),
  ),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (row === null || (await waitsForRetype(ctx, row))) return null;
    const found = await configForRow(ctx, row);
    return {
      store: row.store,
      ...(row.tenant === undefined ? {} : { tenant: row.tenant }),
      work: await workOf(ctx, row),
      storeConfig: found?.store.config ?? null,
      ...(found === null
        ? {}
        : { credentialsHandle: found.config.credentialsHandle }),
    };
  },
});

/**
 * Does a row's owed provider work: aborts open multiparts and deletes keys
 * (a file in the component's own storage only if it still exists: Convex
 * refuses to delete a missing one), then reports it done (`cleaned`).
 * Provider errors throw, scrubbed, so the pool retries them. With the row's
 * config missing nothing can be done, and the row is left as it is.
 */
export const clean = internalAction({
  args: { id: v.id("objects") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const job = await ctx.runQuery(internal.deletes.load, { id });
    if (job === null) return null;
    const { storeConfig, credentialsHandle } = job;
    if (storeConfig === null || credentialsHandle === undefined) return null;
    const adapter = adapterFor(storeConfig);
    // `ctx.storage.delete` refuses a missing file; the app's `deleteFiles`
    // skips one.
    const component = filesOf(storeConfig) === "component";
    let secrets: string[] = [];
    try {
      if (job.work.length > 0) {
        const actx = await adapterContext(
          ctx,
          { ...job, storeConfig, credentialsHandle },
          "delete",
          (c) => {
            secrets = secretsOf(c);
          },
        );
        for (const w of job.work) {
          const { key, uploadId } = w;
          if (uploadId !== undefined) {
            await abortUpload(adapter, actx, key, uploadId, secrets);
          }
          // Neither the abort's answer nor NoSuchUpload tells a join from
          // an abort (verify.ts `joinEvidence`): what is at the key does.
          if (
            w.keep &&
            !(
              w.deleteIfGone &&
              joinEvidence(await adapter.head(actx, key), w.startedAt)
            )
          ) {
            continue;
          }
          if (component && (await adapter.head(actx, key)) === null) continue;
          await adapter.delete(actx, key);
        }
      }
      await ctx.runMutation(internal.deletes.cleaned, { id, work: job.work });
      return null;
    } catch (e) {
      throw scrubError(e, secrets);
    }
  },
});

const sameWork = (a: Work, b: Work) =>
  a.key === b.key &&
  a.uploadId === b.uploadId &&
  a.keep === b.keep &&
  a.deleteIfGone === b.deleteIfGone &&
  a.startedAt === b.startedAt;

/**
 * Keys a link the component signed may still write once the row's delete
 * or cleanup has run, kept as strays until that link expires: the row's key
 * (`linkIssuedAt`) and an open replacement's (its `linkIssuedAt`). A
 * multipart's parts died with its abort or join; a Convex upload URL writes
 * a new file, not a key.
 */
function linkStrays(row: Doc<"objects">, store: NamedStore, now: number) {
  const late: Stray[] = [];
  if (row.key !== undefined) {
    late.push(...keyStrays(row.key, row.linkIssuedAt, store, now, false));
  }
  const r = row.replacing;
  if (r?.key !== undefined) {
    late.push(...keyStrays(r.key, r.linkIssuedAt, store, now, false));
  }
  return late;
}

/**
 * The provider work in `work` is done. A `deleting` row becomes a tombstone:
 * `deleted` at `deletedAt`, its quota released, the app's `onDeleted`
 * queued (for an object that was ever ready) and its purge scheduled after
 * the store's `tombstoneRetention`; keys an unexpired upload link could
 * still write become strays, cleaned again once it expires. A failed row is
 * purged after the same retention. Cleaned strays are dropped from the row,
 * and so are strays whose key another object now holds (nothing to delete
 * there); their reserved bytes go back to the quota.
 */
export const cleaned = internalMutation({
  args: { id: v.id("objects"), work: v.array(vWork) },
  returns: v.null(),
  handler: async (ctx, { id, work }) => {
    await finishClean(ctx, id, work);
    return null;
  },
});

/**
 * `cleaned`, in the caller's transaction (a prefix delete settles its
 * batch's rows at once). Work still owed (what appeared after the clean
 * loaded its work) is queued on `cleanupPool`: the delete that ran is done.
 */
export async function finishClean(
  ctx: MutationCtx,
  id: Id<"objects">,
  work: Work[],
): Promise<void> {
  const row = await ctx.db.get(id);
  if (row === null) return;
  const now = Date.now();
  const found = await configForRow(ctx, row);
  const space =
    found === null ? [row.store] : await appKeySpace(ctx, found.store);
  const strays: Stray[] = [];
  let freed = 0;
  for (const s of row.strays ?? []) {
    // A stray still waiting for its link wasn't in the work, whatever its key.
    const done =
      strayDue(s, now) &&
      work.some((w) => w.key === s.key && w.uploadId === s.uploadId);
    const taken =
      !done &&
      s.uploadId === undefined &&
      strayDue(s, now) &&
      (await keyHeldIn(ctx, space, s.key, id));
    if (done || taken) freed += s.bytes ?? 0;
    else strays.push(s);
  }
  const patch: Partial<Doc<"objects">> = {
    strays: strays.length > 0 ? strays : undefined,
  };
  // Every key the work deleted is logged in this same mutation, the one
  // that drops its hold: an adoption's listing from before then may still
  // show its bytes (`cleaned.ts`).
  if (found === null || filesOf(found.store.config) !== "component") {
    for (const key of new Set(work.map((w) => w.key))) {
      await logCleaned(ctx, row.store, key);
    }
  }
  // A cleaned stray's reservation goes back to the quota (a failed or
  // deleted row's were released with the rest of what it held).
  if (freed > 0 && found !== null) {
    await adjust(ctx, found.store, row.tenant, row.owner, { bytes: -freed });
  }
  if (row.status !== "deleting" && row.status !== "failed") {
    await ctx.db.patch(id, patch);
    await syncStrayKeys(ctx, id);
    // A tombstone kept only for its strays is purged once they are gone.
    if (
      row.status === "deleted" &&
      strays.length === 0 &&
      row.purgeAt !== undefined &&
      row.purgeAt <= now
    ) {
      await ctx.scheduler.runAfter(0, internal.housekeeping.due, { id });
    }
    return;
  }
  // Work loaded before the row's current state (a stray cleanup that was
  // queued before the row's delete) leaves this state's work owed.
  const owed = (await workOf(ctx, { ...row, ...patch })).filter(
    (w) => !work.some((d) => sameWork(d, w)),
  );
  if (owed.length > 0) {
    await ctx.db.patch(id, patch);
    await syncStrayKeys(ctx, id);
    await enqueueClean(ctx, id, cleanupPool);
    return;
  }
  // A row a move left behind is no tombstone the app keeps: it goes as
  // soon as its strays are cleaned.
  const retention =
    row.movedTo === undefined
      ? (found?.store.config.tombstoneRetention ?? 0) * 1000
      : 0;
  const purgeAt = now + retention;
  if (row.status === "failed") {
    if (row.purgeAt !== undefined) {
      await ctx.db.patch(id, patch);
      await syncStrayKeys(ctx, id);
      // A failure kept only for its strays is purged once they are gone.
      if (strays.length === 0 && row.purgeAt <= now) {
        await ctx.scheduler.runAfter(0, internal.housekeeping.due, { id });
      }
      return;
    }
    const late = found === null ? [] : linkStrays(row, found.store, now);
    let kept: Stray[] = strays;
    for (const s of late) kept = addStray(kept, s);
    await ctx.db.patch(id, {
      uploadId: undefined,
      purgeAt,
      strays: kept.length > 0 ? kept : undefined,
    });
    await syncStrayKeys(ctx, id);
    await ctx.scheduler.runAt(purgeAt, internal.housekeeping.due, { id });
    await scheduleStrays(ctx, id, late, now);
    return;
  }
  const late = found === null ? [] : linkStrays(row, found.store, now);
  // The tombstone's whole holding is released below, reservations included.
  let kept = unreserved(strays);
  for (const s of late) kept = addStray(kept, s);
  await ctx.db.patch(id, {
    status: "deleted",
    deletedAt: now,
    purgeAt,
    failure: undefined,
    uploadId: undefined,
    replacing: undefined,
    pendingExpiresAt: undefined,
    strays: kept.length > 0 ? kept : undefined,
  });
  await syncStrayKeys(ctx, id);
  await ctx.scheduler.runAt(purgeAt, internal.housekeeping.due, { id });
  await scheduleStrays(ctx, id, late, now);
  if (found === null) return;
  await adjust(ctx, found.store, row.tenant, row.owner, {
    bytes: -heldBytes({ ...row, strays }),
    count: -1,
  });
  if (
    row.readyAt !== undefined &&
    row.key !== undefined &&
    row.movedTo === undefined
  ) {
    await enqueueDeleted(ctx, found.config, {
      id: id as unknown as ObjectId,
      store: row.store,
      key: row.key,
      owner: row.owner,
      ...(row.tenant === undefined ? {} : { tenant: row.tenant }),
    });
  }
}

/**
 * The pool's verdict on a row's provider work. When its retries ran out
 * (or it was canceled), a `deleting` row records why in `failure`, and
 * housekeeping tries again in an hour, as long as it takes.
 */
export const finished = internalMutation({
  args: vOnCompleteArgs(v.object({ id: v.id("objects") })),
  returns: v.null(),
  handler: async (ctx, { context, result }) => {
    if (result.kind === "success") return null;
    const row = await ctx.db.get(context.id);
    if (row === null) return null;
    if (row.status === "deleting") {
      let reason = "the provider delete was canceled";
      if (result.kind === "failed") {
        const data = result.errorData as Partial<ObjectsErrorData> | undefined;
        reason = `the provider delete failed: ${typeof data?.message === "string" ? data.message : result.error}`;
      }
      await ctx.db.patch(row._id, { failure: `${reason}; retrying` });
    }
    await ctx.scheduler.runAfter(RETRY_LATER_MS, internal.housekeeping.due, {
      id: row._id,
    });
    return null;
  },
});
