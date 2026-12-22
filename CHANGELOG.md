# Changelog

## 0.4.0 — 2026-12-22

### Added

- A store provider `app`: files in your app's own Convex file storage, registered where they are, their storage ids and `ctx.storage.getUrl` URLs unchanged. The component reaches that storage through five internal functions of your app, which `appStorageFunctions()` builds (`export const { uploadUrl, fileUrls, fileMeta, filePage, deleteFiles } = appStorageFunctions();` in one file), passed as the new `appStorage` option (`internal.<module>`). Supported: adoption in place, `register`, an upload, downloads, `forget`, a delete and the bucket check passed on Convex's cloud, and its paths pass on a self-hosted backend in CI.
  - An `app` store needs an empty `keyPrefix` and no `cacheControl`, and `new Objects` throws without the `appStorage` option. Its capabilities are `APP_CAPABILITIES`, exported: Convex storage's, with `list` and `batchDelete`. So uploads, downloads (the link is exactly the app's `getUrl` string; a `ttl` is `CAPABILITY expiringLinks`), `replace`, `put`, `read`, `head`, copies and moves both ways, URL transfers, quotas, tenants, expiry, deletes and the bucket check work on it, and so do `adopt`, `reconcile` and `listProvider`. Storage ids have no prefixes, so a listing or a prefix job (`adopt`, `reconcile`, `listProvider`, `deletePrefix`, a prefix `copy` or `move` from an `app` store) takes only the empty prefix there, the whole store, and refuses any other at the call (`KEY_INVALID`). A move between two `app` stores copies the bytes to a new storage id.
  - `adopt` and `reconcile` on an `app` store list the app's storage in creation order, then check the register for files that are gone in a second pass. They skip, and count in `progress.skipped`, files created since the oldest upload or replacement still waiting for its file's id began, which that upload may yet claim; a later run takes them.
  - The component deletes a file in the app's storage only when told to (`delete`, `deleteMany`, `deletePrefix`, expiry, the previous version after a verified `replace`, a `move`'s source) or when it wrote the file itself: a file it wrote (a `put`, a copy or move into the store, a URL transfer) that it couldn't record or that failed verification, and the bucket check's probe. A file a caller named with `completeUpload` and nobody verified is never deleted: a failed upload or replacement keeps it, its `failure` ending `; the file <id> was left in the app's storage`, and so does a delete or expiry before verification. Nor is a file another object holds, or one no object holds that the component didn't write: there is no sweep of the app's storage.
  - Every `app` store of a mount shares one key space: a storage id is held by at most one object across them, so `completeUpload`, `register`, adoption, copies, `put` and URL transfers into an `app` store refuse (`KEY_TAKEN`) or skip a file another object holds.
- `register(ctx, { store, key, owner, tenant?, metadata?, expiresAt? })`, from a mutation or an action, on `app` stores only (`CAPABILITY register` elsewhere): registers a file already in the app's storage under its storage id as a `ready` object (`origin: "adopted"`), with the file's own size, `sha256` and type. It refuses, before writing anything and without deleting the file, a missing file (`NOT_FOUND`), one another object holds (`KEY_TAKEN`), and one over the store's `maxSize`, outside its `accept` or over its quota. No `onUploaded`, and no `expireAfter`: only an explicit `expiresAt`.
- `forget(ctx, ref)`, from a mutation or an action, on every store: a `ready` object becomes a tombstone, its quota released and no `onDeleted`; `ObjectInfo.forgotten` is `true` on such a tombstone. `forget` itself deletes nothing of the object's file; strays the object already owed (such as a previous version a verified `replace` queued) are still cleaned. It is meant for `app` and S3 stores: on a `convex` store the file stays in the component's own storage, where the orphan sweep may delete it, and it can't be adopted again (a `convex` store can't be listed). The key is free again, except on an `immutable` store: there an S3 key stays taken for good, as after a delete, and on an `app` store `register` and `completeUpload` refuse the file (`KEY_TAKEN`), and adoption skips it, while its tombstone is kept. Refused (`NOT_READY`) while the object is `pending`, `deleting`, being replaced or having its type changed, and while a failed object's cleanup is still owed. An unknown ref is `NOT_FOUND`; a tombstone is left alone.
- Exported: `appStorageFunctions`, `APP_CAPABILITIES`, and the types `AppStorageApi`, `AppStorageHandles`, `FileMeta`, `RegisterInput`, with the validator `vFileMeta`.
- Docs: a new page, Your app's own file storage (`docs/get-started/app-storage.md`), and app storage on Adoption, Security, Housekeeping, Capabilities and the reference.

### Changed

- Provider listings (`listProvider`, and the listing `adopt` and `reconcile` read) may carry each item's `contentType` where the provider gives one: an `app` store's files do, S3 listings don't. The item type gains the optional field.
- The bucket check on Convex storage (`convex` stores too) reads `cors` as `not applicable: Convex file storage`, with no fix, where it passed with a note to check the rule in a dashboard. A probe file left by a failed delete is named by its storage id, with a fix that says where in the Convex dashboard to delete it, instead of a bucket path and Object Lock advice.
- New schema fields and an index, written only by the features above and the `completeUpload` fix below: `forgotten` on objects, `replacing.callerNamed`, `replacing.server` (on the replacement a `put` to a registered key opens, until it settles), `phase` on jobs, `appStorage` in a store's recorded config, and the index `by_store_replacing_started` on `objects` (one more index entry per write of an object).

### Fixed

- `completeUpload` refuses an object that a server-side `put` (a new object, or the replacement a `put` to a registered key opens), a copy or move, or a `createFromUrl` opened, on every store: it throws `no pending upload or replacement with id <id>` (`NOT_FOUND`), as for an object awaiting no upload. Until now a `put`'s `pending` row or open replacement (while its write was in flight, or after its action crashed) could be completed by a caller. On an S3 store that only reported the put's own key early, but on Convex storage the caller's `storageId` replaced the put's key: any newer file no object held (on a `convex` store, another upload's file not yet reported; on an `app` store, any file of your app's), which the component then took for a file the put wrote, so the put's failure or a delete deleted it. A copy's or `createFromUrl`'s destination was already left alone (the call did nothing); it is now refused the same way. An object a `restoreFromUrl` is rewriting is still left alone: the call does nothing for it and takes no file. A put whose action crashed is still settled by the sweep, its replacement included.

### Notes

- **On an `app` store, `completeUpload`'s `storageId` comes from the caller.** The component checks that the file exists, was stored after the upload was created, and that no object holds it, but your app's storage also holds files your other code stored: a caller who completes their own upload with the id of a newer file that no object holds claims it, and could later delete it. Where your own code stored the file, call `register` with the id `ctx.storage.store` returned.
- **One mount per app's storage.** Declare `app` stores in one mount of the component only. Two mounts keep separate registers, so each could register, and delete, the same file.
- Keep the module that mounts `appStorageFunctions()` at its path: background work calls the functions through the handles recorded with each object's configuration, as it calls the `credentials` query.
- Downgrading: once 0.4.0 has recorded an `app` store's configuration, made a `forget` tombstone, completed a replacement on an `app` store, or adopted or reconciled an `app` store, or while a `put` to a registered key is unsettled, 0.3.3's schema no longer validates those rows (`provider: "app"`, `appStorage`, `forgotten`, `callerNamed`, `server`, `phase`), so a deploy of 0.3.3 over that data fails its schema check. Upgrade only once you mean to stay.

## 0.3.3 — 2026-12-17

### Fixed

- On an S3 store behind a proxy that compresses replies (Cloudflare's, in front of R2), an object of a compressible type (`text/plain`, `application/json` and the like) is measured at its stored size and strong ETag. A runtime's `fetch` asks for gzip by default, so a `HEAD` came back compressed, with no `content-length` and a weak ETag (`W/"…"`): verification registered the object `ready` with size 0, and a copy or move from it failed with "the source changed during the copy". Every request to an S3 store now asks for `accept-encoding: identity`, a header left out of the signature, so a runtime or proxy that rewrites it can't break the request; presigned links are unchanged.
- A `HEAD` reply with no `content-length`, no ETag or a weak ETag is never taken as the object's size and ETag. It gets a second `HEAD` that takes gzip, used only when its ETag is the first reply's without `W/`, or the store says the object is stored gzipped at the length the reply gives (`x-goog-stored-content-encoding: gzip` and `x-goog-stored-content-length`): a store that decompresses an object stored with a `content-encoding` of its own for a client that won't take gzip (GCS's decompressive transcoding) then answers with the stored bytes' length and strong ETag, so such an object is measured as before. If neither reply measures, `head` throws `PROVIDER` with `providerCode: "UnmeasuredReply"` and no `status`:
  - Verification and copies retry it like a network failure and, if it never changes, fail the upload or the item instead of registering size 0. A store whose every `HEAD` has a weak ETag, or no ETag, now fails its uploads this way; 0.3.2 registered them, with that weak ETag or with an empty one.
  - A `put` asks once more, then registers the bytes it wrote with the ETag of its own write, if that ETag is strong (the write stored exactly those bytes); otherwise the put fails.
  - An in-place write (`put`, `restoreFromUrl`) whose write threw, and that can't measure its key, asks once more, then keeps the object `ready` on its previous version rather than failing it, whose cleanup would delete what may be intact. A write that threw may still have stored its bytes (a reply lost after the store committed), so the key may then hold the new bytes under the previous version's size and ETag. Once the write has returned, the previous version is gone: the object fails as overwritten, as when the key holds another ETag.
  - Checking whether an in-place write left the previous version compares ETags without `W/`, so an object 0.3.2 registered with a weak ETag is recognised.
  - The bucket check counts it, after deleting its probe, as the probe still there.
- Objects 0.3.2 registered from a compressed reply are not repaired by this release. They are `ready` objects in an S3 store with `size` 0 and an `etag` starting `W/`; find them with `list` per owner, or with `listPrefix` for app-chosen keys. `head` now answers with their real size and strong ETag. To register those, write the object again: for an app-chosen key of at most 5 MiB, read it (a signed `GET` from `read`, fetched with `accept-encoding: identity`) and `put` it back at its key; otherwise `replace` it with a new upload; or delete it. Either write runs `onUploaded` with `replaced: true`.

## 0.3.2 — 2026-12-17

### Fixed

- A failed upload's key is free again once its upload link has expired (the store's `uploadTtl` after the last link for it was signed), as documented. Until now only some failures of a new object cleaned up at once (a multipart upload left open, a server-side `put`, a copy or URL transfer); any other failure waited for the object's next scheduled check, for most its `pendingTtl` from the upload's start (24 hours by default), so `createUpload`, `uploadLinks`, `put` or a copy to that key threw `KEY_TAKEN` for that long. Every path that marks an upload `failed` now starts its cleanup at once: `completeUpload` finding no bytes, a size over `maxSize`, a stored type other than the declared one, a real size past the quota, a key another object holds by the time the upload is verified, a verification that ran out of retries, a sweep that kept failing, a multipart upload that couldn't be started or signed, and a `replace`, a `put` to a registered key or a `restoreFromUrl` that failed after overwriting its key in place. The cleanup deletes what is at the key (aborting an open multipart) and deletes it once more when the upload link expires, as before. The failed object itself is unchanged: it stays `failed` with its reason, `get` and `getByKey` answer it, and it is purged after `tombstoneRetention`. On an `immutable` store the key stays taken for good.

## 0.3.1 — 2026-12-12

### Fixed

- A prefix holding a lone surrogate (so not well-formed Unicode, which no key may be) is refused at the call with `KEY_INVALID`, before anything is read or started: `listPrefix`, `listProvider`, `deletePrefix`, `adopt`, `reconcile` and a prefix `copy` or `move` throw `invalid prefix: not well-formed Unicode (a lone surrogate)`, and a `copy` or `move` with such a `to.keyPrefix` throws `invalid key prefix: not well-formed Unicode (a lone surrogate)`. What 0.3.0 did instead, per path:
  - `listPrefix`, `deletePrefix`, `adopt` and `reconcile` (their register side), and a prefix `copy` or `move`, read the register over a range with a malformed upper bound.
  - `listProvider`, and the provider listing of an `adopt` or `reconcile` job, on an S3 store threw a plain `URIError: URI malformed` (no code) from `encodeURIComponent` when signing the listing.
  - A `copy` or `move` with such a `to.keyPrefix` started a job whose items each failed (`invalid key: not well-formed Unicode (a lone surrogate)`); now the call throws and no job is created.
- From an action, an `uploadLinks` list over 500 items no longer registers its earlier chunks before a refusal its store's declaration alone decides in a later chunk. A missing `contentType` without `plainPut`, a missing `size` on a store with a quota, a `size` over `maxSize` or past one `PUT`, a type outside `accept`, and a key that breaks a key rule or is outside the store's `keyPrefix` are now checked over the whole list before any chunk is sent, in the order one transaction checks them, so nothing is registered. A coded refusal (`ObjectsError`) has the same code and message as the list would get in one transaction; a plain `Error` (a missing `contentType`, a `size` that isn't a whole number) is thrown by the app's action itself, so on a deployment it isn't wrapped as the same refusal coming from a chunk's `runMutation` is. With `overwrite`, only a missing `contentType` is checked up front, since whether an item replaces an object depends on what is registered. A refusal that depends on what is registered (a key taken, the quota used up) still comes from the chunk that holds the item, after the earlier chunks have committed.

### Changed

- `uploadLinks` (and its one-transaction `createBatch`) now checks every item of the list against the rules its store's declaration decides before anything else, in one transaction as across chunks. So a list with more than one fault may be refused for a different one than in 0.3.0:
  - A key that breaks a key rule or is outside the store's `keyPrefix`, a type the store doesn't accept, or no type (`plainPut`) on a store with `accept`, anywhere in the list, is refused before any refusal that depends on what is registered (an earlier item's taken key, `KEY_TAKEN`; the quota used up, `QUOTA`), and before an error from signing: the store's credentials (`CREDENTIALS`) or its upload target. 0.3.0 checked these per item after the quota and the signing setup, interleaved with each item's taken key.
  - With `overwrite`, a key named twice, then a missing `contentType` anywhere in the list, are refused before an overwritten item's missing size and before an earlier new item's own rules (its size against `maxSize`, the quota's size rule, one `PUT`). For example, on a store with `maxSize: 10`, `overwrite: true` with items `[{ key: "k/0", contentType: "text/plain", size: 11 }, { key: "k/1", size: 1 }]` was `TOO_LARGE` in 0.3.0 and is now `contentType is required unless plainPut is set`.
  - A list with a single fault fails as in 0.3.0.

## 0.3.0 — 2026-12-12

### Added

- `updateMetadata` sets or clears an object's expiry: `expiresAt` (ms since the epoch) deletes the object then, `null` clears it. Only for a `ready` object; allowed on an `immutable` store.
- `listPrefix(ctx, { store, prefix, tenant?, paginationOpts })`: the registered objects under a key prefix, of one tenant, in key order and every status. Needs `appKeys`.
- `uploadTarget(ctx, { id, owner, tenant? })`: a fresh target for an open upload (`pending`, not yet reported, not multipart), of the same kind as the first: plain, hardened or a Convex upload URL. The upload's pending expiry moves so the sweep waits for the new link; once the store's `pendingTtl` from the upload's creation has passed, a re-sign is refused (`NOT_READY`). Uploads now record whether their link is plain (`plainLink`); a `plainPut` upload still open from before this release is re-signed hardened.
- `move` of one object to an exact key (`to.key`, needs `appKeys`) and with a new content type (`to.contentType`), with `copy`'s rules and refusals at the call. The object keeps its id; within one store this is a rename.
- `uploadLinks`: each item may set its object's `expiresAt`, and `overwrite: true` turns an item whose key holds a `ready` object of the same owner, at an app-chosen key, into a replace of that object (its id kept, in place). Any other taken key is still `KEY_TAKEN`, as is a key named twice in one batch. Refused on an `immutable` store and with `plainPut`.
- `adopt`'s owner query may answer, per key, an `AdoptOwner` (`{ owner, tenant? }`): the key's object and its quota count take that tenant (`null`: none) instead of the job's. The `missing` report still covers only the job's tenant; per-key tenants assume one bucket the tenants share.

### Fixed

- On an `immutable` store a key now stays taken for good, as documented: purging a tombstone, a failed upload or a move's leftover after `tombstoneRetention`, and the sweep discarding an upload, no longer free it. The component records such keys in a new `retiredKeys` table. A key freed by a purge before this release is not recovered: it can be registered again.
- A `delete`, an expiry or a `deletePrefix` while a content type change was queued or running could have its provider delete run before the change's self-copy landed, which wrote the key again behind the tombstone. The object still becomes `deleting` at once; its provider delete now waits until the type change has finished.
- A key with U+10FFFF right after a prefix (for example `a/\u{10FFFF}x` under `a/`), which the key rules allow, was missed by `deletePrefix`, prefix copies and moves, and `adopt` and `reconcile`'s register side: the register range now ends at the prefix's exact successor (and `""` has no end). The new `listPrefix` reads the same range.
- A prefix copy or move could take an object twice: an object moved, by any `move`, into the part of a running prefix job's range it had not read yet was read and queued again. An object that already has an item in the job is now skipped.

### Changed

- Types: `MoveInput.to` is `CopyInput["to"]`, and `AdoptInput.owner`'s query type answers `(string | AdoptOwner | null)[]`. An owner query typed as answering `(string | null)[]` still fits.
- A key named twice in one `uploadLinks` call is refused before anything is registered (`KEY_TAKEN`, the message ending `(named twice in this batch)`), also across the transactions an action splits a long list into.
- A new index on the component's `objects` table, `by_store_tenant_key` (for `listPrefix`), is built when 0.3.0 is deployed, and adds one index entry to every write of an object. Likewise `by_job_object` on `jobItems` (a prefix copy or move takes each object once), one entry per write of a job item.
- Downgrading: once 0.3.0 has written an upload's `plainLink` or a `retiredKeys` row, 0.2.1's schema no longer validates them, so a deploy of 0.2.1 over that data fails its schema check. Upgrade only once you mean to stay.
- `createUpload` (a multipart upload included) and `replace` throw a plain `Error` for an `expiresAt` that is `NaN` or infinite (`expiresAt must be a finite time (ms since the epoch), got <value>`), before anything is registered, as `updateMetadata` and `uploadLinks` items do. 0.2.1 accepted such a value.
- These refusals of a `move` at the call name the move, where 0.2.1's text said copy: `moving to a chosen key prefix …` without `appKeys`, `moving an object's own Content-Disposition …` without `storedHeaders`, and `moving <size> bytes into store …` past a single-upload limit without `multipart`. A move job item's failure text changes the same way: `moving <size> bytes into store …` when the item finds no multipart, and `the source changed during the move` when the source changes mid-transfer. The codes are unchanged, and a `copy`'s messages read as in 0.2.1. (A key move's `has no content type: pass to.contentType to move it …` is new with key moves.)
- An `adopt` owner query's answer that is not a string or `null` (or, now, an `AdoptOwner`) fails the job with an error naming the key and what is wrong, instead of the count message.

### Docs

- Uploads: re-signing an upload, and `overwrite` and per-item expiry in batches. Copy and move: a move to an exact key (rename). Adoption: tenants per key. Housekeeping: changing an expiry. The reference has `listPrefix`, `uploadTarget`, `AdoptOwner`, `ListPrefixInput` and `UploadTargetInput`.

## 0.2.1 — 2026-12-12

### Fixed

- Docs: the `contentType` parameter of `createUpload` and `uploadLinks` is written in the reference's one-field form (`(string)`, optional; required unless `plainPut` is `true`), so the docs site renders it as a parameter row.

## 0.2.0 — 2026-12-12

### Added

- `plainPut: true` on `createUpload` and `uploadLinks`: a plain upload link that signs only `host`, for clients that can't send signed headers. `contentType` may be left out with it; verification then records the stored type. Refused (`CAPABILITY`, naming `plainPut`) on a store with `cacheControl` or `immutable`, with a `contentDisposition`, and for a multipart-sized upload.
- `copy` of one object to an exact key: `to.key` (needs `appKeys`) and an optional `to.contentType`. The copy is registered at the call, so a taken key, a refused type or a used-up quota throws there. A source with no content type is copied without one (`TYPE_REFUSED` into a store with `accept` or `cacheControl`, or with its own `Content-Disposition`, unless `to.contentType` is passed).
- `MoveInput`: `move` takes `to: { store, keyPrefix? }` only.

### Changed

- A copy without `to.key` and every `createUpload` without `plainPut` behave as in 0.1.2 at run time.
- `CreateUploadInput` and `UploadLinksInput` are unions now (a declared `contentType` or `plainPut: true`), so `input.contentType` reads as optional, and an `Omit<CreateUploadInput, "owner">` wrapper no longer type-checks or keeps the rule that a type is required unless `plainPut`. Use a distributive omit: `type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never`.
- A plain upload's stored type is recorded only when it is a valid content type of at most 255 characters; an empty or malformed one is dropped.

### Docs

- Plain links and their residual, in Uploads and Security; copying to an exact key, in Copy and move and the `copy` reference; what CI proves on MinIO and MaxIO, in Verified live.

## 0.1.2 — 2026-12-10

### Added

- `objects.usage(ctx, { store, owner, tenant? })` reads an owner's and a tenant's quota usage (bytes and count, pending uploads included) with the store's limits; `null` for a store without a quota. `Limits`, `QuotaUsage` and `ScopeUsage` are exported.
- `ObjectInfo.declaredSize`: the size a `pending` object was registered with, until it is verified.

### Fixed

- A second content-type change while one is in flight throws `NOT_READY` instead of racing the first; while one is in flight, `replace`, `put` to a registered key, `restoreFromUrl` and the start of a copy or move are refused with `NOT_READY` too, and a copy, move or restore that began before it fails its item rather than leave the register's type and the stored bytes' type apart.
- Background cleanups (late-link leftovers, a replaced object's previous version, a moved object's old copy, prefix deletes and retries of deletes that ran out of retries) run on the `cleanup` pool, so they no longer hold up upload verification; an app's own deletes and expiry stay on `verify`.
- A ranged read from Convex storage that isn't answered `206` throws `PROVIDER`.
- The bucket check: credentials read "not verified" when the provider answered about the bucket before checking the key; `ExposeHeaders` are matched as header names; a trailing `/` on an origin is ignored.

### Docs

- The README points at convex-objects.dev, says the component is released, carries the Convex Components Directory badge and shows the `credentials` query up front.
- `deletePrefix`: the 500-outstanding bound is exact only without `batchDelete` (about 1 500 at worst).

## 0.1.1 — 2026-12-09

### Fixed

- The package no longer ships the compiled type tests (`dist/client/hooks.test-d.*`), which nothing imported.

## 0.1.0 — 2026-12-09

The first release: an object storage component for Convex, over S3-compatible providers and Convex's own file storage.

### Added

- The `Objects` client: one register of every object (id, owner, optional tenant, status, size, type, metadata, origin), with links signed only for registered objects, and lookups by id or by `{ store, key, tenant? }`.
- Stores declared in code, on ten provider presets (Amazon S3, Cloudflare R2, Backblaze B2, MinIO, MaxIO, DigitalOcean Spaces, Wasabi, Railway Buckets, Google Cloud Storage and `custom`) and Convex file storage. Each preset declares its capabilities, and asking a store for one it lacks throws `CAPABILITY`. Amazon S3, Cloudflare R2, Backblaze B2, MinIO and Convex storage are supported, their live probes passed; every other preset is experimental until its probe passes.
- Credentials from the app's own `credentials` query, per call, used in memory and never stored; `envCredentials` builds it from environment variable names.
- Uploads: `createUpload` (a signed `PUT`, signed parts from an action for large files, or a Convex upload URL), `uploadLinks` for many app-chosen keys, `completeUpload` for one or a batch, and verification of size, type and quota before an object is `ready`. Upload links sign the declared size and `If-None-Match: *` where the provider honours them, and live for the store's `uploadTtl` (15 minutes by default).
- `replace`, keeping an object's id; `updateMetadata`.
- Downloads: `downloadUrl` and `downloadUrls`, signed in queries for a five-minute bucket and moved on by a ticking `at`; file names where the provider honours response overrides; `publicUrl` for stores behind a CDN.
- Server-side `put`, `read`, `head` and `listProvider`.
- Jobs: `copy` and `move` across stores and providers (server-side where one key reaches both, otherwise streamed, in resumable parts past `streamCopyMax`), `move` keeping ids; `copyToUrl`, `restoreFromUrl` and `createFromUrl` with a guard against private addresses; `adopt` and `reconcile`; `deletePrefix`; `job` and `jobItems`.
- The read-only bucket check, `check`, with a fix for each failure.
- Tenants, quotas per owner and per tenant, expiry (`expiresAt`, `expireAfter`), tombstones, the sweep of unreported uploads, and a sweep of unregistered files in Convex storage.
- `onUploaded` and `onDeleted` hooks, declared with `vUploadedEvent` and `vDeletedEvent`.
- React (`@sayedhfatimi/convex-objects/react`): `useUpload`, `uploadTo` and `useTimeBucket`.
- Testing (`@sayedhfatimi/convex-objects/test`): `register` for `convex-test` suites.
- Documentation, guides and an example app, with every code sample type-checked.
