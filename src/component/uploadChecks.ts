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
import type { NamedStore } from "./config.js";
import { requireForStore, scrubError, secretsOf } from "./credentials.js";
import { startStorageSweep } from "./orphans.js";

/**
 * What uploads and replaces share: the store's limits, the multipart plan,
 * signing (single PUTs and Convex upload URLs in a transaction, multipart
 * parts from an action), and aborting a multipart upload.
 */

/** The longest declared content type taken, parameters included. */
export const MAX_CONTENT_TYPE = 255;

/** Whether a content type is within `MAX_CONTENT_TYPE` characters. */
export const typeLengthOk = (contentType: string) =>
  contentType.length <= MAX_CONTENT_TYPE;

/** Throws `TYPE_REFUSED` for a declared content type over `MAX_CONTENT_TYPE` characters. */
export function checkTypeLength(contentType: string): void {
  if (!typeLengthOk(contentType)) {
    throw new ObjectsError(
      "TYPE_REFUSED",
      `a content type is at most ${MAX_CONTENT_TYPE} characters, got ${contentType.length}`,
    );
  }
}

/** The lower-cased type without parameters: `Image/PNG; q=1` is `image/png`. */
export const essence = (contentType: string) =>
  (contentType.split(";")[0] ?? "").trim().toLowerCase();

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

export function checkSize(store: NamedStore, size: number | undefined): void {
  if (size === undefined) return;
  if (!Number.isInteger(size) || size < 0) {
    throw new Error(`size must be a whole number of bytes, got ${size}`);
  }
  const max = store.config.maxSize;
  if (max !== undefined && size > max) {
    throw new ObjectsError(
      "TOO_LARGE",
      `${size} bytes is over store "${store.name}"'s limit of ${max}`,
    );
  }
}

/**
 * Throws `TYPE_REFUSED` for an upload that declares no type (`plainPut`) to a
 * store with `accept`: a type that can't be checked can't be accepted.
 */
export function checkNoType(store: NamedStore): void {
  if (store.config.accept !== undefined) {
    throw new ObjectsError(
      "TYPE_REFUSED",
      `store "${store.name}" accepts only ${store.config.accept.join(", ")}, so an upload needs a declared content type`,
    );
  }
}

/** Whether a content type's essence has the `type/subtype` shape. */
export const typeShapeOk = (contentType: string) =>
  /^[^\s/]+\/[^\s/]+$/.test(essence(contentType));

/** Whether a content type passes the length cap and the shape check a declared one does. */
export const validContentType = (contentType: string) =>
  typeLengthOk(contentType) && typeShapeOk(contentType);

export function checkType(store: NamedStore, contentType: string): void {
  checkTypeLength(contentType);
  const type = essence(contentType);
  if (!typeShapeOk(contentType)) {
    throw new ObjectsError(
      "TYPE_REFUSED",
      `"${contentType}" is not a content type`,
    );
  }
  const accept = store.config.accept;
  if (accept === undefined) return;
  const ok = accept.some((pattern) => {
    const p = essence(pattern);
    if (p === "*" || p === "*/*") return true;
    return p.endsWith("/*") ? type.startsWith(p.slice(0, -1)) : p === type;
  });
  if (!ok) {
    throw new ObjectsError(
      "TYPE_REFUSED",
      `store "${store.name}" does not accept ${type} (accepts ${accept.join(", ")})`,
    );
  }
}

/**
 * Throws unless `size` fits one signed PUT. Multipart is decided by the
 * store's threshold, or forced past the provider's single-PUT limit; it needs
 * a provider call to start, so it can't begin in a transaction.
 */
export function checkSinglePut(
  store: NamedStore,
  size: number | undefined,
): void {
  if (size === undefined) return;
  const { multipart, maxSinglePut } = store.caps;
  const overSingle = size > maxSinglePut;
  if (store.adapter.uploadUrl) {
    // Convex storage takes one upload of any size up to its limit: no
    // threshold, and nothing to split into above it.
    if (overSingle) {
      throw new ObjectsError(
        "TOO_LARGE",
        `${size} bytes is over store "${store.name}"'s single-upload limit of ${maxSinglePut}`,
      );
    }
    return;
  }
  if (
    !overSingle &&
    (multipart === false || size < store.config.multipartThreshold)
  ) {
    return;
  }
  if (multipart === false) {
    throw capabilityError(
      "multipart",
      `an upload of ${size} bytes (over the single-PUT limit)`,
    );
  }
  throw new ObjectsError(
    "CAPABILITY",
    "multipart uploads start from an action",
    "multipart",
  );
}

/** An upload of `size` bytes to `store` goes multipart: an S3 store past its threshold or its single-PUT limit. */
export function needsMultipart(store: NamedStore, size: number): boolean {
  return (
    !store.adapter.uploadUrl &&
    store.caps.multipart !== false &&
    (size >= store.config.multipartThreshold || size > store.caps.maxSinglePut)
  );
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

/**
 * Throws `CAPABILITY plainPut` unless the store can give a plain link (one
 * that signs only `host`) for this upload: not one that sets `Cache-Control`
 * or is `immutable` (the object's headers or key must be pinned by a signed
 * link), not one with its own `Content-Disposition`, and one that fits a
 * single PUT (on a store without multipart, anything up to `maxSinglePut`). Convex storage's upload URL is always plain, so it passes.
 * Run before `checkSinglePut`, so a multipart-sized upload names `plainPut`.
 */
export function checkPlainPut(
  store: NamedStore,
  size: number | undefined,
  contentDisposition?: string,
): void {
  if (store.adapter.uploadUrl) return;
  if (store.config.cacheControl !== undefined) {
    throw capabilityError(
      "plainPut",
      "a plain upload link to a store that sets Cache-Control",
    );
  }
  if (store.config.immutable) {
    throw capabilityError(
      "plainPut",
      "a plain upload link to an immutable store",
    );
  }
  if (contentDisposition !== undefined) {
    throw capabilityError(
      "plainPut",
      "a plain upload link with its own Content-Disposition",
    );
  }
  if (
    size !== undefined &&
    (size > store.caps.maxSinglePut || needsMultipart(store, size))
  ) {
    throw capabilityError(
      "plainPut",
      `a plain upload link for ${size} bytes (it needs a multipart upload)`,
    );
  }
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
 * (Convex storage). Credentials are fetched and the target resolved once, so
 * a batch shares one signing client and its derived key. A PUT link lives
 * for the store's `uploadTtl`, not `linkTtl`: a used link stays valid until
 * it expires, so its window is kept short.
 */
export async function signer(
  ctx: MutationCtx,
  config: RuntimeConfig,
  store: NamedStore,
  tenant: string | undefined,
): Promise<Signer> {
  const { uploadUrl } = store.adapter;
  if (uploadUrl) {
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
