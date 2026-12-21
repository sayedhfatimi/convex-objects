import { type VString, v } from "convex/values";
import type { ObjectId } from "./types.js";

export const vProviderName = v.union(
  v.literal("s3"),
  v.literal("r2"),
  v.literal("b2"),
  v.literal("minio"),
  v.literal("maxio"),
  v.literal("spaces"),
  v.literal("wasabi"),
  v.literal("railway"),
  v.literal("gcs"),
  v.literal("custom"),
  v.literal("convex"),
  v.literal("app"),
);

export const vObjectStatus = v.union(
  v.literal("pending"),
  v.literal("ready"),
  v.literal("replacing"),
  v.literal("deleting"),
  v.literal("deleted"),
  v.literal("failed"),
);

export const vObjectOrigin = v.union(
  v.literal("upload"),
  v.literal("put"),
  v.literal("copy"),
  v.literal("adopted"),
  v.literal("url"),
);

export const vCredentialPurpose = v.union(
  v.literal("upload"),
  v.literal("download"),
  v.literal("read"),
  v.literal("write"),
  v.literal("delete"),
  v.literal("list"),
  v.literal("copy"),
  v.literal("check"),
);

/** An id arrives as a plain string (the register issues it). */
export const vObjectId = v.string();

export const vObjectRef = v.union(
  vObjectId,
  v.object({
    store: v.string(),
    key: v.string(),
    tenant: v.optional(v.string()),
  }),
);

export const vLimits = v.object({
  bytes: v.optional(v.number()),
  count: v.optional(v.number()),
});

/** `ScopeUsage`: one quota scope's totals and limits. */
export const vScopeUsage = v.object({
  bytes: v.number(),
  count: v.number(),
  limits: vLimits,
});

/** `QuotaUsage | null`: what the `usage` query returns. */
export const vQuotaUsage = v.union(
  v.null(),
  v.object({
    owner: v.optional(vScopeUsage),
    tenant: v.optional(vScopeUsage),
  }),
);

export const vCapabilities = v.object({
  list: v.optional(v.boolean()),
  multipart: v.optional(
    v.union(
      v.literal(false),
      v.object({
        minPart: v.number(),
        maxPart: v.number(),
        maxParts: v.number(),
        equalParts: v.boolean(),
      }),
    ),
  ),
  maxSinglePut: v.optional(v.number()),
  maxLinkTtl: v.optional(v.number()),
  expiringLinks: v.optional(v.boolean()),
  appKeys: v.optional(v.boolean()),
  publicUrls: v.optional(v.boolean()),
  serverSideCopy: v.optional(v.boolean()),
  uploadPartCopy: v.optional(v.boolean()),
  batchDelete: v.optional(v.boolean()),
  signedContentType: v.optional(v.boolean()),
  responseOverrides: v.optional(v.boolean()),
  corsReadable: v.optional(v.boolean()),
  storedHeaders: v.optional(v.boolean()),
  signedContentLength: v.optional(v.boolean()),
  conditionalPut: v.optional(v.boolean()),
});

/** The handles of the app's five storage functions, as an `app` store's config carries them. */
const vAppStorageHandles = v.object({
  uploadUrl: v.string(),
  fileUrls: v.string(),
  fileMeta: v.string(),
  filePage: v.string(),
  deleteFiles: v.string(),
});

/** `FileMeta`: a file in the app's Convex storage, as `fileMeta` and `filePage` report it. */
export const vFileMeta = v.object({
  size: v.number(),
  sha256: v.string(),
  contentType: v.optional(v.string()),
  creationTime: v.number(),
});

export const vStoreConfig = v.object({
  provider: vProviderName,
  bucket: v.optional(v.string()),
  region: v.optional(v.string()),
  endpoint: v.optional(v.string()),
  accountId: v.optional(v.string()),
  jurisdiction: v.optional(v.union(v.literal("eu"), v.literal("fedramp"))),
  addressing: v.optional(v.union(v.literal("path"), v.literal("virtual"))),
  keyPrefix: v.string(),
  maxSize: v.optional(v.number()),
  accept: v.optional(v.array(v.string())),
  linkTtl: v.number(),
  uploadTtl: v.number(),
  pendingTtl: v.number(),
  expireAfter: v.optional(v.number()),
  publicBaseUrl: v.optional(v.string()),
  cacheControl: v.optional(v.string()),
  immutable: v.boolean(),
  quota: v.optional(
    v.object({
      perOwner: v.optional(vLimits),
      perTenant: v.optional(vLimits),
    }),
  ),
  tombstoneRetention: v.number(),
  multipartThreshold: v.number(),
  partSize: v.number(),
  streamCopyMax: v.number(),
  capabilities: v.optional(vCapabilities),
  appStorage: v.optional(vAppStorageHandles),
});

export const vRuntimeConfig = v.object({
  stores: v.record(v.string(), vStoreConfig),
  credentialsHandle: v.string(),
  onUploadedHandle: v.optional(v.string()),
  onDeletedHandle: v.optional(v.string()),
  hash: v.string(),
});

export const vUploadTarget = v.union(
  v.object({
    kind: v.literal("put"),
    url: v.string(),
    headers: v.record(v.string(), v.string()),
    expiresAt: v.number(),
  }),
  v.object({
    kind: v.literal("multipart"),
    partSize: v.number(),
    parts: v.array(v.object({ partNumber: v.number(), url: v.string() })),
    expiresAt: v.number(),
  }),
  v.object({ kind: v.literal("convex"), url: v.string() }),
);

export const vObjectInfo = v.object({
  id: vObjectId,
  store: v.string(),
  key: v.optional(v.string()),
  tenant: v.optional(v.string()),
  owner: v.string(),
  status: vObjectStatus,
  size: v.optional(v.number()),
  declaredSize: v.optional(v.number()),
  contentType: v.optional(v.string()),
  etag: v.optional(v.string()),
  metadata: v.optional(v.record(v.string(), v.any())),
  origin: vObjectOrigin,
  createdAt: v.number(),
  readyAt: v.optional(v.number()),
  expiresAt: v.optional(v.number()),
  deletedAt: v.optional(v.number()),
  failure: v.optional(v.string()),
  forgotten: v.optional(v.literal(true)),
});

/** The parts of a multipart upload, as the uploader reports them on completion. */
export const vCompletedParts = v.array(
  v.object({ partNumber: v.number(), etag: v.string() }),
);

/**
 * An object's id in a hook event: a plain string on the wire, typed as the
 * branded `ObjectId`, so a hook declared with these validators fits the
 * hook options as it is.
 */
const vEventObjectId = v.string() as VString<ObjectId>;

/** The app's `onUploaded` hook takes these args: `internalMutation({ args: vUploadedEvent, … })`. */
export const vUploadedEvent = v.object({
  id: vEventObjectId,
  store: v.string(),
  key: v.string(),
  owner: v.string(),
  tenant: v.optional(v.string()),
  size: v.number(),
  contentType: v.string(),
  replaced: v.boolean(),
  completedBy: v.union(v.literal("app"), v.literal("sweep")),
});

/** The app's `onDeleted` hook takes these args: `internalMutation({ args: vDeletedEvent, … })`. */
export const vDeletedEvent = v.object({
  id: vEventObjectId,
  store: v.string(),
  key: v.string(),
  owner: v.string(),
  tenant: v.optional(v.string()),
});

export const vJobKind = v.union(
  v.literal("copy"),
  v.literal("move"),
  v.literal("copyToUrl"),
  v.literal("restore"),
  v.literal("createFromUrl"),
  v.literal("adopt"),
  v.literal("reconcile"),
  v.literal("deletePrefix"),
);

export const vJobItemStatus = v.union(
  v.literal("queued"),
  v.literal("running"),
  v.literal("done"),
  v.literal("failed"),
  v.literal("missing"),
);

export const vJobProgress = v.object({
  objects: v.number(),
  bytes: v.number(),
  failed: v.number(),
  skipped: v.optional(v.number()),
});

export const vJobStatus = v.object({
  id: v.string(),
  kind: vJobKind,
  status: v.union(v.literal("running"), v.literal("done"), v.literal("failed")),
  progress: vJobProgress,
  error: v.optional(v.string()),
  createdAt: v.number(),
  finishedAt: v.optional(v.number()),
});

export const vJobItem = v.object({
  id: v.string(),
  objectId: v.optional(vObjectId),
  key: v.string(),
  status: vJobItemStatus,
  bytesDone: v.number(),
  error: v.optional(v.string()),
});

export const vCheckReport = v.object({
  store: v.string(),
  ok: v.boolean(),
  checks: v.array(
    v.object({
      name: v.union(
        v.literal("credentials"),
        v.literal("bucket"),
        v.literal("write"),
        v.literal("read"),
        v.literal("delete"),
        v.literal("clock"),
        v.literal("cors"),
      ),
      ok: v.boolean(),
      detail: v.string(),
      fix: v.optional(v.string()),
    }),
  ),
});
