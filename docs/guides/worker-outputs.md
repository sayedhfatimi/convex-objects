# Worker outputs

A worker (a machine outside Convex, such as a data collector or a render node) writes a run's output files straight to the bucket under keys of its own, then a small manifest beside them. Your app's pages read the files by key.

It is the pattern Plutarc's data collectors and VocaSync's workers follow. The key idea: one call registers many uploads and returns a link for each, one call reports them all sent, and any the worker never reports are completed by the sweep if their bytes arrived. Every file is still a registered object with an owner, so the rule that links exist only for registered objects holds for machines too.

Every code sample here is copied from [`example/convex/guides/workerOutputs.ts`](../../example/convex/guides/workerOutputs.ts), which `bun run check` type-checks and runs as a test.

## Before you start

You need the set-up from [Get started](../get-started/README.md). A worker writes with plain `PUT` requests from its own process, so its bucket needs no CORS rule. In the samples, `objects` is your client; put the functions in `convex/outputs.ts`, add `workers` to `defineSchema`, and use the builders from `./_generated/server`.

## The store

Keys of the worker's own layout, `runs/<worker>/<run>/<file>`, under the store's prefix:

```ts
/**
 * Add to `stores` in `convex/objects.ts`. A run's outputs no worker
 * reported are completed by the sweep after `pendingTtl`, if their bytes
 * arrived; links live an hour, enough for a run.
 */
export const outputs: StoreInput = {
  provider: "r2",
  accountId: "your-cloudflare-account-id",
  bucket: "my-app-outputs",
  keyPrefix: "runs/",
  pendingTtl: "2h",
  uploadTtl: "1h",
};
```

[`pendingTtl`](../reference/stores.md#storespendingttl) is how long a file may wait for its report before the sweep looks at it; [`uploadTtl`](../reference/stores.md#storesuploadttl) is how long the worker has to send each file after asking for its link.

Its key, in your [`credentials`](../reference/hooks.md#credentials) query's map:

```ts
/** Its key, read from env vars: an entry in your `credentials` query's map. */
export const credentials = internalQuery({
  args: credentialsArgs,
  handler: envCredentials({
    outputs: {
      accessKeyId: "R2_ACCESS_KEY_ID",
      secretAccessKey: "R2_SECRET_ACCESS_KEY",
    },
  }),
});
```

## Which worker is calling

A worker signs in with an identity of its own (a machine token from your auth provider), and your `workers` table says which identities are workers. Its name becomes its objects' owner and the start of its keys, so a person signed in can't write as a worker, and one worker can't write under another's keys:

```ts
/** Your table: the machines allowed to write, each with its own identity. */
export const workers = defineTable({
  tokenIdentifier: v.string(), // the worker's own identity
  name: v.string(), // `ingest-1`: names its keys and owns its objects
}).index("by_token", ["tokenIdentifier"]);

/** The worker making the call, from its identity: a person signed in is refused. */
async function workerOf(ctx: {
  auth: Auth;
  db: DatabaseReader;
}): Promise<string> {
  const identity = await ctx.auth.getUserIdentity();
  if (identity === null) throw new Error("not signed in");
  const worker = await ctx.db
    .query("workers")
    .withIndex("by_token", (q) =>
      q.eq("tokenIdentifier", identity.tokenIdentifier),
    )
    .unique();
  if (worker === null) throw new Error("not a worker");
  return worker.name;
}

/** For actions, which can't read the database themselves. */
export const callingWorker = internalQuery({
  args: {},
  handler: async (ctx): Promise<string> => await workerOf(ctx),
});
```

## Links for a run's files

`outputLinks` registers every file of a run and returns a signed `PUT` for each, in order. From an action, a list longer than 500 is registered in transactions of 500, one after another: if one fails (a `KEY_TAKEN` because the run was already written, say), the earlier ones stay registered and hold their quota until their `pendingTtl` runs out, so a worker should retry the whole run under the same keys only after looking at what failed:

```ts
/**
 * A link for each of a run's files, in order. Keys are the worker's own
 * layout: `runs/<worker>/<run>/<file>`. From an action, a list over 500 is
 * registered in transactions of 500.
 */
export const outputLinks = action({
  args: {
    run: v.string(),
    files: v.array(
      v.object({ name: v.string(), contentType: v.string(), size: v.number() }),
    ),
  },
  handler: async (
    ctx,
    { run, files },
  ): Promise<{ ids: ObjectId[]; targets: UploadTarget[] }> => {
    const worker = await ctx.runQuery(
      internal.guides.workerOutputs.callingWorker,
    );
    return await objects.uploadLinks(ctx, {
      store: "outputs",
      owner: worker,
      items: files.map(({ name, contentType, size }) => ({
        key: `runs/${worker}/${run}/${name}`,
        contentType,
        size,
      })),
    });
  },
});
```

The worker `PUT`s each file to its link with the `content-type` it declared, and the exact size (the size is signed into the link where the provider supports it).

## Report them sent

One mutation reports the whole batch (at most 500 ids per call), after checking each id is this worker's. The component then verifies each file:

```ts
/** The worker reports what it sent: one call for the whole batch (at most 500 ids). */
export const outputsSent = mutation({
  args: { ids: v.array(v.string()) },
  handler: async (ctx, { ids }): Promise<null> => {
    const worker = await workerOf(ctx);
    for (const id of ids) {
      const output = await objects.get(ctx, id as ObjectId);
      if (output?.owner !== worker) throw new Error("not this worker's output");
    }
    await objects.completeUpload(ctx, { ids: ids as ObjectId[] });
    return null;
  },
});
```

A worker that crashes after sending, before reporting, loses nothing: when a file's `pendingTtl` runs out, the sweep finds its bytes and completes it as if it had been reported ([`onUploaded`](../reference/hooks.md#onuploaded) sees `completedBy: "sweep"`). A file whose bytes never arrived fails, and its key is freed once its cleanup has run (on an [`immutable`](../reference/stores.md#storesimmutable) store, never).

## The manifest

A small control object (which files the run has, when it finished) is written and registered in one step with [`put`](../reference/server-side.md#put), from an action. Writing it again, when a run is extended, replaces it and keeps its id:

```ts
/**
 * The run's manifest: a small JSON object written and registered in one
 * step. Writing it again replaces it, keeping its id.
 */
export const writeManifest = action({
  args: { run: v.string(), manifest: v.string() },
  handler: async (ctx, { run, manifest }): Promise<ObjectId> => {
    const worker = await ctx.runQuery(
      internal.guides.workerOutputs.callingWorker,
    );
    return await objects.put(ctx, {
      store: "outputs",
      owner: worker,
      key: `runs/${worker}/${run}/manifest.json`,
      body: manifest,
      contentType: "application/json",
    });
  },
});
```

`put` takes bodies up to 5 MiB; it is for control objects, not the outputs themselves.

## Read a run

Pages read the files by key, without knowing their ids. Here anyone signed in may read; put your own rule there. A file not yet verified gets `null`:

```ts
/** Links to a run's files by key, for anyone signed in; `null` for one not (yet) ready. */
export const runLinks = query({
  args: {
    worker: v.string(),
    run: v.string(),
    names: v.array(v.string()),
    at: v.number(), // the page's `useTimeBucket()`
  },
  handler: async (
    ctx,
    { worker, run, names, at },
  ): Promise<(string | null)[]> => {
    if ((await ctx.auth.getUserIdentity()) === null) {
      throw new Error("not signed in");
    }
    const refs = names.map((name) => ({
      store: "outputs",
      key: `runs/${worker}/${run}/${name}`,
    }));
    return await objects.downloadUrls(ctx, refs, { at });
  },
});
```

[`downloadUrls`](../reference/downloads.md#downloadurls) signs up to 500 links in one query, so a page can show a year of daily files at once.
