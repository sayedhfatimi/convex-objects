# Adoption

This page covers bringing objects that are already in a bucket into the register with [`adopt`](reference/jobs.md#adopt), and finding where the bucket and the register disagree with [`reconcile`](reference/jobs.md#reconcile).

## Adopt what is already there

An app moving onto the component usually has objects in its bucket already. `adopt` lists the provider under a prefix (under the store's [`keyPrefix`](reference/stores.md#storeskeyprefix)), a page of 1000 keys at a time, as a job, and registers each key not yet registered as a `ready` object with `origin: "adopted"`: its key exactly as listed, the listing's size and ETag, `readyAt` its last-modified time, counted in the store's quota. Nothing is copied or renamed.

Each object needs an owner. Pass a fixed string, or an internal query of yours that maps a batch of keys (at most 250) to owners, `null` to skip a key. The owner is decided by your rules, never by a caller:

```ts
/** Registers what is already under `legacy/` in the uploads bucket. */
export const adoptLegacy = internalMutation({
  args: {},
  handler: async (ctx): Promise<string> =>
    await objects.adopt(ctx, {
      store: "uploads",
      prefix: "legacy/",
      owner: internal.readmeExamples.legacyOwners,
    }),
});

/** Each legacy key names its owner: `legacy/<userId>/<file>`. `null` skips a key. */
export const legacyOwners = internalQuery({
  args: { store: v.string(), keys: v.array(v.string()) },
  handler: async (_ctx, { keys }): Promise<(string | null)[]> =>
    keys.map((key) => {
      const [, userId, ...file] = key.split("/");
      return userId && file.length > 0 ? userId : null;
    }),
});
```

Run it from the dashboard or a one-off internal function, and watch it with [`job`](reference/jobs.md#job). A second run registers nothing new, so it is safe to repeat after more files arrive.

Some keys are skipped, and counted in the job's `progress.skipped`:

- folder placeholders (keys ending in `/`, such as `photos/`), and other keys the register can't take, such as one with an empty segment;
- keys your owner query maps to `null`;
- keys a delete still holds (a key the component is cleaning up);
- on an [`immutable`](reference/stores.md#storesimmutable) store, keys anything was ever registered at.

An adopted object has **no `contentType`**: a listing doesn't return one. Your app can set it with [`updateMetadata`](reference/register.md#updatemetadata) (a server-side copy onto itself, where the provider can copy), or read it per object with [`head`](reference/server-side.md#head).

Adoption needs a provider that can list; Convex storage can't. It registers objects for one `tenant` (none: tenantless objects); run it once per tenant whose files live under their own prefix.

### Tenants per key

Where the tenants' files share one bucket under one prefix, the owner query can give each key its own tenant: answer an [`AdoptOwner`](reference/types.md#adoptowner), `{ owner, tenant }`, instead of a plain owner. The key's object, and the quota it is counted in, take that tenant; `tenant: null` makes it tenantless, and left out, the key takes the job's `tenant`:

```ts
/** Registers `shared/`, where every tenant's files sit in one bucket: each key names its tenant. */
export const adoptShared = internalMutation({
  args: {},
  handler: async (ctx): Promise<string> =>
    await objects.adopt(ctx, {
      store: "uploads",
      prefix: "shared/",
      owner: internal.readmeExamples.sharedOwners,
    }),
});

/** `shared/<tenant>/<userId>/<file>`: the owner and the key's own tenant. `null` skips a key. */
export const sharedOwners = internalQuery({
  args: { store: v.string(), keys: v.array(v.string()) },
  handler: async (_ctx, { keys }): Promise<(AdoptOwner | null)[]> =>
    keys.map((key) => {
      const [, tenant, userId, ...file] = key.split("/");
      return tenant && userId && file.length > 0
        ? { owner: userId, tenant }
        : null;
    }),
});
```

The job lists the bucket with the credentials of the job's `tenant`, whatever tenant each key gets, so per-key tenants assume one bucket the tenants share. The `missing` report still covers only the job's `tenant`.

## Find drift

`reconcile` runs the same listing without writing a row, and reports the drift both ways: keys adoption would register (counted in `progress.objects`) and skip (`progress.skipped`), and registered objects whose bytes the provider no longer has, as `missing` items in [`jobItems`](reference/jobs.md#jobitems):

```ts
/** Reports a tenant's drift: objects registered under its prefix that the bucket no longer has. */
export const reconcileTenant = internalMutation({
  args: { tenant: v.string() },
  handler: async (ctx, { tenant }): Promise<string> =>
    await objects.reconcile(ctx, {
      store: "team",
      prefix: `${tenant}/`,
      tenant,
    }),
});

/** The objects a reconcile job found missing, a page at a time. */
export const missingObjects = internalQuery({
  args: { jobId: v.string(), paginationOpts: paginationOptsValidator },
  handler: async (
    ctx,
    { jobId, paginationOpts },
  ): Promise<PaginationResult<JobItem>> =>
    await objects.jobItems(ctx, jobId, { status: "missing", paginationOpts }),
});
```

`missing` items are reported **per tenant**: only registered objects of the `tenant` passed (none: only tenantless objects). Run it once per tenant to cover them all. What to do about a missing object (delete it, restore it from a backup with [`restoreFromUrl`](reference/jobs.md#restorefromurl)) is your app's call.
