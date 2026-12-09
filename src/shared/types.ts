import { ConvexError } from "convex/values";

/** An object's id: opaque, issued by the register. */
export type ObjectId = string & { __objectId: true };

/** An object is addressed by id, or by the store and key it is registered under. */
export type ObjectRef = ObjectId | { store: string; key: string };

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
  | "convex";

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
  listing: boolean;
  multipart: boolean;
  /** Smallest part (bytes) except the last. */
  minPartSize: number;
  /** Largest part (bytes). */
  maxPartSize: number;
  /** Largest single PUT (bytes). */
  maxPutSize: number;
  /** Longest signed link lifetime (seconds). */
  maxLinkTtl: number;
  expiringLinks: boolean;
  appChosenKeys: boolean;
  publicUrls: boolean;
  serverSideCopy: boolean;
  batchDelete: boolean;
  postPolicies: boolean;
  /** CORS can be read and set through the API. */
  corsApi: boolean;
  /** A presigned PUT accepts a signed `Content-Type`. */
  signedContentType: boolean;
  /** A presigned GET honours `response-content-*` overrides. */
  responseOverrides: boolean;
};

export type Limits = { bytes?: number; count?: number };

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
  contentType?: string;
  etag?: string;
  metadata?: Record<string, unknown>;
  origin: ObjectOrigin;
  createdAt: number;
  readyAt?: number;
  expiresAt?: number;
  deletedAt?: number;
  failure?: string;
};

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
  | "CREDENTIALS";

export type ObjectsErrorData = {
  code: ErrorCode;
  message: string;
  /** The capability asked for, when `code` is `CAPABILITY`. */
  capability?: string;
};

/** The one error type the component throws; `data.code` says which. */
export class ObjectsError extends ConvexError<ObjectsErrorData> {
  override readonly name = "ObjectsError";

  constructor(code: ErrorCode, message: string, capability?: string) {
    super(
      capability === undefined
        ? { code, message }
        : { code, message, capability },
    );
    this.message = message;
  }
}
