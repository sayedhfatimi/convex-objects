# Buckets

This page sets up a bucket for a store on Amazon S3, Cloudflare R2, Backblaze B2, MinIO or MaxIO: the bucket itself, a key that can reach only it, and the CORS rule browsers need, then checks the result with the bucket check.

The component never changes a bucket's settings: no CORS rule, no lifecycle rule, no policy. You set those up once in the provider's dashboard or CLI, and [the bucket check](../bucket-check.md) reports what is still missing.

## What every bucket needs

- **A bucket of its own**, or a key prefix of its own (`keyPrefix: "app/"`) in a shared one. The component writes only keys it registered, but [`adopt`](../reference/jobs.md#adopt) and [`listProvider`](../reference/server-side.md#listprovider) see everything under the store's prefix.
- **A key scoped to that bucket**, allowed to list, read, write and delete objects in it, and to abort multipart uploads. The bucket check also reads the bucket's CORS configuration where the provider allows it, which needs one more permission; without it the check says so and you check CORS in the dashboard instead.
- **A CORS rule**, if browsers upload or download directly (the usual case). It allows your app's origins to `PUT` and `GET`, with these headers:
  - `AllowedHeaders`: `content-type` always; `if-none-match` on a store whose provider has `conditionalPut` (Amazon S3, R2 and MinIO); `cache-control` if the store sets [`cacheControl`](../reference/stores.md#storescachecontrol); `content-disposition` if uploads to the store pass their own `contentDisposition` (it is signed into the link, so the browser sends it). The [bucket check](../bucket-check.md) mentions it in its CORS fix on providers that store the header, but doesn't require it.
  - `ExposeHeaders`: `ETag`. A multipart upload reads each part's `ETag` from the reply to its `PUT`; a browser can't read it unless the rule exposes it, and the upload fails with "the bucket's CORS rules must expose ETag".

  `content-length` needs no entry: the browser sets it itself, from the file.

Server-side work ([`put`](../reference/server-side.md#put), copies, moves, adoption, the check itself) runs in Convex, not in a browser, and needs no CORS.

## Amazon S3

1. Create the bucket in the region you will declare (`region: "eu-west-2"`). Keep Block Public Access on: every link the component makes is signed.
2. Create an IAM user (or role) with a policy limited to the bucket:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Effect": "Allow",
         "Action": ["s3:ListBucket", "s3:GetBucketCORS"],
         "Resource": "arn:aws:s3:::my-app-uploads"
       },
       {
         "Effect": "Allow",
         "Action": [
           "s3:GetObject",
           "s3:PutObject",
           "s3:DeleteObject",
           "s3:AbortMultipartUpload"
         ],
         "Resource": "arn:aws:s3:::my-app-uploads/*"
       }
     ]
   }
   ```

   Create an access key for it and set its id and secret on your deployment. A role's short-lived keys need a cache: [Credentials that need network calls](../security.md#credentials-that-need-network-calls).
3. Under the bucket's **Permissions → Cross-origin resource sharing (CORS)**:

   ```json
   [
     {
       "AllowedOrigins": ["https://app.example.com"],
       "AllowedMethods": ["PUT", "GET"],
       "AllowedHeaders": ["content-type", "if-none-match"],
       "ExposeHeaders": ["ETag"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```

## Cloudflare R2

1. Create the bucket. Declare the store with your account id ([`accountId`](../reference/stores.md#storesaccountid), from the dashboard's R2 overview) and, for a bucket in a jurisdiction, `jurisdiction: "eu"` or `"fedramp"`.
2. Under **R2 → Manage API tokens**, create a token with **Object Read & Write**, applied to that bucket only. Its access key id and secret are the store's credentials. Such a token can't read the bucket's CORS configuration (only an admin token can), so the check's `cors` step passes with a note to check the rule in the dashboard, and its `fix` holds the policy to paste. It also gets `AccessDenied`, not `NoSuchBucket`, for a bucket that doesn't exist: if the `bucket` step fails, check the bucket's name and the token's scope.
3. Under the bucket's **Settings → CORS policy**, add the same rule as for Amazon S3 (R2 takes the same JSON).

## Backblaze B2

1. Create a private bucket. Its S3 endpoint names the region (`s3.eu-central-003.backblazeb2.com`): declare `region: "eu-central-003"`.
2. Under **Application Keys**, add a key restricted to that bucket, with read and write access (`listFiles`, `readFiles`, `writeFiles`, `deleteFiles`). Its key id and application key are the store's credentials.
3. B2 doesn't expose CORS through its S3 API, so the check can't read it: set it as custom CORS rules, with the B2 CLI's `bucket update --cors-rules` or in the dashboard. B2 names its operations, not methods:

   ```json
   [
     {
       "corsRuleName": "app-uploads",
       "allowedOrigins": ["https://app.example.com"],
       "allowedOperations": ["s3_put", "s3_get", "s3_head"],
       "allowedHeaders": ["content-type"],
       "exposeHeaders": ["etag"],
       "maxAgeSeconds": 3600
     }
   ]
   ```

   B2 doesn't have `conditionalPut`, so no `if-none-match` is sent to it.

## MinIO

Declare `provider: "minio"` with your server's `endpoint` (`https://minio.example.com`) and a bucket. Create a user with a policy limited to the bucket (`mc admin policy create`, then `mc admin user add` and `mc admin policy attach`), and use that user's keys rather than the root user's. MinIO has every capability, including `conditionalPut`, so browsers need `if-none-match` allowed.

The community MinIO server answers CORS for the whole server, not per bucket (its `MINIO_API_CORS_ALLOW_ORIGIN` setting, which allows every origin by default), and keeps no bucket CORS configuration. The bucket check reads the bucket's own configuration, finds none, and reports `cors` as failed even when browser uploads work. Check the server's setting instead.

For a server on your own network, the component's URL guard refuses `http` and private addresses in URL transfers unless you pass `allowPrivateNetwork: true` ([Copy and move](../copy-and-move.md#url-transfers)); a store's own endpoint is not affected.

## MaxIO

Declare `provider: "maxio"` with its `endpoint` and a bucket. MaxIO accepts the MinIO root-user variables, and `MAXIO_DEFAULT_BUCKETS` creates buckets at start. It has fewer capabilities than MinIO ([Capabilities](../providers/README.md)):

- It refuses any presigned `PUT` that signs a header other than `host`, so upload links sign neither the type, nor the size (`signedContentLength`), nor `if-none-match` (`conditionalPut`). Each upload is still verified when it is reported; see the remaining risk in [Uploads](../uploads.md#what-a-reused-upload-link-can-still-do).
- It keeps no `Cache-Control` or `Content-Disposition` on an object (`storedHeaders`), so a MaxIO store with `cacheControl` is refused when [`Objects`](../reference/objects-client.md#objects) is constructed, and a `contentDisposition` on an upload throws `CAPABILITY`.
- It ignores the response overrides of a download link, so [`downloadUrl`](../reference/downloads.md#downloadurl) with a `filename` throws `CAPABILITY`.

In testing, MaxIO answered a browser's CORS preflight with 403, so browser uploads to it need CORS set up on the server, which hasn't been verified; server-side work needs none.

## Upload links and their lifetime

Every upload link (a single `PUT`, or each part of a multipart upload) lives for the store's [`uploadTtl`](../reference/stores.md#storesuploadttl), 15 minutes by default, separately from download links ([`linkTtl`](../reference/stores.md#storeslinkttl)). Raise it for large files on slow connections: a part link that expires mid-upload fails that part with HTTP 403, and the React hook's error says to raise `uploadTtl`. Keep it short where it matters, because within `uploadTtl` a link can be reused, and what a reused link can still do depends on the provider: [Uploads](../uploads.md#what-a-reused-upload-link-can-still-do) has the table.

On a provider with `conditionalPut` (Amazon S3, R2, MinIO), a link to a fresh key signs `If-None-Match: *`, so it writes once. A retried `PUT` whose first attempt already landed gets HTTP 412; that is harmless, because [`completeUpload`](../reference/uploads.md#completeupload) still verifies the bytes that are there, and the React hook treats 412 as sent. This is also why browsers need `if-none-match` in `AllowedHeaders` on those providers.

## Check the bucket

Run the bucket check from an internal action with your app's origins; it writes, reads and deletes one probe object, measures the provider's clock and, where the provider exposes it, reads the CORS rule, and says what to fix for each failure:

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

[Bucket check](../bucket-check.md) explains each step and its fixes.
