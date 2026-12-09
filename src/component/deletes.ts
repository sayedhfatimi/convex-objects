import { vOnCompleteArgs } from "@convex-dev/workpool";
import { v } from "convex/values";
import { adapterKindOf } from "../providers/presets.js";
import { adapterFor } from "../providers/registry.js";
import {
  MAX_BATCH,
  type ObjectId,
  type ObjectsErrorData,
} from "../shared/types.js";
import {
  vObjectRef,
  vRuntimeConfig,
  vStoreConfig,
} from "../shared/validators.js";
import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  mutation,
  type QueryCtx,
} from "./_generated/server.js";
import { configForRow, recordConfig } from "./config.js";
import { scrubError, secretsOf } from "./credentials.js";
import { enqueueDeleted } from "./hooks.js";
import { LIVE, resolveRef, rowsAtKey } from "./queries.js";
import { adjust, heldBytes } from "./usage.js";
import { abortUpload, adapterContext, RETRY, verifyPool } from "./verify.js";

/** A failed provider delete is tried again this long after the pool gives up. */
export const RETRY_LATER_MS = 3_600_000;

/** The statuses `delete` (and expiry) moves to `deleting`. */
const DELETABLE: ReadonlySet<Doc<"objects">["status"]> = new Set([
  "pending",
  "ready",
  "replacing",
]);

/**
 * Queues the provider work a row is owed (`work`) on the `verify` pool, with
 * retries; `finished` re-schedules it an hour later if they run out.
 */
export async function enqueueClean(
  ctx: MutationCtx,
  id: Id<"objects">,
): Promise<void> {
  await verifyPool.enqueueAction(
    ctx,
    internal.deletes.clean,
    { id },
    { retry: RETRY, onComplete: internal.deletes.finished, context: { id } },
  );
}

/**
 * Starts deleting an object, as `delete` does and as expiry does: a
 * `pending`, `ready` or `replacing` row becomes `deleting` and its provider
 * delete is queued (its key, an open replacement's, any open multipart and
 * any strays). It becomes a tombstone once that succeeds (`cleaned`). Rows
 * already deleting or deleted, and failed rows (housekeeping cleans those),
 * are left alone.
 */
export async function startDelete(
  ctx: MutationCtx,
  row: Doc<"objects">,
): Promise<void> {
  if (!DELETABLE.has(row.status)) return;
  await ctx.db.patch(row._id, { status: "deleting", failure: undefined });
  await enqueueClean(ctx, row._id);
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

const vWork = v.object({
  key: v.string(),
  uploadId: v.optional(v.string()),
  keep: v.optional(v.boolean()),
});
/** Abort `uploadId` if set, and delete what is at `key` unless another live row holds it (`keep`). */
type Work = { key: string; uploadId?: string; keep?: boolean };

/**
 * What the provider must still do for a row: everything a `deleting` row
 * points at (its key, an open replacement's key, open multiparts); a failed
 * row's key and open multipart; and every row's `strays`. Bytes at a key
 * another live row holds are kept (an app key reused after a failure); an
 * open multipart there is still aborted.
 */
async function workOf(
  ctx: Pick<QueryCtx, "db">,
  row: Doc<"objects">,
): Promise<Work[]> {
  const work: { key?: string; uploadId?: string }[] = [];
  if (row.status === "deleting") {
    work.push({ key: row.key, uploadId: row.uploadId });
    if (row.replacing !== undefined) {
      work.push({
        key: row.replacing.key,
        uploadId: row.replacing.uploadId,
      });
    }
  } else if (row.status === "failed" && row.purgeAt === undefined) {
    work.push({ key: row.key, uploadId: row.uploadId });
  }
  for (const key of row.strays ?? []) work.push({ key });
  const owed: Work[] = [];
  for (const { key, uploadId } of work) {
    // A Convex upload never completed has no key, and nothing to delete.
    if (key === undefined) continue;
    const rows = await rowsAtKey(ctx, row.store, key);
    const keep = rows.some((r) => r._id !== row._id && LIVE.has(r.status));
    if (keep && uploadId === undefined) continue;
    owed.push({
      key,
      ...(uploadId === undefined ? {} : { uploadId }),
      ...(keep ? { keep } : {}),
    });
  }
  return owed;
}

/** A row's owed provider work, with its store's config (`null` if that config is missing). */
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
    if (row === null) return null;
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
 * (a Convex file only if it still exists: Convex refuses to delete a missing
 * one), then reports it done (`cleaned`). Provider errors throw, scrubbed,
 * so the pool retries them. With the row's config missing nothing can be
 * done, and the row is left as it is.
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
    const convex = adapterKindOf(storeConfig) === "convex";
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
        for (const { key, uploadId, keep } of job.work) {
          if (uploadId !== undefined) {
            await abortUpload(adapter, actx, key, uploadId, secrets);
          }
          if (keep) continue;
          if (convex && (await adapter.head(actx, key)) === null) continue;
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
  a.key === b.key && a.uploadId === b.uploadId && a.keep === b.keep;

/**
 * The provider work in `work` is done. A `deleting` row becomes a tombstone:
 * `deleted` at `deletedAt`, its quota released, the app's `onDeleted`
 * queued (for an object that was ever ready) and its purge scheduled after
 * the store's `tombstoneRetention`. A failed row is purged after the same
 * retention. Cleaned strays are dropped from the row.
 */
export const cleaned = internalMutation({
  args: { id: v.id("objects"), work: v.array(vWork) },
  returns: v.null(),
  handler: async (ctx, { id, work }) => {
    const row = await ctx.db.get(id);
    if (row === null) return null;
    const done = (key: string) => work.some((w) => sameWork(w, { key }));
    const strays = (row.strays ?? []).filter((key) => !done(key));
    const patch: Partial<Doc<"objects">> = {
      strays: strays.length > 0 ? strays : undefined,
    };
    if (row.status !== "deleting" && row.status !== "failed") {
      await ctx.db.patch(id, patch);
      return null;
    }
    // Work loaded before the row's current state (a stray cleanup that was
    // queued before the row's delete) leaves this state's work owed.
    const owed = (await workOf(ctx, { ...row, ...patch })).filter(
      (w) => !work.some((d) => sameWork(d, w)),
    );
    if (owed.length > 0) {
      await ctx.db.patch(id, patch);
      await enqueueClean(ctx, id);
      return null;
    }
    const found = await configForRow(ctx, row);
    const now = Date.now();
    const retention = (found?.store.config.tombstoneRetention ?? 0) * 1000;
    const purgeAt = now + retention;
    if (row.status === "failed") {
      if (row.purgeAt !== undefined) {
        await ctx.db.patch(id, patch);
        return null;
      }
      await ctx.db.patch(id, { ...patch, uploadId: undefined, purgeAt });
      await ctx.scheduler.runAt(purgeAt, internal.housekeeping.due, { id });
      return null;
    }
    await ctx.db.patch(id, {
      ...patch,
      status: "deleted",
      deletedAt: now,
      purgeAt,
      failure: undefined,
      uploadId: undefined,
      replacing: undefined,
      pendingExpiresAt: undefined,
    });
    await ctx.scheduler.runAt(purgeAt, internal.housekeeping.due, { id });
    if (found === null) return null;
    await adjust(ctx, found.store, row.tenant, row.owner, {
      bytes: -heldBytes(row),
      count: -1,
    });
    if (row.readyAt !== undefined && row.key !== undefined) {
      await enqueueDeleted(ctx, found.config, {
        id: id as unknown as ObjectId,
        store: row.store,
        key: row.key,
        owner: row.owner,
        ...(row.tenant === undefined ? {} : { tenant: row.tenant }),
      });
    }
    return null;
  },
});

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
