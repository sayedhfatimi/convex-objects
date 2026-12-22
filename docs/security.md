# Credentials and the security model

This page explains how credentials reach the component and what it keeps and does not keep, then what the component guarantees about objects and links, and what stays your app's job.

## Credentials

Your [`credentials`](reference/hooks.md#credentials) query is an internal query of yours. The component calls it with `{ store, tenant, purpose }` every time it needs a key (to sign an upload or download link, or to call the provider for a check, a copy, a delete or a listing), uses the result in memory, and discards it. No access key, secret or session token is written to a table, a job row, a log line or an error message; provider error text is scrubbed of every credential string before it goes anywhere. What the component stores is a function handle for your query (a reference, not a secret).

For keys in environment variables, [`envCredentials`](reference/hooks.md#envcredentials) builds the handler from the variables' names ([What your app writes](what-your-app-writes.md#the-credentials-query)). A variable that is missing throws naming the variable, and the component reports only that credentials couldn't be had (`CREDENTIALS`).

`purpose` says what the key is for (`upload`, `download`, `read`, `write`, `delete`, `list`, `copy`, `check`), so a query can return a narrower key per purpose where the provider supports it.

## A bucket per tenant

The answer may carry `bucket`, `endpoint` or `region` as well as the key, overriding the store's, so one store can serve each tenant from its own bucket or account. Look the tenant up in your own records:

```ts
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

Keys still share one key space per store, even with a bucket per tenant: a key one tenant holds throws `KEY_TAKEN` for every other tenant, so start app-chosen keys with the tenant. See [Tenants and quotas](tenants-and-quotas.md#keys-across-tenants).

## Credentials that need network calls

The query can't make network calls: links are signed in the component's queries and mutations, which can't call actions. Keys in environment variables, or keys your app keeps in its own tables (encrypted under a key in an environment variable, decrypted with Web Crypto), work as they are. Keys that come from a service, such as AWS STS sessions for an IAM role, or secrets a KMS must decrypt, need a cache: a scheduled action fetches them into your own table before they expire, and the query reads the cache.

First, a table for the cached session:

```ts
/** Your table: the cached session for a store whose keys come from STS. */
export const credentialCache = defineTable({
  store: v.string(),
  accessKeyId: v.string(),
  secretAccessKey: v.string(),
  sessionToken: v.string(),
  expiresAt: v.number(),
}).index("by_store", ["store"]);
```

The action that fetches it (here STS `AssumeRole`, signed with `aws4fetch`) and the mutation that stores it:

```ts
/** Assumes the role (STS, a network call, so an action) and caches the session. */
export const refreshRecordsCredentials = internalAction({
  args: {},
  handler: async (ctx): Promise<null> => {
    const sts = new AwsClient({
      accessKeyId: env("AWS_ACCESS_KEY_ID"),
      secretAccessKey: env("AWS_SECRET_ACCESS_KEY"),
      service: "sts",
      region: "us-east-1",
    });
    const res = await sts.fetch("https://sts.amazonaws.com/", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        Action: "AssumeRole",
        Version: "2011-06-15",
        RoleArn: env("RECORDS_ROLE_ARN"),
        RoleSessionName: "convex-objects",
        DurationSeconds: "3600",
      }).toString(),
    });
    if (!res.ok) throw new Error(`AssumeRole failed with HTTP ${res.status}`);
    const xml = await res.text();
    const field = (name: string): string => {
      const found = new RegExp(`<${name}>([^<]+)</${name}>`).exec(xml)?.[1];
      if (found === undefined) throw new Error(`AssumeRole sent no ${name}`);
      return found;
    };
    await ctx.runMutation(internal.readmeExamples.saveCredentials, {
      store: "records",
      accessKeyId: field("AccessKeyId"),
      secretAccessKey: field("SecretAccessKey"),
      sessionToken: field("SessionToken"),
      expiresAt: Date.parse(field("Expiration")),
    });
    return null;
  },
});

export const saveCredentials = internalMutation({
  args: {
    store: v.string(),
    accessKeyId: v.string(),
    secretAccessKey: v.string(),
    sessionToken: v.string(),
    expiresAt: v.number(),
  },
  handler: async (ctx, session): Promise<null> => {
    const old = await ctx.db
      .query("credentialCache")
      .withIndex("by_store", (q) => q.eq("store", session.store))
      .unique();
    if (old === null) await ctx.db.insert("credentialCache", session);
    else await ctx.db.replace(old._id, session);
    return null;
  },
});
```

A cron that runs the action well inside the session's lifetime, exported as the default from `convex/crons.ts`:

```ts
/** Export this as the default from `convex/crons.ts`: a refresh every half hour keeps an hour-long session fresh. */
export const recordsCrons = () => {
  const crons = cronJobs();
  crons.interval(
    "refresh records credentials",
    { minutes: 30 },
    internal.readmeExamples.refreshRecordsCredentials,
  );
  return crons;
};
```

And the `credentials` query's branch for that store ([What your app writes](what-your-app-writes.md#the-credentials-query)), reading the cache and refusing a session about to expire:

```ts
/** The cached session, while it has at least five minutes left. */
async function cachedCredentials(db: DatabaseReader): Promise<S3Credentials> {
  const row = await db
    .query("credentialCache")
    .withIndex("by_store", (q) => q.eq("store", "records"))
    .unique();
  if (row === null || row.expiresAt < Date.now() + 5 * 60_000) {
    throw new Error("the records session is not cached, or is expiring");
  }
  const { accessKeyId, secretAccessKey, sessionToken } = row;
  return { accessKeyId, secretAccessKey, sessionToken };
}
```

Run the action once by hand after deploying, so the cache exists before the first link is signed. While the cache is empty or stale, calls on that store fail with `CREDENTIALS` rather than signing with an expired session. The cached session is a credential in your table: keep the table internal, as everything here is.

## What the component guarantees

- **Every object is registered, and links are signed only for registered objects.** There is no call that signs a link for a key nobody registered: reads by key go through the register and return `null` for an unknown key.
- **Uploads are verified.** An object becomes `ready` only once the provider holds it within the store's [`maxSize`](reference/stores.md#storesmaxsize), with the declared type, when one is declared, and within quota; anything else is deleted and the object fails ([Uploads](uploads.md)). On an `app` store a failed upload's file is kept instead, as the next point says.
- **Upload links are narrowed** where the provider allows: the size signed, a fresh key writable once, and a short [`uploadTtl`](reference/stores.md#storesuploadttl). What a reused link can still do, per provider, is on [Uploads](uploads.md#what-a-reused-upload-link-can-still-do). A [plain link](uploads.md#plain-links) (`plainPut`) is an explicit opt-out of these measures: it signs only `host`, so within `uploadTtl` its holder can write again, with other bytes or another type, after verification.
- **Links serve verified bytes, with one exception.** A [`replace`](reference/uploads.md#replace) of an object whose key your app chose overwrites it in place. The object is `replacing` meanwhile and gets no new link (signed, public or server-side) until the new version is verified. A link signed before the replace, or a public URL handed out earlier, still names the key, though: from the moment the uploader's `PUT` lands until verification it serves the new, unverified bytes, and if verification fails the object ends `failed` with its previous version gone. With keys the component chooses, a replacement goes to a fresh key and links serve only verified bytes, so an app that must never serve unverified bytes should let the component choose the keys of objects it replaces ([Uploads](uploads.md#replacing-an-object)).
- **Download links are per object and time-limited** (except on Convex storage, whose serving URLs don't expire), and never outlive the provider's limit.
- **URLs your app passes are guarded** in URL transfers, and never stored ([Copy and move](copy-and-move.md#the-url-guard)).
- **A capability a store lacks is refused** at the call, by name, never quietly skipped.
- **In your app's own file storage, a file is deleted only when you ask, or when the component wrote it.** On an `app` store the component deletes a file on `delete`, `deleteMany`, `deletePrefix`, expiry, a verified `replace` (the previous version) or a `move` (the source), and a file it wrote itself (a `put`, a copy or move into the store, a URL transfer) that it couldn't record or that failed verification, and the bucket check's probe. It never deletes a file a caller named with `completeUpload` that was never verified, a file another object holds, or a file no object holds that the component didn't write: there is no sweep of your app's storage ([What the component deletes in your storage](get-started/app-storage.md#what-the-component-deletes-in-your-storage)).

## What stays your app's job

- **Which file an `app` upload names.** The `storageId` passed to `completeUpload` comes from the caller: see the warning below.
- **Files left in your app's storage.** On `app` stores, an upload a caller completed with `completeUpload` that then failed, or was deleted before it was verified, leaves its file, and so does an abandoned upload (a file `POST`ed and never reported); the component never deletes those: [Files left for you to clean up](get-started/app-storage.md#files-left-for-you-to-clean-up). A failed `put`, copy or URL transfer's file is the component's own write, and is deleted.
- **Who may do what.** The component can't see who is calling. Your functions authorise each caller and derive `owner` and `tenant` from `ctx.auth` or your own records, never from arguments, before calling the component.
- **The bucket's own settings**: keeping it private, its CORS rule, its key's scope, lifecycle rules, Object Lock. The component never changes a bucket; the [bucket check](bucket-check.md) reads what it can.
- **URLs from users.** The URL guard checks addresses written literally, not names that resolve to private addresses; check user-supplied URLs against your own rules.
- **Public stores.** A store with [`publicBaseUrl`](reference/stores.md#storespublicbaseurl) serves every `ready` object at a stable unsigned URL; make sure only public files go there.

> **Warning: on an `app` store, a storage id from a caller can claim any newer file.** [`completeUpload`](reference/uploads.md#completeupload) takes the upload's `storageId` from whoever reports it, and checks only that the file exists, was stored after the upload was created, and that no object holds it. Your app's storage holds files your other code stored too, so a caller who completes their own upload with the id of a newer file that no object holds claims that file as theirs, and may later delete it. Where your own code stored the file, call [`register`](reference/register.md#register) with the id `ctx.storage.store` returned, and never pass a caller's storage id to `register` either ([Your app's own file storage](get-started/app-storage.md#register-a-file-your-code-stored)).
