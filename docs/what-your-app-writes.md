# What your app writes

This page shows everything your app writes to use the component: the [`Objects`](reference/objects-client.md#objects) client, its store declarations, the [`credentials`](reference/hooks.md#credentials) query and the two hooks.

Every Convex sample on these pages is copied from [`example/convex/readmeExamples.ts`](../example/convex/readmeExamples.ts), and the guides' from [`example/convex/guides/`](../example/convex/guides); every React sample is copied from [`example/web/docs.tsx`](../example/web/docs.tsx) or [`example/web/guides/`](../example/web/guides). All are type-checked against the real API by `bun run check`, which also holds each copy to its source.

## The client

One file, `convex/objects.ts`, holds the client the rest of your app imports. Shown slightly condensed, with the stores and the hooks these docs use:

<!-- sample: condensed -->
```ts
// convex/objects.ts
import {
  credentialsArgs,
  envCredentials,
  Objects,
  type S3Credentials,
  type StoreInput,
  vDeletedEvent,
  vUploadedEvent,
} from "@sayedhfatimi/convex-objects";
import { components, internal } from "./_generated/api";
import { internalMutation, internalQuery } from "./_generated/server";

export const objects = new Objects(components.objects, {
  credentials: internal.objects.credentials,
  stores: { uploads, media, assets, archive, scratch, team, records },
  onUploaded: internal.objects.onUploaded, // optional
  onDeleted: internal.objects.onDeleted, // optional
});
```

Create **one `Objects` instance per mount of the component** and import it everywhere. Each call records the configuration it was made with (the stores and the function handles, never a credential) under a hash, and each object row keeps the hash it was created under, so background work on that row uses that row's own settings. Two instances with different options on one mount therefore don't corrupt rows (a job, too, keeps the hash it was started under), but each call from one makes its configuration the newest again, so they churn the component's configuration table with a write on every switch. If you really need two sets of stores, mount the component twice (`app.use(objects, { name: "media" })`) and give each mount its own client. Declare stores on your app's own file storage (`provider: "app"`) in one of them only: two mounts keep two registers of one storage ([Your app's own file storage](get-started/app-storage.md#declare-the-store)).

## Stores

A store is a named place objects live: a bucket on a provider (optionally under a key prefix), the component's own Convex file storage, or your app's own ([Your app's own file storage](get-started/app-storage.md)). Stores live in code, not in a table, so your app's storage is reviewable in the repository. Sizes take a number of bytes or a string such as `"2 GB"` (10⁹) or `"16 MiB"` (2²⁰); durations take seconds or a string such as `"15m"`, `"1h"` or `"7d"`. The stores these docs use:

```ts
/** Private uploads on Cloudflare R2: reached only through signed links. */
export const uploads: StoreInput = {
  provider: "r2",
  accountId: "your-cloudflare-account-id",
  bucket: "my-app-uploads",
  maxSize: "2 GB",
};

/** Images and PDFs in this deployment's own file storage: no bucket, no keys. */
export const media: StoreInput = {
  provider: "convex",
  maxSize: "50 MB",
  accept: ["image/*", "application/pdf"],
};

/** Public files behind your CDN: stable unsigned URLs, never overwritten. */
export const assets: StoreInput = {
  provider: "r2",
  accountId: "your-cloudflare-account-id",
  bucket: "my-app-assets",
  publicBaseUrl: "https://assets.example.com",
  cacheControl: "public, max-age=31536000, immutable",
  immutable: true,
};

/** Cold copies on Backblaze B2. */
export const archive: StoreInput = {
  provider: "b2",
  region: "eu-central-003",
  bucket: "my-app-archive",
};

/** Short-lived files: each is deleted a week after its upload. */
export const scratch: StoreInput = {
  provider: "r2",
  accountId: "your-cloudflare-account-id",
  bucket: "my-app-scratch",
  keyPrefix: "tmp/",
  expireAfter: "7d",
};

/**
 * One store for every tenant on Amazon S3: no `bucket` here, because each
 * tenant's credentials name its own. Quotas per member and per tenant.
 */
export const team: StoreInput = {
  provider: "s3",
  region: "eu-west-2",
  quota: {
    perOwner: { bytes: "10 GB" },
    perTenant: { bytes: "1 TB", count: 1_000_000 },
  },
};

/** Records on Amazon S3, reached through an IAM role (keys from STS). */
export const records: StoreInput = {
  provider: "s3",
  region: "eu-west-2",
  bucket: "my-app-records",
  linkTtl: "15m",
};
```

A store's `provider` picks a preset: its endpoint pattern, addressing, region default and capabilities ([Capabilities](providers/README.md)). Asking a store for something its provider can't do throws at the call with the capability's name (`CAPABILITY`), never quietly does less.

## The credentials query

The component never holds a key. It calls your `credentials` query each time it signs a link or calls a provider, with `{ store, tenant, purpose }`, uses the answer for that one call and keeps nothing. It is a **query** because links are signed in the component's queries and mutations, which can't call actions; so it reads keys that are already there (environment variables, or your own tables) and never fetches. For keys that do need a network call (STS, a KMS), see [Credentials that need network calls](security.md#credentials-that-need-network-calls).

[`envCredentials`](reference/hooks.md#envcredentials) builds the common case from the names of environment variables, and a store it doesn't list gets `null`. Your query can mix it with your own lookups:

```ts
/** The stores whose keys sit in env vars, by the variables' names. */
const fromEnv = envCredentials({
  uploads: {
    accessKeyId: "R2_ACCESS_KEY_ID",
    secretAccessKey: "R2_SECRET_ACCESS_KEY",
  },
  assets: {
    accessKeyId: "R2_ACCESS_KEY_ID",
    secretAccessKey: "R2_SECRET_ACCESS_KEY",
  },
  scratch: {
    accessKeyId: "R2_ACCESS_KEY_ID",
    secretAccessKey: "R2_SECRET_ACCESS_KEY",
  },
  archive: { accessKeyId: "B2_KEY_ID", secretAccessKey: "B2_APPLICATION_KEY" },
});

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

/** Each tenant's bucket and key, from one env var holding a JSON map. */
function tenantCredentials(args: CredentialsArgs): S3Credentials {
  const all: Record<string, S3Credentials> = JSON.parse(
    process.env.TENANT_BUCKETS ?? "{}",
  );
  const found = args.tenant === null ? undefined : all[args.tenant];
  if (found === undefined) throw new Error("no bucket for this tenant");
  return found; // { bucket, accessKeyId, secretAccessKey }
}
```

A Convex-storage store needs no credentials. [Credentials and the security model](security.md) covers what the component does with the answer.

## Hooks

[`onUploaded`](reference/hooks.md#onuploaded) runs once an upload is verified (also for a new version from [`replace`](reference/uploads.md#replace), with `replaced: true`, and for an object the sweep completed, with `completedBy: "sweep"`); [`onDeleted`](reference/hooks.md#ondeleted) runs once an object's bytes are gone from the provider. Each is your own internal mutation, run in its own transaction. Declare them with the component's validators, [`vUploadedEvent`](reference/types.md#vuploadedevent) and [`vDeletedEvent`](reference/types.md#vdeletedevent), and they pass to the options as they are, with no cast:

```ts
/** Your table: each user's files, kept by the hooks below. */
export const files = defineTable({
  owner: v.string(),
  object: v.string(), // the component's object id
  store: v.string(),
  size: v.number(),
}).index("by_object", ["object"]);

/** Set as `onUploaded`: runs once an upload is verified, in its own transaction. */
export const onUploaded = internalMutation({
  args: vUploadedEvent,
  handler: async (ctx, event): Promise<null> => {
    const row = await ctx.db
      .query("files")
      .withIndex("by_object", (q) => q.eq("object", event.id))
      .unique();
    // `replaced`: a new version of an object your app already knows.
    if (row !== null) await ctx.db.patch(row._id, { size: event.size });
    else {
      const { id: object, owner, store, size } = event;
      await ctx.db.insert("files", { owner, object, store, size });
    }
    return null;
  },
});

/** Set as `onDeleted`: runs once an object's bytes are gone from the provider. */
export const onDeleted = internalMutation({
  args: vDeletedEvent,
  handler: async (ctx, event): Promise<null> => {
    const row = await ctx.db
      .query("files")
      .withIndex("by_object", (q) => q.eq("object", event.id))
      .unique();
    if (row !== null) await ctx.db.delete(row._id);
    return null;
  },
});
```

Hooks run in the background after the component's own transaction, so a hook that throws doesn't undo the upload or the delete. A move fires neither hook: the object is the same, in a new place ([Copy and move](copy-and-move.md)).

## Who may do what

The component can't authorise callers; your functions do. Every public function in these docs takes the owner (and the tenant, where there is one) from `ctx.auth` or from your own tables keyed by the identity, never from its arguments, and checks the caller may touch an object before passing its id on:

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

Server-side work your own code starts (internal actions, crons, hooks) passes whatever owner your app has decided on.
