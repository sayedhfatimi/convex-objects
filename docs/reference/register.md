# The register

Read what the register holds about objects, change an object's metadata, register a file already in your app's storage, and delete objects or let the register forget them. Every method here is on `Objects`; construct it as described in [Objects client](objects-client.md#objects). Types are in [Types](types.md).

The register is the component's table of every object: its store, key, owner, tenant, status, size and type. These methods read and write the register; none of them returns a link (see [Downloads](downloads.md)) or reads the provider (see [Server-side](server-side.md)).

## `get`

```ts
get(ctx: QueryCtx | MutationCtx | ActionCtx, ref: ObjectRef): Promise<ObjectInfo | null>;
```

One object, as the register holds it. It works from a query, a mutation or an action.

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.
- `ref` ([`ObjectRef`](types.md#objectref)), required. The object, by id or `{ store, key, tenant? }`.

**Returns:** `Promise<ObjectInfo | null>`: the object ([`ObjectInfo`](types.md#objectinfo)), in any status, or `null` when the ref names nothing registered.

**Behaviour:**

- A key-form ref sees only objects whose tenant is its `tenant`; one without a `tenant` sees only objects without one. Of the objects ever registered at that key for the tenant, it returns the live one (`pending`, `ready`, `replacing` or `deleting`), or else the newest tombstone or failure.
- An id that is not an object id gives `null`, as an unknown one does.
- The row a move leaves behind at its source is never returned: the object is the one at its new place, under the same id.
- Use it to check that the caller may touch an object before you pass its id on: `owner` and `tenant` are as your app gave them.
- A `pending` object has no `size` yet; its `declaredSize` is the size it was registered with, such as the size its upload declared, so a progress bar or a listing can show it before verification.

**Example:**

```ts
/** The caller's own object, or `null`: someone else's reads as unknown. */
async function mine(
  ctx: Pick<QueryCtx, "auth" | "runQuery">,
  id: string,
): Promise<ObjectInfo | null> {
  const owner = await ownerOf(ctx);
  const object = await objects.get(ctx, id as ObjectId);
  return object?.owner === owner ? object : null;
}
```

**See also:** [`getByKey`](#getbykey), [`list`](#list), [Who may do what](../what-your-app-writes.md#who-may-do-what).

## `getByKey`

```ts
getByKey(ctx: QueryCtx | MutationCtx | ActionCtx, store: string, key: string, tenant?: string): Promise<ObjectInfo | null>;
```

The object registered at a key, as [`get`](#get) with the ref `{ store, key, tenant }`. It works from a query, a mutation or an action.

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.
- `store` (`string`), required. The store's name.
- `key` (`string`), required. The key, exactly as registered.
- `tenant` (`string`), optional. The tenant whose objects to look in. Without it, only objects without a tenant are seen.

**Returns:** `Promise<ObjectInfo | null>`, as for `get`.

**Behaviour:**

- Lookups by key are scoped to the tenant, so one tenant can't read another's object by guessing its key. Key uniqueness is not: a key is taken once per store, whatever the tenant ([`createUpload`](uploads.md#createupload)).

**See also:** [Keys across tenants](../tenants-and-quotas.md#keys-across-tenants).

## `list`

```ts
list(ctx: QueryCtx | MutationCtx | ActionCtx, args: ListArgs): Promise<PaginationResult<ObjectInfo>>;
```

One owner's objects, a page at a time, in every status. It works from a query, a mutation or an action.

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.
- `args` ([`ListArgs`](types.md#listargs)), required. Its fields:
  - `owner` (`string`), required. The owner, as your app gave it on upload.
  - `tenant` (`string`), optional. The owner's tenant. Without it, only objects without a tenant are listed.
  - `store` (`string`), optional. Only objects in this store. Without it, every store.
  - `paginationOpts` (`PaginationOptions`), required. Convex's pagination options, `{ numItems, cursor }`.

**Returns:** `Promise<PaginationResult<ObjectInfo>>`: Convex's page shape, `{ page, isDone, continueCursor }`, with each object as an [`ObjectInfo`](types.md#objectinfo).

**Behaviour:**

- Every status is listed: `pending` uploads, `failed` ones and tombstones too, until a tombstone is purged after the store's [`tombstoneRetention`](stores.md#storestombstoneretention).
- In one store, objects come oldest first. Across stores they come by store name, then oldest first within each store.
- The row a move leaves behind is never listed.

**Example:**

```ts
/** The caller's objects, every status included: by store, then oldest first. */
export const myObjects = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (
    ctx,
    { paginationOpts },
  ): Promise<PaginationResult<ObjectInfo>> => {
    const owner = await ownerOf(ctx);
    return await objects.list(ctx, { owner, paginationOpts });
  },
});
```

**See also:** [`get`](#get), [`listProvider`](server-side.md#listprovider).

## `listPrefix`

```ts
listPrefix(ctx: QueryCtx | MutationCtx | ActionCtx, input: ListPrefixInput): Promise<PaginationResult<ObjectInfo>>;
```

The registered objects whose key starts with a prefix, of one tenant, a page at a time, in key order and every status. It works from a query, a mutation or an action.

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.
- `input` ([`ListPrefixInput`](types.md#listprefixinput)), required. Its fields:
  - `store` (`string`), required. A store name from the `stores` option.
  - `prefix` (`string`), required. An absolute key prefix: `""` lists the whole store, and any other prefix must be under the store's [`keyPrefix`](stores.md#storeskeyprefix).
  - `tenant` (`string`), optional. Whose objects to list. Without it, only objects without a tenant, as lookups by key see them.
  - `paginationOpts` (`PaginationOptions`), required. Convex's pagination options, `{ numItems, cursor }`.

**Returns:** `Promise<PaginationResult<ObjectInfo>>`: Convex's page shape, `{ page, isDone, continueCursor }`, with each object as an [`ObjectInfo`](types.md#objectinfo).

**Errors:**

- `unknown store "`: `store` is not declared. The code is `NOT_FOUND`.
- `is not supported by this store`: the store is on Convex storage, whose keys are storage ids. The code is `CAPABILITY`, with `data.capability` `appKeys`.
- `invalid prefix: not well-formed`: `prefix` holds a lone surrogate (it is not well-formed Unicode), which no key may hold. The code is `KEY_INVALID`.
- `invalid prefix: "`: `prefix` is not `""` and not under the store's `keyPrefix`. The code is `KEY_INVALID`.

**Behaviour:**

- It reads the register, never the provider: what [`listProvider`](server-side.md#listprovider) lists may hold bytes nobody registered, and miss objects whose bytes are gone.
- Every status is listed, as [`list`](#list) lists them: `pending`, `failed` and tombstones too, until a tombstone is purged. Of the objects ever registered at one key for the tenant, each is listed.
- Objects come in key order. A page may hold fewer objects than `numItems` while `isDone` is `false` (the rows moves leave behind are read and left out): keep paging with `continueCursor` until `isDone`. Other tenants' objects are never read.
- The row a move leaves behind is never listed.
- `""` lists every object of the tenant in the store, those registered under an earlier `keyPrefix` too; a prefix must be under the current one.
- It lists any tenant you pass: decide first whether the caller may see that tenant's objects.

**Example:**

```ts
/** The tenant's registered files under one project, by key, a page at a time. */
export const projectFiles = query({
  args: { project: v.string(), paginationOpts: paginationOptsValidator },
  handler: async (
    ctx,
    { project, paginationOpts },
  ): Promise<PaginationResult<ObjectInfo>> => {
    const { tenant } = await memberOf(ctx);
    return await objects.listPrefix(ctx, {
      store: "team",
      prefix: `${tenant}/projects/${project}/`,
      tenant,
      paginationOpts,
    });
  },
});
```

**See also:** [`list`](#list), [`deletePrefix`](server-side.md#deleteprefix), [`listProvider`](server-side.md#listprovider).

## `usage`

```ts
usage(ctx: QueryCtx | MutationCtx | ActionCtx, args: { store: string; owner: string; tenant?: string }): Promise<QuotaUsage | null>;
```

One owner's quota usage in a store, and their tenant's, with the store's limits. It works from a query, a mutation or an action.

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.
- `args` (`{ store: string; owner: string; tenant?: string }`), required. Its fields:
  - `store` (`string`), required. The store whose [`quota`](stores.md#storesquota) to read.
  - `owner` (`string`), required. The owner, as your app gives it on upload.
  - `tenant` (`string`), optional. The owner's tenant. Without it, the totals of objects without a tenant.

**Returns:** `Promise<QuotaUsage | null>`: a [`QuotaUsage`](types.md#quotausage), with `owner` where the store has `quota.perOwner` and `tenant` where it has `quota.perTenant`, or `null` for a store with no quota.

**Errors:**

- `unknown store "`: `store` is not declared. The code is `NOT_FOUND`.

**Behaviour:**

- Each scope reports `bytes`, `count` and `limits`: the bytes and objects it counts, and the store's [`Limits`](types.md#limits) for that scope, as this `Objects` instance declares them. A scope nothing has been counted in yet reads `bytes: 0, count: 0`.
- Pending uploads count, at their declared size until they are verified, then at their real size, as the quota check counts them; failed uploads and deleted objects are released (a delete once its bytes are gone).
- `tenant` is the tenant's whole total, every owner's objects together. Without `args.tenant` it is the total every object without a tenant shares.
- Totals are counters the component keeps as objects change: the call costs one index read per scope, and from a query it is reactive.
- Whether an object is counted follows the quota of the config it was registered under: objects registered before the store declared its quota (or that scope) are not in the totals, while `limits` are always the current ones.
- It reads usage for whichever owner and tenant you pass: decide first whether the caller may see them.

**Example:**

```ts
/** The caller's own usage and their tenant's, against the `team` store's quota. */
export const teamUsage = query({
  args: {},
  handler: async (ctx): Promise<QuotaUsage | null> => {
    const { owner, tenant } = await memberOf(ctx);
    return await objects.usage(ctx, { store: "team", owner, tenant });
  },
});
```

**See also:** [`stores.quota`](stores.md#storesquota), [Quotas](../tenants-and-quotas.md#quotas).

## `updateMetadata`

```ts
updateMetadata(ctx: MutationCtx | ActionCtx, ref: ObjectRef, input: UpdateMetadataInput): Promise<void>;
```

Replace a `ready` object's app metadata, change its content type, set or clear its expiry, or any of these at once. It works from a mutation or an action.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `ref` ([`ObjectRef`](types.md#objectref)), required. The object, by id or `{ store, key, tenant? }`.
- `input` ([`UpdateMetadataInput`](types.md#updatemetadatainput)), required. Its fields:
  - `metadata` (`Record<string, unknown>`), optional. The object's new app metadata, replacing the old whole. Left out, it stays as it is.
  - `contentType` (`string`), optional. A new content type. Left out, or the same type as now, the type stays as it is. While a type change is in progress, "now" is the type on its way.
  - `expiresAt` (`number | null`), optional. When the object is deleted, in epoch milliseconds, or `null` to clear its expiry. Left out, the expiry stays as it is.

**Returns:** `Promise<void>`, once the metadata and expiry are written and any type change is queued.

**Errors:**

- `no object registered there`: `ref` names no registered object. The code is `NOT_FOUND`.
- `only a ready object's metadata can change`: the object is not `ready`, or a replacement of it is open. The code is `NOT_READY`; the message reads `object <id> is <status>: only a ready object's metadata can change`, with `being replaced` for the status of an object with an open replacement.
- `a content type change is in progress`: a type change while an earlier one is still queued or running. The code is `NOT_READY`; the message reads `object <id>: a content type change is in progress; retry once it has finished`. A metadata-only update is not refused.
- `is immutable: its objects' content type can't change`: a type change on an [`immutable`](stores.md#storesimmutable) store. The code is `IMMUTABLE`.
- `is not supported by this store`: a type change on a provider without `serverSideCopy` (`custom`, Convex storage). The code is `CAPABILITY`; the message reads `changing an object's content type is not supported by this store (serverSideCopy)`.
- `which changing its content type would drop`: a type change on an object uploaded with its own `Content-Disposition`. A plain `Error`.
- `is not a content type`: the new type is not of the form `type/subtype`. The code is `TYPE_REFUSED`.
- `a content type is at most`: `contentType`, parameters included, is longer than 255 characters. The code is `TYPE_REFUSED`; the message reads `a content type is at most 255 characters, got <n>`.
- `" does not accept`: the store's `accept` doesn't take the new type. The code is `TYPE_REFUSED`.
- `expiresAt must be a finite time`: `expiresAt` is `NaN` or infinite. A plain `Error`; the message reads `expiresAt must be a finite time (ms since the epoch), got <value>`.

**Behaviour:**

- Metadata lives in the register only, and is written in the call's own transaction.
- A type change is written on the provider by a server-side copy of the object onto itself with the new type (and the store's `cacheControl`), queued in the background. The object takes the new type, and the copy's ETag, once the copy succeeds. If its retries run out, the type is unchanged and `failure` says why, starting `the content type change failed: `.
- One type change runs at a time. Until it has succeeded or failed, another type change throws `NOT_READY`, and so do [`replace`](uploads.md#replace), a [`put`](server-side.md#put) to the object's key, [`restoreFromUrl`](jobs.md#restorefromurl), and a [`copy`](jobs.md#copy) or [`move`](jobs.md#move) of the object (its item fails). A copy or move that began before the change fails its item when it finishes, even if the change has completed by then, as for a source replaced mid-transfer; a restore that began before it fails before writing. Deleting the object is not refused: a [`delete`](#delete), an expiry or a [`deletePrefix`](server-side.md#deleteprefix) makes it `deleting` at once, and its provider delete runs once the change has succeeded or failed, so the change's copy can't write the key again after it.
- An object [`adopt`](jobs.md#adopt) registered has no `contentType`; this is how to give it one.
- A new `expiresAt` is written in the call's own transaction, and the object is deleted at that time, as [`delete`](#delete) deletes it. A time already past deletes it at once, in the background, and a type change passed with it is not written. A cleared expiry, or one moved later, leaves the object in place past its old time. The store's [`expireAfter`](stores.md#storesexpireafter) is not applied again.
- An expiry is allowed on an [`immutable`](stores.md#storesimmutable) store: the object is deleted then, and its key stays taken.

**Example:**

```ts
/** Keeps the caller's file for `days` more from now, or for good with `null`. */
export const keepFile = mutation({
  args: { id: v.string(), days: v.union(v.number(), v.null()) },
  handler: async (ctx, { id, days }): Promise<null> => {
    await requireMine(ctx, id);
    await objects.updateMetadata(ctx, id as ObjectId, {
      expiresAt: days === null ? null : Date.now() + days * 24 * 60 * 60_000,
    });
    return null;
  },
});
```

**See also:** [`ObjectInfo`](types.md#objectinfo), [Adoption](../adoption.md#adopt-what-is-already-there), [Expiry](../housekeeping.md#expiry).

## `register`

```ts
register(ctx: MutationCtx | ActionCtx, input: RegisterInput): Promise<ObjectId>;
```

Register a file that is already in your app's own Convex storage, under its storage id, from your own upload code. It works from a mutation or an action, on `app` stores only.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `input` ([`RegisterInput`](types.md#registerinput)), required. Its fields:
  - `store` (`string`), required. An `app` store's name.
  - `key` (`string`), required. The file's storage id.
  - `owner` (`string`), required. From your own authorisation, never from client arguments.
  - `tenant` (`string`), optional.
  - `metadata` (`Record<string, unknown>`), optional. Your own data.
  - `expiresAt` (`number`), optional. When the object is deleted, in epoch milliseconds.

**Returns:** `Promise<ObjectId>`: the new object's id.

**Errors:**

- `unknown store "`: `store` is not declared. The code is `NOT_FOUND`.
- `is not supported by this store`: `store` is not an `app` store. The code is `CAPABILITY`, with `data.capability` `register`.
- `expiresAt must be a finite time`: `expiresAt` is `NaN` or infinite. A plain `Error`; the message reads `expiresAt must be a finite time (ms since the epoch), got <value>`.
- `no file with id `: `key` names no file in the app's storage. The code is `NOT_FOUND`; the message reads `no file with id <key> in the app's storage`.
- `is already registered in an app store`: an object in this or another app store, or an open replacement or cleanup, holds the file, or `store` is [`immutable`](stores.md#storesimmutable) and an object of it held the file before (its tombstone is still kept). The code is `KEY_TAKEN`.
- `bytes is over store "`: the file is over the store's `maxSize`. The code is `TOO_LARGE`.
- `" does not accept`: the file's type is outside the store's `accept`. The code is `TYPE_REFUSED`.
- `an upload needs a declared content type`: the file has no valid content type and the store has `accept`. The code is `TYPE_REFUSED`.
- `'s quota of`: the file would take the owner or the tenant over a [`quota`](stores.md#storesquota). The code is `QUOTA`; the message reads `the owner's quota of <n> objects in store "<store>" is used up`, or `the tenant's quota of <bytes> bytes in store "<store>" would be exceeded`.

**Behaviour:**

- The object is `ready` at once, with `origin: "adopted"`: its `size`, `etag` (the file's `sha256`) and `contentType` are the file's own, and `readyAt` is the file's creation time. No `onUploaded` runs, and the store's `expireAfter` does not apply: only `expiresAt` expires it.
- Everything is checked before anything is written, and a refusal never deletes the file: an unknown store (`NOT_FOUND`), a store that is not an `app` store (`CAPABILITY`, capability `register`), a bad `expiresAt`, a storage id that names no file (`NOT_FOUND`), a file another object already holds, or on an `immutable` store held before (`KEY_TAKEN`), a file over the store's `maxSize` (`TOO_LARGE`) or of a type outside its `accept` (`TYPE_REFUSED`), and a quota that would be passed (`QUOTA`).
- Registering a storage id claims that file for the owner you name: the component can't tell whose file an id is. Take the id from a file your own code just stored, never from a client's arguments.

**See also:** [`forget`](#forget), [`adopt`](jobs.md#adopt), [`completeUpload`](uploads.md#completeupload).

## `forget`

```ts
forget(ctx: MutationCtx | ActionCtx, ref: ObjectRef): Promise<void>;
```

Let the register go of an object without touching its file. It works from a mutation or an action, on every store, and is meant for `app` and S3 stores: on a `convex` store the file stays in the component's own storage, where nothing can reach it again (see Behaviour).

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `ref` ([`ObjectRef`](types.md#objectref)), required. The object, by id or `{ store, key, tenant? }`.

**Returns:** `Promise<void>`.

**Errors:**

- `no object registered there`: `ref` names no registered object. The code is `NOT_FOUND`.
- `a content type change is in progress`: a type change of the object is still queued or running. The code is `NOT_READY`; the message reads `object <id>: a content type change is in progress; retry once it has finished`.
- `its cleanup is still owed`: the object is `failed` and its cleanup has not run yet. The code is `NOT_READY`; the message reads `object <id> is failed: its cleanup is still owed`.
- `only a ready object can be forgotten`: the object is `pending` or `deleting`, or has an open replacement. The code is `NOT_READY`; the message reads `object <id> is <status>: only a ready object can be forgotten`, with `being replaced` for the status of an object with an open replacement.

**Behaviour:**

- A `ready` object becomes a tombstone (`deleted`) at once, with `forgotten: true` ([`ObjectInfo`](types.md#objectinfo)), kept for the store's [`tombstoneRetention`](stores.md#storestombstoneretention). Its quota share is released, strays included. `forget` itself deletes nothing of the object's own file, and no [`onDeleted`](hooks.md#ondeleted) runs. On an `app` or S3 store the file stays where it is, and `register` or an adoption may register it again, except on an `immutable` store (below).
- Strays the object already owed are still cleaned: a previous version a verified `replace` queued for deletion is deleted as it would have been.
- On a `convex` store the file stays in the component's own storage, which no object holds any more. The component's orphan sweep deletes it if it has not checked the file yet (as for any file stored less than the longest `pendingTtl` plus `uploadTtl` of your Convex stores, plus an hour, ago); a file the sweep already checked stays there for good. Either way nothing can register it again: a `convex` store can't be listed, so it can't be adopted. Use `delete` there unless you mean to drop the file.
- An object already `deleted` is left alone, and a retried `forget` is harmless.
- A `failed` object whose cleanup has run becomes a tombstone too: it released its quota when it failed, so nothing more is released. Strays the object holds stay owed and are still cleaned.
- Its key is free again once it is a tombstone, except on an `immutable` store. On an `immutable` store whose keys your app chooses (an S3 store), the key stays taken, after the tombstone is purged too, as after a delete. A storage id (a `convex` or `app` store) is never reused by Convex, so only the same file can take it again: on an `app` store, by `register`, [`completeUpload`](uploads.md#completeupload) or an adoption. On an `immutable` `app` store none of them takes it while its tombstone is kept (the store's `tombstoneRetention`): `register` and `completeUpload` throw `KEY_TAKEN`, and an adoption skips it.

**See also:** [`delete`](#delete), [`register`](#register).

## `delete`

```ts
delete(ctx: MutationCtx | ActionCtx, ref: ObjectRef): Promise<void>;
```

Delete one object. It works from a mutation or an action, and returns once the delete is queued.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `ref` ([`ObjectRef`](types.md#objectref)), required. The object, by id or `{ store, key, tenant? }`.

**Returns:** `Promise<void>`.

**Behaviour:**

- A `pending`, `ready` or `replacing` object becomes `deleting` at once, so it gets no more links, and its provider delete is queued: its key, an open replacement's key, and any multipart upload still open, which is aborted.
- The provider delete is retried until it succeeds (when its retries run out, it is tried again an hour later, and so on). Then the object becomes a tombstone (`deleted`, with `deletedAt`), its quota share is released and [`onDeleted`](hooks.md#ondeleted) runs.
- A tombstone stays listable for the store's [`tombstoneRetention`](stores.md#storestombstoneretention), then is purged.
- An unregistered ref, and an object already `deleting`, `deleted` or `failed`, are left alone, so a repeated delete is harmless.
- Its key stays taken until the provider delete has run and no upload link could still write to it (up to the store's `uploadTtl`); on an `immutable` store, for good.

**Example:**

```ts
/** Deletes the caller's file: a tombstone once its bytes are gone. */
export const deleteFile = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<null> => {
    await requireMine(ctx, id);
    await objects.delete(ctx, id as ObjectId);
    return null;
  },
});
```

**See also:** [`deleteMany`](#deletemany), [`deletePrefix`](server-side.md#deleteprefix), [Deletes and tombstones](../housekeeping.md#deletes-and-tombstones).

## `deleteMany`

```ts
deleteMany(ctx: MutationCtx | ActionCtx, refs: ObjectRef[]): Promise<void>;
```

Delete many objects, each as [`delete`](#delete) deletes one. It works from a mutation (at most 500 refs) or an action (any number, in transactions of 500).

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `refs` ([`ObjectRef[]`](types.md#objectref)), required. The objects, by id or `{ store, key, tenant? }`, in any mix.

**Returns:** `Promise<void>`.

**Errors:**

- `delete takes at most`: from a mutation, `refs` has more than 500 entries. A plain `Error`; the message reads `delete takes at most 500 refs, got <n>: call deleteMany from an action to split a longer list`.

**Behaviour:**

- From an action, a list over 500 is split into transactions of 500, committed one by one.

**See also:** [`delete`](#delete), [`deletePrefix`](server-side.md#deleteprefix).
