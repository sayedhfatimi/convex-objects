# Tenants and quotas

This page covers serving several customers from one deployment with `tenant`, how keys and lookups behave across tenants, and limiting what an owner or a tenant may store.

## Tenants

`tenant` is optional on every call and every object. A single-tenant app never passes it. A multi-tenant app passes it on each call, from its own record of who belongs where, never from a caller's arguments:

```ts
/** Your table: who belongs to which tenant. */
export const members = defineTable({
  tokenIdentifier: v.string(), // from `ctx.auth.getUserIdentity()`
  tenant: v.string(),
}).index("by_token", ["tokenIdentifier"]);

/** The caller and their tenant, from your `members` row: never from an argument. */
async function memberOf(ctx: {
  auth: Auth;
  db: DatabaseReader;
}): Promise<{ owner: string; tenant: string }> {
  const identity = await ctx.auth.getUserIdentity();
  if (identity === null) throw new Error("not signed in");
  const member = await ctx.db
    .query("members")
    .withIndex("by_token", (q) =>
      q.eq("tokenIdentifier", identity.tokenIdentifier),
    )
    .unique();
  if (member === null) throw new Error("not a member of any tenant");
  return { owner: identity.subject, tenant: member.tenant };
}
```

The tenant reaches your [`credentials`](reference/hooks.md#credentials) query too, so one store declaration can serve a bucket per tenant: the store names no bucket, and each tenant's credentials name theirs ([Credentials and the security model](security.md#a-bucket-per-tenant)):

```ts
/**
 * One store for every tenant on Amazon S3: no `bucket` here, because each
 * tenant's credentials name its own. Quotas per member and per tenant.
 */
export const team: StoreInput = {
  provider: "s3",
  region: "eu-west-2",
  quota: {
    perOwner: { bytes: "10 GB" },
    perTenant: { bytes: "1 TB", count: 1_000_000 },
  },
};
```

## Keys across tenants

Lookups by key are **scoped to the tenant**: [`getByKey`](reference/register.md#getbykey) and every `{ store, key, tenant }` ref see only objects of that tenant, and a ref without a tenant sees only objects without one. One tenant can't read another's object by guessing its key.

Key **uniqueness** is not scoped: a key can be registered once per store, whatever the tenant, and a second upload to it throws `KEY_TAKEN`. In a shared bucket two tenants holding one key would be writing one physical object, so the component refuses the second. Start every app-chosen key with the tenant:

```ts
/** An upload for the caller's tenant. The key starts with the tenant, so tenants never collide. */
export const startTeamUpload = mutation({
  args: { name: v.string(), contentType: v.string(), size: v.number() },
  handler: async (
    ctx,
    { name, contentType, size },
  ): Promise<{ id: ObjectId; target: UploadTarget }> => {
    const { owner, tenant } = await memberOf(ctx);
    return await objects.createUpload(ctx, {
      store: "team",
      owner,
      tenant,
      key: `${tenant}/${name}`,
      contentType,
      size,
    });
  },
});
```

Then reads by key stay inside the tenant:

```ts
/** Links to the tenant's daily files, for any member, in order; `null` for a day not there. */
export const dayLinks = query({
  args: { days: v.array(v.string()), at: v.number() },
  handler: async (ctx, { days, at }): Promise<(string | null)[]> => {
    const { tenant } = await memberOf(ctx);
    const refs = days.map((day) => ({
      store: "team",
      key: `${tenant}/days/${day}.parquet`,
      tenant,
    }));
    return await objects.downloadUrls(ctx, refs, { at });
  },
});
```

**A known limit in 0.1.0:** a store whose credentials pick a bucket per tenant still has one key space, so `KEY_TAKEN` applies across tenants even though their bytes live in different buckets. Prefixing keys with the tenant avoids it. A store option declaring per-tenant buckets, which would scope `KEY_TAKEN` to the tenant, is planned for a 0.1.x release; until then the rule above holds for every store.

## Quotas

A store may limit what each owner, and each tenant, holds: bytes, a count of objects, or both, in its [`quota`](reference/stores.md#storesquota). The `team` store in the Tenants section limits each member to 10 GB, and each tenant to 1 TB and a million objects.

- `perOwner` counts each owner's objects within a tenant; `perTenant` counts the whole tenant's (objects without a tenant count together).
- A quota is checked when an upload is registered, against everything counted so far **including pending uploads**, and checked again with the real size once the bytes are verified; an upload over it throws `QUOTA`, or fails verification.
- Pending uploads hold their declared size until they are verified, fail, or run out their [`pendingTtl`](reference/stores.md#storespendingttl). [`uploadLinks`](reference/uploads.md#uploadlinks) without a `size` is allowed only on a store without a quota.
- A [`replace`](reference/uploads.md#replace) holds the larger of the old and new sizes until it is verified ([Uploads](uploads.md#replacing-an-object)); a move within one store counts the object twice until it finishes ([Copy and move](copy-and-move.md#move)).
- Deleting releases the object's share once its bytes are gone. Adopted objects count from the moment they are registered.

Totals are counters the component keeps as objects change, never summed on read, so a quota check costs the same at ten objects or ten million.

### Reading usage

[`usage`](reference/register.md#usage) reads those counters: for one owner in a store, their own total where the store has `perOwner` and their tenant's where it has `perTenant`, each with its bytes, its count and the store's limits for it. It returns `null` for a store without a quota. It works from a query, so a usage bar in your app stays live as uploads come and go:

```ts
/** The caller's own usage and their tenant's, against the `team` store's quota. */
export const teamUsage = query({
  args: {},
  handler: async (ctx): Promise<QuotaUsage | null> => {
    const { owner, tenant } = await memberOf(ctx);
    return await objects.usage(ctx, { store: "team", owner, tenant });
  },
});
```

- Pending uploads are in the totals at their declared size, as they are when the quota is checked, so the bar moves as soon as an upload is registered.
- Without a `tenant`, the tenant total is the one all objects without a tenant share.
- An object counts against the quota of the store declaration it was registered under. Objects registered before you added a quota (or a scope) to a store are not in its totals, while the limits reported are always the current ones: a known limit, with no recount.
- `usage` reads whichever owner and tenant you pass, so take them from the caller's identity, as `memberOf` does here, never from an argument.
