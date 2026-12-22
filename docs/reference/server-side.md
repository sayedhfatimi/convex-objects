# Server-side

Write a small object in one step, read an object's bytes, ask the provider about an object, list a bucket, and delete everything under a prefix. Every method here is on `Objects`; construct it as described in [Objects client](objects-client.md#objects). Types are in [Types](types.md).

`put`, `read`, `head` and `listProvider` call the provider, so they need an action. They are for code your app trusts: an internal action, a cron, or a worker's request your app has authorised. `deletePrefix` starts a job, from a mutation or an action.

## `put`

```ts
put(ctx: ActionCtx, input: PutInput): Promise<ObjectId>;
```

Write a small body and register it in one step, returning its id once it is `ready`. It needs an action.

**Parameters:**

- `ctx` (`ActionCtx`), required.
- `input` ([`PutInput`](types.md#putinput)), required. Its fields:
  - `store` (`string`), required. A store name from the `stores` option.
  - `owner` (`string`), required. The object's owner, from your app's own authorisation.
  - `tenant` (`string`), optional. The object's tenant.
  - `key` (`string`), optional. A key your app chooses, under the store's `keyPrefix`. Without it the component chooses, as for an upload.
  - `body` (`string | ArrayBuffer`), required. The bytes: at most 5 MiB. A string is written as UTF-8.
  - `contentType` (`string`), required. The object's type, which the store must accept.
  - `metadata` (`Record<string, unknown>`), optional. Your own data, kept in the register only.

**Returns:** `Promise<ObjectId>`: the object's id ([`ObjectId`](types.md#objectid)), a new one or, for a key already registered, the existing object's.

**Errors:**

- `put takes at most`: the body is over 5 MiB. The code is `TOO_LARGE`; the message reads `put takes at most 5242880 bytes, got <n>: upload bigger bodies with createUpload`.
- `is immutable: its objects can't be replaced`: `key` is registered for the tenant, on an [`immutable`](stores.md#storesimmutable) store. The code is `IMMUTABLE`.
- `only a ready object can be replaced`: `key` is registered for the tenant to an object that is `pending` or `deleting`. The code is `NOT_READY`.
- `is verifying its replacement`: `key` is registered for the tenant to an object whose replacement is being verified. The code is `NOT_READY`.
- `a content type change is in progress`: `key` is registered for the tenant to an object whose type change through [`updateMetadata`](register.md#updatemetadata) is still queued or running. The code is `NOT_READY`.
- `is already registered in store`: `key` is held in the store by another tenant's object, or still owed a provider delete, or is the key the component chose for one of your objects (a `put` replaces only at a key your app chose: replace that object with [`replace`](uploads.md#replace) instead). The code is `KEY_TAKEN`.
- `is held by another object`: on an `app` store, another object came to hold the file this call wrote before the call could record it (a caller completed an upload with the new file's storage id). The code is `KEY_TAKEN`; the object is `failed`, and the file is left to the object that holds it.
- `the put failed:`: the bytes were written, but what the provider then held could not be accepted (another size or type, or over the quota). The object is `failed` and its bytes deleted. The code is `PROVIDER`.
- `unknown store "`: `store` is not declared. The code is `NOT_FOUND`. The other checks [`createUpload`](uploads.md#createupload) makes on the type, the key, the quota and the credentials apply too, with the same messages and codes.

When the write itself fails, the call throws the provider's error (`PROVIDER`, scrubbed of credentials). A new object is then `failed`. A `put` that was replacing an object at an app-chosen key reads the key back with a `HEAD`: if the key still holds the previous version (S3 writes are atomic, and a write that failed before it was sent, such as on credentials, never touched it), the object stays `ready` on that version, with the reason in `failure`; only when the previous version can't be found there is the object `failed`. A `HEAD` that answers but can't be measured (`UnmeasuredReply`, below) is asked once more, and if it still can't be, the object is `failed` when the write had returned (the key holds the new bytes); when the write threw, the previous version is kept, though a write that threw may still have stored its bytes (a reply lost after the store committed it), so the key may then hold the new bytes under the previous version's size and ETag. A replacement at a component-chosen key always leaves the previous version `ready`.

**Behaviour:**

- A new object is registered as `pending` (`origin: "put"`), with its quota reserved, then written in one `PUT` with `content-length` and the store's `cacheControl`, read back with a `HEAD` (one that can't be measured is asked once more, and if it still can't be, the bytes written and the write's own ETag are taken, when that ETag is strong), and accepted as an upload is: `ready`, its expiry scheduled (the store's [`expireAfter`](stores.md#storesexpireafter)), and [`onUploaded`](hooks.md#onuploaded) run.
- A `put` to a key already registered for the same tenant replaces that object, keeping its id, as [`replace`](uploads.md#replace) does, and runs `onUploaded` with `replaced: true`. What links serve meanwhile depends on who chose the key, as for `replace`.
- A server-side write never signs `If-None-Match`: overwriting is the point.
- A write that never lands (the action dies) is settled by the sweep when the store's `pendingTtl` runs out.

**Example:**

```ts
/** Saves the caller's settings as a small JSON object; a second save replaces it, keeping its id. */
export const saveSettings = action({
  args: { json: v.string() },
  handler: async (ctx, { json }): Promise<ObjectId> => {
    const owner = await ownerOf(ctx);
    return await objects.put(ctx, {
      store: "uploads",
      owner,
      key: `users/${owner}/settings.json`,
      body: json,
      contentType: "application/json",
    });
  },
});
```

**See also:** [`createUpload`](uploads.md#createupload), [Write a small object](../server-side.md#write-a-small-object).

## `read`

```ts
read(ctx: ActionCtx, ref: ObjectRef, opts?: { range?: [number, number] }): Promise<{ url: string; headers: Record<string, string> } | null>;
```

A fresh signed `GET` for a registered object, valid for five minutes, and the headers to fetch it with. It needs an action.

**Parameters:**

- `ctx` (`ActionCtx`), required.
- `ref` ([`ObjectRef`](types.md#objectref)), required. The object, by id or `{ store, key, tenant? }`.
- `opts` (`{ range?: [number, number] }`), default `{}`. Its fields:
  - `range` (`[number, number]`), optional. The first and last byte to read, inclusive, both whole numbers from 0.

**Returns:** `Promise<{ url: string; headers: Record<string, string> } | null>`: the link and the headers to send with it (`range: bytes=<first>-<last>` when `range` is given, none otherwise), or `null` for a ref that names no registered object, an object that is not `ready` (a `replacing` one included), or one in a store this instance doesn't declare.

**Errors:**

- `range must be [first, last] byte offsets, first ≤ last`: `range` is not two whole numbers from 0, the first at most the last. A plain `Error`.
- `credentials callback failed`: your `credentials` query threw, or returned nothing usable for an S3 store (the other `CREDENTIALS` messages of `createUpload`). The code is `CREDENTIALS`.

**Behaviour:**

- An action can't hand your code a stream, so it hands you a link: fetch it with your action's own `fetch`, and a large object streams rather than filling memory.
- The link lives five minutes (never more than the provider's longest link), whatever the store's `linkTtl`. Its credentials are asked for with the purpose `"read"`. On Convex storage it is the file's serving URL.
- A `replacing` object gets no link until its new version is verified, as with [`downloadUrl`](downloads.md#downloadurl).

**Example:**

```ts
/** The first kilobyte of an object, read on the server. */
export const firstKilobyte = internalAction({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<ArrayBuffer | null> => {
    const link = await objects.read(ctx, id as ObjectId, { range: [0, 1023] });
    if (link === null) return null;
    const res = await fetch(link.url, { headers: link.headers });
    if (!res.ok) throw new Error(`read failed with HTTP ${res.status}`);
    return await res.arrayBuffer();
  },
});
```

**See also:** [`downloadUrl`](downloads.md#downloadurl), [Read bytes](../server-side.md#read-bytes).

## `head`

```ts
head(ctx: ActionCtx, ref: ObjectRef): Promise<ProviderMeta | null>;
```

What the provider holds for a registered object. It needs an action.

**Parameters:**

- `ctx` (`ActionCtx`), required.
- `ref` ([`ObjectRef`](types.md#objectref)), required. The object, by id or `{ store, key, tenant? }`.

**Returns:** `Promise<ProviderMeta | null>`: the provider's size, ETag, content type and last-modified time ([`ProviderMeta`](types.md#providermeta)), or `null` for a ref that names no registered object, an object that is not `ready` (a `replacing` one included: its key may hold new, unverified bytes), one in a store this instance doesn't declare, or one the provider no longer has.

**Errors:**

- `credentials callback failed`: as for `read`. The code is `CREDENTIALS`.
- `HEAD can't measure the object`: on an S3 store, the reply had no `content-length` or a weak ETag, which a proxy that compresses replies on the way sends, and so had a second `HEAD` that takes gzip (which measures an object stored with a `content-encoding` of its own on a store that decompresses it for other clients). The code is `PROVIDER`, with `providerCode: "UnmeasuredReply"` and no `status`, so the component's own work (verification, copies) retries it as it does a network failure; `head` never returns a size of 0 or a weak ETag for such a reply.

A provider error other than a missing object throws, as `PROVIDER`, scrubbed of credentials.

**Behaviour:**

- It asks the provider, not the register: compare its answer with [`get`](register.md#get) to see drift for one object. For a whole prefix, use [`reconcile`](jobs.md#reconcile).
- Its credentials are asked for with the purpose `"read"`.

**Example:**

```ts
/** What the provider holds for an object: size, etag, type, last modified. */
export const providerView = internalAction({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<ProviderMeta | null> =>
    await objects.head(ctx, id as ObjectId),
});
```

**See also:** [Ask the provider](../server-side.md#ask-the-provider).

## `listProvider`

```ts
listProvider(ctx: ActionCtx, input: ListProviderInput): Promise<{ items: { key: string; size: number; etag: string; lastModified: number; contentType?: string }[]; cursor?: string }>;
```

One page of what the provider holds under a prefix, registered or not. It needs an action.

**Parameters:**

- `ctx` (`ActionCtx`), required.
- `input` ([`ListProviderInput`](types.md#listproviderinput)), required. Its fields:
  - `store` (`string`), required. A store name from the `stores` option.
  - `prefix` (`string`), required. Where to list, under the store's `keyPrefix`. `""` is allowed when the `keyPrefix` is empty.
  - `cursor` (`string`), optional. The `cursor` of the previous page. Without it, the first page.
  - `limit` (`number`), default `1000`. The most keys in the page, a whole number from 1 to 1000.

**Returns:** a page: `items`, each a key with its `size` in bytes, `etag` and `lastModified` (epoch milliseconds), and its `contentType` where the provider's listing says it (an `app` store's files do; S3 listings do not), and a `cursor` for the next page, absent on the last.

**Errors:**

- `unknown store "`: `store` is not declared. The code is `NOT_FOUND`.
- `invalid prefix: not well-formed`: `prefix` holds a lone surrogate (it is not well-formed Unicode), which no key may hold. The code is `KEY_INVALID`.
- `invalid prefix: "`: `prefix` is not under the store's `keyPrefix`. The code is `KEY_INVALID`.
- `list it with an empty prefix`: the store is an `app` store and `prefix` is not `""`. The code is `KEY_INVALID`; the message reads `invalid prefix: store "<store>" is on the app's storage, which has no key prefixes: list it with an empty prefix`.
- `limit must be a whole number from 1 to`: `limit` is out of range. A plain `Error`.
- `is not supported by this store`: the store is on the component's own Convex storage (`provider: "convex"`), which can't list. The code is `CAPABILITY`, with `data.capability` `list`.
- `credentials callback failed`: as for `read`. The code is `CREDENTIALS`.

**Behaviour:**

- It lists the provider, not the register. Your app's own queries read the register with [`list`](register.md#list) and [`get`](register.md#get); this is for audits, and for what [`adopt`](jobs.md#adopt) and [`reconcile`](jobs.md#reconcile) do as jobs.
- Its credentials are asked for with the purpose `"list"`.
- On an `app` store it lists your app's whole file storage, every file whether an object holds it or not, in the order the files were created: each key is a storage id, its `etag` the file's `sha256` and its `lastModified` the file's creation time.

**Example:**

```ts
/** One page of what is in the bucket under `prefix`, registered or not. */
export const bucketPage = internalAction({
  args: { prefix: v.string(), cursor: v.optional(v.string()) },
  handler: async (ctx, { prefix, cursor }) =>
    await objects.listProvider(ctx, {
      store: "uploads",
      prefix,
      ...(cursor === undefined ? {} : { cursor }),
    }),
});
```

**See also:** [List the bucket](../server-side.md#list-the-bucket).

## `deletePrefix`

```ts
deletePrefix(ctx: MutationCtx | ActionCtx, input: DeletePrefixInput): Promise<string>;
```

Delete every registered object under a prefix whose tenant is the one passed, as a job. It works from a mutation or an action, and returns the job's id.

**Parameters:**

- `ctx` (`MutationCtx | ActionCtx`), required.
- `input` ([`DeletePrefixInput`](types.md#deleteprefixinput)), required. Its fields:
  - `store` (`string`), required. A store name from the `stores` option.
  - `prefix` (`string`), required. Under the store's `keyPrefix`.
  - `tenant` (`string`), optional. Whose objects to delete. Without it, only objects without a tenant, as lookups by key see them.

**Returns:** `Promise<string>`: the job's id. Watch it with [`job`](jobs.md#job) and [`jobItems`](jobs.md#jobitems).

**Errors:**

- `unknown store "`: `store` is not declared. The code is `NOT_FOUND`.
- `invalid prefix: not well-formed`: `prefix` holds a lone surrogate (it is not well-formed Unicode), which no key may hold. The code is `KEY_INVALID`.
- `invalid prefix: "`: `prefix` is not under the store's `keyPrefix`. The code is `KEY_INVALID`.
- `deletePrefix takes only the empty prefix, every object`: the store is an `app` store and `prefix` is not `""`: storage ids have no prefixes. The code is `KEY_INVALID`; the message reads `invalid prefix: store "<store>" is on the app's storage, which has no key prefixes: deletePrefix takes only the empty prefix, every object`, and no job is created.

**Behaviour:**

- It works over the register, never the provider's listing: bytes nobody registered stay in the bucket, and [`reconcile`](jobs.md#reconcile) finds them.
- Each object is deleted as [`delete`](register.md#delete) deletes it: `deleting`, its provider delete retried until it succeeds, then a tombstone, its quota released, `onDeleted` queued. Keys go to the provider in batches of 1000, or one by one on a provider without `batchDelete`. One-by-one deletes run on the component's own `cleanup` Workpool. On a provider without `batchDelete` a job has at most 500 one-by-one deletes outstanding: it reads no further into the prefix until some finish. With `batchDelete`, some objects are still deleted one by one (those with an open multipart upload, those whose key the provider refused, and a whole batch whose step ran out of retries), so the bound is looser: about 1 500 at worst.
- The job is `done` only once every object it took is a tombstone, so when it reports `done` the bytes are gone. A provider delete that keeps failing keeps the job `running`, with that object's item `queued`: once its retries on the `cleanup` pool run out, it is tried again on the `cleanup` pool an hour later, and hourly after that until it succeeds.

**Example:**

```ts
/** Deletes everything the tenant has under one project, as a job. */
export const deleteProject = mutation({
  args: { project: v.string() },
  handler: async (ctx, { project }): Promise<string> => {
    const { tenant } = await memberOf(ctx);
    if (project === "" || project.includes("/")) {
      throw new Error("not a project name");
    }
    return await objects.deletePrefix(ctx, {
      store: "team",
      prefix: `${tenant}/projects/${project}/`,
      tenant,
    });
  },
});
```

**See also:** [Delete a prefix](../housekeeping.md#delete-a-prefix), [`deleteMany`](register.md#deletemany).
