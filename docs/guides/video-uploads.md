# Video uploads

People upload videos of many gigabytes from the browser, watch a progress bar, and can cancel. A finished video appears in their library once it has been checked.

The key idea: a large file goes up as a multipart upload, which starts with a call to the provider, so your function that starts it is an action. The browser then sends the parts in parallel, each to its own signed link, and those links must live long enough for a slow connection to finish.

Every Convex sample here is copied from [`example/convex/guides/videoUploads.ts`](../../example/convex/guides/videoUploads.ts), and every React sample from [`example/web/guides/VideoUpload.tsx`](../../example/web/guides/VideoUpload.tsx); `bun run check` type-checks both and runs the flow as a test.

## Before you start

You need the set-up from [Get started](../get-started/README.md), and a bucket whose CORS rule exposes `ETag` (`ExposeHeaders: ETag`): the browser reads each part's ETag from the reply to its `PUT`, and without it every multipart upload fails ([Buckets](../get-started/buckets.md)). In the samples, `objects` is your client; put the functions in `convex/videos.ts`, add `library` to `defineSchema`, and use the builders from `./_generated/server`.

## The store

```ts
/**
 * Add to `stores` in `convex/objects.ts`. From 100 MiB a file goes up in
 * 64 MiB parts, and each part's link lives six hours, so a slow connection
 * finishes before its links expire.
 */
export const videos: StoreInput = {
  provider: "s3",
  region: "eu-west-2",
  bucket: "my-app-videos",
  accept: ["video/*"],
  maxSize: "20 GB",
  multipartThreshold: "100 MiB",
  partSize: "64 MiB",
  uploadTtl: "6h",
};
```

- [`multipartThreshold`](../reference/stores.md#storesmultipartthreshold) and [`partSize`](../reference/stores.md#storespartsize): from 100 MiB a file goes up in 64 MiB parts. Each part is a request of its own, so a failed part is retried alone, and several go at once.
- [`uploadTtl`](../reference/stores.md#storesuploadttl): every part's link is signed when the upload starts, and lives this long. The default, 15 minutes, is too short for a 20 GB file on a home connection, whose later parts would fail with HTTP 403 (the hook's error then says to raise `uploadTtl`). Six hours covers about 1 MB/s. A longer `uploadTtl` also leaves a single-`PUT` link reusable for longer, which matters less here: a multipart upload can't be changed once its parts are joined.

Its key, in your [`credentials`](../reference/hooks.md#credentials) query's map:

```ts
/** Its key, read from env vars: an entry in your `credentials` query's map. */
export const credentials = internalQuery({
  args: credentialsArgs,
  handler: envCredentials({
    videos: {
      accessKeyId: "AWS_ACCESS_KEY_ID",
      secretAccessKey: "AWS_SECRET_ACCESS_KEY",
    },
  }),
});
```

## Start, finish and cancel

`startVideoUpload` is an action. Called from a mutation, a multipart upload would throw `CAPABILITY`, because a mutation can't call the provider. It keeps the title in the object's metadata until the video is verified:

```ts
/** The signed-in caller's id. */
async function ownerOf(ctx: { auth: Auth }): Promise<string> {
  const identity = await ctx.auth.getUserIdentity();
  if (identity === null) throw new Error("not signed in");
  return identity.subject;
}

/** The caller's own upload, or the same error as for none. */
async function requireOwn(
  ctx: Pick<QueryCtx, "auth" | "runQuery">,
  id: string,
): Promise<ObjectInfo> {
  const owner = await ownerOf(ctx);
  const video = await objects.get(ctx, id as ObjectId);
  if (video?.owner !== owner) throw new Error("no such upload");
  return video;
}

/**
 * Starts the caller's video. An action, because a multipart upload starts
 * with a call to the provider: from a mutation it would throw `CAPABILITY`.
 */
export const startVideoUpload = action({
  args: { title: v.string(), contentType: v.string(), size: v.number() },
  handler: async (
    ctx,
    { title, contentType, size },
  ): Promise<{ id: ObjectId; target: UploadTarget }> => {
    const owner = await ownerOf(ctx);
    return await objects.createUpload(ctx, {
      store: "videos",
      owner,
      contentType,
      size,
      metadata: { title },
    });
  },
});
```

`finishVideoUpload` reports the parts' ETags; the component joins the parts at the provider and verifies the result like any upload:

```ts
/** Reports the caller's video sent, with each part's ETag; the component joins the parts and verifies the result. */
export const finishVideoUpload = mutation({
  args: {
    id: v.string(),
    parts: v.optional(
      v.array(v.object({ partNumber: v.number(), etag: v.string() })),
    ),
  },
  handler: async (ctx, { id, parts }): Promise<null> => {
    await requireOwn(ctx, id);
    await objects.completeUpload(ctx, {
      id: id as ObjectId,
      ...(parts === undefined ? {} : { parts }),
    });
    return null;
  },
});
```

When the person cancels, deleting the pending upload aborts its parts at the provider and releases its quota at once. Without it, the upload would wait out the store's [`pendingTtl`](../reference/stores.md#storespendingttl) before the sweep cleared it:

```ts
/** The caller gave up: deleting the pending upload aborts its parts and frees its quota now. */
export const cancelVideoUpload = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<null> => {
    const video = await requireOwn(ctx, id);
    if (video.status === "pending") await objects.delete(ctx, video.id);
    return null;
  },
});
```

## The page

[`useUpload`](../reference/react.md#useupload) sends the parts four at a time, reports progress across all of them (0 to 100), and stops every part in flight on `abort()`. The page keeps the id of the upload in flight, so Cancel can delete it too:

```tsx
export function VideoUploader() {
  const start = useAction(api.guides.videoUploads.startVideoUpload);
  const finish = useMutation(api.guides.videoUploads.finishVideoUpload);
  const cancel = useMutation(api.guides.videoUploads.cancelVideoUpload);
  const [title, setTitle] = useState("");
  // The id of the upload in flight, so Cancel can delete it.
  const current = useRef<string | null>(null);
  const { upload, progress, state, error, abort } = useUpload({
    create: async (file) => {
      current.current = null; // a new upload: forget the last one's id
      const started = await start({
        title,
        contentType: file.type,
        size: file.size,
      });
      current.current = started.id;
      return started;
    },
    complete: ({ id, parts }) =>
      finish(parts === undefined ? { id } : { id, parts }),
  });
  const busy = state === "uploading" || state === "completing";
  return (
    <section>
      <input value={title} onChange={(e) => setTitle(e.target.value)} />
      <input
        type="file"
        accept="video/*"
        disabled={busy || title === ""}
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) upload(file).catch(() => {}); // shown from `error`
        }}
      />
      {busy && <progress value={progress} max={100} />}
      {state === "uploading" && (
        <button
          type="button"
          onClick={() => {
            abort(); // stops every part in flight
            const id = current.current;
            if (id !== null) cancel({ id }); // frees the parts and the quota now
          }}
        >
          Cancel
        </button>
      )}
      {state === "done" && "Uploaded. It appears in your library once checked."}
      {error && error.name !== "AbortError" && error.message}
    </section>
  );
}
```

The hook's `upload` rejects with an `AbortError` when cancelled, which the page doesn't show as an error.

## The library

A video joins its owner's library only once it is verified, from [`onUploaded`](../reference/hooks.md#onuploaded):

```ts
/** Your table: each person's finished videos. */
export const library = defineTable({
  owner: v.string(),
  object: v.string(), // the component's object id
  title: v.string(),
  size: v.number(),
}).index("by_owner", ["owner"]);
```

```ts
/** Set as `onUploaded`: a verified video joins the owner's library. */
export const onUploaded = internalMutation({
  args: vUploadedEvent,
  handler: async (ctx, event): Promise<null> => {
    if (event.store !== "videos" || event.replaced) return null;
    const info = await objects.get(ctx, event.id);
    const title = info?.metadata?.title;
    await ctx.db.insert("library", {
      owner: event.owner,
      object: event.id,
      title: typeof title === "string" ? title : "untitled",
      size: event.size,
    });
    return null;
  },
});

/** The caller's finished videos, newest first. */
export const myVideos = query({
  args: {},
  handler: async (ctx) => {
    const owner = await ownerOf(ctx);
    return await ctx.db
      .query("library")
      .withIndex("by_owner", (q) => q.eq("owner", owner))
      .order("desc")
      .take(50);
  },
});
```

To play one, sign a link for its `object` in a query with a ticking `at`, as [Downloads](../downloads.md#links-signed-in-a-query-and-the-ticking-at) shows; a player left open keeps a working link.
