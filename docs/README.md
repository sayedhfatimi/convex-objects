# Documentation

These are the pages of the convex-objects documentation, in reading order. They are plain markdown, so they read the same here as on the docs site.

## Get started

- [Get started](get-started/README.md): install, mount, one store, the `credentials` query, a first upload and download.
- [What your app writes](what-your-app-writes.md): the `Objects` client, store declarations, the `credentials` query and the hooks.
- [Buckets](get-started/buckets.md): the bucket, a scoped key and CORS on Amazon S3, R2, B2, MinIO and MaxIO.
- [Convex file storage](get-started/convex-storage.md): a store on Convex's own file storage, and what it can't do.
- [Your app's own file storage](get-started/app-storage.md): a store on the files your app already keeps, registered in place, and what the component never deletes there.

## Use the component

- [Uploads](uploads.md): the two calls around the bytes, verification, keys, multipart, replacing, and what an upload link can still do.
- [Downloads](downloads.md): signed links, the ticking `at`, file names, batches and public URLs.
- [Server-side work](server-side.md): `put`, `read`, `head` and `listProvider` from your actions.
- [Copy and move](copy-and-move.md): copies and moves across stores and providers, and URL transfers.
- [Adoption](adoption.md): registering what is already in a bucket or your app's own file storage, and finding drift.
- [Bucket check](bucket-check.md): the read-only check of a store's set-up.
- [Tenants and quotas](tenants-and-quotas.md): several customers in one deployment, keys across tenants, and limits.
- [Housekeeping](housekeeping.md): expiry, deletes and tombstones, the sweep, and deleting a prefix.
- [Self-hosting](self-hosting.md): a self-hosted backend, and what export and import carry.

## Guides

- [Guides](guides/README.md): what the three guides build.
- [Profile pictures](guides/profile-pictures.md): browser uploads with `accept` and `maxSize`, shown with a ticking `at`.
- [Video uploads](guides/video-uploads.md): multipart uploads with progress and cancel.
- [Worker outputs](guides/worker-outputs.md): a worker writing many files with `uploadLinks` and `put`.

## Providers and trust

- [Capabilities](providers/README.md): every preset, supported or experimental, and what each can do.
- [Changing provider](providers/changing-provider.md): moving a store's objects to another provider, ids unchanged.
- [Credentials and the security model](security.md): how keys reach the component, and what it guarantees.
- [Verified live, and what is not yet](verified-live.md): what was checked against real providers, and how the live probes run.

## API reference

- [API reference](reference/README.md): what is public, which `ctx` each method takes, and the entry format.
- [Objects client](reference/objects-client.md): the `Objects` constructor and its options, `appStorage` among them.
- [Stores](reference/stores.md): every field of a store declaration.
- [Mounting](reference/mounting.md): `convex.config` and `ComponentApi`.
- [Uploads](reference/uploads.md): `createUpload`, `uploadLinks`, `uploadTarget`, `completeUpload`, `replace`.
- [Downloads](reference/downloads.md): `downloadUrl`, `downloadUrls`, `publicUrl`.
- [The register](reference/register.md): `get`, `getByKey`, `list`, `listPrefix`, `usage`, `updateMetadata`, `register`, `forget`, `delete`, `deleteMany`.
- [Server-side](reference/server-side.md): `put`, `read`, `head`, `listProvider`, `deletePrefix`.
- [Jobs](reference/jobs.md): `copy`, `move`, `copyToUrl`, `restoreFromUrl`, `createFromUrl`, `adopt`, `reconcile`, `job`, `jobItems`.
- [Bucket check](reference/check.md): `check`.
- [Hooks and callbacks](reference/hooks.md): `credentials`, `onUploaded`, `onDeleted`, `envCredentials`, `credentialsArgs`, `appStorageFunctions`.
- [React](reference/react.md): `uploadTo`, `useUpload`, `useTimeBucket`.
- [Types](reference/types.md): every exported type, `ObjectsError` and the validators.
- [Testing](reference/testing.md): the `@sayedhfatimi/convex-objects/test` helper.
