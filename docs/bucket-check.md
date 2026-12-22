# Bucket check

This page explains the bucket check: a read-only test of a store's set-up that says, for each problem it finds, what to change in the provider's dashboard.

## Run it

[`check`](reference/check.md#check) runs from an action, for one store and the origins your app's pages are served from:

```ts
/** Checks each S3 store for the app's origin; run it after any change to a bucket. */
export const checkBuckets = internalAction({
  args: {},
  handler: async (ctx): Promise<CheckReport[]> => {
    const reports: CheckReport[] = [];
    for (const store of ["uploads", "assets", "archive", "scratch"]) {
      reports.push(
        await objects.check(ctx, {
          store,
          origins: ["https://app.example.com"],
        }),
      );
    }
    return reports;
  },
});
```

Run it after creating a bucket, after changing its CORS rule or key, and when uploads start failing. It never changes the bucket: no CORS rule, no setting. Its only write is its own probe object, under `<keyPrefix>.convex-objects-check/`, which is never registered and is deleted even when the check fails half way.

## What it checks

The report has `ok` for the store and one result per step, each with a `detail` and, when it failed, a `fix`:

| Step          | Passes when                                                                          | A typical fix                                                                                   |
| ------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `credentials` | your `credentials` query returns a key the provider accepts                          | return this store's key id and secret; check the key isn't revoked or expired                   |
| `bucket`      | a one-key listing of the store's prefix succeeds                                     | create the bucket, or correct the store's bucket, endpoint or region; grant the key list access |
| `write`       | the probe object is written                                                          | grant the key write access under the prefix                                                     |
| `read`        | the probe object reads back with the same bytes                                      | grant read access; look for a proxy that rewrites bodies                                        |
| `delete`      | the probe object is deleted and gone                                                 | grant delete access; check Object Lock and versioning rules                                     |
| `clock`       | the provider's clock is within 5 minutes of your deployment's                        | sync the provider's clock (NTP); signed requests fail past 15 minutes                           |
| `cors`        | each origin may `PUT` and `GET` with the headers uploads need, and `ETag` is exposed | add the origin, the method, the missing header or `ExposeHeaders: ETag`                         |

The `cors` step requires the headers browser uploads to that store send: `content-type`; `if-none-match` where the provider has `conditionalPut`; `cache-control` where the store sets [`cacheControl`](reference/stores.md#storescachecontrol). It also requires `ExposeHeaders: ETag`, which multipart uploads read from each part's reply ([Uploads](uploads.md#multipart-uploads)). It doesn't require `content-disposition`, which only uploads that pass their own `contentDisposition` send; on a provider that stores that header, its fix text reminds you to allow it if yours do.

## Where it can't see

- **CORS on B2, Spaces, Wasabi, Railway and `custom` stores** isn't readable through their APIs. The step passes with a note to check the rule in the dashboard, and its `fix` says what the rule must allow.
- **A key that may not read the bucket's CORS configuration** fails the step with `AccessDenied`; grant the permission (`s3:GetBucketCORS` on Amazon S3) or check the rule in the dashboard.
- **On R2**, only an admin token may read CORS; the bucket-scoped token with Object Read & Write that [Buckets](get-started/buckets.md#cloudflare-r2) prescribes may not. Its `AccessDenied` passes the step, as on B2, with a note to check the rule under the bucket's **Settings → CORS policy**, and a `fix` holding the policy to paste. An admin token's read is checked as on Amazon S3.
- **A missing R2 bucket** answers a bucket-scoped token with `AccessDenied`, not `NoSuchBucket`, so on R2 the `bucket` step's fix names both causes: create the bucket, or scope the token to it.
- **MinIO** keeps CORS for the whole server rather than per bucket, so the step reports "no CORS rules" even when browser uploads work ([Buckets](get-started/buckets.md#minio)).
- **Convex storage**, the component's or your app's, has no key, clock or CORS to check: the `credentials`, `clock` and `cors` steps pass as not needed or not applicable. The `bucket` step still checks the storage: on a `convex` store, which can't be listed, it passes and leaves the proof to the probe's write; on an `app` store it lists your app's storage through the functions [`appStorageFunctions`](reference/hooks.md#appstoragefunctions) builds, and fails when they can't be reached. The check writes, reads and deletes its probe file there, named by its storage id.

With no origins, the `cors` step is skipped and passes. [Buckets](get-started/buckets.md) has the rule to set for each provider.
