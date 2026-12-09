import { vOnCompleteArgs, Workpool } from "@convex-dev/workpool";
import { v } from "convex/values";
import { adapterKindOf } from "../providers/presets.js";
import { adapterFor } from "../providers/registry.js";
import { resolveTarget } from "../providers/s3/target.js";
import type {
  AdapterContext,
  ObjectAdapter,
  ObjectMeta,
} from "../providers/types.js";
import {
  type CredentialPurpose,
  type ObjectId,
  ObjectsError,
  type ObjectsErrorData,
  type S3Credentials,
  type StoreConfig,
} from "../shared/types.js";
import { vCompletedParts, vStoreConfig } from "../shared/validators.js";
import { components, internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import {
  type ActionCtx,
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
} from "./_generated/server.js";
import { configForRow } from "./config.js";
import { requireForStore, scrubError, secretsOf } from "./credentials.js";
import { enqueueUploaded } from "./hooks.js";
import { keyHeld } from "./queries.js";
import { adjust, heldBytes, reserve } from "./usage.js";

/** 1 s, 2 s, 4 s, 8 s between attempts: a provider hiccup, not an outage. */
export const RETRY = { maxAttempts: 5, initialBackoffMs: 1000, base: 2 };

/** Verifications, sweeps and provider deletes: short provider calls per row. */
export const verifyPool = new Workpool(components.verify, {
  maxParallelism: 10,
});

export type CompletedParts = { partNumber: number; etag: string }[];

/**
 * The upload a row awaits verification of: its own while `pending`, else an
 * open replacement's (`replacement`); `null` when it awaits none.
 */
export function awaited(row: Doc<"objects">): {
  key?: string;
  contentType?: string;
  uploadId?: string;
  declaredSize?: number;
  completedBy?: "app" | "sweep";
  replacement: boolean;
} | null {
  if (row.status === "pending") {
    const { key, contentType, uploadId, declaredSize, completedBy } = row;
    return {
      replacement: false,
      ...(key === undefined ? {} : { key }),
      ...(contentType === undefined ? {} : { contentType }),
      ...(uploadId === undefined ? {} : { uploadId }),
      ...(declaredSize === undefined ? {} : { declaredSize }),
      ...(completedBy === undefined ? {} : { completedBy }),
    };
  }
  const r = row.replacing;
  if (
    r !== undefined &&
    (row.status === "ready" || row.status === "replacing")
  ) {
    const { key, contentType, uploadId, declaredSize, completedBy } = r;
    return {
      replacement: true,
      ...(key === undefined ? {} : { key }),
      ...(contentType === undefined ? {} : { contentType }),
      ...(uploadId === undefined ? {} : { uploadId }),
      ...(declaredSize === undefined ? {} : { declaredSize }),
      ...(completedBy === undefined ? {} : { completedBy }),
    };
  }
  return null;
}

/**
 * Queues one `verify.run` per upload on the `verify` pool, in one call, and
 * records each job's id on its row (`verifyWorkId`): Workpool shares one
 * `onComplete` context across a batch, so `finished` finds the row by its
 * job id instead. A `sweep` job settles an upload nobody reported: see
 * `run`.
 */
export async function enqueueVerify(
  ctx: MutationCtx,
  jobs: { id: Id<"objects">; parts?: CompletedParts; sweep?: boolean }[],
): Promise<void> {
  if (jobs.length === 0) return;
  const workIds = await verifyPool.enqueueActionBatch(
    ctx,
    internal.verify.run,
    jobs,
    { retry: RETRY, onComplete: internal.verify.finished },
  );
  for (const [i, job] of jobs.entries()) {
    await ctx.db.patch(job.id, { verifyWorkId: workIds[i] });
  }
}

/** How long after its expiry an upload is swept again before a failing sweep fails it. */
export const SWEEP_FOR_MS = 24 * 3_600_000;

/** Appended to a failure when the row's config is gone, so nothing could be cleaned up. */
const NOT_CLEANED_UP =
  "the config it was created under is missing, so its bytes were not cleaned up";

/**
 * What a verification run needs of the upload a row awaits (its own, or an
 * open replacement's), with its store's config from the config the row was
 * created under (`null` if that config is missing); `null` once it awaits
 * none. An in-place replacement also carries the previous version's etag
 * and type, so a run can tell that nothing new arrived.
 */
export const load = internalQuery({
  args: { id: v.id("objects") },
  returns: v.union(
    v.null(),
    v.object({
      store: v.string(),
      key: v.optional(v.string()),
      tenant: v.optional(v.string()),
      contentType: v.optional(v.string()),
      uploadId: v.optional(v.string()),
      storeConfig: v.union(v.null(), vStoreConfig),
      credentialsHandle: v.optional(v.string()),
      previous: v.optional(
        v.object({
          etag: v.optional(v.string()),
          contentType: v.optional(v.string()),
        }),
      ),
    }),
  ),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    const upload = row === null ? null : awaited(row);
    if (row === null || upload === null) return null;
    const found = await configForRow(ctx, row);
    const { key, contentType, uploadId } = upload;
    const { tenant, etag } = row;
    return {
      store: row.store,
      ...(key === undefined ? {} : { key }),
      ...(tenant === undefined ? {} : { tenant }),
      ...(contentType === undefined ? {} : { contentType }),
      ...(uploadId === undefined ? {} : { uploadId }),
      storeConfig: found?.store.config ?? null,
      ...(found === null
        ? {}
        : { credentialsHandle: found.config.credentialsHandle }),
      ...(row.status === "replacing"
        ? {
            previous: {
              ...(etag === undefined ? {} : { etag }),
              ...(row.contentType === undefined
                ? {}
                : { contentType: row.contentType }),
            },
          }
        : {}),
    };
  },
});

/** The lower-cased type without parameters: `Image/PNG; q=1` is `image/png`. */
export const essence = (contentType: string) =>
  (contentType.split(";")[0] ?? "").trim().toLowerCase();

/** A provider error that retrying won't fix: a 4xx other than a timeout or throttling. */
function isPermanent(data: ObjectsErrorData): boolean {
  const s = data.status;
  return (
    data.code === "PROVIDER" &&
    s !== undefined &&
    s >= 400 &&
    s < 500 &&
    s !== 408 &&
    s !== 429
  );
}

/** Why `meta` fails the store's checks for an upload declared as `declaredType`, or `null` if it passes. */
function refusal(
  store: StoreConfig,
  name: string,
  meta: ObjectMeta | null,
  declaredType: string,
): string | null {
  if (meta === null) return "no object was uploaded";
  if (store.maxSize !== undefined && meta.size > store.maxSize) {
    return `${meta.size} bytes is over store "${name}"'s limit of ${store.maxSize}`;
  }
  const stored = essence(meta.contentType ?? "");
  if (stored !== essence(declaredType)) {
    return `stored as ${stored || "no content type"}, declared as ${essence(declaredType)}`;
  }
  return null;
}

/**
 * Verifies one upload on the provider: joins a multipart upload's parts,
 * then HEADs the object. It passes when the object exists, fits `maxSize`
 * and its type's essence is the declared one (`accept`); otherwise its bytes
 * are deleted (or the multipart aborted) and the row fails with the reason.
 * Provider errors throw, scrubbed, so the pool retries them.
 *
 * A `sweep` run settles an upload nobody reported by its `pendingExpiresAt`
 * (spec Uploads step 4): valid bytes are accepted as if reported; otherwise
 * an open multipart is aborted, stray bytes are deleted and the upload is
 * discarded (`discard`). An in-place replacement the sweep finds still
 * holding the previous version received nothing new, and is dropped
 * (`unchanged`).
 */
export const run = internalAction({
  args: {
    id: v.id("objects"),
    parts: v.optional(vCompletedParts),
    sweep: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, { id, parts, sweep }) => {
    const job = await ctx.runQuery(internal.verify.load, { id });
    if (job === null) return null;
    const { store: name, storeConfig, key, credentialsHandle } = job;
    if (storeConfig === null || credentialsHandle === undefined) {
      await ctx.runMutation(internal.verify.reject, {
        id,
        reason: "the upload can't be verified",
        uploadOpen: true,
      });
      return null;
    }
    if (key === undefined) {
      if (sweep) {
        await ctx.runMutation(internal.verify.discard, { id });
      } else {
        await ctx.runMutation(internal.verify.reject, {
          id,
          reason: "the upload has no key to verify",
        });
      }
      return null;
    }
    const adapter = adapterFor(storeConfig);
    let secrets: string[] = [];
    try {
      const actx = await adapterContext(
        ctx,
        { ...job, storeConfig, credentialsHandle },
        "upload",
        (c) => {
          secrets = secretsOf(c);
        },
      );
      if (job.uploadId !== undefined && sweep) {
        // Nobody holds the part etags, so the upload can't be joined.
        await abortUpload(adapter, actx, key, job.uploadId, secrets);
        await ctx.runMutation(internal.verify.discard, { id });
        return null;
      }
      if (job.uploadId !== undefined) {
        const refused = await join(
          adapter,
          actx,
          key,
          job.uploadId,
          parts,
          secrets,
        );
        if (refused !== null) {
          await ctx.runMutation(internal.verify.reject, {
            id,
            reason: refused,
          });
          return null;
        }
        await ctx.runMutation(internal.verify.joined, { id });
      }
      const meta = await adapter.head(actx, key);
      // Only a sweep reads an unchanged key as "nothing was uploaded": an
      // app that reported the replace sent it, identical bytes or not.
      const { previous } = job;
      if (
        sweep &&
        previous !== undefined &&
        meta !== null &&
        meta.etag === previous.etag &&
        essence(meta.contentType ?? "") === essence(previous.contentType ?? "")
      ) {
        await ctx.runMutation(internal.verify.unchanged, { id });
        return null;
      }
      let reason = refusal(storeConfig, name, meta, job.contentType ?? "");
      if (reason === null && meta !== null) {
        reason = await ctx.runMutation(internal.verify.accept, {
          id,
          key,
          size: meta.size,
          etag: meta.etag,
        });
        if (reason === null) return null;
      }
      if (meta !== null) await adapter.delete(actx, key);
      if (sweep) {
        await ctx.runMutation(internal.verify.discard, { id });
      } else {
        await ctx.runMutation(internal.verify.reject, {
          id,
          reason: reason ?? "no object was uploaded",
        });
      }
      return null;
    } catch (e) {
      throw scrubError(e, secrets);
    }
  },
});

/**
 * Completes a multipart upload; `null` once it is one object. A part list
 * the provider refuses for good (a 4xx) aborts the upload and returns the
 * reason, scrubbed of `secrets`; a transient error throws for a retry. An
 * upload that is already gone (a retry after the join succeeded) counts as
 * joined: the HEAD decides.
 */
async function join(
  adapter: ObjectAdapter,
  actx: AdapterContext,
  key: string,
  uploadId: string,
  parts: CompletedParts | undefined,
  secrets: string[],
): Promise<string | null> {
  if (parts === undefined || parts.length === 0) {
    await adapter.abortMultipart(actx, key, uploadId);
    return "the multipart upload was completed without its parts";
  }
  try {
    await adapter.completeMultipart(actx, key, uploadId, parts);
  } catch (e) {
    const data = scrubError(e, secrets).data;
    if (!isPermanent(data)) throw e;
    if (data.providerCode !== "NoSuchUpload") {
      await adapter.abortMultipart(actx, key, uploadId);
      return `the parts could not be joined: ${data.message}`;
    }
  }
  return null;
}

/** Aborts a multipart upload; one the provider no longer knows (`NoSuchUpload`) is already gone. */
export async function abortUpload(
  adapter: ObjectAdapter,
  actx: AdapterContext,
  key: string,
  uploadId: string,
  secrets: string[],
): Promise<void> {
  try {
    await adapter.abortMultipart(actx, key, uploadId);
  } catch (e) {
    if (scrubError(e, secrets).data.providerCode !== "NoSuchUpload") throw e;
  }
}

/** The adapter context for a row's provider work: credentials and target (S3), or storage access (Convex). */
export async function adapterContext(
  ctx: ActionCtx,
  job: {
    store: string;
    tenant?: string;
    storeConfig: StoreConfig;
    credentialsHandle: string;
  },
  purpose: CredentialPurpose,
  onCredentials: (creds: S3Credentials) => void,
): Promise<AdapterContext> {
  const { storeConfig } = job;
  if (adapterKindOf(storeConfig) === "convex") {
    return {
      storage: ctx.storage,
      storageMeta: (storageId) =>
        ctx.runQuery(internal.storage.storageMeta, { storageId }),
    };
  }
  const creds = await requireForStore(
    ctx,
    {
      credentialsHandle: job.credentialsHandle,
      stores: { [job.store]: storeConfig },
    },
    job.store,
    job.tenant,
    purpose,
  );
  onCredentials(creds);
  return { target: resolveTarget(storeConfig, creds, job.store) };
}

/** The multipart upload (a row's own, or its replacement's) is joined into one object: it is no longer open. */
export const joined = internalMutation({
  args: { id: v.id("objects") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    const upload = row === null ? null : awaited(row);
    if (row === null || upload?.uploadId === undefined) return null;
    if (row.replacing !== undefined && upload.replacement) {
      const { uploadId: _, ...rest } = row.replacing;
      await ctx.db.patch(id, { replacing: rest });
    } else {
      await ctx.db.patch(id, { uploadId: undefined });
    }
    return null;
  },
});

/**
 * The upload at `key` passed the provider checks. A pending row becomes
 * `ready` with the real size and etag; an open replacement becomes the row's
 * version (`key`, size, etag and type), and a component key's previous
 * version is queued for deletion (`strays`). Usage moves from what the row
 * held to the real size, expiry is scheduled (the upload's own `expiresAt`,
 * else the store's `expireAfter` from now; a replacement without either
 * keeps the row's), and the app's `onUploaded` is queued (`replaced` for a
 * replacement), all per the config the row was created under.
 *
 * Returns why it can't be accepted instead, for the run to delete the bytes
 * and reject it: a real size past the quota, or a row deleted while its
 * upload was verified (the bytes are strays, unless another live row has
 * since taken the key). `null` when the row is settled, or has otherwise
 * moved on (left alone).
 */
export const accept = internalMutation({
  args: {
    id: v.id("objects"),
    key: v.string(),
    size: v.number(),
    etag: v.string(),
  },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { id, key, size, etag }) => {
    const row = await ctx.db.get(id);
    if (row === null) return null;
    const upload = awaited(row);
    if (upload === null || upload.key !== key) {
      const gone = row.status === "deleting" || row.status === "deleted";
      return gone && !(await keyHeld(ctx, row.store, key, id))
        ? "the object was deleted while its upload was verified"
        : null;
    }
    // Two rows never claim one key (a Convex file reported for both): the
    // bytes are the other row's, so they are left alone.
    if (await keyHeld(ctx, row.store, key, id)) {
      const reason = `key "${key}" is held by another object`;
      if (upload.replacement) await failReplacement(ctx, row, reason, true);
      else await fail(ctx, row, reason, true);
      return null;
    }
    const found = await configForRow(ctx, row);
    if (found === null) return "the upload can't be accepted";
    const { config, store } = found;
    // The quota's bytes are re-checked against the real size: a declared
    // size is only the uploader's word. The count was settled at creation.
    const declared = upload.declaredSize ?? 0;
    const delta = size - heldBytes(row);
    if (delta > 0) {
      try {
        await reserve(ctx, store, row.tenant, row.owner, delta, 0, "bytes");
      } catch (e) {
        if (!(e instanceof ObjectsError) || e.data.code !== "QUOTA") throw e;
        return `${size} bytes stored, ${declared} declared: ${e.data.message}`;
      }
    } else if (delta < 0) {
      await adjust(ctx, store, row.tenant, row.owner, { bytes: delta });
    }
    const now = Date.now();
    const expireAfter = store.config.expireAfter;
    const fromStore =
      expireAfter === undefined ? undefined : now + expireAfter * 1000;
    const replacing = row.replacing;
    let expiresAt: number | undefined;
    if (upload.replacement && replacing !== undefined) {
      expiresAt = replacing.expiresAt ?? fromStore ?? row.expiresAt;
      const stray =
        row.key !== undefined && row.key !== key ? row.key : undefined;
      await ctx.db.patch(id, {
        status: "ready",
        key,
        size,
        etag,
        readyAt: now,
        replacing: undefined,
        failure: undefined,
        ...(replacing.contentType === undefined
          ? {}
          : { contentType: replacing.contentType }),
        ...(replacing.declaredSize === undefined
          ? {}
          : { declaredSize: replacing.declaredSize }),
        ...(expiresAt === undefined ? {} : { expiresAt }),
        ...(stray === undefined
          ? {}
          : { strays: [...(row.strays ?? []), { key: stray }] }),
      });
      // Housekeeping deletes the previous version's bytes.
      if (stray !== undefined) {
        await ctx.scheduler.runAfter(0, internal.housekeeping.due, { id });
      }
    } else {
      expiresAt = row.expiresAt ?? fromStore;
      await ctx.db.patch(id, {
        status: "ready",
        size,
        etag,
        readyAt: now,
        uploadId: undefined,
        pendingExpiresAt: undefined,
        ...(expiresAt === undefined ? {} : { expiresAt }),
      });
    }
    if (expiresAt !== undefined) {
      await ctx.scheduler.runAt(expiresAt, internal.housekeeping.due, { id });
    }
    await enqueueUploaded(ctx, config, {
      id: id as unknown as ObjectId,
      store: row.store,
      key,
      owner: row.owner,
      ...(row.tenant === undefined ? {} : { tenant: row.tenant }),
      size,
      contentType:
        (upload.replacement ? replacing?.contentType : row.contentType) ?? "",
      replaced: upload.replacement,
      completedBy: upload.completedBy ?? "app",
    });
    return null;
  },
});

/**
 * Marks a pending row `failed` with `reason` and releases its reservation,
 * per the config it was created under. `bytesGone` says its bytes were
 * deleted or its multipart aborted, so `uploadId` is cleared; otherwise it
 * stays for housekeeping's cleanup. With its config missing, nothing can be
 * released or cleaned up, and the failure says so.
 */
async function fail(
  ctx: MutationCtx,
  row: Doc<"objects">,
  reason: string,
  bytesGone: boolean,
): Promise<void> {
  const found = await configForRow(ctx, row);
  await ctx.db.patch(row._id, {
    status: "failed",
    failure: found === null ? `${reason}; ${NOT_CLEANED_UP}` : reason,
    pendingExpiresAt: undefined,
    ...(bytesGone && found !== null ? { uploadId: undefined } : {}),
  });
  if (found !== null) {
    await adjust(ctx, found.store, row.tenant, row.owner, {
      bytes: -heldBytes(row),
      count: -1,
    });
  }
}

/**
 * An open replacement failed. In place (an app key, status `replacing`) the
 * previous version was overwritten, so the row fails and releases all it
 * held; housekeeping later deletes what is at the key. To a fresh key the
 * previous version is intact: the row stays `ready`, serving it, with the
 * reason in `failure`, and releases what the replacement added. Unless
 * `bytesGone`, the replacement's key is queued for deletion.
 */
async function failReplacement(
  ctx: MutationCtx,
  row: Doc<"objects">,
  reason: string,
  bytesGone: boolean,
): Promise<void> {
  const found = await configForRow(ctx, row);
  const release = (delta: { bytes: number; count?: number }) =>
    found === null
      ? Promise.resolve()
      : adjust(ctx, found.store, row.tenant, row.owner, delta);
  if (row.status === "replacing") {
    await ctx.db.patch(row._id, {
      status: "failed",
      failure: `${reason}; the previous version was overwritten`,
      replacing: undefined,
    });
    await release({ bytes: -heldBytes(row), count: -1 });
    return;
  }
  const r = row.replacing;
  // An open multipart is aborted; joined or single-PUT bytes are deleted.
  const stray =
    bytesGone || r?.key === undefined
      ? undefined
      : r.uploadId === undefined
        ? { key: r.key }
        : { key: r.key, uploadId: r.uploadId };
  await ctx.db.patch(row._id, {
    replacing: undefined,
    failure: `the replace failed: ${reason}`,
    ...(stray === undefined ? {} : { strays: [...(row.strays ?? []), stray] }),
  });
  await release({ bytes: -(heldBytes(row) - (row.size ?? 0)) });
  if (stray !== undefined) {
    await ctx.scheduler.runAfter(0, internal.housekeeping.due, { id: row._id });
  }
}

/**
 * The upload failed: a pending row is `failed` with the reason and its quota
 * is released; an open replacement fails (`failReplacement`). Its bytes are
 * gone (deleted, or the multipart aborted) unless `uploadOpen` says the
 * multipart upload could not be aborted. With `key`, only an upload at that
 * key is rejected.
 */
export const reject = internalMutation({
  args: {
    id: v.id("objects"),
    reason: v.string(),
    uploadOpen: v.optional(v.boolean()),
    /** Only the upload at this key: a superseded replacement's leaves the new one alone. */
    key: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { id, reason, uploadOpen, key }) => {
    const row = await ctx.db.get(id);
    const upload = row === null ? null : awaited(row);
    if (row === null || upload === null) return null;
    if (key !== undefined && upload.key !== key) return null;
    if (upload.replacement) {
      await failReplacement(ctx, row, reason, uploadOpen !== true);
    } else {
      await fail(ctx, row, reason, uploadOpen !== true);
    }
    return null;
  },
});

/**
 * The sweep found no valid upload (its stray bytes are deleted, its
 * multipart aborted): a pending row is removed from the register and its
 * quota released; an open replacement fails (`failReplacement`).
 */
export async function discardUpload(
  ctx: MutationCtx,
  row: Doc<"objects">,
): Promise<void> {
  const upload = awaited(row);
  if (upload === null) return;
  if (upload.replacement) {
    await failReplacement(ctx, row, "no valid replacement was uploaded", true);
    return;
  }
  const found = await configForRow(ctx, row);
  if (found !== null) {
    await adjust(ctx, found.store, row.tenant, row.owner, {
      bytes: -heldBytes(row),
      count: -1,
    });
  }
  await ctx.db.delete(row._id);
}

/** `discardUpload`, for a sweep run. */
export const discard = internalMutation({
  args: { id: v.id("objects") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (row !== null) await discardUpload(ctx, row);
    return null;
  },
});

/**
 * An in-place replacement's key still holds the previous version: nothing
 * new arrived, so the replace is dropped and the row is `ready` as before,
 * releasing what the replacement added. No hook runs.
 */
export const unchanged = internalMutation({
  args: { id: v.id("objects") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (row?.status !== "replacing" || row.replacing === undefined) {
      return null;
    }
    const found = await configForRow(ctx, row);
    await ctx.db.patch(id, { status: "ready", replacing: undefined });
    if (found !== null) {
      await adjust(ctx, found.store, row.tenant, row.owner, {
        bytes: -(heldBytes(row) - (row.size ?? 0)),
      });
    }
    return null;
  },
});

/**
 * The pool's verdict on a run, matched to its row by `verifyWorkId`. A run
 * that ended `failed` (its retries used up) or `canceled` without settling
 * its upload fails it with the scrubbed reason; a sweep run is instead
 * released to sweep again, until it has failed for `SWEEP_FOR_MS`. Its bytes may still be on
 * the provider: an open multipart upload keeps its `uploadId`, and
 * housekeeping cleans up.
 */
export const finished = internalMutation({
  args: vOnCompleteArgs(),
  returns: v.null(),
  handler: async (ctx, { workId, result }) => {
    if (result.kind === "success") return null;
    const row = await ctx.db
      .query("objects")
      .withIndex("by_verifyWorkId", (q) => q.eq("verifyWorkId", workId))
      .unique();
    const upload = row === null ? null : awaited(row);
    if (row === null || upload === null) return null;
    // A sweep that ran out of retries may have valid bytes to find: it is
    // released for housekeeping's hourly look to sweep again, for a day.
    if (upload.completedBy === "sweep") {
      const expired = upload.replacement
        ? row.replacing?.pendingExpiresAt
        : row.pendingExpiresAt;
      if (expired !== undefined && Date.now() - expired < SWEEP_FOR_MS) {
        if (row.replacing !== undefined && upload.replacement) {
          const { completedBy: _, ...rest } = row.replacing;
          await ctx.db.patch(row._id, { replacing: rest });
        } else {
          await ctx.db.patch(row._id, { completedBy: undefined });
        }
        return null;
      }
    }
    let reason = "verification was canceled";
    if (result.kind === "failed") {
      const data = result.errorData as Partial<ObjectsErrorData> | undefined;
      reason = `verification failed: ${typeof data?.message === "string" ? data.message : result.error}`;
    }
    if (upload.replacement) {
      await failReplacement(ctx, row, reason, false);
    } else {
      await fail(ctx, row, reason, false);
    }
    return null;
  },
});
