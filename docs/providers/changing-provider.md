# Changing provider

This page moves a store's objects to another provider, keeping every object's id, so that changing provider is a data job rather than a code change.

## Why ids make this a data job

Your app refers to objects by id (or by `{ store, key }`), never by provider URL. A **move** repoints each object to its new store once its bytes there are verified, and then deletes the source, so the id, and every reference your tables hold to it, stays the same. Links your app signs afterwards point at the new provider.

## Steps

**Declare the destination store** next to the old one, with its credentials, and run the [bucket check](../bucket-check.md) on it:

```ts
/** Cold copies on Backblaze B2. */
export const archive: StoreInput = {
  provider: "b2",
  region: "eu-central-003",
  bucket: "my-app-archive",
};
```

**Send new uploads to the destination.** Change the store your upload functions name, so nothing new lands at the source while the move runs.

**Move what is there**, as a job over the register: every registered object under the prefix (`""` for the whole store), copied server-side or streamed as [Copy and move](../copy-and-move.md#how-the-bytes-travel) describes:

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

**Watch the job** with [`job`](../reference/jobs.md#job) until it is `done`, and look at any failed items with [`jobItems`](../reference/jobs.md#jobitems) and `status: "failed"`. Move each failed object again, by id, once you have seen why it failed.

**Remove the old store** from your declarations once nothing is registered there, and delete the bucket at the provider when you are sure.

## What to expect

- A move fires no hooks: [`onUploaded`](../reference/hooks.md#onuploaded) and [`onDeleted`](../reference/hooks.md#ondeleted) are for new and gone objects, and a moved object is neither.
- Each object keeps its metadata, content type, owner, tenant and expiry. Its key is chosen afresh by the destination store, as for an upload, unless you pass `to.keyPrefix` (on a provider with `appKeys`), which keeps each key under that prefix instead.
- Across providers the bytes stream through Convex actions; objects over the destination's [`streamCopyMax`](../reference/stores.md#storesstreamcopymax) go up in parts, one per step, and resume after a failure. Large stores take time, and cost the egress of the source provider.
- An object replaced while it is being moved fails that item (each copy pins its source's ETag); move it again.
- Under a quota, a move within one store counts each object twice until it finishes. A move to another store counts it against the destination's quota.
- Moving to or from Convex storage on a self-hosted backend needs `CONVEX_CLOUD_ORIGIN` reachable from inside the backend ([Self-hosting](../self-hosting.md)).

The same job moves objects between two buckets of one provider (server-side, no bytes through Convex, when one key reaches both), or from Convex storage into a bucket as an app outgrows it.
