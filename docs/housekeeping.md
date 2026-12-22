# Housekeeping

This page covers what happens to objects over time: expiry, deletes and their tombstones, uploads nobody finished, and deleting everything under a prefix.

None of it needs a cron of yours. Each object schedules its own next check (when its upload runs out, when it expires, when its tombstone is due for purging), so nothing scans the register.

## Expiry

An object can carry an `expiresAt` (milliseconds since the epoch), and a store can give every new object one with [`expireAfter`](reference/stores.md#storesexpireafter). When it comes, the object is deleted exactly as [`delete`](reference/register.md#delete) would delete it: its bytes go, it becomes a tombstone and [`onDeleted`](reference/hooks.md#ondeleted) runs.

```ts
/** Short-lived files: each is deleted a week after its upload. */
export const scratch: StoreInput = {
  provider: "r2",
  accountId: "your-cloudflare-account-id",
  bucket: "my-app-scratch",
  keyPrefix: "tmp/",
  expireAfter: "7d",
};
```

An upload's own `expiresAt` wins over the store's `expireAfter`:

```ts
/** A scratch upload that lives a day, not the store's week. */
export const startScratchUpload = mutation({
  args: { contentType: v.string(), size: v.number() },
  handler: async (
    ctx,
    { contentType, size },
  ): Promise<{ id: ObjectId; target: UploadTarget }> => {
    const owner = await ownerOf(ctx);
    return await objects.createUpload(ctx, {
      store: "scratch",
      owner,
      contentType,
      size,
      expiresAt: Date.now() + 24 * 60 * 60_000,
    });
  },
});
```

`expireAfter` counts from when the first upload is verified, and applies at the first upload only. A [`replace`](reference/uploads.md#replace) keeps the expiry the object had (or none) unless it passes its own `expiresAt`, which takes effect once the new version is verified. A move keeps the object's expiry too.

[`updateMetadata`](reference/register.md#updatemetadata) changes a `ready` object's expiry later: a new `expiresAt` moves it, earlier or later, and `null` clears it. The store's `expireAfter` is not applied again:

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

A time already past deletes the object at once. On an [`immutable`](reference/stores.md#storesimmutable) store an expiry is allowed too: the object is deleted then, and its key stays taken.

## Deletes and tombstones

`delete` (and [`deleteMany`](reference/register.md#deletemany), 500 per transaction, split from an action) takes ids or `{ store, key, tenant? }` refs:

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

The object becomes `deleting` at once, so it gets no more links, and the provider delete is queued. It is retried until it succeeds (after the retries run out, again an hour later, and so on). Then the object becomes a **tombstone** (`deleted`), its quota is released and `onDeleted` runs. An unknown ref, or an object already deleting or deleted, is left alone, so a repeated delete is harmless. A `pending` upload can be deleted too: its multipart upload, if any, is aborted.

[`forget`](reference/register.md#forget) is the other way out of the register: the object becomes a tombstone at once (`forgotten: true`) and its quota is released. `forget` itself deletes nothing of the object's file, so no `onDeleted` runs; strays the object already owed (such as a previous version a verified `replace` queued for deletion) are still cleaned. It is for an object registered by mistake, or whose file your app deleted itself, on an `app` or S3 store. On a `convex` store the file stays in the component's own storage, where the orphan sweep may delete it, and it can't be adopted again (a `convex` store can't be listed).

Tombstones stay listable for the store's [`tombstoneRetention`](reference/stores.md#storestombstoneretention) (30 days by default), so your app can see what was removed and when, and are then purged. A failed upload is kept the same way once its stray bytes are cleaned up, a cleanup that starts as soon as it fails. On an [`immutable`](reference/stores.md#storesimmutable) store whose keys your app chooses (an S3 store) the key stays taken after the purge; on Convex storage (`convex` and `app` stores) only the same file can be registered at it again.

## Uploads nobody finished

A `pending` object whose [`pendingTtl`](reference/stores.md#storespendingttl) (24 hours by default) runs out is swept: if valid bytes arrived, it completes as if [`completeUpload`](reference/uploads.md#completeupload) had been called (`completedBy: "sweep"`); otherwise any multipart upload is aborted, stray bytes are deleted and the object fails. An upload whose single-`PUT` link is still live waits until it expires first. Keep `pendingTtl` longer than your slowest upload plus its report.

Convex storage has one more sweep, for files uploaded and never registered: [Convex file storage](get-started/convex-storage.md#files-nobody-finished). Your app's own file storage (`app` stores) is never swept: a file no object holds there may be any of your app's, so finding and deleting abandoned uploads is your app's ([Files left for you to clean up](get-started/app-storage.md#files-left-for-you-to-clean-up)). On an `app` store a failed upload also keeps its file, when a caller named it.

## Delete a prefix

[`deletePrefix`](reference/server-side.md#deleteprefix) deletes every registered object under a prefix whose tenant is the one passed, as a job over the register (never the provider's listing), and returns its id:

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

Each object is deleted as `delete` deletes it, and keys go to the provider in batches of 1000 where it supports batch deletes. The job is **`done` only once every object it took is a tombstone**, so when it reports done the bytes are gone. A provider delete that keeps failing keeps the job `running`, retried hourly, with that object's item `queued`.

It deletes only what is registered. Bytes nobody registered stay in the bucket; [`reconcile`](reference/jobs.md#reconcile) finds them ([Adoption](adoption.md#find-drift)).
