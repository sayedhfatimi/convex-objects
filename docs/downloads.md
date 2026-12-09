# Downloads

This page explains how download links are signed, why a link signed in a query needs a ticking clock from the page, and the other ways to serve an object: a file name, a batch of links, and public URLs behind a CDN.

## Links only for registered objects

[`downloadUrl`](reference/downloads.md#downloadurl) returns a signed `GET` for an object that is `ready`, by id or by `{ store, key, tenant? }`. During a replace it depends on the key: with a key the component chose, the new version goes to a fresh key and the object stays `ready`, so links keep serving the verified previous version; with a key your app chose, the new version overwrites the object in place and the object is `replacing`, which gets no link until the new version is verified. A link signed before such a replace still names the key, so once the uploader's `PUT` lands it serves the new bytes before they are verified ([Uploads](uploads.md#replacing-an-object)). For anything else (an unknown id, a key nobody registered, a pending, replacing, failed or deleted object) it returns `null`, never a link. Decide first whether the caller may read the object: the component can't.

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

A link lives for the store's [`linkTtl`](reference/stores.md#storeslinkttl) (an hour by default) or the `ttl` you pass, and never longer than the provider allows (7 days on SigV4 providers). On Convex storage a link is the file's serving URL, which doesn't expire; a `ttl` there throws `CAPABILITY`.

## Links signed in a query, and the ticking `at`

Signing in a query keeps links reactive: when the object changes, the page gets the new link. Queries are cached, so the component signs for a five-minute **bucket** of time and extends the link to cover it: every call in one bucket returns the identical URL, valid for at least `ttl` from any moment in that bucket.

But **a subscribed query does not re-run as time passes**. Convex re-runs it when its arguments or the data it read change, not when the clock moves. A page left open longer than the link's lifetime would hold a dead link. So pass the page's clock as an argument: `useTimeBucket()` from `@sayedhfatimi/convex-objects/react` returns the start of the current five-minute bucket and re-renders exactly at each boundary, so the query re-runs with a new `at` and signs a fresh link:

```tsx
/** A link that stays valid however long the page is open. */
export function FileLink({ id }: { id: string }) {
  const at = useTimeBucket(); // ticks every five minutes
  const href = useQuery(api.readmeExamples.fileUrl, { id, at });
  return href ? <a href={href}>Open</a> : null;
}
```

Without `at`, a link signed in a query is valid for `ttl` from when the query last ran, not from when the page reads it.

`at` picks the bucket, and the component clamps it to within five minutes of its own clock, so it can shift a link's validity by at most five minutes either way. Three consequences:

- A link signed for an `at` five minutes ahead stays valid up to `ttl` plus ten minutes from the server's clock (its bucket starts up to five minutes ahead, and the link lasts `ttl` plus five minutes from there), never longer.
- A client whose clock is more than five minutes off gets its `at` corrected to that bound, so its link's window can start up to five minutes earlier or later than the client expects: up to five minutes less, or more, than `ttl` from the client's point of view.
- Every link is signed for `ttl` plus the five-minute bucket, capped at the provider's longest lifetime. When `ttl` is within five minutes of that limit (`ttl > maxLinkTtl − 300` seconds), the cap wins, and the link may be valid up to five minutes less than `ttl`.

Links signed in a mutation or an action take the same options; outside a subscription there is nothing to tick.

## A file name

Where the provider honours response overrides (`responseOverrides`), a link can ask the browser to save the file under a name, as an attachment or inline:

```ts
/** A ten-minute link that saves the file as `filename` (R2 honours it). */
export const fileDownload = query({
  args: { id: v.string(), at: v.number(), filename: v.string() },
  handler: async (ctx, { id, at, filename }): Promise<string | null> => {
    if ((await mine(ctx, id)) === null) return null;
    return await objects.downloadUrl(ctx, id as ObjectId, {
      at,
      ttl: "10m",
      filename,
    });
  },
});
```

On a provider without them (B2, MaxIO, Spaces, Wasabi, Railway, `custom` and Convex storage), a `filename` or `disposition` throws `CAPABILITY`. There, set the object's own `contentDisposition` when it is uploaded (where the provider keeps stored headers), and every link serves it.

## Many links at once

[`downloadUrls`](reference/downloads.md#downloadurls) signs a batch in one call, in order, with `null` in place of each object that gets no link. Refs by key fit data laid out by date or name. Here any member of a tenant reads its daily files:

```ts
/** Links to the tenant's daily files, for any member, in order; `null` for a day not there. */
export const dayLinks = query({
  args: { days: v.array(v.string()), at: v.number() },
  handler: async (ctx, { days, at }): Promise<(string | null)[]> => {
    const { tenant } = await memberOf(ctx);
    const refs = days.map((day) => ({
      store: "team",
      key: `${tenant}/days/${day}.parquet`,
      tenant,
    }));
    return await objects.downloadUrls(ctx, refs, { at });
  },
});
```

One query signs at most 500; from an action a longer list is split, all signed for the same bucket.

## Public URLs

A store with [`publicBaseUrl`](reference/stores.md#storespublicbaseurl) (a CDN or custom domain in front of the bucket) gives each `ready` object a stable, unsigned URL: the base plus the encoded key. Use it for files that are public by design; pair it with [`cacheControl`](reference/stores.md#storescachecontrol) and [`immutable`](reference/stores.md#storesimmutable) so a cached file never changes under its URL:

```ts
/** Public files behind your CDN: stable unsigned URLs, never overwritten. */
export const assets: StoreInput = {
  provider: "r2",
  accountId: "your-cloudflare-account-id",
  bucket: "my-app-assets",
  publicBaseUrl: "https://assets.example.com",
  cacheControl: "public, max-age=31536000, immutable",
  immutable: true,
};
```

```ts
/** A public file's stable URL. Public by design: nothing to authorise. */
export const assetUrl = query({
  args: { key: v.string() },
  handler: async (ctx, { key }): Promise<string | null> =>
    await objects.publicUrl(ctx, { store: "assets", key }),
});
```

[`publicUrl`](reference/downloads.md#publicurl) returns `null` as `downloadUrl` does, and throws `CAPABILITY publicUrls` on a store without `publicBaseUrl`. Making the bucket or the CDN public is your provider set-up, not the component's.

## Reading on the server

An action that needs the bytes itself uses [`read`](reference/server-side.md#read), which returns a fresh five-minute link and the headers to fetch it with, a byte range included: [Server-side work](server-side.md).
