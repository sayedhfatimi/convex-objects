# Downloads

Sign download links for registered objects, one or many at a time, and build the stable public URL of an object behind a CDN. Every method here is on `Objects`; construct it as described in [Objects client](objects-client.md#objects). Types are in [Types](types.md).

A link is signed only for a registered object that is `ready`. Anything else gets `null`, never a link, including a `replacing` object, whose key may already hold new bytes that aren't verified yet. The component can't tell who is calling, so decide in your own function whether the caller may read the object before asking for its link.

## `downloadUrl`

```ts
downloadUrl(ctx: QueryCtx | MutationCtx | ActionCtx, ref: ObjectRef, opts?: DownloadOptions): Promise<string | null>;
```

A signed `GET` for one object. It works from a query, a mutation or an action; in a query the link stays reactive, so a page subscribed to it gets a new link when the object changes.

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.
- `ref` ([`ObjectRef`](types.md#objectref)), required. The object, by id or `{ store, key, tenant? }`.
- `opts` ([`DownloadOptions`](types.md#downloadoptions)), default `{}`. Its fields:
  - `ttl` ([`Duration`](types.md#duration)), optional. How long the link must stay valid. Defaults to the store's [`linkTtl`](stores.md#storeslinkttl). Seconds as a number must be a whole number of at least 1.
  - `filename` (`string`), optional. The name the browser saves the file under. Needs `responseOverrides`.
  - `disposition` (`"inline" | "attachment"`), optional. How the browser treats the file. Defaults to `"attachment"` when `filename` is given. Needs `responseOverrides`.
  - `at` (`number`), optional. The caller's coarse clock in epoch milliseconds, which picks the five-minute bucket the link is signed for. Pass [`useTimeBucket()`](react.md#usetimebucket) through your query's arguments. Defaults to the server's clock.

**Returns:** `Promise<string | null>`: the link, or `null` when the ref names no registered object (for a key-form ref, within its tenant), the object is not `ready` (a `replacing` one included), its store is not declared by this `Objects` instance, or its Convex-storage file is gone.

**Errors:**

- `link ttl must be a whole number of seconds, got`: `ttl` as a number is not a whole number of at least 1. A plain `Error`.
- `invalid duration: "`: `ttl` as a string is not a duration. A plain `Error`, from the client.
- `at must be a time in ms, got`: `at` is not a finite number. A plain `Error`.
- `is not supported by this store`: the store can't serve what was asked, for any registered object, ready or not. The code is `CAPABILITY`, with `data.capability` naming it: `expiringLinks` for a `ttl` on Convex storage, the component's or your app's (`a download link that expires is not supported by this store (expiringLinks)`), or `responseOverrides` for a `filename` or `disposition` on a provider without response overrides, unless they match the object's own `Content-Disposition`.
- `credentials callback failed`: your [`credentials`](hooks.md#credentials) query threw, or returned nothing usable for an S3 store (the other `CREDENTIALS` messages of [`createUpload`](uploads.md#createupload)). The code is `CREDENTIALS`.

**Behaviour:**

- During a replace it depends on who chose the key. An object replaced at a key the component chose stays `ready` while its new version goes to a fresh key, so links keep serving the verified old version until the new one is verified. An object replaced at a key your app chose is `replacing`: the provider overwrites that one key in place, so it gets no link (`null`) until the new version is verified, when links resume. A link signed before the replace is still valid until it expires, and once the uploader's `PUT` lands it serves the new bytes, unverified. See [`replace`](uploads.md#replace).
- The link is signed for the five-minute bucket `at` falls in, and is valid for `ttl` plus five minutes from the start of that bucket: every call in one bucket returns the identical URL, valid for at least `ttl` from any moment in the bucket. `at` is clamped to within five minutes of the server's clock, so it shifts a link's validity window by at most five minutes either way: a link stays valid at most `ttl` plus ten minutes from the server's clock. A client clock more than five minutes off is corrected to that bound: its link can be valid up to five minutes less, or more, than `ttl` from the client's point of view.
- The lifetime is capped at the provider's longest link (7 days on SigV4 providers). When `ttl` is within five minutes of that cap, the cap wins and the link may be valid up to five minutes less than `ttl`.
- A subscribed query is not re-run as time passes, only when its arguments or the data it read change. Without a ticking `at` a link signed in a query is valid for `ttl` from when the query last ran, not from when the page reads it.
- On Convex storage the link is the file's serving URL, which doesn't expire. On an `app` store it is exactly the string `ctx.storage.getUrl` gives your app for the file, so links your app published before registering it stay the same.
- Without `responseOverrides`, a `filename` and `disposition` that produce exactly the object's own `Content-Disposition` (set at upload) are allowed, and the link serves that header as it is.
- Credentials are asked for once per call, store and tenant, with the purpose `"download"`.

**Example:**

```ts
export const fileUrl = query({
  args: { id: v.string(), at: v.number() },
  handler: async (ctx, { id, at }): Promise<string | null> => {
    if ((await mine(ctx, id)) === null) return null;
    return await objects.downloadUrl(ctx, id as ObjectId, { at });
  },
});
```

**See also:** [`downloadUrls`](#downloadurls), [`useTimeBucket`](react.md#usetimebucket), [`read`](server-side.md#read), [Downloads](../downloads.md).

## `downloadUrls`

```ts
downloadUrls(ctx: QueryCtx | MutationCtx | ActionCtx, refs: ObjectRef[], opts?: DownloadOptions): Promise<(string | null)[]>;
```

Signed `GET`s for many objects, in order, as [`downloadUrl`](#downloadurl) signs one. It works from a query or a mutation (at most 500 refs) or an action (any number, in queries of 500).

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.
- `refs` ([`ObjectRef[]`](types.md#objectref)), required. The objects, by id or `{ store, key, tenant? }`, in any mix.
- `opts` ([`DownloadOptions`](types.md#downloadoptions)), default `{}`. The same for every link, as for `downloadUrl`.

**Returns:** `Promise<(string | null)[]>`: one entry per ref, in order, with `null` in place of each ref that gets no link, for the reasons `downloadUrl` gives `null`.

**Errors:** as for `downloadUrl`, and:

- `downloadUrls takes at most`: from a query or a mutation, `refs` has more than 500 entries. A plain `Error`; the message reads `downloadUrls takes at most 500 refs in a query, got <n>: call it from an action to split a longer list`.

**Behaviour:**

- One store's links for one tenant share one signing, and one request to your `credentials` query.
- From an action, a list over 500 is split into queries of 500, all signed for the same bucket.
- One Convex-storage file that is gone gives `null` for its ref without failing the batch.

**Example:**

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

**See also:** [`downloadUrl`](#downloadurl), [Many links at once](../downloads.md#many-links-at-once).

## `publicUrl`

```ts
publicUrl(ctx: QueryCtx | MutationCtx | ActionCtx, ref: ObjectRef): Promise<string | null>;
```

The stable, unsigned URL of an object on a store with [`publicBaseUrl`](stores.md#storespublicbaseurl): the base, trailing slashes removed, then `/` and the key with each segment URL-encoded. It works from a query, a mutation or an action.

**Parameters:**

- `ctx` (`QueryCtx | MutationCtx | ActionCtx`), required.
- `ref` ([`ObjectRef`](types.md#objectref)), required. The object, by id or `{ store, key, tenant? }`.

**Returns:** `Promise<string | null>`: the URL, or `null` for a ref that gets no link from `downloadUrl` (unregistered, not `ready`, a `replacing` one included, or in a store this instance doesn't declare).

**Errors:**

- `is not supported by this store`: the object's store has no `publicBaseUrl`, or is on Convex storage. The code is `CAPABILITY`, with `data.capability` `publicUrls`; the message reads `a public URL (publicBaseUrl) is not supported by this store (publicUrls)`.

**Behaviour:**

- No credentials are needed and nothing is signed: the URL works for anyone, for as long as your CDN or bucket serves it. Making them public is your provider set-up.
- The URL names the object's key, so it serves whatever the key holds. `publicUrl` returns `null` for a `replacing` object, but a URL handed out before the replace serves its new, unverified bytes once they land. Pair `publicBaseUrl` with [`immutable`](stores.md#storesimmutable), which refuses replaces, and [`cacheControl`](stores.md#storescachecontrol), so a cached file never changes under its URL.

**Example:**

```ts
/** A public file's stable URL. Public by design: nothing to authorise. */
export const assetUrl = query({
  args: { key: v.string() },
  handler: async (ctx, { key }): Promise<string | null> =>
    await objects.publicUrl(ctx, { store: "assets", key }),
});
```

**See also:** [Public URLs](../downloads.md#public-urls).
