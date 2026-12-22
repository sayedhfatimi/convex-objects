import {
  createFunctionHandle,
  type FunctionReference,
  type GenericActionCtx,
  type GenericDataModel,
  type GenericMutationCtx,
  type GenericQueryCtx,
  type PaginationOptions,
  type PaginationResult,
} from "convex/server";
import { v } from "convex/values";
import type { ComponentApi } from "../component/_generated/component.js";
import { capabilitiesOf } from "../providers/presets.js";
import { resolveTarget } from "../providers/s3/target.js";
import { assertSafeKey } from "../shared/keys.js";
import { checkLinkItems, storeNamed } from "../shared/linkStore.js";
import {
  type AppStorageHandles,
  type CheckReport,
  type CredentialPurpose,
  type DeletedEvent,
  type FileMeta,
  type JobItem,
  type JobItemStatus,
  type JobStatus,
  type Limits,
  MAX_BATCH,
  type ObjectId,
  type ObjectInfo,
  type ObjectRef,
  type QuotaUsage,
  type RuntimeConfig,
  type S3Credentials,
  type StoreConfig,
  type UploadedEvent,
  type UploadTarget,
} from "../shared/types.js";
import { parseDuration, parseSize } from "../shared/units.js";
import { vCredentialPurpose } from "../shared/validators.js";

export { APP_CAPABILITIES } from "../providers/presets.js";
export type {
  AppStorageHandles,
  Capabilities,
  CheckName,
  CheckReport,
  CheckResult,
  CredentialPurpose,
  DeletedEvent,
  ErrorCode,
  FileMeta,
  JobItem,
  JobItemStatus,
  JobKind,
  JobStatus,
  Limits,
  ObjectId,
  ObjectInfo,
  ObjectOrigin,
  ObjectRef,
  ObjectStatus,
  ObjectsErrorData,
  ProviderName,
  QuotaUsage,
  S3Credentials,
  ScopeUsage,
  StoreConfig,
  UploadedEvent,
  UploadTarget,
} from "../shared/types.js";
export { ObjectsError } from "../shared/types.js";
export {
  vCredentialPurpose,
  vDeletedEvent,
  vFileMeta,
  vObjectInfo,
  vObjectRef,
  vUploadedEvent,
  vUploadTarget,
} from "../shared/validators.js";
export { appStorageFunctions } from "./appStorage.js";

/** A size: bytes, or a string such as `"2 GB"` (10⁹) or `"16 MiB"` (2²⁰). */
export type Size = number | string;
/** A duration: seconds, or a string such as `"15m"`, `"1h"`, `"30d"`. */
export type Duration = number | string;

type LimitsInput = { bytes?: Size; count?: number };

/**
 * A store as the app declares it: `StoreConfig` with human units and these
 * defaults: `keyPrefix ""`, `linkTtl "1h"`, `uploadTtl "15m"`, `pendingTtl "24h"`,
 * `tombstoneRetention "30d"`, `multipartThreshold "100 MiB"`,
 * `partSize "16 MiB"`, `streamCopyMax "1 GiB"`, `immutable false`.
 */
export type StoreInput = Omit<
  StoreConfig,
  | "keyPrefix"
  | "maxSize"
  | "linkTtl"
  | "uploadTtl"
  | "pendingTtl"
  | "expireAfter"
  | "immutable"
  | "quota"
  | "tombstoneRetention"
  | "multipartThreshold"
  | "partSize"
  | "streamCopyMax"
  | "appStorage"
> & {
  keyPrefix?: string;
  maxSize?: Size;
  linkTtl?: Duration;
  /** How long an upload link stays valid (at most the provider's `maxLinkTtl`). */
  uploadTtl?: Duration;
  pendingTtl?: Duration;
  /**
   * Deletes an object this long after its first upload is verified, unless
   * the upload set its own `expiresAt`. A replace never restarts it.
   */
  expireAfter?: Duration;
  immutable?: boolean;
  quota?: { perOwner?: LimitsInput; perTenant?: LimitsInput };
  tombstoneRetention?: Duration;
  multipartThreshold?: Size;
  partSize?: Size;
  streamCopyMax?: Size;
};

/** The arguments the component passes the app's `credentials` query. */
export type CredentialsArgs = {
  store: string;
  tenant: string | null;
  purpose: CredentialPurpose;
};

/** Validators for the app's `credentials` query: `internalQuery({ args: credentialsArgs, … })`. */
export const credentialsArgs = {
  store: v.string(),
  tenant: v.union(v.string(), v.null()),
  purpose: vCredentialPurpose,
};

/**
 * The app's five storage functions, as `appStorageFunctions()` mounts them:
 * pass `internal.<module>` of the module that exports them.
 */
export type AppStorageApi = {
  uploadUrl: FunctionReference<
    "mutation",
    "internal",
    Record<string, never>,
    string
  >;
  fileUrls: FunctionReference<
    "query",
    "internal",
    { ids: string[] },
    (string | null)[]
  >;
  fileMeta: FunctionReference<
    "query",
    "internal",
    { ids: string[] },
    (FileMeta | null)[]
  >;
  filePage: FunctionReference<
    "query",
    "internal",
    { cursor: string | null; numItems: number },
    { files: (FileMeta & { id: string })[]; cursor: string | null }
  >;
  deleteFiles: FunctionReference<
    "mutation",
    "internal",
    { ids: string[] },
    null
  >;
};

export type ObjectsOptions = {
  /**
   * The app's internal **query** returning the credentials for
   * `{ store, tenant, purpose }` (or `null`). It is called per signing, from
   * the component's queries, mutations and actions, so it must not need the
   * network; `envCredentials` builds the common case.
   */
  credentials: FunctionReference<
    "query",
    "internal",
    CredentialsArgs,
    S3Credentials | null
  >;
  stores: Record<string, StoreInput>;
  onUploaded?: FunctionReference<"mutation", "internal", UploadedEvent, null>;
  onDeleted?: FunctionReference<"mutation", "internal", DeletedEvent, null>;
  /**
   * The functions `appStorageFunctions()` mounts, for stores with provider
   * `app`; required when one is declared, and left out otherwise.
   */
  appStorage?: AppStorageApi;
};

/** A file already in the app's storage, to register under its storage id. */
export type RegisterInput = {
  store: string;
  /** The file's storage id. */
  key: string;
  /** From the app's own authorisation, never from client arguments. */
  owner: string;
  tenant?: string;
  metadata?: Record<string, unknown>;
  /** When the object is deleted (ms since the epoch). */
  expiresAt?: number;
};

export type CreateUploadInput = {
  store: string;
  /** From the app's own authorisation, never from client arguments. */
  owner: string;
  tenant?: string;
  /** The declared size in bytes; verified against the stored object. */
  size: number;
  /** An app-chosen key under the store's `keyPrefix`; default `keyPrefix + id`. */
  key?: string;
  metadata?: Record<string, unknown>;
  /** When the object is deleted (ms since the epoch). */
  expiresAt?: number;
  /** The object's own `Content-Disposition`; needs `storedHeaders`. */
  contentDisposition?: string;
} & (
  | {
      /** The declared type; the stored object must have it. */
      contentType: string;
      /**
       * A plain link: signs only `host`, so the uploader may send any headers.
       * Refused on a store with `cacheControl` or `immutable`, with
       * `contentDisposition`, and for a multipart-sized upload.
       */
      plainPut?: boolean;
    }
  | {
      /** Left out, verification records the stored type without comparing it. */
      contentType?: string;
      plainPut: true;
    }
);

export type UploadLinksInput = {
  store: string;
  owner: string;
  tenant?: string;
} & (
  | {
      /** `size` may be left out only on a store without a quota. */
      items: {
        key: string;
        contentType: string;
        size?: number;
        /** When the object is deleted (ms since the epoch), as `CreateUploadInput.expiresAt`. */
        expiresAt?: number;
      }[];
      /** Every link signs only `host`; refused as `CreateUploadInput.plainPut` is. */
      plainPut?: boolean;
      /**
       * An item whose key holds a `ready` object of the same owner at an
       * app-chosen key replaces it, keeping its id. Refused on an
       * `immutable` store and with `plainPut`.
       */
      overwrite?: boolean;
    }
  | {
      /** A type may be left out of an item: see `CreateUploadInput.contentType`. */
      items: {
        key: string;
        contentType?: string;
        size?: number;
        expiresAt?: number;
      }[];
      plainPut: true;
    }
);

/**
 * What `completeUpload` takes: one upload, with its part etags (multipart)
 * or storage id (Convex storage), or many uploads by id (a worker's batch).
 */
export type CompleteUploadInput =
  | {
      id: ObjectId;
      /** A multipart upload's parts, as the provider answered each part's PUT. */
      parts?: { partNumber: number; etag: string }[];
      /** A Convex upload's storage id, from the upload URL's reply. */
      storageId?: string;
    }
  | { ids: ObjectId[] };

/** What `replace` takes: the new version's type and size, and its expiry. */
export type ReplaceInput = {
  contentType: string;
  /** The new version's declared size in bytes; verified as on upload. */
  size: number;
  /**
   * When the object is deleted (ms since the epoch), from when the new
   * version is verified. Left out, the object keeps the expiry it had, or
   * none: the store's `expireAfter` applies at the first upload only.
   */
  expiresAt?: number;
};

/** What `updateMetadata` takes; each left out stays as it is. */
export type UpdateMetadataInput = {
  /** The object's app metadata, replaced whole. */
  metadata?: Record<string, unknown>;
  /** A new content type, written on the provider by a server-side copy. */
  contentType?: string;
  /** When the object is deleted (ms since the epoch); `null` clears its expiry. */
  expiresAt?: number | null;
};

export type DownloadOptions = {
  /**
   * How long the link must stay valid; default the store's `linkTtl`. It is
   * signed for `min(maxLinkTtl, ttl + 5 min)` (`maxLinkTtl` is 7 days on
   * SigV4), so past `maxLinkTtl − 5 min` the cap wins and the link may be
   * valid up to five minutes less than `ttl`. A Convex store's links don't
   * expire, so a `ttl` there throws `CAPABILITY expiringLinks`.
   */
  ttl?: Duration;
  /** The download's file name; needs `responseOverrides`. */
  filename?: string;
  /** `attachment` (the default with a filename) or `inline`; needs `responseOverrides`. */
  disposition?: "inline" | "attachment";
  /**
   * The caller's coarse clock (ms since the epoch), which picks the
   * five-minute bucket the link is signed for. Pass `useTimeBucket()` from
   * `@sayedhfatimi/convex-objects/react` through your query's arguments: a
   * subscribed query is not re-run as time passes, so without `at` a link
   * is valid for `ttl` from when the query last ran, not from when the page
   * reads it. `at` is clamped to within five minutes of the server's clock,
   * so it can shift a link's validity window by at most five minutes either
   * way (a skewed client clock is corrected to that bound): a link stays
   * valid at most `ttl` + 10 minutes from the server's clock.
   */
  at?: number;
};

/** What `put` takes: a small body (at most 5 MiB) and how to register it. */
export type PutInput = {
  store: string;
  /** From the app's own authorisation, never from client arguments. */
  owner: string;
  tenant?: string;
  /** An app-chosen key; one already registered for `tenant` is replaced. Default `keyPrefix + id`. */
  key?: string;
  body: string | ArrayBuffer;
  contentType: string;
  metadata?: Record<string, unknown>;
};

/** What the provider says of an object (`head`). */
export type ProviderMeta = {
  size: number;
  etag: string;
  contentType?: string;
  lastModified: number;
};

export type CheckInput = {
  store: string;
  /** The app origins browsers upload from (`https://app.example.com`); their CORS is checked where the provider lets the API read it. */
  origins: string[];
  tenant?: string;
};

export type ListProviderInput = {
  store: string;
  /** Under the store's `keyPrefix`. */
  prefix: string;
  cursor?: string;
  /** At most 1000 (the default). */
  limit?: number;
};

/**
 * What `copy` takes: one object, or every registered object under a prefix
 * whose tenant is `tenant` (none: only objects without a tenant), and where
 * it goes. `to.keyPrefix` (needs `appKeys`) is put in front of each key (a
 * prefix copy swaps `prefix` for it); without it the destination chooses
 * each key. A one-object copy may instead name its exact key (`to.key`,
 * needs `appKeys`, not with `keyPrefix`) and its content type
 * (`to.contentType`).
 */
export type CopyInput = {
  from: ObjectRef | { store: string; prefix: string; tenant?: string };
  to: {
    store: string;
    keyPrefix?: string;
    /** The copy's exact key, for one object. */
    key?: string;
    /** The copy's content type, for one object; default the source's. */
    contentType?: string;
  };
  /** The copies' owner; default each source's. */
  owner?: string;
};

/**
 * What `move` takes: as `CopyInput`, without `owner` (a move keeps it). A
 * one-object move may name the object's exact new key (`to.key`, a rename
 * within one store) and its new content type (`to.contentType`); left out,
 * the object keeps its type.
 */
export type MoveInput = {
  from: CopyInput["from"];
  to: CopyInput["to"];
};

/**
 * A URL the app passes for a transfer. It must be https and not resolve
 * literally to a loopback, private, link-local or unique-local address
 * (redirects, at most 5, are checked the same way). `allowPrivateNetwork`
 * lifts the https and address rules for this call only.
 */
export type UrlTarget = { url: string; allowPrivateNetwork?: boolean };

/**
 * An owner query's answer for one key that also names the key's tenant:
 * `tenant` replaces the job's for that key; `null` makes it tenantless.
 */
export type AdoptOwner = { owner: string; tenant?: string | null };

/**
 * What `adopt` takes: the objects already under `prefix` in `store` (under
 * its `keyPrefix`), whom they belong to, and their tenant.
 */
export type AdoptInput = {
  store: string;
  prefix: string;
  /**
   * A fixed owner, or the app's internal query mapping a batch of keys (at
   * most 250) to their owners (or an `AdoptOwner`, to give the key its own
   * tenant), `null` to skip a key. Decided by the app's own rules, never
   * from client arguments.
   */
  owner:
    | string
    | FunctionReference<
        "query",
        "internal",
        { store: string; keys: string[] },
        (string | AdoptOwner | null)[]
      >;
  /** The adopted objects' tenant (unless the owner query gives a key its own), and whose rows the job reports missing. */
  tenant?: string;
};

/** What `deletePrefix` takes: every registered object under `prefix` whose tenant is `tenant`. */
export type DeletePrefixInput = {
  store: string;
  prefix: string;
  /** None: only tenantless objects, as key lookups. */
  tenant?: string;
};

export type CreateFromUrlInput = {
  store: string;
  /** From the app's own authorisation, never from client arguments. */
  owner: string;
  tenant?: string;
  key?: string;
  /** A GET that answers with `content-length`. */
  url: string;
  allowPrivateNetwork?: boolean;
  contentType: string;
};

export type ListArgs = {
  owner: string;
  tenant?: string;
  store?: string;
  paginationOpts: PaginationOptions;
};

/** What `listPrefix` takes: the registered objects under a key prefix, of one tenant. */
export type ListPrefixInput = {
  store: string;
  /** An absolute key prefix: `""` for the whole store, else under the store's `keyPrefix`. */
  prefix: string;
  /** None: only tenantless objects, as key lookups. */
  tenant?: string;
  paginationOpts: PaginationOptions;
};

/** What `uploadTarget` takes: an open upload, by id, with its owner and tenant. */
export type UploadTargetInput = {
  id: ObjectId;
  /** From the app's own authorisation: another owner's upload is `NOT_FOUND`. */
  owner: string;
  /** Matched exactly; none: only an upload without a tenant. */
  tenant?: string;
};

type QueryCtx = Pick<GenericQueryCtx<GenericDataModel>, "runQuery">;
type MutationCtx = Pick<
  GenericMutationCtx<GenericDataModel>,
  "runQuery" | "runMutation"
>;
type ActionCtx = Pick<
  GenericActionCtx<GenericDataModel>,
  "runQuery" | "runMutation" | "runAction"
>;
// Convex types `runQuery` and `runMutation` differently in an action context,
// so each method accepts either kind; the calls themselves are identical.
type RunQueryCtx = QueryCtx | MutationCtx | ActionCtx;
type RunMutationCtx = MutationCtx | ActionCtx;

const asQuery = (ctx: RunQueryCtx) => ctx as QueryCtx;
const asMutation = (ctx: RunMutationCtx) => ctx as MutationCtx;
const isAction = (ctx: RunMutationCtx): ctx is ActionCtx => "runAction" in ctx;

const DEFAULTS = {
  keyPrefix: "",
  linkTtl: "1h",
  uploadTtl: "15m",
  pendingTtl: "24h",
  tombstoneRetention: "30d",
  multipartThreshold: "100 MiB",
  partSize: "16 MiB",
  streamCopyMax: "1 GiB",
  immutable: false,
} as const;

function parseLimits(l: LimitsInput): Limits {
  return {
    ...(l.bytes === undefined ? {} : { bytes: parseSize(l.bytes) }),
    ...(l.count === undefined ? {} : { count: l.count }),
  };
}

/**
 * `DownloadOptions` as the component takes them: `ttl` in seconds. A number
 * passes through unchanged, for the component to check.
 */
function downloadArgs(o: DownloadOptions) {
  const { ttl, ...rest } = o;
  return defined({
    ...rest,
    ttl: typeof ttl === "string" ? parseDuration(ttl) : ttl,
  });
}

/** Drops `undefined` fields: stored documents and hashes leave them out. */
function defined<T extends object>(o: T): T {
  return Object.fromEntries(
    Object.entries(o).filter(([, x]) => x !== undefined),
  ) as T;
}

/** A store's declaration in bytes and seconds, checked against its preset; throws a config error. */
function parseStore(name: string, input: StoreInput): StoreConfig {
  const fail = (what: string): never => {
    throw new Error(`store ${name}: ${what}`);
  };
  const wrap = <T>(f: () => T): T => {
    try {
      return f();
    } catch (e) {
      return fail((e as Error).message);
    }
  };
  const { quota, ...rest } = input;
  const store: StoreConfig = defined({
    ...rest,
    keyPrefix: input.keyPrefix ?? DEFAULTS.keyPrefix,
    immutable: input.immutable ?? DEFAULTS.immutable,
    maxSize:
      input.maxSize === undefined
        ? undefined
        : wrap(() => parseSize(input.maxSize as Size)),
    linkTtl: wrap(() => parseDuration(input.linkTtl ?? DEFAULTS.linkTtl)),
    uploadTtl: wrap(() => parseDuration(input.uploadTtl ?? DEFAULTS.uploadTtl)),
    pendingTtl: wrap(() =>
      parseDuration(input.pendingTtl ?? DEFAULTS.pendingTtl),
    ),
    expireAfter:
      input.expireAfter === undefined
        ? undefined
        : wrap(() => parseDuration(input.expireAfter as Duration)),
    tombstoneRetention: wrap(() =>
      parseDuration(input.tombstoneRetention ?? DEFAULTS.tombstoneRetention),
    ),
    multipartThreshold: wrap(() =>
      parseSize(input.multipartThreshold ?? DEFAULTS.multipartThreshold),
    ),
    partSize: wrap(() => parseSize(input.partSize ?? DEFAULTS.partSize)),
    streamCopyMax: wrap(() =>
      parseSize(input.streamCopyMax ?? DEFAULTS.streamCopyMax),
    ),
    quota:
      quota === undefined
        ? undefined
        : defined({
            perOwner:
              quota.perOwner &&
              wrap(() => parseLimits(quota.perOwner as LimitsInput)),
            perTenant:
              quota.perTenant &&
              wrap(() => parseLimits(quota.perTenant as LimitsInput)),
          }),
  });

  const caps = wrap(() => capabilitiesOf(store));
  const convex = store.provider === "convex" || store.provider === "app";
  if (convex && store.keyPrefix !== "") {
    fail(
      store.provider === "app"
        ? "keyPrefix must be empty for provider app (Convex chooses its own keys)"
        : "keyPrefix must be empty for provider convex (Convex chooses its own keys)",
    );
  }
  if (store.keyPrefix !== "") {
    if (!store.keyPrefix.endsWith("/")) {
      fail(`keyPrefix must be empty or end with "/", got "${store.keyPrefix}"`);
    }
    try {
      assertSafeKey(`${store.keyPrefix}x`);
    } catch (e) {
      fail(
        `keyPrefix "${store.keyPrefix}" is not a safe key prefix (${(e as Error).message})`,
      );
    }
  }
  if (store.uploadTtl > caps.maxLinkTtl) {
    fail(
      `uploadTtl of ${store.uploadTtl} s is over ${store.provider}'s maxLinkTtl of ${caps.maxLinkTtl} s`,
    );
  }
  if (store.cacheControl !== undefined && !caps.storedHeaders) {
    fail(
      `cacheControl needs a provider that keeps stored headers (storedHeaders); ${store.provider} drops them`,
    );
  }
  if (!convex) {
    // The preset's rules (region, endpoint, accountId) must be met by the
    // declaration; only the bucket may come from the credentials (a bucket
    // per tenant).
    resolveTarget(
      store,
      {
        accessKeyId: "-",
        secretAccessKey: "-",
        ...(store.bucket === undefined ? { bucket: "-" } : {}),
      },
      name,
    );
  }
  return store;
}

/** JSON with object keys sorted at every level, so equal configs hash equally. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_k, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x as Record<string, unknown>)
            .filter(([, y]) => y !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : x,
  );
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * The app's object storage: every object is registered, and links are signed
 * only for registered objects. Build one from the component and the app's
 * store declarations; every store is checked here, so a bad declaration fails
 * at startup, not at the first upload.
 *
 * The component can't authorise callers: the app must. Derive `owner` and
 * `tenant` from `ctx.auth` in the calling function, never from its arguments.
 */
export class Objects {
  private readonly stores: Record<string, StoreConfig>;

  constructor(
    public component: ComponentApi,
    public options: ObjectsOptions,
  ) {
    this.stores = Object.fromEntries(
      Object.entries(options.stores).map(([name, s]) => [
        name,
        parseStore(name, s),
      ]),
    );
    for (const [name, store] of Object.entries(this.stores)) {
      if (store.provider === "app" && options.appStorage === undefined) {
        throw new Error(
          `store ${name}: provider app needs the appStorage option (the functions appStorageFunctions() mounts)`,
        );
      }
    }
  }

  /** The per-call config the component records; it never carries credentials. */
  private async config(): Promise<RuntimeConfig> {
    // Handles are created on each call: they need a live function context.
    const h = (ref: FunctionReference<"query" | "mutation", "internal">) =>
      createFunctionHandle(ref as never) as Promise<string>;
    const o = this.options;
    const config: Omit<RuntimeConfig, "hash"> = {
      stores: await this.storesWithHandles(h),
      credentialsHandle: await h(o.credentials),
      ...(o.onUploaded ? { onUploadedHandle: await h(o.onUploaded) } : {}),
      ...(o.onDeleted ? { onDeletedHandle: await h(o.onDeleted) } : {}),
    };
    return { ...config, hash: await sha256Hex(canonical(config)) };
  }

  /** The stores, each `app` store with the handles of the app's storage functions (created per call, as `credentialsHandle` is). */
  private async storesWithHandles(
    h: (
      ref: FunctionReference<"query" | "mutation", "internal">,
    ) => Promise<string>,
  ): Promise<Record<string, StoreConfig>> {
    const api = this.options.appStorage;
    if (
      api === undefined ||
      !Object.values(this.stores).some((s) => s.provider === "app")
    ) {
      return this.stores;
    }
    const handles: AppStorageHandles = {
      uploadUrl: await h(api.uploadUrl),
      fileUrls: await h(api.fileUrls),
      fileMeta: await h(api.fileMeta),
      filePage: await h(api.filePage),
      deleteFiles: await h(api.deleteFiles),
    };
    return Object.fromEntries(
      Object.entries(this.stores).map(([name, store]) => [
        name,
        store.provider === "app" ? { ...store, appStorage: handles } : store,
      ]),
    );
  }

  /**
   * Registers a `pending` upload and returns where its bytes go: a signed PUT
   * with the headers to send (S3), or an upload URL (Convex storage). Checks
   * the store's limits, accepted types, quota and capabilities first, and an
   * app-chosen key must be under the store's prefix and not already
   * registered (`KEY_TAKEN`). A key still owed a provider delete stays
   * taken until that cleanup has run: a failed upload's (cleaned up at its
   * `pendingTtl`), or a deleted key an upload link may still write (until
   * the link's `uploadTtl` is over). Past the store's multipart threshold,
   * from an action, it starts a multipart upload and returns a URL per part;
   * from a mutation such an upload throws `CAPABILITY`. With `plainPut` such
   * an upload is refused (`CAPABILITY plainPut`) from either.
   */
  async createUpload(
    ctx: RunMutationCtx,
    input: CreateUploadInput,
  ): Promise<{ id: ObjectId; target: UploadTarget }> {
    const config = await this.config();
    const { contentType, plainPut, ...rest } = input;
    const { id, target } =
      isAction(ctx) &&
      contentType !== undefined &&
      !plainPut &&
      this.isMultipart(input)
        ? await ctx.runAction(this.component.uploads.startMultipart, {
            config,
            ...rest,
            contentType,
          })
        : await asMutation(ctx).runMutation(this.component.uploads.create, {
            config,
            ...input,
          });
    return { id: id as ObjectId, target };
  }

  /** Whether an upload goes multipart: an S3 store past its threshold, or past its single-PUT limit. */
  private isMultipart(input: CreateUploadInput): boolean {
    const store = this.stores[input.store];
    if (!store || store.provider === "convex" || store.provider === "app") {
      return false;
    }
    const caps = capabilitiesOf(store);
    return (
      caps.multipart !== false &&
      (input.size >= store.multipartThreshold || input.size > caps.maxSinglePut)
    );
  }

  /**
   * Reports uploads as sent: the component verifies each on the provider (it
   * exists, fits `maxSize`, has the declared type), then marks it `ready`
   * and runs `onUploaded`, or deletes the bytes and marks it `failed` with
   * the reason. On an `app` store the file a caller named is kept: its
   * `failure` ends `; the file <storageId> was left in the app's storage`.
   * Every id must await a caller's upload or replacement (`NOT_FOUND`
   * otherwise, as for one a server-side `put`, a copy or move, or a
   * `createFromUrl` is writing). An object a `restoreFromUrl` is rewriting
   * is left alone: the call does nothing for it and takes no file. One
   * mutation takes at most 500 ids; from an action a longer list is split.
   */
  async completeUpload(
    ctx: RunMutationCtx,
    input: CompleteUploadInput,
  ): Promise<void> {
    const config = await this.config();
    if (!("ids" in input)) {
      const { id, ...rest } = input;
      await asMutation(ctx).runMutation(this.component.uploads.complete, {
        config,
        ids: [id],
        ...rest,
      });
      return;
    }
    const { ids, ...rest } = input;
    const chunks: ObjectId[][] = [];
    if (isAction(ctx) && ids.length > MAX_BATCH) {
      for (let i = 0; i < ids.length; i += MAX_BATCH) {
        chunks.push(ids.slice(i, i + MAX_BATCH));
      }
    } else {
      chunks.push(ids);
    }
    for (const chunk of chunks) {
      await asMutation(ctx).runMutation(this.component.uploads.complete, {
        config,
        ...rest,
        ids: chunk,
      });
    }
  }

  /**
   * Registers many uploads to app-chosen keys and signs a PUT for each, in
   * order. One mutation takes at most 500; from an action a longer list is
   * split into mutations of 500 (each its own transaction). Every refusal
   * the store's declaration alone decides (the store's own, an expiry, a
   * key named twice, an item's missing type or size, a size, type or key
   * the store refuses; with `overwrite`, only a missing type) is checked
   * over the whole list first, so it registers nothing; a coded refusal
   * has the code and message one transaction would give (a plain `Error`
   * is thrown here, not wrapped as one from a chunk's mutation). A
   * refusal that depends on what is
   * registered (a key taken, the quota used up, an overwritten item's size
   * or state) comes from the chunk that holds the item, after the earlier
   * chunks have committed.
   */
  async uploadLinks(
    ctx: RunMutationCtx,
    input: UploadLinksInput,
  ): Promise<{ ids: ObjectId[]; targets: UploadTarget[] }> {
    const config = await this.config();
    const { items, ...rest } = input;
    const chunks: (typeof items)[] = [];
    if (isAction(ctx) && items.length > MAX_BATCH) {
      // Each chunk commits on its own, so every refusal the config alone
      // decides is checked over the whole list before any chunk is sent,
      // by the check `createBatch` runs first: any length fails on these
      // in one transaction's order. Refusals that depend on stored state
      // still come from the chunk that holds the item.
      const store = storeNamed(config, input.store);
      checkLinkItems(
        {
          name: input.store,
          config: store,
          caps: capabilitiesOf(store),
          // No upload URL: a store with app keys signs PUTs (a Convex
          // store has no app keys, which `checkLinkItems` refuses first).
          adapter: {},
        },
        items,
        input,
      );
      for (let i = 0; i < items.length; i += MAX_BATCH) {
        chunks.push(items.slice(i, i + MAX_BATCH));
      }
    } else {
      chunks.push(items);
    }
    const ids: ObjectId[] = [];
    const targets: UploadTarget[] = [];
    for (const chunk of chunks) {
      const r = await asMutation(ctx).runMutation(
        this.component.uploads.createBatch,
        { config, ...rest, items: chunk },
      );
      ids.push(...(r.ids as ObjectId[]));
      targets.push(...r.targets);
    }
    return { ids, targets };
  }

  /**
   * A fresh target for an open upload: one still `pending`, not yet
   * reported, and not multipart. Same key, declared type and size, and the
   * same kind of link as the first (plain, hardened, or a Convex upload
   * URL); the upload's sweep waits for the new link.
   */
  async uploadTarget(
    ctx: RunMutationCtx,
    input: UploadTargetInput,
  ): Promise<UploadTarget> {
    return await asMutation(ctx).runMutation(
      this.component.uploads.uploadTarget,
      {
        config: await this.config(),
        ...input,
      },
    );
  }

  /**
   * Starts replacing a `ready` object, keeping its id, and returns where the
   * new version goes (a single PUT, or a Convex upload URL); report it sent
   * with `completeUpload({ id })` (Convex: with its `storageId`). Once the
   * new version is verified, `onUploaded` runs with `replaced: true`.
   *
   * What links serve until then depends on the key. With a key the
   * component chose, the new version goes to a fresh key: the object stays
   * `ready` and keeps serving its verified old version, and the old key is
   * deleted once the new one is verified, so a failed replace leaves the old
   * version intact. With an app-chosen key the provider overwrites in place:
   * the object is `replacing` meanwhile and gets no link until the new
   * version is verified, but a link signed before the replace names the same
   * key, so once the new bytes land it serves them, unverified; if
   * verification fails it is `failed` and its previous version is gone.
   *
   * An `immutable` store refuses (`IMMUTABLE`); so does an object whose
   * replacement is being verified (`NOT_READY`). A replace not yet reported
   * is superseded by the next. The quota holds the larger of the old and new
   * sizes until then, plus each superseded replacement's size until its
   * upload link expires; a fifth superseding replace while four such links
   * are live throws `QUOTA`. Past the store's multipart threshold, from an
   * action, it starts a multipart upload and returns a URL per part
   * (complete it with its parts); from a mutation that throws `CAPABILITY`.
   */
  async replace(
    ctx: RunMutationCtx,
    ref: ObjectRef,
    input: ReplaceInput,
  ): Promise<{ id: ObjectId; target: UploadTarget }> {
    const args = { config: await this.config(), ref, ...input };
    const { id, target } = isAction(ctx)
      ? await ctx.runAction(this.component.replace.replaceFromAction, args)
      : await asMutation(ctx).runMutation(this.component.replace.replace, args);
    return { id: id as ObjectId, target };
  }

  /**
   * Replaces a `ready` object's app metadata, sets or clears its expiry
   * (`expiresAt`, `null` to clear), and changes its content type by a
   * server-side copy onto itself (the row takes the new type once the copy
   * succeeds). A type change needs `serverSideCopy`, must be accepted by
   * the store, and is refused on an `immutable` store (`IMMUTABLE`).
   */
  async updateMetadata(
    ctx: RunMutationCtx,
    ref: ObjectRef,
    input: UpdateMetadataInput,
  ): Promise<void> {
    await asMutation(ctx).runMutation(this.component.objects.updateMetadata, {
      config: await this.config(),
      ref,
      ...input,
    });
  }

  /**
   * Deletes an object by id or `{ store, key, tenant? }`. It is `deleting`
   * until the provider delete succeeds (retried until it does), then a
   * tombstone (`deleted`) kept for the store's `tombstoneRetention`, with
   * its quota released and `onDeleted` run. An unregistered ref, or an
   * object already deleted, is left alone.
   */
  async delete(ctx: RunMutationCtx, ref: ObjectRef): Promise<void> {
    await this.deleteMany(ctx, [ref]);
  }

  /**
   * Registers a file already in the app's own storage, under its storage id,
   * and returns the new object's id. It is `ready` at once, `origin:
   * "adopted"`, with the file's own size, hash, type and creation time; no
   * `onUploaded` runs. For `app` stores only (`CAPABILITY`, capability
   * `register`, otherwise). A file no app store may hold again is
   * `KEY_TAKEN`, a missing one `NOT_FOUND`; a refusal never deletes it. Take
   * the id from a file your own code stored, never from a client's argument:
   * registering claims it for `owner`.
   */
  async register(ctx: RunMutationCtx, input: RegisterInput): Promise<ObjectId> {
    const id = await asMutation(ctx).runMutation(
      this.component.objects.register,
      { config: await this.config(), ...input },
    );
    return id as ObjectId;
  }

  /**
   * Lets the register go of an object and leaves its file where it is: a
   * tombstone with `forgotten: true`, its quota released, nothing deleted at
   * the provider and no `onDeleted`. An unregistered ref is `NOT_FOUND`; a
   * `pending`, `replacing` or `deleting` object, one with an open replacement
   * or a content type change, and a failed one with cleanup still owed are
   * `NOT_READY`.
   */
  async forget(ctx: RunMutationCtx, ref: ObjectRef): Promise<void> {
    await asMutation(ctx).runMutation(this.component.deletes.forget, {
      config: await this.config(),
      ref,
    });
  }

  /**
   * As `delete` for many refs. One mutation takes at most 500; from an
   * action a longer list is split into mutations of 500.
   */
  async deleteMany(ctx: RunMutationCtx, refs: ObjectRef[]): Promise<void> {
    const config = await this.config();
    const chunks: ObjectRef[][] = [];
    if (isAction(ctx) && refs.length > MAX_BATCH) {
      for (let i = 0; i < refs.length; i += MAX_BATCH) {
        chunks.push(refs.slice(i, i + MAX_BATCH));
      }
    } else {
      chunks.push(refs);
    }
    for (const chunk of chunks) {
      await asMutation(ctx).runMutation(this.component.deletes.remove, {
        config,
        refs: chunk,
      });
    }
  }

  /**
   * An object by id or `{ store, key, tenant? }` (a key-form ref sees only
   * its tenant's rows); `null` when unregistered. Never a link.
   */
  async get(ctx: RunQueryCtx, ref: ObjectRef): Promise<ObjectInfo | null> {
    return (await asQuery(ctx).runQuery(this.component.queries.get, {
      ref,
    })) as ObjectInfo | null;
  }

  /**
   * The object registered at `key` in `store` for `tenant` (none: only
   * tenantless rows), or `null`. Never a link.
   */
  async getByKey(
    ctx: RunQueryCtx,
    store: string,
    key: string,
    tenant?: string,
  ): Promise<ObjectInfo | null> {
    return await this.get(
      ctx,
      tenant === undefined ? { store, key } : { store, key, tenant },
    );
  }

  /**
   * A signed GET for a `ready` object, by id or `{ store, key, tenant? }`.
   * A `replacing` object (its app-chosen key being overwritten in place) gets
   * none until its new version is verified. An object replaced at a
   * component-chosen key stays `ready` and serves its verified old version
   * until the new one is verified. `null` for an unregistered ref, a row that
   * isn't ready, or a row in a store this instance doesn't declare. Decide
   * first whether the caller may read it. Works in queries (links stay
   * reactive), mutations and actions.
   *
   * In a query the link is signed for a five-minute bucket, so every call in
   * one bucket returns the identical URL and it is valid for at least `ttl`
   * from any moment in that bucket. A subscription is not re-run as time
   * passes: pass `useTimeBucket()` (from `./react`) as `at` through the
   * query's arguments, or the link is valid for `ttl` from when the query
   * last ran (`at` is clamped to within five minutes of the server's clock).
   * A ready Convex-storage object whose file is gone gets `null`. `filename` and `disposition` need `responseOverrides`;
   * elsewhere they throw `CAPABILITY`, unless they match the object's own
   * `Content-Disposition` set at upload, which is then served as is.
   */
  async downloadUrl(
    ctx: RunQueryCtx,
    ref: ObjectRef,
    opts: DownloadOptions = {},
  ): Promise<string | null> {
    return await asQuery(ctx).runQuery(this.component.downloads.url, {
      config: await this.config(),
      ref,
      ...downloadArgs(opts),
    });
  }

  /**
   * As `downloadUrl` for many refs (Plutarc's 365 days), in order, with
   * `null` in place for each that gets no link. One query takes at most 500;
   * from an action a longer list is split into queries of 500, all signed
   * for the same bucket.
   */
  async downloadUrls(
    ctx: RunQueryCtx,
    refs: ObjectRef[],
    opts: DownloadOptions = {},
  ): Promise<(string | null)[]> {
    const config = await this.config();
    const args = downloadArgs(opts);
    if (!("runAction" in ctx) || refs.length <= MAX_BATCH) {
      return await asQuery(ctx).runQuery(this.component.downloads.urls, {
        config,
        refs,
        ...args,
      });
    }
    // Each query reads its own clock: one `at` keeps the chunks in one bucket.
    const at = args.at ?? Date.now();
    const links: (string | null)[] = [];
    for (let i = 0; i < refs.length; i += MAX_BATCH) {
      links.push(
        ...(await asQuery(ctx).runQuery(this.component.downloads.urls, {
          config,
          refs: refs.slice(i, i + MAX_BATCH),
          ...args,
          at,
        })),
      );
    }
    return links;
  }

  /**
   * The stable, unsigned URL of a `ready` object on a store with
   * `publicBaseUrl` (a CDN in front of the bucket): the base plus the
   * encoded key. `null` as for `downloadUrl`; a store without
   * `publicBaseUrl` throws `CAPABILITY publicUrls`.
   */
  async publicUrl(ctx: RunQueryCtx, ref: ObjectRef): Promise<string | null> {
    return await asQuery(ctx).runQuery(this.component.downloads.publicUrl, {
      config: await this.config(),
      ref,
    });
  }

  /**
   * Writes a small body (at most 5 MiB: control objects, not media) and
   * registers it in one step, from an action; returns its id once it is
   * `ready`. To a key already registered for `tenant` it replaces the
   * object, keeping its id (`onUploaded` with `replaced: true`; `IMMUTABLE`
   * on an immutable store).
   */
  async put(ctx: ActionCtx, input: PutInput): Promise<ObjectId> {
    return (await ctx.runAction(this.component.server.put, {
      config: await this.config(),
      ...input,
    })) as ObjectId;
  }

  /**
   * A fresh signed GET (five minutes) for a `ready` object, from an action:
   * fetch it with `headers` (the `range` header, when `range` is given as
   * inclusive byte offsets). `null` for an unregistered ref or an object
   * that isn't ready.
   */
  async read(
    ctx: ActionCtx,
    ref: ObjectRef,
    opts: { range?: [number, number] } = {},
  ): Promise<{ url: string; headers: Record<string, string> } | null> {
    return await ctx.runAction(this.component.server.read, {
      config: await this.config(),
      ref,
      ...(opts.range === undefined ? {} : { range: opts.range }),
    });
  }

  /** A registered object as the provider sees it, from an action; `null` if unregistered, not ready, or missing there. */
  async head(ctx: ActionCtx, ref: ObjectRef): Promise<ProviderMeta | null> {
    return await ctx.runAction(this.component.server.head, {
      config: await this.config(),
      ref,
    });
  }

  /**
   * Lists the provider (not the register) under a prefix, from an action,
   * paged: what is in the bucket, registered or not. Needs `list`.
   */
  async listProvider(
    ctx: ActionCtx,
    input: ListProviderInput,
  ): Promise<{
    items: {
      key: string;
      size: number;
      etag: string;
      lastModified: number;
      contentType?: string;
    }[];
    cursor?: string;
  }> {
    return await ctx.runAction(this.component.server.list, {
      config: await this.config(),
      ...input,
    });
  }

  /**
   * The read-only bucket check, from an action: credentials accepted, bucket
   * reachable, a probe object written, read and deleted, the provider's
   * clock, and (where the provider exposes CORS through its API) whether each
   * origin may PUT and GET with the headers uploads need, `ETag` exposed.
   * Every failure says what to fix in the provider's dashboard. It never
   * changes the bucket: no CORS rule, no setting. The probe object lives
   * under `<keyPrefix>.convex-objects-check/`, is never registered and is
   * always deleted.
   */
  async check(ctx: ActionCtx, input: CheckInput): Promise<CheckReport> {
    return await ctx.runAction(this.component.check.run, {
      config: await this.config(),
      ...input,
    });
  }

  /**
   * Starts copying objects to a store as a job, and returns its id (watch it
   * with `job`). Each copy is a new object (`origin: "copy"`) with the
   * source's type and metadata, checked against the destination's limits
   * and quota, `ready` (and `onUploaded`) once its bytes are verified. The
   * same provider and access key copies server-side; across providers the
   * bytes stream through one action, or a multipart upload of one part per
   * step past the destination's `streamCopyMax`, resuming after a failure.
   */
  async copy(ctx: RunMutationCtx, input: CopyInput): Promise<string> {
    return await asMutation(ctx).runMutation(this.component.jobs.copy.copy, {
      config: await this.config(),
      ...input,
      keepSource: true,
    });
  }

  /**
   * As `copy`, but each object keeps its id: it is repointed to the
   * destination once its bytes there are verified, then its source is
   * deleted. References the app holds stay valid. A one-object move to
   * `to.key` renames the object (and retypes it with `to.contentType`).
   */
  async move(ctx: RunMutationCtx, input: MoveInput): Promise<string> {
    return await asMutation(ctx).runMutation(this.component.jobs.copy.copy, {
      config: await this.config(),
      ...input,
      keepSource: false,
    });
  }

  /**
   * Streams an object to a write URL someone else signed (a backup), with
   * `headers`, in one PUT from this action; returns the job's id once done,
   * or throws (the job then `failed`). Bounded by one action's run time.
   * The URL must be https and not a private, loopback or link-local
   * address, also after each redirect (at most 5); `allowPrivateNetwork`
   * lifts that for one call (a backup target on your own network).
   */
  async copyToUrl(
    ctx: ActionCtx,
    ref: ObjectRef,
    target: UrlTarget & { headers?: Record<string, string> },
  ): Promise<string> {
    return await ctx.runAction(this.component.jobs.urls.copyToUrl, {
      config: await this.config(),
      ref,
      ...target,
    });
  }

  /**
   * Refills an object's bytes from a URL that answers with
   * `content-length`, keeping its id, from this action; returns the job's
   * id once done, or throws. The URL is guarded as `copyToUrl`'s is.
   */
  async restoreFromUrl(
    ctx: ActionCtx,
    ref: ObjectRef,
    source: UrlTarget,
  ): Promise<string> {
    return await ctx.runAction(this.component.jobs.urls.restoreFromUrl, {
      config: await this.config(),
      ref,
      ...source,
    });
  }

  /**
   * Registers a new object and fills it from a URL that answers with
   * `content-length`, from this action; returns the job's and the object's
   * ids once it is `ready` (`onUploaded` queued), or throws (the object then
   * `failed`). The URL is guarded as `copyToUrl`'s is.
   */
  async createFromUrl(
    ctx: ActionCtx,
    input: CreateFromUrlInput,
  ): Promise<{ jobId: string; id: ObjectId }> {
    const { jobId, id } = await ctx.runAction(
      this.component.jobs.urls.createFromUrl,
      { config: await this.config(), ...input },
    );
    return { jobId, id: id as ObjectId };
  }

  /**
   * Registers the objects already in a store under a prefix, as a job;
   * returns its id (watch it with `job`). The provider is listed a page
   * (1000 keys) at a time and merged with the register: each key not yet
   * registered becomes a `ready` object (`origin: "adopted"`, its key as
   * is, the listing's size and etag, `readyAt` its last-modified time,
   * counted in the store's quota), owned by `owner` (a query is asked once
   * per 250 keys, and may give a key its own tenant). Keys the register can't take (a folder placeholder such
   * as `dir/`, an empty segment), keys the owner query maps to `null` and
   * keys a delete still holds are skipped and counted
   * (`progress.skipped`). Registered objects of `tenant` whose bytes the
   * provider no longer has become `missing` items (`jobItems`). Needs
   * `list`; a second run registers nothing new.
   */
  async adopt(ctx: RunMutationCtx, input: AdoptInput): Promise<string> {
    const { owner, ...rest } = input;
    return await asMutation(ctx).runMutation(this.component.jobs.adopt.adopt, {
      config: await this.config(),
      ...rest,
      owner:
        typeof owner === "string"
          ? owner
          : {
              handle: (await createFunctionHandle(owner as never)) as string,
            },
      mode: "adopt",
    });
  }

  /**
   * `adopt` without writing a row: reports the drift between a prefix and
   * the register, as a job. Registered objects the provider no longer has
   * become `missing` items, only those of the `tenant` passed (none: only
   * tenantless objects), so run it once per tenant to cover them all. Keys
   * adoption would register are counted (`progress.objects`), and keys it
   * would skip too (`progress.skipped`). Needs `list`.
   */
  async reconcile(
    ctx: RunMutationCtx,
    input: Omit<AdoptInput, "owner">,
  ): Promise<string> {
    return await asMutation(ctx).runMutation(this.component.jobs.adopt.adopt, {
      config: await this.config(),
      ...input,
      mode: "report",
    });
  }

  /**
   * Deletes every registered object under a prefix whose tenant is
   * `tenant`, as a job over the register (never the provider's listing);
   * returns its id. Each is deleted as `delete` deletes it (`deleting`,
   * retried until the provider delete succeeds, then a tombstone, quota
   * released, `onDeleted` queued); keys go to the provider in batches of
   * 1000, or one by one on a store without `batchDelete`. The job is
   * `done` only once every object it took is a tombstone, so its bytes are
   * gone; a provider delete that keeps failing keeps it `running` (retried
   * hourly) with the object's item `queued`. Bytes nobody registered stay:
   * `reconcile` finds them.
   */
  async deletePrefix(
    ctx: RunMutationCtx,
    input: DeletePrefixInput,
  ): Promise<string> {
    return await asMutation(ctx).runMutation(
      this.component.jobs.prefix.deletePrefix,
      { config: await this.config(), ...input },
    );
  }

  /**
   * A job's status and progress (objects and bytes done, items failed, keys
   * skipped); `null` for an unknown id. A `deletePrefix` job is `done` only
   * once every object it took is deleted at the provider.
   */
  async job(ctx: RunQueryCtx, jobId: string): Promise<JobStatus | null> {
    return (await asQuery(ctx).runQuery(this.component.jobs.jobs.status, {
      jobId,
    })) as JobStatus | null;
  }

  /** A job's items, optionally of one status, paged. */
  async jobItems(
    ctx: RunQueryCtx,
    jobId: string,
    args: { status?: JobItemStatus; paginationOpts: PaginationOptions },
  ): Promise<PaginationResult<JobItem>> {
    return (await asQuery(ctx).runQuery(this.component.jobs.jobs.items, {
      jobId,
      ...args,
    })) as PaginationResult<JobItem>;
  }

  /**
   * An owner's objects (every status); optionally in one store. In one
   * store oldest first; without `store`, by store name, then oldest first.
   */
  async list(
    ctx: RunQueryCtx,
    args: ListArgs,
  ): Promise<PaginationResult<ObjectInfo>> {
    return (await asQuery(ctx).runQuery(
      this.component.queries.list,
      args,
    )) as PaginationResult<ObjectInfo>;
  }

  /**
   * The registered objects whose key starts with `prefix`, of one tenant
   * (none: only tenantless objects), in key order, every status. Needs
   * `appKeys`. A page may hold fewer than `numItems`.
   */
  async listPrefix(
    ctx: RunQueryCtx,
    input: ListPrefixInput,
  ): Promise<PaginationResult<ObjectInfo>> {
    return (await asQuery(ctx).runQuery(this.component.queries.listPrefix, {
      config: await this.config(),
      ...input,
    })) as PaginationResult<ObjectInfo>;
  }

  /**
   * An owner's quota usage in `store`: `owner` where the store has
   * `quota.perOwner`, `tenant` (the owner's tenant's total, or with no
   * `tenant` the total all tenantless objects share) where it has
   * `quota.perTenant`, each with its `bytes`, `count` and this instance's
   * `limits`; `null` for a store with no quota. Pending uploads count at
   * their declared size until verified, as they do against the quota.
   * Objects registered before the store declared its quota aren't counted.
   * Decide first whether the caller may see that owner's or tenant's usage.
   * Reactive in a query; one index read per scope.
   */
  async usage(
    ctx: RunQueryCtx,
    args: { store: string; owner: string; tenant?: string },
  ): Promise<QuotaUsage | null> {
    return await asQuery(ctx).runQuery(this.component.queries.usage, {
      config: await this.config(),
      ...args,
    });
  }
}

/** For each store, the **names** of the env vars holding its credentials. */
export type EnvCredentialsMap = Record<
  string,
  {
    accessKeyId: string;
    secretAccessKey: string;
    endpoint?: string;
    bucket?: string;
    region?: string;
  }
>;

/**
 * A `credentials` query handler reading each store's credentials from env
 * vars, by name:
 *
 * ```ts
 * export const credentials = internalQuery({
 *   args: credentialsArgs,
 *   handler: envCredentials({
 *     files: { accessKeyId: "R2_KEY_ID", secretAccessKey: "R2_SECRET" },
 *   }),
 * });
 * ```
 *
 * A store not in the map gets `null`; a missing variable throws naming the
 * variable (the component reports only `CREDENTIALS`).
 */
export function envCredentials(map: EnvCredentialsMap) {
  return async (
    _ctx: unknown,
    args: CredentialsArgs,
  ): Promise<S3Credentials | null> => {
    const names = map[args.store];
    if (!names) return null;
    const read = (name: string): string => {
      const value = process.env[name];
      if (value === undefined || value === "") {
        throw new Error(`environment variable ${name} is not set`);
      }
      return value;
    };
    const optional = (field: "endpoint" | "bucket" | "region") => {
      const name = names[field];
      return name === undefined ? {} : { [field]: read(name) };
    };
    return {
      accessKeyId: read(names.accessKeyId),
      secretAccessKey: read(names.secretAccessKey),
      ...optional("endpoint"),
      ...optional("bucket"),
      ...optional("region"),
    };
  };
}
