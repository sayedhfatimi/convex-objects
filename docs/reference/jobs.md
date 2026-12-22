# Jobs

Copy and move objects between stores, transfer an object to or from a URL, register what is already in a bucket, find drift, and watch the jobs that do this work. Every method here is on `Objects`; construct it as described in [Objects client](objects-client.md#objects). Types are in [Types](types.md).

A job is a row in the component with a status (`running`, `done` or `failed`), progress counters and one item per object. `copy`, `move`, `adopt`, `reconcile` and [`deletePrefix`](server-side.md#deleteprefix) start a job that runs in the background and return its id at once. `copyToUrl`, `restoreFromUrl` and `createFromUrl` run inline in the calling action and return once done; they keep a job row too. A job id says nothing about who started it: keep that in your own table, and check it before reporting progress.

## `copy`

```ts
copy(ctx: MutationCtx | ActionCtx, input: CopyInput): Promise<string>;
```

Start copying one object, or every registered object under a prefix, to a store, as a job. It works from a mutation or an action, and returns the job's id.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `input` ([`CopyInput`](types.md#copyinput)), required. Its fields:
  - `from` (`ObjectRef | { store: string; prefix: string; tenant?: string }`), required. One object, by id or `{ store, key, tenant? }`, or every registered object under `prefix` in `store` whose tenant is `tenant`. Without `tenant`, a prefix copy takes only objects without a tenant, as lookups by key see them; another tenant's objects under the prefix are left alone.
  - `to` (`{ store: string; keyPrefix?: string; key?: string; contentType?: string }`), required. Where the copies go:
    - `store` (`string`), required. The destination store, which may be the source's.
    - `keyPrefix` (`string`), optional. Put in front of each source key to make the copy's key (a prefix copy swaps `prefix` for it). It must be under the destination's `keyPrefix`, and needs `appKeys`. Without it, or `key`, the destination chooses each key.
    - `key` (`string`), optional. The copy's exact key, for a one-object `from` only, and not with `keyPrefix`. It follows the key rules of [`createUpload`](uploads.md#createupload), must be under the destination's `keyPrefix`, needs `appKeys`, and must not be registered in the destination store by any tenant, the source's own key included. The copy is registered at the call, so a key taken or a quota used up throws here and no job starts.
    - `contentType` (`string`), optional. The copy's content type, for a one-object `from` only, with or without `key`. It must be `type/subtype`, at most 255 characters, and taken by the destination's `accept`. Defaults to the source's type. A copy with `key` of a source that has no type has none either; into a store with `accept` or `cacheControl`, or for a source with its own `Content-Disposition`, such a copy needs `contentType`. Without `key`, a source with no type is copied as `application/octet-stream`.
  - `owner` (`string`), optional. The copies' owner. Defaults to each source's owner.

**Returns:** `Promise<string>`: the job's id. Watch it with [`job`](#job) and [`jobItems`](#jobitems).

**Errors:** the job is not started when the call throws.

- `unknown store "`: the destination (or a prefix copy's source store) is not declared. The code is `NOT_FOUND`.
- `pass to.key or to.keyPrefix, not both`: both were given. A plain `Error`.
- `to.key and to.contentType are for a one-object`: either was given with a prefix `from`. A plain `Error`; the message reads `to.key and to.contentType are for a one-object copy, not a prefix copy` (`move` for a move).
- `is not supported by this store`: `to.keyPrefix` or `to.key` on a destination without `appKeys` (Convex storage). The code is `CAPABILITY`; the message reads `copying to a chosen key prefix is not supported by this store (appKeys)`, or `copying to a chosen key …` for `to.key`. For one object, also `storedHeaders` when it has its own `Content-Disposition` and the destination drops it (`copying an object's own Content-Disposition …`), and `multipart` when it is past the single-upload limit of a destination without multipart (`copying <size> bytes into store "<store>" …`). For a move each reads `moving` in place of `copying`.
- `invalid prefix: not well-formed`: a prefix `from`'s `prefix` holds a lone surrogate (it is not well-formed Unicode), which no key may hold. Any other prefix may be copied, `""` included. The code is `KEY_INVALID`.
- `takes only the empty prefix, every object`: a prefix `from` in an `app` store whose `prefix` is not `""`: storage ids have no prefixes. The code is `KEY_INVALID`; the message reads `invalid prefix: store "<store>" is on the app's storage, which has no key prefixes: a prefix copy takes only the empty prefix, every object` (`move` for a move).
- `invalid key prefix: not well-formed`: `to.keyPrefix` holds a lone surrogate. The code is `KEY_INVALID`.
- `invalid key prefix: "`: `to.keyPrefix` is not under the destination's `keyPrefix`. The code is `KEY_INVALID`.
- `invalid key:`: `to.key` breaks a key rule, or is not under the destination's `keyPrefix`. The code is `KEY_INVALID`.
- `is already registered in store`: `to.key` is taken in the destination store, by any tenant or by the source itself. The code is `KEY_TAKEN`.
- `the destination keys would fall under the source prefix "`: a prefix copy within one store whose copies' keys would be read again as sources. A plain `Error`.
- `no object at`: a one-object `from` names no registered object. The code is `NOT_FOUND`.
- `only a ready object can be transferred`: a one-object `from` is not `ready`. The code is `NOT_READY`.
- `is being replaced`: with `to.key`, the object has a replacement open. The code is `NOT_READY`.
- `a content type change is in progress`: with `to.key`, a type change through [`updateMetadata`](register.md#updatemetadata) is still queued or running. The code is `NOT_READY`.
- `bytes is over store "`: a one-object `from` is over the destination's `maxSize`. The code is `TOO_LARGE`.
- `" does not accept`: the destination's `accept` doesn't take a one-object `from`'s type, or `to.contentType`. The code is `TYPE_REFUSED`.
- `is not a content type`: `to.contentType` is not of the form `type/subtype`. The code is `TYPE_REFUSED`.
- `a content type is at most`: `to.contentType` is longer than 255 characters. The code is `TYPE_REFUSED`.
- `has no content type: pass to.contentType`: with `to.key` and no `to.contentType`, the source has no type and the destination has `accept` or `cacheControl`, or the source has its own `Content-Disposition`. The code is `TYPE_REFUSED`; the message reads `object <id> has no content type: pass to.contentType to copy it …` (`move it` for a move).
- `'s quota of`: with `to.key`, the copy would take its owner or tenant over the destination's quota. The code is `QUOTA`.

**Behaviour:**

- Each copy is a new object (`origin: "copy"`) in the source's tenant, with the source's type (or `to.contentType`) and metadata, owned by `owner` or the source's owner. It is checked against the destination's limits, types and quota as an upload is, and becomes `ready`, with [`onUploaded`](hooks.md#onuploaded), once its bytes there are verified. The source is untouched.
- A copy with `to.key` is registered `pending` at the call, its quota reserved, so the key is the copy's from then on. If its item later fails (the source deleted, or changed before the copy began, or mid-copy) the copy is `failed` and its key freed once the failure's cleanup has run, as for any failed upload; on an [`immutable`](stores.md#storesimmutable) store the key stays taken for good.
- A server-side copy writes the copy's registered type, with the destination's `cacheControl` and the object's own `Content-Disposition` (an S3 metadata `REPLACE`). A copy with `to.key` of a source with no type is copied with the source's metadata as it is (no `REPLACE`); a streamed or multipart copy of one sends no `Content-Type`, so the provider stores its default. Within one provider account and up to the provider's single-request copy limit, that copy is a server-side `COPY`, so it also keeps the source's provider-side metadata (`Cache-Control`, `x-amz-meta-*`), which the register doesn't record; past the limit a part copy builds a multipart upload with no type and none of the source's metadata.
- A prefix copy reads the register under the prefix, 100 objects a page, and copies each `ready` one of its tenant. It never takes an object twice: one the app renames (a [`move`](#move) to a key) into the part of the prefix not read yet is not taken again, and one renamed into the part already read is not taken at all. A prefix move does the same. An item that fails (over a limit, a refused type, a source replaced mid-copy or having its content type changed) is recorded in [`jobItems`](#jobitems) and the job carries on.
- Same provider and same access key: the provider copies server-side, with no bytes through Convex. Otherwise the bytes stream through an action, never held in memory: in one `PUT` up to the destination store's [`streamCopyMax`](stores.md#storesstreamcopymax), past it as a multipart upload, one part per step, resuming after a failure without re-sending finished parts.
- Every copy pins its source with `If-Match` on the ETag it started from, so a source replaced while it is copied fails that item rather than mixing two versions.
- Convex storage, the component's or your app's, works as a source and as a destination. On a self-hosted backend this needs `CONVEX_CLOUD_ORIGIN` reachable from inside the backend.
- Into an `app` store the bytes are written to a new file of your app's storage, whose storage id becomes the copy's key, between two `app` stores too. An item whose new file another object came to hold before the copy recorded it (a caller completed an upload with that storage id) fails with `KEY_TAKEN`, and the file is left to that object.

**Example:**

```ts
/** Copies the caller's file to the archive: a new object, the original untouched. */
export const archiveCopy = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<string> => {
    const { owner } = await requireMine(ctx, id);
    const jobId = await objects.copy(ctx, {
      from: id as ObjectId,
      to: { store: "archive" },
    });
    await ctx.db.insert("jobs", { owner, jobId });
    return jobId;
  },
});
```

**See also:** [`move`](#move), [Copy and move](../copy-and-move.md), [`CopyInput`](types.md#copyinput).

## `move`

```ts
move(ctx: MutationCtx | ActionCtx, input: MoveInput): Promise<string>;
```

Start moving one object, or every registered object under a prefix, to a store, as a job that keeps each object's id. It works from a mutation or an action, and returns the job's id.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `input` ([`MoveInput`](types.md#moveinput)), required. Its fields:
  - `from` (`ObjectRef | { store: string; prefix: string; tenant?: string }`), required. As for [`copy`](#copy): a prefix move takes only that tenant's objects.
  - `to` (`{ store: string; keyPrefix?: string; key?: string; contentType?: string }`), required. Where the objects go, as for `copy`:
    - `store` (`string`), required. The destination store, which may be the source's.
    - `keyPrefix` (`string`), optional. As for `copy`.
    - `key` (`string`), optional. The object's exact new key, for a one-object `from` only, and not with `keyPrefix`, with `copy`'s rules and refusals: the source's own key is taken too. Within one store this renames the object.
    - `contentType` (`string`), optional. The object's new content type, for a one-object `from` only, with or without `key`, with `copy`'s rules. Left out, the object keeps its type.

**Returns:** `Promise<string>`: the job's id.

**Errors:** as for [`copy`](#copy) (the refusals of a prefix `from`, the `appKeys`, `storedHeaders` and `multipart` refusals at the call, and `has no content type: pass to.contentType to move it`, name a move), and this:

- `a move keeps the object's owner: pass no owner`: an `owner` was passed anyway. A plain `Error`.

**Behaviour:**

- Each object is copied as `copy` copies it, then repointed to the destination once its bytes there are verified, and its source bytes are deleted. Its id, owner, tenant, metadata and expiry stay, so every reference your app holds stays valid.
- With `to.key`, the object is repointed to that key (and to `to.contentType`, if given). A move to an exact key registers its destination at the call, as a `copy` with `to.key` does, so a key taken or a quota used up throws there and no job starts. An object at a key the component chose takes the key your app chose, and a later [`replace`](uploads.md#replace) overwrites it in place.
- A move fires no hooks: the object is the same, in a new place. The row it leaves at the source is hidden from every read and purged once the source bytes are cleaned up, and runs no `onDeleted`.
- Under a quota, a move within one store counts the object twice until it finishes.
- A move between two `app` stores copies the bytes too: the object's key becomes the new file's storage id, and the source file is deleted once the object is repointed.
- To change provider for a whole store, move every object under the prefix `""`.

**Example:**

```ts
/** Moves every object of one store to another provider, ids unchanged. */
export const moveAllToArchive = internalMutation({
  args: {},
  handler: async (ctx): Promise<string> =>
    await objects.move(ctx, {
      from: { store: "uploads", prefix: "" },
      to: { store: "archive" },
    }),
});
```

**See also:** [`copy`](#copy), [Move](../copy-and-move.md#move), [Move to an exact key](../copy-and-move.md#move-to-an-exact-key), [Changing provider](../providers/changing-provider.md).

## `copyToUrl`

```ts
copyToUrl(ctx: ActionCtx, ref: ObjectRef, target: UrlTarget & { headers?: Record<string, string> }): Promise<string>;
```

Stream an object to a write URL someone else signed, such as a backup target whose credentials your deployment never holds. It needs an action, runs inline, and returns the job's id once done.

**Parameters:**

- `ctx` (`ActionCtx`), required.
- `ref` ([`ObjectRef`](types.md#objectref)), required. A `ready` object, by id or `{ store, key, tenant? }`.
- `target` ([`UrlTarget`](types.md#urltarget) with `headers`), required. Its fields:
  - `url` (`string`), required. The URL to `PUT` the object to.
  - `allowPrivateNetwork` (`boolean`), optional. Lifts the URL guard's `https` and address rules for this call only.
  - `headers` (`Record<string, string>`), optional. Headers to send with the `PUT`, such as those its signer requires.

**Returns:** `Promise<string>`: the job's id, once the `PUT` succeeded.

**Errors:** the job is `failed` when the call throws.

- `the URL is refused:`: the URL guard refused `url`. The code is `URL_REFUSED`; the message names the rule and the host, as in `the URL is refused: private address (host 10.0.0.5)`.
- `no object at`: `ref` names no registered object. The code is `NOT_FOUND`.
- `only a ready object can be transferred`: the object is not `ready`. The code is `NOT_READY`.
- `the destination redirected; upload links must not redirect`: the URL answered the `PUT` with a redirect. The code is `PROVIDER`.
- `the URL answered HTTP`: the URL answered with an error status. The code is `PROVIDER`, with `data.status`; the message reads `the URL answered HTTP <status> on PUT`.
- `could not be reached on`: the request failed before an answer. The code is `PROVIDER`; the message names only the URL's scheme and host.
- `the source answered`: the source sent another length than the object's size. The code is `PROVIDER`.

**Behaviour:**

- One `PUT` with `content-length` and your `headers`, streamed from the source, never held in memory. It can't resume, so one action's run time bounds it.
- The URL and its headers are never stored: the job row holds only status and progress, and errors name only the URL's scheme and host.
- An S3 source is read with `If-Match` on its ETag, so the object sent is the version the call started from.

**Example:**

```ts
/** Backs a file up to a write URL another system signed: this app holds no backup credential. */
export const backUp = internalAction({
  args: { id: v.string(), url: v.string() },
  handler: async (ctx, { id, url }): Promise<string> =>
    await objects.copyToUrl(ctx, id as ObjectId, { url }),
});
```

**See also:** [`UrlTarget`](types.md#urltarget), [URL transfers](../copy-and-move.md#url-transfers), [The URL guard](../copy-and-move.md#the-url-guard).

## `restoreFromUrl`

```ts
restoreFromUrl(ctx: ActionCtx, ref: ObjectRef, source: UrlTarget): Promise<string>;
```

Refill an object's bytes from a URL, such as a backup's signed `GET`, keeping its id. It needs an action, runs inline, and returns the job's id once done.

**Parameters:**

- `ctx` (`ActionCtx`), required.
- `ref` ([`ObjectRef`](types.md#objectref)), required. A `ready` object with no replacement open, by id or `{ store, key, tenant? }`.
- `source` ([`UrlTarget`](types.md#urltarget)), required. Its fields:
  - `url` (`string`), required. The URL to `GET` the bytes from. It must answer with `content-length`.
  - `allowPrivateNetwork` (`boolean`), optional. Lifts the URL guard's `https` and address rules for this call only.

**Returns:** `Promise<string>`: the job's id, once the object holds the restored bytes.

**Errors:** the job is `failed` when the call throws.

- `the URL is refused:`: the URL guard refused `url` or a redirect. The code is `URL_REFUSED`.
- `no object at`: `ref` names no registered object. The code is `NOT_FOUND`.
- `only a ready object can be transferred`: the object is not `ready`. The code is `NOT_READY`.
- `is being replaced`: the object has a replacement open. The code is `NOT_READY`.
- `a content type change is in progress`: a type change through [`updateMetadata`](register.md#updatemetadata) is still queued or running, when the restore starts or when it opens its write after reading the URL's length (a change made in between fails it there, before a byte is written). The code is `NOT_READY`.
- `source has no length`: the URL's answer has no `content-length`. The code is `PROVIDER`, with `data.status` 411.
- `the URL answered HTTP`: the URL answered with an error status. The code is `PROVIDER`.
- `could not be reached on`: the request failed before an answer. The code is `PROVIDER`.
- `bytes is over store "`: the length is over the store's `maxSize` or the provider's single-upload limit. The code is `TOO_LARGE`.
- `'s quota of`: the new size would take the owner or the tenant over a quota. The code is `QUOTA`.
- `the object changed while it was restored`: a replace started on the object during the restore, or a type change completed between its start and its write. The code is `NOT_READY`.
- `is held by another object`: on an `app` store, another object came to hold the file the restore wrote before it could be recorded (a caller completed an upload with the new file's storage id). The code is `KEY_TAKEN`; the object stays `ready` on its previous file, and the new file is left to the object that holds it.
- `nothing was found at the destination`: after the write, the provider held nothing at the key. The code is `PROVIDER`. Bytes of another length or type fail the same way, with the reason as the message.

**Behaviour:**

- The restore is opened as a replace is, before a byte is written: the size checked, the quota reserved. On an S3 store the bytes overwrite the object's own key, so the object is `replacing` meanwhile, with no link until the restored bytes are verified; on Convex storage they go to a new file and the object keeps serving its old one.
- The bytes are verified (length, type, `maxSize`) and the object takes them, keeping its type, expiry and id. No hook runs: the object is the same object.
- If the restore fails once its write to an S3 key has started, the object is `failed` and its previous version is gone, unless a `HEAD` still finds the previous version there, when it stays `ready` on it. Before the write starts, a failure leaves the object as it was.

**Example:**

```ts
/** Refills a file's bytes from a backup's signed GET, keeping its id. */
export const restore = internalAction({
  args: { id: v.string(), url: v.string() },
  handler: async (ctx, { id, url }): Promise<string> =>
    await objects.restoreFromUrl(ctx, id as ObjectId, { url }),
});
```

**See also:** [`copyToUrl`](#copytourl), [`reconcile`](#reconcile), [URL transfers](../copy-and-move.md#url-transfers).

## `createFromUrl`

```ts
createFromUrl(ctx: ActionCtx, input: CreateFromUrlInput): Promise<{ jobId: string; id: ObjectId }>;
```

Register a new object and fill it from a URL. It needs an action, runs inline, and returns once the object is `ready`.

**Parameters:**

- `ctx` (`ActionCtx`), required.
- `input` ([`CreateFromUrlInput`](types.md#createfromurlinput)), required. Its fields:
  - `store` (`string`), required. A store name from the `stores` option.
  - `owner` (`string`), required. The object's owner, from your app's own authorisation.
  - `tenant` (`string`), optional. The object's tenant.
  - `key` (`string`), optional. A key your app chooses, under the store's `keyPrefix`. Without it the component chooses, as for an upload.
  - `url` (`string`), required. The URL to `GET` the bytes from. It must answer with `content-length`.
  - `allowPrivateNetwork` (`boolean`), optional. Lifts the URL guard's `https` and address rules for this call only.
  - `contentType` (`string`), required. The object's type, which the store must accept and the bytes must be stored with.

**Returns:** `Promise<{ jobId: string; id: ObjectId }>`: the job's id and the new object's id.

**Errors:** when the call throws after the object was registered, the object is `failed` and the job too.

- `the URL is refused:`: the URL guard refused `url` or a redirect. The code is `URL_REFUSED`.
- `unknown store "`: `store` is not declared. The code is `NOT_FOUND`. The checks [`createUpload`](uploads.md#createupload) makes on the type, the key and the quota apply too, with the same messages and codes.
- `source has no length`: the URL's answer has no `content-length`. The code is `PROVIDER`.
- `the URL answered HTTP`: the URL answered with an error status. The code is `PROVIDER`.
- `could not be reached on`: the request failed before an answer. The code is `PROVIDER`.
- `bytes is over store "`: the length is over the store's `maxSize` or the provider's single-upload limit. The code is `TOO_LARGE`.
- `nothing was found at the destination`: after the write, the provider held nothing at the key. The code is `PROVIDER`. Bytes of another length or type fail the same way, with the reason as the message.
- `is held by another object`: on an `app` store, another object came to hold the file this call wrote before the call could record it (a caller completed an upload with the new file's storage id). The code is `KEY_TAKEN`; the object is `failed`, and the file is left to the object that holds it.

**Behaviour:**

- The object is registered as `pending` (`origin: "url"`) before the URL is fetched. Its length is checked against `maxSize`, the single-upload limit and the quota before a byte is written; then it is written in one streamed `PUT`, verified, and accepted as an upload is: `ready`, its expiry scheduled, [`onUploaded`](hooks.md#onuploaded) queued.
- The URL is never stored. One action's run time bounds the transfer.
- The URL guard can't resolve names, so a public name that resolves to a private address gets through. When a URL comes from a user, check it against your own rules first, as the example does.

**Example:**

```ts
/** Imports a file from a URL the caller gives, into their uploads. */
export const importFromUrl = action({
  args: { url: v.string(), contentType: v.string() },
  handler: async (
    ctx,
    { url, contentType },
  ): Promise<{ jobId: string; id: ObjectId }> => {
    const owner = await ownerOf(ctx);
    const { protocol, hostname } = new URL(url);
    if (protocol !== "https:" || !IMPORT_HOSTS.includes(hostname)) {
      throw new Error("imports are allowed only from the listed hosts");
    }
    return await objects.createFromUrl(ctx, {
      store: "uploads",
      owner,
      url,
      contentType,
    });
  },
});
```

**See also:** [`UrlTarget`](types.md#urltarget), [The URL guard](../copy-and-move.md#the-url-guard).

## `adopt`

```ts
adopt(ctx: MutationCtx | ActionCtx, input: AdoptInput): Promise<string>;
```

Register the objects already in a store under a prefix, as a job. It works from a mutation or an action, and returns the job's id.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `input` ([`AdoptInput`](types.md#adoptinput)), required. Its fields:
  - `store` (`string`), required. A store name from the `stores` option.
  - `prefix` (`string`), required. What to adopt, under the store's `keyPrefix`.
  - `owner` (`string | FunctionReference<"query", "internal", { store: string; keys: string[] }, (string | AdoptOwner | null)[]>`), required. A fixed owner for every object, or your internal query that maps a batch of keys (at most 250) to their owners, in order: a string (the owner), an [`AdoptOwner`](types.md#adoptowner) `{ owner, tenant? }` to give the key its own tenant, or `null` to skip the key. Decided by your app's own rules, never by a caller.
  - `tenant` (`string`), optional. The adopted objects' tenant, unless the owner query gives a key its own, and whose objects the job reports `missing`. Without it, tenantless objects.

**Returns:** `Promise<string>`: the job's id.

**Errors:**

- `unknown store "`: `store` is not declared. The code is `NOT_FOUND`.
- `is not supported by this store`: the store is on the component's own Convex storage, which can't list. The code is `CAPABILITY`; the message reads `adopting objects is not supported by this store (list)`.
- `invalid prefix: not well-formed`: `prefix` holds a lone surrogate (it is not well-formed Unicode), which no key may hold. The code is `KEY_INVALID`.
- `invalid prefix: "`: `prefix` is not under the store's `keyPrefix`. The code is `KEY_INVALID`.
- `list it with an empty prefix`: the store is an `app` store and `prefix` is not `""`. The code is `KEY_INVALID`; the message reads `invalid prefix: store "<store>" is on the app's storage, which has no key prefixes: list it with an empty prefix`, and no job is created.

**Behaviour:**

- The provider is listed a page of 1000 keys at a time and merged with the register. Each key not yet registered becomes a `ready` object with `origin: "adopted"`: its key exactly as listed, the listing's size and ETag, `readyAt` its last-modified time, counted in the store's quota. Nothing is copied or renamed, and no hook runs.
- An adopted object in an S3 store has no `contentType`, because a listing doesn't return one. Set it with [`updateMetadata`](register.md#updatemetadata). On an `app` store it keeps the file's own type.
- Skipped and counted in `progress.skipped`: keys the register can't take (a folder placeholder such as `dir/`, an empty segment), keys the owner query maps to `null`, keys a delete still holds, and on an [`immutable`](stores.md#storesimmutable) store keys anything was ever registered at.
- Registered objects of `tenant` under the prefix that the provider no longer has become `missing` items in [`jobItems`](#jobitems).
- A second run registers nothing new, so it is safe to repeat. An owner query that answers a list of another length than its keys fails the job: its `error` reads `the owner query must answer one owner (a string, or null to skip the key) per key: asked for <n>`. So does an answer for a key that is not a string, an `AdoptOwner` (no other field) or `null`: its `error` reads `the owner query's answer for key "<key>" is not an owner: <what is wrong>`, naming the field at fault.
- An owner query's `AdoptOwner` answer sets that key's tenant, for the object and for the quota it is counted in: its `tenant`, or none for `tenant: null`. Left out, the key takes the job's `tenant`.
- Tenants per key assume one bucket the tenants share: the job lists the provider with the job `tenant`'s credentials, whatever tenant each key gets. The `missing` report still covers only the job's `tenant`.
- On an `app` store the job lists your app's whole file storage, in creation order, and then reads the store's register 250 objects at a time for files that are gone, its `missing` pass. A file any `app` store's object holds is left alone. A file created at or after the start of the oldest upload or replacement of any `app` store still waiting for its file's id is skipped and counted in `progress.skipped`, since that upload may yet claim it; a later run takes it. A fixed `owner` registers every other file of your storage into the store: answer `null` from an owner query for the files that aren't its own. See [Your app's own file storage](../adoption.md#your-apps-own-file-storage).

**Example:**

```ts
/** Registers what is already under `legacy/` in the uploads bucket. */
export const adoptLegacy = internalMutation({
  args: {},
  handler: async (ctx): Promise<string> =>
    await objects.adopt(ctx, {
      store: "uploads",
      prefix: "legacy/",
      owner: internal.readmeExamples.legacyOwners,
    }),
});
```

**See also:** [`reconcile`](#reconcile), [Adoption](../adoption.md), [Tenants per key](../adoption.md#tenants-per-key).

## `reconcile`

```ts
reconcile(ctx: MutationCtx | ActionCtx, input: Omit<AdoptInput, "owner">): Promise<string>;
```

Report the drift between a prefix in a store and the register, as a job that writes no object. It works from a mutation or an action, and returns the job's id.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `input` ([`AdoptInput`](types.md#adoptinput) without `owner`), required. Its fields:
  - `store` (`string`), required. A store name from the `stores` option.
  - `prefix` (`string`), required. What to compare, under the store's `keyPrefix`.
  - `tenant` (`string`), optional. Whose registered objects to check. Without it, only tenantless objects.

**Returns:** `Promise<string>`: the job's id.

**Errors:**

- `unknown store "`: `store` is not declared. The code is `NOT_FOUND`.
- `is not supported by this store`: the store is on the component's own Convex storage, which can't list. The code is `CAPABILITY`; the message reads `reconciling the register is not supported by this store (list)`.
- `invalid prefix: not well-formed`: `prefix` holds a lone surrogate (it is not well-formed Unicode), which no key may hold. The code is `KEY_INVALID`.
- `invalid prefix: "`: `prefix` is not under the store's `keyPrefix`. The code is `KEY_INVALID`.
- `list it with an empty prefix`: the store is an `app` store and `prefix` is not `""`. The code is `KEY_INVALID`; the message reads `invalid prefix: store "<store>" is on the app's storage, which has no key prefixes: list it with an empty prefix`, and no job is created.

**Behaviour:**

- Keys adoption would register are counted in `progress.objects`, and keys it would skip in `progress.skipped`. On an `app` store, `progress.objects` counts the files of your app's storage that no `app` store holds and adoption would take.
- Registered objects of the `tenant` passed whose bytes the provider no longer has become `missing` items in [`jobItems`](#jobitems). Run it once per tenant to cover them all. What to do about a missing object (delete it, restore it with [`restoreFromUrl`](#restorefromurl)) is your app's call.

**Example:**

```ts
/** Reports a tenant's drift: objects registered under its prefix that the bucket no longer has. */
export const reconcileTenant = internalMutation({
  args: { tenant: v.string() },
  handler: async (ctx, { tenant }): Promise<string> =>
    await objects.reconcile(ctx, {
      store: "team",
      prefix: `${tenant}/`,
      tenant,
    }),
});
```

**See also:** [`adopt`](#adopt), [Find drift](../adoption.md#find-drift).

## `job`

```ts
job(ctx: QueryCtx | MutationCtx | ActionCtx, jobId: string): Promise<JobStatus | null>;
```

A job's status and progress. It works from a query, a mutation or an action.

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.
- `jobId` (`string`), required. An id a job-starting method returned.

**Returns:** `Promise<JobStatus | null>`: the job ([`JobStatus`](types.md#jobstatus)), or `null` for an unknown id. Never the job's parameters, since a URL may be a write capability.

**Behaviour:**

- `progress` counts objects done, bytes moved and items failed; for `adopt` and `reconcile` it also counts keys `skipped`.
- A `deletePrefix` job is `done` only once every object it took is deleted at the provider.
- A job ends `failed` when every one of its items failed (`error` is then the first one's reason), or when one of its steps can't go on after its retries ran out.

**Example:**

```ts
/** A job's progress, for the caller who started it; `null` for anyone else. */
export const jobProgress = query({
  args: { jobId: v.string() },
  handler: async (ctx, { jobId }): Promise<JobStatus | null> => {
    const owner = await ownerOf(ctx);
    const row = await ctx.db
      .query("jobs")
      .withIndex("by_job", (q) => q.eq("jobId", jobId))
      .unique();
    if (row === null || row.owner !== owner) return null;
    return await objects.job(ctx, jobId);
  },
});
```

**See also:** [`jobItems`](#jobitems), [Copy](../copy-and-move.md#copy).

## `jobItems`

```ts
jobItems(ctx: QueryCtx | MutationCtx | ActionCtx, jobId: string, args: { status?: JobItemStatus; paginationOpts: PaginationOptions }): Promise<PaginationResult<JobItem>>;
```

A job's items, a page at a time, optionally of one status. It works from a query, a mutation or an action.

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.
- `jobId` (`string`), required. An id a job-starting method returned.
- `args` (`{ status?: JobItemStatus; paginationOpts: PaginationOptions }`), required. Its fields:
  - `status` ([`JobItemStatus`](types.md#jobitemstatus)), optional. Only items of this status, such as `"failed"` or `"missing"`. Without it, every item.
  - `paginationOpts` (`PaginationOptions`), required. Convex's pagination options, `{ numItems, cursor }`.

**Returns:** `Promise<PaginationResult<JobItem>>`: Convex's page shape, `{ page, isDone, continueCursor }`, with each item as a [`JobItem`](types.md#jobitem). An unknown job id gives an empty, finished page.

**Example:**

```ts
/** The objects a reconcile job found missing, a page at a time. */
export const missingObjects = internalQuery({
  args: { jobId: v.string(), paginationOpts: paginationOptsValidator },
  handler: async (
    ctx,
    { jobId, paginationOpts },
  ): Promise<PaginationResult<JobItem>> =>
    await objects.jobItems(ctx, jobId, { status: "missing", paginationOpts }),
});
```

**See also:** [`job`](#job), [`reconcile`](#reconcile).
