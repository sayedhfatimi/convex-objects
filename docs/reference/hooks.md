# Hooks and callbacks

The three Convex functions of your own that the component calls, the helper that builds the first, and the validators of its arguments. Each is an option of `Objects`, given as a reference to an `internal` function of your app: [`credentials`](#credentials) is a query, and [`onUploaded`](#onuploaded) and [`onDeleted`](#ondeleted) are mutations. Construct `Objects` as described in [Objects client](objects-client.md#objects). Types are in [Types](types.md).

`Objects` turns each reference into a function handle on every call that sends the component its configuration (every method but `get`, `getByKey`, `list`, `job` and `jobItems`), and the component records the handles in the configuration each object is created under. Background work on an object (verification, deletes, expiry) calls the hooks of that object's configuration, so the functions must stay in your deployment while objects created under them exist. Declare each function's `args` with the component's validators ([`credentialsArgs`](#credentialsargs), [`vUploadedEvent`](types.md#vuploadedevent), [`vDeletedEvent`](types.md#vdeletedevent)) rather than by hand, and the references pass to the options with no cast.

## `credentials`

```ts
type CredentialsOption = FunctionReference<
  "query",
  "internal",
  CredentialsArgs,
  S3Credentials | null
>;
```

The internal query that returns a store's credentials for one call. It is the only place the component gets a key from. The option is required. `CredentialsOption` in the signature is a name for the option's type used in this reference; the package exports no type of that name.

**Parameters:** the query receives one argument object, a [`CredentialsArgs`](types.md#credentialsargs):

- `store` (`string`). The store the key is for, by its name in `stores`.
- `tenant` (`string | null`). The tenant of the call or the object, `null` when there is none.
- `purpose` ([`CredentialPurpose`](types.md#credentialpurpose)). What the key is for. See Behaviour.

**Returns:** an [`S3Credentials`](types.md#s3credentials), or `null` for a store it has no key for. `accessKeyId` and `secretAccessKey` must be strings that are not empty. `bucket`, `endpoint` and `region` override the store's own, so one store can serve each tenant from its own bucket or account.

**Errors:** a failure of your query is never shown as it is: whatever it throws is dropped, because its message may name a secret, and the component throws its own text instead, to the method that needed the key.

- `credentials callback failed`: your query threw. The code is `CREDENTIALS`.
- `credentials callback returned none for store "`: your query returned `null` for a store that needs a key. The code is `CREDENTIALS`.
- `credentials callback returned no usable credentials for store "`: your query returned something other than `S3Credentials`, or an empty key id or secret. The code is `CREDENTIALS`.

**Behaviour:**

- It is called each time the component signs a link or calls the provider, from the component's queries, mutations and actions alike. It must be a **query**, because links are signed in queries and mutations, which can't call actions; so it reads keys that are already there (environment variables, your own tables) and never fetches. For keys from a service (STS, a KMS), cache them in your own table from a scheduled action and read the cache here.
- The answer is used in memory for that one call and never stored: no key, secret or session token is written to a table, a job row, a log line or an error. Provider error text is scrubbed of every credential string.
- `purpose` is `"upload"` for upload links, `"download"` for download links, `"read"` for [`read`](server-side.md#read) and [`head`](server-side.md#head), `"write"` for [`put`](server-side.md#put) and the writes of URL transfers, `"list"` for listings, `"delete"` for provider deletes, `"copy"` for server-side copies and `"check"` for the [bucket check](check.md#check), so the query can return a narrower key per purpose where the provider supports it.
- A store on Convex storage needs no credentials: the query is not called for it.
- The component passes the tenant as given and uses what you return. Choose the credentials for each tenant in your own query, and throw for a tenant you don't know.

**Example:**

```ts
export const credentials = internalQuery({
  args: credentialsArgs,
  handler: async (ctx, args): Promise<S3Credentials | null> => {
    if (args.store === "team") return tenantCredentials(args);
    if (args.store === "records") return await cachedCredentials(ctx.db);
    return await fromEnv(ctx, args);
  },
});
```

**See also:** [`envCredentials`](#envcredentials), [Credentials and the security model](../security.md), [The credentials query](../what-your-app-writes.md#the-credentials-query).

The fourth function set, [`appStorageFunctions`](#appstoragefunctions), is for stores on your app's own file storage: it builds five functions at once, passed as one option.

## `onUploaded`

```ts
onUploaded?: FunctionReference<"mutation", "internal", UploadedEvent, null>;
```

The internal mutation that runs once an object's bytes are verified. The option is optional; without it nothing runs.

**Parameters:** the mutation receives one argument object, an [`UploadedEvent`](types.md#uploadedevent):

- `id` ([`ObjectId`](types.md#objectid)). The object's id.
- `store` (`string`). Its store.
- `key` (`string`). Its key: on Convex storage, the storage id.
- `owner` (`string`). Its owner.
- `tenant` (`string`), optional. Its tenant, absent when it has none.
- `size` (`number`). Its real size in bytes, as the provider reported it.
- `contentType` (`string`). Its content type: the declared one, or for a `plainPut` upload that declared none, the one the provider stored. `""` only when the object has no type.
- `replaced` (`boolean`). `true` for a new version of an existing object, from `replace` or a `put` to a registered key.
- `completedBy` (`"app" | "sweep"`). `"app"` when your app reported the upload (or the component wrote it), `"sweep"` when the sweep found valid bytes after `pendingTtl` ran out.

**Returns:** `null`.

**Behaviour:**

- It runs for an object verified from [`createUpload`](uploads.md#createupload), [`uploadLinks`](uploads.md#uploadlinks) or [`replace`](uploads.md#replace), written by [`put`](server-side.md#put), copied by [`copy`](jobs.md#copy) or created by [`createFromUrl`](jobs.md#createfromurl). It does not run for [`adopt`](jobs.md#adopt), a [`move`](jobs.md#move) or a [`restoreFromUrl`](jobs.md#restorefromurl): the object is the same, or was already there.
- It is queued on the component's `callbacks` Workpool (at most five at a time) in the transaction that made the object `ready`, and runs later in a transaction of its own. A hook that throws doesn't undo the upload; the component sets no retry for it.
- It gets the event and nothing else: never a credential, never a link.

**Example:**

```ts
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
```

**See also:** [`onDeleted`](#ondeleted), [Hooks](../what-your-app-writes.md#hooks).

## `onDeleted`

```ts
onDeleted?: FunctionReference<"mutation", "internal", DeletedEvent, null>;
```

The internal mutation that runs once an object's bytes are gone from the provider. The option is optional; without it nothing runs.

**Parameters:** the mutation receives one argument object, a [`DeletedEvent`](types.md#deletedevent):

- `id` ([`ObjectId`](types.md#objectid)). The object's id.
- `store` (`string`). Its store.
- `key` (`string`). Its key.
- `owner` (`string`). Its owner.
- `tenant` (`string`), optional. Its tenant, absent when it has none.

**Returns:** `null`.

**Behaviour:**

- It runs when an object that was once `ready` becomes a tombstone: after [`delete`](register.md#delete), [`deleteMany`](register.md#deletemany), [`deletePrefix`](server-side.md#deleteprefix) or its expiry, once the provider delete has succeeded. It does not run for an upload deleted before it was ever verified, for a failed upload, or for the row a [`move`](jobs.md#move) leaves behind.
- It is queued on the `callbacks` Workpool in the transaction that made the tombstone, and runs later in a transaction of its own, as `onUploaded` does.

**Example:**

```ts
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

**See also:** [`onUploaded`](#onuploaded), [Deletes and tombstones](../housekeeping.md#deletes-and-tombstones).

## `envCredentials`

```ts
export function envCredentials(map: EnvCredentialsMap) {
```

Build a `credentials` query handler that reads each store's credentials from environment variables, by the variables' names. It needs no Convex `ctx` itself; the handler it returns runs in your query.

**Parameters:**

- `map` ([`EnvCredentialsMap`](types.md#envcredentialsmap)), required. For each store name, the names of the variables holding its credentials:
  - `accessKeyId` (`string`), required. The variable holding the access key id.
  - `secretAccessKey` (`string`), required. The variable holding the secret.
  - `endpoint` (`string`), optional. The variable holding an endpoint that overrides the store's.
  - `bucket` (`string`), optional. The variable holding a bucket that overrides the store's.
  - `region` (`string`), optional. The variable holding a region that overrides the store's.

**Returns:** a handler, `(ctx, args: CredentialsArgs) => Promise<S3Credentials | null>`, to pass as `handler` of an `internalQuery` with `args: credentialsArgs`, or to call from your own handler.

**Errors:**

- `environment variable`: a variable the map names is unset or empty. The message reads `environment variable <name> is not set`. It is thrown inside your query, so the method that needed the key throws `credentials callback failed` (`CREDENTIALS`), and the name shows only in your deployment's logs.

**Behaviour:**

- A store not in the map gets `null`. So does every call for it: the handler ignores `tenant` and `purpose`.
- The variables are read on every call; nothing is cached.

**Example:**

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
```

**See also:** [`credentials`](#credentials), [`credentialsArgs`](#credentialsargs).

## `credentialsArgs`

```ts
export const credentialsArgs = {
  store: v.string(),
  tenant: v.union(v.string(), v.null()),
  purpose: vCredentialPurpose,
};
```

The Convex validators of your `credentials` query's arguments: pass it as `args` to `internalQuery`, and the query's reference fits the [`credentials`](#credentials) option with no cast. It validates a [`CredentialsArgs`](types.md#credentialsargs). The example under [`credentials`](#credentials) uses it.

**See also:** [`credentials`](#credentials), [`vCredentialPurpose`](types.md#vcredentialpurpose).

## `appStorageFunctions`

```ts
export function appStorageFunctions() {
```

Build the five internal functions the `app` provider calls to reach your app's own Convex file storage. Export them from one module of your `convex/` folder and pass `internal.<module>` as the [`appStorage`](objects-client.md#appstorage) option. It needs no Convex `ctx` itself, and makes a new set of functions on every call.

**Parameters:** none.

**Returns:** an object of five internal functions, built with `internalMutationGeneric` and `internalQueryGeneric`:

| Function      | Kind     | Arguments                                                 | Returns                                                                                                                      |
| ------------- | -------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `uploadUrl`   | mutation | none                                                      | `string`: a fresh upload URL (`ctx.storage.generateUploadUrl()`)                                                             |
| `fileUrls`    | query    | `{ ids: string[] }`, at most 500                          | `(string \| null)[]`: the serving URL of each file, `null` for an id that names no file of this app                          |
| `fileMeta`    | query    | `{ ids: string[] }`, at most 500                          | `(FileMeta \| null)[]`: each file's details, `null` for an id that names no file                                             |
| `filePage`    | query    | `{ cursor: string \| null, numItems: number }`, 1 to 1000 | `{ files, cursor }`: a page of files in creation order, each a `FileMeta` with its `id`; `cursor` is `null` on the last page |
| `deleteFiles` | mutation | `{ ids: string[] }`, at most 100                          | `null`: each id that names a file is deleted; the others are skipped                                                         |

**Errors:**

- `too many ids:`: `fileUrls`, `fileMeta` or `deleteFiles` got more ids than its limit. A plain `Error`. The message reads `too many ids: <function> takes at most <limit>, got <count>`.
- `filePage takes numItems from 1 to`: `numItems` is not a whole number from 1 to 1000. A plain `Error`.

**Behaviour:**

- These are not public names: they have no entries of their own, as they are called by the component and not by your code. Their [`FileMeta`](types.md#filemeta) results are validated with [`vFileMeta`](types.md#vfilemeta).
- `filePage` pages the `_storage` system table, which Convex allows once per query, so the component calls it from actions only.
- Export them from one module, for example `export const { uploadUrl, fileUrls, fileMeta, filePage, deleteFiles } = appStorageFunctions();` in `convex/appStorage.ts`, and pass `internal.appStorage`.
- Keep the module's path: the component records the functions' handles with each object's configuration, and background work calls them later, as it calls [`credentials`](#credentials).
- Declare `app` stores in one mount of the component only: a mount's `app` stores share one key space, but two mounts keep separate registers, and each could register, and delete, the same file.

**See also:** [`appStorage`](objects-client.md#appstorage), [`AppStorageApi`](types.md#appstorageapi), [`register`](register.md#register).
