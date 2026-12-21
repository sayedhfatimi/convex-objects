# Capabilities

This page lists every provider preset, where each one's endpoint comes from, whether it is supported or still experimental, and what each can do.

A store's `provider` picks one of these presets. A preset counts as **supported** only once everything it claims has been checked on the real provider, browser uploads included (one exception: Convex storage's upload size limit, below) ([Verified live](../verified-live.md)). Until then it is **experimental**: it follows the provider's documentation and the component's own tests run against a fake, or, as with MaxIO, part of it is checked and part is not. The values here are the presets' own (`src/providers/presets.ts`), and change together with them.

## Presets

| `provider` | Provider                                              | Status       | Endpoint                                                                           | Store must declare    | Addressing   |
| ---------- | ----------------------------------------------------- | ------------ | ---------------------------------------------------------------------------------- | --------------------- | ------------ |
| `s3`       | Amazon S3                                             | supported    | `https://s3.<region>.amazonaws.com`                                                | `bucket`, `region`    | virtual-host |
| `r2`       | Cloudflare R2                                         | supported    | `https://<accountId>.r2.cloudflarestorage.com` (or `.<jurisdiction>.` before `r2`) | `bucket`, `accountId` | path         |
| `b2`       | Backblaze B2                                          | supported    | `https://s3.<region>.backblazeb2.com`                                              | `bucket`, `region`    | path         |
| `minio`    | MinIO                                                 | supported    | the store's `endpoint`                                                             | `bucket`, `endpoint`  | path         |
| `maxio`    | MaxIO                                                 | experimental | the store's `endpoint`                                                             | `bucket`, `endpoint`  | path         |
| `spaces`   | DigitalOcean Spaces                                   | experimental | `https://<region>.digitaloceanspaces.com`                                          | `bucket`, `region`    | virtual-host |
| `wasabi`   | Wasabi                                                | experimental | `https://s3.<region>.wasabisys.com`                                                | `bucket`, `region`    | virtual-host |
| `railway`  | Railway Buckets                                       | experimental | the store's `endpoint`                                                             | `bucket`, `endpoint`  | virtual-host |
| `gcs`      | Google Cloud Storage (S3 interoperability, HMAC keys) | experimental | `https://storage.googleapis.com`                                                   | `bucket`              | path         |
| `custom`   | any other S3-compatible store                         | experimental | the store's `endpoint`                                                             | `bucket`, `endpoint`  | path         |
| `convex`   | Convex file storage                                   | supported    | none                                                                               | nothing               | none         |
| `app`      | your app's own Convex file storage                    | supported    | none                                                                               | nothing               | none         |

Amazon S3, R2 and B2 are supported: every live probe passed on a real bucket of each, browser uploads included, and the provider suite proved each capability they claim ([Verified live](../verified-live.md#results-2026-12-09)). R2's bucket check misread its bucket-scoped token at first; since the fix, its live re-run passed. MinIO is supported: its suites run against a real MinIO server in CI on every PR, and browser uploads to it were checked on the example app. MaxIO is experimental: its server-side operations pass the same CI suites, but it answers a browser upload's CORS preflight with 403, so browser uploads to it are unverified.

Convex storage has no preset of its own in `presets.ts`. It is supported: uploads, downloads, deletes and moves to and from S3 stores passed on Convex's cloud. Its `maxSinglePut` is still a placeholder, not a verified limit, and the one claim not checked (below).

`app` is your app's own Convex file storage ([Your app's own file storage](../get-started/app-storage.md)), reached through the functions the [`appStorage`](../reference/objects-client.md#appstorage) option names; a store declares nothing else. Its capabilities are Convex storage's, with `list` and `batchDelete` ([`APP_CAPABILITIES`](../reference/types.md#app_capabilities)). It is supported: adopting files in place with their URLs unchanged, `register`, an upload, its download link, `forget`, a delete and the bucket check passed on Convex's cloud ([Verified live](../verified-live.md#results-2026-12-21-the-apps-own-file-storage)), and an upload from a mutation, its download link and a listing over several pages pass on a self-hosted backend in CI.

The region defaults to `auto` on R2, Railway and GCS and to `us-east-1` on MinIO, MaxIO and `custom`. A store may override `endpoint` and `addressing`, and the `bucket` (also `endpoint` and `region`) may come from the credentials instead, for a bucket per tenant. A `custom` store may also override any capability with `capabilities: { … }`; no other preset may.

## What each can do

Asking a store for something its provider can't do throws `CAPABILITY` at the call, naming the capability.

| Capability                                                | `s3`   | `r2`             | `b2`   | `minio` | `maxio` | `spaces`, `wasabi` | `railway` | `gcs`  | `custom` | `convex`            | `app`               |
| --------------------------------------------------------- | ------ | ---------------- | ------ | ------- | ------- | ------------------ | --------- | ------ | -------- | ------------------- | ------------------- |
| `list`: listing, for `adopt`, `reconcile`, `listProvider` | yes    | yes              | yes    | yes     | yes     | yes                | yes       | yes    | yes      | no                  | yes                 |
| `multipart`: parts of 5 MiB to 5 GiB, up to 10,000        | yes    | yes, equal parts | yes    | yes     | yes     | yes                | yes       | yes    | no       | no                  | no                  |
| `maxSinglePut`: largest single upload                     | 5 GiB  | 5 GiB − 5 MiB    | 5 GiB  | 5 GiB   | 5 GiB   | 5 GiB              | 5 GiB     | 5 GiB  | 5 GiB    | 2 GiB (placeholder) | 2 GiB (placeholder) |
| `maxLinkTtl`: longest link                                | 7 days | 7 days           | 7 days | 7 days  | 7 days  | 7 days             | 7 days    | 7 days | 7 days   | links don't expire  | links don't expire  |
| `expiringLinks`                                           | yes    | yes              | yes    | yes     | yes     | yes                | yes       | yes    | yes      | no                  | no                  |
| `appKeys`: keys your app chooses                          | yes    | yes              | yes    | yes     | yes     | yes                | yes       | yes    | yes      | no                  | no                  |
| `publicUrls`: `publicBaseUrl`                             | yes    | yes              | yes    | yes     | yes     | yes                | yes       | yes    | yes      | no                  | no                  |
| `serverSideCopy`                                          | yes    | yes              | yes    | yes     | yes     | yes                | yes       | yes    | no       | no                  | no                  |
| `uploadPartCopy`: server-side copy of large objects       | yes    | yes              | yes    | yes     | yes     | no                 | no        | no     | no       | no                  | no                  |
| `batchDelete`                                             | yes    | yes              | yes    | yes     | yes     | yes                | yes       | no     | no       | no                  | yes                 |
| `signedContentType`: type signed into upload links        | yes    | yes              | yes    | yes     | no      | no                 | no        | yes    | no       | no                  | no                  |
| `responseOverrides`: download `filename`, `disposition`   | yes    | yes              | no     | yes     | no      | no                 | no        | yes    | no       | no                  | no                  |
| `corsReadable`: the bucket check reads CORS               | yes    | yes              | no     | yes     | yes     | no                 | no        | yes    | no       | no                  | no                  |
| `storedHeaders`: `cacheControl`, `contentDisposition`     | yes    | yes              | yes    | yes     | no      | yes                | yes       | yes    | yes      | no                  | no                  |
| `signedContentLength`: size signed into upload links      | yes    | yes              | yes    | yes     | no      | yes                | no        | yes    | no       | no                  | no                  |
| `conditionalPut`: `If-None-Match: *` on fresh keys        | yes    | yes              | no     | yes     | no      | no                 | no        | no     | no       | no                  | no                  |

Where `signedContentType` is missing, the type isn't signed into the link, but it is still checked when the upload is verified, on every provider. What `signedContentLength` and `conditionalPut` change for a reused upload link is on [Uploads](../uploads.md#what-a-reused-upload-link-can-still-do). Convex storage's `maxSinglePut` is a placeholder until a live probe confirms its real limit: the component refuses a larger single upload, and an upload Convex itself refuses stores nothing: a new object stays `pending` until the sweep discards it, a replace leaves the previous version in place, and a move into Convex storage fails that item. R2's `corsReadable` means an admin token can read the rules; the bucket-scoped object token the docs prescribe can't, and the bucket check then points to the dashboard ([Bucket check](../bucket-check.md#where-it-cant-see)).

## Changing provider

Objects move between providers with a move job that keeps each object's id: [Changing provider](changing-provider.md).
