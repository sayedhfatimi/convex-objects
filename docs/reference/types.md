# Types

Every type the package exports, `ObjectsError`, and the validators, from `@sayedhfatimi/convex-objects` (the React types from `@sayedhfatimi/convex-objects/react`). The methods that take and return them are on the other reference pages; each entry links to them.

## Objects

What the register holds about an object, and how a call names one.

### `ObjectId`

```ts
export type ObjectId = string & { __objectId: true };
```

An object's id, issued by the register: a `string` branded so an arbitrary string doesn't pass for one. Store it as a string; cast it back (`id as ObjectId`) when you pass one to a method.

**See also:** [`ObjectRef`](#objectref), [`ObjectInfo`](#objectinfo).

### `ObjectRef`

```ts
export type ObjectRef =
  | ObjectId
  | { store: string; key: string; tenant?: string };
```

How a method names an object: by its id, or by the store and key it is registered under. A key-form ref sees only objects whose tenant is its `tenant`; without a `tenant` it sees only objects without one. Of the objects ever registered at a key for the tenant, it names the live one, or else the newest tombstone or failure.

**See also:** [`get`](register.md#get), [`vObjectRef`](#vobjectref), [Keys across tenants](../tenants-and-quotas.md#keys-across-tenants).

### `ObjectInfo`

```ts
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
```

An object as the register holds it, never with a link. [`get`](register.md#get), [`getByKey`](register.md#getbykey) and [`list`](register.md#list) return it.

- `key` is absent on a Convex-storage object until its upload reports its storage id, which becomes its key.
- `owner` and `tenant` are as your app gave them.
- `size` and `etag` are the provider's, set once the bytes are verified; a pending upload has neither.
- `declaredSize` is the size the object was registered with, present only while it is `pending`: the size an upload declared, a `put`'s body length, a copy's source size. It is absent for an [`uploadLinks`](uploads.md#uploadlinks) item given no `size`, and for a [`createFromUrl`](jobs.md#createfromurl) object until the URL's length is known.
- `contentType` is the declared type. It is absent for an object [`adopt`](jobs.md#adopt) registered and for a copy to an exact key of a source with none; an upload made with `plainPut` and no type has none until it is verified, when the type the provider stored is recorded, only if it is a valid content type of at most 255 characters (else still absent).
- `metadata` is your own data, from the upload or [`updateMetadata`](register.md#updatemetadata).
- `createdAt`, `readyAt`, `expiresAt` and `deletedAt` are epoch milliseconds: when it was registered, when its current version was verified (for an adopted object, the listing's last-modified time), when it expires, and when it became a tombstone.
- `failure` says why a `failed` object failed, or why a content-type change didn't apply.
- `forgotten` is `true` on a tombstone [`forget`](register.md#forget) made: the register let go of the object and its file was left where it is. It is absent on every other object.

**See also:** [`ObjectStatus`](#objectstatus), [`ObjectOrigin`](#objectorigin), [`vObjectInfo`](#vobjectinfo).

### `ObjectStatus`

```ts
export type ObjectStatus =
  | "pending"
  | "ready"
  | "replacing"
  | "deleting"
  | "deleted"
  | "failed";
```

Where an object is in its life.

- `pending`: registered, its bytes not yet verified.
- `ready`: verified; links are signed for it.
- `replacing`: a new version is being written over its app-chosen key in place; it gets no link until the new version is verified ([`replace`](uploads.md#replace)).
- `deleting`: its provider delete is queued; it gets no more links.
- `deleted`: a tombstone, kept for the store's `tombstoneRetention`.
- `failed`: its upload failed verification, or a replace or restore that overwrote its key in place did; `failure` says why.

**See also:** [`ObjectInfo`](#objectinfo).

### `ObjectOrigin`

```ts
export type ObjectOrigin = "upload" | "put" | "copy" | "adopted" | "url";
```

How an object came to be: `upload` ([`createUpload`](uploads.md#createupload), [`uploadLinks`](uploads.md#uploadlinks)), `put` ([`put`](server-side.md#put)), `copy` ([`copy`](jobs.md#copy)), `adopted` ([`adopt`](jobs.md#adopt)) or `url` ([`createFromUrl`](jobs.md#createfromurl)).

**See also:** [`ObjectInfo`](#objectinfo).

## Configuration

The options of `Objects` and the declaration of a store.

### `ObjectsOptions`

```ts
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
```

The second argument of `new Objects`. Each key has its own entry: [`credentials`](hooks.md#credentials), [`stores`](objects-client.md#stores), [`onUploaded`](hooks.md#onuploaded), [`onDeleted`](hooks.md#ondeleted) and [`appStorage`](objects-client.md#appstorage).

**See also:** [`Objects`](objects-client.md#objects), [Constructor options](objects-client.md#constructor-options).

### `StoreInput`

```ts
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
```

A store as your app declares it: [`StoreConfig`](#storeconfig) with sizes and durations in human units, and defaults for the fields left out, and without `appStorage`, which the client fills in. Each field has an entry on [Stores](stores.md). `LimitsInput`, the type of each `quota` limit, is `{ bytes?: Size; count?: number }`; the package does not export it.

**See also:** [`stores`](objects-client.md#stores), [Stores](stores.md).

### `StoreConfig`

```ts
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
```

A store's settings after parsing: sizes in bytes, durations in seconds, defaults filled in. `Objects` parses each [`StoreInput`](#storeinput) into one; you declare stores as `StoreInput`, not as this. `appStorage` is on an `app` store only, and is added by `Objects` on every call: the handles of the functions [`appStorageFunctions`](hooks.md#appstoragefunctions) mounts ([`AppStorageHandles`](#appstoragehandles)).

**See also:** [Stores](stores.md).

### `AppStorageApi`

```ts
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
```

The type of the [`appStorage`](objects-client.md#appstorage) option: the five internal functions of your app that [`appStorageFunctions`](hooks.md#appstoragefunctions) builds. `internal.<module>`, for the module that exports them, fits it with no cast.

**See also:** [`appStorageFunctions`](hooks.md#appstoragefunctions), [`AppStorageHandles`](#appstoragehandles).

### `AppStorageHandles`

```ts
export type AppStorageHandles = {
  uploadUrl: string;
  fileUrls: string;
  fileMeta: string;
  filePage: string;
  deleteFiles: string;
};
```

The function handles of an [`AppStorageApi`](#appstorageapi), as `createFunctionHandle` makes them. They are on the config of an `app` store (`StoreConfig.appStorage`), so the component's background work reaches your file storage as it reaches your `credentials` query. `Objects` makes them on every call; you never declare them.

**See also:** [`StoreConfig`](#storeconfig), [`AppStorageApi`](#appstorageapi).

### `APP_CAPABILITIES`

The [`Capabilities`](#capabilities) of an `app` store: those of the component's own Convex storage (`provider: "convex"`: no app-chosen keys, no multipart, no server-side copy, links that do not expire), and `list` and `batchDelete` too, since your app can list its files and delete several at once. It is exported from the package root as a constant of type `Capabilities`; it can't be overridden, as only a `custom` store may override its capabilities.

**See also:** [`Capabilities`](#capabilities), [`stores.provider`](stores.md#storesprovider).

### `Limits`

```ts
export type Limits = { bytes?: number; count?: number };
```

A quota limit after parsing: `bytes` in bytes, and `count` objects. Either may be absent, and that side is then not limited. [`StoreConfig`](#storeconfig)'s `quota` holds one per scope, and [`ScopeUsage`](#scopeusage) reports the one that applies.

**See also:** [`stores.quota`](stores.md#storesquota), [Tenants and quotas](../tenants-and-quotas.md#quotas).

### `Size`

```ts
export type Size = number | string;
```

A size: a number of bytes, or a string of a number and a unit: `B`, `KB`, `MB`, `GB`, `TB` (powers of 1000) or `KiB`, `MiB`, `GiB`, `TiB` (powers of 1024), in any case, such as `"2 GB"` (2 000 000 000 bytes) or `"16 MiB"` (16 777 216). A number without a unit is bytes. A negative or unparseable size throws `invalid size` when `Objects` is constructed.

**See also:** [`StoreInput`](#storeinput).

### `Duration`

```ts
export type Duration = number | string;
```

A duration: a number of seconds, or a string of a number and a unit: `s`, `m`, `h` or `d`, such as `"15m"`, `"1h"` or `"30d"`. A number without a unit is seconds. It must be more than zero; an unparseable or non-positive duration throws `invalid duration`.

**See also:** [`StoreInput`](#storeinput), [`DownloadOptions`](#downloadoptions).

### `ProviderName`

```ts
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
```

The presets a store's `provider` may name. `convex` is the component's own Convex file storage, `app` is your app's own Convex file storage (see [`appStorage`](objects-client.md#appstorage)); every other name is an S3-compatible provider.

**See also:** [`stores.provider`](stores.md#storesprovider), [Capabilities](../providers/README.md).

### `Capabilities`

```ts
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
```

What a provider can do. Asking a store for something its capabilities lack throws `CAPABILITY` at the call, with the capability's name in `data.capability`. Each preset has its own set ([Capabilities](../providers/README.md)); only a `custom` store may override it, through [`stores.capabilities`](stores.md#storescapabilities).

- `multipart` is `false`, or the part limits: `minPart` and `maxPart` in bytes, `maxParts`, and `equalParts` when every part but the last must be the same size.
- `maxSinglePut` is in bytes, `maxLinkTtl` in seconds.

**See also:** [`stores.capabilities`](stores.md#storescapabilities).

## Credentials

What your `credentials` query receives and returns.

### `CredentialsArgs`

```ts
export type CredentialsArgs = {
  store: string;
  tenant: string | null;
  purpose: CredentialPurpose;
};
```

The argument object your [`credentials`](hooks.md#credentials) query receives. Declare its `args` with [`credentialsArgs`](hooks.md#credentialsargs).

**See also:** [`credentials`](hooks.md#credentials).

### `CredentialPurpose`

```ts
export type CredentialPurpose =
  | "upload"
  | "download"
  | "read"
  | "write"
  | "delete"
  | "list"
  | "copy"
  | "check";
```

What a key is for, passed to your `credentials` query as `purpose`, so it can return a narrower key per purpose where the provider supports it. Which call uses which is under [`credentials`](hooks.md#credentials).

**See also:** [`vCredentialPurpose`](#vcredentialpurpose).

### `S3Credentials`

```ts
export type S3Credentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  endpoint?: string;
  bucket?: string;
  region?: string;
};
```

What your `credentials` query returns for an S3 store. `accessKeyId` and `secretAccessKey` must not be empty; `sessionToken` is for temporary keys (STS). `endpoint`, `bucket` and `region`, when present, override the store's own, so one store can serve each tenant from its own bucket or account.

**See also:** [`credentials`](hooks.md#credentials), [A bucket per tenant](../security.md#a-bucket-per-tenant).

### `EnvCredentialsMap`

```ts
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
```

The argument of [`envCredentials`](hooks.md#envcredentials): for each store name, the **names** of the environment variables that hold its credentials, never the values.

**See also:** [`envCredentials`](hooks.md#envcredentials).

## Method inputs

The argument objects of the methods of `Objects`. Each field is documented with its method.

### `CreateUploadInput`

```ts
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
```

The argument of [`createUpload`](uploads.md#createupload). Each field is documented there, with its rules and defaults.

**See also:** [`createUpload`](uploads.md#createupload).

### `UploadLinksInput`

```ts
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
```

The argument of [`uploadLinks`](uploads.md#uploadlinks). Each field is documented there, with its rules and defaults.

**See also:** [`uploadLinks`](uploads.md#uploadlinks).

### `UploadTargetInput`

```ts
export type UploadTargetInput = {
  id: ObjectId;
  /** From the app's own authorisation: another owner's upload is `NOT_FOUND`. */
  owner: string;
  /** Matched exactly; none: only an upload without a tenant. */
  tenant?: string;
};
```

The argument of [`uploadTarget`](uploads.md#uploadtarget). Each field is documented there.

**See also:** [`uploadTarget`](uploads.md#uploadtarget).

### `CompleteUploadInput`

```ts
export type CompleteUploadInput =
  | {
      id: ObjectId;
      /** A multipart upload's parts, as the provider answered each part's PUT. */
      parts?: { partNumber: number; etag: string }[];
      /** A Convex upload's storage id, from the upload URL's reply. */
      storageId?: string;
    }
  | { ids: ObjectId[] };
```

The argument of [`completeUpload`](uploads.md#completeupload): one upload by `id`, with its multipart `parts` or its Convex `storageId`, or many uploads by `ids`. Each field is documented there.

**See also:** [`completeUpload`](uploads.md#completeupload).

### `ReplaceInput`

```ts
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
```

The argument of [`replace`](uploads.md#replace). Each field is documented there, with its rules and defaults.

**See also:** [`replace`](uploads.md#replace).

### `UpdateMetadataInput`

```ts
export type UpdateMetadataInput = {
  /** The object's app metadata, replaced whole. */
  metadata?: Record<string, unknown>;
  /** A new content type, written on the provider by a server-side copy. */
  contentType?: string;
  /** When the object is deleted (ms since the epoch); `null` clears its expiry. */
  expiresAt?: number | null;
};
```

The argument of [`updateMetadata`](register.md#updatemetadata). Each field is documented there, with its rules and defaults.

**See also:** [`updateMetadata`](register.md#updatemetadata).

### `DownloadOptions`

```ts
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
```

The options of [`downloadUrl`](downloads.md#downloadurl) and [`downloadUrls`](downloads.md#downloadurls). Each field is documented there.

**See also:** [`downloadUrl`](downloads.md#downloadurl), [`useTimeBucket`](react.md#usetimebucket).

### `PutInput`

```ts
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
```

The argument of [`put`](server-side.md#put). Each field is documented there, with its rules and defaults.

**See also:** [`put`](server-side.md#put).

### `RegisterInput`

```ts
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
```

The argument of [`register`](register.md#register). Each field is documented there.

**See also:** [`register`](register.md#register).

### `ListArgs`

```ts
export type ListArgs = {
  owner: string;
  tenant?: string;
  store?: string;
  paginationOpts: PaginationOptions;
};
```

The argument of [`list`](register.md#list). Each field is documented there, with its rules and defaults.

**See also:** [`list`](register.md#list).

### `ListPrefixInput`

```ts
export type ListPrefixInput = {
  store: string;
  /** An absolute key prefix: `""` for the whole store, else under the store's `keyPrefix`. */
  prefix: string;
  /** None: only tenantless objects, as key lookups. */
  tenant?: string;
  paginationOpts: PaginationOptions;
};
```

The argument of [`listPrefix`](register.md#listprefix). Each field is documented there, with its rules and defaults.

**See also:** [`listPrefix`](register.md#listprefix).

### `ListProviderInput`

```ts
export type ListProviderInput = {
  store: string;
  /** Under the store's `keyPrefix`. */
  prefix: string;
  cursor?: string;
  /** At most 1000 (the default). */
  limit?: number;
};
```

The argument of [`listProvider`](server-side.md#listprovider). Each field is documented there, with its rules and defaults.

**See also:** [`listProvider`](server-side.md#listprovider).

### `CheckInput`

```ts
export type CheckInput = {
  store: string;
  /** The app origins browsers upload from (`https://app.example.com`); their CORS is checked where the provider lets the API read it. */
  origins: string[];
  tenant?: string;
};
```

The argument of [`check`](check.md#check). Each field is documented there, with its rules and defaults.

**See also:** [`check`](check.md#check).

### `CopyInput`

```ts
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
```

The argument of [`copy`](jobs.md#copy). Each field is documented with `copy`.

**See also:** [`copy`](jobs.md#copy), [`MoveInput`](#moveinput).

### `MoveInput`

```ts
export type MoveInput = {
  from: CopyInput["from"];
  to: CopyInput["to"];
};
```

The argument of [`move`](jobs.md#move): as [`CopyInput`](#copyinput) without `owner`, since a move keeps the object's owner. A one-object move may name the object's exact new key (`to.key`) and its new content type (`to.contentType`); left out, it keeps its type. Each field is documented with `move`.

**See also:** [`move`](jobs.md#move), [`CopyInput`](#copyinput).

### `UrlTarget`

```ts
export type UrlTarget = { url: string; allowPrivateNetwork?: boolean };
```

A URL your app passes to [`copyToUrl`](jobs.md#copytourl) or [`restoreFromUrl`](jobs.md#restorefromurl). The URL guard checks it before every request: `https` only, no `localhost`, no loopback, private, link-local or unique-local address written literally, and at most 5 redirects, each checked the same way (a `PUT` follows none). `allowPrivateNetwork: true` lifts the `https` and address rules for that call only; the scheme must still be `http` or `https`. A refused URL throws `URL_REFUSED`.

**See also:** [The URL guard](../copy-and-move.md#the-url-guard).

### `CreateFromUrlInput`

```ts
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
```

The argument of [`createFromUrl`](jobs.md#createfromurl). Each field is documented there, with its rules and defaults.

**See also:** [`createFromUrl`](jobs.md#createfromurl).

### `AdoptOwner`

```ts
export type AdoptOwner = { owner: string; tenant?: string | null };
```

What an [`adopt`](jobs.md#adopt) owner query may answer for a key instead of a plain owner: the key's `owner`, and its `tenant`, which replaces the job's `tenant` for that key. `tenant: null` makes the key's object tenantless; left out, the key takes the job's `tenant`.

**See also:** [`AdoptInput`](#adoptinput), [`adopt`](jobs.md#adopt).

### `AdoptInput`

```ts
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
```

The argument of [`adopt`](jobs.md#adopt), and without `owner` of [`reconcile`](jobs.md#reconcile). Each field is documented with `adopt`.

**See also:** [`adopt`](jobs.md#adopt), [`reconcile`](jobs.md#reconcile).

### `DeletePrefixInput`

```ts
export type DeletePrefixInput = {
  store: string;
  prefix: string;
  /** None: only tenantless objects, as key lookups. */
  tenant?: string;
};
```

The argument of [`deletePrefix`](server-side.md#deleteprefix). Each field is documented there, with its rules and defaults.

**See also:** [`deletePrefix`](server-side.md#deleteprefix).

## Results

What the methods of `Objects` return.

### `UploadTarget`

```ts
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
```

Where an upload's bytes go, as [`createUpload`](uploads.md#createupload), [`uploadLinks`](uploads.md#uploadlinks) and [`replace`](uploads.md#replace) return it. [`uploadTo`](react.md#uploadto) sends any kind.

- `kind: "put"`: one `PUT` of the whole body to `url`, with every header in `headers`: the headers signed into the link, such as the content type. `expiresAt` is when the link expires, in epoch milliseconds.
- `kind: "multipart"`: one `PUT` per part, each part the `partSize` slice of the body for its `partNumber` (counting from 1), to that part's `url`. Keep each reply's `ETag` for `completeUpload`. Every part link expires at `expiresAt`.
- `kind: "convex"`: one `POST` of the body to `url`, which answers with the file's `storageId` for `completeUpload`. It carries no expiry.

**See also:** [`vUploadTarget`](#vuploadtarget), [`UploadResult`](#uploadresult).

### `FileMeta`

```ts
export type FileMeta = {
  size: number;
  sha256: string;
  contentType?: string;
  /** `_creationTime`, milliseconds. */
  creationTime: number;
};
```

A file in your app's own Convex storage, as its `_storage` row says: its size in bytes, its `sha256` (which is the `etag` of an `app` object), its stored type when it has one, and when it was created (epoch milliseconds). The `fileMeta` and `filePage` functions of [`appStorageFunctions`](hooks.md#appstoragefunctions) return it.

**See also:** [`vFileMeta`](#vfilemeta), [`AppStorageApi`](#appstorageapi).

### `ProviderMeta`

```ts
export type ProviderMeta = {
  size: number;
  etag: string;
  contentType?: string;
  lastModified: number;
};
```

What the provider says of an object, as [`head`](server-side.md#head) returns it: its `size` in bytes, its `etag`, its `contentType` when the provider has one, and `lastModified` in epoch milliseconds. On an S3 store `size` and `etag` are the stored bytes': every request to the store asks for `accept-encoding: identity`, so a proxy in front of it doesn't compress the reply, and a reply that can't be measured (no `content-length`, or a weak ETag) is refused rather than taken as size 0.

**See also:** [`head`](server-side.md#head).

### `QuotaUsage`

```ts
export type QuotaUsage = { owner?: ScopeUsage; tenant?: ScopeUsage };
```

What [`usage`](register.md#usage) reports, one entry per scope the store's [`quota`](stores.md#storesquota) declares: `owner` where it has `perOwner`, `tenant` where it has `perTenant`. `usage` returns `null` instead for a store with no quota.

**See also:** [`ScopeUsage`](#scopeusage), [`usage`](register.md#usage).

### `ScopeUsage`

```ts
export type ScopeUsage = { bytes: number; count: number; limits: Limits };
```

One quota scope's totals: `bytes` and `count` of the objects it counts, pending uploads included (at their declared size until verified), and the store's [`Limits`](#limits) for that scope.

**See also:** [`QuotaUsage`](#quotausage), [`usage`](register.md#usage).

### `CheckReport`

```ts
export type CheckReport = {
  store: string;
  ok: boolean;
  checks: CheckResult[];
};
```

What [`check`](check.md#check) returns: the store's name, `ok` when every step passed, and one [`CheckResult`](#checkresult) per step.

**See also:** [`check`](check.md#check).

### `CheckResult`

```ts
export type CheckResult = {
  name: CheckName;
  ok: boolean;
  detail: string;
  fix?: string;
};
```

One step of the bucket check: its `name`, whether it passed, a `detail`, and, when it failed, a `fix` that says what to change in the provider's dashboard.

**See also:** [`check`](check.md#check).

### `CheckName`

```ts
export type CheckName =
  | "credentials"
  | "bucket"
  | "write"
  | "read"
  | "delete"
  | "clock"
  | "cors";
```

The steps of the bucket check, in the order they are reported.

**See also:** [`check`](check.md#check), [Bucket check](../bucket-check.md#what-it-checks).

### `JobStatus`

```ts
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
```

A job as [`job`](jobs.md#job) returns it, never with its parameters. `progress` counts objects done, bytes moved and items failed; for `adopt` and `reconcile`, keys `skipped` too. `createdAt` and `finishedAt` are epoch milliseconds.

**See also:** [`job`](jobs.md#job), [`JobKind`](#jobkind).

### `JobKind`

```ts
export type JobKind =
  | "copy"
  | "move"
  | "copyToUrl"
  | "restore"
  | "createFromUrl"
  | "adopt"
  | "reconcile"
  | "deletePrefix";
```

Which method started a job: `copy`, `move`, `copyToUrl`, `restore` ([`restoreFromUrl`](jobs.md#restorefromurl)), `createFromUrl`, `adopt`, `reconcile` or `deletePrefix`.

**See also:** [`JobStatus`](#jobstatus).

### `JobItem`

```ts
export type JobItem = {
  id: string;
  objectId?: ObjectId;
  key: string;
  status: JobItemStatus;
  bytesDone: number;
  error?: string;
};
```

One object of a job, as [`jobItems`](jobs.md#jobitems) returns it: its `key`, its object's id where there is one, its status, the bytes done and, for a failed item, the error.

**See also:** [`jobItems`](jobs.md#jobitems).

### `JobItemStatus`

```ts
export type JobItemStatus =
  | "queued"
  | "running"
  | "done"
  | "failed"
  | "missing";
```

Where a job's item is: `queued`, `running`, `done`, `failed`, or `missing` (a registered object whose bytes the provider no longer has, found by [`adopt`](jobs.md#adopt) or [`reconcile`](jobs.md#reconcile)).

**See also:** [`jobItems`](jobs.md#jobitems).

## Hook events

What your hooks receive. Declare a hook's `args` with the matching validator.

### `UploadedEvent`

```ts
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
```

What [`onUploaded`](hooks.md#onuploaded) receives. Each field is documented there.

**See also:** [`vUploadedEvent`](#vuploadedevent).

### `DeletedEvent`

```ts
export type DeletedEvent = {
  id: ObjectId;
  store: string;
  key: string;
  owner: string;
  tenant?: string;
};
```

What [`onDeleted`](hooks.md#ondeleted) receives. Each field is documented there.

**See also:** [`vDeletedEvent`](#vdeletedevent).

## Errors

What the component throws.

### `ObjectsError`

```ts
export class ObjectsError extends ConvexError<ObjectsErrorData> {
  override readonly name = "ObjectsError";

  constructor(
    code: ErrorCode,
    message: string,
    capability?: string,
    provider?: { providerCode?: string; status?: number },
  ) {
```

The one error class the component throws for what an app might handle. It is a `ConvexError` whose `data` is an [`ObjectsErrorData`](#objectserrordata): match on `data.code`. Its `message` is `data.message`. Each method's entry lists the codes and messages it can throw.

**See also:** [`ErrorCode`](#errorcode).

### `ObjectsErrorData`

```ts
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
```

The `data` of an [`ObjectsError`](#objectserror): its `code` and `message`, the `capability` for a `CAPABILITY` error, and the provider's own `providerCode` and HTTP `status` for a `PROVIDER` error. Every string in it is scrubbed of credentials.

**See also:** [`ObjectsError`](#objectserror).

### `ErrorCode`

```ts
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
```

Which kind of failure an [`ObjectsError`](#objectserror) is.

- `KEY_TAKEN`: the key is registered in the store, by any tenant, or still owed a provider delete.
- `KEY_INVALID`: a key or prefix breaks a key rule, or is not under the store's `keyPrefix`.
- `NOT_FOUND`: no such store, object, upload or file.
- `NOT_READY`: the object is not in a state the call can act on.
- `TOO_LARGE`: over the store's `maxSize`, or a provider limit.
- `TYPE_REFUSED`: a content type that is malformed, or that the store's `accept` doesn't take.
- `QUOTA`: over an owner's or a tenant's quota.
- `CAPABILITY`: the store's provider can't do what was asked; `capability` names what it lacks.
- `IMMUTABLE`: the store is `immutable`.
- `PROVIDER`: the provider, or a URL, answered with an error or not at all.
- `CREDENTIALS`: your `credentials` query threw or returned nothing usable.
- `URL_REFUSED`: the URL guard refused a URL your app passed.

**See also:** [`ObjectsErrorData`](#objectserrordata).

## Validators

Convex validators for the types your own functions take, so a hook or a query declared with them matches what the component sends. `credentialsArgs`, the `args` of your `credentials` query, has its entry with the [hooks](hooks.md#credentialsargs).

### `vCredentialPurpose`

```ts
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
```

Validates a [`CredentialPurpose`](#credentialpurpose).

**See also:** [`credentialsArgs`](hooks.md#credentialsargs).

### `vUploadedEvent`

```ts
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
```

The `args` of your [`onUploaded`](hooks.md#onuploaded) mutation: `internalMutation({ args: vUploadedEvent, handler })`. Its `id` is typed as the branded `ObjectId`, so the mutation passes to the option with no cast.

**See also:** [`UploadedEvent`](#uploadedevent).

### `vDeletedEvent`

```ts
export const vDeletedEvent = v.object({
  id: vEventObjectId,
  store: v.string(),
  key: v.string(),
  owner: v.string(),
  tenant: v.optional(v.string()),
});
```

The `args` of your [`onDeleted`](hooks.md#ondeleted) mutation: `internalMutation({ args: vDeletedEvent, handler })`, typed as `vUploadedEvent` is.

**See also:** [`DeletedEvent`](#deletedevent).

### `vFileMeta`

```ts
export const vFileMeta = v.object({
  size: v.number(),
  sha256: v.string(),
  contentType: v.optional(v.string()),
  creationTime: v.number(),
});
```

Validates a [`FileMeta`](#filemeta), for a function of yours that returns one.

**See also:** [`FileMeta`](#filemeta).

### `vObjectInfo`

```ts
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
```

Validates an [`ObjectInfo`](#objectinfo), for a function of yours that returns one. Its `id` is a plain string.

**See also:** [`ObjectInfo`](#objectinfo).

### `vObjectRef`

```ts
export const vObjectRef = v.union(
  vObjectId,
  v.object({
    store: v.string(),
    key: v.string(),
    tenant: v.optional(v.string()),
  }),
);
```

Validates an [`ObjectRef`](#objectref), for a function of yours that takes one. The id form is a plain string.

**See also:** [`ObjectRef`](#objectref).

### `vUploadTarget`

```ts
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
```

Validates an [`UploadTarget`](#uploadtarget), for a function of yours that returns one.

**See also:** [`UploadTarget`](#uploadtarget).

## React types

The types of `@sayedhfatimi/convex-objects/react`.

### `UploadOptions`

```ts
export type UploadOptions = {
  /** Called with the bytes sent so far and the total, across all parts. */
  onProgress?: (sent: number, total: number) => void;
  signal?: AbortSignal;
  /** Parallel part uploads for multipart targets. Default 4. */
  concurrency?: number;
  /** XHR factory, for tests. */
  xhr?: () => XMLHttpRequest;
};
```

The options of [`uploadTo`](react.md#uploadto). Each field is documented there.

**See also:** [`uploadTo`](react.md#uploadto).

### `UploadResult`

```ts
export type UploadResult = {
  parts?: { partNumber: number; etag: string }[];
  storageId?: string;
};
```

What [`uploadTo`](react.md#uploadto) returns, for `completeUpload`: `parts` for a multipart upload, `storageId` for Convex storage, nothing for a single `PUT`.

**See also:** [`completeUpload`](uploads.md#completeupload).

### `UploadState`

```ts
export type UploadState =
  | "idle"
  | "uploading"
  | "completing"
  | "done"
  | "error";
```

The `state` of [`useUpload`](react.md#useupload): `idle` before the first upload, `uploading` while the bytes are sent (and `create` runs), `completing` while `complete` runs, then `done` or `error`.

**See also:** [`useUpload`](react.md#useupload).
