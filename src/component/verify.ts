import { vOnCompleteArgs } from "@convex-dev/workpool";
import { createFunctionHandle } from "convex/server";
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
  type ObjectId,
  ObjectsError,
  type ObjectsErrorData,
  type RuntimeConfig,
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
import { current, type NamedStore, storeOf } from "./config.js";
import { requireForStore, scrubError, secretsOf } from "./credentials.js";
import { enqueueUploaded } from "./hooks.js";
import { adjust, reserve } from "./usage.js";

/** 1 s, 2 s, 4 s, 8 s between attempts: a provider hiccup, not an outage. */
const RETRY = { maxAttempts: 5, initialBackoffMs: 1000, base: 2 };
const MAX_PARALLELISM = 10;

export type CompletedParts = { partNumber: number; etag: string }[];

/**
 * Queues one `verify.run` per upload on the `verify` pool, in one call. Each
 * job carries its own id as `onComplete` context, so a run that ends failed
 * or canceled after its retries fails its row (`finished`). Workpool's
 * `enqueueActionBatch` shares one context across a batch, so this builds the
 * batch itself through the pool's own `enqueueBatch`, with the settings the
 * `Workpool` class would pass.
 */
export async function enqueueVerify(
  ctx: MutationCtx,
  jobs: { id: Id<"objects">; parts?: CompletedParts }[],
): Promise<void> {
  if (jobs.length === 0) return;
  const fnHandle = await createFunctionHandle(internal.verify.run);
  const onComplete = await createFunctionHandle(internal.verify.finished);
  const runAt = Date.now();
  await ctx.runMutation(components.verify.lib.enqueueBatch, {
    config: { maxParallelism: MAX_PARALLELISM },
    items: jobs.map((fnArgs) => ({
      fnHandle,
      fnName: "verify:run",
      fnType: "action" as const,
      fnArgs,
      runAt,
      retryBehavior: RETRY,
      onComplete: { fnHandle: onComplete, context: { id: fnArgs.id } },
    })),
  });
}

/** The store a row names in the current config, or `null` when it is gone from it. */
function storeIn(config: RuntimeConfig, name: string): NamedStore | null {
  return config.stores[name] ? storeOf(config, name) : null;
}

/** What a verification run needs of a pending row; `null` once it is no longer pending. */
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
      credentialsHandle: v.string(),
    }),
  ),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (row === null || row.status !== "pending") return null;
    const config = await current(ctx);
    const { key, tenant, contentType, uploadId } = row;
    return {
      store: row.store,
      ...(key === undefined ? {} : { key }),
      ...(tenant === undefined ? {} : { tenant }),
      ...(contentType === undefined ? {} : { contentType }),
      ...(uploadId === undefined ? {} : { uploadId }),
      storeConfig: config.stores[row.store] ?? null,
      credentialsHandle: config.credentialsHandle,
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
 */
export const run = internalAction({
  args: { id: v.id("objects"), parts: v.optional(vCompletedParts) },
  returns: v.null(),
  handler: async (ctx, { id, parts }) => {
    const job = await ctx.runQuery(internal.verify.load, { id });
    if (job === null) return null;
    const { store: name, storeConfig, key } = job;
    if (storeConfig === null) {
      await ctx.runMutation(internal.verify.reject, {
        id,
        reason: `store "${name}" is not in the current config, so the upload can't be verified`,
      });
      return null;
    }
    if (key === undefined) {
      await ctx.runMutation(internal.verify.reject, {
        id,
        reason: "the upload has no key to verify",
      });
      return null;
    }
    const adapter = adapterFor(storeConfig);
    let secrets: string[] = [];
    try {
      const actx = await adapterContext(ctx, { ...job, storeConfig }, (c) => {
        secrets = secretsOf(c);
      });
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
      let reason = refusal(storeConfig, name, meta, job.contentType ?? "");
      if (reason === null && meta !== null) {
        reason = await ctx.runMutation(internal.verify.accept, {
          id,
          size: meta.size,
          etag: meta.etag,
        });
        if (reason === null) return null;
      }
      if (meta !== null) await adapter.delete(actx, key);
      await ctx.runMutation(internal.verify.reject, {
        id,
        reason: reason ?? "no object was uploaded",
      });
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

/** The adapter context for a verification: credentials and target (S3), or storage access (Convex). */
async function adapterContext(
  ctx: ActionCtx,
  job: {
    store: string;
    tenant?: string;
    storeConfig: StoreConfig;
    credentialsHandle: string;
  },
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
    "upload",
  );
  onCredentials(creds);
  return { target: resolveTarget(storeConfig, creds, job.store) };
}

/** The multipart upload is joined into one object: it is no longer open. */
export const joined = internalMutation({
  args: { id: v.id("objects") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const row = await ctx.db.get(id);
    if (row?.status === "pending" && row.uploadId !== undefined) {
      await ctx.db.patch(id, { uploadId: undefined });
    }
    return null;
  },
});

/**
 * The upload passed the provider checks: the row becomes `ready` with the
 * real size and etag, usage moves from the declared size to the real one,
 * expiry is scheduled (its own `expiresAt`, else the store's `expireAfter`
 * from now), and the app's `onUploaded` is queued. Returns why it can't be
 * accepted instead (a real size past the quota, a store gone from the
 * config), for the run to delete the bytes and reject it; `null` when the
 * row is settled, or no longer pending (left alone).
 */
export const accept = internalMutation({
  args: { id: v.id("objects"), size: v.number(), etag: v.string() },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { id, size, etag }) => {
    const row = await ctx.db.get(id);
    if (row === null || row.status !== "pending" || row.key === undefined) {
      return null;
    }
    const config = await current(ctx);
    const store = storeIn(config, row.store);
    if (store === null) {
      return `store "${row.store}" is not in the current config`;
    }
    // The quota is re-checked against the real size: a declared size is
    // only the uploader's word.
    const declared = row.declaredSize ?? 0;
    const delta = size - declared;
    if (delta > 0) {
      try {
        await reserve(ctx, store, row.tenant, row.owner, delta, 0);
      } catch (e) {
        if (!(e instanceof ObjectsError) || e.data.code !== "QUOTA") throw e;
        return `${size} bytes stored, ${declared} declared: ${e.data.message}`;
      }
    } else if (delta < 0) {
      await adjust(ctx, store, row.tenant, row.owner, { bytes: delta });
    }
    const now = Date.now();
    const expireAfter = store.config.expireAfter;
    const expiresAt =
      row.expiresAt ??
      (expireAfter === undefined ? undefined : now + expireAfter * 1000);
    await ctx.db.patch(id, {
      status: "ready",
      size,
      etag,
      readyAt: now,
      uploadId: undefined,
      pendingExpiresAt: undefined,
      ...(expiresAt === undefined ? {} : { expiresAt }),
    });
    if (expiresAt !== undefined) {
      await ctx.scheduler.runAt(expiresAt, internal.housekeeping.due, { id });
    }
    await enqueueUploaded(ctx, config, {
      id: id as unknown as ObjectId,
      store: row.store,
      key: row.key,
      owner: row.owner,
      ...(row.tenant === undefined ? {} : { tenant: row.tenant }),
      size,
      contentType: row.contentType ?? "",
      replaced: false,
      completedBy: row.completedBy ?? "app",
    });
    return null;
  },
});

/** Marks a pending row `failed` with `reason` and releases its reservation (when its store is known). */
async function fail(
  ctx: MutationCtx,
  row: Doc<"objects">,
  store: NamedStore | null,
  reason: string,
  keepUploadId = false,
): Promise<void> {
  await ctx.db.patch(row._id, {
    status: "failed",
    failure: reason,
    pendingExpiresAt: undefined,
    ...(keepUploadId ? {} : { uploadId: undefined }),
  });
  if (store !== null) {
    await adjust(ctx, store, row.tenant, row.owner, {
      bytes: -(row.declaredSize ?? 0),
      count: -1,
    });
  }
}

/**
 * The upload failed verification and its bytes are gone (deleted, or the
 * multipart aborted): the row is `failed` with the reason and its quota is
 * released.
 */
export const reject = internalMutation({
  args: { id: v.id("objects"), reason: v.string() },
  returns: v.null(),
  handler: async (ctx, { id, reason }) => {
    const row = await ctx.db.get(id);
    if (row === null || row.status !== "pending") return null;
    const store = storeIn(await current(ctx), row.store);
    await fail(ctx, row, store, reason);
    return null;
  },
});

/**
 * The pool's verdict on a run. A run that ended `failed` (its retries used
 * up) or `canceled` without settling its row fails it with the scrubbed
 * reason. Its bytes may still be on the provider: an open multipart upload
 * keeps its `uploadId` on the row for cleanup.
 */
export const finished = internalMutation({
  args: vOnCompleteArgs(v.object({ id: v.id("objects") })),
  returns: v.null(),
  handler: async (ctx, { context, result }) => {
    if (result.kind === "success") return null;
    const row = await ctx.db.get(context.id);
    if (row === null || row.status !== "pending") return null;
    let reason = "verification was canceled";
    if (result.kind === "failed") {
      const data = result.errorData as Partial<ObjectsErrorData> | undefined;
      reason = `verification failed: ${typeof data?.message === "string" ? data.message : result.error}`;
    }
    const store = storeIn(await current(ctx), row.store);
    await fail(ctx, row, store, reason, true);
    return null;
  },
});
