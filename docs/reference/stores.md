# Stores

Every field of a store declaration, the [`StoreInput`](types.md#storeinput) you give for each name in the [`stores`](objects-client.md#stores) option of `Objects`. Each entry is headed `stores.<field>`. Sizes take bytes or a string such as `"2 GB"` (10⁹) or `"16 MiB"` (2²⁰); durations take seconds or a string such as `"15m"`, `"1h"` or `"30d"`. Every declaration is parsed and checked when `Objects` is constructed; the errors it can throw are on [`Objects`](objects-client.md#objects).

These defaults apply to a field left out: `keyPrefix ""`, `linkTtl "1h"`, `uploadTtl "15m"`, `pendingTtl "24h"`, `tombstoneRetention "30d"`, `multipartThreshold "100 MiB"`, `partSize "16 MiB"`, `streamCopyMax "1 GiB"`, `immutable false`. The other fields have no default.

## `stores.provider`

```ts
provider: ProviderName;
```

The preset the store uses: its endpoint pattern, addressing, region default and capabilities.

- Required, no default.
- One of `"s3"`, `"r2"`, `"b2"`, `"minio"`, `"maxio"`, `"spaces"`, `"wasabi"`, `"railway"`, `"gcs"`, `"custom"`, `"convex"` or `"app"`. `"convex"` is the component's own Convex file storage: no bucket, no credentials, and keys the component can't choose. `"app"` is your app's own Convex file storage, reached through the [`appStorage`](objects-client.md#appstorage) option: no bucket, no credentials, no `keyPrefix`, no `cacheControl`, and keys that are the app's storage ids; its capabilities are [`APP_CAPABILITIES`](types.md#app_capabilities).
- Asking a store for something its provider can't do throws `CAPABILITY` at the call, naming the capability.
- **One mount per app's storage.** Declare `app` stores in one mount of the component only. A mount's `app` stores share one key space, so a storage id is held by at most one object across them; two mounts keep separate registers, and each could register, and delete, the same file.

**See also:** [`ProviderName`](types.md#providername), [Capabilities](../providers/README.md), [Your app's own file storage](../get-started/app-storage.md).

## `stores.bucket`

```ts
bucket?: string;
```

The bucket the store's objects live in.

- No default. Every provider but `convex` needs one, from the declaration or from the credentials: a `bucket` in what your [`credentials`](hooks.md#credentials) query returns overrides this field, so a store without it can serve each tenant from its own bucket.
- A call that finds no bucket in either throws `bucket is required for provider`.

**See also:** [A bucket per tenant](../security.md#a-bucket-per-tenant), [`S3Credentials`](types.md#s3credentials).

## `stores.region`

```ts
region?: string;
```

The provider's region, used in the endpoint and in signing.

- Required for `s3`, `b2`, `spaces` and `wasabi`, whose endpoints are built from it. The others default it: `auto` on `r2`, `railway` and `gcs`, `us-east-1` on `minio`, `maxio` and `custom`.
- A `region` in the credentials overrides this field.

## `stores.endpoint`

```ts
endpoint?: string;
```

The provider's base URL, such as `https://minio.example.com`.

- Required for `minio`, `maxio`, `railway` and `custom`, which have no endpoint of their own. On the other presets it replaces the endpoint built from `region` or `accountId`.
- An `endpoint` in the credentials overrides this field. Trailing slashes are removed.

## `stores.accountId`

```ts
accountId?: string;
```

The Cloudflare account id an `r2` store's endpoint is built from: `https://<accountId>.r2.cloudflarestorage.com`.

- Required for `r2` unless `endpoint` is set. Other presets ignore it.

## `stores.jurisdiction`

```ts
jurisdiction?: "eu" | "fedramp";
```

An R2 jurisdiction: the endpoint becomes `https://<accountId>.<jurisdiction>.r2.cloudflarestorage.com`.

- No default. Other presets ignore it.

## `stores.addressing`

```ts
addressing?: "path" | "virtual";
```

How the bucket appears in URLs: in the path (`https://host/bucket/key`) or in the host name (`https://bucket.host/key`).

- Defaults to the preset's: `"virtual"` on `s3`, `spaces`, `wasabi` and `railway`, `"path"` on the others.

## `stores.keyPrefix`

```ts
keyPrefix?: string;
```

The part of the bucket the store owns. Every key the store registers starts with it.

- Default `""`, the whole bucket.
- It must be empty or end with `/`, and pass the key rules; a `convex` or `app` store must leave it empty. The constructor throws otherwise.
- A key the component chooses is `keyPrefix` followed by the object's id. A key your app chooses must start with it, or the call throws `KEY_INVALID`. So must every prefix passed to `listProvider`, `adopt`, `reconcile`, `deletePrefix` and a copy's `to.keyPrefix`.

**See also:** [Keys](../uploads.md#keys).

## `stores.maxSize`

```ts
maxSize?: Size;
```

The largest object the store takes.

- No default: only the provider's own limits apply.
- An upload or `put` that declares more, or a copy of one object that holds more, throws `TOO_LARGE` at the call; an item of a prefix copy over it fails, and a URL transfer whose source answers with more fails. The real size is checked again when the bytes are verified: an object over it is deleted and `failed`.

## `stores.accept`

```ts
accept?: string[];
```

The content types the store takes. Each entry is a type (`"application/pdf"`), a family (`"image/*"`), or `"*"` / `"*/*"` for any.

- No default: any type.
- Compared lower-cased and without parameters, so `Image/PNG; q=1` is `image/png`. A type outside the list throws `TYPE_REFUSED` at the call. Every content type must also be of the form `type/subtype`, on any store.
- When the bytes are verified, the stored type must be the declared one; on providers without `signedContentType` this check is the only one.

## `stores.linkTtl`

```ts
linkTtl?: Duration;
```

How long a download link stays valid when the call passes no `ttl`.

- Default `"1h"`.
- A link is signed for this plus the five-minute bucket it is signed in, capped at the provider's longest link (7 days on SigV4 providers). Convex storage links don't expire.

**See also:** [`downloadUrl`](downloads.md#downloadurl), [`DownloadOptions`](types.md#downloadoptions).

## `stores.uploadTtl`

```ts
uploadTtl?: Duration;
```

How long an upload link stays valid: a single `PUT`, or each part of a multipart upload, counted from when the upload started.

- Default `"15m"`. At most the provider's longest link (7 days on SigV4 providers); the constructor throws past it.
- Separate from `linkTtl`, so a long download lifetime never lengthens what an upload link can do. Raise it for large uploads on slow connections: a part sent after its link expired fails with HTTP 403.
- A key whose upload failed or whose object was deleted stays taken until no upload link could still write it, up to `uploadTtl` after its last link was signed.

**See also:** [How upload links are hardened](../uploads.md#how-upload-links-are-hardened).

## `stores.pendingTtl`

```ts
pendingTtl?: Duration;
```

How long an upload may stay `pending` before the sweep settles it.

- Default `"24h"`.
- When it runs out, the sweep looks at the provider: valid bytes complete the upload as if `completeUpload` had been called (`completedBy: "sweep"`); otherwise any multipart upload is aborted, stray bytes are deleted and the object fails. An upload whose single-`PUT` link is still live waits until that link expires.
- Keep it longer than your slowest upload plus its report.

**See also:** [Uploads nobody finished](../housekeeping.md#uploads-nobody-finished).

## `stores.expireAfter`

```ts
expireAfter?: Duration;
```

Deletes each object this long after its first version is verified, as `delete` would.

- No default: objects don't expire.
- Applies when an object's first version is verified: an upload, a `put`, a copy or a `createFromUrl`. An upload's own `expiresAt` wins. A `replace` keeps the object's expiry (or none) unless it passes its own `expiresAt`, so `expireAfter` applies at the first upload only.

**See also:** [Expiry](../housekeeping.md#expiry).

## `stores.publicBaseUrl`

```ts
publicBaseUrl?: string;
```

The base URL of a CDN or custom domain in front of the bucket. With it, [`publicUrl`](downloads.md#publicurl) gives each `ready` object a stable, unsigned URL: the base, trailing slashes removed, then `/` and the key with each segment URL-encoded.

- No default. `publicUrl` on a store without it throws `CAPABILITY publicUrls`; so does any `convex` store.
- Making the bucket or the CDN public is your provider set-up, not the component's.

## `stores.cacheControl`

```ts
cacheControl?: string;
```

A `Cache-Control` header every object of the store carries, such as `"public, max-age=31536000, immutable"`.

- No default.
- Signed into every upload link (browsers must send it, so it must be in the bucket's CORS `AllowedHeaders`), and written with `put`, copies, URL transfers into the store and content-type changes.
- Needs `storedHeaders`: the constructor throws on MaxIO and Convex storage, which drop it.

## `stores.immutable`

```ts
immutable?: boolean;
```

Whether the store's objects never change under their key, for files a CDN caches for good.

- Default `false`.
- When `true`, `replace`, a `put` to a registered key and a content-type change through `updateMetadata` throw `IMMUTABLE`, and a key once registered is kept from reuse (`KEY_TAKEN`):
  - On a store whose keys your app chooses (an S3 store), for good once anything registered it, a tombstone or a failed upload included, and after their rows are purged.
  - On an `app` store, while a row is kept at it, a tombstone included. Once the last is purged, only the same file can be registered again: Convex never reuses a storage id, and a stored file never changes.
  - On a `convex` store, Convex never reuses a storage id, so a key only ever names the same file.

## `stores.quota`

```ts
quota?: { perOwner?: LimitsInput; perTenant?: LimitsInput };
```

Limits on what each owner, and each tenant, holds in the store. Each limit is a `LimitsInput`, which the package does not export:

```ts
type LimitsInput = { bytes?: Size; count?: number };
```

- No default: no limits.
- `perOwner` counts each owner's objects within a tenant; `perTenant` counts a whole tenant's (objects without a tenant count together). `bytes` is a size, `count` a number of objects.
- Checked when an upload is registered, against everything counted so far including pending uploads, and again with the real size once the bytes are verified. Over it, the call throws `QUOTA`, or the upload fails verification.
- With a quota, every item of `uploadLinks` needs a `size`.

**See also:** [Quotas](../tenants-and-quotas.md#quotas).

## `stores.tombstoneRetention`

```ts
tombstoneRetention?: Duration;
```

How long a deleted object's tombstone (and a failed upload, once its stray bytes are cleaned up) stays listable before it is purged.

- Default `"30d"`.
- On an [`immutable`](#storesimmutable) store whose keys your app chooses (an S3 store) a purged row's key stays taken; on Convex storage only the same file can take it again ([`stores.immutable`](#storesimmutable)).

**See also:** [Deletes and tombstones](../housekeeping.md#deletes-and-tombstones).

## `stores.multipartThreshold`

```ts
multipartThreshold?: Size;
```

The size from which an upload goes multipart.

- Default `"100 MiB"`.
- An upload at or past it, or past the provider's single-`PUT` limit, is a multipart upload, which [`createUpload`](uploads.md#createupload) and [`replace`](uploads.md#replace) start only from an action. Ignored on providers without `multipart` (`custom`, `convex`).

## `stores.partSize`

```ts
partSize?: Size;
```

The size of each part of a multipart upload.

- Default `"16 MiB"`.
- Raised to the provider's smallest part (5 MiB) and until the parts fit its largest count (10,000), and never past its largest part (5 GiB). Every part but the last has the same size.

## `stores.streamCopyMax`

```ts
streamCopyMax?: Size;
```

The largest object a copy into this store streams in one `PUT`. It belongs to the **destination** store.

- Default `"1 GiB"`, never more than the provider's single-`PUT` limit.
- Above it a copy streams a multipart upload at the destination, one part per step, so after a failure it resumes without re-sending finished parts. A destination without multipart takes one streamed write up to its single-upload limit.

**See also:** [How the bytes travel](../copy-and-move.md#how-the-bytes-travel).

## `stores.capabilities`

```ts
capabilities?: Partial<Capabilities>;
```

Overrides of the preset's capabilities, for a store whose provider can do more than the `custom` preset assumes.

- No default. Allowed only with `provider: "custom"`; the constructor throws on any other.
- Declare only what you have proven on the real provider: the component trusts it, for example to sign `If-None-Match: *` (`conditionalPut`) or the size (`signedContentLength`).

**See also:** [`Capabilities`](types.md#capabilities), [Capabilities](../providers/README.md).
