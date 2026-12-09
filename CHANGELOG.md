# Changelog

## 0.1.1 — 2026-12-09

### Fixed

- The package no longer ships the compiled type tests (`dist/client/hooks.test-d.*`), which nothing imported.

## 0.1.0 — 2026-12-09

The first release: an object storage component for Convex, over S3-compatible providers and Convex's own file storage.

### Added

- The `Objects` client: one register of every object (id, owner, optional tenant, status, size, type, metadata, origin), with links signed only for registered objects, and lookups by id or by `{ store, key, tenant? }`.
- Stores declared in code, on ten provider presets (Amazon S3, Cloudflare R2, Backblaze B2, MinIO, MaxIO, DigitalOcean Spaces, Wasabi, Railway Buckets, Google Cloud Storage and `custom`) and Convex file storage. Each preset declares its capabilities, and asking a store for one it lacks throws `CAPABILITY`. Amazon S3, Cloudflare R2, Backblaze B2, MinIO and Convex storage are supported, their live probes passed; every other preset is experimental until its probe passes.
- Credentials from the app's own `credentials` query, per call, used in memory and never stored; `envCredentials` builds it from environment variable names.
- Uploads: `createUpload` (a signed `PUT`, signed parts from an action for large files, or a Convex upload URL), `uploadLinks` for many app-chosen keys, `completeUpload` for one or a batch, and verification of size, type and quota before an object is `ready`. Upload links sign the declared size and `If-None-Match: *` where the provider honours them, and live for the store's `uploadTtl` (15 minutes by default).
- `replace`, keeping an object's id; `updateMetadata`.
- Downloads: `downloadUrl` and `downloadUrls`, signed in queries for a five-minute bucket and moved on by a ticking `at`; file names where the provider honours response overrides; `publicUrl` for stores behind a CDN.
- Server-side `put`, `read`, `head` and `listProvider`.
- Jobs: `copy` and `move` across stores and providers (server-side where one key reaches both, otherwise streamed, in resumable parts past `streamCopyMax`), `move` keeping ids; `copyToUrl`, `restoreFromUrl` and `createFromUrl` with a guard against private addresses; `adopt` and `reconcile`; `deletePrefix`; `job` and `jobItems`.
- The read-only bucket check, `check`, with a fix for each failure.
- Tenants, quotas per owner and per tenant, expiry (`expiresAt`, `expireAfter`), tombstones, the sweep of unreported uploads, and a sweep of unregistered files in Convex storage.
- `onUploaded` and `onDeleted` hooks, declared with `vUploadedEvent` and `vDeletedEvent`.
- React (`@sayedhfatimi/convex-objects/react`): `useUpload`, `uploadTo` and `useTimeBucket`.
- Testing (`@sayedhfatimi/convex-objects/test`): `register` for `convex-test` suites.
- Documentation, guides and an example app, with every code sample type-checked.
