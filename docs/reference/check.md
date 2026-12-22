# Bucket check

The read-only check of a store's set-up, which says for each problem it finds what to change in the provider's dashboard. The method is on `Objects`; construct it as described in [Objects client](objects-client.md#objects). Types are in [Types](types.md).

## `check`

```ts
check(ctx: ActionCtx, input: CheckInput): Promise<CheckReport>;
```

Check one store: its credentials, its bucket, a probe object written, read and deleted, the provider's clock, and the CORS rule browser uploads need. It needs an action.

**Parameters:**

- `ctx` (`ActionCtx`), required.
- `input` ([`CheckInput`](types.md#checkinput)), required. Its fields:
  - `store` (`string`), required. A store name from the `stores` option.
  - `origins` (`string[]`), required. The origins your app's pages are served from, such as `https://app.example.com` (a trailing `/` is ignored). Each one's CORS is checked where the provider lets the API read it. With none, the `cors` step is skipped and passes.
  - `tenant` (`string`), optional. The tenant your `credentials` query is asked for, for a store whose credentials differ per tenant.

**Returns:** `Promise<CheckReport>`: the store's name, `ok` when every step passed, and one [`CheckResult`](types.md#checkresult) per step, in this order: `credentials`, `bucket`, `write`, `read`, `delete`, `clock`, `cors`. Each has a `detail` and, when it failed, a `fix` that says what to change. A step that could not run fails with a `detail` that starts `not run: `.

**Errors:**

- `unknown store "`: `store` is not declared. The code is `NOT_FOUND`.

Every other problem, a refused key or an unreachable bucket included, is a failed step in the report, not an error.

**Behaviour:**

- It never changes the bucket: no CORS rule, no setting. Its only write is its own probe object, under `<keyPrefix>.convex-objects-check/`, which is never registered and is deleted even when a later step fails.
- `clock` passes when the provider's clock is within five minutes of your deployment's: signed requests fail past fifteen.
- `cors` requires, for each origin, `PUT` and `GET` with the headers browser uploads to the store send: `content-type`; `if-none-match` where the provider has `conditionalPut`; `cache-control` where the store sets [`cacheControl`](stores.md#storescachecontrol). It also requires `ExposeHeaders: ETag`, which multipart uploads read from each part's reply.
- Where the provider's API can't read CORS (`corsReadable`: B2, Spaces, Wasabi, Railway and `custom`), the `cors` step passes with a note to check the rule in the dashboard, and its `fix` says what the rule must allow.
- On Convex storage, the component's or your app's, there is no key, clock or CORS to check: `credentials`, `clock` and `cors` pass as not needed or not applicable, and the `bucket` step still runs. The check still writes, reads and deletes its probe file there, a file named by the storage id its write returns, and a `delete` that fails names that id. On an `app` store the `bucket` step lists your app's storage through the [`appStorage`](objects-client.md#appstorage) functions, and when they can't be reached its `fix` says to check that option and the module that mounts them.
- Its credentials are asked for with the purpose `"check"`.

**Example:**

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

**See also:** [`CheckReport`](types.md#checkreport), [Bucket check](../bucket-check.md), [Buckets](../get-started/buckets.md).
