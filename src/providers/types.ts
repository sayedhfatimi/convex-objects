import type { StorageReader, StorageWriter } from "convex/server";
import type {
  AppStorageHandles,
  Capabilities,
  S3Credentials,
} from "../shared/types.js";
import type { S3Target } from "./s3/target.js";

export type { Capabilities, S3Credentials, S3Target };

/** A bucket CORS rule, as read back from the provider. */
export type CorsRule = {
  origins: string[];
  methods: string[];
  headers: string[];
  expose: string[];
};

/** What every adapter method receives first. S3 adapters need `target`; the Convex adapter needs `storage`. */
export type AdapterContext = {
  target?: S3Target;
  storage?: StorageReader | StorageWriter;
  /** Defaults to the global `fetch`; tests inject their own. */
  fetch?: typeof fetch;
  /**
   * Called with the headers of every reply a signed request got, success or
   * error, so the bucket check can read the provider's `Date`.
   */
  onReply?: (headers: Headers) => void;
  /**
   * Convex storage only: reads a file's system-table metadata. Actions can't
   * read `_storage`, so the component binds this to its `storageMeta` query.
   * `etag` of a stored file is its `sha256`.
   */
  storageMeta?: (id: string) => Promise<StorageMeta | null>;
  /**
   * App storage only: the handles of the app's five functions and the
   * context's runners that call them. A query context can't run a mutation,
   * so `runMutation` is optional; what needs it throws a plain `Error`
   * without it.
   */
  app?: {
    handles: AppStorageHandles;
    runQuery: (
      handle: string,
      args: Record<string, unknown>,
    ) => Promise<unknown>;
    runMutation?: (
      handle: string,
      args: Record<string, unknown>,
    ) => Promise<unknown>;
  };
};

/** A Convex file's `_storage` system-table row, as the adapter needs it. */
export type StorageMeta = {
  size: number;
  contentType?: string;
  sha256: string;
  /** `_creationTime`, milliseconds. */
  creationTime: number;
};

export type SignOptions = { ttl: number; signedAt: number };

export type PutBody = ReadableStream | Uint8Array | string;

export type ObjectMeta = {
  size: number;
  etag: string;
  contentType?: string;
  lastModified: number;
};

export type WriteHeaders = {
  contentType?: string;
  cacheControl?: string;
  contentDisposition?: string;
};

/**
 * Best-effort hardening of an upload link, so it can't be reused for other
 * bytes. Each is signed (and returned in `headers`) only where the store has
 * the capability, and silently skipped elsewhere: the app never asked for
 * them, so the silent-flattening rule doesn't apply.
 */
export type PutConditions = {
  /** Signed as `content-length` where `signedContentLength`. */
  contentLength?: number;
  /** Signs `if-none-match: *` where `conditionalPut`: only for a key with no object behind it. */
  ifNoneMatch?: boolean;
  /**
   * A plain link: signs only `host`, whatever the capabilities, so the
   * uploader may send any headers. `headers` still lists the write headers,
   * as advice rather than a signed requirement. `contentLength` and
   * `ifNoneMatch` are not signed or returned.
   */
  plain?: boolean;
};

/** One file of a provider listing. */
export type ListedObject = {
  key: string;
  size: number;
  etag: string;
  lastModified: number;
  /** Known only where the provider's listing says it (the app's file storage). */
  contentType?: string;
};

export interface ObjectAdapter {
  capabilities: Capabilities;
  /**
   * The order `list` returns keys in. Absent means `"key"` (S3, the fake):
   * ascending by key, so a listing merges with the register's key order. App
   * storage lists in `"creation"` order, its keys being random ids.
   */
  listOrder?: "key" | "creation";
  presignPut(
    ctx: AdapterContext,
    key: string,
    o: SignOptions & WriteHeaders & PutConditions,
  ): Promise<{ url: string; headers: Record<string, string> }>;
  presignGet(
    ctx: AdapterContext,
    key: string,
    o: SignOptions & {
      filename?: string;
      disposition?: "inline" | "attachment";
      contentType?: string;
      /** Convex storage only: demand a link that expires. */
      requireExpiry?: boolean;
    },
  ): Promise<string>;
  presignPart(
    ctx: AdapterContext,
    key: string,
    uploadId: string,
    partNumber: number,
    o: SignOptions,
  ): Promise<string>;
  head(ctx: AdapterContext, key: string): Promise<ObjectMeta | null>;
  /** App storage only: `head` for up to 500 keys in one read, in the keys' order. */
  headMany?(
    ctx: AdapterContext,
    keys: string[],
  ): Promise<(ObjectMeta | null)[]>;
  /**
   * The object's bytes (a range of them). With `ifMatch` (an S3 etag) the
   * provider refuses with 412 once the object is another version, so a
   * transfer read in parts never stitches two versions together.
   */
  get(
    ctx: AdapterContext,
    key: string,
    o?: { range?: [number, number]; ifMatch?: string },
  ): Promise<Response>;
  /**
   * Writes a body. On S3 the etag is the object's ETag; on Convex storage a
   * write allocates a new file, so the returned `etag` is the new storage id
   * (the key the caller must record), not a checksum.
   */
  put(
    ctx: AdapterContext,
    key: string,
    body: PutBody,
    o: WriteHeaders & { contentLength: number },
  ): Promise<{ etag: string }>;
  list(
    ctx: AdapterContext,
    prefix: string,
    o: { cursor?: string; limit: number },
  ): Promise<{
    items: ListedObject[];
    cursor?: string;
  }>;
  delete(ctx: AdapterContext, key: string): Promise<void>;
  deleteMany(
    ctx: AdapterContext,
    keys: string[],
  ): Promise<{ failed: { key: string; code: string }[] }>;
  copy(
    ctx: AdapterContext,
    fromKey: string,
    toKey: string,
    o?: {
      contentType?: string;
      cacheControl?: string;
      contentDisposition?: string;
      fromTarget?: S3Target;
      /** `x-amz-copy-source-if-match`: 412 once the source is another version. */
      ifMatch?: string;
    },
  ): Promise<{ etag: string }>;
  createMultipart(
    ctx: AdapterContext,
    key: string,
    o: WriteHeaders,
  ): Promise<string>;
  uploadPart(
    ctx: AdapterContext,
    key: string,
    uploadId: string,
    partNumber: number,
    body: ReadableStream,
    contentLength: number,
  ): Promise<string>;
  /** As `copy`, the source may sit in `fromTarget`'s bucket on the same endpoint. */
  uploadPartCopy(
    ctx: AdapterContext,
    key: string,
    uploadId: string,
    partNumber: number,
    fromKey: string,
    range: [number, number],
    o?: { fromTarget?: S3Target; ifMatch?: string },
  ): Promise<string>;
  completeMultipart(
    ctx: AdapterContext,
    key: string,
    uploadId: string,
    parts: { partNumber: number; etag: string }[],
  ): Promise<{ etag: string }>;
  abortMultipart(
    ctx: AdapterContext,
    key: string,
    uploadId: string,
  ): Promise<void>;
  getCors(ctx: AdapterContext): Promise<CorsRule[] | null>;
  /** Convex storage only: a fresh upload URL, used in place of `presignPut`. */
  uploadUrl?(ctx: AdapterContext): Promise<string>;
}
