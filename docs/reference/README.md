# API reference

The exact contract of `@sayedhfatimi/convex-objects`: the `Objects` client class you construct in your Convex app, its store declarations, the component definition you mount in `convex.config.ts`, the React helpers and the test helper. Every public method, option, store field, type and validator has one entry with its signature, the `ctx` it needs, its parameters, what it returns and what it throws.

## What is public

The public API is whatever the `exports` map in `package.json` exposes:

- `@sayedhfatimi/convex-objects`: the `Objects` class, `ObjectsOptions`, `StoreInput` and the other exported types, `ObjectsError`, `envCredentials`, `appStorageFunctions`, `APP_CAPABILITIES`, and the validators (`credentialsArgs`, `vCredentialPurpose`, `vUploadedEvent`, `vDeletedEvent`, `vFileMeta`, `vObjectInfo`, `vObjectRef`, `vUploadTarget`).
- `@sayedhfatimi/convex-objects/react`: `uploadTo`, `useUpload`, `useTimeBucket` and their types `UploadOptions`, `UploadResult` and `UploadState`. It needs React 18 or 19.
- `@sayedhfatimi/convex-objects/convex.config` (also importable as `@sayedhfatimi/convex-objects/convex.config.js`): the default export you pass to `app.use`.
- `@sayedhfatimi/convex-objects/_generated/component.js`: the `ComponentApi` type, which is what `new Objects(...)` takes as its first argument.
- `@sayedhfatimi/convex-objects/test`: `register`, and a default export that carries `register`, `schema` and `modules`, for tests that use `convex-test`.

Calling `components.objects.*` directly is not a supported API. The component's own functions are internal and can change in any release; go through the `Objects` class.

## Which context each method takes

Each method of `Objects` takes a Convex `ctx` as its first argument. A method that only reads the register accepts a query, mutation or action `ctx`; a method that writes the register accepts a mutation or action `ctx`; a method that calls the provider or a URL needs an action `ctx`.

| Method           | Context it accepts        |
| ---------------- | ------------------------- |
| `createUpload`   | mutation or action        |
| `completeUpload` | mutation or action        |
| `uploadLinks`    | mutation or action        |
| `uploadTarget`   | mutation or action        |
| `replace`        | mutation or action        |
| `updateMetadata` | mutation or action        |
| `register`       | mutation or action        |
| `forget`         | mutation or action        |
| `delete`         | mutation or action        |
| `deleteMany`     | mutation or action        |
| `get`            | query, mutation or action |
| `getByKey`       | query, mutation or action |
| `downloadUrl`    | query, mutation or action |
| `downloadUrls`   | query, mutation or action |
| `publicUrl`      | query, mutation or action |
| `put`            | action only               |
| `read`           | action only               |
| `head`           | action only               |
| `listProvider`   | action only               |
| `check`          | action only               |
| `copy`           | mutation or action        |
| `move`           | mutation or action        |
| `copyToUrl`      | action only               |
| `restoreFromUrl` | action only               |
| `createFromUrl`  | action only               |
| `adopt`          | mutation or action        |
| `reconcile`      | mutation or action        |
| `deletePrefix`   | mutation or action        |
| `job`            | query, mutation or action |
| `jobItems`       | query, mutation or action |
| `list`           | query, mutation or action |
| `listPrefix`     | query, mutation or action |
| `usage`          | query, mutation or action |

Some methods do more from an action than from a mutation: `createUpload` and `replace` start a multipart upload only from an action, and `uploadLinks`, `completeUpload`, `deleteMany` and `downloadUrls` split a list longer than 500 only from an action. Each entry says so.

The `ctx` types in the signatures (`QueryCtx`, `MutationCtx` and `ActionCtx`) are not exported by the package. They are your app's own, from `./_generated/server`.

## Conventions

- Ids are strings. `ObjectId` is a branded `string`; a job id is a plain `string`. Store them as strings and cast back (`id as ObjectId`) when you pass one in.
- An object is named by an [`ObjectRef`](types.md#objectref): its id, or `{ store, key, tenant? }`. A key-form ref sees only objects of its `tenant`, and a ref without a tenant sees only objects without one.
- Times (`createdAt`, `readyAt`, `expiresAt`, `deletedAt`, a target's `expiresAt`, `at`) are numbers of epoch milliseconds.
- Sizes in a store declaration take bytes or a string such as `"2 GB"` (10⁹) or `"16 MiB"` (2²⁰); durations take seconds or a string such as `"15m"`, `"1h"` or `"30d"`. See [`Size`](types.md#size) and [`Duration`](types.md#duration).
- The component throws [`ObjectsError`](types.md#objectserror) for what an app might handle (its `data.code` says which, such as `KEY_TAKEN` or `QUOTA`), and a plain `Error` for a call that is wrong as written (an argument out of range, a list too long for a mutation). Each entry lists both, with the message text an app might match on.
- `owner` and `tenant` are whatever your app decides. The component can't authorise callers: take them from `ctx.auth` or your own tables, never from a client's arguments.

## Entry format

Each entry is a heading with the bare public name, such as `createUpload`, `stores.linkTtl` or `ObjectInfo`, followed by these parts, in this order, leaving out the ones that do not apply:

1. The signature, as you would call it.
2. The context it needs.
3. Parameters: one bullet per parameter with its type, and whether it is required, optional or what it defaults to. Nested fields are indented bullets.
4. What it returns.
5. Errors: what it throws and when, with the message where an app might match on it.
6. Behaviour notes: tenant scoping, quotas, background work and capabilities, only where the code shows it.
7. An example, where one helps.
8. See also: the topic page or guide that explains when to use it.

## Index

- [Objects client](objects-client.md): the `Objects` constructor, `component`, `options`, and the `stores` and `appStorage` options.
- [Stores](stores.md): every field of a store declaration, `stores.<field>`.
- [Mounting](mounting.md): `convex.config` and the `ComponentApi` type.
- [Uploads](uploads.md): `createUpload`, `uploadLinks`, `uploadTarget`, `completeUpload` and `replace`.
- [Downloads](downloads.md): `downloadUrl`, `downloadUrls` and `publicUrl`.
- [The register](register.md): `get`, `getByKey`, `list`, `listPrefix`, `usage`, `updateMetadata`, `register`, `forget`, `delete` and `deleteMany`.
- [Server-side](server-side.md): `put`, `read`, `head`, `listProvider` and `deletePrefix`.
- [Jobs](jobs.md): `copy`, `move`, `copyToUrl`, `restoreFromUrl`, `createFromUrl`, `adopt`, `reconcile`, `job` and `jobItems`.
- [Bucket check](check.md): `check`.
- [Hooks and callbacks](hooks.md): `credentials`, `onUploaded`, `onDeleted`, `envCredentials`, `credentialsArgs` and `appStorageFunctions`.
- [React](react.md): `uploadTo`, `useUpload` and `useTimeBucket`.
- [Types](types.md): every exported type, `ObjectsError` and the validators (`credentialsArgs` is with the hooks).
- [Testing](testing.md): `register` and the default export of `@sayedhfatimi/convex-objects/test`.
