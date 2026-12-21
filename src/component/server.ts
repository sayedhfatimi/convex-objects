import { v } from "convex/values";
import { adapterFor } from "../providers/registry.js";
import type {
  AdapterContext,
  ObjectAdapter,
  ObjectMeta,
} from "../providers/types.js";
import { type ObjectId, ObjectsError } from "../shared/types.js";
import {
  vObjectRef,
  vRuntimeConfig,
  vStoreConfig,
} from "../shared/validators.js";
import { internal } from "./_generated/api.js";
import {
  action,
  internalMutation,
  internalQuery,
} from "./_generated/server.js";
import { assertListPrefix, recordConfig, storeOf } from "./config.js";
import { scrubError, secretsOf } from "./credentials.js";
import { SERVED } from "./downloads.js";
import { assertWrittenKeyFree, LIVE, resolveRef } from "./queries.js";
import { openReplacement } from "./replace.js";
import { insertPending } from "./uploads.js";
import { reserve } from "./usage.js";
import {
  acceptUpload,
  adapterContext,
  isUnmeasured,
  refusal,
  rejectUpload,
  stillHolds,
} from "./verify.js";

/**
 * Server-side operations, from actions, for app code and workers' requests
 * the app has authorised (spec "Server-side operations"): `put` small
 * bodies (registering and writing in one step), `read` (a fresh signed
 * GET: an action can't hand the app a stream), `head` a registered object
 * on the provider, and `list` the provider under a prefix.
 */

const MiB = 1024 * 1024;

/** The largest body `put` takes as an argument: control objects, not media. */
export const MAX_PUT = 5 * MiB;

/** How long a `read` link lives: a fresh link per call, fetched at once. */
export const READ_TTL = 300;

/** The most keys one `list` call returns. */
export const MAX_LIST = 1000;

const vMeta = v.object({
  size: v.number(),
  etag: v.string(),
  contentType: v.optional(v.string()),
  lastModified: v.number(),
});

const vWriteTarget = v.object({
  id: v.id("objects"),
  key: v.optional(v.string()),
  /** The replacement attempt, when the put overwrites a registered key. */
  attempt: v.optional(v.string()),
  /**
   * The etag of the version an in-place replacement overwrites: a failed
   * put whose HEAD still finds it wrote nothing (S3 writes are atomic).
   */
  previousEtag: v.optional(v.string()),
  store: v.string(),
  tenant: v.optional(v.string()),
  storeConfig: vStoreConfig,
  credentialsHandle: v.string(),
  contentType: v.string(),
  cacheControl: v.optional(v.string()),
  contentDisposition: v.optional(v.string()),
});

/**
 * `put`'s transaction: registers the write. A key with a live object of the
 * caller's tenant is replaced, as `replace` does but with no link (refused
 * on an `immutable` store, `IMMUTABLE`, and for a key the component chose,
 * `KEY_TAKEN`); otherwise a `pending` row is
 * inserted (`origin: "put"`) as an upload's would be, its quota reserved.
 * Either way a write that never lands is settled by the sweep.
 */
export const openPut = internalMutation({
  args: {
    config: vRuntimeConfig,
    store: v.string(),
    owner: v.string(),
    tenant: v.optional(v.string()),
    key: v.optional(v.string()),
    contentType: v.string(),
    size: v.number(),
    metadata: v.optional(v.record(v.string(), v.any())),
  },
  returns: vWriteTarget,
  handler: async (ctx, args): Promise<typeof vWriteTarget.type> => {
    const { config, store: name, key, tenant, contentType, size } = args;
    await recordConfig(ctx, config);
    const existing =
      key === undefined
        ? null
        : await resolveRef(ctx, {
            store: name,
            key,
            ...(tenant === undefined ? {} : { tenant }),
          });
    if (existing !== null && LIVE.has(existing.status)) {
      // A key the component chose belongs to its object: a put naming it
      // would move that object off it (a fresh key per replacement).
      if (existing.componentKey === true) {
        throw new ObjectsError(
          "KEY_TAKEN",
          `key "${key}" is already registered in store "${name}" to an object whose key the component chose`,
        );
      }
      const opened = await openReplacement(
        ctx,
        { config, ref: existing._id, contentType, size },
        "server",
      );
      const { store } = opened.found;
      return {
        id: existing._id,
        attempt: opened.attempt,
        store: store.name,
        storeConfig: store.config,
        credentialsHandle: opened.found.config.credentialsHandle,
        ...(opened.key === undefined ? {} : { key: opened.key }),
        ...(opened.fresh || existing.etag === undefined
          ? {}
          : { previousEtag: existing.etag }),
        ...(existing.tenant === undefined ? {} : { tenant: existing.tenant }),
        ...opened.headers,
        ...(store.config.cacheControl === undefined
          ? {}
          : { cacheControl: store.config.cacheControl }),
      };
    }
    const store = storeOf(config, name);
    const { id, key: written } = await insertPending(ctx, config.hash, store, {
      owner: args.owner,
      contentType,
      size,
      ...(tenant === undefined ? {} : { tenant }),
      ...(key === undefined ? {} : { key }),
      ...(args.metadata === undefined ? {} : { metadata: args.metadata }),
    });
    await reserve(ctx, store, tenant, args.owner, size);
    await ctx.db.patch(id, { origin: "put" });
    return {
      id,
      store: name,
      storeConfig: store.config,
      credentialsHandle: config.credentialsHandle,
      contentType,
      ...(written === undefined ? {} : { key: written }),
      ...(tenant === undefined ? {} : { tenant }),
      ...(store.config.cacheControl === undefined
        ? {}
        : { cacheControl: store.config.cacheControl }),
    };
  },
});

/**
 * A Convex store chose the storage id a put wrote: it becomes the pending
 * row's key, or the open replacement's (`attempt`). `false` if the row no
 * longer awaits that write, for the caller to delete the file. One another
 * row holds is refused (`assertWrittenKeyFree`), failing the put and
 * leaving the file to that row.
 */
export const putKey = internalMutation({
  args: {
    id: v.id("objects"),
    key: v.string(),
    attempt: v.optional(v.string()),
  },
  returns: v.boolean(),
  handler: async (ctx, { id, key, attempt }) => {
    const row = await ctx.db.get(id);
    if (row === null) return false;
    if (attempt === undefined) {
      if (row.status !== "pending" || row.key !== undefined) return false;
      await assertWrittenKeyFree(ctx, row, key);
      await ctx.db.patch(id, { key });
      return true;
    }
    const r = row.replacing;
    if (r?.attempt !== attempt || r.key !== undefined) return false;
    await assertWrittenKeyFree(ctx, row, key);
    await ctx.db.patch(id, { replacing: { ...r, key } });
    return true;
  },
});

/**
 * The put landed and a HEAD found it: accepted as an upload is (`ready`,
 * expiry, `onUploaded`, with `replaced: true` for a replacement), the
 * metadata replaced if given. Returns why it can't be, after failing it
 * (its bytes cleaned up); `null` once accepted.
 */
export const settlePut = internalMutation({
  args: {
    id: v.id("objects"),
    key: v.string(),
    size: v.number(),
    etag: v.string(),
    metadata: v.optional(v.record(v.string(), v.any())),
    refused: v.optional(v.string()),
    attempt: v.optional(v.string()),
  },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, { id, key, size, etag, metadata, refused, attempt }) => {
    const reason =
      refused ?? (await acceptUpload(ctx, { id, key, size, etag }));
    if (reason !== null) {
      await rejectUpload(ctx, {
        id,
        reason,
        key,
        uploadOpen: true,
        ...(attempt === undefined ? {} : { attempt }),
      });
      return reason;
    }
    if (metadata !== undefined) await ctx.db.patch(id, { metadata });
    return null;
  },
});

/**
 * A put whose write failed: the row (or its replacement) fails, its bytes
 * cleaned up. `intact`: an in-place replacement's key still holds the
 * previous version (the write never started, or a HEAD still finds its
 * etag), so the row stays `ready` on it.
 */
export const failPut = internalMutation({
  args: {
    id: v.id("objects"),
    reason: v.string(),
    attempt: v.optional(v.string()),
    intact: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, { id, reason, attempt, intact }) => {
    await rejectUpload(ctx, {
      id,
      reason,
      uploadOpen: true,
      ...(attempt === undefined ? {} : { attempt }),
      ...(intact === undefined ? {} : { intact }),
    });
    return null;
  },
});

/**
 * What a `put` left at `key`, by a HEAD. A HEAD that answered but couldn't be
 * measured is asked once more. If it still can't be, the write's own answer
 * stands, provided its ETag is strong: a PutObject that succeeded stored
 * exactly the bytes sent, with the type given (S3 writes are atomic), which
 * is all the HEAD would have read; a write racing it at the key would beat
 * a HEAD just as well. A weak ETag vouches for nothing, so the put fails.
 */
async function measurePut(
  adapter: ObjectAdapter,
  actx: AdapterContext,
  key: string,
  written: { size: number; etag: string; contentType: string },
): Promise<ObjectMeta | null> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await adapter.head(actx, key);
    } catch (e) {
      if (!isUnmeasured(e)) throw e;
      if (attempt === 1) {
        if (written.etag.trim().startsWith("W/")) throw e;
        return { ...written, lastModified: Date.now() };
      }
    }
  }
}

/**
 * Writes a small body (at most 5 MiB, as an argument: Plutarc's control
 * objects) and registers it in one step, with the store's `cacheControl`;
 * returns the object's id once it is `ready` and `onUploaded` has been
 * queued. To a key already registered for the caller's tenant it replaces
 * the object, keeping its id (`onUploaded` with `replaced: true`; refused
 * on an `immutable` store, `IMMUTABLE`); otherwise the key is checked as an
 * upload's is (`KEY_TAKEN`). A server-side write never signs
 * `If-None-Match`.
 */
export const put = action({
  args: {
    config: vRuntimeConfig,
    store: v.string(),
    owner: v.string(),
    tenant: v.optional(v.string()),
    key: v.optional(v.string()),
    body: v.union(v.string(), v.bytes()),
    contentType: v.string(),
    metadata: v.optional(v.record(v.string(), v.any())),
  },
  returns: v.string(),
  handler: async (ctx, { body, ...args }): Promise<string> => {
    const bytes =
      typeof body === "string"
        ? new TextEncoder().encode(body)
        : new Uint8Array(body);
    if (bytes.length > MAX_PUT) {
      throw new ObjectsError(
        "TOO_LARGE",
        `put takes at most ${MAX_PUT} bytes, got ${bytes.length}: upload bigger bodies with createUpload`,
      );
    }
    const w = await ctx.runMutation(internal.server.openPut, {
      ...args,
      size: bytes.length,
    });
    const attempt = w.attempt === undefined ? {} : { attempt: w.attempt };
    const { storeConfig } = w;
    const adapter = adapterFor(storeConfig);
    let secrets: string[] = [];
    let key = w.key;
    let meta: ObjectMeta | null;
    // Set once the write may have reached the key: until then the previous
    // version (if any) is untouched.
    let sent: AdapterContext | undefined;
    // Set once the write returned, so its bytes are known to be at the key.
    // A write that threw may have stored them too (a 2xx with no ETag, a
    // reply lost after the store committed): false means "not known".
    let landed = false;
    try {
      const actx = await adapterContext(ctx, w, "write", (c) => {
        secrets = secretsOf(c);
      });
      sent = actx;
      const { etag } = await adapter.put(actx, key ?? "", bytes, {
        contentLength: bytes.length,
        contentType: w.contentType,
        ...(w.cacheControl === undefined
          ? {}
          : { cacheControl: w.cacheControl }),
        ...(w.contentDisposition === undefined
          ? {}
          : { contentDisposition: w.contentDisposition }),
      });
      landed = true;
      if (key === undefined) {
        // A Convex write allocates the key: its storage id is the etag.
        key = etag;
        const kept = await ctx.runMutation(internal.server.putKey, {
          id: w.id,
          key,
          ...attempt,
        });
        if (!kept) {
          await adapter.delete(actx, key);
          throw new ObjectsError(
            "NOT_FOUND",
            `object ${w.id} no longer awaits this put`,
          );
        }
      }
      meta = await measurePut(adapter, actx, key, {
        size: bytes.length,
        etag,
        contentType: w.contentType,
      });
    } catch (e) {
      const error = scrubError(e, secrets);
      let intact: boolean | undefined;
      if (w.attempt !== undefined) {
        intact =
          sent === undefined ||
          (key !== undefined &&
            (await stillHolds(adapter, sent, key, w.previousEtag, {
              landed,
            })));
      }
      await ctx.runMutation(internal.server.failPut, {
        id: w.id,
        reason: `the put failed: ${error.data.message}`,
        ...attempt,
        ...(intact === undefined ? {} : { intact }),
      });
      throw error;
    }
    let refused = refusal(storeConfig, w.store, meta, w.contentType);
    if (refused === null && meta !== null && meta.size !== bytes.length) {
      refused = `${meta.size} bytes stored, ${bytes.length} written`;
    }
    const reason = await ctx.runMutation(internal.server.settlePut, {
      id: w.id,
      key,
      size: meta?.size ?? 0,
      etag: meta?.etag ?? "",
      ...(args.metadata === undefined ? {} : { metadata: args.metadata }),
      ...(refused === null ? {} : { refused }),
      ...attempt,
    });
    if (reason !== null) {
      throw new ObjectsError("PROVIDER", `the put failed: ${reason}`);
    }
    return w.id as unknown as ObjectId;
  },
});

/**
 * Where a registered object's bytes are: a `ready` row with a key, in a
 * store the caller's config declares; `null` otherwise, including a
 * `replacing` row (its key may hold new, unverified bytes: no read until
 * they are verified, as `downloadUrl`). Reads by key resolve through the register first.
 */
export const located = internalQuery({
  args: { config: vRuntimeConfig, ref: vObjectRef },
  returns: v.union(
    v.null(),
    v.object({
      key: v.string(),
      store: v.string(),
      tenant: v.optional(v.string()),
      storeConfig: vStoreConfig,
      credentialsHandle: v.string(),
    }),
  ),
  handler: async (ctx, { config, ref }) => {
    const row = await resolveRef(ctx, ref);
    if (row === null || row.key === undefined) return null;
    if (!SERVED.has(row.status)) return null;
    const storeConfig = config.stores[row.store];
    if (storeConfig === undefined) return null;
    return {
      key: row.key,
      store: row.store,
      storeConfig,
      credentialsHandle: config.credentialsHandle,
      ...(row.tenant === undefined ? {} : { tenant: row.tenant }),
    };
  },
});

/**
 * A fresh signed GET for a registered object (an action can't return a
 * stream to the app, so the app fetches it), valid for five minutes; with
 * `range`, the `range` header to send with it (inclusive byte offsets).
 * On a Convex store, its serving URL. `null` for an unregistered ref or an
 * object that isn't ready.
 */
export const read = action({
  args: {
    config: vRuntimeConfig,
    ref: vObjectRef,
    range: v.optional(v.array(v.number())),
  },
  returns: v.union(
    v.null(),
    v.object({ url: v.string(), headers: v.record(v.string(), v.string()) }),
  ),
  handler: async (
    ctx,
    { config, ref, range },
  ): Promise<{ url: string; headers: Record<string, string> } | null> => {
    if (
      range !== undefined &&
      (range.length !== 2 ||
        !range.every((n) => Number.isInteger(n) && n >= 0) ||
        (range[0] as number) > (range[1] as number))
    ) {
      throw new Error("range must be [first, last] byte offsets, first ≤ last");
    }
    const at = await ctx.runQuery(internal.server.located, { config, ref });
    if (at === null) return null;
    const adapter = adapterFor(at.storeConfig);
    let secrets: string[] = [];
    try {
      const actx = await adapterContext(ctx, at, "read", (c) => {
        secrets = secretsOf(c);
      });
      const url = await adapter.presignGet(actx, at.key, {
        ttl: Math.min(READ_TTL, adapter.capabilities.maxLinkTtl),
        signedAt: Date.now(),
      });
      return {
        url,
        headers:
          range === undefined ? {} : { range: `bytes=${range[0]}-${range[1]}` },
      };
    } catch (e) {
      throw scrubError(e, secrets);
    }
  },
});

/** A registered object as the provider sees it (HEAD); `null` if unregistered, not ready, or gone from the provider. */
export const head = action({
  args: { config: vRuntimeConfig, ref: vObjectRef },
  returns: v.union(v.null(), vMeta),
  handler: async (ctx, { config, ref }): Promise<ObjectMeta | null> => {
    const at = await ctx.runQuery(internal.server.located, { config, ref });
    if (at === null) return null;
    const adapter = adapterFor(at.storeConfig);
    let secrets: string[] = [];
    try {
      const actx = await adapterContext(ctx, at, "read", (c) => {
        secrets = secretsOf(c);
      });
      return await adapter.head(actx, at.key);
    } catch (e) {
      throw scrubError(e, secrets);
    }
  },
});

/**
 * Lists the provider under `prefix` (which must be under the store's
 * `keyPrefix`), paged, at most 1000 per call: what is in the bucket,
 * registered or not, for adoption and reconciliation (app queries read the
 * register). Needs `list` (Convex storage can't).
 */
export const list = action({
  args: {
    config: vRuntimeConfig,
    store: v.string(),
    prefix: v.string(),
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  returns: v.object({
    items: v.array(
      v.object({
        key: v.string(),
        size: v.number(),
        etag: v.string(),
        lastModified: v.number(),
        contentType: v.optional(v.string()),
      }),
    ),
    cursor: v.optional(v.string()),
  }),
  handler: async (ctx, { config, store: name, prefix, cursor, limit }) => {
    const store = storeOf(config, name);
    assertListPrefix(store, prefix);
    const n = limit ?? MAX_LIST;
    if (!Number.isInteger(n) || n < 1 || n > MAX_LIST) {
      throw new Error(`limit must be a whole number from 1 to ${MAX_LIST}`);
    }
    let secrets: string[] = [];
    try {
      const actx = await adapterContext(
        ctx,
        {
          store: name,
          storeConfig: store.config,
          credentialsHandle: config.credentialsHandle,
        },
        "list",
        (c) => {
          secrets = secretsOf(c);
        },
      );
      return await store.adapter.list(actx, prefix, {
        limit: n,
        ...(cursor === undefined ? {} : { cursor }),
      });
    } catch (e) {
      throw scrubError(e, secrets);
    }
  },
});
