import { ConvexError } from "convex/values";

/** An object's id: opaque, issued by the register. */
export type ObjectId = string & { __objectId: true };

/**
 * An object is addressed by id, or by the store and key it is registered
 * under. A key-form ref sees only rows of its `tenant` (no tenant: only rows
 * without one).
 */
export type ObjectRef =
  | ObjectId
  | { store: string; key: string; tenant?: string };

export type ProviderName =
  | "s3"
  | "r2"
  | "b2"
  | "minio"
  | "maxio"
  | "spaces"
  | "wasabi"
  | "railway"
  | "gcs"
  | "custom"
  | "convex"
  | "app";

export type ObjectStatus =
  | "pending"
  | "ready"
  | "replacing"
  | "deleting"
  | "deleted"
  | "failed";

export type ObjectOrigin = "upload" | "put" | "copy" | "adopted" | "url";

/** What a provider or preset can do. Asking for what it can't throws `CAPABILITY`. */
export type Capabilities = {
  list: boolean;
  multipart:
    | false
    | {
        minPart: number;
        maxPart: number;
        maxParts: number;
        equalParts: boolean;
      };
  maxSinglePut: number;
  maxLinkTtl: number;
  expiringLinks: boolean;
  appKeys: boolean;
  publicUrls: boolean;
  serverSideCopy: boolean;
  uploadPartCopy: boolean;
  batchDelete: boolean;
  signedContentType: boolean;
  responseOverrides: boolean;
  corsReadable: boolean;
  /** The store keeps `Cache-Control` and `Content-Disposition` set at write time (MaxIO drops both). */
  storedHeaders: boolean;
  /**
   * A presigned PUT may sign `content-length` and the store refuses a body of
   * another length (MaxIO refuses any signed header but `host`).
   */
  signedContentLength: boolean;
  /** The store honours a signed `If-None-Match: *` on PUT (412 once the key exists). */
  conditionalPut: boolean;
};

export type Limits = { bytes?: number; count?: number };

/** One quota scope's totals, pending uploads included, with the store's limits for it. */
export type ScopeUsage = { bytes: number; count: number; limits: Limits };

/** What `usage` reports: one entry per scope the store's `quota` declares. */
export type QuotaUsage = { owner?: ScopeUsage; tenant?: ScopeUsage };

/**
 * The handles of the five functions `appStorageFunctions()` mounts in the
 * app, as `createFunctionHandle` makes them. They ride on an `app` store's
 * config, so background work reaches the app's file storage as it reaches
 * its `credentials` query.
 */
export type AppStorageHandles = {
  uploadUrl: string;
  fileUrls: string;
  fileMeta: string;
  filePage: string;
  deleteFiles: string;
};

/** A file in the app's own Convex storage, as its `_storage` row says. */
export type FileMeta = {
  size: number;
  sha256: string;
  contentType?: string;
  /** `_creationTime`, milliseconds. */
  creationTime: number;
};

/** A store's settings after parsing: sizes in bytes, durations in seconds. */
export type StoreConfig = {
  provider: ProviderName;
  bucket?: string;
  region?: string;
  endpoint?: string;
  accountId?: string;
  jurisdiction?: "eu" | "fedramp";
  addressing?: "path" | "virtual";
  keyPrefix: string;
  maxSize?: number;
  accept?: string[];
  linkTtl: number;
  /** How long an upload link (single PUT or multipart part) stays valid; at most `maxLinkTtl`. */
  uploadTtl: number;
  pendingTtl: number;
  expireAfter?: number;
  publicBaseUrl?: string;
  cacheControl?: string;
  immutable: boolean;
  quota?: { perOwner?: Limits; perTenant?: Limits };
  tombstoneRetention: number;
  multipartThreshold: number;
  partSize: number;
  streamCopyMax: number;
  capabilities?: Partial<Capabilities>;
  /** An `app` store's functions in the app; the client fills it in, a declaration can't. */
  appStorage?: AppStorageHandles;
};

export type RuntimeConfig = {
  stores: Record<string, StoreConfig>;
  credentialsHandle: string;
  onUploadedHandle?: string;
  onDeletedHandle?: string;
  hash: string;
};

export type S3Credentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  endpoint?: string;
  bucket?: string;
  region?: string;
};

export type CredentialPurpose =
  | "upload"
  | "download"
  | "read"
  | "write"
  | "delete"
  | "list"
  | "copy"
  | "check";

/** One step of the bucket check. `fix` says what to change in the provider's dashboard. */
export type CheckName =
  | "credentials"
  | "bucket"
  | "write"
  | "read"
  | "delete"
  | "clock"
  | "cors";

export type CheckResult = {
  name: CheckName;
  ok: boolean;
  detail: string;
  fix?: string;
};

export type CheckReport = {
  store: string;
  ok: boolean;
  checks: CheckResult[];
};

export type UploadTarget =
  | {
      kind: "put";
      url: string;
      headers: Record<string, string>;
      expiresAt: number;
    }
  | {
      kind: "multipart";
      partSize: number;
      parts: { partNumber: number; url: string }[];
      expiresAt: number;
    }
  | { kind: "convex"; url: string };

export type ObjectInfo = {
  id: ObjectId;
  store: string;
  key?: string;
  tenant?: string;
  owner: string;
  status: ObjectStatus;
  size?: number;
  /** The size the object was registered with, while it is `pending`; `size` is the real size once verified. */
  declaredSize?: number;
  contentType?: string;
  etag?: string;
  metadata?: Record<string, unknown>;
  origin: ObjectOrigin;
  createdAt: number;
  readyAt?: number;
  expiresAt?: number;
  deletedAt?: number;
  failure?: string;
  /** Set on a tombstone `forget` made: the file was left where it is. */
  forgotten?: true;
};

/** What the app's `onUploaded` hook receives (through the `callbacks` pool). */
export type UploadedEvent = {
  id: ObjectId;
  store: string;
  key: string;
  owner: string;
  tenant?: string;
  size: number;
  contentType: string;
  replaced: boolean;
  completedBy: "app" | "sweep";
};

/** What the app's `onDeleted` hook receives (through the `callbacks` pool). */
export type DeletedEvent = {
  id: ObjectId;
  store: string;
  key: string;
  owner: string;
  tenant?: string;
};

export type JobKind =
  | "copy"
  | "move"
  | "copyToUrl"
  | "restore"
  | "createFromUrl"
  | "adopt"
  | "reconcile"
  | "deletePrefix";

export type JobItemStatus =
  | "queued"
  | "running"
  | "done"
  | "failed"
  | "missing";

/** A background job as the app sees it: never its parameters (a URL may be a write capability). */
export type JobStatus = {
  id: string;
  kind: JobKind;
  status: "running" | "done" | "failed";
  /**
   * Objects done, bytes moved, items failed. Adoption: objects registered
   * and their bytes (reconciliation: unregistered objects found), and keys
   * `skipped` (unsafe keys, keys the owner query mapped to `null`, keys a
   * delete still holds, an immutable store's keys ever registered).
   */
  progress: {
    objects: number;
    bytes: number;
    failed: number;
    skipped?: number;
  };
  /** Why the job failed: every item failed, and this is the first one's reason. */
  error?: string;
  createdAt: number;
  finishedAt?: number;
};

/** One item of a job, as `jobs.items` reports it. */
export type JobItem = {
  id: string;
  objectId?: ObjectId;
  key: string;
  status: JobItemStatus;
  bytesDone: number;
  error?: string;
};

/**
 * The most rows one transactional batch writes and signs: the measured safe
 * share of a mutation's or query's 1 s limit (about 0.5 s for 1000 signatures).
 */
export const MAX_BATCH = 500;

export type ErrorCode =
  | "KEY_TAKEN"
  | "KEY_INVALID"
  | "NOT_FOUND"
  | "NOT_READY"
  | "TOO_LARGE"
  | "TYPE_REFUSED"
  | "QUOTA"
  | "CAPABILITY"
  | "IMMUTABLE"
  | "PROVIDER"
  | "CREDENTIALS"
  /** An app-passed URL the SSRF guard refuses (`urlGuard.ts`); the message names the rule. */
  | "URL_REFUSED";

export type ObjectsErrorData = {
  code: ErrorCode;
  message: string;
  /** The capability asked for, when `code` is `CAPABILITY`. */
  capability?: string;
  /** The provider's own error code (S3 `<Code>`), when `code` is `PROVIDER`. */
  providerCode?: string;
  /** The provider's HTTP status, when `code` is `PROVIDER`. */
  status?: number;
};

/** The one error type the component throws; `data.code` says which. */
export class ObjectsError extends ConvexError<ObjectsErrorData> {
  override readonly name = "ObjectsError";

  constructor(
    code: ErrorCode,
    message: string,
    capability?: string,
    provider?: { providerCode?: string; status?: number },
  ) {
    const data: ObjectsErrorData = { code, message };
    if (capability !== undefined) data.capability = capability;
    if (provider?.providerCode !== undefined) {
      data.providerCode = provider.providerCode;
    }
    if (provider?.status !== undefined) data.status = provider.status;
    super(data);
    this.message = message;
  }
}

/** `CAPABILITY`: `what` needs `capability`, which the store's provider lacks. */
export function capabilityError(
  capability: string,
  what: string,
): ObjectsError {
  return new ObjectsError(
    "CAPABILITY",
    `${what} is not supported by this store (${capability})`,
    capability,
  );
}
