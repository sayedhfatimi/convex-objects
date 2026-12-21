# Get started

This page takes you from installing the component to a first file uploaded from the browser and downloaded again, on one store.

## Install

```sh
bun add @sayedhfatimi/convex-objects
# or: npm install @sayedhfatimi/convex-objects
```

Requires `convex` `^1.51.1`. React (18 or 19) is needed only for the `@sayedhfatimi/convex-objects/react` subpath. Mount the component in `convex/convex.config.ts`:

<!-- sample: condensed -->
```ts
import { defineApp } from "convex/server";
import objects from "@sayedhfatimi/convex-objects/convex.config.js";

const app = defineApp();
app.use(objects);

export default app;
```

## One store and its credentials

Write `convex/objects.ts`: one [`Objects`](../reference/objects-client.md#objects) client for the whole app, the stores it uses, and the [`credentials`](../reference/hooks.md#credentials) query that hands the component each store's key when it needs it. This one declares a single private store on Cloudflare R2 and reads its key from two environment variables:

<!-- sample: condensed -->
```ts
// convex/objects.ts
import {
  credentialsArgs,
  envCredentials,
  Objects,
} from "@sayedhfatimi/convex-objects";
import { components, internal } from "./_generated/api";
import { internalQuery } from "./_generated/server";

export const objects = new Objects(components.objects, {
  credentials: internal.objects.credentials,
  stores: {
    uploads: {
      provider: "r2",
      accountId: "your-cloudflare-account-id",
      bucket: "my-app-uploads",
      maxSize: "2 GB",
    },
  },
});

/** The only place a secret is read: per call, used in memory, never stored. */
export const credentials = internalQuery({
  args: credentialsArgs,
  handler: envCredentials({
    uploads: {
      accessKeyId: "R2_ACCESS_KEY_ID",
      secretAccessKey: "R2_SECRET_ACCESS_KEY",
    },
  }),
});
```

Set the two variables on your deployment (`bunx convex env set R2_ACCESS_KEY_ID …`). The bucket needs a CORS rule before a browser can upload to it, and a key scoped to it: [Buckets](buckets.md) has both for each provider, and the [bucket check](../bucket-check.md) tells you what is still wrong. To try the component without a bucket, declare a store on Convex's own file storage instead: [Convex file storage](convex-storage.md). For files your app already keeps in its own Convex storage, registered where they are, see [Your app's own file storage](app-storage.md).

Every store is checked when `Objects` is constructed, so a declaration the provider can't serve (an R2 store without [`accountId`](../reference/stores.md#storesaccountid), a [`cacheControl`](../reference/stores.md#storescachecontrol) on a provider that drops it) fails when your functions load, not at the first upload.

## A first upload

The component can't tell who is calling: your functions decide. Each public function works out the caller from `ctx.auth` and passes them as the `owner`; a client never names the owner itself.

```ts
/** The signed-in caller's id: the owner of everything they upload. */
async function ownerOf(ctx: { auth: Auth }): Promise<string> {
  const identity = await ctx.auth.getUserIdentity();
  if (identity === null) throw new Error("not signed in");
  return identity.subject;
}

/** The caller's own object, or `null`: someone else's reads as unknown. */
async function mine(
  ctx: Pick<QueryCtx, "auth" | "runQuery">,
  id: string,
): Promise<ObjectInfo | null> {
  const owner = await ownerOf(ctx);
  const object = await objects.get(ctx, id as ObjectId);
  return object?.owner === owner ? object : null;
}

/** As `mine`, throwing the same error for someone else's object as for none. */
async function requireMine(
  ctx: Pick<QueryCtx, "auth" | "runQuery">,
  id: string,
): Promise<ObjectInfo> {
  const object = await mine(ctx, id);
  if (object === null) throw new Error("no such file");
  return object;
}
```

An upload is two calls with the bytes in between. `startUpload` registers a `pending` object and returns where the browser sends its bytes (a signed `PUT` straight to the bucket); `finishUpload` reports them sent, and the component checks what arrived (it exists, fits [`maxSize`](../reference/stores.md#storesmaxsize), has the declared type) before the object becomes `ready`:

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

In the browser, [`useUpload`](../reference/react.md#useupload) from `@sayedhfatimi/convex-objects/react` runs both, sends the bytes with progress, and picks a single `PUT`, a multipart upload or a Convex upload from what `startUpload` returned:

```tsx
/** Uploads one file through your two mutations, with progress. */
export function UploadButton() {
  const startUpload = useMutation(api.readmeExamples.startUpload);
  const finishUpload = useMutation(api.readmeExamples.finishUpload);
  const { upload, progress, state, error } = useUpload({
    create: (file) =>
      startUpload({
        contentType: file.type || "application/octet-stream",
        size: file.size,
      }),
    complete: (sent) => finishUpload(sent),
  });
  return (
    <label>
      <input
        type="file"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) upload(file).catch(() => {}); // kept in `error`
        }}
      />
      {state === "uploading" && ` ${Math.round(progress)}%`}
      {error && ` ${error.message}`}
    </label>
  );
}
```

## A first download

A download link is signed only for an object the register holds and that is `ready`; anything else gets `null`. Sign it in a query, so the page updates when the object does, and pass a ticking clock from `useTimeBucket()`:

```ts
/**
 * A link to the caller's file, or `null`. Pass `useTimeBucket()` as `at`:
 * it ticks every five minutes, so this subscription re-runs and the page
 * never holds an expired link.
 */
export const fileUrl = query({
  args: { id: v.string(), at: v.number() },
  handler: async (ctx, { id, at }): Promise<string | null> => {
    if ((await mine(ctx, id)) === null) return null;
    return await objects.downloadUrl(ctx, id as ObjectId, { at });
  },
});
```

```tsx
/** A link that stays valid however long the page is open. */
export function FileLink({ id }: { id: string }) {
  const at = useTimeBucket(); // ticks every five minutes
  const href = useQuery(api.readmeExamples.fileUrl, { id, at });
  return href ? <a href={href}>Open</a> : null;
}
```

Why the clock matters is on [Downloads](../downloads.md): a subscribed query does not re-run as time passes.

## Next steps

- [What your app writes](../what-your-app-writes.md): the client, store declarations, the `credentials` query and the hooks, in full.
- [Buckets](buckets.md): the bucket, a scoped key and CORS on Amazon S3, R2, B2, MinIO and MaxIO.
- [Uploads](../uploads.md) and [Downloads](../downloads.md): what happens between the two calls, and how links are signed.
- [Guides](../guides/README.md): profile pictures, video uploads, and a worker writing many outputs.
