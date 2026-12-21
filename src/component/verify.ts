import { vOnCompleteArgs, Workpool } from "@convex-dev/workpool";
import { v } from "convex/values";
import { filesOf } from "../providers/presets.js";
import { adapterFor } from "../providers/registry.js";
import { resolveTarget } from "../providers/s3/target.js";
import type {
  AdapterContext,
  ObjectAdapter,
  ObjectMeta,
} from "../providers/types.js";
import { unweakened } from "../shared/etag.js";
import {
  type CredentialPurpose,
  type ObjectId,
  ObjectsError,
  type ObjectsErrorData,
  type S3Credentials,
  type StoreConfig,
} from "../shared/types.js";
import { essence, validContentType } from "../shared/uploadRules.js";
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
import { logCleaned } from "./cleaned.js";
import { appContext, configForRow } from "./config.js";
import { requireForStore, scrubError, secretsOf } from "./credentials.js";
import { enqueueUploaded } from "./hooks.js";
import { keyHeldIn, namedByCaller, rowKeySpace } from "./queries.js";
import { failReplacement } from "./replace.js";
import { retireKey } from "./retired.js";
import {
  addStray,
  cleanupNow,
  keyStrays,
  scheduleStrays,
  syncStrayKeys,
} from "./strays.js";
import { abortUpload } from "./uploadChecks.js";
import { adjust, heldBytes, reserve, versionBytes } from "./usage.js";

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
 * and type, so a run can tell that nothing new arrived. `callerNamed`: the
 * key is a file of the app's a caller named (`namedByCaller`), never
 * deleted.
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
      /** When the upload was opened: no later than its multipart's start. */
      startedAt: v.number(),
      storeConfig: v.union(v.null(), vStoreConfig),
      credentialsHandle: v.optional(v.string()),
      callerNamed: v.boolean(),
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
      startedAt:
        upload.replacement && row.replacing !== undefined
          ? row.replacing.startedAt
          : row.createdAt,
      storeConfig: found?.store.config ?? null,
      ...(found === null
        ? {}
        : { credentialsHandle: found.config.credentialsHandle }),
      callerNamed: namedByCaller(
        found?.store ?? null,
        row,
        upload.replacement ? "replacement" : "own",
      ),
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

/** A provider error that retrying won't fix: a 4xx other than a timeout or throttling. */
export function isPermanent(data: ObjectsErrorData): boolean {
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

/**
 * Why `meta` fails the store's checks for an upload declared as
 * `declaredType`, or `null` if it passes. An upload that declared no type
 * (`plainPut`) accepts any stored type.
 */
export function refusal(
  store: StoreConfig,
  name: string,
  meta: ObjectMeta | null,
  declaredType: string | undefined,
): string | null {
  if (meta === null) return "no object was uploaded";
  if (store.maxSize !== undefined && meta.size > store.maxSize) {
    return `${meta.size} bytes is over store "${name}"'s limit of ${store.maxSize}`;
  }
  const stored = essence(meta.contentType ?? "");
  if (declaredType !== undefined && stored !== essence(declaredType)) {
    return `stored as ${stored || "no content type"}, declared as ${essence(declaredType)}`;
  }
  return null;
}

/**
 * Verifies one upload on the provider: joins a multipart upload's parts,
 * then HEADs the object. It passes when the object exists, fits `maxSize`
 * and its type's essence is the declared one (`accept`); otherwise its bytes
 * are deleted (or the multipart aborted) and the row fails with the reason.
 * On an app store the file is left in the app's storage: a caller named it.
 * Provider errors throw, scrubbed, so the pool retries them.
 *
 * A `sweep` run settles an upload nobody reported by its `pendingExpiresAt`
 * (spec Uploads step 4): valid bytes are accepted as if reported; otherwise
 * an open multipart is aborted, stray bytes are deleted and the upload is
 * discarded (`discard`). A multipart upload counts as joined (by an earlier
 * run whose result was lost) only when the key shows it (`joinEvidence`),
 * whatever the provider answers the abort. An in-place replacement the
 * sweep finds still holding the previous version received nothing new, and
 * is dropped (`unchanged`).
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
    // A storage id a caller named on an app store may be any file of the
    // app's, so a failed upload leaves it where it is (`fail` says so), and
    // it is not logged as cleaned. Every other key's bytes are the
    // upload's, a component write's included, and are deleted.
    const keep = job.callerNamed;
    // The key, for the mutation that settles the row to log (`cleaned.ts`),
    // whether or not this run found bytes to delete: a retry after a crash
    // between the delete and that mutation finds none. Logging a key whose
    // bytes stayed does no harm. The component's own storage can't be
    // listed: not its keys.
    const cleaned = (key: string) =>
      keep || filesOf(storeConfig) === "component"
        ? {}
        : { cleaned: { store: name, key } };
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
      const { previous } = job;
      let meta: ObjectMeta | null | undefined;
      if (job.uploadId !== undefined && sweep) {
        // Nobody holds the part etags, so the upload can't be joined: it is
        // aborted. Neither answer proves it was still open (MinIO answers
        // 204 to aborting an upload it has joined; NoSuchUpload may mean
        // aborted elsewhere or expired), so what is at the key decides.
        await abortUpload(adapter, actx, key, job.uploadId, secrets);
        meta = await adapter.head(actx, key);
        if (!joinEvidence(meta, job.startedAt, previous?.etag)) {
          // Not joined: bytes at an upload's own key (never an in-place
          // replacement's previous version) are strays.
          if (meta !== null && previous === undefined) {
            await adapter.delete(actx, key);
          }
          await ctx.runMutation(internal.verify.discard, {
            id,
            ...cleaned(key),
          });
          return null;
        }
        await ctx.runMutation(internal.verify.joined, { id });
      } else if (job.uploadId !== undefined) {
        const joining = await join(adapter, actx, key, job.uploadId, parts, {
          secrets,
          startedAt: job.startedAt,
          ...(previous?.etag === undefined
            ? {}
            : { previousEtag: previous.etag }),
        });
        if (joining.kind === "refused") {
          // The refusal is recorded before any abort, so a retried run
          // meets the same refusal, never a NoSuchUpload of its own making.
          // An upload still open is aborted by the row's cleanup.
          await ctx.runMutation(internal.verify.reject, {
            id,
            key,
            reason: joining.reason,
            ...(joining.open
              ? {
                  uploadOpen: true,
                  uploadId: job.uploadId,
                  startedAt: job.startedAt,
                }
              : {}),
          });
          return null;
        }
        meta = joining.meta;
        await ctx.runMutation(internal.verify.joined, { id });
      }
      if (meta === undefined) meta = await adapter.head(actx, key);
      // Only a sweep reads an unchanged key as "nothing was uploaded": an
      // app that reported the replace sent it, identical bytes or not.
      if (
        sweep &&
        previous !== undefined &&
        meta !== null &&
        meta.etag === previous.etag &&
        essence(meta.contentType ?? "") === essence(previous.contentType ?? "")
      ) {
        await ctx.runMutation(internal.replace.unchanged, { id });
        return null;
      }
      let reason = refusal(storeConfig, name, meta, job.contentType);
      if (reason === null && meta !== null) {
        reason = await ctx.runMutation(internal.verify.accept, {
          id,
          key,
          size: meta.size,
          etag: meta.etag,
          ...(meta.contentType === undefined
            ? {}
            : { contentType: meta.contentType }),
        });
        if (reason === null) return null;
      }
      // A kept file is not gone: the row's cleanup is told so (and keeps it).
      const left = meta !== null && keep;
      if (meta !== null && !keep) await adapter.delete(actx, key);
      const log = cleaned(key);
      if (sweep) {
        await ctx.runMutation(internal.verify.discard, { id, ...log });
      } else {
        await ctx.runMutation(internal.verify.reject, {
          id,
          reason: reason ?? "no object was uploaded",
          ...(left ? { uploadOpen: true } : {}),
          ...log,
        });
      }
      return null;
    } catch (e) {
      throw scrubError(e, secrets);
    }
  },
});

/**
 * Whether what a HEAD found at a multipart upload's key shows the upload was
 * joined there: an object other than the previous version (`previousEtag`)
 * with a multipart-style etag (`"…-N"`), or written at or after the upload
 * started (`startedAt`, to the second: HTTP dates carry no milliseconds).
 * A provider's NoSuchUpload is no proof (the upload may have been aborted
 * elsewhere, or expired), nor is a successful abort (MinIO answers 204 to
 * aborting an upload it has joined).
 */
export function joinEvidence(
  meta: ObjectMeta | null,
  startedAt: number | undefined,
  previousEtag?: string,
): boolean {
  if (meta === null || meta.etag === previousEtag) return false;
  if (/-\d+"?$/.test(meta.etag)) return true;
  return (
    startedAt !== undefined &&
    meta.lastModified >= Math.floor(startedAt / 1000) * 1000
  );
}

/**
 * Completes a multipart upload: `joined` once it is one object (with what
 * a HEAD found, if one was needed). A part list the provider refuses for
 * good (a 4xx), or none at all, is `refused` with the reason, scrubbed, the
 * upload left `open` for the caller to reject before it is aborted; a
 * transient error throws for a retry. An upload the provider no longer
 * knows was joined (a retry after a join whose result was lost) only if
 * the key shows it (`joinEvidence`); otherwise it is gone, and refused.
 */
async function join(
  adapter: ObjectAdapter,
  actx: AdapterContext,
  key: string,
  uploadId: string,
  parts: CompletedParts | undefined,
  o: { secrets: string[]; startedAt: number; previousEtag?: string },
): Promise<
  | { kind: "joined"; meta?: ObjectMeta | null }
  | { kind: "refused"; reason: string; open: boolean }
> {
  if (parts === undefined || parts.length === 0) {
    return {
      kind: "refused",
      reason: "the multipart upload was completed without its parts",
      open: true,
    };
  }
  try {
    await adapter.completeMultipart(actx, key, uploadId, parts);
    return { kind: "joined" };
  } catch (e) {
    const data = scrubError(e, o.secrets).data;
    if (!isPermanent(data)) throw e;
    if (data.providerCode !== "NoSuchUpload") {
      return {
        kind: "refused",
        reason: `the parts could not be joined: ${data.message}`,
        open: true,
      };
    }
  }
  const meta = await adapter.head(actx, key);
  if (joinEvidence(meta, o.startedAt, o.previousEtag)) {
    return { kind: "joined", meta };
  }
  return {
    kind: "refused",
    reason:
      "the multipart upload is gone: it was aborted or expired before it was joined",
    open: false,
  };
}

/** A HEAD that got an answer but couldn't measure it (`UnmeasuredReply`). */
export function isUnmeasured(e: unknown): boolean {
  return e instanceof ObjectsError && e.data.providerCode === "UnmeasuredReply";
}

/**
 * Whether an in-place write left `key` holding the version tagged
 * `previousEtag`: S3 writes are atomic, so a write that failed and whose
 * HEAD still finds that etag (compared without `W/`) landed nothing. A
 * HEAD that fails counts as "no" (the previous version may be gone),
 * except one that got an answer it couldn't measure: that is asked once
 * more. If it still can't be measured, which version is at the key is
 * unknown. When the write is known to have `landed` (it returned), the
 * previous version is gone ("no"). Otherwise the write threw, which
 * usually means nothing was stored but not always (a 2xx with no ETag, a
 * reply lost after the store committed): the previous version is kept
 * ("yes"), the safer guess, since failing it would clean up what may be
 * intact.
 */
export async function stillHolds(
  adapter: ObjectAdapter,
  actx: AdapterContext,
  key: string,
  previousEtag: string | undefined,
  o: { landed?: boolean } = {},
): Promise<boolean> {
  if (previousEtag === undefined) return false;
  for (let attempt = 0; ; attempt++) {
    try {
      const etag = (await adapter.head(actx, key))?.etag;
      return (
        etag !== undefined && unweakened(etag) === unweakened(previousEtag)
      );
    } catch (e) {
      if (!isUnmeasured(e)) return false;
      if (attempt === 1) return o.landed !== true;
    }
  }
}

/** The adapter context for a row's provider work: credentials and target (S3), storage access (Convex), or the app's storage functions (app). */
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
  const files = filesOf(storeConfig);
  if (files === "app") {
    return appContext(ctx, { name: job.store, config: storeConfig });
  }
  if (files === "component") {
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
      await ctx.db.patch(id, { replacing: { ...rest, joined: true } });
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
 * else the store's `expireAfter` from now; a replacement without its own
 * `expiresAt` keeps the row's, or none), and the app's `onUploaded` is
 * queued (`replaced` for a replacement), all per the config the row was
 * created under.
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
    contentType: v.optional(v.string()),
  },
  returns: v.union(v.null(), v.string()),
  handler: (ctx, args) => acceptUpload(ctx, args),
});

/** `accept`, in the caller's transaction (server writes and transfers settle their own uploads). */
export async function acceptUpload(
  ctx: MutationCtx,
  {
    id,
    key,
    size,
    etag,
    contentType,
  }: {
    id: Id<"objects">;
    key: string;
    size: number;
    etag: string;
    /**
     * The type the provider stored, recorded on a first upload whose row
     * declared none (`plainPut`); never for a replacement or a row with a type.
     */
    contentType?: string;
  },
): Promise<string | null> {
  const row = await ctx.db.get(id);
  if (row === null) return null;
  const upload = awaited(row);
  const found = await configForRow(ctx, row);
  // Whether another row holds the key (on the app's storage, in any app
  // store): its bytes are then that row's.
  const heldElsewhere = async () =>
    await keyHeldIn(
      ctx,
      await rowKeySpace(ctx, row, found?.store ?? null),
      key,
      id,
    );
  if (upload === null || upload.key !== key) {
    const gone = row.status === "deleting" || row.status === "deleted";
    return gone && !(await heldElsewhere())
      ? "the object was deleted while its upload was verified"
      : null;
  }
  // Two rows never claim one key (a Convex file reported for both; on the
  // app's storage, by any app store): the bytes are the other row's, so
  // they are left alone.
  if (await heldElsewhere()) {
    const reason = `key "${key}" is held by another object`;
    if (upload.replacement) await failReplacement(ctx, row, reason, true);
    else await fail(ctx, row, reason, true);
    return null;
  }
  if (found === null) return "the upload can't be accepted";
  const { config, store } = found;
  // The quota's bytes are re-checked against the real size: a declared
  // size is only the uploader's word. The count was settled at creation.
  const declared = upload.declaredSize ?? 0;
  const delta = size - versionBytes(row);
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
  const replacing = row.replacing;
  /** An expiry to schedule: a new one, or a first upload's. */
  let expiresAt: number | undefined;
  /** The type recorded for a type-less first upload. */
  let recorded: string | undefined;
  if (upload.replacement && replacing !== undefined) {
    // A replace keeps the object's expiry (and the expiry scheduled for
    // it), or none, unless it set its own: `expireAfter` applies at the
    // first upload only.
    expiresAt = replacing.expiresAt;
    // The previous version's key, deleted now and once more when a link
    // still live for it expires.
    const added =
      row.key !== undefined && row.key !== key
        ? keyStrays(row.key, row.linkIssuedAt, store, now)
        : [];
    let strays = row.strays;
    for (const s of added) strays = addStray(strays, s);
    // The key's latest link: the replacement's (for an in-place key, the
    // later of the two).
    const linkIssuedAt =
      row.key === key
        ? Math.max(row.linkIssuedAt ?? 0, replacing.linkIssuedAt ?? 0) ||
          undefined
        : replacing.linkIssuedAt;
    await ctx.db.patch(id, {
      linkIssuedAt,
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
      ...(added.length > 0 ? { strays } : {}),
    });
    await syncStrayKeys(ctx, id);
    // Housekeeping deletes the previous version's bytes.
    await scheduleStrays(ctx, id, added, now);
  } else {
    const expireAfter = store.config.expireAfter;
    expiresAt =
      row.expiresAt ??
      (expireAfter === undefined ? undefined : now + expireAfter * 1000);
    // The uploader's own Content-Type (a plain link signs none): recorded
    // only if it passes the checks any declared type is held to.
    if (
      row.contentType === undefined &&
      contentType !== undefined &&
      validContentType(contentType)
    ) {
      recorded = contentType;
    }
    await ctx.db.patch(id, {
      ...(recorded === undefined ? {} : { contentType: recorded }),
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
      (upload.replacement
        ? replacing?.contentType
        : (row.contentType ?? recorded)) ?? "",
    replaced: upload.replacement,
    completedBy: upload.completedBy ?? "app",
  });
  return null;
}

/**
 * Marks a pending row `failed` with `reason` and releases its reservation,
 * per the config it was created under. `bytesGone` says its bytes were
 * deleted or its multipart aborted, so `uploadId` is cleared; otherwise it
 * stays for the failure's cleanup. That cleanup is scheduled now, whatever
 * the upload was (`cleanupNow`). A file a caller named on an app store
 * (`namedByCaller`) is left in the app's storage, and the failure says so.
 * With its config missing, nothing can be released or cleaned up, and the
 * failure says so.
 */
async function fail(
  ctx: MutationCtx,
  row: Doc<"objects">,
  reason: string,
  bytesGone: boolean,
): Promise<void> {
  const found = await configForRow(ctx, row);
  // A file a caller named is left where it is: its cleanup keeps it too.
  const left = namedByCaller(found?.store ?? null, row, "own")
    ? `; the file ${row.key} was left in the app's storage`
    : "";
  await ctx.db.patch(row._id, {
    status: "failed",
    failure: found === null ? `${reason}; ${NOT_CLEANED_UP}` : reason + left,
    pendingExpiresAt: undefined,
    ...(bytesGone && found !== null ? { uploadId: undefined } : {}),
  });
  if (found !== null) {
    await adjust(ctx, found.store, row.tenant, row.owner, {
      bytes: -heldBytes(row),
      count: -1,
    });
    await cleanupNow(ctx, row._id);
  }
}

/** A key a verify run settled, for its settling mutation to log. */
const vCleaned = v.optional(v.object({ store: v.string(), key: v.string() }));

/**
 * The upload failed: a pending row is `failed` with the reason and its quota
 * is released; an open replacement fails (`failReplacement`). Its bytes are
 * gone (deleted, or the multipart aborted) unless `uploadOpen` says the
 * upload may have left something (a multipart not aborted yet, or whose
 * abort failed; bytes a server-side write left): the row's cleanup, which
 * every failure schedules at once (`fail`), then deals with it. With `key`,
 * only an upload at that key is rejected.
 */
export const reject = internalMutation({
  args: {
    id: v.id("objects"),
    reason: v.string(),
    uploadOpen: v.optional(v.boolean()),
    /** Only the upload at this key: a superseded replacement's leaves the new one alone. */
    key: v.optional(v.string()),
    /** Only this replacement attempt (one superseded at the same key is another). */
    attempt: v.optional(v.string()),
    /** The multipart `uploadOpen` refers to, kept as a stray if the row has moved on. */
    uploadId: v.optional(v.string()),
    /** When that multipart was started, at the latest. */
    startedAt: v.optional(v.number()),
    /** The key the run settled (its bytes deleted, or found gone), logged in this mutation (`cleaned.ts`). */
    cleaned: vCleaned,
  },
  returns: v.null(),
  handler: async (ctx, { cleaned, ...args }) => {
    if (cleaned !== undefined) {
      await logCleaned(ctx, cleaned.store, cleaned.key);
    }
    return await rejectUpload(ctx, args);
  },
});

/** `reject`, in the caller's transaction. */
export async function rejectUpload(
  ctx: MutationCtx,
  {
    id,
    reason,
    uploadOpen,
    key,
    attempt,
    uploadId,
    startedAt,
    intact,
  }: {
    id: Id<"objects">;
    reason: string;
    uploadOpen?: boolean;
    key?: string;
    attempt?: string;
    uploadId?: string;
    startedAt?: number;
    /** An in-place replacement's key still holds the previous version (`failReplacement`). */
    intact?: boolean;
  },
): Promise<null> {
  const row = await ctx.db.get(id);
  if (row === null) return null;
  const upload = awaited(row);
  const current =
    upload !== null &&
    (key === undefined || upload.key === key) &&
    (attempt === undefined || row.replacing?.attempt === attempt);
  if (upload === null || !current) {
    // The row moved on (superseded, deleted): an open multipart that
    // couldn't be aborted is kept as a stray, so the abort is retried.
    if (uploadOpen === true && key !== undefined && uploadId !== undefined) {
      const stray = {
        key,
        uploadId,
        ...(startedAt === undefined ? {} : { startedAt }),
      };
      await ctx.db.patch(id, { strays: addStray(row.strays, stray) });
      await syncStrayKeys(ctx, id);
      await scheduleStrays(ctx, id, [stray], Date.now());
    }
    return null;
  }
  if (upload.replacement) {
    await failReplacement(
      ctx,
      row,
      reason,
      uploadOpen !== true,
      intact === undefined ? {} : { intact },
    );
  } else {
    await fail(ctx, row, reason, uploadOpen !== true);
  }
  return null;
}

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
  await syncStrayKeys(ctx, row._id);
  // An immutable key is taken for good once anything registered it.
  await retireKey(ctx, found?.store ?? null, row);
}

/** `discardUpload`, for a sweep run. */
export const discard = internalMutation({
  args: { id: v.id("objects"), cleaned: vCleaned },
  returns: v.null(),
  handler: async (ctx, { id, cleaned }) => {
    if (cleaned !== undefined) {
      await logCleaned(ctx, cleaned.store, cleaned.key);
    }
    const row = await ctx.db.get(id);
    if (row !== null) await discardUpload(ctx, row);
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
    const r = row.replacing;
    // In place, a multipart verification may have run out of retries after
    // the provider joined the parts: the previous version may be gone. It
    // is left to the sweep, which finds out (`run`), instead of reverted.
    const inPlaceUnjoined =
      upload.replacement &&
      row.status === "replacing" &&
      r?.multipart === true &&
      r.joined !== true;
    if (inPlaceUnjoined && r !== undefined && upload.completedBy === "app") {
      const { completedBy: _, ...rest } = r;
      await ctx.db.patch(row._id, {
        replacing: { ...rest, joinUnknown: true },
      });
      return null;
    }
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
      // A join still unknown after a day of sweeps counts as overwritten.
      const settled =
        inPlaceUnjoined && r?.joinUnknown === true
          ? { ...row, replacing: { ...r, joined: true } }
          : row;
      await failReplacement(ctx, settled, reason, false);
    } else {
      await fail(ctx, row, reason, false);
    }
    return null;
  },
});
