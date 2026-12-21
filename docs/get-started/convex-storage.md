# Convex file storage

This page declares a store on Convex's own file storage, the quickest way to start because it needs no bucket and no key, and says what such a store can't do. The files live in the component's storage, apart from your app's; for files your app already keeps, registered where they are, see [Your app's own file storage](app-storage.md).

## The store

The files live in the component's own file storage, in your deployment. There is nothing to create and no credentials to return:

```ts
/** Images and PDFs in this deployment's own file storage: no bucket, no keys. */
export const media: StoreInput = {
  provider: "convex",
  maxSize: "50 MB",
  accept: ["image/*", "application/pdf"],
};
```

Uploads work as on any store: [`createUpload`](../reference/uploads.md#createupload) registers the object and returns an upload URL (a target of kind `convex`), the browser `POST`s the file to it, and Convex answers with a storage id, which goes back with [`completeUpload`](../reference/uploads.md#completeupload):

```ts
/** An upload to this deployment's file storage: finish it with its `storageId`. */
export const startMediaUpload = mutation({
  args: { contentType: v.string(), size: v.number() },
  handler: async (
    ctx,
    { contentType, size },
  ): Promise<{ id: ObjectId; target: UploadTarget }> => {
    const owner = await ownerOf(ctx);
    return await objects.createUpload(ctx, {
      store: "media",
      owner,
      contentType,
      size,
    });
  },
});
```

The `finishUpload` mutation of [Get started](README.md#a-first-upload) passes the storage id on, and in React [`useUpload`](../reference/react.md#useupload) returns it in what `complete` receives:

```tsx
/** Uploads to Convex storage: the same hook, and the storage id goes to `finishUpload`. */
export function MediaUpload() {
  const startMediaUpload = useMutation(api.readmeExamples.startMediaUpload);
  const finishUpload = useMutation(api.readmeExamples.finishUpload);
  const { upload, state } = useUpload({
    create: (file) =>
      startMediaUpload({ contentType: file.type, size: file.size }),
    complete: ({ id, storageId }) =>
      finishUpload(storageId === undefined ? { id } : { id, storageId }),
  });
  return (
    <input
      type="file"
      accept="image/*,application/pdf"
      disabled={state === "uploading"}
      onChange={(e) => {
        const file = e.target.files?.[0];
        if (file) upload(file).catch(() => {});
      }}
    />
  );
}
```

`completeUpload` refuses a storage id already used by another live object, and a file stored before the upload was registered, so a caller can't claim someone else's file as their upload.

## What it can't do

Convex file storage has the fewest capabilities of any store ([Capabilities](../providers/README.md)):

- **No keys of your own.** Convex names each file by its storage id, which becomes the object's key. [`keyPrefix`](../reference/stores.md#storeskeyprefix) must be empty, and an upload with a `key` throws `CAPABILITY`.
- **Links don't expire.** A download link is the file's serving URL: unguessable, but not time-limited. [`downloadUrl`](../reference/downloads.md#downloadurl) with a `ttl` throws `CAPABILITY expiringLinks`; without one it returns the URL. Decide whether the caller may read the object before you hand it over, as on any store.
- **No listing**, so no [`adopt`](../reference/jobs.md#adopt), [`reconcile`](../reference/jobs.md#reconcile) or [`listProvider`](../reference/server-side.md#listprovider). Files already in your app's own storage can be adopted in place on an `app` store instead: [Your app's own file storage](app-storage.md).
- **No multipart.** One upload carries the whole file, up to the store's limit. That limit (`maxSinglePut`) is set to 2 GiB as a placeholder until a live probe confirms Convex's own; set [`maxSize`](../reference/stores.md#storesmaxsize) to what you mean to allow.
- **No stored headers, no response overrides.** [`cacheControl`](../reference/stores.md#storescachecontrol), a `contentDisposition` on upload, and a download `filename` are all refused.
- **No public URLs** ([`publicBaseUrl`](../reference/stores.md#storespublicbaseurl)).

Server-side work works: [`put`](../reference/server-side.md#put), [`read`](../reference/server-side.md#read) and [`head`](../reference/server-side.md#head), deletes, and copies and moves into and out of Convex storage, which stream through an action as for any other provider ([Copy and move](../copy-and-move.md)).

## Files nobody finished

A browser that `POST`s a file and never calls `finishUpload` leaves a file in storage. The pending object is swept when its [`pendingTtl`](../reference/stores.md#storespendingttl) (24 hours by default) runs out, but Convex storage can't be listed by key, so the component also runs an incremental sweep over its own file storage: a file older than the longest `pendingTtl` of your Convex stores plus [`uploadTtl`](../reference/stores.md#storesuploadttl) plus an hour, that no object, pending upload or replacement holds, is deleted. Until then such files cost storage. They can't be reached through the component: a link is signed only for a registered object, and a serving URL can't be derived from a storage id alone.

The sweep runs only while there are files to check, and starts again on every write to Convex storage.

## Self-hosted deployments

Copies and moves into or out of Convex storage fetch the deployment's own storage URLs from inside an action, so on a self-hosted backend `CONVEX_CLOUD_ORIGIN` must be reachable from inside the backend: [Self-hosting](../self-hosting.md). What an export and import carry for these files is there too.
