# Your app's own file storage

This page declares a store on your app's own Convex file storage (`provider: "app"`): the files your app already keeps with `ctx.storage`, registered where they are, with their storage ids and URLs unchanged. It covers mounting the five functions the store calls, declaring it, registering a file your own code stored, adopting the files already there, letting go of one, and what the component deletes in your storage and what it never does.

## When to choose it

A `convex` store ([Convex file storage](convex-storage.md)) keeps its files in the component's own storage, which your app's code can't reach. An `app` store keeps them in your app's storage, beside everything else your app stores there. Choose it when:

- your app already has files in its storage and they must stay where they are: the same storage ids, the same `ctx.storage.getUrl` URLs, nothing copied;
- your own code goes on storing files (`ctx.storage.store` in an action or HTTP action) and you want the register's owners, tenants, quotas, expiry, links and deletes for them.

It can do what a `convex` store can, and two things more: it lists your files, so [`adopt`](../reference/jobs.md#adopt), [`reconcile`](../reference/jobs.md#reconcile) and [`listProvider`](../reference/server-side.md#listprovider) work on it, and it deletes them in batches ([`APP_CAPABILITIES`](../reference/types.md#app_capabilities)). Otherwise it has the same limits: no keys of your own (each object's key is its storage id), links that don't expire, no multipart, no public URLs, no stored headers and no server-side copy.

## Mount the functions

The component can't reach your app's storage itself, so the store calls five internal functions of your app. [`appStorageFunctions`](../reference/hooks.md#appstoragefunctions) builds them; export them from one file:

<!-- sample: condensed -->
```ts
// convex/appStorage.ts
import { appStorageFunctions } from "@sayedhfatimi/convex-objects";

export const { uploadUrl, fileUrls, fileMeta, filePage, deleteFiles } =
  appStorageFunctions();
```

They are internal: only your server code and the component, by function handle, can call them. **Keep the module's path** once objects exist: the component records the functions' handles with each object's configuration, and its background work (verification, deletes, expiry) calls them later, as it calls your [`credentials`](../reference/hooks.md#credentials) query.

## Declare the store

Pass the module as the [`appStorage`](../reference/objects-client.md#appstorage) option, and give the store `provider: "app"`. It takes what a `convex` store takes, and its `keyPrefix` must stay empty:

```ts
/** Photos in your app's own file storage: the files and their storage ids stay your app's. */
export const photos: StoreInput = {
  provider: "app",
  maxSize: "10 MB",
  accept: ["image/*"],
};
```

<!-- sample: condensed -->
```ts
export const objects = new Objects(components.objects, {
  credentials: internal.objects.credentials,
  appStorage: internal.appStorage,
  stores: { photos },
});

// Required even when no store needs a key: an app store never calls it.
export const credentials = internalQuery({
  args: credentialsArgs,
  handler: envCredentials({}),
});
```

`new Objects` throws at once if a store has `provider: "app"` and the `appStorage` option is missing.

> **Warning: one mount per app's storage.** Declare `app` stores in one mount of the component only. Every `app` store of a mount shares one key space, so one storage id is held by at most one object across them. Two mounts keep two separate registers: each could register the same file, and a delete through one would delete the file the other still serves.

## Uploads

Uploads work as on a `convex` store ([Convex file storage](convex-storage.md#the-store)): [`createUpload`](../reference/uploads.md#createupload) returns your app's own upload URL (a target of kind `convex`), the browser `POST`s the file to it, and [`completeUpload`](../reference/uploads.md#completeupload) takes the storage id Convex answered. The React hook is unchanged. `completeUpload` checks that the file exists, was stored after the upload was registered, and that no object of any `app` store holds it.

> **Warning: `completeUpload` takes the storage id from the caller.** On a `convex` store only the component's own upload URLs create files, but your app's storage also holds files your other code stored. A caller who completes their own upload with the id of a newer file that no object holds (another user's upload your app keeps in its own table, an import in progress) claims that file as theirs, and could later delete it. When your own code stored the file, call `register` instead, below: the storage id then never comes from a caller.

## Register a file your code stored

[`register`](../reference/register.md#register) registers one file that is already in your app's storage, under its storage id, as a `ready` object. Call it where your code stores the file, so the id is one it just got from `ctx.storage.store`, never a caller's argument. Here an action stores the bytes and a mutation registers them, in one transaction with the app's own row for the file. Bytes passed as a function's argument are bounded by Convex's limit on argument size, which is why the store's `maxSize` above is 10 MB; for larger files, use an upload.

```ts
/** Takes a photo's bytes and stores them itself, so the storage id it registers is never a caller's. */
export const uploadPhoto = action({
  args: { bytes: v.bytes(), contentType: v.string() },
  handler: async (ctx, { bytes, contentType }): Promise<ObjectId> => {
    const owner = await ownerOf(ctx);
    const storageId = await ctx.storage.store(
      new Blob([bytes], { type: contentType }),
    );
    try {
      return await ctx.runMutation(internal.readmeExamples.savePhoto, {
        owner,
        storageId,
      });
    } catch (error) {
      // Refused (too large, not an image, over quota): the file is still
      // yours, and nothing holds it.
      await ctx.storage.delete(storageId);
      throw error;
    }
  },
});

/** Registers a photo your code just stored, in one transaction with your own row for it. */
export const savePhoto = internalMutation({
  args: { owner: v.string(), storageId: v.id("_storage") },
  handler: async (ctx, { owner, storageId }): Promise<ObjectId> => {
    const id = await objects.register(ctx, {
      store: "photos",
      key: storageId,
      owner,
    });
    await ctx.db.insert("userFiles", { owner, storageId });
    return id;
  },
});
```

`register` works from a mutation or an action, on `app` stores only. It reads the file's size, `sha256` and type from your storage, and checks it as an upload is checked: the store's `maxSize`, its `accept` and its quota. Each refusal comes before anything is written, and none deletes the file: it is yours. No [`onUploaded`](../reference/hooks.md#onuploaded) runs, since your own code already knows (record what you need in the same mutation, as above), and the store's `expireAfter` doesn't apply: pass `expiresAt` for an object that should expire.

## Adopt what is already there

[`adopt`](../reference/jobs.md#adopt) registers the files already in your app's storage, as a job. The prefix is always `""`: storage ids have no prefixes. Give it an owner query that answers each file's owner from your own tables, and `null` for a file that is none of this store's business:

```ts
/** Registers the files already in your app's storage that a `userFiles` row names. */
export const adoptPhotos = internalMutation({
  args: {},
  handler: async (ctx): Promise<string> =>
    await objects.adopt(ctx, {
      store: "photos",
      prefix: "", // the app's storage has no prefixes
      owner: internal.readmeExamples.photoOwners,
    }),
});

/** Each file's owner, from your `userFiles` row; `null` skips a file no row names. */
export const photoOwners = internalQuery({
  args: { store: v.string(), keys: v.array(v.string()) },
  handler: async (ctx, { keys }): Promise<(string | null)[]> =>
    await Promise.all(
      keys.map(async (key) => {
        const storageId = ctx.db.system.normalizeId("_storage", key);
        if (storageId === null) return null;
        const row = await ctx.db
          .query("userFiles")
          .withIndex("by_storageId", (q) => q.eq("storageId", storageId))
          .first();
        return row?.owner ?? null;
      }),
    ),
});
```

Adopted objects keep the file's content type. A file an upload in flight may still claim is skipped, and a later run takes it. [Adoption](../adoption.md#your-apps-own-file-storage) has the details, and a warning about a fixed owner.

## Let go without deleting

[`forget`](../reference/register.md#forget) takes an object out of the register and leaves its file where it is: for a file registered into the wrong store or adopted by mistake, or one your app deleted itself (its object would otherwise stay `ready`):

```ts
/** Lets go of a photo registered by mistake, or one your app deleted itself: its file is not touched. */
export const forgetPhoto = internalMutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<null> => {
    await objects.forget(ctx, id as ObjectId);
    return null;
  },
});
```

The object becomes a tombstone with `forgotten: true`, its quota share is released, and no [`onDeleted`](../reference/hooks.md#ondeleted) runs, because `forget` deletes nothing of its file (strays the object already owed, such as a previous version a verified `replace` queued, are still cleaned). `forget` works on every store, and is meant for `app` and S3 stores: on a component (`convex`) store the file stays in the component's own storage, where the orphan sweep may delete it, and it can't be adopted again (a `convex` store can't be listed).

## What the component deletes in your storage

Your app's storage holds files the register has never seen, so the component deletes a file there only when told to, or when it wrote the file itself. It deletes:

- a registered file (an upload it verified, a file you registered or adopted) on [`delete`](../reference/register.md#delete), [`deleteMany`](../reference/register.md#deletemany), [`deletePrefix`](../reference/server-side.md#deleteprefix) and expiry;
- the previous version of an object once a [`replace`](../reference/uploads.md#replace) of it is verified;
- a [`move`](../reference/jobs.md#move)'s source, once the object is repointed;
- a file it wrote itself ([`put`](../reference/server-side.md#put), a copy or move into the store, a URL transfer) that it then couldn't record, or that failed verification;
- the [bucket check](../reference/check.md#check)'s probe file, which it writes, reads back and deletes.

It never deletes:

- a file a caller named with `completeUpload` that was never verified: when its upload or replacement fails verification, the object's `failure` ends `; the file <id> was left in the app's storage`, and a delete or expiry of the object while it awaits verification leaves the file too;
- a file another object of any `app` store holds;
- a file no object holds that the component didn't write. There is no sweep of your storage, as there is of the component's own ([Housekeeping](../housekeeping.md#uploads-nobody-finished)).

A file the component wrote is lost to a crash between its write and its delete, as on any provider.

### Files left for you to clean up

Two kinds of file stay in your storage with nothing registered for them, and are yours to delete:

1. **Failed uploads.** An `app` object that is `failed` with a `failure` ending `was left in the app's storage` names its file by its `key`. Its storage id came from a caller, so before deleting it with `ctx.storage.delete`, check that none of your own tables uses it.
2. **Abandoned uploads.** A browser that `POST`s a file and never calls `completeUpload` leaves a file no object names: its upload, which never learned the file's id, is discarded when its `pendingTtl` runs out. Only a sweep of your own finds these: an internal mutation that pages `ctx.db.system.query("_storage")`, skips files newer than your `app` stores' longest `pendingTtl` plus their `uploadTtl` (an upload may still claim them), and deletes a file only when none of your tables names it and [`getByKey`](../reference/register.md#getbykey) finds no `ready`, `pending` or `replacing` object at it in any `app` store (for each tenant you use).

## Self-hosted deployments

Copies and moves into or out of an `app` store, and [`put`](../reference/server-side.md#put) and URL transfers on one, fetch your app's upload and serving URLs from inside a component action. On a self-hosted backend `CONVEX_CLOUD_ORIGIN` must be reachable from inside the backend: [Self-hosting](../self-hosting.md#copies-into-or-out-of-convex-storage).
