<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sayedhfatimi/convex-objects/main/docs/brand/convex-objects.on-dark.svg">
    <img alt="convex-objects, a Valeon project" src="https://raw.githubusercontent.com/sayedhfatimi/convex-objects/main/docs/brand/convex-objects.svg" width="440">
  </picture>
</p>

<p align="center"><strong>Objects for Convex, any store.</strong></p>

<p align="center"><a href="https://www.convex.dev/components/sayedhfatimi/convex-objects"><img alt="Convex Component" src="https://www.convex.dev/components/badge/sayedhfatimi/convex-objects"></a> <a href="https://www.npmjs.com/package/@sayedhfatimi/convex-objects"><img alt="npm" src="https://img.shields.io/npm/v/@sayedhfatimi/convex-objects?logo=npm&label=npm&color=cb3837"></a></p>

# @sayedhfatimi/convex-objects

<!-- START: Include on https://convex.dev/components -->

**[Docs](https://convex-objects.dev)** · **[API reference](https://convex-objects.dev/reference/)** · **[Guides](https://convex-objects.dev/guides/)** · **[Live demo](https://demo.convex-objects.dev)** · **[npm](https://www.npmjs.com/package/@sayedhfatimi/convex-objects)** · **[Changelog](https://github.com/sayedhfatimi/convex-objects/blob/main/CHANGELOG.md)**

Store files for your [Convex](https://convex.dev) app in any S3-compatible bucket (Amazon S3, Cloudflare R2, Backblaze B2, MinIO and more) or in Convex's own file storage, behind one register. One client class, `Objects`, registers every object with its owner, status and size, signs links only for objects it has registered, and moves them between providers without changing their ids.

Guides: [profile pictures, large video uploads, and a worker writing many files](https://convex-objects.dev/guides/).

## Why convex-objects

- **A register of every object.** Each file is a row with an id, an owner, an optional tenant, a status (`pending`, `ready`, `deleted`, …), its size, type and metadata. Your app holds ids, or looks objects up by key.
- **Links only for registered objects.** No call signs a link for a key nobody registered: an unknown id or key gets `null`.
- **Browser uploads straight to the store.** A signed `PUT`, or signed parts for large files, with a React hook for progress and cancel. The bytes never pass through Convex.
- **Plain upload links**, for clients that can't send signed headers: `plainPut` signs only `host`, with the same registration and verification checks.
- **Verified uploads.** An object is `ready` only once the provider holds it within the store's size limit and with the declared type; anything else is deleted. Upload links are narrowed where the provider allows: the size signed in, a fresh key writable once, a short lifetime.
- **Reactive download links.** Links are signed in queries, so pages update when objects do, and `useTimeBucket()` keeps a long-open page's links valid.
- **Server-side work.** `put` a small object, `read` a range, `head`, list the bucket, from your actions.
- **Copy and move across providers**, as jobs that stream large objects in resumable parts; a copy or a move of one object can go to an exact key with its own content type. A move keeps each object's id, so changing provider is a data job, not a code change.
- **Adoption.** Register what is already in a bucket, and find objects the bucket has lost.
- **Your app's own file storage.** An `app` store registers the files your app already keeps with `ctx.storage` where they are, storage ids and URLs unchanged, and deletes one only when told to or when the component wrote it itself (experimental until its cloud run).
- **A bucket check** that says what to fix in the provider's dashboard: credentials, the bucket, write, read, delete, the clock, CORS.
- **Tenants, quotas and expiry**, with tombstones and a sweep that completes uploads a worker never reported.
- **Hooks**: `onUploaded` and `onDeleted` run your mutations.

Status: released. Amazon S3, R2, B2, MinIO and Convex storage are supported, their live probes passed; every other preset is experimental until its probe passes. What has been checked against real providers is under [Verified live, and what is not yet](https://convex-objects.dev/verified-live/).

The component runs entirely in Convex's default runtime. Components can't contain `"use node"` files, so signing uses Web Crypto ([aws4fetch](https://github.com/mhart/aws4fetch)) and bodies stream rather than being held in memory.

## Credentials stay in your app

The component never stores a key. Your app supplies credentials from a `credentials` query of its own, which the component calls each time it signs a link or calls a provider, with `{ store, tenant, purpose }`. It uses the answer in memory for that one call and keeps nothing: no key, secret or session token is written to a table, a job, a log line or an error message. Keys can come from environment variables ([`envCredentials`](https://convex-objects.dev/reference/hooks/#envcredentials) builds that case from the variables' names), from your own tables, or per tenant:

```ts
/**
 * The only place a secret is read. The component calls it each time it
 * signs or calls a provider, from its queries, mutations and actions, uses
 * the answer in memory and keeps nothing. It is a query, so it can't fetch.
 */
export const credentials = internalQuery({
  args: credentialsArgs,
  handler: async (ctx, args): Promise<S3Credentials | null> => {
    if (args.store === "team") return tenantCredentials(args);
    if (args.store === "records") return await cachedCredentials(ctx.db);
    return await fromEnv(ctx, args);
  },
});
```

`fromEnv` and `tenantCredentials` are in [The credentials query](https://convex-objects.dev/what-your-app-writes/#the-credentials-query). Keys that need a network call (AWS STS, a KMS) are fetched by a scheduled action into your own table, which the query reads: `cachedCredentials` is in [Credentials that need network calls](https://convex-objects.dev/security/#credentials-that-need-network-calls). A store on Convex file storage needs no credentials.

## Install

```sh
bun add @sayedhfatimi/convex-objects
# or: npm install @sayedhfatimi/convex-objects
```

Requires `convex` `^1.51.1` (and React 18 or 19 for the `/react` subpath). Mount the component in `convex/convex.config.ts`:

<!-- sample: condensed -->
```ts
import { defineApp } from "convex/server";
import objects from "@sayedhfatimi/convex-objects/convex.config.js";

const app = defineApp();
app.use(objects);

export default app;
```

## Example

Your mutations authorise the caller and register an upload; the browser sends the bytes to the store; a query signs a link once the object is `ready`:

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

## Quickstart

1. Install and mount the component, as above.
2. Write `convex/objects.ts`: your `Objects` client, its stores and the `credentials` query ([Get started](https://convex-objects.dev/get-started/), [What your app writes](https://convex-objects.dev/what-your-app-writes/)).
3. Set up a bucket, a scoped key and its CORS rule ([Buckets](https://convex-objects.dev/get-started/buckets/)), or start on [Convex file storage](https://convex-objects.dev/get-started/convex-storage/) with no bucket at all, and run the [bucket check](https://convex-objects.dev/bucket-check/).
4. Upload with `createUpload` and `completeUpload` ([Uploads](https://convex-objects.dev/uploads/)), and serve with `downloadUrl` ([Downloads](https://convex-objects.dev/downloads/)).

## Documentation

The documentation is at [convex-objects.dev](https://convex-objects.dev), built from [`docs/`](https://github.com/sayedhfatimi/convex-objects/tree/main/docs) at each release.

- [Get started](https://convex-objects.dev/get-started/): install, one store, a first upload and download; buckets on each provider; Convex file storage; your app's own file storage.
- [Guides](https://convex-objects.dev/guides/): profile pictures, video uploads, and worker outputs.
- [Uploads](https://convex-objects.dev/uploads/), [Downloads](https://convex-objects.dev/downloads/), [Server-side work](https://convex-objects.dev/server-side/), [Copy and move](https://convex-objects.dev/copy-and-move/), [Adoption](https://convex-objects.dev/adoption/), [Tenants and quotas](https://convex-objects.dev/tenants-and-quotas/), [Housekeeping](https://convex-objects.dev/housekeeping/).
- [Capabilities](https://convex-objects.dev/providers/): every provider preset, and what each can do.
- [Credentials and the security model](https://convex-objects.dev/security/).
- [API reference](https://convex-objects.dev/reference/): every public method, option and type, with its signature, arguments, return value and errors.

<!-- END: Include on https://convex.dev/components -->

## Development

- `bun install`
- `bun run check` runs Biome, `tsc --noEmit` for `src`, `example/convex`, `example/web` and `example/scripts`, and the vitest suite (`vitest run --typecheck`), which includes checks that every code sample in these docs is copied from a type-checked file.
- `bun run test:integration` runs the provider suite and the component end to end (`convex-test` with the real S3 adapter: uploads, the sweep, copies between the two servers including one of 300 MiB, adoption, the bucket check) against real S3-compatible servers: start local MinIO and MaxIO with `scripts/s3-up.sh` and export the `S3_TEST_TARGETS` line it prints.
- `example/scripts/backend-probes.ts` checks the component on a real self-hosted Convex backend: links signed in a mutation and a query, Convex storage uploads and ranged reads, uploads, links and listing on an `app` store, 200 MiB streamed from MinIO into Convex storage, a `plainPut` upload and a copy to an exact key on MinIO, moves keeping their ids, `redirect: "manual"`, the orphan sweep's index, mutation and query timings for full batches, the register's key order, and an export with file storage. `scripts/convex-up.sh` starts the backend on the `co-net` docker network, which `CO_NETWORK=co-net scripts/s3-up.sh` puts MinIO and MaxIO on; the script's header has the steps.
- CI runs both on every PR (the `integration` and `backend` jobs). The containers are pinned by digest: MinIO `cgr.dev/chainguard/minio@sha256:b76ffa2ab2e8ce1e2616995370c6c512c8acca40643f3c4240be6b1a67ae504c`, MaxIO `ghcr.io/coollabsio/maxio@sha256:2e7fc2a32d66fb31c44ce366e8a289218d3c38fcbe25bd6fa575b4df7c0e0272` and the Convex backend `ghcr.io/convex/convex-backend@sha256:2b4141b902e6557e4f238f0dd40d2cd5ab77f5094995d4d0339570a186549bf4` (built 2026-11-30).
- `bun run build` emits `dist`.
- `bun run build:codegen` regenerates `src/component/_generated`, then builds. It needs a Convex deployment, so run it locally against a local deployment after you change a component function. `bunx convex codegen` does the same for the example app's `example/convex/_generated`. The generated files are committed, and CI relies on them.
- The example app is in `example/convex` and its page in `example/web` (`bun run dev:web`); `scripts/probes-up.sh` starts MinIO and MaxIO for it and prints its environment.
- Tests use `vi.useFakeTimers()`, register the component with `register(t)` from `@sayedhfatimi/convex-objects/test`, and drain queued work with `await t.finishAllScheduledFunctions(vi.runAllTimers)`.
- TypeScript 7.0.2, Biome for lint and format, bun for everything.

## License

Apache-2.0
