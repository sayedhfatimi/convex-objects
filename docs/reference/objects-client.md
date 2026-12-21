# Objects client

The `Objects` class and the options you construct it with. Import it with `import { Objects } from "@sayedhfatimi/convex-objects"`. Its methods are on the other reference pages, grouped by what they do; the [overview](README.md#which-context-each-method-takes) lists which `ctx` each takes.

## `Objects`

```ts
new (component: ComponentApi, options: ObjectsOptions): Objects;
```

Construct one `Objects` per mount of the component, at module level in a file of your Convex functions, and import it everywhere. The constructor does not call Convex and needs no `ctx`: it parses and checks every store declaration and keeps both arguments as the public properties `component` and `options`.

**Parameters:**

- `component` ([`ComponentApi`](mounting.md#componentapi)), required. The mounted component, `components.<name>` from your generated `api` file, where `<name>` is the name you mounted it under (`objects` by default). See [`convex.config`](mounting.md#convexconfig).
- `options` ([`ObjectsOptions`](types.md#objectsoptions)), required. See [Constructor options](#constructor-options).

**Returns:** an `Objects`.

**Errors:** the constructor throws an `Error` for a store declaration the component can't serve. Every message starts `store <name>: `, naming the store.

- `invalid size:`: a size field (`maxSize`, a quota's `bytes`, `multipartThreshold`, `partSize`, `streamCopyMax`) is not a size. The message reads `store <name>: invalid size: "<value>"`.
- `invalid duration: "`: a duration field (`linkTtl`, `uploadTtl`, `pendingTtl`, `expireAfter`, `tombstoneRetention`) is not a duration, or is zero or less.
- `capabilities override is only allowed for provider custom, not`: `capabilities` is set on a store whose `provider` is not `custom`.
- `keyPrefix must be empty for provider convex (Convex chooses its own keys)`: a Convex store has a `keyPrefix`.
- `keyPrefix must be empty for provider app (Convex chooses its own keys)`: an `app` store has a `keyPrefix`.
- `provider app needs the appStorage option (the functions appStorageFunctions() mounts)`: a store has `provider: "app"` and the `appStorage` option is not given. The message reads `store <name>: provider app needs the appStorage option (the functions appStorageFunctions() mounts)`.
- `keyPrefix must be empty or end with "/", got "`: a `keyPrefix` that is not empty and does not end with `/`.
- `" is not a safe key prefix (`: the `keyPrefix` breaks a key rule (an empty segment, a `.` or `..` segment, a backslash or a control character). The message reads `store <name>: keyPrefix "<prefix>" is not a safe key prefix (<reason>)`.
- `'s maxLinkTtl of`: `uploadTtl` is longer than the provider's longest link (7 days on SigV4 providers). The message reads `store <name>: uploadTtl of <seconds> s is over <provider>'s maxLinkTtl of <seconds> s`.
- `cacheControl needs a provider that keeps stored headers (storedHeaders);`: `cacheControl` is set on a provider without `storedHeaders` (MaxIO, Convex storage, app storage).
- `is required for provider`: the declaration lacks what its provider needs to build its endpoint: `region`, `endpoint` or `accountId`. The message reads `store <name>: <field> is required for provider <provider>`. A missing `bucket` is checked at each call instead, because the credentials may name it.

**Behaviour:**

- Every store is checked here, so a bad declaration fails when your functions load, not at the first upload.
- Each method call sends the component the parsed stores and function handles for `credentials`, `onUploaded` and `onDeleted`, never a credential. The component records this configuration under its hash, and each object keeps the hash it was created under, so background work on an object uses the settings it was created with.
- Two instances with different options on one mount don't corrupt objects, but each call makes its instance's configuration the newest again, so they churn the component's configuration table, and background work not tied to one object reads whichever was written last. Mount the component twice for two sets of stores, with `app` stores in one mount only ([`stores.provider`](stores.md#storesprovider)).
- The component can't authorise callers. Take `owner` and `tenant` from `ctx.auth` or your own tables in the calling function, never from its arguments.

**See also:** [What your app writes](../what-your-app-writes.md#the-client), [Get started](../get-started/README.md).

## `component`

```ts
public component: ComponentApi,
```

The first constructor argument, kept as a public property. The methods of `Objects` call the component's functions through it.

## `options`

```ts
public options: ObjectsOptions,
```

The second constructor argument, kept as a public property, as given: sizes and durations unparsed.

## Constructor options

`ObjectsOptions` has five keys. `credentials` and `stores` are required; `onUploaded`, `onDeleted` and `appStorage` are optional (`appStorage` is required once a store has `provider: "app"`).

Three options take a Convex function of your own and have their entries in [Hooks and callbacks](hooks.md):

- [`credentials`](hooks.md#credentials): the internal query that returns a store's credentials for one call.
- [`onUploaded`](hooks.md#onuploaded): the internal mutation that runs once an upload is verified.
- [`onDeleted`](hooks.md#ondeleted): the internal mutation that runs once an object's bytes are gone.

### `stores`

```ts
stores: Record<string, StoreInput>;
```

Every store this deployment uses, by name. The name is what calls pass as `store`, and what each object records; renaming a store leaves its existing objects under the old name.

- Required, no default.
- Each value is a [`StoreInput`](types.md#storeinput): a provider preset and its settings. Every field has an entry on [Stores](stores.md).
- A store is a bucket on an S3-compatible provider (optionally under a `keyPrefix`), the component's own Convex file storage (`provider: "convex"`), or your app's own Convex file storage (`provider: "app"`, which needs the [`appStorage`](#appstorage) option).

**Example:**

```ts
export const uploads: StoreInput = {
  provider: "r2",
  accountId: "your-cloudflare-account-id",
  bucket: "my-app-uploads",
  maxSize: "2 GB",
};
```

**See also:** [Stores](stores.md), [What your app writes](../what-your-app-writes.md#stores), [Capabilities](../providers/README.md).

### `appStorage`

```ts
appStorage?: AppStorageApi;
```

The functions that reach your app's own Convex file storage, for stores with `provider: "app"`. Build them with [`appStorageFunctions`](hooks.md#appstoragefunctions) in one module of your `convex/` folder and pass `internal.<module>`.

- Optional. It is required, and `Objects` throws at construction without it, once any store declares `provider: "app"`.
- Its five functions are `uploadUrl`, `fileUrls`, `fileMeta`, `filePage` and `deleteFiles` ([`AppStorageApi`](types.md#appstorageapi)). `Objects` turns them into function handles on every call, and only for `app` stores, so an app with no `app` store keeps its configuration unchanged. The handles are on the store's config as [`AppStorageHandles`](types.md#appstoragehandles); a store declaration can't carry them.
- Keep the module's path while objects created under the handles exist: background work calls the functions by handle, as it calls [`credentials`](hooks.md#credentials).

**See also:** [`appStorageFunctions`](hooks.md#appstoragefunctions), [`stores.provider`](stores.md#storesprovider).
