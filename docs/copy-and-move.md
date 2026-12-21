# Copy and move

This page covers copying and moving objects between stores, across providers, and transferring them to and from URLs another system signed.

## Copy

[`copy`](reference/jobs.md#copy) starts a **job** that copies one object, or every registered object under a prefix, to another store, and returns the job's id. Each copy is a new object (`origin: "copy"`) with the source's type and metadata, checked against the destination's limits and quota, and `ready` (with [`onUploaded`](reference/hooks.md#onuploaded)) once its bytes there are verified. The source is untouched:

```ts
/** Your table: which caller started which job. */
export const jobs = defineTable({ owner: v.string(), jobId: v.string() }).index(
  "by_job",
  ["jobId"],
);

/** Copies the caller's file to the archive: a new object, the original untouched. */
export const archiveCopy = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<string> => {
    const { owner } = await requireMine(ctx, id);
    const jobId = await objects.copy(ctx, {
      from: id as ObjectId,
      to: { store: "archive" },
    });
    await ctx.db.insert("jobs", { owner, jobId });
    return jobId;
  },
});
```

A prefix copy (`from: { store, prefix, tenant? }`) takes only the objects of the tenant you pass, as a key lookup would: without `tenant`, only objects without one. Pass the tenant from your own authorisation, never from a client argument. A prefix `move` filters the same way.

Watch a job with [`job`](reference/jobs.md#job) (its status and progress: objects and bytes done, items failed) and [`jobItems`](reference/jobs.md#jobitems) (each object's own state). A job id says nothing about who started it, so keep that in your own table, as `jobs` does here, and check it before reporting progress:

```ts
/** A job's progress, for the caller who started it; `null` for anyone else. */
export const jobProgress = query({
  args: { jobId: v.string() },
  handler: async (ctx, { jobId }): Promise<JobStatus | null> => {
    const owner = await ownerOf(ctx);
    const row = await ctx.db
      .query("jobs")
      .withIndex("by_job", (q) => q.eq("jobId", jobId))
      .unique();
    if (row === null || row.owner !== owner) return null;
    return await objects.job(ctx, jobId);
  },
});
```

### Copy to an exact key

A copy of one object can name its exact key with `to.key` and its content type with `to.contentType`, say to publish an upload at an address your app chose and serve it with a type the uploader didn't send:

```ts
/** Publishes the caller's notes on the CDN at a key you choose, served as Markdown. */
export const publishNotes = mutation({
  args: { id: v.string(), slug: v.string() },
  handler: async (ctx, { id, slug }): Promise<string> => {
    const { owner } = await requireMine(ctx, id);
    const jobId = await objects.copy(ctx, {
      from: id as ObjectId,
      to: {
        store: "assets",
        key: `notes/${slug}.md`, // refused if any object holds it
        contentType: "text/markdown",
      },
    });
    await ctx.db.insert("jobs", { owner, jobId });
    return jobId;
  },
});
```

- `to.key` needs a store with app-chosen keys (not Convex storage), follows the same key rules as an upload's `key`, and must be free in the destination store: held by no object of any tenant, the source included. It can't be combined with `to.keyPrefix` or a prefix `from`.
- The copy is registered at the call, its quota reserved, so a taken key, a refused type or a used-up quota throws there and no job starts. If the copy then fails (its source deleted or replaced before it ran, say), the key is freed once the failed copy is cleaned up, as for any failed upload; on an [`immutable`](reference/stores.md#storesimmutable) store it stays taken for good.
- `to.contentType` must be taken by the destination's `accept`; the server-side copy writes it, and the source keeps its own type. It also works without `to.key`.
- A source with no content type (an object [`adopt`](reference/jobs.md#adopt) registered) copied with `to.key` and no `to.contentType` stays without one. Into a store with `accept` or `cacheControl`, or when the source has its own `Content-Disposition`, pass `to.contentType`: the copy is refused otherwise (`TYPE_REFUSED`).

The full rules and errors are under [`copy`](reference/jobs.md#copy).

## Move

[`move`](reference/jobs.md#move) is a copy that keeps each object's id: the object is repointed to the destination once its bytes there are verified, and then its source is deleted. Every reference your app holds (ids in your tables, links it signs later) stays valid:

```ts
/** Moves the caller's file to the archive: same id, so every reference stays valid. */
export const archiveMove = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<string> => {
    const { owner } = await requireMine(ctx, id);
    const jobId = await objects.move(ctx, {
      from: id as ObjectId,
      to: { store: "archive" },
    });
    await ctx.db.insert("jobs", { owner, jobId });
    return jobId;
  },
});
```

- A move fires no hooks: the object is the same, in a new place. The row it leaves behind at the source is hidden from reads and purged once the source bytes are cleaned up, and runs no [`onDeleted`](reference/hooks.md#ondeleted).
- Under a quota, a move within one store counts the object twice until it finishes.
- To change provider for a whole store, move its objects: [Changing provider](providers/changing-provider.md).

### Move to an exact key

A move of one object may name its exact new key (`to.key`) and a new content type (`to.contentType`), with the same rules and refusals at the call as a [copy to an exact key](#copy-to-an-exact-key): the key must be free in the destination store, the object's own key included. Within one store this renames the object, keeping its id:

```ts
/** Renames the caller's file in place: a move to an exact key in the same store, same id. */
export const renameFile = mutation({
  args: { id: v.string(), name: v.string() },
  handler: async (ctx, { id, name }): Promise<string> => {
    const { owner, store } = await requireMine(ctx, id);
    const jobId = await objects.move(ctx, {
      from: id as ObjectId,
      to: { store, key: `users/${owner}/${name}` }, // refused if any object holds it
    });
    await ctx.db.insert("jobs", { owner, jobId });
    return jobId;
  },
});
```

- The destination is registered at the call, so a taken key or a used-up quota throws there and no job starts.
- Left out, `to.contentType` keeps the object's type, none included. With it, the object takes the new type once its bytes are verified at the new key.
- An object at a key the component chose takes the key your app chose, so a later [`replace`](reference/uploads.md#replace) overwrites it in place.

## How the bytes travel

- **Same provider, same access key:** the provider copies server-side (`CopyObject`, and `UploadPartCopy` for large objects where the provider has it). No bytes pass through Convex.
- **Across providers or keys:** the job streams the object through an action, from a `GET` at the source straight into the destination, never holding the body in memory. Up to the **destination** store's [`streamCopyMax`](reference/stores.md#storesstreamcopymax) (1 GiB by default, and never more than that provider's single-`PUT` limit) an object goes in one streamed `PUT`. Above it the job uses a multipart upload at the destination, one ranged part per step, so after a failure it resumes without re-sending the parts already done.
- **Convex storage**, the component's or your app's, works as a source (ranged reads of its serving URL) and as a destination (a streamed upload), so moving between Convex storage and a bucket is the same job. Each copy into it is a new file with a new storage id, between two `app` stores too. On a self-hosted backend this needs `CONVEX_CLOUD_ORIGIN` reachable from inside the backend: [Self-hosting](self-hosting.md#copies-into-or-out-of-convex-storage).

Every copy pins its source with `If-Match` on the ETag it started from, so a source replaced while it is being copied fails that item rather than stitching two versions together.

## URL transfers

Three calls move bytes between an object and a URL your app passes, for systems that sign their own links:

- [`copyToUrl`](reference/jobs.md#copytourl) streams an object to a write URL someone else signed (a backup target whose credentials your deployment never holds).
- [`restoreFromUrl`](reference/jobs.md#restorefromurl) refills an object's bytes from a URL, keeping its id.
- [`createFromUrl`](reference/jobs.md#createfromurl) registers a new object and fills it from a URL.

```ts
/** Backs a file up to a write URL another system signed: this app holds no backup credential. */
export const backUp = internalAction({
  args: { id: v.string(), url: v.string() },
  handler: async (ctx, { id, url }): Promise<string> =>
    await objects.copyToUrl(ctx, id as ObjectId, { url }),
});

/** Refills a file's bytes from a backup's signed GET, keeping its id. */
export const restore = internalAction({
  args: { id: v.string(), url: v.string() },
  handler: async (ctx, { id, url }): Promise<string> =>
    await objects.restoreFromUrl(ctx, id as ObjectId, { url }),
});
```

Unlike copies and moves, these run **inline in your action**: they need an action context, return once done (or throw, with the job `failed`), and are bounded by one action's run time, since a single URL can't resume. The URL and its headers are never stored: the job row holds only status and progress. The URL must answer with `content-length` when it is read.

### The URL guard

A URL your app passes is checked before every request, because an app that forwards a user's URL would otherwise let users reach addresses inside your network:

- `https` only.
- No `localhost`, and no loopback, private, link-local or unique-local address written literally (IPv4-mapped forms included).
- At most 5 redirects, each checked the same way. A `PUT` never follows a redirect.

A refused URL throws `URL_REFUSED`, naming the rule. URLs the component makes itself (presigned store URLs, Convex storage URLs) skip the guard.

`allowPrivateNetwork: true` lifts the `https` and address rules for that one call (redirects stay capped and checked). Use it for a target on your own network, such as a self-hosted MinIO or a local test server:

```ts
/** A backup to a server on your own network (http, a private address). */
export const backUpToNas = internalAction({
  args: { id: v.string() },
  handler: async (ctx, { id }): Promise<string> =>
    await objects.copyToUrl(ctx, id as ObjectId, {
      url: `http://192.168.1.20:9000/backups/${id}`,
      allowPrivateNetwork: true, // this call only
    }),
});
```

The guard can't resolve names: Convex's runtime has no DNS lookup, so a public name that resolves to a private address gets through. When a URL comes from a user, check it against your own rules first:

```ts
/** The hosts users may import from: your own rule, checked before the component's guard. */
const IMPORT_HOSTS = ["images.example.com", "cdn.example.org"];

/** Imports a file from a URL the caller gives, into their uploads. */
export const importFromUrl = action({
  args: { url: v.string(), contentType: v.string() },
  handler: async (
    ctx,
    { url, contentType },
  ): Promise<{ jobId: string; id: ObjectId }> => {
    const owner = await ownerOf(ctx);
    const { protocol, hostname } = new URL(url);
    if (protocol !== "https:" || !IMPORT_HOSTS.includes(hostname)) {
      throw new Error("imports are allowed only from the listed hosts");
    }
    return await objects.createFromUrl(ctx, {
      store: "uploads",
      owner,
      url,
      contentType,
    });
  },
});
```

An allowlist like this checks only the first hop. The component follows redirects (at most 5), re-checking each only against the guard's address rules, not against your hosts, so an open redirect on an allowed host leads past your allowlist. Allow only hosts you trust not to redirect elsewhere.
