import { filesOf } from "../providers/presets.js";
import { capabilityError } from "../providers/s3/errors.js";
import { resolveTarget } from "../providers/s3/target.js";
import type { AdapterContext, ObjectAdapter } from "../providers/types.js";
import {
  ObjectsError,
  type RuntimeConfig,
  type UploadTarget,
} from "../shared/types.js";
import { internal } from "./_generated/api.js";
import type { Doc, Id } from "./_generated/dataModel.js";
import type { ActionCtx, MutationCtx } from "./_generated/server.js";
import { appContext, type NamedStore } from "./config.js";
import { requireForStore, scrubError, secretsOf } from "./credentials.js";
import { startStorageSweep } from "./orphans.js";

/**
 * What uploads and replaces share besides the rules in
 * `shared/uploadRules.ts`: the multipart plan, signing (single PUTs and
 * Convex upload URLs in a transaction, multipart parts from an action), and
 * aborting a multipart upload.
 */

/**
 * Throws `NOT_READY` while a content type change is queued or running on
 * the object (`retyping`): a replace, restore, copy or move started then
 * could record bytes or a type that are neither version. A restore checks
 * when it starts and again when it opens its write (`openRestore`), so a
 * change made in between fails it there, before a byte is written.
 */
export function refuseWhileRetyping(
  row: Pick<Doc<"objects">, "_id" | "retyping">,
): void {
  if (row.retyping !== undefined) {
    throw new ObjectsError(
      "NOT_READY",
      `object ${row._id}: a content type change is in progress; retry once it has finished`,
    );
  }
}

/**
 * The part size and count for an upload of `size` bytes: the store's
 * `partSize`, raised to the provider's minimum and until the parts fit
 * `maxParts`, and never above the provider's `maxPart`. Every part but the
 * last is the same size, which is what `equalParts` providers (R2) demand.
 * Throws `TOO_LARGE` only when `maxParts` parts of `maxPart` can't hold it.
 */
export function partPlan(
  store: NamedStore,
  size: number,
): { partSize: number; count: number } {
  const m = store.caps.multipart;
  if (m === false) throw capabilityError("multipart", "a multipart upload");
  const partSize = Math.min(
    m.maxPart,
    Math.max(store.config.partSize, m.minPart, Math.ceil(size / m.maxParts)),
  );
  if (Math.ceil(size / partSize) > m.maxParts) {
    throw new ObjectsError(
      "TOO_LARGE",
      `${size} bytes is over store "${store.name}"'s multipart limit of ${m.maxPart * m.maxParts}`,
    );
  }
  return { partSize, count: Math.max(1, Math.ceil(size / partSize)) };
}

export type Signer = (
  key: string | undefined,
  headers: { contentType?: string; contentDisposition?: string },
  guard: {
    /** The declared size, signed as `content-length` where the store can. */
    size?: number;
    /**
     * No object should be at the key, so the PUT may carry `If-None-Match: *`
     * (where the store honours it) and the link can't overwrite once used.
     * Only `insertPending`'s `fresh` may set it, and `replace` to a
     * component key's fresh key; `replace` to an app key overwrites the
     * same key and passes `false`. Server-side writes (put, copy, restore)
     * never sign the condition.
     */
    fresh: boolean;
    /** A plain link: signs only `host` (see `plainPut`). */
    plain?: boolean;
  },
) => Promise<UploadTarget>;

/**
 * Signs uploads to one store: PUTs to each row's key (S3), or upload URLs
 * (Convex storage: the component's own, or the app's through its
 * `uploadUrl` function). Credentials are fetched and the target resolved
 * once, so a batch shares one signing client and its derived key. A PUT
 * link lives for the store's `uploadTtl`, not `linkTtl`: a used link stays
 * valid until it expires, so its window is kept short.
 */
export async function signer(
  ctx: MutationCtx,
  config: RuntimeConfig,
  store: NamedStore,
  tenant: string | undefined,
): Promise<Signer> {
  const { uploadUrl } = store.adapter;
  if (uploadUrl) {
    // The app's storage is the app's: the component never sweeps it.
    if (filesOf(store.config) === "app") {
      const actx = appContext(ctx, store);
      return async () => ({ kind: "convex", url: await uploadUrl(actx) });
    }
    // A file sent to an upload URL and never reported is found by the sweep.
    await startStorageSweep(ctx);
    return async () => ({
      kind: "convex",
      url: await uploadUrl({ storage: ctx.storage }),
    });
  }
  const creds = await requireForStore(
    ctx,
    config,
    store.name,
    tenant,
    "upload",
  );
  const target = resolveTarget(store.config, creds, store.name);
  const now = Date.now();
  const ttl = store.config.uploadTtl;
  const { cacheControl } = store.config;
  return async (key, headers, guard) => {
    if (key === undefined) {
      throw new Error(`store "${store.name}": an S3 upload needs a key`);
    }
    const signed = await store.adapter.presignPut({ target }, key, {
      ttl,
      signedAt: now,
      ...(headers.contentType === undefined
        ? {}
        : { contentType: headers.contentType }),
      ...(cacheControl === undefined ? {} : { cacheControl }),
      ...(headers.contentDisposition === undefined
        ? {}
        : { contentDisposition: headers.contentDisposition }),
      ...(guard.size === undefined ? {} : { contentLength: guard.size }),
      ...(guard.fresh ? { ifNoneMatch: true } : {}),
      ...(guard.plain ? { plain: true } : {}),
    });
    return { kind: "put", ...signed, expiresAt: now + ttl * 1000 };
  };
}

/**
 * Starts the provider's multipart upload for a registered row's upload at
 * `key` and signs a PUT for every part, for the store's `uploadTtl` (part
 * URLs are upload links too). If the provider refuses, or the row no longer
 * awaits the upload, the upload is aborted and the row's upload rejected
 * (its quota released); if even the abort fails, the row keeps the
 * `uploadId` for a later cleanup.
 */
export async function signParts(
  ctx: ActionCtx,
  job: {
    config: RuntimeConfig;
    store: NamedStore;
    id: Id<"objects">;
    key: string;
    tenant?: string;
    contentType: string;
    contentDisposition?: string;
    size: number;
    /** The replacement attempt the upload is for (`replacing.attempt`). */
    attempt?: string;
  },
): Promise<UploadTarget> {
  const { config, store, id, key } = job;
  const { partSize, count } = partPlan(store, job.size);
  const now = Date.now();
  const ttl = store.config.uploadTtl;
  let secrets: string[] = [];
  let target: ReturnType<typeof resolveTarget> | undefined;
  let uploadId: string | undefined;
  const parts: { partNumber: number; url: string }[] = [];
  try {
    const creds = await requireForStore(
      ctx,
      config,
      store.name,
      job.tenant,
      "upload",
    );
    secrets = secretsOf(creds);
    target = resolveTarget(store.config, creds, store.name);
    const { cacheControl } = store.config;
    uploadId = await store.adapter.createMultipart({ target }, key, {
      contentType: job.contentType,
      ...(cacheControl === undefined ? {} : { cacheControl }),
      ...(job.contentDisposition === undefined
        ? {}
        : { contentDisposition: job.contentDisposition }),
    });
    const recorded = await ctx.runMutation(internal.uploads.setUploadId, {
      id,
      key,
      uploadId,
      ...(job.attempt === undefined ? {} : { attempt: job.attempt }),
    });
    if (!recorded) {
      throw new ObjectsError(
        "NOT_FOUND",
        `object ${id} no longer awaits an upload at "${key}"`,
      );
    }
    for (let partNumber = 1; partNumber <= count; partNumber++) {
      const url = await store.adapter.presignPart(
        { target },
        key,
        uploadId,
        partNumber,
        { ttl, signedAt: now },
      );
      parts.push({ partNumber, url });
    }
  } catch (e) {
    const error = scrubError(e, secrets);
    let uploadOpen = false;
    if (uploadId !== undefined && target !== undefined) {
      try {
        // NoSuchUpload: already gone, nothing left open.
        await abortUpload(store.adapter, { target }, key, uploadId, secrets);
      } catch {
        uploadOpen = true;
      }
    }
    const stage = uploadId === undefined ? "started" : "signed";
    await ctx.runMutation(internal.verify.reject, {
      id,
      key,
      ...(job.attempt === undefined ? {} : { attempt: job.attempt }),
      reason: `the multipart upload could not be ${stage}: ${error.data.message}`,
      ...(uploadOpen && uploadId !== undefined
        ? { uploadOpen, uploadId, startedAt: now }
        : {}),
    });
    throw error;
  }
  return {
    kind: "multipart" as const,
    partSize,
    parts,
    expiresAt: now + ttl * 1000,
  };
}

/**
 * Aborts a multipart upload. One the provider no longer knows
 * (`NoSuchUpload`: aborted, expired or joined) needs no abort; what it
 * became is for the caller to find out (`joinEvidence`).
 */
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
