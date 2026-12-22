# Verified live, and what is not yet

This page lists what has been checked against real providers and a real Convex backend, what has not yet, and how the live probes that settle it are run.

Every preset is **experimental** until everything it claims has been checked on the real provider, browser uploads included; [Capabilities](providers/README.md) marks each one, and only a preset whose every check passed is marked supported. Amazon S3, R2, B2 and Convex storage are supported: the live probes below passed on each ([Results](#results-2026-12-09)); Convex storage's upload size limit is the one claim not checked, for `convex` and `app` stores alike. R2's bucket check misread its bucket-scoped token at first; since the fix, its live re-run passed (green, with a note to check CORS in the Cloudflare dashboard). MinIO is supported: its suites below run in CI on every PR, and browser uploads to it were checked on the example app. MaxIO is experimental: its server-side operations pass the same CI suites, but browser uploads to it fail its CORS preflight (403, see below). Your app's own file storage (`app`) is supported: its run on Convex's cloud passed ([Results](#results-2026-12-21-the-apps-own-file-storage)); some of its paths ran only in tests and on the self-hosted backend ([Not yet verified live](#not-yet-verified-live)).

## Results (2026-12-09)

The live probes ran on a cloud Convex dev deployment, with the example page served locally against it, on a throwaway AWS S3 bucket (us-east-1), an R2 bucket and a B2 bucket, each with a bucket-scoped key and CORS for the page's origin, and on the deployment's own Convex storage:

| Probe                                                                 | `s3`                                                                        | `r2`                                                                               | `b2`                                                              | `convex`                            |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ----------------------------------- |
| Bucket check (`probes:checkAll`)                                      | green                                                                       | red: the object token can't read CORS (fixed; the live re-run passed, with a note) | green; CORS isn't readable on B2, so the step notes the dashboard | not applicable (no bucket)          |
| `putListCopyDelete` (key `venue=a b+ü.txt`, list, copy byte for byte) | pass                                                                        | pass                                                                               | pass                                                              | not applicable (no app-chosen keys) |
| Browser single upload, links read back byte for byte                  | pass                                                                        | pass                                                                               | pass, once its CORS rule was set                                  | pass                                |
| Browser multipart upload (20 MiB, 8 MiB parts)                        | pass                                                                        | pass                                                                               | pass                                                              | not applicable (no multipart)       |
| Download file name (`responseOverrides`)                              | pass (`Content-Disposition` checked with curl; CORS hides it from the page) | pass                                                                               | not claimed                                                       | not claimed                         |
| Delete from the page                                                  | the old link 404s                                                           | the old link 404s                                                                  | the old link 404s                                                 | the old link 404s                   |

Moves of 1 MiB between providers (`crossProviderMove`), `r2` → `b2`, `b2` → `r2`, `convex` → `r2`, `s3` → `convex` and `r2` → `s3`, each kept the object's id and its bytes. Every link above was signed in a mutation or a query on Convex's cloud.

The provider integration suite also ran against the three buckets ([below](#the-provider-suite-against-real-buckets)): it proved every capability each preset claims, `conditionalPut` and `signedContentLength` on Amazon S3 and R2 included (a body of another length is refused, a second conditional `PUT` gets 412), along with signed content types, download overrides, stored headers, multipart, part copies, ranged reads, listing and batch deletes. The failures it showed were the suite's own setup assumptions and R2's two answers the bucket check misread (CORS unreadable by the object token, and `AccessDenied` for a missing bucket); all are fixed since, and the R2 bucket check's live re-run passed.

MinIO and MaxIO weren't part of this run: a cloud deployment can't reach local containers, and CI covers both on every PR.

## Results (2026-12-12): plain links and copies to an exact key

Run for 0.2.0 on a throwaway Amazon S3 bucket (us-east-1), an R2 bucket and a B2 bucket, each with a bucket-scoped key and no CORS rule (nothing ran in a browser).

The provider integration suite ([below](#the-provider-suite-against-real-buckets)) passed on all three: a plain link took a `PUT` with another `Content-Type`, one with none and a second `PUT`, while a hardened link refused another type (403) on all three, and a second `PUT` (412) on Amazon S3 and R2 (B2 doesn't claim `conditionalPut`); a server-side copy without a type kept the source's stored type and one with a type wrote the new one.

The component end to end, from a self-hosted Convex backend reaching the three buckets, once per store:

| Check                                                                                  | `s3`                                                             | `r2`              | `b2`              |
| -------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ----------------- | ----------------- |
| `plainPut` upload with no declared type, sent with only `Content-Type: image/png`      | signed `host` only; `ready`, 18 bytes, type `image/png` recorded | the same          | the same          |
| A second `PUT` to the used plain link within `uploadTtl` (the documented residual)     | 200, the new bytes and type stored                               | 200               | 200               |
| `copy` to an exact key in the same store with `to.contentType` (server-side `REPLACE`) | `ready`, the provider reports the new type                       | the same          | the same          |
| `copy` to an exact key in another provider, no `to.contentType` (streamed)             | to `r2`: `ready`, bytes equal, the source's type                 | to `b2`: the same | to `s3`: the same |
| `copy` to the source's own key                                                         | `KEY_TAKEN` at the call                                          | the same          | the same          |

A first run copied after re-sending the source's bytes through its plain link: every copy failed its item, which is what the source's pinned ETag (`If-Match`) predicts; the failure reason was not recorded.

## Results (2026-12-21): the app's own file storage

Run for 0.4.0 on a cloud Convex dev deployment, with the example app deployed to it declaring only its `convex` and `app` stores (no bucket, no provider keys). The app's file storage was empty before the run. The run's files were `POST`ed from outside the deployment to the app's own upload URL (`appStorage:uploadUrl`, the mutation `appStorageFunctions()` builds), four with a content type of the run's own and one plain-text file the owner query had to leave alone, and each file's `ctx.storage.getUrl` string was saved. Every step ran with `convex run` against the example's internal functions in [`example/convex/backendProbes.ts`](../example/convex/backendProbes.ts) (`appAdopt`, `appDownloadUrls`, `appRegister`, `appComplete`, `appForget` and the others), and the check with `probes:checkAll`.

| Check                                                                                          | Result                                                                                                                                                                                   |
| ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reconcile` before adoption (prefix `""`)                                                      | `done`: the 5 files counted as unregistered (`progress.objects`), nothing skipped, nothing missing                                                                                       |
| `adopt` with an owner query answering only for the run's files (`null` for the plain-text one) | `done`: 4 objects, 10,148 bytes, 1 skipped; each `ready`, `origin: "adopted"`, with the file's own size and content type                                                                 |
| `reconcile` again                                                                              | 1 file unregistered (the plain-text one), nothing missing                                                                                                                                |
| `downloadUrls` for the 4 adopted objects in one query, and `downloadUrl` for two of them       | each the very string `ctx.storage.getUrl` gave the app; fetched, 200, the bytes equal to those `POST`ed                                                                                  |
| `register` of a fifth file the app stored after adoption                                       | `ready`, `origin: "adopted"`, the file's own size and type; its link the app's `getUrl` string, bytes equal; a second `register` of it refused (`is already registered in an app store`) |
| `createUpload` from a mutation, a `POST` from outside to the URL it returned, `completeUpload` | `ready`, `origin: "upload"`, 6,037 bytes; its link the app's `getUrl` string, bytes equal                                                                                                |
| `forget` of an adopted object                                                                  | a tombstone with `forgotten: true`; the file still in the app's storage (`fileMeta` answers, its URL 200); the next `reconcile` counted it as unregistered again                         |
| `delete` of an adopted object                                                                  | a tombstone; the file gone from the app's storage (`fileMeta` `null`, its URL 404)                                                                                                       |
| The app deleting an adopted object's file itself, then `reconcile`                             | the object reported `missing` by the second pass; `forget` then made it a tombstone                                                                                                      |
| The bucket check on `app`                                                                      | green: credentials not needed, the storage reachable, the probe written, read back and deleted, the clock and CORS not applicable                                                        |
| CI's own probes on the cloud (`backendProbes:appStorage`, `backendProbes:appListing`)          | an upload from a mutation `ready`, its link the app's `getUrl` string, bytes equal; `listProvider` listed every file in creation order, in pages of two                                  |

Afterwards the remaining objects were deleted, and the two files no object held any more (the forgotten one and the plain-text one) were removed with the app's own `deleteFiles`. The app's storage was empty again, every URL the run saved answered 404, and the component's own storage and every object registered before the run were unchanged.

## Checked so far

Against real MinIO and MaxIO servers (the local containers `scripts/s3-up.sh` starts), by the provider integration suite (`bun run test:integration`):

- signed `PUT` and `GET`, keys with spaces, `+`, `=` and Unicode round-tripping exactly, multipart uploads through part links, server-side copies and part copies, ranged reads, list paging and batch deletes;
- each capability the two presets claim: on MinIO a signed `Content-Type`, `content-length` and `If-None-Match: *` are each enforced (a body of another length gets 403, a second `PUT` 412), download file names are honoured and stored headers kept; on MaxIO a presigned `PUT` signing any header but `host` is refused, so none of those is claimed, and a [`cacheControl`](reference/stores.md#storescachecontrol) store is refused;
- a plain link ([`plainPut`](uploads.md#plain-links)) takes another `Content-Type`, none, and a second `PUT`, while on MinIO a hardened link refuses another type and a second `PUT`; on MaxIO, whose hardened links are already host-only, plain and hardened links behave the same;
- a server-side copy without a type keeps the source's stored type, and one with a type writes the new one;
- the bucket check's results on a bucket without CORS, with a wrong secret (scrubbed from the error) and with a missing bucket.

The component end to end, through `convex-test` with the real S3 adapter against the same two servers (also `bun run test:integration`, on every PR): uploads verified and served, MaxIO's unsigned content type caught at verification, the pending sweep accepting an unreported upload and deleting a wrong one, copies and moves between MinIO and MaxIO (one of 300 MiB, streamed), adoption of awkward keys, and the bucket check.

On a self-hosted Convex backend, on every PR ([`example/scripts/backend-probes.ts`](../example/scripts/backend-probes.ts), the backend pinned by digest):

- an upload link signed in a mutation and a download link signed in a query, used with `fetch`; a Convex storage upload through the component, read whole and by range (206);
- 200 MiB streamed through an action into MinIO, then moved into Convex storage keeping its id; moves Convex → Convex, Convex → MinIO and MinIO → Convex keeping their ids;
- `redirect: "manual"` in the runtime (an app action, the runtime component actions run in) hands back the real 302 and its `Location`, so a guarded GET follows it by hand and a guarded upload refuses it;
- the orphan sweep's indexed range over `_storage` runs in a component mutation and schedules its next run no later than the horizon of a file it has not checked (CI doesn't wait the hour out to see the delete);
- a full `createBatch` (500 links), an adoption batch (250 keys) and `downloadUrls` (500 links), each within half the 1 s limit on a function's own time (CI fails at 500 ms);
- the register's `by_store_key` index orders keys by their UTF-8 bytes (fullwidth and emoji keys included), as adoption's merge with the provider's listing needs;
- a `plainPut` upload end to end on MinIO (signed with only `host`, sent with only `Content-Type`, completed, `ready` with the measured size and the stored type), and a copy to an exact key with a new type (`to.key`, `to.contentType`) on MinIO;
- `convex export --include-file-storage` holds the component's tables and its files;
- an `app` store: `createUpload` from a mutation (the component's mutation calling your app's `uploadUrl` mutation by handle), a `POST` to the URL it returned, `completeUpload` and verification to `ready`; its download link the very string `ctx.storage.getUrl` gives the app, serving the bytes uploaded; and `listProvider` walking five files in pages of two.

Earlier, on a self-hosted Convex backend (the signing spike, `convex` 1.51.1):

- upload links signed inside a component mutation and download links inside a component query work, and the app's [`credentials`](reference/hooks.md#credentials) query is callable from both;
- two calls in one five-minute bucket sign the identical URL, and a subscribed query is not re-run when the bucket rolls over (hence `useTimeBucket()`);
- a 300 MiB object streams from one bucket into another through a component action with flat memory, and 200 MiB streams into Convex file storage;
- `convex export --include-file-storage` and `convex import` carry the component's tables and files ([Self-hosting](self-hosting.md#export-and-import)).

On the example app with a local deployment: single and multipart browser uploads to MinIO through [`useUpload`](reference/react.md#useupload), download links, a move to Convex storage keeping the id, and delete.

## Not yet verified live

- **DigitalOcean Spaces, Wasabi, Railway Buckets, Google Cloud Storage** and `custom` stores: not probed yet; each stays experimental until its probe passes.
- **Convex storage's upload size limit**, on `convex` and `app` stores: `maxSinglePut` is a 2 GiB placeholder, not a verified limit. The component refuses a larger single upload; an upload Convex itself refuses stores nothing (a new object stays `pending` until the sweep discards it, a replace keeps its previous version, a move's item fails).
- **The rest of an `app` store's paths**: the cloud run covered adoption, `reconcile`, `register`, an upload, downloads, `forget`, `delete` and the bucket check. A server-side `put`, copies and moves into and out of an `app` store, URL transfers (`createFromUrl`, `restoreFromUrl`, `copyToUrl`), `replace`, expiry and `deletePrefix` on an `app` store ran only in `convex-test` (every PR), not on a real backend: the self-hosted backend's probes cover an upload from a mutation, its download link and `listProvider`.
- **MaxIO CORS**: MaxIO answered the example page's CORS preflight with 403, so browser uploads to it are unverified, and MaxIO stays experimental.

## Running the live probes

The probes run on the example app ([`example/convex/probes.ts`](../example/convex/probes.ts) and the page in [`example/web`](../example/web)) on a **cloud** Convex dev deployment, which also covers transactional signing on Convex's cloud. Each S3 store needs a bucket, a key limited to it, and a CORS rule for the example page's origin, `http://localhost:5173`:

- `AllowedMethods`: `PUT`, `GET`.
- `AllowedHeaders`: `content-type` and `if-none-match`.
- `ExposeHeaders`: `ETag`.

Leave the Amazon S3 bucket without CORS at first, so the bucket check's failure and its fix can be seen, then set its rule. B2 can't show that failure (its CORS isn't readable through its API), and neither can R2 with the object token below (only an admin token reads R2's CORS).

| Store                    | Where                                                                        | Bucket                               | Key scope                                                                                                                                                                              | Example app env vars                                                     |
| ------------------------ | ---------------------------------------------------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `s3`                     | a throwaway bucket and IAM user in Plutarc's AWS account, deleted afterwards | a new bucket, Block Public Access on | an IAM user whose only policy is `s3:ListBucket` and `s3:GetBucketCORS` on the bucket, and `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject`, `s3:AbortMultipartUpload` on its objects | `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`     |
| `r2`                     | the maintainer's own Cloudflare account                                      | a new bucket                         | an API token with Object Read & Write on that bucket only                                                                                                                              | `R2_BUCKET`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` |
| `b2`                     | the maintainer's own Backblaze account                                       | a new private bucket                 | an application key restricted to that bucket, read and write                                                                                                                           | `B2_BUCKET`, `B2_REGION`, `B2_KEY_ID`, `B2_APPLICATION_KEY`              |
| `local` (MinIO), `maxio` | local containers                                                             | `co-test`, created by the script     | the containers' throwaway root user                                                                                                                                                    | printed by `scripts/probes-up.sh`                                        |
| `convex`                 | the dev deployment's own file storage                                        | none                                 | none                                                                                                                                                                                   | none                                                                     |

[Buckets](get-started/buckets.md) has each provider's CORS rule and key in detail; on B2, set the rule with B2's own operation names (`s3_put`, `s3_get`, `s3_head`). MinIO and MaxIO start with one command, which also prints their env lines and the page's sign-in key:

```sh
scripts/probes-up.sh | while IFS='=' read -r name value; do
  bunx convex env set "$name" "$value"
done
```

Then, per store:

1. `bunx convex run probes:checkAll '{"origins":["http://localhost:5173"]}'`: green on each configured bucket, and red with the right fix on the one without CORS.
2. On the page (`bun run dev:web`): a single and a multipart upload (from 16 MiB), a download, a download with a file name where the provider has `responseOverrides`, and a delete.
3. `bunx convex run probes:putListCopyDelete '{"store":"r2"}'`, on each S3 store (`s3`, `r2`, `b2`, `local`, `maxio`): a server-side put to an awkward key, a listing, a copy read back byte for byte. It needs app-chosen keys and a listing, so on `convex` and `app` it refuses up front.
4. `bunx convex run probes:crossProviderMove '{"from":"r2","to":"b2"}'` and back, and from `convex` to `r2`: the id unchanged and the bytes equal.

A preset is marked supported only when all of these pass on it; a capability a probe disproves is changed, with a test, before release. The results are recorded on this page.

### The provider suite against real buckets

The provider integration suite (`src/providers/s3/s3.integration.test.ts`) runs against any bucket listed in `S3_TEST_TARGETS`, a JSON array. CI fills it with the MinIO and MaxIO containers; for real buckets, write it by hand with the same keys as the probes. Each target names its preset and endpoint, and may carry `region` (Amazon S3 and B2 sign with it) and `"cors": true` for a bucket that has CORS rules (the suite expects none otherwise):

```sh
export S3_TEST_TARGETS='[
  {"name":"aws","preset":"s3","endpoint":"https://s3.us-east-1.amazonaws.com","region":"us-east-1","bucket":"BUCKET","accessKeyId":"…","secretAccessKey":"…","cors":true},
  {"name":"r2","preset":"r2","endpoint":"https://ACCOUNT_ID.r2.cloudflarestorage.com","bucket":"BUCKET","accessKeyId":"…","secretAccessKey":"…","cors":true},
  {"name":"b2","preset":"b2","endpoint":"https://s3.eu-central-003.backblazeb2.com","region":"eu-central-003","bucket":"BUCKET","accessKeyId":"…","secretAccessKey":"…","cors":true}
]'
bun run test:integration
```

Only the provider suite uses real buckets this way; the component's end-to-end suite in the same run needs a `minio` and a `maxio` target, and skips itself without them. The suite writes under a key prefix of its own run (`it-…/`) and deletes what it wrote; a run cut short can leave objects there, so empty the bucket afterwards, as the cleanup below does. Keep the keys out of your shell history and any committed file.

### Cleaning up the AWS probe

The S3 bucket and IAM user exist only for the probe. Afterwards, in the same account:

1. Empty the bucket: `aws s3 rm s3://BUCKET --recursive`.
2. Abort any multipart upload left open: `aws s3api list-multipart-uploads --bucket BUCKET`, then `aws s3api abort-multipart-upload --bucket BUCKET --key KEY --upload-id ID` for each.
3. Delete the bucket: `aws s3api delete-bucket --bucket BUCKET`.
4. Delete the IAM user's access keys: `aws iam list-access-keys --user-name USER`, then `aws iam delete-access-key --user-name USER --access-key-id ID`.
5. Delete its inline policy (`aws iam delete-user-policy --user-name USER --policy-name POLICY`), or detach any managed one, then the user: `aws iam delete-user --user-name USER`.
6. Remove the four `S3_*` variables from the dev deployment (`bunx convex env remove S3_BUCKET`, and so on) and from any local file they were copied into.
7. Check nothing else was created: no other bucket, user, role or policy from the session.
