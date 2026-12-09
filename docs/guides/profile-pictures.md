# Profile pictures

People upload a profile picture from the browser, and everyone signed in sees it next to their name. A new picture replaces the old one, and the old one is deleted.

The key idea: a picture becomes the profile's only once its bytes are verified. The browser sends the file straight to the bucket, but the profile is changed in your [`onUploaded`](../reference/hooks.md#onuploaded) hook, which runs only after the component has checked what arrived. The store's [`accept`](../reference/stores.md#storesaccept) and [`maxSize`](../reference/stores.md#storesmaxsize) refuse the wrong file before any bytes move, and the check catches anything that slipped past.

Every Convex sample here is copied from [`example/convex/guides/profilePictures.ts`](../../example/convex/guides/profilePictures.ts), and every React sample from [`example/web/guides/ProfilePicture.tsx`](../../example/web/guides/ProfilePicture.tsx); `bun run check` type-checks both and runs the flow as a test.

## Before you start

You need the set-up from [Get started](../get-started/README.md): the component installed, `convex/objects.ts` with your `objects` client and its [`credentials`](../reference/hooks.md#credentials) query, and a bucket with a CORS rule for your app's origin ([Buckets](../get-started/buckets.md)). In the samples, `objects` is that client; put the functions in `convex/profiles.ts`, add `profiles` to `defineSchema`, and use the builders from `./_generated/server`.

## The store

A store of its own, so its rules apply to pictures only: three image types, 5 MB at most, and upload links that live five minutes (a picture is small):

```ts
/** Add to `stores` in `convex/objects.ts`. */
export const avatars: StoreInput = {
  provider: "r2",
  accountId: "your-cloudflare-account-id",
  bucket: "my-app-avatars",
  accept: ["image/png", "image/jpeg", "image/webp"],
  maxSize: "5 MB",
  uploadTtl: "5m",
};
```

Its key, in your `credentials` query's map:

```ts
/** Its key, read from env vars: an entry in your `credentials` query's map. */
export const credentials = internalQuery({
  args: credentialsArgs,
  handler: envCredentials({
    avatars: {
      accessKeyId: "R2_ACCESS_KEY_ID",
      secretAccessKey: "R2_SECRET_ACCESS_KEY",
    },
  }),
});
```

Set `onUploaded` in your [`Objects`](../reference/objects-client.md#objects) options to the hook below, or call it from the hook you already have: it ignores other stores.

## The profile

One row per user, pointing at the current picture by its object id:

```ts
/** Your table: one profile per user, pointing at their current picture. */
export const profiles = defineTable({
  userId: v.string(), // the identity's `subject`
  name: v.string(),
  avatar: v.optional(v.string()), // the component's object id
}).index("by_user", ["userId"]);
```

## Upload

Two mutations, both acting only for the signed-in caller. `startAvatarUpload` registers the upload: a type the store doesn't accept throws `TYPE_REFUSED` and a size over its limit `TOO_LARGE`, here, before any bytes move. `finishAvatarUpload` reports it sent, after checking the caller started it:

```ts
/** The signed-in caller's id. */
async function userOf(ctx: { auth: Auth }): Promise<string> {
  const identity = await ctx.auth.getUserIdentity();
  if (identity === null) throw new Error("not signed in");
  return identity.subject;
}

async function profileOf(db: DatabaseReader, userId: string) {
  return await db
    .query("profiles")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .unique();
}

/**
 * Starts the caller's new picture. The store refuses a type it doesn't
 * accept (`TYPE_REFUSED`) or a size over its limit (`TOO_LARGE`) here,
 * before any bytes move; the bytes that arrive are checked again.
 */
export const startAvatarUpload = mutation({
  args: { contentType: v.string(), size: v.number() },
  handler: async (
    ctx,
    { contentType, size },
  ): Promise<{ id: ObjectId; target: UploadTarget }> => {
    const userId = await userOf(ctx);
    return await objects.createUpload(ctx, {
      store: "avatars",
      owner: userId,
      contentType,
      size,
    });
  },
});

/** Reports the caller's picture sent. It shows once it is verified. */
export const finishAvatarUpload = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<null> => {
    const userId = await userOf(ctx);
    const picture = await objects.get(ctx, id as ObjectId);
    if (picture?.owner !== userId) throw new Error("no such upload");
    await objects.completeUpload(ctx, { id: id as ObjectId });
    return null;
  },
});
```

In the browser, the file input offers only the accepted types, and [`useUpload`](../reference/react.md#useupload) runs the two mutations around the upload:

```tsx
/** The picker: the browser offers only the types the store accepts. */
export function AvatarPicker() {
  const start = useMutation(api.guides.profilePictures.startAvatarUpload);
  const finish = useMutation(api.guides.profilePictures.finishAvatarUpload);
  const { upload, state, error } = useUpload({
    create: (file) => start({ contentType: file.type, size: file.size }),
    complete: ({ id }) => finish({ id }),
  });
  return (
    <label>
      Change picture{" "}
      <input
        type="file"
        accept="image/png,image/jpeg,image/webp"
        disabled={state === "uploading" || state === "completing"}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file && file.size > 5_000_000) return; // the store's maxSize
          if (file) upload(file).catch(() => {}); // shown from `error`
        }}
      />
      {state === "done" && " Sent: it shows once it is checked."}
      {error && ` ${error.message}`}
    </label>
  );
}
```

The browser's `accept` and the size check before uploading are for the person's sake: they save a round trip. The store's rules are the ones that hold.

## Make it the profile's picture

The hook runs once the component has verified the bytes: they exist, fit 5 MB and are the type declared. A file that fails the check (an SVG uploaded under an `image/png` link, say) is deleted and never reaches the hook, so the profile never points at it:

```ts
/**
 * Set as `onUploaded`. A picture becomes the profile's only here, once its
 * bytes are verified; the previous picture is deleted.
 */
export const onUploaded = internalMutation({
  args: vUploadedEvent,
  handler: async (ctx, event): Promise<null> => {
    if (event.store !== "avatars") return null;
    const profile = await profileOf(ctx.db, event.owner);
    if (profile === null) {
      await objects.delete(ctx, event.id); // nobody to show it
      return null;
    }
    const previous = profile.avatar;
    await ctx.db.patch(profile._id, { avatar: event.id });
    if (previous !== undefined && previous !== event.id) {
      await objects.delete(ctx, previous as ObjectId);
    }
    return null;
  },
});
```

The previous picture is deleted here, in the same transaction that replaces it on the profile, so a profile never points at a deleted picture.

## Show it

Anyone signed in may see anyone's picture. The query signs a link for the profile's current picture, so when the picture changes, every page showing it updates:

```ts
/**
 * Anyone signed in may see anyone's picture. `at` is the page's
 * `useTimeBucket()`, so the link is re-signed as time passes.
 */
export const avatarUrl = query({
  args: { userId: v.string(), at: v.number() },
  handler: async (ctx, { userId, at }): Promise<string | null> => {
    await userOf(ctx);
    const profile = await profileOf(ctx.db, userId);
    if (profile?.avatar === undefined) return null;
    return await objects.downloadUrl(ctx, profile.avatar as ObjectId, { at });
  },
});
```

The page passes `useTimeBucket()` as `at`. A subscribed query doesn't re-run as time passes, so without it a page left open for hours would hold an expired link; with it, the query re-runs every five minutes with a fresh one:

```tsx
/** Someone's picture: the link is re-signed as `at` ticks, so it never goes stale. */
export function Avatar({ userId }: { userId: string }) {
  const at = useTimeBucket();
  const src = useQuery(api.guides.profilePictures.avatarUrl, { userId, at });
  if (!src) return <span className="avatar-placeholder" />;
  return <img src={src} alt="" width={48} height={48} />;
}
```

[Downloads](../downloads.md#links-signed-in-a-query-and-the-ticking-at) explains the clock in full.
