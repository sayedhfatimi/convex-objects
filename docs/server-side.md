# Server-side work

This page covers what your own actions do with objects directly, without a browser: writing a small object in one step, reading bytes, asking the provider about an object, and listing a bucket.

These four run in actions only, because each calls the provider. They are for code your app trusts (an internal action, a cron, a worker's request your app has authorised), and every object they write is registered like any upload.

## Write a small object

[`put`](reference/server-side.md#put) writes a body of at most 5 MiB and registers it in one step, returning its id once it is `ready`. It suits control objects, settings and manifests, not media. A `put` to a key already registered (for the same tenant) replaces that object, keeping its id, and runs [`onUploaded`](reference/hooks.md#onuploaded) with `replaced: true`; on an [`immutable`](reference/stores.md#storesimmutable) store that throws `IMMUTABLE`:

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

A store's [`cacheControl`](reference/stores.md#storescachecontrol) is written with the object. The [worker outputs guide](guides/worker-outputs.md) uses `put` for a run's manifest.

## Read bytes

[`read`](reference/server-side.md#read) returns a fresh signed `GET`, valid for five minutes, and the headers to fetch it with: pass a `range` (inclusive byte offsets) to read part of an object. It returns `null` for an object that isn't registered or isn't `ready`. Fetching is your action's own `fetch`, so a large object streams rather than filling memory:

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

## Ask the provider

[`head`](reference/server-side.md#head) asks the provider what it holds for a registered, `ready` object: its size, ETag, content type and last-modified time, or `null` when the object isn't registered, isn't ready, or is missing at the provider:

```ts
/** What the provider holds for an object: size, etag, type, last modified. */
export const providerView = internalAction({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<ProviderMeta | null> =>
    await objects.head(ctx, id as ObjectId),
});
```

## List the bucket

[`listProvider`](reference/server-side.md#listprovider) lists the provider under a prefix, a page of up to 1000 keys at a time: what is in the bucket, registered or not. Your app's own queries read the register ([`list`](reference/register.md#list), [`get`](reference/register.md#get)); this is for adoption and audits. It needs a provider that can list (not the component's own Convex storage):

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

On an `app` store it lists your app's whole file storage, with the prefix `""` (any other is `KEY_INVALID`), in the order the files were created, each item with its `contentType` when the file has one ([Your app's own file storage](get-started/app-storage.md)).

To register what you find there, use [`adopt`](reference/jobs.md#adopt), and to compare the bucket with the register, [`reconcile`](reference/jobs.md#reconcile): [Adoption](adoption.md).

## Deletes from the server

[`delete`](reference/register.md#delete) and [`deleteMany`](reference/register.md#deletemany) work from mutations and actions alike, and [`deletePrefix`](reference/server-side.md#deleteprefix) deletes every registered object under a prefix as a job: [Housekeeping](housekeeping.md).
