# Uploads

This page explains how a file gets from a browser or a worker into a store: the two calls around the bytes, what the component verifies, the keys objects live under, multipart uploads, replacing an object, and what an upload link can and can't be used for.

## How an upload works

1. **Your function authorises the caller and registers the upload.** [`createUpload`](reference/uploads.md#createupload) checks the store's limits ([`maxSize`](reference/stores.md#storesmaxsize), [`accept`](reference/stores.md#storesaccept)), its quota and its provider's capabilities, inserts a `pending` object and returns its id and a **target**: where the bytes go. A target is a signed `PUT` with the headers to send (`kind: "put"`), a signed URL per part (`kind: "multipart"`), or a Convex upload URL (`kind: "convex"`).
2. **The browser or worker sends the bytes straight to the provider.** They never pass through Convex. In React, [`useUpload`](reference/react.md#useupload) does this with progress and abort.
3. **Your function reports the upload sent.** [`completeUpload`](reference/uploads.md#completeupload) (with the parts' ETags for multipart, the storage id for Convex storage) queues the verification.
4. **The component verifies what arrived.** It asks the provider for the object: it must exist, fit the store's `maxSize` and have the declared type, and its real size must still fit the quota (the declared size was only the uploader's word). Then the object becomes `ready` with its real size and ETag, and your [`onUploaded`](reference/hooks.md#onuploaded) hook runs. Anything else is deleted from the provider and the object becomes `failed`, with the reason in `failure`, and its quota is released.

```ts
/** Starts the caller's upload and returns where the browser sends the bytes. */
export const startUpload = mutation({
  args: { contentType: v.string(), size: v.number() },
  handler: async (
    ctx,
    { contentType, size },
  ): Promise<{ id: ObjectId; target: UploadTarget }> => {
    const owner = await ownerOf(ctx); // from the identity, never an argument
    return await objects.createUpload(ctx, {
      store: "uploads",
      owner,
      contentType,
      size,
    });
  },
});

/** Reports the caller's upload sent; the component then verifies it. */
export const finishUpload = mutation({
  args: {
    id: v.string(),
    parts: v.optional(
      v.array(v.object({ partNumber: v.number(), etag: v.string() })),
    ),
    storageId: v.optional(v.string()),
  },
  handler: async (ctx, { id, parts, storageId }): Promise<null> => {
    await requireMine(ctx, id);
    await objects.completeUpload(ctx, {
      id: id as ObjectId,
      ...(parts === undefined ? {} : { parts }), // multipart
      ...(storageId === undefined ? {} : { storageId }), // Convex storage
    });
    return null;
  },
});
```

Nothing is trusted from step 1 alone: a signed `PUT` can't cap a body's size on every provider, so the size and the type are checked at step 4 whatever the link allowed.

A worker that sends the bytes and never reports back loses nothing. When an object's [`pendingTtl`](reference/stores.md#storespendingttl) (24 hours by default) runs out, the sweep looks at the provider: valid bytes complete the object as if `completeUpload` had been called (the hook sees `completedBy: "sweep"`); otherwise the upload is aborted, any stray bytes are deleted and the object fails.

## From a mutation or an action

A single `PUT` or a Convex upload is signed in the same transaction that registers the object, so `createUpload` works from a mutation. A multipart upload starts with a call to the provider, which a mutation can't make: a file at or past the store's [`multipartThreshold`](reference/stores.md#storesmultipartthreshold) (100 MiB by default), or past the provider's single-`PUT` limit, needs `createUpload` from an **action**. From a mutation such an upload throws `CAPABILITY`. A `plainPut` upload never goes multipart: it throws `CAPABILITY` naming `plainPut` instead, from a mutation or an action.

```ts
/** As `startUpload`, from an action: past the store's multipart threshold the target has a URL per part. */
export const startLargeUpload = action({
  args: { contentType: v.string(), size: v.number() },
  handler: async (
    ctx,
    { contentType, size },
  ): Promise<{ id: ObjectId; target: UploadTarget }> => {
    const owner = await ownerOf(ctx);
    return await objects.createUpload(ctx, {
      store: "uploads",
      owner,
      contentType,
      size,
    });
  },
});
```

The [video uploads guide](guides/video-uploads.md) builds on this, with progress and cancel.

## Keys

By default the component chooses each object's key: the store's [`keyPrefix`](reference/stores.md#storeskeyprefix) followed by the object's id, so keys can't collide and can't be guessed. An app that needs its own layout passes a `key`, which must sit under the store's `keyPrefix`:

```ts
/** An upload to a key your app chooses: one per user and name, so a second is `KEY_TAKEN`. */
export const startNamedUpload = mutation({
  args: { name: v.string(), contentType: v.string(), size: v.number() },
  handler: async (
    ctx,
    { name, contentType, size },
  ): Promise<{ id: ObjectId; target: UploadTarget }> => {
    const owner = await ownerOf(ctx);
    return await objects.createUpload(ctx, {
      store: "uploads",
      owner,
      key: `users/${owner}/${name}`,
      contentType,
      size,
    });
  },
});
```

A key can be registered once per store. A second upload to it throws `KEY_TAKEN`, so two racing uploads (a worker's retry, two tabs) can't both win. This holds across tenants too: two tenants sharing a bucket would otherwise overwrite one object, so prefix your keys with the tenant ([Tenants and quotas](tenants-and-quotas.md)).

A key stays taken while the provider may still be owed a delete for it: after a failed upload or a delete, until its cleanup has run, which waits until no upload link could still write to the key (up to the store's [`uploadTtl`](reference/stores.md#storesuploadttl) after its last link was signed). A failed upload's cleanup starts as soon as it fails, so its key is free again once that link has expired. On an [`immutable`](reference/stores.md#storesimmutable) store a key is taken for good once anything registered it, a tombstone or a failed upload included.

Keys may hold spaces, `+`, `=` and Unicode; they are signed, listed, copied and adopted exactly as given. Empty segments and a few other shapes are refused (`KEY_INVALID`).

## Multipart uploads

Past the threshold the target carries one signed URL per part ([`partSize`](reference/stores.md#storespartsize), 16 MiB by default, raised to the provider's minimum and until the parts fit its maximum count). The client `PUT`s each part, reads each reply's `ETag`, and reports the list with `completeUpload`; the component joins the parts at the provider and verifies the result as for any upload.

Two things follow for browsers:

- **The bucket's CORS rule must expose `ETag`** (`ExposeHeaders: ETag`). Without it the browser can't read a part's ETag and the upload fails. [Buckets](get-started/buckets.md) has the rule for each provider, and [the bucket check](bucket-check.md) tests it where it can.
- **Every part link lives for the store's `uploadTtl`** (15 minutes by default), counted from when the upload started. A large file on a slow connection outlives that, and its later parts fail with HTTP 403. Raise `uploadTtl` for such stores (the video guide uses six hours), up to the provider's longest link (7 days on SigV4 providers).

A completed multipart upload can't be changed through its part links: the join consumes the upload.

## How upload links are hardened

A signed single `PUT` stays valid until it expires, also after its object is verified. Three measures narrow what it can do afterwards, each where the provider supports it:

- **The declared size is signed** as `content-length` (capability `signedContentLength`), so the provider refuses a body of any other length. The browser must send exactly the size it declared; `useUpload` checks the file's size before sending.
- **A link to a fresh key signs `If-None-Match: *`** (capability `conditionalPut`), so it writes once. A retried `PUT` whose first attempt already landed gets HTTP 412: `completeUpload` still verifies the bytes that are there, and `useUpload` treats the 412 as sent. On a fresh app-chosen key a 412 can also mean bytes nobody registered (left by an earlier system) were already at the key, and the file was not written: verification then checks those bytes against the declared type and `maxSize`, and fails the upload if they don't fit. [`adopt`](reference/jobs.md#adopt) such keys first if they are yours. It is not signed for an app-chosen key that has had any earlier object (a tombstone included), for a [`replace`](reference/uploads.md#replace) of an app-chosen key, or for server-side writes, where overwriting is the point. Browsers need `if-none-match` in the bucket's CORS `AllowedHeaders` on these providers.
- **Upload links are short-lived.** They live for the store's `uploadTtl`, not the download [`linkTtl`](reference/stores.md#storeslinkttl), so a long download lifetime doesn't lengthen the window.

## Plain links

Some clients can't send what a hardened link signs: a tool that sets its own `Content-Type`, adds headers, or sends none. `plainPut: true` on [`createUpload`](reference/uploads.md#createupload) or [`uploadLinks`](reference/uploads.md#uploadlinks) signs only `host`, on any S3 provider, so the uploader may send any headers and any `PUT` the provider takes within `uploadTtl` is accepted:

```ts
/** A plain link, for a client that can't send the headers a hardened link signs: only `host` is signed, so the type is advice. */
export const startPlainUpload = mutation({
  args: { size: v.number() },
  handler: async (
    ctx,
    { size },
  ): Promise<{ id: ObjectId; target: UploadTarget }> => {
    const owner = await ownerOf(ctx);
    return await objects.createUpload(ctx, {
      store: "uploads",
      owner,
      size,
      plainPut: true, // no contentType: verification records the stored one
    });
  },
});
```

- The target is still `kind: "put"`. Its `headers` list the declared `content-type` as advice; nothing signs it, and no `content-length` or `If-None-Match` is signed either.
- Registration runs the same checks (`maxSize`, quota, `accept`, key rules, `KEY_TAKEN`) against the declared size. Verification still requires the object to exist, to fit `maxSize` and the quota by its measured size, and, when a type was declared, to be stored with that type. The register records the measured size and ETag.
- `contentType` may be left out. Verification then records the type the provider stored and compares nothing. A store with `accept` needs a declared type (`TYPE_REFUSED`).
- The uploader can also set standard headers the provider stores (`Cache-Control`, `Content-Disposition`, `Content-Encoding`), which the register neither records nor checks. On a store served inline, a type-less plain upload takes the uploader's type (`text/html` included), so declare a type or set `accept` where that matters.
- A plain link is refused (`CAPABILITY`, naming `plainPut`) on a store with `cacheControl` or `immutable`, with a `contentDisposition`, and for an upload that needs multipart.

Use it only where the hardened link can't be used: it gives up the measures [above](#how-upload-links-are-hardened), so the residual below applies on every provider.

## What a reused upload link can still do

Verification runs once. Within `uploadTtl` after it, someone holding a single-`PUT` link can still write again where the provider lacks a measure, and nothing notices afterwards:

| Provider                        | `signedContentLength` | `conditionalPut` | Within `uploadTtl`, a reused link can                                                                                                                               |
| ------------------------------- | --------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `s3`, `r2`, `minio`             | yes                   | yes              | nothing on a fresh key; on a link that doesn't sign `If-None-Match` (an app key used before, a `replace` of an app key), swap the bytes for others of the same size |
| `b2`, `spaces`, `wasabi`, `gcs` | yes                   | no               | swap the bytes for others of the same size                                                                                                                          |
| `maxio`, `railway`, `custom`    | no                    | no               | swap the bytes, for a body of any size                                                                                                                              |
| `convex`                        | n/a                   | n/a              | nothing: a second `POST` stores a new file that no object holds, which the storage sweep deletes                                                                    |

A plain link (`plainPut`) has neither measure whatever the provider: within `uploadTtl`, before and after verification, its holder can `PUT` any bytes of any size and any `Content-Type`. Verification checks what is there once. A re-`PUT` through a used plain link also leaves the register's ETag stale, so a later copy or move of that object fails its item (the source is pinned by ETag) until the object is replaced. For clients your app can't change, read the object once soon after it is `ready`, and keep `uploadTtl` short.

`custom` stores have neither unless declared in their `capabilities` (and proven); `railway` has neither until probed. Where this matters, keep `uploadTtl` short, use a provider with both, or let the component choose the key.

A `replace` of an app-chosen key has a window of its own, whatever the provider. The object gets no new link until its new version is verified, but a link signed before the replace (or a public URL) names the same key: from the moment the `PUT` lands until verification it serves the new, unverified bytes, and a failed verification leaves the object `failed` with its old version gone ([Replacing an object](#replacing-an-object)). With component-chosen keys, links serve only verified bytes.

## Many uploads at once

[`uploadLinks`](reference/uploads.md#uploadlinks) registers many uploads to app-chosen keys and signs a `PUT` for each, in order; `completeUpload({ ids })` reports a batch. One transaction takes at most 500. From an action, a longer list is split into transactions of 500, committed one by one. A refusal the store's declaration alone decides (a missing type or size, a size, type or key the store refuses, a key named twice) is found in the whole list before any chunk is sent, so it registers nothing; one that depends on what is registered comes from the chunk that holds the item, so a failure partway (a `KEY_TAKEN` in the third chunk, say) leaves the earlier chunks registered: their objects stay `pending`, holding quota, until their `pendingTtl` runs out and the sweep completes or discards them. The [worker outputs guide](guides/worker-outputs.md) shows a worker doing this.

Each item may set its object's `expiresAt`. With `overwrite: true`, an item whose key already holds one of the owner's own `ready` objects, at a key your app chose, replaces that object instead of being refused: it keeps its id, and the provider overwrites it in place, as [`replace`](#replacing-an-object) does at an app key. Every other item registers a new upload, and a key held any other way (another owner's or tenant's object, a `pending` upload, a key the component chose) is still `KEY_TAKEN`:

```ts
/** Saves the caller's drafts by name: a name saved before is replaced, keeping its id. */
export const saveDrafts = mutation({
  args: {
    files: v.array(
      v.object({ name: v.string(), contentType: v.string(), size: v.number() }),
    ),
  },
  handler: async (
    ctx,
    { files },
  ): Promise<{ ids: ObjectId[]; targets: UploadTarget[] }> => {
    const owner = await ownerOf(ctx);
    return await objects.uploadLinks(ctx, {
      store: "uploads",
      owner,
      overwrite: true, // the caller's own ready drafts become replaces
      items: files.map(({ name, contentType, size }) => ({
        key: `drafts/${owner}/${name}`,
        contentType,
        size,
        expiresAt: Date.now() + 30 * 24 * 60 * 60_000,
      })),
    });
  },
});
```

`overwrite` is refused on an `immutable` store and with `plainPut`. An item it turns into a replace needs its `size`, and its `expiresAt` works as `replace`'s: from when the new version is verified, and left out, the object keeps the expiry it had.

## Re-signing an upload

An upload link lives for the store's [`uploadTtl`](reference/stores.md#storesuploadttl). When it runs out before the bytes are sent (a slow start, a retry after a long pause), [`uploadTarget`](reference/uploads.md#uploadtarget) gives the same upload a fresh target, for the same key, type and size, of the same kind as the first (plain, hardened, or a Convex upload URL):

```ts
/** A fresh link for the caller's upload whose link expired before the bytes were sent. */
export const refreshUploadLink = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<UploadTarget> => {
    const owner = await ownerOf(ctx); // another owner's upload is NOT_FOUND
    return await objects.uploadTarget(ctx, { id: id as ObjectId, owner });
  },
});
```

Only an upload that is `pending` and not yet reported gets one; a multipart upload doesn't (start a new one). The upload's `pendingTtl` is pushed back so the sweep waits for the new link; once `pendingTtl` from the upload's creation has passed, it is refused (`NOT_READY`), so a re-signed upload is never held open much past it. If the first `PUT` did land, a hardened link to a fresh key answers HTTP 412 to a second one: report the upload with `completeUpload` instead.

## Replacing an object

`replace` starts a new version of a `ready` object and returns where it goes; report it with `completeUpload({ id })` as for an upload. The object keeps its id, and runs `onUploaded` with `replaced: true` once the new version is verified:

```ts
/** Starts a new version of the caller's file; finish it with `finishUpload`. Its id stays the same. */
export const startReplace = mutation({
  args: { id: v.string(), contentType: v.string(), size: v.number() },
  handler: async (
    ctx,
    { id, contentType, size },
  ): Promise<{ id: ObjectId; target: UploadTarget }> => {
    await requireMine(ctx, id);
    return await objects.replace(ctx, id as ObjectId, { contentType, size });
  },
});
```

What happens if the new version fails verification depends on who chose the key:

- **A key the component chose:** the new version goes to a fresh key, and the old key is deleted only once the new version is verified. Until then every link serves the verified old version, and a failed replace leaves the old version intact and serving.
- **A key your app chose:** the provider overwrites the object in place, so the object is `replacing` until the new version is verified, and it gets no new link meanwhile: `downloadUrl`, `downloadUrls`, `publicUrl` and the server-side `read` and `head` return `null` for it until verification passes, when links resume. A link signed before the replace is still valid until it expires, though, and it names that one key: once the uploader's `PUT` lands, it serves the new bytes **before they are verified**. A public URL handed out earlier does the same. If verification then fails, the object becomes `failed` and its previous version is gone: it was overwritten by the bytes that failed. If nothing was written (the replace was never uploaded, or failed before its `PUT`), the object is `ready` again on its previous version, and links resume. A replace left to the sweep (never reported with `completeUpload`, or a multipart join whose outcome is unknown) stays `replacing`, with no links, until the sweep settles it: after the store's `pendingTtl`, and for up to a day more while the provider keeps failing.

An app that must never serve unverified bytes, through any link, should let the component choose the keys of objects it replaces.

An `immutable` store refuses `replace` (`IMMUTABLE`), and so does an object whose replacement is being verified (`NOT_READY`). A replace that hasn't been reported is superseded by the next one. Until the new version is verified the quota holds the larger of the old and new sizes, plus each superseded replacement's size until its upload link expires; a fifth superseding replace while four such links are live throws `QUOTA`.

A replace keeps the object's expiry unless it passes a new `expiresAt`; a store's [`expireAfter`](reference/stores.md#storesexpireafter) applies at the first upload only ([Housekeeping](housekeeping.md#expiry)).

## Headers stored with the object

A store's [`cacheControl`](reference/stores.md#storescachecontrol) is signed into every upload link and written with server-side writes, so the object carries it (useful behind a CDN). An upload may also set the object's own `contentDisposition`, which every download then carries. Both need the provider to keep headers on the object (`storedHeaders`): MaxIO and Convex storage don't, so a `cacheControl` store on MaxIO is refused when [`Objects`](reference/objects-client.md#objects) is constructed, and a `contentDisposition` there throws `CAPABILITY`.
