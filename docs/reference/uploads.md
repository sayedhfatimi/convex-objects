# Uploads

Register uploads, hand the uploader a signed target, report the bytes sent, and replace an object with a new version. Every method here is on `Objects`; construct it as described in [Objects client](objects-client.md#objects). Types are in [Types](types.md).

An upload has two calls around the bytes. `createUpload` (or `uploadLinks`, or `replace`) registers it and returns a target; the browser or worker sends the bytes straight to the provider; `completeUpload` reports them sent, and the component verifies what arrived before the object is `ready`.

## `createUpload`

```ts
createUpload(ctx: MutationCtx | ActionCtx, input: CreateUploadInput): Promise<{ id: ObjectId; target: UploadTarget }>;
```

Register one upload as `pending` and return where its bytes go. It works from a mutation or an action; a multipart upload starts only from an action.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `input` ([`CreateUploadInput`](types.md#createuploadinput)), required. Its fields:
  - `store` (`string`), required. A store name from the [`stores`](objects-client.md#stores) option.
  - `owner` (`string`), required. Whom the object belongs to, from your app's own authorisation, never from client arguments. Quotas count per owner.
  - `tenant` (`string`), optional. The object's tenant. Without it the object has none.
  - `contentType` (`string`), optional. Required unless `plainPut` is `true`. The declared type, of the form `type/subtype`. The store's [`accept`](stores.md#storesaccept) must take it, and the bytes must be stored with it. Left out with `plainPut`, nothing is compared: verification records the type the provider stored (none if it reports none), and a store with `accept` refuses the upload.
  - `size` (`number`), required. The declared size in bytes, a whole number. Checked against [`maxSize`](stores.md#storesmaxsize) and the quota now, and against the real size at verification.
  - `key` (`string`), optional. A key your app chooses, under the store's [`keyPrefix`](stores.md#storeskeyprefix). Without it the component chooses: `keyPrefix` followed by the object's id on an S3 store, the storage id on Convex storage.
  - `metadata` (`Record<string, unknown>`), optional. Your own data, kept in the register only.
  - `expiresAt` (`number`), optional. When the object is deleted, in epoch milliseconds. Wins over the store's [`expireAfter`](stores.md#storesexpireafter).
  - `contentDisposition` (`string`), optional. The object's own `Content-Disposition`, which every download then carries. Needs `storedHeaders`.
  - `plainPut` (`boolean`), optional. Sign a plain link: only `host` is signed, so the uploader may send any headers (no `content-type`, `content-length` or `If-None-Match` is required), and the target's `headers` list the `content-type` as advice. Default `false`. A re-`PUT` through a used plain link leaves the register's ETag stale, so a later copy or move of that object fails its item until the object is replaced. A store with `cacheControl`, an `immutable` store, a `contentDisposition` and an upload that needs multipart are refused. Convex storage takes it and returns its upload URL as usual.

**Returns:** `Promise<{ id: ObjectId; target: UploadTarget }>`: the new object's id ([`ObjectId`](types.md#objectid)) and where its bytes go ([`UploadTarget`](types.md#uploadtarget)).

**Errors:** nothing is registered when the call throws.

- `unknown store "`: `store` is not declared. The code is `NOT_FOUND`.
- `size must be a whole number of bytes, got`: `size` is negative or not a whole number. A plain `Error`.
- `expiresAt must be a finite time`: `expiresAt` is `NaN` or infinite. A plain `Error`; the message reads `expiresAt must be a finite time (ms since the epoch), got <value>`.
- `is not a content type`: `contentType` is not of the form `type/subtype`. The code is `TYPE_REFUSED`.
- `a content type is at most`: `contentType`, parameters included, is longer than 255 characters. The code is `TYPE_REFUSED`; the message reads `a content type is at most 255 characters, got <n>`. The same bound applies wherever a content type is declared: `uploadLinks`, `replace`, `put`, `createFromUrl` and `updateMetadata`.
- `" does not accept`: the store's `accept` doesn't take the type. The code is `TYPE_REFUSED`; the message reads `store "<store>" does not accept <type> (accepts <list>)`.
- `bytes is over store "`: `size` is over a limit. The code is `TOO_LARGE`; the message reads `<size> bytes is over store "<store>"'s limit of <maxSize>`, or names the provider's `single-upload limit` (Convex storage) or `multipart limit` (10,000 parts of the largest part size).
- `invalid key:`: `key` breaks a key rule (empty, not well-formed Unicode (a lone surrogate), longer than 1024 bytes, a control character, a backslash, an empty, `.` or `..` segment), or is not under the store's `keyPrefix`. The code is `KEY_INVALID`.
- `is already registered in store`: `key` is taken in the store, by any tenant. The code is `KEY_TAKEN`; the message reads `key "<key>" is already registered in store "<store>"`.
- `contentType is required unless plainPut`: `contentType` is missing and `plainPut` is not `true`. A plain `Error`.
- `an upload needs a declared content type`: `plainPut` with no `contentType` on a store with `accept`. The code is `TYPE_REFUSED`.
- `is not supported by this store`: the store's provider lacks a capability the call needs. The code is `CAPABILITY`, with `data.capability` naming it: `appKeys` for a `key` on Convex storage, `storedHeaders` for a `contentDisposition` on MaxIO or Convex storage, `multipart` for a size past the single-`PUT` limit on a provider without multipart, `plainPut` (the message ends `(plainPut)`) for `plainPut` on a store with `cacheControl` or `immutable`, with a `contentDisposition` (on Convex storage that is `storedHeaders`), or for a `size` that needs a multipart upload (at or past the `multipartThreshold` on a store with multipart, or past the provider's single-`PUT` limit), from a mutation or an action alike.
- `multipart uploads start from an action`: from a mutation, `size` is at or past the store's `multipartThreshold` or the provider's single-`PUT` limit. The code is `CAPABILITY`, with `data.capability` `multipart`.
- `'s quota of`: the upload would take the owner or the tenant over a [`quota`](stores.md#storesquota). The code is `QUOTA`; the message reads `the owner's quota of <n> objects in store "<store>" is used up`, or `the tenant's quota of <bytes> bytes in store "<store>" would be exceeded`.
- `credentials callback failed`: your [`credentials`](hooks.md#credentials) query threw. The code is `CREDENTIALS`.
- `credentials callback returned none for store "`: your query returned `null` for an S3 store. The code is `CREDENTIALS`.
- `credentials callback returned no usable credentials for store "`: your query returned something other than [`S3Credentials`](types.md#s3credentials). The code is `CREDENTIALS`.
- `is required for provider`: neither the store nor the credentials name a bucket. A plain `Error`; the message reads `store <store>: bucket is required for provider <provider>`.

From an action, a multipart upload calls the provider to start it. If the provider refuses, the call throws its error (`PROVIDER`, scrubbed of credentials), and the object is `failed` with its quota released.

**Behaviour:**

- The target is a signed `PUT` (`kind: "put"`: send the bytes to `url` with every header in `headers`), a signed URL per part (`kind: "multipart"`: send each `partSize` slice to its URL and keep each reply's `ETag`), or a Convex upload URL (`kind: "convex"`: `POST` the file and keep the `storageId` it answers). [`uploadTo`](react.md#uploadto) sends any of them.
- Upload links live for the store's [`uploadTtl`](stores.md#storesuploadttl) (15 minutes by default), counted from this call, whatever `linkTtl` is.
- With `plainPut` the checks that run at registration and verification are the same (size, quota, `accept`, key rules, `KEY_TAKEN`, the stored size and type); only what the link signs changes.
- Where the provider can, the declared size is signed as `content-length` (`signedContentLength`), and a link to a key no object has ever held signs `If-None-Match: *` (`conditionalPut`), so it writes once.
- The object is `pending` and holds its declared size in the quota until it is verified, fails, or its [`pendingTtl`](stores.md#storespendingttl) runs out and the sweep settles it.
- Keys: `KEY_TAKEN` is per store across tenants, because tenants sharing a bucket would otherwise overwrite one object; prefix app keys with the tenant. A key stays taken while the provider may still be owed a delete for it (after a failed upload or a delete, up to `uploadTtl` after its last link was signed), and on an [`immutable`](stores.md#storesimmutable) store for good.
- Multipart, from an action: the object is registered first, then the provider's upload is started and every part signed, each part link for `uploadTtl`. Report it with its parts' ETags; the bucket's CORS rule must expose `ETag` for a browser to read them.

**Example:**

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
```

**See also:** [`completeUpload`](#completeupload), [`useUpload`](react.md#useupload), [Uploads](../uploads.md), [Video uploads](../guides/video-uploads.md).

## `uploadLinks`

```ts
uploadLinks(ctx: MutationCtx | ActionCtx, input: UploadLinksInput): Promise<{ ids: ObjectId[]; targets: UploadTarget[] }>;
```

Register many uploads to keys your app chooses, and sign a `PUT` for each, in order. It works from a mutation (at most 500 items) or an action (any number, in transactions of 500).

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `input` ([`UploadLinksInput`](types.md#uploadlinksinput)), required. Its fields:
  - `store` (`string`), required. A store name from the `stores` option.
  - `owner` (`string`), required. Every object's owner, from your app's own authorisation.
  - `tenant` (`string`), optional. Every object's tenant.
  - `plainPut` (`boolean`), optional. Sign every link plain, as [`createUpload`](#createupload)'s `plainPut` does. Default `false`.
  - `items` (`{ key: string; contentType?: string; size?: number; expiresAt?: number }[]`), required. One per upload; `contentType` may be left out only with `plainPut: true` (see [`UploadLinksInput`](types.md#uploadlinksinput)):
    - `key` (`string`), required. A key under the store's `keyPrefix`.
    - `contentType` (`string`), optional. Required unless `plainPut` is `true`. The declared type; see [`createUpload`](#createupload).
    - `size` (`number`), optional. The declared size in bytes. Required on a store with a quota, and for an item `overwrite` turns into a replace.
    - `expiresAt` (`number`), optional. When the object is deleted, in epoch milliseconds, as `createUpload`'s `expiresAt`. For an item `overwrite` turns into a replace, as [`replace`](#replace)'s `expiresAt`: from when the new version is verified, and left out, the object keeps the expiry it had.
  - `overwrite` (`boolean`), optional. Replace what an item's key already holds, when it is your own: an item whose key (for `tenant`) holds a `ready` object of the same `owner`, at a key your app chose, becomes a [`replace`](#replace) of that object, which keeps its id. Every other item registers a new upload, as without it. Default `false`. Refused on an `immutable` store and with `plainPut`.

**Returns:** `Promise<{ ids: ObjectId[]; targets: UploadTarget[] }>`: an id and a `kind: "put"` target for each item, in the order of `items`. An item `overwrite` replaced has the existing object's id.

**Errors:** as [`createUpload`](#createupload), per item, and these:

- `createBatch takes at most`: from a mutation, `items` has more than 500 entries. A plain `Error`; call it from an action to split a longer list.
- `is not supported by this store`: the store is on Convex storage, which has no `appKeys`. The code is `CAPABILITY`; the message reads `app-chosen keys is not supported by this store (appKeys)`.
- `has a quota, so every item needs a size`: an item has no `size` on a store with a quota. The code is `QUOTA`.
- `multipart uploads start from an action`: an item is at or past the store's `multipartThreshold`. The code is `CAPABILITY`, from a mutation or an action alike: every item must fit one `PUT`. Use `createUpload` from an action for larger files.
- `is not supported by this store`: with `plainPut`, an item at or past the `multipartThreshold` on a store with multipart, or past the provider's single-`PUT` limit. The code is `CAPABILITY`; the message names `plainPut`.
- `named twice in this batch`: two items name the same key. The code is `KEY_TAKEN`; the message reads `key "<key>" is already registered in store "<store>" (named twice in this batch)`.
- `uploadLinks can't overwrite its objects`: `overwrite` on an [`immutable`](stores.md#storesimmutable) store. The code is `IMMUTABLE`.
- `overwrite and plainPut can't be combined`: both were passed. A plain `Error`.
- `expiresAt must be a finite time`: an item's `expiresAt` is `NaN` or infinite. A plain `Error`; the message reads `expiresAt must be a finite time (ms since the epoch), got <value>`. Nothing is registered, also across the transactions an action splits a long list into.
- `overwrites an object, so it needs its size`: with `overwrite`, an item that replaces an object has no `size`. A plain `Error`, checked before the quota's rule that every item needs a size.
- `a content type change is in progress`: with `overwrite`, an item's object has a type change through [`updateMetadata`](register.md#updatemetadata) still queued or running. The code is `NOT_READY`.

**Behaviour:**

- One transaction takes at most 500 items: the quota is reserved for all the new ones at once, and their links share one signing. Every refusal the store's declaration alone decides comes before anything registered is read, in this order: the store's own refusals; every item's `expiresAt`; a key named twice; then for each item in turn, a missing `size` on a store with a quota, a missing `contentType` (without `plainPut`), its `size` (a whole number, within `maxSize`), with `plainPut` whether a plain link can take it, and whether it fits one `PUT`; then for each item in turn, its type against `accept` (or, with no type, a store with `accept`) and its key against the key rules and the store's `keyPrefix`. With `overwrite`, only a missing `contentType` is among them: whether an item replaces an object depends on what is registered, and a replace is checked under the store declaration its object was registered with.
- From an action, a longer list is split into transactions of 500, committed one by one. The whole list is checked against those refusals, in that order, before any chunk is sent, so one of them registers nothing. A coded refusal (`ObjectsError`) has the same code and message as the list would get in one transaction; a plain `Error` (a missing `contentType`, a `size` that isn't a whole number) is thrown by your action itself, so on a deployment it isn't wrapped as the same refusal coming from a chunk's mutation is. A refusal that depends on what is registered (a key taken, the quota used up, an overwritten item's size or state, and with `overwrite` a new item's own rules) still comes from the chunk that holds the item, so a failure partway (a `KEY_TAKEN` in the third chunk, say) leaves the earlier chunks registered: their objects stay `pending`, holding quota, until their `pendingTtl` runs out and the sweep completes or discards them; objects `overwrite` replaced stay `replacing` until then.
- Each new item's link is hardened as `createUpload`'s is; a replaced item's is signed as [`replace`](#replace)'s is at a key your app chose (never `If-None-Match`), under the store declaration the object was registered with. Every link lives for the store's `uploadTtl`.
- Report the batch with `completeUpload({ ids })`.
- With `overwrite`, a replaced item works as [`replace`](#replace) does at an app-chosen key: the provider overwrites in place, the object is `replacing` and gets no link until the new version is verified, and the quota holds the larger of the old and new sizes meanwhile. A new item is counted in the quota as without `overwrite`, and a replaced one is not counted again.
- An item `overwrite` turned into a replace is re-signed by calling [`replace`](#replace) on its id, not [`uploadTarget`](#uploadtarget); calling `uploadLinks` again for its key is `KEY_TAKEN` while the replacement is open.
- With `overwrite`, a key still taken by anything other than your own `ready` object is `KEY_TAKEN` as before: another owner's or another tenant's object, one that is not `ready` (a `pending` upload of your own included), or one at a key the component chose. So is a key that two items of the batch name.

**Example:**

```ts
export const outputLinks = action({
  args: {
    run: v.string(),
    files: v.array(
      v.object({ name: v.string(), contentType: v.string(), size: v.number() }),
    ),
  },
  handler: async (
    ctx,
    { run, files },
  ): Promise<{ ids: ObjectId[]; targets: UploadTarget[] }> => {
    const worker = await ctx.runQuery(
      internal.guides.workerOutputs.callingWorker,
    );
    return await objects.uploadLinks(ctx, {
      store: "outputs",
      owner: worker,
      items: files.map(({ name, contentType, size }) => ({
        key: `runs/${worker}/${run}/${name}`,
        contentType,
        size,
      })),
    });
  },
});
```

**See also:** [`completeUpload`](#completeupload), [Many uploads at once](../uploads.md#many-uploads-at-once), [Worker outputs](../guides/worker-outputs.md).

## `uploadTarget`

```ts
uploadTarget(ctx: MutationCtx | ActionCtx, input: UploadTargetInput): Promise<UploadTarget>;
```

Re-sign an open upload: a fresh target for an upload whose link has expired, or is about to, before its bytes were sent. It works from a mutation or an action.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `input` ([`UploadTargetInput`](types.md#uploadtargetinput)), required. Its fields:
  - `id` ([`ObjectId`](types.md#objectid)), required. The upload, as [`createUpload`](#createupload) or [`uploadLinks`](#uploadlinks) returned it.
  - `owner` (`string`), required. The upload's owner, from your app's own authorisation. Another owner's upload is not found.
  - `tenant` (`string`), optional. The upload's tenant, matched exactly. Without it, only an upload without a tenant is found.

**Returns:** `Promise<UploadTarget>`: a fresh [`UploadTarget`](types.md#uploadtarget) for the same key, declared type and declared size, of the same kind as the first: a plain link if the upload was created with `plainPut`, a hardened link otherwise, or a new upload URL on Convex storage.

**Errors:**

- `of this owner and tenant`: `id` names no upload of this `owner` and `tenant`: unknown, or another owner's or tenant's. The code is `NOT_FOUND`; the message reads `no upload with id <id> of this owner and tenant`.
- `only a pending upload can be re-signed`: the object is not `pending` (it is `ready`, `failed` or deleted, or a replacement of it is open). The code is `NOT_READY`.
- `only an upload can be re-signed`: the object was not made by an upload link: a copy's or a move's destination, a [`put`](server-side.md#put) or a [`createFromUrl`](jobs.md#createfromurl). The code is `NOT_READY`.
- `is past its pendingTtl`: the upload was created longer ago than its store's [`pendingTtl`](stores.md#storespendingttl). The code is `NOT_READY`; the message reads `upload <id> is past its pendingTtl: start a new upload`.
- `has been reported: it is being verified`: [`completeUpload`](#completeupload) was called for it, or the sweep took it up. The code is `NOT_READY`.
- `is not supported by this store`: the upload is multipart. The code is `CAPABILITY`, with `data.capability` `multipart`; the message reads `re-signing a multipart upload is not supported by this store (multipart)`. Start a new upload instead.
- `credentials callback failed`: your [`credentials`](hooks.md#credentials) query threw. The code is `CREDENTIALS`.

**Behaviour:**

- Only an upload that is `pending` and not yet reported to [`completeUpload`](#completeupload) gets a new target. A copy's or a move's destination, a replacement (an item [`uploadLinks`](#uploadlinks) turned into one with `overwrite` included) and a multipart upload do not. Re-sign a replacement not yet reported by calling [`replace`](#replace) again: it supersedes the first.
- A `plainPut` upload created before 0.3.0 has no record that its link was plain, so it is re-signed hardened.
- A new S3 link lives for the store's [`uploadTtl`](stores.md#storesuploadttl) from this call. The upload's [`pendingTtl`](stores.md#storespendingttl) is pushed back so it ends no sooner than `uploadTtl` from this call, and the sweep waits for the new link as for the first. Each call pushes it back again, but no call re-signs once `pendingTtl` from the upload's creation has passed (`NOT_READY`), so an upload is never held open much past it. A Convex upload URL lives as long as Convex lets it, which may outlast `uploadTtl`: report the upload before its pushed-back `pendingTtl` ends, or the sweep discards it.
- The link is signed with the store declaration and credentials the upload was created under, and its headers are the first link's: the declared `content-type` (and `content-disposition`) and the declared size as `content-length`. It signs `If-None-Match: *` (`conditionalPut`) when the key is the component's, or no other object has been registered at it: as the first link did, unless an earlier object's row at the key has been purged since.
- If the first `PUT` did land, a hardened re-signed link that signs `If-None-Match: *` answers HTTP 412 to a second one. Call `completeUpload` instead: the bytes that are there are verified.
- It re-signs only for the `owner` and `tenant` you pass: take them from `ctx.auth`, never from the caller's arguments.

**Example:**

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

**See also:** [`createUpload`](#createupload), [`completeUpload`](#completeupload), [Re-signing an upload](../uploads.md#re-signing-an-upload).

## `completeUpload`

```ts
completeUpload(ctx: MutationCtx | ActionCtx, input: CompleteUploadInput): Promise<void>;
```

Report uploads sent, so the component verifies them. It works from a mutation (at most 500 ids) or an action (any number, in transactions of 500), and returns once the verification is queued, not once it is done.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `input` ([`CompleteUploadInput`](types.md#completeuploadinput)), required. Either one upload by `id`, with its `parts` or `storageId`, or many by `ids`:
  - `id` ([`ObjectId`](types.md#objectid)), optional. One upload, or a replacement, to report.
  - `parts` (`{ partNumber: number; etag: string }[]`), optional. With `id`, for a multipart upload: each part's number and the `ETag` its `PUT` answered. Required for a multipart upload, refused for any other.
  - `storageId` (`string`), optional. With `id`, for Convex storage (a `convex` or `app` store): the `storageId` the upload URL answered. Required there, refused on an S3 store.
  - `ids` (`ObjectId[]`), optional. Many single-`PUT` uploads, such as a worker's batch from `uploadLinks`.

**Returns:** `Promise<void>`. Read the outcome with [`get`](register.md#get): the object becomes `ready` or `failed`.

**Errors:**

- `completeUpload takes at most`: from a mutation, `ids` has more than 500 entries. A plain `Error`; call it from an action to split a longer list.
- `no pending upload or replacement with id`: an id names no object awaiting an upload: unknown, already verified, failed or deleted, or an object a server-side `put`, a copy or move, or a `createFromUrl` is writing. The code is `NOT_FOUND`. An object a `restoreFromUrl` is rewriting is left alone instead: the call returns, does nothing for it and takes no file.
- `is multipart: complete it with its parts`: a multipart upload was reported without `parts`. A plain `Error`.
- `is not multipart: it takes no parts`: `parts` was given for a single-`PUT` upload. A plain `Error`.
- `complete it with its storageId`: an upload to a Convex store was reported without `storageId`. A plain `Error`.
- `a storageId is only for Convex stores`: `storageId` was given for an upload to an S3 store. A plain `Error`.
- `no Convex file with id`: on a `convex` store, `storageId` names no file of the component. The code is `NOT_FOUND`.
- `no file with id `: on an `app` store, `storageId` names no file in your app's storage. The code is `NOT_FOUND`; the message reads `no file with id <storageId> in the app's storage`.
- `was stored before upload`: the file was stored before the upload was created, so it can't be this upload's. The code is `KEY_INVALID`.
- `is already registered in store`: on a `convex` store, another object, in any `convex` store, already holds the file. The code is `KEY_TAKEN`.
- `is already registered in an app store`: on an `app` store, another object, in any `app` store, already holds the file, or the store is [`immutable`](stores.md#storesimmutable) and an object of it held the file before (its tombstone is still kept). The code is `KEY_TAKEN`.

**Behaviour:**

- An id already reported is skipped, not queued again, so a worker's retry is harmless.
- For each upload the component joins a multipart upload's parts at the provider, then checks the object: it must exist, fit the store's `maxSize`, be stored with the declared type, and its real size must still fit the quota. It then becomes `ready` with its real size and ETag, and [`onUploaded`](hooks.md#onuploaded) runs. Otherwise its bytes are deleted from the provider, and it becomes `failed` with the reason in `failure`, its quota released. Its key is free again once its cleanup has run, which is once its upload link has expired unless the provider delete keeps failing; on an [`immutable`](stores.md#storesimmutable) store it stays taken.
- A `PUT` retried after its first attempt landed gets HTTP 412 where the link signed `If-None-Match: *`; report the upload anyway, and the bytes that are there are verified.
- An upload nobody reports is settled by the sweep when its `pendingTtl` runs out, with `completedBy: "sweep"` in the hook's event.
- On an `app` store the file is your app's, and its storage id came from the caller: an upload or replacement that fails verification keeps its file, and its `failure` ends `; the file <storageId> was left in the app's storage`. A delete or expiry of the object before its verification leaves the file too ([What the component deletes in your storage](../get-started/app-storage.md#what-the-component-deletes-in-your-storage)).

> **Warning: on an `app` store, `storageId` can claim any newer file.** The checks above (the file exists, was stored after the upload was created, and no object holds it) are all the component can see. Your app's storage also holds files your other code stored, so a caller who completes their own upload with the id of a newer file that no object holds claims that file, and may later delete it. Where your own code stored the file, call [`register`](register.md#register) instead, with the id `ctx.storage.store` returned.

**Example:**

```ts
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

**See also:** [`createUpload`](#createupload), [`uploadTo`](react.md#uploadto), [How an upload works](../uploads.md#how-an-upload-works).

## `replace`

```ts
replace(ctx: MutationCtx | ActionCtx, ref: ObjectRef, input: ReplaceInput): Promise<{ id: ObjectId; target: UploadTarget }>;
```

Start a new version of a `ready` object, keeping its id, and return where the new version goes; report it with `completeUpload({ id })` (on Convex storage with its `storageId`, multipart with its `parts`). It works from a mutation or an action; a multipart replacement starts only from an action.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `ref` ([`ObjectRef`](types.md#objectref)), required. The object to replace, by id or `{ store, key, tenant? }`.
- `input` ([`ReplaceInput`](types.md#replaceinput)), required. Its fields:
  - `contentType` (`string`), required. The new version's type, which the store must accept.
  - `size` (`number`), required. The new version's declared size in bytes, verified as on upload.
  - `expiresAt` (`number`), optional. A new expiry, in epoch milliseconds, from when the new version is verified. Without it the object keeps the expiry it had, or none.

**Returns:** `Promise<{ id: ObjectId; target: UploadTarget }>`: the object's own id, and where the new version goes, as for [`createUpload`](#createupload).

**Errors:**

- `no object at`: `ref` names no registered object. The code is `NOT_FOUND`.
- `is immutable: its objects can't be replaced`: the object's store is [`immutable`](stores.md#storesimmutable). The code is `IMMUTABLE`.
- `only a ready object can be replaced`: the object is not `ready` (nor `replacing`). The code is `NOT_READY`; the message reads `object <id> is <status>: only a ready object can be replaced`.
- `is verifying its replacement`: an earlier replacement was reported and is being verified. The code is `NOT_READY`.
- `the previous replacement is still being checked; retry later`: an earlier replacement's verification ran out of retries, and the sweep has yet to settle it. The code is `NOT_READY`.
- `a content type change is in progress`: a type change through [`updateMetadata`](register.md#updatemetadata) is still queued or running. The code is `NOT_READY`.
- `has too many replacements in flight; retry after the upload link expires`: four superseded replacements still have live upload links. The code is `QUOTA`.
- `size must be a whole number of bytes, got`: as for `createUpload`. A plain `Error`.
- `expiresAt must be a finite time`: as for `createUpload`. A plain `Error`.
- `bytes is over store "`: the new version is over the store's `maxSize` or the provider's limit. The code is `TOO_LARGE`.
- `is not a content type`: as for `createUpload`. The code is `TYPE_REFUSED`.
- `" does not accept`: the store's `accept` doesn't take the new type. The code is `TYPE_REFUSED`.
- `multipart uploads start from an action`: from a mutation, the new version is at or past the store's `multipartThreshold`. The code is `CAPABILITY`.
- `'s quota of`: the larger size would take the owner or the tenant over a quota. The code is `QUOTA`.
- `credentials callback failed`: your `credentials` query threw, or the other credentials errors of `createUpload`. The code is `CREDENTIALS`.

**Behaviour:**

What links serve until the new version is verified depends on who chose the object's key:

- **A key the component chose** (and every Convex-storage object): the new version goes to a fresh key (a new file on Convex storage). The object stays `ready` and every link keeps serving the verified old version. Once the new version is verified the object moves to it and the old key is deleted; a failed replace leaves the old version intact and serving.
- **A key your app chose:** the provider overwrites the object in place, and the object is `replacing` until the new version is verified. A `replacing` object gets no link: [`downloadUrl`](downloads.md#downloadurl), [`downloadUrls`](downloads.md#downloadurls), [`publicUrl`](downloads.md#publicurl) and the server-side [`read`](server-side.md#read) and [`head`](server-side.md#head) return `null` for it until verification passes, and then links resume. A link signed before the replace stays valid until it expires and names that one key, so once the uploader's `PUT` lands it serves the new bytes **before they are verified**; so does a public URL handed out earlier. If verification fails, the object becomes `failed` and its previous version is gone, overwritten by the bytes that failed; if nothing was written (the replace was never uploaded, or failed before its `PUT`), the object is `ready` again on its previous version, and links resume. A replace left to the sweep (never reported with `completeUpload`, or a multipart join whose outcome is unknown) stays `replacing`, with no links, until the sweep settles it: after the store's `pendingTtl`, and for up to a day more while the provider keeps failing.

An app that must never serve unverified bytes, through any link, should let the component choose the keys of objects it replaces.

- Once verified, the object takes the new size, ETag and type, and [`onUploaded`](hooks.md#onuploaded) runs with `replaced: true`.
- A replace not yet reported is superseded by the next one (to a new fresh key for a component key). The quota holds the larger of the old and new sizes until the new one is verified, plus each superseded replacement's size until its upload link expires.
- A link to a fresh key signs `If-None-Match: *` where the provider honours it; a replace of an app-chosen key never does, since overwriting is the point.
- The object keeps its own `Content-Disposition`, if it was uploaded with one, and its expiry unless `expiresAt` is passed: the store's `expireAfter` applies at the first upload only.

**Example:**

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

**See also:** [`completeUpload`](#completeupload), [`put`](server-side.md#put), [Replacing an object](../uploads.md#replacing-an-object).
